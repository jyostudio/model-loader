/**
 * STEP（ISO 10303-21 / AP242 / AP214 / AP203）模型加载器。
 *
 * 支持的几何：
 * - AP242/AP214 三维三角化几何：TRIANGULATED_FACE、COMPLEX_TRIANGULATED_FACE、
 *   TRIANGULATED_SURFACE_SET、COMPLEX_TRIANGULATED_SURFACE_SET、TESSELLATED_SOLID、
 *   TESSELLATED_SHELL、TESSELLATED_SURFACE_SET（包括旧版布局）。
 * - 多面体与平面多边形 B-rep：FACETED_BREP、MANIFOLD_SOLID_BREP、BREP_WITH_VOIDS、
 *   CLOSED_SHELL/OPEN_SHELL、FACE_SURFACE/ADVANCED_FACE、POLY_LOOP/EDGE_LOOP 与孔洞。
 * - 装配：MAPPED_ITEM + REPRESENTATION_MAP + AXIS2_PLACEMENT_3D /
 *   CARTESIAN_TRANSFORMATION_OPERATOR_3D / ITEM_DEFINED_TRANSFORMATION，以及使用
 *   SHAPE_DEFINITION_REPRESENTATION、NEXT_ASSEMBLY_USAGE_OCCURRENCE、
 *   CONTEXT_DEPENDENT_SHAPE_REPRESENTATION 与 REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION
 *   的产品结构。
 *
 * 保留源坐标与绕序。单位与上轴只记录在 metadata 中，从不隐式应用。
 */
import { Vector3 } from "@jyostudio/math";
import { GeometryType, type Face, type Material, type Mesh, type Model, type TextureMap } from "../../core/model.js";
import type { ModelLoadOptions } from "../../core/load-options.js";
import { toTypedArrays } from "../../core/typed-model.js";
import { createEmptyModel, MeshBuilder, transformMeshInPlace } from "../../utils/geometry.js";
import { basenameFromPath, decodeBase64ToBytes, decodeDataUri, lookupResource, lookupResourceSync, requireResource, resolveResourceUrl, resourceToBytes } from "../../utils/resource.js";
import { isIdentityMat4 } from "../../utils/transform.js";
import {
    StepError,
    isDerived,
    isOmitted,
    isStepConstantRef,
    isStepEnum,
    isStepRef,
    isStepResource,
    isStepTyped,
    isStepValueRef,
    parsePart21,
    resolveStepLimits,
    stepBoolean,
    stepNumber,
    type StepAnchor,
    type StepComplexPart,
    type StepDocument,
    type StepEntity,
    type StepParseLimits,
    type StepRef,
    type StepValue
} from "./part21.js";
import {
    buildAxis2Placement,
    buildCartesianTransformationOperator3d,
    computeNewellNormal,
    computeTriangleNormal,
    identityMat4,
    invertMat4,
    multiplyMat4,
    triangulatePlanarPolygon,
    type Mat4,
    type Vec3
} from "./math.js";
import {
    buildBezierKnots,
    buildQuasiUniformKnots,
    buildUniformKnots,
    clampNumber,
    evaluateSplinePoint,
    evaluateSplineWithDerivative,
    expandKnots,
    nearestSplineParameter,
    normalizeKnotVector,
    sampleEvaluatedCurve,
    sampleSplineCurve,
    splineDomain,
    type Curve3DLike,
    type SplineCurveData,
    type Vec2
} from "./curves.js";
import {
    createConeEvaluator,
    createCurveBoundedSurfaceEvaluator,
    createCylinderEvaluator,
    createExtrusionEvaluator,
    createNurbsSurfaceEvaluator,
    createOffsetSurfaceEvaluator,
    createPlaneEvaluator,
    createRectangularCompositeSurfaceEvaluator,
    createRectangularTrimmedSurfaceEvaluator,
    createRevolutionEvaluator,
    createSphereEvaluator,
    createSurfaceReplicaEvaluator,
    createTorusEvaluator,
    cross3,
    distance3,
    length3,
    normalize3,
    sub3,
    transformPointMat4,
    transformVectorMat4,
    type NurbsSurfaceData,
    type ParametricTrimLoop,
    type PlacementBasis,
    type RectangularCompositeSegment,
    type StepSurfaceEvaluator
} from "./surfaces.js";
import { signedArea2D, tessellateParametricFace } from "./curved-tessellation.js";
import {
    createStepTopologyStats,
    mergeStepMeshes,
    repairStepMesh,
    stepMeshBoolean,
    type StepBooleanOperation,
    type StepBooleanOperandSpec,
    type StepTopologyOptions,
    type StepTopologyStats
} from "./brep-topology.js";
import {
    inspectStepSignatures,
    verifyStepSignatures,
    type StepSignatureVerificationOptions,
    type StepSignatureVerificationRecord
} from "./signatures.js";
import {
    hasStepSyncExternalResolver,
    resolveStepExternalResources,
    resolveStepExternalResourcesSync
} from "./external-resources.js";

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

// ---------------------------------------------------------------------------
// 小型 STEP 值工具
// ---------------------------------------------------------------------------

/**
 * 若值为数组则返回它，否则返回 undefined。
 * @param value 待检查的 STEP 值。
 */
function asArray(value: StepValue | undefined): StepValue[] | undefined {
    return Array.isArray(value) ? value : undefined;
}

/**
 * 若值为实体引用节点则返回其 id，否则返回 undefined。
 * @param value 待检查的 STEP 值。
 */
function asRefId(value: StepValue | undefined): number | undefined {
    return isStepRef(value) ? value.id : undefined;
}

/**
 * 若值为字符串则返回它，否则返回 undefined。
 * @param value 待检查的 STEP 值。
 */
function asString(value: StepValue | undefined): string | undefined {
    return typeof value === "string" ? value : undefined;
}

/**
 * 若值为枚举节点则返回其名称，否则返回 undefined。
 * @param value 待检查的 STEP 值。
 */
function asEnum(value: StepValue | undefined): string | undefined {
    return isStepEnum(value) ? value.name : undefined;
}

/**
 * 将 STEP 数值（含类型化数值）解析为有限数；失败时抛出带上下文的 StepError。
 * @param value 待解析的 STEP 值。
 * @param context 错误信息中的操作上下文。
 */
function asFiniteNumber(value: StepValue | undefined, context: string): number {
    const n = stepNumber(value);
    if (n === undefined || !Number.isFinite(n)) {
        throw new StepError(`${context}: 期望有限数值，实际 ${describeValue(value)}。`);
    }
    return n;
}

/**
 * 生成用于错误信息的简短值描述（缺失、列表长度、截断文本或节点 kind）。
 * @param value 待描述的 STEP 值。
 */
function describeValue(value: StepValue | undefined): string {
    if (value === undefined) return "<missing>";
    if (Array.isArray(value)) return `列表(${value.length})`;
    if (typeof value === "string") return JSON.stringify(value.length > 32 ? value.slice(0, 32) + "…" : value);
    if (typeof value === "number") return String(value);
    return `${value.kind}`;
}

/**
 * 把实体统一为分量列表：简单实体包装为单个分量，复杂实体返回全部分量。
 * @param entity STEP 实体。
 */
function valueParts(entity: StepEntity): readonly StepComplexPart[] {
    return entity.isComplex ? entity.parts : [{ type: entity.type, args: entity.args }];
}

/**
 * 将 STEP 数值解析为整数；缺失或非整数时抛出 StepError。
 * @param value 待解析的 STEP 值。
 * @param context 错误信息中的操作上下文。
 */
function parseIntStrict(value: StepValue | undefined, context: string): number {
    const n = stepNumber(value);
    if (n === undefined || !Number.isInteger(n)) {
        throw new StepError(`${context}: 期望整数，实际 ${describeValue(value)}。`);
    }
    return n;
}

/**
 * 将数值钳制到 [0, 1] 区间。
 * @param value 待钳制的数值。
 */
function clamp01(value: number): number {
    if (value <= 0) return 0;
    if (value >= 1) return 1;
    return value;
}

/**
 * 判断数值转换为单精度浮点后是否仍为有限数。
 * @param value 待判断的数值。
 */
function float32Finite(value: number): boolean {
    return Number.isFinite(Math.fround(value));
}

const SI_PREFIX_FACTORS: Readonly<Record<string, number>> = Object.freeze({
    EXA: 1e18,
    PETA: 1e15,
    TERA: 1e12,
    GIGA: 1e9,
    MEGA: 1e6,
    KILO: 1e3,
    HECTO: 1e2,
    DECA: 1e1,
    DECI: 1e-1,
    CENTI: 1e-2,
    MILLI: 1e-3,
    MICRO: 1e-6,
    NANO: 1e-9,
    PICO: 1e-12,
    FEMTO: 1e-15,
    ATTO: 1e-18
});

const SI_PREFIX_SYMBOLS: Readonly<Record<string, string>> = Object.freeze({
    KILO: "km",
    HECTO: "hm",
    DECA: "dam",
    DECI: "dm",
    CENTI: "cm",
    MILLI: "mm",
    MICRO: "µm",
    NANO: "nm",
    PICO: "pm"
});

const PREDEFINED_COLOURS: Readonly<Record<string, [number, number, number]>> = Object.freeze({
    BLACK: [0, 0, 0],
    WHITE: [1, 1, 1],
    RED: [1, 0, 0],
    GREEN: [0, 1, 0],
    BLUE: [0, 0, 1],
    YELLOW: [1, 1, 0],
    CYAN: [0, 1, 1],
    MAGENTA: [1, 0, 1]
});

const NON_GEOMETRY_REP_ITEM_TYPES = new Set<string>([
    "AXIS1_PLACEMENT",
    "AXIS2_PLACEMENT_2D",
    "AXIS2_PLACEMENT_3D",
    "CARTESIAN_POINT",
    "DIRECTION",
    "COORDINATES_LIST",
    "REPRESENTATION_CONTEXT",
    "GEOMETRIC_REPRESENTATION_CONTEXT",
    "GLOBAL_UNIT_ASSIGNED_CONTEXT",
    "DESCRIPTIVE_REPRESENTATION_ITEM",
    "MEASURE_REPRESENTATION_ITEM",
    "VALUE_REPRESENTATION_ITEM",
    "MAPPED_ITEM",
    "REPRESENTATION_MAP",
    "ITEM_DEFINED_TRANSFORMATION",
    "CARTESIAN_TRANSFORMATION_OPERATOR_3D",
    "TESSELLATED_VERTEX",
    "TESSELLATED_EDGE",
    "TESSELLATED_CONNECTING_EDGE",
    "TESSELLATED_ANNOTATION_OCCURRENCE",
    "TESSELLATED_ANNOTATION_OCCURRENCE_RELATIONSHIP",
    "INTEGER_REPRESENTATION_ITEM",
    "CAMERA_MODEL_D3"
]);

const SHAPE_REPRESENTATION_TYPES = new Set<string>([
    "SHAPE_REPRESENTATION",
    "ADVANCED_BREP_SHAPE_REPRESENTATION",
    "FACETED_BREP_SHAPE_REPRESENTATION",
    "MANIFOLD_SURFACE_SHAPE_REPRESENTATION",
    "GEOMETRICALLY_BOUNDED_SURFACE_SHAPE_REPRESENTATION",
    "GEOMETRICALLY_BOUNDED_WIREFRAME_SHAPE_REPRESENTATION",
    "TESSELLATED_SHAPE_REPRESENTATION",
    "TESSELLATED_SHAPE_REPRESENTATION_WITH_ACCURACY_PARAMETERS",
    "TESSELLATED_REPRESENTATION",
    "CONSTRUCTIVE_GEOMETRY_REPRESENTATION"
]);

/**
 * 判断类型名是否表示可遍历的（形状）表示，排除关系与定义类实体。
 * @param type STEP 实体类型名。
 */
function isRepresentationTypeName(type: string): boolean {
    if (type === "REPRESENTATION") return true;
    if (type === "CONTEXT_DEPENDENT_SHAPE_REPRESENTATION") return false;
    if (type.includes("RELATIONSHIP")) return false;
    if (type === "SHAPE_DEFINITION_REPRESENTATION" || type.endsWith("_DEFINITION_REPRESENTATION")) return false;
    if (SHAPE_REPRESENTATION_TYPES.has(type)) return true;
    if (type.endsWith("_SHAPE_REPRESENTATION") && !type.endsWith("_DEPENDENT_SHAPE_REPRESENTATION")) return true;
    if (type.endsWith("_SHAPE_REPRESENTATION_WITH_ACCURACY_PARAMETERS")) return true;
    return false;
}

const STANDALONE_GEOMETRY_TYPES = new Set<string>([
    "TESSELLATED_SOLID",
    "TESSELLATED_SHELL",
    "TESSELLATED_SURFACE_SET",
    "TRIANGULATED_SURFACE_SET",
    "COMPLEX_TRIANGULATED_SURFACE_SET",
    "TRIANGULATED_FACE",
    "COMPLEX_TRIANGULATED_FACE",
    "FACETED_BREP",
    "MANIFOLD_SOLID_BREP",
    "BREP_WITH_VOIDS",
    "CLOSED_SHELL",
    "OPEN_SHELL",
    "ORIENTED_CLOSED_SHELL",
    "SHELL_BASED_SURFACE_MODEL",
    "FACE_BASED_SURFACE_MODEL",
    "SHELL_BASED_WIREFRAME_MODEL",
    "EDGE_BASED_WIREFRAME_MODEL",
    "FACE_SURFACE",
    "ADVANCED_FACE",
    "GEOMETRIC_SET",
    "GEOMETRIC_CURVE_SET"
]);

interface ResolvedTextureStyle {
        /** 纹理文件名或 URI。 */
    file: string;
        /** 纹理 UV 坐标对列表。 */
    coordinates: Vec2[];
        /** 纹理格式（如 PNG、JPEG）。 */
    format?: string;
        /** 纹理是否重复平铺。 */
    repeating?: boolean;
        /** 嵌入的纹理图像字节。 */
    embeddedContent?: Uint8Array;
        /** 纹理资源的来源 URI。 */
    sourceUri?: string;
        /** 纹理宽度（像素）。 */
    width?: number;
        /** 纹理高度（像素）。 */
    height?: number;
        /** 以像素数组形式提供的纹理数据。 */
    pixelData?: { 
        /** 像素数组的宽度。 */
        width?: number; 
        /** 像素数组的高度。 */
        height?: number; 
        /** 每个像素的分量数。 */
        components?: number; 
        /** 像素分量值数组。 */
        values: number[] };
}

interface ResolvedReflectance {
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
}

interface ResolvedStyle {
        /** 该样式解析或复用的材质对象。 */
    material: Material;
        /** 对应的样式赋值审计记录。 */
    record: StepStyleAssignmentRecord;
        /** 该样式附带的纹理（可选）。 */
    texture?: ResolvedTextureStyle;
        /** 该样式附带的反射率（可选）。 */
    reflectance?: ResolvedReflectance;
        /** 该样式附带的图案列表（可选）。 */
    patterns?: Array<Record<string, any>>;
}

interface CoordinatesData {
        /** 坐标展开后的 Float64Array 数据（每个点 3 个分量）。 */
    points: Float64Array;
        /** 坐标点数量。 */
    count: number;
}

interface WireAccumulator {
        /** 线框使用的网格构建器。 */
    builder: MeshBuilder;
        /** 已输出的线框线段数。 */
    lineCount: number;
        /** 线框顶点数。 */
    pointCount: number;
}

interface RepInfo {
        /** 表示实体编号。 */
    id: number;
        /** 表示实体类型名。 */
    type: string;
        /** 表示名称。 */
    name: string;
        /** 表示中包含的条目实体编号列表。 */
    items: number[];
        /** 表示上下文实体编号（可选）。 */
    contextId?: number;
}

interface ProductShapeInfo {
        /** 关联的表示编号。 */
    repId: number;
        /** 产品定义编号（可选）。 */
    productDefId?: number;
        /** 产品名称（可选）。 */
    productName?: string;
        /** PRODUCT_DEFINITION_SHAPE 实体编号（可选）。 */
    pdsId?: number;
}

interface NauoInfo {
        /** NAUO 实体编号。 */
    id: number;
        /** 装配出现标识字符串。 */
    occurrenceId: string;
        /** 装配用法名称。 */
    name: string;
        /** 父产品定义编号。 */
    parentProductDefId: number;
        /** 子产品定义编号。 */
    childProductDefId: number;
}

interface AssemblyEdge {
        /** 父表示编号。 */
    parentRepId: number;
        /** 子表示编号。 */
    childRepId: number;
        /** 子表示相对父表示的局部变换矩阵。 */
    localMatrix: Mat4;
        /** 装配用法名称。 */
    name: string;
        /** 对应的 NEXT_ASSEMBLY_USAGE_OCCURRENCE 实体编号。 */
    nauoId: number;
        /** 父产品定义编号（可选）。 */
    parentProductDefId?: number;
        /** 子产品定义编号（可选）。 */
    childProductDefId?: number;
}

interface EmissionContext {
        /** 当前局部坐标系到世界坐标的 4×4 矩阵。 */
    world: Mat4;
        /** 当前表示或实例的路径前缀（用于命名）。 */
    path: string;
        /** 从父级继承的样式（可选）。 */
    inheritedStyle?: ResolvedStyle;
        /** 正在渲染的表示编号栈，用于检测循环引用。 */
    stack: number[];
        /** 当前表示实体编号（可选）。 */
    repId?: number;
    /** 是否为顶层表示的直属条目（共享几何去重仅适用于该范围）。 */
    rootDedup?: boolean;
}

interface TessellationOptions {
        /** 三角化使用的 COORDINATES_LIST 实体编号。 */
    coordsId: number;
        /** 几何条目数量 pnmax。 */
    pnmax: number;
        /** 解析后的法线数组。 */
    normals: Vec3[];
        /** 逐点法线索引（从 1 开始）。 */
    pnindex: number[];
        /** 三角形顶点索引列表。 */
    triangles: number[][];
        /** 接收三角形的网格构建器。 */
    builder: MeshBuilder;
        /** 应用的样式（可选）。 */
    style?: ResolvedStyle;
        /** 显式 UV 坐标列表（可为 null）。 */
    textureCoordinates?: Vec2[] | null;
        /** 实体编号。 */
    entityId: number;
        /** 实体类型名。 */
    entityType: string;
}

interface UnresolvedCurveBoundary {
        /** 边实体编号。 */
    edgeId: number;
        /** 未采样曲线的实体编号。 */
    curveId: number;
        /** 未采样曲线的类型名。 */
    curveType: string;
}

interface CurveSample {
        /** 边采样点序列。 */
    points: Vec3[];
        /** 采样是否为近似（折线化）。 */
    approximated: boolean;
        /** 采样过程中未解析的曲线边界列表。 */
    unresolved: UnresolvedCurveBoundary[];
}

interface Curve3DResolution {
        /** 曲线类型标识（如 LINE、CIRCLE、B_SPLINE_CURVE）。 */
    kind: string;
        /** 三维曲线求值器。 */
    curve: Curve3DLike;
        /** 是否为近似曲线（采样时可能折线化）。 */
    approximated: boolean;
}

interface Curve2DResolution {
        /** 二维曲线类型标识。 */
    kind: string;
        /** 二维曲线的参数域。 */
    domain: [number, number];
    /**
     * 在参数 t 处求二维曲线上的点。
     * @param t 曲线参数。
     */
    evaluate(t: number): Vec2;
    /**
     * 可选方法：求二维曲线上距给定点最近的参数与距离。
     * @param point 目标二维点。
     * @param hint 可选的初始参数提示。
     */
    nearest?(point: Vec2, hint?: number): { 
        /** 最近点参数。 */
        t: number; 
        /** 目标点到最近点的距离。 */
        distance: number };
}

interface UvLoopResult {
        /** UV 环顶点序列。 */
    points: Vec2[];
        /** 该环是否为外环。 */
    isOuter: boolean;
        /** 对应的 FACE_BOUND 实体编号。 */
    boundId: number;
        /** 对应的环实体编号。 */
    loopId: number;
        /** 该环是否由近似采样得到。 */
    approximated: boolean;
        /** 未解析的曲线边界列表。 */
    unresolved: UnresolvedCurveBoundary[];
        /** 环是否偏离曲面超过容差。 */
    offSurface: boolean;
        /** 偏离曲面的原因说明（可选）。 */
    offSurfaceReason?: string;
}

interface UvEdgeRecord {
        /** UV 点数组中该边的起始索引（含）。 */
    uvStart: number;
        /** UV 点数组中该边的结束索引（含）。 */
    uvEnd: number;
        /** 该边对应的第一个三维点。 */
    first3d: Vec3;
        /** 该边对应的最后一个三维点。 */
    last3d: Vec3;
}

const MAX_WARNINGS = 128;
const MAX_LIMITATIONS = 256;
const MAX_OCCURRENCE_RECORDS = 10_000;

const DEFAULT_TESSELLATION: Readonly<Required<StepTessellationOptions>> = Object.freeze({
    conicAngleTolerance: Math.PI / 24,
    conicMaxSegments: 64,
    curveMaxSegments: 256,
    chordTolerance: 5e-4,
    maxSubdivisionDepth: 6,
    boundaryTolerance: 1e-4,
    repairOffSurfaceBoundaries: true,
    closedLoopSide: "infer"
});

/**
 * 将用户的曲面离散选项与默认值合并，并校验数值范围为有限正数（maxSubdivisionDepth 允许 0–12）。
 * @param input 可选的用户离散选项。
 */
function resolveTessellationOptions(input?: StepTessellationOptions | null): Required<StepTessellationOptions> {
    const result: Required<StepTessellationOptions> = { ...DEFAULT_TESSELLATION };
    if (!input) return result;
    const numericKeys: Array<keyof StepTessellationOptions> = [
        "conicAngleTolerance",
        "conicMaxSegments",
        "curveMaxSegments",
        "chordTolerance",
        "maxSubdivisionDepth"
    ];
    for (const key of numericKeys) {
        const value = input[key];
        if (value === undefined) continue;
        if (typeof value !== "number" || !Number.isFinite(value) ||
            (key === "maxSubdivisionDepth" ? value < 0 : value <= 0)) {
            throw new RangeError(`STEP tessellation.${key} 必须为非负有限数，实际 ${String(value)}。`);
        }
        if (key === "maxSubdivisionDepth") {
            if (value < 0 || value > 12) {
                throw new RangeError(`STEP tessellation.${key} 必须在 0..12 范围内，实际 ${value}。`);
            }
            result.maxSubdivisionDepth = Math.floor(value);
        } else if (key === "conicMaxSegments" || key === "curveMaxSegments") {
            if (value < 1 || value > 10000) {
                throw new RangeError(`STEP tessellation.${key} 必须在 1..10000 范围内，实际 ${value}。`);
            }
            result[key] = Math.floor(value);
        } else if (key === "conicAngleTolerance") {
            if (value > Math.PI * 2) {
                throw new RangeError(`STEP tessellation.${key} 必须在 (0, 2π] 范围内，实际 ${value}。`);
            }
            result[key] = value;
        } else if (key === "chordTolerance") {
            if (value > 1) {
                throw new RangeError(`STEP tessellation.${key} 必须在 (0, 1] 范围内，实际 ${value}。`);
            }
            result[key] = value;
        } else {
            result.maxSubdivisionDepth = Math.floor(value);
        }
    }
    if (input.boundaryTolerance !== undefined) {
        const value = input.boundaryTolerance;
        if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1) {
            throw new RangeError(`STEP tessellation.boundaryTolerance 必须在 (0, 1] 范围内，实际 ${String(value)}。`);
        }
        result.boundaryTolerance = value;
    }
    if (input.repairOffSurfaceBoundaries !== undefined) {
        if (typeof input.repairOffSurfaceBoundaries !== "boolean") {
            throw new RangeError(`STEP tessellation.repairOffSurfaceBoundaries 必须为布尔值，实际 ${String(input.repairOffSurfaceBoundaries)}。`);
        }
        result.repairOffSurfaceBoundaries = input.repairOffSurfaceBoundaries;
    }
    if (input.closedLoopSide !== undefined) {
        const allowed = ["infer", "small", "large", "positive", "negative"] as const;
        if (!allowed.includes(input.closedLoopSide as any)) {
            throw new RangeError(`STEP tessellation.closedLoopSide 必须为 ${allowed.join("/")}，实际 ${String(input.closedLoopSide)}。`);
        }
        result.closedLoopSide = input.closedLoopSide;
    }
    return result;
}

const STYLE_CONTAINER_TYPES = new Set<string>([
    "SURFACE_STYLE_USAGE",
    "SURFACE_SIDE_STYLE",
    "PRESENTATION_STYLE_ASSIGNMENT",
    "STYLED_ITEM",
    "OVER_RIDING_STYLED_ITEM",
    "FILL_AREA_STYLE",
    "FILL_AREA_STYLE_COLOUR",
    "FILL_AREA_STYLE_TEXTURE",
    "SURFACE_STYLE_TEXTURE",
    "TEXTURE_MAP",
    "TEXTURE_IMAGE",
    "HATCHING",
    "FILL_AREA_STYLE_HATCHING",
    "FILL_AREA_STYLE_TILES",
    "FILL_AREA_STYLE_TILE_COLOURED_REGION",
    "FILL_AREA_STYLE_TILE_CURVE_WITH_STYLE",
    "SURFACE_STYLE_REFLECTANCE_AMBIENT",
    "SURFACE_STYLE_REFLECTANCE_AMBIENT_DIFFUSE",
    "SURFACE_STYLE_REFLECTANCE_AMBIENT_DIFFUSE_SPECULAR",
    "SURFACE_STYLE_FILL_AREA",
    "SURFACE_STYLE_RENDERING",
    "SURFACE_STYLE_RENDERING_WITH_PROPERTIES",
    "SURFACE_STYLE_TRANSPARENT",
    "SURFACE_STYLE_SILHOUETTE",
    "SURFACE_STYLE_BOUNDARY",
    "SURFACE_STYLE_PARAMETER_LINE",
    "CURVE_STYLE",
    "CURVE_STYLE_FONT",
    "CURVE_STYLE_RENDERING",
    "PRESENTATION_STYLE_BY_CONTEXT",
    "STYLED_TESSELLATED_FACE_OR_SURFACE_WITH_SINGLE_TEXTURE",
    "SINGLE_TEXTURE_STYLE_TESSELLATION_SPECIFICATION"
]);

const ANNOTATION_TYPE_PREFIXES: readonly string[] = [
    "ANNOTATION_",
    "DRAUGHTING_",
    "TEXT_",
    "TESSELLATED_ANNOTATION",
    "DIMENSION_"
];
const ANNOTATION_EXACT_TYPES = new Set<string>([
    "DRAUGHTING_CALLOUT",
    "DRAUGHTING_MODEL",
    "TEXT_LITERAL",
    "TEXT_LITERAL_WITH_EXTENT",
    "COMPOSITE_TEXT",
    "ANNOTATION_TEXT",
    "ANNOTATION_FILL_AREA",
    "ANNOTATION_SYMBOL",
    "ANNOTATION_CURVE_OCCURRENCE",
    "ANNOTATION_SYMBOL_OCCURRENCE",
    "ANNOTATION_TEXT_OCCURRENCE",
    "ANNOTATION_FILL_AREA_OCCURRENCE"
]);

/**
 * 判断类型名是否属于非几何的注释或标注实体。
 * @param type STEP 实体类型名。
 */
function isAnnotationTypeName(type: string): boolean {
    if (ANNOTATION_EXACT_TYPES.has(type)) return true;
    for (const prefix of ANNOTATION_TYPE_PREFIXES) {
        if (type.startsWith(prefix) && !type.endsWith("_ASSIGNMENT")) return true;
    }
    return false;
}

// ---------------------------------------------------------------------------
// 流水线
// ---------------------------------------------------------------------------

class StepPipeline {
        /** 加载警告消息列表。 */
    public readonly warnings: string[] = [];
        /** 警告总数（含超出保留上限的部分）。 */
    public warningCount = 0;
        /** 几何限制记录列表。 */
    public readonly limitations: StepLimitationRecord[] = [];
        /** 限制总数（含超出保留上限的部分）。 */
    public limitationCount = 0;

        /** 以名称为键的材质表。 */
    private readonly materials: { [name: string]: Material } = {};
        /** 按颜色、透明度、纹理等键缓存的材质映射。 */
    private readonly materialByColorKey = new Map<string, Material>();
        /** 直接绑定到实体编号的样式映射。 */
    private readonly directStyles = new Map<number, ResolvedStyle>();
        /** 样式赋值审计记录列表。 */
    private readonly styleRecords: StepStyleAssignmentRecord[] = [];
        /** 是否触发了样式回退。 */
    private styleFallbackApplied = false;

        /** 解析出的全部长度单位记录。 */
    private readonly unitRecords: StepUnitRecord[] = [];
        /** 按实体编号索引的单位记录。 */
    private readonly unitById = new Map<number, StepUnitRecord>();
        /** 已从单位上下文登记的单位实体编号集合。 */
    private readonly contextUnitIds = new Set<number>();
        /** 顶层单位记录列表。 */
    private readonly topLevelUnits: StepUnitRecord[] = [];
        /** 主长度单位记录；未知时为 null。 */
    private primaryUnit: StepUnitRecord | null = null;

        /** COORDINATES_LIST 解析结果缓存。 */
    private readonly coordsCache = new Map<number, CoordinatesData>();
        /** 已计入的坐标顶点数（预算计数）。 */
    private coordinateCount = 0;
        /** 已生成的三角形数（预算计数）。 */
    private emittedTriangleCount = 0;
        /** 已输出网格的顶点总数。 */
    private vertexTotal = 0;
        /** 已输出网格的面总数。 */
    private faceTotal = 0;
        /** 已输出的网格列表。 */
    private readonly meshes: Mesh[] = [];
        /** 网格及其来源实体或表示的记录列表。 */
    private readonly meshRecords: Array<{ 
        /** 已输出的网格对象。 */
        mesh: Mesh; 
        /** 来源实体编号（可选）。 */
        entityId?: number; 
        /** 来源表示编号（可选）。 */
        representationId?: number }> = [];
        /** 拓扑修复与布尔运算统计。 */
    private readonly topologyStats: StepTopologyStats = createStepTopologyStats();
        /** 已使用的网格名称集合。 */
    private readonly meshNames = new Set<string>();

        /** 收集到的实例记录。 */
    private readonly occurrences: StepOccurrenceRecord[] = [];
        /** 表示摘要映射（编号到 metadata 摘要）。 */
    private readonly repSummaries = new Map<number, StepMetadata["representations"][number]>();
        /** 表示解析信息映射（编号到 RepInfo）。 */
    private readonly repInfos = new Map<number, RepInfo>();
        /** 按出现顺序排列的表示编号。 */
    private readonly repByIdOrder: number[] = [];
        /** 按父表示分组的装配边列表。 */
    private readonly assemblyEdgesByRep = new Map<number, AssemblyEdge[]>();
        /** 表示编号到产品名称的映射。 */
    private readonly repProductName = new Map<number, string>();
        /** 产品定义编号到表示编号的映射。 */
    private readonly repByProductDef = new Map<number, number>();
        /** 表示编号到产品定义编号的映射。 */
    private readonly productDefByRep = new Map<number, number>();
        /** 产品定义编号到产品名称的映射。 */
    private readonly productNameByDef = new Map<number, string>();
        /** SHAPE_DEFINITION_REPRESENTATION 关联记录列表。 */
    private readonly shapeDefinitionReps: ProductShapeInfo[] = [];
        /** NAUO 实体编号到装配用法信息的映射。 */
    private readonly nauoMap = new Map<number, NauoInfo>();
        /** 被其他表示引用的表示编号集合。 */
    private readonly incomingReps = new Set<number>();
        /** 装配关系原始记录列表。 */
    private readonly assemblyRecords: Array<Record<string, any>> = [];
        /** 曲线边界或边被采样为折线的次数计数。 */
    private readonly coordinateApproximationCount = { value: 0 };
        /** 曲面求值器缓存（实体编号到求值器或 null）。 */
    private readonly surfaceEvaluators = new Map<number, StepSurfaceEvaluator | null>();
        /** 曲面构建栈，用于检测循环包装引用。 */
    private readonly surfaceBuildStack: number[] = [];
        /** 按纹理键缓存的材质映射。 */
    private readonly textureMaterialByKey = new Map<string, Material>();
        /** 收集到的注释记录。 */
    private readonly annotations: StepAnnotationRecord[] = [];
        /** 注释记录总数。 */
    private annotationCount = 0;
        /** 因偏移面折叠而裁剪的三角形或区域计数。 */
    private offsetSelfIntersectionClipped = 0;
        /** 边界 UV 环自相交修复次数。 */
    private selfIntersectionRepairs = 0;
        /** 边界点 off-surface 吸附修复次数。 */
    private boundaryProjectionRepairs = 0;
        /** 推断出的闭合等参数环数量。 */
    private inferredClosedLoops = 0;
        /** 平面面非共面边界修复次数。 */
    private planarFaceRepairs = 0;
        /** 偏移面折叠检测记录列表。 */
    private readonly offsetSurfaceRecords: Array<{ 
        /** 偏移面实体编号。 */
        surfaceId: number; 
        /** 基曲面实体编号。 */
        basisSurfaceId: number; 
        /** 偏移距离。 */
        distance: number; 
        /** 偏移面是否自相交（未知时为 null）。 */
        selfIntersect: boolean | null }> = [];
        /** 生效的曲面离散选项。 */
    private readonly tessellation: Required<StepTessellationOptions>;
        /** 签名检查或验证记录列表。 */
    private readonly signatureRecords: StepSignatureVerificationRecord[];
        /** 输出路径名称的使用计数。 */
    private readonly pathsUsed = new Map<string, number>();
        /** 已渲染几何的去重键集合。 */
    private readonly renderedGeometryKeys = new Set<string>();
        /** 共享几何去重跳过数量。 */
    private deduplicatedGeometryCount = 0;
        /** 独立几何计数。 */
    private standaloneCount = 0;
        /** 根表示编号列表。 */
    private rootRepIds: number[] = [];
        /** 模型名称来源标识。 */
    private modelNameSource = "default";
        /** 独立几何摘要列表。 */
    private readonly standaloneSummaries: Array<Record<string, any>> = [];

    // 头部派生字段
        /** FILE_SCHEMA 中的 schema 标识符列表。 */
    private schemaIdentifiers: string[] = [];
        /** 原始 FILE_SCHEMA 字符串。 */
    private schemaRaw: string | null = null;
        /** 去除花括号后的 schema 名称。 */
    private schemaName: string | null = null;
        /** 识别出的 STEP 协议。 */
    private protocol: string | null = null;
        /** FILE_DESCRIPTION 中的实现级别。 */
    private implementationLevel: string | null = null;
        /** FILE_DESCRIPTION 的描述文本。 */
    private headerDescription: string[] = [];
        /** FILE_NAME 中的文件名。 */
    private headerFileName: string | null = null;
        /** FILE_NAME 中的时间戳。 */
    private headerTimeStamp: string | null = null;
        /** 文件作者列表。 */
    private headerAuthor: string[] = [];
        /** 文件组织列表。 */
    private headerOrganization: string[] = [];
        /** 预处理器版本。 */
    private headerPreprocessor: string | null = null;
        /** 原始生成系统。 */
    private headerOriginatingSystem: string | null = null;
        /** 授权信息。 */
    private headerAuthorization: string | null = null;

    /**
     * 创建加载流水线，解析离散选项并保存签名记录。
     * @param doc 已解析的 Part 21 文档。
     * @param limits 解析限制。
     * @param options STEP 加载选项。
     * @param signatureRecords 已生成的签名验证记录。
     */
    constructor(
        private readonly doc: StepDocument,
        private readonly limits: StepParseLimits,
        private readonly options: StepLoadOptions,
        signatureRecords: StepSignatureVerificationRecord[] = []
    ) {
        this.tessellation = resolveTessellationOptions(options.tessellation);
        this.signatureRecords = signatureRecords;
    }

    /**
     * 记录一条警告：递增计数并在保留上限（128 条）内保存消息。
     * @param message 警告消息。
     */
    private warn(message: string): void {
        this.warningCount++;
        if (this.warnings.length < MAX_WARNINGS) this.warnings.push(message);
    }

    /**
     * 记录一条 limitation（最多保留 256 条），并可按需同步生成警告。
     * @param record 限制记录。
     * @param alsoWarn 是否同步产生一条告警。
     */
    private addLimitation(record: StepLimitationRecord, alsoWarn = true): void {
        this.limitationCount++;
        if (this.limitations.length < MAX_LIMITATIONS) this.limitations.push(record);
        if (alsoWarn) {
            const id = record.entityId !== undefined ? `#${record.entityId} ` : "";
            this.warn(`${id}[${record.type}] ${record.reason}`);
        }
    }

    /**
     * 为输出路径生成去重后的名称，重复时追加序号。
     * @param base 基础名称。
     */
    private uniquePath(base: string): string {
        const clean = base.replace(/^\/+|\/+$/g, "") || "root";
        const count = this.pathsUsed.get(clean) ?? 0;
        this.pathsUsed.set(clean, count + 1);
        return count === 0 ? clean : `${clean}#${count + 1}`;
    }

    // ------------------------------------------------------------------
    // 头部、单位、呈现样式
    // ------------------------------------------------------------------

    /** 解析 HEADER 段，提取 schema、协议、实现级别及文件描述、作者与生成系统等字段。 */
    public extractHeader(): void {
        const headerArgs =
            /**
             * 按记录类型查找 HEADER 记录的参数列表。
             * @param name 记录类型名。
             */
            (name: string): StepValue[] | undefined => {
            return this.doc.header.find(record => record.type === name)?.args;
        };
        const schemaArgs = headerArgs("FILE_SCHEMA");
        if (schemaArgs && Array.isArray(schemaArgs[0])) {
            this.schemaIdentifiers = schemaArgs[0].filter((v): v is string => typeof v === "string");
        }
        this.schemaRaw = this.schemaIdentifiers[0] ?? null;
        if (this.schemaRaw) {
            const brace = this.schemaRaw.indexOf("{");
            this.schemaName = (brace >= 0 ? this.schemaRaw.slice(0, brace) : this.schemaRaw).trim() || null;
        }
        const protocolText = (this.schemaIdentifiers.join(" ") + " " + (this.schemaRaw ?? "")).toUpperCase();
        if (/AP242|AP242_MANAGED|AP242E\d?/.test(protocolText)) this.protocol = "AP242";
        else if (/AP214|AUTOMOTIVE_DESIGN/.test(protocolText)) this.protocol = "AP214";
        else if (/AP203|CONFIG_CONTROL_DESIGN/.test(protocolText)) this.protocol = "AP203";
        else if (/AP238|AP238E\d?/.test(protocolText)) this.protocol = "AP238";
        else if (/AP232|AP232E\d?/.test(protocolText)) this.protocol = "AP232";
        else if (/AP209|AP209E\d?/.test(protocolText)) this.protocol = "AP209";
        else if (this.schemaName) this.protocol = this.schemaName.split("_")[0] || null;

        const descArgs = headerArgs("FILE_DESCRIPTION");
        if (descArgs) {
            const desc = descArgs[0];
            if (Array.isArray(desc)) {
                this.headerDescription = desc.filter((v): v is string => typeof v === "string");
            }
            this.implementationLevel = asString(descArgs[1]) ?? null;
        }
        const nameArgs = headerArgs("FILE_NAME");
        if (nameArgs) {
            this.headerFileName = asString(nameArgs[0]) ?? null;
            this.headerTimeStamp = asString(nameArgs[1]) ?? null;
            const author = nameArgs[2];
            const org = nameArgs[3];
            if (Array.isArray(author)) this.headerAuthor = author.filter((v): v is string => typeof v === "string");
            if (Array.isArray(org)) this.headerOrganization = org.filter((v): v is string => typeof v === "string");
            this.headerPreprocessor = asString(nameArgs[4]) ?? null;
            this.headerOriginatingSystem = asString(nameArgs[5]) ?? null;
            this.headerAuthorization = asString(nameArgs[6]) ?? null;
        }
    }

    /**
     * 按 id 登记单位记录并去重，返回已有或新建的记录。
     * @param record 单位记录。
     */
    private addUnitRecord(record: StepUnitRecord): StepUnitRecord {
        const existing = this.unitById.get(record.id);
        if (existing) return existing;
        this.unitRecords.push(record);
        this.unitById.set(record.id, record);
        return record;
    }

    /**
     * 递归解析 SI_UNIT 或 CONVERSION_BASED_UNIT 长度单位并换算到毫米后缓存；循环引用时告警并返回 null。
     * @param id 单位实体编号。
     * @param visiting 当前递归路径上的实体编号集合，用于检测循环。
     */
    private resolveLengthUnit(id: number, visiting: Set<number>): StepUnitRecord | null {
        if (visiting.has(id)) {
            this.warn(`单位实体 #${id} 出现循环换算引用，已忽略。`);
            return null;
        }
        const entity = this.doc.getEntity(id);
        if (!entity) {
            throw new StepError(`STEP 单位定义: 引用了不存在的实体 #${id}。`, { entityId: id });
        }
        visiting.add(id);
        try {
            const siArgs = this.doc.getPartArgs(id, "SI_UNIT");
            if (siArgs) {
                const prefix = asEnum(siArgs[0]) ?? "";
                const name = asEnum(siArgs[1]) ?? "";
                if (name !== "METRE") return null;
                const prefixFactor = prefix ? SI_PREFIX_FACTORS[prefix] : 1;
                if (prefixFactor === undefined) {
                    throw new StepError(`STEP #${id} SI_UNIT: 未知 SI 前缀 .${prefix}.。`, { entityId: id });
                }
                const unit = prefix ? `${prefix.toLowerCase()}metre` : "metre";
                const unitSymbol = prefix ? (SI_PREFIX_SYMBOLS[prefix] ?? `${prefix.toLowerCase()}m`) : "m";
                const record: StepUnitRecord = {
                    id,
                    unit,
                    sourceName: name,
                    unitSymbol,
                    kind: "si",
                    prefix: prefix || undefined,
                    unitScaleToMm: 1000 * prefixFactor,
                    definitionType: "SI_UNIT"
                };
                return this.addUnitRecord(record);
            }
            const convArgs = this.doc.getPartArgs(id, "CONVERSION_BASED_UNIT");
            if (convArgs) {
                const rawName = (asString(convArgs[0]) ?? "").trim() || "conversion_based_unit";
                const measureRef = asRefId(convArgs[1]);
                if (measureRef === undefined) {
                    throw new StepError(`STEP #${id} CONVERSION_BASED_UNIT: 缺少换算系数 MEASURE_WITH_UNIT 引用。`, { entityId: id });
                }
                const measureArgs =
                    this.doc.getPartArgs(measureRef, "LENGTH_MEASURE_WITH_UNIT") ??
                    this.doc.getPartArgs(measureRef, "MEASURE_WITH_UNIT");
                if (!measureArgs || measureArgs.length < 2) {
                    throw new StepError(`STEP #${id} CONVERSION_BASED_UNIT: #${measureRef} 不是有效的 MEASURE_WITH_UNIT。`, { entityId: id });
                }
                const value = stepNumber(measureArgs[0]);
                if (value === undefined || !Number.isFinite(value) || !(value > 0)) {
                    throw new StepError(`STEP #${measureRef}: 换算系数必须为正有限数。`, { entityId: measureRef });
                }
                const baseUnitId = asRefId(measureArgs[1]);
                if (baseUnitId === undefined) {
                    throw new StepError(`STEP #${measureRef}: 缺少基础单位引用。`, { entityId: measureRef });
                }
                const base = this.resolveLengthUnit(baseUnitId, visiting);
                if (!base) {
                    throw new StepError(`STEP #${id} CONVERSION_BASED_UNIT: 基础单位 #${baseUnitId} 不是可解析的长度单位。`, { entityId: id });
                }
                const record: StepUnitRecord = {
                    id,
                    unit: rawName.toLowerCase(),
                    sourceName: rawName,
                    unitSymbol: rawName,
                    kind: "conversion",
                    unitScaleToMm: value * base.unitScaleToMm,
                    definitionType: "CONVERSION_BASED_UNIT",
                    baseUnitId
                };
                return this.addUnitRecord(record);
            }
            return null;
        } finally {
            visiting.delete(id);
        }
    }

    /** 从 GLOBAL_UNIT_ASSIGNED_CONTEXT 提取源长度单位；若缺失则回退到 LENGTH_UNIT 推断，并记录多单位或不一致警告。 */
    public extractUnits(): void {
        const seenContexts = new Set<number>();
        for (const entity of this.doc.entities.values()) {
            const ctxArgs = this.doc.getPartArgs(entity.id, "GLOBAL_UNIT_ASSIGNED_CONTEXT");
            if (!ctxArgs) continue;
            const unitsList = asArray(ctxArgs[0]);
            if (!unitsList) continue;
            seenContexts.add(entity.id);
            for (const value of unitsList) {
                const unitId = asRefId(value);
                if (unitId === undefined) continue;
                const unit = this.resolveLengthUnit(unitId, new Set());
                if (unit) {
                    if (!this.primaryUnit) this.primaryUnit = unit;
                    if (!this.contextUnitIds.has(unit.id)) {
                        this.contextUnitIds.add(unit.id);
                        this.topLevelUnits.push(unit);
                    }
                    // 一个全局单位上下文只有一个长度单位；额外的长度单位记录为警告。
                    break;
                }
            }
        }
        if (!this.primaryUnit) {
            for (const entity of this.doc.entities.values()) {
                if (!this.doc.hasType(entity.id, "LENGTH_UNIT")) continue;
                const unit = this.resolveLengthUnit(entity.id, new Set());
                if (unit) {
                    this.primaryUnit = unit;
                    if (!this.contextUnitIds.has(unit.id)) {
                        this.contextUnitIds.add(unit.id);
                        this.topLevelUnits.push(unit);
                    }
                    this.warn(`未发现 GLOBAL_UNIT_ASSIGNED_CONTEXT，改为从单位实体 #${entity.id} 推断源长度单位 ${unit.unit}。`);
                    break;
                }
            }
        }
        const distinctScales = new Set(this.topLevelUnits.map(unit => `${unit.unit}:${unit.unitScaleToMm}`));
        if (distinctScales.size > 1) {
            this.warn(`检测到 ${distinctScales.size} 种不同长度单位；按要求不做隐式单位换算，保留源坐标。`);
        }
        if (!this.primaryUnit) {
            this.warn("STEP 文件未声明可解析的长度单位；unit 记为 null，unitScaleToMm 回退为 1，且不缩放坐标。");
        }
    }

    /**
     * 在嵌套 STEP 值或引用链中递归查找 COLOUR_RGB 颜色三元组。
     * @param value 待扫描的 STEP 值。
     * @param visited 已访问的实体集合，用于防止循环引用。
     * @param depth 当前递归深度。
     */
    private extractColourTuple(value: StepValue | undefined, visited = new Set<number>(), depth = 0): [number, number, number] | undefined {
        if (depth > 16 || value === undefined) return undefined;
        if (Array.isArray(value)) {
            for (const item of value) {
                const c = this.extractColourTuple(item, visited, depth + 1);
                if (c) return c;
            }
            return undefined;
        }
        if (isStepTyped(value)) {
            for (const arg of value.args) {
                const c = this.extractColourTuple(arg, visited, depth + 1);
                if (c) return c;
            }
            return undefined;
        }
        if (!isStepRef(value) || visited.has(value.id)) return undefined;
        const entity = this.doc.getEntity(value.id);
        if (!entity) return undefined;
        visited.add(value.id);
        try {
            for (const part of valueParts(entity)) {
                if (part.type === "COLOUR_RGB") {
                    const r = stepNumber(part.args[1]);
                    const g = stepNumber(part.args[2]);
                    const b = stepNumber(part.args[3]);
                    if (r !== undefined && g !== undefined && b !== undefined) return [r, g, b];
                } else if (part.type === "DRAUGHTING_PRE_DEFINED_COLOUR") {
                    const name = asEnum(part.args[0]) ?? "";
                    const rgb = PREDEFINED_COLOURS[name];
                    if (rgb) return [rgb[0], rgb[1], rgb[2]];
                }
                for (const arg of part.args) {
                    // 仅在浅层引用链中追随可能携带颜色的参数。
                    if (isStepRef(arg)) {
                        const c = this.extractColourTuple(arg, visited, depth + 1);
                        if (c) return c;
                    }
                }
            }
            return undefined;
        } finally {
            visited.delete(value.id);
        }
    }

    /**
     * 递归提取 FILL_AREA_STYLE_HATCHING、TILES 等图案填充记录。
     * @param value 待扫描的 STEP 值。
     * @param visited 已访问的实体集合，用于防止循环引用。
     * @param depth 当前递归深度。
     */
    private extractPatternSpec(value: StepValue | undefined, visited: Set<number>, depth: number): Array<Record<string, any>> {
        if (depth > 24 || value === undefined) return [];
        if (Array.isArray(value)) return value.flatMap(v => this.extractPatternSpec(v, visited, depth + 1));
        if (isStepTyped(value)) return value.args.flatMap(a => this.extractPatternSpec(a, visited, depth + 1));
        if (!isStepRef(value)) return [];
        if (visited.has(value.id)) return [];
        const entity = this.doc.getEntity(value.id);
        if (!entity) return [];
        visited.add(value.id);
        const out: Array<Record<string, any>> = [];
        try {
            for (const part of valueParts(entity)) {
                if (part.type === "HATCHING") {
                    const nums = part.args.filter(a => typeof a === "number" && Number.isFinite(a)) as number[];
                    const rec: Record<string, any> = { type: "HATCHING", entityId: entity.id };
                    if (nums.length > 0) rec.lineStyle = nums[0];
                    if (nums.length > 1) rec.spacing = nums[1];
                    if (nums.length > 2) rec.angle = nums[2];
                    if (nums.length > 3) rec.relativeOffset = nums[3];
                    out.push(rec);
                } else if (part.type === "FILL_AREA_STYLE_HATCHING") {
                    const rec: Record<string, any> = { type: "FILL_AREA_STYLE_HATCHING", entityId: entity.id };
                    const nums = part.args.filter(a => typeof a === "number" && Number.isFinite(a)) as number[];
                    if (nums.length > 0) rec.angle = nums[nums.length - 1];
                    const appearanceRef = part.args.find((a, i) => i > 0 && isStepRef(a) && this.doc.hasType((a as any).id, "CURVE_STYLE"));
                    const colour = this.extractColourTuple(appearanceRef);
                    if (colour) rec.colour = [clamp01(colour[0]), clamp01(colour[1]), clamp01(colour[2])];
                    for (const arg of part.args) {
                        if (!isStepRef(arg)) continue;
                        const argId = (arg as any).id as number;
                        if (this.doc.hasType(argId, "ONE_DIRECTION_REPEAT_FACTOR")) {
                            const repArgs = this.doc.getPartArgs(argId, "ONE_DIRECTION_REPEAT_FACTOR") ?? [];
                            for (const ra of repArgs) {
                                if (isStepRef(ra)) {
                                    try {
                                        const comps = this.readVectorComponents((ra as any).id, `#${argId} repeat_factor`, 3);
                                        rec.spacing = Math.hypot(comps[0], comps[1], comps[2]);
                                    } catch { /* 几何向量不可用 */ }
                                }
                            }
                        }
                    }
                    out.push(rec);
                } else if (part.type === "FILL_AREA_STYLE_TILES") {
                    const rec: Record<string, any> = { type: "FILL_AREA_STYLE_TILES", entityId: entity.id };
                    for (const arg of part.args) {
                        if (!isStepRef(arg)) continue;
                        const argId = (arg as any).id as number;
                        if (this.doc.hasType(argId, "TWO_DIRECTION_REPEAT_FACTOR")) {
                            const repArgs = this.doc.getPartArgs(argId, "TWO_DIRECTION_REPEAT_FACTOR") ?? [];
                            const vecs: number[][] = [];
                            for (const ra of repArgs) {
                                if (isStepRef(ra)) {
                                    try {
                                        const comps = this.readVectorComponents((ra as any).id, `#${argId} repeat_factor`, 3);
                                        vecs.push(comps);
                                    } catch { /* 忽略 */ }
                                }
                            }
                            if (vecs.length > 0) rec.repeatVectors = vecs;
                        } else {
                            const tileList = asArray(arg);
                            if (tileList && tileList.length > 0) {
                                rec.tileCount = tileList.length;
                            }
                        }
                    }
                    out.push(rec);
                }
                for (const arg of part.args) {
                    out.push(...this.extractPatternSpec(arg, visited, depth + 1));
                }
                if (part.type === "HATCHING" || part.type === "FILL_AREA_STYLE_HATCHING" || part.type === "FILL_AREA_STYLE_TILES") {
                    // 不要把已收集图案中引用的实体递归当作额外样式。
                    break;
                }
            }
            return out;
        } finally {
            visited.delete(value.id);
        }
    }

    /**
     * 递归解析样式引用链，将颜色、透明度与反射率等属性收集到 state。
     * @param value 待解析的 STEP 值。
     * @param visited 已访问的实体集合，用于防止循环引用。
     * @param chain 当前样式链上的实体类型名列表。
     * @param depth 当前递归深度。
     * @param state 收集结果的样式状态对象。
     */
    private resolveStyleValue(
        value: StepValue | undefined,
        visited: Set<number>,
        chain: string[],
        depth: number,
        state: {
                        /** 样式解析状态中收集到的原始 RGB 颜色。 */
            raw?: [number, number, number];
                        /** 颜色名称。 */
            colorName?: string;
                        /** 当前样式链上的实体类型名列表。 */
            chain: string[];
                        /** 颜色实体的编号。 */
            colourId?: number;
                        /** 收集到的透明度原始值。 */
            transparency?: number;
                        /** 收集到的反射率属性。 */
            reflectance?: ResolvedReflectance;
        }
    ): void {
        if (depth > 32 || value === undefined) return;
        if (Array.isArray(value)) {
            for (const item of value) this.resolveStyleValue(item, visited, chain, depth + 1, state);
            return;
        }
        if (isStepTyped(value)) {
            for (const arg of value.args) this.resolveStyleValue(arg, visited, chain, depth + 1, state);
            return;
        }
        if (!isStepRef(value)) return;
        const id = value.id;
        if (visited.has(id)) return;
        const entity = this.doc.entities.get(id);
        if (!entity) {
            throw new StepError(`STEP 样式引用: 引用了不存在的实体 #${id}。`, { entityId: id });
        }
        visited.add(id);
        try {
            for (const part of valueParts(entity)) {
                const nextChain = [...chain, part.type];
                if (part.type === "COLOUR_RGB") {
                    const r = asFiniteNumber(part.args[1], `#${entity.id} COLOUR_RGB red`);
                    const g = asFiniteNumber(part.args[2], `#${entity.id} COLOUR_RGB green`);
                    const b = asFiniteNumber(part.args[3], `#${entity.id} COLOUR_RGB blue`);
                    if (state.raw === undefined) {
                        const colorName = asString(part.args[0]);
                        state.raw = [r, g, b];
                        state.colorName = colorName && colorName.length > 0 ? colorName : undefined;
                        state.chain = nextChain;
                        state.colourId = entity.id;
                    }
                    continue;
                }
                if (part.type === "DRAUGHTING_PRE_DEFINED_COLOUR") {
                    const name = asEnum(part.args[0]) ?? "";
                    const rgb = PREDEFINED_COLOURS[name];
                    if (rgb && state.raw === undefined) {
                        state.raw = [rgb[0], rgb[1], rgb[2]];
                        state.colorName = name;
                        state.chain = nextChain;
                        state.colourId = entity.id;
                    }
                    continue;
                }
                if (
                    part.type === "SURFACE_STYLE_REFLECTANCE_AMBIENT" ||
                    part.type === "SURFACE_STYLE_REFLECTANCE_AMBIENT_DIFFUSE" ||
                    part.type === "SURFACE_STYLE_REFLECTANCE_AMBIENT_DIFFUSE_SPECULAR"
                ) {
                    const numbers: number[] = [];
                    for (const arg of part.args) {
                        if (typeof arg === "number" && Number.isFinite(arg)) numbers.push(arg);
                    }
                    if (numbers.length > 0) {
                        const refl = state.reflectance ?? (state.reflectance = {});
                        if (refl.ambientReflectance === undefined) refl.ambientReflectance = numbers[0];
                        if (part.args.some(a => typeof a !== "string" && !Array.isArray(a))) {
                            if (refl.diffuseReflectance === undefined && numbers.length >= 2) refl.diffuseReflectance = numbers[1];
                            if (refl.specularReflectance === undefined && numbers.length >= 3) refl.specularReflectance = numbers[2];
                            if (refl.specularExponent === undefined && numbers.length >= 4) refl.specularExponent = numbers[3];
                        }
                        if (part.type === "SURFACE_STYLE_REFLECTANCE_AMBIENT_DIFFUSE_SPECULAR") {
                            // 实体可能只序列化 [ambient, diffuse, specular, exponent, colour]；
                            // 确认多数字形式能被识别（命名形式在 args[0] 处为字符串）。
                            refl.ambientReflectance = numbers[0];
                            if (numbers.length >= 2) refl.diffuseReflectance = numbers[1];
                            if (numbers.length >= 3) refl.specularReflectance = numbers[2];
                            if (numbers.length >= 4) refl.specularExponent = numbers[3];
                            const colour = this.extractColourTuple(part.args[5] ?? part.args[4]);
                            if (colour) refl.specularColour = colour;
                        }
                    }
                    continue;
                }
                if (part.type === "SURFACE_STYLE_TRANSPARENT") {
                    let transparency: number | undefined;
                    for (let i = part.args.length - 1; i >= 0; i--) {
                        const n = stepNumber(part.args[i]);
                        if (n !== undefined) {
                            transparency = n;
                            break;
                        }
                    }
                    if (transparency !== undefined && state.transparency === undefined) {
                        if (!Number.isFinite(transparency)) {
                            throw new StepError(`#${entity.id} SURFACE_STYLE_TRANSPARENT: transparency 不是有限数。`, { entityId: entity.id });
                        }
                        state.transparency = clamp01(transparency);
                    }
                    continue;
                }
                let indices: number[] = [];
                switch (part.type) {
                    case "FILL_AREA_STYLE_COLOUR":
                    case "FILL_AREA_STYLE":
                    case "SURFACE_SIDE_STYLE":
                    case "SURFACE_STYLE_USAGE":
                    case "SURFACE_STYLE_RENDERING":
                    case "SURFACE_STYLE_SILHOUETTE":
                    case "SURFACE_STYLE_BOUNDARY":
                    case "SURFACE_STYLE_PARAMETER_LINE":
                    case "FILL_AREA_STYLE_TEXTURE":
                        indices = [1];
                        break;
                    case "SURFACE_STYLE_FILL_AREA":
                        indices = [0];
                        break;
                    case "SURFACE_STYLE_RENDERING_WITH_PROPERTIES":
                        indices = [1, 2];
                        break;
                    case "PRESENTATION_STYLE_ASSIGNMENT":
                        indices = [0];
                        break;
                    case "STYLED_ITEM":
                    case "STYLED_TESSELLATED_FACE_OR_SURFACE_WITH_SINGLE_TEXTURE":
                        indices = [1];
                        break;
                    case "OVER_RIDING_STYLED_ITEM":
                        indices = [1, 3];
                        break;
                    case "CURVE_STYLE":
                        indices = [3];
                        break;
                    case "CURVE_STYLE_FONT":
                    case "CURVE_STYLE_RENDERING":
                    case "PRESENTATION_STYLE_BY_CONTEXT":
                        indices = [1];
                        break;
                    default:
                        if (STYLE_CONTAINER_TYPES.has(part.type)) {
                            indices = part.args.map((_, i) => i);
                        }
                        break;
                }
                for (const index of indices) {
                    if (index < part.args.length) {
                        this.resolveStyleValue(part.args[index], visited, nextChain, depth + 1, state);
                    }
                }
            }
        } finally {
            visited.delete(id);
        }
    }

    /** 生成下一个可用的材质名称（STEP_MATERIAL_序号）。 */
    private nextMaterialName(): string {
        return `STEP_MATERIAL_${Object.keys(this.materials).length + 1}`;
    }

    /**
     * 把解析出的纹理附加到材质的漫反射贴图，并写入嵌入内容与尺寸元数据。
     * @param material 目标材质。
     * @param texture 纹理样式。
     */
    private attachTexture(material: Material, texture: ResolvedTextureStyle): void {
        if (material.diffuseMap && material.diffuseMap.file === texture.file) return;
        const map: TextureMap = {
            file: texture.file,
            options: { clamp: texture.repeating === false },
            textureType: texture.format ? texture.format.toLowerCase() : undefined,
            textureUse: "diffuse"
        };
        if (texture.embeddedContent) {
            map.embeddedContent = texture.embeddedContent;
            map.options = map.options ?? {};
            if (texture.width !== undefined) (map.options as any).texres = Math.max(texture.width, texture.height ?? texture.width);
        }
        if (texture.sourceUri) map.uvSet = map.uvSet;
        material.diffuseMap = map;
        if (!material.textures) material.textures = [];
        material.textures.push(map);
        if (texture.width !== undefined || texture.height !== undefined || texture.pixelData) {
            (material as any).textureMetadata = {
                sourceUri: texture.sourceUri,
                width: texture.width,
                height: texture.height,
                format: texture.format,
                pixelData: texture.pixelData
            };
        }
    }

    /**
     * 把纹理附加为材质的反射贴图（若尚未设置）。
     * @param material 目标材质。
     * @param texture 纹理样式。
     */
    private attachReflectionTexture(material: Material, texture: ResolvedTextureStyle): void {
        if (material.reflectionMap) return;
        const map: TextureMap = {
            file: texture.file,
            options: { clamp: texture.repeating === false },
            textureType: texture.format ? texture.format.toLowerCase() : undefined,
            textureUse: "reflection"
        };
        if (texture.embeddedContent) map.embeddedContent = texture.embeddedContent;
        material.reflectionMap = map;
        if (!material.textures) material.textures = [];
        material.textures.push(map);
    }

    /**
     * 按颜色、透明度、纹理、反射率与图案查找或创建材质并缓存复用。
     * @param color RGB 颜色（0–1）。
     * @param opacity 不透明度，1 为完全不透明。
     * @param texture 可选纹理样式。
     * @param reflectance 可选反射率属性。
     * @param patterns 可选图案列表。
     */
    private getOrCreateMaterial(
        color: [number, number, number],
        opacity = 1,
        texture?: ResolvedTextureStyle,
        reflectance?: ResolvedReflectance,
        patterns?: Array<Record<string, any>>
    ): Material {
        const textureKey = texture
            ? `|${texture.file}|${texture.format ?? ""}|${texture.repeating === false ? "clamp" : "repeat"}|${texture.embeddedContent ? "emb" + texture.embeddedContent.byteLength : ""}|${texture.sourceUri ?? ""}`
            : "";
        const reflectanceKey = reflectance ? `|refl:${JSON.stringify(reflectance)}` : "";
        const patternKey = patterns && patterns.length > 0 ? `|pat:${JSON.stringify(patterns)}` : "";
        const key = `${color[0].toFixed(6)},${color[1].toFixed(6)},${color[2].toFixed(6)}|${opacity.toFixed(6)}${textureKey}${reflectanceKey}${patternKey}`;
        const existing = this.materialByColorKey.get(key);
        if (existing) return existing;
        const name = this.nextMaterialName();
        const material: Material = {
            name,
            diffuse: new Vector3(color[0], color[1], color[2])
        };
        if (opacity < 1) material.opacity = opacity;
        if (reflectance) {
            if (reflectance.ambientReflectance !== undefined) material.ambientFactor = reflectance.ambientReflectance;
            if (reflectance.diffuseReflectance !== undefined) material.diffuseFactor = reflectance.diffuseReflectance;
            if (reflectance.specularReflectance !== undefined) {
                material.specularFactor = reflectance.specularReflectance;
                material.reflectionFactor = reflectance.specularReflectance;
            }
            if (reflectance.specularExponent !== undefined) material.specularExponent = reflectance.specularExponent;
            if (reflectance.specularColour) {
                material.specular = new Vector3(
                    clamp01(reflectance.specularColour[0]),
                    clamp01(reflectance.specularColour[1]),
                    clamp01(reflectance.specularColour[2])
                );
            }
        }
        if (texture) {
            this.attachTexture(material, texture);
            if (reflectance && reflectance.specularReflectance !== undefined) {
                this.attachReflectionTexture(material, texture);
            }
        }
        if (patterns && patterns.length > 0) {
            (material as any).fillPatterns = patterns;
            (material as any).hatching = patterns.filter(p => p.type === "HATCHING" || p.type === "FILL_AREA_STYLE_HATCHING");
        }
        this.materialByColorKey.set(key, material);
        Object.defineProperty(this.materials, name, {
            value: material,
            enumerable: true,
            configurable: true,
            writable: true
        });
        return material;
    }

    /**
     * 读取纹理图像字节：先查预加载资源，再同步查找外部资源或 data URI；缺失时返回 undefined。
     * @param uri 纹理 URI 或文件名。
     */
    private loadTextureBytes(uri: string): Uint8Array | undefined {
        const preloaded = (this.options as any).__textureResources as Map<string, Uint8Array> | undefined;
        if (preloaded) {
            const direct = preloaded.get(uri);
            if (direct) return direct;
            for (const [k, v] of preloaded) {
                if (k.endsWith("/" + uri.replace(/^\.\//, "")) || k === uri.replace(/^\.\//, "")) return v;
            }
        }
        try {
            const data = lookupResourceSync(uri, this.options, this.options.baseUrl, true);
            if (data !== undefined) return data instanceof Uint8Array ? data : resourceToBytes(data);
        } catch { /* 缺失纹理记录在 metadata 中，不致命 */ }
        return undefined;
    }

    /**
     * 解析 TEXTURE_IMAGE 等实体的图像内容，提取格式、文件名候选、嵌入字节、尺寸与像素数组。
     * @param entityId 纹理图像实体编号。
     * @param typeName 实体类型名。
     * @param args 实体参数列表。
     * @param visited 已访问实体集合（防环）。
     * @param repeatingFromParent 从父样式继承的纹理重复标志。
     */
    private parseTextureImageEntity(
        entityId: number,
        typeName: string,
        args: StepValue[],
        visited: Set<number>,
        repeatingFromParent?: boolean
    ): ResolvedTextureStyle | null {
        const fileCandidates: string[] = [];
        let format: string | undefined;
        let embeddedContent: Uint8Array | undefined;
        let sourceUri: string | undefined;
        let width: number | undefined;
        let height: number | undefined;
        let pixelData: { 
            /** 纹理图像宽度（像素）。 */
            width?: number; 
            /** 纹理图像高度（像素）。 */
            height?: number; 
            /** 每个像素的分量数。 */
            components?: number; 
            /** 像素数值数组。 */
            values: number[] } | undefined;
        let repeating = repeatingFromParent;
        let base = typeof args[0] === "string" ? 1 : 0;
        void base;
        const scan =
            /**
             * 递归扫描纹理实体参数，提取像素数组、data URI、格式名与文件名候选。
             * @param value 待扫描的 STEP 值。
             * @param depth 当前递归深度。
             */
            (value: StepValue, depth: number): void => {
            if (depth > 6) return;
            if (Array.isArray(value)) {
                const nums = value.filter(v => typeof v === "number") as number[];
                if (nums.length === value.length && nums.length >= 8 && nums.length <= 4096 &&
                    value.every(v => typeof v === "number" && Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 255)) {
                    if (!pixelData) pixelData = { values: nums };
                }
                for (const item of value) scan(item, depth + 1);
                return;
            }
            if (typeof value === "number") return;
            if (typeof (value as any) === "string") {
                const text = String(value).trim();
                if (!text) return;
                if (/^data:/i.test(text)) {
                    try {
                        const decoded = decodeDataUri(text);
                        embeddedContent = decoded.data;
                        const sub = decoded.mediaType.split("/")[1]?.toUpperCase();
                        if (sub) format = sub === "JPG" ? "JPEG" : sub === "SVG+XML" ? "SVG" : sub;
                        sourceUri = text.slice(0, Math.min(text.length, 256));
                    } catch { /* 保留为文件字符串 */ }
                    return;
                }
                const upper = text.toUpperCase();
                if (/^(PNG|JPEG|JPG|TIFF|TIF|BMP|GIF|WEBP|TGA|EXR)$/.test(upper)) {
                    format = upper === "JPG" ? "JPEG" : upper;
                    return;
                }
                if (/\.(png|jpe?g|tiff?|bmp|gif|webp|tga|exr)(?:[?#].*)?$/i.test(text) || /^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
                    fileCandidates.push(text);
                    return;
                }
                if (/^[A-Za-z0-9+/=\s]+$/.test(text) && text.replace(/\s+/g, "").length >= 24) {
                    try {
                        const decoded = decodeBase64ToBytes(text);
                        if (decoded.length >= 8) embeddedContent = decoded;
                    } catch { /* 不是 Base64 */ }
                }
            }
            if (!value || typeof value !== "object") return;
            if (isStepEnum(value)) {
                const name = value.name.toUpperCase();
                if (name === "T") { repeating = true; return; }
                if (name === "F") { repeating = false; return; }
                if (/PNG|JPEG|JPG|TIFF|TIF|BMP|GIF|WEBP|TGA|EXR/.test(name)) format = name === "JPG" ? "JPEG" : name;
                return;
            }
            if (value && typeof value === "object" && (value as any).kind === "binary") {
                try {
                    const hex = String((value as any).value).replace(/\s+/g, "");
                    const unused = parseInt(hex.charAt(0), 16);
                    let body = hex.slice(1);
                    if (body.length % 2) body += "0";
                    const bytes = new Uint8Array(body.length / 2);
                    for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(body.slice(i * 2, i * 2 + 2), 16);
                    if (body.length > 0) embeddedContent = unused ? bytes.slice(0, bytes.length - 1) : bytes;
                } catch { /* 格式错误的二进制保留为文件元数据 */ }
                return;
            }
            if (isStepTyped(value)) { for (const a of value.args) scan(a, depth + 1); return; }
            if (isStepRef(value)) {
                if (visited.has(value.id)) return;
                const nested = this.doc.getEntity(value.id);
                if (!nested) return;
                visited.add(value.id);
                try {
                    for (const part of valueParts(nested)) {
                        if (part.type === "TEXTURE_IMAGE" || part.type.includes("TEXTURE")) {
                            for (const a of part.args) scan(a, depth + 1);
                        } else if (part.type === "COLOUR_RGB" || part.type === "CARTESIAN_POINT") {
                            // 忽略无关的几何引用
                        } else if (depth < 4) {
                            for (const a of part.args) if (typeof a === "string" || Array.isArray(a) || isStepRef(a)) scan(a, depth + 1);
                        }
                    }
                } finally { visited.delete(value.id); }
                return;
            }
        };
        for (const arg of args) scan(arg, 0);
        const scalarNumbers: number[] = [];
        for (const arg of args) {
            if (typeof arg === "number" && Number.isFinite(arg)) scalarNumbers.push(arg);
        }
        if (scalarNumbers.length >= 2) {
            const last = scalarNumbers[scalarNumbers.length - 1];
            const prev = scalarNumbers[scalarNumbers.length - 2];
            if (Number.isInteger(last) && Number.isInteger(prev) && last > 0 && prev > 0 && last <= 65536 && prev <= 65536) {
                width = prev;
                height = last;
                if (pixelData) { pixelData.width = width; pixelData.height = height; }
            }
        }
        if (fileCandidates.length === 0 && embeddedContent === undefined && pixelData === undefined) {
            // 没有图像实体但带标签文件名的曲面纹理。
            const label = args.find(a => typeof a === "string" && a.length > 0) as string | undefined;
            if (label) fileCandidates.push(label);
        }
        let file = fileCandidates[0];
        if (!file) {
            if (pixelData) file = `embedded_pixels_${entityId}.raw`;
            else if (embeddedContent) file = `embedded_texture_${entityId}.${(format ?? "bin").toLowerCase()}`;
            else return null;
        }
        if (!format) {
            const ext = file.match(/\.([a-z0-9]+)(?:[?#].*)?$/i)?.[1];
            if (ext) format = ext.toUpperCase() === "JPG" ? "JPEG" : ext.toUpperCase();
        }
        if (pixelData) {
            const bytes = new Uint8Array(pixelData.values.map(v => Math.max(0, Math.min(255, Math.round(v)))));
            if (!embeddedContent && bytes.length > 0) embeddedContent = bytes;
            pixelData.components = pixelData.components;
        }
        if (!embeddedContent && fileCandidates.length > 0) {
            const loaded = this.loadTextureBytes(fileCandidates[0]);
            if (loaded) { embeddedContent = loaded; sourceUri = fileCandidates[0]; }
            else sourceUri = fileCandidates[0];
        }
        // 从嵌套数组中提取可选 UV 坐标对（LIST[2:2] OF non_negative_real）。
        const coordinates: Vec2[] = [];
        const collectUv =
            /**
             * 递归收集嵌套数组中的二维 UV 坐标对。
             * @param value 待扫描的 STEP 值。
             */
            (value: StepValue): void => {
            if (!Array.isArray(value)) return;
            if (value.length === 2 && typeof value[0] === "number" && typeof value[1] === "number") {
                coordinates.push([value[0], value[1]]);
                return;
            }
            for (const item of value) collectUv(item);
        };
        for (const arg of args) collectUv(arg);
        return {
            file,
            coordinates,
            format,
            repeating: repeating === undefined ? true : repeating,
            embeddedContent,
            sourceUri,
            width,
            height,
            pixelData
        };
    }

    /**
     * 从样式参数树中递归解析纹理样式（文件名、UV 坐标、嵌入内容、重复方式等）。
     * @param value 待解析的 STEP 值。
     * @param visited 已访问实体集合（防环）。
     * @param depth 当前递归深度。
     */
    private extractTextureSpec(
        value: StepValue | undefined,
        visited: Set<number>,
        depth: number
    ): ResolvedTextureStyle | null {
        if (depth > 20 || value === undefined) return null;
        if (Array.isArray(value)) {
            for (const item of value) {
                const found = this.extractTextureSpec(item, visited, depth + 1);
                if (found) return found;
            }
            return null;
        }
        if (isStepTyped(value)) {
            for (const arg of value.args) {
                const found = this.extractTextureSpec(arg, visited, depth + 1);
                if (found) return found;
            }
            return null;
        }
        if (!isStepRef(value)) return null;
        const id = value.id;
        if (visited.has(id)) return null;
        const entity = this.doc.getEntity(id);
        if (!entity) return null;
        visited.add(id);
        try {
            for (const part of valueParts(entity)) {
                if (part.type === "SINGLE_TEXTURE_STYLE_TESSELLATION_SPECIFICATION") {
                    const args = part.args;
                    let base = 0;
                    if (args.length >= 5 && typeof args[0] === "string" && typeof args[1] === "string" && Array.isArray(args[2])) {
                        base = 1;
                    }
                    const file = asString(args[base]);
                    const coordsRaw = asArray(args[base + 1]);
                    if (!file || !coordsRaw || coordsRaw.length === 0) {
                        this.warn(`#${entity.id} SINGLE_TEXTURE_STYLE_TESSELLATION_SPECIFICATION 缺少 texture_image 或 texture_coordinates，已忽略该纹理样式。`);
                        return null;
                    }
                    const coordinates: Vec2[] = [];
                    for (let i = 0; i < coordsRaw.length; i++) {
                        const pair = asArray(coordsRaw[i]);
                        if (!pair || pair.length < 2) {
                            this.warn(`#${entity.id} SINGLE_TEXTURE_STYLE_TESSELLATION_SPECIFICATION: texture_coordinates[${i}] 不是 UV 二元组，已忽略该纹理样式。`);
                            return null;
                        }
                        const u = stepNumber(pair[0]);
                        const v = stepNumber(pair[1]);
                        if (u === undefined || v === undefined || !Number.isFinite(u) || !Number.isFinite(v)) {
                            this.warn(`#${entity.id} SINGLE_TEXTURE_STYLE_TESSELLATION_SPECIFICATION: texture_coordinates[${i}] 含非有限值，已忽略该纹理样式。`);
                            return null;
                        }
                        coordinates.push([u, v]);
                    }
                    const format = asEnum(args[base + 2]);
                    const repeating = stepBoolean(args[base + 3]);
                    let embeddedContent: Uint8Array | undefined;
                    let sourceUri: string | undefined;
                    if (/^data:/i.test(file)) {
                        try {
                            const decoded = decodeDataUri(file);
                            embeddedContent = decoded.data;
                            sourceUri = file.slice(0, Math.min(file.length, 256));
                        } catch { /* 保留文件名 */ }
                    } else {
                        const bytes = this.loadTextureBytes(file);
                        if (bytes) { embeddedContent = bytes; sourceUri = file; }
                    }
                    return {
                        file,
                        coordinates,
                        format: format || undefined,
                        repeating: repeating === undefined ? true : repeating,
                        embeddedContent,
                        sourceUri
                    };
                }
                if (
                    part.type === "TEXTURE_IMAGE" || part.type === "IMAGE_TEXTURE" ||
                    part.type === "FILL_AREA_STYLE_TEXTURE" && part.args.every(a => typeof a !== "string" || a === "")
                ) {
                    const parsed = this.parseTextureImageEntity(entity.id, part.type, part.args, visited);
                    if (parsed) return parsed;
                }
                if (part.type === "TEXTURE_IMAGE" || part.type === "IMAGE_TEXTURE") {
                    const parsed = this.parseTextureImageEntity(entity.id, part.type, part.args, visited);
                    if (parsed) return parsed;
                }
                if (
                    part.type === "FILL_AREA_STYLE_TEXTURE" || part.type === "SURFACE_STYLE_TEXTURE" ||
                    part.type === "TEXTURE_MAP" || part.type === "TEXTURE_STYLE_SPECIFICATION" ||
                    part.type === "TEXTURE_STYLE_TESSELLATION_SPECIFICATION"
                ) {
                    // 先查找嵌套的图像 / 纹理规格。
                    for (const arg of part.args) {
                        const found = this.extractTextureSpec(arg, visited, depth + 1);
                        if (found) return found;
                    }
                    const parsed = this.parseTextureImageEntity(entity.id, part.type, part.args, visited);
                    if (parsed) return parsed;
                    continue;
                }
                for (const arg of part.args) {
                    const found = this.extractTextureSpec(arg, visited, depth + 1);
                    if (found) return found;
                }
            }
            return null;
        } finally {
            visited.delete(id);
        }
    }

    /**
     * 以仅含纹理（或纹理加反射率/图案）的样式登记记录并绑定到目标实体。
     * @param styledItemId STYLED_ITEM 实体编号。
     * @param targetId 样式目标实体编号。
     * @param texture 纹理样式。
     * @param overlay 是否为 OVER_RIDING_STYLED_ITEM 覆盖样式。
     * @param reflectance 可选的反射率属性。
     * @param patterns 可选的图案列表。
     */
    private registerTextureStyle(
        styledItemId: number,
        targetId: number | undefined,
        texture: ResolvedTextureStyle,
        overlay: boolean,
        reflectance?: ResolvedReflectance,
        patterns?: Array<Record<string, any>>
    ): void {
        const material = this.getOrCreateMaterial([1, 1, 1], 1, texture, reflectance, patterns);
        const targetType = targetId !== undefined ? (this.doc.getTypeNames(targetId).join("+") || undefined) : undefined;
        const record: StepStyleAssignmentRecord = {
            styledItemId,
            targetId,
            targetType,
            material: material.name,
            colorName: texture.file,
            sourceColor: [1, 1, 1],
            color: [1, 1, 1],
            clamped: false,
            opacity: 1,
            textureFile: texture.file,
            textureFormat: texture.format,
            repeatingPattern: texture.repeating !== false,
            textureCoordinateCount: texture.coordinates.length,
            textureEmbedded: !!texture.embeddedContent,
            textureByteLength: texture.embeddedContent?.byteLength,
            textureWidth: texture.width,
            textureHeight: texture.height,
            textureSource: texture.sourceUri,
            reflectance: reflectance ? { ...reflectance } : undefined,
            hatching: patterns && patterns.length > 0 ? patterns : undefined,
            patternCount: patterns?.length ?? 0,
            applied: false,
            fallback: false
        };
        this.styleRecords.push(record);
        if (targetId === undefined) return;
        const existing = this.directStyles.get(targetId);
        if (existing && !overlay) {
            this.warn(`#${styledItemId} STYLED_ITEM 对 #${targetId} 重复赋样式；采用先出现样式，后者保留在 metadata.styles 中。`);
            return;
        }
        if (existing && existing.record.applied) existing.record.applied = false;
        this.directStyles.set(targetId, { material, record, texture, reflectance, patterns: patterns && patterns.length > 0 ? patterns : undefined });
    }

    /**
     * 登记颜色样式记录，创建或复用材质，并处理覆盖与重复赋色规则。
     * @param styledItemId STYLED_ITEM 实体编号。
     * @param targetId 样式目标实体编号。
     * @param raw 原始 RGB 颜色。
     * @param colorName 颜色名称（可选）。
     * @param overlay 是否为覆盖样式。
     * @param transparency 可选透明度（0 不透明，1 全透明）。
     * @param texture 可选纹理样式。
     * @param reflectance 可选反射率。
     * @param patterns 可选图案列表。
     */
    private registerStyle(
        styledItemId: number,
        targetId: number | undefined,
        raw: [number, number, number],
        colorName: string | undefined,
        overlay: boolean,
        transparency?: number,
        texture?: ResolvedTextureStyle,
        reflectance?: ResolvedReflectance,
        patterns?: Array<Record<string, any>>
    ): void {
        const color: [number, number, number] = [clamp01(raw[0]), clamp01(raw[1]), clamp01(raw[2])];
        const clamped = color[0] !== raw[0] || color[1] !== raw[1] || color[2] !== raw[2];
        const opacity = transparency === undefined ? 1 : clamp01(1 - clamp01(transparency));
        const material = this.getOrCreateMaterial(color, opacity, texture, reflectance, patterns);
        const targetType = targetId !== undefined ? (this.doc.getTypeNames(targetId).join("+") || undefined) : undefined;
        const record: StepStyleAssignmentRecord = {
            styledItemId,
            targetId,
            targetType,
            material: material.name,
            colorName,
            sourceColor: [raw[0], raw[1], raw[2]],
            color,
            clamped,
            opacity,
            applied: false,
            fallback: false
        };
        if (transparency !== undefined) record.transparency = clamp01(transparency);
        if (texture) {
            record.textureFile = texture.file;
            record.textureFormat = texture.format;
            record.repeatingPattern = texture.repeating !== false;
            record.textureCoordinateCount = texture.coordinates.length;
            record.textureEmbedded = !!texture.embeddedContent;
            record.textureByteLength = texture.embeddedContent?.byteLength;
            record.textureWidth = texture.width;
            record.textureHeight = texture.height;
            record.textureSource = texture.sourceUri;
        }
        if (reflectance) record.reflectance = { ...reflectance };
        if (patterns && patterns.length > 0) {
            record.hatching = patterns;
            record.patternCount = patterns.length;
        }
        this.styleRecords.push(record);
        if (targetId === undefined) return;
        const existing = this.directStyles.get(targetId);
        if (existing && !overlay) {
            this.warn(`#${styledItemId} STYLED_ITEM 对 #${targetId} 重复赋色；采用先出现样式，后者保留在 metadata.styles 中。`);
            return;
        }
        if (existing && existing.record.applied) {
            // 覆盖样式替换直接映射；除非已被其他地方使用，否则把前一条记录标记为未应用。
            existing.record.applied = false;
        }
        this.directStyles.set(targetId, { material, record, texture, reflectance, patterns });
    }

    /** 扫描文档中的 STYLED_ITEM 等赋值实体，解析颜色、纹理、反射率与图案并建立目标样式映射。 */
    public collectStyles(): void {
        const styledTypes = new Set([
            "STYLED_ITEM",
            "OVER_RIDING_STYLED_ITEM",
            "STYLED_TESSELLATED_FACE_OR_SURFACE_WITH_SINGLE_TEXTURE"
        ]);
        for (const entity of this.doc.entities.values()) {
            for (const part of valueParts(entity)) {
                if (!styledTypes.has(part.type)) continue;
                const targetId = asRefId(part.args[2]);
                if (targetId !== undefined && !this.doc.entities.has(targetId)) {
                    throw new StepError(`STEP #${entity.id} ${part.type}: 引用了不存在的目标实体 #${targetId}。`, { entityId: entity.id });
                }
                const state: {
                                        /** 样式解析状态中的原始 RGB 颜色。 */
                    raw?: [number, number, number];
                                        /** 颜色名称。 */
                    colorName?: string;
                                        /** 样式链上的实体类型名列表。 */
                    chain: string[];
                                        /** 颜色实体编号。 */
                    colourId?: number;
                                        /** 透明度原始值。 */
                    transparency?: number;
                                        /** 反射率属性。 */
                    reflectance?: ResolvedReflectance;
                } = { chain: [] };
                this.resolveStyleValue(part.args[1], new Set(), [], 0, state);
                let texture = this.extractTextureSpec(part.args[1], new Set(), 0);
                let patterns = this.extractPatternSpec(part.args[1], new Set(), 0);
                if (part.type === "OVER_RIDING_STYLED_ITEM" && part.args.length > 3) {
                    if (!state.raw) this.resolveStyleValue(part.args[3], new Set(), [], 0, state);
                    if (!texture) texture = this.extractTextureSpec(part.args[3], new Set(), 0);
                    if (patterns.length === 0) patterns = this.extractPatternSpec(part.args[3], new Set(), 0);
                }
                if (!state.raw && !texture && !state.reflectance && patterns.length === 0) {
                    this.warn(`#${entity.id} ${part.type} 未解析出 COLOUR_RGB 颜色、纹理或图案（目标 ${targetId !== undefined ? "#" + targetId : "<缺失>"}）。`);
                    continue;
                }
                if (state.raw) {
                    this.registerStyle(
                        entity.id,
                        targetId,
                        state.raw,
                        state.colorName,
                        part.type === "OVER_RIDING_STYLED_ITEM",
                        state.transparency,
                        texture ?? undefined,
                        state.reflectance,
                        patterns.length > 0 ? patterns : undefined
                    );
                } else if (texture) {
                    this.registerTextureStyle(
                        entity.id, targetId, texture, part.type === "OVER_RIDING_STYLED_ITEM",
                        state.reflectance, patterns.length > 0 ? patterns : undefined
                    );
                } else if (state.reflectance || patterns.length > 0) {
                    // 仅含图案/反射率的样式：合成承载 metadata 的白色基础材质。
                    this.registerStyle(
                        entity.id, targetId, [1, 1, 1], undefined,
                        part.type === "OVER_RIDING_STYLED_ITEM", state.transparency,
                        undefined, state.reflectance, patterns.length > 0 ? patterns : undefined
                    );
                }
            }
        }
    }

    /**
     * 返回实体的直接样式；没有时沿用继承样式。
     * @param entityId 实体编号。
     * @param inherited 可选的继承样式。
     */
    private styleForEntity(entityId: number, inherited?: ResolvedStyle): ResolvedStyle | undefined {
        return this.directStyles.get(entityId) ?? inherited;
    }

    /**
     * 将样式对应的审计记录标记为已应用。
     * @param style 样式对象（可选）。
     */
    private markStyleApplied(style?: ResolvedStyle): void {
        if (style) style.record.applied = true;
    }

    /** 收尾样式回退：若所有样式均未应用，则把首个可用样式材质回退赋给未着色面，并为未应用记录标注回退原因。 */
    private finishStyleFallback(): void {
        const anyApplied = this.styleRecords.some(record => record.applied);
        if (!anyApplied && this.styleRecords.length > 0 && this.meshes.length > 0) {
            const first = this.styleRecords.find(record => !!this.materials[record.material]);
            if (first) {
                let count = 0;
                for (const mesh of this.meshes) {
                    for (const face of mesh.faces) {
                        if (!face.material) {
                            face.material = first.material;
                            count++;
                        }
                    }
                }
                if (count > 0) {
                    first.applied = true;
                    first.fallback = true;
                    first.fallbackReason = "styled-item-target-not-rendered";
                    this.styleFallbackApplied = true;
                    this.warn(`STYLED_ITEM 未能关联到已渲染几何，已将首个样式材质 ${first.material} 回退应用到 ${count} 个未着色面。`);
                }
            }
        }
        for (const record of this.styleRecords) {
            if (!record.applied) {
                record.fallback = true;
                record.fallbackReason = record.fallbackReason ?? "target-not-rendered";
            }
        }
    }

    // ------------------------------------------------------------------
    // 实体便捷读取器
    // ------------------------------------------------------------------

    /**
     * 读取加载器内部实体，缺失时抛出 StepError。
     * @param id 实体编号。
     * @param context 错误信息中的操作上下文。
     */
    private requireEntity(id: number, context: string): StepEntity {
        const entity = this.doc.entities.get(id);
        if (!entity) throw new StepError(`STEP ${context}: 引用了不存在的实体 #${id}。`, { entityId: id });
        return entity;
    }

    /**
     * 读取指定实体分量的参数，实体缺失或类型不符时抛出 StepError。
     * @param id 实体编号。
     * @param type 分量类型名。
     * @param context 错误信息中的操作上下文。
     */
    private requirePartArgs(id: number, type: string, context: string): StepValue[] {
        const args = this.doc.getPartArgs(id, type);
        if (!args) {
            const names = this.doc.getTypeNames(id);
            if (names.length === 0) throw new StepError(`STEP ${context}: 引用了不存在的实体 #${id}。`, { entityId: id });
            throw new StepError(`STEP ${context}: 实体 #${id} 类型为 ${names.join("+")}，期望 ${type}。`, { entityId: id });
        }
        return args;
    }

    /**
     * 要求值为实体引用并返回其 id，否则抛出 StepError。
     * @param value 待检查的 STEP 值。
     * @param context 错误信息中的操作上下文。
     */
    private requireRef(value: StepValue | undefined, context: string): number {
        const id = asRefId(value);
        if (id === undefined) throw new StepError(`STEP ${context}: 期望实体引用，实际 ${describeValue(value)}。`);
        return id;
    }

    /**
     * 要求值为布尔枚举（.T./.F.）并返回布尔值，否则抛出 StepError。
     * @param value 待检查的 STEP 值。
     * @param context 错误信息中的操作上下文。
     */
    private requireBool(value: StepValue | undefined, context: string): boolean {
        const b = stepBoolean(value);
        if (b === undefined) throw new StepError(`STEP ${context}: 期望布尔枚举 .T./.F.，实际 ${describeValue(value)}。`);
        return b;
    }

    /**
     * 读取 CARTESIAN_POINT 实体为三维坐标。
     * @param id CARTESIAN_POINT 实体编号。
     * @param context 错误信息中的操作上下文。
     */
    private readCartesianPoint(id: number, context: string): Vec3 {
        const args = this.requirePartArgs(id, "CARTESIAN_POINT", context);
        const coords = asArray(args[1]);
        if (!coords || coords.length !== 3) {
            throw new StepError(`STEP #${id} CARTESIAN_POINT: 3D 坐标必须含 3 个分量，实际 ${coords ? coords.length : "非列表"}。`, { entityId: id });
        }
        const x = asFiniteNumber(coords[0], `#${id} CARTESIAN_POINT x`);
        const y = asFiniteNumber(coords[1], `#${id} CARTESIAN_POINT y`);
        const z = asFiniteNumber(coords[2], `#${id} CARTESIAN_POINT z`);
        if (!float32Finite(x) || !float32Finite(y) || !float32Finite(z)) {
            throw new StepError(`STEP #${id} CARTESIAN_POINT: 坐标超出 float32 可表示范围。`, { entityId: id });
        }
        return [x, y, z];
    }

    /**
     * 读取 DIRECTION 实体并归一化为三维单位向量。
     * @param id DIRECTION 实体编号。
     * @param context 错误信息中的操作上下文。
     */
    private readDirection(id: number, context: string): Vec3 {
        const args = this.requirePartArgs(id, "DIRECTION", context);
        const ratios = asArray(args[1]);
        if (!ratios || ratios.length !== 3) {
            throw new StepError(`STEP #${id} DIRECTION: 3D 方向必须含 3 个分量。`, { entityId: id });
        }
        const x = asFiniteNumber(ratios[0], `#${id} DIRECTION x`);
        const y = asFiniteNumber(ratios[1], `#${id} DIRECTION y`);
        const z = asFiniteNumber(ratios[2], `#${id} DIRECTION z`);
        return [x, y, z];
    }

    /**
     * 读取可选的 DIRECTION 引用；省略或派生值返回 null。
     * @param value 可选的方向引用值。
     * @param context 错误信息中的操作上下文。
     */
    private readOptionalDirection(value: StepValue | undefined, context: string): Vec3 | null {
        if (value === undefined || isOmitted(value) || isDerived(value)) return null;
        const id = asRefId(value);
        if (id === undefined) throw new StepError(`STEP ${context}: 期望 DIRECTION 引用或 $，实际 ${describeValue(value)}。`);
        return this.readDirection(id, context);
    }

    /**
     * 解析并缓存 COORDINATES_LIST 实体的坐标数组与点数。
     * @param coordsId COORDINATES_LIST 实体编号。
     * @param contextId 用于错误上下文的实体编号。
     */
    private readCoordinates(coordsId: number, contextId: number): CoordinatesData {
        const cached = this.coordsCache.get(coordsId);
        if (cached) return cached;
        const args = this.requirePartArgs(coordsId, "COORDINATES_LIST", `#${contextId} 的 coordinates`);
        const npoints = parseIntStrict(args[1], `#${coordsId} COORDINATES_LIST npoints`);
        const list = asArray(args[2]);
        if (!list) throw new StepError(`STEP #${coordsId} COORDINATES_LIST: 缺少 position_coords 列表。`, { entityId: coordsId });
        if (npoints < 0) throw new StepError(`STEP #${coordsId} COORDINATES_LIST: npoints=${npoints} 非法。`, { entityId: coordsId });
        if (list.length !== npoints) {
            throw new StepError(`STEP #${coordsId} COORDINATES_LIST: npoints=${npoints} 与 position_coords 数量 ${list.length} 不一致。`, { entityId: coordsId });
        }
        if (this.coordinateCount + npoints > this.limits.maxVertices) {
            throw new StepError(`STEP #${coordsId} COORDINATES_LIST: 坐标数量超过上限 ${this.limits.maxVertices}。`, { entityId: coordsId });
        }
        const points = new Float64Array(npoints * 3);
        for (let i = 0; i < npoints; i++) {
            const triple = asArray(list[i]);
            if (!triple || triple.length !== 3) {
                throw new StepError(`STEP #${coordsId} COORDINATES_LIST: 第 ${i + 1} 个点不是三元组。`, { entityId: coordsId });
            }
            const x = asFiniteNumber(triple[0], `#${coordsId} COORDINATES_LIST 第 ${i + 1} 点 x`);
            const y = asFiniteNumber(triple[1], `#${coordsId} COORDINATES_LIST 第 ${i + 1} 点 y`);
            const z = asFiniteNumber(triple[2], `#${coordsId} COORDINATES_LIST 第 ${i + 1} 点 z`);
            if (!float32Finite(x) || !float32Finite(y) || !float32Finite(z)) {
                throw new StepError(`STEP #${coordsId} COORDINATES_LIST: 第 ${i + 1} 个点坐标超出 float32 可表示范围。`, { entityId: coordsId });
            }
            points[i * 3] = x;
            points[i * 3 + 1] = y;
            points[i * 3 + 2] = z;
        }
        const data: CoordinatesData = { points, count: npoints };
        this.coordinateCount += npoints;
        this.coordsCache.set(coordsId, data);
        return data;
    }

    /**
     * 累计已用顶点数并校验 maxVertices 上限。
     * @param count 新增顶点数。
     * @param context 错误信息中的操作上下文。
     */
    private consumePolygonVertices(count: number, context: string): void {
        if (this.coordinateCount + count > this.limits.maxVertices) {
            throw new StepError(`STEP ${context}: 顶点数量超过上限 ${this.limits.maxVertices}。`);
        }
        this.coordinateCount += count;
    }

    /**
     * 累计已生成三角形数并校验 maxTriangles 上限。
     * @param count 新增三角形数。
     * @param contextId 错误上下文中的实体编号。
     */
    private consumeTriangles(count: number, contextId: number): void {
        if (count <= 0) return;
        if (this.emittedTriangleCount + count > this.limits.maxTriangles) {
            throw new StepError(`STEP #${contextId}: 三角形数量超过上限 ${this.limits.maxTriangles}。`, { entityId: contextId });
        }
        this.emittedTriangleCount += count;
    }

    /**
     * 在展开或索引大型三角形表之前预检三角形预算，超出上限时立即抛出 StepError。
     * @param addCount 预计新增的三角形数。
     * @param contextId 错误上下文中的实体编号。
     */
    private assertTriangleBudget(addCount: number, contextId: number): void {
        if (!(addCount > 0)) return;
        if (this.emittedTriangleCount + addCount > this.limits.maxTriangles) {
            throw new StepError(`STEP #${contextId}: 三角形数量超过上限 ${this.limits.maxTriangles}。`, { entityId: contextId });
        }
    }

    // ------------------------------------------------------------------
    // 放置与变换
    // ------------------------------------------------------------------

    /**
     * 将放置实体（AXIS2_PLACEMENT_3D/2D、CARTESIAN_TRANSFORMATION_OPERATOR_3D 等）解析为 4×4 行向量矩阵。
     * @param id 放置实体编号。
     */
    private getPlacementMatrix(id: number): Mat4 {
        const entity = this.requireEntity(id, "placement");
        const types = this.doc.getTypeNames(id);
        try {
            if (this.doc.hasType(id, "AXIS2_PLACEMENT_3D")) {
                const args = this.requirePartArgs(id, "AXIS2_PLACEMENT_3D", "placement");
                const locationId = this.requireRef(args[1], `#${id} AXIS2_PLACEMENT_3D location`);
                const location = this.readCartesianPoint(locationId, `#${id} AXIS2_PLACEMENT_3D location`);
                const axis = this.readOptionalDirection(args[2], `#${id} AXIS2_PLACEMENT_3D axis`);
                const refDirection = this.readOptionalDirection(args[3], `#${id} AXIS2_PLACEMENT_3D ref_direction`);
                return buildAxis2Placement(location, axis, refDirection, `#${id} AXIS2_PLACEMENT_3D`);
            }
            if (this.doc.hasType(id, "CARTESIAN_TRANSFORMATION_OPERATOR_3D")) {
                return this.getCartesianOperatorMatrix(id);
            }
            if (this.doc.hasType(id, "ITEM_DEFINED_TRANSFORMATION")) {
                return this.getItemDefinedTransformationMatrix(id);
            }
        } catch (error) {
            if (error instanceof StepError && error.entityId === undefined) {
                throw new StepError(error.message, { entityId: id });
            }
            throw error;
        }
        throw new StepError(`STEP #${id}: 不支持的 placement/transformation 类型 ${types.join("+") || "<unknown>"}。`, { entityId: id });
    }

    /**
     * 读取 CARTESIAN_TRANSFORMATION_OPERATOR_3D（含复杂实例形式）并构造其 4×4 变换矩阵。
     * @param id 变换操作符实体编号。
     */
    private getCartesianOperatorMatrix(id: number): Mat4 {
        const entity = this.requireEntity(id, "CARTESIAN_TRANSFORMATION_OPERATOR_3D");
        let args = this.doc.getPartArgs(id, "CARTESIAN_TRANSFORMATION_OPERATOR_3D");
        let axis1Val: StepValue | undefined;
        let axis2Val: StepValue | undefined;
        let originVal: StepValue | undefined;
        let scaleVal: StepValue | undefined;
        let axis3Val: StepValue | undefined;
        if (args && args.length >= 5) {
            // 简单序列化（6、7 或 8 个字段）：最后五个字段始终是
            // axis1、axis2、local_origin、scale、axis3；前面的字段是名称/描述。
            const tail = args.slice(-5);
            axis1Val = tail[0];
            axis2Val = tail[1];
            originVal = tail[2];
            scaleVal = tail[3];
            axis3Val = tail[4];
        } else {
            // 复杂序列化分散在多个超类型中。
            const base = this.doc.getPartArgs(id, "CARTESIAN_TRANSFORMATION_OPERATOR");
            if (!base || base.length < 4) {
                throw new StepError(`STEP #${id} CARTESIAN_TRANSFORMATION_OPERATOR_3D: 参数不足。`, { entityId: id });
            }
            axis1Val = base[0];
            axis2Val = base[1];
            originVal = base[2];
            scaleVal = base[3];
            axis3Val = args && args.length > 0 ? args[0] : undefined;
        }
        const originId = this.requireRef(originVal, `#${id} CARTESIAN_TRANSFORMATION_OPERATOR_3D local_origin`);
        const origin = this.readCartesianPoint(originId, `#${id} CARTESIAN_TRANSFORMATION_OPERATOR_3D local_origin`);
        const axis1 = this.readOptionalDirection(axis1Val, `#${id} CARTESIAN_TRANSFORMATION_OPERATOR_3D axis1`);
        const axis2 = this.readOptionalDirection(axis2Val, `#${id} CARTESIAN_TRANSFORMATION_OPERATOR_3D axis2`);
        const axis3 = this.readOptionalDirection(axis3Val, `#${id} CARTESIAN_TRANSFORMATION_OPERATOR_3D axis3`);
        let scale: number | undefined;
        if (scaleVal === undefined || isOmitted(scaleVal) || isDerived(scaleVal)) scale = 1;
        else scale = asFiniteNumber(scaleVal, `#${id} CARTESIAN_TRANSFORMATION_OPERATOR_3D scale`);
        try {
            return buildCartesianTransformationOperator3d(
                axis1,
                axis2,
                origin,
                scale,
                axis3,
                `#${id} CARTESIAN_TRANSFORMATION_OPERATOR_3D`
            );
        } catch (error) {
            if (error instanceof StepError && error.entityId === undefined) {
                throw new StepError(error.message, { entityId: id });
            }
            throw error;
        }
    }

    /**
     * 由 ITEM_DEFINED_TRANSFORMATION 的两个变换项构造 4×4 变换矩阵。
     * @param id ITEM_DEFINED_TRANSFORMATION 实体编号。
     */
    private getItemDefinedTransformationMatrix(id: number): Mat4 {
        const args = this.requirePartArgs(id, "ITEM_DEFINED_TRANSFORMATION", "transformation");
        const item1 = this.requireRef(args[2], `#${id} ITEM_DEFINED_TRANSFORMATION transform_item_1`);
        const item2 = this.requireRef(args[3], `#${id} ITEM_DEFINED_TRANSFORMATION transform_item_2`);
        const m1 = this.getPlacementMatrix(item1);
        const m2 = this.getPlacementMatrix(item2);
        return multiplyMat4(invertMat4(m1, `#${id} ITEM_DEFINED_TRANSFORMATION transform_item_1 求逆`), m2);
    }

    /**
     * 解析表示关系中的变换，返回作用于子表示（或映射项）的 4×4 矩阵。
     * @param transformId 变换实体编号。
     * @param relationId 关系实体编号，用于错误上下文。
     */
    private getRelationshipMatrix(transformId: number, relationId: number): Mat4 {
        const entity = this.requireEntity(transformId, `#${relationId} 的 transformation_operator`);
        if (this.doc.hasType(transformId, "ITEM_DEFINED_TRANSFORMATION")) {
            return this.getItemDefinedTransformationMatrix(transformId);
        }
        if (this.doc.hasType(transformId, "CARTESIAN_TRANSFORMATION_OPERATOR_3D")) {
            return this.getCartesianOperatorMatrix(transformId);
        }
        throw new StepError(
            `STEP #${relationId}: 不支持的 transformation_operator #${transformId}（${this.doc.getTypeNames(transformId).join("+")}）。`,
            { entityId: relationId }
        );
    }

    // ------------------------------------------------------------------
    // 表示图发现
    // ------------------------------------------------------------------

    /**
     * 识别表示实体并解析其名称、类型、items 与上下文编号。
     * @param entity 候选 STEP 实体。
     */
    private detectRepInfo(entity: StepEntity): RepInfo | null {
        for (const part of valueParts(entity)) {
            if (!isRepresentationTypeName(part.type)) continue;
            if (part.args.length < 3) {
                throw new StepError(`STEP #${entity.id} ${part.type}: representation 需要 name/items/context 三个参数。`, { entityId: entity.id });
            }
            const name = asString(part.args[0]) ?? "";
            const itemsValue = asArray(part.args[1]);
            if (!itemsValue) {
                throw new StepError(`STEP #${entity.id} ${part.type}: items 必须为实体引用列表。`, { entityId: entity.id });
            }
            const items: number[] = [];
            for (const value of itemsValue) {
                const refId = asRefId(value);
                if (refId === undefined) {
                    throw new StepError(`STEP #${entity.id} ${part.type}: items 中含非引用项（${describeValue(value)}）。`, { entityId: entity.id });
                }
                items.push(refId);
            }
            return { id: entity.id, type: part.type, name, items, contextId: asRefId(part.args[2]) };
        }
        return null;
    }

    /**
     * 解析通用 REPRESENTATION 实体（仅在其他表示显式映射时才遍历），提取其条目与名称信息。
     * @param entity 候选 STEP 实体。
     */
    private detectGenericRepInfo(entity: StepEntity): RepInfo | null {
        for (const part of valueParts(entity)) {
            if (part.type !== "REPRESENTATION") continue;
            if (part.args.length < 3 || !Array.isArray(part.args[1])) return null;
            const items: number[] = [];
            for (const value of part.args[1]) {
                const id = asRefId(value);
                if (id === undefined) return null;
                items.push(id);
            }
            return {
                id: entity.id,
                type: part.type,
                name: asString(part.args[0]) ?? "",
                items,
                contextId: asRefId(part.args[2])
            };
        }
        return null;
    }

    /**
     * 在实体的各分量中查找首个类型匹配的分量。
     * @param entity STEP 实体。
     * @param types 候选类型名列表。
     */
    private findEntityPart(entity: StepEntity, types: readonly string[]): StepComplexPart | undefined {
        for (const part of valueParts(entity)) {
            if (types.includes(part.type)) return part;
        }
        return undefined;
    }

    /**
     * 沿 PRODUCT_DEFINITION_SHAPE 解析关联的产品定义与产品名称。
     * @param pdsId PRODUCT_DEFINITION_SHAPE 实体编号。
     */
    private resolveProductNameFromPds(pdsId: number): { 
        /** 关联的产品定义编号。 */
        productDefId?: number; 
        /** 解析出的产品名称。 */
        name?: string } {
        const pdsArgs = this.doc.getPartArgs(pdsId, "PRODUCT_DEFINITION_SHAPE");
        if (!pdsArgs) return {};
        const defId = asRefId(pdsArgs[2]);
        const pdsName = asString(pdsArgs[0])?.trim();
        if (defId === undefined) return { name: pdsName || undefined };
        const pdArgs = this.doc.getPartArgs(defId, "PRODUCT_DEFINITION");
        if (!pdArgs) return { name: pdsName || undefined };
        const pdId = asString(pdArgs[0])?.trim();
        const pdDesc = asString(pdArgs[1])?.trim();
        let name: string | undefined = pdsName || pdId || pdDesc;
        const formationId = asRefId(pdArgs[2]);
        if (formationId !== undefined && this.doc.entities.has(formationId)) {
            const formation = this.findEntityPart(this.doc.entities.get(formationId)!, [
                "PRODUCT_DEFINITION_FORMATION",
                "PRODUCT_DEFINITION_FORMATION_WITH_SPECIFIED_SOURCE"
            ]);
            const productId = formation ? asRefId(formation.args[2]) : undefined;
            if (productId !== undefined) {
                const productEntity = this.doc.entities.get(productId);
                const product = productEntity ? this.findEntityPart(productEntity, ["PRODUCT"]) : undefined;
                if (product) {
                    const prodId = asString(product.args[0])?.trim();
                    const prodName = asString(product.args[1])?.trim();
                    // PRODUCT(id, name, description, frame_of_reference)；依次回退到 id、description。
                    const prodDesc = asString(product.args[2])?.trim();
                    name = prodName || prodId || prodDesc || pdsName || pdId || pdDesc;
                }
            }
        }
        return { productDefId: defId, name };
    }

    /** 扫描文档建立表示索引、产品名称映射、装配边与根表示集合。 */
    private buildRepresentations(): void {
        for (const entity of this.doc.entities.values()) {
            const info = this.detectRepInfo(entity);
            if (!info) continue;
            this.repInfos.set(entity.id, info);
            this.repByIdOrder.push(entity.id);
            this.repSummaries.set(entity.id, {
                id: entity.id,
                type: info.type,
                name: info.name || `${info.type}_${entity.id}`,
                root: false,
                meshNames: []
            });
        }

        // 形状定义 -> 产品名称与表示。
        for (const entity of this.doc.entities.values()) {
            const part = this.findEntityPart(entity, ["SHAPE_DEFINITION_REPRESENTATION"]);
            if (!part) continue;
            const pdsId = this.requireRef(part.args[0], `#${entity.id} SHAPE_DEFINITION_REPRESENTATION definition`);
            const repId = this.requireRef(part.args[1], `#${entity.id} SHAPE_DEFINITION_REPRESENTATION used_representation`);
            this.requireEntity(repId, `#${entity.id} SHAPE_DEFINITION_REPRESENTATION used_representation`);
            if (!this.repInfos.has(repId)) {
                // 某些 AP242 文件指向我们未分类的子类型；只有在其不携带任何 items 类参数时才失败。
                const repEntity = this.requireEntity(repId, `#${entity.id} SHAPE_DEFINITION_REPRESENTATION used_representation`);
                const info = this.detectRepInfo(repEntity);
                if (!info) {
                    throw new StepError(
                        `STEP #${entity.id} SHAPE_DEFINITION_REPRESENTATION: #${repId} (${this.doc.getTypeNames(repId).join("+")}) 不是受支持的 representation。`,
                        { entityId: entity.id }
                    );
                }
                this.repInfos.set(repId, info);
                this.repByIdOrder.push(repId);
            }
            const product = this.resolveProductNameFromPds(pdsId);
            if (product.productDefId !== undefined) {
                if (!this.repByProductDef.has(product.productDefId)) this.repByProductDef.set(product.productDefId, repId);
                if (!this.productDefByRep.has(repId)) this.productDefByRep.set(repId, product.productDefId);
                if (product.name && !this.productNameByDef.has(product.productDefId)) {
                    this.productNameByDef.set(product.productDefId, product.name);
                }
            }
            if (product.name && !this.repProductName.has(repId)) this.repProductName.set(repId, product.name);
            if (product.productDefId !== undefined && product.name) {
                this.productNameByDef.set(product.productDefId, product.name);
            }
            const info: ProductShapeInfo = { repId, productDefId: product.productDefId, productName: product.name, pdsId };
            this.shapeDefinitionReps.push(info);
        }

        // NEXT_ASSEMBLY_USAGE_OCCURRENCE 记录。
        for (const entity of this.doc.entities.values()) {
            const part = this.findEntityPart(entity, ["NEXT_ASSEMBLY_USAGE_OCCURRENCE"]);
            const isNauo = !!part || valueParts(entity).some(p => p.type.endsWith("_ASSEMBLY_USAGE_OCCURRENCE"));
            if (!part && !isNauo) continue;
            const rec = part ?? valueParts(entity).find(p => p.type.endsWith("_ASSEMBLY_USAGE_OCCURRENCE"));
            if (!rec || rec.args.length < 5) {
                this.warn(`#${entity.id} ASSEMBLY_USAGE_OCCURRENCE: 参数不足，已忽略。`);
                continue;
            }
            const parent = asRefId(rec.args[3]);
            const child = asRefId(rec.args[4]);
            if (parent === undefined || child === undefined) {
                this.warn(`#${entity.id} ASSEMBLY_USAGE_OCCURRENCE: relating/related product_definition 不是引用，已忽略。`);
                continue;
            }
            const occurrenceId = asString(rec.args[0])?.trim() || String(entity.id);
            const name = asString(rec.args[1])?.trim() || occurrenceId;
            this.nauoMap.set(entity.id, {
                id: entity.id,
                occurrenceId,
                name,
                parentProductDefId: parent,
                childProductDefId: child
            });
        }

        // 上下文相关的形状表示把 NAUO 绑定到带变换的表示关系。
        for (const entity of this.doc.entities.values()) {
            const part = this.findEntityPart(entity, ["CONTEXT_DEPENDENT_SHAPE_REPRESENTATION"]);
            if (!part) continue;
            if (part.args.length < 2) {
                this.warn(`#${entity.id} CONTEXT_DEPENDENT_SHAPE_REPRESENTATION: 参数不足，已忽略。`);
                continue;
            }
            const relId = asRefId(part.args[0]);
            const representedId = asRefId(part.args[1]);
            if (relId === undefined || representedId === undefined) {
                this.warn(`#${entity.id} CONTEXT_DEPENDENT_SHAPE_REPRESENTATION: 引用参数非法，已忽略。`);
                continue;
            }
            let nauoId: number | undefined;
            if (this.nauoMap.has(representedId)) {
                nauoId = representedId;
            } else {
                const pdsArgs = this.doc.getPartArgs(representedId, "PRODUCT_DEFINITION_SHAPE");
                const defId = pdsArgs ? asRefId(pdsArgs[2]) : undefined;
                if (defId !== undefined && this.nauoMap.has(defId)) nauoId = defId;
            }
            if (nauoId === undefined) {
                this.addLimitation({
                    entityId: entity.id,
                    type: "UNRESOLVED_ASSEMBLY_USAGE",
                    reason: "CONTEXT_DEPENDENT_SHAPE_REPRESENTATION 未能关联到 NEXT_ASSEMBLY_USAGE_OCCURRENCE，已跳过该装配边。"
                });
                continue;
            }
            const nauo = this.nauoMap.get(nauoId)!;
            const relationEntity = this.doc.entities.get(relId);
            if (!relationEntity) {
                throw new StepError(`STEP #${entity.id} CONTEXT_DEPENDENT_SHAPE_REPRESENTATION: 引用了不存在的 relationship #${relId}。`, { entityId: entity.id });
            }
            const rrPart = this.findEntityPart(relationEntity, ["REPRESENTATION_RELATIONSHIP"]);
            const rrwtPart = this.findEntityPart(relationEntity, ["REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION"]);
            let rrArgs: StepValue[] | undefined = rrPart?.args;
            let transformId: number | undefined;
            if (rrwtPart) transformId = asRefId(rrwtPart.args[0]);
            if (!rrArgs) {
                const directType = valueParts(relationEntity)[0]?.type ?? "";
                if (directType === "REPRESENTATION_RELATIONSHIP" || directType === "REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION" || directType === "SHAPE_REPRESENTATION_RELATIONSHIP") {
                    const directArgs = valueParts(relationEntity)[0].args;
                    rrArgs = directArgs;
                    if (transformId === undefined && directArgs.length > 4) transformId = asRefId(directArgs[4]);
                }
            }
            if (!rrArgs || rrArgs.length < 4 || transformId === undefined) {
                this.addLimitation({
                    entityId: entity.id,
                    type: "UNRESOLVED_ASSEMBLY_USAGE",
                    reason: `装配 relationship #${relId} 缺少 REPRESENTATION_RELATIONSHIP 或 transformation_operator，已跳过。`
                });
                continue;
            }
            const rep1 = asRefId(rrArgs[2]);
            const rep2 = asRefId(rrArgs[3]);
            const parentRep = this.repByProductDef.get(nauo.parentProductDefId);
            const childRep = this.repByProductDef.get(nauo.childProductDefId);
            if (parentRep === undefined || childRep === undefined || rep1 === undefined || rep2 === undefined) {
                this.addLimitation({
                    entityId: entity.id,
                    type: "UNRESOLVED_ASSEMBLY_USAGE",
                    reason: `装配用法 #${nauoId} 的父子 product_definition 缺少 SHAPE_DEFINITION_REPRESENTATION 或 relationship 表示引用，已跳过。`
                });
                continue;
            }
            let forward: boolean | undefined;
            if (rep1 === childRep && rep2 === parentRep) forward = true;
            else if (rep1 === parentRep && rep2 === childRep) forward = false;
            if (forward === undefined) {
                // 回退：检查 ITEM_DEFINED_TRANSFORMATION 条目是否属于子/父表示。
                const idtArgs = this.doc.getPartArgs(transformId, "ITEM_DEFINED_TRANSFORMATION");
                const item1 = idtArgs ? asRefId(idtArgs[2]) : undefined;
                const item2 = idtArgs ? asRefId(idtArgs[3]) : undefined;
                const childItems = new Set(this.repInfos.get(childRep)?.items ?? []);
                const parentItems = new Set(this.repInfos.get(parentRep)?.items ?? []);
                if (item1 !== undefined && item2 !== undefined) {
                    if (childItems.has(item1) && parentItems.has(item2)) forward = true;
                    else if (childItems.has(item2) && parentItems.has(item1)) forward = false;
                }
            }
            if (forward === undefined) {
                this.addLimitation({
                    entityId: entity.id,
                    type: "UNRESOLVED_ASSEMBLY_USAGE",
                    reason: `装配 relationship #${relId} 的 rep_1=${rep1}/rep_2=${rep2} 与父子表示 #${childRep}/#${parentRep} 方向无法匹配，已跳过。`
                });
                continue;
            }
            let local: Mat4;
            try {
                const relationMatrix = this.getRelationshipMatrix(transformId, relId);
                local = forward
                    ? relationMatrix
                    : invertMat4(relationMatrix, `#${relId} 装配变换反向求逆`);
            } catch (error) {
                if (error instanceof StepError) throw error;
                throw new StepError(`STEP #${relId}: 装配变换计算失败: ${error instanceof Error ? error.message : String(error)}`, { entityId: relId });
            }
            if (!this.repInfos.has(parentRep) || !this.repInfos.has(childRep)) {
                this.warn(`装配用法 #${nauoId}: 父/子表示 #${parentRep}/#${childRep} 不是可遍历的 representation，已忽略。`);
                continue;
            }
            const edge: AssemblyEdge = {
                parentRepId: parentRep,
                childRepId: childRep,
                localMatrix: local,
                name: nauo.name || this.productNameByDef.get(nauo.childProductDefId) || `component_${nauoId}`,
                nauoId,
                parentProductDefId: nauo.parentProductDefId,
                childProductDefId: nauo.childProductDefId
            };
            let list = this.assemblyEdgesByRep.get(parentRep);
            if (!list) {
                list = [];
                this.assemblyEdgesByRep.set(parentRep, list);
            }
            list.push(edge);
            this.incomingReps.add(childRep);
            this.assemblyRecords.push({
                nauoId,
                occurrenceId: nauo.occurrenceId,
                name: edge.name,
                parentRepId: parentRep,
                childRepId: childRep,
                parentProductDefId: nauo.parentProductDefId,
                childProductDefId: nauo.childProductDefId,
                directionReversed: !forward,
                localTransform: Array.from(local)
            });
        }

        // 来自 MAPPED_ITEM 引用的入边（轻量扫描；遍历时再详细校验）。
        for (const info of this.repInfos.values()) {
            for (const itemId of info.items) {
                const entity = this.doc.entities.get(itemId);
                if (!entity) continue;
                const mapped = this.findEntityPart(entity, ["MAPPED_ITEM"]);
                if (!mapped) continue;
                const sourceId = asRefId(mapped.args[1]);
                if (sourceId === undefined) continue;
                const sourceEntity = this.doc.entities.get(sourceId);
                if (!sourceEntity) continue;
                const mapPart = this.findEntityPart(sourceEntity, ["REPRESENTATION_MAP"]);
                if (!mapPart) continue;
                const mappedRepId = asRefId(mapPart.args[1]);
                if (mappedRepId !== undefined) this.incomingReps.add(mappedRepId);
            }
        }

        this.rootRepIds = this.repByIdOrder.filter(id => !this.incomingReps.has(id));
        if (this.rootRepIds.length === 0 && this.repByIdOrder.length > 0) {
            throw new StepError(
                `STEP 表示引用图存在循环（${this.repByIdOrder.length} 个表示均被其他表示引用），无法确定根表示。`,
                { entityId: this.repByIdOrder[0] }
            );
        }
        for (const id of this.rootRepIds) {
            const summary = this.repSummaries.get(id);
            if (summary) {
                summary.root = true;
                const productName = this.repProductName.get(id);
                if (productName) summary.productName = productName;
            }
        }
    }

    /** 从根表示的形状定义与产品名称映射中确定主产品名称。 */
    private primaryProductName(): string | undefined {
        for (const repId of this.rootRepIds) {
            const name = this.repProductName.get(repId);
            if (name && name.trim()) return name.trim();
        }
        for (const info of this.shapeDefinitionReps) {
            if (info.productName && info.productName.trim()) return info.productName.trim();
        }
        for (const name of this.repProductName.values()) {
            if (name.trim()) return name.trim();
        }
        return undefined;
    }

    // ------------------------------------------------------------------
    // 遍历
    // ------------------------------------------------------------------

    /**
     * 渲染一个表示：按条目分发渲染并递归处理映射项，同时检测循环引用。
     * @param repId 表示实体编号。
     * @param context 当前发射上下文（变换、路径、继承样式与栈）。
     */
    private renderRepresentation(repId: number, context: EmissionContext): void {
        const info = this.repInfos.get(repId);
        if (!info) {
            throw new StepError(`STEP: 表示 #${repId} 未定义。`, { entityId: repId });
        }
        if (context.stack.includes(repId)) {
            const cycle = [...context.stack, repId].map(id => `#${id}`).join(" -> ");
            throw new StepError(`STEP: 检测到 representation 循环引用 ${cycle}。`, { entityId: repId });
        }
        const stack = [...context.stack, repId];
        const repStyle = this.styleForEntity(repId, context.inheritedStyle);
        for (const itemId of info.items) {
            const item = this.requireEntity(itemId, `表示 #${repId} 的 items`);
            const mapped = this.findEntityPart(item, ["MAPPED_ITEM"]);
            if (mapped) {
                this.renderMappedItem(itemId, mapped, { ...context, inheritedStyle: repStyle, stack });
                continue;
            }
            const itemPath = `${context.path}/${info.name || info.type}_${repId}`;
            const handled = this.renderGeometryItem(itemId, {
                world: context.world,
                path: itemPath,
                inheritedStyle: repStyle,
                stack,
                repId,
                rootDedup: context.rootDedup
            });
            if (handled) continue;
            if (this.collectAnnotationItem(itemId)) continue;
            const types = this.doc.getTypeNames(itemId);
            const ignorable = types.length > 0 && types.every(type => NON_GEOMETRY_REP_ITEM_TYPES.has(type));
            if (!ignorable) {
                this.addLimitation({
                    entityId: itemId,
                    type: "UNSUPPORTED_REPRESENTATION_ITEM",
                    itemType: types.join("+") || "UNKNOWN",
                    reason: `表示 #${repId} 中的 item #${itemId} 类型 ${types.join("+") || "UNKNOWN"} 未被支持，已跳过（文件其余几何仍正常加载）。`
                });
            }
        }

        // 产品装配用法：把子表示放置到该父表示中。
        const assemblyEdges = this.assemblyEdgesByRep.get(repId);
        if (assemblyEdges) {
            for (const edge of assemblyEdges) {
                const childWorld = multiplyMat4(edge.localMatrix, context.world);
                const childPath = `${context.path}/${edge.name || "component"}`;
                const childInfo = this.repInfos.get(edge.childRepId);
                this.recordOccurrence({
                    kind: "assembly-usage",
                    entityId: edge.nauoId,
                    sourceRepId: edge.childRepId,
                    parentRepId: repId,
                    name: edge.name,
                    worldTransform: Array.from(childWorld),
                    productName: this.productNameByDef.get(edge.childProductDefId ?? -1) ?? childInfo?.name
                });
                this.renderRepresentation(edge.childRepId, {
                    world: childWorld,
                    path: childPath,
                    inheritedStyle: undefined,
                    stack,
                    rootDedup: false
                });
            }
        }
    }

    /**
     * 尝试把几何项作为非几何注释收集到 metadata.annotations，成功时返回 true。
     * @param itemId 表示条目实体编号。
     */
    private collectAnnotationItem(itemId: number): boolean {
        const types = this.doc.getTypeNames(itemId);
        if (types.length === 0 || !types.some(type => isAnnotationTypeName(type))) return false;
        const texts: string[] = [];
        const seen = new Set<number>();
        const queue: Array<{ 
            /** 注释文本值队列中的实体编号。 */
            id: number; 
            /** 遍历深度。 */
            depth: number }> = [{ id: itemId, depth: 0 }];
        while (queue.length > 0) {
            const current = queue.shift()!;
            if (current.depth > 6 || seen.has(current.id)) continue;
            seen.add(current.id);
            const entity = this.doc.entities.get(current.id);
            if (!entity) continue;
            for (const part of valueParts(entity)) {
                const isTextEntity = (part.type.includes("TEXT") && !part.type.includes("CONTEXT") && part.type !== "TEXTURE") ||
                    part.type === "CHARACTER_LITERAL";
                if (isTextEntity) {
                    for (let i = 0; i < part.args.length; i++) {
                        const value = part.args[i];
                        if (typeof value === "string" && value.trim().length > 0) {
                            // 当文本字面量跟在后面时跳过文本实体的前导名称字段。
                            if (i === 0 && part.args.length > 1) continue;
                            if (!texts.includes(value)) texts.push(value);
                        }
                    }
                }
                const visitValue =
                    /**
                     * 遍历参数值中的实体引用并按深度将其加入注释值队列。
                     * @param value 待遍历的 STEP 值。
                     */
                    (value: StepValue): void => {
                    if (Array.isArray(value)) { for (const item of value) visitValue(item); return; }
                    if (isStepRef(value)) queue.push({ id: value.id, depth: current.depth + 1 });
                };
                for (const arg of part.args) visitValue(arg);
            }
        }
        const name = this.getItemName(itemId);
        const record: StepAnnotationRecord = { entityId: itemId, type: types.join("+"), name };
        if (texts.length > 0) {
            record.text = texts.join("\n");
            record.referencedTexts = texts;
        }
        this.annotations.push(record);
        this.annotationCount++;
        return true;
    }

    /**
     * 记录一条实例（MAPPED_ITEM 或装配用法），保留至多 MAX_OCCURRENCE_RECORDS 条。
     * @param record 实例记录。
     */
    private recordOccurrence(record: StepOccurrenceRecord): void {
        if (this.occurrences.length < MAX_OCCURRENCE_RECORDS) this.occurrences.push(record);
    }

    /**
     * 渲染 MAPPED_ITEM：按映射源与映射变换把源表示的几何实例化到当前上下文。
     * @param itemId MAPPED_ITEM 实体编号。
     * @param mapped 映射项分量。
     * @param context 当前发射上下文。
     */
    private renderMappedItem(
        itemId: number,
        mapped: StepComplexPart,
        context: EmissionContext
    ): void {
        const name = asString(mapped.args[0])?.trim() || `MAPPED_ITEM_${itemId}`;
        const sourceId = this.requireRef(mapped.args[1], `#${itemId} MAPPED_ITEM mapping_source`);
        const sourceEntity = this.requireEntity(sourceId, `#${itemId} MAPPED_ITEM mapping_source`);
        const mapPart = this.findEntityPart(sourceEntity, ["REPRESENTATION_MAP"]);
        if (!mapPart || mapPart.args.length < 2) {
            throw new StepError(
                `STEP #${itemId} MAPPED_ITEM: mapping_source #${sourceId} 不是有效的 REPRESENTATION_MAP。`,
                { entityId: itemId }
            );
        }
        const mappedRepId = this.requireRef(mapPart.args[1], `#${sourceId} REPRESENTATION_MAP mapped_representation`);
        const originId = asRefId(mapPart.args[0]);
        let originMatrix: Mat4 | undefined;
        if (originId !== undefined) {
            originMatrix = this.getPlacementMatrix(originId);
        }
        const targetValue = mapped.args[2];
        let localMatrix: Mat4;
        let targetKind = "identity";
        if (targetValue === undefined || isOmitted(targetValue) || isDerived(targetValue)) {
            localMatrix = originMatrix ? invertMat4(originMatrix, `#${itemId} MAPPED_ITEM mapping_origin 求逆`) : identityMat4();
            targetKind = "identity";
        } else {
            const targetId = asRefId(targetValue);
            if (targetId === undefined) {
                throw new StepError(`STEP #${itemId} MAPPED_ITEM: mapping_target 必须为实体引用或 $，实际 ${describeValue(targetValue)}。`, { entityId: itemId });
            }
            this.requireEntity(targetId, `#${itemId} MAPPED_ITEM mapping_target`);
            if (this.doc.hasType(targetId, "AXIS2_PLACEMENT_3D")) {
                const targetMatrix = this.getPlacementMatrix(targetId);
                localMatrix = originMatrix
                    ? multiplyMat4(invertMat4(originMatrix, `#${itemId} MAPPED_ITEM mapping_origin 求逆`), targetMatrix)
                    : targetMatrix;
                targetKind = "AXIS2_PLACEMENT_3D";
            } else if (this.doc.hasType(targetId, "CARTESIAN_TRANSFORMATION_OPERATOR_3D")) {
                // 笛卡尔目标直接把其基底/原点/缩放应用到源坐标
                // （ISO/OCCT 映射项平移中的不同分支）；不减去映射原点。
                localMatrix = this.getCartesianOperatorMatrix(targetId);
                targetKind = "CARTESIAN_TRANSFORMATION_OPERATOR_3D";
            } else if (this.doc.hasType(targetId, "ITEM_DEFINED_TRANSFORMATION")) {
                // IDT 将 transform_item_1 的坐标系映射到 transform_item_2 的坐标系；在显式提供源/目标坐标系时，
                // 通常用作映射项的目标。
                localMatrix = this.getItemDefinedTransformationMatrix(targetId);
                targetKind = "ITEM_DEFINED_TRANSFORMATION";
            } else {
                throw new StepError(
                    `STEP #${itemId} MAPPED_ITEM: 不支持的 mapping_target #${targetId} 类型 ${this.doc.getTypeNames(targetId).join("+")}。`,
                    { entityId: itemId }
                );
            }
        }
        if (!this.repInfos.has(mappedRepId)) {
            const repEntity = this.requireEntity(mappedRepId, `#${sourceId} REPRESENTATION_MAP mapped_representation`);
            const info = this.detectRepInfo(repEntity) ?? this.detectGenericRepInfo(repEntity);
            if (!info) {
                throw new StepError(
                    `STEP #${itemId} MAPPED_ITEM: mapped_representation #${mappedRepId} 不是受支持的 representation。`,
                    { entityId: itemId }
                );
            }
            this.repInfos.set(mappedRepId, info);
            this.repByIdOrder.push(mappedRepId);
        }
        const world = multiplyMat4(localMatrix, context.world);
        const mappedStyle = this.styleForEntity(itemId, context.inheritedStyle);
        this.recordOccurrence({
            kind: "mapped-item",
            entityId: itemId,
            sourceRepId: mappedRepId,
            parentRepId: context.stack[context.stack.length - 1],
            name,
            worldTransform: Array.from(world),
            productName: this.repProductName.get(mappedRepId)
        });
        const childPath = `${context.path}/${name}`;
        const rec = this.occurrences[this.occurrences.length - 1];
        if (rec && rec.entityId === itemId) rec.targetKind = targetKind;
        this.renderRepresentation(mappedRepId, {
            world,
            path: childPath,
            inheritedStyle: mappedStyle,
            stack: context.stack,
            rootDedup: false
        });
    }

    // ------------------------------------------------------------------
    // 三角化几何（AP242 / AP214）
    // ------------------------------------------------------------------

    /**
     * 解析法线列表（省略/单条/逐点形式）；非法条目按容错规则回退并记录警告。
     * @param value 法线参数值。
     * @param entityId 所属实体编号。
     * @param entityType 所属实体类型名。
     */
    private parseNormals(value: StepValue | undefined, entityId: number, entityType: string): Vec3[] {
        if (value === undefined || isOmitted(value) || isDerived(value)) return [];
        const list = asArray(value);
        if (!list) {
            throw new StepError(`STEP #${entityId} ${entityType}: normals 必须为三元组列表或 $，实际 ${describeValue(value)}。`, { entityId });
        }
        const normals: Vec3[] = [];
        for (let i = 0; i < list.length; i++) {
            const triple = asArray(list[i]);
            if (!triple || triple.length !== 3) {
                throw new StepError(`STEP #${entityId} ${entityType}: 第 ${i + 1} 个法线不是三元组。`, { entityId });
            }
            const x = asFiniteNumber(triple[0], `#${entityId} ${entityType} normal[${i + 1}] x`);
            const y = asFiniteNumber(triple[1], `#${entityId} ${entityType} normal[${i + 1}] y`);
            const z = asFiniteNumber(triple[2], `#${entityId} ${entityType} normal[${i + 1}] z`);
            normals.push([x, y, z]);
        }
        return normals;
    }

    /**
     * 解析整数列表参数（允许省略或派生值）；非法列表元素抛出 StepError。
     * @param value 原始参数值。
     * @param entityId 所属实体编号。
     * @param entityType 所属实体类型名。
     * @param label 错误信息中的字段名。
     */
    private parseIntegerList(
        value: StepValue | undefined,
        entityId: number,
        entityType: string,
        label: string
    ): number[] {
        if (value === undefined || isOmitted(value) || isDerived(value)) return [];
        const list = asArray(value);
        if (!list) {
            throw new StepError(`STEP #${entityId} ${entityType}: ${label} 必须为整数列表或 $，实际 ${describeValue(value)}。`, { entityId });
        }
        const result: number[] = new Array(list.length);
        for (let i = 0; i < list.length; i++) {
            const raw = stepNumber(list[i]);
            if (raw === undefined || !Number.isInteger(raw)) {
                throw new StepError(`STEP #${entityId} ${entityType}: ${label}[${i}] 不是整数（${describeValue(list[i])}）。`, { entityId });
            }
            result[i] = raw;
        }
        return result;
    }

    /**
     * 解析三角形索引列表：每项应为包含三个整数的数组。
     * @param value 原始参数值。
     * @param entityId 所属实体编号。
     * @param entityType 所属实体类型名。
     * @param label 错误信息中的字段名。
     */
    private parseTriangleList(
        value: StepValue | undefined,
        entityId: number,
        entityType: string,
        label: string
    ): number[][] {
        if (value === undefined || isOmitted(value) || isDerived(value)) return [];
        const list = asArray(value);
        if (!list) {
            throw new StepError(`STEP #${entityId} ${entityType}: ${label} 必须为三元组索引列表或 $，实际 ${describeValue(value)}。`, { entityId });
        }
        // 增量统计非退化三角形，并在为每个三角形分配数组之前校验预算；
        // 退化三角形被跳过，与消费语义一致。
        const result: number[][] = [];
        let prospective = 0;
        for (let i = 0; i < list.length; i++) {
            const triple = asArray(list[i]);
            if (!triple || triple.length !== 3) {
                throw new StepError(`STEP #${entityId} ${entityType}: ${label}[${i}] 不是恰好 3 个索引的三元组。`, { entityId });
            }
            const a = stepNumber(triple[0]);
            const b = stepNumber(triple[1]);
            const c = stepNumber(triple[2]);
            if (a === undefined || b === undefined || c === undefined || !Number.isInteger(a) || !Number.isInteger(b) || !Number.isInteger(c)) {
                throw new StepError(`STEP #${entityId} ${entityType}: ${label}[${i}] 含非整数索引。`, { entityId });
            }
            if (a !== b && b !== c && a !== c) {
                prospective++;
                this.assertTriangleBudget(prospective, entityId);
            }
            result.push([a, b, c]);
        }
        return result;
    }

    /**
     * 解析二维数值行列表（每行是数字数组），用于结点或控制点等参数。
     * @param value 原始参数值。
     * @param entityId 所属实体编号。
     * @param entityType 所属实体类型名。
     * @param label 错误信息中的字段名。
     */
    private parseRowList(
        value: StepValue | undefined,
        entityId: number,
        entityType: string,
        label: string
    ): number[][] {
        if (value === undefined || isOmitted(value) || isDerived(value)) return [];
        const list = asArray(value);
        if (!list) {
            throw new StepError(`STEP #${entityId} ${entityType}: ${label} 必须为索引行列表或 $，实际 ${describeValue(value)}。`, { entityId });
        }
        // 第一遍校验行形状/整数并统计非退化三角形，期间不分配 number[][] 行；
        // 预算耗尽时立即失败。
        let prospectiveTriangles = 0;
        for (let i = 0; i < list.length; i++) {
            const row = asArray(list[i]);
            if (!row) {
                throw new StepError(`STEP #${entityId} ${entityType}: ${label}[${i}] 不是索引列表。`, { entityId });
            }
            const isFan = label === "triangle_fans";
            let first = 0;
            let prev2 = 0;
            let prev1 = 0;
            for (let k = 0; k < row.length; k++) {
                const n = stepNumber(row[k]);
                if (n === undefined || !Number.isInteger(n)) {
                    throw new StepError(`STEP #${entityId} ${entityType}: ${label}[${i}][${k}] 不是整数。`, { entityId });
                }
                if (k === 0) first = n;
                if (isFan) {
                    if (k >= 2 && first !== prev1 && prev1 !== n && first !== n) {
                        prospectiveTriangles++;
                        this.assertTriangleBudget(prospectiveTriangles, entityId);
                    }
                } else if (k >= 2 && prev2 !== prev1 && prev1 !== n && prev2 !== n) {
                    prospectiveTriangles++;
                    this.assertTriangleBudget(prospectiveTriangles, entityId);
                }
                prev2 = prev1;
                prev1 = n;
            }
        }
        const rows: number[][] = new Array(list.length);
        for (let i = 0; i < list.length; i++) {
            const row = asArray(list[i])!;
            const indices = new Array<number>(row.length);
            for (let k = 0; k < row.length; k++) {
                indices[k] = stepNumber(row[k]) as number;
            }
            rows[i] = indices;
        }
        return rows;
    }

    /**
     * 判断值是否为平坦的数字（或类型化数值）列表。
     * @param value 待判断的 STEP 值。
     */
    private looksLikeFlatNumberList(value: StepValue | undefined): boolean {
        if (!Array.isArray(value)) return false;
        return value.every(item => typeof item === "number" || (isStepTyped(item) && stepNumber(item) !== undefined));
    }

    /**
     * 将源法线归一化；零向量或非有限值返回 null。
     * @param normal 源法线坐标。
     */
    private normalizeSourceNormal(normal: Vec3 | undefined): Vec3 | null {
        if (!normal) return null;
        const x = normal[0], y = normal[1], z = normal[2];
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
        const len = Math.hypot(x, y, z);
        if (!(len > 1e-20) || !Number.isFinite(len)) return null;
        return [x / len, y / len, z / len];
    }

    /**
     * 把三角形条带与扇形索引展开为三角形列表，并按 ISO 10303-42 的交替绕序生成；同时预检三角形预算。
     * @param strips 三角形条带索引列表。
     * @param fans 三角形扇形索引列表。
     * @param entityId 所属实体编号。
     * @param entityType 所属实体类型名。
     */
    private expandComplexTriangles(
        strips: number[][],
        fans: number[][],
        entityId: number,
        entityType: string
    ): number[][] {
        let generatedTriangles = 0;
        let budgetedTriangles = 0;
        const countTriangle =
            /**
             * 记录一个生成三角形，并仅对三个索引互异的非退化三角形计数预算。
             * @param a 第一个顶点索引。
             * @param b 第二个顶点索引。
             * @param c 第三个顶点索引。
             */
            (a: number, b: number, c: number): void => {
            generatedTriangles++;
            if (a !== b && b !== c && a !== c) budgetedTriangles++;
        };
        for (let s = 0; s < strips.length; s++) {
            const row = strips[s];
            if (row.length < 3) {
                throw new StepError(`STEP #${entityId} ${entityType}: triangle_strips[${s}] 至少需要 3 个索引，实际 ${row.length}。`, { entityId });
            }
            for (let i = 0; i + 2 < row.length; i++) {
                if (i % 2 === 0) countTriangle(row[i], row[i + 2], row[i + 1]);
                else countTriangle(row[i], row[i + 1], row[i + 2]);
            }
        }
        for (let f = 0; f < fans.length; f++) {
            const row = fans[f];
            if (row.length < 3) {
                throw new StepError(`STEP #${entityId} ${entityType}: triangle_fans[${f}] 至少需要 3 个索引，实际 ${row.length}。`, { entityId });
            }
            for (let i = 1; i + 1 < row.length; i++) {
                countTriangle(row[0], row[i + 1], row[i]);
            }
        }
        this.assertTriangleBudget(budgetedTriangles, entityId);
        const triangles: number[][] = new Array(generatedTriangles);
        let writeIndex = 0;
        // ISO 10303-42 图 32 / CAx-IF 图 3 的顺序：
        // 条带 (A1..An)：(A1,A3,A2), (A2,A3,A4), (A3,A5,A4), (A4,A5,A6), ...
        // 扇形 (A1..An)：(A1,A3,A2), (A1,A4,A3), (A1,A5,A4), ...
        for (let s = 0; s < strips.length; s++) {
            const row = strips[s];
            for (let i = 0; i + 2 < row.length; i++) {
                const tri = i % 2 === 0
                    ? [row[i], row[i + 2], row[i + 1]]
                    : [row[i], row[i + 1], row[i + 2]];
                triangles[writeIndex++] = tri;
            }
        }
        for (let f = 0; f < fans.length; f++) {
            const row = fans[f];
            for (let i = 1; i + 1 < row.length; i++) {
                triangles[writeIndex++] = [row[0], row[i + 1], row[i]];
            }
        }
        return triangles;
    }

    /**
     * 将三角化几何的坐标、法线、索引与三角形写入 MeshBuilder，并应用样式与纹理坐标；返回新增面数。
     * @param options 三角化数据与构建上下文（坐标列表、法线、三角形、构建器、样式等）。
     */
    private addTessellatedTriangles(options: TessellationOptions): number {
        const { coordsId, pnmax, normals, pnindex, triangles, builder, style, entityId, entityType } = options;
        const textureCoordinates = options.textureCoordinates ?? style?.texture?.coordinates ?? null;
        const context = `#${entityId} ${entityType}`;
        if (!Number.isInteger(pnmax) || pnmax < 0) {
            throw new StepError(`STEP ${context}: pnmax=${pnmax} 非法。`, { entityId });
        }
        const coords = this.readCoordinates(coordsId, entityId);
        if (pnindex.length !== 0 && pnindex.length !== pnmax) {
            throw new StepError(`STEP ${context}: pnindex 长度 ${pnindex.length} 必须为 0 或 pnmax=${pnmax}。`, { entityId });
        }
        if (normals.length !== 0 && normals.length !== 1 && normals.length !== pnmax) {
            throw new StepError(`STEP ${context}: normals 数量 ${normals.length} 必须为 0、1 或 pnmax=${pnmax}。`, { entityId });
        }
        for (let i = 0; i < pnindex.length; i++) {
            if (pnindex[i] < 1 || pnindex[i] > coords.count) {
                throw new StepError(
                    `STEP ${context}: pnindex[${i}]=${pnindex[i]} 越界，坐标范围为 1..${coords.count}。`,
                    { entityId }
                );
            }
        }
        const effectiveLimit = pnindex.length > 0 ? pnmax : coords.count;
        let added = 0;
        let skippedDegenerate = 0;
        let invalidNormalCount = 0;
        let zeroAreaNormalCount = 0;
        const fallbackNormal: Vec3 = [0, 0, 1];
        for (let ti = 0; ti < triangles.length; ti++) {
            const tri = triangles[ti];
            for (let k = 0; k < 3; k++) {
                const idx = tri[k];
                if (!Number.isInteger(idx) || idx < 1 || idx > effectiveLimit) {
                    throw new StepError(
                        `STEP ${context}: triangles[${ti}][${k}]=${idx} 越界（有效 1-based 范围 1..${effectiveLimit}）。`,
                        { entityId }
                    );
                }
            }
            if (tri[0] === tri[1] || tri[1] === tri[2] || tri[0] === tri[2]) {
                skippedDegenerate++;
                continue;
            }
            const positions: Vec3[] = new Array(3);
            const cornerUvIndices: Array<number | null> = [null, null, null];
            for (let k = 0; k < 3; k++) {
                const pn = tri[k] - 1;
                const coordIndex = pnindex.length > 0 ? pnindex[pn] - 1 : pn;
                if (coordIndex < 0 || coordIndex >= coords.count) {
                    // 防御性检查：pnindex 已预校验，但仍显式检查边界。
                    throw new StepError(`STEP ${context}: triangles[${ti}] 解析到越界坐标索引 ${coordIndex + 1}。`, { entityId });
                }
                positions[k] = [
                    coords.points[coordIndex * 3],
                    coords.points[coordIndex * 3 + 1],
                    coords.points[coordIndex * 3 + 2]
                ];
                if (textureCoordinates && textureCoordinates.length > 0) {
                    let uv: Vec2 | undefined;
                    if (pnindex.length > 0 && textureCoordinates.length >= pnmax) {
                        uv = textureCoordinates[pn];
                    } else if (textureCoordinates.length >= coords.count) {
                        uv = textureCoordinates[coordIndex];
                    }
                    if (uv) cornerUvIndices[k] = builder.addUV(uv[0], uv[1]);
                }
            }
            const computed = computeTriangleNormal(positions[0], positions[1], positions[2]);
            if (!computed) zeroAreaNormalCount++;
            let triangleNormals: [Vec3, Vec3, Vec3];
            if (normals.length === 0) {
                const n = computed ?? fallbackNormal;
                triangleNormals = [n, n, n];
            } else if (normals.length === 1) {
                const n = this.normalizeSourceNormal(normals[0]);
                if (!n) invalidNormalCount++;
                const use = n ?? computed ?? fallbackNormal;
                triangleNormals = [use, use, use];
            } else {
                const n0 = this.normalizeSourceNormal(normals[tri[0] - 1]);
                const n1 = this.normalizeSourceNormal(normals[tri[1] - 1]);
                const n2 = this.normalizeSourceNormal(normals[tri[2] - 1]);
                if (!n0) invalidNormalCount++;
                if (!n1) invalidNormalCount++;
                if (!n2) invalidNormalCount++;
                triangleNormals = [
                    n0 ?? computed ?? fallbackNormal,
                    n1 ?? computed ?? fallbackNormal,
                    n2 ?? computed ?? fallbackNormal
                ];
            }
            const v0 = builder.addVertexUnique(positions[0][0], positions[0][1], positions[0][2], 1);
            const v1 = builder.addVertexUnique(positions[1][0], positions[1][1], positions[1][2], 1);
            const v2 = builder.addVertexUnique(positions[2][0], positions[2][1], positions[2][2], 1);
            const n0 = builder.addNormal(triangleNormals[0][0], triangleNormals[0][1], triangleNormals[0][2]);
            const n1 = builder.addNormal(triangleNormals[1][0], triangleNormals[1][1], triangleNormals[1][2]);
            const n2 = builder.addNormal(triangleNormals[2][0], triangleNormals[2][1], triangleNormals[2][2]);
            this.consumeTriangles(1, entityId);
            builder.addFace([v0, v1, v2], {
                normals: [n0, n1, n2],
                uvs: cornerUvIndices[0] !== null && cornerUvIndices[1] !== null && cornerUvIndices[2] !== null
                    ? [cornerUvIndices[0], cornerUvIndices[1], cornerUvIndices[2]]
                    : undefined,
                material: style?.material.name
            });
            this.markStyleApplied(style);
            added++;
        }
        if (skippedDegenerate > 0) {
            this.warn(`${context}: 跳过 ${skippedDegenerate} 个含重复节点索引的退化三角形。`);
        }
        if (invalidNormalCount > 0) {
            this.warn(`${context}: ${invalidNormalCount} 个源法线为零/非法，已回退为几何法线。`);
        }
        if (zeroAreaNormalCount > 0 && normals.length === 0) {
            this.warn(`${context}: ${zeroAreaNormalCount} 个零面积三角形无可用几何法线，已使用有限占位法线 (0,0,1)。`);
        }
        return added;
    }

    /**
     * 渲染 TRIANGULATED_FACE / COMPLEX_TRIANGULATED_FACE，兼容多种参数布局并返回新增面数。
     * @param entityId 实体编号。
     * @param entityType 实体类型名。
     * @param args 实体参数列表。
     * @param builder 目标网格构建器。
     * @param inheritedStyle 可选的继承样式。
     */
    private renderTessellatedFace(
        entityId: number,
        entityType: string,
        args: StepValue[],
        builder: MeshBuilder,
        inheritedStyle?: ResolvedStyle
    ): number {
        const before = builder.faceCount;
        const style = this.styleForEntity(entityId, inheritedStyle);
        const textureCoordinates = style?.texture?.coordinates ?? null;
        const coordsId = this.requireRef(args[1], `#${entityId} ${entityType} coordinates`);
        const pnmax = parseIntStrict(args[2], `#${entityId} ${entityType} pnmax`);
        const normals = this.parseNormals(args[3], entityId, entityType);
        let pnindexValue: StepValue | undefined;
        let trianglesValue: StepValue | undefined;
        let stripsValue: StepValue | undefined;
        let fansValue: StepValue | undefined;

        const isComplex = entityType === "COMPLEX_TRIANGULATED_FACE" || entityType === "COMPLEX_TRIANGULATED_SURFACE_SET";
        const hasLink = entityType === "COMPLEX_TRIANGULATED_FACE" || entityType === "TRIANGULATED_FACE";
        if (isComplex) {
            if (hasLink) {
                if (args.length >= 8) {
                    if (Array.isArray(args[4]) && !Array.isArray(args[5])) {
                        // 可容忍的变体：[name, coords, pnmax, normals, pnindex, geometric_link, strips, fans]
                        pnindexValue = args[4];
                        stripsValue = args[6];
                        fansValue = args[7];
                    } else {
                        pnindexValue = args[5];
                        stripsValue = args[6];
                        fansValue = args[7];
                    }
                } else if (args.length === 7) {
                    if (this.looksLikeFlatNumberList(args[4])) {
                        pnindexValue = args[4];
                        stripsValue = args[5];
                        fansValue = args[6];
                    } else {
                        pnindexValue = args[5];
                        stripsValue = args[6];
                        fansValue = [];
                    }
                } else if (args.length === 6) {
                    if (this.looksLikeFlatNumberList(args[4])) {
                        pnindexValue = args[4];
                        stripsValue = args[5];
                        fansValue = [];
                    } else {
                        pnindexValue = [];
                        stripsValue = args[4];
                        fansValue = args[5];
                    }
                } else {
                    throw new StepError(`STEP #${entityId} ${entityType}: 参数数量 ${args.length} 不足。`, { entityId });
                }
            } else {
                if (args.length >= 7) {
                    pnindexValue = args[4];
                    stripsValue = args[5];
                    fansValue = args[6];
                } else if (args.length === 6) {
                    if (this.looksLikeFlatNumberList(args[4])) {
                        pnindexValue = args[4];
                        stripsValue = args[5];
                        fansValue = [];
                    } else {
                        pnindexValue = [];
                        stripsValue = args[4];
                        fansValue = args[5];
                    }
                } else if (args.length === 5) {
                    pnindexValue = [];
                    stripsValue = args[4];
                    fansValue = [];
                } else {
                    throw new StepError(`STEP #${entityId} ${entityType}: 参数数量 ${args.length} 不足。`, { entityId });
                }
            }
            const pnindex = this.parseIntegerList(pnindexValue, entityId, entityType, "pnindex");
            const strips = this.parseRowList(stripsValue, entityId, entityType, "triangle_strips");
            const fans = this.parseRowList(fansValue, entityId, entityType, "triangle_fans");
            if (strips.length === 0 && fans.length === 0) {
                throw new StepError(`STEP #${entityId} ${entityType}: triangle_strips 与 triangle_fans 均为空。`, { entityId });
            }
            const triangles = this.expandComplexTriangles(strips, fans, entityId, entityType);
            this.addTessellatedTriangles({
                coordsId,
                pnmax,
                normals,
                pnindex,
                triangles,
                builder,
                style,
                textureCoordinates,
                entityId,
                entityType
            });
            return builder.faceCount - before;
        }

        // 简单三角化面 / 面集（兼容 geometric_link 与旧版省略的布局差异）。
        if (entityType === "TRIANGULATED_FACE") {
            if (args.length >= 7) {
                if (Array.isArray(args[4]) && !Array.isArray(args[5])) {
                    // 可容忍的变体：pnindex 位于 geometric_link 之前。
                    pnindexValue = args[4];
                    trianglesValue = args[6];
                } else if (Array.isArray(args[4]) && Array.isArray(args[5])) {
                    // geometric_link 在中间被省略，存在 pnindex + triangles。
                    pnindexValue = args[4];
                    trianglesValue = args[5];
                } else {
                    pnindexValue = args[5];
                    trianglesValue = args[6];
                }
                if (args.length > 7) {
                    this.warn(`#${entityId} TRIANGULATED_FACE: 忽略末尾 ${args.length - 7} 个额外参数。`);
                }
            } else if (args.length === 6) {
                if (Array.isArray(args[4])) {
                    pnindexValue = args[4];
                    trianglesValue = args[5];
                } else {
                    throw new StepError(`STEP #${entityId} TRIANGULATED_FACE: 参数不足或 triangles 缺失。`, { entityId });
                }
            } else if (args.length === 5) {
                pnindexValue = [];
                trianglesValue = args[4];
            } else {
                throw new StepError(`STEP #${entityId} TRIANGULATED_FACE: 参数数量 ${args.length} 不足。`, { entityId });
            }
        } else if (entityType === "TRIANGULATED_SURFACE_SET" || entityType === "TESSELLATED_SURFACE_SET") {
            if (args.length >= 7) {
                if (Array.isArray(args[5]) && this.looksLikeFlatNumberList(args[4])) {
                    pnindexValue = args[4];
                    trianglesValue = args[5];
                } else if (Array.isArray(args[4])) {
                    pnindexValue = [];
                    trianglesValue = args[4];
                } else {
                    throw new StepError(`STEP #${entityId} ${entityType}: 无法识别 triangles 参数布局。`, { entityId });
                }
            } else if (args.length === 6) {
                if (Array.isArray(args[4]) && this.looksLikeFlatNumberList(args[4])) {
                    pnindexValue = args[4];
                    trianglesValue = args[5];
                } else if (Array.isArray(args[4])) {
                    pnindexValue = [];
                    trianglesValue = args[4];
                } else {
                    throw new StepError(`STEP #${entityId} ${entityType}: 无法识别 triangles 参数布局。`, { entityId });
                }
            } else if (args.length === 5) {
                pnindexValue = [];
                trianglesValue = args[4];
            } else {
                throw new StepError(`STEP #${entityId} ${entityType}: 参数数量 ${args.length} 不足。`, { entityId });
            }
            // 若非抽象的 TESSELLATED_SURFACE_SET 携带 strips/fans 而非普通三角形，则识别它。
            if (Array.isArray(trianglesValue) && trianglesValue.length > 0 && Array.isArray(trianglesValue[0])) {
                const firstRow = trianglesValue[0] as StepValue[];
                if (firstRow.length > 0 && Array.isArray(firstRow[0])) {
                    // 按复杂布局重新解析：pnindex、strips、fans。
                    const altPn = Array.isArray(args[4]) && this.looksLikeFlatNumberList(args[4]) ? args[4] : [];
                    const altStrips = trianglesValue;
                    const altFans = (args.length >= 7 && args[6] !== trianglesValue) ? args[6] : [];
                    const pnindex = this.parseIntegerList(altPn, entityId, entityType, "pnindex");
                    const strips = this.parseRowList(altStrips, entityId, entityType, "triangle_strips");
                    const fans = this.parseRowList(altFans, entityId, entityType, "triangle_fans");
                    const expanded = this.expandComplexTriangles(strips, fans, entityId, entityType);
                    this.addTessellatedTriangles({
                        coordsId, pnmax, normals, pnindex, triangles: expanded, builder, style, textureCoordinates, entityId, entityType
                    });
                    return builder.faceCount - before;
                }
            }
        } else {
            throw new StepError(`STEP #${entityId}: 不支持的 tessellated face/surface-set 类型 ${entityType}。`, { entityId });
        }
        const pnindex = this.parseIntegerList(pnindexValue, entityId, entityType, "pnindex");
        const triangles = this.parseTriangleList(trianglesValue, entityId, entityType, "triangles");
        this.addTessellatedTriangles({
            coordsId, pnmax, normals, pnindex, triangles, builder, style, textureCoordinates, entityId, entityType
        });
        return builder.faceCount - before;
    }

    /**
     * 渲染 TESSELLATED_SHELL 的全部三角化面，返回新增面数。
     * @param shellId 壳体实体编号。
     * @param shellType 壳体类型名。
     * @param args 实体参数列表。
     * @param builder 目标网格构建器。
     * @param inheritedStyle 可选的继承样式。
     */
    private renderTessellatedShellContents(
        shellId: number,
        shellType: string,
        args: StepValue[],
        builder: MeshBuilder,
        inheritedStyle?: ResolvedStyle
    ): number {
        const before = builder.faceCount;
        const style = this.styleForEntity(shellId, inheritedStyle);
        const itemsValue = args[1];
        let items: StepValue[];
        if (Array.isArray(itemsValue)) items = itemsValue;
        else if (isStepRef(itemsValue)) items = [itemsValue];
        else items = [];
        if (items.length === 0) {
            this.addLimitation({
                entityId: shellId,
                type: "EMPTY_TESSELLATED_CONTAINER",
                itemType: shellType,
                reason: `${shellType} #${shellId} 的 items 为空，不产生网格（文件其余内容仍继续解析）。`
            }, false);
            return 0;
        }
        for (const value of items) {
            const itemId = asRefId(value);
            if (itemId === undefined) {
                throw new StepError(`STEP #${shellId} ${shellType}: items 中含非引用项（${describeValue(value)}）。`, { entityId: shellId });
            }
            const entity = this.requireEntity(itemId, `#${shellId} ${shellType} items`);
            const types = this.doc.getTypeNames(itemId);
            if (this.doc.hasType(itemId, "TRIANGULATED_FACE")) {
                const faceArgs = this.requirePartArgs(itemId, "TRIANGULATED_FACE", `#${shellId} items`);
                this.renderTessellatedFace(itemId, "TRIANGULATED_FACE", faceArgs, builder, style);
            } else if (this.doc.hasType(itemId, "COMPLEX_TRIANGULATED_FACE")) {
                const faceArgs = this.requirePartArgs(itemId, "COMPLEX_TRIANGULATED_FACE", `#${shellId} items`);
                this.renderTessellatedFace(itemId, "COMPLEX_TRIANGULATED_FACE", faceArgs, builder, style);
            } else if (this.doc.hasType(itemId, "TESSELLATED_SHELL")) {
                const shellArgs = this.requirePartArgs(itemId, "TESSELLATED_SHELL", `#${shellId} items`);
                this.renderTessellatedShellContents(itemId, "TESSELLATED_SHELL", shellArgs, builder, style);
            } else if (this.doc.hasType(itemId, "TESSELLATED_SOLID")) {
                const solidArgs = this.requirePartArgs(itemId, "TESSELLATED_SOLID", `#${shellId} items`);
                this.renderTessellatedSolidContents(itemId, solidArgs, builder, style);
            } else if (this.doc.hasType(itemId, "TRIANGULATED_SURFACE_SET") || this.doc.hasType(itemId, "COMPLEX_TRIANGULATED_SURFACE_SET")) {
                const surfaceType = this.doc.hasType(itemId, "TRIANGULATED_SURFACE_SET")
                    ? "TRIANGULATED_SURFACE_SET"
                    : "COMPLEX_TRIANGULATED_SURFACE_SET";
                const surfaceArgs = this.requirePartArgs(itemId, surfaceType, `#${shellId} items`);
                this.renderTessellatedFace(itemId, surfaceType, surfaceArgs, builder, style);
            } else if (
                this.doc.hasType(itemId, "TESSELLATED_EDGE") ||
                this.doc.hasType(itemId, "TESSELLATED_CONNECTING_EDGE") ||
                this.doc.hasType(itemId, "TESSELLATED_VERTEX")
            ) {
                // 结构化的三角化边/顶点不是面三角形；显式记录。
                this.addLimitation({
                    entityId: itemId,
                    type: "UNSUPPORTED_ITEM",
                    itemType: types.join("+"),
                    reason: `#${shellId} 中的结构化 tessellated 边/顶点 #${itemId} 未转换为三角形网格，已跳过。`
                }, false);
            } else {
                this.addLimitation({
                    entityId: itemId,
                    type: "UNSUPPORTED_ITEM",
                    itemType: types.join("+") || "UNKNOWN",
                    reason: `#${shellId} ${shellType} 中的 item #${itemId}（${types.join("+") || "UNKNOWN"}）不受支持，已跳过。`
                }, false);
            }
        }
        return builder.faceCount - before;
    }

    /**
     * 渲染 TESSELLATED_SOLID 的外壳与可选空洞内容，兼容 items 与旧版 outer+voids 布局，返回新增面数。
     * @param solidId 实体编号。
     * @param args 实体参数列表。
     * @param builder 目标网格构建器。
     * @param inheritedStyle 可选的继承样式。
     */
    private renderTessellatedSolidContents(
        solidId: number,
        args: StepValue[],
        builder: MeshBuilder,
        inheritedStyle?: ResolvedStyle
    ): number {
        const before = builder.faceCount;
        const style = this.styleForEntity(solidId, inheritedStyle);
        const itemsValue = args[1];
        const itemRefs: number[] = [];
        if (Array.isArray(itemsValue)) {
            for (const value of itemsValue) {
                const id = asRefId(value);
                if (id === undefined) {
                    throw new StepError(`STEP #${solidId} TESSELLATED_SOLID: items 中含非引用项。`, { entityId: solidId });
                }
                itemRefs.push(id);
            }
            // ISO 10303-42:2021 布局：items（SET of tessellated_structured_item）。
        } else if (isStepRef(itemsValue)) {
            // 旧版布局：外部 tessellated_shell 引用，后跟 voids 列表（或 $）。
            itemRefs.push(itemsValue.id);
            const voids = asArray(args[2]);
            if (voids) {
                for (const value of voids) {
                    const id = asRefId(value);
                    if (id === undefined) {
                        throw new StepError(`STEP #${solidId} TESSELLATED_SOLID: voids 中含非引用项。`, { entityId: solidId });
                    }
                    itemRefs.push(id);
                }
            }
        } else if (itemsValue === undefined || isOmitted(itemsValue)) {
            // 空聚合或省略的 items：显式警告，不崩溃。
        } else {
            throw new StepError(`STEP #${solidId} TESSELLATED_SOLID: 无法识别的 items/outer 参数 ${describeValue(itemsValue)}。`, { entityId: solidId });
        }
        if (itemRefs.length === 0) {
            this.addLimitation({
                entityId: solidId,
                type: "EMPTY_TESSELLATED_CONTAINER",
                itemType: "TESSELLATED_SOLID",
                reason: `TESSELLATED_SOLID #${solidId} 没有面或壳，不产生网格（文件其余内容仍继续解析）。`
            });
            return 0;
        }
        for (const itemId of itemRefs) {
            const entity = this.requireEntity(itemId, `#${solidId} TESSELLATED_SOLID items`);
            const types = this.doc.getTypeNames(itemId);
            if (this.doc.hasType(itemId, "TRIANGULATED_FACE")) {
                const faceArgs = this.requirePartArgs(itemId, "TRIANGULATED_FACE", `#${solidId} items`);
                this.renderTessellatedFace(itemId, "TRIANGULATED_FACE", faceArgs, builder, style);
            } else if (this.doc.hasType(itemId, "COMPLEX_TRIANGULATED_FACE")) {
                const faceArgs = this.requirePartArgs(itemId, "COMPLEX_TRIANGULATED_FACE", `#${solidId} items`);
                this.renderTessellatedFace(itemId, "COMPLEX_TRIANGULATED_FACE", faceArgs, builder, style);
            } else if (this.doc.hasType(itemId, "TESSELLATED_SHELL")) {
                const shellArgs = this.requirePartArgs(itemId, "TESSELLATED_SHELL", `#${solidId} items`);
                this.renderTessellatedShellContents(itemId, "TESSELLATED_SHELL", shellArgs, builder, style);
            } else if (this.doc.hasType(itemId, "TESSELLATED_SOLID")) {
                const nested = this.requirePartArgs(itemId, "TESSELLATED_SOLID", `#${solidId} items`);
                this.renderTessellatedSolidContents(itemId, nested, builder, style);
            } else if (this.doc.hasType(itemId, "CLOSED_SHELL") || this.doc.hasType(itemId, "OPEN_SHELL") || this.doc.hasType(itemId, "ORIENTED_CLOSED_SHELL")) {
                // 某些导出器使用精确 B-rep 壳体作为三角化实体的外壳/空洞。
                const wire: WireAccumulator = { builder: new MeshBuilder(), lineCount: 0, pointCount: 0 };
                this.renderBrepItem(itemId, builder, wire, style, false);
            } else {
                this.addLimitation({
                    entityId: itemId,
                    type: "UNSUPPORTED_ITEM",
                    itemType: types.join("+") || "UNKNOWN",
                    reason: `TESSELLATED_SOLID #${solidId} 中的 item #${itemId}（${types.join("+") || "UNKNOWN"}）不受支持，已跳过。`
                }, false);
            }
        }
        return builder.faceCount - before;
    }

    /**
     * 读取 REPOSITIONED_TESSELLATED_ITEM 的位置矩阵；实体不存在时返回 undefined。
     * @param entityId 实体编号。
     */
    private hasRepositionedTessellatedLocation(entityId: number): Mat4 | undefined {
        const args = this.doc.getPartArgs(entityId, "REPOSITIONED_TESSELLATED_ITEM");
        if (!args) return undefined;
        const locationId = asRefId(args[0]);
        if (locationId === undefined) {
            throw new StepError(`STEP #${entityId} REPOSITIONED_TESSELLATED_ITEM: location 不是 placement 引用。`, { entityId });
        }
        return this.getPlacementMatrix(locationId);
    }

    // ------------------------------------------------------------------
    // 多边形 / 平面 B-rep 几何
    // ------------------------------------------------------------------

    /**
     * 读取 VERTEX_POINT 实体的三维顶点坐标。
     * @param vertexId VERTEX_POINT 实体编号。
     * @param context 错误信息中的操作上下文。
     */
    private readVertexPoint(vertexId: number, context: string): Vec3 {
        const args = this.requirePartArgs(vertexId, "VERTEX_POINT", context);
        const pointId = this.requireRef(args[1], `#${vertexId} VERTEX_POINT vertex_geometry`);
        return this.readCartesianPoint(pointId, `#${vertexId} VERTEX_POINT vertex_geometry`);
    }

    /**
     * 读取 POLYLINE 边曲线的顶点序列，并按端点位置与 same_sense 标志对齐起止点。
     * @param curveId POLYLINE 实体编号。
     * @param start 边的起点。
     * @param end 边的终点。
     * @param sameSenseValue 边曲线的 same_sense 参数值。
     * @param context 错误信息中的操作上下文。
     */
    private readPolylineEdgePoints(
        curveId: number,
        start: Vec3,
        end: Vec3,
        sameSenseValue: StepValue | undefined,
        context: string
    ): Vec3[] {
        const curveArgs = this.requirePartArgs(curveId, "POLYLINE", context);
        const pointList = asArray(curveArgs[1]);
        if (!pointList) {
            throw new StepError(`STEP #${curveId} POLYLINE: points_list 必须为 CARTESIAN_POINT 引用列表。`, { entityId: curveId });
        }
        let points: Vec3[] = [];
        for (let i = 0; i < pointList.length; i++) {
            const pointId = this.requireRef(pointList[i], `#${curveId} POLYLINE points_list[${i}]`);
            points.push(this.readCartesianPoint(pointId, `#${curveId} POLYLINE points_list[${i}]`));
        }
        if (points.length < 2) return [start, end];

        const distance =
            /**
             * 计算两个三维点之间的欧氏距离。
             * @param a 第一个三维点。
             * @param b 第二个三维点。
             */
            (a: Vec3, b: Vec3): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
        const scale = Math.max(
            1,
            Math.abs(start[0]), Math.abs(start[1]), Math.abs(start[2]),
            Math.abs(end[0]), Math.abs(end[1]), Math.abs(end[2])
        );
        const tolerance = 1e-7 * scale;
        const first = points[0];
        const last = points[points.length - 1];
        const matchesForward = distance(first, start) <= tolerance && distance(last, end) <= tolerance;
        const matchesReverse = distance(first, end) <= tolerance && distance(last, start) <= tolerance;

        if (!matchesForward) {
            if (matchesReverse) {
                points.reverse();
            } else if (distance(first, last) <= tolerance) {
                // 闭合多段线：旋转点列，使与 edge_start 匹配的点排在首位。
                let startIndex = points.findIndex(p => distance(p, start) <= tolerance);
                if (startIndex < 0) startIndex = 0;
                const rotated = points.slice(startIndex);
                for (let i = 1; i <= startIndex; i++) rotated.push(points[i]);
                points = rotated;
                if (sameSenseValue !== undefined && stepBoolean(sameSenseValue) === false) points.reverse();
            } else if (sameSenseValue !== undefined && stepBoolean(sameSenseValue) === false) {
                points.reverse();
            }
        }

        // 当多段线遗漏精确边顶点或数值略有差异时，对齐到精确边顶点。
        if (distance(points[0], start) > tolerance) points.unshift([start[0], start[1], start[2]]);
        const tail = points[points.length - 1];
        if (distance(tail, end) > tolerance) points.push([end[0], end[1], end[2]]);
        return points;
    }

    // ------------------------------------------------------------------
    // NURBS / 解析曲线与曲面读取器
    // ------------------------------------------------------------------

    /**
     * 读取 VECTOR 实体的方向分量，归一化后按向量模长缩放并返回指定维数。
     * @param id VECTOR 实体编号。
     * @param context 错误信息中的操作上下文。
     * @param dim 需要的分量数量（2 或 3）。
     */
    private readVectorComponents(id: number, context: string, dim: 2 | 3): number[] {
        const args = this.requirePartArgs(id, "VECTOR", context);
        const dirId = this.requireRef(args[1], `#${id} VECTOR direction`);
        const dirArgs = this.requirePartArgs(dirId, "DIRECTION", `#${id} VECTOR direction`);
        const ratios = asArray(dirArgs[1]);
        if (!ratios || ratios.length < dim) {
            throw new StepError(`STEP #${dirId} DIRECTION: 至少需要 ${dim} 个分量，实际 ${ratios ? ratios.length : "非列表"}。`, { entityId: dirId });
        }
        const comps: number[] = [];
        for (let i = 0; i < dim; i++) {
            comps.push(asFiniteNumber(ratios[i], `#${dirId} DIRECTION ratio[${i}]`));
        }
        const len = Math.hypot(...comps);
        if (!(len > 1e-15) || !Number.isFinite(len)) {
            throw new StepError(`STEP #${id} VECTOR: 方向向量为零或非有限。`, { entityId: id });
        }
        let magnitude = 1;
        if (args[2] !== undefined && !isOmitted(args[2]) && !isDerived(args[2])) {
            magnitude = asFiniteNumber(args[2], `#${id} VECTOR orientation`);
        }
        return comps.map(v => (v / len) * magnitude);
    }

    /**
     * 读取 DIRECTION 实体的前 dim 个分量。
     * @param id DIRECTION 实体编号。
     * @param context 错误信息中的操作上下文。
     * @param dim 需要的分量数量（2 或 3）。
     */
    private readDirectionComponents(id: number, context: string, dim: 2 | 3): number[] {
        const args = this.requirePartArgs(id, "DIRECTION", context);
        const ratios = asArray(args[1]);
        if (!ratios || ratios.length < dim) {
            throw new StepError(`STEP #${id} DIRECTION: 至少需要 ${dim} 个分量。`, { entityId: id });
        }
        const comps: number[] = [];
        for (let i = 0; i < dim; i++) comps.push(asFiniteNumber(ratios[i], `#${id} DIRECTION ratio[${i}]`));
        return comps;
    }

    /**
     * 读取二维 CARTESIAN_POINT 实体的坐标。
     * @param id CARTESIAN_POINT 实体编号。
     * @param context 错误信息中的操作上下文。
     */
    private readCartesianPoint2D(id: number, context: string): Vec2 {
        const args = this.requirePartArgs(id, "CARTESIAN_POINT", context);
        const coords = asArray(args[1]);
        if (!coords || coords.length < 2) {
            throw new StepError(`STEP #${id} CARTESIAN_POINT: 2D 坐标至少需要 2 个分量。`, { entityId: id });
        }
        const x = asFiniteNumber(coords[0], `#${id} CARTESIAN_POINT x`);
        const y = asFiniteNumber(coords[1], `#${id} CARTESIAN_POINT y`);
        return [x, y];
    }

    /**
     * 从放置矩阵构造 PlacementBasis（原点与三条局部轴）。
     * @param id 放置实体编号。
     * @param context 错误信息中的操作上下文。
     */
    private readPlacementBasis(id: number, context: string): PlacementBasis {
        const m = this.getPlacementMatrix(id);
        return {
            origin: [m[12], m[13], m[14]],
            xAxis: [m[0], m[1], m[2]],
            yAxis: [m[4], m[5], m[6]],
            zAxis: [m[8], m[9], m[10]]
        };
    }

    /**
     * 解析权重列表：省略或派生返回 null，长度或数值非法时抛出 StepError。
     * @param value 权重参数值。
     * @param count 期望的权重数量。
     * @param entityId 所属实体编号。
     * @param context 错误信息中的字段名与上下文。
     */
    private readWeightList(value: StepValue | undefined, count: number, entityId: number, context: string): number[] | null {
        if (value === undefined || isOmitted(value) || isDerived(value)) return null;
        let list = asArray(value);
        if (!list) throw new StepError(`STEP #${entityId} ${context}: weights 必须为数值列表。`, { entityId });
        // 容忍单层嵌套行。
        if (list.length === 1 && Array.isArray(list[0])) list = list[0];
        if (list.length !== count) {
            throw new StepError(`STEP #${entityId} ${context}: weights 数量 ${list.length} 与控制点数量 ${count} 不一致。`, { entityId });
        }
        const weights: number[] = new Array(count);
        for (let i = 0; i < count; i++) {
            const w = asFiniteNumber(list[i], `#${entityId} ${context} weight[${i}]`);
            if (!(w > 0)) throw new StepError(`STEP #${entityId} ${context}: weight[${i}]=${w} 必须为正数。`, { entityId });
            weights[i] = w;
        }
        return weights;
    }

    /**
     * 识别并读取 B 样条、Bezier、准均匀与均匀曲线实体为 SplineCurveData。
     * @param curveId 曲线实体编号。
     * @param dim 曲线维度（2 或 3）。
     * @param context 错误信息中的操作上下文。
     */
    private readSplineCurveEntity(
        curveId: number,
        dim: 2 | 3,
        context: string
    ): SplineCurveData<any> | null {
        const entity = this.requireEntity(curveId, context);
        const splineTypes = new Set([
            "B_SPLINE_CURVE", "B_SPLINE_CURVE_WITH_KNOTS", "BEZIER_CURVE",
            "QUASI_UNIFORM_CURVE", "UNIFORM_CURVE", "RATIONAL_B_SPLINE_CURVE"
        ]);
        const typeNames = this.doc.getTypeNames(curveId);
        if (!typeNames.some(t => splineTypes.has(t))) return null;
        const parts = valueParts(entity);
        let degree: number | undefined;
        let cpList: StepValue[] | undefined;
        let closed = false;
        let multsValue: StepValue | undefined;
        let knotsValue: StepValue | undefined;
        let weightsValue: StepValue | undefined;
        const tryBase =
            /**
             * 按命名或非命名参数布局解析样条曲线参数（次数、控制点、权重与结点）。
             * @param args 曲线实体的参数列表。
             * @param named 是否采用带名称前缀的参数布局。
             */
            (args: StepValue[], named: boolean): void => {
            const d = named ? 1 : 0;
            if (args.length < d + 5) return;
            const deg = parseIntStrict(args[d], `#${curveId} 样条次数`);
            const cps = asArray(args[d + 1]);
            if (!cps) return;
            degree = deg;
            cpList = cps;
            closed = stepBoolean(args[d + 3]) === true;
            if (args.length >= d + 8) {
                multsValue = args[d + 5];
                knotsValue = args[d + 6];
            }
        };
        for (const part of parts) {
            if (!splineTypes.has(part.type)) continue;
            if (part.type === "RATIONAL_B_SPLINE_CURVE") {
                if (part.args.length >= 1 && Array.isArray(part.args[0])) {
                    // 可能是完整的曲线序列化，也可能只是权重列表。
                    if (typeof part.args[0] === "string") {
                        tryBase(part.args, true);
                        if (part.args.length >= 10) weightsValue = part.args[9];
                    } else if (typeof part.args[0] === "number" && part.args.length >= 5 && Array.isArray(part.args[1])) {
                        tryBase(part.args, false);
                        if (part.args.length >= 9) weightsValue = part.args[8];
                    } else {
                        weightsValue = part.args[0];
                    }
                } else if (typeof part.args[0] === "string") {
                    tryBase(part.args, true);
                    if (part.args.length >= 10) weightsValue = part.args[9];
                } else if (part.args.length === 0) {
                    // 复杂实例中的标记分量。
                }
                continue;
            }
            const named = typeof part.args[0] === "string";
            if (part.type === "B_SPLINE_CURVE_WITH_KNOTS") {
                if (named && part.args.length >= 9) {
                    tryBase(part.args, true);
                } else if (!named && typeof part.args[0] === "number" && Array.isArray(part.args[1]) && part.args.length >= 8) {
                    tryBase(part.args, false);
                } else if (part.args.length >= 3 && Array.isArray(part.args[0])) {
                    // 复杂实例中的仅含结点分量。
                    multsValue = part.args[0];
                    knotsValue = part.args[1];
                }
                continue;
            }
            if (part.type === "B_SPLINE_CURVE") {
                if (named) tryBase(part.args, true);
                else if (typeof part.args[0] === "number") tryBase(part.args, false);
            } else if (part.type === "BEZIER_CURVE" || part.type === "QUASI_UNIFORM_CURVE" || part.type === "UNIFORM_CURVE") {
                if (named) tryBase(part.args, true);
                else if (typeof part.args[0] === "number") tryBase(part.args, false);
            }
        }
        if (degree === undefined || !cpList) return null;
        const cpCount = cpList.length;
        if (!Number.isInteger(degree) || degree < 1 || cpCount < degree + 1) {
            throw new StepError(`STEP #${curveId}: 控制点数 ${cpCount} 与次数 ${degree} 不匹配。`, { entityId: curveId });
        }
        const controlPoints: any[] = [];
        for (let i = 0; i < cpCount; i++) {
            const pointId = this.requireRef(cpList[i], `#${curveId} control_points_list[${i}]`);
            controlPoints.push(dim === 2
                ? this.readCartesianPoint2D(pointId, `#${curveId} 控制点[${i}]`)
                : this.readCartesianPoint(pointId, `#${curveId} 控制点[${i}]`));
        }
        const weights = this.readWeightList(weightsValue, cpCount, curveId, "RATIONAL_B_SPLINE_CURVE");
        let knots: number[] | null = null;
        if (multsValue !== undefined && knotsValue !== undefined) {
            const multsRaw = asArray(multsValue);
            const knotsRaw = asArray(knotsValue);
            if (!multsRaw || !knotsRaw) {
                throw new StepError(`STEP #${curveId}: knot_multiplicities/knots 必须为列表。`, { entityId: curveId });
            }
            const multiplicities = multsRaw.map((v, i) => parseIntStrict(v, `#${curveId} multiplicity[${i}]`));
            const knotValues = knotsRaw.map((v, i) => asFiniteNumber(v, `#${curveId} knot[${i}]`));
            let expanded: number[];
            try {
                expanded = expandKnots(multiplicities, knotValues);
            } catch (error) {
                throw new StepError(`STEP #${curveId}: ${error instanceof Error ? error.message : String(error)}`, { entityId: curveId });
            }
            knots = normalizeKnotVector(expanded, cpCount, degree, closed);
            if (!knots) {
                throw new StepError(
                    `STEP #${curveId}: 展开后的结点数 ${expanded.length} 与控制点数 ${cpCount}、次数 ${degree} 不匹配（期望 ${cpCount + degree + 1}）。`,
                    { entityId: curveId }
                );
            }
        }
        if (!knots) {
            if (typeNames.includes("BEZIER_CURVE") && cpCount === degree + 1) {
                knots = buildBezierKnots(degree);
            } else if (typeNames.includes("UNIFORM_CURVE")) {
                knots = buildUniformKnots(cpCount, degree);
            } else {
                knots = buildQuasiUniformKnots(cpCount, degree);
            }
        }
        return { degree, controlPoints, weights, knots, closed };
    }

    /**
     * 识别并读取（有理）B 样条、Bezier、准均匀与均匀曲面实体为 NurbsSurfaceData。
     * @param surfaceId 曲面实体编号。
     * @param context 错误信息中的操作上下文。
     */
    private readSplineSurfaceEntity(surfaceId: number, context: string): NurbsSurfaceData | null {
        const entity = this.requireEntity(surfaceId, context);
        const surfaceTypes = new Set([
            "B_SPLINE_SURFACE", "B_SPLINE_SURFACE_WITH_KNOTS", "BEZIER_SURFACE",
            "QUASI_UNIFORM_SURFACE", "UNIFORM_SURFACE", "RATIONAL_B_SPLINE_SURFACE"
        ]);
        const typeNames = this.doc.getTypeNames(surfaceId);
        if (!typeNames.some(t => surfaceTypes.has(t))) return null;
        const parts = valueParts(entity);
        let degreeU: number | undefined;
        let degreeV: number | undefined;
        let cpList: StepValue[] | undefined;
        let uClosed = false;
        let vClosed = false;
        let uMultsValue: StepValue | undefined;
        let vMultsValue: StepValue | undefined;
        let uKnotsValue: StepValue | undefined;
        let vKnotsValue: StepValue | undefined;
        let weightsValue: StepValue | undefined;
        const tryBase =
            /**
             * 按命名或非命名参数布局解析样条曲面参数（次数、控制点网格、权重与结点）。
             * @param args 曲面实体的参数列表。
             * @param named 是否采用带名称前缀的参数布局。
             */
            (args: StepValue[], named: boolean): void => {
            const d = named ? 1 : 0;
            if (args.length < d + 7) return;
            if (typeof args[d] !== "number" || typeof args[d + 1] !== "number") return;
            const list = asArray(args[d + 2]);
            if (!list) return;
            degreeU = parseIntStrict(args[d], `#${surfaceId} u_degree`);
            degreeV = parseIntStrict(args[d + 1], `#${surfaceId} v_degree`);
            cpList = list;
            uClosed = stepBoolean(args[d + 4]) === true;
            vClosed = stepBoolean(args[d + 5]) === true;
            if (args.length >= d + 11) {
                uMultsValue = args[d + 7];
                vMultsValue = args[d + 8];
                uKnotsValue = args[d + 9];
                vKnotsValue = args[d + 10];
            }
        };
        for (const part of parts) {
            if (!surfaceTypes.has(part.type)) continue;
            if (part.type === "RATIONAL_B_SPLINE_SURFACE") {
                if (typeof part.args[0] === "string") {
                    tryBase(part.args, true);
                    if (part.args.length >= 14 && Array.isArray(part.args[13])) weightsValue = part.args[13];
                } else if (typeof part.args[0] === "number" && part.args.length >= 7) {
                    tryBase(part.args, false);
                } else if (part.args.length >= 1) {
                    weightsValue = part.args[0];
                }
                continue;
            }
            const named = typeof part.args[0] === "string";
            if (part.type === "B_SPLINE_SURFACE_WITH_KNOTS") {
                if (named && part.args.length >= 12) {
                    tryBase(part.args, true);
                } else if (!named && typeof part.args[0] === "number" && part.args.length >= 11) {
                    tryBase(part.args, false);
                } else if (part.args.length >= 4 && Array.isArray(part.args[0]) && Array.isArray(part.args[1])) {
                    // 复杂实例中的仅含结点分量。
                    uMultsValue = part.args[0];
                    vMultsValue = part.args[1];
                    uKnotsValue = part.args[2];
                    vKnotsValue = part.args[3];
                }
                continue;
            }
            if (named) tryBase(part.args, true);
            else if (typeof part.args[0] === "number") tryBase(part.args, false);
        }
        if (degreeU === undefined || degreeV === undefined || !cpList) return null;
        const cpU = cpList.length;
        if (cpU < 2) throw new StepError(`STEP #${surfaceId}: u 方向控制点数 ${cpU} 不足。`, { entityId: surfaceId });
        const firstRow = asArray(cpList[0]);
        if (!firstRow) throw new StepError(`STEP #${surfaceId}: 控制点行不是列表。`, { entityId: surfaceId });
        const cpV = firstRow.length;
        if (cpV < 2) throw new StepError(`STEP #${surfaceId}: v 方向控制点数 ${cpV} 不足。`, { entityId: surfaceId });
        if (degreeU < 0 || degreeU > cpU - 1 || degreeV < 0 || degreeV > cpV - 1) {
            throw new StepError(`STEP #${surfaceId}: 次数 (${degreeU},${degreeV}) 与控制点网格 ${cpU}x${cpV} 不匹配。`, { entityId: surfaceId });
        }
        const controlPoints: Vec3[][] = new Array(cpU);
        for (let iu = 0; iu < cpU; iu++) {
            const row = asArray(cpList[iu]);
            if (!row || row.length !== cpV) {
                throw new StepError(`STEP #${surfaceId}: 控制点网格第 ${iu} 行列数不一致。`, { entityId: surfaceId });
            }
            const outRow: Vec3[] = new Array(cpV);
            for (let iv = 0; iv < cpV; iv++) {
                const pointId = this.requireRef(row[iv], `#${surfaceId} control_points[${iu}][${iv}]`);
                outRow[iv] = this.readCartesianPoint(pointId, `#${surfaceId} 控制点[${iu}][${iv}]`);
            }
            controlPoints[iu] = outRow;
        }
        let weights: number[][] | null = null;
        if (weightsValue !== undefined && !isOmitted(weightsValue) && !isDerived(weightsValue)) {
            let rows = asArray(weightsValue);
            if (!rows) throw new StepError(`STEP #${surfaceId} RATIONAL_B_SPLINE_SURFACE: weights 必须为二维列表。`, { entityId: surfaceId });
            // 常见嵌套形式：((weight_row), ...) 外层再包一层列表。
            if (rows.length === 1 && Array.isArray(rows[0])) {
                const inner = asArray(rows[0]);
                if (inner && inner.length === cpU && Array.isArray(inner[0])) rows = inner;
            }
            if (rows.length !== cpU) {
                throw new StepError(`STEP #${surfaceId} RATIONAL_B_SPLINE_SURFACE: weights 网格行数 ${rows.length} 与 ${cpU} 不一致。`, { entityId: surfaceId });
            }
            const parsed: number[][] = new Array(cpU);
            for (let iu = 0; iu < cpU; iu++) {
                const row = asArray(rows[iu]);
                if (!row || row.length !== cpV) {
                    throw new StepError(`STEP #${surfaceId} RATIONAL_B_SPLINE_SURFACE: 第 ${iu} 行权重数量与 ${cpV} 不一致。`, { entityId: surfaceId });
                }
                const outRow: number[] = new Array(cpV);
                for (let iv = 0; iv < cpV; iv++) {
                    const w = asFiniteNumber(row[iv], `#${surfaceId} weight[${iu}][${iv}]`);
                    if (!(w > 0)) throw new StepError(`STEP #${surfaceId} weight[${iu}][${iv}]=${w} 必须为正数。`, { entityId: surfaceId });
                    outRow[iv] = w;
                }
                parsed[iu] = outRow;
            }
            weights = parsed;
        }
        const buildDirectionKnots =
            /**
             * 由结点重数与结点值（或统一结点/缺省形式）构造完整结点向量并校验长度。
             * @param multsVal 结点重数列表参数。
             * @param knotsVal 结点值列表参数。
             * @param cpCount 控制点数量。
             * @param degree 曲线或曲面的次数。
             * @param closed 是否为闭合（周期）曲线或曲面。
             * @param label 错误信息中的曲线/曲面标签。
             */
            (
            multsVal: StepValue | undefined,
            knotsVal: StepValue | undefined,
            cpCount: number,
            degree: number,
            closed: boolean,
            label: string
        ): number[] => {
            if (multsVal !== undefined && knotsVal !== undefined) {
                const multsRaw = asArray(multsVal);
                const knotsRaw = asArray(knotsVal);
                if (!multsRaw || !knotsRaw) {
                    throw new StepError(`STEP #${surfaceId}: ${label} 结点/重数必须为列表。`, { entityId: surfaceId });
                }
                const multiplicities = multsRaw.map((v, i) => parseIntStrict(v, `#${surfaceId} ${label} multiplicity[${i}]`));
                const knotValues = knotsRaw.map((v, i) => asFiniteNumber(v, `#${surfaceId} ${label} knot[${i}]`));
                let expanded: number[];
                try {
                    expanded = expandKnots(multiplicities, knotValues);
                } catch (error) {
                    throw new StepError(`STEP #${surfaceId}: ${error instanceof Error ? error.message : String(error)}`, { entityId: surfaceId });
                }
                const normalized = normalizeKnotVector(expanded, cpCount, degree, closed);
                if (!normalized) {
                    throw new StepError(
                        `STEP #${surfaceId}: ${label} 结点数 ${expanded.length} 与控制点数 ${cpCount}、次数 ${degree} 不匹配（期望 ${cpCount + degree + 1}）。`,
                        { entityId: surfaceId }
                    );
                }
                return normalized;
            }
            if (typeNames.includes("BEZIER_SURFACE") && cpCount === degree + 1) {
                return buildBezierKnots(degree);
            }
            if (typeNames.includes("UNIFORM_SURFACE")) {
                return buildUniformKnots(cpCount, degree);
            }
            return buildQuasiUniformKnots(cpCount, degree);
        };
        const knotsU = buildDirectionKnots(uMultsValue, uKnotsValue, cpU, degreeU, uClosed, "u");
        const knotsV = buildDirectionKnots(vMultsValue, vKnotsValue, cpV, degreeV, vClosed, "v");
        return { degreeU, degreeV, controlPoints, weights, knotsU, knotsV, uClosed, vClosed };
    }

    /**
     * 将样条曲线数据包装为带 domain/evaluate/derivative/nearest 的三维曲线求值器。
     * @param curve 样条曲线数据。
     */
    private makeSplineCurve3D(curve: SplineCurveData<Vec3>): Curve3DLike & { 
        /** 曲线类型标识。 */
        kind: string } {
        const domain = splineDomain(curve);
        return {
            kind: "B_SPLINE_CURVE",
            domain,
            evaluate:
                /**
                 * 在参数 t 处求样条曲线点。
                 * @param t 曲线参数。
                 */
                (t: number) => evaluateSplinePoint(curve, t),
            derivative:
                /**
                 * 求样条曲线在参数 t 处的一阶导数。
                 * @param t 曲线参数。
                 */
                (t: number) => evaluateSplineWithDerivative(curve, t).derivative,
            nearest:
                /**
                 * 求样条曲线上距给定点最近的参数与距离。
                 * @param point 目标三维点。
                 * @param hint 可选的初始参数提示。
                 */
                (point: Vec3, hint?: number) => nearestSplineParameter(curve, point, hint)
        };
    }

    /**
     * 求曲线求值器上距给定点最近的参数：优先调用 nearest，否则用粗网格与黄金分割搜索。
     * @param curve 三维曲线求值器。
     * @param point 目标三维点。
     * @param hint 可选的初始参数提示。
     */
    private nearestEvaluatorParameter(curve: Curve3DLike, point: Vec3, hint?: number): { 
        /** 最近点参数。 */
        t: number; 
        /** 最近距离。 */
        distance: number } {
        if (curve.nearest) return curve.nearest(point, hint);
        const [a, b] = curve.domain;
        const span = b - a;
        if (!(span > 0)) return { t: a, distance: distance3(curve.evaluate(a), point) };
        const dist =
            /**
             * 计算参数 t 处曲线点到目标点的欧氏距离。
             * @param t 曲线参数。
             */
            (t: number): number => distance3(curve.evaluate(t), point);
        let bestT = clampNumber(hint ?? a, a, b);
        let bestDist = dist(bestT);
        const grid = 64;
        for (let i = 0; i <= grid; i++) {
            const t = a + (span * i) / grid;
            const d = dist(t);
            if (d < bestDist) { bestDist = d; bestT = t; }
        }
        let low = Math.max(a, bestT - span / grid);
        let high = Math.min(b, bestT + span / grid);
        const phi = (Math.sqrt(5) - 1) / 2;
        let c = high - phi * (high - low);
        let d = low + phi * (high - low);
        let fc = dist(c), fd = dist(d);
        for (let iter = 0; iter < 28; iter++) {
            if (fc < fd) { high = d; d = c; fd = fc; c = high - phi * (high - low); fc = dist(c); }
            else { low = c; c = d; fc = fd; d = low + phi * (high - low); fd = dist(d); }
            if (high - low <= 1e-12 * Math.max(1, span)) break;
        }
        const t = clampNumber((low + high) * 0.5, a, b);
        const dt = dist(t);
        return dt <= bestDist ? { t, distance: dt } : { t: bestT, distance: bestDist };
    }

    /**
     * 解析三维曲线实体（直线、圆/椭圆、多段线、样条、裁剪/复合/偏移/副本曲线等）为统一的 Curve3DResolution。
     * @param curveId 曲线实体编号。
     * @param context 错误信息中的操作上下文。
     * @param depth 递归包装深度（限制为 8 层）。
     */
    private getCurve3DEvaluator(curveId: number, context: string, depth = 0): Curve3DResolution | null {
        if (depth > 8) return null;
        const entity = this.requireEntity(curveId, `#${curveId} curve`);
        const typeNames = this.doc.getTypeNames(curveId);
        const hasType =
            /**
             * 判断当前曲线实体是否包含指定类型分量。
             * @param name STEP 实体类型名。
             */
            (name: string): boolean => typeNames.includes(name);
        if (hasType("LINE")) {
            const args = this.requirePartArgs(curveId, "LINE", context);
            const pntId = this.requireRef(args[1], `#${curveId} LINE pnt`);
            const origin = this.readCartesianPoint(pntId, `#${curveId} LINE pnt`);
            const vecId = this.requireRef(args[2], `#${curveId} LINE dir`);
            const comps = this.readVectorComponents(vecId, `#${curveId} LINE dir`, 3);
            const len = Math.hypot(comps[0], comps[1], comps[2]) || 1;
            const dir: Vec3 = [comps[0] / len, comps[1] / len, comps[2] / len];
            return {
                kind: "LINE",
                approximated: false,
                curve: {
                    domain: [-1e9, 1e9],
                    evaluate:
                        /**
                         * 直线在参数 t 处的三维点。
                         * @param t 沿直线方向的参数值。
                         */
                        (t: number) => [origin[0] + t * dir[0], origin[1] + t * dir[1], origin[2] + t * dir[2]],
                    derivative:
                        /** 返回直线的单位方向向量。 */
                        () => [dir[0], dir[1], dir[2]],
                    nearest:
                        /**
                         * 将三维点投影到直线，返回最近参数与距离。
                         * @param point 待投影的三维点。
                         */
                        (point: Vec3) => {
                        const t = (point[0] - origin[0]) * dir[0] + (point[1] - origin[1]) * dir[1] + (point[2] - origin[2]) * dir[2];
                        const q: Vec3 = [origin[0] + t * dir[0], origin[1] + t * dir[1], origin[2] + t * dir[2]];
                        return { t, distance: distance3(q, point) };
                    }
                }
            };
        }
        if (hasType("CIRCLE") || hasType("ELLIPSE")) {
            const isCircle = hasType("CIRCLE");
            const args = this.requirePartArgs(curveId, isCircle ? "CIRCLE" : "ELLIPSE", context);
            const placementId = this.requireRef(args[1], `#${curveId} ${isCircle ? "CIRCLE" : "ELLIPSE"} position`);
            const placement = this.getPlacementMatrix(placementId);
            const center: Vec3 = [placement[12], placement[13], placement[14]];
            const xAxis: Vec3 = [placement[0], placement[1], placement[2]];
            const yAxis: Vec3 = [placement[4], placement[5], placement[6]];
            const radiusA = asFiniteNumber(args[2], `#${curveId} ${isCircle ? "CIRCLE radius" : "ELLIPSE semi_axis_1"}`);
            const radiusB = isCircle ? radiusA : asFiniteNumber(args[3], `#${curveId} ELLIPSE semi_axis_2`);
            if (!(radiusA > 0) || !(radiusB > 0)) return null;
            const twoPi = Math.PI * 2;
            return {
                kind: isCircle ? "CIRCLE" : "ELLIPSE",
                approximated: true,
                curve: {
                    domain: [0, twoPi],
                    evaluate:
                        /**
                         * 圆或椭圆在参数 t 处的点。
                         * @param t 圆锥曲线参数（弧度）。
                         */
                        (t: number) => {
                        const c = Math.cos(t), s = Math.sin(t);
                        return [
                            center[0] + radiusA * c * xAxis[0] + radiusB * s * yAxis[0],
                            center[1] + radiusA * c * xAxis[1] + radiusB * s * yAxis[1],
                            center[2] + radiusA * c * xAxis[2] + radiusB * s * yAxis[2]
                        ];
                    },
                    derivative:
                        /**
                         * 圆或椭圆在参数 t 处的一阶导数。
                         * @param t 圆锥曲线参数（弧度）。
                         */
                        (t: number) => {
                        const c = Math.cos(t), s = Math.sin(t);
                        return [
                            -radiusA * s * xAxis[0] + radiusB * c * yAxis[0],
                            -radiusA * s * xAxis[1] + radiusB * c * yAxis[1],
                            -radiusA * s * xAxis[2] + radiusB * c * yAxis[2]
                        ];
                    },
                    nearest:
                        /**
                         * 求圆或椭圆上距给定点最近的参数与距离。
                         * @param point 目标三维点。
                         * @param hint 可选的初始参数提示。
                         */
                        (point: Vec3, hint?: number) => {
                        const dx = point[0] - center[0], dy = point[1] - center[1], dz = point[2] - center[2];
                        const u = (dx * xAxis[0] + dy * xAxis[1] + dz * xAxis[2]) / radiusA;
                        const v = (dx * yAxis[0] + dy * yAxis[1] + dz * yAxis[2]) / radiusB;
                        let theta = Math.atan2(v, u);
                        if (hint !== undefined) {
                            while (theta - hint > Math.PI) theta -= twoPi;
                            while (theta - hint < -Math.PI) theta += twoPi;
                        }
                        const c = Math.cos(theta), s = Math.sin(theta);
                        const q: Vec3 = [
                            center[0] + radiusA * c * xAxis[0] + radiusB * s * yAxis[0],
                            center[1] + radiusA * c * xAxis[1] + radiusB * s * yAxis[1],
                            center[2] + radiusA * c * xAxis[2] + radiusB * s * yAxis[2]
                        ];
                        return { t: theta, distance: distance3(q, point) };
                    }
                }
            };
        }
        if (hasType("POLYLINE")) {
            const args = this.requirePartArgs(curveId, "POLYLINE", context);
            const pointList = asArray(args[1]);
            if (!pointList || pointList.length < 2) return null;
            const pts: Vec3[] = [];
            for (let i = 0; i < pointList.length; i++) {
                const pid = this.requireRef(pointList[i], `#${curveId} POLYLINE points_list[${i}]`);
                pts.push(this.readCartesianPoint(pid, `#${curveId} POLYLINE 点[${i}]`));
            }
            const segCount = pts.length - 1;
            const evaluate =
                /**
                 * 多段线在参数 t 处的点（按等参段索引方式定位）。
                 * @param t 多段线参数（段索引加小数部分）。
                 */
                (t: number): Vec3 => {
                const clamped = clampNumber(t, 0, segCount);
                const idx = Math.min(segCount - 1, Math.floor(clamped));
                const f = clamped - idx;
                const a = pts[idx], b = pts[idx + 1];
                return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
            };
            return {
                kind: "POLYLINE",
                approximated: false,
                curve: {
                    domain: [0, segCount],
                    evaluate,
                    derivative:
                        /**
                         * 多段线在参数 t 处的一阶导数（取所在段的方向）。
                         * @param t 多段线参数。
                         */
                        (t: number) => {
                        const clamped = clampNumber(t, 0, segCount);
                        const idx = Math.min(segCount - 1, Math.floor(clamped));
                        const a = pts[idx], b = pts[idx + 1];
                        return [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
                    },
                    nearest:
                        /**
                         * 求多段线上距给定点最近的参数与距离。
                         * @param point 目标三维点。
                         * @param hint 可选的初始参数提示。
                         */
                        (point: Vec3, hint?: number) => {
                        let bestT = 0, bestDist = Infinity;
                        for (let i = 0; i < segCount; i++) {
                            const a = pts[i], b = pts[i + 1];
                            const ab: Vec3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
                            const len2 = ab[0] * ab[0] + ab[1] * ab[1] + ab[2] * ab[2];
                            let f = len2 > 1e-30 ? ((point[0] - a[0]) * ab[0] + (point[1] - a[1]) * ab[1] + (point[2] - a[2]) * ab[2]) / len2 : 0;
                            f = clampNumber(f, 0, 1);
                            const q: Vec3 = [a[0] + ab[0] * f, a[1] + ab[1] * f, a[2] + ab[2] * f];
                            const d = distance3(q, point);
                            if (d < bestDist) { bestDist = d; bestT = i + f; }
                        }
                        void hint;
                        return { t: bestT, distance: bestDist };
                    }
                }
            };
        }
        if (hasType("OFFSET_CURVE_3D")) {
            const args = this.doc.getPartArgs(curveId, "OFFSET_CURVE_3D");
            if (!args || args.length < 4) return null;
            const named = typeof args[0] === "string";
            const base = named ? 1 : 0;
            const basisId = asRefId(args[base]);
            const refId = asRefId(args[base + 3]);
            if (basisId === undefined || refId === undefined) return null;
            const distance = asFiniteNumber(args[base + 1], `#${curveId} OFFSET_CURVE_3D distance`);
            const refComps = this.readDirectionComponents(refId, `#${curveId} OFFSET_CURVE_3D ref_direction`, 3);
            const refDir = normalize3([refComps[0], refComps[1], refComps[2]]);
            if (!refDir) return null;
            const basis = this.getCurve3DEvaluator(basisId, `#${curveId} OFFSET_CURVE_3D basis_curve`, depth + 1);
            if (!basis) return null;
            const basisCurve = basis.curve;
            const offsetPoint =
                /**
                 * 三维偏移曲线在参数 t 处的点（沿共面法线方向偏移）。
                 * @param t 母曲线参数。
                 */
                (t: number): Vec3 => {
                const point = basisCurve.evaluate(t);
                const deriv = basisCurve.derivative(t);
                const tangent = normalize3(deriv);
                if (!tangent) return point;
                const along = refDir[0] * tangent[0] + refDir[1] * tangent[1] + refDir[2] * tangent[2];
                const perp = normalize3([
                    refDir[0] - along * tangent[0],
                    refDir[1] - along * tangent[1],
                    refDir[2] - along * tangent[2]
                ]);
                if (!perp) return point;
                return [point[0] + distance * perp[0], point[1] + distance * perp[1], point[2] + distance * perp[2]];
            };
            const offsetDeriv =
                /**
                 * 三维偏移曲线在参数 t 处的一阶导数（通过有限差分计算）。
                 * @param t 母曲线参数。
                 */
                (t: number): Vec3 => {
                const [a, b] = basisCurve.domain;
                let h = 1e-6 * Math.max(1, Math.abs(t));
                let lo = t - h, hi = t + h;
                if (Number.isFinite(a) && Number.isFinite(b) && b - a < 1e8) {
                    h = Math.min(h, Math.max(1e-9, (b - a) * 1e-4));
                    lo = Math.max(a, t - h);
                    hi = Math.min(b, t + h);
                    if (lo === hi) return [0, 0, 0];
                }
                const pa = offsetPoint(lo);
                const pb = offsetPoint(hi);
                const inv = 1 / (hi - lo);
                return [(pb[0] - pa[0]) * inv, (pb[1] - pa[1]) * inv, (pb[2] - pa[2]) * inv];
            };
            const offsetCurve: Curve3DLike & { 
                /** 偏移曲线类型标识。 */
                kind: string } = {
                kind: "OFFSET_CURVE_3D",
                domain: basisCurve.domain,
                evaluate: offsetPoint,
                derivative: offsetDeriv,
                nearest:
                    /**
                     * 求三维偏移曲线上距给定点最近的参数与距离。
                     * @param point 目标三维点。
                     * @param hint 可选的初始参数提示。
                     */
                    (point: Vec3, hint?: number) => {
                    const [a, b] = basisCurve.domain;
                    const span = b - a;
                    const dist =
                        /**
                         * 计算偏移曲线在参数 t 处的点到目标点的距离。
                         * @param t 母曲线参数。
                         */
                        (t: number): number => distance3(offsetPoint(t), point);
                    let bestT = clampNumber(hint ?? (a + b) * 0.5, a, b);
                    let bestDist = dist(bestT);
                    let searchLow = a, searchHigh = b;
                    if (span > 1e5 && basisCurve.nearest) {
                        const seed = basisCurve.nearest(point, hint);
                        bestT = clampNumber(seed.t, a, b);
                        bestDist = dist(bestT);
                        const radius = Math.max(1, Math.abs(seed.t) * 0.5 + 1, seed.distance * 2);
                        searchLow = Math.max(a, bestT - radius);
                        searchHigh = Math.min(b, bestT + radius);
                    }
                    for (let i = 0; i <= 64; i++) {
                        const t = searchLow + ((searchHigh - searchLow) * i) / 64;
                        const d = dist(t);
                        if (d < bestDist) { bestDist = d; bestT = t; }
                    }
                    let low = Math.max(searchLow, bestT - (searchHigh - searchLow) / 64);
                    let high = Math.min(searchHigh, bestT + (searchHigh - searchLow) / 64);
                    const phi = (Math.sqrt(5) - 1) / 2;
                    let c = high - phi * (high - low), d2 = low + phi * (high - low);
                    let fc = dist(c), fd = dist(d2);
                    for (let it = 0; it < 32; it++) {
                        if (fc < fd) { high = d2; d2 = c; fd = fc; c = high - phi * (high - low); fc = dist(c); }
                        else { low = c; c = d2; fc = fd; d2 = low + phi * (high - low); fd = dist(d2); }
                        if (high - low <= 1e-12 * Math.max(1, span)) break;
                    }
                    const t = clampNumber((low + high) * 0.5, a, b);
                    const dt = dist(t);
                    return dt <= bestDist ? { t, distance: dt } : { t: bestT, distance: bestDist };
                }
            };
            return { kind: "OFFSET_CURVE_3D", curve: offsetCurve, approximated: true };
        }
        if (hasType("CURVE_REPLICA")) {
            const args = this.doc.getPartArgs(curveId, "CURVE_REPLICA");
            if (!args || args.length < 2) return null;
            const named = typeof args[0] === "string";
            const parentId = asRefId(args[named ? 1 : 0]);
            const transformId = asRefId(args[named ? 2 : 1]);
            if (parentId === undefined || transformId === undefined) return null;
            const parent = this.getCurve3DEvaluator(parentId, `#${curveId} CURVE_REPLICA parent_curve`, depth + 1);
            if (!parent) return null;
            let matrix: Mat4;
            try {
                matrix = this.getPlacementMatrix(transformId);
            } catch {
                return null;
            }
            const inverse = invertMat4(matrix, `#${curveId} CURVE_REPLICA transformation 求逆`);
            const parentCurve = parent.curve;
            const replicaCurve: Curve3DLike & { 
                /** 副本曲线类型标识。 */
                kind: string } = {
                kind: "CURVE_REPLICA",
                domain: parentCurve.domain,
                evaluate:
                    /**
                     * 变换后曲线（curve replica）在参数 t 处的点。
                     * @param t 母曲线参数。
                     */
                    (t: number) => transformPointMat4(matrix, parentCurve.evaluate(t)),
                derivative:
                    /**
                     * 变换后曲线在参数 t 处的一阶导数。
                     * @param t 母曲线参数。
                     */
                    (t: number) => transformVectorMat4(matrix, parentCurve.derivative(t)),
                nearest:
                    /**
                     * 求变换后曲线上距给定点最近的参数与距离（先逆变换到原曲线再求最近点）。
                     * @param point 目标三维点。
                     * @param hint 可选的初始参数提示。
                     */
                    (point: Vec3, hint?: number) => {
                    const local = transformPointMat4(inverse, point);
                    const res = this.nearestEvaluatorParameter(parentCurve, local, hint);
                    const transformed: Vec3 = transformPointMat4(matrix, parentCurve.evaluate(res.t));
                    return { t: res.t, distance: distance3(transformed, point) };
                }
            };
            return { kind: "CURVE_REPLICA", curve: replicaCurve, approximated: parent.approximated };
        }
        if (hasType("SURFACE_CURVE") || hasType("SEAM_CURVE")) {
            const partType = hasType("SEAM_CURVE") ? "SEAM_CURVE" : "SURFACE_CURVE";
            const args = this.requirePartArgs(curveId, partType, context);
            const basisId = asRefId(args[1]);
            if (basisId === undefined) return null;
            return this.getCurve3DEvaluator(basisId, `#${curveId} ${partType} basis_curve`, depth + 1);
        }
        if (hasType("TRIMMED_CURVE")) {
            const args = this.requirePartArgs(curveId, "TRIMMED_CURVE", context);
            const basisId = asRefId(args[1]);
            if (basisId === undefined) return null;
            const basis = this.getCurve3DEvaluator(basisId, `#${curveId} TRIMMED_CURVE basis_curve`, depth + 1);
            if (!basis) return null;
            const resolveTrim =
                /**
                 * 把裁剪边界参数（单个引用或引用列表）解析为实体编号。
                 * @param value 裁剪边界参数值。
                 */
                (value: StepValue | undefined): number | undefined => {
                let list: StepValue[] | undefined = asArray(value);
                if (!list && isStepRef(value)) list = [value];
                if (list) {
                    for (const item of list) {
                        const resolved = resolveTrim(item);
                        if (resolved !== undefined) return resolved;
                    }
                    return undefined;
                }
                if (isStepRef(value)) {
                    const point = this.readCartesianPoint(value.id, `#${curveId} TRIMMED_CURVE trim point`);
                    return this.nearestEvaluatorParameter(basis.curve, point).t;
                }
                const n = stepNumber(value);
                return n !== undefined && Number.isFinite(n) ? n : undefined;
            };
            let trim1 = resolveTrim(args[2]);
            let trim2 = resolveTrim(args[3]);
            if (trim1 === undefined && trim2 === undefined) return basis;
            if (trim1 === undefined) trim1 = basis.curve.domain[0];
            if (trim2 === undefined) trim2 = basis.curve.domain[1];
            const sense = stepBoolean(args[4]);
            const tA = sense === false ? trim2 : trim1;
            const tB = sense === false ? trim1 : trim2;
            const lo = Math.min(tA, tB), hi = Math.max(tA, tB);
            // 带定义域 [lo,hi] 的包装曲线，保留 start->end 的方向。
            const reversed = tA > tB;
            const baseDomain = basis.curve.domain;
            const span = Math.abs(tB - tA);
            const evaluate =
                /**
                 * 裁剪曲线在局部参数 t∈[0, span] 处的点，支持反向。
                 * @param t 裁剪后的局部参数。
                 */
                (t: number): Vec3 => {
                const u = clampNumber(t, 0, span);
                return basis.curve.evaluate(reversed ? tB + u : tA + u);
            };
            const derivative =
                /**
                 * 裁剪曲线在局部参数 t 处的一阶导数，反向时取反。
                 * @param t 裁剪后的局部参数。
                 */
                (t: number): Vec3 => {
                const u = clampNumber(t, 0, span);
                const d = basis.curve.derivative(reversed ? tB + u : tA + u);
                return reversed ? [-d[0], -d[1], -d[2]] : d;
            };
            void baseDomain; void lo; void hi;
            return {
                kind: "TRIMMED_CURVE",
                approximated: basis.approximated,
                curve: {
                    domain: [0, span],
                    evaluate,
                    derivative,
                    nearest:
                        /**
                         * 求裁剪曲线上距给定点最近的局部参数与距离。
                         * @param point 目标三维点。
                         * @param hint 可选的局部参数提示。
                         */
                        (point: Vec3, hint?: number) => {
                        const baseHint = hint === undefined ? undefined : (reversed ? tB + hint : tA + hint);
                        const res = this.nearestEvaluatorParameter(basis.curve, point, baseHint);
                        const local = reversed ? res.t - tB : res.t - tA;
                        return { t: clampNumber(local, 0, span), distance: res.distance };
                    }
                }
            };
        }
        if (hasType("COMPOSITE_CURVE")) {
            const args = this.requirePartArgs(curveId, "COMPOSITE_CURVE", context);
            const segments = asArray(args[1]);
            if (!segments || segments.length === 0) return null;
            const subCurves: Array<{ 
                /** 子曲线求值器。 */
                curve: Curve3DLike; 
                /** 子曲线是否反向。 */
                reversed: boolean; 
                /** 子曲线在组合曲线中的起始参数。 */
                start: number; 
                /** 子曲线的参数跨度。 */
                span: number }> = [];
            let total = 0;
            for (const segVal of segments) {
                const segId = asRefId(segVal);
                if (segId === undefined) continue;
                const segArgs = this.doc.getPartArgs(segId, "COMPOSITE_CURVE_SEGMENT");
                if (!segArgs || segArgs.length < 3) continue;
                const sameSense = stepBoolean(segArgs[1]);
                const parentId = asRefId(segArgs[2]);
                if (parentId === undefined) continue;
                const resolved = this.getCurve3DEvaluator(parentId, `#${segId} COMPOSITE_CURVE_SEGMENT parent_curve`, depth + 1);
                if (!resolved) continue;
                const span = Math.abs(resolved.curve.domain[1] - resolved.curve.domain[0]);
                if (!(span > 0)) continue;
                subCurves.push({ curve: resolved.curve, reversed: sameSense === false, start: total, span });
                total += span;
            }
            if (subCurves.length === 0 || !(total > 0)) return null;
            const locate =
                /**
                 * 定位组合曲线的全局参数 t 所在的子曲线与局部参数。
                 * @param t 组合曲线全局参数。
                 */
                (t: number) => {
                const clamped = clampNumber(t, 0, total);
                for (let i = 0; i < subCurves.length; i++) {
                    const sub = subCurves[i];
                    if (clamped <= sub.start + sub.span + 1e-12 || i === subCurves.length - 1) {
                        return { sub, local: clampNumber(clamped - sub.start, 0, sub.span) };
                    }
                }
                return { sub: subCurves[subCurves.length - 1], local: subCurves[subCurves.length - 1].span };
            };
            return {
                kind: "COMPOSITE_CURVE",
                approximated: true,
                curve: {
                    domain: [0, total],
                    evaluate:
                        /**
                         * 组合曲线在全局参数 t 处的点。
                         * @param t 组合曲线全局参数。
                         */
                        (t: number) => {
                        const { sub, local } = locate(t);
                        const [a, b] = sub.curve.domain;
                        const param = sub.reversed ? b - local * Math.sign(b - a || 1) : a + local * Math.sign(b - a || 1);
                        return sub.curve.evaluate(param);
                    },
                    derivative:
                        /**
                         * 组合曲线在全局参数 t 处的一阶导数（包含子曲线方向）。
                         * @param t 组合曲线全局参数。
                         */
                        (t: number) => {
                        const { sub, local } = locate(t);
                        const [a, b] = sub.curve.domain;
                        const sign = Math.sign(b - a || 1);
                        const param = sub.reversed ? b - local * sign : a + local * sign;
                        const d = sub.curve.derivative(param);
                        return sub.reversed ? [-d[0], -d[1], -d[2]] : d;
                    },
                    nearest:
                        /**
                         * 求组合曲线上距给定点最近的全局参数与距离。
                         * @param point 目标三维点。
                         */
                        (point: Vec3) => {
                        let bestT = 0, bestDist = Infinity;
                        for (const sub of subCurves) {
                            const res = this.nearestEvaluatorParameter(sub.curve, point);
                            if (res.distance < bestDist) {
                                const [a, b] = sub.curve.domain;
                                const sign = Math.sign(b - a || 1);
                                const local = sub.reversed ? (b - res.t) * sign : (res.t - a) * sign;
                                bestDist = res.distance;
                                bestT = sub.start + clampNumber(local, 0, sub.span);
                            }
                        }
                        return { t: bestT, distance: bestDist };
                    }
                }
            };
        }
        {
            const spline = this.readSplineCurveEntity(curveId, 3, context);
            if (spline) {
                const curve = this.makeSplineCurve3D(spline as SplineCurveData<Vec3>);
                return { kind: typeNames[0] ?? "B_SPLINE_CURVE", curve, approximated: true };
            }
        }
        void entity;
        return null;
    }

    /**
     * 解析二维曲线实体（直线、圆/椭圆、多段线、样条、裁剪/复合/偏移等）为 Curve2DResolution。
     * @param curveId 二维曲线实体编号。
     * @param context 错误信息中的操作上下文。
     */
    private getCurve2DResolution(curveId: number, context: string): Curve2DResolution | null {
        const entity = this.requireEntity(curveId, `#${curveId} 2D curve`);
        const typeNames = this.doc.getTypeNames(curveId);
        const hasType =
            /**
             * 判断二维曲线实体是否包含指定类型分量。
             * @param name STEP 实体类型名。
             */
            (name: string): boolean => typeNames.includes(name);
        if (hasType("LINE")) {
            const args = this.requirePartArgs(curveId, "LINE", context);
            const pntId = this.requireRef(args[1], `#${curveId} LINE pnt`);
            const p0 = this.readCartesianPoint2D(pntId, `#${curveId} LINE pnt`);
            const vecId = this.requireRef(args[2], `#${curveId} LINE dir`);
            const comps = this.readVectorComponents(vecId, `#${curveId} LINE dir`, 2);
            const len = Math.hypot(comps[0], comps[1]) || 1;
            const dir: Vec2 = [comps[0] / len, comps[1] / len];
            return {
                kind: "LINE",
                domain: [-1e9, 1e9],
                evaluate:
                    /**
                     * 二维直线在参数 t 处的点。
                     * @param t 沿直线方向的参数值。
                     */
                    (t: number) => [p0[0] + t * dir[0], p0[1] + t * dir[1]],
                nearest:
                    /**
                     * 将二维点投影到直线，返回最近参数与距离。
                     * @param point 待投影的二维点。
                     */
                    (point: Vec2) => {
                    const t = (point[0] - p0[0]) * dir[0] + (point[1] - p0[1]) * dir[1];
                    const q: Vec2 = [p0[0] + t * dir[0], p0[1] + t * dir[1]];
                    return { t, distance: Math.hypot(q[0] - point[0], q[1] - point[1]) };
                }
            };
        }
        if (hasType("CIRCLE") || hasType("ELLIPSE")) {
            const isCircle = hasType("CIRCLE");
            const args = this.requirePartArgs(curveId, isCircle ? "CIRCLE" : "ELLIPSE", context);
            const placementId = this.requireRef(args[1], `#${curveId} 二维圆锥曲线位置`);
            const placementArgs = this.requirePartArgs(placementId, "AXIS2_PLACEMENT_2D", `#${curveId} 二维圆锥曲线位置`);
            const locId = this.requireRef(placementArgs[1], `#${placementId} AXIS2_PLACEMENT_2D location`);
            const center = this.readCartesianPoint2D(locId, `#${placementId} location`);
            let xDir: Vec2 = [1, 0];
            const refDirId = asRefId(placementArgs[2]);
            if (refDirId !== undefined) {
                const comps = this.readDirectionComponents(refDirId, `#${placementId} ref_direction`, 2);
                const len = Math.hypot(comps[0], comps[1]) || 1;
                xDir = [comps[0] / len, comps[1] / len];
            }
            const yDir: Vec2 = [-xDir[1], xDir[0]];
            const radiusA = asFiniteNumber(args[2], `#${curveId} 二维圆锥曲线半径`);
            const radiusB = isCircle ? radiusA : asFiniteNumber(args[3], `#${curveId} ELLIPSE semi_axis_2`);
            if (!(radiusA > 0) || !(radiusB > 0)) return null;
            const twoPi = Math.PI * 2;
            return {
                kind: isCircle ? "CIRCLE" : "ELLIPSE",
                domain: [0, twoPi],
                evaluate:
                    /**
                     * 二维圆或椭圆在参数 t 处的点。
                     * @param t 圆锥曲线参数（弧度）。
                     */
                    (t: number): Vec2 => {
                    const c = Math.cos(t), s = Math.sin(t);
                    return [
                        center[0] + radiusA * c * xDir[0] + radiusB * s * yDir[0],
                        center[1] + radiusA * c * xDir[1] + radiusB * s * yDir[1]
                    ];
                },
                nearest:
                    /**
                     * 求二维圆或椭圆上距给定点最近的参数与距离。
                     * @param point 目标二维点。
                     * @param hint 可选的初始参数提示。
                     */
                    (point: Vec2, hint?: number) => {
                    const dx = point[0] - center[0], dy = point[1] - center[1];
                    const u = (dx * xDir[0] + dy * xDir[1]) / radiusA;
                    const v = (dx * yDir[0] + dy * yDir[1]) / radiusB;
                    let theta = Math.atan2(v, u);
                    if (hint !== undefined) {
                        while (theta - hint > Math.PI) theta -= twoPi;
                        while (theta - hint < -Math.PI) theta += twoPi;
                    }
                    const c = Math.cos(theta), s = Math.sin(theta);
                    const q: Vec2 = [
                        center[0] + radiusA * c * xDir[0] + radiusB * s * yDir[0],
                        center[1] + radiusA * c * xDir[1] + radiusB * s * yDir[1]
                    ];
                    return { t: theta, distance: Math.hypot(q[0] - point[0], q[1] - point[1]) };
                }
            };
        }
        if (hasType("POLYLINE")) {
            const args = this.requirePartArgs(curveId, "POLYLINE", context);
            const pointList = asArray(args[1]);
            if (!pointList || pointList.length < 2) return null;
            const pts: Vec2[] = [];
            for (let i = 0; i < pointList.length; i++) {
                const pid = this.requireRef(pointList[i], `#${curveId} 二维 POLYLINE 点[${i}]`);
                pts.push(this.readCartesianPoint2D(pid, `#${curveId} 二维 POLYLINE 点[${i}]`));
            }
            const segCount = pts.length - 1;
            return {
                kind: "POLYLINE",
                domain: [0, segCount],
                evaluate:
                    /**
                     * 二维多段线在参数 t 处的点。
                     * @param t 多段线参数。
                     */
                    (t: number): Vec2 => {
                    const clamped = clampNumber(t, 0, segCount);
                    const idx = Math.min(segCount - 1, Math.floor(clamped));
                    const f = clamped - idx;
                    const a = pts[idx], b = pts[idx + 1];
                    return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
                },
                nearest:
                    /**
                     * 求二维多段线上距给定点最近的参数与距离。
                     * @param point 目标二维点。
                     */
                    (point: Vec2) => {
                    let bestT = 0, bestDist = Infinity;
                    for (let i = 0; i < segCount; i++) {
                        const a = pts[i], b = pts[i + 1];
                        const abx = b[0] - a[0], aby = b[1] - a[1];
                        const len2 = abx * abx + aby * aby;
                        let f = len2 > 1e-30 ? ((point[0] - a[0]) * abx + (point[1] - a[1]) * aby) / len2 : 0;
                        f = clampNumber(f, 0, 1);
                        const d = Math.hypot(a[0] + abx * f - point[0], a[1] + aby * f - point[1]);
                        if (d < bestDist) { bestDist = d; bestT = i + f; }
                    }
                    return { t: bestT, distance: bestDist };
                }
            };
        }
        if (hasType("OFFSET_CURVE_2D")) {
            const args = this.doc.getPartArgs(curveId, "OFFSET_CURVE_2D");
            if (!args || args.length < 3) return null;
            const named = typeof args[0] === "string";
            const base = named ? 1 : 0;
            const basisId = asRefId(args[base]);
            if (basisId === undefined) return null;
            const distance = asFiniteNumber(args[base + 1], `#${curveId} OFFSET_CURVE_2D distance`);
            const basis = this.getCurve2DResolution(basisId, `#${curveId} OFFSET_CURVE_2D basis_curve`);
            if (!basis) return null;
            const [dom0, dom1] = basis.domain;
            const span = dom1 - dom0;
            const periodic = basis.kind === "CIRCLE" || basis.kind === "ELLIPSE" || basis.kind === "POLYLINE";
            const finite = Number.isFinite(span) && span > 0 && span < 1e7;
            const clampDom =
                /**
                 * 在有限参数域内将参数钳制到定义域，否则原样返回。
                 * @param t 曲线参数。
                 */
                (t: number): number => finite ? clampNumber(t, dom0, dom1) : t;
            const offsetAt =
                /**
                 * 用有限差分计算二维曲线在参数 t 处的一阶导数。
                 * @param t 曲线参数。
                 */
                (t: number): Vec2 => {
                const basePoint = basis.evaluate(t);
                let h = finite ? Math.max(span * 1e-5, 1e-7) : 1e-5 * Math.max(1, Math.abs(t));
                const a = basis.evaluate(clampDom(t - h));
                const b = basis.evaluate(clampDom(t + h));
                let tx = b[0] - a[0], ty = b[1] - a[1];
                let len = Math.hypot(tx, ty);
                if (!(len > 1e-14)) {
                    h *= 1e4;
                    const a2 = basis.evaluate(clampDom(t - h));
                    const b2 = basis.evaluate(clampDom(t + h));
                    tx = b2[0] - a2[0]; ty = b2[1] - a2[1];
                    len = Math.hypot(tx, ty);
                }
                if (!(len > 1e-14)) return [basePoint[0], basePoint[1]];
                tx /= len; ty /= len;
                // 参数域中的左法向：rot90(tangent) = (-ty, tx)。
                return [basePoint[0] - ty * distance, basePoint[1] + tx * distance];
            };
            const evalPoint =
                /**
                 * 将周期参数折回参数域，或把有限参数钳制到定义域后求值。
                 * @param t 曲线参数。
                 */
                (t: number): Vec2 => {
                let tt = t;
                if (periodic && finite) {
                    tt = dom0 + (((tt - dom0) % span) + span) % span;
                } else if (finite) {
                    tt = clampNumber(tt, dom0, dom1);
                }
                return offsetAt(tt);
            };
            return {
                kind: "OFFSET_CURVE_2D",
                domain: [dom0, dom1],
                evaluate: evalPoint,
                nearest:
                    /**
                     * 对二维参数曲线做粗网格与局部细化搜索，求距给定点最近的参数与距离。
                     * @param point 目标二维点。
                     * @param hint 可选的初始参数提示。
                     */
                    (point: Vec2, hint?: number) => {
                    const dist =
                        /**
                         * 计算二维参数曲线参数 t 处的点到目标点的距离。
                         * @param t 曲线参数。
                         */
                        (t: number): number => {
                        const q = evalPoint(t);
                        return Math.hypot(q[0] - point[0], q[1] - point[1]);
                    };
                    let bestT = finite ? clampNumber(hint ?? dom0, dom0, dom1) : (hint ?? 0);
                    if (finite) {
                        let bestDist = dist(bestT);
                        const grid = 96;
                        for (let i = 0; i <= grid; i++) {
                            const t = dom0 + (span * i) / grid;
                            const d = dist(t);
                            if (d < bestDist) { bestDist = d; bestT = t; }
                        }
                        let lo = Math.max(dom0, bestT - span / grid);
                        let hi = Math.min(dom1, bestT + span / grid);
                        const phi = (Math.sqrt(5) - 1) / 2;
                        let c = hi - phi * (hi - lo), d = lo + phi * (hi - lo);
                        let fc = dist(c), fd = dist(d);
                        for (let it = 0; it < 28; it++) {
                            if (fc < fd) { hi = d; d = c; fd = fc; c = hi - phi * (hi - lo); fc = dist(c); }
                            else { lo = c; c = d; fc = fd; d = lo + phi * (hi - lo); fd = dist(d); }
                        }
                        const t = clampNumber((lo + hi) * 0.5, dom0, dom1);
                        const dt = dist(t);
                        if (dt < bestDist) return { t, distance: dt };
                        return { t: bestT, distance: bestDist };
                    }
                    const seed = hint ?? basis.nearest?.(point)?.t ?? 0;
                    const width = Math.max(1, 0.02 * (1 + Math.abs(seed)));
                    let lo = seed - width, hi = seed + width;
                    const phi = (Math.sqrt(5) - 1) / 2;
                    let c = hi - phi * (hi - lo), d = lo + phi * (hi - lo);
                    let fc = dist(c), fd = dist(d);
                    for (let it = 0; it < 32; it++) {
                        if (fc < fd) { hi = d; d = c; fd = fc; c = hi - phi * (hi - lo); fc = dist(c); }
                        else { lo = c; c = d; fc = fd; d = lo + phi * (hi - lo); fd = dist(d); }
                    }
                    const t = (lo + hi) * 0.5;
                    return { t, distance: dist(t) };
                }
            };
        }
        {
            const spline = this.readSplineCurveEntity(curveId, 2, context);
            if (spline) {
                const s = spline as SplineCurveData<Vec2>;
                const domain = splineDomain(s);
                return {
                    kind: typeNames[0] ?? "B_SPLINE_CURVE",
                    domain,
                    evaluate:
                        /**
                         * 二维样条曲线在参数 t 处的点。
                         * @param t 曲线参数。
                         */
                        (t: number) => evaluateSplinePoint(s, t),
                    nearest:
                        /**
                         * 求二维样条曲线上距给定点最近的参数与距离。
                         * @param point 目标二维点。
                         * @param hint 可选的初始参数提示。
                         */
                        (point: Vec2, hint?: number) => nearestSplineParameter(s, point, hint)
                };
            }
        }
        void entity;
        return null;
    }

    /**
     * 读取轴线（AXIS2_PLACEMENT_3D 或 AXIS1_PLACEMENT）的原点与单位方向。
     * @param axisId 轴线放置实体编号。
     * @param context 错误信息中的操作上下文。
     */
    private readAxisLine(axisId: number, context: string): { 
        /** 轴线原点。 */
        origin: Vec3; 
        /** 轴线单位方向。 */
        direction: Vec3 } {
        const types = this.doc.getTypeNames(axisId);
        if (this.doc.hasType(axisId, "AXIS2_PLACEMENT_3D")) {
            const basis = this.readPlacementBasis(axisId, context);
            return { origin: basis.origin, direction: basis.zAxis };
        }
        if (this.doc.hasType(axisId, "AXIS1_PLACEMENT")) {
            const args = this.requirePartArgs(axisId, "AXIS1_PLACEMENT", context);
            const locId = this.requireRef(args[1], `#${axisId} AXIS1_PLACEMENT location`);
            const origin = this.readCartesianPoint(locId, `#${axisId} AXIS1_PLACEMENT location`);
            let direction: Vec3 = [0, 0, 1];
            const axisIdRef = asRefId(args[2]);
            if (axisIdRef !== undefined) {
                const d = normalize3(this.readDirection(axisIdRef, `#${axisId} AXIS1_PLACEMENT axis`) as Vec3);
                if (d) direction = d;
            }
            return { origin, direction };
        }
        throw new StepError(`STEP ${context}: 不支持的 axis placement #${axisId}（${types.join("+") || "UNKNOWN"}）。`, { entityId: axisId });
    }

    /**
     * 读取 RECTANGULAR_COMPOSITE_SURFACE 的单个分段（SURFACE_PATCH 或矩形曲面），提取曲面及 u/v 方向标志。
     * @param segmentId 分段实体编号。
     * @param context 错误信息中的操作上下文。
     */
    private readCompositeSurfaceSegment(segmentId: number, context: string): RectangularCompositeSegment {
        const segment = this.requireEntity(segmentId, context);
        if (this.doc.hasType(segmentId, "SURFACE_PATCH")) {
            const args = this.requirePartArgs(segmentId, "SURFACE_PATCH", context);
            const named = typeof args[0] === "string";
            const base = named ? 1 : 0;
            const parentId = asRefId(args[base]);
            if (parentId === undefined) {
                throw new StepError(`STEP #${segmentId} SURFACE_PATCH: 缺少 parent_surface。`, { entityId: segmentId });
            }
            const uSense = stepBoolean(args[base + 3]);
            const vSense = stepBoolean(args[base + 4]);
            const parent = this.getSurfaceEvaluator(parentId, `#${segmentId} SURFACE_PATCH parent_surface`);
            if (!parent) return { surface: this.placeholderSurface("UNSUPPORTED_SURFACE_PATCH"), uSense: true, vSense: true };
            return { surface: parent, uSense: uSense ?? true, vSense: vSense ?? true };
        }
        if (this.doc.hasType(segmentId, "RECTANGULAR_TRIMMED_SURFACE")) {
            const evaluator = this.getSurfaceEvaluator(segmentId, `#${segmentId} RECTANGULAR_TRIMMED_SURFACE 复合分段`);
            if (!evaluator) return { surface: this.placeholderSurface("UNSUPPORTED_RECTANGULAR_TRIMMED_SURFACE"), uSense: true, vSense: true };
            return { surface: evaluator, uSense: true, vSense: true };
        }
        if (this.doc.hasType(segmentId, "RECTANGULAR_SURFACE")) {
            const args = this.requirePartArgs(segmentId, "RECTANGULAR_SURFACE", context);
            const named = typeof args[0] === "string";
            const base = named ? 1 : 0;
            const parentId = asRefId(args[base]);
            if (parentId === undefined) throw new StepError(`STEP #${segmentId} RECTANGULAR_SURFACE: 缺少 parent_surface。`, { entityId: segmentId });
            const u1 = asFiniteNumber(args[base + 1], `#${segmentId} RECTANGULAR_SURFACE u1`);
            const u2 = asFiniteNumber(args[base + 2], `#${segmentId} RECTANGULAR_SURFACE u2`);
            const v1 = asFiniteNumber(args[base + 3], `#${segmentId} RECTANGULAR_SURFACE v1`);
            const v2 = asFiniteNumber(args[base + 4], `#${segmentId} RECTANGULAR_SURFACE v2`);
            const usense = stepBoolean(args[base + 5]) ?? true;
            const vsense = stepBoolean(args[base + 6]) ?? true;
            const parent = this.getSurfaceEvaluator(parentId, `#${segmentId} RECTANGULAR_SURFACE parent_surface`);
            if (!parent) return { surface: this.placeholderSurface("UNSUPPORTED_RECTANGULAR_SURFACE"), uSense: true, vSense: true };
            const evaluator = createRectangularTrimmedSurfaceEvaluator(parent, u1, u2, v1, v2, usense, vsense);
            return { surface: evaluator ?? this.placeholderSurface("DEGENERATE_RECTANGULAR_SURFACE"), uSense: true, vSense: true };
        }
        // 对用作复合分段的直接有界曲面保持宽容。
        const direct = this.getSurfaceEvaluator(segmentId, context);
        if (direct) return { surface: direct, uSense: true, vSense: true };
        throw new StepError(`STEP #${segmentId}: 不支持的 RECTANGULAR_COMPOSITE_SURFACE 段类型 ${this.doc.getTypeNames(segmentId).join("+") || "UNKNOWN"}。`, { entityId: segmentId });
    }

    /**
     * 创建占位/退化曲面求值器：求值返回原点与零偏导，投影返回 null。
     * @param kind 曲面类型标识。
     */
    private placeholderSurface(kind: string): StepSurfaceEvaluator {
        return {
            kind,
            uDomain: [0, 1],
            vDomain: [0, 1],
            evaluate:
                /** 占位曲面的求值函数：返回原点、零偏导与空法线。 */
                () => ({ point: [0, 0, 0], du: [0, 0, 0], dv: [0, 0, 0], normal: null }),
            project:
                /** 占位曲面的投影函数：始终返回 null。 */
                () => null
        };
    }

    /**
     * 对有限的二维曲线做全参数域自适应采样；参数域无效或过长时返回 null。
     * @param curve2d 二维曲线解析结果。
     * @param context 错误信息中的操作上下文。
     */
    private sampleFull2DCurve(curve2d: Curve2DResolution, context: string): Vec2[] | null {
        const [t0, t1] = curve2d.domain;
        const span = t1 - t0;
        if (!(span > 1e-12) || span > 1e7) return null;
        const points = sampleEvaluatedCurve(
            (t: number) => curve2d.evaluate(t),
            t0, t1, span,
            { maxSegments: Math.max(64, this.tessellation.curveMaxSegments), tolerance: span * 1e-4 }
        ).map(p => [p[0], p[1]] as Vec2);
        if (points.length < 2) return null;
        const first = points[0], last = points[points.length - 1];
        if (Math.hypot(first[0] - last[0], first[1] - last[1]) <= 1e-8 * Math.max(1, span)) points.pop();
        return points.length >= 3 ? points : null;
    }

    /**
     * 从 PCURVE（含嵌套 PCURVE）采样二维边界点，必要时回退到参考曲线投影或 3D 曲线采样。
     * @param pcurveId PCURVE 实体编号。
     * @param referenceCurveId 关联的参考曲线实体编号（可选）。
     * @param basis 所属曲面求值器。
     * @param context 错误信息中的操作上下文。
     * @param depth 递归包装深度（限制为 10 层）。
     */
    private samplePcurveBoundaryUv(
        pcurveId: number,
        referenceCurveId: number | undefined,
        basis: StepSurfaceEvaluator,
        context: string,
        depth: number
    ): Vec2[] | null {
        if (depth > 10) return null;
        const pcArgs = this.doc.getPartArgs(pcurveId, "PCURVE");
        if (!pcArgs) return null;
        const pcBase = typeof pcArgs[0] === "string" ? 1 : 0;
        const curve2dId = asRefId(pcArgs[pcBase + 1]) ?? referenceCurveId;
        if (curve2dId !== undefined && this.doc.entities.has(curve2dId)) {
            const curve2d = this.getCurve2DResolution(curve2dId, `#${context} PCURVE #${pcurveId}`);
            if (curve2d) {
                const refId = asRefId(pcArgs[pcBase + 1]);
                if (refId !== undefined && this.doc.entities.has(refId)) {
                    let ref3d: Curve3DResolution | null = null;
                    try { ref3d = this.getCurve3DEvaluator(refId, `#${pcurveId} PCURVE reference_to_curve`, depth + 1); } catch { ref3d = null; }
                    if (ref3d) {
                        const [a, b] = ref3d.curve.domain;
                        const span = b - a;
                        if (Number.isFinite(span) && span > 1e-12 && span < 1e7) {
                            const pA = ref3d.curve.evaluate(a);
                            const pB = ref3d.curve.evaluate(b);
                            const pM = ref3d.curve.evaluate((a + b) * 0.5);
                            const scale = Math.max(1, Math.hypot(...pA), Math.hypot(...pB));
                            const closed = distance3(pA, pB) <= 1e-6 * scale && distance3(pA, pM) > 1e-6 * scale;
                            if (closed) {
                                const samples = this.sampleFull2DCurve(curve2d, context);
                                if (samples) return samples;
                            } else {
                                const projA = this.projectToSurfaceUv(basis, pA, undefined);
                                const projB = this.projectToSurfaceUv(basis, pB, projA ? [projA.u, projA.v] : undefined);
                                if (projA && projB) {
                                    const sampled = this.samplePcurveEdge(
                                        curve2d,
                                        [projA.u, projA.v],
                                        [projB.u, projB.v],
                                        basis,
                                        context
                                    );
                                    if (sampled && sampled.points.length >= 2) return sampled.points;
                                }
                            }
                        }
                    }
                }
                let closedByDomain = false;
                {
                    const [a, b] = curve2d.domain;
                    const span = b - a;
                    if (Number.isFinite(span) && span > 1e-12 && span < 1e7) {
                        const p0 = curve2d.evaluate(a);
                        const p1 = curve2d.evaluate(b);
                        const pm = curve2d.evaluate((a + b) * 0.5);
                        const scale = Math.max(1, Math.hypot(p0[0], p0[1]), Math.hypot(p1[0], p1[1]));
                        closedByDomain = Math.hypot(p0[0] - p1[0], p0[1] - p1[1]) <= 1e-7 * scale &&
                            Math.hypot(p0[0] - pm[0], p0[1] - pm[1]) > 1e-7 * scale;
                    }
                }
                const closedCurveKind = closedByDomain || curve2d.kind === "CIRCLE" || curve2d.kind === "ELLIPSE" ||
                    curve2d.kind === "POLYLINE" || curve2d.kind.includes("SPLINE");
                if (closedCurveKind) {
                    const samples = this.sampleFull2DCurve(curve2d, context);
                    if (samples) return samples;
                }
            }
        }
        // 退化 pcurve 引用的是曲面而不是曲线；按空处理。
        this.warn(`#${context}: PCURVE #${pcurveId} 的 2D 曲线无法确定闭合参数范围，已跳过分段。`);
        return null;
    }

    /**
     * 采样三维边界曲线的点并投影为曲面参数域的 UV 序列。
     * @param curveId 三维边界曲线实体编号。
     * @param basis 所属曲面求值器。
     * @param context 错误信息中的操作上下文。
     * @param depth 当前递归深度。
     */
    private sample3DCurveBoundaryUv(
        curveId: number,
        basis: StepSurfaceEvaluator,
        context: string,
        depth: number
    ): Vec2[] | null {
        void depth;
        let resolved: Curve3DResolution | null = null;
        try {
            resolved = this.getCurve3DEvaluator(curveId, `#${context} 边界曲线 #${curveId}`, 0);
        } catch {
            return null;
        }
        if (!resolved) return null;
        const [a, b] = resolved.curve.domain;
        const span = b - a;
        if (!Number.isFinite(span) || !(span > 1e-12) || span > 1e7) return null;
        const points3d = sampleEvaluatedCurve(
            (t: number) => resolved!.curve.evaluate(t),
            a, b, Math.max(1, span),
            { maxSegments: Math.max(64, this.tessellation.curveMaxSegments), tolerance: Math.max(1e-7, span * 1e-4) }
        );
        const uv: Vec2[] = [];
        let prev: Vec2 | undefined;
        for (const p of points3d) {
            const projected = this.projectToSurfaceUv(basis, p, prev);
            if (!projected) return null;
            prev = [projected.u, projected.v];
            uv.push(prev);
        }
        if (uv.length >= 2) {
            const first = uv[0], last = uv[uv.length - 1];
            if (Math.hypot(first[0] - last[0], first[1] - last[1]) <= 1e-8) uv.pop();
        }
        return uv.length >= 3 ? uv : null;
    }

    /**
     * 采样边界曲线父实体（PCURVE/SURFACE_CURVE/SEAM_CURVE 等）在曲面上的 UV 点。
     * @param parentId 边界曲线父实体编号。
     * @param basisId 曲面实体编号。
     * @param basis 所属曲面求值器。
     * @param context 错误信息中的操作上下文。
     * @param depth 递归包装深度。
     */
    private sampleBoundaryCurveParentUv(
        parentId: number,
        basisId: number,
        basis: StepSurfaceEvaluator,
        context: string,
        depth: number
    ): Vec2[] | null {
        if (depth > 12) return null;
        if (this.doc.hasType(parentId, "PCURVE")) {
            const pcArgs = this.doc.getPartArgs(parentId, "PCURVE");
            const pcBase = pcArgs && typeof pcArgs[0] === "string" ? 1 : 0;
            return this.samplePcurveBoundaryUv(parentId, pcArgs ? asRefId(pcArgs[pcBase + 1]) : undefined, basis, context, depth + 1);
        }
        if (this.doc.hasType(parentId, "SURFACE_CURVE") || this.doc.hasType(parentId, "SEAM_CURVE")) {
            const pcurveId = this.findPcurveForSurface(parentId, basisId);
            if (pcurveId !== null) {
                const sampled = this.samplePcurveBoundaryUv(pcurveId, undefined, basis, context, depth + 1);
                if (sampled) return sampled;
            }
            const type = this.doc.hasType(parentId, "SEAM_CURVE") ? "SEAM_CURVE" : "SURFACE_CURVE";
            const args = this.doc.getPartArgs(parentId, type);
            const base = args && typeof args[0] === "string" ? 1 : 0;
            const basisCurveId = args ? asRefId(args[base + 1]) : undefined;
            if (basisCurveId !== undefined) return this.sample3DCurveBoundaryUv(basisCurveId, basis, context, depth + 1);
            return null;
        }
        if (
            this.doc.hasType(parentId, "BOUNDARY_CURVE") || this.doc.hasType(parentId, "OUTER_BOUNDARY_CURVE") ||
            this.doc.hasType(parentId, "COMPOSITE_CURVE_ON_SURFACE") || this.doc.hasType(parentId, "COMPOSITE_CURVE")
        ) {
            return this.sampleBoundaryCurveUv(parentId, basisId, basis, context, depth + 1);
        }
        // 直接二维曲线回退。
        try {
            const curve2d = this.getCurve2DResolution(parentId, `#${context} 边界曲线`);
            if (curve2d) {
                const samples = this.sampleFull2DCurve(curve2d, context);
                if (samples) return samples;
            }
        } catch { /* 继续落到三维分支 */ }
        return this.sample3DCurveBoundaryUv(parentId, basis, context, depth + 1);
    }

    /**
     * 采样 FACE_BOUND/BOUNDARY_CURVE 等边界实体的 UV 环顶点。
     * @param boundaryId 边界实体编号。
     * @param basisId 曲面实体编号。
     * @param basis 所属曲面求值器。
     * @param context 错误信息中的操作上下文。
     * @param depth 递归包装深度。
     */
    private sampleBoundaryCurveUv(
        boundaryId: number,
        basisId: number,
        basis: StepSurfaceEvaluator,
        context: string,
        depth: number
    ): Vec2[] | null {
        if (depth > 12) return null;
        const boundaryAllowed = new Set(["OUTER_BOUNDARY_CURVE", "BOUNDARY_CURVE", "COMPOSITE_CURVE_ON_SURFACE", "COMPOSITE_CURVE"]);
        const boundaryEntity = this.requireEntity(boundaryId, `#${boundaryId} 边界曲线`);
        let args: StepValue[] | undefined;
        for (const part of valueParts(boundaryEntity)) {
            if (!boundaryAllowed.has(part.type)) continue;
            if (!args || part.args.length > args.length) args = part.args;
        }
        if (!args) return null;
        // 定位 segments 列表（COMPOSITE_CURVE_SEGMENT 引用的数组）。
        let segmentsList: StepValue[] | undefined;
        for (let i = 0; i < args.length; i++) {
            const arr = asArray(args[i]);
            if (!arr || arr.length === 0) continue;
            const firstRef = asRefId(arr[0]);
            if (firstRef !== undefined && this.doc.hasEntity(firstRef) && this.doc.hasType(firstRef, "COMPOSITE_CURVE_SEGMENT")) {
                segmentsList = arr;
                break;
            }
            if (this.doc.hasType(boundaryId, "COMPOSITE_CURVE") && i === args.length - 2) {
                segmentsList = arr;
                break;
            }
        }
        if (!segmentsList || segmentsList.length === 0) return null;
        const collected: Vec2[] = [];
        for (let si = 0; si < segmentsList.length; si++) {
            const segId = this.requireRef(segmentsList[si], `#${boundaryId} 复合曲线分段[${si}]`);
            const segArgs = this.doc.getPartArgs(segId, "COMPOSITE_CURVE_SEGMENT");
            if (!segArgs) continue;
            const segBase = typeof segArgs[0] === "string" ? 1 : 0;
            const sameSense = stepBoolean(segArgs[segBase]) ?? true;
            const parentId = asRefId(segArgs[segBase + 1]);
            if (parentId === undefined) continue;
            let pts = this.sampleBoundaryCurveParentUv(parentId, basisId, basis, `boundary #${boundaryId}`, depth + 1);
            if (!pts) continue;
            if (!sameSense) pts = pts.slice().reverse();
            if (collected.length === 0) collected.push(...pts);
            else {
                const last = collected[collected.length - 1];
                if (Math.hypot(last[0] - pts[0][0], last[1] - pts[0][1]) <= 1e-7) collected.push(...pts.slice(1));
                else {
                    this.warn(`#${boundaryId} COMPOSITE_CURVE: 第 ${si} 段与前一段不连续，按当前顺序拼接。`);
                    collected.push(...pts);
                }
            }
        }
        if (collected.length > 1) {
            const first = collected[0], last = collected[collected.length - 1];
            if (Math.hypot(first[0] - last[0], first[1] - last[1]) <= 1e-7) collected.pop();
        }
        return collected.length >= 3 ? collected : null;
    }

    /**
     * 由 CURVE_BOUNDED_SURFACE 的边界曲线与 implicit_outer 标志构建固有裁剪环并确定外环。
     * @param surfaceId 曲面实体编号。
     * @param basisId 基曲面实体编号。
     * @param basis 基曲面求值器。
     * @param boundaries 边界曲线引用列表。
     * @param implicitOuter 是否隐式包含外环。
     * @param context 错误信息中的操作上下文。
     */
    private buildCurveBoundedTrimLoops(
        surfaceId: number,
        basisId: number,
        basis: StepSurfaceEvaluator,
        boundaries: StepValue[],
        implicitOuter: boolean,
        context: string
    ): ParametricTrimLoop[] {
        const sampled: Array<{ 
            /** 边界 UV 采样点列表。 */
            points: Vec2[]; 
            /** 是否显式声明为外环。 */
            explicitOuter: boolean; 
            /** 对应边界实体的编号。 */
            boundaryId: number }> = [];
        for (let i = 0; i < boundaries.length; i++) {
            const boundaryId = this.requireRef(boundaries[i], `#${surfaceId} CURVE_BOUNDED_SURFACE boundaries[${i}]`);
            const pts = this.sampleBoundaryCurveUv(boundaryId, basisId, basis, context, 0);
            if (!pts) {
                this.warn(`#${surfaceId} CURVE_BOUNDED_SURFACE: 边界曲线 #${boundaryId} 无法采样为参数域闭合环，已跳过。`);
                continue;
            }
            sampled.push({ points: pts, explicitOuter: this.doc.hasType(boundaryId, "OUTER_BOUNDARY_CURVE"), boundaryId });
        }
        if (sampled.length === 0) return [];
        const area =
            /**
             * 计算 UV 环的有向面积（逆时针为正）。
             * @param pts UV 环顶点序列。
             */
            (pts: Vec2[]): number => {
            let s = 0;
            for (let i = 0; i < pts.length; i++) {
                const a = pts[i], b = pts[(i + 1) % pts.length];
                s += a[0] * b[1] - b[0] * a[1];
            }
            return s * 0.5;
        };
        const trimLoops: ParametricTrimLoop[] = [];
        if (implicitOuter) {
            let uDomain = basis.uDomain;
            let vDomain = basis.vDomain;
            if (!uDomain || !vDomain) {
                let mnU = Infinity, mnV = Infinity, mxU = -Infinity, mxV = -Infinity;
                for (const loop of sampled) for (const p of loop.points) {
                    mnU = Math.min(mnU, p[0]); mxU = Math.max(mxU, p[0]);
                    mnV = Math.min(mnV, p[1]); mxV = Math.max(mxV, p[1]);
                }
                const padU = Math.max(1e-3, (mxU - mnU) * 0.05);
                const padV = Math.max(1e-3, (mxV - mnV) * 0.05);
                if (!uDomain && Number.isFinite(mnU)) uDomain = [mnU - padU, mxU + padU];
                if (!vDomain && Number.isFinite(mnV)) vDomain = [mnV - padV, mxV + padV];
            }
            if (uDomain && vDomain) {
                const [u0, u1] = uDomain;
                const [v0, v1] = vDomain;
                trimLoops.push({
                    points: [[u0, v0], [u1, v0], [u1, v1], [u0, v1]],
                    isOuter: true,
                    kind: "implicit"
                });
            } else {
                this.warn(`#${surfaceId} CURVE_BOUNDED_SURFACE: implicit_outer 需要有限参数域，但 basis surface 未提供 u/v 范围，无法构造外边界。`);
            }
            for (const loop of sampled) trimLoops.push({ points: loop.points, isOuter: false, kind: "inner" });
            return trimLoops;
        }
        let outerIndex = sampled.findIndex(s => s.explicitOuter);
        if (outerIndex < 0) {
            if (sampled.length === 1) outerIndex = 0;
            else {
                let best = -1;
                let bestPositiveArea = -Infinity;
                for (let i = 0; i < sampled.length; i++) {
                    const a = area(sampled[i].points);
                    if (a > 0 && a > bestPositiveArea) { best = i; bestPositiveArea = a; }
                }
                if (best < 0) {
                    let bestAbs = -1;
                    for (let i = 0; i < sampled.length; i++) {
                        const a = Math.abs(area(sampled[i].points));
                        if (a > bestAbs) { bestAbs = a; best = i; }
                    }
                }
                outerIndex = best;
            }
        }
        for (let i = 0; i < sampled.length; i++) {
            trimLoops.push({
                points: sampled[i].points,
                isOuter: i === outerIndex,
                kind: i === outerIndex ? "outer" : "inner"
            });
        }
        return trimLoops;
    }

    /**
     * 解析并缓存曲面的求值器；构建过程中检测到循环引用时抛出 StepError。
     * @param surfaceId 曲面实体编号。
     * @param context 错误信息中的操作上下文。
     */
    private getSurfaceEvaluator(surfaceId: number, context: string): StepSurfaceEvaluator | null {
        if (this.surfaceEvaluators.has(surfaceId)) return this.surfaceEvaluators.get(surfaceId)!;
        if (this.surfaceBuildStack.includes(surfaceId)) {
            throw new StepError(`STEP ${context}: 曲面 #${surfaceId} 存在循环引用。`, { entityId: surfaceId });
        }
        if (this.surfaceBuildStack.length > 32) {
            throw new StepError(`STEP ${context}: 曲面嵌套引用过深（>32）。`, { entityId: surfaceId });
        }
        this.surfaceBuildStack.push(surfaceId);
        try {
            const evaluator = this.buildSurfaceEvaluator(surfaceId, context);
            this.surfaceEvaluators.set(surfaceId, evaluator);
            return evaluator;
        } finally {
            this.surfaceBuildStack.pop();
        }
    }

    /**
     * 识别 STEP 曲面类型并构建对应求值器：平面、二次曲面、扫掠/旋转、NURBS、偏移、裁剪、副本、复合与曲线边界等。
     * @param surfaceId 曲面实体编号。
     * @param context 错误信息中的操作上下文。
     */
    private buildSurfaceEvaluator(surfaceId: number, context: string): StepSurfaceEvaluator | null {
        const entity = this.requireEntity(surfaceId, `#${surfaceId} surface`);
        const typeNames = this.doc.getTypeNames(surfaceId);
        const hasType =
            /**
             * 判断曲面实体是否包含指定类型分量。
             * @param name STEP 实体类型名。
             */
            (name: string): boolean => typeNames.includes(name);
        if (hasType("PLANE")) {
            const args = this.requirePartArgs(surfaceId, "PLANE", context);
            const placementId = this.requireRef(args[1], `#${surfaceId} PLANE position`);
            return createPlaneEvaluator(this.readPlacementBasis(placementId, `#${surfaceId} PLANE position`));
        }
        if (hasType("CYLINDRICAL_SURFACE")) {
            const args = this.requirePartArgs(surfaceId, "CYLINDRICAL_SURFACE", context);
            const placementId = this.requireRef(args[1], `#${surfaceId} CYLINDRICAL_SURFACE position`);
            const radius = asFiniteNumber(args[2], `#${surfaceId} CYLINDRICAL_SURFACE radius`);
            if (!(radius > 0)) return null;
            return createCylinderEvaluator(this.readPlacementBasis(placementId, `#${surfaceId} CYLINDRICAL_SURFACE position`), radius);
        }
        if (hasType("CONICAL_SURFACE")) {
            const args = this.requirePartArgs(surfaceId, "CONICAL_SURFACE", context);
            const placementId = this.requireRef(args[1], `#${surfaceId} CONICAL_SURFACE position`);
            const radius = asFiniteNumber(args[2], `#${surfaceId} CONICAL_SURFACE radius`);
            const semiAngle = asFiniteNumber(args[3], `#${surfaceId} CONICAL_SURFACE semi_angle`);
            if (!(radius >= 0) || !Number.isFinite(semiAngle) || Math.abs(semiAngle) >= Math.PI / 2 - 1e-9) return null;
            return createConeEvaluator(this.readPlacementBasis(placementId, `#${surfaceId} CONICAL_SURFACE position`), radius, semiAngle);
        }
        if (hasType("SPHERICAL_SURFACE")) {
            const args = this.requirePartArgs(surfaceId, "SPHERICAL_SURFACE", context);
            const placementId = this.requireRef(args[1], `#${surfaceId} SPHERICAL_SURFACE position`);
            const radius = asFiniteNumber(args[2], `#${surfaceId} SPHERICAL_SURFACE radius`);
            if (!(radius > 0)) return null;
            return createSphereEvaluator(this.readPlacementBasis(placementId, `#${surfaceId} SPHERICAL_SURFACE position`), radius);
        }
        if (hasType("TOROIDAL_SURFACE")) {
            const args = this.requirePartArgs(surfaceId, "TOROIDAL_SURFACE", context);
            const placementId = this.requireRef(args[1], `#${surfaceId} TOROIDAL_SURFACE position`);
            const major = asFiniteNumber(args[2], `#${surfaceId} TOROIDAL_SURFACE major_radius`);
            const minor = asFiniteNumber(args[3], `#${surfaceId} TOROIDAL_SURFACE minor_radius`);
            if (!(major > 0) || !(minor > 0)) return null;
            return createTorusEvaluator(this.readPlacementBasis(placementId, `#${surfaceId} TOROIDAL_SURFACE position`), major, minor);
        }
        if (hasType("SURFACE_OF_LINEAR_EXTRUSION")) {
            const args = this.requirePartArgs(surfaceId, "SURFACE_OF_LINEAR_EXTRUSION", context);
            const curveId = asRefId(args[1]);
            const dirId = asRefId(args[2]);
            if (curveId === undefined || dirId === undefined) return null;
            const resolved = this.getCurve3DEvaluator(curveId, `#${surfaceId} SURFACE_OF_LINEAR_EXTRUSION swept_curve`);
            if (!resolved) return null;
            const comps = this.readVectorComponents(dirId, `#${surfaceId} extrude_direction`, 3);
            const direction: Vec3 = [comps[0], comps[1], comps[2]];
            if (!(Math.hypot(direction[0], direction[1], direction[2]) > 1e-15)) return null;
            return createExtrusionEvaluator(resolved.curve, direction);
        }
        if (hasType("SURFACE_OF_REVOLUTION")) {
            const args = this.requirePartArgs(surfaceId, "SURFACE_OF_REVOLUTION", context);
            const curveId = asRefId(args[1]);
            const axisId = asRefId(args[2]);
            if (curveId === undefined || axisId === undefined) return null;
            const resolved = this.getCurve3DEvaluator(curveId, `#${surfaceId} SURFACE_OF_REVOLUTION swept_curve`);
            if (!resolved) return null;
            const axis = this.readAxisLine(axisId, `#${surfaceId} SURFACE_OF_REVOLUTION axis_position`);
            return createRevolutionEvaluator(resolved.curve, axis.origin, axis.direction);
        }
        if (hasType("OFFSET_SURFACE")) {
            const args = this.doc.getPartArgs(surfaceId, "OFFSET_SURFACE");
            if (!args || args.length < 3) return null;
            const named = typeof args[0] === "string";
            const basisId = asRefId(args[named ? 1 : 0]);
            const distanceValue = args[named ? 2 : 1];
            if (basisId === undefined) return null;
            const distance = asFiniteNumber(distanceValue, `#${surfaceId} OFFSET_SURFACE distance`);
            const selfIntersect = stepBoolean(args[named ? 3 : 2]);
            this.offsetSurfaceRecords.push({ surfaceId, basisSurfaceId: basisId, distance, selfIntersect: selfIntersect ?? null });
            const basis = this.getSurfaceEvaluator(basisId, `#${surfaceId} OFFSET_SURFACE basis_surface`);
            if (!basis) return null;
            return createOffsetSurfaceEvaluator(basis, distance);
        }
        if (hasType("RECTANGULAR_TRIMMED_SURFACE")) {
            const args = this.doc.getPartArgs(surfaceId, "RECTANGULAR_TRIMMED_SURFACE");
            if (!args || args.length < 7) return null;
            const named = typeof args[0] === "string";
            const base = named ? 1 : 0;
            const basisId = asRefId(args[base]);
            if (basisId === undefined) return null;
            const u1 = asFiniteNumber(args[base + 1], `#${surfaceId} RECTANGULAR_TRIMMED_SURFACE u1`);
            const u2 = asFiniteNumber(args[base + 2], `#${surfaceId} RECTANGULAR_TRIMMED_SURFACE u2`);
            const v1 = asFiniteNumber(args[base + 3], `#${surfaceId} RECTANGULAR_TRIMMED_SURFACE v1`);
            const v2 = asFiniteNumber(args[base + 4], `#${surfaceId} RECTANGULAR_TRIMMED_SURFACE v2`);
            const usense = stepBoolean(args[base + 5]);
            const vsense = stepBoolean(args[base + 6]);
            if (usense === undefined || vsense === undefined) return null;
            const basis = this.getSurfaceEvaluator(basisId, `#${surfaceId} RECTANGULAR_TRIMMED_SURFACE basis_surface`);
            if (!basis) return null;
            return createRectangularTrimmedSurfaceEvaluator(basis, u1, u2, v1, v2, usense, vsense);
        }
        if (hasType("SURFACE_REPLICA")) {
            const args = this.doc.getPartArgs(surfaceId, "SURFACE_REPLICA");
            if (!args || args.length < 2) return null;
            const named = typeof args[0] === "string";
            const parentId = asRefId(args[named ? 1 : 0]);
            const transformId = asRefId(args[named ? 2 : 1]);
            if (parentId === undefined || transformId === undefined) return null;
            const parent = this.getSurfaceEvaluator(parentId, `#${surfaceId} SURFACE_REPLICA parent_surface`);
            if (!parent) return null;
            const transformTypes = this.doc.getTypeNames(transformId);
            if (!transformTypes.some(t => t === "CARTESIAN_TRANSFORMATION_OPERATOR_3D" || t === "AXIS2_PLACEMENT_3D" ||
                t === "ITEM_DEFINED_TRANSFORMATION" || t === "CARTESIAN_TRANSFORMATION_OPERATOR")) {
                return null;
            }
            let matrix: Mat4;
            try {
                matrix = this.getPlacementMatrix(transformId);
            } catch {
                return null;
            }
            const inverse = invertMat4(matrix, `#${surfaceId} SURFACE_REPLICA transformation 求逆`);
            return createSurfaceReplicaEvaluator(parent, matrix, inverse);
        }
        if (hasType("RECTANGULAR_COMPOSITE_SURFACE")) {
            const args = this.doc.getPartArgs(surfaceId, "RECTANGULAR_COMPOSITE_SURFACE");
            if (!args) return null;
            const named = typeof args[0] === "string";
            const segmentsValue = args[named ? 1 : 0];
            const rows = asArray(segmentsValue);
            if (!rows || rows.length === 0) return null;
            const segments: RectangularCompositeSegment[][] = [];
            for (let iu = 0; iu < rows.length; iu++) {
                const row = asArray(rows[iu]);
                if (!row || row.length === 0) return null;
                const outRow: RectangularCompositeSegment[] = [];
                for (let iv = 0; iv < row.length; iv++) {
                    const segId = this.requireRef(row[iv], `#${surfaceId} RECTANGULAR_COMPOSITE_SURFACE segments[${iu}][${iv}]`);
                    outRow.push(this.readCompositeSurfaceSegment(segId, `#${surfaceId} 复合分段[${iu}][${iv}]`));
                }
                segments.push(outRow);
            }
            if (segments.some(row => row.some(seg => seg.surface.kind.startsWith("UNSUPPORTED_") || seg.surface.kind.startsWith("DEGENERATE_")))) {
                return null;
            }
            return createRectangularCompositeSurfaceEvaluator(segments);
        }
        if (hasType("CURVE_BOUNDED_SURFACE")) {
            const args = this.doc.getPartArgs(surfaceId, "CURVE_BOUNDED_SURFACE");
            if (!args) return null;
            const named = typeof args[0] === "string";
            const base = named ? 1 : 0;
            const basisId = asRefId(args[base]);
            const boundaries = asArray(args[base + 1]);
            const implicitOuter = stepBoolean(args[base + 2]) === true;
            if (basisId === undefined || !boundaries) return null;
            const basis = this.getSurfaceEvaluator(basisId, `#${surfaceId} CURVE_BOUNDED_SURFACE basis_surface`);
            if (!basis) return null;
            const trimLoops = this.buildCurveBoundedTrimLoops(surfaceId, basisId, basis, boundaries, implicitOuter, context);
            return createCurveBoundedSurfaceEvaluator(basis, trimLoops);
        }
        if (
            hasType("B_SPLINE_SURFACE") || hasType("B_SPLINE_SURFACE_WITH_KNOTS") ||
            hasType("BEZIER_SURFACE") || hasType("QUASI_UNIFORM_SURFACE") ||
            hasType("UNIFORM_SURFACE") || hasType("RATIONAL_B_SPLINE_SURFACE")
        ) {
            const data = this.readSplineSurfaceEntity(surfaceId, context);
            if (!data) return null;
            return createNurbsSurfaceEvaluator(data);
        }
        void entity;
        return null;
    }

    /**
     * 使用曲线求值器采样边曲线：对齐起止点，按 same_sense 与闭合性处理方向；返回采样点、是否近似与未解析曲线。
     * @param resolution 三维曲线解析结果。
     * @param sameSenseValue 边曲线 same_sense 参数值。
     * @param start 边的起点。
     * @param end 边的终点。
     */
    private sampleEdgeWithEvaluator(
        resolution: Curve3DResolution,
        sameSenseValue: StepValue | undefined,
        start: Vec3,
        end: Vec3
    ): CurveSample {
        const curve = resolution.curve;
        if (resolution.kind === "LINE") {
            return {
                points: [[start[0], start[1], start[2]], [end[0], end[1], end[2]]],
                approximated: false,
                unresolved: []
            };
        }
        const [t0, t1] = curve.domain;
        const scaleSamples: Vec3[] = [];
        for (let i = 0; i <= 16; i++) scaleSamples.push(curve.evaluate(t0 + ((t1 - t0) * i) / 16));
        let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
        for (const p of scaleSamples) {
            minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]);
            minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]);
            minZ = Math.min(minZ, p[2]); maxZ = Math.max(maxZ, p[2]);
        }
        const scale = Math.max(1e-9, Math.hypot(maxX - minX, maxY - minY, maxZ - minZ));
        const endpointTol = scale * 1e-4;
        const p0 = curve.evaluate(t0);
        const p1 = curve.evaluate(t1);
        const closedCurve = distance3(p0, p1) <= endpointTol;
        const closedEdge = distance3(start, end) <= endpointTol;
        const maxSegments = this.tessellation.curveMaxSegments;
        const tolerance = Math.max(scale * Math.min(0.01, Math.max(1e-6, this.tessellation.chordTolerance * 4)), 1e-10);
        let points: Vec3[];
        if (closedEdge && closedCurve) {
            const sampled = sampleEvaluatedCurve((t: number) => curve.evaluate(t), t0, t1, scale, { maxSegments, tolerance });
            points = sampled.map(p => [p[0], p[1], p[2]] as Vec3);
            const sameSense = stepBoolean(sameSenseValue);
            if (sameSense === false) points.reverse();
        } else if (distance3(p0, start) <= endpointTol && distance3(p1, end) <= endpointTol) {
            const sampled = sampleEvaluatedCurve((t: number) => curve.evaluate(t), t0, t1, scale, { maxSegments, tolerance });
            points = sampled.map(p => [p[0], p[1], p[2]] as Vec3);
        } else if (distance3(p0, end) <= endpointTol && distance3(p1, start) <= endpointTol) {
            const sampled = sampleEvaluatedCurve((t: number) => curve.evaluate(t), t0, t1, scale, { maxSegments, tolerance });
            points = sampled.map(p => [p[0], p[1], p[2]] as Vec3).reverse();
        } else {
            const nearestStart = this.nearestEvaluatorParameter(curve, start);
            const nearestEnd = this.nearestEvaluatorParameter(curve, end);
            const lo = Math.min(nearestStart.t, nearestEnd.t);
            const hi = Math.max(nearestStart.t, nearestEnd.t);
            const sampled = sampleEvaluatedCurve((t: number) => curve.evaluate(t), lo, hi, scale, { maxSegments, tolerance });
            points = sampled.map(p => [p[0], p[1], p[2]] as Vec3);
            if (nearestStart.t > nearestEnd.t) points.reverse();
        }
        if (points.length === 0) points = [[start[0], start[1], start[2]], [end[0], end[1], end[2]]];
        points[0] = [start[0], start[1], start[2]];
        if (distance3(points[points.length - 1], end) > 1e-12) {
            points.push([end[0], end[1], end[2]]);
        } else {
            points[points.length - 1] = [end[0], end[1], end[2]];
        }
        if (points.length < 2) points = [[start[0], start[1], start[2]], [end[0], end[1], end[2]]];
        return { points, approximated: true, unresolved: [] };
    }

    /**
     * 在二维参数曲线上按起止 UV 提示采样边界点（参数域曲线），返回 UV 点序列与近似容差。
     * @param curve2d 二维曲线解析结果。
     * @param uvStartHint 起点附近的 UV 提示。
     * @param uvEndHint 终点附近的 UV 提示。
     * @param surface 所属曲面求值器。
     * @param context 错误信息中的操作上下文。
     */
    private samplePcurveEdge(
        curve2d: Curve2DResolution,
        uvStartHint: Vec2,
        uvEndHint: Vec2,
        surface: StepSurfaceEvaluator,
        context: string
    ): { 
        /** 二维边采样点列表。 */
        points: Vec2[]; 
        /** 近似采样的弦高容差。 */
        approxTolerance: number } | null {
        const [t0, t1] = curve2d.domain;
        const nearestParam =
            /**
             * 求二维参数曲线上距给定 UV 点最近的参数（优先 nearest，否则粗网格搜索）。
             * @param point 目标 UV 点。
             * @param hint 初始参数提示。
             */
            (point: Vec2, hint: number): number => {
            if (curve2d.nearest) return curve2d.nearest(point, hint).t;
            const dist =
                /**
                 * 计算参数 t 处二维曲线点到目标 UV 点的距离。
                 * @param t 曲线参数。
                 */
                (t: number): number => {
                const q = curve2d.evaluate(t);
                return Math.hypot(q[0] - point[0], q[1] - point[1]);
            };
            let bestT = clampNumber(hint, t0, t1);
            let best = dist(bestT);
            const grid = 64;
            for (let i = 0; i <= grid; i++) {
                const t = t0 + ((t1 - t0) * i) / grid;
                const d = dist(t);
                if (d < best) { best = d; bestT = t; }
            }
            let low = Math.max(t0, bestT - (t1 - t0) / grid);
            let high = Math.min(t1, bestT + (t1 - t0) / grid);
            const phi = (Math.sqrt(5) - 1) / 2;
            let c = high - phi * (high - low), d = low + phi * (high - low);
            let fc = dist(c), fd = dist(d);
            for (let it = 0; it < 24; it++) {
                if (fc < fd) { high = d; d = c; fd = fc; c = high - phi * (high - low); fc = dist(c); }
                else { low = c; c = d; fc = fd; d = low + phi * (high - low); fd = dist(d); }
            }
            return clampNumber((low + high) * 0.5, t0, t1);
        };
        const tS = nearestParam(uvStartHint, t0);
        const tE = nearestParam(uvEndHint, t1);
        const lo = Math.min(tS, tE);
        const hi = Math.max(tS, tE);
        if (!(hi - lo > 1e-14)) return null;
        // 参数域弦高容差由二维跨度推导；二维曲线在密集采样下足够平滑。
        const maxSegments = this.tessellation.curveMaxSegments;
        let pts = sampleEvaluatedCurve((t: number) => curve2d.evaluate(t), lo, hi, Math.max(1, hi - lo), {
            maxSegments,
            tolerance: Math.max(1e-9, (hi - lo) * 1e-3)
        });
        if (tS > tE) pts = pts.reverse();
        return { points: pts, approxTolerance: 0 };
    }

    /**
     * 将周期参数值展开到最接近 hint 的等价周期值。
     * @param value 周期参数值。
     * @param hint 参考参数值。
     * @param period 可选周期参数。
     */
    private unwrapPeriodicValue(value: number, hint: number, period: number | undefined): number {
        if (!period || !(period > 0)) return value;
        const half = period * 0.5;
        const diff = value - hint;
        if (diff > half) return value - Math.ceil((diff - half) / period) * period;
        if (diff < -half) return value + Math.ceil((-diff - half) / period) * period;
        return value;
    }

    /**
     * 将三维点投影到曲面参数域，按提示展开周期参数并取最小残差；无投影时返回 null。
     * @param surface 曲面求值器。
     * @param point 待投影的三维点。
     * @param hint 可选的 UV 参数提示。
     */
    private projectToSurfaceUv(
        surface: StepSurfaceEvaluator,
        point: Vec3,
        hint: Vec2 | undefined
    ): { 
        /** 投影得到的 u 参数。 */
        u: number; 
        /** 投影得到的 v 参数。 */
        v: number; 
        /** 投影残差。 */
        residual: number } | null {
        const projected = surface.project(point, hint?.[0], hint?.[1]);
        if (!projected) return null;
        let u = projected.u;
        let v = projected.v;
        if (hint) {
            u = this.unwrapPeriodicValue(u, hint[0], surface.uPeriodic);
            v = this.unwrapPeriodicValue(v, hint[1], surface.vPeriodic);
        }
        const evalResult = surface.evaluate(u, v);
        const residual = Math.min(projected.residual, distance3(evalResult.point, point));
        return { u, v, residual };
    }

    /**
     * 在 SURFACE_CURVE/SEAM_CURVE 的关联曲线中查找属于指定曲面的有效 PCURVE 曲线编号。
     * @param edgeGeometryId 边几何（SURFACE_CURVE/SEAM_CURVE）实体编号。
     * @param surfaceId 目标曲面实体编号。
     */
    private findPcurveForSurface(edgeGeometryId: number, surfaceId: number): number | null {
        const hasSurfaceCurve = this.doc.hasType(edgeGeometryId, "SURFACE_CURVE");
        const hasSeamCurve = this.doc.hasType(edgeGeometryId, "SEAM_CURVE");
        if (!hasSurfaceCurve && !hasSeamCurve) return null;
        const partType = hasSeamCurve ? "SEAM_CURVE" : "SURFACE_CURVE";
        const args = this.doc.getPartArgs(edgeGeometryId, partType);
        if (!args || args.length < 3) return null;
        const assoc = asArray(args[2]);
        if (!assoc) return null;
        for (const item of assoc) {
            const refId = asRefId(item);
            if (refId === undefined) continue;
            const pcArgs = this.doc.getPartArgs(refId, "PCURVE");
            if (!pcArgs || pcArgs.length < 3) continue;
            if (asRefId(pcArgs[1]) !== surfaceId) continue;
            const curveId = asRefId(pcArgs[2]);
            if (curveId === undefined) continue;
            if (!this.doc.entities.has(curveId)) continue;
            // 退化 pcurve 引用的是曲面而不是二维曲线。
            const curveTypes = this.doc.getTypeNames(curveId);
            if (curveTypes.includes("SURFACE") || curveTypes.some(t => t.endsWith("_SURFACE"))) continue;
            return curveId;
        }
        return null;
    }

    /**
     * 读取 EDGE_CURVE 的起止顶点坐标及参数列表。
     * @param edgeId EDGE_CURVE 实体编号。
     * @param context 错误信息中的操作上下文。
     */
    private readEdgeEndpoints(edgeId: number, context: string): { 
        /** 边起点坐标。 */
        start: Vec3; 
        /** 边终点坐标。 */
        end: Vec3; 
        /** EDGE_CURVE 的原始参数列表。 */
        args: StepValue[] } {
        const args = this.requirePartArgs(edgeId, "EDGE_CURVE", context);
        const startVertex = this.requireRef(args[1], `#${edgeId} EDGE_CURVE edge_start`);
        const endVertex = this.requireRef(args[2], `#${edgeId} EDGE_CURVE edge_end`);
        const start = this.readVertexPoint(startVertex, `#${edgeId} EDGE_CURVE edge_start`);
        const end = this.readVertexPoint(endVertex, `#${edgeId} EDGE_CURVE edge_end`);
        return { start, end, args };
    }

    /**
     * 将边界点投影到曲面 UV：残差超出容差且启用修复时执行全局重投影并累计修复次数。
     * @param surface 曲面求值器。
     * @param point 待投影的三维边界点。
     * @param hint 可选的 UV 提示。
     */
    private projectBoundaryPoint(
        surface: StepSurfaceEvaluator,
        point: Vec3,
        hint: Vec2 | undefined
    ): { 
        /** 吸附后的 u 参数。 */
        u: number; 
        /** 吸附后的 v 参数。 */
        v: number; 
        /** 投影残差。 */
        residual: number; 
        /** 是否触发了 off-surface 修复。 */
        repaired: boolean } | null {
        const primary = this.projectToSurfaceUv(surface, point, hint);
        if (!primary) return null;
        const scale = Math.max(1, Math.hypot(point[0], point[1], point[2]));
        const tolerance = Math.max(1e-6, this.tessellation.boundaryTolerance * scale);
        if (primary.residual <= tolerance) {
            return { u: primary.u, v: primary.v, residual: primary.residual, repaired: false };
        }
        if (!this.tessellation.repairOffSurfaceBoundaries) {
            return { u: primary.u, v: primary.v, residual: primary.residual, repaired: false };
        }
        // 稳健的全局投影重试（避开局部最小值的提示），然后把投影得到的 UV 作为
        // 声明曲面上的吸附修复接受。
        let best = primary;
        const global = surface.project(point);
        if (global && Number.isFinite(global.u) && Number.isFinite(global.v)) {
            let u = global.u, v = global.v;
            if (hint) {
                u = this.unwrapPeriodicValue(u, hint[0], surface.uPeriodic);
                v = this.unwrapPeriodicValue(v, hint[1], surface.vPeriodic);
            }
            const residual = Math.min(global.residual, distance3(surface.evaluate(u, v).point, point));
            if (residual < best.residual || best.residual > tolerance) {
                best = { u, v, residual };
            }
        }
        if (!Number.isFinite(best.u) || !Number.isFinite(best.v)) return null;
        this.boundaryProjectionRepairs++;
        return { u: best.u, v: best.v, residual: best.residual, repaired: true };
    }

    /**
     * 用 8×8 网格估算参数矩形的三维曲面面积。
     * @param surface 曲面求值器。
     * @param u0 u 下限。
     * @param u1 u 上限。
     * @param v0 v 下限。
     * @param v1 v 上限。
     */
    private estimateParametricRectArea(
        surface: StepSurfaceEvaluator,
        u0: number, u1: number, v0: number, v1: number
    ): number {
        if (!(u1 > u0) || !(v1 > v0)) return 0;
        const nu = 8, nv = 8;
        const grid: Vec3[][] = [];
        for (let i = 0; i <= nu; i++) {
            const row: Vec3[] = [];
            for (let j = 0; j <= nv; j++) {
                row.push(surface.evaluate(u0 + ((u1 - u0) * i) / nu, v0 + ((v1 - v0) * j) / nv).point);
            }
            grid.push(row);
        }
        let area = 0;
        const triArea =
            /**
             * 计算三维三角形的面积。
             * @param a 第一个顶点。
             * @param b 第二个顶点。
             * @param c 第三个顶点。
             */
            (a: Vec3, b: Vec3, c: Vec3): number =>
            0.5 * length3(cross3(sub3(b, a), sub3(c, a)));
        for (let i = 0; i < nu; i++) {
            for (let j = 0; j < nv; j++) {
                const p00 = grid[i][j], p10 = grid[i + 1][j], p11 = grid[i + 1][j + 1], p01 = grid[i][j + 1];
                area += triArea(p00, p10, p11) + triArea(p00, p11, p01);
            }
        }
        return area;
    }

    /**
     * 当面无有效 UV 环、只有闭合等参数环（如球面纬线圈）时，按 closedLoopSide 推断参数域矩形裁剪环；无法推断时返回 null。
     * @param loops 已解析的 UV 环列表。
     * @param surface 曲面求值器。
     * @param facePositive 面的法线是否与曲面自然法线同向。
     * @param faceId 面实体编号。
     */
    private inferClosedIsoLoops(
        loops: UvLoopResult[],
        surface: StepSurfaceEvaluator,
        facePositive: boolean,
        faceId: number
    ): UvLoopResult[] | null {
        if (loops.length === 0) return null;
        type IsoInfo = { 
            /** 等参数 UV 环。 */
            loop: UvLoopResult; 
            /** 该闭合环对应的参数轴（u 或 v）。 */
            axis: "u" | "v"; 
            /** 该环的固定参数值。 */
            coord: number; 
            /** 周期参数域的起始值。 */
            fullStart: number };
        const isoInfos: IsoInfo[] = [];
        for (const loop of loops) {
            const pts = loop.points;
            if (pts.length < 3) continue;
            let minU = Infinity, minV = Infinity, maxU = -Infinity, maxV = -Infinity;
            for (const p of pts) {
                minU = Math.min(minU, p[0]); maxU = Math.max(maxU, p[0]);
                minV = Math.min(minV, p[1]); maxV = Math.max(maxV, p[1]);
            }
            const uSpan = maxU - minU, vSpan = maxV - minV;
            const area = Math.abs(signedArea2D(pts));
            const extentScale = Math.max(1, Math.abs(minU), Math.abs(maxU), Math.abs(minV), Math.abs(maxV));
            const tiny = Math.max(1e-7, extentScale * 1e-5);
            let info: IsoInfo | null = null;
            if (surface.uPeriodic && surface.uPeriodic > 0 &&
                Math.abs(uSpan - surface.uPeriodic) <= surface.uPeriodic * 0.03 && vSpan <= tiny) {
                info = { loop, axis: "u", coord: (minV + maxV) * 0.5, fullStart: minU };
            } else if (surface.vPeriodic && surface.vPeriodic > 0 &&
                Math.abs(vSpan - surface.vPeriodic) <= surface.vPeriodic * 0.03 && uSpan <= tiny) {
                info = { loop, axis: "v", coord: (minU + maxU) * 0.5, fullStart: minV };
            }
            if (info) {
                isoInfos.push(info);
            } else if (area > Math.max(1e-10, extentScale * extentScale * 1e-9)) {
                // 存在真正的二维区域；闭合轮廓推断不得改写它。
                return null;
            }
        }
        if (isoInfos.length === 0) return null;
        const axis = isoInfos[0].axis;
        if (isoInfos.some(i => i.axis !== axis)) return null;
        // 唯一的等参数坐标。
        const coordTol = 1e-6 * Math.max(1, Math.abs(isoInfos[0].coord));
        const sorted = isoInfos.slice().sort((a, b) => a.coord - b.coord);
        const coords: number[] = [];
        for (const info of sorted) {
            if (coords.length === 0 || Math.abs(info.coord - coords[coords.length - 1]) > coordTol) coords.push(info.coord);
        }
        const period = axis === "u" ? surface.uPeriodic! : surface.vPeriodic!;
        const fullStart = isoInfos[0].fullStart;
        const fullEnd = fullStart + period;
        let low: number, high: number;
        if (coords.length >= 2) {
            low = coords[0];
            high = coords[coords.length - 1];
            if (coords.length > 2) {
                this.warn(`#${faceId} 闭合等参数 UV 轮廓推断：发现 ${coords.length} 个同轴闭合轮廓，按最外两道轮廓填充参数带。`);
            }
        } else {
            const coord = coords[0];
            let domain: [number, number] | null = null;
            if (axis === "u") {
                if (surface.vDomain) domain = [surface.vDomain[0], surface.vDomain[1]];
                else if (surface.kind === "SPHERICAL_SURFACE") domain = [-Math.PI / 2, Math.PI / 2];
                else if (surface.vPeriodic) domain = [coord - surface.vPeriodic / 2, coord + surface.vPeriodic / 2];
            } else {
                if (surface.uDomain) domain = [surface.uDomain[0], surface.uDomain[1]];
                else if (surface.uPeriodic) domain = [coord - surface.uPeriodic / 2, coord + surface.uPeriodic / 2];
            }
            if (!domain) return null;
            const d0 = Math.min(domain[0], domain[1]);
            const d1 = Math.max(domain[0], domain[1]);
            if (!(d1 - d0 > 1e-12)) return null;
            const c = clampNumber(coord, d0, d1);
            const lowCandidate: [number, number] = [d0, c];
            const highCandidate: [number, number] = [c, d1];
            const policy = this.tessellation.closedLoopSide;
            let chooseHigh: boolean;
            const areaLow =
                /** 估算当前候选低端参数矩形对应的曲面面积，用于选择闭合等参数环的内侧。 */
                () => axis === "u"
                ? this.estimateParametricRectArea(surface, fullStart, fullEnd, lowCandidate[0], lowCandidate[1])
                : this.estimateParametricRectArea(surface, lowCandidate[0], lowCandidate[1], fullStart, fullEnd);
            const areaHigh =
                /** 估算当前候选高端参数矩形对应的曲面面积，用于选择闭合等参数环的内侧。 */
                () => axis === "u"
                ? this.estimateParametricRectArea(surface, fullStart, fullEnd, highCandidate[0], highCandidate[1])
                : this.estimateParametricRectArea(surface, highCandidate[0], highCandidate[1], fullStart, fullEnd);
            if (policy === "positive") chooseHigh = true;
            else if (policy === "negative") chooseHigh = false;
            else if (policy === "small") chooseHigh = areaHigh() < areaLow();
            else if (policy === "large") chooseHigh = areaHigh() > areaLow();
            else {
                // 默认推断：边界方向 + 面法线（n_face × tangent 指向填充侧）。
                const loopPts = isoInfos[0].loop.points;
                let tuv: Vec2 = [0, 0];
                for (let i = 1; i < loopPts.length; i++) {
                    const dx = loopPts[i][0] - loopPts[0][0];
                    const dy = loopPts[i][1] - loopPts[0][1];
                    if (Math.hypot(dx, dy) > 1e-10) {
                        const len = Math.hypot(dx, dy);
                        tuv = [dx / len, dy / len];
                        break;
                    }
                }
                const sampleUv = loopPts[Math.floor(loopPts.length / 4)] ?? loopPts[0];
                const e = surface.evaluate(sampleUv[0], sampleUv[1]);
                const n: Vec3 | null = e.normal
                    ? (facePositive ? e.normal : [-e.normal[0], -e.normal[1], -e.normal[2]] as Vec3)
                    : null;
                const T: Vec3 = [
                    e.du[0] * tuv[0] + e.dv[0] * tuv[1],
                    e.du[1] * tuv[0] + e.dv[1] * tuv[1],
                    e.du[2] * tuv[0] + e.dv[2] * tuv[1]
                ];
                const interior = n ? normalize3(cross3(n, T)) : null;
                if (interior) {
                    const eps = Math.min((d1 - d0) * 1e-3, 1e-3);
                    const probeUv: Vec2 = axis === "u" ? [sampleUv[0], sampleUv[1] + eps] : [sampleUv[0] + eps, sampleUv[1]];
                    const probe = surface.evaluate(probeUv[0], probeUv[1]).point;
                    const delta: Vec3 = [probe[0] - e.point[0], probe[1] - e.point[1], probe[2] - e.point[2]];
                    const towardHigh = delta[0] * interior[0] + delta[1] * interior[1] + delta[2] * interior[2];
                    if (Math.abs(towardHigh) > 1e-14) chooseHigh = towardHigh > 0;
                    else chooseHigh = areaHigh() <= areaLow();
                } else {
                    chooseHigh = areaHigh() <= areaLow();
                }
            }
            const chosen = chooseHigh ? highCandidate : lowCandidate;
            low = chosen[0]; high = chosen[1];
            if (!(high - low > 1e-12)) {
                const other = chooseHigh ? lowCandidate : highCandidate;
                low = other[0]; high = other[1];
            }
        }
        if (!(high - low > 1e-12) || !(fullEnd - fullStart > 1e-12)) return null;
        const rect: Vec2[] = axis === "u"
            ? [[fullStart, low], [fullEnd, low], [fullEnd, high], [fullStart, high]]
            : [[low, fullStart], [high, fullStart], [high, fullEnd], [low, fullEnd]];
        this.inferredClosedLoops++;
        this.warn(`#${faceId}: 检测到纯闭合等参数 UV 轮廓（${isoInfos.length} 条），按${this.tessellation.closedLoopSide === "infer" ? "边界方向/曲面法线" : ` closedLoopSide=${this.tessellation.closedLoopSide}`}推断填充参数域。`);
        return [{
            points: rect,
            isOuter: true,
            boundId: isoInfos[0].loop.boundId,
            loopId: isoInfos[0].loop.loopId,
            approximated: true,
            unresolved: [],
            offSurface: false
        }];
    }

    /**
     * 解析面的 UV 边界环（优先 PCURVE，其次 3D 边界投影），汇总未解析曲线、off-surface 残差与推断信息。
     * @param faceId 面实体编号。
     * @param boundsValue 面 bounds 参数。
     * @param surfaceId 曲面实体编号。
     * @param surface 曲面求值器。
     * @param facePositive 面的法线是否与曲面自然法线同向。
     */
    private getFaceUvLoops(
        faceId: number,
        boundsValue: StepValue | undefined,
        surfaceId: number,
        surface: StepSurfaceEvaluator,
        facePositive = true
    ): {
                /** 解析得到的 UV 环列表。 */
        loops: UvLoopResult[];
                /** 未解析的曲线边界列表。 */
        unresolved: UnresolvedCurveBoundary[];
                /** 是否有边界偏离曲面。 */
        offSurface: boolean;
                /** 偏离曲面的原因。 */
        offSurfaceReason?: string;
    } {
        const bounds = asArray(boundsValue);
        const loops: UvLoopResult[] = [];
        const unresolved: UnresolvedCurveBoundary[] = [];
        if (!bounds || bounds.length === 0) {
            if (surface.trimLoops && surface.trimLoops.length > 0) {
                for (let i = 0; i < surface.trimLoops.length; i++) {
                    const trim = surface.trimLoops[i];
                    if (!trim.points || trim.points.length < 3) continue;
                    loops.push({
                        points: trim.points.map(p => [p[0], p[1]] as Vec2),
                        isOuter: trim.isOuter === true,
                        boundId: -1 - i,
                        loopId: -1 - i,
                        approximated: true,
                        unresolved: [],
                        offSurface: false
                    });
                }
            }
            return { loops, unresolved, offSurface: false };
        }
        let offSurface = false;
        let offSurfaceReason: string | undefined;
        for (const boundValue of bounds) {
            const boundId = this.requireRef(boundValue, `#${faceId} FACE_SURFACE bounds`);
            this.requireEntity(boundId, `#${faceId} FACE_SURFACE bounds`);
            const boundType = this.doc.hasType(boundId, "FACE_OUTER_BOUND") ? "FACE_OUTER_BOUND" : "FACE_BOUND";
            const boundArgs = this.doc.getPartArgs(boundId, boundType) ?? this.doc.getPartArgs(boundId, "FACE_BOUND");
            if (!boundArgs || boundArgs.length < 3) {
                this.addLimitation({
                    entityId: boundId,
                    type: "UNSUPPORTED_FACE_BOUND",
                    reason: `#${faceId} 的边界 #${boundId} 不是有效 FACE_BOUND/FACE_OUTER_BOUND，已跳过。`
                }, false);
                continue;
            }
            const loopId = asRefId(boundArgs[1]);
            const orientation = stepBoolean(boundArgs[2]);
            if (loopId === undefined || orientation === undefined) {
                this.addLimitation({
                    entityId: boundId,
                    type: "UNSUPPORTED_FACE_BOUND",
                    reason: `#${faceId} 的边界 #${boundId} 缺少 loop 引用或 orientation 布尔值，已跳过。`
                }, false);
                continue;
            }
            if (!this.doc.entities.has(loopId) ||
                (!this.doc.hasType(loopId, "POLY_LOOP") && !this.doc.hasType(loopId, "EDGE_LOOP"))) {
                this.addLimitation({
                    entityId: loopId,
                    type: "UNSUPPORTED_LOOP",
                    itemType: this.doc.getTypeNames(loopId).join("+") || "UNKNOWN",
                    reason: `#${faceId} 的边界 #${boundId} 引用了不支持的 loop #${loopId}，已跳过该环。`
                }, false);
                continue;
            }
            const isOuter = boundType === "FACE_OUTER_BOUND";
            let uvPoints: Vec2[] = [];
            let approximated = false;
            const loopUnresolved: UnresolvedCurveBoundary[] = [];
            let loopOffSurface = false;
            if (this.doc.hasType(loopId, "POLY_LOOP")) {
                const loopArgs = this.requirePartArgs(loopId, "POLY_LOOP", `#${faceId} bound #${boundId}`);
                const polygon = asArray(loopArgs[1]);
                if (!polygon) throw new StepError(`STEP #${loopId} POLY_LOOP: polygon 必须为 CARTESIAN_POINT 列表。`, { entityId: loopId });
                const pts3d: Vec3[] = polygon.map((v, i) => {
                    const pid = this.requireRef(v, `#${loopId} POLY_LOOP polygon[${i}]`);
                    return this.readCartesianPoint(pid, `#${loopId} POLY_LOOP polygon[${i}]`);
                });
                let prev: Vec2 | undefined;
                for (const p of pts3d) {
                    const proj = this.projectBoundaryPoint(surface, p, prev);
                    if (!proj) {
                        loopOffSurface = true;
                        offSurfaceReason = `边界点无法投影到 ${surface.kind} 参数域`;
                        break;
                    }
                    const tol = Math.max(1e-6, this.tessellation.boundaryTolerance * Math.max(1, Math.hypot(...p)));
                    if (!proj.repaired && proj.residual > tol) {
                        loopOffSurface = true;
                        offSurfaceReason = `边界点 #${p.join(",")} 不在 ${surface.kind} 曲面上（偏差 ${proj.residual.toExponential(2)}）`;
                        break;
                    }
                    prev = [proj.u, proj.v];
                    uvPoints.push(prev);
                }
            } else {
                const loopArgs = this.requirePartArgs(loopId, "EDGE_LOOP", `#${faceId} bound #${boundId}`);
                const edgeList = asArray(loopArgs[1]);
                if (!edgeList) throw new StepError(`STEP #${loopId} EDGE_LOOP: edge_list 必须为 ORIENTED_EDGE 列表。`, { entityId: loopId });
                const edgeRecords: UvEdgeRecord[] = [];
                let hint: Vec2 | undefined;
                for (let ei = 0; ei < edgeList.length; ei++) {
                    const orientedId = this.requireRef(edgeList[ei], `#${loopId} EDGE_LOOP edge_list[${ei}]`);
                    const orientedArgs = this.requirePartArgs(orientedId, "ORIENTED_EDGE", `#${loopId} oriented_edge[${ei}]`);
                    const edgeElement = this.requireRef(orientedArgs[3], `#${orientedId} ORIENTED_EDGE edge_element`);
                    const edgeOrientation = this.requireBool(orientedArgs[4], `#${orientedId} ORIENTED_EDGE orientation`);
                    const { start, end, args: edgeArgs } = this.readEdgeEndpoints(edgeElement, `#${loopId} edge[${ei}]`);
                    const geometryValue = edgeArgs[3];
                    let edgeUv: Vec2[] | null = null;
                    let edge3d: Vec3[] | null = null;
                    let pcurveUsed = false;
                    if (isStepRef(geometryValue)) {
                        const geometryId = geometryValue.id;
                        const pcurveId = this.findPcurveForSurface(geometryId, surfaceId);
                        if (pcurveId !== null) {
                            const curve2d = this.getCurve2DResolution(pcurveId, `#${faceId} PCURVE #${pcurveId}`);
                            const closedEdge = distance3(start, end) <= 1e-5 * Math.max(1, Math.hypot(...start), Math.hypot(...end));
                            if (curve2d && !closedEdge) {
                                // 将边的起点/终点投影到曲面；以起点作为终点投影的初始提示。
                                const startProj = this.projectToSurfaceUv(surface, start, hint);
                                const endProj = this.projectToSurfaceUv(
                                    surface,
                                    end,
                                    startProj ? [startProj.u, startProj.v] : hint
                                );
                                if (startProj && endProj) {
                                    const sampled = this.samplePcurveEdge(
                                        curve2d,
                                        [startProj.u, startProj.v],
                                        [endProj.u, endProj.v],
                                        surface,
                                        `#${faceId} PCURVE #${pcurveId}`
                                    );
                                    if (sampled && sampled.points.length >= 2) {
                                        edgeUv = sampled.points.map(p => [p[0], p[1]] as Vec2);
                                        pcurveUsed = true;
                                        approximated = true;
                                        // 按采样顺序相对上一个提示展开周期 u/v。
                                        let prevUv = edgeUv[0];
                                        if (hint) {
                                            const shiftU = this.unwrapPeriodicValue(prevUv[0], hint[0], surface.uPeriodic) - prevUv[0];
                                            const shiftV = this.unwrapPeriodicValue(prevUv[1], hint[1], surface.vPeriodic) - prevUv[1];
                                            if (shiftU !== 0 || shiftV !== 0) {
                                                edgeUv = edgeUv.map(p => [p[0] + shiftU, p[1] + shiftV] as Vec2);
                                                prevUv = edgeUv[0];
                                            }
                                        }
                                        for (let k = 1; k < edgeUv.length; k++) {
                                            const u = this.unwrapPeriodicValue(edgeUv[k][0], prevUv[0], surface.uPeriodic);
                                            const v = this.unwrapPeriodicValue(edgeUv[k][1], prevUv[1], surface.vPeriodic);
                                            edgeUv[k] = [u, v];
                                            prevUv = [u, v];
                                        }
                                    }
                                }
                            }
                        }
                    }
                    if (!pcurveUsed || edgeUv === null) {
                        const sample = this.readEdgeCurvePoints(edgeElement, edgeOrientation, `#${loopId} edge[${ei}]`);
                        if (sample.approximated) approximated = true;
                        if (sample.unresolved.length > 0) loopUnresolved.push(...sample.unresolved);
                        edge3d = sample.points;
                        edgeUv = [];
                        let prev = hint;
                        for (const p of edge3d) {
                            const proj = this.projectBoundaryPoint(surface, p, prev);
                            if (!proj) {
                                loopOffSurface = true;
                                offSurfaceReason = `边 #${edgeElement} 上的点无法投影到 ${surface.kind} 参数域`;
                                break;
                            }
                            const tol = Math.max(1e-6, this.tessellation.boundaryTolerance * Math.max(1, Math.hypot(p[0], p[1], p[2])));
                            if (!proj.repaired && proj.residual > tol) {
                                loopOffSurface = true;
                                offSurfaceReason = `边 #${edgeElement} 未位于 ${surface.kind} 曲面上（投影偏差 ${proj.residual.toExponential(2)}）`;
                                break;
                            }
                            prev = [proj.u, proj.v];
                            edgeUv.push(prev);
                        }
                    } else {
                        // pcurve 边：应用 oriented edge 的方向。
                        if (!edgeOrientation) edgeUv = edgeUv.slice().reverse();
                        edge3d = edgeUv.map(uv => surface.evaluate(uv[0], uv[1]).point);
                    }
                    if (loopOffSurface) {
                        uvPoints = [];
                        break;
                    }
                    if (!edgeUv || edgeUv.length === 0) continue;
                    if (loopUnresolved.length > 0 && edgeUv.length < 2) continue;
                    // 保留每条边的起点（即使它在 UV 中与前一条边的终点重合），
                    // 以便后续周期接缝移动时能移动每条边自己的边界角点；
                    // 连续重复点会在参数域清理阶段移除。
                    const recordUvStart = uvPoints.length;
                    uvPoints.push(...edgeUv);
                    hint = uvPoints[uvPoints.length - 1];
                    if (edge3d && edge3d.length >= 2) {
                        edgeRecords.push({
                            uvStart: recordUvStart,
                            uvEnd: uvPoints.length - 1,
                            first3d: edge3d[0],
                            last3d: edge3d[edge3d.length - 1]
                        });
                    }
                }
                if (!loopOffSurface && uvPoints.length >= 3 && surface.uPeriodic) {
                    // 修复与其反向孪生边塌缩到同一 u 的接缝边
                    // （例如在极点处投影的球面片闭合经线）。
                    const period = surface.uPeriodic;
                    const areaNow =
                        /**
                         * 计算 UV 环的有向面积（逆时针为正）。
                         * @param pts UV 环顶点序列。
                         */
                        (pts: Vec2[]): number => {
                        let a = 0;
                        for (let i = 0; i < pts.length; i++) {
                            const p = pts[i], q = pts[(i + 1) % pts.length];
                            a += p[0] * q[1] - q[0] * p[1];
                        }
                        return a * 0.5;
                    };
                    let currentArea = areaNow(uvPoints);
                    if (Math.abs(currentArea) < 1e-12 * Math.max(1, period * period)) {
                        for (let i = 0; i < edgeRecords.length; i++) {
                            for (let j = i + 1; j < edgeRecords.length; j++) {
                                const a = edgeRecords[i], b = edgeRecords[j];
                                const seamTol = 1e-4 * Math.max(1,
                                    Math.abs(a.first3d[0]), Math.abs(a.first3d[1]), Math.abs(a.first3d[2]),
                                    Math.abs(a.last3d[0]), Math.abs(a.last3d[1]), Math.abs(a.last3d[2]),
                                    Math.abs(b.first3d[0]), Math.abs(b.first3d[1]), Math.abs(b.first3d[2]));
                                if (distance3(a.first3d, b.last3d) > seamTol || distance3(a.last3d, b.first3d) > seamTol) continue;
                                const meanU =
                                    /**
                                     * 计算 UV 边记录区间内顶点 u 坐标的平均值。
                                     * @param rec UV 边记录。
                                     */
                                    (rec: UvEdgeRecord): number => {
                                    let s = 0;
                                    for (let k = rec.uvStart; k <= rec.uvEnd; k++) s += uvPoints[k][0];
                                    return s / Math.max(1, rec.uvEnd - rec.uvStart + 1);
                                };
                                const ua = meanU(a), ub = meanU(b);
                                if (Math.abs(ua - ub) > period * 0.25) continue;
                                // 尝试把边 j 平移 ±period，选择能产生正面积且 u 跨度最小的候选。
                                let bestShift = 0;
                                let bestScore = Infinity;
                                const baseMinMax =
                                    /** 返回当前 UV 点集中 u 坐标的最小值与最大值。 */
                                    (): [number, number] => {
                                    let mn = Infinity, mx = -Infinity;
                                    for (const p of uvPoints) { mn = Math.min(mn, p[0]); mx = Math.max(mx, p[0]); }
                                    return [mn, mx];
                                };
                                for (const shift of [-period, period]) {
                                    const candidate = uvPoints.map((p, idx) => idx >= b.uvStart && idx <= b.uvEnd ? [p[0] + shift, p[1]] as Vec2 : p);
                                    const area = Math.abs(areaNow(candidate));
                                    if (area <= Math.abs(currentArea) + 1e-12) continue;
                                    let mn = Infinity, mx = -Infinity;
                                    for (const p of candidate) { mn = Math.min(mn, p[0]); mx = Math.max(mx, p[0]); }
                                    const score = mx - mn;
                                    if (score < bestScore) {
                                        bestScore = score;
                                        bestShift = shift;
                                    }
                                }
                                if (bestShift !== 0) {
                                    for (let k = b.uvStart; k <= b.uvEnd; k++) {
                                        uvPoints[k] = [uvPoints[k][0] + bestShift, uvPoints[k][1]];
                                    }
                                    edgeRecords[j].uvStart = b.uvStart;
                                    edgeRecords[j].uvEnd = b.uvEnd;
                                    currentArea = areaNow(uvPoints);
                                }
                                void baseMinMax;
                            }
                        }
                    }
                }
                if (uvPoints.length > 1) {
                    const first = uvPoints[0], last = uvPoints[uvPoints.length - 1];
                    if (Math.hypot(first[0] - last[0], first[1] - last[1]) <= 1e-9) uvPoints.pop();
                }
            }
            if (loopOffSurface) {
                offSurface = true;
                if (!offSurfaceReason) offSurfaceReason = `#${faceId} 边界 #${boundId} 未位于 ${surface.kind} 曲面上`;
                continue;
            }
            if (loopUnresolved.length > 0) unresolved.push(...loopUnresolved);
            if (!orientation) uvPoints = uvPoints.slice().reverse();
            if (uvPoints.length < 3) {
                this.addLimitation({
                    entityId: loopId,
                    type: "DEGENERATE_LOOP",
                    reason: `#${faceId} 的环 #${loopId} 少于 3 个有效参数点，已跳过。`
                }, false);
                continue;
            }
            loops.push({
                points: uvPoints,
                isOuter,
                boundId,
                loopId,
                approximated,
                unresolved: loopUnresolved,
                offSurface: false
            });
        }
        if (!offSurface) {
            const inferred = this.inferClosedIsoLoops(loops, surface, facePositive, faceId);
            if (inferred) return { loops: inferred, unresolved, offSurface, offSurfaceReason };
        }
        return { loops, unresolved, offSurface, offSurfaceReason };
    }

    /**
     * 读取 EDGE_CURVE 的三维边界采样点，按 same_sense 与 edge_start/edge_end 定向。
     * @param edgeId 边实体编号。
     * @param edgeOrientation 边的朝向标志。
     * @param context 错误信息中的操作上下文。
     */
    private readEdgeCurvePoints(edgeId: number, edgeOrientation: boolean, context: string): CurveSample {
        const args = this.requirePartArgs(edgeId, "EDGE_CURVE", context);
        const startVertex = this.requireRef(args[1], `#${edgeId} EDGE_CURVE edge_start`);
        const endVertex = this.requireRef(args[2], `#${edgeId} EDGE_CURVE edge_end`);
        const start = this.readVertexPoint(startVertex, `#${edgeId} EDGE_CURVE edge_start`);
        const end = this.readVertexPoint(endVertex, `#${edgeId} EDGE_CURVE edge_end`);
        let approximated = false;
        let points: Vec3[] = [start, end];
        const unresolved: UnresolvedCurveBoundary[] = [];
        const geometryValue = args[3];
        if (isStepRef(geometryValue)) {
            const curveId = geometryValue.id;
            this.requireEntity(curveId, `#${edgeId} EDGE_CURVE edge_geometry`);
            if (this.doc.hasType(curveId, "LINE")) {
                // 直线段
            } else if (this.doc.hasType(curveId, "CIRCLE") || this.doc.hasType(curveId, "ELLIPSE")) {
                const sampled = this.sampleConicEdge(edgeId, curveId, args[4], start, end, context);
                if (sampled) {
                    points = sampled.points;
                    approximated = sampled.approximated;
                } else {
                    approximated = true;
                }
            } else if (this.doc.hasType(curveId, "POLYLINE")) {
                points = this.readPolylineEdgePoints(curveId, start, end, args[4], context);
                // POLYLINE 是精确的分段线性边界，而非近似。
                approximated = false;
            } else {
                const resolution = this.getCurve3DEvaluator(curveId, context);
                if (resolution) {
                    const sampled = this.sampleEdgeWithEvaluator(resolution, args[4], start, end);
                    points = sampled.points;
                    approximated = true;
                } else {
                    approximated = true;
                    const types = this.doc.getTypeNames(curveId);
                    const curveType = types.find(type =>
                        type === "B_SPLINE_CURVE_WITH_KNOTS" ||
                        type === "RATIONAL_B_SPLINE_CURVE" ||
                        type === "BEZIER_CURVE" ||
                        type === "B_SPLINE_CURVE"
                    ) ?? types.find(type => type.endsWith("_CURVE")) ?? types[0] ?? "UNKNOWN";
                    unresolved.push({ edgeId, curveId, curveType });
                    this.coordinateApproximationCount.value++;
                }
            }
        }
        if (!edgeOrientation) points = points.slice().reverse();
        return { points, approximated, unresolved };
    }

    /**
     * 采样 CIRCLE/ELLIPSE 边曲线：将角度区间对齐到起止点，按角度容差与最大段数生成采样点。
     * @param edgeId 边实体编号。
     * @param curveId 圆锥曲线实体编号。
     * @param sameSenseValue same_sense 参数值。
     * @param start 边的起点。
     * @param end 边的终点。
     * @param context 错误信息中的操作上下文。
     */
    private sampleConicEdge(
        edgeId: number,
        curveId: number,
        sameSenseValue: StepValue | undefined,
        start: Vec3,
        end: Vec3,
        context: string
    ): CurveSample | null {
        const curveArgs = this.requirePartArgs(curveId, this.doc.hasType(curveId, "CIRCLE") ? "CIRCLE" : "ELLIPSE", context);
        const placementId = this.requireRef(curveArgs[1], `#${curveId} 圆锥曲线位置`);
        const placement = this.getPlacementMatrix(placementId);
        const center: Vec3 = [placement[12], placement[13], placement[14]];
        const xAxis: Vec3 = [placement[0], placement[1], placement[2]];
        const yAxis: Vec3 = [placement[4], placement[5], placement[6]];
        const isCircle = this.doc.hasType(curveId, "CIRCLE");
        const radiusA = asFiniteNumber(curveArgs[2], `#${curveId} ${isCircle ? "CIRCLE radius" : "ELLIPSE semi_axis_1"}`);
        const radiusB = isCircle
            ? radiusA
            : asFiniteNumber(curveArgs[3], `#${curveId} ELLIPSE semi_axis_2`);
        if (!(radiusA > 0) || !(radiusB > 0)) return null;
        const sameSense = stepBoolean(sameSenseValue);
        if (sameSense === undefined) return null;

        const toLocalAngle =
            /**
             * 由三维点计算其在圆/椭圆上的参数角。
             * @param p 圆锥曲线上的三维点。
             */
            (p: Vec3): number => {
            const dx = p[0] - center[0], dy = p[1] - center[1], dz = p[2] - center[2];
            const u = (dx * xAxis[0] + dy * xAxis[1] + dz * xAxis[2]) / radiusA;
            const v = (dx * yAxis[0] + dy * yAxis[1] + dz * yAxis[2]) / radiusB;
            return Math.atan2(v, u);
        };
        const thetaStart = toLocalAngle(start);
        const thetaEnd = toLocalAngle(end);
        const twoPi = Math.PI * 2;
        const normPositive =
            /**
             * 将角度规范化到 [0, 2π) 区间。
             * @param a 待规范化的角度（弧度）。
             */
            (a: number): number => {
            let r = a % twoPi;
            if (r < 0) r += twoPi;
            return r;
        };
        const samePoint = Math.hypot(end[0] - start[0], end[1] - start[1], end[2] - start[2]) <= 1e-7 * Math.max(1, radiusA, radiusB);
        let delta: number;
        if (sameSense) {
            delta = samePoint ? twoPi : normPositive(thetaEnd - thetaStart);
        } else {
            delta = samePoint ? -twoPi : -normPositive(thetaStart - thetaEnd);
        }
        if (Math.abs(delta) < 1e-10) return null;
        const maxSegments = this.tessellation.conicMaxSegments;
        const angleTolerance = this.tessellation.conicAngleTolerance;
        const segments = Math.max(4, Math.min(maxSegments, Math.ceil(Math.abs(delta) / angleTolerance)));
        const points: Vec3[] = [];
        for (let i = 0; i <= segments; i++) {
            // 按角度插值以避免三角函数累积漂移；端点使用精确顶点。
            if (i === 0) {
                points.push(start);
                continue;
            }
            if (i === segments) {
                points.push(end);
                continue;
            }
            const theta = thetaStart + delta * (i / segments);
            const c = Math.cos(theta), s = Math.sin(theta);
            points.push([
                center[0] + radiusA * c * xAxis[0] + radiusB * s * yAxis[0],
                center[1] + radiusA * c * xAxis[1] + radiusB * s * yAxis[1],
                center[2] + radiusA * c * xAxis[2] + radiusB * s * yAxis[2]
            ]);
        }
        void edgeId;
        return { points, approximated: true, unresolved: [] };
    }

    /**
     * 读取 ORIENTED_EDGE 并按其 orientation 返回定向后的三维边采样点。
     * @param orientedEdgeId ORIENTED_EDGE 实体编号。
     * @param context 错误信息中的操作上下文。
     */
    private getOrientedEdgePoints(orientedEdgeId: number, context: string): CurveSample {
        const args = this.requirePartArgs(orientedEdgeId, "ORIENTED_EDGE", context);
        const edgeElement = this.requireRef(args[3], `#${orientedEdgeId} ORIENTED_EDGE edge_element`);
        const orientation = this.requireBool(args[4], `#${orientedEdgeId} ORIENTED_EDGE orientation`);
        return this.readEdgeCurvePoints(edgeElement, orientation, context);
    }

    /**
     * 读取 POLY_LOOP 或 EDGE_LOOP，返回三维环点列、环类型、是否近似与未解析曲线列表。
     * @param loopId 环实体编号。
     * @param context 错误信息中的操作上下文。
     */
    private getLoopPoints(
        loopId: number,
        context: string
    ): { 
        /** 环的三维顶点序列。 */
        points: Vec3[]; 
        /** 环实体类型名。 */
        loopType: string; 
        /** 环点是否由近似采样得到。 */
        approximated: boolean; 
        /** 未解析的曲线边界列表。 */
        unresolved: UnresolvedCurveBoundary[] } {
        const entity = this.requireEntity(loopId, context);
        if (this.doc.hasType(loopId, "POLY_LOOP")) {
            const args = this.requirePartArgs(loopId, "POLY_LOOP", context);
            const polygon = asArray(args[1]);
            if (!polygon) {
                throw new StepError(`STEP #${loopId} POLY_LOOP: polygon 必须为 CARTESIAN_POINT 列表。`, { entityId: loopId });
            }
            const points: Vec3[] = [];
            for (const value of polygon) {
                const pointId = this.requireRef(value, `#${loopId} POLY_LOOP polygon`);
                points.push(this.readCartesianPoint(pointId, `#${loopId} POLY_LOOP polygon`));
            }
            return { points, loopType: "POLY_LOOP", approximated: false, unresolved: [] };
        }
        if (this.doc.hasType(loopId, "EDGE_LOOP")) {
            const args = this.requirePartArgs(loopId, "EDGE_LOOP", context);
            const edgeList = asArray(args[1]);
            if (!edgeList) {
                throw new StepError(`STEP #${loopId} EDGE_LOOP: edge_list 必须为 ORIENTED_EDGE 列表。`, { entityId: loopId });
            }
            const points: Vec3[] = [];
            let approximated = false;
            const unresolved: UnresolvedCurveBoundary[] = [];
            for (let ei = 0; ei < edgeList.length; ei++) {
                const orientedId = this.requireRef(edgeList[ei], `#${loopId} EDGE_LOOP edge_list[${ei}]`);
                const sample = this.getOrientedEdgePoints(orientedId, `#${loopId} EDGE_LOOP edge_list[${ei}]`);
                if (sample.approximated) approximated = true;
                if (sample.unresolved.length > 0) unresolved.push(...sample.unresolved);
                if (sample.points.length === 0) continue;
                if (points.length === 0) {
                    points.push(...sample.points);
                } else {
                    const last = points[points.length - 1];
                    const first = sample.points[0];
                    if (Math.hypot(last[0] - first[0], last[1] - first[1], last[2] - first[2]) <= 1e-7) {
                        points.push(...sample.points.slice(1));
                    } else {
                        this.warn(`#${loopId} EDGE_LOOP: 第 ${ei} 条有向边与前一条边不连续，已按当前顺序拼接。`);
                        points.push(...sample.points);
                    }
                }
            }
            if (points.length > 1) {
                const first = points[0], last = points[points.length - 1];
                if (Math.hypot(first[0] - last[0], first[1] - last[1], first[2] - last[2]) <= 1e-7) points.pop();
            }
            return { points, loopType: "EDGE_LOOP", approximated, unresolved };
        }
        const types = this.doc.getTypeNames(loopId);
        throw new StepError(
            `STEP ${context}: 不支持的 loop #${loopId} 类型 ${types.join("+") || "UNKNOWN"}（支持 POLY_LOOP/EDGE_LOOP）。`,
            { entityId: loopId }
        );
    }

    /**
     * 读取 FACE_BOUND/FACE_OUTER_BOUND 列表并区分外环与孔洞，汇总有效环数、是否带外环标志与未解析曲线。
     * @param faceId 面实体编号。
     * @param boundsValue bounds 参数列表。
     */
    private getFaceLoops(
        faceId: number,
        boundsValue: StepValue | undefined
    ): {
                /** 外环的三维顶点序列；无外环时为 null。 */
        outer: Vec3[] | null;
                /** 孔洞的三维顶点序列列表。 */
        holes: Vec3[][];
                /** 有效环数量。 */
        validCount: number;
                /** 是否遇到显式 FACE_OUTER_BOUND。 */
        hadOuterFlag: boolean;
                /** 未解析的曲线边界列表。 */
        unresolved: UnresolvedCurveBoundary[];
    } {
        const bounds = asArray(boundsValue);
        if (!bounds || bounds.length === 0) {
            return { outer: null, holes: [], validCount: 0, hadOuterFlag: false, unresolved: [] };
        }
        const loops: Array<{ 
            /** 环的三维顶点序列。 */
            points: Vec3[]; 
            /** 该环是否为外环。 */
            isOuter: boolean; 
            /** 对应边界实体的编号。 */
            boundId: number }> = [];
        const unresolved: UnresolvedCurveBoundary[] = [];
        let outerCount = 0;
        for (const boundValue of bounds) {
            const boundId = this.requireRef(boundValue, `#${faceId} FACE_SURFACE bounds`);
            const boundEntity = this.requireEntity(boundId, `#${faceId} FACE_SURFACE bounds`);
            const boundType = this.doc.hasType(boundId, "FACE_OUTER_BOUND") ? "FACE_OUTER_BOUND" : "FACE_BOUND";
            const boundArgs = this.doc.getPartArgs(boundId, boundType) ?? this.doc.getPartArgs(boundId, "FACE_BOUND");
            if (!boundArgs || boundArgs.length < 3) {
                this.addLimitation({
                    entityId: boundId,
                    type: "UNSUPPORTED_FACE_BOUND",
                    reason: `#${faceId} 的边界 #${boundId} 不是有效 FACE_BOUND/FACE_OUTER_BOUND，已跳过。`
                }, false);
                continue;
            }
            const loopId = asRefId(boundArgs[1]);
            const orientation = stepBoolean(boundArgs[2]);
            if (loopId === undefined || orientation === undefined) {
                this.addLimitation({
                    entityId: boundId,
                    type: "UNSUPPORTED_FACE_BOUND",
                    reason: `#${faceId} 的边界 #${boundId} 缺少 loop 引用或 orientation 布尔值，已跳过。`
                }, false);
                continue;
            }
            if (this.doc.entities.has(loopId) && !this.doc.hasType(loopId, "POLY_LOOP") && !this.doc.hasType(loopId, "EDGE_LOOP")) {
                this.addLimitation({
                    entityId: loopId,
                    type: "UNSUPPORTED_LOOP",
                    itemType: this.doc.getTypeNames(loopId).join("+") || "UNKNOWN",
                    reason: `#${faceId} 的边界 #${boundId} 引用了不支持的 loop #${loopId}（仅支持 POLY_LOOP/EDGE_LOOP），已跳过该环。`
                }, false);
                continue;
            }
            let loopResult: { 
                /** 环的三维顶点序列。 */
                points: Vec3[]; 
                /** 环实体类型名。 */
                loopType: string; 
                /** 环点是否由近似采样得到。 */
                approximated: boolean; 
                /** 未解析的曲线边界列表。 */
                unresolved: UnresolvedCurveBoundary[] };
            try {
                loopResult = this.getLoopPoints(loopId, `#${faceId} FACE_SURFACE bound #${boundId}`);
            } catch (error) {
                if (error instanceof StepError) throw error;
                throw new StepError(`STEP #${faceId}: 解析边界 #${boundId} 失败: ${String(error)}`, { entityId: faceId });
            }
            if (loopResult.approximated) this.coordinateApproximationCount.value++;
            if (loopResult.unresolved.length > 0) unresolved.push(...loopResult.unresolved);
            let points = loopResult.points;
            if (!orientation) points = points.slice().reverse();
            if (points.length < 3) {
                this.addLimitation({
                    entityId: loopId,
                    type: "DEGENERATE_LOOP",
                    reason: `#${faceId} 的环 #${loopId} 少于 3 个有效顶点，已跳过。`
                }, false);
                continue;
            }
            const isOuter = boundType === "FACE_OUTER_BOUND";
            if (isOuter) outerCount++;
            loops.push({ points, isOuter, boundId });
            void boundEntity;
        }
        if (loops.length === 0) return { outer: null, holes: [], validCount: 0, hadOuterFlag: outerCount > 0, unresolved };

        let outerIndex = -1;
        for (let i = 0; i < loops.length; i++) {
            if (loops[i].isOuter) {
                outerIndex = i;
                break;
            }
        }
        if (outerCount > 1) {
            this.warn(`#${faceId} FACE_SURFACE 含 ${outerCount} 个 FACE_OUTER_BOUND，采用第一个作为外环。`);
        }
        if (outerIndex < 0) {
            if (loops.length === 1) {
                outerIndex = 0;
            } else {
                // 没有显式 FACE_OUTER_BOUND：选择 Newell 法线模长最大的环。
                let bestArea = -1;
                for (let i = 0; i < loops.length; i++) {
                    const normal = computeNewellNormal(loops[i].points);
                    const area = normal ? normal.length : 0;
                    if (area > bestArea) {
                        bestArea = area;
                        outerIndex = i;
                    }
                }
                this.warn(`#${faceId} FACE_SURFACE 未标注 FACE_OUTER_BOUND，按最大投影面积选择第 ${outerIndex + 1} 个环作为外环。`);
            }
        }
        const outer = loops[outerIndex].points;
        const holes: Vec3[][] = [];
        for (let i = 0; i < loops.length; i++) {
            if (i !== outerIndex) holes.push(loops[i].points);
        }
        return { outer, holes, validCount: loops.length, hadOuterFlag: outerCount > 0, unresolved };
    }

    /**
     * 将三维折线追加到线框累加器：去重相邻端点、写入线段并更新线段与点数统计。
     * @param wire 线框累加器。
     * @param points 折线顶点序列。
     */
    private addWirePolyline(wire: WireAccumulator, points: readonly Vec3[]): void {
        if (points.length < 2) return;
        const indices: number[] = [];
        for (const p of points) {
            const idx = wire.builder.addVertexUnique(p[0], p[1], p[2], 1);
            if (indices.length === 0 || indices[indices.length - 1] !== idx) indices.push(idx);
        }
        if (indices.length > 1 && indices[0] === indices[indices.length - 1]) indices.pop();
        if (indices.length >= 2) {
            wire.builder.addLine(indices);
            wire.lineCount++;
            wire.pointCount += indices.length;
        }
    }

    /**
     * 判断边界环与孔洞是否共面：返回 planar、nonplanar 或 degenerate。
     * @param outer 外环顶点序列。
     * @param holes 孔洞顶点序列列表。
     */
    private checkPlanarity(outer: Vec3[], holes: Vec3[][]): "planar" | "nonplanar" | "degenerate" {
        const all = [outer, ...holes];
        let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
        for (const ring of all) {
            for (const p of ring) {
                minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]);
                minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]);
                minZ = Math.min(minZ, p[2]); maxZ = Math.max(maxZ, p[2]);
            }
        }
        const normalInfo = computeNewellNormal(outer);
        if (!normalInfo) return "degenerate";
        const [nx, ny, nz] = normalInfo.normal;
        const origin = outer[0];
        const diag = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ);
        const tolerance = Math.max(1e-7, diag * 1e-6);
        for (const ring of all) {
            for (const p of ring) {
                const dist = Math.abs((p[0] - origin[0]) * nx + (p[1] - origin[1]) * ny + (p[2] - origin[2]) * nz);
                if (dist > tolerance) return "nonplanar";
            }
        }
        return "planar";
    }

    /**
     * 渲染 B-rep 面（FACE_SURFACE/ADVANCED_FACE/ORIENTED_FACE）：平面面走平面三角化，非平面面走曲面参数域三角化，失败时输出线框。
     * @param faceId 面实体编号。
     * @param builder 目标网格构建器。
     * @param wire 线框累加器。
     * @param inheritedStyle 可选的继承样式。
     * @param flipOrientation 是否翻转面朝向。
     */
    private renderBrepFace(
        faceId: number,
        builder: MeshBuilder,
        wire: WireAccumulator,
        inheritedStyle?: ResolvedStyle,
        flipOrientation = false
    ): void {
        const entity = this.requireEntity(faceId, "B-rep 面");
        const faceStyle = this.styleForEntity(faceId, inheritedStyle);
        if (this.doc.hasType(faceId, "ORIENTED_FACE")) {
            const orientedArgs = this.requirePartArgs(faceId, "ORIENTED_FACE", "B-rep 面");
            const elementId = this.requireRef(orientedArgs[1], `#${faceId} ORIENTED_FACE face_element`);
            const orientation = this.requireBool(orientedArgs[2], `#${faceId} ORIENTED_FACE orientation`);
            const childFlip = flipOrientation !== (!orientation);
            this.renderBrepFace(elementId, builder, wire, faceStyle, childFlip);
            return;
        }
        const facePart = this.findEntityPart(entity, ["ADVANCED_FACE", "FACE_SURFACE"]);
        if (!facePart || facePart.args.length < 4) {
            throw new StepError(
                `STEP #${faceId}: 期望 FACE_SURFACE/ADVANCED_FACE（4 个参数），实际 ${this.doc.getTypeNames(faceId).join("+") || "UNKNOWN"}。`,
                { entityId: faceId }
            );
        }
        const args = facePart.args;
        const style = faceStyle;
        let surfaceType = "<none>";
        let planarSurface = true;
        let surfaceId: number | undefined;
        const surfaceValue = args[2];
        if (surfaceValue !== undefined && !isOmitted(surfaceValue) && !isDerived(surfaceValue)) {
            surfaceId = this.requireRef(surfaceValue, `#${faceId} ${facePart.type} face_geometry`);
            this.requireEntity(surfaceId, `#${faceId} ${facePart.type} face_geometry`);
            const surfaceTypes = this.doc.getTypeNames(surfaceId);
            surfaceType = surfaceTypes.find(type => type !== "GEOMETRIC_REPRESENTATION_ITEM") ?? surfaceTypes[0] ?? "<unknown>";
            planarSurface = this.doc.hasType(surfaceId, "PLANE");
        }
        const preEvaluator = !planarSurface && surfaceId !== undefined
            ? this.getSurfaceEvaluator(surfaceId, `#${faceId} ${facePart.type} face_geometry`)
            : null;
        const hasIntrinsicTrim = !!preEvaluator?.trimLoops?.length &&
            (!args[1] || (Array.isArray(args[1]) && args[1].length === 0));
        const loops = hasIntrinsicTrim
            ? { outer: null, holes: [], validCount: 0, hadOuterFlag: false, unresolved: [] }
            : this.getFaceLoops(faceId, args[1]);
        if (!loops.outer && !hasIntrinsicTrim) {
            this.addLimitation({
                entityId: faceId,
                type: "EMPTY_FACE",
                reason: `#${faceId} ${facePart.type} 没有有效边界环，已跳过。`
            });
            return;
        }

        const emitWire =
            /** 把当前面的外环与孔洞折线写入线框累加器。 */
            (): void => {
            if (loops.outer) this.addWirePolyline(wire, loops.outer);
            for (const hole of loops.holes) this.addWirePolyline(wire, hole);
        };

        if (!planarSurface) {
            const evaluator = preEvaluator;
            if (evaluator) {
                this.renderCurvedBrepFace(
                    faceId,
                    facePart.type,
                    args,
                    surfaceId!,
                    evaluator,
                    surfaceType,
                    builder,
                    emitWire,
                    style,
                    flipOrientation
                );
                return;
            }
            emitWire();
            this.addLimitation({
                entityId: faceId,
                type: "UNSUPPORTED_SURFACE",
                itemType: facePart.type,
                surfaceType,
                reason: `#${faceId} 使用 ${surfaceType} 曲面，未进行曲面采样/裁剪；已输出其 EDGE_LOOP/POLY_LOOP 边界线框。`
            });
            return;
        }

        if (loops.unresolved.length > 0) {
            emitWire();
            const seen = new Set<string>();
            for (const boundary of loops.unresolved) {
                const key = `${boundary.edgeId}:${boundary.curveId}`;
                if (seen.has(key)) continue;
                seen.add(key);
                this.addLimitation({
                    entityId: faceId,
                    type: "UNRESOLVED_CURVE_BOUNDARY",
                    itemType: facePart.type,
                    surfaceType,
                    curveType: boundary.curveType,
                    curveId: boundary.curveId,
                    curveEntityId: boundary.curveId,
                    edgeId: boundary.edgeId,
                    faceId,
                    reason: `#${faceId} ${facePart.type} 的边界边 #${boundary.edgeId} 引用未采样曲线 #${boundary.curveId}（${boundary.curveType}），无法用端点弦可靠三角化；已跳过该面三角化并输出边界线框（该曲线仅以端点弦近似）。`
                });
            }
            return;
        }

        if (!loops.outer) {
            emitWire();
            this.addLimitation({
                entityId: faceId,
                type: "EMPTY_FACE",
                reason: `#${faceId} ${facePart.type} 没有可用于平面三角化的外边界环。`
            });
            return;
        }
        const planarOuter: Vec3[] = loops.outer;
        const planarity = this.checkPlanarity(planarOuter, loops.holes);
        if (planarity === "nonplanar") {
            // 修复：把边界环投影到最佳拟合平面（使用所有环的 Newell 法线）并在该平面内三角化；
            // 原始边界线框仅在三角化本身失败时保留作为回退。

            this.planarFaceRepairs++;
            this.warn(`#${faceId} ${facePart.type}: 边界/内环超出平面容差，已投影到拟合平面进行修复三角化。`);
        }

        const before = builder.faceCount;
        const triResult = triangulatePlanarPolygon(planarOuter, loops.holes);
        if (triResult.repairedSelfIntersections && triResult.repairedSelfIntersections > 0) {
            this.selfIntersectionRepairs += triResult.repairedSelfIntersections;
            this.warn(`#${faceId} ${facePart.type}: 修复 ${triResult.repairedSelfIntersections} 个自相交平面边界环后完成三角化。`);
        }
        for (const warning of triResult.warnings) {
            this.warn(`#${faceId} ${facePart.type}: ${warning}`);
        }
        if (triResult.skippedHoles > 0 || triResult.warnings.length > 0) {
            this.addLimitation({
                entityId: faceId,
                type: "TRIANGULATION_WARNING",
                itemType: facePart.type,
                reason: `#${faceId} 多边形三角化存在降级：${triResult.warnings.join(" ") || `跳过 ${triResult.skippedHoles} 个退化内环`}`
            }, false);
        }
        if (triResult.triangles.length === 0) {
            emitWire();
            this.addLimitation({
                entityId: faceId,
                type: "DEGENERATE_FACE",
                itemType: facePart.type,
                reason: `#${faceId} 多边形退化，无法三角化；已输出边界线框。`
            }, false);
            return;
        }
        this.consumePolygonVertices(triResult.points.length, `#${faceId} ${facePart.type}`);
        let skippedDegenerate = 0;
        const hasTexture = !!style?.material.diffuseMap;
        const uvOrigin = triResult.points[0];
        const uvNormal = computeNewellNormal(triResult.points)?.normal ?? [0, 0, 1] as Vec3;
        let uvAxisU: Vec3 = [1, 0, 0];
        if (triResult.points.length > 1) {
            const dx = triResult.points[1][0] - uvOrigin[0];
            const dy = triResult.points[1][1] - uvOrigin[1];
            const dz = triResult.points[1][2] - uvOrigin[2];
            const l = Math.hypot(dx, dy, dz);
            if (l > 1e-15) uvAxisU = [dx / l, dy / l, dz / l];
        }
        const uvAxisV = normalize3(cross3(uvNormal, uvAxisU)) ?? [0, 1, 0] as Vec3;
        const planarUv =
            /**
             * 将三维点投影到拟合平面基底的局部 (u, v) 坐标。
             * @param p 待投影的三维点。
             */
            (p: Vec3): [number, number] => {
            const dx = p[0] - uvOrigin[0], dy = p[1] - uvOrigin[1], dz = p[2] - uvOrigin[2];
            return [
                dx * uvAxisU[0] + dy * uvAxisU[1] + dz * uvAxisU[2],
                dx * uvAxisV[0] + dy * uvAxisV[1] + dz * uvAxisV[2]
            ];
        };
        for (const tri of triResult.triangles) {
            let a = tri[0], b = tri[1], c = tri[2];
            if (flipOrientation) {
                const tmp = b; b = c; c = tmp;
            }
            const p0 = triResult.points[a], p1 = triResult.points[b], p2 = triResult.points[c];
            const normal = computeTriangleNormal(p0, p1, p2);
            if (!normal) {
                skippedDegenerate++;
                continue;
            }
            const v0 = builder.addVertexUnique(p0[0], p0[1], p0[2], 1);
            const v1 = builder.addVertexUnique(p1[0], p1[1], p1[2], 1);
            const v2 = builder.addVertexUnique(p2[0], p2[1], p2[2], 1);
            const n = builder.addNormal(normal[0], normal[1], normal[2]);
            let uvs: number[] | undefined;
            if (hasTexture) {
                const q0 = planarUv(p0), q1 = planarUv(p1), q2 = planarUv(p2);
                uvs = [builder.addUV(q0[0], q0[1]), builder.addUV(q1[0], q1[1]), builder.addUV(q2[0], q2[1])];
            }
            this.consumeTriangles(1, faceId);
            builder.addFace([v0, v1, v2], { normals: [n, n, n], uvs, material: style?.material.name });
            this.markStyleApplied(style);
        }
        if (skippedDegenerate > 0) {
            this.warn(`#${faceId} ${facePart.type}: 跳过 ${skippedDegenerate} 个零面积三角形。`);
        }
        if (builder.faceCount === before) {
            emitWire();
            this.addLimitation({
                entityId: faceId,
                type: "DEGENERATE_FACE",
                itemType: facePart.type,
                reason: `#${faceId} 三角化后没有有效非退化三角形；已输出边界线框。`
            }, false);
        }
    }

    /**
     * 对非平面面执行 UV 裁剪与自适应三角化，写出顶点位置、解析法线与 UV；记录修复/限制计数，必要时回退线框。
     * @param faceId 面实体编号。
     * @param faceType 面类型名。
     * @param args 面实体参数列表。
     * @param surfaceId 曲面实体编号。
     * @param surface 曲面求值器。
     * @param surfaceType 曲面类型名。
     * @param builder 目标网格构建器。
     * @param emitWire 回退时输出线框的回调。
     * @param style 面样式（可选）。
     * @param flipOrientation 是否翻转面朝向。
     */
    private renderCurvedBrepFace(
        faceId: number,
        faceType: string,
        args: StepValue[],
        surfaceId: number,
        surface: StepSurfaceEvaluator,
        surfaceType: string,
        builder: MeshBuilder,
        emitWire: () => void,
        style: ResolvedStyle | undefined,
        flipOrientation: boolean
    ): void {
        const sameSense = stepBoolean(args[3]) ?? true;
        const facePositive = sameSense !== flipOrientation;
        const repairsBefore = this.boundaryProjectionRepairs;
        const loopsResult = this.getFaceUvLoops(faceId, args[1], surfaceId, surface, facePositive);
        if (this.boundaryProjectionRepairs > repairsBefore) {
            this.warn(`#${faceId} ${faceType}: 已将 ${this.boundaryProjectionRepairs - repairsBefore} 个偏离 ${surfaceType} 曲面的边界点投影到曲面参数域（修复容差 boundaryTolerance=${this.tessellation.boundaryTolerance}）。`);
        }
        if (loopsResult.offSurface) {
            emitWire();
            this.addLimitation({
                entityId: faceId,
                type: "UNSUPPORTED_SURFACE",
                itemType: faceType,
                surfaceType,
                reason: `#${faceId} ${faceType} 使用 ${surfaceType} 曲面，但边界无法可靠映射到曲面参数域：${loopsResult.offSurfaceReason ?? "投影失败"}；已输出边界线框。`
            });
            return;
        }
        if (loopsResult.unresolved.length > 0) {
            emitWire();
            const seen = new Set<string>();
            for (const boundary of loopsResult.unresolved) {
                const key = `${boundary.edgeId}:${boundary.curveId}`;
                if (seen.has(key)) continue;
                seen.add(key);
                this.addLimitation({
                    entityId: faceId,
                    type: "UNRESOLVED_CURVE_BOUNDARY",
                    itemType: faceType,
                    surfaceType,
                    curveType: boundary.curveType,
                    curveId: boundary.curveId,
                    curveEntityId: boundary.curveId,
                    edgeId: boundary.edgeId,
                    faceId,
                    reason: `#${faceId} ${faceType} 的边界边 #${boundary.edgeId} 引用未采样曲线 #${boundary.curveId}（${boundary.curveType}），无法可靠裁剪 ${surfaceType} 曲面；已跳过该面三角化并输出边界线框。`
                });
            }
            return;
        }
        if (loopsResult.loops.length === 0) {
            emitWire();
            this.addLimitation({
                entityId: faceId,
                type: "EMPTY_FACE",
                reason: `#${faceId} ${faceType} 没有可用的参数域边界环，已跳过。`
            });
            return;
        }
        const before = builder.faceCount;
        if (this.emittedTriangleCount >= this.limits.maxTriangles) {
            // 以该面的编号作为上下文触发标准预算错误。
            this.consumeTriangles(1, faceId);
        }
        const tessResult = tessellateParametricFace({
            surface,
            loops: loopsResult.loops.map(loop => ({ points: loop.points, isOuter: loop.isOuter })),
            facePositive,
            chordTolerance: this.tessellation.chordTolerance,
            maxDepth: this.tessellation.maxSubdivisionDepth,
            maxTriangles: Math.max(0, this.limits.maxTriangles - this.emittedTriangleCount),
            emit:
                /**
                 * 输出一个曲面三角形：按几何法线修正顶点法线朝向与绕序，并写入位置、法线与 UV。
                 * @param ca 第一个求值角点。
                 * @param cb 第二个求值角点。
                 * @param cc 第三个求值角点。
                 */
                (ca, cb, cc) => {
                const p0 = ca.point, p1 = cb.point, p2 = cc.point;
                const geometric = computeTriangleNormal(p0, p1, p2);
                if (!geometric) return;
                const n0 = ca.normal ?? geometric;
                const n1 = cb.normal ?? geometric;
                const n2 = cc.normal ?? geometric;
                const v0 = builder.addVertexUnique(p0[0], p0[1], p0[2], 1);
                const v1 = builder.addVertexUnique(p1[0], p1[1], p1[2], 1);
                const v2 = builder.addVertexUnique(p2[0], p2[1], p2[2], 1);
                const nIdx0 = builder.addNormal(n0[0], n0[1], n0[2]);
                const nIdx1 = builder.addNormal(n1[0], n1[1], n1[2]);
                const nIdx2 = builder.addNormal(n2[0], n2[1], n2[2]);
                const uv0 = builder.addUV(ca.uv[0], ca.uv[1]);
                const uv1 = builder.addUV(cb.uv[0], cb.uv[1]);
                const uv2 = builder.addUV(cc.uv[0], cc.uv[1]);
                this.consumeTriangles(1, faceId);
                builder.addFace([v0, v1, v2], {
                    normals: [nIdx0, nIdx1, nIdx2],
                    uvs: [uv0, uv1, uv2],
                    material: style?.material.name
                });
                this.markStyleApplied(style);
            }
        });
        if (tessResult.truncated) {
            // 曲面细分触及全局三角形预算；抛出标准 StepError。
            this.consumeTriangles(1, faceId);
        }
        if (tessResult.skippedInvalid > 0) {
            this.offsetSelfIntersectionClipped += tessResult.skippedInvalid;
        }
        if (tessResult.repairedSelfIntersections > 0) {
            this.selfIntersectionRepairs += tessResult.repairedSelfIntersections;
            this.warn(`#${faceId} ${faceType} (${surfaceType}): 修复 ${tessResult.repairedSelfIntersections} 个自相交 UV 边界环并完成三角化。`);
        }
        if (!tessResult.ok) {
            if (tessResult.skippedInvalid > 0 && tessResult.triangles === 0) {
                this.warn(`#${faceId} ${faceType} (${surfaceType}): 折叠/自交参数区域裁剪后没有有效曲面片（已裁剪 ${tessResult.skippedInvalid} 个折叠三角形）。`);
                return;
            }
            emitWire();
            this.addLimitation({
                entityId: faceId,
                type: tessResult.reason === "no-valid-uv-points" || tessResult.reason === "degenerate-uv-extent"
                    ? "UNSUPPORTED_SURFACE"
                    : "DEGENERATE_FACE",
                itemType: faceType,
                surfaceType,
                reason: `#${faceId} ${faceType} (${surfaceType}) 参数域三角化失败（${tessResult.reason ?? "未知原因"}），已输出边界线框。`
            }, false);
            return;
        }
        if (tessResult.skippedDegenerate > 0) {
            this.warn(`#${faceId} ${faceType} (${surfaceType}): 跳过 ${tessResult.skippedDegenerate} 个零面积曲面三角形。`);
        }
        if (builder.faceCount === before) {
            emitWire();
            this.addLimitation({
                entityId: faceId,
                type: "DEGENERATE_FACE",
                itemType: faceType,
                surfaceType,
                reason: `#${faceId} ${faceType} (${surfaceType}) 三角化后没有有效三角形，已输出边界线框。`
            }, false);
        }
    }

    /**
     * 渲染壳体实体（CLOSED_SHELL/OPEN_SHELL/ORIENTED_CLOSED_SHELL 等）中的全部面。
     * @param shellId 壳体实体编号。
     * @param builder 目标网格构建器。
     * @param wire 线框累加器。
     * @param inheritedStyle 可选的继承样式。
     * @param flipOrientation 是否翻转壳体朝向。
     */
    private renderShellEntity(
        shellId: number,
        builder: MeshBuilder,
        wire: WireAccumulator,
        inheritedStyle?: ResolvedStyle,
        flipOrientation = false
    ): void {
        const shellEntity = this.requireEntity(shellId, "B-rep 壳体");
        const style = this.styleForEntity(shellId, inheritedStyle);
        if (this.doc.hasType(shellId, "ORIENTED_CLOSED_SHELL")) {
            const args = this.requirePartArgs(shellId, "ORIENTED_CLOSED_SHELL", "B-rep 壳体");
            const elementId = this.requireRef(args[1], `#${shellId} ORIENTED_CLOSED_SHELL closed_shell_element`);
            const orientation = this.requireBool(args[2], `#${shellId} ORIENTED_CLOSED_SHELL orientation`);
            const childFlip = flipOrientation !== (!orientation);
            this.renderShellEntity(elementId, builder, wire, style, childFlip);
            return;
        }
        const shellPart = this.findEntityPart(shellEntity, ["CLOSED_SHELL", "OPEN_SHELL"]);
        if (!shellPart) {
            const types = this.doc.getTypeNames(shellId);
            this.addLimitation({
                entityId: shellId,
                type: "UNSUPPORTED_SHELL",
                itemType: types.join("+") || "UNKNOWN",
                reason: `#${shellId} 类型 ${types.join("+") || "UNKNOWN"} 不是 CLOSED_SHELL/OPEN_SHELL/ORIENTED_CLOSED_SHELL，已跳过。`
            });
            return;
        }
        const faces = asArray(shellPart.args[1]);
        if (!faces) {
            throw new StepError(`STEP #${shellId} ${shellPart.type}: cfs_faces 必须为面引用列表。`, { entityId: shellId });
        }
        for (const faceValue of faces) {
            const faceId = this.requireRef(faceValue, `#${shellId} ${shellPart.type} cfs_faces`);
            this.requireEntity(faceId, `#${shellId} ${shellPart.type} cfs_faces`);
            this.renderBrepFace(faceId, builder, wire, style, flipOrientation);
        }
    }

    /**
     * 渲染 B-rep 几何项（实体、含空洞实体、壳体、面等）；成功处理时返回 true。
     * @param itemId 几何项实体编号。
     * @param builder 目标网格构建器。
     * @param wire 线框累加器。
     * @param inheritedStyle 可选的继承样式。
     * @param flipOrientation 是否翻转朝向。
     */
    private renderBrepItem(
        itemId: number,
        builder: MeshBuilder,
        wire: WireAccumulator,
        inheritedStyle?: ResolvedStyle,
        flipOrientation = false
    ): boolean {
        const entity = this.requireEntity(itemId, "B-rep 几何项");
        const style = this.styleForEntity(itemId, inheritedStyle);
        if (this.doc.hasType(itemId, "BREP_WITH_VOIDS")) {
            const args = this.requirePartArgs(itemId, "BREP_WITH_VOIDS", "B-rep");
            const outerId = this.requireRef(args[1], `#${itemId} BREP_WITH_VOIDS outer`);
            this.renderShellEntity(outerId, builder, wire, style, flipOrientation);
            const voids = asArray(args[2]);
            if (voids) {
                for (const voidValue of voids) {
                    const voidId = this.requireRef(voidValue, `#${itemId} BREP_WITH_VOIDS voids`);
                    this.renderShellEntity(voidId, builder, wire, style, flipOrientation);
                }
            }
            return true;
        }
        if (this.doc.hasType(itemId, "MANIFOLD_SOLID_BREP") || this.doc.hasType(itemId, "FACETED_BREP")) {
            const type = this.doc.hasType(itemId, "FACETED_BREP") ? "FACETED_BREP" : "MANIFOLD_SOLID_BREP";
            const args = this.requirePartArgs(itemId, type, "B-rep");
            const outerId = this.requireRef(args[1], `#${itemId} ${type} outer`);
            this.renderShellEntity(outerId, builder, wire, style, flipOrientation);
            return true;
        }
        if (
            this.doc.hasType(itemId, "CLOSED_SHELL") ||
            this.doc.hasType(itemId, "OPEN_SHELL") ||
            this.doc.hasType(itemId, "ORIENTED_CLOSED_SHELL")
        ) {
            this.renderShellEntity(itemId, builder, wire, style, flipOrientation);
            return true;
        }
        if (this.doc.hasType(itemId, "SHELL_BASED_SURFACE_MODEL")) {
            const args = this.requirePartArgs(itemId, "SHELL_BASED_SURFACE_MODEL", "曲面模型");
            const shells = asArray(args[1]);
            if (shells) {
                for (const shellValue of shells) {
                    const shellId = this.requireRef(shellValue, `#${itemId} SHELL_BASED_SURFACE_MODEL sbsm_boundary`);
                    this.renderShellEntity(shellId, builder, wire, style, flipOrientation);
                }
            }
            return true;
        }
        if (this.doc.hasType(itemId, "FACE_BASED_SURFACE_MODEL")) {
            const args = this.requirePartArgs(itemId, "FACE_BASED_SURFACE_MODEL", "曲面模型");
            const faces = asArray(args[1]);
            if (faces) {
                for (const faceValue of faces) {
                    const faceId = this.requireRef(faceValue, `#${itemId} FACE_BASED_SURFACE_MODEL fbsm_faces`);
                    this.renderBrepFace(faceId, builder, wire, style, flipOrientation);
                }
            }
            return true;
        }
        if (
            this.doc.hasType(itemId, "ADVANCED_FACE") ||
            this.doc.hasType(itemId, "FACE_SURFACE") ||
            this.doc.hasType(itemId, "ORIENTED_FACE")
        ) {
            this.renderBrepFace(itemId, builder, wire, style, flipOrientation);
            return true;
        }
        if (this.doc.hasType(itemId, "SHELL_BASED_WIREFRAME_MODEL")) {
            const args = this.requirePartArgs(itemId, "SHELL_BASED_WIREFRAME_MODEL", "线框模型");
            const bounds = asArray(args[1]);
            if (bounds) {
                for (const boundValue of bounds) {
                    const loopId = this.requireRef(boundValue, `#${itemId} SHELL_BASED_WIREFRAME_MODEL bounds`);
                    const loop = this.getLoopPoints(loopId, `#${itemId} 线框边界`);
                    this.addWirePolyline(wire, loop.points);
                }
            }
            return true;
        }
        if (this.doc.hasType(itemId, "EDGE_BASED_WIREFRAME_MODEL")) {
            const args = this.requirePartArgs(itemId, "EDGE_BASED_WIREFRAME_MODEL", "线框模型");
            const edges = asArray(args[1]);
            if (edges) {
                for (const edgeValue of edges) {
                    const edgeId = this.requireRef(edgeValue, `#${itemId} EDGE_BASED_WIREFRAME_MODEL edges`);
                    if (this.doc.hasType(edgeId, "ORIENTED_EDGE")) {
                        const sample = this.getOrientedEdgePoints(edgeId, `#${itemId} 线框边`);
                        this.addWirePolyline(wire, sample.points);
                    } else if (this.doc.hasType(edgeId, "EDGE_CURVE")) {
                        const sample = this.readEdgeCurvePoints(edgeId, true, `#${itemId} 线框边`);
                        this.addWirePolyline(wire, sample.points);
                    } else if (this.doc.hasType(edgeId, "EDGE_LOOP") || this.doc.hasType(edgeId, "POLY_LOOP")) {
                        const loop = this.getLoopPoints(edgeId, `#${itemId} 线框环`);
                        this.addWirePolyline(wire, loop.points);
                    } else {
                        const types = this.doc.getTypeNames(edgeId);
                        this.addLimitation({
                            entityId: edgeId,
                            type: "UNSUPPORTED_WIREFRAME_EDGE",
                            itemType: types.join("+") || "UNKNOWN",
                            reason: `线框模型 #${itemId} 中的边 #${edgeId} 类型 ${types.join("+") || "UNKNOWN"} 不受支持，已跳过。`
                        }, false);
                    }
                }
            }
            return true;
        }
        if (this.doc.hasType(itemId, "GEOMETRIC_SET") || this.doc.hasType(itemId, "GEOMETRIC_CURVE_SET")) {
            const type = this.doc.hasType(itemId, "GEOMETRIC_CURVE_SET") ? "GEOMETRIC_CURVE_SET" : "GEOMETRIC_SET";
            const args = this.requirePartArgs(itemId, type, "几何集合");
            const elements = asArray(args[1]);
            if (elements) {
                for (const elementValue of elements) {
                    const elementId = this.requireRef(elementValue, `#${itemId} ${type} elements`);
                    if (this.doc.hasType(elementId, "EDGE_CURVE")) {
                        const sample = this.readEdgeCurvePoints(elementId, true, `#${itemId} ${type} element`);
                        this.addWirePolyline(wire, sample.points);
                    } else if (this.doc.hasType(elementId, "ORIENTED_EDGE")) {
                        const sample = this.getOrientedEdgePoints(elementId, `#${itemId} ${type} element`);
                        this.addWirePolyline(wire, sample.points);
                    } else if (this.doc.hasType(elementId, "POLY_LOOP") || this.doc.hasType(elementId, "EDGE_LOOP")) {
                        const loop = this.getLoopPoints(elementId, `#${itemId} ${type} element`);
                        this.addWirePolyline(wire, loop.points);
                    } else if (this.doc.hasType(elementId, "FACE_SURFACE") || this.doc.hasType(elementId, "ADVANCED_FACE")) {
                        this.renderBrepFace(elementId, builder, wire, style, flipOrientation);
                    } else {
                        const types = this.doc.getTypeNames(elementId);
                        this.addLimitation({
                            entityId: elementId,
                            type: "UNSUPPORTED_ITEM",
                            itemType: types.join("+") || "UNKNOWN",
                            reason: `几何集 #${itemId} 中的元素 #${elementId}（${types.join("+") || "UNKNOWN"}）未转换为网格，已跳过。`
                        }, false);
                    }
                }
            }
            return true;
        }
        if (this.doc.hasType(itemId, "EDGE_CURVE") || this.doc.hasType(itemId, "ORIENTED_EDGE")) {
            const sample = this.doc.hasType(itemId, "ORIENTED_EDGE")
                ? this.getOrientedEdgePoints(itemId, "线框边")
                : this.readEdgeCurvePoints(itemId, true, "线框边");
            this.addWirePolyline(wire, sample.points);
            return true;
        }
        if (this.doc.hasType(itemId, "EDGE_LOOP") || this.doc.hasType(itemId, "POLY_LOOP")) {
            const loop = this.getLoopPoints(itemId, "线框环");
            this.addWirePolyline(wire, loop.points);
            return true;
        }
        return false;
    }

    // ------------------------------------------------------------------
    // 几何项分发、网格收尾与独立根几何
    // ------------------------------------------------------------------

    /**
     * 从实体的名称或描述字段提取条目显示名；缺省按类型与编号生成。
     * @param itemId 几何项实体编号。
     */
    private getItemName(itemId: number): string {
        const types = this.doc.getTypeNames(itemId);
        for (const part of this.doc.entities.get(itemId) ? valueParts(this.doc.entities.get(itemId)!) : []) {
            const name = asString(part.args[0])?.trim();
            if (name) return name;
        }
        return `${types[0] ?? "GEOMETRY"}_${itemId}`;
    }

    /**
     * 在已用名称集合中生成唯一网格名称，重复时追加 #序号。
     * @param base 基础网格名称。
     */
    private uniqueMeshName(base: string): string {
        let name = base;
        let suffix = 2;
        while (this.meshNames.has(name)) {
            name = `${base}#${suffix++}`;
        }
        this.meshNames.add(name);
        return name;
    }

    /**
     * 校验网格顶点分量是否为有限数，否则抛出 StepError。
     * @param mesh 待校验的网格。
     * @param entityId 来源实体编号。
     * @param entityType 来源实体类型名。
     */
    private assertFiniteMesh(mesh: Mesh, entityId: number, entityType: string): void {
        for (let i = 0; i < mesh.vertices.length; i++) {
            if (!Number.isFinite(mesh.vertices[i])) {
                throw new StepError(`STEP #${entityId} ${entityType}: 变换后网格顶点含 NaN/Infinity（${mesh.name}）。`, { entityId });
            }
        }
        if (mesh.normals) {
            for (let i = 0; i < mesh.normals.length; i++) {
                if (!Number.isFinite(mesh.normals[i])) {
                    throw new StepError(`STEP #${entityId} ${entityType}: 变换后网格法线含 NaN/Infinity（${mesh.name}）。`, { entityId });
                }
            }
        }
    }

    /**
     * 把网格及来源记录加入输出，并累计顶点与面统计。
     * @param mesh 输出网格。
     * @param entityId 来源实体编号（可选）。
     * @param representationId 来源表示编号（可选）。
     */
    private pushMesh(mesh: Mesh, entityId?: number, representationId?: number): void {
        this.meshes.push(mesh);
        this.meshRecords.push({ mesh, entityId, representationId });
        this.vertexTotal += mesh.vertices.length / 4;
        this.faceTotal += mesh.faces.length;
    }

    /**
     * 将构建器中的面、线框与世界变换组装为最终网格（处理去重/变换/命名与统计），返回生成的网格名称列表。
     * @param builder 面网格构建器。
     * @param wire 线框累加器。
     * @param world 世界变换矩阵。
     * @param context 当前发射上下文。
     * @param baseName 基础网格名称。
     * @param entityId 来源实体编号。
     * @param entityType 来源实体类型名。
     */
    private finishGeometryMeshes(
        builder: MeshBuilder,
        wire: WireAccumulator,
        world: Mat4,
        context: EmissionContext,
        baseName: string,
        entityId: number,
        entityType: string
    ): string[] {
        const meshNames: string[] = [];
        const fullBase = `${context.path}/${baseName}`.replace(/\/+/g, "/");
        const needsTransform = !isIdentityMat4(world, 1e-12);
        if (builder.faceCount > 0) {
            const name = this.uniqueMeshName(fullBase);
            const mesh = builder.build(name, GeometryType.Mesh);
            if (needsTransform) {
                // 共享辅助函数会应用逆转置法线变换，并仅在发生镜像反射时翻转三角形绕序，
                // 以保持显式法线一致。
                transformMeshInPlace(mesh, world);
            }
            (mesh as any).__stepSourceType = entityType;
            this.assertFiniteMesh(mesh, entityId, entityType);
            this.pushMesh(mesh, entityId, context.repId);
            meshNames.push(name);
        }
        if (wire.lineCount > 0 && wire.builder.vertexCount > 0) {
            const name = this.uniqueMeshName(`${fullBase}_wire`);
            const mesh = wire.builder.build(name, GeometryType.Line);
            if (needsTransform) transformMeshInPlace(mesh, world);
            this.assertFiniteMesh(mesh, entityId, entityType);
            this.pushMesh(mesh, entityId, context.repId);
            meshNames.push(name);
        }
        if (meshNames.length > 0 && context.repId !== undefined) {
            const summary = this.repSummaries.get(context.repId);
            if (summary) summary.meshNames.push(...meshNames);
        }
        return meshNames;
    }

    /**
     * 按实体类型分发渲染几何项（三角化、B-rep、线框、映射项等），返回是否渲染了内容。
     * @param itemId 几何项实体编号。
     * @param context 当前发射上下文。
     */
    private renderGeometryItem(itemId: number, context: EmissionContext): boolean {
        const entity = this.requireEntity(itemId, "几何项");
        const types = this.doc.getTypeNames(itemId);
        const baseName = this.getItemName(itemId);
        const builder = new MeshBuilder({ dedupePositions: true, dedupeNormals: true, dedupeColors: true });
        const wire: WireAccumulator = {
            builder: new MeshBuilder({ dedupePositions: true }),
            lineCount: 0,
            pointCount: 0
        };
        let handled = false;
        let primaryType = types[0] ?? "UNKNOWN";
        let effectiveWorld = context.world;
        const reposition = this.hasRepositionedTessellatedLocation(itemId);
        if (reposition) effectiveWorld = multiplyMat4(reposition, context.world);
        const styleKey = this.styleForEntity(itemId, context.inheritedStyle)?.material.name ?? "";
        const rootDedup = context.rootDedup === true;
        let geometryKey: string | undefined;
        if (rootDedup) {
            // 同一几何项可能被多个表示共享（例如形状表示与验证/属性形状表示，或重复的根引用）。
            // 在给定世界变换 + 生效样式下只输出一次。显式的 MAPPED_ITEM / 装配实例
            // 始终按每个实例输出。非 rootDedup 路径无需计算 16 个 toFixed 格式化的键。
            geometryKey = `${itemId}|${styleKey}|${Array.from(effectiveWorld, value => (Math.abs(value) < 1e-12 ? 0 : Number(value.toFixed(7)))).join(",")}`;
            if (this.renderedGeometryKeys.has(geometryKey)) {
                this.deduplicatedGeometryCount++;
                return true;
            }
        }

        if (this.doc.hasType(itemId, "TESSELLATED_SOLID")) {
            primaryType = "TESSELLATED_SOLID";
            const args = this.requirePartArgs(itemId, primaryType, `表示 item #${itemId}`);
            this.renderTessellatedSolidContents(itemId, args, builder, context.inheritedStyle);
            handled = true;
        } else if (this.doc.hasType(itemId, "TESSELLATED_SHELL")) {
            primaryType = "TESSELLATED_SHELL";
            const args = this.requirePartArgs(itemId, primaryType, `表示 item #${itemId}`);
            this.renderTessellatedShellContents(itemId, primaryType, args, builder, context.inheritedStyle);
            handled = true;
        } else if (this.doc.hasType(itemId, "COMPLEX_TRIANGULATED_FACE")) {
            primaryType = "COMPLEX_TRIANGULATED_FACE";
            const args = this.requirePartArgs(itemId, primaryType, `表示 item #${itemId}`);
            this.renderTessellatedFace(itemId, primaryType, args, builder, context.inheritedStyle);
            handled = true;
        } else if (this.doc.hasType(itemId, "TRIANGULATED_FACE")) {
            primaryType = "TRIANGULATED_FACE";
            const args = this.requirePartArgs(itemId, primaryType, `表示 item #${itemId}`);
            this.renderTessellatedFace(itemId, primaryType, args, builder, context.inheritedStyle);
            handled = true;
        } else if (this.doc.hasType(itemId, "COMPLEX_TRIANGULATED_SURFACE_SET")) {
            primaryType = "COMPLEX_TRIANGULATED_SURFACE_SET";
            const args = this.requirePartArgs(itemId, primaryType, `表示 item #${itemId}`);
            this.renderTessellatedFace(itemId, primaryType, args, builder, context.inheritedStyle);
            handled = true;
        } else if (this.doc.hasType(itemId, "TRIANGULATED_SURFACE_SET")) {
            primaryType = "TRIANGULATED_SURFACE_SET";
            const args = this.requirePartArgs(itemId, primaryType, `表示 item #${itemId}`);
            this.renderTessellatedFace(itemId, primaryType, args, builder, context.inheritedStyle);
            handled = true;
        } else if (this.doc.hasType(itemId, "TESSELLATED_SURFACE_SET")) {
            primaryType = "TESSELLATED_SURFACE_SET";
            const args = this.requirePartArgs(itemId, primaryType, `表示 item #${itemId}`);
            this.renderTessellatedFace(itemId, primaryType, args, builder, context.inheritedStyle);
            handled = true;
        } else {
            handled = this.renderBrepItem(itemId, builder, wire, context.inheritedStyle, false);
        }
        if (!handled) return false;
        if (rootDedup) this.renderedGeometryKeys.add(geometryKey!);
        this.finishGeometryMeshes(builder, wire, effectiveWorld, context, baseName, itemId, primaryType);
        void entity;
        return true;
    }

    /**
     * 递归收集 STEP 值中引用的实体编号到集合。
     * @param value 待扫描的 STEP 值。
     * @param out 收集结果的输出集合。
     */
    private collectReferences(value: StepValue | undefined, out: Set<number>): void {
        if (value === undefined) return;
        if (Array.isArray(value)) {
            for (const item of value) this.collectReferences(item, out);
            return;
        }
        if (isStepRef(value)) {
            out.add(value.id);
            return;
        }
        if (isStepTyped(value)) {
            for (const arg of value.args) this.collectReferences(arg, out);
        }
    }

    /** 收集未被任何表示引用的独立几何实体，并作为独立网格输出。 */
    private collectStandaloneGeometry(): void {
        const candidates: number[] = [];
        for (const entity of this.doc.entities.values()) {
            if (valueParts(entity).some(part => STANDALONE_GEOMETRY_TYPES.has(part.type))) {
                candidates.push(entity.id);
            }
        }
        if (candidates.length === 0) return;
        const referenced = new Set<number>();
        const containerTypes = new Set<string>([
            ...STANDALONE_GEOMETRY_TYPES,
            "ORIENTED_OPEN_SHELL",
            "ORIENTED_FACE",
            "CONNECTED_FACE_SET",
            "CONNECTED_FACE_SUB_SET",
            "FACE_BOUND",
            "FACE_OUTER_BOUND",
            "EDGE_LOOP",
            "ORIENTED_EDGE"
        ]);
        for (const entity of this.doc.entities.values()) {
            if (!valueParts(entity).some(part => containerTypes.has(part.type))) continue;
            for (const part of valueParts(entity)) {
                for (const arg of part.args) this.collectReferences(arg, referenced);
            }
        }
        for (const info of this.repInfos.values()) {
            for (const itemId of info.items) referenced.add(itemId);
        }
        const rootName = this.resolvedModelName.name;
        for (const id of candidates) {
            if (referenced.has(id)) continue;
            const entity = this.doc.entities.get(id)!;
            const primaryType = valueParts(entity).find(part => STANDALONE_GEOMETRY_TYPES.has(part.type))?.type ?? "GEOMETRY";
            const name = this.getItemName(id);
            const meshStart = this.meshes.length;
            const handled = this.renderGeometryItem(id, {
                world: identityMat4(),
                path: this.uniquePath(`${rootName}/${name}`),
                inheritedStyle: undefined,
                stack: []
            });
            if (handled) {
                this.standaloneCount++;
                this.standaloneSummaries.push({
                    entityId: id,
                    type: primaryType,
                    name,
                    meshNames: this.meshes.slice(meshStart).map(mesh => mesh.name)
                });
            }
        }
    }

        /** 解析得到的模型名称与来源。 */
    private resolvedModelName: { 
        /** 模型名称。 */
        name: string; 
        /** 模型名称来源标识。 */
        source: string } = { name: "Model", source: "default" };

    /** 确定模型名称及其来源：options.name、主产品名或默认名称。 */
    private computeModelName(): { 
        /** 模型名称。 */
        name: string; 
        /** 模型名称来源标识。 */
        source: string } {
        const explicit = this.options.name?.trim();
        if (explicit) return { name: explicit, source: "options.name" };
        const product = this.primaryProductName();
        if (product) return { name: product, source: "product" };
        for (const repId of this.rootRepIds) {
            const name = this.repInfos.get(repId)?.name.trim();
            if (name) return { name, source: "representation" };
        }
        if (this.headerFileName?.trim()) return { name: this.headerFileName.trim(), source: "fileName" };
        if (this.options.baseUrl) {
            const base = basenameFromPath(this.options.baseUrl).replace(/\.[^.]+$/, "");
            if (base) return { name: base, source: "baseUrl" };
        }
        return { name: "Model", source: "default" };
    }

    /**
     * 按选择器（实体编号、引用字符串、representationId、网格名或对象）筛选布尔运算的操作数网格。
     * @param spec 操作数选择器。
     * @param role 操作数角色名称（用于错误/记录信息）。
     */
    private selectBooleanOperandMeshes(spec: StepBooleanOperandSpec, role: string): Array<{ 
        /** 候选操作数网格。 */
        mesh: Mesh; 
        /** 该网格的来源实体编号。 */
        entityId?: number; 
        /** 该网格的来源表示编号。 */
        representationId?: number }> {
        const candidates = this.meshRecords.filter(record =>
            record.mesh.faces.length > 0 && record.mesh.type !== GeometryType.Line
        );
        const matches =
            /**
             * 判断网格记录是否匹配给定的布尔操作数选择器。
             * @param record 候选网格记录。
             */
            (record: { 
            /** 候选操作数网格。 */
            mesh: Mesh; 
            /** 该网格的来源实体编号。 */
            entityId?: number; 
            /** 该网格的来源表示编号。 */
            representationId?: number }): boolean => {
            if (typeof spec === "number") return record.entityId === spec;
            if (typeof spec === "string") {
                const text = spec.trim();
                if (/^#\d+$/.test(text)) return record.entityId === Number(text.slice(1));
                return record.mesh.name === text || record.mesh.name.endsWith(`/${text}`) || record.mesh.name.split("/").pop() === text;
            }
            if (!spec || typeof spec !== "object") return false;
            if (spec.entityId !== undefined && record.entityId !== spec.entityId) return false;
            if (spec.representationId !== undefined && record.representationId !== spec.representationId) return false;
            if (spec.meshName !== undefined) {
                const text = spec.meshName;
                if (record.mesh.name !== text && record.mesh.name.split("/").pop() !== text) return false;
            }
            return true;
        };
        const found = candidates.filter(matches);
        if (found.length === 0) {
            throw new StepError(`STEP topology boolean: 操作数 ${role}=${JSON.stringify(spec)} 未匹配任何已渲染网格。`, {});
        }
        return found;
    }

    /** 在最终拓扑清理前执行实体布尔运算，随后做逐网格拓扑修复，并把统计写入 topologyStats。 */
    private applyTopologyAndBooleans(): void {
        const topology = this.options.topology ?? {};
        const enabled = topology.enabled !== false && topology.keepFacesIndependent !== true;
        this.topologyStats.enabled = enabled;
        // 实体布尔运算在最终逐网格拓扑清理之前，对已渲染的世界空间网格执行。
        // 选择器可以指向几何实体编号（如 MANIFOLD_SOLID_BREP 或 TESSELLATED_SOLID）、
        // 表示编号（装配层级）或输出的网格名称。

        const operations = topology.booleanOperations ?? [];
        for (let index = 0; index < operations.length; index++) {
            const op = operations[index];
            if (op.operation !== "union" && op.operation !== "intersection" && op.operation !== "difference") {
                throw new StepError(`STEP topology booleanOperations[${index}]: operation 必须为 union/intersection/difference，实际 ${String((op as any).operation)}。`, {});
            }
            const leftRecords = this.selectBooleanOperandMeshes(op.a, `[${index}].a`);
            const rightRecords = this.selectBooleanOperandMeshes(op.b, `[${index}].b`);
            const leftMesh = leftRecords.length === 1
                ? leftRecords[0].mesh
                : mergeStepMeshes(leftRecords.map(r => r.mesh), `boolean_${index}_a`);
            const rightMesh = rightRecords.length === 1
                ? rightRecords[0].mesh
                : mergeStepMeshes(rightRecords.map(r => r.mesh), `boolean_${index}_b`);
            const resultBase = op.resultName ?? `boolean_${op.operation}_${index + 1}`;
            const resultName = this.uniqueMeshName(resultBase);
            let resultMesh: Mesh;
            try {
                resultMesh = stepMeshBoolean(leftMesh, rightMesh, op.operation, resultName);
            } catch (error) {
                this.topologyStats.booleanOperations.push({
                    operation: op.operation,
                    a: String(typeof op.a === "object" ? JSON.stringify(op.a) : op.a),
                    b: String(typeof op.b === "object" ? JSON.stringify(op.b) : op.b),
                    resultMesh: null,
                    triangles: 0,
                    status: "failed",
                    reason: error instanceof Error ? error.message : String(error)
                });
                throw new StepError(`STEP topology booleanOperations[${index}] ${op.operation} 失败: ${error instanceof Error ? error.message : String(error)}`, {});
            }
            if (op.material) {
                for (const face of resultMesh.faces) face.material = op.material;
            }
            const operandMeshes = new Set<Mesh>([...leftRecords.map(r => r.mesh), ...rightRecords.map(r => r.mesh)]);
            if (op.keepOperands !== true) {
                for (let i = this.meshRecords.length - 1; i >= 0; i--) {
                    if (operandMeshes.has(this.meshRecords[i].mesh)) this.meshRecords.splice(i, 1);
                }
            }
            const firstSource = leftRecords[0];
            this.meshRecords.push({
                mesh: resultMesh,
                entityId: firstSource?.entityId,
                representationId: firstSource?.representationId
            });
            this.topologyStats.booleanOperations.push({
                operation: op.operation,
                a: String(typeof op.a === "object" ? JSON.stringify(op.a) : op.a),
                b: String(typeof op.b === "object" ? JSON.stringify(op.b) : op.b),
                resultMesh: resultMesh.name,
                triangles: resultMesh.faces.length,
                status: "applied"
            });
            this.warn(`STEP 实体布尔 ${op.operation}: ${resultName} 生成 ${resultMesh.faces.length} 个三角形。`);
        }
        if (enabled) {
            const repairOptions: StepTopologyOptions = { ...topology };
            delete (repairOptions as any).booleanOperations;
            for (const record of this.meshRecords) {
                if (record.mesh.type === GeometryType.Line || record.mesh.faces.length === 0) continue;
                const sourceType = String((record.mesh as any).__stepSourceType ?? "");
                const isTessellated = /^(?:COMPLEX_)?(?:TESSELLATED|TRIANGULATED)_/.test(sourceType);
                const perMeshOptions: StepTopologyOptions = isTessellated
                    ? {
                        ...repairOptions,
                        repairTJunctions: false,
                        removeDuplicateFaces: topology.removeDuplicateFaces === true,
                        splitNonManifoldEdges: topology.splitNonManifoldEdges === true,
                        orientFaces: topology.orientFaces === true
                    }
                    : (sourceType === "BREP_WITH_VOIDS"
                        ? { ...repairOptions, orientClosedComponentsOutward: false }
                        : repairOptions);
                record.mesh = repairStepMesh(record.mesh, perMeshOptions, this.topologyStats);
            }
        }
        this.meshes.length = 0;
        this.vertexTotal = 0;
        this.faceTotal = 0;
        for (const record of this.meshRecords) {
            this.meshes.push(record.mesh);
            this.vertexTotal += record.mesh.vertices.length / 4;
            this.faceTotal += record.mesh.faces.length;
        }
        if (enabled) {
            const st = this.topologyStats;
            if (st.weldedVertices > 0 || st.tJunctionsSplit > 0 || st.nonManifoldEdgesRepaired > 0 || st.selfIntersectionsRepaired > 0 || st.facesFlipped > 0) {
                this.warn(`STEP 拓扑修复: 焊接 ${st.weldedVertices} 顶点，拆分 ${st.tJunctionsSplit} 个 T 接缝，修复 ${st.nonManifoldEdgesRepaired} 条非流形边，翻转 ${st.facesFlipped} 个面绕序，修复 ${st.selfIntersectionsRepaired} 个自交实体（检测到 ${st.selfIntersectionsDetected} 对自交三角形）。`);
            }
            if (st.selfIntersectionsDetected > 0 && st.selfIntersectionsRepaired === 0) {
                this.warn(`STEP 拓扑修复: 检测到 ${st.selfIntersectionsDetected} 对自交三角形（开放曲面或未启用自交修复，仅记录检测结果）。`);
            }
        }
    }

        /** 单位换算应用结果。 */
    private unitApplication: {
                /** 是否实际应用了单位缩放。 */
        applied: boolean;
                /** 源长度单位名称（未知为 null）。 */
        sourceUnit: string | null;
                /** 源单位到毫米的换算倍率。 */
        sourceScaleToMm: number;
                /** 目标单位名称。 */
        targetUnit: string | null;
                /** 目标单位到毫米的换算倍率。 */
        targetScaleToMm: number | null;
                /** 实际应用到坐标的缩放倍率。 */
        scaleFactor: number;
                /** 是否使用了显式 unitScale。 */
        unitScaleExplicit: boolean;
                /** 未缩放或回退的原因说明。 */
        reason?: string;
    } = {
        applied: false,
        sourceUnit: null,
        sourceScaleToMm: 1,
        targetUnit: null,
        targetScaleToMm: null,
        scaleFactor: 1,
        unitScaleExplicit: false
    };

    /** 按显式 unitScale 或源长度单位缩放全部网格坐标，并记录 unitApplication 的换算结果。 */
    private applyUnitScaling(): void {
        const primary = this.primaryUnit;
        const explicitScale = this.options.unitScale;
        if (explicitScale !== undefined) {
            if (typeof explicitScale !== "number" || !Number.isFinite(explicitScale) || !(explicitScale > 0)) {
                throw new RangeError(`STEP unitScale 必须为正有限数，实际 ${String(explicitScale)}。`);
            }
        }
        const targetScaleMap: Record<string, { 
            /** 本次显式单位缩放的倍率。 */
            scale: number; 
            /** 目标单位的规范显示标签（如 mm、in）。 */
            label: string }> = {
            mm: { scale: 1, label: "mm" }, millimeter: { scale: 1, label: "mm" }, millimetre: { scale: 1, label: "mm" },
            m: { scale: 1000, label: "m" }, meter: { scale: 1000, label: "m" }, metre: { scale: 1000, label: "m" },
            cm: { scale: 10, label: "cm" }, um: { scale: 0.001, label: "um" }, km: { scale: 1_000_000, label: "km" },
            in: { scale: 25.4, label: "in" }, inch: { scale: 25.4, label: "in" }, inches: { scale: 25.4, label: "in" },
            ft: { scale: 304.8, label: "ft" }, foot: { scale: 304.8, label: "ft" }, feet: { scale: 304.8, label: "ft" },
            yd: { scale: 914.4, label: "yd" }, mil: { scale: 0.0254, label: "mil" }
        };
        let factor = 1;
        let targetUnitLabel: string | null = null;
        let targetScaleToMm: number | null = null;
        let applied = false;
        let reason: string | undefined;
        if (explicitScale !== undefined) {
            factor = explicitScale;
            applied = true;
            targetUnitLabel = null;
            targetScaleToMm = primary ? primary.unitScaleToMm / explicitScale : null;
        } else if (this.options.applyUnits === true) {
            const rawTarget = (this.options.targetUnit ?? "mm").trim().toLowerCase();
            const info = targetScaleMap[rawTarget];
            if (!info) {
                throw new RangeError(`STEP targetUnit 不受支持（${this.options.targetUnit}）；支持 mm/m/cm/um/km/in/inch/ft/yd/mil。`);
            }
            targetUnitLabel = info.label;
            targetScaleToMm = info.scale;
            if (primary && Number.isFinite(primary.unitScaleToMm) && primary.unitScaleToMm > 0) {
                factor = primary.unitScaleToMm / info.scale;
                applied = true;
            } else {
                factor = 1;
                applied = false;
                reason = "源长度单位未知，未缩放坐标";
                this.warn("applyUnits:true 但源文件长度单位未知，保持坐标不变（scaleFactor=1）。");
            }
        }
        if (applied && factor !== 1) {
            for (const mesh of this.meshes) {
                const v = mesh.vertices;
                for (let i = 0; i < v.length; i += 4) {
                    v[i] *= factor;
                    v[i + 1] *= factor;
                    v[i + 2] *= factor;
                }
            }
        }
        this.unitApplication = {
            applied,
            sourceUnit: primary?.unit ?? null,
            sourceScaleToMm: primary?.unitScaleToMm ?? 1,
            targetUnit: targetUnitLabel,
            targetScaleToMm,
            scaleFactor: factor,
            unitScaleExplicit: explicitScale !== undefined,
            reason
        };
    }

    /** 执行完整加载流水线：提取头部与单位、收集样式、构建表示、渲染所有根表示与独立几何、回退样式、拓扑/布尔、单位缩放，最后组装 Model 与 metadata。 */
    public run(): Model {
        this.extractHeader();
        this.extractUnits();
        this.collectStyles();
        this.buildRepresentations();
        this.resolvedModelName = this.computeModelName();
        this.modelNameSource = this.resolvedModelName.source;

        for (const repId of this.rootRepIds) {
            const info = this.repInfos.get(repId)!;
            const productName = this.repProductName.get(repId) || info.name || `representation_${repId}`;
            const rootPath = this.uniquePath(productName);
            this.renderRepresentation(repId, {
                world: identityMat4(),
                path: rootPath,
                inheritedStyle: undefined,
                stack: [],
                repId,
                rootDedup: true
            });
        }

        // 未放置在任何表示中的几何项仍具有明确定义的恒等坐标系。
        this.collectStandaloneGeometry();

        if (this.coordinateApproximationCount.value > 0) {
            this.warn(`共有 ${this.coordinateApproximationCount.value} 处曲线边界/边被采样为折线（CIRCLE/ELLIPSE 按角度采样，B-spline/Bezier/NURBS 及扫掠曲线按弦高自适应采样）。`);
        }
        this.finishStyleFallback();
        this.applyTopologyAndBooleans();
        this.applyUnitScaling();

        const model = createEmptyModel(this.resolvedModelName.name, "step");
        model.meshes = this.meshes;
        model.materials = this.materials;
        model.materialLibraries = [];

        const triangleTotal = this.meshes.reduce(
            (sum, mesh) => sum + mesh.faces.reduce((s, face) => s + Math.max(0, face.vertexIndices.length - 2), 0),
            0
        );
        const primary = this.primaryUnit;
        const metadata: StepMetadata = {
            format: "step",
            upAxis: "Z",
            version: this.protocol ?? "STEP",
            stepVersion: this.protocol ?? "STEP",
            protocol: this.protocol,
            schema: this.schemaRaw,
            schemaName: this.schemaName,
            schemaIdentifiers: [...this.schemaIdentifiers],
            implementationLevel: this.implementationLevel,
            header: {
                description: [...this.headerDescription],
                fileName: this.headerFileName,
                timeStamp: this.headerTimeStamp,
                author: [...this.headerAuthor],
                organization: [...this.headerOrganization],
                preprocessorVersion: this.headerPreprocessor,
                originatingSystem: this.headerOriginatingSystem,
                authorization: this.headerAuthorization,
                records: this.doc.header.map(record => record.type)
            },
            part21: {
                dataSections: this.doc.dataSectionCount,
                entityCount: this.doc.entities.size,
                headerRecordCount: this.doc.header.length,
                maxNestingDepth: this.limits.maxNestingDepth,
                anchorCount: this.doc.anchors.length,
                referenceCount: this.doc.references.length
            },
            unit: primary?.unit ?? null,
            unitSourceName: primary?.sourceName ?? null,
            unitSymbol: primary?.unitSymbol ?? null,
            unitScaleToMm: primary?.unitScaleToMm ?? 1,
            unitKnown: !!primary,
            units: this.topLevelUnits.map(unit => ({ ...unit })),
            styles: this.styleRecords.map(record => ({
                ...record,
                sourceColor: [record.sourceColor[0], record.sourceColor[1], record.sourceColor[2]] as [number, number, number],
                color: [record.color[0], record.color[1], record.color[2]] as [number, number, number]
            })),
            styleFallbackApplied: this.styleFallbackApplied,
            warnings: [...this.warnings],
            warningCount: this.warningCount,
            limitations: this.limitations.map(record => ({ ...record })),
            limitationCount: this.limitationCount,
            occurrences: this.occurrences.map(record => ({
                ...record,
                worldTransform: [...record.worldTransform]
            })),
            anchors: this.doc.anchors.map(anchor => ({
                name: anchor.name,
                value: anchor.value,
                tags: { ...anchor.tags }
            })),
            references: this.doc.references.map(reference => ({ ...reference })),
            annotations: this.annotations.map(record => ({
                ...record,
                referencedTexts: record.referencedTexts ? [...record.referencedTexts] : undefined
            })),
            annotationCount: this.annotationCount,
            tessellation: { ...this.tessellation },
            unitApplication: { ...this.unitApplication },
            appliedUnitScale: this.unitApplication.scaleFactor,
            targetUnit: this.unitApplication.targetUnit,
            offsetSelfIntersectionClipped: this.offsetSelfIntersectionClipped,
            selfIntersectionRepairs: this.selfIntersectionRepairs,
            boundaryProjectionRepairs: this.boundaryProjectionRepairs,
            inferredClosedLoops: this.inferredClosedLoops,
            planarFaceRepairs: this.planarFaceRepairs,
            offsetSurfaces: this.offsetSurfaceRecords.map(record => ({ ...record })),
            signatures: this.signatureRecords.map(record => ({
                ...record,
                digestAlgorithms: [...record.digestAlgorithms],
                errors: [...record.errors],
                signers: record.signers.map(s => ({
                    ...s,
                    certificateChain: [...s.certificateChain],
                    errors: [...s.errors]
                }))
            })),
            signatureCount: this.signatureRecords.length,
            topology: {
                ...this.topologyStats,
                booleanOperations: this.topologyStats.booleanOperations.map(op => ({ ...op }))
            },
            external: {
                files: this.doc.externalFiles.map(file => ({ ...file })),
                fileCount: this.doc.externalFiles.length,
                resources: this.doc.externalResources.map(resource => ({
                    ...resource,
                    value: resource.value === undefined ? undefined : JSON.parse(JSON.stringify(resource.value))
                })),
                resourceCount: this.doc.externalResources.length,
                resolvedCount: this.doc.externalResources.filter(r => r.status === "resolved").length,
                missingCount: this.doc.externalResources.filter(r => r.status === "missing" || r.status === "null" || r.status === "skipped").length,
                errorCount: this.doc.externalResources.filter(r => r.status === "error" || r.status === "cycle").length,
                resolvedAnchors: this.doc.resolvedAnchors.map(anchor => ({
                    name: anchor.name,
                    sourceUri: anchor.sourceUri,
                    value: anchor.value,
                    tags: { ...anchor.tags }
                })),
                anchors: this.doc.externalAnchors.map(anchor => ({
                    ...anchor,
                    value: JSON.parse(JSON.stringify(anchor.value)),
                    tags: JSON.parse(JSON.stringify(anchor.tags))
                })),
                references: this.doc.externalReferences.map(ref => ({ ...ref }))
            },
            representations: Array.from(this.repSummaries.values()).map(summary => ({
                ...summary,
                meshNames: [...summary.meshNames]
            })),
            derivedMeshes: this.meshes.length,
            geometry: {
                meshes: this.meshes.length,
                vertices: this.vertexTotal,
                faces: this.faceTotal,
                triangles: triangleTotal,
                materials: Object.keys(this.materials).length
            },
            counts: {
                entities: this.doc.entities.size,
                coordinateLists: this.coordsCache.size,
                shapeRepresentations: this.repInfos.size,
                assemblyUsages: this.nauoMap.size,
                styledItems: this.styleRecords.length
            },
            limits: { ...this.limits },
            modelNameSource: this.modelNameSource,
            representationStrategy:
                "Representations referenced by MAPPED_ITEM or assembly usages are rendered only through those occurrences; every top-level representation is traversed once; geometry items referenced by no representation are emitted as standalone roots. Geometry items directly shared by multiple top-level representations at the same world transform and effective style are emitted once; MAPPED_ITEM and assembly occurrences are always emitted per instance (cloned arrays), even when transforms coincide. Source coordinates/winding are preserved; units/up-axis are metadata-only.",
            assemblies: this.assemblyRecords.map(record => ({
                ...record,
                localTransform: [...(record.localTransform as number[])]
            })),
            standaloneGeometry: this.standaloneSummaries.map(record => ({
                ...record,
                meshNames: [...(record.meshNames as string[])]
            })),
            productName: this.primaryProductName() ?? null,
            coordinateApproximationCount: this.coordinateApproximationCount.value,
            deduplicatedGeometryCount: this.deduplicatedGeometryCount,
            sourceUrl: this.options.baseUrl ?? null
        };
        model.metadata = metadata;
        // 所有数组已符合 TypedArray 契约；此处也验证幂等性。
        return toTypedArrays(model);
    }
}

/**
 * 由 AbortSignal 生成取消错误：优先返回 signal.reason，否则构造 AbortError DOMException/Error。
 * @param signal 触发取消的 AbortSignal。
 */
function abortError(signal: AbortSignal): Error {
    const reason = (signal as any).reason;
    if (reason instanceof Error) return reason;
    if (typeof DOMException !== "undefined") {
        return new DOMException("STEP load 已取消", "AbortError");
    }
    const error = new Error("STEP load 已取消");
    error.name = "AbortError";
    return error;
}

/**
 * 预扫描文档中的纹理资源并异步加载，返回 URI 到字节的映射；加载失败不致命，仅记录到样式元数据。
 * @param doc 已解析的 Part 21 文档。
 * @param options 加载选项（fetch/资源加载器等）。
 * @param baseUrl 解析相对纹理 URI 的基准 URL。
 */
async function preloadStepTextureResources(
    doc: StepDocument,
    options: StepLoadOptions,
    baseUrl: string
): Promise<Map<string, Uint8Array>> {
    const resources = new Map<string, Uint8Array>();
    const uris = new Set<string>();
    const scan =
        /**
         * 递归扫描带纹理上下文的 STEP 值，收集其中的图像文件或 URL。
         * @param value 待扫描的 STEP 值。
         * @param insideTexture 当前是否位于纹理样式子树中。
         */
        (value: StepValue, insideTexture: boolean): void => {
        if (!insideTexture) return;
        if (Array.isArray(value)) { for (const v of value) scan(v, true); return; }
        if (isStepTyped(value)) { for (const a of value.args) scan(a, true); return; }
        if (isStepRef(value)) {
            const entity = doc.getEntity(value.id);
            if (!entity) return;
            for (const part of entity.parts) {
                const isTexture = part.type.includes("TEXTURE") || part.type === "STYLED_TESSELLATED_FACE_OR_SURFACE_WITH_SINGLE_TEXTURE";
                for (const arg of part.args) scan(arg, isTexture || part.type.includes("STYLE"));
            }
            return;
        }
        if (typeof value === "string") {
            const text = value.trim();
            if (!text || /^data:/i.test(text)) return;
            if (/\.(png|jpe?g|tiff?|bmp|gif|webp|tga|exr)(?:[?#].*)?$/i.test(text) || /^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
                uris.add(text);
            }
        }
    };
    for (const current of [doc, ...doc.externalDocuments]) {
        for (const entity of current.entities.values()) {
            for (const part of entity.parts) {
                if (!part.type.includes("TEXTURE")) continue;
                for (const arg of part.args) scan(arg, true);
            }
        }
        if (current.rawSignatures.length > 0) {
            // 不对签名载荷做纹理处理
        }
    }
    if (uris.size === 0) return resources;
    await Promise.all(Array.from(uris).map(async uri => {
        try {
            const resolved = resolveResourceUrl(baseUrl, uri);
            const data = await lookupResource(uri, options, baseUrl, true);
            if (data === undefined) return;
            const bytes = data instanceof Uint8Array ? data : resourceToBytes(data);
            resources.set(uri, bytes);
            resources.set(resolved, bytes);
        } catch {
            // 纹理获取是尽力而为的；metadata.styles 会记录缺失或 embedded=false。
        }
    }));
    return resources;
}

export class STEPLoader {
    /**
     * 判断文档是否包含需要外部解析的 REFERENCE、资源值、值实例引用或常量引用。
     * @param doc 待检查的文档。
     */
    private documentHasExternalSymbols(doc: StepDocument): boolean {
        if (doc.references.length > 0) return true;
        const visit =
            /**
             * 递归检查 STEP 值是否包含外部符号引用（资源、值引用或常量引用）。
             * @param value 待检查的 STEP 值。
             */
            (value: StepValue): boolean => {
            if (Array.isArray(value)) return value.some(visit);
            if (isStepResource(value) || isStepValueRef(value) || isStepConstantRef(value)) return true;
            if (isStepTyped(value)) return value.args.some(visit);
            return false;
        };
        for (const entity of doc.entities.values()) {
            for (const part of entity.parts) {
                if (part.args.some(visit)) return true;
            }
        }
        return false;
    }

    /**
     * 根据 options.verifySignatures 解析或验证文档（含外部文档）中的 SIGNATURE 段，返回重新编号的记录列表。
     * @param doc 根文档。
     * @param options STEP 加载选项。
     */
    private signatureRecordsFor(doc: StepDocument, options: StepLoadOptions): StepSignatureVerificationRecord[] {
        const option = options.verifySignatures;
        const verifyRequest = option === true || (!!option && typeof option === "object");
        const wantMetadata = verifyRequest || doc.rawSignatures.length > 0;
        if (!wantMetadata) return [];
        const records: StepSignatureVerificationRecord[] = [];
        const docs: StepDocument[] = [doc, ...(doc.externalDocuments ?? [])];
        for (const current of docs) {
            if (current.rawSignatures.length === 0) continue;
            const part = verifyRequest
                ? verifyStepSignatures(current, option as boolean | StepSignatureVerificationOptions)
                : inspectStepSignatures(current);
            for (const record of part) {
                records.push({ ...record, index: records.length });
            }
        }
        return records;
    }

    /**
     * 创建加载流水线并执行，返回最终的 Model 对象。
     * @param doc 已解析文档。
     * @param limits 解析限制。
     * @param options 加载选项。
     */
    private buildModel(
        doc: StepDocument,
        limits: StepParseLimits,
        options: StepLoadOptions
    ): Model {
        const signatures = this.signatureRecordsFor(doc, options);
        const pipeline = new StepPipeline(doc, limits, options, signatures);
        return pipeline.run();
    }

    /**
     * 同步解析 STEP 交换结构（文本或二进制），按选项解析外部资源并执行完整管线后返回 Model。
     * @param content STEP 文件内容（字符串或二进制缓冲区）。
     * @param options STEP 加载选项。
     */
    public parse(content: string | ArrayBuffer | ArrayBufferView, options: StepLoadOptions = {}): Model {
        const limits = resolveStepLimits(options.limits);
        const doc = parsePart21(content, limits);
        doc.sourceUri = options.baseUrl;
        const hasResolver = hasStepSyncExternalResolver(options as any);
        const hasSymbols = this.documentHasExternalSymbols(doc);
        const shouldResolve = options.resolveExternalResources === true || (hasResolver && hasSymbols);
        if (shouldResolve) {
            resolveStepExternalResourcesSync(doc, doc.sourceText, limits, {
                baseUrl: options.baseUrl,
                resources: options.resources,
                resolveResource: options.resolveResource,
                resourceLoader: options.resourceLoader,
                fetch: options.fetch,
                signal: options.signal,
                limits: options.limits,
                externalResourcePolicy: options.externalResourcePolicy,
                externalMaxDepth: options.externalMaxDepth,
                externalMaxResources: options.externalMaxResources,
                externalMaxTotalBytes: options.externalMaxTotalBytes
            });
        }
        return this.buildModel(doc, limits, options);
    }

    /**
     * 异步加载并解析 STEP 文件（支持 fetch、资源表、data URI、取消信号与 baseUrl），返回 Model。
     * @param url STEP 文件 URL 或资源标识符。
     * @param options STEP 加载选项。
     */
    public async load(url: string, options: StepLoadOptions = {}): Promise<Model> {
        // 主文件成功定位后，所有相对外部资源都应以主文件的实际 URL 为基准，
        // 而不是仍以调用方提供的目录级 baseUrl 为基准。
        const baseUrl = resolveResourceUrl(options.baseUrl, url) || options.baseUrl || url;
        if (options.signal?.aborted) throw abortError(options.signal);
        let resource;
        try {
            resource = await requireResource(
                url,
                { ...options, format: options.format ?? "step" },
                options.baseUrl,
                true
            );
        } catch (error) {
            if (options.signal?.aborted) throw abortError(options.signal);
            throw error;
        }
        if (options.signal?.aborted) throw abortError(options.signal);
        const limits = resolveStepLimits(options.limits);
        const doc = parsePart21(resource, limits);
        doc.sourceUri = baseUrl;
        const shouldResolve = options.resolveExternalResources !== false && this.documentHasExternalSymbols(doc);
        if (shouldResolve) {
            await resolveStepExternalResources(doc, doc.sourceText, limits, {
                baseUrl,
                resources: options.resources,
                resolveResource: options.resolveResource,
                resourceLoader: options.resourceLoader,
                fetch: options.fetch,
                signal: options.signal,
                limits: options.limits,
                externalResourcePolicy: options.externalResourcePolicy,
                externalMaxDepth: options.externalMaxDepth,
                externalMaxResources: options.externalMaxResources,
                externalMaxTotalBytes: options.externalMaxTotalBytes
            });
        }
        if (options.signal?.aborted) throw abortError(options.signal);
        const preloadedTextures = await preloadStepTextureResources(doc, options, baseUrl);
        const effectiveOptions: StepLoadOptions = preloadedTextures.size > 0
            ? { ...options, format: "step", baseUrl, __textureResources: preloadedTextures } as StepLoadOptions
            : { ...options, format: "step", baseUrl };
        return this.buildModel(doc, limits, effectiveOptions);
    }
}

export default STEPLoader;
