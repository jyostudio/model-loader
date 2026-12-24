/**
 * ISO 10303-21 edition 3 外部资源解析（ANCHOR / REFERENCE /
 * 值实例 / 常量 / <resource> 参数）。
 *
 * 可同步使用 options.resources / options.resolveResource，也可异步使用
 * fetch / options.resourceLoader。外部交换结构会被解析、以无冲突的实体编号
 * 导入，其中的引用会被深度重写，所有解析结果都记录到根 StepDocument 上供
 * metadata 使用。
 */
import { decodeText, encodeText, toUint8Array } from "../../utils/binary.js";
import {
    decodeDataUri,
    isDataUri,
    lookupResource,
    lookupResourceSync,
    resolveResourceUrl,
    resourceToText
} from "../../utils/resource.js";
import {
    StepError,
    isDerived,
    isOmitted,
    isStepConstantRef,
    isStepRef,
    isStepResource,
    isStepTyped,
    isStepValueRef,
    parsePart21,
    type StepAnchor,
    type StepDocument,
    type StepEntity,
    type StepExternalFileRecord,
    type StepExternalResourceRecord,
    type StepParseLimits,
    type StepReference,
    type StepValue
} from "./part21.js";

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
        binary?: boolean }) => string | ArrayBuffer | ArrayBufferView | null | undefined;
        /** 自定义资源加载回调，可直接返回内容或返回其 Promise。 */
    resourceLoader?: (uri: string, context: { 
        /** 传递给加载回调的基准 URL。 */
        baseUrl?: string; 
        /** 传递给加载回调的格式提示（固定为 "step"）。 */
        format?: string; 
        /** 是否向加载回调请求二进制内容。 */
        binary?: boolean }) => string | ArrayBuffer | ArrayBufferView | null | undefined | Promise<string | ArrayBuffer | ArrayBufferView | null | undefined>;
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

type ResolvedTarget =
    | { 
        /** 解析目标为实体时的判别标签。 */
        kind: "entity"; 
        /** 解析得到的全局实体编号。 */
        entityId: number }
    | { 
        /** 解析目标为值时的判别标签。 */
        kind: "value"; 
        /** 解析得到的 STEP 值。 */
        value: StepValue };

interface SourceFile {
        /** 源文件的唯一缓存键。 */
    key: string;
        /** 源文件的 URI 或路径（根文件可为空字符串）。 */
    uri: string;
        /** 解析该源文件相对引用时使用的基准 URI。 */
    baseUrl: string;
        /** 该源文件对应的已解析 Part 21 文档。 */
    doc: StepDocument;
        /** 源文件的原始交换结构文本。 */
    text: string;
        /** 从根文件开始的导入深度（根为 0）。 */
    depth: number;
        /** 源文本的 UTF-8 字节长度。 */
    byteLength: number;
        /** 该源文件是否为根交换结构。 */
    isRoot: boolean;
        /** 源文件内实体编号到合并后全局实体编号的映射。 */
    entityMap: Map<number, number>;
        /** 按名称索引的 ANCHOR 表。 */
    anchorsByName: Map<string, StepAnchor>;
        /** 按原实体编号索引的实体 REFERENCE 表。 */
    refByEntity: Map<number, StepReference>;
        /** 按原值实例编号索引的值 REFERENCE 表。 */
    refByValue: Map<number, StepReference>;
        /** 按常量名索引的常量 REFERENCE 表。 */
    refByConstant: Map<string, StepReference>;
        /** 已解析的实体 REFERENCE 目标编号缓存。 */
    refEntityTargets: Map<number, number>;
        /** 已解析的值 REFERENCE 目标值缓存。 */
    refValueTargets: Map<number, StepValue>;
        /** 已解析的常量 REFERENCE 目标值缓存。 */
    refConstantTargets: Map<string, StepValue>;
        /** 该源文件的实体参数是否已完成重写。 */
    rewritesApplied: boolean;
}

/**
 * 深拷贝 STEP 参数值（数组以及引用、类型化参数等各类对象节点）。
 * @param value 待克隆的 STEP 值。
 */
function cloneValue<T extends StepValue>(value: T): T {
    if (Array.isArray(value)) return value.map(v => cloneValue(v)) as T;
    if (value && typeof value === "object") {
        switch ((value as any).kind) {
            case "ref": return { ...(value as any) } as T;
            case "value-ref": return { ...(value as any) } as T;
            case "const-ref": return { ...(value as any) } as T;
            case "resource": return { ...(value as any) } as T;
            case "enum": return { ...(value as any) } as T;
            case "omitted": return { kind: "omitted" } as T;
            case "derived": return { kind: "derived" } as T;
            case "binary": return { ...(value as any) } as T;
            case "typed":
                return { kind: "typed", type: (value as any).type, args: (value as any).args.map((a: StepValue) => cloneValue(a)) } as T;
        }
    }
    return value;
}

/**
 * 递归判断 STEP 值中是否包含指定种类的节点（例如 resource）。
 * @param value 待检查的 STEP 值。
 * @param kind 节点 kind 标识。
 */
function valueContainsKind(value: StepValue, kind: string): boolean {
    if (Array.isArray(value)) return value.some(v => valueContainsKind(v, kind));
    if (value && typeof value === "object") {
        if ((value as any).kind === kind) return true;
        if ((value as any).kind === "typed") return (value as any).args.some((a: StepValue) => valueContainsKind(a, kind));
    }
    return false;
}

/**
 * 将文本或二进制数据统一转换为文本及 UTF-8 字节长度。
 * @param data 交换文件内容（字符串或二进制缓冲区）。
 */
function textAndBytes(data: string | ArrayBuffer | ArrayBufferView): { 
    /** 转换后的文本内容。 */
    text: string; 
    /** 内容的 UTF-8 字节长度。 */
    byteLength: number } {
    if (typeof data === "string") {
        return { text: data, byteLength: encodeText(data).byteLength };
    }
    const bytes = toUint8Array(data);
    return { text: decodeText(bytes), byteLength: bytes.byteLength };
}

/**
 * 读取可选的正整数选项：未提供时使用默认值，非法时抛出 RangeError。
 * @param value 原始选项值。
 * @param name 用于错误信息的选项名。
 * @param fallback 未提供选项时的默认值。
 * @param allowZero 是否允许 0 作为合法值。
 */
function optionalPositiveInt(value: unknown, name: string, fallback: number, allowZero = false): number {
    if (value === undefined) return fallback;
    if (typeof value !== "number" || !Number.isFinite(value) || value < (allowZero ? 0 : 1)) {
        throw new RangeError(`STEP ${name} 必须为${allowZero ? "非负" : "正"}有限数，实际 ${String(value)}。`);
    }
    return Math.floor(value);
}

