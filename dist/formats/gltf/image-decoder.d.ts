import { type Ktx2Metadata } from "./ktx2-decoder.js";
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
export declare function sniffImageMime(bytes: Uint8Array): string | undefined;
/**
 * 将图像字节解码为 RGBA8。未知/不可栅格化的 MIME（例如 SVG）返回 undefined；
 * 解码失败或数据损坏抛出带原因的 Error（由调用方按严格解码策略决定继续记录或向上抛错）。
 * @param bytes 完整的图像文件字节
 * @param [declaredMime] 调用方声明的 MIME 类型；与实际魔数不一致时以文件内容为准
 * @param [options] 解码选项，其中 maxPixels 限制允许的像素总数（默认 67,108,864）
 * @returns 统一的 RGBA8 图像数据；SVG 等不可栅格化格式返回 undefined
 */
export declare function decodeImageToRgba(bytes: Uint8Array, declaredMime?: string, options?: ImageDecodeOptions): DecodedImage | undefined;
