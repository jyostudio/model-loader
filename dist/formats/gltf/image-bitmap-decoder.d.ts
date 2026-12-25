/**
 * 浏览器/Worker 原生图像异步快路径：
 * createImageBitmap(Blob) → OffscreenCanvas(2D) → getImageData → RGBA8。
 *
 * 仅在运行环境同时提供 createImageBitmap、OffscreenCanvas 与 Blob 时启用；
 * Node、缺少 OffscreenCanvas 的 Worker 或旧浏览器由调用方保持同步 JS 解码回退。
 */
import { type DecodedImage } from "./image-decoder.js";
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
export declare function getImageBitmapDecoderEnvironment(): ImageBitmapDecoderEnvironment | undefined;
/**
 * 在调用 createImageBitmap 之前预检文件头与像素数，供调用方执行像素预算。
 * 返回 `undefined` 表示该图像不走原生路径（SVG/KTX2/未知格式），由调用方回退同步解码。
 * 文件头损坏时抛出错误，同样由调用方回退同步解码以获得原有错误语义。
 * @param bytes 图像文件字节。
 * @param declaredMime 调用方声明的 MIME 类型（可选）。
 * @returns 文件头信息；不支持原生解码时返回 `undefined`。
 */
export declare function inspectImageForBitmapDecode(bytes: Uint8Array, declaredMime?: string): InspectedBitmapImage | undefined;
/**
 * 使用 createImageBitmap + OffscreenCanvas 将已预检的图像异步解码为 RGBA8。
 * 像素数组复用 ImageData 的 ArrayBuffer 视图（零拷贝）；位图在 finally 中关闭。
 * @param bytes 图像文件字节。
 * @param inspected 已通过 inspectImageForBitmapDecode 得到的文件头信息。
 * @param environment 原生解码环境能力。
 * @param options 可选像素上限与中止信号。
 * @returns 与同步解码结构一致的 RGBA8 图像数据。
 */
export declare function decodeImageWithImageBitmap(bytes: Uint8Array, inspected: InspectedBitmapImage, environment: ImageBitmapDecoderEnvironment, options?: {
    maxPixels?: number;
    signal?: AbortSignal;
}): Promise<DecodedImage>;
