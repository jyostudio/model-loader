/**
 * 纯 TypeScript 同步 GIF 解码器（GIF87a/89a，首帧）。
 * 支持全局/局部调色板、透明色（Graphic Control Extension，图形控制扩展）、隔行帧与 LZW 解压；
 * 动图仅取第一帧（不合成后续帧），输出 RGBA8 画布（逻辑屏幕尺寸）。
 *
 * GIF 首帧解码得到的 RGBA8 图像及帧统计信息。
 */
export interface GifDecodeResult {
    /** 逻辑屏幕的像素宽度。 */
    width: number;
    /** 逻辑屏幕的像素高度。 */
    height: number;
    /** 按行优先排列的 RGBA8 像素数据（长度为 width * height * 4）。 */
    data: Uint8Array;
    /** 首帧是否包含透明色索引。 */
    hasAlpha: boolean;
    /** GIF 文件中检测到的图像帧总数（只解码首帧）。 */
    frameCount: number;
}
/**
 * 将 GIF 图像首帧同步解码到逻辑屏幕大小的 RGBA8 画布。
 * @param bytes 完整的 GIF 文件字节
 * @param [options] 解码选项，其中 maxPixels 限制画布及单帧允许的像素总数（默认 67,108,864）
 * @returns 首帧解码结果、透明通道状态与文件中的总帧数
 */
export declare function decodeGifRgba(bytes: Uint8Array, options?: {
    /** 允许解码的最大像素总数（默认 67,108,864）。 */
    maxPixels?: number;
}): GifDecodeResult;
