import { Vector3, Vector4 } from "@jyostudio/geometry";
import type { Mesh } from "../common";
/**
 * 曲线/曲面处理工具类。
 * 提供贝塞尔/B样条基矩阵、曲线/曲面点评估等功能。
 * @class
 */
export declare class CurveUtils {
    /**
     * 获取三次贝塞尔曲线的基矩阵。
     * @param degree 曲线的度数。
     * @returns 基矩阵数组。
     */
    static getBezierBasis(degree: number): number[];
    /**
     * 获取三次B样条曲线的基矩阵。
     * @param degree 曲线的度数。
     * @returns 基矩阵数组。
     */
    static getBSplineBasis(degree: number): number[];
    /**
     * 评估曲线上的点。
     * @param t 参数值，范围 [0, 1]。
     * @param degree 曲线的度数。
     * @param basis 曲线的基矩阵。
     * @param controlPoints 控制点数组。
     * @returns 评估得到的点。
     */
    static evaluateCurvePoint(t: number, degree: number, basis: number[], controlPoints: Vector4[]): Vector4;
    /**
     * 评估曲面上的点。
     * @param u U 参数值，范围 [0, 1]。
     * @param v V 参数值，范围 [0, 1]。
     * @param degU U 方向的度数。
     * @param degV V 方向的度数。
     * @param basisU U 方向的基矩阵。
     * @param basisV V 方向的基矩阵。
     * @param controlPoints 控制点二维数组。
     * @returns 评估得到的点。
     */
    static evaluateSurfacePoint(u: number, v: number, degU: number, degV: number, basisU: number[], basisV: number[], controlPoints: Vector4[][]): Vector4;
    /**
     * 评估曲面上的法线。
     * @param u U 参数值，范围 [0, 1]。
     * @param v V 参数值，范围 [0, 1]。
     * @param degU U 方向的度数。
     * @param degV V 方向的度数。
     * @param basisU U 方向的基矩阵。
     * @param basisV V 方向的基矩阵。
     * @param controlPoints 控制点二维数组。
     * @returns 评估得到的法线。
     */
    static evaluateSurfaceNormal(u: number, v: number, degU: number, degV: number, basisU: number[], basisV: number[], controlPoints: Vector4[][]): Vector3;
    /**
     * 曲线镶嵌处理。
     * @param mesh 网格对象。
     */
    static tessellateCurves(mesh: Mesh): void;
    /**
     * 曲面镶嵌处理。
     * @param mesh 网格对象。
     */
    static tessellateSurfaces(mesh: Mesh): void;
}
export default CurveUtils;
