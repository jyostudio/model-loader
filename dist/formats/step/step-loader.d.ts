import { type Model } from "../../core/model.js";
import type { ModelLoadOptions } from "../../core/load-options.js";
import { type StepAnchor, type StepParseLimits } from "./part21.js";
import { type StepTopologyOptions } from "./brep-topology.js";
import { type StepSignatureVerificationOptions } from "./signatures.js";
/** 曲边与非平面 B-rep 面的离散控制选项。 */
export interface StepTessellationOptions {
    /** CIRCLE/ELLIPSE 边采样的角度步长（弧度），默认 π/24（7.5°）。 */
    conicAngleTolerance?: number;
    /** 整圆圆锥曲线边的最大线性段数，默认 64。 */
    conicMaxSegments?: number;
    /** 样条或扫掠边界曲线采样时的最大段数，默认 256。 */
    curveMaxSegments?: number;
    /** 相对面/包围盒对角线的最大弦高偏差，默认 5e-4。 */
    chordTolerance?: number;
    /** 曲面的最大递归 UV 细分深度，默认 6。 */
    maxSubdivisionDepth?: number;
    /** 判断边界点是否位于声明曲面上的相对容差，默认 1e-4。 */
    boundaryTolerance?: number;
    /** 边界点偏离曲面时是否投影/吸附到曲面（并记录修复计数）而不是回退线框，默认 true。 */
    repairOffSurfaceBoundaries?: boolean;
    /** 单个闭合等参数 UV 环（如球面纬线圈）的区域侧选择，默认 infer。 */
    closedLoopSide?: "infer" | "small" | "large" | "positive" | "negative";
}
/** STEP 加载选项：通用加载选项加上可选的 Part 21 / 几何限制。 */
export interface StepLoadOptions extends ModelLoadOptions {
    /** 可选的解析与几何准入限制覆盖项。 */
    limits?: Partial<StepParseLimits>;
    /** 可选的曲面离散控制选项。 */
    tessellation?: StepTessellationOptions;
    /** 全局 B-rep 拓扑焊接、修复与实体布尔运算选项。 */
    topology?: StepTopologyOptions;
    /** 是否按源长度单位缩放模型坐标（默认目标为 mm）；默认 false 保持源坐标。 */
    applyUnits?: boolean;
    /** applyUnits 为 true 时的目标单位：mm、m、cm、um、in/inch、ft、yd、mil，默认 mm。 */
    targetUnit?: string;
    /** 显式的正坐标缩放因子（优先于 applyUnits/targetUnit）。 */
    unitScale?: number;
    /** 即使没有 resolveResource/resources，也同步解析 Part 21 edition 3 外部 REFERENCE/<uri> 资源（缺失时按策略处理）。 */
    resolveExternalResources?: boolean;
    /** 缺失或循环外部资源策略：error（默认）、null（§10 null_value $）或 keep（尽量保留符号）。 */
    externalResourcePolicy?: "error" | "null" | "keep";
    /** 外部资源递归引用的最大深度。 */
    externalMaxDepth?: number;
    /** 最多可导入的外部资源数量。 */
    externalMaxResources?: number;
    /** 已导入外部资源文本的累计字节上限。 */
    externalMaxTotalBytes?: number;
    /** 加载后是否验证 CMS SignedData 签名；false/undefined 仅记录 CMS 元数据，true 或选项则验证摘要与签名。 */
    verifySignatures?: boolean | StepSignatureVerificationOptions;
}
/** 在表示中发现的非几何注释载荷记录。 */
export interface StepAnnotationRecord {
    /** 注释实体的编号。 */
    entityId: number;
    /** 注释实体的类型名。 */
    type: string;
    /** 注释的名称或标签。 */
    name: string;
    /** 注释携带的文本内容（可选）。 */
    text?: string;
    /** 注释引用到的文本字面量列表（可选）。 */
    referencedTexts?: string[];
}
/** 在 STEP 文件中发现的长度单位。坐标以该单位记录，从不隐式缩放。 */
export interface StepUnitRecord {
    /** 单位实体编号。 */
    id: number;
    /** 规范化后的单位名（如 metre、millimetre）。 */
    unit: string;
    /** 源文件中的单位名称（如 METRE）。 */
    sourceName: string;
    /** 单位符号（如 m、mm）。 */
    unitSymbol: string;
    /** 单位来源类别：SI 基本单位或换算单位。 */
    kind: "si" | "conversion";
    /** SI 前缀枚举名（如 MILLI）。 */
    prefix?: string;
    /** 该单位换算到毫米的倍率。 */
    unitScaleToMm: number;
    /** 定义实体类型（SI_UNIT 或 CONVERSION_BASED_UNIT）。 */
    definitionType: string;
    /** 换算单位的基础单位实体编号（可选）。 */
    baseUnitId?: number;
}
/** 一条已解析的呈现样式赋值（STYLED_ITEM）。 */
export interface StepStyleAssignmentRecord {
    /** STYLED_ITEM 赋值实体的编号。 */
    styledItemId: number;
    /** 被赋样式的目标实体编号（可选）。 */
    targetId?: number;
    /** 被赋样式目标实体的类型名（可选）。 */
    targetType?: string;
    /** 对应材质名称。 */
    material: string;
    /** 颜色名称（预定义色或 COLOUR_RGB 名称）。 */
    colorName?: string;
    /** 源文件中的原始 RGB 颜色。 */
    sourceColor: [number, number, number];
    /** 颜色钳制到 [0, 1] 后的 RGB 值。 */
    color: [number, number, number];
    /** 原始颜色是否被钳制到 [0, 1] 之外。 */
    clamped: boolean;
    /** 解析后的不透明度（1 为不透明），由 SURFACE_STYLE_TRANSPARENT 推导。 */
    opacity?: number;
    /** SURFACE_STYLE_TRANSPARENT 的原始透明度（0 不透明，1 全透明）。 */
    transparency?: number;
    /** SINGLE_TEXTURE_STYLE_TESSELLATION_SPECIFICATION 引用的纹理图像文件。 */
    textureFile?: string;
    /** 纹理格式枚举（JPEG、PNG 等，提供时）。 */
    textureFormat?: string;
    /** 纹理是重复平铺（true）还是钳制（false）。 */
    repeatingPattern?: boolean;
    /** 纹理样式携带的 UV 坐标对数量。 */
    textureCoordinateCount?: number;
    /** 图像字节是否已加载并嵌入到材质的 TextureMap.embeddedContent。 */
    textureEmbedded?: boolean;
    /** 嵌入纹理内容的字节长度。 */
    textureByteLength?: number;
    /** 嵌入纹理的像素宽度。 */
    textureWidth?: number;
    /** 嵌入纹理的像素高度。 */
    textureHeight?: number;
    /** 解析得到的外部纹理 URI 或路径（从资源加载时）。 */
    textureSource?: string;
    /** SURFACE_STYLE_REFLECTANCE_* 链解析出的反射率属性。 */
    reflectance?: {
        /** 环境光反射率。 */
        ambientReflectance?: number;
        /** 漫反射反射率。 */
        diffuseReflectance?: number;
        /** 镜面反射反射率。 */
        specularReflectance?: number;
        /** 镜面高光指数。 */
        specularExponent?: number;
        /** 镜面反射颜色。 */
        specularColour?: [number, number, number];
    };
    /** 解析出的填充或平铺图案记录列表。 */
    hatching?: Array<Record<string, any>>;
    /** 图案记录数量。 */
    patternCount?: number;
    /** 该样式是否实际应用到渲染几何。 */
    applied: boolean;
    /** 是否走了回退应用。 */
    fallback: boolean;
    /** 回退原因标识（可选）。 */
    fallbackReason?: string;
}
/** 未能完整表示的几何特征。文件仍会加载，不会静默丢弃。 */
export interface StepLimitationRecord {
    /** 相关实体编号（可选）。 */
    entityId?: number;
    /** 限制类型标识（如 UNSUPPORTED_SURFACE）。 */
    type: string;
    /** 几何项类型名（可选）。 */
    itemType?: string;
    /** 涉及的曲面类型名（可选）。 */
    surfaceType?: string;
    /** UNRESOLVED_CURVE_BOUNDARY 限制中未采样曲线的类型。 */
    curveType?: string;
    /** UNRESOLVED_CURVE_BOUNDARY 限制中未采样曲线的实体编号。 */
    curveId?: number;
    /** curveId 的别名，便于消费者按曲线实体编号明确读取。 */
    curveEntityId?: number;
    /** 承载未采样曲线的边实体编号。 */
    edgeId?: number;
    /** 三角化被跳过的面实体编号。 */
    faceId?: number;
    /** 限制的原因说明。 */
    reason: string;
}
/** 在 metadata 中记录的实例（映射项或产品装配用法）。 */
export interface StepOccurrenceRecord {
    /** 实例类型：映射项或装配用法。 */
    kind: "mapped-item" | "assembly-usage";
    /** 相关实体编号（MAPPED_ITEM 或 NAUO）。 */
    entityId: number;
    /** 源表示编号。 */
    sourceRepId: number;
    /** 父表示编号（可选）。 */
    parentRepId?: number;
    /** 实例名称。 */
    name: string;
    /** 世界变换矩阵（行主序 16 个数值）。 */
    worldTransform: number[];
    /** 产品名称（可选）。 */
    productName?: string;
    /** 目标类型提示（可选）。 */
    targetKind?: string;
}
/** STEPLoader 输出的 metadata。 */
export interface StepMetadata {
    /** 模型格式标识，固定为 step。 */
    format: "step";
    /** 模型上轴，STEP 模型固定为 Z。 */
    upAxis: "Z";
    /** 模型协议版本（如 AP242）。 */
    version: string;
    /** STEP 协议版本。 */
    stepVersion: string;
    /** 识别出的 STEP 协议（AP242、AP214、AP203 等）。 */
    protocol: string | null;
    /** FILE_SCHEMA 中的原始 schema 字符串。 */
    schema: string | null;
    /** 去除花括号内容后的 schema 名称。 */
    schemaName: string | null;
    /** FILE_SCHEMA 声明的 schema 标识符列表。 */
    schemaIdentifiers: string[];
    /** FILE_DESCRIPTION 中的实现级别。 */
    implementationLevel: string | null;
    /** STEP 头部字段集合（描述、文件名、作者等）。 */
    header: {
        /** FILE_DESCRIPTION 的描述文本列表。 */
        description: string[];
        /** FILE_NAME 中的文件名。 */
        fileName: string | null;
        /** FILE_NAME 中的时间戳字符串。 */
        timeStamp: string | null;
        /** 文件作者列表。 */
        author: string[];
        /** 文件组织列表。 */
        organization: string[];
        /** 预处理器版本。 */
        preprocessorVersion: string | null;
        /** 原始生成系统。 */
        originatingSystem: string | null;
        /** 授权信息。 */
        authorization: string | null;
        /** HEADER 段中出现的记录类型名列表。 */
        records: string[];
    };
    /** Part 21 解析统计。 */
    part21: {
        /** DATA 段数量。 */
        dataSections: number;
        /** 文档实体总数。 */
        entityCount: number;
        /** HEADER 记录数量。 */
        headerRecordCount: number;
        /** 解析时采用的最大嵌套深度限制。 */
        maxNestingDepth: number;
        /** ANCHOR 条目数量。 */
        anchorCount: number;
        /** REFERENCE 条目数量。 */
        referenceCount: number;
    };
    /** 主长度单位名称；未知时为 null。 */
    unit: string | null;
    /** 主长度单位的源名称。 */
    unitSourceName: string | null;
    /** 主长度单位符号。 */
    unitSymbol: string | null;
    /** 主长度单位到毫米的换算倍率。 */
    unitScaleToMm: number;
    /** 是否成功解析出源长度单位。 */
    unitKnown: boolean;
    /** 所有顶层长度单位记录。 */
    units: StepUnitRecord[];
    /** 所有样式赋值记录。 */
    styles: StepStyleAssignmentRecord[];
    /** 是否触发了样式回退。 */
    styleFallbackApplied: boolean;
    /** 加载过程中产生的警告消息列表。 */
    warnings: string[];
    /** 警告总数（含超出保留上限的部分）。 */
    warningCount: number;
    /** 几何限制记录列表。 */
    limitations: StepLimitationRecord[];
    /** 限制总数（含超出保留上限的部分）。 */
    limitationCount: number;
    /** 映射项与装配实例记录。 */
    occurrences: StepOccurrenceRecord[];
    /** 文档中的 edition 3 ANCHOR 列表。 */
    anchors: StepAnchor[];
    /** 文档中的 edition 3 REFERENCE 列表。 */
    references: Array<{
        /** REFERENCE 条目名称。 */
        name: string;
        /** REFERENCE 目标类别。 */
        kind: "entity" | "value" | "constant";
        /** 目标实体或值实例编号（可选）。 */
        id?: number;
        /** 常量名（可选）。 */
        constant?: string;
        /** 目标资源 URI。 */
        resource: string;
    }>;
    /** 收集到的非几何注释记录。 */
    annotations: StepAnnotationRecord[];
    /** 注释记录总数。 */
    annotationCount: number;
    /** 生效的曲面离散选项快照。 */
    tessellation: Required<StepTessellationOptions>;
    /** 表示摘要列表。 */
    representations: Array<{
        /** 表示实体编号。 */
        id: number;
        /** 表示类型名。 */
        type: string;
        /** 表示名称。 */
        name: string;
        /** 所属产品名称（可选）。 */
        productName?: string;
        /** 是否为根表示。 */
        root: boolean;
        /** 该表示生成的网格名称列表。 */
        meshNames: string[];
    }>;
    /** 由装配或映射衍生出的网格数量。 */
    derivedMeshes: number;
    /** 几何统计汇总。 */
    geometry: {
        /** 网格数量。 */
        meshes: number;
        /** 顶点总数。 */
        vertices: number;
        /** 面总数。 */
        faces: number;
        /** 三角形总数。 */
        triangles: number;
        /** 材质总数。 */
        materials: number;
    };
    /** 各类 STEP 实体计数。 */
    counts: {
        /** 文档实体总数。 */
        entities: number;
        /** 坐标列表数量。 */
        coordinateLists: number;
        /** 形状表示数量。 */
        shapeRepresentations: number;
        /** 装配用法数量。 */
        assemblyUsages: number;
        /** 样式赋值实体数量。 */
        styledItems: number;
    };
    /** 解析时实际采用的限制。 */
    limits: StepParseLimits;
    /** 模型名称来源（options.name、product 或 default）。 */
    modelNameSource: string;
    /** 表示遍历策略标识。 */
    representationStrategy: string;
    [key: string]: any;
}
export declare class STEPLoader {
    /**
     * 判断文档是否包含需要外部解析的 REFERENCE、资源值、值实例引用或常量引用。
     * @param doc 待检查的文档。
     */
    private documentHasExternalSymbols;
    /**
     * 根据 options.verifySignatures 解析或验证文档（含外部文档）中的 SIGNATURE 段，返回重新编号的记录列表。
     * @param doc 根文档。
     * @param options STEP 加载选项。
     */
    private signatureRecordsFor;
    /**
     * 创建加载流水线并执行，返回最终的 Model 对象。
     * @param doc 已解析文档。
     * @param limits 解析限制。
     * @param options 加载选项。
     */
    private buildModel;
    /**
     * 同步解析 STEP 交换结构（文本或二进制），按选项解析外部资源并执行完整管线后返回 Model。
     * @param content STEP 文件内容（字符串或二进制缓冲区）。
     * @param options STEP 加载选项。
     */
    parse(content: string | ArrayBuffer | ArrayBufferView, options?: StepLoadOptions): Model;
    /**
     * 异步加载并解析 STEP 文件（支持 fetch、资源表、data URI、取消信号与 baseUrl），返回 Model。
     * @param url STEP 文件 URL 或资源标识符。
     * @param options STEP 加载选项。
     */
    load(url: string, options?: StepLoadOptions): Promise<Model>;
}
export default STEPLoader;
