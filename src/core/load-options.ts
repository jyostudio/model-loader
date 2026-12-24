/**
 * 模型加载器共享选项与资源解析类型。
 */

/** 支持的模型格式标识（规范化小写）。 */
export type ModelFormat =
    | "obj"
    | "fbx"
    | "gltf"
    | "glb"
    | "stl"
    | "step"
    | "iges"
    | "ply"
    | "3mf"
    | "usd"
    | "usda"
    | "usdc"
    | "usdz"
    | "3ds"
    | "dae";

/** 外部资源内容：文本、ArrayBuffer 或任意 ArrayBufferView。 */
export type ModelResourceData = string | ArrayBuffer | ArrayBufferView;

/** 外部资源解析上下文。 */
export interface ModelResourceContext {
    /** 当前模型的基础 URL 或基础路径。 */
    baseUrl?: string;
    /** 当前模型格式。 */
    format?: string;
    /** 期望的读取方式；false 表示调用方准备按文本读取。 */
    binary?: boolean;
}

/** 同步资源解析回调（用于 parse() 解析带外部依赖的文件）。 */
export type ModelResourceResolver = (
    uri: string,
    context: ModelResourceContext
) => ModelResourceData | null | undefined;

/** 异步资源加载回调（用于 load() 或 parse() 的自定义资源加载）。 */
export type ModelResourceLoader = (
    uri: string,
    context: ModelResourceContext
) => ModelResourceData | null | undefined | Promise<ModelResourceData | null | undefined>;

/** 各格式加载器共享的加载/解析选项。 */
export interface ModelLoadOptions {
    /** 显式指定源格式；省略时由扩展名或内容特征推断。 */
    format?: string;
    /** 覆盖输出模型名称。 */
    name?: string;
    /** 当前文档的基础 URL/路径（load() 会自动设置）。 */
    baseUrl?: string;
    /** 内存中的资源映射；键可为原始 URI、解析后的 URL 或去掉前导斜杠的路径。 */
    resources?: Record<string, ModelResourceData>;
    /** 同步资源查找器；parse() 遇到外部资源时优先调用。 */
    resolveResource?: ModelResourceResolver;
    /** 异步资源加载器；未提供或返回 `undefined` 时继续使用后续资源解析渠道。 */
    resourceLoader?: ModelResourceLoader;
    /** 自定义 fetch 实现（例如带鉴权头的请求）。 */
    fetch?: typeof fetch;
    /** 透传给 fetch 的 AbortSignal。 */
    signal?: AbortSignal;
}

/**
 * 规范化格式字符串：去空白、前导点并转小写。
 * @param format 待规范化的格式字符串；可为 `undefined` 或 `null`。
 * @returns 规范化后的格式；未提供格式时返回空字符串。
 */
export function normalizeFormatString(format: string | undefined | null): string {
    if (!format) return "";
    return format.trim().replace(/^\./, "").toLowerCase();
}
