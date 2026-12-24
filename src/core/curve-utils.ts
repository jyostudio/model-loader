import { Bezier3, BSpline3, CatmullRomSpline3, QuadraticBezier3, Vector3, Vector4 } from "@jyostudio/math";
import type { Curve, Mesh, Surface } from "./model";
import { NurbsUtils } from "./nurbs-utils.js";

/**
 * 计算二项式系数 C(n, k)。
 * @param n 二项式的幂次。
 * @param k 选取的元素个数。
 * @returns 二项式系数；k 超出 [0, n] 范围时返回 0。
 */
function binomial(n: number, k: number): number {
    if (k < 0 || k > n) return 0;
    k = Math.min(k, n - k);
    let result = 1;
    for (let i = 1; i <= k; i++) result = result * (n - k + i) / i;
    return result;
}

/**
 * 计算 Bernstein 基函数值 B_i^d(t)。
 * @param degree Bernstein 基函数的次数。
 * @param t 参数值。
 * @returns 各基函数值，长度等于 degree + 1。
 */
function bernsteinValues(degree: number, t: number): number[] {
    const values: number[] = new Array(degree + 1);
    const oneMinus = 1 - t;
    for (let i = 0; i <= degree; i++) {
        values[i] = binomial(degree, i) * Math.pow(t, i) * Math.pow(oneMinus, degree - i);
    }
    return values;
}

/**
 * 计算 Bernstein 基函数及其一阶导数。
 * @param degree Bernstein 基函数的次数。
 * @param t 参数值。
 * @returns 各基函数值及其一阶导数。
 */
function bernsteinValuesAndDerivatives(degree: number, t: number): {
    /** 各控制点对应的 Bernstein 基函数值。 */
    values: number[];
    /** 各控制点对应的 Bernstein 基函数一阶导数。 */
    derivatives: number[]
} {
    const values = bernsteinValues(degree, t);
    const derivatives: number[] = new Array(degree + 1).fill(0);
    if (degree > 0) {
        const lower = bernsteinValues(degree - 1, t);
        for (let i = 0; i <= degree; i++) {
            const prev = i > 0 ? lower[i - 1] : 0;
            const curr = i < degree ? lower[i] : 0;
            derivatives[i] = degree * (prev - curr);
        }
    }
    return { values, derivatives };
}

/**
 * 计算单段均匀 B 样条的 Cox-de Boor 基函数（控制点数量 = degree + 1）。
 * @param degree B 样条次数。
 * @param t 单段内的参数值，范围为 0 到 1。
 * @returns 该段各控制点对应的基函数值及一阶导数。
 */
function bsplineSegmentBasis(degree: number, t: number): {
    /** 各控制点对应的基函数值。 */
    values: number[];
    /** 各控制点对应的基函数一阶导数。 */
    derivatives: number[]
} {
    const count = degree + 1;
    const knots: number[] = [];
    for (let i = 0; i <= 2 * degree + 1; i++) knots.push(i);
    const u = degree + t;
    const basisValues =
        /**
         * 用 Cox-de Boor 递推计算指定次数下的全部基函数值。
         * @param p 当前递推次数。
         * @param uu 当前求值的参数值。
         * @returns 每个控制点对应的基函数值数组。
         */
    (p: number, uu: number): number[] => {
        const n = count;
        const values: number[] = new Array(n).fill(0);
        if (p === 0) {
            for (let i = 0; i < n; i++) {
                values[i] = knots[i] <= uu && uu < knots[i + 1] ? 1 : 0;
            }
            return values;
        }
        const left = basisValues(p - 1, uu);
        const result: number[] = new Array(n).fill(0);
        for (let i = 0; i < n; i++) {
            const denom1 = knots[i + p] - knots[i];
            const denom2 = knots[i + p + 1] - knots[i + 1];
            const term1 = denom1 !== 0 ? (uu - knots[i]) / denom1 * left[i] : 0;
            const term2 = denom2 !== 0 ? (knots[i + p + 1] - uu) / denom2 * (i + 1 < n ? left[i + 1] : 0) : 0;
            result[i] = term1 + term2;
        }
        return result;
    };
    const values = basisValues(degree, u);
    // 使用一阶导数的 Cox-de Boor 递推：N'_{i,p} = p/(U_{i+p}-U_i) N_{i,p-1} - p/(U_{i+p+1}-U_{i+1}) N_{i+1,p-1}
    const derivatives: number[] = new Array(count).fill(0);
    if (degree > 0) {
        const lower = basisValues(degree - 1, u);
        for (let i = 0; i < count; i++) {
            const d1 = knots[i + degree] - knots[i];
            const d2 = knots[i + degree + 1] - knots[i + 1];
            const term1 = d1 !== 0 ? degree / d1 * lower[i] : 0;
            const term2 = d2 !== 0 && i + 1 < count ? degree / d2 * lower[i + 1] : 0;
            derivatives[i] = term1 - term2;
        }
    }
    return { values, derivatives };
}

/**
 * 根据提供的基矩阵（长度 n*n）或默认 Bernstein/B 样条计算权重。
 * @param degree 次数。
 * @param basis 自定义基矩阵；为空时按 type 选择默认基。
 * @param t 参数。
 * @param type 曲线/曲面类型（bezier/bspline）。
 * @returns 权重与导数。
 */
function basisValuesAndDerivatives(degree: number, basis: number[] | undefined, t: number, type: string): {
    /** 各控制点对应的基函数值。 */
    values: number[];
    /** 各控制点对应的基函数一阶导数。 */
    derivatives: number[]
} {
    const n = degree + 1;
    const lowerType = type.toLowerCase();
    if (basis && basis.length === n * n) {
        const values = new Array(n).fill(0);
        const derivatives = new Array(n).fill(0);
        const T: number[] = new Array(n);
        const dT: number[] = new Array(n);
        for (let k = 0; k < n; k++) {
            const power = degree - k;
            T[k] = Math.pow(t, power);
            dT[k] = power > 0 ? power * Math.pow(t, power - 1) : 0;
        }
        for (let col = 0; col < n; col++) {
            let value = 0;
            let derivative = 0;
            for (let row = 0; row < n; row++) {
                const coeff = basis[row * n + col];
                value += T[row] * coeff;
                derivative += dT[row] * coeff;
            }
            values[col] = value;
            derivatives[col] = derivative;
        }
        return { values, derivatives };
    }
    if (lowerType.includes("bspline")) {
        return bsplineSegmentBasis(degree, t);
    }
    return bernsteinValuesAndDerivatives(degree, t);
}

/**
 * 将 Vector4 控制点转为 Vector3（忽略权重，用于非有理数学样条快速路径）。
 * @param points 四维齐次控制点数组。
 * @returns 仅保留 x、y、z 分量的三维控制点数组。
 */
function toVector3Points(points: Vector4[]): Vector3[] {
    return points.map(p => new Vector3(p.x, p.y, p.z));
}