/**
 * 尝试对 URI 片段做 percent 解码，遇到非法编码时原样返回。
 * @param value 待解码的字符串。
 */
function decodeURIComponentSafe(value: string): string {
    try { return decodeURIComponent(value); } catch { return value; }
}

class ExternalResolver {
        /** 解析结果就地合并到的根 StepDocument。 */
    private readonly merged: StepDocument;
        /** 以 key 索引的已导入源文件缓存。 */
    private readonly sourcesByKey = new Map<string, SourceFile>();
        /** 等待重写实体参数的源文件队列。 */
    private readonly pendingRewrite: SourceFile[] = [];
        /** 已登记的源文件（含根文件与已导入文件）列表。 */
    private readonly allSources: SourceFile[] = [];
        /** 当前正在解析的资源键集合，用于检测循环引用。 */
    private readonly resolutionStack = new Set<string>();
        /** 已解析 anchor 的结果缓存。 */
    private readonly anchorCache = new Map<string, ResolvedTarget>();
        /** 已解析 URI 资源的结果缓存。 */
    private readonly resourceCache = new Map<string, ResolvedTarget>();
        /** 下一个可分配的合并实体编号。 */
    private nextEntityId: number;
        /** 已导入外部源文本的累计字节数。 */
    private importedBytes = 0;
        /** 已导入的外部资源数量。 */
    private resourceCount = 0;
        /** 当前生效的外部资源失败策略。 */
    private readonly policy: StepExternalResourcePolicy;
        /** 允许的外部资源最大递归深度。 */
    private readonly maxDepth: number;
        /** 允许导入的外部资源数量上限。 */
    private readonly maxResources: number;
        /** 允许的外部资源累计字节数上限。 */
    private readonly maxTotalBytes: number;
        /** 生效的 Part 21 解析限制。 */
    private readonly limits: StepParseLimits;

    /**
     * 创建外部资源解析器：校验失败策略并初始化深度、数量、字节上限以及合并实体编号游标。
     * @param root 根 StepDocument，解析结果将就地合并到其中。
     * @param rootText 根交换结构的原始文本。
     * @param limits Part 21 解析限制。
     * @param options 外部资源解析选项（策略、上限、加载器、baseUrl 等）。
     */
    constructor(
        private readonly root: StepDocument,
        private readonly rootText: string,
        limits: StepParseLimits,
        private readonly options: StepExternalResolverOptions
    ) {
        this.limits = limits;
        this.merged = root;
        const policy = options.externalResourcePolicy ?? "error";
        if (policy !== "error" && policy !== "null" && policy !== "keep") {
            throw new RangeError(`STEP externalResourcePolicy 必须为 "error"、"null" 或 "keep"，实际 ${String(policy)}。`);
        }
        this.policy = policy;
        this.maxDepth = optionalPositiveInt(options.externalMaxDepth, "externalMaxDepth", 16);
        this.maxResources = optionalPositiveInt(options.externalMaxResources, "externalMaxResources", 64);
        this.maxTotalBytes = optionalPositiveInt(options.externalMaxTotalBytes, "externalMaxTotalBytes", 256 * 1024 * 1024);
        let maxId = 0;
        for (const id of root.entities.keys()) if (id > maxId) maxId = id;
        this.nextEntityId = maxId;
    }

    /** 空实现的兼容入口；同步与异步解析分别由 runSync 和 runAsync 执行。 */
    public async runSyncOrAsync(): Promise<void> {
        // 占位实现（由子类的加载器替换）；参见下方 runSync/runAsync。
    }

    /** 以根文档为基础创建源文件记录，登记元数据并加入待重写队列。 */
    private makeRootSource(): SourceFile {
        const base = this.options.baseUrl ?? "";
        const key = `root|${base}`;
        const source: SourceFile = {
            key,
            uri: base,
            baseUrl: base,
            doc: this.root,
            text: this.rootText,
            depth: 0,
            byteLength: encodeText(this.rootText).byteLength,
            isRoot: true,
            entityMap: new Map(),
            anchorsByName: new Map(),
            refByEntity: new Map(),
            refByValue: new Map(),
            refByConstant: new Map(),
            refEntityTargets: new Map(),
            refValueTargets: new Map(),
            refConstantTargets: new Map(),
            rewritesApplied: false
        };
        for (const id of this.root.entities.keys()) source.entityMap.set(id, id);
        this.registerMetadata(source);
        this.sourcesByKey.set(key, source);
        this.allSources.push(source);
        this.pendingRewrite.push(source);
        return source;
    }

    /**
     * 为源文件建立 anchor 与 REFERENCE 索引，分别按实体、值和常量归类。
     * @param source 源文件记录。
     */
    private registerMetadata(source: SourceFile): void {
        for (const anchor of source.doc.anchors) {
            if (!source.anchorsByName.has(anchor.name)) source.anchorsByName.set(anchor.name, anchor);
        }
        for (const ref of source.doc.references) {
            if (ref.kind === "entity" && ref.id !== undefined) source.refByEntity.set(ref.id, ref);
            else if (ref.kind === "value" && ref.id !== undefined) source.refByValue.set(ref.id, ref);
            else if (ref.kind === "constant" && ref.constant !== undefined) source.refByConstant.set(ref.constant, ref);
        }
    }

    /**
     * 向根文档的外部资源审计列表追加一条记录。
     * @param record 资源解析审计记录。
     */
    private addExternalRecord(record: StepExternalResourceRecord): void {
        this.root.externalResources.push(record);
    }

    /**
     * 记录一次无法解析的外部资源，并按策略处理：error 抛出 StepError，keep 返回 null，null 返回 omitted 值。
     * @param source 发起引用的源文件。
     * @param uri 原始 URI 文本。
     * @param resolvedUri 解析后的绝对 URI 或路径。
     * @param fragment URI 片段（如有）。
     * @param reason 失败原因说明。
     * @param cycle 是否因循环引用而失败。
     */
    private missing(source: SourceFile, uri: string, resolvedUri: string, fragment: string | undefined, reason: string, cycle = false): ResolvedTarget | null {
        this.addExternalRecord({
            uri, resolvedUri, fragment,
            sourceUri: source.uri || undefined,
            status: cycle ? "cycle" : (this.policy === "keep" ? "skipped" : this.policy === "null" ? "null" : "missing"),
            reason
        });
        if (this.policy === "error") {
            const where = source.uri ? ` (source="${source.uri}")` : "";
            throw new StepError(`STEP 外部资源解析失败${where}: <${uri}> (resolved="${resolvedUri}", fragment="${fragment ?? ""}"): ${reason}。`, {});
        }
        if (this.policy === "keep") return null;
        return { kind: "value", value: { kind: "omitted" } };
    }

