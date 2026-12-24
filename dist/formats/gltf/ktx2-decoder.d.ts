/** 单个 mip level 在 KTX2 文件中占用的数据范围。 */
export interface Ktx2LevelInfo {
    /** 该 mip level 数据在文件中的字节偏移。 */
    byteOffset: number;
    /** 该 mip level 在文件中占用的字节数。 */
    byteLength: number;
    /** 该 mip level 解压后的字节数。 */
    uncompressedByteLength: number;
}
/** 从 KTX2 容器头部、level index、DFD 与 KVD 解析出的基础元数据。 */
export interface Ktx2Metadata {
    /** VkFormat 枚举值；0 表示使用 Basis Universal 转码路径。 */
    vkFormat: number;
    /** KTX2 头部记录的 typeSize 字段值。 */
    typeSize: number;
    /** 纹理基础层级的像素宽度。 */
    width: number;
    /** 纹理基础层级的像素高度。 */
    height: number;
    /** 纹理深度；二维纹理归一化为 1。 */
    depth: number;
    /** 纹理数组层数；非数组纹理归一化为 1。 */
    layerCount: number;
    /** 面数；立方体贴图为 6，普通纹理为 1。 */
    faceCount: number;
    /** 文件中包含的 mip level 数量。 */
    levelCount: number;
    /** 超压缩方案：0 为无压缩，1 为 BasisLZ，2 为 Zstandard。 */
    supercompressionScheme: number;
    /** 数据格式描述符（DFD）的字节偏移。 */
    dfdByteOffset: number;
    /** 数据格式描述符（DFD）的字节长度。 */
    dfdByteLength: number;
    /** 键值数据（KVD）的字节偏移。 */
    kvdByteOffset: number;
    /** 键值数据（KVD）的字节长度。 */
    kvdByteLength: number;
    /** 超压缩全局数据（SGD）的字节偏移。 */
    sgdByteOffset: number;
    /** 超压缩全局数据（SGD）的字节长度。 */
    sgdByteLength: number;
    /** 按 mip level 顺序排列的数据范围列表。 */
    levels: Ktx2LevelInfo[];
    /** DFD 基础块中的颜色模型编号（163 为 ETC1S，166 为 UASTC）。 */
    colorModel?: number;
    /** DFD 基础块中的颜色原色编号。 */
    colorPrimaries?: number;
    /** DFD 基础块中的传递函数编号。 */
    transferFunction?: number;
    /** DFD 基础块中的标志字节。 */
    dfdFlags?: number;
    /** 是否识别为 Basis ETC1S 编码。 */
    etc1s: boolean;
    /** 是否识别为 Basis UASTC 编码。 */
    uastc: boolean;
    /** 是否应走 Basis Universal 转码路径。 */
    basis: boolean;
    /** KVD 中解析出的键值对；没有有效条目时省略。 */
    keyValues?: Record<string, string>;
}
/** KTX2 解码后得到的 RGBA8 图像及其容器元数据。 */
export interface Ktx2DecodeResult {
    /** 解码后图像的像素宽度。 */
    width: number;
    /** 解码后图像的像素高度。 */
    height: number;
    /** 按行优先排列的 RGBA8 像素数据（长度为 width * height * 4）。 */
    data: Uint8Array;
    /** 解码后的像素是否包含非全不透明的 alpha 值。 */
    hasAlpha: boolean;
    /** 与图像一同读取或更新的 KTX2 容器元数据。 */
    metadata: Ktx2Metadata;
    /** 经 Basis 转码时的来源编码格式；直接读取未压缩 KTX2 时省略。 */
    transcodedFrom?: "ETC1S" | "UASTC";
    /** Basis 转码器输出的纹理格式名；当前固定为 RGBA32。 */
    transcoderFormat?: string;
}
/**
 * 解析 KTX2 头部、level index、DFD 基础描述与 KVD 字符串，不解码像素。
 * @param bytes 完整的 KTX2 文件字节
 * @returns 规范化后的容器元数据（包括默认深度、层数和 Basis 类型标记）
 */
export declare function parseKtx2Metadata(bytes: Uint8Array): Ktx2Metadata;
/**
 * 将 KTX2（Basis ETC1S/UASTC 或受支持的未压缩格式）解码为 RGBA8（level 0 / layer 0 / face 0）。
 * @param bytes 完整的 KTX2 文件字节
 * @param [options] 解码选项，其中 maxPixels 限制基础层级的像素总数（默认 67,108,864）
 * @returns 解码后的 RGBA8 图像、容器元数据及可选的 Basis 转码来源信息
 */
export declare function decodeKtx2Rgba(bytes: Uint8Array, options?: {
    /** 允许解码的最大像素总数（默认 67,108,864）。 */
    maxPixels?: number;
}): Ktx2DecodeResult;
