/**
 * 无 DOM 依赖的轻量 XML 解析器，适用于 COLLADA (.dae)、3MF (.model/.rels) 等文本 XML。
 *
 * 支持：XML 声明与处理指令、注释、CDATA、DOCTYPE 跳过、自闭合标签、单/双引号属性、
 * 预定义与数字字符实体、命名空间前缀（保留原始名称并提供 localName）。
 * 不支持外部实体与自定义 DTD 实体展开（未知实体按原文保留，避免外部解析风险）。
 */
import { decodeText } from "./binary.js";

/** 解析后的 XML 元素节点。 */
export interface XmlElement {
    /** 原始限定名（可能包含命名空间前缀）。 */
    name: string;
    /** 去掉前缀后的本地名。 */
    localName: string;
    /** 命名空间前缀（无前缀时省略）。 */
    prefix?: string;
    /** 属性映射（保留原始属性名，实体已解码）。 */
    attributes: Record<string, string>;
    /** 子元素列表（不包含文本节点）。 */
    children: XmlElement[];
    /** 直接文本内容（已解码，未裁剪）。 */
    text: string;
    /** 有序混合内容（文本字符串与子元素，按文档顺序）；仅当元素含文本或混排时存在。 */
    content?: Array<string | XmlElement>;
}

/**
 * 由本解析器创建、且所有属性名都不带命名空间前缀的元素。
 * 按本地名查找属性时，若精确名不存在且元素在本集合中，可立即确定不存在带前缀的别名。
 * 手工构造或带前缀属性的元素不在集合中，仍走原有完整回退路径。
 */
const noPrefixedAttributes = new WeakSet<XmlElement>();

/** XML 解析错误，携带位置信息。 */
export class XmlParseError extends Error {
    /** 出错位置在源文本中的字符偏移。 */
    public readonly offset: number;
    /** 出错位置所在行号（从 1 开始）。 */
    public readonly line: number;
    /** 出错位置所在列号（从 1 开始）。 */
    public readonly column: number;
    /**
     * 创建 XML 解析错误。
     * @param message 错误描述。
     * @param source 解析中的 XML 源文本。
     * @param offset 出错位置在源文本中的字符偏移。
     */
    constructor(message: string, source: string, offset: number) {
        let line = 1, column = 1;
        for (let i = 0; i < offset && i < source.length; i++) {
            if (source.charCodeAt(i) === 10) { line++; column = 1; } else column++;
        }
        super(`XML 解析错误（第 ${line} 行第 ${column} 列）：${message}`);
        this.name = "XmlParseError";
        this.offset = offset;
        this.line = line;
        this.column = column;
    }
}

/**
 * 解析字符/字符串实体。未知实体原样保留。
 * @param text 可能包含实体的文本。
 * @returns 解码后的文本。
 */
export function decodeXmlEntities(text: string): string {
    if (!text.includes("&")) return text;
    return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (match, entity: string) => {
        switch (entity) {
            case "amp": return "&";
            case "lt": return "<";
            case "gt": return ">";
            case "quot": return "\"";
            case "apos": return "'";
            default: {
                const cp = entity[1] === "x" || entity[1] === "X"
                    ? Number.parseInt(entity.slice(2), 16)
                    : Number.parseInt(entity.slice(1), 10);
                const valid = cp === 0x9 || cp === 0xa || cp === 0xd ||
                    (cp >= 0x20 && cp <= 0xd7ff) ||
                    (cp >= 0xe000 && cp <= 0xfffd) ||
                    (cp >= 0x10000 && cp <= 0x10ffff);
                if (!Number.isFinite(cp) || !valid) throw new RangeError(`非法 XML 字符引用 &${entity};`);
                return String.fromCodePoint(cp);
            }
        }
    });
}

/**
 * 判断字符码位是否可作为 XML 名称的首字符（ASCII 快速路径，非 ASCII 沿用原有宽松规则）。
 * @param code UTF-16 码元。
 * @returns 是否为合法的名称起始字符。
 */
