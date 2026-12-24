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
export declare function listOpItemKey(item: any): string;
/**
 * 浅拷贝 list-op 的各个操作数组，返回与输入不共享数组引用的副本；输入为 undefined 时返回 undefined。
 *
 * @param op 要克隆的 list-op。
 */
export declare function cloneListOp<T = any>(op: UsdListOp<T> | undefined): UsdListOp<T> | undefined;
/**
 * 根据可选的初始数据创建 list-op，并复制其中的数组，避免与调用方共享引用。
 *
 * @param init 可选的初始字段。
 */
export declare function createListOp<T = any>(init?: Partial<UsdListOp<T>>): UsdListOp<T>;
/**
 * 判断 list-op 是否包含任何有效操作（显式标记或非空操作列表）。
 *
 * @param op 要检查的 list-op。
 */
export declare function hasListOpOperations(op: UsdListOp | undefined): boolean;
/**
 * 按 `SdfListOp::ApplyOperations` 的语义把 list-op 应用到基准列表：显式列表直接替换；否则依次执行 delete、add、prepend、append、reorder，并保持结果中各项唯一。
 *
 * @param op 要应用的 list-op；未提供时返回基准列表的浅拷贝。
 * @param base 较弱意见提供的基准列表。
 */
export declare function applyListOp<T = any>(op: UsdListOp<T> | undefined, base?: readonly T[]): T[];
/**
 * 把单个 list-op 应用到空列表上，返回它最终产生的有效项。
 *
 * @param op 要展开的 list-op。
 */
export declare function listOpEffective<T = any>(op: UsdListOp<T> | undefined): T[];
/**
 * 合并强弱两层的元数据与 list-op：强 list-op 在弱值基础上求值；较强层有具体值时覆盖较弱值，对可加列表字段则按较强层优先求并集。返回合并后的元数据以及仍待后续应用的 list-op。
 *
 * @param strongMetadata 较强层直接写入的元数据。
 * @param strongListOps 较强层的 list-op 表。
 * @param weakMetadata 较弱层的元数据。
 * @param weakListOps 较弱层的 list-op 表。
 * @param keys 额外需要处理的可加列表字段名。
 */
export declare function mergeListOpMetadata(strongMetadata: Record<string, any>, strongListOps: Record<string, UsdListOp> | undefined, weakMetadata: Record<string, any>, weakListOps: Record<string, UsdListOp> | undefined, keys?: readonly string[]): {
    /**
     * 合并后的元数据字典。
     */
    metadata: Record<string, any>;
    /**
     * 尚未解析的 list-op 表；没有剩余项时为 undefined。
     */
    listOps: Record<string, UsdListOp> | undefined;
};
