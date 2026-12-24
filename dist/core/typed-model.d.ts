import type { Model } from "./model";
/**
 * 将加载器内部的 Vector 对象/普通数组表示转换为紧凑的 TypedArray 输出。
 *
 * 输出约定：
 * - mesh.vertices / parameterVertices：每顶点 4 个 float（xyzw）
 * - mesh.textureCoordinates：每项 2 个 float（uv）
 * - mesh.normals / colors：每项 3 个 float（xyz / rgb）
 * - mesh.tangents：每项 4 个 float（xyzw）
 * - face 的索引数组：Uint32Array
 * - mesh.skin：扁平化 jointOffsets / jointIndices / jointWeights
 * - skinningData.bindPose / inverseBindPose：每骨骼 16 个 float（行主序）
 * - skinningData.skeletonHierarchy：Int32Array；inheritTypes：Uint8Array
 * - animationClips 的 keyframe.transform：Float32Array(16)
 * @param model 待原地转换的模型。
 * @returns 转换为 TypedArray 后的同一模型对象。
 */
export declare function toTypedArrays(model: Model): Model;
/**
 * 将 TypedArray 输出还原为 Vector 对象/普通数组表示，供需要旧式处理的工具使用
 * （例如 OBJ 的 process() 三角化/法线/切线计算）。
 * @param model 待原地还原的模型。
 * @returns 还原为旧式数组表示后的同一模型对象。
 */
export declare function toRawArrays(model: Model): Model;
/**
 * 将“每顶点一个影响数组”的蒙皮数据扁平化为 offsets + 连续索引/权重数组。
 * @param jointIndices 每个顶点对应的骨骼索引数组。
 * @param jointWeights 每个顶点对应的骨骼权重数组，与索引数组逐项对应。
 * @returns 每个顶点影响区间的起始偏移，以及拼接后的骨骼索引和权重数组。
 */
export declare function flattenSkinInfluences(jointIndices: number[][], jointWeights: number[][]): {
    /** 每个顶点影响区间的起始偏移，长度为顶点数加一。 */
    jointOffsets: Uint32Array;
    /** 各顶点影响按顺序连续拼接后的骨骼索引。 */
    jointIndices: Uint32Array;
    /** 各顶点影响按顺序连续拼接后的权重。 */
    jointWeights: Float32Array;
};
