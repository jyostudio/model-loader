/**
 * IGES 5.3 / 6.0 Fixed ASCII（80 列卡片）底层解析器。
 *
 * 负责：
 * - S/G/D/P/T 分节与行号、Terminate 计数校验；
 * - Directory Entry 两行 80 列（每行 9 个 8 列字段 + 第 73-80 列节标记与序号）切片；
 * - Parameter Data 仅取每行 1-64 列，按 65-72 列（列 66-72）的 DE 指针归组；
 * - Hollerith 字符串、逗号/分号分隔参数（支持自定义分隔符）、空字段、整数、实数与 E/D 指数；
 * - 尾部可选关联/属性指针组（NA/DE.../NP/DE...）。
 *
 * 规范依据：IGES 5.3 §2.2（Global/DE/PD/Terminate）与 §2.2.4.4；见 README.md。
 */
import { decodeLatin1, decodeText, toUint8Array } from "../../utils/binary.js";
import { decodeBinaryIges, decodeCompressedAsciiText, isBinaryIgesBytes, isCompressedAsciiText, type BinaryIgesDecodeOptions } from "./iges-codec.js";

/** 解析安全上限（防止恶意/损坏文件导致 OOM）。 */
export const IGES_LIMITS = {
    /** 最大 80 列物理卡片数。 */
    maxCards: 1_000_000,
    /** 最大 Directory Entry 数。 */
    maxEntities: 200_000,
    /** 单个实体拼接后的 Parameter Data 最大字符数（1-64 列）。 */
    maxParamCharsPerEntity: 2_000_000,
    /** 单个 Hollerith 字符串最大字符数。 */
    maxHollerithLength: 1_000_000,
    /** 单个实体尾部关联/属性指针组最大指针数。 */
    maxTrailingPointers: 100_000,
    /** metadata.warnings / limitations 保留条数上限（计数不截断）。 */
    maxWarnings: 64,
    /** metadata.unsupportedEntityTypes 保留条数上限。 */
    maxUnsupportedTypes: 128,
    /** metadata.entities（DE 摘要样本）保留条数上限。 */
    maxDirectorySample: 32
} as const;

/** 解析后的单个 Parameter Data 词法单元。 */
export interface IGESToken {
    /** 词法单元类别：整数、实数、Hollerith 字符串或空字段。 */
    kind: "int" | "real" | "string" | "empty";
    /** 去除外围空白后的原始词法文本；空字段为空字符串。 */
    raw: string;
    /** int/real 的数值。 */
    value?: number;
    /** string 的 Hollerith 负载内容。 */
    text?: string;
}

/** Global 节（26 字段；4.0 只有 24 字段，5.0 为 25 字段，缺失字段使用默认值）。 */
export interface IGESGlobalSection {
    /** Global 字段 1：参数分隔符（默认逗号）。 */
    parameterDelimiter: string;
    /** Global 字段 2：记录结束符（默认分号）。 */
    recordDelimiter: string;
    /** Global 字段 3：生成该文件的系统或产品标识。 */
    senderProduct: string;
    /** Global 字段 4：原始 IGES 文件名。 */
    fileName: string;
    /** Global 字段 5：原生 CAD 系统标识。 */
    nativeSystem: string;
    /** Global 字段 6：前处理器版本。 */
    preprocessorVersion: string;
    /** Global 字段 7：整数最大位数。 */
    integerBits: number;
    /** Global 字段 8：单精度实数最大指数（十进制表示）。 */
    singlePrecisionMagnitude: number;
    /** Global 字段 9：单精度实数有效位数。 */
    singlePrecisionSignificance: number;
    /** Global 字段 10：双精度实数最大指数。 */
    doublePrecisionMagnitude: number;
    /** Global 字段 11：双精度实数有效位数。 */
    doublePrecisionSignificance: number;
    /** Global 字段 12：接收方产品标识；为空时回退到发送方产品。 */
    receiverProduct: string;
    /** Global 字段 13：模型空间比例（仅记录，不缩放坐标）。 */
    modelSpaceScale: number;
    /** Global 字段 14：单位标志（1=英寸，2=毫米，3=自定义……）。 */
    unitFlag: number;
    /** Global 字段 15：单位名称文本。 */
    unitName: string;
    /** Global 字段 16：最大线权刻度数。 */
    maxLineWeightGradations: number;
    /** Global 字段 17：最大线权宽度。 */
    maxLineWeightWidth: number;
    /** Global 字段 18：文件生成日期时间字符串。 */
    generationDate: string;
    /** Global 字段 19：建模器最小分辨率。 */
    minimumResolution: number;
    /** Global 字段 20：模型坐标的近似最大绝对值。 */
    approximateMaximumCoordinate: number;
    /** Global 字段 21：作者。 */
    author: string;
    /** Global 字段 22：所属组织。 */
    organization: string;
    /** Global 字段 23：经规范截断后实际采用的版本标志（1..11）。 */
    versionFlag: number;
    /** Global 字段 24：制图标准标志。 */
    draftingStandard: number;
    /** Global 字段 25：模型生成或修改日期。 */
    modelDate: string;
    /** Global 字段 26：应用协议标识。 */
    applicationProtocol: string;
    /** 原始字段（Hollerith 已解码为文本，数字为去空白后的原文）。 */
    rawFields: string[];
    /** 实际解析到的 Global 字段总数（不含字段 1、2 的分隔符头）。 */
    fieldCount: number;
}

/** Directory Entry 字段（IGES 5.3 两行卡片，每行前 72 列为 9 个 8 列字段）。 */
export interface IGESDirectoryEntry {
    /** 奇数 DE 序号（= 第二行序号 - 1 = 实体指针）。 */
    seq: number;
    /** IGES 实体类型号（如 104、144、186）。 */
    type: number;
    /** 实体 Form 编号，用于区分同一类型内的子格式。 */
    form: number;
    /** 第 1 行字段 2：参数数据起始 P 行序号（列 9-16）。 */
    paramPointer: number;
    /** 第 2 行字段 14：参数行数（列 25-32）。 */
    paramLineCount: number;
    /** 第 1 行字段 7：变换矩阵 DE 指针（列 49-56）。 */
    transformPointer: number;
    /** 第 1 行字段 3：Structure（列 17-24）。 */
    structure: number;
    /** 第 1 行字段 4：线型模式（Line Font Pattern，列 25-32）。 */
    lineFont: number;
    /** 第 1 行字段 5：Level（列 33-40）。 */
    level: number;
    /** 第 1 行字段 6：View（列 41-48）。 */
    view: number;
    /** 第 1 行字段 8：标签显示关联性（Label Display Associativity，列 57-64）。 */
    labelDisplay: number;
    /** 第 2 行字段 12：线权（列 9-16）。 */
    lineWeight: number;
    /** 第 2 行字段 13：颜色号；正值 0-8 为标准色，负值为指向 314 的指针（列 17-24）。 */
    color: number;
    /** 第 2 行字段 18：实体标签（列 57-64，右对齐）。 */
    label: string;
    /** 第 2 行字段 19：实体下标（列 65-72）。 */
    subscript: number;
    /** 第 1 行字段 9：8 位状态号 = 4 组两位数字（列 65-72）。 */
    status: {
        /** 补足八位的原始状态号字符串。 */
        raw: string;
        /** 状态号第 1-2 位：空白状态（独立显示/空白状态标志）。 */
        blank: number;
        /** 状态号第 3-4 位：从属实体状态。 */
        subordinate: number;
        /** 状态号第 5-6 位：实体使用标志。 */
        entityUse: number;
        /** 状态号第 7-8 位：层次关系标志。 */
        hierarchy: number;
    };
}

