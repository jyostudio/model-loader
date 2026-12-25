import { Vector3, Matrix, Quaternion } from "@jyostudio/math";
import { MatrixPool, Vector3Pool, QuaternionPool } from "./pool";
import { isKeyframesDerivedFromTracks } from "./lazy-property";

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
    animationClips: { [name: string]: AnimationClip };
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

/** 经过校验、可安全逐帧采样的通道（只读视图；原始通道数据视为不可变）。 */
interface CompiledChannel {
    /** 校验后的关键帧时间视图。 */
    readonly times: ArrayLike<number>;
    /** 校验后的通道分量视图。 */
    readonly values: ArrayLike<number>;
    /** 每个关键帧的分量数。 */
    readonly componentCount: number;
    /** 归一化后的通道插值模式。 */
    readonly interpolation: AnimationInterpolation;
    /** 关键帧数量。 */
    readonly keyCount: number;
    /** 是否按四元数旋转通道处理。 */
    readonly rotation: boolean;
}

/** 经过校验与 rest 净化的 TRS 通道集合。 */
interface CompiledChannelSet {
    /** 校验后的平移通道；缺失或无效时为 `null`。 */
    readonly translation: CompiledChannel | null;
    /** 校验后的旋转通道；缺失或无效时为 `null`。 */
    readonly rotation: CompiledChannel | null;
    /** 校验后的缩放通道；缺失或无效时为 `null`。 */
    readonly scale: CompiledChannel | null;
    /** 净化后的静止平移三分量。 */
    readonly restTranslation: readonly [number, number, number];
    /** 净化并归一化后的静止旋转四元数。 */
    readonly restRotation: readonly [number, number, number, number];
    /** 净化后的静止缩放三分量。 */
    readonly restScale: readonly [number, number, number];
}

const DEFAULT_TRANSLATION: readonly [number, number, number] = [0, 0, 0];
const DEFAULT_ROTATION: readonly [number, number, number, number] = [0, 0, 0, 1];
const DEFAULT_SCALE: readonly [number, number, number] = [1, 1, 1];
const QUATERNION_EPSILON = 1e-20;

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
export class AnimationSampler {
    /** 动画片段 */
    private clip: AnimationClip;
    
    /** 骨骼数量 */
    private boneCount: number;
    
    /** 按骨骼索引组织的关键帧列表（已按时间排序） */
    private keyframesByBone: Map<number, Keyframe[]>;

    /** 是否已从 `clip.keyframes` 建立旧式关键帧索引；按需建立，避免仅用精确轨道时触发惰性烘焙。 */
    private keyframesIndexed: boolean = false;

    /** `clip.keyframes` 是否由精确 `boneTracks` 派生（可由精确轨道完整替代）。 */
    private readonly legacyKeyframesDerivedFromTracks: boolean;

    /** 按骨骼索引组织的、已校验的精确通道轨道（支持 STEP/CUBICSPLINE 原样求值） */
    private boneTracks: Map<number, CompiledChannelSet>;

    /** 按节点索引组织的、已校验的精确通道轨道（非骨骼节点） */
    private nodeTracks: Map<number, CompiledChannelSet>;
    
    /** 缓存的分解变换 */
    private decomposedCache: Map<Keyframe, DecomposedTransform>;
    
    /** Matrix 对象池 */
    private matrixPool: MatrixPool;
    
    /** Vector3 对象池 */
    private vector3Pool: Vector3Pool;
    
    /** Quaternion 对象池 */
    private quaternionPool: QuaternionPool;
    
    /** 临时插值结果：缩放 */
    private tempScale: Vector3;
    
    /** 临时插值结果：旋转 */
    private tempRotation: Quaternion;
    
    /** 临时插值结果：平移 */
    private tempTranslation: Vector3;

    /** 通道采样复用的分量缓冲（最多 4 分量：TRS 3/4/3，权重 1）。 */
    private readonly channelScratch: Float64Array = new Float64Array(4);

    /** Morph 权重通道的校验结果缓存（含无效通道的 null 结果）。 */
    private readonly morphChannelCache: WeakMap<AnimationChannelData, CompiledChannel | null> = new WeakMap();

    /**
     * 创建动画采样器。
     * @param clip 动画片段
     * @param boneCount 骨骼数量
     */
    constructor(clip: AnimationClip, boneCount: number) {
        this.clip = clip;
        this.boneCount = boneCount;
        this.keyframesByBone = new Map();
        this.legacyKeyframesDerivedFromTracks = isKeyframesDerivedFromTracks(clip);
        this.boneTracks = new Map();
        this.nodeTracks = new Map();
        this.decomposedCache = new Map();
        this.matrixPool = new MatrixPool(boneCount * 4); // 预估每帧需要的临时矩阵数量
        this.vector3Pool = new Vector3Pool(boneCount * 2);
        this.quaternionPool = new QuaternionPool(boneCount);
        
        // 预分配临时插值结果对象（避免在每帧插值时创建）
        this.tempScale = new Vector3(1, 1, 1);
        this.tempRotation = new Quaternion(0, 0, 0, 1);
        this.tempTranslation = new Vector3(0, 0, 0);
        
        // 旧式关键帧索引推迟到确实需要时再建立（见 getLegacyKeyframesForBone）。
        for (const track of clip.boneTracks ?? []) {
            this.boneTracks.set(track.boneIndex, compileChannelSet(track));
        }
        for (const track of clip.nodeTracks ?? []) {
            this.nodeTracks.set(track.nodeIndex, compileChannelSet(track));
        }
    }

