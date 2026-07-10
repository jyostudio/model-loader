/**
 * NURBS（非均匀有理B样条）处理工具类。
 * 提供 DeBoor 算法、findSpan 等 NURBS 评估功能。
 * @class
 */
export class NurbsUtils {
    /**
     * 齐次控制点接口。
     */
    public static readonly HomogeneousPoint = class {
        x: number;
        y: number;
        z: number;
        w: number;

        constructor(x: number, y: number, z: number, w: number = 1) {
            this.x = x;
            this.y = y;
            this.z = z;
            this.w = w;
        }
    };

    /**
     * 在结点向量中查找包含参数 u 的区间索引。
     * 实现参照 THREE.js NURBSUtils.findSpan。
     * @param p 曲线阶数（degree）。
     * @param u 参数值。
     * @param U 结点向量。
     * @returns 区间索引。
     */
    public static findSpan(p: number, u: number, U: number[]): number {
        const n = U.length - p - 1;
        if (u >= U[n]) {
            return n - 1;
        }
        if (u <= U[p]) {
            return p;
        }
        let low = p;
        let high = n;
        let mid = Math.floor((low + high) / 2);
        while (u < U[mid] || u >= U[mid + 1]) {
            if (u < U[mid]) {
                high = mid;
            } else {
                low = mid;
            }
            mid = Math.floor((low + high) / 2);
        }
        return mid;
    }

    /**
     * 使用 DeBoor 算法评估 NURBS 曲线上的点。
     * @param u 参数值。
     * @param i 区间索引（由 findSpan 返回）。
     * @param p 曲线阶数（degree）。
     * @param U 结点向量。
     * @param Pw 齐次控制点数组。
     * @returns 曲线上的点（已执行透视除法）。
     */
    public static deBoor(u: number, i: number, p: number, U: number[], Pw: { x: number, y: number, z: number, w: number }[]): { x: number, y: number, z: number, w: number } {
        // d[j] = Pw[i-p + j] (copy)
        const d: { x: number, y: number, z: number, w: number }[] = [];
        for (let j = 0; j <= p; j++) {
            const idx = i - p + j;
            const cp = Pw[idx];
            d[j] = { x: cp.x * cp.w, y: cp.y * cp.w, z: cp.z * cp.w, w: cp.w };
        }

        for (let r = 1; r <= p; r++) {
            for (let j = p; j >= r; j--) {
                const denom = U[i + j - r + 1] - U[i - p + j];
                let alpha = 0;
                if (denom !== 0) alpha = (u - U[i - p + j]) / denom;
                const dj1 = d[j - 1];
                const dj = d[j];
                d[j] = {
                    x: (1 - alpha) * dj1.x + alpha * dj.x,
                    y: (1 - alpha) * dj1.y + alpha * dj.y,
                    z: (1 - alpha) * dj1.z + alpha * dj.z,
                    w: (1 - alpha) * dj1.w + alpha * dj.w
                };
            }
        }

        const out = d[p];
        if (!out || out.w === 0) return { x: 0, y: 0, z: 0, w: 1 };
        return { x: out.x / out.w, y: out.y / out.w, z: out.z / out.w, w: 1 };
    }

    /**
     * 采样 NURBS 曲线，返回采样点数组。
     * @param controlPoints 控制点数组（带权重）。
     * @param knots 结点向量。
     * @param degree 曲线阶数。
     * @param steps 采样步数。
     * @param form 曲线形式（"Open"、"Closed"、"Periodic"）。
     * @returns 采样点数组。
     */
    public static sampleCurve(
        controlPoints: { x: number, y: number, z: number, w: number }[],
        knots: number[],
        degree: number,
        steps: number,
        form: string = "Open"
    ): { pos: { x: number, y: number, z: number }, t: number }[] {
        const p = degree;
        const ctrlPts = [...controlPoints];

        // Handle Form property (per THREE.js FBXLoader behavior)
        let startKnot: number | undefined;
        let endKnot: number | undefined;

        if (form === "Closed") {
            // For closed curves, duplicate the first control point
            ctrlPts.push({ ...ctrlPts[0] });
        } else if (form === "Periodic") {
            // For periodic curves, adjust the knot domain and duplicate control points
            startKnot = p;
            endKnot = knots.length - 1 - startKnot;
            for (let i = 0; i < p; i++) {
                ctrlPts.push({ ...ctrlPts[i] });
            }
        }

        // Domain
        const U = knots.length > 0 ? knots : null;
        let uStart = 0, uEnd = 1;
        if (U && U.length > 0) {
            if (startKnot !== undefined && endKnot !== undefined) {
                uStart = U[startKnot];
                uEnd = U[endKnot];
            } else {
                uStart = U[p];
                uEnd = U[U.length - p - 1];
            }
        }

        const Pw = ctrlPts;
        const sampled: { pos: { x: number, y: number, z: number }, t: number }[] = [];

        for (let si = 0; si <= steps; si++) {
            const t = si / steps;
            const u = uStart + t * (uEnd - uStart);
            let span: number;
            if (U) {
                span = this.findSpan(p, u, U);
            } else {
                const n = Pw.length - 1;
                span = Math.min(n, Math.floor(u * n) + p);
            }
            const pt = U ? this.deBoor(u, span, p, U, Pw) : (() => {
                const n = Pw.length - 1;
                const idx = Math.min(n, Math.floor(t * (n + 1)));
                const c = Pw[idx];
                return { x: c.x, y: c.y, z: c.z, w: 1 };
            })();

            // Sanitize point: replace any NaN/Inf with 0
            let sx = pt.x, sy = pt.y, sz = pt.z;
            if (!isFinite(sx)) sx = 0;
            if (!isFinite(sy)) sy = 0;
            if (!isFinite(sz)) sz = 0;

            sampled.push({ pos: { x: sx, y: sy, z: sz }, t });
        }

        return sampled;
    }

