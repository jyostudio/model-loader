/**
 * 外部资源解析工具：相对路径、data URI、内存资源表、自定义解析器与 fetch。
 */
import { decodeText, encodeText, toUint8Array } from "./binary.js";
import { decodeBase64ToBytes } from "./base64.js";
export { decodeBase64ToBytes } from "./base64.js";
import type {
    ModelLoadOptions,
    ModelResourceContext,
    ModelResourceData
} from "../core/load-options.js";

/**
 * 判断字符串是否为 data URI。
 * @param uri 待检查字符串。
 * @returns 是否以 data: 开头（不区分大小写）。
 */
export function isDataUri(uri: string): boolean {
    return /^data:/i.test(uri);
}

/**
 * 解码百分号转义序列，并将非 ASCII 字符按 UTF-8 写入结果。
 * @param text 原始 URI 文本片段。
 * @returns 解码后的字节数组。
 */
function decodePercentEncodedBytes(text: string): Uint8Array {
    let out = new Uint8Array(Math.max(16, text.length));
    let length = 0;
    const ensure =
        /**
         * 确保输出缓冲至少还能再写入 extra 个字节。
         * @param extra 还需要追加的字节数。
         */
        (extra: number): void => {
            if (length + extra <= out.length) return;
            let next = out.length * 2;
            while (next < length + extra) next *= 2;
            const grown = new Uint8Array(next);
            grown.set(out.subarray(0, length));
            out = grown;
        };
    for (let i = 0; i < text.length; i++) {
        const ch = text.charCodeAt(i);
        if (ch === 37 && i + 2 < text.length) { // '%'
            const hi = percentHexValue(text.charCodeAt(i + 1));
            const lo = percentHexValue(text.charCodeAt(i + 2));
            if (hi >= 0 && lo >= 0) {
                ensure(1);
                out[length++] = (hi << 4) | lo;
                i += 2;
                continue;
            }
        }
        if (ch < 0x80) {
            ensure(1);
            out[length++] = ch;
        } else {
            const cp = text.codePointAt(i)!;
            if (cp > 0xffff) i++;
            const encoded = encodeText(String.fromCodePoint(cp));
            ensure(encoded.length);
            out.set(encoded, length);
            length += encoded.length;
        }
    }
    return out.subarray(0, length);
}

/**
 * 将十六进制字符码转换为 0–15；非法字符返回 -1。
 * @param code 字符码。
 * @returns 对应数值；非法字符返回 -1。
 */
function percentHexValue(code: number): number {
    if (code >= 48 && code <= 57) return code - 48;
    if (code >= 65 && code <= 70) return code - 55;
    if (code >= 97 && code <= 102) return code - 87;
    return -1;
}

/** data URI 的解析结果。 */
export interface DecodedDataUri {
    /** 媒体类型（data: 后的 MIME 类型，缺省为 text/plain）。 */
    mediaType: string;
    /** 数据部分是否采用 Base64 编码。 */
    base64: boolean;
    /** 解码后的原始字节。 */
    data: Uint8Array;
}

/**
 * 解析并解码 data URI。
 * @param uri data URI 文本。
 * @returns 媒体类型、编码标志与解码后的字节。
 */
export function decodeDataUri(uri: string): DecodedDataUri {
    if (!isDataUri(uri)) throw new Error("不是 data URI。");
    const comma = uri.indexOf(",");
    if (comma < 0) throw new Error("data URI 缺少逗号分隔的数据部分。");
    const header = uri.slice(5, comma);
    const payload = uri.slice(comma + 1);
    const parts = header.split(";");
    const mediaType = parts[0] || "text/plain";
    const base64 = parts.some(part => part.toLowerCase() === "base64");
    const data = base64 ? decodeBase64ToBytes(payload) : decodePercentEncodedBytes(payload);
    return { mediaType, base64, data };
}

/**
 * 将资源数据转为字节数组（字符串按 UTF-8 编码）。
 * @param data 字符串或二进制资源数据。
 * @returns 字节数组。
 */
export function resourceToBytes(data: ModelResourceData): Uint8Array {
    if (typeof data === "string") return encodeText(data);
    return toUint8Array(data);
}

/**
 * 将资源数据转为文本（二进制自动按 BOM 解码）。
 * @param data 字符串或二进制资源数据。
 * @returns 文本内容。
 */
export function resourceToText(data: ModelResourceData): string {
    if (typeof data === "string") return data;
    return decodeText(toUint8Array(data));
}

/**
 * 解析相对资源 URI。支持绝对 URL、根相对路径、相对路径与本地文件路径。
 * @param base 基准 URL 或路径，可省略。
 * @param relative 相对资源引用。
 * @returns 解析后的 URL 或路径。
 */