    /**
     * 将 URI 拆分为文件部分和可选片段；data URI 不拆分。
     * @param uri 资源 URI。
     */
    private splitResource(uri: string): { 
        /** 去掉片段后的 URI 文件部分。 */
        filePart: string; 
        /** URI 中未编码的片段（不含 #）。 */
        fragment?: string } {
        if (isDataUri(uri)) return { filePart: uri };
        const hash = uri.indexOf("#");
        if (hash < 0) return { filePart: uri };
        return { filePart: uri.slice(0, hash), fragment: uri.slice(hash + 1) };
    }

    /**
     * 在源文件的 anchor 索引中按名称查找锚点，名称未命中时再尝试 percent 解码后的名称。
     * @param source 源文件记录。
     * @param name 锚点名称。
     */
    private lookupAnchorByName(source: SourceFile, name: string): StepAnchor | undefined {
        return source.anchorsByName.get(name) ?? source.anchorsByName.get(decodeURIComponentSafe(name));
    }

    /**
     * 按当前模式（同步或异步）加载外部资源内容：先尝试 lookupUri，再回退到 resolvedUri。
     * @param resolvedUri 解析后的目标 URI。
     * @param from 发起引用的源文件（提供 baseUrl）。
     * @param lookupUri 优先用于查找的 URI，默认等于 resolvedUri。
     */
    private async loadFileData(resolvedUri: string, from: SourceFile, lookupUri = resolvedUri): Promise<string | ArrayBuffer | ArrayBufferView | undefined> {
        const base = from.baseUrl;
        const loadOptions = {
            format: "step",
            resources: this.options.resources,
            resolveResource: this.options.resolveResource as any,
            resourceLoader: this.options.resourceLoader as any,
            fetch: this.options.fetch,
            signal: this.options.signal,
            baseUrl: base
        };
        if (this.isAsyncLoader) {
            const first = await lookupResource(lookupUri, loadOptions, base, false);
            if (first !== undefined || lookupUri === resolvedUri) return first;
            return lookupResource(resolvedUri, loadOptions, base, false);
        }
        const syncOptions = {
            format: "step",
            resources: this.options.resources,
            resolveResource: this.options.resolveResource as any,
            baseUrl: base
        };
        const first = lookupResourceSync(lookupUri, syncOptions, base, false);
        if (first !== undefined || lookupUri === resolvedUri) return first;
        return lookupResourceSync(resolvedUri, syncOptions, base, false);
    }

        /** 当前是否处于异步加载模式（决定采用异步还是同步资源加载）。 */
    protected isAsyncLoader = false;
        /** 异步预加载钩子：按 URI 与源文件获取外部源文件，由异步流程设置。 */
    private asyncLoadHook?: (uri: string, source: SourceFile, depth: number) => Promise<SourceFile | null>;

    /**
     * 按 key 获取已导入的源文件缓存。
     * @param key 源文件的缓存键。
     */
    private ensureSourceCached(key: string): SourceFile | undefined {
        return this.sourcesByKey.get(key);
    }

    /**
     * 登记新的源文件并加入待重写队列。
     * @param source 已导入的源文件记录。
     */
    private addSource(source: SourceFile): void {
        this.sourcesByKey.set(source.key, source);
        this.allSources.push(source);
        this.pendingRewrite.push(source);
    }

    /**
     * 解析异步获取的外部交换结构文本并导入合并。
     * @param source 父源文件。
     * @param resolvedUri 目标 URI。
     * @param data 外部文件内容。
     * @param depth 递归导入深度。
     */
    private async importExternalAsync(source: SourceFile, resolvedUri: string, data: string | ArrayBuffer | ArrayBufferView, depth: number): Promise<SourceFile> {
        const { text, byteLength } = textAndBytes(data);
        const doc = parsePart21(text, this.limits);
        doc.sourceUri = resolvedUri;
        return this.importParsedSource(source, resolvedUri, text, byteLength, depth, doc);
    }

    /**
     * 解析同步获取的外部交换结构文本并导入合并。
     * @param source 父源文件。
     * @param resolvedUri 目标 URI。
     * @param data 外部文件内容。
     * @param depth 递归导入深度。
     */
    private importExternalSync(source: SourceFile, resolvedUri: string, data: string | ArrayBuffer | ArrayBufferView, depth: number): SourceFile {
        const { text, byteLength } = textAndBytes(data);
        const doc = parsePart21(text, this.limits);
        doc.sourceUri = resolvedUri;
        return this.importParsedSource(source, resolvedUri, text, byteLength, depth, doc);
    }

    /**
     * 将已解析的外部文档合并进根文档：缓存源文件、分配无冲突的全局实体编号、登记元数据与外部记录。
     * @param parent 父源文件。
     * @param resolvedUri 目标 URI。
     * @param text 源文本。
     * @param byteLength 源文本的 UTF-8 字节长度。
     * @param depth 递归导入深度。
     * @param doc 已解析的 Part 21 文档。
     */
    private importParsedSource(parent: SourceFile, resolvedUri: string, text: string, byteLength: number, depth: number, doc: StepDocument): SourceFile {
        const key = resolvedUri;
        const existing = this.ensureSourceCached(key);
        if (existing) return existing;
        const source: SourceFile = {
            key,
            uri: resolvedUri,
            baseUrl: resolvedUri,
            doc,
            text,
            depth,
            byteLength,
            isRoot: false,
            entityMap: new Map(),
            anchorsByName: new Map(),
            refByEntity: new Map(),
            refByValue: new Map(),
            refByConstant: new Map(),
            refEntityTargets: new Map(),
            refValueTargets: new Map(),
            refConstantTargets: new Map(),
            rewritesApplied: false
        };
        this.registerMetadata(source);
        // 先分配合并后的实体编号，避免之后解析 anchor/reference 时被提前观察到。
        for (const [origId, entity] of doc.entities) {
            if (this.merged.entities.size >= this.limits.maxEntities) {
                throw new StepError(`STEP 外部资源合并后实体数量超过上限 ${this.limits.maxEntities}（文件 "${resolvedUri}"）。`, {});
            }
            const newId = ++this.nextEntityId;
            source.entityMap.set(origId, newId);
            this.merged.entities.set(newId, entity);
        }
        this.addExternalRecordCounts(parent, source);
        this.addSource(source);
        this.root.externalDocuments.push(doc);
        this.root.externalFiles.push({
            uri: resolvedUri,
            resolvedUri,
            depth,
            byteLength,
            entityCount: doc.entities.size,
            anchorCount: doc.anchors.length,
            referenceCount: doc.references.length,
            signatureCount: doc.rawSignatures.length,
            status: "loaded"
        });
        this.addExternalRecords(doc, source);
        return source;
    }