/**
 * 判断控制点是否全为非有理权重（w 约为 1）。
 * @param points 四维齐次控制点数组。
 * @returns 所有控制点的 w 都在 1 的容差范围内时返回 `true`。
 */
function isNonRational(points: Vector4[]): boolean {
    return points.every(p => Math.abs(p.w - 1) <= 1e-9);
}

/**
 * 均匀 B 样条的有理 de Boor 求值（非有理时通常由 `@jyostudio/math` 的 `BSpline3` 处理）。
 * @param controlPoints 带权重的四维控制点数组。
 * @param degree B 样条次数。
 * @param steps 曲线采样区间数。
 * @returns 从起点到终点均匀采样的曲线点（包含两端）。
 */
function sampleRationalUniformBSpline(controlPoints: Vector4[], degree: number, steps: number): Vector4[] {
    const n = controlPoints.length;
    if (n <= degree) return [];
    const knots = Array.from({ length: n + degree + 1 }, (_, i) => i);
    const uStart = knots[degree];
    const uEnd = knots[n];
    const findSpan =
        /**
         * 在均匀结点向量中查找包含参数 u 的区间索引。
         * @param u 参数值。
         * @returns 包含该参数的结点区间索引。
         */
    (u: number): number => {
        const nKnot = knots.length - degree - 1;
        if (u >= knots[nKnot]) return nKnot - 1;
        if (u <= knots[degree]) return degree;
        let low = degree, high = nKnot, mid = Math.floor((low + high) / 2);
        while (u < knots[mid] || u >= knots[mid + 1]) {
            if (u < knots[mid]) high = mid; else low = mid;
            mid = Math.floor((low + high) / 2);
        }
        return mid;
    };
    const deBoor =
        /**
         * 对均匀结点执行一次有理 de Boor 递推，并做透视除法。
         * @param u 参数值。
         * @param i 包含参数 u 的区间索引。
         * @returns 曲线上的点；齐次权重接近零时返回 (0, 0, 0, 1)。
         */
    (u: number, i: number): Vector4 => {
        const d: {
            /** 齐次 X 分量。 */
            x: number;
            /** 齐次 Y 分量。 */
            y: number;
            /** 齐次 Z 分量。 */
            z: number;
            /** 齐次权重分量。 */
            w: number
        }[] = [];
        for (let j = 0; j <= degree; j++) {
            const idx = i - degree + j;
            const cp = controlPoints[Math.min(n - 1, Math.max(0, idx))];
            d[j] = { x: cp.x * cp.w, y: cp.y * cp.w, z: cp.z * cp.w, w: cp.w };
        }
        for (let r = 1; r <= degree; r++) {
            for (let j = degree; j >= r; j--) {
                const denom = knots[i + j - r + 1] - knots[i - degree + j];
                const alpha = denom !== 0 ? (u - knots[i - degree + j]) / denom : 0;
                const a = d[j - 1], b = d[j];
                d[j] = {
                    x: (1 - alpha) * a.x + alpha * b.x,
                    y: (1 - alpha) * a.y + alpha * b.y,
                    z: (1 - alpha) * a.z + alpha * b.z,
                    w: (1 - alpha) * a.w + alpha * b.w
                };
            }
        }
        const out = d[degree];
        if (!out || Math.abs(out.w) < 1e-15) return new Vector4(0, 0, 0, 1);
        return new Vector4(out.x / out.w, out.y / out.w, out.z / out.w, 1);
    };
    const sampled: Vector4[] = [];
    for (let i = 0; i <= steps; i++) {
        const u = uStart + (uEnd - uStart) * (i / steps);
        sampled.push(deBoor(u, findSpan(u)));
    }
    return sampled;
}

/**
 * 曲线/曲面处理工具类。
 * 提供基矩阵、曲线/曲面评估与镶嵌。通用数学求值优先使用 `@jyostudio/math` 的样条实现，
 * 仅在需要自定义基矩阵/有理权重时使用通用矩阵/齐次求值路径。
 * @class
 */
export class CurveUtils {
    /** 默认曲线采样步数（可由调用方调整）。 */
    public static defaultCurveSteps = 16;
    /** 默认曲面每方向采样步数（可由调用方调整）。 */
    public static defaultSurfaceSteps = 10;
    /**
     * 获取 Bernstein（Bezier）基矩阵，支持任意次数。
     * @param degree 曲线的次数。
     * @returns n×n 基矩阵（n = degree + 1，行为 t 的降幂系数）。
     */
    public static getBezierBasis(degree: number): number[] {
        if (!Number.isInteger(degree) || degree < 1) return [];
        const n = degree + 1;
        const matrix = new Array<number>(n * n).fill(0);
        for (let i = 0; i <= degree; i++) {
            for (let k = i; k <= degree; k++) {
                const row = degree - k;
                matrix[row * n + i] = binomial(degree, k) * binomial(k, i) * ((k - i) % 2 === 0 ? 1 : -1);
            }
        }
        return matrix;
    }

    /**
     * 获取均匀 B 样条基矩阵（支持 1-3 次；更高次数由 Cox-de Boor 求值路径处理）。
     * @param degree 曲线的次数。
     * @returns n×n 基矩阵。
     */
    public static getBSplineBasis(degree: number): number[] {
        if (degree === 1) {
            return [-1, 1, 1, 0];
        }
        if (degree === 2) {
            return [
                0.5, -1, 0.5,
                -1, 1, 0,
                0.5, 0.5, 0
            ];
        }
        if (degree === 3) {
            return [
                -1 / 6, 3 / 6, -3 / 6, 1 / 6,
                3 / 6, -6 / 6, 3 / 6, 0,
                -3 / 6, 0, 3 / 6, 0,
                1 / 6, 4 / 6, 1 / 6, 0
            ];
        }
        return [];
    }

