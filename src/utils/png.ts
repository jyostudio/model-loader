/**
 * 共享纯 TypeScript 同步 PNG 解码器（浏览器/Node 中立；glTF / 3MF / USD 共用）。
 *
 * 支持：PNG 签名/IHDR/PLTE/tRNS/IDAT/IEND、全部 PNG 颜色类型（0/2/3/4/6）、
 * 位深 1/2/4/8/16、全部 5 种扫描线滤波器、Adam7 隔行扫描与 CRC-32 校验。
 * 输出统一为 RGBA8（16-bit 取高 8 位，低位深灰度/alpha 做规范缩放）。
 * 仅首帧（APNG 的 acTL/fcTL/fdAT 属于辅助块，IDAT 即默认图像），忽略 gAMA/cHRM/iCCP 等色彩管理信息。
 */
import { crc32Bytes, zlibInflate } from "./inflate.js";

/** PNG 解码结果。 */
export interface PngDecodeResult {
    /** 图像宽度（像素）。 */
    width: number;
    /** 图像高度（像素）。 */
    height: number;
    /** RGBA8 像素，长度 = width * height * 4。 */
    data: Uint8Array;
    /** 原图是否携带透明度信息（Alpha 通道或 tRNS 块）。 */
    hasAlpha: boolean;
    /** 原始位深（1/2/4/8/16）。 */
    bitDepth: number;
    /** 原始 PNG 颜色类型（0/2/3/4/6）。 */
    colorType: number;
    /** 是否使用 Adam7 隔行扫描。 */
    interlaced: boolean;
    /** 索引色图像的调色板条目数（仅颜色类型 3 返回）。 */
    paletteEntries?: number;
}

