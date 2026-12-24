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
/**
 * 解码 PNG 或 JPEG 字节为 RGBA8 图像；无法识别或解码失败时返回 null。同一字节对象的结果会缓存在 `WeakMap` 中。
 *
 * @param bytes 图像字节、字符串形式的字节，或 undefined（表示没有图像）。
 */
export declare function decodeImage(bytes: Uint8Array | string | undefined): DecodedImage | null;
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
export declare function sampleImage(image: DecodedImage | null, u: number, v: number, options?: TextureSamplerOptions): [number, number, number, number];
