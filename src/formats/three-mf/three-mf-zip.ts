/**
 * 3MF 专用 ZIP 读取器（位于 three-mf 目录内，不修改共享 utils/zip）。
 *
 * 与共享 ZipReader 接口兼容，并额外支持加密 ZIP 条目：
 * 通过 @jyostudio/io 的 ZipArchiveEntry.open(password) 支持 ZipCrypto、WinZip AES (AE-1/AE-2)
 * 与 ZIP 强加密条目；密码候选来自 options.password / options.passwords / options.secureContentKey。
 * 缺少密码、密码错误或认证失败时抛出明确错误，不静默返回损坏数据。
 */
import { ZipFile, type ZipArchive, type ZipArchiveEntry, type ZipPassword } from "@jyostudio/io";
import { decodeText, toUint8Array } from "../../utils/binary.js";
import { normalizeZipPath } from "../../utils/zip.js";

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

export class ThreeMFZipReader {
    /** 底层 `@jyostudio/io` ZIP 归档对象。 */
    public readonly archive: ZipArchive;
    /** 归档中的全部原始条目。 */
    private readonly entries: ZipArchiveEntry[];
    /** 按规范化路径精确索引的条目映射。 */
    private readonly exact = new Map<string, ZipArchiveEntry>();
    /** 按小写路径索引的条目映射（大小写不敏感回退查找）。 */
    private readonly lower = new Map<string, ZipArchiveEntry>();
    /** 单个条目允许解压的最大字节数。 */
    private readonly maxEntryBytes: number;
    /** 解密加密条目时依次尝试的密码列表。 */
    private readonly passwords: ZipPassword[];
    /** 已解压条目内容的缓存。 */
    private readonly cache = new Map<string, Uint8Array>();
    /** 读取器是否已关闭。 */
    private closed = false;

    /**
     * 打开 3MF ZIP 归档并建立路径索引。
     * @param data ZIP 二进制数据（Uint8Array、ArrayBuffer 或视图）。
     * @param [options] 读取限制与密码候选（可选）。
     */
    constructor(
        data: Uint8Array | ArrayBuffer | ArrayBufferView,
        options: {
            /** 单个条目解压后的最大字节数（默认 512 MiB）。 */
            maxEntryBytes?: number;
            /** 解密 ZIP 加密条目的候选密码。 */
            passwords?: ZipPassword[]
        } = {}
    ) {
        this.maxEntryBytes = options.maxEntryBytes ?? 512 * 1024 * 1024;
        this.passwords = (options.passwords ?? []).filter(password => password.length > 0);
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
     * 归档中的条目总数（含目录）。
     */
    public get length(): number { return this.entries.length; }

    /**
     * 列出非目录条目的摘要信息。
     * @returns 条目摘要数组。
     */
    public list(): ThreeMFZipEntrySummary[] {
        return this.entries
            .filter(entry => !entry.isDirectory)
            .map(entry => ({
                name: normalizeZipPath(entry.fullName),
                length: entry.length,
                compressedLength: entry.compressedLength,
                isDirectory: entry.isDirectory,
                compressionMethod: entry.compressionMethod,
                encrypted: entry.isEncrypted,
                encryption: entry.encryption
            }));
    }

    /**
     * 判断指定路径的条目是否存在。
     * @param name 条目路径。
     * @returns 存在时返回 true。
     */
    public has(name: string): boolean {
        return this.lookup(name) !== undefined;
    }

    /**
     * 按路径查找条目，找不到精确匹配时回退为不区分大小写。
     * @param name 条目路径。
     * @returns 匹配的条目；不存在时返回 undefined。
     */
    public lookup(name: string): ZipArchiveEntry | undefined {
        const key = normalizeZipPath(name);
        return this.exact.get(key) ?? this.lower.get(key.toLowerCase());
    }

    /**
     * 从条目流读取全部解压字节并校验长度限制。
     * @param entry 待读取的条目。
     * @param [password] 可选密码（用于加密条目）。
     * @returns 解压后的条目字节。
     */
    private readStream(entry: ZipArchiveEntry, password?: ZipPassword): Uint8Array {
        if (entry.length > this.maxEntryBytes) {
            throw new RangeError(`ZIP 条目 ${entry.fullName} 解压后大小 ${entry.length} 超过限制 ${this.maxEntryBytes}。`);
        }
        const stream = entry.open(password);
        if (!entry.isEncrypted && entry.length >= 0) {
            // 非加密条目的声明长度可信：直接读入最终缓冲区，正常路径无 64 KiB 分块与二次拼接。
            const expected = entry.length;
            const out = new Uint8Array(expected);
            let total = 0;
            try {
                while (total < expected) {
                    const count = stream.read(out, total, expected - total);
                    if (count <= 0) break;
                    total += count;
                }
                if (total === expected) {
                    // 探测声明长度之后是否还有字节；正常条目为 0。
                    const probe = new Uint8Array(1);
                    let extra = stream.read(probe, 0, 1);
                    if (extra > 0) {
                        total += extra;
                        if (total > this.maxEntryBytes) {
                            throw new RangeError(`ZIP 条目 ${entry.fullName} 解压后数据超过限制 ${this.maxEntryBytes}。`);
                        }
                        const buffer = new Uint8Array(64 * 1024);
                        while (true) {
                            const count = stream.read(buffer, 0, buffer.length);
                            if (count <= 0) break;
                            total += count;
                            if (total > this.maxEntryBytes) {
                                throw new RangeError(`ZIP 条目 ${entry.fullName} 解压后数据超过限制 ${this.maxEntryBytes}。`);
                            }
                        }
                        throw new Error(`ZIP 条目 ${entry.fullName} 实际解压长度 ${total} 超过声明值 ${expected}。`);
                    }
                }
            } finally {
                try { stream.close(); } catch { /* 忽略流关闭错误 */ }
            }
            return total === expected ? out : out.slice(0, total);
        }
        const chunks: Uint8Array[] = [];
        let total = 0;
        try {
            const chunkSize = 64 * 1024;
            const buffer = new Uint8Array(chunkSize);
            for (;;) {
                const count = stream.read(buffer, 0, chunkSize);
                if (count <= 0) break;
                const chunk = buffer.slice(0, count);
                chunks.push(chunk);
                total += count;
                if (total > this.maxEntryBytes) {
                    throw new RangeError(`ZIP 条目 ${entry.fullName} 解压后数据超过限制 ${this.maxEntryBytes}。`);
                }
            }
        } finally {
            try { stream.close(); } catch { /* 忽略流关闭错误 */ }
        }
        if (entry.length >= 0 && !entry.isEncrypted && total !== entry.length) {
            // 某些描述符/压缩流在读取时按声明长度输出；若长度不符则视为损坏。
            if (total > entry.length) {
                throw new Error(`ZIP 条目 ${entry.fullName} 实际解压长度 ${total} 超过声明值 ${entry.length}。`);
            }
        }
        if (chunks.length === 1) return chunks[0];
        const result = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
            result.set(chunk, offset);
            offset += chunk.length;
        }
        return result;
    }

