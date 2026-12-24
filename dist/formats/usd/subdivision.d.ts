/**
 * 针对 USD Mesh prim 的 CPU 细分曲面求值。
 *
 * 支持 Catmull-Clark（内部及边界/折痕规则）、Loop（三角形）
 * 与双线性/均匀线性细分。拐角属性（UV、颜色、authored 法线）
 * 会与位置一起做双线性插值。
 */
import type { Mesh } from "../../core/model.js";
export interface SubdivisionOptions {
    /**
     * 细分级别（迭代次数，会被限制在 0–4）。
     */
    level: number;
    /**
     * 边折痕锐度表：边键（`"a,b"`）→ 锐度值。
     */
    creaseSharpness?: Map<string, number>;
    /**
     * 顶点折角锐度表：顶点索引 → 锐度值。
     */
    cornerSharpness?: Map<number, number>;
    /**
     * 边界插值规则（对应 USD 的 `interpolateBoundary`）：`none`、`edgeOnly` 或 `edgeAndCorner`。
     */
    interpolateBoundary?: "none" | "edgeOnly" | "edgeAndCorner";
    /**
     * 细分后允许的最大面数上限。
     */
    maxFaces?: number;
    /**
     * 细分后允许的最大顶点数上限。
     */
    maxVertices?: number;
    /**
     * 用于收集细分过程非致命提示的数组。
     */
    limitations?: string[];
}
export interface SubdivisionResult {
    /**
     * 细分后（或保留的）网格。
     */
    mesh: Mesh;
    /**
     * 是否实际应用了细分。
     */
    applied: boolean;
    /**
     * 未应用细分时说明原因的限制信息。
     */
    limitation?: string;
}
/**
 * 对网格执行细分：支持 Catmull-Clark、Loop（仅三角形）以及双线性/均匀细分；当方案不支持或超出上限时，返回 `applied: false` 并附带限制说明。
 *
 * @param mesh 要细分的网格。
 * @param scheme 细分方案名（不区分大小写）。
 * @param options 细分选项（级别、锐度、上限等）。
 */
export declare function subdivideMesh(mesh: Mesh, scheme: string, options: SubdivisionOptions): SubdivisionResult;
