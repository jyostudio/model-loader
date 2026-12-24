/**
 * KHR_animation_pointer 支持：RFC 6901 JSON Pointer 解析、目标分类/类型校验与属性轨道采样。
 *
 * 目标覆盖（与 glTF 2.0 Asset Object Model 对齐）：
 * - `/nodes/{i}/translation|rotation|scale|weights|weights/{j}`
 * - `/materials/{i}/alphaCutoff|emissiveFactor|normalTexture/scale|occlusionTexture/strength`
 * - `/materials/{i}/pbrMetallicRoughness/{baseColorFactor|metallicFactor|roughnessFactor}`
 * - 材质 KHR_texture_transform（核心与材质扩展 textureInfo 下）offset/rotation/scale
 * - 材质扩展数值参数（clearcoat/sheen/anisotropy/ior/specular/transmission/volume/
 *   iridescence/dispersion/emissive_strength/diffuse_transmission/pbrSpecularGlossiness）
 * - `/cameras/{i}/perspective/{aspectRatio|yfov|zfar|znear}` 与 orthographic 参数
 * - `/extensions/KHR_lights_punctual/lights/{i}/{color|intensity|range|spot/...}`
 * - `extras` 下的应用自定义路径（类型由 output accessor 推导）
 */
import type { AnimationChannelData, PropertyAnimationTrack, PropertyKeyframe } from "../../core/index.js";
/** KHR_animation_pointer 可指向的目标类别。 */
export type PointerTargetType = "nodeTRS" | "nodeWeights" | "nodeWeightElement" | "material" | "camera" | "light" | "extras";
/** 解析并校验后的 KHR_animation_pointer 目标描述。 */
export interface ResolvedAnimationPointer {
    /** 原始 KHR_animation_pointer JSON Pointer 字符串。 */
    pointer: string;
    /** 目标所属的类别。 */
    targetType: PointerTargetType;
    /** 规范化属性名（如 "translation"、"pbrMetallicRoughness.baseColorFactor"）。 */
    property: string;
    /** 输出数据的向量类型关键字。 */
    outputType?: "SCALAR" | "VEC2" | "VEC3" | "VEC4";
    /** 输出是否为四元数；采样时决定是否使用球面插值。 */
    isQuaternion?: boolean;
    /** 目标节点在 `nodes` 数组中的索引。 */
    nodeIndex?: number;
    /** 目标材质在 `materials` 数组中的索引。 */
    materialIndex?: number;
    /** 目标相机在 `cameras` 数组中的索引。 */
    cameraIndex?: number;
    /** 目标灯光在 `KHR_lights_punctual.lights` 中的索引。 */
    lightIndex?: number;
    /** 需要关联网格时使用的网格索引。 */
    meshIndex?: number;
    /** 具体 morph target 在权重数组中的索引。 */
    targetIndex?: number;
    /** 默认值/当前静态值（用于属性轨道文档字段）。 */
    staticValue?: number | number[];
    /** extras 等应用自定义目标：组件数与类型由 output accessor 推断。 */
    dynamic?: boolean;
    /** 可选的权重分量数（用于权重数组目标）。 */
    weightTargetCount?: number;
}
/** 由 KHR_animation_pointer 解析得到的属性动画轨道。 */
export interface GltfPropertyTrack extends PropertyAnimationTrack {
    /** KHR_animation_pointer 原始 JSON Pointer。 */
    pointer: string;
    /** 目标所属的类别。 */
    targetType: PointerTargetType;
    /** 目标类别的兼容别名，与 `targetType` 保持一致。 */
    targetKind: PointerTargetType;
    /** 轨道输出值的向量类型关键字。 */
    outputType: "SCALAR" | "VEC2" | "VEC3" | "VEC4";
    /** 每个采样值的分量数量。 */
    componentCount: number;
    /** 关键帧时间数组（秒）。 */
    times: Float32Array;
    /** 按关键帧存储的原始输出值数组。 */
    values: Float32Array;
    /** 关键帧插值模式。 */
    interpolation: "LINEAR" | "STEP" | "CUBICSPLINE";
    /** 原始动画通道数据，用于按源插值方式精确采样。 */
    channelData: AnimationChannelData;
    /** 所属动画片段的持续时间（秒）。 */
    duration: number;
    /** 输出是否为四元数；采样时决定是否使用球面插值。 */
    isQuaternion: boolean;
    /** 目标节点在 `nodes` 数组中的索引。 */
    nodeIndex?: number;
    /** 目标材质在 `materials` 数组中的索引。 */
    materialIndex?: number;
    /** 目标相机在 `cameras` 数组中的索引。 */
    cameraIndex?: number;
    /** 目标灯光在 `KHR_lights_punctual.lights` 中的索引。 */
    lightIndex?: number;
    /** 输出模型中的网格实例索引；轨道绑定到具体网格实例时设置。 */
    meshIndex?: number;
    /** 具体 morph target 在权重数组中的索引。 */
    targetIndex?: number;
    /** 源 glTF 文档中的网格索引。 */
    gltfMeshIndex?: number;
}
/**
 * 解析 RFC 6901 JSON Pointer 为已解码的引用 token 列表。
 * @param pointer 待解析的 JSON Pointer 字符串。
 * @param context 用于错误定位的上下文前缀。
 */
