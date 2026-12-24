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
export const IDENTITY_MAT4: readonly number[] = Object.freeze([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1
]);

/**
 * 新建单位矩阵。
 * @returns 新的 4×4 单位矩阵。
 */
export function identityMat4(): Float32Array {
    return new Float32Array(IDENTITY_MAT4);
}

/**
 * 复制矩阵到新的 Float32Array。
 * @param matrix 源矩阵。
 * @returns 新矩阵副本。
 */
export function cloneMat4(matrix: Mat4Like): Float32Array {
    return Float32Array.from(matrix as ArrayLike<number>);
}

/**
 * 判断矩阵是否为单位矩阵（容差比较）。
 * @param matrix 待检查矩阵。
 * @param epsilon 允许的最大绝对误差，默认 1e-7。
 * @returns 是否在误差范围内等于单位矩阵。
 */
export function isIdentityMat4(matrix: Mat4Like, epsilon = 1e-7): boolean {
    if (!matrix || matrix.length < 16) return false;
    for (let i = 0; i < 16; i++) {
        const value = matrix[i];
        if (!Number.isFinite(value) || Math.abs(value - IDENTITY_MAT4[i]) > epsilon) return false;
    }
    return true;
}

/**
 * 行向量矩阵乘法：out = a * b。允许 out 与 a 或 b 为同一数组。
 * @param a 左矩阵。
 * @param b 右矩阵。
 * @param out 输出矩阵，默认新建；可与 a 或 b 相同。
 * @returns 写入结果后的 out。
 */
export function multiplyMat4(a: Mat4Like, b: Mat4Like, out: Float32Array = new Float32Array(16)): Float32Array {
    const a0 = a[0], a1 = a[1], a2 = a[2], a3 = a[3];
    const a4 = a[4], a5 = a[5], a6 = a[6], a7 = a[7];
    const a8 = a[8], a9 = a[9], a10 = a[10], a11 = a[11];
    const a12 = a[12], a13 = a[13], a14 = a[14], a15 = a[15];
    const b0 = b[0], b1 = b[1], b2 = b[2], b3 = b[3];
    const b4 = b[4], b5 = b[5], b6 = b[6], b7 = b[7];
    const b8 = b[8], b9 = b[9], b10 = b[10], b11 = b[11];
    const b12 = b[12], b13 = b[13], b14 = b[14], b15 = b[15];

    out[0] = a0 * b0 + a1 * b4 + a2 * b8 + a3 * b12;
    out[1] = a0 * b1 + a1 * b5 + a2 * b9 + a3 * b13;
    out[2] = a0 * b2 + a1 * b6 + a2 * b10 + a3 * b14;
    out[3] = a0 * b3 + a1 * b7 + a2 * b11 + a3 * b15;
    out[4] = a4 * b0 + a5 * b4 + a6 * b8 + a7 * b12;
    out[5] = a4 * b1 + a5 * b5 + a6 * b9 + a7 * b13;
    out[6] = a4 * b2 + a5 * b6 + a6 * b10 + a7 * b14;
    out[7] = a4 * b3 + a5 * b7 + a6 * b11 + a7 * b15;
    out[8] = a8 * b0 + a9 * b4 + a10 * b8 + a11 * b12;
    out[9] = a8 * b1 + a9 * b5 + a10 * b9 + a11 * b13;
    out[10] = a8 * b2 + a9 * b6 + a10 * b10 + a11 * b14;
    out[11] = a8 * b3 + a9 * b7 + a10 * b11 + a11 * b15;
    out[12] = a12 * b0 + a13 * b4 + a14 * b8 + a15 * b12;
    out[13] = a12 * b1 + a13 * b5 + a14 * b9 + a15 * b13;
    out[14] = a12 * b2 + a13 * b6 + a14 * b10 + a15 * b14;
    out[15] = a12 * b3 + a13 * b7 + a14 * b11 + a15 * b15;
    return out;
}

