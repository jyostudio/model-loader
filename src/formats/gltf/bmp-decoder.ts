/**
 * 纯 TypeScript 同步 BMP 解码器（未压缩 BI_RGB 与 32-bit BI_BITFIELDS）。
 * 支持 1/4/8-bit 调色板、24-bit、32-bit，以及自底向上/自顶向下两种行序。
 *
 * BMP 解码得到的 RGBA8 图像。
 */
export interface BmpDecodeResult {
    /** 图像像素宽度。 */
    width: number;
    /** 图像像素高度。 */
    height: number;
    /** 按行优先排列的 RGBA8 像素数据（长度为 width * height * 4）。 */
    data: Uint8Array;
    /** 图像是否包含实际生效的透明通道。 */
    hasAlpha: boolean;
}

/**
 * 抛出带统一前缀的 BMP 解码错误。
 * @param message 具体错误原因
 * @returns 永不返回，调用总会抛出异常
 */
function fail(message: string): never {
    throw new Error(`BMP 解码失败: ${message}`);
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
 * 从字节数组指定偏移处读取小端序 32 位无符号整数。
 * @param b 待读取的字节数组
 * @param o 以字节为单位的读取偏移
 * @returns 读取到的 32 位无符号整数
 */
function u32(b: Uint8Array, o: number): number {
    return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}
/**
 * 从字节数组指定偏移处读取小端序 32 位有符号整数。
 * @param b 待读取的字节数组
 * @param o 以字节为单位的读取偏移
 * @returns 读取到的 32 位有符号整数
 */
function i32(b: Uint8Array, o: number): number {
    return b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24);
}

/**
 * 计算位域掩码的尾随零位数，即把最低有效置位右对齐所需的位移量。
 * @param mask 位域掩码
 * @returns 掩码右对齐所需的位移量；掩码为零时返回 0
 */
function maskShift(mask: number): number {
    if (mask === 0) return 0;
    let shift = 0;
    while (((mask >>> shift) & 1) === 0) shift++;
    return shift;
}
/**
 * 返回位域掩码按最低有效置位右对齐后的数值。
 * @param mask 位域掩码
 * @returns 右对齐后的掩码数值
 */
function maskMax(mask: number): number {
    return mask >>> maskShift(mask);
}

/**
 * 将 BMP 图像同步解码为 RGBA8。
 * @param bytes 完整的 BMP 文件字节
 * @param [options] 解码选项，其中 maxPixels 限制允许的像素总数（默认 67,108,864）
 * @returns 包含尺寸、RGBA8 像素和透明通道状态的解码结果
 */
