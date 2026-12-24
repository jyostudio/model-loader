/**
 * USDA 解析器、USDC 读取器与组合引擎共用的 SdfListOp 兼容组合辅助函数。
 *
 * 这些 list-op 字段遵循 OpenUSD 的 SdfListOp 语义：
 *   - 显式意见会替换所有较弱内容；
 *   - 否则按 delete、add、prepend、append、reorder 的顺序变换较弱项，
 *     并保持项的唯一性。
 */
import type { UsdListOp } from "./types.js";

/**
 * 生成 list-op 中用于判等的规范键：标量按类型与值编码，对象按键排序序列化并忽略以下划线开头的内部字段，同时处理循环引用、NaN 与 -0。
 *
 * @param item 要生成键的列表项。
 */
export function listOpItemKey(item: any): string {
    if (item === null || item === undefined) return String(item);
    if (typeof item !== "object") return `${typeof item}:${String(item)}`;
    try {
        const seen = new WeakSet<object>();
        const canonical = 
            /**
             * 递归规范化单个值，使对象键顺序稳定并处理特殊数值与循环引用。
             *
             * @param value 待规范化的值。
             */
            (value: any): any => {
            if (value === null || typeof value !== "object") {
                if (typeof value === "number") {
                    if (Object.is(value, -0)) return 0;
                    if (Number.isNaN(value)) return "__nan__";
                }
                return value;
            }
            if (Array.isArray(value)) return value.map(canonical);
            if (seen.has(value)) return "__cycle__";
            seen.add(value);
            const out: Record<string, any> = {};
            for (const key of Object.keys(value).sort()) {
                if (key.startsWith("_")) continue;
                out[key] = canonical(value[key]);
            }
            return out;
        };
        return JSON.stringify(canonical(item));
    } catch {
        return String(item);
    }
}

/**
 * 浅拷贝 list-op 的各个操作数组，返回与输入不共享数组引用的副本；输入为 undefined 时返回 undefined。
 *
 * @param op 要克隆的 list-op。
 */
export function cloneListOp<T = any>(op: UsdListOp<T> | undefined): UsdListOp<T> | undefined {
    if (!op) return undefined;
    const out: UsdListOp<T> = {};
    if (op.isExplicit) out.isExplicit = true;
    if (op.explicit) out.explicit = op.explicit.slice();
    if (op.prepended) out.prepended = op.prepended.slice();
    if (op.appended) out.appended = op.appended.slice();
    if (op.added) out.added = op.added.slice();
    if (op.deleted) out.deleted = op.deleted.slice();
    if (op.ordered) out.ordered = op.ordered.slice();
    return out;
}

/**
 * 根据可选的初始数据创建 list-op，并复制其中的数组，避免与调用方共享引用。
 *
 * @param init 可选的初始字段。
 */
export function createListOp<T = any>(init?: Partial<UsdListOp<T>>): UsdListOp<T> {
    const op: UsdListOp<T> = {};
    if (init?.isExplicit) op.isExplicit = true;
    for (const key of ["explicit", "prepended", "appended", "added", "deleted", "ordered"] as const) {
        if (init?.[key]) op[key] = init[key]!.slice();
    }
    return op;
}

/**
 * 判断 list-op 是否包含任何有效操作（显式标记或非空操作列表）。
 *
 * @param op 要检查的 list-op。
 */
export function hasListOpOperations(op: UsdListOp | undefined): boolean {
    if (!op) return false;
    return !!(
        op.isExplicit ||
        (op.explicit && op.explicit.length > 0) ||
        (op.prepended && op.prepended.length > 0) ||
        (op.appended && op.appended.length > 0) ||
        (op.added && op.added.length > 0) ||
        (op.deleted && op.deleted.length > 0) ||
        (op.ordered && op.ordered.length > 0)
    );
}

/**
 * 按 `SdfListOp::ApplyOperations` 的语义把 list-op 应用到基准列表：显式列表直接替换；否则依次执行 delete、add、prepend、append、reorder，并保持结果中各项唯一。
 *
 * @param op 要应用的 list-op；未提供时返回基准列表的浅拷贝。
 * @param base 较弱意见提供的基准列表。
 */