/**
 * 计算世界矩阵：world = local * parent（行向量约定，先局部后父级）。
 * 根节点的 parent 可传 undefined 或单位矩阵。
 * @param local 局部变换矩阵。
 * @param parent 父级世界矩阵；为空时直接复制 local。
 * @param out 输出矩阵，默认新建。
 * @returns 计算得到的世界矩阵。
 */
export function composeWorldMat4(
    local: Mat4Like,
    parent: Mat4Like | undefined | null,
    out: Float32Array = new Float32Array(16)
): Float32Array {
    if (!parent) {
        for (let i = 0; i < 16; i++) out[i] = local[i];
        return out;
    }
    return multiplyMat4(local, parent, out);
}

/**
 * 构造平移矩阵。
 * @param x X 方向平移量。
 * @param y Y 方向平移量。
 * @param z Z 方向平移量。
 * @param out 输出矩阵，默认新建。
 * @returns 写入平移矩阵后的 out。
 */
export function translationMat4(x: number, y: number, z: number, out: Float32Array = new Float32Array(16)): Float32Array {
    out.set(IDENTITY_MAT4);
    out[12] = x;
    out[13] = y;
    out[14] = z;
    return out;
}

/**
 * 构造缩放矩阵。
 * @param x X 方向缩放因子。
 * @param y Y 方向缩放因子。
 * @param z Z 方向缩放因子。
 * @param out 输出矩阵，默认新建。
 * @returns 写入缩放矩阵后的 out。
 */
export function scaleMat4(x: number, y: number, z: number, out: Float32Array = new Float32Array(16)): Float32Array {
    out.set(IDENTITY_MAT4);
    out[0] = x;
    out[5] = y;
    out[10] = z;
    return out;
}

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
export function quaternionMat4(x: number, y: number, z: number, w: number, out: Float32Array = new Float32Array(16)): Float32Array {
    const lenSq = x * x + y * y + z * z + w * w;
    if (!(lenSq > 1e-30)) return out.set(IDENTITY_MAT4), out;
    const inv = 1 / Math.sqrt(lenSq);
    const qx = x * inv, qy = y * inv, qz = z * inv, qw = w * inv;
    const xx = qx * qx, yy = qy * qy, zz = qz * qz;
    const xy = qx * qy, xz = qx * qz, yz = qy * qz;
    const wx = qw * qx, wy = qw * qy, wz = qw * qz;

    out[0] = 1 - 2 * (yy + zz);
    out[1] = 2 * (xy + wz);
    out[2] = 2 * (xz - wy);
    out[3] = 0;
    out[4] = 2 * (xy - wz);
    out[5] = 1 - 2 * (zz + xx);
    out[6] = 2 * (yz + wx);
    out[7] = 0;
    out[8] = 2 * (xz + wy);
    out[9] = 2 * (yz - wx);
    out[10] = 1 - 2 * (yy + xx);
    out[11] = 0;
    out[12] = 0;
    out[13] = 0;
    out[14] = 0;
    out[15] = 1;
    return out;
}

/**
 * 由轴角（弧度）生成行向量旋转矩阵。
 * @param axisX 旋转轴 X 分量（无需预先归一化）。
 * @param axisY 旋转轴 Y 分量（无需预先归一化）。
 * @param axisZ 旋转轴 Z 分量（无需预先归一化）。
 * @param radians 旋转角度（弧度）。
 * @param out 输出矩阵，默认新建。
 * @returns 写入旋转矩阵后的 out。
 */
