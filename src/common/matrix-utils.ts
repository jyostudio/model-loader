/**
 * 矩阵工具类。
 * 提供 4x4 矩阵运算的纯数组实现（不依赖 Matrix 类）。
 * @class
 */
export class MatrixUtils {
    /**
     * 4x4 矩阵乘法（行主序）。
     * @param a 第一个矩阵（16 元素数组）。
     * @param b 第二个矩阵（16 元素数组）。
     * @returns 结果矩阵（16 元素数组）。
     */
    public static multiply(a: ArrayLike<number>, b: ArrayLike<number>): number[] {
        const out = new Array(16).fill(0);
        for (let i = 0; i < 4; i++) {
            for (let j = 0; j < 4; j++) {
                let sum = 0;
                for (let k = 0; k < 4; k++) {
                    sum += a[i * 4 + k] * b[k * 4 + j];
                }
                out[i * 4 + j] = sum;
            }
        }
        return out;
    }

    /**
     * 4x4 矩阵求逆（行主序）。
     * @param m 输入矩阵（16 元素数组）。
     * @returns 逆矩阵（16 元素数组），如果不可逆则返回 null。
     */
    public static invert(m: ArrayLike<number>): number[] | null {
        const inv = new Array(16).fill(0);

        inv[0] = m[5] * m[10] * m[15] -
            m[5] * m[11] * m[14] -
            m[9] * m[6] * m[15] +
            m[9] * m[7] * m[14] +
            m[13] * m[6] * m[11] -
            m[13] * m[7] * m[10];

        inv[4] = -m[4] * m[10] * m[15] +
            m[4] * m[11] * m[14] +
            m[8] * m[6] * m[15] -
            m[8] * m[7] * m[14] -
            m[12] * m[6] * m[11] +
            m[12] * m[7] * m[10];

        inv[8] = m[4] * m[9] * m[15] -
            m[4] * m[11] * m[13] -
            m[8] * m[5] * m[15] +
            m[8] * m[7] * m[13] +
            m[12] * m[5] * m[11] -
            m[12] * m[7] * m[9];

        inv[12] = -m[4] * m[9] * m[14] +
            m[4] * m[10] * m[13] +
            m[8] * m[5] * m[14] -
            m[8] * m[6] * m[13] -
            m[12] * m[5] * m[10] +
            m[12] * m[6] * m[9];

        inv[1] = -m[1] * m[10] * m[15] +
            m[1] * m[11] * m[14] +
            m[9] * m[2] * m[15] -
            m[9] * m[3] * m[14] -
            m[13] * m[2] * m[11] +
            m[13] * m[3] * m[10];

        inv[5] = m[0] * m[10] * m[15] -
            m[0] * m[11] * m[14] -
            m[8] * m[2] * m[15] +
            m[8] * m[3] * m[14] +
            m[12] * m[2] * m[11] -
            m[12] * m[3] * m[10];

        inv[9] = -m[0] * m[9] * m[15] +
            m[0] * m[11] * m[13] +
            m[8] * m[1] * m[15] -
            m[8] * m[3] * m[13] -
            m[12] * m[1] * m[11] +
            m[12] * m[3] * m[9];

        inv[13] = m[0] * m[9] * m[14] -
            m[0] * m[10] * m[13] -
            m[8] * m[1] * m[14] +
            m[8] * m[2] * m[13] +
            m[12] * m[1] * m[10] -
            m[12] * m[2] * m[9];

        inv[2] = m[1] * m[6] * m[15] -
            m[1] * m[7] * m[14] -
            m[5] * m[2] * m[15] +
            m[5] * m[3] * m[14] +
            m[13] * m[2] * m[7] -
            m[13] * m[3] * m[6];

        inv[6] = -m[0] * m[6] * m[15] +
            m[0] * m[7] * m[14] +
            m[4] * m[2] * m[15] -
            m[4] * m[3] * m[14] -
            m[12] * m[2] * m[7] +
            m[12] * m[3] * m[6];

        inv[10] = m[0] * m[5] * m[15] -
            m[0] * m[7] * m[13] -
            m[4] * m[1] * m[15] +
            m[4] * m[3] * m[13] +
            m[12] * m[1] * m[7] -
            m[12] * m[3] * m[5];

        inv[14] = -m[0] * m[5] * m[14] +
            m[0] * m[6] * m[13] +
            m[4] * m[1] * m[14] -
            m[4] * m[2] * m[13] -
            m[12] * m[1] * m[6] +
            m[12] * m[2] * m[5];

        inv[3] = -m[1] * m[6] * m[11] +
            m[1] * m[7] * m[10] +
            m[5] * m[2] * m[11] -
            m[5] * m[3] * m[10] -
            m[9] * m[2] * m[7] +
            m[9] * m[3] * m[6];

        inv[7] = m[0] * m[6] * m[11] -
            m[0] * m[7] * m[10] -
            m[4] * m[2] * m[11] +
            m[4] * m[3] * m[10] +
            m[8] * m[2] * m[7] -
            m[8] * m[3] * m[6];

        inv[11] = -m[0] * m[5] * m[11] +
            m[0] * m[7] * m[9] +
            m[4] * m[1] * m[11] -
            m[4] * m[3] * m[9] -
            m[8] * m[1] * m[7] +
            m[8] * m[3] * m[5];

        inv[15] = m[0] * m[5] * m[10] -
            m[0] * m[6] * m[9] -
            m[4] * m[1] * m[10] +
            m[4] * m[2] * m[9] +
            m[8] * m[1] * m[6] -
            m[8] * m[2] * m[5];

        let det = m[0] * inv[0] + m[1] * inv[4] + m[2] * inv[8] + m[3] * inv[12];
        if (det === 0) return null;
        det = 1.0 / det;
        for (let i = 0; i < 16; i++) inv[i] = inv[i] * det;
        return inv;
    }

