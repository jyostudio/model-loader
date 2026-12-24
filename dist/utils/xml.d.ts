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
/** XML 解析错误，携带位置信息。 */
export declare class XmlParseError extends Error {
    /** 出错位置在源文本中的字符偏移。 */
    readonly offset: number;
    /** 出错位置所在行号（从 1 开始）。 */
    readonly line: number;
    /** 出错位置所在列号（从 1 开始）。 */
    readonly column: number;
    /**
     * 创建 XML 解析错误。
     * @param message 错误描述。
     * @param source 解析中的 XML 源文本。
     * @param offset 出错位置在源文本中的字符偏移。
     */
    constructor(message: string, source: string, offset: number);
}
/**
 * 解析字符/字符串实体。未知实体原样保留。
 * @param text 可能包含实体的文本。
 * @returns 解码后的文本。
 */
export declare function decodeXmlEntities(text: string): string;
/**
 * 从字节数组解码并解析 XML（自动识别 BOM）。
 * @param bytes XML 字节数据。
 * @returns 解析得到的根元素。
 */
export declare function parseXmlBytes(bytes: Uint8Array): XmlElement;
/**
 * 解析 XML 文本，返回根元素。
 * @param source XML 源文本。
 * @returns 解析得到的根元素。
 */
export declare function parseXml(source: string): XmlElement;
/**
 * 递归获取元素的文本内容（已裁剪首尾空白）。
 * @param element 目标元素。
 * @param deep 是否包含后代文本，默认 true。
 * @returns 裁剪首尾空白后的文本。
 */
export declare function getXmlText(element: XmlElement, deep?: boolean): string;
/**
 * 按本地名查找第一个直接子元素。
 * @param element 父元素，可为空。
 * @param localName 目标本地名。
 * @returns 第一个匹配的直接子元素；未找到返回 undefined。
 */
export declare function findXmlChild(element: XmlElement | undefined | null, localName: string): XmlElement | undefined;
/**
 * 按本地名查找全部直接子元素。
 * @param element 父元素，可为空。
 * @param localName 目标本地名。
 * @returns 所有匹配的直接子元素。
 */
export declare function findXmlChildren(element: XmlElement | undefined | null, localName: string): XmlElement[];
/**
 * 递归查找第一个指定本地名的后代元素（深度优先，不含自身）。
 * @param element 起始元素，可为空。
 * @param localName 目标本地名。
 * @returns 第一个匹配的后代元素；未找到返回 undefined。
 */
export declare function findXmlDescendant(element: XmlElement | undefined | null, localName: string): XmlElement | undefined;
/**
 * 读取属性精确值；不存在返回 undefined。
 * @param element 目标元素，可为空。
 * @param name 属性完整名称（含可能的前缀）。
 * @returns 属性值；不存在时返回 undefined。
 */
export declare function getXmlAttribute(element: XmlElement | undefined | null, name: string): string | undefined;
/**
 * 按属性的本地名读取（例如 `xlink:href` 用 `href` 查找）；精确匹配优先。
 * @param element 目标元素，可为空。
 * @param localName 属性的本地名（不含前缀）。
 * @returns 属性值；不存在时返回 undefined。
 */
export declare function getXmlAttributeByLocalName(element: XmlElement | undefined | null, localName: string): string | undefined;
/**
 * 读取指定本地名的第一个直接子元素的文本。
 * @param element 父元素，可为空。
 * @param localName 子元素的本地名。
 * @returns 子元素文本；子元素不存在时返回 undefined。
 */
export declare function getXmlChildText(element: XmlElement | undefined | null, localName: string): string | undefined;
