/**
 * USDLoader —— USDA 文本、USDC Crate 0.4.x–0.16.x 二进制与 USDZ 包加载器。
 *
 * 运行时解析全部使用纯 TypeScript，不依赖 usdcat/usdzip。
 * `model.format` 始终为 `"usd"`；`model.metadata.encoding` 记录
 * `"usda" | "usdc" | "usdz"`。
 */
import { toUint8Array, decodeText } from "../../utils/binary.js";
import {
    basenameFromPath,
    decodeDataUri,
    isDataUri,
    lookupResourceSync,
    requireResource,
    resolveResourceUrl,
    resourceToBytes
} from "../../utils/resource.js";
import { ZipReader, normalizeZipPath } from "../../utils/zip.js";
import type { Model } from "../../core/model.js";
import type { ModelResourceData } from "../../core/load-options.js";
import type { UsdLayer } from "./types.js";
import { parseUsdaText } from "./usda-parser.js";
import { parseUsdcBinary } from "./usdc-reader.js";
import {
    buildUsdModel,
    type ResolvedTexture,
    type UsdBuildEnvironment,
    type USDLoadOptions
} from "./scene-builder.js";

export type { USDLoadOptions } from "./scene-builder.js";

/**
 * 按字符码逐字节比较，判断字节数组是否以给定的 ASCII 文本开头。
 *
 * @param bytes 待检查的字节数组。
 * @param text 期望的前缀文本。
 */
function startsWithBytes(bytes: Uint8Array, text: string): boolean {
    if (bytes.length < text.length) return false;
    for (let i = 0; i < text.length; i++) if (bytes[i] !== text.charCodeAt(i)) return false;
    return true;
}

/**
 * 根据 ZIP 魔数（本地文件头、中央目录结束标记或跨卷结束标记）判断字节流是否为 ZIP 归档。
 *
 * @param bytes 待检查的字节数组。
 */
function isZipMagic(bytes: Uint8Array): boolean {
    return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b &&
        ((bytes[2] === 0x03 && bytes[3] === 0x04) ||
            (bytes[2] === 0x05 && bytes[3] === 0x06) ||
            (bytes[2] === 0x07 && bytes[3] === 0x08));
}

/**
 * 判断路径是否以 `.usd`、`.usda` 或 `.usdc` 结尾（不区分大小写）。
 *
 * @param path 待判断的文件路径。
 */
function isUsdzLayerPath(path: string): boolean {
    return /\.(?:usd|usda|usdc)$/i.test(path);
}

/**
 * 返回规范化 ZIP 路径的目录部分；路径没有目录时返回空字符串。
 *
 * @param path ZIP 内的文件路径。
 */
function dirnameZipPath(path: string): string {
    const normalized = normalizeZipPath(path);
    const slash = normalized.lastIndexOf("/");
    return slash >= 0 ? normalized.slice(0, slash) : "";
}

/**
 * 判断路径是否为带协议的 URI，或以 `//` 开头的网络路径。
 *
 * @param path 待判断的资源路径。
 */
function isExternalUri(path: string): boolean {
    return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(path) || path.startsWith("//");
}

/**
 * 创建名称为 `AbortError` 的中止错误。
 */
function makeAbortError(): Error {
    const error = new Error("USDLoader: 操作已中止。");
    error.name = "AbortError";
    return error;
}

/**
 * 判断错误对象的 `name` 是否为 `AbortError`。
 *
 * @param error 要检查的错误值。
 */
function isAbortError(error: unknown): boolean {
    return !!error && typeof error === "object" &&
        (error as { 
            /**
             * 错误名称（可能为 `AbortError`）。
             */
            name?: unknown }).name === "AbortError";
}

/**
 * 返回中止信号记录的中止原因；未设置 `reason` 时生成一个 AbortError。
 *
 * @param signal 中止信号。
 */
function abortReasonOf(signal: AbortSignal): unknown {
    return signal.reason !== undefined ? signal.reason : makeAbortError();
}

/**
 * 若中止信号已触发，则抛出其中止原因。
 *
 * @param signal 可选的中止信号。
 */
function throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) throw abortReasonOf(signal);
}

/**
 * 若信号已中止或错误本身是 `AbortError`，则原样重新抛出，避免把取消包装成加载器错误。
 *
 * @param error 捕获到的错误。
 * @param signal 可选的中止信号。
 */
function rethrowIfAbort(error: unknown, signal?: AbortSignal): void {
    if (signal?.aborted) {
        throw abortReasonOf(signal);
    }
    if (isAbortError(error)) throw error;
}

/**
 * 根据魔数或文本头部检测图层编码是 `usdc` 还是 `usda`；遇到嵌套 ZIP 或无法识别的数据时抛出错误。
 *
 * @param bytes 图层字节数据。
 * @param identifier 用于错误提示的图层标识符。
 */
function detectLayerEncoding(bytes: Uint8Array, identifier: string): "usda" | "usdc" {
    if (startsWithBytes(bytes, "PXR-USDC")) return "usdc";
    if (startsWithBytes(bytes, "PK\x03\x04")) {
        throw new Error(`USDLoader: ${identifier} 是嵌套 ZIP/USDZ；只支持单个顶层 USDZ 包。`);
    }
    const text = decodeText(bytes);
    const trimmed = text.replace(/^\ufeff/, "").trimStart();
    if (trimmed.startsWith("#usda") || trimmed.startsWith("#sdf")) return "usda";
    throw new Error(
        `USDLoader: 无法识别 ${identifier} 的 layer 编码（既不是 PXR-USDC，也不是 #usda/#sdf 文本）。`
    );
}