/** 一个实体：Directory Entry + 解析后的 Parameter Data。 */
export interface IGESEntity {
    /** 该实体的 Directory Entry（含序号、Form 与各类指针）。 */
    de: IGESDirectoryEntry;
    /** 实体类型号，与 `de.type` 一致。 */
    type: number;
    /** 实体 Form 编号，与 `de.form` 一致。 */
    form: number;
    /** 实体类型号之后的参数列表（params[0] = 参数 1）。 */
    params: IGESToken[];
    /** 主参数数量（由实体处理器在解析尾部指针组时回填）。 */
    nv?: number;
    /** 尾部关联指针（NA, DE...）。 */
    assocPointers: number[];
    /** 尾部属性指针（NP, DE...）。 */
    propertyPointers: number[];
}

/** 解析结果 + 共享告警日志。 */
export interface IGESParsedFile {
    /** 解析后的 Global 节。 */
    global: IGESGlobalSection;
    /** 按奇数 DE 序号索引的成功解析实体表。 */
    entities: Map<number, IGESEntity>;
    /** 全部 Directory Entry（含 Null 实体与未支持类型），键为奇数 DE 序号。 */
    directoryEntries: Map<number, IGESDirectoryEntry>;
    /** 实体顺序（按 DE 出现顺序）。 */
    order: number[];
    /** Start 节自由文本（已去除每张卡片末尾空白）。 */
    startText: string;
    /** 各节实际卡片数量统计。 */
    counts: {
        /** Start 节卡片数。 */
        start: number;
        /** Global 节卡片数。 */
        global: number;
        /** Directory Entry 节卡片数（每个实体占两行）。 */
        directory: number;
        /** Directory Entry 实体条数（卡片数的一半）。 */
        directoryEntries: number;
        /** Parameter Data 节卡片数。 */
        parameter: number;
    };
    /** 保留的解析告警，数量受 `IGES_LIMITS.maxWarnings` 限制。 */
    warnings: string[];
    /** 解析告警总条数（不受保留条数截断）。 */
    warningCount: number;
    /** 保留的几何或表达限制信息。 */
    limitations: string[];
    /** 限制信息总条数（不受保留条数截断）。 */
    limitationCount: number;
    /**
     * 登记一条解析告警：递增告警总数，并在保留上限内追加告警文本。
     * @param message 要记录的告警内容
     */
    addWarning(message: string): void;
    /**
     * 登记一条解析限制：递增限制总数，并在保留上限内追加限制说明。
     * @param message 要记录的几何或表达限制说明
     */
    addLimitation(message: string): void;
}

/** 版本标志 → 版本名称（Global 字段 23；IGES 5.3 表）。 */
export const IGES_VERSION_NAMES: { [flag: number]: string } = {
    1: "1.0",
    2: "ANSI Y14.26M-1981",
    3: "2.0",
    4: "3.0",
    5: "ASME/ANSI Y14.26M-1987",
    6: "4.0",
    7: "ASME Y14.26M-1989",
    8: "5.0",
    9: "5.1",
    10: "5.2",
    11: "5.3"
};

/** 长度单位标志（Global 字段 14）→ 规范名称与 mm 换算因子（仅 metadata 记录，不缩放坐标）。 */
export const IGES_UNITS: { [flag: number]: { 
    /** 规范单位名称（如 `inch`、`millimeter`、`custom`）。 */
    name: string; 
    /** 写入 metadata 的单位简写标签。 */
    label: string; 
    /** 单位换算到毫米的倍率；自定义单位无法识别时为 `NaN`。 */
    scaleToMm: number } } = {
    1: { name: "inch", label: "IN", scaleToMm: 25.4 },
    2: { name: "millimeter", label: "MM", scaleToMm: 1 },
    3: { name: "custom", label: "", scaleToMm: Number.NaN },
    4: { name: "foot", label: "FT", scaleToMm: 304.8 },
    5: { name: "mile", label: "MI", scaleToMm: 1609344 },
    6: { name: "meter", label: "M", scaleToMm: 1000 },
    7: { name: "kilometer", label: "KM", scaleToMm: 1e6 },
    8: { name: "mil", label: "MIL", scaleToMm: 0.0254 },
    9: { name: "micrometer", label: "UM", scaleToMm: 0.001 },
    10: { name: "centimeter", label: "CM", scaleToMm: 10 },
    11: { name: "microinch", label: "UIN", scaleToMm: 0.0000254 }
};

/**
 * 根据单位名称（Global 字段 15，用于单位标志为 3 的自定义单位）推断毫米换算倍率；无法识别时返回 `NaN`。
 * @param unitName Global 字段 15 声明的自定义单位名称
 */
export function resolveCustomUnitScale(unitName: string): number {
    const key = unitName.trim().toUpperCase().replace(/\s+/g, " ");
    switch (key) {
        case "IN":
        case "INCH":
        case "INCHES":
            return 25.4;
        case "MM":
        case "MILLIMETER":
        case "MILLIMETRE":
        case "MILLIMETERS":
        case "MILLIMETRES":
            return 1;
        case "CM":
        case "CENTIMETER":
        case "CENTIMETRE":
            return 10;
        case "M":
        case "METER":
        case "METRE":
        case "METERS":
        case "METRES":
            return 1000;
        case "KM":
        case "KILOMETER":
        case "KILOMETRE":
            return 1e6;
        case "FT":
        case "FOOT":
        case "FEET":
            return 304.8;
        case "MI":
        case "MILE":
        case "MILES":
            return 1609344;
        case "MIL":
        case "MILS":
            return 0.0254;
        case "UM":
        case "MICRON":
        case "MICRONS":
        case "MICROMETER":
        case "MICROMETRE":
            return 0.001;
        case "UIN":
        case "MICROINCH":
        case "MICROINCHES":
            return 0.0000254;
        default:
            return Number.NaN;
    }
}

const REAL_PATTERN = /^[+-]?(?:(?:\d+\.?\d*)|(?:\.\d+))(?:[EeDd][+-]?\d+)?$/;
const INTEGER_PATTERN = /^[+-]?\d+$/;

/**
 * 判断 ASCII 字符码是否表示十进制数字（`0` 到 `9`）。
 * @param code 待判断的 UTF-16 字符码
 */
function isDigit(code: number): boolean {
    return code >= 48 && code <= 57;
}

/** 创建一个表示空字段的 IGES 参数词法单元。 */
function emptyToken(): IGESToken {
    return { kind: "empty", raw: "" };
}

/**
 * 将十进制原子字符串分类为整数、实数或空字段；整数超出安全范围、实数非有限或格式非法时抛出带上下文的错误。
 * @param raw 去除外围空白后的原子文本
 * @param context 包含实体与字段定位信息的错误上下文
 */
function classifyAtom(raw: string, context: string): IGESToken {
    if (raw.length === 0) return emptyToken();
    if (INTEGER_PATTERN.test(raw)) {
        const value = Number(raw);
        if (!Number.isSafeInteger(value)) {
            throw new Error(`${context}: 整数参数超出安全范围 "${raw.slice(0, 40)}"。`);
        }
        return { kind: "int", raw, value };
    }
    if (REAL_PATTERN.test(raw)) {
        const value = Number(raw.replace(/[dD]/, "E"));
        if (!Number.isFinite(value)) {
            throw new Error(`${context}: 实数参数不是有限数值 "${raw.slice(0, 40)}"。`);
        }
        return { kind: "real", raw, value };
    }
    throw new Error(`${context}: 非法数值参数 "${raw.slice(0, 48)}"。`);
}

