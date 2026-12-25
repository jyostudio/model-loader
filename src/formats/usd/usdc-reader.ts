/**
 * OpenUSD Crate（USDC 二进制）读取器。
 *
 * 支持 Crate 0.4.x 至 0.16.x（0.4 rank、0.5 整数压缩、0.6 浮点压缩、
 * 0.7 宽计数；0.9 timecode；0.10 pathExpression；0.11 relocates；
 * 0.12–0.13 spline 二进制块；0.14 数组编辑；0.15–0.16 duration/结构兼容
 * 特性检测）。包含压缩结构分区、LZ4 分块封装、整数编码流、压缩数组、
 * 内联/行外值、字典、list-op、时间采样与路径树重建。不支持的未来值
 * 类型/版本会以明确错误失败。
 */
import { decodeIntCoded32, decodeIntCoded64, decompressCrateBuffer } from "./lz4.js";
import type {
    UsdLayer,
    UsdListOp,
    UsdPrimSpec,
    UsdPropertySpec,
    UsdReference,
    UsdSpecifier,
    UsdTimeSample,
    UsdVariantBody
} from "./types.js";
import { applyListOp } from "./list-op.js";

const BOOTSTRAP_SIZE = 88;
const TOC_RECORD_SIZE = 32;
const MAX_SECTIONS = 128;
const MAX_TOKENS = 1_000_000;
const MAX_PATHS = 1_000_000;
const MAX_FIELDS = 1_000_000;
const MAX_SPECS = 1_000_000;
const MAX_ARRAY_ITEMS = 10_000_000;
const MAX_VALUE_DEPTH = 24;
const MAX_STRING_BYTES = 16 * 1024 * 1024;
const MAX_SECTION_BYTES = 64 * 1024 * 1024;

const enum VT {
    /**
     * 布尔值类型。
     */
    Bool = 1,
    /**
     * 无符号 8 位整数类型。
     */
    UChar = 2,
    /**
     * 32 位有符号整数类型。
     */
    Int = 3,
    /**
     * 32 位无符号整数类型。
     */
    UInt = 4,
    /**
     * 64 位有符号整数类型。
     */
    Int64 = 5,
    /**
     * 64 位无符号整数类型。
     */
    UInt64 = 6,
    /**
     * 16 位半精度浮点数类型。
     */
    Half = 7,
    /**
     * 32 位单精度浮点数类型。
     */
    Float = 8,
    /**
     * 64 位双精度浮点数类型。
     */
    Double = 9,
    /**
     * 字符串类型（使用 STRINGS 池索引）。
     */
    String = 10,
    /**
     * token 类型（使用 TOKENS 池索引）。
     */
    Token = 11,
    /**
     * 资产路径类型。
     */
    Asset = 12,
    /**
     * 2×2 双精度矩阵类型。
     */
    Matrix2d = 13,
    /**
     * 3×3 双精度矩阵类型。
     */
    Matrix3d = 14,
    /**
     * 4×4 双精度矩阵类型。
     */
    Matrix4d = 15,
    /**
     * 双精度四元数类型。
     */
    Quatd = 16,
    /**
     * 单精度四元数类型。
     */
    Quatf = 17,
    /**
     * 半精度四元数类型。
     */
    Quath = 18,
    /**
     * 二维双精度向量类型。
     */
    Double2 = 19,
    /**
     * 二维单精度向量类型。
     */
    Float2 = 20,
    /**
     * 二维半精度向量类型。
     */
    Half2 = 21,
    /**
     * 二维整数向量类型。
     */
    Int2 = 22,
    /**
     * 三维双精度向量类型。
     */
    Double3 = 23,
    /**
     * 三维单精度向量类型。
     */
    Float3 = 24,
    /**
     * 三维半精度向量类型。
     */
    Half3 = 25,
    /**
     * 三维整数向量类型。
     */
    Int3 = 26,
    /**
     * 四维双精度向量类型。
     */
    Double4 = 27,
    /**
     * 四维单精度向量类型。
     */
    Float4 = 28,
    /**
     * 四维半精度向量类型。
     */
    Half4 = 29,
    /**
     * 四维整数向量类型。
     */
    Int4 = 30,
    /**
     * 字典（VtDictionary）类型。
     */
    Dictionary = 31,
    /**
     * token 列表的 list-op 类型。
     */
    TokenListOp = 32,
    /**
     * 字符串列表的 list-op 类型。
     */
    StringListOp = 33,
    /**
     * 路径列表的 list-op 类型。
     */
    PathListOp = 34,
    /**
     * 引用列表的 list-op 类型。
     */
    ReferenceListOp = 35,
    /**
     * 32 位有符号整数列表的 list-op 类型。
     */
    IntListOp = 36,
    /**
     * 64 位有符号整数列表的 list-op 类型。
     */
    Int64ListOp = 37,
    /**
     * 32 位无符号整数列表的 list-op 类型。
     */
    UIntListOp = 38,
    /**
     * 64 位无符号整数列表的 list-op 类型。
     */
    UInt64ListOp = 39,
    /**
     * 路径向量类型。
     */
    PathVector = 40,
    /**
     * token 向量类型。
     */
    TokenVector = 41,
    /**
     * prim 说明符枚举（def/over/class）。
     */
    Specifier = 42,
    /**
     * 图层权限枚举（public/private）。
     */
    Permission = 43,
    /**
     * 属性可变性枚举（varying/uniform）。
     */
    Variability = 44,
    /**
     * variant 选择映射（variantSet 名 → variant 名）。
     */
    VariantSelectionMap = 45,
    /**
     * 时间采样块类型。
     */
    TimeSamples = 46,
    /**
     * payload 引用类型。
     */
    Payload = 47,
    /**
     * 双精度浮点数向量类型。
     */
    DoubleVector = 48,
    /**
     * 图层偏移向量类型（`[offset, scale]` 对）。
     */
    LayerOffsetVector = 49,
    /**
     * 字符串索引向量类型。
     */
    StringVector = 50,
    /**
     * 无值块（ValueBlock）类型。
     */
    ValueBlock = 51,
    /**
     * 间接值包装类型。
     */
    Value = 52,
    /**
     * 未注册值包装类型。
     */
    UnregisteredValue = 53,
    /**
     * 未注册值 list-op 类型。
     */
    UnregisteredValueOp = 54,
    /**
     * payload 的 list-op 类型。
     */
    PayloadListOp = 55,
    /**
     * 时间码（TimeCode）类型。
     */
    TimeCode = 56,
    /**
     * 路径表达式类型（字符串池索引）。
     */
    PathExpression = 57,
    /**
     * relocates 映射类型。
     */
    Relocates = 58,
    /**
     * 样条值类型。
     */
    Spline = 59,
    /**
     * 动画块类型（当前不解析）。
     */
    AnimationBlock = 60,
    /**
     * 时长（Duration）类型。
     */
    Duration = 61
}

const TYPE_NAMES: Record<number, string> = {
    1: "bool", 2: "uchar", 3: "int", 4: "uint", 5: "int64", 6: "uint64", 7: "half",
    8: "float", 9: "double", 10: "string", 11: "token", 12: "asset",
    13: "matrix2d", 14: "matrix3d", 15: "matrix4d", 16: "quatd", 17: "quatf", 18: "quath",
    19: "double2", 20: "float2", 21: "half2", 22: "int2", 23: "double3", 24: "float3",
    25: "half3", 26: "int3", 27: "double4", 28: "float4", 29: "half4", 30: "int4",
    31: "dictionary", 32: "token[]", 33: "string[]", 34: "path[]", 35: "reference[]",
    36: "int[]", 37: "int64[]", 38: "uint[]", 39: "uint64[]", 40: "pathVector",
    41: "tokenVector", 42: "specifier", 43: "permission", 44: "variability",
    45: "variantSelectionMap", 46: "timeSamples", 47: "payload", 48: "doubleVector",
    49: "layerOffsetVector", 50: "stringVector", 51: "valueBlock", 52: "value",
    53: "unregisteredValue", 54: "unregisteredValueOp", 55: "payloadListOp",
    56: "timeCode", 57: "pathExpression", 58: "relocatesMap",
    59: "spline", 60: "animationBlock", 61: "duration"
};

const ARRAY_SUPPORTED = new Set<number>([
    VT.Bool, VT.UChar, VT.Int, VT.UInt, VT.Int64, VT.UInt64, VT.Half, VT.Float, VT.Double,
    VT.String, VT.Token, VT.Asset, VT.Matrix2d, VT.Matrix3d, VT.Matrix4d,
    VT.Quatd, VT.Quatf, VT.Quath,
    VT.Double2, VT.Float2, VT.Half2, VT.Int2,
    VT.Double3, VT.Float3, VT.Half3, VT.Int3,
    VT.Double4, VT.Float4, VT.Half4, VT.Int4
]);
const EXTENDED_ARRAY_SUPPORTED = new Set<number>([VT.TimeCode, VT.Duration]);

interface CrateListOp {
    /**
     * 判型标记，固定为 `listOp`。
     */
    kind: "listOp";
    /**
     * 对应的 Crate 值类型码（`VT.*ListOp`）。
     */
    listType: number;
    /**
     * 是否携带显式意见列表。
     */
    hasExplicit: boolean;
    /**
     * 显式意见列表（存在时覆盖较弱意见）。
     */
    explicit: any[];
    /**
     * `add` 操作项列表。
     */
    added: any[];
    /**
     * `prepend` 操作项列表。
     */
    prepended: any[];
    /**
     * `append` 操作项列表。
     */
    appended: any[];
    /**
     * `delete` 操作项列表。
     */
    deleted: any[];
    /**
     * `reorder` 操作项列表。
     */
    ordered: any[];
}

interface CrateTimeSamples {
    /**
     * 判型标记，固定为 `timeSamples`。
     */
    kind: "timeSamples";
    /**
     * 已按时间排序的时间采样列表。
     */
    samples: UsdTimeSample[];
}

interface CrateReferenceValue extends UsdReference {
    /**
     * 判型标记，固定为 `reference`。
     */
    kind: "reference";
}

/**
 * 判断值是否为 Crate 解码得到的 list-op 对象（`kind: "listOp"`）。
 *
 * @param value 要检查的值。
 */
function isListOp(value: any): value is CrateListOp {
    return !!value && typeof value === "object" && value.kind === "listOp";
}

/**
 * 判断值是否为 Crate 解码得到的时间采样包装（`kind: "timeSamples"`）。
 *
 * @param value 要检查的值。
 */
function isTimeSamples(value: any): value is CrateTimeSamples {
    return !!value && typeof value === "object" && value.kind === "timeSamples";
}

/**
 * 把 IEEE 754 半精度位模式转换为 JavaScript 数值。
 *
 * @param bits 16 位半精度浮点数的无符号整数表示。
 */
function halfToNumber(bits: number): number {
    const sign = (bits & 0x8000) ? -1 : 1;
    const exp = (bits >> 10) & 0x1f;
    const frac = bits & 0x03ff;
    if (exp === 0) {
        if (frac === 0) return sign === 1 ? 0 : -0;
        return sign * frac * 2 ** -24;
    }
    if (exp === 31) return frac === 0 ? sign * Infinity : NaN;
    return sign * (1 + frac / 1024) * 2 ** (exp - 15);
}

/**
 * 把 32 位位模式按有符号整数解释。
 *
 * @param value 32 位原生整数。
 */
function i32ToNumber(value: number): number {
    return value | 0;
}

/**
 * 把 32 位位模式按无符号整数解释。
 *
 * @param value 32 位原生整数。
 */
function u32ToNumber(value: number): number {
    return value >>> 0;
}

/**
 * 把 int64 计数器校验为非负且不超过安全整数范围后转为 number。
 *
 * @param value 待转换的大整数。
 * @param context 用于错误定位的上下文。
 */
function safeNumber(value: bigint, context: string): number {
    if (value < 0n) throw new RangeError(`${context}: 负的无符号整数 ${value}`);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new RangeError(`${context}: 整数 ${value} 超出 JavaScript 安全整数范围。`);
    }
    return Number(value);
}

/**
 * 从 DataView 的小端位置读取 64 位有符号整数。
 *
 * @param view 数据视图。
 * @param offset 起始字节偏移。
 */
function readBigInt64LE(view: DataView, offset: number): bigint {
    return view.getBigInt64(offset, true);
}

class CrateFile {
    /**
     * 原始 USDC 字节数据。
     */
    private readonly bytes: Uint8Array;
    /**
     * 覆盖整份字节数据的 DataView。
     */
    private readonly view: DataView;
    /**
     * Crate 版本（major.minor.patch）。
     */
    public readonly version: { 
        /**
         * 主版本号（必须为 0）。
         */
        major: number; 
        /**
         * 次版本号（支持 4–16）。
         */
        minor: number; 
        /**
         * 修订号。
         */
        patch: number };
    /**
     * TOC 分区表：分区名 → 文件内偏移与大小。
     */
    private readonly sections = new Map<string, { 
        /**
         * 分区的文件内起始偏移。
         */
        offset: number; 
        /**
         * 分区的字节长度。
         */
        size: number }>();
    /**
     * TOKENS 池。
     */
    private readonly tokens: string[];
    /**
     * STRINGS 池。
     */
    private readonly strings: string[];
    /**
     * 解码后的路径表（未填充槽位为空）。
     */
    private readonly paths: string[];
    /**
     * FIELDS 字段名索引（指向 TOKENS 池）。
     */
    private readonly fieldNames: Int32Array;
    /**
     * FIELDS 字段值表示（ValueRep）。
     */
    private readonly fieldReps: BigUint64Array;
    /**
     * FIELDSETS 展平后的字段索引表（-1 为集合结束）。
     */
    private readonly fieldSets: Int32Array;
    /**
     * SPECS 行：路径索引、字段集偏移与 spec 类型。
     */
    private readonly specs: Array<{ 
        /**
         * 路径表中的索引。
         */
        pathIndex: number; 
        /**
         * FIELDSETS 中的起始偏移。
         */
        fieldSetOffset: number; 
        /**
         * spec 类型码（6 为 prim、8 为 relationship 等）。
         */
        specType: number }>;
    /**
     * 值数据区域的结束偏移（首个分区或 TOC 的起点）。
     */
    private readonly valueRegionEnd: number;
    /**
     * 非致命解析限制信息。
     */
    public readonly limitations: string[] = [];