    /**
     * 累计已导入资源的数量与字节数（父源参数用于保持调用接口一致，当前未使用）。
     * @param parent 父源文件（当前未使用）。
     * @param source 新导入的源文件。
     */
    private addExternalRecordCounts(parent: SourceFile, source: SourceFile): void {
        void parent;
        this.importedBytes += source.byteLength;
        this.resourceCount++;
        void source;
    }

    /**
     * 将外部文档的 anchor 与 REFERENCE 记录追加到根文档的审计列表。
     * @param doc 外部文档。
     * @param source 外部源文件记录。
     */
    private addExternalRecords(doc: StepDocument, source: SourceFile): void {
        for (const anchor of doc.anchors) {
            this.root.externalAnchors.push({ ...anchor, sourceUri: source.uri });
        }
        for (const ref of doc.references) {
            this.root.externalReferences.push({ ...ref, sourceUri: source.uri });
        }
    }

    /**
     * 确保异步解析的目标外部源文件已加载并缓存；超过深度上限时按策略记录缺失。
     * @param source 发起引用的源文件。
     * @param resolvedUri 目标 URI。
     */
    private async ensureTargetSourceAsync(source: SourceFile, resolvedUri: string): Promise<SourceFile | null> {
        const existing = this.ensureSourceCached(resolvedUri);
        if (existing) return existing;
        const depth = source.depth + 1;
        if (depth > this.maxDepth) {
            const target = this.missing(source, resolvedUri, resolvedUri, undefined, `外部资源递归深度超过上限 ${this.maxDepth}`, false);
            return target ? null : null;
        }
        if (this.resourceCount >= this.maxResources) {
            this.missing(source, resolvedUri, resolvedUri, undefined, `外部资源数量超过上限 ${this.maxResources}`, false);
            return null;
        }
        const data = await this.loadFileData(resolvedUri, source);
        if (data === undefined) {
            this.missing(source, resolvedUri, resolvedUri, undefined, "无法解析外部交换结构（未找到资源）", false);
            return null;
        }
        const { byteLength } = textAndBytes(data);
        if (this.importedBytes + byteLength > this.maxTotalBytes) {
            this.missing(source, resolvedUri, resolvedUri, undefined, `外部资源累计字节数超过上限 ${this.maxTotalBytes}`, false);
            return null;
        }
        // 构造解析源之前再次检查解析出的字节（字符串编码可能存在细微差异）。
        try {
            const sourceFile = await this.importExternalAsync(source, resolvedUri, data, depth);
            return sourceFile;
        } catch (error) {
            if (error instanceof StepError) {
                this.addExternalRecord({ uri: resolvedUri, resolvedUri, sourceUri: source.uri || undefined, status: "error", reason: error.message });
                if (this.policy === "error") throw error;
                return null;
            }
            throw error;
        }
    }

    /**
     * 确保同步解析的目标外部源文件已加载并缓存；无法加载时按策略处理并返回 null。
     * @param source 发起引用的源文件。
     * @param resolvedUri 目标 URI。
     * @param lookupUri 实际用于查找的 URI，默认等于 resolvedUri。
     */
    private ensureTargetSourceSync(source: SourceFile, resolvedUri: string, lookupUri = resolvedUri): SourceFile | null {
        const existing = this.ensureSourceCached(resolvedUri);
        if (existing) return existing;
        const depth = source.depth + 1;
        if (depth > this.maxDepth) {
            this.missing(source, resolvedUri, resolvedUri, undefined, `外部资源递归深度超过上限 ${this.maxDepth}`, false);
            return null;
        }
        if (this.resourceCount >= this.maxResources) {
            this.missing(source, resolvedUri, resolvedUri, undefined, `外部资源数量超过上限 ${this.maxResources}`, false);
            return null;
        }
        const syncOptions = {
            format: "step",
            resources: this.options.resources,
            resolveResource: this.options.resolveResource as any,
            baseUrl: source.baseUrl
        };
        let data = lookupResourceSync(lookupUri, syncOptions, source.baseUrl, false);
        if (data === undefined && lookupUri !== resolvedUri) {
            data = lookupResourceSync(resolvedUri, syncOptions, source.baseUrl, false);
        }
        if (data === undefined) {
            this.missing(source, resolvedUri, resolvedUri, undefined, "无法同步解析外部交换结构（未找到资源）", false);
            return null;
        }
        const { byteLength } = textAndBytes(data);
        if (this.importedBytes + byteLength > this.maxTotalBytes) {
            this.missing(source, resolvedUri, resolvedUri, undefined, `外部资源累计字节数超过上限 ${this.maxTotalBytes}`, false);
            return null;
        }
        try {
            return this.importExternalSync(source, resolvedUri, data, depth);
        } catch (error) {
            if (error instanceof StepError) {
                this.addExternalRecord({ uri: resolvedUri, resolvedUri, sourceUri: source.uri || undefined, status: "error", reason: error.message });
                if (this.policy === "error") throw error;
                return null;
            }
            throw error;
        }
    }

    /**
     * 记录一次成功解析的外部资源审计条目。
     * @param source 发起引用的源文件。
     * @param uri 原始 URI。
     * @param resolvedUri 解析后的 URI。
     * @param fragment URI 片段（如有）。
     * @param target 解析得到的目标。
     */
    private recordResolved(source: SourceFile, uri: string, resolvedUri: string, fragment: string | undefined, target: ResolvedTarget): void {
        this.addExternalRecord({
            uri,
            resolvedUri,
            fragment,
            sourceUri: source.uri || undefined,
            status: "resolved",
            resolvedKind: target.kind === "entity" ? "entity" : "value",
            entityId: target.kind === "entity" ? target.entityId : undefined,
            value: target.kind === "value" ? cloneValue(target.value) : undefined
        });
    }

    /**
     * 从解析结果中提取实体编号：实体目标直接返回，实体引用节点取其 id，否则返回 undefined。
     * @param target 解析目标或 null。
     */
    private targetEntityId(target: ResolvedTarget | null): number | undefined {
        if (!target) return undefined;
        if (target.kind === "entity") return target.entityId;
        if (isStepRef(target.value)) return target.value.id;
        return undefined;
    }

    /**
     * 将解析结果转换为 STEP 值：值目标返回克隆值，实体目标返回引用节点，没有目标时返回回退值。
     * @param target 解析目标或 null。
     * @param fallback 无法转换时使用的回退值。
     */
    private targetValue(target: ResolvedTarget | null, fallback: StepValue): StepValue {
        if (!target) return fallback;
        if (target.kind === "value") return cloneValue(target.value);
        return { kind: "ref", id: target.entityId };
    }

