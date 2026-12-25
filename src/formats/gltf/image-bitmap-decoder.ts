/**
 * 浏览器/Worker 原生图像异步快路径：
 * createImageBitmap(Blob) → OffscreenCanvas(2D) → getImageData → RGBA8。
 *
 * 仅在运行环境同时提供 createImageBitmap、OffscreenCanvas 与 Blob 时启用；
 * Node、缺少 OffscreenCanvas 的 Worker 或旧浏览器由调用方保持同步 JS 解码回退。
 */
import { sniffImageMime, type DecodedImage } from "./image-decoder.js";

/** 可由 createImageBitmap 原生解码的 MIME 类型。 */
export type ImageBitmapMime = "image/png" | "image/jpeg" | "image/webp" | "image/gif" | "image/bmp";

/** 可通过 createImageBitmap 解码的环境能力集合。 */
export interface ImageBitmapDecoderEnvironment {
    /** 原生异步位图解码函数（已绑定全局 this）。 */
    createImageBitmap: (image: Blob, options?: ImageBitmapOptions) => Promise<ImageBitmap>;
    /** 可用于离屏栅格化与读取像素的 OffscreenCanvas 构造器。 */
    OffscreenCanvas: new (width: number, height: number) => OffscreenCanvas;
    /** 用于构造带 MIME 的 Blob 的构造器。 */
    Blob: typeof Blob;
}

/** 原生异步路径从文件头预检得到的图像信息。 */
export interface InspectedBitmapImage {
    /** 按魔数校正后的 MIME 类型。 */
    mimeType: ImageBitmapMime;
    /** 图像宽度（像素）。 */
    width: number;
    /** 图像高度（像素）。 */
    height: number;
    /** 宽高乘积（像素总数）。 */
    pixels: number;
    /** PNG 原始位深。 */
    pngBitDepth?: number;
    /** PNG 原始颜色类型。 */
    pngColorType?: number;
    /** PNG 是否使用 Adam7 隔行扫描。 */
    pngInterlaced?: boolean;
    /** PNG 头部声明的透明度信息（颜色类型或 tRNS 块）。 */
    pngHasAlpha?: boolean;
    /** WebP 是否为无损 VP8L。 */
    webpLossless?: boolean;
    /** GIF 文件内图像帧数。 */
    gifFrameCount?: number;
    /** GIF 末尾图形控制扩展是否带透明色。 */
    gifHasAlpha?: boolean;
    /** BMP 每像素位数（仅用于 32-bit BI_RGB 透明度兼容处理）。 */
    bmpBitsPerPixel?: number;
    /** BMP 压缩方式。 */
    bmpCompression?: number;
    /** BMP BI_BITFIELDS 头是否声明了非零 alpha 掩码（同步解码器据此返回 hasAlpha）。 */
    bmpHasDeclaredAlpha?: boolean;
}

/**
 * 检测当前全局环境是否支持原生异步位图解码路径。
 * 主线程和具备 OffscreenCanvas 的 Worker 均可能支持；Node 与缺少任一能力的 Worker 返回 undefined。
 * @returns 已绑定能力的解码环境；不支持时返回 `undefined`。
 */
export function getImageBitmapDecoderEnvironment(): ImageBitmapDecoderEnvironment | undefined {
    const scope = globalThis as any;
    if (typeof scope.createImageBitmap !== "function" ||
        typeof scope.OffscreenCanvas !== "function" ||
        typeof scope.Blob !== "function") {
        return undefined;
    }
    const canvasPrototype = scope.OffscreenCanvas.prototype;
    if (!canvasPrototype || typeof canvasPrototype.getContext !== "function") return undefined;
    return {
        createImageBitmap: scope.createImageBitmap.bind(scope),
        OffscreenCanvas: scope.OffscreenCanvas,
        Blob: scope.Blob
    };
}

/**
 * 读取无符号 16 位大端整数。
 * @param bytes 源字节。
 * @param offset 起始偏移。
 */
function readU16BE(bytes: Uint8Array, offset: number): number {
    return (bytes[offset] << 8) | bytes[offset + 1];
}

