import { GeometryType, type Face, type Mesh, type Model } from "../../core/model.js";
import type { ModelLoadOptions } from "../../core/load-options.js";
import { decodeLatin1, decodeText, toUint8Array } from "../../utils/binary.js";
import { FloatTupleCache } from "../../utils/float-tuple-cache.js";
import { basenameFromPath, requireResource } from "../../utils/resource.js";

/** 二进制 STL 属性字的颜色解释方式。 */
export type STLColorConvention = "auto" | "viscam" | "materialise" | "none";

/** STL 加载选项（在通用加载选项上扩展可选的属性颜色解释）。 */
export interface STLLoadOptions extends ModelLoadOptions {
    /**
     * 二进制 STL 每三角属性字的解释方式：
     * - "auto"（默认）：仅在属性字明确符合 VisCAM/SolidView 有效位约定，
     *   或头部含 Materialise Magics 的 COLOR=/MATERIAL= 提示且有效位为 0 时解码；
     * - "viscam" / "materialise"：强制按指定约定解码；
     * - "none"：完全忽略属性字的颜色含义。
     */
    stlColorConvention?: STLColorConvention;
}

/** 单个 ASCII solid 的元数据摘要。 */
export interface STLSolidMetadata {
    /** 该 solid 在文件中的顺序索引（从 0 开始）。 */
    index: number;
    /** solid 名称；文件未声明时使用自动生成的名称。 */
    name: string;
    /** 名称来源：文件中的 solid 声明或自动生成。 */
    nameSource: "solid" | "generated";
    /** 源文件声明的 facet 数（含被跳过的退化面）。 */
    facetCount: number;
    /** 实际写入网格的三角形数。 */
    triangleCount: number;
    /** 因退化零面积而被跳过的三角形数量。 */
    skippedDegenerateTriangles: number;
    /** solid 声明行（已 trim）。 */
    declaration: string;
}

/** STL 模型 metadata 的稳定字段说明。 */
export interface STLMetadata {
    /** 模型格式标识，固定为 "stl"。 */
    format: "stl";
    /** 源文件的编码形式：ASCII 文本或二进制。 */
    encoding: "ascii" | "binary";
    /** 二进制为 80 字节头（去尾部 NUL）；ASCII 为首个 solid 声明行。 */
    header: string;
    /** 各 solid 的名称列表（仅 ASCII）。 */
    solidNames: string[];
    /** 各 solid 的元数据摘要（仅 ASCII）。 */
    solids: STLSolidMetadata[];
    /** 源文件声明的三角形总数。 */
    sourceTriangleCount: number;
    /** 实际写入网格的三角形数量。 */
    triangleCount: number;
    /** 因退化而被跳过的三角形总数。 */
    skippedDegenerateTriangles: number;
    /** 仅二进制存在：84 + count * 50 之后的尾随字节数。 */
    trailingBytes?: number;
    /** 仅二进制存在：非零属性字数量。 */
    nonzeroAttributeWords?: number;
    /** 仅二进制存在：最终采用的颜色约定（未启用颜色时为 null）。 */
    attributeColorConvention?: "viscam" | "materialise" | null;
    /** 仅二进制存在：属性颜色约定的判定来源。 */
    attributeColorSource?: "option" | "detected" | "header" | "none";
    /** 仅二进制存在：应用了属性颜色的三角形数量。 */
    coloredTriangles?: number;
    /** 解析过程中收集的警告消息。 */
    warnings: string[];
    /** 警告消息总数（可能多于实际保留在 warnings 中的条数）。 */
    warningCount: number;
}

interface MutableWarningLog {
    /** 已保留的警告消息列表（最多保留固定条数）。 */
    warnings: string[];
    /** 累计产生的警告总数。 */
    count: number;
}

const MAX_WARNINGS = 64;
/**
 * 判断 token 是否与纯 ASCII 小写关键字相等（无分配）；非 ASCII 字符回退到原 toLowerCase 语义。
 * @param token 输入 token。
 * @param keyword 全小写关键字。
 */
function equalsAsciiKeyword(token: string, keyword: string): boolean {
    const len = token.length;
    if (len !== keyword.length) return false;
    for (let i = 0; i < len; i++) {
        let code = token.charCodeAt(i);
        if (code >= 0x80) return token.toLowerCase() === keyword;
        if (code >= 65 && code <= 90) code += 32;
        if (code !== keyword.charCodeAt(i)) return false;
    }
    return true;
}

/**
 * 追加一条解析警告并累计警告总数（超出上限时只计数，不再保存消息文本）。
 * @param log 警告日志。
 * @param message 警告消息。
 */
function addWarning(log: MutableWarningLog, message: string): void {
    log.count++;
    if (log.warnings.length < MAX_WARNINGS) log.warnings.push(message);
}

/**
 * 将 STL 浮点 token 解码为数值；格式不合法时返回 NaN。
 * @param token 待解码的浮点文本。
 * @returns 解析出的数值；格式非法时返回 NaN。
 */
