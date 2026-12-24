/**
 * ISO 10303-21（STEP Part 21）明文交换结构解析器。
 *
 * 单遍扫描、注重内存分配的词法分析器 + 递归下降解析器，并带有显式的大小与
 * 深度限制。它有意不执行或解释 EXPRESS schema；只生成带类型的 AST，由
 * STEP 加载器映射到几何管线。
 */
import { decodeText, toUint8Array } from "../../utils/binary.js";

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
export const DEFAULT_STEP_LIMITS: Readonly<StepParseLimits> = Object.freeze({
    maxInputLength: 128 * 1024 * 1024,
    maxEntities: 2_000_000,
    maxNestingDepth: 128,
    maxListLength: 5_000_000,
    maxStringLength: 16 * 1024 * 1024,
    maxVertices: 20_000_000,
    maxTriangles: 40_000_000
});

/**
 * 将部分用户限制覆盖项与默认 Part 21 限制合并，校验各项为正有限数后向下取整。
 * @param overrides 可选的限制覆盖项。
 */
export function resolveStepLimits(overrides?: Partial<StepParseLimits> | null): StepParseLimits {
    const result: StepParseLimits = { ...DEFAULT_STEP_LIMITS };
    if (overrides) {
        for (const key of Object.keys(result) as (keyof StepParseLimits)[]) {
            const value = overrides[key];
            if (value === undefined) continue;
            if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
                throw new RangeError(`STEP limits.${key} 必须为正有限数，实际 ${String(value)}。`);
            }
            result[key] = Math.floor(value);
        }
    }
    return result;
}

/** 针对格式错误的 STEP 语法或语义引用抛出的错误。 */
export class StepError extends Error {
        /** 相关的实体编号（错误发生在实体解析过程中时提供）。 */
    public readonly entityId?: number;
        /** 出错位置的行号（从 1 开始）。 */
    public readonly line?: number;
        /** 出错位置的列号（从 1 开始）。 */
    public readonly column?: number;
        /** 出错位置在源文本中的字符偏移。 */
    public readonly offset?: number;

    /**
     * 创建 STEP 错误，可附带实体编号及源码位置等上下文。
     * @param message 错误说明。
     * @param details 可选的上下文字段：实体编号、行、列与字符偏移。
     */
    constructor(message: string, details: { 
        /** 错误的实体编号上下文。 */
        entityId?: number; 
        /** 出错位置的行号。 */
        line?: number; 
        /** 出错位置的列号。 */
        column?: number; 
        /** 出错位置的字符偏移。 */
        offset?: number } = {}) {
        super(message);
        this.name = "StepError";
        this.entityId = details.entityId;
        this.line = details.line;
        this.column = details.column;
        this.offset = details.offset;
    }
}

/** 专门针对 Part 21 词法或语法错误抛出的错误。 */
export class StepSyntaxError extends StepError {
    /**
     * 创建 Part 21 语法错误，保留 StepSyntaxError 名称并继承 StepError 的上下文字段。
     * @param message 错误说明。
     * @param details 可选的实体与源码位置上下文。
     */
    constructor(message: string, details: { 
        /** 错误的实体编号上下文。 */
        entityId?: number; 
        /** 出错位置的行号。 */
        line?: number; 
        /** 出错位置的列号。 */
        column?: number; 
        /** 出错位置的字符偏移。 */
        offset?: number } = {}) {
        super(message, details);
        this.name = "StepSyntaxError";
    }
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
export type StepValue =
    | string
    | number
    | StepRef
    | StepValueRef
    | StepConstantRef
    | StepResource
    | StepEnum
    | StepTyped
    | StepOmitted
    | StepDerived
    | StepBinary
    | StepValue[];

/** edition 3 的 anchor 段条目（`<name> = item {tag: item};`）。 */
export interface StepAnchor {
        /** ANCHOR 条目名称。 */
    readonly name: string;
        /** anchor 绑定的值。 */
    readonly value: StepValue;
        /** anchor 的 {tag: value} 标签映射。 */
    readonly tags: { [name: string]: StepValue };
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
export class StepDocument {
        /** HEADER 段的实体记录（按出现顺序）。 */
    public readonly header: StepHeaderEntity[] = [];
        /** 按实体编号索引的 DATA 实体表。 */
    public readonly entities: Map<number, StepEntity> = new Map();
    /** edition 3 ANCHOR 段条目（按文件顺序解析）。 */
    public readonly anchors: StepAnchor[] = [];
    /** edition 3 REFERENCE 段条目（按文件顺序解析）。 */
    public readonly references: StepReference[] = [];
    /** 由 REFERENCE 或外部 anchor 解析得到的 edition 3 值实例绑定。 */
    public readonly valueInstances: Map<number, StepValue> = new Map();
    /** 以 #NAME 或 @NAME 为键的 EXPRESS 常量值（含外部常量引用解析结果）。 */
    public readonly constants: Map<string, StepValue> = new Map();
    /** 通过 REFERENCE 或别名把本地实体出现名（#id）绑定到合并后的实体编号。 */
    public readonly entityAliases: Map<number, number> = new Map();
    /** 完成资源/值/常量解引用后的 anchor（仅外部解析生效时填充）。 */
    public readonly resolvedAnchors: StepAnchor[] = [];
    /** 从外部加载的交换结构中收集的 anchor（含解析值）。 */
    public readonly externalAnchors: Array<StepAnchor & { 
        /** 该 anchor 来源的外部文件 URI（可选）。 */
        sourceUri?: string }> = [];
    /** 从外部加载的交换结构中收集的 REFERENCE 条目。 */
    public readonly externalReferences: Array<StepReference & { 
        /** 该 REFERENCE 来源的外部文件 URI（可选）。 */
        sourceUri?: string }> = [];
    /** 本文档中的原始 SIGNATURE 段列表。 */
    public readonly rawSignatures: StepRawSignature[] = [];
    /** 外部资源解析审计记录。 */
    public readonly externalResources: StepExternalResourceRecord[] = [];
    /** 已加载的外部交换结构记录（根文件在 metadata 中单独描述）。 */
    public readonly externalFiles: StepExternalFileRecord[] = [];
    /** 已解析的外部交换结构文档（供签名验证与检查使用）。 */
    public readonly externalDocuments: StepDocument[] = [];
    /** 该交换结构的原始明文。 */
    public readonly sourceText: string;
    /** 该交换结构从外部加载时的 URI 或路径。 */
    public sourceUri?: string;
        /** DATA 段的数量。 */
    public dataSectionCount = 0;

    /**
     * 创建空的 Part 21 文档容器，保存解析限制与原始交换结构文本。
     * @param limits 解析限制。
     * @param sourceText 原始交换结构文本（可选）。
     */
    constructor(public readonly limits: StepParseLimits, sourceText = "") {
        this.sourceText = sourceText;
    }

    /**
     * 沿 REFERENCE 别名链解析实体出现名；检测到循环别名时抛出 StepError。
     * @param id 实体编号。
     */
    public resolveEntityId(id: number): number {
        let current = id;
        const seen = new Set<number>();
        while (this.entityAliases.has(current)) {
            if (seen.has(current)) {
                throw new StepError(`STEP 实体别名 #${id} 存在循环引用。`, { entityId: id });
            }
            seen.add(current);
            current = this.entityAliases.get(current)!;
        }
        return current;
    }

    /**
     * 按编号查找实体（先解析别名）。
     * @param id 实体编号。
     */
    public getEntity(id: number): StepEntity | undefined {
        return this.entities.get(this.resolveEntityId(id));
    }

    /**
     * 判断指定编号或其 REFERENCE 别名是否指向已存在的实体。
     * @param id 实体编号。
     */
    public hasEntity(id: number): boolean {
        return this.getEntity(id) !== undefined;
    }

    /**
     * 要求实体存在并返回它，缺失时抛出带上下文的 StepError。
     * @param id 实体编号。
     * @param context 错误信息中的操作上下文。
     */
    public requireEntity(id: number, context = "引用"): StepEntity {
        const entity = this.getEntity(id);
        if (!entity) {
            throw new StepError(`STEP ${context}: 引用了不存在的实体 #${id}。`, { entityId: id });
        }
        return entity;
    }

    /**
     * 返回简单实体的参数列表，或复杂实体中指定名称分量的参数列表；不存在时返回 undefined。
     * @param id 实体编号。
     * @param type 实体类型或复杂分量类型名。
     */
    public getPartArgs(id: number, type: string): StepValue[] | undefined {
        const entity = this.getEntity(id);
        if (!entity) return undefined;
        if (!entity.isComplex) return entity.type === type ? entity.args : undefined;
        for (const part of entity.parts) {
            if (part.type === type) return part.args;
        }
        return undefined;
    }

