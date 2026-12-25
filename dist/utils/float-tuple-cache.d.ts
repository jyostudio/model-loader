/**
 * 精确 Float32 元组去重表：以规范化 IEEE-754 Float32 位模式作为键，
 * 开放寻址哈希配合完整位比较，不拼接字符串。
 * 相等语义与旧 `Math.fround` + `String` 键一致：-0 与 +0 合并，NaN（任意负载）合并，
 * 其余值逐位相等才合并；首次插入的索引保持不变。
 *
 * 本文件是加载器内部工具，不从 utils/index.ts 公开导出。
 */
export declare class FloatTupleCache {
    /** 每个键包含的 Float32 分量数（3 或 4）。 */
    private readonly components;
    /** 以开放寻址存储的规范化位模式键（长度 = 容量 × components）。 */
    private keys;
    /** 每个槽位存储的索引 + 1；0 表示空槽。 */
    private values;
    /** 当前已占用槽位数量。 */
    private size;
    /** 数值与位模式互转的临时视图。 */
    private readonly scratch;
    /** 与 scratch 共享缓冲的位模式视图。 */
    private readonly scratchBits;
    /**
     * @param components 每个键的分量数量。
     * @param initialCapacity 初始哈希槽位提示（向上取到 2 的幂，最少 64）。
     */
    constructor(components: number, initialCapacity?: number);
    /**
     * 将数值规范化为 Float32 位模式（-0→+0，任意 NaN→统一 NaN）。
     * @param value 原始数值。
     * @returns 规范化后的无符号 32 位模式。
     */
    private bits;
    /**
     * 计算键的起始探测槽位。
     * @param b0 第一个分量位模式。
     * @param b1 第二个分量位模式。
     * @param b2 第三个分量位模式。
     * @param b3 第四个分量位模式。
     * @returns 哈希槽位。
     */
    private slotOf;
    /** 扩容并重新插入全部已有键（保持插入时的索引值）。 */
    private grow;
    /**
     * 查找已有键；不存在时插入给定索引并返回该索引。
     * @param b0 第一个分量位模式。
     * @param b1 第二个分量位模式。
     * @param b2 第三个分量位模式。
     * @param b3 第四个分量位模式。
     * @param index 不存在时登记的索引（必须小于 next index）。
     * @returns 已存在的索引，或刚登记的 index。
     */
    private getOrAdd;
    /**
     * 查询/插入三元浮点键。
     * @param a 第一个分量。
     * @param b 第二个分量。
     * @param c 第三个分量。
     * @param index 不存在时使用的索引。
     * @returns 已存在或新登记的索引。
     */
    getOrAdd3(a: number, b: number, c: number, index: number): number;
    /**
     * 查询/插入四元浮点键。
     * @param a 第一个分量。
     * @param b 第二个分量。
     * @param c 第三个分量。
     * @param d 第四个分量。
     * @param index 不存在时使用的索引。
     * @returns 已存在或新登记的索引。
     */
    getOrAdd4(a: number, b: number, c: number, d: number, index: number): number;
    /**
     * 查询/插入含可选第三分量的三元浮点键（undefined 与任何数值不同）。
     * @param a 第一个分量。
     * @param b 第二个分量。
     * @param c 可选第三分量。
     * @param index 不存在时使用的索引。
     * @returns 已存在或新登记的索引。
     */
    getOrAddOptional3(a: number, b: number, c: number | undefined, index: number): number;
    /**
     * 查询/插入含可选第四分量的四元浮点键（undefined 与任何数值不同）。
     * @param a 第一个分量。
     * @param b 第二个分量。
     * @param c 第三个分量。
     * @param d 可选第四分量。
     * @param index 不存在时使用的索引。
     * @returns 已存在或新登记的索引。
     */
    getOrAddOptional4(a: number, b: number, c: number, d: number | undefined, index: number): number;
}
