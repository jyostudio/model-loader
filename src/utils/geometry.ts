/**
 * 统一网格构建工具：保证所有格式加载器产出与 core.Model 契约一致的 TypedArray 网格。
 */
import { GeometryType, type Face, type Mesh, type Model } from "../core/model.js";
import { determinantMat4, normalMatrix3Mat4 } from "./transform.js";
import { FloatTupleCache } from "./float-tuple-cache.js";

/** 共享的空索引数组（只读语义，减少数十万面的重复空 TypedArray 分配）。 */
const EMPTY_UINT32 = new Uint32Array(0);

/**
 * 创建空模型壳，包含各格式加载器统一的必需字段。
 * @param name 模型名称，默认 "Model"。
 * @param format 可选的格式族标识，写入时转换为小写。
 * @returns 空的模型对象。
 */
export function createEmptyModel(name = "Model", format?: string): Model {
    const model: Model = {
        name,
        meshes: [],
        materials: {},
        materialLibraries: []
    };
    if (format) model.format = format.toLowerCase();
    return model;
}

/**
 * 创建一个空网格对象（字段齐全，可直接填充）。
 * @param name 网格名称，默认 "Mesh"。
 * @param type 几何类型，默认 GeometryType.Mesh。
 * @returns 空的网格对象。
 */
export function createEmptyMesh(name = "Mesh", type: GeometryType = GeometryType.Mesh): Mesh {
    return {
        type,
        name,
        vertices: new Float32Array(0),
        faces: [],
        points: [],
        lines: [],
        curves: [],
        curves2D: [],
        surfaces: [],
        connectivities: [],
        specialCurves: [],
        specialPoints: []
    };
}

/** 面附加属性选项。 */
export interface AddFaceOptions {
    /** 各面角对应的 UV 索引（与顶点索引等长）。 */
    uvs?: ArrayLike<number>;
    /** 各面角对应的法线索引（与顶点索引等长）。 */
    normals?: ArrayLike<number>;
    /** 各面角对应的颜色索引（与顶点索引等长）。 */
    colors?: ArrayLike<number>;
    /** 各面角对应的切线索引（与顶点索引等长）。 */
    tangents?: ArrayLike<number>;
    /** 材质名称。 */
    material?: string;
    /** 分组名称。 */
    group?: string;
    /** 平滑组编号。 */
    smoothingGroup?: number;
    /** 合并组编号。 */
    mergingGroup?: number;
    /** 细节层次（LOD）编号。 */
    lod?: number;
    /** 纹理映射/材质映射名称。 */
    map?: string;
    /** 追加到面对象上的额外字段。 */
    extra?: Partial<Face>;
}

/**
 * 复制已通过索引校验的数值列表为最终 `Uint32Array`，避免 build 时再次分配/转换。
 * @param values 索引列表（调用方已校验其中每项为合法整数）。
 * @returns 新的 Uint32Array。
 */
function copyIndexList(values: ArrayLike<number>): Uint32Array {
    const length = values.length;
    const out = new Uint32Array(length);
    for (let i = 0; i < length; i++) out[i] = values[i];
    return out;
}

/**
 * 灵活的索引网格构建器：
 * - 顶点位置始终以 xyzw（4 float/顶点）存储；
 * - UV、法线、颜色、切线拥有独立索引空间，兼容 OBJ/DAE/3DS 等按面角引用的格式；
 * - 也可用于 glTF/STL 等按顶点共享属性的场景；
 * - 可选去重（按 Float32 精确值），用于 STL 等三角汤格式。
 */
export class MeshBuilder {
    /** 顶点位置缓冲，按 xyzw 交错存放。 */
    private readonly vertexData: number[] = [];
    /** 法线缓冲，按 xyz 交错存放。 */
    private readonly normalData: number[] = [];
    /** UV 缓冲，按 uv 交错存放。 */
    private readonly uvData: number[] = [];
    /** UV 第三分量（w）缓冲，出现显式 w 后才有意义。 */
    private readonly uvWData: number[] = [];
    /** 颜色缓冲，按 rgb 交错存放。 */
    private readonly colorData: number[] = [];
    /** 颜色 Alpha 缓冲，出现显式 Alpha 后才有意义。 */
    private readonly colorAlphaData: number[] = [];
    /** 切线缓冲，按 xyzw 交错存放。 */
    private readonly tangentData: number[] = [];
    /** 待输出的面列表。 */
    private readonly faces: Face[] = [];
    /** 待输出的点列表（每个点是一组顶点索引）。 */
    private readonly points: number[][] = [];
    /** 待输出的线列表（每条线是一组顶点索引）。 */
    private readonly lines: number[][] = [];
    /** 是否出现过带第三分量的 UV。 */
    private hasUvW = false;
    /** 是否出现过显式 Alpha 颜色。 */
    private hasColorAlpha = false;
    /** 是否已经执行过 build；重复 build 时对已有 Uint32Array 做独立复制，避免输出共享同一数组。 */
    private materialized = false;
    /** 顶点位置去重缓存（规范化 Float32 位键 → 顶点索引）；未启用时为空。 */
    private readonly positionCache?: FloatTupleCache;
    /** 法线去重缓存（规范化 Float32 位键 → 法线索引）；未启用时为空。 */
    private readonly normalCache?: FloatTupleCache;
    /** UV 去重缓存（规范化 Float32 位键 → UV 索引）；未启用时为空。 */
    private readonly uvCache?: FloatTupleCache;
    /** 颜色去重缓存（规范化 Float32 位键 → 颜色索引）；未启用时为空。 */
    private readonly colorCache?: FloatTupleCache;
    /** 切线去重缓存（规范化 Float32 位键 → 切线索引）；未启用时为空。 */
    private readonly tangentCache?: FloatTupleCache;

