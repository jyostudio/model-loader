/**
 * SdfPathExpression / SdfPathPattern 解析器与成员资格求值器。
 *
 * 实现 OpenUSD 25.x 的集合代数表达式语法（`+` 并集、`&` 交集、
 * `-` 差集、`~` 补集以及空白隐式并集），并兼容旧式布尔写法
 * （`|`、`||`、`!`、`&&`）；同时支持带 `//` 跨越段、`*` / `?` /
 * `[...]` 通配符、内嵌谓词表达式与 `%` 表达式引用（含 `%_`）的路径模式。
 */

export type PathExprNode =
    | { 
        /**
         * 节点类型判别值：路径模式。
         */
        kind: "pattern"; 
        /**
         * 模式文本。
         */
        text: string }
    | { 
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
        name: string }
    | { 
        /**
         * 节点类型判别值：逻辑非。
         */
        kind: "not"; 
        /**
         * 取反的操作数节点。
         */
        operand: PathExprNode }
    | { 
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
        right: PathExprNode };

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
        name: string }, targetPath: string) => boolean | undefined;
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

interface ExprToken {
    /**
     * token 类型（运算符、模式、引用或括号）。
     */
    kind: "op" | "pattern" | "ref" | "lparen" | "rparen";
    /**
     * token 的原始值。
     */
    value: string;
    /**
     * 该 token 前是否有空白（用于隐式并集判定）。
     */
    wsBefore: boolean;
}

const OPERATOR_CHARS = new Set(["(", ")", "~", "!", "+", "&", "|", "-"]);

/**
 * 把 SdfPathExpression 文本词法分析为 token 序列，识别操作符、括号、`%` 引用与路径模式。
 *
 * @param text 表达式文本。
 */
function lexExpression(text: string): ExprToken[] {
    const tokens: ExprToken[] = [];
    let i = 0;
    let wsBefore = false;
    const n = text.length;
    while (i < n) {
        const ch = text[i];
        if (/\s/.test(ch)) { wsBefore = true; i++; continue; }
        if (ch === "(") { tokens.push({ kind: "lparen", value: "(", wsBefore }); i++; wsBefore = false; continue; }
        if (ch === ")") { tokens.push({ kind: "rparen", value: ")", wsBefore }); i++; wsBefore = false; continue; }
        if (ch === "~" || ch === "!") {
            tokens.push({ kind: "op", value: "~", wsBefore });
            i++;
            wsBefore = false;
            continue;
        }
        if (ch === "+") { tokens.push({ kind: "op", value: "+", wsBefore }); i++; wsBefore = false; continue; }
        if (ch === "-") { tokens.push({ kind: "op", value: "-", wsBefore }); i++; wsBefore = false; continue; }
        if (ch === "&") {
            tokens.push({ kind: "op", value: "&", wsBefore });
            i += text[i + 1] === "&" ? 2 : 1;
            wsBefore = false;
            continue;
        }
        if (ch === "|") {
            tokens.push({ kind: "op", value: "+", wsBefore });
            i += text[i + 1] === "|" ? 2 : 1;
            wsBefore = false;
            continue;
        }
        if (ch === "%") {
            const start = i;
            i++;
            // `%_` 是特殊的较弱引用。
            if (text[i] === "_") {
                i++;
                tokens.push({ kind: "ref", value: "%_", wsBefore });
                wsBefore = false;
                continue;
            }
            while (i < n && !/[\s()~!+&|]/.test(text[i])) i++;
            tokens.push({ kind: "ref", value: text.slice(start, i), wsBefore });
            wsBefore = false;
            continue;
        }
        // 路径模式：一直读到空白或未加引号的运算符，
        // 同时保持谓词花括号与 [...] 字符类完整。
        const start = i;
        let braceDepth = 0;
        let bracketDepth = 0;
        while (i < n) {
            const c = text[i];
            if (c === "\\" && i + 1 < n) { i += 2; continue; }
            if (c === "{") { braceDepth++; i++; continue; }
            if (c === "}") { braceDepth = Math.max(0, braceDepth - 1); i++; continue; }
            if (c === "[") { bracketDepth++; i++; continue; }
            if (c === "]") { bracketDepth = Math.max(0, bracketDepth - 1); i++; continue; }
            if (braceDepth === 0 && bracketDepth === 0) {
                if (/\s/.test(c) || OPERATOR_CHARS.has(c)) break;
            }
            i++;
        }
        if (i === start) {
            throw new Error(`SdfPathExpression 语法错误：无法识别的字符 "${ch}"（偏移 ${i}）`);
        }
        tokens.push({ kind: "pattern", value: text.slice(start, i), wsBefore });
        wsBefore = false;
    }
    return tokens;
}

class PathExprParser {
    /**
     * 当前解析位置（token 索引）。
     */
    private pos = 0;
    /**
     * 创建路径表达式解析器。
     *
     * @param tokens 词法分析得到的 token 序列。
     * @param source 原始表达式文本（用于错误消息）。
     */
    constructor(private readonly tokens: ExprToken[], private readonly source: string) {}

    /**
     * 查看当前 token 但不前进。
     */
    private peek(): ExprToken | undefined {
        return this.tokens[this.pos];
    }

    /**
     * 读取并前进到下一个 token。
     */
    private next(): ExprToken | undefined {
        return this.tokens[this.pos++];
    }

    /**
     * 解析整个表达式并返回 AST；存在未消费 token 时抛出错误。
     */
    public parse(): PathExprNode {
        if (this.tokens.length === 0) {
            throw new Error("SdfPathExpression 语法错误：表达式为空");
        }
        const node = this.parseDifference();
        if (this.pos < this.tokens.length) {
            throw new Error(
                `SdfPathExpression 语法错误：偏移附近存在意外 token "${this.tokens[this.pos].value}"（${this.source}）`
            );
        }
        return node;
    }

