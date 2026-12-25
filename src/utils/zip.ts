/**
 * 基于 @jyostudio/io ZipArchive 的轻量只读 ZIP 访问层，用于 3MF 与 USDZ。
 * 提供路径规范化、OPC 关系目标解析与便捷的整条目读取。
 */
import { ZipFile, type ZipArchive, type ZipArchiveEntry } from "@jyostudio/io";
import { decodeText, toUint8Array } from "./binary.js";

/**
 * 规范化 ZIP 内部路径：统一斜杠、去前导斜杠、折叠 . 与 ..，保留大小写。
 * @param input 原始 ZIP 内部路径。
 * @returns 规范化后的相对路径。
 */
export function normalizeZipPath(input: string): string {
    // ZIP/OPC 内部 part 名可合法包含 # 与 ?（常以 %23/%3F 编码）；这里只做路径分隔符与 . / .. 规范化。
    const unified = input.replace(/\\/g, "/");
    const parts: string[] = [];
    for (const segment of unified.split("/")) {
        if (!segment || segment === ".") continue;
        if (segment === "..") {
            if (parts.length > 0) parts.pop();
            continue;
        }
        parts.push(segment);
    }
    return parts.join("/");
}

/**
 * 解析 OPC 关系目标对应的绝对 part 名。
 * sourcePart 既可传关系源 part（如 `3D/model.model`），也可传关系文件本身
 * （如 `_rels/.rels` 或 `3D/_rels/model.model.rels`）。
 * @param sourcePart 关系源 part 或其 .rels 文件路径。
 * @param target 关系目标引用（可包含相对路径与百分号转义）。
 * @returns 规范化后的绝对 part 名（不含前导斜杠）。
 */
export function resolveOpcTarget(sourcePart: string, target: string): string {
    let decoded = target;
    try { decoded = decodeURIComponent(target); } catch { /* 保留原始值 */ }
    if (decoded.startsWith("/")) return normalizeZipPath(decoded);
    const normalizedSource = normalizeZipPath(sourcePart);
    let dir: string;
    if (normalizedSource === "_rels/.rels") {
        // 包级关系文件：以包根为基准。
        dir = "";
    } else {
        const relMatch = /^(.*)\/_rels\/[^/]+\.rels$/.exec(normalizedSource);
        if (relMatch) dir = relMatch[1];
        else dir = normalizedSource.split("/").slice(0, -1).join("/");
    }
    return normalizeZipPath(dir ? `${dir}/${decoded}` : decoded);
}

/** ZIP 条目摘要。 */
export interface ZipEntrySummary {
    /** 规范化后的条目路径。 */
    name: string;
    /** 解压后的字节数。 */
    length: number;
    /** 压缩后的字节数。 */
    compressedLength: number;
    /** 是否为目录条目（此摘要列表只含非目录条目）。 */
    isDirectory: boolean;
    /** ZIP 压缩方法编号（0 为 stored，8 为 deflate）。 */
    compressionMethod: number;
}

/** 只读 ZIP 读取器。 */
export class ZipReader {
    /** 底层只读 ZIP 归档。 */
    public readonly archive: ZipArchive;
    /** 归档内的全部条目（含目录条目）。 */
    private readonly entries: ZipArchiveEntry[];
    /** 按规范化路径精确查找的条目表（不含目录）。 */
    private readonly exact = new Map<string, ZipArchiveEntry>();
    /** 按小写规范化路径查找的回退表（同一路径首次出现的条目优先）。 */
    private readonly lower = new Map<string, ZipArchiveEntry>();
    /** 单个条目解压后允许的最大字节数。 */
    private readonly maxEntryBytes: number;
    /** 是否已经关闭底层归档。 */
    private closed = false;

    /**
     * 打开 ZIP 数据并建立条目索引。
     * @param data ZIP 文件字节。
     * @param options 读取限制；maxEntryBytes 为单条目解压上限，默认 512 MiB。
     */
    constructor(data: Uint8Array | ArrayBuffer | ArrayBufferView, options: {
        /** 单个条目解压后允许的最大字节数，默认 512 MiB。 */
        maxEntryBytes?: number;
    } = {}) {
        this.maxEntryBytes = options.maxEntryBytes ?? 512 * 1024 * 1024;
        this.archive = ZipFile.openRead(toUint8Array(data));
        this.entries = this.archive.entries;
        for (const entry of this.entries) {
            const key = normalizeZipPath(entry.fullName);
            if (!entry.isDirectory) {
                this.exact.set(key, entry);
                const lowerKey = key.toLowerCase();
                if (!this.lower.has(lowerKey)) this.lower.set(lowerKey, entry);
            }
        }
    }

    /**
     * 获取条目总数（含目录条目）。
     * @returns 归档中的条目数量。
     */
    public get length(): number { return this.entries.length; }

