import type { Vec2, Vec3 } from "./curves.js";
import { type StepSurfaceEvaluator } from "./surfaces.js";
import { signedArea2D } from "./polygon-repair.js";
export { signedArea2D };
export interface ParametricLoopInput {
    /** UV 参数域内的环顶点。 */
    points: Vec2[];
    /** 该环是否为外环；缺省时由调用方根据绕序或包含关系推断。 */
    isOuter?: boolean;
}
export interface TessellatedCorner {
    /** 角点的 UV 参数坐标。 */
    uv: Vec2;
    /** 角点对应的三维曲面点。 */
    point: Vec3;
    /** 角点处的曲面法线；在退化参数点（如极点）可为 null。 */
    normal: Vec3 | null;
}
export interface ParametricTessellationOptions {
    /** 待三角化的曲面求值器。 */
    surface: StepSurfaceEvaluator;
    /** 输入的边界环列表（外环与孔洞）。 */
    loops: ParametricLoopInput[];
    /** 输出三角形法线是否与曲面自然法线 cross(du, dv) 同向。 */
    facePositive: boolean;
    /** 弦高容差，按面的三维包围盒对角线取相对值（默认 5e-4）。 */
    chordTolerance?: number;
    /** UV 自适应细分的最大递归深度（默认 6）。 */
    maxDepth?: number;
    /** 三角形数量上限；达到后停止细分与输出，全局限制由调用方另行校验。 */
    maxTriangles?: number;
    /**
     * 回调输出一个已通过有效性检查的三角形。
     * @param a 第一个角点（含 UV、三维点与法线）。
     * @param b 第二个角点。
     * @param c 第三个角点。
     */
    emit(a: TessellatedCorner, b: TessellatedCorner, c: TessellatedCorner): void;
}
export interface ParametricTessellationResult {
    /** 是否至少成功输出了一个有效三角形。 */
    ok: boolean;
    /** 失败原因标识（如 no-valid-uv-points、all-triangles-degenerate）。 */
    reason?: string;
    /** 已输出的有效三角形数量。 */
    triangles: number;
    /** 因面积退化或坐标非有限而被跳过的三角形数量。 */
    skippedDegenerate: number;
    /** 因参数区域折叠（OFFSET_SURFACE 自相交裁剪）而丢弃的三角形数量。 */
    skippedInvalid: number;
    /** 因自相交而被分解的边界环数量。 */
    repairedSelfIntersections: number;
    /** 是否因达到 maxTriangles 预算而提前截断。 */
    truncated: boolean;
}
/**
 * 对非平面 STEP 面进行参数域三角化：清理并修复 UV 环，earcut 剖分后按弦高容差自适应细分，映射为精确曲面点与法线；折叠或无效参数区域会被裁剪。
 * @param options 曲面求值器、UV 边界环、朝向标志、弦高容差、细分深度与三角形预算等选项。
 */
export declare function tessellateParametricFace(options: ParametricTessellationOptions): ParametricTessellationResult;
