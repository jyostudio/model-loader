import type { Face } from "./model";
type VertexSource = ArrayLike<{
    /** 顶点的 X 坐标。 */
    x: number;
    /** 顶点的 Y 坐标。 */
    y: number;
    /** 顶点的 Z 坐标。 */
    z: number;
}> | Float32Array | Float64Array | Float32Array[];
/**
 * 将单个多边形面三角化，使用耳切法并保留材质、UV/法线/颜色/切线索引等元数据。
 * 支持凹四边形、凹多边形与任意朝向；退化面回退为扇形三角化。
 * @param face 原始面。
 * @param vertices 顶点存储（Vector 数组或 xyzw TypedArray）。
 * @returns 三角形面数组。
 */
export declare function triangulateFace(face: Face, vertices: VertexSource): Face[];
/**
 * 网格处理工具类。
 * 提供三角化、法线计算、切线计算等通用网格处理功能。
 * @class
 */
export declare class MeshUtils {
    /** 法线或切线计算中复用的第一个临时向量。 */
    private static tempVec3_1;
    /** 法线或切线计算中复用的第二个临时向量。 */
    private static tempVec3_2;
    /** 法线或切线计算中复用的第三个临时向量。 */
    private static tempVec3_3;
    /** 切线计算中复用的第四个临时向量。 */
    private static tempVec3_4;
    /** 读取法线时复用的临时向量。 */
    private static tempNormal;
    /**
     * 三角化网格中的面。
     * @param mesh 网格对象。
     */
    static triangulate(mesh: any): void;
    /**
     * 计算网格的法线（缺失法线索引的面）。支持 Vector 数组与 xyzw TypedArray 顶点。
     * @param mesh 网格对象。
     * @param plainOutput 是否以普通 `{x,y,z}` 对象写出（加载器内部用于直接转换 TypedArray；默认输出 Vector3）。
     */
    static calculateNormals(mesh: any, plainOutput?: boolean): void;
    /**
     * 计算网格的切线。
     * @param mesh 网格对象。
     * @param plainOutput 是否以普通 `{x,y,z,w}` 对象写出（加载器内部用于直接转换 TypedArray；默认输出 Vector4）。
     */
    static calculateTangents(mesh: any, plainOutput?: boolean): void;
}
export default MeshUtils;
