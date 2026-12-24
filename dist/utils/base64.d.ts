/**
 * 解码宽松 Base64：支持空白、URL-safe 字母表与缺失填充。
 * @param input 待解码文本。
 * @returns 解码后的字节。
 */
export declare function decodeBase64ToBytes(input: string): Uint8Array;
/**
 * 严格解码标准 Base64：先忽略空白，再校验标准字母表、填充和尾部长度。
 * @param text 待解码文本。
 * @param label 错误信息前缀（例如 `ThreeMFLoader: salt`）。
 * @returns 解码后的字节。
 */
export declare function decodeBase64Strict(text: string, label: string): Uint8Array;
/**
 * 编码标准 Base64（含 `=` 填充）。
 * @param bytes 待编码字节。
 * @returns 标准 Base64 文本。
 */
export declare function encodeBase64(bytes: Uint8Array): string;
