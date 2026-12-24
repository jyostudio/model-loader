/**
 * 3MF Beam Lattice clipping 与 Boolean 扩展共用的稳健 BSP CSG（并/差/交）。
 *
 * 实现思路沿用经典 BSP CSG（csg.js / IGES 模块），但：
 * - 每个源三角形携带类型化 payload（用于保留梁/裁剪网格的材质属性 spec）；
 * - 迭代式构建/遍历避免深递归栈溢出，带深度与多边形数量保护；
 * - 多边形在布尔运算中保持平面与绕序，输出凸多边形保持源 payload。
 */
export interface CsgVec3 {
    /** 向量 X 分量。 */
    x: number;
    /** 向量 Y 分量。 */
    y: number;
    /** 向量 Z 分量。 */
    z: number;
}
export type CsgOperation = "union" | "subtract" | "intersect";
export interface CsgTriangleInput<P> {
    /** 三角形第一个顶点。 */
    a: CsgVec3;
    /** 三角形第二个顶点。 */
    b: CsgVec3;
    /** 三角形第三个顶点。 */
    c: CsgVec3;
    /** 随三角形保留的类型化载荷（如材质属性 spec）。 */
    prop: P;
}
export interface CsgResultPolygon<P> {
    /** 多边形顶点（按绕序排列，首尾不重复）。 */
    vertices: CsgVec3[];
    /** 来源三角形的载荷，用于回填材质/属性。 */
    prop: P;
}
export interface CsgStats {
    /** 输入 A 中有效（非退化）的三角形数。 */
    inputPolygonsA: number;
    /** 输入 B 中有效（非退化）的三角形数。 */
    inputPolygonsB: number;
    /** 运算输出的多边形数。 */
    outputPolygons: number;
    /** 输出多边形按扇形三角化后的三角形数。 */
    outputTriangles: number;
    /** 输出多边形的顶点总数。 */
    outputVertices: number;
    /** 因退化被跳过的输入三角形数。 */
    skippedDegenerateInputs: number;
}
export interface CsgOptions {
    /** BSP 树中允许保留的多边形总数上限（默认 400000）。 */
    maxPolygons?: number;
    /** 构建/遍历过程中的周期性回调，可用于取消或让出执行权。 */
    onIteration?: () => void;
}
/**
 * 对两组带 payload 的三角形执行 CSG 运算。
 * 输出多边形保留其来源三角形 payload（A 侧或 B 侧），可直接回填材质/属性。
 * @param trianglesA A 组三角形。
 * @param trianglesB B 组三角形。
 * @param operation 布尔运算类型。
 * @param [options] 安全上限与迭代回调等选项（可选）。
 */
export declare function csgOperate<P>(trianglesA: CsgTriangleInput<P>[], trianglesB: CsgTriangleInput<P>[], operation: CsgOperation, options?: CsgOptions): {
    /** 输出多边形列表（保留来源 payload）。 */
    polygons: CsgResultPolygon<P>[];
    /** 输入/输出与跳过数量的统计信息。 */
    stats: CsgStats;
};
/**
 * 由 CSG 多边形（凸多边形）扇形三角化为三角形索引/顶点列表。
 * @param polygons CSG 输出的凸多边形列表。
 */
export declare function triangulateCsgPolygons<P>(polygons: CsgResultPolygon<P>[]): {
    /** 三角形顶点坐标的扁平数组（每顶点 x、y、z 三个数）。 */
    positions: number[];
    /** 三角形列表，每个三角形带顶点下标与来源载荷。 */
    triangles: Array<{
        /** 三角形的三个顶点索引。 */
        indices: [number, number, number];
        /** 该三角形的来源载荷。 */
        prop: P;
    }>;
};
/**
 * 计算闭合网格的 signed volume（用于绕序/朝向校验）。
 * @param positions 顶点坐标扁平数组（每顶点 3 个分量）。
 * @param indices 三角形顶点索引（每三个一组）。
 */
export declare function signedVolumeFromTriangles(positions: ArrayLike<number>, indices: ArrayLike<number>): number;
