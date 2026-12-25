/**
 * IGES 高级几何算法：104 圆锥曲线、112/114 参数样条、UV 裁剪三角化辅助、
 * 通用曲面反求以及 CSG 实体网格/BSP 布尔。
 *
 * 所有坐标保持 IGES 定义空间约定；矩阵变换由调用方（iges-loader）处理。
 */
import earcut from "../step/earcut.js";
import {
    clamp,
    distance3,
    normalizeVec3,
    planeBasisFromNormal,
    triangulatePlanarPolygons,
    vecCross,
    vecDot,
    vecScale,
    vecSub,
    vecAdd,
    type Vec2,
    type Vec3
} from "./iges-math.js";

// ---------------------------------------------------------------------------
// 104 圆锥曲线
// ---------------------------------------------------------------------------

export interface ConicArcData {
    /** 一般二次方程 `a*x² + b*x*y + c*y² + d*x + e*y + f = 0` 的 x² 项系数（IGES 104 参数 1）。 */
    a: number;
    /** 一般二次方程的 xy 项系数（IGES 104 参数 2）。 */
    b: number;
    /** 一般二次方程的 y² 项系数（IGES 104 参数 3）。 */
    c: number;
    /** 一般二次方程的 x 一次项系数（IGES 104 参数 4）。 */
    d: number;
    /** 一般二次方程的 y 一次项系数（IGES 104 参数 5）。 */
    e: number;
    /** 一般二次方程的常数项（IGES 104 参数 6）。 */
    f: number;
    /** 曲线所在投影平面的 Z 坐标（IGES 104 参数 7）。 */
    zt: number;
    /** 圆锥曲线弧起点的 X 坐标。 */
    x1: number;
    /** 圆锥曲线弧起点的 Y 坐标。 */
    y1: number;
    /** 圆锥曲线弧终点的 X 坐标。 */
    x2: number;
    /** 圆锥曲线弧终点的 Y 坐标。 */
    y2: number;
}

export interface ConicArcSample {
    /** 离散后的三维曲线点列（首尾按参数顺序排列）。 */
    points: Vec3[];
    /** 起点与终点在容差内重合、按完整椭圆处理时为 `true`。 */
    closed: boolean;
    /** 圆锥曲线类型：椭圆、抛物线或双曲线。 */
    kind: "ellipse" | "parabola" | "hyperbola";
    /** 曲线起点对应的本地参数值。 */
    paramStart: number;
    /** 曲线终点对应的本地参数值（椭圆可能大于 `2π`）。 */
    paramEnd: number;
    /** 离散该曲线使用的分段数。 */
    steps: number;
}

/**
 * 采样 104 圆锥曲线弧：支持规范的标准位置（轴平行 X/Y）以及一般二次曲线（通过主轴旋转/平移化到标准位置）。参数按起点→终点有序，椭圆逆时针；起点与终点在容差内重合表示完整椭圆。
 * @param data IGES 104 圆锥曲线的二次方程系数、所在 Z 平面与弧端点
 */
export function sampleConicArc(data: ConicArcData): ConicArcSample | null {
    const { a: A, b: B, c: C, d: D, e: E, f: F } = data;
    const scale = Math.max(1, Math.abs(A), Math.abs(B), Math.abs(C), Math.abs(D), Math.abs(E), Math.abs(F));
    const eps = scale * 1e-12;
    if (![A, B, C, D, E, F].every(Number.isFinite)) return null;
    const p1: Vec2 = [data.x1, data.y1];
    const p2: Vec2 = [data.x2, data.y2];

    // 二次型矩阵 [[A, B/2],[B/2, C]] 的主轴分解
    let theta = 0.5 * Math.atan2(B, A - C);
    let e1: Vec2 = [Math.cos(theta), Math.sin(theta)];
    let e2: Vec2 = [-Math.sin(theta), Math.cos(theta)];
    let l1 = A * e1[0] * e1[0] + B * e1[0] * e1[1] + C * e1[1] * e1[1];
    let l2 = A * e2[0] * e2[0] + B * e2[0] * e2[1] + C * e2[1] * e2[1];
    let d1 = D * e1[0] + E * e1[1];
    let d2 = D * e2[0] + E * e2[1];

    // 保证 |l1| >= |l2|，便于抛物线分支选择
    if (Math.abs(l1) < Math.abs(l2)) {
        const tmp = l1; l1 = l2; l2 = tmp;
        const tmpE = e1; e1 = e2; e2 = tmpE;
        const tmpD = d1; d1 = d2; d2 = tmpD;
    }
    const linEps = eps * 100;
    const quadEps = eps * 100;

    const mapPoint = 
        /**
         * 将圆锥曲线局部平面坐标映射为模型空间三维点（保留 `zt` 平面高度）。
         * @param center 局部坐标系中心（二维）
         * @param xAxis 局部 x 轴基向量
         * @param yAxis 局部 y 轴基向量
         * @param x 局部 x 坐标
         * @param y 局部 y 坐标
         */
        (center: Vec2, xAxis: Vec2, yAxis: Vec2, x: number, y: number): Vec3 => [
        center[0] + x * xAxis[0] + y * yAxis[0],
        center[1] + x * xAxis[1] + y * yAxis[1],
        data.zt
    ];
    const toLocal = 
        /**
         * 将二维点转换到以 `center` 为原点、`xAxis`/`yAxis` 为基的局部坐标。
         * @param p 待转换的二维点
         * @param center 局部坐标系中心
         * @param xAxis 局部 x 轴基向量
         * @param yAxis 局部 y 轴基向量
         */
        (p: Vec2, center: Vec2, xAxis: Vec2, yAxis: Vec2): Vec2 => {
        const dx = p[0] - center[0], dy = p[1] - center[1];
        return [dx * xAxis[0] + dy * xAxis[1], dx * yAxis[0] + dy * yAxis[1]];
    };

    if (Math.abs(l2) > quadEps) {
        // 中心二次曲线（椭圆/双曲线）
        const xi0 = -d1 / (2 * l1);
        const eta0 = -d2 / (2 * l2);
        const R = -(F - d1 * xi0 * 0.5 - d2 * eta0 * 0.5);
        if (Math.abs(R) <= eps) return null; // 退化点
        const center: Vec2 = [xi0 * e1[0] + eta0 * e2[0], xi0 * e1[1] + eta0 * e2[1]];
        if (l1 * l2 > 0) {
            // 椭圆：l1*x^2 + l2*y^2 = R，要求同号
            if (l1 * R <= 0) return null;
            const a = Math.sqrt(R / l1);
            const b = Math.sqrt(R / l2);
            if (!(a > 0) || !(b > 0)) return null;
            const xAxis = e1, yAxis = e2;
            const s = toLocal(p1, center, xAxis, yAxis);
            const tEnd = toLocal(p2, center, xAxis, yAxis);
            let t1 = Math.atan2(s[1] / b, s[0] / a);
            if (t1 < 0) t1 += Math.PI * 2;
            const coincident = Math.hypot(p1[0] - p2[0], p1[1] - p2[1]) <= Math.max(1e-9, scale * 1e-10);
            let t2: number;
            if (coincident) {
                t2 = t1 + Math.PI * 2;
            } else {
                t2 = Math.atan2(tEnd[1] / b, tEnd[0] / a);
                while (t2 <= t1 + 1e-12) t2 += Math.PI * 2;
            }
            const sweep = t2 - t1;
            const steps = Math.round(clamp(Math.ceil(sweep / (Math.PI / 36)), 8, 256));
            const points: Vec3[] = [];
            for (let i = 0; i <= steps; i++) {
                const t = t1 + sweep * (i / steps);
                let x = a * Math.cos(t), y = b * Math.sin(t);
                // 端点严格采用给定坐标，避免系数舍入导致闭合误差
                if (i === 0) { x = s[0]; y = s[1]; }
                else if (i === steps) { x = tEnd[0]; y = tEnd[1]; }
                points.push(mapPoint(center, xAxis, yAxis, x, y));
            }
            return { points, closed: coincident, kind: "ellipse", paramStart: t1, paramEnd: t2, steps };
        }
        // 双曲线：选择与 R 同号的轴作为横轴
        let xAxis: Vec2, yAxis: Vec2, a: number, b: number;
        if (l1 * R > 0) {
            xAxis = e1; yAxis = e2;
            a = Math.sqrt(R / l1);
            b = Math.sqrt(-R / l2);
        } else if (l2 * R > 0) {
            xAxis = e2; yAxis = e1;
            a = Math.sqrt(R / l2);
            b = Math.sqrt(-R / l1);
        } else {
            return null;
        }
        if (!(a > 0) || !(b > 0)) return null;
        const s = toLocal(p1, center, xAxis, yAxis);
        const tEnd = toLocal(p2, center, xAxis, yAxis);
        const xTransverse = Math.abs(xAxis[0] - e1[0]) < 1e-12 && Math.abs(xAxis[1] - e1[1]) < 1e-12;
        let t1: number, t2: number;
        if (xTransverse) {
            // 圆锥曲线参数反解：x = a sec t, y = b tan t，因此 t = atan(y/b)（t ∈ (-π/2, π/2)）
            t1 = Math.atan(s[1] / b);
            t2 = Math.atan(tEnd[1] / b);
        } else {
            // 圆锥曲线参数反解：x = a tan t, y = b sec t，因此 t = atan(x/a)
            t1 = Math.atan(s[0] / a);
            t2 = Math.atan(tEnd[0] / a);
        }
        const forward = t1 <= t2;
        const u0 = forward ? t1 : -t1;
        const u1 = forward ? t2 : -t2;
        const steps = Math.round(clamp(Math.ceil(Math.max(1, Math.abs(u1 - u0)) * 48), 32, 256));
        const points: Vec3[] = [];
        for (let i = 0; i <= steps; i++) {
            const sgn = forward ? 1 : -1;
            const u = u0 + (u1 - u0) * (i / steps);
            const sec = 1 / Math.cos(u);
            const tan = Math.tan(u);
            let x: number, y: number;
            if (xTransverse) {
                x = a * sec;
                y = sgn * b * tan;
            } else {
                x = sgn * a * tan;
                y = b * sec;
            }
            if (i === 0) { x = s[0]; y = s[1]; }
            else if (i === steps) { x = tEnd[0]; y = tEnd[1]; }
            points.push(mapPoint(center, xAxis, yAxis, x, y));
        }
        return { points, closed: false, kind: "hyperbola", paramStart: u0, paramEnd: u1, steps };
    }

    // 抛物线：一个特征值为零
    if (Math.abs(l1) <= quadEps) return null;
    if (Math.abs(d2) <= linEps) return null;
    const xi0 = -d1 / (2 * l1);
    const Fp = F - (d1 * d1) / (4 * l1);
    const etaVertex = -Fp / d2;
    const center: Vec2 = [xi0 * e1[0] + etaVertex * e2[0], xi0 * e1[1] + etaVertex * e2[1]];
    const k = -l1 / d2;
    let xAxis = e1;
    const yAxis = e2;
    let s = toLocal(p1, center, xAxis, yAxis);
    let tEnd = toLocal(p2, center, xAxis, yAxis);
    let t1 = s[0], t2 = tEnd[0];
    if (t2 < t1) {
        xAxis = [-xAxis[0], -xAxis[1]];
        s = toLocal(p1, center, xAxis, yAxis);
        tEnd = toLocal(p2, center, xAxis, yAxis);
        t1 = s[0]; t2 = tEnd[0];
    }
    if (!(Math.abs(t2 - t1) > 1e-12)) return null;
    const steps = Math.round(clamp(Math.ceil(Math.max(1, Math.abs(t2 - t1)) * 32), 32, 256));
    const points: Vec3[] = [];
    for (let i = 0; i <= steps; i++) {
        const t = t1 + (t2 - t1) * (i / steps);
        let x = t, y = k * t * t;
        if (i === 0) { x = s[0]; y = s[1]; }
        else if (i === steps) { x = tEnd[0]; y = tEnd[1]; }
        points.push(mapPoint(center, xAxis, yAxis, x, y));
    }
    return { points, closed: false, kind: "parabola", paramStart: t1, paramEnd: t2, steps };
}

/** 104 圆锥曲线的精确参数化求值器（本地参数 t 与 sampleConicArc 的 paramStart/paramEnd 一致）。 */
export interface ConicArcEvaluator {
    /** 求值器对应的圆锥曲线类型。 */
    kind: "ellipse" | "parabola" | "hyperbola";
    /** 有效本地参数区间 `[paramStart, paramEnd]`。 */
    domain: [number, number];
    /** 该参数区间是否表示完整闭合椭圆。 */
    closed: boolean;
    /**
     * 求值参数 `t` 处的圆锥曲线点。
     * @param t 与 `domain`、`paramStart` 一致的本地参数
     */
    eval(t: number): Vec3;
    /**
     * 求值参数 `t` 处的圆锥曲线一阶导数。
     * @param t 与 `domain`、`paramStart` 一致的本地参数
     */
    deriv(t: number): Vec3;
}

/**
 * 由 104 圆锥曲线数据构造精确参数化求值器；退化或无法识别曲线类型时返回 `null`。
 * @param data IGES 104 圆锥曲线数据
 */
