export interface Point2D {
    /** X 坐标。 */
    x: number;
    /** Y 坐标。 */
    y: number;
}
export interface SliceRing2D {
    /** 闭合轮廓的顶点序列。 */
    points: Point2D[];
    /** 源多边形索引（用于填充三角形归组/材质回填）。 */
    polygonIndex: number;
}
export type SliceFillRule = "positive" | "nonzero" | "evenodd";
export interface SliceFillTriangle {
    /** 填充三角形的三个顶点索引。 */
    indices: [number, number, number];
    /** 填充三角形所属的源 polygon 索引。 */
    polygonIndex: number;
}
export interface SliceFillResult {
    /** 输出三角化使用的共享顶点坐标。 */
    points: Point2D[];
    /** 输出的填充三角形列表。 */
    triangles: SliceFillTriangle[];
    /** 实际使用的三角化方法（earcut 或 arrangement）。 */
    method: "earcut" | "arrangement";
    /** 参与三角化的有效环数量（清理后）。 */
    ringCount: number;
    /** 因退化为点或为空而被跳过的环数量。 */
    skippedDegenerateRingCount: number;
}
/**
 * 对一组闭合切片轮廓执行填充三角化。
 * @param rings 每个 polygon 的闭合轮廓点（不要求重复首点；由调用方保证按 segment 顺序闭合）。
 * @param [options] 三角化选项：填充规则与后端偏好。
 */
export declare function triangulateSliceRings(rings: SliceRing2D[], options?: {
    /** 填充规则（缺省为 positive：winding number > 0 视为内部）。 */
    fillRule?: SliceFillRule;
    /** 三角化方法偏好（auto 时自动选择 earcut 或 arrangement）。 */
    method?: "auto" | "earcut" | "arrangement";
}): SliceFillResult;
