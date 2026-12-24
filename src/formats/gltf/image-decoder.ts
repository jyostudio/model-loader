/**
 * glTF 图像像素解码调度：PNG / JPEG / WebP / KTX2(Basis) / BMP / GIF(首帧) → RGBA8。
 * SVG 为矢量图，不做栅格化（保留原始字节，返回 undefined）。
 */
import { decodePngRgba } from "./png-decoder.js";
import { decodeBmpRgba } from "./bmp-decoder.js";
import { decodeGifRgba } from "./gif-decoder.js";
import { decodeWebpRgba } from "./webp-decoder.js";
import { decodeKtx2Rgba, type Ktx2Metadata } from "./ktx2-decoder.js";
import { decodeJpegRgba } from "./vendor/jpeg.js";

/** 解码并归一化为 RGBA8 的图像数据。 */
export interface DecodedImage {
    /** 图像像素宽度。 */
    width: number;
    /** 图像像素高度。 */
    height: number;
    /** 统一输出的每像素通道数，固定为 4。 */
    channels: 4;
    /** RGBA8 像素（长度 = width * height * 4）。 */
    data: Uint8Array;
    /** 实际解码格式对应的 MIME 类型。 */
    mimeType: string;
    /** 解码后像素格式，固定 rgba8。 */
    format: "rgba8";
    /** 解码后的像素是否包含非全不透明的 alpha 值。 */
    hasAlpha: boolean;
    /** 仅 KTX2：容器/转码元数据。 */
    ktx2?: Ktx2Metadata;
    /** 仅 KTX2：转码来源（ETC1S/UASTC）。 */
    transcodedFrom?: "ETC1S" | "UASTC";
    /** 仅 GIF：文件内帧数（解码仅取首帧）。 */
    gifFrameCount?: number;
    /** 仅 PNG：文件头记录的原始位深。 */
    pngBitDepth?: number;
    /** 仅 PNG：文件头记录的原始颜色类型代码。 */
    pngColorType?: number;
    /** 仅 PNG：图像是否以 Adam7 隔行方式存储。 */
    pngInterlaced?: boolean;
    /** 仅 WebP：是否无损（VP8L）。 */
    webpLossless?: boolean;
}

/** 图像解码选项。 */
export interface ImageDecodeOptions {
    /** 允许的最大像素数（默认 67,108,864）。 */
    maxPixels?: number;
}

/**
 * 依据文件头魔数识别图像格式。
 * @param bytes 待识别的原始图像字节
 * @returns 识别出的 MIME 类型；无法识别时返回 undefined
 */
export function sniffImageMime(bytes: Uint8Array): string | undefined {
    if (bytes.byteLength >= 8 &&
        bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
        bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
        return "image/png";
    }
    if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
    if (bytes.byteLength >= 12 &&
        bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
        bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
    if (bytes.byteLength >= 12 &&
        bytes[0] === 0xab && bytes[1] === 0x4b && bytes[2] === 0x54 && bytes[3] === 0x58 &&
        bytes[4] === 0x20 && bytes[5] === 0x32 && bytes[6] === 0x30 && bytes[7] === 0xbb &&
        bytes[8] === 0x0d && bytes[9] === 0x0a && bytes[10] === 0x1a && bytes[11] === 0x0a) return "image/ktx2";
    if (bytes.byteLength >= 6) {
        const sig = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5]);
        if (sig === "GIF87a" || sig === "GIF89a") return "image/gif";
    }
    if (bytes.byteLength >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return "image/bmp";
    return undefined;
}

/**
 * 将 MIME 类型转换为小写并统一常见别名。
 * @param mime 可选的原始 MIME 类型字符串
 * @returns 归一化后的 MIME 类型；未提供时返回 undefined
 */
function normalizeMime(mime: string | undefined): string | undefined {
    if (!mime) return undefined;
    const lower = mime.toLowerCase();
    return lower === "image/jpg" ? "image/jpeg" : lower;
}

