/** 解压选项。 */
export interface InflateOptions {
    /** 解压输出上限（字节）。由 @jyostudio/io 的流式解压器强制。 */
    maxOutputBytes?: number;
}
/**
 * 解压原始 DEFLATE（RFC1951）数据。
 * @param input 原始 DEFLATE 压缩数据。
 * @param options 解压输出上限等选项。
 * @returns 解压后的字节。
 */
export declare function inflateRaw(input: Uint8Array, options?: InflateOptions): Uint8Array;
/**
 * 解压 zlib（RFC1950）封装的数据。
 * @param input zlib 压缩数据。
 * @param options 解压输出上限等选项。
 * @returns 解压后的字节。
 */
export declare function zlibInflate(input: Uint8Array, options?: InflateOptions): Uint8Array;
/**
 * 以 stored（不压缩）方式写入 zlib 容器，保留原始字节并附带 Adler-32 校验。
 * @param data 待封装的字节。
 * @returns zlib 格式字节。
 */
export declare function zlibStore(data: Uint8Array): Uint8Array;
/**
 * 计算 CRC-32（IEEE 802.3 多项式）校验值。
 * @param data 待校验字节。
 * @param crc 可选的累积校验值（用于分段计算），默认 0。
 * @returns 无符号 32 位 CRC-32 值。
 */
export declare function crc32Bytes(data: Uint8Array, crc?: number): number;