    /**
     * 创建网格构建器，可分别对各类属性启用按 Float32 精确值的去重。
     * @param options 各类属性的去重开关；默认全部关闭。
     */
    constructor(options: {
        /** 是否对顶点位置去重。 */
        dedupePositions?: boolean;
        /** 是否对法线去重。 */
        dedupeNormals?: boolean;
        /** 是否对 UV 去重。 */
        dedupeUVs?: boolean;
        /** 是否对颜色去重。 */
        dedupeColors?: boolean;
        /** 是否对切线去重。 */
        dedupeTangents?: boolean;
    } = {}) {
        if (options.dedupePositions) this.positionCache = new FloatTupleCache(4);
        if (options.dedupeNormals) this.normalCache = new FloatTupleCache(3);
        if (options.dedupeUVs) this.uvCache = new FloatTupleCache(3);
        if (options.dedupeColors) this.colorCache = new FloatTupleCache(4);
        if (options.dedupeTangents) this.tangentCache = new FloatTupleCache(4);
    }

    /**
     * 获取当前顶点数量。
     * @returns 已添加的顶点数量。
     */
    public get vertexCount(): number { return this.vertexData.length / 4; }
    /**
     * 获取当前法线数量。
     * @returns 已添加的法线数量。
     */
    public get normalCount(): number { return this.normalData.length / 3; }
    /**
     * 获取当前 UV 数量。
     * @returns 已添加的 UV 数量。
     */
    public get uvCount(): number { return this.uvData.length / 2; }
    /**
     * 获取当前颜色数量。
     * @returns 已添加的颜色数量。
     */
    public get colorCount(): number { return this.colorData.length / 3; }
    /**
     * 获取当前切线数量。
     * @returns 已添加的切线数量。
     */
    public get tangentCount(): number { return this.tangentData.length / 4; }
    /**
     * 获取当前面数量。
     * @returns 已添加的面数量。
     */
    public get faceCount(): number { return this.faces.length; }

    /**
     * 添加顶点（xyzw），返回顶点索引。
     * @param x 顶点 x 坐标。
     * @param y 顶点 y 坐标。
     * @param z 顶点 z 坐标。
     * @param w 齐次坐标分量，默认 1。
     * @returns 该顶点在顶点缓冲中的索引。
     */
    public addVertex(x: number, y: number, z: number, w = 1): number {
        if (this.positionCache) return this.addVertexUnique(x, y, z, w);
        const index = this.vertexData.length / 4;
        this.vertexData.push(x, y, z, w);
        return index;
    }

    /**
     * 按 Float32 精确值去重添加顶点。
     * @param x 顶点 x 坐标。
     * @param y 顶点 y 坐标。
     * @param z 顶点 z 坐标。
     * @param w 齐次坐标分量，默认 1。
     * @returns 去重后（或新建）的顶点索引。
     */
    public addVertexUnique(x: number, y: number, z: number, w = 1): number {
        const cache = this.positionCache;
        const index = this.vertexData.length / 4;
        if (cache) {
            const existing = cache.getOrAdd4(x, y, z, w, index);
            if (existing !== index) return existing;
        }
        this.vertexData.push(x, y, z, w);
        return index;
    }

    /**
     * 添加法线，返回法线索引。
     * @param x 法线 x 分量。
     * @param y 法线 y 分量。
     * @param z 法线 z 分量。
     * @returns 新建或复用缓存的法线索引。
     */
    public addNormal(x: number, y: number, z: number): number {
        const index = this.normalData.length / 3;
        if (this.normalCache) {
            const existing = this.normalCache.getOrAdd3(x, y, z, index);
            if (existing !== index) return existing;
            this.normalData.push(x, y, z);
            return index;
        }
        this.normalData.push(x, y, z);
        return index;
    }

    /**
     * 添加 UV（可选第三分量 w），返回 UV 索引。
     * @param u 水平方向纹理坐标。
     * @param v 垂直方向纹理坐标。
     * @param w 可选的第三分量（OBJ vt 的 w）。
     * @returns 该 UV 的索引。
     */
    public addUV(u: number, v: number, w?: number): number {
        const index = this.uvData.length / 2;
        if (this.uvCache) {
            // w 也是 UV 的语义分量（OBJ vt u v w）；不同 w（含 undefined）不能复用同一索引。
            const existing = this.uvCache.getOrAddOptional3(u, v, w, index);
            if (existing !== index) return existing;
        }
        this.uvData.push(u, v);
        if (w !== undefined) {
            if (!this.hasUvW) {
                this.hasUvW = true;
                for (let i = 0; i < index; i++) this.uvWData[i] = 0;
            }
            this.uvWData[index] = w;
        } else if (this.hasUvW) {
            this.uvWData[index] = 0;
        }
        return index;
    }

