/**
 * NURBS（非均匀有理B样条）处理工具类。
 * 提供 DeBoor 算法、findSpan 等 NURBS 评估功能。
 * @class
 */
export declare class NurbsUtils {
    /**
     * 齐次控制点接口。
     */
    static readonly HomogeneousPoint: {
        new (x: number, y: number, z: number, w?: number): {
            x: number;
            y: number;
            z: number;
            w: number;
        };
    };
    /**
     * 在结点向量中查找包含参数 u 的区间索引。
     * 实现参照 THREE.js NURBSUtils.findSpan。
     * @param p 曲线阶数（degree）。
     * @param u 参数值。
     * @param U 结点向量。
     * @returns 区间索引。
     */
    static findSpan(p: number, u: number, U: number[]): number;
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
        x: number;
        y: number;
        z: number;
        w: number;
    }[]): {
        x: number;
        y: number;
        z: number;
        w: number;
    };
    /**
     * 采样 NURBS 曲线，返回采样点数组。
     * @param controlPoints 控制点数组（带权重）。
     * @param knots 结点向量。
     * @param degree 曲线阶数。
     * @param steps 采样步数。
     * @param form 曲线形式（"Open"、"Closed"、"Periodic"）。
     * @returns 采样点数组。
     */
    static sampleCurve(controlPoints: {
        x: number;
        y: number;
        z: number;
        w: number;
    }[], knots: number[], degree: number, steps: number, form?: string): {
        pos: {
            x: number;
            y: number;
            z: number;
        };
        t: number;
    }[];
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
    static sampleSurface(controlPoints: {
        x: number;
        y: number;
        z: number;
        w: number;
    }[][], knotsU: number[], knotsV: number[], degreeU: number, degreeV: number, stepsU: number, stepsV: number): {
        pos: {
            x: number;
            y: number;
            z: number;
        };
        u: number;
        v: number;
    }[][];
}
export default NurbsUtils;
