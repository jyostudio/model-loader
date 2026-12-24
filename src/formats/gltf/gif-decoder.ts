/**
 * 纯 TypeScript 同步 GIF 解码器（GIF87a/89a，首帧）。
 * 支持全局/局部调色板、透明色（Graphic Control Extension，图形控制扩展）、隔行帧与 LZW 解压；
 * 动图仅取第一帧（不合成后续帧），输出 RGBA8 画布（逻辑屏幕尺寸）。
 *
 * GIF 首帧解码得到的 RGBA8 图像及帧统计信息。
 */
export interface GifDecodeResult {
    /** 逻辑屏幕的像素宽度。 */
    width: number;
    /** 逻辑屏幕的像素高度。 */
    height: number;
    /** 按行优先排列的 RGBA8 像素数据（长度为 width * height * 4）。 */
    data: Uint8Array;
    /** 首帧是否包含透明色索引。 */
    hasAlpha: boolean;
    /** GIF 文件中检测到的图像帧总数（只解码首帧）。 */
    frameCount: number;
}

/**
 * 抛出带统一前缀的 GIF 解码错误。
 * @param message 具体错误原因
 * @returns 永不返回，调用总会抛出异常
 */
function fail(message: string): never {
    throw new Error(`GIF 解码失败: ${message}`);
}

/**
 * 从字节数组指定偏移处读取小端序 16 位无符号整数。
 * @param b 待读取的字节数组
 * @param o 以字节为单位的读取偏移
 * @returns 读取到的 16 位无符号整数
 */
function u16(b: Uint8Array, o: number): number {
    return b[o] | (b[o + 1] << 8);
}

/**
 * 读取并拼接 GIF 数据子块，直到遇到长度为零的结束子块。
 * @param bytes 完整的 GIF 文件字节
 * @param start 第一个子块长度字段的起始偏移
 * @returns 拼接后的子块负载数据及结束标记之后的下一字节偏移
 */
function readSubBlocks(bytes: Uint8Array, start: number): {
    /** 拼接后的子块负载数据。 */
    data: Uint8Array;
    /** 结束子块（长度为零）之后的下一字节偏移。 */
    next: number;
} {
    const chunks: Uint8Array[] = [];
    let total = 0;
    let pos = start;
    while (true) {
        if (pos >= bytes.byteLength) fail("子块数据截断");
        const size = bytes[pos++];
        if (size === 0) break;
        if (pos + size > bytes.byteLength) fail("子块数据截断");
        chunks.push(bytes.subarray(pos, pos + size));
        total += size;
        pos += size;
    }
    const data = new Uint8Array(total);
    let cursor = 0;
    for (const chunk of chunks) {
        data.set(chunk, cursor);
        cursor += chunk.length;
    }
    return { data, next: pos };
}

/**
 * 按 GIF 规范解码 LZW 压缩的图像索引流。
 * @param minCodeSize LZW 初始码宽（来自图像数据前的首字节）
 * @param data 由数据子块拼接得到的 LZW 压缩字节
 * @param pixelCount 当前帧期望解码出的像素数量
 * @returns 已解码的调色板索引数组
 */
