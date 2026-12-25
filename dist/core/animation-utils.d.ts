import { Vector3, Matrix, Quaternion } from "@jyostudio/math";
import { MatrixPool, Vector3Pool, QuaternionPool } from "./pool";
/**
 * 表示一个骨骼的分解变换（缩放、旋转、平移）。
 */
export interface DecomposedTransform {
    /** 缩放分量 */
    scale: Vector3;
    /** 旋转分量（四元数） */
    rotation: Quaternion;
    /** 平移分量 */
    translation: Vector3;
}
/** 关键帧。 */
export interface Keyframe {
    /** 骨骼索引。 */
    boneIndex: number;
    /** 时间（毫秒或秒，取决于实现，通常建议秒）。 */
    time: number;
    /** 变换矩阵（解析输出为 Float32Array(16) 行主序；也兼容 Matrix）。 */
    transform: Matrix | Float32Array;
}
/** 动画通道插值模式（与 glTF 命名对齐）。 */
export type AnimationInterpolation = "LINEAR" | "STEP" | "CUBICSPLINE";
/**
 * 单个动画通道的原始采样数据。
 * - LINEAR / STEP：values 按关键帧顺序排列，每帧 componentCount 个分量；
 * - CUBICSPLINE：每帧依次为 [inTangent, value, outTangent]，每组 componentCount 个分量；
 * - rotation 通道为四元数 (x, y, z, w)，其余通道为 3 分量（或标量权重）。
 */