/**
 * 读取 Hollerith 字符串头（十进制长度加 `H`/`h`）并返回负载、下一位置与原始起点；若当前位置并非 Hollerith 头则返回 `null`。
 * @param stream 等待解析的参数流
 * @param pos 候选 Hollerith 头的起始位置
 * @param context 用于错误定位的实体或字段上下文
 */
function readHollerith(stream: string, pos: number, context: string): { 
    /** 解码后的 Hollerith 字符串负载。 */
    text: string; 
    /** 字符串负载结束后的下一读取位置。 */
    next: number; 
    /** Hollerith 头在输入流中的起始位置。 */
    rawStart: number } | null {
    let p = pos;
    const len = stream.length;
    while (p < len && isDigit(stream.charCodeAt(p))) p++;
    if (p === pos || p >= len) return null;
    const marker = stream[p];
    if (marker !== "H" && marker !== "h") return null;
    const countText = stream.slice(pos, p);
    const count = Number(countText);
    if (!Number.isSafeInteger(count) || count < 0 || count > IGES_LIMITS.maxHollerithLength) {
        throw new Error(`${context}: Hollerith 字符串长度非法或超过上限（${countText.slice(0, 24)}H）。`);
    }
    const start = p + 1;
    const end = start + count;
    if (end > len) {
        throw new Error(`${context}: Hollerith 字符串截断（声明 ${count} 个字符，仅剩 ${len - start} 个字符）。`);
    }
    return { text: stream.slice(start, end), next: end, rawStart: pos };
}

/**
 * 解析 Global 节自由格式流，识别字段 1、2 声明的参数/记录分隔符，读取字段 3..26 及版本回退值，并返回结构体与告警。
 * @param lines72 Global 节每张卡片的前 72 列文本
 */
function parseGlobalSection(lines72: string[]): { 
    /** 填充默认值后的 Global 节结构。 */
    global: IGESGlobalSection; 
    /** 解析 Global 节期间收集的告警。 */
    warnings: string[] } {
    const warnings: string[] = [];
    const stream = lines72.join("");
    let pos = 0;
    const len = stream.length;
    const skipSpaces = 
        /** 跳过 Global 节流中当前位置的连续 ASCII 空格。 */
        (): void => {
        while (pos < len && stream.charCodeAt(pos) === 32) pos++;
    };
    const context = "IGES Global 节";

    let paramDelim = ",";
    let recordDelim = ";";

    skipSpaces();
    if (pos >= len) throw new Error(`${context}: 内容为空。`);

    // 字段 1：参数分隔符；字段 2：记录分隔符（两者均可省略，默认 "," 与 ";"）
    let delimitersDone = false;
    if (stream[pos] === ";") {
        // 字段 1 与字段 2 均为空（默认分隔符），当前 ";" 即记录结束符
        pos++;
        delimitersDone = true;
    } else {
        if (stream[pos] === ",") {
            // 字段 1 为空 → 默认参数分隔符 ","，当前逗号作为字段 1 后的分隔符消费
            paramDelim = ",";
            pos++;
        } else {
            const first = readHollerith(stream, pos, `${context}（字段 1）`);
            if (!first) {
                throw new Error(`${context}: 第 1 个字段（参数分隔符）不是 Hollerith 字符串（位置 ${pos}）。`);
            }
            if (first.text.length === 1) paramDelim = first.text;
            else if (first.text.length === 0) paramDelim = ",";
            else throw new Error(`${context}: 参数分隔符必须是单个字符（实际 "${first.text}"）。`);
            pos = first.next;
            skipSpaces();
            if (pos >= len) throw new Error(`${context}: 缺少记录分隔符字段。`);
            if (stream[pos] === paramDelim) {
                pos++; // 消费字段 1 后的参数分隔符
            } else if (stream[pos] === ";") {
                recordDelim = ";";
                pos++;
                delimitersDone = true;
            } else {
                throw new Error(`${context}: 字段 1（参数分隔符）后缺少分隔符 "${paramDelim}"。`);
            }
        }

        if (!delimitersDone) {
            skipSpaces();
            if (pos >= len) throw new Error(`${context}: 缺少记录分隔符字段。`);
            // 字段 2：记录分隔符
            if (stream[pos] === ";") {
                recordDelim = ";";
                pos++;
            } else if (stream[pos] === paramDelim) {
                recordDelim = ";";
                pos++;
            } else {
                const second = readHollerith(stream, pos, `${context}（字段 2）`);
                if (!second) {
                    throw new Error(`${context}: 第 2 个字段（记录分隔符）不是 Hollerith 字符串（位置 ${pos}）。`);
                }
                if (second.text.length === 1) recordDelim = second.text;
                else if (second.text.length === 0) recordDelim = ";";
                else throw new Error(`${context}: 记录分隔符必须是单个字符（实际 "${second.text}"）。`);
                pos = second.next;
                skipSpaces();
                if (pos < len && stream[pos] === recordDelim) pos++;
                else if (pos < len && stream[pos] === paramDelim) pos++; // 容错：使用参数分隔符代替终止符
                else throw new Error(`${context}: 声明记录分隔符 "${recordDelim}" 后缺少该字符。`);
            }
        }
    }

    // 剩余字段（字段 3 起）
    const tokens: IGESToken[] = [];
    let terminated = false;
    let guard = 0;
    while (pos < len) {
        if (++guard > 4096) throw new Error(`${context}: 字段数量异常（超过 4096）。`);
        skipSpaces();
        if (pos >= len) break;
        const ch = stream[pos];
        if (ch === recordDelim) {
            // 循环顶部遇到记录结束符：前一个已消费的字符是参数分隔符（或记录只有分隔符），
            // 按 IGES 规范 "参数分隔符后紧跟记录分隔符表示一个空字段" 补入空字段。
            tokens.push(emptyToken());
            pos++;
            terminated = true;
            break;
        }
        if (ch === paramDelim) {
            tokens.push(emptyToken());
            pos++;
            continue;
        }
        if (isDigit(stream.charCodeAt(pos))) {
            const hollerith = readHollerith(stream, pos, `${context}（字段 ${tokens.length + 3}）`);
            if (hollerith) {
                tokens.push({ kind: "string", raw: stream.slice(pos, hollerith.next), text: hollerith.text });
                pos = hollerith.next;
                skipSpaces();
                if (pos < len && stream[pos] === paramDelim) {
                    pos++;
                    continue;
                }
                if (pos < len && stream[pos] === recordDelim) {
                    pos++;
                    terminated = true;
                    break;
                }
                throw new Error(`${context}: Hollerith 字符串后缺少分隔符（位置 ${pos}）。`);
            }
        }
        const start = pos;
        while (pos < len && stream[pos] !== paramDelim && stream[pos] !== recordDelim) pos++;
        const raw = stream.slice(start, pos).trim();
        tokens.push(classifyAtom(raw, `${context}（字段 ${tokens.length + 3}）`));
        if (pos < len) {
            if (stream[pos] === recordDelim) {
                pos++;
                terminated = true;
                break;
            }
            pos++;
        }
    }
    if (!terminated) {
        throw new Error(`${context}: 缺少记录结束符 "${recordDelim}"（Global 节可能被截断）。`);
    }

    const fieldText = 
        /**
         * 读取 Global 第 `index` 个字段的原文：字符串取解码文本，数值取词法原文，缺失或空字段返回空串。
         * @param index IGES Global 字段号（从 3 开始）
         */
        (index: number): string => {
        const token = tokens[index - 3];
        if (!token || token.kind === "empty") return "";
        if (token.kind === "string") return token.text ?? "";
        return token.raw;
    };
    const fieldString = 
        /**
         * 读取 Global 字符串字段；若实际为数值则按原文采入并登记类型告警。
         * @param index IGES Global 字段号（从 3 开始）
         */
        (index: number): string => {
        const token = tokens[index - 3];
        if (!token || token.kind === "empty") return "";
        if (token.kind === "string") return token.text ?? "";
        warnings.push(`${context}: 字段 ${index} 期望 Hollerith 字符串，实际为数值 "${token.raw}"，已按原文采入。`);
        return token.raw;
    };
    const fieldInt = 
        /**
         * 读取 Global 整数字段；字段缺失或为空时返回回退值，非整数则抛出上下文错误。
         * @param index IGES Global 字段号（从 3 开始）
         * @param fallback 字段缺省时使用的默认整数值
         */
        (index: number, fallback: number): number => {
        const token = tokens[index - 3];
        if (!token || token.kind === "empty") return fallback;
        if (token.kind === "int") return token.value!;
        if (token.kind === "real" && Number.isInteger(token.value)) return token.value!;
        throw new Error(`${context}: 字段 ${index} 期望整数，实际 "${token.raw.slice(0, 32)}"。`);
    };
    const fieldReal = 
        /**
         * 读取 Global 实数字段；字段缺失或为空时返回回退值，非数值则抛出上下文错误。
         * @param index IGES Global 字段号（从 3 开始）
         * @param fallback 字段缺省时使用的默认实数值
         */
        (index: number, fallback: number): number => {
        const token = tokens[index - 3];
        if (!token || token.kind === "empty") return fallback;
        if (token.kind === "int" || token.kind === "real") return token.value!;
        throw new Error(`${context}: 字段 ${index} 期望实数，实际 "${token.raw.slice(0, 32)}"。`);
    };

    const declaredVersion = fieldInt(23, 3);
    let versionFlag = declaredVersion;
    if (!Number.isInteger(declaredVersion) || declaredVersion < 1) {
        warnings.push(`${context}: 版本标志 ${declaredVersion} 无效，按规范回退为 3（IGES 2.0）。`);
        versionFlag = 3;
    } else if (declaredVersion > 11) {
        warnings.push(`${context}: 版本标志 ${declaredVersion} 超出 5.3 表（1..11），按规范截为 11（IGES 5.3）。`);
        versionFlag = 11;
    }

    const senderProduct = fieldString(3);
    const rawFields: string[] = [];
    for (let i = 0; i < Math.max(26, tokens.length); i++) rawFields.push(fieldText(i + 3));

    const global: IGESGlobalSection = {
        parameterDelimiter: paramDelim,
        recordDelimiter: recordDelim,
        senderProduct,
        fileName: fieldString(4),
        nativeSystem: fieldString(5),
        preprocessorVersion: fieldString(6),
        integerBits: fieldInt(7, 32),
        singlePrecisionMagnitude: fieldInt(8, 38),
        singlePrecisionSignificance: fieldInt(9, 6),
        doublePrecisionMagnitude: fieldInt(10, 308),
        doublePrecisionSignificance: fieldInt(11, 15),
        receiverProduct: fieldString(12) || senderProduct,
        modelSpaceScale: fieldReal(13, 1.0),
        unitFlag: fieldInt(14, 1),
        unitName: fieldString(15),
        maxLineWeightGradations: fieldInt(16, 1),
        maxLineWeightWidth: fieldReal(17, 0),
        generationDate: fieldString(18),
        minimumResolution: fieldReal(19, 0),
        approximateMaximumCoordinate: fieldReal(20, 0),
        author: fieldString(21),
        organization: fieldString(22),
        versionFlag,
        draftingStandard: fieldInt(24, 0),
        modelDate: fieldString(25),
        applicationProtocol: fieldString(26),
        rawFields,
        fieldCount: tokens.length
    };
    // 保留声明值以便测试/诊断
    (global as any).declaredVersionFlag = declaredVersion;
    return { global, warnings };
}