    /**
     * 判断 token 是否为指定二元运算符。
     *
     * @param token 要检查的 token。
     * @param op 运算符文本。
     */
    private isBinary(token: ExprToken | undefined, op: string): boolean {
        return !!token && token.kind === "op" && token.value === op;
    }

    /**
     * 解析差集层（优先级低于交集）。
     */
    private parseDifference(): PathExprNode {
        let left = this.parseIntersection();
        while (this.isBinary(this.peek(), "-")) {
            this.next();
            const right = this.parseIntersection();
            left = { kind: "binary", op: "-", left, right };
        }
        return left;
    }

    /**
     * 解析交集层。
     */
    private parseIntersection(): PathExprNode {
        let left = this.parseUnion();
        while (this.isBinary(this.peek(), "&")) {
            this.next();
            const right = this.parseUnion();
            left = { kind: "binary", op: "&", left, right };
        }
        return left;
    }

    /**
     * 解析并集层。
     */
    private parseUnion(): PathExprNode {
        let left = this.parseImpliedUnion();
        while (this.isBinary(this.peek(), "+")) {
            this.next();
            const right = this.parseImpliedUnion();
            left = { kind: "binary", op: "+", left, right };
        }
        return left;
    }

    /**
     * 判断 token 能否作为隐式并集后的因子起始（模式、引用、左括号或 `~`）。
     *
     * @param token 要检查的 token。
     */
    private startsFactor(token: ExprToken | undefined): boolean {
        if (!token) return false;
        return token.kind === "pattern" || token.kind === "ref" || token.kind === "lparen" ||
            (token.kind === "op" && token.value === "~");
    }

    /**
     * 解析以空白分隔的隐式并集（空白两侧的因子视为 `+`）。
     */
    private parseImpliedUnion(): PathExprNode {
        let left = this.parseUnary();
        while (true) {
            const token = this.peek();
            if (!this.startsFactor(token)) break;
            if (token!.kind === "op") break;
            if (!token!.wsBefore) break;
            const right = this.parseUnary();
            left = { kind: "binary", op: "+", left, right };
        }
        return left;
    }

    /**
     * 解析一元前缀 `~`/`!`（逻辑非）。
     */
    private parseUnary(): PathExprNode {
        if (this.isBinary(this.peek(), "~")) {
            this.next();
            return { kind: "not", operand: this.parseUnary() };
        }
        return this.parseAtom();
    }

    /**
     * 解析原子：括号表达式、引用或路径模式。
     */
    private parseAtom(): PathExprNode {
        const token = this.next();
        if (!token) {
            throw new Error(`SdfPathExpression 语法错误：表达式提前结束（${this.source}）`);
        }
        if (token.kind === "lparen") {
            const node = this.parseDifference();
            const close = this.next();
            if (!close || close.kind !== "rparen") {
                throw new Error(`SdfPathExpression 语法错误：缺少 ")"（${this.source}）`);
            }
            return node;
        }
        if (token.kind === "ref") {
            const raw = token.value.slice(1);
            if (raw === "_") return { kind: "ref", path: "", name: "_" };
            // 路径部分在路径最后一个 "/" 之后的第一个冒号前结束；
            // 名称本身可以包含命名空间冒号
            // （集合名是带命名空间的标识符）。
            let colon: number;
            const lastSlash = raw.lastIndexOf("/");
            if (raw.startsWith("/") || lastSlash >= 0) {
                colon = raw.indexOf(":", Math.max(0, lastSlash));
            } else {
                colon = raw.indexOf(":");
            }
            if (colon < 0) {
                throw new Error(`SdfPathExpression 语法错误：表达式引用 "${token.value}" 缺少 :name（${this.source}）`);
            }
            const path = raw.slice(0, colon);
            const name = raw.slice(colon + 1);
            if (!name) {
                throw new Error(`SdfPathExpression 语法错误：表达式引用 "${token.value}" 缺少名称（${this.source}）`);
            }
            return { kind: "ref", path, name };
        }
        if (token.kind === "pattern") {
            return { kind: "pattern", text: token.value };
        }
        throw new Error(`SdfPathExpression 语法错误：期望模式或引用，实际 "${token.value}"（${this.source}）`);
    }
}

/**
 * 解析 SdfPathExpression 文本并返回 AST，语法错误时抛出带位置的错误。
 *
 * @param text 表达式文本。
 */
export function parsePathExpression(text: string): PathExprNode {
    if (typeof text !== "string") throw new TypeError("SdfPathExpression 必须是字符串。");
    const trimmed = text.trim();
    if (!trimmed) throw new Error("SdfPathExpression 语法错误：表达式为空");
    const ast = new PathExprParser(lexExpression(trimmed), text).parse();
    return ast;
}

// ---------------------------------------------------------------------------
// 路径模式匹配
// ---------------------------------------------------------------------------

/**
 * 把路径模式按 `/` 拆分为元素，保留 `//` 跨越段、谓词花括号与字符类方括号内的内容。
 *
 * @param pattern 路径模式文本。
 */
function splitPatternElements(pattern: string): string[] {
    const out: string[] = [];
    let current = "";
    let brace = 0;
    let bracket = 0;
    for (let i = 0; i < pattern.length; i++) {
        const ch = pattern[i];
        if (ch === "\\" && i + 1 < pattern.length) { current += ch + pattern[++i]; continue; }
        if (ch === "{") { brace++; current += ch; continue; }
        if (ch === "}") { brace = Math.max(0, brace - 1); current += ch; continue; }
        if (ch === "[") { bracket++; current += ch; continue; }
        if (ch === "]") { bracket = Math.max(0, bracket - 1); current += ch; continue; }
        if (ch === "/" && brace === 0 && bracket === 0) {
            if (current === "" && i + 1 < pattern.length && pattern[i + 1] === "/") {
                // 开头或连续的斜杠：检查是否为跨越段 "//"
                if (out.length > 0 || pattern.startsWith("/")) {
                    out.push("//");
                    i++;
                    continue;
                }
            }
            if (out.length === 0 && current === "") {
                // 开头的单个斜杠由调用方处理
                continue;
            }
            if (current !== "") out.push(current);
            current = "";
            if (pattern[i + 1] === "/" && brace === 0 && bracket === 0) {
                out.push("//");
                i++;
            }
            continue;
        }
        current += ch;
    }
    if (current !== "") out.push(current);
    return out;
}