    /**
     * 获取动画持续时间（秒）。
     */
    get duration(): number {
        return this.clip.duration;
    }

    /**
     * 获取动画名称。
     */
    get name(): string {
        return this.clip.name;
    }

    /**
     * 在指定时间点采样动画，返回所有骨骼的插值变换矩阵。
     * @param time 时间点（秒），会自动处理循环
     * @param loop 是否循环播放，默认为 true
     * @returns 骨骼索引到变换矩阵的映射
     * @throws {RangeError} 当 time 不是有限数值时抛出
     */
    sample(time: number, loop: boolean = true): Map<number, Matrix> {
        assertFiniteTime(time);
        const t = this.normalizeTime(time, loop);
        const result = new Map<number, Matrix>();
        
        // 对骨骼 0..boneCount-1 逐一采样；缺失关键帧的骨骼返回单位矩阵。
        for (let boneIdx = 0; boneIdx < this.boneCount; boneIdx++) {
            const track = this.boneTracks.get(boneIdx);
            let transform: Matrix;
            if (track) {
                transform = this.sampleChannelSet(track, t, loop);
            } else if (this.legacyKeyframesDerivedFromTracks) {
                transform = this.matrixPool.acquireIdentity();
            } else {
                transform = this.sampleBone(this.getLegacyKeyframesForBone(boneIdx), t, loop);
            }
            result.set(boneIdx, transform);
        }
        
        return result;
    }

    /**
     * 按需建立 `clip.keyframes` 的按骨骼索引（只触发一次惰性烘焙）。
     * @param boneIdx 要读取关键帧列表的骨骼索引。
     * @returns 该骨骼按时间排序的关键帧列表；不存在时为空数组。
     */
    private getLegacyKeyframesForBone(boneIdx: number): Keyframe[] {
        if (!this.keyframesIndexed) {
            this.keyframesIndexed = true;
            for (const keyframe of this.clip.keyframes ?? []) {
                let list = this.keyframesByBone.get(keyframe.boneIndex);
                if (!list) {
                    list = [];
                    this.keyframesByBone.set(keyframe.boneIndex, list);
                }
                list.push(keyframe);
            }
            for (const keyframes of this.keyframesByBone.values()) {
                keyframes.sort((a, b) => a.time - b.time);
            }
        }
        return this.keyframesByBone.get(boneIdx) ?? [];
    }

    /**
     * 采样非骨骼场景节点在指定时间点的本地变换。
     * 仅当 clip.nodeTracks 中存在该节点时返回矩阵；否则返回 undefined。
     * @param nodeIndex 非骨骼节点在 `Model.nodes` 中的索引。
     * @param time 时间点（秒）；循环模式下按动画时长取模。
     * @param loop 是否循环播放，默认 `true`。
     * @returns 该节点的本地变换矩阵；没有对应节点轨道时返回 `undefined`。
     * @throws {RangeError} 当 time 不是有限数值时抛出
     */
    public sampleNode(nodeIndex: number, time: number, loop: boolean = true): Matrix | undefined {
        assertFiniteTime(time);
        const track = this.nodeTracks.get(nodeIndex);
        if (!track) return undefined;
        const t = this.normalizeTime(time, loop);
        return this.sampleChannelSet(track, t, loop);
    }

    /**
     * 采样所有非骨骼节点轨道。
     * @param time 时间点（秒）；循环模式下按动画时长取模。
     * @param loop 是否循环播放，默认 `true`。
     * @returns 节点索引到本地变换矩阵的映射。
     * @throws {RangeError} 当 time 不是有限数值时抛出
     */
    public sampleAllNodes(time: number, loop: boolean = true): Map<number, Matrix> {
        assertFiniteTime(time);
        const result = new Map<number, Matrix>();
        const t = this.normalizeTime(time, loop);
        for (const [nodeIndex, track] of this.nodeTracks) {
            result.set(nodeIndex, this.sampleChannelSet(track, t, loop));
        }
        return result;
    }

    /**
     * 采样 Morph 权重轨道。若轨道带有效的单分量 channel，则按其插值模式精确求值；
     * 否则对 keyframes 做首尾钳制的线性插值。
     * @param track 待采样的 Morph 权重轨道。
     * @param time 时间点（秒）；循环模式下按动画时长取模。
     * @param loop 是否循环播放，默认 `true`。
     * @returns 采样得到的 Morph 权重；轨道无有效数据时返回 0。
     * @throws {RangeError} 当 time 不是有限数值时抛出
     */
    public sampleMorphWeight(track: MorphWeightTrack, time: number, loop: boolean = true): number {
        assertFiniteTime(time);
        const channel = track.channelData;
        if (channel && typeof channel === "object") {
            let compiled = this.morphChannelCache.get(channel);
            if (compiled === undefined) {
                compiled = compileChannel(channel, 1);
                this.morphChannelCache.set(channel, compiled);
            }
            if (compiled) {
                const t = this.normalizeTime(time, loop);
                if (this.evaluateChannel(compiled, t, loop, this.channelScratch)) {
                    const weight = this.channelScratch[0];
                    if (Number.isFinite(weight)) return weight;
                }
            }
        }
        return this.sampleMorphKeyframes(track.keyframes, time, loop);
    }