/**
 * 解析单个实体的 Parameter Data 记录（实体类型、参数列表与记录结束符），处理 Hollerith 字符串、空字段与整数/实数分类。
 * @param payload 按 P 行反向指针归组并拼接后的参数文本
 * @param paramDelim Global 字段 1 声明的参数分隔符
 * @param recordDelim Global 字段 2 声明的记录结束符
 * @param context 包含 DE 序号与实体类型的错误上下文
 */
export function tokenizeEntityRecord(payload: string, paramDelim: string, recordDelim: string, context: string): { 
    /** 参数记录开头的实体类型号。 */
    entityType: number; 
    /** 实体类型号之后解析出的参数词法单元列表。 */
    params: IGESToken[] } {
    let pos = 0;
    const len = payload.length;
    const skipSpaces = 
        /** 跳过当前 Parameter Data 记录中当前位置的连续 ASCII 空格。 */
        (): void => {
        while (pos < len && payload.charCodeAt(pos) === 32) pos++;
    };

    skipSpaces();
    if (pos >= len) throw new Error(`${context}: 参数记录为空。`);
    let start = pos;
    while (pos < len && payload[pos] !== paramDelim && payload[pos] !== recordDelim) pos++;
    const typeRaw = payload.slice(start, pos).trim();
    if (!INTEGER_PATTERN.test(typeRaw)) {
        throw new Error(`${context}: 记录起始的实体类型号非法 "${typeRaw.slice(0, 32)}"。`);
    }
    const entityType = Number(typeRaw);
    const params: IGESToken[] = [];
    let terminated = false;
    if (pos < len) {
        if (payload[pos] === recordDelim) {
            terminated = true;
            pos++;
        } else {
            pos++; // consume paramDelim
        }
    }

    while (!terminated) {
        skipSpaces();
        if (pos >= len) break;
        const ch = payload[pos];
        if (ch === recordDelim) {
            // 参数分隔符后紧跟记录结束符 → 最后一个参数为空字段（例如 "110||||1||;" 的 Z2）
            params.push(emptyToken());
            pos++;
            terminated = true;
            break;
        }
        if (ch === paramDelim) {
            params.push(emptyToken());
            pos++;
            continue;
        }
        if (isDigit(payload.charCodeAt(pos))) {
            const hollerith = readHollerith(payload, pos, context);
            if (hollerith) {
                const token: IGESToken = { kind: "string", raw: payload.slice(pos, hollerith.next), text: hollerith.text };
                pos = hollerith.next;
                skipSpaces();
                if (pos < len && payload[pos] === paramDelim) {
                    pos++;
                    params.push(token);
                    continue;
                }
                if (pos < len && payload[pos] === recordDelim) {
                    pos++;
                    params.push(token);
                    terminated = true;
                    break;
                }
                throw new Error(`${context}: Hollerith 字符串后缺少分隔符（已解析 ${params.length + 1} 个参数）。`);
            }
        }
        start = pos;
        while (pos < len && payload[pos] !== paramDelim && payload[pos] !== recordDelim) pos++;
        const raw = payload.slice(start, pos).trim();
        params.push(classifyAtom(raw, context));
        if (pos < len) {
            if (payload[pos] === recordDelim) {
                pos++;
                terminated = true;
                break;
            }
            pos++; // consume paramDelim
        }
    }
    if (!terminated) {
        throw new Error(`${context}: 参数记录缺少结束符 "${recordDelim}"（可能被截断）。`);
    }
    return { entityType, params };
}

/**
 * 解析并校验 Directory Entry 的单个整数域，错误中附带 DE 序号、卡片行号与字段名。
 * @param rawField 该 DE 字段的 8 列原文
 * @param fieldName 用于错误信息的字段中文名称
 * @param seq 当前 Directory Entry 的奇数序号
 * @param line 字段所在的 DE 卡片行号（1 或 2）
 * @param allowBlank 字段为空时是否允许回退为 0
 */