function decodeFloatToken(token: string): number {
    // 严格等价于原 FLOAT_PATTERN 的正则语法校验（但无正则引擎开销），再交给 Number 确保相同的舍入。
    const len = token.length;
    if (len === 0) return Number.NaN;
    let i = 0;
    let code = token.charCodeAt(0);
    if (code === 43 || code === 45) {
        i++;
        if (i >= len) return Number.NaN;
    }
    let digits = 0;
    while (i < len) {
        code = token.charCodeAt(i);
        if (code < 48 || code > 57) break;
        i++;
        digits++;
    }
    if (i < len && token.charCodeAt(i) === 46) {
        i++;
        while (i < len) {
            code = token.charCodeAt(i);
            if (code < 48 || code > 57) break;
            i++;
            digits++;
        }
    }
    if (digits === 0) return Number.NaN;
    if (i < len) {
        code = token.charCodeAt(i);
        if (code === 101 || code === 69) {
            i++;
            if (i < len) {
                code = token.charCodeAt(i);
                if (code === 43 || code === 45) i++;
            }
            const expStart = i;
            while (i < len) {
                code = token.charCodeAt(i);
                if (code < 48 || code > 57) break;
                i++;
            }
            if (i === expStart) return Number.NaN;
        }
    }
    if (i !== len) return Number.NaN;
    return Number(token);
}

/**
 * 校验顶点坐标是否为有限数值，且转换为 float32 后仍为有限值。
 * @param value 待校验的坐标分量。
 * @param context 用于错误消息的位置说明。
 * @returns 通过校验的原坐标值。
 */
function validateCoordinate(value: number, context: string): number {
    if (!Number.isFinite(value)) {
        throw new Error(`${context}: 顶点坐标不是有限数值（"${String(value)}"）。`);
    }
    if (!Number.isFinite(Math.fround(value))) {
        throw new Error(`${context}: 顶点坐标 ${value} 超出 float32 表示范围。`);
    }
    return value;
}

/**
 * 判断文件提供的法线是否可用于三角面（各分量有限、长度非零，且 float32 化后仍非零）。
 * @param normal 源法线，可为 null。
 * @returns 法线可用时返回 true。
 */
function isUsableSourceNormal(normal: readonly [number, number, number] | null): normal is [number, number, number] {
    if (!normal) return false;
    const [x, y, z] = normal;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return false;
    const length = Math.hypot(x, y, z);
    if (!(length > 0) || !Number.isFinite(length)) return false;
    const fx = Math.fround(x);
    const fy = Math.fround(y);
    const fz = Math.fround(z);
    return Number.isFinite(fx) && Number.isFinite(fy) && Number.isFinite(fz) && (fx !== 0 || fy !== 0 || fz !== 0);
}

/**
 * 计算三角面几何法线（单位化）。缩放边向量避免大坐标平方溢出；
 * 零面积/退化面返回 null，绝不产生 NaN。
 * @param ax 顶点 A 的 X 坐标。
 * @param ay 顶点 A 的 Y 坐标。
 * @param az 顶点 A 的 Z 坐标。
 * @param bx 顶点 B 的 X 坐标。
 * @param by 顶点 B 的 Y 坐标。
 * @param bz 顶点 B 的 Z 坐标。
 * @param cx 顶点 C 的 X 坐标。
 * @param cy 顶点 C 的 Y 坐标。
 * @param cz 顶点 C 的 Z 坐标。
 * @returns 单位几何法线；三角面退化时返回 null。
 */
function computeCrossNormal(
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    cx: number, cy: number, cz: number,
    out?: [number, number, number]
): [number, number, number] | null {
    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
    const scale = Math.max(Math.abs(e1x), Math.abs(e1y), Math.abs(e1z), Math.abs(e2x), Math.abs(e2y), Math.abs(e2z));
    if (!(scale > 0) || !Number.isFinite(scale)) return null;
    const a1x = e1x / scale, a1y = e1y / scale, a1z = e1z / scale;
    const a2x = e2x / scale, a2y = e2y / scale, a2z = e2z / scale;
    const nx = a1y * a2z - a1z * a2y;
    const ny = a1z * a2x - a1x * a2z;
    const nz = a1x * a2y - a1y * a2x;
    const length = Math.hypot(nx, ny, nz);
    if (!(length > 0) || !Number.isFinite(length)) return null;
    const result = out ?? [0, 0, 0];
    result[0] = nx / length;
    result[1] = ny / length;
    result[2] = nz / length;
    return result;
}

/**
 * 二进制 STL 的源法线已由 Float32 读取器产生，无需再次 Math.fround；
 * 有限非零判定与通用 isUsableSourceNormal 在 Float32 输入上等价。
 * @param normal 三分量法线。
 * @returns 可用时返回 true。
 */
function isUsableBinaryNormal(normal: readonly [number, number, number]): boolean {
    const x = normal[0], y = normal[1], z = normal[2];
    return Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) && (x !== 0 || y !== 0 || z !== 0);
}

