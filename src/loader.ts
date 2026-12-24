/**
 * 统一模型入口：按显式格式、扩展名或内容特征分发到各格式加载器。
 */
import type { Model } from "./core/model.js";
import type { ModelFormat, ModelLoadOptions, ModelResourceData } from "./core/load-options.js";
import { detectModelFormat, formatFromFilename, normalizeModelFormat } from "./utils/format-detect.js";
import { basenameFromPath, lookupResource, lookupResourceSync, requireResource, resolveResourceUrl, resourceToText } from "./utils/resource.js";
import { toUint8Array } from "./utils/binary.js";
import { OBJLoader } from "./formats/obj/obj-loader.js";
import { MTLLoader } from "./formats/obj/mtl-loader.js";
import { FBXLoader } from "./formats/fbx/fbx-loader.js";
import { GLTFLoader } from "./formats/gltf/index.js";
import { STLLoader } from "./formats/stl/index.js";
import { PLYLoader } from "./formats/ply/index.js";
import { ThreeMFLoader } from "./formats/three-mf/index.js";
import { ThreeDSLoader } from "./formats/three-ds/index.js";
import { DAELoader } from "./formats/dae/index.js";
import { STEPLoader } from "./formats/step/index.js";
import { IGESLoader } from "./formats/iges/index.js";
import { USDLoader } from "./formats/usd/index.js";
import { VertexCacheUtils } from "./core/vertex-cache.js";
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
export const SUPPORTED_MODEL_FORMATS: readonly LoadableModelFormat[] = Object.freeze([
    "obj", "fbx", "gltf", "glb", "stl", "ply", "3mf", "dae", "3ds", "step", "iges", "usd"
]);

/** 所有受支持的扩展名（不含点）。 */
export const SUPPORTED_MODEL_EXTENSIONS: readonly string[] = Object.freeze([
    "obj", "fbx", "gltf", "glb", "stl", "ply", "3mf", "dae", "3ds",
    "step", "stp", "iges", "igs", "usd", "usda", "usdc", "usdz"
]);

/**
 * 从 URL 文件名推断格式（用于 load 在下载前决定分发器）。
 * @param url 模型资源的 URL 或资源键。
 * @param options 加载选项；显式指定的 `format` 优先于文件名扩展名。
 * @returns 规范化后的格式族；无法推断时返回 `undefined`。
 */
function formatForUrl(url: string, options: ModelLoadOptions): LoadableModelFormat | undefined {
    if (options.format) return normalizeModelFormat(options.format);
    return formatFromFilename(url);
}

/**
 * 检查中止信号；已中止时抛出信号携带的原因或 `AbortError`。
 * @param options 包含可选 `signal` 的加载选项。
 */
function assertNotAborted(options: ModelLoadOptions): void {
    const signal = options.signal;
    if (!signal?.aborted) return;
    if (signal.reason !== undefined) throw signal.reason;
    const error = new Error("操作已中止。");
    error.name = "AbortError";
    throw error;
}

/**
 * 加载 OBJ 主文件，并解析其引用的所有 MTL 材质库。
 * @param url OBJ 主文件的 URL 或资源键。
 * @param options 加载选项，包含基础地址、资源映射与中止信号。
 * @returns 已合并材质信息的 OBJ 模型。
 */
async function loadObj(url: string, options: ModelLoadOptions): Promise<Model> {
    const opts: ModelLoadOptions = { ...options, format: "obj" };
    const data = await requireResource(url, opts, opts.baseUrl, false);
    const mainUrl = resolveResourceUrl(opts.baseUrl, url);
    const model = new OBJLoader().parse(resourceToText(data));
    model.name = options.name ?? basenameFromPath(url) ?? "OBJModel";
    model.format = "obj";
    const mtlLoader = new MTLLoader();
    const loaded = new Set<string>();
    for (const lib of model.materialLibraries) {
        if (loaded.has(lib)) continue;
        loaded.add(lib);
        const libData = await requireResource(lib, opts, mainUrl, false);
        const materials = mtlLoader.parse(resourceToText(libData));
        model.materials = { ...model.materials, ...materials };
    }
    return model;
}

/**
 * 使用同步资源查找器为已解析的 OBJ 模型补全 MTL 材质库。
 * @param model 待补全材质的 OBJ 模型。
 * @param options 提供 `resources` 或 `resolveResource` 的加载选项。
 * @param baseUrl 可选的 OBJ 主文件基础地址，用于解析相对材质库路径。
 */
function attachObjMaterialsSync(model: Model, options: ModelLoadOptions, baseUrl?: string): void {
    if (model.materialLibraries.length === 0) return;
    const mtlLoader = new MTLLoader();
    const loaded = new Set<string>();
    for (const lib of model.materialLibraries) {
        if (loaded.has(lib)) continue;
        loaded.add(lib);
        const data = lookupResourceSync(lib, options, baseUrl, false);
        if (data === undefined) {
            throw new Error(`无法同步解析 OBJ 材质库 "${lib}"（base="${baseUrl ?? ""}"）。请在 options.resources / options.resolveResource 中提供，或使用 load()。`);
        }
        const materials = mtlLoader.parse(resourceToText(data));
        model.materials = { ...model.materials, ...materials };
    }
}

