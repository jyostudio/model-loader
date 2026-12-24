/**
 * UsdGeom 隐式 Gprim（Cube、Sphere、Cone、Cylinder、Capsule、Plane、Points）
 * 的过程化几何生成。每个构建器都会输出三角形/四边形拓扑以及按面拐角存储的
 * UV 与朝外法线，场景构建器随后通过和显式 Mesh 相同的 primvar/材质管线处理。
 */
export type ReadPrimValue = (name: string) => any;
export interface PrimitiveGeometry {
    /**
     * 顶点位置列表，每项为 `[x, y, z]`。
     */
    points: Array<[number, number, number]>;
    /**
     * 每个面（多边形）的顶点数量。
     */
    faceVertexCounts: number[];
    /**
     * 按面展开的顶点索引序列（面为三角形或四边形）。
     */
    faceVertexIndices: number[];
    /**
     * 每个面拐角对应的 UV 坐标（用于角点变化的 `primvars:st`）。
     */
    cornerUVs?: Array<[number, number]>;
    /**
     * 每个面拐角对应的朝外单位法线。
     */
    cornerNormals?: Array<[number, number, number]>;
    /**
     * 是否把顶点法线视为平滑（共享顶点法线），而不是逐面拐角的变化法线。
     */
    smoothNormals?: boolean;
}
/**
 * 为受支持的隐式 Gprim 类型（Cube、Sphere、Cone、Cylinder、Capsule、Plane）生成几何体；非过程化或不支持的类型返回 undefined。
 *
 * @param typeName prim 类型名。
 * @param read 按属性名读取 prim 属性值的回调。
 * @param context 用于错误定位的 prim 路径上下文。
 */
export declare function buildPrimitiveGeometry(typeName: string, read: ReadPrimValue, context: string): PrimitiveGeometry | undefined;