    /**
     * 添加颜色（RGB + 可选 Alpha），返回颜色索引。
     * @param r 红色分量。
     * @param g 绿色分量。
     * @param b 蓝色分量。
     * @param a 可选的不透明度分量。
     * @returns 该颜色的索引。
     */
    public addColor(r: number, g: number, b: number, a?: number): number {
        const assignAlpha =
            /**
             * 写入或补齐指定颜色索引的 Alpha 分量。
             * @param index 颜色索引。
             * @param alpha 可选的 Alpha 值；未提供时按不透明处理。
             */
            (index: number, alpha?: number): void => {
                if (alpha !== undefined) {
                    if (!this.hasColorAlpha) {
                        this.hasColorAlpha = true;
                        for (let i = 0; i < index; i++) this.colorAlphaData[i] = 1;
                    }
                    this.colorAlphaData[index] = alpha;
                } else if (this.hasColorAlpha) {
                    this.colorAlphaData[index] = 1;
                }
            };
        if (this.colorCache) {
            const candidateIndex = this.colorData.length / 3;
            const existing = this.colorCache.getOrAddOptional4(r, g, b, a, candidateIndex);
            if (existing !== candidateIndex) {
                assignAlpha(existing, a);
                return existing;
            }
            const index = candidateIndex;
            this.colorData.push(r, g, b);
            assignAlpha(index, a);
            return index;
        }
        const index = this.colorData.length / 3;
        this.colorData.push(r, g, b);
        assignAlpha(index, a);
        return index;
    }

    /**
     * 添加切线（xyzw），返回切线索引。
     * @param x 切线 x 分量。
     * @param y 切线 y 分量。
     * @param z 切线 z 分量。
     * @param w 切线手性符号，默认 1。
     * @returns 新建或复用缓存的切线索引。
     */
    public addTangent(x: number, y: number, z: number, w = 1): number {
        const index = this.tangentData.length / 4;
        if (this.tangentCache) {
            const existing = this.tangentCache.getOrAdd4(x, y, z, w, index);
            if (existing !== index) return existing;
            this.tangentData.push(x, y, z, w);
            return index;
        }
        this.tangentData.push(x, y, z, w);
        return index;
    }

    /**
     * 校验索引列表中的每个下标都在 [0, limit) 范围内且为整数。
     * @param list 待校验的索引列表。
     * @param limit 可用的索引上限（不含）。
     * @param label 错误信息中的属性名称。
     */
    private validateIndexList(list: ArrayLike<number>, limit: number, label: string): void {
        for (let i = 0; i < list.length; i++) {
            const index = list[i];
            if (!Number.isInteger(index) || index < 0 || index >= limit) {
                throw new RangeError(`${label} 索引越界: [${i}] = ${index}（可用数量 ${limit}）。`);
            }
        }
    }

    /**
     * 添加多边形面。面角按顺序引用顶点/UV/法线/颜色/切线索引空间。
     * 未提供对应属性索引时，该面的对应索引数组为空。
     * @param vertexIndices 顶点索引列表，长度至少为 3。
     * @param options 可选的 UV/法线/颜色/切线索引以及材质、分组等面属性。
     */
    public addFace(vertexIndices: ArrayLike<number>, options: AddFaceOptions = {}): void {
        if (vertexIndices.length < 3) throw new RangeError("面至少需要 3 个顶点索引。");
        this.validateIndexList(vertexIndices, this.vertexCount, "顶点");
        const face: any = options.extra ? { ...options.extra } : {};
        face.vertexIndices = copyIndexList(vertexIndices);
        if (options.uvs && options.uvs.length > 0) {
            if (options.uvs.length !== vertexIndices.length) throw new RangeError("UV 索引数量必须与面顶点数一致。");
            this.validateIndexList(options.uvs, this.uvCount, "UV");
            face.textureIndices = copyIndexList(options.uvs);
        } else {
            face.textureIndices = [];
        }
        if (options.normals && options.normals.length > 0) {
            if (options.normals.length !== vertexIndices.length) throw new RangeError("法线索引数量必须与面顶点数一致。");
            this.validateIndexList(options.normals, this.normalCount, "法线");
            face.normalIndices = copyIndexList(options.normals);
        } else {
            face.normalIndices = [];
        }
        if (options.colors && options.colors.length > 0) {
            if (options.colors.length !== vertexIndices.length) throw new RangeError("颜色索引数量必须与面顶点数一致。");
            this.validateIndexList(options.colors, this.colorCount, "颜色");
            face.colorIndices = copyIndexList(options.colors);
        }
        if (options.tangents && options.tangents.length > 0) {
            if (options.tangents.length !== vertexIndices.length) throw new RangeError("切线索引数量必须与面顶点数一致。");
            this.validateIndexList(options.tangents, this.tangentCount, "切线");
            face.tangentIndices = copyIndexList(options.tangents);
        } else {
            face.tangentIndices = [];
        }
        if (options.material !== undefined) face.material = options.material;
        if (options.group !== undefined) face.group = options.group;
        if (options.smoothingGroup !== undefined) face.smoothingGroup = options.smoothingGroup;
        if (options.mergingGroup !== undefined) face.mergingGroup = options.mergingGroup;
        if (options.lod !== undefined) face.lod = options.lod;
        if (options.map !== undefined) face.map = options.map;
        this.faces.push(face as Face);
    }

