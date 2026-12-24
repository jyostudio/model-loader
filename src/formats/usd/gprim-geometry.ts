/**
 * Curves（BasisCurves / NurbsCurves / HermiteCurves）、
 * NURBS 曲面（NurbsPatch / NurbsSurface）以及 TetMesh prim 的几何构建器。
 */
import type { PrimitiveGeometry, ReadPrimValue } from "./primitives.js";

type Vec3 = [number, number, number];

export interface CurveBuilderOptions {
    /**
     * 每条曲线每个 span 的采样段数（默认 16）。
     */
    curveTessellation?: number;
}

export interface CurveGeometry {
    /**
     * 曲线采样后生成的全部顶点。
     */
    points: Vec3[];
    /**
     * 折线列表，每条折线由 points 的索引数组表示。
     */
    polylines: number[][];
    /**
     * 每条折线逐点的 UV 坐标（u 沿曲线弧长）；未生成时缺省。
     */
    polylineUVs?: Array<Array<[number, number]>>;
    /**
     * 每条曲线的宽度（来自 authored 值或回退值）。
     */
    widths: number[];
    /**
     * 逐控制点的宽度（仅当按控制点写入宽度时提供）。
     */
    pointWidths?: number[];
}

/**
 * 抛出带 `USDLoader` 前缀和上下文的错误。
 *
 * @param context 出错位置的上下文（通常是 prim 或属性路径）。
 * @param message 错误说明。
 */
function fail(context: string, message: string): never {
    throw new Error(`USDLoader: ${context}: ${message}`);
}

/**
 * 读取有限数值；缺省时使用回退值，非有限值时抛出错误。
 *
 * @param value 原始值。
 * @param fallback 缺省时使用的回退值。
 * @param context 出错时用于定位的上下文。
 */
function finiteNumber(value: any, fallback: number, context: string): number {
    if (value === undefined || value === null) return fallback;
    const n = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(n)) fail(context, `期望有限数字，实际 ${JSON.stringify(value)}`);
    return n;
}

/**
 * 把原始值转换为三维向量并校验各分量为有限数。
 *
 * @param value 原始值（至少包含 3 个元素的数组）。
 * @param context 出错时用于定位的上下文。
 */
function toVec3(value: any, context: string): Vec3 {
    if (!Array.isArray(value) || value.length < 3) fail(context, "期望三维点");
    const out: Vec3 = [Number(value[0]), Number(value[1]), Number(value[2])];
    if (!out.every(Number.isFinite)) fail(context, "点包含非有限值");
    return out;
}

/**
 * 读取并校验 `points` 属性为 Vec3 数组。
 *
 * @param read 按属性名读取 prim 属性值的回调。
 * @param context 出错时用于定位的上下文。
 */
function readPoints(read: ReadPrimValue, context: string): Vec3[] {
    const raw = read("points");
    if (!Array.isArray(raw)) fail(context, "缺少 points 数组");
    return raw.map((p, i) => toVec3(p, `${context}.points[${i}]`));
}

/**
 * 把数值限制在 `[lo, hi]` 区间内。
 *
 * @param value 输入数值。
 * @param lo 下界。
 * @param hi 上界。
 */
function clamp(value: number, lo: number, hi: number): number {
    return Math.min(hi, Math.max(lo, value));
}

/**
 * 返回两个三维点之间的欧氏距离。
 *
 * @param a 第一个点。
 * @param b 第二个点。
 */
