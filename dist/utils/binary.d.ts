/**
 * 二进制/文本底层工具：字节视图归一化、编码解码与带边界检查的二进制读取器。
 */
/** 可接受的二进制输入类型：ArrayBuffer、任意视图或 Uint8Array。 */
export type BinaryInput = ArrayBuffer | ArrayBufferView | Uint8Array;
/**
 * 将二进制输入视图化为 Uint8Array（不复制，尊重 byteOffset 与 byteLength）。
 * @param data 待转换的二进制输入。
 * @returns 与输入共享底层缓冲的 Uint8Array 视图。
 */
export declare function toUint8Array(data: BinaryInput): Uint8Array;
/**
 * 复制为从 0 开始的独立 Uint8Array，兼容非零 byteOffset 的视图。
 * @param data 待复制的二进制输入。
 * @returns 独立的 Uint8Array 副本。
 */
export declare function copyUint8Array(data: BinaryInput): Uint8Array;
/**
 * 转为独立的 ArrayBuffer 副本。
 * @param data 待转换的二进制输入。
 * @returns 独立的新 ArrayBuffer。
 */
export declare function toArrayBuffer(data: BinaryInput): ArrayBuffer;
/**
 * 编码为 UTF-8 字节。
 * @param text 待编码文本。
 * @returns UTF-8 编码后的字节。
 */
export declare function encodeText(text: string): Uint8Array;
/**
 * 按 BOM 自动解码文本（支持 UTF-8/UTF-16LE/UTF-16BE，无 BOM 时按 UTF-8）。
 * @param data 含可选 BOM 的字节数据。
 * @returns 解码后的字符串。
 */
export declare function decodeText(data: Uint8Array): string;
/**
 * 严格 UTF-8 解码；非法序列会抛出错误。
 * @param data 待解码的 UTF-8 字节。
 * @returns 解码后的字符串。
 */
export declare function decodeUtf8Strict(data: Uint8Array): string;
/**
 * Latin-1（每字节一个字符）解码，用于传统二进制格式中的 ASCII 名称字段。
 * @param data 待解码字节。
 * @returns 每个字节映射为一个码位的字符串。
 */
export declare function decodeLatin1(data: Uint8Array): string;
/**
 * 拼接多个字节块。
 * @param chunks 待拼接的字节块。
 * @returns 新分配的拼接结果。
 */
export declare function concatBytes(chunks: ArrayLike<Uint8Array>): Uint8Array;
/**
 * 查找字节序列（可选起始位置）。找不到返回 -1。
 * @param haystack 被搜索的字节数组。
 * @param needle 待查找的字节序列。
 * @param start 起始搜索位置，默认 0。
 * @returns 首次出现的下标；未找到返回 -1。
 */
export declare function indexOfBytes(haystack: Uint8Array, needle: Uint8Array, start?: number): number;
/**
 * 判断字节数组是否以指定 ASCII 前缀开头（大小写敏感）。
 * @param data 待检查的字节数组。
 * @param text 要比较的 ASCII 前缀。
 * @param offset 起始偏移，默认 0。
 * @returns 是否匹配指定前缀。
 */
export declare function startsWithAscii(data: Uint8Array, text: string, offset?: number): boolean;
/**
 * 带边界检查的顺序二进制读取器，默认小端序。
 * 越界读取会抛出带上下文偏移的 RangeError，避免静默返回 NaN/undefined。
 */
