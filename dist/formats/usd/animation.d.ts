/**
 * USD 动画值辅助函数：VtArrayEdit 应用与 TsSpline 求值
 * （支持 Bezier/Hermite 节点、held/linear/curve 区间，以及
 * none/held/linear/sloped/loop 外推）。
 */
import type { UsdArrayEdit, UsdSpline } from "./types.js";
/**
 * 判断值是否为 VtArrayEdit 兼容的编辑程序对象（带 `__usdArrayEdit` 标记且 `instructions` 为数组）。
 *
 * @param value 要检查的值。
 */
export declare function isArrayEditValue(value: any): value is UsdArrayEdit;
/**
 * 判断值是否为解析后的 TsSpline 对象（带 `__usdSpline` 标记且 `knots` 为数组）。
 *
 * @param value 要检查的值。
 */
export declare function isSplineValue(value: any): value is UsdSpline;
/**
 * 按 VtArrayEditBuilder 的语义把 VtArrayEdit 指令序列应用到基准数组上，返回新数组而不修改原数组。
 *
 * @param edit 要应用的数组编辑程序；未提供时返回基准数组的副本。
 * @param base 基准数组。
 * @param elementType 元素类型名，用于在空数组扩容时确定默认零值。
 */
export declare function applyArrayEdit(edit: UsdArrayEdit | undefined, base?: readonly any[], elementType?: string): any[];
/**
 * 对 TsSpline 在给定时间求值；输入不是样条或时间非有限时返回 undefined。
 *
 * @param spline 要计算的样条。
 * @param time 时间码。
 */
export declare function evaluateSpline(spline: UsdSpline, time: number): number | undefined;
