/**
 * 3MF 内置纯 TypeScript 图像解码/编码与纹理采样（PNG + JPEG）。
 *
 * - PNG：共享解码器 `src/utils/png.ts`（签名/CRC 校验、IHDR 8/16 位与 1/2/4 位、
 *   灰度/RGB/索引/灰度+Alpha/RGBA、tRNS、Adam7 隔行与 5 种滤波器）。
 * - JPEG：共享 `src/utils/jpeg.ts` 中内置的 jpeg-js 0.4.4 解码器（许可见 `licenses/`）。
 * - 编码：`encodePngRgba` 生成符合 PNG 规范的 RGBA8 图像（zlib stored 块，无外部依赖），
 *   用于 multiproperties 逐像素混合后的合成纹理字节。
 * - 采样：按 3MF Materials Extension 的 tilestyleu/v（wrap/mirror/clamp/none）与
 *   filter（auto/linear/nearest）规则采样，过滤在 sRGB 空间进行（规范建议）。
 */
import { crc32Bytes, zlibStore } from "../../utils/inflate.js";
import { decodePngRgba } from "../../utils/png.js";
import { decodeJpegRgba } from "./three-mf-jpeg.js";

export interface DecodedImage {
    /** 图像宽度（像素）。 */
    width: number;
    /** 图像高度（像素）。 */
    height: number;
    /** 通道数，固定为 4（RGBA）。 */
    channels: 4;
    /** RGBA8，按行优先排列，长度 = width * height * 4。 */
    data: Uint8Array;
    /** 源图像 MIME 类型（PNG 或 JPEG）。 */
    contentType: "image/png" | "image/jpeg";
}

export interface ImageDecodeOptions {
    /** 允许解码的最大像素数（宽 × 高），超出时抛错。 */
    maxPixels?: number;
    /** 允许的 RGBA 输出字节上限。 */
    maxOutputBytes?: number;
}

export type ImageTileStyle = "wrap" | "mirror" | "clamp" | "none";

export interface ImageSampleOptions {
    /** U 方向的平铺方式（缺省为 wrap）。 */
    tileStyleU?: ImageTileStyle;
    /** V 方向的平铺方式（缺省为 wrap）。 */
    tileStyleV?: ImageTileStyle;
    /** 采样过滤方式（缺省为 auto）。 */
    filter?: "auto" | "linear" | "nearest";
}