export declare function parseJsonPointer(pointer: string, context: string): string[];
/**
 * 依据 glTF 文档与目标索引，解析/校验一个 KHR_animation_pointer 目标。
 * `nodeInfo` 会收到节点索引 `nodeIndex`，并返回加载器已解析的节点 morph 信息与静态变换上下文。
 * @param doc 原始 glTF JSON 文档对象。
 * @param pointer 待解析的 KHR_animation_pointer JSON Pointer。
 * @param context 用于错误定位的上下文前缀。
 * @param nodeInfo 按节点索引查询节点上下文（是否带网格、morph target 数量、是否有静态矩阵及静止 TRS）的回调。
 */
export declare function resolveAnimationPointer(doc: Record<string, any>, pointer: string, context: string, nodeInfo: (nodeIndex: number) => {
    /** 节点是否引用带 morph target 的网格。 */
    hasMesh: boolean;
    /** 节点所引用网格的 morph target 数量。 */
    targetCount: number;
    /** 节点是否使用静态 `matrix` 而非 TRS 定义变换。 */
    hasStaticMatrix: boolean;
    /** 节点的静止平移向量。 */
    restTranslation: number[];
    /** 节点的静止旋转四元数。 */
    restRotation: number[];
    /** 节点的静止缩放向量。 */
    restScale: number[];
}): ResolvedAnimationPointer;
/** 采样通用属性通道所需的原始关键帧数据。 */
export interface PropertyChannelInput {
    /** 关键帧时间数组（秒）。 */
    times: ArrayLike<number>;
    /** 按关键帧顺序存储的输出值；`CUBICSPLINE` 每帧依次包含入切线、值和出切线。 */
    values: ArrayLike<number>;
    /** 每个关键帧值的分量数量。 */
    componentCount: number;
    /** 关键帧插值模式。 */
    interpolation: "LINEAR" | "STEP" | "CUBICSPLINE";
    /** 输出是否为四元数；为真且四分量时启用四元数归一化与球面插值。 */
    isQuaternion?: boolean;
}
/**
 * 以与 AnimationSampler 一致的方式对原始属性通道采样，返回长度为 componentCount 的新数组。
 * @param channel 原始属性关键帧通道。
 * @param rawTime 要采样的时间（秒）。
 * @param options 可选采样设置，用于控制循环回绕及回绕周期。
 */
export declare function samplePropertyChannel(channel: PropertyChannelInput, rawTime: number, options?: {
    /** 是否按周期对采样时间取模回绕。 */
    loop?: boolean;
    /** 回绕周期（秒）；省略时使用末个关键帧时间。 */
    duration?: number;
}): number[];
/**
 * 采样 KHR_animation_pointer 属性轨道，支持 LINEAR、STEP、CUBICSPLINE 与四元数球面插值。
 * `time` 超出范围时按 glTF 语义钳制首/尾值；`loop=true` 时按 `track.duration` 取模回绕。
 * @param track 属性动画轨道；存在 `channelData` 时优先使用其中的原始通道数据。
 * @param time 要采样的时间（秒）。
 * @param loop 是否按轨道持续时间循环回绕。
 */
export declare function sampleGltfPropertyTrack(track: Pick<GltfPropertyTrack, "times" | "values" | "componentCount" | "interpolation" | "channelData" | "duration" | "isQuaternion"> | PropertyAnimationTrack & {
    /** 可选的直接关键帧时间数组。 */
    times?: Float32Array;
    /** 可选的直接关键帧输出值数组。 */
    values?: Float32Array;
    /** 可选的每个采样值分量数量。 */
    componentCount?: number;
    /** 可选的关键帧插值模式。 */
    interpolation?: "LINEAR" | "STEP" | "CUBICSPLINE";
    /** 可选的原始动画通道数据。 */
    channelData?: AnimationChannelData;
    /** 可选的动画持续时间（秒），用于循环回绕。 */
    duration?: number;
    /** 可选的输出四元数标记。 */
    isQuaternion?: boolean;
}, time: number, loop?: boolean): number[];
/**
 * 在给定时间点采样属性通道，构造可写入 PropertyAnimationTrack 的关键帧列表。
 * @param track 待采样的原始属性通道。
 * @param times 要采样的时间数组（秒）。
 */
export declare function samplePropertyKeyframes(track: PropertyChannelInput, times: ArrayLike<number>): PropertyKeyframe[];
