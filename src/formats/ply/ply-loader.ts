import { GeometryType, type Face, type Mesh, type Model } from "../../core/model.js";
import type { ModelLoadOptions } from "../../core/load-options.js";
import { BinaryReader, decodeLatin1, decodeText, encodeText, toUint8Array } from "../../utils/binary.js";
import { basenameFromPath, requireResource } from "../../utils/resource.js";

/** 空索引数组（所有缺省面属性共享，语义与 MeshBuilder.build 的空数组一致）。 */
const EMPTY_INDEX_ARRAY = new Uint32Array(0);

/**
 * 将已校验的数值索引列表复制为新 Uint32Array（每个面/属性拥有独立数组）。
 * @param values 索引列表。
 * @returns 新的 Uint32Array。
 */
function copyIndicesToUint32(values: ArrayLike<number>): Uint32Array {
    if (values instanceof Uint32Array) return values.slice();
    const out = new Uint32Array(values.length);
    for (let i = 0; i < out.length; i++) out[i] = values[i];
    return out;
}

/**
 * 创建重复填充同一索引的 Uint32Array。
 * @param value 填充值。
 * @param count 数组长度。
 * @returns 新的 Uint32Array。
 */
function filledUint32(value: number, count: number): Uint32Array {
    const out = new Uint32Array(count);
    out.fill(value);
    return out;
}

/** PLY 文件头声明的编码。 */
export type PLYEncoding = "ascii" | "binary_little_endian" | "binary_big_endian";

/** PLY 属性元数据表项。 */
export interface PLYPropertyMetadata {
    /** 属性在文件中的原始名称。 */
    name: string;
    /** 声明的类型名；list 属性固定为 "list"。 */
    type: string;
    /** 该属性是否为 list 属性。 */
    list: boolean;
    /** list 属性的计数类型名（仅 list 属性存在）。 */
    countType?: string;
    /** list 属性的元素类型名（仅 list 属性存在）。 */
    itemType?: string;
}

/** PLY element 元数据表项。 */
export interface PLYElementMetadata {
    /** element 在文件中的原始名称。 */
    name: string;
    /** 该 element 声明的记录数量。 */
    count: number;
    /** 该 element 内各属性的元数据列表。 */
    properties: PLYPropertyMetadata[];
}

/** PLY 模型 metadata 的稳定字段说明。 */
export interface PLYMetadata {
    /** 模型格式标识，固定为 "ply"。 */
    format: "ply";
    /** 文件头声明的 PLY 版本。 */
    version: string;
    /** 文件编码：ASCII、小端二进制或大端二进制。 */
    encoding: PLYEncoding;
    /** 文件头中的 comment 行文本列表。 */
    comments: string[];
    /** 文件头中的 obj_info 行文本列表。 */
    objInfo: string[];
    /** 文件头声明的 element 元数据列表。 */
    elements: PLYElementMetadata[];
    /** 读取到的顶点数量。 */
    vertexCount: number;
    /** 读取到的面数量。 */
    faceCount: number;
    /** 读取到的边数量。 */
    edgeCount: number;
    /** 根据实际数据判定的几何类型。 */
    geometryType: "mesh" | "pointCloud" | "line";
    /** 是否包含顶点法线。 */
    hasVertexNormals: boolean;
    /** 是否包含顶点 UV。 */
    hasVertexUVs: boolean;
    /** 是否包含顶点颜色。 */
    hasVertexColors: boolean;
    /** 顶点颜色是否带 alpha 通道。 */
    hasVertexAlpha: boolean;
    /** 是否包含逐面法线。 */
    hasFaceNormals: boolean;
    /** 是否包含逐面颜色。 */
    hasFaceColors: boolean;
    /** 是否包含逐面纹理坐标。 */
    hasFaceTexcoords: boolean;
    /** 顶点颜色归一化规则；无顶点颜色时为 null。 */
    vertexColorEncoding: string | null;
    /** 面颜色归一化规则；无面颜色时为 null。 */
    faceColorEncoding: string | null;
    /**
     * 颜色归一化规则摘要（兼容字段）：仅一组有颜色时同该组编码；
     * 两组都有颜色且编码一致时同该编码；两组不一致时为 "mixed(vertex=...,face=...)"；
     * 无颜色时为 null。
     */
    colorEncoding: string | null;
    /** 解析过程中记录的警告消息（当前实现不产生警告）。 */
    warnings: string[];
}

/** PLY 标量类型的数值类别：有符号整数、无符号整数或浮点数。 */
type PlyKind = "int" | "uint" | "float";

interface PlyTypeDef {
    /** 规范化后的类型名（如 int8、uint16、float32）。 */
    canonical: string;
    /** 该类型在二进制数据中占用的字节数。 */
    size: number;
    /** 数值类别。 */
    kind: PlyKind;
    /** 整数类型可表示的最小值。 */
    min?: number;
    /** 整数类型可表示的最大值。 */
    max?: number;
}

const PLY_TYPES: { [name: string]: PlyTypeDef } = {
    char: { canonical: "int8", size: 1, kind: "int", min: -128, max: 127 },
    int8: { canonical: "int8", size: 1, kind: "int", min: -128, max: 127 },
    uchar: { canonical: "uint8", size: 1, kind: "uint", min: 0, max: 255 },
    uint8: { canonical: "uint8", size: 1, kind: "uint", min: 0, max: 255 },
    short: { canonical: "int16", size: 2, kind: "int", min: -32768, max: 32767 },
    int16: { canonical: "int16", size: 2, kind: "int", min: -32768, max: 32767 },
    ushort: { canonical: "uint16", size: 2, kind: "uint", min: 0, max: 65535 },
    uint16: { canonical: "uint16", size: 2, kind: "uint", min: 0, max: 65535 },
    int: { canonical: "int32", size: 4, kind: "int", min: -2147483648, max: 2147483647 },
    int32: { canonical: "int32", size: 4, kind: "int", min: -2147483648, max: 2147483647 },
    uint: { canonical: "uint32", size: 4, kind: "uint", min: 0, max: 4294967295 },
    uint32: { canonical: "uint32", size: 4, kind: "uint", min: 0, max: 4294967295 },
    float: { canonical: "float32", size: 4, kind: "float" },
    float32: { canonical: "float32", size: 4, kind: "float" },
    double: { canonical: "float64", size: 8, kind: "float" },
    float64: { canonical: "float64", size: 8, kind: "float" }
};

const MAX_ELEMENT_COUNT = 20_000_000;
const MAX_LIST_COUNT = 20_000_000;
const MAX_HEADER_BYTES = 16 * 1024 * 1024;
const MAX_HEADER_LINE_BYTES = 1024 * 1024;

const UV_ALIAS_PAIRS: readonly (readonly [string, string])[] = [
    ["s", "t"],
    ["u", "v"],
    ["texture_u", "texture_v"],
    ["texture_s", "texture_t"],
    ["tu", "tv"],
    ["u0", "v0"]
];

interface PlyPropertyDef {
    /** 属性的原始名称。 */
    name: string;
    /** 用于匹配与查重的小写属性名。 */
    normalizedName: string;
    /** 该属性是否为 list 属性。 */
    list: boolean;
    /** 标量属性的类型。 */
    typeName?: string;
    /** 标量属性解析后的类型定义。 */
    typeDef?: PlyTypeDef;
    /** list 属性的计数类型与元素类型。 */
    countTypeName?: string;
    /** list 属性的计数类型定义。 */
    countTypeDef?: PlyTypeDef;
    /** list 属性的元素类型名。 */
    itemTypeName?: string;
    /** list 属性的元素类型定义。 */
    itemTypeDef?: PlyTypeDef;
    /** 解析阶段内部使用的语义角色。 */
    role?: string;
}

interface PlyElementDef {
    /** element 的原始名称。 */
    name: string;
    /** 用于匹配的小写 element 名称。 */
    normalizedName: string;
    /** element 的声明数量。 */
    count: number;
    /** element 内的属性定义列表。 */
    properties: PlyPropertyDef[];
}

interface HeaderInfo {
    /** 文件编码。 */
    encoding: PLYEncoding;
    /** 文件头声明的 PLY 版本。 */
    version: string;
    /** 文件头中的 comment 行文本列表。 */
    comments: string[];
    /** 文件头中的 obj_info 行文本列表。 */
    objInfo: string[];
    /** 文件头声明的 element 定义列表。 */
    elements: PlyElementDef[];
    /** 数据区在字节数组中的起始偏移（位于 end_header 行之后）。 */
    dataOffset: number;
}

