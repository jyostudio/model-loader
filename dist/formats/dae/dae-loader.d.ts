import { type AnimationClip, type Mesh, type Model } from "../../core/index.js";
import type { ModelLoadOptions } from "../../core/load-options.js";
type DaeInterpolation = "LINEAR" | "STEP" | "BEZIER" | "CARDINAL" | "HERMITE" | "BSPLINE" | "LINEAR_NORM";
export interface DaeSamplerDescriptor {
    /**
     * 来源 sampler 的 id（解析时缺少 id 会使用 label），用于标识与诊断原始曲线。
     */
    id: string;
    /**
     * 插值摘要：所有段同类型时是单个 `DaeInterpolation` 字符串，逐段不同时是插值数组（与 `segmentInterpolations` 一致）。
     */
    interpolation: DaeInterpolation | DaeInterpolation[];
    /**
     * 逐段插值类型数组，每段一项（`keyCount - 1` 段，单关键帧时 1 项），保留每段可能不同的曲线类型。
     */
    segmentInterpolations: DaeInterpolation[];
    /**
     * 每个关键帧的分量数（如标量权重 1、translate 3、完整矩阵 16）。
     */
    componentCount: number;
    /**
     * 关键帧数量，即 `times.length` 与 `values.length / componentCount`。
     */
    keyCount: number;
    /**
     * 按非递减顺序排列的关键帧时间（`Float32Array`），单位与动画时间轴一致。
     */
    times: Float32Array;
    /**
     * 展平的关键帧输出值（`Float32Array`，长度 `keyCount * componentCount`），按帧主序存放：第 k 帧第 c 个分量位于 `k * componentCount + c`。
     */
    values: Float32Array;
    /**
     * CARDINAL 插值的张力（对应 COLLADA `TENSION` 输入，默认 0）；CARDINAL 段未同时提供入/出切线时，切线按 `1 - tension` 缩放。
     */
    tension: number;
    /**
     * 可选的 `LINEAR_STEPS` 原始值（线性细分步数）；原 sampler 未提供该输入时为 `undefined`。
     */
    linearSteps?: number;
    /**
     * 可选的入切线数据；仅当原 sampler 提供 `IN_TANGENT` 输入时存在。
     */
    inTangents?: {
        /**
         * 入切线每帧是否带时间分量（宽度为 `componentCount + 1`，首分量是时间）。
         */
        hasTime: boolean;
        /**
         * 展平的入切线数据（`Float32Array`），长度 `keyCount * (componentCount + (hasTime ? 1 : 0))`；每帧先放时间（若有）再放各值分量的切线。
         */
        values: Float32Array;
    };
    /**
     * 可选的出切线数据；仅当原 sampler 提供 `OUT_TANGENT` 输入时存在。
     */
    outTangents?: {
        /**
         * 出切线每帧是否带时间分量（宽度为 `componentCount + 1`，首分量是时间）。
         */
        hasTime: boolean;
        /**
         * 展平的出切线数据（`Float32Array`），长度 `keyCount * (componentCount + (hasTime ? 1 : 0))`；每帧先放时间（若有）再放各值分量的切线。
         */
        values: Float32Array;
    };
}
/**
 * 按原始 COLLADA 曲线类型（LINEAR/STEP/BEZIER/HERMITE/CARDINAL/BSPLINE）精确求值 sampler 描述符。
 * 不依赖自适应重采样后的 LINEAR 轨道，适用于 nodeTracks.sourceSamplers / morph/property track 的 daeSampler。
 * @param descriptor 序列化后的 sampler 描述符；按其 `times`、`values`、`segmentInterpolations`/`interpolation` 与切线数据重建原曲线求值。
 * @param time 待求值的时间（与描述符 `times` 同单位）。
 * @param out 可选输出缓冲；长度不小于 `componentCount` 时写入其中（`Float64Array` 入参仍返回新的 `Float32Array`），否则新建 `Float32Array` 返回。
 */