export function buildConicArcEvaluator(data: ConicArcData): ConicArcEvaluator | null {
    const { a: A, b: B, c: C, d: D, e: E, f: F } = data;
    const scale = Math.max(1, Math.abs(A), Math.abs(B), Math.abs(C), Math.abs(D), Math.abs(E), Math.abs(F));
    const eps = scale * 1e-12;
    if (![A, B, C, D, E, F].every(Number.isFinite)) return null;
    const p1: Vec2 = [data.x1, data.y1];
    const p2: Vec2 = [data.x2, data.y2];
    let theta = 0.5 * Math.atan2(B, A - C);
    let e1: Vec2 = [Math.cos(theta), Math.sin(theta)];
    let e2: Vec2 = [-Math.sin(theta), Math.cos(theta)];
    let l1 = A * e1[0] * e1[0] + B * e1[0] * e1[1] + C * e1[1] * e1[1];
    let l2 = A * e2[0] * e2[0] + B * e2[0] * e2[1] + C * e2[1] * e2[1];
    let d1 = D * e1[0] + E * e1[1];
    let d2 = D * e2[0] + E * e2[1];
    if (Math.abs(l1) < Math.abs(l2)) {
        const tmp = l1; l1 = l2; l2 = tmp;
        const tmpE = e1; e1 = e2; e2 = tmpE;
        const tmpD = d1; d1 = d2; d2 = tmpD;
    }
    const linEps = eps * 100;
    const quadEps = eps * 100;
    const map = 
        /**
         * 将局部平面坐标映射回三维模型空间（保留 `zt` 平面高度）。
         * @param center 局部坐标系中心（二维）
         * @param xAxis 局部 x 轴基向量
         * @param yAxis 局部 y 轴基向量
         * @param x 局部 x 坐标
         * @param y 局部 y 坐标
         */
        (center: Vec2, xAxis: Vec2, yAxis: Vec2, x: number, y: number): Vec3 => [
        center[0] + x * xAxis[0] + y * yAxis[0],
        center[1] + x * xAxis[1] + y * yAxis[1],
        data.zt
    ];
    const derivMap = 
        /**
         * 将局部平面切向量映射回三维模型空间。
         * @param xAxis 局部 x 轴基向量
         * @param yAxis 局部 y 轴基向量
         * @param dx 局部 x 方向导数
         * @param dy 局部 y 方向导数
         */
        (xAxis: Vec2, yAxis: Vec2, dx: number, dy: number): Vec3 => [
        dx * xAxis[0] + dy * yAxis[0],
        dx * xAxis[1] + dy * yAxis[1],
        0
    ];
    const toLocal = 
        /**
         * 将二维点转换到以 `center` 为原点、`xAxis`/`yAxis` 为基的局部坐标。
         * @param p 待转换的二维点
         * @param center 局部坐标系中心
         * @param xAxis 局部 x 轴基向量
         * @param yAxis 局部 y 轴基向量
         */
        (p: Vec2, center: Vec2, xAxis: Vec2, yAxis: Vec2): Vec2 => {
        const dx = p[0] - center[0], dy = p[1] - center[1];
        return [dx * xAxis[0] + dy * xAxis[1], dx * yAxis[0] + dy * yAxis[1]];
    };
    if (Math.abs(l2) > quadEps) {
        const xi0 = -d1 / (2 * l1);
        const eta0 = -d2 / (2 * l2);
        const R = -(F - d1 * xi0 * 0.5 - d2 * eta0 * 0.5);
        if (Math.abs(R) <= eps) return null;
        const center: Vec2 = [xi0 * e1[0] + eta0 * e2[0], xi0 * e1[1] + eta0 * e2[1]];
        if (l1 * l2 > 0) {
            if (l1 * R <= 0) return null;
            const a = Math.sqrt(R / l1);
            const b = Math.sqrt(R / l2);
            if (!(a > 0) || !(b > 0)) return null;
            const xAxis = e1, yAxis = e2;
            const s = toLocal(p1, center, xAxis, yAxis);
            const tEnd = toLocal(p2, center, xAxis, yAxis);
            let t1 = Math.atan2(s[1] / b, s[0] / a);
            if (t1 < 0) t1 += Math.PI * 2;
            const coincident = Math.hypot(p1[0] - p2[0], p1[1] - p2[1]) <= Math.max(1e-9, scale * 1e-10);
            let t2: number;
            if (coincident) t2 = t1 + Math.PI * 2;
            else {
                t2 = Math.atan2(tEnd[1] / b, tEnd[0] / a);
                while (t2 <= t1 + 1e-12) t2 += Math.PI * 2;
            }
            return {
                kind: "ellipse",
                domain: [t1, t2],
                closed: coincident,
                eval: 
                    /**
                     * 求值椭圆参数 `t` 处的三维点。
                     * @param t 椭圆参数（弧度）
                     */
                    (t) => map(center, xAxis, yAxis, a * Math.cos(t), b * Math.sin(t)),
                deriv: 
                    /**
                     * 求值椭圆参数 `t` 处的一阶导数。
                     * @param t 椭圆参数（弧度）
                     */
                    (t) => derivMap(xAxis, yAxis, -a * Math.sin(t), b * Math.cos(t))
            };
        }
        let xAxis: Vec2, yAxis: Vec2, a: number, b: number;
        if (l1 * R > 0) {
            xAxis = e1; yAxis = e2;
            a = Math.sqrt(R / l1);
            b = Math.sqrt(-R / l2);
        } else if (l2 * R > 0) {
            xAxis = e2; yAxis = e1;
            a = Math.sqrt(R / l2);
            b = Math.sqrt(-R / l1);
        } else return null;
        if (!(a > 0) || !(b > 0)) return null;
        const s = toLocal(p1, center, xAxis, yAxis);
        const tEnd = toLocal(p2, center, xAxis, yAxis);
        const xTransverse = Math.abs(xAxis[0] - e1[0]) < 1e-12 && Math.abs(xAxis[1] - e1[1]) < 1e-12;
        let t1: number, t2: number;
        if (xTransverse) {
            t1 = Math.atan(s[1] / b);
            t2 = Math.atan(tEnd[1] / b);
        } else {
            t1 = Math.atan(s[0] / a);
            t2 = Math.atan(tEnd[0] / a);
        }
        const forward = t1 <= t2;
        const u0 = forward ? t1 : -t1;
        const u1 = forward ? t2 : -t2;
        const sgn = forward ? 1 : -1;
        return {
            kind: "hyperbola",
            domain: [u0, u1],
            closed: false,
            eval: 
                /**
                 * 求值双曲线参数 `u` 处的三维点。
                 * @param u 双曲线参数（弧度，按横轴选择正割/正切参数化）
                 */
                (u) => {
                const sec = 1 / Math.cos(u), tan = Math.tan(u);
                return xTransverse
                    ? map(center, xAxis, yAxis, a * sec, sgn * b * tan)
                    : map(center, xAxis, yAxis, sgn * a * tan, b * sec);
            },
            deriv: 
                /**
                 * 求值双曲线参数 `u` 处的一阶导数。
                 * @param u 双曲线参数（弧度，按横轴选择正割/正切参数化）
                 */
                (u) => {
                const sec = 1 / Math.cos(u), tan = Math.tan(u);
                return xTransverse
                    ? derivMap(xAxis, yAxis, a * sec * tan, sgn * b * sec * sec)
                    : derivMap(xAxis, yAxis, sgn * a * sec * sec, b * sec * tan);
            }
        };
    }
    if (Math.abs(l1) <= quadEps) return null;
    if (Math.abs(d2) <= linEps) return null;
    const xi0 = -d1 / (2 * l1);
    const Fp = F - (d1 * d1) / (4 * l1);
    const etaVertex = -Fp / d2;
    const center: Vec2 = [xi0 * e1[0] + etaVertex * e2[0], xi0 * e1[1] + etaVertex * e2[1]];
    const k = -l1 / d2;
    let xAxis = e1;
    const yAxis = e2;
    let s = toLocal(p1, center, xAxis, yAxis);
    let tEnd = toLocal(p2, center, xAxis, yAxis);
    let t1 = s[0], t2 = tEnd[0];
    if (t2 < t1) {
        xAxis = [-xAxis[0], -xAxis[1]];
        s = toLocal(p1, center, xAxis, yAxis);
        tEnd = toLocal(p2, center, xAxis, yAxis);
        t1 = s[0]; t2 = tEnd[0];
    }
    if (!(Math.abs(t2 - t1) > 1e-12)) return null;
    return {
        kind: "parabola",
        domain: [t1, t2],
        closed: false,
        eval: 
            /**
             * 求值抛物线参数 `t` 处的三维点。
             * @param t 抛物线本地参数
             */
            (t) => map(center, xAxis, yAxis, t, k * t * t),
        deriv: 
            /**
             * 求值抛物线参数 `t` 处的一阶导数。
             * @param t 抛物线本地参数
             */
            (t) => derivMap(xAxis, yAxis, 1, 2 * k * t)
    };
}

// ---------------------------------------------------------------------------
// 112 参数样条曲线
// ---------------------------------------------------------------------------

export interface IgesParametricCurve112 {
    /** IGES 112 的曲线类型码 `CTYPE`（仅记录，不影响求值）。 */
    ctype: number;
    /** 端点连续性声明 `H`（1..6，仅记录）。 */
    continuity: number;
    /** 坐标维数 `NDIM`（2 或 3）。 */
    ndim: number;
    /** 分段三次多项式的段数 `N`。 */
    segmentCount: number;
    /** N+1 个分段断点。 */
    breaks: number[];
    /** 每段 12 个系数：[AX,BX,CX,DX, AY,BY,CY,DY, AZ,BZ,CZ,DZ]。 */
    coefs: number[];
    /** 曲线有效参数区间 `[起始断点, 结束断点]`。 */
    domain: [number, number];
}

/**
 * 求值 IGES 112 分段三次参数样条曲线在参数 `u` 处的三维点。
 * @param data IGES 112 参数样条曲线数据
 * @param u 曲线参数（自动夹到有效定义域）
 */
export function evaluateParametricCurve112(data: IgesParametricCurve112, u: number): Vec3 {
    const N = data.segmentCount;
    const t0 = data.breaks[0], tN = data.breaks[N];
    const uc = clamp(u, t0, tN);
    let seg = 0;
    if (uc >= tN) seg = N - 1;
    else {
        let lo = 0, hi = N - 1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (uc < data.breaks[mid]) hi = mid - 1;
            else if (uc > data.breaks[mid + 1]) lo = mid + 1;
            else {
                // 落在内部断点上时优先取右侧段（除最后端点），保持连续
                seg = mid;
                if (uc >= data.breaks[mid + 1] && mid + 1 < N) seg = mid + 1;
                break;
            }
        }
        seg = clamp(seg, 0, N - 1);
    }
    const w = uc - data.breaks[seg];
    const base = seg * 12;
    const cx = data.coefs[base], bx = data.coefs[base + 1], ax2 = data.coefs[base + 2], dx3 = data.coefs[base + 3];
    const cy = data.coefs[base + 4], by = data.coefs[base + 5], ay2 = data.coefs[base + 6], dy3 = data.coefs[base + 7];
    const cz = data.coefs[base + 8], bz = data.coefs[base + 9], az2 = data.coefs[base + 10], dz3 = data.coefs[base + 11];
    const w2 = w * w, w3 = w2 * w;
    return [
        cx + bx * w + ax2 * w2 + dx3 * w3,
        cy + by * w + ay2 * w2 + dy3 * w3,
        cz + bz * w + az2 * w2 + dz3 * w3
    ];
}

/**
 * 求值 112 参数样条曲线，同时返回点与解析一阶导数。
 * @param data IGES 112 参数样条曲线数据
 * @param u 曲线参数（自动夹到有效定义域）
 */
export function evaluateParametricCurve112Derivatives(data: IgesParametricCurve112, u: number): { 
    /** 参数处的曲线点。 */
    point: Vec3; 
    /** 曲线对参数的一阶导数向量。 */
    du: Vec3 } {
    const N = data.segmentCount;
    const t0 = data.breaks[0], tN = data.breaks[N];
    const uc = clamp(u, t0, tN);
    let seg = 0;
    for (let k = 0; k < N; k++) {
        if (uc >= data.breaks[k] && uc <= data.breaks[k + 1]) { seg = k; break; }
        if (k === N - 1) seg = N - 1;
    }
    const w = uc - data.breaks[seg];
    const base = seg * 12;
    const cx = data.coefs[base], bx = data.coefs[base + 1], ax2 = data.coefs[base + 2], dx3 = data.coefs[base + 3];
    const cy = data.coefs[base + 4], by = data.coefs[base + 5], ay2 = data.coefs[base + 6], dy3 = data.coefs[base + 7];
    const cz = data.coefs[base + 8], bz = data.coefs[base + 9], az2 = data.coefs[base + 10], dz3 = data.coefs[base + 11];
    const w2 = w * w, w3 = w2 * w;
    return {
        point: [
            cx + bx * w + ax2 * w2 + dx3 * w3,
            cy + by * w + ay2 * w2 + dy3 * w3,
            cz + bz * w + az2 * w2 + dz3 * w3
        ],
        du: [
            bx + 2 * ax2 * w + 3 * dx3 * w2,
            by + 2 * ay2 * w + 3 * dy3 * w2,
            bz + 2 * az2 * w + 3 * dz3 * w2
        ]
    };
}

/**
 * 在有效定义域内均匀采样 112 参数样条曲线。
 * @param data IGES 112 参数样条曲线数据
 * @param steps 定义域内均匀细分的段数
 */
export function sampleParametricCurve112(data: IgesParametricCurve112, steps: number): Vec3[] {
    const safeSteps = Math.max(1, Math.floor(steps));
    const [a, b] = data.domain;
    const pts: Vec3[] = new Array(safeSteps + 1);
    for (let i = 0; i <= safeSteps; i++) {
        const u = a + (b - a) * (i / safeSteps);
        pts[i] = evaluateParametricCurve112(data, u);
    }
    return pts;
}

// ---------------------------------------------------------------------------
// 114 参数样条曲面
// ---------------------------------------------------------------------------

export interface IgesParametricSurface114 {
    /** IGES 114 的曲线类型码 `CTYPE`（仅记录）。 */
    ctype: number;
    /** IGES 114 的参数曲面片类型 `PTYPE`（仅记录）。 */
    ptype: number;
    /** u 方向分段数 `M`。 */
    segmentsU: number;
    /** v 方向分段数 `N`。 */
    segmentsV: number;
    /** u 方向断点列表（长度 `M+1`）。 */
    breaksU: number[];
    /** v 方向断点列表（长度 `N+1`）。 */
    breaksV: number[];
    /** 块顺序：j (u 网格) 外层，k (v 网格) 内层；每块 48 值 [X16,Y16,Z16]。 */
    blocks: number[];
    /** u 方向有效参数区间。 */
    domainU: [number, number];
    /** v 方向有效参数区间。 */
    domainV: [number, number];
}

/**
 * 求值 IGES 114 张量积双三次参数样条曲面在 `(u,v)` 处的三维点。
 * @param data IGES 114 参数样条曲面数据
 * @param u u 方向参数（自动夹到有效定义域）
 * @param v v 方向参数（自动夹到有效定义域）
 */