/** 空索引数组（与 MeshBuilder.build 的空数组共享语义一致）。 */
const EMPTY_INDEX_ARRAY = new Uint32Array(0);

/**
 * 可增长 Float32 缓冲。三角形写入阶段只追加，完成时裁切到实际长度。
 */
class Float32Vector {
    /** 实际存储；长度可能大于 length。 */
    public data: Float32Array;
    /** 已写入的 float 数量。 */
    public length = 0;

    /**
     * @param initialCapacity 初始 float 容量。
     */
    constructor(initialCapacity: number) {
        this.data = new Float32Array(Math.max(4, initialCapacity));
    }

    /**
     * 保证还能写入额外 float；不足时容量翻倍。
     * @param additional 额外 float 数量。
     */
    private ensure(additional: number): void {
        const needed = this.length + additional;
        if (needed <= this.data.length) return;
        let capacity = this.data.length;
        while (capacity < needed) capacity *= 2;
        const next = new Float32Array(capacity);
        next.set(this.data.subarray(0, this.length));
        this.data = next;
    }

    /**
     * 追加三个分量。
     * @param a 第一分量。
     * @param b 第二分量。
     * @param c 第三分量。
     */
    public append3(a: number, b: number, c: number): void {
        this.ensure(3);
        const o = this.length;
        this.data[o] = a;
        this.data[o + 1] = b;
        this.data[o + 2] = c;
        this.length = o + 3;
    }

    /**
     * 追加四个分量。
     * @param a 第一分量。
     * @param b 第二分量。
     * @param c 第三分量。
     * @param d 第四分量。
     */
    public append4(a: number, b: number, c: number, d: number): void {
        this.ensure(4);
        const o = this.length;
        this.data[o] = a;
        this.data[o + 1] = b;
        this.data[o + 2] = c;
        this.data[o + 3] = d;
        this.length = o + 4;
    }

    /**
     * 返回实际使用部分的紧密 Float32Array（未浪费空间时复用当前缓冲）。
     * @returns Float32Array。
     */
    public finish(): Float32Array {
        return this.length === this.data.length ? this.data : this.data.slice(0, this.length);
    }
}

/**
 * STL 专用三角网格累加器：直接保留去重后的 Float32 顶点/法线/颜色缓冲与三角形面，
 * 跳过通用 MeshBuilder 的中间对象与二次转换。其去重语义、首次插入顺序、面字段和
 * 可选属性与原先 `MeshBuilder({dedupePositions, dedupeNormals, dedupeColors})` 完全一致。
 */
class StlMeshAccumulator {
    /** 顶点位置（xyzw）去重表。 */
    private readonly positionCache: FloatTupleCache;
    /** 法线（xyz）去重表。 */
    private readonly normalCache: FloatTupleCache;
    /** 颜色（rgb）去重表；仅启用颜色时创建。 */
    private readonly colorCache?: FloatTupleCache;
    /** 顶点位置数据。 */
    private readonly vertices: Float32Vector;
    /** 法线数据。 */
    private readonly normals: Float32Vector;
    /** 颜色数据；仅启用颜色时创建。 */
    private readonly colors?: Float32Vector;
    /** 输出三角形面。 */
    private readonly faces: Face[] = [];
    /** 已写入的唯一顶点数量。 */
    private vertexCount = 0;
    /** 已写入的唯一法线数量。 */
    private normalCount = 0;
    /** 已写入的唯一颜色数量。 */
    private colorCount = 0;

    /**
     * @param triangleCount 预期间隔的三角形数量（仅用于容量提示，可为 0）。
     * @param withColor 是否允许写入逐面颜色。
     */
    constructor(triangleCount: number, withColor = false) {
        const vertexFloats = Math.min(Math.max(12, triangleCount * 12), 1 << 22);
        const normalFloats = Math.min(Math.max(3, triangleCount * 3), 1 << 22);
        this.vertices = new Float32Vector(vertexFloats);
        this.normals = new Float32Vector(normalFloats);
        this.positionCache = new FloatTupleCache(4, Math.min(Math.max(64, triangleCount * 6), 1 << 21));
        this.normalCache = new FloatTupleCache(3, Math.min(Math.max(64, triangleCount * 2), 1 << 21));
        if (withColor) {
            this.colors = new Float32Vector(normalFloats);
            this.colorCache = new FloatTupleCache(3, Math.min(Math.max(64, triangleCount * 2), 1 << 21));
        }
    }

    /**
     * 按 Float32 精确值去重并追加顶点（w 固定为 1）。
     * @param x X 坐标。
     * @param y Y 坐标。
     * @param z Z 坐标。
     * @returns 顶点索引。
     */
    private addVertex(x: number, y: number, z: number): number {
        const index = this.vertexCount;
        const existing = this.positionCache.getOrAdd4(x, y, z, 1, index);
        if (existing !== index) return existing;
        this.vertices.append4(x, y, z, 1);
        this.vertexCount++;
        return index;
    }

