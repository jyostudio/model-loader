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
 * 根据 prim 类型（BasisCurves / NurbsCurves / HermiteCurves）把控制点采样为带 UV 与宽度的折线几何。
 *
 * @param typeName 曲线 prim 的类型名。
 * @param read 按属性名读取 prim 属性值的回调。
 * @param context 出错时用于定位的上下文。
 * @param options 几何构建选项（每个 span 的采样段数）。
 */
export declare function buildCurveGeometry(typeName: string, read: ReadPrimValue, context: string, options?: CurveBuilderOptions): CurveGeometry;
/**
 * 在节点向量中查找包含参数 u 的节点区间索引（NURBS 求值用）；`n` 为控制点数量减一。
 *
 * @param n 控制点数量减一（最大控制点索引）。
 * @param degree 次数。
 * @param u 参数值。
 * @param knots 节点向量。
 */
export declare function findKnotSpan(n: number, degree: number, u: number, knots: number[]): number;
/**
 * 用 Cox-de Boor 递推计算 `span` 区间内、次数为 `degree` 的非零 B 样条基函数值（长度为 degree+1）。
 *
 * @param span 节点区间索引。
 * @param u 参数值。
 * @param degree 次数。
 * @param knots 节点向量。
 */
export declare function bsplineBasis(span: number, u: number, degree: number, knots: number[]): number[];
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
export declare function buildNurbsSurfaceGeometry(read: ReadPrimValue, context: string, options?: SurfaceBuilderOptions): PrimitiveGeometry;
/**
 * 解析 TetMesh 的四面体与表面三角面，计算四面体总数与总体积并返回网格几何。
 *
 * @param read 按属性名读取 prim 属性值的回调。
 * @param context 出错时用于定位的上下文。
 */
export declare function buildTetMeshGeometry(read: ReadPrimValue, context: string): PrimitiveGeometry & {
    /**
     * 四面体数量。
     */
    tetCount: number;
    /**
     * 所有四面体体积之和（`Σ |det| / 6`）。
     */
    tetrahedralVolume: number;
};
/**
 * 沿每条折线用平行输运标架生成圆管网格（平滑法线、角点 UV 与三角面）。
 *
 * @param curves 折线曲线几何。
 * @param radialSegments 管子横截面的径向分段数（至少 3、至多 64，默认 8）。
 */
export declare function buildCurveTubeGeometry(curves: CurveGeometry, radialSegments?: number): PrimitiveGeometry;
export {};