export function resolveResourceUrl(base: string | undefined, relative: string): string {
    if (!relative) return base ?? "";
    if (isDataUri(relative) || /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\/\/)/.test(relative)) return relative;
    if (!base) return relative;
    const baseNormalized = base.replace(/\\/g, "/");
    const relNormalized = relative.replace(/\\/g, "/");
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(baseNormalized)) {
        try { return new URL(relNormalized, baseNormalized).toString(); } catch { /* 走路径回退 */ }
    }
    if (relNormalized.startsWith("/")) return relNormalized;
    const isFileBase = baseNormalized.startsWith("/");
    const slash = baseNormalized.lastIndexOf("/");
    const dir = slash >= 0 ? baseNormalized.slice(0, slash + 1) : "";
    const combined = dir + relNormalized;
    const parts: string[] = [];
    const leadingSlash = isFileBase || combined.startsWith("/");
    for (const segment of combined.split("/")) {
        if (!segment || segment === ".") continue;
        if (segment === "..") { if (parts.length > 0) parts.pop(); continue; }
        parts.push(segment);
    }
    return (leadingSlash ? "/" : "") + parts.join("/");
}

/**
 * 生成同一资源引用的多种路径写法（统一斜杠、去查询串、去前导 ./ 与 /、URI 解码）。
 * @param uri 原始资源引用。
 * @returns 去重后的候选路径列表。
 */
