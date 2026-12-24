/**
 * 极简 LZ4 块解码器，以及 OpenUSD Crate 压缩缓冲区和整数编码流的读取器。
 * 无运行时依赖，也不依赖外部工具。
 */

/** 单个已解压结构缓冲区的硬性上限（64 MiB）。 */
export const MAX_DECOMPRESSED_BUFFER = 64 * 1024 * 1024;

/**
 * 读取 LZ4 序列中由 4 位字段扩展出的长度值：基础值为 15 时继续读取后续字节并累加，直到遇到非 255 字节。
 *
 * @param src 压缩块字节。
 * @param cursor 当前读取游标（读取后会前移）。
 * @param base 由 token 高/低 4 位给出的基础长度（0–15）。
 * @param context 用于错误提示的上下文标签。
 */
function readExtendedLength(src: Uint8Array, cursor: { 
    /**
     * 游标当前指向的字节偏移。
     */
    pos: number }, base: number, context: string): number {
    let length = base;
    if (base !== 15) return length;
    while (true) {
        if (cursor.pos >= src.length) {
            throw new Error(`USDC LZ4: ${context} 长度扩展字节截断（偏移 ${cursor.pos}）。`);
        }
        const byte = src[cursor.pos++];
        length += byte;
        if (byte !== 255) break;
    }
    return length;
}

/**
 * 解码一个原始 LZ4 块；可按已知输出大小做精确校验，也可在输出上限内动态扩容。
 *
 * @param src 压缩块字节。
 * @param expectedSize 已知时的精确输出大小；Crate 通常通过区块头或结构计数上限提供该值。
 * @param context 用于错误提示的上下文标签，默认值为 `block`。
 * @param maxOutput 未知精确大小时允许的解压上限，默认使用 64 MiB 的结构缓冲区上限；它与压缩输入长度无关，因为高度重复的 Crate 流（恒定面数、重复索引）的压缩比可能远超固定比例。
 */
export function decompressLZ4Block(
    src: Uint8Array,
    expectedSize?: number,
    context = "block",
    maxOutput?: number
): Uint8Array {
    if (src.length === 0) throw new Error(`USDC LZ4: ${context} 为空块。`);
    if (expectedSize !== undefined) {
        if (!Number.isSafeInteger(expectedSize) || expectedSize < 0 || expectedSize > MAX_DECOMPRESSED_BUFFER) {
            throw new RangeError(`USDC LZ4: ${context} 非法解压长度 ${expectedSize}。`);
        }
        if (expectedSize === 0) {
            if (src.length > 1) throw new Error(`USDC LZ4: ${context} 期望空输出但块含数据。`);
            return new Uint8Array(0);
        }
    }
    if (maxOutput !== undefined) {
        if (!Number.isSafeInteger(maxOutput) || maxOutput < 0 || maxOutput > MAX_DECOMPRESSED_BUFFER) {
            throw new RangeError(`USDC LZ4: ${context} 非法输出上限 ${maxOutput}。`);
        }
    }
    const outputLimit = maxOutput ?? expectedSize ?? MAX_DECOMPRESSED_BUFFER;
    if (expectedSize !== undefined && expectedSize > outputLimit) {
        throw new RangeError(
            `USDC LZ4: ${context} 期望输出 ${expectedSize} 字节超过允许上限 ${outputLimit} 字节。`
        );
    }
    let out = new Uint8Array(expectedSize ?? Math.min(outputLimit, Math.max(src.length * 3, 256)));
    let outLen = 0;
    const cursor = { pos: 0 };
    const ensure = 
        /**
         * 确保输出缓冲区至少还能容纳 `extra` 个字节，必要时在输出上限内倍增扩容。
         *
         * @param extra 接下来准备写入的额外字节数。
         */
        (extra: number): void => {
        const needed = outLen + extra;
        if (needed > outputLimit) {
            throw new RangeError(`USDC LZ4: ${context} 输出超过上限 ${outputLimit} 字节（偏移 ${cursor.pos}）。`);
        }
        if (needed <= out.length) return;
        let next = out.length || 256;
        while (next < needed) next = Math.min(outputLimit, next * 2);
        const grown = new Uint8Array(next);
        grown.set(out.subarray(0, outLen));
        out = grown;
    };

    while (cursor.pos < src.length) {
        const tokenPos = cursor.pos;
        const token = src[cursor.pos++];
        let literalLength = readExtendedLength(src, cursor, token >>> 4, context);
        if (cursor.pos + literalLength > src.length) {
            throw new Error(`USDC LZ4: ${context} 字面量越界（块偏移 ${tokenPos}，需要 ${literalLength} 字节）。`);
        }
        ensure(literalLength);
        out.set(src.subarray(cursor.pos, cursor.pos + literalLength), outLen);
        cursor.pos += literalLength;
        outLen += literalLength;
        // 最后一个序列只包含字面量，没有偏移/匹配部分。
        if (cursor.pos >= src.length) break;
        if (cursor.pos + 2 > src.length) {
            throw new Error(`USDC LZ4: ${context} 匹配偏移截断（块偏移 ${cursor.pos}）。`);
        }
        const offset = src[cursor.pos] | (src[cursor.pos + 1] << 8);
        cursor.pos += 2;
        if (offset === 0 || offset > outLen) {
            throw new Error(`USDC LZ4: ${context} 非法匹配偏移 ${offset}（已输出 ${outLen} 字节，块偏移 ${cursor.pos - 2}）。`);
        }
        let matchLength = readExtendedLength(src, cursor, token & 0x0f, context) + 4;
        ensure(matchLength);
        let copyFrom = outLen - offset;
        while (matchLength-- > 0) out[outLen++] = out[copyFrom++];
    }

    if (expectedSize !== undefined && outLen !== expectedSize) {
        throw new Error(`USDC LZ4: ${context} 解压大小不匹配，期望 ${expectedSize}，实际 ${outLen}。`);
    }
    return out.subarray(0, outLen);
}

