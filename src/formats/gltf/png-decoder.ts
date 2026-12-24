/**
 * 兼容层：PNG 解码器统一放在 `src/utils/png.ts`，供 glTF / 3MF / USD 共用。
 */
export {
    decodePngRgba,
    type PngDecodeOptions,
    type PngDecodeResult
} from "../../utils/png.js";
