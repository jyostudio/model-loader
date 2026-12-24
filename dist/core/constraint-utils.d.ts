import type { Model } from "./model";
/** FBX 约束静态求值工具（Position / Parent 基础语义，更新 SceneNode.worldTransform）。 */
export declare class ConstraintUtils {
    /**
     * 从 16 个连续元素构造行主序矩阵。
     * @param values 按行主序排列的 16 个矩阵元素。
     * @returns 使用这些元素构造的矩阵。
     */
    private static matrixFrom;
    /**
     * 读取节点世界变换的平移分量。
     * @param node 待读取变换的场景节点。
     * @returns 世界空间中的平移分量；节点没有世界变换时三个分量均为 0。
     */
    private static translationOf;
    /**
     * 对模型的约束做一次静态求值。
     * 支持 Position/Position From Positions 与 Parent（平移/局部偏移）；Rotation/Scale/Aim 轴部分近似处理。
     * @param model 待求值约束的模型；结果直接写回节点世界变换并同步到已烘焙的网格。
     */
    static evaluate(model: Model): void;
    /**
     * 将节点更新传播到子节点（local * parentWorld）。
     * @param model 包含场景节点层级的模型；各节点的 `worldTransform` 会被更新。
     */
    private static propagate;
    /**
     * 将节点世界变化回写到已烘焙网格顶点/法线，并更新 `meshWorldTransform` 以便幂等。
     * @param model 包含场景节点、网格及世界变换信息的模型。
     */
    private static writeBackMeshes;
}
export default ConstraintUtils;
