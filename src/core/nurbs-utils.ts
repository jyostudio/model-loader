interface HomogeneousPoint {
    /** 齐次 X 分量。 */
    X: number;
    /** 齐次 Y 分量。 */
    Y: number;
    /** 齐次 Z 分量。 */
    Z: number;
    /** 齐次权重分量。 */
    W: number;
}

interface WeightedPoint {
    /** 控制点的 X 坐标。 */
    x: number;
    /** 控制点的 Y 坐标。 */
    y: number;
    /** 控制点的 Z 坐标。 */
    z: number;
    /** 控制点权重。 */
    w: number;
}

/**
 * 生成夹持均匀结点向量（适合 Open 曲线/曲面）。
 * @param count 控制点数量。
 * @param degree 次数。
 * @returns 长度为 count + degree + 1 的结点向量。
 */
function defaultKnots(count: number, degree: number): number[] {
    const knotCount = count + degree + 1;
    const knots: number[] = [];
    for (let i = 0; i < knotCount; i++) {
        knots.push(Math.min(1, Math.max(0, (i - degree) / Math.max(1, count - degree))));
    }
    return knots;
}

/**
 * NURBS（非均匀有理 B 样条）处理工具类。
 * 提供 DeBoor 算法、findSpan 及曲线/曲面采样；用于 FBX 等格式的 NURBS 几何。
 * @class
 */
export class NurbsUtils {
    /**
     * 齐次控制点接口。
     */
    public static readonly HomogeneousPoint = class {
        /** 齐次 X 分量。 */
        x: number;
        /** 齐次 Y 分量。 */
        y: number;
        /** 齐次 Z 分量。 */
        z: number;
        /** 齐次权重分量。 */
        w: number;

        /**
         * 创建齐次控制点。
         * @param x 齐次 X 分量。
         * @param y 齐次 Y 分量。
         * @param z 齐次 Z 分量。
         * @param w 齐次权重分量，默认 1。
         */
        constructor(x: number, y: number, z: number, w: number = 1) {
            this.x = x;
            this.y = y;
            this.z = z;
            this.w = w;
        }
    };

    /**
     * 在结点向量中查找包含参数 u 的区间索引。
     * @param p 曲线阶数（degree）。
     * @param u 参数值。
     * @param U 结点向量。
     * @returns 区间索引。
     */
    public static findSpan(p: number, u: number, U: number[]): number {
        const n = U.length - p - 1;
        if (n <= p) return p;
        if (u >= U[n]) return n - 1;
        if (u <= U[p]) return p;
        let low = p;
        let high = n;
        let mid = Math.floor((low + high) / 2);
        while (u < U[mid] || u >= U[mid + 1]) {
            if (u < U[mid]) high = mid;
            else low = mid;
            mid = Math.floor((low + high) / 2);
        }
        return mid;
    }