    /**
     * 添加三角形面。
     * @param a 第一个顶点的索引。
     * @param b 第二个顶点的索引。
     * @param c 第三个顶点的索引。
     * @param options 可选的 UV/法线/颜色/切线索引以及材质、分组等面属性。
     */
    public addTriangle(a: number, b: number, c: number, options?: AddFaceOptions): void {
        const vertexCount = this.vertexCount;
        if (!Number.isInteger(a) || a < 0 || a >= vertexCount) {
            throw new RangeError(`顶点 索引越界: [0] = ${a}（可用数量 ${vertexCount}）。`);
        }
        if (!Number.isInteger(b) || b < 0 || b >= vertexCount) {
            throw new RangeError(`顶点 索引越界: [1] = ${b}（可用数量 ${vertexCount}）。`);
        }
        if (!Number.isInteger(c) || c < 0 || c >= vertexCount) {
            throw new RangeError(`顶点 索引越界: [2] = ${c}（可用数量 ${vertexCount}）。`);
        }
        const opts = options ?? {};
        const face: any = opts.extra ? { ...opts.extra } : {};
        const vertexIndices = new Uint32Array(3);
        vertexIndices[0] = a;
        vertexIndices[1] = b;
        vertexIndices[2] = c;
        face.vertexIndices = vertexIndices;
        if (opts.uvs && opts.uvs.length > 0) {
            if (opts.uvs.length !== 3) throw new RangeError("UV 索引数量必须与面顶点数一致。");
            this.validateIndexList(opts.uvs, this.uvCount, "UV");
            face.textureIndices = copyIndexList(opts.uvs);
        } else {
            face.textureIndices = [];
        }
        if (opts.normals && opts.normals.length > 0) {
            if (opts.normals.length !== 3) throw new RangeError("法线索引数量必须与面顶点数一致。");
            this.validateIndexList(opts.normals, this.normalCount, "法线");
            face.normalIndices = copyIndexList(opts.normals);
        } else {
            face.normalIndices = [];
        }
        if (opts.colors && opts.colors.length > 0) {
            if (opts.colors.length !== 3) throw new RangeError("颜色索引数量必须与面顶点数一致。");
            this.validateIndexList(opts.colors, this.colorCount, "颜色");
            face.colorIndices = copyIndexList(opts.colors);
        }
        if (opts.tangents && opts.tangents.length > 0) {
            if (opts.tangents.length !== 3) throw new RangeError("切线索引数量必须与面顶点数一致。");
            this.validateIndexList(opts.tangents, this.tangentCount, "切线");
            face.tangentIndices = copyIndexList(opts.tangents);
        } else {
            face.tangentIndices = [];
        }
        if (opts.material !== undefined) face.material = opts.material;
        if (opts.group !== undefined) face.group = opts.group;
        if (opts.smoothingGroup !== undefined) face.smoothingGroup = opts.smoothingGroup;
        if (opts.mergingGroup !== undefined) face.mergingGroup = opts.mergingGroup;
        if (opts.lod !== undefined) face.lod = opts.lod;
        if (opts.map !== undefined) face.map = opts.map;
        this.faces.push(face as Face);
    }

    /**
     * 添加点（引用顶点索引数组）。
     * @param vertexIndices 组成该点的顶点索引。
     */
    public addPoint(vertexIndices: ArrayLike<number>): void {
        const list = Array.from(vertexIndices, Number);
        this.validateIndexList(list, this.vertexCount, "点");
        this.points.push(list);
    }

    /**
     * 添加线/折线（引用顶点索引数组）。
     * @param vertexIndices 构成折线的顶点索引序列。
     */
    public addLine(vertexIndices: ArrayLike<number>): void {
        const list = Array.from(vertexIndices, Number);
        this.validateIndexList(list, this.vertexCount, "线");
        this.lines.push(list);
    }

    /**
     * 生成最终 Mesh（全部数组为紧凑 TypedArray）。
     * @param name 输出网格名称，默认 "Mesh"。
     * @param type 几何类型，默认 GeometryType.Mesh。
     * @returns 构建完成的网格对象。
     */
    public build(name = "Mesh", type: GeometryType = GeometryType.Mesh): Mesh {
        const reuseStoredArrays = !this.materialized;
        const u32 =
            /**
             * 将索引数组转换为紧凑的 Uint32Array，空值复用共享空数组。
             * @param values 待转换的索引值。
             * @returns 紧凑的 Uint32Array。
             */
            (values: ArrayLike<number> | undefined | null): Uint32Array => {
                if (!values || values.length === 0) return EMPTY_UINT32;
                if (values instanceof Uint32Array) {
                    if (reuseStoredArrays) return values;
                    return values.slice();
                }
                const out = new Uint32Array(values.length);
                for (let i = 0; i < out.length; i++) out[i] = values[i];
                return out;
            };
        const mesh: Mesh = {
            type,
            name,
            vertices: Float32Array.from(this.vertexData),
            faces: this.faces.map(face => {
                const result: any = { ...face };
                result.vertexIndices = u32(face.vertexIndices);
                result.textureIndices = u32(face.textureIndices);
                result.normalIndices = u32(face.normalIndices);
                result.tangentIndices = u32(face.tangentIndices);
                if (face.colorIndices !== undefined) {
                    result.colorIndices = u32(face.colorIndices);
                }
                if (reuseStoredArrays) {
                    // 第一次 build 返回的类型化数组由调用方持有；builder 内部保留独立副本，
                    // 保持旧语义：之后修改输出或再次 build 不会互相影响。
                    const stored = face as any;
                    stored.vertexIndices = result.vertexIndices.length > 0 ? result.vertexIndices.slice() : EMPTY_UINT32;
                    stored.textureIndices = result.textureIndices.length > 0 ? result.textureIndices.slice() : EMPTY_UINT32;
                    stored.normalIndices = result.normalIndices.length > 0 ? result.normalIndices.slice() : EMPTY_UINT32;
                    stored.tangentIndices = result.tangentIndices.length > 0 ? result.tangentIndices.slice() : EMPTY_UINT32;
                    if (result.colorIndices !== undefined) {
                        stored.colorIndices = result.colorIndices.length > 0 ? result.colorIndices.slice() : EMPTY_UINT32;
                    }
                }
                return result as Face;
            }),
            points: this.points.map(point => point.slice()),
            lines: this.lines.map(line => line.slice()),
            curves: [],
            curves2D: [],
            surfaces: [],
            connectivities: [],
            specialCurves: [],
            specialPoints: []
        };
        if (this.uvData.length > 0) mesh.textureCoordinates = Float32Array.from(this.uvData);
        if (this.hasUvW) mesh.textureCoordinateW = Float32Array.from(this.uvWData);
        if (this.normalData.length > 0) mesh.normals = Float32Array.from(this.normalData);
        if (this.colorData.length > 0) {
            mesh.colors = Float32Array.from(this.colorData);
            if (this.hasColorAlpha) mesh.colorAlphas = Float32Array.from(this.colorAlphaData);
        }
        if (this.tangentData.length > 0) mesh.tangents = Float32Array.from(this.tangentData);
        this.materialized = true;
        return mesh;
    }
}