/**
 * 把字符串或二进制资源数据解析为 UsdLayer，自动选择 USDA 文本解析器或 USDC Crate 读取器。
 *
 * @param data 图层资源数据。
 * @param identifier 图层标识符（用于报错和诊断）。
 */
function parseLayerData(data: ModelResourceData, identifier: string): UsdLayer {
    if (typeof data === "string") {
        return parseUsdaText(data, identifier);
    }
    const bytes = toUint8Array(data);
    const encoding = detectLayerEncoding(bytes, identifier);
    if (encoding === "usdc") return parseUsdcBinary(bytes, identifier);
    return parseUsdaText(decodeText(bytes), identifier);
}

/**
 * 按 USDZ 约定选择根图层：优先使用归档中的首个 USD 图层（前提是它不像以下划线开头的私有/边车文件），否则依次回退到根目录下划线外的图层、任意下划线外的图层，最后回退到首个图层。
 *
 * @param zip 已打开的 USDZ 归档。
 * @param identifier 用于错误提示的归档标识符。
 */
function selectUsdzRoot(zip: ZipReader, identifier: string): string {
    const files = zip.list().filter(entry => !entry.isDirectory);
    if (files.length === 0) throw new Error(`USDLoader: USDZ 包 ${identifier} 为空。`);
    const layerFiles = files.filter(entry => isUsdzLayerPath(entry.name));
    if (layerFiles.length === 0) {
        throw new Error(`USDLoader: USDZ 包 ${identifier} 中没有 .usd/.usda/.usdc 主 layer。`);
    }
    // USDZ 约定：如果归档中的第一个文件是 USD 图层，且
    // 不是私有/边车图层（文件名以下划线开头），就把它作为根图层。
    const firstNormalized = normalizeZipPath(files[0].name);
    if (isUsdzLayerPath(firstNormalized) && !basenameFromPath(firstNormalized).startsWith("_")) {
        return firstNormalized;
    }
    const nonUnderscoreRoot = layerFiles.find(entry => {
        const normalized = normalizeZipPath(entry.name);
        return !normalized.includes("/") && !basenameFromPath(normalized).startsWith("_");
    });
    if (nonUnderscoreRoot) return normalizeZipPath(nonUnderscoreRoot.name);
    const nonUnderscore = layerFiles.find(entry => !basenameFromPath(entry.name).startsWith("_"));
    if (nonUnderscore) return normalizeZipPath(nonUnderscore.name);
    return normalizeZipPath(layerFiles[0].name);
}

/**
 * 校验 USDZ 归档的 `mimetype` 条目（若存在）必须为 `model/vnd.usdz+zip`。
 *
 * @param zip 已打开的 USDZ 归档。
 * @param identifier 用于错误提示的归档标识符。
 */
function validateUsdzMimetype(zip: ZipReader, identifier: string): void {
    const entry = zip.lookup("mimetype");
    if (!entry) return;
    const text = zip.readText("mimetype").trim();
    if (text !== "model/vnd.usdz+zip") {
        throw new Error(
            `USDLoader: USDZ 包 ${identifier} 的 mimetype 非法，期望 "model/vnd.usdz+zip"，实际 "${text}"。`
        );
    }
}

interface LayerRecord {
    /**
     * 图层缓存的唯一键（带 `ext:` 或 `zip:` 前缀）。
     */
    key: string;
    /**
     * 解析后的图层数据。
     */
    layer: UsdLayer;
    /**
     * 用于解析外部引用和纹理的基础 URL/路径。
     */
    base: string;
    /**
     * 打包在 USDZ 内时的归档内图层路径。
     */
    packagePath?: string;
    /**
     * 该图层是否来自 USDZ 归档内部。
     */
    packaged: boolean;
}

class UsdLoadSession {
    /**
     * 本次加载使用的选项。
     */
    public readonly options: USDLoadOptions;
    /**
     * 已加载图层记录表（按图层键索引）。
     */
    public readonly layers = new Map<string, LayerRecord>();
    /**
     * 收集到的非致命限制与警告信息。
     */
    public readonly limitations: string[] = [];
    /**
     * 纹理解析缓存（键为图层加资产路径，或解析后的 URL）。
     */
    public readonly textureCache = new Map<string, ResolvedTexture>();
    /**
     * 根图层记录的键。
     */
    public rootKey = "";
    /**
     * 当前打开的 USDZ 归档读取器。
     */
    private zip?: ZipReader;
    /**
     * 当前 USDZ 归档的标识符（用于错误消息）。
     */
    private zipIdentifier = "";

    /**
     * 创建加载会话。
     *
     * @param options 加载选项。
     */
    constructor(options: USDLoadOptions) {
        this.options = options;
    }

    /**
     * 为会话设置当前打开的 USDZ 归档。
     *
     * @param zip 已打开的 ZIP 读取器。
     * @param identifier 归档标识符。
     */
    public setZip(zip: ZipReader, identifier: string): void {
        this.zip = zip;
        this.zipIdentifier = identifier;
    }

    /**
     * 关闭当前打开的 USDZ 归档并释放其资源。
     */
    public close(): void {
        if (this.zip) {
            this.zip.close();
            this.zip = undefined;
        }
    }

    /**
     * 按 key 注册图层记录；若已有同 key 的记录则返回现有记录。
     *
     * @param record 要添加的图层记录。
     */
    private addRecord(record: LayerRecord): LayerRecord {
        const existing = this.layers.get(record.key);
        if (existing) return existing;
        this.layers.set(record.key, record);
        return record;
    }