interface ColorSpec {
    /** 红色通道属性。 */
    r: PlyPropertyDef;
    /** 绿色通道属性。 */
    g: PlyPropertyDef;
    /** 蓝色通道属性。 */
    b: PlyPropertyDef;
    /** 可选的 alpha 通道属性。 */
    a?: PlyPropertyDef;
}

/**
 * 解析 PLY 属性类型名并返回对应的类型定义。
 * @param rawName 文件中的类型名称（不区分大小写）。
 * @param context 用于错误消息的上下文说明。
 * @returns 对应的 PLY 类型定义。
 */
function resolvePlyType(rawName: string, context: string): PlyTypeDef {
    const def = PLY_TYPES[rawName.toLowerCase()];
    if (!def) throw new Error(`${context}: 不支持的 PLY 属性类型 "${rawName}"。`);
    return def;
}

/**
 * 解析 PLY 文件头，提取编码、版本、注释与元素结构。
 * @param bytes 文件字节（包含文件头）。
 * @returns 解析得到的文件头信息。
 */
function parseHeader(bytes: Uint8Array): HeaderInfo {
    let pos = 0;
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) pos = 3;
    let lineNo = 0;
    let magicSeen = false;
    let formatSeen = false;
    let encoding: PLYEncoding | null = null;
    let version = "";
    let ended = false;
    let dataOffset = 0;
    const comments: string[] = [];
    const objInfo: string[] = [];
    const elements: PlyElementDef[] = [];
    const elementNames = new Set<string>();
    let currentElement: PlyElementDef | null = null;
    const propertyNamesByElement = new Map<PlyElementDef, Set<string>>();

    while (pos < bytes.length) {
        const lineStart = pos;
        let end = pos;
        while (end < bytes.length && bytes[end] !== 10 && bytes[end] !== 13) end++;
        if (end - lineStart > MAX_HEADER_LINE_BYTES) throw new Error("PLY header: 单行长度超出上限。");
        const terminated = end < bytes.length;
        const line = decodeLatin1(bytes.subarray(lineStart, end));
        pos = end;
        if (terminated) {
            if (bytes[pos] === 13 && bytes[pos + 1] === 10) pos += 2;
            else pos += 1;
        }
        lineNo++;
        if (pos > MAX_HEADER_BYTES) throw new Error(`PLY header 超过 ${MAX_HEADER_BYTES} 字节上限或缺少 end_header。`);
        const trimmed = line.trim();
        if (lineNo === 1) {
            if (trimmed !== "ply") {
                throw new Error(`PLY header 第 1 行必须为 "ply"，实际为 "${trimmed.slice(0, 60)}"。`);
            }
            magicSeen = true;
            if (!terminated) break;
            continue;
        }
        if (trimmed.length === 0) {
            if (!terminated) break;
            continue;
        }
        if (trimmed.toLowerCase() === "end_header") {
            dataOffset = pos;
            ended = true;
            break;
        }
        const tokens = trimmed.split(/\s+/);
        const keyword = tokens[0].toLowerCase();
        if (keyword === "format") {
            if (formatSeen) throw new Error(`PLY header 第 ${lineNo} 行: 重复的 format 声明。`);
            if (currentElement) throw new Error(`PLY header 第 ${lineNo} 行: format 声明必须位于元素声明之前。`);
            if (tokens.length !== 3) {
                throw new Error(`PLY header 第 ${lineNo} 行: 无效的 format 声明 "${trimmed}"（应为 "format <encoding> 1.0"）。`);
            }
            const fmt = tokens[1].toLowerCase();
            if (fmt !== "ascii" && fmt !== "binary_little_endian" && fmt !== "binary_big_endian") {
                throw new Error(`PLY header 第 ${lineNo} 行: 不支持的 format "${tokens[1]}"。`);
            }
            if (tokens[2] !== "1.0") {
                throw new Error(`PLY header 第 ${lineNo} 行: 不支持的 PLY 版本 "${tokens[2]}"（仅支持 1.0）。`);
            }
            encoding = fmt;
            version = tokens[2];
            formatSeen = true;
            continue;
        }
        if (keyword === "comment" || keyword === "obj_info") {
            const m = /^(?:comment|obj_info)(?:\s+([\s\S]*))?$/i.exec(trimmed);
            const text = (m?.[1] ?? "").trimEnd();
            if (keyword === "comment") comments.push(text);
            else objInfo.push(text);
            continue;
        }
        if (keyword === "element") {
            if (!formatSeen) throw new Error(`PLY header 第 ${lineNo} 行: element 出现在 format 之前。`);
            if (tokens.length !== 3) {
                throw new Error(`PLY header 第 ${lineNo} 行: 无效的 element 声明 "${trimmed}"。`);
            }
            const name = tokens[1];
            const normalizedName = name.toLowerCase();
            if (elementNames.has(normalizedName)) {
                throw new Error(`PLY header 第 ${lineNo} 行: 重复的 element "${name}"。`);
            }
            if (!/^[0-9]+$/.test(tokens[2])) {
                throw new Error(`PLY header 第 ${lineNo} 行: element "${name}" 的 count 必须是非负整数，实际为 "${tokens[2]}"。`);
            }
            const count = Number(tokens[2]);
            if (!Number.isSafeInteger(count) || count > MAX_ELEMENT_COUNT) {
                throw new Error(`PLY header 第 ${lineNo} 行: element "${name}" 的 count ${tokens[2]} 过大（上限 ${MAX_ELEMENT_COUNT}）。`);
            }
            currentElement = { name, normalizedName, count, properties: [] };
            elements.push(currentElement);
            elementNames.add(normalizedName);
            propertyNamesByElement.set(currentElement, new Set<string>());
            continue;
        }
        if (keyword === "property") {
            if (!currentElement) throw new Error(`PLY header 第 ${lineNo} 行: property 不属于任何 element。`);
            const names = propertyNamesByElement.get(currentElement)!;
            if (tokens[1]?.toLowerCase() === "list") {
                if (tokens.length !== 5) {
                    throw new Error(`PLY header 第 ${lineNo} 行: 无效的 list property 声明 "${trimmed}"。`);
                }
                const countTypeName = tokens[2];
                const itemTypeName = tokens[3];
                const name = tokens[4];
                const countTypeDef = resolvePlyType(countTypeName, `PLY header 第 ${lineNo} 行`);
                if (countTypeDef.kind === "float") {
                    throw new Error(`PLY header 第 ${lineNo} 行: list count 类型不能为浮点类型 "${countTypeName}"。`);
                }
                const itemTypeDef = resolvePlyType(itemTypeName, `PLY header 第 ${lineNo} 行`);
                const normalizedName = name.toLowerCase();
                if (names.has(normalizedName)) {
                    throw new Error(`PLY header 第 ${lineNo} 行: element "${currentElement.name}" 中重复的 property "${name}"。`);
                }
                names.add(normalizedName);
                currentElement.properties.push({
                    name,
                    normalizedName,
                    list: true,
                    countTypeName,
                    countTypeDef,
                    itemTypeName,
                    itemTypeDef
                });
            } else {
                if (tokens.length !== 3) {
                    throw new Error(`PLY header 第 ${lineNo} 行: 无效的 property 声明 "${trimmed}"。`);
                }
                const typeName = tokens[1];
                const name = tokens[2];
                const typeDef = resolvePlyType(typeName, `PLY header 第 ${lineNo} 行`);
                const normalizedName = name.toLowerCase();
                if (names.has(normalizedName)) {
                    throw new Error(`PLY header 第 ${lineNo} 行: element "${currentElement.name}" 中重复的 property "${name}"。`);
                }
                names.add(normalizedName);
                currentElement.properties.push({
                    name,
                    normalizedName,
                    list: false,
                    typeName,
                    typeDef
                });
            }
            continue;
        }
        throw new Error(`PLY header 第 ${lineNo} 行: 不支持的 header 指令 "${trimmed.slice(0, 80)}"。`);
    }

    if (!magicSeen) throw new Error("PLY: 输入为空或缺少 magic \"ply\"。");
    if (!ended) throw new Error("PLY header 缺少 end_header 行（文件头被截断）。");
    if (!formatSeen || !encoding) throw new Error("PLY header 缺少 format 声明。");
    for (const el of elements) {
        if (el.count > 0 && el.properties.length === 0) {
            throw new Error(`PLY header: element "${el.name}" 声明了 ${el.count} 条记录，但没有任何 property。`);
        }
    }
    return { encoding, version, comments, objInfo, elements, dataOffset };
}

