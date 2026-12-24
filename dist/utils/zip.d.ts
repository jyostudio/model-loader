/**
 * 基于 @jyostudio/io ZipArchive 的轻量只读 ZIP 访问层，用于 3MF 与 USDZ。
 * 提供路径规范化、OPC 关系目标解析与便捷的整条目读取。
 */
import { type ZipArchive, type ZipArchiveEntry } from "@jyostudio/io";
/**
 * 规范化 ZIP 内部路径：统一斜杠、去前导斜杠、折叠 . 与 ..，保留大小写。
 * @param input 原始 ZIP 内部路径。
 * @returns 规范化后的相对路径。
 */
export declare function normalizeZipPath(input: string): string;
/**
 * 解析 OPC 关系目标对应的绝对 part 名。
 * sourcePart 既可传关系源 part（如 `3D/model.model`），也可传关系文件本身
 * （如 `_rels/.rels` 或 `3D/_rels/model.model.rels`）。
 * @param sourcePart 关系源 part 或其 .rels 文件路径。
 * @param target 关系目标引用（可包含相对路径与百分号转义）。
 * @returns 规范化后的绝对 part 名（不含前导斜杠）。
 */
export declare function resolveOpcTarget(sourcePart: string, target: string): string;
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
export declare class ZipReader {
    /** 底层只读 ZIP 归档。 */
    readonly archive: ZipArchive;
    /** 归档内的全部条目（含目录条目）。 */
    private readonly entries;
    /** 按规范化路径精确查找的条目表（不含目录）。 */
    private readonly exact;
    /** 按小写规范化路径查找的回退表（同一路径首次出现的条目优先）。 */
    private readonly lower;
    /** 单个条目解压后允许的最大字节数。 */
    private readonly maxEntryBytes;
    /** 是否已经关闭底层归档。 */
    private closed;
    /**
     * 打开 ZIP 数据并建立条目索引。
     * @param data ZIP 文件字节。
     * @param options 读取限制；maxEntryBytes 为单条目解压上限，默认 512 MiB。
     */
    constructor(data: Uint8Array | ArrayBuffer | ArrayBufferView, options?: {
        /** 单个条目解压后允许的最大字节数，默认 512 MiB。 */
        maxEntryBytes?: number;
    });
    /**
     * 获取条目总数（含目录条目）。
     * @returns 归档中的条目数量。
     */
    get length(): number;
    /**
     * 列出全部非目录条目摘要。
     * @returns 非目录条目的摘要数组。
     */
    list(): ZipEntrySummary[];
    /**
     * 判断条目是否存在（规范化路径 + 大小写不敏感回退）。
     * @param name 条目路径。
     * @returns 是否存在该条目。
     */
    has(name: string): boolean;
    /**
     * 查找条目，先按规范化路径精确匹配，再按小写路径回退匹配。
     * @param name 条目路径。
     * @returns 找到的条目元数据；不存在时返回 undefined。
     */
    lookup(name: string): ZipArchiveEntry | undefined;
    /**
     * 读取整个条目为 Uint8Array，并检查解压大小上限。
     * @param name 条目路径。
     * @returns 条目解压后的完整字节。
     */
    read(name: string): Uint8Array;
    /**
     * 读取条目并自动按 BOM 解码为文本。
     * @param name 条目路径。
     * @returns 解码后的文本。
     */
    readText(name: string): string;
    /**
     * 读取候选列表中第一个存在的条目。
     * @param candidates 候选条目路径，按顺序尝试。
     * @returns 匹配条目的规范化名称与内容；均不存在时返回 undefined。
     */
    readFirst(candidates: string[]): {
        /** 匹配条目的规范化路径。 */
        name: string;
        /** 条目解压后的字节。 */
        data: Uint8Array;
    } | undefined;
    /** 关闭底层归档。 */
    close(): void;
}
