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
export function toUint8Array(data: BinaryInput): Uint8Array {
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) {
        return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    }
    throw new TypeError("期望 ArrayBuffer、ArrayBufferView 或 Uint8Array。");
}

/**
 * 复制为从 0 开始的独立 Uint8Array，兼容非零 byteOffset 的视图。
 * @param data 待复制的二进制输入。
 * @returns 独立的 Uint8Array 副本。
 */
export function copyUint8Array(data: BinaryInput): Uint8Array {
    const view = toUint8Array(data);
    return view.byteOffset === 0 && view.byteLength === view.buffer.byteLength
        ? view.slice()
        : view.slice();
}

/**
 * 转为独立的 ArrayBuffer 副本。
 * @param data 待转换的二进制输入。
 * @returns 独立的新 ArrayBuffer。
 */
export function toArrayBuffer(data: BinaryInput): ArrayBuffer {
    const view = toUint8Array(data);
    const copy = new Uint8Array(view.byteLength);
    copy.set(view);
    return copy.buffer;
}

const textEncoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8");
const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });
const utf16leDecoder = new TextDecoder("utf-16le");
const utf16beDecoder = new TextDecoder("utf-16be");

/**
 * 编码为 UTF-8 字节。
 * @param text 待编码文本。
 * @returns UTF-8 编码后的字节。
 */
export function encodeText(text: string): Uint8Array {
    return textEncoder.encode(text);
}

/**
 * 按 BOM 自动解码文本（支持 UTF-8/UTF-16LE/UTF-16BE，无 BOM 时按 UTF-8）。
 * @param data 含可选 BOM 的字节数据。
 * @returns 解码后的字符串。
 */
export function decodeText(data: Uint8Array): string {
    if (data.length >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) {
        return utf8Decoder.decode(data.subarray(3));
    }
    if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) {
        return utf16leDecoder.decode(data.subarray(2));
    }
    if (data.length >= 2 && data[0] === 0xfe && data[1] === 0xff) {
        return utf16beDecoder.decode(data.subarray(2));
    }
    return utf8Decoder.decode(data);
}

/**
 * 严格 UTF-8 解码；非法序列会抛出错误。
 * @param data 待解码的 UTF-8 字节。
 * @returns 解码后的字符串。
 */
export function decodeUtf8Strict(data: Uint8Array): string {
    return utf8FatalDecoder.decode(data);
}

/**
 * Latin-1（每字节一个字符）解码，用于传统二进制格式中的 ASCII 名称字段。
 * @param data 待解码字节。
 * @returns 每个字节映射为一个码位的字符串。
 */
export function decodeLatin1(data: Uint8Array): string {
    // 注意：WHATWG TextDecoder("latin1") 实际是 windows-1252（0x80..0x9F 会映射为欧元、
    // 印刷引号等字符），与 FORMAT 所需的“每字节一个码位”的真实 Latin-1 不同。
    // 这里直接做字节到 U+0000..U+00FF 的映射。
    let result = "";
    const chunkSize = 8192;
    for (let start = 0; start < data.length; start += chunkSize) {
        const end = Math.min(start + chunkSize, data.length);
        const codes: number[] = new Array(end - start);
        for (let i = start; i < end; i++) codes[i - start] = data[i];
        result += String.fromCharCode(...codes);
    }
    return result;
}

/**
 * 拼接多个字节块。
 * @param chunks 待拼接的字节块。
 * @returns 新分配的拼接结果。
 */
export function concatBytes(chunks: ArrayLike<Uint8Array>): Uint8Array {
    let total = 0;
    for (let i = 0; i < chunks.length; i++) total += chunks[i].length;
    const out = new Uint8Array(total);
    let offset = 0;
    for (let i = 0; i < chunks.length; i++) {
        out.set(chunks[i], offset);
        offset += chunks[i].length;
    }
    return out;
}

/**
 * 查找字节序列（可选起始位置）。找不到返回 -1。
 * @param haystack 被搜索的字节数组。
 * @param needle 待查找的字节序列。
 * @param start 起始搜索位置，默认 0。
 * @returns 首次出现的下标；未找到返回 -1。
 */
export function indexOfBytes(haystack: Uint8Array, needle: Uint8Array, start = 0): number {
    if (needle.length === 0) return Math.min(Math.max(start, 0), haystack.length);
    outer: for (let i = Math.max(0, start); i <= haystack.length - needle.length; i++) {
        for (let j = 0; j < needle.length; j++) {
            if (haystack[i + j] !== needle[j]) continue outer;
        }
        return i;
    }
    return -1;
}

/**
 * 判断字节数组是否以指定 ASCII 前缀开头（大小写敏感）。
 * @param data 待检查的字节数组。
 * @param text 要比较的 ASCII 前缀。
 * @param offset 起始偏移，默认 0。
 * @returns 是否匹配指定前缀。
 */