function lzwDecode(minCodeSize: number, data: Uint8Array, pixelCount: number): Uint8Array {
    if (minCodeSize < 2 || minCodeSize > 11) fail(`非法 LZW 最小码宽 ${minCodeSize}`);
    const clearCode = 1 << minCodeSize;
    const eoiCode = clearCode + 1;
    const prefix = new Int32Array(4096).fill(-1);
    const suffix = new Uint8Array(4096);
    const stack = new Uint8Array(4096);
    for (let i = 0; i < clearCode; i++) suffix[i] = i;
    const output = new Uint8Array(pixelCount);
    let codeSize = minCodeSize + 1;
    let codeMask = (1 << codeSize) - 1;
    let next = clearCode + 2;
    let old = -1;
    let first = 0;
    let datum = 0;
    let bits = 0;
    let pos = 0;
    let op = 0;
    while (op < pixelCount) {
        while (bits < codeSize) {
            if (pos >= data.length) {
                // 少数编码器省略末尾 EOI；已解码像素达到期望时容忍。
                if (op >= pixelCount) return output;
                fail("LZW 码流在像素解码完成前截断");
            }
            datum |= data[pos++] << bits;
            bits += 8;
        }
        let code = datum & codeMask;
        datum >>>= codeSize;
        bits -= codeSize;
        if (code === clearCode) {
            codeSize = minCodeSize + 1;
            codeMask = (1 << codeSize) - 1;
            next = clearCode + 2;
            old = -1;
            continue;
        }
        if (code === eoiCode) break;
        if (old === -1) {
            if (code >= clearCode) fail(`LZW 首个码字 ${code} 非法`);
            output[op++] = suffix[code];
            old = code;
            first = code;
            continue;
        }
        let inCode = code;
        let top = 0;
        if (code >= next) {
            if (code > next) fail(`LZW 码字 ${code} 超过字典上限 ${next}`);
            stack[top++] = first;
            code = old;
        }
        let guard = 0;
        while (code >= clearCode) {
            if (++guard > 4096) fail("LZW 字典循环");
            stack[top++] = suffix[code];
            code = prefix[code];
            if (code < 0) fail("LZW 字典前缀非法");
        }
        first = suffix[code];
        stack[top++] = first;
        if (next < 4096) {
            prefix[next] = old;
            suffix[next] = first;
            next++;
            if (next === (1 << codeSize) && codeSize < 12) {
                codeSize++;
                codeMask = (1 << codeSize) - 1;
            }
        }
        old = inCode;
        while (top > 0 && op < pixelCount) output[op++] = stack[--top];
    }
    return output;
}

/**
 * 将 GIF 图像首帧同步解码到逻辑屏幕大小的 RGBA8 画布。
 * @param bytes 完整的 GIF 文件字节
 * @param [options] 解码选项，其中 maxPixels 限制画布及单帧允许的像素总数（默认 67,108,864）
 * @returns 首帧解码结果、透明通道状态与文件中的总帧数
 */
