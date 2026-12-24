/**
 * STEP 几何的 B 样条 / NURBS / Bezier 曲线求值辅助函数。
 *
 * 曲线以齐次控制点张量数据表示，可为二维（参数域 pcurve）或三维
 * （模型空间边 / 扫掠轮廓）。实现遵循 Piegl & Tiller 的《The NURBS Book》，
 * 采用基函数求值（每次采样 O(p²)）；对 CAD 交换文件中常见的低次数曲线，
 * 这种方式兼具确定性与较低的内存分配开销。
 */
export type Vec2 = [number, number];
export type Vec3 = [number, number, number];

/** 样条求值使用的通用定维向量。 */
export type AnyVec = number[];

export interface SplineCurveData<T extends AnyVec = Vec3> {
        /** 样条曲线的次数（阶数减一）。 */
    degree: number;
        /** 按参数顺序排列的控制点列表。 */
    controlPoints: T[];
    /** 逐控制点权重；非有理 B 样条为 null。 */
    weights: number[] | null;
    /** 展开后的完整结点向量（长度 = controlPoints.length + degree + 1）。 */
    knots: number[];
        /** 曲线是否闭合（周期样条）。 */
    closed: boolean;
}

export interface Curve3DLike {
        /** 曲线的有效参数域 [最小值, 最大值]。 */
    readonly domain: readonly [number, number];
    /**
     * 在参数 t 处求曲线上的三维点。
     * @param t 曲线参数。
     */
    evaluate(t: number): Vec3;
    /**
     * 求曲线在参数 t 处的一阶导数（切向量）。
     * @param t 曲线参数。
     */
    derivative(t: number): Vec3;
    /**
     * 可选方法：求曲线上距给定三维点最近的参数及对应距离。
     * @param point 目标三维点。
     * @param hint 可选的初始参数提示。
     */
    nearest?(point: Vec3, hint?: number): { 
        /** 最近点的曲线参数。 */
        t: number; 
        /** 目标点到最近曲线点的欧氏距离。 */
        distance: number };
}

/**
 * 将数值钳制到闭区间 [min, max] 内。
 * @param value 待钳制的数值。
 * @param min 区间下界。
 * @param max 区间上界。
 */
export function clampNumber(value: number, min: number, max: number): number {
    return value < min ? min : value > max ? max : value;
}

/**
 * 按各结点值的重数将压缩结点列表展开为完整的升序结点向量。
 * @param multiplicities 与 knots 一一对应的结点重数。
 * @param knots 升序排列的结点值。
 */
export function expandKnots(multiplicities: readonly number[], knots: readonly number[]): number[] {
    if (multiplicities.length !== knots.length) {
        throw new Error(`结点重数数量 ${multiplicities.length} 与结点值数量 ${knots.length} 不一致。`);
    }
    const out: number[] = [];
    for (let i = 0; i < knots.length; i++) {
        const mult = multiplicities[i];
        const knot = knots[i];
        if (!Number.isInteger(mult) || mult < 0) {
            throw new Error(`结点重数[${i}]=${String(mult)} 非法。`);
        }
        if (!Number.isFinite(knot)) {
            throw new Error(`结点值[${i}]=${String(knot)} 非法。`);
        }
        if (i > 0 && knot < knots[i - 1]) {
            throw new Error(`结点值必须非递减（第 ${i} 个 ${knot} < 前一个 ${knots[i - 1]}）。`);
        }
        for (let k = 0; k < mult; k++) out.push(knot);
    }
    return out;
}

/**
 * 构造次数为 degree 的 Bezier 曲线结点向量：首尾各重复 degree+1 次，取值分别为 0 和 1。
 * @param degree 曲线次数。
 */
export function buildBezierKnots(degree: number): number[] {
    const knots: number[] = [];
    for (let i = 0; i <= degree; i++) knots.push(0);
    for (let i = 0; i <= degree; i++) knots.push(1);
    return knots;
}

/**
 * 构造归一化到 [0, 1] 的夹紧准均匀结点向量。
 * @param controlPointCount 控制点数量。
 * @param degree 曲线次数。
 */
