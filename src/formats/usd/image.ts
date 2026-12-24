/**
 * 用于 UsdUVTexture 的纯 TypeScript 图像解码与纹理采样。
 * PNG 和 JPEG 分别由 `src/utils/png.ts` 与 `src/utils/jpeg.ts` 中的共享同步解码器解码
 * （其中随附的 jpeg-js 内核采用 Apache-2.0 / BSD-3-Clause 许可证）。
 */
import { decodePngRgba } from "../../utils/png.js";
import { decodeJpegRgba } from "../../utils/jpeg.js";

export interface DecodedImage {
    /**
     * 图像宽度（像素）。
     */
    width: number;
    /**
     * 图像高度（像素）。
     */
    height: number;
    /**
     * RGBA8 像素数据，按行优先存储，从左上角开始。
     */
    data: Uint8Array;
}

const MAX_IMAGE_PIXELS = 64 * 1024 * 1024;
const JPEG_MAX_RESOLUTION_IN_MP = Math.max(1, Math.ceil(MAX_IMAGE_PIXELS / 1_000_000));
const JPEG_MAX_MEMORY_IN_MB = Math.max(64, Math.min(2048, Math.ceil((MAX_IMAGE_PIXELS * 4 * 2) / (1024 * 1024))));
const pngCache = new WeakMap<object, DecodedImage | null>();

/**
 * 根据 PNG 的 8 字节魔数判断字节流是否为 PNG 图像。
 *
 * @param bytes 待检测的字节数据。
 */
function isPng(bytes: Uint8Array): boolean {
    return bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 &&
        bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d &&
        bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
}

/**
 * 根据 JPEG 起始标记（FF D8 FF）判断字节流是否为 JPEG 图像。
 *
 * @param bytes 待检测的字节数据。
 */
