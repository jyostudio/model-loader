/**
 * 4×4 行向量矩阵工具。
 *
 * 约定与 @jyostudio/math 及现有 FBX/OBJ 输出保持一致：
 * - 矩阵按行主序存储，平移分量位于索引 12、13、14；
 * - 点按行向量右乘矩阵：p' = p * M；
 * - 复合顺序为 `local * parent`（先应用局部变换，再应用父级变换）；
 * - 欧拉角输入为弧度，`eulerMat4(rx, ry, rz)` 表示依次应用 X、Y、Z 旋转：Rx * Ry * Rz；
 * - 四元数顺序为 (x, y, z, w)，列向量旋转矩阵的转置即为行向量旋转矩阵。
 *
 * 注意：glTF/COLLADA 以列主序存储的 16 元素矩阵数组，可直接作为本模块的行向量矩阵使用
 * （平移同样落在 12..14，旋转已转置为行向量语义）。
 *
 * 保持独立实现是有意的：这里提供任意 ArrayLike 输入、Float32Array 输出与不分配临时对象
 * 的热路径。改用 @jyostudio/math 的 Matrix 实例会为每次乘法分配/转换对象（实测慢 40–140 倍），
 * 且奇异矩阵阈值与分解失败策略不同；如未来统一，应先给 math 增加等价的 flat-array API。
 */
/** 任意可索引的 16 元素矩阵数据。 */
export type Mat4Like = ArrayLike<number>;
/** 三维输出容器。 */
export interface Vec3Like {
    /** X 分量（或写入下标 0 的数值）。 */
    0: number;
    /** Y 分量（或写入下标 1 的数值）。 */
    1: number;
    /** Z 分量（或写入下标 2 的数值）。 */
    2: number;
}
/** 行向量单位矩阵（冻结常量，不可修改）。 */
export declare const IDENTITY_MAT4: readonly number[];
/**
 * 新建单位矩阵。
 * @returns 新的 4×4 单位矩阵。
 */
export declare function identityMat4(): Float32Array;
/**
 * 复制矩阵到新的 Float32Array。
 * @param matrix 源矩阵。
 * @returns 新矩阵副本。
 */
export declare function cloneMat4(matrix: Mat4Like): Float32Array;
/**
 * 判断矩阵是否为单位矩阵（容差比较）。
 * @param matrix 待检查矩阵。
 * @param epsilon 允许的最大绝对误差，默认 1e-7。
 * @returns 是否在误差范围内等于单位矩阵。
 */
export declare function isIdentityMat4(matrix: Mat4Like, epsilon?: number): boolean;
/**
 * 行向量矩阵乘法：out = a * b。允许 out 与 a 或 b 为同一数组。
 * @param a 左矩阵。
 * @param b 右矩阵。
 * @param out 输出矩阵，默认新建；可与 a 或 b 相同。
 * @returns 写入结果后的 out。
 */
export declare function multiplyMat4(a: Mat4Like, b: Mat4Like, out?: Float32Array): Float32Array;
/**
 * 计算世界矩阵：world = local * parent（行向量约定，先局部后父级）。
 * 根节点的 parent 可传 undefined 或单位矩阵。
 * @param local 局部变换矩阵。
 * @param parent 父级世界矩阵；为空时直接复制 local。
 * @param out 输出矩阵，默认新建。
 * @returns 计算得到的世界矩阵。
 */
export declare function composeWorldMat4(local: Mat4Like, parent: Mat4Like | undefined | null, out?: Float32Array): Float32Array;
/**
 * 构造平移矩阵。
 * @param x X 方向平移量。
 * @param y Y 方向平移量。
 * @param z Z 方向平移量。
 * @param out 输出矩阵，默认新建。
 * @returns 写入平移矩阵后的 out。
 */
