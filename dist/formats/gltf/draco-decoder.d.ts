import type { AccessorArray } from "./accessor-reader.js";
/** 描述需要从 Draco 流中读取的一个 glTF accessor 属性。 */
export interface DracoAttributeRequest {
    /** glTF 属性语义名，例如 POSITION、NORMAL 或 TEXCOORD_0。 */
    semantic: string;
    /** Draco 流中该属性对应的唯一标识符。 */
    uniqueId: number;
    /** glTF accessor 的分量类型代码（如 5126 表示 FLOAT）。 */
    componentType: number;
    /** 每个顶点在该属性中包含的分量数量。 */
    componentCount: number;
    /** 是否将整数分量归一化为浮点区间内的值。 */
    normalized: boolean;
    /** glTF accessor 声明的元素数量，用于核对 Draco 中的顶点数。 */
    expectedCount: number;
}
/** 单个 Draco 图元解码后得到的几何数据。 */
export interface DracoDecodedPrimitive {
    /** 解码得到的顶点数量。 */
    numPoints: number;
    /** 解码得到的三角形数量。 */
    numFaces: number;
    /** 按属性语义名索引的类型化数组映射。 */
    attributes: Map<string, AccessorArray>;
    /** 以每三个连续元素构成一个三角形的 Uint32 索引数组。 */
    indices?: Uint32Array;
}
/**
 * 将单个 Draco bufferView 同步解码为类型化 accessor 数据。
 * 仅支持三角网格，这是 KHR_draco_mesh_compression 的限制。
 * @param streamBytes 压缩后的 Draco 位流字节
 * @param requests 需要读取并校验的属性请求列表
 * @returns 顶点数、三角形数、各属性数组与三角形索引
 */
export declare function decodeDracoPrimitive(streamBytes: Uint8Array, requests: DracoAttributeRequest[]): DracoDecodedPrimitive;
