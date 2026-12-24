/**
 * 对连接到 UsdPreviewSurface 的常见 UsdShade 着色器图做静态求值。
 *
 * UsdUVTexture 的输出保留为纹理绑定（带 scale/bias、fallback、
 * wrap/colorSpace 与 2D 变换栈元数据）。数学节点结合常量/primvar/
 * fallback 值求值；无法静态求值的程序化节点记录为限制。
 */
import type { UsdComposedPrim } from "./types.js";

export interface ShaderGraphHost {
    /**
     * 求值使用的时间码（可选）。
     */
    time?: number;
    /**
     * 收集求值过程中非致命限制的数组。
     */
    limitations: string[];
    /**
     * 在材质 prim 的上下文中解析连接目标 prim 路径。
     *
     * @param materialPrim 当前材质 prim。
     * @param materialPath 当前材质的组合路径（用于诊断）。
     * @param targetPath 连接中引用的目标 prim 路径。
     */
    resolvePrim(materialPrim: UsdComposedPrim, materialPath: string, targetPath: string): UsdComposedPrim | undefined;
    /**
     * 读取属性在给定时间下的有效值。
     *
     * @param prim 目标 prim。
     * @param propName 属性名。
     */
    effective(prim: UsdComposedPrim, propName: string): any;
    /**
     * 可选的像素采样器，UsdUVTexture 在求常量 UV 时用它取样。
     *
     * @param node 纹理节点 prim。
     * @param outputName 请求的输出名（例如 `outputs:rgb`）。
     * @param options 采样选项（st、fallback、scale、bias、wrapS/wrapT、colorspace）。
     */
    sampleTexture?(
        node: UsdComposedPrim,
        outputName: string,
        options: {
            /**
             * 纹理坐标。
             */
            st?: number[];
            /**
             * 纹理不可用时的回退颜色。
             */
            fallback?: number[];
            /**
             * 采样结果的逐通道缩放系数。
             */
            scale?: number[];
            /**
             * 采样结果的逐通道偏移量。
             */
            bias?: number[];
            /**
             * S 方向的 wrap 模式。
             */
            wrapS?: string;
            /**
             * T 方向的 wrap 模式。
             */
            wrapT?: string;
            /**
             * 源色彩空间。
             */
            colorspace?: string;
        }
    ): number[] | undefined;
}

export interface TextureBindingInfo {
    /**
     * 纹理节点 prim。
     */
    texturePrim: UsdComposedPrim;
    /**
     * 纹理输出名。
     */
    outputName: string;
    /**
     * 传给纹理绑定的选项（由 `describeTexture` 生成）。
     */
    textureOptions: Record<string, any>;
}

export interface MaterialGraphResult {
    /**
     * 材质输入名到求值结果的映射。
     */
    values: Record<string, any>;
    /**
     * 每个材质输入连接到的纹理绑定列表。
     */
    texturesByInput: Map<string, TextureBindingInfo[]>;
    /**
     * 已参与求值的着色器节点 `info:id` 列表。
     */
    evaluatedNodes: string[];
}

export interface UVTransformInfo {
    /**
     * 提供 UV 的 primvar 名称。
     */
    uvSet?: string;
    /**
     * 2D 平移分量 `[tx, ty]`。
     */
    translation: [number, number];
    /**
     * 2D 缩放分量 `[sx, sy]`。
     */
    scaling: [number, number];
    /**
     * 2D 旋转角度（度）。
     */
    rotation: number;
    /**
     * 合成后的 2D 仿射矩阵 `[a, b, c, d, tx, ty]`。
     */
    matrix: [number, number, number, number, number, number];
}

type TexValue = {
    /**
     * 类型判别标记，用于识别纹理绑定值。
     */
    __texture: true;
    /**
     * 纹理节点对应的 prim。
     */
    prim: UsdComposedPrim;
    /**
     * 请求的纹理输出名。
     */
    outputName: string;
    /**
     * 按 scale/bias 计算后的回退颜色向量。
     */
    fallbackVec: number[];
    /**
     * 采样得到的实际像素值（已按 outputName swizzle）；不可用时缺省。
     */
    sampled?: number[];
};

/**
 * 判断值是否为纹理绑定（带 `__texture: true`）。
 *
 * @param value 要检查的值。
 */
function isTextureValue(value: any): value is TexValue {
    return !!value && typeof value === "object" && value.__texture === true;
}

/**
 * 把标量或嵌套数组展平为有限数值数组；无法转换时返回 undefined。
 *
 * @param value 要转换的值。
 */
function toArray(value: any): number[] | undefined {
    if (typeof value === "number" && Number.isFinite(value)) return [value];
    if (Array.isArray(value)) {
        const flat = value.flat(Infinity);
        if (flat.every(v => typeof v === "number" && Number.isFinite(v))) return flat as number[];
    }
    return undefined;
}

/**
 * 把值转换为数值向量；纹理绑定取其回退向量。
 *
 * @param value 要转换的值。
 */
function toVec(value: any): number[] | undefined {
    if (isTextureValue(value)) return value.fallbackVec.slice();
    return toArray(value);
}

/**
 * 把标量或数组首项转换为有限数值；无法转换时返回 undefined。
 *
 * @param value 要读取的值。
 */
function scalar(value: any): number | undefined {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (Array.isArray(value) && value.length > 0 && typeof value[0] === "number" && Number.isFinite(value[0])) return value[0];
    return undefined;
}

