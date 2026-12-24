import { Color, Vector3 } from "@jyostudio/math";
import { type Material, type TextureMap } from "../../core/index.js";
import { stripLineComment, tokenizeLine, parseNumber, parseOptionalNumber, parseVec3Numbers } from "../../utils/parse-utils.js";

/**
 * 解析 .rfl/.spd 光谱文本：支持波长/值成对、带数量前缀或单列线性波长。
 * @param text 光谱文件内容。
 * @returns 按波长与强度组成的采样列表。
 */
function parseSpectralSamples(text: string): Array<{
    /** 采样波长（纳米）。 */
    wavelength: number;
    /** 该波长处的强度值。 */
    value: number;
}> {
    const cleaned = text.replace(/[#;][^\n]*/g, " ");
    const nums: number[] = [];
    for (const m of cleaned.matchAll(/[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g)) {
        const n = Number(m[0]);
        if (Number.isFinite(n)) nums.push(n);
    }
    const samples: Array<{
        /** 采样波长（纳米）。 */
        wavelength: number;
        /** 该波长处的强度值。 */
        value: number;
    }> = [];
    let start = 0;
    if (nums.length >= 3 && Number.isInteger(nums[0]) && nums[0] * 2 + 1 === nums.length) {
        start = 1;
    }
    const remaining = nums.length - start;
    if (remaining >= 4 && remaining % 2 === 0) {
        for (let i = start; i + 1 < nums.length; i += 2) {
            samples.push({ wavelength: nums[i], value: nums[i + 1] });
        }
    } else if (remaining >= 2) {
        const step = 400 / Math.max(1, remaining - 1);
        let startWavelength = 380;
        if (nums[start] >= 200 && nums[start] <= 1000) startWavelength = nums[start];
        for (let i = start; i < nums.length; i++) {
            samples.push({ wavelength: startWavelength + (i - start) * step, value: nums[i] });
        }
    }
    return samples;
}

/**
 * 使用简化的 CIE 1931 近似色匹配函数进行积分，将光谱样本转换为 XYZ 后再转换为 RGB。
 * @param samples 光谱采样列表。
 * @param factor 颜色强度缩放系数。
 * @returns 转换得到的 RGB 颜色；没有有效能量时返回 undefined。
 */
function spectralSamplesToRGB(samples: Array<{
    /** 采样波长（纳米）。 */
    wavelength: number;
    /** 该波长处的强度值。 */
    value: number;
}>, factor: number): Vector3 | undefined {
    if (samples.length === 0) return undefined;
    const g =
    /**
     * 计算高斯型色匹配函数的权重。
     * @param lambda 采样波长。
     * @param mu 色匹配函数的峰值波长。
     * @param s1 短波一侧的标准差。
     * @param s2 长波一侧的标准差。
     * @returns 该波长处的权重。
     */
    (lambda: number, mu: number, s1: number, s2: number): number => {
        const sigma = lambda < mu ? s1 : s2;
        const t = (lambda - mu) / sigma;
        return Math.exp(-0.5 * t * t);
    };
    let X = 0, Y = 0, Z = 0, W = 0;
    for (let i = 0; i < samples.length; i++) {
        const s = samples[i];
        const lambda = s.wavelength;
        const xbar = 1.056 * g(lambda, 599.8, 37.9, 31.0) + 0.362 * g(lambda, 442.0, 16.0, 26.7) - 0.065 * g(lambda, 501.1, 20.4, 26.2);
        const ybar = 0.821 * g(lambda, 568.8, 46.9, 40.5) + 0.286 * g(lambda, 530.9, 16.3, 31.1);
        const zbar = 1.217 * g(lambda, 437.0, 11.8, 36.0) + 0.681 * g(lambda, 459.0, 26.0, 13.8);
        let dW = 1;
        if (samples.length > 1) {
            const prev = samples[Math.max(0, i - 1)].wavelength;
            const next = samples[Math.min(samples.length - 1, i + 1)].wavelength;
            dW = i === 0 ? (next - lambda) : (i === samples.length - 1 ? (lambda - prev) : (next - prev) * 0.5);
        }
        const w = Math.max(0, s.value) * Math.abs(dW);
        X += xbar * w; Y += ybar * w; Z += zbar * w; W += ybar * w;
    }
    if (W <= 1e-12) return undefined;
    const inv = factor / W;
    const color = Color.fromXYZ(X * inv, Y * inv, Z * inv);
    return new Vector3(color.r, color.g, color.b);
}

/**
 * 解析相对 URL（与 OBJLoader.load 使用相同的规范化语义）。
 * @param base 基准 URL。
 * @param relative 待解析的相对引用。
 * @returns 解析并规范化后的 URL。
 */
function resolveMtlRelativeUrl(base: string, relative: string): string {
    if (/^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\/\/)/.test(relative)) return relative;
    try {
        if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(base)) return new URL(relative, base).toString();
        const dummy = new URL(base, "http://model-loader.local/");
        const resolved = new URL(relative, dummy);
        return resolved.pathname.replace(/^\/+/, "") + resolved.search + resolved.hash;
    } catch {
        return base.substring(0, base.lastIndexOf("/") + 1) + relative;
    }
}

/**
 * MTL 文件加载器。
 */
export class MTLLoader {
    /**
     * 结构化构造函数。
     * @returns MTLLoader 实例。
     */
    public static ["##STRUCT_CONSTRUCTOR##"](): MTLLoader {
        return new MTLLoader();
    }

    /**
     * 检查 token 是否为有限数字。
     * @param str 输入 token。
     * @returns 是否为有限数值。
     */
    #isNumeric(str: string | undefined): boolean {
        if (str === undefined || str.trim().length === 0) return false;
        return Number.isFinite(Number(str));
    }

    /**
     * 读取可变长度的浮点数参数（最多 3 个）。
     * @param parts 已拆分的 token 数组。
     * @param startIndex 起始下标。
     * @returns 数值数组和消耗的 token 数量。
     */
    #parseFloatParams(parts: string[], startIndex: number): {
        /** 成功解析出的数值。 */
        values: number[],
        /** 实际消耗的 token 数量。 */
        consumed: number
    } {
        const values: number[] = [];
        let consumed = 0;
        for (let j = 0; j < 3 && startIndex + j < parts.length; j++) {
            if (this.#isNumeric(parts[startIndex + j])) {
                values.push(Number(parts[startIndex + j]));
                consumed++;
            } else {
                break;
            }
        }
        return { values, consumed };
    }

    /**
     * 解析颜色语句，支持 RGB、XYZ 与 spectral 形式。
     * @param tokens token 数组。
     * @param statement 语句名（Ka/Kd/Ks/Ke/Tf）。
     * @param material 当前材质。
     * @returns Vector3 或 null。
     */
    #parseColor(tokens: string[], statement: string, material: Material): Vector3 | null {
        if (tokens[1] === "spectral") {
            const file = tokens[2];
            if (!file) return null;
            const factor = parseOptionalNumber(tokens[3], 1);
            if (!material.spectralFiles) material.spectralFiles = {};
            material.spectralFiles[statement] = file;
            if (!material.spectralData) material.spectralData = {};
            material.spectralData[statement] = { file, factor };
            return new Vector3(factor, factor, factor);
        }
        if (tokens[1] === "xyz") {
            const x = parseNumber(tokens[2], `${statement} xyz X`);
            const y = parseNumber(tokens[3], `${statement} xyz Y`);
            const z = parseNumber(tokens[4], `${statement} xyz Z`);
            const rgb = Color.fromXYZ(x, y, z);
            return new Vector3(rgb.r, rgb.g, rgb.b);
        }
        if (tokens.length < 2) return null;
        const [r, g, b] = parseVec3Numbers(tokens, 1, statement);
        return new Vector3(r, g, b);
    }

    /**
     * 解析纹理贴图行。
     * @param parts token 数组（已去引号）。
     * @returns 解析后的纹理贴图对象。
     */
    #parseMap(parts: string[]): TextureMap {
        const map: TextureMap = { file: "" };
        const options: any = {};
        let hasOptions = false;
        const fileNameParts: string[] = [];

        for (let i = 1; i < parts.length; i++) {
            const part = parts[i];
            if (part.startsWith("-") && part.length > 1 && !this.#isNumeric(part)) {
                hasOptions = true;
                switch (part) {
                    case "-blendu":
                    case "-blendv":
                    case "-cc":
                    case "-clamp":
                        if (i + 1 < parts.length && (parts[i + 1] === "on" || parts[i + 1] === "off")) {
                            options[part.substring(1)] = parts[i + 1] === "on";
                            i++;
                        } else {
                            options[part.substring(1)] = true;
                        }
                        break;
                    case "-mm": {
                        const base = parseOptionalNumber(parts[i + 1], 0);
                        const gain = parseOptionalNumber(parts[i + 2], 1);
                        options.mm = [base, gain];
                        if (i + 1 < parts.length) i++;
                        if (i + 1 < parts.length) i++;
                        break;
                    }
                    case "-o":
                    case "-s":
                    case "-t": {
                        const { values, consumed } = this.#parseFloatParams(parts, i + 1);
                        if (values.length > 0) {
                            const defaultVal = part === "-s" ? 1 : 0;
                            while (values.length < 3) values.push(defaultVal);
                            options[part.substring(1)] = values as [number, number, number];
                            i += consumed;
                        }
                        break;
                    }
                    case "-texres":
                        options.texres = parseOptionalNumber(parts[i + 1], 0);
                        if (i + 1 < parts.length) i++;
                        break;
                    case "-bm":
                        options.bm = parseOptionalNumber(parts[i + 1], 0);
                        if (i + 1 < parts.length) i++;
                        break;
                    case "-boost":
                        options.boost = parseOptionalNumber(parts[i + 1], 1);
                        if (i + 1 < parts.length) i++;
                        break;
                    case "-imfchan":
                        options.imfchan = parts[i + 1] ?? "";
                        if (i + 1 < parts.length) i++;
                        break;
                    case "-type":
                        options.type = parts[i + 1] ?? "";
                        if (i + 1 < parts.length) i++;
                        break;
                    case "-colorspace":
                        options.colorspace = parts[i + 1] ?? "";
                        if (i + 1 < parts.length) i++;
                        break;
                    default:
                        // 未知开关：不吞噬后续 token，避免把文件名误当作参数。
                        break;
                }
            } else {
                fileNameParts.push(part);
            }
        }

        map.file = fileNameParts.join(" ");
        if (!map.file) {
            throw new Error(`无效的纹理贴图定义: ${parts.join(" ")}`);
        }
        if (hasOptions) map.options = options;
        return map;
    }

    /**
     * 解析 MTL 内容。
     * @param content MTL 文件内容字符串。
     * @returns 材质字典。
     */
    public parse(content: string): { [name: string]: Material } {
            const materials: { [name: string]: Material } = {};
            let currentMaterial: Material | null = null;

            for (const rawLine of content.split("\n")) {
                const line = stripLineComment(rawLine).trim();
                if (line.length === 0) continue;
                const parts = tokenizeLine(line);
                if (parts.length === 0) continue;
                const keyword = parts[0];

                switch (keyword) {
                    case "newmtl": {
                        const name = parts.slice(1).join(" ").trim();
                        if (!name) throw new Error(`无效的 newmtl 定义: ${line}`);
                        currentMaterial = { name };
                        Object.defineProperty(materials, name, {
                            value: currentMaterial,
                            enumerable: true,
                            configurable: true,
                            writable: true
                        });
                        break;
                    }
                    case "Ka":
                        if (currentMaterial) {
                            const color = this.#parseColor(parts, "Ka", currentMaterial);
                            if (color) currentMaterial.ambient = color;
                        }
                        break;
                    case "Kd":
                        if (currentMaterial) {
                            const color = this.#parseColor(parts, "Kd", currentMaterial);
                            if (color) currentMaterial.diffuse = color;
                        }
                        break;
                    case "Ks":
                        if (currentMaterial) {
                            const color = this.#parseColor(parts, "Ks", currentMaterial);
                            if (color) currentMaterial.specular = color;
                        }
                        break;
                    case "Ke":
                        if (currentMaterial) {
                            const color = this.#parseColor(parts, "Ke", currentMaterial);
                            if (color) currentMaterial.emissive = color;
                        }
                        break;
                    case "Ns":
                        if (currentMaterial) currentMaterial.specularExponent = parseOptionalNumber(parts[1], 0);
                        break;
                    case "d":
                        if (currentMaterial) {
                            if (parts[1] === "-halo") {
                                currentMaterial.haloDissolve = true;
                                currentMaterial.opacity = parseOptionalNumber(parts[2], 1);
                            } else {
                                currentMaterial.opacity = parseOptionalNumber(parts[1], 1);
                            }
                        }
                        break;
                    case "Tr":
                        if (currentMaterial) currentMaterial.opacity = 1 - parseOptionalNumber(parts[1], 0);
                        break;
                    case "illum":
                        if (currentMaterial) currentMaterial.illumination = Number.parseInt(parts[1] ?? "0", 10) || 0;
                        break;
                    case "map_Ka":
                        if (currentMaterial) currentMaterial.ambientMap = this.#parseMap(parts);
                        break;
                    case "map_Kd":
                        if (currentMaterial) currentMaterial.diffuseMap = this.#parseMap(parts);
                        break;
                    case "map_Ks":
                        if (currentMaterial) currentMaterial.specularMap = this.#parseMap(parts);
                        break;
                    case "map_Ns":
                        if (currentMaterial) currentMaterial.specularExponentMap = this.#parseMap(parts);
                        break;
                    case "map_d":
                        if (currentMaterial) currentMaterial.alphaMap = this.#parseMap(parts);
                        break;
                    case "map_Tr":
                        if (currentMaterial) currentMaterial.transparencyMap = this.#parseMap(parts);
                        break;
                    case "map_bump":
                    case "bump":
                        if (currentMaterial) currentMaterial.bumpMap = this.#parseMap(parts);
                        break;
                    case "disp":
                        if (currentMaterial) currentMaterial.displacementMap = this.#parseMap(parts);
                        break;
                    case "decal":
                        if (currentMaterial) currentMaterial.stencilMap = this.#parseMap(parts);
                        break;
                    case "Ni":
                        if (currentMaterial) currentMaterial.opticalDensity = parseOptionalNumber(parts[1], 1);
                        break;
                    case "Tf":
                        if (currentMaterial) {
                            const color = this.#parseColor(parts, "Tf", currentMaterial);
                            if (color) currentMaterial.transmissionFilter = color;
                        }
                        break;
                    case "sharpness":
                        if (currentMaterial) currentMaterial.sharpness = parseOptionalNumber(parts[1], 1);
                        break;
                    case "Pr":
                        if (currentMaterial) currentMaterial.roughness = parseOptionalNumber(parts[1], 0);
                        break;
                    case "Pm":
                        if (currentMaterial) currentMaterial.metallic = parseOptionalNumber(parts[1], 0);
                        break;
                    case "Ps":
                        if (currentMaterial) currentMaterial.sheen = parseOptionalNumber(parts[1], 0);
                        break;
                    case "Pc":
                        if (currentMaterial) currentMaterial.clearcoat = parseOptionalNumber(parts[1], 0);
                        break;
                    case "Pcr":
                        if (currentMaterial) currentMaterial.clearcoatRoughness = parseOptionalNumber(parts[1], 0);
                        break;
                    case "aniso":
                        if (currentMaterial) currentMaterial.anisotropy = parseOptionalNumber(parts[1], 0);
                        break;
                    case "anisor":
                        if (currentMaterial) currentMaterial.anisotropyRotation = parseOptionalNumber(parts[1], 0);
                        break;
                    case "map_Ke":
                        if (currentMaterial) currentMaterial.emissiveMap = this.#parseMap(parts);
                        break;
                    case "refl":
                        if (currentMaterial) currentMaterial.reflectionMap = this.#parseMap(parts);
                        break;
                    case "map_Pr":
                        if (currentMaterial) currentMaterial.roughnessMap = this.#parseMap(parts);
                        break;
                    case "map_Pm":
                        if (currentMaterial) currentMaterial.metallicMap = this.#parseMap(parts);
                        break;
                    case "map_Ps":
                        if (currentMaterial) currentMaterial.sheenMap = this.#parseMap(parts);
                        break;
                    case "norm":
                        if (currentMaterial) currentMaterial.normalMap = this.#parseMap(parts);
                        break;
                    case "map_aniso":
                        if (currentMaterial) currentMaterial.anisotropyMap = this.#parseMap(parts);
                        break;
                    case "map_anisor":
                        if (currentMaterial) currentMaterial.anisotropyRotationMap = this.#parseMap(parts);
                        break;
                    case "map_ao":
                        if (currentMaterial) currentMaterial.aoMap = this.#parseMap(parts);
                        break;
                    case "map_Pc":
                        if (currentMaterial) currentMaterial.clearcoatMap = this.#parseMap(parts);
                        break;
                    case "map_Pcr":
                        if (currentMaterial) currentMaterial.clearcoatRoughnessMap = this.#parseMap(parts);
                        break;
                }
            }
            return materials;
    }

    /**
     * 加载 MTL 文件并解析引用的 spectral 光谱文件。
     * @param url MTL 文件地址。
     * @returns 以材质名为键的材质字典。
     */
    public async load(url: string): Promise<{ [name: string]: Material }> {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`加载 MTL 文件失败: ${response.statusText}`);
        const materials = this.parse(await response.text());
        for (const material of Object.values(materials)) {
            if (!material.spectralData) continue;
            for (const entry of Object.values(material.spectralData)) {
                try {
                    const fileUrl = resolveMtlRelativeUrl(url, entry.file);
                    const res = await fetch(fileUrl);
                    if (!res.ok) continue;
                    entry.samples = parseSpectralSamples(await res.text());
                    entry.rgb = spectralSamplesToRGB(entry.samples, entry.factor ?? 1);
                } catch { /* 缺少光谱文件时保留元数据 */ }
            }
        }
        return materials;
    }
}

export default MTLLoader;
