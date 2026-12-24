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
 * 将 BMP 图像同步解码为 RGBA8。
 * @param bytes 完整的 BMP 文件字节
 * @param [options] 解码选项，其中 maxPixels 限制允许的像素总数（默认 67,108,864）
 * @returns 包含尺寸、RGBA8 像素和透明通道状态的解码结果
 */
export declare function decodeBmpRgba(bytes: Uint8Array, options?: {
    /** 允许解码的最大像素总数（默认 67,108,864）。 */
    maxPixels?: number;
}): BmpDecodeResult;
