/** 解析 Part 21 交换结构时应用的硬性限制。 */
export interface StepParseLimits {
    /** 输入长度上限：字符串按字符数计，二进制按字节数计。 */
    maxInputLength: number;
    /** 所有 DATA 段中实体实例总数的上限。 */
    maxEntities: number;
    /** 括号/列表的最大嵌套深度（顶层实体参数记为 1）。 */
    maxNestingDepth: number;
    /** 单个参数列表的元素数量上限。 */
    maxListLength: number;
    /** 单个 STEP 字符串解码后的长度上限。 */
    maxStringLength: number;
    /** 加载器解码的坐标点总数上限（COORDINATES_LIST 条目与多边形顶点合计）。 */
    maxVertices: number;
    /** 加载器在所有网格中生成的三角形总数上限。 */
    maxTriangles: number;
}
/** Part 21 解析器的默认限制：在拒绝滥用输入的同时不阻碍正常 CAD 文件。 */
export declare const DEFAULT_STEP_LIMITS: Readonly<StepParseLimits>;
/**
 * 将部分用户限制覆盖项与默认 Part 21 限制合并，校验各项为正有限数后向下取整。
 * @param overrides 可选的限制覆盖项。
 */
export declare function resolveStepLimits(overrides?: Partial<StepParseLimits> | null): StepParseLimits;
/** 针对格式错误的 STEP 语法或语义引用抛出的错误。 */
export declare class StepError extends Error {
    /** 相关的实体编号（错误发生在实体解析过程中时提供）。 */
    readonly entityId?: number;
    /** 出错位置的行号（从 1 开始）。 */
    readonly line?: number;
    /** 出错位置的列号（从 1 开始）。 */
    readonly column?: number;
    /** 出错位置在源文本中的字符偏移。 */
    readonly offset?: number;
    /**
     * 创建 STEP 错误，可附带实体编号及源码位置等上下文。
     * @param message 错误说明。
     * @param details 可选的上下文字段：实体编号、行、列与字符偏移。
     */
    constructor(message: string, details?: {
        /** 错误的实体编号上下文。 */
        entityId?: number;
        /** 出错位置的行号。 */
        line?: number;
        /** 出错位置的列号。 */
        column?: number;
        /** 出错位置的字符偏移。 */
        offset?: number;
    });
}
/** 专门针对 Part 21 词法或语法错误抛出的错误。 */
export declare class StepSyntaxError extends StepError {
    /**
     * 创建 Part 21 语法错误，保留 StepSyntaxError 名称并继承 StepError 的上下文字段。
     * @param message 错误说明。
     * @param details 可选的实体与源码位置上下文。
     */
    constructor(message: string, details?: {
        /** 错误的实体编号上下文。 */
        entityId?: number;
        /** 出错位置的行号。 */
        line?: number;
        /** 出错位置的列号。 */
        column?: number;
        /** 出错位置的字符偏移。 */
        offset?: number;
    });
}
/** 实体引用 `#123`。 */
export interface StepRef {
    /** 节点判别标签，固定为 ref。 */
    readonly kind: "ref";
    /** 引用的实体编号。 */
    readonly id: number;
}
/** 枚举或逻辑值 `.MILLI.`、`.T.`、`.F.`、`.U.`（名称不含点号，大写）。 */
export interface StepEnum {
    /** 节点判别标签，固定为 enum。 */
    readonly kind: "enum";
    /** 枚举名（不含点号，保持大写）。 */
    readonly name: string;
}
/** 类型化参数 `LENGTH_MEASURE(1.0)` 或 `B_SPLINE_SURFACE_WITH_KNOTS(...)`。 */
export interface StepTyped {
    /** 节点判别标签，固定为 typed。 */
    readonly kind: "typed";
    /** 类型名（如 LENGTH_MEASURE）。 */
    readonly type: string;
    /** 类型化参数内部的参数列表。 */
    readonly args: StepValue[];
}
/** 省略的可选值 `$`。 */
export interface StepOmitted {
    /** 节点判别标签，固定为 omitted。 */
    readonly kind: "omitted";
}
/** 派生（未设置）值 `*`。 */
export interface StepDerived {
    /** 节点判别标签，固定为 derived。 */
    readonly kind: "derived";
}
/** 二进制字面量 `"0123ABCD"`（不含引号的原始内容）。 */
export interface StepBinary {
    /** 节点判别标签，固定为 binary。 */
    readonly kind: "binary";
    /** 二进制字面量内容（不含双引号）。 */
    readonly value: string;
}
/** edition 3 值实例引用 `@123`。 */
export interface StepValueRef {
    /** 节点判别标签，固定为 value-ref。 */
    readonly kind: "value-ref";
    /** 值实例编号。 */
    readonly id: number;
}
/** edition 3 的 EXPRESS 常量引用（`#INCH` 或 `@NAME`）。 */
export interface StepConstantRef {
    /** 节点判别标签，固定为 const-ref。 */
    readonly kind: "const-ref";
    /** 常量名（含 # 或 @ 前缀）。 */
    readonly name: string;
}
/** edition 3 外部资源 `<uri>`（例如 anchor/reference 段中）。 */
export interface StepResource {
    /** 节点判别标签，固定为 resource。 */
    readonly kind: "resource";
    /** 资源 URI 原始文本（不含尖括号）。 */
    readonly value: string;
}
/** Part 21 参数值；列表以普通数组表示。 */
export type StepValue = string | number | StepRef | StepValueRef | StepConstantRef | StepResource | StepEnum | StepTyped | StepOmitted | StepDerived | StepBinary | StepValue[];
/** edition 3 的 anchor 段条目（`<name> = item {tag: item};`）。 */
export interface StepAnchor {
    /** ANCHOR 条目名称。 */
    readonly name: string;
    /** anchor 绑定的值。 */
    readonly value: StepValue;
    /** anchor 的 {tag: value} 标签映射。 */
    readonly tags: {
        [name: string]: StepValue;
    };
    /** 经外部解析收集时，该 anchor 所在的源交换结构 URI。 */
    readonly sourceUri?: string;
}
/** edition 3 的 reference 段条目（`#id = <uri>;` / `@id = <uri>;`）。 */
export interface StepReference {
    /** REFERENCE 条目名称（如 #id、@id 或常量名）。 */
    readonly name: string;
    /** REFERENCE 的目标类别：实体、值或常量。 */
    readonly kind: "entity" | "value" | "constant";
    /** 目标实体或值实例的编号（本地出现名）。 */
    readonly id?: number;
    /** 常量名（kind 为 constant 时使用）。 */
    readonly constant?: string;
    /** 目标资源 URI。 */
    readonly resource: string;
}
/** 原样捕获用于验证的 Part 21 edition 3 SIGNATURE 段。 */
export interface StepRawSignature {
    /** SIGNATURE 关键字中字母 S 的字符偏移。 */
    readonly startOffset: number;
    /** 段终止符 ENDSEC; 之后的字符偏移。 */
    readonly endOffset: number;
    /** SIGNATURE; 与 ENDSEC; 之间的原始载荷文本（可能包含分隔符与注释）。 */
    readonly payload: string;
    /** 去除分隔符与注释后的 Base64/CMS 载荷。 */
    readonly base64: string;
    /** 该文档共享的源交换结构文本。 */
    readonly sourceText: string;
    /** 外部加载时，包含该签名的交换结构 URI。 */
    readonly sourceUri?: string;
}
/** 已解析或已报告的外部资源引用。 */
export interface StepExternalResourceRecord {
    /** 引用处原样书写的 URI。 */
    uri: string;
    /** 相对源基准解析后的绝对 URI 或路径。 */
    resolvedUri: string;
    /** 去掉 # 的 URI 片段（如有）。 */
    fragment?: string;
    /** 包含该引用的源交换结构 URI。 */
    sourceUri?: string;
    /** 解析结果状态。 */
    status: "resolved" | "missing" | "cycle" | "skipped" | "error" | "null";
    /** 资源解析后的目标类别。 */
    resolvedKind?: "entity" | "value" | "anchor" | "constant";
    /** resolvedKind 为 entity 时的合并实体编号。 */
    entityId?: number;
    /** resolvedKind 为 value/constant/anchor 时的标量或列表值。 */
    value?: StepValue;
    /** 人类可读的错误或策略说明。 */
    reason?: string;
}
/** 外部加载交换结构的逐文件来源信息。 */
export interface StepExternalFileRecord {
    /** 外部文件的原始 URI 或路径。 */
    uri: string;
    /** 相对引用方基准解析后的 URI 或路径。 */
    resolvedUri: string;
    /** 从根文件开始的导入深度。 */
    depth: number;
    /** 外部交换结构文本的字节长度。 */
    byteLength: number;
    /** 外部文件中的实体数量。 */
    entityCount: number;
    /** 外部文件中的 ANCHOR 条目数量。 */
    anchorCount: number;
    /** 外部文件中的 REFERENCE 条目数量。 */
    referenceCount: number;
    /** 外部文件中的 SIGNATURE 段数量。 */
    signatureCount: number;
    /** 外部文件加载结果状态。 */
    status: "loaded" | "cycle" | "missing" | "limit" | "error" | "skipped";
    /** 加载失败或跳过的原因说明。 */
    reason?: string;
}
/** 复杂实体实例中的一个简单记录，或简单实体唯一的记录。 */
export interface StepComplexPart {
    /** 记录类型名（如 FILE_SCHEMA）。 */
    readonly type: string;
    /** 记录参数列表。 */
    readonly args: StepValue[];
}
/** HEADER 记录（如 `FILE_SCHEMA(...)`）。 */
export interface StepHeaderEntity {
    /** 复杂实例中单个分量的类型名。 */
    readonly type: string;
    /** 该分量的参数列表。 */
    readonly args: StepValue[];
}
/** DATA 段中存储的实体实例。 */
export interface StepEntity {
    /** 合并后（或源文件内）的实体编号。 */
    readonly id: number;
    /** 简单实体的类型名；复杂实体为空字符串。 */
    readonly type: string;
    /** 简单实体的参数列表；复杂实体为空数组。 */
    readonly args: StepValue[];
    /** 简单实体只包含一个分量；复杂实体包含按文件顺序排列的全部记录。 */
    readonly parts: readonly StepComplexPart[];
    /** 是否为复杂实体实例。 */
    readonly isComplex: boolean;
}
/** 带索引 DATA 实体的已解析 Part 21 交换结构。 */
export declare class StepDocument {
    readonly limits: StepParseLimits;
    /** HEADER 段的实体记录（按出现顺序）。 */
    readonly header: StepHeaderEntity[];
    /** 按实体编号索引的 DATA 实体表。 */
    readonly entities: Map<number, StepEntity>;
    /** edition 3 ANCHOR 段条目（按文件顺序解析）。 */
    readonly anchors: StepAnchor[];
    /** edition 3 REFERENCE 段条目（按文件顺序解析）。 */
    readonly references: StepReference[];
    /** 由 REFERENCE 或外部 anchor 解析得到的 edition 3 值实例绑定。 */
    readonly valueInstances: Map<number, StepValue>;
    /** 以 #NAME 或 @NAME 为键的 EXPRESS 常量值（含外部常量引用解析结果）。 */
    readonly constants: Map<string, StepValue>;
    /** 通过 REFERENCE 或别名把本地实体出现名（#id）绑定到合并后的实体编号。 */
    readonly entityAliases: Map<number, number>;
    /** 完成资源/值/常量解引用后的 anchor（仅外部解析生效时填充）。 */
    readonly resolvedAnchors: StepAnchor[];
    /** 从外部加载的交换结构中收集的 anchor（含解析值）。 */
    readonly externalAnchors: Array<StepAnchor & {
        /** 该 anchor 来源的外部文件 URI（可选）。 */
        sourceUri?: string;
    }>;
    /** 从外部加载的交换结构中收集的 REFERENCE 条目。 */
    readonly externalReferences: Array<StepReference & {
        /** 该 REFERENCE 来源的外部文件 URI（可选）。 */
        sourceUri?: string;
    }>;
    /** 本文档中的原始 SIGNATURE 段列表。 */
    readonly rawSignatures: StepRawSignature[];
    /** 外部资源解析审计记录。 */
    readonly externalResources: StepExternalResourceRecord[];
    /** 已加载的外部交换结构记录（根文件在 metadata 中单独描述）。 */
    readonly externalFiles: StepExternalFileRecord[];
    /** 已解析的外部交换结构文档（供签名验证与检查使用）。 */
    readonly externalDocuments: StepDocument[];
    /** 该交换结构的原始明文。 */
    readonly sourceText: string;
    /** 该交换结构从外部加载时的 URI 或路径。 */
    sourceUri?: string;
    /** DATA 段的数量。 */
    dataSectionCount: number;
    /**
     * 创建空的 Part 21 文档容器，保存解析限制与原始交换结构文本。
     * @param limits 解析限制。
     * @param sourceText 原始交换结构文本（可选）。
     */
    constructor(limits: StepParseLimits, sourceText?: string);
    /**
     * 沿 REFERENCE 别名链解析实体出现名；检测到循环别名时抛出 StepError。
     * @param id 实体编号。
     */
    resolveEntityId(id: number): number;
    /**
     * 按编号查找实体（先解析别名）。
     * @param id 实体编号。
     */
    getEntity(id: number): StepEntity | undefined;
    /**
     * 判断指定编号或其 REFERENCE 别名是否指向已存在的实体。
     * @param id 实体编号。
     */
    hasEntity(id: number): boolean;
    /**
     * 要求实体存在并返回它，缺失时抛出带上下文的 StepError。
     * @param id 实体编号。
     * @param context 错误信息中的操作上下文。
     */
    requireEntity(id: number, context?: string): StepEntity;
    /**
     * 返回简单实体的参数列表，或复杂实体中指定名称分量的参数列表；不存在时返回 undefined。
     * @param id 实体编号。
     * @param type 实体类型或复杂分量类型名。
     */
    getPartArgs(id: number, type: string): StepValue[] | undefined;
    /**
     * 判断实体是否为给定简单类型，或是否包含给定名称的复杂分量。
     * @param id 实体编号。
     * @param type 类型名。
     */
    hasType(id: number, type: string): boolean;
    /**
     * 返回实体的全部类型名：简单实体返回一个，复杂实体按文件顺序返回全部分量类型。
     * @param id 实体编号。
     */
    getTypeNames(id: number): string[];
    /**
     * 要求指定名称的分量存在并返回其参数列表；实体缺失、类型不符时抛出带上下文的 StepError。
     * @param id 实体编号。
     * @param type 类型名。
     * @param context 错误信息中的操作上下文。
     */
    requirePartArgs(id: number, type: string, context?: string): StepValue[];
}
/**
 * 判断值是否为实体引用节点 `#id`。
 * @param value 待检查的 STEP 值。
 */
