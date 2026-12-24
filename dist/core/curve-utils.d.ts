import { Vector3, Vector4 } from "@jyostudio/math";
/**
 * 曲线/曲面处理工具类。
 * 提供基矩阵、曲线/曲面评估与镶嵌。通用数学求值优先使用 `@jyostudio/math` 的样条实现，
 * 仅在需要自定义基矩阵/有理权重时使用通用矩阵/齐次求值路径。
 * @class
 */
export declare class CurveUtils {
    /** 默认曲线采样步数（可由调用方调整）。 */
    static defaultCurveSteps: number;
    /** 默认曲面每方向采样步数（可由调用方调整）。 */
    static defaultSurfaceSteps: number;
    /**
     * 获取 Bernstein（Bezier）基矩阵，支持任意次数。
     * @param degree 曲线的次数。
     * @returns n×n 基矩阵（n = degree + 1，行为 t 的降幂系数）。
     */
    static getBezierBasis(degree: number): number[];
    /**
     * 获取均匀 B 样条基矩阵（支持 1-3 次；更高次数由 Cox-de Boor 求值路径处理）。
     * @param degree 曲线的次数。
     * @returns n×n 基矩阵。
     */
    static getBSplineBasis(degree: number): number[];
    /**
     * 评估曲线上的点。
     * @param t 参数值，范围 [0, 1]。
     * @param degree 曲线的度数。
     * @param basis 曲线的基矩阵（为空时按 Bezier/Bernstein 默认基处理）。
     * @param controlPoints 控制点数组（x、y、z、w）。
     * @returns 评估得到的点。
     */
    static evaluateCurvePoint(t: number, degree: number, basis: number[], controlPoints: Vector4[]): Vector4;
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
    private static evaluateSurface;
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
    static evaluateSurfacePoint(u: number, v: number, degU: number, degV: number, basisU: number[], basisV: number[], controlPoints: Vector4[][]): Vector4;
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
    static evaluateSurfaceNormal(u: number, v: number, degU: number, degV: number, basisU: number[], basisV: number[], controlPoints: Vector4[][]): Vector3;
    /**
     * 向网格添加一条折线（顶点为 Vector4）。
     * @param mesh 接收顶点和线段的网格。
     * @param points 按顺序构成折线的点；为空时直接返回。
     */
    private static appendPolyline;
    /**
     * 曲线镶嵌处理。
     * @param mesh 网格对象。
     */
    static tessellateCurves(mesh: any): void;
    /**
     * 将曲面 trim/hole 的 curves2D 循环展开为参数空间多边形。
     * @param mesh 提供 `parameterVertices` 与 `curves2D` 的网格。
     * @param loops 由二维曲线索引组成的 trim 或 hole 循环列表。
     * @returns 参数空间多边形数组；只保留至少有三个顶点的循环。
     */
    private static buildParameterLoops;
    /**
     * 二维射线法判断点是否在多边形内（参数空间）。
     * @param x 待测点的 X 坐标。
     * @param y 待测点的 Y 坐标。
     * @param polygon 按顺序排列的多边形顶点。
     * @returns 点位于多边形内部时返回 `true`。
     */
    private static pointInPolygon;
    /**
     * 用鞋带公式计算二维多边形的有符号面积。
     * @param poly 按顺序排列的多边形顶点。
     * @returns 有符号面积；逆时针绕序为正，顺时针绕序为负。
     */
    private static polygonArea2;
    /**
     * 清理二维多边形：移除近似重合的相邻顶点，并去掉与首点重合的末点。
     * @param poly 原始多边形顶点，不会被修改。
     * @returns 清理后的顶点数组。
     */
    private static clean2DPolygon;
    /**
     * 用一条有向直线对二维多边形执行单侧裁剪。
     * @param poly 待裁剪的多边形顶点。
     * @param a 裁剪直线起点的 X、Y 坐标。
     * @param b 裁剪直线终点的 X、Y 坐标。
     * @param keepInside 为 `true` 时保留直线 a→b 左侧，为 `false` 时保留右侧。
     * @returns 裁剪后的多边形顶点。
     */
    private static clipHalfPlane;
    /**
     * 用 Sutherland–Hodgman 逐边裁剪求两个凸多边形的交集。
     * @param subject 待裁剪的多边形顶点。
     * @param clip 用作裁剪边界的凸多边形顶点。
     * @returns 交集多边形顶点；无交集时返回空数组。
     */
    private static intersectConvex2D;
    /**
     * 依次用凸孔洞的各条边裁剪多边形，收集孔洞之外仍保留的片段。
     * @param poly 原始多边形顶点。
     * @param hole 要减去的凸孔洞顶点。
     * @returns 孔洞外部的多边形片段；片段间可能重叠于裁剪边界。
     */
    private static subtractConvex2D;
    /**
     * 将简单多边形耳切为逆时针三角形（参数空间）。
     * @param poly 按顺序排列的二维多边形顶点。
     * @returns 由三个二维顶点组成的三角形数组；输入不足三个顶点时返回空数组。
     */
    static triangulate2D(poly: {
        /** 多边形顶点的 X 坐标。 */
        x: number;
        /** 多边形顶点的 Y 坐标。 */
        y: number;
    }[]): {
        /** 三角形顶点的 X 坐标。 */
        x: number;
        /** 三角形顶点的 Y 坐标。 */
        y: number;
    }[][];
    /**
     * 将一个曲面三角形裁剪到 trim 区域内并减去孔洞，再追加裁剪后的网格面与属性。
     * @param mesh 接收新顶点、UV、法线和面的网格。
     * @param tri 原始三角形的三个角记录，每项包含 `v`、`t`、`n` 索引和 `pu`、`pv` 参数坐标。
     * @param trimTris 参数空间中的凸 trim 三角形列表；为空时表示不裁剪。
     * @param holeTris 参数空间中的凸孔洞三角形列表。
     */
    static appendClippedSurfaceTriangle(mesh: any, tri: any[], trimTris: {
        /** 裁剪三角形顶点的 U 坐标。 */
        x: number;
        /** 裁剪三角形顶点的 V 坐标。 */
        y: number;
    }[][], holeTris: {
        /** 孔洞三角形顶点的 U 坐标。 */
        x: number;
        /** 孔洞三角形顶点的 V 坐标。 */
        y: number;
    }[][]): void;
    /**
     * 多控制网格 NURBS/B 样条曲面的镶嵌（统一使用 `NurbsUtils` 采样）。
     * @param mesh 接收镶嵌顶点、属性和面的网格。
     * @param surf 待镶嵌的曲面描述。
     * @param dimU U 方向的控制点数量。
     * @param dimV V 方向的控制点数量。
     * @param degreeU U 方向的次数。
     * @param degreeV V 方向的次数。
     */
    private static tessellateMultiPatchSurface;
    /**
     * 曲面镶嵌处理。
     * @param mesh 网格对象。
     */
    static tessellateSurfaces(mesh: any): void;
}
export default CurveUtils;