    /**
     * 无有效通道时，对 Morph 权重关键帧做首尾钳制的线性插值。
     * @param keys 按时间递增排列的 Morph 权重关键帧。
     * @param time 时间点（秒）；循环模式下按动画时长取模。
     * @param loop 是否循环播放。
     * @returns 插值得到的权重；没有关键帧时返回 0。
     */
    private sampleMorphKeyframes(keys: MorphWeightKeyframe[], time: number, loop: boolean): number {
        if (!keys || keys.length === 0) return 0;
        if (keys.length === 1) return finiteOr(keys[0]?.weight, 0);
        const t = this.normalizeTime(time, loop);
        const first = keys[0];
        const last = keys[keys.length - 1];
        if (t <= first.time) return finiteOr(first.weight, 0);
        if (t >= last.time) return finiteOr(last.weight, 0);
        let lo = 0, hi = keys.length - 1;
        while (lo + 1 < hi) {
            const mid = (lo + hi) >> 1;
            if (keys[mid].time <= t) lo = mid; else hi = mid;
        }
        const dt = keys[hi].time - keys[lo].time;
        if (!(dt > 0)) return finiteOr(keys[lo].weight, 0);
        const s = (t - keys[lo].time) / dt;
        const w0 = finiteOr(keys[lo].weight, 0);
        const w1 = finiteOr(keys[hi].weight, 0);
        const value = w0 + (w1 - w0) * s;
        return Number.isFinite(value) ? value : w0;
    }

    /**
     * 按动画时长规范化采样时间：循环时对时长取模，非循环时钳制到有效区间。
     * @param time 原始采样时间（秒）。
     * @param loop 是否循环播放。
     * @returns 落在 [0, duration] 内的有效采样时间；时长无效时返回 0。
     */
    private normalizeTime(time: number, loop: boolean): number {
        const duration = effectiveDuration(this.clip.duration);
        if (duration <= 0) return 0;
        if (loop) {
            let t = time % duration;
            if (t < 0) t += duration;
            return t === 0 ? 0 : t;
        }
        return Math.max(0, Math.min(time, duration));
    }

    /**
     * 从已编译的 TRS 通道集合采样并组合为变换矩阵；缺失或无效的分量使用静止值。
     * @param track 已校验并净化 rest 的通道集合。
     * @param time 已规范化的采样时间（秒）。
     * @param loop 是否循环播放，用于通道边界处的回绕插值。
     * @returns 从矩阵池获取并写入结果的变换矩阵。
     */
    private sampleChannelSet(track: CompiledChannelSet, time: number, loop: boolean): Matrix {
        const scratch = this.channelScratch;

        let tx: number, ty: number, tz: number;
        if (track.translation && this.evaluateChannel(track.translation, time, loop, scratch)) {
            tx = scratch[0]; ty = scratch[1]; tz = scratch[2];
        } else {
            const rest = track.restTranslation;
            tx = rest[0]; ty = rest[1]; tz = rest[2];
        }

        let sx: number, sy: number, sz: number;
        if (track.scale && this.evaluateChannel(track.scale, time, loop, scratch)) {
            sx = scratch[0]; sy = scratch[1]; sz = scratch[2];
        } else {
            const rest = track.restScale;
            sx = rest[0]; sy = rest[1]; sz = rest[2];
        }

        if (!(track.rotation && this.evaluateChannel(track.rotation, time, loop, scratch))) {
            const rest = track.restRotation;
            scratch[0] = rest[0];
            scratch[1] = rest[1];
            scratch[2] = rest[2];
            scratch[3] = rest[3];
        }
        normalizeQuaternionScratch(scratch);
        const rx = scratch[0], ry = scratch[1], rz = scratch[2], rw = scratch[3];

        const result = this.matrixPool.acquire();
        return composeTRS(result, sx, sy, sz, rx, ry, rz, rw, tx, ty, tz);
    }

    /**
     * 采样单个通道到分量缓冲；通道无效、采样结果非有限或 s 非有限时返回 false（调用方回落 rest/keyframes）。
     * @param channel 已编译并校验的通道。
     * @param time 已规范化的采样时间（秒）。
     * @param loop 是否循环播放，用于首尾边界处的回绕插值。
     * @param out 接收分量结果的临时缓冲。
     * @returns 成功写入全为有限值的分量时返回 `true`。
     */
    private evaluateChannel(channel: CompiledChannel, time: number, loop: boolean, out: Float64Array): boolean {
        const times = channel.times;
        const components = channel.componentCount;
        const count = channel.keyCount;

        if (count === 1) {
            this.readChannelKey(channel, 0, out);
            return areComponentsFinite(out, components);
        }

        const first = times[0];
        const last = times[count - 1];

        if (time <= first || time >= last) {
            const duration = effectiveDuration(this.clip.duration);
            if (loop && duration > 0) {
                const wrapSpan = first + duration - last;
                if (wrapSpan > 0) {
                    const wrapTime = time <= first ? time + duration : time;
                    if (time <= first || time < duration) {
                        const s = (wrapTime - last) / wrapSpan;
                        return this.evaluateChannelSegment(channel, count - 1, 0, s, out);
                    }
                }
            }
            this.readChannelKey(channel, time <= first ? 0 : count - 1, out);
            return areComponentsFinite(out, components);
        }

        let left = 0, right = count - 1;
        while (left < right - 1) {
            const mid = (left + right) >> 1;
            if (times[mid] <= time) left = mid; else right = mid;
        }
        if (Math.abs(time - times[left]) <= 1e-7) {
            this.readChannelKey(channel, left, out);
            return areComponentsFinite(out, components);
        }
        if (Math.abs(time - times[right]) <= 1e-7) {
            this.readChannelKey(channel, right, out);
            return areComponentsFinite(out, components);
        }
        const span = times[right] - times[left];
        if (!(span > 0)) {
            this.readChannelKey(channel, left, out);
            return areComponentsFinite(out, components);
        }
        return this.evaluateChannelSegment(channel, left, right, (time - times[left]) / span, out);
    }

