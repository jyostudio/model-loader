/**
 * 极简 LZ4 块解码器，以及 OpenUSD Crate 压缩缓冲区和整数编码流的读取器。
 * 无运行时依赖，也不依赖外部工具。
 */
/** 单个已解压结构缓冲区的硬性上限（64 MiB）。 */
export declare const MAX_DECOMPRESSED_BUFFER: number;
/**
 * 解码一个原始 LZ4 块；可按已知输出大小做精确校验，也可在输出上限内动态扩容。
 *
 * @param src 压缩块字节。
 * @param expectedSize 已知时的精确输出大小；Crate 通常通过区块头或结构计数上限提供该值。
 * @param context 用于错误提示的上下文标签，默认值为 `block`。
 * @param maxOutput 未知精确大小时允许的解压上限，默认使用 64 MiB 的结构缓冲区上限；它与压缩输入长度无关，因为高度重复的 Crate 流（恒定面数、重复索引）的压缩比可能远超固定比例。
 */
export declare function decompressLZ4Block(src: Uint8Array, expectedSize?: number, context?: string, maxOutput?: number): Uint8Array;
/**
 * 解码 OpenUSD Crate 的“压缩缓冲区”封装（`TfFastCompression`）：首字节为块数，0 表示后面是一个 LZ4 块，否则为对应数量的 `(int32 compressedSize, LZ4 block)` 块。
 *
 * @param data 带 Crate 压缩封装的字节数据。
 * @param options 解压选项：`expectedSize` 精确输出大小、`maxOutput` 输出上限、`context` 上下文标签。
 */
export declare function decompressCrateBuffer(data: Uint8Array, options?: {
    /**
     * 期望的精确解压输出字节数。
     */
    expectedSize?: number;
    /**
     * 解压输出允许的最大字节数。
     */
    maxOutput?: number;
    /**
     * 用于错误消息的上下文标签。
     */
    context?: string;
}): Uint8Array;
/**
 * 解码 OpenUSD 的整数编码流（common delta 前缀加每元素 2 位控制流），返回 32 位有符号整数数组。
 *
 * @param data 编码后的字节数据。
 * @param count 要解码的元素个数。
 * @param context 用于错误提示的上下文标签，默认值为 `int-coded`。
 */
export declare function decodeIntCoded32(data: Uint8Array, count: number, context?: string): Int32Array;
/**
 * 解码 OpenUSD 整数编码流的 64 位变体，结果以双精度浮点数数组返回。
 *
 * @param data 编码后的字节数据。
 * @param count 要解码的元素个数。
 * @param context 用于错误提示的上下文标签，默认值为 `int64-coded`。
 */
export declare function decodeIntCoded64(data: Uint8Array, count: number, context?: string): Float64Array;
