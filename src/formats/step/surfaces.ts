/**
 * STEP 曲面求值器（解析二次曲面、扫掠/旋转曲面以及张量积 NURBS 曲面），
 * 提供一阶偏导、法线与三维→UV 投影，用于在参数空间中裁剪面的边界环。
 */
import {
    basisDerivs1,
    basisFuns,
    clampNumber,
    findSpan,
    type Curve3DLike,
    type Vec2,
    type Vec3
} from "./curves.js";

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
export function transformPointMat4(matrix: ArrayLike<number>, p: Vec3): Vec3 {
    return [
        p[0] * matrix[0] + p[1] * matrix[4] + p[2] * matrix[8] + matrix[12],
        p[0] * matrix[1] + p[1] * matrix[5] + p[2] * matrix[9] + matrix[13],
        p[0] * matrix[2] + p[1] * matrix[6] + p[2] * matrix[10] + matrix[14]
    ];
}

/**
 * 用 4×4 矩阵变换三维方向向量（忽略平移分量）。
 * @param matrix 4×4 变换矩阵。
 * @param v 方向向量。
 */
export function transformVectorMat4(matrix: ArrayLike<number>, v: Vec3): Vec3 {
    return [
        v[0] * matrix[0] + v[1] * matrix[4] + v[2] * matrix[8],
        v[0] * matrix[1] + v[1] * matrix[5] + v[2] * matrix[9],
        v[0] * matrix[2] + v[1] * matrix[6] + v[2] * matrix[10]
    ];
}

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
export function add3(a: Vec3, b: Vec3): Vec3 {
    return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

/**
 * 三维向量相减。
 * @param a 被减向量。
 * @param b 减去的向量。
 */
export function sub3(a: Vec3, b: Vec3): Vec3 {
    return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

/**
 * 三维向量数乘。
 * @param a 向量。
 * @param s 缩放因子。
 */
export function scale3(a: Vec3, s: number): Vec3 {
    return [a[0] * s, a[1] * s, a[2] * s];
}

/**
 * 计算两个三维向量的点积。
 * @param a 第一个向量。
 * @param b 第二个向量。
 */
export function dot3(a: Vec3, b: Vec3): number {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

/**
 * 计算两个三维向量的叉积。
 * @param a 第一个向量。
 * @param b 第二个向量。
 */
export function cross3(a: Vec3, b: Vec3): Vec3 {
    return [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0]
    ];
}

/**
 * 计算三维向量的欧氏长度。
 * @param a 向量。
 */
export function length3(a: Vec3): number {
    return Math.hypot(a[0], a[1], a[2]);
}

/**
 * 将三维向量归一化为单位向量；零向量或非有限长度返回 null。
 * @param a 待归一化的向量。
 */
export function normalize3(a: Vec3): Vec3 | null {
    const len = length3(a);
    if (!(len > 1e-15) || !Number.isFinite(len)) return null;
    return [a[0] / len, a[1] / len, a[2] / len];
}

/**
 * 计算两点间的欧氏距离。
 * @param a 第一个点。
 * @param b 第二个点。
 */
export function distance3(a: Vec3, b: Vec3): number {
    return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

/**
 * 将世界坐标点变换到放置基底的局部坐标系。
 * @param p 世界坐标点。
 * @param basis 放置基底。
 */
function toLocal(p: Vec3, basis: PlacementBasis): Vec3 {
    const d = sub3(p, basis.origin);
    return [dot3(d, basis.xAxis), dot3(d, basis.yAxis), dot3(d, basis.zAxis)];
}

/**
 * 将局部坐标还原为世界坐标点。
 * @param x 局部 X 坐标。
 * @param y 局部 Y 坐标。
 * @param z 局部 Z 坐标。
 * @param basis 放置基底。
 */
function fromLocal(x: number, y: number, z: number, basis: PlacementBasis): Vec3 {
    return [
        basis.origin[0] + x * basis.xAxis[0] + y * basis.yAxis[0] + z * basis.zAxis[0],
        basis.origin[1] + x * basis.xAxis[1] + y * basis.yAxis[1] + z * basis.zAxis[1],
        basis.origin[2] + x * basis.xAxis[2] + y * basis.yAxis[2] + z * basis.zAxis[2]
    ];
}

/**
 * 由偏导数 du × dv 求单位法线，退化时返回 null。
 * @param du 对 u 的偏导数。
 * @param dv 对 v 的偏导数。
 */
function normalFromDerivatives(du: Vec3, dv: Vec3): Vec3 | null {
    return normalize3(cross3(du, dv));
}

// ---------------------------------------------------------------------------
// 平面
// ---------------------------------------------------------------------------

/**
 * 创建平面求值器：S(u,v) = origin + u·xAxis + v·yAxis。
 * @param basis 平面的放置基底。
 */
export function createPlaneEvaluator(basis: PlacementBasis): StepSurfaceEvaluator {
    return {
        kind: "PLANE",
                /**
         * 求平面在参数 (u, v) 处的点、偏导与法线。
         * @param u 沿局部 X 轴的参数。
         * @param v 沿局部 Y 轴的参数。
         */
evaluate(u: number, v: number): SurfaceEvalResult {
            return {
                point: fromLocal(u, v, 0, basis),
                du: basis.xAxis,
                dv: basis.yAxis,
                normal: normalize3(cross3(basis.xAxis, basis.yAxis))
            };
        },
                /**
         * 将三维点投影到平面参数域，返回对应的 (u, v) 与离面残差。
         * @param p 待投影的三维点。
         */
project(p: Vec3): SurfaceProjection {
            const local = toLocal(p, basis);
            return { u: local[0], v: local[1], residual: Math.abs(local[2]) };
        }
    };
}

// ---------------------------------------------------------------------------
// 圆柱面：S(u,v) = O + R cos(u) X + R sin(u) Y + v Z
// ---------------------------------------------------------------------------

/**
 * 创建圆柱面求值器：S(u,v) = O + R(cos u·X + sin u·Y) + v·Z。
 * @param basis 放置基底（局部 Z 轴为圆柱轴）。
 * @param radius 圆柱半径。
 */
export function createCylinderEvaluator(basis: PlacementBasis, radius: number): StepSurfaceEvaluator {
    const r = Math.abs(radius);
    const evaluate =
        /**
         * 求圆柱面在 (u, v) 处的点、偏导与法线。
         * @param u 环绕角（弧度）。
         * @param v 轴向参数。
         */
        (u: number, v: number): SurfaceEvalResult => {
            const c = Math.cos(u), s = Math.sin(u);
            const radial: Vec3 = [
                c * basis.xAxis[0] + s * basis.yAxis[0],
                c * basis.xAxis[1] + s * basis.yAxis[1],
                c * basis.xAxis[2] + s * basis.yAxis[2]
            ];
            const tangent: Vec3 = [
                -s * basis.xAxis[0] + c * basis.yAxis[0],
                -s * basis.xAxis[1] + c * basis.yAxis[1],
                -s * basis.xAxis[2] + c * basis.yAxis[2]
            ];
            const point: Vec3 = [
                basis.origin[0] + r * radial[0] + v * basis.zAxis[0],
                basis.origin[1] + r * radial[1] + v * basis.zAxis[1],
                basis.origin[2] + r * radial[2] + v * basis.zAxis[2]
            ];
            return {
                point,
                du: scale3(tangent, r),
                dv: basis.zAxis,
                normal: radial
            };
    };
    return {
        kind: "CYLINDRICAL_SURFACE",
        uPeriodic: Math.PI * 2,
        evaluate,
                /**
         * 求三维点在圆柱面上的投影，返回 (u, v) 与残差；半径退化为零时返回 null。
         * @param p 待投影的三维点。
         */
project(p: Vec3): SurfaceProjection | null {
            const local = toLocal(p, basis);
            if (!(r > 0)) return null;
            const u = Math.atan2(local[1], local[0]);
            const v = local[2];
            const residual = distance3(evaluate(u, v).point, p);
            return { u, v, residual };
        }
    };
}

// ---------------------------------------------------------------------------
// 圆锥面：S(u,v) = O + (R + v tan(a)) (cos u X + sin u Y) + v Z
// ---------------------------------------------------------------------------

/**
 * 创建圆锥面求值器：S(u,v) = O + (R + v·tan a)(cos u·X + sin u·Y) + v·Z。
 * @param basis 放置基底（局部 Z 轴为圆锥轴）。
 * @param radius 参考平面 v=0 处的半径。
 * @param semiAngle 半顶角（弧度）。
 */
export function createConeEvaluator(basis: PlacementBasis, radius: number, semiAngle: number): StepSurfaceEvaluator {
    const tanA = Math.tan(semiAngle);
    const evaluate =
        /**
         * 求圆锥面在 (u, v) 处的点、偏导与法线。
         * @param u 环绕角（弧度）。
         * @param v 轴向参数。
         */
        (u: number, v: number): SurfaceEvalResult => {
            const c = Math.cos(u), s = Math.sin(u);
            const r = radius + v * tanA;
            const radial: Vec3 = [
                c * basis.xAxis[0] + s * basis.yAxis[0],
                c * basis.xAxis[1] + s * basis.yAxis[1],
                c * basis.xAxis[2] + s * basis.yAxis[2]
            ];
            const tangent: Vec3 = [
                -s * basis.xAxis[0] + c * basis.yAxis[0],
                -s * basis.xAxis[1] + c * basis.yAxis[1],
                -s * basis.xAxis[2] + c * basis.yAxis[2]
            ];
            const point: Vec3 = [
                basis.origin[0] + r * radial[0] + v * basis.zAxis[0],
                basis.origin[1] + r * radial[1] + v * basis.zAxis[1],
                basis.origin[2] + r * radial[2] + v * basis.zAxis[2]
            ];
            const du = scale3(tangent, r);
            const dv: Vec3 = [
                tanA * radial[0] + basis.zAxis[0],
                tanA * radial[1] + basis.zAxis[1],
                tanA * radial[2] + basis.zAxis[2]
            ];
            const normal = normalFromDerivatives(du, dv);
            return { point, du, dv, normal };
    };
    return {
        kind: "CONICAL_SURFACE",
        uPeriodic: Math.PI * 2,
        evaluate,
                /**
         * 求三维点在圆锥面上的投影（轴向坐标直接作为参数 v），返回 (u, v) 与残差。
         * @param p 待投影的三维点。
         */
project(p: Vec3): SurfaceProjection | null {
            const local = toLocal(p, basis);
            const u = Math.atan2(local[1], local[0]);
            // 轴向坐标直接就是圆锥面的参数 v。
            const v = local[2];
            const residual = distance3(evaluate(u, v).point, p);
            return { u, v, residual };
        }
    };
}

// ---------------------------------------------------------------------------
// 球面：S(u,v) = O + R cos(v)(cos u X + sin u Y) + R sin(v) Z
// u ∈ [0, 2π) 为经度，v ∈ [-π/2, π/2] 为纬度。
// ---------------------------------------------------------------------------

/**
 * 创建球面求值器：S(u,v) = O + R cos v(cos u·X + sin u·Y) + R sin v·Z。
 * @param basis 球心与坐标轴基底。
 * @param radius 球半径。
 */
export function createSphereEvaluator(basis: PlacementBasis, radius: number): StepSurfaceEvaluator {
    const r = Math.abs(radius);
    const evaluate =
        /**
         * 求球面在 (u, v) 处的点、偏导与法线（u 为经度，v 为纬度）。
         * @param u 经度角（弧度）。
         * @param v 纬度角（弧度）。
         */
        (u: number, v: number): SurfaceEvalResult => {
            const cu = Math.cos(u), su = Math.sin(u);
            const cv = Math.cos(v), sv = Math.sin(v);
            const radial: Vec3 = [
                cv * cu * basis.xAxis[0] + cv * su * basis.yAxis[0] + sv * basis.zAxis[0],
                cv * cu * basis.xAxis[1] + cv * su * basis.yAxis[1] + sv * basis.zAxis[1],
                cv * cu * basis.xAxis[2] + cv * su * basis.yAxis[2] + sv * basis.zAxis[2]
            ];
            const lonTangent: Vec3 = [
                -su * basis.xAxis[0] + cu * basis.yAxis[0],
                -su * basis.xAxis[1] + cu * basis.yAxis[1],
                -su * basis.xAxis[2] + cu * basis.yAxis[2]
            ];
            const latTangent: Vec3 = [
                -sv * cu * basis.xAxis[0] - sv * su * basis.yAxis[0] + cv * basis.zAxis[0],
                -sv * cu * basis.xAxis[1] - sv * su * basis.yAxis[1] + cv * basis.zAxis[1],
                -sv * cu * basis.xAxis[2] - sv * su * basis.yAxis[2] + cv * basis.zAxis[2]
            ];
            const point: Vec3 = [
                basis.origin[0] + r * radial[0],
                basis.origin[1] + r * radial[1],
                basis.origin[2] + r * radial[2]
            ];
            // 在极点处 du 会消失；径向方向正是极限意义下的精确法线。
            return {
                point,
                du: scale3(lonTangent, r * cv),
                dv: scale3(latTangent, r),
                normal: radial
            };
    };
    return {
        kind: "SPHERICAL_SURFACE",
        uPeriodic: Math.PI * 2,
        evaluate,
                /**
         * 求三维点在球面上的投影（极点处 u 取 0），返回 (u, v) 与残差。
         * @param p 待投影的三维点。
         */
project(p: Vec3): SurfaceProjection | null {
            const local = sub3(p, basis.origin);
            const len = length3(local);
            if (!(r > 0)) return null;
            const u = Math.atan2(dot3(local, basis.yAxis), dot3(local, basis.xAxis));
            const sinLat = clampNumber(dot3(local, basis.zAxis) / Math.max(len, 1e-30), -1, 1);
            const v = Math.asin(sinLat);
            const residual = distance3(evaluate(u, v).point, p);
            return { u, v, residual };
        }
    };
}

// ---------------------------------------------------------------------------
// 圆环面：S(u,v) = O + (R + r cos v)(cos u X + sin u Y) + r sin v Z
// ---------------------------------------------------------------------------

/**
 * 创建圆环面求值器：S(u,v) = O + (R + r cos v)(cos u·X + sin u·Y) + r sin v·Z。
 * @param basis 圆环中心与轴线基底。
 * @param majorRadius 主半径 R。
 * @param minorRadius 管半径 r。
 */
export function createTorusEvaluator(basis: PlacementBasis, majorRadius: number, minorRadius: number): StepSurfaceEvaluator {
    const R = Math.abs(majorRadius);
    const r = Math.abs(minorRadius);
    const evaluate =
        /**
         * 求圆环面在 (u, v) 处的点、偏导与法线。
         * @param u 绕主轴的环绕角（弧度）。
         * @param v 环绕管截面的角度（弧度）。
         */
        (u: number, v: number): SurfaceEvalResult => {
            const cu = Math.cos(u), su = Math.sin(u);
            const cv = Math.cos(v), sv = Math.sin(v);
            const ring = R + r * cv;
            const radial: Vec3 = [
                cu * basis.xAxis[0] + su * basis.yAxis[0],
                cu * basis.xAxis[1] + su * basis.yAxis[1],
                cu * basis.xAxis[2] + su * basis.yAxis[2]
            ];
            const tangentU: Vec3 = [
                -su * basis.xAxis[0] + cu * basis.yAxis[0],
                -su * basis.xAxis[1] + cu * basis.yAxis[1],
                -su * basis.xAxis[2] + cu * basis.yAxis[2]
            ];
            const tubeDir: Vec3 = [
                cv * radial[0] + sv * basis.zAxis[0],
                cv * radial[1] + sv * basis.zAxis[1],
                cv * radial[2] + sv * basis.zAxis[2]
            ];
            const point: Vec3 = [
                basis.origin[0] + ring * radial[0] + r * sv * basis.zAxis[0],
                basis.origin[1] + ring * radial[1] + r * sv * basis.zAxis[1],
                basis.origin[2] + ring * radial[2] + r * sv * basis.zAxis[2]
            ];
            // 偏导公式：du = ring · tangentU；dv = r · (-sin v · radial + cos v · Z)
            const dv: Vec3 = [
                r * (-sv * radial[0] + cv * basis.zAxis[0]),
                r * (-sv * radial[1] + cv * basis.zAxis[1]),
                r * (-sv * radial[2] + cv * basis.zAxis[2])
            ];
            return {
                point,
                du: scale3(tangentU, ring),
                dv,
                normal: normalize3(tubeDir)
            };
    };
    return {
        kind: "TOROIDAL_SURFACE",
        uPeriodic: Math.PI * 2,
        vPeriodic: Math.PI * 2,
        evaluate,
                /**
         * 求三维点在圆环面上的投影，返回 (u, v) 与残差。
         * @param p 待投影的三维点。
         */
project(p: Vec3): SurfaceProjection | null {
            const local = toLocal(p, basis);
            const rho = Math.hypot(local[0], local[1]);
            const u = Math.atan2(local[1], local[0]);
            const v = Math.atan2(local[2], rho - R);
            const residual = distance3(evaluate(u, v).point, p);
            return { u, v, residual };
        }
    };
}

// ---------------------------------------------------------------------------
// 辅助函数：扫掠曲面使用的一般曲线最近参数求解
// ---------------------------------------------------------------------------

/**
 * 求曲线上距给定点最近的参数与距离：优先调用曲线自带的 nearest，否则用粗网格与黄金分割搜索。
 * @param curve 目标曲线。
 * @param point 目标三维点。
 * @param hint 可选的初始参数提示。
 */
function nearestOnCurve(curve: Curve3DLike, point: Vec3, hint?: number): { 
    /** 最近点的曲线参数。 */
    t: number; 
    /** 目标点到最近曲线点的欧氏距离。 */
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
        if (d < bestDist) {
            bestDist = d;
            bestT = t;
        }
    }
    let low = Math.max(a, bestT - span / grid);
    let high = Math.min(b, bestT + span / grid);
    const phi = (Math.sqrt(5) - 1) / 2;
    let c = high - phi * (high - low);
    let d = low + phi * (high - low);
    let fc = dist(c);
    let fd = dist(d);
    for (let iter = 0; iter < 30; iter++) {
        if (fc < fd) {
            high = d;
            d = c;
            fd = fc;
            c = high - phi * (high - low);
            fc = dist(c);
        } else {
            low = c;
            c = d;
            fc = fd;
            d = low + phi * (high - low);
            fd = dist(d);
        }
        if (high - low <= 1e-12 * Math.max(1, span)) break;
    }
    const t = clampNumber((low + high) * 0.5, a, b);
    const dt = dist(t);
    return dt <= bestDist ? { t, distance: dt } : { t: bestT, distance: bestDist };
}

// ---------------------------------------------------------------------------
// 线性拉伸：S(u,v) = C(u) + v * D
// ---------------------------------------------------------------------------

/**
 * 创建线性拉伸面求值器：S(u,v) = C(u) + v·direction。
 * @param curve 轮廓曲线 C(u)。
 * @param direction 拉伸方向向量（v 以该向量的长度为单位）。
 */
export function createExtrusionEvaluator(curve: Curve3DLike, direction: Vec3): StepSurfaceEvaluator {
    const dLen2 = dot3(direction, direction);
    const curveSpan = curve.domain[1] - curve.domain[0];
    const curveStart = curve.evaluate(curve.domain[0]);
    const curveEnd = curve.evaluate(curve.domain[1]);
    const curveScale = Math.max(1, length3(curveStart), length3(curveEnd));
    const uPeriodic = curveSpan > 0 && distance3(curveStart, curveEnd) <= 1e-6 * curveScale ? curveSpan : undefined;
    const evaluate =
        /**
         * 求拉伸面在 (u, v) 处的点、偏导与法线。
         * @param u 轮廓曲线参数。
         * @param v 沿拉伸方向的参数。
         */
        (u: number, v: number): SurfaceEvalResult => {
            const c = curve.evaluate(u);
            const point: Vec3 = [
                c[0] + v * direction[0],
                c[1] + v * direction[1],
                c[2] + v * direction[2]
            ];
            const du = curve.derivative(u);
            const dv = direction;
            return { point, du, dv, normal: normalFromDerivatives(du, dv) };
    };
    return {
        kind: "SURFACE_OF_LINEAR_EXTRUSION",
        uPeriodic,
        uDomain: curve.domain,
        evaluate,
                /**
         * 通过交替搜索最近曲线点与轴向参数迭代求三维点在拉伸面上的投影。
         * @param p 待投影的三维点。
         * @param hintU 可选的曲线参数初始提示。
         */
project(p: Vec3, hintU?: number): SurfaceProjection | null {
            if (!(dLen2 > 1e-30)) return null;
            // 在最近曲线点与轴向坐标之间交替迭代。
            let u = hintU ?? curve.domain[0];
            let v = 0;
            let nearest = nearestOnCurve(curve, p, hintU);
            for (let iter = 0; iter < 4; iter++) {
                u = nearest.t;
                const c = curve.evaluate(u);
                const delta = sub3(p, c);
                v = dot3(delta, direction) / dLen2;
                // 沿曲线搜索前先去掉轴向分量。
                const target = sub3(p, scale3(direction, v));
                const next = nearestOnCurve(curve, target, u);
                if (Math.abs(next.t - u) <= 1e-10 * Math.max(1, curve.domain[1] - curve.domain[0])) {
                    u = next.t;
                    nearest = next;
                    break;
                }
                nearest = next;
                u = nearest.t;
            }
            const c = curve.evaluate(u);
            v = dot3(sub3(p, c), direction) / dLen2;
            const residual = distance3(evaluate(u, v).point, p);
            return { u, v, residual };
        }
    };
}

// ---------------------------------------------------------------------------
// 旋转面：S(u,v) = Rot(K, v) * (C(u) - A) + A
// ---------------------------------------------------------------------------

/**
 * 创建旋转面求值器：S(u,v) = Rot(K, v)·(C(u) - A) + A。
 * @param curve 母线曲线。
 * @param axisOrigin 旋转轴上的一个点 A。
 * @param axisDir 旋转轴方向 K。
 */
export function createRevolutionEvaluator(
    curve: Curve3DLike,
    axisOrigin: Vec3,
    axisDir: Vec3
): StepSurfaceEvaluator {
    const k = normalize3(axisDir) ?? [0, 0, 1];
    const rotateVector =
        /**
         * 用 Rodrigues 公式将向量绕单位轴 k 旋转给定角度。
         * @param vec 待旋转的向量。
         * @param angle 旋转角（弧度）。
         */
        (vec: Vec3, angle: number): Vec3 => {
        const c = Math.cos(angle), s = Math.sin(angle);
        const axial = dot3(vec, k);
        const par = scale3(k, axial);
        const perp = sub3(vec, par);
        const kx = cross3(k, perp);
        return [
            par[0] + c * perp[0] + s * kx[0],
            par[1] + c * perp[1] + s * kx[1],
            par[2] + c * perp[2] + s * kx[2]
        ];
    };
    const evaluate =
        /**
         * 求旋转面在 (u, v) 处的点、偏导与法线；在轴上点附近作微小扰动以稳定法线。
         * @param u 母线曲线参数。
         * @param v 旋转角（弧度）。
         */
        (u: number, v: number): SurfaceEvalResult => {
        const c = curve.evaluate(u);
        const rel = sub3(c, axisOrigin);
        const point = add3(axisOrigin, rotateVector(rel, v));
        const du = rotateVector(curve.derivative(u), v);
        const dv = cross3(k, sub3(point, axisOrigin));
        let normal = normalFromDerivatives(du, dv);
        if (!normal) {
            // 当点位于轴上时，尝试微小的角度扰动以获得稳定法线。
            const eps = 1e-5;
            const alt = evaluate(u + eps, v);
            normal = alt.normal;
        }
        return { point, du, dv, normal };
    };
    return {
        kind: "SURFACE_OF_REVOLUTION",
        vPeriodic: Math.PI * 2,
        uDomain: curve.domain,
        evaluate,
                /**
         * 利用轴向与径向坐标匹配母线参数，求三维点在旋转面上的投影。
         * @param p 待投影的三维点。
         * @param hintU 可选的母线参数初始提示。
         */
project(p: Vec3, hintU?: number): SurfaceProjection | null {
            const [a, b] = curve.domain;
            const span = b - a;
            if (!(span > 0)) return null;
            const rel = sub3(p, axisOrigin);
            const axialP = dot3(rel, k);
            const perpP = sub3(rel, scale3(k, axialP));
            const rhoP = length3(perpP);
            const metric =
                /**
                 * 计算母线参数 u 处点到目标点在轴向/径向坐标上的距离平方。
                 * @param u 母线曲线参数。
                 */
                (u: number): number => {
                const c = sub3(curve.evaluate(u), axisOrigin);
                const axialC = dot3(c, k);
                const rhoC = length3(sub3(c, scale3(k, axialC)));
                const da = axialP - axialC;
                const dr = rhoP - rhoC;
                return da * da + dr * dr;
            };
            let bestT = clampNumber(hintU ?? a, a, b);
            let bestVal = metric(bestT);
            const grid = 64;
            let searchLow = a;
            let searchHigh = b;
            if (curve.nearest && span > 1e5) {
                // 无界曲线（如 LINE）的名义参数域极大；从欧氏最近点出发，
                // 在其附近构造区间后做局部搜索。
                const seed = curve.nearest(p, hintU);
                bestT = clampNumber(seed.t, a, b);
                bestVal = metric(bestT);
                const radius = Math.max(1, Math.abs(seed.t) * 0.5 + 1, seed.distance * 2);
                searchLow = Math.max(a, bestT - radius);
                searchHigh = Math.min(b, bestT + radius);
            }
            for (let i = 0; i <= grid; i++) {
                const t = searchLow + ((searchHigh - searchLow) * i) / grid;
                const val = metric(t);
                if (val < bestVal) {
                    bestVal = val;
                    bestT = t;
                }
            }
            let low = Math.max(searchLow, bestT - (searchHigh - searchLow) / grid);
            let high = Math.min(searchHigh, bestT + (searchHigh - searchLow) / grid);
            const bracketSpan = Math.max(1e-12, high - low);
            const phi = (Math.sqrt(5) - 1) / 2;
            let c1 = high - phi * (high - low);
            let d1 = low + phi * (high - low);
            let f1 = metric(c1);
            let f2 = metric(d1);
            for (let iter = 0; iter < 60; iter++) {
                if (f1 < f2) {
                    high = d1; d1 = c1; f2 = f1;
                    c1 = high - phi * (high - low); f1 = metric(c1);
                } else {
                    low = c1; c1 = d1; f1 = f2;
                    d1 = low + phi * (high - low); f2 = metric(d1);
                }
                if (high - low <= 1e-13 * Math.max(1, bracketSpan)) break;
            }
            const u = clampNumber((low + high) * 0.5, a, b);
            const cPoint = sub3(curve.evaluate(u), axisOrigin);
            const axialC = dot3(cPoint, k);
            const perpC = sub3(cPoint, scale3(k, axialC));
            const rhoC = length3(perpC);
            let v = 0;
            if (rhoC > 1e-12 && rhoP > 1e-12) {
                v = Math.atan2(dot3(cross3(perpC, perpP), k), dot3(perpC, perpP));
            }
            const residual = distance3(evaluate(u, v).point, p);
            return { u, v, residual };
        }
    };
}

// ---------------------------------------------------------------------------
// 张量积 NURBS 曲面
// ---------------------------------------------------------------------------

/**
 * 返回 NURBS 曲面的 u 参数域；参数域退化时回退为 [lower, lower+1]。
 * @param data NURBS 曲面数据。
 */
function surfaceDomainU(data: NurbsSurfaceData): [number, number] {
    const cpCount = data.controlPoints.length;
    const lower = data.knotsU[data.degreeU];
    const upper = data.knotsU[cpCount];
    return upper > lower ? [lower, upper] : [lower, lower + 1];
}

/**
 * 返回 NURBS 曲面的 v 参数域；参数域退化时回退为 [lower, lower+1]。
 * @param data NURBS 曲面数据。
 */
function surfaceDomainV(data: NurbsSurfaceData): [number, number] {
    const cpCount = data.controlPoints[0].length;
    const lower = data.knotsV[data.degreeV];
    const upper = data.knotsV[cpCount];
    return upper > lower ? [lower, upper] : [lower, lower + 1];
}

/**
 * 求（有理）张量积 NURBS 曲面在 (u, v) 处的点、一阶偏导与法线，参数先钳制到定义域。
 * @param data NURBS 曲面数据。
 * @param uInput u 参数。
 * @param vInput v 参数。
 */
export function evaluateNurbsSurface(data: NurbsSurfaceData, uInput: number, vInput: number): SurfaceEvalResult {
    const [u0, u1] = surfaceDomainU(data);
    const [v0, v1] = surfaceDomainV(data);
    const u = clampNumber(uInput, u0, u1);
    const v = clampNumber(vInput, v0, v1);
    const cpU = data.controlPoints.length;
    const cpV = data.controlPoints[0].length;
    const spanU = findSpan(cpU, data.degreeU, u, data.knotsU);
    const spanV = findSpan(cpV, data.degreeV, v, data.knotsV);
    const Nu = basisFuns(spanU, u, data.degreeU, data.knotsU);
    const Nv = basisFuns(spanV, v, data.degreeV, data.knotsV);
    const dNu = basisDerivs1(spanU, u, data.degreeU, data.knotsU);
    const dNv = basisDerivs1(spanV, v, data.degreeV, data.knotsV);
    const startU = spanU - data.degreeU;
    const startV = spanV - data.degreeV;

    let w = 0;
    let wu = 0;
    let wv = 0;
    const A: Vec3 = [0, 0, 0];
    const Au: Vec3 = [0, 0, 0];
    const Av: Vec3 = [0, 0, 0];
    for (let i = 0; i <= data.degreeU; i++) {
        const row = data.controlPoints[startU + i];
        const wRow = data.weights ? data.weights[startU + i] : null;
        for (let j = 0; j <= data.degreeV; j++) {
            const weight = wRow ? wRow[startV + j] : 1;
            const cp = row[startV + j];
            const n = Nu[i] * Nv[j] * weight;
            const nu = dNu[i] * Nv[j] * weight;
            const nv = Nu[i] * dNv[j] * weight;
            w += n;
            wu += nu;
            wv += nv;
            for (let d = 0; d < 3; d++) {
                A[d] += cp[d] * n;
                Au[d] += cp[d] * nu;
                Av[d] += cp[d] * nv;
            }
        }
    }
    if (!(Math.abs(w) > 1e-30)) {
        const cp = data.controlPoints[Math.min(Math.max(startU, 0), cpU - 1)][Math.min(Math.max(startV, 0), cpV - 1)];
        return { point: [cp[0], cp[1], cp[2]], du: [0, 0, 0], dv: [0, 0, 0], normal: null };
    }
    const point: Vec3 = [A[0] / w, A[1] / w, A[2] / w];
    const du: Vec3 = [(Au[0] - point[0] * wu) / w, (Au[1] - point[1] * wu) / w, (Au[2] - point[2] * wu) / w];
    const dv: Vec3 = [(Av[0] - point[0] * wv) / w, (Av[1] - point[1] * wv) / w, (Av[2] - point[2] * wv) / w];
    return { point, du, dv, normal: normalFromDerivatives(du, dv) };
}

/**
 * 为 NURBS 曲面创建求值器：内置带阻尼的牛顿投影与全局粗搜索，并推断周期闭合性。
 * @param data NURBS 曲面数据。
 */
export function createNurbsSurfaceEvaluator(data: NurbsSurfaceData): StepSurfaceEvaluator {
    const [uMin, uMax] = surfaceDomainU(data);
    const [vMin, vMax] = surfaceDomainV(data);
    const uSpan = uMax - uMin;
    const vSpan = vMax - vMin;
    const refine =
        /**
         * 以给定初始参数做带步长阻尼的牛顿迭代，求三维点在 NURBS 曲面上的局部最近投影。
         * @param point 目标三维点。
         * @param startU 初始 u 参数。
         * @param startV 初始 v 参数。
         */
        (
        point: Vec3,
        startU: number,
        startV: number
    ): SurfaceProjection => {
        let u = clampNumber(startU, uMin, uMax);
        let v = clampNumber(startV, vMin, vMax);
        let bestResidual = distance3(evaluateNurbsSurface(data, u, v).point, point);
        for (let iter = 0; iter < 20; iter++) {
            const evalResult = evaluateNurbsSurface(data, u, v);
            const r = sub3(evalResult.point, point);
            const a = dot3(evalResult.du, evalResult.du);
            const b = dot3(evalResult.du, evalResult.dv);
            const c = dot3(evalResult.dv, evalResult.dv);
            const det = a * c - b * b;
            if (!(Math.abs(det) > 1e-24)) break;
            const rhs1 = -dot3(r, evalResult.du);
            const rhs2 = -dot3(r, evalResult.dv);
            let duStep = (rhs1 * c - rhs2 * b) / det;
            let dvStep = (a * rhs2 - b * rhs1) / det;
            // 对步长做阻尼，使其保持在局部吸引域内。
            const maxStepU = Math.max(uSpan * 0.25, 1e-12);
            const maxStepV = Math.max(vSpan * 0.25, 1e-12);
            if (Math.abs(duStep) > maxStepU) duStep = Math.sign(duStep) * maxStepU;
            if (Math.abs(dvStep) > maxStepV) dvStep = Math.sign(dvStep) * maxStepV;
            const nextU = clampNumber(u + duStep, uMin, uMax);
            const nextV = clampNumber(v + dvStep, vMin, vMax);
            const nextResidual = distance3(evaluateNurbsSurface(data, nextU, nextV).point, point);
            if (nextResidual < bestResidual) {
                bestResidual = nextResidual;
                u = nextU;
                v = nextV;
            } else {
                break;
            }
            if (Math.abs(duStep) <= 1e-11 * Math.max(1, uSpan) && Math.abs(dvStep) <= 1e-11 * Math.max(1, vSpan)) break;
        }
        return { u, v, residual: bestResidual };
    };

    const closureCheck =
        /**
         * 检查 NURBS 曲面在指定方向的首尾边界是否几何闭合（相对误差 1e-6），用于推断周期。
         * @param alongU 为 true 检查 u 方向，否则检查 v 方向。
         */
        (alongU: boolean): boolean => {
        if (alongU ? !data.uClosed : !data.vClosed) return false;
        let maxDist = 0;
        let scale = 1;
        for (let k = 0; k <= 2; k++) {
            const other = (alongU ? vMin : uMin) + ((alongU ? vSpan : uSpan) * k) / 2;
            const a = alongU ? evaluateNurbsSurface(data, uMin, other).point : evaluateNurbsSurface(data, other, vMin).point;
            const b = alongU ? evaluateNurbsSurface(data, uMax, other).point : evaluateNurbsSurface(data, other, vMax).point;
            maxDist = Math.max(maxDist, distance3(a, b));
            scale = Math.max(scale, length3(a), length3(b));
        }
        return maxDist <= 1e-6 * scale;
    };
    const nurbsUPeriodic = uSpan > 0 && closureCheck(true) ? uSpan : undefined;
    const nurbsVPeriodic = vSpan > 0 && closureCheck(false) ? vSpan : undefined;
    return {
        kind: "B_SPLINE_SURFACE",
        uPeriodic: nurbsUPeriodic,
        vPeriodic: nurbsVPeriodic,
        uDomain: [uMin, uMax],
        vDomain: [vMin, vMax],
                /**
         * 求 NURBS 曲面的点、偏导与法线；在退化边界或极点处探测内侧邻点以取得可用法线。
         * @param u u 参数。
         * @param v v 参数。
         */
evaluate(u: number, v: number): SurfaceEvalResult {
            const evalResult = evaluateNurbsSurface(data, u, v);
            if (!evalResult.normal) {
                // 退化边界/极点：探测内侧相邻点以取得可用法线。
                const epsU = uSpan * 1e-4;
                const epsV = vSpan * 1e-4;
                const candidates: Array<[number, number]> = [
                    [u + epsU, v], [u - epsU, v], [u, v + epsV], [u, v - epsV]
                ];
                for (const [uu, vv] of candidates) {
                    if (uu < uMin || uu > uMax || vv < vMin || vv > vMax) continue;
                    const alt = evaluateNurbsSurface(data, uu, vv);
                    if (alt.normal) return { ...evalResult, normal: alt.normal };
                }
            }
            return evalResult;
        },
                /**
         * 求三维点在 NURBS 曲面上的投影：先按提示局部细化，必要时再做全局粗搜索并细化。
         * @param point 待投影的三维点。
         * @param hintU 可选的 u 参数提示。
         * @param hintV 可选的 v 参数提示。
         */
project(point: Vec3, hintU?: number, hintV?: number): SurfaceProjection | null {
            let best: SurfaceProjection | null = null;
            if (hintU !== undefined && hintV !== undefined) {
                best = refine(point, hintU, hintV);
            }
            // 当处理环的首个点或牛顿迭代停滞时，做全局粗搜索。
            if (!best || best.residual > 1e-6) {
                const gridU = 12;
                const gridV = 12;
                let coarseU = 0, coarseV = 0;
                let coarseDist = Infinity;
                for (let iu = 0; iu <= gridU; iu++) {
                    const uu = uMin + (uSpan * iu) / gridU;
                    for (let iv = 0; iv <= gridV; iv++) {
                        const vv = vMin + (vSpan * iv) / gridV;
                        const d = distance3(evaluateNurbsSurface(data, uu, vv).point, point);
                        if (d < coarseDist) {
                            coarseDist = d;
                            coarseU = uu;
                            coarseV = vv;
                        }
                    }
                }
                if (!best || coarseDist < best.residual) {
                    const projected = refine(point, coarseU, coarseV);
                    if (!best || projected.residual < best.residual) best = projected;
                }
            }
            return best;
        }
    };
}


// ---------------------------------------------------------------------------
// 偏移面：S_offset(u,v) = S_basis(u,v) + distance * N_basis(u,v)
// ---------------------------------------------------------------------------

/**
 * 将周期参数 value 展开到最接近 hint 的等价周期值。
 * @param value 周期参数值。
 * @param hint 参考参数值。
 * @param period 可选周期；无周期时原样返回。
 */
function unwrapNear(value: number, hint: number, period: number | undefined): number {
    if (!period || !(period > 0)) return value;
    const half = period * 0.5;
    const diff = value - hint;
    if (diff > half) return value - Math.ceil((diff - half) / period) * period;
    if (diff < -half) return value + Math.ceil((-diff - half) / period) * period;
    return value;
}

/**
 * 将周期参数按参数域跨度折回到 domain 范围内。
 * @param value 待折回的参数值。
 * @param domain 可选参数域。
 * @param period 可选周期。
 */
function wrapIntoDomain(value: number, domain: readonly [number, number] | undefined, period: number | undefined): number {
    if (!domain || !period || !(period > 0)) return value;
    const span = domain[1] - domain[0];
    if (!(span > 0)) return value;
    const rel = (value - domain[0]) % span;
    return domain[0] + (rel < 0 ? rel + span : rel);
}

/**
 * 在基曲面上（先把参数折回定义域）求点与法线，法线缺失时由偏导重算。
 * @param basis 基曲面求值器。
 * @param u u 参数。
 * @param v v 参数。
 */
function pointNormalOnBasis(basis: StepSurfaceEvaluator, u: number, v: number): { 
    /** 基曲面上 (u, v) 处的点。 */
    point: Vec3; 
    /** 基曲面单位法线；无法取得时为 null。 */
    normal: Vec3 | null; 
    /** 基曲面的完整求值结果。 */
    evalResult: SurfaceEvalResult } {
    const uw = wrapIntoDomain(u, basis.uDomain, basis.uPeriodic);
    const vw = wrapIntoDomain(v, basis.vDomain, basis.vPeriodic);
    const evalResult = basis.evaluate(uw, vw);
    const normal = evalResult.normal ?? normalFromDerivatives(evalResult.du, evalResult.dv);
    return { point: evalResult.point, normal, evalResult };
}

/**
 * 创建偏移面求值器：S_offset(u,v) = S_basis + distance·N_basis，并通过局部 Jacobian 检测折叠区域。
 * @param basis 基曲面求值器。
 * @param distance 沿基曲面法线的偏移距离（可正可负）。
 */
export function createOffsetSurfaceEvaluator(basis: StepSurfaceEvaluator, distance: number): StepSurfaceEvaluator {
    const evalCache = new Map<string, SurfaceEvalResult>();
    const domainU = basis.uDomain;
    const domainV = basis.vDomain;
    const domainSpan =
        /**
         * 计算参数域跨度；无定义域或跨度退化时返回 1。
         * @param domain 可选参数域。
         */
        (domain: readonly [number, number] | undefined): number => {
        if (!domain) return 1;
        const span = domain[1] - domain[0];
        return span > 0 ? span : 1;
    };
    const pointAt =
        /**
         * 计算偏移面上参数 (u, v) 处的点；基曲面无法线时退回到基点。
         * @param u u 参数。
         * @param v v 参数。
         */
        (u: number, v: number): Vec3 => {
        const { point, normal } = pointNormalOnBasis(basis, u, v);
        if (!normal) return point;
        return [point[0] + distance * normal[0], point[1] + distance * normal[1], point[2] + distance * normal[2]];
    };
    const clampToDomain =
        /**
         * 将 (u, v) 钳制到基曲面的有限参数域内。
         * @param u u 参数。
         * @param v v 参数。
         */
        (u: number, v: number): [number, number] => {
        let cu = u, cv = v;
        if (domainU) cu = clampNumber(cu, domainU[0], domainU[1]);
        if (domainV) cv = clampNumber(cv, domainV[0], domainV[1]);
        return [cu, cv];
    };
    const finiteDiff =
        /**
         * 对偏移面点函数作有限差分求偏导，有限参数域内自动改用单侧差分。
         * @param u u 参数。
         * @param v v 参数。
         * @param alongU 为 true 沿 u 方向求导，否则沿 v 方向。
         */
        (u: number, v: number, alongU: boolean): Vec3 => {
        const domain = alongU ? domainU : domainV;
        const coord = alongU ? u : v;
        let h = 1e-6 * Math.max(1, Math.abs(coord));
        if (domain) {
            const span = Math.max(1e-12, domain[1] - domain[0]);
            const oneSided = Math.min(h, span * 1e-3);
            let lo = coord - oneSided;
            let hi = coord + oneSided;
            if (domain) {
                if (lo < domain[0] || hi > domain[1]) {
                    lo = clampNumber(coord - oneSided, domain[0], domain[1]);
                    hi = clampNumber(coord + oneSided, domain[0], domain[1]);
                }
            }
            if (hi > lo) {
                const pa = alongU ? pointAt(lo, v) : pointAt(u, lo);
                const pb = alongU ? pointAt(hi, v) : pointAt(u, hi);
                const inv = 1 / (hi - lo);
                return [(pb[0] - pa[0]) * inv, (pb[1] - pa[1]) * inv, (pb[2] - pa[2]) * inv];
            }
        }
        const pa = alongU ? pointAt(u - h, v) : pointAt(u, v - h);
        const pb = alongU ? pointAt(u + h, v) : pointAt(u, v + h);
        const inv = 1 / (2 * h);
        return [(pb[0] - pa[0]) * inv, (pb[1] - pa[1]) * inv, (pb[2] - pa[2]) * inv];
    };
    const evaluate =
        /**
         * 求偏移面在 (u, v) 处的点、偏导、法线及有效性（结果缓存；折叠处 valid=false）。
         * @param uInput u 参数。
         * @param vInput v 参数。
         */
        (uInput: number, vInput: number): SurfaceEvalResult => {
        const u = wrapIntoDomain(uInput, domainU, basis.uPeriodic);
        const v = wrapIntoDomain(vInput, domainV, basis.vPeriodic);
        const key = `${u.toFixed(12)},${v.toFixed(12)}`;
        const cached = evalCache.get(key);
        if (cached) return cached;
        const { point, normal, evalResult } = pointNormalOnBasis(basis, u, v);
        const offsetPoint: Vec3 = normal
            ? [point[0] + distance * normal[0], point[1] + distance * normal[1], point[2] + distance * normal[2]]
            : point;
        const du = finiteDiff(u, v, true);
        const dv = finiteDiff(u, v, false);
        let offsetNormal = normal ?? normalFromDerivatives(du, dv);
        if (!offsetNormal) offsetNormal = normalFromDerivatives(evalResult.du, evalResult.dv);
        // 局部正则性/折叠检查：当偏移面的参数 Jacobian 相对基曲面法线反向时
        // （|d| 超过主曲率半径），偏移面会失去定向。裁剪这些区域
        // 可使偏移面保持在非自相交分支上。

        let valid = true;
        const baseCross = cross3(evalResult.du, evalResult.dv);
        const baseCrossLen = length3(baseCross);
        if (baseCrossLen > 1e-18 && normal) {
            const offsetCross = cross3(du, dv);
            const align = dot3(offsetCross, normal);
            valid = align > 1e-7 * baseCrossLen;
        }
        const result: SurfaceEvalResult = { point: offsetPoint, du, dv, normal: offsetNormal, valid };
        if (evalCache.size < 200000) evalCache.set(key, result);
        return result;
    };
    const refine =
        /**
         * 从初始参数出发迭代细化，求三维点在偏移面上的局部最近投影并记录残差。
         * @param point 目标三维点。
         * @param startU 初始 u 参数。
         * @param startV 初始 v 参数。
         */
        (point: Vec3, startU: number, startV: number): SurfaceProjection => {
        let [u, v] = clampToDomain(startU, startV);
        let bestResidual = distance3(evaluate(u, v).point, point);
        const maxStepU = Math.max(domainSpan(domainU) * 0.25, 1e-12);
        const maxStepV = Math.max(domainSpan(domainV) * 0.25, 1e-12);
        for (let iter = 0; iter < 25; iter++) {
            const e = evaluate(u, v);
            const r = sub3(e.point, point);
            const a = dot3(e.du, e.du);
            const b = dot3(e.du, e.dv);
            const c = dot3(e.dv, e.dv);
            const det = a * c - b * b;
            if (!(Math.abs(det) > 1e-24)) break;
            const rhs1 = -dot3(r, e.du);
            const rhs2 = -dot3(r, e.dv);
            let duStep = (rhs1 * c - rhs2 * b) / det;
            let dvStep = (a * rhs2 - b * rhs1) / det;
            if (Math.abs(duStep) > maxStepU) duStep = Math.sign(duStep) * maxStepU;
            if (Math.abs(dvStep) > maxStepV) dvStep = Math.sign(dvStep) * maxStepV;
            let nextU = u + duStep;
            let nextV = v + dvStep;
            if (domainU) nextU = clampNumber(nextU, domainU[0], domainU[1]);
            if (domainV) nextV = clampNumber(nextV, domainV[0], domainV[1]);
            const nextResidual = distance3(evaluate(nextU, nextV).point, point);
            if (nextResidual < bestResidual) {
                bestResidual = nextResidual;
                u = nextU;
                v = nextV;
            } else {
                break;
            }
            if (Math.abs(duStep) <= 1e-11 * Math.max(1, domainSpan(domainU)) &&
                Math.abs(dvStep) <= 1e-11 * Math.max(1, domainSpan(domainV))) break;
        }
        return { u, v, residual: bestResidual };
    };
    return {
        kind: "OFFSET_SURFACE",
        uPeriodic: basis.uPeriodic,
        vPeriodic: basis.vPeriodic,
        uDomain: domainU,
        vDomain: domainV,
        hasInvalidRegions: distance !== 0,
        evaluate,
                /**
         * 求三维点在偏移面上的投影：综合参数提示、基曲面投影、多起点与有限定义域粗搜索，并跳过折叠区域。
         * @param point 待投影的三维点。
         * @param hintU 可选的 u 参数提示。
         * @param hintV 可选的 v 参数提示。
         */
project(point: Vec3, hintU?: number, hintV?: number): SurfaceProjection | null {
            const seeds: Array<[number, number]> = [];
            if (hintU !== undefined && hintV !== undefined) {
                seeds.push([hintU, hintV]);
                const basisSeed = basis.project(point, hintU, hintV);
                if (basisSeed) seeds.push([basisSeed.u, basisSeed.v]);
            } else {
                const basisSeed = basis.project(point);
                if (basisSeed) seeds.push([basisSeed.u, basisSeed.v]);
                const u0 = domainU ? (domainU[0] + domainU[1]) * 0.5 : 0;
                const v0 = domainV ? (domainV[0] + domainV[1]) * 0.5 : 0;
                seeds.push([u0, v0]);
            }
            let best: SurfaceProjection | null = null;
            for (const [su, sv] of seeds) {
                const candidate = refine(point, su, sv);
                if (!Number.isFinite(candidate.residual)) continue;
                if (!best || candidate.residual < best.residual) best = candidate;
                if (best.residual <= 1e-7) break;
            }
            if (!best || best.residual > 1e-6) {
                // 折叠/高曲率偏移可能使基曲面投影落入较差的牛顿盆地
                // （例如曲率中心）。因此增加有限参数域上的粗多起点搜索，
                // 并细化最佳种子。
                const uLo = domainU ? domainU[0] : 0;
                const uHi = domainU ? domainU[1] : 1;
                const vLo = domainV ? domainV[0] : 0;
                const vHi = domainV ? domainV[1] : 1;
                if (domainU && domainV && uHi > uLo && vHi > vLo) {
                    let coarseU = (uLo + uHi) * 0.5, coarseV = (vLo + vHi) * 0.5;
                    let coarseDist = Infinity;
                    const samplesU = 6, samplesV = 6;
                    for (let iu = 0; iu <= samplesU; iu++) {
                        const uu = uLo + ((uHi - uLo) * iu) / samplesU;
                        for (let iv = 0; iv <= samplesV; iv++) {
                            const vv = vLo + ((vHi - vLo) * iv) / samplesV;
                            const d = distance3(pointAt(uu, vv), point);
                            if (d < coarseDist) { coarseDist = d; coarseU = uu; coarseV = vv; }
                        }
                    }
                    const refined = refine(point, coarseU, coarseV);
                    if (Number.isFinite(refined.residual) && (!best || refined.residual < best.residual)) best = refined;
                }
            }
            return best;
        }
    };
}

// ---------------------------------------------------------------------------
// 矩形裁剪曲面：将基曲面限制在 [u1,u2] × [v1,v2]。
// 它自身的参数域为 [0,|u2-u1|] × [0,|v2-v1|]，方向遵循由
// usense/vsense 所选的基曲面参数化方向。
// ---------------------------------------------------------------------------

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
export function createRectangularTrimmedSurfaceEvaluator(
    basis: StepSurfaceEvaluator,
    u1: number,
    u2: number,
    v1: number,
    v2: number,
    usense: boolean,
    vsense: boolean
): StepSurfaceEvaluator | null {
    const rawSpanU = u2 - u1;
    const rawSpanV = v2 - v1;
    const spanU = Math.abs(rawSpanU);
    const spanV = Math.abs(rawSpanV);
    if (!(spanU > 1e-15) || !(spanV > 1e-15)) return null;
    const signU = (usense ? 1 : -1) * Math.sign(rawSpanU || 1);
    const signV = (vsense ? 1 : -1) * Math.sign(rawSpanV || 1);
    const toBasisU =
        /**
         * 将矩形裁剪面的 u 参数映射回基曲面 u 坐标。
         * @param u 重参数化后的 u 参数。
         */
        (u: number): number => u1 + signU * u;
    const toBasisV =
        /**
         * 将矩形裁剪面的 v 参数映射回基曲面 v 坐标。
         * @param v 重参数化后的 v 参数。
         */
        (v: number): number => v1 + signV * v;
    const evaluate =
        /**
         * 求矩形裁剪面在 (u, v) 处的点、偏导（按方向反转取符号）与法线。
         * @param u 重参数化后的 u 参数。
         * @param v 重参数化后的 v 参数。
         */
        (u: number, v: number): SurfaceEvalResult => {
        const bu = toBasisU(clampNumber(u, 0, spanU));
        const bv = toBasisV(clampNumber(v, 0, spanV));
        const e = basis.evaluate(bu, bv);
        const du = scale3(e.du, signU);
        const dv = scale3(e.dv, signV);
        return {
            point: e.point,
            du,
            dv,
            normal: normalFromDerivatives(du, dv) ?? e.normal
        };
    };
    const fullPeriodU = basis.uPeriodic !== undefined &&
        Math.abs(spanU - basis.uPeriodic) <= 1e-6 * Math.max(1, spanU) ? spanU : undefined;
    const fullPeriodV = basis.vPeriodic !== undefined &&
        Math.abs(spanV - basis.vPeriodic) <= 1e-6 * Math.max(1, spanV) ? spanV : undefined;
    return {
        kind: "RECTANGULAR_TRIMMED_SURFACE",
        uPeriodic: fullPeriodU,
        vPeriodic: fullPeriodV,
        uDomain: [0, spanU],
        vDomain: [0, spanV],
        evaluate,
                /**
         * 求三维点在矩形裁剪面上的投影：映射到基曲面投影后换回局部参数并重算残差。
         * @param point 待投影的三维点。
         * @param hintU 可选的 u 参数提示。
         * @param hintV 可选的 v 参数提示。
         */
project(point: Vec3, hintU?: number, hintV?: number): SurfaceProjection | null {
            const basisHintU = hintU === undefined ? undefined : toBasisU(hintU);
            const basisHintV = hintV === undefined ? undefined : toBasisV(hintV);
            const projected = basis.project(point, basisHintU, basisHintV);
            if (!projected) return null;
            let basisU = projected.u;
            let basisV = projected.v;
            if (basisHintU !== undefined) basisU = unwrapNear(basisU, basisHintU, basis.uPeriodic);
            if (basisHintV !== undefined) basisV = unwrapNear(basisV, basisHintV, basis.vPeriodic);
            const u = clampNumber((basisU - u1) / signU, 0, spanU);
            const v = clampNumber((basisV - v1) / signV, 0, spanV);
            const residual = distance3(evaluate(u, v).point, point);
            return { u, v, residual };
        }
    };
}

// ---------------------------------------------------------------------------
// 曲面副本：由刚体/统一缩放矩阵变换后的父曲面。
// ---------------------------------------------------------------------------

/**
 * 创建经 4×4 矩阵（刚体或统一缩放）变换后的曲面副本求值器，配备逆转置法线变换与逆矩阵投影。
 * @param parent 原曲面求值器。
 * @param matrix 正向 4×4 变换矩阵。
 * @param inverseMatrix 对应的逆矩阵。
 */
export function createSurfaceReplicaEvaluator(
    parent: StepSurfaceEvaluator,
    matrix: ArrayLike<number>,
    inverseMatrix: ArrayLike<number>
): StepSurfaceEvaluator {
    const evaluate =
        /**
         * 变换原曲面的点、偏导与法线，并按矩阵行列式符号处理法线朝向。
         * @param u u 参数。
         * @param v v 参数。
         */
        (u: number, v: number): SurfaceEvalResult => {
        const e = parent.evaluate(u, v);
        const point = transformPointMat4(matrix, e.point);
        const du = transformVectorMat4(matrix, e.du);
        const dv = transformVectorMat4(matrix, e.dv);
        return {
            point,
            du,
            dv,
            normal: normalFromDerivatives(du, dv)
        };
    };
    return {
        kind: "SURFACE_REPLICA",
        uPeriodic: parent.uPeriodic,
        vPeriodic: parent.vPeriodic,
        uDomain: parent.uDomain,
        vDomain: parent.vDomain,
        evaluate,
                /**
         * 用逆矩阵把点变换回原曲面求投影，再正变换回世界坐标计算残差。
         * @param point 待投影的三维点。
         * @param hintU 可选的 u 参数提示。
         * @param hintV 可选的 v 参数提示。
         */
project(point: Vec3, hintU?: number, hintV?: number): SurfaceProjection | null {
            const localPoint = transformPointMat4(inverseMatrix, point);
            const projected = parent.project(localPoint, hintU, hintV);
            if (!projected) return null;
            const transformed = evaluate(projected.u, projected.v);
            return { u: projected.u, v: projected.v, residual: distance3(transformed.point, point) };
        }
    };
}

// ---------------------------------------------------------------------------
// 矩形复合曲面：由 n_u × n_v 个矩形曲面片组成的数组。
// 复合参数域为 [0, n_u] × [0, n_v]；每个面片把单位参数方格
// 线性映射到其有界基曲面定义域，并可按照面片的 u_sense/v_sense
// 标志反转 u 和/或 v。
// ---------------------------------------------------------------------------

/**
 * 创建 n_u × n_v 矩形复合曲面求值器：每个分段在单位参数方格与自身定义域之间线性映射，并可反转 u/v 方向。
 * @param segments 二维分段数组，segments[i][j] 为对应矩形段。
 */
export function createRectangularCompositeSurfaceEvaluator(
    segments: ReadonlyArray<ReadonlyArray<RectangularCompositeSegment>>
): StepSurfaceEvaluator {
    const nU = segments.length;
    const nV = nU > 0 ? segments[0].length : 0;
    if (nU < 1 || nV < 1) {
        return {
            kind: "RECTANGULAR_COMPOSITE_SURFACE",
            uDomain: [0, 1],
            vDomain: [0, 1],
            evaluate:
                /** 复合曲面无有效分段时的退化求值函数，返回原点与零偏导。 */
                () => ({ point: [0, 0, 0], du: [0, 0, 0], dv: [0, 0, 0], normal: null }),
            project:
                /** 复合曲面无有效分段时的投影函数，始终返回 null。 */
                () => null
        };
    }
    const domainOf =
        /**
         * 读取分段曲面在指定轴上的参数域，缺省为 [0, 1]。
         * @param seg 分段曲面求值器。
         * @param axis 轴方向（u 或 v）。
         */
        (seg: StepSurfaceEvaluator, axis: "u" | "v"): [number, number] => {
        const d = axis === "u" ? seg.uDomain : seg.vDomain;
        return d ? [d[0], d[1]] : [0, 1];
    };
    const patchIndices =
        /**
         * 将复合曲面参数 (u, v) 钳制并映射为对应分段的索引 [i, j]。
         * @param u 复合曲面的 u 参数。
         * @param v 复合曲面的 v 参数。
         */
        (u: number, v: number): [number, number] => {
        const clampedU = clampNumber(u, 0, nU);
        const clampedV = clampNumber(v, 0, nV);
        let i = Math.floor(clampedU);
        let j = Math.floor(clampedV);
        if (i >= nU) i = nU - 1;
        if (j >= nV) j = nV - 1;
        if (i < 0) i = 0;
        if (j < 0) j = 0;
        return [i, j];
    };
    const evaluate =
        /**
         * 在对应分段上求值：将局部单位参数按 uSense/vSense 映射到该分段的定义域，并同步缩放偏导与法线。
         * @param uInput 复合曲面的 u 参数。
         * @param vInput 复合曲面的 v 参数。
         */
        (uInput: number, vInput: number): SurfaceEvalResult => {
        const [i, j] = patchIndices(uInput, vInput);
        const seg = segments[i][j];
        const [u0, u1] = domainOf(seg.surface, "u");
        const [v0, v1] = domainOf(seg.surface, "v");
        const uFracGlobal = clampNumber(uInput - i, 0, 1);
        const vFracGlobal = clampNumber(vInput - j, 0, 1);
        const uFrac = seg.uSense ? uFracGlobal : 1 - uFracGlobal;
        const vFrac = seg.vSense ? vFracGlobal : 1 - vFracGlobal;
        const bu = u0 + uFrac * (u1 - u0);
        const bv = v0 + vFrac * (v1 - v0);
        const e = seg.surface.evaluate(bu, bv);
        const duSign = (seg.uSense ? 1 : -1) * (u1 - u0);
        const dvSign = (seg.vSense ? 1 : -1) * (v1 - v0);
        const du = scale3(e.du, duSign);
        const dv = scale3(e.dv, dvSign);
        const normal = normalFromDerivatives(du, dv) ?? (e.normal ? scale3(e.normal, (duSign * dvSign) < 0 ? -1 : 1) : null);
        return { point: e.point, du, dv, normal, valid: e.valid };
    };
    return {
        kind: "RECTANGULAR_COMPOSITE_SURFACE",
        uDomain: [0, nU],
        vDomain: [0, nV],
        evaluate,
                /**
         * 在提示附近候选分段以及全部分段的粗搜索中，求复合曲面上的最近投影。
         * @param point 待投影的三维点。
         * @param hintU 可选的 u 参数提示。
         * @param hintV 可选的 v 参数提示。
         */
project(point: Vec3, hintU?: number, hintV?: number): SurfaceProjection | null {
            const candidates: Array<[number, number]> = [];
            if (hintU !== undefined && hintV !== undefined) {
                const [hi, hj] = patchIndices(hintU, hintV);
                for (let di = -1; di <= 1; di++) {
                    for (let dj = -1; dj <= 1; dj++) {
                        const i = hi + di, j = hj + dj;
                        if (i >= 0 && i < nU && j >= 0 && j < nV) candidates.push([i, j]);
                    }
                }
            }
            if (nU * nV <= 128) {
                for (let i = 0; i < nU; i++) for (let j = 0; j < nV; j++) {
                    if (!candidates.some(c => c[0] === i && c[1] === j)) candidates.push([i, j]);
                }
            }
            let best: SurfaceProjection | null = null;
            for (const [i, j] of candidates) {
                const seg = segments[i][j];
                const [u0, u1] = domainOf(seg.surface, "u");
                const [v0, v1] = domainOf(seg.surface, "v");
                let localHintU: number | undefined;
                let localHintV: number | undefined;
                if (hintU !== undefined && hintV !== undefined) {
                    const uFracGlobal = hintU - i;
                    const vFracGlobal = hintV - j;
                    if (uFracGlobal >= -1e-9 && uFracGlobal <= 1 + 1e-9 && vFracGlobal >= -1e-9 && vFracGlobal <= 1 + 1e-9) {
                        const uFrac = seg.uSense ? clampNumber(uFracGlobal, 0, 1) : 1 - clampNumber(uFracGlobal, 0, 1);
                        const vFrac = seg.vSense ? clampNumber(vFracGlobal, 0, 1) : 1 - clampNumber(vFracGlobal, 0, 1);
                        localHintU = u0 + uFrac * (u1 - u0);
                        localHintV = v0 + vFrac * (v1 - v0);
                    }
                }
                const projected = seg.surface.project(point, localHintU, localHintV);
                if (!projected) continue;
                const rawU = (projected.u - u0) / (u1 - u0 || 1);
                const rawV = (projected.v - v0) / (v1 - v0 || 1);
                const uFrac = clampNumber(seg.uSense ? rawU : 1 - rawU, 0, 1);
                const vFrac = clampNumber(seg.vSense ? rawV : 1 - rawV, 0, 1);
                const u = i + uFrac;
                const v = j + vFrac;
                // 忽略落在有界父定义域之外的线段投影。
                const residual = distance3(evaluate(u, v).point, point);
                if (!best || residual < best.residual) {
                    best = { u, v, residual };
                }
            }
            return best;
        }
    };
}

// ---------------------------------------------------------------------------
// 曲线边界曲面：包装基曲面，并携带由其 BOUNDARY_CURVE/OUTER_BOUNDARY_CURVE
// 定义推导出的固有 UV 裁剪环。
// ---------------------------------------------------------------------------

/**
 * 将带固有 UV 裁剪环的基曲面包装为 CURVE_BOUNDED_SURFACE 求值器。
 * @param basis 基曲面求值器。
 * @param trimLoops 曲面固有的参数域裁剪环。
 */
export function createCurveBoundedSurfaceEvaluator(
    basis: StepSurfaceEvaluator,
    trimLoops: ParametricTrimLoop[]
): StepSurfaceEvaluator {
    return {
        kind: "CURVE_BOUNDED_SURFACE",
        uPeriodic: basis.uPeriodic,
        vPeriodic: basis.vPeriodic,
        uDomain: basis.uDomain,
        vDomain: basis.vDomain,
        trimLoops,
        hasInvalidRegions: basis.hasInvalidRegions,
                /**
         * 求曲线边界曲面在 (u, v) 处的求值：直接委托基曲面。
         * @param u u 参数。
         * @param v v 参数。
         */
evaluate(u: number, v: number): SurfaceEvalResult {
            return basis.evaluate(u, v);
        },
                /**
         * 求曲线边界曲面的投影：直接委托基曲面。
         * @param point 待投影的三维点。
         * @param hintU 可选的 u 参数提示。
         * @param hintV 可选的 v 参数提示。
         */
project(point: Vec3, hintU?: number, hintV?: number): SurfaceProjection | null {
            return basis.project(point, hintU, hintV);
        }
    };
}
