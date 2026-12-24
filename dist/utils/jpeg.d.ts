/**
 * 共享 JPEG 解码器（vendored 自 jpeg-js 0.4.4 lib/decoder.js，纯 JavaScript/TypeScript，无运行时依赖）。
 * glTF、3MF 与 USD 图像路径共用这一份实现。
 *
 * 原始来源: https://github.com/eugeneware/jpeg-js (v0.4.4)
 * 解码核心: Copyright 2011 notmasteryet, Apache License 2.0
 * jpeg-js 包装: Copyright (c) 2014, Eugene Ware, BSD-3-Clause
 * 完整许可文本见 `src/formats/gltf/vendor/LICENSE-jpeg-js.txt` 与
 * `src/formats/gltf/vendor/LICENSE-notmasteryet-apache2.txt`。
 *
 * 本地修改: 移除 Node Buffer 与浏览器 XHR/全局导出，统一返回 Uint8Array RGBA；
 * 提供带资源上限的 `decodeJpegRgba` 入口。
 */
/** 已解码的 JPEG 图像：尺寸与按 RGBA 顺序排列的像素字节。 */
export interface DecodedJpegRgba {
    /** 解码后图像的宽度（像素）。 */
    width: number;
    /** 解码后图像的高度（像素）。 */
    height: number;
    /** 按 RGBA 顺序排列的像素字节，长度为 width * height * 4。 */
    data: Uint8Array;
}
/**
 * 使用带资源上限的共享解码器将 JPEG 字节解码为 RGBA 数据。
 * @param jpegData JPEG 字节数据。
 * @param [options] 可选的资源上限：`maxResolutionInMP`（默认 64）与 `maxMemoryUsageInMB`（默认 256）。
 * @returns {DecodedJpegRgba} 解码后的尺寸与 RGBA 像素数据。
 */
export declare function decodeJpegRgba(jpegData: Uint8Array, options?: {
    maxResolutionInMP?: number;
    maxMemoryUsageInMB?: number;
}): DecodedJpegRgba;