/**
 * 对两个标量或向量逐元素应用二元函数，并把较短向量按末元素扩展（广播）。
 *
 * @param a 第一个操作数（标量或数值数组）。
 * @param b 第二个操作数（标量或数值数组）。
 * @param fn 对每对元素执行的二元运算。
 */
function broadcast(a: number | number[], b: number | number[], fn: (x: number, y: number) => number): number | number[] {
    const av = Array.isArray(a) ? a : null;
    const bv = Array.isArray(b) ? b : null;
    if (!av && !bv) return fn(a as number, b as number);
    const len = Math.max(av?.length ?? 1, bv?.length ?? 1);
    const out = new Array<number>(len);
    for (let i = 0; i < len; i++) {
        const x = av ? av[Math.min(i, av.length - 1)] : (a as number);
        const y = bv ? bv[Math.min(i, bv.length - 1)] : (b as number);
        out[i] = fn(x, y);
    }
    return out;
}

/**
 * 对向量的每个分量应用一元函数；单分量结果会解包为标量。
 *
 * @param value 要映射的值。
 * @param fn 分量映射函数。
 */
function mapUnary(value: any, fn: (x: number) => number): number | number[] | undefined {
    const v = toVec(value);
    if (!v) return undefined;
    const mapped = v.map(fn);
    return mapped.length === 1 ? mapped[0] : mapped;
}

/**
 * 按 UsdUVTexture 的输出名（`r`/`g`/`b`/`a`、`rgb`、`rgba` 等）从向量中取分量。
 *
 * @param value 原始值。
 * @param outputName 输出名（可带 `outputs:` 前缀）。
 */
function swizzle(value: any, outputName: string): any {
    if (isTextureValue(value)) return value;
    const name = outputName.replace(/^outputs:/, "");
    const vec = toVec(value);
    if (!vec) return value;
    const pick = 
        /**
         * 读取向量第 `i` 个分量，越界时回绕到末元素（alpha 缺省为 1）。
         *
         * @param i 分量索引。
         */
        (i: number): number => vec[Math.min(i, vec.length - 1)] ?? (i === 3 ? 1 : 0);
    if (name === "r" || name === "x") return pick(0);
    if (name === "g" || name === "y") return pick(1);
    if (name === "b" || name === "z") return pick(2);
    if (name === "a" || name === "w") return pick(3);
    if (name === "rgb" || name === "xyz") return [pick(0), pick(1), pick(2)];
    if (name === "rgba") return [pick(0), pick(1), pick(2), pick(3)];
    if (name === "rg") return [pick(0), pick(1)];
    return vec;
}

/**
 * 按输出名对数值数组做 swizzle，始终返回数组。
 *
 * @param vec 原始向量。
 * @param outputName 输出名（可带 `outputs:` 前缀）。
 */
function swizzleArray(vec: number[], outputName: string): number[] {
    const name = outputName.replace(/^outputs:/, "");
    const pick = 
        /**
         * 读取向量第 `i` 个分量，越界时回绕到末元素（alpha 缺省为 1）。
         *
         * @param i 分量索引。
         */
        (i: number): number => vec[Math.min(i, vec.length - 1)] ?? (i === 3 ? 1 : 0);
    if (name === "r" || name === "x") return [pick(0)];
    if (name === "g" || name === "y") return [pick(1)];
    if (name === "b" || name === "z") return [pick(2)];
    if (name === "a" || name === "w") return [pick(3)];
    if (name === "rgb" || name === "xyz") return [pick(0), pick(1), pick(2)];
    if (name === "rgba") return [pick(0), pick(1), pick(2), pick(3)];
    if (name === "rg") return [pick(0), pick(1)];
    return vec.slice();
}

/**
 * 规范化着色器节点 ID：转小写、去掉命名空间前缀与非字母数字字符。
 *
 * @param infoId 原始 `info:id`。
 */
function normalizeNodeId(infoId: string): string {
    return infoId.toLowerCase().replace(/^.*::/, "").replace(/[^a-z0-9]/g, "");
}

/**
 * 判断节点 ID 是否为 UsdUVTexture。
 *
 * @param infoId 原始 `info:id`。
 */
function isUVTexture(infoId: string): boolean {
    return normalizeNodeId(infoId) === "usduvtexture";
}

/**
 * 判断节点 ID 是否为 UsdTransform2d（或 Transform2d）。
 *
 * @param infoId 原始 `info:id`。
 */
function isTransform2d(infoId: string): boolean {
    const id = normalizeNodeId(infoId);
    return id === "usdtransform2d" || id === "transform2d";
}

/**
 * 识别 UsdPrimvarReader 节点并返回其值类型（float2/float3/string/integer/color3，默认 float）；非该节点返回 undefined。
 *
 * @param infoId 原始 `info:id`。
 */
function primvarReaderType(infoId: string): "float2" | "float3" | "float" | "string" | "integer" | "color3" | undefined {
    const id = normalizeNodeId(infoId);
    if (!id.startsWith("usdprimvarreader")) return undefined;
    if (id.endsWith("float2")) return "float2";
    if (id.endsWith("float3")) return "float3";
    if (id.endsWith("string")) return "string";
    if (id.endsWith("integer")) return "integer";
    if (id.endsWith("color3")) return "color3";
    return "float";
}

class Evaluator {
    /**
     * 已记录的限制集合（用于去重）。
     */
    private readonly limitationSet: Set<string>;
    /**
     * 当前着色器各输入发现的纹理绑定。
     */
    readonly texturesByInput = new Map<string, TextureBindingInfo[]>();
    /**
     * 已求值的节点 `info:id` 列表。
     */
    readonly evaluatedNodes: string[] = [];

