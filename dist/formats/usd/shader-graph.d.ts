/**
 * 对连接到 UsdPreviewSurface 的常见 UsdShade 着色器图做静态求值。
 *
 * UsdUVTexture 的输出保留为纹理绑定（带 scale/bias、fallback、
 * wrap/colorSpace 与 2D 变换栈元数据）。数学节点结合常量/primvar/
 * fallback 值求值；无法静态求值的程序化节点记录为限制。
 */
import type { UsdComposedPrim } from "./types.js";
export interface ShaderGraphHost {
    /**
     * 求值使用的时间码（可选）。
     */
    time?: number;
    /**
     * 收集求值过程中非致命限制的数组。
     */
    limitations: string[];
    /**
     * 在材质 prim 的上下文中解析连接目标 prim 路径。
     *
     * @param materialPrim 当前材质 prim。
     * @param materialPath 当前材质的组合路径（用于诊断）。
     * @param targetPath 连接中引用的目标 prim 路径。
     */
    resolvePrim(materialPrim: UsdComposedPrim, materialPath: string, targetPath: string): UsdComposedPrim | undefined;
    /**
     * 读取属性在给定时间下的有效值。
     *
     * @param prim 目标 prim。
     * @param propName 属性名。
     */
    effective(prim: UsdComposedPrim, propName: string): any;
    /**
     * 可选的像素采样器，UsdUVTexture 在求常量 UV 时用它取样。
     *
     * @param node 纹理节点 prim。
     * @param outputName 请求的输出名（例如 `outputs:rgb`）。
     * @param options 采样选项（st、fallback、scale、bias、wrapS/wrapT、colorspace）。
     */
    sampleTexture?(node: UsdComposedPrim, outputName: string, options: {
        /**
         * 纹理坐标。
         */
        st?: number[];
        /**
         * 纹理不可用时的回退颜色。
         */
        fallback?: number[];
        /**
         * 采样结果的逐通道缩放系数。
         */
        scale?: number[];
        /**
         * 采样结果的逐通道偏移量。
         */
        bias?: number[];
        /**
         * S 方向的 wrap 模式。
         */
        wrapS?: string;
        /**
         * T 方向的 wrap 模式。
         */
        wrapT?: string;
        /**
         * 源色彩空间。
         */
        colorspace?: string;
    }): number[] | undefined;
}
export interface TextureBindingInfo {
    /**
     * 纹理节点 prim。
     */
    texturePrim: UsdComposedPrim;
    /**
     * 纹理输出名。
     */
    outputName: string;
    /**
     * 传给纹理绑定的选项（由 `describeTexture` 生成）。
     */
    textureOptions: Record<string, any>;
}
export interface MaterialGraphResult {
    /**
     * 材质输入名到求值结果的映射。
     */
    values: Record<string, any>;
    /**
     * 每个材质输入连接到的纹理绑定列表。
     */
    texturesByInput: Map<string, TextureBindingInfo[]>;
    /**
     * 已参与求值的着色器节点 `info:id` 列表。
     */
    evaluatedNodes: string[];
}
export interface UVTransformInfo {
    /**
     * 提供 UV 的 primvar 名称。
     */
    uvSet?: string;
    /**
     * 2D 平移分量 `[tx, ty]`。
     */
    translation: [number, number];
    /**
     * 2D 缩放分量 `[sx, sy]`。
     */
    scaling: [number, number];
    /**
     * 2D 旋转角度（度）。
     */
    rotation: number;
    /**
     * 合成后的 2D 仿射矩阵 `[a, b, c, d, tx, ty]`。
     */
    matrix: [number, number, number, number, number, number];
}
/**
 * 求值来自 UsdPreviewSurface 的常用 shader graph：返回各材质输入的值、每个输入的纹理绑定以及已求值的节点。
 *
 * @param shaderPrim UsdPreviewSurface 着色器 prim。
 * @param materialPrim 所属材质 prim。
 * @param materialPath 材质组合路径（用于诊断）。
 * @param host 求值宿主。
 */
export declare function evaluateMaterialGraph(shaderPrim: UsdComposedPrim, materialPrim: UsdComposedPrim, materialPath: string, host: ShaderGraphHost): MaterialGraphResult;