/** 索引三角形网格数据（glTF/USD/PLY 等按顶点共享属性的场景）。 */
export interface IndexedTriangleMeshInput {
    /** 顶点位置，xyz 交错（stride 3）。 */
    positions: ArrayLike<number>;
    /** 三角形索引；省略时按顺序使用 0..count-1。 */
    indices?: ArrayLike<number> | null;
    /** 顶点法线（stride 3）。 */
    normals?: ArrayLike<number> | null;
    /** 顶点 UV（stride 2）。 */
    uvs?: ArrayLike<number> | null;
    /** 顶点颜色（由 colorStride 指定 stride 3 或 4）。 */
    colors?: ArrayLike<number> | null;
    /** 颜色数组的每顶点分量数（3 为 RGB，4 为 RGBA），默认 3。 */
    colorStride?: 3 | 4;
    /** 顶点切线（stride 4）。 */
    tangents?: ArrayLike<number> | null;
    /** 应用到所有面的材质名。 */
    material?: string;
}

/**
 * 由按顶点共享的索引三角形数据直接创建 Mesh。
 * 所有属性数组按顶点数量校验，索引越界或数量非 3 的倍数会抛出错误。
 * 输入属性数组会被复制；为降低大网格内存，存在属性的面在全局索引一致时会共享同一
 * `Uint32Array`（vertex/texture/normal/tangent/colorIndices），该数组应视为只读；
 * 需要单独修改某一语义字段时请先复制该字段数组。
 * @param name 输出网格名称。
 * @param input 按顶点共享位置的网格数据与属性数组。
 * @returns 构建完成的三角形网格对象。
 */
export function createIndexedTriangleMesh(name: string, input: IndexedTriangleMeshInput): Mesh {
    const pos = input.positions;
    if (pos.length % 3 !== 0) throw new RangeError(`positions 长度 ${pos.length} 不是 3 的倍数。`);
    const vertexCount = pos.length / 3;
    const vertices = new Float32Array(vertexCount * 4);
    for (let i = 0, o = 0; i < pos.length; i += 3, o += 4) {
        vertices[o] = pos[i];
        vertices[o + 1] = pos[i + 1];
        vertices[o + 2] = pos[i + 2];
        vertices[o + 3] = 1;
    }

    let normals: Float32Array | undefined;
    if (input.normals && input.normals.length > 0) {
        if (input.normals.length !== vertexCount * 3) throw new RangeError(`normals 长度 ${input.normals.length} 与顶点数 ${vertexCount} 不匹配。`);
        normals = Float32Array.from(input.normals);
    }
    let uvs: Float32Array | undefined;
    if (input.uvs && input.uvs.length > 0) {
        if (input.uvs.length !== vertexCount * 2) throw new RangeError(`uvs 长度 ${input.uvs.length} 与顶点数 ${vertexCount} 不匹配。`);
        uvs = Float32Array.from(input.uvs);
    }
    let colors: Float32Array | undefined;
    let colorAlphas: Float32Array | undefined;
    const colorStride = input.colorStride ?? 3;
    if (input.colors && input.colors.length > 0) {
        if (colorStride !== 3 && colorStride !== 4) throw new RangeError(`colorStride 必须为 3 或 4，实际 ${colorStride}。`);
        if (input.colors.length !== vertexCount * colorStride) throw new RangeError(`colors 长度 ${input.colors.length} 与顶点数 ${vertexCount}×${colorStride} 不匹配。`);
        colors = new Float32Array(vertexCount * 3);
        if (colorStride === 4) colorAlphas = new Float32Array(vertexCount);
        for (let v = 0; v < vertexCount; v++) {
            const src = v * colorStride;
            const dst = v * 3;
            colors[dst] = input.colors[src];
            colors[dst + 1] = input.colors[src + 1];
            colors[dst + 2] = input.colors[src + 2];
            if (colorAlphas) colorAlphas[v] = input.colors[src + 3];
        }
    }
    let tangents: Float32Array | undefined;
    if (input.tangents && input.tangents.length > 0) {
        if (input.tangents.length !== vertexCount * 4) throw new RangeError(`tangents 长度 ${input.tangents.length} 与顶点数 ${vertexCount} 不匹配。`);
        tangents = Float32Array.from(input.tangents);
    }

    const indexCount = input.indices ? input.indices.length : vertexCount;
    if (indexCount % 3 !== 0) throw new RangeError(`三角形索引数量 ${indexCount} 不是 3 的倍数。`);
    const faces: Face[] = new Array(indexCount / 3);
    for (let t = 0, fi = 0; t < indexCount; t += 3, fi++) {
        const i0 = input.indices ? Number(input.indices[t]) : t;
        const i1 = input.indices ? Number(input.indices[t + 1]) : t + 1;
        const i2 = input.indices ? Number(input.indices[t + 2]) : t + 2;
        for (const idx of [i0, i1, i2]) {
            if (!Number.isInteger(idx) || idx < 0 || idx >= vertexCount) {
                throw new RangeError(`三角形索引越界：${idx}（顶点数 ${vertexCount}）。`);
            }
        }
        const triangleIndices = Uint32Array.of(i0, i1, i2);
        const face: any = {
            vertexIndices: triangleIndices,
            textureIndices: uvs ? triangleIndices : EMPTY_UINT32,
            normalIndices: normals ? triangleIndices : EMPTY_UINT32,
            tangentIndices: tangents ? triangleIndices : EMPTY_UINT32
        };
        if (colors) face.colorIndices = triangleIndices;
        if (input.material !== undefined) face.material = input.material;
        faces[fi] = face as Face;
    }

    const mesh: Mesh = {
        type: GeometryType.Mesh,
        name,
        vertices,
        faces,
        points: [],
        lines: [],
        curves: [],
        curves2D: [],
        surfaces: [],
        connectivities: [],
        specialCurves: [],
        specialPoints: []
    };
    if (uvs) mesh.textureCoordinates = uvs;
    if (normals) mesh.normals = normals;
    if (colors) {
        mesh.colors = colors;
        if (colorAlphas) mesh.colorAlphas = colorAlphas;
    }
    if (tangents) mesh.tangents = tangents;
    return mesh;
}

