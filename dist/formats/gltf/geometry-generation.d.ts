/**
 * glTF 缺失属性生成：平面/平滑法线与标准切线推导。
 *
 * - 平面法线（glTF 规范缺省语义）：每个三角面独立法线，索引共享几何会被展开为
 *   非索引（每面 3 个顶点）并同步复制所有顶点属性、蒙皮影响与 morph 增量。
 * - 平滑法线：按三角面面积加权的顶点法线（保留原索引/顶点数）。
 * - 切线：按 UV 面积加权累加的标准切线推导 + Gram-Schmidt 正交化 + 手性 w。
 *   切线 xyz 为单位长度；UV 退化时选择与法线正交的确定性备用切线（w=+1）。
 */
/** glTF 图元模式：独立三角形。 */
export declare const MODE_TRIANGLES = 4;
/** glTF 图元模式：三角形条带。 */
export declare const MODE_TRIANGLE_STRIP = 5;
/** glTF 图元模式：三角形扇。 */
export declare const MODE_TRIANGLE_FAN = 6;
/** 展开后每个顶点使用的稀疏蒙皮影响数据。 */
export interface GenerationInfluences {
    /** 各顶点在影响数组中的区间起点；最后一项为总影响数。 */
    offsets: Uint32Array;
    /** 按顶点影响区间拼接的关节索引。 */
    jointIndices: Uint32Array;
    /** 与关节索引一一对应的蒙皮权重。 */
    jointWeights: Float32Array;
}
/** 单个 morph target 的顶点属性增量。 */
export interface GenerationTarget {
    /** 位置增量数组，每个顶点三个分量。 */
    positions?: Float32Array;
    /** 法线增量数组，每个顶点三个分量。 */
    normals?: Float32Array;
    /** 切线增量数组，每个顶点四个分量。 */
    tangents?: Float32Array;
}
/** 用于生成法线和切线的三角几何快照。 */
export interface GenerationGeometry {
    /** 图元拓扑模式常量。 */
    mode: number;
    /** 顶点数量。 */
    vertexCount: number;
    /** 顶点位置数组，每个顶点包含三个浮点分量。 */
    positions: Float32Array;
    /** 顶点法线数组，每个顶点三个分量；缺失时表示待生成。 */
    normals?: Float32Array;
    /** 顶点切线数组，每个顶点四个分量（xyz 与手性 w）。 */
    tangents?: Float32Array;
    /** 按 UV 通道编号索引的二维纹理坐标数组。 */
    uvs: Map<number, Float32Array>;
    /** 顶点 RGB 颜色数组，每个顶点三个分量。 */
    colors?: Float32Array;
    /** 顶点透明度数组，每个顶点一个分量。 */
    colorAlphas?: Float32Array;
    /** 按图元模式排列的顶点索引数组。 */
    indices: Uint32Array;
    /** 蒙皮影响数据；几何不包含蒙皮时为 `null`。 */
    influences: GenerationInfluences | null;
    /** morph target 增量列表，顺序与网格定义一致。 */
    targets: GenerationTarget[];
}
/**
 * 判断图元模式是否为可生成法线或切线的三角模式。
 * @param mode glTF 图元拓扑模式常量。
 */
export declare function isTriangleMode(mode: number): boolean;
/**
 * 计算三角模式展开后的三角形数量；非三角模式返回 0。
 * @param mode glTF 图元拓扑模式常量。
 * @param indexCount 图元索引数量。
 */
export declare function triangleCountFor(mode: number, indexCount: number): number;
/**
 * 将三角模式索引展开为每三个角点一组的连续三角形索引，并保持对应绕序。
 * @param mode glTF 图元拓扑模式常量。
 * @param indices 图元原始顶点索引数组。
 */
export declare function expandTriangleIndices(mode: number, indices: Uint32Array): Uint32Array;
/**
 * 平面法线生成 + 顶点展开（每面独立 3 顶点）。非三角模式原样返回。
 * 返回的几何 mode 归一化为 TRIANGLES，索引为顺序数组 [0..3T-1]。
 * @param geometry 待生成平面法线的三角几何数据。
 */
export declare function generateFlatNormals(geometry: GenerationGeometry): GenerationGeometry;
/**
 * 生成按三角面面积加权的平滑顶点法线，不改变顶点数量与索引；非三角模式原样返回。
 * @param geometry 待生成平滑法线的三角几何数据。
 */
export declare function generateSmoothNormals(geometry: GenerationGeometry): GenerationGeometry;
/**
 * 标准切线推导。需要已存在的法线（源法线或生成的法线）与至少一个 UV 集合。
 * 缺少法线或 UV 时返回 undefined（调用方保留 tangents 为缺失）。
 * @param geometry 待生成切线的三角几何数据。
 * @param uvChannel 可选 UV 通道编号；省略时优先使用通道 0，否则使用编号最小的可用通道。
 */
export declare function generateTangents(geometry: GenerationGeometry, uvChannel?: number): Float32Array | undefined;
