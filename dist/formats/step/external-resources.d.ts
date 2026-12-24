import { type StepDocument, type StepParseLimits } from "./part21.js";
export type StepExternalResourcePolicy = "error" | "null" | "keep";
export interface StepExternalResolverOptions {
    /** 解析相对外部 URI 时使用的基准 URL 或路径。 */
    baseUrl?: string;
    /** 内存资源表：URI 键映射到文本或二进制内容。 */
    resources?: Record<string, string | ArrayBuffer | ArrayBufferView>;
    /** 自定义同步资源解析回调，按 URI 与上下文返回内容；未找到时返回 null 或 undefined。 */
    resolveResource?: (uri: string, context: {
        /** 传递给解析回调的基准 URL。 */
        baseUrl?: string;
        /** 传递给解析回调的格式提示（固定为 "step"）。 */
        format?: string;
        /** 是否向解析回调请求二进制内容。 */
        binary?: boolean;
    }) => string | ArrayBuffer | ArrayBufferView | null | undefined;
    /** 自定义资源加载回调，可直接返回内容或返回其 Promise。 */
    resourceLoader?: (uri: string, context: {
        /** 传递给加载回调的基准 URL。 */
        baseUrl?: string;
        /** 传递给加载回调的格式提示（固定为 "step"）。 */
        format?: string;
        /** 是否向加载回调请求二进制内容。 */
        binary?: boolean;
    }) => string | ArrayBuffer | ArrayBufferView | null | undefined | Promise<string | ArrayBuffer | ArrayBufferView | null | undefined>;
    /** 异步加载外部资源时使用的 fetch 实现。 */
    fetch?: typeof fetch;
    /** 用于取消外部资源异步加载的 AbortSignal。 */
    signal?: AbortSignal;
    /** 外部资源失败策略："error" 抛出错误，"null" 按 null_value `$` 处理，"keep" 尽量保留原符号。 */
    externalResourcePolicy?: StepExternalResourcePolicy;
    /** 外部资源递归引用的最大深度（默认 16）。 */
    externalMaxDepth?: number;
    /** 最多可导入的外部资源数量（默认 64）。 */
    externalMaxResources?: number;
    /** 已导入外部资源文本的累计字节上限（默认 256 MiB）。 */
    externalMaxTotalBytes?: number;
    /** 覆盖默认值的 Part 21 解析限制。 */
    limits?: Partial<StepParseLimits>;
}
/**
 * 同步解析并合并 STEP 文档中的 edition 3 外部资源引用（ANCHOR、REFERENCE、值与常量）。
 * @param doc 根文档。
 * @param sourceText 根交换结构文本。
 * @param limits Part 21 解析限制。
 * @param options 外部资源解析选项。
 */
export declare function resolveStepExternalResourcesSync(doc: StepDocument, sourceText: string, limits: StepParseLimits, options: StepExternalResolverOptions): void;
/**
 * 异步解析并合并 STEP 文档中的 edition 3 外部资源引用（ANCHOR、REFERENCE、值与常量）。
 * @param doc 根文档。
 * @param sourceText 根交换结构文本。
 * @param limits Part 21 解析限制。
 * @param options 外部资源解析选项。
 */
export declare function resolveStepExternalResources(doc: StepDocument, sourceText: string, limits: StepParseLimits, options: StepExternalResolverOptions): Promise<void>;
/**
 * 判断调用方是否显式提供了同步解析器或非空资源表。
 * @param options 外部资源解析选项。
 */
export declare function hasStepSyncExternalResolver(options: StepExternalResolverOptions): boolean;