    /**
     * 读取整个条目为 Uint8Array（必要时尝试密码候选解密并解压）。
     * @param name 要读取的条目路径（允许大小写差异）。
     */
    private readEntry(name: string): Uint8Array {
        const entry = this.lookup(name);
        if (!entry) throw new Error(`ZIP 中不存在条目: ${name}`);
        const cacheKey = normalizeZipPath(entry.fullName);
        const cached = this.cache.get(cacheKey);
        if (cached) return cached;
        if (!entry.isEncrypted) {
            const bytes = this.readStream(entry);
            this.cache.set(cacheKey, bytes);
            return bytes;
        }
        const attempts: Array<ZipPassword | undefined> = this.passwords.length > 0 ? this.passwords : [undefined];
        let lastError: unknown;
        for (const password of attempts) {
            try {
                const bytes = this.readStream(entry, password);
                this.cache.set(cacheKey, bytes);
                return bytes;
            } catch (error) {
                lastError = error;
            }
        }
        if (this.passwords.length === 0) {
            throw new Error(
                `ZIP 条目 "${cacheKey}" 已使用 ${entry.encryption} 加密，但未提供密码；` +
                `请通过 options.password / options.passwords / options.secureContentKey 传入 ZIP 密码。`
            );
        }
        const detail = lastError instanceof Error ? lastError.message : String(lastError);
        throw new Error(
            `ZIP 条目 "${cacheKey}" 解密失败（${entry.encryption}）：密码错误或数据被篡改（${detail}）。`
        );
    }

    /**
     * 读取整个条目（返回独立副本，调用方可安全修改）。
     * @param name 要读取的条目路径（允许大小写差异）。
     * @returns 条目解压后的独立字节副本。
     */
    public read(name: string): Uint8Array {
        return this.readEntry(name).slice();
    }

    /**
     * 仅供加载器内部读取条目：直接返回缓存/解压结果，不额外复制（调用方必须只读）。
     * @param name 要读取的条目路径（允许大小写差异）。
     * @returns 只读约定的条目字节视图/数组。
     */
    public readView(name: string): Uint8Array {
        return this.readEntry(name);
    }

    /**
     * 读取条目并解码为文本。
     * @param name 条目路径。
     * @returns 解码后的文本。
     */
    public readText(name: string): string {
        return decodeText(this.read(name));
    }

    /**
     * 按候选路径顺序查找并读取第一个存在的条目。
     * @param candidates 候选路径列表，按优先级排列。
     * @returns 包含实际路径与字节的对象；均不存在时返回 undefined。
     */
    public readFirst(candidates: string[]): {
        /** 实际命中的规范化条目路径。 */
        name: string;
        /** 读取到的条目字节。 */
        data: Uint8Array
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

    /**
     * 关闭归档并清空缓存；重复调用无副作用。
     */
    public close(): void {
        if (this.closed) return;
        this.closed = true;
        this.cache.clear();
        try { this.archive.close(); } catch { /* 忽略关闭错误 */ }
    }
}
