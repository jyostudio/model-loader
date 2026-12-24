import type { UsdLayer } from "./types.js";
/**
 * 解析 USDC Crate 二进制并转换为共享图层模型。
 *
 * @param bytes USDC 文件字节。
 * @param identifier 可选的图层标识符（默认 `<usdc>`）。
 */
export declare function parseUsdcBinary(bytes: Uint8Array, identifier?: string): UsdLayer;
