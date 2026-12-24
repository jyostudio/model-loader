import type { Model } from "../../core/model.js";
import type { ModelLoadOptions } from "../../core/load-options.js";
import type { UsdComposedPrim, UsdLayer } from "./types.js";
export interface USDLoadOptions extends ModelLoadOptions {
    /**
     * 求值 `timeSamples` 使用的时间码；缺省时采用默认值或首个采样。
     */
    time?: number;
    /**
     * `time` 的别名，提供另一个时间码选项名。
     */
    timeCode?: number;
    /**
     * `time` 的等价别名（USD 风格命名）。
     */
    usdTime?: number;
    /**
     * 请求的材质用途（例如 `preview` / `full`）；缺省表示 allPurpose。
     */
    materialPurpose?: string;
    /**
     * 默认 CPU 细分级（用于 catmullClark/loop/bilinear，默认 1，最大 4）。
     */
    subdivisionLevel?: number;
    /**
     * 可选的几何 purpose 过滤列表（例如 `["render","default"]`）；缺省保留全部。
     */
    purposes?: string[];
    /**
     * BasisCurves/NurbsCurves/HermiteCurves 每个 span 的采样段数（默认 16）。
     */
    curveTessellation?: number;
    /**
     * NurbsPatch 曲面每个参数方向每个 span 的采样段数（默认 12）。
     */
    surfaceTessellation?: number;
    /**
     * 是否把曲线 prim 作为三角化圆管输出而不是线网格（默认 false）。
     */
    curvesAsTubes?: boolean;
}
export interface ResolvedTexture {
    /**
     * 纹理文件路径。
     */
    file: string;
    /**
     * 嵌入在传入数据中的纹理内容（字节或字符串）。
     */
    embeddedContent?: Uint8Array | string;
    /**
     * 从外部资源预取得到的纹理字节。
     */
    externalContent?: Uint8Array;
}
export interface UsdBuildEnvironment {
    /**
     * 根图层键。
     */
    rootKey: string;
    /**
     * 按图层键读取图层数据。
     *
     * @param key 图层键。
     */
    getLayer(key: string): UsdLayer | undefined;
    /**
     * 解析外部引用图层；可附带引用的图层时间偏移与缩放参数。
     *
     * @param fromKey 发起引用的图层键。
     * @param assetPath 引用图层的资源路径。
     * @param refOffset 引用的图层时间偏移（默认 0）。
     * @param refScale 引用的图层时间缩放（默认 1）。
     */
    resolveReferenceLayer(fromKey: string, assetPath: string, refOffset?: number, refScale?: number): {
        /**
         * 解析出的图层键。
         */
        key: string;
        /**
         * 解析出的图层数据。
         */
        layer: UsdLayer;
    } | undefined;
    /**
     * 解析纹理资源为 `ResolvedTexture`（文件路径以及可选的嵌入/外部字节）。
     *
     * @param fromKey 发起纹理引用的图层键。
     * @param assetPath 纹理资产路径。
     */
    resolveTexture(fromKey: string, assetPath: string): ResolvedTexture;
    /**
     * 可选的 `<UDIM>` 模板展开钩子，返回匹配的资产路径。
     *
     * @param fromKey 发起纹理引用的图层键。
     * @param template 含 `<UDIM>` 占位符的纹理路径模板。
     */
    findUdimTextureAssets?(fromKey: string, template: string): string[];
    /**
     * 构建过程中收集的非致命限制信息。
     */
    limitations: string[];
    /**
     * 解析外部资源期间观察的可选取消信号。
     */
    signal?: AbortSignal;
}
/**
 * 基于已组合的根图层与环境构建 Model。
 *
 * @param env 构建环境。
 * @param options 加载选项。
 * @param name 模型名称。
 */
export declare function buildUsdModel(env: UsdBuildEnvironment, options: USDLoadOptions, name: string): Model;
/**
 * 供测试与诊断使用的工具：在单一图层上组合根 prim（感知 defaultPrim）。
 *
 * @param layer 要组合的图层。
 * @param layerKey 图层键（默认 `<test>`）。
 */
export declare function composeUsdRootLayerForTest(layer: UsdLayer, layerKey?: string): UsdComposedPrim[];