export interface RgbaSample {
    /** 红色通道（sRGB，0..1）。 */
    r: number;
    /** 绿色通道（sRGB，0..1）。 */
    g: number;
    /** 蓝色通道（sRGB，0..1）。 */
    b: number;
    /** Alpha 通道（线性，0..1）。 */
    a: number;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const MAX_PIXELS_DEFAULT = 64 * 1024 * 1024;

/**
 * 以大端序向缓冲区写入 32 位无符号整数。
 * @param data 目标字节数组。
 * @param offset 写入起始偏移。
 * @param value 要写入的数值（仅低 32 位有效）。
 */
function writeU32BE(data: Uint8Array, offset: number, value: number): void {
    data[offset] = (value >>> 24) & 0xff;
    data[offset + 1] = (value >>> 16) & 0xff;
    data[offset + 2] = (value >>> 8) & 0xff;
    data[offset + 3] = value & 0xff;
}

/**
 * 把 PNG 字节解码为 RGBA8 图像。
 * @param bytes PNG 字节。
 * @param [options] 解码限制（最大像素数与输出字节数）。
 * @returns 解码后的 RGBA 图像。
 */
export function decodePng(bytes: Uint8Array, options: ImageDecodeOptions = {}): DecodedImage {
    const result = decodePngRgba(bytes, {
        maxPixels: options.maxPixels,
        maxOutputBytes: options.maxOutputBytes,
        rejectUnknownCritical: false
    });
    return { width: result.width, height: result.height, channels: 4, data: result.data, contentType: "image/png" };
}

/**
 * 解码 PNG 或 JPEG 字节为 RGBA8。contentType 缺省时按魔数探测。
 * @param bytes PNG 或 JPEG 字节。
 * @param [contentType] 声明的 MIME 类型；缺省时按文件魔数探测。
 * @param [options] 图像解码限制。
 */
export function decodeImageData(bytes: Uint8Array, contentType?: string, options: ImageDecodeOptions = {}): DecodedImage {
    const normalized = (contentType ?? "").trim().toLowerCase();
    const isPngMagic = bytes.length >= 8 && PNG_SIGNATURE.every((value, index) => bytes[index] === value);
    const isJpegMagic = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    if (normalized === "image/png" || (!normalized && isPngMagic)) {
        if (!isPngMagic) throw new Error("纹理声明为 PNG，但数据缺少 PNG 签名。");
        return decodePng(bytes, options);
    }
    if (normalized === "image/jpeg" || normalized === "image/jpg" || (!normalized && isJpegMagic)) {
        if (!isJpegMagic) throw new Error("纹理声明为 JPEG，但数据缺少 SOI 标记。");
        const maxPixels = options.maxPixels ?? MAX_PIXELS_DEFAULT;
        const result = decodeJpegRgba(bytes, {
            maxResolutionInMP: Math.max(1, Math.floor(maxPixels / (1000 * 1000))),
            maxMemoryUsageInMB: 256
        });
        if (result.width * result.height > maxPixels) {
            throw new Error(`JPEG 像素数 ${result.width * result.height} 超过限制 ${maxPixels}。`);
        }
        return { width: result.width, height: result.height, channels: 4, data: result.data, contentType: "image/jpeg" };
    }
    if (isPngMagic) return decodePng(bytes, options);
    if (isJpegMagic) {
        const result = decodeJpegRgba(bytes, { maxResolutionInMP: 64, maxMemoryUsageInMB: 256 });
        return { width: result.width, height: result.height, channels: 4, data: result.data, contentType: "image/jpeg" };
    }
    throw new Error(`无法识别纹理图像格式（contentType="${contentType ?? ""}"）。`);
}

/**
 * 把 RGBA8 图像编码为 PNG 字节（filter=0 + zlib stored 块，输出为完全合法的 PNG）。
 * @param image RGBA8 图像（宽、高与像素数据）。
 */
export function encodePngRgba(image: {
    /** 图像宽度（像素）。 */
    width: number;
    /** 图像高度（像素）。 */
    height: number;
    /** RGBA8 像素字节，长度必须为 width × height × 4。 */
    data: Uint8Array
}): Uint8Array {
    const { width, height, data } = image;
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
        throw new Error("encodePngRgba: 宽高必须为正整数。");
    }
    if (data.length !== width * height * 4) {
        throw new Error("encodePngRgba: RGBA 数据长度与宽高不匹配。");
    }
    const raw = new Uint8Array(height * (width * 4 + 1));
    let src = 0;
    let dst = 0;
    for (let y = 0; y < height; y++) {
        raw[dst++] = 0;
        raw.set(data.subarray(src, src + width * 4), dst);
        src += width * 4;
        dst += width * 4;
    }
    const idat = zlibStore(raw);
    const chunk =
        /**
         * 构造一个带长度与 CRC32 的 PNG 数据块。
         * @param type 四字符块类型（如 IHDR、IDAT、IEND）。
         * @param payload 块数据。
         * @returns 完整的 PNG chunk 字节。
         */
        (type: string, payload: Uint8Array): Uint8Array => {
        const out = new Uint8Array(12 + payload.length);
        writeU32BE(out, 0, payload.length);
        for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
        out.set(payload, 8);
        writeU32BE(out, 8 + payload.length, crc32Bytes(out.subarray(4, 8 + payload.length)));
        return out;
    };
    const ihdr = new Uint8Array(13);
    writeU32BE(ihdr, 0, width);
    writeU32BE(ihdr, 4, height);
    ihdr[8] = 8;
    ihdr[9] = 6;
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;
    const chunks = [chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", new Uint8Array(0))];
    const total = 8 + chunks.reduce((sum, part) => sum + part.length, 0);
    const out = new Uint8Array(total);
    out.set(PNG_SIGNATURE, 0);
    let offset = 8;
    for (const part of chunks) {
        out.set(part, offset);
        offset += part.length;
    }
    return out;
}

/**
 * 返回非负取模结果，使负数也落在 0..modulus-1。
 * @param value 被取模的数值。
 * @param modulus 模数（正数）。
 * @returns 非负余数。
 */
function modPositive(value: number, modulus: number): number {
    const r = value % modulus;
    return r < 0 ? r + modulus : r;
}

/**
 * 按纹理平铺方式规范化单个坐标轴，并标记原坐标是否越界。
 * @param t 原始坐标。
 * @param style 平铺方式。
 * @returns 规范化后的坐标与越界标记。
 */
function normalizeAxisCoord(t: number, style: ImageTileStyle): {
    /** 归一化后的坐标（wrap/mirror 时折回 0..1，clamp 时截断）。 */
    t: number;
    /** 原坐标是否落在 0..1 之外（仅 none 样式使用）。 */
    outside: boolean
} {
    if (style === "wrap") return { t: modPositive(t, 1), outside: false };
    if (style === "mirror") {
        const m = modPositive(t, 2);
        return { t: m > 1 ? 2 - m : m, outside: false };
    }
    if (style === "clamp") return { t: Math.max(0, Math.min(1, t)), outside: false };
    if (t < 0 || t > 1) return { t: Math.max(0, Math.min(1, t)), outside: true };
    return { t, outside: false };
}

/**
 * 按平铺方式取指定整数像素的 RGBA 值；越界且无有效平铺时返回 null。
 * @param image 已解码的图像。
 * @param ix 像素列索引。
 * @param iy 像素行索引。
 * @param styleU U 方向平铺方式。
 * @param styleV V 方向平铺方式。
 * @returns RGBA 四元组，或 null。
 */
function texelAt(image: DecodedImage, ix: number, iy: number, styleU: ImageTileStyle, styleV: ImageTileStyle): [number, number, number, number] | null {
    let x = ix;
    let y = iy;
    const w = image.width;
    const h = image.height;
    if (styleU === "wrap") x = modPositive(x, w);
    else if (styleU === "mirror") {
        const period = 2 * w;
        const m = modPositive(x, period);
        x = m < w ? m : period - 1 - m;
    } else if (styleU === "clamp") x = Math.max(0, Math.min(w - 1, x));
    else if (x < 0 || x >= w) return null;
    if (styleV === "wrap") y = modPositive(y, h);
    else if (styleV === "mirror") {
        const period = 2 * h;
        const m = modPositive(y, period);
        y = m < h ? m : period - 1 - m;
    } else if (styleV === "clamp") y = Math.max(0, Math.min(h - 1, y));
    else if (y < 0 || y >= h) return null;
    const offset = (y * w + x) * 4;
    const d = image.data;
    return [d[offset], d[offset + 1], d[offset + 2], d[offset + 3]];
}

/**
 * 按 3MF 纹理平铺/过滤规则采样图像。返回 sRGB 0..1 的 RGBA（alpha 为线性 0..1）。
 * @param image 已解码的 RGBA 图像。
 * @param u U 纹理坐标。
 * @param v V 纹理坐标。
 * @param [options] 平铺与过滤选项。
 */
export function sampleDecodedImage(image: DecodedImage, u: number, v: number, options: ImageSampleOptions = {}): RgbaSample {
    const styleU = options.tileStyleU ?? "wrap";
    const styleV = options.tileStyleV ?? "wrap";
    const filter = options.filter ?? "auto";
    const au = normalizeAxisCoord(u, styleU);
    const av = normalizeAxisCoord(v, styleV);
    if (au.outside || av.outside) {
        if (styleU === "none" || styleV === "none") return { r: 0, g: 0, b: 0, a: 0 };
    }
    const w = image.width;
    const h = image.height;
    if (filter === "nearest") {
        const ix = Math.min(w - 1, Math.max(0, Math.floor(au.t * w)));
        const iy = Math.min(h - 1, Math.max(0, Math.floor(av.t * h)));
        const texel = texelAt(image, ix, iy, styleU, styleV);
        if (!texel) return { r: 0, g: 0, b: 0, a: 0 };
        return { r: texel[0] / 255, g: texel[1] / 255, b: texel[2] / 255, a: texel[3] / 255 };
    }
    const x = au.t * w - 0.5;
    const y = av.t * h - 0.5;
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const fx = x - x0;
    const fy = y - y0;
    const taps: Array<[number, number, number, number, number]> = [];
    for (const [dy, wy] of [[0, 1 - fy], [1, fy]] as Array<[number, number]>) {
        for (const [dx, wx] of [[0, 1 - fx], [1, fx]] as Array<[number, number]>) {
            const texel = texelAt(image, x0 + dx, y0 + dy, styleU, styleV);
            if (texel) taps.push([texel[0], texel[1], texel[2], texel[3], wx * wy]);
        }
    }
    if (taps.length === 0) return { r: 0, g: 0, b: 0, a: 0 };
    let weightSum = 0;
    let r = 0, g = 0, b = 0, a = 0;
    for (const [tr, tg, tb, ta, weight] of taps) {
        weightSum += weight;
        r += tr * weight;
        g += tg * weight;
        b += tb * weight;
        a += ta * weight;
    }
    if (weightSum <= 0) return { r: 0, g: 0, b: 0, a: 0 };
    return { r: r / weightSum / 255, g: g / weightSum / 255, b: b / weightSum / 255, a: a / weightSum / 255 };
}