    /**
     * 在 [lo, hi] 关键帧区间（或回绕区间）内求值，直接写入 out 缓冲。
     * @param channel 已编译并校验的通道。
     * @param lo 区间左端关键帧索引。
     * @param hi 区间右端关键帧索引；回绕时可为 0。
     * @param s 区间内的归一化插值因子。
     * @param out 接收分量结果的临时缓冲。
     * @returns 成功写入全为有限值的分量时返回 `true`。
     */
    private evaluateChannelSegment(channel: CompiledChannel, lo: number, hi: number, s: number, out: Float64Array): boolean {
        if (!Number.isFinite(s)) return false;
        const components = channel.componentCount;
        const values = channel.values;
        const times = channel.times;
        const interpolation = channel.interpolation;
        const rotation = channel.rotation;

        if (interpolation === "STEP") {
            // 正常区间 (0,1) 保持前一关键帧；wrap 区间在 s>=1（恰好到达首帧时刻）返回首帧值。
            this.readChannelKey(channel, s >= 1 ? hi : lo, out);
            return areComponentsFinite(out, components);
        }

        if (interpolation === "CUBICSPLINE") {
            const base0 = lo * 3 * components;
            const base1 = hi * 3 * components;
            const wrapSpan = hi === 0 ? times[0] + effectiveDuration(this.clip.duration) - times[lo] : 0;
            const dt = wrapSpan > 0 ? wrapSpan : Math.max(0, times[hi] - times[lo]);
            const s2 = s * s, s3 = s2 * s;
            const h00 = 2 * s3 - 3 * s2 + 1;
            const h10 = s3 - 2 * s2 + s;
            const h01 = -2 * s3 + 3 * s2;
            const h11 = s3 - s2;
            for (let c = 0; c < components; c++) {
                const v0 = values[base0 + components + c];
                const outTangent0 = values[base0 + 2 * components + c];
                const inTangent1 = values[base1 + c];
                const v1 = values[base1 + components + c];
                out[c] = h00 * v0 + h10 * dt * outTangent0 + h01 * v1 + h11 * dt * inTangent1;
            }
            if (rotation) normalizeQuaternionScratch(out);
            return areComponentsFinite(out, components);
        }

        // LINEAR：旋转走最短弧 slerp，其余分量线性插值。
        const baseA = lo * components;
        const baseB = hi * components;
        if (rotation) {
            out[0] = values[baseA];
            out[1] = values[baseA + 1];
            out[2] = values[baseA + 2];
            out[3] = values[baseA + 3];
            normalizeQuaternionScratch(out);
            let ax = out[0], ay = out[1], az = out[2], aw = out[3];

            out[0] = values[baseB];
            out[1] = values[baseB + 1];
            out[2] = values[baseB + 2];
            out[3] = values[baseB + 3];
            normalizeQuaternionScratch(out);
            let bx = out[0], by = out[1], bz = out[2], bw = out[3];

            let dot = ax * bx + ay * by + az * bz + aw * bw;
            if (dot < 0) {
                bx = -bx; by = -by; bz = -bz; bw = -bw;
                dot = -dot;
            }
            if (dot > 0.9995) {
                out[0] = ax + (bx - ax) * s;
                out[1] = ay + (by - ay) * s;
                out[2] = az + (bz - az) * s;
                out[3] = aw + (bw - aw) * s;
            } else {
                const theta = Math.acos(Math.min(1, Math.max(-1, dot)));
                const sinTheta = Math.sin(theta);
                if (Math.abs(sinTheta) < 1e-12) {
                    out[0] = ax; out[1] = ay; out[2] = az; out[3] = aw;
                } else {
                    const w0 = Math.sin((1 - s) * theta) / sinTheta;
                    const w1 = Math.sin(s * theta) / sinTheta;
                    out[0] = ax * w0 + bx * w1;
                    out[1] = ay * w0 + by * w1;
                    out[2] = az * w0 + bz * w1;
                    out[3] = aw * w0 + bw * w1;
                }
            }
            normalizeQuaternionScratch(out);
            return areComponentsFinite(out, components);
        }

        for (let c = 0; c < components; c++) {
            const a = values[baseA + c];
            const b = values[baseB + c];
            out[c] = a + (b - a) * s;
        }
        return areComponentsFinite(out, components);
    }

    /**
     * 读取单个关键帧值（CUBICSPLINE 取中间 value 分量），旋转值归一化后写入 out。
     * @param channel 已编译并校验的通道。
     * @param keyIndex 要读取的关键帧索引。
     * @param out 接收分量结果的临时缓冲。
     */
    private readChannelKey(channel: CompiledChannel, keyIndex: number, out: Float64Array): void {
        const components = channel.componentCount;
        const values = channel.values;
        const base = (channel.interpolation === "CUBICSPLINE" ? keyIndex * 3 + 1 : keyIndex) * components;
        for (let c = 0; c < components; c++) out[c] = values[base + c];
        if (channel.rotation) normalizeQuaternionScratch(out);
    }