/** PNG 解码选项。 */
export interface PngDecodeOptions {
    /** 允许的最大像素数（默认 67,108,864）。 */
    maxPixels?: number;
    /** 解压输出字节上限；省略时使用扫描线期望长度 + 64。 */
    maxOutputBytes?: number;
    /** 是否逐块校验 CRC-32（默认 true）。 */
    verifyCrc?: boolean;
    /** 是否拒绝未知关键块（默认 true）。 */
    rejectUnknownCritical?: boolean;
    /** 是否要求 IEND 块（默认 true）。 */
    requireIend?: boolean;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const VALID_DEPTHS: { [colorType: number]: number[] } = {
    0: [1, 2, 4, 8, 16],
    2: [8, 16],
    3: [1, 2, 4, 8],
    4: [8, 16],
    6: [8, 16]
};
const COLOR_CHANNELS: { [colorType: number]: number } = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/**
 * 抛出带统一前缀的 PNG 解码错误。
 * @param message 具体错误描述。
 */
function fail(message: string): never {
    throw new Error(`PNG 解码失败: ${message}`);
}

/**
 * 以无符号大端 32 位整数读取 4 字节。
 * @param bytes 源字节数组。
 * @param offset 起始偏移。
 * @returns 读取到的数值。
 */
function readU32(bytes: Uint8Array, offset: number): number {
    return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

/**
 * 从指定偏移读取定长 ASCII 文本。
 * @param bytes 源字节数组。
 * @param offset 起始偏移。
 * @param length 字符数量。
 * @returns 由字节码直接组成的字符串。
 */
function ascii(bytes: Uint8Array, offset: number, length: number): string {
    let out = "";
    for (let i = 0; i < length; i++) out += String.fromCharCode(bytes[offset + i]);
    return out;
}

/**
 * PNG Paeth 预测器：返回与预测值 p = a + b - c 最接近的相邻像素值。
 * @param a 左侧像素值。
 * @param b 上方像素值。
 * @param c 左上像素值。
 * @returns 选中的预测值。
 */
function paeth(a: number, b: number, c: number): number {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
}

/**
 * 就地还原经过 PNG 扫描线滤波的一行或多行数据。
 * @param scan 含每行滤波器字节的扫描线数据。
 * @param rowBytes 每行未滤波的字节数。
 * @param height 行数。
 * @param bpp 每像素完整字节数（至少 1）。
 */
function unfilter(scan: Uint8Array, rowBytes: number, height: number, bpp: number): void {
    let prevRow = -1;
    for (let y = 0; y < height; y++) {
        const rowStart = y * (rowBytes + 1);
        const filter = scan[rowStart];
        const cur = rowStart + 1;
        if (filter > 4) fail(`第 ${y} 行使用了非法滤波器类型 ${filter}`);
        for (let x = 0; x < rowBytes; x++) {
            const raw = scan[cur + x];
            const left = x >= bpp ? scan[cur + x - bpp] : 0;
            const up = prevRow >= 0 ? scan[prevRow + 1 + x] : 0;
            const upLeft = prevRow >= 0 && x >= bpp ? scan[prevRow + 1 + x - bpp] : 0;
            let value: number;
            switch (filter) {
                case 1: value = raw + left; break;
                case 2: value = raw + up; break;
                case 3: value = raw + ((left + up) >> 1); break;
                case 4: value = raw + paeth(left, up, upLeft); break;
                default: value = raw; break;
            }
            scan[cur + x] = value & 0xff;
        }
        prevRow = rowStart;
    }
}

/**
 * 读取一个指定位深的采样值（支持子字节打包与大端 16 位）。
 * @param row 扫描线数据。
 * @param rowOffset 当前行数据的起始偏移。
 * @param index 采样序号（按通道计数）。
 * @param bitDepth 位深（1/2/4/8/16）。
 * @returns 原始采样值。
 */
function readSample(row: Uint8Array, rowOffset: number, index: number, bitDepth: number): number {
    if (bitDepth === 8) return row[rowOffset + index];
    if (bitDepth === 16) {
        const o = rowOffset + index * 2;
        return (row[o] << 8) | row[o + 1];
    }
    const bitOffset = index * bitDepth;
    const byte = row[rowOffset + (bitOffset >> 3)];
    const shift = 8 - bitDepth - (bitOffset & 7);
    return (byte >> shift) & ((1 << bitDepth) - 1);
}

/** PNG 的 IHDR 头信息（解码器内部使用）。 */
interface PngHeader {
    /** 图像宽度（像素）。 */
    width: number;
    /** 图像高度（像素）。 */
    height: number;
    /** 位深（1/2/4/8/16）。 */
    bitDepth: number;
    /** PNG 颜色类型（0/2/3/4/6）。 */
    colorType: number;
    /** 是否使用 Adam7 隔行扫描。 */
    interlaced: boolean;
}

/** 解码过程中整理出的调色板与透明度表（解码器内部使用）。 */
interface PngPalette {
    /** 调色板 RGB 表（每项 3 字节）。 */
    rgb: Uint8Array;
    /** 每个调色板索引对应的 Alpha 值（默认 255）。 */
    alpha: Uint8Array;
    /** 有效调色板条目数。 */
    entries: number;
    /** 灰度图的 tRNS 透明色采样值。 */
    trnsGray?: number;
    /** 真彩图的 tRNS 透明色 RGB 值。 */
    trnsRgb?: [number, number, number];
    /** 是否出现 tRNS 块。 */
    hasTrns: boolean;
}

/**
 * 解码单个非隔行或 Adam7 通道的原始扫描线，并写入 RGBA8 缓冲。
 * @param passRgba 输出 RGBA 缓冲（大小为 passWidth * passHeight * 4）。
 * @param rawPass 该通道的滤波后扫描线字节。
 * @param passWidth 通道宽度（像素）。
 * @param passHeight 通道高度（像素）。
 * @param header PNG 头信息。
 * @param palette 调色板与透明度信息。
 */
function decodePassToRgba(
    passRgba: Uint8Array,
    rawPass: Uint8Array,
    passWidth: number,
    passHeight: number,
    header: PngHeader,
    palette: PngPalette
): void {
    const { bitDepth, colorType } = header;
    const channels = COLOR_CHANNELS[colorType];
    const bitsPerPixel = channels * bitDepth;
    const rowBytes = Math.ceil((passWidth * bitsPerPixel) / 8);
    const bpp = Math.max(1, Math.ceil(bitsPerPixel / 8));
    unfilter(rawPass, rowBytes, passHeight, bpp);
    const maxSample = (1 << bitDepth) - 1;
    const scale =
        /**
         * 将原始采样值缩放为 8 位表示（16 位取高 8 位，低位深按比例取整）。
         * @param sample 原始采样值。
         * @returns 0–255 的 8 位值。
         */
        (sample: number): number => {
            if (bitDepth === 16) return sample >>> 8;
            if (bitDepth === 8) return sample;
            return Math.round((sample * 255) / maxSample);
        };
    for (let y = 0; y < passHeight; y++) {
        const rowOffset = y * (rowBytes + 1) + 1;
        for (let x = 0; x < passWidth; x++) {
            const out = (y * passWidth + x) * 4;
            const base = x * channels;
            if (colorType === 0) {
                const g = readSample(rawPass, rowOffset, base, bitDepth);
                const gray = scale(g);
                passRgba[out] = gray;
                passRgba[out + 1] = gray;
                passRgba[out + 2] = gray;
                passRgba[out + 3] = palette.trnsGray !== undefined && g === palette.trnsGray ? 0 : 255;
            } else if (colorType === 2) {
                const r = readSample(rawPass, rowOffset, base, bitDepth);
                const g = readSample(rawPass, rowOffset, base + 1, bitDepth);
                const b = readSample(rawPass, rowOffset, base + 2, bitDepth);
                passRgba[out] = scale(r);
                passRgba[out + 1] = scale(g);
                passRgba[out + 2] = scale(b);
                const trns = palette.trnsRgb;
                passRgba[out + 3] = trns && r === trns[0] && g === trns[1] && b === trns[2] ? 0 : 255;
            } else if (colorType === 3) {
                const index = readSample(rawPass, rowOffset, base, bitDepth);
                if (index >= palette.entries) fail(`调色板索引 ${index} 越界（共 ${palette.entries} 项）`);
                passRgba[out] = palette.rgb[index * 3];
                passRgba[out + 1] = palette.rgb[index * 3 + 1];
                passRgba[out + 2] = palette.rgb[index * 3 + 2];
                passRgba[out + 3] = palette.alpha[index];
            } else if (colorType === 4) {
                const g = readSample(rawPass, rowOffset, base, bitDepth);
                const a = readSample(rawPass, rowOffset, base + 1, bitDepth);
                const gray = scale(g);
                passRgba[out] = gray;
                passRgba[out + 1] = gray;
                passRgba[out + 2] = gray;
                passRgba[out + 3] = scale(a);
            } else {
                const r = readSample(rawPass, rowOffset, base, bitDepth);
                const g = readSample(rawPass, rowOffset, base + 1, bitDepth);
                const b = readSample(rawPass, rowOffset, base + 2, bitDepth);
                const a = readSample(rawPass, rowOffset, base + 3, bitDepth);
                passRgba[out] = scale(r);
                passRgba[out + 1] = scale(g);
                passRgba[out + 2] = scale(b);
                passRgba[out + 3] = scale(a);
            }
        }
    }
}

/**
 * 解码 PNG 为 RGBA8。
 * @param bytes 完整 PNG 字节
 * @param options 像素数上限、inflate 字节上限与兼容严格度选项
 * @returns 解码结果，包含原始尺寸、颜色类型与 RGBA8 像素。
 */
export function decodePngRgba(bytes: Uint8Array, options: PngDecodeOptions = {}): PngDecodeResult {
    const maxPixels = options.maxPixels ?? 67_108_864;
    const verifyCrc = options.verifyCrc !== false;
    const rejectUnknownCritical = options.rejectUnknownCritical !== false;
    const requireIend = options.requireIend !== false;
    if (bytes.byteLength < 8 + 25 + 12) fail(`数据过短（${bytes.byteLength} 字节）`);
    for (let i = 0; i < 8; i++) {
        if (bytes[i] !== PNG_SIGNATURE[i]) fail("签名不是 PNG");
    }
    let offset = 8;
    let header: PngHeader | undefined;
    let paletteRgb: Uint8Array | undefined;
    let paletteEntries = 0;
    const trnsChunks: Uint8Array[] = [];
    const idatChunks: Uint8Array[] = [];
    let sawIend = false;
    let sawPlte = false;
    while (offset + 12 <= bytes.byteLength) {
        const length = readU32(bytes, offset);
        const type = ascii(bytes, offset + 4, 4);
        const dataStart = offset + 8;
        if (dataStart + length + 4 > bytes.byteLength) {
            fail(`块 ${type} 数据截断（声明长度 ${length}，剩余 ${bytes.byteLength - dataStart} 字节）`);
        }
        if (verifyCrc) {
            const storedCrc = readU32(bytes, dataStart + length);
            const actualCrc = crc32Bytes(bytes.subarray(offset + 4, dataStart + length));
            if (storedCrc !== actualCrc) fail(`块 ${type} CRC 校验失败`);
        }
        const data = bytes.subarray(dataStart, dataStart + length);
        if (type === "IHDR") {
            if (header) fail("出现重复的 IHDR 块");
            if (length !== 13) fail(`IHDR 长度必须为 13，实际 ${length}`);
            const width = readU32(data, 0);
            const height = readU32(data, 4);
            const bitDepth = data[8];
            const colorType = data[9];
            const compression = data[10];
            const filter = data[11];
            const interlace = data[12];
            if (width < 1 || height < 1 || width > 0x7fffffff || height > 0x7fffffff) {
                fail(`非法图像尺寸 ${width}x${height}`);
            }
            if (width * height > maxPixels) fail(`像素数 ${width * height} 超过上限 ${maxPixels}`);
            const validDepths = VALID_DEPTHS[colorType];
            if (!validDepths) fail(`非法颜色类型 ${colorType}`);
            if (!validDepths.includes(bitDepth)) fail(`颜色类型 ${colorType} 不支持位深 ${bitDepth}`);
            if (compression !== 0) fail(`不支持的压缩方法 ${compression}`);
            if (filter !== 0) fail(`不支持的滤波方法 ${filter}`);
            if (interlace !== 0 && interlace !== 1) fail(`不支持的隔行方法 ${interlace}`);
            header = { width, height, bitDepth, colorType, interlaced: interlace === 1 };
        } else if (type === "PLTE") {
            if (!header) fail("PLTE 出现在 IHDR 之前");
            if (length === 0 || length % 3 !== 0 || length / 3 > 256) fail(`PLTE 长度非法 ${length}`);
            paletteRgb = data.slice();
            paletteEntries = length / 3;
            sawPlte = true;
        } else if (type === "tRNS") {
            trnsChunks.push(data.slice());
        } else if (type === "IDAT") {
            if (!header) fail("IDAT 出现在 IHDR 之前");
            idatChunks.push(data);
        } else if (type === "IEND") {
            sawIend = true;
            break;
        } else if (rejectUnknownCritical && (type.charCodeAt(0) & 0x20) === 0) {
            // 首字母大写表示关键块；未知关键块无法安全解码。
            fail(`不支持的未知关键块 ${type}`);
        }
        offset = dataStart + length + 4;
    }
    if (!header) fail("缺少 IHDR 块");
    if (idatChunks.length === 0) fail("缺少 IDAT 块");
    if (!sawIend && requireIend) fail("缺少 IEND 块（数据可能截断）");

    const { width, height, bitDepth, colorType, interlaced } = header;
    const channels = COLOR_CHANNELS[colorType];
    const bitsPerPixel = channels * bitDepth;
    const fullRowBytes = Math.ceil((width * bitsPerPixel) / 8);

    const palette: PngPalette = {
        rgb: new Uint8Array(256 * 3),
        alpha: new Uint8Array(256).fill(255),
        entries: 0,
        hasTrns: trnsChunks.length > 0
    };
    if (colorType === 3) {
        if (!sawPlte || !paletteRgb) fail("索引色 PNG 缺少 PLTE 块");
        palette.rgb = paletteRgb;
        palette.entries = paletteEntries;
    }
    if (trnsChunks.length > 0) {
        const trns = trnsChunks[0];
        if (colorType === 3) {
            if (trns.length > palette.entries) fail("tRNS 条目数超过调色板大小");
            for (let i = 0; i < trns.length; i++) palette.alpha[i] = trns[i];
        } else if (colorType === 0) {
            if (trns.length !== 2) fail("灰度 tRNS 长度必须为 2");
            palette.trnsGray = (trns[0] << 8) | trns[1];
        } else if (colorType === 2) {
            if (trns.length !== 6) fail("RGB tRNS 长度必须为 6");
            palette.trnsRgb = [
                (trns[0] << 8) | trns[1],
                (trns[2] << 8) | trns[3],
                (trns[4] << 8) | trns[5]
            ];
        } else {
            fail(`颜色类型 ${colorType} 不允许 tRNS 块`);
        }
    }

    const out = new Uint8Array(width * height * 4);
    let idat: Uint8Array;
    if (idatChunks.length === 1) {
        idat = idatChunks[0];
    } else {
        let total = 0;
        for (const chunk of idatChunks) total += chunk.length;
        idat = new Uint8Array(total);
        let cursor = 0;
        for (const chunk of idatChunks) {
            idat.set(chunk, cursor);
            cursor += chunk.length;
        }
    }

    const expectedPassBytes: number[] = [];
    const passes: Array<{
        /** 通道在整图中的起始 X 坐标。 */
        sx: number;
        /** 通道在整图中的起始 Y 坐标。 */
        sy: number;
        /** 通道在 X 方向的采样步长。 */
        dx: number;
        /** 通道在 Y 方向的采样步长。 */
        dy: number;
        /** 通道宽度（像素）。 */
        pw: number;
        /** 通道高度（像素）。 */
        ph: number;
        /** 通道每行未滤波的字节数。 */
        rowBytes: number;
    }> = [];
    if (!interlaced) {
        passes.push({ sx: 0, sy: 0, dx: 1, dy: 1, pw: width, ph: height, rowBytes: fullRowBytes });
        expectedPassBytes.push(height * (fullRowBytes + 1));
    } else {
        const startX = [0, 4, 0, 2, 0, 1, 0];
        const startY = [0, 0, 4, 0, 2, 0, 1];
        const stepX = [8, 8, 4, 4, 2, 2, 1];
        const stepY = [8, 8, 8, 4, 4, 2, 2];
        for (let p = 0; p < 7; p++) {
            const pw = width > startX[p] ? Math.ceil((width - startX[p]) / stepX[p]) : 0;
            const ph = height > startY[p] ? Math.ceil((height - startY[p]) / stepY[p]) : 0;
            if (pw === 0 || ph === 0) continue;
            const rowBytes = Math.ceil((pw * bitsPerPixel) / 8);
            passes.push({ sx: startX[p], sy: startY[p], dx: stepX[p], dy: stepY[p], pw, ph, rowBytes });
            expectedPassBytes.push(ph * (rowBytes + 1));
        }
    }
    const expectedRaw = expectedPassBytes.reduce((a, b) => a + b, 0);
    const maxOutputBytes = options.maxOutputBytes === undefined
        ? expectedRaw + 64
        : Math.min(options.maxOutputBytes, expectedRaw + 64);
    const inflated = zlibInflate(idat, { maxOutputBytes });
    if (inflated.length !== expectedRaw) {
        fail(`解压后的扫描线字节数 ${inflated.length} 与期望 ${expectedRaw} 不一致`);
    }
    let cursor = 0;
    for (const pass of passes) {
        const passBytes = pass.ph * (pass.rowBytes + 1);
        const rawPass = inflated.subarray(cursor, cursor + passBytes);
        cursor += passBytes;
        const passRgba = new Uint8Array(pass.pw * pass.ph * 4);
        decodePassToRgba(passRgba, rawPass, pass.pw, pass.ph, header, palette);
        if (pass.pw === width && pass.ph === height && pass.dx === 1 && pass.dy === 1) {
            out.set(passRgba);
        } else {
            for (let y = 0; y < pass.ph; y++) {
                for (let x = 0; x < pass.pw; x++) {
                    const src = (y * pass.pw + x) * 4;
                    const dstX = pass.sx + x * pass.dx;
                    const dstY = pass.sy + y * pass.dy;
                    const dst = (dstY * width + dstX) * 4;
                    out[dst] = passRgba[src];
                    out[dst + 1] = passRgba[src + 1];
                    out[dst + 2] = passRgba[src + 2];
                    out[dst + 3] = passRgba[src + 3];
                }
            }
        }
    }

    const hasAlpha = colorType === 4 || colorType === 6 || trnsChunks.length > 0;
    return {
        width,
        height,
        data: out,
        hasAlpha,
        bitDepth,
        colorType,
        interlaced,
        ...(colorType === 3 ? { paletteEntries } : {})
    };
}