export declare function translationMat4(x: number, y: number, z: number, out?: Float32Array): Float32Array;
/**
 * 构造缩放矩阵。
 * @param x X 方向缩放因子。
 * @param y Y 方向缩放因子。
 * @param z Z 方向缩放因子。
 * @param out 输出矩阵，默认新建。
 * @returns 写入缩放矩阵后的 out。
 */
export declare function scaleMat4(x: number, y: number, z: number, out?: Float32Array): Float32Array;
/**
 * 由四元数 (x, y, z, w) 生成行向量旋转矩阵。
 * 零长度四元数回退为单位矩阵。
 * @param x 四元数 x 分量。
 * @param y 四元数 y 分量。
 * @param z 四元数 z 分量。
 * @param w 四元数 w（标量）分量。
 * @param out 输出矩阵，默认新建。
 * @returns 写入旋转矩阵后的 out。
 */
export declare function quaternionMat4(x: number, y: number, z: number, w: number, out?: Float32Array): Float32Array;
/**
 * 由轴角（弧度）生成行向量旋转矩阵。
 * @param axisX 旋转轴 X 分量（无需预先归一化）。
 * @param axisY 旋转轴 Y 分量（无需预先归一化）。
 * @param axisZ 旋转轴 Z 分量（无需预先归一化）。
 * @param radians 旋转角度（弧度）。
 * @param out 输出矩阵，默认新建。
 * @returns 写入旋转矩阵后的 out。
 */
export declare function axisAngleMat4(axisX: number, axisY: number, axisZ: number, radians: number, out?: Float32Array): Float32Array;
/**
 * 欧拉角旋转矩阵（弧度）。按 order 指定依次应用的轴旋转顺序，默认 "XYZ" 表示 Rx * Ry * Rz。
 * 支持 XYZ、XZY、YXZ、YZX、ZXY、ZYX。非法 order 回退 XYZ。
 * @param rx 绕 X 轴的旋转角（弧度）。
 * @param ry 绕 Y 轴的旋转角（弧度）。
 * @param rz 绕 Z 轴的旋转角（弧度）。
 * @param order 依次应用旋转的轴顺序，默认 "XYZ"。
 * @param out 输出矩阵，默认新建。
 * @returns 写入旋转矩阵后的 out。
 */
export declare function eulerMat4(rx: number, ry: number, rz: number, order?: string, out?: Float32Array): Float32Array;
/**
 * 组合 TRS 矩阵：M = S * R * T（行向量：先缩放，再旋转，最后平移）。
 * @param translation [x, y, z]
 * @param rotation 四元数 [x, y, z, w]
 * @param scale [sx, sy, sz]
 * @param out 输出矩阵，默认新建。
 * @returns 组合后的矩阵。
 */
export declare function trsMat4(translation: ArrayLike<number>, rotation: ArrayLike<number>, scale?: ArrayLike<number>, out?: Float32Array): Float32Array;
/**
 * 矩阵转置。
 * @param m 源矩阵。
 * @param out 输出矩阵，默认新建；可与 m 相同。
 * @returns 写入转置结果后的 out。
 */
export declare function transposeMat4(m: Mat4Like, out?: Float32Array): Float32Array;
/**
 * 计算 4×4 行列式。
 * @param m 输入矩阵。
 * @returns 行列式数值。
 */
export declare function determinantMat4(m: Mat4Like): number;
/**
 * 尝试求逆；奇异矩阵返回 null。
 * @param m 输入矩阵。
 * @param out 输出矩阵，默认新建。
 * @returns 逆矩阵；矩阵奇异或不可逆时返回 null。
 */
export declare function tryInvertMat4(m: Mat4Like, out?: Float32Array): Float32Array | null;
/**
 * 求逆；奇异矩阵抛出带说明的错误。
 * @param m 输入矩阵。
 * @param out 输出矩阵，默认新建。
 * @returns 逆矩阵。
 */