interface PlyReader {
    /**
     * 读取一个标量值。
     * @param type 目标标量类型。
     * @returns 读取到的数值。
     */
    readScalar(type: PlyTypeDef): number;
    /**
     * 跳过一个标量值。
     * @param type 待跳过的标量类型。
     */
    skipScalar(type: PlyTypeDef): void;
    /**
     * 读取 list 的元素数量。
     * @param type 计数使用的整数类型。
     * @returns 校验后的元素数量。
     */
    readListCount(type: PlyTypeDef): number;
    /**
     * 校验剩余数据是否足以容纳指定数量的 list 元素。
     * @param count 元素数量。
     * @param itemType list 的元素类型。
     */
    ensureListCapacity(count: number, itemType: PlyTypeDef): void;
    /**
     * 跳过指定数量的 list 元素。
     * @param count 元素数量。
     * @param itemType list 的元素类型。
     */
    skipListItems(count: number, itemType: PlyTypeDef): void;
    /**
     * 断言数据区已全部读取，没有多余内容。
     */
    assertEnd(): void;
}

/**
 * 判断字符码是否为 PLY 认可的空格类空白字符。
 * @param code 字符码。
 * @returns 是空白字符时返回 true。
 */
function isWhitespaceCode(code: number): boolean {
    return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11;
}

/** 从 ASCII 文本读取 PLY 标量与 list 的读取器。 */
class AsciiPlyReader implements PlyReader {
    /** 当前读取位置（字符偏移）。 */
    private pos = 0;

    /**
     * 创建 ASCII PLY 读取器。
     * @param text 数据区文本。
     */
    constructor(private readonly text: string) {}

    /**
     * 跳过从当前位置起连续出现的空白字符。
     */
    private skipWhitespace(): void {
        while (this.pos < this.text.length && isWhitespaceCode(this.text.charCodeAt(this.pos))) this.pos++;
    }

    /**
     * 读取下一个以空白分隔的 token。
     * @returns token 文本。
     */
    private nextToken(): string {
        this.skipWhitespace();
        if (this.pos >= this.text.length) {
            throw new Error(`PLY ASCII 数据提前结束（字符偏移 ${this.pos}）。`);
        }
        const start = this.pos;
        while (this.pos < this.text.length && !isWhitespaceCode(this.text.charCodeAt(this.pos))) this.pos++;
        return this.text.slice(start, this.pos);
    }

    /**
     * 将 token 解析为指定 PLY 类型的标量值，并校验数值范围。
     * @param type 目标标量类型。
     * @param token 待解析的 token。
     * @returns 解析并通过校验的数值。
     */
    private parseScalar(type: PlyTypeDef, token: string): number {
        const value = Number(token);
        if (!Number.isFinite(value)) {
            throw new Error(`无效的 PLY ASCII ${type.canonical} 数值 "${token}"。`);
        }
        if (type.kind !== "float") {
            if (!Number.isInteger(value) || value < type.min! || value > type.max!) {
                throw new Error(`PLY ASCII ${type.canonical} 越界或非整数："${token}"。`);
            }
        }
        return value;
    }

    /**
     * 读取一个标量值。
     * @param type 目标标量类型。
     * @returns 读取到的数值。
     */
    public readScalar(type: PlyTypeDef): number {
        return this.parseScalar(type, this.nextToken());
    }

    /**
     * 跳过一个标量值。
     * @param _type 待跳过的标量类型（仅用于满足读取器接口）。
     */
    public skipScalar(_type: PlyTypeDef): void {
        this.nextToken();
    }

    /**
     * 读取并校验 list 的元素数量。
     * @param type 计数使用的整数类型。
     * @returns 非负且未超过上限的元素数量。
     */
    public readListCount(type: PlyTypeDef): number {
        const count = this.readScalar(type);
        if (count < 0) throw new Error(`list count 为负数：${count}。`);
        if (count > MAX_LIST_COUNT) throw new Error(`list count ${count} 超出上限 ${MAX_LIST_COUNT}。`);
        return count;
    }

    /**
     * 校验剩余字符是否足以容纳指定数量的 list 元素。
     * @param count 元素数量。
     * @param _itemType list 的元素类型（仅用于满足读取器接口）。
     */
    public ensureListCapacity(count: number, _itemType: PlyTypeDef): void {
        const remainingChars = this.text.length - this.pos;
        if (count > remainingChars) {
            throw new Error(`list 声明 ${count} 个元素，但剩余 ASCII 数据只有 ${remainingChars} 个字符。`);
        }
    }

    /**
     * 跳过指定数量的 list 元素。
     * @param count 元素数量。
     * @param itemType list 的元素类型。
     */
    public skipListItems(count: number, itemType: PlyTypeDef): void {
        this.ensureListCapacity(count, itemType);
        for (let i = 0; i < count; i++) this.nextToken();
    }

    /**
     * 断言数据区已全部读取，不存在多余 token。
     */
    public assertEnd(): void {
        this.skipWhitespace();
        if (this.pos < this.text.length) {
            const rest = this.text.slice(this.pos, this.pos + 40).split(/\s+/)[0];
            throw new Error(`PLY ASCII 数据末尾存在多余内容（字符偏移 ${this.pos}）："${rest}"。`);
        }
    }
}

/** 从二进制字节读取 PLY 标量与 list 的读取器。 */
class BinaryPlyReader implements PlyReader {
    /** 底层二进制读取器。 */
    private readonly reader: BinaryReader;

    /**
     * 创建二进制 PLY 读取器。
     * @param bytes 数据区字节。
     * @param littleEndian 是否按小端字节序读取。
     */
    constructor(bytes: Uint8Array, littleEndian: boolean) {
        this.reader = new BinaryReader(bytes, littleEndian);
    }

    /**
     * 按类型读取标量值，并校验浮点值是否为有限数。
     * @param type 目标标量类型。
     * @returns 读取到的数值。
     */
    public readScalar(type: PlyTypeDef): number {
        let value: number;
        switch (type.canonical) {
            case "int8": value = this.reader.readInt8(); break;
            case "uint8": value = this.reader.readUint8(); break;
            case "int16": value = this.reader.readInt16(); break;
            case "uint16": value = this.reader.readUint16(); break;
            case "int32": value = this.reader.readInt32(); break;
            case "uint32": value = this.reader.readUint32(); break;
            case "float32": value = this.reader.readFloat32(); break;
            case "float64": value = this.reader.readFloat64(); break;
            default: throw new Error(`PLY: 未实现的标量类型 "${type.canonical}"。`);
        }
        if (type.kind === "float" && !Number.isFinite(value)) {
            throw new Error(`PLY 二进制 ${type.canonical} 值为非有限数（偏移 ${this.reader.offset}）。`);
        }
        return value;
    }

    /**
     * 跳过一个标量值。
     * @param type 待跳过的标量类型。
     */
    public skipScalar(type: PlyTypeDef): void {
        this.reader.skip(type.size);
    }

    /**
     * 读取并校验 list 的元素数量。
     * @param type 计数使用的整数类型。
     * @returns 非负且未超过上限的元素数量。
     */
    public readListCount(type: PlyTypeDef): number {
        const count = this.readScalar(type);
        if (count < 0) throw new Error(`list count 为负数：${count}。`);
        if (count > MAX_LIST_COUNT) throw new Error(`list count ${count} 超出上限 ${MAX_LIST_COUNT}。`);
        return count;
    }

    /**
     * 校验剩余字节是否足以容纳指定数量的 list 元素。
     * @param count 元素数量。
     * @param itemType list 的元素类型。
     */
    public ensureListCapacity(count: number, itemType: PlyTypeDef): void {
        const needed = count * itemType.size;
        if (!Number.isSafeInteger(needed) || needed > this.reader.remaining) {
            throw new Error(`list 声明 ${count} 个 ${itemType.canonical} 元素，需要 ${needed} 字节，但剩余数据只有 ${this.reader.remaining} 字节。`);
        }
    }

