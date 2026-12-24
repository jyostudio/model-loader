/**
 * 统一模型入口：按显式格式、扩展名或内容特征分发到各格式加载器。
 */
import type { Model } from "./core/model.js";
import type { ModelFormat, ModelLoadOptions } from "./core/load-options.js";
import { detectModelFormat } from "./utils/format-detect.js";
import type { StepParseLimits } from "./formats/step/index.js";
/** 支持统一加载的格式族（USD 各编码均由 usd 分发）。 */
export type LoadableModelFormat = ModelFormat;
/** 统一入口选项：在共享选项基础上允许透传各格式的常用扩展选项。 */
export interface ModelLoaderOptions extends ModelLoadOptions {
    /** GLTFLoader 场景索引或名称。 */
    scene?: number | string;
    /** STLLoader 二进制属性颜色解释约定。 */
    stlColorConvention?: "auto" | "viscam" | "materialise" | "none";
    /** USDLoader 采样时间码（省略时使用默认值或首个样本）。 */
    time?: number;
    /** STEPLoader 解析/几何安全上限覆盖（透传给 STEPLoader）。 */
    limits?: Partial<StepParseLimits>;
}
/** 所有受支持的格式族列表。 */
export declare const SUPPORTED_MODEL_FORMATS: readonly LoadableModelFormat[];
/** 所有受支持的扩展名（不含点）。 */
export declare const SUPPORTED_MODEL_EXTENSIONS: readonly string[];
/** 统一模型加载器（支持自动识别格式、外部资源与所有内置格式）。 */
export declare class ModelLoader {
    /** 当前实例支持的格式族。 */
    readonly supportedFormats: readonly LoadableModelFormat[];
    /** 当前实例支持的扩展名。 */
    readonly supportedExtensions: readonly string[];
    /**
     * 静态格式识别（等价于 `detectModelFormat`）。
     * @param content 待识别的文本或二进制模型内容。
     * @param options 格式识别选项，可指定显式格式或用于推断的文件名。
     * @returns 识别出的格式族；无法确定时返回 `undefined`。
     */
    static detectFormat(content: string | ArrayBuffer | ArrayBufferView, options?: {
        /** 显式指定的模型格式，省略时依据内容特征识别。 */
        format?: string;
        /** 用于按扩展名辅助识别的文件名或 URL。 */
        filename?: string;
    }): LoadableModelFormat | undefined;
    /**
     * 同步解析内存中的模型内容。
     * @param content 文本或二进制模型内容。
     * @param options 统一加载选项，可指定格式、模型名称、基础地址及内嵌资源。
     * @returns 解析得到的模型；OBJ 的外部材质库会同步补全。
     * @throws 在操作已中止、无法识别格式或格式不受支持时抛出错误。
     */
    parse(content: string | ArrayBuffer | ArrayBufferView, options?: ModelLoaderOptions): Model;
    /**
     * 异步加载 URL 或本地资源映射，并解析外部依赖。
     * @param url 模型主资源的 URL 或资源键。
     * @param options 统一加载选项，可指定格式、模型名称、基础地址、资源加载器与中止信号。
     * @returns 异步解析完成的模型。
     * @throws 在操作已中止、无法识别格式或格式不受支持时抛出错误。
     */
    load(url: string, options?: ModelLoaderOptions): Promise<Model>;
}
/**
 * 便捷函数：同步解析内存中的模型内容。
 * @param content 文本或二进制模型内容。
 * @param options 统一加载选项，透传给新建的 `ModelLoader`。
 * @returns 解析得到的模型。
 */
export declare function parseModel(content: string | ArrayBuffer | ArrayBufferView, options?: ModelLoaderOptions): Model;
/**
 * 便捷函数：异步加载模型 URL 或资源映射。
 * @param url 模型主资源的 URL 或资源键。
 * @param options 统一加载选项，透传给新建的 `ModelLoader`。
 * @returns 解析完成的模型的 Promise。
 */
export declare function loadModel(url: string, options?: ModelLoaderOptions): Promise<Model>;
export { detectModelFormat };
