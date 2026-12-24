/**
 * USDA 文本图层解析器（OpenUSD Sdf 1.4.x 文本语法，并包含 1.2 扩展：
 * 样条与数组编辑）。
 *
 * 实现图层/prim/属性元数据、def/over/class 说明符、嵌套 prim、
 * 带类型属性（数组、元组、矩阵、asset、路径、时间采样、数组编辑与
 * 样条）、relationship、references、inherits/specializes、variantSet、
 * list-op、字典与字符串。
 */
import type { UsdLayer } from "./types.js";
/**
 * 解析 USDA 文本图层；输入格式错误时抛出带行号与偏移上下文的错误。
 *
 * @param text USDA 源文本。
 * @param identifier 可选的图层标识符（默认 `<usda>`）。
 */
export declare function parseUsdaText(text: string, identifier?: string): UsdLayer;