export declare function invertMat4(m: Mat4Like, out?: Float32Array): Float32Array;
/**
 * 变换点（含平移）。默认返回新数组；提供 out 时写入 out[offset..offset+2]。
 * @param m 变换矩阵。
 * @param x 点的 X 坐标。
 * @param y 点的 Y 坐标。
 * @param z 点的 Z 坐标。
 * @param out 可选的输出容器（对象或数组）；省略时返回新数组。
 * @param offset 写入 out 时的起始下标，默认 0。
 * @returns 变换后的坐标（提供 out 时返回 out）。
 */
export declare function transformPointMat4(m: Mat4Like, x: number, y: number, z: number, out?: Vec3Like | number[] | Float32Array, offset?: number): [number, number, number];
/**
 * 变换方向向量（忽略平移）。
 * @param m 变换矩阵。
 * @param x 方向向量的 X 分量。
 * @param y 方向向量的 Y 分量。
 * @param z 方向向量的 Z 分量。
 * @param out 可选的输出容器（对象或数组）；省略时返回新数组。
 * @param offset 写入 out 时的起始下标，默认 0。
 * @returns 变换后的方向向量（提供 out 时返回 out）。
 */
export declare function transformDirectionMat4(m: Mat4Like, x: number, y: number, z: number, out?: Vec3Like | number[] | Float32Array, offset?: number): [number, number, number];
/**
 * 计算法线变换矩阵（3×3 行主序）：transpose(inverse(upper3x3(M)))。
 * 用于非均匀缩放/错切场景。奇异矩阵时回退为单位 3×3。
 * @param m 4×4 变换矩阵。
 * @returns 3×3 法线矩阵（行主序）。
 */
export declare function normalMatrix3Mat4(m: Mat4Like): Float64Array;
/**
 * 使用法线矩阵变换法线（不自动归一化）。
 * @param normalMatrix3 3×3 法线矩阵（行主序）。
 * @param x 法线的 X 分量。
 * @param y 法线的 Y 分量。
 * @param z 法线的 Z 分量。
 * @param out 可选的输出容器（对象或数组）；省略时返回新数组。
 * @param offset 写入 out 时的起始下标，默认 0。
 * @returns 变换后的法线（提供 out 时返回 out）。
 */
export declare function transformNormalMat4(normalMatrix3: ArrayLike<number>, x: number, y: number, z: number, out?: Vec3Like | number[] | Float32Array, offset?: number): [number, number, number];
/**
 * 批量就地变换位置缓冲（默认按 xyzw 交错）。
 * @param values 位置缓冲，会被原地修改。
 * @param matrix 行向量 4×4 变换矩阵。
 * @param stride 每个顶点的分量数（3 或 4），默认 4。
 * @returns 传入的 values。
 */
export declare function transformVec4BufferInPlace(values: Float32Array, matrix: Mat4Like, stride?: number): Float32Array;
/**
 * 源上轴到 Y-up 的右手系轴校正矩阵（不转换单位）。
 * @param upAxis 源坐标系上轴名称（Y/Z/X，或 Z_UP/X_UP）；无法识别时按 Y 处理。
 * @returns 将源坐标旋转到 Y-up 的 4×4 矩阵。
 */
export declare function axisConversionMat4(upAxis: string | undefined | null): Float32Array;
/** 分解结果：平移、四元数 (x,y,z,w)、缩放。 */
export interface DecomposedMat4 {
    /** 平移向量 [x, y, z]。 */
    translation: [number, number, number];
    /** 旋转四元数 [x, y, z, w]。 */
    rotation: [number, number, number, number];
    /** 缩放因子 [sx, sy, sz]。 */
    scale: [number, number, number];
}
/**
 * 从仿射矩阵分解 TRS（假设无错切）。若行列式为负，将 X 缩放取负并相应翻转四元数。
 * @param m 仿射变换矩阵。
 * @returns 分解出的平移、旋转四元数与缩放。
 */
export declare function decomposeMat4(m: Mat4Like): DecomposedMat4;
