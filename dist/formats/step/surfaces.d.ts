/**
 * STEP 曲面求值器（解析二次曲面、扫掠/旋转曲面以及张量积 NURBS 曲面），
 * 提供一阶偏导、法线与三维→UV 投影，用于在参数空间中裁剪面的边界环。
 */
import { type Curve3DLike, type Vec2, type Vec3 } from "./curves.js";
export type { Vec2, Vec3 };
export interface PlacementBasis {
    /** 平面局部坐标系原点在世界坐标中的位置。 */
    origin: Vec3;
    /** 局部 X 轴单位向量。 */
    xAxis: Vec3;
    /** 局部 Y 轴单位向量。 */
    yAxis: Vec3;
    /** 局部 Z 轴单位向量。 */
    zAxis: Vec3;
}
export interface SurfaceEvalResult {
    /** 参数点处的三维曲面点。 */
    point: Vec3;
    /** 对 u 的一阶偏导数。 */
    du: Vec3;
    /** 对 v 的一阶偏导数。 */
    dv: Vec3;
    /** 单位法线；在退化参数点（如球面极点）为 null。 */
    normal: Vec3 | null;
    /** 该参数点是否有效；包装曲面折叠到自身时（如偏移距离超过曲率半径的 OFFSET_SURFACE）为 false，undefined 视为有效。 */
    valid?: boolean;
}
export interface SurfaceProjection {
    /** 投影得到的 u 参数。 */
    u: number;
    /** 投影得到的 v 参数。 */
    v: number;
    /** 投影残差 |S(u, v) - point|。 */
    residual: number;
}
export interface StepSurfaceEvaluator {
    /** 曲面类型标识（如 PLANE、B_SPLINE_SURFACE）。 */
    readonly kind: string;
    /** u 方向为周期参数时的周期（如圆柱为 2π）。 */
    readonly uPeriodic?: number;
    /** v 方向为周期参数时的周期（如圆环为 2π）。 */
    readonly vPeriodic?: number;
    /** 可选的 u 有限参数域，供有限差分与投影包装使用。 */
    readonly uDomain?: readonly [number, number];
    /** 可选的 v 有限参数域。 */
    readonly vDomain?: readonly [number, number];
    /** 曲面固有的 UV 裁剪环（CURVE_BOUNDED_SURFACE 或分段曲面）。 */
    readonly trimLoops?: readonly ParametricTrimLoop[];
    /** 曲面是否可能包含需要自适应裁剪的折叠或无效参数区域。 */
    readonly hasInvalidRegions?: boolean;
    /**
     * 在参数 (u, v) 处求曲面点、一阶偏导数与单位法线。
     * @param u u 参数。
     * @param v v 参数。
     */
    evaluate(u: number, v: number): SurfaceEvalResult;
    /**
     * 求三维点在曲面上的最近投影，返回 (u, v) 与残差 |S(u,v) - point|；无法投影时返回 null。
     * @param point 待投影的三维点。
     * @param hintU 可选的 u 参数初始提示。
     * @param hintV 可选的 v 参数初始提示。
     */
    project(point: Vec3, hintU?: number, hintV?: number): SurfaceProjection | null;
}
export interface ParametricTrimLoop {
    /** UV 参数域内裁剪环的顶点序列。 */
    points: Vec2[];
    /** 该环是否为外环。 */
    isOuter?: boolean;
    /** 裁剪环类型：外环、内环或隐式边界。 */
    kind?: "outer" | "inner" | "implicit";
}
export interface RectangularCompositeSegment {
    /** 该矩形段的底层曲面求值器。 */
    surface: StepSurfaceEvaluator;
    /** 是否保持底层曲面的 u 参数方向。 */
    uSense: boolean;
    /** 是否保持底层曲面的 v 参数方向。 */
    vSense: boolean;
}
/**
 * 按行向量约定用 4×4 矩阵变换三维点（含平移）。
 * @param matrix 4×4 变换矩阵。
 * @param p 待变换的三维点。
 */
export declare function transformPointMat4(matrix: ArrayLike<number>, p: Vec3): Vec3;
/**
 * 用 4×4 矩阵变换三维方向向量（忽略平移分量）。
 * @param matrix 4×4 变换矩阵。
 * @param v 方向向量。
 */