    /**
     * 递归解析 anchor 值中内嵌的实体引用、值引用、常量引用与资源引用。
     * @param source 源文件。
     * @param value 待解析的 STEP 值。
     * @param stack 循环检测栈。
     * @param depth 当前递归深度。
     */
    private resolveAnchorItem(source: SourceFile, value: StepValue, stack: Set<string>, depth: number): StepValue {
        if (depth > 64) throw new StepError(`STEP 外部引用解析嵌套过深（文件 "${source.uri}"）。`, {});
        if (Array.isArray(value)) return value.map(v => this.resolveAnchorItem(source, v, stack, depth + 1));
        if (isStepRef(value)) {
            return { kind: "ref", id: this.resolveEntityName(source, value.id, stack) };
        }
        if (isStepValueRef(value)) {
            return cloneValue(this.resolveValueName(source, value.id, stack));
        }
        if (isStepConstantRef(value)) {
            const resolved = this.resolveConstant(source, value.name, stack);
            return resolved === undefined ? value : cloneValue(resolved);
        }
        if (isStepResource(value)) {
            const target = this.resolveUriSyncOrCached(source, value.value, stack, depth);
            return target ? this.targetValue(target, value) : value;
        }
        if (isStepTyped(value)) {
            return { kind: "typed", type: value.type, args: value.args.map(a => this.resolveAnchorItem(source, a, stack, depth + 1)) };
        }
        if (isOmitted(value)) return { kind: "omitted" };
        if (isDerived(value)) return { kind: "derived" };
        return value;
    }

    /**
     * 同步解析 URI 的入口（异步模式下使用预加载阶段已经解析的缓存）；缺失资源按策略处理。
     * @param source 源文件。
     * @param uri 目标 URI。
     * @param stack 循环检测栈。
     * @param depth 递归深度。
     */
    private resolveUriSyncOrCached(source: SourceFile, uri: string, stack: Set<string>, depth: number): ResolvedTarget | null {
        if (this.isAsyncLoader) {
            // 异步模式下，引用可达的所有资源都已预加载；缺失项已在异步阶段解析完毕。
            // 这里再尝试同步查找，作为 data URI 的回退。
            return this.resolveUriCoreSync(source, uri, stack, depth);
        }
        return this.resolveUriCoreSync(source, uri, stack, depth);
    }

    /**
     * 解析外部 URI 的核心流程：拆分片段、加载并缓存源文件、定位 anchor 或实体，并记录解析结果或失败。
     * @param source 源文件。
     * @param uriInput 原始 URI 文本。
     * @param stack 循环检测栈。
     * @param depth 递归深度。
     */
    private resolveUriCoreSync(source: SourceFile, uriInput: string, stack: Set<string>, depth: number): ResolvedTarget | null {
        if (depth > 64) throw new StepError(`STEP 外部引用解析嵌套过深（文件 "${source.uri}"）。`, {});
        const uri = uriInput.trim();
        if (!uri) return this.missing(source, uriInput, uri, undefined, "空资源标识符");
        const { filePart, fragment } = this.splitResource(uri);
        let targetSource = source;
        let resolvedUri = source.uri;
        if (filePart.length > 0) {
            resolvedUri = resolveResourceUrl(source.baseUrl, filePart);
            const sourceDepthLimit = source.depth + 1;
            if (sourceDepthLimit > this.maxDepth) {
                return this.missing(source, uri, resolvedUri, fragment, `外部资源递归深度超过上限 ${this.maxDepth}`);
            }
            const loaded = this.ensureTargetSourceSync(source, resolvedUri, filePart);
            if (!loaded) return this.policy === "keep" ? null : { kind: "value", value: { kind: "omitted" } };
            targetSource = loaded;
        }
        if (fragment === undefined || fragment === "") {
            return this.missing(source, uri, resolvedUri, fragment, "资源 URI 缺少 fragment 标识符（无法定位 anchor/实体/值）");
        }
        const rawFragment = fragment;
        let name: string;
        try { name = decodeURIComponent(fragment); } catch { name = fragment; }
        const key = `${resolvedUri}#${name}`;
        if (this.resolutionStack.has(key) || stack.has(key)) {
            return this.missing(source, uri, resolvedUri, rawFragment, "外部资源解析存在循环引用", true);
        }
        const cached = this.resourceCache.get(key);
        if (cached) {
            this.recordResolved(source, uri, resolvedUri, rawFragment, cached);
            return cached;
        }
        stack.add(key);
        this.resolutionStack.add(key);
        try {
            let target: ResolvedTarget | null = null;
            const anchor = this.lookupAnchorByName(targetSource, name);
            if (anchor) {
                target = this.resolveAnchor(targetSource, anchor.name, stack);
            } else if (/^\d+$/.test(name)) {
                const numeric = Number(name);
                const mapped = targetSource.entityMap.get(numeric);
                if (mapped !== undefined) target = { kind: "entity", entityId: mapped };
                else if (targetSource.refByEntity.has(numeric)) {
                    const entityId = this.resolveReferenceEntity(targetSource, targetSource.refByEntity.get(numeric)!, stack);
                    target = entityId === undefined ? null : { kind: "entity", entityId };
                } else {
                    target = null;
                }
            } else if (targetSource.refByValue.has(Number(name.replace(/^@/, "")))) {
                // 当外部出现名采用值实例语法时，允许形如 @12 的片段。
                const value = this.resolveReferenceValue(targetSource, targetSource.refByValue.get(Number(name.replace(/^@/, "")))!, stack);
                target = { kind: "value", value };
            }
            if (!target) {
                const miss = this.missing(source, uri, resolvedUri, rawFragment, `目标文件 "${resolvedUri}" 中不存在 anchor "${name}"（且不是实体编号）`);
                if (!miss) return null;
                return miss;
            }
            if (target.kind === "entity" || target.kind === "value") {
                this.resourceCache.set(key, target);
                this.recordResolved(source, uri, resolvedUri, rawFragment, target);
            }
            return target;
        } finally {
            stack.delete(key);
            this.resolutionStack.delete(key);
        }
    }

