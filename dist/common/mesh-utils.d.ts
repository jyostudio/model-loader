import type { Mesh } from "../common";
/**
 * 网格处理工具类。
 * 提供三角化、法线计算、切线计算等通用网格处理功能。
 * @class
 */
export declare class MeshUtils {
    private static tempVec3_1;
    private static tempVec3_2;
    private static tempVec3_3;
    private static tempVec3_4;
    /**
     * 三角化网格中的面（扇形三角化）。
     * @param mesh 网格对象。
     */
    static triangulate(mesh: Mesh): void;
    /**
     * 计算网格的法线。
     * @param mesh 网格对象。
     */
    static calculateNormals(mesh: Mesh): void;
    /**
     * 计算网格的切线。
     * @param mesh 网格对象。
     */
    static calculateTangents(mesh: Mesh): void;
}
export default MeshUtils;