export declare function transformVectorMat4(matrix: ArrayLike<number>, v: Vec3): Vec3;
export interface NurbsSurfaceData {
    /** u 方向的样条次数。 */
    degreeU: number;
    /** v 方向的样条次数。 */
    degreeV: number;
    /** 控制点网格 controlPoints[u][v]。 */
    controlPoints: Vec3[][];
    /** 控制点权重网格 weights[u][v]；非有理曲面为 null。 */
    weights: number[][] | null;
    /** u 方向的完整结点向量。 */
    knotsU: number[];
    /** v 方向的完整结点向量。 */
    knotsV: number[];
    /** u 方向是否闭合。 */
    uClosed: boolean;
    /** v 方向是否闭合。 */
    vClosed: boolean;
}
/**
 * 三维向量相加。
 * @param a 第一个向量。
 * @param b 第二个向量。
 */
export declare function add3(a: Vec3, b: Vec3): Vec3;
/**
 * 三维向量相减。
 * @param a 被减向量。
 * @param b 减去的向量。
 */
export declare function sub3(a: Vec3, b: Vec3): Vec3;
/**
 * 三维向量数乘。
 * @param a 向量。
 * @param s 缩放因子。
 */
export declare function scale3(a: Vec3, s: number): Vec3;
/**
 * 计算两个三维向量的点积。
 * @param a 第一个向量。
 * @param b 第二个向量。
 */
export declare function dot3(a: Vec3, b: Vec3): number;
/**
 * 计算两个三维向量的叉积。
 * @param a 第一个向量。
 * @param b 第二个向量。
 */
export declare function cross3(a: Vec3, b: Vec3): Vec3;
/**
 * 计算三维向量的欧氏长度。
 * @param a 向量。
 */
export declare function length3(a: Vec3): number;
/**
 * 将三维向量归一化为单位向量；零向量或非有限长度返回 null。
 * @param a 待归一化的向量。
 */
export declare function normalize3(a: Vec3): Vec3 | null;
/**
 * 计算两点间的欧氏距离。
 * @param a 第一个点。
 * @param b 第二个点。
 */
export declare function distance3(a: Vec3, b: Vec3): number;
/**
 * 创建平面求值器：S(u,v) = origin + u·xAxis + v·yAxis。
 * @param basis 平面的放置基底。
 */
export declare function createPlaneEvaluator(basis: PlacementBasis): StepSurfaceEvaluator;
/**
 * 创建圆柱面求值器：S(u,v) = O + R(cos u·X + sin u·Y) + v·Z。
 * @param basis 放置基底（局部 Z 轴为圆柱轴）。
 * @param radius 圆柱半径。
 */
export declare function createCylinderEvaluator(basis: PlacementBasis, radius: number): StepSurfaceEvaluator;
/**
 * 创建圆锥面求值器：S(u,v) = O + (R + v·tan a)(cos u·X + sin u·Y) + v·Z。
 * @param basis 放置基底（局部 Z 轴为圆锥轴）。
 * @param radius 参考平面 v=0 处的半径。
 * @param semiAngle 半顶角（弧度）。
 */
export declare function createConeEvaluator(basis: PlacementBasis, radius: number, semiAngle: number): StepSurfaceEvaluator;
/**
 * 创建球面求值器：S(u,v) = O + R cos v(cos u·X + sin u·Y) + R sin v·Z。
 * @param basis 球心与坐标轴基底。
 * @param radius 球半径。
 */
export declare function createSphereEvaluator(basis: PlacementBasis, radius: number): StepSurfaceEvaluator;
/**
 * 创建圆环面求值器：S(u,v) = O + (R + r cos v)(cos u·X + sin u·Y) + r sin v·Z。
 * @param basis 圆环中心与轴线基底。
 * @param majorRadius 主半径 R。
 * @param minorRadius 管半径 r。
 */
