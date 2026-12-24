/**
 * SdfPathExpression / SdfPathPattern 解析器与成员资格求值器。
 *
 * 实现 OpenUSD 25.x 的集合代数表达式语法（`+` 并集、`&` 交集、
 * `-` 差集、`~` 补集以及空白隐式并集），并兼容旧式布尔写法
 * （`|`、`||`、`!`、`&&`）；同时支持带 `//` 跨越段、`*` / `?` /
 * `[...]` 通配符、内嵌谓词表达式与 `%` 表达式引用（含 `%_`）的路径模式。
 */
export type PathExprNode = {
    /**
     * 节点类型判别值：路径模式。
     */
    kind: "pattern";
    /**
     * 模式文本。
     */
    text: string;
} | {
    /**
     * 节点类型判别值：表达式引用。
     */
    kind: "ref";
    /**
     * 引用目标的锚点路径（空字符串表示 `%_`）。
     */
    path: string;
    /**
     * 引用的集合或表达式名称（`%_` 时为 `_`）。
     */
    name: string;
} | {
    /**
     * 节点类型判别值：逻辑非。
     */
    kind: "not";
    /**
     * 取反的操作数节点。
     */
    operand: PathExprNode;
} | {
    /**
     * 节点类型判别值：二元集合运算。
     */
    kind: "binary";
    /**
     * 集合运算符：`+` 并集、`&` 交集、`-` 差集。
     */
    op: "+" | "&" | "-";
    /**
     * 左操作数节点。
     */
    left: PathExprNode;
    /**
     * 右操作数节点。
     */
    right: PathExprNode;
};
export interface PathExpressionContext {
    /**
     * 用于解析相对模式与引用的锚点 prim 路径。
     */
    anchorPath?: string;
    /**
     * 解析被引用的集合或表达式（`%path:name` 或 `%_`）；返回 undefined 表示无法判定。
     *
     * @param ref 表达式引用（锚点路径与名称）。
     * @param targetPath 当前被测试的目标路径。
     */
    resolveReference?: (ref: {
        /**
         * 引用中的锚点路径。
         */
        path: string;
        /**
         * 引用中的集合或表达式名称。
         */
        name: string;
    }, targetPath: string) => boolean | undefined;
    /**
     * 为谓词求值解析 prim 事实信息；prim 不存在时返回 undefined。
     *
     * @param path 要解析的 prim 路径。
     */
    resolvePrim?: (path: string) => {
        /**
         * prim 类型名（例如 `Mesh`）。
         */
        typeName?: string;
        /**
         * prim 说明符（`def`、`over` 或 `class`）。
         */
        specifier?: string;
        /**
         * prim 是否具有定义。
         */
        defined?: boolean;
        /**
         * prim 元数据字典。
         */
        metadata?: Record<string, any>;
        /**
         * prim 属性表（用于 `purpose`、`visibility` 等谓词）。
         */
        properties?: Record<string, any>;
    } | undefined;
    /**
     * 记录非致命问题（例如未知谓词）的回调。
     *
     * @param message 非致命问题说明。
     */
    limitation?: (message: string) => void;
}
/**
 * 解析 SdfPathExpression 文本并返回 AST，语法错误时抛出带位置的错误。
 *
 * @param text 表达式文本。
 */
export declare function parsePathExpression(text: string): PathExprNode;
/**
 * 解析并求值 SdfPredicateExpression，返回相对于给定 prim 的布尔结果。
 *
 * @param text 谓词表达式文本。
 * @param ctx 路径表达式上下文（prim 信息解析与限制回调）。
 * @param targetPath 被匹配的目标路径。
 * @param primPath 用于谓词求值的 prim 路径（默认与 target 相同）。
 */
export declare function evaluatePredicateExpression(text: string, ctx: PathExpressionContext, targetPath?: string, primPath?: string): boolean;
/**
 * 把相对路径模式（`.`、`..`、`./`、`../` 等）解析为基于锚点路径的绝对模式。
 *
 * @param pattern 原始模式文本。
 * @param anchorPath 相对模式所基于的锚点路径（默认 `/`）。
 */
export declare function makePatternAbsolute(pattern: string, anchorPath?: string): string;
/**
 * 递归把表达式 AST 中的相对模式与引用路径转为绝对路径。
 *
 * @param node 表达式 AST 节点。
 * @param anchorPath 锚点路径（默认 `/`）。
 */
export declare function makeExpressionAbsolute(node: PathExprNode, anchorPath?: string): PathExprNode;
/**
 * 判断目标路径（prim 或属性）是否匹配给定的 SdfPathPattern（含相对锚点解析、`//`、通配符与内嵌谓词）。
 *
 * @param patternText 路径模式文本。
 * @param targetPath 目标 prim 或属性路径。
 * @param ctx 路径表达式上下文。
 */
export declare function matchPathPattern(patternText: string, targetPath: string, ctx?: PathExpressionContext): boolean;
/**
 * 递归求值路径表达式 AST 节点对目标路径的成员资格。
 *
 * @param node 表达式 AST 节点。
 * @param targetPath 目标路径。
 * @param ctx 路径表达式上下文。
 */
export declare function evaluatePathExpressionNode(node: PathExprNode, targetPath: string, ctx?: PathExpressionContext): boolean;
/**
 * 求值路径表达式（文本或已解析 AST）是否包含目标路径。
 *
 * @param expression 路径表达式文本或 AST。
 * @param targetPath 目标路径。
 * @param ctx 路径表达式上下文。
 */
export declare function evaluatePathExpression(expression: string | PathExprNode, targetPath: string, ctx?: PathExpressionContext): boolean;
/**
 * 判断表达式文本是否能被成功解析。
 *
 * @param expression 要检查的表达式文本。
 */
export declare function isValidPathExpression(expression: string): boolean;
/**
 * 在命名空间 relocate 之后，重写 SdfPathExpression 文本中模式与表达式引用里的绝对路径前缀。
 *
 * @param expression 原始表达式文本。
 * @param source 要替换的旧路径前缀。
 * @param target 新路径前缀。
 */
export declare function rewritePathExpressionPrefix(expression: string, source: string, target: string): string;