export function axisAngleMat4(axisX: number, axisY: number, axisZ: number, radians: number, out: Float32Array = new Float32Array(16)): Float32Array {
    const len = Math.hypot(axisX, axisY, axisZ);
    if (!(len > 1e-30)) return out.set(IDENTITY_MAT4), out;
    const half = radians * 0.5;
    const s = Math.sin(half) / len;
    return quaternionMat4(axisX * s, axisY * s, axisZ * s, Math.cos(half), out);
}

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
export function eulerMat4(rx: number, ry: number, rz: number, order: string = "XYZ", out: Float32Array = new Float32Array(16)): Float32Array {
    const x = axisAngleMat4(1, 0, 0, rx, new Float32Array(16));
    const y = axisAngleMat4(0, 1, 0, ry, new Float32Array(16));
    const z = axisAngleMat4(0, 0, 1, rz, new Float32Array(16));
    const up = order.toUpperCase();
    switch (up) {
        case "XZY": multiplyMat4(x, z, out); return multiplyMat4(out.slice(), y, out);
        case "YXZ": multiplyMat4(y, x, out); return multiplyMat4(out.slice(), z, out);
        case "YZX": multiplyMat4(y, z, out); return multiplyMat4(out.slice(), x, out);
        case "ZXY": multiplyMat4(z, x, out); return multiplyMat4(out.slice(), y, out);
        case "ZYX": multiplyMat4(z, y, out); return multiplyMat4(out.slice(), x, out);
        case "XYZ":
        default: multiplyMat4(x, y, out); return multiplyMat4(out.slice(), z, out);
    }
}

/**
 * 组合 TRS 矩阵：M = S * R * T（行向量：先缩放，再旋转，最后平移）。
 * @param translation [x, y, z]
 * @param rotation 四元数 [x, y, z, w]
 * @param scale [sx, sy, sz]
 * @param out 输出矩阵，默认新建。
 * @returns 组合后的矩阵。
 */
export function trsMat4(
    translation: ArrayLike<number>,
    rotation: ArrayLike<number>,
    scale: ArrayLike<number> = [1, 1, 1],
    out: Float32Array = new Float32Array(16)
): Float32Array {
    const s = scaleMat4(scale[0] ?? 1, scale[1] ?? 1, scale[2] ?? 1, new Float32Array(16));
    const r = quaternionMat4(rotation[0] ?? 0, rotation[1] ?? 0, rotation[2] ?? 0, rotation[3] ?? 1, new Float32Array(16));
    const t = translationMat4(translation[0] ?? 0, translation[1] ?? 0, translation[2] ?? 0, new Float32Array(16));
    multiplyMat4(s, r, out);
    return multiplyMat4(out, t, out);
}

/**
 * 矩阵转置。
 * @param m 源矩阵。
 * @param out 输出矩阵，默认新建；可与 m 相同。
 * @returns 写入转置结果后的 out。
 */
export function transposeMat4(m: Mat4Like, out: Float32Array = new Float32Array(16)): Float32Array {
    const a0 = m[0], a1 = m[1], a2 = m[2], a3 = m[3];
    const a4 = m[4], a5 = m[5], a6 = m[6], a7 = m[7];
    const a8 = m[8], a9 = m[9], a10 = m[10], a11 = m[11];
    const a12 = m[12], a13 = m[13], a14 = m[14], a15 = m[15];
    out[0] = a0; out[1] = a4; out[2] = a8; out[3] = a12;
    out[4] = a1; out[5] = a5; out[6] = a9; out[7] = a13;
    out[8] = a2; out[9] = a6; out[10] = a10; out[11] = a14;
    out[12] = a3; out[13] = a7; out[14] = a11; out[15] = a15;
    return out;
}

/**
 * 计算 4×4 行列式。
 * @param m 输入矩阵。
 * @returns 行列式数值。
 */
