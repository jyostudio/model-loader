/**
 * 精确 Float32 元组去重表：以规范化 IEEE-754 Float32 位模式作为键，
 * 开放寻址哈希配合完整位比较，不拼接字符串。
 * 相等语义与旧 `Math.fround` + `String` 键一致：-0 与 +0 合并，NaN（任意负载）合并，
 * 其余值逐位相等才合并；首次插入的索引保持不变。
 *
 * 本文件是加载器内部工具，不从 utils/index.ts 公开导出。
 */
export class FloatTupleCache {
    /** 每个键包含的 Float32 分量数（3 或 4）。 */
    private readonly components: number;
    /** 以开放寻址存储的规范化位模式键（长度 = 容量 × components）。 */
    private keys: Uint32Array;
    /** 每个槽位存储的索引 + 1；0 表示空槽。 */
    private values: Uint32Array;
    /** 当前已占用槽位数量。 */
    private size = 0;
    /** 数值与位模式互转的临时视图。 */
    private readonly scratch = new Float32Array(1);
    /** 与 scratch 共享缓冲的位模式视图。 */
    private readonly scratchBits = new Uint32Array(this.scratch.buffer);

    /**
     * @param components 每个键的分量数量。
     * @param initialCapacity 初始哈希槽位提示（向上取到 2 的幂，最少 64）。
     */
    constructor(components: number, initialCapacity = 64) {
        this.components = components;
        let capacity = 64;
        const target = Math.max(64, Math.floor(initialCapacity));
        while (capacity < target && capacity < 0x80000000) capacity *= 2;
        this.keys = new Uint32Array(capacity * components);
        this.values = new Uint32Array(capacity);
    }

    /**
     * 将数值规范化为 Float32 位模式（-0→+0，任意 NaN→统一 NaN）。
     * @param value 原始数值。
     * @returns 规范化后的无符号 32 位模式。
     */
    private bits(value: number): number {
        this.scratch[0] = value;
        let bits = this.scratchBits[0];
        if (bits === 0x80000000) bits = 0;
        else if ((bits & 0x7fffffff) > 0x7f800000) bits = 0x7fc00000;
        return bits;
    }

    /**
     * 计算键的起始探测槽位。
     * @param b0 第一个分量位模式。
     * @param b1 第二个分量位模式。
     * @param b2 第三个分量位模式。
     * @param b3 第四个分量位模式。
     * @returns 哈希槽位。
     */
    private slotOf(b0: number, b1: number, b2: number, b3: number): number {
        let hash = 0x811c9dc5;
        hash = Math.imul(hash ^ b0, 0x01000193);
        hash = Math.imul(hash ^ b1, 0x01000193);
        hash = Math.imul(hash ^ b2, 0x01000193);
        hash = Math.imul(hash ^ b3, 0x01000193);
        hash ^= hash >>> 16;
        return hash & (this.values.length - 1);
    }

    /** 扩容并重新插入全部已有键（保持插入时的索引值）。 */
    private grow(): void {
        const oldKeys = this.keys;
        const oldValues = this.values;
        const oldCapacity = oldValues.length;
        const capacity = oldCapacity * 2;
        this.keys = new Uint32Array(capacity * this.components);
        this.values = new Uint32Array(capacity);
        for (let slot = 0; slot < oldCapacity; slot++) {
            const value = oldValues[slot];
            if (value === 0) continue;
            const base = slot * this.components;
            const b0 = oldKeys[base];
            const b1 = oldKeys[base + 1];
            const b2 = this.components > 2 ? oldKeys[base + 2] : 0;
            const b3 = this.components > 3 ? oldKeys[base + 3] : 0;
            let newSlot = this.slotOf(b0, b1, b2, b3);
            while (this.values[newSlot] !== 0) newSlot = (newSlot + 1) & (capacity - 1);
            this.values[newSlot] = value;
            const newBase = newSlot * this.components;
            this.keys[newBase] = b0;
            this.keys[newBase + 1] = b1;
            if (this.components > 2) this.keys[newBase + 2] = b2;
            if (this.components > 3) this.keys[newBase + 3] = b3;
        }
    }

    /**
     * 查找已有键；不存在时插入给定索引并返回该索引。
     * @param b0 第一个分量位模式。
     * @param b1 第二个分量位模式。
     * @param b2 第三个分量位模式。
     * @param b3 第四个分量位模式。
     * @param index 不存在时登记的索引（必须小于 next index）。
     * @returns 已存在的索引，或刚登记的 index。
     */
    private getOrAdd(b0: number, b1: number, b2: number, b3: number, index: number): number {
        if ((this.size + 1) * 2 > this.values.length) this.grow();
        const mask = this.values.length - 1;
        let slot = this.slotOf(b0, b1, b2, b3);
        while (true) {
            const value = this.values[slot];
            if (value === 0) {
                this.values[slot] = index + 1;
                const base = slot * this.components;
                this.keys[base] = b0;
                this.keys[base + 1] = b1;
                if (this.components > 2) this.keys[base + 2] = b2;
                if (this.components > 3) this.keys[base + 3] = b3;
                this.size++;
                return index;
            }
            const base = slot * this.components;
            if (this.keys[base] === b0 && this.keys[base + 1] === b1 &&
                (this.components < 3 || this.keys[base + 2] === b2) &&
                (this.components < 4 || this.keys[base + 3] === b3)) {
                return value - 1;
            }
            slot = (slot + 1) & mask;
        }
    }

    /**
     * 查询/插入三元浮点键。
     * @param a 第一个分量。
     * @param b 第二个分量。
     * @param c 第三个分量。
     * @param index 不存在时使用的索引。
     * @returns 已存在或新登记的索引。
     */
    public getOrAdd3(a: number, b: number, c: number, index: number): number {
        return this.getOrAdd(this.bits(a), this.bits(b), this.bits(c), 0, index);
    }

    /**
     * 查询/插入四元浮点键。
     * @param a 第一个分量。
     * @param b 第二个分量。
     * @param c 第三个分量。
     * @param d 第四个分量。
     * @param index 不存在时使用的索引。
     * @returns 已存在或新登记的索引。
     */
    public getOrAdd4(a: number, b: number, c: number, d: number, index: number): number {
        return this.getOrAdd(this.bits(a), this.bits(b), this.bits(c), this.bits(d), index);
    }

    /**
     * 查询/插入含可选第三分量的三元浮点键（undefined 与任何数值不同）。
     * @param a 第一个分量。
     * @param b 第二个分量。
     * @param c 可选第三分量。
     * @param index 不存在时使用的索引。
     * @returns 已存在或新登记的索引。
     */
    public getOrAddOptional3(a: number, b: number, c: number | undefined, index: number): number {
        // 0xffffffff 不可能是规范化后的 Float32 位模式（NaN 统一为 0x7fc00000），用作 undefined 标记。
        return this.getOrAdd(this.bits(a), this.bits(b), c === undefined ? 0xffffffff : this.bits(c), 0, index);
    }

    /**
     * 查询/插入含可选第四分量的四元浮点键（undefined 与任何数值不同）。
     * @param a 第一个分量。
     * @param b 第二个分量。
     * @param c 第三个分量。
     * @param d 可选第四分量。
     * @param index 不存在时使用的索引。
     * @returns 已存在或新登记的索引。
     */
    public getOrAddOptional4(a: number, b: number, c: number, d: number | undefined, index: number): number {
        return this.getOrAdd(
            this.bits(a), this.bits(b), this.bits(c),
            d === undefined ? 0xffffffff : this.bits(d), index
        );
    }
}
