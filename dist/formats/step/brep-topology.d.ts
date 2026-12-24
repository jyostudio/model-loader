import { type Mesh } from "../../core/model.js";
import type { Vec3 } from "./math.js";
interface CornerAttr {
    /** 角点法线；缺失时为 null。 */
    normal: Vec3 | null;
    /** 角点纹理坐标；缺失时为 null。 */
    uv: [number, number] | null;
}
interface WorkTri {
    /** 三角形三个顶点的位置索引。 */
    v: [number, number, number];
    /** 三角形三个角点对应的法线与 UV 属性。 */
    attrs: [CornerAttr, CornerAttr, CornerAttr];
    /** 该三角形继承的材质名（可选）。 */
    material?: string;
    /** 该三角形继承的分组名（可选）。 */
    group?: string;
    /** 平滑组编号（可选）。 */
    smoothingGroup?: number;
}
interface WorkMesh {
    /** 工作网格的顶点位置列表。 */
    positions: Vec3[];
    /** 工作网格的三角形列表。 */
    tris: WorkTri[];
}
export interface StepTopologyOptions {
    /** 总开关（默认 true）；设为 false 时跳过全部拓扑修复。 */
    enabled?: boolean;
    /** 是否保留每个面的独立顶点并跳过拓扑修复（默认 false）。 */
    keepFacesIndependent?: boolean;
    /** 顶点焊接的绝对容差；默认 0 表示仅按精确坐标去重（跨面已共享顶点）。 */
    weldTolerance?: number;
    /** 是否执行顶点焊接。 */
    weld?: boolean;
    /** 是否移除退化（近零面积）三角形。 */
    removeDegenerate?: boolean;
    /** 是否移除重复三角形。 */
    removeDuplicateFaces?: boolean;
    /** 是否修复边界边上的 T 接缝。 */
    repairTJunctions?: boolean;
    /** 是否尽力把非流形边拆分为流形片。 */
    splitNonManifoldEdges?: boolean;
    /** 是否沿共享边一致化面绕序。 */
    orientFaces?: boolean;
    /** 对闭合连通分量，有向体积为负时整体翻转（默认 true）；带朝内孔壳的实体可关闭。 */
    orientClosedComponentsOutward?: boolean;
    /** 是否检测三角形自相交。 */
    detectSelfIntersections?: boolean;
    /** 是否对自相交的闭合分量执行体素修复（关闭时仅检测）。 */
    repairSelfIntersections?: boolean;
    /** 修复自相交闭合分量时使用的体素网格分辨率（默认 24）。 */
    selfIntersectionResolution?: number;
    /** 超过该三角形数量时跳过 O(n²) 自相交检测（默认 4000）。 */
    maxSelfIntersectionTriangles?: number;
    /** 在三角化之后、最终拓扑焊接之前执行的实体布尔运算列表。 */
    booleanOperations?: StepBooleanOperation[];
}
export interface StepBooleanOperand {
    /** 按几何实体编号选择操作数（如 MANIFOLD_SOLID_BREP）。 */
    entityId?: number;
    /** 按装配表示编号选择操作数。 */
    representationId?: number;
    /** 按输出网格名称选择操作数。 */
    meshName?: string;
}
export type StepBooleanOperandSpec = number | string | StepBooleanOperand;
export interface StepBooleanOperation {
    /** 布尔运算类型：并集、交集或差集。 */
    operation: "union" | "intersection" | "difference";
    /** 第一个操作数（实体 id、引用字符串、网格名或选择器对象）。 */
    a: StepBooleanOperandSpec;
    /** 第二个操作数。 */
    b: StepBooleanOperandSpec;
    /** 结果网格的名称（可选）。 */
    resultName?: string;
    /** 结果网格的材质覆盖（可选）。 */
    material?: string;
    /** 是否保留原始操作数网格（默认 false）。 */
    keepOperands?: boolean;
}
export interface StepTopologyStats {
    /** 是否启用拓扑修复。 */
    enabled: boolean;
    /** 处理的网格数量。 */
    meshesProcessed: number;
    /** 修复前的顶点数。 */
    verticesBefore: number;
    /** 修复后的顶点数。 */
    verticesAfter: number;
    /** 修复前的三角形数。 */
    trianglesBefore: number;
    /** 修复后的三角形数。 */
    trianglesAfter: number;
    /** 焊接合并掉的顶点数。 */
    weldedVertices: number;
    /** 移除的退化面数。 */
    degenerateFacesRemoved: number;
    /** 移除的重复面数。 */
    duplicateFacesRemoved: number;
    /** 拆分修复的 T 接缝数。 */
    tJunctionsSplit: number;
    /** 检测到的非流形边数。 */
    nonManifoldEdgesDetected: number;
    /** 修复的非流形边数。 */
    nonManifoldEdgesRepaired: number;
    /** 为统一绕序而被翻转的三角形数。 */
    facesFlipped: number;
    /** 被整体定向的闭合分量数。 */
    componentsOriented: number;
    /** 检测到的自相交三角形对数。 */
    selfIntersectionsDetected: number;
    /** 通过体素修复处理的自相交分量数。 */
    selfIntersectionsRepaired: number;
    /** 因超过三角形数量上限而跳过自相交检测的次数。 */
    selfIntersectionDetectionSkipped: number;
    /** 布尔运算记录列表。 */
    booleanOperations: Array<{
        /** 该记录的布尔运算类型。 */
        operation: string;
        /** 第一个操作数的描述文本。 */
        a: string;
        /** 第二个操作数的描述文本。 */
        b: string;
        /** 生成的结果网格名称；失败时为 null。 */
        resultMesh: string | null;
        /** 结果网格的三角形数量。 */
        triangles: number;
        /** 运算状态：applied 或 failed。 */
        status: "applied" | "failed";
        /** 失败原因说明（可选）。 */
        reason?: string;
    }>;
}
/**
 * 按 MeshBuilder 约定（法线去重、保留逐角 UV）把工作网格构建为 Mesh。
 * @param work 工作网格。
 * @param name 输出网格名称。
 */
declare function buildMesh(work: WorkMesh, name: string): Mesh;
/**
 * 对三角网格执行拓扑修复：按序焊接顶点、移除退化/重复面、修复 T 接缝、拆分非流形边、统一绕序、检测并可选修复自交，统计写入 stats。
 * @param mesh 输入网格。
 * @param options 拓扑修复选项。
 * @param stats 可选的统计累加对象。
 */
export declare function repairStepMesh(mesh: Mesh, options?: StepTopologyOptions, stats?: StepTopologyStats): Mesh;
/** 创建全部计数清零的拓扑修复统计对象。 */
export declare function createStepTopologyStats(): StepTopologyStats;
/**
 * 将多个已处于同一世界坐标系的网格合并为一个三角网格，保留法线、UV、材质与分组属性。
 * @param meshes 待合并的网格列表。
 * @param name 结果网格名称。
 */
export declare function mergeStepMeshes(meshes: Mesh[], name: string): Mesh;
/**
 * 用 BSP-CSG 对两个三角网格执行并集、交集或差集布尔运算，并返回结果网格。
 * @param a 第一个操作数网格。
 * @param b 第二个操作数网格。
 * @param operation 布尔运算类型。
 * @param name 结果网格名称。
 */
export declare function stepMeshBoolean(a: Mesh, b: Mesh, operation: "union" | "intersection" | "difference", name?: string): Mesh;
export { buildMesh as buildStepWorkMesh };