export function evaluateParametricSurface114(data: IgesParametricSurface114, u: number, v: number): Vec3 {
    const M = data.segmentsU, N = data.segmentsV;
    const [u0, u1] = data.domainU;
    const [v0, v1] = data.domainV;
    const uc = clamp(u, u0, u1);
    const vc = clamp(v, v0, v1);
    let i = 0;
    if (uc >= u1) i = M - 1;
    else {
        for (let k = 0; k < M; k++) {
            if (uc >= data.breaksU[k] && uc <= data.breaksU[k + 1]) { i = k; break; }
        }
        if (uc > data.breaksU[i + 1] && i + 1 < M) i++;
    }
    let j = 0;
    if (vc >= v1) j = N - 1;
    else {
        for (let k = 0; k < N; k++) {
            if (vc >= data.breaksV[k] && vc <= data.breaksV[k + 1]) { j = k; break; }
        }
        if (vc > data.breaksV[j + 1] && j + 1 < N) j++;
    }
    i = clamp(i, 0, M - 1);
    j = clamp(j, 0, N - 1);
    const uu = uc - data.breaksU[i];
    const vv = vc - data.breaksV[j];
    const up = [1, uu, uu * uu, uu * uu * uu];
    const vp = [1, vv, vv * vv, vv * vv * vv];
    const blockIndex = i * (N + 1) + j;
    const base = blockIndex * 48;
    const out: Vec3 = [0, 0, 0];
    for (let c = 0; c < 3; c++) {
        let sum = 0;
        const cbase = base + c * 16;
        for (let dv = 0; dv < 4; dv++) {
            for (let du = 0; du < 4; du++) {
                sum += data.blocks[cbase + dv * 4 + du] * vp[dv] * up[du];
            }
        }
        out[c] = sum;
    }
    return out;
}

/**
 * 求值 114 参数样条曲面，同时返回点与解析一阶偏导。
 * @param data IGES 114 参数样条曲面数据
 * @param u u 方向参数（自动夹到有效定义域）
 * @param v v 方向参数（自动夹到有效定义域）
 */
export function evaluateParametricSurface114Derivatives(
    data: IgesParametricSurface114,
    u: number,
    v: number
): { 
    /** 参数处的曲面点。 */
    point: Vec3; 
    /** 曲面沿 u 方向的一阶偏导。 */
    du: Vec3; 
    /** 曲面沿 v 方向的一阶偏导。 */
    dv: Vec3 } {
    const M = data.segmentsU, N = data.segmentsV;
    const [u0, u1] = data.domainU;
    const [v0, v1] = data.domainV;
    const uc = clamp(u, u0, u1);
    const vc = clamp(v, v0, v1);
    let i = 0;
    if (uc >= u1) i = M - 1;
    else for (let k = 0; k < M; k++) if (uc >= data.breaksU[k] && uc <= data.breaksU[k + 1]) { i = k; break; }
    let j = 0;
    if (vc >= v1) j = N - 1;
    else for (let k = 0; k < N; k++) if (vc >= data.breaksV[k] && vc <= data.breaksV[k + 1]) { j = k; break; }
    i = clamp(i, 0, M - 1);
    j = clamp(j, 0, N - 1);
    const uu = uc - data.breaksU[i];
    const vv = vc - data.breaksV[j];
    const up = [1, uu, uu * uu, uu * uu * uu];
    const vp = [1, vv, vv * vv, vv * vv * vv];
    const dup = [0, 1, 2 * uu, 3 * uu * uu];
    const dvp = [0, 1, 2 * vv, 3 * vv * vv];
    const base = (i * (N + 1) + j) * 48;
    const point: Vec3 = [0, 0, 0];
    const du: Vec3 = [0, 0, 0];
    const dv: Vec3 = [0, 0, 0];
    for (let c = 0; c < 3; c++) {
        let s0 = 0, s1 = 0, s2 = 0;
        const cbase = base + c * 16;
        for (let kv = 0; kv < 4; kv++) {
            for (let ku = 0; ku < 4; ku++) {
                const coef = data.blocks[cbase + kv * 4 + ku];
                s0 += coef * vp[kv] * up[ku];
                s1 += coef * vp[kv] * dup[ku];
                s2 += coef * dvp[kv] * up[ku];
            }
        }
        point[c] = s0; du[c] = s1; dv[c] = s2;
    }
    return { point, du, dv };
}

// ---------------------------------------------------------------------------
// UV 多边形 earcut（参数域裁剪）
// ---------------------------------------------------------------------------

export interface UVTriangulationResult {
    /** 清理并规范绕序后的二维顶点列表（外环在前、孔洞随后）。 */
    points: Vec2[];
    /** 指向 `points` 的正向三角形索引列表。 */
    triangles: [number, number, number][];
}

/**
 * 清理二维裁剪环：移除非有限点、连续重复点与首尾重复点，并去除近似共线的冗余顶点。
 * @param points 原始二维环点列
 * @param eps 距离与共线判定容差
 */
function cleanLoop2D(points: Vec2[], eps: number): Vec2[] {
    const out: Vec2[] = [];
    for (const p of points) {
        if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
        if (out.length === 0 || Math.hypot(out[out.length - 1][0] - p[0], out[out.length - 1][1] - p[1]) > eps) {
            out.push([p[0], p[1]]);
        }
    }
    if (out.length > 1 && Math.hypot(out[0][0] - out[out.length - 1][0], out[0][1] - out[out.length - 1][1]) <= eps) out.pop();
    // 去除参数域共线冗余点：带密集采样直边的裁剪环会产生极细长耳三角形，
    // 在曲面上其平面弦面积会严重偏离真实曲面片（UV 面积极小但弦跨过曲率）。
    if (out.length > 3) {
        const collinearTol = Math.max(eps * 16, 1e-14);
        let changed = true;
        while (changed && out.length > 3) {
            changed = false;
            for (let i = 0; i < out.length && out.length > 3; i++) {
                const a = out[(i - 1 + out.length) % out.length];
                const b = out[i];
                const c = out[(i + 1) % out.length];
                const dx = c[0] - a[0], dy = c[1] - a[1];
                const len2 = dx * dx + dy * dy;
                if (!(len2 > 1e-30)) continue;
                let t = ((b[0] - a[0]) * dx + (b[1] - a[1]) * dy) / len2;
                if (t < 0) t = 0; else if (t > 1) t = 1;
                const qx = a[0] + t * dx - b[0], qy = a[1] + t * dy - b[1];
                if (qx * qx + qy * qy <= collinearTol * collinearTol) {
                    out.splice(i, 1);
                    i--;
                    changed = true;
                }
            }
        }
    }
    return out;
}

/**
 * 计算二维环的有符号面积（逆时针为正、顺时针为负）。
 * @param loop 二维环点列
 */
function signedArea2D(loop: Vec2[]): number {
    let a = 0;
    for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
        a += loop[j][0] * loop[i][1] - loop[i][0] * loop[j][1];
    }
    return a * 0.5;
}

/**
 * 参数域多边形（外环加孔洞）的 earcut 三角化。返回的三角形顶点索引指向 `points`（外环点后接各孔洞点），绕序统一为外环 CCW、孔洞 CW。
 * @param outer 外环二维点列
 * @param holes 孔洞环二维点列列表
 */
export function triangulateUVLoops(outer: Vec2[], holes: Vec2[][]): UVTriangulationResult | null {
    if (outer.length < 3) return null;
    if (outer.length > 8192) return null;
    if (holes.length > 256) return null;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of outer) {
        if (p[0] < minX) minX = p[0]; if (p[0] > maxX) maxX = p[0];
        if (p[1] < minY) minY = p[1]; if (p[1] > maxY) maxY = p[1];
    }
    const diag = Math.hypot(maxX - minX, maxY - minY);
    const eps = Math.max(1e-14, diag * 1e-12);
    let outerLoop = cleanLoop2D(outer, eps);
    if (outerLoop.length < 3) return null;
    const outerArea = signedArea2D(outerLoop);
    if (!(Math.abs(outerArea) > eps * eps)) return null;
    if (outerArea < 0) outerLoop.reverse();
    const points: Vec2[] = outerLoop.map(p => [p[0], p[1]] as Vec2);
    const flat: number[] = [];
    for (const p of outerLoop) flat.push(p[0], p[1]);
    const holeIndices: number[] = [];
    let totalHolePoints = 0;
    for (const rawHole of holes) {
        let hole = cleanLoop2D(rawHole, eps);
        if (hole.length < 3) continue;
        const ha = signedArea2D(hole);
        if (!(Math.abs(ha) > eps * eps)) continue;
        if (ha > 0) hole.reverse();
        totalHolePoints += hole.length;
        if (totalHolePoints > 32768) return null;
        holeIndices.push(points.length);
        for (const p of hole) {
            points.push([p[0], p[1]]);
            flat.push(p[0], p[1]);
        }
    }
    let raw: number[] = [];
    try {
        raw = earcut(flat, holeIndices.length > 0 ? holeIndices : null, 2);
    } catch {
        return null;
    }
    const areaEps = Math.max(1e-30, Math.abs(outerArea) * 1e-13);
    const triangles: [number, number, number][] = [];
    for (let i = 0; i + 2 < raw.length; i += 3) {
        const a = raw[i], b = raw[i + 1], c = raw[i + 2];
        if (!Number.isInteger(a) || !Number.isInteger(b) || !Number.isInteger(c)) continue;
        if (a < 0 || b < 0 || c < 0 || a >= points.length || b >= points.length || c >= points.length) continue;
        if (a === b || b === c || a === c) continue;
        const ax = flat[a * 2], ay = flat[a * 2 + 1];
        const bx = flat[b * 2], by = flat[b * 2 + 1];
        const cx = flat[c * 2], cy = flat[c * 2 + 1];
        const twiceArea = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
        if (!(twiceArea > areaEps)) continue;
        triangles.push([a, b, c]);
    }
    if (triangles.length === 0) return null;
    return { points, triangles };
}

// ---------------------------------------------------------------------------
// 通用曲面数值反求（118/120/122/140/114 等参数曲面）
// ---------------------------------------------------------------------------

export interface ParamSpaceDomain {
    /** 参数域 u 方向下界。 */
    u0: number;
    /** 参数域 u 方向上界。 */
    u1: number;
    /** 参数域 v 方向下界。 */
    v0: number;
    /** 参数域 v 方向上界。 */
    v1: number;
}

/**
 * 在有限参数域内反求三维点对应的 `(u,v)`：粗网格搜索加阻尼 Gauss-Newton。`evalPoint` 使用局部（定义空间）坐标；`target` 必须位于同一坐标系。
 * @param evalPoint 参数曲面求值函数（输入 u、v，返回局部空间点）
 * @param domain 有限参数域矩形
 * @param target 待反求的局部空间目标点
 * @param hint 可选的上一个参数解，用于多解时保持连续性
 * @param coarseN 粗网格每方向分段数（至少按 4 处理）
 * @param evalDerivatives 可选的解析偏导函数；缺失时使用有限差分
 */
