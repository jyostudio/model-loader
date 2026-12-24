/**
 * IGES 几何数学工具：NURBS（de Boor / 基函数）求值与采样、圆弧离散、
 * 行向量仿射矩阵辅助、平面多边形（含孔洞）三角化。
 *
 * 约定：
 * - 项目矩阵为行向量 4×4（p' = p * M，平移在 12..14）；
 * - NURBS 结点向量使用 IGES 的完整存储形式 T(-M)..T(K+1)，长度 K+M+2，
 *   控制点数量 = K+1，次数 = M，有效定义域 [T(0), T(K+1)] = [knots[M], knots[K+1]]；
 * - 128 曲面控制点/权重按“第一下标（u 方向）变化最快”存储（IGES 5.3 §4.24）。
 */
import { IDENTITY_MAT4, multiplyMat4 } from "../../utils/transform.js";
// 复用仓库内附带的 Mapbox earcut 3.0.2（ISC 许可，见 src/utils/earcut.js 头部许可与 src/formats/step/THIRD_PARTY_NOTICES.md）。
// 该实现同时支撑 STEP/COLLADA 平面带孔多边形三角化，避免在本格式内重复拷贝。
import earcut from "../step/earcut.js";

export type Vec2 = [number, number];
export type Vec3 = [number, number, number];

/**
 * 将数值限制在闭区间 `[min, max]` 内。
 * @param value 待限制的数值
 * @param min 区间下界
 * @param max 区间上界
 */
export function clamp(value: number, min: number, max: number): number {
    return value < min ? min : value > max ? max : value;
}

// ---------------------------------------------------------------------------
// 向量与矩阵（行向量）
// ---------------------------------------------------------------------------

/** 创建长度为 16 的 `Float32Array` 行向量单位矩阵。 */
export function identityMat(): Float32Array {
    return Float32Array.from(IDENTITY_MAT4);
}

/**
 * 在给定容差内判断 4×4 矩阵是否为单位矩阵。
 * @param m 待检查的 4×4 矩阵
 * @param eps 逐元素允许的最大绝对误差
 */
export function isIdentityMat(m: ArrayLike<number>, eps = 1e-12): boolean {
    for (let i = 0; i < 16; i++) {
        if (Math.abs(m[i] - IDENTITY_MAT4[i]) > eps) return false;
    }
    return true;
}

/**
 * 按项目行向量约定相乘两个 4×4 矩阵（`a·b`）。
 * @param a 左乘矩阵（行向量约定）
 * @param b 右乘矩阵（行向量约定）
 */
export function multiplyRowMat4(a: ArrayLike<number>, b: ArrayLike<number>): Float32Array {
    return multiplyMat4(a, b);
}

/**
 * 用行向量 4×4 矩阵变换三维点，并计入第 12..14 个元素中的平移量。
 * @param m 行向量 4×4 变换矩阵
 * @param p 待变换的三维点
 */
export function applyMat4Point(m: ArrayLike<number>, p: Vec3): Vec3 {
    const x = p[0], y = p[1], z = p[2];
    return [
        x * m[0] + y * m[4] + z * m[8] + m[12],
        x * m[1] + y * m[5] + z * m[9] + m[13],
        x * m[2] + y * m[6] + z * m[10] + m[14]
    ];
}

/**
 * 批量用 4×4 矩阵变换点列；矩阵为单位矩阵时返回点坐标的副本。
 * @param points 待变换的三维点列表
 * @param m 行向量 4×4 变换矩阵
 */
export function transformPoints(points: Vec3[], m: ArrayLike<number>): Vec3[] {
    if (isIdentityMat(m)) return points.map(p => [p[0], p[1], p[2]]);
    return points.map(p => applyMat4Point(m, p));
}

/**
 * 返回两个三维向量的差 `a - b`。
 * @param a 被减向量
 * @param b 减去的向量
 */
