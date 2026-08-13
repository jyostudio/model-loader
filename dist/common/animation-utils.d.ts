import { Vector3, Matrix, Quaternion } from "@jyostudio/geometry";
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
    /** 变换矩阵。 */
    transform: Matrix;
}
/** 动画片段。 */
export interface AnimationClip {
    /** 动画名称。 */
    name: string;
    /** 持续时间。 */
    duration: number;
    /** 关键帧列表。 */
    keyframes: Keyframe[];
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
     */
    sample(time: number, loop?: boolean): Map<number, Matrix>;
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
     */
    private getDecomposed;
    /**
     * 将变换数据转换为 Matrix 对象。
     */
    private getMatrix;
    /**
     * 分解矩阵为缩放、旋转、平移分量。
     */
    private decomposeMatrix;
    /**
     * 从缩放、旋转、平移分量组合成变换矩阵。
     */
    private composeMatrix;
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
