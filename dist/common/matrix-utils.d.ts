/**
 * 矩阵工具类。
 * 提供 4x4 矩阵运算的纯数组实现（不依赖 Matrix 类）。
 * @class
 */
export declare class MatrixUtils {
    /**
     * 4x4 矩阵乘法（行主序）。
     * @param a 第一个矩阵（16 元素数组）。
     * @param b 第二个矩阵（16 元素数组）。
     * @returns 结果矩阵（16 元素数组）。
     */
    static multiply(a: ArrayLike<number>, b: ArrayLike<number>): number[];
    /**
     * 4x4 矩阵求逆（行主序）。
     * @param m 输入矩阵（16 元素数组）。
     * @returns 逆矩阵（16 元素数组），如果不可逆则返回 null。
     */
    static invert(m: ArrayLike<number>): number[] | null;
    /**
     * 创建单位矩阵。
     * @returns 单位矩阵（16 元素数组）。
     */
    static identity(): number[];
    /**
     * 创建平移矩阵。
     * @param x X 轴平移量。
     * @param y Y 轴平移量。
     * @param z Z 轴平移量。
     * @returns 平移矩阵（16 元素数组）。
     */
    static createTranslation(x: number, y: number, z: number): number[];
    /**
     * 创建缩放矩阵。
     * @param x X 轴缩放。
     * @param y Y 轴缩放。
     * @param z Z 轴缩放。
     * @returns 缩放矩阵（16 元素数组）。
     */
    static createScale(x: number, y: number, z: number): number[];
    /**
     * 创建绕 X 轴旋转矩阵。
     * @param angle 旋转角度（弧度）。
     * @returns 旋转矩阵（16 元素数组）。
     */
    static createRotationX(angle: number): number[];
    /**
     * 创建绕 Y 轴旋转矩阵。
     * @param angle 旋转角度（弧度）。
     * @returns 旋转矩阵（16 元素数组）。
     */
    static createRotationY(angle: number): number[];
    /**
     * 创建绕 Z 轴旋转矩阵。
     * @param angle 旋转角度（弧度）。
     * @returns 旋转矩阵（16 元素数组）。
     */
    static createRotationZ(angle: number): number[];
    /**
     * 矩阵转置。
     * @param m 输入矩阵（16 元素数组）。
     * @returns 转置矩阵（16 元素数组）。
     */
    static transpose(m: ArrayLike<number>): number[];
    /**
     * 变换向量（v * M）。
     * @param v 向量 [x, y, z] 或 [x, y, z, w]。
     * @param m 矩阵（16 元素数组）。
     * @returns 变换后的向量 [x, y, z, w]。
     */
    static transformVector(v: ArrayLike<number>, m: ArrayLike<number>): number[];
}
export default MatrixUtils;