export interface AnimationChannelData {
    /** 关键帧时间数组，单位与动画片段时长一致；可能直接复用输入 buffer 的只读视图，调用方不应原地修改。 */
    times: Float32Array;
    /** 按关键帧顺序排列的通道分量；CUBICSPLINE 每帧按入切线、值、出切线排列；可能复用输入 buffer 的只读视图。 */
    values: Float32Array;
    /** 每个关键帧的分量数（旋转为 4，平移/缩放为 3，Morph 权重为 1）。 */
    componentCount: number;
    /** 通道采用的插值模式。 */
    interpolation: AnimationInterpolation;
}
/** 一个节点/骨骼的 TRS 原始通道集合与缺失通道的 rest 默认值。 */
export interface AnimationChannelSet {
    /** 缺少平移通道时使用的静止平移三分量。 */
    restTranslation?: ArrayLike<number>;
    /** 缺少旋转通道时使用的静止旋转四元数（x、y、z、w）。 */
    restRotation?: ArrayLike<number>;
    /** 缺少缩放通道时使用的静止缩放三分量。 */
    restScale?: ArrayLike<number>;
    /** 平移通道的原始采样数据。 */
    translation?: AnimationChannelData;
    /** 旋转通道的原始四元数采样数据。 */
    rotation?: AnimationChannelData;
    /** 缩放通道的原始采样数据。 */
    scale?: AnimationChannelData;
}
/** 骨骼（蒙皮关节）精确通道轨道。 */
export interface AnimationBoneTrack extends AnimationChannelSet {
    /** 该轨道对应的骨骼索引。 */
    boneIndex: number;
}
/** 非骨骼场景节点精确通道轨道。 */
export interface AnimationNodeTrack extends AnimationChannelSet {
    /** 节点在 `Model.nodes` 中的索引。 */
    nodeIndex: number;
    /** FBX 节点的标识 ID。 */
    nodeId?: string;
}
/** Morph 权重关键帧。 */
export interface MorphWeightKeyframe {
    /** 时间（秒）。 */
    time: number;
    /** Morph/DeformPercent 权重（0-1）。 */
    weight: number;
}
/** Morph 权重轨道。 */
export interface MorphWeightTrack {
    /** BlendShapeChannel 节点 ID。 */
    channelId?: string;
    /** BlendShapeChannel 名称。 */
    channel?: string;
    /** 时间采样权重。 */
    keyframes: MorphWeightKeyframe[];
    /** 可选：该 target 的精确权重采样通道（单分量，支持 STEP/CUBICSPLINE）。 */
    channelData?: AnimationChannelData;
}
/** 非骨骼场景节点关键帧。 */
export interface NodeKeyframe {
    /** 节点在 Model.nodes 中的索引。 */
    nodeIndex: number;
    /** FBX 节点 ID。 */
    nodeId?: string;
    /** 时间（秒）。 */
    time: number;
    /** 本地变换矩阵（16 float 行主序）。 */
    transform: Float32Array;
}
/** 通用属性动画关键帧（材质、相机/灯光等非 TRS 属性）。 */
export interface PropertyKeyframe {
    /** 时间（秒）。 */
    time: number;
    /** 属性值（标量 1 分量或向量 3 分量）。 */
    value: number[];
}
/** 通用属性动画轨道。 */
export interface PropertyAnimationTrack {
    /** 目标节点 ID。 */
    targetId?: string;
    /** 目标节点名称。 */
    targetName?: string;
    /** 属性名（如 FocalLength / Intensity / DiffuseColor）。 */
    property: string;
    /** 采样关键帧。 */
    keyframes: PropertyKeyframe[];
}
/** 动画片段。 */
export interface AnimationClip {
    /** 动画名称。 */
    name: string;
    /** 持续时间（秒）。 */
    duration: number;
    /** 骨骼关键帧列表。 */
    keyframes: Keyframe[];
    /** Morph / BlendShape 权重轨道。 */
    morphWeightTracks?: MorphWeightTrack[];
    /** 非骨骼场景节点动画关键帧。 */
    nodeKeyframes?: NodeKeyframe[];
    /** 通用属性动画轨道（材质/相机/灯光属性等）。 */
    propertyTracks?: PropertyAnimationTrack[];
    /** 可选：按原始插值模式求值的骨骼 TRS 通道（优先于 keyframes 线性采样）。 */
    boneTracks?: AnimationBoneTrack[];
    /** 可选：非骨骼节点的精确 TRS 通道（可通过 AnimationSampler.sampleNode 求值）。 */
    nodeTracks?: AnimationNodeTrack[];
}
/** 运行时蒙皮数据（对应 XNA SkinningData）。 */
export interface SkinningData {
    /** 动画片段字典 (动画名 -> 片段)。 */
    animationClips: {
        [name: string]: AnimationClip;
    };
    /** 绑定姿势矩阵（每骨骼 16 个 float，行主序，连续排列）。 */
    bindPose: Float32Array;
    /** 绑定逆矩阵（每骨骼 16 个 float，行主序，连续排列）。 */
    inverseBindPose: Float32Array;
    /** 骨骼层级（每个骨骼的父索引，根为 -1）。 */
    skeletonHierarchy: Int32Array;
    /** 骨骼名称列表。 */
    boneNames?: string[];
    /** FBX 变换继承模式：0=RrSs，1=RSrs，2=Rrs。 */
    inheritTypes?: Uint8Array;
}
/** 关节（骨骼）信息。 */
export interface JointInfo {
    /** 关节名称。 */
    name: string;
    /** 关节对应的模型 ID（字符串或数字）。 */
    id?: string | number;
    /** 绑定逆矩阵（世界空间）。 */
    inverseBindMatrix?: Matrix;
    /** 父关节的索引（在 joints 数组内），如果已知。 */
    parent?: number;
    /** 局部绑定变换（用于动画计算参考）。 */
    transform?: Matrix;
    /** FBX 簇的关节链接模式：Normalize / Additive / TotalOne。 */
    linkMode?: string;
    /** FBX Cluster TransformAssociateModel 原始矩阵（按需要用于补偿计算）。 */
    transformAssociateModel?: Float32Array;
}
/** 蒙皮信息。 */
export interface SkinInfo {
    /** 关节数组。 */
    joints: JointInfo[];
    /** 每顶点影响数据在扁平数组中的起始偏移（长度 = 顶点数 + 1，末尾为总影响数）。 */
    jointOffsets: Uint32Array;
    /** 扁平化关节索引（按顶点顺序连续排列）。 */
    jointIndices: Uint32Array;
    /** 扁平化权重（与 jointIndices 一一对应）。 */
    jointWeights: Float32Array;
}
/**
 * 动画采样器类，用于在任意时间点对动画关键帧进行平滑插值。
 *
 * 用于解决 requestAnimationFrame（60fps/120fps/144fps）与模型动画帧率（通常 24fps/30fps）不匹配
 * 导致的动画跳变问题。
 *
 * 鲁棒性约定：
 * - time 必须为有限数值，否则抛出 RangeError；
 * - 空通道、长度不足、分量数不匹配、时间未按非递减排列或包含 NaN/Infinity 的通道视为缺失，
 *   回落 restTranslation/restRotation/restScale（缺失时用 0/identity/1）；
 * - rest 中的非有限分量替换为对应默认值，零长度/非有限四元数归一化为 identity；
 * - 所有采样输出矩阵的元素均为有限数值。
 *
 * @example
 * ```typescript
 * // 创建动画采样器
 * const sampler = new AnimationSampler(model.animationClips['Walk'], model.skinningData.skeletonHierarchy.length);
 *
 * // 在 requestAnimationFrame 中使用
 * function animate(timestamp: number) {
 *     const time = (timestamp / 1000) % sampler.duration; // 转换为秒并循环
 *     const transforms = sampler.sample(time);
 *     // 使用 transforms 更新骨骼
 *     requestAnimationFrame(animate);
 * }
 * ```
 */
