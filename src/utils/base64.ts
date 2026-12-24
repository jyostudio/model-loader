/**
 * 解码 Base64（支持 data URI 常见空白、URL-safe 字符与缺失填充）。
 */
const BASE64_LOOKUP = (() => {
    const table = new Int16Array(256).fill(-1);
    const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    for (let i = 0; i < chars.length; i++) table[chars.charCodeAt(i)] = i;
    table["-".charCodeAt(0)] = 62;
    table["_".charCodeAt(0)] = 63;
    return table;
})();

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/**
 * 解码宽松 Base64：支持空白、URL-safe 字母表与缺失填充。
 * @param input 待解码文本。
 * @returns 解码后的字节。
 */
export function decodeBase64ToBytes(input: string): Uint8Array {
    const clean = /\s/.test(input) ? input.replace(/\s+/g, "") : input;
    let end = clean.length;
    let padding = 0;
    while (end > 0 && clean.charCodeAt(end - 1) === 61) { end--; padding++; }
    if (padding > 2) throw new Error("Base64 数据填充非法（最多 2 个 '='）。");
    const dataChars = end;
    if (padding > 0) {
        if (clean.length % 4 !== 0) throw new Error("Base64 填充后的总长度必须为 4 的倍数。");
        const expectedPadding = (4 - (dataChars % 4)) % 4;
        if (expectedPadding === 0 || expectedPadding !== padding) throw new Error("Base64 填充数量与数据长度不匹配。");
    } else if (dataChars % 4 === 1) {
        throw new Error("Base64 数据长度非法（余 1 个字符）。");
    }
    const out = new Uint8Array(Math.floor((dataChars * 3) / 4));
    let outPos = 0;
    let buffer = 0;
    let bits = 0;
    for (let i = 0; i < dataChars; i++) {
        const code = clean.charCodeAt(i);
        const value = code < 256 ? BASE64_LOOKUP[code] : -1;
        if (value < 0) throw new Error(`Base64 数据包含非法字符（位置 ${i}）。`);
        buffer = (buffer << 6) | value;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            out[outPos++] = (buffer >> bits) & 0xff;
        }
    }
    return outPos === out.length ? out : out.subarray(0, outPos);
}

/**
 * 严格解码标准 Base64：先忽略空白，再校验标准字母表、填充和尾部长度。
 * @param text 待解码文本。
 * @param label 错误信息前缀（例如 `ThreeMFLoader: salt`）。
 * @returns 解码后的字节。
 */
export function decodeBase64Strict(text: string, label: string): Uint8Array {
    const cleaned = text.replace(/\s+/g, "");
    if (cleaned.length === 0) return new Uint8Array(0);
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned) || cleaned.length % 4 === 1) {
        throw new Error(`${label}: 非法 base64 数据。`);
    }
    const padding = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
    const out = new Uint8Array((cleaned.length / 4) * 3 - padding);
    let outIndex = 0;
    for (let i = 0; i < cleaned.length; i += 4) {
        const c0 = BASE64_ALPHABET.indexOf(cleaned[i]);
        const c1 = BASE64_ALPHABET.indexOf(cleaned[i + 1]);
        const c2 = cleaned[i + 2] === "=" ? 0 : BASE64_ALPHABET.indexOf(cleaned[i + 2]);
        const c3 = cleaned[i + 3] === "=" ? 0 : BASE64_ALPHABET.indexOf(cleaned[i + 3]);
        if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) throw new Error(`${label}: 非法 base64 字符。`);
        const triplet = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
        if (outIndex < out.length) out[outIndex++] = (triplet >> 16) & 0xff;
        if (outIndex < out.length) out[outIndex++] = (triplet >> 8) & 0xff;
        if (outIndex < out.length) out[outIndex++] = triplet & 0xff;
    }
    return out;
}

/**
 * 编码标准 Base64（含 `=` 填充）。
 * @param bytes 待编码字节。
 * @returns 标准 Base64 文本。
 */
export function encodeBase64(bytes: Uint8Array): string {
    let out = "";
    for (let i = 0; i < bytes.length; i += 3) {
        const b0 = bytes[i];
        const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
        const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
        const triplet = (b0 << 16) | (b1 << 8) | b2;
        out += BASE64_ALPHABET[(triplet >> 18) & 63];
        out += BASE64_ALPHABET[(triplet >> 12) & 63];
        out += i + 1 < bytes.length ? BASE64_ALPHABET[(triplet >> 6) & 63] : "=";
        out += i + 2 < bytes.length ? BASE64_ALPHABET[triplet & 63] : "=";
    }
    return out;
}