function parseDirectoryEntryInt(rawField: string, fieldName: string, seq: number, line: 1 | 2, allowBlank = true): number {
    const text = rawField.trim();
    if (text.length === 0) {
        if (allowBlank) return 0;
        throw new Error(`IGES Directory Entry #${seq} 第 ${line} 行字段「${fieldName}」为空（不允许缺省）。`);
    }
    if (!INTEGER_PATTERN.test(text)) {
        throw new Error(`IGES Directory Entry #${seq} 第 ${line} 行字段「${fieldName}」不是整数："${rawField}"。`);
    }
    const value = Number(text);
    if (!Number.isSafeInteger(value)) {
        throw new Error(`IGES Directory Entry #${seq} 第 ${line} 行字段「${fieldName}」超出整数范围："${text}"。`);
    }
    return value;
}

/**
 * 解析 Directory Entry 节的两行卡片，校验实体类型、参数指针、变换指针与状态字段，返回按奇数序号索引的目录表及出现顺序。
 * @param dLines Directory Entry 节的全部 80 列卡片
 * @param warnings 用于收集非致命告警的数组
 */
function parseDirectorySection(dLines: string[], warnings: string[]): { 
    /** 按奇数 DE 序号索引的目录项表。 */
    entries: Map<number, IGESDirectoryEntry>; 
    /** 目录项按 D 节出现顺序记录的序号列表。 */
    order: number[] } {
    if (dLines.length % 2 !== 0) {
        throw new Error(`IGES Directory Entry 节行数 ${dLines.length} 不是偶数（每个实体必须占两行）。`);
    }
    const entries = new Map<number, IGESDirectoryEntry>();
    const order: number[] = [];
    for (let i = 0; i < dLines.length; i += 2) {
        const seq = i + 1;
        const card1 = dLines[i];
        const card2 = dLines[i + 1];
        const f1: string[] = [];
        const f2: string[] = [];
        for (let k = 0; k < 9; k++) {
            f1.push(card1.slice(k * 8, k * 8 + 8));
            f2.push(card2.slice(k * 8, k * 8 + 8));
        }
        const type = parseDirectoryEntryInt(f1[0], "实体类型号", seq, 1, false);
        const repeatedType = parseDirectoryEntryInt(f2[0], "重复实体类型号", seq, 2, false);
        if (type !== repeatedType) {
            throw new Error(`IGES Directory Entry #${seq}: 两行实体类型不一致（第 1 行 ${type}，第 2 行 ${repeatedType}）。`);
        }
        if (type < 0) {
            throw new Error(`IGES Directory Entry #${seq}: 实体类型号非法（${type}）。`);
        }
        const paramPointer = parseDirectoryEntryInt(f1[1], "参数数据指针", seq, 1, true);
        const structure = parseDirectoryEntryInt(f1[2], "Structure", seq, 1, true);
        const lineFont = parseDirectoryEntryInt(f1[3], "Line Font Pattern", seq, 1, true);
        const level = parseDirectoryEntryInt(f1[4], "Level", seq, 1, true);
        const view = parseDirectoryEntryInt(f1[5], "View", seq, 1, true);
        const transformPointer = parseDirectoryEntryInt(f1[6], "变换矩阵指针", seq, 1, true);
        const labelDisplay = parseDirectoryEntryInt(f1[7], "Label Display Associativity", seq, 1, true);
        const statusRawText = f1[8].trim();
        let statusRaw = "00000000";
        if (statusRawText.length === 0) {
            statusRaw = "00000000";
        } else if (/^\d{1,8}$/.test(statusRawText)) {
            statusRaw = statusRawText.padStart(8, "0");
        } else {
            warnings.push(`IGES Directory Entry #${seq}: 状态号 "${f1[8]}" 非法，已按 00000000 处理。`);
        }
        const lineWeight = parseDirectoryEntryInt(f2[1], "线权", seq, 2, true);
        const color = parseDirectoryEntryInt(f2[2], "颜色号", seq, 2, true);
        const paramLineCount = parseDirectoryEntryInt(f2[3], "参数行数", seq, 2, true);
        const form = parseDirectoryEntryInt(f2[4], "Form 号", seq, 2, true);
        // f2[5], f2[6] 为保留字段；f2[7] 实体标签（8 字符，右对齐）；f2[8] 实体下标
        const label = f2[7].trim();
        const subscript = parseDirectoryEntryInt(f2[8], "实体下标", seq, 2, true);

        if (type !== 0) {
            // 注意：DE 字段 2 是参数数据起始行的 P 序号（任意正整数），不是 DE 序号！
            // P 行第 66-72 列的反向指针才是指向本 DE 的奇数序号。
            if (paramPointer <= 0) {
                throw new Error(`IGES Directory Entry #${seq} (类型 ${type}): 参数数据指针非法（${paramPointer}，必须为正整数 P 行号）。`);
            }
            if (paramLineCount < 0) {
                throw new Error(`IGES Directory Entry #${seq} (类型 ${type}): 参数行数为负（${paramLineCount}）。`);
            }
        }
        if (transformPointer !== 0 && (transformPointer < 0 || transformPointer % 2 === 0)) {
            throw new Error(`IGES Directory Entry #${seq} (类型 ${type}): 变换矩阵指针非法（${transformPointer}，必须为指向 124 的正奇数或 0）。`);
        }

        const entry: IGESDirectoryEntry = {
            seq,
            type,
            form,
            paramPointer,
            paramLineCount,
            transformPointer,
            structure,
            lineFont,
            level,
            view,
            labelDisplay,
            lineWeight,
            color,
            label,
            subscript,
            status: {
                raw: statusRaw,
                blank: Number(statusRaw.slice(0, 2)),
                subordinate: Number(statusRaw.slice(2, 4)),
                entityUse: Number(statusRaw.slice(4, 6)),
                hierarchy: Number(statusRaw.slice(6, 8))
            }
        };
        entries.set(seq, entry);
        order.push(seq);
    }
    // 变换指针目标校验（只检查存在性与奇偶；类型在几何求值时再校验，便于给出更精确上下文）
    for (const seq of order) {
        const entry = entries.get(seq)!;
        if (entry.transformPointer !== 0 && !entries.has(entry.transformPointer)) {
            throw new Error(`IGES Directory Entry #${seq} (类型 ${entry.type}): 变换矩阵指针 #${entry.transformPointer} 指向不存在的 Directory Entry。`);
        }
    }
    return { entries, order };
}

/**
 * 解析固定 80 列 IGES 文本并返回结构化文件；损坏输入抛出带实体/卡片上下文的错误。
 * @param text Fixed ASCII 或 Compressed ASCII 格式的 IGES 文本
 */