export function applyListOp<T = any>(op: UsdListOp<T> | undefined, base: readonly T[] = []): T[] {
    if (!op) return base.slice();
    if (op.isExplicit) {
        const out: T[] = [];
        const seen = new Set<string>();
        for (const item of op.explicit ?? []) {
            const key = listOpItemKey(item);
            if (seen.has(key)) continue;
            seen.add(key);
            out.push(item);
        }
        return out;
    }
    const list = base.slice();
    const keys = list.map(listOpItemKey);

    const remove = 
        /**
         * 从当前列表与键缓存中移除指定项（若存在）。
         *
         * @param item 要移除的项。
         */
        (item: T): void => {
        const key = listOpItemKey(item);
        const idx = keys.indexOf(key);
        if (idx >= 0) {
            list.splice(idx, 1);
            keys.splice(idx, 1);
        }
    };

    // 删除
    for (const item of op.deleted ?? []) remove(item);

    // add：在末尾插入唯一项（已弃用的操作，为兼容性保留）
    for (const item of op.added ?? []) {
        const key = listOpItemKey(item);
        if (!keys.includes(key)) {
            list.push(item);
            keys.push(key);
        }
    }

    // prepend：倒序迭代，使最先写入的项排在最前面。
    const prepended = op.prepended ?? [];
    for (let i = prepended.length - 1; i >= 0; i--) {
        const item = prepended[i];
        const key = listOpItemKey(item);
        const existing = keys.indexOf(key);
        if (existing >= 0) {
            list.splice(existing, 1);
            keys.splice(existing, 1);
        }
        list.unshift(item);
        keys.unshift(key);
    }

    // append：把项移动到末尾，不存在则插入。
    for (const item of op.appended ?? []) {
        const key = listOpItemKey(item);
        const existing = keys.indexOf(key);
        if (existing >= 0) {
            list.splice(existing, 1);
            keys.splice(existing, 1);
        }
        list.push(item);
        keys.push(key);
    }

    // reorder：把有序项及其后连续的非有序项整体移到前面，
    // 并保持相对顺序。OpenUSD 的辅助函数先把这些区间移到末尾，
    // 再把剩余项拼回开头；为了与
    // SdfListOp::_ReorderKeysHelper 完全一致，这里直接在
    // 当前列表上重排：先按 ordered 收集区间，最后把未移动的
    // 剩余项放在结果数组的最前面。
    const order = op.ordered ?? [];
    if (order.length > 0) {
        const orderSet = new Set<string>();
        const uniqueOrder: string[] = [];
        for (const item of order) {
            const key = listOpItemKey(item);
            if (!orderSet.has(key)) {
                orderSet.add(key);
                uniqueOrder.push(key);
            }
        }
        if (uniqueOrder.length > 0) {
            const scratch = list.slice();
            const scratchKeys = keys.slice();
            const moved = new Array<boolean>(scratch.length).fill(false);
            const result: T[] = [];
            const resultKeys: string[] = [];
            for (const key of uniqueOrder) {
                let start = -1;
                for (let i = 0; i < scratchKeys.length; i++) {
                    if (!moved[i] && scratchKeys[i] === key) { start = i; break; }
                }
                if (start < 0) continue;
                let end = start + 1;
                while (end < scratchKeys.length && !orderSet.has(scratchKeys[end])) end++;
                // SdfListOp 会移动有序项以及其后直到下一个
                // 参与排序的项为止的所有项。
                for (let i = start; i < end; i++) {
                    if (moved[i]) continue;
                    moved[i] = true;
                    result.push(scratch[i]);
                    resultKeys.push(scratchKeys[i]);
                }
            }
            const remaining: T[] = [];
            const remainingKeys: string[] = [];
            for (let i = 0; i < scratch.length; i++) {
                if (!moved[i]) {
                    remaining.push(scratch[i]);
                    remainingKeys.push(scratchKeys[i]);
                }
            }
            // 未参与排序的剩余项被拼接到最前面。
            list.length = 0;
            keys.length = 0;
            list.push(...remaining, ...result);
            keys.push(...remainingKeys, ...resultKeys);
        }
    }
    return list;
}