/**
 * 解码 OpenUSD Crate 的“压缩缓冲区”封装（`TfFastCompression`）：首字节为块数，0 表示后面是一个 LZ4 块，否则为对应数量的 `(int32 compressedSize, LZ4 block)` 块。
 *
 * @param data 带 Crate 压缩封装的字节数据。
 * @param options 解压选项：`expectedSize` 精确输出大小、`maxOutput` 输出上限、`context` 上下文标签。
 */
export function decompressCrateBuffer(
    data: Uint8Array,
    options: { 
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
        context?: string } = {}
): Uint8Array {
    const context = options.context ?? "compressed buffer";
    const maxOutput = options.maxOutput ?? options.expectedSize ?? MAX_DECOMPRESSED_BUFFER;
    if (!Number.isSafeInteger(maxOutput) || maxOutput < 0 || maxOutput > MAX_DECOMPRESSED_BUFFER) {
        throw new RangeError(`USDC: ${context} 非法解压上限 ${maxOutput}。`);
    }
    if (options.expectedSize !== undefined &&
        (!Number.isSafeInteger(options.expectedSize) || options.expectedSize < 0 ||
            options.expectedSize > MAX_DECOMPRESSED_BUFFER)) {
        throw new RangeError(`USDC: ${context} 非法解压长度 ${options.expectedSize}。`);
    }
    if (data.length === 0) throw new Error(`USDC: ${context} 为空。`);
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const chunkCount = data[0];
    if (chunkCount === 0) {
        return decompressLZ4Block(
            data.subarray(1),
            options.expectedSize,
            context,
            maxOutput
        );
    }
    const chunks: Uint8Array[] = [];
    let cursor = 1;
    let total = 0;
    for (let i = 0; i < chunkCount; i++) {
        if (cursor + 4 > data.length) {
            throw new Error(`USDC: ${context} 第 ${i + 1}/${chunkCount} 块大小截断（偏移 ${cursor}）。`);
        }
        const size = view.getInt32(cursor, true);
        cursor += 4;
        if (size < 0 || cursor + size > data.length) {
            throw new Error(`USDC: ${context} 第 ${i + 1}/${chunkCount} 块大小非法 ${size}（剩余 ${data.length - cursor} 字节）。`);
        }
        const remainingBudget = maxOutput - total;
        if (remainingBudget < 0) {
            throw new RangeError(`USDC: ${context} 解压超过上限 ${maxOutput} 字节。`);
        }
        let chunk: Uint8Array;
        try {
            chunk = decompressLZ4Block(
                data.subarray(cursor, cursor + size),
                undefined,
                `${context} 块 ${i + 1}`,
                remainingBudget
            );
        } catch (error) {
            if (error instanceof RangeError && error.message.includes("输出超过上限")) {
                throw new RangeError(`USDC: ${context} 解压超过上限 ${maxOutput} 字节（块 ${i + 1}）。`);
            }
            throw error;
        }
        if (chunk.length > remainingBudget) {
            throw new RangeError(`USDC: ${context} 解压超过上限 ${maxOutput} 字节。`);
        }
        total += chunk.length;
        chunks.push(chunk);
        cursor += size;
    }
    if (cursor !== data.length) {
        throw new Error(`USDC: ${context} 尾部残留 ${data.length - cursor} 字节。`);
    }
    if (options.expectedSize !== undefined && total !== options.expectedSize) {
        throw new Error(`USDC: ${context} 解压大小不匹配，期望 ${options.expectedSize}，实际 ${total}。`);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.length;
    }
    return out;
}