    /**
     * 采样单个骨骼在指定时间点的变换。
     * @param keyframes 该骨骼的关键帧列表（已排序）
     * @param time 时间点
     * @param loop 是否循环
     * @returns 插值后的变换矩阵
     */
    private sampleBone(keyframes: Keyframe[], time: number, loop: boolean): Matrix {
        if (keyframes.length === 0) {
            return this.matrixPool.acquireIdentity();
        }
        
        if (keyframes.length === 1) {
            return this.getMatrix(keyframes[0].transform);
        }
        
        const firstFrame = keyframes[0];
        const lastFrame = keyframes[keyframes.length - 1];
        const duration = effectiveDuration(this.clip.duration);
        
        // 如果时间在第一帧之前
        if (time <= firstFrame.time) {
            if (loop && duration > 0) {
                // 循环模式：在最后一帧和第一帧之间插值
                const wrapTime = time + duration;
                const prevTime = lastFrame.time;
                const nextTime = firstFrame.time + duration;
                const wrapDuration = nextTime - prevTime;
                if (wrapDuration > 0) {
                    const t = (wrapTime - prevTime) / wrapDuration;
                    return this.interpolateKeyframes(lastFrame, firstFrame, t);
                }
            }
            return this.getMatrix(firstFrame.transform);
        }
        
        // 如果时间在最后一帧之后
        if (time >= lastFrame.time) {
            if (loop && duration > 0 && time < duration) {
                // 循环模式：在最后一帧和第一帧之间插值
                const prevTime = lastFrame.time;
                const nextTime = firstFrame.time + duration;
                const wrapDuration = nextTime - prevTime;
                if (wrapDuration > 0) {
                    const t = (time - prevTime) / wrapDuration;
                    return this.interpolateKeyframes(lastFrame, firstFrame, t);
                }
            }
            return this.getMatrix(lastFrame.transform);
        }
        
        // 二分查找找到包含 time 的区间
        let left = 0;
        let right = keyframes.length - 1;
        
        while (left < right - 1) {
            const mid = Math.floor((left + right) / 2);
            if (keyframes[mid].time <= time) {
                left = mid;
            } else {
                right = mid;
            }
        }
        
        const prevFrame = keyframes[left];
        const nextFrame = keyframes[right];

        const epsilon = 1e-7;
        if (Math.abs(time - prevFrame.time) <= epsilon) {
            return this.getMatrix(prevFrame.transform);
        }
        if (Math.abs(time - nextFrame.time) <= epsilon) {
            return this.getMatrix(nextFrame.transform);
        }
        
        // 计算插值因子
        const span = nextFrame.time - prevFrame.time;
        if (!(span > 0)) {
            return this.getMatrix(prevFrame.transform);
        }
        
        const t = (time - prevFrame.time) / span;
        return this.interpolateKeyframes(prevFrame, nextFrame, t);
    }

    /**
     * 在两个关键帧之间进行插值。
     * @param prev 前一个关键帧
     * @param next 后一个关键帧
     * @param t 插值因子 [0, 1]
     * @returns 插值后的变换矩阵
     */
    private interpolateKeyframes(prev: Keyframe, next: Keyframe, t: number): Matrix {
        if (!Number.isFinite(t)) {
            return this.matrixPool.acquireIdentity();
        }
        // 获取或计算分解变换
        const prevDecomposed = this.getDecomposed(prev);
        const nextDecomposed = this.getDecomposed(next);
        
        // 对缩放进行线性插值 (lerp)，使用 result 参数复用对象
        Vector3.lerp(prevDecomposed.scale, nextDecomposed.scale, t, this.tempScale);
        
        // 对旋转进行球面线性插值 (slerp)，使用 result 参数复用对象
        Quaternion.slerp(prevDecomposed.rotation, nextDecomposed.rotation, t, this.tempRotation);
        normalizeQuaternion4(this.tempRotation);
        
        // 对平移进行线性插值 (lerp)，使用 result 参数复用对象
        Vector3.lerp(prevDecomposed.translation, nextDecomposed.translation, t, this.tempTranslation);

        const sx = finiteOr(this.tempScale.x, 1);
        const sy = finiteOr(this.tempScale.y, 1);
        const sz = finiteOr(this.tempScale.z, 1);
        const tx = finiteOr(this.tempTranslation.x, 0);
        const ty = finiteOr(this.tempTranslation.y, 0);
        const tz = finiteOr(this.tempTranslation.z, 0);
        const rx = finiteOr(this.tempRotation.x, 0);
        const ry = finiteOr(this.tempRotation.y, 0);
        const rz = finiteOr(this.tempRotation.z, 0);
        const rw = finiteOr(this.tempRotation.w, 1);

        // 重新组合变换矩阵: T = S * R * T（直接写入池化矩阵，避免中间 Matrix 分配）
        const result = this.matrixPool.acquire();
        return composeTRS(result, sx, sy, sz, rx, ry, rz, rw, tx, ty, tz);
    }

    /**
     * 获取关键帧的分解变换（带缓存）。
     * @param keyframe 要分解的关键帧。
     * @returns 缓存的或新计算的缩放、旋转、平移分量。
     */
    private getDecomposed(keyframe: Keyframe): DecomposedTransform {
        let decomposed = this.decomposedCache.get(keyframe);
        if (!decomposed) {
            const matrix = this.getMatrix(keyframe.transform);
            decomposed = this.decomposeMatrix(matrix);
            this.decomposedCache.set(keyframe, decomposed);
        }
        return decomposed;
    }