    /**
     * 跳过指定数量的 list 元素。
     * @param count 元素数量。
     * @param itemType list 的元素类型。
     */
    public skipListItems(count: number, itemType: PlyTypeDef): void {
        this.ensureListCapacity(count, itemType);
        this.reader.skip(count * itemType.size);
    }

    /**
     * 断言数据区已全部读取，不存在多余字节。
     */
    public assertEnd(): void {
        if (this.reader.remaining > 0) {
            throw new Error(`PLY 二进制数据末尾存在 ${this.reader.remaining} 个多余字节（偏移 ${this.reader.offset}）。`);
        }
    }
}

/**
 * 在正式解析前校验数据区是否满足文件头声明的最小规模，以及输入类型是否与编码匹配。
 * @param header 已解析的文件头信息。
 * @param dataBytes 数据区字节。
 * @param stringInput 输入是否来自字符串。
 */
function preflightData(header: HeaderInfo, dataBytes: Uint8Array, stringInput: boolean): void {
    if (stringInput && header.encoding !== "ascii") {
        throw new Error(`PLY: 字符串输入仅支持 ASCII 格式，header 声明的是 "${header.encoding}"；二进制请传入 ArrayBuffer/ArrayBufferView。`);
    }
    if (header.encoding === "ascii") {
        let minTokens = 0n;
        for (const el of header.elements) {
            if (el.properties.length === 0) continue;
            minTokens += BigInt(el.count) * BigInt(el.properties.length);
        }
        let tokenCount = 0;
        let inToken = false;
        for (let i = 0; i < dataBytes.length; i++) {
            if (isWhitespaceCode(dataBytes[i])) {
                inToken = false;
            } else if (!inToken) {
                inToken = true;
                tokenCount++;
            }
        }
        if (minTokens > BigInt(tokenCount)) {
            throw new Error(`PLY ASCII 数据不足：至少需要 ${minTokens.toString()} 个值 token，实际只有 ${tokenCount} 个 token。`);
        }
        return;
    }
    let minBytes = 0n;
    for (const el of header.elements) {
        let perRecord = 0n;
        for (const prop of el.properties) {
            perRecord += BigInt(prop.list ? prop.countTypeDef!.size : prop.typeDef!.size);
        }
        minBytes += BigInt(el.count) * perRecord;
    }
    if (minBytes > BigInt(dataBytes.length)) {
        throw new Error(`PLY 二进制数据不足：按 header 布局至少需要 ${minBytes.toString()} 字节，实际只有 ${dataBytes.length} 字节。`);
    }
}

/**
 * 在 element 中按规范化名称查找属性定义。
 * @param el 目标 element。
 * @param normalizedName 小写的属性名。
 * @returns 找到的属性定义；不存在时返回 undefined。
 */
function findRawProperty(el: PlyElementDef, normalizedName: string): PlyPropertyDef | undefined {
    return el.properties.find(p => p.normalizedName === normalizedName);
}

/**
 * 按规范化名称查找标量属性；若同名属性是 list 则抛出错误。
 * @param el 目标 element。
 * @param normalizedName 小写的属性名。
 * @returns 找到的标量属性；不存在时返回 undefined。
 */
function lookupScalar(el: PlyElementDef, normalizedName: string): PlyPropertyDef | undefined {
    const prop = findRawProperty(el, normalizedName);
    if (!prop) return undefined;
    if (prop.list) {
        throw new Error(`PLY element "${el.name}" 的属性 "${prop.name}" 必须为标量，实际为 list。`);
    }
    return prop;
}

/**
 * 识别 nx/ny/nz 法线属性并登记内部语义角色。
 * @param el 目标 element。
 * @param prefix 语义角色前缀（顶点为 "v"，面为 "f"）。
 * @returns 三个法线属性；element 未声明法线时返回 undefined。
 */
function resolveNormalRoles(el: PlyElementDef, prefix: string): [PlyPropertyDef, PlyPropertyDef, PlyPropertyDef] | undefined {
    const names = ["nx", "ny", "nz"];
    const props = names.map(n => lookupScalar(el, n));
    const present = props.filter((p): p is PlyPropertyDef => p !== undefined).length;
    if (present === 0) return undefined;
    if (present !== 3) {
        throw new Error(`PLY element "${el.name}" 的法线属性不完整：nx/ny/nz 必须同时存在。`);
    }
    const [nx, ny, nz] = props as [PlyPropertyDef, PlyPropertyDef, PlyPropertyDef];
    nx.role = `${prefix}nx`;
    ny.role = `${prefix}ny`;
    nz.role = `${prefix}nz`;
    return [nx, ny, nz];
}

/**
 * 识别标准 RGB(A) 或 diffuse_* 颜色属性组，并登记内部语义角色。
 * @param el 目标 element。
 * @param prefix 语义角色前缀（顶点为 "v"，面为 "f"）。
 * @returns 匹配到的颜色属性组；element 未声明颜色时返回 undefined。
 */
function resolveColorSpec(el: PlyElementDef, prefix: string): ColorSpec | undefined {
    const trySet =
    /**
     * 尝试匹配一组颜色属性名称并登记语义角色。
     * @param rName 红色通道属性名。
     * @param gName 绿色通道属性名。
     * @param bName 蓝色通道属性名。
     * @param aName alpha 通道属性名。
     * @returns 匹配到的颜色属性组；该组颜色属性不存在时返回 undefined。
     */
    (rName: string, gName: string, bName: string, aName: string): ColorSpec | undefined => {
        const rawR = findRawProperty(el, rName);
        const rawG = findRawProperty(el, gName);
        const rawB = findRawProperty(el, bName);
        const rawA = findRawProperty(el, aName);
        const rgbPresent = (rawR ? 1 : 0) + (rawG ? 1 : 0) + (rawB ? 1 : 0);
        if (rgbPresent === 0) {
            if (rawA && rawA.list) {
                throw new Error(`PLY element "${el.name}" 的 alpha 属性必须为标量。`);
            }
            return undefined;
        }
        if (rgbPresent !== 3) {
            throw new Error(`PLY element "${el.name}" 的颜色属性不完整：${rName}/${gName}/${bName} 必须同时存在。`);
        }
        if (rawR!.list || rawG!.list || rawB!.list || (rawA && rawA.list)) {
            throw new Error(`PLY element "${el.name}" 的颜色属性必须为标量。`);
        }
        const spec: ColorSpec = { r: rawR!, g: rawG!, b: rawB! };
        if (rawA) spec.a = rawA;
        rawR!.role = `${prefix}cr`;
        rawG!.role = `${prefix}cg`;
        rawB!.role = `${prefix}cb`;
        if (rawA) rawA.role = `${prefix}ca`;
        return spec;
    };

    const standard = trySet("red", "green", "blue", "alpha");
    if (standard) return standard;
    return trySet("diffuse_red", "diffuse_green", "diffuse_blue", "diffuse_alpha");
}

/**
 * 按常见别名顺序查找 UV 属性对并登记内部语义角色。
 * @param el 目标 element。
 * @returns 找到的 UV 属性对；element 未声明 UV 时返回 undefined。
 */
function resolveUvRoles(el: PlyElementDef): [PlyPropertyDef, PlyPropertyDef] | undefined {
    for (const [uName, vName] of UV_ALIAS_PAIRS) {
        const rawU = findRawProperty(el, uName);
        const rawV = findRawProperty(el, vName);
        if (!rawU || !rawV) continue;
        if (rawU.list || rawV.list) {
            throw new Error(`PLY element "${el.name}" 的 UV 属性 "${rawU.name}"/"${rawV.name}" 必须为标量。`);
        }
        rawU.role = "u";
        rawV.role = "v";
        return [rawU, rawV];
    }
    return undefined;
}

/**
 * 将内部 element 定义转换为对外的元数据表项。
 * @param elements 内部 element 定义列表。
 * @returns 元数据表项列表。
 */
function makeMetadataElements(elements: PlyElementDef[]): PLYElementMetadata[] {
    return elements.map(el => ({
        name: el.name,
        count: el.count,
        properties: el.properties.map(p => p.list ? {
            name: p.name,
            type: "list",
            list: true,
            countType: p.countTypeName!,
            itemType: p.itemTypeName!
        } : {
            name: p.name,
            type: p.typeName!,
            list: false
        })
    }));
}