export function startsWithAscii(data: Uint8Array, text: string, offset = 0): boolean {
    if (offset < 0 || offset + text.length > data.length) return false;
    for (let i = 0; i < text.length; i++) {
        if (data[offset + i] !== text.charCodeAt(i)) return false;
    }
    return true;
}

/**
 * 带边界检查的顺序二进制读取器，默认小端序。
 * 越界读取会抛出带上下文偏移的 RangeError，避免静默返回 NaN/undefined。
 */
export class BinaryReader {
    /** 底层字节数组（只读视图）。 */
    public readonly bytes: Uint8Array;
    /** DataView（以同一字节区间为基准，偏移为 0）。 */
    public readonly view: DataView;
    /** 未显式指定字节序时使用的默认端序。 */
    private readonly littleEndian: boolean;
    /** 当前读取位置（相对于 bytes 起点）。 */
    private pos: number;

    /**
     * 创建二进制读取器。
     * @param data 底层二进制输入。
     * @param littleEndian 是否默认按小端序读取，默认 true。
     * @param offset 读取范围在输入中的起始字节偏移，默认 0。
     * @param length 读取范围长度，默认从 offset 到输入末尾。
     */
    constructor(data: BinaryInput, littleEndian = true, offset = 0, length = toUint8Array(data).byteLength - offset) {
        const source = toUint8Array(data);
        if (offset < 0 || length < 0 || offset + length > source.byteLength) {
            throw new RangeError(`BinaryReader: 无效范围 offset=${offset}, length=${length}, size=${source.byteLength}`);
        }
        this.bytes = source.subarray(offset, offset + length);
        this.view = new DataView(this.bytes.buffer, this.bytes.byteOffset, this.bytes.byteLength);
        this.littleEndian = littleEndian;
        this.pos = 0;
    }

    /**
     * 获取当前绝对偏移。
     * @returns 当前读取位置（相对 bytes 起点）。
     */
    public get offset(): number { return this.pos; }
    /**
     * 设置当前绝对偏移，等同于调用 seek。
     * @param value 目标绝对偏移。
     */
    public set offset(value: number) { this.seek(value); }
    /**
     * 获取可读总长度。
     * @returns 读取范围的总字节数。
     */
    public get length(): number { return this.bytes.length; }
    /**
     * 获取剩余字节数。
     * @returns 当前位置之后剩余的字节数。
     */
    public get remaining(): number { return this.bytes.length - this.pos; }
    /**
     * 判断是否已到末尾。
     * @returns 当前位置是否已达到或越过可读长度。
     */
    public get eof(): boolean { return this.pos >= this.bytes.length; }

    /**
     * 跳转到绝对偏移。
     * @param offset 目标绝对偏移。
     * @returns 当前读取器，便于链式调用。
     */
    public seek(offset: number): this {
        if (!Number.isInteger(offset) || offset < 0 || offset > this.bytes.length) {
            throw new RangeError(`BinaryReader.seek: 偏移越界 ${offset}（长度 ${this.bytes.length}）`);
        }
        this.pos = offset;
        return this;
    }

    /**
     * 跳过 n 字节。
     * @param count 要跳过的字节数。
     * @returns 当前读取器，便于链式调用。
     */
    public skip(count: number): this {
        this.assertAvailable(count);
        this.pos += count;
        return this;
    }

    /**
     * 对齐到相对 base 的 alignment 边界。
     * @param alignment 对齐粒度（正整数）。
     * @param base 相对对齐的基准偏移，默认 0。
     * @returns 当前读取器，便于链式调用。
     */
    public align(alignment: number, base = 0): this {
        if (!Number.isInteger(alignment) || alignment <= 0) throw new RangeError("alignment 必须为正整数。");
        const relative = this.pos - base;
        const rem = relative % alignment;
        if (rem !== 0) this.skip(alignment - rem);
        return this;
    }

    /**
     * 断言从当前位置起至少有 count 个字节可读，否则抛出越界错误。
     * @param count 需要读取的字节数。
     * @param context 错误信息中的操作名称，默认 "读取"。
     */
    private assertAvailable(count: number, context = "读取"): void {
        if (!Number.isInteger(count) || count < 0) throw new RangeError(`BinaryReader.${context}: 无效字节数 ${count}`);
        if (this.pos + count > this.bytes.length) {
            throw new RangeError(`BinaryReader.${context}: 数据不足，偏移 ${this.pos} 需要 ${count} 字节，剩余 ${this.remaining} 字节。`);
        }
    }