export function parseIgesText(text: string): IGESParsedFile {
    if (typeof text !== "string") throw new TypeError("IGES: 解析入口需要文本。");
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    if (isCompressedAsciiText(text)) {
        text = decodeCompressedAsciiText(text);
    }
    if (text.indexOf("\u0000") >= 0) {
        throw new Error("IGES: 输入包含 NUL 字节（Binary IGES 请以 ArrayBuffer/Uint8Array 传入；文本输入仅支持 Fixed/Compressed ASCII）。");
    }
    if (text.length > IGES_LIMITS.maxCards * 82 + 1_000_000) {
        throw new Error(`IGES: 输入文本长度 ${text.length} 超过卡片上限 ${IGES_LIMITS.maxCards} 所允许的大小。`);
    }

    const warnings: string[] = [];
    let warningCount = 0;
    const limitations: string[] = [];
    let limitationCount = 0;
    const addWarning = 
        /**
         * 登记一条解析告警：递增计数，并在超限前写入 `warnings`。
         * @param message 要记录的告警文本
         */
        (message: string): void => {
        warningCount++;
        if (warnings.length < IGES_LIMITS.maxWarnings) warnings.push(message);
    };
    const addLimitation = 
        /**
         * 登记一条解析限制：递增计数，并在超限前写入 `limitations`。
         * @param message 要记录的几何或表达限制文本
         */
        (message: string): void => {
        limitationCount++;
        if (limitations.length < IGES_LIMITS.maxWarnings) limitations.push(message);
    };

    // 1) 拆分为物理卡片（支持 CRLF / LF / CR；过长行按 80 列切分；短行右侧补空格）
    const rawLines = text.split(/\r\n|\n|\r/);
    while (rawLines.length > 0 && rawLines[rawLines.length - 1].trim() === "") rawLines.pop();
    interface RawCard { 
        /** 补足 80 列后的物理卡片文本。 */
        text: string; 
        /** 该卡片来源的原始输入行号（从 1 开始）。 */
        lineNo: number; }
    const cards: RawCard[] = [];
    for (let li = 0; li < rawLines.length; li++) {
        const original = rawLines[li];
        if (original.length === 0) {
            cards.push({ text: "", lineNo: li + 1 });
            continue;
        }
        if (original.length > 80) {
            let offset = 0;
            while (offset < original.length) {
                const chunk = original.slice(offset, offset + 80);
                cards.push({ text: chunk, lineNo: li + 1 });
                offset += 80;
            }
        } else {
            cards.push({ text: original, lineNo: li + 1 });
        }
        if (cards.length > IGES_LIMITS.maxCards) {
            throw new Error(`IGES 80列记录: 卡片数超过上限 ${IGES_LIMITS.maxCards}。`);
        }
    }
    if (cards.length === 0) throw new Error("IGES 80列记录: 输入为空。");

    // 二进制格式识别：首字节为 "B"，第 73 列同样为 "B"，且第 2-5 字节为长度 75 的大端整数（含 NUL）。
    const firstCard = cards[0].text.padEnd(80, " ");
    if (firstCard[0] === "B" && firstCard[72] === "B" && (firstCard.charCodeAt(4) === 0 || firstCard.indexOf("\u0000") >= 0)) {
        throw new Error("IGES: 不支持二进制格式（Binary IGES）；请转换为 Fixed ASCII 文本。");
    }

    const sectionLines: { [key: string]: string[] } = { S: [], G: [], D: [], P: [], T: [] };
    const rank: { [key: string]: number } = { S: 0, G: 1, D: 2, P: 3, T: 4 };
    const seenSections: string[] = [];
    let lastRank = -1;
    let currentSection = "";
    let seenT = false;
    let tCard = "";

    for (let ci = 0; ci < cards.length; ci++) {
        const raw = cards[ci];
        if (seenT) {
            if (raw.text.trim() !== "") {
                warnings.push(`IGES 80列记录: Terminate 之后第 ${raw.lineNo} 行起的非空数据已忽略。`);
            }
            break;
        }
        if (raw.text.trim() === "") {
            throw new Error(`IGES 80列记录: 第 ${raw.lineNo} 行为空行（Terminate 节之前不允许空行）。`);
        }
        let card = raw.text;
        if (card.length < 80) card = card.padEnd(80, " ");
        const marker = card[72];
        const seqText = card.slice(73, 80).trim();
        if (marker === "C") {
            throw new Error("IGES 80列记录: 列 73 为 C 的压缩 ASCII 记录位置非法（标志记录应只在文件首行）。");
        }
        if (!(marker in rank)) {
            throw new Error(`IGES 80列记录: 第 ${raw.lineNo} 行第 73 列节标记非法（"${marker}"，期望 S/G/D/P/T）。`);
        }
        const r = rank[marker];
        if (r < lastRank) {
            throw new Error(`IGES 80列记录: 第 ${raw.lineNo} 行节顺序错位（节 "${marker}" 出现在 "${currentSection}" 之后）。`);
        }
        if (r > lastRank) {
            const skipped = Object.keys(rank).filter(k => rank[k] < r && rank[k] > lastRank);
            for (const skippedSection of skipped) {
                // D/P 允许为空（无实体）；Global 必须有；Parameter 不能在缺少 Directory 时单独出现
                if (skippedSection === "G") {
                    throw new Error(`IGES 80列记录: 第 ${raw.lineNo} 行前缺少 Global 节（G）。`);
                }
            }
            if (marker === "P" && sectionLines.D.length === 0) {
                throw new Error(`IGES 80列记录: 第 ${raw.lineNo} 行出现 Parameter Data 节（P），但缺少 Directory Entry 节（D）。`);
            }
            lastRank = r;
            currentSection = marker;
            seenSections.push(marker);
        }
        if (marker === "T") {
            seenT = true;
            tCard = card;
            sectionLines.T.push(card);
            // Terminate 只能有一行；后续非空行忽略并告警
            continue;
        }
        // 行号/序号校验
        if (!/^\d+$/.test(seqText)) {
            throw new Error(`IGES 80列记录: 第 ${raw.lineNo} 行（${marker} 节）序号非法（列 74-80 为 "${card.slice(73, 80)}"）。`);
        }
        const expectedSeq = sectionLines[marker].length + 1;
        const actualSeq = Number(seqText);
        if (actualSeq !== expectedSeq) {
            throw new Error(`IGES 80列记录: ${marker} 节序号错位：第 ${raw.lineNo} 行期望序号 ${expectedSeq}，实际为 "${seqText}"（列 74-80）。`);
        }
        sectionLines[marker].push(card);
    }

    if (sectionLines.S.length === 0) throw new Error("IGES 80列记录: 缺少 Start 节（S）。");
    if (sectionLines.G.length === 0) throw new Error("IGES 80列记录: 缺少 Global 节（G）。");
    if (!seenT) throw new Error("IGES 80列记录: 缺少 Terminate 节（T），文件可能被截断。");
    if (sectionLines.P.length > 0 && sectionLines.D.length === 0) {
        throw new Error("IGES 80列记录: 存在 Parameter Data 行但缺少 Directory Entry 行。");
    }
    if (sectionLines.D.length % 2 !== 0) {
        throw new Error(`IGES Directory Entry 节行数 ${sectionLines.D.length} 为奇数（每个实体需要两行）。`);
    }
    if (sectionLines.D.length / 2 > IGES_LIMITS.maxEntities) {
        throw new Error(`IGES Directory Entry 数量 ${sectionLines.D.length / 2} 超过上限 ${IGES_LIMITS.maxEntities}。`);
    }

    // Terminate 计数校验
    const parseTCount = 
        /**
         * 解析 Terminate 卡片中的一个 8 列节计数域（节字母加七位数字）。
         * @param field Terminate 卡片中的 8 列计数域原文
         * @param label 期望的节字母（`S`、`G`、`D` 或 `P`）
         */
        (field: string, label: string): number => {
        const letter = field[0];
        const text = field.slice(1).trim();
        if (letter !== label || !/^\d+$/.test(text)) {
            throw new Error(`IGES Terminate 节: 字段 "${field}" 非法（期望 ${label} + 7 位计数）。`);
        }
        return Number(text);
    };
    const declaredS = parseTCount(tCard.slice(0, 8), "S");
    const declaredG = parseTCount(tCard.slice(8, 16), "G");
    const declaredD = parseTCount(tCard.slice(16, 24), "D");
    const declaredP = parseTCount(tCard.slice(24, 32), "P");
    const actualCounts = {
        start: sectionLines.S.length,
        global: sectionLines.G.length,
        directory: sectionLines.D.length,
        parameter: sectionLines.P.length
    };
    if (declaredS !== actualCounts.start || declaredG !== actualCounts.global || declaredD !== actualCounts.directory || declaredP !== actualCounts.parameter) {
        throw new Error(
            `IGES Terminate 节计数不一致：声明 S=${declaredS}, G=${declaredG}, D=${declaredD}, P=${declaredP}；` +
            `实际 S=${actualCounts.start}, G=${actualCounts.global}, D=${actualCounts.directory}, P=${actualCounts.parameter}（文件可能被截断或行号错位）。`
        );
    }

    // 2) Start / Global
    const startText = sectionLines.S.map(card => card.slice(0, 72).replace(/\s+$/, "")).join("\n").trim();
    const gLines72 = sectionLines.G.map(card => card.slice(0, 72));
    const parsedGlobal = parseGlobalSection(gLines72);
    for (const w of parsedGlobal.warnings) addWarning(w);
    const global = parsedGlobal.global;

    // 3) Directory Entry
    const { entries, order } = parseDirectorySection(sectionLines.D, warnings);

    // 4) Parameter Data 归组（按 66-72 列 DE 指针）
    interface PRow { 
        /** 该 P 行前 64 列的参数负载。 */
        payload: string; 
        /** 该 P 行在 Parameter Data 节内的连续序号（从 1 开始）。 */
        pSeq: number; 
        /** 完整的 80 列 P 卡片原文。 */
        rawCard: string; }
    const groups = new Map<number, PRow[]>();
    /** P 行序号 → 该行反向指针指向的 DE 序号（用于按 DE 字段 2 的 P 行号定位参数记录）。 */
    const pSeqOwner = new Map<number, number>();
    let backPointerNotSpace = 0;
    for (let i = 0; i < sectionLines.P.length; i++) {
        const card = sectionLines.P[i];
        const pSeq = i + 1;
        let pointerText = card.slice(65, 72).trim();
        if (pointerText.length === 0) pointerText = card.slice(64, 72).trim();
        if (!/^\d+$/.test(pointerText)) {
            throw new Error(`IGES Parameter Data 行 #${pSeq}: 列 66-72 的 DE 指针非法（"${card.slice(65, 72)}"）。`);
        }
        const pointer = Number(pointerText);
        if (pointer <= 0 || pointer % 2 === 0) {
            throw new Error(`IGES Parameter Data 行 #${pSeq}: DE 指针 ${pointer} 非法（必须为正奇数）。`);
        }
        if (card[64] !== " " && card[64] !== "\t") backPointerNotSpace++;
        const owner = entries.get(pointer);
        if (!owner) {
            throw new Error(`IGES Parameter Data 行 #${pSeq}: DE 指针 #${pointer} 指向不存在的 Directory Entry（越界）。`);
        }
        if (owner.type === 0) {
            throw new Error(`IGES Parameter Data 行 #${pSeq}: 指向 Null 实体 DE #${pointer}。`);
        }
        let list = groups.get(pointer);
        if (!list) {
            list = [];
            groups.set(pointer, list);
        }
        list.push({ payload: card.slice(0, 64), pSeq, rawCard: card });
        if (!pSeqOwner.has(pSeq)) pSeqOwner.set(pSeq, pointer);
    }
    if (backPointerNotSpace > 0) {
        addWarning(`IGES Parameter Data: ${backPointerNotSpace} 行的第 65 列不是空白（规范要求列 65 为空格，已按 66-72 列解释指针）。`);
    }

    // 校验 P 行所属 DE 确实以该行作为参数起始行
    for (const [ptr, rows] of groups) {
        const owner = entries.get(ptr)!;
        if (owner.paramPointer !== rows[0].pSeq) {
            throw new Error(
                `IGES Parameter Data: DE #${ptr} 的字段 2（P 行号）声明参数起始于 P#${owner.paramPointer}，` +
                `但以 DE #${ptr} 为反向指针的首个 P 行为 P#${rows[0].pSeq}（指针或行序错位）。`
            );
        }
    }

    // 5) 解析每个实体的参数记录
    const entities = new Map<number, IGESEntity>();
    for (const seq of order) {
        const de = entries.get(seq)!;
        if (de.type === 0) continue;
        const ctx = `IGES 实体 DE #${seq} (类型 ${de.type}, form ${de.form})`;
        const rows = groups.get(seq);
        const ownerAtStart = pSeqOwner.get(de.paramPointer);
        if (!rows || rows.length === 0) {
            if (ownerAtStart === undefined) {
                throw new Error(`${ctx}: 参数数据指针 #${de.paramPointer}（P 行号）越界或不存在（缺少 Parameter Data）。`);
            }
            throw new Error(`${ctx}: DE 字段 2 声明参数起始于 P#${de.paramPointer}，但该 P 行反向指针指向 DE #${ownerAtStart}，与本体 DE #${seq} 不符。`);
        }
        if (ownerAtStart !== seq) {
            throw new Error(`${ctx}: DE 字段 2 声明参数起始于 P#${de.paramPointer}，但该 P 行反向指针指向 DE #${ownerAtStart}，与本体 DE #${seq} 不符。`);
        }
        let totalChars = 0;
        for (const row of rows) {
            totalChars += row.payload.length;
            if (totalChars > IGES_LIMITS.maxParamCharsPerEntity) {
                throw new Error(`${ctx}: 参数数据超过上限 ${IGES_LIMITS.maxParamCharsPerEntity} 字符。`);
            }
        }
        const payload = rows.map(r => r.payload).join("");
        const parsed = tokenizeEntityRecord(payload, global.parameterDelimiter, global.recordDelimiter, ctx);
        if (parsed.entityType !== de.type) {
            throw new Error(`${ctx}: Parameter Data 起始实体类型号 ${parsed.entityType} 与 DE 类型 ${de.type} 不一致。`);
        }
        if (rows.length !== de.paramLineCount) {
            addWarning(`${ctx}: DE 声明参数行数 ${de.paramLineCount}，实际归属 P 行数 ${rows.length}（记录已完整解析）。`);
        }
        entities.set(seq, {
            de,
            type: de.type,
            form: de.form,
            params: parsed.params,
            assocPointers: [],
            propertyPointers: []
        });
    }
    return {
        global,
        entities,
        directoryEntries: entries,
        order,
        startText,
        counts: {
            start: actualCounts.start,
            global: actualCounts.global,
            directory: actualCounts.directory,
            directoryEntries: actualCounts.directory / 2,
            parameter: actualCounts.parameter
        },
        warnings,
        warningCount,
        limitations,
        limitationCount,
        addWarning,
        addLimitation
    };
}