export declare class AnimationSampler {
    /** 动画片段 */
    private clip;
    /** 骨骼数量 */
    private boneCount;
    /** 按骨骼索引组织的关键帧列表（已按时间排序） */
    private keyframesByBone;
    /** 是否已从 `clip.keyframes` 建立旧式关键帧索引；按需建立，避免仅用精确轨道时触发惰性烘焙。 */
    private keyframesIndexed;
    /** `clip.keyframes` 是否由精确 `boneTracks` 派生（可由精确轨道完整替代）。 */
    private readonly legacyKeyframesDerivedFromTracks;
    /** 按骨骼索引组织的、已校验的精确通道轨道（支持 STEP/CUBICSPLINE 原样求值） */
    private boneTracks;
    /** 按节点索引组织的、已校验的精确通道轨道（非骨骼节点） */
    private nodeTracks;
    /** 缓存的分解变换 */
    private decomposedCache;
    /** Matrix 对象池 */
    private matrixPool;
    /** Vector3 对象池 */
    private vector3Pool;
    /** Quaternion 对象池 */
    private quaternionPool;
    /** 临时插值结果：缩放 */
    private tempScale;
    /** 临时插值结果：旋转 */
    private tempRotation;
    /** 临时插值结果：平移 */
    private tempTranslation;
    /** 通道采样复用的分量缓冲（最多 4 分量：TRS 3/4/3，权重 1）。 */
    private readonly channelScratch;
    /** Morph 权重通道的校验结果缓存（含无效通道的 null 结果）。 */
    private readonly morphChannelCache;
    /**
     * 创建动画采样器。
     * @param clip 动画片段
     * @param boneCount 骨骼数量
     */
    constructor(clip: AnimationClip, boneCount: number);
    /**
     * 获取动画持续时间（秒）。
     */
    get duration(): number;
    /**
     * 获取动画名称。
     */
    get name(): string;
    /**
     * 在指定时间点采样动画，返回所有骨骼的插值变换矩阵。
     * @param time 时间点（秒），会自动处理循环
     * @param loop 是否循环播放，默认为 true
     * @returns 骨骼索引到变换矩阵的映射
     * @throws {RangeError} 当 time 不是有限数值时抛出
     */
    sample(time: number, loop?: boolean): Map<number, Matrix>;
    /**
     * 按需建立 `clip.keyframes` 的按骨骼索引（只触发一次惰性烘焙）。
     * @param boneIdx 要读取关键帧列表的骨骼索引。
     * @returns 该骨骼按时间排序的关键帧列表；不存在时为空数组。
     */
    private getLegacyKeyframesForBone;
    /**
     * 采样非骨骼场景节点在指定时间点的本地变换。
     * 仅当 clip.nodeTracks 中存在该节点时返回矩阵；否则返回 undefined。
     * @param nodeIndex 非骨骼节点在 `Model.nodes` 中的索引。
     * @param time 时间点（秒）；循环模式下按动画时长取模。
     * @param loop 是否循环播放，默认 `true`。
     * @returns 该节点的本地变换矩阵；没有对应节点轨道时返回 `undefined`。
     * @throws {RangeError} 当 time 不是有限数值时抛出
     */
    sampleNode(nodeIndex: number, time: number, loop?: boolean): Matrix | undefined;
    /**
     * 采样所有非骨骼节点轨道。
     * @param time 时间点（秒）；循环模式下按动画时长取模。
     * @param loop 是否循环播放，默认 `true`。
     * @returns 节点索引到本地变换矩阵的映射。
     * @throws {RangeError} 当 time 不是有限数值时抛出
     */
    sampleAllNodes(time: number, loop?: boolean): Map<number, Matrix>;
    /**
     * 采样 Morph 权重轨道。若轨道带有效的单分量 channel，则按其插值模式精确求值；
     * 否则对 keyframes 做首尾钳制的线性插值。
     * @param track 待采样的 Morph 权重轨道。
     * @param time 时间点（秒）；循环模式下按动画时长取模。
     * @param loop 是否循环播放，默认 `true`。
     * @returns 采样得到的 Morph 权重；轨道无有效数据时返回 0。
     * @throws {RangeError} 当 time 不是有限数值时抛出
     */
    sampleMorphWeight(track: MorphWeightTrack, time: number, loop?: boolean): number;
    /**
     * 无有效通道时，对 Morph 权重关键帧做首尾钳制的线性插值。
     * @param keys 按时间递增排列的 Morph 权重关键帧。
     * @param time 时间点（秒）；循环模式下按动画时长取模。
     * @param loop 是否循环播放。
     * @returns 插值得到的权重；没有关键帧时返回 0。
     */
    private sampleMorphKeyframes;
    /**
     * 按动画时长规范化采样时间：循环时对时长取模，非循环时钳制到有效区间。
     * @param time 原始采样时间（秒）。
     * @param loop 是否循环播放。
     * @returns 落在 [0, duration] 内的有效采样时间；时长无效时返回 0。
     */
    private normalizeTime;
    /**
     * 从已编译的 TRS 通道集合采样并组合为变换矩阵；缺失或无效的分量使用静止值。
     * @param track 已校验并净化 rest 的通道集合。
     * @param time 已规范化的采样时间（秒）。
     * @param loop 是否循环播放，用于通道边界处的回绕插值。
     * @returns 从矩阵池获取并写入结果的变换矩阵。
     */
    private sampleChannelSet;
    /**
     * 采样单个通道到分量缓冲；通道无效、采样结果非有限或 s 非有限时返回 false（调用方回落 rest/keyframes）。
     * @param channel 已编译并校验的通道。
     * @param time 已规范化的采样时间（秒）。
     * @param loop 是否循环播放，用于首尾边界处的回绕插值。
     * @param out 接收分量结果的临时缓冲。
     * @returns 成功写入全为有限值的分量时返回 `true`。
     */
    private evaluateChannel;
    /**
     * 在 [lo, hi] 关键帧区间（或回绕区间）内求值，直接写入 out 缓冲。
     * @param channel 已编译并校验的通道。
     * @param lo 区间左端关键帧索引。
     * @param hi 区间右端关键帧索引；回绕时可为 0。
     * @param s 区间内的归一化插值因子。
     * @param out 接收分量结果的临时缓冲。
     * @returns 成功写入全为有限值的分量时返回 `true`。
     */
    private evaluateChannelSegment;
    /**
     * 读取单个关键帧值（CUBICSPLINE 取中间 value 分量），旋转值归一化后写入 out。
     * @param channel 已编译并校验的通道。
     * @param keyIndex 要读取的关键帧索引。
     * @param out 接收分量结果的临时缓冲。
     */
    private readChannelKey;
    /**
     * 采样单个骨骼在指定时间点的变换。
     * @param keyframes 该骨骼的关键帧列表（已排序）
     * @param time 时间点
     * @param loop 是否循环
     * @returns 插值后的变换矩阵
     */
    private sampleBone;
    /**
     * 在两个关键帧之间进行插值。
     * @param prev 前一个关键帧
     * @param next 后一个关键帧
     * @param t 插值因子 [0, 1]
     * @returns 插值后的变换矩阵
     */
    private interpolateKeyframes;
    /**
     * 获取关键帧的分解变换（带缓存）。
     * @param keyframe 要分解的关键帧。
     * @returns 缓存的或新计算的缩放、旋转、平移分量。
     */
    private getDecomposed;
    /**
     * 将变换数据转换为 Matrix 对象。非有限变换回退为单位矩阵。
     * @param transform 矩阵实例、普通数值数组或 Float32Array 矩阵数据。
     * @returns `transform` 本身（若为元素全有限的矩阵）或从对象池获取的矩阵；数据无效时为池化单位矩阵。
     */
    private getMatrix;
    /**
     * 分解矩阵为缩放、旋转、平移分量。
     * @param matrix 待分解的矩阵对象。
     * @returns 由对象池对象组成的缩放、旋转、平移分量；无法直接分解时使用归一化线性基近似旋转。
     */
    private decomposeMatrix;
    /**
     * 清除缓存（当需要重新计算时调用）。
     */
    clearCache(): void;
    /**
     * 获取 Matrix 对象池，用于外部归还不再使用的矩阵。
     *
     * @example
     * ```typescript
     * const transforms = sampler.sample(time);
     * // 使用完 transforms 后，可以归还矩阵到池中
     * for (const [_, matrix] of transforms) {
     *     sampler.pool.release(matrix);
     * }
     * ```
     */
    get pool(): MatrixPool;
    /**
     * 获取 Vector3 对象池。
     */
    get vector3PoolRef(): Vector3Pool;
    /**
     * 获取 Quaternion 对象池。
     */
    get quaternionPoolRef(): QuaternionPool;
}
