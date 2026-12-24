export { decodeBase64ToBytes } from "./base64.js";
import type { ModelLoadOptions, ModelResourceData } from "../core/load-options.js";
/**
 * 判断字符串是否为 data URI。
 * @param uri 待检查字符串。
 * @returns 是否以 data: 开头（不区分大小写）。
 */
export declare function isDataUri(uri: string): boolean;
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
export declare function decodeDataUri(uri: string): DecodedDataUri;
/**
 * 将资源数据转为字节数组（字符串按 UTF-8 编码）。
 * @param data 字符串或二进制资源数据。
 * @returns 字节数组。
 */
export declare function resourceToBytes(data: ModelResourceData): Uint8Array;
/**
 * 将资源数据转为文本（二进制自动按 BOM 解码）。
 * @param data 字符串或二进制资源数据。
 * @returns 文本内容。
 */
export declare function resourceToText(data: ModelResourceData): string;
/**
 * 解析相对资源 URI。支持绝对 URL、根相对路径、相对路径与本地文件路径。
 * @param base 基准 URL 或路径，可省略。
 * @param relative 相对资源引用。
 * @returns 解析后的 URL 或路径。
 */
export declare function resolveResourceUrl(base: string | undefined, relative: string): string;
/**
 * 同步解析资源：内存表 → data URI → options.resolveResource。
 * @param uri 原始资源引用。
 * @param options 模型加载选项。
 * @param baseUrl 可选基准 URL。
 * @param binary 是否按二进制方式请求（传给自定义解析器）。
 * @returns 找到的资源；未找到时返回 undefined。
 */
export declare function lookupResourceSync(uri: string, options: ModelLoadOptions, baseUrl?: string, binary?: boolean): ModelResourceData | undefined;
/**
 * 同步解析资源；未找到时抛出带 URI 的错误。
 * @param uri 原始资源引用。
 * @param options 模型加载选项。
 * @param baseUrl 可选基准 URL。
 * @param binary 是否按二进制方式请求（传给自定义解析器）。
 * @returns 找到的资源。
 */
export declare function requireResourceSync(uri: string, options: ModelLoadOptions, baseUrl?: string, binary?: boolean): ModelResourceData;
/**
 * 异步解析资源：内存表 → data URI → options.resolveResource → options.resourceLoader → fetch。
 * 未找到时返回 undefined。
 * @param uri 原始资源引用。
 * @param options 模型加载选项。
 * @param baseUrl 可选基准 URL。
 * @param binary 是否按二进制方式请求（影响 fetch 的读取方式并传给自定义解析器）。
 * @returns 找到的资源；未找到时返回 undefined。
 */
export declare function lookupResource(uri: string, options: ModelLoadOptions, baseUrl?: string, binary?: boolean): Promise<ModelResourceData | undefined>;
/**
 * 异步解析资源；未找到时抛出带 URI 的错误。
 * @param uri 原始资源引用。
 * @param options 模型加载选项。
 * @param baseUrl 可选基准 URL。
 * @param binary 是否按二进制方式请求（影响 fetch 的读取方式并传给自定义解析器）。
 * @returns 找到的资源。
 */
export declare function requireResource(uri: string, options: ModelLoadOptions, baseUrl?: string, binary?: boolean): Promise<ModelResourceData>;
/**
 * 从文件名或 URL 提取基础名称。
 * @param path 文件名或 URL。
 * @returns 去掉目录、查询串与片段后的基础名。
 */
export declare function basenameFromPath(path: string): string;
