/**
 * NURBS（非均匀有理 B 样条）处理工具类。
 * 提供 DeBoor 算法、findSpan 及曲线/曲面采样；用于 FBX 等格式的 NURBS 几何。
 * @class
 */
export declare class NurbsUtils {
    /**
     * 齐次控制点接口。
     */
    static readonly HomogeneousPoint: {
        new (x: number, y: number, z: number, w?: number): {
            /** 齐次 X 分量。 */
            x: number;
            /** 齐次 Y 分量。 */
            y: number;
            /** 齐次 Z 分量。 */
            z: number;
            /** 齐次权重分量。 */
            w: number;
        };
    };
    /**
     * 在结点向量中查找包含参数 u 的区间索引。
     * @param p 曲线阶数（degree）。
     * @param u 参数值。
     * @param U 结点向量。
     * @returns 区间索引。
     */
    static findSpan(p: number, u: number, U: number[]): number;
    /**
     * 在齐次坐标上执行 DeBoor 递推（不执行透视除法）。
     * @param u 参数值。
     * @param i 包含参数 u 的结点区间索引。
     * @param p 曲线次数（degree）。
     * @param U 结点向量。
     * @param Pw 齐次控制点数组。
     * @returns 递推得到的齐次控制点；输入缺失时返回原点齐次坐标。
     */
    private static deBoorHomogeneous;
    /**
     * 使用 DeBoor 算法评估 NURBS 曲线上的点。
     * @param u 参数值。
     * @param i 区间索引（由 findSpan 返回）。
     * @param p 曲线阶数（degree）。
     * @param U 结点向量。
     * @param Pw 齐次控制点数组。
     * @returns 曲线上的点（已执行透视除法）。
     */
    static deBoor(u: number, i: number, p: number, U: number[], Pw: {
        /** 控制点的 X 坐标。 */
        x: number;
        /** 控制点的 Y 坐标。 */
        y: number;
        /** 控制点的 Z 坐标。 */
        z: number;
        /** 控制点权重。 */
        w: number;
    }[]): {
        /** 曲线点的 X 坐标。 */
        x: number;
        /** 曲线点的 Y 坐标。 */
        y: number;
        /** 曲线点的 Z 坐标。 */
        z: number;
        /** 齐次权重，固定为 1。 */
        w: number;
    };
    /**
     * 采样 NURBS 曲线，返回采样点数组。
     * @param controlPoints 控制点数组（带权重）。
     * @param knots 结点向量（为空时生成夹持均匀结点）。
     * @param degree 曲线阶数（degree）。
     * @param steps 采样步数。
     * @param form 曲线形式（"Open"、"Closed"、"Periodic"）。
     * @returns 采样点数组。
     */
    static sampleCurve(controlPoints: {
        /** 控制点的 X 坐标。 */
        x: number;
        /** 控制点的 Y 坐标。 */
        y: number;
        /** 控制点的 Z 坐标。 */
        z: number;
        /** 控制点权重。 */
        w: number;
    }[], knots: number[], degree: number, steps: number, form?: string): {
        /** 采样点的空间位置。 */
        pos: {
            /** 采样点的 X 坐标。 */
            x: number;
            /** 采样点的 Y 坐标。 */
            y: number;
            /** 采样点的 Z 坐标。 */
            z: number;
        };
        /** 归一化采样参数，范围为 0 到 1。 */
        t: number;
    }[];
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
    static sampleSurface(controlPoints: {
        /** 控制点的 X 坐标。 */
        x: number;
        /** 控制点的 Y 坐标。 */
        y: number;
        /** 控制点的 Z 坐标。 */
        z: number;
        /** 控制点权重。 */
        w: number;
    }[][], knotsU: number[], knotsV: number[], degreeU: number, degreeV: number, stepsU: number, stepsV: number, formU?: string, formV?: string): {
        /** 采样点的空间位置。 */
        pos: {
            /** 采样点的 X 坐标。 */
            x: number;
            /** 采样点的 Y 坐标。 */
            y: number;
            /** 采样点的 Z 坐标。 */
            z: number;
        };
        /** U 方向的归一化采样参数，范围为 0 到 1。 */
        u: number;
        /** V 方向的归一化采样参数，范围为 0 到 1。 */
        v: number;
    }[][];
}
export default NurbsUtils;
