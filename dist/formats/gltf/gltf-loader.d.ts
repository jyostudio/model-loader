import { type Model } from "../../core/index.js";
import type { GLTFLoadOptions } from "./types.js";
/**
 * glTF 2.0 / GLB 2.0 模型加载器。
 *
 * - `parse(content, options)` 同步解析；外部 buffer/image 通过 `options.resources` /
 *   `options.resolveResource` / `options.baseUrl` 同步解析，缺失时抛出带资源 URI 的错误。
 * - `load(url, options)` 异步读取主文件并预取外部 buffer/image；支持 `options.fetch`、
 *   `options.resourceLoader`、`options.resources` 与 `options.signal`，并自动将主文件 URL
 *   作为外部资源的 baseUrl。
 */
export declare class GLTFLoader {
    /**
     * 同步解析 .gltf JSON 文本或 .gltf/.glb 的二进制内容。
     * 通过内容 magic（"glTF"）区分 GLB 与 JSON，并设置 model.format。
     * @param content glTF JSON 文本或 glTF/GLB 主文件的二进制内容。
     * @param options 可选的资源解析、场景选择、解码及预算配置。
     */
    parse(content: string | ArrayBuffer | ArrayBufferView, options?: GLTFLoadOptions): Model;
    /**
     * 异步加载并解析 .gltf / .glb。
     * @param url 主文件地址，可为相对/绝对 URL 或受支持的 data URI。
     * @param options 可选的资源解析、预取、解码与预算配置。
     * @returns 解析完成的模型 Promise。
     */
    load(url: string, options?: GLTFLoadOptions): Promise<Model>;
}
/** GLB 专用别名（与 GLTFLoader 完全等价，可自动识别 .gltf/.glb）。 */
export { GLTFLoader as GLBLoader };
export default GLTFLoader;