    /**
     * 按 Float32 精确值去重并追加法线。
     * @param x X 分量。
     * @param y Y 分量。
     * @param z Z 分量。
     * @returns 法线索引。
     */
    private addNormal(x: number, y: number, z: number): number {
        const index = this.normalCount;
        const existing = this.normalCache.getOrAdd3(x, y, z, index);
        if (existing !== index) return existing;
        this.normals.append3(x, y, z);
        this.normalCount++;
        return index;
    }

    /**
     * 按 Float32 精确值去重并追加 RGB 颜色。
     * @param r 红色分量。
     * @param g 绿色分量。
     * @param b 蓝色分量。
     * @returns 颜色索引。
     */
    private addColor(r: number, g: number, b: number): number {
        const index = this.colorCount;
        const existing = this.colorCache!.getOrAdd3(r, g, b, index);
        if (existing !== index) return existing;
        this.colors!.append3(r, g, b);
        this.colorCount++;
        return index;
    }

    /**
     * 追加一个三角形：三个顶点去重、一个共享法线去重，可选逐面颜色。
     * @param points 9 个顶点坐标分量。
     * @param normal 法线三分量。
     * @param color 可选 RGB 颜色。
     */
    public addTriangle(
        points: ArrayLike<number>,
        normal: ArrayLike<number>,
        color?: ArrayLike<number>
    ): void {
        const i0 = this.addVertex(points[0], points[1], points[2]);
        const i1 = this.addVertex(points[3], points[4], points[5]);
        const i2 = this.addVertex(points[6], points[7], points[8]);
        const n = this.addNormal(normal[0], normal[1], normal[2]);
        const ci = color ? this.addColor(color[0], color[1], color[2]) : -1;
        const face: any = {
            vertexIndices: Uint32Array.of(i0, i1, i2),
            textureIndices: EMPTY_INDEX_ARRAY,
            normalIndices: Uint32Array.of(n, n, n)
        };
        if (ci >= 0) face.colorIndices = Uint32Array.of(ci, ci, ci);
        face.tangentIndices = EMPTY_INDEX_ARRAY;
        this.faces.push(face as Face);
    }

    /**
     * 生成最终 Mesh。
     * @param name 网格名称。
     * @returns 构建完成的 Mesh。
     */
    public build(name: string): Mesh {
        const mesh: Mesh = {
            type: GeometryType.Mesh,
            name,
            vertices: this.vertices.finish(),
            faces: this.faces,
            points: [],
            lines: [],
            curves: [],
            curves2D: [],
            surfaces: [],
            connectivities: [],
            specialCurves: [],
            specialPoints: []
        };
        if (this.normals.length > 0) mesh.normals = this.normals.finish();
        if (this.colors && this.colors.length > 0) mesh.colors = this.colors.finish();
        return mesh;
    }
}

/**
 * 解析 ASCII STL 文本。
 * @param text ASCII STL 文本内容。
 * @param options STL 加载选项。
 * @returns 解析得到的模型。
 */