    /**
     * 采样 NURBS 曲面，返回采样点网格。
     * @param controlPoints 控制点二维数组（带权重），格式为 [v][u]。
     * @param knotsU U 方向结点向量。
     * @param knotsV V 方向结点向量。
     * @param degreeU U 方向阶数。
     * @param degreeV V 方向阶数。
     * @param stepsU U 方向采样步数。
     * @param stepsV V 方向采样步数。
     * @returns 采样点网格。
     */
    public static sampleSurface(
        controlPoints: { x: number, y: number, z: number, w: number }[][],
        knotsU: number[],
        knotsV: number[],
        degreeU: number,
        degreeV: number,
        stepsU: number,
        stepsV: number
    ): { pos: { x: number, y: number, z: number }, u: number, v: number }[][] {
        const p = degreeU;
        const q = degreeV;

        // Domain
        const U = knotsU.length > 0 ? knotsU : null;
        const V = knotsV.length > 0 ? knotsV : null;

        let uStart = 0, uEnd = 1;
        if (U && U.length > 0) {
            uStart = U[p];
            uEnd = U[U.length - p - 1];
        }

        let vStart = 0, vEnd = 1;
        if (V && V.length > 0) {
            vStart = V[q];
            vEnd = V[V.length - q - 1];
        }

        const grid: { pos: { x: number, y: number, z: number }, u: number, v: number }[][] = [];

        for (let iv = 0; iv <= stepsV; iv++) {
            const row: { pos: { x: number, y: number, z: number }, u: number, v: number }[] = [];
            const vParam = iv / stepsV;
            const v = vStart + vParam * (vEnd - vStart);

            // For each v, compute intermediate control points by evaluating along V
            const tempControlPoints: { x: number, y: number, z: number, w: number }[] = [];
            
            // Number of control points in U direction
            const numU = controlPoints[0]?.length || 0;
            
            for (let ui = 0; ui < numU; ui++) {
                // Extract column of control points
                const columnPts: { x: number, y: number, z: number, w: number }[] = [];
                for (let vi = 0; vi < controlPoints.length; vi++) {
                    columnPts.push(controlPoints[vi][ui]);
                }

                // Evaluate along V
                let vSpan: number;
                if (V) {
                    vSpan = this.findSpan(q, v, V);
                } else {
                    vSpan = Math.min(columnPts.length - 1, Math.floor(v * columnPts.length) + q);
                }
                const pt = V ? this.deBoor(v, vSpan, q, V, columnPts) : columnPts[0];
                tempControlPoints.push(pt);
            }

            for (let iu = 0; iu <= stepsU; iu++) {
                const uParam = iu / stepsU;
                const u = uStart + uParam * (uEnd - uStart);

                // Evaluate along U
                let uSpan: number;
                if (U) {
                    uSpan = this.findSpan(p, u, U);
                } else {
                    uSpan = Math.min(tempControlPoints.length - 1, Math.floor(u * tempControlPoints.length) + p);
                }
                const pt = U ? this.deBoor(u, uSpan, p, U, tempControlPoints) : tempControlPoints[0];

                // Sanitize
                let sx = pt.x, sy = pt.y, sz = pt.z;
                if (!isFinite(sx)) sx = 0;
                if (!isFinite(sy)) sy = 0;
                if (!isFinite(sz)) sz = 0;

                row.push({ pos: { x: sx, y: sy, z: sz }, u: uParam, v: vParam });
            }

            grid.push(row);
        }

        return grid;
    }
}

export default NurbsUtils;
