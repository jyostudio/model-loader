/**
 * IGES 5.3 / 6.0 加载器（Initial Graphics Exchange Specification，Fixed ASCII）。
 *
 * 输出统一 Model（model.format = "iges"）：保留源坐标（不做单位/轴上换算），
 * 在 metadata 中记录版本、单位标志/名称、unitScaleToMm、modelSpaceScale、upAxis="Z"、
 * 不支持的实体类型、裁剪限制与告警。
 *
 * 支持的实体与策略详见 ./README.md。
 */
import { Vector3 } from "@jyostudio/math";
import type { ModelLoadOptions } from "../../core/load-options.js";
import { GeometryType, type Curve, type Material, type Mesh, type Model } from "../../core/model.js";
import { toTypedArrays } from "../../core/typed-model.js";
import { MeshBuilder, createEmptyModel } from "../../utils/geometry.js";
import { basenameFromPath, requireResource } from "../../utils/resource.js";
import { tryInvertMat4 } from "../../utils/transform.js";
import {
    IGES_LIMITS,
    IGES_UNITS,
    IGES_VERSION_NAMES,
    decodeIgesInput,
    entityContext,
    parseIgesText,
    parseTrailingGroups,
    readInt,
    readPointer,
    readReal,
    readRealArray,
    readString,
    resolveCustomUnitScale,
    type IGESDirectoryEntry,
    type IGESEntity,
    type IGESParsedFile
} from "./iges-parser.js";
import {
    applyMat4Point,
    clamp,
    defaultCurveSteps,
    defaultSurfaceSteps,
    distance3,
    evaluateNurbsCurveDerivatives,
    evaluateNurbsSurface,
    evaluateNurbsSurfaceDerivatives,
    evaluateSurfaceNormal,
    identityMat,
    isIdentityMat,
    multiplyRowMat4,
    newellNormal,
    normalizeVec3,
    planeBasisFromNormal,
    planeBasisFromNormalAndRef,
    pointInPolygon2D,
    sampleArc2D,
    sampleNurbsCurve2D,
    sampleNurbsCurve3D,
    signedArea2D,
    transformPoints,
    triangulatePlanarPolygons,
    vecAdd,
    vecCross,
    vecDot,
    vecScale,
    vecSub,
    type IgesNurbsCurveData,
    type IgesNurbsSurfaceData,
    type Vec2,
    type Vec3
} from "./iges-math.js";
import {
    buildBlockMesh,
    buildConicArcEvaluator,
    buildCylinderConeMesh,
    buildEllipsoidMesh,
    buildExtrusionMesh,
    buildRevolvedMesh,
    buildSphereMesh,
    buildTorusMesh,
    buildWedgeMesh,
    csgIntersect,
    csgSubtract,
    csgUnion,
    evaluateParametricCurve112,
    evaluateParametricCurve112Derivatives,
    evaluateParametricSurface114,
    evaluateParametricSurface114Derivatives,
    invertParamSurfaceNumerically,
    mergeTriangleMeshes,
    repairTriangleMeshTopology,
    sampleConicArc,
    sampleParametricCurve112,
    triangulateUVLoops,
    type IgesParametricCurve112,
    type IgesParametricSurface114,
    type MeshRepairStats,
    type TriangleMeshData
} from "./iges-advanced.js";

// ---------------------------------------------------------------------------
// 常量与内部类型
// ---------------------------------------------------------------------------

/** IGES 程序化曲面参数曲线（pcurve）参数约定。 */
export type IGESPcurveParameterization = "auto" | "normalized" | "native";
/** IGES pcurve 角度单位约定（角度制写出器自动识别/强制）。 */
export type IGESPcurveAngleUnits = "auto" | "radians" | "degrees";
/** 无界几何（110 Form 1/2、144 N1=0）的显示域选项。 */
export interface IGESDisplayDomain {
    /** 无界曲面 u 方向的显式参数域区间（优先于 `unboundedExtent`）。 */
    u?: [number, number];
    /** 无界曲面 v 方向的显式参数域区间（优先于 `unboundedExtent`）。 */
    v?: [number, number];
}
/** CSG 原始体细分精度（可传数字统一缩放，或按实体类型指定）。 */
export interface IGESCsgResolution {
    /** 统一细分倍率（1 = 默认高精度，0.5 = 减半，2 = 加倍）；默认 1。 */
    scale?: number;
    /** 圆柱（154）的圆周细分段数覆盖值。 */
    cylinder?: number;
    /** 圆锥（156）的圆周细分段数覆盖值。 */
    cone?: number;
    /** 球体（158）经度与纬度方向的细分段数覆盖值 `[u, v]`。 */
    sphere?: [number, number];
    /** 环面（160）环向与管截面方向的细分段数覆盖值 `[u, v]`。 */
    torus?: [number, number];
    /** 椭球（168）经度与纬度方向的细分段数覆盖值 `[u, v]`。 */
    ellipsoid?: [number, number];
    /** 旋转体（162）环向细分段数覆盖值。 */
    revolve?: number;
}
/** Binary IGES 非规范 writer 兼容选项。 */
export interface IGESBinaryOptions {
    /** Binary IGES 的字节序覆盖；`auto` 表示自动探测。 */
    endian?: "auto" | "big" | "little";
    /** format 5 相对字节指针宽度（字节）。 */
    pointerWidth?: "auto" | 2 | 3 | 4;
    /** DE 记录 4 字节字节数计数宽度。 */
    recordCountWidth?: "auto" | 3 | 4;
    /** 节/记录对齐填充。 */
    padding?: "auto" | "none" | 2 | 4 | 8;
    /** 控制字节 REPEAT 字段编码：minus-one（规范，数量-1）或 count（非规范直接数量）。 */
    repeatEncoding?: "auto" | "minus-one" | "count";
    /** 实数编码：iges（Appendix H 归一化尾数）或 ieee754。 */
    realEncoding?: "auto" | "iges" | "ieee754";
}
/** IGESLoader 扩展加载选项（在共享 ModelLoadOptions 之上）。 */
export interface IGESLoadOptions extends ModelLoadOptions {
    /** 无界直线/无界曲面的显式显示长度（正值，目录坐标单位）。 */
    unboundedExtent?: number;
    /** unboundedExtent 的别名。 */
    displaySize?: number;
    /** 无界参数曲面的显式参数域（优先于 unboundedExtent）。 */
    domain?: IGESDisplayDomain;
    /** B-Rep 三角网格拓扑修复（默认 true）：焊接/去重/绕序一致/非流形拆分。 */
    repairBrepTopology?: boolean;
    /** B-Rep 顶点焊接容差（绝对坐标单位）；省略按包围盒自动。 */
    brepWeldTolerance?: number;
    /** 程序化曲面 pcurve 参数域约定（默认 auto）。 */
    pcurveParameterization?: IGESPcurveParameterization;
    /** pcurve 角度单位（默认 auto）。 */
    pcurveAngleUnits?: IGESPcurveAngleUnits;
    /** ISOP=1 时交换 pcurve 的 (u,v) 分量（适配非规范写出器）。 */
    pcurveIsoparametricSwap?: boolean;
    /** CSG 原始体细分精度。 */
    csgResolution?: number | IGESCsgResolution;
    /** CSG 自适应精度（按曲率加密；默认 true）。 */
    csgAdaptive?: boolean;
    /** Binary IGES 兼容选项。 */
    binary?: IGESBinaryOptions;
}

/** IGES Model.metadata 稳定字段（其余扩展字段见 README.md）。 */
export interface IGESMetadata {
    /** 模型格式标识，固定为 `iges`。 */
    format: "iges";
    /** IGES 版本名称（如 `5.3` 或标准名称）。 */
    version: string;
    /** 经规范截断后实际采用的版本标志（1..11）。 */
    versionFlag: number;
    /** 源文件 Global 字段声明的原始版本标志（可能越界）。 */
    declaredVersionFlag: number;
    /** 解析得到的规范单位名（如 `inch`、`millimeter`、`custom`、`unknown`）。 */
    unit: string;
    /** 源文件 Global 字段 14 声明的单位标志。 */
    unitFlag: number;
    /** 源文件声明的单位名称文本。 */
    unitName: string;
    /** 单位换算到毫米的倍率；未知自定义单位为 `null`。 */
    unitScaleToMm: number | null;
    /** Global 字段 13 的模型空间比例（仅记录，不缩放坐标）。 */
    modelSpaceScale: number;
    /** 源格式约定的向上轴，IGES 固定为 `Z`。 */
    upAxis: "Z";
    /** 坐标是否保持源数值不做缩放（IGES 恒为 `true`）。 */
    coordinatesUnscaled: boolean;
    /** Global 字段 19 的建模器最小分辨率。 */
    minimumResolution: number;
    /** Global 字段 20 的模型坐标近似最大绝对值。 */
    approximateMaximumCoordinate: number;
    /** 不支持的实体类型号列表（最多保留 128 种）。 */
    unsupportedEntityTypes: number[];
    /** 按实体类型号统计的不支持实体数量。 */
    unsupportedEntityCounts: { [type: number]: number };
    /** 不支持的实体总数（不受样本截断影响）。 */
    unsupportedEntityTotal: number;
    /** 按 `type/form` 键统计的已跳过不支持 Form 数量。 */
    skippedFormCounts: { [key: string]: number };
    /** 解析与构建告警文本列表（最多保留 64 条）。 */
    warnings: string[];
    /** 解析与构建告警总条数（不受保留条数截断）。 */
    warningCount: number;
    /** 解析与构建限制文本列表（最多保留 64 条）。 */
    limitations: string[];
    /** 解析与构建限制总条数（不受保留条数截断）。 */
    limitationCount: number;
    [key: string]: any;
}

const MAX_TOTAL_VERTICES = 1_500_000;
const MAX_TOTAL_FACES = 2_000_000;
const MAX_CURVE_DEPTH = 16;
const MAX_TRANSFORM_DEPTH = 32;
const MAX_SUBFIGURE_DEPTH = 32;
const MAX_TRIM_DEPTH = 4;
const MAX_TRIM_CELLS = 200_000;
const META_SAMPLE_LIMIT = 64;

const SUPPORTED_ENTITY_TYPES = new Set<number>([
    100, 102, 104, 106, 108, 110, 112, 114, 116, 118, 120, 122, 123, 124, 126, 128, 140,
    141, 142, 143, 144, 150, 152, 154, 156, 158, 160, 162, 164, 168,
    180, 182, 184, 186, 190, 192, 194, 196, 198, 308, 314, 402, 406, 408,
    502, 504, 508, 510, 514
]);
const ROOT_ENTITY_TYPES = new Set<number>([
    100, 102, 104, 106, 108, 110, 112, 114, 116, 118, 120, 122, 126, 128, 140,
    142, 143, 144, 150, 152, 154, 156, 158, 160, 162, 164, 168,
    180, 182, 184, 186, 190, 192, 194, 196, 198, 402, 408
]);

const STANDARD_COLORS: { [colorNumber: number]: { 
    /** 标准颜色的规范名称（如 `IGES_RED`）。 */
    name: string; 
    /** 标准颜色的归一化 RGB 三元组。 */
    rgb: [number, number, number] } } = {
    1: { name: "IGES_BLACK", rgb: [0, 0, 0] },
    2: { name: "IGES_RED", rgb: [1, 0, 0] },
    3: { name: "IGES_GREEN", rgb: [0, 1, 0] },
    4: { name: "IGES_BLUE", rgb: [0, 0, 1] },
    5: { name: "IGES_YELLOW", rgb: [1, 1, 0] },
    6: { name: "IGES_MAGENTA", rgb: [1, 0, 1] },
    7: { name: "IGES_CYAN", rgb: [0, 1, 1] },
    8: { name: "IGES_WHITE", rgb: [1, 1, 1] }
};

const CURVE_ENTITY_TYPES = new Set<number>([100, 104, 106, 110, 112, 116, 126, 130, 132, 142]);
const CURVE_SAMPLE_TYPES = new Set<number>([100, 102, 104, 106, 110, 112, 126]);

interface BuildPart {
    /** 用于收集该部分网格顶点与面的构建器。 */
    builder: MeshBuilder;
    /** 随该网格一并输出的模型曲线列表。 */
    curves: Curve[];
    /** 该构建部分最终使用的网格名称。 */
    name: string;
}

interface PlaneFrame {
    /** 平面曲面框架的判别标记，固定为 `plane`。 */
    kind: "plane";
    /** 来源平面实体的奇数 DE 序号。 */
    de: number;
    /** 平面局部坐标系原点。 */
    origin: Vec3;
    /** 平面单位法向。 */
    normal: Vec3;
    /** 平面基 X 轴单位向量。 */
    xAxis: Vec3;
    /** 平面基 Y 轴单位向量。 */
    yAxis: Vec3;
}

interface AnalyticSurfaceData {
    /** 解析曲面类型（圆柱、圆锥、球或环面）。 */
    kind: "cylinder" | "cone" | "sphere" | "torus";
    /** 来源解析曲面实体的奇数 DE 序号。 */
    de: number;
    /** 解析曲面局部坐标系原点。 */
    origin: Vec3;
    /** 曲面局部 Z 轴/旋转轴方向。 */
    axis: Vec3;
    /** 曲面局部 X 轴单位向量。 */
    xAxis: Vec3;
    /** 曲面局部 Y 轴单位向量。 */
    yAxis: Vec3;
    /** 圆柱或圆锥底半径、球半径。 */
    radius: number;
    /** 圆锥半顶角（弧度）。 */
    semiAngle: number;
    /** 环面主半径。 */
    majorRadius: number;
    /** 环面管截面半径。 */
    minorRadius: number;
    /**
     * 在解析曲面的局部空间中求值参数 `(u,v)` 对应的三维点。
     * @param u 绕轴方位角或球面经度（弧度）
     * @param v 轴向高度、圆锥角度或球面纬度（弧度）
     */
    evalPoint(u: number, v: number): Vec3;
    /**
     * 将曲面局部空间中的三维点反求为 `(u,v)` 参数；不存在有效解时返回 `null`。
     * @param p 圆柱、圆锥、环面或球面局部空间中的三维点
     */
    invertPoint(p: Vec3): [number, number] | null;
}

interface TrimSegment {
    /** CRVPT：模型空间曲线（141）或 CPTR（142）。 */
    cptr: number;
    /** 参数空间曲线指针有序集合：141 的 K 个 PSCPT，或 142 的单个 BPTR（0 表示缺失）。 */
    bptrs: number[];
    /**
     * 1 = 保持方向；2 = 反向。仅作用于回退的 CRVPT 3D 曲线；
     * PSCPT 集合本身已按 SENSE 指定的最终修剪方向排列。
     */
    sense: number;
}

interface TrimLoopSource {
    /** 来源 141 或 142 边界实体的奇数 DE 序号。 */
    de: number;
    /** 组成该裁剪环的曲线段列表。 */
    segments: TrimSegment[];
}

interface LoopSourceSample {
    /** 裁剪环在参数空间或模型空间的采样点列。 */
    points: Vec2[];
    /** 该采样环是否闭合。 */
    closed: boolean;
}

interface EdgeTuple {
    /** 边对应模型空间曲线的 DE 指针。 */
    curve: number;
    /** 起点所在 502 顶点列表的 DE 指针。 */
    startList: number;
    /** 起点在 502 顶点列表中的从 1 开始下标。 */
    startIndex: number;
    /** 终点所在 502 顶点列表的 DE 指针。 */
    endList: number;
    /** 终点在 502 顶点列表中的从 1 开始下标。 */
    endIndex: number;
}

interface LoopUse {
    /** 边使用类型码（边曲线、顶点等）。 */
    type: number;
    /** 504 边实体的 DE 指针。 */
    edgePointer: number;
    /** 边在 504 边列表中的从 1 开始下标。 */
    index: number;
    /** 边使用方向码（1 表示正向，其余表示反向）。 */
    orient: number;
    /** 该边使用对应的参数曲线集合（ISOP 与曲线 DE 指针）。 */
    pcurves: { 
        /** pcurve 的 ISOP 等参曲线标志。 */
        isop: number; 
        /** pcurve 实体的 DE 指针。 */
        curve: number }[];
}

interface LoopPolylines {
    /** 三维边界环（定义空间；已应用边曲线自身 DE 变换，已按 loop 方向拼接，闭合环去掉了重复末点）。 */
    loops: Vec3[][];
    /** 与 loops 一一对应的显式闭合状态（true 表示首尾已闭合、末点已去除）。 */
    loopClosed: boolean[];
    /** 与 loops 对应的参数空间环（每个环全部边使用都有可用 pcurve 集合时提供）。 */
    pcurves: (Vec2[][] | null)[];
    /** 与 pcurves 对应：参数环是否已闭合（末点已去除）。 */
    pcurveClosed: boolean[];
    /** 与 pcurves 对应：环内是否包含 ISOP=1（等参）参数曲线。 */
    pcurveIsop?: boolean[];
    /** 该环的全部边是否均成功解析（完整可裁剪）。 */
    complete: boolean;
}

interface GridEvaluator {
    /**
     * 求值 `(u,v)` 处的世界空间曲面点（含实体变换与坐标有限性检查）。
     * @param u 第一参数值
     * @param v 第二参数值
     */
    evalPoint(u: number, v: number): Vec3;
    /**
     * 求值 `(u,v)` 处的世界空间单位法向（优先解析偏导，失败时回退差分）。
     * @param u 第一参数值
     * @param v 第二参数值
     */
    evalNormal(u: number, v: number): Vec3;
}

/** 精确曲线求值器（原生参数域，已应用曲线自身 124 变换）。 */
interface ExactCurveEvaluator {
    /** 精确曲线的原生参数域 `[起始值, 结束值]`。 */
    domain: [number, number];
    /** 曲线是否闭合。 */
    closed: boolean;
    /**
     * 在原生参数域内求值参数 `t` 对应的三维曲线点。
     * @param t 原生曲线参数
     */
    eval(t: number): Vec3;
    /**
     * 在原生参数域内求值参数 `t` 对应的一阶导数向量。
     * @param t 原生曲线参数
     */
    deriv(t: number): Vec3;
}

/** 统一参数曲面描述（128/190/108/192-198/114/118/120/122/140）。 */
interface SurfaceDescriptor {
    /** IGES 曲面实体类型号。 */
    type: number;
    /** 曲面实体的奇数 DE 序号。 */
    de: number;
    /** 局部参数域；null 表示无界自然参数（平面/圆柱 v/圆锥 v）。 */
    domainU: [number, number] | null;
    /** v 方向局部参数域；`null` 表示无界自然参数。 */
    domainV: [number, number] | null;
    /** u 方向是否为周期参数。 */
    periodicU: boolean;
    /** v 方向是否为周期参数。 */
    periodicV: boolean;
    /** u/v 是否为角度（弧度）参数（192/194/196/198 的 u；120 的 v；196/198 的 v）。 */
    angularU?: boolean;
    /** v 参数是否为角度（弧度）参数。 */
    angularV?: boolean;
    /** 周期长度（弧度或参数单位），用于裁剪环反求时的展开。 */
    periodU?: number;
    /** v 方向的周期长度（周期曲面提供）。 */
    periodV?: number;
    /**
     * 在曲面定义空间内求值 `(u,v)` 处的三维点。
     * @param u 第一参数值
     * @param v 第二参数值
     */
    evalPoint(u: number, v: number): Vec3;
    /**
     * 可选的一阶偏导求值函数，返回 `du` 与 `dv` 两个局部切向量。
     * @param u 第一参数值
     * @param v 第二参数值
     */
    evalDerivatives?(u: number, v: number): { 
        /** 局部一阶偏导的 u 方向切向量。 */
        du: Vec3; 
        /** 局部一阶偏导的 v 方向切向量。 */
        dv: Vec3 };
    /**
     * 可选的三维点到参数反求函数；可传入上一参数解 `hint` 以保持多解连续性。
     * @param p 曲面定义空间中的目标点
     * @param hint 可选的上一个参数解
     */
    invertPoint?(p: Vec3, hint?: [number, number]): [number, number] | null;
    /** 双方向样条或解析曲面的次数 `[u 次数, v 次数]`。 */
    degree: [number, number];
    /** 双方向控制点数量 `[u 数量, v 数量]`。 */
    controlPoints: [number, number];
    /**
     * 程序化曲面的原生参数域映射（pcurve 归一化 [0,1] → 原生域）。
     * 仅当原始曲线参数域不是 [0,1] 时提供，用于 auto/normalized pcurve 约定。
     */
    nativeParam?: { 
        /** 程序化曲面的 u 原生参数域映射（可选）。 */
        u?: [number, number]; 
        /** 程序化曲面的 v 原生参数域映射（可选）。 */
        v?: [number, number] };
}

interface TrimResultStats {
    /** 本次裁剪或采样生成的三角形数。 */
    triangles: number;
    /** 是否经过参数域裁剪处理。 */
    trimmed: boolean;
}

/**
 * 判断线段是否穿过轴对齐开矩形 `(x0,x1)×(y0,y1)` 的内部（Liang–Barsky 标量裁剪，不分配临时数组）。仅沿边界/过角相切或只在边界点接触时返回 `false`；要求 `x0 < x1` 且 `y0 < y1`。
 * @param ax 线段起点 X 坐标
 * @param ay 线段起点 Y 坐标
 * @param bx 线段终点 X 坐标
 * @param by 线段终点 Y 坐标
 * @param x0 开矩形左边界 X 坐标
 * @param y0 开矩形下边界 Y 坐标
 * @param x1 开矩形右边界 X 坐标
 * @param y1 开矩形上边界 Y 坐标
 */
function segmentCrossesOpenRect(ax: number, ay: number, bx: number, by: number, x0: number, y0: number, x1: number, y1: number): boolean {
    const dx = bx - ax;
    const dy = by - ay;
    if (dx === 0) {
        if (!(ax > x0 && ax < x1)) return false;
    }
    if (dy === 0) {
        if (!(ay > y0 && ay < y1)) return false;
    }
    let t0 = 0;
    let t1 = 1;
    if (dx !== 0) {
        let r0 = (x0 - ax) / dx;
        let r1 = (x1 - ax) / dx;
        if (r0 > r1) { const tmp = r0; r0 = r1; r1 = tmp; }
        if (r0 > t0) t0 = r0;
        if (r1 < t1) t1 = r1;
        if (!(t0 < t1)) return false;
    }
    if (dy !== 0) {
        let r0 = (y0 - ay) / dy;
        let r1 = (y1 - ay) / dy;
        if (r0 > r1) { const tmp = r0; r0 = r1; r1 = tmp; }
        if (r0 > t0) t0 = r0;
        if (r1 < t1) t1 = r1;
        if (!(t0 < t1)) return false;
    }
    return t0 < t1;
}

/**
 * 判断裁剪外环是否与参数域矩形 `[u0,u1]×[v0,v1]` 的边界几何等价（容差内）。支持任意起点、顺/逆时针方向及边上冗余共线点：顶点与边停留在边界容差带内、边不穿过内缩开矩形，且四个角点都被环边界覆盖。
 * @param loop 待检查的二维裁剪外环
 * @param u0 参数域 u 下界
 * @param v0 参数域 v 下界
 * @param u1 参数域 u 上界
 * @param v1 参数域 v 上界
 */
function isDomainEquivalentLoop(loop: Vec2[], u0: number, v0: number, u1: number, v1: number): boolean {
    const n = loop.length;
    if (n < 3 || !(u1 > u0) || !(v1 > v0)) return false;
    const du = u1 - u0, dv = v1 - v0;
    const magnitude = Math.max(Math.abs(u0), Math.abs(u1), Math.abs(v0), Math.abs(v1));
    const tol = Math.min(Math.max(1e-7 * Math.max(1, du, dv), 1e-12 * magnitude), 0.25 * Math.min(du, dv));
    const sx0 = u0 + tol, sx1 = u1 - tol, sy0 = v0 + tol, sy1 = v1 - tol;
    const inBand = 
        /**
         * 判断二维点是否落在参数域矩形的边界容差带内（排除内部缩进区域）。
         * @param x 待判断点的 X 坐标
         * @param y 待判断点的 Y 坐标
         */
        (x: number, y: number): boolean => {
        if (x < u0 - tol || x > u1 + tol || y < v0 - tol || y > v1 + tol) return false;
        return !(x > sx0 && x < sx1 && y > sy0 && y < sy1);
    };
    for (let i = 0; i < n; i++) {
        const a = loop[i], b = loop[(i + 1) % n];
        if (!inBand(a[0], a[1]) || !inBand(b[0], b[1])) return false;
        if (segmentCrossesOpenRect(a[0], a[1], b[0], b[1], sx0, sy0, sx1, sy1)) return false;
    }
    const tol2 = tol * tol;
    const cornersU = [u0, u1, u1, u0];
    const cornersV = [v0, v0, v1, v1];
    for (let c = 0; c < 4; c++) {
        const cx = cornersU[c], cy = cornersV[c];
        let covered = false;
        for (let i = 0; i < n; i++) {
            const a = loop[i], b = loop[(i + 1) % n];
            const dx = b[0] - a[0], dy = b[1] - a[1];
            const len2 = dx * dx + dy * dy;
            let t = len2 > 0 ? ((cx - a[0]) * dx + (cy - a[1]) * dy) / len2 : 0;
            if (t < 0) t = 0; else if (t > 1) t = 1;
            const qx = a[0] + t * dx - cx;
            const qy = a[1] + t * dy - cy;
            if (qx * qx + qy * qy <= tol2) { covered = true; break; }
        }
        if (!covered) return false;
    }
    return true;
}

// ---------------------------------------------------------------------------
// BuildContext：缓存、材质、NURBS/解析曲面解析、曲线采样、几何发射
// ---------------------------------------------------------------------------

class BuildContext {
    /** 当前构建上下文使用的已解析 IGES 文件。 */
    readonly file: IGESParsedFile;
    /** 正在填充几何、材质与 metadata 的目标 Model。 */
    readonly model: Model;
    /** 适配解析器尾部指针 API 的告警日志对象（转发到 `file.addWarning`）。 */
    readonly log = {
        addWarning: 
            /**
             * 将告警原样转发给底层解析文件的告警日志。
             * @param message 要转发的告警文本
             */
            (message: string): void => { this.file.addWarning(message); }
    };

    /** 本次几何构建产生的告警文本列表（最多保留 64 条）。 */
    readonly warnings: string[] = [];
    /** 本次几何构建产生的告警总条数（不截断）。 */
    warningCount = 0;
    /** 本次几何构建产生的限制文本列表（最多保留 64 条）。 */
    readonly limitations: string[] = [];
    /** 本次几何构建产生的限制总条数（不截断）。 */
    limitationCount = 0;
    /** `warnOnce`/`limitOnce` 已使用过的去重键集合。 */
    private readonly onceKeys = new Set<string>();

    /** 材质名到归一化 RGB 颜色的注册表（用于复用或生成唯一材质名）。 */
    private readonly materialColors = new Map<string, [number, number, number]>();

    /** DE 序号到其自身变换矩阵的缓存。 */
    private readonly matrixCache = new Map<number, Float32Array>();
    /** 124 实体 DE 序号到项目行向量矩阵的缓存。 */
    private readonly matrix124Cache = new Map<number, Float32Array>();
    /** 126 实体 DE 序号到 NURBS 曲线数据的缓存。 */
    private readonly curve126Cache = new Map<number, IgesNurbsCurveData>();
    /** 128 实体 DE 序号到 NURBS 曲面数据的缓存。 */
    private readonly surface128Cache = new Map<number, IgesNurbsSurfaceData>();
    /** 104 实体 DE 序号到圆锥曲线离散采样结果的缓存。 */
    private readonly conic104Cache = new Map<number, ReturnType<typeof sampleConicArc>>();
    /** 104 实体 DE 序号到圆锥曲线精确求值器的缓存。 */
    private readonly conicEvaluatorCache = new Map<number, ReturnType<typeof buildConicArcEvaluator>>();
    /** 曲线 DE 序号到精确求值器（不可求值为 `null`）的缓存。 */
    private readonly curveEvaluatorCache = new Map<number, ExactCurveEvaluator | null>();
    /** 118 Form 0 导轨曲线 DE 序号到等弧长求值器的缓存。 */
    private readonly arcLengthCache = new Map<number, ExactCurveEvaluator>();
    /** 112 实体 DE 序号到参数样条曲线数据的缓存。 */
    private readonly splineCurve112Cache = new Map<number, IgesParametricCurve112>();
    /** 114 实体 DE 序号到参数样条曲面数据的缓存。 */
    private readonly splineSurface114Cache = new Map<number, IgesParametricSurface114>();
    /** 曲面实体 DE 序号到统一 `SurfaceDescriptor` 的缓存。 */
    private readonly descriptorCache = new Map<number, SurfaceDescriptor>();
    /** 颜色 DE 指针到 314 颜色定义结果的缓存（无效为 `null`）。 */
    private readonly color314Cache = new Map<number, { 
        /** 颜色定义的自定义名称（空串表示未命名）。 */
        name: string; 
        /** 颜色定义的归一化 RGB 三元组。 */
        rgb: [number, number, number] } | null>();
    /** 190/108 实体 DE 序号到平面框架的缓存。 */
    private readonly planeFrameCache = new Map<number, PlaneFrame>();
    /** 192-198 实体 DE 序号到解析曲面数据的缓存。 */
    private readonly analyticCache = new Map<number, AnalyticSurfaceData>();
    /** 502 实体 DE 序号到顶点列表的缓存。 */
    private readonly vertexListCache = new Map<number, Vec3[]>();
    /** 504 实体 DE 序号到边元组列表的缓存。 */
    private readonly edgeListCache = new Map<number, EdgeTuple[]>();
    /** 508 实体 DE 序号到边使用列表的缓存。 */
    private readonly loopUsesCache = new Map<number, LoopUse[]>();
    /** 510 实体 DE 序号到边界环指针列表的缓存。 */
    private readonly faceLoopsCache = new Map<number, number[]>();

    /** 已写入模型的普通顶点总数（不含 B-Rep 捕获阶段的临时网格统计）。 */
    totalVertices = 0;
    /** 已写入模型的普通面总数（不含 B-Rep 捕获阶段的临时网格统计）。 */
    totalFaces = 0;

    /** 曲面采样摘要样本列表（最多 64 条）。 */
    readonly surfaceSamples: any[] = [];
    /** 曲面采样摘要累计计数。 */
    surfaceSampleCount = 0;
    /** 曲线采样摘要样本列表（最多 64 条）。 */
    readonly curveSamples: any[] = [];
    /** 曲线采样摘要累计计数。 */
    curveSampleCount = 0;

    /** B-Rep 实体统计计数（实体、壳、面、三角化面与线框面）。 */
    readonly brep = { solids: 0, shells: 0, faces: 0, triangulatedFaces: 0, wireframeFaces: 0 };
    /** 子图统计（定义数、展开实例数、未引用定义数）。 */
    readonly subfigures = { definitions: 0, instancesExpanded: 0, unreferencedDefinitions: 0 };
    /** 关联性统计（分组数、平面面片数）。 */
    readonly associativity = { groupCount: 0, faceCount: 0 };
    /** 结构化关联性记录（402 全部 5.3 已定义 forms；上限 512 条）。 */
    readonly associativityRecords: any[] = [];
    /** 结构化 402 关联性记录累计总数（不截断）。 */
    associativityRecordTotal = 0;
    /** 结构化 402 关联性记录是否因超过 512 条而被截断。 */
    associativityRecordsTruncated = false;
    /** CSG 统计计数（原始体、布尔树、选择分量、装配与 186 操作数）。 */
    readonly csg = { primitives: 0, booleanTrees: 0, selectedComponents: 0, assemblies: 0, operands186: 0 };
    /** B-Rep 壳级拓扑修复的累计统计对象。 */
    readonly brepRepair: { 
        /** 参与拓扑修复的输入顶点总数。 */
        inputVertices: number; 
        /** 拓扑修复后输出的顶点总数。 */
        outputVertices: number; 
        /** 焊接时被合并掉的顶点总数。 */
        mergedVertices: number; 
        /** 参与拓扑修复的输入三角形总数。 */
        inputTriangles: number; 
        /** 拓扑修复后输出的三角形总数。 */
        outputTriangles: number; 
        /** 移除的退化（零面积/重复顶点）三角形总数。 */
        removedDegenerateTriangles: number; 
        /** 移除的重复或反向重复面总数。 */
        removedDuplicateTriangles: number; 
        /** 为统一绕序而翻转的三角形总数。 */
        orientationFlips: number; 
        /** 修复后仍为边界的边总数。 */
        boundaryEdges: number; 
        /** 修复后恰好被两个三角形共享的流形边总数。 */
        manifoldEdges: number; 
        /** 非流形边拆分前被超过两个三角形共享的边总数。 */
        nonManifoldEdgesBeforeSplit: number; 
        /** 修复完成后仍为非流形的边总数。 */
        nonManifoldEdges: number; 
        /** 按流形边连接的最终连通分量总数。 */
        components: number; 
        /** 因非流形共享顶点拆分而处理的分量总数。 */
        splitComponents: number; 
        /** 完成拓扑修复的 B-Rep 壳数量。 */
        shellsRepaired: number } = {
        inputVertices: 0, outputVertices: 0, mergedVertices: 0, inputTriangles: 0, outputTriangles: 0,
        removedDegenerateTriangles: 0, removedDuplicateTriangles: 0, orientationFlips: 0,
        boundaryEdges: 0, manifoldEdges: 0, nonManifoldEdgesBeforeSplit: 0, nonManifoldEdges: 0,
        components: 0, splitComponents: 0, shellsRepaired: 0
    };
    /** 无界显示约定来源统计。 */
    readonly displayConventions = { unboundedCurves: 0, unboundedSurfaces: 0, explicit: 0, automatic: 0, extent: 0 };
    /** 已成功解析的 314 颜色定义数量。 */
    colors314Count = 0;
    /** 当前构建使用的 IGES 扩展加载选项（只读引用）。 */
    readonly options: IGESLoadOptions;
    /** B-Rep 壳体三角化捕获状态（当前捕获构建器、部分与逐面元数据）；非捕获阶段为 `null`。 */
    private brepCapture: { 
        /** 当前 B-Rep 壳捕获阶段的临时网格构建器。 */
        builder: MeshBuilder; 
        /** 当前 B-Rep 壳捕获阶段的构建部分。 */
        part: BuildPart; 
        /** 与捕获三角形逐面对应的材质/分组元数据。 */
        meta: { 
        /** 当前捕获面的可选材质名。 */
        material?: string; 
        /** 当前捕获面的可选分组名。 */
        group?: string }[] } | null = null;

    /**
     * 创建绑定到已解析文件、目标模型与加载选项的几何构建上下文。
     * @param file 已解析的 IGES 文件
     * @param model 正在填充的 Model 及其材质表
     * @param options IGES 扩展加载选项
     */
    constructor(file: IGESParsedFile, model: Model, options: IGESLoadOptions = {}) {
        this.file = file;
        this.model = model;
        this.options = options;
    }

    /**
     * 登记一条构建告警：递增总数，并按保留上限写入 `warnings`。
     * @param message 要记录的告警文本
     */
    warn(message: string): void {
        this.warningCount++;
        if (this.warnings.length < IGES_LIMITS.maxWarnings) this.warnings.push(message);
    }

    /**
     * 登记一条构建限制：递增总数，并按保留上限写入 `limitations`。
     * @param message 要记录的几何或表达限制文本
     */
    limit(message: string): void {
        this.limitationCount++;
        if (this.limitations.length < IGES_LIMITS.maxWarnings) this.limitations.push(message);
    }

    /**
     * 按全局去重键登记一条构建告警（仅首次出现的键会真正写入）。
     * @param key 去重键，内部自动加 `w:` 前缀
     * @param message 要记录的告警文本
     */
    warnOnce(key: string, message: string): void {
        if (this.onceKeys.has(`w:${key}`)) return;
        this.onceKeys.add(`w:${key}`);
        this.warn(message);
    }

    /**
     * 按全局去重键登记一条构建限制（仅首次出现的键会真正写入）。
     * @param key 去重键，内部自动加 `l:` 前缀
     * @param message 要记录的限制文本
     */
    limitOnce(key: string, message: string): void {
        if (this.onceKeys.has(`l:${key}`)) return;
        this.onceKeys.add(`l:${key}`);
        this.limit(message);
    }

    /**
     * 记录一条结构化 402 关联性记录：最多保留 512 条，总数继续累计并标记截断。
     * @param record 要保存的结构化 402 关联性记录
     */
    pushAssociativityRecord(record: any): void {
        this.associativityRecordTotal++;
        if (this.associativityRecords.length < 512) this.associativityRecords.push(record);
        else this.associativityRecordsTruncated = true;
    }

    /** 显式无界显示长度（优先 unboundedExtent，其次 displaySize）。 */
    explicitDisplayExtent(): number | null {
        const extent = this.options.unboundedExtent ?? this.options.displaySize;
        if (extent !== undefined && Number.isFinite(extent) && extent > 0) return extent;
        return null;
    }

    /**
     * 为无界曲面确定有限显示参数域：显式 `options.domain` 优先，其次 `unboundedExtent`/`displaySize`，缺省时按传入的自动尺度扩展；同时累计 `displayConventions` 统计。
     * @param desc 需要确定显示域的无界曲面描述
     * @param autoE 未显式配置时使用的自动显示尺度
     */
    resolveUnboundedDomain(desc: SurfaceDescriptor, autoE: number): { 
        /** 解析出的有限显示参数域 `[u0,u1,v0,v1]`。 */
        domain: [number, number, number, number]; 
        /** 是否来自显式选项（`domain` 或显示长度选项）。 */
        explicit: boolean } {
        const requested = this.options.domain;
        const explicitExtent = this.explicitDisplayExtent();
        const E = explicitExtent ?? autoE;
        let u: [number, number];
        let v: [number, number];
        if (desc.type === 192 || desc.type === 194) {
            u = [0, desc.periodU ?? Math.PI * 2];
            v = [0, E];
        } else if (desc.type === 190 || desc.type === 108 || !desc.domainU) {
            u = [-E, E];
            v = [-E, E];
        } else {
            u = [desc.domainU[0], desc.domainU[1]];
            v = [0, E];
        }
        let explicit = explicitExtent !== null;
        if (requested) {
            if (Array.isArray(requested.u) && requested.u.length === 2 && requested.u[1] > requested.u[0]) {
                u = [requested.u[0], requested.u[1]];
                explicit = true;
            }
            if (Array.isArray(requested.v) && requested.v.length === 2 && requested.v[1] > requested.v[0]) {
                v = [requested.v[0], requested.v[1]];
                explicit = true;
            }
        }
        this.displayConventions.unboundedSurfaces++;
        if (explicit) { this.displayConventions.explicit++; this.displayConventions.extent = Math.max(this.displayConventions.extent, Math.abs(E)); }
        else { this.displayConventions.automatic++; this.displayConventions.extent = Math.max(this.displayConventions.extent, Math.abs(E)); }
        return { domain: [u[0], u[1], v[0], v[1]], explicit };
    }

    // -----------------------------------------------------------------------
    // 实体解析辅助
    // -----------------------------------------------------------------------

    /**
     * 按 DE 指针查找实体；指针非正整数或对应实体不存在时返回 `undefined`。
     * @param pointer 目录项（DE）指针
     */
    tryEntity(pointer: number): IGESEntity | undefined {
        if (!Number.isInteger(pointer) || pointer <= 0) return undefined;
        return this.file.entities.get(pointer);
    }

    /**
     * 校验 DE 指针为正奇数并取得对应实体；指针非法或实体不存在时抛出带上下文的错误。
     * @param pointer 要引用的 DE 指针
     * @param context 实体或字段诊断上下文
     */
    requireEntity(pointer: number, context: string): IGESEntity {
        if (!Number.isInteger(pointer) || pointer <= 0 || pointer % 2 === 0) {
            throw new Error(`${context}: 引用的 DE 指针非法（${pointer}，必须为正奇数）。`);
        }
        const entity = this.file.entities.get(pointer);
        if (!entity) {
            throw new Error(`${context}: 引用的实体 DE #${pointer} 不存在（越界或缺失）。`);
        }
        return entity;
    }

    /**
     * 取得指定 DE 的实体并校验其实体类型号与期望一致。
     * @param pointer 要引用的 DE 指针
     * @param expected 期望的 IGES 实体类型号
     * @param context 实体或字段诊断上下文
     */
    private requireType(pointer: number, expected: number, context: string): IGESEntity {
        const entity = this.requireEntity(pointer, context);
        if (entity.type !== expected) {
            throw new Error(`${context}: 指针 #${pointer} 指向类型 ${entity.type}，期望类型 ${expected}。`);
        }
        return entity;
    }

    // -----------------------------------------------------------------------
    // 颜色与材质（314 / DE 标准色）
    // -----------------------------------------------------------------------

    /**
     * 为给定 RGB 注册或复用材质名：同名同色复用，同名异色时按判别值或递增序号生成唯一名称。
     * @param baseName 期望的基础材质名
     * @param rgb 归一化 RGB 颜色分量
     * @param discriminator 可选的稳定判别号（通常为颜色 DE 指针）
     */
    private registerMaterial(baseName: string, rgb: [number, number, number], discriminator?: number): string {
        const same = 
            /**
             * 在 `1e-7` 容差内比较两个 RGB 三元组是否一致。
             * @param a 已有颜色向量（可选）
             * @param b 待比较的颜色向量
             */
            (a: [number, number, number] | undefined, b: [number, number, number]): boolean =>
            !!a && Math.abs(a[0] - b[0]) <= 1e-7 && Math.abs(a[1] - b[1]) <= 1e-7 && Math.abs(a[2] - b[2]) <= 1e-7;
        let name = baseName;
        let existing = this.materialColors.get(name);
        if (same(existing, rgb)) return name;
        if (existing) {
            if (discriminator !== undefined) {
                const candidate = `${baseName}_${discriminator}`;
                const ex = this.materialColors.get(candidate);
                if (same(ex, rgb)) return candidate;
                if (!ex) {
                    this.registerFinalMaterial(candidate, rgb);
                    return candidate;
                }
            }
            let i = 1;
            while (true) {
                const candidate = `${baseName}_${i++}`;
                const ex = this.materialColors.get(candidate);
                if (same(ex, rgb)) return candidate;
                if (!ex) {
                    this.registerFinalMaterial(candidate, rgb);
                    return candidate;
                }
            }
        }
        this.registerFinalMaterial(name, rgb);
        return name;
    }

    /**
     * 将最终材质名与颜色写入材质表，并在 `model.materials` 上定义对应材质对象。
     * @param name 最终注册的材质名
     * @param rgb 归一化 RGB 颜色分量
     */
    private registerFinalMaterial(name: string, rgb: [number, number, number]): void {
        this.materialColors.set(name, rgb);
        const material: Material = { name, diffuse: new Vector3(rgb[0], rgb[1], rgb[2]) };
        Object.defineProperty(this.model.materials, name, {
            value: material,
            enumerable: true,
            configurable: true,
            writable: true
        });
    }

    /**
     * 解析并缓存 314 颜色定义实体，返回颜色名与归一化 RGB；指针无效或 Form 不支持时返回 `null`。
     * @param pointer 指向 314 实体的 DE 指针
     */
    getColor314(pointer: number): { 
        /** 314 颜色定义的自定义名称（无名称时为空串）。 */
        name: string; 
        /** 314 颜色定义的归一化 RGB 三元组。 */
        rgb: [number, number, number] } | null {
        if (this.color314Cache.has(pointer)) return this.color314Cache.get(pointer)!;
        let result: { 
            /** 结果缓存中的自定义颜色名称。 */
            name: string; 
            /** 结果缓存中的归一化 RGB 三元组。 */
            rgb: [number, number, number] } | null = null;
        const entity = this.tryEntity(pointer);
        if (!entity || entity.type !== 314) {
            this.warnOnce(`c314-${pointer}`, `颜色指针 #${pointer} 未指向有效的 314 Color Definition 实体，已忽略该颜色。`);
            this.color314Cache.set(pointer, null);
            return null;
        }
        const c = entityContext(entity);
        const p = entity.params;
        if (entity.form !== 0) {
            this.warnOnce(`c314f-${entity.form}`, `${c}: 314 仅支持 Form 0，实际 Form ${entity.form}，已忽略。`);
            this.color314Cache.set(pointer, null);
            return null;
        }
        const nv = p.length >= 4 ? 4 : 3;
        if (p.length < 3) throw new Error(`${c}: 314 参数不足（需要红/绿/蓝三个百分比）。`);
        const components: [number, number, number] = [0, 0, 0];
        const labels = ["红", "绿", "蓝"];
        for (let i = 0; i < 3; i++) {
            const raw = readReal(p, i, c, `${labels[i]}色百分比`);
            if (raw < 0 || raw > 100) {
                this.warnOnce(`c314r-${entity.de.seq}-${i}`, `${c}: ${labels[i]}色百分比 ${raw} 超出 0..100，已截断。`);
            }
            components[i] = clamp(raw, 0, 100) / 100;
        }
        let name = "";
        if (p.length >= 4) {
            const token = p[3];
            if (token.kind === "string") name = (token.text ?? "").trim();
            else if (token.kind === "empty") name = "";
            else if (token.kind === "int" && token.value === 0) name = "";
            else throw new Error(`${c}: 第 4 个参数（颜色名）期望 Hollerith 字符串或 0 占位符，实际 "${token.raw}"。`);
        }
        parseTrailingGroups(entity, nv, this.log);
        result = { name, rgb: components };
        this.color314Cache.set(pointer, result);
        this.colors314Count++;
        return result;
    }

    /**
     * 根据 DE 的颜色字段解析标准色（1..8）或负指针指向的 314 自定义色，并返回已注册的材质名。
     * @param de 当前 IGES Directory Entry
     */
    resolveColor(de: IGESDirectoryEntry): string | undefined {
        const color = de.color;
        if (color === 0) return undefined;
        if (color < 0) {
            const ptr = -color;
            const def = this.getColor314(ptr);
            if (!def) return undefined;
            return this.registerMaterial(def.name || `IGES_314_${ptr}`, def.rgb, ptr);
        }
        const std = STANDARD_COLORS[color];
        if (std) return this.registerMaterial(std.name, std.rgb);
        this.warnOnce(`stdcolor-${color}`, `DE #${de.seq}: 未知标准颜色号 ${color}，已忽略。`);
        return undefined;
    }

    // -----------------------------------------------------------------------
    // 124 变换矩阵与嵌套链
    // -----------------------------------------------------------------------

    /**
     * 解析并缓存 124 变换矩阵，将 IGES 列向量约定 `E' = R·E + T` 转换为项目行向量 4×4 矩阵。
     * @param entity 124 Transformation Matrix 实体
     */
    parse124(entity: IGESEntity): Float32Array {
        const cached = this.matrix124Cache.get(entity.de.seq);
        if (cached) return cached;
        const c = entityContext(entity);
        if (entity.type !== 124) throw new Error(`${c}: 期望 124 Transformation Matrix。`);
        const p = entity.params;
        const v: number[] = new Array(12);
        for (let i = 0; i < 12; i++) v[i] = readReal(p, i, c, `矩阵元素 ${i + 1}`);
        parseTrailingGroups(entity, 12, this.log);
        // IGES 124：R 按列向量左乘（E' = R·E + T），R 的行存储为 R11 R12 R13 / R21 ...；
        // 项目使用行向量 p' = p·M，故取 R 的转置并把 T 放到 12..14。
        const m = new Float32Array(16);
        m[0] = v[0]; m[1] = v[4]; m[2] = v[8]; m[3] = 0;
        m[4] = v[1]; m[5] = v[5]; m[6] = v[9]; m[7] = 0;
        m[8] = v[2]; m[9] = v[6]; m[10] = v[10]; m[11] = 0;
        m[12] = v[3]; m[13] = v[7]; m[14] = v[11]; m[15] = 1;
        if (entity.form !== 0 && entity.form !== 1) {
            this.limitOnce(`124-form-${entity.form}`, `${c}: 124 Form ${entity.form}（节点坐标系）按普通仿射矩阵处理。`);
        }
        this.matrix124Cache.set(entity.de.seq, m);
        return m;
    }

    /**
     * 沿实体自身 DE 的变换指针链（自身 124、124 的 DE 变换依此类推）合成行向量变换矩阵，并检测循环引用。
     * @param deSeq 实体或目录项的奇数 DE 序号
     */
    getOwnMatrix(deSeq: number): Float32Array {
        const cached = this.matrixCache.get(deSeq);
        if (cached) return cached;
        let total = identityMat();
        let currentSeq = deSeq;
        const visited = new Set<number>();
        for (let depth = 0; depth < MAX_TRANSFORM_DEPTH; depth++) {
            const current = this.file.entities.get(currentSeq) ?? this.file.directoryEntries.get(currentSeq);
            const de = current && "de" in current ? current.de : (current as IGESDirectoryEntry | undefined);
            if (!de) break;
            const tp = de.transformPointer;
            if (!tp) break;
            if (visited.has(tp)) {
                throw new Error(`IGES Directory Entry #${deSeq}: 变换矩阵指针循环引用（重复遇到 DE #${tp}）。`);
            }
            visited.add(tp);
            if (!(tp > 0) || tp % 2 === 0) {
                throw new Error(`IGES Directory Entry #${deSeq}: 变换矩阵指针 #${tp} 非法。`);
            }
            const tEntity = this.file.entities.get(tp);
            if (!tEntity) {
                throw new Error(`IGES Directory Entry #${deSeq}: 变换矩阵指针 #${tp} 指向不存在或为 Null 的 Directory Entry。`);
            }
            if (tEntity.type !== 124) {
                throw new Error(`IGES Directory Entry #${deSeq}: 变换矩阵指针 #${tp} 指向类型 ${tEntity.type}，期望 124。`);
            }
            const m = this.parse124(tEntity);
            // 行向量：先应用自身/下级矩阵，再应用 124 的 DE 变换链
            total = multiplyRowMat4(total, m);
            currentSeq = tp;
        }
        this.matrixCache.set(deSeq, total);
        return total;
    }

    /**
     * 组合实体自身矩阵与可选父级矩阵（行向量约定：先自身，后父级）。
     * @param deSeq 实体的奇数 DE 序号
     * @param parent 可选的父级行向量变换矩阵
     */
    getTotalMatrix(deSeq: number, parent?: Float32Array | null): Float32Array {
        const own = this.getOwnMatrix(deSeq);
        if (!parent || isIdentityMat(parent)) return own;
        return multiplyRowMat4(own, parent);
    }

    // -----------------------------------------------------------------------
    // 126 / 128 解析
    // -----------------------------------------------------------------------

    /**
     * 校验 NURBS 结点序列全部为有限数且单调不降，错误中包含标签与下标。
     * @param knots 待校验的结点序列
     * @param context 实体诊断上下文
     * @param label 结点序列名称（如 U 结点序列）
     */
    private validateKnots(knots: number[], context: string, label: string): void {
        for (let i = 0; i < knots.length; i++) {
            if (!Number.isFinite(knots[i])) throw new Error(`${context}: ${label}[${i}] 不是有限数值。`);
            if (i > 0 && knots[i] < knots[i - 1] - 1e-12 * Math.max(1, Math.abs(knots[i - 1]))) {
                throw new Error(`${context}: ${label} 非单调不降（第 ${i} 项 ${knots[i]} < 前一项 ${knots[i - 1]}）。`);
            }
        }
    }

    /**
     * 校验 NURBS 权重全部为有限正数。
     * @param weights 待校验的权重列表
     * @param context 实体诊断上下文
     */
    private validateWeights(weights: number[], context: string): void {
        for (let i = 0; i < weights.length; i++) {
            if (!(weights[i] > 0) || !Number.isFinite(weights[i])) {
                throw new Error(`${context}: 权重[${i}]=${weights[i]} 非法（必须为有限正数）。`);
            }
        }
    }

    /**
     * 解析并缓存 126 NURBS 曲线：校验 K、M、长度、结点、权重、控制点与参数区间，返回曲线数据。
     * @param deSeq 126 实体的奇数 DE 序号
     */
    getNurbsCurve(deSeq: number): IgesNurbsCurveData {
        const cached = this.curve126Cache.get(deSeq);
        if (cached) return cached;
        const entity = this.requireType(deSeq, 126, `解析 126 曲线 DE #${deSeq}`);
        const c = entityContext(entity);
        if (entity.form < 0 || entity.form > 5) {
            throw new Error(`${c}: 不支持的 126 form。`);
        }
        const p = entity.params;
        const K = readInt(p, 0, c, "K");
        const M = readInt(p, 1, c, "M");
        if (K < 1 || M < 1 || K < M) {
            throw new Error(`${c}: 126 的 K=${K}, M=${M} 非法（要求 K >= M >= 1）。`);
        }
        if (K > 200_000) throw new Error(`${c}: 126 控制点数量 K+1=${K + 1} 超过上限。`);
        const A = 1 + K + M;
        const nv = 16 + A + 4 * K; // = 17 + 5K + M
        if (p.length < nv) {
            throw new Error(`${c}: 126 参数不足（K=${K}, M=${M} 需要 ${nv} 个主参数，实际 ${p.length} 个）。`);
        }
        const knots = readRealArray(p, 6, A + 1, c, "结点序列");
        const weights = readRealArray(p, 7 + A, K + 1, c, "权重");
        const controlPoints = readRealArray(p, 8 + A + K, 3 * (K + 1), c, "控制点");
        const v0 = readReal(p, 11 + A + 4 * K, c, "V(0)");
        const v1 = readReal(p, 12 + A + 4 * K, c, "V(1)");
        parseTrailingGroups(entity, nv, this.log);
        this.validateKnots(knots, c, "结点序列");
        this.validateWeights(weights, c);
        const domainLo = knots[M];
        const domainHi = knots[K + 1];
        if (!(domainHi > domainLo)) {
            throw new Error(`${c}: 结点定义域为空（T(0)=${domainLo}, T(K+1)=${domainHi}）。`);
        }
        if (!(v1 > v0)) {
            throw new Error(`${c}: 参数区间 [V0,V1]=[${v0},${v1}] 非法。`);
        }
        const tol = Math.max(1e-9, (domainHi - domainLo) * 1e-6);
        if (v0 < domainLo - tol || v1 > domainHi + tol) {
            throw new Error(`${c}: 参数区间 [${v0}, ${v1}] 超出结点定义域 [${domainLo}, ${domainHi}]。`);
        }
        const ds = clamp(v0, domainLo, domainHi);
        const de = clamp(v1, domainLo, domainHi);
        if (!(de > ds)) throw new Error(`${c}: 参数区间 [${ds}, ${de}] 为空。`);
        const data: IgesNurbsCurveData = { degree: M, count: K + 1, knots, weights, controlPoints, domain: [ds, de] };
        this.curve126Cache.set(deSeq, data);
        return data;
    }

    /**
     * 解析并缓存 128 NURBS 曲面：校验双方向阶数、控制点网格、结点、权重与参数区间，返回曲面数据。
     * @param deSeq 128 实体的奇数 DE 序号
     */
    getNurbsSurface(deSeq: number): IgesNurbsSurfaceData {
        const cached = this.surface128Cache.get(deSeq);
        if (cached) return cached;
        const entity = this.requireType(deSeq, 128, `解析 128 曲面 DE #${deSeq}`);
        const c = entityContext(entity);
        if (entity.form < 0 || entity.form > 9) throw new Error(`${c}: 不支持的 128 form。`);
        const p = entity.params;
        const K1 = readInt(p, 0, c, "K1");
        const K2 = readInt(p, 1, c, "K2");
        const M1 = readInt(p, 2, c, "M1");
        const M2 = readInt(p, 3, c, "M2");
        if (K1 < 1 || K2 < 1 || M1 < 1 || M2 < 1 || K1 < M1 || K2 < M2) {
            throw new Error(`${c}: 128 的 K1=${K1}, K2=${K2}, M1=${M1}, M2=${M2} 非法（要求 K>=M>=1）。`);
        }
        const countU = K1 + 1;
        const countV = K2 + 1;
        if (countU > 20_000 || countV > 20_000 || countU * countV > 250_000) {
            throw new Error(`${c}: 128 控制点网格 ${countU}×${countV} 超过上限。`);
        }
        const C = countU * countV;
        const A = 1 + K1 + M1;
        const B = 1 + K2 + M2;
        const nv = 15 + A + B + 4 * C;
        if (p.length < nv) {
            throw new Error(`${c}: 128 参数不足（K1=${K1}, K2=${K2}, M1=${M1}, M2=${M2} 需要 ${nv} 个主参数，实际 ${p.length} 个）。`);
        }
        const knotsU = readRealArray(p, 9, A + 1, c, "U 结点序列");
        const knotsV = readRealArray(p, 10 + A, B + 1, c, "V 结点序列");
        const weights = readRealArray(p, 11 + A + B, C, c, "权重");
        const controlPoints = readRealArray(p, 11 + A + B + C, 3 * C, c, "控制点");
        const u0 = readReal(p, 11 + A + B + 4 * C, c, "U(0)");
        const u1 = readReal(p, 12 + A + B + 4 * C, c, "U(1)");
        const v0 = readReal(p, 13 + A + B + 4 * C, c, "V(0)");
        const v1 = readReal(p, 14 + A + B + 4 * C, c, "V(1)");
        parseTrailingGroups(entity, nv, this.log);
        this.validateKnots(knotsU, c, "U 结点序列");
        this.validateKnots(knotsV, c, "V 结点序列");
        this.validateWeights(weights, c);
        const domU0 = knotsU[M1], domU1 = knotsU[K1 + 1];
        const domV0 = knotsV[M2], domV1 = knotsV[K2 + 1];
        if (!(domU1 > domU0) || !(domV1 > domV0)) {
            throw new Error(`${c}: 128 结点定义域为空（U:[${domU0},${domU1}], V:[${domV0},${domV1}]）。`);
        }
        if (!(u1 > u0) || !(v1 > v0)) {
            throw new Error(`${c}: 128 参数区间非法（U:[${u0},${u1}], V:[${v0},${v1}]）。`);
        }
        const tolU = Math.max(1e-9, (domU1 - domU0) * 1e-6);
        const tolV = Math.max(1e-9, (domV1 - domV0) * 1e-6);
        if (u0 < domU0 - tolU || u1 > domU1 + tolU || v0 < domV0 - tolV || v1 > domV1 + tolV) {
            throw new Error(`${c}: 128 参数区间超出结点定义域。`);
        }
        const data: IgesNurbsSurfaceData = {
            degreeU: M1,
            degreeV: M2,
            countU,
            countV,
            knotsU,
            knotsV,
            weights,
            controlPoints,
            domainU: [clamp(u0, domU0, domU1), clamp(u1, domU0, domU1)],
            domainV: [clamp(v0, domV0, domV1), clamp(v1, domV0, domV1)]
        };
        if (!(data.domainU[1] > data.domainU[0]) || !(data.domainV[1] > data.domainV[0])) {
            throw new Error(`${c}: 128 有效参数区间为空。`);
        }
        this.surface128Cache.set(deSeq, data);
        return data;
    }

    // -----------------------------------------------------------------------
    // 116 点 / 123 方向 / 190 与 108 平面 / 192-198 解析曲面
    // -----------------------------------------------------------------------

    /**
     * 读取 116 点实体，读取坐标并应用其自身 DE 变换矩阵，返回三维点。
     * @param deSeq 116 实体的奇数 DE 序号
     */
    getPoint116(deSeq: number): Vec3 {
        const entity = this.requireType(deSeq, 116, `读取 116 点 DE #${deSeq}`);
        const c = entityContext(entity);
        const p = entity.params;
        const pt: Vec3 = [readReal(p, 0, c, "X"), readReal(p, 1, c, "Y"), readReal(p, 2, c, "Z")];
        if (p.length >= 4) parseTrailingGroups(entity, 4, this.log);
        else if (p.length > 3) parseTrailingGroups(entity, 3, this.log);
        const own = this.getOwnMatrix(deSeq);
        return isIdentityMat(own) ? pt : applyMat4Point(own, pt);
    }

    /**
     * 读取并归一化 123 方向实体向量；零向量或非有限值会导致错误。
     * @param deSeq 123 实体的奇数 DE 序号
     */
    getDirection123(deSeq: number): Vec3 {
        const entity = this.requireType(deSeq, 123, `读取 123 方向 DE #${deSeq}`);
        const c = entityContext(entity);
        const p = entity.params;
        const dir: Vec3 = [readReal(p, 0, c, "X"), readReal(p, 1, c, "Y"), readReal(p, 2, c, "Z")];
        parseTrailingGroups(entity, 3, this.log);
        const n = normalizeVec3(dir);
        if (!n) throw new Error(`${c}: 123 方向向量为零向量（${dir.join(", ")}）。`);
        return n;
    }

    /**
     * 读取并缓存 190 或 108 平面曲面的局部正交框架（原点、法向、X/Y 轴）。
     * @param deSeq 190 或 108 实体的奇数 DE 序号
     */
    getPlaneFrame(deSeq: number): PlaneFrame {
        const cached = this.planeFrameCache.get(deSeq);
        if (cached) return cached;
        const entity = this.requireEntity(deSeq, `读取平面曲面 DE #${deSeq}`);
        const c = entityContext(entity);
        const p = entity.params;
        if (entity.type === 190) {
            if (entity.form !== 0 && entity.form !== 1) throw new Error(`${c}: 不支持的 190 form。`);
            const deloc = readPointer(p, 0, c, "DELOC");
            const denrml = readPointer(p, 1, c, "DENRML");
            const derefd = entity.form === 1 ? readPointer(p, 2, c, "DEREFD") : 0;
            parseTrailingGroups(entity, entity.form === 1 ? 3 : 2, this.log);
            if (deloc === 0 || denrml === 0) throw new Error(`${c}: 190 缺少位置点或法向指针（DELOC=${deloc}, DENRML=${denrml}）。`);
            const origin = this.getPoint116(deloc);
            const normal = this.getDirection123(denrml);
            let ref: Vec3 | null = null;
            if (entity.form === 1) {
                if (derefd === 0) throw new Error(`${c}: 190 Form 1 缺少 DEREFD。`);
                ref = this.getDirection123(derefd);
            }
            const basis = planeBasisFromNormalAndRef(normal, ref);
            const frame: PlaneFrame = { kind: "plane", de: deSeq, origin, normal, xAxis: basis.x, yAxis: basis.y };
            this.planeFrameCache.set(deSeq, frame);
            return frame;
        }
        if (entity.type === 108) {
            if (entity.form !== -1 && entity.form !== 0 && entity.form !== 1) throw new Error(`${c}: 不支持的 108 form ${entity.form}。`);
            const a = readReal(p, 0, c, "A");
            const b = readReal(p, 1, c, "B");
            const bc = readReal(p, 2, c, "C");
            const d = readReal(p, 3, c, "D");
            parseTrailingGroups(entity, 9, this.log);
            const rawN: Vec3 = [a, b, bc];
            const len = Math.hypot(a, b, bc);
            const normal = normalizeVec3(rawN);
            if (!normal || !(len > 1e-20)) throw new Error(`${c}: 108 平面法向系数全为零。`);
            const origin: Vec3 = [normal[0] * d / len, normal[1] * d / len, normal[2] * d / len];
            const basis = planeBasisFromNormal(normal);
            const frame: PlaneFrame = { kind: "plane", de: deSeq, origin, normal, xAxis: basis.x, yAxis: basis.y };
            this.planeFrameCache.set(deSeq, frame);
            return frame;
        }
        throw new Error(`${c}: 期望平面曲面 190/108，实际类型 ${entity.type}。`);
    }

    /**
     * 解析并缓存 192 圆柱、194 圆锥、196 球、198 环面解析曲面，提供局部求值与点反求函数。
     * @param deSeq 解析曲面实体的奇数 DE 序号
     */
    getAnalyticSurface(deSeq: number): AnalyticSurfaceData {
        const cached = this.analyticCache.get(deSeq);
        if (cached) return cached;
        const entity = this.requireEntity(deSeq, `读取解析曲面 DE #${deSeq}`);
        const c = entityContext(entity);
        const p = entity.params;
        if (entity.form !== 0 && entity.form !== 1) throw new Error(`${c}: 不支持的解析曲面 form ${entity.form}。`);
        const form1 = entity.form === 1;
        let result: AnalyticSurfaceData;

        if (entity.type === 192 || entity.type === 194 || entity.type === 198) {
            const deloc = readPointer(p, 0, c, "DELOC");
            const deaxis = readPointer(p, 1, c, "DEAXIS");
            if (deloc === 0 || deaxis === 0) throw new Error(`${c}: 缺少 DELOC/DEAXIS 指针。`);
            const origin = this.getPoint116(deloc);
            const axis = this.getDirection123(deaxis);
            let radius = 0;
            let semiAngle = 0;
            let majorRadius = 0;
            let minorRadius = 0;
            let refDir: Vec3 | null = null;
            if (entity.type === 192) {
                radius = readReal(p, 2, c, "RADIUS");
                if (form1) refDir = this.getDirection123(readPointer(p, 3, c, "DEREFD") || (() => { throw new Error(`${c}: Form 1 缺少 DEREFD。`); })());
                if (!(radius > 0)) throw new Error(`${c}: 192 圆柱半径必须为正（${radius}）。`);
                parseTrailingGroups(entity, form1 ? 4 : 3, this.log);
            } else if (entity.type === 194) {
                radius = readReal(p, 2, c, "RADIUS");
                const angleDeg = readReal(p, 3, c, "SANGLE");
                if (!(angleDeg > 0 && angleDeg < 90)) throw new Error(`${c}: 194 圆锥半角 ${angleDeg}° 非法（要求 (0, 90)）。`);
                if (radius < 0) throw new Error(`${c}: 194 圆锥底半径不能为负（${radius}）。`);
                semiAngle = angleDeg * Math.PI / 180;
                if (form1) refDir = this.getDirection123(readPointer(p, 4, c, "DEREFD"));
                parseTrailingGroups(entity, form1 ? 5 : 4, this.log);
            } else {
                majorRadius = readReal(p, 2, c, "MAJRAD");
                minorRadius = readReal(p, 3, c, "MINRAD");
                if (!(majorRadius > 0) || !(minorRadius > 0) || !(minorRadius < majorRadius)) {
                    throw new Error(`${c}: 198 环面半径非法（MAJRAD=${majorRadius}, MINRAD=${minorRadius}，要求 major > minor > 0）。`);
                }
                if (form1) refDir = this.getDirection123(readPointer(p, 4, c, "DEREFD"));
                parseTrailingGroups(entity, form1 ? 5 : 4, this.log);
            }
            const basis = planeBasisFromNormalAndRef(axis, refDir);
            const xAxis = basis.x, yAxis = basis.y, zAxis = axis;
            const kind = entity.type === 192 ? "cylinder" : entity.type === 194 ? "cone" : "torus";
            if (kind === "cylinder") {
                result = {
                    kind, de: deSeq, origin, axis: zAxis, xAxis, yAxis, radius, semiAngle: 0, majorRadius: 0, minorRadius: 0,
                    /**
                     * 求值圆柱面 `(u,v)` 处的局部三维点：`u` 为方位角，`v` 为沿轴向的高度。
                     * @param u 绕轴方位角（弧度）
                     * @param v 沿轴向的高度
                     */
                    evalPoint(u, v) {
                        return [
                            origin[0] + radius * (Math.cos(u) * xAxis[0] + Math.sin(u) * yAxis[0]) + v * zAxis[0],
                            origin[1] + radius * (Math.cos(u) * xAxis[1] + Math.sin(u) * yAxis[1]) + v * zAxis[1],
                            origin[2] + radius * (Math.cos(u) * xAxis[2] + Math.sin(u) * yAxis[2]) + v * zAxis[2]
                        ];
                    },
                    /**
                     * 将圆柱局部点反求为 `(u,v)`（方位角与轴向高度）。
                     * @param pt 圆柱局部空间中的三维点
                     */
                    invertPoint(pt) {
                        const d = vecSub(pt, origin);
                        const u = Math.atan2(vecDot(d, yAxis), vecDot(d, xAxis));
                        const v = vecDot(d, zAxis);
                        return [u, v];
                    }
                };
            } else if (kind === "cone") {
                const tanA = Math.tan(semiAngle);
                result = {
                    kind, de: deSeq, origin, axis: zAxis, xAxis, yAxis, radius, semiAngle, majorRadius: 0, minorRadius: 0,
                    /**
                     * 求值圆锥面 `(u,v)` 处的局部三维点：`u` 为方位角，`v` 为沿轴高度。
                     * @param u 绕轴方位角（弧度）
                     * @param v 沿轴向的高度
                     */
                    evalPoint(u, v) {
                        const r = radius + v * tanA;
                        return [
                            origin[0] + r * (Math.cos(u) * xAxis[0] + Math.sin(u) * yAxis[0]) + v * zAxis[0],
                            origin[1] + r * (Math.cos(u) * xAxis[1] + Math.sin(u) * yAxis[1]) + v * zAxis[1],
                            origin[2] + r * (Math.cos(u) * xAxis[2] + Math.sin(u) * yAxis[2]) + v * zAxis[2]
                        ];
                    },
                    /**
                     * 将圆锥局部点反求为 `(u,v)`；对应半径不为正（锥顶或反向）时返回 `null`。
                     * @param pt 圆锥局部空间中的三维点
                     */
                    invertPoint(pt) {
                        const d = vecSub(pt, origin);
                        const v = vecDot(d, zAxis);
                        const r = radius + v * tanA;
                        if (!(r > 1e-12)) return null;
                        return [Math.atan2(vecDot(d, yAxis), vecDot(d, xAxis)), v];
                    }
                };
            } else {
                result = {
                    kind, de: deSeq, origin, axis: zAxis, xAxis, yAxis, radius: 0, semiAngle: 0, majorRadius, minorRadius,
                    /**
                     * 求值环面 `(u,v)` 处的局部三维点：`u` 为环向角，`v` 为管截面角。
                     * @param u 环向角（弧度）
                     * @param v 管截面角（弧度）
                     */
                    evalPoint(u, v) {
                        const rho = majorRadius + minorRadius * Math.cos(v);
                        return [
                            origin[0] + rho * (Math.cos(u) * xAxis[0] + Math.sin(u) * yAxis[0]) + minorRadius * Math.sin(v) * zAxis[0],
                            origin[1] + rho * (Math.cos(u) * xAxis[1] + Math.sin(u) * yAxis[1]) + minorRadius * Math.sin(v) * zAxis[1],
                            origin[2] + rho * (Math.cos(u) * xAxis[2] + Math.sin(u) * yAxis[2]) + minorRadius * Math.sin(v) * zAxis[2]
                        ];
                    },
                    /**
                     * 将环面局部点反求为 `(u,v)`；点不在环面附近（径向偏差超限）时返回 `null`。
                     * @param pt 环面局部空间中的三维点
                     */
                    invertPoint(pt) {
                        const d = vecSub(pt, origin);
                        const dx = vecDot(d, xAxis), dy = vecDot(d, yAxis), dz = vecDot(d, zAxis);
                        const rho = Math.hypot(dx, dy);
                        const u = Math.atan2(dy, dx);
                        const v = Math.atan2(dz, rho - majorRadius);
                        const radialErr = Math.hypot(rho - (majorRadius + minorRadius * Math.cos(v)), dz - minorRadius * Math.sin(v));
                        if (radialErr > Math.max(1e-6, minorRadius * 0.05)) return null;
                        return [u, v];
                    }
                };
            }
        } else if (entity.type === 196) {
            const deloc = readPointer(p, 0, c, "DELOC");
            const radius = readReal(p, 1, c, "RADIUS");
            if (deloc === 0) throw new Error(`${c}: 196 缺少 DELOC。`);
            if (!(radius > 0)) throw new Error(`${c}: 196 球半径必须为正（${radius}）。`);
            const origin = this.getPoint116(deloc);
            let axis: Vec3 = [0, 0, 1];
            let refDir: Vec3 | null = null;
            if (form1) {
                const deaxis = readPointer(p, 2, c, "DEAXIS");
                const derefd = readPointer(p, 3, c, "DEREFD");
                if (deaxis === 0 || derefd === 0) throw new Error(`${c}: 196 Form 1 缺少 DEAXIS/DEREFD。`);
                axis = this.getDirection123(deaxis);
                refDir = this.getDirection123(derefd);
            }
            parseTrailingGroups(entity, form1 ? 4 : 3, this.log);
            const basis = planeBasisFromNormalAndRef(axis, refDir);
            const xAxis = basis.x, yAxis = basis.y, zAxis = axis;
            result = {
                kind: "sphere", de: deSeq, origin, axis: zAxis, xAxis, yAxis, radius, semiAngle: 0, majorRadius: 0, minorRadius: 0,
                /**
                 * 求值球面 `(u,v)` 处的局部三维点：`u` 为经度角，`v` 为纬度角。
                 * @param u 经度角（弧度）
                 * @param v 纬度角（弧度）
                 */
                evalPoint(u, v) {
                    const cv = Math.cos(v), sv = Math.sin(v), cu = Math.cos(u), su = Math.sin(u);
                    return [
                        origin[0] + radius * (cv * cu * xAxis[0] + cv * su * yAxis[0] + sv * zAxis[0]),
                        origin[1] + radius * (cv * cu * xAxis[1] + cv * su * yAxis[1] + sv * zAxis[1]),
                        origin[2] + radius * (cv * cu * xAxis[2] + cv * su * yAxis[2] + sv * zAxis[2])
                    ];
                },
                /**
                 * 将球面局部点反求为 `(u,v)`（经度与纬度）；原点处无法确定方位时返回 `null`。
                 * @param pt 球面局部空间中的三维点
                 */
                invertPoint(pt) {
                    const d = vecSub(pt, origin);
                    const len = Math.hypot(d[0], d[1], d[2]);
                    if (!(len > 1e-15)) return null;
                    const nz = clamp(vecDot(d, zAxis) / len, -1, 1);
                    const v = Math.asin(nz);
                    const cv = Math.cos(v);
                    const u = Math.abs(cv) < 1e-12 ? 0 : Math.atan2(vecDot(d, yAxis), vecDot(d, xAxis));
                    return [u, v];
                }
            };
        } else {
            throw new Error(`${c}: 类型 ${entity.type} 不是支持的解析曲面（192/194/196/198）。`);
        }
        this.analyticCache.set(deSeq, result);
        return result;
    }

    // -----------------------------------------------------------------------
    // 104 / 112 / 114 与统一曲面描述（118 / 120 / 122 / 140）
    // -----------------------------------------------------------------------

    /**
     * 解析并缓存 104 圆锥曲线弧的离散采样结果；退化曲线返回 `null`。
     * @param deSeq 104 实体的奇数 DE 序号
     */
    getConic104(deSeq: number): NonNullable<ReturnType<typeof sampleConicArc>> | null {
        if (this.conic104Cache.has(deSeq)) return this.conic104Cache.get(deSeq)!;
        const entity = this.requireType(deSeq, 104, `解析 104 圆锥曲线 DE #${deSeq}`);
        const c = entityContext(entity);
        if (entity.form < 0 || entity.form > 3) throw new Error(`${c}: 不支持的 104 form ${entity.form}。`);
        const p = entity.params;
        const data = {
            a: readReal(p, 0, c, "A"), b: readReal(p, 1, c, "B"), c: readReal(p, 2, c, "C"),
            d: readReal(p, 3, c, "D"), e: readReal(p, 4, c, "E"), f: readReal(p, 5, c, "F"),
            zt: readReal(p, 6, c, "ZT"),
            x1: readReal(p, 7, c, "X1"), y1: readReal(p, 8, c, "Y1"),
            x2: readReal(p, 9, c, "X2"), y2: readReal(p, 10, c, "Y2")
        };
        parseTrailingGroups(entity, 11, this.log);
        const sampled = sampleConicArc(data);
        if (sampled) this.conic104Cache.set(deSeq, sampled);
        return sampled;
    }

    /**
     * 解析并缓存 104 圆锥曲线精确参数化求值器（与 `sampleConicArc` 使用同一本地参数 `t`）。
     * @param deSeq 104 实体的奇数 DE 序号
     */
    getConicEvaluator104(deSeq: number): ReturnType<typeof buildConicArcEvaluator> {
        if (this.conicEvaluatorCache.has(deSeq)) return this.conicEvaluatorCache.get(deSeq)!;
        const entity = this.requireType(deSeq, 104, `解析 104 圆锥曲线 DE #${deSeq}`);
        const c = entityContext(entity);
        if (entity.form < 0 || entity.form > 3) throw new Error(`${c}: 不支持的 104 form ${entity.form}。`);
        const p = entity.params;
        const data = {
            a: readReal(p, 0, c, "A"), b: readReal(p, 1, c, "B"), c: readReal(p, 2, c, "C"),
            d: readReal(p, 3, c, "D"), e: readReal(p, 4, c, "E"), f: readReal(p, 5, c, "F"),
            zt: readReal(p, 6, c, "ZT"),
            x1: readReal(p, 7, c, "X1"), y1: readReal(p, 8, c, "Y1"),
            x2: readReal(p, 9, c, "X2"), y2: readReal(p, 10, c, "Y2")
        };
        const ev = buildConicArcEvaluator(data);
        this.conicEvaluatorCache.set(deSeq, ev);
        return ev;
    }

    /**
     * 解析并缓存 112 参数样条曲线，校验维数、段数、断点与多项式系数，返回曲线数据。
     * @param deSeq 112 实体的奇数 DE 序号
     */
    getSplineCurve112(deSeq: number): IgesParametricCurve112 {
        const cached = this.splineCurve112Cache.get(deSeq);
        if (cached) return cached;
        const entity = this.requireType(deSeq, 112, `解析 112 参数样条曲线 DE #${deSeq}`);
        const c = entityContext(entity);
        if (entity.form !== 0) throw new Error(`${c}: 不支持的 112 form ${entity.form}。`);
        const p = entity.params;
        const ctype = readInt(p, 0, c, "CTYPE");
        const continuity = readInt(p, 1, c, "H");
        const ndim = readInt(p, 2, c, "NDIM");
        const N = readInt(p, 3, c, "N");
        if (!(ndim === 2 || ndim === 3)) throw new Error(`${c}: 112 NDIM=${ndim} 非法（期望 2 或 3）。`);
        if (N < 1 || N > 20_000) throw new Error(`${c}: 112 段数 N=${N} 非法。`);
        const nv = 17 + 13 * N;
        if (p.length < nv) {
            throw new Error(`${c}: 112 参数不足（N=${N} 需要 ${nv} 个主参数，实际 ${p.length} 个）。`);
        }
        const breaks = readRealArray(p, 4, N + 1, c, "T 断点");
        for (let i = 1; i <= N; i++) {
            if (!(breaks[i] > breaks[i - 1])) throw new Error(`${c}: 112 断点非严格递增（T(${i + 1})=${breaks[i]} <= T(${i})=${breaks[i - 1]}）。`);
        }
        const coefs = readRealArray(p, 5 + N, 12 * N, c, "多项式系数");
        // 终止点评估值（冗余）仅校验存在，不参与求值
        readRealArray(p, 5 + N + 12 * N, 12, c, "终止点导数");
        parseTrailingGroups(entity, nv, this.log);
        const data: IgesParametricCurve112 = {
            ctype, continuity, ndim, segmentCount: N, breaks, coefs, domain: [breaks[0], breaks[N]]
        };
        this.splineCurve112Cache.set(deSeq, data);
        return data;
    }

    /**
     * 解析并缓存 114 参数样条曲面，校验段数、断点与双三次系数块，返回曲面数据。
     * @param deSeq 114 实体的奇数 DE 序号
     */
    getSplineSurface114(deSeq: number): IgesParametricSurface114 {
        const cached = this.splineSurface114Cache.get(deSeq);
        if (cached) return cached;
        const entity = this.requireType(deSeq, 114, `解析 114 参数样条曲面 DE #${deSeq}`);
        const c = entityContext(entity);
        if (entity.form !== 0) throw new Error(`${c}: 不支持的 114 form ${entity.form}。`);
        const p = entity.params;
        const ctype = readInt(p, 0, c, "CTYPE");
        const ptype = readInt(p, 1, c, "PTYPE");
        const M = readInt(p, 2, c, "M");
        const N = readInt(p, 3, c, "N");
        if (M < 1 || N < 1) throw new Error(`${c}: 114 段数 M=${M}, N=${N} 非法（要求 >=1）。`);
        if (M > 500 || N > 500 || (M + 1) * (N + 1) > 20_000) {
            throw new Error(`${c}: 114 参数块网格 ${M + 1}×${N + 1} 超过上限。`);
        }
        const nv = 6 + M + N + 48 * (M + 1) * (N + 1);
        if (p.length < nv) {
            throw new Error(`${c}: 114 参数不足（M=${M}, N=${N} 需要 ${nv} 个主参数，实际 ${p.length} 个）。`);
        }
        const breaksU = readRealArray(p, 4, M + 1, c, "TU 断点");
        const breaksV = readRealArray(p, 5 + M, N + 1, c, "TV 断点");
        for (let i = 1; i <= M; i++) {
            if (!(breaksU[i] > breaksU[i - 1])) throw new Error(`${c}: 114 TU 断点非严格递增（TU(${i + 1})=${breaksU[i]}）。`);
        }
        for (let j = 1; j <= N; j++) {
            if (!(breaksV[j] > breaksV[j - 1])) throw new Error(`${c}: 114 TV 断点非严格递增（TV(${j + 1})=${breaksV[j]}）。`);
        }
        const blocks = readRealArray(p, 6 + M + N, 48 * (M + 1) * (N + 1), c, "Bicubic 系数块");
        parseTrailingGroups(entity, nv, this.log);
        const data: IgesParametricSurface114 = {
            ctype, ptype, segmentsU: M, segmentsV: N, breaksU, breaksV, blocks,
            domainU: [breaksU[0], breaksU[M]], domainV: [breaksV[0], breaksV[N]]
        };
        this.splineSurface114Cache.set(deSeq, data);
        return data;
    }

    /**
     * 计算曲面描述在 `(u,v)` 处的局部单位法向：优先解析偏导，异常时回退有限差分。
     * @param desc 曲面描述对象
     * @param u u 参数值
     * @param v v 参数值
     */
    private descriptorNormalLocal(desc: SurfaceDescriptor, u: number, v: number): Vec3 {
        if (desc.evalDerivatives) {
            try {
                const d = desc.evalDerivatives(u, v);
                return normalizeVec3(vecCross(d.du, d.dv)) ?? [0, 0, 1];
            } catch {
                // 回退有限差分
            }
        }
        const spanU = desc.domainU ? desc.domainU[1] - desc.domainU[0] : Math.max(1, Math.abs(u));
        const spanV = desc.domainV ? desc.domainV[1] - desc.domainV[0] : Math.max(1, Math.abs(v));
        const hu = Math.max(1e-9, spanU * 1e-5);
        const hv = Math.max(1e-9, spanV * 1e-5);
        const uLo = desc.domainU ? Math.max(desc.domainU[0], u - hu) : u - hu;
        const uHi = desc.domainU ? Math.min(desc.domainU[1], u + hu) : u + hu;
        const vLo = desc.domainV ? Math.max(desc.domainV[0], v - hv) : v - hv;
        const vHi = desc.domainV ? Math.min(desc.domainV[1], v + hv) : v + hv;
        const pu0 = desc.evalPoint(uLo, v), pu1 = desc.evalPoint(uHi, v);
        const pv0 = desc.evalPoint(u, vLo), pv1 = desc.evalPoint(u, vHi);
        const du: Vec3 = [pu1[0] - pu0[0], pu1[1] - pu0[1], pu1[2] - pu0[2]];
        const dv: Vec3 = [pv1[0] - pv0[0], pv1[1] - pv0[1], pv1[2] - pv0[2]];
        return normalizeVec3(vecCross(du, dv)) ?? [0, 0, 1];
    }

    /**
     * 解析并缓存统一曲面描述（128/114/190/108/192-198/118/120/122/140），为求值、偏导与三维点反求提供统一接口。
     * @param deSeq 曲面实体的奇数 DE 序号
     * @param depth 递归引用深度（用于检测循环引用）
     */
    getSurfaceDescriptor(deSeq: number, depth = 0): SurfaceDescriptor {
        const cached = this.descriptorCache.get(deSeq);
        if (cached) return cached;
        if (depth > 16) throw new Error(`IGES: 曲面引用嵌套超过 16 层（DE #${deSeq}），可能存在循环引用。`);
        const entity = this.requireEntity(deSeq, `读取曲面描述 DE #${deSeq}`);
        const c = entityContext(entity);
        const p = entity.params;
        let desc: SurfaceDescriptor;
        if (entity.type === 128) {
            const surf = this.getNurbsSurface(deSeq);
            desc = {
                type: 128, de: deSeq,
                domainU: [surf.domainU[0], surf.domainU[1]],
                domainV: [surf.domainV[0], surf.domainV[1]],
                periodicU: false, periodicV: false,
                evalPoint: 
                    /**
                     * 求值 128 NURBS 曲面描述在 `(u,v)` 处的局部点。
                     * @param u u 参数值
                     * @param v v 参数值
                     */
                    (u, v) => evaluateNurbsSurface(surf, u, v),
                evalDerivatives: 
                    /**
                     * 求值 128 NURBS 曲面描述在 `(u,v)` 处的一阶偏导。
                     * @param u u 参数值
                     * @param v v 参数值
                     */
                    (u, v) => {
                    const d = evaluateNurbsSurfaceDerivatives(surf, u, v);
                    return { du: d.du, dv: d.dv };
                },
                invertPoint: 
                    /**
                     * 将三维点反求为 128 NURBS 曲面的参数 `(u,v)`。
                     * @param pt 目标三维点
                     * @param hint 可选的上一个参数解
                     */
                    (pt, hint) => invertNurbsSurface(surf, pt, hint),
                degree: [surf.degreeU, surf.degreeV],
                controlPoints: [surf.countU, surf.countV]
            };
        } else if (entity.type === 114) {
            const surf = this.getSplineSurface114(deSeq);
            desc = {
                type: 114, de: deSeq,
                domainU: [surf.domainU[0], surf.domainU[1]],
                domainV: [surf.domainV[0], surf.domainV[1]],
                periodicU: false, periodicV: false,
                evalPoint: 
                    /**
                     * 求值 114 参数样条曲面描述在 `(u,v)` 处的局部点。
                     * @param u u 参数值
                     * @param v v 参数值
                     */
                    (u, v) => evaluateParametricSurface114(surf, u, v),
                evalDerivatives: 
                    /**
                     * 求值 114 参数样条曲面描述在 `(u,v)` 处的一阶偏导。
                     * @param u u 参数值
                     * @param v v 参数值
                     */
                    (u, v) => {
                    const d = evaluateParametricSurface114Derivatives(surf, u, v);
                    return { du: d.du, dv: d.dv };
                },
                invertPoint: 
                    /**
                     * 使用带解析偏导的数值反求，将三维点映射到 114 曲面的参数 `(u,v)`。
                     * @param pt 目标三维点
                     * @param hint 可选的上一个参数解
                     */
                    (pt, hint) => invertParamSurfaceNumerically(
                    (u, v) => evaluateParametricSurface114(surf, u, v),
                    { u0: surf.domainU[0], u1: surf.domainU[1], v0: surf.domainV[0], v1: surf.domainV[1] },
                    pt, hint, 10,
                    (u, v) => {
                        const d = evaluateParametricSurface114Derivatives(surf, u, v);
                        return { du: d.du, dv: d.dv };
                    }
                ),
                degree: [3, 3],
                controlPoints: [surf.segmentsU + 1, surf.segmentsV + 1]
            };
        } else if (entity.type === 190 || entity.type === 108) {
            const frame = this.getPlaneFrame(deSeq);
            desc = {
                type: entity.type, de: deSeq,
                domainU: null, domainV: null,
                periodicU: false, periodicV: false,
                evalPoint: 
                    /**
                     * 求值平面描述在 `(u,v)` 处的三维点（`u`、`v` 沿平面基的 X/Y 轴）。
                     * @param u 沿平面 X 轴的坐标
                     * @param v 沿平面 Y 轴的坐标
                     */
                    (u, v): Vec3 => [
                    frame.origin[0] + u * frame.xAxis[0] + v * frame.yAxis[0],
                    frame.origin[1] + u * frame.xAxis[1] + v * frame.yAxis[1],
                    frame.origin[2] + u * frame.xAxis[2] + v * frame.yAxis[2]
                ],
                evalDerivatives: 
                    /**
                     * 返回平面恒定的两个偏导方向（局部 X、Y 基轴）。
                     */
                    (): { 
                    /** 平面沿 u 方向的偏导（等于平面 X 轴）。 */
                    du: Vec3; 
                    /** 平面沿 v 方向的偏导（等于平面 Y 轴）。 */
                    dv: Vec3 } => ({ du: frame.xAxis, dv: frame.yAxis }),
                invertPoint: 
                    /**
                     * 将三维点投影到平面基，得到 `(u,v)` 参数。
                     * @param pt 待投影的三维点
                     */
                    (pt): [number, number] => {
                    const d = vecSub(pt, frame.origin);
                    return [vecDot(d, frame.xAxis), vecDot(d, frame.yAxis)];
                },
                degree: [1, 1], controlPoints: [2, 2]
            };
        } else if (entity.type === 192 || entity.type === 194 || entity.type === 196 || entity.type === 198) {
            const analytic = this.getAnalyticSurface(deSeq);
            let domainV: [number, number] | null = null;
            if (analytic.kind === "sphere") domainV = [-Math.PI / 2, Math.PI / 2];
            else if (analytic.kind === "torus") domainV = [0, Math.PI * 2];
            const evalAnalyticDerivatives = 
                /**
                 * 用解析公式计算圆柱、圆锥、球或环面在 `(u,v)` 处的一阶偏导。
                 * @param u 第一参数值
                 * @param v 第二参数值
                 */
                (u: number, v: number): { 
                /** 解析曲面沿 u 方向的解析偏导。 */
                du: Vec3; 
                /** 解析曲面沿 v 方向的解析偏导。 */
                dv: Vec3 } => {
                const cu = Math.cos(u), su = Math.sin(u);
                const radial: Vec3 = [
                    cu * analytic.xAxis[0] + su * analytic.yAxis[0],
                    cu * analytic.xAxis[1] + su * analytic.yAxis[1],
                    cu * analytic.xAxis[2] + su * analytic.yAxis[2]
                ];
                const tangent: Vec3 = [
                    -su * analytic.xAxis[0] + cu * analytic.yAxis[0],
                    -su * analytic.xAxis[1] + cu * analytic.yAxis[1],
                    -su * analytic.xAxis[2] + cu * analytic.yAxis[2]
                ];
                if (analytic.kind === "cylinder") {
                    return { du: vecScale(tangent, analytic.radius), dv: analytic.axis };
                }
                if (analytic.kind === "cone") {
                    const tanA = Math.tan(analytic.semiAngle);
                    const r = analytic.radius + v * tanA;
                    return { du: vecScale(tangent, r), dv: vecAdd(vecScale(radial, tanA), analytic.axis) };
                }
                if (analytic.kind === "sphere") {
                    const cv = Math.cos(v), sv = Math.sin(v);
                    return {
                        du: vecScale(tangent, analytic.radius * cv),
                        dv: vecScale(vecAdd(vecSub(vecScale(radial, -sv), vecScale(analytic.axis, -cv)), [0, 0, 0]), analytic.radius)
                    };
                }
                const cv = Math.cos(v), sv = Math.sin(v);
                const rho = analytic.majorRadius + analytic.minorRadius * cv;
                return {
                    du: vecScale(tangent, rho),
                    dv: vecAdd(vecScale(radial, -analytic.minorRadius * sv), vecScale(analytic.axis, analytic.minorRadius * cv))
                };
            };
            desc = {
                type: entity.type, de: deSeq,
                domainU: [0, Math.PI * 2],
                domainV,
                periodicU: true,
                periodicV: analytic.kind === "torus",
                angularU: true,
                angularV: analytic.kind === "sphere" || analytic.kind === "torus",
                periodU: Math.PI * 2,
                periodV: analytic.kind === "torus" ? Math.PI * 2 : undefined,
                evalPoint: 
                    /**
                     * 转调解析曲面的局部点求值函数。
                     * @param u 第一参数值
                     * @param v 第二参数值
                     */
                    (u, v) => analytic.evalPoint(u, v),
                evalDerivatives: evalAnalyticDerivatives,
                invertPoint: 
                    /**
                     * 转调解析曲面的三维点反求函数。
                     * @param pt 曲面局部空间中的三维点
                     */
                    (pt) => analytic.invertPoint(pt),
                degree: [2, 2], controlPoints: [1, 1]
            };
        } else if (entity.type === 118) {
            if (entity.form !== 0 && entity.form !== 1) throw new Error(`${c}: 不支持的 118 form ${entity.form}。`);
            const de1 = readPointer(p, 0, c, "DE1");
            const de2 = readPointer(p, 1, c, "DE2");
            const dirflg = readInt(p, 2, c, "DIRFLG");
            readInt(p, 3, c, "DEVFLG");
            parseTrailingGroups(entity, 4, this.log);
            // 118 Form 0：等相对弧长（精确弧长重参数化）；Form 1：等相对参数值（原生曲线参数线性映射到 u∈[0,1]）
            const railRaw1 = entity.form === 0 ? this.getArcLengthCurve(de1) : this.getCurveEvaluator(de1);
            const railRaw2 = entity.form === 0 ? this.getArcLengthCurve(de2) : this.getCurveEvaluator(de2);
            if (!railRaw1 || !railRaw2) {
                throw new Error(`${c}: 118 导轨曲线无法构造精确求值器（DE1=#${de1}, DE2=#${de2}）。`);
            }
            const unitize = 
                /**
                 * 按 118 Form 与 `reverse` 标志重设精确导轨求值器的原生域（Form 0 为相对弧长域，Form 1 为归一化参数域）。
                 * @param ev 原始导轨曲线求值器
                 * @param reverse 是否反转导轨参数化方向
                 */
                (ev: ExactCurveEvaluator, reverse: boolean): ExactCurveEvaluator => {
                if (entity.form === 0) {
                    // 弧长求值器天然域 [0,1]
                    if (!reverse) return ev;
                    return {
                        domain: [0, 1], closed: ev.closed,
                        eval: 
                            /**
                             * 求值反向归一化后的导轨点。
                             * @param u 归一化参数（0..1）
                             */
                            (u) => ev.eval(1 - u),
                        deriv: 
                            /**
                             * 求值反向归一化后的导轨导数（带方向翻转）。
                             * @param u 归一化参数（0..1）
                             */
                            (u) => vecScale(ev.deriv(1 - u), -1)
                    };
                }
                const [a, b] = ev.domain;
                const span = b - a;
                if (!reverse) {
                    return {
                        domain: [0, 1], closed: ev.closed,
                        eval: 
                            /**
                             * 按正向仿射映射求值归一化后的导轨点。
                             * @param u 归一化参数（0..1）
                             */
                            (u) => ev.eval(a + u * span),
                        deriv: 
                            /**
                             * 按链式法则求值正向归一化后的导轨导数。
                             * @param u 归一化参数（0..1）
                             */
                            (u) => vecScale(ev.deriv(a + u * span), span)
                    };
                }
                return {
                    domain: [0, 1], closed: ev.closed,
                    eval: 
                        /**
                         * 按反向仿射映射求值归一化后的导轨点。
                         * @param u 归一化参数（0..1）
                         */
                        (u) => ev.eval(b - u * span),
                    deriv: 
                        /**
                         * 按链式法则求值反向归一化后的导轨导数。
                         * @param u 归一化参数（0..1）
                         */
                        (u) => vecScale(ev.deriv(b - u * span), -span)
                };
            };
            const rail1 = unitize(railRaw1, false);
            const rail2 = unitize(railRaw2, dirflg === 1);
            const ruledPoint = 
                /**
                 * 由两条导轨的对应点与线性参数 `v` 求值 118 直纹面上的点。
                 * @param u 沿导轨的参数
                 * @param v 两条导轨之间的线性插值参数（0..1）
                 */
                (u: number, v: number): Vec3 => {
                const a = rail1.eval(u), b = rail2.eval(u);
                return [a[0] + (b[0] - a[0]) * v, a[1] + (b[1] - a[1]) * v, a[2] + (b[2] - a[2]) * v];
            };
            desc = {
                type: 118, de: deSeq,
                domainU: [0, 1], domainV: [0, 1],
                periodicU: false, periodicV: false,
                evalPoint: ruledPoint,
                evalDerivatives: 
                    /**
                     * 解析求值 118 直纹面对 `u`、`v` 的一阶偏导。
                     * @param u 沿导轨的参数
                     * @param v 两条导轨之间的线性插值参数
                     */
                    (u, v): { 
                    /** 118 直纹面沿 u 方向的偏导。 */
                    du: Vec3; 
                    /** 118 直纹面沿 v 方向的偏导。 */
                    dv: Vec3 } => {
                    const a = rail1.eval(u), b = rail2.eval(u);
                    const da = rail1.deriv(u), db = rail2.deriv(u);
                    return {
                        du: [
                            da[0] + (db[0] - da[0]) * v,
                            da[1] + (db[1] - da[1]) * v,
                            da[2] + (db[2] - da[2]) * v
                        ],
                        dv: [b[0] - a[0], b[1] - a[1], b[2] - a[2]]
                    };
                },
                invertPoint: 
                    /**
                     * 反求三维点在 118 直纹面上的 `(u,v)`。
                     * @param pt 目标三维点
                     * @param hint 可选的上一个参数解
                     */
                    (pt, hint) => invertRuled118(rail1, rail2, pt, hint),
                degree: [1, 1], controlPoints: [2, 2]
            };
        } else if (entity.type === 120) {
            const axisPtr = readPointer(p, 0, c, "L");
            const genPtr = readPointer(p, 1, c, "C");
            const sa = readReal(p, 2, c, "SA");
            const ta = readReal(p, 3, c, "TA");
            parseTrailingGroups(entity, 4, this.log);
            const axisEnt = this.requireType(axisPtr, 110, `${c} 旋转轴`);
            const ac = entityContext(axisEnt);
            const ap = axisEnt.params;
            const a0: Vec3 = [readReal(ap, 0, ac, "X1"), readReal(ap, 1, ac, "Y1"), readReal(ap, 2, ac, "Z1")];
            const a1: Vec3 = [readReal(ap, 3, ac, "X2"), readReal(ap, 4, ac, "Y2"), readReal(ap, 5, ac, "Z2")];
            parseTrailingGroups(axisEnt, 6, this.log);
            const axisOwn = this.getOwnMatrix(axisPtr);
            const o = isIdentityMat(axisOwn) ? a0 : applyMat4Point(axisOwn, a0);
            const o2 = isIdentityMat(axisOwn) ? a1 : applyMat4Point(axisOwn, a1);
            const axis = normalizeVec3(vecSub(o2, o));
            if (!axis) throw new Error(`${c}: 120 旋转轴长度为零。`);
            let sweep = ta - sa;
            if (!(sweep > 1e-12)) throw new Error(`${c}: 120 旋转角区间 [${sa}, ${ta}] 非法。`);
            if (sweep > Math.PI * 2 + 1e-9) throw new Error(`${c}: 120 旋转角超过 2π（${sweep}）。`);
            if (sweep > Math.PI * 2) sweep = Math.PI * 2;
            const gen = this.getCurveEvaluator(genPtr) ?? this.polylineCurveEvaluator(genPtr, c);
            if (!gen) throw new Error(`${c}: 120 母线 DE #${genPtr} 无法构造求值器。`);
            const vEnd = sa + sweep;
            const revPoint = 
                /**
                 * 由母线点与旋转角 `v` 求值 120 旋转面上的点。
                 * @param u 母线参数
                 * @param v 绕旋转轴的旋转角（弧度）
                 */
                (u: number, v: number): Vec3 => rotatePointAroundAxis(gen.eval(u), o, axis, v);
            desc = {
                type: 120, de: deSeq,
                domainU: [gen.domain[0], gen.domain[1]], domainV: [sa, vEnd],
                periodicU: false, periodicV: false,
                angularV: true,
                evalPoint: revPoint,
                evalDerivatives: 
                    /**
                     * 解析求值 120 旋转面的 `u`、`v` 一阶偏导。
                     * @param u 母线参数
                     * @param v 绕旋转轴的旋转角（弧度）
                     */
                    (u, v): { 
                    /** 120 旋转面沿 u 方向的偏导。 */
                    du: Vec3; 
                    /** 120 旋转面沿 v 方向的偏导。 */
                    dv: Vec3 } => {
                    const p = revPoint(u, v);
                    return {
                        du: rotatePointAroundAxis(vecAdd(o, gen.deriv(u)), o, axis, v),
                        dv: vecCross(axis, vecSub(p, o))
                    };
                },
                invertPoint: 
                    /**
                     * 反求三维点在 120 旋转面上的 `(u,v)`。
                     * @param pt 目标三维点
                     * @param hint 可选的上一个参数解
                     */
                    (pt, hint) => invertRevolved120(gen, o, axis, sa, vEnd, pt, hint),
                nativeParam: { u: [gen.domain[0], gen.domain[1]], v: [sa, vEnd] },
                degree: [1, 1], controlPoints: [2, 2]
            };
        } else if (entity.type === 122) {
            const dirPtr = readPointer(p, 0, c, "DE");
            const lx = readReal(p, 1, c, "LX");
            const ly = readReal(p, 2, c, "LY");
            const lz = readReal(p, 3, c, "LZ");
            parseTrailingGroups(entity, 4, this.log);
            const dir = this.getCurveEvaluator(dirPtr) ?? this.polylineCurveEvaluator(dirPtr, c);
            if (!dir) throw new Error(`${c}: 122 准线 DE #${dirPtr} 无法构造求值器。`);
            const d0 = dir.eval(dir.domain[0]);
            const vec: Vec3 = [lx - d0[0], ly - d0[1], lz - d0[2]];
            if (!(Math.hypot(vec[0], vec[1], vec[2]) > 1e-15)) throw new Error(`${c}: 122 母线与准线起点重合（终止点与准线起点相同）。`);
            const tabPoint = 
                /**
                 * 由 122 准线点沿拉伸母线向量求值曲面点（`v` 为母线插值比例）。
                 * @param u 准线参数
                 * @param v 沿拉伸母线向量的比例（0..1）
                 */
                (u: number, v: number): Vec3 => {
                const q = dir.eval(u);
                return [q[0] + vec[0] * v, q[1] + vec[1] * v, q[2] + vec[2] * v];
            };
            desc = {
                type: 122, de: deSeq,
                domainU: [dir.domain[0], dir.domain[1]], domainV: [0, 1],
                periodicU: false, periodicV: false,
                evalPoint: tabPoint,
                evalDerivatives: 
                    /**
                     * 解析求值 122 拉伸面的偏导：`du` 为准线导数，`dv` 为固定母线向量。
                     * @param u 准线参数
                     */
                    (u: number): { 
                    /** 122 拉伸面沿 u 方向的偏导（准线导数）。 */
                    du: Vec3; 
                    /** 122 拉伸面沿 v 方向的偏导（固定母线向量）。 */
                    dv: Vec3 } => ({ du: dir.deriv(u), dv: vec }),
                invertPoint: 
                    /**
                     * 反求三维点在 122 拉伸面上的 `(u,v)`。
                     * @param pt 目标三维点
                     * @param hint 可选的上一个参数解
                     */
                    (pt, hint) => invertTabulated122(dir, vec, pt, hint),
                nativeParam: { u: [dir.domain[0], dir.domain[1]], v: [0, 1] },
                degree: [1, 1], controlPoints: [2, 2]
            };
        } else if (entity.type === 140) {
            const nx = readReal(p, 0, c, "NX");
            const ny = readReal(p, 1, c, "NY");
            const nz = readReal(p, 2, c, "NZ");
            const dist = readReal(p, 3, c, "D");
            const baseDe = readPointer(p, 4, c, "DE");
            parseTrailingGroups(entity, 5, this.log);
            if (baseDe === 0) throw new Error(`${c}: 140 缺省底层曲面指针 DE。`);
            const indicator = normalizeVec3([nx, ny, nz]);
            if (!indicator) throw new Error(`${c}: 140 偏移方向指示向量为零向量。`);
            const base = this.getSurfaceDescriptor(baseDe, depth + 1);
            const baseOwn = this.getOwnMatrix(baseDe);
            const evalBase = 
                /**
                 * 应用底层曲面自身 124 变换后求值基础曲面点。
                 * @param u 底层曲面 u 参数
                 * @param v 底层曲面 v 参数
                 */
                (u: number, v: number): Vec3 => applyMat4Point(baseOwn, base.evalPoint(u, v));
            const baseNormal = 
                /**
                 * 计算底层曲面经自身变换后的单位法向（优先解析偏导，失败时回退到中心差分）。
                 * @param u 底层曲面 u 参数
                 * @param v 底层曲面 v 参数
                 */
                (u: number, v: number): Vec3 => {
                if (base.evalDerivatives) {
                    try {
                        const d = base.evalDerivatives(u, v);
                        const du = isIdentityMat(baseOwn) ? d.du : applyLinear(baseOwn, d.du);
                        const dv = isIdentityMat(baseOwn) ? d.dv : applyLinear(baseOwn, d.dv);
                        const n = normalizeVec3(vecCross(du, dv));
                        if (n) return n;
                    } catch {
                        // 回退有限差分
                    }
                }
                const spanU = base.domainU ? base.domainU[1] - base.domainU[0] : Math.max(1, Math.abs(u));
                const spanV = base.domainV ? base.domainV[1] - base.domainV[0] : Math.max(1, Math.abs(v));
                const hu = Math.max(1e-9, spanU * 1e-5);
                const hv = Math.max(1e-9, spanV * 1e-5);
                const uLo = base.domainU ? Math.max(base.domainU[0], u - hu) : u - hu;
                const uHi = base.domainU ? Math.min(base.domainU[1], u + hu) : u + hu;
                const vLo = base.domainV ? Math.max(base.domainV[0], v - hv) : v - hv;
                const vHi = base.domainV ? Math.min(base.domainV[1], v + hv) : v + hv;
                const pu0 = evalBase(uLo, v), pu1 = evalBase(uHi, v);
                const pv0 = evalBase(u, vLo), pv1 = evalBase(u, vHi);
                const du: Vec3 = [pu1[0] - pu0[0], pu1[1] - pu0[1], pu1[2] - pu0[2]];
                const dv: Vec3 = [pv1[0] - pv0[0], pv1[1] - pv0[1], pv1[2] - pv0[2]];
                return normalizeVec3(vecCross(du, dv)) ?? [0, 0, 1];
            };
            const refU = base.domainU ? (base.domainU[0] + base.domainU[1]) * 0.5 : 0;
            const refV = base.domainV ? (base.domainV[0] + base.domainV[1]) * 0.5 : 0;
            const sign = vecDot(baseNormal(refU, refV), indicator) >= 0 ? 1 : -1;
            const offsetPoint = 
                /**
                 * 按底层曲面法向偏移 `dist * sign`，求值 140 偏移面上的点。
                 * @param u 底层曲面 u 参数
                 * @param v 底层曲面 v 参数
                 */
                (u: number, v: number): Vec3 => {
                const bp = evalBase(u, v);
                const n = baseNormal(u, v);
                const d = dist * sign;
                return [bp[0] + d * n[0], bp[1] + d * n[1], bp[2] + d * n[2]];
            };
            desc = {
                type: 140, de: deSeq,
                domainU: base.domainU, domainV: base.domainV,
                periodicU: base.periodicU, periodicV: base.periodicV,
                periodU: base.periodU, periodV: base.periodV,
                angularU: base.angularU, angularV: base.angularV,
                nativeParam: base.nativeParam,
                evalPoint: offsetPoint,
                evalDerivatives: 
                    /**
                     * 用有限差分近似计算偏移面在 `(u,v)` 处的一阶偏导。
                     * @param u 偏移面 u 参数
                     * @param v 偏移面 v 参数
                     */
                    (u, v): { 
                    /** 140 偏移面沿 u 方向的有限差分偏导。 */
                    du: Vec3; 
                    /** 140 偏移面沿 v 方向的有限差分偏导。 */
                    dv: Vec3 } => {
                    const spanU = base.domainU ? base.domainU[1] - base.domainU[0] : Math.max(1, Math.abs(u));
                    const spanV = base.domainV ? base.domainV[1] - base.domainV[0] : Math.max(1, Math.abs(v));
                    const hu = Math.max(1e-8, spanU * 1e-4);
                    const hv = Math.max(1e-8, spanV * 1e-4);
                    const uLo = base.domainU ? Math.max(base.domainU[0], u - hu) : u - hu;
                    const uHi = base.domainU ? Math.min(base.domainU[1], u + hu) : u + hu;
                    const vLo = base.domainV ? Math.max(base.domainV[0], v - hv) : v - hv;
                    const vHi = base.domainV ? Math.min(base.domainV[1], v + hv) : v + hv;
                    const pu0 = offsetPoint(uLo, v), pu1 = offsetPoint(uHi, v);
                    const pv0 = offsetPoint(u, vLo), pv1 = offsetPoint(u, vHi);
                    return {
                        du: [(pu1[0] - pu0[0]) / (uHi - uLo), (pu1[1] - pu0[1]) / (uHi - uLo), (pu1[2] - pu0[2]) / (uHi - uLo)],
                        dv: [(pv1[0] - pv0[0]) / (vHi - vLo), (pv1[1] - pv0[1]) / (vHi - vLo), (pv1[2] - pv0[2]) / (vHi - vLo)]
                    };
                },
                invertPoint: base.domainU && base.domainV
                    ? (pt, hint) => invertParamSurfaceNumerically(
                        offsetPoint,
                        { u0: base.domainU![0], u1: base.domainU![1], v0: base.domainV![0], v1: base.domainV![1] },
                        pt, hint, 10,
                        (uu, vv) => {
                            const spanU = base.domainU![1] - base.domainU![0];
                            const spanV = base.domainV![1] - base.domainV![0];
                            const hu = Math.max(1e-8, spanU * 1e-4);
                            const hv = Math.max(1e-8, spanV * 1e-4);
                            const uLo = Math.max(base.domainU![0], uu - hu), uHi = Math.min(base.domainU![1], uu + hu);
                            const vLo = Math.max(base.domainV![0], vv - hv), vHi = Math.min(base.domainV![1], vv + hv);
                            const pu0 = offsetPoint(uLo, vv), pu1 = offsetPoint(uHi, vv);
                            const pv0 = offsetPoint(uu, vLo), pv1 = offsetPoint(uu, vHi);
                            return {
                                du: [(pu1[0] - pu0[0]) / (uHi - uLo), (pu1[1] - pu0[1]) / (uHi - uLo), (pu1[2] - pu0[2]) / (uHi - uLo)],
                                dv: [(pv1[0] - pv0[0]) / (vHi - vLo), (pv1[1] - pv0[1]) / (vHi - vLo), (pv1[2] - pv0[2]) / (vHi - vLo)]
                            };
                        }
                    )
                    : undefined,
                degree: base.degree, controlPoints: base.controlPoints
            };
        } else {
            throw new Error(`${c}: 类型 ${entity.type} 不是可描述的曲面实体。`);
        }
        this.descriptorCache.set(deSeq, desc);
        return desc;
    }

    // -----------------------------------------------------------------------
    // 106 数据解析 / 102 成员消歧
    // -----------------------------------------------------------------------

    /**
     * 解析 106 的 IP/N 与坐标元组；返回主参数数量 `nv` 与点/可选向量列表，并在 form 与 IP 不一致时告警。
     * @param entity 106 重复点或折线实体
     */
    parse106Data(entity: IGESEntity): { 
        /** 106 实体的坐标解释模式 IP（1 为 XY+ZT，2 为 XYZ，3 为点加向量）。 */
        ip: number; 
        /** 106 实体的元组数量 N。 */
        n: number; 
        /** 106 实体的主参数数量。 */
        nv: number; 
        /** 解析出的三维点元组列表。 */
        points: Vec3[]; 
        /** IP=3 时解析出的方向/向量元组列表，其余模式为 `null`。 */
        vectors: Vec3[] | null } {
        const c = entityContext(entity);
        const p = entity.params;
        const ip = readInt(p, 0, c, "IP");
        const N = readInt(p, 1, c, "N");
        if (ip !== 1 && ip !== 2 && ip !== 3) {
            throw new Error(`${c}: 106 的 IP=${ip} 非法（期望 1、2 或 3）。`);
        }
        if (N < 1) throw new Error(`${c}: 106 的元组数 N=${N} 非法（必须 >= 1）。`);
        let nv: number;
        const points: Vec3[] = [];
        let vectors: Vec3[] | null = null;
        if (ip === 1) {
            nv = 3 + 2 * N;
            if (p.length < nv) throw new Error(`${c}: 106 (IP=1, N=${N}) 参数不足：需要 ${nv} 个主参数，实际 ${p.length} 个。`);
            const zt = readReal(p, 2, c, "ZT");
            for (let i = 0; i < N; i++) {
                points.push([readReal(p, 3 + 2 * i, c, `X(${i + 1})`), readReal(p, 4 + 2 * i, c, `Y(${i + 1})`), zt]);
            }
        } else if (ip === 2) {
            nv = 2 + 3 * N;
            if (p.length < nv) throw new Error(`${c}: 106 (IP=2, N=${N}) 参数不足：需要 ${nv} 个主参数，实际 ${p.length} 个。`);
            for (let i = 0; i < N; i++) {
                points.push([
                    readReal(p, 2 + 3 * i, c, `X(${i + 1})`),
                    readReal(p, 3 + 3 * i, c, `Y(${i + 1})`),
                    readReal(p, 4 + 3 * i, c, `Z(${i + 1})`)
                ]);
            }
        } else {
            nv = 2 + 6 * N;
            if (p.length < nv) throw new Error(`${c}: 106 (IP=3, N=${N}) 参数不足：需要 ${nv} 个主参数，实际 ${p.length} 个。`);
            vectors = [];
            for (let i = 0; i < N; i++) {
                const base = 2 + 6 * i;
                points.push([
                    readReal(p, base, c, `X(${i + 1})`),
                    readReal(p, base + 1, c, `Y(${i + 1})`),
                    readReal(p, base + 2, c, `Z(${i + 1})`)
                ]);
                vectors.push([
                    readReal(p, base + 3, c, `I(${i + 1})`),
                    readReal(p, base + 4, c, `J(${i + 1})`),
                    readReal(p, base + 5, c, `K(${i + 1})`)
                ]);
            }
        }
        const expectedIp = (entity.form === 2 || entity.form === 12) ? 2 : (entity.form === 3 || entity.form === 13) ? 3 : 1;
        if ((entity.form === 1 || entity.form === 2 || entity.form === 3 || entity.form === 11 || entity.form === 12 || entity.form === 13 || entity.form === 63) && ip !== expectedIp) {
            this.warnOnce(`106-ip-form`, `${c}: form ${entity.form} 与 IP=${ip} 不一致（规范要求 IP=${expectedIp}），按 IP 解析坐标元组。`);
        }
        return { ip, n: N, nv, points, vectors };
    }

    /**
     * 解析 102 的成员指针：优先按 IGES 5.3 的 N 个直接曲线指针布局，失败时兼容旧式 `(K,P)` 成员对布局。
     * @param entity 102 复合曲线实体
     */
    resolve102Members(entity: IGESEntity): { 
        /** 解析出的 102 成员曲线 DE 指针列表。 */
        members: number[]; 
        /** 按所采用成员布局计算的主参数数量。 */
        nv: number; 
        /** 是否采用了兼容旧式 `(K,P)` 成员对布局。 */
        legacy: boolean } {
        const c = entityContext(entity);
        const p = entity.params;
        const N = readInt(p, 0, c, "N");
        if (N < 1 || N > 10_000) throw new Error(`${c}: 102 成员数 N=${N} 非法（允许 1..10000）。`);
        const tokenPointer = 
            /**
             * 尝试把指定参数下标解析为整数值；参数不存在、为空或不是整数时返回 `null`。
             * @param idx 参数列表中的从 0 开始下标
             */
            (idx: number): number | null => {
            if (idx >= p.length) return null;
            const t = p[idx];
            if (t.kind === "int") return t.value!;
            if (t.kind === "real" && Number.isInteger(t.value)) return t.value!;
            return null;
        };
        let directOk = p.length >= 1 + N;
        if (directOk) {
            for (let i = 0; i < N; i++) {
                const ptr = tokenPointer(1 + i);
                if (ptr === null || ptr <= 0 || ptr % 2 === 0) { directOk = false; break; }
                const target = this.file.entities.get(ptr);
                if (!target || !CURVE_ENTITY_TYPES.has(target.type)) { directOk = false; break; }
            }
        }
        if (directOk) {
            const members: number[] = [];
            for (let i = 0; i < N; i++) members.push(tokenPointer(1 + i)!);
            return { members, nv: 1 + N, legacy: false };
        }
        let pairOk = p.length >= 1 + 2 * N;
        if (pairOk) {
            for (let i = 0; i < N; i++) {
                const k = tokenPointer(1 + 2 * i);
                const ptr = tokenPointer(2 + 2 * i);
                if (k === null || ptr === null || ptr <= 0 || ptr % 2 === 0) { pairOk = false; break; }
                const target = this.file.entities.get(ptr);
                if (!target || !CURVE_ENTITY_TYPES.has(target.type)) { pairOk = false; break; }
                if (k !== target.type && !CURVE_ENTITY_TYPES.has(k)) { pairOk = false; break; }
            }
        }
        if (pairOk) {
            const members: number[] = [];
            for (let i = 0; i < N; i++) members.push(tokenPointer(2 + 2 * i)!);
            return { members, nv: 1 + 2 * N, legacy: true };
        }
        throw new Error(`${c}: 102 复合曲线的成员指针不足或指向不存在的实体（N=${N}，参数数 ${p.length}）。`);
    }

    // -----------------------------------------------------------------------
    // 曲线采样（模型空间 / 参数空间）
    // -----------------------------------------------------------------------

    /**
     * 在模型空间中采样曲线实体（含自身 DE 变换与可选额外父矩阵），返回三维点列与闭合状态；不支持的曲线返回 `null`。
     * @param deSeq 曲线实体的奇数 DE 序号
     * @param extraMatrix 可选的额外父级行向量矩阵（null 表示仅使用自身变换）
     * @param depth 曲线引用递归深度
     */
    sampleModelCurve(deSeq: number, extraMatrix: Float32Array | null, depth = 0): { 
        /** 模型空间曲线采样点列表。 */
        points: Vec3[]; 
        /** 采样曲线是否闭合。 */
        closed: boolean } | null {
        if (depth > MAX_CURVE_DEPTH) {
            throw new Error(`IGES: 曲线引用嵌套超过 ${MAX_CURVE_DEPTH} 层（DE #${deSeq}），可能存在循环引用。`);
        }
        const entity = this.requireEntity(deSeq, `采样曲线 DE #${deSeq}`);
        const c = entityContext(entity);
        const p = entity.params;
        const total = extraMatrix ? this.getTotalMatrix(deSeq, extraMatrix) : this.getOwnMatrix(deSeq);

        switch (entity.type) {
            case 110: {
                const a: Vec3 = [readReal(p, 0, c, "X1"), readReal(p, 1, c, "Y1"), readReal(p, 2, c, "Z1")];
                const b: Vec3 = [readReal(p, 3, c, "X2"), readReal(p, 4, c, "Y2"), readReal(p, 5, c, "Z2")];
                parseTrailingGroups(entity, 6, this.log);
                return { points: transformPoints([a, b], total), closed: false };
            }
            case 100: {
                const zt = readReal(p, 0, c, "ZT");
                const cx = readReal(p, 1, c, "X1"), cy = readReal(p, 2, c, "Y1");
                const sx = readReal(p, 3, c, "X2"), sy = readReal(p, 4, c, "Y2");
                const ex = readReal(p, 5, c, "X3"), ey = readReal(p, 6, c, "Y3");
                parseTrailingGroups(entity, 7, this.log);
                const arc = sampleArc2D(cx, cy, sx, sy, ex, ey);
                if (arc.points.length === 0) return null;
                const pts = arc.points.map(([x, y]) => applyMat4Point(total, [x, y, zt] as Vec3));
                return { points: pts, closed: arc.fullCircle };
            }
            case 106: {
                if (!(entity.form === 11 || entity.form === 12 || entity.form === 13 || entity.form === 63)) return null;
                const data = this.parse106Data(entity);
                parseTrailingGroups(entity, data.nv, this.log);
                let pts = transformPoints(data.points, total);
                const closed = data.n === 1 || distance3(pts[0], pts[pts.length - 1]) <= 1e-9 * Math.max(1, Math.abs(pts[0][0]), Math.abs(pts[0][1]), Math.abs(pts[0][2]));
                if (entity.form === 63 && closed && pts.length > 1) pts = pts.slice(0, -1);
                return { points: pts, closed: entity.form === 63 ? true : closed };
            }
            case 102: {
                const resolved = this.resolve102Members(entity);
                if (resolved.legacy) {
                    this.warnOnce("102-legacy", `${c}: 使用旧式 (K,P) 成员对布局解析 102 复合曲线。`);
                }
                parseTrailingGroups(entity, resolved.nv, this.log);
                const combined: Vec3[] = [];
                for (const member of resolved.members) {
                    const child = this.sampleModelCurve(member, null, depth + 1);
                    if (!child) {
                        this.limitOnce(`102-member-${member}`, `${c}: 成员 DE #${member} 的曲线类型暂不支持采样，已跳过。`);
                        continue;
                    }
                    appendPointsStitched(combined, child.points);
                }
                const pts = transformPoints(combined, total);
                const closed = pts.length > 2 && distance3(pts[0], pts[pts.length - 1]) <= 1e-9 * Math.max(1, Math.abs(pts[0][0]), Math.abs(pts[0][1]), Math.abs(pts[0][2]));
                if (closed) pts.pop();
                return { points: pts, closed };
            }
            case 126: {
                const curve = this.getNurbsCurve(deSeq);
                const rawPts = sampleNurbsCurve3D(curve, defaultCurveSteps(curve));
                const pts = transformPoints(rawPts, total);
                const closed = pts.length > 2 && distance3(pts[0], pts[pts.length - 1]) <= 1e-9 * Math.max(1, Math.abs(pts[0][0]), Math.abs(pts[0][1]), Math.abs(pts[0][2]));
                if (closed) pts.pop();
                return { points: pts, closed };
            }
            case 104: {
                const sample = this.getConic104(deSeq);
                if (!sample) return null;
                const pts = transformPoints(sample.points, total);
                if (sample.closed && pts.length > 1) pts.pop();
                return { points: pts, closed: sample.closed };
            }
            case 112: {
                const curve = this.getSplineCurve112(deSeq);
                const spans = curve.segmentCount;
                const steps = Math.round(clamp(Math.max(16, 16 * spans), 16, 256));
                const rawPts = sampleParametricCurve112(curve, steps);
                const pts = transformPoints(rawPts, total);
                const closed = pts.length > 2 && distance3(pts[0], pts[pts.length - 1]) <= 1e-9 * Math.max(1, Math.abs(pts[0][0]), Math.abs(pts[0][1]), Math.abs(pts[0][2]));
                if (closed) pts.pop();
                return { points: pts, closed };
            }
            default:
                return null;
        }
    }

    /**
     * 为支持的曲线类型构造并缓存原生精确求值器（已包含实体 124 变换）；无法求值时返回 `null`。
     * @param deSeq 曲线实体的奇数 DE 序号
     * @param depth 曲线引用递归深度
     */
    getCurveEvaluator(deSeq: number, depth = 0): ExactCurveEvaluator | null {
        const cached = this.curveEvaluatorCache.get(deSeq);
        if (cached !== undefined) return cached;
        if (depth > MAX_CURVE_DEPTH) {
            throw new Error(`IGES: 曲线引用嵌套超过 ${MAX_CURVE_DEPTH} 层（DE #${deSeq}），可能存在循环引用。`);
        }
        let entity: IGESEntity;
        try {
            entity = this.requireEntity(deSeq, `解析曲线求值器 DE #${deSeq}`);
        } catch {
            this.curveEvaluatorCache.set(deSeq, null);
            return null;
        }
        const c = entityContext(entity);
        const p = entity.params;
        const total = this.getOwnMatrix(deSeq);
        const hasMatrix = !isIdentityMat(total);
        const wp = 
            /**
             * 将曲线局部空间中的点应用实体总变换，返回世界空间点。
             * @param pt 曲线局部空间中的三维点
             */
            (pt: Vec3): Vec3 => hasMatrix ? applyMat4Point(total, pt) : pt;
        const wd = 
            /**
             * 将曲线局部空间中的向量应用变换线性部分，返回世界空间方向。
             * @param v 曲线局部空间中的向量
             */
            (v: Vec3): Vec3 => hasMatrix ? applyLinear(total, v) : v;
        let ev: ExactCurveEvaluator | null = null;
        try {
            switch (entity.type) {
                case 110: {
                    const a: Vec3 = [readReal(p, 0, c, "X1"), readReal(p, 1, c, "Y1"), readReal(p, 2, c, "Z1")];
                    const b: Vec3 = [readReal(p, 3, c, "X2"), readReal(p, 4, c, "Y2"), readReal(p, 5, c, "Z2")];
                    parseTrailingGroups(entity, 6, this.log);
                    const d = vecSub(b, a);
                    ev = {
                        domain: [0, 1], closed: false,
                        eval: 
                            /**
                             * 求值 110 直线精确求值器的点（`t=0` 为起点，`t=1` 为终点）。
                             * @param t 直线参数（0..1）
                             */
                            (t) => wp([a[0] + d[0] * t, a[1] + d[1] * t, a[2] + d[2] * t]),
                        deriv: 
                            /**
                             * 返回 110 直线的常量方向导数。
                             */
                            () => wd(d)
                    };
                    break;
                }
                case 100: {
                    const zt = readReal(p, 0, c, "ZT");
                    const cx = readReal(p, 1, c, "X1"), cy = readReal(p, 2, c, "Y1");
                    const sx = readReal(p, 3, c, "X2"), sy = readReal(p, 4, c, "Y2");
                    const ex = readReal(p, 5, c, "X3"), ey = readReal(p, 6, c, "Y3");
                    parseTrailingGroups(entity, 7, this.log);
                    const r = Math.hypot(sx - cx, sy - cy);
                    if (!(r > 1e-15)) break;
                    const a0 = Math.atan2(sy - cy, sx - cx);
                    const full = Math.hypot(sx - ex, sy - ey) <= 1e-12 * Math.max(1, r);
                    let sweep: number;
                    if (full) sweep = Math.PI * 2;
                    else {
                        sweep = Math.atan2(ey - cy, ex - cx) - a0;
                        while (sweep <= 1e-12) sweep += Math.PI * 2;
                    }
                    ev = {
                        domain: [0, sweep], closed: full,
                        eval: 
                            /**
                             * 求值 100 圆弧精确求值器的点。
                             * @param t 相对圆弧起点的扫掠角（弧度）
                             */
                            (t) => wp([cx + r * Math.cos(a0 + t), cy + r * Math.sin(a0 + t), zt]),
                        deriv: 
                            /**
                             * 求值 100 圆弧的切向量。
                             * @param t 相对圆弧起点的扫掠角（弧度）
                             */
                            (t) => wd([-r * Math.sin(a0 + t), r * Math.cos(a0 + t), 0])
                    };
                    break;
                }
                case 104: {
                    const conic = this.getConicEvaluator104(deSeq);
                    if (!conic) break;
                    ev = {
                        domain: [conic.domain[0], conic.domain[1]], closed: conic.closed,
                        eval: 
                            /**
                             * 求值 104 圆锥曲线精确求值器的点。
                             * @param t 本地圆锥曲线参数
                             */
                            (t) => wp(conic.eval(t)),
                        deriv: 
                            /**
                             * 求值 104 圆锥曲线的一阶导数。
                             * @param t 本地圆锥曲线参数
                             */
                            (t) => wd(conic.deriv(t))
                    };
                    break;
                }
                case 112: {
                    const spline = this.getSplineCurve112(deSeq);
                    ev = {
                        domain: [spline.domain[0], spline.domain[1]], closed: false,
                        eval: 
                            /**
                             * 求值 112 参数样条曲线的精确点。
                             * @param t 样条曲线参数
                             */
                            (t) => wp(evaluateParametricCurve112(spline, t)),
                        deriv: 
                            /**
                             * 求值 112 参数样条曲线的一阶导数。
                             * @param t 样条曲线参数
                             */
                            (t) => wd(evaluateParametricCurve112Derivatives(spline, t).du)
                    };
                    break;
                }
                case 126: {
                    const curve = this.getNurbsCurve(deSeq);
                    ev = {
                        domain: [curve.domain[0], curve.domain[1]], closed: false,
                        eval: 
                            /**
                             * 求值 126 NURBS 曲线点（经实体 DE 变换）。
                             * @param t NURBS 曲线参数
                             */
                            (t) => wp(evaluateNurbsCurveDerivatives(curve, t).point),
                        deriv: 
                            /**
                             * 求值 126 NURBS 曲线一阶导数（经实体 DE 变换）。
                             * @param t NURBS 曲线参数
                             */
                            (t) => wd(evaluateNurbsCurveDerivatives(curve, t).du)
                    };
                    break;
                }
                case 106: {
                    if (!(entity.form === 11 || entity.form === 12 || entity.form === 13 || entity.form === 63)) break;
                    const data = this.parse106Data(entity);
                    parseTrailingGroups(entity, data.nv, this.log);
                    let pts = data.points;
                    if (pts.length < 2) break;
                    const last = pts[pts.length - 1], first = pts[0];
                    if (entity.form === 63 && distance3(last, first) > 1e-12 * Math.max(1, Math.abs(first[0]), Math.abs(first[1]), Math.abs(first[2]))) {
                        pts = [...pts, first];
                    }
                    const nSeg = pts.length - 1;
                    ev = {
                        domain: [0, nSeg], closed: entity.form === 63,
                        eval: 
                            /**
                             * 求值 106 折线精确求值器的点（参数域为段索引）。
                             * @param t 折线参数（0 到段数）
                             */
                            (t) => {
                            const tt = clamp(t, 0, nSeg);
                            const seg = Math.min(nSeg - 1, Math.floor(tt));
                            const f = tt - seg;
                            const a = pts[seg], b = pts[seg + 1];
                            return wp([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f]);
                        },
                        deriv: 
                            /**
                             * 求值 106 折线的分段常量切向量。
                             * @param t 折线参数（0 到段数）
                             */
                            (t) => {
                            const seg = Math.min(nSeg - 1, Math.max(0, Math.floor(clamp(t, 0, nSeg) - (t >= nSeg ? 1e-9 : 0))));
                            return wd(vecSub(pts[seg + 1], pts[seg]));
                        }
                    };
                    break;
                }
                case 102: {
                    const resolved = this.resolve102Members(entity);
                    parseTrailingGroups(entity, resolved.nv, this.log);
                    const children: ExactCurveEvaluator[] = [];
                    for (const member of resolved.members) {
                        const child = this.getCurveEvaluator(member, depth + 1);
                        if (!child || !(child.domain[1] > child.domain[0])) {
                            this.limitOnce(`102-eval-${member}`, `${c}: 成员 DE #${member} 无法构造精确求值器，已跳过。`);
                            continue;
                        }
                        children.push(child);
                    }
                    if (children.length === 0) break;
                    const count = children.length;
                    ev = {
                        domain: [0, count], closed: false,
                        eval: 
                            /**
                             * 按成员相对参数求值 102 复合曲线的点。
                             * @param t 复合曲线参数（0 到成员数）
                             */
                            (t) => {
                            const tt = clamp(t, 0, count);
                            const idx = Math.min(count - 1, Math.floor(tt));
                            const f = tt - idx;
                            const ch = children[idx];
                            return wp(ch.eval(ch.domain[0] + (ch.domain[1] - ch.domain[0]) * f));
                        },
                        deriv: 
                            /**
                             * 按成员链式参数求值 102 复合曲线的切向量。
                             * @param t 复合曲线参数（0 到成员数）
                             */
                            (t) => {
                            const tt = clamp(t, 0, count);
                            const idx = Math.min(count - 1, Math.floor(tt));
                            const ch = children[idx];
                            return wd(vecScale(ch.deriv(ch.domain[0] + (ch.domain[1] - ch.domain[0]) * (tt - idx)), ch.domain[1] - ch.domain[0]));
                        }
                    };
                    break;
                }
                default:
                    break;
            }
        } catch (error) {
            this.limitOnce(`curve-eval-${deSeq}`, `${c}: 精确曲线求值器构造失败（${error instanceof Error ? error.message : String(error)}），回退采样。`);
            ev = null;
        }
        this.curveEvaluatorCache.set(deSeq, ev);
        return ev;
    }

    /**
     * 取得并缓存 118 的等弧长重参数化求值器（Form 0 使用：`u∈[0,1]` 对应相对弧长）。
     * @param deSeq 曲线实体的奇数 DE 序号
     */
    getArcLengthCurve(deSeq: number): ExactCurveEvaluator | null {
        const cached = this.arcLengthCache.get(deSeq);
        if (cached) return cached;
        const base = this.getCurveEvaluator(deSeq);
        if (!base || !(base.domain[1] > base.domain[0])) return null;
        const ev = makeArcLengthReparameterization(base);
        this.arcLengthCache.set(deSeq, ev);
        return ev;
    }

    /**
     * 对缺少原生精确求值器的曲线（如 130/132），回退为由模型空间采样折线构造的精确分段线性求值器。
     * @param deSeq 曲线实体的奇数 DE 序号
     * @param context 实体诊断上下文
     */
    polylineCurveEvaluator(deSeq: number, context: string): ExactCurveEvaluator | null {
        try {
            const sample = this.sampleModelCurve(deSeq, null, 0);
            if (!sample || sample.points.length < 2) return null;
            this.limitOnce(`curve-polyline-${deSeq}`, `${context}: 曲线 DE #${deSeq} 类型缺少精确求值器，程序化曲面使用自适应采样折线近似。`);
            return polylineCurveEvaluatorFromPoints(sample.points, sample.closed);
        } catch {
            return null;
        }
    }

    /**
     * 在参数空间中采样曲线实体，返回二维点列与闭合状态；不支持的曲线类型返回 `null`。
     * @param deSeq 曲线实体的奇数 DE 序号
     * @param depth 参数曲线引用递归深度
     */
    sampleParamCurve(deSeq: number, depth = 0): { 
        /** 参数空间曲线采样点列表。 */
        points: Vec2[]; 
        /** 参数曲线是否闭合。 */
        closed: boolean } | null {
        if (depth > MAX_CURVE_DEPTH) {
            throw new Error(`IGES: 参数曲线引用嵌套超过 ${MAX_CURVE_DEPTH} 层（DE #${deSeq}）。`);
        }
        const entity = this.requireEntity(deSeq, `采样参数曲线 DE #${deSeq}`);
        const c = entityContext(entity);
        const p = entity.params;
        switch (entity.type) {
            case 126: {
                const curve = this.getNurbsCurve(deSeq);
                const pts = sampleNurbsCurve2D(curve, defaultCurveSteps(curve));
                const closed = pts.length > 2 && Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) <= 1e-9 * Math.max(1, Math.abs(pts[0][0]), Math.abs(pts[0][1]));
                if (closed) pts.pop();
                return { points: pts, closed };
            }
            case 100: {
                const zt = readReal(p, 0, c, "ZT");
                void zt;
                const arc = sampleArc2D(readReal(p, 1, c, "X1"), readReal(p, 2, c, "Y1"), readReal(p, 3, c, "X2"), readReal(p, 4, c, "Y2"), readReal(p, 5, c, "X3"), readReal(p, 6, c, "Y3"));
                parseTrailingGroups(entity, 7, this.log);
                if (arc.points.length === 0) return null;
                let pts = arc.points;
                if (arc.fullCircle && pts.length > 1) pts = pts.slice(0, -1);
                return { points: pts, closed: arc.fullCircle };
            }
            case 110: {
                const a: Vec2 = [readReal(p, 0, c, "X1"), readReal(p, 1, c, "Y1")];
                const b: Vec2 = [readReal(p, 3, c, "X2"), readReal(p, 4, c, "Y2")];
                parseTrailingGroups(entity, 6, this.log);
                return { points: [a, b], closed: false };
            }
            case 106: {
                if (!(entity.form === 11 || entity.form === 63 || entity.form === 12 || entity.form === 13)) return null;
                const data = this.parse106Data(entity);
                parseTrailingGroups(entity, data.nv, this.log);
                if (data.ip !== 1) {
                    this.limitOnce(`pcurve106-ip${data.ip}`, `${c}: 参数空间 106 仅按 (X,Y) 解释，IP=${data.ip} 的 Z/向量分量已忽略。`);
                }
                let pts: Vec2[] = data.points.map(pt => [pt[0], pt[1]] as Vec2);
                const closed = pts.length > 2 && Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) <= 1e-9 * Math.max(1, Math.abs(pts[0][0]), Math.abs(pts[0][1]));
                if (closed) pts = pts.slice(0, -1);
                return { points: pts, closed: entity.form === 63 ? true : closed };
            }
            case 102: {
                const resolved = this.resolve102Members(entity);
                parseTrailingGroups(entity, resolved.nv, this.log);
                const combined: Vec2[] = [];
                for (const member of resolved.members) {
                    const child = this.sampleParamCurve(member, depth + 1);
                    if (!child) {
                        this.limitOnce(`pcurve102-${member}`, `${c}: 参数曲线成员 DE #${member} 暂不支持采样。`);
                        continue;
                    }
                    appendPoints2DStitched(combined, child.points);
                }
                const closed = combined.length > 2 && Math.hypot(combined[0][0] - combined[combined.length - 1][0], combined[0][1] - combined[combined.length - 1][1]) <= 1e-9 * Math.max(1, Math.abs(combined[0][0]), Math.abs(combined[0][1]));
                if (closed) combined.pop();
                return { points: combined, closed };
            }
            case 104: {
                const sample = this.getConic104(deSeq);
                if (!sample) return null;
                let pts: Vec2[] = sample.points.map(pt => [pt[0], pt[1]] as Vec2);
                if (sample.closed && pts.length > 1) pts = pts.slice(0, -1);
                return { points: pts, closed: sample.closed };
            }
            case 112: {
                const curve = this.getSplineCurve112(deSeq);
                if (curve.ndim === 3) {
                    // 参数曲线按 (X,Y) 解释为 (u,v)
                    this.limitOnce(`pcurve112-3d-${deSeq}`, `${c}: 112 参数空间曲线 NDIM=3，仅取 (X,Y) 作为 (u,v)。`);
                }
                const steps = Math.round(clamp(Math.max(16, 16 * curve.segmentCount), 16, 256));
                const raw = sampleParametricCurve112(curve, steps);
                let pts: Vec2[] = raw.map(pt => [pt[0], pt[1]] as Vec2);
                const closed = pts.length > 2 && Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) <= 1e-9 * Math.max(1, Math.abs(pts[0][0]), Math.abs(pts[0][1]));
                if (closed) pts = pts.slice(0, -1);
                return { points: pts, closed };
            }
            default:
                return null;
        }
    }

    // -----------------------------------------------------------------------
    // 顶点/多边形/网格发射辅助
    // -----------------------------------------------------------------------

    /**
     * 向网格构建器添加顶点，并校验坐标有限性、float32 范围及全局顶点数上限。
     * @param builder 接收顶点的网格构建器
     * @param p 世界空间三维点
     * @param context 实体或几何诊断上下文
     */
    addVertex(builder: MeshBuilder, p: Vec3, context: string): number {
        if (!Number.isFinite(p[0]) || !Number.isFinite(p[1]) || !Number.isFinite(p[2])) {
            throw new Error(`${context}: 几何求值产生非有限坐标（${p.join(", ")}）。`);
        }
        if (!Number.isFinite(Math.fround(p[0])) || !Number.isFinite(Math.fround(p[1])) || !Number.isFinite(Math.fround(p[2]))) {
            throw new Error(`${context}: 坐标 (${p.join(", ")}) 超出 float32 可表示范围。`);
        }
        if (!(this.brepCapture && builder === this.brepCapture.builder)) {
            if (++this.totalVertices > MAX_TOTAL_VERTICES) {
                throw new Error(`${context}: 输出顶点总数超过上限 ${MAX_TOTAL_VERTICES}。`);
            }
        }
        return builder.addVertex(p[0], p[1], p[2], 1);
    }

    /**
     * 向网格构建器添加面（三角面或多边形），并校验全局面数上限。
     * @param builder 接收面的网格构建器
     * @param vertexIndices 组成该面的顶点索引列表
     * @param context 实体或几何诊断上下文
     * @param options 可选的 UV、法线、材质与分组属性
     */
    addFace(builder: MeshBuilder, vertexIndices: number[], context: string, options: { 
        /** 可选的逐顶点 UV 坐标数组。 */
        uvs?: number[]; 
        /** 可选的逐顶点法线数组。 */
        normals?: number[]; 
        /** 该面使用的可选材质名。 */
        material?: string; 
        /** 该面使用的可选网格分组名。 */
        group?: string } = {}): void {
        if (!(this.brepCapture && builder === this.brepCapture.builder)) {
            if (++this.totalFaces > MAX_TOTAL_FACES) {
                throw new Error(`${context}: 输出面总数超过上限 ${MAX_TOTAL_FACES}。`);
            }
        }
        builder.addFace(vertexIndices, options);
    }

    /**
     * 发射三维折线：每个点作为独立顶点添加，`closed` 时追加回到起点的线段，返回顶点索引序列。
     * @param part 正在收集几何的构建部分
     * @param points 折线三维点列表
     * @param closed 是否闭合折线
     * @param context 实体或几何诊断上下文
     */
    emitPolyline(part: BuildPart, points: Vec3[], closed: boolean, context: string): number[] {
        if (points.length === 0) return [];
        const indices: number[] = [];
        for (const p of points) indices.push(this.addVertex(part.builder, p, context));
        if (closed && points.length > 2) {
            const first = points[0], last = points[points.length - 1];
            if (distance3(first, last) > 1e-12) indices.push(indices[0]);
        }
        if (indices.length >= 2) part.builder.addLine(indices);
        return indices;
    }

    /**
     * 将一组三维三角形追加为独立顶点和面，并应用可选材质。
     * @param part 正在收集几何的构建部分
     * @param triangles 三角形顶点三元组列表
     * @param material 可选的材质名
     * @param context 实体或几何诊断上下文
     */
    private emitTrianglePoints(part: BuildPart, triangles: Vec3[][], material: string | undefined, context: string): void {
        for (const tri of triangles) {
            const a = this.addVertex(part.builder, tri[0], context);
            const b = this.addVertex(part.builder, tri[1], context);
            const c = this.addVertex(part.builder, tri[2], context);
            this.addFace(part.builder, [a, b, c], context, material ? { material } : {});
        }
    }

    /**
     * 发射平面（可带孔洞）多边形网格：三角化、应用变换并写入顶点/面；三角化失败时返回 `null`。
     * @param part 正在收集几何的构建部分
     * @param outer 外轮廓三维点列
     * @param holes 孔洞环三维点列列表
     * @param matrix 可选的附加变换矩阵
     * @param material 可选的材质名
     * @param context 实体或几何诊断上下文
     * @param group 可选的网格分组名
     */
    emitPlanarPolygon(part: BuildPart, outer: Vec3[], holes: Vec3[][], matrix: Float32Array | null, material: string | undefined, context: string, group?: string): number | null {
        const tri = triangulatePlanarPolygons(outer, holes);
        if (!tri) return null;
        const verts = transformPoints(tri.vertices, matrix ?? identityMat());
        const indices: number[] = [];
        for (const v of verts) indices.push(this.addVertex(part.builder, v, context));
        for (const t of tri.triangles) {
            this.addFace(part.builder, [indices[t[0]], indices[t[1]], indices[t[2]]], context, { material, group });
        }
        return tri.triangles.length;
    }

    /**
     * 构造带矩阵变换的网格求值器：求值世界空间点并检查有限性，利用局部解析偏导或有限差分计算单位法向。
     * @param localEval 局部参数曲面点求值函数
     * @param matrix 应用到底层曲面的行向量 4×4 矩阵
     * @param domain 参数域 `[u0,u1,v0,v1]`
     * @param localDerivatives 可选的局部解析一阶偏导函数
     */
    makeGridEvaluator(
        localEval: (u: number, v: number) => Vec3,
        matrix: Float32Array,
        domain: [number, number, number, number],
        localDerivatives?: (u: number, v: number) => { 
            /** 世界空间偏导的 u 方向切向量。 */
            du: Vec3; 
            /** 世界空间偏导的 v 方向切向量。 */
            dv: Vec3 }
    ): GridEvaluator {
        const [u0, u1, v0, v1] = domain;
        const point = 
            /**
             * 求值世界空间中的网格曲面点并校验坐标有限性。
             * @param u u 参数
             * @param v v 参数
             */
            (u: number, v: number): Vec3 => {
            const local = localEval(u, v);
            const p = applyMat4Point(matrix, local);
            if (!Number.isFinite(p[0]) || !Number.isFinite(p[1]) || !Number.isFinite(p[2])) {
                throw new Error(`IGES: 曲面求值在 (u=${u}, v=${v}) 产生非有限坐标。`);
            }
            return p;
        };
        const normal = 
            /**
             * 求值世界空间单位法向：优先使用局部解析偏导，失败时回退有限差分。
             * @param u u 参数
             * @param v v 参数
             */
            (u: number, v: number): Vec3 => {
            if (localDerivatives) {
                try {
                    const d = localDerivatives(u, v);
                    const du = isIdentityMat(matrix) ? d.du : applyLinear(matrix, d.du);
                    const dv = isIdentityMat(matrix) ? d.dv : applyLinear(matrix, d.dv);
                    const n = normalizeVec3(vecCross(du, dv));
                    if (n) return n;
                } catch {
                    // 回退有限差分
                }
            }
            const hu = Math.max(1e-9, (u1 - u0) * 1e-5);
            const hv = Math.max(1e-9, (v1 - v0) * 1e-5);
            const uLo = Math.max(u0, u - hu), uHi = Math.min(u1, u + hu);
            const vLo = Math.max(v0, v - hv), vHi = Math.min(v1, v + hv);
            const pu0 = point(uLo, v), pu1 = point(uHi, v);
            const pv0 = point(u, vLo), pv1 = point(u, vHi);
            const du: Vec3 = [pu1[0] - pu0[0], pu1[1] - pu0[1], pu1[2] - pu0[2]];
            const dv: Vec3 = [pv1[0] - pv0[0], pv1[1] - pv0[1], pv1[2] - pv0[2]];
            return normalizeVec3(vecCross(du, dv)) ?? [0, 0, 1];
        };
        return { evalPoint: point, evalNormal: normal };
    }

    /**
     * 按规则参数网格发射未裁剪曲面三角网格，写入逐顶点 UV 与世界法向，并应用材质、分组和翻转设置。
     * @param part 正在收集几何的构建部分
     * @param evaluator 曲面网格求值器
     * @param domain 参数域 `[u0,u1,v0,v1]`
     * @param stepsU u 方向网格步数
     * @param stepsV v 方向网格步数
     * @param material 可选的材质名
     * @param context 实体或几何诊断上下文
     * @param flip 是否反转三角形绕序与法向
     */
    emitUntrimmedGrid(
        part: BuildPart,
        evaluator: GridEvaluator,
        domain: [number, number, number, number],
        stepsU: number,
        stepsV: number,
        material: string | undefined,
        context: string,
        flip = false
    ): number {
        const [u0, u1, v0, v1] = domain;
        const cols = stepsU + 1;
        const gridCount = (stepsV + 1) * cols;
        const vertexV = new Int32Array(gridCount);
        const vertexUV = new Int32Array(gridCount);
        const vertexN = new Int32Array(gridCount);
        for (let iv = 0; iv <= stepsV; iv++) {
            const v = v0 + (v1 - v0) * (iv / stepsV);
            for (let iu = 0; iu <= stepsU; iu++) {
                const u = u0 + (u1 - u0) * (iu / stepsU);
                const p = evaluator.evalPoint(u, v);
                const n = evaluator.evalNormal(u, v);
                const idx = iv * cols + iu;
                vertexV[idx] = this.addVertex(part.builder, p, context);
                vertexUV[idx] = part.builder.addUV((u - u0) / (u1 - u0), (v - v0) / (v1 - v0));
                vertexN[idx] = part.builder.addNormal(flip ? -n[0] : n[0], flip ? -n[1] : n[1], flip ? -n[2] : n[2]);
            }
        }
        let triangles = 0;
        // 复用同一组 3 元数组作为 addFace 输入（MeshBuilder.addFace 会同步拷贝，不保留引用）。
        const faceV = [0, 0, 0];
        const faceUV = [0, 0, 0];
        const faceN = [0, 0, 0];
        const faceOptions = { uvs: faceUV, normals: faceN, material };
        const emitTri = 
            /**
             * 按三个顶点网格下标记录一个带 UV 与顶点法向的三角面并追加到构建器。
             * @param i0 第一个顶点下标
             * @param i1 第二个顶点下标
             * @param i2 第三个顶点下标
             */
            (i0: number, i1: number, i2: number): void => {
            faceV[0] = vertexV[i0]; faceV[1] = vertexV[i1]; faceV[2] = vertexV[i2];
            faceUV[0] = vertexUV[i0]; faceUV[1] = vertexUV[i1]; faceUV[2] = vertexUV[i2];
            faceN[0] = vertexN[i0]; faceN[1] = vertexN[i1]; faceN[2] = vertexN[i2];
            this.addFace(part.builder, faceV, context, faceOptions);
            triangles += 1;
        };
        for (let iv = 0; iv < stepsV; iv++) {
            for (let iu = 0; iu < stepsU; iu++) {
                const a = iv * cols + iu;
                const b = a + 1;
                const c = a + cols + 1;
                const d = a + cols;
                if (flip) {
                    emitTri(a, c, b);
                    emitTri(a, d, c);
                } else {
                    emitTri(a, b, c);
                    emitTri(a, c, d);
                }
            }
        }
        return triangles;
    }

    /**
     * 按参数域裁剪结果生成曲面网格：优先对完整参数域/简单环做规则采样，复杂裁剪走自适应细分网格，并保持法向与材质/分组。
     * @param part 正在收集几何的构建部分
     * @param evaluator 曲面网格求值器
     * @param domain 参数域 `[u0,u1,v0,v1]`
     * @param outer 外环参数点列（null 表示整个参数域）
     * @param holes 孔洞环参数点列列表
     * @param baseStepsU u 方向基础网格步数
     * @param baseStepsV v 方向基础网格步数
     * @param material 可选的材质名
     * @param context 实体或几何诊断上下文
     * @param flip 是否反转三角形绕序与法向
     */
    emitTrimmedGrid(
        part: BuildPart,
        evaluator: GridEvaluator,
        domain: [number, number, number, number],
        outer: Vec2[] | null,
        holes: Vec2[][],
        baseStepsU: number,
        baseStepsV: number,
        material: string | undefined,
        context: string,
        flip = false
    ): TrimResultStats {
        const [u0, u1, v0, v1] = domain;
        let outerLoop: Vec2[] | null = outer && outer.length >= 3 ? outer : null;
        let holeLoops: Vec2[][] = holes.filter(h => h.length >= 3);
        if (!outerLoop) {
            if (holeLoops.length === 0) {
                const tris = this.emitUntrimmedGrid(part, evaluator, domain, baseStepsU, baseStepsV, material, context, flip);
                return { triangles: tris, trimmed: false };
            }
            // 144 N1=0：外边界即完整参数域矩形；N2 个内环全部作为孔洞
            outerLoop = [[u0, v0], [u1, v0], [u1, v1], [u0, v1]];
        } else if (isDomainEquivalentLoop(outerLoop, u0, v0, u1, v1)) {
            // 显式外环与完整参数域矩形等价（起点/方向/共线冗余点无关）：外环全含，不再参与边界检测。
            if (holeLoops.length === 0) {
                // 无孔洞时即为完整参数域：走常规规则网格（与未裁剪输出一致），保留 trimmed=true 表达源实体带裁剪边界；
                // 规则网格不是近似离散，不记录裁剪 limitation。
                const tris = this.emitUntrimmedGrid(part, evaluator, domain, baseStepsU, baseStepsV, material, context, flip);
                return { triangles: tris, trimmed: true };
            }
            outerLoop = null;
        }
        // 边界复杂度上限：每条环最多 512 个判定顶点、最多 64 个孔洞（超出时均匀抽稀/忽略并记录 limitation）
        const decimateLoop = 
            /**
             * 将二维裁剪环按最大顶点数均匀抽稀；未超限时原样返回。
             * @param loop 待抽稀的二维环点列
             * @param maxPoints 允许保留的最大顶点数
             */
            (loop: Vec2[], maxPoints: number): Vec2[] => {
            if (loop.length <= maxPoints) return loop;
            const out: Vec2[] = [];
            const step = loop.length / maxPoints;
            for (let i = 0; i < maxPoints; i++) out.push(loop[Math.floor(i * step)]);
            return out;
        };
        if (outerLoop && outerLoop.length > 512) {
            outerLoop = decimateLoop(outerLoop, 512);
            this.limitOnce(`trim-decimate-${context}`, `${context}: 裁剪边界环顶点数过多，已均匀抽稀到 512 点用于点在多边形内判定。`);
        }
        if (holeLoops.length > 64) {
            holeLoops = holeLoops.slice(0, 64);
            this.limitOnce(`trim-holes-${context}`, `${context}: 孔洞环数量超过 64，已仅保留前 64 个。`);
        }
        holeLoops = holeLoops.map(h => {
            if (h.length <= 512) return h;
            this.limitOnce(`trim-decimate-hole-${context}`, `${context}: 孔洞环顶点数过多，已均匀抽稀到 512 点。`);
            return decimateLoop(h, 512);
        });
        interface TrimEdge {
            /** 裁剪边起点的参数 X（u）坐标。 */
            ax: number; 
                /** 裁剪边起点的参数 Y（v）坐标。 */
                ay: number; 
                /** 裁剪边终点的参数 X（u）坐标。 */
                bx: number; 
                /** 裁剪边终点的参数 Y（v）坐标。 */
                by: number;
            /** 裁剪边包围盒的最小 u 值。 */
            minU: number; 
                /** 裁剪边包围盒的最大 u 值。 */
                maxU: number; 
                /** 裁剪边包围盒的最小 v 值。 */
                minV: number; 
                /** 裁剪边包围盒的最大 v 值。 */
                maxV: number;
        }
        interface TrimLoopInfo {
            /** 裁剪环包围盒的最小 u 值。 */
            minU: number; 
                /** 裁剪环包围盒的最大 u 值。 */
                maxU: number; 
                /** 裁剪环包围盒的最小 v 值。 */
                minV: number; 
                /** 裁剪环包围盒的最大 v 值。 */
                maxV: number;
            /** 该裁剪环的二维参数点列。 */
            loop: Vec2[];
            /** 该裁剪环按顺序组成的边表。 */
            edges: TrimEdge[];
        }
        const allLoops: TrimLoopInfo[] = [];
        const makeLoopInfo = 
            /**
             * 为二维裁剪环构建包围盒与边表，用于后续快速点在环内和边界相交测试。
             * @param loop 待建立索引的二维环点列
             */
            (loop: Vec2[]): TrimLoopInfo => {
            let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
            const edges: TrimEdge[] = [];
            for (let i = 0; i < loop.length; i++) {
                const a = loop[i], b = loop[(i + 1) % loop.length];
                const eMinU = Math.min(a[0], b[0]), eMaxU = Math.max(a[0], b[0]);
                const eMinV = Math.min(a[1], b[1]), eMaxV = Math.max(a[1], b[1]);
                edges.push({ ax: a[0], ay: a[1], bx: b[0], by: b[1], minU: eMinU, maxU: eMaxU, minV: eMinV, maxV: eMaxV });
                if (a[0] < minU) minU = a[0];
                if (a[0] > maxU) maxU = a[0];
                if (a[1] < minV) minV = a[1];
                if (a[1] > maxV) maxV = a[1];
            }
            return { minU, maxU, minV, maxV, loop, edges };
        };
        const outerInfo = outerLoop ? makeLoopInfo(outerLoop) : null;
        if (outerInfo) allLoops.push(outerInfo);
        const holeInfos: TrimLoopInfo[] = [];
        for (const loop of holeLoops) {
            if (loop.length < 3) continue;
            const info = makeLoopInfo(loop);
            holeInfos.push(info);
            allLoops.push(info);
        }
        const inside = 
            /**
             * 判断参数点是否位于裁剪区域内部：在外环内且不在任意孔洞内。
             * @param u 参数 u 坐标
             * @param v 参数 v 坐标
             */
            (u: number, v: number): boolean => {
            // outerInfo 为 null 时外环与完整参数域等价：全含，仅需减去孔洞。
            if (outerInfo) {
                if (u < outerInfo.minU || u > outerInfo.maxU || v < outerInfo.minV || v > outerInfo.maxV) return false;
                if (!pointInPolygon2D(u, v, outerInfo.loop)) return false;
            }
            for (let i = 0; i < holeInfos.length; i++) {
                const h = holeInfos[i];
                if (u < h.minU || u > h.maxU || v < h.minV || v > h.maxV) continue;
                if (pointInPolygon2D(u, v, h.loop)) return false;
            }
            return true;
        };
        // 单元内缩极小量再判定“穿越内部”：避免采样舍入噪声让恰好沿单元边/角的边被误判为穿越，导致无谓细分。
        const cellInsetU = (u1 - u0) * 1e-9;
        const cellInsetV = (v1 - v0) * 1e-9;
        /** 是否有任何裁剪环的边穿过该单元矩形的内部（仅沿边/过角接触不算跨越）。 */
        const boundaryCrossesCell = 
            /**
             * 判断裁剪边界是否穿过参数单元的内缩开矩形。
             * @param cu0 参数单元的 u 下界
             * @param cu1 参数单元的 u 上界
             * @param cv0 参数单元的 v 下界
             * @param cv1 参数单元的 v 上界
             */
            (cu0: number, cu1: number, cv0: number, cv1: number): boolean => {
            const rx0 = cu0 + cellInsetU, rx1 = cu1 - cellInsetU;
            const ry0 = cv0 + cellInsetV, ry1 = cv1 - cellInsetV;
            if (!(rx0 < rx1) || !(ry0 < ry1)) return false;
            for (const loop of allLoops) {
                if (loop.maxU <= rx0 || loop.minU >= rx1 || loop.maxV <= ry0 || loop.minV >= ry1) continue;
                const edges = loop.edges;
                for (let i = 0; i < edges.length; i++) {
                    const e = edges[i];
                    if (e.maxU <= rx0 || e.minU >= rx1 || e.maxV <= ry0 || e.minV >= ry1) continue;
                    if (segmentCrossesOpenRect(e.ax, e.ay, e.bx, e.by, rx0, ry0, rx1, ry1)) return true;
                }
            }
            return false;
        };

        const depth = MAX_TRIM_DEPTH;
        const mult = 1 << depth;
        const totalNu = baseStepsU * mult;
        const totalNv = baseStepsV * mult;
        const cache = new Map<number, number>();
        const vertV: number[] = [];
        const vertUV: number[] = [];
        const vertN: number[] = [];
        const getRecord = 
            /**
             * 取得或创建参数网格节点记录，返回世界坐标、UV 与法向记录的下标。
             * @param iu u 方向网格节点索引
             * @param iv v 方向网格节点索引
             */
            (iu: number, iv: number): number => {
            const key = iu * (totalNv + 1) + iv;
            const cached = cache.get(key);
            if (cached !== undefined) return cached;
            const u = u0 + (u1 - u0) * (iu / totalNu);
            const v = v0 + (v1 - v0) * (iv / totalNv);
            const p = evaluator.evalPoint(u, v);
            const n = evaluator.evalNormal(u, v);
            const vi = this.addVertex(part.builder, p, context);
            const uvIndex = part.builder.addUV(iu / totalNu, iv / totalNv);
            const ni = part.builder.addNormal(flip ? -n[0] : n[0], flip ? -n[1] : n[1], flip ? -n[2] : n[2]);
            const rec = vertV.length;
            vertV.push(vi);
            vertUV.push(uvIndex);
            vertN.push(ni);
            cache.set(key, rec);
            return rec;
        };

        let triangles = 0;
        let cellsVisited = 0;
        const faceV = [0, 0, 0];
        const faceUV = [0, 0, 0];
        const faceN = [0, 0, 0];
        const faceOptions = { uvs: faceUV, normals: faceN, material };
        const emitTri = 
            /**
             * 按三个参数网格记录索引记录一个带 UV 与法向的三角面并追加到构建器。
             * @param r0 第一个顶点记录下标
             * @param r1 第二个顶点记录下标
             * @param r2 第三个顶点记录下标
             */
            (r0: number, r1: number, r2: number): void => {
            faceV[0] = vertV[r0]; faceV[1] = vertV[r1]; faceV[2] = vertV[r2];
            faceUV[0] = vertUV[r0]; faceUV[1] = vertUV[r1]; faceUV[2] = vertUV[r2];
            faceN[0] = vertN[r0]; faceN[1] = vertN[r1]; faceN[2] = vertN[r2];
            this.addFace(part.builder, faceV, context, faceOptions);
        };
        const emitCell = 
            /**
             * 将参数网格单元拆分为两个三角面并调用单元发射回调。
             * @param iu0 单元起始 u 节点索引
             * @param iv0 单元起始 v 节点索引
             * @param sizeU 单元跨越的 u 节点数
             * @param sizeV 单元跨越的 v 节点数
             */
            (iu0: number, iv0: number, sizeU: number, sizeV: number): void => {
            const a = getRecord(iu0, iv0);
            const b = getRecord(iu0 + sizeU, iv0);
            const c = getRecord(iu0 + sizeU, iv0 + sizeV);
            const d = getRecord(iu0, iv0 + sizeV);
            if (flip) {
                emitTri(a, c, b);
                emitTri(a, d, c);
            } else {
                emitTri(a, b, c);
                emitTri(a, c, d);
            }
            triangles += 2;
        };

        const processCell = 
            /**
             * 递归处理参数网格单元：对全内/全外单元快速判定，对边界单元自适应细分并产生三角形，同时保护最大单元数。
             * @param iu0 单元起始 u 节点索引
             * @param iv0 单元起始 v 节点索引
             * @param sizeU 单元跨越的 u 节点数
             * @param sizeV 单元跨越的 v 节点数
             * @param level 当前递归细分层级
             */
            (iu0: number, iv0: number, sizeU: number, sizeV: number, level: number): void => {
            if (++cellsVisited > MAX_TRIM_CELLS) {
                throw new Error(`${context}: 裁剪网格细分单元数超过上限 ${MAX_TRIM_CELLS}（裁剪边界可能过于复杂）。`);
            }
            const cu0 = u0 + (u1 - u0) * (iu0 / totalNu);
            const cu1 = u0 + (u1 - u0) * ((iu0 + sizeU) / totalNu);
            const cv0 = v0 + (v1 - v0) * (iv0 / totalNv);
            const cv1 = v0 + (v1 - v0) * ((iv0 + sizeV) / totalNv);
            const uc = (cu0 + cu1) * 0.5, vc = (cv0 + cv1) * 0.5;
            const crossed = boundaryCrossesCell(cu0, cu1, cv0, cv1);
            if (!crossed) {
                // 单元内无裁剪边界：内外恒定，中心点即可判定，整块发射或跳过
                if (inside(uc, vc)) emitCell(iu0, iv0, sizeU, sizeV);
                return;
            }
            if (level >= depth) {
                if (inside(uc, vc)) emitCell(iu0, iv0, sizeU, sizeV);
                return;
            }
            const halfU = sizeU >> 1;
            const halfV = sizeV >> 1;
            if (halfU < 1 || halfV < 1) {
                if (inside(uc, vc)) emitCell(iu0, iv0, sizeU, sizeV);
                return;
            }
            processCell(iu0, iv0, halfU, halfV, level + 1);
            processCell(iu0 + halfU, iv0, halfU, halfV, level + 1);
            processCell(iu0, iv0 + halfV, halfU, halfV, level + 1);
            processCell(iu0 + halfU, iv0 + halfV, halfU, halfV, level + 1);
        };

        // 以基础网格 baseStepsU × baseStepsV 的每个单元为根，再各自递归细分至 maxDepth：
        // 叶单元大小为 domain / (baseSteps × 2^maxDepth)，保证薄孔洞可获得足够参数分辨率。
        for (let bv = 0; bv < baseStepsV; bv++) {
            for (let bu = 0; bu < baseStepsU; bu++) {
                processCell(bu * mult, bv * mult, mult, mult, 0);
            }
        }
        if (triangles === 0) {
            this.limit(`${context}: 参数域裁剪结果为空（裁剪边界可能完全位于曲面定义域之外或退化）。`);
        }
        this.limit(`${context}: 参数域裁剪按自适应网格离散（基础 ${baseStepsU}×${baseStepsV}，最大细分深度 ${depth}），裁剪边界为近似折线。`);
        return { triangles, trimmed: true };
    }

    /**
     * 对参数域多边形做 earcut 三角化后映射到曲面：按弦高和法向误差做共形自适应细分，输出带 UV/法向的网格。
     * @param part 正在收集几何的构建部分
     * @param evaluator 曲面网格求值器
     * @param domain 参数域 `[u0,u1,v0,v1]`
     * @param outer 外环参数点列
     * @param holes 孔洞环参数点列列表
     * @param material 可选的材质名
     * @param context 实体或几何诊断上下文
     * @param flip 是否反转三角形绕序与法向
     */
    emitUVTriangulatedPatch(
        part: BuildPart,
        evaluator: GridEvaluator,
        domain: [number, number, number, number],
        outer: Vec2[],
        holes: Vec2[][],
        material: string | undefined,
        context: string,
        flip = false
    ): TrimResultStats {
        const [u0, u1, v0, v1] = domain;
        const tri = triangulateUVLoops(outer, holes);
        if (!tri) {
            this.limit(`${context}: 参数域裁剪环无法完成 earcut 三角化（可能自相交/退化/超限）。`);
            return { triangles: 0, trimmed: true };
        }
        const recU: number[] = [], recV: number[] = [], recP: Vec3[] = [], recN: Vec3[] = [];
        const recVIdx: number[] = [], recUVIdx: number[] = [], recNIdx: number[] = [];
        const addRecord = 
            /**
             * 为 UV 映射新增唯一顶点记录（含参数坐标、世界点、世界法向与构建器顶点索引），并返回其记录下标。
             * @param u 顶点 u 参数
             * @param v 顶点 v 参数
             */
            (u: number, v: number): number => {
            const p = evaluator.evalPoint(u, v);
            const n = evaluator.evalNormal(u, v);
            const idx = recP.length;
            recU.push(u); recV.push(v); recP.push(p); recN.push(n);
            recVIdx.push(this.addVertex(part.builder, p, context));
            const nu = clamp((u - u0) / (u1 - u0), 0, 1);
            const nv = clamp((v - v0) / (v1 - v0), 0, 1);
            recUVIdx.push(part.builder.addUV(nu, nv));
            recNIdx.push(part.builder.addNormal(flip ? -n[0] : n[0], flip ? -n[1] : n[1], flip ? -n[2] : n[2]));
            return idx;
        };
        for (const p of tri.points) addRecord(p[0], p[1]);
        let tris: [number, number, number][] = tri.triangles.map(t => [t[0], t[1], t[2]] as [number, number, number]);

        // 曲面尺度（用于弦高容差）
        let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
        for (const p of recP) {
            if (p[0] < minX) minX = p[0]; if (p[0] > maxX) maxX = p[0];
            if (p[1] < minY) minY = p[1]; if (p[1] > maxY) maxY = p[1];
            if (p[2] < minZ) minZ = p[2]; if (p[2] > maxZ) maxZ = p[2];
        }
        const diag = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ);
        const scale = Math.max(diag, Math.abs(u1 - u0), Math.abs(v1 - v0), 1e-6);
        const tolChord = scale * 3e-4;
        const normalCos = Math.cos(0.22);
        const maxTriangles = 120_000;
        const edgeKey = 
            /**
             * 生成无向边（两个顶点记录下标）的规范化字符串键。
             * @param a 边的一个顶点记录下标
             * @param b 边的另一个顶点记录下标
             */
            (a: number, b: number): string => (a < b ? `${a}_${b}` : `${b}_${a}`);

        // 预分裂：earcut 对带共线边界点的裁剪环可能产生细长三角形，其长边弦跨过曲率区会造成面积高估；
        // 沿 3D 最长边二分（参数域取中点并精确求值）直到长宽比与边长满足要求（最多 4 层）。
        if (tris.length > 0 && tris.length <= 20_000) {
            const splitSkinny = 
                /**
                 * 按三维最长边递归预分裂细长三角形；达到最大深度后直接保留，避免过渡拉伸的细长耳三角形。
                 * @param t 待检查三角形的三个顶点记录下标
                 * @param depth 当前预分裂深度
                 * @param out 接收最终三角形的输出列表
                 */
                (t: [number, number, number], depth: number, out: [number, number, number][]): void => {
                const [a, b, c] = t;
                if (depth >= 4) { out.push(t); return; }
                const pa = recP[a], pb = recP[b], pc = recP[c];
                const edges: [number, number][] = [[a, b], [b, c], [c, a]];
                let longest = 0, longestLen = 0;
                for (let ei = 0; ei < 3; ei++) {
                    const p0 = ei === 0 ? pa : ei === 1 ? pb : pc;
                    const p1 = ei === 0 ? pb : ei === 1 ? pc : pa;
                    const len = Math.hypot(p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]);
                    if (len > longestLen) { longestLen = len; longest = ei; }
                }
                const ux = pb[0] - pa[0], uy = pb[1] - pa[1], uz = pb[2] - pa[2];
                const vx = pc[0] - pa[0], vy = pc[1] - pa[1], vz = pc[2] - pa[2];
                const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
                const area3 = 0.5 * Math.hypot(cx, cy, cz);
                const altitude = longestLen > 1e-18 ? (2 * area3) / longestLen : 0;
                if (longestLen > scale * 0.01 && altitude < longestLen * 0.12) {
                    const [e0, e1] = edges[longest];
                    const third = t[0] === e0 || t[0] === e1 ? (t[1] === e0 || t[1] === e1 ? t[2] : t[1]) : t[0];
                    const m = addRecord((recU[e0] + recU[e1]) * 0.5, (recV[e0] + recV[e1]) * 0.5);
                    splitSkinny([e0, m, third], depth + 1, out);
                    splitSkinny([m, e1, third], depth + 1, out);
                } else out.push(t);
            };
            const pre: [number, number, number][] = [];
            for (const t of tris) splitSkinny(t, 0, pre);
            tris = pre;
        }

        for (let level = 0; level < 6 && tris.length > 0 && tris.length < maxTriangles; level++) {
            const edgeUse = new Map<string, number[]>();
            for (let ti = 0; ti < tris.length; ti++) {
                const t = tris[ti];
                for (let e = 0; e < 3; e++) {
                    const key = edgeKey(t[e], t[(e + 1) % 3]);
                    let list = edgeUse.get(key);
                    if (!list) { list = []; edgeUse.set(key, list); }
                    list.push(ti);
                }
            }
            const marked = new Uint8Array(tris.length);
            const edgeErr = new Map<string, boolean>();
            const edgeBad = 
                /**
                 * 根据两端法向夹角判断并缓存一条边是否属于需要共形细分的误差边。
                 * @param a 边的一个顶点记录下标
                 * @param b 边的另一个顶点记录下标
                 */
                (a: number, b: number): boolean => {
                const key = edgeKey(a, b);
                const cached = edgeErr.get(key);
                if (cached !== undefined) return cached;
                let bad = false;
                const nA = recN[a], nB = recN[b];
                if (nA[0] * nB[0] + nA[1] * nB[1] + nA[2] * nB[2] < normalCos) bad = true;
                if (!bad) {
                    const mu = (recU[a] + recU[b]) * 0.5;
                    const mv = (recV[a] + recV[b]) * 0.5;
                    const q = evaluator.evalPoint(mu, mv);
                    const pA = recP[a], pB = recP[b];
                    const mx = (pA[0] + pB[0]) * 0.5, my = (pA[1] + pB[1]) * 0.5, mz = (pA[2] + pB[2]) * 0.5;
                    const dev = Math.hypot(q[0] - mx, q[1] - my, q[2] - mz);
                    if (dev > tolChord) bad = true;
                }
                edgeErr.set(key, bad);
                return bad;
            };
            let anyMarked = false;
            for (let ti = 0; ti < tris.length; ti++) {
                const t = tris[ti];
                if (edgeBad(t[0], t[1]) || edgeBad(t[1], t[2]) || edgeBad(t[2], t[0])) {
                    marked[ti] = 1;
                    anyMarked = true;
                }
            }
            if (!anyMarked) break;
            // 共形传播：被标记三角形的三条边都要分裂，邻接三角形也必须标记
            let changed = true;
            while (changed) {
                changed = false;
                for (let ti = 0; ti < tris.length; ti++) {
                    if (!marked[ti]) continue;
                    const t = tris[ti];
                    for (let e = 0; e < 3; e++) {
                        const list = edgeUse.get(edgeKey(t[e], t[(e + 1) % 3]))!;
                        for (const ni of list) {
                            if (!marked[ni]) { marked[ni] = 1; changed = true; }
                        }
                    }
                }
            }
            let markedCount = 0;
            for (let ti = 0; ti < tris.length; ti++) if (marked[ti]) markedCount++;
            if (tris.length - markedCount + markedCount * 4 > maxTriangles) break;
            const midCache = new Map<string, number>();
            const midpoint = 
                /**
                 * 取得或创建一条边的中点记录，保证共形细分时相邻三角形共享同一中点顶点。
                 * @param a 边的一个顶点记录下标
                 * @param b 边的另一个顶点记录下标
                 */
                (a: number, b: number): number => {
                const key = edgeKey(a, b);
                const existing = midCache.get(key);
                if (existing !== undefined) return existing;
                const idx = addRecord((recU[a] + recU[b]) * 0.5, (recV[a] + recV[b]) * 0.5);
                midCache.set(key, idx);
                return idx;
            };
            const next: [number, number, number][] = [];
            for (let ti = 0; ti < tris.length; ti++) {
                const t = tris[ti];
                if (!marked[ti]) { next.push(t); continue; }
                const a = t[0], b = t[1], c = t[2];
                const ab = midpoint(a, b), bc = midpoint(b, c), ca = midpoint(c, a);
                next.push([a, ab, ca], [ab, b, bc], [ca, bc, c], [ab, bc, ca]);
            }
            tris = next;
        }

        const faceV = [0, 0, 0];
        const faceUV = [0, 0, 0];
        const faceN = [0, 0, 0];
        const faceOptions = { uvs: faceUV, normals: faceN, material };
        for (const t of tris) {
            if (flip) {
                faceV[0] = recVIdx[t[0]]; faceV[1] = recVIdx[t[2]]; faceV[2] = recVIdx[t[1]];
                faceUV[0] = recUVIdx[t[0]]; faceUV[1] = recUVIdx[t[2]]; faceUV[2] = recUVIdx[t[1]];
                faceN[0] = recNIdx[t[0]]; faceN[1] = recNIdx[t[2]]; faceN[2] = recNIdx[t[1]];
            } else {
                faceV[0] = recVIdx[t[0]]; faceV[1] = recVIdx[t[1]]; faceV[2] = recVIdx[t[2]];
                faceUV[0] = recUVIdx[t[0]]; faceUV[1] = recUVIdx[t[1]]; faceUV[2] = recUVIdx[t[2]];
                faceN[0] = recNIdx[t[0]]; faceN[1] = recNIdx[t[1]]; faceN[2] = recNIdx[t[2]];
            }
            this.addFace(part.builder, faceV, context, faceOptions);
        }
        if (tris.length === 0) this.limit(`${context}: 参数域裁剪结果为空（裁剪边界可能完全位于曲面定义域之外或退化）。`);
        this.limit(`${context}: 裁剪曲面按参数域环多边形 earcut 三角化并在曲面上自适应细化（边界为采样折线近似）。`);
        return { triangles: tris.length, trimmed: true };
    }

    /**
     * 记录曲面采样摘要并递增曲面采样计数，仅保留前 64 条样本。
     * @param summary 曲面采样摘要对象（含 DE、类型、次数、控制点数、网格与裁剪标志）
     */
    recordSurfaceSample(summary: { 
        /** 该采样摘要对应的实体 DE 序号。 */
        de: number; 
        /** 该采样摘要对应的 IGES 实体类型号。 */
        type: number; 
        /** u、v 方向的样条或曲面次数。 */
        degree: [number, number]; 
        /** u、v 方向的控制点数量。 */
        controlPoints: [number, number]; 
        /** 实际使用的 u、v 网格步数。 */
        grid: [number, number]; 
        /** 曲面是否经过裁剪。 */
        trimmed: boolean }): void {
        this.surfaceSampleCount++;
        if (this.surfaceSamples.length < META_SAMPLE_LIMIT) this.surfaceSamples.push(summary);
    }

    /**
     * 记录曲线采样摘要并递增曲线采样计数，仅保留前 64 条样本。
     * @param summary 曲线采样摘要对象（含 DE、类型、次数、控制点数、采样数与闭合标志）
     */
    recordCurveSample(summary: { 
        /** 该曲线采样摘要对应的实体 DE 序号。 */
        de: number; 
        /** 该曲线采样摘要对应的 IGES 实体类型号。 */
        type: number; 
        /** 曲线次数（或解析曲线阶数）。 */
        degree: number; 
        /** 曲线的控制点或等效控制参数数量。 */
        controlPoints: number; 
        /** 本次采样得到的点数。 */
        samples: number; 
        /** 采样曲线是否闭合。 */
        closed: boolean }): void {
        this.curveSampleCount++;
        if (this.curveSamples.length < META_SAMPLE_LIMIT) this.curveSamples.push(summary);
    }

    // -----------------------------------------------------------------------
    // 名称 / 属性（406 Form 15）
    // -----------------------------------------------------------------------

    /**
     * 在实体的属性指针中查找 406 名称实体（优先 Form 15，回退 Form 7）并返回去空白后的非空名称。
     * @param entity 待查找名称属性的 IGES 实体
     */
    getPropertyName(entity: IGESEntity): string | undefined {
        let fallback: string | undefined;
        for (const propPtr of entity.propertyPointers) {
            const prop = this.tryEntity(propPtr);
            if (!prop || prop.type !== 406 || (prop.form !== 15 && prop.form !== 7)) continue;
            const p = prop.params;
            if (p.length < 2) continue;
            const c = entityContext(prop);
            try {
                const nv = 2;
                parseTrailingGroups(prop, Math.min(nv, p.length), this.log);
                const name = readString(p, 1, c, "属性名").trim();
                if (name) {
                    if (prop.form === 15) return name;
                    if (!fallback) fallback = name;
                }
            } catch {
                // 属性名损坏不影响几何
            }
        }
        return fallback;
    }

    /**
     * 按 406 属性名、DE 标签（带下标）与回退值的顺序为网格选择名称。
     * @param entity 待命名的 IGES 实体
     * @param fallback 没有属性名和 DE 标签时使用的回退名称
     */
    getMeshName(entity: IGESEntity, fallback?: string): string {
        const propName = this.getPropertyName(entity);
        if (propName) return propName;
        if (entity.de.label && entity.de.label.trim()) {
            const label = entity.de.label.trim();
            return entity.de.subscript ? `${label}(${entity.de.subscript})` : label;
        }
        return fallback ?? `IGES ${entity.type} #${entity.de.seq}`;
    }

    // -----------------------------------------------------------------------
    // 基础几何实体发射
    // -----------------------------------------------------------------------

    /**
     * 发射 110 直线实体：处理 Form 0/1/2，Form 1/2 按显式或自动显示长度延伸，跳过零长度直线并写入线段/曲线记录。
     * @param part 正在收集几何的构建部分
     * @param entity 110 直线实体
     * @param total 当前实体的完整行向量变换矩阵
     */
    emitLine110(part: BuildPart, entity: IGESEntity, total: Float32Array): void {
        const c = entityContext(entity);
        if (entity.form !== 0 && entity.form !== 1 && entity.form !== 2) {
            this.limitOnce(`110-form-${entity.form}`, `${c}: 不支持的 110 form ${entity.form}，已跳过。`);
            return;
        }
        const p = entity.params;
        const a: Vec3 = [readReal(p, 0, c, "X1"), readReal(p, 1, c, "Y1"), readReal(p, 2, c, "Z1")];
        let b: Vec3 = [readReal(p, 3, c, "X2"), readReal(p, 4, c, "Y2"), readReal(p, 5, c, "Z2")];
        let aOut = a;
        parseTrailingGroups(entity, 6, this.log);
        if (entity.form !== 0) {
            // Form 1 半无限 / Form 2 无限：沿方向按模型显示尺度延伸（不再截断到 P1-P2）
            const dirVec = vecSub(b, a);
            const dirLen = Math.hypot(dirVec[0], dirVec[1], dirVec[2]);
            if (dirLen > 1e-15) {
                const maxAbs = Math.max(
                    Math.abs(a[0]), Math.abs(a[1]), Math.abs(a[2]),
                    Math.abs(b[0]), Math.abs(b[1]), Math.abs(b[2]), 1
                );
                const explicit = this.explicitDisplayExtent();
                const extent = explicit ?? Math.max(1, Math.abs(this.file.global.approximateMaximumCoordinate) || 0, maxAbs * 2);
                this.displayConventions.unboundedCurves++;
                if (explicit !== null) this.displayConventions.explicit++;
                else this.displayConventions.automatic++;
                this.displayConventions.extent = Math.max(this.displayConventions.extent, extent);
                const unit: Vec3 = [dirVec[0] / dirLen, dirVec[1] / dirLen, dirVec[2] / dirLen];
                const end: Vec3 = [a[0] + unit[0] * extent, a[1] + unit[1] * extent, a[2] + unit[2] * extent];
                if (entity.form === 1) {
                    b = end;
                } else {
                    aOut = [a[0] - unit[0] * extent, a[1] - unit[1] * extent, a[2] - unit[2] * extent];
                    b = [a[0] + unit[0] * extent, a[1] + unit[1] * extent, a[2] + unit[2] * extent];
                }
            }
        }
        const pts = transformPoints([aOut, b], total);
        if (distance3(pts[0], pts[1]) <= 1e-14 * Math.max(1, Math.abs(pts[0][0]), Math.abs(pts[0][1]), Math.abs(pts[0][2]))) {
            this.limit(`${c}: 110 直线两端点重合，已跳过零长度线段。`);
            return;
        }
        const i0 = this.addVertex(part.builder, pts[0], c);
        const i1 = this.addVertex(part.builder, pts[1], c);
        part.builder.addLine([i0, i1]);
        part.curves.push({ type: "Line", technique: "IGES110", degree: 1, vertexIndices: [i0, i1], startParam: 0, endParam: 1 });
    }

    /**
     * 发射 116 独立点实体，应用总变换写入点几何并记录点数。
     * @param part 正在收集几何的构建部分
     * @param entity 116 点实体
     * @param total 当前实体的完整行向量变换矩阵
     */
    emitPoint116(part: BuildPart, entity: IGESEntity, total: Float32Array): void {
        const c = entityContext(entity);
        const p = entity.params;
        const pt: Vec3 = [readReal(p, 0, c, "X"), readReal(p, 1, c, "Y"), readReal(p, 2, c, "Z")];
        if (p.length >= 4) parseTrailingGroups(entity, 4, this.log);
        else if (p.length > 3) parseTrailingGroups(entity, 3, this.log);
        const out = applyMat4Point(total, pt);
        const vi = this.addVertex(part.builder, out, c);
        part.builder.addPoint([vi]);
    }

    /**
     * 发射 100 圆弧实体：校验 Form 0，按 XY 平面离散圆弧并写入折线与 CircularArc 曲线记录。
     * @param part 正在收集几何的构建部分
     * @param entity 100 圆弧实体
     * @param total 当前实体的完整行向量变换矩阵
     */
    emitArc100(part: BuildPart, entity: IGESEntity, total: Float32Array): void {
        const c = entityContext(entity);
        if (entity.form !== 0) {
            this.limitOnce(`100-form-${entity.form}`, `${c}: 不支持的 100 form ${entity.form}，已跳过。`);
            return;
        }
        const p = entity.params;
        const zt = readReal(p, 0, c, "ZT");
        const cx = readReal(p, 1, c, "X1"), cy = readReal(p, 2, c, "Y1");
        const sx = readReal(p, 3, c, "X2"), sy = readReal(p, 4, c, "Y2");
        const ex = readReal(p, 5, c, "X3"), ey = readReal(p, 6, c, "Y3");
        parseTrailingGroups(entity, 7, this.log);
        const arc = sampleArc2D(cx, cy, sx, sy, ex, ey);
        if (!(arc.radius > 1e-14) || arc.points.length === 0) {
            throw new Error(`${c}: 100 圆弧半径非法或退化（半径 ${arc.radius}）。`);
        }
        const rEnd = Math.hypot(ex - cx, ey - cy);
        if (Math.abs(rEnd - arc.radius) > Math.max(1e-6, arc.radius * 1e-2)) {
            this.warnOnce(`100-radius-${entity.de.seq}`, `${c}: 起点半径 ${arc.radius} 与终点半径 ${rEnd} 不一致，按起点半径离散圆弧。`);
        }
        const pts = arc.points.map(([x, y]) => applyMat4Point(total, [x, y, zt] as Vec3));
        const indices: number[] = [];
        for (const pt of pts) indices.push(this.addVertex(part.builder, pt, c));
        if (indices.length >= 2) part.builder.addLine(indices);
        part.curves.push({ type: "CircularArc", technique: "IGES100", degree: 1, vertexIndices: indices, startParam: 0, endParam: arc.sweep });
    }

    /**
     * 发射 106 重复点/折线/闭合轮廓实体：按 form 与 IP 解析点列，输出点集、折线或简单闭合轮廓的三角网。
     * @param part 正在收集几何的构建部分
     * @param entity 106 点/折线/轮廓实体
     * @param total 当前实体的完整行向量变换矩阵
     */
    emitCopious106(part: BuildPart, entity: IGESEntity, total: Float32Array): void {
        const c = entityContext(entity);
        const form = entity.form;
        if (!(form === 1 || form === 2 || form === 3 || form === 11 || form === 12 || form === 13 || form === 63)) {
            return; // 预扫描已计入 skippedFormCounts
        }
        const data = this.parse106Data(entity);
        parseTrailingGroups(entity, data.nv, this.log);
        const pts = transformPoints(data.points, total);
        const material = this.resolveColor(entity.de);
        const n = data.n;

        if (form === 1 || form === 2 || form === 3) {
            for (let i = 0; i < n; i++) {
                const vi = this.addVertex(part.builder, pts[i], c);
                part.builder.addPoint([vi]);
            }
            return;
        }
        if (form === 11 || form === 12 || form === 13) {
            if (n < 2) {
                const vi = this.addVertex(part.builder, pts[0], c);
                part.builder.addPoint([vi]);
                this.limitOnce(`106-path-single-${form}`, `${c}: 折线 form ${form} 的 N=${n} < 2，仅输出单点。`);
                return;
            }
            const indices: number[] = [];
            for (const pt of pts) indices.push(this.addVertex(part.builder, pt, c));
            part.builder.addLine(indices);
            const closed = distance3(pts[0], pts[n - 1]) <= 1e-9 * Math.max(1, Math.abs(pts[0][0]), Math.abs(pts[0][1]), Math.abs(pts[0][2]));
            part.curves.push({ type: "LinearPath", technique: `IGES106/${form}`, degree: 1, vertexIndices: indices, startParam: 0, endParam: n - 1 });
            if (closed) {
                this.limitOnce(`106-closed-path-${form}`, `${c}: 106 form ${form} 首尾点重合（闭合路径）；按规范仅输出折线 lines，不自动生成面（面请使用 form 63 或 144）。`);
            }
            return;
        }
        // form 63: Simple Closed Planar Curve / Simple Closed Area
        let unique = pts.slice();
        if (unique.length > 1 && distance3(unique[0], unique[unique.length - 1]) <= 1e-8 * Math.max(1, Math.abs(unique[0][0]), Math.abs(unique[0][1]))) {
            unique = unique.slice(0, -1);
        } else {
            this.warnOnce(`106-63-open-${entity.de.seq}`, `${c}: 106 form 63 首尾点不重合，已按闭合轮廓处理（自动补闭合并生成面）。`);
        }
        // 去掉连续重复点
        const cleaned: Vec3[] = [];
        for (const pt of unique) {
            if (cleaned.length === 0 || distance3(cleaned[cleaned.length - 1], pt) > 1e-12) cleaned.push(pt);
        }
        if (cleaned.length > 1 && distance3(cleaned[0], cleaned[cleaned.length - 1]) <= 1e-12) cleaned.pop();
        if (cleaned.length < 3) {
            this.limitOnce(`106-63-degenerate-${entity.de.seq}`, `${c}: 106 form 63 有效顶点不足 3 个，仅输出边界线。`);
            if (cleaned.length >= 2) {
                const idx: number[] = [];
                for (const pt of cleaned) idx.push(this.addVertex(part.builder, pt, c));
                idx.push(idx[0]);
                part.builder.addLine(idx);
            } else if (cleaned.length === 1) {
                const vi = this.addVertex(part.builder, cleaned[0], c);
                part.builder.addPoint([vi]);
            }
            return;
        }
        if (cleaned.length > 512) {
            // 防止超大轮廓耳切退化；保留完整边界折线并跳过面三角化
            const lineIdxLarge: number[] = [];
            for (const pt of cleaned) lineIdxLarge.push(this.addVertex(part.builder, pt, c));
            part.builder.addLine([...lineIdxLarge, lineIdxLarge[0]]);
            this.limit(`${c}: 106 form 63 轮廓顶点数 ${cleaned.length} 超过 512，仅输出边界线（未三角化）。`);
            return;
        }
        // 边界线（独立顶点）
        const lineIdx: number[] = [];
        for (const pt of cleaned) lineIdx.push(this.addVertex(part.builder, pt, c));
        part.builder.addLine([...lineIdx, lineIdx[0]]);
        part.curves.push({ type: "SimpleClosedCurve", technique: "IGES106/63", degree: 1, vertexIndices: [...lineIdx, lineIdx[0]], startParam: 0, endParam: cleaned.length });
        // 面：耳切三角化（独立顶点）
        const triCount = this.emitPlanarPolygon(part, cleaned, [], null, material, c, entity.de.label || undefined);
        if (triCount === null) {
            this.limitOnce(`106-63-tri-${entity.de.seq}`, `${c}: 106 form 63 轮廓无法三角化（可能自相交或退化），仅输出边界线与 points。`);
        }
    }

    /**
     * 发射 102 复合曲线实体：解析成员曲线，按成员顺序拼接采样折线并写入 CompositeCurve 曲线记录。
     * @param part 正在收集几何的构建部分
     * @param entity 102 复合曲线实体
     * @param total 当前实体的完整行向量变换矩阵
     */
    emitComposite102(part: BuildPart, entity: IGESEntity, total: Float32Array): void {
        const c = entityContext(entity);
        const resolved = this.resolve102Members(entity);
        if (resolved.legacy) this.warnOnce("102-legacy", `${c}: 使用旧式 (K,P) 成员对布局解析 102 复合曲线。`);
        parseTrailingGroups(entity, resolved.nv, this.log);
        const chains: Vec3[][] = [];
        let current: Vec3[] = [];
        const tolBase = Math.max(1e-7, this.file.global.minimumResolution || 0);
        for (const member of resolved.members) {
            const target = this.requireEntity(member, c);
            if (target.type === 116 || target.type === 132) continue; // 点/连接点不参与曲线参数化
            const sample = this.sampleModelCurve(member, null, 0);
            if (!sample) {
                this.limitOnce(`102-member-${target.type}`, `${c}: 成员类型 ${target.type}（DE #${member}）暂不支持曲线采样，已跳过。`);
                continue;
            }
            let pts = transformPoints(sample.points, total);
            if (pts.length === 0) continue;
            if (current.length === 0) {
                current = pts.slice();
            } else {
                const last = current[current.length - 1];
                if (distance3(last, pts[0]) <= tolBase) {
                    current.push(...pts.slice(1));
                } else {
                    this.limit(`${c}: 成员 DE #${member} 与前一成员不连续（间隔 ${distance3(last, pts[0])}），已拆分为独立折线。`);
                    chains.push(current);
                    current = pts.slice();
                }
            }
        }
        if (current.length > 0) chains.push(current);
        for (let k = 0; k < chains.length; k++) {
            const pts = chains[k];
            const indices: number[] = [];
            for (const pt of pts) indices.push(this.addVertex(part.builder, pt, c));
            if (indices.length >= 2) {
                part.builder.addLine(indices);
                part.curves.push({ type: "CompositeCurve", technique: "IGES102", degree: 1, vertexIndices: indices, startParam: 0, endParam: indices.length - 1 });
            }
        }
        if (chains.length === 0) {
            this.limit(`${c}: 102 复合曲线未能采样出任何点（成员均不可用）。`);
        }
    }

    /**
     * 发射 126 NURBS 曲线实体，按默认步数采样并记录曲线采样摘要。
     * @param part 正在收集几何的构建部分
     * @param entity 126 NURBS 曲线实体
     * @param total 当前实体的完整行向量变换矩阵
     */
    emitCurve126(part: BuildPart, entity: IGESEntity, total: Float32Array): void {
        const c = entityContext(entity);
        const curve = this.getNurbsCurve(entity.de.seq);
        const steps = defaultCurveSteps(curve);
        const pts = transformPoints(sampleNurbsCurve3D(curve, steps), total);
        const indices: number[] = [];
        for (const pt of pts) indices.push(this.addVertex(part.builder, pt, c));
        if (indices.length >= 2) part.builder.addLine(indices);
        const closed = distance3(pts[0], pts[pts.length - 1]) <= 1e-9 * Math.max(1, Math.abs(pts[0][0]), Math.abs(pts[0][1]), Math.abs(pts[0][2]));
        part.curves.push({
            type: "NurbsCurve",
            technique: "IGES126",
            degree: curve.degree,
            vertexIndices: indices,
            startParam: curve.domain[0],
            endParam: curve.domain[1]
        });
        this.recordCurveSample({ de: entity.de.seq, type: 126, degree: curve.degree, controlPoints: curve.count, samples: indices.length, closed });
    }

    /**
     * 发射 128 NURBS 曲面实体，按两个方向的默认步数生成未裁剪规则网格。
     * @param part 正在收集几何的构建部分
     * @param entity 128 NURBS 曲面实体
     * @param total 当前实体的完整行向量变换矩阵
     */
    emitSurface128(part: BuildPart, entity: IGESEntity, total: Float32Array): void {
        const c = entityContext(entity);
        const surf = this.getNurbsSurface(entity.de.seq);
        const [stepsU, stepsV] = defaultSurfaceSteps(surf, false);
        const domain: [number, number, number, number] = [surf.domainU[0], surf.domainU[1], surf.domainV[0], surf.domainV[1]];
        const evaluator = this.makeGridEvaluator(
            (u, v) => evaluateNurbsSurface(surf, u, v), total, domain,
            (u, v) => { const d = evaluateNurbsSurfaceDerivatives(surf, u, v); return { du: d.du, dv: d.dv }; }
        );
        const material = this.resolveColor(entity.de);
        const triangles = this.emitUntrimmedGrid(part, evaluator, domain, stepsU, stepsV, material, c);
        if (triangles === 0) this.limit(`${c}: 128 曲面采样未生成三角形。`);
        this.recordSurfaceSample({
            de: entity.de.seq,
            type: 128,
            degree: [surf.degreeU, surf.degreeV],
            controlPoints: [surf.countU, surf.countV],
            grid: [stepsU, stepsV],
            trimmed: false
        });
    }

    /**
     * 发射 142 曲线在曲面上的实体：Form 0 且具有模型空间 CPTR 时，按 CPTR 曲线输出几何。
     * @param part 正在收集几何的构建部分
     * @param entity 142 曲线在曲面上的实体
     * @param total 当前实体的完整行向量变换矩阵
     */
    emitCurveOnSurface142(part: BuildPart, entity: IGESEntity, total: Float32Array): void {
        const c = entityContext(entity);
        if (entity.form !== 0) return;
        const p = entity.params;
        const cptr = readPointer(p, 3, c, "CPTR");
        parseTrailingGroups(entity, 5, this.log);
        if (cptr === 0) {
            this.limit(`${c}: 独立 142 没有模型空间曲线 CPTR（仅参数曲线 BPTR），无法独立输出。`);
            return;
        }
        const sample = this.sampleModelCurve(cptr, total, 0);
        if (!sample) {
            this.limit(`${c}: CPTR 曲线类型暂不支持采样。`);
            return;
        }
        this.emitPolyline(part, sample.points, sample.closed, c);
    }

    /**
     * 处理独立解析曲面根实体：球和环面按规则网格采样，其余解析曲面在无边界时仅记录限制。
     * @param part 正在收集几何的构建部分
     * @param entity 192/194/196/198 解析曲面实体
     * @param total 当前实体的完整行向量变换矩阵
     */
    emitAnalyticRoot(part: BuildPart, entity: IGESEntity, total: Float32Array): void {
        const c = entityContext(entity);
        const surf = this.getAnalyticSurface(entity.de.seq);
        if (surf.kind === "sphere" && entity.type === 196) {
            const domain: [number, number, number, number] = [0, Math.PI * 2, -Math.PI / 2, Math.PI / 2];
            const stepsU = 24, stepsV = 12;
            const evaluator = this.makeGridEvaluator((u, v) => surf.evalPoint(u, v), total, domain);
            const material = this.resolveColor(entity.de);
            this.emitUntrimmedGrid(part, evaluator, domain, stepsU, stepsV, material, c);
            this.recordSurfaceSample({ de: entity.de.seq, type: 196, degree: [2, 2], controlPoints: [1, 1], grid: [stepsU, stepsV], trimmed: false });
            return;
        }
        if (surf.kind === "torus") {
            const domain: [number, number, number, number] = [0, Math.PI * 2, 0, Math.PI * 2];
            const stepsU = 24, stepsV = 16;
            const evaluator = this.makeGridEvaluator((u, v) => surf.evalPoint(u, v), total, domain);
            const material = this.resolveColor(entity.de);
            this.emitUntrimmedGrid(part, evaluator, domain, stepsU, stepsV, material, c);
            this.recordSurfaceSample({ de: entity.de.seq, type: 198, degree: [2, 2], controlPoints: [1, 1], grid: [stepsU, stepsV], trimmed: false });
            return;
        }
        this.limitOnce(`analytic-root-${entity.type}`, `${c}: 解析曲面类型 ${entity.type} 独立出现且无边界，未生成面片。`);
    }

    // -----------------------------------------------------------------------
    // 104 / 112 / 114 / 118 / 120 / 122 / 140 发射
    // -----------------------------------------------------------------------

    /**
     * 发射 104 圆锥曲线弧实体，采样并写入折线与 ConicArc 曲线记录。
     * @param part 正在收集几何的构建部分
     * @param entity 104 圆锥曲线实体
     * @param total 当前实体的完整行向量变换矩阵
     */
    emitConic104(part: BuildPart, entity: IGESEntity, total: Float32Array): void {
        const c = entityContext(entity);
        if (entity.form < 0 || entity.form > 3) {
            this.limitOnce(`104-form-${entity.form}`, `${c}: 不支持的 104 form ${entity.form}，已跳过。`);
            return;
        }
        const sample = this.getConic104(entity.de.seq);
        if (!sample || sample.points.length < 2) {
            this.limit(`${c}: 104 圆锥曲线退化或无法参数化，已跳过。`);
            return;
        }
        const rawPts = sample.closed && sample.points.length > 1 ? sample.points.slice(0, -1) : sample.points;
        const pts = transformPoints(rawPts, total);
        const indices = this.emitPolyline(part, pts, sample.closed, c);
        part.curves.push({
            type: "ConicArc", technique: "IGES104", degree: 1,
            vertexIndices: indices, startParam: sample.paramStart, endParam: sample.paramEnd
        });
        this.recordCurveSample({ de: entity.de.seq, type: 104, degree: 2, controlPoints: sample.steps + 1, samples: indices.length, closed: sample.closed });
    }

    /**
     * 发射 112 参数样条曲线实体，采样并写入折线与参数样条曲线记录。
     * @param part 正在收集几何的构建部分
     * @param entity 112 参数样条曲线实体
     * @param total 当前实体的完整行向量变换矩阵
     */
    emitCurve112(part: BuildPart, entity: IGESEntity, total: Float32Array): void {
        const c = entityContext(entity);
        if (entity.form !== 0) {
            this.limitOnce(`112-form-${entity.form}`, `${c}: 不支持的 112 form ${entity.form}，已跳过。`);
            return;
        }
        const curve = this.getSplineCurve112(entity.de.seq);
        const steps = Math.round(clamp(Math.max(16, 16 * curve.segmentCount), 16, 256));
        const pts = transformPoints(sampleParametricCurve112(curve, steps), total);
        const indices: number[] = [];
        for (const pt of pts) indices.push(this.addVertex(part.builder, pt, c));
        if (indices.length >= 2) part.builder.addLine(indices);
        const closed = pts.length > 2 && distance3(pts[0], pts[pts.length - 1]) <= 1e-9 * Math.max(1, Math.abs(pts[0][0]), Math.abs(pts[0][1]), Math.abs(pts[0][2]));
        part.curves.push({
            type: "ParametricSplineCurve", technique: "IGES112", degree: 3,
            vertexIndices: indices, startParam: curve.domain[0], endParam: curve.domain[1]
        });
        this.recordCurveSample({ de: entity.de.seq, type: 112, degree: 3, controlPoints: curve.segmentCount * 4 + 1, samples: indices.length, closed });
    }

    /**
     * 发射独立曲面描述根：处理无界曲面的有限显示域，采样未裁剪曲面，并在未产生三角形时记录限制。
     * @param part 正在收集几何的构建部分
     * @param entity 具有统一曲面描述的描述型曲面实体
     * @param total 当前实体的完整行向量变换矩阵
     */
    emitSurfaceDescriptorRoot(part: BuildPart, entity: IGESEntity, total: Float32Array): void {
        const c = entityContext(entity);
        let desc: SurfaceDescriptor;
        try {
            desc = this.getSurfaceDescriptor(entity.de.seq);
        } catch (error) {
            this.limit(`${c}: 曲面描述解析失败：${error instanceof Error ? error.message : String(error)}`);
            return;
        }
        let dom: [number, number, number, number];
        let trimmedFlag = false;
        if (desc.domainU && desc.domainV) {
            dom = [desc.domainU[0], desc.domainU[1], desc.domainV[0], desc.domainV[1]];
        } else {
            const autoE = Math.max(1, Math.abs(this.file.global.approximateMaximumCoordinate) || 0, 1);
            const resolved = this.resolveUnboundedDomain(desc, autoE);
            dom = resolved.domain;
            trimmedFlag = false;
            if (!resolved.explicit) {
                this.limit(`${c}: 无界参数曲面独立出现时按自动有限显示范围 [${dom.join(", ")}] 生成面片（可用 options.unboundedExtent/displaySize/domain 显式指定）。`);
            }
        }
        let stepsU: number, stepsV: number;
        if (desc.type === 114) {
            const ss = this.getSplineSurface114(entity.de.seq);
            stepsU = Math.round(clamp(Math.max(16, 4 * ss.segmentsU), 16, 64));
            stepsV = Math.round(clamp(Math.max(16, 4 * ss.segmentsV), 16, 64));
        } else if (desc.type === 128) {
            [stepsU, stepsV] = defaultSurfaceSteps(this.getNurbsSurface(entity.de.seq), false);
        } else if (desc.type === 120 || desc.type === 140) {
            stepsU = 32; stepsV = 32;
        } else {
            stepsU = 24; stepsV = 24;
        }
        const evaluator = this.makeGridEvaluator((u, v) => desc.evalPoint(u, v), total, dom, desc.evalDerivatives);
        const material = this.resolveColor(entity.de);
        const tris = this.emitUntrimmedGrid(part, evaluator, dom, stepsU, stepsV, material, c, false);
        this.recordSurfaceSample({
            de: entity.de.seq, type: entity.type, degree: desc.degree,
            controlPoints: desc.controlPoints, grid: [stepsU, stepsV], trimmed: trimmedFlag
        });
        if (tris === 0) this.limit(`${c}: 曲面采样未生成三角形。`);
    }

    // -----------------------------------------------------------------------
    // CSG 原始体 150-168、布尔树 180、选择分量 182、实体装配 184
    // -----------------------------------------------------------------------

    /** CSG 操作数在定义空间中的三角网格缓存（按 DE 序号索引）。 */
    private readonly definitionSolidMeshCache = new Map<number, TriangleMeshData>();

    /**
     * 解析 CSG 原始体细分设置（数字倍率或按实体类型覆盖），返回该类型每个方向或环的细分段数。
     * @param kind CSG 原始体类别（cylinder/cone/sphere/torus/ellipsoid/revolve）
     */
    private csgSegments(kind: "cylinder" | "cone" | "sphere" | "torus" | "ellipsoid" | "revolve"): number | [number, number] {
        const opt = this.options.csgResolution;
        const adaptive = this.options.csgAdaptive !== false;
        const defaults: { [k: string]: number | [number, number] } = adaptive
            ? { cylinder: 96, cone: 96, sphere: [72, 36], torus: [96, 48], ellipsoid: [72, 36], revolve: 192 }
            : { cylinder: 64, cone: 64, sphere: [48, 24], torus: [64, 32], ellipsoid: [48, 24], revolve: 128 };
        const base = defaults[kind];
        let scale = 1;
        let override: number | [number, number] | undefined;
        if (typeof opt === "number" && Number.isFinite(opt) && opt > 0) scale = opt;
        else if (opt && typeof opt === "object") {
            if (typeof opt.scale === "number" && Number.isFinite(opt.scale) && opt.scale > 0) scale = opt.scale;
            override = (opt as any)[kind];
        }
        const clampN = 
            /**
             * 将细分段数四舍五入并限制在 `[8, 256]` 范围内。
             * @param n 期望的细分段数
             */
            (n: number): number => Math.round(clamp(n, 8, 256));
        if (Array.isArray(override)) return [clampN((Number(override[0]) || 8) * scale), clampN((Number(override[1]) || 8) * scale)];
        if (typeof override === "number" && override > 0) return clampN(override * scale);
        return Array.isArray(base) ? [clampN(base[0] * scale), clampN(base[1] * scale)] : clampN(base * scale);
    }

    /**
     * 按 IGES 类型与参数构建 150-168 的 CSG 原始体三角网格（块、楔、圆柱/圆锥台、球、环面、旋转体、拉伸体、椭球）。
     * @param entity 150-168 CSG 原始体实体
     */
    private buildPrimitiveMesh(entity: IGESEntity): TriangleMeshData {
        const c = entityContext(entity);
        const p = entity.params;
        const type = entity.type;
        const requireForm0 = 
            /**
             * 校验当前 CSG 原始体实体必须为 Form 0，否则抛出带上下文的错误。
             */
            (): void => {
            if (entity.form !== 0) throw new Error(`${c}: 仅支持 Form 0，实际 Form ${entity.form}。`);
        };
        const readVec = 
            /**
             * 读取参数中的三维向量；若可选向量字段缺省，则按传入的默认分量返回轴单位向量。
             * @param start 向量第一个参数在参数列表中的下标
             * @param dx 默认方向 X 分量
             * @param dy 默认方向 Y 分量
             * @param dz 默认方向 Z 分量
             * @param label 错误信息中使用的字段标签
             */
            (start: number, dx: number, dy: number, dz: number, label: string): Vec3 => {
            const v: Vec3 = [readReal(p, start, c, `${label}.X`), readReal(p, start + 1, c, `${label}.Y`), readReal(p, start + 2, c, `${label}.Z`)];
            if (dx === 1 && dy === 0 && dz === 0 && p.length <= start) return [1, 0, 0];
            if (dx === 0 && dy === 0 && dz === 1 && p.length <= start) return [0, 0, 1];
            return v;
        };
        switch (type) {
            case 150: {
                requireForm0();
                const LX = readReal(p, 0, c, "LX"), LY = readReal(p, 1, c, "LY"), LZ = readReal(p, 2, c, "LZ");
                const ox = readReal(p, 3, c, "X1"), oy = readReal(p, 4, c, "Y1"), oz = readReal(p, 5, c, "Z1");
                const X = readVec(6, 1, 0, 0, "X");
                const Z = readVec(9, 0, 0, 1, "Z");
                parseTrailingGroups(entity, 12, this.log);
                if (!(LX > 0 && LY > 0 && LZ > 0)) throw new Error(`${c}: 150 块尺寸非法（LX=${LX}, LY=${LY}, LZ=${LZ}）。`);
                return buildBlockMesh(LX, LY, LZ, [ox, oy, oz], X, Z);
            }
            case 152: {
                requireForm0();
                const LX = readReal(p, 0, c, "LX"), LY = readReal(p, 1, c, "LY"), LZ = readReal(p, 2, c, "LZ");
                const LTX = readReal(p, 3, c, "LTX");
                const ox = readReal(p, 4, c, "X1"), oy = readReal(p, 5, c, "Y1"), oz = readReal(p, 6, c, "Z1");
                const X = readVec(7, 1, 0, 0, "X");
                const Z = readVec(10, 0, 0, 1, "Z");
                parseTrailingGroups(entity, 13, this.log);
                if (!(LX > 0 && LY > 0 && LZ > 0) || LTX < 0 || LTX > LX) {
                    throw new Error(`${c}: 152 楔形体尺寸非法（LX=${LX}, LY=${LY}, LZ=${LZ}, LTX=${LTX}）。`);
                }
                return buildWedgeMesh(LX, LY, LZ, LTX, [ox, oy, oz], X, Z);
            }
            case 154: {
                requireForm0();
                const H = readReal(p, 0, c, "H"), R = readReal(p, 1, c, "R");
                const ox = readReal(p, 2, c, "X1"), oy = readReal(p, 3, c, "Y1"), oz = readReal(p, 4, c, "Z1");
                const axis = readVec(5, 0, 0, 1, "AXIS");
                parseTrailingGroups(entity, 8, this.log);
                if (!(H > 0) || !(R > 0)) throw new Error(`${c}: 154 圆柱尺寸非法（H=${H}, R=${R}）。`);
                return buildCylinderConeMesh(H, R, R, [ox, oy, oz], axis, this.csgSegments("cylinder") as number);
            }
            case 156: {
                requireForm0();
                const H = readReal(p, 0, c, "H"), R1 = readReal(p, 1, c, "R1"), R2 = readReal(p, 2, c, "R2");
                const ox = readReal(p, 3, c, "X1"), oy = readReal(p, 4, c, "Y1"), oz = readReal(p, 5, c, "Z1");
                const axis = readVec(6, 0, 0, 1, "AXIS");
                parseTrailingGroups(entity, 9, this.log);
                if (!(H > 0) || !(R1 > 0) || R2 < 0 || R2 >= R1) {
                    throw new Error(`${c}: 156 圆锥台尺寸非法（H=${H}, R1=${R1}, R2=${R2}）。`);
                }
                return buildCylinderConeMesh(H, R1, R2, [ox, oy, oz], axis, this.csgSegments("cone") as number);
            }
            case 158: {
                requireForm0();
                const R = readReal(p, 0, c, "R");
                const cx = readReal(p, 1, c, "X1"), cy = readReal(p, 2, c, "Y1"), cz = readReal(p, 3, c, "Z1");
                parseTrailingGroups(entity, 4, this.log);
                if (!(R > 0)) throw new Error(`${c}: 158 球半径非法（R=${R}）。`);
                const [su, sv] = this.csgSegments("sphere") as [number, number];
                return buildSphereMesh(R, [cx, cy, cz], [1, 0, 0], [0, 0, 1], su, sv);
            }
            case 160: {
                requireForm0();
                const R1 = readReal(p, 0, c, "R1"), R2 = readReal(p, 1, c, "R2");
                const cx = readReal(p, 2, c, "X1"), cy = readReal(p, 3, c, "Y1"), cz = readReal(p, 4, c, "Z1");
                const axis = readVec(5, 0, 0, 1, "AXIS");
                parseTrailingGroups(entity, 8, this.log);
                if (!(R1 > 0) || !(R2 > 0) || !(R2 < R1)) throw new Error(`${c}: 160 环面半径非法（R1=${R1}, R2=${R2}）。`);
                const basis = planeBasisFromNormal(axis);
                const [tu, tv] = this.csgSegments("torus") as [number, number];
                return buildTorusMesh(R1, R2, [cx, cy, cz], basis.x, axis, tu, tv);
            }
            case 168: {
                requireForm0();
                const LX = readReal(p, 0, c, "LX"), LY = readReal(p, 1, c, "LY"), LZ = readReal(p, 2, c, "LZ");
                const cx = readReal(p, 3, c, "X1"), cy = readReal(p, 4, c, "Y1"), cz = readReal(p, 5, c, "Z1");
                const X = readVec(6, 1, 0, 0, "X");
                const Z = readVec(9, 0, 0, 1, "Z");
                parseTrailingGroups(entity, 12, this.log);
                if (!(LX > 0 && LY > 0 && LZ > 0)) throw new Error(`${c}: 168 椭球半轴非法（LX=${LX}, LY=${LY}, LZ=${LZ}）。`);
                const [eu, ev] = this.csgSegments("ellipsoid") as [number, number];
                return buildEllipsoidMesh(LX, LY, LZ, [cx, cy, cz], X, Z, eu, ev);
            }
            case 162: {
                if (entity.form !== 0 && entity.form !== 1) throw new Error(`${c}: 不支持的 162 form ${entity.form}。`);
                const ptr = readPointer(p, 0, c, "PTR");
                const Fraw = p.length > 1 && p[1].kind !== "empty" ? readReal(p, 1, c, "F") : 1;
                const ox = readReal(p, 2, c, "X1"), oy = readReal(p, 3, c, "Y1"), oz = readReal(p, 4, c, "Z1");
                const axis = readVec(5, 0, 0, 1, "AXIS");
                parseTrailingGroups(entity, 8, this.log);
                if (!(Fraw > 0) || Fraw > 1 + 1e-9) throw new Error(`${c}: 162 旋转比例 F=${Fraw} 非法（要求 (0,1]）。`);
                if (ptr === 0) throw new Error(`${c}: 162 缺少轮廓曲线指针 PTR。`);
                const sample = this.sampleModelCurve(ptr, null, 0);
                if (!sample || sample.points.length < 2) throw new Error(`${c}: 162 轮廓曲线 DE #${ptr} 无法采样。`);
                const mesh = buildRevolvedMesh(sample.points, [ox, oy, oz], axis, Math.min(1, Fraw), entity.form === 1, this.csgSegments("revolve") as number);
                if (!mesh) throw new Error(`${c}: 162 旋转体网格生成失败。`);
                return mesh;
            }
            case 164: {
                requireForm0();
                const ptr = readPointer(p, 0, c, "PTR");
                const L = readReal(p, 1, c, "L");
                const dir = readVec(2, 0, 0, 1, "DIR");
                parseTrailingGroups(entity, 5, this.log);
                if (!(L > 0)) throw new Error(`${c}: 164 拉伸长度 L=${L} 非法。`);
                if (ptr === 0) throw new Error(`${c}: 164 缺少截面曲线指针 PTR。`);
                const sample = this.sampleModelCurve(ptr, null, 0);
                if (!sample || sample.points.length < 3) throw new Error(`${c}: 164 截面曲线 DE #${ptr} 无法采样为闭合轮廓。`);
                const mesh = buildExtrusionMesh(sample.points, L, dir);
                if (!mesh) throw new Error(`${c}: 164 拉伸体网格生成失败（截面可能退化）。`);
                return mesh;
            }
            default:
                throw new Error(`${c}: 类型 ${type} 不是 CSG 原始体（150-168）。`);
        }
    }

    /**
     * 用行向量矩阵原地变换三角网格顶点与法向，并重新计算面/顶点法向。
     * @param mesh 待变换的三角网格
     * @param m 行向量 4×4 变换矩阵
     */
    private transformMeshDataInPlace(mesh: TriangleMeshData, m: Float32Array): TriangleMeshData {
        if (isIdentityMat(m)) return mesh;
        const pos = mesh.positions;
        for (let i = 0; i < pos.length; i += 3) {
            const p = applyMat4Point(m, [pos[i], pos[i + 1], pos[i + 2]]);
            pos[i] = p[0]; pos[i + 1] = p[1]; pos[i + 2] = p[2];
        }
        mesh.normals = undefined;
        return mesh;
    }

    /**
     * 取得 CSG 操作数在完整放置空间中的三角网格：在定义空间网格上叠加自身 124 变换。
     * @param deSeq 操作数实体的奇数 DE 序号
     * @param depth CSG 引用递归深度
     * @param active 当前求值路径上的 DE 集合（用于循环检测）
     */
    private getSolidMeshForOperand(deSeq: number, depth: number, active: Set<number>): TriangleMeshData {
        const local = this.getSolidMeshDefinitionSpace(deSeq, depth, active);
        const own = this.getOwnMatrix(deSeq);
        if (isIdentityMat(own)) return local;
        const copy: TriangleMeshData = {
            positions: local.positions.slice(),
            triangles: local.triangles.map(t => [t[0], t[1], t[2]]),
            normals: undefined
        };
        return this.transformMeshDataInPlace(copy, own);
    }

    /**
     * 取得 CSG 操作数在定义空间中的三角网格（含递归引用、缓存与循环检测保护）。
     * @param deSeq 操作数实体的奇数 DE 序号
     * @param depth CSG 引用递归深度
     * @param active 当前求值路径上的 DE 集合（用于循环检测）
     */
    private getSolidMeshDefinitionSpace(deSeq: number, depth: number, active: Set<number>): TriangleMeshData {
        if (depth > 64) throw new Error(`IGES: CSG 实体引用嵌套超过 64 层（DE #${deSeq}），可能存在循环引用。`);
        const cached = this.definitionSolidMeshCache.get(deSeq);
        if (cached) return cached;
        if (active.has(deSeq)) throw new Error(`IGES: CSG 实体引用循环（DE #${deSeq} 已在展开栈中）。`);
        active.add(deSeq);
        try {
            const entity = this.requireEntity(deSeq, `解析 CSG 实体 DE #${deSeq}`);
            const c = entityContext(entity);
            let mesh: TriangleMeshData;
            if ((entity.type >= 150 && entity.type <= 168) && entity.type !== 166) {
                mesh = this.buildPrimitiveMesh(entity);
                this.csg.primitives++;
            } else if (entity.type === 180) {
                mesh = this.buildBooleanTreeMesh(entity, depth + 1, active);
            } else if (entity.type === 182) {
                mesh = this.buildSelectedComponentMesh(entity, depth + 1, active);
            } else if (entity.type === 184) {
                mesh = this.buildSolidAssemblyMesh(entity, depth + 1, active);
            } else if (entity.type === 186) {
                const tmpPart: BuildPart = { builder: new MeshBuilder(), curves: [], name: "CSG186" };
                this.emitBrep186(tmpPart, entity, identityMat());
                const tmpMesh = tmpPart.builder.build("CSG186", GeometryType.Mesh);
                const positions: number[] = [];
                const triangles: number[][] = [];
                for (let f = 0; f < tmpMesh.faces.length; f++) {
                    const idx = tmpMesh.faces[f].vertexIndices;
                    for (let k = 1; k + 1 < idx.length; k++) {
                        const base = positions.length / 3;
                        for (const vi of [idx[0], idx[k], idx[k + 1]]) {
                            positions.push(tmpMesh.vertices[vi * 4], tmpMesh.vertices[vi * 4 + 1], tmpMesh.vertices[vi * 4 + 2]);
                        }
                        triangles.push([base, base + 1, base + 2]);
                    }
                }
                if (triangles.length === 0) throw new Error(`${c}: 186 实体无法转换为 CSG 网格。`);
                mesh = { positions, triangles };
                this.csg.operands186++;
            } else {
                throw new Error(`${c}: 类型 ${entity.type} 不能作为 CSG 实体操作数。`);
            }
            this.definitionSolidMeshCache.set(deSeq, mesh);
            return mesh;
        } finally {
            active.delete(deSeq);
        }
    }

    /**
     * 递归求值 180 布尔树实体：按后缀表达式操作码对操作数执行三角网格 BSP CSG 并/交/差。
     * @param entity 180 布尔树实体
     * @param depth CSG 引用递归深度
     * @param active 当前求值路径上的 DE 集合
     */
    private buildBooleanTreeMesh(entity: IGESEntity, depth: number, active: Set<number>): TriangleMeshData {
        const c = entityContext(entity);
        if (entity.form !== 0 && entity.form !== 1) throw new Error(`${c}: 不支持的 180 form ${entity.form}。`);
        const p = entity.params;
        const N = readInt(p, 0, c, "N");
        if (N <= 2 || N > 100_000) throw new Error(`${c}: 180 项数 N=${N} 非法（要求 >2）。`);
        const nv = 1 + N;
        if (p.length < nv) throw new Error(`${c}: 180 参数不足（N=${N} 需要 ${nv} 个主参数，实际 ${p.length} 个）。`);
        const stack: TriangleMeshData[] = [];
        for (let i = 0; i < N; i++) {
            const term = readInt(p, 1 + i, c, `TERM(${i + 1})`);
            if (term < 0) {
                const ptr = -term;
                if (ptr <= 0 || ptr % 2 === 0) throw new Error(`${c}: 180 操作数指针 ${term} 非法（必须为负奇数）。`);
                stack.push(this.getSolidMeshForOperand(ptr, depth + 1, active));
            } else if (term === 1 || term === 2 || term === 3) {
                if (stack.length < 2) throw new Error(`${c}: 180 后缀表达式栈下溢（运算 ${term}）。`);
                const b = stack.pop()!;
                const a = stack.pop()!;
                if (term === 1) stack.push(csgUnion(a, b));
                else if (term === 2) stack.push(csgIntersect(a, b));
                else stack.push(csgSubtract(a, b));
            } else {
                throw new Error(`${c}: 180 项 ${term} 非法（期望负操作数指针或 1/2/3 运算）。`);
            }
        }
        parseTrailingGroups(entity, nv, this.log);
        if (stack.length !== 1) throw new Error(`${c}: 180 后缀表达式最终栈深度 ${stack.length}（期望 1）。`);
        this.csg.booleanTrees++;
        return stack[0];
    }

    /**
     * 按 182 的选择点划分并选择连通分量，再合并选中的 CSG 原始体网格。
     * @param entity 182 选中分量实体
     * @param depth CSG 引用递归深度
     * @param active 当前求值路径上的 DE 集合
     */
    private buildSelectedComponentMesh(entity: IGESEntity, depth: number, active: Set<number>): TriangleMeshData {
        const c = entityContext(entity);
        if (entity.form !== 0) throw new Error(`${c}: 不支持的 182 form ${entity.form}。`);
        const p = entity.params;
        const btree = readPointer(p, 0, c, "BTREE");
        const sel: Vec3 = [readReal(p, 1, c, "SELX"), readReal(p, 2, c, "SELY"), readReal(p, 3, c, "SELZ")];
        parseTrailingGroups(entity, 4, this.log);
        const tree = this.getSolidMeshForOperand(btree, depth + 1, active);
        // 按顶点位置量化连通分量拆分三角形
        const key = 
            /**
             * 生成按 `1e5` 精度量化的三维顶点空间键。
             * @param x 顶点 X 坐标
             * @param y 顶点 Y 坐标
             * @param z 顶点 Z 坐标
             */
            (x: number, y: number, z: number): string => `${Math.round(x * 1e5)},${Math.round(y * 1e5)},${Math.round(z * 1e5)}`;
        const parent: number[] = [];
        const find = 
            /**
             * 并查集查找根节点并进行路径压缩。
             * @param a 待查找的分量下标
             */
            (a: number): number => { while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; } return a; };
        const unite = 
            /**
             * 合并两个并查集分量。
             * @param a 第一个分量下标
             * @param b 第二个分量下标
             */
            (a: number, b: number): void => { const ra = find(a), rb = find(b); if (ra !== rb) parent[rb] = ra; };
        const vertexKeyToId = new Map<string, number>();
        const vIds: number[][] = tree.triangles.map(t => t.map(vi => {
            const k = key(tree.positions[vi * 3], tree.positions[vi * 3 + 1], tree.positions[vi * 3 + 2]);
            let id = vertexKeyToId.get(k);
            if (id === undefined) { id = parent.length; parent.push(id); vertexKeyToId.set(k, id); }
            return id;
        }));
        for (const ids of vIds) { unite(ids[0], ids[1]); unite(ids[0], ids[2]); }
        const groups = new Map<number, number[]>();
        for (let ti = 0; ti < tree.triangles.length; ti++) {
            const root = find(vIds[ti][0]);
            let list = groups.get(root);
            if (!list) { list = []; groups.set(root, list); }
            list.push(ti);
        }
        const pointInTri = 
            /**
             * 判断三维点是否位于三角形所在平面内的投影范围内（带垂直距离与重心容差）。
             * @param pt 待判断的三维点
             * @param a 三角形第一个顶点
             * @param b 三角形第二个顶点
             * @param c3 三角形第三个顶点
             */
            (pt: Vec3, a: Vec3, b: Vec3, c3: Vec3): boolean => {
            const n = vecCross(vecSub(b, a), vecSub(c3, a));
            const len = Math.hypot(n[0], n[1], n[2]);
            if (!(len > 1e-20)) return false;
            const nn: Vec3 = [n[0] / len, n[1] / len, n[2] / len];
            const d = vecDot(vecSub(pt, a), nn);
            for (const [u, v] of [[a, b], [b, c3], [c3, a]] as [Vec3, Vec3][]) {
                const cr = vecCross(vecSub(v, u), vecSub(pt, u));
                if (vecDot(cr, nn) < -1e-9) return false;
            }
            return Math.abs(d) <= 1e-6;
        };
        const distToTri = 
            /**
             * 计算三维点到三角形最近距离（Ericson 闭式投影算法）。
             * @param pt 待测量的三维点
             * @param a 三角形第一个顶点
             * @param b 三角形第二个顶点
             * @param c3 三角形第三个顶点
             */
            (pt: Vec3, a: Vec3, b: Vec3, c3: Vec3): number => {
            // 点到三角形最近距离（Ericson）
            const ab = vecSub(b, a), ac = vecSub(c3, a), ap = vecSub(pt, a);
            const d1 = vecDot(ab, ap), d2 = vecDot(ac, ap);
            if (d1 <= 0 && d2 <= 0) return distance3(pt, a);
            const bp = vecSub(pt, b);
            const d3 = vecDot(ab, bp), d4 = vecDot(ac, bp);
            if (d3 >= 0 && d4 <= d3) return distance3(pt, b);
            const vc = d1 * d4 - d3 * d2;
            if (vc <= 0 && d1 >= 0 && d3 <= 0) {
                const v = d1 / (d1 - d3);
                return distance3(pt, [a[0] + v * ab[0], a[1] + v * ab[1], a[2] + v * ab[2]]);
            }
            const cp = vecSub(pt, c3);
            const d5 = vecDot(ab, cp), d6 = vecDot(ac, cp);
            if (d6 >= 0 && d5 <= d6) return distance3(pt, c3);
            const vb = d5 * d2 - d1 * d6;
            if (vb <= 0 && d2 >= 0 && d6 <= 0) {
                const w = d2 / (d2 - d6);
                return distance3(pt, [a[0] + w * ac[0], a[1] + w * ac[1], a[2] + w * ac[2]]);
            }
            const va = d3 * d6 - d5 * d4;
            if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
                const w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
                return distance3(pt, [b[0] + w * (c3[0] - b[0]), b[1] + w * (c3[1] - b[1]), b[2] + w * (c3[2] - b[2])]);
            }
            const denom = 1 / (va + vb + vc);
            const v = vb * denom, w = vc * denom;
            return distance3(pt, [a[0] + ab[0] * v + ac[0] * w, a[1] + ab[1] * v + ac[1] * w, a[2] + ab[2] * v + ac[2] * w]);
        };
        let chosen: number[] | null = null;
        let bestDist = Infinity;
        for (const tris of groups.values()) {
            let insideParity = false;
            let near = Infinity;
            let on = false;
            for (const ti of tris) {
                const t = tree.triangles[ti];
                const a: Vec3 = [tree.positions[t[0] * 3], tree.positions[t[0] * 3 + 1], tree.positions[t[0] * 3 + 2]];
                const b: Vec3 = [tree.positions[t[1] * 3], tree.positions[t[1] * 3 + 1], tree.positions[t[1] * 3 + 2]];
                const c3: Vec3 = [tree.positions[t[2] * 3], tree.positions[t[2] * 3 + 1], tree.positions[t[2] * 3 + 2]];
                const d = distToTri(sel, a, b, c3);
                if (d < near) near = d;
                if (d <= 1e-5) on = true;
                // +X 射线三角形相交计数（用于判定内/外）
                const dir: Vec3 = [1, 0, 0];
                const e1 = vecSub(b, a), e2 = vecSub(c3, a);
                const h = vecCross(dir, e2);
                const det = vecDot(e1, h);
                if (Math.abs(det) > 1e-12) {
                    const f = 1 / det;
                    const s = vecSub(sel, a);
                    const u = f * vecDot(s, h);
                    if (u >= 0 && u <= 1) {
                        const q = vecCross(s, e1);
                        const v = f * vecDot(dir, q);
                        if (v >= 0 && u + v <= 1) {
                            const tt = f * vecDot(e2, q);
                            if (tt > 1e-9) insideParity = !insideParity;
                        }
                    }
                }
            }
            if (on || insideParity) { chosen = tris; break; }
            if (near < bestDist) { bestDist = near; chosen = tris; }
        }
        if (!chosen) throw new Error(`${c}: 182 无法从布尔结果中找到连通分量。`);
        const positions: number[] = [];
        const tris: number[][] = [];
        for (const ti of chosen) {
            const t = tree.triangles[ti];
            const base = positions.length / 3;
            for (const vi of t) positions.push(tree.positions[vi * 3], tree.positions[vi * 3 + 1], tree.positions[vi * 3 + 2]);
            tris.push([base, base + 1, base + 2]);
        }
        this.csg.selectedComponents++;
        return { positions, triangles: tris };
    }

    /**
     * 按 184 装配成员及其变换合并多个子实体网格。
     * @param entity 184 实体装配实体
     * @param depth CSG 引用递归深度
     * @param active 当前求值路径上的 DE 集合
     */
    private buildSolidAssemblyMesh(entity: IGESEntity, depth: number, active: Set<number>): TriangleMeshData {
        const c = entityContext(entity);
        if (entity.form !== 0 && entity.form !== 1) throw new Error(`${c}: 不支持的 184 form ${entity.form}。`);
        const p = entity.params;
        const N = readInt(p, 0, c, "N");
        if (N < 1 || N > 10_000) throw new Error(`${c}: 184 成员数 N=${N} 非法。`);
        const nv = 1 + 2 * N;
        if (p.length < nv) throw new Error(`${c}: 184 参数不足（N=${N} 需要 ${nv} 个主参数，实际 ${p.length} 个）。`);
        const items: number[] = [];
        const transforms: number[] = [];
        for (let i = 0; i < N; i++) items.push(readPointer(p, 1 + i, c, `ITEM(${i + 1})`));
        for (let i = 0; i < N; i++) transforms.push(readPointer(p, 1 + N + i, c, `TRANSFORM(${i + 1})`));
        parseTrailingGroups(entity, nv, this.log);
        const meshes: TriangleMeshData[] = [];
        for (let i = 0; i < N; i++) {
            let mesh = this.getSolidMeshForOperand(items[i], depth + 1, active);
            if (transforms[i] !== 0) {
                const tEnt = this.requireType(transforms[i], 124, `${c} 成员变换`);
                const tm = this.parse124(tEnt);
                mesh = this.transformMeshDataInPlace({
                    positions: mesh.positions.slice(),
                    triangles: mesh.triangles.map(t => [t[0], t[1], t[2]]),
                    normals: undefined
                }, tm);
            }
            meshes.push(mesh);
        }
        this.csg.assemblies++;
        return mergeTriangleMeshes(meshes);
    }

    /**
     * 将三角网格数据写入构建部分，保留材质与分组信息并校验顶点/面索引。
     * @param part 正在收集几何的构建部分
     * @param mesh 待写入的三角网格
     * @param total 当前实体的完整行向量变换矩阵
     * @param material 可选的材质名
     * @param context 实体或几何诊断上下文
     * @param group 可选的网格分组名
     */
    private emitTriangleMesh(part: BuildPart, mesh: TriangleMeshData, total: Float32Array, material: string | undefined, context: string, group?: string): void {
        const pos = mesh.positions;
        for (const t of mesh.triangles) {
            const tri: Vec3[] = [0, 1, 2].map(k => {
                const i = t[k] * 3;
                const p: Vec3 = [pos[i], pos[i + 1], pos[i + 2]];
                return isIdentityMat(total) ? p : applyMat4Point(total, p);
            });
            const n = normalizeVec3(vecCross(vecSub(tri[1], tri[0]), vecSub(tri[2], tri[0])));
            if (!n) continue;
            const a = this.addVertex(part.builder, tri[0], context);
            const b = this.addVertex(part.builder, tri[1], context);
            const c = this.addVertex(part.builder, tri[2], context);
            const ni = part.builder.addNormal(n[0], n[1], n[2]);
            this.addFace(part.builder, [a, b, c], context, { normals: [ni, ni, ni], material, group });
        }
    }

    /**
     * 发射 CSG 实体根：解析定义空间三角网格并写入构建部分，处理空网格限制。
     * @param part 正在收集几何的构建部分
     * @param entity 150-168/180/182/184/186 实体
     * @param total 当前实体的完整行向量变换矩阵
     */
    emitSolidRoot(part: BuildPart, entity: IGESEntity, total: Float32Array): void {
        const c = entityContext(entity);
        const mesh = this.getSolidMeshDefinitionSpace(entity.de.seq, 0, new Set());
        if (mesh.triangles.length === 0) {
            this.limit(`${c}: CSG/实体网格为空，未输出面片。`);
            return;
        }
        const material = this.resolveColor(entity.de);
        this.emitTriangleMesh(part, mesh, total, material, c, entity.de.label || undefined);
    }

    // -----------------------------------------------------------------------
    // 108 独立平面（有界：Form ±1 由 PTR 闭合曲线界定）
    // -----------------------------------------------------------------------

    /**
     * 发射独立 108 平面实体：Form 1 且带 PTR 时按边界曲线生成平面面片，三角化失败时保留线框；其余 form 记录限制。
     * @param part 正在收集几何的构建部分
     * @param entity 108 平面实体
     * @param total 当前实体的完整行向量变换矩阵
     */
    emitPlane108Root(part: BuildPart, entity: IGESEntity, total: Float32Array): void {
        const c = entityContext(entity);
        const p = entity.params;
        const ptr = readPointer(p, 4, c, "PTR");
        parseTrailingGroups(entity, 9, this.log);
        if (entity.form === 1 && ptr !== 0) {
            const sample = this.sampleModelCurve(ptr, null, 0);
            if (!sample || sample.points.length < 3) {
                this.limit(`${c}: 108 Form 1 的边界曲线 PTR #${ptr} 无法采样为闭合多边形。`);
                return;
            }
            const pts = transformPoints(sample.points, total);
            const material = this.resolveColor(entity.de);
            const triCount = this.emitPlanarPolygon(part, pts, [], null, material, c, entity.de.label || undefined);
            if (triCount === null) {
                this.emitPolyline(part, pts, true, c);
                this.limit(`${c}: 108 Form 1 有界平面三角化失败，已输出边界线。`);
            }
            return;
        }
        if (entity.form === 0) {
            this.limit(`${c}: 108 Form 0 为无界平面且独立出现，未生成面片。`);
        } else {
            this.limit(`${c}: 108 Form ${entity.form} 独立出现时无有效正向外边界，未生成面片。`);
        }
    }

    // -----------------------------------------------------------------------
    // 142 / 143 / 144 裁剪曲面
    // -----------------------------------------------------------------------

    /**
     * 解析 142 裁剪边界记录，读取模型空间 CPTR 与参数空间 BPTR 并返回统一裁剪环源。
     * @param holderDe 142 裁剪边界实体的奇数 DE 序号
     */
    private getTrimLoopFrom142(holderDe: number): TrimLoopSource {
        const entity = this.requireEntity(holderDe, `读取 142 裁剪边界 DE #${holderDe}`);
        const c = entityContext(entity);
        if (entity.type !== 142) throw new Error(`${c}: 裁剪边界指针 #${holderDe} 期望 142，实际类型 ${entity.type}。`);
        if (entity.form !== 0) throw new Error(`${c}: 不支持的 142 form ${entity.form}。`);
        const p = entity.params;
        readInt(p, 0, c, "CRTN");
        readPointer(p, 1, c, "SPTR");
        const bptr = readPointer(p, 2, c, "BPTR");
        const cptr = readPointer(p, 3, c, "CPTR");
        readInt(p, 4, c, "PREF");
        parseTrailingGroups(entity, 5, this.log);
        return { de: holderDe, segments: [{ cptr, bptrs: bptr !== 0 ? [bptr] : [], sense: 1 }] };
    }

    /**
     * 解析 141 边界实体及其 N 条曲线段（CRVPT/SENSE/PSCPT 集合），返回统一裁剪环源。
     * @param boundaryDe 141 边界实体的奇数 DE 序号
     */
    private getTrimLoopFrom141(boundaryDe: number): TrimLoopSource {
        const entity = this.requireEntity(boundaryDe, `读取 141 边界 DE #${boundaryDe}`);
        const c = entityContext(entity);
        if (entity.type !== 141) throw new Error(`${c}: 边界指针 #${boundaryDe} 期望 141，实际类型 ${entity.type}。`);
        if (entity.form !== 0) throw new Error(`${c}: 不支持的 141 form ${entity.form}。`);
        const p = entity.params;
        readInt(p, 0, c, "TYPE");
        readInt(p, 1, c, "PREF");
        readPointer(p, 2, c, "SPTR");
        const nCurves = readInt(p, 3, c, "N");
        if (nCurves < 1) throw new Error(`${c}: 141 曲线数 N=${nCurves} 非法。`);
        let idx = 4;
        const segments: TrimSegment[] = [];
        for (let k = 0; k < nCurves; k++) {
            if (idx + 3 > p.length) throw new Error(`${c}: 141 第 ${k + 1} 条边界曲线参数截断。`);
            const crvpt = readPointer(p, idx, c, `CRVPT(${k + 1})`);
            const sense = readInt(p, idx + 1, c, `SENSE(${k + 1})`);
            const kCount = readInt(p, idx + 2, c, `K(${k + 1})`);
            idx += 3;
            if (kCount < 0 || idx + kCount > p.length) throw new Error(`${c}: 141 第 ${k + 1} 条边界曲线的参数曲线指针数量非法（${kCount}）。`);
            const bptrs: number[] = [];
            for (let j = 0; j < kCount; j++) bptrs.push(readPointer(p, idx + j, c, `PSCPT(${k + 1},${j + 1})`));
            idx += kCount;
            segments.push({ cptr: crvpt, bptrs, sense: sense === 2 ? 2 : 1 });
        }
        parseTrailingGroups(entity, idx, this.log);
        return { de: boundaryDe, segments };
    }

    /**
     * 按顺序采样一个 pcurve 指针集合，返回拼接后的参数空间折线与闭合状态；集合任一项为 0 或不连续/无法采样时返回 `null`。
     * @param pointers pcurve 实体 DE 指针的有序列表
     * @param depth 参数曲线引用递归深度
     */
    private samplePcurveSet(pointers: number[], depth = 0): LoopSourceSample | null {
        if (pointers.length === 0) return null;
        // 集合中任一指针为 0：集合不完整，调用方应回退 3D 曲线/线框
        if (pointers.some(ptr => ptr === 0)) return null;
        const valid = pointers;
        let loop: Vec2[] = [];
        let singleClosed = false;
        for (let i = 0; i < valid.length; i++) {
            const sample = this.sampleParamCurve(valid[i], depth);
            if (!sample || sample.points.length === 0) return null;
            let pts: Vec2[] = sample.points.map(p => [p[0], p[1]] as Vec2);
            if (loop.length === 0) {
                loop = pts;
                if (valid.length === 1) singleClosed = sample.closed;
                continue;
            }
            const last = loop[loop.length - 1];
            const tol = 1e-6 * Math.max(1, Math.abs(last[0]), Math.abs(last[1]));
            const dStart = Math.hypot(last[0] - pts[0][0], last[1] - pts[0][1]);
            if (dStart <= tol) {
                loop.push(...pts.slice(1));
                continue;
            }
            const dEnd = Math.hypot(last[0] - pts[pts.length - 1][0], last[1] - pts[pts.length - 1][1]);
            if (dEnd <= tol) {
                pts = pts.slice().reverse();
                loop.push(...pts.slice(1));
                continue;
            }
            return null; // 有序集合不连续
        }
        if (loop.length < 2) return null;
        if (singleClosed) return { points: loop, closed: true };
        const first = loop[0], last = loop[loop.length - 1];
        const closed = loop.length > 2 && Math.hypot(first[0] - last[0], first[1] - last[1]) <= 1e-6 * Math.max(1, Math.abs(first[0]), Math.abs(first[1]));
        if (closed) loop.pop();
        return { points: loop, closed };
    }

    /**
     * 按加载选项适配 pcurve 约定：处理 ISOP 交换、角度制转弧度与 `[0,1]` 归一化到原生参数域映射。
     * @param points 原始二维 pcurve 环点列
     * @param desc 该 pcurve 所属曲面的统一描述
     * @param isop 可选的逐点 ISOP 标志列表
     */
    private adaptPcurveLoop(points: Vec2[], desc: SurfaceDescriptor, isop?: boolean[]): Vec2[] {
        if (points.length === 0) return points;
        let out = points.map(p => [p[0], p[1]] as Vec2);
        if (this.options.pcurveIsoparametricSwap && isop && isop.some(v => v === true)) {
            out = out.map(([u, v]) => [v, u] as Vec2);
        }
        const angleMode = this.options.pcurveAngleUnits ?? "auto";
        const axisConverted: [boolean, boolean] = [false, false];
        const scaleAxis = 
            /**
             * 按角度单位配置将指定参数轴的 pcurve 坐标从角度制转换为弧度（支持 auto 检测）。
             * @param axis 轴编号（0 表示 u，1 表示 v）
             * @param angular 该轴是否为角度参数
             */
            (axis: 0 | 1, angular: boolean): void => {
            if (!angular) return;
            let maxAbs = 0;
            for (const p of out) maxAbs = Math.max(maxAbs, Math.abs(p[axis]));
            const convert = angleMode === "degrees"
                || (angleMode === "auto" && maxAbs > Math.PI * 2 + 0.06 && maxAbs <= 360 + 1e-6);
            if (convert) for (const p of out) p[axis] = p[axis] * Math.PI / 180;
            axisConverted[axis] = convert;
        };
        scaleAxis(0, desc.angularU === true);
        scaleAxis(1, desc.angularV === true);
        const paramMode = this.options.pcurveParameterization ?? "auto";
        const mapAxis = 
            /**
             * 按参数化选项将 `[0,1]` 归一化 pcurve 环映射到曲面的原生参数域。
             * @param axis 轴编号（0 表示 u，1 表示 v）
             * @param domain 该轴的原生参数区间（可为空）
             */
            (axis: 0 | 1, domain: [number, number] | null | undefined): void => {
            if (!domain) return;
            const [a, b] = domain;
            if (Math.abs(b - a) < 1e-12) return;
            const differsFromUnit = Math.abs(a) > 1e-9 || Math.abs(b - 1) > 1e-9;
            if (!differsFromUnit) return;
            if (paramMode === "native") return;
            let min = Infinity, max = -Infinity;
            for (const p of out) { if (p[axis] < min) min = p[axis]; if (p[axis] > max) max = p[axis]; }
            const looksNormalized = min >= -1e-4 && max <= 1 + 1e-4;
            const shouldMap = paramMode === "normalized" || (paramMode === "auto" && looksNormalized && !axisConverted[axis]);
            if (shouldMap) {
                for (const p of out) p[axis] = a + p[axis] * (b - a);
            }
        };
        mapAxis(0, desc.domainU);
        mapAxis(1, desc.domainV);
        return out;
    }

    /**
     * 按 SENSE 方向拼接多段二维参数曲线采样，自动去除相邻重复端点；不连续时返回 `null`。
     * @param segmentPoints 各曲线段的二维采样点列表
     * @param segSenses 各段方向码（2 表示反向，其余保持原方向）
     */
    private joinLoopSegments2D(segmentPoints: Vec2[][], segSenses: number[]): LoopSourceSample | null {
        let loop: Vec2[] = [];
        for (let i = 0; i < segmentPoints.length; i++) {
            let pts = segmentPoints[i];
            if (segSenses[i] === 2) pts = pts.slice().reverse();
            if (pts.length === 0) continue;
            if (loop.length === 0) {
                loop = pts.map(p => [p[0], p[1]] as Vec2);
            } else {
                const last = loop[loop.length - 1];
                const d = Math.hypot(last[0] - pts[0][0], last[1] - pts[0][1]);
                if (d <= 1e-7 * Math.max(1, Math.abs(last[0]), Math.abs(last[1]))) loop.push(...pts.slice(1).map(p => [p[0], p[1]] as Vec2));
                else return null; // 边界段不连续
            }
        }
        if (loop.length < 3) return null;
        if (loop.length > 1) {
            const first = loop[0], last = loop[loop.length - 1];
            if (Math.hypot(first[0] - last[0], first[1] - last[1]) <= 1e-7 * Math.max(1, Math.abs(first[0]), Math.abs(first[1]))) {
                loop.pop();
                return { points: loop, closed: true };
            }
        }
        return { points: loop, closed: false };
    }

    /**
     * 按 SENSE 与段闭合状态拼接多段三维边界曲线，返回合并环与闭合状态；不连续时返回 `null`。
     * @param segmentPoints 各曲线段的三维采样点列表
     * @param segSenses 各段方向码（2 表示反向）
     * @param segClosed 可选：各段自身是否闭合
     */
    private joinLoopSegments3D(segmentPoints: Vec3[][], segSenses: number[], segClosed: boolean[] = []): { 
        /** 拼接后的三维环点列表。 */
        points: Vec3[]; 
        /** 拼接结果是否构成闭合环。 */
        closed: boolean } | null {
        let loop: Vec3[] = [];
        for (let i = 0; i < segmentPoints.length; i++) {
            let pts = segmentPoints[i];
            if (segSenses[i] === 2) pts = pts.slice().reverse();
            if (pts.length === 0) continue;
            if (loop.length === 0) {
                loop = pts.map(p => [p[0], p[1], p[2]] as Vec3);
            } else {
                const last = loop[loop.length - 1];
                const tol = 1e-6 * Math.max(1, Math.abs(last[0]), Math.abs(last[1]), Math.abs(last[2]));
                if (distance3(last, pts[0]) <= tol) loop.push(...pts.slice(1).map(p => [p[0], p[1], p[2]] as Vec3));
                else return null;
            }
        }
        if (loop.length < 2) return null;
        const first = loop[0], last = loop[loop.length - 1];
        if (distance3(first, last) <= 1e-6 * Math.max(1, Math.abs(first[0]), Math.abs(first[1]), Math.abs(first[2]))) {
            loop.pop();
            return { points: loop, closed: true };
        }
        if (segClosed.length === 1 && segClosed[0]) return { points: loop, closed: true };
        return { points: loop, closed: false };
    }

    /**
     * 把裁剪环源采样到曲面参数空间：优先拼接完整 pcurve 集合；若缺失则用三维边界点反求或投影到曲面，得到 UV 环。
     * @param source 141/142/508 对应的裁剪环源
     * @param desc 目标曲面的统一描述
     * @param invSurfaceMatrix 可选的曲面自身矩阵逆矩阵（用于三维点反求）
     */
    private sampleLoopSourceUV(source: TrimLoopSource, desc: SurfaceDescriptor, invSurfaceMatrix: Float32Array | null): LoopSourceSample | null {
        // 1) pcurve 路径：每个边段的 PSCPT/BPTR 集合按顺序拼接；集合已按最终修剪方向排列，SENSE 不参与反转
        if (source.segments.length > 0 && source.segments.every(seg => seg.bptrs.some(ptr => ptr !== 0))) {
            const segSamples: LoopSourceSample[] = [];
            let ok = true;
            for (const seg of source.segments) {
                const sample = this.samplePcurveSet(seg.bptrs, 0);
                if (!sample || sample.points.length === 0) { ok = false; break; }
                segSamples.push(sample);
            }
            if (ok) {
                if (segSamples.length === 1) {
                    const s = segSamples[0];
                    return { points: this.adaptPcurveLoop(s.points, desc), closed: s.closed };
                }
                const joined = this.joinLoopSegments2D(segSamples.map(s => s.points), segSamples.map(() => 1));
                if (joined) return { points: this.adaptPcurveLoop(joined.points, desc), closed: joined.closed };
            }
        }
        // 2) 模型曲线路径（3D CRVPT 按 SENSE 反转）
        const segPts3: Vec3[][] = [];
        const segSenses: number[] = [];
        const segClosedFlags: boolean[] = [];
        for (const seg of source.segments) {
            if (seg.cptr === 0) return null;
            const sample = this.sampleModelCurve(seg.cptr, null, 0);
            if (!sample || sample.points.length === 0) return null;
            segPts3.push(sample.points);
            segSenses.push(seg.sense);
            segClosedFlags.push(sample.closed);
        }
        const loop3 = this.joinLoopSegments3D(segPts3, segSenses, segClosedFlags);
        if (!loop3) return null;

        const uvPts: Vec2[] = [];
        let prevU: number | null = null;
        let prevV: number | null = null;
        let prevHint: [number, number] | undefined;
        const hasInvert = typeof desc.invertPoint === "function";
        const numericDomain = desc.domainU && desc.domainV
            ? { u0: desc.domainU[0], u1: desc.domainU[1], v0: desc.domainV[0], v1: desc.domainV[1] }
            : null;
        if (!hasInvert && !numericDomain) return null;
        for (const p0 of loop3.points) {
            const p = invSurfaceMatrix && !isIdentityMat(invSurfaceMatrix) ? applyMat4Point(invSurfaceMatrix, p0) : p0;
            let res: [number, number] | null;
            if (desc.invertPoint) {
                res = desc.invertPoint(p, prevHint);
            } else {
                res = invertParamSurfaceNumerically((u, v) => desc.evalPoint(u, v), numericDomain!, p, prevHint);
            }
            if (!res || !Number.isFinite(res[0]) || !Number.isFinite(res[1])) return null;
            let u = res[0], v = res[1];
            if (prevU !== null && desc.periodicU && desc.periodU) {
                while (u - prevU > desc.periodU * 0.5) u -= desc.periodU;
                while (prevU - u > desc.periodU * 0.5) u += desc.periodU;
            }
            if (prevV !== null && desc.periodicV && desc.periodV) {
                while (v - prevV > desc.periodV * 0.5) v -= desc.periodV;
                while (prevV - v > desc.periodV * 0.5) v += desc.periodV;
            }
            prevU = u; prevV = v;
            prevHint = [u, v];
            uvPts.push([u, v]);
        }
        const uvClosed = loop3.closed || (uvPts.length > 2 && Math.hypot(uvPts[0][0] - uvPts[uvPts.length - 1][0], uvPts[0][1] - uvPts[uvPts.length - 1][1]) <= 1e-6);
        if (uvClosed && uvPts.length > 2) {
            const first = uvPts[0], last = uvPts[uvPts.length - 1];
            if (Math.hypot(first[0] - last[0], first[1] - last[1]) <= 1e-6) uvPts.pop();
        }
        return { points: uvPts, closed: uvClosed };
    }

    /**
     * 规范化二维裁剪环：移除非有限点、连续重复点与近似重复点，可选闭合去重并检查有效顶点数；失败返回 `null`。
     * @param points 原始二维环点列
     * @param context 实体或几何诊断上下文
     * @param label 用于错误信息的环标签
     * @param closed 是否按闭合环处理
     */
    private normalizeLoopPoints2D(points: Vec2[], context: string, label: string, closed = false): Vec2[] | null {
        const out: Vec2[] = [];
        for (const p of points) {
            if (out.length === 0 || Math.hypot(out[out.length - 1][0] - p[0], out[out.length - 1][1] - p[1]) > 1e-12) out.push([p[0], p[1]] as Vec2);
        }
        if (out.length > 1) {
            const first = out[0], last = out[out.length - 1];
            const d = Math.hypot(first[0] - last[0], first[1] - last[1]);
            if (d <= 1e-7 * Math.max(1, Math.abs(first[0]), Math.abs(first[1]))) out.pop();
            else if (!closed) {
                // 规范要求闭合：真实缺口按直线闭合并记录 limitation
                this.limit(`${context}: ${label}在参数空间未严格闭合（缺口 ${d}），已按直线闭合。`);
            }
        }
        if (out.length < 3) return null;
        return out;
    }

    /**
     * 从二维环列表中按有符号面积选出最大外环，并判断其余环是否为外环内部孔洞，返回分类结果。
     * @param loops 待分类的二维环点列列表
     */
    private classifyLoops2D(loops: Vec2[][]): { 
        /** 选出的外环二维点列；没有外环时为 `null`。 */
        outer: Vec2[] | null; 
        /** 被分类为孔洞的二维环列表。 */
        holes: Vec2[][]; 
        /** 外环在输入环列表中的下标（`-1` 表示未找到）。 */
        outerIndex: number; 
        /** 被判定为孔洞的环在输入环列表中的下标列表。 */
        holeIndices: number[] } {
        if (loops.length === 0) return { outer: null, holes: [], outerIndex: -1, holeIndices: [] };
        let best = 0;
        let bestArea = -1;
        for (let i = 0; i < loops.length; i++) {
            const a = Math.abs(signedArea2D(loops[i]));
            if (a > bestArea) { bestArea = a; best = i; }
        }
        const outer = loops[best];
        const holes: Vec2[][] = [];
        const holeIndices: number[] = [];
        for (let i = 0; i < loops.length; i++) {
            if (i === best) continue;
            // 仅当该环位于外环内部时作为孔洞；否则忽略（无法由单一外环裁剪表达）
            let insideCount = 0;
            const sampleCount = Math.min(loops[i].length, 16);
            for (let k = 0; k < sampleCount; k++) {
                const pt = loops[i][Math.floor(k * loops[i].length / sampleCount)];
                if (pointInPolygon2D(pt[0], pt[1], outer)) insideCount++;
            }
            if (insideCount > 0) {
                holes.push(loops[i]);
                holeIndices.push(i);
            }
        }
        return { outer, holes, outerIndex: best, holeIndices };
    }

    /**
     * 处理 143/144 修剪曲面：解析底面曲面及外环/孔洞，构造放置变换与网格求值器，优先做参数域裁剪并在失败时回退边界线框。
     * @param part 正在收集几何的构建部分
     * @param entity 143 或 144 修剪曲面实体
     * @param total 当前实体的完整行向量变换矩阵
     * @param surfaceDe 底层曲面 DE 序号
     * @param outerSource 外边界裁剪环源
     * @param innerSources 内部孔洞裁剪环源列表
     * @param outerFromLargest 外环是否由最大环自动选出
     */
    private processTrimmedSurface(
        part: BuildPart,
        entity: IGESEntity,
        total: Float32Array,
        surfaceDe: number,
        outerSource: TrimLoopSource | null,
        innerSources: TrimLoopSource[],
        outerFromLargest: boolean
    ): void {
        const c = entityContext(entity);
        const surfaceEntity = this.requireEntity(surfaceDe, c);
        const surfType = surfaceEntity.type;
        const surfOwn = this.getOwnMatrix(surfaceDe);
        const surfTotal = multiplyRowMat4(surfOwn, total);
        let desc: SurfaceDescriptor | null = null;
        let descError: string | null = null;
        try {
            desc = this.getSurfaceDescriptor(surfaceDe);
        } catch (error) {
            descError = error instanceof Error ? error.message : String(error);
        }

        const wireframeFallback = 
            /**
             * 在修剪面处理失败时记录限制原因，并尝试用可用边界曲线输出线框回退。
             * @param reason 裁剪失败的原因说明
             */
            (reason: string): void => {
            this.limit(`${c}: ${reason}；已保留可采样的边界线框（模型曲线或 pcurve 映射）。`);
            resolvedDesc = resolvedDesc ?? desc;
            const allSources = outerSource ? [outerSource, ...innerSources] : innerSources;
            let emitted = 0;
            for (const src of allSources) {
                for (const seg of src.segments) {
                    let pts: Vec3[] | null = null;
                    let closed = false;
                    if (seg.cptr !== 0) {
                        try {
                            const sample = this.sampleModelCurve(seg.cptr, total, 0);
                            if (sample && sample.points.length >= 2) {
                                pts = seg.sense === 2 ? sample.points.slice().reverse() : sample.points;
                                closed = sample.closed;
                            }
                        } catch { pts = null; }
                    }
                    if (!pts && seg.bptrs.length > 0 && resolvedDesc) {
                        try {
                            const ps = this.samplePcurveSet(seg.bptrs, 0);
                            if (ps && ps.points.length >= 2) {
                                const adapted = this.adaptPcurveLoop(ps.points, resolvedDesc);
                                const evalLocal = resolvedDesc.evalPoint;
                                pts = adapted.map(([u, v]) => applyMat4Point(surfTotal, evalLocal(u, v)));
                                closed = ps.closed;
                            }
                        } catch { pts = null; }
                    }
                    if (pts && pts.length >= 2) {
                        this.emitPolyline(part, pts, closed, c);
                        emitted++;
                    }
                }
            }
            if (emitted === 0) this.limit(`${c}: 裁剪边界没有可采样的模型曲线或可映射的 pcurve，无法输出线框。`);
        };
        let resolvedDesc: SurfaceDescriptor | null = null;
        if (!desc) {
            wireframeFallback(`底层曲面类型 ${surfType} 描述失败（${descError ?? "未知错误"}）`);
            return;
        }
        resolvedDesc = desc;
        const invSurfOwn = isIdentityMat(surfOwn) ? null : tryInvertMat4(surfOwn);
        if (!isIdentityMat(surfOwn) && !invSurfOwn) {
            wireframeFallback("底层曲面的变换矩阵不可逆，无法反求裁剪边界");
            return;
        }
        const descriptor = desc;
        const sampleSource = 
            /**
             * 使用当前曲面描述符与逆矩阵采样一个裁剪环源。
             * @param src 待采样的裁剪环源
             */
            (src: TrimLoopSource): LoopSourceSample | null =>
            this.sampleLoopSourceUV(src, descriptor, invSurfOwn);

        let outer: Vec2[] | null = null;
        let holes: Vec2[][] = [];
        let outerSample: LoopSourceSample | null = null;
        if (outerFromLargest) {
            const srcs = [...innerSources, ...(outerSource ? [outerSource] : [])];
            const allSamples: LoopSourceSample[] = [];
            for (const src of srcs) {
                const s = sampleSource(src);
                if (s && s.points.length >= 3) allSamples.push(s);
                else this.limit(`${c}: 一个 143 边界环无法解析为曲面参数域环，已忽略。`);
            }
            const normalizedAll = allSamples
                .map(s => this.normalizeLoopPoints2D(s.points, c, "边界环", s.closed) ?? [])
                .filter(p => p.length >= 3);
            const classified = this.classifyLoops2D(normalizedAll);
            outer = classified.outer;
            holes = classified.holes;
            if (!outer) { wireframeFallback("143 的 141 边界无法解析为有效的参数域环"); return; }
        } else {
            if (outerSource) {
                outerSample = sampleSource(outerSource);
                if (!outerSample || outerSample.points.length < 3) {
                    wireframeFallback("无法将 144/143 外边界解析为曲面参数域 (u,v) 环");
                    return;
                }
                outer = this.normalizeLoopPoints2D(outerSample.points, c, "外边界环", outerSample.closed);
                if (!outer) { wireframeFallback("外边界环退化为少于 3 个点"); return; }
            }
            let anyHoleFailed = false;
            for (const src of innerSources) {
                const hs = sampleSource(src);
                if (hs && hs.points.length >= 3) {
                    const norm = this.normalizeLoopPoints2D(hs.points, c, "孔洞边界环", hs.closed);
                    if (norm) holes.push(norm); else anyHoleFailed = true;
                } else anyHoleFailed = true;
            }
            if (anyHoleFailed) this.limit(`${c}: 部分内边界环无法解析到曲面参数域，已忽略对应孔洞。`);
        }

        // 平面底层（190/108）：参数域平面投影后直接 earcut 三角化（无离散限制）
        if (surfType === 190 || surfType === 108) {
            const frameLocal = this.getPlaneFrame(surfaceDe);
            const placedOrigin = applyMat4Point(surfOwn, frameLocal.origin);
            const placedX = normalizeVec3(applyLinear(surfOwn, frameLocal.xAxis)) ?? frameLocal.xAxis;
            const placedN = normalizeVec3(applyLinear(surfOwn, frameLocal.normal)) ?? frameLocal.normal;
            const placedY = normalizeVec3(vecCross(placedN, placedX)) ?? frameLocal.yAxis;
            const uvToDef = 
                /**
                 * 将局部 `(u,v)` 坐标按已放置曲面的框架映射到目标三维坐标。
                 * @param u 局部 u 坐标
                 * @param v 局部 v 坐标
                 */
                (u: number, v: number): Vec3 => [
                placedOrigin[0] + u * placedX[0] + v * placedY[0],
                placedOrigin[1] + u * placedX[1] + v * placedY[1],
                placedOrigin[2] + u * placedX[2] + v * placedY[2]
            ];
            const material = this.resolveColor(entity.de) ?? this.resolveColor(surfaceEntity.de);
            if (!outer) {
                const autoE = Math.max(1, Math.abs(this.file.global.approximateMaximumCoordinate) || 0, 1);
                const explicitExtent = this.explicitDisplayExtent();
                const explicitDomain = this.options.domain;
                if (explicitExtent !== null || explicitDomain) {
                    const E = explicitExtent ?? autoE;
                    let uRange: [number, number] = [-E, E];
                    let vRange: [number, number] = [-E, E];
                    if (explicitDomain?.u) uRange = [explicitDomain.u[0], explicitDomain.u[1]];
                    if (explicitDomain?.v) vRange = [explicitDomain.v[0], explicitDomain.v[1]];
                    outer = [[uRange[0], vRange[0]], [uRange[1], vRange[0]], [uRange[1], vRange[1]], [uRange[0], vRange[1]]];
                    this.displayConventions.unboundedSurfaces++;
                    this.displayConventions.explicit++;
                    this.displayConventions.extent = Math.max(this.displayConventions.extent, Math.abs(E));
                } else if (holes.length === 0) {
                    const E = autoE;
                    outer = [[-E, -E], [E, -E], [E, E], [-E, E]];
                    this.limit(`${c}: 平面底层（${surfType}）144 N1=0 无有限自然参数域，按自动显示范围 [${-E}, ${E}] 生成平面面片（可用 options.unboundedExtent/displaySize/domain 显式指定）。`);
                    this.displayConventions.unboundedSurfaces++;
                    this.displayConventions.automatic++;
                    this.displayConventions.extent = Math.max(this.displayConventions.extent, E);
                } else {
                    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
                    for (const h of holes) for (const p of h) {
                        if (p[0] < minU) minU = p[0]; if (p[0] > maxU) maxU = p[0];
                        if (p[1] < minV) minV = p[1]; if (p[1] > maxV) maxV = p[1];
                    }
                    const marginU = Math.max(1e-3, (maxU - minU) * 0.5);
                    const marginV = Math.max(1e-3, (maxV - minV) * 0.5);
                    outer = [[minU - marginU, minV - marginV], [maxU + marginU, minV - marginV], [maxU + marginU, maxV + marginV], [minU - marginU, maxV + marginV]];
                    this.limit(`${c}: 平面底层（${surfType}）144 N1=0 无有限自然参数域，按孔洞包围盒扩展取有限显示域生成平面面片（可用 options.domain 显式指定）。`);
                    this.displayConventions.unboundedSurfaces++;
                    this.displayConventions.automatic++;
                }
            }
            const outer3 = outer.map(([u, v]) => uvToDef(u, v));
            const holes3 = holes.map(h => h.map(([u, v]) => uvToDef(u, v)));
            const triCount = this.emitPlanarPolygon(part, outer3, holes3, total, material, c, entity.de.label || undefined);
            if (triCount === null) {
                wireframeFallback("平面裁剪多边形三角化失败（可能自相交、边界不共面或孔洞超限）");
            }
            return;
        }

        // 周期性 u 环平移：尽量把环移入 [0, period) 附近
        const shiftLoopU = 
            /**
             * 对具有 u 周期性的参数环按最近周期平移，使 u 值落回曲面自然参数域附近。
             * @param loop 待平移的二维参数环点列
             */
            (loop: Vec2[]): Vec2[] => {
            if (!descriptor.periodicU || !descriptor.periodU) return loop;
            let minU = Infinity;
            for (const p of loop) if (p[0] < minU) minU = p[0];
            const period = descriptor.periodU;
            const base = descriptor.domainU ? descriptor.domainU[0] : 0;
            const k = Math.round((base - minU) / period);
            if (k === 0) return loop;
            return loop.map(p => [p[0] + k * period, p[1]] as Vec2);
        };
        if (holes.length > 0) holes = holes.map(shiftLoopU);
        if (outer && descriptor.periodicU) outer = shiftLoopU(outer);

        const naturalDomain: [number, number, number, number] | null = descriptor.domainU && descriptor.domainV
            ? [descriptor.domainU[0], descriptor.domainU[1], descriptor.domainV[0], descriptor.domainV[1]]
            : null;
        const defaultSteps = 
            /**
             * 按曲面类型与裁剪设置计算默认的 u/v 网格步数。
             */
            (): [number, number] => {
            if (surfType === 128) return defaultSurfaceSteps(this.getNurbsSurface(surfaceDe), false);
            if (surfType === 114) {
                const s = this.getSplineSurface114(surfaceDe);
                return [Math.round(clamp(Math.max(16, 4 * s.segmentsU), 16, 48)), Math.round(clamp(Math.max(16, 4 * s.segmentsV), 16, 48))];
            }
            if (surfType === 192) return [32, 32];
            if (surfType === 196 || surfType === 198) return [24, surfType === 196 ? 12 : 16];
            return [24, 24];
        };
        const emitUntrimmed = 
            /**
             * 按给定有限显示域发射未裁剪曲面网格，返回生成的三角面数。
             * @param dom 显示域 `[u0,u1,v0,v1]`
             * @param trimmedFlag 是否在裁剪路径中调用
             */
            (dom: [number, number, number, number], trimmedFlag: boolean): number => {
            const [stepsU, stepsV] = defaultSteps();
            const evaluator = this.makeGridEvaluator((u, v) => descriptor.evalPoint(u, v), surfTotal, dom, descriptor.evalDerivatives);
            const material = this.resolveColor(entity.de) ?? this.resolveColor(surfaceEntity.de);
            const tris = this.emitUntrimmedGrid(part, evaluator, dom, stepsU, stepsV, material, c, false);
            this.recordSurfaceSample({
                de: surfaceDe, type: surfType, degree: descriptor.degree,
                controlPoints: descriptor.controlPoints, grid: [stepsU, stepsV], trimmed: trimmedFlag
            });
            if (tris === 0) this.limit(`${c}: 裁剪曲面未生成三角形。`);
            return tris;
        };

        if (!outer) {
            // 144 N1=0：外边界 = 完整底层曲面
            if (!naturalDomain) {
                // 无界自然参数（平面/圆柱/圆锥）：按孔洞包围盒或全局范围取有限显示域
                const autoE = Math.max(1, Math.abs(this.file.global.approximateMaximumCoordinate) || 0, 1);
                const explicit = this.explicitDisplayExtent() !== null || !!this.options.domain;
                let dom: [number, number, number, number] = [0, 0, 0, 0];
                if (explicit || holes.length === 0) {
                    const resolved = this.resolveUnboundedDomain(descriptor, autoE);
                    dom = resolved.domain;
                    if (!resolved.explicit) {
                        this.limit(`${c}: 无界解析曲面类型 ${surfType} 的 144 N1=0（完整无界参数域）按自动有限显示范围 [${dom.join(", ")}] 生成面片（可用 options.unboundedExtent/displaySize/domain 显式指定）。`);
                    }
                } else if (holes.length > 0) {
                    const allPts = holes.flat();
                    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
                    for (const p of allPts) {
                        if (p[0] < minU) minU = p[0]; if (p[0] > maxU) maxU = p[0];
                        if (p[1] < minV) minV = p[1]; if (p[1] > maxV) maxV = p[1];
                    }
                    if (descriptor.type === 192 || descriptor.type === 194) {
                        const period = descriptor.periodU ?? Math.PI * 2;
                        const marginV = Math.max(1e-3, (maxV - minV) * 0.5);
                        dom = [0, period, minV - marginV, maxV + marginV];
                    } else {
                        const marginU = Math.max(1e-3, (maxU - minU) * 0.5);
                        const marginV = Math.max(1e-3, (maxV - minV) * 0.5);
                        dom = [minU - marginU, maxU + marginU, minV - marginV, maxV + marginV];
                    }
                    this.displayConventions.unboundedSurfaces++;
                    this.displayConventions.automatic++;
                }
                const [stepsU, stepsV] = defaultSteps();
                const evaluator = this.makeGridEvaluator((u, v) => descriptor.evalPoint(u, v), surfTotal, dom, descriptor.evalDerivatives);
                const material = this.resolveColor(entity.de) ?? this.resolveColor(surfaceEntity.de);
                if (holes.length === 0) {
                    const tris = this.emitUntrimmedGrid(part, evaluator, dom, stepsU, stepsV, material, c, false);
                    this.recordSurfaceSample({ de: surfaceDe, type: surfType, degree: descriptor.degree, controlPoints: descriptor.controlPoints, grid: [stepsU, stepsV], trimmed: false });
                    if (tris === 0) this.limit(`${c}: 无界解析曲面未生成三角形。`);
                    return;
                }
                outer = [[dom[0], dom[2]], [dom[1], dom[2]], [dom[1], dom[3]], [dom[0], dom[3]]];
                holes = holes.map(loop => {
                    let minU = Infinity;
                    for (const p of loop) if (p[0] < minU) minU = p[0];
                    const k = Math.round((dom[0] - minU) / (descriptor.periodU ?? Math.PI * 2));
                    if (descriptor.periodicU && k !== 0) return loop.map(p => [p[0] + k * (descriptor.periodU ?? Math.PI * 2), p[1]] as Vec2);
                    return loop;
                });
                const stats = this.emitUVTriangulatedPatch(part, evaluator, dom, outer, holes, material, c, false);
                this.recordSurfaceSample({ de: surfaceDe, type: surfType, degree: descriptor.degree, controlPoints: descriptor.controlPoints, grid: [stepsU, stepsV], trimmed: stats.trimmed });
                if (!explicit) this.limit(`${c}: 无界解析曲面类型 ${surfType} 的 144 N1=0 使用自动有限显示域减孔洞。`);
                if (stats.triangles === 0) wireframeFallback("裁剪后未剩余任何三角形");
                return;
            }
            if (holes.length === 0) {
                emitUntrimmed(naturalDomain, false);
                return;
            }
            outer = [
                [naturalDomain[0], naturalDomain[2]],
                [naturalDomain[1], naturalDomain[2]],
                [naturalDomain[1], naturalDomain[3]],
                [naturalDomain[0], naturalDomain[3]]
            ];
        }

        if (!naturalDomain || surfType === 192 || surfType === 194 || surfType === 196 || surfType === 198) {
            // 解析曲面/平面：以裁剪环 bbox 为参数域（保留边距），避免与自然周期域起点不一致
            let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
            for (const p of outer) {
                if (p[0] < minU) minU = p[0]; if (p[0] > maxU) maxU = p[0];
                if (p[1] < minV) minV = p[1]; if (p[1] > maxV) maxV = p[1];
            }
            for (const h of holes) {
                for (const p of h) {
                    if (p[0] < minU) minU = p[0]; if (p[0] > maxU) maxU = p[0];
                    if (p[1] < minV) minV = p[1]; if (p[1] > maxV) maxV = p[1];
                }
            }
            if (!(maxU > minU) || !(maxV > minV)) { wireframeFallback("解析曲面裁剪参数域退化"); return; }
            const marginU = Math.max(1e-6, (maxU - minU) * 1e-3);
            const marginV = Math.max(1e-6, (maxV - minV) * 1e-3);
            const dom: [number, number, number, number] = [minU - marginU, maxU + marginU, minV - marginV, maxV + marginV];
            if (holes.length === 0 && isDomainEquivalentLoop(outer, dom[0], dom[2], dom[1], dom[3])) {
                emitUntrimmed(dom, true);
                return;
            }
            const [stepsU, stepsV] = defaultSteps();
            const evaluator = this.makeGridEvaluator((u, v) => descriptor.evalPoint(u, v), surfTotal, dom, descriptor.evalDerivatives);
            const material = this.resolveColor(entity.de) ?? this.resolveColor(surfaceEntity.de);
            const stats = this.emitUVTriangulatedPatch(part, evaluator, dom, outer, holes, material, c, false);
            this.recordSurfaceSample({ de: surfaceDe, type: surfType, degree: descriptor.degree, controlPoints: descriptor.controlPoints, grid: [stepsU, stepsV], trimmed: stats.trimmed });
            if (stats.triangles === 0) wireframeFallback("裁剪后未剩余任何三角形");
            return;
        }

        const dom: [number, number, number, number] = naturalDomain;
        if (holes.length === 0 && isDomainEquivalentLoop(outer, dom[0], dom[2], dom[1], dom[3])) {
            // 外环与完整参数域等价且无孔洞：直接常规规则网格（与未裁剪一致，trimmed=true，无裁剪 limitation）
            emitUntrimmed(dom, true);
            return;
        }
        const [stepsU, stepsV] = defaultSteps();
        const evaluator = this.makeGridEvaluator((u, v) => descriptor.evalPoint(u, v), surfTotal, dom, descriptor.evalDerivatives);
        const material = this.resolveColor(entity.de) ?? this.resolveColor(surfaceEntity.de);
        const stats = this.emitUVTriangulatedPatch(part, evaluator, dom, outer, holes, material, c, false);
        this.recordSurfaceSample({ de: surfaceDe, type: surfType, degree: descriptor.degree, controlPoints: descriptor.controlPoints, grid: [stepsU, stepsV], trimmed: stats.trimmed });
        if (stats.triangles === 0) wireframeFallback("裁剪后未剩余任何三角形");
    }

    /**
     * 发射 144 修剪曲面实体：校验 Form 0，读取外边界与孔洞 142 指针并进入统一参数域裁剪流程。
     * @param part 正在收集几何的构建部分
     * @param entity 144 修剪曲面实体
     * @param total 当前实体的完整行向量变换矩阵
     */
    emitTrimmed144(part: BuildPart, entity: IGESEntity, total: Float32Array): void {
        const c = entityContext(entity);
        if (entity.form !== 0) {
            this.limitOnce(`144-form-${entity.form}`, `${c}: 不支持的 144 form ${entity.form}，已跳过。`);
            return;
        }
        const p = entity.params;
        const pts = readPointer(p, 0, c, "PTS");
        const n1 = readInt(p, 1, c, "N1");
        const n2 = readInt(p, 2, c, "N2");
        const pto = readPointer(p, 3, c, "PTO");
        if (pts === 0) throw new Error(`${c}: 144 缺少底层曲面指针 PTS。`);
        if (n2 < 0 || n2 > 10_000) throw new Error(`${c}: 144 内边界数量 N2=${n2} 非法。`);
        const nv = 4 + n2;
        if (p.length < nv) throw new Error(`${c}: 144 参数不足（N2=${n2} 需要 ${nv} 个主参数，实际 ${p.length} 个）。`);
        const innerPtrs: number[] = [];
        for (let i = 0; i < n2; i++) innerPtrs.push(readPointer(p, 4 + i, c, `PTI(${i + 1})`));
        parseTrailingGroups(entity, nv, this.log);
        const surfaceEntity = this.requireEntity(pts, c);
        // 校验 142 的 SPTR 与 144 PTS 一致性
        const checkHolder = 
            /**
             * 校验并读取一个 142 裁剪边界指针，返回对应的裁剪环源。
             * @param ptr 142 实体的 DE 指针
             * @param label 用于错误信息的字段标签
             */
            (ptr: number, label: string): TrimLoopSource => {
            if (ptr === 0) throw new Error(`${c}: ${label} 指针为 0。`);
            const src = this.getTrimLoopFrom142(ptr);
            const holder = this.file.entities.get(ptr)!;
            const sptr = readPointer(holder.params, 1, entityContext(holder), "SPTR");
            if (sptr !== 0 && sptr !== pts) {
                this.warnOnce(`142-sptr-${ptr}`, `${entityContext(holder)}: SPTR #${sptr} 与所属 144 的 PTS #${pts} 不一致（按 PTS 处理）。`);
            }
            return src;
        };
        let outer: TrimLoopSource | null = null;
        if (n1 !== 0) {
            if (pto !== 0) outer = checkHolder(pto, "PTO");
            else if (surfaceEntity.type === 128 || surfaceEntity.type === 190) {
                // N1=1 但 PTO=0：按无外边界处理（完整参数域）并告警
                this.warnOnce(`144-pto0-${entity.de.seq}`, `${c}: N1=1 但 PTO=0，按完整曲面参数域处理。`);
            }
        } else if (pto !== 0) {
            this.warnOnce(`144-n10-${entity.de.seq}`, `${c}: N1=0 但 PTO=${pto} 非零，仍按完整曲面参数域处理（忽略 PTO）。`);
        }
        const inner: TrimLoopSource[] = [];
        for (let i = 0; i < innerPtrs.length; i++) {
            if (innerPtrs[i] === 0) continue;
            inner.push(checkHolder(innerPtrs[i], `PTI(${i + 1})`));
        }
        this.processTrimmedSurface(part, entity, total, pts, outer, inner, false);
    }

    /**
     * 发射 143 有界曲面实体：校验 Form 0，读取底层曲面与边界指针并进入统一参数域裁剪流程。
     * @param part 正在收集几何的构建部分
     * @param entity 143 有界曲面实体
     * @param total 当前实体的完整行向量变换矩阵
     */
    emitBounded143(part: BuildPart, entity: IGESEntity, total: Float32Array): void {
        const c = entityContext(entity);
        if (entity.form !== 0) {
            this.limitOnce(`143-form-${entity.form}`, `${c}: 不支持的 143 form ${entity.form}，已跳过。`);
            return;
        }
        const p = entity.params;
        readInt(p, 0, c, "TYPE");
        const sptr = readPointer(p, 1, c, "SPTR");
        const n = readInt(p, 2, c, "N");
        if (sptr === 0) throw new Error(`${c}: 143 缺少底层曲面指针 SPTR。`);
        if (n < 1) {
            this.limitOnce(`143-empty-${entity.de.seq}`, `${c}: 143 边界数量 N=${n}（规范要求 > 0），未生成面片。`);
            return;
        }
        const nv = 3 + n;
        if (p.length < nv) throw new Error(`${c}: 143 参数不足（N=${n} 需要 ${nv} 个主参数，实际 ${p.length} 个）。`);
        const bdpt: number[] = [];
        for (let i = 0; i < n; i++) bdpt.push(readPointer(p, 3 + i, c, `BDPT(${i + 1})`));
        parseTrailingGroups(entity, nv, this.log);
        const sources: TrimLoopSource[] = [];
        for (let i = 0; i < bdpt.length; i++) {
            if (bdpt[i] === 0) continue;
            sources.push(this.getTrimLoopFrom141(bdpt[i]));
        }
        if (sources.length === 0) {
            this.limit(`${c}: 143 没有有效的 141 边界，未生成面片。`);
            return;
        }
        // 143 无显式外环概念：把首个作为外边界候选，其余作为孔洞候选，并在处理器内按最大面积重分类。
        this.processTrimmedSurface(part, entity, total, sptr, sources[0], sources.slice(1), true);
    }

    // -----------------------------------------------------------------------
    // 308 / 408 子图定义与实例
    // -----------------------------------------------------------------------

    /**
     * 展开 408 子图实例：读取 308 定义成员、叠加实例与父级变换并递归发射成员几何（含深度保护与定义消费标记）。
     * @param part 正在收集几何的构建部分
     * @param instDe 408 子图实例实体的奇数 DE 序号
     * @param parentPlacement 可选的父级放置矩阵
     * @param depth 子图嵌套深度
     */
    emitSubfigureInstance(part: BuildPart, instDe: number, parentPlacement: Float32Array | null, depth: number): void {
        if (depth > MAX_SUBFIGURE_DEPTH) {
            throw new Error(`IGES: 408 子图实例嵌套超过 ${MAX_SUBFIGURE_DEPTH} 层（DE #${instDe}）。`);
        }
        const entity = this.requireType(instDe, 408, `展开 408 子图实例 DE #${instDe}`);
        const c = entityContext(entity);
        if (entity.form !== 0) {
            this.limitOnce(`408-form-${entity.form}`, `${c}: 不支持的 408 form ${entity.form}，已跳过。`);
            return;
        }
        const p = entity.params;
        const defPtr = readPointer(p, 0, c, "DE(308)");
        const tx = readReal(p, 1, c, "X");
        const ty = readReal(p, 2, c, "Y");
        const tz = readReal(p, 3, c, "Z");
        const scale = p.length > 4 && p[4].kind !== "empty" ? readReal(p, 4, c, "SCALE") : 1.0;
        parseTrailingGroups(entity, 5, this.log);
        if (defPtr === 0) throw new Error(`${c}: 408 缺少子图定义指针。`);
        if (!(scale > 0)) throw new Error(`${c}: 408 缩放系数 SCALE=${scale} 非法（必须为正数）。`);
        const defEntity = this.requireEntity(defPtr, c);
        if (defEntity.type !== 308 || defEntity.form !== 0) {
            this.limitOnce(`408-deftype-${defPtr}`, `${c}: 子图定义指针 #${defPtr} 指向类型 ${defEntity.type}，期望 308 Form 0；已跳过。`);
            return;
        }
        const dc = entityContext(defEntity);
        const dp = defEntity.params;
        readInt(dp, 0, dc, "DEPTH");
        const defName = readString(dp, 1, dc, "NAME");
        const memberCount = readInt(dp, 2, dc, "N");
        if (memberCount < 0 || memberCount > 100_000) throw new Error(`${dc}: 子图成员数 N=${memberCount} 非法。`);
        const dnv = 3 + memberCount;
        if (dp.length < dnv) throw new Error(`${dc}: 308 参数不足（N=${memberCount} 需要 ${dnv} 个主参数，实际 ${dp.length} 个）。`);
        const members: number[] = [];
        for (let i = 0; i < memberCount; i++) members.push(readPointer(dp, 3 + i, dc, `成员[${i + 1}]`));
        parseTrailingGroups(defEntity, dnv, this.log);

        // 循环检测：沿当前激活的 308 定义集合
        const active = this.activeDefs;
        if (active.has(defPtr)) {
            throw new Error(`${dc}: 308 子图定义循环引用（DE #${defPtr} 已在展开栈中）。`);
        }
        active.add(defPtr);
        try {
            // 行向量放置：先缩放+平移（实例 X,Y,Z,SCALE），再实例 DE 变换（含 124 链），最后父实例放置
            const scaleTrans = new Float32Array([
                scale, 0, 0, 0,
                0, scale, 0, 0,
                0, 0, scale, 0,
                tx, ty, tz, 1
            ]);
            let placement = multiplyRowMat4(scaleTrans, this.getOwnMatrix(instDe));
            if (parentPlacement && !isIdentityMat(parentPlacement)) placement = multiplyRowMat4(placement, parentPlacement);
            this.subfigures.instancesExpanded++;
            for (let i = 0; i < members.length; i++) {
                const memberPtr = members[i];
                if (memberPtr === 0) continue;
                const member = this.tryEntity(memberPtr);
                if (!member) {
                    throw new Error(`${dc}: 第 ${i + 1} 个成员指针 #${memberPtr} 指向不存在的实体。`);
                }
                if (member.type === 408) {
                    this.emitSubfigureInstance(part, memberPtr, placement, depth + 1);
                } else if (member.type === 308) {
                    this.limitOnce(`308-nested-def-${memberPtr}`, `${dc}: 308 直接列出另一个 308 定义（#${memberPtr}），按规范应通过 408 引用，已跳过。`);
                } else {
                    this.emitEntityInto(part, memberPtr, placement, depth + 1);
                }
            }
        } finally {
            active.delete(defPtr);
        }
        void defName;
    }

    /** 当前 408 子图展开调用路径上的定义 DE 集合（用于检测循环引用）。 */
    private readonly activeDefs = new Set<number>();

    // -----------------------------------------------------------------------
    // 402 组关联（Form 1/7/14/15 仅为逻辑分组元数据，不赋予面/有界平面语义）
    // -----------------------------------------------------------------------

    /**
     * 解析并按 form 处理 402 关联性实体：记录分组、引用、显示、流程、尺寸等结构化元数据，并对分组、平面与单父级形式发射几何。
     * @param part 正在收集几何的构建部分
     * @param entity 402 关联性实体
     * @param total 当前实体的完整行向量变换矩阵
     */
    emitGroup402(part: BuildPart, entity: IGESEntity, total: Float32Array): void {
        const c = entityContext(entity);
        const form = entity.form;
        const p = entity.params;
        const record = 
            /**
             * 将当前 402 实体的 DE 序号、Form 与解析出的字段合并写入关联性记录。
             * @param data 该 form 解析出的关联性字段对象
             */
            (data: any): void => {
            this.pushAssociativityRecord({ de: entity.de.seq, form, ...data });
        };
        const countMetaGroup = 
            /**
             * 校验 402 主参数数量、解析尾部指针并累计关联性分组数量。
             * @param nv 该 402 form 的主参数数量
             */
            (nv: number): void => {
            if (p.length < nv) throw new Error(`${c}: 402 参数不足（需要 ${nv} 个主参数，实际 ${p.length} 个）。`);
            parseTrailingGroups(entity, nv, this.log);
            this.associativity.groupCount++;
        };
        switch (form) {
            case 1:
            case 7:
            case 14:
            case 15: {
                const n = readInt(p, 0, c, "N");
                if (n < 1 || n > 100_000) {
                    this.limitOnce(`402-n-${entity.de.seq}`, `${c}: 402 成员数 N=${n} 非法，已跳过。`);
                    return;
                }
                const nv = 1 + n;
                if (p.length < nv) throw new Error(`${c}: 402 参数不足（N=${n} 需要 ${nv} 个主参数，实际 ${p.length} 个）。`);
                const members: number[] = [];
                for (let i = 0; i < n; i++) members.push(readPointer(p, 1 + i, c, `成员[${i + 1}]`));
                countMetaGroup(nv);
                record({ kind: "group", ordered: form === 14 || form === 15, backPointers: form === 1 || form === 14, members });
                return;
            }
            case 16:
                this.emitPlanarAssoc402(part, entity, total);
                return;
            case 9:
                this.emitSingleParent402(part, entity, total);
                return;
            case 3: {
                const n1 = readInt(p, 0, c, "N1");
                const n2 = readInt(p, 1, c, "N2");
                if (n1 < 1 || n1 > 100_000 || n2 < 0 || n2 > 100_000) throw new Error(`${c}: 402/3 视图数 N1=${n1} 或实体数 N2=${n2} 非法。`);
                const nv = 2 + n1 + n2;
                if (p.length < nv) throw new Error(`${c}: 402/3 参数不足（需要 ${nv}，实际 ${p.length}）。`);
                const views: number[] = [];
                for (let i = 0; i < n1; i++) views.push(readPointer(p, 2 + i, c, `DEV(${i + 1})`));
                const entities: number[] = [];
                for (let i = 0; i < n2; i++) entities.push(readPointer(p, 2 + n1 + i, c, `DE(${i + 1})`));
                countMetaGroup(nv);
                record({ kind: "viewsVisible", views, entities });
                return;
            }
            case 4: {
                const n1 = readInt(p, 0, c, "N1");
                const n2 = readInt(p, 1, c, "N2");
                if (n1 < 1 || n1 > 100_000 || n2 < 0 || n2 > 100_000) throw new Error(`${c}: 402/4 块数 N1=${n1} 或实体数 N2=${n2} 非法。`);
                const nv = 2 + 5 * n1 + n2;
                if (p.length < nv) throw new Error(`${c}: 402/4 参数不足（需要 ${nv}，实际 ${p.length}）。`);
                const blocks: any[] = [];
                for (let i = 0; i < n1; i++) {
                    const b = 2 + 5 * i;
                    blocks.push({
                        view: readPointer(p, b, c, `DEV(${i + 1})`),
                        lineFont: readInt(p, b + 1, c, `LF(${i + 1})`),
                        lineFontDefinition: readPointer(p, b + 2, c, `DEF(${i + 1})`),
                        color: readInt(p, b + 3, c, `CN(${i + 1})`),
                        lineWeight: readInt(p, b + 4, c, `LW(${i + 1})`)
                    });
                }
                const entities: number[] = [];
                for (let i = 0; i < n2; i++) entities.push(readPointer(p, 2 + 5 * n1 + i, c, `DE(${i + 1})`));
                countMetaGroup(nv);
                record({ kind: "viewsVisibleDisplay", blocks, entities });
                return;
            }
            case 2:
            case 12: {
                const n = readInt(p, 0, c, "N");
                if (n < 1 || n > 100_000) throw new Error(`${c}: 402/${form} 条目数 N=${n} 非法。`);
                const nv = 1 + 2 * n;
                if (p.length < nv) throw new Error(`${c}: 402/${form} 参数不足。`);
                const entries: { 
                    /** 402 外部引用索引条目的符号名。 */
                    name: string; 
                    /** 该符号名对应的实体 DE 指针。 */
                    entity: number }[] = [];
                for (let i = 0; i < n; i++) {
                    entries.push({
                        name: readString(p, 1 + 2 * i, c, `符号名[${i + 1}]`),
                        entity: readPointer(p, 2 + 2 * i, c, `实体指针[${i + 1}]`)
                    });
                }
                countMetaGroup(nv);
                record({ kind: "externalReferenceIndex", legacy: form === 2, entries });
                return;
            }
            case 5: {
                const n = readInt(p, 0, c, "N");
                if (n < 1 || n > 100_000) throw new Error(`${c}: 402/5 标签放置数 N=${n} 非法。`);
                const nv = 1 + 7 * n;
                if (p.length < nv) throw new Error(`${c}: 402/5 参数不足。`);
                const labels: any[] = [];
                for (let i = 0; i < n; i++) {
                    const base = 1 + 7 * i;
                    labels.push({
                        view: readPointer(p, base, c, `DEV(${i + 1})`),
                        text: [readReal(p, base + 1, c, "XT"), readReal(p, base + 2, c, "YT"), readReal(p, base + 3, c, "ZT")],
                        leader: readPointer(p, base + 4, c, `DEARRW(${i + 1})`),
                        level: readInt(p, base + 5, c, "LLN"),
                        entity: readPointer(p, base + 6, c, `DE(${i + 1})`)
                    });
                }
                countMetaGroup(nv);
                record({ kind: "labelDisplay", labels });
                return;
            }
            case 6: {
                if (readInt(p, 0, c, "class1") !== 1) throw new Error(`${c}: 402/6 第 1 参数必须为 1。`);
                const n1 = readInt(p, 1, c, "N1");
                if (n1 < 0 || n1 > 100_000) throw new Error(`${c}: 402/6 N1=${n1} 非法。`);
                const nv = 3 + n1;
                if (p.length < nv) throw new Error(`${c}: 402/6 参数不足。`);
                const view = readPointer(p, 2, c, "VIEW");
                const entities: number[] = [];
                for (let i = 0; i < n1; i++) entities.push(readPointer(p, 3 + i, c, `可见实体[${i + 1}]`));
                countMetaGroup(nv);
                record({ kind: "viewList", legacy: true, view, entities });
                return;
            }
            case 8: {
                const ns = readInt(p, 0, c, "NS");
                const n1 = readInt(p, 1, c, "N1");
                const n2 = readInt(p, 2, c, "N2");
                const n3 = readInt(p, 3, c, "N3");
                for (const [label, v] of [["NS", ns], ["N1", n1], ["N2", n2], ["N3", n3]] as [string, number][]) {
                    if (v < 0 || v > 100_000) throw new Error(`${c}: 402/8 ${label}=${v} 非法。`);
                }
                const nv = 4 + ns + n1 + n2 + n3;
                if (p.length < nv) throw new Error(`${c}: 402/8 参数不足（需要 ${nv}，实际 ${p.length}）。`);
                let idx = 4;
                const signalNames: string[] = [];
                for (let i = 0; i < ns; i++) signalNames.push(readString(p, idx++, c, `SIG(${i + 1})`));
                const connections: number[] = [];
                for (let i = 0; i < n1; i++) connections.push(readPointer(p, idx++, c, `PC(${i + 1})`));
                const schematic: number[] = [];
                for (let i = 0; i < n2; i++) schematic.push(readPointer(p, idx++, c, `PS(${i + 1})`));
                const physical: number[] = [];
                for (let i = 0; i < n3; i++) physical.push(readPointer(p, idx++, c, `PP(${i + 1})`));
                countMetaGroup(nv);
                record({ kind: "signalString", legacy: true, signalNames, connections, schematic, physical });
                return;
            }
            case 10: {
                const np = readInt(p, 0, c, "NP");
                const ntd = readInt(p, 1, c, "NTD");
                if (np < 1 || np > 100_000 || ntd < 1 || ntd > 10_000) throw new Error(`${c}: 402/10 NP=${np} 或 NTD=${ntd} 非法。`);
                const nv = 2 + np + 7 * ntd;
                if (p.length < nv) throw new Error(`${c}: 402/10 参数不足（需要 ${nv}，实际 ${p.length}）。`);
                const points: number[] = [];
                for (let i = 0; i < np; i++) points.push(readPointer(p, 2 + i, c, `GP(${i + 1})`));
                const textDescriptions: any[] = [];
                for (let i = 0; i < ntd; i++) {
                    const b = 2 + np + 7 * i;
                    textDescriptions.push({
                        boxWidth: readReal(p, b, c, "WT"),
                        boxHeight: readReal(p, b + 1, c, "HT"),
                        fontCode: p[b + 2]?.kind === "int" ? readInt(p, b + 2, c, "FC") : readReal(p, b + 2, c, "FC"),
                        slantAngle: readReal(p, b + 3, c, "SL"),
                        rotationAngle: readReal(p, b + 4, c, "A"),
                        mirrorFlag: readInt(p, b + 5, c, "M"),
                        verticalFlag: readInt(p, b + 6, c, "VH")
                    });
                }
                countMetaGroup(nv);
                record({ kind: "textNode", legacy: true, points, textDescriptions });
                return;
            }
            case 11: {
                const nc = readInt(p, 0, c, "NC");
                const np = readInt(p, 1, c, "NP");
                if (nc < 1 || nc > 100_000 || np < 0 || np > 100_000) throw new Error(`${c}: 402/11 NC=${nc} 或 NP=${np} 非法。`);
                const nv = 2 + nc + np;
                if (p.length < nv) throw new Error(`${c}: 402/11 参数不足（需要 ${nv}，实际 ${p.length}）。`);
                const points: number[] = [];
                for (let i = 0; i < nc; i++) points.push(readPointer(p, 2 + i, c, `PT(${i + 1})`));
                const data: (number | string)[] = [];
                for (let i = 0; i < np; i++) {
                    const tok = p[2 + nc + i];
                    if (!tok || tok.kind === "empty") data.push(0);
                    else if (tok.kind === "string") data.push(tok.text ?? "");
                    else data.push(tok.value ?? 0);
                }
                countMetaGroup(nv);
                record({ kind: "connectNode", legacy: true, points, data });
                return;
            }
            case 13: {
                if (readInt(p, 0, c, "ND") !== 1) throw new Error(`${c}: 402/13 第 1 参数必须为 1。`);
                const ng = readInt(p, 1, c, "NG");
                if (ng < 1 || ng > 100_000) throw new Error(`${c}: 402/13 NG=${ng} 非法。`);
                const nv = 3 + ng;
                if (p.length < nv) throw new Error(`${c}: 402/13 参数不足。`);
                const dimension = readPointer(p, 2, c, "DIMPTR");
                const geometry: number[] = [];
                for (let i = 0; i < ng; i++) geometry.push(readPointer(p, 3 + i, c, `几何[${i + 1}]`));
                countMetaGroup(nv);
                record({ kind: "dimensionedGeometry", legacy: true, dimension, geometry });
                return;
            }
            case 18:
            case 20: {
                const isPiping = form === 20;
                const expectedNcf = isPiping ? 1 : 2;
                const ncf = readInt(p, 0, c, "NCF");
                if (ncf !== expectedNcf) throw new Error(`${c}: 402/${form} 的 NCF=${ncf}（规范要求 ${expectedNcf}）。`);
                const nf = readInt(p, 1, c, "NF");
                const nc = readInt(p, 2, c, "NC");
                const nj = readInt(p, 3, c, "NJ");
                const nn = readInt(p, 4, c, "NN");
                const nt = readInt(p, 5, c, "NT");
                const np = readInt(p, 6, c, "NP");
                for (const [label, v] of [["NF", nf], ["NC", nc], ["NJ", nj], ["NN", nn], ["NT", nt], ["NP", np]] as [string, number][]) {
                    if (v < 0 || v > 100_000) throw new Error(`${c}: 402/${form} ${label}=${v} 非法。`);
                }
                const tf = readInt(p, 7, c, "TF");
                if (tf < 0 || tf > 2) throw new Error(`${c}: 402/${form} TF=${tf} 非法（0..2）。`);
                let ff = 0;
                let idx = 8;
                if (!isPiping) {
                    ff = readInt(p, 8, c, "FF");
                    if (ff < 0 || ff > 2) throw new Error(`${c}: 402/18 FF=${ff} 非法（0..2）。`);
                    idx = 9;
                }
                const nv = idx + nf + nc + nj + nn + nt + np;
                if (p.length < nv) throw new Error(`${c}: 402/${form} 参数不足（需要 ${nv}，实际 ${p.length}）。`);
                const flows: number[] = [];
                for (let i = 0; i < nf; i++) flows.push(readPointer(p, idx++, c, `SPTR(${i + 1})`));
                const connections: number[] = [];
                for (let i = 0; i < nc; i++) connections.push(readPointer(p, idx++, c, `CPTR(${i + 1})`));
                const joins: number[] = [];
                for (let i = 0; i < nj; i++) joins.push(readPointer(p, idx++, c, `JPTR(${i + 1})`));
                const names: string[] = [];
                for (let i = 0; i < nn; i++) names.push(readString(p, idx++, c, `NAME(${i + 1})`));
                const displays: number[] = [];
                for (let i = 0; i < nt; i++) displays.push(readPointer(p, idx++, c, `GPTR(${i + 1})`));
                const continuations: number[] = [];
                for (let i = 0; i < np; i++) continuations.push(readPointer(p, idx++, c, `CFPTR(${i + 1})`));
                countMetaGroup(nv);
                record({
                    kind: isPiping ? "pipingFlow" : "flow",
                    typeFlag: tf,
                    functionFlag: isPiping ? null : ff,
                    flows, connections, joins, names, displays, continuations
                });
                return;
            }
            case 19: {
                const n = readInt(p, 0, c, "N");
                if (n < 1 || n > 100_000) throw new Error(`${c}: 402/19 块数 N=${n} 非法。`);
                const nv = 1 + 6 * n;
                if (p.length < nv) throw new Error(`${c}: 402/19 参数不足。`);
                const blocks: any[] = [];
                for (let i = 0; i < n; i++) {
                    const base = 1 + 6 * i;
                    blocks.push({
                        view: readPointer(p, base, c, `VIEW(${i + 1})`),
                        parameter: readReal(p, base + 1, c, "BREAK"),
                        displayFlag: readInt(p, base + 2, c, "DISPLAY"),
                        color: readInt(p, base + 3, c, "COLOR"),
                        lineFont: readInt(p, base + 4, c, "LINEFONT"),
                        lineWeight: readReal(p, base + 5, c, "LINEWEIGHT")
                    });
                }
                countMetaGroup(nv);
                record({ kind: "segmentedViewsVisible", blocks });
                return;
            }
            case 21: {
                if (readInt(p, 0, c, "ND") !== 1) throw new Error(`${c}: 402/21 第 1 参数必须为 1。`);
                const ng = readInt(p, 1, c, "NG");
                if (ng < 1 || ng > 100_000) throw new Error(`${c}: 402/21 NG=${ng} 非法。`);
                const nv = 5 + 5 * ng;
                if (p.length < nv) throw new Error(`${c}: 402/21 参数不足。`);
                const dimension = readPointer(p, 2, c, "DIMPTR");
                const orientationFlag = readInt(p, 3, c, "DOF");
                const angleValue = readReal(p, 4, c, "AV");
                const geometry: any[] = [];
                for (let i = 0; i < ng; i++) {
                    const base = 5 + 5 * i;
                    geometry.push({
                        geometry: readPointer(p, base, c, `GEOM(${i + 1})`),
                        locationFlag: readInt(p, base + 1, c, "DLF"),
                        point: [readReal(p, base + 2, c, "GPX"), readReal(p, base + 3, c, "GPY"), readReal(p, base + 4, c, "GPZ")]
                    });
                }
                countMetaGroup(nv);
                record({ kind: "dimensionedGeometry", dimension, orientationFlag, angleValue, geometry });
                return;
            }
            default:
                return;
        }
    }

    /**
     * 从成员实体指针中采样曲线，并将结果分为闭合环与开放段返回三维点列表。
     * @param memberPtrs 402 成员实体的 DE 指针列表
     */
    private collectAssociationLoops(memberPtrs: number[]): Vec3[][] {
        const closedLoops: Vec3[][] = [];
        const openSegments: Vec3[][] = [];
        for (const ptr of memberPtrs) {
            if (!ptr) continue;
            const member = this.tryEntity(ptr);
            if (!member) continue;
            if (member.type === 142) {
                const cptr = readPointer(member.params, 3, entityContext(member), "CPTR");
                if (cptr === 0) continue;
                const sample = this.sampleModelCurve(cptr, null, 0);
                if (sample && sample.points.length >= 2) {
                    if (sample.closed) closedLoops.push(sample.points.slice());
                    else openSegments.push(sample.points.slice());
                }
                continue;
            }
            if (!CURVE_ENTITY_TYPES.has(member.type)) continue;
            if (member.type === 106 && member.form >= 1 && member.form <= 3) continue; // 点集不构成边界
            if (member.type === 116) continue;
            let sample: { 
                /** 曲线成员采样得到的模型空间点列。 */
                points: Vec3[]; 
                /** 该采样曲线是否闭合。 */
                closed: boolean } | null = null;
            try {
                sample = this.sampleModelCurve(ptr, null, 0);
            } catch {
                sample = null;
            }
            if (!sample || sample.points.length < 2) continue;
            const isExplicitClosed = member.type === 106 && member.form === 63;
            if (sample.closed || isExplicitClosed) {
                const pts = sample.points.slice();
                if (pts.length > 2) {
                    const tol = 1e-8 * Math.max(1, Math.abs(pts[0][0]), Math.abs(pts[0][1]), Math.abs(pts[0][2]));
                    if (distance3(pts[0], pts[pts.length - 1]) <= tol) pts.pop();
                }
                closedLoops.push(pts);
            } else {
                openSegments.push(sample.points.slice());
            }
        }
        // 拼接开放段为闭合环
        const used = new Array(openSegments.length).fill(false);
        for (let i = 0; i < openSegments.length; i++) {
            if (used[i]) continue;
            used[i] = true;
            let chain = openSegments[i].slice();
            let extended = true;
            while (extended) {
                extended = false;
                const end = chain[chain.length - 1];
                const start = chain[0];
                const tol = 1e-6 * Math.max(1, Math.abs(end[0]), Math.abs(end[1]), Math.abs(end[2]), Math.abs(start[0]), Math.abs(start[1]), Math.abs(start[2]));
                if (chain.length > 2 && distance3(end, start) <= tol) break;
                for (let j = 0; j < openSegments.length; j++) {
                    if (used[j]) continue;
                    const seg = openSegments[j];
                    const s0 = seg[0], s1 = seg[seg.length - 1];
                    if (distance3(end, s0) <= tol) {
                        chain.push(...seg.slice(1)); used[j] = true; extended = true; break;
                    }
                    if (distance3(end, s1) <= tol) {
                        chain.push(...seg.slice(0, -1).reverse()); used[j] = true; extended = true; break;
                    }
                }
            }
            if (chain.length > 2) {
                const end = chain[chain.length - 1], start = chain[0];
                const tol = 1e-6 * Math.max(1, Math.abs(end[0]), Math.abs(end[1]), Math.abs(end[2]), Math.abs(start[0]), Math.abs(start[1]), Math.abs(start[2]));
                if (distance3(end, start) <= tol) {
                    chain.pop();
                    closedLoops.push(chain);
                }
            }
        }
        return closedLoops;
    }

    /**
     * 处理 402 Form 16 平面关联性：计算变换与平面基，将成员曲线投影并分类孔洞后发射平面面片。
     * @param part 正在收集几何的构建部分
     * @param entity 402 平面关联性实体
     * @param total 当前实体的完整行向量变换矩阵
     */
    private emitPlanarAssoc402(part: BuildPart, entity: IGESEntity, total: Float32Array): void {
        const c = entityContext(entity);
        const p = entity.params;
        const ntr = readInt(p, 0, c, "NTR");
        if (ntr !== 1) throw new Error(`${c}: 402 Form 16 的 NTR=${ntr}（规范要求 1）。`);
        const n = readInt(p, 1, c, "N");
        if (n < 1 || n > 100_000) throw new Error(`${c}: 402 Form 16 成员数 N=${n} 非法。`);
        const detr = readPointer(p, 2, c, "DETR");
        const nv = 3 + n;
        if (p.length < nv) throw new Error(`${c}: 402 Form 16 参数不足（N=${n} 需要 ${nv} 个主参数，实际 ${p.length} 个）。`);
        const members: number[] = [];
        for (let i = 0; i < n; i++) members.push(readPointer(p, 3 + i, c, `成员[${i + 1}]`));
        parseTrailingGroups(entity, nv, this.log);
        this.pushAssociativityRecord({ de: entity.de.seq, form: 16, kind: "planar", transform: detr, members });
        let origin: Vec3 = [0, 0, 0];
        let normal: Vec3 = [0, 0, 1];
        let xAxis: Vec3 = [1, 0, 0];
        let yAxis: Vec3 = [0, 1, 0];
        if (detr !== 0) {
            const tEnt = this.requireType(detr, 124, `${c} DETR`);
            const M = this.parse124(tEnt);
            origin = applyMat4Point(M, [0, 0, 0]);
            const xi = applyLinear(M, [1, 0, 0]);
            const yi = applyLinear(M, [0, 1, 0]);
            const nn = normalizeVec3(vecCross(xi, yi));
            if (!nn) throw new Error(`${c}: 402 Form 16 的 DETR 变换退化（XY 平面像退化）。`);
            normal = nn;
            const xx = normalizeVec3(vecSub(xi, vecScale(normal, vecDot(xi, normal))));
            if (!xx) throw new Error(`${c}: 402 Form 16 的 DETR 平面基退化。`);
            xAxis = xx;
            yAxis = normalizeVec3(vecCross(normal, xAxis)) ?? [0, 1, 0];
        }
        const project = 
            /**
             * 将三维点投影到平面基的二维坐标。
             * @param pt 待投影的三维点
             */
            (pt: Vec3): Vec2 => {
            const d = vecSub(pt, origin);
            return [vecDot(d, xAxis), vecDot(d, yAxis)];
        };
        const loops = this.collectAssociationLoops(members);
        const projected = loops.map(l => l.map(project));
        const areas = projected.map(l => Math.abs(signedArea2D(l)));
        const valid = loops.map((_, i) => i).filter(i => areas[i] > 1e-14 && loops[i].length >= 3);
        if (valid.length === 0) {
            this.limit(`${c}: 402 Form 16 Planar Associativity 的成员未形成可三角化的共面闭合环。`);
            return;
        }
        // 按面积降序，确定包含层级（偶数为外环，奇数为孔洞/岛）
        valid.sort((i, j) => areas[j] - areas[i]);
        const contains = 
            /**
             * 通过分别采样内环的若干顶点判断内环是否位于外环内部。
             * @param outerIdx 候选外环在投影环列表中的下标
             * @param innerIdx 待判断内环在投影环列表中的下标
             */
            (outerIdx: number, innerIdx: number): boolean => {
            const inner = projected[innerIdx];
            const samples = Math.min(inner.length, 8);
            let inside = 0;
            for (let k = 0; k < samples; k++) {
                const pt = inner[Math.floor(k * inner.length / samples)];
                if (pointInPolygon2D(pt[0], pt[1], projected[outerIdx])) inside++;
            }
            return inside > samples / 2;
        };
        const depth = new Array(valid.length).fill(0);
        const parentIdx = new Array(valid.length).fill(-1);
        for (let i = 0; i < valid.length; i++) {
            for (let j = 0; j < i; j++) {
                if (areas[valid[j]] > areas[valid[i]] && contains(valid[j], valid[i])) {
                    parentIdx[i] = j;
                    depth[i] = depth[j] + 1;
                    break;
                }
            }
        }
        const material = this.resolveColor(entity.de);
        let faces = 0;
        for (let i = 0; i < valid.length; i++) {
            if (depth[i] % 2 !== 0) continue;
            const outerIdx = valid[i];
            const outer3 = loops[outerIdx].map(pt => [pt[0], pt[1], pt[2]] as Vec3);
            // 使外环在平面基中为 CCW（法向 = normal）
            if (signedArea2D(projected[outerIdx]) < 0) outer3.reverse();
            const holes3: Vec3[][] = [];
            for (let j = i + 1; j < valid.length; j++) {
                if (parentIdx[j] === i) holes3.push(loops[valid[j]].map(pt => [pt[0], pt[1], pt[2]] as Vec3));
            }
            const triCount = this.emitPlanarPolygon(part, outer3, holes3, total, material, c, entity.de.label || undefined);
            if (triCount === null) {
                this.limit(`${c}: 402 Form 16 平面面片三角化失败（外环/孔洞可能自相交或退化）。`);
            } else {
                faces++;
            }
        }
        this.associativity.faceCount += faces;
    }

    /**
     * 处理 402 Form 9 单父级关联性（108 平面父实体与孔洞边界），生成带孔洞平面面片或保留边界线框。
     * @param part 正在收集几何的构建部分
     * @param entity 402 Form 9 单父级关联性实体
     * @param total 当前实体的完整行向量变换矩阵
     */
    private emitSingleParent402(part: BuildPart, entity: IGESEntity, total: Float32Array): void {
        const c = entityContext(entity);
        const p = entity.params;
        const np = readInt(p, 0, c, "NP");
        if (np !== 1) throw new Error(`${c}: 402 Form 9 的 NP=${np}（规范要求 1）。`);
        const nc = readInt(p, 1, c, "NC");
        if (nc < 1 || nc > 100_000) throw new Error(`${c}: 402 Form 9 子节点数 NC=${nc} 非法。`);
        const nv = 3 + nc;
        if (p.length < nv) throw new Error(`${c}: 402 Form 9 参数不足。`);
        const parentPtr = readPointer(p, 2, c, "PARENT");
        const children: number[] = [];
        for (let i = 0; i < nc; i++) children.push(readPointer(p, 3 + i, c, `CHILD(${i + 1})`));
        parseTrailingGroups(entity, nv, this.log);
        this.associativity.groupCount++;
        this.pushAssociativityRecord({ de: entity.de.seq, form: 9, kind: "singleParent", parent: parentPtr, children });
        const parent = this.tryEntity(parentPtr);
        if (!parent || parent.type !== 108 || parent.form !== 1) return;
        const sample108Boundary = 
            /**
             * 采样 108 平面实体的 PTR 指向的闭合边界曲线；指针为 0 或采样不足时返回 `null`。
             * @param ent 108 平面实体
             */
            (ent: IGESEntity): Vec3[] | null => {
            const ptr = readPointer(ent.params, 4, entityContext(ent), "PTR");
            if (ptr === 0) return null;
            const sample = this.sampleModelCurve(ptr, null, 0);
            if (!sample || sample.points.length < 3) return null;
            const own = this.getOwnMatrix(ent.de.seq);
            const pts = isIdentityMat(own) ? sample.points : transformPoints(sample.points, own);
            if (pts.length > 1 && distance3(pts[0], pts[pts.length - 1]) <= 1e-8 * Math.max(1, Math.abs(pts[0][0]), Math.abs(pts[0][1]), Math.abs(pts[0][2]))) pts.pop();
            return pts;
        };
        const outer = sample108Boundary(parent);
        if (!outer) {
            this.limit(`${c}: 402 Form 9 的父 108 平面边界无法采样，未生成面片。`);
            return;
        }
        const holes: Vec3[][] = [];
        for (const childPtr of children) {
            if (!childPtr) continue;
            const child = this.tryEntity(childPtr);
            if (!child || child.type !== 108) continue;
            const pts = sample108Boundary(child);
            if (pts) holes.push(pts);
        }
        const material = this.resolveColor(parent.de) ?? this.resolveColor(entity.de);
        const triCount = this.emitPlanarPolygon(part, outer, holes, total, material, c, entity.de.label || undefined);
        if (triCount === null) this.limit(`${c}: 402 Form 9 有界平面三角化失败（边界可能自相交或退化）。`);
        else this.associativity.faceCount++;
    }

    // -----------------------------------------------------------------------
    // 186 Manifold Solid B-Rep
    // -----------------------------------------------------------------------

    /**
     * 读取并缓存 502 顶点列表实体，返回定义空间中的三维点列表。
     * @param deSeq 502 实体的奇数 DE 序号
     */
    private getVertexList(deSeq: number): Vec3[] {
        const cached = this.vertexListCache.get(deSeq);
        if (cached) return cached;
        const entity = this.requireType(deSeq, 502, `读取 502 Vertex List DE #${deSeq}`);
        const c = entityContext(entity);
        if (entity.form !== 1) throw new Error(`${c}: 仅支持 502 Form 1，实际 Form ${entity.form}。`);
        const p = entity.params;
        const n = readInt(p, 0, c, "N");
        if (n < 1 || n > 200_000) throw new Error(`${c}: 502 顶点数量 N=${n} 非法。`);
        const nv = 1 + 3 * n;
        if (p.length < nv) throw new Error(`${c}: 502 参数不足（N=${n} 需要 ${nv} 个主参数，实际 ${p.length} 个）。`);
        const own = this.getOwnMatrix(deSeq);
        const pts: Vec3[] = new Array(n);
        for (let i = 0; i < n; i++) {
            const pt: Vec3 = [readReal(p, 1 + 3 * i, c, `X(${i + 1})`), readReal(p, 2 + 3 * i, c, `Y(${i + 1})`), readReal(p, 3 + 3 * i, c, `Z(${i + 1})`)];
            pts[i] = isIdentityMat(own) ? pt : applyMat4Point(own, pt);
        }
        parseTrailingGroups(entity, nv, this.log);
        this.vertexListCache.set(deSeq, pts);
        return pts;
    }

    /**
     * 读取并缓存 504 边列表实体，返回各边曲线与起终顶点引用的元组列表。
     * @param deSeq 504 实体的奇数 DE 序号
     */
    private getEdgeList(deSeq: number): EdgeTuple[] {
        const cached = this.edgeListCache.get(deSeq);
        if (cached) return cached;
        const entity = this.requireType(deSeq, 504, `读取 504 Edge List DE #${deSeq}`);
        const c = entityContext(entity);
        if (entity.form !== 1) throw new Error(`${c}: 仅支持 504 Form 1，实际 Form ${entity.form}。`);
        const p = entity.params;
        const n = readInt(p, 0, c, "N");
        if (n < 1 || n > 200_000) throw new Error(`${c}: 504 边数量 N=${n} 非法。`);
        const nv = 1 + 5 * n;
        if (p.length < nv) throw new Error(`${c}: 504 参数不足（N=${n} 需要 ${nv} 个主参数，实际 ${p.length} 个）。`);
        const edges: EdgeTuple[] = new Array(n);
        // IGES 5.3 §4.145：每边 5 个参数 [曲线, 起点顶点表, 起点索引, 终点顶点表, 终点索引]
        for (let i = 0; i < n; i++) {
            const b = 1 + 5 * i;
            edges[i] = {
                curve: readPointer(p, b, c, `E(${i + 1})`),
                startList: readPointer(p, b + 1, c, `SVL(${i + 1})`),
                startIndex: readInt(p, b + 2, c, `SV(${i + 1})`),
                endList: readPointer(p, b + 3, c, `TVL(${i + 1})`),
                endIndex: readInt(p, b + 4, c, `TV(${i + 1})`)
            };
        }
        parseTrailingGroups(entity, nv, this.log);
        this.edgeListCache.set(deSeq, edges);
        return edges;
    }

    /**
     * 读取并缓存 508 环实体的边使用列表（含边类型、指针、索引、方向与 pcurve 集合）。
     * @param deSeq 508 实体的奇数 DE 序号
     */
    private getLoopUses(deSeq: number): LoopUse[] {
        const cached = this.loopUsesCache.get(deSeq);
        if (cached) return cached;
        const entity = this.requireType(deSeq, 508, `读取 508 Loop DE #${deSeq}`);
        const c = entityContext(entity);
        if (entity.form !== 0 && entity.form !== 1) throw new Error(`${c}: 不支持的 508 form ${entity.form}。`);
        const p = entity.params;
        const n = readInt(p, 0, c, "N");
        if (n < 1 || n > 100_000) throw new Error(`${c}: 508 边使用数量 N=${n} 非法。`);
        let idx = 1;
        const uses: LoopUse[] = [];
        for (let i = 0; i < n; i++) {
            if (idx + 5 > p.length) throw new Error(`${c}: 508 第 ${i + 1} 个边使用参数截断。`);
            const type = readInt(p, idx, c, `TYPE(${i + 1})`);
            const edgePointer = readPointer(p, idx + 1, c, `EDGE(${i + 1})`);
            const index = readInt(p, idx + 2, c, `INDEX(${i + 1})`);
            const orient = readInt(p, idx + 3, c, `ORIENT(${i + 1})`);
            const k = readInt(p, idx + 4, c, `K(${i + 1})`);
            idx += 5;
            if (k < 0 || idx + 2 * k > p.length) throw new Error(`${c}: 508 第 ${i + 1} 个边使用的参数曲线数量 K=${k} 非法或参数截断。`);
            const pcurves: { 
                /** pcurve 集合项的 ISOP 等参曲线标志。 */
                isop: number; 
                /** pcurve 对应曲线实体的 DE 指针。 */
                curve: number }[] = [];
            for (let j = 0; j < k; j++) {
                const isop = readInt(p, idx, c, `ISOP(${i + 1},${j + 1})`);
                const curve = readPointer(p, idx + 1, c, `PCRV(${i + 1},${j + 1})`);
                pcurves.push({ isop, curve });
                idx += 2;
            }
            uses.push({ type, edgePointer, index, orient, pcurves });
        }
        parseTrailingGroups(entity, idx, this.log);
        this.loopUsesCache.set(deSeq, uses);
        return uses;
    }

    /**
     * 读取并校验 510 面实体，返回其底层曲面 DE、边界环 DE 列表与外环标志。
     * @param deSeq 510 实体的奇数 DE 序号
     */
    private getFaceInfo(deSeq: number): { 
        /** 510 面实体引用的底层曲面 DE 指针。 */
        surface: number; 
        /** 510 面实体引用的边界环 DE 指针列表。 */
        loops: number[]; 
        /** 该面是否被标记为外环（outer loop flag）。 */
        outerLoopFlag: boolean } {
        const entity = this.requireType(deSeq, 510, `读取 510 Face DE #${deSeq}`);
        const c = entityContext(entity);
        if (entity.form !== 1) throw new Error(`${c}: 仅支持 510 Form 1，实际 Form ${entity.form}。`);
        const p = entity.params;
        const surface = readPointer(p, 0, c, "SURF");
        const n = readInt(p, 1, c, "N");
        const outerFlag = readInt(p, 2, c, "OF") !== 0;
        if (n < 1 || n > 100_000) throw new Error(`${c}: 510 环数量 N=${n} 非法。`);
        const nv = 3 + n;
        if (p.length < nv) throw new Error(`${c}: 510 参数不足（N=${n} 需要 ${nv} 个主参数，实际 ${p.length} 个）。`);
        const loops: number[] = [];
        for (let i = 0; i < n; i++) loops.push(readPointer(p, 3 + i, c, `LOOP(${i + 1})`));
        parseTrailingGroups(entity, nv, this.log);
        return { surface, loops, outerLoopFlag: outerFlag };
    }

    /**
     * 解析 508 边界环：读取边曲线与顶点信息，拼接三维环/参数环并记录闭合、pcurve 完整性与 ISOP 状态。
     * @param loopDe 508 环实体的奇数 DE 序号
     */
    private getLoopPolylines(loopDe: number): LoopPolylines {
        const uses = this.getLoopUses(loopDe);
        const c = `IGES 508 Loop DE #${loopDe}`;
        if (uses.length > 10_000) {
            throw new Error(`${c}: 边使用数量 ${uses.length} 超过上限 10000。`);
        }
        const points: Vec3[] = [];
        let pcurvePoints: Vec2[] = [];
        let pcurvePieceCount = 0;
        let pcurveHasIsop = false;
        let singlePieceClosed = false;
        let hasEdges = false;
        let complete = true;
        let pcurvesComplete = true;
        for (let ui = 0; ui < uses.length; ui++) {
            const use = uses[ui];
            if (use.type === 1) continue; // 顶点使用（极点）不贡献边段
            if (use.type !== 0) {
                this.limitOnce(`508-type-${use.type}`, `${c}: 第 ${ui + 1} 个边使用 TYPE=${use.type} 非法（期望 0 或 1）。`);
                complete = false;
                continue;
            }
            hasEdges = true;
            const edgeList = this.getEdgeList(use.edgePointer);
            if (use.index < 1 || use.index > edgeList.length) {
                throw new Error(`${c}: 第 ${ui + 1} 个边使用的索引 ${use.index} 超出 504 边表范围（1..${edgeList.length}）。`);
            }
            const edge = edgeList[use.index - 1];
            let segPts: Vec3[] | null = null;
            const sampled = this.sampleModelCurve(edge.curve, null, 0);
            if (sampled && sampled.points.length >= 2) {
                segPts = sampled.points;
            } else {
                // 回退：用顶点表的起止点构成直线段
                const vlStart = this.getVertexList(edge.startList);
                const vlEnd = this.getVertexList(edge.endList);
                if (edge.startIndex >= 1 && edge.startIndex <= vlStart.length && edge.endIndex >= 1 && edge.endIndex <= vlEnd.length) {
                    segPts = [vlStart[edge.startIndex - 1], vlEnd[edge.endIndex - 1]];
                    this.limitOnce(`508-edge-fallback-${edge.curve}`, `${c}: 边曲线 DE #${edge.curve} 暂不支持采样，已用其起止顶点直线段替代。`);
                } else {
                    complete = false;
                    this.limitOnce(`508-edge-missing-${edge.curve}`, `${c}: 边曲线 DE #${edge.curve} 无法采样且顶点索引无效。`);
                    continue;
                }
            }
            if (use.orient === 0) segPts = segPts.slice().reverse();
            if (points.length === 0) {
                points.push(...segPts);
            } else {
                const last = points[points.length - 1];
                const tol = Math.max(1e-6, (this.file.global.minimumResolution || 0)) * Math.max(1, Math.abs(last[0]), Math.abs(last[1]), Math.abs(last[2]));
                if (distance3(last, segPts[0]) <= tol) {
                    points.push(...segPts.slice(1));
                } else {
                    complete = false;
                    points.push(...segPts);
                }
            }
            if (points.length > 200_000) {
                throw new Error(`${c}: 拼接后的边界折线顶点数超过上限 200000（DE #${loopDe}）。`);
            }
            // 参数空间曲线：K 个 (ISOP, PCRV) 是有序集合，合起来构成完整边 pcurve（与 loop 方向一致）
            const pcPtrs = use.pcurves.map(pc => pc.curve);
            if (use.pcurves.some(pc => pc.isop === 1)) pcurveHasIsop = true;
            if (pcPtrs.length === 0 || pcPtrs.some(ptr => ptr === 0)) {
                pcurvesComplete = false;
            } else {
                const ps = this.samplePcurveSet(pcPtrs, 0);
                if (!ps || ps.points.length < 2) {
                    pcurvesComplete = false;
                } else {
                    let piece: Vec2[] = ps.points.map(q => [q[0], q[1]] as Vec2);
                    if (pcurvePoints.length === 0) {
                        pcurvePoints = piece;
                    } else {
                        const last = pcurvePoints[pcurvePoints.length - 1];
                        const tol = 1e-6 * Math.max(1, Math.abs(last[0]), Math.abs(last[1]));
                        const dStart = Math.hypot(last[0] - piece[0][0], last[1] - piece[0][1]);
                        if (dStart <= tol) {
                            pcurvePoints.push(...piece.slice(1));
                        } else {
                            const dEnd = Math.hypot(last[0] - piece[piece.length - 1][0], last[1] - piece[piece.length - 1][1]);
                            if (dEnd <= tol) {
                                piece = piece.slice().reverse();
                                pcurvePoints.push(...piece.slice(1));
                            } else {
                                pcurvesComplete = false;
                            }
                        }
                    }
                    pcurvePieceCount++;
                    if (pcurvePieceCount === 1) singlePieceClosed = ps.closed;
                    if (pcurvePoints.length > 200_000) {
                        throw new Error(`${c}: 拼接后的参数边界顶点数超过上限 200000（DE #${loopDe}）。`);
                    }
                }
            }
        }
        if (!hasEdges) {
            // 仅顶点使用（极点）的环：无边界折线
            return { loops: [], loopClosed: [], pcurves: [], pcurveClosed: [], pcurveIsop: [], complete: false };
        }
        let loopClosed = false;
        if (points.length > 1) {
            const first = points[0], last = points[points.length - 1];
            const tol = 1e-6 * Math.max(1, Math.abs(first[0]), Math.abs(first[1]), Math.abs(first[2]));
            if (distance3(first, last) <= tol) { points.pop(); loopClosed = true; }
            else complete = false;
        }
        const loops: Vec3[][] = [points];
        const loopClosedFlags: boolean[] = [loopClosed];
        const pcurves: (Vec2[][] | null)[] = [null];
        const pcurveClosed: boolean[] = [false];
        const pcurveIsop: boolean[] = [pcurveHasIsop];
        if (pcurvesComplete && pcurvePoints.length >= 3) {
            const firstPc = pcurvePoints[0], lastPc = pcurvePoints[pcurvePoints.length - 1];
            const tolPc = 1e-6 * Math.max(1, Math.abs(firstPc[0]), Math.abs(firstPc[1]));
            let closed = false;
            if (Math.hypot(firstPc[0] - lastPc[0], firstPc[1] - lastPc[1]) <= tolPc) {
                pcurvePoints.pop();
                closed = true;
            } else if (pcurvePieceCount === 1 && singlePieceClosed) {
                closed = true;
            }
            if (closed && pcurvePoints.length >= 3) {
                pcurves[0] = [pcurvePoints];
                pcurveClosed[0] = true;
            }
        }
        return { loops, loopClosed: loopClosedFlags, pcurves, pcurveClosed, pcurveIsop, complete };
    }

    /**
     * 将 B-Rep 三维边界环经矩阵变换后作为线框发射。
     * @param part 正在收集几何的构建部分
     * @param loops3D 三维边界环点列列表
     * @param matrix 当前面的总变换矩阵
     * @param context 实体或几何诊断上下文
     */
    private emitBrepWireframe(part: BuildPart, loops3D: Vec3[][], matrix: Float32Array, context: string): void {
        for (const loop of loops3D) {
            if (loop.length < 2) continue;
            const pts = transformPoints(loop, matrix);
            this.emitPolyline(part, pts, true, context);
        }
    }

    /**
     * 发射 186 实体 B-Rep：解析外壳与体/面结构，按壳执行拓扑修复并输出三角面，失败或未闭合时回退线框
     * @param part 正在收集几何的构建部分
     * @param entity 186 实体 B-Rep 实体
     * @param total 当前实体的完整行向量变换矩阵
     */
    emitBrep186(part: BuildPart, entity: IGESEntity, total: Float32Array): void {
        const c = entityContext(entity);
        if (entity.form !== 0) {
            this.limitOnce(`186-form-${entity.form}`, `${c}: 不支持的 186 form ${entity.form}，已跳过。`);
            return;
        }
        const p = entity.params;
        const shellPtr = readPointer(p, 0, c, "SHELL");
        const sof = readInt(p, 1, c, "SOF") !== 0;
        const nVoids = readInt(p, 2, c, "N");
        if (shellPtr === 0) throw new Error(`${c}: 186 缺少 SHELL 指针。`);
        if (nVoids < 0 || nVoids > 10_000) throw new Error(`${c}: 186 空腔壳数量 N=${nVoids} 非法。`);
        const nv = 3 + 2 * nVoids;
        if (p.length < nv) throw new Error(`${c}: 186 参数不足（N=${nVoids} 需要 ${nv} 个主参数，实际 ${p.length} 个）。`);
        const voids: { 
            /** 186 空腔壳实体的 DE 指针。 */
            shell: number; 
            /** 该空腔壳的定向标志 VOF（是否与外表面同向）。 */
            vof: boolean }[] = [];
        for (let i = 0; i < nVoids; i++) {
            voids.push({ shell: readPointer(p, 3 + 2 * i, c, `VOID(${i + 1})`), vof: readInt(p, 4 + 2 * i, c, `VOF(${i + 1})`) !== 0 });
        }
        parseTrailingGroups(entity, nv, this.log);
        this.brep.solids++;
        const solidMaterial = this.resolveColor(entity.de);
        this.processShell(part, shellPtr, sof, total, solidMaterial, c, entity.de.label || undefined);
        for (const v of voids) {
            if (v.shell === 0) continue;
            this.processShell(part, v.shell, v.vof, total, solidMaterial, c, entity.de.label || undefined);
        }
    }

    /**
     * 处理 186 实体中的一个壳：解析面列表、采样各面网格、按修复选项焊接合并并累计 B-Rep/修复统计。
     * @param part 正在收集几何的构建部分
     * @param shellDe 壳实体的奇数 DE 序号
     * @param sof 该壳是否标记为外表面（SOF）
     * @param total 当前实体的完整行向量变换矩阵
     * @param solidMaterial 实体网格使用的材质信息
     * @param parentContext 父级诊断上下文
     * @param group 可选的网格分组名
     */
    private processShell(part: BuildPart, shellDe: number, sof: boolean, total: Float32Array, solidMaterial: string | undefined, parentContext: string, group?: string): void {
        const shellEntity = this.requireEntity(shellDe, parentContext);
        const sc = entityContext(shellEntity);
        if (shellEntity.type !== 514) {
            this.limit(`${parentContext}: SHELL 指针 #${shellDe} 指向类型 ${shellEntity.type}，期望 514；已跳过该壳。`);
            return;
        }
        if (shellEntity.form !== 1 && shellEntity.form !== 2) {
            this.limitOnce(`514-form-${shellEntity.form}`, `${sc}: 不支持的 514 form ${shellEntity.form}，已跳过。`);
            return;
        }
        const sp = shellEntity.params;
        const nFaces = readInt(sp, 0, sc, "N");
        if (nFaces < 1 || nFaces > 100_000) throw new Error(`${sc}: 514 面数量 N=${nFaces} 非法。`);
        const snv = 1 + 2 * nFaces;
        if (sp.length < snv) throw new Error(`${sc}: 514 参数不足（N=${nFaces} 需要 ${snv} 个主参数，实际 ${sp.length} 个）。`);
        const faces: { 
            /** 514 壳中单个面实体（510）的 DE 指针。 */
            ptr: number; 
            /** 该面的定向标志 OF（是否与壳的定向一致）。 */
            of: boolean }[] = [];
        for (let i = 0; i < nFaces; i++) {
            faces.push({ ptr: readPointer(sp, 1 + 2 * i, sc, `F(${i + 1})`), of: readInt(sp, 2 + 2 * i, sc, `OF(${i + 1})`) !== 0 });
        }
        parseTrailingGroups(shellEntity, snv, this.log);
        this.brep.shells++;
        const repairEnabled = this.options.repairBrepTopology !== false;
        if (!repairEnabled) {
            for (const f of faces) {
                if (f.ptr === 0) continue;
                const flip = f.of !== sof;
                this.processBrepFace(part, f.ptr, flip, total, solidMaterial, sc, group);
            }
            return;
        }
        // 默认修复输出：先在壳级局部构建器中收集全部面片（不占用全局输出计数），
        // 再统一做顶点焊接/去重/绕序一致/非流形拆分，最后以共享顶点写入真实网格。
        const localBuilder = new MeshBuilder();
        const localPart: BuildPart = { builder: localBuilder, curves: [], name: "" };
        const prevCapture = this.brepCapture;
        this.brepCapture = { builder: localBuilder, part: localPart, meta: [] };
        try {
            for (const f of faces) {
                if (f.ptr === 0) continue;
                const flip = f.of !== sof;
                this.processBrepFace(localPart, f.ptr, flip, total, solidMaterial, sc, group);
            }
        } finally {
            this.brepCapture = prevCapture;
        }
        const localMesh = localBuilder.build("shell", GeometryType.Mesh);
        const positions: number[] = [];
        const triangles: number[][] = [];
        const triMeta: { 
            /** 该三角形的可选材质名。 */
            material?: string; 
            /** 该三角形的可选网格分组名。 */
            group?: string }[] = [];
        for (let v = 0; v < localMesh.vertices.length; v += 4) {
            positions.push(localMesh.vertices[v], localMesh.vertices[v + 1], localMesh.vertices[v + 2]);
        }
        for (const face of localMesh.faces) {
            const idx = face.vertexIndices;
            for (let k = 1; k + 1 < idx.length; k++) {
                triangles.push([idx[0], idx[k], idx[k + 1]]);
                triMeta.push({ material: face.material, group: face.group });
            }
        }
        if (triangles.length > 0) {
            const repaired = repairTriangleMeshTopology(
                { positions, triangles },
                {
                    weldTolerance: this.options.brepWeldTolerance,
                    targetVolumeSign: sof ? 1 : -1,
                    orient: true,
                    splitNonManifold: true,
                    removeDuplicates: true,
                    removeDegenerate: true
                }
            );
            const st = repaired.stats;
            this.brepRepair.inputVertices += st.inputVertices;
            this.brepRepair.outputVertices += st.outputVertices;
            this.brepRepair.mergedVertices += st.mergedVertices;
            this.brepRepair.inputTriangles += st.inputTriangles;
            this.brepRepair.outputTriangles += st.outputTriangles;
            this.brepRepair.removedDegenerateTriangles += st.removedDegenerateTriangles;
            this.brepRepair.removedDuplicateTriangles += st.removedDuplicateTriangles;
            this.brepRepair.orientationFlips += st.orientationFlips;
            this.brepRepair.boundaryEdges += st.boundaryEdges;
            this.brepRepair.manifoldEdges += st.manifoldEdges;
            this.brepRepair.nonManifoldEdgesBeforeSplit += st.nonManifoldEdgesBeforeSplit;
            this.brepRepair.nonManifoldEdges += st.nonManifoldEdges;
            this.brepRepair.components += st.components;
            this.brepRepair.splitComponents += st.splitComponents;
            this.brepRepair.shellsRepaired++;
            if (st.nonManifoldEdges > 0) {
                this.limitOnce(`brep-nonmanifold-${shellDe}`, `${sc}: 壳体 DE #${shellDe} 修复后仍有 ${st.nonManifoldEdges} 条非流形边（>2 面共享，无法在不改变几何的前提下拆分），保留面片并记录。`);
            }
            if (st.boundaryEdges > 0 && sof) {
                this.limitOnce(`brep-open-${shellDe}`, `${sc}: 外表面壳 DE #${shellDe} 修复后仍有 ${st.boundaryEdges} 条边界边（壳体未闭合），保留面片并记录。`);
            }
            const mesh = repaired.mesh;
            const vertexMap = new Int32Array(mesh.positions.length / 3).fill(-1);
            const outIndex = 
                /**
                 * 取得三角网格旧顶点对应的输出顶点索引，首次使用时添加到构建器并缓存映射。
                 * @param i 三角网格中的原始顶点下标
                 */
                (i: number): number => {
                let mapped = vertexMap[i];
                if (mapped === -1) {
                    mapped = this.addVertex(part.builder, [mesh.positions[i * 3], mesh.positions[i * 3 + 1], mesh.positions[i * 3 + 2]], sc);
                    vertexMap[i] = mapped;
                }
                return mapped;
            };
            for (let ti = 0; ti < mesh.triangles.length; ti++) {
                const t = mesh.triangles[ti];
                const a = outIndex(t[0]), b = outIndex(t[1]), c = outIndex(t[2]);
                const pa = [mesh.positions[t[0] * 3], mesh.positions[t[0] * 3 + 1], mesh.positions[t[0] * 3 + 2]] as Vec3;
                const pb = [mesh.positions[t[1] * 3], mesh.positions[t[1] * 3 + 1], mesh.positions[t[1] * 3 + 2]] as Vec3;
                const pc = [mesh.positions[t[2] * 3], mesh.positions[t[2] * 3 + 1], mesh.positions[t[2] * 3 + 2]] as Vec3;
                const n = normalizeVec3(vecCross(vecSub(pb, pa), vecSub(pc, pa)));
                const meta = triMeta[repaired.sources[ti]] ?? triMeta[ti] ?? {};
                if (n) {
                    const ni = part.builder.addNormal(n[0], n[1], n[2]);
                    this.addFace(part.builder, [a, b, c], sc, { normals: [ni, ni, ni], material: meta.material, group: meta.group });
                } else {
                    this.addFace(part.builder, [a, b, c], sc, { material: meta.material, group: meta.group });
                }
            }
        }
        // 保留回退线框（无三角化的面）
        for (const line of localMesh.lines) {
            if (line.length < 2) continue;
            const pts: Vec3[] = [];
            for (const vi of line) {
                pts.push([localMesh.vertices[vi * 4], localMesh.vertices[vi * 4 + 1], localMesh.vertices[vi * 4 + 2]]);
            }
            this.emitPolyline(part, pts, false, sc);
        }
    }

    /**
     * 处理 186 单个面：解析 510 面实体与其底层曲面/环，优先做参数域裁剪或平面三角化，失败时回退边界线框。
     * @param part 正在收集几何的构建部分
     * @param faceDe 510 面实体的奇数 DE 序号
     * @param flip 是否翻转该面的朝向
     * @param total 当前实体的完整行向量变换矩阵
     * @param solidMaterial 实体网格使用的材质信息
     * @param parentContext 父级诊断上下文
     * @param group 可选的网格分组名
     */
    private processBrepFace(part: BuildPart, faceDe: number, flip: boolean, total: Float32Array, solidMaterial: string | undefined, parentContext: string, group?: string): void {
        const faceEntity = this.requireEntity(faceDe, parentContext);
        const fc = entityContext(faceEntity);
        if (faceEntity.type !== 510) {
            this.limit(`${parentContext}: 面指针 #${faceDe} 指向类型 ${faceEntity.type}，期望 510；已跳过该面。`);
            return;
        }
        let faceInfo: { 
            /** 该 510 面实体引用的底层曲面 DE 指针。 */
            surface: number; 
            /** 该 510 面实体的边界环 DE 指针列表。 */
            loops: number[]; 
            /** 该面的外环标志。 */
            outerLoopFlag: boolean };
        try {
            faceInfo = this.getFaceInfo(faceDe);
        } catch (error) {
            this.limit(`${fc}: 解析 510 面失败：${error instanceof Error ? error.message : String(error)}`);
            this.brep.wireframeFaces++;
            return;
        }
        this.brep.faces++;
        const faceTotal = multiplyRowMat4(this.getOwnMatrix(faceDe), total);
        const faceMaterial = this.resolveColor(faceEntity.de) ?? solidMaterial;
        const faceGroup = this.getPropertyName(faceEntity) ?? group;
        const surfDe = faceInfo.surface;
        const surfaceEntity = this.requireEntity(surfDe, fc);
        const surfType = surfaceEntity.type;
        const surfOwn = this.getOwnMatrix(surfDe);
        const surfTotal = multiplyRowMat4(surfOwn, faceTotal);

        // 1) 组装每个 loop 的三维边界与参数曲线
        const loopData: LoopPolylines[] = [];
        let allLoopsComplete = true;
        for (let i = 0; i < faceInfo.loops.length; i++) {
            const loopPtr = faceInfo.loops[i];
            if (loopPtr === 0) { allLoopsComplete = false; continue; }
            try {
                const data = this.getLoopPolylines(loopPtr);
                loopData.push(data);
                if (!data.complete) allLoopsComplete = false;
            } catch (error) {
                allLoopsComplete = false;
                this.limit(`${fc}: 解析 Loop DE #${loopPtr} 失败：${error instanceof Error ? error.message : String(error)}`);
            }
        }
        const loops3D: Vec3[][] = [];
        for (const ld of loopData) loops3D.push(...ld.loops);

        const fallbackWireframe = 
            /**
             * 在单面裁剪失败时记录一次限制，并把该面的边界环以线框输出。
             * @param reason 裁剪失败原因说明
             */
            (reason: string): void => {
            this.limitOnce(`brep-face-${faceDe}`, `${fc}: ${reason}；已保留边界线框。`);
            this.emitBrepWireframe(part, loops3D, faceTotal, fc);
            this.brep.wireframeFaces++;
        };

        // 2) 平面（190 / 108）：投影 + 多边形（含孔洞）三角化
        if (surfType === 190 || surfType === 108) {
            if (loops3D.length === 0) { fallbackWireframe("平面面没有可解析的闭合边界环"); return; }
            let frame: PlaneFrame;
            try {
                frame = this.getPlaneFrame(surfDe);
            } catch (error) {
                fallbackWireframe(error instanceof Error ? error.message : String(error));
                return;
            }
            // 平面坐标系在最终输出空间的姿态（surfTotal 仅含平移+旋转/缩放；124 视为正交仿射）
            const originW = applyMat4Point(surfTotal, frame.origin);
            const xW = normalizeVec3(applyLinear(surfTotal, frame.xAxis));
            const nW = normalizeVec3(applyLinear(surfTotal, frame.normal));
            if (!xW || !nW) { fallbackWireframe("平面坐标系退化"); return; }
            const basis = planeBasisFromNormalAndRef(nW, xW);
            const project = 
                /**
                 * 将三维点投影到 B-Rep 面平面基的二维坐标。
                 * @param p 待投影的三维点
                 */
                (p: Vec3): Vec2 => {
                const d = vecSub(p, originW);
                return [vecDot(d, basis.x), vecDot(d, basis.y)];
            };
            // 环点已在最终空间（乘 faceTotal）
            const worldLoops = loops3D.map(l => transformPoints(l, faceTotal));
            const projLoops = worldLoops.map(l => l.map(project));
            const areas = projLoops.map(l => Math.abs(signedArea2D(l)));
            let outerIdx = 0;
            if (faceInfo.outerLoopFlag && projLoops.length > 1) {
                outerIdx = 0;
            } else {
                for (let i = 1; i < areas.length; i++) if (areas[i] > areas[outerIdx]) outerIdx = i;
            }
            if (areas[outerIdx] <= 1e-18) { fallbackWireframe("平面面的外环投影面积为零"); return; }
            const outerWorld = worldLoops[outerIdx];
            const holeWorlds: Vec3[][] = [];
            for (let i = 0; i < worldLoops.length; i++) {
                if (i === outerIdx) continue;
                // 仅当该环位于外环内部时作为孔洞（取首点/多点判定）
                let insideCount = 0;
                const samples = Math.min(projLoops[i].length, 8);
                for (let k = 0; k < samples; k++) {
                    const pt = projLoops[i][Math.floor(k * projLoops[i].length / samples)];
                    if (pointInPolygon2D(pt[0], pt[1], projLoops[outerIdx])) insideCount++;
                }
                if (insideCount > 0) holeWorlds.push(worldLoops[i]);
            }
            const tri = triangulatePlanarPolygons(outerWorld, holeWorlds);
            if (!tri) { fallbackWireframe("平面面三角化失败（孔洞桥接或耳切失败）"); return; }
            const desiredN: Vec3 = flip ? [-nW[0], -nW[1], -nW[2]] : nW;
            const indices: number[] = [];
            for (const v of tri.vertices) indices.push(this.addVertex(part.builder, v, fc));
            for (const t of tri.triangles) {
                const a = tri.vertices[t[0]], b = tri.vertices[t[1]], cc = tri.vertices[t[2]];
                const gn = vecCross(vecSub(b, a), vecSub(cc, a));
                const order = vecDot(gn, desiredN) < 0 ? [indices[t[0]], indices[t[2]], indices[t[1]]] : [indices[t[0]], indices[t[1]], indices[t[2]]];
                this.addFace(part.builder, order, fc, { material: faceMaterial, group: faceGroup });
            }
            this.brep.triangulatedFaces++;
            return;
        }

        // 3) 非平面参数曲面（128/114/192/194/196/198/118/120/122/140）：
        //    优先 pcurve 环裁剪，否则三维边界反求参数域；统一 UV earcut + 曲面自适应细化
        let desc: SurfaceDescriptor;
        try {
            desc = this.getSurfaceDescriptor(surfDe);
        } catch (error) {
            fallbackWireframe(error instanceof Error ? error.message : String(error));
            return;
        }
        const invSurf = isIdentityMat(surfOwn) ? null : tryInvertMat4(surfOwn);
        if (!isIdentityMat(surfOwn) && !invSurf) { fallbackWireframe("底层曲面变换矩阵不可逆"); return; }
        const loopUVs: Vec2[][] = [];
        let allUvOk = true;
        const hasInvert = typeof desc.invertPoint === "function";
        const numericDomain = desc.domainU && desc.domainV
            ? { u0: desc.domainU[0], u1: desc.domainU[1], v0: desc.domainV[0], v1: desc.domainV[1] }
            : null;
        for (let li = 0; li < loopData.length; li++) {
            const ld = loopData[li];
            if (ld.loops.length === 0) continue;
            let uvLoop: Vec2[] | null = null;
            let uvLoopClosed = false;
            // pcurve 优先（508 多个 pcurve 已按边使用顺序拼接为完整环）
            if (ld.pcurves[0] && ld.pcurves[0].length > 0) {
                const chains = ld.pcurves[0];
                let merged: Vec2[] = [];
                let ok = true;
                for (const chain of chains) {
                    if (merged.length === 0) merged = chain.map(p => [p[0], p[1]] as Vec2);
                    else {
                        const last = merged[merged.length - 1];
                        if (Math.hypot(last[0] - chain[0][0], last[1] - chain[0][1]) <= 1e-6 * Math.max(1, Math.abs(last[0]), Math.abs(last[1]))) {
                            merged.push(...chain.slice(1).map(p => [p[0], p[1]] as Vec2));
                        } else { ok = false; break; }
                    }
                }
                if (ok && merged.length >= 3) {
                    const first = merged[0], last = merged[merged.length - 1];
                    if (Math.hypot(first[0] - last[0], first[1] - last[1]) <= 1e-6 * Math.max(1, Math.abs(first[0]), Math.abs(first[1]))) merged.pop();
                    else ok = ld.pcurveClosed[0] === true;
                }
                if (ok && merged.length >= 3) {
                    uvLoop = this.adaptPcurveLoop(merged, desc, ld.pcurveIsop?.[0] ? [true] : [false]);
                    uvLoopClosed = ld.pcurveClosed[0] === true;
                }
            }
            if (!uvLoop) {
                // 反求三维边界到 uv（先经 inv(surfOwn) 变到曲面定义空间）
                const pts3 = ld.loops[0];
                if (!hasInvert && !numericDomain) {
                    allUvOk = false;
                    continue;
                }
                const uvPts: Vec2[] = [];
                let prevU: number | null = null;
                let prevV: number | null = null;
                let prevHint: [number, number] | undefined;
                let ok = true;
                for (const p0 of pts3) {
                    const pLocal = invSurf && !isIdentityMat(invSurf) ? applyMat4Point(invSurf, p0) : p0;
                    let res: [number, number] | null;
                    if (hasInvert) {
                        res = desc.invertPoint!(pLocal, prevHint);
                    } else {
                        res = invertParamSurfaceNumerically((u, v) => desc.evalPoint(u, v), numericDomain!, pLocal, prevHint);
                    }
                    if (!res || !Number.isFinite(res[0]) || !Number.isFinite(res[1])) { ok = false; break; }
                    let u = res[0], v = res[1];
                    if (prevU !== null && desc.periodicU && desc.periodU) {
                        while (u - prevU > desc.periodU * 0.5) u -= desc.periodU;
                        while (prevU - u > desc.periodU * 0.5) u += desc.periodU;
                    }
                    if (prevV !== null && desc.periodicV && desc.periodV) {
                        while (v - prevV > desc.periodV * 0.5) v -= desc.periodV;
                        while (prevV - v > desc.periodV * 0.5) v += desc.periodV;
                    }
                    prevU = u; prevV = v; prevHint = [u, v];
                    uvPts.push([u, v]);
                }
                if (ok && uvPts.length >= 3) {
                    uvLoop = uvPts;
                    uvLoopClosed = ld.loopClosed[0] === true;
                }
            }
            if (uvLoop) {
                const norm = this.normalizeLoopPoints2D(uvLoop, fc, `面边界环[${li + 1}]`, uvLoopClosed);
                if (norm) loopUVs.push(norm); else allUvOk = false;
            } else {
                allUvOk = false;
            }
        }
        if (!allUvOk || loopUVs.length === 0) {
            fallbackWireframe(`${surfType} 面边界无法表示为参数域闭合环（pcurve 缺失且三维反求失败）`);
            return;
        }
        let outerLoop: Vec2[] | null;
        let holes: Vec2[][];
        if (faceInfo.outerLoopFlag && loopUVs.length > 1) {
            outerLoop = loopUVs[0];
            holes = loopUVs.slice(1);
        } else {
            const classified = this.classifyLoops2D(loopUVs);
            outerLoop = classified.outer;
            holes = classified.holes;
        }
        if (!outerLoop) { fallbackWireframe("曲面面没有有效外环"); return; }
        const shiftLoopU = 
            /**
             * 对具有 u 周期性的裁剪环按最近周期平移，使 u 坐标落入当前曲面参数域。
             * @param loop 待平移的二维参数环点列
             */
            (loop: Vec2[]): Vec2[] => {
            if (!desc.periodicU || !desc.periodU) return loop;
            let minU = Infinity;
            for (const p of loop) if (p[0] < minU) minU = p[0];
            const period = desc.periodU;
            const base = desc.domainU ? desc.domainU[0] : 0;
            const k = Math.round((base - minU) / period);
            if (k === 0) return loop;
            return loop.map(p => [p[0] + k * period, p[1]] as Vec2);
        };
        if (desc.periodicU) {
            outerLoop = shiftLoopU(outerLoop);
            holes = holes.map(shiftLoopU);
        }
        let domain: [number, number, number, number];
        const natural: [number, number, number, number] | null = desc.domainU && desc.domainV
            ? [desc.domainU[0], desc.domainU[1], desc.domainV[0], desc.domainV[1]]
            : null;
        const useNatural = natural !== null && !(surfType === 192 || surfType === 194 || surfType === 196 || surfType === 198);
        if (useNatural) {
            domain = natural!;
        } else {
            let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
            for (const pt of outerLoop) {
                if (pt[0] < minU) minU = pt[0]; if (pt[0] > maxU) maxU = pt[0];
                if (pt[1] < minV) minV = pt[1]; if (pt[1] > maxV) maxV = pt[1];
            }
            for (const h of holes) for (const pt of h) {
                if (pt[0] < minU) minU = pt[0]; if (pt[0] > maxU) maxU = pt[0];
                if (pt[1] < minV) minV = pt[1]; if (pt[1] > maxV) maxV = pt[1];
            }
            if (!(maxU > minU) || !(maxV > minV)) { fallbackWireframe("曲面裁剪参数域退化"); return; }
            const marginU = Math.max(1e-6, (maxU - minU) * 1e-3);
            const marginV = Math.max(1e-6, (maxV - minV) * 1e-3);
            domain = [minU - marginU, maxU + marginU, minV - marginV, maxV + marginV];
        }
        const fullDomainNoHoles = holes.length === 0
            && isDomainEquivalentLoop(outerLoop, domain[0], domain[2], domain[1], domain[3]);
        const [stepsU, stepsV] = surfType === 128
            ? defaultSurfaceSteps(this.getNurbsSurface(surfDe), !fullDomainNoHoles)
            : (surfType === 192 ? [32, 32] as [number, number] : [24, 24] as [number, number]);
        const evaluator = this.makeGridEvaluator((u, v) => desc.evalPoint(u, v), surfTotal, domain, desc.evalDerivatives);
        let stats: TrimResultStats;
        if (fullDomainNoHoles) {
            const tris = this.emitUntrimmedGrid(part, evaluator, domain, stepsU, stepsV, faceMaterial, fc, flip);
            stats = { triangles: tris, trimmed: true };
        } else {
            stats = this.emitUVTriangulatedPatch(part, evaluator, domain, outerLoop, holes, faceMaterial, fc, flip);
        }
        this.recordSurfaceSample({
            de: surfDe, type: surfType, degree: desc.degree,
            controlPoints: desc.controlPoints, grid: [stepsU, stepsV], trimmed: stats.trimmed
        });
        if (stats.triangles === 0) fallbackWireframe(`${surfType} 面裁剪后未剩余三角形`);
        else this.brep.triangulatedFaces++;
        return;
    }

    // -----------------------------------------------------------------------
    // 实体统一入口与引用集合（供根扫描去重）
    // -----------------------------------------------------------------------

    /** 已被更高层实体消费、不应再作为根独立发射的 DE 集合。 */
    consumed = new Set<number>();

    /**
     * 将指定 DE 的实体按类型分发到对应发射器，并传入父级矩阵与递归深度（防止循环引用）。
     * @param part 正在收集几何的构建部分
     * @param deSeq 待发射实体的奇数 DE 序号
     * @param parentMatrix 可选的父级变换矩阵
     * @param depth 实体引用递归深度
     */
    emitEntityInto(part: BuildPart, deSeq: number, parentMatrix: Float32Array | null, depth: number): void {
        if (depth > 64) throw new Error(`IGES: 实体引用嵌套超过 64 层（DE #${deSeq}），可能存在循环引用。`);
        const entity = this.requireEntity(deSeq, `发射实体 DE #${deSeq}`);
        if (entity.type === 408) {
            this.emitSubfigureInstance(part, deSeq, parentMatrix, depth);
            return;
        }
        const own = this.getOwnMatrix(deSeq);
        const total = parentMatrix && !isIdentityMat(parentMatrix) ? multiplyRowMat4(own, parentMatrix) : own;
        switch (entity.type) {
            case 100:
                this.emitArc100(part, entity, total);
                break;
            case 102:
                this.emitComposite102(part, entity, total);
                break;
            case 104:
                this.emitConic104(part, entity, total);
                break;
            case 106:
                this.emitCopious106(part, entity, total);
                break;
            case 108:
                this.emitPlane108Root(part, entity, total);
                break;
            case 110:
                this.emitLine110(part, entity, total);
                break;
            case 112:
                this.emitCurve112(part, entity, total);
                break;
            case 116:
                this.emitPoint116(part, entity, total);
                break;
            case 114:
            case 118:
            case 120:
            case 122:
            case 140:
                this.emitSurfaceDescriptorRoot(part, entity, total);
                break;
            case 126:
                this.emitCurve126(part, entity, total);
                break;
            case 128:
                this.emitSurface128(part, entity, total);
                break;
            case 142:
                this.emitCurveOnSurface142(part, entity, total);
                break;
            case 143:
                this.emitBounded143(part, entity, total);
                break;
            case 144:
                this.emitTrimmed144(part, entity, total);
                break;
            case 186:
                this.emitBrep186(part, entity, total);
                break;
            case 150:
            case 152:
            case 154:
            case 156:
            case 158:
            case 160:
            case 162:
            case 164:
            case 168:
            case 180:
            case 182:
            case 184:
                this.emitSolidRoot(part, entity, total);
                break;
            case 196:
            case 198:
                this.emitAnalyticRoot(part, entity, total);
                break;
            case 402:
                this.emitGroup402(part, entity, total);
                break;
            case 190:
            case 192:
            case 194:
                this.limitOnce(`standalone-${entity.type}`, `${entityContext(entity)}: 解析曲面类型 ${entity.type} 为无界曲面且独立出现、无边界，未生成面片（需由 144/143/186 限定范围）。`);
                break;
            case 308:
                this.limitOnce(`standalone-308`, `${entityContext(entity)}: 308 子图定义仅在 408 实例展开时输出。`);
                break;
            default:
                break;
        }
    }

    /**
     * 扫描实体引用关系与几何消费路径，返回已被更高层实体消费、不应作为独立根重复输出的 DE 集合。
     */
    computeConsumed(): Set<number> {
        const file = this.file;
        const consumed = new Set<number>();
        const mark = 
            /**
             * 若指针指向现有目录项，则将其加入已消费集合。
             * @param ptr 待标记的 DE 指针（可为空）
             */
            (ptr: number | undefined | null): void => {
            if (ptr && ptr > 0 && file.directoryEntries.has(ptr)) consumed.add(ptr);
        };
        const tokenIntSafe = 
            /**
             * 安全读取实体参数中的整数值（仅接受整数或整数值实数）；不存在或类型不符时返回 `null`。
             * @param entity 待读取参数的实体
             * @param idx 参数列表中从 0 开始的下标
             */
            (entity: IGESEntity, idx: number): number | null => {
            const t = entity.params[idx];
            if (!t) return null;
            if (t.kind === "int") return t.value!;
            if (t.kind === "real" && Number.isInteger(t.value)) return t.value!;
            return null;
        };
        for (const entity of file.entities.values()) {
            const p = entity.params;
            try {
                switch (entity.type) {
                    case 102: {
                        const n = tokenIntSafe(entity, 0);
                        if (!n || n < 1) break;
                        // 直接指针布局验证
                        let direct = p.length >= 1 + n;
                        if (direct) {
                            for (let i = 0; i < n; i++) {
                                const ptr = tokenIntSafe(entity, 1 + i);
                                const target = ptr ? file.entities.get(ptr) : undefined;
                                if (!ptr || ptr <= 0 || ptr % 2 === 0 || !target || !CURVE_ENTITY_TYPES.has(target.type)) { direct = false; break; }
                            }
                        }
                        if (direct) {
                            for (let i = 0; i < n; i++) mark(tokenIntSafe(entity, 1 + i));
                        } else if (p.length >= 1 + 2 * n) {
                            for (let i = 0; i < n; i++) mark(tokenIntSafe(entity, 2 + 2 * i));
                        }
                        break;
                    }
                    case 142:
                        mark(tokenIntSafe(entity, 1));
                        mark(tokenIntSafe(entity, 2));
                        mark(tokenIntSafe(entity, 3));
                        break;
                    case 143: {
                        mark(tokenIntSafe(entity, 1));
                        const n = tokenIntSafe(entity, 2) ?? 0;
                        for (let i = 0; i < Math.min(n, p.length); i++) mark(tokenIntSafe(entity, 3 + i));
                        break;
                    }
                    case 144: {
                        mark(tokenIntSafe(entity, 0));
                        mark(tokenIntSafe(entity, 3));
                        const n2 = tokenIntSafe(entity, 2) ?? 0;
                        for (let i = 0; i < Math.min(n2, p.length); i++) mark(tokenIntSafe(entity, 4 + i));
                        break;
                    }
                    case 141: {
                        mark(tokenIntSafe(entity, 2));
                        const n = tokenIntSafe(entity, 3) ?? 0;
                        let idx = 4;
                        for (let k = 0; k < n && idx + 3 <= p.length; k++) {
                            mark(tokenIntSafe(entity, idx));
                            const kk = tokenIntSafe(entity, idx + 2) ?? 0;
                            idx += 3;
                            for (let j = 0; j < kk && idx + j < p.length; j++) mark(tokenIntSafe(entity, idx + j));
                            idx += kk;
                        }
                        break;
                    }
                    case 186: {
                        mark(tokenIntSafe(entity, 0));
                        const n = tokenIntSafe(entity, 2) ?? 0;
                        for (let i = 0; i < Math.min(n, 10_000); i++) mark(tokenIntSafe(entity, 3 + 2 * i));
                        break;
                    }
                    case 190: {
                        mark(tokenIntSafe(entity, 0));
                        mark(tokenIntSafe(entity, 1));
                        mark(tokenIntSafe(entity, 2));
                        break;
                    }
                    case 192:
                    case 194:
                    case 198: {
                        mark(tokenIntSafe(entity, 0));
                        mark(tokenIntSafe(entity, 1));
                        mark(tokenIntSafe(entity, 4));
                        break;
                    }
                    case 196: {
                        mark(tokenIntSafe(entity, 0));
                        mark(tokenIntSafe(entity, 2));
                        mark(tokenIntSafe(entity, 3));
                        break;
                    }
                    case 108: {
                        mark(tokenIntSafe(entity, 4));
                        break;
                    }
                    case 118:
                    case 120: {
                        mark(tokenIntSafe(entity, 0));
                        mark(tokenIntSafe(entity, 1));
                        break;
                    }
                    case 122: {
                        mark(tokenIntSafe(entity, 0));
                        break;
                    }
                    case 140: {
                        mark(tokenIntSafe(entity, 4));
                        break;
                    }
                    case 162:
                    case 164: {
                        mark(tokenIntSafe(entity, 0));
                        break;
                    }
                    case 180: {
                        const n = tokenIntSafe(entity, 0) ?? 0;
                        for (let i = 0; i < Math.min(n, p.length - 1); i++) {
                            const term = tokenIntSafe(entity, 1 + i);
                            if (term !== null && term < 0) mark(-term);
                        }
                        break;
                    }
                    case 182: {
                        mark(tokenIntSafe(entity, 0));
                        break;
                    }
                    case 184: {
                        const n = tokenIntSafe(entity, 0) ?? 0;
                        for (let i = 0; i < Math.min(n, p.length - 1); i++) mark(tokenIntSafe(entity, 1 + i));
                        for (let i = 0; i < Math.min(n, p.length - 1 - n); i++) mark(tokenIntSafe(entity, 1 + n + i));
                        break;
                    }
                    case 402: {
                        if (entity.form === 16) {
                            const n = tokenIntSafe(entity, 1) ?? 0;
                            for (let i = 0; i < Math.min(n, p.length - 3); i++) mark(tokenIntSafe(entity, 3 + i));
                        } else if (entity.form === 9) {
                            const parentPtr = tokenIntSafe(entity, 2);
                            const parent = parentPtr ? file.entities.get(parentPtr) : undefined;
                            if (parent && parent.type === 108 && parent.form === 1) {
                                mark(parentPtr);
                                const nc = tokenIntSafe(entity, 1) ?? 0;
                                for (let i = 0; i < Math.min(nc, p.length - 3); i++) {
                                    const childPtr = tokenIntSafe(entity, 3 + i);
                                    const child = childPtr ? file.entities.get(childPtr) : undefined;
                                    if (child && child.type === 108) mark(childPtr);
                                }
                            }
                        }
                        break;
                    }
                    case 308: {
                        const n = tokenIntSafe(entity, 2) ?? 0;
                        for (let i = 0; i < Math.min(n, p.length); i++) mark(tokenIntSafe(entity, 3 + i));
                        break;
                    }
                    case 408:
                        mark(tokenIntSafe(entity, 0));
                        break;
                    case 502:
                        break;
                    case 504: {
                        const n = tokenIntSafe(entity, 0) ?? 0;
                        for (let i = 0; i < Math.min(n, 100_000); i++) {
                            mark(tokenIntSafe(entity, 1 + 5 * i)); // 曲线
                            mark(tokenIntSafe(entity, 2 + 5 * i)); // 起点顶点表
                            mark(tokenIntSafe(entity, 4 + 5 * i)); // 终点顶点表
                        }
                        break;
                    }
                    case 508: {
                        const n = tokenIntSafe(entity, 0) ?? 0;
                        let idx = 1;
                        for (let i = 0; i < n && idx + 5 <= p.length; i++) {
                            const edgePtr = tokenIntSafe(entity, idx + 1);
                            mark(edgePtr);
                            const k = tokenIntSafe(entity, idx + 4) ?? 0;
                            idx += 5;
                            for (let j = 0; j < k && idx + 2 * j + 1 < p.length; j++) mark(tokenIntSafe(entity, idx + 2 * j + 1));
                            idx += 2 * k;
                        }
                        break;
                    }
                    case 510: {
                        mark(tokenIntSafe(entity, 0)); // 底层曲面
                        const n = tokenIntSafe(entity, 1) ?? 0;
                        for (let i = 0; i < Math.min(n, 100_000); i++) mark(tokenIntSafe(entity, 3 + i));
                        break;
                    }
                    case 514: {
                        const n = tokenIntSafe(entity, 0) ?? 0;
                        for (let i = 0; i < Math.min(n, 100_000); i++) mark(tokenIntSafe(entity, 1 + 2 * i));
                        break;
                    }
                    default:
                        break;
                }
            } catch {
                // 引用收集失败不影响后续处理（真正发射到损坏实体会抛带上下文错误）
            }
        }
        return consumed;
    }
}

// ---------------------------------------------------------------------------
// 局部辅助函数
// ---------------------------------------------------------------------------

/**
 * 只应用行向量 4×4 矩阵的线性部分（忽略平移）变换方向向量。
 * @param m 行向量 4×4 矩阵
 * @param v 待变换的三维向量
 */
function applyLinear(m: ArrayLike<number>, v: Vec3): Vec3 {
    return [
        v[0] * m[0] + v[1] * m[4] + v[2] * m[8],
        v[0] * m[1] + v[1] * m[5] + v[2] * m[9],
        v[0] * m[2] + v[1] * m[6] + v[2] * m[10]
    ];
}

// ---------------------------------------------------------------------------
// 等弧长重参数化（精确曲线 + 高斯求积弧长表 + Newton 精化）
// ---------------------------------------------------------------------------

const GL5_NODES = [0, -0.5384693101056831, 0.5384693101056831, -0.906179845938664, 0.906179845938664];
const GL5_WEIGHTS = [0.5688888888888889, 0.4786286704993665, 0.4786286704993665, 0.2369268850561891, 0.2369268850561891];

/**
 * 返回精确曲线求值器在参数 `t` 处导数的模长（运动速率）。
 * @param curve 精确曲线求值器
 * @param t 曲线参数
 */
function curveSpeed(curve: ExactCurveEvaluator, t: number): number {
    const d = curve.deriv(t);
    return Math.hypot(d[0], d[1], d[2]);
}

/**
 * 用 5 点 Gauss–Legendre 求积计算精确曲线在 `[a,b]` 上的弧长。
 * @param curve 精确曲线求值器
 * @param a 积分区间起点
 * @param b 积分区间终点
 */
function arcIntegral(curve: ExactCurveEvaluator, a: number, b: number): number {
    if (b <= a) return 0;
    const mid = 0.5 * (a + b);
    const half = 0.5 * (b - a);
    let sum = 0;
    for (let i = 0; i < GL5_NODES.length; i++) sum += GL5_WEIGHTS[i] * curveSpeed(curve, mid + half * GL5_NODES[i]);
    return sum * half;
}

/**
 * 将精确曲线重参数化为相对弧长 `u∈[0,1]`：预计算 2048 段累积弧长表并用二分查找与 Newton 迭代反查原参数。
 * @param base 原始精确曲线求值器
 */
function makeArcLengthReparameterization(base: ExactCurveEvaluator): ExactCurveEvaluator {
    const [t0, t1] = base.domain;
    const N = 2048;
    const grid = new Float64Array(N + 1);
    const cum = new Float64Array(N + 1);
    for (let i = 0; i <= N; i++) grid[i] = t0 + (t1 - t0) * (i / N);
    for (let i = 0; i < N; i++) cum[i + 1] = cum[i] + arcIntegral(base, grid[i], grid[i + 1]);
    const total = cum[N];
    if (!(total > 1e-15) || !Number.isFinite(total)) {
        // 退化曲线：退化为线性参数
        return {
            domain: [0, 1], closed: base.closed,
            eval: 
                /**
                 * 退化曲线时退化为线性参数映射，求值原曲线点。
                 * @param u 归一化参数（0..1）
                 */
                (u) => base.eval(t0 + (t1 - t0) * clamp(u, 0, 1)),
            deriv: 
                /**
                 * 退化曲线时按线性参数映射求值原曲线导数并乘以参数区间长度。
                 * @param u 归一化参数（0..1）
                 */
                (u) => vecScale(base.deriv(t0 + (t1 - t0) * clamp(u, 0, 1)), t1 - t0)
        };
    }
    const mapToT = 
        /**
         * 将相对弧长参数 `u` 映射为原曲线参数 `t`：在累积弧长表中二分并用 Newton 迭代精化。
         * @param u 相对弧长参数（0..1）
         */
        (u: number): number => {
        const uc = clamp(u, 0, 1);
        if (uc <= 0) return t0;
        if (uc >= 1) return t1;
        const target = uc * total;
        let lo = 0, hi = N;
        while (lo + 1 < hi) {
            const mid = (lo + hi) >> 1;
            if (cum[mid] <= target) lo = mid; else hi = mid;
        }
        const span = cum[lo + 1] - cum[lo];
        const frac = span > 1e-30 ? (target - cum[lo]) / span : 0;
        let t = grid[lo] + (grid[lo + 1] - grid[lo]) * frac;
        const targetLocal = target - cum[lo];
        for (let iter = 0; iter < 5; iter++) {
            const local = arcIntegral(base, grid[lo], t);
            const speed = curveSpeed(base, t);
            if (!(speed > 1e-15)) break;
            let dt = (targetLocal - local) / speed;
            const nt = clamp(t + dt, grid[lo], grid[lo + 1]);
            if (Math.abs(nt - t) < 1e-14 * Math.max(1, Math.abs(t))) { t = nt; break; }
            t = nt;
        }
        return t;
    };
    return {
        domain: [0, 1],
        closed: base.closed,
        eval: 
            /**
             * 求值等弧长重参数化后的曲线点。
             * @param u 相对弧长参数（0..1）
             */
            (u) => base.eval(mapToT(u)),
        deriv: 
            /**
             * 求值等弧长重参数化后的曲线导数：按链式法则用总弧长除以原参数速率缩放切向量。
             * @param u 相对弧长参数（0..1）
             */
            (u) => {
            const t = mapToT(u);
            const speed = curveSpeed(base, t);
            if (!(speed > 1e-15)) return [0, 0, 0];
            return vecScale(base.deriv(t), total / speed);
        }
    };
}

/**
 * 由采样折线构造精确分段线性求值器（无法构造原生精确求值器的曲线类型兜底）；闭合时自动补齐末点。
 * @param points 折线三维点列表
 * @param closed 是否需要闭合折线
 */
function polylineCurveEvaluatorFromPoints(points: Vec3[], closed: boolean): ExactCurveEvaluator {
    const pts = points.slice();
    if (closed && pts.length > 2) {
        const a = pts[0], b = pts[pts.length - 1];
        if (distance3(a, b) > 1e-12 * Math.max(1, Math.abs(a[0]), Math.abs(a[1]), Math.abs(a[2]))) pts.push(a);
    }
    const nSeg = Math.max(0, pts.length - 1);
    return {
        domain: [0, nSeg], closed,
        eval: 
            /**
             * 求值折线求值器在段参数 `t` 处的点。
             * @param t 折线段参数（0 到段数）
             */
            (t) => {
            if (nSeg === 0) return pts[0] ?? [0, 0, 0];
            const tt = clamp(t, 0, nSeg);
            const seg = Math.min(nSeg - 1, Math.floor(tt));
            const f = tt - seg;
            const a = pts[seg], b = pts[seg + 1];
            return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
        },
        deriv: 
            /**
             * 求值折线求值器在段参数 `t` 处的分段常量导数。
             * @param t 折线段参数（0 到段数）
             */
            (t) => {
            if (nSeg === 0) return [0, 0, 0];
            const seg = Math.min(nSeg - 1, Math.max(0, Math.floor(clamp(t, 0, nSeg - 1e-12))));
            return vecSub(pts[seg + 1], pts[seg]);
        }
    };
}

/**
 * 一维全局极小值搜索：均匀采样定位局部极小值区间并用黄金分割精化，返回按函数值升序的候选极小值（含端点）。
 * @param f 待最小化的一维目标函数
 * @param a 搜索区间起点
 * @param b 搜索区间终点
 * @param samples 均匀采样区间数
 * @param maxCandidates 最多返回的候选极小值数量
 */
function minimize1D(f: (x: number) => number, a: number, b: number, samples = 96, maxCandidates = 12): { 
    /** 局部极小值点的 `x` 参数值。 */
    x: number; 
    /** 该点处的目标函数值 `f(x)`。 */
    f: number }[] {
    if (!(b > a)) return [{ x: a, f: f(a) }];
    const n = Math.max(8, samples);
    const xs = new Float64Array(n + 1);
    const fs = new Float64Array(n + 1);
    for (let i = 0; i <= n; i++) { xs[i] = a + (b - a) * (i / n); fs[i] = f(xs[i]); }
    const brackets: [number, number, number, number][] = [];
    for (let i = 0; i <= n; i++) {
        const left = fs[i - 1] ?? Infinity;
        const right = fs[i + 1] ?? Infinity;
        if (fs[i] <= left && fs[i] <= right) {
            brackets.push([xs[Math.max(0, i - 1)], xs[i], xs[Math.min(n, i + 1)], fs[i]]);
        }
    }
    const gr = (Math.sqrt(5) - 1) / 2;
    const results: { 
        /** 极值区间端点/候选点的 `x` 参数值。 */
        x: number; 
        /** 该点处的目标函数值。 */
        f: number }[] = [];
    for (const [lo0, mid0, hi0, fmid0] of brackets) {
        let lo = lo0, hi = hi0;
        let x1 = hi - gr * (hi - lo), x2 = lo + gr * (hi - lo);
        let f1 = f(x1), f2 = f(x2);
        for (let iter = 0; iter < 70 && hi - lo > 1e-13 * Math.max(1, Math.abs(a), Math.abs(b)); iter++) {
            if (f1 < f2) {
                hi = x2; x2 = x1; f2 = f1;
                x1 = hi - gr * (hi - lo); f1 = f(x1);
            } else {
                lo = x1; x1 = x2; f1 = f2;
                x2 = lo + gr * (hi - lo); f2 = f(x2);
            }
        }
        const xm = 0.5 * (lo + hi);
        const fm = Math.min(f(xm), fmid0);
        const x = f(xm) <= fmid0 ? xm : mid0;
        results.push({ x, f: fm });
    }
    results.sort((p, q) => p.f - q.f);
    // 去重相近候选
    const out: { 
        /** 去重后的候选极小值点的 `x` 参数值。 */
        x: number; 
        /** 该候选点处的目标函数值。 */
        f: number }[] = [];
    for (const r of results) {
        if (out.some(o => Math.abs(o.x - r.x) <= 1e-8 * Math.max(1, Math.abs(a), Math.abs(b)))) continue;
        out.push(r);
        if (out.length >= maxCandidates) break;
    }
    return out.length > 0 ? out : [{ x: a, f: fs[0] }];
}

/**
 * 118 直纹面反求：沿 u 极小化到两条导轨连线的距离并投影求 v，多解时按 `hint` 选择连续解。
 * @param rail1 第一条导轨的精确求值器
 * @param rail2 第二条导轨的精确求值器
 * @param target 目标三维点
 * @param hint 可选的上一个参数解
 */
function invertRuled118(rail1: ExactCurveEvaluator, rail2: ExactCurveEvaluator, target: Vec3, hint?: [number, number]): [number, number] | null {
    let scale = 1;
    for (const ev of [rail1, rail2]) {
        for (const t of [ev.domain[0], ev.domain[1], (ev.domain[0] + ev.domain[1]) * 0.5]) {
            const p = ev.eval(t);
            scale = Math.max(scale, Math.abs(p[0]), Math.abs(p[1]), Math.abs(p[2]), Math.abs(target[0]), Math.abs(target[1]), Math.abs(target[2]));
        }
    }
    const tol2 = (scale * 2e-6) ** 2;
    const evalU = 
        /**
         * 在候选参数 `u` 处把目标点投影到两条导轨的连线上，返回夹到 `[0,1]` 的 `v` 与平方距离残差。
         * @param u 候选导轨参数
         */
        (u: number): { 
        /** 候选 `u` 处的平方距离残差。 */
        f: number; 
        /** 目标点在两条导轨连线上的投影参数 `v`（夹到 0..1）。 */
        v: number } => {
        const a = rail1.eval(u), b = rail2.eval(u);
        const d = vecSub(b, a);
        const len2 = vecDot(d, d);
        let v = 0;
        if (len2 > 1e-24) v = clamp(vecDot(vecSub(target, a), d) / len2, 0, 1);
        const q: Vec3 = [a[0] + d[0] * v, a[1] + d[1] * v, a[2] + d[2] * v];
        const ex = target[0] - q[0], ey = target[1] - q[1], ez = target[2] - q[2];
        return { f: ex * ex + ey * ey + ez * ez, v };
    };
    const minima = minimize1D((u) => evalU(u).f, 0, 1, 96, 12);
    const candidates: { 
        /** 候选解的导轨参数 `u`。 */
        u: number; 
        /** 候选解的母线投影参数 `v`。 */
        v: number; 
        /** 候选解的平方距离残差。 */
        f: number }[] = [];
    for (const m of minima) {
        if (m.f > Math.max(tol2 * 64, 1e-14 * scale * scale)) continue;
        const { f, v } = evalU(m.x);
        if (f <= Math.max(tol2 * 16, 1e-12 * scale * scale)) candidates.push({ u: m.x, v, f });
    }
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => a.f - b.f);
    if (hint) {
        let chosen = candidates[0], bestScore = Infinity;
        for (const c of candidates) {
            if (c.f > Math.max(candidates[0].f * 16, tol2)) continue;
            const score = Math.hypot(c.u - hint[0], c.v - hint[1]);
            if (score < bestScore) { bestScore = score; chosen = c; }
        }
        return [clamp(chosen.u, 0, 1), clamp(chosen.v, 0, 1)];
    }
    return [clamp(candidates[0].u, 0, 1), clamp(candidates[0].v, 0, 1)];
}

/**
 * 122 拉伸面反求：沿准线参数极小化到母线直线的距离并求 `v`，多解时按 `hint` 选择连续解。
 * @param dir 准线的精确求值器
 * @param vec 拉伸母线向量
 * @param target 目标三维点
 * @param hint 可选的上一个参数解
 */
function invertTabulated122(dir: ExactCurveEvaluator, vec: Vec3, target: Vec3, hint?: [number, number]): [number, number] | null {
    const len2 = vecDot(vec, vec);
    if (!(len2 > 1e-24)) return null;
    let scale = 1;
    for (const t of [dir.domain[0], dir.domain[1], (dir.domain[0] + dir.domain[1]) * 0.5]) {
        const p = dir.eval(t);
        scale = Math.max(scale, Math.abs(p[0]), Math.abs(p[1]), Math.abs(p[2]), Math.abs(target[0]), Math.abs(target[1]), Math.abs(target[2]));
    }
    const tol2 = (scale * 2e-6) ** 2;
    const evalU = 
        /**
         * 在候选参数 `u` 处将目标点投影到准线点的母线上，返回夹到 `[0,1]` 的 `v` 与平方距离残差。
         * @param u 候选准线参数
         */
        (u: number): { 
        /** 候选 `u` 处的平方距离残差。 */
        f: number; 
        /** 目标点在母线上的投影参数 `v`（夹到 0..1）。 */
        v: number } => {
        const a = dir.eval(u);
        const v = vecDot(vecSub(target, a), vec) / len2;
        const vc = clamp(v, 0, 1);
        const q: Vec3 = [a[0] + vec[0] * vc, a[1] + vec[1] * vc, a[2] + vec[2] * vc];
        const ex = target[0] - q[0], ey = target[1] - q[1], ez = target[2] - q[2];
        return { f: ex * ex + ey * ey + ez * ez, v };
    };
    const minima = minimize1D((u) => evalU(u).f, dir.domain[0], dir.domain[1], 96, 12);
    const candidates: { 
        /** 候选准线参数 `u`。 */
        u: number; 
        /** 候选母线参数 `v`。 */
        v: number; 
        /** 候选解的平方距离残差。 */
        f: number }[] = [];
    for (const m of minima) {
        if (m.f > Math.max(tol2 * 64, 1e-14 * scale * scale)) continue;
        const { f, v } = evalU(m.x);
        if (v < -1e-5 || v > 1 + 1e-5) continue;
        if (f <= Math.max(tol2 * 16, 1e-12 * scale * scale)) candidates.push({ u: m.x, v: clamp(v, 0, 1), f });
    }
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => a.f - b.f);
    if (hint) {
        let chosen = candidates[0], bestScore = Infinity;
        const spanU = Math.max(1e-9, dir.domain[1] - dir.domain[0]);
        for (const c of candidates) {
            if (c.f > Math.max(candidates[0].f * 16, tol2)) continue;
            const score = Math.hypot((c.u - hint[0]) / spanU, c.v - hint[1]);
            if (score < bestScore) { bestScore = score; chosen = c; }
        }
        return [chosen.u, chosen.v];
    }
    return [candidates[0].u, candidates[0].v];
}

/**
 * 120 旋转面反求：分离轴向/径向的一维求解并枚举周期方位角候选，按 `hint` 选择连续解。
 * @param gen 母线精确求值器
 * @param origin 旋转轴上的原点
 * @param axis 单位旋转轴向量
 * @param sa 起始旋转角（弧度）
 * @param ta 终止旋转角（弧度）
 * @param target 目标三维点
 * @param hint 可选的上一个参数解
 */
function invertRevolved120(
    gen: ExactCurveEvaluator,
    origin: Vec3,
    axis: Vec3,
    sa: number,
    ta: number,
    target: Vec3,
    hint?: [number, number]
): [number, number] | null {
    const basis = planeBasisFromNormal(axis);
    const e1 = basis.x, e2 = basis.y;
    const relP = vecSub(target, origin);
    const zP = vecDot(relP, axis);
    const px = vecDot(relP, e1), py = vecDot(relP, e2);
    const rP = Math.hypot(px, py);
    const phiP = Math.atan2(py, px);
    const sweep = ta - sa;
    const fullTurn = Math.abs(sweep - Math.PI * 2) <= 1e-7;
    let scale = Math.max(1, Math.abs(target[0]), Math.abs(target[1]), Math.abs(target[2]));
    const evalU = 
        /**
         * 在候选母线参数 `u` 处建立旋转半径与目标方位角候选，并计算不同周期分支的残差。
         * @param u 候选母线参数
         */
        (u: number): { 
        /** 候选母线参数 `u` 处的残差平方值。 */
        f: number; 
        /** 目标点相对旋转轴线的径向距离。 */
        rC: number; 
        /** 目标点的方位角候选（弧度）。 */
        phiC: number } => {
        const c = gen.eval(u);
        const rel = vecSub(c, origin);
        const z = vecDot(rel, axis);
        const cx = vecDot(rel, e1), cy = vecDot(rel, e2);
        const r = Math.hypot(cx, cy);
        scale = Math.max(scale, Math.abs(c[0]), Math.abs(c[1]), Math.abs(c[2]));
        return { f: (r - rP) ** 2 + (z - zP) ** 2, rC: r, phiC: Math.atan2(cy, cx) };
    };
    const tol2 = (scale * 2e-6) ** 2;
    const minima = minimize1D((u) => evalU(u).f, gen.domain[0], gen.domain[1], 96, 12);
    const candidates: { 
        /** 候选母线参数 `u`。 */
        u: number; 
        /** 候选旋转角 `v`（弧度）。 */
        v: number; 
        /** 候选解的残差平方值。 */
        f: number }[] = [];
    const evalPoint = 
        /**
         * 用于有限差分偏导的 120 旋转面点求值包装。
         * @param u 母线参数
         * @param v 旋转角（弧度）
         */
        (u: number, v: number): Vec3 => rotatePointAroundAxis(gen.eval(u), origin, axis, v);
    for (const m of minima) {
        const info = evalU(m.x);
        if (info.f > Math.max(tol2 * 256, 1e-12 * scale * scale)) continue;
        let v: number;
        if (info.rC <= 1e-10 * scale) {
            if (rP > 1e-6 * scale) continue;
            // 母线上的轴点：所有角度映射到同一点，取提示角或起始角
            v = hint ? clamp(hint[1], sa, ta) : sa;
        } else {
            let theta = phiP - info.phiC;
            // 归入 [sa, sa+2π)
            const k = Math.ceil((sa - theta) / (Math.PI * 2) - 1e-12);
            theta += k * Math.PI * 2;
            if (theta > ta + 1e-6 && !fullTurn) {
                // 尝试减去一圈（跨 0 的分支）
                theta -= Math.PI * 2;
            }
            if (theta < sa - 1e-6 || theta > ta + 1e-6) continue;
            v = clamp(theta, sa, ta);
        }
        const q = evalPoint(m.x, v);
        const ex = target[0] - q[0], ey = target[1] - q[1], ez = target[2] - q[2];
        const f = ex * ex + ey * ey + ez * ez;
        if (f <= Math.max(tol2 * 64, 1e-11 * scale * scale)) candidates.push({ u: m.x, v, f });
    }
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => a.f - b.f);
    if (hint) {
        let chosen = candidates[0], bestScore = Infinity;
        const spanU = Math.max(1e-9, gen.domain[1] - gen.domain[0]);
        const spanV = Math.max(1e-9, ta - sa);
        for (const c of candidates) {
            if (c.f > Math.max(candidates[0].f * 16, tol2 * 64)) continue;
            const score = Math.hypot((c.u - hint[0]) / spanU, (c.v - hint[1]) / spanV);
            if (score < bestScore) { bestScore = score; chosen = c; }
        }
        return [chosen.u, chosen.v];
    }
    return [candidates[0].u, candidates[0].v];
}

interface PolylineSampler {
    /**
     * 按归一化弧长参数 `t` 在折线上插值得到三维点。
     * @param t 归一化弧长参数（0..1）
     */
    at(t: number): Vec3;
    /** 采样折线的总弧长。 */
    length: number;
}

/**
 * 由三维采样折线构造采样器：预计算累积弧长并支持按归一化弧长插值。
 * @param points 折线三维点列表
 */
function makePolylineSampler(points: Vec3[]): PolylineSampler {
    const pts = points.length > 0 ? points : [[0, 0, 0] as Vec3];
    const cum = new Float64Array(pts.length);
    for (let i = 1; i < pts.length; i++) cum[i] = cum[i - 1] + distance3(pts[i - 1], pts[i]);
    const total = cum[pts.length - 1];
    return {
        length: total,
        /**
         * 按归一化弧长 `t` 在折线上插值得到三维点（`t` 超界时夹到端点）。
         * @param t 归一化弧长参数（0..1）
         */
        at(t: number): Vec3 {
            if (pts.length === 1 || !(total > 1e-15)) return [pts[0][0], pts[0][1], pts[0][2]];
            const d = clamp(t, 0, 1) * total;
            let lo = 0, hi = pts.length - 1;
            while (lo + 1 < hi) {
                const mid = (lo + hi) >> 1;
                if (cum[mid] <= d) lo = mid; else hi = mid;
            }
            const segLen = cum[hi] - cum[lo];
            const f = segLen > 1e-15 ? (d - cum[lo]) / segLen : 0;
            const a = pts[lo], b = pts[hi];
            return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
        }
    };
}

/**
 * 用 Rodrigues 公式将点绕给定轴旋转指定角度。
 * @param point 待旋转的三维点
 * @param origin 旋转轴上的原点
 * @param axis 旋转轴方向（单位向量）
 * @param angle 旋转角（弧度）
 */
function rotatePointAroundAxis(point: Vec3, origin: Vec3, axis: Vec3, angle: number): Vec3 {
    const rel = vecSub(point, origin);
    const c = Math.cos(angle), s = Math.sin(angle);
    const cr = vecCross(axis, rel);
    const d = vecDot(axis, rel) * (1 - c);
    return [
        origin[0] + rel[0] * c + cr[0] * s + axis[0] * d,
        origin[1] + rel[1] * c + cr[1] * s + axis[1] * d,
        origin[2] + rel[2] * c + cr[2] * s + axis[2] * d
    ];
}

/**
 * 将三维点列追加到目标数组；若首点与已有末点在容差内重合则跳过重复首点。
 * @param target 原地追加的目标点列
 * @param points 待拼接的三维点列
 */
function appendPointsStitched(target: Vec3[], points: Vec3[]): void {
    if (points.length === 0) return;
    if (target.length === 0) {
        target.push(...points);
        return;
    }
    const last = target[target.length - 1];
    const tol = 1e-7 * Math.max(1, Math.abs(last[0]), Math.abs(last[1]), Math.abs(last[2]));
    if (distance3(last, points[0]) <= tol) target.push(...points.slice(1));
    else target.push(...points);
}

/**
 * 将二维点列追加到目标数组；若首点与已有末点在容差内重合则跳过重复首点。
 * @param target 原地追加的目标点列
 * @param points 待拼接的二维点列
 */
function appendPoints2DStitched(target: Vec2[], points: Vec2[]): void {
    if (points.length === 0) return;
    if (target.length === 0) {
        target.push(...points);
        return;
    }
    const last = target[target.length - 1];
    const tol = 1e-7 * Math.max(1, Math.abs(last[0]), Math.abs(last[1]));
    if (Math.hypot(last[0] - points[0][0], last[1] - points[0][1]) <= tol) target.push(...points.slice(1));
    else target.push(...points);
}

/**
 * 在 128 曲面参数域内反求三维点的 `(u,v)`：使用数值粗网格搜索加阻尼 Gauss-Newton，残差过大时返回 `null`。
 * @param surface IGES 128 NURBS 曲面数据
 * @param target 目标三维点（曲面局部空间）
 * @param hint 可选的上一个参数解
 */
function invertNurbsSurface(surface: IgesNurbsSurfaceData, target: Vec3, hint?: [number, number]): [number, number] | null {
    return invertParamSurfaceNumerically(
        (u, v) => evaluateNurbsSurface(surface, u, v),
        { u0: surface.domainU[0], u1: surface.domainU[1], v0: surface.domainV[0], v1: surface.domainV[1] },
        target,
        hint,
        10,
        (u, v) => {
            const d = evaluateNurbsSurfaceDerivatives(surface, u, v);
            return { du: d.du, dv: d.dv };
        }
    );
}

// ---------------------------------------------------------------------------
// 预扫描（不支持的实体类型 / 不支持的 form）
// ---------------------------------------------------------------------------

interface PrescanResult {
    /** 预扫描发现的不支持实体类型号列表（最多保留 128 种）。 */
    unsupportedEntityTypes: number[];
    /** 不支持实体按类型号统计的数量表。 */
    unsupportedEntityCounts: { [type: number]: number };
    /** 不支持实体总数（不受样本截断影响）。 */
    unsupportedEntityTotal: number;
    /** 不支持类型样本是否被截断。 */
    unsupportedTruncated: boolean;
    /** 按 `type/form` 键统计的已知类型但不支持 Form 的实体数量。 */
    skippedFormCounts: { [key: string]: number };
    /** 被跳过 Form 的实体总数。 */
    skippedFormTotal: number;
    /** 被跳过 Form 的统计键样本是否被截断。 */
    skippedFormTruncated: boolean;
    /** 按实体类型号统计的实体数量表。 */
    entityCounts: { [type: number]: number };
    /** 实体数量统计表是否被截断。 */
    entityCountsTruncated: boolean;
    /** 308 子图定义实体的 DE 序号集合。 */
    subfigureDefinitions: Set<number>;
    /** 被 408 子图实例实际引用的 308 定义 DE 序号集合。 */
    instantiatedDefinitions: Set<number>;
}

/**
 * 判断给定 IGES 类型号与 Form 是否属于加载器支持的实体形式。
 * @param type IGES 实体类型号
 * @param form 实体 Form 编号
 */
function isSupportedForm(type: number, form: number): boolean {
    switch (type) {
        case 100: return form === 0;
        case 102: return form === 0;
        case 104: return form >= 0 && form <= 3;
        case 106: return form === 1 || form === 2 || form === 3 || form === 11 || form === 12 || form === 13 || form === 63;
        case 108: return form === -1 || form === 0 || form === 1;
        case 110: return form === 0 || form === 1 || form === 2;
        case 112: return form === 0;
        case 114: return form === 0;
        case 116: return form === 0;
        case 118: return form === 0 || form === 1;
        case 120: return form === 0;
        case 122: return form === 0;
        case 123: return form === 0;
        case 124: return form === 0 || form === 1 || form === 10 || form === 11 || form === 12;
        case 126: return form >= 0 && form <= 5;
        case 128: return form >= 0 && form <= 9;
        case 140: return form === 0;
        case 150:
        case 152:
        case 154:
        case 156:
        case 158:
        case 160:
        case 164:
        case 168: return form === 0;
        case 162: return form === 0 || form === 1;
        case 180: return form === 0 || form === 1;
        case 182: return form === 0;
        case 184: return form === 0 || form === 1;
        case 141: return form === 0;
        case 142: return form === 0;
        case 143: return form === 0;
        case 144: return form === 0;
        case 186: return form === 0;
        case 190: return form === 0 || form === 1;
        case 192: return form === 0 || form === 1;
        case 194: return form === 0 || form === 1;
        case 196: return form === 0 || form === 1;
        case 198: return form === 0 || form === 1;
        case 308: return form === 0;
        case 314: return form === 0;
        // IGES 5.3 定义了 402 Form 1..16 与 18..21（无 Form 0/17；2/6/8/10/11 见 Appendix F 废弃条目）
        case 402: return form >= 1 && form <= 21 && form !== 17;
        case 406: return form === 15 || form === 7 || form === 1;
        case 408: return form === 0;
        case 502: return form === 1;
        case 504: return form === 1;
        case 508: return form === 0 || form === 1;
        case 510: return form === 1;
        case 514: return form === 1 || form === 2;
        default: return false;
    }
}

/**
 * 预扫描实体表，统计不支持类型、跳过 Form、各类型实体数，以及 308 子图定义与 408 实例引用关系。
 * @param file 已解析的 IGES 文件
 */
function prescan(file: IGESParsedFile): PrescanResult {
    const unsupportedEntityTypes: number[] = [];
    const unsupportedEntityCounts: { [type: number]: number } = {};
    let unsupportedEntityTotal = 0;
    let unsupportedTruncated = false;
    const skippedFormCounts: { [key: string]: number } = {};
    let skippedFormTotal = 0;
    let skippedFormTruncated = false;
    const entityCounts: { [type: number]: number } = {};
    const entityCountKeys = new Set<string>();
    let entityCountsTruncated = false;
    const subfigureDefinitions = new Set<number>();
    const instantiatedDefinitions = new Set<number>();

    for (const de of file.directoryEntries.values()) {
        if (de.type === 0) continue;
        if (entityCounts[de.type] === undefined) {
            if (entityCountKeys.size < 512) {
                entityCountKeys.add(String(de.type));
                entityCounts[de.type] = 1;
            } else {
                entityCountsTruncated = true;
            }
        } else {
            entityCounts[de.type] = entityCounts[de.type] + 1;
        }
        if (!SUPPORTED_ENTITY_TYPES.has(de.type)) {
            unsupportedEntityTotal++;
            const prev = unsupportedEntityCounts[de.type];
            if (prev === undefined) {
                if (unsupportedEntityTypes.length < IGES_LIMITS.maxUnsupportedTypes) {
                    unsupportedEntityTypes.push(de.type);
                    unsupportedEntityCounts[de.type] = 1;
                } else {
                    unsupportedTruncated = true;
                }
            } else {
                unsupportedEntityCounts[de.type] = prev + 1;
            }
            continue;
        }
        if (!isSupportedForm(de.type, de.form)) {
            const key = `${de.type}/${de.form}`;
            if (skippedFormCounts[key] !== undefined) {
                skippedFormCounts[key] = skippedFormCounts[key] + 1;
            } else if (Object.keys(skippedFormCounts).length < 128) {
                skippedFormCounts[key] = 1;
            } else {
                skippedFormTruncated = true;
            }
            skippedFormTotal++;
            continue;
        }
        if (de.type === 308) subfigureDefinitions.add(de.seq);
    }
    // 收集 308 成员中被 408 引用的定义（仅用于未引用定义告警）
    for (const entity of file.entities.values()) {
        if (entity.type === 408) {
            const def = entity.params[0];
            if (def && def.kind === "int" && def.value) instantiatedDefinitions.add(def.value);
            else if (def && def.kind === "real" && Number.isInteger(def.value) && def.value) instantiatedDefinitions.add(def.value!);
        }
    }
    return {
        unsupportedEntityTypes: unsupportedEntityTypes.sort((a, b) => a - b),
        unsupportedEntityCounts,
        unsupportedEntityTotal,
        unsupportedTruncated,
        skippedFormCounts,
        skippedFormTotal,
        skippedFormTruncated,
        entityCounts,
        entityCountsTruncated,
        subfigureDefinitions,
        instantiatedDefinitions
    };
}

// ---------------------------------------------------------------------------
// 主构建流程
// ---------------------------------------------------------------------------

/**
 * 由已解析文件与加载选项构建最终 IGES 模型：预扫描、记录单位与版本、发射根实体、汇总 metadata 并转为 TypedArrays。
 * @param file 已解析的 IGES 文件
 * @param options IGES 扩展加载选项
 */
function buildModel(file: IGESParsedFile, options: IGESLoadOptions): Model {
    const global = file.global;
    const modelName = options.name
        || (global.fileName ? basenameFromPath(global.fileName.replace(/[/\\]/g, "/")).replace(/\.(?:igs|iges)$/i, "") : "")
        || "IGES";
    const model = createEmptyModel(modelName, "iges");
    const ctx = new BuildContext(file, model, options);

    // 单位（仅 metadata，不缩放坐标）
    let unit = "unknown";
    let unitScaleToMm: number | null = null;
    const unitEntry = IGES_UNITS[global.unitFlag];
    if (global.unitFlag === 3) {
        unit = "custom";
        const custom = resolveCustomUnitScale(global.unitName);
        unitScaleToMm = Number.isFinite(custom) ? custom : null;
        if (unitScaleToMm === null) {
            ctx.warn(`Global 单位标志为 3（自定义单位 "${global.unitName}"），无法映射到 mm，metadata.unitScaleToMm 为 null。`);
        }
    } else if (unitEntry) {
        unit = unitEntry.name;
        unitScaleToMm = Number.isFinite(unitEntry.scaleToMm) ? unitEntry.scaleToMm : null;
    } else {
        ctx.warn(`Global 单位标志 ${global.unitFlag} 超出 IGES 5.3 定义（1..11），单位记为 unknown，unitScaleToMm 为 null。`);
    }

    const versionName = IGES_VERSION_NAMES[global.versionFlag] ?? String(global.versionFlag);
    const scan = prescan(file);
    if (scan.unsupportedEntityTotal > 0) {
        ctx.warn(`已跳过 ${scan.unsupportedEntityTotal} 个不支持的实体（${scan.unsupportedEntityTypes.length} 种类型，详见 metadata.unsupportedEntityCounts）。`);
    }
    if (scan.skippedFormTotal > 0) {
        ctx.warn(`已跳过 ${scan.skippedFormTotal} 个已知类型但不支持 form 的实体（详见 metadata.skippedFormCounts）。`);
    }
    for (const defSeq of scan.subfigureDefinitions) {
        if (!scan.instantiatedDefinitions.has(defSeq)) {
            ctx.subfigures.unreferencedDefinitions++;
            ctx.limitOnce(`308-unreferenced-${defSeq}`, `IGES 308 DE #${defSeq}: 子图定义未被任何 408 实例引用，按规范不独立显示。`);
        }
    }

    ctx.consumed = ctx.computeConsumed();
    const consumed = ctx.consumed;

    // 根实体发射
    for (const deSeq of file.order) {
        const entity = file.entities.get(deSeq);
        if (!entity) continue;
        if (consumed.has(deSeq)) continue;
        if (!ROOT_ENTITY_TYPES.has(entity.type)) continue;
        if (!isSupportedForm(entity.type, entity.form)) continue;
        if (entity.type === 196 || entity.type === 198) {
            // 仅 Form 0/1 的完整解析曲面可独立采样
        }
        let partName: string;
        if (entity.type === 408) {
            // 408 的显示名：优先 406 名称，其次 308 名称 + #实例号，再其次 DE 标签
            const propName = ctx.getPropertyName(entity);
            let name = propName;
            if (!name) {
                const def = ctx.tryEntity(readPointer(entity.params, 0, entityContext(entity), "DE(308)"));
                if (def && def.type === 308) {
                    const dp = def.params;
                    let defName = "";
                    if (dp.length > 1 && dp[1].kind === "string") defName = (dp[1].text ?? "").trim();
                    if (defName) name = `${defName}#${deSeq}`;
                }
            }
            if (!name) name = ctx.getMeshName(entity, `IGES Instance #${deSeq}`);
            partName = name;
        } else {
            partName = ctx.getMeshName(entity);
        }
        const part: BuildPart = { builder: new MeshBuilder(), curves: [], name: partName };
        try {
            if (entity.type === 408) {
                ctx.emitSubfigureInstance(part, deSeq, null, 0);
            } else {
                ctx.emitEntityInto(part, deSeq, null, 0);
            }
        } catch (error) {
            // 为错误补充根实体上下文后重新抛出
            if (error instanceof Error && !error.message.includes("IGES")) {
                throw new Error(`IGES 实体 DE #${deSeq} (类型 ${entity.type}): ${error.message}`);
            }
            throw error;
        }
        // 406 Form 15 名称属性在实体发射（尾部指针组解析）后才可用，故在发射后确定最终网格名。
        if (entity.type === 408) {
            const propName = ctx.getPropertyName(entity);
            if (propName) part.name = propName;
        } else {
            part.name = ctx.getMeshName(entity, part.name);
        }
        if (part.builder.vertexCount === 0) continue;
        const mesh: Mesh = part.builder.build(part.name, GeometryType.Mesh);
        if (part.curves.length > 0) mesh.curves = part.curves;
        model.meshes.push(mesh);
    }

    // metadata
    const combinedWarnings = [...file.warnings, ...ctx.warnings];
    const combinedLimitations = [...file.limitations, ...ctx.limitations];
    const directorySample: any[] = [];
    const sampleLimit = IGES_LIMITS.maxDirectorySample;
    for (let i = 0; i < file.order.length && directorySample.length < sampleLimit; i++) {
        const de = file.directoryEntries.get(file.order[i]);
        if (!de) continue;
        directorySample.push({
            de: de.seq,
            type: de.type,
            form: de.form,
            paramPointer: de.paramPointer,
            paramLineCount: de.paramLineCount,
            transformPointer: de.transformPointer,
            structure: de.structure,
            lineFont: de.lineFont,
            level: de.level,
            view: de.view,
            labelDisplay: de.labelDisplay,
            lineWeight: de.lineWeight,
            color: de.color,
            label: de.label,
            subscript: de.subscript,
            status: { ...de.status }
        });
    }
    model.metadata = {
        format: "iges",
        version: versionName,
        versionFlag: global.versionFlag,
        declaredVersionFlag: (global as any).declaredVersionFlag ?? global.versionFlag,
        unit,
        unitFlag: global.unitFlag,
        unitName: global.unitName,
        unitScaleToMm,
        modelSpaceScale: global.modelSpaceScale,
        upAxis: "Z",
        coordinatesUnscaled: true,
        minimumResolution: global.minimumResolution,
        approximateMaximumCoordinate: global.approximateMaximumCoordinate,
        senderProduct: global.senderProduct,
        fileName: global.fileName,
        nativeSystem: global.nativeSystem,
        preprocessorVersion: global.preprocessorVersion,
        receiverProduct: global.receiverProduct,
        generationDate: global.generationDate,
        modelDate: global.modelDate,
        author: global.author,
        organization: global.organization,
        draftingStandard: global.draftingStandard,
        applicationProtocol: global.applicationProtocol,
        integerBits: global.integerBits,
        singlePrecision: { magnitude: global.singlePrecisionMagnitude, significance: global.singlePrecisionSignificance },
        doublePrecision: { magnitude: global.doublePrecisionMagnitude, significance: global.doublePrecisionSignificance },
        maxLineWeightGradations: global.maxLineWeightGradations,
        maxLineWeightWidth: global.maxLineWeightWidth,
        delimiters: { parameter: global.parameterDelimiter, record: global.recordDelimiter },
        startText: file.startText,
        counts: file.counts,
        entityCounts: scan.entityCounts,
        entityCountsTruncated: scan.entityCountsTruncated,
        unsupportedEntityTypes: scan.unsupportedEntityTypes,
        unsupportedEntityCounts: scan.unsupportedEntityCounts,
        unsupportedEntityTotal: scan.unsupportedEntityTotal,
        unsupportedEntityTypesTruncated: scan.unsupportedTruncated,
        skippedFormCounts: scan.skippedFormCounts,
        skippedFormTotal: scan.skippedFormTotal,
        skippedFormTruncated: scan.skippedFormTruncated,
        entities: directorySample,
        entityDirectoryTruncated: file.order.length > directorySample.length,
        colors: { definitions314: ctx.colors314Count },
        brep: { ...ctx.brep },
        brepRepair: { ...ctx.brepRepair },
        subfigures: { ...ctx.subfigures, definitions: scan.subfigureDefinitions.size },
        associativity: {
            ...ctx.associativity,
            recordCount: ctx.associativityRecordTotal,
            recordsTruncated: ctx.associativityRecordsTruncated,
            records: ctx.associativityRecords
        },
        displayConventions: { ...ctx.displayConventions },
        igesOptions: {
            repairBrepTopology: options.repairBrepTopology !== false,
            pcurveParameterization: options.pcurveParameterization ?? "auto",
            pcurveAngleUnits: options.pcurveAngleUnits ?? "auto",
            csgAdaptive: options.csgAdaptive !== false
        },
        csg: { ...ctx.csg },
        surfaceSamples: ctx.surfaceSamples,
        surfaceSampleCount: ctx.surfaceSampleCount,
        curveSamples: ctx.curveSamples,
        curveSampleCount: ctx.curveSampleCount,
        warnings: combinedWarnings.slice(0, IGES_LIMITS.maxWarnings),
        warningCount: file.warningCount + ctx.warningCount,
        limitations: combinedLimitations.slice(0, IGES_LIMITS.maxWarnings),
        limitationCount: file.limitationCount + ctx.limitationCount
    };

    return toTypedArrays(model);
}

// ---------------------------------------------------------------------------
// 公共 Loader
// ---------------------------------------------------------------------------

/**
 * IGES 5.3 / 6.0 Fixed ASCII 加载器。
 *
 * - `parse()` 同步解析文本（或按 BOM/UTF-8 解码的二进制输入），返回统一 Model；
 * - `load()` 通过通用资源解析器（fetch / resourceLoader / resolveResource / resources）
 *   读取主文件后调用 `parse()`，支持 options.signal / baseUrl / name。
 */
export class IGESLoader {
    /**
     * 解析 IGES 文本或字节输入。
     * @param content IGES 文本、ArrayBuffer 或 ArrayBufferView（UTF-8/UTF-16/Latin-1）。
     * @param options IGES 扩展加载选项（见 IGESLoadOptions）。
     */
    public parse(content: string | ArrayBuffer | ArrayBufferView, options: IGESLoadOptions = {}): Model {
        const text = decodeIgesInput(content, options.binary);
        const file = parseIgesText(text);
        return buildModel(file, options);
    }

    /**
     * 通过通用资源解析器读取 URL 指向的 IGES 文件并以二进制模式取回原始字节，再统一解码、解析并构建模型；支持 `baseUrl`、`signal` 与自定义资源加载选项。
     * @param url 主 IGES 文件的 URL 或 data URL
     * @param options IGES 扩展加载选项
     */
    public async load(url: string, options: IGESLoadOptions = {}): Promise<Model> {
        // 以 binary=true 读取主文件：fetch 走 arrayBuffer，随后统一交给 decodeIgesInput
        // 做 UTF-8/UTF-16 BOM 与 Latin-1 回退解码（避免先 response.text() 丢失旧 CAD 的 Latin-1 字节）
        const data = await requireResource(url, options, options.baseUrl, true);
        const model = this.parse(data, options);
        if (!options.name) {
            const fileName = /^data:/i.test(url) ? "" : basenameFromPath(url);
            model.name = fileName || model.name || "IGES";
        }
        return model;
    }
}

export default IGESLoader;