export function buildQuasiUniformKnots(controlPointCount: number, degree: number): number[] {
    const p = Math.min(degree, Math.max(0, controlPointCount - 1));
    const knots: number[] = [];
    for (let i = 0; i <= p; i++) knots.push(0);
    const spans = controlPointCount - p;
    for (let i = 1; i < spans; i++) knots.push(i / spans);
    for (let i = 0; i <= p; i++) knots.push(1);
    return knots;
}

/**
 * 构造开（未夹紧）均匀结点向量 t_i = i；B 样条基函数具有平移不变性。
 * @param controlPointCount 控制点数量。
 * @param degree 曲线次数。
 */
export function buildUniformKnots(controlPointCount: number, degree: number): number[] {
    const total = controlPointCount + degree + 1;
    const knots: number[] = new Array(total);
    for (let i = 0; i < total; i++) knots[i] = i;
    return knots;
}

/**
 * 将原始结点列表规范为可用的完整结点向量；对缺少一个结点值的闭合周期曲线，通过重复末结点补齐。无法构成有效向量时返回 null。
 * @param rawKnots 原始结点向量。
 * @param controlPointCount 控制点数量。
 * @param degree 曲线次数。
 * @param closed 曲线是否闭合（允许短周期形式）。
 */
export function normalizeKnotVector(
    rawKnots: readonly number[],
    controlPointCount: number,
    degree: number,
    closed: boolean
): number[] | null {
    const target = controlPointCount + degree + 1;
    if (rawKnots.length === target) return rawKnots.slice();
    if (rawKnots.length === target - 1 && closed) {
        const fixed = rawKnots.slice();
        fixed.push(fixed[fixed.length - 1]);
        return fixed;
    }
    return null;
}

/**
 * 用二分查找定位参数 u 所在的结点跨度索引（findSpan）。
 * @param controlPointCount 控制点数量。
 * @param degree 曲线次数。
 * @param u 待定位的参数值。
 * @param knots 完整结点向量。
 */
export function findSpan(controlPointCount: number, degree: number, u: number, knots: readonly number[]): number {
    const n = controlPointCount - 1;
    if (n < degree) return degree;
    const upper = knots[n + 1];
    const lower = knots[degree];
    if (u >= upper) return n;
    if (u <= lower) return degree;
    let low = degree;
    let high = n + 1;
    let mid = (low + high) >> 1;
    while (u < knots[mid] || u >= knots[mid + 1]) {
        if (u < knots[mid]) high = mid;
        else low = mid;
        mid = (low + high) >> 1;
        if (mid <= degree) return degree;
        if (mid >= n) return n;
    }
    return mid;
}

/**
 * 计算参数 u 处非零的 degree+1 个 B 样条基函数值，按 span-degree 到 span 的顺序返回。
 * @param span 由 findSpan 得到的结点跨度索引。
 * @param u 参数值。
 * @param degree 曲线次数。
 * @param knots 完整结点向量。
 */