/**
 * 读取无符号 32 位大端整数。
 * @param bytes 源字节。
 * @param offset 起始偏移。
 */
function readU32BE(bytes: Uint8Array, offset: number): number {
    return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

/**
 * 读取无符号 16 位小端整数。
 * @param bytes 源字节。
 * @param offset 起始偏移。
 */
function readU16LE(bytes: Uint8Array, offset: number): number {
    return bytes[offset] | (bytes[offset + 1] << 8);
}

/**
 * 读取无符号 32 位小端整数。
 * @param bytes 源字节。
 * @param offset 起始偏移。
 */
function readU32LE(bytes: Uint8Array, offset: number): number {
    return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

/**
 * 读取无符号 24 位小端整数。
 * @param bytes 源字节。
 * @param offset 起始偏移。
 */
function readU24LE(bytes: Uint8Array, offset: number): number {
    return bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16);
}

/**
 * 校验文件头尺寸并生成像素总数；非法尺寸或溢出时抛出错误。
 * @param width 宽度。
 * @param height 高度。
 * @param label 错误前缀。
 */
function checkedPixels(width: number, height: number, label: string): number {
    const pixels = width * height;
    if (!Number.isInteger(width) || !Number.isInteger(height) ||
        width < 1 || height < 1 || !Number.isSafeInteger(pixels) || pixels < 1) {
        throw new Error(`${label}: 非法图像尺寸 ${width}x${height}`);
    }
    return pixels;
}

/** PNG 合法的位深集合（按颜色类型）。 */
const PNG_VALID_DEPTHS: { [colorType: number]: number[] } = {
    0: [1, 2, 4, 8, 16],
    2: [8, 16],
    3: [1, 2, 4, 8],
    4: [8, 16],
    6: [8, 16]
};

/**
 * 解析 PNG IHDR 与 tRNS 块（不读取 IDAT 像素）。
 * @param bytes PNG 文件字节。
 */
function inspectPng(bytes: Uint8Array): InspectedBitmapImage {
    const label = "PNG 文件头解析失败";
    if (bytes.byteLength < 8 + 25 + 12) throw new Error(`${label}: 数据过短`);
    const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    for (let i = 0; i < 8; i++) {
        if (bytes[i] !== signature[i]) throw new Error(`${label}: 签名非法`);
    }
    let offset = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    let interlaced = false;
    let sawHeader = false;
    let sawIend = false;
    let hasTransparencyChunk = false;
    while (offset + 12 <= bytes.byteLength) {
        const length = readU32BE(bytes, offset);
        const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
        const dataStart = offset + 8;
        if (length > 0x7fffffff || dataStart + length + 4 > bytes.byteLength) {
            throw new Error(`${label}: ${type} 块截断`);
        }
        if (offset === 8) {
            if (type !== "IHDR" || length !== 13) throw new Error(`${label}: 首个块必须为长度 13 的 IHDR`);
            width = readU32BE(bytes, dataStart);
            height = readU32BE(bytes, dataStart + 4);
            bitDepth = bytes[dataStart + 8];
            colorType = bytes[dataStart + 9];
            const compression = bytes[dataStart + 10];
            const filter = bytes[dataStart + 11];
            const interlace = bytes[dataStart + 12];
            if (width < 1 || height < 1 || width > 0x7fffffff || height > 0x7fffffff) {
                throw new Error(`${label}: 非法图像尺寸 ${width}x${height}`);
            }
            const depths = PNG_VALID_DEPTHS[colorType];
            if (!depths || !depths.includes(bitDepth)) {
                throw new Error(`${label}: 颜色类型 ${colorType} 不支持位深 ${bitDepth}`);
            }
            if (compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)) {
                throw new Error(`${label}: 不支持的 PNG 压缩/滤波/隔行方式`);
            }
            interlaced = interlace === 1;
            sawHeader = true;
        } else if (type === "tRNS") {
            hasTransparencyChunk = true;
        } else if (type === "IEND") {
            sawIend = true;
            break;
        }
        offset = dataStart + length + 4;
    }
    if (!sawHeader) throw new Error(`${label}: 缺少 IHDR`);
    if (!sawIend) throw new Error(`${label}: 缺少 IEND（数据可能截断）`);
    return {
        mimeType: "image/png",
        width,
        height,
        pixels: checkedPixels(width, height, label),
        pngBitDepth: bitDepth,
        pngColorType: colorType,
        pngInterlaced: interlaced,
        pngHasAlpha: colorType === 4 || colorType === 6 || hasTransparencyChunk
    };
}