    /**
     * 评估曲线上的点。
     * @param t 参数值，范围 [0, 1]。
     * @param degree 曲线的度数。
     * @param basis 曲线的基矩阵（为空时按 Bezier/Bernstein 默认基处理）。
     * @param controlPoints 控制点数组（x、y、z、w）。
     * @returns 评估得到的点。
     */
    public static evaluateCurvePoint(t: number, degree: number, basis: number[], controlPoints: Vector4[]): Vector4 {
        if (degree < 1 || controlPoints.length === 0) return new Vector4(0, 0, 0, 1.0);
        const n = Math.min(degree + 1, controlPoints.length);
        let values: number[];
        if (basis && basis.length === (degree + 1) * (degree + 1)) {
            values = basisValuesAndDerivatives(degree, basis, t, "").values;
        } else if (degree === 3 && isNonRational(controlPoints) && controlPoints.length >= 4) {
            const p = new Bezier3(
                new Vector3(controlPoints[0].x, controlPoints[0].y, controlPoints[0].z),
                new Vector3(controlPoints[1].x, controlPoints[1].y, controlPoints[1].z),
                new Vector3(controlPoints[2].x, controlPoints[2].y, controlPoints[2].z),
                new Vector3(controlPoints[3].x, controlPoints[3].y, controlPoints[3].z)
            );
            const v = p.evaluate(t);
            return new Vector4(v.x, v.y, v.z, 1);
        } else if (degree === 2 && isNonRational(controlPoints) && controlPoints.length >= 3) {
            const p = new QuadraticBezier3(
                new Vector3(controlPoints[0].x, controlPoints[0].y, controlPoints[0].z),
                new Vector3(controlPoints[1].x, controlPoints[1].y, controlPoints[1].z),
                new Vector3(controlPoints[2].x, controlPoints[2].y, controlPoints[2].z)
            );
            const v = p.evaluate(t);
            return new Vector4(v.x, v.y, v.z, 1);
        } else {
            values = bernsteinValues(degree, t);
        }

        let x = 0, y = 0, z = 0, w = 0;
        for (let i = 0; i < n; i++) {
            const cp = controlPoints[i];
            const bw = values[i] ?? 0;
            const cpW = cp.w;
            x += bw * cp.x * cpW;
            y += bw * cp.y * cpW;
            z += bw * cp.z * cpW;
            w += bw * cpW;
        }
        if (Math.abs(w) < 1e-15) return new Vector4(0, 0, 0, 1.0);
        if (Math.abs(w - 1.0) > 1e-6) return new Vector4(x / w, y / w, z / w, 1.0);
        return new Vector4(x, y, z, 1.0);
    }

    /**
     * 计算曲面参数点及其法线（含齐次权重商法则）。
     * @param u U 参数值，范围为 0 到 1。
     * @param v V 参数值，范围为 0 到 1。
     * @param degU U 方向的次数。
     * @param degV V 方向的次数。
     * @param basisU U 方向的基矩阵；为空时使用默认基。
     * @param basisV V 方向的基矩阵；为空时使用默认基。
     * @param controlPoints 以 [v][u] 排列的带权重控制点。
     * @param type 曲面类型标识（bezier/bspline），用于选择默认基函数。
     * @returns 曲面的齐次归一化点及其单位法线。
     */
    private static evaluateSurface(u: number, v: number, degU: number, degV: number, basisU: number[], basisV: number[], controlPoints: Vector4[][], type: string): {
        /** 评估得到的曲面点（透视除法后 w 为 1）。 */
        point: Vector4;
        /** 评估得到的单位法线；参数化退化时回退为 (0, 1, 0)。 */
        normal: Vector3
    } {
        const nU = degU + 1;
        const nV = degV + 1;
        const bu = basisValuesAndDerivatives(degU, basisU, u, type);
        const bv = basisValuesAndDerivatives(degV, basisV, v, type);
        let nx = 0, ny = 0, nz = 0, w = 0;
        let nux = 0, nuy = 0, nuz = 0, wu = 0;
        let nvx = 0, nvy = 0, nvz = 0, wv = 0;

        for (let j = 0; j < nV; j++) {
            const row = controlPoints[j] || [];
            for (let i = 0; i < nU; i++) {
                const cp = row[i];
                if (!cp) continue;
                const buV = bu.values[i] ?? 0;
                const bvV = bv.values[j] ?? 0;
                const buD = bu.derivatives[i] ?? 0;
                const bvD = bv.derivatives[j] ?? 0;
                const weight = buV * bvV * cp.w;
                nx += weight * cp.x;
                ny += weight * cp.y;
                nz += weight * cp.z;
                w += weight;
                const wuTerm = buD * bvV * cp.w;
                nux += wuTerm * cp.x;
                nuy += wuTerm * cp.y;
                nuz += wuTerm * cp.z;
                wu += wuTerm;
                const wvTerm = buV * bvD * cp.w;
                nvx += wvTerm * cp.x;
                nvy += wvTerm * cp.y;
                nvz += wvTerm * cp.z;
                wv += wvTerm;
            }
        }

        if (Math.abs(w) < 1e-15) {
            return { point: new Vector4(0, 0, 0, 1), normal: new Vector3(0, 1, 0) };
        }
        const px = nx / w, py = ny / w, pz = nz / w;
        const dux = (nux - px * wu) / w;
        const duy = (nuy - py * wu) / w;
        const duz = (nuz - pz * wu) / w;
        const dvx = (nvx - px * wv) / w;
        const dvy = (nvy - py * wv) / w;
        const dvz = (nvz - pz * wv) / w;

        const du = new Vector3(dux, duy, duz);
        const dv = new Vector3(dvx, dvy, dvz);
        const normal = new Vector3(0, 1, 0);
        Vector3.cross(du, dv, normal);
        if (Vector3.isZero(normal, 1e-15)) {
            // 退化参数化：尝试退回到平面法线 (0,1,0) 的稳定正交方向。
            normal.x = 0; normal.y = 1; normal.z = 0;
        } else {
            Vector3.normalizeSafe(normal, undefined, normal);
        }
        return { point: new Vector4(px, py, pz, 1), normal };
    }

    /**
     * 评估曲面上的点。
     * @param u U 参数值，范围 [0, 1]。
     * @param v V 参数值，范围 [0, 1]。
     * @param degU U 方向的度数。
     * @param degV V 方向的度数。
     * @param basisU U 方向的基矩阵。
     * @param basisV V 方向的基矩阵。
     * @param controlPoints 控制点二维数组（[v][u]）。
     * @returns 评估得到的点。
     */
    public static evaluateSurfacePoint(u: number, v: number, degU: number, degV: number, basisU: number[], basisV: number[], controlPoints: Vector4[][]): Vector4 {
        return this.evaluateSurface(u, v, degU, degV, basisU, basisV, controlPoints, "").point;
    }

    /**
     * 评估曲面上的法线。
     * @param u U 参数值，范围 [0, 1]。
     * @param v V 参数值，范围 [0, 1]。
     * @param degU U 方向的度数。
     * @param degV V 方向的度数。
     * @param basisU U 方向的基矩阵。
     * @param basisV V 方向的基矩阵。
     * @param controlPoints 控制点二维数组（[v][u]）。
     * @returns 评估得到的单位法线。
     */
    public static evaluateSurfaceNormal(u: number, v: number, degU: number, degV: number, basisU: number[], basisV: number[], controlPoints: Vector4[][]): Vector3 {
        return this.evaluateSurface(u, v, degU, degV, basisU, basisV, controlPoints, "").normal;
    }

    /**
     * 向网格添加一条折线（顶点为 Vector4）。
     * @param mesh 接收顶点和线段的网格。
     * @param points 按顺序构成折线的点；为空时直接返回。
     */
    private static appendPolyline(mesh: any, points: Vector4[]): void {
        if (points.length === 0) return;
        let prevIdx = -1;
        for (const pt of points) {
            mesh.vertices.push(pt);
            const newIdx = mesh.vertices.length - 1;
            if (prevIdx !== -1) mesh.lines.push([prevIdx, newIdx]);
            prevIdx = newIdx;
        }
    }

