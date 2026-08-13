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
export class AnimationSampler {
    /** 动画片段 */
    private clip: AnimationClip;
    
    /** 骨骼数量 */
    private boneCount: number;
    
    /** 按骨骼索引组织的关键帧列表（已按时间排序） */
    private keyframesByBone: Map<number, Keyframe[]>;
    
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

    /**
     * 创建动画采样器。
     * @param clip 动画片段
     * @param boneCount 骨骼数量
     */
    constructor(clip: AnimationClip, boneCount: number) {
        this.clip = clip;
        this.boneCount = boneCount;
        this.keyframesByBone = new Map();
        this.decomposedCache = new Map();
        this.matrixPool = new MatrixPool(boneCount * 4); // 预估每帧需要的临时矩阵数量
        this.vector3Pool = new Vector3Pool(boneCount * 2);
        this.quaternionPool = new QuaternionPool(boneCount);
        
        // 预分配临时插值结果对象（避免在每帧插值时创建）
        this.tempScale = new Vector3(1, 1, 1);
        this.tempRotation = new Quaternion(0, 0, 0, 1);
        this.tempTranslation = new Vector3(0, 0, 0);
        
        // 按骨骼索引组织关键帧
        for (const keyframe of clip.keyframes) {
            if (!this.keyframesByBone.has(keyframe.boneIndex)) {
                this.keyframesByBone.set(keyframe.boneIndex, []);
            }
            this.keyframesByBone.get(keyframe.boneIndex)!.push(keyframe);
        }
        
        // 对每个骨骼的关键帧按时间排序
        for (const [boneIdx, keyframes] of this.keyframesByBone) {
            keyframes.sort((a, b) => a.time - b.time);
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
     */
    sample(time: number, loop: boolean = true): Map<number, Matrix> {
        const result = new Map<number, Matrix>();
        
        // 处理循环
        let t = time;
        if (loop && this.clip.duration > 0) {
            t = t % this.clip.duration;
            if (t < 0) t += this.clip.duration;
        } else {
            // 非循环模式下，钳制到有效范围
            t = Math.max(0, Math.min(t, this.clip.duration));
        }
        
        // 对每个骨骼进行插值
        for (const [boneIdx, keyframes] of this.keyframesByBone) {
            const transform = this.sampleBone(keyframes, t, loop);
            result.set(boneIdx, transform);
        }
        
        return result;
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
        
        // 如果时间在第一帧之前
        if (time <= firstFrame.time) {
            if (loop && this.clip.duration > 0) {
                // 循环模式：在最后一帧和第一帧之间插值
                const wrapTime = time + this.clip.duration;
                const prevTime = lastFrame.time;
                const nextTime = firstFrame.time + this.clip.duration;
                const duration = nextTime - prevTime;
                if (duration > 0) {
                    const t = (wrapTime - prevTime) / duration;
                    return this.interpolateKeyframes(lastFrame, firstFrame, t);
                }
            }
            return this.getMatrix(firstFrame.transform);
        }
        
        // 如果时间在最后一帧之后
        if (time >= lastFrame.time) {
            if (loop && this.clip.duration > 0 && time < this.clip.duration) {
                // 循环模式：在最后一帧和第一帧之间插值
                const prevTime = lastFrame.time;
                const nextTime = firstFrame.time + this.clip.duration;
                const duration = nextTime - prevTime;
                if (duration > 0) {
                    const t = (time - prevTime) / duration;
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
        const duration = nextFrame.time - prevFrame.time;
        if (duration <= 0) {
            return this.getMatrix(prevFrame.transform);
        }
        
        const t = (time - prevFrame.time) / duration;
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
        // 获取或计算分解变换
        const prevDecomposed = this.getDecomposed(prev);
        const nextDecomposed = this.getDecomposed(next);
        
        // 对缩放进行线性插值 (lerp)，使用 result 参数复用对象
        Vector3.lerp(prevDecomposed.scale, nextDecomposed.scale, t, this.tempScale);
        
        // 对旋转进行球面线性插值 (slerp)，使用 result 参数复用对象
        Quaternion.slerp(prevDecomposed.rotation, nextDecomposed.rotation, t, this.tempRotation);
        
        // 对平移进行线性插值 (lerp)，使用 result 参数复用对象
        Vector3.lerp(prevDecomposed.translation, nextDecomposed.translation, t, this.tempTranslation);
        
        // 重新组合变换矩阵: T = S * R * T
        return this.composeMatrix(this.tempScale, this.tempRotation, this.tempTranslation);
    }

    /**
     * 获取关键帧的分解变换（带缓存）。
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
     * 将变换数据转换为 Matrix 对象。
     */
    private getMatrix(transform: Matrix | number[] | Float32Array): Matrix {
        if (transform instanceof Matrix) {
            return transform;
        }
        
        const m = transform as number[] | Float32Array;
        if (m.length >= 16) {
            return this.matrixPool.acquireWith(
                m[0], m[1], m[2], m[3],
                m[4], m[5], m[6], m[7],
                m[8], m[9], m[10], m[11],
                m[12], m[13], m[14], m[15]
            );
        }
        
        return this.matrixPool.acquireIdentity();
    }

    /**
     * 分解矩阵为缩放、旋转、平移分量。
     */
    private decomposeMatrix(matrix: Matrix): DecomposedTransform {
        // 提取平移（矩阵的第四行/列），使用对象池
        const translation = this.vector3Pool.acquireWith(matrix.m41, matrix.m42, matrix.m43);
        
        // 提取缩放（每列的长度）
        const scaleX = Math.sqrt(matrix.m11 * matrix.m11 + matrix.m12 * matrix.m12 + matrix.m13 * matrix.m13);
        const scaleY = Math.sqrt(matrix.m21 * matrix.m21 + matrix.m22 * matrix.m22 + matrix.m23 * matrix.m23);
        const scaleZ = Math.sqrt(matrix.m31 * matrix.m31 + matrix.m32 * matrix.m32 + matrix.m33 * matrix.m33);
        const scale = this.vector3Pool.acquireWith(scaleX, scaleY, scaleZ);
        
        // 检测负缩放（行列式为负表示有镜像）
        const det = matrix.m11 * (matrix.m22 * matrix.m33 - matrix.m23 * matrix.m32) -
                    matrix.m12 * (matrix.m21 * matrix.m33 - matrix.m23 * matrix.m31) +
                    matrix.m13 * (matrix.m21 * matrix.m32 - matrix.m22 * matrix.m31);
        
        // 提取旋转矩阵（去除缩放）
        const invScaleX = scaleX !== 0 ? 1 / scaleX : 0;
        const invScaleY = scaleY !== 0 ? 1 / scaleY : 0;
        const invScaleZ = (det < 0 ? -scaleZ : scaleZ) !== 0 ? 1 / (det < 0 ? -scaleZ : scaleZ) : 0;
        
        // 构建纯旋转矩阵
        const rotMatrix = this.matrixPool.acquireWith(
            matrix.m11 * invScaleX, matrix.m12 * invScaleX, matrix.m13 * invScaleX, 0,
            matrix.m21 * invScaleY, matrix.m22 * invScaleY, matrix.m23 * invScaleY, 0,
            matrix.m31 * invScaleZ, matrix.m32 * invScaleZ, matrix.m33 * invScaleZ, 0,
            0, 0, 0, 1
        );
        
        // 从旋转矩阵创建四元数
        const rotation = Quaternion.createFromRotationMatrix(rotMatrix);
        
        // 归还临时矩阵到池
        this.matrixPool.release(rotMatrix);
        
        return { scale, rotation, translation };
    }

    /**
     * 从缩放、旋转、平移分量组合成变换矩阵。
     */
    private composeMatrix(scale: Vector3, rotation: Quaternion, translation: Vector3): Matrix {
        // 创建缩放矩阵
        const scaleMatrix = Matrix.createScale(scale);
        
        // 创建旋转矩阵
        const rotationMatrix = Matrix.createFromQuaternion(rotation);
        
        // 创建平移矩阵
        const translationMatrix = Matrix.createTranslation(translation);
        
        // 组合: Result = Scale * Rotation * Translation
        const sr = Matrix.multiply(scaleMatrix, rotationMatrix);
        return Matrix.multiply(sr, translationMatrix);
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