/**
 * 扫描 JPEG 标记流，从首个 SOF 段读取宽高。
 * @param bytes JPEG 文件字节。
 */
function inspectJpeg(bytes: Uint8Array): InspectedBitmapImage {
    const label = "JPEG 文件头解析失败";
    if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
        throw new Error(`${label}: 缺少 SOI 签名`);
    }
    let offset = 2;
    while (offset < bytes.byteLength) {
        if (bytes[offset] !== 0xff) {
            throw new Error(`${label}: 标记流偏移 ${offset} 非法`);
        }
        while (offset < bytes.byteLength && bytes[offset] === 0xff) offset++;
        if (offset >= bytes.byteLength) break;
        const marker = bytes[offset++];
        if (marker === 0xd9 || marker === 0xda) break;
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
        if (offset + 2 > bytes.byteLength) throw new Error(`${label}: 段长度截断`);
        const length = readU16BE(bytes, offset);
        if (length < 2 || offset + length > bytes.byteLength) {
            throw new Error(`${label}: 段长度非法 ${length}`);
        }
        const isSof = marker >= 0xc0 && marker <= 0xcf &&
            marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
        if (isSof) {
            if (length < 7) throw new Error(`${label}: SOF 段过短`);
            const height = readU16BE(bytes, offset + 3);
            const width = readU16BE(bytes, offset + 5);
            return {
                mimeType: "image/jpeg",
                width,
                height,
                pixels: checkedPixels(width, height, label)
            };
        }
        offset += length;
    }
    throw new Error(`${label}: 缺少 SOF 段`);
}

/**
 * 解析 WebP 头中的尺寸与无损编码标记。
 * @param bytes WebP 文件字节。
 */
function inspectWebp(bytes: Uint8Array): InspectedBitmapImage {
    const label = "WebP 文件头解析失败";
    if (bytes.byteLength < 20) throw new Error(`${label}: 数据过短`);
    if (String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== "RIFF" ||
        String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]) !== "WEBP") {
        throw new Error(`${label}: 缺少 RIFF/WEBP 签名`);
    }
    const fourcc = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
    let width = 0;
    let height = 0;
    let lossless = false;
    if (fourcc === "VP8X") {
        if (bytes.byteLength < 30) throw new Error(`${label}: VP8X 头截断`);
        width = readU24LE(bytes, 24) + 1;
        height = readU24LE(bytes, 27) + 1;
    } else if (fourcc === "VP8L") {
        if (bytes.byteLength < 25) throw new Error(`${label}: VP8L 头截断`);
        if (bytes[20] !== 0x2f) throw new Error(`${label}: VP8L 签名非法`);
        const bits = readU32LE(bytes, 21);
        width = (bits & 0x3fff) + 1;
        height = ((bits >>> 14) & 0x3fff) + 1;
        lossless = true;
    } else if (fourcc === "VP8 ") {
        if (bytes.byteLength < 30) throw new Error(`${label}: VP8 头截断`);
        if (!(bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a)) {
            throw new Error(`${label}: VP8 帧起始码非法`);
        }
        width = readU16LE(bytes, 26) & 0x3fff;
        height = readU16LE(bytes, 28) & 0x3fff;
    } else {
        throw new Error(`${label}: 不支持的 WebP 块 ${fourcc}`);
    }
    return {
        mimeType: "image/webp",
        width,
        height,
        pixels: checkedPixels(width, height, label),
        webpLossless: lossless
    };
}

/**
 * 跳过一个 GIF 数据子块链。
 * @param bytes GIF 字节。
 * @param offset 子块链起始偏移。
 */