function isNameStartCode(code: number): boolean {
    return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 58 || code > 0x7f;
}

/**
 * 判断字符码位是否可作为 XML 名称的后续字符。
 * @param code UTF-16 码元。
 * @returns 是否为合法的名称字符。
 */
function isNameCharCode(code: number): boolean {
    return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) ||
        (code >= 48 && code <= 57) || code === 95 || code === 45 || code === 46 || code === 58 || code > 0x7f;
}

/**
 * 判断字符码位是否为 XML 标签间空白；ASCII 快速判断，非 ASCII 回退到 `\s` 以保持原语义。
 * @param code UTF-16 码元。
 * @returns 是否为空白字符。
 */
function isWhitespaceCode(code: number): boolean {
    if (code === 32 || (code >= 9 && code <= 13)) return true;
    if (code < 128) return false;
    return /\s/.test(String.fromCharCode(code));
}

/**
 * 从字节数组解码并解析 XML（自动识别 BOM）。
 * @param bytes XML 字节数据。
 * @returns 解析得到的根元素。
 */
export function parseXmlBytes(bytes: Uint8Array): XmlElement {
    return parseXml(decodeText(bytes));
}

/**
 * 解析 XML 文本，返回根元素。
 * @param source XML 源文本。
 * @returns 解析得到的根元素。
 */
export function parseXml(source: string): XmlElement;
/**
 * 实现签名额外接收仅供 3MF 内部使用的 `compact`；公开重载只保留一个参数。
 * compact 模式不保存 text/content，但仍解码校验实体并执行根外文本检查。
 */