/**
 * 把单个 list-op 应用到空列表上，返回它最终产生的有效项。
 *
 * @param op 要展开的 list-op。
 */
export function listOpEffective<T = any>(op: UsdListOp<T> | undefined): T[] {
    return applyListOp(op, []);
}

/**
 * 合并强弱两层的元数据与 list-op：强 list-op 在弱值基础上求值；较强层有具体值时覆盖较弱值，对可加列表字段则按较强层优先求并集。返回合并后的元数据以及仍待后续应用的 list-op。
 *
 * @param strongMetadata 较强层直接写入的元数据。
 * @param strongListOps 较强层的 list-op 表。
 * @param weakMetadata 较弱层的元数据。
 * @param weakListOps 较弱层的 list-op 表。
 * @param keys 额外需要处理的可加列表字段名。
 */
export function mergeListOpMetadata(
    strongMetadata: Record<string, any>,
    strongListOps: Record<string, UsdListOp> | undefined,
    weakMetadata: Record<string, any>,
    weakListOps: Record<string, UsdListOp> | undefined,
    keys?: readonly string[]
): { 
    /**
     * 合并后的元数据字典。
     */
    metadata: Record<string, any>; 
    /**
     * 尚未解析的 list-op 表；没有剩余项时为 undefined。
     */
    listOps: Record<string, UsdListOp> | undefined } {
    const metadata: Record<string, any> = { ...weakMetadata };
    const remainingListOps: Record<string, UsdListOp> = {};
    const fieldKeys = new Set<string>([
        ...Object.keys(strongListOps ?? {}),
        ...Object.keys(weakListOps ?? {}),
        ...(keys ?? [])
    ]);
    for (const key of fieldKeys) {
        const strongOp = strongListOps?.[key];
        const weakOp = weakListOps?.[key];
        const strongHas = strongMetadata && Object.prototype.hasOwnProperty.call(strongMetadata, key);
        const weakHas = weakMetadata && Object.prototype.hasOwnProperty.call(weakMetadata, key);
        if (strongOp && hasListOpOperations(strongOp)) {
            const base = weakHas ? (Array.isArray(weakMetadata[key]) ? weakMetadata[key] : []) : [];
            metadata[key] = applyListOp(strongOp, base);
        } else if (strongHas) {
            if (strongMetadata[key] === undefined) {
                // 较强层没有具体值（undefined）时，保留较弱层的值不变。
            } else if (Array.isArray(strongMetadata[key]) && weakHas && Array.isArray(weakMetadata[key]) && isAdditiveListField(key)) {
                // 没有 list-op 描述符（例如已组合的 arc 结果）时，
                // 对可加列表字段求并集，同时让较强层的项排在前面。
                metadata[key] = applyListOp({ appended: weakMetadata[key] }, strongMetadata[key]);
            } else {
                metadata[key] = strongMetadata[key];
            }
        } else if (weakHas) {
            metadata[key] = weakMetadata[key];
        }
        // 原始 list-op 只在合并单个图层的 spec 时有意义；
        // 一旦解析为有效列表，就会被清空。
        void weakOp;
    }
    if (Object.keys(remainingListOps).length > 0) return { metadata, listOps: remainingListOps };
    return { metadata, listOps: undefined };
}

/**
 * 判断字段是否为可累加的列表字段（例如 `apiSchemas`、`inherits`、`references`、`variantSets` 等）。
 *
 * @param key 要判断的字段名。
 */
function isAdditiveListField(key: string): boolean {
    return key === "apiSchemas" || key === "inherits" || key === "specializes" ||
        key === "references" || key === "payload" || key === "variantSets" ||
        key === "subLayers";
}