export function invertParamSurfaceNumerically(
    evalPoint: (u: number, v: number) => Vec3,
    domain: ParamSpaceDomain,
    target: Vec3,
    hint?: [number, number],
    coarseN = 10,
    evalDerivatives?: (u: number, v: number) => { 
        /** 曲面沿 u 方向的一阶偏导（解析值或差分值）。 */
        du: Vec3; 
        /** 曲面沿 v 方向的一阶偏导（解析值或差分值）。 */
        dv: Vec3 }
): [number, number] | null {
    const { u0, u1, v0, v1 } = domain;
    if (!(u1 > u0) || !(v1 > v0)) return null;
    const dist2 = 
        /**
         * 计算三维点到目标点的平方距离。
         * @param p 待测量的三维点
         */
        (p: Vec3): number => (p[0] - target[0]) ** 2 + (p[1] - target[1]) ** 2 + (p[2] - target[2]) ** 2;
    // 曲面尺度
    const p00 = evalPoint(u0, v0), p10 = evalPoint(u1, v0), p01 = evalPoint(u0, v1), p11 = evalPoint(u1, v1);
    const scale = Math.max(1e-9, distance3(p00, p10), distance3(p00, p01), distance3(p00, p11));
    const acceptD2 = Math.max(1e-18, (scale * 2e-5) ** 2);
    const derivative = 
        /**
         * 返回参数处的曲面偏导；优先使用调用方提供的解析偏导，否则使用有限差分。
         * @param u 待求偏导的 u 参数
         * @param v 待求偏导的 v 参数
         */
        (u: number, v: number): { 
        /** 使用有限差分估计的 u 方向一阶偏导。 */
        du: Vec3; 
        /** 使用有限差分估计的 v 方向一阶偏导。 */
        dv: Vec3 } => {
        if (evalDerivatives) return evalDerivatives(u, v);
        const hu = Math.max(1e-9, (u1 - u0) * 1e-5);
        const hv = Math.max(1e-9, (v1 - v0) * 1e-5);
        const uLo = Math.max(u0, u - hu), uHi = Math.min(u1, u + hu);
        const vLo = Math.max(v0, v - hv), vHi = Math.min(v1, v + hv);
        const pu0 = evalPoint(uLo, v), pu1 = evalPoint(uHi, v);
        const pv0 = evalPoint(u, vLo), pv1 = evalPoint(u, vHi);
        return {
            du: [(pu1[0] - pu0[0]) / (uHi - uLo), (pu1[1] - pu0[1]) / (uHi - uLo), (pu1[2] - pu0[2]) / (uHi - uLo)],
            dv: [(pv1[0] - pv0[0]) / (vHi - vLo), (pv1[1] - pv0[1]) / (vHi - vLo), (pv1[2] - pv0[2]) / (vHi - vLo)]
        };
    };
    // 多起点：提示点、四角、中心与粗网格上最优的若干种子
    const seeds: { 
        /** 种子点的 u 参数。 */
        u: number; 
        /** 种子点的 v 参数。 */
        v: number; 
        /** 种子点对应曲面点到目标的平方距离。 */
        d: number }[] = [];
    const pushSeed = 
        /**
         * 向反求种子列表追加一个参数点及其到目标的平方距离。
         * @param u 种子点的 u 参数
         * @param v 种子点的 v 参数
         */
        (u: number, v: number): void => {
        seeds.push({ u, v, d: dist2(evalPoint(u, v)) });
    };
    if (hint) pushSeed(clamp(hint[0], u0, u1), clamp(hint[1], v0, v1));
    pushSeed((u0 + u1) * 0.5, (v0 + v1) * 0.5);
    pushSeed(u0, v0); pushSeed(u1, v0); pushSeed(u0, v1); pushSeed(u1, v1);
    const N = Math.max(4, coarseN);
    for (let iv = 0; iv <= N; iv++) {
        const vv = v0 + (v1 - v0) * (iv / N);
        for (let iu = 0; iu <= N; iu++) {
            const uu = u0 + (u1 - u0) * (iu / N);
            pushSeed(uu, vv);
        }
    }
    seeds.sort((a, b) => a.d - b.d);
    const starts = seeds.slice(0, 8);
    interface Candidate { 
        /** 候选参数解的 u 值。 */
        u: number; 
        /** 候选参数解的 v 值。 */
        v: number; 
        /** 候选参数解对应曲面点到目标的平方残差。 */
        d: number; }
    const candidates: Candidate[] = [];
    for (const seed of starts) {
        let u = seed.u, v = seed.v;
        let bestD2 = seed.d;
        let lambda = 1e-8;
        for (let iter = 0; iter < 48; iter++) {
            if (bestD2 <= 1e-26) break;
            const p = evalPoint(u, v);
            const rx = target[0] - p[0], ry = target[1] - p[1], rz = target[2] - p[2];
            const { du, dv } = derivative(u, v);
            const a = du[0] * du[0] + du[1] * du[1] + du[2] * du[2];
            const b = du[0] * dv[0] + du[1] * dv[1] + du[2] * dv[2];
            const c = dv[0] * dv[0] + dv[1] * dv[1] + dv[2] * dv[2];
            const e = du[0] * rx + du[1] * ry + du[2] * rz;
            const f = dv[0] * rx + dv[1] * ry + dv[2] * rz;
            const aa = a + lambda * Math.max(1e-12, a);
            const cc = c + lambda * Math.max(1e-12, c);
            const det = aa * cc - b * b;
            if (!(Math.abs(det) > 1e-30 * Math.max(1, a * c))) { lambda = Math.min(1, lambda * 10 + 1e-8); continue; }
            let dU = (e * cc - b * f) / det;
            let dV = (aa * f - b * e) / det;
            const maxStepU = (u1 - u0) * 0.5;
            const maxStepV = (v1 - v0) * 0.5;
            dU = clamp(dU, -maxStepU, maxStepU);
            dV = clamp(dV, -maxStepV, maxStepV);
            let improved = false;
            let alpha = 1.0;
            for (let tries = 0; tries < 10; tries++) {
                const nu = clamp(u + alpha * dU, u0, u1);
                const nv = clamp(v + alpha * dV, v0, v1);
                const d = dist2(evalPoint(nu, nv));
                if (d < bestD2 - 1e-24) {
                    bestD2 = d; u = nu; v = nv; improved = true;
                    lambda = Math.max(1e-12, lambda * 0.3);
                    break;
                }
                alpha *= 0.5;
            }
            if (!improved) {
                lambda = Math.min(10, lambda * 10 + 1e-9);
                if (lambda >= 10) break;
            }
            if (Math.abs(dU) * (u1 - u0) + Math.abs(dV) * (v1 - v0) < 1e-13) break;
        }
        if (bestD2 <= acceptD2) candidates.push({ u, v, d: bestD2 });
    }
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => a.d - b.d);
    if (hint) {
        // 多值曲面：在残差接近最优的候选中选与上一个边界点参数距离最近者，保证边界连续性
        let chosen = candidates[0];
        let chosenScore = Infinity;
        const limitD = Math.max(candidates[0].d * 4, acceptD2 * 0.04);
        for (const c of candidates) {
            if (c.d > limitD) continue;
            const score = Math.hypot((c.u - hint[0]) / (u1 - u0), (c.v - hint[1]) / (v1 - v0)) + Math.sqrt(c.d) / scale * 0.01;
            if (score < chosenScore) { chosenScore = score; chosen = c; }
        }
        return [chosen.u, chosen.v];
    }
    return [candidates[0].u, candidates[0].v];
}

// ---------------------------------------------------------------------------
// CSG 实体网格构建（150-168）
// ---------------------------------------------------------------------------

export interface TriangleMeshData {
    /** 交错存储的顶点坐标数组 `[x0,y0,z0,x1,...]`。 */
    positions: number[];
    /** 每个顶点的法线（可选；缺失时由加载器按面计算）。 */
    normals?: number[];
    /** 每项为三个从 0 开始的顶点下标的三角形列表。 */
    triangles: number[][];
}

/**
 * 返回三角形两条邻边叉积的模长（三角形面积的两倍）。
 * @param a 三角形第一个顶点
 * @param b 三角形第二个顶点
 * @param c 三角形第三个顶点
 */
function triArea2(a: Vec3, b: Vec3, c: Vec3): number {
    const u = vecSub(b, a), v = vecSub(c, a);
    const cr = vecCross(u, v);
    return Math.hypot(cr[0], cr[1], cr[2]);
}

/**
 * 压缩三角网格：仅保留有效三角形引用的顶点、同步法线并移除零面积三角形。
 * @param positions 交错存储的顶点坐标数组
 * @param triangles 三角形顶点索引列表
 * @param normals 可选的逐顶点法线数组
 */
function compactMesh(positions: number[], triangles: number[][], normals?: number[]): TriangleMeshData {
    const outTris: number[][] = [];
    const remap = new Map<number, number>();
    const outPos: number[] = [];
    const outNorm: number[] | undefined = normals ? [] : undefined;
    const getNew = 
        /**
         * 为旧顶点下标分配紧凑后的新下标，并复制坐标与法线。
         * @param i 原顶点下标
         */
        (i: number): number => {
        let ni = remap.get(i);
        if (ni === undefined) {
            ni = outPos.length / 3;
            outPos.push(positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]);
            if (outNorm && normals) outNorm.push(normals[i * 3], normals[i * 3 + 1], normals[i * 3 + 2]);
            remap.set(i, ni);
        }
        return ni;
    };
    for (const t of triangles) {
        const a: Vec3 = [positions[t[0] * 3], positions[t[0] * 3 + 1], positions[t[0] * 3 + 2]];
        const b: Vec3 = [positions[t[1] * 3], positions[t[1] * 3 + 1], positions[t[1] * 3 + 2]];
        const c: Vec3 = [positions[t[2] * 3], positions[t[2] * 3 + 1], positions[t[2] * 3 + 2]];
        if (triArea2(a, b, c) <= 1e-20) continue;
        outTris.push([getNew(t[0]), getNew(t[1]), getNew(t[2])]);
    }
    return { positions: outPos, normals: outNorm, triangles: outTris };
}

/**
 * 用有向四面体体积和计算闭合三角网格的有向体积。
 * @param mesh 待计算体积的三角网格
 */
export function signedVolumeOfMesh(mesh: TriangleMeshData): number {
    let volume = 0;
    const p = mesh.positions;
    for (const t of mesh.triangles) {
        const a = t[0] * 3, b = t[1] * 3, c = t[2] * 3;
        const ax = p[a], ay = p[a + 1], az = p[a + 2];
        const bx = p[b], by = p[b + 1], bz = p[b + 2];
        const cx = p[c], cy = p[c + 1], cz = p[c + 2];
        volume += (ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)) / 6;
    }
    return volume;
}

/**
 * 原地翻转所有三角形绕序，并同步取反法线。
 * @param mesh 要翻转的三角网格
 */
function reverseMesh(mesh: TriangleMeshData): void {
    for (const t of mesh.triangles) {
        const tmp = t[1]; t[1] = t[2]; t[2] = tmp;
    }
    if (mesh.normals) {
        for (let i = 0; i < mesh.normals.length; i++) mesh.normals[i] = -mesh.normals[i];
    }
}

/**
 * 对闭合实体网格统一法向朝外：有向体积为负时翻转全部三角形。
 * @param mesh 待定向的三角网格
 */
export function orientMeshOutward(mesh: TriangleMeshData): TriangleMeshData {
    if (signedVolumeOfMesh(mesh) < 0) reverseMesh(mesh);
    return mesh;
}

/**
 * 由期望的 X 轴与 Z 轴构造右手正交局部基，并处理退化输入。
 * @param xAxisIn 期望的局部 X 轴向量
 * @param zAxisIn 期望的局部 Z 轴向量
 */
function localBasis(xAxisIn: Vec3, zAxisIn: Vec3): { 
    /** 局部正交基的 X 轴单位向量。 */
    X: Vec3; 
    /** 局部正交基的 Y 轴单位向量。 */
    Y: Vec3; 
    /** 局部正交基的 Z 轴单位向量。 */
    Z: Vec3 } {
    const X = normalizeVec3(xAxisIn) ?? [1, 0, 0];
    const Z0 = normalizeVec3(zAxisIn) ?? [0, 0, 1];
    const Y = normalizeVec3(vecCross(Z0, X)) ?? normalizeVec3(vecCross([0, 0, 1], X)) ?? [0, 1, 0];
    const Z = normalizeVec3(vecCross(X, Y)) ?? Z0;
    return { X, Y, Z };
}

/**
 * 按局部坐标三元组向网格追加顶点位置。
 * @param positions 交错存储的顶点坐标数组
 * @param triangles 调用方维护的三角形索引列表（本函数不修改）
 * @param idx 调用方维护的顶点索引列表（本函数不修改）
 * @param base 局部基原点
 * @param X 局部基 X 轴方向
 * @param Y 局部基 Y 轴方向
 * @param Z 局部基 Z 轴方向
 * @param coords 待追加顶点的局部坐标三元组列表
 */
function addLocalQuad(positions: number[], triangles: number[][], idx: number[], base: Vec3, X: Vec3, Y: Vec3, Z: Vec3, coords: [number, number, number][]): void {
    for (const [x, y, z] of coords) {
        positions.push(
            base[0] + x * X[0] + y * Y[0] + z * Z[0],
            base[1] + x * X[1] + y * Y[1] + z * Z[1],
            base[2] + x * X[2] + y * Y[2] + z * Z[2]
        );
    }
}

/**
 * 构建 150 块体（Block）的闭合三角网格。
 * @param LX 局部 X 方向长度
 * @param LY 局部 Y 方向长度
 * @param LZ 局部 Z 方向长度
 * @param origin 局部坐标系原点
 * @param xAxis 局部 X 轴方向
 * @param zAxis 局部 Z 轴方向
 */
export function buildBlockMesh(LX: number, LY: number, LZ: number, origin: Vec3, xAxis: Vec3, zAxis: Vec3): TriangleMeshData {
    return buildBlockOrWedge(LX, LY, LZ, LX, origin, xAxis, zAxis, false);
}

/**
 * 构建 152 直角楔形体网格；顶面沿 X 方向长度为 `LTX`，`LTX=0` 时退化为半块。
 * @param LX 底面 X 方向长度
 * @param LY Y 方向长度
 * @param LZ Z 方向高度
 * @param LTX 顶面沿局部 X 方向的长度
 * @param origin 局部坐标系原点
 * @param xAxis 局部 X 轴方向
 * @param zAxis 局部 Z 轴方向
 */
export function buildWedgeMesh(LX: number, LY: number, LZ: number, LTX: number, origin: Vec3, xAxis: Vec3, zAxis: Vec3): TriangleMeshData {
    return buildBlockOrWedge(LX, LY, LZ, LTX, origin, xAxis, zAxis, true);
}

/**
 * 构建 150 块体或 152 直角楔形体的闭合三角网格；两者共享同一套拓扑生成流程。
 * @param LX 底面 X 方向长度
 * @param LY Y 方向长度
 * @param LZ Z 方向高度
 * @param LTX 顶面沿局部 X 方向的长度
 * @param origin 局部坐标系原点
 * @param xAxis 局部 X 轴方向
 * @param zAxis 局部 Z 轴方向
 * @param wedge 是否生成楔形体（false 为块体）
 */
function buildBlockOrWedge(LX: number, LY: number, LZ: number, LTX: number, origin: Vec3, xAxis: Vec3, zAxis: Vec3, wedge: boolean): TriangleMeshData {
    const { X, Y, Z } = localBasis(xAxis, zAxis);
    const positions: number[] = [];
    const pts: Vec3[] = [];
    const push = 
        /**
         * 将局部坐标映射到世界坐标，追加顶点并返回其新下标。
         * @param x 局部 X 坐标
         * @param y 局部 Y 坐标
         * @param z 局部 Z 坐标
         */
        (x: number, y: number, z: number): number => {
        const p: Vec3 = [
            origin[0] + x * X[0] + y * Y[0] + z * Z[0],
            origin[1] + x * X[1] + y * Y[1] + z * Z[1],
            origin[2] + x * X[2] + y * Y[2] + z * Z[2]
        ];
        pts.push(p);
        positions.push(p[0], p[1], p[2]);
        return pts.length - 1;
    };
    const topX = wedge ? LTX : LX;
    // 0..3 底面（z=0），4..7 顶面（z=LZ）
    push(0, 0, 0); push(LX, 0, 0); push(LX, LY, 0); push(0, LY, 0);
    push(0, 0, LZ); push(topX, 0, LZ); push(topX, LY, LZ); push(0, LY, LZ);
    const tris: number[][] = [
        [0, 3, 2], [0, 2, 1],       // 底面（-Z）
        [4, 5, 6], [4, 6, 7],       // 顶面（+Z）
        [0, 1, 5], [0, 5, 4],       // 前面（-Y）
        [3, 7, 6], [3, 6, 2],       // 后面（+Y）
        [0, 4, 7], [0, 7, 3],       // 左面（-X）
        [1, 2, 6], [1, 6, 5]        // 右面/斜面（+X）
    ];
    const out = compactMesh(positions, tris);
    return orientMeshOutward(out);
}

