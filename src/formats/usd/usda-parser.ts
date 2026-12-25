/**
 * USDA 文本图层解析器（OpenUSD Sdf 1.4.x 文本语法，并包含 1.2 扩展：
 * 样条与数组编辑）。
 *
 * 实现图层/prim/属性元数据、def/over/class 说明符、嵌套 prim、
 * 带类型属性（数组、元组、矩阵、asset、路径、时间采样、数组编辑与
 * 样条）、relationship、references、inherits/specializes、variantSet、
 * list-op、字典与字符串。
 */
import type {
    UsdArrayEdit,
    UsdArrayEditInstruction,
    UsdLayer,
    UsdListOp,
    UsdPrimSpec,
    UsdPropertySpec,
    UsdReference,
    UsdSpecifier,
    UsdSpline,
    UsdSplineExtrapolation,
    UsdSplineKnot,
    UsdSplineTangent,
    UsdSubLayer,
    UsdTimeSample,
    UsdVariantBody
} from "./types.js";
import { applyListOp } from "./list-op.js";

const MAX_PARSER_DEPTH = 128;
const MAX_PRIMS = 100_000;
const MAX_ARRAY_ITEMS = 10_000_000;
const MAX_STRING_LENGTH = 16 * 1024 * 1024;

type TokenKind = "ident" | "string" | "number" | "asset" | "path" | "punct";

interface Token {
    /**
     * token 种类（标识符、字符串、数字、asset、模式路径或标点）。
     */
    kind: TokenKind;
    /**
     * 解析后的 token 值。
     */
    value: any;
    /**
     * 源码中的原始文本。
     */
    raw: string;
    /**
     * token 起始行号（从 1 开始）。
     */
    line: number;
    /**
     * token 在源码中的起始字符偏移。
     */
    offset: number;
}

const LIST_OPS = new Set(["add", "append", "prepend", "delete", "reorder"]);
const QUALIFIERS = new Set(["uniform", "varying", "custom", "config"]);
const REFERENCE_KEYS = new Set(["references", "payload"]);
const PATH_LIST_KEYS = new Set(["inherits", "specializes"]);
const KNOWN_LIST_OP_FIELDS = new Set([
    "references", "payload", "inherits", "specializes", "apiSchemas",
    "variantSets", "subLayers"
]);
const TYPE_NAME_PATTERN =
    /^(?:bool|uchar|int|uint|int64|uint64|half|float|double|string|token|asset|timecode|duration|pathExpression|point[234][dfh]?|vector[234][dfh]?|normal[234][dfh]?|color[34][dfh]?|texCoord[23][dfh]?|quat[dfh]?|matrix[234]d|frame4d|dictionary|half[234]|int[234]|float[234]|double[234]|uchar[234]|uvec[234]|rel)$/;

const END_INDEX = Number.MIN_SAFE_INTEGER;

class UsdaTokenizer {
    /**
     * 待词法分析的源代码。
     */
    private readonly src: string;
    /**
     * 当前扫描位置。
     */
    private pos: number;
    /**
     * 当前行号（从 1 开始）。
     */
    private line: number;

    /**
     * 创建 USDA 词法分析器。
     *
     * @param src 源文本。
     * @param startOffset 开始扫描的字符偏移。
     * @param startLine 开始扫描的行号。
     */
    constructor(src: string, startOffset: number, startLine: number) {
        this.src = src;
        this.pos = startOffset;
        this.line = startLine;
    }

    /**
     * 抛出带行号与偏移的 USDA 词法错误。
     *
     * @param message 错误说明。
     * @param line 出错行号（默认当前行）。
     * @param offset 出错字符偏移（默认当前位置）。
     */
    private fail(message: string, line = this.line, offset = this.pos): never {
        throw new Error(`USDA 词法错误（第 ${line} 行，偏移 ${offset}）：${message}`);
    }

    /**
     * 消费当前换行符（CRLF 视为一个换行）并递增行号。
     */
    private advanceNewline(): void {
        const ch = this.src[this.pos++];
        if (ch === "\r" && this.src[this.pos] === "\n") this.pos++;
        this.line++;
    }

    /**
     * 跳过空白、换行、`#` 注释以及 `//` 行注释与块注释。
     */
    private skipTrivia(): void {
        const src = this.src;
        while (this.pos < src.length) {
            const ch = src[this.pos];
            if (ch === " " || ch === "\t" || ch === "\ufeff" || ch === "\v" || ch === "\f") {
                this.pos++;
            } else if (ch === "\n" || ch === "\r") {
                this.advanceNewline();
            } else if (ch === "#") {
                while (this.pos < src.length && src[this.pos] !== "\n" && src[this.pos] !== "\r") this.pos++;
            } else if (ch === "/" && src[this.pos + 1] === "/") {
                this.pos += 2;
                while (this.pos < src.length && src[this.pos] !== "\n" && src[this.pos] !== "\r") this.pos++;
            } else if (ch === "/" && src[this.pos + 1] === "*") {
                const startLine = this.line;
                this.pos += 2;
                let closed = false;
                while (this.pos < src.length) {
                    if (src[this.pos] === "*" && src[this.pos + 1] === "/") {
                        this.pos += 2;
                        closed = true;
                        break;
                    }
                    if (src[this.pos] === "\n" || src[this.pos] === "\r") this.advanceNewline();
                    else this.pos++;
                }
                if (!closed) this.fail("块注释未闭合（缺少 */）", startLine, this.pos);
            } else {
                break;
            }
        }
    }

    /**
     * 读取并返回下一个 token；到达文件末尾时返回 null。
     */
    public next(): Token | null {
        this.skipTrivia();
        const src = this.src;
        if (this.pos >= src.length) return null;
        const start = this.pos;
        const line = this.line;
        const ch = src[this.pos];

        if (ch === '"' || ch === "'") return this.readString(line);
        if (ch === "@") return this.readAsset(line);
        if (ch === "<") return this.readPath(line);
        if (ch === "-" && (this.isDigit(src[this.pos + 1]) || src[this.pos + 1] === "." ||
            src.startsWith("-inf", this.pos) || src.startsWith("-nan", this.pos))) {
            return this.readNumber(line, start);
        }
        if (this.isDigit(ch) || (ch === "." && this.isDigit(src[this.pos + 1]))) {
            return this.readNumber(line, start);
        }
        if (ch === "{" || ch === "}" || ch === "(" || ch === ")" || ch === "[" || ch === "]" ||
            ch === "=" || ch === "," || ch === ";" || ch === ":" || ch === ".") {
            this.pos++;
            return { kind: "punct", value: ch, raw: ch, line, offset: start };
        }
        // 单独的 `+` 不是合法 token；`+` 只可能出现在
        // 字符串内部的表达式里。因此继续拒绝独立的加号。
        if (ch === "+") this.fail(`非法字符 "${ch}"`, line, start);
        return this.readIdentifier(line, start);
    }

    /**
     * 判断字符是否为 ASCII 数字。
     *
     * @param ch 要检查的字符。
     */
    private isDigit(ch: string | undefined): boolean {
        return ch !== undefined && ch >= "0" && ch <= "9";
    }