    /**
     * 解析 USDC 引导头、TOC 与全部结构分区，构造 Crate 读取器。
     *
     * @param bytes USDC 文件字节。
     * @param identifier 用于错误消息的文件标识符。
     */
    constructor(bytes: Uint8Array, identifier: string) {
        this.bytes = bytes;
        this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        if (bytes.length < BOOTSTRAP_SIZE) {
            throw new Error(`USDC 格式错误（${identifier}）：文件仅 ${bytes.length} 字节，小于 ${BOOTSTRAP_SIZE} 字节引导头。`);
        }
        if (bytes[0] !== 0x50 || bytes[1] !== 0x58 || bytes[2] !== 0x52 || bytes[3] !== 0x2d ||
            bytes[4] !== 0x55 || bytes[5] !== 0x53 || bytes[6] !== 0x44 || bytes[7] !== 0x43) {
            throw new Error(`USDC 格式错误（${identifier}）：缺少 PXR-USDC 魔数。`);
        }
        this.version = { major: bytes[8], minor: bytes[9], patch: bytes[10] };
        if (this.version.major !== 0 || this.version.minor < 4 || this.version.minor > 16) {
            throw new Error(
                `USDLoader: 不支持 USDC Crate 版本 ${this.version.major}.${this.version.minor}.${this.version.patch}` +
                `（${identifier}）；已实现 Crate 0.4.x–0.16.x（按版本特性解析数组 rank 与计数宽度、压缩数组、timecode、pathExpression、relocates、spline 与 arrayEdit）。`
            );
        }
        const tocOffset = safeNumber(this.readU64At(16), "USDC TOC 偏移");
        if (tocOffset < BOOTSTRAP_SIZE || tocOffset + 8 > bytes.length) {
            throw new Error(`USDC 格式错误（${identifier}）：TOC 偏移 ${tocOffset} 越界（文件长度 ${bytes.length}）。`);
        }
        const sectionCount = safeNumber(this.readU64At(tocOffset), "USDC TOC 分区数量");
        if (sectionCount > MAX_SECTIONS) {
            throw new RangeError(`USDC 格式错误（${identifier}）：TOC 分区数量 ${sectionCount} 超过上限 ${MAX_SECTIONS}。`);
        }
        let cursor = tocOffset + 8;
        if (cursor + sectionCount * TOC_RECORD_SIZE > bytes.length) {
            throw new Error(`USDC 格式错误（${identifier}）：TOC 记录被截断。`);
        }
        for (let i = 0; i < sectionCount; i++) {
            const recordStart = cursor;
            let end = recordStart;
            while (end < recordStart + 16 && bytes[end] !== 0) end++;
            const name = new TextDecoder("ascii").decode(bytes.subarray(recordStart, end));
            const offset = safeNumber(this.readU64At(cursor + 16), "USDC 分区偏移");
            const size = safeNumber(this.readU64At(cursor + 24), "USDC 分区大小");
            if (offset < BOOTSTRAP_SIZE || offset + size > bytes.length || size < 0) {
                throw new Error(`USDC 格式错误（${identifier}）：分区 ${name} 范围 [${offset}, ${offset + size}) 越界。`);
            }
            if (size > MAX_SECTION_BYTES) {
                throw new RangeError(`USDC 格式错误（${identifier}）：分区 ${name} 大小 ${size} 超过上限 ${MAX_SECTION_BYTES}。`);
            }
            this.sections.set(name, { offset, size });
            cursor += TOC_RECORD_SIZE;
        }
        let minSectionStart = tocOffset;
        for (const section of this.sections.values()) minSectionStart = Math.min(minSectionStart, section.offset);
        this.valueRegionEnd = minSectionStart;
        if (this.valueRegionEnd < BOOTSTRAP_SIZE) {
            throw new Error(`USDC 格式错误（${identifier}）：值数据区域非法。`);
        }
        this.tokens = this.readTokens(identifier);
        this.strings = this.readStrings(identifier);
        this.paths = this.readPaths(identifier);
        const fields = this.readFields(identifier);
        this.fieldNames = fields.names;
        this.fieldReps = fields.reps;
        this.fieldSets = this.readFieldSets(identifier);
        this.specs = this.readSpecs(identifier);
    }

    /**
     * 返回指定 TOC 分区的字节切片；缺失且为必需分区时抛出错误。
     *
     * @param name 分区名称（如 TOKENS、PATHS）。
     * @param identifier 文件标识符（用于错误消息）。
     * @param required 缺失时是否抛错（默认 true）。
     */
    private section(name: string, identifier: string, required = true): Uint8Array {
        const info = this.sections.get(name);
        if (!info) {
            if (required) throw new Error(`USDC 格式错误（${identifier}）：缺少 ${name} 分区。`);
            return new Uint8Array(0);
        }
        return this.bytes.subarray(info.offset, info.offset + info.size);
    }

    /**
     * 在给定字节切片上创建 DataView（尊重 byteOffset 与 byteLength）。
     *
     * @param data 字节切片。
     */
    private dataView(data: Uint8Array): DataView {
        return new DataView(data.buffer, data.byteOffset, data.byteLength);
    }

    /**
     * 从文件字节中读取指定偏移的小端 uint64。
     *
     * @param offset 文件内字节偏移。
     */
    private readU64At(offset: number): bigint {
        if (offset < 0 || offset + 8 > this.bytes.length) {
            throw new RangeError(`USDC: 读取 u64 越界，偏移 ${offset}（文件大小 ${this.bytes.length}）。`);
        }
        return this.view.getBigUint64(offset, true);
    }

    /**
     * 读取并解压 TOKENS 池（NUL 终止的 UTF-8 token）。
     *
     * @param identifier 文件标识符。
     */
    private readTokens(identifier: string): string[] {
        const section = this.section("TOKENS", identifier);
        if (section.length < 24) throw new Error(`USDC 格式错误（${identifier}）：TOKENS 头截断。`);
        const view = this.dataView(section);
        const count = safeNumber(view.getBigUint64(0, true), "TOKENS 数量");
        const uncompressedSize = safeNumber(view.getBigUint64(8, true), "TOKENS 解压大小");
        const compressedSize = safeNumber(view.getBigUint64(16, true), "TOKENS 压缩大小");
        if (count > MAX_TOKENS) throw new RangeError(`USDC 格式错误（${identifier}）：token 数量 ${count} 超过上限 ${MAX_TOKENS}。`);
        if (uncompressedSize > MAX_SECTION_BYTES) {
            throw new RangeError(`USDC 格式错误（${identifier}）：TOKENS 解压大小 ${uncompressedSize} 超过上限。`);
        }
        if (24 + compressedSize > section.length) {
            throw new Error(`USDC 格式错误（${identifier}）：TOKENS 压缩数据截断（需要 ${compressedSize}，仅剩 ${section.length - 24}）。`);
        }
        const blob = decompressCrateBuffer(section.subarray(24, 24 + compressedSize), {
            expectedSize: uncompressedSize,
            context: "TOKENS 区"
        });
        const tokens: string[] = [];
        const decoder = new TextDecoder("utf-8");
        let pos = 0;
        while (pos < blob.length && tokens.length < count) {
            let end = pos;
            while (end < blob.length && blob[end] !== 0) end++;
            if (end >= blob.length && tokens.length < count) {
                // USD 要求每个 token 都以 NUL 终止。
                break;
            }
            const tokenBytes = blob.subarray(pos, end);
            if (tokenBytes.length > MAX_STRING_BYTES) throw new RangeError("USDC TOKENS: 单个 token 超过长度限制。");
            tokens.push(decoder.decode(tokenBytes));
            pos = end + 1;
        }
        if (tokens.length !== count) {
            throw new Error(`USDC 格式错误（${identifier}）：TOKENS 头声明 ${count} 个，实际解析 ${tokens.length} 个（缺少 NUL 终止符或数量不符）。`);
        }
        return tokens;
    }

    /**
     * 读取 STRINGS 池并解引用为 token 字符串。
     *
     * @param identifier 文件标识符。
     */
    private readStrings(identifier: string): string[] {
        const section = this.section("STRINGS", identifier, false);
        if (section.length === 0) return [];
        if (section.length < 8) throw new Error(`USDC 格式错误（${identifier}）：STRINGS 头截断。`);
        const view = this.dataView(section);
        const count = safeNumber(view.getBigUint64(0, true), "STRINGS 数量");
        if (count > MAX_TOKENS) throw new RangeError(`USDC 格式错误（${identifier}）：STRINGS 数量 ${count} 超过上限。`);
        if (8 + count * 4 > section.length) {
            throw new Error(`USDC 格式错误（${identifier}）：STRINGS 索引数组截断。`);
        }
        const result: string[] = new Array(count);
        for (let i = 0; i < count; i++) {
            const tokenIndex = view.getUint32(8 + i * 4, true);
            const token = this.tokens[tokenIndex];
            if (token === undefined) {
                throw new RangeError(`USDC 格式错误（${identifier}）：STRINGS[${i}] 引用越界 token ${tokenIndex}（共 ${this.tokens.length} 个）。`);
            }
            result[i] = token;
        }
        return result;
    }

    /**
     * 从结构分区中读取“压缩长度前缀 + Crate 压缩块 + 整数编码流”的整数段。
     *
     * @param section 结构分区字节。
     * @param cursor 段在分区内的起始偏移。
     * @param count 要解码的整数个数。
     * @param identifier 文件标识符。
     * @param label 用于错误消息的段名称。
     */
    private readCompressedIntSegment(
        section: Uint8Array,
        cursor: number,
        count: number,
        identifier: string,
        label: string
    ): { 
        /**
         * 解码后的整数列表。
         */
        values: Int32Array; 
        /**
         * 读取结束后的游标位置。
         */
        cursor: number } {
        if (cursor + 8 > section.length) {
            throw new Error(`USDC 格式错误（${identifier}）：${label} 压缩大小前缀截断（偏移 ${cursor}）。`);
        }
        const view = this.dataView(section);
        const compressedSize = safeNumber(view.getBigUint64(cursor, true), `${label} 压缩大小`);
        const start = cursor + 8;
        if (start + compressedSize > section.length) {
            throw new Error(`USDC 格式错误（${identifier}）：${label} 压缩块截断（偏移 ${start}，需要 ${compressedSize}，仅剩 ${section.length - start}）。`);
        }
        const maxOutput = 4 + Math.ceil(count / 4) + count * 4 + 16;
        const decompressed = decompressCrateBuffer(section.subarray(start, start + compressedSize), {
            maxOutput,
            context: `${label} 压缩块`
        });
        const values = decodeIntCoded32(decompressed, count, label);
        return { values, cursor: start + compressedSize };
    }

    /**
     * 读取 FIELDS 分区：字段名索引与字段值表示。
     *
     * @param identifier 文件标识符。
     */
    private readFields(identifier: string): { 
        /**
         * 字段名索引数组（指向 TOKENS 池）。
         */
        names: Int32Array; 
        /**
         * 字段值表示（ValueRep）数组。
         */
        reps: BigUint64Array } {
        const section = this.section("FIELDS", identifier);
        if (section.length < 8) throw new Error(`USDC 格式错误（${identifier}）：FIELDS 头截断。`);
        const view = this.dataView(section);
        const count = safeNumber(view.getBigUint64(0, true), "FIELDS 数量");
        if (count > MAX_FIELDS) throw new RangeError(`USDC 格式错误（${identifier}）：字段数 ${count} 超过上限 ${MAX_FIELDS}。`);
        const namesResult = this.readCompressedIntSegment(section, 8, count, identifier, "FIELDS 名称");
        let cursor = namesResult.cursor;
        if (cursor + 8 > section.length) {
            throw new Error(`USDC 格式错误（${identifier}）：FIELDS 值表示压缩大小前缀截断。`);
        }
        const repsSize = safeNumber(view.getBigUint64(cursor, true), "FIELDS reps 压缩大小");
        cursor += 8;
        if (cursor + repsSize > section.length) {
            throw new Error(`USDC 格式错误（${identifier}）：FIELDS 值表示压缩块截断。`);
        }
        const repsBytes = decompressCrateBuffer(section.subarray(cursor, cursor + repsSize), {
            expectedSize: count * 8,
            context: "FIELDS 值表示"
        });
        const reps = new BigUint64Array(count);
        const repView = this.dataView(repsBytes);
        for (let i = 0; i < count; i++) reps[i] = repView.getBigUint64(i * 8, true);
        return { names: namesResult.values, reps };
    }

    /**
     * 读取 FIELDSETS 分区为展平的字段索引表。
     *
     * @param identifier 文件标识符。
     */
    private readFieldSets(identifier: string): Int32Array {
        const section = this.section("FIELDSETS", identifier);
        if (section.length < 8) throw new Error(`USDC 格式错误（${identifier}）：FIELDSETS 头截断。`);
        const view = this.dataView(section);
        const count = safeNumber(view.getBigUint64(0, true), "FIELDSETS 数量");
        if (count > MAX_FIELDS * 64) {
            throw new RangeError(`USDC 格式错误（${identifier}）：FIELDSETS 条目数 ${count} 超过安全上限。`);
        }
        const result = this.readCompressedIntSegment(section, 8, count, identifier, "FIELDSETS");
        if (result.cursor !== section.length) {
            throw new Error(`USDC 格式错误（${identifier}）：FIELDSETS 尾部存在 ${section.length - result.cursor} 字节残余。`);
        }
        return result.values;
    }

    /**
     * 读取 PATHS 分区并重建路径树，返回按槽位排列的路径表。
     *
     * @param identifier 文件标识符。
     */
    private readPaths(identifier: string): string[] {
        const section = this.section("PATHS", identifier);
        if (section.length < 16) throw new Error(`USDC 格式错误（${identifier}）：PATHS 头截断。`);
        const view = this.dataView(section);
        const tableSize = safeNumber(view.getBigUint64(0, true), "PATHS 表数量");
        const numPaths = safeNumber(view.getBigUint64(8, true), "PATHS 编码数量");
        // 路径表可以大于已编码的树节点数量
        //（例如内部引用目标路径可能占用表槽但不作为树条目输出），
        // 因此 tableSize >= numPaths 是合法的。
        if (numPaths > tableSize) {
            throw new Error(`USDC 格式错误（${identifier}）：PATHS 编码节点数 ${numPaths} 大于路径表大小 ${tableSize}。`);
        }
        if (tableSize > MAX_PATHS) throw new RangeError(`USDC 格式错误（${identifier}）：路径数 ${tableSize} 超过上限 ${MAX_PATHS}。`);
        const targets = this.readCompressedIntSegment(section, 16, numPaths, identifier, "PATHS 路径索引");
        const elementWords = this.readCompressedIntSegment(section, targets.cursor, numPaths, identifier, "PATHS 元素 token");
        const jumps = this.readCompressedIntSegment(section, elementWords.cursor, numPaths, identifier, "PATHS 跳转表");
        if (jumps.cursor !== section.length) {
            throw new Error(`USDC 格式错误（${identifier}）：PATHS 尾部存在 ${section.length - jumps.cursor} 字节残余。`);
        }
        const result: Array<string | undefined> = new Array(tableSize);
        if (numPaths === 0) return [];
        const visited = new Uint8Array(numPaths);
        const stack: Array<{ 
            /**
             * 树遍历栈帧中的节点索引。
             */
            index: number; 
            /**
             * 该节点的父路径（空字符串表示根）。
             */
            parent: string }> = [{ index: 0, parent: "" }];
        while (stack.length > 0) {
            const frame = stack.pop()!;
            let x = frame.index;
            let parent = frame.parent;
            while (true) {
                if (x < 0 || x >= numPaths) {
                    throw new Error(`USDC 格式错误（${identifier}）：PATHS 跳转目标 ${x} 越界（共 ${numPaths}）。`);
                }
                if (visited[x]) {
                    throw new Error(`USDC 格式错误（${identifier}）：PATHS 跳转表存在循环/重复访问（索引 ${x}）。`);
                }
                visited[x] = 1;
                const slot = targets.values[x];
                if (slot < 0 || slot >= tableSize) {
                    throw new Error(`USDC 格式错误（${identifier}）：PATHS 路径槽 ${slot} 越界（共 ${tableSize}）。`);
                }
                if (result[slot] !== undefined) {
                    throw new Error(`USDC 格式错误（${identifier}）：PATHS 路径槽 ${slot} 被重复填充。`);
                }
                let current: string;
                if (parent === "") {
                    current = "/";
                } else {
                    const word = elementWords.values[x];
                    const tokenIndex = Math.abs(word);
                    if (tokenIndex === 0 || tokenIndex >= this.tokens.length) {
                        throw new Error(`USDC 格式错误（${identifier}）：PATHS 元素 token ${tokenIndex} 越界（共 ${this.tokens.length}）。`);
                    }
                    const token = this.tokens[tokenIndex];
                    if (word < 0) {
                        // 负的元素 token 编码属性/关系路径元素
                        //（例如 /Prim.attr）。
                        current = parent === "/" ? `/.${token}` : `${parent}.${token}`;
                    } else if (token.startsWith("{") && token.endsWith("}")) {
                        // variant 选择路径元素（{set=variant}）直接
                        // 附着到所属 prim 路径，不添加命名空间
                        // 分隔符：/Root/Prim{look=hi}。
                        current = parent === "/" ? `/${token}` : `${parent}${token}`;
                    } else {
                        current = parent === "/" ? `/${token}` : `${parent}/${token}`;
                    }
                }
                result[slot] = current;
                const jump = jumps.values[x];
                if (jump === -2) break;
                if (jump === -1) {
                    parent = current;
                    x += 1;
                } else if (jump === 0) {
                    x += 1;
                } else if (jump > 0) {
                    const sibling = x + jump;
                    if (sibling >= numPaths) {
                        throw new Error(`USDC 格式错误（${identifier}）：PATHS 兄弟节点跳转越界（${x} + ${jump}）。`);
                    }
                    stack.push({ index: sibling, parent });
                    parent = current;
                    x += 1;
                } else {
                    throw new Error(`USDC 格式错误（${identifier}）：PATHS 非法跳转值 ${jump}（索引 ${x}）。`);
                }
            }
        }
        return result as string[];
    }