/**
 * 构建 154 圆柱或 156 圆锥台的统一三角网格；`radiusTop` 为 0 时生成尖顶圆锥。
 * @param height 沿轴向的高度
 * @param radiusBase 底面半径
 * @param radiusTop 顶面半径（0 表示尖顶圆锥）
 * @param origin 底面中心点
 * @param axis 圆柱/圆锥轴向
 * @param segments 圆周分段数（限制在 8..256）
 */
export function buildCylinderConeMesh(
    height: number,
    radiusBase: number,
    radiusTop: number,
    origin: Vec3,
    axis: Vec3,
    segments = 64
): TriangleMeshData {
    const n = Math.max(8, Math.min(256, Math.floor(segments)));
    const { x: X, y: Y } = planeBasisFromNormal(axis);
    const Z = normalizeVec3(axis) ?? [0, 0, 1];
    const positions: number[] = [];
    const normals: number[] = [];
    const tris: number[][] = [];
    const pointAt = 
        /**
         * 按柱坐标（半径、角度、轴向高度）计算圆柱/圆锥表面上的三维点。
         * @param r 到轴线的径向距离
         * @param theta 绕轴角度（弧度）
         * @param h 沿轴向的高度
         */
        (r: number, theta: number, h: number): [number, number, number] => [
        origin[0] + r * (Math.cos(theta) * X[0] + Math.sin(theta) * Y[0]) + h * Z[0],
        origin[1] + r * (Math.cos(theta) * X[1] + Math.sin(theta) * Y[1]) + h * Z[1],
        origin[2] + r * (Math.cos(theta) * X[2] + Math.sin(theta) * Y[2]) + h * Z[2]
    ];
    const addVertex = 
        /**
         * 追加带位置与法线的顶点并返回其索引。
         * @param p 顶点位置三元组
         * @param n 顶点法线三元组
         */
        (p: [number, number, number], n: [number, number, number]): number => {
        const idx = positions.length / 3;
        positions.push(p[0], p[1], p[2]);
        normals.push(n[0], n[1], n[2]);
        return idx;
    };
    const sideSlope = (radiusBase - radiusTop) / height;
    const invLen = 1 / Math.hypot(1, sideSlope);
    const baseCenter = addVertex(pointAt(0, 0, 0), [-Z[0], -Z[1], -Z[2]]);
    const bottomRing: number[] = [];
    const topRing: number[] = [];
    for (let i = 0; i < n; i++) {
        const th = (i / n) * Math.PI * 2;
        const c = Math.cos(th), s = Math.sin(th);
        const radial: Vec3 = [c * X[0] + s * Y[0], c * X[1] + s * Y[1], c * X[2] + s * Y[2]];
        const nSide: Vec3 = [
            (radial[0] + sideSlope * Z[0]) * invLen,
            (radial[1] + sideSlope * Z[1]) * invLen,
            (radial[2] + sideSlope * Z[2]) * invLen
        ];
        bottomRing.push(addVertex(pointAt(radiusBase, th, 0), nSide as [number, number, number]));
        if (radiusTop > 1e-12) {
            topRing.push(addVertex(pointAt(radiusTop, th, height), nSide as [number, number, number]));
        }
    }
    let topCenter = -1;
    if (radiusTop > 1e-12) topCenter = addVertex(pointAt(0, 0, height), [Z[0], Z[1], Z[2]]);
    for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        // 侧面
        if (radiusTop > 1e-12) {
            tris.push([bottomRing[i], bottomRing[j], topRing[j]]);
            tris.push([bottomRing[i], topRing[j], topRing[i]]);
        } else {
            // 顶点位于轴上
            const apex = addVertex(pointAt(0, 0, height), [0, 0, 0]);
            tris.push([bottomRing[i], bottomRing[j], apex]);
        }
        // 底盖（-Z）
        tris.push([baseCenter, bottomRing[j], bottomRing[i]]);
        // 顶盖（+Z）
        if (radiusTop > 1e-12) tris.push([topCenter, topRing[i], topRing[j]]);
    }
    const out = compactMesh(positions, tris, normals);
    return orientMeshOutward(out);
}

/**
 * 构建 158 球体网格。
 * @param radius 球半径
 * @param origin 球心
 * @param xAxis 局部 X 轴方向
 * @param zAxis 局部 Z 轴方向
 * @param segU 经度方向分段数
 * @param segV 纬度方向分段数
 */
export function buildSphereMesh(radius: number, origin: Vec3, xAxis: Vec3, zAxis: Vec3, segU = 48, segV = 24): TriangleMeshData {
    const { X, Y, Z } = localBasis(xAxis, zAxis);
    const positions: number[] = [];
    const normals: number[] = [];
    const tris: number[][] = [];
    const idx: number[][] = [];
    for (let iv = 0; iv <= segV; iv++) {
        const v = -Math.PI / 2 + Math.PI * (iv / segV);
        const cv = Math.cos(v), sv = Math.sin(v);
        const row: number[] = [];
        for (let iu = 0; iu <= segU; iu++) {
            const u = (iu / segU) * Math.PI * 2;
            const nx = cv * Math.cos(u), ny = cv * Math.sin(u), nz = sv;
            const rx = nx * X[0] + ny * Y[0] + nz * Z[0];
            const ry = nx * X[1] + ny * Y[1] + nz * Z[1];
            const rz = nx * X[2] + ny * Y[2] + nz * Z[2];
            row.push(positions.length / 3);
            positions.push(origin[0] + radius * rx, origin[1] + radius * ry, origin[2] + radius * rz);
            normals.push(rx, ry, rz);
        }
        idx.push(row);
    }
    for (let iv = 0; iv < segV; iv++) {
        for (let iu = 0; iu < segU; iu++) {
            const a = idx[iv][iu], b = idx[iv][iu + 1], c = idx[iv + 1][iu + 1], d = idx[iv + 1][iu];
            if (iv !== 0) tris.push([a, b, c]);
            if (iv !== segV - 1) tris.push([a, c, d]);
        }
    }
    const out = compactMesh(positions, tris, normals);
    return orientMeshOutward(out);
}

/**
 * 构建 160 环面网格。
 * @param majorRadius 环面主半径（旋转中心到管中心）
 * @param minorRadius 管截面半径
 * @param origin 环面中心
 * @param xAxis 局部 X 轴方向
 * @param zAxis 局部 Z 轴方向
 * @param segU 环向分段数
 * @param segV 管截面分段数
 */
export function buildTorusMesh(majorRadius: number, minorRadius: number, origin: Vec3, xAxis: Vec3, zAxis: Vec3, segU = 64, segV = 32): TriangleMeshData {
    const { X, Y, Z } = localBasis(xAxis, zAxis);
    const positions: number[] = [];
    const normals: number[] = [];
    const tris: number[][] = [];
    const idx: number[][] = [];
    for (let iv = 0; iv <= segV; iv++) {
        const v = (iv / segV) * Math.PI * 2;
        const cv = Math.cos(v), sv = Math.sin(v);
        const rho = majorRadius + minorRadius * cv;
        const row: number[] = [];
        for (let iu = 0; iu <= segU; iu++) {
            const u = (iu / segU) * Math.PI * 2;
            const cu = Math.cos(u), su = Math.sin(u);
            const nx = cv * cu, ny = cv * su, nz = sv;
            const rx = nx * X[0] + ny * Y[0] + nz * Z[0];
            const ry = nx * X[1] + ny * Y[1] + nz * Z[1];
            const rz = nx * X[2] + ny * Y[2] + nz * Z[2];
            row.push(positions.length / 3);
            positions.push(
                origin[0] + rho * (cu * X[0] + su * Y[0]) + minorRadius * sv * Z[0],
                origin[1] + rho * (cu * X[1] + su * Y[1]) + minorRadius * sv * Z[1],
                origin[2] + rho * (cu * X[2] + su * Y[2]) + minorRadius * sv * Z[2]
            );
            normals.push(rx, ry, rz);
        }
        idx.push(row);
    }
    for (let iv = 0; iv < segV; iv++) {
        for (let iu = 0; iu < segU; iu++) {
            const a = idx[iv][iu], b = idx[iv][iu + 1], c = idx[iv + 1][iu + 1], d = idx[iv + 1][iu];
            tris.push([a, b, c]);
            tris.push([a, c, d]);
        }
    }
    const out = compactMesh(positions, tris, normals);
    return orientMeshOutward(out);
}

/**
 * 构建 168 椭球网格（三个半轴沿局部 X/Y/Z 轴）。
 * @param rx 局部 X 方向半轴长度
 * @param ry 局部 Y 方向半轴长度
 * @param rz 局部 Z 方向半轴长度
 * @param origin 椭球中心
 * @param xAxis 局部 X 轴方向
 * @param zAxis 局部 Z 轴方向
 * @param segU 经度方向分段数
 * @param segV 纬度方向分段数
 */
export function buildEllipsoidMesh(rx: number, ry: number, rz: number, origin: Vec3, xAxis: Vec3, zAxis: Vec3, segU = 48, segV = 24): TriangleMeshData {
    const { X, Y, Z } = localBasis(xAxis, zAxis);
    const positions: number[] = [];
    const normals: number[] = [];
    const tris: number[][] = [];
    const idx: number[][] = [];
    for (let iv = 0; iv <= segV; iv++) {
        const v = -Math.PI / 2 + Math.PI * (iv / segV);
        const cv = Math.cos(v), sv = Math.sin(v);
        const row: number[] = [];
        for (let iu = 0; iu <= segU; iu++) {
            const u = (iu / segU) * Math.PI * 2;
            const nx = cv * Math.cos(u), ny = cv * Math.sin(u), nz = sv;
            const lx = rx * nx, ly = ry * ny, lz = rz * nz;
            row.push(positions.length / 3);
            positions.push(
                origin[0] + lx * X[0] + ly * Y[0] + lz * Z[0],
                origin[1] + lx * X[1] + ly * Y[1] + lz * Z[1],
                origin[2] + lx * X[2] + ly * Y[2] + lz * Z[2]
            );
            const gn: Vec3 = normalizeVec3([nx / rx, ny / ry, nz / rz]) ?? [nx, ny, nz];
            normals.push(
                gn[0] * X[0] + gn[1] * Y[0] + gn[2] * Z[0],
                gn[0] * X[1] + gn[1] * Y[1] + gn[2] * Z[1],
                gn[0] * X[2] + gn[1] * Y[2] + gn[2] * Z[2]
            );
        }
        idx.push(row);
    }
    for (let iv = 0; iv < segV; iv++) {
        for (let iu = 0; iu < segU; iu++) {
            const a = idx[iv][iu], b = idx[iv][iu + 1], c = idx[iv + 1][iu + 1], d = idx[iv + 1][iu];
            if (iv !== 0) tris.push([a, b, c]);
            if (iv !== segV - 1) tris.push([a, c, d]);
        }
    }
    const out = compactMesh(positions, tris, normals);
    return orientMeshOutward(out);
}

/**
 * 将点绕给定原点与轴旋转指定角度（Rodrigues 旋转公式）。
 * @param p 待旋转的点
 * @param origin 旋转轴上的原点
 * @param axis 旋转轴方向（单位向量）
 * @param angle 旋转角（弧度）
 */
function rotateAroundAxis(p: Vec3, origin: Vec3, axis: Vec3, angle: number): Vec3 {
    const rel = vecSub(p, origin);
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
 * 构建 162 旋转体网格：将截面轮廓绕轴旋转 `fraction` 圈，闭合或非闭合截面均可处理。
 * @param profile 旋转截面的轮廓点列
 * @param axisOrigin 旋转轴上的原点
 * @param axisDir 旋转轴方向
 * @param fraction 旋转圈数占整圆的比例（0..1]
 * @param closedProfile 截面轮廓是否闭合
 * @param angularSegments 可选的圆周分段数
 */
export function buildRevolvedMesh(
    profile: Vec3[],
    axisOrigin: Vec3,
    axisDir: Vec3,
    fraction: number,
    closedProfile: boolean,
    angularSegments?: number
): TriangleMeshData | null {
    if (profile.length < 2) return null;
    let prof = profile.map(p => [p[0], p[1], p[2]] as Vec3);
    const closed = closedProfile || distance3(prof[0], prof[prof.length - 1]) <= 1e-9 * Math.max(1, Math.abs(prof[0][0]), Math.abs(prof[0][1]), Math.abs(prof[0][2]));
    if (closed && prof.length > 2 && distance3(prof[0], prof[prof.length - 1]) <= 1e-9 * Math.max(1, Math.abs(prof[0][0]), Math.abs(prof[0][1]), Math.abs(prof[0][2]))) {
        prof = prof.slice(0, -1);
    }
    const axis = normalizeVec3(axisDir);
    if (!axis) return null;
    const sweep = Math.PI * 2 * clamp(fraction, 0, 1);
    if (!(sweep > 1e-9)) return null;
    const steps = Math.round(clamp(angularSegments ?? Math.ceil(sweep / (Math.PI / 36)), 8, 256));
    const full = Math.abs(sweep - Math.PI * 2) <= 1e-9;
    const rings: Vec3[][] = [];
    for (let j = 0; j <= steps; j++) {
        const ang = sweep * (j / steps);
        rings.push(prof.map(p => rotateAroundAxis(p, axisOrigin, axis, ang)));
    }
    const positions: number[] = [];
    const tris: number[][] = [];
    const index: number[][] = rings.map(ring => ring.map(p => {
        const idx = positions.length / 3;
        positions.push(p[0], p[1], p[2]);
        return idx;
    }));
    const count = prof.length;
    const segments = closed ? count : count - 1;
    for (let j = 0; j < steps; j++) {
        for (let i = 0; i < segments; i++) {
            const i2 = (i + 1) % count;
            const a = index[j][i], b = index[j][i2], c = index[j + 1][i2], d = index[j + 1][i];
            tris.push([a, b, c]);
            tris.push([a, c, d]);
        }
    }
    if (!full) {
        // 部分旋转：在起/止角度补截面盖（闭合截面或轮廓+轴投影围成的平面多边形）
        let capPoly: Vec3[] = prof.map(p => [p[0], p[1], p[2]] as Vec3);
        if (!closed) {
            const proj = 
                /**
                 * 将点投影到旋转轴上，返回轴上的垂足点。
                 * @param p 待投影的点
                 */
                (p: Vec3): Vec3 => {
                const d = vecSub(p, axisOrigin);
                const t = vecDot(d, axis);
                return [axisOrigin[0] + t * axis[0], axisOrigin[1] + t * axis[1], axisOrigin[2] + t * axis[2]];
            };
            const p0 = prof[0], pn = prof[prof.length - 1];
            const q0 = proj(p0), qn = proj(pn);
            if (distance3(qn, pn) > 1e-9) capPoly.push(qn);
            if (distance3(q0, p0) > 1e-9 && distance3(q0, qn) > 1e-9) capPoly.push(q0);
        }
        if (capPoly.length >= 3) {
            const tri = triangulatePlanarPolygons(capPoly, []);
            if (tri) {
                for (const ang of [0, sweep]) {
                    const vmap: number[] = [];
                    for (const v of tri.vertices) {
                        const rv = rotateAroundAxis(v, axisOrigin, axis, ang);
                        vmap.push(positions.length / 3);
                        positions.push(rv[0], rv[1], rv[2]);
                    }
                    for (const t of tri.triangles) tris.push([vmap[t[0]], vmap[t[1]], vmap[t[2]]]);
                }
            }
        }
    }
    const out = compactMesh(positions, tris);
    return orientMeshOutward(out);
}