/**
 * 加载 FBX 主文件，并尝试加载网格引用的外部顶点缓存（`.pc2`/`.mc`）。
 * @param url FBX 主文件的 URL 或资源键。
 * @param options 加载选项，包含基础地址、资源映射与中止信号。
 * @returns 已解析的 FBX 模型；可访问的顶点缓存会应用到对应网格。
 */
async function loadFbx(url: string, options: ModelLoadOptions): Promise<Model> {
    const opts: ModelLoadOptions = { ...options, format: "fbx" };
    const data = await requireResource(url, opts, opts.baseUrl, true);
    const mainUrl = resolveResourceUrl(opts.baseUrl, url);
    const model = new FBXLoader().parse(data);
    model.name = options.name ?? basenameFromPath(url) ?? "FBXModel";
    model.format = "fbx";
    for (const mesh of model.meshes) {
        if (!mesh.cacheDeformers || mesh.cacheDeformers.length === 0) continue;
        for (const cache of mesh.cacheDeformers) {
            const fileName = cache.absoluteFileName || cache.fileName;
            if (!fileName || !/\.(pc2|mc)$/i.test(fileName)) continue;
            if (options.signal?.aborted) throw options.signal.reason ?? new DOMException("操作已中止。", "AbortError");
            try {
                const cacheData = await lookupResource(fileName, opts, mainUrl, true);
                if (cacheData === undefined) continue;
                const parsed = VertexCacheUtils.parse(toUint8Array(typeof cacheData === "string" ? new TextEncoder().encode(cacheData) : cacheData));
                if (!parsed) continue;
                mesh.vertexCacheFrames = parsed.samples;
                mesh.vertexCacheStartFrame = parsed.startFrame;
                mesh.vertexCacheSampleRate = parsed.sampleRate;
                VertexCacheUtils.applyToMesh(mesh, parsed, 0);
                break;
            } catch (error) {
                if (error instanceof Error && error.name === "AbortError") throw error;
                // 与 FBXLoader.load 保持一致：外部顶点缓存不可访问时保留元数据。
            }
        }
    }
    return model;
}

/** 统一模型加载器（支持自动识别格式、外部资源与所有内置格式）。 */
export class ModelLoader {
    /** 当前实例支持的格式族。 */
    public readonly supportedFormats: readonly LoadableModelFormat[] = SUPPORTED_MODEL_FORMATS;
    /** 当前实例支持的扩展名。 */
    public readonly supportedExtensions: readonly string[] = SUPPORTED_MODEL_EXTENSIONS;

    /**
     * 静态格式识别（等价于 `detectModelFormat`）。
     * @param content 待识别的文本或二进制模型内容。
     * @param options 格式识别选项，可指定显式格式或用于推断的文件名。
     * @returns 识别出的格式族；无法确定时返回 `undefined`。
     */
    public static detectFormat(
        content: string | ArrayBuffer | ArrayBufferView,
        options: {
            /** 显式指定的模型格式，省略时依据内容特征识别。 */
            format?: string;
            /** 用于按扩展名辅助识别的文件名或 URL。 */
            filename?: string
        } = {}
    ): LoadableModelFormat | undefined {
        return detectModelFormat(content, options) as LoadableModelFormat | undefined;
    }

    /**
     * 同步解析内存中的模型内容。
     * @param content 文本或二进制模型内容。
     * @param options 统一加载选项，可指定格式、模型名称、基础地址及内嵌资源。
     * @returns 解析得到的模型；OBJ 的外部材质库会同步补全。
     * @throws 在操作已中止、无法识别格式或格式不受支持时抛出错误。
     */
    public parse(content: string | ArrayBuffer | ArrayBufferView, options: ModelLoaderOptions = {}): Model {
        assertNotAborted(options);
        const format = normalizeModelFormat(options.format)
            ?? detectModelFormat(content, { filename: options.name, format: options.format });
        if (!format) {
            throw new Error("ModelLoader.parse: 无法识别模型格式；请通过 options.format 指定，或提供可识别的文件名扩展名。");
        }
        const opts: ModelLoaderOptions = { ...options, format };
        let model: Model;
        switch (format) {
            case "obj": {
                model = new OBJLoader().parse(resourceToText(content));
                attachObjMaterialsSync(model, opts, options.baseUrl);
                model.format = "obj";
                if (!model.name) model.name = options.name ?? "OBJModel";
                break;
            }
            case "fbx":
                model = new FBXLoader().parse(content);
                model.format = "fbx";
                if (!model.name || model.name === "FBXModel") model.name = options.name ?? "FBXModel";
                break;
            case "gltf":
            case "glb":
                model = new GLTFLoader().parse(content, opts);
                break;
            case "stl":
                model = new STLLoader().parse(content, opts);
                break;
            case "ply":
                model = new PLYLoader().parse(content, opts);
                break;
            case "3mf":
                model = new ThreeMFLoader().parse(content, opts);
                break;
            case "3ds":
                model = new ThreeDSLoader().parse(content, opts);
                break;
            case "dae":
                model = new DAELoader().parse(content, opts);
                break;
            case "step":
                model = new STEPLoader().parse(content, opts);
                break;
            case "iges":
                model = new IGESLoader().parse(content, opts);
                break;
            case "usd":
                model = new USDLoader().parse(content, opts);
                break;
            default:
                throw new Error(`ModelLoader.parse: 暂不支持格式 "${format}"。`);
        }
        if (options.name) model.name = options.name;
        return model;
    }