/**
 * 对网格应用矩阵变换（位置 xyzw 与法线/切线方向；保持索引不变）。
 * @param mesh 将被就地修改的网格对象。
 * @param matrix 行向量 4×4 变换矩阵。
 * @returns 传入的网格对象（便于链式调用）。
 */
export function transformMeshInPlace(mesh: Mesh, matrix: ArrayLike<number>): Mesh {
    const m = matrix;
    const detNegative = determinantMat4(m) < 0;
    const vertices = mesh.vertices;
    const m0 = m[0], m1 = m[1], m2 = m[2];
    const m4 = m[4], m5 = m[5], m6 = m[6];
    const m8 = m[8], m9 = m[9], m10 = m[10];
    const m12 = m[12], m13 = m[13], m14 = m[14];
    for (let i = 0; i < vertices.length; i += 4) {
        const x = vertices[i], y = vertices[i + 1], z = vertices[i + 2], w = vertices[i + 3];
        vertices[i] = x * m0 + y * m4 + z * m8 + w * m12;
        vertices[i + 1] = x * m1 + y * m5 + z * m9 + w * m13;
        vertices[i + 2] = x * m2 + y * m6 + z * m10 + w * m14;
    }
    // 法线使用逆转置矩阵以正确处理非均匀缩放；切线作为方向向量使用原矩阵线性部分。
    if (mesh.normals) {
        const nm = normalMatrix3Mat4(matrix);
        const normals = mesh.normals;
        for (let i = 0; i < normals.length; i += 3) {
            const x = normals[i], y = normals[i + 1], z = normals[i + 2];
            const nx = x * nm[0] + y * nm[3] + z * nm[6];
            const ny = x * nm[1] + y * nm[4] + z * nm[7];
            const nz = x * nm[2] + y * nm[5] + z * nm[8];
            const len = Math.hypot(nx, ny, nz) || 1;
            normals[i] = nx / len;
            normals[i + 1] = ny / len;
            normals[i + 2] = nz / len;
        }
    }
    if (mesh.tangents) {
        const tangents = mesh.tangents;
        const flipW = detNegative ? -1 : 1;
        for (let i = 0; i < tangents.length; i += 4) {
            const x = tangents[i], y = tangents[i + 1], z = tangents[i + 2];
            const tx = x * m0 + y * m4 + z * m8;
            const ty = x * m1 + y * m5 + z * m9;
            const tz = x * m2 + y * m6 + z * m10;
            const len = Math.hypot(tx, ty, tz) || 1;
            tangents[i] = tx / len;
            tangents[i + 1] = ty / len;
            tangents[i + 2] = tz / len;
            tangents[i + 3] *= flipW;
        }
    }
    // 镜像变换（负行列式）会反转面绕序；将每个面的角顺序整体反向（保留首角），
    // 对三角面等价于交换第 2/3 个角，对 n-gon 才能保持相同的环拓扑与面积。
    if (detNegative) {
        const flipped = new Set<ArrayLike<number>>();
        const flipOrder =
            /**
             * 原地反转索引数组的角顺序（保留首角），以恢复镜像后的面绕序。
             * @param indices 待反转的索引数组。
             */
            (indices: ArrayLike<number> | undefined | null): void => {
                if (!indices || indices.length < 3) return;
                if (flipped.has(indices)) return;
                flipped.add(indices);
                const target = indices as any;
                let left = 1;
                let right = target.length - 1;
                while (left < right) {
                    const tmp = target[left];
                    target[left] = target[right];
                    target[right] = tmp;
                    left++;
                    right--;
                }
            };
        for (const face of mesh.faces) {
            flipOrder(face.vertexIndices);
            flipOrder(face.textureIndices);
            flipOrder(face.normalIndices);
            flipOrder(face.tangentIndices);
            flipOrder(face.colorIndices);
            flipOrder((face as any).binormalIndices);
        }
    }
    return mesh;
}