export declare function sampleDaeSamplerDescriptor(descriptor: DaeSamplerDescriptor, time: number, out?: Float64Array | Float32Array): Float32Array;
export interface DAELoadMetadata {
    /**
     * 根 `<COLLADA>` 元素的 `version` 属性去空白后的原值，表示文档声明的 COLLADA 规范版本；属性缺失时为 `null`。
     */
    colladaVersion: string | null;
    /**
     * `colladaVersion` 的兼容别名，与前者指向同一个版本字符串；缺失时同为 `null`。
     */
    version: string | null;
    /**
     * `<asset><unit>` 解析出的单位描述对象：`name` 为文档单位名，`meter` 为每个文档单位对应的米数；缺少 `<asset>` 或 `<unit>` 时默认为 `{ name: "meter", meter: 1 }`。
     */
    unit: {
        /**
         * COLLADA `<unit name>` 声明的单位名称；未提供时回退为 `meter`。
         */
        name: string;
        /**
         * `<unit meter>` 声明的单位换算系数，表示 1 个文档长度单位等于多少米；必须大于 0，缺省为 1，非法值会在解析时报错。
         */
        meter: number;
    };
    /**
     * `metadata.unit.name` 的扁平别名，便于直接读取文档单位名称。
     */
    unitName: string;
    /**
     * `metadata.unit.meter` 的扁平别名，表示每个文档长度单位折合的米数（缺省为 1）。
     */
    unitMeter: number;
    /**
     * `<asset><up_axis>` 文本转大写后的上轴标识（如 `Y_UP`、`Z_UP`），缺失时默认为 `Y_UP`。
     */
    upAxis: string;
    /**
     * `<asset><contributor><author>` 的文本内容；元素缺失或内容为空时为 `null`。
     */
    author: string | null;
    /**
     * `<contributor><authoring_tool>` 的文本内容，缺失或为空时为 `null`；同一值也以 `authoring_tool`、`tool`、`tooling` 等兼容字段暴露。
     */
    authoringTool: string | null;
    /**
     * 把 `<asset><contributor>` 中解析到的作者、创作工具、版权、注释和源数据聚成一个对象；未出现或为空的字段不写入，`sourceData` 仅在至少有一项时出现。
     */
    contributor: {
        /**
         * contributor 中的作者文本，来自 `<contributor><author>`；为空时该可选字段不出现。
         */
        author?: string;
        /**
         * contributor 中的创作工具文本，来自 `<contributor><authoring_tool>`；为空时该可选字段不出现。
         */
        authoringTool?: string;
        /**
         * contributor 中的版权文本，来自 `<contributor><copyright>`；为空时该可选字段不出现。
         */
        copyright?: string;
        /**
         * contributor 中的注释文本，来自 `<contributor><comments>`；为空时该可选字段不出现。
         */
        comments?: string;
        /**
         * contributor 中所有非空 `<source_data>` 文本组成的数组；仅在至少有一项时出现。
         */
        sourceData?: string[];
    };
    /**
     * `<asset><created>` 的文本（去除首尾空白）；元素缺失或内容为空时为 `null`，此处不校验时间格式。
     */
    created: string | null;
    /**
     * `<asset><modified>` 的文本（去除首尾空白）；元素缺失或内容为空时为 `null`，此处不校验时间格式。
     */
    modified: string | null;
    /**
     * 解析器最终选中的 `<visual_scene>` 摘要：优先匹配 `<scene><instance_visual_scene url>` 的 id，未找到则回退到第一个可视场景；文档没有可视场景时为 `null`。
     */
    selectedVisualScene: {
        /**
         * 选中 `<visual_scene>` 的 `id` 属性；缺失时为 `null`。
         */
        id: string | null;
        /**
         * 选中 `<visual_scene>` 的 `name` 属性；未提供时回退为 id，二者都没有时为 `null`。
         */
        name: string | null;
    } | null;
    /**
     * 可选的兼容降级标记；当场景未实例化任何几何而解析器改为按单位变换输出 `library_geometries` 中全部几何时设为 `true`，同时记录告警。
     */
    fallbackUninstantiatedGeometries?: boolean;
    /**
     * 解析和 `load()` 纹理预取期间累积的非致命告警文本（如未解析引用、跳过的通道、纹理缺失）；由解析上下文与纹理预取分别去重后写入，加载流程继续。
     */
    warnings: string[];
    /**
     * 解析阶段及 `load()` 纹理预取期间记录的功能限制文本，例如不支持的 effect profile、未解析的 geometry 类型或不可用的纹理资源。
     */
    limitations: string[];
    /** 允许附加自定义的扩展元数据字段。 */
    [key: string]: any;
}
export type DaeJointMatrixInput = Float32Array | ArrayLike<number>[] | Array<{
    /**
     * `{ values }` 包装项中可选的关节全局矩阵数组，通常含 16 个数字；`readDaeJointMatrix` 会对非函数且带数值 `length` 的 `values` 优先解包。
     */
    values?: ArrayLike<number>;
}>;
/**
 * 对带有 DAE 多层 skin（mesh.skinLayers，inner -> outer）或单层 skin 的网格执行 CPU 蒙皮：
 * 逐层应用 L_layer(p) = Σ w_j * ((p * inverseBindMatrix[g_j]) * globalJointMatrix[g_j]) + bindShapeWeight * p，
 * 再按 inner -> outer 顺序组合各层。对于 fullInfluences 缺失的旧式单层 skin 退化使用 core jointOffsets/Indices/Weights。
 *
 * @returns Float32Array，每顶点 3 个 float（xyz），顶点顺序与 mesh.vertices 一致。
 * @param mesh 待蒙皮的网格：读取每顶点 4 个 float 的 `vertices`（取 xyz），并优先使用 `skinLayers`（inner → outer）或退回 `skin` 层；没有蒙皮层时仅复制位置。
 * @param globalJointMatrices 按关节槽位索引提供的当前全局关节矩阵，支持连续 `Float32Array`、数组中的逐个矩阵数组或 `{ values }` 包装。
 */