function skipGifSubBlocks(bytes: Uint8Array, offset: number): number {
    let pos = offset;
    while (pos < bytes.byteLength) {
        const size = bytes[pos++];
        if (size === 0) return pos;
        if (pos + size > bytes.byteLength) throw new Error("GIF 文件头解析失败: 数据子块截断");
        pos += size;
    }
    throw new Error("GIF 文件头解析失败: 数据子块链未终止");
}

/**
 * 解析 GIF 逻辑屏幕尺寸、帧数与末尾透明色标记。
 * @param bytes GIF 文件字节。
 */
function inspectGif(bytes: Uint8Array): InspectedBitmapImage {
    const label = "GIF 文件头解析失败";
    if (bytes.byteLength < 13) throw new Error(`${label}: 数据过短`);
    const signature = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5]);
    if (signature !== "GIF87a" && signature !== "GIF89a") throw new Error(`${label}: 签名非法`);
    const width = readU16LE(bytes, 6);
    const height = readU16LE(bytes, 8);
    const packed = bytes[10];
    let pos = 13;
    if ((packed & 0x80) !== 0) {
        const tableBytes = (1 << ((packed & 0x07) + 1)) * 3;
        if (pos + tableBytes > bytes.byteLength) throw new Error(`${label}: 全局调色板截断`);
        pos += tableBytes;
    }
    let frameCount = 0;
    let hasAlpha = false;
    while (pos < bytes.byteLength) {
        const introducer = bytes[pos++];
        if (introducer === 0x3b) break;
        if (introducer === 0x21) {
            if (pos >= bytes.byteLength) throw new Error(`${label}: 扩展块截断`);
            const labelCode = bytes[pos++];
            if (labelCode === 0xf9) {
                if (pos >= bytes.byteLength) throw new Error(`${label}: 图形控制扩展截断`);
                const size = bytes[pos++];
                if (size < 4 || pos + size > bytes.byteLength) throw new Error(`${label}: 图形控制扩展长度非法`);
                hasAlpha = (bytes[pos] & 0x01) !== 0;
                pos += size;
                pos = skipGifSubBlocks(bytes, pos);
            } else {
                pos = skipGifSubBlocks(bytes, pos);
            }
        } else if (introducer === 0x2c) {
            if (pos + 9 > bytes.byteLength) throw new Error(`${label}: 图像描述符截断`);
            const imagePacked = bytes[pos + 8];
            pos += 9;
            if ((imagePacked & 0x80) !== 0) {
                const tableBytes = (1 << ((imagePacked & 0x07) + 1)) * 3;
                if (pos + tableBytes > bytes.byteLength) throw new Error(`${label}: 局部调色板截断`);
                pos += tableBytes;
            }
            if (pos >= bytes.byteLength) throw new Error(`${label}: 缺少 LZW 最小码宽`);
            pos++;
            pos = skipGifSubBlocks(bytes, pos);
            frameCount++;
        } else {
            throw new Error(`${label}: 未知块引导符 0x${introducer.toString(16)}`);
        }
    }
    if (frameCount === 0) throw new Error(`${label}: 未找到图像帧`);
    return {
        mimeType: "image/gif",
        width,
        height,
        pixels: checkedPixels(width, height, label),
        gifFrameCount: frameCount,
        gifHasAlpha: hasAlpha
    };
}

/**
 * 解析 BMP DIB 头中的尺寸与编码参数。
 * @param bytes BMP 文件字节。
 */