/**
 * 解码 OpenUSD 的整数编码流（common delta 前缀加每元素 2 位控制流），返回 32 位有符号整数数组。
 *
 * @param data 编码后的字节数据。
 * @param count 要解码的元素个数。
 * @param context 用于错误提示的上下文标签，默认值为 `int-coded`。
 */
export function decodeIntCoded32(data: Uint8Array, count: number, context = "int-coded"): Int32Array {
    if (count === 0) return new Int32Array(0);
    if (!Number.isInteger(count) || count < 0) throw new RangeError(`USDC ${context}: 非法元素数量 ${count}。`);
    if (data.length < 4) throw new Error(`USDC ${context}: 缺少 4 字节 common-delta 前缀。`);
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const commonDelta = view.getInt32(0, true);
    const controlBytes = Math.ceil(count / 4);
    if (4 + controlBytes > data.length) {
        throw new Error(`USDC ${context}: 控制流截断，需要 ${controlBytes} 字节，仅剩 ${data.length - 4} 字节。`);
    }
    const out = new Int32Array(count);
    let payloadPos = 4 + controlBytes;
    let prev = 0;
    for (let i = 0; i < count; i++) {
        const code = (data[4 + (i >> 2)] >> ((i & 3) * 2)) & 0x03;
        let delta: number;
        if (code === 0) {
            delta = commonDelta;
        } else if (code === 1) {
            if (payloadPos + 1 > data.length) throw new Error(`USDC ${context}: 元素 ${i} 的 int8 delta 数据截断。`);
            delta = view.getInt8(payloadPos);
            payloadPos += 1;
        } else if (code === 2) {
            if (payloadPos + 2 > data.length) throw new Error(`USDC ${context}: 元素 ${i} 的 int16 delta 数据截断。`);
            delta = view.getInt16(payloadPos, true);
            payloadPos += 2;
        } else {
            if (payloadPos + 4 > data.length) throw new Error(`USDC ${context}: 元素 ${i} 的 int32 delta 数据截断。`);
            delta = view.getInt32(payloadPos, true);
            payloadPos += 4;
        }
        prev = (prev + delta) | 0;
        out[i] = prev;
    }
    if (payloadPos !== data.length) {
        throw new Error(`USDC ${context}: 解码 ${count} 项后仍剩余 ${data.length - payloadPos} 字节（控制流与数据不一致）。`);
    }
    return out;
}

/**
 * 解码 OpenUSD 整数编码流的 64 位变体，结果以双精度浮点数数组返回。
 *
 * @param data 编码后的字节数据。
 * @param count 要解码的元素个数。
 * @param context 用于错误提示的上下文标签，默认值为 `int64-coded`。
 */
export function decodeIntCoded64(data: Uint8Array, count: number, context = "int64-coded"): Float64Array {
    if (count === 0) return new Float64Array(0);
    if (!Number.isInteger(count) || count < 0) throw new RangeError(`USDC ${context}: 非法元素数量 ${count}。`);
    if (data.length < 8) throw new Error(`USDC ${context}: 缺少 8 字节 common-delta 前缀。`);
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const commonDelta = view.getBigInt64(0, true);
    const controlBytes = Math.ceil(count / 4);
    if (8 + controlBytes > data.length) {
        throw new Error(`USDC ${context}: 控制流截断，需要 ${controlBytes} 字节，仅剩 ${data.length - 8} 字节。`);
    }
    const out = new Float64Array(count);
    let payloadPos = 8 + controlBytes;
    let prev = 0n;
    for (let i = 0; i < count; i++) {
        const code = (data[8 + (i >> 2)] >> ((i & 3) * 2)) & 0x03;
        let delta: bigint;
        if (code === 0) delta = commonDelta;
        else if (code === 1) {
            if (payloadPos + 2 > data.length) throw new Error(`USDC ${context}: 元素 ${i} 的 int16 delta 截断。`);
            delta = BigInt(view.getInt16(payloadPos, true));
            payloadPos += 2;
        } else if (code === 2) {
            if (payloadPos + 4 > data.length) throw new Error(`USDC ${context}: 元素 ${i} 的 int32 delta 截断。`);
            delta = BigInt(view.getInt32(payloadPos, true));
            payloadPos += 4;
        } else {
            if (payloadPos + 8 > data.length) throw new Error(`USDC ${context}: 元素 ${i} 的 int64 delta 截断。`);
            delta = view.getBigInt64(payloadPos, true);
            payloadPos += 8;
        }
        prev += delta;
        out[i] = Number(prev);
    }
    if (payloadPos !== data.length) {
        throw new Error(`USDC ${context}: 解码 ${count} 项后仍剩余 ${data.length - payloadPos} 字节。`);
    }
    return out;
}