export function parseXml(source: string, compact = false): XmlElement {
    // 去掉 UTF-8 BOM 字符
    if (source.charCodeAt(0) === 0xfeff) source = source.slice(1);
    const len = source.length;
    let pos = 0;
    let root: XmlElement | undefined;
    const stack: XmlElement[] = [];

    const error =
        /**
         * 在指定位置抛出 XmlParseError。
         * @param message 错误描述。
         * @param at 源文本偏移，默认当前解析位置。
         */
        (message: string, at = pos): never => {
            throw new XmlParseError(message, source, at);
        };

    const appendText =
        /**
         * 解码并追加文本节点内容，维护元素的纯文本与混合内容。
         * @param raw 原始文本片段。
         * @param decode 是否解码字符实体。
         * @param segmentStart 片段在源文本中的起始偏移，默认当前解析位置。
         */
        (raw: string, decode: boolean, segmentStart: number = pos): void => {
            let value = raw;
            if (decode) {
                try {
                    value = decodeXmlEntities(raw);
                } catch (cause) {
                    const match = /&#[^;]*;/.exec(raw);
                    const rel = match ? raw.indexOf(match[0]) : 0;
                    error(cause instanceof Error ? cause.message : "实体解码失败。", segmentStart + Math.max(0, rel));
                }
            }
            if (stack.length > 0) {
                const parent = stack[stack.length - 1];
                if (compact) {
                    // 3MF 根 <metadata> 的文本是模型名称等输出元数据，必须保留；其余结构空白不保存。
                    if (parent.localName === "metadata") parent.text += value;
                    return;
                }
                if (parent.content !== undefined) parent.content.push(value);
                else if (parent.children.length > 0 && value.length > 0) parent.content = [...parent.children, value];
                parent.text += value;
            }
            else if (value.trim().length > 0) error("根元素之外出现非空白文本。", segmentStart);
        };

    const skipUntil =
        /**
         * 从 start 查找标记并返回其后的位置；未找到时抛出解析错误。
         * @param marker 结束标记。
         * @param start 搜索起点。
         * @param what 错误信息中的结构名称。
         * @returns 结束标记之后的位置。
         */
        (marker: string, start: number, what: string): number => {
            const idx = source.indexOf(marker, start);
            if (idx < 0) error(`未闭合的${what}。`, start);
            return idx + marker.length;
        };

    while (pos < len) {
        const lt = source.indexOf("<", pos);
        if (lt < 0) {
            appendText(source.slice(pos), true, pos);
            pos = len;
            break;
        }
        if (lt > pos) {
            appendText(source.slice(pos, lt), true, pos);
            pos = lt;
        }

        // 注释
        if (source.startsWith("<!--", pos)) {
            const end = skipUntil("-->", pos + 4, "注释");
            pos = end;
            continue;
        }
        // CDATA（仅允许在元素内）
        if (source.startsWith("<![CDATA[", pos)) {
            const end = skipUntil("]]>", pos + 9, "CDATA");
            appendText(source.slice(pos + 9, end - 3), false, pos + 9);
            pos = end;
            continue;
        }
        // 处理指令（XML 声明等）
        if (source.startsWith("<?", pos)) {
            const end = skipUntil("?>", pos + 2, "处理指令");
            pos = end;
            continue;
        }
        // DOCTYPE / 其他声明：跳至匹配的 >，考虑内部子集 [...]、引号、注释与 PI
        if (source.startsWith("<!", pos)) {
            let i = pos + 2;
            let bracket = 0;
            let quote = "";
            for (; i < len; i++) {
                const ch = source[i];
                if (quote) {
                    if (ch === quote) quote = "";
                } else if (source.startsWith("<!--", i)) {
                    const endComment = source.indexOf("-->", i + 4);
                    if (endComment < 0) error("DOCTYPE 中的注释未闭合。", i);
                    i = endComment + 2;
                } else if (source.startsWith("<?", i)) {
                    const endPi = source.indexOf("?>", i + 2);
                    if (endPi < 0) error("DOCTYPE 中的处理指令未闭合。", i);
                    i = endPi + 1;
                } else if (ch === "\"" || ch === "'") {
                    quote = ch;
                } else if (ch === "[") {
                    bracket++;
                } else if (ch === "]") {
                    if (bracket > 0) bracket--;
                } else if (ch === ">" && bracket === 0) {
                    break;
                }
            }
            if (i >= len) error("未闭合的 XML 声明/DOCTYPE。", pos);
            pos = i + 1;
            continue;
        }
        // 结束标签
        if (source.charCodeAt(pos + 1) === 47) { // '/'
            const start = pos;
            pos += 2;
            while (pos < len && isWhitespaceCode(source.charCodeAt(pos))) pos++;
            const nameStart = pos;
            while (pos < len && isNameCharCode(source.charCodeAt(pos))) pos++;
            const closeName = source.slice(nameStart, pos);
            while (pos < len && isWhitespaceCode(source.charCodeAt(pos))) pos++;
            if (source.charCodeAt(pos) !== 62) error(`结束标签 </${closeName}> 格式错误。`, start);
            pos++;
            const open = stack.pop();
            if (!open) error(`多余的结束标签 </${closeName}>。`, start);
            if (open!.name !== closeName) error(`结束标签 </${closeName}> 与开始标签 <${open!.name}> 不匹配。`, start);
            continue;
        }

        // 开始标签或自闭合标签
        const tagStart = pos;
        pos++;
        if (!isNameStartCode(source.charCodeAt(pos))) error("标签名非法。", pos);
        const nameStart = pos;
        while (pos < len && isNameCharCode(source.charCodeAt(pos))) pos++;
        const tagName = source.slice(nameStart, pos);
        const attributes: Record<string, string> = Object.create(null) as Record<string, string>;
        let hasPrefixedAttribute = false;
        let selfClosing = false;
        while (pos < len) {
            // 跳过空白
            const beforeSpace = pos;
            while (pos < len && isWhitespaceCode(source.charCodeAt(pos))) pos++;
            if (pos >= len) error(`标签 <${tagName}> 未闭合。`, tagStart);
            const code = source.charCodeAt(pos);
            if (code === 62) { pos++; break; }
            if (code === 47 && source.charCodeAt(pos + 1) === 62) { selfClosing = true; pos += 2; break; }
            if (pos === beforeSpace) error(`标签 <${tagName}> 的属性之间缺少空白。`, pos);
            if (!isNameStartCode(code)) error(`标签 <${tagName}> 的属性名非法。`, pos);
            const attrNameStart = pos;
            while (pos < len && isNameCharCode(source.charCodeAt(pos))) pos++;
            const attrName = source.slice(attrNameStart, pos);
            if (!hasPrefixedAttribute && attrName.includes(":")) hasPrefixedAttribute = true;
            if (attrName in attributes) error(`标签 <${tagName}> 的属性 ${attrName} 重复。`, attrNameStart);
            while (pos < len && isWhitespaceCode(source.charCodeAt(pos))) pos++;
            if (source.charCodeAt(pos) !== 61) error(`属性 ${attrName} 缺少 '='。`, pos);
            pos++;
            while (pos < len && isWhitespaceCode(source.charCodeAt(pos))) pos++;
            const quoteCode = source.charCodeAt(pos);
            if (quoteCode !== 34 && quoteCode !== 39) error(`属性 ${attrName} 的值必须加引号。`, pos);
            const quote = quoteCode === 34 ? "\"" : "'";
            pos++;
            const valueStart = pos;
            const valueEnd = source.indexOf(quote, valueStart);
            if (valueEnd < 0) error(`属性 ${attrName} 的引号未闭合。`, valueStart);
            const rawValue = source.slice(valueStart, valueEnd);
            if (rawValue.includes("<")) error(`属性 ${attrName} 的值不能包含 '<'。`, valueStart);
            try {
                attributes[attrName] = decodeXmlEntities(rawValue);
            } catch (cause) {
                const match = /&#[^;]*;/.exec(rawValue);
                const rel = match ? rawValue.indexOf(match[0]) : 0;
                error(cause instanceof Error ? cause.message : "属性实体解码失败。", valueStart + Math.max(0, rel));
            }
            pos = valueEnd + 1;
        }

        const colon = tagName.indexOf(":");
        const element: XmlElement = {
            name: tagName,
            localName: colon >= 0 ? tagName.slice(colon + 1) : tagName,
            attributes,
            children: [],
            text: ""
        };
        if (colon > 0) element.prefix = tagName.slice(0, colon);
        if (!hasPrefixedAttribute) noPrefixedAttributes.add(element);

        if (stack.length > 0) {
            const parent = stack[stack.length - 1];
            parent.children.push(element);
            if (!compact) {
                if (parent.content !== undefined) parent.content.push(element);
                else if (parent.text.length > 0) parent.content = [parent.text, element];
            }
        } else {
            if (root) error("XML 文档包含多个根元素。", tagStart);
            root = element;
        }
        if (!selfClosing) stack.push(element);
    }

    if (stack.length > 0) {
        const unclosed = stack[stack.length - 1];
        error(`元素 <${unclosed.name}> 未闭合。`, len);
    }
    if (!root) error("XML 文档为空（没有根元素）。", 0);
    return root!;
}