export function decodeBmpRgba(
    bytes: Uint8Array,
    options: {
        /** 允许解码的最大像素总数（默认 67,108,864）。 */
        maxPixels?: number;
    } = {}
): BmpDecodeResult {
    const maxPixels = options.maxPixels ?? 67_108_864;
    if (bytes.byteLength < 54 || bytes[0] !== 0x42 || bytes[1] !== 0x4d) fail("缺少 BM 签名或文件头不完整");
    const pixelOffset = u32(bytes, 10);
    const dibSize = u32(bytes, 14);
    if (dibSize < 40) fail(`不支持的 DIB 头大小 ${dibSize}`);
    if (14 + dibSize > bytes.byteLength) fail("DIB 头截断");
    const width = i32(bytes, 18);
    const rawHeight = i32(bytes, 22);
    const planes = u16(bytes, 26);
    const bpp = u16(bytes, 28);
    const compression = u32(bytes, 30);
    const clrUsed = u32(bytes, 46);
    if (planes !== 1) fail(`planes 必须为 1，实际 ${planes}`);
    if (width <= 0 || rawHeight === 0) fail(`非法尺寸 ${width}x${rawHeight}`);
    const height = Math.abs(rawHeight);
    if (width * height > maxPixels) fail(`像素数 ${width * height} 超过上限 ${maxPixels}`);
    if (![1, 4, 8, 24, 32].includes(bpp)) fail(`不支持的位深 ${bpp}`);
    if (compression !== 0 && !(compression === 3 && bpp === 32)) {
        fail(`不支持的压缩方式 ${compression}（仅支持 BI_RGB 与 32-bit BI_BITFIELDS）`);
    }
    const topDown = rawHeight < 0;
    const paletteOffset = 14 + dibSize;
    const paletteCount = bpp <= 8 ? (clrUsed > 0 ? clrUsed : 1 << bpp) : 0;
    if (bpp <= 8 && paletteOffset + paletteCount * 4 > bytes.byteLength) fail("调色板截断");
    const palette = new Uint8Array(Math.max(1, paletteCount) * 4);
    for (let i = 0; i < paletteCount; i++) {
        const o = paletteOffset + i * 4;
        palette[i * 4] = bytes[o + 2];
        palette[i * 4 + 1] = bytes[o + 1];
        palette[i * 4 + 2] = bytes[o];
        palette[i * 4 + 3] = 255;
    }
    let rMask = 0x00ff0000, gMask = 0x0000ff00, bMask = 0x000000ff, aMask = 0;
    let hasAlpha = false;
    if (compression === 3) {
        const maskOffset = dibSize >= 52 ? 14 + 40 : 14 + 40;
        if (maskOffset + 12 > bytes.byteLength) fail("位域掩码截断");
        rMask = u32(bytes, maskOffset);
        gMask = u32(bytes, maskOffset + 4);
        bMask = u32(bytes, maskOffset + 8);
        if (dibSize >= 56) {
            // V3 扩展/ V4 / V5 头在 RGB 掩码之后定义 alpha 掩码。
            aMask = u32(bytes, maskOffset + 12);
        }
        hasAlpha = aMask !== 0;
        if (!rMask || !gMask || !bMask) fail("BI_BITFIELDS 掩码非法");
    }
    const rowStride = Math.floor((bpp * width + 31) / 32) * 4;
    if (pixelOffset + rowStride * height > bytes.byteLength) {
        fail(`像素数据截断（需要 ${rowStride * height} 字节，剩余 ${bytes.byteLength - pixelOffset} 字节）`);
    }
    if (compression === 0 && bpp === 32) {
        // BI_RGB 32-bit 的 alpha 字节通常为 0（未使用）；全部为 0 时按不透明处理。
        hasAlpha = false;
        for (let y = 0; y < height && !hasAlpha; y++) {
            const row = pixelOffset + y * rowStride;
            for (let x = 0; x < width; x++) {
                if (bytes[row + x * 4 + 3] !== 0) { hasAlpha = true; break; }
            }
        }
    }
    const rShift = maskShift(rMask), gShift = maskShift(gMask), bShift = maskShift(bMask), aShift = maskShift(aMask);
    const rMax = maskMax(rMask) || 1, gMax = maskMax(gMask) || 1, bMax = maskMax(bMask) || 1, aMax = maskMax(aMask) || 1;
    const out = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
        const srcRow = pixelOffset + (topDown ? y : height - 1 - y) * rowStride;
        for (let x = 0; x < width; x++) {
            const dst = (y * width + x) * 4;
            let r: number, g: number, b: number, a = 255;
            if (bpp <= 8) {
                const bitOffset = x * bpp;
                const byte = bytes[srcRow + (bitOffset >> 3)];
                const shift = 8 - bpp - (bitOffset & 7);
                const index = (byte >> shift) & ((1 << bpp) - 1);
                if (index >= paletteCount && !(bpp <= 8 && clrUsed === 0)) {
                    fail(`调色板索引 ${index} 越界（共 ${paletteCount} 项）`);
                }
                r = palette[index * 4];
                g = palette[index * 4 + 1];
                b = palette[index * 4 + 2];
            } else if (bpp === 24) {
                const o = srcRow + x * 3;
                b = bytes[o]; g = bytes[o + 1]; r = bytes[o + 2];
            } else {
                const value = u32(bytes, srcRow + x * 4);
                if (compression === 3) {
                    r = Math.round((((value & rMask) >>> rShift) * 255) / rMax);
                    g = Math.round((((value & gMask) >>> gShift) * 255) / gMax);
                    b = Math.round((((value & bMask) >>> bShift) * 255) / bMax);
                    if (aMask) a = Math.round((((value & aMask) >>> aShift) * 255) / aMax);
                } else {
                    b = bytes[srcRow + x * 4];
                    g = bytes[srcRow + x * 4 + 1];
                    r = bytes[srcRow + x * 4 + 2];
                    a = hasAlpha ? bytes[srcRow + x * 4 + 3] : 255;
                }
            }
            out[dst] = r; out[dst + 1] = g; out[dst + 2] = b; out[dst + 3] = a;
        }
    }
    return { width, height, data: out, hasAlpha };
}
