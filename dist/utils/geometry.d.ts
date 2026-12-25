/**
 * 统一网格构建工具：保证所有格式加载器产出与 core.Model 契约一致的 TypedArray 网格。
 */
import { GeometryType, type Face, type Mesh, type Model } from "../core/model.js";
/**
 * 创建空模型壳，包含各格式加载器统一的必需字段。
 * @param name 模型名称，默认 "Model"。
 * @param format 可选的格式族标识，写入时转换为小写。
 * @returns 空的模型对象。
 */
export declare function createEmptyModel(name?: string, format?: string): Model;
/**
 * 创建一个空网格对象（字段齐全，可直接填充）。
 * @param name 网格名称，默认 "Mesh"。
 * @param type 几何类型，默认 GeometryType.Mesh。
 * @returns 空的网格对象。
 */
export declare function createEmptyMesh(name?: string, type?: GeometryType): Mesh;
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
 * 灵活的索引网格构建器：
 * - 顶点位置始终以 xyzw（4 float/顶点）存储；
 * - UV、法线、颜色、切线拥有独立索引空间，兼容 OBJ/DAE/3DS 等按面角引用的格式；
 * - 也可用于 glTF/STL 等按顶点共享属性的场景；
 * - 可选去重（按 Float32 精确值），用于 STL 等三角汤格式。
 */
