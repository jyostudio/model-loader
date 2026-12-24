/**
 * 删除行尾注释，忽略双引号/单引号字符串内的注释符号。
 * @param line 原始行。
 * @returns 去掉注释后的行。
 */
export declare function stripLineComment(line: string): string;
/**
 * 将一行文本拆分为 token，支持双引号/单引号与反斜杠转义，并移除包裹引号。
 * @param line 已去除注释的输入行。
 * @returns token 数组。
 */
export declare function tokenizeLine(line: string): string[];
/**
 * 解析有限浮点数，非法输入抛出带上下文的错误。
 * @param token 输入 token。
 * @param context 错误上下文。
 * @returns 解析后的数字。
 */
export declare function parseNumber(token: string | undefined, context: string): number;
/**
 * 解析可选浮点数，缺失或无效时返回默认值。
 * @param token 输入 token。
 * @param fallback 默认值。
 * @returns 解析结果。
 */
export declare function parseOptionalNumber(token: string | undefined, fallback: number): number;
/**
 * 解析 OBJ/MTL 的 1-3 分量浮点向量，单分量按灰度展开。
 * @param tokens 输入 tokens。
 * @param start 起始下标。
 * @param context 错误信息中的上下文名称。
 * @returns `[x, y, z]`。
 */
export declare function parseVec3Numbers(tokens: string[], start: number, context: string): [number, number, number];