    /**
     * 异步加载 URL 或本地资源映射，并解析外部依赖。
     * @param url 模型主资源的 URL 或资源键。
     * @param options 统一加载选项，可指定格式、模型名称、基础地址、资源加载器与中止信号。
     * @returns 异步解析完成的模型。
     * @throws 在操作已中止、无法识别格式或格式不受支持时抛出错误。
     */
    public async load(url: string, options: ModelLoaderOptions = {}): Promise<Model> {
        assertNotAborted(options);
        let format = formatForUrl(url, options);
        let fetchedMain: ModelResourceData | undefined;
        if (!format) {
            const data = await requireResource(url, options, options.baseUrl, true);
            fetchedMain = data;
            format = detectModelFormat(fetchedMain, { filename: url, format: options.format });
        }
        if (!format) {
            throw new Error("ModelLoader.load: 无法识别模型格式；请通过 options.format 指定，或提供可识别的扩展名。");
        }
        const opts: ModelLoaderOptions = { ...options, format };
        if (fetchedMain !== undefined) {
            // 无扩展名 URL 已取回主文件；为后续 loader.load 提供一次性预取内容，避免重复下载。
            const mainUrl = resolveResourceUrl(options.baseUrl, url);
            const originalLoader = options.resourceLoader;
            let consumed = false;
            /**
             * 优先返回本次加载已经预取的主文件，其他资源则交由调用方的加载器处理。
             * @param uri 模型请求的资源 URI。
             * @param context 当前资源的解析上下文。
             * @returns 预取的主文件内容，或委托给原始加载器的结果。
             */
            opts.resourceLoader = async (uri, context) => {
                const resolvedUri = resolveResourceUrl(options.baseUrl, uri);
                if (!consumed && (uri === url || uri === mainUrl || resolvedUri === mainUrl)) {
                    consumed = true;
                    return fetchedMain;
                }
                return originalLoader ? originalLoader(uri, context) : undefined;
            };
        }
        let model: Model;
        switch (format) {
            case "obj":
                model = await loadObj(url, opts);
                break;
            case "fbx":
                model = await loadFbx(url, opts);
                break;
            case "gltf":
            case "glb":
                model = await new GLTFLoader().load(url, opts);
                break;
            case "stl":
                model = await new STLLoader().load(url, opts);
                break;
            case "ply":
                model = await new PLYLoader().load(url, opts);
                break;
            case "3mf":
                model = await new ThreeMFLoader().load(url, opts);
                break;
            case "3ds":
                model = await new ThreeDSLoader().load(url, opts);
                break;
            case "dae":
                model = await new DAELoader().load(url, opts);
                break;
            case "step":
                model = await new STEPLoader().load(url, opts);
                break;
            case "iges":
                model = await new IGESLoader().load(url, opts);
                break;
            case "usd":
                model = await new USDLoader().load(url, opts);
                break;
            default:
                throw new Error(`ModelLoader.load: 暂不支持格式 "${format}"。`);
        }
        if (options.name) model.name = options.name;
        return model;
    }
}

/**
 * 便捷函数：同步解析内存中的模型内容。
 * @param content 文本或二进制模型内容。
 * @param options 统一加载选项，透传给新建的 `ModelLoader`。
 * @returns 解析得到的模型。
 */
export function parseModel(content: string | ArrayBuffer | ArrayBufferView, options: ModelLoaderOptions = {}): Model {
    return new ModelLoader().parse(content, options);
}

/**
 * 便捷函数：异步加载模型 URL 或资源映射。
 * @param url 模型主资源的 URL 或资源键。
 * @param options 统一加载选项，透传给新建的 `ModelLoader`。
 * @returns 解析完成的模型的 Promise。
 */
export function loadModel(url: string, options: ModelLoaderOptions = {}): Promise<Model> {
    return new ModelLoader().load(url, options);
}

export { detectModelFormat };