    /**
     * 创建材质图求值器。
     *
     * @param materialPrim 材质 prim。
     * @param materialPath 材质组合路径（用于诊断）。
     * @param host 提供属性读取、prim 解析、纹理采样与限制收集的宿主。
     */
    constructor(private readonly materialPrim: UsdComposedPrim, private readonly materialPath: string, private readonly host: ShaderGraphHost) {
        this.limitationSet = new Set(host.limitations);
    }

    /**
     * 记录一条去重的限制信息到宿主。
     *
     * @param message 限制说明。
     */
    private note(message: string): void {
        if (!this.limitationSet.has(message)) {
            this.limitationSet.add(message);
            this.host.limitations.push(message);
        }
    }

    /**
     * 求值着色器输入：有连接则沿连接求值，否则读取有效常量值。
     *
     * @param shader 着色器节点 prim。
     * @param inputName 输入属性名（含 `inputs:` 前缀）。
     */
    public evalInput(shader: UsdComposedPrim, inputName: string): any {
        const prop = shader.properties[inputName];
        if (!prop) return undefined;
        if (prop.connections && prop.connections.length > 0) {
            return this.evalConnection(shader, prop.connections[0], 0, new Set());
        }
        return this.host.effective(shader, inputName);
    }

    /**
     * 沿连接路径解析目标节点并求值其输出，支持材质接口、传递节点以及循环与深度保护。
     *
     * @param from 发起连接的 prim。
     * @param connectionPath 连接的目标路径（`<prim>.<output>`）。
     * @param depth 当前递归深度。
     * @param seen 当前路径已访问的连接键集合。
     */
    private evalConnection(from: UsdComposedPrim, connectionPath: string, depth: number, seen: Set<string>): any {
        if (depth > 16) {
            this.note(`材质连接追踪超过深度 16（${this.materialPath}）`);
            return undefined;
        }
        const key = `${from.path}:${connectionPath}`;
        if (seen.has(key)) {
            this.note(`材质连接存在循环 ${connectionPath}（${this.materialPath}）`);
            return undefined;
        }
        seen.add(key);
        const dot = connectionPath.lastIndexOf(".");
        if (dot <= 0) return undefined;
        const targetPath = connectionPath.slice(0, dot);
        const outputName = connectionPath.slice(dot + 1);
        const target = this.host.resolvePrim(this.materialPrim, this.materialPath, targetPath);
        if (!target) {
            this.note(`材质连接目标 ${connectionPath} 未找到（${this.materialPath}）`);
            return undefined;
        }
        if (target.typeName === "Material") {
            const iface = target.properties[outputName];
            if (iface?.connections?.length) {
                return this.evalConnection(target, iface.connections[0], depth + 1, seen);
            }
            return this.host.effective(target, outputName);
        }
        const infoId = this.host.effective(target, "info:id");
        if (typeof infoId !== "string" || !infoId) {
            const iface = target.properties[outputName];
            if (iface?.connections?.length) {
                return this.evalConnection(target, iface.connections[0], depth + 1, seen);
            }
            return this.host.effective(target, outputName);
        }
        const rawValue = this.evalShaderOutput(target, infoId, outputName, depth, seen);
        return swizzle(rawValue, outputName);
    }

    /**
     * 按 `info:id` 分派并求值节点输出：UV 纹理、Transform2d、PrimvarReader、程序化节点、数学节点或透传连接。
     *
     * @param node 节点 prim。
     * @param infoId 节点的 `info:id`。
     * @param outputName 输出属性名。
     * @param depth 当前递归深度。
     * @param seen 已访问的连接键集合。
     */
    private evalShaderOutput(node: UsdComposedPrim, infoId: string, outputName: string, depth: number, seen: Set<string>): any {
        if (isUVTexture(infoId)) {
            return this.makeTextureValue(node, outputName);
        }
        if (isTransform2d(infoId)) {
            return this.evalTransform2d(node, depth, seen);
        }
        const reader = primvarReaderType(infoId);
        if (reader) {
            return this.evalPrimvarReader(node, reader);
        }
        const normalized = normalizeNodeId(infoId);
        if (normalized === "usdchecker" || normalized === "usdcheckertexture" ||
            normalized === "usdsolidcolor" || normalized === "usdconstantcolor" ||
            normalized === "usdnoise" || normalized === "usdperlinnoise") {
            if (!this.evaluatedNodes.includes(infoId)) this.evaluatedNodes.push(infoId);
            const value = this.evalProceduralNode(node, normalized, depth, seen);
            if (value !== undefined) return value;
        }
        const op = this.mathOpName(normalized);
        if (op) {
            if (!this.evaluatedNodes.includes(infoId)) this.evaluatedNodes.push(infoId);
            const result = this.evalMath(node, op, depth, seen);
            if (result !== undefined) return result;
        }
        // 透传着色器：请求的输出名上有连接。
        const outProp = node.properties[outputName];
        if (outProp?.connections?.length) {
            return this.evalConnection(node, outProp.connections[0], depth + 1, seen);
        }
        // 部分接口着色器通过输入连接路由输出。
        if (normalized === "usdpreviewsurface") {
            return this.evalInput(node, "inputs:diffuseColor");
        }
        this.note(`不支持的着色器节点 ${infoId}（${node.path}），未解析其输出`);
        return undefined;
    }

