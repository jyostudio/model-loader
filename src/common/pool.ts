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
export class ObjectPool<T> implements IObjectPool<T> {
    /** 对象池 */
    private pool: T[] = [];
    
    /** 池的最大容量 */
    private maxSize: number;
    
    /** 创建新对象的工厂函数 */
    private factory: () => T;
    
    /** 重置对象的函数（可选） */
    private reset?: (obj: T) => void;

    /**
     * 创建对象池。
     * @param factory 创建新对象的工厂函数
     * @param maxSize 池的最大容量，默认 64
     * @param reset 重置对象的函数（可选），在归还时调用
     */
    constructor(factory: () => T, maxSize: number = 64, reset?: (obj: T) => void) {
        this.factory = factory;
        this.maxSize = maxSize;
        this.reset = reset;
    }

    /**
     * 从池中获取一个对象。
     * 如果池为空，则使用工厂函数创建新对象。
     */
    acquire(): T {
        if (this.pool.length > 0) {
            return this.pool.pop()!;
        }
        return this.factory();
    }

    /**
     * 将对象归还到池中。
     * @param obj 要归还的对象
     */
    release(obj: T): void {
        if (this.pool.length < this.maxSize) {
            if (this.reset) {
                this.reset(obj);
            }
            this.pool.push(obj);
        }
    }

    /**
     * 批量归还多个对象。
     * @param objects 要归还的对象数组
     */
    releaseAll(objects: T[]): void {
        for (const obj of objects) {
            this.release(obj);
        }
    }

    /**
     * 预分配指定数量的对象到池中。
     * @param count 要预分配的对象数量
     */
    preallocate(count: number): void {
        const toCreate = Math.min(count, this.maxSize - this.pool.length);
        for (let i = 0; i < toCreate; i++) {
            this.pool.push(this.factory());
        }
    }

    /**
     * 清空对象池。
     */
    clear(): void {
        this.pool.length = 0;
    }

    /**
     * 获取当前池中可用对象的数量。
     */
    get available(): number {
        return this.pool.length;
    }
}

/**
 * Vector3 对象池，提供便捷的 Vector3 对象复用。
 */
export class Vector3Pool extends ObjectPool<Vector3> {
    constructor(maxSize: number = 64) {
        super(() => new Vector3(0, 0, 0), maxSize);
    }

    /**
     * 获取一个设置为指定值的 Vector3。
     */
    acquireWith(x: number, y: number, z: number): Vector3 {
        const v = this.acquire();
        v.x = x;
        v.y = y;
        v.z = z;
        return v;
    }

    /**
     * 获取一个零向量。
     */
    acquireZero(): Vector3 {
        return this.acquireWith(0, 0, 0);
    }

    /**
     * 获取一个单位向量 (1, 1, 1)。
     */
    acquireOne(): Vector3 {
        return this.acquireWith(1, 1, 1);
    }

    /**
     * 从另一个 Vector3 复制值。
     */
    acquireFrom(source: Vector3): Vector3 {
        return this.acquireWith(source.x, source.y, source.z);
    }
}

/**
 * Vector4 对象池，提供便捷的 Vector4 对象复用。
 */
export class Vector4Pool extends ObjectPool<Vector4> {
    constructor(maxSize: number = 64) {
        super(() => new Vector4(0, 0, 0, 0), maxSize);
    }

    /**
     * 获取一个设置为指定值的 Vector4。
     */
    acquireWith(x: number, y: number, z: number, w: number): Vector4 {
        const v = this.acquire();
        v.x = x;
        v.y = y;
        v.z = z;
        v.w = w;
        return v;
    }

    /**
     * 获取一个零向量。
     */
    acquireZero(): Vector4 {
        return this.acquireWith(0, 0, 0, 0);
    }

    /**
     * 从另一个 Vector4 复制值。
     */
    acquireFrom(source: Vector4): Vector4 {
        return this.acquireWith(source.x, source.y, source.z, source.w);
    }
}

/**
 * Quaternion 对象池，提供便捷的 Quaternion 对象复用。
 */
export class QuaternionPool extends ObjectPool<Quaternion> {
    constructor(maxSize: number = 64) {
        super(() => new Quaternion(0, 0, 0, 1), maxSize);
    }