export function determinantMat4(m: Mat4Like): number {
    const m0 = m[0], m1 = m[1], m2 = m[2], m3 = m[3];
    const m4 = m[4], m5 = m[5], m6 = m[6], m7 = m[7];
    const m8 = m[8], m9 = m[9], m10 = m[10], m11 = m[11];
    const m12 = m[12], m13 = m[13], m14 = m[14], m15 = m[15];
    return (
        m0 * (m5 * (m10 * m15 - m11 * m14) - m6 * (m9 * m15 - m11 * m13) + m7 * (m9 * m14 - m10 * m13))
        - m1 * (m4 * (m10 * m15 - m11 * m14) - m6 * (m8 * m15 - m11 * m12) + m7 * (m8 * m14 - m10 * m12))
        + m2 * (m4 * (m9 * m15 - m11 * m13) - m5 * (m8 * m15 - m11 * m12) + m7 * (m8 * m13 - m9 * m12))
        - m3 * (m4 * (m9 * m14 - m10 * m13) - m5 * (m8 * m14 - m10 * m12) + m6 * (m8 * m13 - m9 * m12))
    );
}

/**
 * 尝试求逆；奇异矩阵返回 null。
 * @param m 输入矩阵。
 * @param out 输出矩阵，默认新建。
 * @returns 逆矩阵；矩阵奇异或不可逆时返回 null。
 */
export function tryInvertMat4(m: Mat4Like, out: Float32Array = new Float32Array(16)): Float32Array | null {
    const a00 = m[0], a01 = m[1], a02 = m[2], a03 = m[3];
    const a10 = m[4], a11 = m[5], a12 = m[6], a13 = m[7];
    const a20 = m[8], a21 = m[9], a22 = m[10], a23 = m[11];
    const a30 = m[12], a31 = m[13], a32 = m[14], a33 = m[15];

    const b00 = a00 * a11 - a01 * a10;
    const b01 = a00 * a12 - a02 * a10;
    const b02 = a00 * a13 - a03 * a10;
    const b03 = a01 * a12 - a02 * a11;
    const b04 = a01 * a13 - a03 * a11;
    const b05 = a02 * a13 - a03 * a12;
    const b06 = a20 * a31 - a21 * a30;
    const b07 = a20 * a32 - a22 * a30;
    const b08 = a20 * a33 - a23 * a30;
    const b09 = a21 * a32 - a22 * a31;
    const b10 = a21 * a33 - a23 * a31;
    const b11 = a22 * a33 - a23 * a32;

    let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
    if (!Number.isFinite(det) || Math.abs(det) < 1e-30) return null;
    det = 1 / det;

    out[0] = (a11 * b11 - a12 * b10 + a13 * b09) * det;
    out[1] = (a02 * b10 - a01 * b11 - a03 * b09) * det;
    out[2] = (a31 * b05 - a32 * b04 + a33 * b03) * det;
    out[3] = (a22 * b04 - a21 * b05 - a23 * b03) * det;
    out[4] = (a12 * b08 - a10 * b11 - a13 * b07) * det;
    out[5] = (a00 * b11 - a02 * b08 + a03 * b07) * det;
    out[6] = (a32 * b02 - a30 * b05 - a33 * b01) * det;
    out[7] = (a20 * b05 - a22 * b02 + a23 * b01) * det;
    out[8] = (a10 * b10 - a11 * b08 + a13 * b06) * det;
    out[9] = (a01 * b08 - a00 * b10 - a03 * b06) * det;
    out[10] = (a30 * b04 - a31 * b02 + a33 * b00) * det;
    out[11] = (a21 * b02 - a20 * b04 - a23 * b00) * det;
    out[12] = (a11 * b07 - a10 * b09 - a12 * b06) * det;
    out[13] = (a00 * b09 - a01 * b07 + a02 * b06) * det;
    out[14] = (a31 * b01 - a30 * b03 - a32 * b00) * det;
    out[15] = (a20 * b03 - a21 * b01 + a22 * b00) * det;
    return out;
}

/**
 * 求逆；奇异矩阵抛出带说明的错误。
 * @param m 输入矩阵。
 * @param out 输出矩阵，默认新建。
 * @returns 逆矩阵。
 */