export declare class BinaryReader {
    /** 底层字节数组（只读视图）。 */
    readonly bytes: Uint8Array;
    /** DataView（以同一字节区间为基准，偏移为 0）。 */
    readonly view: DataView;
    /** 未显式指定字节序时使用的默认端序。 */
    private readonly littleEndian;
    /** 当前读取位置（相对于 bytes 起点）。 */
    private pos;
    /**
     * 创建二进制读取器。
     * @param data 底层二进制输入。
     * @param littleEndian 是否默认按小端序读取，默认 true。
     * @param offset 读取范围在输入中的起始字节偏移，默认 0。
     * @param length 读取范围长度，默认从 offset 到输入末尾。
     */
    constructor(data: BinaryInput, littleEndian?: boolean, offset?: number, length?: number);
    /**
     * 获取当前绝对偏移。
     * @returns 当前读取位置（相对 bytes 起点）。
     */
    get offset(): number;
    /**
     * 设置当前绝对偏移，等同于调用 seek。
     * @param value 目标绝对偏移。
     */
    set offset(value: number);
    /**
     * 获取可读总长度。
     * @returns 读取范围的总字节数。
     */
    get length(): number;
    /**
     * 获取剩余字节数。
     * @returns 当前位置之后剩余的字节数。
     */
    get remaining(): number;
    /**
     * 判断是否已到末尾。
     * @returns 当前位置是否已达到或越过可读长度。
     */
    get eof(): boolean;
    /**
     * 跳转到绝对偏移。
     * @param offset 目标绝对偏移。
     * @returns 当前读取器，便于链式调用。
     */
    seek(offset: number): this;
    /**
     * 跳过 n 字节。
     * @param count 要跳过的字节数。
     * @returns 当前读取器，便于链式调用。
     */
    skip(count: number): this;
    /**
     * 对齐到相对 base 的 alignment 边界。
     * @param alignment 对齐粒度（正整数）。
     * @param base 相对对齐的基准偏移，默认 0。
     * @returns 当前读取器，便于链式调用。
     */
    align(alignment: number, base?: number): this;
    /**
     * 断言从当前位置起至少有 count 个字节可读，否则抛出越界错误。
     * @param count 需要读取的字节数。
     * @param context 错误信息中的操作名称，默认 "读取"。
     */
    private assertAvailable;
    /**
     * 读取一个无符号 8 位整数。
     * @returns 读取到的数值。
     */
    readUint8(): number;
    /**
     * 读取一个有符号 8 位整数。
     * @returns 读取到的数值。
     */
    readInt8(): number;
    /**
     * 读取一个 16 位无符号整数。
     * @param littleEndian 是否按小端序读取，默认使用构造时的端序设置。
     * @returns 读取到的数值。
     */
    readUint16(littleEndian?: boolean): number;
    /**
     * 读取一个 16 位有符号整数。
     * @param littleEndian 是否按小端序读取，默认使用构造时的端序设置。
     * @returns 读取到的数值。
     */
    readInt16(littleEndian?: boolean): number;
    /**
     * 读取一个 32 位无符号整数。
     * @param littleEndian 是否按小端序读取，默认使用构造时的端序设置。
     * @returns 读取到的数值。
     */
    readUint32(littleEndian?: boolean): number;
    /**
     * 读取一个 32 位有符号整数。
     * @param littleEndian 是否按小端序读取，默认使用构造时的端序设置。
     * @returns 读取到的数值。
     */
    readInt32(littleEndian?: boolean): number;
    /**
     * 读取一个 32 位单精度浮点数。
     * @param littleEndian 是否按小端序读取，默认使用构造时的端序设置。
     * @returns 读取到的浮点数值。
     */
    readFloat32(littleEndian?: boolean): number;
    /**
     * 读取一个 64 位双精度浮点数。
     * @param littleEndian 是否按小端序读取，默认使用构造时的端序设置。
     * @returns 读取到的浮点数值。
     */
    readFloat64(littleEndian?: boolean): number;
    /**
     * 读取一个 64 位无符号整数（BigInt）。
     * @param littleEndian 是否按小端序读取，默认使用构造时的端序设置。
     * @returns 读取到的 BigInt 数值。
     */
    readBigUint64(littleEndian?: boolean): bigint;
    /**
     * 读取一个 64 位有符号整数（BigInt）。
     * @param littleEndian 是否按小端序读取，默认使用构造时的端序设置。
     * @returns 读取到的 BigInt 数值。
     */
    readBigInt64(littleEndian?: boolean): bigint;
    /**
     * 读取 64 位无符号整数并转换为 number；超出安全整数范围时抛错。
     * @param littleEndian 是否按小端序读取，默认使用构造时的端序设置。
     * @returns 安全范围内的 number 值。
     */
    readUint64Number(littleEndian?: boolean): number;
    /**
     * 读取固定长度字节的子视图（不复制）。
     * @param count 要读取的字节数。
     * @returns 指向底层缓冲的子视图。
     */
    readBytes(count: number): Uint8Array;
    /**
     * 读取固定长度字节的独立副本。
     * @param count 要读取的字节数。
     * @returns 独立拷贝的字节数组。
     */
    readBytesCopy(count: number): Uint8Array;
    /**
     * 读取固定长度 ASCII/Latin-1 字符串。
     * @param count 要读取的字节数。
     * @returns 解码后的字符串。
     */
    readString(count: number): string;
    /**
     * 读取以 NUL 结尾的字符串（兼容 Latin-1）；未遇到 NUL 时读到 maxLength 或结尾。
     * @param maxLength 最多读取的字节数，默认读到末尾。
     * @returns 解码后的字符串（不含结尾 NUL）。
     */
    readCString(maxLength?: number): string;
    /**
     * 读取 NUL 结尾的 UTF-8 字符串。
     * @param maxLength 最多读取的字节数，默认读到末尾。
     * @returns 解码后的字符串（不含结尾 NUL）。
     */
    readUtf8CString(maxLength?: number): string;
    /**
     * 在指定绝对偏移处读取无符号 32 位整数（不改变游标）。
     * @param offset 绝对字节偏移。
     * @param littleEndian 是否按小端序读取，默认使用构造时的端序设置。
     * @returns 读取到的数值。
     */
    getUint32At(offset: number, littleEndian?: boolean): number;
    /**
     * 在指定绝对偏移处读取 16 位无符号整数（不改变游标）。
     * @param offset 绝对字节偏移。
     * @param littleEndian 是否按小端序读取，默认使用构造时的端序设置。
     * @returns 读取到的数值。
     */
    getUint16At(offset: number, littleEndian?: boolean): number;
    /**
     * 在指定绝对偏移处读取 32 位浮点数（不改变游标）。
     * @param offset 绝对字节偏移。
     * @param littleEndian 是否按小端序读取，默认使用构造时的端序设置。
     * @returns 读取到的浮点数值。
     */
    getFloat32At(offset: number, littleEndian?: boolean): number;
    /**
     * 返回底层字节的切片视图（不复制）。
     * @param start 起始偏移（含）。
     * @param end 结束偏移（不含），默认到末尾。
     * @returns 字节子视图。
     */
    subarray(start: number, end?: number): Uint8Array;
}
/**
 * 读取小端 32 位整数数组（带边界检查）的便捷函数。
 * @param data 源字节数组。
 * @param offset 起始字节偏移。
 * @param count 要读取的元素数量。
 * @returns 新分配的 Uint32Array。
 */
export declare function readUint32ArrayLE(data: Uint8Array, offset: number, count: number): Uint32Array;
/**
 * 读取小端 32 位浮点数组（带边界检查）的便捷函数。
 * @param data 源字节数组。
 * @param offset 起始字节偏移。
 * @param count 要读取的元素数量。
 * @returns 新分配的 Float32Array。
 */
export declare function readFloat32ArrayLE(data: Uint8Array, offset: number, count: number): Float32Array;