    /**
     * 将指定名称的 anchor 解析为实体或值目标，并缓存解析结果。
     * @param source 源文件。
     * @param name 锚点名称。
     * @param stack 循环检测栈。
     */
    private resolveAnchor(source: SourceFile, name: string, stack: Set<string>): ResolvedTarget {
        const key = `${source.key}|anchor|${name}`;
        const cached = this.anchorCache.get(key);
        if (cached) return cached;
        const anchor = this.lookupAnchorByName(source, name);
        if (!anchor) throw new StepError(`STEP 内部错误: 未找到已登记的 anchor "${name}"。`, {});
        const value = anchor.value;
        let target: ResolvedTarget;
        if (isStepRef(value)) {
            target = { kind: "entity", entityId: this.resolveEntityName(source, value.id, stack) };
        } else if (isStepValueRef(value)) {
            target = { kind: "value", value: cloneValue(this.resolveValueName(source, value.id, stack)) };
        } else if (isStepResource(value)) {
            const resolved = this.resolveUriCoreSync(source, value.value, stack, 0);
            target = resolved ?? (this.policy === "keep"
                ? { kind: "value", value: { kind: "resource", value: value.value } }
                : { kind: "value", value: { kind: "omitted" } });
        } else {
            const resolved = this.resolveAnchorItem(source, value, stack, 0);
            if (isStepRef(resolved) && (isStepConstantRef(value) || isStepResource(value))) {
                target = { kind: "entity", entityId: resolved.id };
            } else {
                target = { kind: "value", value: resolved };
            }
        }
        this.anchorCache.set(key, target);
        return target;
    }

    /**
     * 解析值实例 @id：依次查找已解析目标、本地 REFERENCE 与根文档的 valueInstances，并按策略回退。
     * @param source 源文件。
     * @param id 值实例编号。
     * @param stack 循环检测栈。
     */
    private resolveValueName(source: SourceFile, id: number, stack: Set<string>): StepValue {
        if (source.refValueTargets.has(id)) return cloneValue(source.refValueTargets.get(id)!);
        const ref = source.refByValue.get(id);
        if (ref) return cloneValue(this.resolveReferenceValue(source, ref, stack));
        if (source.isRoot && this.merged.valueInstances.has(id)) {
            return cloneValue(this.merged.valueInstances.get(id)!);
        }
        const fallback: StepValue = { kind: "omitted" };
        if (this.policy === "error") {
            throw new StepError(`STEP 值实例 @${id} 未定义或无法解析（文件 "${source.uri}"）。`, {});
        }
        this.addExternalRecord({
            uri: `@${id}`, resolvedUri: source.uri, sourceUri: source.uri || undefined,
            status: this.policy === "keep" ? "skipped" : "null",
            reason: `值实例 @${id} 未定义`
        });
        return this.policy === "keep" ? { kind: "value-ref", id } : fallback;
    }

    /**
     * 解析值 REFERENCE 的目标值；资源缺失时按策略保留 value-ref 或回退为 omitted。
     * @param source 源文件。
     * @param ref REFERENCE 记录。
     * @param stack 循环检测栈。
     */
    private resolveReferenceValue(source: SourceFile, ref: StepReference, stack: Set<string>): StepValue {
        if (ref.id === undefined) throw new StepError(`STEP REFERENCE ${ref.name} 缺少 value id。`, {});
        if (source.refValueTargets.has(ref.id)) return cloneValue(source.refValueTargets.get(ref.id)!);
        const target = this.resolveUriCoreSync(source, ref.resource, stack, 0);
        let value: StepValue;
        if (!target) {
            value = this.policy === "keep" ? { kind: "value-ref", id: ref.id } : { kind: "omitted" };
        } else if (target.kind === "value") {
            value = cloneValue(target.value);
        } else if (target.kind === "entity") {
            throw new StepError(`STEP REFERENCE ${ref.name} 期望值资源，但 <${ref.resource}> 解析为实体 #${target.entityId}。`, {});
        } else {
            value = { kind: "omitted" };
        }
        source.refValueTargets.set(ref.id, value);
        return cloneValue(value);
    }

    /**
     * 解析 EXPRESS 常量引用：查找缓存、本地 REFERENCE 与根文档的 constants，并按策略回退。
     * @param source 源文件。
     * @param name 常量名（含 @ 前缀）。
     * @param stack 循环检测栈。
     */
    private resolveConstant(source: SourceFile, name: string, stack: Set<string>): StepValue | undefined {
        if (source.refConstantTargets.has(name)) return cloneValue(source.refConstantTargets.get(name)!);
        const ref = source.refByConstant.get(name);
        if (!ref) {
            if (source.isRoot && this.merged.constants.has(name)) return cloneValue(this.merged.constants.get(name)!);
            if (this.policy === "error") {
                throw new StepError(`STEP EXPRESS 常量引用 ${name} 未通过 REFERENCE 解析（文件 "${source.uri}"）。`, {});
            }
            this.addExternalRecord({
                uri: name, resolvedUri: source.uri, sourceUri: source.uri || undefined,
                status: this.policy === "keep" ? "skipped" : "null",
                reason: `常量 ${name} 未定义`
            });
            return this.policy === "keep" ? undefined : { kind: "omitted" };
        }
        const target = this.resolveUriCoreSync(source, ref.resource, stack, 0);
        let value: StepValue;
        if (!target) value = this.policy === "keep" ? { kind: "const-ref", name } : { kind: "omitted" };
        else value = this.targetValue(target, { kind: "omitted" });
        source.refConstantTargets.set(name, value);
        return cloneValue(value);
    }

    /**
     * 将源文件内的实体编号解析为合并后的全局实体编号（包括经 REFERENCE 的别名）。
     * @param source 源文件。
     * @param originalId 源文件内的实体编号。
     * @param stack 循环检测栈。
     */
    private resolveEntityName(source: SourceFile, originalId: number, stack: Set<string>): number {
        const direct = source.entityMap.get(originalId);
        if (direct !== undefined) return direct;
        const ref = source.refByEntity.get(originalId);
        if (ref) {
            const resolved = this.resolveReferenceEntity(source, ref, stack);
            if (resolved !== undefined) return resolved;
            throw new StepError(`STEP 外部引用: 文件 "${source.uri || "<root>"}" 的实体引用 #${originalId} 解析为空（null_value $），无法作为实体使用。`, { entityId: originalId });
        }
        throw new StepError(`STEP 外部引用: 文件 "${source.uri || "<root>"}" 引用了不存在的实体 #${originalId}。`, { entityId: originalId });
    }