/**
 * 校验数值能否以有限的 float32 表示。
 * @param value 待校验的数值。
 * @param context 用于错误消息的上下文说明。
 * @returns 通过校验的原数值。
 */
function validateFloat32Value(value: number, context: string): number {
    if (!Number.isFinite(value) || !Number.isFinite(Math.fround(value))) {
        throw new Error(`${context}: 数值 ${String(value)} 超出 float32 有限范围。`);
    }
    return value;
}

/**
 * 将底层异常包装为带阶段前缀的新错误并抛出。
 * @param prefix 错误消息前缀，用于指出失败阶段。
 * @param error 底层捕获到的异常。
 * @returns 总是抛出，不会正常返回。
 */
function throwWithCause(prefix: string, error: unknown): never {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${prefix}: ${message}`);
}

interface VertexData {
    /** 顶点数量。 */
    count: number;
    /** 顶点坐标扁平数组（每顶点 XYZ 三个分量）。 */
    positions: Float32Array;
    /** 可选的顶点法线扁平数组（每顶点 XYZ 三个分量）。 */
    normals?: Float32Array;
    /** 可选的顶点 UV 扁平数组（每顶点 UV 两个分量）。 */
    uvs?: Float32Array;
    /** 可选的顶点颜色扁平数组（每顶点 3 或 4 个通道）。 */
    colors?: Float32Array;
    /** 每个顶点颜色占用的通道数（RGB 为 3，RGBA 为 4）。 */
    colorStride: number;
    /** 可选的顶点颜色属性组。 */
    colorSpec?: ColorSpec;
}

interface RawFace {
    /** 构成该面的顶点索引。 */
    indices: Uint32Array;
    /** 可选的逐面顶点纹理坐标（每顶点 UV 两个分量）。 */
    texcoords?: Float32Array;
    /** 该面是否带有文件声明的逐面法线。 */
    hasNormal: boolean;
    /** 逐面法线向量（XYZ）。 */
    normal?: [number, number, number];
    /** 逐面颜色通道值。 */
    color?: number[];
}

interface FaceData {
    /** 面数量。 */
    count: number;
    /** 解析出的原始面列表。 */
    faces: RawFace[];
    /** 面数据是否包含逐面法线。 */
    hasNormals: boolean;
    /** 面数据是否包含逐面颜色。 */
    hasColors: boolean;
    /** 面数据是否包含逐面纹理坐标。 */
    hasTexcoords: boolean;
    /** 可选的面颜色属性组。 */
    colorSpec?: ColorSpec;
}

interface EdgeData {
    /** 边数量。 */
    count: number;
    /** 边的顶点索引对列表。 */
    edges: Array<[number, number]>;
}

interface ColorTracker {
    /** 是否遇到过浮点类型的颜色通道。 */
    hasFloat: boolean;
    /** 是否遇到过整数类型的颜色通道。 */
    hasInteger: boolean;
    /** 浮点颜色值是否出现过大于 1 的值（用于判定采用 0..1 还是 0..255 归一化）。 */
    floatOverOne: boolean;
}

/**
 * 根据颜色属性组的声明类型创建颜色归一化跟踪器。
 * @param spec 可选的顶点或面颜色属性组。
 * @returns 新的颜色类型跟踪器。
 */
function createColorTracker(spec?: ColorSpec): ColorTracker {
    const tracker: ColorTracker = { hasFloat: false, hasInteger: false, floatOverOne: false };
    if (spec) {
        const props: PlyPropertyDef[] = [spec.r, spec.g, spec.b];
        if (spec.a) props.push(spec.a);
        for (const prop of props) {
            if (prop.typeDef!.kind === "float") tracker.hasFloat = true;
            else tracker.hasInteger = true;
        }
    }
    return tracker;
}

/**
 * 根据颜色通道类型与数值范围推导颜色编码描述。
 * @param tracker 颜色类型跟踪器（无颜色组时为 undefined）。
 * @param hasColors 实际是否包含颜色数据。
 * @returns 颜色编码描述字符串；无颜色时返回 null。
 */
function colorEncodingFor(tracker: ColorTracker | undefined, hasColors: boolean): string | null {
    if (!hasColors || !tracker) return null;
    if (!tracker.hasFloat) return "integer-0-255";
    if (!tracker.hasInteger) return tracker.floatOverOne ? "float-0-255" : "float-0-1";
    return tracker.floatOverOne ? "mixed-int-0-255-float-0-255" : "mixed-int-0-255-float-0-1";
}

/**
 * 读取并校验一个颜色通道值，同时更新颜色类型跟踪器。
 * @param reader 当前编码对应的数据读取器。
 * @param prop 该颜色通道的属性定义。
 * @param tracker 颜色类型跟踪器。
 * @param context 用于错误消息的属性说明。
 * @returns 读取到的原始通道值。
 */
function readColorChannel(
    reader: PlyReader,
    prop: PlyPropertyDef,
    tracker: ColorTracker,
    context: string
): number {
    const value = reader.readScalar(prop.typeDef!);
    if (prop.typeDef!.kind === "float") {
        tracker.hasFloat = true;
        if (value < 0 || value > 255) {
            throw new Error(`${context}: 浮点颜色值 ${value} 超出 0..255 范围。`);
        }
        if (value > 1) tracker.floatOverOne = true;
    } else {
        tracker.hasInteger = true;
        if (value < 0 || value > 255) {
            throw new Error(`${context}: 整数颜色值 ${value} 超出 0..255 范围。`);
        }
    }
    return value;
}

/**
 * PLY 加载器：支持 ASCII、binary_little_endian、binary_big_endian，
 * 保留多边形面并支持顶点/面法线、UV、颜色、逐面 texcoord 与边。
 */
export class PLYLoader {
    /**
     * 解析 PLY 文本或二进制数据。字符串仅支持 ASCII PLY；二进制请传 ArrayBuffer/ArrayBufferView。
     * @param content PLY 文本或二进制数据。
     * @param options 通用模型加载选项。
     * @returns 解析得到的模型。
     */
    public parse(content: string | ArrayBuffer | ArrayBufferView, options: ModelLoadOptions = {}): Model {
        const stringInput = typeof content === "string";
        let bytes: Uint8Array;
        if (stringInput) {
            bytes = encodeText(content as string);
        } else {
            try {
                bytes = toUint8Array(content);
            } catch (error) {
                throw new Error(`PLY: 不支持的输入类型（${error instanceof Error ? error.message : String(error)}）。`);
            }
        }
        const header = parseHeader(bytes);
        const dataBytes = bytes.subarray(header.dataOffset);
        preflightData(header, dataBytes, stringInput);

        let vertexElement: PlyElementDef | undefined;
        let faceElement: PlyElementDef | undefined;
        let edgeElement: PlyElementDef | undefined;
        for (const el of header.elements) {
            if (el.normalizedName === "vertex") vertexElement = el;
            else if (el.normalizedName === "face") faceElement = el;
            else if (el.normalizedName === "edge") edgeElement = el;
        }
        if (!vertexElement) throw new Error("PLY: 缺少 vertex element（需要 x/y/z 顶点位置属性）。");
        const px = lookupScalar(vertexElement, "x");
        const py = lookupScalar(vertexElement, "y");
        const pz = lookupScalar(vertexElement, "z");
        if (!px || !py || !pz) {
            throw new Error(`PLY element "${vertexElement.name}" 缺少必需的 x/y/z 标量属性。`);
        }
        px.role = "x";
        py.role = "y";
        pz.role = "z";
        resolveNormalRoles(vertexElement, "v");
        resolveUvRoles(vertexElement);
        const vertexColorSpec = resolveColorSpec(vertexElement, "v");
        if (vertexElement.count > 0xffffffff) throw new Error("PLY 顶点数量超出 Uint32 索引范围。");

        const vertexCount = vertexElement.count;
        let faceHasNormals = false;
        let faceHasTexcoords = false;
        let faceColorSpec: ColorSpec | undefined;
        if (faceElement && faceElement.count > 0) {
            const rawIndexProps = ["vertex_indices", "vertex_index"]
                .map(n => findRawProperty(faceElement!, n))
                .filter((p): p is PlyPropertyDef => p !== undefined);
            if (rawIndexProps.length === 0) {
                throw new Error(`PLY element "${faceElement.name}" 缺少 vertex_indices/vertex_index list 属性。`);
            }
            if (rawIndexProps.length > 1) {
                throw new Error(`PLY element "${faceElement.name}" 同时声明了 vertex_indices 与 vertex_index，语义不明确。`);
            }
            const indexProp = rawIndexProps[0];
            if (!indexProp.list) {
                throw new Error(`PLY element "${faceElement.name}" 的 "${indexProp.name}" 必须为 list 属性。`);
            }
            if (indexProp.itemTypeDef!.kind === "float") {
                throw new Error(`PLY element "${faceElement.name}" 的面顶点索引类型不能为浮点。`);
            }
            indexProp.role = "indices";
            const rawTexProps = ["texcoord", "texcoords"]
                .map(n => findRawProperty(faceElement!, n))
                .filter((p): p is PlyPropertyDef => p !== undefined);
            if (rawTexProps.length > 1) {
                throw new Error(`PLY element "${faceElement.name}" 同时声明了 texcoord 与 texcoords，语义不明确。`);
            }
            if (rawTexProps.length === 1) {
                const texProp = rawTexProps[0];
                if (!texProp.list) {
                    throw new Error(`PLY element "${faceElement.name}" 的 "${texProp.name}" 必须为 list 属性。`);
                }
                texProp.role = "texcoord";
                faceHasTexcoords = true;
            }
            faceHasNormals = resolveNormalRoles(faceElement, "f") !== undefined;
            faceColorSpec = resolveColorSpec(faceElement, "f");
        }

        let edgeVertex1: PlyPropertyDef | undefined;
        let edgeVertex2: PlyPropertyDef | undefined;
        if (edgeElement && edgeElement.count > 0) {
            edgeVertex1 = lookupScalar(edgeElement, "vertex1");
            edgeVertex2 = lookupScalar(edgeElement, "vertex2");
            if (!edgeVertex1 || !edgeVertex2) {
                throw new Error(`PLY element "${edgeElement.name}" 缺少 vertex1/vertex2 标量属性。`);
            }
            if (edgeVertex1.typeDef!.kind === "float" || edgeVertex2.typeDef!.kind === "float") {
                throw new Error(`PLY element "${edgeElement.name}" 的 vertex1/vertex2 必须为整数类型。`);
            }
            edgeVertex1.role = "v1";
            edgeVertex2.role = "v2";
        }

        // 顶点与面各自的颜色属性组独立判定归一化规则（组内 RGB 与 alpha 共用判定）。
        const vertexColorTracker = createColorTracker(vertexColorSpec);
        const faceColorTracker = createColorTracker(faceColorSpec);
        let vertexData: VertexData | undefined;
        let faceData: FaceData | undefined;
        let edgeData: EdgeData | undefined;
        const reader: PlyReader = header.encoding === "ascii"
            ? new AsciiPlyReader(decodeText(dataBytes))
            : new BinaryPlyReader(dataBytes, header.encoding === "binary_little_endian");

        for (const el of header.elements) {
            if (el === vertexElement) {
                const hasNormals = el.properties.some(p => p.role === "vnx");
                const hasUVs = el.properties.some(p => p.role === "u");
                const colorStride = vertexColorSpec ? (vertexColorSpec.a ? 4 : 3) : 0;
                const positions = new Float32Array(el.count * 3);
                const normals = hasNormals ? new Float32Array(el.count * 3) : undefined;
                const uvs = hasUVs ? new Float32Array(el.count * 2) : undefined;
                const colors = vertexColorSpec ? new Float32Array(el.count * colorStride) : undefined;
                for (let ri = 0; ri < el.count; ri++) {
                    try {
                        for (const prop of el.properties) {
                            if (prop.list) {
                                const count = reader.readListCount(prop.countTypeDef!);
                                reader.skipListItems(count, prop.itemTypeDef!);
                                continue;
                            }
                            const role = prop.role;
                            if (!role) {
                                reader.skipScalar(prop.typeDef!);
                                continue;
                            }
                            if (role === "vcr" || role === "vcg" || role === "vcb" || role === "vca") {
                                const channel = role === "vcr" ? 0 : role === "vcg" ? 1 : role === "vcb" ? 2 : 3;
                                colors![ri * colorStride + channel] = readColorChannel(reader, prop, vertexColorTracker, prop.name);
                                continue;
                            }
                            const value = reader.readScalar(prop.typeDef!);
                            switch (role) {
                                case "x":
                                    positions[ri * 3] = validateFloat32Value(value, `属性 "${prop.name}"`);
                                    break;
                                case "y":
                                    positions[ri * 3 + 1] = validateFloat32Value(value, `属性 "${prop.name}"`);
                                    break;
                                case "z":
                                    positions[ri * 3 + 2] = validateFloat32Value(value, `属性 "${prop.name}"`);
                                    break;
                                case "vnx":
                                    normals![ri * 3] = validateFloat32Value(value, `属性 "${prop.name}"`);
                                    break;
                                case "vny":
                                    normals![ri * 3 + 1] = validateFloat32Value(value, `属性 "${prop.name}"`);
                                    break;
                                case "vnz":
                                    normals![ri * 3 + 2] = validateFloat32Value(value, `属性 "${prop.name}"`);
                                    break;
                                case "u":
                                    uvs![ri * 2] = validateFloat32Value(value, `属性 "${prop.name}"`);
                                    break;
                                case "v":
                                    uvs![ri * 2 + 1] = validateFloat32Value(value, `属性 "${prop.name}"`);
                                    break;
                                default:
                                    throw new Error(`内部错误：未知顶点角色 ${role}`);
                            }
                        }
                    } catch (error) {
                        throwWithCause(`PLY 解析 ${el.name}[${ri}] 失败`, error);
                    }
                }
                vertexData = { count: el.count, positions, normals, uvs, colors, colorStride, colorSpec: vertexColorSpec };
            } else if (el === faceElement) {
                const faces = new Array<RawFace>(el.count);
                const hasColor = faceColorSpec !== undefined;
                const faceColorStride = faceColorSpec ? (faceColorSpec.a ? 4 : 3) : 0;
                for (let ri = 0; ri < el.count; ri++) {
                    try {
                        let indices: Uint32Array | null = null;
                        let texcoords: Float32Array | undefined;
                        let fnx = 0, fny = 0, fnz = 0;
                        const faceColor: number[] | undefined = hasColor ? new Array<number>(faceColorStride) : undefined;
                        for (const prop of el.properties) {
                            if (prop.list) {
                                const count = reader.readListCount(prop.countTypeDef!);
                                const role = prop.role;
                                if (role === "indices") {
                                    if (count < 3) throw new Error(`面只有 ${count} 个顶点（少于 3，退化面）。`);
                                    reader.ensureListCapacity(count, prop.itemTypeDef!);
                                    const arr = new Uint32Array(count);
                                    // 四面以上的多边形才需要哈希去重；绝大多数三角形面用 1/2 次显式比较即可，
                                    // 避免逐面创建 Set，同时保持首次重复索引的报错位置与文本。
                                    const seen = count > 3 ? new Set<number>() : undefined;
                                    for (let j = 0; j < count; j++) {
                                        const raw = reader.readScalar(prop.itemTypeDef!);
                                        const idx = raw;
                                        if (!Number.isInteger(idx) || idx < 0 || idx >= vertexCount) {
                                            throw new Error(`顶点索引越界或非法：${idx}（顶点数 ${vertexCount}）。`);
                                        }
                                        if (seen) {
                                            if (seen.has(idx)) throw new Error(`面包含重复顶点索引 ${idx}（退化面）。`);
                                            seen.add(idx);
                                        } else {
                                            for (let k = 0; k < j; k++) {
                                                if (arr[k] === idx) throw new Error(`面包含重复顶点索引 ${idx}（退化面）。`);
                                            }
                                        }
                                        arr[j] = idx;
                                    }
                                    indices = arr;
                                } else if (role === "texcoord") {
                                    reader.ensureListCapacity(count, prop.itemTypeDef!);
                                    const arr = new Float32Array(count);
                                    for (let j = 0; j < count; j++) {
                                        const value = reader.readScalar(prop.itemTypeDef!);
                                        arr[j] = validateFloat32Value(value, `属性 "${prop.name}"`);
                                    }
                                    texcoords = arr;
                                } else {
                                    reader.skipListItems(count, prop.itemTypeDef!);
                                }
                                continue;
                            }
                            const role = prop.role;
                            if (!role) {
                                reader.skipScalar(prop.typeDef!);
                                continue;
                            }
                            if (role === "fcr" || role === "fcg" || role === "fcb" || role === "fca") {
                                const channel = role === "fcr" ? 0 : role === "fcg" ? 1 : role === "fcb" ? 2 : 3;
                                faceColor![channel] = readColorChannel(reader, prop, faceColorTracker, prop.name);
                                continue;
                            }
                            const value = reader.readScalar(prop.typeDef!);
                            switch (role) {
                                case "fnx": fnx = validateFloat32Value(value, `属性 "${prop.name}"`); break;
                                case "fny": fny = validateFloat32Value(value, `属性 "${prop.name}"`); break;
                                case "fnz": fnz = validateFloat32Value(value, `属性 "${prop.name}"`); break;
                                default: throw new Error(`内部错误：未知面角色 ${role}`);
                            }
                        }
                        if (!indices) throw new Error("缺少 vertex_indices/vertex_index 数据。");
                        if (texcoords && texcoords.length !== indices.length * 2) {
                            throw new Error(`texcoord list 长度 ${texcoords.length} 与面顶点数 ${indices.length} 不匹配（应为 ${indices.length * 2}）。`);
                        }
                        const rawFace: RawFace = {
                            indices,
                            texcoords,
                            hasNormal: faceHasNormals
                        };
                        if (faceHasNormals) rawFace.normal = [fnx, fny, fnz];
                        if (faceColor) rawFace.color = faceColor;
                        faces[ri] = rawFace;
                    } catch (error) {
                        throwWithCause(`PLY 解析 ${el.name}[${ri}] 失败`, error);
                    }
                }
                faceData = {
                    count: el.count,
                    faces,
                    hasNormals: faceHasNormals,
                    hasColors: hasColor,
                    hasTexcoords: faceHasTexcoords,
                    colorSpec: faceColorSpec
                };
            } else if (el === edgeElement) {
                const edges = new Array<[number, number]>(el.count);
                for (let ri = 0; ri < el.count; ri++) {
                    try {
                        let v1 = -1;
                        let v2 = -1;
                        for (const prop of el.properties) {
                            if (prop.list) {
                                const count = reader.readListCount(prop.countTypeDef!);
                                reader.skipListItems(count, prop.itemTypeDef!);
                                continue;
                            }
                            const role = prop.role;
                            if (role === "v1") {
                                v1 = reader.readScalar(prop.typeDef!);
                            } else if (role === "v2") {
                                v2 = reader.readScalar(prop.typeDef!);
                            } else {
                                reader.skipScalar(prop.typeDef!);
                            }
                        }
                        if (!Number.isInteger(v1) || !Number.isInteger(v2) || v1 < 0 || v2 < 0 || v1 >= vertexCount || v2 >= vertexCount) {
                            throw new Error(`边的顶点索引越界或非法：vertex1=${v1}, vertex2=${v2}（顶点数 ${vertexCount}）。`);
                        }
                        if (v1 === v2) throw new Error(`退化边：vertex1 与 vertex2 相同（${v1}）。`);
                        edges[ri] = [v1, v2];
                    } catch (error) {
                        throwWithCause(`PLY 解析 ${el.name}[${ri}] 失败`, error);
                    }
                }
                edgeData = { count: el.count, edges };
            } else {
                for (let ri = 0; ri < el.count; ri++) {
                    try {
                        for (const prop of el.properties) {
                            if (prop.list) {
                                const count = reader.readListCount(prop.countTypeDef!);
                                reader.skipListItems(count, prop.itemTypeDef!);
                            } else {
                                reader.skipScalar(prop.typeDef!);
                            }
                        }
                    } catch (error) {
                        throwWithCause(`PLY 跳过 element ${el.name}[${ri}] 失败`, error);
                    }
                }
            }
        }
        reader.assertEnd();

        const vdata = vertexData!;
        const fdata = faceData;
        const edata = edgeData;
        if (fdata) {
            for (let fi = 0; fi < fdata.faces.length; fi++) {
                const face = fdata.faces[fi];
                const idx = face.indices;
                const p0 = idx[0] * 3;
                let nx = 0, ny = 0, nz = 0;
                for (let k = 1; k + 1 < idx.length; k++) {
                    const i1 = idx[k] * 3;
                    const i2 = idx[k + 1] * 3;
                    const e1x = vdata.positions[i1] - vdata.positions[p0];
                    const e1y = vdata.positions[i1 + 1] - vdata.positions[p0 + 1];
                    const e1z = vdata.positions[i1 + 2] - vdata.positions[p0 + 2];
                    const e2x = vdata.positions[i2] - vdata.positions[p0];
                    const e2y = vdata.positions[i2 + 1] - vdata.positions[p0 + 1];
                    const e2z = vdata.positions[i2 + 2] - vdata.positions[p0 + 2];
                    nx += e1y * e2z - e1z * e2y;
                    ny += e1z * e2x - e1x * e2z;
                    nz += e1x * e2y - e1y * e2x;
                }
                if (nx === 0 && ny === 0 && nz === 0) {
                    throw new Error(`PLY face[${fi}] 为退化零面积多边形。`);
                }
            }
        }

        const vertexFloatColorScale = vertexColorTracker.floatOverOne ? 1 / 255 : 1;
        const faceFloatColorScale = faceColorTracker.floatOverOne ? 1 / 255 : 1;
        const normalizeColor =
        /**
         * 将原始颜色通道值归一化到 0..1。
         * @param raw 原始通道值。
         * @param prop 该通道对应的属性定义。
         * @param floatScale 浮点颜色值的缩放系数。
         * @returns 归一化后的颜色分量。
         */
        (raw: number, prop: PlyPropertyDef, floatScale: number): number =>
            prop.typeDef!.kind === "float" ? raw * floatScale : raw / 255;

        const faceCount = fdata?.count ?? 0;
        const edgeCount = edata?.count ?? 0;
        const isPointCloud = faceCount === 0 && edgeCount === 0 && vdata.count > 0;
        let meshType = GeometryType.Mesh;
        let geometryType: "mesh" | "pointCloud" | "line" = "mesh";
        if (isPointCloud) {
            meshType = GeometryType.Point;
            geometryType = "pointCloud";
        } else if (faceCount === 0 && edgeCount > 0) {
            meshType = GeometryType.Line;
            geometryType = "line";
        }
        const meshName = options.name ?? "PLY";

        // 直接构造最终 Mesh：按 MeshBuilder 的插入顺序（顶点、法线、UV、颜色、面、边）
        // 预先确定各属性总量并写入 TypedArray，避免通用构建器的 number[] 中转与面选项对象。
        // MeshBuilder 此前未启用任何去重，因此各索引一一对应递增，输出字段与原先逐项一致。
        const vertices = new Float32Array(vdata.count * 4);
        for (let i = 0, src = 0, dst = 0; i < vdata.count; i++, src += 3, dst += 4) {
            vertices[dst] = vdata.positions[src];
            vertices[dst + 1] = vdata.positions[src + 1];
            vertices[dst + 2] = vdata.positions[src + 2];
            vertices[dst + 3] = 1;
        }

        let normalTotal = vdata.normals ? vdata.count : 0;
        let uvTotal = vdata.uvs ? vdata.count : 0;
        let colorTotal = vdata.colors && vdata.colorSpec ? vdata.count : 0;
        if (fdata) {
            for (let fi = 0; fi < fdata.faces.length; fi++) {
                const face = fdata.faces[fi];
                const n = face.indices.length;
                if (face.hasNormal && face.normal) normalTotal++;
                if (face.texcoords) uvTotal += n;
                if (face.color && fdata.colorSpec) colorTotal++;
            }
        }

        // 仅顶点法线/UV 且没有逐面追加时，vdata 数组不再被任何其他输出引用，
        // 可直接移交所有权，避免一次无意义的复制与额外分配。
        const reuseVertexNormals = vdata.normals !== undefined && normalTotal === vdata.count;
        const normalData = normalTotal > 0
            ? (reuseVertexNormals ? vdata.normals! : new Float32Array(normalTotal * 3))
            : undefined;
        if (normalData && !reuseVertexNormals && vdata.normals) normalData.set(vdata.normals);
        let normalCursor = vdata.normals ? vdata.count : 0;

        const reuseVertexUvs = vdata.uvs !== undefined && uvTotal === vdata.count;
        const uvData = uvTotal > 0
            ? (reuseVertexUvs ? vdata.uvs! : new Float32Array(uvTotal * 2))
            : undefined;
        if (uvData && !reuseVertexUvs && vdata.uvs) uvData.set(vdata.uvs);
        let uvCursor = vdata.uvs ? vdata.count : 0;

        const colorData = colorTotal > 0 ? new Float32Array(colorTotal * 3) : undefined;
        let colorCursor = 0;
        const hasAlpha = colorTotal > 0 && (
            (vdata.count > 0 && vdata.colorSpec?.a !== undefined) ||
            (fdata !== undefined && fdata.faces.length > 0 && fdata.colorSpec?.a !== undefined)
        );
        const colorAlphaData = hasAlpha ? new Float32Array(colorTotal) : undefined;
        if (colorAlphaData) colorAlphaData.fill(1);
        const appendColor =
            /**
             * 追加一个归一化颜色并返回其顺序索引。
             * @param r 红色分量。
             * @param g 绿色分量。
             * @param b 蓝色分量。
             * @param a 可选透明度。
             * @returns 颜色索引。
             */
            (r: number, g: number, b: number, a?: number): number => {
                const index = colorCursor++;
                const o = index * 3;
                colorData![o] = r;
                colorData![o + 1] = g;
                colorData![o + 2] = b;
                if (a !== undefined && colorAlphaData) colorAlphaData[index] = a;
                return index;
            };
        if (vdata.colors && vdata.colorSpec) {
            const spec = vdata.colorSpec;
            for (let i = 0; i < vdata.count; i++) {
                const o = i * vdata.colorStride;
                const r = normalizeColor(vdata.colors[o], spec.r, vertexFloatColorScale);
                const g = normalizeColor(vdata.colors[o + 1], spec.g, vertexFloatColorScale);
                const b = normalizeColor(vdata.colors[o + 2], spec.b, vertexFloatColorScale);
                appendColor(
                    r, g, b,
                    spec.a ? normalizeColor(vdata.colors[o + 3], spec.a, vertexFloatColorScale) : undefined
                );
            }
        }

        const faces: Face[] = [];
        if (fdata) {
            faces.length = fdata.faces.length;
            for (let fi = 0; fi < fdata.faces.length; fi++) {
                const face = fdata.faces[fi];
                const indices = face.indices;
                const n = indices.length;
                // RawFace 不对外暴露；indices 直接移交为输出 face.vertexIndices，
                // 不再额外复制一份 Uint32Array（其余属性数组仍各自独立复制）。
                const vertexIndices = indices;
                let normalIndices: Uint32Array;
                if (face.hasNormal && face.normal) {
                    const ni = normalCursor++;
                    const o = ni * 3;
                    normalData![o] = face.normal[0];
                    normalData![o + 1] = face.normal[1];
                    normalData![o + 2] = face.normal[2];
                    normalIndices = filledUint32(ni, n);
                } else if (vdata.normals) {
                    normalIndices = copyIndicesToUint32(indices);
                } else {
                    normalIndices = EMPTY_INDEX_ARRAY;
                }
                let textureIndices: Uint32Array;
                if (face.texcoords) {
                    const start = uvCursor;
                    for (let k = 0; k < n; k++) {
                        const o = uvCursor * 2;
                        uvData![o] = face.texcoords[k * 2];
                        uvData![o + 1] = face.texcoords[k * 2 + 1];
                        uvCursor++;
                    }
                    textureIndices = new Uint32Array(n);
                    for (let k = 0; k < n; k++) textureIndices[k] = start + k;
                } else if (vdata.uvs) {
                    textureIndices = copyIndicesToUint32(indices);
                } else {
                    textureIndices = EMPTY_INDEX_ARRAY;
                }
                let colorIndices: Uint32Array | undefined;
                if (face.color && fdata.colorSpec) {
                    const spec = fdata.colorSpec;
                    const r = normalizeColor(face.color[0], spec.r, faceFloatColorScale);
                    const g = normalizeColor(face.color[1], spec.g, faceFloatColorScale);
                    const b = normalizeColor(face.color[2], spec.b, faceFloatColorScale);
                    const ci = appendColor(
                        r, g, b,
                        spec.a ? normalizeColor(face.color[3], spec.a, faceFloatColorScale) : undefined
                    );
                    colorIndices = filledUint32(ci, n);
                } else if (vdata.colors) {
                    colorIndices = copyIndicesToUint32(indices);
                }
                const outFace: any = {
                    vertexIndices,
                    textureIndices,
                    normalIndices
                };
                if (colorIndices) outFace.colorIndices = colorIndices;
                outFace.tangentIndices = EMPTY_INDEX_ARRAY;
                faces[fi] = outFace as Face;
            }
        }

        const mesh: Mesh = {
            type: meshType,
            name: meshName,
            vertices,
            faces,
            points: [],
            lines: edata ? edata.edges.map(([v1, v2]) => [v1, v2]) : [],
            curves: [],
            curves2D: [],
            surfaces: [],
            connectivities: [],
            specialCurves: [],
            specialPoints: []
        };
        if (uvData) mesh.textureCoordinates = uvData;
        if (normalData) mesh.normals = normalData;
        if (colorData) {
            mesh.colors = colorData;
            if (colorAlphaData) mesh.colorAlphas = colorAlphaData;
        }
        if (isPointCloud) {
            const points = new Array<number[]>(vdata.count);
            for (let i = 0; i < vdata.count; i++) points[i] = [i];
            mesh.points = points;
        }

        const hasVertexNormals = vdata.normals !== undefined;
        const hasVertexUVs = vdata.uvs !== undefined;
        const hasVertexColors = vdata.colors !== undefined;
        const hasVertexAlpha = vdata.colorSpec?.a !== undefined;
        const hasFaceNormals = fdata?.hasNormals ?? false;
        const hasFaceColors = fdata?.hasColors ?? false;
        const hasFaceTexcoords = fdata?.hasTexcoords ?? false;
        const vertexColorEncoding = colorEncodingFor(vertexColorTracker, hasVertexColors);
        const faceColorEncoding = colorEncodingFor(faceColorTracker, hasFaceColors);
        let colorEncoding: string | null;
        if (vertexColorEncoding !== null && faceColorEncoding !== null) {
            colorEncoding = vertexColorEncoding === faceColorEncoding
                ? vertexColorEncoding
                : `mixed(vertex=${vertexColorEncoding},face=${faceColorEncoding})`;
        } else {
            colorEncoding = vertexColorEncoding ?? faceColorEncoding;
        }
        const metadata: PLYMetadata = {
            format: "ply",
            version: header.version,
            encoding: header.encoding,
            comments: header.comments,
            objInfo: header.objInfo,
            elements: makeMetadataElements(header.elements),
            vertexCount: vdata.count,
            faceCount,
            edgeCount,
            geometryType,
            hasVertexNormals,
            hasVertexUVs,
            hasVertexColors,
            hasVertexAlpha,
            hasFaceNormals,
            hasFaceColors,
            hasFaceTexcoords,
            vertexColorEncoding,
            faceColorEncoding,
            colorEncoding,
            warnings: []
        };
        const model: Model = {
            name: options.name ?? "PLY",
            format: "ply",
            meshes: [mesh],
            materials: {},
            materialLibraries: [],
            metadata
        };
        return model;
    }

    /**
     * 通过通用资源解析器加载主 PLY 文件（支持 options.fetch/resourceLoader/resources/baseUrl/signal/name）。
     * @param url PLY 文件地址。
     * @param options 通用模型加载选项。
     * @returns 解析得到的模型。
     */
    public async load(url: string, options: ModelLoadOptions = {}): Promise<Model> {
        const data = await requireResource(url, options, options.baseUrl, true);
        const model = this.parse(data, options);
        if (!options.name) {
            const fileName = /^data:/i.test(url) ? "" : basenameFromPath(url);
            model.name = fileName || model.name || "PLY";
        }
        return model;
    }
}

export default PLYLoader;