export function vecSub(a: Vec3, b: Vec3): Vec3 {
    return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

/**
 * 返回两个三维向量的和 `a + b`。
 * @param a 第一个三维向量
 * @param b 第二个三维向量
 */
export function vecAdd(a: Vec3, b: Vec3): Vec3 {
    return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

/**
 * 将三维向量按标量缩放。
 * @param a 待缩放的三维向量
 * @param s 标量缩放因子
 */
export function vecScale(a: Vec3, s: number): Vec3 {
    return [a[0] * s, a[1] * s, a[2] * s];
}

/**
 * 计算两个三维向量的点积。
 * @param a 第一个三维向量
 * @param b 第二个三维向量
 */
export function vecDot(a: Vec3, b: Vec3): number {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

/**
 * 计算两个三维向量的叉积。
 * @param a 第一个三维向量
 * @param b 第二个三维向量
 */
export function vecCross(a: Vec3, b: Vec3): Vec3 {
    return [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0]
    ];
}

/**
 * 计算三维向量的欧氏长度。
 * @param a 待求长度的三维向量
 */
export function vecLength(a: Vec3): number {
    return Math.hypot(a[0], a[1], a[2]);
}

/**
 * 将三维向量归一化为单位向量；长度为零或非有限值时返回 `null`。
 * @param a 待归一化的三维向量
 */
export function normalizeVec3(a: Vec3): Vec3 | null {
    const len = vecLength(a);
    if (!(len > 1e-30) || !Number.isFinite(len)) return null;
    return [a[0] / len, a[1] / len, a[2] / len];
}

/**
 * 计算两点之间的三维欧氏距离。
 * @param a 第一个三维点
 * @param b 第二个三维点
 */
export function distance3(a: Vec3, b: Vec3): number {
    return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

/**
 * 由单位法向构造右手平面基 `(X, Y)`，满足 `X × Y = N`。
 * @param normal 平面的法向向量（无需预先归一化）
 */
export function planeBasisFromNormal(normal: Vec3): { 
    /** 右手平面基的 X 轴单位向量。 */
    x: Vec3; 
    /** 右手平面基的 Y 轴单位向量。 */
    y: Vec3 } {
    const n = normalizeVec3(normal) ?? [0, 0, 1];
    const helper: Vec3 = Math.abs(n[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
    const x = normalizeVec3(vecCross(helper, n)) ?? [1, 0, 0];
    const y = normalizeVec3(vecCross(n, x)) ?? [0, 1, 0];
    return { x, y };
}

/**
 * 由法向和可选参考方向构造正交平面基：X 沿参考方向在平面内的投影，Y = N × X；参考方向退化时回退到仅由法向构造。
 * @param normal 平面的法向向量
 * @param refDir 可选的参考方向，用于确定 X 轴朝向
 */
export function planeBasisFromNormalAndRef(normal: Vec3, refDir: Vec3 | null | undefined): { 
    /** 右手平面基的 X 轴单位向量（优先沿参考方向投影）。 */
    x: Vec3; 
    /** 右手平面基的 Y 轴单位向量（由 `N × X` 得到）。 */
    y: Vec3 } {
    const n = normalizeVec3(normal) ?? [0, 0, 1];
    if (refDir) {
        const proj = vecSub(refDir, vecScale(n, vecDot(refDir, n)));
        const x = normalizeVec3(proj);
        if (x) {
            const y = normalizeVec3(vecCross(n, x));
            if (y) return { x, y };
        }
    }
    return planeBasisFromNormal(n);
}

/**
 * 稳定垂直向量：构造与给定单位向量正交的任意单位向量。
 * @param v 参考单位向量
 */
export function perpendicularUnit(v: Vec3): Vec3 {
    const n = normalizeVec3(v) ?? [0, 0, 1];
    const helper: Vec3 = Math.abs(n[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
    const a = normalizeVec3(vecSub(helper, vecScale(n, vecDot(helper, n))));
    if (a) return a;
    return normalizeVec3(vecCross(n, [0, 0, 1])) ?? [1, 0, 0];
}

// ---------------------------------------------------------------------------
// NURBS 算法
// ---------------------------------------------------------------------------

export interface IgesNurbsCurveData {
    /** 样条曲线次数（多项式阶数减一）。 */
    degree: number;
    /** 控制点数量 = K + 1。 */
    count: number;
    /** 结点向量，长度 = count + degree + 1（对应 T(-M)..T(K+1)）。 */
    knots: number[];
    /** 控制点对应的有理权重列表。 */
    weights: number[];
    /** 控制点 xyz 交错（3 * count）。 */
    controlPoints: number[];
    /** 有效参数定义域 `[起始值, 结束值]`。 */
    domain: [number, number];
}

export interface IgesNurbsSurfaceData {
    /** u 方向样条次数。 */
    degreeU: number;
    /** v 方向样条次数。 */
    degreeV: number;
    /** u 方向控制点数量 = K1 + 1。 */
    countU: number;
    /** v 方向控制点数量 = K2 + 1。 */
    countV: number;
    /** u 方向 NURBS 结点向量。 */
    knotsU: number[];
    /** v 方向 NURBS 结点向量。 */
    knotsV: number[];
    /** 权重，u 下标变化最快：index = j * countU + i。 */
    weights: number[];
    /** 控制点 xyz，u 下标变化最快。 */
    controlPoints: number[];
    /** u 方向有效参数定义域。 */
    domainU: [number, number];
    /** v 方向有效参数定义域。 */
    domainV: [number, number];
}

/**
 * 在结点向量中查找包含参数 `u` 的节点区间（NURBS Book A2.1）。
 * @param n 控制点数量减一（最高控制点下标）
 * @param p 样条次数
 * @param u 待定位的参数值
 * @param U NURBS 结点向量
 */
export function findKnotSpan(n: number, p: number, u: number, U: number[]): number {
    if (u >= U[n + 1]) return n;
    if (u <= U[p]) return p;
    let low = p;
    let high = n + 1;
    let mid = (low + high) >> 1;
    while (u < U[mid] || u >= U[mid + 1]) {
        if (u < U[mid]) high = mid;
        else low = mid;
        mid = (low + high) >> 1;
    }
    return mid;
}

/**
 * 计算 `span` 处非零的 `p+1` 个 B 样条基函数（NURBS Book A2.2）。
 * @param span 当前参数所在的结点区间下标
 * @param u 参数值
 * @param p 样条次数
 * @param U NURBS 结点向量
 * @param out 可选复用的输出数组（长度至少为 `p+1`）
 */
export function computeBasisFunctions(span: number, u: number, p: number, U: number[], out?: Float64Array): Float64Array {
    const N = out && out.length >= p + 1 ? out : new Float64Array(p + 1);
    const left = new Float64Array(p + 1);
    const right = new Float64Array(p + 1);
    N[0] = 1;
    for (let j = 1; j <= p; j++) {
        left[j] = u - U[span + 1 - j];
        right[j] = U[span + j] - u;
        let saved = 0;
        for (let r = 0; r < j; r++) {
            const denom = right[r + 1] + left[j - r];
            const temp = denom !== 0 ? N[r] / denom : 0;
            N[r] = saved + right[r + 1] * temp;
            saved = left[j - r] * temp;
        }
        N[j] = saved;
    }
    return N;
}

/**
 * 计算 `span` 处非零基函数及其一阶导数（NURBS Book A2.3，`nders=1`）。返回长度为 `p+1` 的 `N` 与 `dN`，其中 `dN[r] = dN_{span-p+r}/du`。
 * @param span 当前参数所在的结点区间下标
 * @param u 参数值
 * @param p 样条次数
 * @param U NURBS 结点向量
 */
export function computeBasisDerivatives(
    span: number,
    u: number,
    p: number,
    U: number[]
): { 
    /** 长度 `p+1` 的非零 B 样条基函数值。 */
    N: Float64Array; 
    /** 长度 `p+1` 的基函数一阶导数值。 */
    dN: Float64Array } {
    const N = computeBasisFunctions(span, u, p, U).slice();
    const dN = new Float64Array(p + 1);
    if (p === 0) return { N, dN };
    // 导数基函数恒等式：N'_{i,p} = p * (N_{i,p-1}/(U_{i+p}-U_i) - N_{i+1,p-1}/(U_{i+p+1}-U_{i+1}))
    const low = computeBasisFunctions(span, u, p - 1, U);
    for (let r = 0; r <= p; r++) {
        const i = span - p + r;
        let below = 0;
        if (r > 0) {
            const denom1 = U[i + p] - U[i];
            if (denom1 !== 0) below += low[r - 1] / denom1;
        }
        if (r <= p - 1) {
            const denom2 = U[i + p + 1] - U[i + 1];
            if (denom2 !== 0) below -= low[r] / denom2;
        }
        dN[r] = p * below;
    }
    return { N, dN };
}

/**
 * 求值 IGES 126 有理 B 样条曲线（模型空间 xyz）。
 * @param curve IGES 126 曲线数据
 * @param u 曲线参数值（自动限制到有效定义域）
 */
export function evaluateNurbsCurve(curve: IgesNurbsCurveData, u: number): Vec3 {
    const p = curve.degree;
    const n = curve.count - 1;
    const U = curve.knots;
    const uc = clamp(u, U[p], U[n + 1]);
    const span = findKnotSpan(n, p, uc, U);
    const N = computeBasisFunctions(span, uc, p, U);
    let x = 0, y = 0, z = 0, wsum = 0;
    for (let j = 0; j <= p; j++) {
        const idx = span - p + j;
        const w = curve.weights[idx];
        const b = N[j] * w;
        x += b * curve.controlPoints[idx * 3];
        y += b * curve.controlPoints[idx * 3 + 1];
        z += b * curve.controlPoints[idx * 3 + 2];
        wsum += b;
    }
    if (!(Math.abs(wsum) > 1e-30) || !Number.isFinite(wsum)) return [0, 0, 0];
    return [x / wsum, y / wsum, z / wsum];
}

/**
 * 求值 126 曲线的 `(u,v)` 参数曲线（取控制点的 X、Y 分量，忽略 Z）。
 * @param curve IGES 126 曲线数据
 * @param t 曲线参数值
 */
export function evaluateNurbsCurve2D(curve: IgesNurbsCurveData, t: number): Vec2 {
    const p = curve.degree;
    const n = curve.count - 1;
    const U = curve.knots;
    const tc = clamp(t, U[p], U[n + 1]);
    const span = findKnotSpan(n, p, tc, U);
    const N = computeBasisFunctions(span, tc, p, U);
    let x = 0, y = 0, wsum = 0;
    for (let j = 0; j <= p; j++) {
        const idx = span - p + j;
        const b = N[j] * curve.weights[idx];
        x += b * curve.controlPoints[idx * 3];
        y += b * curve.controlPoints[idx * 3 + 1];
        wsum += b;
    }
    if (!(Math.abs(wsum) > 1e-30) || !Number.isFinite(wsum)) return [0, 0];
    return [x / wsum, y / wsum];
}

/**
 * 求值 IGES 128 有理 B 样条曲面。
 * @param surface IGES 128 曲面数据
 * @param u u 方向参数值
 * @param v v 方向参数值
 */
export function evaluateNurbsSurface(surface: IgesNurbsSurfaceData, u: number, v: number): Vec3 {
    const p = surface.degreeU;
    const q = surface.degreeV;
    const nU = surface.countU - 1;
    const nV = surface.countV - 1;
    const U = surface.knotsU;
    const V = surface.knotsV;
    const uc = clamp(u, U[p], U[nU + 1]);
    const vc = clamp(v, V[q], V[nV + 1]);
    const spanU = findKnotSpan(nU, p, uc, U);
    const spanV = findKnotSpan(nV, q, vc, V);
    const Nu = computeBasisFunctions(spanU, uc, p, U);
    const Nv = computeBasisFunctions(spanV, vc, q, V);
    const countU = surface.countU;
    let x = 0, y = 0, z = 0, wsum = 0;
    for (let j = 0; j <= q; j++) {
        const iv = spanV - q + j;
        const bV = Nv[j];
        if (bV === 0) continue;
        const rowBase = iv * countU;
        for (let i = 0; i <= p; i++) {
            const iu = spanU - p + i;
            const b = Nu[i] * bV;
            if (b === 0) continue;
            const idx = rowBase + iu;
            const w = b * surface.weights[idx];
            x += w * surface.controlPoints[idx * 3];
            y += w * surface.controlPoints[idx * 3 + 1];
            z += w * surface.controlPoints[idx * 3 + 2];
            wsum += w;
        }
    }
    if (!(Math.abs(wsum) > 1e-30) || !Number.isFinite(wsum)) return [0, 0, 0];
    return [x / wsum, y / wsum, z / wsum];
}

/**
 * 求值 126 有理 B 样条曲线，同时返回点与解析一阶导数 `dP/du`。
 * @param curve IGES 126 曲线数据
 * @param u 曲线参数值
 */
export function evaluateNurbsCurveDerivatives(curve: IgesNurbsCurveData, u: number): { 
    /** 参数处的曲线点。 */
    point: Vec3; 
    /** 曲线一阶导数向量 `dP/du`。 */
    du: Vec3 } {
    const p = curve.degree;
    const n = curve.count - 1;
    const U = curve.knots;
    const uc = clamp(u, U[p], U[n + 1]);
    const span = findKnotSpan(n, p, uc, U);
    const { N, dN } = computeBasisDerivatives(span, uc, p, U);
    let x = 0, y = 0, z = 0, wsum = 0;
    let dx = 0, dy = 0, dz = 0, dw = 0;
    for (let j = 0; j <= p; j++) {
        const idx = span - p + j;
        const w = curve.weights[idx];
        const b = N[j] * w;
        const db = dN[j] * w;
        const cx = curve.controlPoints[idx * 3];
        const cy = curve.controlPoints[idx * 3 + 1];
        const cz = curve.controlPoints[idx * 3 + 2];
        x += b * cx; y += b * cy; z += b * cz; wsum += b;
        dx += db * cx; dy += db * cy; dz += db * cz; dw += db;
    }
    if (!(Math.abs(wsum) > 1e-30) || !Number.isFinite(wsum)) {
        return { point: [0, 0, 0], du: [0, 0, 0] };
    }
    const inv = 1 / wsum;
    const w2 = wsum * wsum;
    return {
        point: [x * inv, y * inv, z * inv],
        du: [(dx * wsum - x * dw) / w2, (dy * wsum - y * dw) / w2, (dz * wsum - z * dw) / w2]
    };
}

/**
 * 求值 128 有理 B 样条曲面，同时返回点与解析一阶偏导 `dP/du`、`dP/dv`。
 * @param surface IGES 128 曲面数据
 * @param u u 方向参数值
 * @param v v 方向参数值
 */
export function evaluateNurbsSurfaceDerivatives(
    surface: IgesNurbsSurfaceData,
    u: number,
    v: number
): { 
    /** 参数处的曲面点。 */
    point: Vec3; 
    /** 曲面沿 u 方向的一阶偏导 `dP/du`。 */
    du: Vec3; 
    /** 曲面沿 v 方向的一阶偏导 `dP/dv`。 */
    dv: Vec3 } {
    const p = surface.degreeU;
    const q = surface.degreeV;
    const nU = surface.countU - 1;
    const nV = surface.countV - 1;
    const U = surface.knotsU;
    const V = surface.knotsV;
    const uc = clamp(u, U[p], U[nU + 1]);
    const vc = clamp(v, V[q], V[nV + 1]);
    const spanU = findKnotSpan(nU, p, uc, U);
    const spanV = findKnotSpan(nV, q, vc, V);
    const bu = computeBasisDerivatives(spanU, uc, p, U);
    const bv = computeBasisDerivatives(spanV, vc, q, V);
    const countU = surface.countU;
    let x = 0, y = 0, z = 0, wsum = 0;
    let ux = 0, uy = 0, uz = 0, uw = 0;
    let vx = 0, vy = 0, vz = 0, vw = 0;
    for (let j = 0; j <= q; j++) {
        const iv = spanV - q + j;
        const Nv = bv.N[j], dNv = bv.dN[j];
        if (Nv === 0 && dNv === 0) continue;
        const rowBase = iv * countU;
        for (let i = 0; i <= p; i++) {
            const iu = spanU - p + i;
            const Nu = bu.N[i], dNu = bu.dN[i];
            if ((Nu === 0 && dNu === 0) || (Nv === 0 && dNv === 0)) continue;
            const idx = rowBase + iu;
            const w = surface.weights[idx];
            const cx = surface.controlPoints[idx * 3];
            const cy = surface.controlPoints[idx * 3 + 1];
            const cz = surface.controlPoints[idx * 3 + 2];
            if (Nu !== 0 && Nv !== 0) {
                const bw = Nu * Nv * w;
                x += bw * cx; y += bw * cy; z += bw * cz; wsum += bw;
            }
            if (dNu !== 0 && Nv !== 0) {
                const bw = dNu * Nv * w;
                ux += bw * cx; uy += bw * cy; uz += bw * cz; uw += bw;
            }
            if (Nu !== 0 && dNv !== 0) {
                const bw = Nu * dNv * w;
                vx += bw * cx; vy += bw * cy; vz += bw * cz; vw += bw;
            }
        }
    }
    if (!(Math.abs(wsum) > 1e-30) || !Number.isFinite(wsum)) {
        return { point: [0, 0, 0], du: [0, 0, 0], dv: [0, 0, 0] };
    }
    const inv = 1 / wsum;
    const inv2 = inv * inv;
    return {
        point: [x * inv, y * inv, z * inv],
        du: [(ux - x * inv * uw) * inv, (uy - y * inv * uw) * inv, (uz - z * inv * uw) * inv],
        dv: [(vx - x * inv * vw) * inv, (vy - y * inv * vw) * inv, (vz - z * inv * vw) * inv]
    };
}

/**
 * 计算曲面单位法向（解析偏导 `dS/du × dS/dv` 后归一化；退化时回退为 `(0,0,1)`）。
 * @param surface IGES 128 曲面数据
 * @param u u 方向参数值
 * @param v v 方向参数值
 */
export function evaluateSurfaceNormal(surface: IgesNurbsSurfaceData, u: number, v: number): Vec3 {
    const d = evaluateNurbsSurfaceDerivatives(surface, u, v);
    return normalizeVec3(vecCross(d.du, d.dv)) ?? [0, 0, 1];
}

/**
 * 统计定义域内互异内部结点区间对应的跨度数量（至少为 1）。
 * @param knots NURBS 结点向量
 * @param degree 样条次数
 * @param count 控制点数量
 * @param domainStart 统计区间起点
 * @param domainEnd 统计区间终点
 */
export function countKnotSpans(knots: number[], degree: number, count: number, domainStart: number, domainEnd: number): number {
    const n = count - 1;
    const lo = Math.max(knots[degree], Math.min(domainStart, domainEnd));
    const hi = Math.min(knots[n + 1], Math.max(domainStart, domainEnd));
    let distinct = 0;
    let prev: number | null = null;
    for (let i = 0; i < knots.length; i++) {
        const k = knots[i];
        if (k > lo + 1e-12 && k < hi - 1e-12) {
            if (prev === null || Math.abs(k - prev) > 1e-12) {
                distinct++;
                prev = k;
            }
        }
    }
    return Math.max(1, distinct + 1);
}

/**
 * 计算 126 曲线默认采样步数：综合控制点数与跨度数，并限制在 `[16, 256]`。
 * @param curve IGES 126 曲线数据
 */
export function defaultCurveSteps(curve: IgesNurbsCurveData): number {
    const spans = countKnotSpans(curve.knots, curve.degree, curve.count, curve.domain[0], curve.domain[1]);
    return Math.round(clamp(Math.max(16, 4 * curve.count, 8 * spans), 16, 256));
}

/**
 * 计算 128 曲面两个方向的默认采样步数：未裁剪最小 8、裁剪最小 24，每方向最大 64。
 * @param surface IGES 128 曲面数据
 * @param trimmed 曲面是否处于修剪路径
 */
export function defaultSurfaceSteps(surface: IgesNurbsSurfaceData, trimmed = false): [number, number] {
    const spanU = countKnotSpans(surface.knotsU, surface.degreeU, surface.countU, surface.domainU[0], surface.domainU[1]);
    const spanV = countKnotSpans(surface.knotsV, surface.degreeV, surface.countV, surface.domainV[0], surface.domainV[1]);
    const minBase = trimmed ? 24 : 8;
    const stepsU = Math.round(clamp(Math.max(minBase, 2 * surface.countU, 4 * spanU), minBase, 64));
    const stepsV = Math.round(clamp(Math.max(minBase, 2 * surface.countV, 4 * spanV), minBase, 64));
    return [stepsU, stepsV];
}

/**
 * 在曲线有效定义域上均匀采样 126 曲线的三维点（返回 `steps+1` 个点）。
 * @param curve IGES 126 曲线数据
 * @param steps 定义域内均匀细分的段数
 */
export function sampleNurbsCurve3D(curve: IgesNurbsCurveData, steps: number): Vec3[] {
    const safeSteps = Math.max(1, Math.floor(steps));
    const [a, b] = curve.domain;
    const pts: Vec3[] = new Array(safeSteps + 1);
    for (let i = 0; i <= safeSteps; i++) {
        const t = a + (b - a) * (i / safeSteps);
        pts[i] = evaluateNurbsCurve(curve, t);
    }
    return pts;
}

/**
 * 在曲线有效定义域上均匀采样 126 曲线的参数空间 `(u,v)` 点（返回 `steps+1` 个点）。
 * @param curve IGES 126 曲线数据
 * @param steps 定义域内均匀细分的段数
 */
export function sampleNurbsCurve2D(curve: IgesNurbsCurveData, steps: number): Vec2[] {
    const safeSteps = Math.max(1, Math.floor(steps));
    const [a, b] = curve.domain;
    const pts: Vec2[] = new Array(safeSteps + 1);
    for (let i = 0; i <= safeSteps; i++) {
        const t = a + (b - a) * (i / safeSteps);
        pts[i] = evaluateNurbsCurve2D(curve, t);
    }
    return pts;
}

// ---------------------------------------------------------------------------
// 圆弧离散（100）
// ---------------------------------------------------------------------------

export interface Arc2DResult {
    /** 圆弧离散后的二维点列（闭合时包含首尾重复点）。 */
    points: Vec2[];
    /** 从起点到终点沿逆时针经过的扫掠角（弧度）。 */
    sweep: number;
    /** 用于离散圆弧的段数。 */
    steps: number;
    /** 起点与终点重合、按整圆离散时为 `true`。 */
    fullCircle: boolean;
    /** 圆弧半径（由圆心到起点计算）。 */
    radius: number;
}

/**
 * 在 XY 平面内逆时针离散圆弧（起点与终点重合表示整圆）。每段约 5°，步数限制在 `[8, 256]`。
 * @param cx 圆心 X 坐标
 * @param cy 圆心 Y 坐标
 * @param sx 圆弧起点 X 坐标
 * @param sy 圆弧起点 Y 坐标
 * @param ex 圆弧终点 X 坐标
 * @param ey 圆弧终点 Y 坐标
 */
export function sampleArc2D(cx: number, cy: number, sx: number, sy: number, ex: number, ey: number): Arc2DResult {
    const r0 = Math.hypot(sx - cx, sy - cy);
    const r1 = Math.hypot(ex - cx, ey - cy);
    if (!(r0 > 1e-14) || !Number.isFinite(r0) || !Number.isFinite(r1)) {
        return { points: [], sweep: 0, steps: 0, fullCircle: false, radius: r0 };
    }
    const a0 = Math.atan2(sy - cy, sx - cx);
    const coincident = Math.hypot(ex - sx, ey - sy) <= Math.max(1e-9, r0 * 1e-7);
    let sweep: number;
    if (coincident) {
        sweep = Math.PI * 2;
    } else {
        const a1 = Math.atan2(ey - cy, ex - cx);
        sweep = a1 - a0;
        while (sweep <= 1e-12) sweep += Math.PI * 2;
        if (sweep > Math.PI * 4) sweep = sweep % (Math.PI * 2);
    }
    const steps = Math.round(clamp(Math.ceil(sweep / (Math.PI / 36)), 8, 256));
    const points: Vec2[] = new Array(steps + 1);
    for (let i = 0; i <= steps; i++) {
        if (i === steps && coincident) {
            points[i] = [sx, sy];
            continue;
        }
        const angle = a0 + sweep * (i / steps);
        points[i] = [cx + r0 * Math.cos(angle), cy + r0 * Math.sin(angle)];
    }
    return { points, sweep, steps, fullCircle: coincident, radius: r0 };
}

// ---------------------------------------------------------------------------
// 2D 多边形工具
// ---------------------------------------------------------------------------

/**
 * 用 Newell 方法计算多边形环的法向（未归一化，模长与环面积相关）。
 * @param points 组成多边形环的三维点列表
 */
export function newellNormal(points: Vec3[]): Vec3 {
    let nx = 0, ny = 0, nz = 0;
    const n = points.length;
    for (let i = 0; i < n; i++) {
        const a = points[i];
        const b = points[(i + 1) % n];
        nx += (a[1] - b[1]) * (a[2] + b[2]);
        ny += (a[2] - b[2]) * (a[0] + b[0]);
        nz += (a[0] - b[0]) * (a[1] + b[1]);
    }
    return [nx * 0.5, ny * 0.5, nz * 0.5];
}

/**
 * 计算二维多边形的有符号面积；逆时针为正、顺时针为负。
 * @param poly 二维多边形顶点序列
 */
export function signedArea2D(poly: Vec2[]): number {
    let area = 0;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        area += (poly[j][0] * poly[i][1] - poly[i][0] * poly[j][1]);
    }
    return area * 0.5;
}

/**
 * 用射线法（even-odd 规则）判断二维点是否位于多边形内部。
 * @param px 待判断点的 X 坐标
 * @param py 待判断点的 Y 坐标
 * @param poly 二维多边形顶点序列
 */
export function pointInPolygon2D(px: number, py: number, poly: Vec2[]): boolean {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const xi = poly[i][0], yi = poly[i][1];
        const xj = poly[j][0], yj = poly[j][1];
        const intersect = ((yi > py) !== (yj > py)) && (px < ((xj - xi) * (py - yi)) / (yj - yi) + xi);
        if (intersect) inside = !inside;
    }
    return inside;
}

/**
 * 计算二维有向叉积，用于判断点 `c` 位于有向边 `a→b` 的左侧还是右侧。
 * @param a 有向边起点
 * @param b 有向边终点
 * @param c 待判定的二维点
 */
function orient2D(a: Vec2, b: Vec2, c: Vec2): number {
    return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

/**
 * 判断二维点是否位于线段上（包含端点，并带距离与方向容差）。
 * @param a 线段起点
 * @param b 线段终点
 * @param p 待判断的二维点
 * @param eps 距离与共线判定容差
 */
function pointOnSegment2D(a: Vec2, b: Vec2, p: Vec2, eps = 1e-10): boolean {
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len <= eps) return Math.hypot(p[0] - a[0], p[1] - a[1]) <= eps;
    if (Math.abs(orient2D(a, b, p)) > eps * len) return false;
    const dot = (p[0] - a[0]) * (b[0] - a[0]) + (p[1] - a[1]) * (b[1] - a[1]);
    return dot >= -eps && dot <= len * len + eps;
}

/**
 * 判断两条二维线段是否相交或接触（包括共线重叠与端点接触）。
 * @param a 第一条线段的起点
 * @param b 第一条线段的终点
 * @param c 第二条线段的起点
 * @param d 第二条线段的终点
 */
function segmentsConflict2D(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
    const scale = Math.max(1, Math.hypot(b[0] - a[0], b[1] - a[1]), Math.hypot(d[0] - c[0], d[1] - c[1]));
    const eps = 1e-10 * scale;
    const o1 = orient2D(a, b, c);
    const o2 = orient2D(a, b, d);
    const o3 = orient2D(c, d, a);
    const o4 = orient2D(c, d, b);
    if (((o1 > eps && o2 < -eps) || (o1 < -eps && o2 > eps)) &&
        ((o3 > eps && o4 < -eps) || (o3 < -eps && o4 > eps))) {
        return true;
    }
    if (Math.abs(o1) <= eps && pointOnSegment2D(a, b, c)) return true;
    if (Math.abs(o2) <= eps && pointOnSegment2D(a, b, d)) return true;
    if (Math.abs(o3) <= eps && pointOnSegment2D(c, d, a)) return true;
    if (Math.abs(o4) <= eps && pointOnSegment2D(c, d, b)) return true;
    return false;
}

/**
 * 判断简单多边形是否合法（非相邻边不相交且无重复点）；超过 512 个顶点时跳过检查并返回 `true`。
 * @param poly 待检查的二维多边形顶点序列
 */
export function isSimplePolygon2D(poly: Vec2[]): boolean {
    const n = poly.length;
    if (n > 512) return true;
    for (let i = 0; i < n; i++) {
        const a = poly[i], b = poly[(i + 1) % n];
        if (Math.hypot(b[0] - a[0], b[1] - a[1]) <= 1e-12) return false;
        for (let j = i + 1; j < n; j++) {
            if (j === i || (j + 1) % n === i || (i + 1) % n === j) continue;
            const c = poly[j], d = poly[(j + 1) % n];
            if (segmentsConflict2D(a, b, c, d)) return false;
        }
    }
    return true;
}

interface HoleLoop {
    /** 孔洞环的二维投影点列。 */
    h2: Vec2[];
    /** 孔洞环的三维点列。 */
    h3: Vec3[];
    /** 孔洞环中最右侧顶点的 X 坐标。 */
    maxX: number;
    /** 最右侧顶点在孔洞环中的下标。 */
    maxXIndex: number;
}

/**
 * 将若干孔洞环桥接到外轮廓中（外轮廓 CCW、孔洞 CW），返回含桥接重复顶点的弱简单多边形。使用暴力可见性判定选择合法桥接边，失败时返回 `null`。
 * @param outer2 外轮廓的二维投影点列（逆时针）
 * @param outer3 外轮廓的三维点列
 * @param holes2 孔洞环的二维投影点列列表（顺时针）
 * @param holes3 孔洞环的三维点列列表
 */
export function bridgeHoles2D(
    outer2: Vec2[],
    outer3: Vec3[],
    holes2: Vec2[][],
    holes3: Vec3[][]
): { 
    /** 桥接后包含重复桥接点的二维轮廓点列。 */
    contour2: Vec2[]; 
    /** 桥接后包含重复桥接点的三维轮廓点列。 */
    contour3: Vec3[] } | null {
    let contour2 = outer2.map(p => [p[0], p[1]] as Vec2);
    let contour3 = outer3.map(p => [p[0], p[1], p[2]] as Vec3);
    const outerOriginal = outer2;
    const pending: HoleLoop[] = [];
    for (let i = 0; i < holes2.length; i++) {
        const h2 = holes2[i];
        if (h2.length < 3) continue;
        let maxX = -Infinity, maxXIndex = 0;
        for (let k = 0; k < h2.length; k++) {
            if (h2[k][0] > maxX) { maxX = h2[k][0]; maxXIndex = k; }
        }
        pending.push({ h2: h2.map(p => [p[0], p[1]] as Vec2), h3: holes3[i].map(p => [p[0], p[1], p[2]] as Vec3), maxX, maxXIndex });
    }
    const allHoles2 = pending.map(h => h.h2);

    while (pending.length > 0) {
        // 选择最右侧的孔洞优先桥接
        let bestIdx = 0;
        for (let i = 1; i < pending.length; i++) {
            if (pending[i].maxX > pending[bestIdx].maxX) bestIdx = i;
        }
        const hole = pending[bestIdx];
        const h2 = hole.h2;
        let hi = 0;
        let maxX = -Infinity;
        for (let k = 0; k < h2.length; k++) {
            if (h2[k][0] > maxX) { maxX = h2[k][0]; hi = k; }
        }
        const H = h2[hi];
        const m = contour2.length;
        const candidates = Array.from({ length: m }, (_, i) => i).sort((a, b) => {
            const da = (contour2[a][0] - H[0]) ** 2 + (contour2[a][1] - H[1]) ** 2;
            const db = (contour2[b][0] - H[0]) ** 2 + (contour2[b][1] - H[1]) ** 2;
            return da - db;
        });
        let chosen = -1;
        for (const pi of candidates) {
            const P = contour2[pi];
            if (Math.hypot(P[0] - H[0], P[1] - H[1]) <= 1e-12) continue;
            let conflict = false;
            // 1) 与当前轮廓非关联边相交
            for (let e = 0; e < m && !conflict; e++) {
                const e2 = (e + 1) % m;
                if (e === pi || e2 === pi) continue;
                if (segmentsConflict2D(H, P, contour2[e], contour2[e2])) conflict = true;
            }
            // 2) 与当前孔洞非关联边、其余未处理孔洞的边相交
            if (!conflict) {
                for (let e = 0; e < h2.length && !conflict; e++) {
                    const e2 = (e + 1) % h2.length;
                    if (e === hi || e2 === hi) continue;
                    if (segmentsConflict2D(H, P, h2[e], h2[e2])) conflict = true;
                }
            }
            if (!conflict) {
                for (let other = 0; other < pending.length && !conflict; other++) {
                    if (pending[other] === hole) continue;
                    const oh = pending[other].h2;
                    for (let e = 0; e < oh.length && !conflict; e++) {
                        const e2 = (e + 1) % oh.length;
                        if (segmentsConflict2D(H, P, oh[e], oh[e2])) conflict = true;
                    }
                }
            }
            // 3) 线段不得穿过其他顶点
            if (!conflict) {
                for (let v = 0; v < m && !conflict; v++) {
                    if (v === pi) continue;
                    const V = contour2[v];
                    if (Math.hypot(V[0] - P[0], V[1] - P[1]) <= 1e-10 || Math.hypot(V[0] - H[0], V[1] - H[1]) <= 1e-10) continue;
                    if (pointOnSegment2D(H, P, V)) conflict = true;
                }
            }
            // 4) 中点必须在外轮廓内且不在任何孔洞内
            if (!conflict) {
                const mid: Vec2 = [(H[0] + P[0]) * 0.5, (H[1] + P[1]) * 0.5];
                if (!pointInPolygon2D(mid[0], mid[1], outerOriginal)) conflict = true;
                if (!conflict) {
                    for (const holePoly of allHoles2) {
                        if (pointInPolygon2D(mid[0], mid[1], holePoly)) { conflict = true; break; }
                    }
                }
            }
            if (!conflict) {
                chosen = pi;
                break;
            }
        }
        if (chosen < 0) return null;

        const rotatedH2 = [...h2.slice(hi), ...h2.slice(0, hi)];
        const rotatedH3 = [...hole.h3.slice(hi), ...hole.h3.slice(0, hi)];
        const P2 = contour2[chosen];
        const P3 = contour3[chosen];
        contour2 = [
            ...contour2.slice(0, chosen + 1),
            ...rotatedH2,
            rotatedH2[0],
            P2,
            ...contour2.slice(chosen + 1)
        ];
        contour3 = [
            ...contour3.slice(0, chosen + 1),
            ...rotatedH3,
            rotatedH3[0],
            P3,
            ...contour3.slice(chosen + 1)
        ];
        pending.splice(bestIdx, 1);
    }
    return { contour2, contour3 };
}

/**
 * 清理三维环点列：去除连续重复点，并在首尾重合时去掉末尾重复点。
 * @param points 原始三维环点列
 */
function cleanLoop3D(points: Vec3[]): Vec3[] {
    const out: Vec3[] = [];
    for (const p of points) {
        if (out.length === 0 || distance3(out[out.length - 1], p) > 1e-12) {
            out.push([p[0], p[1], p[2]]);
        }
    }
    if (out.length > 1 && distance3(out[0], out[out.length - 1]) <= 1e-12) out.pop();
    return out;
}

/**
 * 在投影平面内移除连续共线（同向）的中间采样点，避免耳切产生大量退化三角形。
 * @param pts2 二维环点列（原地修改）
 * @param pts3 与二维点一一对应的三维环点列（原地修改）
 */
function simplifyCollinearLoop2D(pts2: Vec2[], pts3: Vec3[]): void {
    if (pts2.length <= 3) return;
    let changed = true;
    let guard = pts2.length + 2;
    while (changed && pts2.length > 3 && guard-- > 0) {
        changed = false;
        for (let i = 0; i < pts2.length && pts2.length > 3; i++) {
            const n = pts2.length;
            const prev = pts2[(i - 1 + n) % n];
            const cur = pts2[i];
            const next = pts2[(i + 1) % n];
            const ax = cur[0] - prev[0], ay = cur[1] - prev[1];
            const bx = next[0] - cur[0], by = next[1] - cur[1];
            const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by);
            if (la <= 1e-14 || lb <= 1e-14) {
                pts2.splice(i, 1);
                pts3.splice(i, 1);
                i--;
                changed = true;
                continue;
            }
            const sinAngle = Math.abs(ax * by - ay * bx) / (la * lb);
            const dot = ax * bx + ay * by;
            if (sinAngle <= 1e-7 && dot > 0) {
                pts2.splice(i, 1);
                pts3.splice(i, 1);
                i--;
                changed = true;
            }
        }
    }
}

export interface PlanarTriangulation {
    /** 三角化使用的顶点（外轮廓 + 桥接后的孔洞顶点，桥接处有重复顶点）。 */
    vertices: Vec3[];
    /** 三角形索引（指向 vertices）。 */
    triangles: number[][];
    /** 外轮廓 Newell 法向（单位化）。 */
    normal: Vec3;
}

/**
 * 平面多边形（可带孔洞）三角化。
 * - 外轮廓与孔洞可为任意绕向，内部规范为外轮廓 CCW、孔洞 CW；
 * - 投影到 Newell 法向定义的右手平面基后，使用仓库内附带的 Mapbox earcut（ISC 许可）三角化；
 * - 输出顶点为“外轮廓 + 各孔洞”的去重环点，三角形绕序与 `normal` 一致；
 * - 自相交、退化、超限或 earcut 无有效输出时返回 `null`。
 * @param outerPoints 外轮廓三维点列
 * @param holePoints 各孔洞环的三维点列（可选）
 */
export function triangulatePlanarPolygons(outerPoints: Vec3[], holePoints: Vec3[][] = []): PlanarTriangulation | null {
    const outer3 = cleanLoop3D(outerPoints);
    if (outer3.length < 3) return null;
    // 复杂度上限：防止超大/病态轮廓导致三角化耗时失控（调用方会回退为线框并记录 limitation）
    if (outer3.length > 512) return null;
    if (holePoints.length > 32) return null;
    let totalHolePoints = 0;
    for (const hole of holePoints) {
        totalHolePoints += hole.length;
        if (hole.length > 512 || totalHolePoints > 1024) return null;
    }
    const rawNormal = newellNormal(outer3);
    const normal = normalizeVec3(rawNormal);
    if (!normal) return null;
    const basis = planeBasisFromNormal(normal);
    const project = 
        /**
         * 将三维点投影到已构造的平面基，得到二维坐标。
         * @param p 待投影的三维点
         */
        (p: Vec3): Vec2 => [
        p[0] * basis.x[0] + p[1] * basis.x[1] + p[2] * basis.x[2],
        p[0] * basis.y[0] + p[1] * basis.y[1] + p[2] * basis.y[2]
    ];

    let outer2 = outer3.map(project);
    const outerSigned = signedArea2D(outer2);
    if (Math.abs(outerSigned) <= 1e-18) return null;
    // 外轮廓规范为 CCW（在右手平面基中即正向绕法向）
    if (outerSigned < 0) {
        outer2.reverse();
        outer3.reverse();
    }
    simplifyCollinearLoop2D(outer2, outer3);
    if (outer2.length < 3) return null;

    const flat: number[] = [];
    for (const p of outer2) flat.push(p[0], p[1]);
    const vertices3: Vec3[] = outer3.map(p => [p[0], p[1], p[2]] as Vec3);
    const holeIndices: number[] = [];
    for (const rawHole of holePoints) {
        let hole3 = cleanLoop3D(rawHole);
        if (hole3.length < 3) continue;
        let hole2 = hole3.map(project);
        const holeSigned = signedArea2D(hole2);
        if (Math.abs(holeSigned) <= 1e-18) continue;
        // 孔洞必须与外轮廓相反（CW）
        if (holeSigned > 0) {
            hole2.reverse();
            hole3.reverse();
        }
        simplifyCollinearLoop2D(hole2, hole3);
        if (hole2.length < 3) continue;
        holeIndices.push(vertices3.length);
        for (let i = 0; i < hole3.length; i++) {
            const p = hole3[i];
            vertices3.push([p[0], p[1], p[2]] as Vec3);
            flat.push(hole2[i][0], hole2[i][1]);
        }
    }

    let raw: number[] = [];
    try {
        raw = earcut(flat, holeIndices.length > 0 ? holeIndices : null, 2);
    } catch {
        return null;
    }
    const pointCount = vertices3.length;
    const areaEps = Math.max(1e-30, Math.abs(signedArea2D(outer2)) * 1e-12);
    const triangles: number[][] = [];
    for (let i = 0; i + 2 < raw.length; i += 3) {
        const a = raw[i], b = raw[i + 1], c = raw[i + 2];
        if (!Number.isInteger(a) || !Number.isInteger(b) || !Number.isInteger(c)) continue;
        if (a < 0 || b < 0 || c < 0 || a >= pointCount || b >= pointCount || c >= pointCount) continue;
        if (a === b || b === c || a === c) continue;
        const ax = flat[a * 2], ay = flat[a * 2 + 1];
        const bx = flat[b * 2], by = flat[b * 2 + 1];
        const cx = flat[c * 2], cy = flat[c * 2 + 1];
        const twiceArea = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
        // earcut 在规范化输入 (外 CCW / 孔 CW) 下应返回正向三角形；过滤退化/反向切片
        if (!(twiceArea > areaEps)) continue;
        triangles.push([a, b, c]);
    }
    if (triangles.length === 0) return null;
    return { vertices: vertices3, triangles, normal };
}

/**
 * 计算三角形面积向量在指定法向上的有符号投影，用于校验三角化覆盖面积。
 * @param a 三角形第一个顶点
 * @param b 三角形第二个顶点
 * @param c 三角形第三个顶点
 * @param normal 投影参考法向
 */
export function projectedTriangleArea(a: Vec3, b: Vec3, c: Vec3, normal: Vec3): number {
    return vecDot(vecCross(vecSub(b, a), vecSub(c, a)), normal) * 0.5;
}