    /**
     * 读取 SPECS 分区，返回全部 spec 行的路径索引、字段集偏移与类型。
     *
     * @param identifier 文件标识符。
     */
    private readSpecs(identifier: string): Array<{ 
        /**
         * 路径表中的索引。
         */
        pathIndex: number; 
        /**
         * FIELDSETS 中的起始偏移。
         */
        fieldSetOffset: number; 
        /**
         * spec 类型码。
         */
        specType: number }> {
        const section = this.section("SPECS", identifier);
        if (section.length < 8) throw new Error(`USDC 格式错误（${identifier}）：SPECS 头截断。`);
        const view = this.dataView(section);
        const count = safeNumber(view.getBigUint64(0, true), "SPECS 数量");
        if (count > MAX_SPECS) throw new RangeError(`USDC 格式错误（${identifier}）：spec 数 ${count} 超过上限 ${MAX_SPECS}。`);
        const pathIndices = this.readCompressedIntSegment(section, 8, count, identifier, "SPECS 路径索引");
        const fieldSetOffsets = this.readCompressedIntSegment(section, pathIndices.cursor, count, identifier, "SPECS 字段集索引");
        const types = this.readCompressedIntSegment(section, fieldSetOffsets.cursor, count, identifier, "SPECS spec 类型");
        if (types.cursor !== section.length) {
            throw new Error(`USDC 格式错误（${identifier}）：SPECS 尾部存在 ${section.length - types.cursor} 字节残余。`);
        }
        const specs = new Array(count);
        for (let i = 0; i < count; i++) {
            const pathIndex = pathIndices.values[i];
            const fieldSetOffset = fieldSetOffsets.values[i];
            if (pathIndex < 0 || pathIndex >= this.paths.length) {
                throw new Error(`USDC 格式错误（${identifier}）：SPECS[${i}] pathIndex ${pathIndex} 越界。`);
            }
            if (fieldSetOffset < 0 || fieldSetOffset > this.fieldSets.length) {
                throw new Error(`USDC 格式错误（${identifier}）：SPECS[${i}] fieldSetOffset ${fieldSetOffset} 越界。`);
            }
            specs[i] = { pathIndex, fieldSetOffset, specType: types.values[i] };
        }
        return specs;
    }

    /**
     * 读取值数据区域中的字节切片，并校验范围。
     *
     * @param offset 值区域内的字节偏移。
     * @param length 切片长度。
     * @param context 用于错误定位的上下文。
     */
    private getSlice(offset: number, length: number, context: string): Uint8Array {
        if (!Number.isInteger(offset) || !Number.isInteger(length) || offset < BOOTSTRAP_SIZE || length < 0 ||
            offset + length > this.valueRegionEnd) {
            throw new RangeError(
                `USDC 数值越界（${context}）：读取 [${offset}, ${offset + length}) 超出值区域 [${BOOTSTRAP_SIZE}, ${this.valueRegionEnd})。`
            );
        }
        return this.bytes.subarray(offset, offset + length);
    }

    /**
     * 从值数据区域读取小端 uint64。
     *
     * @param offset 值区域内的字节偏移。
     * @param context 用于错误定位的上下文。
     */
    private readValueRegionU64(offset: number, context: string): bigint {
        const bytes = this.getSlice(offset, 8, context);
        return new DataView(bytes.buffer, bytes.byteOffset, 8).getBigUint64(0, true);
    }

    /**
     * 从值数据区域读取小端 int64。
     *
     * @param offset 值区域内的字节偏移。
     * @param context 用于错误定位的上下文。
     */
    private readValueRegionI64(offset: number, context: string): bigint {
        const bytes = this.getSlice(offset, 8, context);
        return new DataView(bytes.buffer, bytes.byteOffset, 8).getBigInt64(0, true);
    }

    /**
     * 从值数据区域读取 8 字节 ValueRep（按无符号整数读取）。
     *
     * @param offset 值区域内的字节偏移。
     * @param context 用于错误定位的上下文。
     */
    private readValueRegionRep(offset: number, context: string): bigint {
        return this.readValueRegionU64(offset, context);
    }

    /**
     * 读取 TOKENS 池中指定索引的 token，越界时抛出错误。
     *
     * @param index token 索引。
     * @param context 用于错误定位的上下文。
     */
    private tokenAt(index: number, context: string): string {
        const value = this.tokens[index];
        if (value === undefined) throw new RangeError(`USDC 数值错误（${context}）：token 索引 ${index} 越界（共 ${this.tokens.length}）。`);
        return value;
    }

    /**
     * 读取 STRINGS 池中指定索引的字符串，越界时抛出错误。
     *
     * @param index 字符串索引。
     * @param context 用于错误定位的上下文。
     */
    private stringAt(index: number, context: string): string {
        const value = this.strings[index];
        if (value === undefined) throw new RangeError(`USDC 数值错误（${context}）：string 索引 ${index} 越界（共 ${this.strings.length}）。`);
        return value;
    }

    /**
     * 读取路径表中指定索引的路径；未填充槽位返回空字符串（表示空的 SdfPath）。
     *
     * @param index 路径索引。
     * @param context 用于错误定位的上下文。
     */
    private pathAt(index: number, context: string): string {
        if (index < 0 || index >= this.paths.length) {
            throw new RangeError(`USDC 数值错误（${context}）：path 索引 ${index} 越界（共 ${this.paths.length}）。`);
        }
        // 未填充的路径表槽位表示空 SdfPath（用于
        // 以图层 defaultPrim 为目标的引用）。
        return this.paths[index] ?? "";
    }

    /**
     * 按 ValueRep 的类型码以及数组、内联、压缩、arrayEdit 标志分派解码值。
     *
     * @param rep 8 字节 ValueRep。
     * @param depth 当前递归深度。
     * @param context 用于错误定位的上下文。
     */
    private decodeAt(rep: bigint, depth: number, context: string): any {
        if (depth > MAX_VALUE_DEPTH) {
            throw new Error(`USDC 数值错误（${context}）：间接值嵌套超过 ${MAX_VALUE_DEPTH} 层（可能存在指针循环）。`);
        }
        const typeCode = Number((rep >> 48n) & 0xffn);
        const flagByte = Number((rep >> 56n) & 0xffn);
        const isArray = (flagByte & 0x80) !== 0;
        const isInline = (flagByte & 0x40) !== 0;
        const isCompressed = (flagByte & 0x20) !== 0;
        const isArrayEdit = (flagByte & 0x10) !== 0;
        const payload = rep & 0xffffffffffffn;
        const typeName = TYPE_NAMES[typeCode];
        if (!typeName) {
            throw new Error(
                `USDLoader: 不支持的 USDC Crate 值类型位型 typeCode=${typeCode}（0x${typeCode.toString(16)}，` +
                `flags=0x${flagByte.toString(16)}，${context}）。`
            );
        }
        if (isArray) {
            if (!ARRAY_SUPPORTED.has(typeCode) && !EXTENDED_ARRAY_SUPPORTED.has(typeCode)) {
                throw new Error(`USDLoader: 不支持的 USDC Crate 数组类型 ${typeName}（typeCode=${typeCode}，${context}）。`);
            }
            return this.decodeArray(typeCode, payload, isCompressed, context, depth);
        }
        if (isArrayEdit) {
            return this.decodeArrayEdit(typeCode, payload, context, depth);
        }
        if (isInline) return this.decodeInline(typeCode, payload, context);
        return this.decodeOffset(typeCode, payload, context, depth);
    }

    /**
     * 解码 Crate 的数组编辑值（VtArrayEdit 指令程序）。
     *
     * @param typeCode 数组元素类型码（当前未使用）。
     * @param payload 指向序列化数据的有效载荷。
     * @param context 用于错误定位的上下文。
     * @param depth 当前递归深度。
     */
    private decodeArrayEdit(typeCode: number, payload: bigint, context: string, depth: number): any {
        if (payload === 0n) {
            return { __usdArrayEdit: true, instructions: [] };
        }
        const off = safeNumber(payload, `${context} arrayEdit 偏移`);
        const valuesRep = this.readValueRegionRep(off, context);
        const indexesRep = this.readValueRegionRep(off + 8, context);
        this.getSlice(off + 16, 1, context); // 旧的 isDense 标志
        const values = this.decodeAt(valuesRep, depth + 1, `${context}.arrayEdit 值`);
        const indexes = this.decodeInt64ArrayBig(indexesRep, `${context}.arrayEdit 索引`);
        if (!Array.isArray(values)) {
            throw new Error(`USDC 数值错误（${context}）：arrayEdit 序列化数据不是数组。`);
        }
        const instructions: any[] = [];
        let cursor = 0;
        const normalizeInsertIndex = 
            /**
             * 把插入索引哨兵值（极小负数）规范化为 undefined（表示追加到末尾），其余保持原值。
             *
             * @param value 原始插入索引（bigint）。
             */
            (value: bigint): number | undefined => {
            const n = Number(value);
            if (n <= -9e18 || n === Number.MIN_SAFE_INTEGER) return undefined;
            return n;
        };
        while (cursor < indexes.length) {
            const raw = indexes[cursor++];
            const op = Number((raw >> 56n) & 0xffn);
            const count = Number(raw & ((1n << 56n) - 1n));
            const arity = op === 0 || op === 1 || op === 2 || op === 3 || op === 6 || op === 8 ? 2 : 1;
            for (let i = 0; i < count; i++) {
                if (cursor + arity > indexes.length) {
                    throw new Error(`USDC 数值错误（${context}）：arrayEdit 指令参数截断。`);
                }
                const a1 = indexes[cursor++];
                const a2 = arity > 1 ? indexes[cursor++] : undefined;
                const lit = 
                    /**
                     * 读取 arrayEdit 字面量表中指定索引对应的值。
                     *
                     * @param idx 字面量索引（bigint）。
                     */
                    (idx: bigint): any => {
                    const n = Number(idx);
                    if (n < 0 || n >= values.length) {
                        throw new Error(`USDC 数值错误（${context}）：arrayEdit 字面量索引 ${n} 越界（数量 ${values.length}）。`);
                    }
                    return values[n];
                };
                switch (op) {
                    case 0: instructions.push({ op: "write", value: lit(a1), index: Number(a2) }); break;
                    case 1: instructions.push({ op: "writeRef", index: Number(a1), toIndex: Number(a2) }); break;
                    case 2: {
                        const dst = normalizeInsertIndex(a2!);
                        instructions.push({ op: "insert", value: lit(a1), ...(dst !== undefined ? { index: dst } : {}) });
                        break;
                    }
                    case 3: {
                        const dst = normalizeInsertIndex(a2!);
                        instructions.push({ op: "insertRef", index: Number(a1), ...(dst !== undefined ? { toIndex: dst } : {}) });
                        break;
                    }
                    case 4: instructions.push({ op: "erase", index: Number(a1) }); break;
                    case 5: instructions.push({ op: "minsize", size: Number(a1) }); break;
                    case 6: instructions.push({ op: "minsizeFill", size: Number(a1), value: lit(a2!) }); break;
                    case 7: instructions.push({ op: "resize", size: Number(a1) }); break;
                    case 8: instructions.push({ op: "resizeFill", size: Number(a1), value: lit(a2!) }); break;
                    case 9: instructions.push({ op: "maxsize", size: Number(a1) }); break;
                    default:
                        throw new Error(`USDC 数值错误（${context}）：未知 arrayEdit 操作码 ${op}。`);
                }
            }
        }
        void typeCode;
        return { __usdArrayEdit: true, instructions };
    }