export declare class MeshBuilder {
    /** 顶点位置缓冲，按 xyzw 交错存放。 */
    private readonly vertexData;
    /** 法线缓冲，按 xyz 交错存放。 */
    private readonly normalData;
    /** UV 缓冲，按 uv 交错存放。 */
    private readonly uvData;
    /** UV 第三分量（w）缓冲，出现显式 w 后才有意义。 */
    private readonly uvWData;
    /** 颜色缓冲，按 rgb 交错存放。 */
    private readonly colorData;
    /** 颜色 Alpha 缓冲，出现显式 Alpha 后才有意义。 */
    private readonly colorAlphaData;
    /** 切线缓冲，按 xyzw 交错存放。 */
    private readonly tangentData;
    /** 待输出的面列表。 */
    private readonly faces;
    /** 待输出的点列表（每个点是一组顶点索引）。 */
    private readonly points;
    /** 待输出的线列表（每条线是一组顶点索引）。 */
    private readonly lines;
    /** 是否出现过带第三分量的 UV。 */
    private hasUvW;
    /** 是否出现过显式 Alpha 颜色。 */
    private hasColorAlpha;
    /** 是否已经执行过 build；重复 build 时对已有 Uint32Array 做独立复制，避免输出共享同一数组。 */
    private materialized;
    /** 顶点位置去重缓存（规范化 Float32 位键 → 顶点索引）；未启用时为空。 */
    private readonly positionCache?;
    /** 法线去重缓存（规范化 Float32 位键 → 法线索引）；未启用时为空。 */
    private readonly normalCache?;
    /** UV 去重缓存（规范化 Float32 位键 → UV 索引）；未启用时为空。 */
    private readonly uvCache?;
    /** 颜色去重缓存（规范化 Float32 位键 → 颜色索引）；未启用时为空。 */
    private readonly colorCache?;
    /** 切线去重缓存（规范化 Float32 位键 → 切线索引）；未启用时为空。 */
    private readonly tangentCache?;
    /**
     * 创建网格构建器，可分别对各类属性启用按 Float32 精确值的去重。
     * @param options 各类属性的去重开关；默认全部关闭。
     */
    constructor(options?: {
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
    });
    /**
     * 获取当前顶点数量。
     * @returns 已添加的顶点数量。
     */
    get vertexCount(): number;
    /**
     * 获取当前法线数量。
     * @returns 已添加的法线数量。
     */
    get normalCount(): number;
    /**
     * 获取当前 UV 数量。
     * @returns 已添加的 UV 数量。
     */
    get uvCount(): number;
    /**
     * 获取当前颜色数量。
     * @returns 已添加的颜色数量。
     */
    get colorCount(): number;
    /**
     * 获取当前切线数量。
     * @returns 已添加的切线数量。
     */
    get tangentCount(): number;
    /**
     * 获取当前面数量。
     * @returns 已添加的面数量。
     */
    get faceCount(): number;
    /**
     * 添加顶点（xyzw），返回顶点索引。
     * @param x 顶点 x 坐标。
     * @param y 顶点 y 坐标。
     * @param z 顶点 z 坐标。
     * @param w 齐次坐标分量，默认 1。
     * @returns 该顶点在顶点缓冲中的索引。
     */
    addVertex(x: number, y: number, z: number, w?: number): number;
    /**
     * 按 Float32 精确值去重添加顶点。
     * @param x 顶点 x 坐标。
     * @param y 顶点 y 坐标。
     * @param z 顶点 z 坐标。
     * @param w 齐次坐标分量，默认 1。
     * @returns 去重后（或新建）的顶点索引。
     */
    addVertexUnique(x: number, y: number, z: number, w?: number): number;
    /**
     * 添加法线，返回法线索引。
     * @param x 法线 x 分量。
     * @param y 法线 y 分量。
     * @param z 法线 z 分量。
     * @returns 新建或复用缓存的法线索引。
     */
    addNormal(x: number, y: number, z: number): number;
    /**
     * 添加 UV（可选第三分量 w），返回 UV 索引。
     * @param u 水平方向纹理坐标。
     * @param v 垂直方向纹理坐标。
     * @param w 可选的第三分量（OBJ vt 的 w）。
     * @returns 该 UV 的索引。
     */
    addUV(u: number, v: number, w?: number): number;
    /**
     * 添加颜色（RGB + 可选 Alpha），返回颜色索引。
     * @param r 红色分量。
     * @param g 绿色分量。
     * @param b 蓝色分量。
     * @param a 可选的不透明度分量。
     * @returns 该颜色的索引。
     */
    addColor(r: number, g: number, b: number, a?: number): number;
    /**
     * 添加切线（xyzw），返回切线索引。
     * @param x 切线 x 分量。
     * @param y 切线 y 分量。
     * @param z 切线 z 分量。
     * @param w 切线手性符号，默认 1。
     * @returns 新建或复用缓存的切线索引。
     */
    addTangent(x: number, y: number, z: number, w?: number): number;
    /**
     * 校验索引列表中的每个下标都在 [0, limit) 范围内且为整数。
     * @param list 待校验的索引列表。
     * @param limit 可用的索引上限（不含）。
     * @param label 错误信息中的属性名称。
     */
    private validateIndexList;
    /**
     * 添加多边形面。面角按顺序引用顶点/UV/法线/颜色/切线索引空间。
     * 未提供对应属性索引时，该面的对应索引数组为空。
     * @param vertexIndices 顶点索引列表，长度至少为 3。
     * @param options 可选的 UV/法线/颜色/切线索引以及材质、分组等面属性。
     */
    addFace(vertexIndices: ArrayLike<number>, options?: AddFaceOptions): void;
    /**
     * 添加三角形面。
     * @param a 第一个顶点的索引。
     * @param b 第二个顶点的索引。
     * @param c 第三个顶点的索引。
     * @param options 可选的 UV/法线/颜色/切线索引以及材质、分组等面属性。
     */
    addTriangle(a: number, b: number, c: number, options?: AddFaceOptions): void;
    /**
     * 添加点（引用顶点索引数组）。
     * @param vertexIndices 组成该点的顶点索引。
     */
    addPoint(vertexIndices: ArrayLike<number>): void;
    /**
     * 添加线/折线（引用顶点索引数组）。
     * @param vertexIndices 构成折线的顶点索引序列。
     */
    addLine(vertexIndices: ArrayLike<number>): void;
    /**
     * 生成最终 Mesh（全部数组为紧凑 TypedArray）。
     * @param name 输出网格名称，默认 "Mesh"。
     * @param type 几何类型，默认 GeometryType.Mesh。
     * @returns 构建完成的网格对象。
     */
    build(name?: string, type?: GeometryType): Mesh;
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
export declare function createIndexedTriangleMesh(name: string, input: IndexedTriangleMeshInput): Mesh;
/**
 * 对网格应用矩阵变换（位置 xyzw 与法线/切线方向；保持索引不变）。
 * @param mesh 将被就地修改的网格对象。
 * @param matrix 行向量 4×4 变换矩阵。
 * @returns 传入的网格对象（便于链式调用）。
 */
export declare function transformMeshInPlace(mesh: Mesh, matrix: ArrayLike<number>): Mesh;
/**
 * 深拷贝 Mesh 的可变数据（用于同一网格被多个场景节点引用时）。
 * @param mesh 源网格。
 * @param name 克隆后的网格名称，默认沿用源网格名称。
 * @returns 深拷贝得到的新网格对象。
 */
export declare function cloneMesh(mesh: Mesh, name?: string): Mesh;