export declare function isStepRef(value: StepValue | undefined): value is StepRef;
/**
 * 判断值是否为 edition 3 值实例引用节点 `@id`。
 * @param value 待检查的 STEP 值。
 */
export declare function isStepValueRef(value: StepValue | undefined): value is StepValueRef;
/**
 * 判断值是否为 EXPRESS 常量引用节点（`#NAME` 或 `@NAME`）。
 * @param value 待检查的 STEP 值。
 */
export declare function isStepConstantRef(value: StepValue | undefined): value is StepConstantRef;
/**
 * 判断值是否为外部资源节点 `<uri>`。
 * @param value 待检查的 STEP 值。
 */
export declare function isStepResource(value: StepValue | undefined): value is StepResource;
/**
 * 判断值是否为枚举或逻辑值节点 `.NAME.`。
 * @param value 待检查的 STEP 值。
 */
export declare function isStepEnum(value: StepValue | undefined): value is StepEnum;
/**
 * 判断值是否为类型化参数节点 `TYPE(...)`。
 * @param value 待检查的 STEP 值。
 */
export declare function isStepTyped(value: StepValue | undefined): value is StepTyped;
/**
 * 判断值是否为省略值 `$`。
 * @param value 待检查的 STEP 值。
 */
export declare function isOmitted(value: StepValue | undefined): boolean;
/**
 * 判断值是否为派生（未设置）值 `*`。
 * @param value 待检查的 STEP 值。
 */
export declare function isDerived(value: StepValue | undefined): boolean;
/**
 * 将 `.T.`/`.F.` 枚举（或 JS 布尔值）转换为布尔值；`.U.` 与其他值返回 undefined。
 * @param value 待转换的 STEP 值。
 */
export declare function stepBoolean(value: StepValue | undefined): boolean | undefined;
/**
 * 从数字或类型化数值参数（如 LENGTH_MEASURE(25.4)）中递归提取普通数值。
 * @param value 待提取的 STEP 值。
 */
export declare function stepNumber(value: StepValue | undefined): number | undefined;
/**
 * 从文本或二进制输入解析 STEP Part 21 交换结构；遇到语法错误、截断或超出限制时抛出 StepSyntaxError。
 * @param content 交换结构内容（字符串或二进制缓冲区）。
 * @param limits 可选的解析限制覆盖项。
 */
export declare function parsePart21(content: string | ArrayBuffer | ArrayBufferView, limits?: Partial<StepParseLimits>): StepDocument;