/**
 * 把模式主体拆分为元素，同时处理开头 `/` 或 `//` 以及内部 `/` 与 `//` 分隔符。
 *
 * @param pattern 模式文本。
 */
function parsePatternBody(pattern: string): string[] {
    // 处理开头的 "/" 或 "//" 以及内部的 "/"、"//" 分隔符。
    let p = pattern;
    const out: string[] = [];
    if (p.startsWith("//")) { out.push("//"); p = p.slice(2); }
    else if (p.startsWith("/")) { p = p.slice(1); }
    let cur = "";
    let brace = 0, bracket = 0;
    const flush = 
        /**
         * 把当前累积的元素写入结果列表。
         */
        (): void => {
        if (cur !== "") { out.push(cur); cur = ""; }
    };
    for (let i = 0; i < p.length; i++) {
        const ch = p[i];
        if (ch === "\\" && i + 1 < p.length) { cur += ch + p[++i]; continue; }
        if (ch === "{") { brace++; cur += ch; continue; }
        if (ch === "}") { brace = Math.max(0, brace - 1); cur += ch; continue; }
        if (ch === "[") { bracket++; cur += ch; continue; }
        if (ch === "]") { bracket = Math.max(0, bracket - 1); cur += ch; continue; }
        if (ch === "/" && brace === 0 && bracket === 0) {
            flush();
            if (p[i + 1] === "/") {
                out.push("//");
                i++;
            }
            continue;
        }
        cur += ch;
    }
    flush();
    return out;
}

/**
 * 把模式拆分为 prim 路径与属性路径（按括号与字符类之外的 `.` 分割，跳过相对路径点）。
 *
 * @param pattern 路径模式文本。
 */
function splitPrimAndProperty(pattern: string): { 
    /**
     * 模式中的 prim 路径部分。
     */
    prim: string; 
    /**
     * 模式中的属性路径部分（未指定时缺省）。
     */
    property?: string } {
    let brace = 0, bracket = 0, bracketChar = false;
    for (let i = 0; i < pattern.length; i++) {
        const ch = pattern[i];
        if (ch === "\\" && i + 1 < pattern.length) { i++; continue; }
        if (ch === "{") { brace++; continue; }
        if (ch === "}") { brace = Math.max(0, brace - 1); continue; }
        if (ch === "[") { bracket++; continue; }
        if (ch === "]") { bracket = Math.max(0, bracket - 1); continue; }
        if (ch === "." && brace === 0 && bracket === 0) {
            // 跳过 ".."（父路径）与前导 "." 相对标记。
            if (pattern[i + 1] === "." || (i > 0 && pattern[i - 1] === ".")) continue;
            if (i === 0) continue;
            return { prim: pattern.slice(0, i), property: pattern.slice(i + 1) };
        }
    }
    return { prim: pattern };
}

/**
 * 把含 `*`、`?`、`[...]` 通配符的模式段转换为锚定的正则表达式。
 *
 * @param segment 单个路径段模式。
 */