    /**
     * 读取一个无符号 8 位整数。
     * @returns 读取到的数值。
     */
    public readUint8(): number { this.assertAvailable(1); return this.bytes[this.pos++]; }
    /**
     * 读取一个有符号 8 位整数。
     * @returns 读取到的数值。
     */
    public readInt8(): number { this.assertAvailable(1); return this.view.getInt8(this.pos++); }
    /**
     * 读取一个 16 位无符号整数。
     * @param littleEndian 是否按小端序读取，默认使用构造时的端序设置。
     * @returns 读取到的数值。
     */
    public readUint16(littleEndian = this.littleEndian): number { this.assertAvailable(2); const v = this.view.getUint16(this.pos, littleEndian); this.pos += 2; return v; }
    /**
     * 读取一个 16 位有符号整数。
     * @param littleEndian 是否按小端序读取，默认使用构造时的端序设置。
     * @returns 读取到的数值。
     */
    public readInt16(littleEndian = this.littleEndian): number { this.assertAvailable(2); const v = this.view.getInt16(this.pos, littleEndian); this.pos += 2; return v; }
    /**
     * 读取一个 32 位无符号整数。
     * @param littleEndian 是否按小端序读取，默认使用构造时的端序设置。
     * @returns 读取到的数值。
     */
    public readUint32(littleEndian = this.littleEndian): number { this.assertAvailable(4); const v = this.view.getUint32(this.pos, littleEndian); this.pos += 4; return v; }
    /**
     * 读取一个 32 位有符号整数。
     * @param littleEndian 是否按小端序读取，默认使用构造时的端序设置。
     * @returns 读取到的数值。
     */
    public readInt32(littleEndian = this.littleEndian): number { this.assertAvailable(4); const v = this.view.getInt32(this.pos, littleEndian); this.pos += 4; return v; }
    /**
     * 读取一个 32 位单精度浮点数。
     * @param littleEndian 是否按小端序读取，默认使用构造时的端序设置。
     * @returns 读取到的浮点数值。
     */
    public readFloat32(littleEndian = this.littleEndian): number { this.assertAvailable(4); const v = this.view.getFloat32(this.pos, littleEndian); this.pos += 4; return v; }
    /**
     * 读取一个 64 位双精度浮点数。
     * @param littleEndian 是否按小端序读取，默认使用构造时的端序设置。
     * @returns 读取到的浮点数值。
     */
    public readFloat64(littleEndian = this.littleEndian): number { this.assertAvailable(8); const v = this.view.getFloat64(this.pos, littleEndian); this.pos += 8; return v; }
    /**
     * 读取一个 64 位无符号整数（BigInt）。
     * @param littleEndian 是否按小端序读取，默认使用构造时的端序设置。
     * @returns 读取到的 BigInt 数值。
     */
    public readBigUint64(littleEndian = this.littleEndian): bigint { this.assertAvailable(8); const v = this.view.getBigUint64(this.pos, littleEndian); this.pos += 8; return v; }
    /**
     * 读取一个 64 位有符号整数（BigInt）。
     * @param littleEndian 是否按小端序读取，默认使用构造时的端序设置。
     * @returns 读取到的 BigInt 数值。
     */
    public readBigInt64(littleEndian = this.littleEndian): bigint { this.assertAvailable(8); const v = this.view.getBigInt64(this.pos, littleEndian); this.pos += 8; return v; }

    /**
     * 读取 64 位无符号整数并转换为 number；超出安全整数范围时抛错。
     * @param littleEndian 是否按小端序读取，默认使用构造时的端序设置。
     * @returns 安全范围内的 number 值。
     */
    public readUint64Number(littleEndian = this.littleEndian): number {
        const v = this.readBigUint64(littleEndian);
        if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError(`BinaryReader: uint64 ${v} 超出安全整数范围。`);
        return Number(v);
    }

    /**
     * 读取固定长度字节的子视图（不复制）。
     * @param count 要读取的字节数。
     * @returns 指向底层缓冲的子视图。
     */
    public readBytes(count: number): Uint8Array {
        this.assertAvailable(count);
        const start = this.pos;
        this.pos += count;
        return this.bytes.subarray(start, start + count);
    }

    /**
     * 读取固定长度字节的独立副本。
     * @param count 要读取的字节数。
     * @returns 独立拷贝的字节数组。
     */
    public readBytesCopy(count: number): Uint8Array {
        return this.readBytes(count).slice();
    }

    /**
     * 读取固定长度 ASCII/Latin-1 字符串。
     * @param count 要读取的字节数。
     * @returns 解码后的字符串。
     */
    public readString(count: number): string {
        return decodeLatin1(this.readBytes(count));
    }