    /**
     * 读取标识符 token（允许内部含命名空间冒号），直到分隔符。
     *
     * @param line token 起始行号。
     * @param start token 起始字符偏移。
     */
    private readIdentifier(line: number, start: number): Token {
        const src = this.src;
        while (this.pos < src.length) {
            const ch = src[this.pos];
            if (/\s/.test(ch) || "{}()[]=,;.\"'@<>".includes(ch) || ch === "#") break;
            if (ch === ":") {
                const next = src[this.pos + 1];
                if (!next || /[\s{}()\[\]=,;.\"'@<>]/.test(next)) break;
            }
            if (ch === "/" && (src[this.pos + 1] === "/" || src[this.pos + 1] === "*")) break;
            this.pos++;
        }
        if (this.pos === start) this.fail(`无法识别的 token "${src[start]}"`, line, start);
        const raw = src.slice(start, this.pos);
        return { kind: "ident", value: raw, raw, line, offset: start };
    }

    /**
     * 读取数字 token，支持十进制、指数形式以及 `inf` 与 `nan`。
     *
     * @param line token 起始行号。
     * @param start token 起始字符偏移。
     */
    private readNumber(line: number, start: number): Token {
        const src = this.src;
        const len = src.length;
        let p = this.pos;
        const first = src.charCodeAt(p);
        const negative = first === 45;
        if (negative) p++;
        let fastInteger = true;
        let magnitude = 0;
        let overflow = false;
        if (src.startsWith("inf", p)) {
            p += 3;
            fastInteger = false;
        } else if (src.startsWith("nan", p)) {
            p += 3;
            fastInteger = false;
        } else {
            const intStart = p;
            while (p < len) {
                const code = src.charCodeAt(p);
                if (code < 48 || code > 57) break;
                if (!overflow) {
                    const digit = code - 48;
                    if (magnitude > (Number.MAX_SAFE_INTEGER - digit) / 10) overflow = true;
                    else magnitude = magnitude * 10 + digit;
                }
                p++;
            }
            if (p === intStart && src.charCodeAt(p) !== 46) this.fail("非法数字字面量", line, start);
            if (src.charCodeAt(p) === 46) {
                fastInteger = false;
                p++;
                while (p < len) {
                    const code = src.charCodeAt(p);
                    if (code < 48 || code > 57) break;
                    p++;
                }
            }
            const expCode = src.charCodeAt(p);
            if (expCode === 101 || expCode === 69) {
                fastInteger = false;
                p++;
                const signCode = src.charCodeAt(p);
                if (signCode === 43 || signCode === 45) p++;
                const expStart = p;
                while (p < len) {
                    const code = src.charCodeAt(p);
                    if (code < 48 || code > 57) break;
                    p++;
                }
                if (p === expStart) this.fail("数字指数缺少位数", line, start);
            }
        }
        if (p < len) {
            const suffix = src.charCodeAt(p);
            if ((suffix >= 65 && suffix <= 90) || (suffix >= 97 && suffix <= 122) || suffix === 95 || suffix === 46) {
                this.fail(`非法数字字面量 "${src.slice(start, p + 1)}"`, line, start);
            }
        }
        const raw = src.slice(start, p);
        let value: number;
        if (fastInteger) {
            if (overflow) {
                value = Number(raw);
            } else {
                value = negative ? -magnitude : magnitude;
            }
        } else if (raw === "inf") value = Infinity;
        else if (raw === "-inf") value = -Infinity;
        else if (raw === "nan" || raw === "-nan") value = NaN;
        else {
            value = Number(raw);
            if (Number.isNaN(value)) {
                this.fail(`无法解析数字 "${raw}"`, line, start);
            }
        }
        this.pos = p;
        return { kind: "number", value, raw, line, offset: start };
    }

    /**
     * 读取字符串中的反斜杠转义序列并返回其对应字符。
     */
    private readEscape(): string {
        const src = this.src;
        this.pos++; // 反斜杠
        if (this.pos >= src.length) this.fail("字符串转义序列截断", this.line, this.pos);
        const ch = src[this.pos++];
        switch (ch) {
            case "\\": return "\\";
            case '"': return '"';
            case "'": return "'";
            case "a": return "\x07";
            case "b": return "\b";
            case "f": return "\f";
            case "n": return "\n";
            case "r": return "\r";
            case "t": return "\t";
            case "v": return "\v";
            case "0": case "1": case "2": case "3": case "4": case "5": case "6": case "7": {
                let oct = ch;
                while (oct.length < 3 && src[this.pos] >= "0" && src[this.pos] <= "7") oct += src[this.pos++];
                return String.fromCharCode(Number.parseInt(oct, 8) & 0xff);
            }
            case "x": {
                let hex = "";
                while (hex.length < 2 && /[0-9a-fA-F]/.test(src[this.pos] ?? "")) hex += src[this.pos++];
                return String.fromCharCode(hex.length === 0 ? 0 : Number.parseInt(hex, 16));
            }
            case "u": {
                const hex = src.slice(this.pos, this.pos + 4);
                if (!/^[0-9a-fA-F]{4}$/.test(hex)) this.fail("\\u 转义需要 4 位十六进制数字", this.line, this.pos);
                this.pos += 4;
                return String.fromCharCode(Number.parseInt(hex, 16));
            }
            case "U": {
                const hex = src.slice(this.pos, this.pos + 8);
                if (!/^[0-9a-fA-F]{8}$/.test(hex)) this.fail("\\U 转义需要 8 位十六进制数字", this.line, this.pos);
                this.pos += 8;
                return String.fromCodePoint(Number.parseInt(hex, 16));
            }
            default:
                return ch;
        }
    }

    /**
     * 读取单引号、双引号或三引号字符串，并处理转义与换行。
     *
     * @param line token 起始行号。
     */
    private readString(line: number): Token {
        const src = this.src;
        const quote = src[this.pos];
        const triple = src[this.pos + 1] === quote && src[this.pos + 2] === quote;
        const start = this.pos;
        this.pos += triple ? 3 : 1;
        const parts: string[] = [];
        let length = 0;
        while (this.pos < src.length) {
            const ch = src[this.pos];
            if (triple) {
                if (ch === quote && src[this.pos + 1] === quote && src[this.pos + 2] === quote) {
                    this.pos += 3;
                    return { kind: "string", value: parts.join(""), raw: src.slice(start, this.pos), line, offset: start };
                }
            } else if (ch === quote) {
                this.pos++;
                return { kind: "string", value: parts.join(""), raw: src.slice(start, this.pos), line, offset: start };
            }
            if (ch === "\n" || ch === "\r") {
                if (!triple) this.fail("单行字符串未闭合（缺少结束引号）", line, start);
                parts.push("\n");
                this.advanceNewline();
                length += 1;
            } else if (ch === "\\") {
                const escaped = this.readEscape();
                parts.push(escaped);
                length += escaped.length;
            } else {
                parts.push(ch);
                this.pos++;
                length++;
            }
            if (length > MAX_STRING_LENGTH) this.fail(`字符串长度超过限制 ${MAX_STRING_LENGTH}`, line, start);
        }
        this.fail("字符串未闭合（到达文件末尾）", line, start);
    }

    /**
     * 读取 `@asset@`（或 `@@@...@@@`）形式的资产路径。
     *
     * @param line token 起始行号。
     */
    private readAsset(line: number): Token {
        const src = this.src;
        const start = this.pos;
        const triple = src[this.pos + 1] === "@" && src[this.pos + 2] === "@";
        this.pos += triple ? 3 : 1;
        const parts: string[] = [];
        let length = 0;
        while (this.pos < src.length) {
            const ch = src[this.pos];
            if (triple) {
                if (ch === "@" && src[this.pos + 1] === "@" && src[this.pos + 2] === "@") {
                    // 结束定界符为 3..5 个 @；多出的 1–2 个 @ 属于路径内容。
                    let run = 0;
                    while (run < 2 && src[this.pos + 3 + run] === "@") run++;
                    for (let i = 0; i < run; i++) {
                        parts.push("@");
                        length++;
                    }
                    this.pos += 3 + run;
                    return { kind: "asset", value: parts.join(""), raw: src.slice(start, this.pos), line, offset: start };
                }
            } else if (ch === "@") {
                this.pos++;
                return { kind: "asset", value: parts.join(""), raw: src.slice(start, this.pos), line, offset: start };
            }
            if (ch === "\n" || ch === "\r") {
                this.fail("asset 路径未闭合（缺少 @）", line, start);
            }
            if (triple && ch === "\\" && src.startsWith("\\@@@", this.pos)) {
                parts.push("@@@");
                length += 3;
                this.pos += 4;
            } else if (!triple && ch === "\\" && src[this.pos + 1] === "@") {
                parts.push("@");
                this.pos += 2;
            } else {
                parts.push(ch);
                this.pos++;
            }
            length++;
            if (length > MAX_STRING_LENGTH) this.fail(`asset 路径超过长度限制 ${MAX_STRING_LENGTH}`, line, start);
        }
        this.fail("asset 路径未闭合（到达文件末尾）", line, start);
    }

    /**
     * 读取 `<path>` 形式的路径引用 token。
     *
     * @param line token 起始行号。
     */
    private readPath(line: number): Token {
        const src = this.src;
        const start = this.pos;
        this.pos++;
        while (this.pos < src.length) {
            const ch = src[this.pos];
            if (ch === ">") {
                const value = src.slice(start + 1, this.pos).trim();
                this.pos++;
                if (value.length > MAX_STRING_LENGTH) this.fail("路径引用超过长度限制", line, start);
                return { kind: "path", value, raw: src.slice(start, this.pos), line, offset: start };
            }
            if (ch === "\n" || ch === "\r") this.fail("路径引用未闭合（缺少 >）", line, start);
            this.pos++;
        }
        this.fail("路径引用未闭合（到达文件末尾）", line, start);
    }
}

/**
 * 判断值是否为非数组的普通对象。
 *
 * @param value 要检查的值。
 */
function isPlainObject(value: any): value is Record<string, any> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

class UsdaParser {
    /**
     * 待解析的 USDA 源文本。
     */
    private readonly src: string;
    /**
     * 图层标识符（用于错误消息与诊断）。
     */
    private readonly identifier: string;
    /**
     * 底层词法分析器。
     */
    private readonly tokenizer: UsdaTokenizer;
    /**
     * 向前查看时缓存的当前 token。
     */
    private buffered: Token | null = null;
    /**
     * 已解析的 prim 数量（用于上限检查）。
     */
    private primCount = 0;
    /**
     * 解析过程中记录的非致命限制信息。
     */
    private readonly limitations: string[] = [];
    /**
     * 从文件头解析出的格式版本。
     */
    private version = "1.0";

    /**
     * 校验并读取 USDA 文件头后创建解析器。
     *
     * @param src USDA 源文本。
     * @param identifier 图层标识符（用于错误消息）。
     */
    constructor(src: string, identifier: string) {
        this.src = src;
        this.identifier = identifier;
        const { offset, line, version } = this.readHeader(src);
        this.version = version;
        this.tokenizer = new UsdaTokenizer(src, offset, line);
    }

    /**
     * 抛出带行号、偏移与标识符上下文的 USDA 语法错误。
     *
     * @param message 错误说明。
     * @param token 出错位置的 token（缺省使用当前缓存 token）。
     */
    private fail(message: string, token?: Token | null): never {
        const at = token ?? this.buffered;
        const line = at?.line ?? this.versionLine();
        const offset = at?.offset ?? 0;
        throw new Error(`USDA 语法错误（第 ${line} 行，偏移 ${offset}，${this.identifier}）：${message}`);
    }

    /**
     * 返回文件头之后首行的行号（无换行时为 1）。
     */
    private versionLine(): number {
        const firstNewline = this.src.search(/[\r\n]/);
        return firstNewline < 0 ? 1 : 2;
    }

    /**
     * 校验 `#usda`/`#sdf` 文件头，返回正文起始偏移、行号与版本号。
     *
     * @param src 完整源文本。
     */
    private readHeader(src: string): { 
        /**
         * 文件头之后首个 token 的字符偏移。
         */
        offset: number; 
        /**
         * 文件头之后首个 token 所在行号。
         */
        line: number; 
        /**
         * 从 `#usda` / `#sdf` 头中提取的版本号。
         */
        version: string } {
        const stripped = src.charCodeAt(0) === 0xfeff ? src.slice(1) : src;
        const baseOffset = src.length - stripped.length;
        const match = /^[ \t]*#(?:usda|sdf)[ \t]+([0-9]+(?:\.[0-9]+)+)/.exec(stripped);
        if (!match) {
            throw new Error(`USDA 头部错误（${this.identifier}）：文件必须以 "#usda 1.0" 或 "#sdf 1.4.x" 开头。`);
        }
        let pos = match[0].length;
        while (pos < stripped.length && stripped[pos] !== "\n" && stripped[pos] !== "\r") pos++;
        if (pos < stripped.length) {
            if (stripped[pos] === "\r" && stripped[pos + 1] === "\n") pos += 2;
            else pos++;
        }
        return { offset: baseOffset + pos, line: pos < stripped.length ? 2 : 1, version: match[1] };
    }

    /**
     * 查看当前 token（必要时先从词法器读取并缓存）。
     */
    private current(): Token | null {
        if (this.buffered === null) this.buffered = this.tokenizer.next();
        return this.buffered;
    }

    /**
     * 读取并返回当前 token，同时清空缓存。
     */
    private next(): Token | null {
        const token = this.current();
        this.buffered = null;
        return token;
    }

    /**
     * 断言并消费一个指定标点符号。
     *
     * @param punct 期望的标点文本。
     */
    private expectPunct(punct: string): Token {
        const token = this.next();
        if (!token || token.kind !== "punct" || token.value !== punct) {
            this.fail(`期望 "${punct}"，实际 ${token ? `"${token.raw}"` : "文件末尾"}`, token);
        }
        return token;
    }

    /**
     * 断言并消费一个标识符（可选限定其文本）。
     *
     * @param expected 期望的标识符文本；未指定时接受任意标识符。
     */
    private expectIdent(expected?: string): Token {
        const token = this.next();
        if (!token || token.kind !== "ident" || (expected !== undefined && token.value !== expected)) {
            this.fail(`期望 ${expected ?? "标识符"}，实际 ${token ? `"${token.raw}"` : "文件末尾"}`, token);
        }
        return token;
    }

    /**
     * 断言并消费一个字符串 token。
     */
    private expectString(): Token {
        const token = this.next();
        if (!token || token.kind !== "string") {
            this.fail(`期望字符串，实际 ${token ? `"${token.raw}"` : "文件末尾"}`, token);
        }
        return token;
    }

    /**
     * 判断 token 是否为指定标点。
     *
     * @param token 要检查的 token。
     * @param value 期望的标点文本。
     */
    private isPunct(token: Token | null, value: string): boolean {
        return !!token && token.kind === "punct" && token.value === value;
    }

    /**
     * 判断 token 是否为标识符（可选限定其文本）。
     *
     * @param token 要检查的 token。
     * @param value 期望的标识符文本；未指定时接受任意标识符。
     */
    private isIdent(token: Token | null, value?: string): boolean {
        return !!token && token.kind === "ident" && (value === undefined || token.value === value);
    }

    /**
     * 解析整个图层：文件级元数据与根 prim 列表，返回 UsdLayer。
     */
    public parseLayer(): UsdLayer {
        const metadata: Record<string, any> = {};
        if (this.isPunct(this.current(), "(")) {
            Object.assign(metadata, this.parseMetadataBlock("layer", 0).metadata);
        }
        const prims: UsdPrimSpec[] = [];
        while (this.current() !== null) {
            const token = this.current()!;
            if (this.isPunct(token, ";")) { this.next(); continue; }
            if (this.isPunct(token, "(")) {
                Object.assign(metadata, this.parseMetadataBlock("layer", 0).metadata);
                continue;
            }
            if (token.kind === "ident" && (token.value === "def" || token.value === "over" || token.value === "class")) {
                prims.push(this.parsePrim(0));
                continue;
            }
            if (this.isIdent(token, "reorder")) {
                this.next();
                if (this.current()?.kind === "ident") this.next();
                this.expectPunct("=");
                this.parseValue(0);
                if (this.isPunct(this.current(), ";")) this.next();
                continue;
            }
            this.fail(`顶层出现意外 token "${token.raw}"`, token);
        }
        return {
            encoding: "usda",
            identifier: this.identifier,
            metadata: this.normalizeLayerMetadata(metadata),
            prims,
            version: this.version,
            limitations: this.limitations
        };
    }

    /**
     * 规范化图层元数据：把 `subLayers` 统一为 UsdSubLayer 数组，并在缺少 `documentation` 时用 `doc` 补齐。
     *
     * @param metadata 原始图层元数据。
     */
    private normalizeLayerMetadata(metadata: Record<string, any>): Record<string, any> {
        if (metadata.subLayers && !Array.isArray(metadata.subLayers)) metadata.subLayers = [metadata.subLayers];
        if (metadata.subLayers) {
            metadata.subLayers = metadata.subLayers.map((entry: any): UsdSubLayer => {
                if (typeof entry === "string") return { assetPath: entry };
                if (isPlainObject(entry)) return entry as UsdSubLayer;
                return { assetPath: String(entry) };
            });
        }
        if (metadata.doc !== undefined && metadata.documentation === undefined) {
            metadata.documentation = metadata.doc;
        }
        return metadata;
    }

    /**
     * 解析一个 prim 定义（def/over/class），包括可选类型名、元数据块、子 prim 与属性。
     *
     * @param depth 当前嵌套深度（用于限制递归）。
     */
    private parsePrim(depth: number): UsdPrimSpec {
        if (depth > MAX_PARSER_DEPTH) this.fail(`prim 嵌套深度超过限制 ${MAX_PARSER_DEPTH}`);
        this.primCount++;
        if (this.primCount > MAX_PRIMS) this.fail(`prim 数量超过限制 ${MAX_PRIMS}`);
        const specToken = this.next();
        if (!specToken || specToken.kind !== "ident" || !["def", "over", "class"].includes(specToken.value)) {
            this.fail("期望 def/over/class", specToken);
        }
        const specifier = specToken.value as UsdSpecifier;
        let typeName: string | undefined;
        let nameToken = this.current();
        if (nameToken && nameToken.kind === "ident" && nameToken.value !== "{") {
            typeName = this.parseTypeName();
            nameToken = this.current();
        }
        let name: string;
        if (nameToken && nameToken.kind === "string") {
            name = this.next()!.value;
        } else if (nameToken && nameToken.kind === "ident") {
            name = this.next()!.value;
        } else {
            this.fail("prim 缺少名称", nameToken);
        }
        if (!name) this.fail("prim 名称不能为空");
        const sourceIndex = specToken.offset;
        const metadata: Record<string, any> = {};
        const listOps: Record<string, UsdListOp> = {};
        while (this.isPunct(this.current(), "(")) {
            const block = this.parseMetadataBlock("prim", depth + 1);
            Object.assign(metadata, block.metadata);
            for (const [k, op] of Object.entries(block.listOps)) {
                listOps[k] = mergeListOpInto(listOps[k], op);
            }
        }
        const prim: UsdPrimSpec = {
            name,
            specifier,
            typeName,
            metadata,
            ...(Object.keys(listOps).length > 0 ? { listOps } : {}),
            properties: {},
            children: [],
            sourceIndex
        };
        this.expectPunct("{");
        this.parsePrimBody(prim, depth + 1);
        if (!this.isPunct(this.current(), "}")) this.fail(`prim "${name}" 缺少闭合 }`);
        this.next();
        return prim;
    }

    /**
     * 解析（可能带点号组件与 `[]` 后缀的）属性或 prim 类型名。
     */
    private parseTypeName(): string {
        const first = this.next();
        if (!first || first.kind !== "ident") this.fail("期望属性/prim 类型名", first);
        let typeName = first.value;
        // 带点号的 prim 类型名，例如 `My.Type`。
        while (this.isPunct(this.current(), ".")) {
            const dot = this.current();
            // 只有当点号后紧跟标识符时才消费点号类型组件
            //（在类型上下文中这一定属于类型名）。
            this.next();
            const part = this.current();
            if (part && part.kind === "ident") {
                this.next();
                typeName += "." + part.value;
            } else {
                this.buffered = dot;
                break;
            }
        }
        if (this.isPunct(this.current(), "[")) {
            this.next();
            this.expectPunct("]");
            typeName += "[]";
        }
        return typeName;
    }

    /**
     * 解析 prim 主体：子 prim、variantSet、reorder 与属性。
     *
     * @param prim 正在填充的 prim。
     * @param depth 当前嵌套深度。
     */
    private parsePrimBody(prim: UsdPrimSpec, depth: number): void {
        while (true) {
            const token = this.current();
            if (!token) this.fail(`prim "${prim.name}" 定义未闭合（到达文件末尾）`, token);
            if (this.isPunct(token, "}")) return;
            if (this.isPunct(token, ";")) { this.next(); continue; }
            if (token.kind === "ident" && (token.value === "def" || token.value === "over" || token.value === "class")) {
                prim.children.push(this.parsePrim(depth));
                continue;
            }
            if (this.isIdent(token, "variantSet")) {
                this.parseVariantSet(prim, depth);
                continue;
            }
            if (this.isIdent(token, "reorder")) {
                const save = this.current();
                this.next();
                const nextToken = this.current();
                if (this.isIdent(nextToken, "nameChildren") || this.isIdent(nextToken, "properties")) {
                    const kind = this.next()!.value as string;
                    this.expectPunct("=");
                    const names = this.parseValue(depth + 1);
                    if (kind === "nameChildren") prim.metadata.primOrder = Array.isArray(names) ? names : [];
                    else prim.metadata.propertyOrder = Array.isArray(names) ? names : [];
                    if (this.isPunct(this.current(), ";")) this.next();
                    continue;
                }
                void save;
                this.buffered = nextToken;
                // 为属性解析器重建 `reorder` 关键字。
                this.buffered = save;
            }
            this.parseProperty(prim, depth);
        }
    }

    /**
     * 解析 `variantSet "name" = { ... }` 块并写入 `prim.variantSets`。
     *
     * @param prim 所属 prim。
     * @param depth 当前嵌套深度。
     */
    private parseVariantSet(prim: UsdPrimSpec, depth: number): void {
        this.expectIdent("variantSet");
        const setToken = this.expectString();
        const setName = setToken.value;
        if (this.isPunct(this.current(), "=")) this.next();
        this.expectPunct("{");
        const variants: Record<string, UsdVariantBody> = prim.variantSets?.[setName] ?? {};
        while (!this.isPunct(this.current(), "}")) {
            const variantToken = this.current();
            if (!variantToken) this.fail(`variantSet "${setName}" 未闭合`);
            let variantName: string;
            if (variantToken.kind === "string" || variantToken.kind === "ident") {
                variantName = this.next()!.value;
            } else {
                this.fail(`variantSet "${setName}" 中期望 variant 名称`, variantToken);
            }
            const metadata: Record<string, any> = {};
            const listOps: Record<string, UsdListOp> = {};
            while (this.isPunct(this.current(), "(")) {
                const block = this.parseMetadataBlock("variant", depth + 1);
                Object.assign(metadata, block.metadata);
                for (const [k, op] of Object.entries(block.listOps)) {
                    listOps[k] = mergeListOpInto(listOps[k], op);
                }
            }
            this.expectPunct("{");
            const bodyPrim: UsdPrimSpec = {
                name: variantName,
                specifier: "over",
                metadata: {},
                properties: {},
                children: []
            };
            this.parsePrimBody(bodyPrim, depth + 1);
            if (!this.isPunct(this.current(), "}")) this.fail(`variant "${variantName}" 缺少闭合 }`);
            this.next();
            variants[variantName] = {
                metadata,
                ...(Object.keys(listOps).length > 0 ? { listOps } : {}),
                properties: bodyPrim.properties,
                children: bodyPrim.children,
                ...(bodyPrim.metadata.primOrder ? { primOrder: bodyPrim.metadata.primOrder } : {}),
                ...(bodyPrim.variantSets ? { variantSets: bodyPrim.variantSets } : {})
            } as UsdVariantBody;
            if (this.isPunct(this.current(), ";")) this.next();
        }
        this.next();
        if (!prim.variantSets) prim.variantSets = {};
        prim.variantSets[setName] = variants;
    }

    /**
     * 解析属性或关系声明（含限定符、list-op、类型、后缀、值/时间采样/样条/连接与元数据）。
     *
     * @param prim 所属 prim。
     * @param depth 当前嵌套深度。
     */
    private parseProperty(prim: UsdPrimSpec, depth: number): void {
        if (depth > MAX_PARSER_DEPTH) this.fail(`语法嵌套深度超过限制 ${MAX_PARSER_DEPTH}`);
        let listOp: string | undefined;
        let token = this.current();
        if (token && token.kind === "ident" && LIST_OPS.has(token.value)) {
            listOp = token.value;
            this.next();
            token = this.current();
        }
        let variability: string | undefined;
        let custom = false;
        while (token && token.kind === "ident" && QUALIFIERS.has(token.value)) {
            if (token.value === "custom") custom = true;
            else variability = token.value;
            this.next();
            token = this.current();
        }
        if (!token) this.fail(`prim "${prim.name}" 内语句不完整`);

        if (this.isIdent(token, "rel")) {
            this.next();
            const nameToken = this.current();
            if (!nameToken || (nameToken.kind !== "ident" && nameToken.kind !== "string")) {
                this.fail("relationship 缺少属性名", nameToken);
            }
            let propertyName = this.next()!.value as string;
            let suffix: string | undefined;
            if (this.isPunct(this.current(), ".")) {
                this.next();
                const suffixToken = this.next();
                if (!suffixToken || suffixToken.kind !== "ident") this.fail("relationship 名后缀非法", suffixToken);
                suffix = suffixToken.value;
                if (suffix === "connect" || suffix === "timeSamples") propertyName += `.${suffix}`;
                else propertyName += `.${suffix}`;
            }
            let value: any = undefined;
            let hasAssignment = false;
            if (this.isPunct(this.current(), "=")) {
                this.next();
                hasAssignment = true;
                value = this.parseRelationValue(depth + 1);
            } else if (this.isPunct(this.current(), "[")) {
                // 旧式 `rel x [</a>]` 语法。
                hasAssignment = true;
                value = this.parseRelationValue(depth + 1);
            }
            const block = this.parseTrailingMetadata(depth + 1);
            const prop = this.getOrCreateProperty(prim, propertyName.replace(/\.connect$/, ""));
            prop.typeName = "rel";
            prop.isRelationship = true;
            prop.variability = variability ?? prop.variability;
            prop.custom = custom || prop.custom;
            if (hasAssignment) {
                if (suffix === "timeSamples") {
                    // 少见的 relationship 时间采样；只保留元数据。
                    prop.metadata[`_relSamples`] = value;
                } else {
                    const targets = value === null || value === undefined
                        ? []
                        : Array.isArray(value) ? value.map(String) : [String(value)];
                    applyPropertyListOp(prop, "targets", listOp, targets);
                    prop.value = prop.listOps?.targets ? applyListOp(prop.listOps.targets, []) : targets;
                    prop.hasValue = true;
                }
            }
            Object.assign(prop.metadata, block.metadata);
            if (this.isPunct(this.current(), ";")) this.next();
            return;
        }

        const typeName = this.parseTypeName();
        const nameToken = this.current();
        if (!nameToken || (nameToken.kind !== "ident" && nameToken.kind !== "string")) {
            this.fail(`属性（类型 ${typeName}）缺少名称`, nameToken);
        }
        let propertyName = this.next()!.value as string;
        let suffix: string | undefined;
        if (this.isPunct(this.current(), ".")) {
            this.next();
            const suffixToken = this.next();
            if (!suffixToken || suffixToken.kind !== "ident") this.fail("属性名后缀非法（缺少 connect/timeSamples）", suffixToken);
            suffix = suffixToken.value;
            if (suffix !== "connect" && suffix !== "timeSamples" && suffix !== "spline") {
                this.fail(`非法属性后缀 ".${suffix}"`, suffixToken);
            }
        } else if (this.isIdent(this.current(), "timeSamples")) {
            suffix = "timeSamples";
            this.next();
        } else if (this.isIdent(this.current(), "connect")) {
            suffix = "connect";
            this.next();
        }

        let value: any = undefined;
        let hasAssignment = false;
        let timeSamples: UsdTimeSample[] | undefined;
        let spline: UsdSpline | undefined;
        let connections: string[] | undefined;

        if (suffix === "timeSamples") {
            this.expectPunct("=");
            timeSamples = this.parseTimeSamplesBlock(depth + 1);
        } else if (suffix === "spline") {
            this.expectPunct("=");
            spline = this.parseSplineBlock(depth + 1, typeName);
        } else if (this.isPunct(this.current(), "=")) {
            this.next();
            const valueToken = this.current();
            if (this.isIdent(valueToken, "None")) {
                this.next();
                value = null;
                hasAssignment = true;
                if (suffix === "connect") connections = [];
            } else if (this.isIdent(valueToken, "edit")) {
                if (!typeName.endsWith("[]")) {
                    this.fail(`数组 edit 只能用于数组类型，实际 "${typeName}"`, valueToken);
                }
                value = this.parseArrayEdit(depth + 1);
                hasAssignment = true;
            } else if (this.isIdent(valueToken, "spline") && this.peekNextIsBrace()) {
                this.next();
                spline = this.parseSplineBlock(depth + 1, typeName);
            } else {
                value = this.parseValue(depth + 1);
                hasAssignment = true;
            }
            if (suffix === "connect") {
                const targets = value === null || value === undefined
                    ? []
                    : Array.isArray(value) ? value.map(String) : [String(value)];
                connections = targets;
                value = undefined;
                hasAssignment = false;
            }
            if (this.isIdent(this.current(), "timeSamples")) {
                this.next();
                this.expectPunct("=");
                timeSamples = this.parseTimeSamplesBlock(depth + 1);
            }
        } else if (suffix === "connect") {
            this.fail(`属性 "${propertyName}.connect" 缺少 "="`, this.current());
        }
        const block = this.parseTrailingMetadata(depth + 1);
        if (this.isIdent(this.current(), "timeSamples")) {
            this.next();
            this.expectPunct("=");
            timeSamples = this.parseTimeSamplesBlock(depth + 1);
            const more = this.parseTrailingMetadata(depth + 1);
            Object.assign(block.metadata, more.metadata);
            for (const [k, op] of Object.entries(more.listOps)) block.listOps[k] = op;
        }
        const prop = this.getOrCreateProperty(prim, propertyName);
        prop.typeName = typeName;
        prop.isRelationship = false;
        prop.variability = variability ?? prop.variability;
        prop.custom = custom || prop.custom;
        if (connections !== undefined) {
            applyPropertyListOp(prop, "connections", listOp, connections);
            prop.connections = prop.listOps?.connections ? applyListOp(prop.listOps.connections, []) : connections;
        }
        if (hasAssignment) {
            if (value === null) {
                prop.value = undefined;
                prop.hasValue = false;
            } else {
                prop.value = value;
                prop.hasValue = true;
            }
        }
        if (timeSamples !== undefined) prop.timeSamples = timeSamples;
        if (spline !== undefined) prop.spline = spline;
        Object.assign(prop.metadata, block.metadata);
        if (this.isPunct(this.current(), ";")) this.next();
    }

    /**
     * 在不丢失当前 `spline` token 的前提下向前查看下一个 token 是否为 `{`。
     */
    private peekNextIsBrace(): boolean {
        // 通过临时消费当前 `spline` 标识符来向前查看下一个 token。
        // 仅用于宽松的 `= spline { ... }` 写法。
        const currentToken = this.current();
        if (!this.isIdent(currentToken, "spline")) return false;
        this.next();
        const after = this.current();
        if (this.isPunct(after, "{")) {
            this.buffered = currentToken;
            return true;
        }
        this.buffered = currentToken;
        return false;
    }

    /**
     * 解析属性或关系之后连续出现的 `(...)` 元数据块，并合并 list-op。
     *
     * @param depth 当前嵌套深度。
     */
    private parseTrailingMetadata(depth: number): { 
        /**
         * 收集到的尾随元数据。
         */
        metadata: Record<string, any>; 
        /**
         * 收集到的 list-op 字段。
         */
        listOps: Record<string, UsdListOp> } {
        const metadata: Record<string, any> = {};
        const listOps: Record<string, UsdListOp> = {};
        while (this.isPunct(this.current(), "(")) {
            const block = this.parseMetadataBlock("property", depth + 1);
            Object.assign(metadata, block.metadata);
            for (const [k, op] of Object.entries(block.listOps)) {
                listOps[k] = mergeListOpInto(listOps[k], op);
            }
        }
        return { metadata, listOps };
    }

    /**
     * 取得或创建 prim 上指定名称的属性对象。
     *
     * @param prim 所属 prim。
     * @param name 属性名。
     */
    private getOrCreateProperty(prim: UsdPrimSpec, name: string): UsdPropertySpec {
        let prop = prim.properties[name];
        if (!prop) {
            prop = { name, typeName: "", metadata: {} };
            prim.properties[name] = prop;
        }
        return prop;
    }

    /**
     * 解析 `{ time: value, ... }` 时间采样块，并按时间排序返回。
     *
     * @param depth 当前嵌套深度。
     */
    private parseTimeSamplesBlock(depth: number): UsdTimeSample[] {
        if (depth > MAX_PARSER_DEPTH) this.fail("timeSamples 嵌套深度超过限制");
        this.expectPunct("{");
        const samples: UsdTimeSample[] = [];
        while (true) {
            const token = this.current();
            if (!token) this.fail("timeSamples 块未闭合（缺少 }）");
            if (this.isPunct(token, "}")) { this.next(); break; }
            if (this.isPunct(token, ",") || this.isPunct(token, ";")) { this.next(); continue; }
            let time: number;
            if (token.kind === "number") {
                time = token.value;
                this.next();
            } else if (token.kind === "string" || token.kind === "ident") {
                time = Number(token.value);
                if (!Number.isFinite(time) && token.value !== "inf" && token.value !== "-inf") {
                    this.fail(`timeSamples 时间码非法 "${token.value}"`, token);
                }
                if (token.value === "inf") time = Infinity;
                if (token.value === "-inf") time = -Infinity;
                this.next();
            } else {
                this.fail("timeSamples 期望时间码", token);
            }
            if (!Number.isFinite(time)) this.fail(`timeSamples 时间码必须有限，实际 ${time}`, token);
            if (this.isPunct(this.current(), ":")) this.next();
            else this.fail("timeSamples 时间码后缺少 :", this.current());
            let value: any;
            if (this.isIdent(this.current(), "None")) {
                this.next();
                value = null;
            } else if (this.isIdent(this.current(), "edit")) {
                value = this.parseArrayEdit(depth + 1);
            } else {
                value = this.parseValue(depth + 1);
            }
            if (value !== null) samples.push({ time, value });
            if (this.isPunct(this.current(), ",") || this.isPunct(this.current(), ";")) this.next();
        }
        samples.sort((a, b) => a.time - b.time);
        return samples;
    }

    /**
     * 解析 relationship 的目标路径（`None`、`[...]` 列表或单个 `<path>`）。
     *
     * @param depth 当前嵌套深度。
     */
    private parseRelationValue(depth: number): any {
        void depth;
        const token = this.current();
        if (!token) this.fail("relationship 缺少目标");
        if (this.isIdent(token, "None")) { this.next(); return null; }
        if (this.isPunct(token, "[")) {
            this.next();
            const targets: string[] = [];
            while (!this.isPunct(this.current(), "]")) {
                const target = this.current();
                if (!target) this.fail("relationship 目标列表未闭合（缺少 ]）");
                if (this.isPunct(target, ",") || this.isPunct(target, ";")) { this.next(); continue; }
                targets.push(this.parsePathReferenceToken("relationship 目标"));
                if (targets.length > MAX_ARRAY_ITEMS) this.fail(`relationship 目标数量超过限制 ${MAX_ARRAY_ITEMS}`);
            }
            this.next();
            return targets;
        }
        return this.parsePathReferenceToken("relationship 目标");
    }

    /**
     * 读取并校验一个 `<path>` 引用 token。
     *
     * @param context 用于错误消息的上下文描述。
     */
    private parsePathReferenceToken(context: string): string {
        const token = this.next();
        if (!token) this.fail(`${context} 缺少路径引用`);
        if (token.kind !== "path") this.fail(`${context} 必须是 </path>，实际 "${token.raw}"`, token);
        return token.value;
    }

    /**
     * 解析 `edit [ ... ]` 数组编辑块为 UsdArrayEdit 指令序列。
     *
     * @param depth 当前嵌套深度。
     */
    private parseArrayEdit(depth: number): UsdArrayEdit {
        if (depth > MAX_PARSER_DEPTH) this.fail("数组 edit 嵌套深度超过限制");
        this.expectIdent("edit");
        this.expectPunct("[");
        const instructions: UsdArrayEditInstruction[] = [];
        const readIndexRef = 
            /**
             * 读取 `[index]` 形式的索引引用并返回整数。
             */
            (): number => {
            this.expectPunct("[");
            const tok = this.current();
            if (!tok || tok.kind !== "number") this.fail("数组 edit 索引引用 [index] 需要整数", tok);
            this.next();
            const index = tok.value;
            if (!Number.isInteger(index)) this.fail(`数组 edit 索引必须为整数，实际 ${index}`, tok);
            this.expectPunct("]");
            return index;
        };
        const tryReadIndexRef = 
            /**
             * 若下一个 token 是 `[`，读取索引引用，否则返回 undefined。
             */
            (): number | undefined => {
            if (!this.isPunct(this.current(), "[")) return undefined;
            return readIndexRef();
        };
        while (true) {
            const token = this.current();
            if (!token) this.fail("数组 edit 未闭合（缺少 ]）");
            if (this.isPunct(token, "]")) { this.next(); break; }
            if (this.isPunct(token, ",") || this.isPunct(token, ";")) { this.next(); continue; }
            if (token.kind !== "ident") this.fail(`数组 edit 期望指令，实际 "${token.raw}"`, token);
            const op = this.next()!.value as string;
            switch (op) {
                case "write": {
                    const ref = tryReadIndexRef();
                    let value: any;
                    if (ref === undefined) value = this.parseValue(depth + 1);
                    this.expectIdent("to");
                    const dst = readIndexRef();
                    if (ref !== undefined) instructions.push({ op: "writeRef", index: ref, toIndex: dst });
                    else instructions.push({ op: "write", value, index: dst });
                    break;
                }
                case "insert": {
                    const ref = tryReadIndexRef();
                    let value: any;
                    if (ref === undefined) value = this.parseValue(depth + 1);
                    this.expectIdent("at");
                    const dst = readIndexRef();
                    if (ref !== undefined) instructions.push({ op: "insertRef", index: ref, toIndex: dst });
                    else instructions.push({ op: "insert", value, index: dst });
                    break;
                }
                case "prepend":
                case "append": {
                    const ref = tryReadIndexRef();
                    if (ref !== undefined) {
                        instructions.push({
                            op: "insertRef",
                            index: ref,
                            ...(op === "prepend" ? { toIndex: 0 } : {})
                        });
                    } else {
                        const value = this.parseValue(depth + 1);
                        instructions.push({
                            op: "insert",
                            value,
                            ...(op === "prepend" ? { index: 0 } : {})
                        });
                    }
                    break;
                }
                case "erase": {
                    const ref = readIndexRef();
                    instructions.push({ op: "erase", index: ref });
                    break;
                }
                case "minsize":
                case "resize": {
                    const tok = this.current();
                    if (!tok || tok.kind !== "number" || !Number.isInteger(tok.value)) {
                        this.fail(`数组 edit ${op} 需要整数大小`, tok);
                    }
                    const size = this.next()!.value as number;
                    if (this.isIdent(this.current(), "fill")) {
                        this.next();
                        const value = this.parseValue(depth + 1);
                        instructions.push({ op: op === "minsize" ? "minsizeFill" : "resizeFill", size, value });
                    } else {
                        instructions.push({ op, size });
                    }
                    break;
                }
                case "maxsize": {
                    const tok = this.current();
                    if (!tok || tok.kind !== "number" || !Number.isInteger(tok.value)) {
                        this.fail("数组 edit maxsize 需要整数大小", tok);
                    }
                    instructions.push({ op: "maxsize", size: this.next()!.value });
                    break;
                }
                default:
                    this.fail(`未知数组 edit 指令 "${op}"`, token);
            }
            if (instructions.length > MAX_ARRAY_ITEMS) this.fail("数组 edit 指令数量超过限制");
        }
        return { __usdArrayEdit: true, instructions };
    }

    /**
     * 解析 `{ ... }` 样条块（曲线类型、外推、loop 参数、节点与切线）。
     *
     * @param depth 当前嵌套深度。
     * @param valueType 属性的值类型（写入解析结果的 `valueType`）。
     */
    private parseSplineBlock(depth: number, valueType?: string): UsdSpline {
        if (depth > MAX_PARSER_DEPTH) this.fail("spline 嵌套深度超过限制");
        this.expectPunct("{");
        let curveType: "bezier" | "hermite" = "bezier";
        let preExtrapolation: UsdSplineExtrapolation = { mode: "held" };
        let postExtrapolation: UsdSplineExtrapolation = { mode: "held" };
        let loopParams: UsdSpline["loopParams"];
        const knots: UsdSplineKnot[] = [];

        const parseNumber = 
            /**
             * 读取一个数字 token，否则报错。
             *
             * @param context 数字用途的上下文描述。
             */
            (context: string): number => {
            const tok = this.current();
            if (!tok || tok.kind !== "number") this.fail(`spline ${context} 需要数字`, tok);
            this.next();
            return tok.value;
        };

        const parseTangent = 
            /**
             * 解析 `(width, slope[, algorithm])` 形式的样条切线。
             */
            (): UsdSplineTangent => {
            this.expectPunct("(");
            const nums: number[] = [];
            let algorithm: UsdSplineTangent["algorithm"];
            while (!this.isPunct(this.current(), ")")) {
                const tok = this.current();
                if (!tok) this.fail("spline tangent 未闭合");
                if (tok.kind === "number") { nums.push(this.next()!.value); continue; }
                if (tok.kind === "ident" && (tok.value === "custom" || tok.value === "autoEase" || tok.value === "none")) {
                    algorithm = this.next()!.value as UsdSplineTangent["algorithm"];
                    continue;
                }
                if (this.isPunct(tok, ",")) { this.next(); continue; }
                this.fail(`spline tangent 意外 token "${tok.raw}"`, tok);
            }
            this.next();
            const out: UsdSplineTangent = {};
            if (nums.length >= 2) {
                out.width = nums[0];
                out.slope = nums[1];
            } else if (nums.length === 1) {
                out.width = 0;
                out.slope = nums[0];
            } else {
                out.width = 0;
                out.slope = 0;
            }
            if (algorithm) out.algorithm = algorithm;
            return out;
        };

        const parseExtrap = 
            /**
             * 解析外推设置（none/held/linear/sloped/loop*）。
             */
            (): UsdSplineExtrapolation => {
            if (this.isPunct(this.current(), ":")) this.next();
            const tok = this.current();
            if (!tok || tok.kind !== "ident") this.fail("spline 外推类型需要标识符", tok);
            const mode = this.next()!.value as string;
            switch (mode) {
                case "none": return { mode: "none" };
                case "held": return { mode: "held" };
                case "linear": return { mode: "linear" };
                case "sloped": {
                    this.expectPunct("(");
                    const slope = parseNumber("sloped 斜率");
                    this.expectPunct(")");
                    return { mode: "sloped", slope };
                }
                case "loop":
                case "repeat":
                case "reset":
                case "oscillate": {
                    let loopMode: UsdSplineExtrapolation["mode"];
                    if (mode === "loop") {
                        const nextTok = this.current();
                        if (!nextTok || nextTok.kind !== "ident") this.fail("spline loop 需要 repeat/reset/oscillate", nextTok);
                        const word = this.next()!.value;
                        loopMode = word === "repeat" ? "loopRepeat" : word === "reset" ? "loopReset" : "loopOscillate";
                    } else {
                        loopMode = mode === "repeat" ? "loopRepeat" : mode === "reset" ? "loopReset" : "loopOscillate";
                    }
                    const out: UsdSplineExtrapolation = { mode: loopMode };
                    if (this.isPunct(this.current(), "(")) {
                        this.next();
                        out.loopBoundaryTime = parseNumber("loop 边界时间");
                        this.expectPunct(")");
                    }
                    return out;
                }
                default:
                    this.fail(`未知 spline 外推类型 "${mode}"`, tok);
            }
        };

        while (true) {
            const token = this.current();
            if (!token) this.fail("spline 块未闭合（缺少 }）");
            if (this.isPunct(token, "}")) { this.next(); break; }
            if (this.isPunct(token, ",") || this.isPunct(token, ";")) { this.next(); continue; }
            if (this.isIdent(token, "bezier")) { this.next(); curveType = "bezier"; continue; }
            if (this.isIdent(token, "hermite")) { this.next(); curveType = "hermite"; continue; }
            if (this.isIdent(token, "pre")) {
                this.next();
                if (this.isPunct(this.current(), ":")) {
                    preExtrapolation = parseExtrap();
                    continue;
                }
                // knot 的前切线（位于 knot 参数之后）需要已有当前 knot。
                const k = knots[knots.length - 1];
                if (!k) this.fail("spline 前置切线（pre tangent）出现在首个 knot 之前");
                if (this.isPunct(this.current(), "(")) {
                    k.preTangent = parseTangent();
                } else {
                    preExtrapolation = parseExtrap();
                }
                continue;
            }
            if (this.isIdent(token, "post")) {
                this.next();
                if (this.isPunct(this.current(), ":")) {
                    postExtrapolation = parseExtrap();
                    continue;
                }
                const k = knots[knots.length - 1];
                if (!k) this.fail("spline 后置设置（post）出现在首个 knot 之前");
                const modeTok = this.current();
                if (!modeTok || modeTok.kind !== "ident" || !["none", "held", "linear", "curve"].includes(modeTok.value)) {
                    this.fail("spline 后置插值（post）需要 none/held/linear/curve", modeTok);
                }
                k.nextInterp = this.next()!.value as UsdSplineKnot["nextInterp"];
                if (this.isPunct(this.current(), "(")) {
                    k.postTangent = parseTangent();
                }
                continue;
            }
            if (this.isIdent(token, "loop")) {
                this.next();
                if (this.isPunct(this.current(), ":")) this.next();
                if (this.isPunct(this.current(), "(")) {
                    this.next();
                    const protoStart = parseNumber("loop protoStart");
                    if (this.isPunct(this.current(), ",")) this.next();
                    const protoEnd = parseNumber("loop protoEnd");
                    if (this.isPunct(this.current(), ",")) this.next();
                    const numPreLoops = parseNumber("loop numPreLoops");
                    if (this.isPunct(this.current(), ",")) this.next();
                    const numPostLoops = parseNumber("loop numPostLoops");
                    if (this.isPunct(this.current(), ",")) this.next();
                    const valueOffset = parseNumber("loop valueOffset");
                    this.expectPunct(")");
                    loopParams = { protoStart, protoEnd, numPreLoops, numPostLoops, valueOffset };
                } else {
                    const nextTok = this.current();
                    if (!nextTok || nextTok.kind !== "ident") this.fail("spline loop 需要 (params) 或 repeat/reset/oscillate", nextTok);
                    const word = this.next()!.value;
                    const mode = word === "repeat" ? "loopRepeat" : word === "reset" ? "loopReset" : "loopOscillate";
                    const out: UsdSplineExtrapolation = { mode };
                    if (this.isPunct(this.current(), "(")) {
                        this.next();
                        out.loopBoundaryTime = parseNumber("loop boundary");
                        this.expectPunct(")");
                    }
                    preExtrapolation = out;
                }
                continue;
            }
            if (this.isPunct(token, "{")) {
                const dict = this.parseDictionary(depth + 1);
                const k = knots[knots.length - 1];
                if (k) k.customData = { ...(k.customData ?? {}), ...dict };
                continue;
            }
            if (token.kind === "number") {
                const time = this.next()!.value as number;
                this.expectPunct(":");
                let preValue: number | undefined;
                let value: number;
                const first = this.current();
                if (!first || first.kind !== "number") this.fail("spline knot 需要数值", first);
                this.next();
                if (this.isPunct(this.current(), "&")) {
                    this.next();
                    preValue = first.value as number;
                    const second = this.current();
                    if (!second || second.kind !== "number") this.fail("spline knot 预值后需要主值", second);
                    this.next();
                    value = second.value as number;
                } else {
                    value = first.value as number;
                }
                const knot: UsdSplineKnot = { time, value };
                if (preValue !== undefined) { knot.preValue = preValue; knot.dualValued = true; }
                knots.push(knot);
                continue;
            }
            this.fail(`spline 块中意外 token "${token.raw}"`, token);
        }
        knots.sort((a, b) => a.time - b.time);
        return {
            __usdSpline: true,
            curveType,
            ...(valueType ? { valueType } : {}),
            preExtrapolation,
            postExtrapolation,
            ...(loopParams ? { loopParams } : {}),
            knots
        };
    }

    /**
     * 解析任意 USDA 值：标量、标识符、tuple、数组或字典。
     *
     * @param depth 当前嵌套深度。
     */
    private parseValue(depth: number): any {
        if (depth > MAX_PARSER_DEPTH) this.fail(`值嵌套深度超过限制 ${MAX_PARSER_DEPTH}`);
        const token = this.current();
        if (!token) this.fail("期望值，实际文件末尾");
        if (token.kind === "string" || token.kind === "number" || token.kind === "asset") {
            this.next();
            return token.value;
        }
        if (token.kind === "path") {
            this.next();
            return token.value;
        }
        if (token.kind === "ident") {
            this.next();
            const word = token.value;
            if (word === "true" || word === "yes") return true;
            if (word === "false" || word === "no") return false;
            if (word === "None") return null;
            if (word === "inf") return Infinity;
            if (word === "nan") return NaN;
            return word;
        }
        if (this.isPunct(token, "(")) {
            this.next();
            const items: any[] = [];
            while (!this.isPunct(this.current(), ")")) {
                const nextToken = this.current();
                if (!nextToken) this.fail("tuple 未闭合（缺少 )）");
                if (this.isPunct(nextToken, ",") || this.isPunct(nextToken, ";")) { this.next(); continue; }
                items.push(this.parseValue(depth + 1));
                if (items.length > MAX_ARRAY_ITEMS) this.fail(`tuple 元素数量超过限制 ${MAX_ARRAY_ITEMS}`);
                if (this.isPunct(this.current(), ",")) this.next();
            }
            this.next();
            return items;
        }
        if (this.isPunct(token, "[")) {
            this.next();
            const items: any[] = [];
            while (!this.isPunct(this.current(), "]")) {
                const nextToken = this.current();
                if (!nextToken) this.fail("数组未闭合（缺少 ]）");
                if (this.isPunct(nextToken, ",") || this.isPunct(nextToken, ";")) { this.next(); continue; }
                items.push(this.parseValue(depth + 1));
                if (items.length > MAX_ARRAY_ITEMS) this.fail(`数组元素数量超过限制 ${MAX_ARRAY_ITEMS}`);
                if (this.isPunct(this.current(), ",")) this.next();
            }
            this.next();
            return items;
        }
        if (this.isPunct(token, "{")) {
            return this.parseDictionary(depth + 1);
        }
        this.fail(`无法解析值，遇到 "${token.raw}"`, token);
    }

    /**
     * 解析 `{ key = value, ... }` 字典（支持带类型前缀的 key）。
     *
     * @param depth 当前嵌套深度。
     */
    private parseDictionary(depth: number): Record<string, any> {
        if (depth > MAX_PARSER_DEPTH) this.fail(`字典嵌套深度超过限制 ${MAX_PARSER_DEPTH}`);
        this.expectPunct("{");
        const dict: Record<string, any> = {};
        let count = 0;
        while (true) {
            let token = this.current();
            if (!token) this.fail("字典未闭合（缺少 }）");
            if (this.isPunct(token, "}")) { this.next(); break; }
            if (this.isPunct(token, ",") || this.isPunct(token, ";")) { this.next(); continue; }
            let key: string;
            if (token.kind === "string") {
                key = this.next()!.value;
            } else if (token.kind === "path") {
                key = this.next()!.value;
            } else if (token.kind === "ident") {
                const first = this.next()!;
                const afterFirst = this.current();
                if (this.isDictionaryTypePrefix(first.value) && this.isPunct(afterFirst, "[")) {
                    this.next(); // '['
                    this.expectPunct("]");
                    const keyToken = this.current();
                    if (!keyToken || (keyToken.kind !== "ident" && keyToken.kind !== "string")) {
                        this.fail("字典数组类型前缀后缺少键名", keyToken);
                    }
                    key = this.next()!.value;
                } else if (afterFirst && afterFirst.kind === "ident" && this.isDictionaryTypePrefix(first.value)) {
                    key = this.next()!.value;
                } else if (afterFirst && afterFirst.kind === "string" && this.isDictionaryTypePrefix(first.value)) {
                    key = this.next()!.value;
                } else {
                    key = first.value;
                }
            } else {
                this.fail("字典条目缺少键名", token);
            }
            if (this.isPunct(this.current(), "=")) this.next();
            else if (this.isPunct(this.current(), ":")) this.next();
            else this.expectPunct("=");
            dict[key] = this.parseValue(depth + 1);
            count++;
            if (count > MAX_ARRAY_ITEMS) this.fail(`字典条目数量超过限制 ${MAX_ARRAY_ITEMS}`);
            if (this.isPunct(this.current(), ",") || this.isPunct(this.current(), ";")) this.next();
        }
        return dict;
    }

    /**
     * 判断一个词是否为可用于字典 key 的 USD 类型前缀。
     *
     * @param word 要检查的词。
     */
    private isDictionaryTypePrefix(word: string): boolean {
        return TYPE_NAME_PATTERN.test(word) || word === "double[]";
    }

    /**
     * 解析 `(...)` 元数据块，分离普通字段与 list-op 字段并返回两者。
     *
     * @param context 元数据所属上下文（仅用于诊断）。
     * @param depth 当前嵌套深度。
     */
    private parseMetadataBlock(context: string, depth: number): { 
        /**
         * 从元数据块解析得到的字段。
         */
        metadata: Record<string, any>; 
        /**
         * 从元数据块收集到的原始 list-op 字段。
         */
        listOps: Record<string, UsdListOp> } {
        if (depth > MAX_PARSER_DEPTH) this.fail(`metadata 嵌套深度超过限制 ${MAX_PARSER_DEPTH}`);
        this.expectPunct("(");
        const metadata: Record<string, any> = {};
        const listOps: Record<string, UsdListOp> = {};
        let entryCount = 0;
        while (true) {
            const token = this.current();
            if (!token) this.fail("metadata 块未闭合（缺少 )）");
            if (this.isPunct(token, ")")) { this.next(); break; }
            if (this.isPunct(token, ";") || this.isPunct(token, ",")) { this.next(); continue; }
            entryCount++;
            if (entryCount > MAX_ARRAY_ITEMS) this.fail(`metadata 条目过多（上限 ${MAX_ARRAY_ITEMS}）`);
            // 裸 doc 字符串条目。
            if (token.kind === "string") {
                const str = this.next()!.value;
                metadata.documentation = metadata.documentation ? `${metadata.documentation}\n${str}` : str;
                continue;
            }
            let op: string | undefined;
            let current = token;
            if (current.kind === "ident" && LIST_OPS.has(current.value)) {
                op = current.value;
                this.next();
                current = this.current()!;
            }
            if (!current || (current.kind !== "ident" && current.kind !== "string")) {
                this.fail(`metadata 条目非法，遇到 "${current?.raw ?? "EOF"}"`, current);
            }
            let key: string;
            if (current.kind === "ident") {
                const first = this.next()!;
                const after = this.current();
                if (first.value === "doc") {
                    key = "doc";
                } else if (op === undefined && after && after.kind === "ident" && this.isDictionaryTypePrefix(first.value)) {
                    key = this.next()!.value;
                } else if (op === undefined && this.isPunct(after, "[") && this.isDictionaryTypePrefix(first.value)) {
                    this.next();
                    this.expectPunct("]");
                    const keyTok = this.current();
                    if (!keyTok || (keyTok.kind !== "ident" && keyTok.kind !== "string")) {
                        this.fail("metadata 数组类型前缀后缺少键名", keyTok);
                    }
                    key = this.next()!.value;
                } else {
                    key = first.value;
                }
            } else {
                key = this.next()!.value;
            }
            if (this.isPunct(this.current(), "=")) {
                this.next();
            } else if (this.isPunct(this.current(), ":")) {
                this.next();
            } else {
                this.fail(`metadata "${key}" 缺少 "="`, this.current());
            }
            let value: any;
            if (REFERENCE_KEYS.has(key)) {
                value = this.parseReferenceList(depth + 1);
            } else if (PATH_LIST_KEYS.has(key)) {
                value = this.parsePathList(depth + 1);
            } else if (key === "subLayers") {
                value = this.parseSubLayerList(depth + 1);
            } else if (op === "reorder" && (key === "nameChildren" || key === "properties")) {
                // 元数据块内按 prim 指定的子级/属性排序。
                value = this.parseValue(depth + 1);
            } else {
                value = this.parseValue(depth + 1);
            }
            while (this.isPunct(this.current(), "(")) {
                // 通用附着的内联元数据块：忽略其内容，
                // 但保持括号配平。
                this.parseMetadataBlock("metadata", depth + 1);
            }
            const isListField = op !== undefined || KNOWN_LIST_OP_FIELDS.has(key);
            if (isListField) {
                const items = Array.isArray(value) ? value : (value === null || value === undefined ? [] : [value]);
                const field = op === "add" ? "added"
                    : op === "append" ? "appended"
                    : op === "prepend" ? "prepended"
                    : op === "delete" ? "deleted"
                    : op === "reorder" ? "ordered"
                    : "explicit";
                const targetKey = op === "reorder" && (key === "nameChildren" || key === "properties")
                    ? `${key}Order`
                    : key;
                let list = listOps[targetKey];
                if (!list) list = listOps[targetKey] = {};
                if (field === "explicit") {
                    list.isExplicit = true;
                    list.explicit = items;
                } else {
                    (list as any)[field] = items;
                }
                if (op === "reorder" && (key === "nameChildren" || key === "properties")) {
                    metadata[targetKey] = items;
                }
            } else if (value === null && (REFERENCE_KEYS.has(key) || PATH_LIST_KEYS.has(key) || key === "subLayers")) {
                metadata[key] = [];
            } else {
                metadata[key] = value;
            }
            if (this.isPunct(this.current(), ";") || this.isPunct(this.current(), ",")) this.next();
        }
        // 将 list-op 落成有效的数组字段。
        for (const [key, op] of Object.entries(listOps)) {
            if (key === "nameChildrenOrder" || key === "propertiesOrder") continue;
            if (key === "subLayers") {
                const effective = applyListOp(op, []) as UsdSubLayer[];
                metadata[key] = effective;
            } else {
                metadata[key] = applyListOp(op, []);
            }
        }
        void context;
        return { metadata, listOps };
    }

    /**
     * 解析 references/payload 列表（`None`、`[...]` 或单个条目）。
     *
     * @param depth 当前嵌套深度。
     */
    private parseReferenceList(depth: number): UsdReference[] {
        const token = this.current();
        if (!token) this.fail("references 缺少值");
        if (this.isIdent(token, "None")) { this.next(); return []; }
        if (this.isPunct(token, "[")) {
            this.next();
            const refs: UsdReference[] = [];
            while (!this.isPunct(this.current(), "]")) {
                const next = this.current();
                if (!next) this.fail("references 列表未闭合（缺少 ]）");
                if (this.isPunct(next, ",") || this.isPunct(next, ";")) { this.next(); continue; }
                refs.push(this.parseReferenceEntry(depth + 1));
                if (refs.length > MAX_ARRAY_ITEMS) this.fail(`references 数量超过限制 ${MAX_ARRAY_ITEMS}`);
            }
            this.next();
            return refs;
        }
        return [this.parseReferenceEntry(depth + 1)];
    }

    /**
     * 解析单个引用条目（asset 路径、prim 路径与可选 offset/scale/customData 元数据）。
     *
     * @param depth 当前嵌套深度。
     */
    private parseReferenceEntry(depth: number): UsdReference {
        const token = this.current();
        if (!token) this.fail("reference 条目缺失");
        let assetPath = "";
        let primPath: string | undefined;
        if (token.kind === "asset") {
            assetPath = this.next()!.value;
            if (this.current()?.kind === "path") primPath = this.next()!.value;
        } else if (token.kind === "path") {
            primPath = this.next()!.value;
        } else {
            this.fail("reference 必须是 @asset@ 或 <path>", token);
        }
        const ref: UsdReference = { assetPath, primPath };
        if (this.isPunct(this.current(), "(")) {
            const block = this.parseMetadataBlock("reference", depth + 1);
            const meta = block.metadata;
            if (typeof meta.offset === "number") ref.layerOffset = meta.offset;
            if (typeof meta.scale === "number") ref.layerScale = meta.scale;
            if (meta.customData && typeof meta.customData === "object") ref.customData = meta.customData;
        }
        return ref;
    }

    /**
     * 解析路径列表（inherits/specializes 的 `None`、`[...]` 或单个 `<path>`）。
     *
     * @param depth 当前嵌套深度。
     */
    private parsePathList(depth: number): string[] {
        const token = this.current();
        if (!token) this.fail("路径列表缺少值");
        if (this.isIdent(token, "None")) { this.next(); return []; }
        if (this.isPunct(token, "[")) {
            this.next();
            const paths: string[] = [];
            while (!this.isPunct(this.current(), "]")) {
                const next = this.current();
                if (!next) this.fail("路径列表未闭合（缺少 ]）");
                if (this.isPunct(next, ",") || this.isPunct(next, ";")) { this.next(); continue; }
                paths.push(this.parsePathReferenceToken("路径列表"));
                if (paths.length > MAX_ARRAY_ITEMS) this.fail(`路径列表数量超过限制 ${MAX_ARRAY_ITEMS}`);
            }
            this.next();
            return paths;
        }
        const result = [this.parsePathReferenceToken("路径列表")];
        if (this.isPunct(this.current(), "(")) this.parseMetadataBlock("path-list", depth + 1);
        return result;
    }

    /**
     * 解析 subLayers 列表（每个 `@asset@` 可带 offset/scale 元数据）。
     *
     * @param depth 当前嵌套深度。
     */
    private parseSubLayerList(depth: number): UsdSubLayer[] {
        const token = this.current();
        if (!token) this.fail("subLayers 缺少值");
        if (this.isIdent(token, "None")) { this.next(); return []; }
        const entries: UsdSubLayer[] = [];
        const parseEntry = 
            /**
             * 解析单个 subLayer 条目（资产路径与其后的元数据块）。
             */
            (): UsdSubLayer => {
            const entryToken = this.next();
            if (!entryToken || entryToken.kind !== "asset") this.fail("subLayers 条目必须是 @layer.usda@", entryToken);
            const entry: UsdSubLayer = { assetPath: entryToken.value };
            if (this.isPunct(this.current(), "(")) {
                const block = this.parseMetadataBlock("sublayer", depth + 1);
                const meta = block.metadata;
                if (typeof meta.offset === "number") entry.layerOffset = meta.offset;
                if (typeof meta.scale === "number") entry.layerScale = meta.scale;
            }
            return entry;
        };
        if (this.isPunct(token, "[")) {
            this.next();
            while (!this.isPunct(this.current(), "]")) {
                const next = this.current();
                if (!next) this.fail("subLayers 列表未闭合（缺少 ]）");
                if (this.isPunct(next, ",") || this.isPunct(next, ";")) { this.next(); continue; }
                entries.push(parseEntry());
                if (entries.length > MAX_ARRAY_ITEMS) this.fail(`subLayers 数量超过限制 ${MAX_ARRAY_ITEMS}`);
            }
            this.next();
        } else {
            entries.push(parseEntry());
        }
        return entries;
    }
}

/**
 * 把同一字段的多个 list-op 块合并为一份（显式列表单独处理，其余操作字段覆盖）。
 *
 * @param existing 已累积的 list-op。
 * @param incoming 新解析到的 list-op。
 */
function mergeListOpInto(existing: UsdListOp | undefined, incoming: UsdListOp): UsdListOp {
    if (!existing) {
        const out: UsdListOp = {};
        if (incoming.isExplicit) out.isExplicit = true;
        for (const key of ["explicit", "prepended", "appended", "added", "deleted", "ordered"] as const) {
            if (incoming[key]) out[key] = incoming[key]!.slice();
        }
        return out;
    }
    if (incoming.isExplicit) {
        existing.isExplicit = true;
        existing.explicit = incoming.explicit ? incoming.explicit.slice() : [];
    }
    for (const key of ["prepended", "appended", "added", "deleted", "ordered"] as const) {
        if (incoming[key]) existing[key] = incoming[key]!.slice();
    }
    return existing;
}

/**
 * 把 relationship targets 或 attribute connections 的 list-op 写入属性 spec。
 *
 * @param prop 目标属性 spec。
 * @param field list-op 字段名（`targets` 或 `connections`）。
 * @param op list-op 运算符（缺省表示显式写入）。
 * @param items 该 list-op 的项列表。
 */
function applyPropertyListOp(
    prop: UsdPropertySpec,
    field: "targets" | "connections",
    op: string | undefined,
    items: any[]
): void {
    let list = prop.listOps?.[field];
    if (!list) {
        list = {};
        if (!prop.listOps) prop.listOps = {};
        prop.listOps[field] = list;
    }
    if (!op) {
        list.isExplicit = true;
        list.explicit = items.slice();
    } else {
        const key = op === "add" ? "added"
            : op === "append" ? "appended"
            : op === "prepend" ? "prepended"
            : op === "delete" ? "deleted"
            : "ordered";
        (list as any)[key] = items.slice();
    }
}

/**
 * 解析 USDA 文本图层；输入格式错误时抛出带行号与偏移上下文的错误。
 *
 * @param text USDA 源文本。
 * @param identifier 可选的图层标识符（默认 `<usda>`）。
 */
export function parseUsdaText(text: string, identifier = "<usda>"): UsdLayer {
    if (typeof text !== "string") throw new TypeError("USDA 输入必须是字符串。");
    if (text.length > 128 * 1024 * 1024) throw new RangeError("USDA 文本超过 128 MiB 限制。");
    const parser = new UsdaParser(text, identifier);
    return parser.parseLayer();
}