export function basisFuns(span: number, u: number, degree: number, knots: readonly number[]): number[] {
    const N = new Array<number>(degree + 1).fill(0);
    N[0] = 1;
    if (degree === 0) return N;
    const left = new Array<number>(degree + 1).fill(0);
    const right = new Array<number>(degree + 1).fill(0);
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
 * 用 Piegl & Tiller 算法 A2.3（dersBasisFuns，n=1）计算参数 u 处非零 B 样条基函数的一阶导数，能正确处理重复结点与端点参数。
 * @param span 结点跨度索引。
 * @param u 参数值。
 * @param degree 曲线次数。
 * @param knots 完整结点向量。
 */
export function basisDerivs1(span: number, u: number, degree: number, knots: readonly number[]): number[] {
    const p = degree;
    const dN = new Array<number>(p + 1).fill(0);
    if (p === 0) return dN;
    const ndu: number[][] = Array.from({ length: p + 1 }, () => new Array<number>(p + 1).fill(0));
    const left = new Array<number>(p + 1).fill(0);
    const right = new Array<number>(p + 1).fill(0);
    ndu[0][0] = 1;
    for (let j = 1; j <= p; j++) {
        left[j] = u - knots[span + 1 - j];
        right[j] = knots[span + j] - u;
        let saved = 0;
        for (let r = 0; r < j; r++) {
            ndu[j][r] = right[r + 1] + left[j - r];
            const denom = ndu[j][r];
            const temp = denom !== 0 ? ndu[r][j - 1] / denom : 0;
            ndu[r][j] = saved + right[r + 1] * temp;
            saved = left[j - r] * temp;
        }
        ndu[j][j] = saved;
    }
    // n = 1 的导数行（算法 A2.3）。
    const k = 1;
    for (let r = 0; r <= p; r++) {
        let s1 = 0, s2 = 1;
        const a: number[][] = [new Array<number>(p + 1).fill(0), new Array<number>(p + 1).fill(0)];
        a[0][0] = 1;
        let d = 0;
        const rk = r - k;
        const pk = p - k;
        if (r >= k) {
            a[s2][0] = a[s1][0] / ndu[pk + 1][rk];
            d = a[s2][0] * ndu[rk][pk];
        }
        const j1 = rk >= -1 ? 1 : -rk;
        const j2 = r - 1 <= pk ? k - 1 : p - r;
        for (let j = j1; j <= j2; j++) {
            a[s2][j] = (a[s1][j] - a[s1][j - 1]) / ndu[pk + 1][rk + j];
            d += a[s2][j] * ndu[rk + j][pk];
        }
        if (r <= pk) {
            a[s2][k] = -a[s1][k - 1] / ndu[pk + 1][r];
            d += a[s2][k] * ndu[r][pk];
        }
        dN[r] = d * p;
    }
    return dN;
}

/**
 * 返回样条曲线的有效参数域 [knots[degree], knots[n+1]]；参数域退化时回退为 [lower, lower+1]。
 * @param curve 样条曲线数据。
 */
export function splineDomain(curve: SplineCurveData<AnyVec>): [number, number] {
    const p = curve.degree;
    const n = curve.controlPoints.length - 1;
    const lower = curve.knots[p];
    const upper = curve.knots[n + 1];
    return upper > lower ? [lower, upper] : [lower, lower + 1];
}

/**
 * 计算当前跨度下经权值加权的基函数值、权重和以及起始控制点索引，供有理与多项式样条共用。
 * @param curve 样条曲线数据。
 * @param span 结点跨度索引。
 * @param N 当前跨度下非零的基函数值。
 */
function homogeneousWeights(curve: SplineCurveData<AnyVec>, span: number, N: readonly number[]): { 
    /** 当前跨度内经权值加权的基函数值（长度 degree+1）。 */
    weights: number[]; 
    /** 有效权重之和，用于有理曲线的齐次归一化。 */
    wsum: number; 
    /** 当前跨度对应的首个控制点索引（span - degree）。 */
    start: number } {
    const p = curve.degree;
    const start = span - p;
    const effective: number[] = new Array(p + 1);
    let wsum = 0;
    for (let j = 0; j <= p; j++) {
        const w = curve.weights ? curve.weights[start + j] : 1;
        const value = N[j] * w;
        effective[j] = value;
        wsum += value;
    }
    return { weights: effective, wsum, start };
}

/**
 * 在参数 t 处求（可能为有理的）样条曲线上的点；超出参数域时先钳制到端点。
 * @param curve 样条曲线数据。
 * @param t 曲线参数。
 */
export function evaluateSplinePoint<T extends AnyVec>(curve: SplineCurveData<T>, t: number): T {
    const domain = splineDomain(curve);
    const u = clampNumber(t, domain[0], domain[1]);
    const span = findSpan(curve.controlPoints.length, curve.degree, u, curve.knots);
    const N = basisFuns(span, u, curve.degree, curve.knots);
    const { weights, wsum, start } = homogeneousWeights(curve, span, N);
    const dim = curve.controlPoints[0].length;
    const out = new Array<number>(dim).fill(0);
    if (Math.abs(wsum) > 0) {
        for (let j = 0; j <= curve.degree; j++) {
            const cp = curve.controlPoints[start + j];
            const w = weights[j] / wsum;
            for (let d = 0; d < dim; d++) out[d] += w * cp[d];
        }
    } else {
        const cp = curve.controlPoints[Math.min(start, curve.controlPoints.length - 1)];
        for (let d = 0; d < dim; d++) out[d] = cp[d];
    }
    return out as T;
}

/**
 * 求（可能为有理的）样条曲线在参数 t 处的点与一阶导数。
 * @param curve 样条曲线数据。
 * @param t 曲线参数。
 */
export function evaluateSplineWithDerivative<T extends AnyVec>(
    curve: SplineCurveData<T>,
    t: number
): { 
    /** 参数 t 处的曲线点。 */
    point: T; 
    /** 参数 t 处的一阶导数值。 */
    derivative: T } {
    const domain = splineDomain(curve);
    const u = clampNumber(t, domain[0], domain[1]);
    const span = findSpan(curve.controlPoints.length, curve.degree, u, curve.knots);
    const N = basisFuns(span, u, curve.degree, curve.knots);
    const dN = basisDerivs1(span, u, curve.degree, curve.knots);
    const dim = curve.controlPoints[0].length;
    const point = new Array<number>(dim).fill(0);
    const deriv = new Array<number>(dim).fill(0);
    let wsum = 0;
    let dwsum = 0;
    const A = new Array<number>(dim).fill(0);
    const dA = new Array<number>(dim).fill(0);
    const start = span - curve.degree;
    for (let j = 0; j <= curve.degree; j++) {
        const cp = curve.controlPoints[start + j];
        const w = curve.weights ? curve.weights[start + j] : 1;
        const nw = N[j] * w;
        const dnw = dN[j] * w;
        wsum += nw;
        dwsum += dnw;
        for (let d = 0; d < dim; d++) {
            A[d] += cp[d] * nw;
            dA[d] += cp[d] * dnw;
        }
    }
    if (Math.abs(wsum) <= 1e-30) {
        const cp = curve.controlPoints[Math.min(Math.max(start, 0), curve.controlPoints.length - 1)];
        return { point: cp.slice() as T, derivative: new Array<number>(dim).fill(0) as T };
    }
    for (let d = 0; d < dim; d++) {
        point[d] = A[d] / wsum;
        deriv[d] = (dA[d] - point[d] * dwsum) / wsum;
    }
    return { point: point as T, derivative: deriv as T };
}

/**
 * 由控制点及可选权重构造次数为 controlPoints.length - 1 的 Bezier 曲线数据；权重数量不匹配时按非有理曲线处理。
 * @param controlPoints 按顺序排列的控制点。
 * @param weights 可选的逐控制点权重，缺省表示非有理曲线。
 */
export function makeBezierCurveData<T extends AnyVec>(
    controlPoints: T[],
    weights: number[] | null = null
): SplineCurveData<T> {
    const degree = Math.max(0, controlPoints.length - 1);
    return {
        degree,
        controlPoints,
        weights: weights && weights.length === controlPoints.length ? weights : null,
        knots: buildBezierKnots(degree),
        closed: false
    };
}

export interface SplineSampleOptions {
    /** 绝对弦高偏差容差。 */
    tolerance?: number;
    /** 整个参数域内允许生成的线性段数量上限。 */
    maxSegments?: number;
    /** 自适应细分的最大递归深度。 */
    maxDepth?: number;
    /** 可选的逐采样回调未使用；采样结果按顺序返回点。 */
}

/**
 * 估算控制多边形在 2D/3D 下的对角线长度，作为自适应采样默认弦高容差的比例尺；退化时返回 1。
 * @param curve 样条曲线数据。
 */
function controlPolygonScale<T extends AnyVec>(curve: SplineCurveData<T>): number {
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    const first = curve.controlPoints[0];
    const dim = first.length;
    for (const cp of curve.controlPoints) {
        if (dim >= 2) {
            minX = Math.min(minX, cp[0]); maxX = Math.max(maxX, cp[0]);
            minY = Math.min(minY, cp[1]); maxY = Math.max(maxY, cp[1]);
        }
        if (dim >= 3) {
            minZ = Math.min(minZ, cp[2]); maxZ = Math.max(maxZ, cp[2]);
        }
    }
    if (dim < 2) return 1;
    const diag = Math.hypot(maxX - minX, maxY - minY, dim >= 3 ? maxZ - minZ : 0);
    return diag > 1e-12 ? diag : 1;
}

/**
 * 计算点 p 到线段 a→b 上按 ratio 线性插值位置（a + (b-a)·ratio）的欧氏距离。
 * @param p 待测点。
 * @param a 线段起点。
 * @param b 线段终点。
 * @param ratio 线段上的插值比例。
 */
function distancePointToSegment<T extends AnyVec>(p: T, a: T, b: T, ratio: number): number {
    let sum = 0;
    for (let d = 0; d < p.length; d++) {
        const target = a[d] + (b[d] - a[d]) * ratio;
        const diff = p[d] - target;
        sum += diff * diff;
    }
    return Math.sqrt(sum);
}

/**
 * 依据中点与四分点弦高偏差在 [t0, t1] 上自适应采样样条曲线，结果始终包含精确端点。
 * @param curve 样条曲线数据。
 * @param t0 起始参数。
 * @param t1 结束参数。
 * @param options 采样选项：弦高容差、最大线段数和最大递归深度。
 */
export function sampleSplineCurve<T extends AnyVec>(
    curve: SplineCurveData<T>,
    t0: number,
    t1: number,
    options: SplineSampleOptions = {}
): T[] {
    const maxSegments = Math.max(1, Math.floor(options.maxSegments ?? 256));
    const depthLimit = Math.max(0, Math.floor(options.maxDepth ?? Math.ceil(Math.log2(maxSegments)) + 1));
    const scale = controlPolygonScale(curve);
    const tolerance = options.tolerance ?? scale * 1e-3;
    const startPoint = evaluateSplinePoint(curve, t0);
    if (!(t1 > t0) || Math.abs(t1 - t0) <= 1e-14) return [startPoint];
    const out: T[] = [startPoint];
    let segmentsUsed = 0;

    const recurse =
        /**
         * 递归细分参数区间 [a, b]，当弦高偏差超过容差且未达限制时继续二分，否则输出右端点。
         * @param a 区间左端参数。
         * @param b 区间右端参数。
         * @param pa 左端点处的曲线点。
         * @param pb 右端点处的曲线点。
         * @param depth 当前递归深度。
         */
        (a: number, b: number, pa: T, pb: T, depth: number): void => {
        const m = a + (b - a) * 0.5;
        const q1 = a + (b - a) * 0.25;
        const q3 = a + (b - a) * 0.75;
        const pm = evaluateSplinePoint(curve, m);
        const pq1 = evaluateSplinePoint(curve, q1);
        const pq3 = evaluateSplinePoint(curve, q3);
        const deviation = Math.max(
            distancePointToSegment(pq1, pa, pb, 0.25),
            distancePointToSegment(pm, pa, pb, 0.5),
            distancePointToSegment(pq3, pa, pb, 0.75)
        );
        if (
            depth >= depthLimit ||
            segmentsUsed + 2 > maxSegments ||
            !(deviation > tolerance)
        ) {
            out.push(pb);
            segmentsUsed++;
            return;
        }
        recurse(a, m, pa, pm, depth + 1);
        recurse(m, b, pm, pb, depth + 1);
    };

    recurse(t0, t1, startPoint, evaluateSplinePoint(curve, t1), 0);
    return out;
}

/**
 * 通过粗网格搜索与黄金分割细化，求曲线上距 target 最近的参数及对应距离。
 * @param curve 样条曲线数据。
 * @param target 目标点坐标（与曲线公共维度比较）。
 * @param hint 可选的初始参数提示。
 */
export function nearestSplineParameter<T extends AnyVec>(
    curve: SplineCurveData<T>,
    target: readonly number[],
    hint?: number
): { 
    /** 最近点的曲线参数。 */
    t: number; 
    /** 目标点到最近曲线点的欧氏距离。 */
    distance: number } {
    const [a, b] = splineDomain(curve);
    const span = b - a;
    if (!(span > 0)) return { t: a, distance: Infinity };
    const dist2 =
        /**
         * 计算参数 t 对应曲线点到目标点（取两者公共维度）的平方距离。
         * @param t 曲线参数。
         */
        (t: number): number => {
        const p = evaluateSplinePoint(curve, t);
        let sum = 0;
        const dim = Math.min(p.length, target.length);
        for (let d = 0; d < dim; d++) {
            const diff = p[d] - target[d];
            sum += diff * diff;
        }
        return sum;
    };
    let bestT = clampNumber(hint ?? a, a, b);
    let bestVal = dist2(bestT);
    const grid = 64;
    for (let i = 0; i <= grid; i++) {
        const t = a + (span * i) / grid;
        const val = dist2(t);
        if (val < bestVal) {
            bestVal = val;
            bestT = t;
        }
    }
    // 在 bestT 附近区间内做黄金分割细化。
    let low = Math.max(a, bestT - span / grid);
    let high = Math.min(b, bestT + span / grid);
    const phi = (Math.sqrt(5) - 1) / 2;
    let c = high - phi * (high - low);
    let d = low + phi * (high - low);
    let fc = dist2(c);
    let fd = dist2(d);
    for (let iter = 0; iter < 32; iter++) {
        if (fc < fd) {
            high = d;
            d = c;
            fd = fc;
            c = high - phi * (high - low);
            fc = dist2(c);
        } else {
            low = c;
            c = d;
            fc = fd;
            d = low + phi * (high - low);
            fd = dist2(d);
        }
        if (high - low <= 1e-12 * Math.max(1, span)) break;
    }
    const t = clampNumber((low + high) * 0.5, a, b);
    const val = Math.min(bestVal, dist2(t));
    return { t: val <= bestVal ? t : bestT, distance: Math.sqrt(Math.max(0, val)) };
}

/**
 * 对任意参数化求值函数进行自适应弦高采样（支持 2D/3D 曲线），结果始终包含精确端点。
 * @param evaluate 将参数 t 映射为曲线点的求值函数。
 * @param t0 起始参数。
 * @param t1 结束参数。
 * @param scaleHint 用于默认容差的比例尺，通常取曲线包围盒对角线；非正值按 1 处理。
 * @param options 采样选项：弦高容差、最大线段数和最大递归深度。
 */
export function sampleEvaluatedCurve<T extends AnyVec>(
    evaluate: (t: number) => T,
    t0: number,
    t1: number,
    scaleHint: number,
    options: SplineSampleOptions = {}
): T[] {
    const maxSegments = Math.max(1, Math.floor(options.maxSegments ?? 256));
    const depthLimit = Math.max(0, Math.floor(options.maxDepth ?? Math.ceil(Math.log2(maxSegments)) + 1));
    const scale = scaleHint > 1e-12 ? scaleHint : 1;
    const tolerance = options.tolerance ?? scale * 1e-3;
    const first = evaluate(t0);
    if (!(t1 > t0) || Math.abs(t1 - t0) <= 1e-14) return [first];
    const last = evaluate(t1);
    const out: T[] = [first];
    let segmentsUsed = 0;
    const recurse =
        /**
         * 递归细分参数区间 [a, b]，当弦高偏差超过容差且未达限制时继续二分，否则输出右端点。
         * @param a 区间左端参数。
         * @param b 区间右端参数。
         * @param pa 左端点处的曲线点。
         * @param pb 右端点处的曲线点。
         * @param depth 当前递归深度。
         */
        (a: number, b: number, pa: T, pb: T, depth: number): void => {
        const m = a + (b - a) * 0.5;
        const q1 = a + (b - a) * 0.25;
        const q3 = a + (b - a) * 0.75;
        const pm = evaluate(m);
        const pq1 = evaluate(q1);
        const pq3 = evaluate(q3);
        const deviation = Math.max(
            distancePointToSegment(pq1, pa, pb, 0.25),
            distancePointToSegment(pm, pa, pb, 0.5),
            distancePointToSegment(pq3, pa, pb, 0.75)
        );
        if (depth >= depthLimit || segmentsUsed + 2 > maxSegments || !(deviation > tolerance)) {
            out.push(pb);
            segmentsUsed++;
            return;
        }
        recurse(a, m, pa, pm, depth + 1);
        recurse(m, b, pm, pb, depth + 1);
    };
    recurse(t0, t1, first, last, 0);
    return out;
}