function parseAsciiStl(text: string, options: STLLoadOptions): Model {
    const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    const log: MutableWarningLog = { warnings: [], count: 0 };
    const meshes: Mesh[] = [];
    const solids: STLSolidMetadata[] = [];
    let sourceTriangleCount = 0;
    let triangleCount = 0;
    let skippedDegenerate = 0;
    let firstDeclaration = "";

    interface ActiveSolid {
        /** 当前 solid 的专用网格累加器。 */
        builder: StlMeshAccumulator;
        /** solid 名称。 */
        name: string;
        /** 名称来源：文件声明或自动生成。 */
        nameSource: "solid" | "generated";
        /** solid 声明行原文。 */
        declaration: string;
        /** 已读取的 facet 数量。 */
        facetCount: number;
        /** 已写入网格的 facet 数量。 */
        keptCount: number;
        /** 因退化而被跳过的 facet 数量。 */
        skipped: number;
        /** solid 的序号。 */
        index: number;
    }
    interface ActiveFacet {
        /** facet 声明的法线；无法解析时为 null。 */
        normal: [number, number, number] | null;
        /** 已收集的顶点坐标（每个顶点 3 个分量）。 */
        vertices: number[];
        /** 是否已读到 outer loop。 */
        hasOuterLoop: boolean;
        /** 是否已读到 endloop。 */
        loopClosed: boolean;
        /** facet 起始行号（从 1 开始）。 */
        lineNo: number;
    }
    let solid: ActiveSolid | null = null;
    let facet: ActiveFacet | null = null;
    const crossNormal: [number, number, number] = [0, 0, 0];

    const finishFacet =
    /**
     * 校验并提交当前 facet：检查顶点数量、退化面积与文件法线，合法时写入网格。
     */
    (): void => {
        if (!solid || !facet) throw new Error("STL ASCII: 内部状态错误。");
        solid.facetCount++;
        sourceTriangleCount++;
        const v = facet.vertices;
        if (v.length !== 9) {
            throw new Error(`STL ASCII 第 ${facet.lineNo} 行起的 facet 顶点数不是 3。`);
        }
        const cross = computeCrossNormal(
            v[0], v[1], v[2],
            v[3], v[4], v[5],
            v[6], v[7], v[8],
            crossNormal
        );
        if (!cross) {
            solid.skipped++;
            skippedDegenerate++;
            addWarning(log, `solid "${solid.name}" 第 ${solid.facetCount} 个三角面为退化零面积面，已跳过。`);
            return;
        }
        let usedNormal: readonly [number, number, number];
        if (isUsableSourceNormal(facet.normal)) {
            usedNormal = facet.normal;
        } else {
            usedNormal = cross;
            addWarning(log, `solid "${solid.name}" 第 ${solid.facetCount} 个三角面文件法线为零或非法，已改用几何叉积法线。`);
        }
        solid.builder.addTriangle(
            v as unknown as readonly [number, number, number, number, number, number, number, number, number],
            usedNormal
        );
        solid.keptCount++;
        triangleCount++;
    };

    // 按 \r\n、\n、\r 逐行扫描，不一次性创建整文件的行数组。
    // 末尾换行与空文件仍产生一个末尾空行（由空行跳过逻辑等价处理），行号语义与原 split 一致。
    let lineStart = 0;
    let lineNo = 0;
    while (lineStart <= source.length) {
        lineNo++;
        let lineEnd = lineStart;
        while (lineEnd < source.length) {
            const code = source.charCodeAt(lineEnd);
            if (code === 10 || code === 13) break;
            lineEnd++;
        }
        const line = source.slice(lineStart, lineEnd).trim();
        if (lineEnd >= source.length) {
            lineStart = source.length + 1;
        } else if (source.charCodeAt(lineEnd) === 13 && source.charCodeAt(lineEnd + 1) === 10) {
            lineStart = lineEnd + 2;
        } else {
            lineStart = lineEnd + 1;
        }
        if (line.length === 0) continue;
        const tokens = line.split(/\s+/);
        const keyword = tokens[0];

        if (!solid) {
            if (!equalsAsciiKeyword(keyword, "solid") || tokens.length < 1) {
                throw new Error(`STL ASCII 第 ${lineNo} 行: solid 之外出现意外内容 "${line.slice(0, 80)}"。`);
            }
            if (facet) throw new Error(`STL ASCII 第 ${lineNo} 行: 上一个 facet 未闭合。`);
            const rawName = tokens.slice(1).join(" ").trim();
            const index = solids.length;
            const generated = rawName.length === 0;
            const name = generated ? `solid_${index + 1}` : rawName;
            const declaration = line;
            if (!firstDeclaration) firstDeclaration = declaration;
            solid = {
                builder: new StlMeshAccumulator(0),
                name,
                nameSource: generated ? "generated" : "solid",
                declaration,
                facetCount: 0,
                keptCount: 0,
                skipped: 0,
                index
            };
            continue;
        }

        if (!facet) {
            if (equalsAsciiKeyword(keyword, "facet")) {
                if (tokens.length !== 5 || !equalsAsciiKeyword(tokens[1], "normal")) {
                    throw new Error(`STL ASCII 第 ${lineNo} 行: 无效的 facet normal 声明 "${line}"; 需要 "facet normal nx ny nz"。`);
                }
                let normal: [number, number, number] | null = null;
                const nx = decodeFloatToken(tokens[2]);
                const ny = decodeFloatToken(tokens[3]);
                const nz = decodeFloatToken(tokens[4]);
                if (Number.isFinite(nx) && Number.isFinite(ny) && Number.isFinite(nz)) {
                    normal = [nx, ny, nz];
                }
                facet = {
                    normal,
                    vertices: [],
                    hasOuterLoop: false,
                    loopClosed: false,
                    lineNo
                };
                continue;
            }
            if (equalsAsciiKeyword(keyword, "endsolid")) {
                // endsolid 名称允许省略或与 solid 名不完全一致。
                const mesh = solid.builder.build(solid.name);
                meshes.push(mesh);
                solids.push({
                    index: solid.index,
                    name: solid.name,
                    nameSource: solid.nameSource,
                    facetCount: solid.facetCount,
                    triangleCount: solid.keptCount,
                    skippedDegenerateTriangles: solid.skipped,
                    declaration: solid.declaration
                });
                solid = null;
                continue;
            }
            if (equalsAsciiKeyword(keyword, "solid")) {
                throw new Error(`STL ASCII 第 ${lineNo} 行: 上一个 solid 缺少 endsolid。`);
            }
            throw new Error(`STL ASCII 第 ${lineNo} 行: solid 内出现意外内容 "${line.slice(0, 80)}"。`);
        }

        // 位于 facet 内
        if (!facet.hasOuterLoop) {
            if (!equalsAsciiKeyword(keyword, "outer") || tokens.length !== 2 || !equalsAsciiKeyword(tokens[1], "loop")) {
                throw new Error(`STL ASCII 第 ${lineNo} 行: facet 内需要 "outer loop"，实际为 "${line.slice(0, 80)}"。`);
            }
            facet.hasOuterLoop = true;
            continue;
        }

        if (!facet.loopClosed) {
            if (equalsAsciiKeyword(keyword, "vertex")) {
                if (tokens.length !== 4) {
                    throw new Error(`STL ASCII 第 ${lineNo} 行: vertex 需要 3 个坐标，实际为 "${line.slice(0, 80)}"。`);
                }
                if (facet.vertices.length >= 9) {
                    throw new Error(`STL ASCII 第 ${lineNo} 行: facet 超过 3 个顶点。`);
                }
                const x = validateCoordinate(decodeFloatToken(tokens[1]), `STL ASCII 第 ${lineNo} 行 vertex.x`);
                const y = validateCoordinate(decodeFloatToken(tokens[2]), `STL ASCII 第 ${lineNo} 行 vertex.y`);
                const z = validateCoordinate(decodeFloatToken(tokens[3]), `STL ASCII 第 ${lineNo} 行 vertex.z`);
                facet.vertices.push(x, y, z);
                continue;
            }
            if (equalsAsciiKeyword(keyword, "endloop")) {
                if (tokens.length !== 1) {
                    throw new Error(`STL ASCII 第 ${lineNo} 行: endloop 行存在多余内容。`);
                }
                if (facet.vertices.length !== 9) {
                    throw new Error(`STL ASCII 第 ${lineNo} 行: endloop 之前需要恰好 3 个 vertex，实际 ${facet.vertices.length / 3} 个。`);
                }
                facet.loopClosed = true;
                continue;
            }
            throw new Error(`STL ASCII 第 ${lineNo} 行: outer loop 内需要 vertex/endloop，实际为 "${line.slice(0, 80)}"。`);
        }

        if (equalsAsciiKeyword(keyword, "endfacet")) {
            if (tokens.length !== 1) {
                throw new Error(`STL ASCII 第 ${lineNo} 行: endfacet 行存在多余内容。`);
            }
            finishFacet();
            facet = null;
            continue;
        }
        throw new Error(`STL ASCII 第 ${lineNo} 行: endloop 后需要 endfacet，实际为 "${line.slice(0, 80)}"。`);
    }

    if (facet) {
        throw new Error(`STL ASCII: 文件在 facet 内被截断（起始第 ${facet.lineNo} 行），缺少 endloop/endfacet。`);
    }
    if (solid) {
        throw new Error(`STL ASCII: solid "${solid.name}" 在结束前被截断，缺少 endsolid。`);
    }
    if (solids.length === 0) {
        throw new Error("STL ASCII: 未找到任何 solid 声明（空内容或非 STL 文本）。");
    }

    const model: Model = {
        name: options.name ?? (solids[0].nameSource === "solid" ? solids[0].name : "STL"),
        format: "stl",
        meshes,
        materials: {},
        materialLibraries: []
    };
    const metadata: STLMetadata = {
        format: "stl",
        encoding: "ascii",
        header: firstDeclaration,
        solidNames: solids.map(s => s.name),
        solids,
        sourceTriangleCount,
        triangleCount,
        skippedDegenerateTriangles: skippedDegenerate,
        warnings: log.warnings,
        warningCount: log.count
    };
    model.metadata = metadata;
    return model;
}