export declare function applyDaeSkinStack(mesh: Mesh, globalJointMatrices: DaeJointMatrixInput): Float32Array;
/**
 * 采样 clip.matrixTracks 中的一条精确矩阵轨道（或带 matrix/times/values 的轨道），
 * 返回 16 个 float 的 row-major 行向量局部矩阵。
 * @param track `clip.matrixTracks` 中的精确矩阵轨道，或直接传带 `times`、`values`、`componentCount` 的矩阵通道（也接受 `channelData` 包装）；缺少矩阵数据时返回单位矩阵。
 * @param time 采样时间，单位与轨道时间轴一致（DAE 通常为秒）。
 */
export declare function sampleDaeMatrixTrack(track: any, time: number): Float32Array;
/**
 * 采样 nodeTracks 中的一条轨道：优先 nodeTrack.matrix（含剪切等的精确局部矩阵），
 * 否则用 translation/rotation/scale 通道（与 AnimationSampler.sampleNode 相同的 TRS 语义）合成。
 * @param track `clip.nodeTracks` 中的节点轨道（或带相同字段的轨道对象），可含 `matrix` 精确通道，或 `translation`/`rotation`/`scale` 通道和 `rest*` 默认值。
 * @param time 采样时间，单位与轨道时间轴一致（DAE 通常为秒）。
 */
export declare function sampleDaeNodeTrack(track: any, time: number): Float32Array;
/**
 * 采样 clip 中所有有节点动画的节点局部变换：返回 Map<nodeIndex, Float32Array(16)>。
 * 对含剪切/矩阵/skew/lookat/多通道的节点使用精确 matrixTracks，不受 AnimationSampler 仅支持 TRS 的限制。
 * @param clip 包含 `nodeTracks` 或 `matrixTracks` 的动画片段（兼容普通对象）；两条轨道列表都为空时返回空 Map。
 * @param time 采样时间，单位与轨道时间轴一致（DAE 通常为秒）。
 */