function resourcePathVariants(uri: string): string[] {
    const variants: string[] = [uri];
    const slash = uri.replace(/\\/g, "/");
    if (slash !== uri) variants.push(slash);
    const noQuery = slash.replace(/[?#].*$/, "");
    if (noQuery !== slash) variants.push(noQuery);
    const withoutDot = noQuery.replace(/^\.\//, "");
    variants.push(withoutDot);
    const withoutSlash = withoutDot.replace(/^\/+/, "");
    if (withoutSlash !== withoutDot) variants.push(withoutSlash);
    try {
        const decoded = decodeURIComponent(noQuery);
        if (decoded !== noQuery) variants.push(decoded, decoded.replace(/^\.\//, ""), decoded.replace(/^\/+/, ""));
    } catch { /* 忽略非法转义 */ }
    return [...new Set(variants)];
}

/**
 * 在 options.resources 中按原 URI 及多种规范化写法查找内存资源。
 * @param uri 原始资源引用。
 * @param resolvedUri 解析后的资源引用。
 * @param options 模型加载选项。
 * @returns 找到的资源数据；未找到返回 undefined。
 */
function lookupInMemory(uri: string, resolvedUri: string, options: ModelLoadOptions): ModelResourceData | undefined {
    const resources = options.resources;
    if (!resources) return undefined;
    for (const candidate of [...resourcePathVariants(uri), ...resourcePathVariants(resolvedUri)]) {
        if (Object.prototype.hasOwnProperty.call(resources, candidate)) return resources[candidate];
    }
    return undefined;
}

/**
 * 构造传给自定义解析器的资源上下文。
 * @param options 模型加载选项。
 * @param baseUrl 当前基准 URL。
 * @param binary 是否以二进制方式请求。
 * @returns 资源上下文对象。
 */
function buildContext(options: ModelLoadOptions, baseUrl: string | undefined, binary: boolean | undefined): ModelResourceContext {
    return { baseUrl, format: options.format, binary };
}

/**
 * 若中止信号已触发，则抛出其原因或标准的 AbortError。
 * @param options 模型加载选项。
 */
function throwIfAborted(options: ModelLoadOptions): void {
    const signal = options.signal;
    if (!signal?.aborted) return;
    if (signal.reason !== undefined) throw signal.reason;
    const error = new Error("操作已中止。");
    error.name = "AbortError";
    throw error;
}

/**
 * 同步解析资源：内存表 → data URI → options.resolveResource。
 * @param uri 原始资源引用。
 * @param options 模型加载选项。
 * @param baseUrl 可选基准 URL。
 * @param binary 是否按二进制方式请求（传给自定义解析器）。
 * @returns 找到的资源；未找到时返回 undefined。
 */
export function lookupResourceSync(
    uri: string,
    options: ModelLoadOptions,
    baseUrl?: string,
    binary?: boolean
): ModelResourceData | undefined {
    throwIfAborted(options);
    const context = buildContext(options, baseUrl, binary);
    const resolvedUri = resolveResourceUrl(baseUrl, uri);
    const memory = lookupInMemory(uri, resolvedUri, options);
    if (memory !== undefined) return memory;
    if (isDataUri(uri)) return decodeDataUri(uri).data;
    if (options.resolveResource) {
        const result = options.resolveResource(uri, context);
        if (result !== undefined && result !== null) return result;
        if (resolvedUri !== uri) {
            const second = options.resolveResource(resolvedUri, context);
            if (second !== undefined && second !== null) return second;
        }
    }
    return undefined;
}

/**
 * 同步解析资源；未找到时抛出带 URI 的错误。
 * @param uri 原始资源引用。
 * @param options 模型加载选项。
 * @param baseUrl 可选基准 URL。
 * @param binary 是否按二进制方式请求（传给自定义解析器）。
 * @returns 找到的资源。
 */
export function requireResourceSync(
    uri: string,
    options: ModelLoadOptions,
    baseUrl?: string,
    binary?: boolean
): ModelResourceData {
    const result = lookupResourceSync(uri, options, baseUrl, binary);
    if (result === undefined) {
        throw new Error(`无法同步解析外部资源 "${uri}"（base="${baseUrl ?? ""}"）。请在 options.resources / options.resolveResource 中提供，或使用 load()。`);
    }
    return result;
}

/**
 * 异步解析资源：内存表 → data URI → options.resolveResource → options.resourceLoader → fetch。
 * 未找到时返回 undefined。
 * @param uri 原始资源引用。
 * @param options 模型加载选项。
 * @param baseUrl 可选基准 URL。
 * @param binary 是否按二进制方式请求（影响 fetch 的读取方式并传给自定义解析器）。
 * @returns 找到的资源；未找到时返回 undefined。
 */
export async function lookupResource(
    uri: string,
    options: ModelLoadOptions,
    baseUrl?: string,
    binary?: boolean
): Promise<ModelResourceData | undefined> {
    throwIfAborted(options);
    const context = buildContext(options, baseUrl, binary);
    const resolvedUri = resolveResourceUrl(baseUrl, uri);
    const memory = lookupInMemory(uri, resolvedUri, options);
    if (memory !== undefined) return memory;
    if (isDataUri(uri)) return decodeDataUri(uri).data;
    if (options.resolveResource) {
        const result = options.resolveResource(uri, context);
        throwIfAborted(options);
        if (result !== undefined && result !== null) return result;
        if (resolvedUri !== uri) {
            const second = options.resolveResource(resolvedUri, context);
            throwIfAborted(options);
            if (second !== undefined && second !== null) return second;
        }
    }
    if (options.resourceLoader) {
        const result = await options.resourceLoader(uri, context);
        throwIfAborted(options);
        if (result !== undefined && result !== null) return result;
        if (resolvedUri !== uri) {
            const second = await options.resourceLoader(resolvedUri, context);
            throwIfAborted(options);
            if (second !== undefined && second !== null) return second;
        }
    }
    const fetchFn = options.fetch ?? (typeof fetch === "function" ? fetch : undefined);
    if (fetchFn) {
        try {
            const response = await fetchFn(resolvedUri, options.signal ? { signal: options.signal } : undefined);
            throwIfAborted(options);
            if (response.ok) {
                const body = binary === false ? await response.text() : await response.arrayBuffer();
                throwIfAborted(options);
                return body;
            }
            if (response.status !== 404) {
                throw new Error(`加载外部资源失败: ${resolvedUri} (${response.status} ${response.statusText})`);
            }
        } catch (error) {
            if (error instanceof Error && error.message.startsWith("加载外部资源失败")) throw error;
            // 保留 AbortError 与底层网络错误，避免调用方无法区分取消与资源缺失。
            throw error;
        }
    }
    return undefined;
}

/**
 * 异步解析资源；未找到时抛出带 URI 的错误。
 * @param uri 原始资源引用。
 * @param options 模型加载选项。
 * @param baseUrl 可选基准 URL。
 * @param binary 是否按二进制方式请求（影响 fetch 的读取方式并传给自定义解析器）。
 * @returns 找到的资源。
 */
export async function requireResource(
    uri: string,
    options: ModelLoadOptions,
    baseUrl?: string,
    binary?: boolean
): Promise<ModelResourceData> {
    const result = await lookupResource(uri, options, baseUrl, binary);
    if (result === undefined) {
        throw new Error(`无法加载外部资源 "${uri}"（base="${baseUrl ?? ""}"）。请检查路径或提供 options.resources / options.resourceLoader。`);
    }
    return result;
}

/**
 * 从文件名或 URL 提取基础名称。
 * @param path 文件名或 URL。
 * @returns 去掉目录、查询串与片段后的基础名。
 */
export function basenameFromPath(path: string): string {
    const clean = path.split(/[?#]/)[0].replace(/\\/g, "/");
    const slash = clean.lastIndexOf("/");
    return slash >= 0 ? clean.slice(slash + 1) : clean;
}