    /**
     * 解析实体 REFERENCE 的目标实体编号；空值策略下无法解析时返回 undefined。
     * @param source 源文件。
     * @param ref REFERENCE 记录。
     * @param stack 循环检测栈。
     */
    private resolveReferenceEntity(source: SourceFile, ref: StepReference, stack: Set<string>): number | undefined {
        if (ref.id === undefined) throw new StepError(`STEP REFERENCE ${ref.name} 缺少 entity id。`, {});
        const existing = source.refEntityTargets.get(ref.id);
        if (existing !== undefined) return existing;
        const target = this.resolveUriCoreSync(source, ref.resource, stack, 0);
        if (!target || target.kind !== "entity") {
            const valueId = this.targetEntityId(target);
            if (valueId !== undefined) {
                source.refEntityTargets.set(ref.id, valueId);
                return valueId;
            }
            const msg = target && target.kind === "value"
                ? `REFERENCE ${ref.name} 期望实体资源，但 <${ref.resource}> 解析为值/null。`
                : `REFERENCE ${ref.name} 的资源 <${ref.resource}> 无法解析为实体。`;
            if (this.policy === "null") {
                // ISO 10303-21 §10：未解析的引用产生 null_value（"$"）。
                // 保留审计记录；若 DATA 参数仍使用该别名且需要实体，下游会在对应上下文中报告。

                return undefined;
            }
            throw new StepError(`STEP ${msg}${this.policy === "keep" ? "（policy=keep 保留值符号，但实体引用必须可解析）" : ""}`, { entityId: ref.id });
        }
        source.refEntityTargets.set(ref.id, target.entityId);
        return target.entityId;
    }

    /**
     * 递归重写 STEP 值中的实体引用、值引用、常量引用与资源引用，使其指向合并后的全局目标。
     * @param source 源文件。
     * @param value 待重写的 STEP 值。
     * @param stack 循环检测栈。
     * @param depth 当前递归深度（防止过深嵌套）。
     */
    private rewriteValue(source: SourceFile, value: StepValue, stack: Set<string>, depth = 0): StepValue {
        if (depth > 128) throw new StepError(`STEP 外部引用重写嵌套过深（文件 "${source.uri}"）。`, {});
        if (Array.isArray(value)) return value.map(v => this.rewriteValue(source, v, stack, depth + 1));
        if (isStepRef(value)) {
            return { kind: "ref", id: this.resolveEntityName(source, value.id, stack) };
        }
        if (isStepValueRef(value)) {
            const resolved = this.resolveValueName(source, value.id, stack);
            if (isStepValueRef(resolved)) return resolved;
            return this.rewriteValue(source, resolved, stack, depth + 1);
        }
        if (isStepConstantRef(value)) {
            const resolved = this.resolveConstant(source, value.name, stack);
            if (resolved === undefined) return value;
            return this.rewriteValue(source, resolved, stack, depth + 1);
        }
        if (isStepResource(value)) {
            const target = this.resolveUriCoreSync(source, value.value, stack, 0);
            if (!target) return value;
            const rewritten = this.rewriteValue(source, this.targetValue(target, value), stack, depth + 1);
            return rewritten;
        }
        if (isStepTyped(value)) {
            return { kind: "typed", type: value.type, args: value.args.map(a => this.rewriteValue(source, a, stack, depth + 1)) };
        }
        return value;
    }

    /**
     * 重写实体的全部参数，并赋予合并后的目标实体编号。
     * @param source 源文件。
     * @param entity 源实体。
     * @param targetId 合并后的实体编号。
     */
    private rewriteEntity(source: SourceFile, entity: StepEntity, targetId: number): StepEntity {
        const parts = entity.parts.map(part => ({
            type: part.type,
            args: part.args.map(arg => this.rewriteValue(source, arg, new Set()))
        }));
        if (entity.isComplex) {
            return { id: targetId, type: "", args: [], parts, isComplex: true };
        }
        return { id: targetId, type: entity.type, args: parts[0]?.args ?? [], parts, isComplex: false };
    }

    /** 按队列逐个源文件重写实体参数；已重写标记可防止重入时重复处理。 */
    private rewritePending(): void {
        while (this.pendingRewrite.length > 0) {
            const source = this.pendingRewrite.shift()!;
            if (source.rewritesApplied) continue;
            for (const origId of source.entityMap.keys()) {
                const entity = source.doc.entities.get(origId);
                if (!entity) continue;
                source.rewritesApplied = true; // 在可能重入的递归资源查找前设置保护
                const targetId = source.isRoot ? origId : source.entityMap.get(origId)!;
                const rewritten = this.rewriteEntity(source, entity, targetId);
                this.merged.entities.set(targetId, rewritten);
            }
            source.rewritesApplied = true;
        }
    }

    /**
     * 解析源文件中全部 REFERENCE 条目，并写入别名与目标映射。
     * @param source 源文件。
     */
    private resolveAllReferences(source: SourceFile): void {
        for (const ref of source.doc.references) {
            if (ref.kind === "entity" && ref.id !== undefined) {
                const target = this.resolveReferenceEntity(source, ref, new Set());
                if (target !== undefined) {
                    if (source.isRoot) this.merged.entityAliases.set(ref.id, target);
                    else source.refEntityTargets.set(ref.id, target);
                }
            } else if (ref.kind === "value" && ref.id !== undefined) {
                const value = this.resolveReferenceValue(source, ref, new Set());
                if (source.isRoot) this.merged.valueInstances.set(ref.id, cloneValue(value));
                else source.refValueTargets.set(ref.id, cloneValue(value));
            } else if (ref.kind === "constant" && ref.constant !== undefined) {
                const value = this.resolveConstant(source, ref.constant, new Set());
                if (value === undefined) continue;
                if (source.isRoot) this.merged.constants.set(ref.constant, cloneValue(value));
                else source.refConstantTargets.set(ref.constant, cloneValue(value));
            }
        }
    }

    /**
     * 解析源文件中全部 ANCHOR 条目的值与标签，并更新根文档的 anchor 记录。
     * @param source 源文件。
     */
    private resolveAllAnchors(source: SourceFile): void {
        for (const anchor of source.doc.anchors) {
            const resolvedValue = this.resolveAnchorItem(source, anchor.value, new Set(), 0);
            const tags: { [name: string]: StepValue } = {};
            for (const [key, tagValue] of Object.entries(anchor.tags)) {
                tags[key] = this.resolveAnchorItem(source, tagValue, new Set(), 0);
            }
            const resolvedAnchor: StepAnchor = { name: anchor.name, value: resolvedValue, tags };
            if (source.isRoot) {
                this.merged.resolvedAnchors.push({ ...resolvedAnchor, sourceUri: source.uri || undefined });
            } else {
                const idx = this.merged.externalAnchors.findIndex(a => a.sourceUri === source.uri && a.name === anchor.name);
                if (idx >= 0) this.merged.externalAnchors[idx] = { ...resolvedAnchor, sourceUri: source.uri };
                this.merged.resolvedAnchors.push({ ...resolvedAnchor, sourceUri: source.uri });
            }
        }
    }