function wildcardSegmentRegex(segment: string): RegExp {
    let out = "^";
    for (let i = 0; i < segment.length; i++) {
        const ch = segment[i];
        if (ch === "\\" && i + 1 < segment.length) {
            out += segment[++i].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            continue;
        }
        if (ch === "*") { out += ".*"; continue; }
        if (ch === "?") { out += "."; continue; }
        if (ch === "[") {
            let j = i + 1;
            let content = "";
            if (segment[j] === "!") { content += "^"; j++; }
            while (j < segment.length && segment[j] !== "]") { content += segment[j++]; }
            if (j < segment.length) {
                out += `[${content}]`;
                i = j;
                continue;
            }
        }
        out += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
    out += "$";
    return new RegExp(out);
}

/**
 * 从模式元素中分离出 `{...}` 谓词表达式，返回主体与谓词列表。
 *
 * @param element 模式元素文本。
 */
function splitElementPredicates(element: string): { 
    /**
     * 去掉谓词后的元素主体（含通配符）。
     */
    base: string; 
    /**
     * 该元素内嵌的谓词表达式列表。
     */
    predicates: string[] } {
    const predicates: string[] = [];
    let base = "";
    let i = 0;
    while (i < element.length) {
        const ch = element[i];
        if (ch === "{") {
            let depth = 1;
            let j = i + 1;
            let content = "";
            while (j < element.length && depth > 0) {
                if (element[j] === "{") depth++;
                else if (element[j] === "}") { depth--; if (depth === 0) break; }
                content += element[j++];
            }
            predicates.push(content);
            i = j + 1;
            continue;
        }
        base += ch;
        i++;
    }
    return { base, predicates };
}

// ---------------------------------------------------------------------------
// 谓词表达式求值
// ---------------------------------------------------------------------------

interface PredToken {
    /**
     * 谓词 token 类型：标识符、字符串、数字、运算符或标点。
     */
    kind: "ident" | "string" | "number" | "op" | "punct";
    /**
     * 谓词 token 的值。
     */
    value: any;
}

/**
 * 将谓词表达式文本词法分析为 token 序列（支持带引号字符串、数字、标识符与运算符）。
 *
 * @param text 谓词表达式文本。
 */
function lexPredicate(text: string): PredToken[] {
    const tokens: PredToken[] = [];
    let i = 0;
    while (i < text.length) {
        const ch = text[i];
        if (/\s/.test(ch)) { i++; continue; }
        if (ch === "(" || ch === ")" || ch === ",") {
            tokens.push({ kind: "punct", value: ch });
            i++;
            continue;
        }
        if (ch === "=" || ch === ":" || ch === "!") {
            if (ch === "=" && text[i + 1] === "=") { tokens.push({ kind: "op", value: "=" }); i += 2; continue; }
            if (ch === "!" && text[i + 1] === "=") { tokens.push({ kind: "op", value: "!=" }); i += 2; continue; }
            tokens.push({ kind: "punct", value: ch });
            i++;
            continue;
        }
        if (ch === '"' || ch === "'") {
            const quote = ch;
            i++;
            let s = "";
            while (i < text.length && text[i] !== quote) {
                if (text[i] === "\\" && i + 1 < text.length) {
                    const esc = text[++i];
                    s += esc === "n" ? "\n" : esc === "t" ? "\t" : esc === "r" ? "\r" : esc;
                    i++;
                } else s += text[i++];
            }
            if (i < text.length) i++;
            tokens.push({ kind: "string", value: s });
            continue;
        }
        if (/[-\d]/.test(ch) && /[-\d.]/.test(text[i + 1] ?? "")) {
            const start = i;
            i++;
            while (i < text.length && /[\d.eE+-]/.test(text[i])) i++;
            const raw = text.slice(start, i);
            const num = Number(raw);
            if (!Number.isNaN(num)) {
                tokens.push({ kind: "number", value: num });
                continue;
            }
            i = start;
        }
        const start = i;
        while (i < text.length && !/[\s(),:=!]/.test(text[i])) i++;
        const word = text.slice(start, i);
        if (!word) { i++; continue; }
        tokens.push({ kind: "ident", value: word });
    }
    return tokens;
}

interface PredCall {
    /**
     * 谓词函数名。
     */
    name: string;
    /**
     * 谓词参数列表（可带参数名）。
     */
    args: Array<{ 
        /**
         * 命名参数的名称；位置参数为 undefined。
         */
        name?: string; 
        /**
         * 参数值。
         */
        value: any }>;
}

class PredicateParser {
    /**
     * 当前解析位置（token 索引）。
     */
    private pos = 0;
    /**
     * 创建谓词表达式解析器。
     *
     * @param tokens 谓词 token 序列。
     * @param source 原始谓词文本（用于错误消息）。
     */
    constructor(private readonly tokens: PredToken[], private readonly source: string) {}

    /**
     * 查看当前 token 但不前进。
     */
    private peek(): PredToken | undefined { return this.tokens[this.pos]; }
    /**
     * 读取并前进到下一个 token。
     */
    private next(): PredToken | undefined { return this.tokens[this.pos++]; }

    /**
     * 解析整个谓词表达式，返回可对 prim 求值的布尔函数。
     */
    public parse(): (ctx: PathExpressionContext, targetPath: string, primPath: string) => boolean {
        const fn = this.parseOr();
        if (this.pos < this.tokens.length) {
            throw new Error(`SdfPredicateExpression 语法错误：意外 token "${this.peek()!.value}"（${this.source}）`);
        }
        return fn;
    }

    /**
     * 解析 `or` 连接的析取层，返回求值闭包。
     */
    private parseOr(): (ctx: PathExpressionContext, targetPath: string, primPath: string) => boolean {
        let left = this.parseAnd();
        while (this.peek()?.kind === "ident" && String(this.peek()!.value).toLowerCase() === "or") {
            this.next();
            const right = this.parseAnd();
            const l = left;
            left = (ctx, t, p) => l(ctx, t, p) || right(ctx, t, p);
        }
        return left;
    }

    /**
     * 解析 `and` 连接或相邻谓词原子构成的隐式合取层。
     */
    private parseAnd(): (ctx: PathExpressionContext, targetPath: string, primPath: string) => boolean {
        let left = this.parseUnary();
        while (true) {
            const tok = this.peek();
            if (!tok) break;
            if (tok.kind === "ident" && String(tok.value).toLowerCase() === "and") {
                this.next();
                const right = this.parseUnary();
                const l = left;
                left = (ctx, t, p) => l(ctx, t, p) && right(ctx, t, p);
                continue;
            }
            // 相邻的谓词原子之间视为隐式 AND。
            if (tok.kind === "ident" || (tok.kind === "punct" && tok.value === "(")) {
                if (tok.kind === "ident" && String(tok.value).toLowerCase() === "or") break;
                const right = this.parseUnary();
                const l = left;
                left = (ctx, t, p) => l(ctx, t, p) && right(ctx, t, p);
                continue;
            }
            break;
        }
        return left;
    }

    /**
     * 解析 `not`/`!`/`~` 前缀取反。
     */
    private parseUnary(): (ctx: PathExpressionContext, targetPath: string, primPath: string) => boolean {
        const tok = this.peek();
        if (tok?.kind === "ident" && String(tok.value).toLowerCase() === "not") {
            this.next();
            const inner = this.parseUnary();
            return (ctx, t, p) => !inner(ctx, t, p);
        }
        if (tok?.kind === "punct" && (tok.value === "!" || tok.value === "~")) {
            this.next();
            const inner = this.parseUnary();
            return (ctx, t, p) => !inner(ctx, t, p);
        }
        return this.parseAtom();
    }

    /**
     * 解析谓词参数值（字符串、数字、布尔值、`inf` 或标识符）。
     */
    private parseValue(): any {
        const tok = this.next();
        if (!tok) throw new Error(`SdfPredicateExpression 语法错误：缺少参数（${this.source}）`);
        if (tok.kind === "string" || tok.kind === "number") return tok.value;
        if (tok.kind === "ident") {
            const lower = String(tok.value).toLowerCase();
            if (lower === "true") return true;
            if (lower === "false") return false;
            if (lower === "inf") return Infinity;
            const num = Number(tok.value);
            if (tok.value !== "" && !Number.isNaN(num)) return num;
            return tok.value;
        }
        throw new Error(`SdfPredicateExpression 语法错误：意外 token "${tok.value}"（${this.source}）`);
    }

    /**
     * 解析谓词参数，支持 `name: args`（冒号风格）与 `name(args)`（括号风格）。
     *
     * @param kind 参数列表风格：`colon` 或 `paren`。
     */
    private parseArgs(kind: "colon" | "paren"): Array<{ 
        /**
         * 命名参数的名称；位置参数为 undefined。
         */
        name?: string; 
        /**
         * 参数值。
         */
        value: any }> {
        const args: Array<{ 
            /**
             * 命名参数的名称；位置参数为 undefined。
             */
            name?: string; 
            /**
             * 参数值。
             */
            value: any }> = [];
        if (kind === "paren") {
            if (this.peek()?.kind === "punct" && this.peek()!.value === ")") { this.next(); return args; }
        }
        while (this.pos < this.tokens.length) {
            const tok = this.peek();
            if (!tok) break;
            if (kind === "paren" && tok.kind === "punct" && tok.value === ")") { this.next(); break; }
            if (tok.kind === "ident" && this.tokens[this.pos + 1]?.kind === "punct" && this.tokens[this.pos + 1]!.value === "=") {
                const name = String(this.next()!.value);
                this.next(); // '='
                args.push({ name, value: this.parseValue() });
            } else {
                args.push({ value: this.parseValue() });
            }
            const sep = this.peek();
            if (sep && sep.kind === "punct" && sep.value === ",") { this.next(); continue; }
            if (kind === "colon") {
                // 冒号风格调用持续到空白或运算符；词法分析器已丢弃空白，
                // 因此遇到非值 token 时停止。
                if (sep && (sep.kind === "ident" || sep.kind === "number" || sep.kind === "string")) continue;
            }
            if (kind === "paren" && sep && sep.kind === "punct" && sep.value === ")") { this.next(); break; }
            if (kind === "paren") break;
        }
        return args;
    }

    /**
     * 解析单个谓词调用或括号分组，并返回求值闭包。
     */
    private parseAtom(): (ctx: PathExpressionContext, targetPath: string, primPath: string) => boolean {
        const tok = this.next();
        if (!tok) throw new Error(`SdfPredicateExpression 语法错误：缺少谓词（${this.source}）`);
        if (tok.kind === "punct" && tok.value === "(") {
            const inner = this.parseOr();
            const close = this.next();
            if (!close || close.kind !== "punct" || close.value !== ")") {
                throw new Error(`SdfPredicateExpression 语法错误：缺少 ")"（${this.source}）`);
            }
            return inner;
        }
        if (tok.kind !== "ident") {
            throw new Error(`SdfPredicateExpression 语法错误：期望谓词函数名（${this.source}）`);
        }
        const name = String(tok.value);
        let args: Array<{ 
            /**
             * 命名参数的名称；位置参数为 undefined。
             */
            name?: string; 
            /**
             * 参数值。
             */
            value: any }> = [];
        const nextTok = this.peek();
        if (nextTok?.kind === "punct" && nextTok.value === ":") {
            this.next();
            args = this.parseArgs("colon");
        } else if (nextTok?.kind === "punct" && nextTok.value === "(") {
            this.next();
            args = this.parseArgs("paren");
        }
        return evaluatePredicateCall({ name, args }, this.source);
    }
}

/**
 * 解析并求值 SdfPredicateExpression，返回相对于给定 prim 的布尔结果。
 *
 * @param text 谓词表达式文本。
 * @param ctx 路径表达式上下文（prim 信息解析与限制回调）。
 * @param targetPath 被匹配的目标路径。
 * @param primPath 用于谓词求值的 prim 路径（默认与 target 相同）。
 */
export function evaluatePredicateExpression(
    text: string,
    ctx: PathExpressionContext,
    targetPath = "",
    primPath = ""
): boolean {
    const parser = new PredicateParser(lexPredicate(text), text);
    return parser.parse()(ctx, targetPath, primPath);
}

/**
 * 按名称读取谓词参数，找不到时回退到第 `index` 个位置参数。
 *
 * @param args 谓词参数列表。
 * @param name 参数名。
 * @param index 位置参数索引（默认 0）。
 */
function argValue(args: Array<{ 
    /**
     * 命名参数的名称；位置参数为 undefined。
     */
    name?: string; 
    /**
     * 参数值。
     */
    value: any }>, name: string, index = 0): any {
    const named = args.find(a => a.name === name);
    if (named) return named.value;
    const positional = args.filter(a => !a.name);
    return positional[index]?.value;
}

/**
 * 构造某个 SdfPredicate 调用的求值函数，实现 defined、active、type/isa、kind、hasapi、purpose 等谓词。
 *
 * @param call 谓词调用（名称与参数）。
 * @param source 原始谓词文本（用于限制消息）。
 */
function evaluatePredicateCall(
    call: PredCall,
    source: string
): (ctx: PathExpressionContext, targetPath: string, primPath: string) => boolean {
    const fn = call.name.toLowerCase();
    return (ctx, targetPath, primPath) => {
        const resolved = ctx.resolvePrim?.(primPath);
        const metadata = resolved?.metadata ?? {};
        const propValue = 
            /**
             * 读取 prim 上指定属性的常量值（含首个时间采样值）。
             *
             * @param name 属性名。
             */
            (name: string): any => {
            const prop = resolved?.properties?.[name];
            if (!prop) return undefined;
            if (prop.hasValue) return prop.value;
            if (Array.isArray(prop.timeSamples) && prop.timeSamples.length > 0) return prop.timeSamples[0].value;
            return undefined;
        };
        const equalish = 
            /**
             * 比较值是否相等；数组按元素任一匹配视为相等。
             *
             * @param actual 实际值。
             * @param expected 期望值。
             */
            (actual: any, expected: any): boolean => {
            if (Array.isArray(actual)) return actual.some(v => String(v) === String(expected));
            return String(actual) === String(expected);
        };
        const boolArg = 
            /**
             * 读取 `value` 参数并转换为布尔值，缺省时使用 `defaultValue`。
             *
             * @param defaultValue 参数缺省时的回退布尔值（默认 true）。
             */
            (defaultValue = true): boolean => {
            const v = argValue(call.args, "value", 0);
            if (v === undefined) return defaultValue;
            if (typeof v === "boolean") return v;
            if (typeof v === "number") return v !== 0;
            return /^(?:1|y|yes|true)/i.test(String(v));
        };
        const positional = call.args.filter(a => !a.name).map(a => a.value);
        const primitiveGlob = 
            /**
             * 用通配符模式匹配给定字符串。
             *
             * @param pattern 通配符模式。
             * @param value 待匹配的值。
             */
            (pattern: string, value: string): boolean => wildcardSegmentRegex(pattern).test(value);
        switch (fn) {
            case "defined": {
                const isDefined = !!resolved && resolved.defined !== false;
                return isDefined === boolArg(true);
            }
            case "active": return metadata.active === undefined ? true : !!metadata.active;
            case "instance": return !!metadata.instanceable;
            case "specifier": {
                if (positional.length === 0) return equalish(resolved?.specifier ?? "def", argValue(call.args, "value"));
                return positional.some(v => equalish(resolved?.specifier ?? "def", v));
            }
            case "type":
            case "isa": {
                const strict = call.args.some(a => a.name === "strict" && Boolean(a.value));
                const names = positional.length > 0
                    ? positional.map(String)
                    : [String(argValue(call.args, "typeName") ?? argValue(call.args, "value"))];
                const schemas: string[] = [resolved?.typeName ?? "", ...(Array.isArray(metadata.apiSchemas) ? metadata.apiSchemas : [])];
                if (!strict) {
                    for (const inherited of [...(Array.isArray(metadata.inherits) ? metadata.inherits : [])]) {
                        schemas.push(String(inherited).split("/").pop() ?? "");
                    }
                }
                return names.some(n => schemas.some(s => s === n || (!strict && s.endsWith(n))));
            }
            case "kind": {
                const strict = call.args.some(a => a.name === "strict" && Boolean(a.value));
                const kinds = positional.length > 0 ? positional.map(String) : [String(argValue(call.args, "kind") ?? argValue(call.args, "value"))];
                const kind = metadata.kind;
                if (typeof kind !== "string") return false;
                return kinds.some(k => kind === k || (!strict && (kind.startsWith(k) || k.startsWith(kind))));
            }
            case "abstract": {
                const isAbstract = resolved?.specifier === "class" || metadata.abstract === true;
                return isAbstract === boolArg(true);
            }
            case "model": {
                const kind = typeof metadata.kind === "string" ? metadata.kind : "";
                const isModel = kind === "component" || kind === "assembly" || kind === "group";
                return isModel === boolArg(true);
            }
            case "group": {
                const isGroup = metadata.kind === "group";
                return isGroup === boolArg(true);
            }
            case "variant": {
                const selections = metadata.variants;
                if (!selections || typeof selections !== "object") return false;
                for (const arg of call.args) {
                    if (!arg.name) continue;
                    const selected = (selections as Record<string, any>)[arg.name];
                    if (typeof selected !== "string" || !primitiveGlob(String(arg.value), selected)) return false;
                }
                return call.args.some(a => !!a.name);
            }
            case "hasapi": {
                const names = positional.length > 0
                    ? positional.map(String)
                    : [String(argValue(call.args, "apiSchema") ?? argValue(call.args, "value"))];
                const applied = Array.isArray(metadata.apiSchemas) ? metadata.apiSchemas.map(String) : [];
                return names.some(n => {
                    const instanceName = call.args.find(a => a.name === "instanceName")?.value;
                    if (instanceName !== undefined) {
                        return applied.some(a => a === `${n}:${instanceName}` || a.startsWith(`${n}:`) && a.endsWith(`:${instanceName}`));
                    }
                    return applied.some(a => a === n || a.startsWith(n + ":"));
                });
            }
            case "purpose": return equalish(propValue("purpose") ?? "default", argValue(call.args, "value") ?? "default");
            case "vis":
            case "visibility": return equalish(propValue("visibility") ?? "inherited", argValue(call.args, "value") ?? "inherited");
            case "name": {
                const expected = String(argValue(call.args, "value") ?? "");
                const name = primPath.slice(primPath.lastIndexOf("/") + 1);
                return wildcardSegmentRegex(expected).test(name);
            }
            case "path": {
                const expected = String(argValue(call.args, "value") ?? "");
                return wildcardSegmentRegex(expected).test(primPath);
            }
            case "match": {
                const expected = String(argValue(call.args, "value") ?? argValue(call.args, "pattern") ?? "");
                return wildcardSegmentRegex(expected).test(primPath) || wildcardSegmentRegex(expected).test(targetPath);
            }
            case "mode": {
                const expected = String(argValue(call.args, "value") ?? argValue(call.args, "mode") ?? "");
                const mode = metadata.mode ?? metadata.collectionMode;
                return mode === undefined || equalish(mode, expected);
            }
            case "isassembly": return resolved?.typeName === "Assembly";
            case "isgroup": return metadata.kind === "group";
            case "ismodel": return typeof metadata.kind === "string" && metadata.kind.length > 0;
            case "isabstract": return metadata.kind === "abstract";
            default:
                ctx.limitation?.(`不支持的 SdfPredicate 函数 "${call.name}"（${source}）`);
                return false;
        }
    };
}

// ---------------------------------------------------------------------------
// 模式解析与匹配
// ---------------------------------------------------------------------------

/**
 * 规范化 prim 路径：合并连续斜杠并去除末尾斜杠（根路径除外）。
 *
 * @param path 原始路径。
 */
function normalizePath(path: string): string {
    if (!path) return "";
    let out = path.replace(/\/+/g, "/");
    if (out.length > 1 && out.endsWith("/")) out = out.slice(0, -1);
    return out;
}

/**
 * 把相对路径模式（`.`、`..`、`./`、`../` 等）解析为基于锚点路径的绝对模式。
 *
 * @param pattern 原始模式文本。
 * @param anchorPath 相对模式所基于的锚点路径（默认 `/`）。
 */
export function makePatternAbsolute(pattern: string, anchorPath = "/"): string {
    if (!pattern) return pattern;
    if (pattern.startsWith("/")) return pattern;
    const anchor = normalizePath(anchorPath || "/");
    if (pattern === ".") return anchor;
    if (pattern.startsWith("./")) return normalizePath(anchor + "/" + pattern.slice(2));
    if (pattern === "..") return normalizePath(anchor.slice(0, anchor.lastIndexOf("/")) || "/");
    if (pattern.startsWith("../")) {
        let a = anchor;
        let rest = pattern;
        while (rest.startsWith("../")) {
            rest = rest.slice(3);
            a = a.slice(0, a.lastIndexOf("/")) || "/";
        }
        return normalizePath(a + "/" + rest);
    }
    if (pattern.startsWith(".//")) return normalizePath(anchor + "/" + pattern.slice(1));
    if (pattern.includes(".")) {
        // 相对锚点的属性模式（例如 `primvars:foo` 或
        // `.attr`）：没有 prim 分隔符时，把锚点 prim 作为前缀。
    }
    return normalizePath(anchor + "/" + pattern);
}

/**
 * 递归把表达式 AST 中的相对模式与引用路径转为绝对路径。
 *
 * @param node 表达式 AST 节点。
 * @param anchorPath 锚点路径（默认 `/`）。
 */
export function makeExpressionAbsolute(node: PathExprNode, anchorPath = "/"): PathExprNode {
    if (node.kind === "pattern") {
        return { kind: "pattern", text: makePatternAbsolute(node.text, anchorPath) };
    }
    if (node.kind === "ref") {
        if (!node.path || node.name === "_") return node;
        const path = node.path.startsWith("/") ? node.path : makePatternAbsolute(node.path, anchorPath);
        return { kind: "ref", path, name: node.name };
    }
    if (node.kind === "not") return { kind: "not", operand: makeExpressionAbsolute(node.operand, anchorPath) };
    return {
        kind: "binary",
        op: node.op,
        left: makeExpressionAbsolute(node.left, anchorPath),
        right: makeExpressionAbsolute(node.right, anchorPath)
    };
}

/**
 * 用带记忆化的递归把模式元素（含 `//` 跨越段与内嵌谓词）与目标段序列匹配。
 *
 * @param patternElements 模式元素列表（来自 `parsePatternBody`）。
 * @param targetSegments 目标路径拆分后的段列表。
 * @param basePath 谓词求值时使用的基路径。
 * @param ctx 路径表达式上下文。
 * @param isProperty 是否在匹配属性路径段（而非 prim 段）。
 */
function matchElements(
    patternElements: string[],
    targetSegments: string[],
    basePath: string,
    ctx: PathExpressionContext,
    isProperty: boolean
): boolean {
    // 把每个模式元素转换为 {stretch} 或 {regex, predicates}。
    const patterns = patternElements.map(el => {
        if (el === "//") return { stretch: true as const };
        if (el === "..") return { stretch: false, parent: true };
        const { base, predicates } = splitElementPredicates(el);
        return {
            stretch: false as const,
            parent: false,
            regex: wildcardSegmentRegex(base || "*"),
            predicates
        };
    });
    const target = targetSegments;
    if (!isProperty) {
        // 对匹配段所表示的 prim 路径检查谓词。
        const matchesElementAt = 
            /**
             * 校验某个模式元素是否匹配目标段，并在存在内嵌谓词时对相应 prim 路径求值。
             *
             * @param ptn 已转换的模式元素（正则与谓词）。
             * @param segIndex 目标段索引。
             */
            (ptn: any, segIndex: number): boolean => {
            if (!ptn.regex.test(target[segIndex])) return false;
            if (ptn.predicates.length > 0) {
                const path = (basePath === "/" ? "" : basePath) + "/" + target.slice(0, segIndex + 1).join("/");
                for (const pred of ptn.predicates) {
                    let ok = false;
                    try {
                        ok = evaluatePredicateExpression(pred, ctx, path, path);
                    } catch (error) {
                        ctx.limitation?.(`谓词表达式解析失败 "${pred}": ${error instanceof Error ? error.message : String(error)}`);
                        ok = false;
                    }
                    if (!ok) return false;
                }
            }
            return true;
        };
        const memo = new Map<string, boolean>();
        const rec = 
            /**
             * 记忆化递归：判断模式从 `pi` 起能否匹配目标从 `ti` 起的段序列。
             *
             * @param pi 模式元素索引。
             * @param ti 目标段索引。
             */
            (pi: number, ti: number): boolean => {
            const key = `${pi},${ti}`;
            const cached = memo.get(key);
            if (cached !== undefined) return cached;
            let result = false;
            if (pi === patterns.length) {
                result = ti === target.length;
            } else if (patterns[pi].stretch) {
                // 匹配零个或多个段。
                for (let skip = ti; skip <= target.length; skip++) {
                    if (rec(pi + 1, skip)) { result = true; break; }
                }
            } else if (patterns[pi].parent) {
                result = false;
            } else if (ti < target.length) {
                result = matchesElementAt(patterns[pi], ti) && rec(pi + 1, ti + 1);
            }
            memo.set(key, result);
            return result;
        };
        return rec(0, 0);
    }
    // 用 `.`（以及可能的 `/`）分隔的属性模式元素。
    const pp = patterns;
    const memo = new Map<string, boolean>();
    const rec = 
        /**
         * 属性段匹配的记忆化递归。
         *
         * @param pi 属性模式元素索引。
         * @param ti 属性目标段索引。
         */
        (pi: number, ti: number): boolean => {
        const key = `${pi},${ti}`;
        const cached = memo.get(key);
        if (cached !== undefined) return cached;
        let result = false;
        if (pi === pp.length) result = ti === target.length;
        else if (pp[pi].stretch) {
            for (let skip = ti; skip <= target.length; skip++) {
                if (rec(pi + 1, skip)) { result = true; break; }
            }
        } else if (!pp[pi].parent && ti < target.length && pp[pi].regex!.test(target[ti])) {
            let predOk = true;
            if (!pp[pi].parent && (pp[pi] as any).predicates?.length) {
                for (const pred of (pp[pi] as any).predicates) {
                    try {
                        predOk = predOk && evaluatePredicateExpression(pred, ctx, basePath, basePath);
                    } catch { predOk = false; }
                }
            }
            result = predOk && rec(pi + 1, ti + 1);
        }
        memo.set(key, result);
        return result;
    };
    return rec(0, 0);
}

/**
 * 判断目标路径（prim 或属性）是否匹配给定的 SdfPathPattern（含相对锚点解析、`//`、通配符与内嵌谓词）。
 *
 * @param patternText 路径模式文本。
 * @param targetPath 目标 prim 或属性路径。
 * @param ctx 路径表达式上下文。
 */
export function matchPathPattern(
    patternText: string,
    targetPath: string,
    ctx: PathExpressionContext = {}
): boolean {
    if (!patternText) return false;
    let pattern = patternText;
    if (!pattern.startsWith("/")) {
        pattern = makePatternAbsolute(pattern, ctx.anchorPath ?? "/");
    }
    const { prim: primPattern, property } = splitPrimAndProperty(pattern);
    const targetNormalized = normalizePath(targetPath);
    // 把目标拆分为 prim 路径与属性路径。
    let targetPrim = targetNormalized;
    let targetProp: string | undefined;
    const lastDot = targetNormalized.lastIndexOf(".");
    const lastSlash = targetNormalized.lastIndexOf("/");
    if (lastDot > lastSlash) {
        targetPrim = targetNormalized.slice(0, lastDot);
        targetProp = targetNormalized.slice(lastDot + 1);
    }
    if (property !== undefined) {
        if (targetProp === undefined) return false;
        const primSegs = targetPrim.split("/").filter(Boolean);
        const primElements = parsePatternBody(primPattern);
        if (!matchElements(primElements, primSegs, "/", ctx, false)) return false;
        const propSegs = targetProp.split(".");
        const propElements = property.split("/").flatMap(part => part.split(/\.(?![^\[]*\])/));
        return matchElements(propElements, propSegs, targetPrim, ctx, true);
    }
    if (targetProp !== undefined) {
        // 仅 prim 的模式只匹配 prim 本身，不匹配属性。
        return false;
    }
    const primSegs = targetPrim.split("/").filter(Boolean);
    const primElements = parsePatternBody(primPattern);
    return matchElements(primElements, primSegs, "/", ctx, false);
}

// ---------------------------------------------------------------------------
// 表达式求值
// ---------------------------------------------------------------------------

/**
 * 递归求值路径表达式 AST 节点对目标路径的成员资格。
 *
 * @param node 表达式 AST 节点。
 * @param targetPath 目标路径。
 * @param ctx 路径表达式上下文。
 */
export function evaluatePathExpressionNode(
    node: PathExprNode,
    targetPath: string,
    ctx: PathExpressionContext = {}
): boolean {
    switch (node.kind) {
        case "pattern":
            return matchPathPattern(node.text, targetPath, ctx);
        case "ref": {
            const resolved = ctx.resolveReference?.({ path: node.path, name: node.name }, targetPath);
            return resolved === undefined ? false : resolved;
        }
        case "not":
            return !evaluatePathExpressionNode(node.operand, targetPath, ctx);
        case "binary": {
            const left = evaluatePathExpressionNode(node.left, targetPath, ctx);
            if (node.op === "+") return left || evaluatePathExpressionNode(node.right, targetPath, ctx);
            if (node.op === "&") return left && evaluatePathExpressionNode(node.right, targetPath, ctx);
            return left && !evaluatePathExpressionNode(node.right, targetPath, ctx);
        }
    }
}

/**
 * 求值路径表达式（文本或已解析 AST）是否包含目标路径。
 *
 * @param expression 路径表达式文本或 AST。
 * @param targetPath 目标路径。
 * @param ctx 路径表达式上下文。
 */
export function evaluatePathExpression(
    expression: string | PathExprNode,
    targetPath: string,
    ctx: PathExpressionContext = {}
): boolean {
    const ast = typeof expression === "string" ? parsePathExpression(expression) : expression;
    return evaluatePathExpressionNode(ast, targetPath, ctx);
}

/**
 * 判断表达式文本是否能被成功解析。
 *
 * @param expression 要检查的表达式文本。
 */
export function isValidPathExpression(expression: string): boolean {
    try {
        parsePathExpression(expression);
        return true;
    } catch {
        return false;
    }
}

/**
 * 在命名空间 relocate 之后，重写 SdfPathExpression 文本中模式与表达式引用里的绝对路径前缀。
 *
 * @param expression 原始表达式文本。
 * @param source 要替换的旧路径前缀。
 * @param target 新路径前缀。
 */
export function rewritePathExpressionPrefix(
    expression: string,
    source: string,
    target: string
): string {
    if (!expression || !source || source === "/" || source === target) return expression;
    const esc = source.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // 匹配未嵌入标识符、且其后为路径分隔符、表达式运算符、属性点、
    // 结尾或空白的 source。
    const regex = new RegExp(
        `(?<![A-Za-z0-9_])${esc}(?=$|[/\\\\\\s(){}\\[\\]&|+~!,:]|\\.)`,
        "g"
    );
    return expression.replace(regex, target);
}
