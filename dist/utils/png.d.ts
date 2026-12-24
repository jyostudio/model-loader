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
/**
 * 解码 PNG 为 RGBA8。
 * @param bytes 完整 PNG 字节
 * @param options 像素数上限、inflate 字节上限与兼容严格度选项
 * @returns 解码结果，包含原始尺寸、颜色类型与 RGBA8 像素。
 */
export declare function decodePngRgba(bytes: Uint8Array, options?: PngDecodeOptions): PngDecodeResult;