export function decodeGifRgba(
    bytes: Uint8Array,
    options: {
        /** 允许解码的最大像素总数（默认 67,108,864）。 */
        maxPixels?: number;
    } = {}
): GifDecodeResult {
    const maxPixels = options.maxPixels ?? 67_108_864;
    if (bytes.byteLength < 13) fail("数据过短");
    const signature = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5]);
    if (signature !== "GIF87a" && signature !== "GIF89a") fail("签名不是 GIF87a/GIF89a");
    const width = u16(bytes, 6);
    const height = u16(bytes, 8);
    if (width < 1 || height < 1) fail(`非法画布尺寸 ${width}x${height}`);
    if (width * height > maxPixels) fail(`像素数 ${width * height} 超过上限 ${maxPixels}`);
    const packed = bytes[10];
    const bgIndex = bytes[11];
    let pos = 13;
    let globalTable: Uint8Array | undefined;
    if (packed & 0x80) {
        const entries = 1 << ((packed & 0x07) + 1);
        if (pos + entries * 3 > bytes.byteLength) fail("全局调色板截断");
        globalTable = bytes.subarray(pos, pos + entries * 3);
        pos += entries * 3;
    }
    let transparentIndex = -1;
    let frameCount = 0;
    let decodedFirst = false;
    const out = new Uint8Array(width * height * 4);
    while (pos < bytes.byteLength) {
        const introducer = bytes[pos++];
        if (introducer === 0x3b) break; // GIF 文件结束标记（trailer）。
        if (introducer === 0x21) {
            if (pos >= bytes.byteLength) fail("扩展块截断");
            const label = bytes[pos++];
            if (label === 0xf9) {
                if (pos + 1 > bytes.byteLength) fail("图形控制扩展（GCE）数据截断");
                const size = bytes[pos++];
                if (size < 4 || pos + size > bytes.byteLength) fail("图形控制扩展（GCE）块长度非法");
                const gcePacked = bytes[pos];
                const transparent = (gcePacked & 0x01) !== 0;
                transparentIndex = transparent ? bytes[pos + 3] : -1;
                pos += size;
                const end = readSubBlocks(bytes, pos);
                pos = end.next;
            } else {
                const end = readSubBlocks(bytes, pos);
                pos = end.next;
            }
        } else if (introducer === 0x2c) {
            if (pos + 9 > bytes.byteLength) fail("图像描述符截断");
            const left = u16(bytes, pos);
            const top = u16(bytes, pos + 2);
            const fw = u16(bytes, pos + 4);
            const fh = u16(bytes, pos + 6);
            const imgPacked = bytes[pos + 8];
            pos += 9;
            let colorTable = globalTable;
            if (imgPacked & 0x80) {
                const entries = 1 << ((imgPacked & 0x07) + 1);
                if (pos + entries * 3 > bytes.byteLength) fail("局部调色板截断");
                colorTable = bytes.subarray(pos, pos + entries * 3);
                pos += entries * 3;
            }
            const interlaced = (imgPacked & 0x40) !== 0;
            if (pos >= bytes.byteLength) fail("缺少 LZW 最小码宽");
            const minCodeSize = bytes[pos++];
            const sub = readSubBlocks(bytes, pos);
            pos = sub.next;
            frameCount++;
            if (!decodedFirst) {
                if (!colorTable) fail("缺少调色板");
                if (left + fw > width || top + fh > height) fail("帧区域超出逻辑屏幕");
                if (transparentIndex < 0 && globalTable && bgIndex * 3 + 2 < globalTable.length) {
                    // 不含透明色时，逻辑屏幕未覆盖区域使用全局背景色。
                    for (let i = 0; i < width * height; i++) {
                        out[i * 4] = globalTable[bgIndex * 3];
                        out[i * 4 + 1] = globalTable[bgIndex * 3 + 1];
                        out[i * 4 + 2] = globalTable[bgIndex * 3 + 2];
                        out[i * 4 + 3] = 255;
                    }
                }
                if (fw * fh > maxPixels) fail(`帧像素数 ${fw * fh} 超过上限 ${maxPixels}`);
                const indices = lzwDecode(minCodeSize, sub.data, fw * fh);
                const rows: number[] = [];
                if (interlaced) {
                    const starts = [0, 4, 2, 1];
                    const steps = [8, 8, 4, 2];
                    for (let p = 0; p < 4; p++) {
                        for (let y = starts[p]; y < fh; y += steps[p]) rows.push(y);
                    }
                } else {
                    for (let y = 0; y < fh; y++) rows.push(y);
                }
                const paletteEntries = Math.floor(colorTable.length / 3);
                for (let rowIdx = 0; rowIdx < rows.length; rowIdx++) {
                    const y = rows[rowIdx];
                    for (let x = 0; x < fw; x++) {
                        const idx = indices[rowIdx * fw + x];
                        if (idx >= paletteEntries) fail(`调色板索引 ${idx} 越界（共 ${paletteEntries} 项）`);
                        if (transparentIndex >= 0 && idx === transparentIndex) {
                            const dst = ((top + y) * width + (left + x)) * 4;
                            out[dst] = 0; out[dst + 1] = 0; out[dst + 2] = 0; out[dst + 3] = 0;
                            continue;
                        }
                        const dst = ((top + y) * width + (left + x)) * 4;
                        out[dst] = colorTable[idx * 3];
                        out[dst + 1] = colorTable[idx * 3 + 1];
                        out[dst + 2] = colorTable[idx * 3 + 2];
                        out[dst + 3] = 255;
                    }
                }
                decodedFirst = true;
            }
        } else {
            fail(`未知 GIF 块引导符 0x${introducer.toString(16)}`);
        }
    }
    if (!decodedFirst) fail("未找到图像帧");
    return { width, height, data: out, hasAlpha: transparentIndex >= 0, frameCount };
}
