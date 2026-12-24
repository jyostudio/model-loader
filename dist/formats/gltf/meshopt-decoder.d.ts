/**
 * 纯 TypeScript 解码器，用于处理 EXT_meshopt_compression 使用的
 * meshoptimizer 位流（属性流、三角形索引流和索引序列，以及
 * octahedral/quaternion/exponential/color 滤镜）。
 *
 * 算法移植自 MIT 许可的 meshoptimizer 参考解码器
 * （Copyright (c) 2016-2026 Arseny Kapoulkine；详见 THIRD_PARTY_NOTICES.md），
 * 并加入严格的边界与溢出校验，使截断或格式错误的位流抛出明确的 Error，
 * 而不会越界读取。
 */
/** EXT_meshopt_compression 支持的位流模式。 */
export type MeshoptMode = "ATTRIBUTES" | "TRIANGLES" | "INDICES";
/** 属性流支持的后处理滤镜名称。 */
export type MeshoptFilter = "NONE" | "OCTAHEDRAL" | "QUATERNION" | "EXPONENTIAL" | "COLOR";
/** 描述一次 EXT_meshopt_compression bufferView 解码请求。 */
export interface MeshoptDecodeRequest {
    /** 位流模式：ATTRIBUTES、TRIANGLES 或 INDICES。 */
    mode: string;
    /** 要解码的索引或元素数量。 */
    count: number;
    /** 每个元素占用的字节数。 */
    byteStride: number;
    /** 可选的后处理滤镜名称；省略时视为 NONE。 */
    filter?: string;
}
/**
 * 在解码前校验扩展层面的模式、滤镜、字节跨度与数量组合。
 * @param request 待校验的解码请求
 * @returns 校验通过后的位流模式
 */
export declare function validateMeshoptRequest(request: MeshoptDecodeRequest): MeshoptMode;
/**
 * 解码一个 EXT_meshopt_compression bufferView 的负载数据。
 * 返回长度为 `count * byteStride` 的解压后字节。
 * @param source 压缩后的位流字节
 * @param request 描述模式、数量、字节跨度和滤镜的解码请求
 * @returns 解压并按需还原后的 bufferView 字节
 */
export declare function decodeMeshoptBuffer(source: Uint8Array, request: MeshoptDecodeRequest): Uint8Array;
