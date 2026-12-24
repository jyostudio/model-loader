/** WebP 解码得到的 RGBA8 图像。 */
export interface WebpDecodeResult {
    /** 图像像素宽度。 */
    width: number;
    /** 图像像素高度。 */
    height: number;
    /** 按行优先排列的 RGBA8 像素数据（长度为 width * height * 4）。 */
    data: Uint8Array;
    /** 解码后的像素是否包含非全不透明的 alpha 值。 */
    hasAlpha: boolean;
    /** 输入是否采用无损 VP8L 编码。 */
    lossless: boolean;
}
/**
 * 将 WebP 解码为 RGBA8。
 * @param bytes 完整 WebP 字节
 * @param [options] 解码选项，其中 maxPixels 限制允许的最大像素数（默认 67,108,864）
 * @returns 尺寸、RGBA8 像素、透明通道状态和无损编码标记
 */
export declare function decodeWebpRgba(bytes: Uint8Array, options?: {
    /** 允许解码的最大像素总数（默认 67,108,864）。 */
    maxPixels?: number;
}): WebpDecodeResult;
