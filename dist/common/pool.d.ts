import { Vector3, Vector4, Matrix, Quaternion } from "@jyostudio/geometry";
/**
 * 通用对象池接口。
 * @template T 池中对象的类型
 */
export interface IObjectPool<T> {
    /** 从池中获取一个对象 */
    acquire(): T;
    /** 将对象归还到池中 */
    release(obj: T): void;
    /** 清空对象池 */
    clear(): void;
    /** 当前池中可用对象的数量 */
    readonly available: number;
}
/**
 * 通用对象池类，用于减少频繁创建对象带来的内存分配开销。
 *
 * @template T 池中对象的类型
 *
 * @example
 * ```typescript
 * const pool = new ObjectPool(() => new Vector3(0, 0, 0), 32);
 * const vec = pool.acquire();
 * // 使用 vec...
 * pool.release(vec); // 用完后归还
 * ```
 */
export declare class ObjectPool<T> implements IObjectPool<T> {
    /** 对象池 */
    private pool;
    /** 池的最大容量 */
    private maxSize;
    /** 创建新对象的工厂函数 */
    private factory;
    /** 重置对象的函数（可选） */
    private reset?;
    /**
     * 创建对象池。
     * @param factory 创建新对象的工厂函数
     * @param maxSize 池的最大容量，默认 64
     * @param reset 重置对象的函数（可选），在归还时调用
     */
    constructor(factory: () => T, maxSize?: number, reset?: (obj: T) => void);
    /**
     * 从池中获取一个对象。
     * 如果池为空，则使用工厂函数创建新对象。
     */
    acquire(): T;
    /**
     * 将对象归还到池中。
     * @param obj 要归还的对象
     */
    release(obj: T): void;
    /**
     * 批量归还多个对象。
     * @param objects 要归还的对象数组
     */
    releaseAll(objects: T[]): void;
    /**
     * 预分配指定数量的对象到池中。
     * @param count 要预分配的对象数量
     */
    preallocate(count: number): void;
    /**
     * 清空对象池。
     */
    clear(): void;
    /**
     * 获取当前池中可用对象的数量。
     */
    get available(): number;
}
/**
 * Vector3 对象池，提供便捷的 Vector3 对象复用。
 */
export declare class Vector3Pool extends ObjectPool<Vector3> {
    constructor(maxSize?: number);
    /**
     * 获取一个设置为指定值的 Vector3。
     */
    acquireWith(x: number, y: number, z: number): Vector3;
    /**
     * 获取一个零向量。
     */
    acquireZero(): Vector3;
    /**
     * 获取一个单位向量 (1, 1, 1)。
     */
    acquireOne(): Vector3;
    /**
     * 从另一个 Vector3 复制值。
     */
    acquireFrom(source: Vector3): Vector3;
}
/**
 * Vector4 对象池，提供便捷的 Vector4 对象复用。
 */
export declare class Vector4Pool extends ObjectPool<Vector4> {
    constructor(maxSize?: number);
    /**
     * 获取一个设置为指定值的 Vector4。
     */
    acquireWith(x: number, y: number, z: number, w: number): Vector4;
    /**
     * 获取一个零向量。
     */
    acquireZero(): Vector4;
    /**
     * 从另一个 Vector4 复制值。
     */
    acquireFrom(source: Vector4): Vector4;
}
/**
 * Quaternion 对象池，提供便捷的 Quaternion 对象复用。
 */
export declare class QuaternionPool extends ObjectPool<Quaternion> {
    constructor(maxSize?: number);
    /**
     * 获取一个设置为指定值的 Quaternion。
     */
    acquireWith(x: number, y: number, z: number, w: number): Quaternion;
    /**
     * 获取一个单位四元数（无旋转）。
     */
    acquireIdentity(): Quaternion;
    /**
     * 从另一个 Quaternion 复制值。
     */
    acquireFrom(source: Quaternion): Quaternion;
}
/**
 * Matrix 对象池，提供便捷的 Matrix 对象复用。
 */
export declare class MatrixPool extends ObjectPool<Matrix> {
    /** 缓存的单位矩阵（只读，请勿修改） */
    private static _identity;
    constructor(maxSize?: number);
    /**
     * 获取缓存的单位矩阵（只读，请勿修改）。
     */
    static get identity(): Matrix;
    /**
     * 从池中获取一个 Matrix 对象并设置为指定值。
     */
    acquireWith(m11: number, m12: number, m13: number, m14: number, m21: number, m22: number, m23: number, m24: number, m31: number, m32: number, m33: number, m34: number, m41: number, m42: number, m43: number, m44: number): Matrix;
    /**
     * 从数组数据获取一个 Matrix 对象。
     */
    acquireFromArray(data: number[] | Float32Array): Matrix;
    /**
     * 获取一个设置为单位矩阵的 Matrix 对象。
     */
    acquireIdentity(): Matrix;
    /**
     * 从另一个 Matrix 复制值。
     */
    acquireFrom(source: Matrix): Matrix;
    /**
     * 将源矩阵的值复制到目标矩阵。
     */
    copyTo(source: Matrix, target: Matrix): void;
}
/**
 * 几何对象池管理器，统一管理所有几何类型的对象池。
 *
 * @example
 * ```typescript
 * const pools = new GeometryPools(64);
 *
 * const vec = pools.vector3.acquireWith(1, 2, 3);
 * const mat = pools.matrix.acquireIdentity();
 *
 * // 使用完后归还
 * pools.vector3.release(vec);
 * pools.matrix.release(mat);
 * ```
 */
export declare class GeometryPools {
    /** Vector3 对象池 */
    readonly vector3: Vector3Pool;
    /** Vector4 对象池 */
    readonly vector4: Vector4Pool;
    /** Quaternion 对象池 */
    readonly quaternion: QuaternionPool;
    /** Matrix 对象池 */
    readonly matrix: MatrixPool;
    /**
     * 创建几何对象池管理器。
     * @param maxSize 每个池的最大容量，默认 64
     */
    constructor(maxSize?: number);
    /**
     * 清空所有对象池。
     */
    clearAll(): void;
}