    /**
     * 曲线镶嵌处理。
     * @param mesh 网格对象。
     */
    public static tessellateCurves(mesh: any): void {
        for (const curve of mesh.curves as Curve[]) {
            const degree = Math.max(1, Math.floor(curve.degree || 3));
            const indices = curve.vertexIndices || [];
            if (indices.length < degree + 1) continue;
            const cps: Vector4[] = indices.map((idx: number) => mesh.vertices[idx]).filter(Boolean);
            if (cps.length < degree + 1) continue;
            const type = (curve.type || "").toLowerCase();
            const hasBasis = !!(curve.basisMatrix && curve.basisMatrix.length === (degree + 1) * (degree + 1));
            const basis = hasBasis ? curve.basisMatrix! : (type.includes("bezier") ? this.getBezierBasis(degree) : type.includes("bspline") ? this.getBSplineBasis(degree) : []);
            const steps = Math.max(8, curve.step && curve.step > 1 ? Math.floor(curve.step) : this.defaultCurveSteps);
            const samples = steps + 1;

            if (type.includes("bspline") && !hasBasis) {
                if (isNonRational(cps)) {
                    const spline = new BSpline3(
                        cps.map(p => new Vector3(p.x, p.y, p.z)),
                        degree,
                        Array.from({ length: cps.length + degree + 1 }, (_, i) => i)
                    );
                    const totalSteps = Math.max(steps, (cps.length - degree) * steps);
                    const pts: Vector4[] = [];
                    for (let s = 0; s <= totalSteps; s++) {
                        const p = spline.evaluate(s / totalSteps);
                        pts.push(new Vector4(p.x, p.y, p.z, 1));
                    }
                    this.appendPolyline(mesh, pts);
                } else {
                    this.appendPolyline(mesh, sampleRationalUniformBSpline(cps, degree, Math.max(steps, (cps.length - degree) * steps)));
                }
                continue;
            }

            if (type.includes("cardinal") && !hasBasis && isNonRational(cps)) {
                const spline = new CatmullRomSpline3(cps.map(p => new Vector3(p.x, p.y, p.z)));
                const totalSteps = Math.max(steps, Math.max(1, cps.length - 1) * steps);
                const pts: Vector4[] = [];
                for (let s = 0; s <= totalSteps; s++) {
                    const p = spline.evaluate(s / totalSteps);
                    pts.push(new Vector4(p.x, p.y, p.z, 1));
                }
                this.appendPolyline(mesh, pts);
                continue;
            }

            const stride = type.includes("bezier") && !hasBasis ? degree : 1;
            for (let i = 0; i + degree < cps.length; i += stride) {
                const window = cps.slice(i, i + degree + 1);
                if (window.length < degree + 1) break;
                let pts: Vector4[] | undefined;
                if (!hasBasis && type.includes("bezier")) {
                    if (degree === 3 && isNonRational(window)) {
                        const bezier = new Bezier3(
                            new Vector3(window[0].x, window[0].y, window[0].z),
                            new Vector3(window[1].x, window[1].y, window[1].z),
                            new Vector3(window[2].x, window[2].y, window[2].z),
                            new Vector3(window[3].x, window[3].y, window[3].z)
                        );
                        pts = [];
                        for (let s = 0; s < samples; s++) {
                            const p = bezier.evaluate(s / steps);
                            pts.push(new Vector4(p.x, p.y, p.z, 1));
                        }
                    } else if (degree === 2 && isNonRational(window)) {
                        const bezier = new QuadraticBezier3(
                            new Vector3(window[0].x, window[0].y, window[0].z),
                            new Vector3(window[1].x, window[1].y, window[1].z),
                            new Vector3(window[2].x, window[2].y, window[2].z)
                        );
                        pts = [];
                        for (let s = 0; s < samples; s++) {
                            const p = bezier.evaluate(s / steps);
                            pts.push(new Vector4(p.x, p.y, p.z, 1));
                        }
                    } else if (degree === 1 && isNonRational(window)) {
                        const a = window[0], b = window[1];
                        pts = [];
                        for (let s = 0; s < samples; s++) {
                            const t = s / steps;
                            pts.push(new Vector4(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, a.z + (b.z - a.z) * t, 1));
                        }
                    }
                }
                if (!pts) {
                    pts = [];
                    for (let s = 0; s < samples; s++) {
                        pts.push(this.evaluateCurvePoint(s / steps, degree, basis, window));
                    }
                }
                // 每个窗口单独成线；保留原有行为（不跨段额外连线）。
                this.appendPolyline(mesh, pts);
            }
        }
    }

    /**
     * 将曲面 trim/hole 的 curves2D 循环展开为参数空间多边形。
     * @param mesh 提供 `parameterVertices` 与 `curves2D` 的网格。
     * @param loops 由二维曲线索引组成的 trim 或 hole 循环列表。
     * @returns 参数空间多边形数组；只保留至少有三个顶点的循环。
     */
    private static buildParameterLoops(mesh: any, loops: number[][] | undefined): {
        /** 多边形顶点的 U 坐标。 */
        x: number;
        /** 多边形顶点的 V 坐标。 */
        y: number
    }[][] {
        if (!loops || loops.length === 0) return [];
        const result: {
            /** 多边形顶点的 U 坐标。 */
            x: number;
            /** 多边形顶点的 V 坐标。 */
            y: number
        }[][] = [];
        const pv = mesh.parameterVertices || [];
        const curves2D = mesh.curves2D || [];
        for (const loop of loops) {
            const polygon: {
                /** 多边形顶点的 U 坐标。 */
                x: number;
                /** 多边形顶点的 V 坐标。 */
                y: number
            }[] = [];
            for (const curveIndex of loop) {
                const curve = curves2D[curveIndex];
                if (!curve) continue;
                const degree = Math.max(1, Math.floor(curve.degree || 3));
                const type = (curve.type || "").toLowerCase();
                const cps = (curve.parameterVertexIndices || []).map((idx: number) => pv[idx]).filter(Boolean)
                    .map((v: any) => new Vector4(v.x, v.y, 0, 1));
                if (cps.length === 0) continue;
                const steps = Math.max(4, curve.step && curve.step > 1 ? Math.floor(curve.step) : 8);
                if (type.includes("bspline") && !curve.basisMatrix) {
                    const sampled = NurbsUtils.sampleCurve(cps.map((c: Vector4) => ({ x: c.x, y: c.y, z: 0, w: 1 })), curve.parameters || [], degree, steps, "Open");
                    for (const s of sampled) polygon.push({ x: s.pos.x, y: s.pos.y });
                } else {
                    const basis = curve.basisMatrix && curve.basisMatrix.length === (degree + 1) * (degree + 1)
                        ? curve.basisMatrix
                        : (type.includes("bspline") ? this.getBSplineBasis(degree) : this.getBezierBasis(degree));
                    const stride = type.includes("bezier") && !curve.basisMatrix ? degree : 1;
                    const segSteps = Math.max(2, Math.floor(steps / Math.max(1, cps.length)));
                    for (let i = 0; i + degree < cps.length; i += stride) {
                        const window = cps.slice(i, i + degree + 1);
                        for (let s = 0; s <= segSteps; s++) {
                            const pt = this.evaluateCurvePoint(s / segSteps, degree, basis, window);
                            polygon.push({ x: pt.x, y: pt.y });
                        }
                    }
                }
            }
            if (polygon.length >= 3) result.push(polygon);
        }
        return result;
    }