/**
 * 将字符串或二进制输入解码为 IGES 文本：识别 Binary IGES 与 Compressed ASCII，并在 UTF-8 解码失败时回退 Latin-1。
 * @param content 字符串、ArrayBuffer 或 ArrayBufferView 形式的输入
 * @param binaryOptions 可选的 Binary IGES 兼容选项（仅二进制输入使用）
 */
export function decodeIgesInput(content: string | ArrayBuffer | ArrayBufferView, binaryOptions?: BinaryIgesDecodeOptions): string {
    if (typeof content === "string") {
        if (isCompressedAsciiText(content)) return decodeCompressedAsciiText(content);
        return content;
    }
    let bytes: Uint8Array;
    try {
        bytes = toUint8Array(content);
    } catch (error) {
        throw new TypeError(`IGES: 不支持的输入类型（${error instanceof Error ? error.message : String(error)}）。`);
    }
    if (isBinaryIgesBytes(bytes)) return decodeBinaryIges(bytes, binaryOptions);
    let text = decodeText(bytes);
    if (text.indexOf("\uFFFD") >= 0) {
        // 旧 CAD 文件常在 Start 节使用 Latin-1 字符；仅在 UTF-8 解码失败时回退。
        text = decodeLatin1(bytes);
    }
    if (isCompressedAsciiText(text)) return decodeCompressedAsciiText(text);
    return text;
}