function distance(a: Vec3, b: Vec3): number {
    return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

/**
 * 计算三次 Bezier 曲线在参数 `t` 处的点。
 *
 * @param p0 第一个控制点。
 * @param p1 第二个控制点。
 * @param p2 第三个控制点。
 * @param p3 第四个控制点。
 * @param t 归一化参数（0–1）。
 */
function cubicBezier(p0: Vec3, p1: Vec3, p2: Vec3, p3: Vec3, t: number): Vec3 {
    const u = 1 - t;
    const b0 = u * u * u, b1 = 3 * u * u * t, b2 = 3 * u * t * t, b3 = t * t * t;
    return [
        b0 * p0[0] + b1 * p1[0] + b2 * p2[0] + b3 * p3[0],
        b0 * p0[1] + b1 * p1[1] + b2 * p2[1] + b3 * p3[1],
        b0 * p0[2] + b1 * p1[2] + b2 * p2[2] + b3 * p3[2]
    ];
}

/**
 * 计算均匀三次 B 样条在段内参数 `t` 处的点（使用四段基函数）。
 *
 * @param p0 第一个控制点。
 * @param p1 第二个控制点。
 * @param p2 第三个控制点。
 * @param p3 第四个控制点。
 * @param t 段内归一化参数（0–1）。
 */
function cubicBSpline(p0: Vec3, p1: Vec3, p2: Vec3, p3: Vec3, t: number): Vec3 {
    const t2 = t * t, t3 = t2 * t;
    const b0 = (-t3 + 3 * t2 - 3 * t + 1) / 6;
    const b1 = (3 * t3 - 6 * t2 + 4) / 6;
    const b2 = (-3 * t3 + 3 * t2 + 3 * t + 1) / 6;
    const b3 = t3 / 6;
    return [
        b0 * p0[0] + b1 * p1[0] + b2 * p2[0] + b3 * p3[0],
        b0 * p0[1] + b1 * p1[1] + b2 * p2[1] + b3 * p3[1],
        b0 * p0[2] + b1 * p1[2] + b2 * p2[2] + b3 * p3[2]
    ];
}

/**
 * 计算 Catmull-Rom 样条在 `p1` 与 `p2` 之间、参数 `t` 处的点。
 *
 * @param p0 前一个控制点。
 * @param p1 当前段起点。
 * @param p2 当前段终点。
 * @param p3 后一个控制点。
 * @param t 段内归一化参数（0–1）。
 */
function catmullRom(p0: Vec3, p1: Vec3, p2: Vec3, p3: Vec3, t: number): Vec3 {
    const t2 = t * t, t3 = t2 * t;
    const f0 = -0.5 * t3 + t2 - 0.5 * t;
    const f1 = 1.5 * t3 - 2.5 * t2 + 1;
    const f2 = -1.5 * t3 + 2 * t2 + 0.5 * t;
    const f3 = 0.5 * t3 - 0.5 * t2;
    return [
        f0 * p0[0] + f1 * p1[0] + f2 * p2[0] + f3 * p3[0],
        f0 * p0[1] + f1 * p1[1] + f2 * p2[1] + f3 * p3[1],
        f0 * p0[2] + f1 * p1[2] + f2 * p2[2] + f3 * p3[2]
    ];
}

/**
 * 计算三次 Hermite 插值点，给定两端位置与切线向量。
 *
 * @param p0 起点位置。
 * @param p1 终点位置。
 * @param m0 起点的切线向量。
 * @param m1 终点的切线向量。
 * @param t 归一化参数（0–1）。
 */
function cubicHermite(p0: Vec3, p1: Vec3, m0: Vec3, m1: Vec3, t: number): Vec3 {
    const t2 = t * t, t3 = t2 * t;
    const h00 = 2 * t3 - 3 * t2 + 1;
    const h10 = t3 - 2 * t2 + t;
    const h01 = -2 * t3 + 3 * t2;
    const h11 = t3 - t2;
    return [
        h00 * p0[0] + h10 * m0[0] + h01 * p1[0] + h11 * m1[0],
        h00 * p0[1] + h10 * m0[1] + h01 * p1[1] + h11 * m1[1],
        h00 * p0[2] + h10 * m0[2] + h01 * p1[2] + h11 * m1[2]
    ];
}

/**
 * 读取每条曲线的控制点数量；未提供时把全部点视为一条曲线，并校验总数不超过点数。
 *
 * @param read 按属性名读取 prim 属性值的回调。
 * @param context 出错时用于定位的上下文。
 * @param pointCount 可用的控制点总数。
 */
function readCurveCounts(read: ReadPrimValue, context: string, pointCount: number): number[] {
    const raw = read("curveVertexCounts");
    if (raw === undefined || raw === null) {
        return [pointCount];
    }
    if (!Array.isArray(raw)) fail(context, "curveVertexCounts 必须是整数数组");
    const counts = raw.map((v, i) => {
        const n = Number(v);
        if (!Number.isInteger(n) || n < 0) fail(`${context}.curveVertexCounts[${i}]`, `非法数量 ${v}`);
        return n;
    });
    const total = counts.reduce((a, b) => a + b, 0);
    if (total > pointCount) {
        fail(context, `curveVertexCounts 总和 ${total} 超过 points 数量 ${pointCount}`);
    }
    return counts;
}

/**
 * 读取 `widths`：可为标量（所有曲线同宽）或数组；数组长度等于点数时视为逐点宽度（`pointWidths`）。
 *
 * @param read 按属性名读取 prim 属性值的回调。
 * @param context 出错时用于定位的上下文。
 * @param pointCount 可用于匹配逐点宽度的点数。
 */
function readWidths(read: ReadPrimValue, context: string, pointCount: number): { 
    /**
     * 按曲线（或单值）给出的宽度列表。
     */
    widths: number[]; 
    /**
     * 当宽度数组长度等于点数时解析出的逐点宽度。
     */
    pointWidths?: number[] } {
    const raw = read("widths");
    if (raw === undefined || raw === null) return { widths: [] };
    if (typeof raw === "number") {
        return { widths: [finiteNumber(raw, 0.05, context)] };
    }
    if (Array.isArray(raw)) {
        const vals = raw.map((v, i) => finiteNumber(v, 0.05, `${context}.widths[${i}]`));
        if (vals.length === pointCount && pointCount > 0) return { widths: [], pointWidths: vals };
        return { widths: vals };
    }
    return { widths: [] };
}

/**
 * 生成 `[0, 1]` 内均匀分布的段内采样参数（包含两端点）。
 *
 * @param segmentsPerSpan 每段的细分数（至少为 1）。
 */
function sampleSegmentParameters(segmentsPerSpan: number): number[] {
    const n = Math.max(1, Math.trunc(segmentsPerSpan));
    const out: number[] = [];
    for (let i = 0; i <= n; i++) out.push(i / n);
    return out;
}

/**
 * 根据 prim 类型（BasisCurves / NurbsCurves / HermiteCurves）把控制点采样为带 UV 与宽度的折线几何。
 *
 * @param typeName 曲线 prim 的类型名。
 * @param read 按属性名读取 prim 属性值的回调。
 * @param context 出错时用于定位的上下文。
 * @param options 几何构建选项（每个 span 的采样段数）。
 */
export function buildCurveGeometry(
    typeName: string,
    read: ReadPrimValue,
    context: string,
    options: CurveBuilderOptions = {}
): CurveGeometry {
    const segmentsPerSpan = Math.max(1, Math.min(256, Math.trunc(options.curveTessellation ?? 16)));
    const inputPoints = readPoints(read, context);
    if (inputPoints.length === 0) fail(context, "曲线 points 为空");
    const counts = readCurveCounts(read, context, inputPoints.length);
    const widthInfo = readWidths(read, context, inputPoints.length);
    const points: Vec3[] = [];
    const polylines: number[][] = [];
    const polylineUVs: Array<Array<[number, number]>> = [];
    const widths: number[] = [];

    const pushPolyline = 
        /**
         * 把一条采样后的折线写入结果，自动按弧长计算 UV 并记录宽度。
         *
         * @param polyPoints 折线的采样点。
         * @param width 该曲线的宽度。
         */
        (polyPoints: Vec3[], width: number): void => {
        if (polyPoints.length < 2) return;
        const start = points.length;
        const indices: number[] = [];
        let totalLength = 0;
        for (let i = 0; i < polyPoints.length; i++) {
            if (i > 0) totalLength += distance(polyPoints[i - 1], polyPoints[i]);
            points.push(polyPoints[i]);
            indices.push(start + i);
        }
        polylines.push(indices);
        const uvs: Array<[number, number]> = [];
        let acc = 0;
        for (let i = 0; i < polyPoints.length; i++) {
            if (i > 0) acc += distance(polyPoints[i - 1], polyPoints[i]);
            uvs.push([totalLength > 0 ? acc / totalLength : i / Math.max(1, polyPoints.length - 1), 0]);
        }
        polylineUVs.push(uvs);
        widths.push(width);
    };

    let cursor = 0;
    let curveIndex = 0;
    for (const count of counts) {
        if (count === 0) { curveIndex++; continue; }
        const ctrl = inputPoints.slice(cursor, cursor + count);
        cursor += count;
        const curveWidth = widthInfo.widths[curveIndex] ??
            (widthInfo.pointWidths && count > 0
                ? widthInfo.pointWidths.slice(cursor - count, cursor).reduce((a, b) => a + b, 0) / count
                : 0.05);
        curveIndex++;

        if (typeName === "HermiteCurves") {
            const rawTangents = read("tangents");
            let tangents: Vec3[] = [];
            if (Array.isArray(rawTangents)) {
                tangents = rawTangents.map((t, i) => toVec3(t, `${context}.tangents[${i}]`));
            }
            const sampled: Vec3[] = [];
            const n = ctrl.length;
            if (n === 1) sampled.push(ctrl[0]);
            for (let i = 0; i + 1 < n; i++) {
                const m0 = tangents[i] ?? sub3(ctrl[i + 1], ctrl[i]);
                const m1 = tangents[i + 1] ?? sub3(ctrl[i + 1], ctrl[i]);
                const params = sampleSegmentParameters(segmentsPerSpan);
                for (let k = (i === 0 ? 0 : 1); k < params.length; k++) {
                    sampled.push(cubicHermite(ctrl[i], ctrl[i + 1], m0, m1, params[k]));
                }
            }
            pushPolyline(sampled, curveWidth);
            continue;
        }

        if (typeName === "NurbsCurves") {
            const orderRaw = read("order");
            const degreeRaw = read("degree");
            const degree = orderRaw !== undefined && orderRaw !== null
                ? clamp(Math.trunc(finiteNumber(orderRaw, 4, `${context}.order`)) - 1, 1, 32)
                : clamp(Math.trunc(finiteNumber(degreeRaw, 3, `${context}.degree`)), 1, 32);
            const order = degree + 1;
            const n = ctrl.length;
            if (n < order) {
                // 退化情况：直接用控制点生成折线。
                pushPolyline(ctrl, curveWidth);
                continue;
            }
            let knots = read("knots");
            if (!Array.isArray(knots)) {
                knots = defaultClampedKnots(n, degree);
            }
            let knotVec = (knots as any[]).map((v, i) => finiteNumber(v, 0, `${context}.knots[${i}]`));
            if (knotVec.length < n + order) {
                fail(context, `NurbsCurves knots 长度 ${knotVec.length} 小于 points+order=${n + order}`);
            }
            if (knotVec.length > n + order) knotVec = knotVec.slice(0, n + order);
            const rangeRaw = read("range");
            let t0 = knotVec[degree];
            let t1 = knotVec[n];
            if (Array.isArray(rangeRaw) && rangeRaw.length >= 2) {
                t0 = finiteNumber(rangeRaw[0], t0, `${context}.range[0]`);
                t1 = finiteNumber(rangeRaw[1], t1, `${context}.range[1]`);
            }
            if (!(t1 > t0)) { t0 = knotVec[degree]; t1 = knotVec[n]; }
            let weights: number[] = new Array(n).fill(1);
            const rawWeights = read("pointWeights");
            if (Array.isArray(rawWeights)) {
                weights = rawWeights.slice(0, n).map((v, i) => {
                    const w = finiteNumber(v, 1, `${context}.pointWeights[${i}]`);
                    if (!(w > 0)) fail(`${context}.pointWeights[${i}]`, `权必须为正，实际 ${w}`);
                    return w;
                });
                while (weights.length < n) weights.push(1);
            }
            const form = read("form");
            const closed = form === "closed" || form === "periodic";
            const spans = Math.max(1, n - degree);
            const samples = Math.max(2, spans * segmentsPerSpan);
            const sampled: Vec3[] = [];
            for (let i = 0; i <= samples; i++) {
                const t = t0 + (t1 - t0) * (i / samples);
                sampled.push(evalNurbsCurve(ctrl, weights, knotVec, degree, t));
            }
            if (closed) {
                // 若首尾端点不重合，则闭合折线。
                if (distance(sampled[0], sampled[sampled.length - 1]) > 1e-6) sampled.push(sampled[0]);
            }
            pushPolyline(sampled, curveWidth);
            continue;
        }

        // BasisCurves（及通用 Curves）：linear / cubic 变体。
        const rawType = read("type");
        let curveType = typeof rawType === "string" ? rawType.toLowerCase() : "cubic";
        const rawBasis = read("basis");
        let basis = typeof rawBasis === "string" ? rawBasis.toLowerCase().replace(/[^a-z]/g, "") : "bezier";
        const rawWrap = read("wrap");
        const wrap = typeof rawWrap === "string" ? rawWrap.toLowerCase() : "nonperiodic";
        if (ctrl.length === 1) {
            pushPolyline([ctrl[0], ctrl[0]], curveWidth);
            continue;
        }
        if (curveType === "linear") {
            const sampled = ctrl.slice();
            if (wrap === "periodic" && ctrl.length > 2) sampled.push(ctrl[0]);
            // 如有需要可对长线段重新采样（linear 保持端点不变）。
            pushPolyline(sampled, curveWidth);
            continue;
        }
        if (basis === "hermite") {
            const sampled: Vec3[] = [];
            for (let i = 0; i + 1 < ctrl.length; i++) {
                const m0 = sub3(ctrl[i + 1], ctrl[i]);
                const m1 = m0;
                const params = sampleSegmentParameters(segmentsPerSpan);
                for (let k = (i === 0 ? 0 : 1); k < params.length; k++) {
                    sampled.push(cubicHermite(ctrl[i], ctrl[i + 1], m0, m1, params[k]));
                }
            }
            pushPolyline(sampled, curveWidth);
            continue;
        }
        if (basis === "catmullrom") {
            const sampled: Vec3[] = [];
            const n = ctrl.length;
            for (let i = 0; i + 1 < n; i++) {
                const p0 = i > 0 ? ctrl[i - 1] : ctrl[i];
                const p1 = ctrl[i];
                const p2 = ctrl[i + 1];
                const p3 = i + 2 < n ? ctrl[i + 2] : ctrl[i + 1];
                const params = sampleSegmentParameters(segmentsPerSpan);
                for (let k = (i === 0 ? 0 : 1); k < params.length; k++) {
                    sampled.push(catmullRom(p0, p1, p2, p3, params[k]));
                }
            }
            pushPolyline(sampled, curveWidth);
            continue;
        }
        if (basis === "bspline") {
            let pts = ctrl.slice();
            if (wrap === "periodic") {
                pts = pts.concat(ctrl.slice(0, 3));
            } else if (wrap === "pinned") {
                pts = [ctrl[0], ...ctrl, ctrl[ctrl.length - 1]];
            }
            const sampled: Vec3[] = [];
            const n = pts.length;
            if (n < 4) {
                pushPolyline(ctrl, curveWidth);
                continue;
            }
            const period = n - 3;
            for (let i = 0; i < period; i++) {
                const p0 = pts[i], p1 = pts[i + 1], p2 = pts[i + 2], p3 = pts[i + 3];
                const params = sampleSegmentParameters(segmentsPerSpan);
                for (let k = (i === 0 ? 0 : 1); k < params.length; k++) {
                    sampled.push(cubicBSpline(p0, p1, p2, p3, params[k]));
                }
                if (wrap !== "nonperiodic" && i === period - 1) {
                    sampled.push(cubicBSpline(p0, p1, p2, p3, 1));
                }
            }
            pushPolyline(sampled, curveWidth);
            continue;
        }
        if (basis === "bezier" || basis === "bézier" || basis === "") {
            let pts = ctrl.slice();
            if (wrap === "periodic") {
                // 周期 Bezier 链会重复开头的控制点。
                const first = ctrl[0];
                pts.push(ctrl[1], ctrl[2] ?? sub3(ctrl[ctrl.length - 1], sub3(ctrl[ctrl.length - 2], ctrl[ctrl.length - 1])), first);
            }
            const segs = Math.floor((pts.length - 1) / 3);
            const sampled: Vec3[] = [];
            if (segs === 0) {
                pushPolyline(ctrl, curveWidth);
                continue;
            }
            for (let s = 0; s < segs; s++) {
                const p0 = pts[s * 3], p1 = pts[s * 3 + 1], p2 = pts[s * 3 + 2], p3 = pts[s * 3 + 3];
                const params = sampleSegmentParameters(segmentsPerSpan);
                for (let k = (s === 0 ? 0 : 1); k < params.length; k++) {
                    sampled.push(cubicBezier(p0, p1, p2, p3, params[k]));
                }
            }
            pushPolyline(sampled, curveWidth);
            continue;
        }
        // 未知基函数：回退为穿过控制点的折线。
        pushPolyline(ctrl, curveWidth);
    }

    return { points, polylines, polylineUVs, widths, ...(widthInfo.pointWidths ? { pointWidths: widthInfo.pointWidths } : {}) };
}

/**
 * 计算三维向量差 `a - b`。
 *
 * @param a 被减向量。
 * @param b 减向量。
 */
function sub3(a: Vec3, b: Vec3): Vec3 {
    return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

/**
 * 为 n 个控制点、给定次数的 NURBS 生成两端重复度为 order 的钳制节点向量，内部节点均匀分布。
 *
 * @param n 控制点数量。
 * @param degree 曲线次数。
 */
function defaultClampedKnots(n: number, degree: number): number[] {
    const order = degree + 1;
    const count = n + degree + 1;
    const inner = count - 2 * order;
    const out: number[] = [];
    for (let i = 0; i < order; i++) out.push(0);
    for (let i = 1; i <= inner; i++) out.push(i / (inner + 1));
    for (let i = 0; i < order; i++) out.push(1);
    return out;
}

// ---------------------------------------------------------------------------
// NURBS 求值
// ---------------------------------------------------------------------------

/**
 * 在节点向量中查找包含参数 u 的节点区间索引（NURBS 求值用）；`n` 为控制点数量减一。
 *
 * @param n 控制点数量减一（最大控制点索引）。
 * @param degree 次数。
 * @param u 参数值。
 * @param knots 节点向量。
 */
export function findKnotSpan(n: number, degree: number, u: number, knots: number[]): number {
    // n = 控制点数 - 1；返回 [degree, n] 范围内的节点区间索引。
    if (u >= knots[n + 1]) return n;
    if (u <= knots[degree]) return degree;
    let low = degree;
    let high = n + 1;
    let mid = Math.floor((low + high) / 2);
    while (u < knots[mid] || u >= knots[mid + 1]) {
        if (u < knots[mid]) high = mid;
        else low = mid;
        mid = Math.floor((low + high) / 2);
        if (high - low <= 1) { mid = low; break; }
    }
    return Math.min(n, Math.max(degree, mid));
}

/**
 * 用 Cox-de Boor 递推计算 `span` 区间内、次数为 `degree` 的非零 B 样条基函数值（长度为 degree+1）。
 *
 * @param span 节点区间索引。
 * @param u 参数值。
 * @param degree 次数。
 * @param knots 节点向量。
 */
export function bsplineBasis(span: number, u: number, degree: number, knots: number[]): number[] {
    const N: number[] = new Array(degree + 1).fill(0);
    const left: number[] = new Array(degree + 1).fill(0);
    const right: number[] = new Array(degree + 1).fill(0);
    N[0] = 1;
    for (let j = 1; j <= degree; j++) {
        left[j] = u - knots[span + 1 - j];
        right[j] = knots[span + j] - u;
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
 * 计算有理 NURBS 曲线在参数 u 处的点（含权重透视除法）。
 *
 * @param points 控制点。
 * @param weights 对应控制点的权重。
 * @param knots 节点向量。
 * @param degree 曲线次数。
 * @param u 参数值。
 */
function evalNurbsCurve(points: Vec3[], weights: number[], knots: number[], degree: number, u: number): Vec3 {
    const n = points.length;
    const clamped = clamp(u, knots[degree], knots[n]);
    const span = findKnotSpan(n - 1, degree, clamped, knots);
    const N = bsplineBasis(span, clamped, degree, knots);
    let x = 0, y = 0, z = 0, w = 0;
    for (let j = 0; j <= degree; j++) {
        const idx = span - degree + j;
        if (idx < 0 || idx >= n) continue;
        const b = N[j] * weights[idx];
        x += b * points[idx][0];
        y += b * points[idx][1];
        z += b * points[idx][2];
        w += b;
    }
    if (Math.abs(w) < 1e-30) return [x, y, z];
    return [x / w, y / w, z / w];
}

/**
 * 计算有理 NURBS 曲面在 `(u, v)` 处的点；控制点按 `iu * nv + iv` 排列。
 *
 * @param points 控制点（按行优先排列）。
 * @param weights 对应控制点的权重。
 * @param nu U 方向控制点数量。
 * @param nv V 方向控制点数量。
 * @param degreeU U 方向次数。
 * @param degreeV V 方向次数。
 * @param knotsU U 方向节点向量。
 * @param knotsV V 方向节点向量。
 * @param u U 参数值。
 * @param v V 参数值。
 */
function evalNurbsSurface(
    points: Vec3[],
    weights: number[],
    nu: number,
    nv: number,
    degreeU: number,
    degreeV: number,
    knotsU: number[],
    knotsV: number[],
    u: number,
    v: number
): Vec3 {
    const spanU = findKnotSpan(nu - 1, degreeU, clamp(u, knotsU[degreeU], knotsU[nu]), knotsU);
    const spanV = findKnotSpan(nv - 1, degreeV, clamp(v, knotsV[degreeV], knotsV[nv]), knotsV);
    const Nu = bsplineBasis(spanU, clamp(u, knotsU[degreeU], knotsU[nu]), degreeU, knotsU);
    const Nv = bsplineBasis(spanV, clamp(v, knotsV[degreeV], knotsV[nv]), degreeV, knotsV);
    let x = 0, y = 0, z = 0, w = 0;
    for (let i = 0; i <= degreeU; i++) {
        const iu = spanU - degreeU + i;
        if (iu < 0 || iu >= nu) continue;
        for (let j = 0; j <= degreeV; j++) {
            const iv = spanV - degreeV + j;
            if (iv < 0 || iv >= nv) continue;
            const idx = iu * nv + iv;
            const b = Nu[i] * Nv[j] * weights[idx];
            x += b * points[idx][0];
            y += b * points[idx][1];
            z += b * points[idx][2];
            w += b;
        }
    }
    if (Math.abs(w) < 1e-30) return [x, y, z];
    return [x / w, y / w, z / w];
}

export interface SurfaceBuilderOptions {
    /**
     * 每个参数方向每个 span 的采样段数（默认 12）。
     */
    surfaceTessellation?: number;
}

/**
 * 解析 NurbsPatch 并采样为三角网格（含平滑法线、角点 UV 与索引）。
 *
 * @param read 按属性名读取 prim 属性值的回调。
 * @param context 出错时用于定位的上下文。
 * @param options 曲面细分选项（每个方向的采样段数）。
 */
export function buildNurbsSurfaceGeometry(
    read: ReadPrimValue,
    context: string,
    options: SurfaceBuilderOptions = {}
): PrimitiveGeometry {
    const points = readPoints(read, context);
    let nu = Number(read("uVertexCount"));
    let nv = Number(read("vVertexCount"));
    if (!Number.isInteger(nu) || !Number.isInteger(nv) || nu <= 0 || nv <= 0) {
        // NurbsSurface 兼容回退：只有 `uVertexCount` 缺失而仅提供
        // `uOrder` 时无法推断，给出明确的错误。
        fail(context, "NurbsPatch 缺少合法的 uVertexCount/vVertexCount");
    }
    if (nu * nv !== points.length) {
        fail(context, `NurbsPatch uVertexCount*vVertexCount=${nu * nv} 与 points 数量 ${points.length} 不一致`);
    }
    const uOrder = Math.max(2, Math.trunc(finiteNumber(read("uOrder"), 4, `${context}.uOrder`)));
    const vOrder = Math.max(2, Math.trunc(finiteNumber(read("vOrder"), 4, `${context}.vOrder`)));
    const degreeU = uOrder - 1;
    const degreeV = vOrder - 1;
    let knotsU = read("uKnots");
    let knotsV = read("vKnots");
    if (!Array.isArray(knotsU)) knotsU = defaultClampedKnots(nu, degreeU);
    if (!Array.isArray(knotsV)) knotsV = defaultClampedKnots(nv, degreeV);
    let ku = (knotsU as any[]).map((x, i) => finiteNumber(x, 0, `${context}.uKnots[${i}]`));
    let kv = (knotsV as any[]).map((x, i) => finiteNumber(x, 0, `${context}.vKnots[${i}]`));
    if (ku.length < nu + uOrder) fail(context, `uKnots 长度 ${ku.length} 小于 nu+uOrder=${nu + uOrder}`);
    if (kv.length < nv + vOrder) fail(context, `vKnots 长度 ${kv.length} 小于 nv+vOrder=${nv + vOrder}`);
    ku = ku.slice(0, nu + uOrder);
    kv = kv.slice(0, nv + vOrder);
    const rawURange = read("uRange");
    const rawVRange = read("vRange");
    let u0 = ku[degreeU], u1 = ku[nu];
    let v0 = kv[degreeV], v1 = kv[nv];
    if (Array.isArray(rawURange) && rawURange.length >= 2) {
        u0 = finiteNumber(rawURange[0], u0, `${context}.uRange[0]`);
        u1 = finiteNumber(rawURange[1], u1, `${context}.uRange[1]`);
    }
    if (Array.isArray(rawVRange) && rawVRange.length >= 2) {
        v0 = finiteNumber(rawVRange[0], v0, `${context}.vRange[0]`);
        v1 = finiteNumber(rawVRange[1], v1, `${context}.vRange[1]`);
    }
    if (!(u1 > u0)) { u0 = ku[degreeU]; u1 = ku[nu]; }
    if (!(v1 > v0)) { v0 = kv[degreeV]; v1 = kv[nv]; }
    let weights: number[] = new Array(nu * nv).fill(1);
    const rawWeights = read("pointWeights");
    if (Array.isArray(rawWeights)) {
        weights = rawWeights.slice(0, nu * nv).map((x, i) => {
            const w = finiteNumber(x, 1, `${context}.pointWeights[${i}]`);
            if (!(w > 0)) fail(`${context}.pointWeights[${i}]`, `权必须为正，实际 ${w}`);
            return w;
        });
        while (weights.length < nu * nv) weights.push(1);
    }
    const segs = Math.max(1, Math.min(128, Math.trunc(options.surfaceTessellation ?? 12)));
    const spansU = Math.max(1, nu - degreeU);
    const spansV = Math.max(1, nv - degreeV);
    const samplesU = Math.max(2, Math.min(512, spansU * segs));
    const samplesV = Math.max(2, Math.min(512, spansV * segs));

    const grid: Array<Array<Vec3>> = [];
    for (let i = 0; i <= samplesU; i++) {
        const u = u0 + (u1 - u0) * (i / samplesU);
        const row: Vec3[] = [];
        for (let j = 0; j <= samplesV; j++) {
            const v = v0 + (v1 - v0) * (j / samplesV);
            row.push(evalNurbsSurface(points, weights, nu, nv, degreeU, degreeV, ku, kv, u, v));
        }
        grid.push(row);
    }
    const gridPoints: Vec3[] = [];
    for (const row of grid) for (const p of row) gridPoints.push(p);
    const gridIndex = 
        /**
         * 返回参数网格 `(i, j)` 在扁平顶点数组中的索引。
         *
         * @param i U 方向的网格索引。
         * @param j V 方向的网格索引。
         */
        (i: number, j: number): number => i * (samplesV + 1) + j;
    // 用有限差分估计法线。
    const normals: Vec3[] = [];
    const epsU = 1 / Math.max(1, samplesU);
    const epsV = 1 / Math.max(1, samplesV);
    for (let i = 0; i <= samplesU; i++) {
        for (let j = 0; j <= samplesV; j++) {
            const iu0 = Math.max(0, i - 1), iu1 = Math.min(samplesU, i + 1);
            const iv0 = Math.max(0, j - 1), iv1 = Math.min(samplesV, j + 1);
            const du = sub3(grid[iu1][j], grid[iu0][j]);
            const dv = sub3(grid[i][iv1], grid[i][iv0]);
            const n: Vec3 = [
                dv[1] * du[2] - dv[2] * du[1],
                dv[2] * du[0] - dv[0] * du[2],
                dv[0] * du[1] - dv[1] * du[0]
            ];
            const len = Math.hypot(n[0], n[1], n[2]);
            normals.push(len > 1e-30 ? [n[0] / len, n[1] / len, n[2] / len] : [0, 0, 1]);
        }
    }
    void epsU; void epsV;
    const counts: number[] = [];
    const indices: number[] = [];
    const uvs: Array<[number, number]> = [];
    const cn: Vec3[] = [];
    for (let i = 0; i < samplesU; i++) {
        for (let j = 0; j < samplesV; j++) {
            const a = gridIndex(i, j), b = gridIndex(i, j + 1), c = gridIndex(i + 1, j + 1), d = gridIndex(i + 1, j);
            for (const tri of [[a, b, c], [a, c, d]]) {
                counts.push(3);
                for (const vi of tri) {
                    indices.push(vi);
                    const gi = Math.floor(vi / (samplesV + 1));
                    const gj = vi % (samplesV + 1);
                    uvs.push([gi / samplesU, gj / samplesV]);
                    cn.push(normals[vi]);
                }
            }
        }
    }
    return {
        points: gridPoints,
        faceVertexCounts: counts,
        faceVertexIndices: indices,
        cornerUVs: uvs,
        cornerNormals: cn,
        smoothNormals: true
    };
}

/**
 * 解析 TetMesh 的四面体与表面三角面，计算四面体总数与总体积并返回网格几何。
 *
 * @param read 按属性名读取 prim 属性值的回调。
 * @param context 出错时用于定位的上下文。
 */
export function buildTetMeshGeometry(
    read: ReadPrimValue,
    context: string
): PrimitiveGeometry & { 
    /**
     * 四面体数量。
     */
    tetCount: number; 
    /**
     * 所有四面体体积之和（`Σ |det| / 6`）。
     */
    tetrahedralVolume: number } {
    const points = readPoints(read, context);
    if (points.length === 0) fail(context, "TetMesh points 为空");
    const parseIndexList = 
        /**
         * 把扁平索引数组或嵌套元组统一解析为长度为 `stride` 的索引元组列表，并校验索引均为整数。
         *
         * @param raw 原始索引数据（扁平数字数组或嵌套数组）。
         * @param stride 每个元组的索引数量。
         * @param name 属性名（用于错误定位）。
         */
        (raw: any, stride: number, name: string): number[][] => {
        if (!Array.isArray(raw)) return [];
        const result: number[][] = [];
        let flat: number[] | undefined;
        if (raw.length > 0 && typeof raw[0] === "number") {
            flat = raw.map((v, i) => {
                const n = Number(v);
                if (!Number.isInteger(n)) fail(`${context}.${name}[${i}]`, `索引必须为整数，实际 ${v}`);
                return n;
            });
            if (flat.length % stride !== 0) {
                fail(context, `${name} 扁平长度 ${flat.length} 不是 ${stride} 的倍数`);
            }
            for (let i = 0; i < flat.length; i += stride) result.push(flat.slice(i, i + stride));
            return result;
        }
        for (let i = 0; i < raw.length; i++) {
            const entry = raw[i];
            if (!Array.isArray(entry) || entry.length < stride) {
                fail(`${context}.${name}[${i}]`, `期望 ${stride} 个索引的元组`);
            }
            result.push(entry.slice(0, stride).map((v: any) => {
                const n = Number(v);
                if (!Number.isInteger(n)) fail(`${context}.${name}[${i}]`, `索引必须为整数，实际 ${v}`);
                return n;
            }));
        }
        return result;
    };
    const validate = 
        /**
         * 校验一组顶点索引都位于有效范围内。
         *
         * @param idx 要校验的顶点索引列表。
         * @param name 属性名（用于错误定位）。
         */
        (idx: number[], name: string): void => {
        for (const i of idx) {
            if (i < 0 || i >= points.length) fail(`${context}.${name}`, `顶点索引 ${i} 越界（点数 ${points.length}）`);
        }
    };
    let tets = parseIndexList(read("tetVertexIndices"), 4, "tetVertexIndices");
    for (const tet of tets) validate(tet, "tetVertexIndices");
    let surfaceFaces = parseIndexList(read("surfaceFaceVertexIndices"), 3, "surfaceFaceVertexIndices");
    for (const face of surfaceFaces) validate(face, "surfaceFaceVertexIndices");
    if (surfaceFaces.length === 0 && tets.length > 0) {
        // 计算表面三角面：在所有四面体中只出现一次的面向。
        const faceOrder = 
            /**
             * 返回四面体的四个三角面（按朝外的绕序排列）。
             *
             * @param t 四面体的 4 个顶点索引。
             */
            (t: number[]): number[][] => [
            [t[1], t[2], t[3]],
            [t[0], t[3], t[2]],
            [t[0], t[1], t[3]],
            [t[0], t[2], t[1]]
        ];
        const counts = new Map<string, { 
            /**
             * 该面向量在四面体集合中出现的次数。
             */
            count: number; 
            /**
             * 该面的三个顶点索引（带方向）。
             */
            face: number[] }>();
        for (const tet of tets) {
            for (const f of faceOrder(tet)) {
                const key = f.slice().sort((a, b) => a - b).join(",");
                const existing = counts.get(key);
                if (existing) existing.count++;
                else counts.set(key, { count: 1, face: f });
            }
        }
        const entries = [...counts.values()].filter(e => e.count === 1);
        entries.sort((a, b) => {
            const ka = a.face.slice().sort((x, y) => x - y).join(",");
            const kb = b.face.slice().sort((x, y) => x - y).join(",");
            return ka.localeCompare(kb);
        });
        surfaceFaces = entries.map(e => e.face);
    }
    // 计算四面体总体积（Σ |det| / 6）。
    let volume = 0;
    for (const tet of tets) {
        const a = points[tet[0]], b = points[tet[1]], c = points[tet[2]], d = points[tet[3]];
        const ab = sub3(b, a), ac = sub3(c, a), ad = sub3(d, a);
        const det = ab[0] * (ac[1] * ad[2] - ac[2] * ad[1]) -
            ab[1] * (ac[0] * ad[2] - ac[2] * ad[0]) +
            ab[2] * (ac[0] * ad[1] - ac[1] * ad[0]);
        volume += Math.abs(det) / 6;
    }
    const counts: number[] = [];
    const indices: number[] = [];
    for (const f of surfaceFaces) {
        counts.push(3);
        indices.push(f[0], f[1], f[2]);
    }
    return {
        points,
        faceVertexCounts: counts,
        faceVertexIndices: indices,
        tetCount: tets.length,
        tetrahedralVolume: volume
    };
}

/**
 * 沿每条折线用平行输运标架生成圆管网格（平滑法线、角点 UV 与三角面）。
 *
 * @param curves 折线曲线几何。
 * @param radialSegments 管子横截面的径向分段数（至少 3、至多 64，默认 8）。
 */
export function buildCurveTubeGeometry(
    curves: CurveGeometry,
    radialSegments = 8
): PrimitiveGeometry {
    const points: Vec3[] = [];
    const counts: number[] = [];
    const indices: number[] = [];
    const uvs: Array<[number, number]> = [];
    const normals: Vec3[] = [];
    const rings = Math.max(3, Math.min(64, Math.trunc(radialSegments)));
    for (let li = 0; li < curves.polylines.length; li++) {
        const line = curves.polylines[li];
        if (line.length < 2) continue;
        const width = curves.widths[li] ?? 0.05;
        const radius = Math.max(1e-5, width / 2);
        const centers = line.map(idx => curves.points[idx]);
        // 沿曲线使用平行输运标架。
        let tangent = normalize3(sub3(centers[1], centers[0]));
        let normal = orthogonalVector(tangent);
        let binormal = cross3(tangent, normal);
        const ringStartIndices: number[] = [];
        const cumulative: number[] = [0];
        for (let i = 1; i < centers.length; i++) cumulative.push(cumulative[i - 1] + distance(centers[i - 1], centers[i]));
        const totalLen = cumulative[cumulative.length - 1] || 1;
        for (let i = 0; i < centers.length; i++) {
            const prev = centers[Math.max(0, i - 1)];
            const next = centers[Math.min(centers.length - 1, i + 1)];
            let t = sub3(next, prev);
            const tl = Math.hypot(t[0], t[1], t[2]);
            if (tl > 1e-30) t = [t[0] / tl, t[1] / tl, t[2] / tl];
            if (i === 0) { tangent = t; normal = orthogonalVector(tangent); binormal = cross3(tangent, normal); }
            else {
                // 把上一条法线投影到与切向量 t 垂直的平面。
                const dot = normal[0] * t[0] + normal[1] * t[1] + normal[2] * t[2];
                normal = normalize3([normal[0] - dot * t[0], normal[1] - dot * t[1], normal[2] - dot * t[2]]);
                binormal = cross3(t, normal);
            }
            ringStartIndices.push(points.length);
            const u = cumulative[i] / totalLen;
            for (let s = 0; s < rings; s++) {
                const a = (s / rings) * Math.PI * 2;
                const nrm = normalize3([
                    normal[0] * Math.cos(a) + binormal[0] * Math.sin(a),
                    normal[1] * Math.cos(a) + binormal[1] * Math.sin(a),
                    normal[2] * Math.cos(a) + binormal[2] * Math.sin(a)
                ]);
                points.push([
                    centers[i][0] + nrm[0] * radius,
                    centers[i][1] + nrm[1] * radius,
                    centers[i][2] + nrm[2] * radius
                ]);
            }
        }
        for (let i = 0; i + 1 < centers.length; i++) {
            const u0 = cumulative[i] / totalLen;
            const u1 = cumulative[i + 1] / totalLen;
            const r0 = ringStartIndices[i];
            const r1 = ringStartIndices[i + 1];
            for (let s = 0; s < rings; s++) {
                const s1 = (s + 1) % rings;
                const a = r0 + s, b = r0 + s1, c = r1 + s1, d = r1 + s;
                const v0 = s / rings, v1 = (s + 1) / rings;
                for (const tri of [[a, b, c], [a, c, d]]) {
                    counts.push(3);
                    for (const vi of tri) {
                        indices.push(vi);
                        const ring = vi === a || vi === b ? i : i + 1;
                        uvs.push([vi === a || vi === b ? u0 : u1, vi === a || vi === d ? v0 : v1]);
                        const p = points[vi];
                        const center = centers[ring];
                        const nrm = normalize3([p[0] - center[0], p[1] - center[1], p[2] - center[2]]);
                        normals.push(nrm);
                    }
                }
            }
        }
    }
    return { points, faceVertexCounts: counts, faceVertexIndices: indices, cornerUVs: uvs, cornerNormals: normals, smoothNormals: true };
}

/**
 * 对三维向量做单位化；长度接近零时返回 `[0, 0, 1]`。
 *
 * @param v 待归一化的向量。
 */
function normalize3(v: Vec3): Vec3 {
    const l = Math.hypot(v[0], v[1], v[2]);
    return l > 1e-30 ? [v[0] / l, v[1] / l, v[2] / l] : [0, 0, 1];
}

/**
 * 计算两个三维向量的叉积。
 *
 * @param a 第一个向量。
 * @param b 第二个向量。
 */
function cross3(a: Vec3, b: Vec3): Vec3 {
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

/**
 * 返回与向量 `v` 正交的任意单位向量（当 v 接近 X 轴时改用 Y 轴作为参考）。
 *
 * @param v 参考向量。
 */
function orthogonalVector(v: Vec3): Vec3 {
    const ref: Vec3 = Math.abs(v[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
    return normalize3(cross3(v, ref));
}