/**
 * 深拷贝 Mesh 的可变数据（用于同一网格被多个场景节点引用时）。
 * @param mesh 源网格。
 * @param name 克隆后的网格名称，默认沿用源网格名称。
 * @returns 深拷贝得到的新网格对象。
 */
export function cloneMesh(mesh: Mesh, name = mesh.name): Mesh {
    const cloneIndexArray =
        /**
         * 拷贝一份索引数组，空数组复用共享空常量。
         * @param values 待拷贝的索引数组。
         * @returns 独立拷贝的 Uint32Array。
         */
        (values: ArrayLike<number>): Uint32Array => {
            const source = values instanceof Uint32Array ? values : Uint32Array.from(values);
            if (source.length === 0) return EMPTY_UINT32;
            return source.slice();
        };
    const clone: Mesh = {
        ...mesh,
        name,
        vertices: mesh.vertices.slice(),
        faces: mesh.faces.map(face => {
            // 同一面内共享的索引数组（glTF/多边形常见）在克隆后保持共享，空数组共享全局 EMPTY_UINT32。
            const origV = face.vertexIndices;
            const origT = face.textureIndices;
            const origN = face.normalIndices;
            const origTan = face.tangentIndices;
            const clonedV = cloneIndexArray(origV);
            const clonedT = origT === origV ? clonedV : cloneIndexArray(origT ?? []);
            const clonedN = origN === origV ? clonedV : origN === origT ? clonedT : cloneIndexArray(origN ?? []);
            const clonedTan = origTan === origV ? clonedV : origTan === origT ? clonedT : origTan === origN ? clonedN : cloneIndexArray(origTan ?? []);
            const clonedFace: any = {
                ...face,
                vertexIndices: clonedV,
                textureIndices: clonedT,
                normalIndices: clonedN,
                tangentIndices: clonedTan
            };
            if (face.colorIndices !== undefined) {
                const origC = face.colorIndices;
                clonedFace.colorIndices = origC === origV ? clonedV : origC === origT ? clonedT : origC === origN ? clonedN : origC === origTan ? clonedTan : cloneIndexArray(origC);
            }
            const origBinormal = (face as any).binormalIndices;
            if (origBinormal !== undefined) {
                clonedFace.binormalIndices = origBinormal === origV ? clonedV
                    : origBinormal === origT ? clonedT
                    : origBinormal === origN ? clonedN
                    : origBinormal === origTan ? clonedTan
                    : cloneIndexArray(origBinormal);
            }
            return clonedFace as Face;
        }),
        points: mesh.points.map(p => p.slice()),
        lines: mesh.lines.map(l => l.slice()),
        curves: mesh.curves.map(c => ({
            ...c,
            vertexIndices: c.vertexIndices.slice(),
            basisMatrix: c.basisMatrix?.slice(),
            parameters: c.parameters?.slice()
        })),
        curves2D: mesh.curves2D.map(c => ({
            ...c,
            parameterVertexIndices: c.parameterVertexIndices.slice(),
            basisMatrix: c.basisMatrix?.slice()
        })),
        surfaces: mesh.surfaces.map(s => ({
            ...s,
            vertexIndices: s.vertexIndices.slice(),
            textureIndices: s.textureIndices.slice(),
            normalIndices: s.normalIndices.slice(),
            basisMatrixU: s.basisMatrixU?.slice(),
            basisMatrixV: s.basisMatrixV?.slice(),
            trimmingLoops: s.trimmingLoops?.map(loop => loop.slice()),
            holeLoops: s.holeLoops?.map(loop => loop.slice()),
            specialCurveIndices: s.specialCurveIndices?.slice(),
            specialPointIndices: s.specialPointIndices?.slice(),
            parametersU: s.parametersU?.slice(),
            parametersV: s.parametersV?.slice()
        })),
        connectivities: mesh.connectivities.map(c => ({ ...c })),
        specialCurves: mesh.specialCurves.map(c => ({ ...c, curve2DIndices: c.curve2DIndices.slice() })),
        specialPoints: mesh.specialPoints.map(p => ({ ...p, parameterVertexIndices: p.parameterVertexIndices.slice() }))
    };
    if (mesh.textureCoordinates) clone.textureCoordinates = mesh.textureCoordinates.slice();
    if (mesh.textureCoordinateW) clone.textureCoordinateW = mesh.textureCoordinateW.slice();
    if (mesh.normals) clone.normals = mesh.normals.slice();
    if (mesh.colors) clone.colors = mesh.colors.slice();
    if (mesh.colorAlphas) clone.colorAlphas = mesh.colorAlphas.slice();
    if (mesh.tangents) clone.tangents = mesh.tangents.slice();
    if (mesh.parameterVertices) clone.parameterVertices = mesh.parameterVertices.slice();
    if (mesh.cacheDeformers) clone.cacheDeformers = mesh.cacheDeformers.map(c => ({ ...c }));
    if (mesh.vertexCacheFrames) clone.vertexCacheFrames = mesh.vertexCacheFrames.map(frame => frame.slice());
    if (mesh.skin) {
        const cloneMatrix =
            /**
             * 深拷贝绑定矩阵的数值（兼容数组、TypedArray 与带 values() 的矩阵包装对象）。
             * @param m 待拷贝的矩阵或矩阵包装对象。
             * @returns 拷贝后的矩阵值；无法识别的对象按原引用返回。
             */
            (m: any): any => {
                if (!m) return m;
                const matrixValues = !Array.isArray(m) && typeof m.values !== "function" ? m.values : undefined;
                const values: any = matrixValues ?? m;
                if (ArrayBuffer.isView(values) || Array.isArray(values)) {
                    const arr = Array.from(values as any);
                    if (matrixValues !== undefined) {
                        return new m.constructor(...arr);
                    }
                    return typeof (values as any).slice === "function" ? (values as any).slice() : arr;
                }
                return m;
            };
        clone.skin = {
            ...mesh.skin,
            joints: mesh.skin.joints.map(j => ({
                ...j,
                inverseBindMatrix: cloneMatrix(j.inverseBindMatrix),
                transform: cloneMatrix(j.transform),
                transformAssociateModel: j.transformAssociateModel?.slice()
            })),
            jointOffsets: mesh.skin.jointOffsets.slice(),
            jointIndices: mesh.skin.jointIndices.slice(),
            jointWeights: mesh.skin.jointWeights.slice()
        };
    }
    if (mesh.morphTargets) {
        clone.morphTargets = mesh.morphTargets.map(target => ({
            ...target,
            positions: target.positions?.slice(),
            normals: target.normals?.slice(),
            tangents: target.tangents?.slice(),
            vertexIndices: target.vertexIndices instanceof Uint32Array ? target.vertexIndices.slice() : target.vertexIndices?.slice()
        }));
    }
    // 保持多图层集合与主层之间的别名关系（FBX/glTF 约定 sets[0] 与主层共享同一数组）。
    if (mesh.uvSets) {
        const sharedMain = mesh.textureCoordinates !== undefined && mesh.uvSets[0]?.textureCoordinates === mesh.textureCoordinates;
        clone.uvSets = mesh.uvSets.map((s, i) => ({
            ...s,
            textureCoordinates: i === 0 && sharedMain ? clone.textureCoordinates! : s.textureCoordinates.slice()
        }));
    }
    if (mesh.normalSets) {
        const sharedMain = mesh.normals !== undefined && mesh.normalSets[0]?.normals === mesh.normals;
        clone.normalSets = mesh.normalSets.map((s, i) => ({
            ...s,
            normals: i === 0 && sharedMain ? clone.normals! : s.normals.slice()
        }));
    }
    if (mesh.colorSets) {
        const sharedMain = mesh.colors !== undefined && mesh.colorSets[0]?.colors === mesh.colors;
        clone.colorSets = mesh.colorSets.map((s, i) => ({
            ...s,
            colors: i === 0 && sharedMain ? clone.colors! : s.colors.slice(),
            colorAlphas: s.colorAlphas
                ? (i === 0 && mesh.colorAlphas !== undefined && s.colorAlphas === mesh.colorAlphas ? clone.colorAlphas! : s.colorAlphas.slice())
                : undefined
        }));
    }
    if (mesh.tangentSets) {
        const sharedMain = mesh.tangents !== undefined && mesh.tangentSets[0]?.tangents === mesh.tangents;
        clone.tangentSets = mesh.tangentSets.map((s, i) => ({
            ...s,
            tangents: i === 0 && sharedMain ? clone.tangents! : s.tangents.slice()
        }));
    }
    // glTF/USD 等扩展字段的可变数组/对象递归深拷贝（保留 JSON 简单值，避免多实例共享嵌套扩展）。
    const sourceAny = mesh as any;
    const cloneAny = clone as any;
    const seen = new WeakMap<object, any>();
    const cloneAux =
        /**
         * 递归深拷贝扩展字段中的数组与普通对象，并保持类实例引用。
         * @param value 任意扩展字段值。
         * @returns 深拷贝后的值。
         */
        (value: any): any => {
            if (value === null || typeof value !== "object") return value;
            if (ArrayBuffer.isView(value)) return typeof (value as any).slice === "function" ? (value as any).slice() : value;
            if (seen.has(value)) return seen.get(value);
            const proto = Object.getPrototypeOf(value);
            if (Array.isArray(value)) {
                const out: any[] = [];
                seen.set(value, out);
                for (const item of value) out.push(cloneAux(item));
                return out;
            }
            if (proto === Object.prototype || proto === null) {
                const out: any = {};
                seen.set(value, out);
                for (const key of Object.keys(value)) out[key] = cloneAux(value[key]);
                return out;
            }
            // Matrix 等类实例或不可枚举对象保持引用（扩展数据通常为 JSON-like）。
            return value;
        };
    for (const key of ["primitiveInfos", "lineMaterials", "pointMaterials", "uvSetChannels", "weights", "extensions", "compressionFallback"]) {
        if (sourceAny[key] === undefined) continue;
        cloneAny[key] = cloneAux(sourceAny[key]);
    }
    return clone;
}