/**
 * 按指定约定从二进制 STL 的 16 位属性字中解码 RGB 颜色。
 * @param word 三角面的 16 位属性字。
 * @param convention 颜色约定（VisCAM 或 Materialise）。
 * @returns RGB 三通道值（各分量 0..1）；该面未携带有效颜色时返回 null。
 */
function decodeBinaryColor(
    word: number,
    convention: "viscam" | "materialise"
): readonly [number, number, number] | null {
    if (convention === "viscam") {
        if ((word & 0x8000) === 0) return null;
        return [
            ((word >> 10) & 0x1f) / 31,
            ((word >> 5) & 0x1f) / 31,
            (word & 0x1f) / 31
        ];
    }
    // Materialise Magics: bit15=0 表示逐面颜色有效，低位通道顺序为 R,G,B。
    if ((word & 0x8000) !== 0) return null;
    return [
        (word & 0x1f) / 31,
        ((word >> 5) & 0x1f) / 31,
        ((word >> 10) & 0x1f) / 31
    ];
}

/**
 * 根据加载选项、属性字统计结果与文件头提示，选择二进制 STL 的颜色解释约定。
 * @param words 每个三角面对应的 16 位属性字。
 * @param header 二进制文件头文本。
 * @param requested 调用方指定的颜色约定。
 * @returns 选定的颜色约定及其判定来源。
 */