    /**
     * 获取一个设置为指定值的 Quaternion。
     */
    acquireWith(x: number, y: number, z: number, w: number): Quaternion {
        const q = this.acquire();
        q.x = x;
        q.y = y;
        q.z = z;
        q.w = w;
        return q;
    }

    /**
     * 获取一个单位四元数（无旋转）。
     */
    acquireIdentity(): Quaternion {
        return this.acquireWith(0, 0, 0, 1);
    }

    /**
     * 从另一个 Quaternion 复制值。
     */
    acquireFrom(source: Quaternion): Quaternion {
        return this.acquireWith(source.x, source.y, source.z, source.w);
    }
}

/**
 * Matrix 对象池，提供便捷的 Matrix 对象复用。
 */
export class MatrixPool extends ObjectPool<Matrix> {
    /** 缓存的单位矩阵（只读，请勿修改） */
    private static _identity: Matrix | null = null;

    constructor(maxSize: number = 64) {
        super(() => new Matrix(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1), maxSize);
    }

    /**
     * 获取缓存的单位矩阵（只读，请勿修改）。
     */
    static get identity(): Matrix {
        if (!MatrixPool._identity) {
            MatrixPool._identity = Matrix.identity;
        }
        return MatrixPool._identity;
    }

    /**
     * 从池中获取一个 Matrix 对象并设置为指定值。
     */
    acquireWith(
        m11: number, m12: number, m13: number, m14: number,
        m21: number, m22: number, m23: number, m24: number,
        m31: number, m32: number, m33: number, m34: number,
        m41: number, m42: number, m43: number, m44: number
    ): Matrix {
        const m = this.acquire();
        m.m11 = m11; m.m12 = m12; m.m13 = m13; m.m14 = m14;
        m.m21 = m21; m.m22 = m22; m.m23 = m23; m.m24 = m24;
        m.m31 = m31; m.m32 = m32; m.m33 = m33; m.m34 = m34;
        m.m41 = m41; m.m42 = m42; m.m43 = m43; m.m44 = m44;
        return m;
    }

    /**
     * 从数组数据获取一个 Matrix 对象。
     */
    acquireFromArray(data: number[] | Float32Array): Matrix {
        if (data.length < 16) {
            return this.acquireIdentity();
        }
        return this.acquireWith(
            data[0], data[1], data[2], data[3],
            data[4], data[5], data[6], data[7],
            data[8], data[9], data[10], data[11],
            data[12], data[13], data[14], data[15]
        );
    }

    /**
     * 获取一个设置为单位矩阵的 Matrix 对象。
     */
    acquireIdentity(): Matrix {
        return this.acquireWith(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1);
    }

    /**
     * 从另一个 Matrix 复制值。
     */
    acquireFrom(source: Matrix): Matrix {
        return this.acquireWith(
            source.m11, source.m12, source.m13, source.m14,
            source.m21, source.m22, source.m23, source.m24,
            source.m31, source.m32, source.m33, source.m34,
            source.m41, source.m42, source.m43, source.m44
        );
    }

    /**
     * 将源矩阵的值复制到目标矩阵。
     */
    copyTo(source: Matrix, target: Matrix): void {
        target.m11 = source.m11; target.m12 = source.m12; target.m13 = source.m13; target.m14 = source.m14;
        target.m21 = source.m21; target.m22 = source.m22; target.m23 = source.m23; target.m24 = source.m24;
        target.m31 = source.m31; target.m32 = source.m32; target.m33 = source.m33; target.m34 = source.m34;
        target.m41 = source.m41; target.m42 = source.m42; target.m43 = source.m43; target.m44 = source.m44;
    }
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
export class GeometryPools {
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
    constructor(maxSize: number = 64) {
        this.vector3 = new Vector3Pool(maxSize);
        this.vector4 = new Vector4Pool(maxSize);
        this.quaternion = new QuaternionPool(maxSize);
        this.matrix = new MatrixPool(maxSize);
    }

    /**
     * 清空所有对象池。
     */
    clearAll(): void {
        this.vector3.clear();
        this.vector4.clear();
        this.quaternion.clear();
        this.matrix.clear();
    }
}