/**
 * 递归获取元素的文本内容（已裁剪首尾空白）。
 * @param element 目标元素。
 * @param deep 是否包含后代文本，默认 true。
 * @returns 裁剪首尾空白后的文本。
 */
export function getXmlText(element: XmlElement, deep = true): string {
    if (!deep) return element.text.trim();
    // 叶子元素（无子元素且无混排内容）的 text 已经是完整文本，无需建栈再拼接。
    if (element.children.length === 0 && element.content === undefined) return element.text.trim();
    let result = "";
    const stack: Array<string | XmlElement> = [];
    const pushElement =
        /**
         * 将元素的子内容逆序压栈，以便按文档顺序弹出。
         * @param el 要压入的子元素。
         */
        (el: XmlElement): void => {
            if (el.content !== undefined) {
                for (let i = el.content.length - 1; i >= 0; i--) stack.push(el.content[i]);
                return;
            }
            for (let i = el.children.length - 1; i >= 0; i--) stack.push(el.children[i]);
            if (el.text.length > 0) stack.push(el.text);
        };
    pushElement(element);
    while (stack.length > 0) {
        const item = stack.pop()!;
        if (typeof item === "string") {
            result += item;
        } else {
            pushElement(item);
        }
    }
    return result.trim();
}

/**
 * 按本地名查找第一个直接子元素。
 * @param element 父元素，可为空。
 * @param localName 目标本地名。
 * @returns 第一个匹配的直接子元素；未找到返回 undefined。
 */