/**
 * 将图像字节解码为 RGBA8。未知/不可栅格化的 MIME（例如 SVG）返回 undefined；
 * 解码失败或数据损坏抛出带原因的 Error（由调用方按严格解码策略决定继续记录或向上抛错）。
 * @param bytes 完整的图像文件字节
 * @param [declaredMime] 调用方声明的 MIME 类型；与实际魔数不一致时以文件内容为准
 * @param [options] 解码选项，其中 maxPixels 限制允许的像素总数（默认 67,108,864）
 * @returns 统一的 RGBA8 图像数据；SVG 等不可栅格化格式返回 undefined
 */
export function decodeImageToRgba(
    bytes: Uint8Array,
    declaredMime?: string,
    options: ImageDecodeOptions = {}
): DecodedImage | undefined {
    const maxPixels = options.maxPixels ?? 67_108_864;
    const normalized = normalizeMime(declaredMime);
    if (normalized === "image/svg+xml") return undefined;
    const sniffed = sniffImageMime(bytes);
    let mime = normalized;
    if (sniffed && normalized && sniffed !== normalized) {
        // 声明的 MIME 与实际文件头魔数不一致时，以实际内容为准（glTF 导出器声明错误 MIME 的情况很常见）。
        mime = sniffed;
    }
    if (!mime) mime = sniffed;
    if (!mime) throw new Error(`无法识别的图像格式（声明 mimeType=${declaredMime ?? "无"}）`);
    switch (mime) {
        case "image/png": {
            const result = decodePngRgba(bytes, { maxPixels });
            return {
                width: result.width,
                height: result.height,
                channels: 4,
                data: result.data,
                mimeType: "image/png",
                format: "rgba8",
                hasAlpha: result.hasAlpha,
                pngBitDepth: result.bitDepth,
                pngColorType: result.colorType,
                pngInterlaced: result.interlaced
            };
        }
        case "image/jpeg": {
            const maxResolutionInMP = Math.max(1, Math.ceil(maxPixels / 1_000_000));
            const maxMemoryUsageInMB = Math.max(64, Math.min(2048, Math.ceil((maxPixels * 4 * 2) / (1024 * 1024))));
            const result = decodeJpegRgba(bytes, { maxResolutionInMP, maxMemoryUsageInMB });
            let hasAlpha = false;
            for (let i = 3; i < result.data.length; i += 4) {
                if (result.data[i] !== 255) { hasAlpha = true; break; }
            }
            return {
                width: result.width,
                height: result.height,
                channels: 4,
                data: result.data,
                mimeType: "image/jpeg",
                format: "rgba8",
                hasAlpha
            };
        }
        case "image/webp": {
            const result = decodeWebpRgba(bytes, { maxPixels });
            return {
                width: result.width,
                height: result.height,
                channels: 4,
                data: result.data,
                mimeType: "image/webp",
                format: "rgba8",
                hasAlpha: result.hasAlpha,
                webpLossless: result.lossless
            };
        }
        case "image/ktx2": {
            const result = decodeKtx2Rgba(bytes, { maxPixels });
            return {
                width: result.width,
                height: result.height,
                channels: 4,
                data: result.data,
                mimeType: "image/ktx2",
                format: "rgba8",
                hasAlpha: result.hasAlpha,
                ktx2: result.metadata,
                ...(result.transcodedFrom ? { transcodedFrom: result.transcodedFrom } : {})
            };
        }
        case "image/bmp": {
            const result = decodeBmpRgba(bytes, { maxPixels });
            return {
                width: result.width,
                height: result.height,
                channels: 4,
                data: result.data,
                mimeType: "image/bmp",
                format: "rgba8",
                hasAlpha: result.hasAlpha
            };
        }
        case "image/gif": {
            const result = decodeGifRgba(bytes, { maxPixels });
            return {
                width: result.width,
                height: result.height,
                channels: 4,
                data: result.data,
                mimeType: "image/gif",
                format: "rgba8",
                hasAlpha: result.hasAlpha,
                gifFrameCount: result.frameCount
            };
        }
        default:
            throw new Error(`不支持的图像格式 "${mime}"（支持 PNG/JPEG/WebP/KTX2/BMP/GIF）`);
    }
}