    /**
     * 将变换数据转换为 Matrix 对象。非有限变换回退为单位矩阵。
     * @param transform 矩阵实例、普通数值数组或 Float32Array 矩阵数据。
     * @returns `transform` 本身（若为元素全有限的矩阵）或从对象池获取的矩阵；数据无效时为池化单位矩阵。
     */
    private getMatrix(transform: Matrix | number[] | Float32Array): Matrix {
        if (transform instanceof Matrix) {
            const values = transform.values;
            for (let i = 0; i < 16; i++) {
                if (!Number.isFinite(values[i])) return this.matrixPool.acquireIdentity();
            }
            return transform;
        }
        
        const m = transform as ArrayLike<number> | null | undefined;
        if (m && typeof m.length === "number" && m.length >= 16) {
            let finite = true;
            for (let i = 0; i < 16; i++) {
                if (!Number.isFinite(m[i])) {
                    finite = false;
                    break;
                }
            }
            if (finite) {
                return this.matrixPool.acquireWith(
                    m[0], m[1], m[2], m[3],
                    m[4], m[5], m[6], m[7],
                    m[8], m[9], m[10], m[11],
                    m[12], m[13], m[14], m[15]
                );
            }
        }
        
        return this.matrixPool.acquireIdentity();
    }

    /**
     * 分解矩阵为缩放、旋转、平移分量。
     * @param matrix 待分解的矩阵对象。
     * @returns 由对象池对象组成的缩放、旋转、平移分量；无法直接分解时使用归一化线性基近似旋转。
     */
    private decomposeMatrix(matrix: Matrix): DecomposedTransform {
        // 使用 @jyostudio/math 的矩阵分解（行向量 S·R·T 约定）。
        const translation = this.vector3Pool.acquireWith(matrix.m41, matrix.m42, matrix.m43);
        const scale = this.vector3Pool.acquireWith(1, 1, 1);
        const rotation = this.quaternionPool.acquireWith(0, 0, 0, 1);
        if (matrix.tryDecompose(scale, rotation, translation)) {
            scale.x = finiteOr(scale.x, 1);
            scale.y = finiteOr(scale.y, 1);
            scale.z = finiteOr(scale.z, 1);
            translation.x = finiteOr(translation.x, 0);
            translation.y = finiteOr(translation.y, 0);
            translation.z = finiteOr(translation.z, 0);
            normalizeQuaternion4(rotation);
            return { scale, rotation, translation };
        }

        // 含剪切或退化轴时 tryDecompose 会失败：保留可用的尺度/平移，并用归一化线性基构造旋转近似。
        const sxRaw = Math.hypot(matrix.m11, matrix.m12, matrix.m13);
        const syRaw = Math.hypot(matrix.m21, matrix.m22, matrix.m23);
        const szRaw = Math.hypot(matrix.m31, matrix.m32, matrix.m33);
        const sx = Number.isFinite(sxRaw) && sxRaw > 0 ? sxRaw : 1;
        const sy = Number.isFinite(syRaw) && syRaw > 0 ? syRaw : 1;
        const szBase = Number.isFinite(szRaw) && szRaw > 0 ? szRaw : 1;
        const det = matrix.determinant();
        const signedSz = Number.isFinite(det) && det < 0 ? -szBase : szBase;
        scale.x = sx;
        scale.y = sy;
        scale.z = signedSz;
        translation.x = finiteOr(translation.x, 0);
        translation.y = finiteOr(translation.y, 0);
        translation.z = finiteOr(translation.z, 0);

        const rotMatrix = this.matrixPool.acquireWith(
            matrix.m11 / sx, matrix.m12 / sx, matrix.m13 / sx, 0,
            matrix.m21 / sy, matrix.m22 / sy, matrix.m23 / sy, 0,
            matrix.m31 / signedSz, matrix.m32 / signedSz, matrix.m33 / signedSz, 0,
            0, 0, 0, 1
        );
        Quaternion.createFromRotationMatrix(rotMatrix, rotation);
        normalizeQuaternion4(rotation);
        this.matrixPool.release(rotMatrix);
        return { scale, rotation, translation };
    }

    /**
     * 清除缓存（当需要重新计算时调用）。
     */
    clearCache(): void {
        this.decomposedCache.clear();
        this.matrixPool.clear();
        this.vector3Pool.clear();
        this.quaternionPool.clear();
    }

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
    get pool(): MatrixPool {
        return this.matrixPool;
    }

    /**
     * 获取 Vector3 对象池。
     */
    get vector3PoolRef(): Vector3Pool {
        return this.vector3Pool;
    }

    /**
     * 获取 Quaternion 对象池。
     */
    get quaternionPoolRef(): QuaternionPool {
        return this.quaternionPool;
    }
}

/**
 * 校验 time 为有限数值，否则抛出明确的 RangeError。
 * @param time 待校验的采样时间（秒）。
 */
function assertFiniteTime(time: number): void {
    if (typeof time !== "number" || !Number.isFinite(time)) {
        throw new RangeError("AnimationSampler: time 必须为有限数值");
    }
}

/**
 * 取得有效循环时长；非有限或非正的 duration 视为 0。
 * @param duration 原始动画时长（秒）。
 * @returns 可用于循环取模的时长；无效时返回 0。
 */
function effectiveDuration(duration: number): number {
    return Number.isFinite(duration) && duration > 0 ? duration : 0;
}