function isJpeg(bytes: Uint8Array): boolean {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

/**
 * 使用共享的同步 PNG 解码器解码为 RGBA8 图像；最大像素数受 `MAX_IMAGE_PIXELS` 限制。
 *
 * @param bytes PNG 文件字节。
 */
function decodePng(bytes: Uint8Array): DecodedImage {
    const result = decodePngRgba(bytes, {
        maxPixels: MAX_IMAGE_PIXELS,
        verifyCrc: false,
        rejectUnknownCritical: false,
        requireIend: false
    });
    return { width: result.width, height: result.height, data: result.data };
}

/**
 * 解码 PNG 或 JPEG 字节为 RGBA8 图像；无法识别或解码失败时返回 null。同一字节对象的结果会缓存在 `WeakMap` 中。
 *
 * @param bytes 图像字节、字符串形式的字节，或 undefined（表示没有图像）。
 */
export function decodeImage(bytes: Uint8Array | string | undefined): DecodedImage | null {
    if (bytes === undefined) return null;
    const data = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
    if (!(data instanceof Uint8Array) || data.length < 8) return null;
    const cached = pngCache.get(data);
    if (cached !== undefined) return cached;
    let decoded: DecodedImage | null = null;
    try {
        if (isPng(data)) decoded = decodePng(data);
        else if (isJpeg(data)) {
            const result = decodeJpegRgba(data, {
                maxResolutionInMP: JPEG_MAX_RESOLUTION_IN_MP,
                maxMemoryUsageInMB: JPEG_MAX_MEMORY_IN_MB
            });
            if (result.width * result.height <= MAX_IMAGE_PIXELS) {
                decoded = { width: result.width, height: result.height, data: result.data };
            }
        }
    } catch {
        decoded = null;
    }
    pngCache.set(data, decoded);
    return decoded;
}

/**
 * 按 wrap 模式把纹理坐标的整数索引折回 `[0, size)` 范围；`black` 模式越界时返回 -1。
 *
 * @param value 原始坐标索引。
 * @param size 纹理在该方向上的尺寸。
 * @param mode wrap 模式（`clamp`、`mirror`、`black` 或 `repeat`，默认按 `repeat` 处理）。
 */
function wrapCoord(value: number, size: number, mode: string): number {
    const m = mode.toLowerCase();
    if (m === "clamp") return Math.min(size - 1, Math.max(0, value));
    if (m === "mirror") {
        if (size <= 0) return 0;
        let v = ((value % (2 * size)) + 2 * size) % (2 * size);
        if (v >= size) v = 2 * size - 1 - v;
        return Math.min(size - 1, Math.max(0, Math.floor(v)));
    }
    if (m === "black") return value < 0 || value >= size ? -1 : value;
    // 重复
    if (size <= 0) return 0;
    return ((value % size) + size) % size;
}

/**
 * 将 sRGB 编码的通道值转换为线性空间值。
 *
 * @param v sRGB 通道值（0–1）。
 */
function srgbToLinear(v: number): number {
    return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

export interface TextureSamplerOptions {
    /**
     * S 方向的 wrap 模式。
     */
    wrapS?: string;
    /**
     * T 方向的 wrap 模式。
     */
    wrapT?: string;
    /**
     * 纹理色彩空间（例如 `sRGB`）。
     */
    colorspace?: string;
    /**
     * 采样结果的逐通道缩放系数（默认 `[1, 1, 1, 1]`）。
     */
    scale?: number[];
    /**
     * 采样结果的逐通道偏移量（默认 `[0, 0, 0, 0]`）。
     */
    bias?: number[];
    /**
     * 图像不可用或坐标非有限时使用的回退 RGBA 颜色。
     */
    fallback?: number[];
}

/**
 * 在 UV 坐标处对图像做双线性采样（USD 的 st 坐标原点在左下角），并按选项处理 wrap、色彩空间转换、scale/bias 与回退颜色。
 *
 * @param image 已解码图像；为 null 时直接返回回退颜色。
 * @param u 水平纹理坐标（0–1）。
 * @param v 垂直纹理坐标（0–1，原点在左下角）。
 * @param options 采样选项：wrapS/wrapT、colorspace、scale、bias 与 fallback。
 */
export function sampleImage(
    image: DecodedImage | null,
    u: number,
    v: number,
    options: TextureSamplerOptions = {}
): [number, number, number, number] {
    const scale = options.scale && options.scale.length > 0 ? options.scale : [1, 1, 1, 1];
    const bias = options.bias && options.bias.length > 0 ? options.bias : [0, 0, 0, 0];
    const fallback = options.fallback && options.fallback.length > 0 ? options.fallback : [0, 0, 0, 1];
    let rgba: [number, number, number, number];
    if (!image || image.width === 0 || image.height === 0 || !Number.isFinite(u) || !Number.isFinite(v)) {
        rgba = [fallback[0] ?? 0, fallback[1] ?? 0, fallback[2] ?? 0, fallback[3] ?? 1];
    } else {
        const x = u * image.width - 0.5;
        const y = (1 - v) * image.height - 0.5;
        const x0 = Math.floor(x), y0 = Math.floor(y);
        const fx = x - x0, fy = y - y0;
        const sample = 
            /**
             * 读取并折回一个像素索引对应的 RGBA 归一化颜色；索引越界（black 模式）时返回不透明黑色。
             *
             * @param ix 水平像素索引。
             * @param iy 垂直像素索引。
             */
            (ix: number, iy: number): [number, number, number, number] => {
            const wx = wrapCoord(ix, image.width, options.wrapS ?? "repeat");
            const wy = wrapCoord(iy, image.height, options.wrapT ?? "repeat");
            if (wx < 0 || wy < 0) return [0, 0, 0, 1];
            const idx = (wy * image.width + wx) * 4;
            return [
                image.data[idx] / 255,
                image.data[idx + 1] / 255,
                image.data[idx + 2] / 255,
                image.data[idx + 3] / 255
            ];
        };
        const c00 = sample(x0, y0), c10 = sample(x0 + 1, y0);
        const c01 = sample(x0, y0 + 1), c11 = sample(x0 + 1, y0 + 1);
        rgba = [0, 0, 0, 0];
        for (let k = 0; k < 4; k++) {
            rgba[k] = (c00[k] * (1 - fx) + c10[k] * fx) * (1 - fy) +
                (c01[k] * (1 - fx) + c11[k] * fx) * fy;
        }
        if ((options.colorspace ?? "").toLowerCase() === "srgb" || options.colorspace === "sRGB") {
            rgba[0] = srgbToLinear(rgba[0]);
            rgba[1] = srgbToLinear(rgba[1]);
            rgba[2] = srgbToLinear(rgba[2]);
        }
    }
    return [
        rgba[0] * (scale[0] ?? 1) + (bias[0] ?? 0),
        rgba[1] * (scale[1] ?? 1) + (bias[1] ?? 0),
        rgba[2] * (scale[2] ?? 1) + (bias[2] ?? 0),
        rgba[3] * (scale[3] ?? 1) + (bias[3] ?? 0)
    ];
}