    /**
     * 在齐次坐标上执行 DeBoor 递推（不执行透视除法）。
     * @param u 参数值。
     * @param i 包含参数 u 的结点区间索引。
     * @param p 曲线次数（degree）。
     * @param U 结点向量。
     * @param Pw 齐次控制点数组。
     * @returns 递推得到的齐次控制点；输入缺失时返回原点齐次坐标。
     */
    private static deBoorHomogeneous(u: number, i: number, p: number, U: number[], Pw: HomogeneousPoint[]): HomogeneousPoint {
        const d: HomogeneousPoint[] = [];
        for (let j = 0; j <= p; j++) {
            const idx = i - p + j;
            const cp = Pw[Math.min(Pw.length - 1, Math.max(0, idx))] || { X: 0, Y: 0, Z: 0, W: 1 };
            d[j] = { X: cp.X, Y: cp.Y, Z: cp.Z, W: cp.W };
        }
        for (let r = 1; r <= p; r++) {
            for (let j = p; j >= r; j--) {
                const denom = U[i + j - r + 1] - U[i - p + j];
                const alpha = denom !== 0 ? (u - U[i - p + j]) / denom : 0;
                const a = d[j - 1], b = d[j];
                d[j] = {
                    X: (1 - alpha) * a.X + alpha * b.X,
                    Y: (1 - alpha) * a.Y + alpha * b.Y,
                    Z: (1 - alpha) * a.Z + alpha * b.Z,
                    W: (1 - alpha) * a.W + alpha * b.W
                };
            }
        }
        return d[p] || { X: 0, Y: 0, Z: 0, W: 1 };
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
    public static deBoor(
        u: number,
        i: number,
        p: number,
        U: number[],
        Pw: {
            /** 控制点的 X 坐标。 */
            x: number,
            /** 控制点的 Y 坐标。 */
            y: number,
            /** 控制点的 Z 坐标。 */
            z: number,
            /** 控制点权重。 */
            w: number
        }[]
    ): {
        /** 曲线点的 X 坐标。 */
        x: number,
        /** 曲线点的 Y 坐标。 */
        y: number,
        /** 曲线点的 Z 坐标。 */
        z: number,
        /** 齐次权重，固定为 1。 */
        w: number
    } {
        const homogeneous = Pw.map(cp => ({ X: cp.x * cp.w, Y: cp.y * cp.w, Z: cp.z * cp.w, W: cp.w }));
        const out = this.deBoorHomogeneous(u, i, p, U, homogeneous);
        if (!Number.isFinite(out.W) || Math.abs(out.W) < 1e-15) return { x: 0, y: 0, z: 0, w: 1 };
        return { x: out.X / out.W, y: out.Y / out.W, z: out.Z / out.W, w: 1 };
    }

    /**
     * 采样 NURBS 曲线，返回采样点数组。
     * @param controlPoints 控制点数组（带权重）。
     * @param knots 结点向量（为空时生成夹持均匀结点）。
     * @param degree 曲线阶数（degree）。
     * @param steps 采样步数。
     * @param form 曲线形式（"Open"、"Closed"、"Periodic"）。
     * @returns 采样点数组。
     */
    public static sampleCurve(
        controlPoints: {
            /** 控制点的 X 坐标。 */
            x: number,
            /** 控制点的 Y 坐标。 */
            y: number,
            /** 控制点的 Z 坐标。 */
            z: number,
            /** 控制点权重。 */
            w: number
        }[],
        knots: number[],
        degree: number,
        steps: number,
        form: string = "Open"
    ): {
        /** 采样点的空间位置。 */
        pos: {
            /** 采样点的 X 坐标。 */
            x: number,
            /** 采样点的 Y 坐标。 */
            y: number,
            /** 采样点的 Z 坐标。 */
            z: number
        },
        /** 归一化采样参数，范围为 0 到 1。 */
        t: number
    }[] {
        if (!Number.isFinite(degree) || degree < 1 || controlPoints.length < degree + 1) return [];
        const p = Math.floor(degree);
        const ctrlPts = controlPoints.map(cp => ({ x: cp.x, y: cp.y, z: cp.z, w: Number.isFinite(cp.w) && cp.w !== 0 ? cp.w : 1 }));
        let uStart = 0, uEnd = 1;
        let U = knots && knots.length > 0 ? knots.slice() : undefined;
        let startKnot: number | undefined;
        let endKnot: number | undefined;

        if (form === "Closed") {
            ctrlPts.push({ ...ctrlPts[0] });
        } else if (form === "Periodic") {
            startKnot = p;
            endKnot = (U ? U.length : defaultKnots(ctrlPts.length, p).length) - 1 - p;
            for (let i = 0; i < p; i++) ctrlPts.push({ ...ctrlPts[i % controlPoints.length] });
        }
        if (!U) {
            U = defaultKnots(ctrlPts.length, p);
        }
        if (U.length >= p + 2) {
            if (startKnot !== undefined && endKnot !== undefined) {
                uStart = U[Math.min(startKnot, U.length - 1)];
                uEnd = U[Math.max(0, Math.min(endKnot, U.length - 1))];
            } else {
                uStart = U[p];
                uEnd = U[U.length - p - 1];
            }
        }
        if (!(uEnd > uStart)) { uStart = 0; uEnd = 1; }

        // 采样前只做一次齐次化，避免逐采样点重复创建转换数组。
        const PH = ctrlPts.map(cp => ({ X: cp.x * cp.w, Y: cp.y * cp.w, Z: cp.z * cp.w, W: cp.w }));
        const sampled: {
            /** 采样点的空间位置。 */
            pos: {
                /** 采样点的 X 坐标。 */
                x: number,
                /** 采样点的 Y 坐标。 */
                y: number,
                /** 采样点的 Z 坐标。 */
                z: number
            },
            /** 归一化采样参数，范围为 0 到 1。 */
            t: number
        }[] = [];
        const safeSteps = Math.max(1, Math.floor(steps));
        for (let si = 0; si <= safeSteps; si++) {
            const t = si / safeSteps;
            const u = uStart + t * (uEnd - uStart);
            const span = this.findSpan(p, u, U);
            const pt = this.deBoorHomogeneous(u, span, p, U, PH);
            let sx = 0, sy = 0, sz = 0;
            if (Number.isFinite(pt.W) && Math.abs(pt.W) > 1e-15) {
                sx = pt.X / pt.W;
                sy = pt.Y / pt.W;
                sz = pt.Z / pt.W;
            }
            if (!Number.isFinite(sx)) sx = 0;
            if (!Number.isFinite(sy)) sy = 0;
            if (!Number.isFinite(sz)) sz = 0;
            sampled.push({ pos: { x: sx, y: sy, z: sz }, t });
        }
        return sampled;
    }

    /**
     * 采样 NURBS 曲面，返回采样点网格（[v][u]）。
     * @param controlPoints 控制点二维数组（带权重），格式为 [v][u]。
     * @param knotsU U 方向结点向量（为空时生成夹持均匀结点）。
     * @param knotsV V 方向结点向量（为空时生成夹持均匀结点）。
     * @param degreeU U 方向阶数（degree）。
     * @param degreeV V 方向阶数（degree）。
     * @param stepsU U 方向采样步数。
     * @param stepsV V 方向采样步数。
     * @param formU U 方向形式（"Open"、"Closed"、"Periodic"）。
     * @param formV V 方向形式（"Open"、"Closed"、"Periodic"）。
     * @returns 采样点网格。
     */
    public static sampleSurface(
        controlPoints: {
            /** 控制点的 X 坐标。 */
            x: number,
            /** 控制点的 Y 坐标。 */
            y: number,
            /** 控制点的 Z 坐标。 */
            z: number,
            /** 控制点权重。 */
            w: number
        }[][],
        knotsU: number[],
        knotsV: number[],
        degreeU: number,
        degreeV: number,
        stepsU: number,
        stepsV: number,
        formU: string = "Open",
        formV: string = "Open"
    ): {
        /** 采样点的空间位置。 */
        pos: {
            /** 采样点的 X 坐标。 */
            x: number,
            /** 采样点的 Y 坐标。 */
            y: number,
            /** 采样点的 Z 坐标。 */
            z: number
        },
        /** U 方向的归一化采样参数，范围为 0 到 1。 */
        u: number,
        /** V 方向的归一化采样参数，范围为 0 到 1。 */
        v: number
    }[][] {
        const p = Math.max(1, Math.floor(degreeU));
        const q = Math.max(1, Math.floor(degreeV));
        if (!controlPoints.length || !controlPoints[0]?.length) return [];

        // 复制控制点网格，避免闭/周期形式修改调用方数据。
        let P: WeightedPoint[][] = controlPoints.map(row => row.map(cp => ({
            x: cp.x, y: cp.y, z: cp.z, w: Number.isFinite(cp.w) && cp.w !== 0 ? cp.w : 1
        })));

        const U = knotsU && knotsU.length > 0 ? knotsU.slice() : defaultKnots(P[0].length, p);
        const V = knotsV && knotsV.length > 0 ? knotsV.slice() : defaultKnots(P.length, q);
        let startKnotU: number | undefined, endKnotU: number | undefined;
        let startKnotV: number | undefined, endKnotV: number | undefined;

        if (formU === "Closed") {
            for (const row of P) row.push({ ...row[0] });
        } else if (formU === "Periodic") {
            startKnotU = p;
            endKnotU = U.length - 1 - startKnotU;
            for (const row of P) {
                for (let i = 0; i < p; i++) row.push({ ...row[i] });
            }
        }
        if (formV === "Closed") {
            P.push(P[0].map(cp => ({ ...cp })));
        } else if (formV === "Periodic") {
            startKnotV = q;
            endKnotV = V.length - 1 - startKnotV;
            for (let i = 0; i < q; i++) P.push(P[i % controlPoints.length].map(cp => ({ ...cp })));
        }

        // 若形式导致控制点数量变化且结点为空，重新生成与最终维度匹配的默认结点。
        const UFinal = knotsU && knotsU.length > 0 ? U : defaultKnots(P[0].length, p);
        const VFinal = knotsV && knotsV.length > 0 ? V : defaultKnots(P.length, q);

        let uStart = UFinal[p], uEnd = UFinal[UFinal.length - p - 1];
        let vStart = VFinal[q], vEnd = VFinal[VFinal.length - q - 1];
        if (startKnotU !== undefined && endKnotU !== undefined) {
            uStart = UFinal[Math.min(startKnotU, UFinal.length - 1)];
            uEnd = UFinal[Math.max(0, Math.min(endKnotU, UFinal.length - 1))];
        }
        if (startKnotV !== undefined && endKnotV !== undefined) {
            vStart = VFinal[Math.min(startKnotV, VFinal.length - 1)];
            vEnd = VFinal[Math.max(0, Math.min(endKnotV, VFinal.length - 1))];
        }
        if (!(uEnd > uStart)) { uStart = 0; uEnd = 1; }
        if (!(vEnd > vStart)) { vStart = 0; vEnd = 1; }

        // 预先把控制点齐次化。
        const PH: HomogeneousPoint[][] = P.map(row => row.map(cp => ({ X: cp.x * cp.w, Y: cp.y * cp.w, Z: cp.z * cp.w, W: cp.w })));

        const safeStepsU = Math.max(1, Math.floor(stepsU));
        const safeStepsV = Math.max(1, Math.floor(stepsV));
        const grid: {
            /** 采样点的空间位置。 */
            pos: {
                /** 采样点的 X 坐标。 */
                x: number,
                /** 采样点的 Y 坐标。 */
                y: number,
                /** 采样点的 Z 坐标。 */
                z: number
            },
            /** U 方向的归一化采样参数，范围为 0 到 1。 */
            u: number,
            /** V 方向的归一化采样参数，范围为 0 到 1。 */
            v: number
        }[][] = [];

        for (let iv = 0; iv <= safeStepsV; iv++) {
            const vParam = iv / safeStepsV;
            const v = vStart + vParam * (vEnd - vStart);
            const row: {
                /** 采样点的空间位置。 */
                pos: {
                    /** 采样点的 X 坐标。 */
                    x: number,
                    /** 采样点的 Y 坐标。 */
                    y: number,
                    /** 采样点的 Z 坐标。 */
                    z: number
                },
                /** U 方向的归一化采样参数，范围为 0 到 1。 */
                u: number,
                /** V 方向的归一化采样参数，范围为 0 到 1。 */
                v: number
            }[] = [];
            const vSpan = this.findSpan(q, v, VFinal);
            const numU = PH[0].length;
            const tempControlPoints: HomogeneousPoint[] = [];
            for (let ui = 0; ui < numU; ui++) {
                const column: HomogeneousPoint[] = [];
                for (let vi = 0; vi < PH.length; vi++) column.push(PH[vi][ui]);
                tempControlPoints.push(this.deBoorHomogeneous(v, vSpan, q, VFinal, column));
            }

            for (let iu = 0; iu <= safeStepsU; iu++) {
                const uParam = iu / safeStepsU;
                const u = uStart + uParam * (uEnd - uStart);
                const uSpan = this.findSpan(p, u, UFinal);
                const out = this.deBoorHomogeneous(u, uSpan, p, UFinal, tempControlPoints);
                let sx = 0, sy = 0, sz = 0;
                if (Number.isFinite(out.W) && Math.abs(out.W) > 1e-15) {
                    sx = out.X / out.W; sy = out.Y / out.W; sz = out.Z / out.W;
                }
                if (!Number.isFinite(sx)) sx = 0;
                if (!Number.isFinite(sy)) sy = 0;
                if (!Number.isFinite(sz)) sz = 0;
                row.push({ pos: { x: sx, y: sy, z: sz }, u: uParam, v: vParam });
            }
            grid.push(row);
        }
        return grid;
    }
}

export default NurbsUtils;