/**
 * 返回值本身（当其为有限数值时），否则返回回退值。
 * @param value 待检查的未知值。
 * @param fallback 值不是有限数值时使用的回退值。
 * @returns 有限数值或 `fallback`。
 */
function finiteOr(value: unknown, fallback: number): number {
    return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * 检查 out 前 count 个分量是否均为有限数值。
 * @param out 待检查的分量缓冲。
 * @param count 要检查的前缀分量数量。
 * @returns 前 `count` 个分量全为有限数值时返回 `true`。
 */
function areComponentsFinite(out: Float64Array, count: number): boolean {
    for (let c = 0; c < count; c++) {
        if (!Number.isFinite(out[c])) return false;
    }
    return true;
}

/**
 * 读取 rest 三分量，逐个分量将缺失或非有限值替换为默认值。
 * @param rest 原始静止三分量；可省略。
 * @param fallback 缺失或非有限分量的默认三分量。
 * @returns 净化后的三分量数组。
 */
function readRest3(
    rest: ArrayLike<number> | undefined,
    fallback: readonly [number, number, number]
): [number, number, number] {
    if (!rest || typeof rest !== "object" || typeof rest.length !== "number") {
        return [fallback[0], fallback[1], fallback[2]];
    }
    return [
        finiteOr(rest[0], fallback[0]),
        finiteOr(rest[1], fallback[1]),
        finiteOr(rest[2], fallback[2])
    ];
}

/**
 * 读取 rest 四分量，逐个分量将缺失或非有限值替换为默认值。
 * @param rest 原始静止四分量；可省略。
 * @param fallback 缺失或非有限分量的默认四分量。
 * @returns 净化后的四分量数组。
 */
function readRest4(
    rest: ArrayLike<number> | undefined,
    fallback: readonly [number, number, number, number]
): [number, number, number, number] {
    if (!rest || typeof rest !== "object" || typeof rest.length !== "number") {
        return [fallback[0], fallback[1], fallback[2], fallback[3]];
    }
    return [
        finiteOr(rest[0], fallback[0]),
        finiteOr(rest[1], fallback[1]),
        finiteOr(rest[2], fallback[2]),
        finiteOr(rest[3], fallback[3])
    ];
}

/**
 * 校验并编译单个通道；无效（空时间、长度不足、分量不匹配、非有限或时间乱序）时返回 `null`。
 * @param channel 待校验的原始通道数据。
 * @param expectedComponents 期望的每关键帧分量数。
 * @returns 编译后的只读通道视图；输入无效时返回 `null`。
 */
function compileChannel(channel: AnimationChannelData, expectedComponents: number): CompiledChannel | null {
    if (!channel || typeof channel !== "object") return null;

    const componentsRaw: unknown = channel.componentCount;
    if (typeof componentsRaw !== "number" ||
        !Number.isInteger(componentsRaw) ||
        componentsRaw <= 0 ||
        componentsRaw !== expectedComponents) {
        return null;
    }
    const components = componentsRaw;

    // 与旧实现保持一致：非 STEP / CUBICSPLINE 的插值标记按 LINEAR 处理。
    const interpolationRaw: unknown = channel.interpolation;
    const interpolation: AnimationInterpolation = interpolationRaw === "STEP"
        ? "STEP"
        : interpolationRaw === "CUBICSPLINE"
            ? "CUBICSPLINE"
            : "LINEAR";

    const timesRaw: unknown = channel.times;
    const valuesRaw: unknown = channel.values;
    if (!timesRaw || typeof timesRaw !== "object" || !valuesRaw || typeof valuesRaw !== "object") {
        return null;
    }
    const times = timesRaw as ArrayLike<number>;
    const values = valuesRaw as ArrayLike<number>;

    const countRaw: unknown = times.length;
    const valueCountRaw: unknown = values.length;
    if (typeof countRaw !== "number" || !Number.isInteger(countRaw) || countRaw <= 0) return null;
    if (typeof valueCountRaw !== "number" || !Number.isInteger(valueCountRaw)) return null;
    const keyCount = countRaw;
    const valueCount = valueCountRaw;

    const factor = interpolation === "CUBICSPLINE" ? 3 : 1;
    const required = keyCount * components * factor;
    if (!Number.isSafeInteger(required) || valueCount < required) return null;

    let prev = -Infinity;
    for (let i = 0; i < keyCount; i++) {
        const tv: unknown = times[i];
        if (typeof tv !== "number" || !Number.isFinite(tv) || tv < prev) return null;
        prev = tv;
    }
    for (let i = 0; i < required; i++) {
        const v: unknown = values[i];
        if (typeof v !== "number" || !Number.isFinite(v)) return null;
    }

    return {
        times,
        values,
        componentCount: components,
        interpolation,
        keyCount,
        rotation: components === 4
    };
}

/**
 * 编译一个 TRS 通道集合：无效通道置为 `null`，rest 净化为有限值且旋转归一化。
 * @param track 待编译的 TRS 通道集合。
 * @returns 包含校验后的通道与净化 rest 值的编译集合。
 */
function compileChannelSet(track: AnimationChannelSet): CompiledChannelSet {
    const restTranslation = readRest3(track.restTranslation, DEFAULT_TRANSLATION);
    const restScale = readRest3(track.restScale, DEFAULT_SCALE);
    const restRotation = readRest4(track.restRotation, DEFAULT_ROTATION);
    normalizeQuaternionArray4(restRotation);

    return {
        translation: track.translation ? compileChannel(track.translation, 3) : null,
        rotation: track.rotation ? compileChannel(track.rotation, 4) : null,
        scale: track.scale ? compileChannel(track.scale, 3) : null,
        restTranslation,
        restRotation,
        restScale
    };
}

/**
 * 直接由 TRS 组合行向量矩阵 S·R·T 并写入 result，避免每骨骼创建中间 Matrix。
 * 输出任一元素非有限时回退为单位矩阵。
 * @param result 接收组合结果的行向量矩阵。
 * @param sx 缩放 X 分量。
 * @param sy 缩放 Y 分量。
 * @param sz 缩放 Z 分量。
 * @param qx 旋转四元数 X 分量。
 * @param qy 旋转四元数 Y 分量。
 * @param qz 旋转四元数 Z 分量。
 * @param qw 旋转四元数 W 分量。
 * @param tx 平移 X 分量。
 * @param ty 平移 Y 分量。
 * @param tz 平移 Z 分量。
 * @returns 写入 TRS 结果的 `result`；任一元素非有限时回退为单位矩阵。
 */
function composeTRS(
    result: Matrix,
    sx: number, sy: number, sz: number,
    qx: number, qy: number, qz: number, qw: number,
    tx: number, ty: number, tz: number
): Matrix {
    const xx = qx * qx, yy = qy * qy, zz = qz * qz;
    const xy = qx * qy, xz = qx * qz, yz = qy * qz;
    const wx = qw * qx, wy = qw * qy, wz = qw * qz;
    const r11 = 1 - 2 * (yy + zz);
    const r12 = 2 * (xy + wz);
    const r13 = 2 * (xz - wy);
    const r21 = 2 * (xy - wz);
    const r22 = 1 - 2 * (xx + zz);
    const r23 = 2 * (yz + wx);
    const r31 = 2 * (xz + wy);
    const r32 = 2 * (yz - wx);
    const r33 = 1 - 2 * (xx + yy);

    const values = result.values;
    values[0] = sx * r11; values[1] = sx * r12; values[2] = sx * r13; values[3] = 0;
    values[4] = sy * r21; values[5] = sy * r22; values[6] = sy * r23; values[7] = 0;
    values[8] = sz * r31; values[9] = sz * r32; values[10] = sz * r33; values[11] = 0;
    values[12] = tx; values[13] = ty; values[14] = tz; values[15] = 1;

    for (let i = 0; i < 16; i++) {
        if (!Number.isFinite(values[i])) {
            return setIdentityMatrix(result);
        }
    }
    return result;
}

/**
 * 将矩阵就地写为单位矩阵。
 * @param matrix 要改写的矩阵。
 * @returns 已写入单位矩阵的同一矩阵对象。
 */
function setIdentityMatrix(matrix: Matrix): Matrix {
    const v = matrix.values;
    v[0] = 1; v[1] = 0; v[2] = 0; v[3] = 0;
    v[4] = 0; v[5] = 1; v[6] = 0; v[7] = 0;
    v[8] = 0; v[9] = 0; v[10] = 1; v[11] = 0;
    v[12] = 0; v[13] = 0; v[14] = 0; v[15] = 1;
    return matrix;
}

/**
 * 归一化四元数对象；长度非有限或接近 0 时恢复为单位四元数。
 * @param q 含 x、y、z、w 分量的四元数对象，会被原地修改。
 */
function normalizeQuaternion4(q: {
    /** 四元数的 X 分量。 */
    x: number;
    /** 四元数的 Y 分量。 */
    y: number;
    /** 四元数的 Z 分量。 */
    z: number;
    /** 四元数的 W 分量。 */
    w: number
}): void {
    const len = Math.hypot(q.x, q.y, q.z, q.w);
    if (!Number.isFinite(len) || len <= QUATERNION_EPSILON) {
        q.x = 0; q.y = 0; q.z = 0; q.w = 1;
        return;
    }
    const inv = 1 / len;
    q.x *= inv; q.y *= inv; q.z *= inv; q.w *= inv;
}

/**
 * 归一化缓冲中的四元数 (0..3)；长度非有限或接近 0 时写入单位四元数。
 * @param q 长度至少为 4 的缓冲，前四项为四元数分量。
 */
function normalizeQuaternionScratch(q: Float64Array): void {
    const x = q[0], y = q[1], z = q[2], w = q[3];
    const len = Math.hypot(x, y, z, w);
    if (!Number.isFinite(len) || len <= QUATERNION_EPSILON) {
        q[0] = 0; q[1] = 0; q[2] = 0; q[3] = 1;
        return;
    }
    const inv = 1 / len;
    q[0] = x * inv; q[1] = y * inv; q[2] = z * inv; q[3] = w * inv;
}

/**
 * 就地归一化四元数数组；长度非有限或接近 0 时恢复为单位四元数。
 * @param q 四元数四元数组 `[x, y, z, w]`。
 */
function normalizeQuaternionArray4(q: [number, number, number, number]): void {
    const len = Math.hypot(q[0], q[1], q[2], q[3]);
    if (!Number.isFinite(len) || len <= QUATERNION_EPSILON) {
        q[0] = 0; q[1] = 0; q[2] = 0; q[3] = 1;
        return;
    }
    const inv = 1 / len;
    q[0] *= inv; q[1] *= inv; q[2] *= inv; q[3] *= inv;
}