export declare function createTorusEvaluator(basis: PlacementBasis, majorRadius: number, minorRadius: number): StepSurfaceEvaluator;
/**
 * 创建线性拉伸面求值器：S(u,v) = C(u) + v·direction。
 * @param curve 轮廓曲线 C(u)。
 * @param direction 拉伸方向向量（v 以该向量的长度为单位）。
 */
export declare function createExtrusionEvaluator(curve: Curve3DLike, direction: Vec3): StepSurfaceEvaluator;
/**
 * 创建旋转面求值器：S(u,v) = Rot(K, v)·(C(u) - A) + A。
 * @param curve 母线曲线。
 * @param axisOrigin 旋转轴上的一个点 A。
 * @param axisDir 旋转轴方向 K。
 */
export declare function createRevolutionEvaluator(curve: Curve3DLike, axisOrigin: Vec3, axisDir: Vec3): StepSurfaceEvaluator;
/**
 * 求（有理）张量积 NURBS 曲面在 (u, v) 处的点、一阶偏导与法线，参数先钳制到定义域。
 * @param data NURBS 曲面数据。
 * @param uInput u 参数。
 * @param vInput v 参数。
 */
export declare function evaluateNurbsSurface(data: NurbsSurfaceData, uInput: number, vInput: number): SurfaceEvalResult;
/**
 * 为 NURBS 曲面创建求值器：内置带阻尼的牛顿投影与全局粗搜索，并推断周期闭合性。
 * @param data NURBS 曲面数据。
 */
export declare function createNurbsSurfaceEvaluator(data: NurbsSurfaceData): StepSurfaceEvaluator;
/**
 * 创建偏移面求值器：S_offset(u,v) = S_basis + distance·N_basis，并通过局部 Jacobian 检测折叠区域。
 * @param basis 基曲面求值器。
 * @param distance 沿基曲面法线的偏移距离（可正可负）。
 */
export declare function createOffsetSurfaceEvaluator(basis: StepSurfaceEvaluator, distance: number): StepSurfaceEvaluator;
/**
 * 创建矩形裁剪（重参数化）曲面求值器：将基曲面的 [u1,u2]×[v1,v2] 重映射到 [0,|Δu|]×[0,|Δv|]，并支持按 usense/vsense 反转方向；任一向跨度退化时返回 null。
 * @param basis 基曲面求值器。
 * @param u1 基曲面 u 下限。
 * @param u2 基曲面 u 上限。
 * @param v1 基曲面 v 下限。
 * @param v2 基曲面 v 上限。
 * @param usense 是否保持基曲面的 u 参数方向。
 * @param vsense 是否保持基曲面的 v 参数方向。
 */
export declare function createRectangularTrimmedSurfaceEvaluator(basis: StepSurfaceEvaluator, u1: number, u2: number, v1: number, v2: number, usense: boolean, vsense: boolean): StepSurfaceEvaluator | null;
/**
 * 创建经 4×4 矩阵（刚体或统一缩放）变换后的曲面副本求值器，配备逆转置法线变换与逆矩阵投影。
 * @param parent 原曲面求值器。
 * @param matrix 正向 4×4 变换矩阵。
 * @param inverseMatrix 对应的逆矩阵。
 */
export declare function createSurfaceReplicaEvaluator(parent: StepSurfaceEvaluator, matrix: ArrayLike<number>, inverseMatrix: ArrayLike<number>): StepSurfaceEvaluator;
/**
 * 创建 n_u × n_v 矩形复合曲面求值器：每个分段在单位参数方格与自身定义域之间线性映射，并可反转 u/v 方向。
 * @param segments 二维分段数组，segments[i][j] 为对应矩形段。
 */
export declare function createRectangularCompositeSurfaceEvaluator(segments: ReadonlyArray<ReadonlyArray<RectangularCompositeSegment>>): StepSurfaceEvaluator;
/**
 * 将带固有 UV 裁剪环的基曲面包装为 CURVE_BOUNDED_SURFACE 求值器。
 * @param basis 基曲面求值器。
 * @param trimLoops 曲面固有的参数域裁剪环。
 */
export declare function createCurveBoundedSurfaceEvaluator(basis: StepSurfaceEvaluator, trimLoops: ParametricTrimLoop[]): StepSurfaceEvaluator;
