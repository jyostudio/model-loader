export type Vec3 = [number, number, number];
/** 按行主序存储的 4×4 双精度矩阵。 */
export type Mat4 = Float64Array;
/** 创建 4×4 单位矩阵。 */
export declare function identityMat4(): Mat4;
/**
 * 将 4×4 矩阵复制为新的 Float64Array。
 * @param matrix 按行主序存放 16 个元素的源矩阵。
 */
export declare function cloneMat4(matrix: ArrayLike<number>): Mat4;
/**
 * 按行向量约定计算矩阵乘积 out = a × b。
 * @param a 左矩阵，按行主序存放 16 个元素。
 * @param b 右矩阵，按行主序存放 16 个元素。
 * @param out 可选的输出矩阵；与 a 或 b 别名时会自动使用临时副本避免覆盖。
 */
export declare function multiplyMat4(a: ArrayLike<number>, b: ArrayLike<number>, out?: Mat4): Mat4;
/**
 * 用带部分主元选取的 Gauss-Jordan 消元求 4×4 双精度逆矩阵。
 * @param matrix 待求逆的 4×4 矩阵。
 * @param context 矩阵奇异时写入 StepError 的上下文描述。
 */
export declare function invertMat4(matrix: ArrayLike<number>, context?: string): Mat4;
/**
 * 按行向量约定变换三维点 p' = p × matrix（含平移分量）。
 * @param matrix 4×4 变换矩阵。
 * @param p 待变换的三维点。
 */
export declare function transformPoint(matrix: ArrayLike<number>, p: Vec3): Vec3;
/**
 * 为由 location、axis 和 refDirection 定义的 AXIS2_PLACEMENT_3D 构造行向量放置矩阵；前三行为局部 X/Y/Z 轴，末行为原点。
 * @param location 局部原点坐标。
 * @param axis 可选的局部 Z 轴方向，缺省为 +Z。
 * @param refDirection 可选的局部 X 轴参考方向。
 * @param context 构造失败时写入 StepError 的上下文描述。
 */
export declare function buildAxis2Placement(location: Vec3, axis: Vec3 | null | undefined, refDirection: Vec3 | null | undefined, context?: string): Mat4;
/**
 * 按 ISO 10303-42 的 base_axis 语义构造 CARTESIAN_TRANSFORMATION_OPERATOR_3D 的行向量变换矩阵：axis3 为 Z 轴、axis1 投影为 X 轴、axis2 选择 Y 轴，并叠加统一缩放与局部原点平移。
 * @param axis1 可选的 X 轴参考方向。
 * @param axis2 可选的 Y 轴参考方向。
 * @param origin 局部原点坐标。
 * @param scale 可选的正统一缩放因子，缺省为 1。
 * @param axis3 可选的 Z 轴方向，缺省为 +Z。
 * @param context 构造失败时写入 StepError 的上下文描述。
 */
export declare function buildCartesianTransformationOperator3d(axis1: Vec3 | null | undefined, axis2: Vec3 | null | undefined, origin: Vec3, scale: number | null | undefined, axis3: Vec3 | null | undefined, context?: string): Mat4;
/**
 * 计算三点构成三角形的单位法线；退化或含非有限坐标时返回 null。
 * @param p0 三角形的第一个顶点。
 * @param p1 三角形的第二个顶点。
 * @param p2 三角形的第三个顶点。
 */
export declare function computeTriangleNormal(p0: Vec3, p1: Vec3, p2: Vec3): Vec3 | null;
/**
 * 用 Newell 方法计算多边形法线，返回归一化法线及原始模长；坐标无效或法线退化时返回 null。
 * @param points 按顺序排列的多边形顶点。
 */
export declare function computeNewellNormal(points: readonly Vec3[]): {
    /** 归一化后的 Newell 多边形法线。 */
    normal: Vec3;
    /** Newell 法向量缩放前的模长（与环面积成正比）。 */
    length: number;
} | null;
export interface PlanarTriangulationResult {
    /** 按工作顺序合并后的顶点：外环在前，随后依次为各孔洞顶点。 */
    points: Vec3[];
    /** 以 points 为索引的三角形列表，已恢复原始外环绕序。 */
    triangles: Array<[number, number, number]>;
    /** 三角化期间产生的警告消息。 */
    warnings: string[];
    /** 因退化或无效而被跳过的孔洞数量。 */
    skippedHoles: number;
    /** 经自相交分解修复的平面环数量。 */
    repairedSelfIntersections?: number;
}
/**
 * 对带可选孔洞的平面三维多边形进行三角化：使用 earcut 处理凹多边形与任意输入绕序，恢复原始外环绕序，失败时回退为外环扇形并记录警告。
 * @param outerInput 外环顶点序列。
 * @param holesInput 孔洞环列表。
 */
export declare function triangulatePlanarPolygon(outerInput: readonly Vec3[], holesInput: readonly Vec3[][]): PlanarTriangulationResult;