    /**
     * 读取以 NUL 结尾的字符串（兼容 Latin-1）；未遇到 NUL 时读到 maxLength 或结尾。
     * @param maxLength 最多读取的字节数，默认读到末尾。
     * @returns 解码后的字符串（不含结尾 NUL）。
     */
    public readCString(maxLength = this.remaining): string {
        if (!Number.isFinite(maxLength) || maxLength < 0) throw new RangeError(`BinaryReader.readCString: 无效 maxLength=${maxLength}`);
        const limit = Math.min(this.remaining, maxLength);
        const start = this.pos;
        let end = start;
        while (end < start + limit && this.bytes[end] !== 0) end++;
        const text = decodeLatin1(this.bytes.subarray(start, end));
        this.pos = end < start + limit && this.bytes[end] === 0 ? end + 1 : end;
        return text;
    }

    /**
     * 读取 NUL 结尾的 UTF-8 字符串。
     * @param maxLength 最多读取的字节数，默认读到末尾。
     * @returns 解码后的字符串（不含结尾 NUL）。
     */
    public readUtf8CString(maxLength = this.remaining): string {
        if (!Number.isFinite(maxLength) || maxLength < 0) throw new RangeError(`BinaryReader.readUtf8CString: 无效 maxLength=${maxLength}`);
        const limit = Math.min(this.remaining, maxLength);
        const start = this.pos;
        let end = start;
        while (end < start + limit && this.bytes[end] !== 0) end++;
        const text = utf8Decoder.decode(this.bytes.subarray(start, end));
        this.pos = end < start + limit && this.bytes[end] === 0 ? end + 1 : end;
        return text;
    }

    /**
     * 在指定绝对偏移处读取无符号 32 位整数（不改变游标）。
     * @param offset 绝对字节偏移。
     * @param littleEndian 是否按小端序读取，默认使用构造时的端序设置。
     * @returns 读取到的数值。
     */
    public getUint32At(offset: number, littleEndian = this.littleEndian): number {
        if (offset < 0 || offset + 4 > this.bytes.length) throw new RangeError(`BinaryReader.getUint32At: 偏移越界 ${offset}`);
        return this.view.getUint32(offset, littleEndian);
    }

    /**
     * 在指定绝对偏移处读取 16 位无符号整数（不改变游标）。
     * @param offset 绝对字节偏移。
     * @param littleEndian 是否按小端序读取，默认使用构造时的端序设置。
     * @returns 读取到的数值。
     */
    public getUint16At(offset: number, littleEndian = this.littleEndian): number {
        if (offset < 0 || offset + 2 > this.bytes.length) throw new RangeError(`BinaryReader.getUint16At: 偏移越界 ${offset}`);
        return this.view.getUint16(offset, littleEndian);
    }

    /**
     * 在指定绝对偏移处读取 32 位浮点数（不改变游标）。
     * @param offset 绝对字节偏移。
     * @param littleEndian 是否按小端序读取，默认使用构造时的端序设置。
     * @returns 读取到的浮点数值。
     */
    public getFloat32At(offset: number, littleEndian = this.littleEndian): number {
        if (offset < 0 || offset + 4 > this.bytes.length) throw new RangeError(`BinaryReader.getFloat32At: 偏移越界 ${offset}`);
        return this.view.getFloat32(offset, littleEndian);
    }

    /**
     * 返回底层字节的切片视图（不复制）。
     * @param start 起始偏移（含）。
     * @param end 结束偏移（不含），默认到末尾。
     * @returns 字节子视图。
     */
    public subarray(start: number, end = this.bytes.length): Uint8Array {
        if (start < 0 || end < start || end > this.bytes.length) throw new RangeError(`BinaryReader.subarray: 范围越界 [${start}, ${end})`);
        return this.bytes.subarray(start, end);
    }
}

/**
 * 读取小端 32 位整数数组（带边界检查）的便捷函数。
 * @param data 源字节数组。
 * @param offset 起始字节偏移。
 * @param count 要读取的元素数量。
 * @returns 新分配的 Uint32Array。
 */
export function readUint32ArrayLE(data: Uint8Array, offset: number, count: number): Uint32Array {
    if (offset < 0 || count < 0 || offset + count * 4 > data.length) throw new RangeError("readUint32ArrayLE: 范围越界。");
    const out = new Uint32Array(count);
    const view = new DataView(data.buffer, data.byteOffset + offset, count * 4);
    for (let i = 0; i < count; i++) out[i] = view.getUint32(i * 4, true);
    return out;
}

/**
 * 读取小端 32 位浮点数组（带边界检查）的便捷函数。
 * @param data 源字节数组。
 * @param offset 起始字节偏移。
 * @param count 要读取的元素数量。
 * @returns 新分配的 Float32Array。
 */
export function readFloat32ArrayLE(data: Uint8Array, offset: number, count: number): Float32Array {
    if (offset < 0 || count < 0 || offset + count * 4 > data.length) throw new RangeError("readFloat32ArrayLE: 范围越界。");
    const out = new Float32Array(count);
    const view = new DataView(data.buffer, data.byteOffset + offset, count * 4);
    for (let i = 0; i < count; i++) out[i] = view.getFloat32(i * 4, true);
    return out;
}
