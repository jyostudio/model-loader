import overload from "@jyostudio/overload";
import { Vector3 } from "@jyostudio/geometry";
import { type Material, type TextureMap } from "./common.js";

const CONSTRUCTOR_SYMBOL = Symbol("constructor");

/**
 * MTL 文件加载器。
 * @class
 */
export class MTLLoader {
    /**
     * 新建一个 MTLLoader 实例。
     */
    constructor();
    constructor(...params: any) {
        MTLLoader[CONSTRUCTOR_SYMBOL].apply(this, params);
    }

    /**
     * 结构化构造函数。
     * @returns MTLLoader 实例。
     */
    public static ["##STRUCT_CONSTRUCTOR##"](): MTLLoader {
        return new MTLLoader();
    }

    private static [CONSTRUCTOR_SYMBOL](...params: any): void {
        MTLLoader[CONSTRUCTOR_SYMBOL] = overload()
            .add([], function (this: MTLLoader) {
            });

        return MTLLoader[CONSTRUCTOR_SYMBOL].apply(this, params);
    }

    /**
     * 检查一个字符串是否可能是数字。
     * @param str 要检查的字符串。
     * @returns 如果是数字则返回 true。
     */
    #isNumeric(str: string): boolean {
        return !isNaN(parseFloat(str)) && isFinite(parseFloat(str));
    }

    /**
     * 读取可变长度的浮点数参数（1-3个）。
     * @param parts 行分割后的部分数组。
     * @param startIndex 起始索引。
     * @returns 数组和消耗的参数数量。
     */
    #parseFloatParams(parts: string[], startIndex: number): { values: number[], consumed: number } {
        const values: number[] = [];
        let consumed = 0;

        for (let j = 0; j < 3 && startIndex + j < parts.length; j++) {
            const val = parts[startIndex + j];
            if (val && this.#isNumeric(val)) {
                values.push(parseFloat(val));
                consumed++;
            } else {
                break;
            }
        }

        return { values, consumed };
    }

    /**
     * 解析纹理贴图行。
     * @param parts 行分割后的部分数组。
     * @returns 解析后的纹理贴图对象。
     */
    #parseMap(parts: string[]): TextureMap {
        const map: TextureMap = { file: "" };
        const options: any = {};
        let hasOptions = false;
        const fileNameParts: string[] = [];

        for (let i = 1; i < parts.length; i++) {
            const part = parts[i];
            if (part.startsWith("-")) {
                hasOptions = true;
                switch (part) {
                    case "-blendu":
                    case "-blendv":
                    case "-cc":
                    case "-clamp":
                        if (i + 1 < parts.length && (parts[i + 1] === "on" || parts[i + 1] === "off")) {
                            options[part.substring(1)] = parts[i + 1] === "on";
                            i++;
                        }
                        break;
                    case "-mm": {
                        // base 和 gain 两个参数
                        const base = parseFloat(parts[i + 1]);
                        const gain = parseFloat(parts[i + 2]);
                        options.mm = [base, gain];
                        i += 2;
                        break;
                    }
                    case "-o":
                    case "-s":
                    case "-t": {
                        // 可变参数：1-3个浮点数
                        const { values, consumed } = this.#parseFloatParams(parts, i + 1);
                        if (values.length > 0) {
                            // 补齐为3个参数，缺省值为0（对于-o和-t）或1（对于-s）
                            const defaultVal = part === "-s" ? 1 : 0;
                            while (values.length < 3) {
                                values.push(defaultVal);
                            }
                            options[part.substring(1)] = values as [number, number, number];
                            i += consumed;
                        }
                        break;
                    }
                    case "-texres":
                        options.texres = parseFloat(parts[i + 1]);
                        i++;
                        break;
                    case "-bm":
                        options.bm = parseFloat(parts[i + 1]);
                        i++;
                        break;
                    case "-boost":
                        options.boost = parseFloat(parts[i + 1]);
                        i++;
                        break;
                    case "-imfchan":
                        options.imfchan = parts[i + 1];
                        i++;
                        break;
                    case "-type":
                        options.type = parts[i + 1];
                        i++;
                        break;
                    default:
                        // 未知选项，跳过
                        break;
                }
            } else {
                // 非选项部分都是文件名的组成部分
                fileNameParts.push(part);
            }
        }

        // 文件名可能包含空格，将所有部分拼接起来
        map.file = fileNameParts.join(" ");

        if (!map.file) {
            throw new Error(`无效的纹理贴图定义: ${parts.join(" ")}`);
        }

        if (hasOptions) {
            map.options = options;
        }
        return map;
    }

    /**
     * 解析 MTL 内容。
     * @param content MTL 文件内容字符串。
     * @returns 解析后的材质字典。
     */
    public parse(content: string): { [name: string]: Material };
    public parse(...params: any): any {
        (MTLLoader.prototype.parse as any) = overload([String], function (this: MTLLoader, content: string) {
            const materials: { [name: string]: Material } = {};
            let currentMaterial: Material | null = null;

            const lines = content.split("\n");
            for (let line of lines) {
                line = line.trim();
                if (line.length === 0 || line.startsWith("#")) {
                    continue;
                }

                const parts = line.split(/\s+/);
                const keyword = parts[0];

                switch (keyword) {
                    case "newmtl":
                        currentMaterial = { name: parts[1] };
                        materials[parts[1]] = currentMaterial;
                        break;
                    case "Ka":
                        if (currentMaterial) currentMaterial.ambient = new Vector3(parseFloat(parts[1]), parseFloat(parts[2]), parseFloat(parts[3]));
                        break;
                    case "Kd":
                        if (currentMaterial) currentMaterial.diffuse = new Vector3(parseFloat(parts[1]), parseFloat(parts[2]), parseFloat(parts[3]));
                        break;
                    case "Ks":
                        if (currentMaterial) currentMaterial.specular = new Vector3(parseFloat(parts[1]), parseFloat(parts[2]), parseFloat(parts[3]));
                        break;
                    case "Ke":
                        if (currentMaterial) currentMaterial.emissive = new Vector3(parseFloat(parts[1]), parseFloat(parts[2]), parseFloat(parts[3]));
                        break;
                    case "Ns":
                        if (currentMaterial) currentMaterial.specularExponent = parseFloat(parts[1]);
                        break;
                    case "d":
                        if (currentMaterial) {
                            // 支持 d -halo factor 和 d factor 两种格式
                            if (parts[1] === "-halo") {
                                currentMaterial.haloDissolve = true;
                                currentMaterial.opacity = parseFloat(parts[2]);
                            } else {
                                currentMaterial.opacity = parseFloat(parts[1]);
                            }
                        }
                        break;
                    case "Tr":
                        if (currentMaterial) currentMaterial.opacity = 1 - parseFloat(parts[1]);
                        break;
                    case "illum":
                        if (currentMaterial) currentMaterial.illumination = parseInt(parts[1]);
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
                        if (currentMaterial) currentMaterial.opticalDensity = parseFloat(parts[1]);
                        break;
                    case "Tf":
                        if (currentMaterial) currentMaterial.transmissionFilter = new Vector3(parseFloat(parts[1]), parseFloat(parts[2]), parseFloat(parts[3]));
                        break;
                    case "sharpness":
                        if (currentMaterial) currentMaterial.sharpness = parseFloat(parts[1]);
                        break;
                    case "Pr":
                        if (currentMaterial) currentMaterial.roughness = parseFloat(parts[1]);
                        break;
                    case "Pm":
                        if (currentMaterial) currentMaterial.metallic = parseFloat(parts[1]);
                        break;
                    case "Ps":
                        if (currentMaterial) currentMaterial.sheen = parseFloat(parts[1]);
                        break;
                    case "Pc":
                        if (currentMaterial) currentMaterial.clearcoat = parseFloat(parts[1]);
                        break;
                    case "Pcr":
                        if (currentMaterial) currentMaterial.clearcoatRoughness = parseFloat(parts[1]);
                        break;
                    case "aniso":
                        if (currentMaterial) currentMaterial.anisotropy = parseFloat(parts[1]);
                        break;
                    case "anisor":
                        if (currentMaterial) currentMaterial.anisotropyRotation = parseFloat(parts[1]);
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
        });

        return MTLLoader.prototype.parse.apply(this, params);
    }
}

export default MTLLoader;