    /**
     * 注册根图层并记录根图层键。
     *
     * @param key 根图层键。
     * @param layer 根图层数据。
     * @param base 解析相对资源时使用的基础路径/URL。
     * @param packaged 根图层是否来自 USDZ 归档。
     * @param packagePath 根图层在归档内的路径（仅打包时提供）。
     */
    public addRootLayer(key: string, layer: UsdLayer, base: string, packaged: boolean, packagePath?: string): LayerRecord {
        this.rootKey = key;
        return this.addRecord({ key, layer, base, packaged, packagePath });
    }

    /**
     * 从当前 USDZ 归档读取并缓存指定路径的图层。
     *
     * @param packagePath 归档内图层路径。
     * @param base 该图层解析相对资源时使用的基础路径/URL。
     */
    private getPackagedLayer(packagePath: string, base: string): LayerRecord {
        throwIfAborted(this.options.signal);
        const normalized = normalizeZipPath(packagePath);
        const key = `zip:${normalized}`;
        const existing = this.layers.get(key);
        if (existing) return existing;
        if (!this.zip) {
            throw new Error(`USDLoader: 无法读取包内 layer "${normalized}"（没有活动的 USDZ 归档）。`);
        }
        if (!this.zip.has(normalized)) {
            throw new Error(`USDLoader: USDZ 包 ${this.zipIdentifier} 中不存在 layer "${normalized}"。`);
        }
        const bytes = this.zip.read(normalized);
        throwIfAborted(this.options.signal);
        const layer = parseLayerData(bytes, normalized);
        throwIfAborted(this.options.signal);
        return this.addRecord({
            key,
            layer,
            base,
            packagePath: normalized,
            packaged: true
        });
    }

    /**
     * 把相对于打包图层的资源路径解析为归档内的规范化路径；资源不在包内、属于外部 URI 或图层并非打包来源时返回 undefined。
     *
     * @param record 发起引用的图层记录。
     * @param assetPath 原始资源路径。
     */
    private resolvePackagedPath(record: LayerRecord, assetPath: string): string | undefined {
        if (!this.zip || !record.packaged || !record.packagePath) return undefined;
        if (isExternalUri(assetPath) || isDataUri(assetPath)) return undefined;
        const clean = assetPath.replace(/\\/g, "/");
        const candidate = clean.startsWith("/")
            ? normalizeZipPath(clean)
            : normalizeZipPath(`${dirnameZipPath(record.packagePath)}/${clean}`);
        return this.zip.has(candidate) ? candidate : undefined;
    }

    /**
     * 同步解析并加载外部图层；无法取得资源时抛出带提示信息的错误。
     *
     * @param assetPath 外部图层的资产路径。
     * @param base 解析该路径的基础路径/URL。
     */
    private loadExternalLayerSync(assetPath: string, base: string): LayerRecord {
        throwIfAborted(this.options.signal);
        const resolved = resolveResourceUrl(base, assetPath) || assetPath;
        const key = `ext:${resolved}`;
        const existing = this.layers.get(key);
        if (existing) return existing;
        const data = lookupResourceSync(assetPath, this.options, base, true);
        throwIfAborted(this.options.signal);
        if (data === undefined) {
            throw new Error(
                `USDLoader: 无法同步解析外部 layer "${assetPath}"（base="${base}"）。` +
                `请在 options.resources / options.resolveResource 提供，或使用 load()。`
            );
        }
        const layer = parseLayerData(data, resolved || assetPath);
        throwIfAborted(this.options.signal);
        return this.addRecord({ key, layer, base: resolved || base, packaged: false });
    }

    /**
     * 解析并加载引用目标图层：优先在 USDZ 包内查找，否则同步加载外部图层。
     *
     * @param fromKey 发起引用的图层键。
     * @param assetPath 引用中的图层资源路径。
     */
    public resolveReferenceLayer(fromKey: string, assetPath: string): { 
        /**
         * 被引用图层的缓存键。
         */
        key: string; 
        /**
         * 被引用图层的解析数据。
         */
        layer: UsdLayer } {
        throwIfAborted(this.options.signal);
        const record = this.layers.get(fromKey);
        if (!record) {
            throw new Error(`USDLoader: 内部错误，缺少 layer 记录 "${fromKey}"。`);
        }
        const packagedPath = this.resolvePackagedPath(record, assetPath);
        if (packagedPath) {
            const rec = this.getPackagedLayer(packagedPath, record.base);
            throwIfAborted(this.options.signal);
            return { key: rec.key, layer: rec.layer };
        }
        const rec = this.loadExternalLayerSync(assetPath, record.base);
        throwIfAborted(this.options.signal);
        return { key: rec.key, layer: rec.layer };
    }

