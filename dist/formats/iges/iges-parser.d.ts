import { type BinaryIgesDecodeOptions } from "./iges-codec.js";
/** 解析安全上限（防止恶意/损坏文件导致 OOM）。 */
export declare const IGES_LIMITS: {
    /** 最大 80 列物理卡片数。 */
    readonly maxCards: 1000000;
    /** 最大 Directory Entry 数。 */
    readonly maxEntities: 200000;
    /** 单个实体拼接后的 Parameter Data 最大字符数（1-64 列）。 */
    readonly maxParamCharsPerEntity: 2000000;
    /** 单个 Hollerith 字符串最大字符数。 */
    readonly maxHollerithLength: 1000000;
    /** 单个实体尾部关联/属性指针组最大指针数。 */
    readonly maxTrailingPointers: 100000;
    /** metadata.warnings / limitations 保留条数上限（计数不截断）。 */
    readonly maxWarnings: 64;
    /** metadata.unsupportedEntityTypes 保留条数上限。 */
    readonly maxUnsupportedTypes: 128;
    /** metadata.entities（DE 摘要样本）保留条数上限。 */
    readonly maxDirectorySample: 32;
};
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
export declare const IGES_VERSION_NAMES: {
    [flag: number]: string;
};
/** 长度单位标志（Global 字段 14）→ 规范名称与 mm 换算因子（仅 metadata 记录，不缩放坐标）。 */
export declare const IGES_UNITS: {
    [flag: number]: {
        /** 规范单位名称（如 `inch`、`millimeter`、`custom`）。 */
        name: string;
        /** 写入 metadata 的单位简写标签。 */
        label: string;
        /** 单位换算到毫米的倍率；自定义单位无法识别时为 `NaN`。 */
        scaleToMm: number;
    };
};
/**
 * 根据单位名称（Global 字段 15，用于单位标志为 3 的自定义单位）推断毫米换算倍率；无法识别时返回 `NaN`。
 * @param unitName Global 字段 15 声明的自定义单位名称
 */
export declare function resolveCustomUnitScale(unitName: string): number;
/**
 * 解析单个实体的 Parameter Data 记录（实体类型、参数列表与记录结束符），处理 Hollerith 字符串、空字段与整数/实数分类。
 * @param payload 按 P 行反向指针归组并拼接后的参数文本
 * @param paramDelim Global 字段 1 声明的参数分隔符
 * @param recordDelim Global 字段 2 声明的记录结束符
 * @param context 包含 DE 序号与实体类型的错误上下文
 */
export declare function tokenizeEntityRecord(payload: string, paramDelim: string, recordDelim: string, context: string): {
    /** 参数记录开头的实体类型号。 */
    entityType: number;
    /** 实体类型号之后解析出的参数词法单元列表。 */
    params: IGESToken[];
};
/**
 * 解析固定 80 列 IGES 文本并返回结构化文件；损坏输入抛出带实体/卡片上下文的错误。
 * @param text Fixed ASCII 或 Compressed ASCII 格式的 IGES 文本
 */
export declare function parseIgesText(text: string): IGESParsedFile;
/**
 * 将字符串或二进制输入解码为 IGES 文本：识别 Binary IGES 与 Compressed ASCII，并在 UTF-8 解码失败时回退 Latin-1。
 * @param content 字符串、ArrayBuffer 或 ArrayBufferView 形式的输入
 * @param binaryOptions 可选的 Binary IGES 兼容选项（仅二进制输入使用）
 */
export declare function decodeIgesInput(content: string | ArrayBuffer | ArrayBufferView, binaryOptions?: BinaryIgesDecodeOptions): string;
/**
 * 生成包含 DE 序号、实体类型与 Form 号的实体诊断前缀。
 * @param entity 用于生成上下文的 IGES 实体
 */
export declare function entityContext(entity: IGESEntity): string;
/**
 * 读取整数参数；空字段按规范视为 0，仅接受整数值的实数。
 * @param params 实体参数词法单元列表
 * @param index 待读取参数的从 0 开始下标
 * @param context 实体诊断上下文
 * @param label 用于错误提示的参数名称
 */
export declare function readInt(params: IGESToken[], index: number, context: string, label?: string): number;
/**
 * 读取实数参数；空字段视为 0，整数会自动提升为实数。
 * @param params 实体参数词法单元列表
 * @param index 待读取参数的从 0 开始下标
 * @param context 实体诊断上下文
 * @param label 用于错误提示的参数名称
 */
export declare function readReal(params: IGESToken[], index: number, context: string, label?: string): number;
/**
 * 读取 Hollerith 字符串参数；空字段返回空字符串。
 * @param params 实体参数词法单元列表
 * @param index 待读取参数的从 0 开始下标
 * @param context 实体诊断上下文
 * @param label 用于错误提示的参数名称
 */
export declare function readString(params: IGESToken[], index: number, context: string, label?: string): string;
/**
 * 读取 DE 指针参数；空字段视为 0，负值原样返回并由调用方判定合法性。
 * @param params 实体参数词法单元列表
 * @param index 待读取参数的从 0 开始下标
 * @param context 实体诊断上下文
 * @param label 用于错误提示的参数名称
 */
export declare function readPointer(params: IGESToken[], index: number, context: string, label?: string): number;
/**
 * 批量读取一段实数参数，并检查起止区间是否越界。
 * @param params 实体参数词法单元列表
 * @param start 首个实数参数的从 0 开始下标
 * @param count 需要读取的实数个数
 * @param context 实体诊断上下文
 * @param label 用于错误提示的参数段名称
 */
export declare function readRealArray(params: IGESToken[], start: number, count: number, context: string, label: string): number[];
/**
 * 解析实体主参数之后的两个可选指针组：`NA, DE(1..NA)` 关联指针组与 `NP, DE(1..NP)` 属性指针组，并回填 `entity.assocPointers`、`entity.propertyPointers` 与 `entity.nv`。
 * @param entity 待解析尾部指针组的 IGES 实体
 * @param nv 实体主参数数量，即尾部指针组的起始下标
 * @param log 可选的告警收集器，用于记录负指针与多余参数
 */
export declare function parseTrailingGroups(entity: IGESEntity, nv: number, log?: {
    /**
     * 接收并记录一条尾部指针组解析告警。
     * @param message 尾部解析期间产生的告警文本
     */
    addWarning(message: string): void;
}): void;
