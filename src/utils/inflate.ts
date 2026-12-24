/**
 * 基于 @jyostudio/io 流式压缩实现的同步便捷封装。
 * 仅提供格式解析所需的 raw DEFLATE / zlib 解压与 stored zlib 写入；
 * 底层 RFC1951/1950 编解码、输出上限与校验逻辑均由 @jyostudio/io 提供。
 */
import { CompressionMode, DeflateStream, MemoryStream, ZLibStream } from "@jyostudio/io";

/** 解压选项。 */
export interface InflateOptions {
    /** 解压输出上限（字节）。由 @jyostudio/io 的流式解压器强制。 */
    maxOutputBytes?: number;
}

/**
 * 反复读取流直到返回非正数，并在结束时关闭流。
 * @param stream 提供 read(buffer, offset, count) 与 close() 的读取流。
 * @returns 按读取顺序拼接后的全部字节。
 */
function readAll(stream: {
    /**
     * 读取一段解压输出。
     * @param buffer 接收数据的缓冲。
     * @param offset 写入缓冲的起始偏移。
     * @param count 最多读取的字节数。
     * @returns 实际读取的字节数；0 表示流结束。
     */
    read(buffer: Uint8Array, offset: number, count: number): number;
    /** 关闭读取流并释放其资源。 */
    close(): void;
}): Uint8Array {
    const chunks: Uint8Array[] = [];
    const buffer = new Uint8Array(64 * 1024);
    let total = 0;
    try {
        for (;;) {
            const count = stream.read(buffer, 0, buffer.length);
            if (count <= 0) break;
            chunks.push(buffer.slice(0, count));
            total += count;
        }
    } finally {
        try { stream.close(); } catch { /* 关闭错误不覆盖解压结果/异常 */ }
    }
    const result = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        result.set(chunk, offset);
        offset += chunk.length;
    }
    return result;
}

/**
 * 为输入字节构造 MemoryStream，正确保留视图的 byteOffset 与 byteLength。
 * @param input 输入字节数组（可能带非零 byteOffset）。
 * @returns 指向同一段内存的 MemoryStream。
 */
function inputStream(input: Uint8Array): MemoryStream {
    // @jyostudio/io MemoryStream 的单 Uint8Array 构造器按整个底层 ArrayBuffer 处理；
    // 对带 byteOffset 的子视图必须使用显式 [buffer, index, count] 重载，避免读取错误前缀。
    const full = new Uint8Array(input.buffer);
    return new MemoryStream(full, input.byteOffset, input.byteLength, false);
}

/**
 * 解压原始 DEFLATE（RFC1951）数据。
 * @param input 原始 DEFLATE 压缩数据。
 * @param options 解压输出上限等选项。
 * @returns 解压后的字节。
 */
export function inflateRaw(input: Uint8Array, options: InflateOptions = {}): Uint8Array {
    try {
        const stream = new DeflateStream(
            inputStream(input),
            CompressionMode.decompress,
            true,
            options.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : undefined
        );
        return readAll(stream);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes("DEFLATE") || message.includes("zlib") || message.includes("Huffman")) throw error;
        throw new Error(`DEFLATE 解压失败: ${message}`, { cause: error });
    }
}

/**
 * 解压 zlib（RFC1950）封装的数据。
 * @param input zlib 压缩数据。
 * @param options 解压输出上限等选项。
 * @returns 解压后的字节。
 */
export function zlibInflate(input: Uint8Array, options: InflateOptions = {}): Uint8Array {
    try {
        const stream = new ZLibStream(
            inputStream(input),
            CompressionMode.decompress,
            true,
            options.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : undefined
        );
        return readAll(stream);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes("DEFLATE") || message.includes("zlib") || message.includes("Huffman")) throw error;
        throw new Error(`zlib 解压失败: ${message}`, { cause: error });
    }
}

/**
 * 以 stored（不压缩）方式写入 zlib 容器，保留原始字节并附带 Adler-32 校验。
 * @param data 待封装的字节。
 * @returns zlib 格式字节。
 */
export function zlibStore(data: Uint8Array): Uint8Array {
    const target = new MemoryStream();
    const stream = new ZLibStream(target, CompressionMode.compress, true, { level: "none" });
    try {
        stream.write(data, 0, data.length);
    } finally {
        stream.close();
    }
    return Uint8Array.from(target.toArray());
}

const CRC32_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let value = i;
        for (let bit = 0; bit < 8; bit++) value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1);
        table[i] = value;
    }
    return table;
})();

/**
 * 计算 CRC-32（IEEE 802.3 多项式）校验值。
 * @param data 待校验字节。
 * @param crc 可选的累积校验值（用于分段计算），默认 0。
 * @returns 无符号 32 位 CRC-32 值。
 */
export function crc32Bytes(data: Uint8Array, crc = 0): number {
    let value = (crc ^ 0xffffffff) >>> 0;
    for (let i = 0; i < data.length; i++) value = CRC32_TABLE[(value ^ data[i]) & 0xff] ^ (value >>> 8);
    return (value ^ 0xffffffff) >>> 0;
}