    /**
     * 解析纹理资源：支持 data URI、USDZ 包内文件与同步资源查找；无法取得字节时仍返回用于展示的文件路径，成功取得的字节会被缓存。
     *
     * @param fromKey 发起纹理引用的图层键。
     * @param assetPath 纹理资产路径（可能是 UDIM 模板或 data URI）。
     */
    public resolveTexture(fromKey: string, assetPath: string): ResolvedTexture {
        throwIfAborted(this.options.signal);
        const recordForKey = this.layers.get(fromKey);
        const baseForKey = recordForKey?.base ?? this.options.baseUrl ?? "";
        const resolvedKey = resolveResourceUrl(baseForKey, assetPath) || assetPath;
        const cached = this.textureCache.get(`${fromKey}\u0000${assetPath}`) ??
            this.textureCache.get(`${resolvedKey}`);
        if (cached) return { ...cached };
        if (isDataUri(assetPath)) {
            const decoded = decodeDataUri(assetPath);
            return { file: assetPath, embeddedContent: decoded.data };
        }
        const record = this.layers.get(fromKey);
        if (record?.packaged) {
            const packagedPath = this.resolvePackagedPath(record, assetPath);
            if (packagedPath) {
                const bytes = this.zip!.read(packagedPath);
                throwIfAborted(this.options.signal);
                return { file: packagedPath, embeddedContent: bytes };
            }
        }
        const base = record?.base ?? this.options.baseUrl ?? "";
        const resolved = resolveResourceUrl(base, assetPath) || assetPath;
        try {
            const data = lookupResourceSync(assetPath, this.options, base, true);
            throwIfAborted(this.options.signal);
            if (data !== undefined) {
                return { file: resolved, embeddedContent: resourceToBytes(data) };
            }
        } catch (error) {
            rethrowIfAbort(error, this.options.signal);
            // 纹理字节是可选的；返回的文件路径仍然有效。
        }
        throwIfAborted(this.options.signal);
        return { file: resolved };
    }

    /**
     * 递归收集图层中所有 subLayer、reference 与 payload（包括 variant 内部）引用的资产路径，去重后返回。
     *
     * @param layer 要扫描的图层。
     */
    private collectReferenceAssets(layer: UsdLayer): string[] {
        const assets = new Set<string>();
        const subLayers = Array.isArray(layer.metadata.subLayers) ? layer.metadata.subLayers : [];
        for (const sub of subLayers) {
            if (sub && typeof sub.assetPath === "string" && sub.assetPath) assets.add(sub.assetPath);
        }
        const visitReferenceLists = 
            /**
             * 从元数据的 `references` 与 `payload` 列表中收集资产路径。
             *
             * @param metadata 要检查的元数据对象。
             */
            (metadata: Record<string, any> | undefined): void => {
            if (!metadata) return;
            for (const key of ["references", "payload"] as const) {
                const list = metadata[key];
                if (Array.isArray(list)) {
                    for (const ref of list) {
                        if (ref && typeof ref.assetPath === "string" && ref.assetPath) assets.add(ref.assetPath);
                    }
                }
            }
        };
        const visitVariantBodies = 
            /**
             * 递归扫描嵌套 variantSet 中的引用与子 prim。
             *
             * @param variantSets variantSet 名称到 variant body 的映射。
             */
            (variantSets: Record<string, Record<string, any>> | undefined): void => {
            if (!variantSets) return;
            for (const variants of Object.values(variantSets)) {
                for (const body of Object.values(variants)) {
                    if (!body) continue;
                    visitReferenceLists(body.metadata);
                    visit(body.children ?? []);
                    visitVariantBodies(body.variantSets);
                }
            }
        };
        const visit = 
            /**
             * 递归遍历 prim 树并收集引用资产。
             *
             * @param prims 要遍历的 prim 列表。
             */
            (prims: UsdLayer["prims"]): void => {
            for (const prim of prims) {
                visitReferenceLists(prim.metadata);
                visit(prim.children);
                if (prim.variantSets) {
                    for (const variants of Object.values(prim.variantSets)) {
                        for (const body of Object.values(variants)) {
                            visitReferenceLists(body.metadata);
                            visit(body.children ?? []);
                            visitVariantBodies(body.variantSets);
                        }
                    }
                }
            }
        };
        visit(layer.prims);
        return [...assets];
    }

    /**
     * 递归收集 `UsdUVTexture` 着色器的 `inputs:file` 所引用的外部纹理路径（忽略 data URI）。
     *
     * @param layer 要扫描的图层。
     */
    private collectTextureAssets(layer: UsdLayer): string[] {
        const assets = new Set<string>();
        const visitPrim = 
            /**
             * 递归扫描单个 prim 及其 variant 子树中的 `UsdUVTexture` 纹理路径。
             *
             * @param prim 要扫描的 prim（结构兼容 UsdPrimSpec 的简化对象）。
             */
            (prim: { 
            /**
             * prim 类型名（可缺省）。
             */
            typeName?: string; 
            /**
             * prim 的属性表。
             */
            properties: Record<string, any>; 
            /**
             * 子 prim 列表。
             */
            children: any[]; 
            /**
             * 嵌套 variantSet 映射。
             */
            variantSets?: any }): void => {
            const infoProp = prim.properties["info:id"];
            const infoValues: any[] = [];
            if (infoProp) {
                if (infoProp.hasValue) infoValues.push(infoProp.value);
                if (Array.isArray(infoProp.timeSamples)) for (const s of infoProp.timeSamples) infoValues.push(s.value);
            }
            const isTexture = infoValues.some(v => v === "UsdUVTexture");
            if (isTexture) {
                const fileProp = prim.properties["inputs:file"];
                if (fileProp) {
                    const values: any[] = [];
                    if (fileProp.hasValue) values.push(fileProp.value);
                    if (Array.isArray(fileProp.timeSamples)) for (const s of fileProp.timeSamples) values.push(s.value);
                    for (const v of values) {
                        if (typeof v === "string" && v && !isDataUri(v)) assets.add(v);
                    }
                }
            }
            for (const child of prim.children ?? []) visitPrim(child);
            if (prim.variantSets) {
                for (const variants of Object.values(prim.variantSets as Record<string, any>)) {
                    for (const body of Object.values(variants) as any[]) {
                        for (const child of body.children ?? []) visitPrim(child);
                        if (body.variantSets) {
                            visitPrim({
                                typeName: undefined,
                                properties: body.properties ?? {},
                                children: [],
                                variantSets: body.variantSets
                            });
                        }
                    }
                }
            }
        };
        for (const prim of layer.prims) visitPrim(prim);
        return [...assets];
    }