/**
 * 构建 164 线性拉伸体网格：将闭合截面沿方向拉伸 `length`。
 * @param profile 拉伸截面的三维轮廓点列
 * @param length 沿方向的拉伸长度
 * @param direction 拉伸方向向量
 */
export function buildExtrusionMesh(profile: Vec3[], length: number, direction: Vec3): TriangleMeshData | null {
    if (profile.length < 3 || !(length > 0)) return null;
    let prof = profile.map(p => [p[0], p[1], p[2]] as Vec3);
    const tol = 1e-9 * Math.max(1, Math.abs(prof[0][0]), Math.abs(prof[0][1]), Math.abs(prof[0][2]));
    if (prof.length > 3 && distance3(prof[0], prof[prof.length - 1]) <= tol) prof = prof.slice(0, -1);
    else if (distance3(prof[0], prof[prof.length - 1]) > tol) {
        // 开放轮廓：若缺口很小则闭合，否则仍按闭合多边形处理
        prof.push(prof[0]);
        prof = prof.slice(0, -1);
    }
    const dir = normalizeVec3(direction) ?? [0, 0, 1];
    const offset = vecScale(dir, length);
    const tri = triangulatePlanarPolygons(prof, []);
    if (!tri) return null;
    const positions: number[] = [];
    const tris: number[][] = [];
    const baseIdx: number[] = [];
    const topIdx: number[] = [];
    for (const p of prof) {
        let i = positions.length / 3;
        positions.push(p[0], p[1], p[2]);
        baseIdx.push(i);
        i = positions.length / 3;
        positions.push(p[0] + offset[0], p[1] + offset[1], p[2] + offset[2]);
        topIdx.push(i);
    }
    // 端盖（triangulatePlanarPolygons 的输出顶点可能做了共线简化/重排，使用简化后的环点）
    const capVerts = tri.vertices;
    const capMap = new Map<number, number>();
    // 直接用 capVerts 追加两组端盖顶点以保证与 cap 三角索引一致
    const capBase: number[] = [], capTop: number[] = [];
    for (const p of capVerts) {
        capBase.push(positions.length / 3);
        positions.push(p[0], p[1], p[2]);
        capTop.push(positions.length / 3);
        positions.push(p[0] + offset[0], p[1] + offset[1], p[2] + offset[2]);
    }
    for (const t of tri.triangles) {
        tris.push([capBase[t[0]], capBase[t[1]], capBase[t[2]]]);
        tris.push([capTop[t[0]], capTop[t[1]], capTop[t[2]]]);
    }
    // 侧面四边形
    const n = prof.length;
    for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        const a = baseIdx[i], b = baseIdx[j], c = topIdx[j], d = topIdx[i];
        tris.push([a, b, c]);
        tris.push([a, c, d]);
    }
    const out = compactMesh(positions, tris);
    return orientMeshOutward(out);
}

// ---------------------------------------------------------------------------
// BSP CSG（并/差/交）
// ---------------------------------------------------------------------------

interface CSGPlane { 
    /** 归一化后的平面法向。 */
    normal: Vec3; 
    /** 平面偏移常数，满足 `dot(normal, p) = w`。 */
    w: number; }
interface CSGPolygon { 
    /** 按当前绕序排列的多边形顶点。 */
    vertices: Vec3[]; 
    /** 多边形所在平面及其朝向。 */
    plane: CSGPlane; }

/**
 * 由三个点构造归一化 CSG 平面；三点共线或退化时返回 `null`。
 * @param a 定义平面的第一个点
 * @param b 定义平面的第二个点
 * @param c 定义平面的第三个点
 */
function planeFromPoints(a: Vec3, b: Vec3, c: Vec3): CSGPlane | null {
    const n = normalizeVec3(vecCross(vecSub(b, a), vecSub(c, a)));
    if (!n) return null;
    return { normal: n, w: vecDot(n, a) };
}

/**
 * 返回法向与偏移常数同时取反后的对偶平面。
 * @param p 待翻转的 CSG 平面
 */
function planeFlip(p: CSGPlane): CSGPlane {
    return { normal: [-p.normal[0], -p.normal[1], -p.normal[2]], w: -p.w };
}

const COPLANAR = 0, FRONT = 1, BACK = 2, SPANNING = 3;

/**
 * 按 CSG 分割平面将多边形分类到共面前/后、前、后或跨界集合，并为跨界多边形生成切割后的前后片。
 * @param plane 用于分割的 CSG 平面
 * @param poly 待分割的多边形
 * @param eps 到平面的距离容差
 * @param coplanarFront 接收与平面同向共面的多边形
 * @param coplanarBack 接收与平面反向共面的多边形
 * @param front 接收位于平面前侧的多边形
 * @param back 接收位于平面后侧的多边形
 */
function splitPolygon(plane: CSGPlane, poly: CSGPolygon, eps: number, coplanarFront: CSGPolygon[], coplanarBack: CSGPolygon[], front: CSGPolygon[], back: CSGPolygon[]): void {
    let polygonType = 0;
    const types: number[] = [];
    for (const v of poly.vertices) {
        const t = vecDot(plane.normal, v) - plane.w;
        const type = t < -eps ? BACK : (t > eps ? FRONT : COPLANAR);
        polygonType |= type;
        types.push(type);
    }
    switch (polygonType) {
        case COPLANAR:
            (vecDot(plane.normal, poly.plane.normal) > 0 ? coplanarFront : coplanarBack).push(poly);
            break;
        case FRONT:
            front.push(poly);
            break;
        case BACK:
            back.push(poly);
            break;
        default: {
            const f: Vec3[] = [], b: Vec3[] = [];
            const n = poly.vertices.length;
            for (let i = 0; i < n; i++) {
                const j = (i + 1) % n;
                const ti = types[i], tj = types[j];
                const vi = poly.vertices[i], vj = poly.vertices[j];
                if (ti !== BACK) f.push(vi);
                if (ti !== FRONT) b.push(ti !== BACK ? vi : vi);
                if ((ti | tj) === SPANNING) {
                    const t = (plane.w - vecDot(plane.normal, vi)) / vecDot(plane.normal, vecSub(vj, vi));
                    const v: Vec3 = [
                        vi[0] + (vj[0] - vi[0]) * t,
                        vi[1] + (vj[1] - vi[1]) * t,
                        vi[2] + (vj[2] - vi[2]) * t
                    ];
                    f.push(v);
                    b.push(v);
                }
            }
            if (f.length >= 3) front.push({ vertices: f, plane: poly.plane });
            if (b.length >= 3) back.push({ vertices: b, plane: poly.plane });
            break;
        }
    }
}

/**
 * 从至多 16 个候选面中选出分裂数最少且左右较均衡的 BSP 分割面（降低退化深度）。
 * @param polys 待选择分割面的 CSG 多边形集合
 * @param eps 到平面的距离容差
 */
function chooseSplitPlane(polys: CSGPolygon[], eps: number): CSGPlane {
    let pick = polys[Math.floor(polys.length / 2) % polys.length];
    if (polys.length <= 4) {
        return { normal: [pick.plane.normal[0], pick.plane.normal[1], pick.plane.normal[2]], w: pick.plane.w };
    }
    const stride = Math.max(1, Math.floor(polys.length / 16));
    let bestScore = Infinity;
    let best: CSGPolygon = pick;
    for (let i = 0; i < polys.length; i += stride) {
        const cand = polys[i];
        const plane = cand.plane;
        let front = 0, back = 0, spanning = 0;
        for (let j = 0; j < polys.length; j++) {
            const poly = polys[j];
            if (poly === cand) continue;
            let hasFront = false, hasBack = false;
            for (let k = 0; k < poly.vertices.length; k++) {
                const d = vecDot(plane.normal, poly.vertices[k]) - plane.w;
                if (d > eps) hasFront = true;
                else if (d < -eps) hasBack = true;
            }
            if (hasFront && hasBack) spanning++;
            else if (hasFront) front++;
            else if (hasBack) back++;
        }
        const score = spanning * 8 + Math.abs(front - back) * 0.5;
        if (score < bestScore) {
            bestScore = score;
            best = cand;
        }
    }
    return { normal: [best.plane.normal[0], best.plane.normal[1], best.plane.normal[2]], w: best.plane.w };
}

class CSGNode {
    /** 当前节点的分割平面；空节点可为 `null`。 */
    plane: CSGPlane | null = null;
    /** 位于分割平面前侧（法向同侧）的子节点。 */
    front: CSGNode | null = null;
    /** 位于分割平面后侧的子节点。 */
    back: CSGNode | null = null;
    /** 落入当前节点共面区域的多边形列表。 */
    polygons: CSGPolygon[] = [];
    /** 该树节点用于分类与共面判定的容差。 */
    readonly eps: number;

    /**
     * 创建 BSP 树节点；若提供初始多边形则立即构建该节点。
     * @param polygons 可选的初始多边形列表
     * @param eps 平面分类与共面判定容差
     */
    constructor(polygons?: CSGPolygon[], eps = 1e-6) {
        this.eps = eps;
        if (polygons && polygons.length > 0) this.build(polygons);
    }

    /** 反转 BSP 树中所有节点的平面、多边形顶点绕序及前后子树角色。 */
    invert(): void {
        const stack: CSGNode[] = [this];
        while (stack.length > 0) {
            const node = stack.pop()!;
            for (const p of node.polygons) { p.vertices.reverse(); p.plane = planeFlip(p.plane); }
            if (node.plane) node.plane = planeFlip(node.plane);
            const tmp = node.front;
            node.front = node.back;
            node.back = tmp;
            if (node.front) stack.push(node.front);
            if (node.back) stack.push(node.back);
        }
    }

    /**
     * 用当前 BSP 树裁剪一组多边形，返回位于树外部（前侧）的部分。
     * @param polygons 待裁剪的 CSG 多边形列表
     */
    clipPolygons(polygons: CSGPolygon[]): CSGPolygon[] {
        if (!this.plane) return polygons.slice();
        let front: CSGPolygon[] = [], back: CSGPolygon[] = [];
        for (const p of polygons) splitPolygon(this.plane, p, this.eps, front, back, front, back);
        if (this.front) front = this.front.clipPolygons(front);
        if (this.back) back = this.back.clipPolygons(back);
        else back = [];
        return front.concat(back);
    }

    /**
     * 用另一棵 BSP 树裁剪当前树中全部节点持有的多边形。
     * @param bsp 提供裁剪空间的 BSP 树
     */
    clipTo(bsp: CSGNode): void {
        const stack: CSGNode[] = [this];
        while (stack.length > 0) {
            const node = stack.pop()!;
            node.polygons = bsp.clipPolygons(node.polygons);
            if (node.front) stack.push(node.front);
            if (node.back) stack.push(node.back);
        }
    }

    /** 收集当前 BSP 树中全部节点持有的多边形。 */
    allPolygons(): CSGPolygon[] {
        const out: CSGPolygon[] = [];
        const stack: CSGNode[] = [this];
        while (stack.length > 0) {
            const node = stack.pop()!;
            for (let i = 0; i < node.polygons.length; i++) out.push(node.polygons[i]);
            if (node.front) stack.push(node.front);
            if (node.back) stack.push(node.back);
        }
        return out;
    }

    /**
     * 迭代式构建 BSP 树：选择分割平面、划分多边形、写入共面面并生成前后子树。
     * @param polygons 待分配到 BSP 树的多边形列表
     */
    build(polygons: CSGPolygon[]): void {
        // 迭代式构建，避免深递归栈溢出
        const work: { 
            /** 待处理的 BSP 节点。 */
            node: CSGNode; 
            /** 待分配到该节点的多边形列表。 */
            polys: CSGPolygon[]; 
            /** 当前节点的递归深度（用于防止病态输入过度细分）。 */
            depth: number }[] = [{ node: this, polys: polygons, depth: 0 }];
        while (work.length > 0) {
            const { node, polys, depth } = work.pop()!;
            if (polys.length === 0) continue;
            if (depth > 2048) {
                // 病态输入保护：直接保留多边形，避免无限细分
                for (let i = 0; i < polys.length; i++) node.polygons.push(polys[i]);
                continue;
            }
            if (!node.plane) {
                node.plane = chooseSplitPlane(polys, node.eps);
            }
            const front: CSGPolygon[] = [], back: CSGPolygon[] = [];
            for (const p of polys) splitPolygon(node.plane, p, node.eps, node.polygons, node.polygons, front, back);
            if (front.length > 0) {
                if (!node.front) node.front = new CSGNode();
                work.push({ node: node.front, polys: front, depth: depth + 1 });
            }
            if (back.length > 0) {
                if (!node.back) node.back = new CSGNode();
                work.push({ node: node.back, polys: back, depth: depth + 1 });
            }
        }
    }
}

/**
 * 将三角网格转换为 CSG 多边形列表，可选择叠加平移偏移。
 * @param mesh 输入三角网格
 * @param offset 可选的三维平移偏移
 */