export function invertMat4(m: Mat4Like, out: Float32Array = new Float32Array(16)): Float32Array {
    const result = tryInvertMat4(m, out);
    if (!result) throw new Error("矩阵不可逆（行列式接近 0）。");
    return result;
}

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
export function transformPointMat4(
    m: Mat4Like,
    x: number,
    y: number,
    z: number,
    out?: Vec3Like | number[] | Float32Array,
    offset: number = 0
): [number, number, number] {
    const rx = x * m[0] + y * m[4] + z * m[8] + m[12];
    const ry = x * m[1] + y * m[5] + z * m[9] + m[13];
    const rz = x * m[2] + y * m[6] + z * m[10] + m[14];
    if (out) {
        (out as any)[offset] = rx;
        (out as any)[offset + 1] = ry;
        (out as any)[offset + 2] = rz;
        return out as any;
    }
    return [rx, ry, rz];
}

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
export function transformDirectionMat4(
    m: Mat4Like,
    x: number,
    y: number,
    z: number,
    out?: Vec3Like | number[] | Float32Array,
    offset: number = 0
): [number, number, number] {
    const rx = x * m[0] + y * m[4] + z * m[8];
    const ry = x * m[1] + y * m[5] + z * m[9];
    const rz = x * m[2] + y * m[6] + z * m[10];
    if (out) {
        (out as any)[offset] = rx;
        (out as any)[offset + 1] = ry;
        (out as any)[offset + 2] = rz;
        return out as any;
    }
    return [rx, ry, rz];
}

/**
 * 计算法线变换矩阵（3×3 行主序）：transpose(inverse(upper3x3(M)))。
 * 用于非均匀缩放/错切场景。奇异矩阵时回退为单位 3×3。
 * @param m 4×4 变换矩阵。
 * @returns 3×3 法线矩阵（行主序）。
 */
export function normalMatrix3Mat4(m: Mat4Like): Float64Array {
    const inv = tryInvertMat4(m, new Float32Array(16));
    if (!inv) return Float64Array.from([1, 0, 0, 0, 1, 0, 0, 0, 1]);
    // 取 inv 的转置左上 3×3
    return Float64Array.from([
        inv[0], inv[4], inv[8],
        inv[1], inv[5], inv[9],
        inv[2], inv[6], inv[10]
    ]);
}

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
export function transformNormalMat4(
    normalMatrix3: ArrayLike<number>,
    x: number,
    y: number,
    z: number,
    out?: Vec3Like | number[] | Float32Array,
    offset: number = 0
): [number, number, number] {
    const rx = x * normalMatrix3[0] + y * normalMatrix3[3] + z * normalMatrix3[6];
    const ry = x * normalMatrix3[1] + y * normalMatrix3[4] + z * normalMatrix3[7];
    const rz = x * normalMatrix3[2] + y * normalMatrix3[5] + z * normalMatrix3[8];
    if (out) {
        (out as any)[offset] = rx;
        (out as any)[offset + 1] = ry;
        (out as any)[offset + 2] = rz;
        return out as any;
    }
    return [rx, ry, rz];
}

/**
 * 批量就地变换位置缓冲（默认按 xyzw 交错）。
 * @param values 位置缓冲，会被原地修改。
 * @param matrix 行向量 4×4 变换矩阵。
 * @param stride 每个顶点的分量数（3 或 4），默认 4。
 * @returns 传入的 values。
 */
export function transformVec4BufferInPlace(
    values: Float32Array,
    matrix: Mat4Like,
    stride: number = 4
): Float32Array {
    const m0 = matrix[0], m1 = matrix[1], m2 = matrix[2];
    const m4 = matrix[4], m5 = matrix[5], m6 = matrix[6];
    const m8 = matrix[8], m9 = matrix[9], m10 = matrix[10];
    const m12 = matrix[12], m13 = matrix[13], m14 = matrix[14];
    const wIndex = stride - 1;
    for (let i = 0; i < values.length; i += stride) {
        const x = values[i], y = values[i + 1], z = values[i + 2];
        const w = stride === 4 ? values[i + 3] : 1;
        values[i] = x * m0 + y * m4 + z * m8 + (w !== 1 ? m12 * w : m12);
        values[i + 1] = x * m1 + y * m5 + z * m9 + (w !== 1 ? m13 * w : m13);
        values[i + 2] = x * m2 + y * m6 + z * m10 + (w !== 1 ? m14 * w : m14);
        if (stride === 4) values[wIndex] = values[wIndex];
    }
    return values;
}