    /**
     * 将含 `<UDIM>` 占位符的纹理模板在 USDZ 条目、内存资源和已缓存资源中展开为实际 tile 路径列表；只接受 1001–1099 的 UDIM 编号，并按编号排序。
     *
     * @param fromKey 发起纹理引用的图层键。
     * @param template 含 `<UDIM>` 的纹理路径模板。
     */
    private findUdimTextureAssets(fromKey: string, template: string): string[] {
        if (!template.includes("<UDIM>")) return [];
        const record = this.layers.get(fromKey);
        const base = record?.base ?? this.options.baseUrl ?? "";
        const escapeRegex = 
            /**
             * 转义字符串中的正则元字符，以便构造字面量匹配模式。
             *
             * @param s 待转义的字符串。
             */
            (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const pattern = new RegExp("^" + escapeRegex(template).replace(/<UDIM>/g, "(\\d{4})") + "$");
        // 先以 URL 安全的占位符解析相对模板；直接解析 "<UDIM>" 会被 URL 编码为
        // %3CUDIM%3E，导致后续正则无法识别占位符。
        const placeholder = "__UDIM_PLACEHOLDER__";
        const resolvedTemplate = resolveResourceUrl(base, template.replace(/<UDIM>/g, placeholder)) || template;
        const resolvedPattern = new RegExp(
            "^" + escapeRegex(resolvedTemplate).replace(new RegExp(placeholder, "g"), "(\\d{4})") + "$"
        );
        const results = new Map<string, number>();
        const udimOf = 
            /**
             * 用原始模板与解析后模板匹配候选路径，返回其 UDIM 编号（1001–1099）；不匹配时返回 undefined。
             *
             * @param candidate 候选资源路径或 URL。
             */
            (candidate: string): number | undefined => {
            for (const regex of [pattern, resolvedPattern]) {
                const match = regex.exec(candidate);
                if (!match) continue;
                const udim = Number(match[1]);
                if (udim >= 1001 && udim <= 1099) return udim;
            }
            return undefined;
        };
        const tryAdd = 
            /**
             * 若候选路径匹配 UDIM 模板，则记录其 UDIM 编号。
             *
             * @param candidate 候选资源路径或 URL。
             * @param assetPath 记录到结果中的原始资产路径。
             */
            (candidate: string, assetPath: string): void => {
            const udim = udimOf(candidate);
            if (udim !== undefined) results.set(assetPath, udim);
        };
        if (record?.packaged && this.zip) {
            const dir = record.packagePath ? dirnameZipPath(record.packagePath) : "";
            const relativeTemplate = template.replace(/^\.\//, "");
            const zipTemplate = dir ? `${dir}/${relativeTemplate}` : relativeTemplate;
            const zipPattern = new RegExp("^" + escapeRegex(zipTemplate).replace(/<UDIM>/g, "(\\d{4})") + "$");
            for (const entry of this.zip.list()) {
                if (entry.isDirectory) continue;
                const normalized = normalizeZipPath(entry.name);
                const match = zipPattern.exec(normalized);
                if (match) {
                    const udim = Number(match[1]);
                    if (udim >= 1001 && udim <= 1099) {
                        const rel = dir && normalized.startsWith(dir + "/")
                            ? normalized.slice(dir.length + 1)
                            : normalized;
                        results.set(rel, udim);
                    }
                }
            }
        }
        const resources = this.options.resources ?? {};
        for (const key of Object.keys(resources)) {
            const normalizedKey = key.replace(/\\/g, "/");
            tryAdd(normalizedKey, key);
            const resolvedKey = resolveResourceUrl(base, normalizedKey) || normalizedKey;
            tryAdd(resolvedKey, key);
        }
        for (const cachedKey of this.textureCache.keys()) {
            const udim = udimOf(cachedKey);
            if (udim !== undefined) results.set(cachedKey, udim);
        }
        return [...results.entries()]
            .sort((a, b) => a[1] - b[1])
            .map(([assetPath]) => assetPath);
    }

    /**
     * 在构建模型前异步预取外部纹理字节并写入缓存；预取失败只记录为限制，不中断加载。
     */
    public async prefetchTextures(): Promise<void> {
        throwIfAborted(this.options.signal);
        const queue: LayerRecord[] = [...this.layers.values()];
        const seen = new Set<string>();
        const jobs: Array<Promise<void>> = [];
        for (const record of queue) {
            const assets = this.collectTextureAssets(record.layer);
            const expandedAssets: string[] = [];
            for (const assetPath of assets) {
                if (assetPath.includes("<UDIM>")) {
                    const tiles = this.findUdimTextureAssets(record.key, assetPath);
                    if (tiles.length > 0) expandedAssets.push(...tiles);
                    else expandedAssets.push(assetPath);
                } else {
                    expandedAssets.push(assetPath);
                }
            }
            for (const assetPath of expandedAssets) {
                const packagedPath = this.resolvePackagedPath(record, assetPath);
                if (packagedPath) continue;
                const resolved = resolveResourceUrl(record.base, assetPath) || assetPath;
                const key = `${record.key}\u0000${assetPath}`;
                if (seen.has(key)) continue;
                seen.add(key);
                if (this.textureCache.has(key) || this.textureCache.has(resolved)) continue;
                jobs.push((async () => {
                    try {
                        const data = await requireResource(assetPath, this.options, record.base, true);
                        throwIfAborted(this.options.signal);
                        const bytes = resourceToBytes(data);
                        const entry: ResolvedTexture = { file: resolved, externalContent: bytes };
                        this.textureCache.set(key, entry);
                        this.textureCache.set(resolved, entry);
                    } catch (error) {
                        rethrowIfAbort(error, this.options.signal);
                        this.limitations.push(
                            `外部纹理 "${assetPath}"（base="${record.base}"）预取失败: ` +
                            `${error instanceof Error ? error.message : String(error)}`
                        );
                    }
                })());
            }
        }
        if (jobs.length > 0) {
            try {
                await Promise.all(jobs);
            } catch (error) {
                rethrowIfAbort(error, this.options.signal);
                throw error;
            }
        }
        throwIfAborted(this.options.signal);
    }

    /**
     * 在构建模型前异步加载全部引用图层（供 load() 使用），并发获取外部图层并在缺失时记录警告。
     */
    public async prefetchAll(): Promise<void> {
        throwIfAborted(this.options.signal);
        const queue: LayerRecord[] = [];
        const queuedKeys = new Set<string>();
        const enqueue = 
            /**
             * 把图层记录加入待处理队列（按键去重）。
             *
             * @param record 要入队的图层记录。
             */
            (record: LayerRecord): void => {
            if (queuedKeys.has(record.key)) return;
            queuedKeys.add(record.key);
            queue.push(record);
        };
        const root = this.layers.get(this.rootKey);
        if (!root) throw new Error("USDLoader: 缺少根 layer 记录。");
        enqueue(root);
        while (queue.length > 0) {
            throwIfAborted(this.options.signal);
            const record = queue.shift()!;
            const assets = this.collectReferenceAssets(record.layer);
            // 让归档内图层的加载保持确定性的同步顺序，
            // 并通过 Promise.all 并发加载网络或外部图层。
            const tasks: Array<Promise<void>> = [];
            for (const assetPath of assets) {
                const packagedPath = this.resolvePackagedPath(record, assetPath);
                if (packagedPath) {
                    enqueue(this.getPackagedLayer(packagedPath, record.base));
                    continue;
                }
                const resolved = resolveResourceUrl(record.base, assetPath) || assetPath;
                const key = `ext:${resolved}`;
                const existing = this.layers.get(key);
                if (existing) {
                    enqueue(existing);
                    continue;
                }
                tasks.push((async () => {
                    let data: ModelResourceData;
                    try {
                        data = await requireResource(assetPath, this.options, record.base, true);
                    } catch (error) {
                        rethrowIfAbort(error, this.options.signal);
                        // 在 OpenUSD 中缺失外部图层不是致命错误：
                        // 该 arc 不贡献任何内容并记录一条警告，
                        // 然后继续加载其余图层。
                        this.limitations.push(
                            `外部 layer "${assetPath}"（base="${record.base}"）无法加载，已按缺失层跳过: ` +
                            `${error instanceof Error ? error.message : String(error)}`
                        );
                        return;
                    }
                    throwIfAborted(this.options.signal);
                    const layer = parseLayerData(data, resolved);
                    throwIfAborted(this.options.signal);
                    const added = this.addRecord({ key, layer, base: resolved, packaged: false });
                    enqueue(added);
                })());
            }
            try {
                await Promise.all(tasks);
            } catch (error) {
                rethrowIfAbort(error, this.options.signal);
                throw error;
            }
        }
        throwIfAborted(this.options.signal);
    }

    /**
     * 构造供场景构建器使用的环境对象，暴露图层解析、纹理解析、UDIM 展开、限制收集与取消信号。
     */
    public makeEnvironment(): UsdBuildEnvironment {
        const env: UsdBuildEnvironment & { 
            /**
             * 返回已成功加载的所有 `[图层键, 图层数据]` 对。
             */
            getLoadedLayers?: () => Array<[string, UsdLayer]> } = {
            rootKey: this.rootKey,
            getLayer: 
                /**
                 * 按 key 查找已加载的图层数据。
                 *
                 * @param key 图层键。
                 */
                (key: string) => this.layers.get(key)?.layer,
            resolveReferenceLayer: 
                /**
                 * 解析并加载引用目标图层。
                 *
                 * @param fromKey 发起引用的图层键。
                 * @param assetPath 引用中的图层资源路径。
                 */
                (fromKey: string, assetPath: string) => this.resolveReferenceLayer(fromKey, assetPath),
            resolveTexture: 
                /**
                 * 解析纹理资源。
                 *
                 * @param fromKey 发起纹理引用的图层键。
                 * @param assetPath 纹理资产路径。
                 */
                (fromKey: string, assetPath: string) => this.resolveTexture(fromKey, assetPath),
            findUdimTextureAssets: 
                /**
                 * 展开 UDIM 纹理模板。
                 *
                 * @param fromKey 发起纹理引用的图层键。
                 * @param template 含 `<UDIM>` 的纹理路径模板。
                 */
                (fromKey: string, template: string) => this.findUdimTextureAssets(fromKey, template),
            limitations: this.limitations,
            signal: this.options.signal,
            getLoadedLayers: 
                /**
                 * 返回已加载图层的键与数据列表。
                 */
                () => [...this.layers.entries()].map(([key, record]) => [key, record.layer] as [string, UsdLayer])
        };
        return env;
    }
}

/**
 * 合并调用选项与显式 baseUrl，返回新的选项对象。
 *
 * @param options 调用方传入的加载选项。
 * @param baseUrl 可选的基础 URL 覆盖值。
 */
function normalizeLoaderOptions(options: USDLoadOptions | undefined, baseUrl?: string): USDLoadOptions {
    return {
        ...(options ?? {}),
        ...(baseUrl !== undefined ? { baseUrl } : {})
    };
}

/**
 * 按优先级确定模型名：`options.name` 优先，其次是根图层的 `defaultPrim`，最后使用回退名。
 *
 * @param options 加载选项。
 * @param rootLayer 根图层数据。
 * @param fallback 前两者都不可用时使用的默认名称。
 */
function chooseModelName(options: USDLoadOptions, rootLayer: UsdLayer, fallback: string): string {
    if (typeof options.name === "string" && options.name.length > 0) return options.name;
    if (typeof rootLayer.metadata.defaultPrim === "string" && rootLayer.metadata.defaultPrim) {
        return rootLayer.metadata.defaultPrim;
    }
    return fallback;
}

/** 用于 `.usda`（文本）、`.usdc`（Crate 二进制）、`.usd`（自动检测内容）和 `.usdz`（ZIP 包）的 USD 加载器。 */
export class USDLoader {
    /**
     * 从内存同步解析 USD 图层或 USDZ 包。外部图层引用通过 `options.resources`、`options.resolveResource` 和 `options.baseUrl` 同步解析。
     *
     * @param content USDA 文本、二进制图层或 USDZ 归档数据。
     * @param options 可选的加载选项。
     */
    public parse(content: string | ArrayBuffer | ArrayBufferView, options?: USDLoadOptions): Model {
        const opts = normalizeLoaderOptions(options);
        throwIfAborted(opts.signal);
        if (typeof content === "string") {
            const trimmed = content.replace(/^\ufeff/, "").trimStart();
            if (trimmed.startsWith("#usda") || trimmed.startsWith("#sdf")) {
                const layer = parseUsdaText(content, "<memory>");
                const session = new UsdLoadSession(opts);
                session.addRootLayer(`ext:${opts.baseUrl ?? "<memory>"}`, layer, opts.baseUrl ?? "", false);
                throwIfAborted(opts.signal);
                const model = buildUsdModel(session.makeEnvironment(), opts, chooseModelName(opts, layer, "Model"));
                throwIfAborted(opts.signal);
                model.format = "usd";
                model.metadata!.encoding = "usda";
                return model;
            }
            // 字符串输入理论上也可能是二进制？用明确的错误拒绝。
            throw new Error('USDLoader: 字符串输入必须是 USDA 文本（以 "#usda" 或 "#sdf" 开头）。二进制请传 ArrayBuffer/ArrayBufferView。');
        }
        const bytes = toUint8Array(content);
        if (isZipMagic(bytes)) {
            return this.parseUsdzBytes(bytes, opts, "<memory.usdz>");
        }
        const encoding = detectLayerEncoding(bytes, "<memory>");
        const layer = encoding === "usdc"
            ? parseUsdcBinary(bytes, "<memory>")
            : parseUsdaText(decodeText(bytes), "<memory>");
        const session = new UsdLoadSession(opts);
        session.addRootLayer(`ext:${opts.baseUrl ?? "<memory>"}`, layer, opts.baseUrl ?? "", false);
        throwIfAborted(opts.signal);
        const model = buildUsdModel(session.makeEnvironment(), opts, chooseModelName(opts, layer, "Model"));
        throwIfAborted(opts.signal);
        model.format = "usd";
        model.metadata!.encoding = encoding;
        return model;
    }

    /**
     * 解析内存中的 USDZ 归档：校验 mimetype、选择并解析根图层、构建模型，最后关闭归档。
     *
     * @param bytes USDZ 归档字节。
     * @param opts 加载选项。
     * @param identifier 归档标识符（用于错误消息）。
     */
    private parseUsdzBytes(bytes: Uint8Array, opts: USDLoadOptions, identifier: string): Model {
        throwIfAborted(opts.signal);
        let zip: ZipReader;
        try {
            zip = new ZipReader(bytes, { maxEntryBytes: 256 * 1024 * 1024 });
        } catch (error) {
            throw new Error(
                `USDLoader: 无法打开 USDZ 归档 ${identifier}: ${error instanceof Error ? error.message : String(error)}`,
                { cause: error }
            );
        }
        const session = new UsdLoadSession(opts);
        session.setZip(zip, identifier);
        try {
            validateUsdzMimetype(zip, identifier);
            const rootPath = selectUsdzRoot(zip, identifier);
            const rootBytes = zip.read(rootPath);
            throwIfAborted(opts.signal);
            const rootEncoding = detectLayerEncoding(rootBytes, rootPath);
            const rootLayer = rootEncoding === "usdc"
                ? parseUsdcBinary(rootBytes, rootPath)
                : parseUsdaText(decodeText(rootBytes), rootPath);
            session.addRootLayer(`zip:${rootPath}`, rootLayer, opts.baseUrl ?? "", true, rootPath);
            throwIfAborted(opts.signal);
            const env = session.makeEnvironment();
            const model = buildUsdModel(env, opts, chooseModelName(opts, rootLayer, basenameFromPath(identifier) || "Model"));
            throwIfAborted(opts.signal);
            model.format = "usd";
            model.metadata!.encoding = "usdz";
            model.metadata!.usdz = {
                rootLayer: rootPath,
                mimetype: "model/vnd.usdz+zip",
                files: zip.list().map(entry => entry.name)
            };
            return model;
        } finally {
            session.close();
        }
    }

    /**
     * 异步获取并解析 USD/USDA/USDC/USDZ 文件。支持 `options.fetch`、`options.resourceLoader`、`options.resources`、`options.signal`、`options.name` 以及相对路径的外部图层。
     *
     * @param url 主文件 URL 或资源路径。
     * @param options 可选的加载选项。
     */
    public async load(url: string, options?: USDLoadOptions): Promise<Model> {
        if (typeof url !== "string" || url.length === 0) {
            throw new TypeError("USDLoader.load: url 必须是非空字符串。");
        }
        const sourceOptions = normalizeLoaderOptions(options);
        throwIfAborted(sourceOptions.signal);
        let raw: ModelResourceData;
        try {
            raw = await requireResource(url, sourceOptions, sourceOptions.baseUrl, true);
        } catch (error) {
            rethrowIfAbort(error, sourceOptions.signal);
            throw new Error(
                `USDLoader.load: 无法加载主文件 "${url}": ${error instanceof Error ? error.message : String(error)}`,
                { cause: error }
            );
        }
        throwIfAborted(sourceOptions.signal);
        const effectiveBaseUrl = resolveResourceUrl(sourceOptions.baseUrl, url);
        const opts = normalizeLoaderOptions(sourceOptions, effectiveBaseUrl || url);
        const mainBytes = typeof raw === "string" ? new TextEncoder().encode(raw) : toUint8Array(raw);
        if (isZipMagic(mainBytes)) {
            return this.loadUsdzBytes(mainBytes, opts, url);
        }
        let layer: UsdLayer;
        let encoding: "usda" | "usdc";
        if (typeof raw === "string") {
            const trimmed = raw.replace(/^\ufeff/, "").trimStart();
            if (!trimmed.startsWith("#usda") && !trimmed.startsWith("#sdf")) {
                throw new Error(`USDLoader.load: "${url}" 返回文本但不是 USDA layer。`);
            }
            layer = parseUsdaText(raw, url);
            encoding = "usda";
        } else {
            encoding = detectLayerEncoding(mainBytes, url);
            layer = encoding === "usdc"
                ? parseUsdcBinary(mainBytes, url)
                : parseUsdaText(decodeText(mainBytes), url);
        }
        const session = new UsdLoadSession(opts);
        const rootKey = `ext:${effectiveBaseUrl || url}`;
        session.addRootLayer(rootKey, layer, effectiveBaseUrl || opts.baseUrl || "", false);
        try {
            await session.prefetchAll();
            await session.prefetchTextures();
        } catch (error) {
            rethrowIfAbort(error, opts.signal);
            throw error;
        }
        throwIfAborted(opts.signal);
        const model = buildUsdModel(
            session.makeEnvironment(),
            opts,
            chooseModelName(opts, layer, basenameFromPath(url) || "Model")
        );
        throwIfAborted(opts.signal);
        model.format = "usd";
        model.metadata!.encoding = encoding;
        return model;
    }

    /**
     * 异步加载内存中的 USDZ 归档：校验并解析根图层、预取依赖与纹理，然后构建模型并关闭归档。
     *
     * @param bytes USDZ 归档字节。
     * @param opts 加载选项。
     * @param identifier 归档标识符（用于错误消息）。
     */
    private async loadUsdzBytes(bytes: Uint8Array, opts: USDLoadOptions, identifier: string): Promise<Model> {
        throwIfAborted(opts.signal);
        let zip: ZipReader;
        try {
            zip = new ZipReader(bytes, { maxEntryBytes: 256 * 1024 * 1024 });
        } catch (error) {
            throw new Error(
                `USDLoader.load: 无法打开 USDZ 归档 ${identifier}: ${error instanceof Error ? error.message : String(error)}`,
                { cause: error }
            );
        }
        const session = new UsdLoadSession(opts);
        session.setZip(zip, identifier);
        try {
            validateUsdzMimetype(zip, identifier);
            const rootPath = selectUsdzRoot(zip, identifier);
            const rootBytes = zip.read(rootPath);
            throwIfAborted(opts.signal);
            const encoding = detectLayerEncoding(rootBytes, rootPath);
            const rootLayer = encoding === "usdc"
                ? parseUsdcBinary(rootBytes, rootPath)
                : parseUsdaText(decodeText(rootBytes), rootPath);
            session.addRootLayer(`zip:${rootPath}`, rootLayer, opts.baseUrl ?? identifier, true, rootPath);
            try {
                await session.prefetchAll();
                await session.prefetchTextures();
            } catch (error) {
                rethrowIfAbort(error, opts.signal);
                throw error;
            }
            throwIfAborted(opts.signal);
            const model = buildUsdModel(
                session.makeEnvironment(),
                opts,
                chooseModelName(opts, rootLayer, basenameFromPath(identifier) || "Model")
            );
            throwIfAborted(opts.signal);
            model.format = "usd";
            model.metadata!.encoding = "usdz";
            model.metadata!.usdz = {
                rootLayer: rootPath,
                mimetype: "model/vnd.usdz+zip",
                files: zip.list().map(entry => entry.name)
            };
            return model;
        } finally {
            session.close();
        }
    }
}

export { USDLoader as default };