function chooseBinaryColorConvention(
    words: Uint16Array,
    header: string,
    requested: STLColorConvention
): {
    /** 选定的颜色约定；未采用属性颜色时为 null。 */
    convention: "viscam" | "materialise" | null;
    /** 颜色约定的判定来源。 */
    source: "option" | "detected" | "header" | "none";
    /** 按选定约定实际可解码出颜色的三角形数量。 */
    coloredTriangles: number;
} {
    let nonzero = 0;
    let bit15Set = 0;
    for (let i = 0; i < words.length; i++) {
        const w = words[i];
        if (w !== 0) {
            nonzero++;
            if ((w & 0x8000) !== 0) bit15Set++;
        }
    }
    if (requested === "none") {
        return { convention: null, source: "none", coloredTriangles: 0 };
    }
    if (requested === "viscam" || requested === "materialise") {
        return {
            convention: requested,
            source: "option",
            coloredTriangles: requested === "viscam" ? bit15Set : words.length - bit15Set
        };
    }
    if (nonzero === 0) {
        return { convention: null, source: "none", coloredTriangles: 0 };
    }
    if (bit15Set === nonzero) {
        return { convention: "viscam", source: "detected", coloredTriangles: bit15Set };
    }
    if (bit15Set === 0 && (/(?:^|[\s;,(])COLOR\s*=/i.test(header) || /(?:^|[\s;,(])MATERIAL\s*=/i.test(header) || /materialise\s+magics/i.test(header))) {
        return { convention: "materialise", source: "header", coloredTriangles: words.length - bit15Set };
    }
    return { convention: null, source: "none", coloredTriangles: 0 };
}

/**
 * 解析二进制 STL 字节。
 * @param bytes 完整的二进制 STL 数据。
 * @param count 文件头声明的三角形数量。
 * @param options STL 加载选项。
 * @param log 用于收集解析警告的日志。
 * @returns 解析得到的模型。
 */
function parseBinaryStl(
    bytes: Uint8Array,
    count: number,
    options: STLLoadOptions,
    log: MutableWarningLog
): Model {
    const length = bytes.length;
    const expected = 84 + count * 50;
    if (!Number.isSafeInteger(expected) || expected > length) {
        throw new Error(`STL 二进制数据不完整：声明 ${count} 个三角形，需要 ${expected} 字节，实际只有 ${length} 字节。`);
    }
    const trailingBytes = length - expected;
    if (trailingBytes > 0) {
        addWarning(log, `STL 二进制在 ${count} 个三角形之后存在 ${trailingBytes} 个额外尾随字节，已忽略（详见 metadata.trailingBytes）。`);
    }
    if (count > 100_000_000) {
        throw new Error(`STL 二进制的三角形数量 ${count} 超出合理上限。`);
    }

    const header = decodeLatin1(bytes.subarray(0, 80)).replace(/\0+$/, "").trimEnd();
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const words = new Uint16Array(count);
    let nonzeroWords = 0;
    for (let i = 0; i < count; i++) {
        const word = view.getUint16(84 + i * 50 + 48, true);
        words[i] = word;
        if (word !== 0) nonzeroWords++;
    }

    const requested = options.stlColorConvention ?? "auto";
    const chosen = chooseBinaryColorConvention(words, header, requested);
    const coloredTriangles = chosen.coloredTriangles;

    const builder = new StlMeshAccumulator(count, chosen.convention !== null && coloredTriangles > 0);
    let skippedDegenerate = 0;
    let triangleCount = 0;
    const fileNormal: [number, number, number] = [0, 0, 0];
    const crossNormal: [number, number, number] = [0, 0, 0];
    const coords = new Float64Array(9);

    for (let i = 0; i < count; i++) {
        const base = 84 + i * 50;
        fileNormal[0] = view.getFloat32(base, true);
        fileNormal[1] = view.getFloat32(base + 4, true);
        fileNormal[2] = view.getFloat32(base + 8, true);
        for (let k = 0; k < 9; k++) {
            const value = view.getFloat32(base + 12 + k * 4, true);
            if (!Number.isFinite(value)) {
                throw new Error(`STL 二进制第 ${i} 个三角形包含非有限顶点坐标（分量 ${k} = ${String(value)}）。`);
            }
            coords[k] = value;
        }
        const cross = computeCrossNormal(
            coords[0], coords[1], coords[2],
            coords[3], coords[4], coords[5],
            coords[6], coords[7], coords[8],
            crossNormal
        );
        if (!cross) {
            skippedDegenerate++;
            addWarning(log, `二进制 STL 第 ${i} 个三角形为退化零面积面，已跳过。`);
            continue;
        }
        let usedNormal: readonly [number, number, number];
        if (isUsableBinaryNormal(fileNormal)) {
            usedNormal = fileNormal;
        } else {
            usedNormal = cross;
            addWarning(log, `二进制 STL 第 ${i} 个三角形的文件法线为零或非法，已改用几何叉积法线。`);
        }
        let color: readonly [number, number, number] | undefined;
        if (chosen.convention && coloredTriangles > 0) {
            const rgb = decodeBinaryColor(words[i], chosen.convention);
            color = rgb ?? [1, 1, 1];
        }
        builder.addTriangle(
            coords as unknown as readonly [number, number, number, number, number, number, number, number, number],
            usedNormal,
            color
        );
        triangleCount++;
    }

    let meshes: Mesh[];
    if (count === 0) {
        meshes = [];
    } else {
        meshes = [builder.build(options.name ?? (header || "STL"))];
    }
    const modelName = options.name ?? (header || "STL");
    const model: Model = {
        name: modelName,
        format: "stl",
        meshes,
        materials: {},
        materialLibraries: []
    };
    const metadata: STLMetadata = {
        format: "stl",
        encoding: "binary",
        header,
        solidNames: [],
        solids: [],
        sourceTriangleCount: count,
        triangleCount,
        skippedDegenerateTriangles: skippedDegenerate,
        trailingBytes,
        nonzeroAttributeWords: nonzeroWords,
        attributeColorConvention: chosen.convention,
        attributeColorSource: chosen.source,
        coloredTriangles,
        warnings: log.warnings,
        warningCount: log.count
    };
    model.metadata = metadata;
    return model;
}

/**
 * 判断字节流在跳过可选 BOM 与前导空白后，是否以 ASCII 关键字 solid 开头。
 * @param bytes 待检查的字节数据。
 * @returns 以独立的 solid 关键字开头时返回 true。
 */
function startsWithAsciiSolidKeyword(bytes: Uint8Array): boolean {
    let i = 0;
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) i = 3;
    while (i < bytes.length) {
        const b = bytes[i];
        if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d || b === 0x0c || b === 0x0b) {
            i++;
            continue;
        }
        break;
    }
    const keyword = [0x73, 0x6f, 0x6c, 0x69, 0x64]; // solid
    if (i + keyword.length > bytes.length) return false;
    for (let k = 0; k < keyword.length; k++) {
        let b = bytes[i + k];
        if (b >= 0x41 && b <= 0x5a) b += 0x20;
        if (b !== keyword[k]) return false;
    }
    if (i + keyword.length === bytes.length) return true;
    const next = bytes[i + keyword.length];
    return next === 0x20 || next === 0x09 || next === 0x0a || next === 0x0d || next === 0x0c || next === 0x0b;
}