/**
 * 源上轴到 Y-up 的右手系轴校正矩阵（不转换单位）。
 * @param upAxis 源坐标系上轴名称（Y/Z/X，或 Z_UP/X_UP）；无法识别时按 Y 处理。
 * @returns 将源坐标旋转到 Y-up 的 4×4 矩阵。
 */
export function axisConversionMat4(upAxis: string | undefined | null): Float32Array {
    const axis = (upAxis || "Y").trim().toUpperCase();
    if (axis === "Z" || axis === "Z_UP") {
        // (x, y, z) -> (x, z, -y)
        return Float32Array.from([
            1, 0, 0, 0,
            0, 0, -1, 0,
            0, 1, 0, 0,
            0, 0, 0, 1
        ]);
    }
    if (axis === "X" || axis === "X_UP") {
        // (x, y, z) -> (z, x, y)
        return Float32Array.from([
            0, 1, 0, 0,
            0, 0, 1, 0,
            1, 0, 0, 0,
            0, 0, 0, 1
        ]);
    }
    return identityMat4();
}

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
export function decomposeMat4(m: Mat4Like): DecomposedMat4 {
    const translation: [number, number, number] = [m[12], m[13], m[14]];
    let sx = Math.hypot(m[0], m[1], m[2]);
    const sy = Math.hypot(m[4], m[5], m[6]);
    const sz = Math.hypot(m[8], m[9], m[10]);
    const det = determinantMat4(m);
    if (det < 0) sx = -sx;
    const isx = Math.abs(sx) > 1e-30 ? 1 / sx : 0;
    const isy = sy > 1e-30 ? 1 / sy : 0;
    const isz = sz > 1e-30 ? 1 / sz : 0;
    // 行向量旋转矩阵 R_row（归一化行）；对应列向量旋转矩阵为 R_col = R_row^T。
    // 因此 R_col[i][j] = R_row[j][i]。
    const c00 = m[0] * isx, c01 = m[4] * isy, c02 = m[8] * isz;
    const c10 = m[1] * isx, c11 = m[5] * isy, c12 = m[9] * isz;
    const c20 = m[2] * isx, c21 = m[6] * isy, c22 = m[10] * isz;
    const trace = c00 + c11 + c22;
    let x: number, y: number, z: number, w: number;
    if (trace > 0) {
        const s = Math.sqrt(trace + 1) * 2;
        w = 0.25 * s;
        x = (c21 - c12) / s;
        y = (c02 - c20) / s;
        z = (c10 - c01) / s;
    } else if (c00 > c11 && c00 > c22) {
        const s = Math.sqrt(1 + c00 - c11 - c22) * 2;
        w = (c21 - c12) / s;
        x = 0.25 * s;
        y = (c01 + c10) / s;
        z = (c02 + c20) / s;
    } else if (c11 > c22) {
        const s = Math.sqrt(1 + c11 - c00 - c22) * 2;
        w = (c02 - c20) / s;
        x = (c01 + c10) / s;
        y = 0.25 * s;
        z = (c12 + c21) / s;
    } else {
        const s = Math.sqrt(1 + c22 - c00 - c11) * 2;
        w = (c10 - c01) / s;
        x = (c02 + c20) / s;
        y = (c12 + c21) / s;
        z = 0.25 * s;
    }
    return { translation, rotation: [x, y, z, w], scale: [sx, sy, sz] };
}