function meshToPolygons(mesh: TriangleMeshData, offset?: Vec3): CSGPolygon[] {
    const polys: CSGPolygon[] = [];
    const p = mesh.positions;
    const ox = offset ? offset[0] : 0, oy = offset ? offset[1] : 0, oz = offset ? offset[2] : 0;
    const at = 
        /**
         * 读取指定顶点并应用偏移，返回三维坐标。
         * @param i 顶点下标
         */
        (i: number): Vec3 => [p[i * 3] + ox, p[i * 3 + 1] + oy, p[i * 3 + 2] + oz];
    for (const t of mesh.triangles) {
        const a = at(t[0]), b = at(t[1]), c = at(t[2]);
        const plane = planeFromPoints(a, b, c);
        if (!plane) continue;
        polys.push({ vertices: [a, b, c], plane });
    }
    return polys;
}

/**
 * 将 CSG 多边形扇形三角化并执行拓扑修复与 T 型接缝消除，输出三角网格。
 * @param polys 待合并的 CSG 多边形列表
 * @param eps CSG 平面的距离容差
 */
function polygonsToMesh(polys: CSGPolygon[], eps: number): TriangleMeshData {
    const positions: number[] = [];
    const tris: number[][] = [];
    for (const poly of polys) {
        if (poly.vertices.length < 3) continue;
        const base = positions.length / 3;
        for (const v of poly.vertices) positions.push(v[0], v[1], v[2]);
        for (let i = 1; i + 1 < poly.vertices.length; i++) {
            tris.push([base, base + i, base + i + 1]);
        }
    }
    const mesh = compactMesh(positions, tris);
    // 清理 BSP 分裂产生的零面积/重复/重合面并焊接顶点
    const repaired = repairTriangleMeshTopology(mesh, {
        weldTolerance: Math.max(1e-9, eps * 20),
        targetVolumeSign: 0,
        splitNonManifold: true
    });
    // 消除 BSP 多边形分裂造成的 T 型接缝：把落在三角形边上的其它顶点插入边并扇形重三角化
    const split = splitMeshTJunctions(repaired.mesh, Math.max(1e-9, eps * 20));
    if (split === repaired.mesh) return repaired.mesh;
    const cleaned = repairTriangleMeshTopology(split, {
        weldTolerance: Math.max(1e-9, eps * 20),
        targetVolumeSign: 0,
        splitNonManifold: true,
        removeDuplicates: true,
        removeDegenerate: true
    });
    return cleaned.mesh;
}

/**
 * 将落在三角形边内部的其它顶点插入该边，并扇形重三角化，以消除 CSG 输出中的 T 型接缝。
 * @param mesh 待消除 T 型接缝的三角网格
 * @param tol 顶点到边的距离容差
 */
function splitMeshTJunctions(mesh: TriangleMeshData, tol: number): TriangleMeshData {
    const positions = mesh.positions;
    const V = positions.length / 3;
    if (V > 12000) return mesh;
    const tol2 = tol * tol;
    let triangles = mesh.triangles;
    for (let pass = 0; pass < 2; pass++) {
        let changed = false;
        const out: number[][] = [];
        for (const tri of triangles) {
            const poly: number[] = [];
            for (let e = 0; e < 3; e++) {
                const ia = tri[e], ib = tri[(e + 1) % 3];
                const ax = positions[ia * 3], ay = positions[ia * 3 + 1], az = positions[ia * 3 + 2];
                const dx = positions[ib * 3] - ax, dy = positions[ib * 3 + 1] - ay, dz = positions[ib * 3 + 2] - az;
                const len2 = dx * dx + dy * dy + dz * dz;
                const mids: { 
                    /** 落在边上的顶点参数位置（0..1）。 */
                    t: number; 
                    /** 落在边上的顶点下标。 */
                    i: number }[] = [];
                if (len2 > 1e-24) {
                    for (let vi = 0; vi < V; vi++) {
                        if (vi === ia || vi === ib) continue;
                        const px = positions[vi * 3] - ax, py = positions[vi * 3 + 1] - ay, pz = positions[vi * 3 + 2] - az;
                        const tt = (px * dx + py * dy + pz * dz) / len2;
                        if (tt <= 1e-9 || tt >= 1 - 1e-9) continue;
                        const qx = px - tt * dx, qy = py - tt * dy, qz = pz - tt * dz;
                        if (qx * qx + qy * qy + qz * qz <= tol2) mids.push({ t: tt, i: vi });
                    }
                }
                poly.push(ia);
                if (mids.length > 0) {
                    changed = true;
                    mids.sort((a, b) => a.t - b.t);
                    for (const m of mids) poly.push(m.i);
                }
            }
            if (poly.length === 3) out.push([poly[0], poly[1], poly[2]]);
            else {
                for (let k = 1; k + 1 < poly.length; k++) out.push([poly[0], poly[k], poly[k + 1]]);
            }
        }
        triangles = out;
        if (!changed) break;
    }
    if (triangles === mesh.triangles) return mesh;
    return { positions, triangles };
}

/**
 * 取两个网格坐标绝对值最大值（至少为 1）作为 CSG 容差尺度。
 * @param a 参与布尔运算的第一个网格
 * @param b 参与布尔运算的第二个网格
 */
function csgMeshScale(a: TriangleMeshData, b: TriangleMeshData): number {
    let maxAbs = 1;
    for (const arr of [a.positions, b.positions]) {
        for (const v of arr) if (Number.isFinite(v) && Math.abs(v) > maxAbs) maxAbs = Math.abs(v);
    }
    return maxAbs;
}

/**
 * 对两个闭合三角网格执行 BSP CSG 并集，返回朝外定向的网格。
 * @param a 第一个闭合网格
 * @param b 第二个闭合网格
 */
export function csgUnion(a: TriangleMeshData, b: TriangleMeshData): TriangleMeshData {
    const eps = csgMeshScale(a, b) * 1e-6;
    const A = new CSGNode(meshToPolygons(a), eps);
    const B = new CSGNode(meshToPolygons(b), eps);
    A.clipTo(B);
    B.clipTo(A);
    B.invert(); B.clipTo(A); B.invert();
    A.build(B.allPolygons());
    return orientMeshOutward(polygonsToMesh(A.allPolygons(), eps));
}

/**
 * 对两个闭合三角网格执行 BSP CSG 差集（`a - b`）。
 * @param a 被减的闭合网格
 * @param b 减去的闭合网格
 */
export function csgSubtract(a: TriangleMeshData, b: TriangleMeshData): TriangleMeshData {
    const eps = csgMeshScale(a, b) * 1e-6;
    const A = new CSGNode(meshToPolygons(a), eps);
    const B = new CSGNode(meshToPolygons(b), eps);
    A.invert();
    A.clipTo(B);
    B.clipTo(A);
    B.invert(); B.clipTo(A); B.invert();
    A.build(B.allPolygons());
    A.invert();
    return orientMeshOutward(polygonsToMesh(A.allPolygons(), eps));
}

/**
 * 对两个闭合三角网格执行 BSP CSG 交集，返回朝外定向的网格。
 * @param a 第一个闭合网格
 * @param b 第二个闭合网格
 */
export function csgIntersect(a: TriangleMeshData, b: TriangleMeshData): TriangleMeshData {
    const eps = csgMeshScale(a, b) * 1e-6;
    const A = new CSGNode(meshToPolygons(a), eps);
    const B = new CSGNode(meshToPolygons(b), eps);
    A.invert();
    B.clipTo(A);
    B.invert();
    A.clipTo(B);
    B.clipTo(A);
    A.build(B.allPolygons());
    A.invert();
    return orientMeshOutward(polygonsToMesh(A.allPolygons(), eps));
}

/**
 * 将若干网格变换到同一空间后合并（用于 184 实体装配等）。
 * @param meshes 待合并的三角网格列表
 */
export function mergeTriangleMeshes(meshes: TriangleMeshData[]): TriangleMeshData {
    const positions: number[] = [];
    const tris: number[][] = [];
    for (const m of meshes) {
        const base = positions.length / 3;
        for (const v of m.positions) positions.push(v);
        for (const t of m.triangles) tris.push([base + t[0], base + t[1], base + t[2]]);
    }
    return compactMesh(positions, tris);
}

// ---------------------------------------------------------------------------
// B-Rep 三角网格拓扑修复（焊接/去重/去退化/朝向一致/非流形拆分）
// ---------------------------------------------------------------------------

export interface MeshRepairOptions {
    /** 顶点焊接容差（绝对单位）；省略时按包围盒对角线 × 1e-7 自动选取。 */
    weldTolerance?: number;
    /** 是否统一三角形绕序（默认 true）。 */
    orient?: boolean;
    /** 期望闭合分量的有向体积符号：+1 外法向朝外，-1 内腔（孔洞壳），0/undefined 按原始多数朝向。 */
    targetVolumeSign?: number;
    /** 是否按流形连通分量拆分非流形共享顶点（默认 true）。 */
    splitNonManifold?: boolean;
    /** 是否移除重复面（含反向重复，默认 true）。 */
    removeDuplicates?: boolean;
    /** 是否移除零面积/重复顶点三角形（默认 true）。 */
    removeDegenerate?: boolean;
}

export interface MeshRepairStats {
    /** 输入网格顶点数。 */
    inputVertices: number;
    /** 修复后网格顶点数。 */
    outputVertices: number;
    /** 焊接时合并掉的顶点数。 */
    mergedVertices: number;
    /** 输入三角形数。 */
    inputTriangles: number;
    /** 输出三角形数。 */
    outputTriangles: number;
    /** 移除的零面积或重复顶点三角形数。 */
    removedDegenerateTriangles: number;
    /** 移除的重复或反向重复面数。 */
    removedDuplicateTriangles: number;
    /** 为统一朝向而翻转的三角形数。 */
    orientationFlips: number;
    /** 仅被一个三角形使用的边界边数。 */
    boundaryEdges: number;
    /** 恰好被两个三角形共享的流形边数。 */
    manifoldEdges: number;
    /** 非流形拆分前被超过两个三角形共享的边数。 */
    nonManifoldEdgesBeforeSplit: number;
    /** 修复结束时仍为非流形的边数。 */
    nonManifoldEdges: number;
    /** 按流形边连接的最终连通分量数。 */
    components: number;
    /** 因拆分非流形共享顶点而涉及的原流形分量数（0 表示未拆分）。 */
    splitComponents: number;
}

export interface MeshRepairResult {
    /** 拓扑修复后的三角网格。 */
    mesh: TriangleMeshData;
    /** 本次拓扑修复的统计信息。 */
    stats: MeshRepairStats;
    /** 输出三角形对应的输入三角形下标（用于保留面材质/分组）。 */
    sources: number[];
}

/**
 * 对一个 B-Rep 壳体的三角形集合执行全局拓扑修复：空间哈希焊接顶点、去退化与去重、按共享边统一绕序、按流形边连通分量拆分非流形共享顶点，并输出紧凑顶点与来源下标。
 * @param input 原始三角网格数据
 * @param options 可选的焊接容差与修复开关
 */