/**
 * STL 加载器（ASCII 与二进制，含多 solid、精确去重与可选属性颜色）。
 */
export class STLLoader {
    /**
     * 解析 STL 内容。字符串一律按 ASCII STL 文本处理；ArrayBuffer/ArrayBufferView 自动识别 ASCII/二进制。
     * 退化零面积三角面会被跳过并记录在 metadata.warnings/skippedDegenerateTriangles 中。
     * @param content STL 文本或二进制数据。
     * @param options STL 加载选项。
     * @returns 解析得到的模型。
     */
    public parse(content: string | ArrayBuffer | ArrayBufferView, options: STLLoadOptions = {}): Model {
        if (typeof content === "string") {
            return parseAsciiStl(content, options);
        }
        let bytes: Uint8Array;
        try {
            bytes = toUint8Array(content);
        } catch (error) {
            throw new Error(`STL: 不支持的输入类型（${error instanceof Error ? error.message : String(error)}）。`);
        }
        if (bytes.length >= 84) {
            const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            const count = view.getUint32(80, true);
            const expected = 84 + count * 50;
            if (expected <= bytes.length) {
                const log: MutableWarningLog = { warnings: [], count: 0 };
                return parseBinaryStl(bytes, count, options, log);
            }
        }
        const log: MutableWarningLog = { warnings: [], count: 0 };
        if (startsWithAsciiSolidKeyword(bytes)) {
            if (bytes.length >= 84 && bytes.indexOf(0) >= 0) {
                const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
                const count = view.getUint32(80, true);
                const expected = 84 + count * 50;
                if (expected > bytes.length) {
                    throw new Error(`STL 二进制数据不完整：声明 ${count} 个三角形，需要 ${expected} 字节，实际只有 ${bytes.length} 字节（头部以 solid 开头且含 NUL 字节）。`);
                }
            }
            return parseAsciiStl(decodeText(bytes), options);
        }
        if (bytes.length < 84) {
            throw new Error(`STL: 数据过短（${bytes.length} 字节），既不是有效 ASCII STL 也不是完整二进制 STL。`);
        }
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const count = view.getUint32(80, true);
        const expected = 84 + count * 50;
        throw new Error(`STL 二进制数据不完整或三角数非法：声明 ${count} 个三角形，需要 ${expected} 字节，实际只有 ${bytes.length} 字节。`);
    }

    /**
     * 通过通用资源解析器加载主 STL 文件（支持 options.fetch/resourceLoader/resources/baseUrl/signal/name）。
     * @param url STL 文件地址。
     * @param options STL 加载选项。
     * @returns 解析得到的模型。
     */
    public async load(url: string, options: STLLoadOptions = {}): Promise<Model> {
        const data = await requireResource(url, options, options.baseUrl, true);
        const model = this.parse(data, options);
        if (!options.name) {
            const fileName = /^data:/i.test(url) ? "" : basenameFromPath(url);
            model.name = fileName || model.name || "STL";
        }
        return model;
    }
}

export default STLLoader;