    /**
     * 判断实体是否为给定简单类型，或是否包含给定名称的复杂分量。
     * @param id 实体编号。
     * @param type 类型名。
     */
    public hasType(id: number, type: string): boolean {
        return this.getPartArgs(id, type) !== undefined;
    }

    /**
     * 返回实体的全部类型名：简单实体返回一个，复杂实体按文件顺序返回全部分量类型。
     * @param id 实体编号。
     */
    public getTypeNames(id: number): string[] {
        const entity = this.getEntity(id);
        if (!entity) return [];
        return entity.isComplex ? entity.parts.map(part => part.type) : [entity.type];
    }

    /**
     * 要求指定名称的分量存在并返回其参数列表；实体缺失、类型不符时抛出带上下文的 StepError。
     * @param id 实体编号。
     * @param type 类型名。
     * @param context 错误信息中的操作上下文。
     */
    public requirePartArgs(id: number, type: string, context = "解析"): StepValue[] {
        const args = this.getPartArgs(id, type);
        if (!args) {
            const entity = this.getEntity(id);
            if (!entity) throw new StepError(`STEP ${context}: 引用了不存在的实体 #${id}。`, { entityId: id });
            throw new StepError(
                `STEP ${context}: 实体 #${id} 类型为 ${this.getTypeNames(id).join("+") || "<unknown>"}，期望 ${type}。`,
                { entityId: id }
            );
        }
        return args;
    }
}

// ---------------------------------------------------------------------------
// 加载器与测试共用的类型化值辅助函数
// ---------------------------------------------------------------------------

/**
 * 判断值是否为实体引用节点 `#id`。
 * @param value 待检查的 STEP 值。
 */
export function isStepRef(value: StepValue | undefined): value is StepRef {
    return !!value && !Array.isArray(value) && typeof value === "object" && (value as StepRef).kind === "ref";
}

/**
 * 判断值是否为 edition 3 值实例引用节点 `@id`。
 * @param value 待检查的 STEP 值。
 */
export function isStepValueRef(value: StepValue | undefined): value is StepValueRef {
    return !!value && !Array.isArray(value) && typeof value === "object" && (value as StepValueRef).kind === "value-ref";
}

/**
 * 判断值是否为 EXPRESS 常量引用节点（`#NAME` 或 `@NAME`）。
 * @param value 待检查的 STEP 值。
 */
export function isStepConstantRef(value: StepValue | undefined): value is StepConstantRef {
    return !!value && !Array.isArray(value) && typeof value === "object" && (value as StepConstantRef).kind === "const-ref";
}

/**
 * 判断值是否为外部资源节点 `<uri>`。
 * @param value 待检查的 STEP 值。
 */
export function isStepResource(value: StepValue | undefined): value is StepResource {
    return !!value && !Array.isArray(value) && typeof value === "object" && (value as StepResource).kind === "resource";
}

/**
 * 判断值是否为枚举或逻辑值节点 `.NAME.`。
 * @param value 待检查的 STEP 值。
 */
export function isStepEnum(value: StepValue | undefined): value is StepEnum {
    return !!value && !Array.isArray(value) && typeof value === "object" && (value as StepEnum).kind === "enum";
}

/**
 * 判断值是否为类型化参数节点 `TYPE(...)`。
 * @param value 待检查的 STEP 值。
 */
export function isStepTyped(value: StepValue | undefined): value is StepTyped {
    return !!value && !Array.isArray(value) && typeof value === "object" && (value as StepTyped).kind === "typed";
}

/**
 * 判断值是否为省略值 `$`。
 * @param value 待检查的 STEP 值。
 */
export function isOmitted(value: StepValue | undefined): boolean {
    return !!value && !Array.isArray(value) && typeof value === "object" && (value as StepOmitted).kind === "omitted";
}

/**
 * 判断值是否为派生（未设置）值 `*`。
 * @param value 待检查的 STEP 值。
 */
export function isDerived(value: StepValue | undefined): boolean {
    return !!value && !Array.isArray(value) && typeof value === "object" && (value as StepDerived).kind === "derived";
}

/**
 * 将 `.T.`/`.F.` 枚举（或 JS 布尔值）转换为布尔值；`.U.` 与其他值返回 undefined。
 * @param value 待转换的 STEP 值。
 */
export function stepBoolean(value: StepValue | undefined): boolean | undefined {
    if (typeof value === "boolean") return value;
    if (isStepEnum(value)) {
        if (value.name === "T" || value.name === "TRUE") return true;
        if (value.name === "F" || value.name === "FALSE") return false;
    }
    return undefined;
}

/**
 * 从数字或类型化数值参数（如 LENGTH_MEASURE(25.4)）中递归提取普通数值。
 * @param value 待提取的 STEP 值。
 */
export function stepNumber(value: StepValue | undefined): number | undefined {
    if (typeof value === "number") return value;
    if (isStepTyped(value) && value.args.length > 0) return stepNumber(value.args[0]);
    return undefined;
}

// ---------------------------------------------------------------------------
// 词法分析器
// ---------------------------------------------------------------------------

type TokenKind =
    | "punct"
    | "ref"
    | "value-ref"
    | "const-ref"
    | "resource"
    | "ident"
    | "string"
    | "number"
    | "enum"
    | "binary"
    | "omitted"
    | "derived"
    | "eof";

interface Token {
        /** 词元类别。 */
    readonly kind: TokenKind;
        /** 词元值（标点文本、数字或标识符/字符串内容）。 */
    readonly value: string | number;
        /** 词元在源文本中的起始偏移。 */
    readonly pos: number;
}

/**
 * 判断字符码是否为 ASCII 数字。
 * @param code UTF-16 字符码。
 */
function isDigitCode(code: number): boolean {
    return code >= 48 && code <= 57;
}

/**
 * 判断字符码是否为 ASCII 字母或下划线。
 * @param code UTF-16 字符码。
 */
function isLetterCode(code: number): boolean {
    return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

/**
 * 判断字符码能否作为标识符首字符（字母、下划线或 `!` 用户关键字前缀）。
 * @param code UTF-16 字符码。
 */
function isIdentStart(code: number): boolean {
    return isLetterCode(code) || code === 33; // `!` 用户自定义关键字
}

/**
 * 判断字符码能否作为标识符的后续字符（字母、数字、下划线，以及为 END-ISO-10303-21 保留的连字符）。
 * @param code UTF-16 字符码。
 */
function isIdentPart(code: number): boolean {
    return isLetterCode(code) || isDigitCode(code) || code === 45; // 允许 `-` 以支持 END-ISO-10303-21
}

/**
 * 判断字符码是否为 Part 21 空白字符（空格、制表、换行、回车、垂直制表与换页）。
 * @param code UTF-16 字符码。
 */
function isWhitespaceCode(code: number): boolean {
    return code === 32 || code === 9 || code === 10 || code === 13 || code === 11 || code === 12;
}

/**
 * 将字符偏移换算为从 1 开始的行号与列号。
 * @param text 源文本。
 * @param offset 字符偏移。
 */
function locateOffset(text: string, offset: number): { 
    /** 从 1 开始的行号。 */
    line: number; 
    /** 从 1 开始的列号。 */
    column: number } {
    let line = 1;
    let column = 1;
    const limit = Math.min(Math.max(offset, 0), text.length);
    for (let i = 0; i < limit; i++) {
        const ch = text.charCodeAt(i);
        if (ch === 10) {
            line++;
            column = 1;
        } else {
            column++;
        }
    }
    return { line, column };
}

/**
 * 返回偏移处至多 24 个字符的转义预览（换行与制表替换为空格），无可显示内容时返回 `<EOF>`。
 * @param text 源文本。
 * @param pos 字符偏移。
 */
function previewAt(text: string, pos: number): string {
    const start = Math.max(0, pos);
    const slice = text.slice(start, Math.min(text.length, start + 24)).replace(/[\r\n\t]/g, " ");
    return slice ? JSON.stringify(slice) : "<EOF>";
}

/**
 * 将十六进制字符码转换为 0–15 的数值，非法字符返回 -1。
 * @param code UTF-16 字符码。
 */
function hexValue(code: number): number {
    if (code >= 48 && code <= 57) return code - 48;
    if (code >= 65 && code <= 70) return code - 55;
    if (code >= 97 && code <= 102) return code - 87;
    return -1;
}

/**
 * ISO 8859-1..9 的高位 Unicode 映射（字节 0xA0..0xFF），供
 * edition 3 的 `\P[A-I]\` 码页选择与 `\S\c` 字符串转义引用。
 * 未分配的代码位置映射为 U+FFFD。
 */
const ISO_8859_UPPER: readonly string[] = Object.freeze([
    /* ISO-8859-1 码表 */ "\u00A0\u00A1\u00A2\u00A3\u00A4\u00A5\u00A6\u00A7\u00A8\u00A9\u00AA\u00AB\u00AC\u00AD\u00AE\u00AF\u00B0\u00B1\u00B2\u00B3\u00B4\u00B5\u00B6\u00B7\u00B8\u00B9\u00BA\u00BB\u00BC\u00BD\u00BE\u00BF\u00C0\u00C1\u00C2\u00C3\u00C4\u00C5\u00C6\u00C7\u00C8\u00C9\u00CA\u00CB\u00CC\u00CD\u00CE\u00CF\u00D0\u00D1\u00D2\u00D3\u00D4\u00D5\u00D6\u00D7\u00D8\u00D9\u00DA\u00DB\u00DC\u00DD\u00DE\u00DF\u00E0\u00E1\u00E2\u00E3\u00E4\u00E5\u00E6\u00E7\u00E8\u00E9\u00EA\u00EB\u00EC\u00ED\u00EE\u00EF\u00F0\u00F1\u00F2\u00F3\u00F4\u00F5\u00F6\u00F7\u00F8\u00F9\u00FA\u00FB\u00FC\u00FD\u00FE\u00FF",
    /* ISO-8859-2 码表 */ "\u00A0\u0104\u02D8\u0141\u00A4\u013D\u015A\u00A7\u00A8\u0160\u015E\u0164\u0179\u00AD\u017D\u017B\u00B0\u0105\u02DB\u0142\u00B4\u013E\u015B\u02C7\u00B8\u0161\u015F\u0165\u017A\u02DD\u017E\u017C\u0154\u00C1\u00C2\u0102\u00C4\u0139\u0106\u00C7\u010C\u00C9\u0118\u00CB\u011A\u00CD\u00CE\u010E\u0110\u0143\u0147\u00D3\u00D4\u0150\u00D6\u00D7\u0158\u016E\u00DA\u0170\u00DC\u00DD\u0162\u00DF\u0155\u00E1\u00E2\u0103\u00E4\u013A\u0107\u00E7\u010D\u00E9\u0119\u00EB\u011B\u00ED\u00EE\u010F\u0111\u0144\u0148\u00F3\u00F4\u0151\u00F6\u00F7\u0159\u016F\u00FA\u0171\u00FC\u00FD\u0163\u02D9",
    /* ISO-8859-3 码表 */ "\u00A0\u0126\u02D8\u00A3\u00A4\uFFFD\u0124\u00A7\u00A8\u0130\u015E\u011E\u0134\u00AD\uFFFD\u017B\u00B0\u0127\u00B2\u00B3\u00B4\u00B5\u0125\u00B7\u00B8\u0131\u015F\u011F\u0135\u00BD\uFFFD\u017C\u00C0\u00C1\u00C2\uFFFD\u00C4\u010A\u0108\u00C7\u00C8\u00C9\u00CA\u00CB\u00CC\u00CD\u00CE\u00CF\uFFFD\u00D1\u00D2\u00D3\u00D4\u0120\u00D6\u00D7\u011C\u00D9\u00DA\u00DB\u00DC\u016C\u015C\u00DF\u00E0\u00E1\u00E2\uFFFD\u00E4\u010B\u0109\u00E7\u00E8\u00E9\u00EA\u00EB\u00EC\u00ED\u00EE\u00EF\uFFFD\u00F1\u00F2\u00F3\u00F4\u0121\u00F6\u00F7\u011D\u00F9\u00FA\u00FB\u00FC\u016D\u015D\u02D9",
    /* ISO-8859-4 码表 */ "\u00A0\u0104\u0138\u0156\u00A4\u0128\u013B\u00A7\u00A8\u0160\u0112\u0122\u0166\u00AD\u017D\u00AF\u00B0\u0105\u02DB\u0157\u00B4\u0129\u013C\u02C7\u00B8\u0161\u0113\u0123\u0167\u014A\u017E\u014B\u0100\u00C1\u00C2\u00C3\u00C4\u00C5\u00C6\u012E\u010C\u00C9\u0118\u00CB\u0116\u00CD\u00CE\u012A\u0110\u0145\u014C\u0136\u00D4\u00D5\u00D6\u00D7\u00D8\u0172\u00DA\u00DB\u00DC\u0168\u016A\u00DF\u0101\u00E1\u00E2\u00E3\u00E4\u00E5\u00E6\u012F\u010D\u00E9\u0119\u00EB\u0117\u00ED\u00EE\u012B\u0111\u0146\u014D\u0137\u00F4\u00F5\u00F6\u00F7\u00F8\u0173\u00FA\u00FB\u00FC\u0169\u016B\u02D9",
    /* ISO-8859-5 码表 */ "\u00A0\u0401\u0402\u0403\u0404\u0405\u0406\u0407\u0408\u0409\u040A\u040B\u040C\u00AD\u040E\u040F\u0410\u0411\u0412\u0413\u0414\u0415\u0416\u0417\u0418\u0419\u041A\u041B\u041C\u041D\u041E\u041F\u0420\u0421\u0422\u0423\u0424\u0425\u0426\u0427\u0428\u0429\u042A\u042B\u042C\u042D\u042E\u042F\u0430\u0431\u0432\u0433\u0434\u0435\u0436\u0437\u0438\u0439\u043A\u043B\u043C\u043D\u043E\u043F\u0440\u0441\u0442\u0443\u0444\u0445\u0446\u0447\u0448\u0449\u044A\u044B\u044C\u044D\u044E\u044F\u2116\u0451\u0452\u0453\u0454\u0455\u0456\u0457\u0458\u0459\u045A\u045B\u045C\u00A7\u045E\u045F",
    /* ISO-8859-6 码表 */ "\u00A0\uFFFD\uFFFD\uFFFD\u00A4\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\u060C\u00AD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\u061B\uFFFD\uFFFD\uFFFD\u061F\uFFFD\u0621\u0622\u0623\u0624\u0625\u0626\u0627\u0628\u0629\u062A\u062B\u062C\u062D\u062E\u062F\u0630\u0631\u0632\u0633\u0634\u0635\u0636\u0637\u0638\u0639\u063A\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\u0640\u0641\u0642\u0643\u0644\u0645\u0646\u0647\u0648\u0649\u064A\u064B\u064C\u064D\u064E\u064F\u0650\u0651\u0652\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD",
    /* ISO-8859-7 码表 */ "\u00A0\u2018\u2019\u00A3\u20AC\u20AF\u00A6\u00A7\u00A8\u00A9\u037A\u00AB\u00AC\u00AD\uFFFD\u2015\u00B0\u00B1\u00B2\u00B3\u0384\u0385\u0386\u00B7\u0388\u0389\u038A\u00BB\u038C\u00BD\u038E\u038F\u0390\u0391\u0392\u0393\u0394\u0395\u0396\u0397\u0398\u0399\u039A\u039B\u039C\u039D\u039E\u039F\u03A0\u03A1\uFFFD\u03A3\u03A4\u03A5\u03A6\u03A7\u03A8\u03A9\u03AA\u03AB\u03AC\u03AD\u03AE\u03AF\u03B0\u03B1\u03B2\u03B3\u03B4\u03B5\u03B6\u03B7\u03B8\u03B9\u03BA\u03BB\u03BC\u03BD\u03BE\u03BF\u03C0\u03C1\u03C2\u03C3\u03C4\u03C5\u03C6\u03C7\u03C8\u03C9\u03CA\u03CB\u03CC\u03CD\u03CE\uFFFD",
    /* ISO-8859-8 码表 */ "\u00A0\uFFFD\u00A2\u00A3\u00A4\u00A5\u00A6\u00A7\u00A8\u00A9\u00D7\u00AB\u00AC\u00AD\u00AE\u00AF\u00B0\u00B1\u00B2\u00B3\u00B4\u00B5\u00B6\u00B7\u00B8\u00B9\u00F7\u00BB\u00BC\u00BD\u00BE\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\u2017\u05D0\u05D1\u05D2\u05D3\u05D4\u05D5\u05D6\u05D7\u05D8\u05D9\u05DA\u05DB\u05DC\u05DD\u05DE\u05DF\u05E0\u05E1\u05E2\u05E3\u05E4\u05E5\u05E6\u05E7\u05E8\u05E9\u05EA\uFFFD\uFFFD\u200E\u200F\uFFFD",
    /* ISO-8859-9 码表 */ "\u00A0\u00A1\u00A2\u00A3\u00A4\u00A5\u00A6\u00A7\u00A8\u00A9\u00AA\u00AB\u00AC\u00AD\u00AE\u00AF\u00B0\u00B1\u00B2\u00B3\u00B4\u00B5\u00B6\u00B7\u00B8\u00B9\u00BA\u00BB\u00BC\u00BD\u00BE\u00BF\u00C0\u00C1\u00C2\u00C3\u00C4\u00C5\u00C6\u00C7\u00C8\u00C9\u00CA\u00CB\u00CC\u00CD\u00CE\u00CF\u011E\u00D1\u00D2\u00D3\u00D4\u00D5\u00D6\u00D7\u00D8\u00D9\u00DA\u00DB\u00DC\u0130\u015E\u00DF\u00E0\u00E1\u00E2\u00E3\u00E4\u00E5\u00E6\u00E7\u00E8\u00E9\u00EA\u00EB\u00EC\u00ED\u00EE\u00EF\u011F\u00F1\u00F2\u00F3\u00F4\u00F5\u00F6\u00F7\u00F8\u00F9\u00FA\u00FB\u00FC\u0131\u015F\u00FF"
]);

/**
 * 按 ISO 8859 页码（1–9）解码高位字节（0xA0–0xFF），未分配位置映射为 U+FFFD。
 * @param page ISO 8859 页码（0xA0 高位表对应 1–9）。
 * @param byte 待解码的字节值。
 */
function decodeIso8859Byte(page: number, byte: number): string {
    if (byte < 0xa0) return String.fromCharCode(byte);
    const table = ISO_8859_UPPER[page - 1];
    if (!table) return String.fromCharCode(byte);
    return table.charAt(byte - 0xa0);
}

class Lexer {
        /** 词法器当前的扫描偏移。 */
    public pos = 0;

    /**
     * 创建词法分析器，记录源文本与解析限制。
     * @param text 源文本。
     * @param limits 解析限制。
     */
    constructor(
        public readonly text: string,
        public readonly limits: StepParseLimits
    ) {}

    /**
     * 在给定偏移处构造带行列位置与附近文本预览的 StepSyntaxError。
     * @param message 错误说明。
     * @param pos 错误发生的字符偏移。
     */
    private syntax(message: string, pos: number): StepSyntaxError {
        const { line, column } = locateOffset(this.text, pos);
        return new StepSyntaxError(
            `STEP Part 21 语法错误 (line ${line}, col ${column}, offset ${pos}): ${message} (near ${previewAt(this.text, pos)})。`,
            { line, column, offset: pos }
        );
    }

    /** 跳过空白与块注释，并推进当前扫描位置。 */
    private skipTrivia(): void {
        const text = this.text;
        const n = text.length;
        while (this.pos < n) {
            const c = text.charCodeAt(this.pos);
            if (isWhitespaceCode(c)) {
                this.pos++;
                continue;
            }
            if (c === 47 && text.charCodeAt(this.pos + 1) === 42) {
                const start = this.pos;
                this.pos += 2;
                let closed = false;
                while (this.pos < n) {
                    if (text.charCodeAt(this.pos) === 42 && text.charCodeAt(this.pos + 1) === 47) {
                        this.pos += 2;
                        closed = true;
                        break;
                    }
                    this.pos++;
                }
                if (!closed) throw this.syntax("注释 /* ... */ 未闭合", start);
                continue;
            }
            break;
        }
    }

    /**
     * 从当前扫描位置读取连续十进制数字并返回其值；无数字或超出安全整数范围时抛出语法错误。
     * @param start 词元起始偏移，用于错误定位。
     * @param what 错误信息中描述的数值名称（如“实体引用编号”）。
     */
    private readDigits(start: number, what: string): number {
        const text = this.text;
        const begin = this.pos;
        let value = 0;
        while (this.pos < text.length && isDigitCode(text.charCodeAt(this.pos))) {
            const digit = text.charCodeAt(this.pos) - 48;
            value = value * 10 + digit;
            if (!Number.isSafeInteger(value)) {
                throw this.syntax(`${what}超出安全整数范围`, begin);
            }
            this.pos++;
        }
        if (this.pos === begin) throw this.syntax(`期望${what}`, start);
        return value;
    }

    /**
     * 读取整数、小数或带指数的 Part 21 数值词元，并校验有限性与安全整数范围。
     * @param start 词元起始偏移。
     */
    private readNumber(start: number): Token {
        const text = this.text;
        const n = text.length;
        let i = start;
        let hasDigits = false;
        if (text.charCodeAt(i) === 43 || text.charCodeAt(i) === 45) i++;
        while (i < n && isDigitCode(text.charCodeAt(i))) {
            i++;
            hasDigits = true;
        }
        let hasDot = false;
        let hasExponent = false;
        if (text.charCodeAt(i) === 46) {
            hasDot = true;
            i++;
            while (i < n && isDigitCode(text.charCodeAt(i))) {
                i++;
                hasDigits = true;
            }
        }
        if (!hasDigits) throw this.syntax("非法数字字面量", start);
        if (text.charCodeAt(i) === 69 || text.charCodeAt(i) === 101) {
            hasExponent = true;
            i++;
            if (text.charCodeAt(i) === 43 || text.charCodeAt(i) === 45) i++;
            const expStart = i;
            while (i < n && isDigitCode(text.charCodeAt(i))) i++;
            if (i === expStart) throw this.syntax("科学计数法指数缺少数字", start);
        }
        const next = text.charCodeAt(i);
        if (next === 46 || isLetterCode(next) || next === 33) {
            throw this.syntax("数字字面量后紧跟非法字符", start);
        }
        const raw = text.slice(start, i);
        const value = Number(raw);
        if (!Number.isFinite(value)) throw this.syntax(`数值超出有限范围: ${raw}`, start);
        if (!hasDot && !hasExponent && !Number.isSafeInteger(value)) {
            throw this.syntax(`整数超出安全范围: ${raw}`, start);
        }
        this.pos = i;
        return { kind: "number", value, pos: start };
    }

    /**
     * 读取 `.NAME.` 形式的枚举或逻辑值词元，名称统一转为大写。
     * @param start 词元起始偏移。
     */
    private readEnum(start: number): Token {
        const text = this.text;
        let i = start + 1;
        const nameStart = i;
        while (i < text.length) {
            const c = text.charCodeAt(i);
            if (c === 46) break;
            if (!(isLetterCode(c) || isDigitCode(c) || c === 43 || c === 45)) {
                throw this.syntax("枚举值 .NAME. 含非法字符", start);
            }
            i++;
        }
        if (i === nameStart || text.charCodeAt(i) !== 46) {
            throw this.syntax("枚举值 .NAME. 未闭合或为空", start);
        }
        const name = text.slice(nameStart, i).toUpperCase();
        this.pos = i + 1;
        return { kind: "enum", value: name, pos: start };
    }

    /**
     * 解码 `\X2\...\X0\` 与 `\X4\...\X0\` 转义块中的 4 位或 8 位十六进制码元，并忽略块内换行。
     * @param contentStart 转义块内容起始偏移。
     * @param contentEnd 转义块内容结束偏移。
     * @param digits 每个码元占用的十六进制位数（4 或 8）。
     * @param start 词元起始偏移，用于错误定位。
     */
    private decodeHexBlock(contentStart: number, contentEnd: number, digits: 4 | 8, start: number): string {
        const text = this.text;
        // 换行可出现在词元内部任意位置（Part 21 edition 3, 5.6），且在解析时被忽略。
        let cleaned = text.slice(contentStart, contentEnd);
        if (cleaned.indexOf("\r") >= 0 || cleaned.indexOf("\n") >= 0) {
            cleaned = cleaned.replace(/[\r\n]/g, "");
        }
        const length = cleaned.length;
        if (length === 0 || length % digits !== 0) {
            throw this.syntax(`字符串 \\X${digits === 4 ? 2 : 4}\\ 转义块长度必须为 ${digits} 的倍数`, start);
        }
        const out: string[] = [];
        for (let p = 0; p < length; p += digits) {
            let value = 0;
            for (let k = 0; k < digits; k++) {
                const h = hexValue(cleaned.charCodeAt(p + k));
                if (h < 0) throw this.syntax("字符串十六进制转义含非法字符", contentStart + p + k);
                value = value * 16 + h;
            }
            if (digits === 8) {
                if (value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) {
                    throw this.syntax("字符串 \\X4\\ 转义不是合法的 Unicode 标量值", contentStart + p);
                }
                out.push(String.fromCodePoint(value));
            } else {
                out.push(String.fromCharCode(value));
            }
        }
        return out.join("");
    }

    /**
     * 解析字符串中的反斜杠转义序列（`\\`、`\S\c`、`\P[A-I]\`、`\X\hh`、`\X2\`/`\X4\`、`\N\`/`\F\` 等），返回解码文本及下一个扫描位置。
     * @param pos 反斜杠字符所在偏移。
     * @param state 字符串解码状态（当前 ISO 8859 代码页）。
     */
    private readStringEscape(pos: number, state: { 
        /** 当前生效的 ISO 8859 代码页（1–9）。 */
        codePage: number }): { 
        /** 转义序列解码出的文本。 */
        text: string; 
        /** 转义序列之后的下一个扫描位置。 */
        nextPos: number } {
        const text = this.text;
        const n = text.length;
        const next = text.charAt(pos + 1);
        if (next === "\\") return { text: "\\", nextPos: pos + 2 };
        if (next === "S" && text.charAt(pos + 2) === "\\") {
            if (pos + 3 >= n) throw this.syntax("字符串 \\S\\ 转义缺少字符", pos);
            const code = (text.charCodeAt(pos + 3) & 0x7f) + 128;
            return { text: decodeIso8859Byte(state.codePage, code), nextPos: pos + 4 };
        }
        if (next === "P" && text.charAt(pos + 3) === "\\" && pos + 2 < n) {
            const selector = text.charAt(pos + 2).toUpperCase();
            const pageIndex = selector.charCodeAt(0) - 65;
            if (selector.length === 1 && pageIndex >= 0 && pageIndex <= 8) {
                state.codePage = pageIndex + 1;
                return { text: "", nextPos: pos + 4 };
            }
            throw this.syntax(
                `不支持的字符串代码页选择器 \\P${selector}\\（仅支持 \\PA\\..\\PI\\，对应 ISO 8859-1..9）`,
                pos
            );
        }
        if (next === "N" && text.charAt(pos + 2) === "\\") return { text: "", nextPos: pos + 3 };
        if (next === "F" && text.charAt(pos + 2) === "\\") return { text: "", nextPos: pos + 3 };
        if (next === "X" && text.charAt(pos + 2) === "\\") {
            const h1 = hexValue(text.charCodeAt(pos + 3));
            const h2 = hexValue(text.charCodeAt(pos + 4));
            if (h1 < 0 || h2 < 0) throw this.syntax("字符串 \\X\\hh 转义需要两个十六进制数字", pos);
            return { text: String.fromCharCode(h1 * 16 + h2), nextPos: pos + 5 };
        }
        if (next === "X" && text.charAt(pos + 2) === "2" && text.charAt(pos + 3) === "\\") {
            const end = text.indexOf("\\X0\\", pos + 4);
            if (end < 0) throw this.syntax("字符串 \\X2\\...\\X0\\ 转义未闭合", pos);
            return { text: this.decodeHexBlock(pos + 4, end, 4, pos), nextPos: end + 4 };
        }
        if (next === "X" && text.charAt(pos + 2) === "4" && text.charAt(pos + 3) === "\\") {
            const end = text.indexOf("\\X0\\", pos + 4);
            if (end < 0) throw this.syntax("字符串 \\X4\\...\\X0\\ 转义未闭合", pos);
            return { text: this.decodeHexBlock(pos + 4, end, 8, pos), nextPos: end + 4 };
        }
        // 未知转义：保留反斜杠，让扫描器按普通字符处理下一字符。
        return { text: "\\", nextPos: pos + 1 };
    }

    /**
     * 读取单引号字符串：处理 `''` 转义、反斜杠转义与 edition 3 码页切换，并检查长度上限。
     * @param start 词元起始偏移。
     */
    private readString(start: number): Token {
        const text = this.text;
        const n = text.length;
        let pos = start + 1;
        let segmentStart = pos;
        const chunks: string[] = [];
        const state = { codePage: 1 };
        const sourceLimit = this.limits.maxStringLength * 4 + 1024;
        while (pos < n) {
            if (pos - start > sourceLimit) throw this.syntax("字符串长度超出上限", start);
            const c = text.charCodeAt(pos);
            if (c === 10 || c === 13) {
                // edition 3 将字符串内的原始换行视为词元分隔符。
                chunks.push(text.slice(segmentStart, pos));
                pos++;
                if (c === 13 && text.charCodeAt(pos) === 10) pos++;
                segmentStart = pos;
                continue;
            }
            if (c === 39) { // 撇号（单引号）
                if (text.charCodeAt(pos + 1) === 39) {
                    chunks.push(text.slice(segmentStart, pos), "'");
                    pos += 2;
                    segmentStart = pos;
                    continue;
                }
                chunks.push(text.slice(segmentStart, pos));
                pos++;
                this.pos = pos;
                const value = chunks.join("");
                if (value.length > this.limits.maxStringLength) {
                    throw this.syntax(`字符串解码长度 ${value.length} 超出上限 ${this.limits.maxStringLength}`, start);
                }
                return { kind: "string", value, pos: start };
            }
            if (c === 92) { // 反斜杠
                chunks.push(text.slice(segmentStart, pos));
                const decoded = this.readStringEscape(pos, state);
                if (decoded.text) chunks.push(decoded.text);
                pos = decoded.nextPos;
                segmentStart = pos;
                continue;
            }
            pos++;
        }
        throw this.syntax("字符串 '...' 未闭合", start);
    }

    /**
     * 读取双引号二进制字面量内容并检查长度上限。
     * @param start 词元起始偏移。
     */
    private readBinary(start: number): Token {
        const text = this.text;
        let pos = start + 1;
        const contentStart = pos;
        while (pos < text.length && text.charCodeAt(pos) !== 34) {
            if (pos - contentStart > this.limits.maxStringLength) {
                throw this.syntax("二进制字面量长度超出上限", start);
            }
            pos++;
        }
        if (pos >= text.length) throw this.syntax('二进制字面量 "..." 未闭合', start);
        const value = text.slice(contentStart, pos);
        this.pos = pos + 1;
        return { kind: "binary", value, pos: start };
    }

    /** 跳过空白与注释后扫描并返回下一个词元；到达文件末尾时返回 eof 词元。 */
    public next(): Token {
        this.skipTrivia();
        const text = this.text;
        const n = text.length;
        const start = this.pos;
        if (start >= n) return { kind: "eof", value: "", pos: start };
        const c = text.charCodeAt(start);

        if (c === 40 || c === 41 || c === 44 || c === 59 || c === 61 ||
            c === 123 || c === 125 || c === 58) {
            this.pos++;
            return { kind: "punct", value: text.charAt(start), pos: start };
        }
        if (c === 36) { this.pos++; return { kind: "omitted", value: "$", pos: start }; }
        if (c === 42) { this.pos++; return { kind: "derived", value: "*", pos: start }; }
        if (c === 35) { // # entity instance name or #CONSTANT entity name
            this.pos++;
            const next = text.charCodeAt(this.pos);
            if (next >= 65 && next <= 90) {
                let end = this.pos + 1;
                while (end < n) {
                    const ch = text.charCodeAt(end);
                    if ((ch >= 65 && ch <= 90) || isDigitCode(ch) || ch === 95) end++;
                    else break;
                }
                const name = "#" + text.slice(this.pos, end);
                this.pos = end;
                return { kind: "const-ref", value: name, pos: start };
            }
            const id = this.readDigits(start, "实体引用编号 ");
            if (id <= 0) throw this.syntax("实体引用编号必须为正整数", start);
            return { kind: "ref", value: id, pos: start };
        }
        if (c === 64) { // @ 值实例名或 @CONSTANT 常量名
            this.pos++;
            const next = text.charCodeAt(this.pos);
            if (isDigitCode(next)) {
                const id = this.readDigits(start, "值实例名 ");
                if (id <= 0) throw this.syntax("值实例名必须为正整数", start);
                return { kind: "value-ref", value: id, pos: start };
            }
            if (next >= 65 && next <= 90) {
                let end = this.pos + 1;
                while (end < n) {
                    const ch = text.charCodeAt(end);
                    if ((ch >= 65 && ch <= 90) || isDigitCode(ch) || ch === 95) end++;
                    else break;
                }
                const name = "@" + text.slice(this.pos, end);
                this.pos = end;
                return { kind: "const-ref", value: name, pos: start };
            }
            throw this.syntax("非法字符 '@'：值实例名需为 @<数字> 或 @<常量名>", start);
        }
        if (c === 60) { // <资源 / anchor 名称>
            let end = start + 1;
            while (end < n && text.charCodeAt(end) !== 62) {
                const ch = text.charCodeAt(end);
                if (ch === 10 || ch === 13) throw this.syntax("资源标识符 <...> 内不允许换行", start);
                end++;
            }
            if (end >= n) throw this.syntax("资源标识符 <...> 未闭合", start);
            if (end === start + 1) throw this.syntax("资源标识符 <...> 不能为空", start);
            const raw = text.slice(start + 1, end);
            this.pos = end + 1;
            return { kind: "resource", value: raw, pos: start };
        }
        if (c === 39) return this.readString(start);
        if (c === 34) return this.readBinary(start);
        if (c === 46) { // . 或从小数点开始的数字
            if (isDigitCode(text.charCodeAt(start + 1))) return this.readNumber(start);
            return this.readEnum(start);
        }
        if (c === 43 || c === 45 || isDigitCode(c)) return this.readNumber(start);
        if (isIdentStart(c)) {
            let pos = start + 1;
            while (pos < n && isIdentPart(text.charCodeAt(pos))) pos++;
            const value = text.slice(start, pos).toUpperCase();
            this.pos = pos;
            return { kind: "ident", value, pos: start };
        }
        throw this.syntax(`非法字符 U+${c.toString(16).toUpperCase().padStart(4, "0")}`, start);
    }
}

// ---------------------------------------------------------------------------
// 解析器
// ---------------------------------------------------------------------------

/**
 * 将词元渲染为可读的文本描述，用于语法错误信息。
 * @param token 待描述的词元。
 */
function tokenDescription(token: Token): string {
    switch (token.kind) {
        case "eof": return "文件结尾";
        case "punct": return `'${token.value}'`;
        case "ref": return `#${token.value}`;
        case "value-ref": return `@${token.value}`;
        case "const-ref": return String(token.value);
        case "resource": return `<${token.value}>`;
        case "ident": return String(token.value);
        case "string": return "字符串";
        case "number": return String(token.value);
        case "enum": return `.${token.value}.`;
        case "binary": return "二进制字面量";
        case "omitted": return "$";
        case "derived": return "*";
    }
}

class Part21Parser {
        /** 词法分析器。 */
    private readonly lexer: Lexer;
        /** 正在构建的 Part 21 文档。 */
    private readonly doc: StepDocument;
        /** 当前向前看词元。 */
    private current: Token;

    /**
     * 创建递归下降解析器，初始化词法器、文档容器与首个前瞻词元。
     * @param text 源文本。
     * @param limits 解析限制。
     */
    constructor(
        private readonly text: string,
        private readonly limits: StepParseLimits
    ) {
        this.lexer = new Lexer(text, limits);
        this.doc = new StepDocument(limits, text);
        this.current = this.lexer.next();
    }

    /**
     * 在给定偏移处构造带实体编号上下文的 StepSyntaxError。
     * @param message 错误说明。
     * @param pos 错误发生的字符偏移。
     * @param entityId 可选的当前实体编号。
     */
    private syntax(message: string, pos: number, entityId?: number): StepSyntaxError {
        const { line, column } = locateOffset(this.text, pos);
        const entity = entityId !== undefined ? `, 实体 #${entityId}` : "";
        return new StepSyntaxError(
            `STEP Part 21 语法错误 (line ${line}, col ${column}, offset ${pos}${entity}): ${message} (near ${previewAt(this.text, pos)})。`,
            { entityId, line, column, offset: pos }
        );
    }

    /** 消费当前词元并向前读取下一个词元。 */
    private take(): Token {
        const token = this.current;
        this.current = this.lexer.next();
        return token;
    }

    /**
     * 判断当前词元是否为指定（大写）标识符。
     * @param name 标识符名称。
     */
    private isIdent(name: string): boolean {
        return this.current.kind === "ident" && this.current.value === name;
    }

    /**
     * 判断当前词元是否为指定标点字符。
     * @param char 标点字符。
     */
    private isPunct(char: string): boolean {
        return this.current.kind === "punct" && this.current.value === char;
    }

    /** 判断当前词元是否为文件结尾。 */
    private isEof(): boolean {
        return (this.current as Token).kind === "eof";
    }

    /**
     * 要求当前词元为指定标点并消费，返回该词元；否则抛出语法错误。
     * @param char 期望的标点字符。
     * @param entityId 可选的当前实体编号。
     */
    private expectPunct(char: string, entityId?: number): Token {
        if (!this.isPunct(char)) {
            throw this.syntax(`期望 '${char}'，实际为 ${tokenDescription(this.current)}`, this.current.pos, entityId);
        }
        return this.take();
    }

    /**
     * 要求当前词元为标识符/关键字并返回其文本；否则抛出语法错误。
     * @param entityId 可选的当前实体编号。
     */
    private expectIdent(entityId?: number): string {
        if (this.current.kind !== "ident") {
            throw this.syntax(`期望关键字/标识符，实际为 ${tokenDescription(this.current)}`, this.current.pos, entityId);
        }
        return String(this.take().value);
    }

    /**
     * 要求当前词元为指定关键字并消费；否则抛出语法错误。
     * @param name 期望的关键字。
     * @param entityId 可选的当前实体编号。
     */
    private expectKeyword(name: string, entityId?: number): void {
        if (!this.isIdent(name)) {
            throw this.syntax(`期望关键字 ${name}，实际为 ${tokenDescription(this.current)}`, this.current.pos, entityId);
        }
        this.take();
    }

    /**
     * 校验括号/列表嵌套深度不超过限制，否则抛出语法错误。
     * @param depth 即将进入的嵌套深度。
     * @param pos 用于错误定位的字符偏移。
     * @param entityId 可选的当前实体编号。
     */
    private checkDepth(depth: number, pos: number, entityId?: number): void {
        if (depth > this.limits.maxNestingDepth) {
            throw this.syntax(`嵌套深度超过上限 ${this.limits.maxNestingDepth}`, pos, entityId);
        }
    }

    /**
     * 解析括号包围的参数列表 `(v1, v2, ...)`，同时校验嵌套深度与列表长度限制。
     * @param depth 当前嵌套深度。
     * @param entityId 可选的当前实体编号。
     */
    private parseParenValues(depth: number, entityId?: number): StepValue[] {
        const openPos = this.current.pos;
        this.expectPunct("(", entityId);
        const nextDepth = depth + 1;
        this.checkDepth(nextDepth, openPos, entityId);
        const values: StepValue[] = [];
        if (this.isPunct(")")) {
            this.take();
            return values;
        }
        while (true) {
            values.push(this.parseValue(nextDepth, entityId));
            if (values.length > this.limits.maxListLength) {
                throw this.syntax(`参数列表元素数量超过上限 ${this.limits.maxListLength}`, openPos, entityId);
            }
            if (this.isPunct(",")) {
                this.take();
                if (this.isPunct(")")) {
                    throw this.syntax("列表末尾存在多余逗号", this.current.pos, entityId);
                }
                continue;
            }
            if (this.isPunct(")")) {
                this.take();
                return values;
            }
            if (this.current.kind === "eof") {
                throw this.syntax("列表括号 '(' 未闭合（文件截断）", openPos, entityId);
            }
            throw this.syntax(`期望 ',' 或 ')'，实际为 ${tokenDescription(this.current)}`, this.current.pos, entityId);
        }
    }

    /**
     * 解析单个 Part 21 参数值（字符串、数字、引用、枚举、类型化参数或列表等），并检查嵌套深度。
     * @param depth 当前嵌套深度。
     * @param entityId 可选的当前实体编号。
     */
    private parseValue(depth: number, entityId?: number): StepValue {
        const token = this.current;
        switch (token.kind) {
            case "string":
            case "number":
                this.take();
                return token.value;
            case "ref":
                this.take();
                return { kind: "ref", id: token.value as number };
            case "value-ref":
                this.take();
                return { kind: "value-ref", id: token.value as number };
            case "const-ref":
                this.take();
                return { kind: "const-ref", name: String(token.value) };
            case "resource":
                this.take();
                return { kind: "resource", value: String(token.value) };
            case "enum":
                this.take();
                return { kind: "enum", name: String(token.value) };
            case "omitted":
                this.take();
                return { kind: "omitted" };
            case "derived":
                this.take();
                return { kind: "derived" };
            case "binary":
                this.take();
                return { kind: "binary", value: String(token.value) };
            case "punct":
                if (token.value === "(") return this.parseParenValues(depth, entityId);
                break;
            case "ident": {
                const type = String(this.take().value);
                if (!this.isPunct("(")) {
                    throw this.syntax(`标识符 ${type} 作为参数出现时必须为 typed parameter（后接 '('）`, token.pos, entityId);
                }
                const args = this.parseParenValues(depth, entityId);
                return { kind: "typed", type, args };
            }
            case "eof":
                throw this.syntax("参数值意外到达文件结尾（文件截断）", token.pos, entityId);
        }
        throw this.syntax(`此处不期望出现 ${tokenDescription(token)}`, token.pos, entityId);
    }

    /** 解析 DATA 段中的一个实体实例声明（简单或复杂实体），校验重复 id 与实体数量上限后写入文档。 */
    private parseEntity(): void {
        const refToken = this.current;
        if (refToken.kind !== "ref") {
            throw this.syntax(`DATA 实体声明期望 #id，实际为 ${tokenDescription(refToken)}`, refToken.pos);
        }
        const id = refToken.value as number;
        this.take();
        if (this.doc.entities.has(id)) {
            throw this.syntax(`重复的实体 id #${id}`, refToken.pos, id);
        }
        this.expectPunct("=", id);

        let entity: StepEntity;
        if (this.isPunct("(")) {
            const openPos = this.current.pos;
            this.take();
            this.checkDepth(1, openPos, id);
            const parts: StepComplexPart[] = [];
            const seen = new Set<string>();
            while (true) {
                if (this.isPunct(")")) {
                    this.take();
                    break;
                }
                if (this.isPunct(",")) {
                    // 容忍部分导出器在复杂实体分量之间使用可选逗号。
                    this.take();
                    continue;
                }
                if (this.current.kind === "eof") {
                    throw this.syntax("复杂实体 '(' 未闭合（文件截断）", openPos, id);
                }
                const partPos = this.current.pos;
                const type = this.expectIdent(id);
                if (!this.isPunct("(")) {
                    throw this.syntax(`复杂实体组件 ${type} 缺少参数列表`, this.current.pos, id);
                }
                const args = this.parseParenValues(1, id);
                if (seen.has(type)) {
                    throw this.syntax(`复杂实体 #${id} 含重复组件类型 ${type}`, partPos, id);
                }
                seen.add(type);
                parts.push({ type, args });
                if (this.isPunct(";") || this.isEof()) {
                    throw this.syntax("复杂实体缺少右括号 ')'", this.current.pos, id);
                }
            }
            if (parts.length === 0) throw this.syntax(`复杂实体 #${id} 不含任何组件`, openPos, id);
            entity = { id, type: "", args: [], parts, isComplex: true };
        } else {
            const type = this.expectIdent(id);
            if (!this.isPunct("(")) {
                throw this.syntax(`实体 #${id} 类型 ${type} 后缺少参数列表 '('`, this.current.pos, id);
            }
            const args = this.parseParenValues(0, id);
            entity = { id, type, args, parts: [{ type, args }], isComplex: false };
        }

        if (!this.isPunct(";")) {
            throw this.syntax(`实体 #${id} 末尾缺少 ';'，实际为 ${tokenDescription(this.current)}`, this.current.pos, id);
        }
        this.take();

        if (this.doc.entities.size >= this.limits.maxEntities) {
            throw this.syntax(`实体数量超过上限 ${this.limits.maxEntities}`, refToken.pos, id);
        }
        this.doc.entities.set(id, entity);
    }

    /** 解析 HEADER 段中的一条记录（如 FILE_SCHEMA(...)）。 */
    private parseHeaderEntity(): void {
        const type = this.expectIdent();
        if (!this.isPunct("(")) {
            throw this.syntax(`HEADER 记录 ${type} 缺少参数列表`, this.current.pos);
        }
        const args = this.parseParenValues(0);
        this.expectPunct(";");
        this.doc.header.push({ type, args });
    }

    /** 解析 edition 3 的 ANCHOR 段条目并写入文档。 */
    private parseAnchorSection(): void {
        if (this.isPunct("(")) this.parseParenValues(0);
        this.expectPunct(";");
        const seen = new Set<string>();
        while (true) {
            if (this.isEof()) {
                throw this.syntax("ANCHOR 段缺少 ENDSEC;（文件截断）", this.current.pos);
            }
            if (this.isIdent("ENDSEC")) {
                this.take();
                this.expectPunct(";");
                return;
            }
            const nameToken = this.current;
            if (nameToken.kind !== "resource") {
                throw this.syntax(`ANCHOR 段条目期望 <anchor_name>，实际为 ${tokenDescription(nameToken)}`, nameToken.pos);
            }
            this.take();
            const name = String(nameToken.value);
            if (seen.has(name)) {
                throw this.syntax(`ANCHOR 段含重复的 anchor 名称 <${name}>`, nameToken.pos);
            }
            this.expectPunct("=");
            const value = this.parseAnchorItem();
            const tags: { [tag: string]: StepValue } = {};
            while (this.isPunct("{")) {
                this.take();
                const tagToken = this.current;
                if (tagToken.kind !== "ident") {
                    throw this.syntax(`ANCHOR 标签期望名称，实际为 ${tokenDescription(tagToken)}`, tagToken.pos);
                }
                this.take();
                // TAG_NAME 保留其原始字母大小写（不同于 schema 关键字）。
                const tagName = this.text.slice(tagToken.pos, tagToken.pos + String(tagToken.value).length);
                this.expectPunct(":");
                tags[tagName] = this.parseAnchorItem();
                this.expectPunct("}");
            }
            this.expectPunct(";");
            this.doc.anchors.push({ name, value, tags });
            seen.add(name);
        }
    }

    /** 解析 ANCHOR 条目中的一个值项（允许嵌套列表与类型化值）。 */
    private parseAnchorItem(): StepValue {
        return this.parseValue(1);
    }

    /** 解析 edition 3 的 REFERENCE 段条目并写入文档。 */
    private parseReferenceSection(): void {
        if (this.isPunct("(")) this.parseParenValues(0);
        this.expectPunct(";");
        const seen = new Set<string>();
        while (true) {
            if (this.isEof()) {
                throw this.syntax("REFERENCE 段缺少 ENDSEC;（文件截断）", this.current.pos);
            }
            if (this.isIdent("ENDSEC")) {
                this.take();
                this.expectPunct(";");
                return;
            }
            const lhs = this.current;
            if (lhs.kind !== "ref" && lhs.kind !== "value-ref" && lhs.kind !== "const-ref") {
                throw this.syntax(`REFERENCE 段条目期望 #id/@id/#CONST，实际为 ${tokenDescription(lhs)}`, lhs.pos);
            }
            this.take();
            let kind: StepReference["kind"];
            let id: number | undefined;
            let constant: string | undefined;
            let name: string;
            if (lhs.kind === "ref") {
                kind = "entity";
                id = lhs.value as number;
                name = `#${id}`;
            } else if (lhs.kind === "value-ref") {
                kind = "value";
                id = lhs.value as number;
                name = `@${id}`;
            } else {
                kind = "constant";
                constant = String(lhs.value);
                name = constant;
            }
            if (seen.has(name)) {
                throw this.syntax(`REFERENCE 段含重复的名称 ${name}`, lhs.pos);
            }
            this.expectPunct("=");
            const resourceToken = this.current;
            if (resourceToken.kind !== "resource") {
                throw this.syntax(`REFERENCE 条目 ${name} 期望资源标识符 <...>，实际为 ${tokenDescription(resourceToken)}`, resourceToken.pos);
            }
            this.take();
            this.expectPunct(";");
            this.doc.references.push({ name, kind, id, constant, resource: String(resourceToken.value) });
            seen.add(name);
        }
    }

    /** 跳过 SIGNATURE 段的 Base64/CMS 原始内容：按字符串、注释与二进制字面量规则扫描到 ENDSEC;，并把原始段信息记入 rawSignatures。 */
    private skipSignatureSection(): void {
        // SIGNATURE 段携带 Base64 CMS 载荷（或其他不透明内容），其字符
        // （`+`、`/`、`=`、PEM 装甲、字符串/注释）并不属于 Part 21 词元。
        // 这里按原始文本扫描到 ENDSEC; 终止符，同时正确处理注释、字符串与二进制字面量。
        const text = this.text;
        const n = text.length;
        const keywordToken = this.current;
        const startPos = keywordToken.pos;
        if (keywordToken.kind !== "ident" || keywordToken.value !== "SIGNATURE") {
            throw this.syntax(`期望 SIGNATURE 段起始关键字，实际为 ${tokenDescription(keywordToken)}`, startPos);
        }
        let pos = startPos + "SIGNATURE".length;

        const skipTriviaAt =
            /**
             * 在指定位置跳过空白与块注释，返回下一个有效字符的偏移。
             * @param p 起始字符偏移。
             */
            (p: number): number => {
            while (p < n) {
                const c = text.charCodeAt(p);
                if (c === 32 || c === 9 || c === 10 || c === 13 || c === 11 || c === 12) {
                    p++;
                    continue;
                }
                if (c === 47 && text.charCodeAt(p + 1) === 42) {
                    const commentStart = p;
                    p += 2;
                    let closed = false;
                    while (p < n) {
                        if (text.charCodeAt(p) === 42 && text.charCodeAt(p + 1) === 47) {
                            p += 2;
                            closed = true;
                            break;
                        }
                        p++;
                    }
                    if (!closed) throw this.syntax("注释 /* ... */ 未闭合", commentStart);
                    continue;
                }
                break;
            }
            return p;
        };

        let payloadStart = 0;
        pos = skipTriviaAt(pos);
        if (text.charCodeAt(pos) === 59) { // 同时接受 "SIGNATURE;" 与旧式 "SIGNATURE <payload>"。
            pos++;
        }
        payloadStart = skipTriviaAt(pos);
        // SIGNATURE 段是 Part 21 文件中最大的不透明区域。这里不对原始 Base64 载荷
        // 施加字符串/实体限制；签名验证器在解码时会检查输入长度限制。
        while (pos < n) {
            const c = text.charCodeAt(pos);
            if (c === 47 && text.charCodeAt(pos + 1) === 42) {
                const commentStart = pos;
                pos += 2;
                let closed = false;
                while (pos < n) {
                    if (text.charCodeAt(pos) === 42 && text.charCodeAt(pos + 1) === 47) {
                        pos += 2;
                        closed = true;
                        break;
                    }
                    pos++;
                }
                if (!closed) throw this.syntax("注释 /* ... */ 未闭合", commentStart);
                continue;
            }
            if (c === 39) { // 跳过字符串字面量（包含双写的单引号）
                const stringStart = pos;
                pos++;
                let closed = false;
                while (pos < n) {
                    if (text.charCodeAt(pos) === 39) {
                        if (text.charCodeAt(pos + 1) === 39) {
                            pos += 2;
                            continue;
                        }
                        pos++;
                        closed = true;
                        break;
                    }
                    pos++;
                }
                if (!closed) throw this.syntax("字符串 '...' 未闭合", stringStart);
                continue;
            }
            if (c === 34) { // 跳过二进制字面量
                const binaryStart = pos;
                const closePos = text.indexOf('"', pos + 1);
                if (closePos < 0) throw this.syntax('二进制字面量 "..." 未闭合', binaryStart);
                pos = closePos + 1;
                continue;
            }
            if (c === 69 || c === 101) { // 'E' / 'e'，可能是 ENDSEC 的起始
                const candidate = text.slice(pos, pos + 6).toUpperCase();
                // Base64 内容不含分号，因此即使载荷以紧邻终止符的字母结尾，
                // ENDSEC 后跟可选空白和 ';' 的识别也无歧义。
                if (candidate === "ENDSEC") {
                    const afterKeyword = pos + 6;
                    const afterNext = text.charCodeAt(afterKeyword);
                    if (!isLetterCode(afterNext) && !isDigitCode(afterNext) && afterNext !== 45) {
                        const termPos = skipTriviaAt(afterKeyword);
                        if (text.charCodeAt(termPos) === 59) {
                            const rawPayload = text.slice(payloadStart, pos)
                                .replace(/\/\*[\s\S]*?\*\//g, "")
                                .trim();
                            const base64 = rawPayload.replace(/\s+/g, "");
                            const endPos = termPos + 1;
                            this.doc.rawSignatures.push({
                                startOffset: startPos,
                                endOffset: endPos,
                                payload: rawPayload,
                                base64,
                                sourceText: text,
                                sourceUri: this.doc.sourceUri
                            });
                            this.lexer.pos = endPos;
                            this.current = this.lexer.next();
                            return;
                        }
                    }
                }
            }
            pos++;
        }
        throw this.syntax("SIGNATURE 段缺少 ENDSEC;（文件截断）", startPos);
    }

    /** 解析完整的 Part 21 交换结构（ISO-10303-21 头、HEADER 与全部 DATA/ANCHOR/REFERENCE/SIGNATURE 段）并返回 StepDocument。 */
    public parse(): StepDocument {
        this.expectKeyword("ISO-10303-21");
        this.expectPunct(";");

        this.expectKeyword("HEADER");
        this.expectPunct(";");
        while (true) {
            if (this.current.kind === "eof") {
                throw this.syntax("HEADER 段缺少 ENDSEC;（文件截断）", this.current.pos);
            }
            if (this.isIdent("ENDSEC")) {
                this.take();
                this.expectPunct(";");
                break;
            }
            if (this.isIdent("END-ISO-10303-21")) {
                throw this.syntax("HEADER 段在 END-ISO-10303-21 前缺少 ENDSEC;", this.current.pos);
            }
            this.parseHeaderEntity();
            if (this.doc.header.length > 100_000) {
                throw this.syntax("HEADER 记录数量异常（超过 100000）", this.current.pos);
            }
        }

        let sawDataSection = false;
        let sawEndIso = false;
        while (!this.isEof()) {
            if (this.current.kind !== "ident") {
                throw this.syntax(`顶层期望 DATA 或 END-ISO-10303-21，实际为 ${tokenDescription(this.current)}`, this.current.pos);
            }
            const keyword = String(this.current.value);
            if (keyword === "DATA") {
                this.take();
                if (this.isPunct("(")) this.parseParenValues(0);
                this.expectPunct(";");
                sawDataSection = true;
                this.doc.dataSectionCount++;
                while (true) {
                    if (this.isEof()) {
                        throw this.syntax("DATA 段缺少 ENDSEC;（文件截断）", this.current.pos);
                    }
                    if (this.isIdent("ENDSEC")) {
                        this.take();
                        this.expectPunct(";");
                        break;
                    }
                    if (this.isIdent("END-ISO-10303-21")) {
                        throw this.syntax("DATA 段在 END-ISO-10303-21 前缺少 ENDSEC;", this.current.pos);
                    }
                    this.parseEntity();
                }
            } else if (keyword === "END-ISO-10303-21") {
                this.take();
                this.expectPunct(";");
                sawEndIso = true;
                break;
            } else if (keyword === "ANCHOR") {
                this.take();
                this.parseAnchorSection();
            } else if (keyword === "REFERENCE") {
                this.take();
                this.parseReferenceSection();
            } else if (keyword === "SIGNATURE") {
                this.skipSignatureSection();
            } else {
                throw this.syntax(`未知顶层段 ${keyword}`, this.current.pos);
            }
        }

        if (!sawEndIso) {
            throw this.syntax("缺少 END-ISO-10303-21; 结束标记", this.current.pos);
        }
        while (this.current.kind === "ident" && this.current.value === "SIGNATURE") {
            this.skipSignatureSection();
        }
        if (!this.isEof()) {
            throw this.syntax(`END-ISO-10303-21; 后存在多余内容 ${tokenDescription(this.current)}`, this.current.pos);
        }
        if (!sawDataSection) {
            // 仅含 HEADER 的交换结构在语法上是允许的，但本加载器会记录零几何，
            // 而不是视为错误。
            this.doc.dataSectionCount = 0;
        }
        return this.doc;
    }
}

/**
 * 从文本或二进制输入解析 STEP Part 21 交换结构；遇到语法错误、截断或超出限制时抛出 StepSyntaxError。
 * @param content 交换结构内容（字符串或二进制缓冲区）。
 * @param limits 可选的解析限制覆盖项。
 */
export function parsePart21(
    content: string | ArrayBuffer | ArrayBufferView,
    limits?: Partial<StepParseLimits>
): StepDocument {
    const resolved = resolveStepLimits(limits);
    let text: string;
    if (typeof content === "string") {
        if (content.length > resolved.maxInputLength) {
            throw new StepSyntaxError(
                `STEP Part 21: 输入字符串长度 ${content.length} 超出上限 ${resolved.maxInputLength}。`,
                { offset: 0 }
            );
        }
        text = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
    } else if (content instanceof ArrayBuffer || ArrayBuffer.isView(content)) {
        const bytes = toUint8Array(content);
        if (bytes.byteLength > resolved.maxInputLength) {
            throw new StepSyntaxError(
                `STEP Part 21: 输入字节数 ${bytes.byteLength} 超出上限 ${resolved.maxInputLength}。`,
                { offset: 0 }
            );
        }
        text = decodeText(bytes);
        if (text.length > resolved.maxInputLength) {
            throw new StepSyntaxError(
                `STEP Part 21: 解码后字符数 ${text.length} 超出上限 ${resolved.maxInputLength}。`,
                { offset: 0 }
            );
        }
        if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    } else {
        throw new TypeError("STEP Part 21: 输入必须为 string、ArrayBuffer 或 ArrayBufferView。");
    }
    return new Part21Parser(text, resolved).parse();
}