    /**
     * 解码 Crate 的 int64 数组值，返回 bigint 数组（兼容压缩编码）。
     *
     * @param rep 数组值的 ValueRep。
     * @param context 用于错误定位的上下文。
     */
    private decodeInt64ArrayBig(rep: bigint, context: string): bigint[] {
        const typeCode = Number((rep >> 48n) & 0xffn);
        if (typeCode !== VT.Int64) {
            throw new Error(`USDC 数值错误（${context}）：期望 int64[]，实际类型码 ${typeCode}。`);
        }
        const payload = rep & 0xffffffffffffn;
        if (payload === 0n) return [];
        const flagByte = Number((rep >> 56n) & 0xffn);
        const isCompressed = (flagByte & 0x20) !== 0;
        const off = safeNumber(payload, `${context} 偏移`);
        const minor = this.version.minor;
        let countOffset = off;
        if (minor < 5) countOffset = off + 4; // 跳过 rank
        let count: number;
        let dataOff: number;
        if (minor < 7) {
            const bytes = this.getSlice(countOffset, 4, context);
            count = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true);
            dataOff = countOffset + 4;
        } else {
            count = safeNumber(this.readValueRegionU64(countOffset, context), `${context} 数量`);
            dataOff = countOffset + 8;
        }
        this.checkCount(count, "int64[]", context);
        if (minor < 5 || !isCompressed || count < 16) {
            const bytes = this.getSlice(dataOff, count * 8, context);
            const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            const out: bigint[] = new Array(count);
            for (let i = 0; i < count; i++) out[i] = view.getBigInt64(i * 8, true);
            return out;
        }
        const compressedSize = safeNumber(this.readValueRegionU64(dataOff, context), `${context} 压缩大小`);
        const block = this.getSlice(dataOff + 8, compressedSize, context);
        const maxOutput = 8 + Math.ceil(count / 4) + count * 8 + 16;
        const data = decompressCrateBuffer(block, { maxOutput, context: `${context} 压缩数组` });
        if (data.length < 8) throw new Error(`USDC 数值错误（${context}）：int64 压缩流头截断。`);
        const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
        const commonDelta = view.getBigInt64(0, true);
        const controlBytes = Math.ceil(count / 4);
        if (8 + controlBytes > data.length) {
            throw new Error(`USDC 数值错误（${context}）：int64 压缩流控制字节截断。`);
        }
        const out: bigint[] = new Array(count);
        let payloadPos = 8 + controlBytes;
        let prev = 0n;
        for (let i = 0; i < count; i++) {
            const code = (data[8 + (i >> 2)] >> ((i & 3) * 2)) & 0x03;
            let delta: bigint;
            if (code === 0) delta = commonDelta;
            else if (code === 1) {
                if (payloadPos + 2 > data.length) throw new Error(`USDC 数值错误（${context}）：int64 压缩流截断。`);
                delta = BigInt(view.getInt16(payloadPos, true));
                payloadPos += 2;
            } else if (code === 2) {
                if (payloadPos + 4 > data.length) throw new Error(`USDC 数值错误（${context}）：int64 压缩流截断。`);
                delta = BigInt(view.getInt32(payloadPos, true));
                payloadPos += 4;
            } else {
                if (payloadPos + 8 > data.length) throw new Error(`USDC 数值错误（${context}）：int64 压缩流截断。`);
                delta = view.getBigInt64(payloadPos, true);
                payloadPos += 8;
            }
            // C++ 有符号 64 位算术在溢出时回绕；当值跨越 INT64_MIN
            //（例如数组编辑的 END_INDEX）时，OpenUSD 依赖这一行为。
            prev = BigInt.asIntN(64, prev + delta);
            out[i] = prev;
        }
        return out;
    }

    /**
     * 解码内联存储的小型值（直接编码在 ValueRep 的有效载荷中）。
     *
     * @param typeCode Crate 值类型码。
     * @param payload ValueRep 的低 48 位有效载荷。
     * @param context 用于错误定位的上下文。
     */
    private decodeInline(typeCode: number, payload: bigint, context: string): any {
        const p = Number(payload & 0xffffffffn);
        const low = p >>> 0;
        const bytes = new Uint8Array([p & 0xff, (p >>> 8) & 0xff, (p >>> 16) & 0xff, (p >>> 24) & 0xff]);
        const signedByte = 
            /**
             * 读取内联字节并符号扩展为 int8。
             *
             * @param index 字节索引（0–3）。
             */
            (index: number): number => (bytes[index] << 24) >> 24;
        switch (typeCode) {
            case VT.Bool: return p !== 0;
            case VT.UChar: return bytes[0];
            case VT.Int: return i32ToNumber(p);
            case VT.UInt: return u32ToNumber(p);
            case VT.Int64: return i32ToNumber(p);
            case VT.UInt64: return u32ToNumber(p);
            case VT.Half: return halfToNumber(p & 0xffff);
            case VT.Float: {
                const view = new DataView(new ArrayBuffer(4));
                view.setUint32(0, low, true);
                return view.getFloat32(0, true);
            }
            case VT.Double: {
                const view = new DataView(new ArrayBuffer(4));
                view.setUint32(0, low, true);
                return view.getFloat32(0, true);
            }
            case VT.String: return this.stringAt(u32ToNumber(p), context);
            case VT.Token: return this.tokenAt(u32ToNumber(p), context);
            case VT.Asset: return this.tokenAt(u32ToNumber(p), context);
            case VT.Specifier: {
                const names = ["def", "over", "class"];
                const name = names[p];
                if (name === undefined) throw new RangeError(`USDC 数值错误（${context}）：非法 Specifier 枚举 ${p}。`);
                return name;
            }
            case VT.Permission: return p === 0 ? "public" : p === 1 ? "private" : (() => {
                throw new RangeError(`USDC 数值错误（${context}）：非法 Permission 枚举 ${p}。`);
            })();
            case VT.Variability: return p === 0 ? "varying" : p === 1 ? "uniform" : p === 2 ? "uniform" : (() => {
                throw new RangeError(`USDC 数值错误（${context}）：非法 Variability 枚举 ${p}。`);
            })();
            case VT.Dictionary: return {};
            case VT.ValueBlock: return null;
            case VT.Half2: return [halfToNumber(p & 0xffff), halfToNumber((p >>> 16) & 0xffff)];
            case VT.Double2: case VT.Float2: case VT.Int2:
                return [signedByte(0), signedByte(1)];
            case VT.Double3: case VT.Float3: case VT.Half3: case VT.Int3:
                return [signedByte(0), signedByte(1), signedByte(2)];
            case VT.Double4: case VT.Float4: case VT.Half4: case VT.Int4:
                return [signedByte(0), signedByte(1), signedByte(2), signedByte(3)];
            case VT.Matrix2d: return [[signedByte(0), 0], [0, signedByte(1)]];
            case VT.Matrix3d: return [[signedByte(0), 0, 0], [0, signedByte(1), 0], [0, 0, signedByte(2)]];
            case VT.Matrix4d: return [[signedByte(0), 0, 0, 0], [0, signedByte(1), 0, 0], [0, 0, signedByte(2), 0], [0, 0, 0, signedByte(3)]];
            default:
                throw new Error(`USDLoader: 不支持的 USDC Crate 内联值位型 ${TYPE_NAMES[typeCode]}（${context}）。`);
        }
    }

    /**
     * 解码通过偏移引用存储在值数据区域中的值。
     *
     * @param typeCode Crate 值类型码。
     * @param payload ValueRep 的低 48 位有效载荷（偏移）。
     * @param context 用于错误定位的上下文。
     * @param depth 当前递归深度。
     */
    private decodeOffset(typeCode: number, payload: bigint, context: string, depth: number): any {
        const off = safeNumber(payload, `${context} 值偏移`);
        switch (typeCode) {
            case VT.Double: {
                const bytes = this.getSlice(off, 8, context);
                return new DataView(bytes.buffer, bytes.byteOffset, 8).getFloat64(0, true);
            }
            case VT.Int64: {
                const value = this.readValueRegionI64(off, context);
                return Number(value);
            }
            case VT.UInt64: {
                const value = this.readValueRegionU64(off, context);
                return Number(value);
            }
            case VT.Asset: return this.stringAt(off, context);
            case VT.Specifier: return this.decodeEnumScalar(off, "specifier", context);
            case VT.Permission: return this.decodeEnumScalar(off, "permission", context);
            case VT.Variability: return this.decodeEnumScalar(off, "variability", context);
            case VT.Matrix2d: case VT.Matrix3d: case VT.Matrix4d:
            case VT.Quatd: case VT.Quatf: case VT.Quath:
            case VT.Double2: case VT.Float2: case VT.Half2: case VT.Int2:
            case VT.Double3: case VT.Float3: case VT.Half3: case VT.Int3:
            case VT.Double4: case VT.Float4: case VT.Half4: case VT.Int4:
                return this.decodeFixedElement(typeCode, off, context);
            case VT.Dictionary: return this.decodeDictionarySpan(off, depth, context)[0];
            case VT.TokenListOp: case VT.StringListOp: case VT.PathListOp:
            case VT.ReferenceListOp: case VT.PayloadListOp:
            case VT.IntListOp: case VT.Int64ListOp: case VT.UIntListOp: case VT.UInt64ListOp:
                return this.decodeListOp(typeCode, off, depth, context);
            case VT.TokenVector: return this.decodeIndexVector(off, "token", context);
            case VT.StringVector: return this.decodeIndexVector(off, "string", context);
            case VT.PathVector: return this.decodeIndexVector(off, "path", context);
            case VT.DoubleVector: {
                const count = safeNumber(this.readValueRegionU64(off, context), `${context} DoubleVector 数量`);
                this.checkCount(count, "DoubleVector", context);
                const bytes = this.getSlice(off + 8, count * 8, context);
                const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
                const out = new Array(count);
                for (let i = 0; i < count; i++) out[i] = view.getFloat64(i * 8, true);
                return out;
            }
            case VT.LayerOffsetVector: {
                const count = safeNumber(this.readValueRegionU64(off, context), `${context} LayerOffsetVector 数量`);
                this.checkCount(count, "LayerOffsetVector", context);
                const bytes = this.getSlice(off + 8, count * 16, context);
                const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
                const out = new Array(count);
                for (let i = 0; i < count; i++) {
                    out[i] = [view.getFloat64(i * 16, true), view.getFloat64(i * 16 + 8, true)];
                }
                return out;
            }
            case VT.VariantSelectionMap: {
                const count = safeNumber(this.readValueRegionU64(off, context), `${context} VariantSelectionMap 数量`);
                this.checkCount(count, "VariantSelectionMap", context);
                const bytes = this.getSlice(off + 8, count * 8, context);
                const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
                const result: Record<string, string> = {};
                for (let i = 0; i < count; i++) {
                    const key = this.stringAt(view.getUint32(i * 8, true), context);
                    const value = this.stringAt(view.getUint32(i * 8 + 4, true), context);
                    result[key] = value;
                }
                return result;
            }
            case VT.TimeSamples: return this.decodeTimeSamples(off, depth, context);
            case VT.Payload: {
                const [reference] = this.decodeReferenceRecord(off, false, depth, context);
                return reference;
            }
            case VT.Value: {
                const inner = this.readValueRegionRep(off, context);
                return this.decodeAt(inner, depth + 1, context);
            }
            case VT.UnregisteredValue: {
                const rel = this.readValueRegionI64(off, context);
                const target = this.relativeOffset(off, rel, context);
                const inner = this.readValueRegionRep(target, context);
                return this.decodeAt(inner, depth + 1, context);
            }
            case VT.UnregisteredValueOp:
                throw new Error(`USDLoader: 不支持 USDC UnregisteredValueListOp 值（${context}）。`);
            case 58: {
                // Crate 0.11+：SdfRelocatesMap 是一个行外向量，
                // 元素为 (sourcePath, targetPath) 路径索引对。
                const count = safeNumber(this.readValueRegionU64(off, context), `${context} RelocatesMap 数量`);
                this.checkCount(count, "RelocatesMap", context);
                const bytes = this.getSlice(off + 8, count * 8, context);
                const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
                const out: Array<[string, string]> = new Array(count);
                for (let i = 0; i < count; i++) {
                    out[i] = [
                        this.pathAt(view.getUint32(i * 8, true), context),
                        this.pathAt(view.getUint32(i * 8 + 4, true), context)
                    ];
                }
                return out;
            }
            case VT.TimeCode:
            case VT.Duration: {
                const bytes = this.getSlice(off, 8, context);
                return new DataView(bytes.buffer, bytes.byteOffset, 8).getFloat64(0, true);
            }
            case VT.PathExpression:
            {
                const bytes = this.getSlice(off, 4, context);
                const idx = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true);
                return this.stringAt(idx, context);
            }
            case VT.Spline:
                return this.decodeSpline(off, depth, context);
            case VT.AnimationBlock:
                return null;
            case VT.ValueBlock:
                return null;
            default:
                throw new Error(`USDLoader: 不支持的 USDC Crate 值位型 ${TYPE_NAMES[typeCode]}（typeCode=${typeCode}，${context}）。`);
        }
    }

    /**
     * 校验数组或元素数量为不超过上限的非负整数。
     *
     * @param count 待校验的数量。
     * @param what 数量所属的类型名（用于错误消息）。
     * @param context 用于错误定位的上下文。
     */
    private checkCount(count: number, what: string, context: string): void {
        if (!Number.isInteger(count) || count < 0 || count > MAX_ARRAY_ITEMS) {
            throw new RangeError(`USDC 数值错误（${context}）：${what} 数量 ${count} 超过上限 ${MAX_ARRAY_ITEMS}。`);
        }
    }

    /**
     * 把相对偏移解析为值区域内的绝对偏移并校验越界。
     *
     * @param base 相对偏移的基准位置。
     * @param rel 相对偏移（有符号）。
     * @param context 用于错误定位的上下文。
     */
    private relativeOffset(base: number, rel: bigint, context: string): number {
        if (rel < BigInt(-Number.MAX_SAFE_INTEGER) || rel > BigInt(Number.MAX_SAFE_INTEGER)) {
            throw new RangeError(`USDC 数值错误（${context}）：相对偏移 ${rel} 超出安全范围。`);
        }
        const target = base + Number(rel);
        if (target < BOOTSTRAP_SIZE || target + 8 > this.valueRegionEnd) {
            throw new RangeError(`USDC 数值错误（${context}）：相对偏移 ${rel} 从 ${base} 指向越界位置 ${target}。`);
        }
        return target;
    }

    /**
     * 解码存储在值区域中的枚举标量（specifier/permission/variability）。
     *
     * @param off 值区域内的字节偏移。
     * @param kind 枚举种类。
     * @param context 用于错误定位的上下文。
     */
    private decodeEnumScalar(off: number, kind: "specifier" | "permission" | "variability", context: string): string {
        const bytes = this.getSlice(off, 4, context);
        const value = new DataView(bytes.buffer, bytes.byteOffset, 4).getInt32(0, true);
        if (kind === "specifier") {
            const names = ["def", "over", "class"];
            if (names[value] === undefined) throw new RangeError(`USDC 数值错误（${context}）：非法 specifier ${value}。`);
            return names[value];
        }
        if (kind === "permission") {
            if (value === 0) return "public";
            if (value === 1) return "private";
            throw new RangeError(`USDC 数值错误（${context}）：非法 permission ${value}。`);
        }
        if (value === 0) return "varying";
        if (value === 1 || value === 2) return "uniform";
        throw new RangeError(`USDC 数值错误（${context}）：非法 variability ${value}。`);
    }

    /**
     * 返回固定宽度值类型在 Crate 中的字节宽度；未知类型返回 0。
     *
     * @param typeCode Crate 值类型码。
     */
    private elementWidth(typeCode: number): number {
        switch (typeCode) {
            case VT.Bool: case VT.UChar: return 1;
            case VT.Half: return 2;
            case VT.Half2: return 4;
            case VT.Half3: return 6;
            case VT.Half4: return 8;
            case VT.Quath: return 8;
            case VT.Int: case VT.UInt: case VT.Float: case VT.String: case VT.Token: case VT.Asset: return 4;
            case VT.Int64: case VT.UInt64: case VT.Double: case VT.Float2: case VT.Int2:
            case VT.TimeCode: case VT.Duration: return 8;
            case VT.Float3: case VT.Int3: return 12;
            case VT.Quatf: case VT.Double2: case VT.Float4: case VT.Int4: return 16;
            case VT.Double3: return 24;
            case VT.Quatd: case VT.Double4: case VT.Matrix2d: return 32;
            case VT.Matrix3d: return 72;
            case VT.Matrix4d: return 128;
            default: return 0;
        }
    }

    /**
     * 解码固定宽度元素（标量、向量、四元数、矩阵）。
     *
     * @param typeCode Crate 值类型码。
     * @param off 元素在值区域内的字节偏移。
     * @param context 用于错误定位的上下文。
     */
    private decodeFixedElement(typeCode: number, off: number, context: string): any {
        const width = this.elementWidth(typeCode);
        if (!width) throw new Error(`USDLoader: 无法确定 USDC 类型 ${TYPE_NAMES[typeCode]} 的宽度（${context}）。`);
        const bytes = this.getSlice(off, width, context);
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        return this.decodeFixedElementFromView(typeCode, view, 0, context);
    }

    /**
     * 从已建立的 DataView 的指定偏移解码一个固定宽度元素。
     * 数组解码先对整个数组做一次范围校验，再逐元素调用本方法，
     * 避免为每个元素创建 getSlice 子视图和新的 DataView。
     *
     * @param typeCode Crate 值类型码。
     * @param view 覆盖整个值区域（或当前数组切片）的 DataView。
     * @param off 元素相对 view 起点的字节偏移。
     * @param context 用于错误定位的上下文。
     */
    private decodeFixedElementFromView(typeCode: number, view: DataView, off: number, context: string): any {
        switch (typeCode) {
            case VT.Bool: return view.getUint8(off) !== 0;
            case VT.UChar: return view.getUint8(off);
            case VT.Int: return view.getInt32(off, true);
            case VT.UInt: return view.getUint32(off, true);
            case VT.Int64: return Number(view.getBigInt64(off, true));
            case VT.UInt64: return Number(view.getBigUint64(off, true));
            case VT.Half: return halfToNumber(view.getUint16(off, true));
            case VT.Float: return view.getFloat32(off, true);
            case VT.Double: return view.getFloat64(off, true);
            case VT.TimeCode:
            case VT.Duration: return view.getFloat64(off, true);
            case VT.Int2: return [view.getInt32(off, true), view.getInt32(off + 4, true)];
            case VT.Int3: return [view.getInt32(off, true), view.getInt32(off + 4, true), view.getInt32(off + 8, true)];
            case VT.Int4: return [view.getInt32(off, true), view.getInt32(off + 4, true), view.getInt32(off + 8, true), view.getInt32(off + 12, true)];
            case VT.Float2: return [view.getFloat32(off, true), view.getFloat32(off + 4, true)];
            case VT.Float3: return [view.getFloat32(off, true), view.getFloat32(off + 4, true), view.getFloat32(off + 8, true)];
            case VT.Float4: return [view.getFloat32(off, true), view.getFloat32(off + 4, true), view.getFloat32(off + 8, true), view.getFloat32(off + 12, true)];
            case VT.Double2: return [view.getFloat64(off, true), view.getFloat64(off + 8, true)];
            case VT.Double3: return [view.getFloat64(off, true), view.getFloat64(off + 8, true), view.getFloat64(off + 16, true)];
            case VT.Double4: return [view.getFloat64(off, true), view.getFloat64(off + 8, true), view.getFloat64(off + 16, true), view.getFloat64(off + 24, true)];
            case VT.Half2: return [halfToNumber(view.getUint16(off, true)), halfToNumber(view.getUint16(off + 2, true))];
            case VT.Half3: return [halfToNumber(view.getUint16(off, true)), halfToNumber(view.getUint16(off + 2, true)), halfToNumber(view.getUint16(off + 4, true))];
            case VT.Half4: return [halfToNumber(view.getUint16(off, true)), halfToNumber(view.getUint16(off + 2, true)), halfToNumber(view.getUint16(off + 4, true)), halfToNumber(view.getUint16(off + 6, true))];
            case VT.Quatd: return [view.getFloat64(off + 24, true), view.getFloat64(off, true), view.getFloat64(off + 8, true), view.getFloat64(off + 16, true)];
            case VT.Quatf: return [view.getFloat32(off + 12, true), view.getFloat32(off, true), view.getFloat32(off + 4, true), view.getFloat32(off + 8, true)];
            case VT.Quath: return [halfToNumber(view.getUint16(off + 6, true)), halfToNumber(view.getUint16(off, true)), halfToNumber(view.getUint16(off + 2, true)), halfToNumber(view.getUint16(off + 4, true))];
            case VT.Matrix2d: return [
                [view.getFloat64(off, true), view.getFloat64(off + 8, true)],
                [view.getFloat64(off + 16, true), view.getFloat64(off + 24, true)]
            ];
            case VT.Matrix3d: {
                const rows: number[][] = [];
                for (let r = 0; r < 3; r++) rows.push([0, 1, 2].map(c => view.getFloat64(off + (r * 3 + c) * 8, true)));
                return rows;
            }
            case VT.Matrix4d: {
                const rows: number[][] = [];
                for (let r = 0; r < 4; r++) rows.push([0, 1, 2, 3].map(c => view.getFloat64(off + (r * 4 + c) * 8, true)));
                return rows;
            }
            default:
                throw new Error(`USDLoader: 不支持的 USDC 固定元素类型 ${TYPE_NAMES[typeCode]}（${context}）。`);
        }
    }

    /**
     * 解码 Crate 的 Spline 值（v1/v2 二进制样条块、外推与可选的 customData）。
     *
     * @param off 样条记录在值区域内的偏移。
     * @param depth 当前递归深度。
     * @param context 用于错误定位的上下文。
     */
    private decodeSpline(off: number, depth: number, context: string): any {
        const length = safeNumber(this.readValueRegionU64(off, context), `${context} spline 二进制块长度`);
        if (length < 2 || length > MAX_SECTION_BYTES) {
            throw new Error(`USDC 数值错误（${context}）：spline 二进制块长度 ${length} 非法。`);
        }
        const blob = this.getSlice(off + 8, length, context);
        const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
        let cur = 0;
        const require = 
            /**
             * 确保样条 blob 中从当前游标起还有 `n` 个字节可读。
             *
             * @param n 需要的字节数。
             */
            (n: number): void => {
            if (cur + n > blob.length) {
                throw new Error(`USDC 数值错误（${context}）：spline 二进制块截断（需要 ${cur + n}，实际 ${blob.length}）。`);
            }
        };
        const u8 = 
            /**
             * 从样条 blob 读取一个 uint8。
             */
            (): number => { require(1); return blob[cur++]; };
        const u32 = 
            /**
             * 从样条 blob 读取一个小端 uint32。
             */
            (): number => { require(4); const v = view.getUint32(cur, true); cur += 4; return v; };
        const i32 = 
            /**
             * 从样条 blob 读取一个小端 int32。
             */
            (): number => { require(4); const v = view.getInt32(cur, true); cur += 4; return v; };
        const f64 = 
            /**
             * 从样条 blob 读取一个小端 float64。
             */
            (): number => { require(8); const v = view.getFloat64(cur, true); cur += 8; return v; };
        const f32 = 
            /**
             * 从样条 blob 读取一个小端 float32。
             */
            (): number => { require(4); const v = view.getFloat32(cur, true); cur += 4; return v; };
        const half = 
            /**
             * 从样条 blob 读取一个 float16 并转为数值。
             */
            (): number => { require(2); const v = view.getUint16(cur, true); cur += 2; return halfToNumber(v); };

        const header1 = u8();
        const version = header1 & 0x0f;
        const typeDescriptor = (header1 >> 4) & 0x03;
        const timeValued = (header1 & 0x40) !== 0;
        const curveType = (header1 & 0x80) !== 0 ? "hermite" : "bezier";
        if (version < 1 || version > 2) {
            throw new Error(
                `USDLoader: 不支持的 spline 二进制数据版本 ${version}（${context}）；当前支持版本 1/2（Crate 0.12–0.14）。`
            );
        }
        const header2 = u8();
        const extrapModes: Record<number, any> = {
            0: "none", 1: "held", 2: "linear", 3: "sloped",
            4: "loopRepeat", 5: "loopReset", 6: "loopOscillate"
        };
        const preMode = extrapModes[header2 & 0x07] ?? "held";
        const postMode = extrapModes[(header2 >> 3) & 0x07] ?? "held";
        const hasLoops = (header2 & 0x40) !== 0;
        const preExtrapolation: any = { mode: preMode };
        const postExtrapolation: any = { mode: postMode };
        if (preMode === "sloped") preExtrapolation.slope = f64();
        if (postMode === "sloped") postExtrapolation.slope = f64();
        let loopParams: any;
        if (hasLoops) {
            loopParams = {
                protoStart: f64(),
                protoEnd: f64(),
                numPreLoops: i32(),
                numPostLoops: i32(),
                valueOffset: f64()
            };
        }
        const readValue = 
            /**
             * 按样条的类型描述符读取一个节点值（float/double/half）。
             */
            (): number => {
            if (typeDescriptor === 2) return f32();
            if (typeDescriptor === 3) return half();
            return f64();
        };
        const isHermite = curveType === "hermite";
        const interpModes = ["none", "held", "linear", "curve"];
        const algorithmNames = ["none", "custom", "autoEase"];
        const knotCount = u32();
        this.checkCount(knotCount, "spline knots", context);
        const knots: any[] = [];
        for (let i = 0; i < knotCount; i++) {
            const flagByte = u8();
            const dualValued = (flagByte & 0x01) !== 0;
            const nextInterp = interpModes[(flagByte & 0x06) >> 1] ?? "none";
            const knotCurveType = (flagByte & 0x08) ? "hermite" : "bezier";
            const time = f64();
            const value = readValue();
            const knot: any = { time, value, nextInterp, curveType: knotCurveType };
            if (dualValued) {
                knot.preValue = readValue();
                knot.dualValued = true;
            }
            let preWidth: number | undefined;
            let postWidth: number | undefined;
            if (!isHermite) {
                preWidth = f64();
                postWidth = f64();
            }
            const preSlope = readValue();
            const postSlope = readValue();
            let preAlgorithm = "none";
            let postAlgorithm = "none";
            if (version > 1) {
                const algorithmByte = u8();
                preAlgorithm = algorithmNames[algorithmByte & 0x0f] ?? "none";
                postAlgorithm = algorithmNames[(algorithmByte >> 4) & 0x0f] ?? "none";
            }
            knot.preTangent = {
                width: preWidth ?? 0,
                slope: preSlope,
                algorithm: preAlgorithm
            };
            knot.postTangent = {
                width: postWidth ?? 0,
                slope: postSlope,
                algorithm: postAlgorithm
            };
            knots.push(knot);
        }
        knots.sort((a, b) => a.time - b.time);
        // 可选的 customData：unordered_map<double, VtDictionary>。
        const afterBlob = off + 8 + length;
        try {
            const mapCount = safeNumber(this.readValueRegionU64(afterBlob, context), `${context} spline customData 数量`);
            if (mapCount > 0) {
                let cursor = afterBlob + 8;
                for (let i = 0; i < mapCount; i++) {
                    const bytes = this.getSlice(cursor, 8, context);
                    const time = new DataView(bytes.buffer, bytes.byteOffset, 8).getFloat64(0, true);
                    cursor += 8;
                    const dictCount = safeNumber(this.readValueRegionU64(cursor, context), `${context} spline customData 字典条目数量`);
                    cursor += 8;
                    const dict: Record<string, any> = {};
                    for (let j = 0; j < dictCount; j++) {
                        const keyBytes = this.getSlice(cursor, 4, context);
                        const key = this.stringAt(new DataView(keyBytes.buffer, keyBytes.byteOffset, 4).getUint32(0, true), context);
                        cursor += 4;
                        const rep = this.readValueRegionRep(cursor, context);
                        cursor += 8;
                        dict[key] = this.decodeAt(rep, depth + 1, `${context}.customData.${key}`);
                    }
                    const knot = knots.find((k: any) => Math.abs(k.time - time) < 1e-9);
                    if (knot) knot.customData = { ...(knot.customData ?? {}), ...dict };
                }
            }
        } catch {
            // customData 是可选元数据；尾部映射格式错误
            // 不应使样条值本身失效。
        }
        return {
            __usdSpline: true,
            curveType,
            ...(timeValued ? { timeValued: true } : {}),
            preExtrapolation,
            postExtrapolation,
            ...(loopParams ? { loopParams } : {}),
            knots
        };
    }

    /**
     * 解码索引向量（TOKENS/STRINGS/PATHS 池索引数组）。
     *
     * @param off 向量在值区域内的字节偏移。
     * @param kind 池种类：token、string 或 path。
     * @param context 用于错误定位的上下文。
     */
    private decodeIndexVector(off: number, kind: "token" | "string" | "path", context: string): any[] {
        const count = safeNumber(this.readValueRegionU64(off, context), `${context} 索引向量数量`);
        this.checkCount(count, "索引向量", context);
        const bytes = this.getSlice(off + 8, count * 4, context);
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const out = new Array(count);
        for (let i = 0; i < count; i++) {
            const index = view.getUint32(i * 4, true);
            out[i] = kind === "token" ? this.tokenAt(index, context) : kind === "string" ? this.stringAt(index, context) : this.pathAt(index, context);
        }
        return out;
    }

    /**
     * 解码从给定偏移开始的 VtDictionary，并返回字典与结束游标。
     *
     * @param off 字典在值区域内的字节偏移。
     * @param depth 当前递归深度。
     * @param context 用于错误定位的上下文。
     */
    private decodeDictionarySpan(off: number, depth: number, context: string): [Record<string, any>, number] {
        const count = safeNumber(this.readValueRegionU64(off, context), `${context} 字典条目数量`);
        this.checkCount(count, "字典", context);
        const result: Record<string, any> = {};
        let cursor = off + 8;
        for (let i = 0; i < count; i++) {
            const head = this.getSlice(cursor, 12, context);
            const view = new DataView(head.buffer, head.byteOffset, 12);
            // VtDictionary 的 key 是 std::string，因此 4 字节 key 是
            // STRINGS 池索引（不是 TOKENS 池索引）。
            const key = this.stringAt(view.getUint32(0, true), context);
            const rel = view.getBigInt64(4, true);
            const relPos = cursor + 4;
            const target = this.relativeOffset(relPos, rel, context);
            const rep = this.readValueRegionRep(target, context);
            result[key] = this.decodeAt(rep, depth + 1, `${context}.${key}`);
            cursor = target + 8;
        }
        return [result, cursor];
    }

    /**
     * 解码 Crate 的引用记录（资产与路径索引、layer offset/scale 与可选 customData）。
     *
     * @param off 记录在值区域内的字节偏移。
     * @param withCustomData 是否在记录后附带 customData 字典。
     * @param depth 当前递归深度。
     * @param context 用于错误定位的上下文。
     */
    private decodeReferenceRecord(
        off: number,
        withCustomData: boolean,
        depth: number,
        context: string
    ): [CrateReferenceValue, number] {
        const head = this.getSlice(off, 24, context);
        const view = new DataView(head.buffer, head.byteOffset, 24);
        const assetIndex = view.getUint32(0, true);
        const pathIndex = view.getUint32(4, true);
        const layerOffset = view.getFloat64(8, true);
        const layerScale = view.getFloat64(16, true);
        const assetPath = assetIndex === 0 && this.strings.length === 0 ? "" : this.stringAt(assetIndex, context);
        const path = this.pathAt(pathIndex, context);
        let cursor = off + 24;
        if (withCustomData) {
            const [, end] = this.decodeDictionarySpan(cursor, depth + 1, context);
            cursor = end;
        }
        const reference: CrateReferenceValue = {
            kind: "reference",
            assetPath,
            primPath: path === "/" || path === "" ? undefined : path
        };
        if (layerOffset !== 0) reference.layerOffset = layerOffset;
        if (layerScale !== 1 && layerScale !== 0) reference.layerScale = layerScale;
        return [reference, cursor];
    }

    /**
     * 解码 Crate 的 list-op 值，按标志位读取各操作项列表。
     *
     * @param typeCode list-op 的类型码。
     * @param off list-op 在值区域内的字节偏移。
     * @param depth 当前递归深度。
     * @param context 用于错误定位的上下文。
     */
    private decodeListOp(typeCode: number, off: number, depth: number, context: string): CrateListOp {
        const header = this.getSlice(off, 1, context)[0];
        let cursor = off + 1;
        const op: CrateListOp = {
            kind: "listOp",
            listType: typeCode,
            hasExplicit: (header & 0x01) !== 0,
            explicit: [],
            added: [],
            prepended: [],
            appended: [],
            deleted: [],
            ordered: []
        };
        const decodeItems = 
            /**
             * 读取并解码一个 list-op 字段（数量前缀 + 对应类型的项）。
             *
             * @param fieldName 要解码的操作字段名。
             */
            (fieldName: "explicit" | "added" | "prepended" | "appended" | "deleted" | "ordered"): void => {
            const count = safeNumber(this.readValueRegionU64(cursor, context), `${context} list-op ${fieldName} 数量`);
            this.checkCount(count, "list-op", context);
            cursor += 8;
            const items: any[] = [];
            for (let i = 0; i < count; i++) {
                switch (typeCode) {
                    case VT.TokenListOp: {
                        const bytes = this.getSlice(cursor, 4, context);
                        items.push(this.tokenAt(new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true), context));
                        cursor += 4;
                        break;
                    }
                    case VT.StringListOp: {
                        const bytes = this.getSlice(cursor, 4, context);
                        items.push(this.stringAt(new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true), context));
                        cursor += 4;
                        break;
                    }
                    case VT.PathListOp: {
                        const bytes = this.getSlice(cursor, 4, context);
                        items.push(this.pathAt(new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true), context));
                        cursor += 4;
                        break;
                    }
                    case VT.IntListOp: case VT.UIntListOp: {
                        const bytes = this.getSlice(cursor, 4, context);
                        const v = new DataView(bytes.buffer, bytes.byteOffset, 4);
                        items.push(typeCode === VT.IntListOp ? v.getInt32(0, true) : v.getUint32(0, true));
                        cursor += 4;
                        break;
                    }
                    case VT.Int64ListOp: case VT.UInt64ListOp: {
                        const bytes = this.getSlice(cursor, 8, context);
                        const v = new DataView(bytes.buffer, bytes.byteOffset, 8);
                        items.push(Number(typeCode === VT.Int64ListOp ? v.getBigInt64(0, true) : v.getBigUint64(0, true)));
                        cursor += 8;
                        break;
                    }
                    case VT.ReferenceListOp: case VT.PayloadListOp: {
                        const [reference, next] = this.decodeReferenceRecord(cursor, typeCode === VT.ReferenceListOp, depth + 1, context);
                        items.push(reference);
                        cursor = next;
                        break;
                    }
                    default:
                        throw new Error(`USDLoader: 内部错误，不支持 ListOp 类型 ${typeCode}。`);
                }
            }
            op[fieldName] = items;
        };
        if (header & 0x02) decodeItems("explicit");
        if (header & 0x04) decodeItems("added");
        if (header & 0x20) decodeItems("prepended");
        if (header & 0x40) decodeItems("appended");
        if (header & 0x08) decodeItems("deleted");
        if (header & 0x10) decodeItems("ordered");
        return op;
    }

    /**
     * 解码 TimeSamples 值（时间码数组与对应值表示），并按时间排序。
     *
     * @param off 时间采样记录在值区域内的字节偏移。
     * @param depth 当前递归深度。
     * @param context 用于错误定位的上下文。
     */
    private decodeTimeSamples(off: number, depth: number, context: string): CrateTimeSamples {
        const timesRel = this.readValueRegionI64(off, context);
        const timesRepPos = this.relativeOffset(off, timesRel, context);
        const timesRep = this.readValueRegionRep(timesRepPos, context);
        const timesType = Number((timesRep >> 48n) & 0xffn);
        if (timesType !== VT.DoubleVector) {
            throw new Error(`USDC 数值错误（${context}）：TimeSamples 时间码类型码 ${timesType} 不是 DoubleVector(48)。`);
        }
        const times = this.decodeAt(timesRep, depth + 1, `${context}.timecodes`);
        if (!Array.isArray(times)) throw new Error(`USDC 数值错误（${context}）：TimeSamples 时间码不是数组。`);
        const valuesRelPos = timesRepPos + 8;
        const valuesRel = this.readValueRegionI64(valuesRelPos, context);
        const valuesPos = this.relativeOffset(valuesRelPos, valuesRel, context);
        const count = safeNumber(this.readValueRegionU64(valuesPos, context), `${context} TimeSamples 值数量`);
        this.checkCount(count, "TimeSamples 值", context);
        if (count !== times.length) {
            throw new Error(`USDC 数值错误（${context}）：TimeSamples 有 ${times.length} 个时间码但 ${count} 个值。`);
        }
        const repsBytes = this.getSlice(valuesPos + 8, count * 8, context);
        const view = new DataView(repsBytes.buffer, repsBytes.byteOffset, repsBytes.byteLength);
        const samples: UsdTimeSample[] = new Array(count);
        for (let i = 0; i < count; i++) {
            const rep = view.getBigUint64(i * 8, true);
            const time = Number(times[i]);
            if (!Number.isFinite(time)) throw new Error(`USDC 数值错误（${context}）：TimeSamples 时间码非有限 ${times[i]}。`);
            samples[i] = { time, value: this.decodeAt(rep, depth + 1, `${context}[${time}]`) };
        }
        samples.sort((a, b) => a.time - b.time);
        return { kind: "timeSamples", samples };
    }

    /**
     * 解码“压缩块 + 整数编码流”，按 32 位或 64 位变体返回数值数组。
     *
     * @param off 压缩流在值区域内的起始偏移。
     * @param count 元素数量。
     * @param context 用于错误定位的上下文。
     * @param bits64 是否使用 64 位整数编码。
     */
    private decodeCompressedIntStream(off: number, count: number, context: string, bits64: boolean): number[] {
        const compressedSize = safeNumber(this.readValueRegionU64(off, context), `${context} 压缩大小`);
        const block = this.getSlice(off + 8, compressedSize, context);
        const maxOutput = bits64
            ? 8 + Math.ceil(count / 4) + count * 8 + 16
            : 4 + Math.ceil(count / 4) + count * 4 + 16;
        const body = decompressCrateBuffer(block, { maxOutput, context: `${context} 压缩数组` });
        if (bits64) return Array.from(decodeIntCoded64(body, count, context));
        return Array.from(decodeIntCoded32(body, count, context));
    }

    /**
     * 解码压缩浮点数组（支持内联整数编码 `'i'` 与 LUT 索引编码 `'t'`）。
     *
     * @param typeCode 元素类型码（Half/Float/Double）。
     * @param dataOff 压缩数据在值区域内的起始偏移。
     * @param count 元素数量。
     * @param context 用于错误定位的上下文。
     */
    private decodeCompressedFloatArray(typeCode: number, dataOff: number, count: number, context: string): number[] {
        const code = this.getSlice(dataOff, 1, context)[0];
        if (code === 0x69) { // 'i'
            return this.decodeCompressedIntStream(dataOff + 1, count, context, false);
        }
        if (code === 0x74) { // 't'
            const lutCountBytes = this.getSlice(dataOff + 1, 4, context);
            const lutCount = new DataView(lutCountBytes.buffer, lutCountBytes.byteOffset, 4).getUint32(0, true);
            const width = this.elementWidth(typeCode);
            if (lutCount > MAX_ARRAY_ITEMS || lutCount * width > MAX_SECTION_BYTES) {
                throw new RangeError(`USDC 数值错误（${context}）：压缩浮点数组 LUT 大小 ${lutCount} 超限。`);
            }
            const lutBytes = this.getSlice(dataOff + 5, lutCount * width, context);
            const lutView = new DataView(lutBytes.buffer, lutBytes.byteOffset, lutBytes.byteLength);
            const lut = new Array<number>(lutCount);
            for (let i = 0; i < lutCount; i++) {
                if (typeCode === VT.Float) lut[i] = lutView.getFloat32(i * 4, true);
                else if (typeCode === VT.Double) lut[i] = lutView.getFloat64(i * 8, true);
                else lut[i] = halfToNumber(lutView.getUint16(i * 2, true));
            }
            const indices = this.decodeCompressedIntStream(dataOff + 5 + lutCount * width, count, context, false);
            const out = new Array<number>(count);
            for (let i = 0; i < count; i++) {
                const index = indices[i];
                if (index < 0 || index >= lutCount) {
                    throw new RangeError(`USDC 数值错误（${context}）：压缩浮点数组 LUT 索引 ${index} 越界（表大小 ${lutCount}）。`);
                }
                out[i] = lut[index];
            }
            return out;
        }
        throw new Error(
            `USDLoader: 不支持的 USDC 压缩浮点数组编码字符 0x${code.toString(16)}（${context}）；仅支持 'i' 与 't'。`
        );
    }

    /**
     * 解码 Crate 数组值（含压缩处理以及 Crate 0.4 与 0.7 的计数布局差异）。
     *
     * @param typeCode 数组元素类型码。
     * @param payload 数组的 ValueRep 有效载荷（偏移）。
     * @param isCompressed 值标志是否声明数组已压缩。
     * @param context 用于错误定位的上下文。
     * @param depth 当前递归深度。
     */
    private decodeArray(typeCode: number, payload: bigint, isCompressed: boolean, context: string, depth: number): any[] {
        if (payload === 0n) return [];
        const off = safeNumber(payload, `${context} 数组偏移`);
        const minor = this.version.minor;
        let countOffset = off;
        if (minor < 5) {
            const rankBytes = this.getSlice(off, 4, context);
            const rank = new DataView(rankBytes.buffer, rankBytes.byteOffset, 4).getUint32(0, true);
            if (rank > 8) {
                throw new Error(`USDC 数值错误（${context}）：Crate 0.${minor} 数组 rank 值 ${rank} 非法。`);
            }
            countOffset = off + 4;
        }
        let count: number;
        let dataOff: number;
        if (minor < 7) {
            const countBytes = this.getSlice(countOffset, 4, context);
            count = new DataView(countBytes.buffer, countBytes.byteOffset, 4).getUint32(0, true);
            dataOff = countOffset + 4;
        } else {
            count = safeNumber(this.readValueRegionU64(countOffset, context), `${context} 数组数量`);
            dataOff = countOffset + 8;
        }
        this.checkCount(count, "数组", context);
        const compressionSupported = typeCode === VT.Int || typeCode === VT.UInt ||
            typeCode === VT.Int64 || typeCode === VT.UInt64 ||
            typeCode === VT.Half || typeCode === VT.Float || typeCode === VT.Double;
        const canBeCompressed = compressionSupported && (
            (typeCode === VT.Half || typeCode === VT.Float || typeCode === VT.Double)
                ? minor >= 6
                : minor >= 5
        );
        if (isCompressed && canBeCompressed) {
            if (count < 16) {
                // 与 OpenUSD 的 MinCompressedArraySize 回退一致：即使写入方
                // 设置了压缩标志，小数组仍按原始形式存储。
                // 继续走下面的原始解码路径。
            } else if (typeCode === VT.Int) {
                return this.decodeCompressedIntStream(dataOff, count, context, false);
            } else if (typeCode === VT.UInt) {
                return this.decodeCompressedIntStream(dataOff, count, context, false).map(v => v >>> 0);
            } else if (typeCode === VT.Int64 || typeCode === VT.UInt64) {
                return this.decodeCompressedIntStream(dataOff, count, context, true);
            } else if (typeCode === VT.Half || typeCode === VT.Float || typeCode === VT.Double) {
                return this.decodeCompressedFloatArray(typeCode, dataOff, count, context);
            } else {
                throw new Error(
                    `USDLoader: 不支持的 USDC 压缩数组类型 ${TYPE_NAMES[typeCode]}（typeCode=${typeCode}，${context}）。`
                );
            }
        }
        const width = this.elementWidth(typeCode);
        if (!width) throw new Error(`USDLoader: 不支持的 USDC 数组元素类型 ${TYPE_NAMES[typeCode]}（${context}）。`);
        if (count * width > MAX_SECTION_BYTES) {
            throw new RangeError(`USDC 数值错误（${context}）：数组字节数 ${count * width} 超过安全上限。`);
        }
        // 先按原逻辑校验数组整体范围；随后直接复用主 DataView，
        // 用文件逻辑偏移 dataOff + i*width 读取，避免每元素建子视图。
        this.getSlice(dataOff, count * width, context);
        const view = this.view;
        const out = new Array(count);
        if (typeCode === VT.String) {
            for (let i = 0; i < count; i++) out[i] = this.stringAt(view.getUint32(dataOff + i * 4, true), context);
            return out;
        }
        if (typeCode === VT.Token) {
            for (let i = 0; i < count; i++) out[i] = this.tokenAt(view.getUint32(dataOff + i * 4, true), context);
            return out;
        }
        if (typeCode === VT.Asset) {
            for (let i = 0; i < count; i++) out[i] = this.stringAt(view.getUint32(dataOff + i * 4, true), context);
            return out;
        }
        const offBase = dataOff;
        switch (typeCode) {
            case VT.Bool: {
                const bytes = this.bytes;
                for (let i = 0; i < count; i++) out[i] = bytes[offBase + i] !== 0;
                return out;
            }
            case VT.UChar: {
                const bytes = this.bytes;
                for (let i = 0; i < count; i++) out[i] = bytes[offBase + i];
                return out;
            }
            case VT.Int: {
                for (let i = 0, o = offBase; i < count; i++, o += 4) out[i] = view.getInt32(o, true);
                return out;
            }
            case VT.UInt: {
                for (let i = 0, o = offBase; i < count; i++, o += 4) out[i] = view.getUint32(o, true);
                return out;
            }
            case VT.Int64: {
                for (let i = 0, o = offBase; i < count; i++, o += 8) out[i] = Number(view.getBigInt64(o, true));
                return out;
            }
            case VT.UInt64: {
                for (let i = 0, o = offBase; i < count; i++, o += 8) out[i] = Number(view.getBigUint64(o, true));
                return out;
            }
            case VT.Half: {
                for (let i = 0, o = offBase; i < count; i++, o += 2) out[i] = halfToNumber(view.getUint16(o, true));
                return out;
            }
            case VT.Float: {
                for (let i = 0, o = offBase; i < count; i++, o += 4) out[i] = view.getFloat32(o, true);
                return out;
            }
            case VT.Double:
            case VT.TimeCode:
            case VT.Duration: {
                for (let i = 0, o = offBase; i < count; i++, o += 8) out[i] = view.getFloat64(o, true);
                return out;
            }
            case VT.Float2: {
                for (let i = 0, o = offBase; i < count; i++, o += 8) out[i] = [view.getFloat32(o, true), view.getFloat32(o + 4, true)];
                return out;
            }
            case VT.Float3: {
                for (let i = 0, o = offBase; i < count; i++, o += 12) out[i] = [view.getFloat32(o, true), view.getFloat32(o + 4, true), view.getFloat32(o + 8, true)];
                return out;
            }
            case VT.Float4: {
                for (let i = 0, o = offBase; i < count; i++, o += 16) out[i] = [view.getFloat32(o, true), view.getFloat32(o + 4, true), view.getFloat32(o + 8, true), view.getFloat32(o + 12, true)];
                return out;
            }
            default: {
                for (let i = 0; i < count; i++) {
                    out[i] = this.decodeFixedElementFromView(typeCode, view, offBase + i * width, context);
                }
                return out;
            }
        }
    }

    /**
     * 读取字段表中指定字段的值表示并解码。
     *
     * @param fieldIndex FIELDS 表中的索引。
     * @param context 用于错误定位的上下文。
     */
    private getFieldValue(fieldIndex: number, context: string): any {
        const rep = this.fieldReps[fieldIndex];
        return this.decodeAt(rep, 0, context);
    }

    /**
     * 把 Crate list-op 解析为 list-op 字段的有效项（显式列表或 prepend/added/appended 并集）。
     *
     * @param value 解码得到的 Crate list-op。
     * @param context 用于错误定位的上下文。
     */
    private resolveFieldOps(value: any, context: string): any {
        if (!isListOp(value)) return value;
        const explicitAuthoritative = value.hasExplicit;
        const choose = 
            /**
             * 根据显式标记选择 list-op 的有效项：显式列表优先，否则按 prepend、add、append 顺序拼接。
             *
             * @param items 备选列表（当前实现未使用）。
             */
            (items: any[]): any[] => {
            if (explicitAuthoritative) return [...value.explicit];
            return [...value.prepended, ...value.added, ...value.appended];
        };
        switch (value.listType) {
            case VT.TokenListOp:
            case VT.StringListOp:
            case VT.PathListOp:
                return choose([]);
            case VT.IntListOp:
            case VT.Int64ListOp:
            case VT.UIntListOp:
            case VT.UInt64ListOp:
                return choose([]);
            case VT.ReferenceListOp:
            case VT.PayloadListOp:
                return choose([]).map((item: CrateReferenceValue) => ({
                    assetPath: item.assetPath ?? "",
                    primPath: item.primPath,
                    ...(item.layerOffset !== undefined ? { layerOffset: item.layerOffset } : {}),
                    ...(item.layerScale !== undefined ? { layerScale: item.layerScale } : {})
                } as UsdReference));
            default:
                throw new Error(`USDC 数值错误（${context}）：未知 ListOp 类型 ${value.listType}。`);
        }
    }

    /**
     * 把 Crate 列表项转换为共享的 UsdReference 结构（必要时递归转换）。
     *
     * @param fieldName 所属字段名（references/payload 等）。
     * @param item 原始列表项。
     */
    private convertCrateListItem(fieldName: string, item: any): any {
        if ((fieldName === "references" || fieldName === "payload") &&
            item && typeof item === "object" && item.kind === "reference") {
            const ref = item as CrateReferenceValue;
            return {
                assetPath: ref.assetPath ?? "",
                ...(ref.primPath !== undefined ? { primPath: ref.primPath } : {}),
                ...(ref.layerOffset !== undefined ? { layerOffset: ref.layerOffset } : {}),
                ...(ref.layerScale !== undefined ? { layerScale: ref.layerScale } : {}),
                ...(ref.customData !== undefined ? { customData: ref.customData } : {})
            } as UsdReference;
        }
        if (item && typeof item === "object" && item.kind === "reference") {
            return this.convertCrateListItem("references", item);
        }
        return item;
    }

    /**
     * 把 Crate list-op 转换为 UsdListOp（保留显式、add/prepend/append/delete/reorder 各字段）。
     *
     * @param fieldName 字段名。
     * @param raw Crate list-op。
     */
    private crateListOpToUsd(fieldName: string, raw: CrateListOp): UsdListOp {
        const convert = 
            /**
             * 转换 list-op 的各项。
             *
             * @param items 原始项列表。
             */
            (items: any[]): any[] => items.map(item => this.convertCrateListItem(fieldName, item));
        const op: UsdListOp = {};
        if (raw.hasExplicit) {
            op.isExplicit = true;
            op.explicit = convert(raw.explicit);
        }
        if (raw.added.length > 0) op.added = convert(raw.added);
        if (raw.prepended.length > 0) op.prepended = convert(raw.prepended);
        if (raw.appended.length > 0) op.appended = convert(raw.appended);
        if (raw.deleted.length > 0) op.deleted = convert(raw.deleted);
        if (raw.ordered.length > 0) op.ordered = convert(raw.ordered);
        return op;
    }

    /**
     * 规范化字段值：时间采样取样本数组，list-op 解析为有效项，引用转为 UsdReference。
     *
     * @param fieldName 字段名。
     * @param raw 解码得到的原始值。
     * @param context 用于错误定位的上下文。
     */
    private normalizeFieldValue(fieldName: string, raw: any, context: string): any {
        if (isTimeSamples(raw)) return raw.samples;
        if (isListOp(raw)) {
            const resolved = this.resolveFieldOps(raw, context);
            if (fieldName === "subLayers") {
                // Crate 把 subLayers 编码为 (asset, offsets?) 向量——
                // 由专用读取器处理（若存在）。
                return resolved;
            }
            return resolved;
        }
        if (raw && typeof raw === "object" && raw.kind === "reference") {
            const ref = raw as CrateReferenceValue;
            return {
                assetPath: ref.assetPath ?? "",
                primPath: ref.primPath,
                ...(ref.layerOffset !== undefined ? { layerOffset: ref.layerOffset } : {}),
                ...(ref.layerScale !== undefined ? { layerScale: ref.layerScale } : {})
            } as UsdReference;
        }
        return raw;
    }

    /**
     * 从 FIELDSETS 的起始偏移展开字段索引集合（直到 -1 终止）。
     *
     * @param start 字段集在 FIELDSETS 中的起始偏移。
     * @param context 用于错误定位的上下文。
     */
    private expandFieldSet(start: number, context: string): number[] {
        const result: number[] = [];
        if (start === this.fieldSets.length) return result;
        let cursor = start;
        while (cursor < this.fieldSets.length) {
            const value = this.fieldSets[cursor++];
            if (value === -1) break;
            if (value < 0 || value >= this.fieldNames.length) {
                throw new Error(`USDC 格式错误（${context}）：FIELDSETS 引用越界字段索引 ${value}（字段数 ${this.fieldNames.length}）。`);
            }
            result.push(value);
        }
        return result;
    }

    /**
     * 由已解析的分区构建 UsdLayer：命名 prim、属性、variant 与图层元数据。
     *
     * @param identifier 文件标识符。
     */
    public buildLayer(identifier: string): UsdLayer {
        const layerMeta: Record<string, any> = {};
        const primSpecsByPath = new Map<string, UsdPrimSpec>();
        const primPaths: string[] = [];
        const propertyRows: Array<{ 
            /**
             * 该字段所属 spec 的路径。
             */
            specPath: string; 
            /**
             * 对应的 spec 行。
             */
            spec: UsdSpec }> = [];
        const variantSetRows: SpecRow[] = [];
        const variantRows: SpecRow[] = [];
        const limitations: string[] = [...this.limitations];
        for (let si = 0; si < this.specs.length; si++) {
            const row = this.specs[si];
            const specPath = this.paths[row.pathIndex];
            if (!specPath || !specPath.startsWith("/")) {
                throw new Error(`USDC 格式错误（${identifier}）：spec[${si}] 引用未填充/非法路径槽 ${row.pathIndex}。`);
            }
            const fieldIndices = this.expandFieldSet(row.fieldSetOffset, `spec ${specPath}`);
            const fields = new Map<string, any>();
            const fieldOps = new Map<string, UsdListOp>();
            for (const fi of fieldIndices) {
                const nameIndex = this.fieldNames[fi];
                const name = this.tokenAt(nameIndex, `FIELDS[${fi}] name`);
                const fieldContext = `${specPath} 字段 ${name}`;
                let raw: any;
                try {
                    raw = this.getFieldValue(fi, fieldContext);
                } catch (error) {
                    if (error instanceof Error && error.message.startsWith("USDLoader:")) throw error;
                    throw new Error(`${error instanceof Error ? error.message : String(error)}（${fieldContext}）`);
                }
                if (isListOp(raw)) {
                    const op = this.crateListOpToUsd(name, raw);
                    fieldOps.set(name, op);
                    fields.set(name, applyListOp(op, []));
                } else {
                    fields.set(name, this.normalizeFieldValue(name, raw, fieldContext));
                }
            }
            const spec: SpecRow = { path: specPath, row, fields, fieldOps, index: si };
            if (specPath === "/") {
                this.fillLayerMetadata(layerMeta, fields, specPath);
                continue;
            }
            if (row.specType === 6) {
                // prim 规格（prim spec）。
                const prim = this.makePrimSpec(spec, limitations);
                primSpecsByPath.set(specPath, prim);
                primPaths.push(specPath);
            } else if (row.specType === 1 || row.specType === 8) {
                propertyRows.push({ specPath, spec });
            } else if (row.specType === 7) {
                this.fillLayerMetadata(layerMeta, fields, specPath);
            } else if (row.specType === 10) {
                // variant 定义体（/Prim{set=variant}）。
                variantRows.push(spec);
            } else if (row.specType === 11) {
                // variantSet 定义（/Prim{set=}），列出各 variant。
                variantSetRows.push(spec);
            } else {
                // 关系目标、连接与 modifier/其他 spec 种类
                // 无法直接表示在紧凑图层模型中；
                // 记录限制说明而不是直接失败。
                if (![2, 3, 4, 5, 9].includes(row.specType)) {
                    limitations.push(`未识别的 USDC specType ${row.specType} @ ${specPath}`);
                }
            }
        }

        interface VariantSelector { 
            /**
             * variantSet 名称。
             */
            setName: string; 
            /**
             * variant 名称（空字符串表示 variantSet 定义）。
             */
            variantName: string }
        const parseVariantPath = 
            /**
             * 解析含 `{set=variant}` 选择器的路径，返回基路径与选择器列表。
             *
             * @param path 原始路径。
             */
            (
            path: string
        ): { 
            /**
             * 去掉 variant 选择器后的 prim 路径。
             */
            basePath: string; 
            /**
             * 解析出的 variant 选择器列表。
             */
            selectors: VariantSelector[] } | undefined => {
            const first = path.indexOf("{");
            if (first < 0) return { basePath: path, selectors: [] };
            const basePath = path.slice(0, first);
            if (!basePath.startsWith("/")) return undefined;
            const selectors: VariantSelector[] = [];
            let pos = first;
            while (pos < path.length) {
                if (path[pos] !== "{") return undefined;
                const close = path.indexOf("}", pos + 1);
                if (close < 0) return undefined;
                const content = path.slice(pos + 1, close);
                const eq = content.indexOf("=");
                if (eq <= 0) return undefined;
                selectors.push({
                    setName: content.slice(0, eq),
                    variantName: content.slice(eq + 1)
                });
                pos = close + 1;
            }
            return { basePath, selectors };
        };
        const emptyVariantBody = 
            /**
             * 创建一个空的 variant body（空元数据、属性表与子 prim 列表）。
             */
            (): UsdVariantBody => ({ metadata: {}, properties: {}, children: [] });
        const variantBodyByPath = new Map<string, UsdVariantBody>();
        const getOrCreateVariantContainer = 
            /**
             * 在所属 prim 上沿选择器链路取得或创建 variant 容器（setName → variantName → body → 嵌套 variantSets）。
             *
             * @param owner 所属 prim spec。
             * @param selectors variant 选择器列表。
             */
            (
            owner: UsdPrimSpec,
            selectors: VariantSelector[]
        ): Record<string, Record<string, UsdVariantBody>> | undefined => {
            let container: Record<string, Record<string, UsdVariantBody>> = owner.variantSets ?? (owner.variantSets = {});
            for (const sel of selectors) {
                if (!sel.variantName) return undefined;
                const variantMap = container[sel.setName] ?? (container[sel.setName] = {});
                const body = variantMap[sel.variantName] ?? (variantMap[sel.variantName] = emptyVariantBody());
                container = body.variantSets ?? (body.variantSets = {});
            }
            return container;
        };
        const getOrCreateVariantBody = 
            /**
             * 按 variant 路径取得或创建 variant body（必要时报告限制）。
             *
             * @param path variant 路径。
             */
            (path: string): UsdVariantBody | undefined => {
            const existing = variantBodyByPath.get(path);
            if (existing) return existing;
            const parsed = parseVariantPath(path);
            if (!parsed || parsed.selectors.length === 0) {
                limitations.push(`无法解析 USDC variant 路径 "${path}"`);
                return undefined;
            }
            const owner = primSpecsByPath.get(parsed.basePath);
            if (!owner) {
                limitations.push(`variant ${path} 的所属 prim ${parsed.basePath} 缺少 prim spec，已忽略`);
                return undefined;
            }
            let container: Record<string, Record<string, UsdVariantBody>> = owner.variantSets ?? (owner.variantSets = {});
            let body: UsdVariantBody | undefined;
            for (const sel of parsed.selectors) {
                if (!sel.variantName) return undefined;
                const variantMap = container[sel.setName] ?? (container[sel.setName] = {});
                body = variantMap[sel.variantName] ?? (variantMap[sel.variantName] = emptyVariantBody());
                container = body.variantSets ?? (body.variantSets = {});
            }
            if (body) variantBodyByPath.set(path, body);
            return body;
        };
        // 先构建 variantSet 与 variant body，再挂接 prim 与属性。
        for (const spec of variantSetRows) {
            const parsed = parseVariantPath(spec.path);
            const last = parsed?.selectors[parsed.selectors.length - 1];
            if (!parsed || !last || last.variantName !== "") {
                limitations.push(`USDC variantSet spec 路径非法 ${spec.path}`);
                continue;
            }
            const owner = primSpecsByPath.get(parsed.basePath);
            if (!owner) {
                limitations.push(`variantSet ${last.setName} 的所属 prim ${parsed.basePath} 缺少 prim spec，已忽略`);
                continue;
            }
            const container = getOrCreateVariantContainer(owner, parsed.selectors.slice(0, -1));
            if (!container) {
                limitations.push(`USDC variantSet 嵌套链路非法 ${spec.path}`);
                continue;
            }
            const variantMap = container[last.setName] ?? (container[last.setName] = {});
            const rawChildren = spec.fields.get("variantChildren");
            const names = Array.isArray(rawChildren) ? rawChildren.map(String) : Object.keys(variantMap);
            const selectionPrefix = spec.path.slice(0, spec.path.lastIndexOf("{"));
            for (const name of names) {
                const body = variantMap[name] ?? (variantMap[name] = emptyVariantBody());
                variantBodyByPath.set(`${selectionPrefix}{${last.setName}=${name}}`, body);
            }
        }
        for (const spec of variantRows) {
            const body = getOrCreateVariantBody(spec.path);
            if (!body) continue;
            for (const [key, value] of spec.fields) {
                if (["primChildren", "properties", "variantChildren",
                    "variantSetNames", "variantSetChildren", "specifier", "typeName"].includes(key)) continue;
                if (key === "documentation") body.metadata.doc = value;
                else if (key === "variants" || key === "variantSelection") body.metadata.variants = value;
                else body.metadata[key] = value;
            }
        }

        // 按路径深度顺序把 prim 挂到父级。写在 variant 选择
        // 内的 prim 会挂到该 variant body 的 children。
        primPaths.sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
        const roots: UsdPrimSpec[] = [];
        for (const path of primPaths) {
            const prim = primSpecsByPath.get(path)!;
            const parentPath = path.slice(0, path.lastIndexOf("/")) || "/";
            if (parentPath === "/") roots.push(prim);
            else {
                const parent = primSpecsByPath.get(parentPath);
                if (parent) parent.children.push(prim);
                else {
                    const variantParent = variantBodyByPath.get(parentPath) ??
                        (parentPath.includes("{") ? getOrCreateVariantBody(parentPath) : undefined);
                    if (variantParent) variantParent.children.push(prim);
                    else {
                        limitations.push(`prim ${path} 的父路径 ${parentPath} 缺少 prim spec，已作为根保留`);
                        roots.push(prim);
                    }
                }
            }
        }
        // 把属性 spec 挂到所属 prim 或 variant body。
        for (const { specPath, spec } of propertyRows) {
            const dot = specPath.lastIndexOf(".");
            const slash = specPath.lastIndexOf("/");
            if (dot <= slash) {
                limitations.push(`无法归属的 property spec ${specPath}`);
                continue;
            }
            const primPath = specPath.slice(0, dot);
            const propName = specPath.slice(dot + 1);
            const prim = primSpecsByPath.get(primPath);
            const variantBody = prim ? undefined : (variantBodyByPath.get(primPath) ??
                (primPath.includes("{") ? getOrCreateVariantBody(primPath) : undefined));
            if (!prim && !variantBody) {
                limitations.push(`property ${specPath} 的 prim ${primPath} 不存在，已忽略`);
                continue;
            }
            const prop = this.makePropertySpec(propName, spec, limitations);
            const targetProperties = prim ? prim.properties : variantBody!.properties;
            const existing = targetProperties[propName];
            if (existing) {
                // 合并字段（例如 relationship 目标与 connection）。
                if (prop.hasValue) { existing.value = prop.value; existing.hasValue = true; }
                if (prop.timeSamples) existing.timeSamples = prop.timeSamples;
                if (prop.connections) existing.connections = prop.connections;
                Object.assign(existing.metadata, prop.metadata);
            } else {
                targetProperties[propName] = prop;
            }
        }
        const normalizedMeta = this.finalizeLayerMetadata(layerMeta, limitations);
        return {
            encoding: "usdc",
            identifier,
            metadata: normalizedMeta,
            prims: roots,
            version: `${this.version.major}.${this.version.minor}.${this.version.patch}`,
            limitations
        };
    }

    /**
     * 把图层级 spec 字段写入元数据字典（跳过 prim 与结构字段以及 list-op）。
     *
     * @param target 目标元数据字典。
     * @param fields 字段表。
     * @param specPath 该 spec 的路径（当前未使用）。
     */
    private fillLayerMetadata(target: Record<string, any>, fields: Map<string, any>, specPath: string): void {
        for (const [name, value] of fields) {
            if (["primChildren", "propertyChildren", "name", "specifier", "typeName"].includes(name)) continue;
            if (value && typeof value === "object" && (value.kind === "timeSamples" || value.kind === "listOp")) continue;
            if (name === "documentation" && !("doc" in target)) target.doc = value;
            else if (name === "customLayerData") target.customLayerData = value;
            else if (name === "inheritPaths") target.inherits = value;
            else if (name === "variants" && value && typeof value === "object") target.variants = value;
            else if (name === "layerRelocates" || name === "relocates") target.relocates = value;
            else if (name === "subLayers") {
                // 仅有 LayerOffsetVector 或图层偏移列表时缺少资产名；
                // OpenUSD 在某些版本中也会把 `subLayers` 写成
                // (asset 字符串, offsets) 向量。无法解释时
                // 保留原始值。
                target.subLayers = value;
            } else {
                target[name] = value;
            }
        }
        void specPath;
    }

    /**
     * 完成图层元数据规范化：relocates 映射、subLayers 条目与并行的 subLayerOffsets。
     *
     * @param metadata 原始图层元数据。
     * @param limitations 收集限制信息的数组。
     */
    private finalizeLayerMetadata(metadata: Record<string, any>, limitations: string[]): Record<string, any> {
        const out = { ...metadata };
        const rawSubLayerOffsets = out.subLayerOffsets;
        delete out.subLayerOffsets;
        if (Array.isArray(out.relocates)) {
            const relocates: Record<string, string> = {};
            for (const entry of out.relocates) {
                if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "string") {
                    relocates[entry[0]] = entry[1];
                }
            }
            out.relocates = relocates;
        }
        if (out.subLayers && !Array.isArray(out.subLayers)) out.subLayers = [out.subLayers];
        if (Array.isArray(out.subLayers)) {
            const normalized: any[] = [];
            for (let i = 0; i < out.subLayers.length; i++) {
                const entry = out.subLayers[i];
                let normalizedEntry: any;
                if (typeof entry === "string") normalizedEntry = { assetPath: entry };
                else if (entry && typeof entry === "object" && typeof entry.assetPath === "string") normalizedEntry = { ...entry };
                else if (Array.isArray(entry) && typeof entry[0] === "string") {
                    normalizedEntry = { assetPath: entry[0] };
                    if (typeof entry[1] === "number") normalizedEntry.layerOffset = entry[1];
                    if (typeof entry[2] === "number") normalizedEntry.layerScale = entry[2];
                } else {
                    limitations.push("不支持的 USDC subLayers 条目，已保留原始字段但未加载子层");
                    continue;
                }
                // Crate 把图层偏移存放在并行的 `subLayerOffsets` 数组中
                //（[offset, scale] 对的 LayerOffsetVector）。
                if (Array.isArray(rawSubLayerOffsets) &&
                    rawSubLayerOffsets.length === out.subLayers.length * 2 &&
                    rawSubLayerOffsets.every((value: any) => typeof value === "number")) {
                    const flatOffset = rawSubLayerOffsets[i * 2];
                    const flatScale = rawSubLayerOffsets[i * 2 + 1];
                    if (Number.isFinite(flatOffset)) normalizedEntry.layerOffset = flatOffset;
                    if (Number.isFinite(flatScale)) normalizedEntry.layerScale = flatScale;
                } else if (Array.isArray(rawSubLayerOffsets) && i < rawSubLayerOffsets.length) {
                    const rawOffset = rawSubLayerOffsets[i];
                    if (Array.isArray(rawOffset)) {
                        if (typeof rawOffset[0] === "number" && Number.isFinite(rawOffset[0])) {
                            normalizedEntry.layerOffset = rawOffset[0];
                        }
                        if (typeof rawOffset[1] === "number" && Number.isFinite(rawOffset[1])) {
                            normalizedEntry.layerScale = rawOffset[1];
                        }
                    } else if (typeof rawOffset === "number" && Number.isFinite(rawOffset)) {
                        normalizedEntry.layerOffset = rawOffset;
                    }
                }
                normalized.push(normalizedEntry);
            }
            out.subLayers = normalized;
        }
        return out;
    }

    /**
     * 把 SPECS 行转换为 UsdPrimSpec（说明符、类型、元数据、list-op 与保留字段）。
     *
     * @param spec 原始 spec 行。
     * @param limitations 收集限制信息的数组。
     */
    private makePrimSpec(spec: SpecRow, limitations: string[]): UsdPrimSpec {
        const fields = spec.fields;
        const name = spec.path.slice(spec.path.lastIndexOf("/") + 1);
        let specifier: UsdSpecifier = "def";
        const rawSpecifier = fields.get("specifier");
        if (rawSpecifier === "over" || rawSpecifier === "class" || rawSpecifier === "def") specifier = rawSpecifier;
        const typeName = typeof fields.get("typeName") === "string" ? fields.get("typeName") : undefined;
        const metadata: Record<string, any> = {};
        const ignored = new Set([
            "specifier", "typeName", "primChildren", "propertyChildren", "name",
            "properties",
            "references", "payload", "inheritPaths", "inherits", "specializes",
            "variantSets", "variants", "variantSetNames", "variantSetChildren",
            "variantSelection", "apiSchemas", "active", "instanceable"
        ]);
        for (const [key, value] of fields) {
            if (ignored.has(key)) continue;
            if (key === "documentation") metadata.doc = value;
            else metadata[key] = value;
        }
        if (fields.has("references")) {
            const refs = fields.get("references");
            metadata.references = Array.isArray(refs) ? refs : [];
        }
        if (fields.has("payload")) {
            const payload = fields.get("payload");
            metadata.payload = Array.isArray(payload) ? payload : payload ? [payload] : [];
        }
        if (fields.has("inheritPaths")) {
            const inherits = fields.get("inheritPaths");
            metadata.inherits = Array.isArray(inherits) ? inherits : inherits ? [inherits] : [];
        }
        if (fields.has("inherits")) {
            const inherits = fields.get("inherits");
            metadata.inherits = Array.isArray(inherits) ? inherits : inherits ? [inherits] : [];
        }
        if (fields.has("specializes")) {
            const specializes = fields.get("specializes");
            metadata.specializes = Array.isArray(specializes) ? specializes : specializes ? [specializes] : [];
        }
        if (fields.has("variantSets")) {
            const v = fields.get("variantSets");
            metadata.variantSets = Array.isArray(v) ? v : v ? [v] : [];
        }
        if (fields.has("variantSetNames")) {
            const v = fields.get("variantSetNames");
            metadata.variantSets = Array.isArray(v) ? v.map(String) : v ? [String(v)] : [];
        }
        if (fields.has("variants")) metadata.variants = fields.get("variants") ?? {};
        if (fields.has("variantSelection")) {
            const selection = fields.get("variantSelection");
            metadata.variants = selection && typeof selection === "object" && !Array.isArray(selection)
                ? { ...selection }
                : {};
        }
        if (fields.has("apiSchemas")) {
            const api = fields.get("apiSchemas");
            metadata.apiSchemas = Array.isArray(api) ? api : [];
        }
        if (fields.has("active")) metadata.active = !!fields.get("active");
        if (fields.has("instanceable")) metadata.instanceable = !!fields.get("instanceable");
        // 保留原始 list-op，使跨图层/引用的组合可以
        // 应用 OpenUSD 的 prepend/append/add/delete/reorder 语义。
        const listOps: Record<string, UsdListOp> = {};
        const copyOp = 
            /**
             * 把字段的原始 list-op 复制到 prim spec 的 listOps（可重命名目标键）。
             *
             * @param sourceKey 源字段名。
             * @param targetKey 目标 list-op 键（默认与源字段同名）。
             */
            (sourceKey: string, targetKey = sourceKey): void => {
            const op = spec.fieldOps?.get(sourceKey);
            if (op) {
                const converted = this.crateListOpToUsd(sourceKey, {
                    kind: "listOp",
                    listType: 0,
                    hasExplicit: !!op.isExplicit,
                    explicit: op.explicit ?? [],
                    added: op.added ?? [],
                    prepended: op.prepended ?? [],
                    appended: op.appended ?? [],
                    deleted: op.deleted ?? [],
                    ordered: op.ordered ?? []
                });
                listOps[targetKey] = converted;
            }
        };
        copyOp("references");
        copyOp("payload");
        copyOp("inheritPaths", "inherits");
        copyOp("inherits", "inherits");
        copyOp("specializes");
        copyOp("apiSchemas");
        copyOp("variantSetNames", "variantSets");
        copyOp("variantSets", "variantSets");
        // 出现在 variants 或 references 中的字段可能携带
        // 意外的列表；仅在可序列化时保留。
        for (const key of Object.keys(metadata)) {
            if (metadata[key] === undefined) delete metadata[key];
        }
        void limitations;
        return {
            name,
            specifier,
            typeName,
            metadata,
            ...(Object.keys(listOps).length > 0 ? { listOps } : {}),
            properties: {},
            children: [],
            sourceIndex: spec.index
        };
    }

    /**
     * 把 SPECS 行转换为 UsdPropertySpec（类型、值、时间采样、样条、连接与 list-op）。
     *
     * @param name 属性名。
     * @param spec 原始 spec 行。
     * @param limitations 收集限制信息的数组。
     */
    private makePropertySpec(name: string, spec: SpecRow, limitations: string[]): UsdPropertySpec {
        const fields = spec.fields;
        const isRelationship = spec.row.specType === 8 || fields.get("typeName") === "rel" || fields.get("variety") === "rel";
        const typeName = typeof fields.get("typeName") === "string"
            ? fields.get("typeName")
            : (isRelationship ? "rel" : "token");
        const prop: UsdPropertySpec = {
            name,
            typeName,
            isRelationship,
            metadata: {}
        };
        const ignored = new Set([
            "typeName", "default", "timeSamples", "connectionPaths", "targetPaths",
            "variability", "custom", "specifier", "variety", "spline"
        ]);
        for (const [key, value] of fields) {
            if (ignored.has(key)) continue;
            if (key === "documentation") prop.metadata.doc = value;
            else if (key === "interpolation") prop.metadata.interpolation = value;
            else prop.metadata[key] = value;
        }
        if (typeof fields.get("variability") === "string") prop.variability = fields.get("variability");
        if (fields.has("custom")) prop.custom = !!fields.get("custom");
        if (fields.has("default")) {
            const value = fields.get("default");
            if (value !== null && value !== undefined) {
                prop.value = value;
                prop.hasValue = true;
            }
        }
        if (fields.has("timeSamples")) {
            const samples = fields.get("timeSamples");
            if (Array.isArray(samples)) {
                prop.timeSamples = samples
                    .filter((sample: any) => sample && typeof sample.time === "number")
                    .map((sample: any) => ({ time: sample.time, value: sample.value }))
                    .sort((a, b) => a.time - b.time);
            }
        }
        if (fields.has("spline")) {
            const spline = fields.get("spline");
            if (spline && typeof spline === "object" && spline.__usdSpline === true) {
                prop.spline = spline;
            }
        }
        if (fields.has("connectionPaths")) {
            const raw = fields.get("connectionPaths");
            const connections: any[] = Array.isArray(raw) ? raw : raw ? [raw] : [];
            prop.connections = connections.map(String);
        }
        const propListOps: Record<string, UsdListOp> = {};
        const connectionOp = spec.fieldOps?.get("connectionPaths");
        if (connectionOp) propListOps.connections = connectionOp;
        const targetOp = spec.fieldOps?.get("targetPaths");
        if (targetOp) propListOps.targets = targetOp;
        if (Object.keys(propListOps).length > 0) prop.listOps = propListOps;
        if (isRelationship) {
            if (fields.has("targetPaths")) {
                const raw = fields.get("targetPaths");
                prop.value = Array.isArray(raw) ? raw : raw ? [raw] : [];
                prop.hasValue = true;
            } else if (fields.has("default")) {
                const raw = fields.get("default");
                prop.value = Array.isArray(raw) ? raw : raw ? [raw] : [];
                prop.hasValue = true;
            }
        }
        // Crate 的 `typeName` 可能把 relationship 编码为空或未知；
        // typeName 缺失时由 schema 类型确定。
        if (prop.typeName === "") prop.typeName = "token";
        void limitations;
        return prop;
    }
}

interface SpecRow {
    /**
     * spec 的完整路径。
     */
    path: string;
    /**
     * 该路径对应的原始 SPECS 行。
     */
    row: { 
        /**
         * 路径表中的索引。
         */
        pathIndex: number; 
        /**
         * FIELDSETS 中的起始偏移。
         */
        fieldSetOffset: number; 
        /**
         * spec 类型码。
         */
        specType: number };
    /**
     * 解析后的字段表（字段名 → 值）。
     */
    fields: Map<string, any>;
    /**
     * 原始 list-op 字段表。
     */
    fieldOps?: Map<string, UsdListOp>;
    /**
     * spec 在 SPECS 表中的顺序索引。
     */
    index: number;
}

type UsdSpec = SpecRow;

/**
 * 解析 USDC Crate 二进制并转换为共享图层模型。
 *
 * @param bytes USDC 文件字节。
 * @param identifier 可选的图层标识符（默认 `<usdc>`）。
 */
export function parseUsdcBinary(bytes: Uint8Array, identifier = "<usdc>"): UsdLayer {
    if (!(bytes instanceof Uint8Array)) throw new TypeError("USDC 输入必须是 Uint8Array。");
    const file = new CrateFile(bytes, identifier);
    return file.buildLayer(identifier);
}