// ---------------------------------------------------------------------------
// 参数访问器（带实体上下文与边界检查）
// ---------------------------------------------------------------------------

/**
 * 生成包含 DE 序号、实体类型与 Form 号的实体诊断前缀。
 * @param entity 用于生成上下文的 IGES 实体
 */
export function entityContext(entity: IGESEntity): string {
    return `IGES 实体 DE #${entity.de.seq} (类型 ${entity.type}, form ${entity.form})`;
}

/**
 * 检查并取得指定下标的实体参数；越界或缺失时抛出带参数序号与标签的错误。
 * @param params 实体参数词法单元列表
 * @param index 待读取参数的从 0 开始下标
 * @param context 实体诊断上下文
 * @param label 用于错误提示的参数名称
 */
function requireParam(params: IGESToken[], index: number, context: string, label: string): IGESToken {
    if (index < 0 || index >= params.length) {
        throw new Error(`${context}: 缺少第 ${index + 1} 个参数（${label}），实际仅有 ${params.length} 个参数。`);
    }
    return params[index];
}

/**
 * 读取整数参数；空字段按规范视为 0，仅接受整数值的实数。
 * @param params 实体参数词法单元列表
 * @param index 待读取参数的从 0 开始下标
 * @param context 实体诊断上下文
 * @param label 用于错误提示的参数名称
 */
export function readInt(params: IGESToken[], index: number, context: string, label = "整数参数"): number {
    const token = requireParam(params, index, context, label);
    if (token.kind === "empty") return 0;
    if (token.kind === "int") return token.value!;
    if (token.kind === "real" && Number.isInteger(token.value)) return token.value!;
    throw new Error(`${context}: 第 ${index + 1} 个参数（${label}）期望整数，实际为 ${token.kind === "string" ? "字符串" : `"${token.raw}"`}。`);
}

/**
 * 读取实数参数；空字段视为 0，整数会自动提升为实数。
 * @param params 实体参数词法单元列表
 * @param index 待读取参数的从 0 开始下标
 * @param context 实体诊断上下文
 * @param label 用于错误提示的参数名称
 */
export function readReal(params: IGESToken[], index: number, context: string, label = "实数参数"): number {
    const token = requireParam(params, index, context, label);
    if (token.kind === "empty") return 0;
    if (token.kind === "int" || token.kind === "real") {
        const value = token.value!;
        if (!Number.isFinite(value)) throw new Error(`${context}: 第 ${index + 1} 个参数（${label}）不是有限数值。`);
        return value;
    }
    throw new Error(`${context}: 第 ${index + 1} 个参数（${label}）期望实数，实际为 Hollerith 字符串。`);
}

/**
 * 读取 Hollerith 字符串参数；空字段返回空字符串。
 * @param params 实体参数词法单元列表
 * @param index 待读取参数的从 0 开始下标
 * @param context 实体诊断上下文
 * @param label 用于错误提示的参数名称
 */
export function readString(params: IGESToken[], index: number, context: string, label = "字符串参数"): string {
    const token = requireParam(params, index, context, label);
    if (token.kind === "empty") return "";
    if (token.kind === "string") return token.text ?? "";
    throw new Error(`${context}: 第 ${index + 1} 个参数（${label}）期望 Hollerith 字符串，实际为数值 "${token.raw}"。`);
}

/**
 * 读取 DE 指针参数；空字段视为 0，负值原样返回并由调用方判定合法性。
 * @param params 实体参数词法单元列表
 * @param index 待读取参数的从 0 开始下标
 * @param context 实体诊断上下文
 * @param label 用于错误提示的参数名称
 */
export function readPointer(params: IGESToken[], index: number, context: string, label = "指针"): number {
    const token = requireParam(params, index, context, label);
    if (token.kind === "empty") return 0;
    let value: number;
    if (token.kind === "int") value = token.value!;
    else if (token.kind === "real" && Number.isInteger(token.value)) value = token.value!;
    else throw new Error(`${context}: 第 ${index + 1} 个参数（${label}）期望 DE 指针，实际为 ${token.kind === "string" ? "字符串" : `"${token.raw}"`}。`);
    if (!Number.isSafeInteger(value) || Math.abs(value) > 9_999_999) {
        throw new Error(`${context}: 第 ${index + 1} 个参数（${label}）指针 ${value} 超出范围。`);
    }
    return value;
}

/**
 * 批量读取一段实数参数，并检查起止区间是否越界。
 * @param params 实体参数词法单元列表
 * @param start 首个实数参数的从 0 开始下标
 * @param count 需要读取的实数个数
 * @param context 实体诊断上下文
 * @param label 用于错误提示的参数段名称
 */
export function readRealArray(params: IGESToken[], start: number, count: number, context: string, label: string): number[] {
    if (start + count > params.length) {
        throw new Error(`${context}: ${label} 参数不足（需要索引 ${start}..${start + count - 1}，共 ${count} 个，实际参数数 ${params.length}）。`);
    }
    const out = new Array<number>(count);
    for (let i = 0; i < count; i++) {
        out[i] = readReal(params, start + i, context, `${label}[${i}]`);
    }
    return out;
}

/**
 * 解析实体主参数之后的两个可选指针组：`NA, DE(1..NA)` 关联指针组与 `NP, DE(1..NP)` 属性指针组，并回填 `entity.assocPointers`、`entity.propertyPointers` 与 `entity.nv`。
 * @param entity 待解析尾部指针组的 IGES 实体
 * @param nv 实体主参数数量，即尾部指针组的起始下标
 * @param log 可选的告警收集器，用于记录负指针与多余参数
 */
export function parseTrailingGroups(entity: IGESEntity, nv: number, log?: { 
    /**
     * 接收并记录一条尾部指针组解析告警。
     * @param message 尾部解析期间产生的告警文本
     */
    addWarning(message: string): void }): void {
    const params = entity.params;
    const context = entityContext(entity);
    let i = nv;
    const pointers: number[][] = [[], []];
    for (let group = 0; group < 2; group++) {
        if (i >= params.length) break;
        const count = readInt(params, i, context, group === 0 ? "尾部关联指针数 NA" : "尾部属性指针数 NP");
        i++;
        if (count < 0 || count > IGES_LIMITS.maxTrailingPointers) {
            throw new Error(`${context}: 尾部指针组数量非法（${count}）。`);
        }
        if (i + count > params.length) {
            throw new Error(`${context}: 尾部${group === 0 ? "关联" : "属性"}指针组截断（声明 ${count} 个，剩余 ${params.length - i} 个参数）。`);
        }
        for (let k = 0; k < count; k++) {
            let ptr = readPointer(params, i, context, group === 0 ? `关联指针[${k}]` : `属性指针[${k}]`);
            if (ptr < 0) {
                log?.addWarning(`${context}: 尾部指针为负值（${ptr}），按绝对值 ${-ptr} 解析。`);
                ptr = -ptr;
            }
            pointers[group].push(ptr);
            i++;
        }
    }
    entity.assocPointers = pointers[0];
    entity.propertyPointers = pointers[1];
    entity.nv = nv;
    if (i < params.length) {
        log?.addWarning(`${context}: 主参数与尾部指针组之后存在 ${params.length - i} 个多余参数，已忽略。`);
    }
}