    /**
     * 列出全部非目录条目摘要。
     * @returns 非目录条目的摘要数组。
     */
    public list(): ZipEntrySummary[] {
        return this.entries
            .filter(entry => !entry.isDirectory)
            .map(entry => ({
                name: normalizeZipPath(entry.fullName),
                length: entry.length,
                compressedLength: entry.compressedLength,
                isDirectory: entry.isDirectory,
                compressionMethod: entry.compressionMethod
            }));
    }

    /**
     * 判断条目是否存在（规范化路径 + 大小写不敏感回退）。
     * @param name 条目路径。
     * @returns 是否存在该条目。
     */
    public has(name: string): boolean {
        return this.lookup(name) !== undefined;
    }

    /**
     * 查找条目，先按规范化路径精确匹配，再按小写路径回退匹配。
     * @param name 条目路径。
     * @returns 找到的条目元数据；不存在时返回 undefined。
     */
    public lookup(name: string): ZipArchiveEntry | undefined {
        const key = normalizeZipPath(name);
        return this.exact.get(key) ?? this.lower.get(key.toLowerCase());
    }

    /**
     * 读取整个条目为 Uint8Array，并检查解压大小上限。
     * @param name 条目路径。
     * @returns 条目解压后的完整字节。
     */
    public read(name: string): Uint8Array {
        const entry = this.lookup(name);
        if (!entry) throw new Error(`ZIP 中不存在条目: ${name}`);
        if (entry.length > this.maxEntryBytes) {
            throw new RangeError(`ZIP 条目 ${entry.fullName} 解压后大小 ${entry.length} 超过限制 ${this.maxEntryBytes}。`);
        }
        const stream = entry.open();
        const expectedLength = entry.length;
        const out = new Uint8Array(expectedLength);
        let total = 0;
        let chunks: Uint8Array[] | undefined;
        try {
            while (total < expectedLength) {
                const count = stream.read(out, total, expectedLength - total);
                if (count <= 0) break;
                total += count;
            }
            // 绝大多数条目在中央目录中声明了精确解压长度：直接读入最终缓冲区，
            // 不产生 64 KiB 分块临时数组与二次拼接。仅在实际数据长于声明时回退到分块收集，
            // 保持原实现对长度异常条目的读取与上限检查行为。
            const probe = new Uint8Array(1);
            const firstExtra = stream.read(probe, 0, 1);
            if (firstExtra > 0) {
                total += firstExtra;
                if (total > this.maxEntryBytes) {
                    throw new RangeError(`ZIP 条目 ${entry.fullName} 解压后数据超过限制 ${this.maxEntryBytes}。`);
                }
                chunks = [probe.slice(0, firstExtra)];
                const chunkSize = 64 * 1024;
                const buffer = new Uint8Array(chunkSize);
                while (true) {
                    const count = stream.read(buffer, 0, chunkSize);
                    if (count <= 0) break;
                    chunks.push(buffer.slice(0, count));
                    total += count;
                    if (total > this.maxEntryBytes) {
                        throw new RangeError(`ZIP 条目 ${entry.fullName} 解压后数据超过限制 ${this.maxEntryBytes}。`);
                    }
                }
            }
        } finally {
            try { stream.close(); } catch { /* 忽略流关闭错误 */ }
        }
        if (!chunks && total === expectedLength) return out;
        const result = new Uint8Array(total);
        let offset = 0;
        if (total > 0 && expectedLength > 0) {
            const initialLength = Math.min(total, expectedLength);
            result.set(out.subarray(0, initialLength), 0);
            offset = initialLength;
        }
        if (chunks) {
            for (const chunk of chunks) {
                result.set(chunk, offset);
                offset += chunk.length;
            }
        }
        return result;
    }

    /**
     * 读取条目并自动按 BOM 解码为文本。
     * @param name 条目路径。
     * @returns 解码后的文本。
     */
    public readText(name: string): string {
        return decodeText(this.read(name));
    }

    /**
     * 读取候选列表中第一个存在的条目。
     * @param candidates 候选条目路径，按顺序尝试。
     * @returns 匹配条目的规范化名称与内容；均不存在时返回 undefined。
     */
    public readFirst(candidates: string[]): {
        /** 匹配条目的规范化路径。 */
        name: string;
        /** 条目解压后的字节。 */
        data: Uint8Array;
    } | undefined {
        for (const candidate of candidates) {
            const entry = this.lookup(candidate);
            if (entry) {
                const normalized = normalizeZipPath(entry.fullName);
                return { name: normalized, data: this.read(normalized) };
            }
        }
        return undefined;
    }

    /** 关闭底层归档。 */
    public close(): void {
        if (this.closed) return;
        this.closed = true;
        try { this.archive.close(); } catch { /* 忽略关闭错误 */ }
    }
}