export function repairTriangleMeshTopology(input: TriangleMeshData, options: MeshRepairOptions = {}): MeshRepairResult {
    const orient = options.orient !== false;
    const splitNonManifold = options.splitNonManifold !== false;
    const removeDuplicates = options.removeDuplicates !== false;
    const removeDegenerate = options.removeDegenerate !== false;
    const inPos = input.positions;
    const inputVertices = Math.floor(inPos.length / 3);
    const inputTriangles = input.triangles.length;
    let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < inputVertices; i++) {
        const x = inPos[i * 3], y = inPos[i * 3 + 1], z = inPos[i * 3 + 2];
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
        if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
    }
    const diagonal = inputVertices > 0 ? Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) : 1;
    const tol = Math.max(0, options.weldTolerance !== undefined ? options.weldTolerance : Math.max(1e-12, diagonal * 1e-7));
    // 1) 焊接
    const welded: Vec3[] = [];
    const remap = new Int32Array(inputVertices).fill(-1);
    if (tol === 0) {
        const exact = new Map<string, number>();
        for (let i = 0; i < inputVertices; i++) {
            const x = inPos[i * 3], y = inPos[i * 3 + 1], z = inPos[i * 3 + 2];
            const key = `${x},${y},${z}`;
            const hit = exact.get(key);
            if (hit !== undefined) remap[i] = hit;
            else { remap[i] = welded.length; exact.set(key, remap[i]); welded.push([x, y, z]); }
        }
    } else {
        const cell = tol;
        const grid = new Map<string, number[]>();
        const cellKey = 
            /**
             * 生成空间哈希网格单元键。
             * @param ix 单元 X 方向整数坐标
             * @param iy 单元 Y 方向整数坐标
             * @param iz 单元 Z 方向整数坐标
             */
            (ix: number, iy: number, iz: number): string => `${ix},${iy},${iz}`;
        for (let i = 0; i < inputVertices; i++) {
            const x = inPos[i * 3], y = inPos[i * 3 + 1], z = inPos[i * 3 + 2];
            const ix = Math.floor(x / cell), iy = Math.floor(y / cell), iz = Math.floor(z / cell);
            let found = -1;
            for (let dx = -1; dx <= 1 && found < 0; dx++) {
                for (let dy = -1; dy <= 1 && found < 0; dy++) {
                    for (let dz = -1; dz <= 1; dz++) {
                        const bucket = grid.get(cellKey(ix + dx, iy + dy, iz + dz));
                        if (!bucket) continue;
                        for (const cand of bucket) {
                            const p = welded[cand];
                            const ddx = p[0] - x, ddy = p[1] - y, ddz = p[2] - z;
                            if (ddx * ddx + ddy * ddy + ddz * ddz <= tol * tol) { found = cand; break; }
                        }
                        if (found >= 0) break;
                    }
                }
            }
            if (found >= 0) remap[i] = found;
            else {
                const idx = welded.length;
                welded.push([x, y, z]);
                remap[i] = idx;
                const key = cellKey(ix, iy, iz);
                const bucket = grid.get(key);
                if (bucket) bucket.push(idx); else grid.set(key, [idx]);
            }
        }
    }
    const mergedVertices = Math.max(0, inputVertices - welded.length);
    // 2) 重映射 + 去退化 + 去重
    interface Tri { 
        /** 三角形第一个顶点的焊接后下标。 */
        a: number; 
        /** 三角形第二个顶点的焊接后下标。 */
        b: number; 
        /** 三角形第三个顶点的焊接后下标。 */
        c: number; 
        /** 该三角形对应输入网格中的原始下标。 */
        source: number; }
    let tris: Tri[] = [];
    let removedDegenerateTriangles = 0;
    const dedupe = new Set<string>();
    let removedDuplicateTriangles = 0;
    const areaEps = Math.max(1e-24, tol * tol * 1e-4);
    for (let ti = 0; ti < inputTriangles; ti++) {
        const t = input.triangles[ti];
        const a = remap[t[0]], b = remap[t[1]], c = remap[t[2]];
        if (a === undefined || b === undefined || c === undefined || a < 0 || b < 0 || c < 0 || a === b || b === c || a === c) {
            removedDegenerateTriangles++;
            continue;
        }
        const pa = welded[a], pb = welded[b], pc = welded[c];
        const ux = pb[0] - pa[0], uy = pb[1] - pa[1], uz = pb[2] - pa[2];
        const vx = pc[0] - pa[0], vy = pc[1] - pa[1], vz = pc[2] - pa[2];
        const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
        if (removeDegenerate && cx * cx + cy * cy + cz * cz <= areaEps) {
            removedDegenerateTriangles++;
            continue;
        }
        if (removeDuplicates) {
            const sorted = [a, b, c].sort((x, y) => x - y);
            const key = `${sorted[0]}:${sorted[1]}:${sorted[2]}`;
            if (dedupe.has(key)) { removedDuplicateTriangles++; continue; }
            dedupe.add(key);
        }
        tris.push({ a, b, c, source: ti });
    }
    interface EdgeTable {
        /** 每条无向边较小的顶点下标。 */
        a: number[];
        /** 每条无向边较大的顶点下标。 */
        b: number[];
        /** 边 incidence 的前缀偏移（长度 E+1，总数为 3*T）。 */
        offsets: Int32Array;
        /** CSR incidence 中的三角形下标。 */
        triangle: Int32Array;
        /** 每条 incidence 相对规范边方向的有向符号（+1 或 -1）。 */
        direction: Int8Array;
    }
    const MAX_NUMERIC_EDGE_BASE = 67_108_864;
    const edgeKeyOf =
        /**
         * 生成无向边的无碰撞键；顶点数超过安全范围时回退字符串键。
         * @param x 边的一个顶点下标
         * @param y 边的另一个顶点下标
         * @param base 顶点数量上限
         */
        (x: number, y: number, base: number): number | string => {
        const lo = x < y ? x : y;
        const hi = x < y ? y : x;
        return base <= MAX_NUMERIC_EDGE_BASE ? lo * base + hi : `${lo}:${hi}`;
    };
    const buildEdgeTable =
        /**
         * 按原三角形/角扫描顺序建立稠密边表与 incidence CSR。
         * @param list 待建立边索引的三角形集合
         * @param vertexCount 当前顶点下标上限
         */
        (list: Tri[], vertexCount: number): EdgeTable => {
        const cornerCount = list.length * 3;
        const keyToId = new Map<number | string, number>();
        const cornerEdge = new Int32Array(cornerCount);
        const aList: number[] = [];
        const bList: number[] = [];
        const edgeU = [0, 0, 0];
        const edgeV = [0, 0, 0];
        for (let ti = 0; ti < list.length; ti++) {
            const tri = list[ti];
            const edgeBase = ti * 3;
            edgeU[0] = tri.a; edgeV[0] = tri.b;
            edgeU[1] = tri.b; edgeV[1] = tri.c;
            edgeU[2] = tri.c; edgeV[2] = tri.a;
            for (let e = 0; e < 3; e++) {
                const u = edgeU[e], v = edgeV[e];
                const key = edgeKeyOf(u, v, vertexCount);
                let id = keyToId.get(key);
                if (id === undefined) {
                    id = aList.length;
                    keyToId.set(key, id);
                    aList.push(u < v ? u : v);
                    bList.push(u < v ? v : u);
                }
                cornerEdge[edgeBase + e] = id;
            }
        }
        const edgeCount = aList.length;
        const offsets = new Int32Array(edgeCount + 1);
        for (let i = 0; i < cornerCount; i++) offsets[cornerEdge[i] + 1]++;
        for (let e = 0; e < edgeCount; e++) offsets[e + 1] += offsets[e];
        const cursor = offsets.slice(0, edgeCount);
        const triangle = new Int32Array(cornerCount);
        const direction = new Int8Array(cornerCount);
        for (let ti = 0; ti < list.length; ti++) {
            const tri = list[ti];
            const edgeBase = ti * 3;
            edgeU[0] = tri.a; edgeV[0] = tri.b;
            edgeU[1] = tri.b; edgeV[1] = tri.c;
            edgeU[2] = tri.c; edgeV[2] = tri.a;
            for (let e = 0; e < 3; e++) {
                const u = edgeU[e], v = edgeV[e];
                const id = cornerEdge[edgeBase + e];
                const pos = cursor[id]++;
                triangle[pos] = ti;
                direction[pos] = u < v ? 1 : -1;
            }
        }
        return { a: aList, b: bList, offsets, triangle, direction };
    };
    const buildManifoldAdjacency =
        /**
         * 按旧边表的首次出现顺序，为两面流形边生成三角形邻居 CSR。
         * @param table 当前顶点编号下的边表
         */
        (table: EdgeTable): {
            /** 每个三角形的邻接区间偏移（长度 T+1）。 */
            offsets: Int32Array;
            /** 邻接三角形下标。 */
            other: Int32Array;
            /** 邻接奇偶约束（与原 `{other, parity}` 顺序一致）。 */
            parity: Uint8Array } => {
        const triCount = table.triangle.length / 3;
        const offsets = new Int32Array(triCount + 1);
        const edgeCount = table.a.length;
        for (let e = 0; e < edgeCount; e++) {
            const start = table.offsets[e], end = table.offsets[e + 1];
            if (end - start !== 2) continue;
            offsets[table.triangle[start] + 1]++;
            offsets[table.triangle[start + 1] + 1]++;
        }
        for (let i = 0; i < triCount; i++) offsets[i + 1] += offsets[i];
        const cursor = offsets.slice(0, triCount);
        const other = new Int32Array(offsets[triCount]);
        const parity = new Uint8Array(offsets[triCount]);
        for (let e = 0; e < edgeCount; e++) {
            const start = table.offsets[e], end = table.offsets[e + 1];
            if (end - start !== 2) continue;
            const t0 = table.triangle[start], t1 = table.triangle[start + 1];
            const p = table.direction[start] === table.direction[start + 1] ? 1 : 0;
            let pos = cursor[t0]++;
            other[pos] = t1;
            parity[pos] = p;
            pos = cursor[t1]++;
            other[pos] = t0;
            parity[pos] = p;
        }
        return { offsets, other, parity };
    };
    let edges = buildEdgeTable(tris, welded.length);
    let nonManifoldEdgesBeforeSplit = 0;
    for (let e = 0; e < edges.a.length; e++) {
        if (edges.offsets[e + 1] - edges.offsets[e] > 2) nonManifoldEdgesBeforeSplit++;
    }
    let orientationFlips = 0;
    if (orient && tris.length > 0) {
        // 3) 朝向约束：仅使用两面流形边
        const adj = buildManifoldAdjacency(edges);
        const flip = new Int8Array(tris.length).fill(-1);
        const comp = new Int32Array(tris.length).fill(-1);
        const components: number[][] = [];
        for (let s = 0; s < tris.length; s++) {
            if (flip[s] !== -1) continue;
            const members: number[] = [];
            const cid = components.length;
            flip[s] = 0; comp[s] = cid;
            const queue = [s];
            for (let qi = 0; qi < queue.length; qi++) {
                const cur = queue[qi];
                members.push(cur);
                for (let ai = adj.offsets[cur]; ai < adj.offsets[cur + 1]; ai++) {
                    const other = adj.other[ai];
                    const want = flip[cur] ^ adj.parity[ai];
                    if (flip[other] === -1) {
                        flip[other] = want as 0 | 1;
                        comp[other] = cid;
                        queue.push(other);
                    }
                }
            }
            components.push(members);
        }
        // 全局翻转：闭合分量按目标体积符号；开放分量保持多数原始朝向
        for (const members of components) {
            let vol = 0;
            let claimed = 0, i = 0;
            for (const ti of members) {
                const t = tris[ti];
                const pa = welded[t.a], pb = welded[t.b], pc = welded[t.c];
                const v = (pa[0] * (pb[1] * pc[2] - pb[2] * pc[1]) +
                    pa[1] * (pb[2] * pc[0] - pb[0] * pc[2]) +
                    pa[2] * (pb[0] * pc[1] - pb[1] * pc[0])) / 6;
                if (flip[ti] === 1) vol -= v; else vol += v;
                claimed++;
            }
            let invert = 0;
            const targetSign = options.targetVolumeSign ?? 0;
            if (targetSign !== 0 && Math.abs(vol) > diagonal * diagonal * diagonal * 1e-12) {
                invert = (vol > 0 ? 1 : -1) === targetSign ? 0 : 1;
            } else {
                let ones = 0;
                for (const ti of members) ones += flip[ti] === 1 ? 1 : 0;
                invert = ones > members.length - ones ? 1 : 0;
            }
            for (const ti of members) {
                const finalFlip = (flip[ti] ^ invert) & 1;
                flip[ti] = finalFlip;
                if (finalFlip === 1) {
                    const t = tris[ti];
                    const tmp = t.b; t.b = t.c; t.c = tmp;
                    orientationFlips++;
                }
            }
        }
    }
    // 4) 非流形共享顶点拆分：按流形边连通分量
    let splitComponents = 0;
    let verticesChanged = false;
    {
        const adj = buildManifoldAdjacency(edges);
        const comp = new Int32Array(tris.length).fill(-1);
        let componentCount = 0;
        for (let s = 0; s < tris.length; s++) {
            if (comp[s] !== -1) continue;
            const cid = componentCount++;
            comp[s] = cid;
            const queue = [s];
            for (let qi = 0; qi < queue.length; qi++) {
                const cur = queue[qi];
                for (let ai = adj.offsets[cur]; ai < adj.offsets[cur + 1]; ai++) {
                    const n = adj.other[ai];
                    if (comp[n] === -1) { comp[n] = cid; queue.push(n); }
                }
            }
        }
        if (splitNonManifold && componentCount > 1) {
            const usage = new Map<string, number>();
            for (let ti = 0; ti < tris.length; ti++) {
                const cid = comp[ti];
                const t = tris[ti];
                for (const v of [t.a, t.b, t.c]) {
                    const key = `${cid}:${v}`;
                    if (!usage.has(key)) usage.set(key, usage.size);
                }
            }
            const newIndex = [...usage.values()];
            const nextVertices = newIndex.length;
            // 只需要被多个分量共享的顶点才复制；其余沿用 welded 下标
            const compsPerVertex = new Map<number, Set<number>>();
            for (let ti = 0; ti < tris.length; ti++) {
                for (const v of [tris[ti].a, tris[ti].b, tris[ti].c]) {
                    let set = compsPerVertex.get(v);
                    if (!set) { set = new Set(); compsPerVertex.set(v, set); }
                    set.add(comp[ti]);
                }
            }
            const remapKey = new Map<string, number>();
            for (let ti = 0; ti < tris.length; ti++) {
                const cid = comp[ti];
                for (const v of [tris[ti].a, tris[ti].b, tris[ti].c]) {
                    if ((compsPerVertex.get(v)?.size ?? 0) > 1) {
                        const key = `${cid}:${v}`;
                        let ni = remapKey.get(key);
                        if (ni === undefined) { ni = welded.length; welded.push(welded[v]); remapKey.set(key, ni); }
                        if (v === tris[ti].a) tris[ti].a = ni; else if (v === tris[ti].b) tris[ti].b = ni; else tris[ti].c = ni;
                        verticesChanged = true;
                    }
                }
            }
            void nextVertices; void newIndex;
            splitComponents = componentCount;
        }
        if (verticesChanged) edges = buildEdgeTable(tris, welded.length);
    }
    let manifoldEdges = 0, boundaryEdges = 0, nonManifoldEdges = 0;
    for (let e = 0; e < edges.a.length; e++) {
        const degree = edges.offsets[e + 1] - edges.offsets[e];
        if (degree === 2) manifoldEdges++;
        else if (degree === 1) boundaryEdges++;
        else nonManifoldEdges++;
    }
    // 5) 紧凑输出
    const used = new Int32Array(welded.length).fill(-1);
    const positions: number[] = [];
    for (const t of tris) {
        for (const v of [t.a, t.b, t.c]) {
            if (used[v] === -1) {
                used[v] = positions.length / 3;
                const p = welded[v];
                positions.push(p[0], p[1], p[2]);
            }
        }
    }
    const outTris: number[][] = [];
    const sources: number[] = [];
    for (const t of tris) {
        outTris.push([used[t.a], used[t.b], used[t.c]]);
        sources.push(t.source);
    }
    // 连通分量数（最终）
    const finalAdj = buildManifoldAdjacency(edges);
    const seen = new Uint8Array(outTris.length);
    let components = 0;
    for (let s = 0; s < outTris.length; s++) {
        if (seen[s]) continue;
        components++;
        seen[s] = 1;
        const queue = [s];
        for (let qi = 0; qi < queue.length; qi++) {
            const cur = queue[qi];
            for (let ai = finalAdj.offsets[cur]; ai < finalAdj.offsets[cur + 1]; ai++) {
                const n = finalAdj.other[ai];
                if (!seen[n]) { seen[n] = 1; queue.push(n); }
            }
        }
    }
    const stats: MeshRepairStats = {
        inputVertices,
        outputVertices: positions.length / 3,
        mergedVertices,
        inputTriangles,
        outputTriangles: outTris.length,
        removedDegenerateTriangles,
        removedDuplicateTriangles,
        orientationFlips,
        boundaryEdges,
        manifoldEdges,
        nonManifoldEdgesBeforeSplit,
        nonManifoldEdges,
        components,
        splitComponents
    };
    return { mesh: { positions, triangles: outTris }, stats, sources };
}