export declare function sampleDaeClipNodeTransforms(clip: AnimationClip | any, time: number): Map<number, Float32Array>;
/** 采样一条 propertyTrack（相机镜头参数 / 灯光颜色、强度、衰减等）。
 * @param track `clip.propertyTracks` 中的属性轨道，或直接传带 `componentCount` 的通道数据（也支持 `channelData` 包装）；缺少数据时返回 0。
 * @param time 采样时间，单位与轨道时间轴一致（DAE 通常为秒）。
 */
export declare function sampleDaePropertyTrack(track: any, time: number): number | number[];
/**
 * 将 clip.propertyTracks 在指定时间应用到 model.cameras / model.lights，返回已应用的记录。
 * @param clip 带有 `propertyTracks` 的动画片段（兼容普通对象），每条轨道指定相机或灯光目标及规范属性名。
 * @param time 采样时间，单位与轨道时间轴一致（DAE 通常为秒）。
 * @param model 会被原地修改的模型；根据轨道的 `targetIndices` 或 `targetId` 定位 `cameras` / `lights` 中的实例并写入属性。
 */
export declare function applyDaePropertyTracks(clip: AnimationClip | any, time: number, model: Model): Array<{
    /**
     * 应用记录中的目标类别：`camera` 或 `light`，决定目标位于 `model.cameras` 还是 `model.lights`。
     */
    targetType: "camera" | "light";
    /**
     * 解析得到的相机或灯光资源 id，用于匹配模型实例，不是目标数组下标。
     */
    targetId: string;
    /**
     * 写入目标对象的规范属性名，例如相机的 `fieldOfViewX`/`nearPlane`、灯光的 `color`/`intensity`/`coneAngle`。
     */
    property: string;
    /**
     * 该目标在 `model.cameras` 或 `model.lights` 数组中的零基实例下标。
     */
    index: number;
    /**
     * 本次记录对应的采样值：相机与标量灯光属性为 number；灯光 `color` 在多分量时是数值数组，若采样为标量则此处保留标量（模型颜色仍按三个相同分量写入）。
     */
    value: number | number[];
}>;
/**
 * COLLADA (.dae) loader for both browser and Node.js environments.
 */
export declare class DAELoader {
    /**
 * 同步解析 COLLADA 文档（XML 文本或字节缓冲区）为统一的 `Model`，依次构建材质、几何、控制器、相机/灯光、场景节点与动画轨道并写入 `metadata`；外部纹理的异步预取只在 `load()` 中执行。
 * @param content 完整 COLLADA XML 文本，或包含其编码字节的 `ArrayBuffer`/`ArrayBufferView`；空输入、非法 XML 或根元素不是 `<COLLADA>` 时会抛错。
 * @param options 可选加载选项；`name` 用作模型名称（缺省为 `COLLADA`），`baseUrl` 会记录到 `metadata.baseUrl`。
 * @returns 包含 `format: "dae"`、解析后的场景/材质/蒙皮/动画片段及 `DAELoadMetadata` 诊断信息的 `Model`。
     */
    parse(content: string | ArrayBuffer | ArrayBufferView, options?: ModelLoadOptions): Model;
    /**
 * 异步读取并解析 DAE 文档：通过 `lookupResource` 从 URL、内存资源或自定义加载器取得主文档，调用 `parse()` 后记录 `sourceUrl`、`baseUrl` 和 `textureBaseUrl`，再预取材质引用的纹理并写入资源统计。
 * @param url 主文档 URL 或可由 `options.resources`/`resolveResource` 命中的资源键，必须是非空字符串。
 * @param options 加载选项；`fetch`、`resourceLoader`、`resources`、`resolveResource` 控制资源获取，`signal` 支持中止，`baseUrl` 覆盖相对路径基准，`name` 覆盖模型名，`format` 默认为 `dae`。
 * @returns 解析并完成纹理预取的 `Model`；主文档读取失败、输入无效或被 `AbortSignal` 取消时 Promise 拒绝。
     */
    load(url: string, options?: ModelLoadOptions): Promise<Model>;
}
export default DAELoader;