function inspectBmp(bytes: Uint8Array): InspectedBitmapImage {
    const label = "BMP 文件头解析失败";
    if (bytes.byteLength < 54 || bytes[0] !== 0x42 || bytes[1] !== 0x4d) {
        throw new Error(`${label}: 缺少 BM 签名或文件头不完整`);
    }
    const pixelOffset = readU32LE(bytes, 10);
    const dibSize = readU32LE(bytes, 14);
    if (dibSize < 40 || 14 + dibSize > bytes.byteLength) throw new Error(`${label}: DIB 头非法`);
    const width = readU32LE(bytes, 18) | 0;
    const rawHeight = readU32LE(bytes, 22) | 0;
    const planes = readU16LE(bytes, 26);
    const bpp = readU16LE(bytes, 28);
    const compression = readU32LE(bytes, 30);
    if (planes !== 1 || width <= 0 || rawHeight === 0) {
        throw new Error(`${label}: 非法尺寸/平面数 ${width}x${rawHeight}/${planes}`);
    }
    if (![1, 4, 8, 24, 32].includes(bpp)) throw new Error(`${label}: 不支持的位深 ${bpp}`);
    if (compression !== 0 && !(compression === 3 && bpp === 32)) {
        throw new Error(`${label}: 不支持的压缩方式 ${compression}`);
    }
    const height = Math.abs(rawHeight);
    const pixels = checkedPixels(width, height, label);
    const rowStride = Math.floor((bpp * width + 31) / 32) * 4;
    if (pixelOffset + rowStride * height > bytes.byteLength) {
        throw new Error(`${label}: 像素数据截断`);
    }
    return {
        mimeType: "image/bmp",
        width,
        height,
        pixels,
        bmpBitsPerPixel: bpp,
        bmpCompression: compression,
        bmpHasDeclaredAlpha: compression === 3 && dibSize >= 56 && readU32LE(bytes, 66) !== 0
    };
}

/**
 * 在调用 createImageBitmap 之前预检文件头与像素数，供调用方执行像素预算。
 * 返回 `undefined` 表示该图像不走原生路径（SVG/KTX2/未知格式），由调用方回退同步解码。
 * 文件头损坏时抛出错误，同样由调用方回退同步解码以获得原有错误语义。
 * @param bytes 图像文件字节。
 * @param declaredMime 调用方声明的 MIME 类型（可选）。
 * @returns 文件头信息；不支持原生解码时返回 `undefined`。
 */
export function inspectImageForBitmapDecode(
    bytes: Uint8Array,
    declaredMime?: string
): InspectedBitmapImage | undefined {
    const normalized = declaredMime ? declaredMime.toLowerCase().replace(/^image\/jpg$/, "image/jpeg") : undefined;
    if (normalized === "image/svg+xml") return undefined;
    const sniffed = sniffImageMime(bytes);
    let mime = normalized;
    if (sniffed && normalized && sniffed !== normalized) mime = sniffed;
    if (!mime) mime = sniffed;
    switch (mime) {
        case "image/png": return inspectPng(bytes);
        case "image/jpeg": return inspectJpeg(bytes);
        case "image/webp": return inspectWebp(bytes);
        case "image/gif": return inspectGif(bytes);
        case "image/bmp": return inspectBmp(bytes);
        default: return undefined;
    }
}

/**
 * 扫描 RGBA8 像素是否包含非全不透明 alpha。
 * @param data RGBA8 像素视图。
 */
function scanHasAlpha(data: Uint8Array): boolean {
    for (let i = 3; i < data.length; i += 4) {
        if (data[i] !== 255) return true;
    }
    return false;
}

/**
 * 当信号已中止时抛出与加载器一致的错误。
 * @param signal 可选中止信号。
 */
function throwIfAborted(signal: AbortSignal | undefined): void {
    if (!signal?.aborted) return;
    if (signal.reason !== undefined) throw signal.reason;
    const error = new Error("GLTFLoader.load 已中止（AbortSignal）。");
    error.name = "AbortError";
    throw error;
}

/**
 * 使用 createImageBitmap + OffscreenCanvas 将已预检的图像异步解码为 RGBA8。
 * 像素数组复用 ImageData 的 ArrayBuffer 视图（零拷贝）；位图在 finally 中关闭。
 * @param bytes 图像文件字节。
 * @param inspected 已通过 inspectImageForBitmapDecode 得到的文件头信息。
 * @param environment 原生解码环境能力。
 * @param options 可选像素上限与中止信号。
 * @returns 与同步解码结构一致的 RGBA8 图像数据。
 */
