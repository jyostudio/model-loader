/**
 * 3MF 专用 ZIP 读取器（位于 three-mf 目录内，不修改共享 utils/zip）。
 *
 * 与共享 ZipReader 接口兼容，并额外支持加密 ZIP 条目：
 * 通过 @jyostudio/io 的 ZipArchiveEntry.open(password) 支持 ZipCrypto、WinZip AES (AE-1/AE-2)
 * 与 ZIP 强加密条目；密码候选来自 options.password / options.passwords / options.secureContentKey。
 * 缺少密码、密码错误或认证失败时抛出明确错误，不静默返回损坏数据。
 */
import { type ZipArchive, type ZipArchiveEntry, type ZipPassword } from "@jyostudio/io";
export interface ThreeMFZipEntrySummary {
    /** 规范化后的包内条目路径。 */
    name: string;
    /** 解压后的声明长度（字节）。 */
    length: number;
    /** 压缩数据长度（字节）。 */
    compressedLength: number;
    /** 是否为目录条目。 */
    isDirectory: boolean;
    /** ZIP 压缩方法编号。 */
    compressionMethod: number;
    /** 是否使用 ZIP 层加密。 */
    encrypted: boolean;
    /** 加密方式名称（如 ZipCrypto、AES）。 */
    encryption: string;
}
export declare class ThreeMFZipReader {
    /** 底层 `@jyostudio/io` ZIP 归档对象。 */
    readonly archive: ZipArchive;
    /** 归档中的全部原始条目。 */
    private readonly entries;
    /** 按规范化路径精确索引的条目映射。 */
    private readonly exact;
    /** 按小写路径索引的条目映射（大小写不敏感回退查找）。 */
    private readonly lower;
    /** 单个条目允许解压的最大字节数。 */
    private readonly maxEntryBytes;
    /** 解密加密条目时依次尝试的密码列表。 */
    private readonly passwords;
    /** 已解压条目内容的缓存。 */
    private readonly cache;
    /** 读取器是否已关闭。 */
    private closed;
    /**
     * 打开 3MF ZIP 归档并建立路径索引。
     * @param data ZIP 二进制数据（Uint8Array、ArrayBuffer 或视图）。
     * @param [options] 读取限制与密码候选（可选）。
     */
    constructor(data: Uint8Array | ArrayBuffer | ArrayBufferView, options?: {
        /** 单个条目解压后的最大字节数（默认 512 MiB）。 */
        maxEntryBytes?: number;
        /** 解密 ZIP 加密条目的候选密码。 */
        passwords?: ZipPassword[];
    });
    /**
     * 归档中的条目总数（含目录）。
     */
    get length(): number;
    /**
     * 列出非目录条目的摘要信息。
     * @returns 条目摘要数组。
     */
    list(): ThreeMFZipEntrySummary[];
    /**
     * 判断指定路径的条目是否存在。
     * @param name 条目路径。
     * @returns 存在时返回 true。
     */
    has(name: string): boolean;
    /**
     * 按路径查找条目，找不到精确匹配时回退为不区分大小写。
     * @param name 条目路径。
     * @returns 匹配的条目；不存在时返回 undefined。
     */
    lookup(name: string): ZipArchiveEntry | undefined;
    /**
     * 从条目流读取全部解压字节并校验长度限制。
     * @param entry 待读取的条目。
     * @param [password] 可选密码（用于加密条目）。
     * @returns 解压后的条目字节。
     */
    private readStream;
    /**
     * 读取整个条目为 Uint8Array（必要时尝试密码候选解密并解压）。
     * @param name 要读取的条目路径（允许大小写差异）。
     */
    private readEntry;
    /**
     * 读取整个条目（返回独立副本，调用方可安全修改）。
     * @param name 要读取的条目路径（允许大小写差异）。
     * @returns 条目解压后的独立字节副本。
     */
    read(name: string): Uint8Array;
    /**
     * 仅供加载器内部读取条目：直接返回缓存/解压结果，不额外复制（调用方必须只读）。
     * @param name 要读取的条目路径（允许大小写差异）。
     * @returns 只读约定的条目字节视图/数组。
     */
    readView(name: string): Uint8Array;
    /**
     * 读取条目并解码为文本。
     * @param name 条目路径。
     * @returns 解码后的文本。
     */
    readText(name: string): string;
    /**
     * 按候选路径顺序查找并读取第一个存在的条目。
     * @param candidates 候选路径列表，按优先级排列。
     * @returns 包含实际路径与字节的对象；均不存在时返回 undefined。
     */
    readFirst(candidates: string[]): {
        /** 实际命中的规范化条目路径。 */
        name: string;
        /** 读取到的条目字节。 */
        data: Uint8Array;
    } | undefined;
    /**
     * 关闭归档并清空缓存；重复调用无副作用。
     */
    close(): void;
}