    /** 同步执行外部资源解析全流程：解析 REFERENCE、重写实体参数、解析 ANCHOR，并处理新导入文件的引用。 */
    public runSync(): void {
        this.isAsyncLoader = false;
        const root = this.makeRootSource();
        this.resolveAllReferences(root);
        this.rewritePending();
        this.resolveAllAnchors(root);
        // 确保所有新导入文件的引用都被解析并重写（重写过程中遇到的资源
        // 可能已拉入更多源文件）。
        for (const source of [...this.allSources]) {
            if (source.isRoot) continue;
            this.resolveAllReferences(source);
        }
        this.rewritePending();
        for (const source of [...this.allSources]) {
            if (source.isRoot) continue;
            this.resolveAllAnchors(source);
        }
    }

    /** 异步执行外部资源解析：先递归预加载所有可达外部 URI，再执行与同步一致的引用解析、重写与 anchor 解析流程。 */
    public async runAsync(): Promise<void> {
        this.isAsyncLoader = true;
        const root = this.makeRootSource();
        // 预加载从本文件及其传递引用可达的每个外部 URI，
        // 使同步的重写/物化流程能够确定性地执行。
        await this.preloadSource(root, new Set());
        this.resolveAllReferences(root);
        this.rewritePending();
        this.resolveAllAnchors(root);
        for (const source of [...this.allSources]) {
            if (source.isRoot) continue;
            this.resolveAllReferences(source);
        }
        this.rewritePending();
        for (const source of [...this.allSources]) {
            if (source.isRoot) continue;
            this.resolveAllAnchors(source);
        }
    }

    /**
     * 递归预加载源文件引用、anchor 与实体参数中可达的外部 URI，并遵守深度、数量和累计字节上限。
     * @param source 待预加载的源文件。
     * @param visiting 当前预加载路径上的 URI 集合，用于避免循环。
     */
    private async preloadSource(source: SourceFile, visiting: Set<string>): Promise<void> {
        const uris: string[] = [];
        for (const ref of source.doc.references) uris.push(ref.resource);
        const collect =
            /**
             * 收集 STEP 值（含类型化参数内部的嵌套参数）中出现的资源 URI。
             * @param value 待扫描的 STEP 值。
             */
            (value: StepValue): void => {
            if (Array.isArray(value)) { for (const v of value) collect(v); return; }
            if (isStepResource(value)) uris.push(value.value);
            else if (isStepTyped(value)) { for (const a of value.args) collect(a); }
        };
        for (const anchor of source.doc.anchors) {
            collect(anchor.value);
            for (const tag of Object.values(anchor.tags)) collect(tag);
        }
        for (const entity of source.doc.entities.values()) {
            for (const part of entity.parts) for (const arg of part.args) collect(arg);
        }
        for (const rawUri of uris) {
            const uri = rawUri.trim();
            if (!uri || isDataUri(uri)) continue;
            const { filePart, fragment } = this.splitResource(uri);
            if (!filePart) continue;
            const resolvedUri = resolveResourceUrl(source.baseUrl, filePart);
            if (visiting.has(resolvedUri)) continue;
            if (this.ensureSourceCached(resolvedUri)) continue;
            const depth = source.depth + 1;
            if (depth > this.maxDepth) {
                this.missing(source, rawUri, resolvedUri, fragment, `外部资源递归深度超过上限 ${this.maxDepth}`);
                continue;
            }
            if (this.resourceCount >= this.maxResources) {
                this.missing(source, rawUri, resolvedUri, fragment, `外部资源数量超过上限 ${this.maxResources}`);
                continue;
            }
            let data: string | ArrayBuffer | ArrayBufferView | undefined;
            try {
                data = await this.loadFileData(resolvedUri, source, filePart);
            } catch (error) {
                if (this.options.signal?.aborted) throw error;
                this.addExternalRecord({
                    uri: rawUri, resolvedUri, fragment, sourceUri: source.uri || undefined,
                    status: "error", reason: error instanceof Error ? error.message : String(error)
                });
                if (this.policy === "error") {
                    if (error instanceof StepError) throw error;
                    throw new StepError(`STEP 外部资源加载失败: <${rawUri}> (resolved="${resolvedUri}"): ${error instanceof Error ? error.message : String(error)}。`, {});
                }
                continue;
            }
            if (data === undefined) {
                this.missing(source, rawUri, resolvedUri, fragment, "无法异步加载外部交换结构（未找到资源）");
                continue;
            }
            const { byteLength } = textAndBytes(data);
            if (this.importedBytes + byteLength > this.maxTotalBytes) {
                this.missing(source, rawUri, resolvedUri, fragment, `外部资源累计字节数超过上限 ${this.maxTotalBytes}`);
                continue;
            }
            let loaded: SourceFile | null;
            try {
                loaded = await this.importExternalAsync(source, resolvedUri, data, depth);
            } catch (error) {
                if (error instanceof StepError && this.policy !== "error") {
                    this.addExternalRecord({ uri: rawUri, resolvedUri, fragment, sourceUri: source.uri || undefined, status: "error", reason: error.message });
                    continue;
                }
                throw error;
            }
            if (!loaded) continue;
            visiting.add(resolvedUri);
            await this.preloadSource(loaded, visiting);
            visiting.delete(resolvedUri);
        }
    }
}

/**
 * 同步解析并合并 STEP 文档中的 edition 3 外部资源引用（ANCHOR、REFERENCE、值与常量）。
 * @param doc 根文档。
 * @param sourceText 根交换结构文本。
 * @param limits Part 21 解析限制。
 * @param options 外部资源解析选项。
 */
export function resolveStepExternalResourcesSync(
    doc: StepDocument,
    sourceText: string,
    limits: StepParseLimits,
    options: StepExternalResolverOptions
): void {
    new ExternalResolver(doc, sourceText, limits, options).runSync();
}

/**
 * 异步解析并合并 STEP 文档中的 edition 3 外部资源引用（ANCHOR、REFERENCE、值与常量）。
 * @param doc 根文档。
 * @param sourceText 根交换结构文本。
 * @param limits Part 21 解析限制。
 * @param options 外部资源解析选项。
 */
export async function resolveStepExternalResources(
    doc: StepDocument,
    sourceText: string,
    limits: StepParseLimits,
    options: StepExternalResolverOptions
): Promise<void> {
    await new ExternalResolver(doc, sourceText, limits, options).runAsync();
}

/**
 * 判断调用方是否显式提供了同步解析器或非空资源表。
 * @param options 外部资源解析选项。
 */
export function hasStepSyncExternalResolver(options: StepExternalResolverOptions): boolean {
    return typeof options.resolveResource === "function" ||
        (!!options.resources && Object.keys(options.resources).length > 0);
}