export function findXmlChild(element: XmlElement | undefined | null, localName: string): XmlElement | undefined {
    if (!element) return undefined;
    for (const child of element.children) {
        if (child.localName === localName) return child;
    }
    return undefined;
}

/**
 * 按本地名查找全部直接子元素。
 * @param element 父元素，可为空。
 * @param localName 目标本地名。
 * @returns 所有匹配的直接子元素。
 */
export function findXmlChildren(element: XmlElement | undefined | null, localName: string): XmlElement[] {
    if (!element) return [];
    return element.children.filter(child => child.localName === localName);
}

/**
 * 递归查找第一个指定本地名的后代元素（深度优先，不含自身）。
 * @param element 起始元素，可为空。
 * @param localName 目标本地名。
 * @returns 第一个匹配的后代元素；未找到返回 undefined。
 */
export function findXmlDescendant(element: XmlElement | undefined | null, localName: string): XmlElement | undefined {
    if (!element) return undefined;
    const stack: XmlElement[] = [];
    for (let i = element.children.length - 1; i >= 0; i--) stack.push(element.children[i]);
    while (stack.length > 0) {
        const current = stack.pop()!;
        if (current.localName === localName) return current;
        for (let i = current.children.length - 1; i >= 0; i--) stack.push(current.children[i]);
    }
    return undefined;
}

/**
 * 读取属性精确值；不存在返回 undefined。
 * @param element 目标元素，可为空。
 * @param name 属性完整名称（含可能的前缀）。
 * @returns 属性值；不存在时返回 undefined。
 */
export function getXmlAttribute(element: XmlElement | undefined | null, name: string): string | undefined {
    if (!element) return undefined;
    return Object.prototype.hasOwnProperty.call(element.attributes, name) ? element.attributes[name] : undefined;
}

/**
 * 按属性的本地名读取（例如 `xlink:href` 用 `href` 查找）；精确匹配优先。
 * @param element 目标元素，可为空。
 * @param localName 属性的本地名（不含前缀）。
 * @returns 属性值；不存在时返回 undefined。
 */
export function getXmlAttributeByLocalName(element: XmlElement | undefined | null, localName: string): string | undefined {
    if (!element) return undefined;
    if (Object.prototype.hasOwnProperty.call(element.attributes, localName)) return element.attributes[localName];
    if (noPrefixedAttributes.has(element)) return undefined;
    const suffixLength = localName.length;
    for (const key in element.attributes) {
        const colon = key.indexOf(":");
        if (colon >= 0 && key.length === colon + 1 + suffixLength && key.startsWith(localName, colon + 1)) {
            return element.attributes[key];
        }
    }
    return undefined;
}

/**
 * 读取指定本地名的第一个直接子元素的文本。
 * @param element 父元素，可为空。
 * @param localName 子元素的本地名。
 * @returns 子元素文本；子元素不存在时返回 undefined。
 */
export function getXmlChildText(element: XmlElement | undefined | null, localName: string): string | undefined {
    const child = findXmlChild(element, localName);
    return child ? getXmlText(child) : undefined;
}
