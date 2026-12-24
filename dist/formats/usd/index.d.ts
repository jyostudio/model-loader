import type { Model } from "../../core/model.js";
import { type USDLoadOptions } from "./scene-builder.js";
export type { USDLoadOptions } from "./scene-builder.js";
/** 用于 `.usda`（文本）、`.usdc`（Crate 二进制）、`.usd`（自动检测内容）和 `.usdz`（ZIP 包）的 USD 加载器。 */
export declare class USDLoader {
    /**
     * 从内存同步解析 USD 图层或 USDZ 包。外部图层引用通过 `options.resources`、`options.resolveResource` 和 `options.baseUrl` 同步解析。
     *
     * @param content USDA 文本、二进制图层或 USDZ 归档数据。
     * @param options 可选的加载选项。
     */
    parse(content: string | ArrayBuffer | ArrayBufferView, options?: USDLoadOptions): Model;
    /**
     * 解析内存中的 USDZ 归档：校验 mimetype、选择并解析根图层、构建模型，最后关闭归档。
     *
     * @param bytes USDZ 归档字节。
     * @param opts 加载选项。
     * @param identifier 归档标识符（用于错误消息）。
     */
    private parseUsdzBytes;
    /**
     * 异步获取并解析 USD/USDA/USDC/USDZ 文件。支持 `options.fetch`、`options.resourceLoader`、`options.resources`、`options.signal`、`options.name` 以及相对路径的外部图层。
     *
     * @param url 主文件 URL 或资源路径。
     * @param options 可选的加载选项。
     */
    load(url: string, options?: USDLoadOptions): Promise<Model>;
    /**
     * 异步加载内存中的 USDZ 归档：校验并解析根图层、预取依赖与纹理，然后构建模型并关闭归档。
     *
     * @param bytes USDZ 归档字节。
     * @param opts 加载选项。
     * @param identifier 归档标识符（用于错误消息）。
     */
    private loadUsdzBytes;
}
export { USDLoader as default };