    /**
     * 二维射线法判断点是否在多边形内（参数空间）。
     * @param x 待测点的 X 坐标。
     * @param y 待测点的 Y 坐标。
     * @param polygon 按顺序排列的多边形顶点。
     * @returns 点位于多边形内部时返回 `true`。
     */
    private static pointInPolygon(x: number, y: number, polygon: {
        /** 多边形顶点的 X 坐标。 */
        x: number;
        /** 多边形顶点的 Y 坐标。 */
        y: number
    }[]): boolean {
        let inside = false;
        for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
            const xi = polygon[i].x, yi = polygon[i].y;
            const xj = polygon[j].x, yj = polygon[j].y;
            if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) {
                inside = !inside;
            }
        }
        return inside;
    }

    /**
     * 用鞋带公式计算二维多边形的有符号面积。
     * @param poly 按顺序排列的多边形顶点。
     * @returns 有符号面积；逆时针绕序为正，顺时针绕序为负。
     */
    private static polygonArea2(poly: {
        /** 多边形顶点的 X 坐标。 */
        x: number;
        /** 多边形顶点的 Y 坐标。 */
        y: number
    }[]): number {
        let a = 0;
        for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
            a += poly[j].x * poly[i].y - poly[i].x * poly[j].y;
        }
        return a * 0.5;
    }

    /**
     * 清理二维多边形：移除近似重合的相邻顶点，并去掉与首点重合的末点。
     * @param poly 原始多边形顶点，不会被修改。
     * @returns 清理后的顶点数组。
     */
    private static clean2DPolygon(poly: {
        /** 多边形顶点的 X 坐标。 */
        x: number;
        /** 多边形顶点的 Y 坐标。 */
        y: number
    }[]): {
        /** 清理后多边形的 X 坐标。 */
        x: number;
        /** 清理后多边形的 Y 坐标。 */
        y: number
    }[] {
        const out: {
            /** 多边形顶点的 X 坐标。 */
            x: number;
            /** 多边形顶点的 Y 坐标。 */
            y: number
        }[] = [];
        for (const p of poly) {
            const prev = out[out.length - 1];
            if (!prev || Math.abs(prev.x - p.x) > 1e-12 || Math.abs(prev.y - p.y) > 1e-12) out.push({ x: p.x, y: p.y });
        }
        if (out.length > 1) {
            const first = out[0], last = out[out.length - 1];
            if (Math.abs(first.x - last.x) <= 1e-12 && Math.abs(first.y - last.y) <= 1e-12) out.pop();
        }
        return out;
    }

    /**
     * 用一条有向直线对二维多边形执行单侧裁剪。
     * @param poly 待裁剪的多边形顶点。
     * @param a 裁剪直线起点的 X、Y 坐标。
     * @param b 裁剪直线终点的 X、Y 坐标。
     * @param keepInside 为 `true` 时保留直线 a→b 左侧，为 `false` 时保留右侧。
     * @returns 裁剪后的多边形顶点。
     */
    private static clipHalfPlane(poly: {
        /** 多边形顶点的 X 坐标。 */
        x: number;
        /** 多边形顶点的 Y 坐标。 */
        y: number
    }[], a: {
        /** 裁剪直线起点的 X 坐标。 */
        x: number;
        /** 裁剪直线起点的 Y 坐标。 */
        y: number
    }, b: {
        /** 裁剪直线终点的 X 坐标。 */
        x: number;
        /** 裁剪直线终点的 Y 坐标。 */
        y: number
    }, keepInside: boolean): {
        /** 裁剪后顶点的 X 坐标。 */
        x: number;
        /** 裁剪后顶点的 Y 坐标。 */
        y: number
    }[] {
        if (poly.length === 0) return [];
        const sign = keepInside ? 1 : -1;
        const dx = b.x - a.x, dy = b.y - a.y;
        const side =
            /**
             * 计算点位于有向裁剪直线哪一侧的带符号测试值。
             * @param p 待判断的二维点。
             * @returns 按保留侧取正号后的叉积值；非负表示位于保留侧。
             */
        (p: {
            /** 待判断点的 X 坐标。 */
            x: number;
            /** 待判断点的 Y 坐标。 */
            y: number
        }): number => sign * (dx * (p.y - a.y) - dy * (p.x - a.x));
        const out: {
            /** 裁剪后顶点的 X 坐标。 */
            x: number;
            /** 裁剪后顶点的 Y 坐标。 */
            y: number
        }[] = [];
        let prev = poly[poly.length - 1];
        let prevSide = side(prev);
        for (const cur of poly) {
            const curSide = side(cur);
            const prevIn = prevSide >= -1e-10;
            const curIn = curSide >= -1e-10;
            if (curIn !== prevIn) {
                const denom = prevSide - curSide;
                const t = Math.abs(denom) > 1e-30 ? prevSide / denom : 0;
                out.push({ x: prev.x + (cur.x - prev.x) * t, y: prev.y + (cur.y - prev.y) * t });
            }
            if (curIn) out.push({ x: cur.x, y: cur.y });
            prev = cur; prevSide = curSide;
        }
        return this.clean2DPolygon(out);
    }

    /**
     * 用 Sutherland–Hodgman 逐边裁剪求两个凸多边形的交集。
     * @param subject 待裁剪的多边形顶点。
     * @param clip 用作裁剪边界的凸多边形顶点。
     * @returns 交集多边形顶点；无交集时返回空数组。
     */
    private static intersectConvex2D(subject: {
        /** 待裁剪多边形顶点的 X 坐标。 */
        x: number;
        /** 待裁剪多边形顶点的 Y 坐标。 */
        y: number
    }[], clip: {
        /** 裁剪多边形顶点的 X 坐标。 */
        x: number;
        /** 裁剪多边形顶点的 Y 坐标。 */
        y: number
    }[]): {
        /** 交集多边形顶点的 X 坐标。 */
        x: number;
        /** 交集多边形顶点的 Y 坐标。 */
        y: number
    }[] {
        let out = this.clean2DPolygon(subject);
        for (let i = 0; i < clip.length && out.length > 0; i++) {
            out = this.clipHalfPlane(out, clip[i], clip[(i + 1) % clip.length], true);
        }
        return out;
    }

    /**
     * 依次用凸孔洞的各条边裁剪多边形，收集孔洞之外仍保留的片段。
     * @param poly 原始多边形顶点。
     * @param hole 要减去的凸孔洞顶点。
     * @returns 孔洞外部的多边形片段；片段间可能重叠于裁剪边界。
     */
    private static subtractConvex2D(poly: {
        /** 多边形顶点的 X 坐标。 */
        x: number;
        /** 多边形顶点的 Y 坐标。 */
        y: number
    }[], hole: {
        /** 凸孔洞顶点的 X 坐标。 */
        x: number;
        /** 凸孔洞顶点的 Y 坐标。 */
        y: number
    }[]): {
        /** 剩余片段顶点的 X 坐标。 */
        x: number;
        /** 剩余片段顶点的 Y 坐标。 */
        y: number
    }[][] {
        let remaining: {
            /** 待继续裁剪片段顶点的 X 坐标。 */
            x: number;
            /** 待继续裁剪片段顶点的 Y 坐标。 */
            y: number
        }[][] = [poly];
        const outsidePieces: {
            /** 已确定位于孔洞外片段顶点的 X 坐标。 */
            x: number;
            /** 已确定位于孔洞外片段顶点的 Y 坐标。 */
            y: number
        }[][] = [];
        for (let i = 0; i < hole.length && remaining.length > 0; i++) {
            const a = hole[i], b = hole[(i + 1) % hole.length];
            const nextRemaining: {
                /** 仍待后续边裁剪片段顶点的 X 坐标。 */
                x: number;
                /** 仍待后续边裁剪片段顶点的 Y 坐标。 */
                y: number
            }[][] = [];
            for (const piece of remaining) {
                const outside = this.clipHalfPlane(piece, a, b, false);
                if (outside.length >= 3 && Math.abs(this.polygonArea2(outside)) > 1e-12) outsidePieces.push(outside);
                const inside = this.clipHalfPlane(piece, a, b, true);
                if (inside.length >= 3 && Math.abs(this.polygonArea2(inside)) > 1e-12) nextRemaining.push(inside);
            }
            remaining = nextRemaining;
        }
        return outsidePieces;
    }

    /**
     * 将简单多边形耳切为逆时针三角形（参数空间）。
     * @param poly 按顺序排列的二维多边形顶点。
     * @returns 由三个二维顶点组成的三角形数组；输入不足三个顶点时返回空数组。
     */
    public static triangulate2D(poly: {
        /** 多边形顶点的 X 坐标。 */
        x: number;
        /** 多边形顶点的 Y 坐标。 */
        y: number
    }[]): {
        /** 三角形顶点的 X 坐标。 */
        x: number;
        /** 三角形顶点的 Y 坐标。 */
        y: number
    }[][] {
        let points = this.clean2DPolygon(poly);
        if (points.length < 3) return [];
        if (this.polygonArea2(points) < 0) points = points.slice().reverse();
        const indices = points.map((_, i) => i);
        const result: {
            /** 三角形顶点的 X 坐标。 */
            x: number;
            /** 三角形顶点的 Y 坐标。 */
            y: number
        }[][] = [];
        const cross =
            /**
             * 计算三个二维点构成的有符号叉积。
             * @param a 起始的二维点。
             * @param b 第二个二维点。
             * @param c 第三个二维点。
             * @returns `(b - a) × (c - a)` 的有符号值；正值为逆时针转向。
             */
        (a: any, b: any, c: any): number => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
        let guard = points.length * points.length + 8;
        while (indices.length > 3 && guard-- > 0) {
            let earFound = false;
            for (let i = 0; i < indices.length; i++) {
                const ia = indices[(i + indices.length - 1) % indices.length];
                const ib = indices[i];
                const ic = indices[(i + 1) % indices.length];
                const a = points[ia], b = points[ib], c = points[ic];
                if (cross(a, b, c) <= 1e-12) continue;
                let contains = false;
                for (const j of indices) {
                    if (j === ia || j === ib || j === ic) continue;
                    const p = points[j];
                    const c1 = cross(a, b, p), c2 = cross(b, c, p), c3 = cross(c, a, p);
                    if (c1 >= -1e-12 && c2 >= -1e-12 && c3 >= -1e-12) { contains = true; break; }
                }
                if (contains) continue;
                result.push([a, b, c]);
                indices.splice(i, 1);
                earFound = true;
                break;
            }
            if (!earFound) break;
        }
        if (indices.length === 3) result.push([points[indices[0]], points[indices[1]], points[indices[2]]]);
        else if (result.length === 0) {
            for (let i = 1; i < points.length - 1; i++) result.push([points[0], points[i], points[i + 1]]);
        }
        return result;
    }

    /**
     * 将一个曲面三角形裁剪到 trim 区域内并减去孔洞，再追加裁剪后的网格面与属性。
     * @param mesh 接收新顶点、UV、法线和面的网格。
     * @param tri 原始三角形的三个角记录，每项包含 `v`、`t`、`n` 索引和 `pu`、`pv` 参数坐标。
     * @param trimTris 参数空间中的凸 trim 三角形列表；为空时表示不裁剪。
     * @param holeTris 参数空间中的凸孔洞三角形列表。
     */
    public static appendClippedSurfaceTriangle(mesh: any, tri: any[], trimTris: {
        /** 裁剪三角形顶点的 U 坐标。 */
        x: number;
        /** 裁剪三角形顶点的 V 坐标。 */
        y: number
    }[][], holeTris: {
        /** 孔洞三角形顶点的 U 坐标。 */
        x: number;
        /** 孔洞三角形顶点的 V 坐标。 */
        y: number
    }[][]): void {
        if (trimTris.length === 0 && holeTris.length === 0) {
            mesh.faces.push({
                vertexIndices: [tri[0].v, tri[1].v, tri[2].v],
                textureIndices: [tri[0].t, tri[1].t, tri[2].t],
                normalIndices: [tri[0].n, tri[1].n, tri[2].n],
                tangentIndices: []
            });
            return;
        }
        const cell = tri.map(c => ({ x: c.pu, y: c.pv }));
        let pieces: {
            /** 剩余裁剪片段顶点的 U 坐标。 */
            x: number;
            /** 剩余裁剪片段顶点的 V 坐标。 */
            y: number
        }[][] = trimTris.length > 0
            ? trimTris.map(trimTri => this.intersectConvex2D(cell, trimTri))
            : [cell];
        for (const holeTri of holeTris) {
            if (pieces.length === 0) break;
            pieces = pieces.flatMap(piece => this.subtractConvex2D(piece, holeTri));
        }
        if (pieces.length === 0) return;
        const p0 = mesh.vertices[tri[0].v] as Vector4;
        const p1 = mesh.vertices[tri[1].v] as Vector4;
        const p2 = mesh.vertices[tri[2].v] as Vector4;
        const n0 = mesh.normals?.[tri[0].n] as Vector3 | undefined;
        const n1 = mesh.normals?.[tri[1].n] as Vector3 | undefined;
        const n2 = mesh.normals?.[tri[2].n] as Vector3 | undefined;
        const ax = tri[0].pu, ay = tri[0].pv, bx = tri[1].pu, by = tri[1].pv, cx = tri[2].pu, cy = tri[2].pv;
        const denom = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
        if (Math.abs(denom) < 1e-20) return;
        for (const piece of pieces) {
            if (piece.length < 3 || Math.abs(this.polygonArea2(piece)) <= 1e-12) continue;
            const idxs: number[] = [];
            for (const q of piece) {
                const w0 = ((by - cy) * (q.x - cx) + (cx - bx) * (q.y - cy)) / denom;
                const w1 = ((cy - ay) * (q.x - cx) + (ax - cx) * (q.y - cy)) / denom;
                const w2 = 1 - w0 - w1;
                const pos = new Vector4(
                    p0.x * w0 + p1.x * w1 + p2.x * w2,
                    p0.y * w0 + p1.y * w1 + p2.y * w2,
                    p0.z * w0 + p1.z * w1 + p2.z * w2,
                    1
                );
                mesh.vertices.push(pos);
                const vIdx = mesh.vertices.length - 1;
                mesh.textureCoordinates.push(new Vector3(q.x, q.y, 0));
                const tIdx = mesh.textureCoordinates.length - 1;
                const normal = new Vector3(
                    (n0?.x ?? 0) * w0 + (n1?.x ?? 0) * w1 + (n2?.x ?? 0) * w2,
                    (n0?.y ?? 1) * w0 + (n1?.y ?? 1) * w1 + (n2?.y ?? 1) * w2,
                    (n0?.z ?? 0) * w0 + (n1?.z ?? 0) * w1 + (n2?.z ?? 0) * w2
                );
                Vector3.normalizeSafe(normal, undefined, new Vector3(0, 1, 0));
                mesh.normals.push(normal);
                const nIdx = mesh.normals.length - 1;
                idxs.push(vIdx, tIdx, nIdx);
            }
            for (let i = 1; i < piece.length - 1; i++) {
                mesh.faces.push({
                    vertexIndices: [idxs[0], idxs[i * 3], idxs[(i + 1) * 3]],
                    textureIndices: [idxs[1], idxs[i * 3 + 1], idxs[(i + 1) * 3 + 1]],
                    normalIndices: [idxs[2], idxs[i * 3 + 2], idxs[(i + 1) * 3 + 2]],
                    tangentIndices: []
                });
            }
        }
    }

    /**
     * 多控制网格 NURBS/B 样条曲面的镶嵌（统一使用 `NurbsUtils` 采样）。
     * @param mesh 接收镶嵌顶点、属性和面的网格。
     * @param surf 待镶嵌的曲面描述。
     * @param dimU U 方向的控制点数量。
     * @param dimV V 方向的控制点数量。
     * @param degreeU U 方向的次数。
     * @param degreeV V 方向的次数。
     */
    private static tessellateMultiPatchSurface(mesh: any, surf: Surface, dimU: number, dimV: number, degreeU: number, degreeV: number): void {
        const ctrl: {
            /** 控制点的 X 坐标。 */
            x: number;
            /** 控制点的 Y 坐标。 */
            y: number;
            /** 控制点的 Z 坐标。 */
            z: number;
            /** 控制点权重。 */
            w: number
        }[][] = [];
        for (let v = 0; v < dimV; v++) {
            const row = [];
            for (let u = 0; u < dimU; u++) {
                const cp: any = mesh.vertices[surf.vertexIndices[v * dimU + u]];
                if (!cp) return;
                row.push({ x: cp.x, y: cp.y, z: cp.z, w: cp.w ?? 1 });
            }
            ctrl.push(row);
        }
        let knotsU: number[] = [];
        let knotsV: number[] = [];
        if (surf.parametersU && surf.parametersU.length === dimU + degreeU + 1) knotsU = surf.parametersU;
        if (surf.parametersV && surf.parametersV.length === dimV + degreeV + 1) knotsV = surf.parametersV;
        const stepU = Math.max(2, surf.stepU && surf.stepU > 1 ? Math.floor(surf.stepU) : this.defaultSurfaceSteps);
        const stepV = Math.max(2, surf.stepV && surf.stepV > 1 ? Math.floor(surf.stepV) : this.defaultSurfaceSteps);
        const sampled = NurbsUtils.sampleSurface(ctrl, knotsU, knotsV, degreeU, degreeV, stepU, stepV, "Open", "Open");
        if (sampled.length === 0) return;
        const positions = sampled.map(row => row.map(cell => new Vector3(cell.pos.x, cell.pos.y, cell.pos.z)));
        const trimPolygons = this.buildParameterLoops(mesh, surf.trimmingLoops);
        const holePolygons = this.buildParameterLoops(mesh, surf.holeLoops);
        const uSpan = surf.endParamU - surf.startParamU;
        const vSpan = surf.endParamV - surf.startParamV;
        const grid: {
            /** 网格顶点在 `mesh.vertices` 中的索引。 */
            v: number;
            /** 纹理坐标在 `mesh.textureCoordinates` 中的索引。 */
            t: number;
            /** 法线在 `mesh.normals` 中的索引。 */
            n: number;
            /** 参数空间 U 坐标。 */
            pu: number;
            /** 参数空间 V 坐标。 */
            pv: number
        }[][] = [];
        for (let iv = 0; iv <= stepV; iv++) {
            const row: {
                /** 网格顶点在 `mesh.vertices` 中的索引。 */
                v: number;
                /** 纹理坐标在 `mesh.textureCoordinates` 中的索引。 */
                t: number;
                /** 法线在 `mesh.normals` 中的索引。 */
                n: number;
                /** 参数空间 U 坐标。 */
                pu: number;
                /** 参数空间 V 坐标。 */
                pv: number
            }[] = [];
            for (let iu = 0; iu <= stepU; iu++) {
                const p = positions[iv][iu];
                mesh.vertices.push(new Vector4(p.x, p.y, p.z, 1));
                const vIdx = mesh.vertices.length - 1;
                const paramU = surf.startParamU + (iu / stepU) * uSpan;
                const paramV = surf.startParamV + (iv / stepV) * vSpan;
                mesh.textureCoordinates.push(new Vector3(paramU, paramV, 0));
                const tIdx = mesh.textureCoordinates.length - 1;
                const u0 = positions[iv][Math.max(0, iu - 1)];
                const u1 = positions[iv][Math.min(stepU, iu + 1)];
                const v0 = positions[Math.max(0, iv - 1)][iu];
                const v1 = positions[Math.min(stepV, iv + 1)][iu];
                const du = new Vector3(u1.x - u0.x, u1.y - u0.y, u1.z - u0.z);
                const dv = new Vector3(v1.x - v0.x, v1.y - v0.y, v1.z - v0.z);
                const normal = Vector3.cross(du, dv);
                Vector3.normalizeSafe(normal, undefined, new Vector3(0, 1, 0));
                mesh.normals.push(normal);
                const nIdx = mesh.normals.length - 1;
                row.push({ v: vIdx, t: tIdx, n: nIdx, pu: paramU, pv: paramV });
            }
            grid.push(row);
        }
        const trimTris = trimPolygons.flatMap(poly => this.triangulate2D(poly));
        const holeTris = holePolygons.flatMap(poly => this.triangulate2D(poly));
        for (let iv = 0; iv < stepV; iv++) {
            for (let iu = 0; iu < stepU; iu++) {
                const p0 = grid[iv][iu], p1 = grid[iv][iu + 1], p2 = grid[iv + 1][iu], p3 = grid[iv + 1][iu + 1];
                this.appendClippedSurfaceTriangle(mesh, [p0, p1, p2], trimTris, holeTris);
                this.appendClippedSurfaceTriangle(mesh, [p1, p3, p2], trimTris, holeTris);
            }
        }
    }

    /**
     * 曲面镶嵌处理。
     * @param mesh 网格对象。
     */
    public static tessellateSurfaces(mesh: any): void {
        for (const surf of mesh.surfaces as Surface[]) {
            const degreeU = Math.max(1, Math.floor(surf.degreeU || 3));
            const degreeV = Math.max(1, Math.floor(surf.degreeV || 3));
            const numU = degreeU + 1;
            const numV = degreeV + 1;
            if (!surf.vertexIndices || surf.vertexIndices.length < numU * numV) continue;
            const type = (surf.type || "").toLowerCase();
            if (surf.vertexIndices.length !== numU * numV) {
                let dimU = numU, dimV = numV;
                const pu = surf.parametersU, pv = surf.parametersV;
                if (pu && pv && pu.length * pv.length === surf.vertexIndices.length) {
                    dimU = pu.length; dimV = pv.length;
                } else if (surf.vertexIndices.length % numU === 0 && surf.vertexIndices.length / numU > degreeV) {
                    dimU = numU; dimV = surf.vertexIndices.length / numU;
                } else if (surf.vertexIndices.length % numV === 0 && surf.vertexIndices.length / numV > degreeU) {
                    dimV = numV; dimU = surf.vertexIndices.length / numV;
                } else {
                    continue;
                }
                this.tessellateMultiPatchSurface(mesh, surf, dimU, dimV, degreeU, degreeV);
                continue;
            }
            let basisU = surf.basisMatrixU;
            let basisV = surf.basisMatrixV;
            if (!basisU || basisU.length !== numU * numU) {
                if (type.includes("bspline")) {
                    basisU = this.getBSplineBasis(degreeU);
                    if (!basisU || basisU.length !== numU * numU) {
                        // 高次 B 样条：basisValuesAndDerivatives("") 会退化为 Bernstein；交给默认 Bezier 路径不可取，
                        // 这里将 type 传给内部求值并使用空 basis，按 bspline 标识触发 Cox-de Boor。
                        basisU = [];
                    }
                } else if (type.includes("bezier")) {
                    basisU = this.getBezierBasis(degreeU);
                } else {
                    basisU = this.getBezierBasis(degreeU);
                }
            }
            if (!basisV || basisV.length !== numV * numV) {
                if (type.includes("bspline")) {
                    basisV = this.getBSplineBasis(degreeV);
                    if (!basisV || basisV.length !== numV * numV) basisV = [];
                } else if (type.includes("bezier")) {
                    basisV = this.getBezierBasis(degreeV);
                } else {
                    basisV = this.getBezierBasis(degreeV);
                }
            }

            const controlPoints: Vector4[][] = [];
            for (let v = 0; v < numV; v++) {
                const row: Vector4[] = [];
                for (let u = 0; u < numU; u++) {
                    const idx = surf.vertexIndices[v * numU + u];
                    row.push(mesh.vertices[idx]);
                }
                controlPoints.push(row);
            }

            const stepU = Math.max(2, surf.stepU && surf.stepU > 1 ? Math.floor(surf.stepU) : this.defaultSurfaceSteps);
            const stepV = Math.max(2, surf.stepV && surf.stepV > 1 ? Math.floor(surf.stepV) : this.defaultSurfaceSteps);
            const grid: {
                /** 网格顶点在 `mesh.vertices` 中的索引。 */
                v: number;
                /** 纹理坐标在 `mesh.textureCoordinates` 中的索引。 */
                t: number;
                /** 法线在 `mesh.normals` 中的索引。 */
                n: number;
                /** 参数空间 U 坐标。 */
                pu: number;
                /** 参数空间 V 坐标。 */
                pv: number
            }[][] = [];
            for (let iv = 0; iv <= stepV; iv++) {
                const row: {
                    /** 网格顶点在 `mesh.vertices` 中的索引。 */
                    v: number;
                    /** 纹理坐标在 `mesh.textureCoordinates` 中的索引。 */
                    t: number;
                    /** 法线在 `mesh.normals` 中的索引。 */
                    n: number;
                    /** 参数空间 U 坐标。 */
                    pu: number;
                    /** 参数空间 V 坐标。 */
                    pv: number
                }[] = [];
                const v = iv / stepV;
                for (let iu = 0; iu <= stepU; iu++) {
                    const u = iu / stepU;
                    const evaluated = this.evaluateSurface(u, v, degreeU, degreeV, basisU, basisV, controlPoints, type);
                    mesh.vertices.push(evaluated.point);
                    const vIdx = mesh.vertices.length - 1;
                    const paramU = surf.startParamU + u * (surf.endParamU - surf.startParamU);
                    const paramV = surf.startParamV + v * (surf.endParamV - surf.startParamV);
                    mesh.textureCoordinates.push(new Vector3(paramU, paramV, 0));
                    const tIdx = mesh.textureCoordinates.length - 1;
                    mesh.normals.push(evaluated.normal);
                    const nIdx = mesh.normals.length - 1;
                    row.push({ v: vIdx, t: tIdx, n: nIdx, pu: paramU, pv: paramV });
                }
                grid.push(row);
            }

            const trimPolygons = this.buildParameterLoops(mesh, surf.trimmingLoops);
            const holePolygons = this.buildParameterLoops(mesh, surf.holeLoops);
            const trimTris = trimPolygons.flatMap(poly => this.triangulate2D(poly));
            const holeTris = holePolygons.flatMap(poly => this.triangulate2D(poly));
            for (let iv = 0; iv < stepV; iv++) {
                for (let iu = 0; iu < stepU; iu++) {
                    const p0 = grid[iv][iu];
                    const p1 = grid[iv][iu + 1];
                    const p2 = grid[iv + 1][iu];
                    const p3 = grid[iv + 1][iu + 1];
                    this.appendClippedSurfaceTriangle(mesh, [p0, p1, p2], trimTris, holeTris);
                    this.appendClippedSurfaceTriangle(mesh, [p1, p3, p2], trimTris, holeTris);
                }
            }
        }
    }
}

export default CurveUtils;
