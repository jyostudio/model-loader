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
/**
 * 把 PNG 字节解码为 RGBA8 图像。
 * @param bytes PNG 字节。
 * @param [options] 解码限制（最大像素数与输出字节数）。
 * @returns 解码后的 RGBA 图像。
 */
export declare function decodePng(bytes: Uint8Array, options?: ImageDecodeOptions): DecodedImage;
/**
 * 解码 PNG 或 JPEG 字节为 RGBA8。contentType 缺省时按魔数探测。
 * @param bytes PNG 或 JPEG 字节。
 * @param [contentType] 声明的 MIME 类型；缺省时按文件魔数探测。
 * @param [options] 图像解码限制。
 */
export declare function decodeImageData(bytes: Uint8Array, contentType?: string, options?: ImageDecodeOptions): DecodedImage;
/**
 * 把 RGBA8 图像编码为 PNG 字节（filter=0 + zlib stored 块，输出为完全合法的 PNG）。
 * @param image RGBA8 图像（宽、高与像素数据）。
 */
export declare function encodePngRgba(image: {
    /** 图像宽度（像素）。 */
    width: number;
    /** 图像高度（像素）。 */
    height: number;
    /** RGBA8 像素字节，长度必须为 width × height × 4。 */
    data: Uint8Array;
}): Uint8Array;
/**
 * 按 3MF 纹理平铺/过滤规则采样图像。返回 sRGB 0..1 的 RGBA（alpha 为线性 0..1）。
 * @param image 已解码的 RGBA 图像。
 * @param u U 纹理坐标。
 * @param v V 纹理坐标。
 * @param [options] 平铺与过滤选项。
 */
export declare function sampleDecodedImage(image: DecodedImage, u: number, v: number, options?: ImageSampleOptions): RgbaSample;