    /**
     * 依次尝试多个候选输入名读取值，优先解析连接，其次读取有效常量。
     *
     * @param node 节点 prim。
     * @param names 候选输入名（可不带 `inputs:` 前缀）。
     * @param depth 当前递归深度。
     * @param seen 已访问的连接键集合。
     */
    private readInput(node: UsdComposedPrim, names: string[], depth: number, seen: Set<string>): any {
        for (const name of names) {
            const prop = node.properties[name.startsWith("inputs:") ? name : `inputs:${name}`];
            if (!prop) continue;
            if (prop.connections && prop.connections.length > 0) {
                const value = this.evalConnection(node, prop.connections[0], depth + 1, new Set(seen));
                if (value !== undefined) return value;
            }
            const raw = this.host.effective(node, prop.name);
            if (raw !== undefined) return raw;
        }
        return undefined;
    }

    /**
     * 解开纹理绑定为可参与数学运算的数值：优先使用已采样像素，否则使用回退向量并记录近似限制。
     *
     * @param value 要解包的值。
     */
    private unwrap(value: any): any {
        if (isTextureValue(value)) {
            if (value.sampled) return value.sampled;
            this.note(`着色器图含 UsdUVTexture 与运算节点，材质参数按纹理 fallback/scale/bias 常量近似求值（${this.materialPath}）`);
            return value.fallbackVec;
        }
        return value;
    }

    /**
     * 读取 UsdUVTexture 的 fallback/scale/bias/st，构造纹理绑定值；若宿主提供采样器则附带采样结果。
     *
     * @param node 纹理节点 prim。
     * @param outputName 请求的输出名。
     */
    private makeTextureValue(node: UsdComposedPrim, outputName: string): TexValue {
        const fallback = this.readInput(node, ["fallback"], 0, new Set());
        const scale = this.readInput(node, ["scale"], 0, new Set());
        const bias = this.readInput(node, ["bias"], 0, new Set());
        const stRaw = this.readInput(node, ["st"], 0, new Set());
        const fb = toArray(fallback) ?? [0, 0, 0, 1];
        while (fb.length < 4) fb.push(fb.length === 3 ? 1 : 0);
        const scRaw = toArray(scale);
        const biRaw = toArray(bias);
        const sc = scRaw ?? [1, 1, 1, 1];
        const bi = biRaw ?? [0, 0, 0, 0];
        const out = [0, 0, 0, 1];
        for (let i = 0; i < 4; i++) {
            const f = fb[Math.min(i, fb.length - 1)] ?? (i === 3 ? 1 : 0);
            const s = sc[Math.min(i, sc.length - 1)] ?? 1;
            const b = bi[Math.min(i, bi.length - 1)] ?? 0;
            out[i] = f * s + b;
        }
        const result: TexValue = { __texture: true, prim: node, outputName, fallbackVec: out };
        if (this.host.sampleTexture) {
            const wrapS = this.host.effective(node, "inputs:wrapS");
            const wrapT = this.host.effective(node, "inputs:wrapT");
            const colorspace = this.host.effective(node, "inputs:sourceColorSpace");
            const st = toArray(this.unwrap(stRaw)) ?? [0, 0];
            const sampled = this.host.sampleTexture(node, outputName, {
                st,
                fallback: fb,
                scale: scRaw ?? undefined,
                bias: biRaw ?? undefined,
                wrapS: typeof wrapS === "string" ? wrapS : undefined,
                wrapT: typeof wrapT === "string" ? wrapT : undefined,
                colorspace: typeof colorspace === "string" ? colorspace : undefined
            });
            if (Array.isArray(sampled) && sampled.length > 0) {
                const sw = swizzleArray(sampled, outputName);
                result.sampled = sw;
            }
        }
        return result;
    }