export async function decodeImageWithImageBitmap(
    bytes: Uint8Array,
    inspected: InspectedBitmapImage,
    environment: ImageBitmapDecoderEnvironment,
    options: { maxPixels?: number; signal?: AbortSignal } = {}
): Promise<DecodedImage> {
    throwIfAborted(options.signal);
    const maxPixels = options.maxPixels ?? 67_108_864;
    if (inspected.pixels > maxPixels) {
        throw new Error(`像素数 ${inspected.pixels} 超过上限 ${maxPixels}`);
    }
    const blob = new environment.Blob([bytes as unknown as BlobPart], { type: inspected.mimeType });
    let bitmap: ImageBitmap | undefined;
    try {
        bitmap = await environment.createImageBitmap(blob, {
            imageOrientation: "none",
            premultiplyAlpha: "none",
            colorSpaceConversion: "none"
        });
        throwIfAborted(options.signal);
        const width = bitmap.width;
        const height = bitmap.height;
        const pixels = checkedPixels(width, height, `${inspected.mimeType} 原生解码失败`);
        if (pixels > maxPixels) {
            throw new Error(`像素数 ${pixels} 超过上限 ${maxPixels}`);
        }
        if (width !== inspected.width || height !== inspected.height) {
            throw new Error(`${inspected.mimeType} 原生解码尺寸 ${width}x${height} 与文件头 ${inspected.width}x${inspected.height} 不一致`);
        }
        const canvas = new environment.OffscreenCanvas(width, height);
        const context = canvas.getContext("2d", {
            willReadFrequently: true,
            colorSpace: "srgb"
        } as any) as OffscreenCanvasRenderingContext2D | null;
        if (!context) throw new Error("OffscreenCanvas 2D 上下文不可用");
        context.drawImage(bitmap, 0, 0);
        const imageData = context.getImageData(0, 0, width, height);
        const source = imageData.data;
        if (source.length !== pixels * 4) {
            throw new Error(`${inspected.mimeType} 原生解码像素长度 ${source.length} 与 ${width}x${height} 不匹配`);
        }
        // ImageData.data 已是 RGBA8；直接建立 Uint8Array 视图，避免再复制一份完整像素缓冲。
        const data = new Uint8Array(source.buffer as ArrayBuffer, source.byteOffset, source.byteLength);
        let hasAlpha = false;
        if (inspected.mimeType === "image/png") {
            hasAlpha = inspected.pngHasAlpha === true;
        } else if (inspected.mimeType === "image/gif") {
            hasAlpha = inspected.gifHasAlpha === true;
        } else if (inspected.mimeType === "image/jpeg") {
            hasAlpha = false;
        } else if (inspected.mimeType === "image/bmp") {
            // 与同步 BMP 解码器一致：32-bit BI_RGB 的 alpha 字节全部为 0 时按不透明处理。
            if (inspected.bmpBitsPerPixel === 32 && inspected.bmpCompression === 0) {
                let anyNonZeroAlpha = false;
                for (let i = 3; i < data.length; i += 4) {
                    if (data[i] !== 0) { anyNonZeroAlpha = true; break; }
                }
                if (!anyNonZeroAlpha) {
                    for (let i = 3; i < data.length; i += 4) data[i] = 255;
                }
            }
            hasAlpha = scanHasAlpha(data);
            if (inspected.bmpHasDeclaredAlpha) hasAlpha = true;
        } else {
            hasAlpha = scanHasAlpha(data);
        }
        const decoded: DecodedImage = {
            width,
            height,
            channels: 4,
            data,
            mimeType: inspected.mimeType,
            format: "rgba8",
            hasAlpha
        };
        if (inspected.pngBitDepth !== undefined) decoded.pngBitDepth = inspected.pngBitDepth;
        if (inspected.pngColorType !== undefined) decoded.pngColorType = inspected.pngColorType;
        if (inspected.pngInterlaced !== undefined) decoded.pngInterlaced = inspected.pngInterlaced;
        if (inspected.webpLossless !== undefined) decoded.webpLossless = inspected.webpLossless;
        if (inspected.gifFrameCount !== undefined) decoded.gifFrameCount = inspected.gifFrameCount;
        return decoded;
    } finally {
        try {
            bitmap?.close();
        } catch {
            // 位图 close 失败不影响已读取的图像结果。
        }
    }
}