    /**
     * 创建单位矩阵。
     * @returns 单位矩阵（16 元素数组）。
     */
    public static identity(): number[] {
        return [
            1, 0, 0, 0,
            0, 1, 0, 0,
            0, 0, 1, 0,
            0, 0, 0, 1
        ];
    }

    /**
     * 创建平移矩阵。
     * @param x X 轴平移量。
     * @param y Y 轴平移量。
     * @param z Z 轴平移量。
     * @returns 平移矩阵（16 元素数组）。
     */
    public static createTranslation(x: number, y: number, z: number): number[] {
        return [
            1, 0, 0, 0,
            0, 1, 0, 0,
            0, 0, 1, 0,
            x, y, z, 1
        ];
    }

    /**
     * 创建缩放矩阵。
     * @param x X 轴缩放。
     * @param y Y 轴缩放。
     * @param z Z 轴缩放。
     * @returns 缩放矩阵（16 元素数组）。
     */
    public static createScale(x: number, y: number, z: number): number[] {
        return [
            x, 0, 0, 0,
            0, y, 0, 0,
            0, 0, z, 0,
            0, 0, 0, 1
        ];
    }

    /**
     * 创建绕 X 轴旋转矩阵。
     * @param angle 旋转角度（弧度）。
     * @returns 旋转矩阵（16 元素数组）。
     */
    public static createRotationX(angle: number): number[] {
        const c = Math.cos(angle);
        const s = Math.sin(angle);
        return [
            1, 0, 0, 0,
            0, c, s, 0,
            0, -s, c, 0,
            0, 0, 0, 1
        ];
    }

    /**
     * 创建绕 Y 轴旋转矩阵。
     * @param angle 旋转角度（弧度）。
     * @returns 旋转矩阵（16 元素数组）。
     */
    public static createRotationY(angle: number): number[] {
        const c = Math.cos(angle);
        const s = Math.sin(angle);
        return [
            c, 0, -s, 0,
            0, 1, 0, 0,
            s, 0, c, 0,
            0, 0, 0, 1
        ];
    }

    /**
     * 创建绕 Z 轴旋转矩阵。
     * @param angle 旋转角度（弧度）。
     * @returns 旋转矩阵（16 元素数组）。
     */
    public static createRotationZ(angle: number): number[] {
        const c = Math.cos(angle);
        const s = Math.sin(angle);
        return [
            c, s, 0, 0,
            -s, c, 0, 0,
            0, 0, 1, 0,
            0, 0, 0, 1
        ];
    }

    /**
     * 矩阵转置。
     * @param m 输入矩阵（16 元素数组）。
     * @returns 转置矩阵（16 元素数组）。
     */
    public static transpose(m: ArrayLike<number>): number[] {
        return [
            m[0], m[4], m[8], m[12],
            m[1], m[5], m[9], m[13],
            m[2], m[6], m[10], m[14],
            m[3], m[7], m[11], m[15]
        ];
    }

    /**
     * 变换向量（v * M）。
     * @param v 向量 [x, y, z] 或 [x, y, z, w]。
     * @param m 矩阵（16 元素数组）。
     * @returns 变换后的向量 [x, y, z, w]。
     */
    public static transformVector(v: ArrayLike<number>, m: ArrayLike<number>): number[] {
        const x = v[0], y = v[1], z = v[2], w = v.length > 3 ? v[3] : 1;
        return [
            x * m[0] + y * m[4] + z * m[8] + w * m[12],
            x * m[1] + y * m[5] + z * m[9] + w * m[13],
            x * m[2] + y * m[6] + z * m[10] + w * m[14],
            x * m[3] + y * m[7] + z * m[11] + w * m[15]
        ];
    }
}

export default MatrixUtils;