    /**
     * 对 Checker、SolidColor/ConstantColor 与噪声程序化节点做静态求值。
     *
     * @param node 节点 prim。
     * @param normalized 规范化后的节点 ID。
     * @param depth 当前递归深度。
     * @param seen 已访问的连接键集合。
     */
    private evalProceduralNode(node: UsdComposedPrim, normalized: string, depth: number, seen: Set<string>): any {
        const read = 
            /**
             * 读取一组候选输入并解开纹理绑定。
             *
             * @param names 候选输入名。
             */
            (names: string[]) => this.unwrap(this.readInput(node, names, depth, seen));
        const st = toArray(read(["st", "uv", "in"])) ?? [0, 0];
        if (normalized === "usdchecker" || normalized === "usdcheckertexture") {
            const scaleRaw = toArray(read(["scale", "frequency"])) ?? [8, 8];
            const colorA = toArray(read(["colorA", "a", "color1"])) ?? [0, 0, 0];
            const colorB = toArray(read(["colorB", "b", "color2"])) ?? [1, 1, 1];
            const sx = scaleRaw[0] ?? 8, sy = scaleRaw[1] ?? sx;
            const cx = Math.floor((st[0] ?? 0) * sx);
            const cy = Math.floor((st[1] ?? 0) * sy);
            const c = ((cx + cy) & 1) !== 0 ? colorB : colorA;
            return [c[0] ?? 0, c[1] ?? 0, c[2] ?? 0];
        }
        if (normalized === "usdsolidcolor" || normalized === "usdconstantcolor") {
            return toArray(read(["color", "in", "value", "colorA"])) ?? [0, 0, 0];
        }
        // 基于确定性 value-noise 的程序化纹理。
        const scaleRaw = toArray(read(["scale", "frequency"])) ?? [4, 4];
        const sx = scaleRaw[0] ?? 4, sy = scaleRaw[1] ?? sx;
        const x = (st[0] ?? 0) * sx, y = (st[1] ?? 0) * sy;
        const ix = Math.floor(x), iy = Math.floor(y);
        const hash = 
            /**
             * 由两个整数网格坐标生成确定性的伪随机值（value noise 用）。
             *
             * @param a 网格 X 坐标。
             * @param b 网格 Y 坐标。
             */
            (a: number, b: number): number => {
            const s = Math.sin(a * 127.1 + b * 311.7) * 43758.5453123;
            return s - Math.floor(s);
        };
        const fx = x - ix, fy = y - iy;
        const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy);
        const n00 = hash(ix, iy), n10 = hash(ix + 1, iy);
        const n01 = hash(ix, iy + 1), n11 = hash(ix + 1, iy + 1);
        const value = (n00 * (1 - ux) + n10 * ux) * (1 - uy) + (n01 * (1 - ux) + n11 * ux) * uy;
        return value;
    }

    /**
     * 求值 UsdTransform2d：按 `scale`、`rotation`（度）与 `translation` 变换输入 UV。
     *
     * @param node 变换节点 prim。
     * @param depth 当前递归深度。
     * @param seen 已访问的连接键集合。
     */
    private evalTransform2d(node: UsdComposedPrim, depth: number, seen: Set<string>): any {
        const input = toArray(this.unwrap(this.readInput(node, ["in", "input"], depth, seen))) ?? [0, 0];
        const scaleRaw = toArray(this.readInput(node, ["scale"], depth, seen)) ?? [1, 1];
        const rotationRaw = scalar(this.readInput(node, ["rotation"], depth, seen)) ?? 0;
        const translation = toArray(this.readInput(node, ["translation"], depth, seen)) ?? [0, 0];
        const [sx, sy] = [scaleRaw[0] ?? 1, scaleRaw[1] ?? scaleRaw[0] ?? 1];
        const rad = rotationRaw * Math.PI / 180;
        const cos = Math.cos(rad), sin = Math.sin(rad);
        const x = (input[0] ?? 0) * sx;
        const y = (input[1] ?? 0) * sy;
        return [cos * x - sin * y + (translation[0] ?? 0), sin * x + cos * y + (translation[1] ?? 0)];
    }

    /**
     * 求值 UsdPrimvarReader：优先读取材质 prim 上对应 primvar 的值，否则使用 fallback 或该类型的零值。
     *
     * @param node PrimvarReader 节点 prim。
     * @param type 读取器返回类型（float2/float3/color3/string/integer/float）。
     */
    private evalPrimvarReader(node: UsdComposedPrim, type: string): any {
        const name = this.host.effective(node, "inputs:primvarName") ?? this.host.effective(node, "inputs:varname");
        const fallback = this.readInput(node, ["fallback"], 0, new Set());
        if (typeof name === "string" && name) {
            const prop = this.materialPrim.properties[`primvars:${name}`];
            if (prop && prop.hasValue) {
                const value = this.host.effective(this.materialPrim, prop.name);
                if (value !== undefined) return value;
            }
        }
        if (fallback !== undefined) return fallback;
        if (type === "float2") return [0, 0];
        if (type === "float3" || type === "color3") return [0, 0, 0];
        if (type === "string") return "";
        return 0;
    }

    /**
     * 从规范化节点 ID 中识别支持的数学运算名；不支持时返回 undefined。
     *
     * @param normalized 规范化后的节点 ID。
     */
    private mathOpName(normalized: string): string | undefined {
        const names = [
            "multiply", "add", "subtract", "divide", "power", "min", "max", "mix", "lerp",
            "clamp", "abs", "floor", "ceil", "fract", "sqrt", "sin", "cos", "tan", "sign", "round",
            "saturate", "oneminus", "invert", "dot", "cross", "length", "normalize", "distance",
            "combine2", "combine3", "combine4", "separate2", "separate3", "separate4",
            "luminance", "remap", "smoothstep", "step", "contrast"
        ];
        for (const name of names) {
            if (normalized === name || normalized.endsWith(name) || normalized === `usd${name}` || normalized === `usdmath${name}`) {
                return name;
            }
        }
        return undefined;
    }

    /**
     * 求值支持的数学节点（二元/一元运算、点积与叉积、向量组合与拆分、重映射、smoothstep、对比度等）。
     *
     * @param node 数学节点 prim。
     * @param op 运算名（由 `mathOpName` 识别）。
     * @param depth 当前递归深度。
     * @param seen 已访问的连接键集合。
     */
    private evalMath(node: UsdComposedPrim, op: string, depth: number, seen: Set<string>): any {
        const read = 
            /**
             * 读取一组候选输入并解开纹理绑定。
             *
             * @param names 候选输入名。
             */
            (names: string[]) => this.unwrap(this.readInput(node, names, depth, seen));
        const binary = 
            /**
             * 读取两个操作数并广播应用二元数值函数；缺少任一输入时返回 undefined。
             *
             * @param fn 二元数值运算。
             * @param namesA 第一个操作数的候选输入名。
             * @param namesB 第二个操作数的候选输入名。
             */
            (fn: (a: number, b: number) => number, namesA: string[], namesB: string[]): any => {
            const a = toVec(read(namesA));
            const b = toVec(read(namesB));
            if (!a || !b) return undefined;
            return broadcast(a.length === 1 ? a[0] : a, b.length === 1 ? b[0] : b, fn);
        };
        switch (op) {
            case "multiply": return binary((a, b) => a * b, ["a", "in1", "x", "color1"], ["b", "in2", "y", "color2"]);
            case "add": return binary((a, b) => a + b, ["a", "in1", "x", "color1"], ["b", "in2", "y", "color2"]);
            case "subtract": return binary((a, b) => a - b, ["a", "in1", "x", "color1"], ["b", "in2", "y", "color2"]);
            case "divide": return binary((a, b) => b === 0 ? 0 : a / b, ["a", "in1", "x", "color1"], ["b", "in2", "y", "color2"]);
            case "power": return binary((a, b) => Math.pow(a, b), ["a", "in", "x", "base"], ["b", "exponent", "y"]);
            case "min": return binary((a, b) => Math.min(a, b), ["a", "in1", "x"], ["b", "in2", "y"]);
            case "max": return binary((a, b) => Math.max(a, b), ["a", "in1", "x"], ["b", "in2", "y"]);
            case "step": return binary((a, b) => b >= a ? 1 : 0, ["a", "edge", "in1"], ["b", "in", "x", "in2"]);
            case "mix":
            case "lerp": {
                const a = toVec(read(["a", "fg", "foreground", "colorA", "in1", "x"]));
                const b = toVec(read(["b", "bg", "background", "colorB", "in2", "y"]));
                const t = scalar(read(["mix", "fac", "factor", "alpha", "amount", "blend", "t"])) ?? 0;
                if (!a || !b) return undefined;
                const len = Math.max(a.length, b.length);
                const out = new Array<number>(len);
                for (let i = 0; i < len; i++) {
                    const av = a[Math.min(i, a.length - 1)];
                    const bv = b[Math.min(i, b.length - 1)];
                    out[i] = av * (1 - t) + bv * t;
                }
                return out.length === 1 ? out[0] : out;
            }
            case "clamp": {
                const v = toVec(read(["in", "x", "value", "input"]));
                const lo = scalar(read(["low", "min", "lo"])) ?? 0;
                const hi = scalar(read(["high", "max", "hi"])) ?? 1;
                if (!v) return undefined;
                const out = v.map(x => Math.min(Math.max(x, lo), hi));
                return out.length === 1 ? out[0] : out;
            }
            case "abs": case "floor": case "ceil": case "fract": case "sqrt":
            case "sin": case "cos": case "tan": case "sign": case "round": case "saturate":
            case "oneminus": case "invert": {
                const fnMap: Record<string, (x: number) => number> = {
                    abs: Math.abs, floor: Math.floor, ceil: Math.ceil, fract: 
                        /**
                         * 返回 x 的小数部分。
                         *
                         * @param x 输入值。
                         */
                        x => x - Math.floor(x),
                    sqrt: 
                        /**
                         * 把负数取零后返回其平方根。
                         *
                         * @param x 输入值。
                         */
                        x => x < 0 ? 0 : Math.sqrt(x), sin: Math.sin, cos: Math.cos, tan: Math.tan,
                    sign: Math.sign, round: Math.round, saturate: 
                        /**
                         * 把 x 饱和限制在 `[0, 1]`。
                         *
                         * @param x 输入值。
                         */
                        x => Math.min(Math.max(x, 0), 1),
                    oneminus: 
                        /**
                         * 返回 `1 - x` 的反相结果。
                         *
                         * @param x 输入值。
                         */
                        x => 1 - x, invert: 
                        /**
                         * 返回 `1 - x` 的反相结果。
                         *
                         * @param x 输入值。
                         */
                        x => 1 - x
                };
                return mapUnary(read(["in", "x", "value", "input"]), fnMap[op]);
            }
            case "dot": {
                const a = toVec(read(["a", "in1", "x"]));
                const b = toVec(read(["b", "in2", "y"]));
                if (!a || !b) return undefined;
                const len = Math.min(a.length, b.length);
                let sum = 0;
                for (let i = 0; i < len; i++) sum += a[i] * b[i];
                return sum;
            }
            case "cross": {
                const a = toVec(read(["a", "in1", "x"]));
                const b = toVec(read(["b", "in2", "y"]));
                if (!a || !b || a.length < 3 || b.length < 3) return undefined;
                return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
            }
            case "length": {
                const a = toVec(read(["in", "x", "value", "input"]));
                return a ? Math.hypot(...a) : undefined;
            }
            case "distance": {
                const a = toVec(read(["a", "in1", "x"]));
                const b = toVec(read(["b", "in2", "y"]));
                if (!a || !b) return undefined;
                let sum = 0;
                for (let i = 0; i < Math.min(a.length, b.length); i++) sum += (a[i] - b[i]) ** 2;
                return Math.sqrt(sum);
            }
            case "normalize": {
                const a = toVec(read(["in", "x", "value", "input"]));
                if (!a) return undefined;
                const l = Math.hypot(...a);
                return l > 1e-30 ? a.map(v => v / l) : a;
            }
            case "combine2": case "combine3": case "combine4": {
                const n = Number(op.slice(-1));
                const out: number[] = [];
                for (let i = 1; i <= n; i++) {
                    const v = scalar(read([`in${i}`, `x${i}`, `r${i}`, `c${i}`, `${i}`])) ?? 0;
                    out.push(v);
                }
                return out;
            }
            case "separate2": case "separate3": case "separate4": {
                const a = toVec(read(["in", "x", "value", "input"])) ?? [0, 0, 0, 0];
                return { r: a[0] ?? 0, g: a[1] ?? 0, b: a[2] ?? 0, a: a[3] ?? 1 };
            }
            case "luminance": {
                const a = toVec(read(["in", "x", "value", "color"]));
                if (!a) return undefined;
                return 0.2126 * (a[0] ?? 0) + 0.7152 * (a[1] ?? 0) + 0.0722 * (a[2] ?? 0);
            }
            case "remap": {
                const v = scalar(read(["value", "in", "x"])) ?? 0;
                const smin = scalar(read(["sourceMin", "inMin"])) ?? 0;
                const smax = scalar(read(["sourceMax", "inMax"])) ?? 1;
                const dmin = scalar(read(["destMin", "outMin"])) ?? 0;
                const dmax = scalar(read(["destMax", "outMax"])) ?? 1;
                if (smax === smin) return dmin;
                return dmin + (v - smin) / (smax - smin) * (dmax - dmin);
            }
            case "smoothstep": {
                const lo = scalar(read(["low", "edge0"])) ?? 0;
                const hi = scalar(read(["high", "edge1"])) ?? 1;
                const x = scalar(read(["in", "x", "value"])) ?? 0;
                if (hi === lo) return x < lo ? 0 : 1;
                const t = Math.min(Math.max((x - lo) / (hi - lo), 0), 1);
                return t * t * (3 - 2 * t);
            }
            case "contrast": {
                const v = toVec(read(["in", "x", "value"]));
                const amount = scalar(read(["amount", "contrast"])) ?? 0;
                const pivot = scalar(read(["pivot"])) ?? 0.5;
                if (!v) return undefined;
                const f = 
                    /**
                     * 按 pivot 与 amount 调整对比度：`(x - pivot) * (1 + amount) + pivot`。
                     *
                     * @param x 输入值。
                     */
                    (x: number) => (x - pivot) * (1 + amount) + pivot;
                const out = v.map(f);
                return out.length === 1 ? out[0] : out;
            }
            default:
                return undefined;
        }
    }

    /**
     * 收集某输入连接上游会喂入该接口的所有 UsdUVTexture 节点（含中间数学、变换与接口节点）。
     *
     * @param shader 着色器 prim。
     * @param inputName 输入属性名。
     */
    public collectTextures(shader: UsdComposedPrim, inputName: string): void {
        const found: TextureBindingInfo[] = [];
        const visitConn = 
            /**
             * 递归遍历连接，发现并记录 UsdUVTexture 绑定。
             *
             * @param from 当前 prim。
             * @param connectionPath 连接路径。
             * @param depth 当前递归深度。
             * @param seen 已访问的连接键集合。
             */
            (from: UsdComposedPrim, connectionPath: string, depth: number, seen: Set<string>): void => {
            if (depth > 16) return;
            const key = `${from.path}:${connectionPath}`;
            if (seen.has(key)) return;
            seen.add(key);
            const dot = connectionPath.lastIndexOf(".");
            if (dot <= 0) return;
            const targetPath = connectionPath.slice(0, dot);
            const outputName = connectionPath.slice(dot + 1);
            const target = this.host.resolvePrim(this.materialPrim, this.materialPath, targetPath);
            if (!target) return;
            if (target.typeName === "Material") {
                const iface = target.properties[outputName];
                if (iface?.connections?.length) visitConn(target, iface.connections[0], depth + 1, seen);
                return;
            }
            const infoId = this.host.effective(target, "info:id");
            if (typeof infoId === "string" && isUVTexture(infoId)) {
                if (!found.some(f => f.texturePrim.path === target.path && f.outputName === outputName)) {
                    found.push({
                        texturePrim: target,
                        outputName,
                        textureOptions: this.describeTexture(target)
                    });
                }
                return;
            }
            // 遍历中间数学/变换/接口节点的每个已连接输入，
            // 以发现喂入该接口的纹理。
            for (const prop of Object.values(target.properties)) {
                if (!prop.connections) continue;
                for (const conn of prop.connections) visitConn(target, conn, depth + 1, new Set(seen));
            }
        };
        const prop = shader.properties[inputName];
        if (prop?.connections) {
            for (const conn of prop.connections) visitConn(shader, conn, 0, new Set());
        }
        if (found.length > 0) this.texturesByInput.set(inputName, found);
    }

    /**
     * 汇总纹理节点的 wrap/colorSpace、scale/bias/fallback、UV 变换链与 st，用于生成纹理描述选项。
     *
     * @param node 纹理节点 prim。
     */
    private describeTexture(node: UsdComposedPrim): Record<string, any> {
        const options: Record<string, any> = {};
        const wrapS = this.host.effective(node, "inputs:wrapS");
        const wrapT = this.host.effective(node, "inputs:wrapT");
        const colorspace = this.host.effective(node, "inputs:sourceColorSpace");
        if (typeof wrapS === "string") options.wrapS = wrapS;
        if (typeof wrapT === "string") options.wrapT = wrapT;
        if (typeof colorspace === "string") options.sourceColorSpace = colorspace;
        const scale = toArray(this.readInput(node, ["scale"], 0, new Set()));
        const bias = toArray(this.readInput(node, ["bias"], 0, new Set()));
        const fallback = toArray(this.readInput(node, ["fallback"], 0, new Set()));
        const st = toArray(this.readInput(node, ["st"], 0, new Set()));
        if (scale) options.scale = scale;
        if (bias) options.bias = bias;
        if (fallback) options.fallback = fallback;
        const transform = this.resolveUVChain(node);
        if (transform) options.transform = transform;
        if (st) options.st = st;
        return options;
    }

    /**
     * 沿纹理的 `inputs:st` 连接追踪 Transform2d 与 PrimvarReader 节点，合成 2D 变换矩阵并找出 UV set 名。
     *
     * @param node 起始纹理节点 prim。
     */
    private resolveUVChain(node: UsdComposedPrim): UVTransformInfo | undefined {
        let scaling: [number, number] = [1, 1];
        let rotation = 0;
        let matrix: [number, number, number, number, number, number] = [1, 0, 0, 1, 0, 0];
        let uvSet: string | undefined;
        let current: UsdComposedPrim = node;
        let inputName = "inputs:st";
        for (let depth = 0; depth < 12; depth++) {
            const currentId = this.host.effective(current, "info:id");
            if (typeof currentId === "string") {
                const reader = primvarReaderType(currentId);
                if (reader) {
                    const name = this.host.effective(current, "inputs:primvarName") ??
                        this.host.effective(current, "inputs:varname");
                    if (typeof name === "string" && name) uvSet = name;
                    break;
                }
            }
            const stProp = current.properties[inputName];
            if (!stProp?.connections?.length) break;
            const conn = stProp.connections[0];
            const dot = conn.lastIndexOf(".");
            const targetPath = dot > 0 ? conn.slice(0, dot) : conn;
            const target = this.host.resolvePrim(this.materialPrim, this.materialPath, targetPath);
            if (!target) break;
            const infoId = this.host.effective(target, "info:id");
            if (typeof infoId !== "string") break;
            if (isTransform2d(infoId)) {
                const t = toArray(this.readInput(target, ["translation"], 0, new Set())) ?? [0, 0];
                const s = toArray(this.readInput(target, ["scale"], 0, new Set())) ?? [1, 1];
                const r = scalar(this.readInput(target, ["rotation"], 0, new Set())) ?? 0;
                // 把外层变换合成到已累积的内层变换之后。
                const rad = r * Math.PI / 180;
                const cos = Math.cos(rad), sin = Math.sin(rad);
                const s0 = s[0] ?? 1, s1 = s[1] ?? s[0] ?? 1;
                const outer = [cos * s0, sin * s0, -sin * s1, cos * s1, t[0] ?? 0, t[1] ?? 0];
                // 合成公式：outer(inner(x)) = outer * inner。
                const [a, b, c, d, tx, ty] = matrix;
                matrix = [
                    outer[0] * a + outer[2] * c,
                    outer[1] * a + outer[3] * c,
                    outer[0] * b + outer[2] * d,
                    outer[1] * b + outer[3] * d,
                    outer[0] * tx + outer[2] * ty + outer[4],
                    outer[1] * tx + outer[3] * ty + outer[5]
                ];
                scaling = [scaling[0] * s0, scaling[1] * s1];
                rotation += r;
                current = target;
                inputName = "inputs:in";
                continue;
            }
            current = target;
            inputName = "inputs:st";
        }
        return {
            translation: [matrix[4], matrix[5]],
            scaling,
            rotation,
            ...(uvSet ? { uvSet } : {}),
            matrix
        };
    }
}

const PREVIEW_INPUTS = [
    "inputs:diffuseColor", "inputs:specularColor", "inputs:emissiveColor",
    "inputs:roughness", "inputs:metallic", "inputs:opacity", "inputs:ior",
    "inputs:normal", "inputs:useSpecularWorkflow", "inputs:clearcoat",
    "inputs:clearcoatRoughness", "inputs:specularExponent", "inputs:occlusion",
    "inputs:displacement", "inputs:anisotropy", "inputs:anisotropyRotation",
    "inputs:sheenColor", "inputs:sheenRoughness", "inputs:opacityThreshold",
    "inputs:clearcoatNormal"
];

/**
 * 求值来自 UsdPreviewSurface 的常用 shader graph：返回各材质输入的值、每个输入的纹理绑定以及已求值的节点。
 *
 * @param shaderPrim UsdPreviewSurface 着色器 prim。
 * @param materialPrim 所属材质 prim。
 * @param materialPath 材质组合路径（用于诊断）。
 * @param host 求值宿主。
 */
export function evaluateMaterialGraph(
    shaderPrim: UsdComposedPrim,
    materialPrim: UsdComposedPrim,
    materialPath: string,
    host: ShaderGraphHost
): MaterialGraphResult {
    const evaluator = new Evaluator(materialPrim, materialPath, host);
    const values: Record<string, any> = {};
    for (const inputName of PREVIEW_INPUTS) {
        const prop = shaderPrim.properties[inputName];
        if (!prop) continue;
        const value = evaluator.evalInput(shaderPrim, inputName);
        if (value !== undefined) values[inputName] = value;
        const connectionInput = inputName;
        if (prop.connections?.length) {
            evaluator.collectTextures(shaderPrim, connectionInput);
            const textures = evaluator.texturesByInput.get(connectionInput);
            if (textures && textures.length > 1) {
                const msg = `${shaderPrim.path}: ${inputName} 连接了多个纹理节点，仅使用第一个，其余记录在 limitation`;
                if (!host.limitations.includes(msg)) host.limitations.push(msg);
            }
        }
    }
    return {
        values,
        texturesByInput: evaluator.texturesByInput,
        evaluatedNodes: evaluator.evaluatedNodes
    };
}
