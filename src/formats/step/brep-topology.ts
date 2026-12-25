/**
 * STEP 三角化后的拓扑修复与实体布尔运算。
 *
 * - 焊接位置接近的顶点（按每个输出网格 / 实体项）
 * - 移除退化与重复三角形
 * - 拆分边界边上的 T 接缝（包括插值后的法线与 UV）
 * - 将非流形边拆分为流形片（尽力而为）
 * - 跨共享边一致化面绕序，并使闭合分量朝外
 * - 检测三角形自相交，并可为闭合分量执行可选的体素化 marching tetrahedra 修复
 * - 对三角网格执行 BSP-CSG 并集 / 交集 / 差集
 */
import { MeshBuilder } from "../../utils/geometry.js";
import { GeometryType, type Face, type Mesh } from "../../core/model.js";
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
 * 返回 value；仅当其为 undefined 时返回 fallback。
 * @param value 可选输入值。
 * @param fallback 缺省值。
 */
function defaultValue<T>(value: T | undefined, fallback: T): T {
    return value === undefined ? fallback : value;
}

/**
 * 三维向量相减。
 * @param a 被减向量。
 * @param b 减去的向量。
 */
function sub(a: Vec3, b: Vec3): Vec3 { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
/**
 * 三维向量相加。
 * @param a 第一个向量。
 * @param b 第二个向量。
 */
function add(a: Vec3, b: Vec3): Vec3 { return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]; }
/**
 * 三维向量数乘。
 * @param a 向量。
 * @param s 缩放因子。
 */
function scale(a: Vec3, s: number): Vec3 { return [a[0] * s, a[1] * s, a[2] * s]; }
/**
 * 计算两个三维向量的点积。
 * @param a 第一个向量。
 * @param b 第二个向量。
 */
function dot(a: Vec3, b: Vec3): number { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
/**
 * 计算两个三维向量的叉积。
 * @param a 第一个向量。
 * @param b 第二个向量。
 */
function cross(a: Vec3, b: Vec3): Vec3 {
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
/**
 * 计算三维向量的欧氏长度。
 * @param a 向量。
 */
function len(a: Vec3): number { return Math.hypot(a[0], a[1], a[2]); }
/**
 * 将向量归一化为单位向量；零向量或非有限长度返回 null。
 * @param a 待归一化的向量。
 */
function norm(a: Vec3): Vec3 | null {
    const l = len(a);
    return l > 1e-15 && Number.isFinite(l) ? [a[0] / l, a[1] / l, a[2] / l] : null;
}
/**
 * 计算两点间的欧氏距离。
 * @param a 第一个点。
 * @param b 第二个点。
 */
function dist(a: Vec3, b: Vec3): number { return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]); }
/**
 * 按 a→b→c 的绕序求三角形单位法线，退化时返回 null。
 * @param a 第一个顶点。
 * @param b 第二个顶点。
 * @param c 第三个顶点。
 */
function triNormal(a: Vec3, b: Vec3, c: Vec3): Vec3 | null { return norm(cross(sub(b, a), sub(c, a))); }

/**
 * 计算网格顶点包围盒的对角线长度，作为相对容差的尺度基准。
 * @param mesh 输入网格。
 */
function meshDiagonal(mesh: Mesh): number {
    let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < mesh.vertices.length; i += 4) {
        const x = mesh.vertices[i], y = mesh.vertices[i + 1], z = mesh.vertices[i + 2];
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
        minX = Math.min(minX, x); maxX = Math.max(maxX, x);
        minY = Math.min(minY, y); maxY = Math.max(maxY, y);
        minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
    }
    if (!Number.isFinite(minX)) return 1;
    return Math.max(1e-12, Math.hypot(maxX - minX, maxY - minY, maxZ - minZ));
}

/**
 * 从 Mesh 中提取顶点位置与逐角属性（法线、UV）组成拓扑修复用的工作网格。
 * @param mesh 输入网格。
 */
function extractWorkMesh(mesh: Mesh): WorkMesh {
    const positions: Vec3[] = [];
    for (let i = 0; i < mesh.vertices.length; i += 4) {
        positions.push([mesh.vertices[i], mesh.vertices[i + 1], mesh.vertices[i + 2]]);
    }
    const tris: WorkTri[] = [];
    const getNormal =
        /**
         * 按索引读取法线向量，缺失或越界时返回 null。
         * @param index 顶点法线索引。
         */
        (index: number): Vec3 | null => {
        if (!mesh.normals) return null;
        const o = index * 3;
        if (o + 2 >= mesh.normals.length) return null;
        return [mesh.normals[o], mesh.normals[o + 1], mesh.normals[o + 2]];
    };
    const getUv =
        /**
         * 按索引读取纹理坐标，缺失或越界时返回 null。
         * @param index UV 索引。
         */
        (index: number): [number, number] | null => {
        if (!mesh.textureCoordinates) return null;
        const o = index * 2;
        if (o + 1 >= mesh.textureCoordinates.length) return null;
        return [mesh.textureCoordinates[o], mesh.textureCoordinates[o + 1]];
    };
    for (const face of mesh.faces) {
        const vi = Array.from(face.vertexIndices as ArrayLike<number>);
        if (vi.length < 3) continue;
        const ni = face.normalIndices ? Array.from(face.normalIndices as ArrayLike<number>) : [];
        const ti = face.textureIndices ? Array.from(face.textureIndices as ArrayLike<number>) : [];
        const corner =
            /**
             * 读取面内第 k 个角点的法线与 UV 属性。
             * @param k 面内角点序号。
             */
            (k: number): CornerAttr => ({
            normal: k < ni.length ? getNormal(ni[k]) : null,
            uv: k < ti.length ? getUv(ti[k]) : null
        });
        const mat = face.material;
        if (vi.length === 3) {
            tris.push({
                v: [vi[0], vi[1], vi[2]],
                attrs: [corner(0), corner(1), corner(2)],
                material: mat, group: face.group, smoothingGroup: face.smoothingGroup
            });
        } else {
            for (let i = 1; i + 1 < vi.length; i++) {
                tris.push({
                    v: [vi[0], vi[i], vi[i + 1]],
                    attrs: [corner(0), corner(i), corner(i + 1)],
                    material: mat, group: face.group, smoothingGroup: face.smoothingGroup
                });
            }
        }
    }
    return { positions, tris };
}

/**
 * 按 MeshBuilder 约定（法线去重、保留逐角 UV）把工作网格构建为 Mesh。
 * @param work 工作网格。
 * @param name 输出网格名称。
 */
function buildMesh(work: WorkMesh, name: string): Mesh {
    // 与 STEP 加载器的 MeshBuilder 约定保持一致（法线去重、保留逐角 UV）。
    const builder = new MeshBuilder({ dedupePositions: true, dedupeNormals: true, dedupeColors: true });
    // 保持输入顶点顺序（测试与消费者依赖稳定的顶点数组；面仍引用下方
    // 返回的去重后索引）。
    for (const p of work.positions) {
        builder.addVertexUnique(p[0], p[1], p[2], 1);
    }
    for (const tri of work.tris) {
        const [a, b, c] = tri.v;
        const pa = work.positions[a], pb = work.positions[b], pc = work.positions[c];
        if (!pa || !pb || !pc) continue;
        const v0 = builder.addVertexUnique(pa[0], pa[1], pa[2], 1);
        const v1 = builder.addVertexUnique(pb[0], pb[1], pb[2], 1);
        const v2 = builder.addVertexUnique(pc[0], pc[1], pc[2], 1);
        if (v0 === v1 || v1 === v2 || v0 === v2) continue;
        const normals: number[] = [];
        const uvs: number[] = [];
        let hasNormal = true, hasUv = true;
        for (const attr of tri.attrs) {
            if (attr.normal) normals.push(builder.addNormal(attr.normal[0], attr.normal[1], attr.normal[2]));
            else { hasNormal = false; break; }
        }
        for (const attr of tri.attrs) {
            if (attr.uv) uvs.push(builder.addUV(attr.uv[0], attr.uv[1]));
            else { hasUv = false; break; }
        }
        builder.addFace([v0, v1, v2], {
            normals: hasNormal ? normals : undefined,
            uvs: hasUv ? uvs : undefined,
            material: tri.material,
            group: tri.group,
            smoothingGroup: tri.smoothingGroup
        });
    }
    const mesh = builder.build(name, GeometryType.Mesh);
    mesh.type = GeometryType.Mesh;
    return mesh;
}

/**
 * 按容差焊接重合顶点并返回被合并的顶点数；tolerance 不大于 0 时按精确坐标去重。
 * @param work 工作网格。
 * @param tolerance 焊接的绝对位置容差。
 */
function weldWorkMesh(work: WorkMesh, tolerance: number): number {
    const { positions } = work;
    const map = new Int32Array(positions.length);
    const newPositions: Vec3[] = [];
    let welded = 0;
    if (tolerance <= 0) {
        const exact = new Map<string, number>();
        for (let i = 0; i < positions.length; i++) {
            const p = positions[i];
            const key = `${p[0]},${p[1]},${p[2]}`;
            let id = exact.get(key);
            if (id === undefined) { id = newPositions.length; newPositions.push(p); exact.set(key, id); }
            else welded++;
            map[i] = id;
        }
    } else {
        const cell = Math.max(tolerance, 1e-14);
        const grid = new Map<string, number[]>();
        const cellKey =
            /**
             * 生成坐标精确值的字符串去重键。
             * @param x X 坐标。
             * @param y Y 坐标。
             * @param z Z 坐标。
             */
            (x: number, y: number, z: number): string => `${x},${y},${z}`;
        const tol2 = tolerance * tolerance;
        for (let i = 0; i < positions.length; i++) {
            const p = positions[i];
            const gx = Math.floor(p[0] / cell), gy = Math.floor(p[1] / cell), gz = Math.floor(p[2] / cell);
            let found = -1;
            for (let dx = -1; dx <= 1 && found < 0; dx++) for (let dy = -1; dy <= 1 && found < 0; dy++) for (let dz = -1; dz <= 1; dz++) {
                const bucket = grid.get(cellKey(gx + dx, gy + dy, gz + dz));
                if (!bucket) continue;
                for (const id of bucket) {
                    const q = newPositions[id];
                    const ddx = q[0] - p[0], ddy = q[1] - p[1], ddz = q[2] - p[2];
                    if (ddx * ddx + ddy * ddy + ddz * ddz <= tol2) { found = id; break; }
                }
                if (found >= 0) break;
            }
            if (found >= 0) { map[i] = found; welded++; }
            else {
                const id = newPositions.length;
                newPositions.push(p);
                const key = cellKey(gx, gy, gz);
                let bucket = grid.get(key);
                if (!bucket) { bucket = []; grid.set(key, bucket); }
                bucket.push(id);
                map[i] = id;
            }
        }
    }
    work.positions = newPositions;
    for (const tri of work.tris) {
        tri.v = [map[tri.v[0]], map[tri.v[1]], map[tri.v[2]]];
    }
    return welded;
}

/**
 * 移除退化（近零面积）及重复三角形（顶点集合相同），返回移除数量。
 * @param work 工作网格。
 * @param scale 用于面积阈值的尺度。
 * @param removeDegenerate 是否移除退化三角形。
 * @param removeDuplicates 是否移除重复三角形。
 */
function removeDegenerateAndDuplicates(
    work: WorkMesh,
    scale: number,
    removeDegenerate = true,
    removeDuplicates = true
): { 
    /** 该轮移除的退化三角形数量。 */
    degenerate: number; 
    /** 该轮移除的重复三角形数量。 */
    duplicates: number } {
    let degenerate = 0, duplicates = 0;
    const areaEps = Math.max(1e-24, scale * scale * 1e-14);
    const seen = new Set<string>();
    const out: WorkTri[] = [];
    for (const tri of work.tris) {
        const [a, b, c] = tri.v;
        if (a === b || b === c || a === c) { if (removeDegenerate) { degenerate++; continue; } }
        const pa = work.positions[a], pb = work.positions[b], pc = work.positions[c];
        if (!pa || !pb || !pc) { if (removeDegenerate) { degenerate++; continue; } }
        const area = 0.5 * len(cross(sub(pb, pa), sub(pc, pa)));
        if (!(area > areaEps) || !Number.isFinite(area)) { if (removeDegenerate) { degenerate++; continue; } }
        const sorted = [a, b, c].slice().sort((x, y) => x - y).join(",");
        if (removeDuplicates) {
            if (seen.has(sorted)) { duplicates++; continue; }
            seen.add(sorted);
        }
        out.push(tri);
    }
    work.tris = out;
    return { degenerate, duplicates };
}

/**
 * 生成无向边的字符串键（较小顶点号在前）。
 * @param a 端点 A 的顶点编号。
 * @param b 端点 B 的顶点编号。
 */
function edgeKey(a: number, b: number): string { return a < b ? `${a},${b}` : `${b},${a}`; }

/**
 * 建立无向边键到包含该边的三角形索引列表的映射。
 * @param tris 三角形列表。
 */
function triangleEdgeMap(tris: WorkTri[]): Map<string, number[]> {
    const map = new Map<string, number[]>();
    for (let ti = 0; ti < tris.length; ti++) {
        const v = tris[ti].v;
        for (let e = 0; e < 3; e++) {
            const key = edgeKey(v[e], v[(e + 1) % 3]);
            const list = map.get(key);
            if (list) list.push(ti); else map.set(key, [ti]);
        }
    }
    return map;
}

/**
 * 按参数 t 线性插值两个角点的法线（重新归一化）与 UV。
 * @param a 起点角属性。
 * @param b 终点角属性。
 * @param t 插值比例。
 */
function interpolateCorner(a: CornerAttr, b: CornerAttr, t: number): CornerAttr {
    const normal = a.normal && b.normal ? norm([
        a.normal[0] * (1 - t) + b.normal[0] * t,
        a.normal[1] * (1 - t) + b.normal[1] * t,
        a.normal[2] * (1 - t) + b.normal[2] * t
    ]) : null;
    const uv: [number, number] | null = a.uv && b.uv
        ? [a.uv[0] * (1 - t) + b.uv[0] * t, a.uv[1] * (1 - t) + b.uv[1] * t]
        : null;
    return { normal, uv };
}

/**
 * 多轮拆分边界边上的 T 接缝：把落在边内部的顶点处插入新顶点并插值角点属性，返回拆分次数。
 * @param work 工作网格。
 * @param tolerance 距离容差。
 * @param maxSplits 允许的最大拆分次数。
 */
function repairTJunctions(work: WorkMesh, tolerance: number, maxSplits = 100000): number {
    let splitCount = 0;
    const distTol = Math.max(tolerance, 1e-10);
    for (let pass = 0; pass < 8; pass++) {
        const edgeMap = triangleEdgeMap(work.tris);
        const boundaryEdges: Array<{ 
            /** 边界边第一个端点的顶点编号（较小者）。 */
            a: number; 
            /** 边界边第二个端点的顶点编号（较大者）。 */
            b: number; 
            /** 无向边的字符串键（a,b）。 */
            key: string }> = [];
        for (const [key, list] of edgeMap) {
            if (list.length !== 1) continue;
            const [sa, sb] = key.split(",");
            boundaryEdges.push({ a: Number(sa), b: Number(sb), key });
        }
        if (boundaryEdges.length === 0) break;
        let changed = false;
        for (const edge of boundaryEdges) {
            if (splitCount >= maxSplits) return splitCount;
            const pa = work.positions[edge.a], pb = work.positions[edge.b];
            const dir = sub(pb, pa);
            const len2 = dot(dir, dir);
            const edgeLen = Math.sqrt(len2);
            if (!(edgeLen > distTol * 2)) continue;
            const splits: Array<{ 
                /** 拆出顶点在边上的参数位置 [0, 1]。 */
                t: number; 
                /** 拆出顶点的顶点编号。 */
                vertex: number }> = [];
            for (let vi = 0; vi < work.positions.length; vi++) {
                if (vi === edge.a || vi === edge.b) continue;
                const p = work.positions[vi];
                // 投影前先用包围盒排除。
                if (p[0] < Math.min(pa[0], pb[0]) - distTol || p[0] > Math.max(pa[0], pb[0]) + distTol ||
                    p[1] < Math.min(pa[1], pb[1]) - distTol || p[1] > Math.max(pa[1], pb[1]) + distTol ||
                    p[2] < Math.min(pa[2], pb[2]) - distTol || p[2] > Math.max(pa[2], pb[2]) + distTol) continue;
                const t = dot(sub(p, pa), dir) / len2;
                if (t <= 1e-8 || t >= 1 - 1e-8) continue;
                const q = add(pa, scale(dir, t));
                if (dist(q, p) > distTol) continue;
                splits.push({ t, vertex: vi });
            }
            if (splits.length === 0) continue;
            splits.sort((a, b) => a.t - b.t);
            // 每个参数簇只保留最近的点。
            const chain: number[] = [edge.a];
            for (const s of splits) {
                if (chain[chain.length - 1] !== s.vertex) chain.push(s.vertex);
            }
            chain.push(edge.b);
            // 找到包含该边界边的三角形并拆分它。
            const triIndex = edgeMap.get(edge.key)![0];
            const tri = work.tris[triIndex];
            let e0 = -1, e1 = -1, opposite = -1;
            for (let e = 0; e < 3; e++) {
                const x = tri.v[e], y = tri.v[(e + 1) % 3];
                if ((x === edge.a && y === edge.b) || (x === edge.b && y === edge.a)) {
                    e0 = e; e1 = (e + 1) % 3; opposite = (e + 2) % 3;
                    break;
                }
            }
            if (e0 < 0) continue;
            // 构造与三角形从 e0 到 e1 遍历顺序一致的边顺序。
            const startVertex = tri.v[e0], endVertex = tri.v[e1];
            const ordered = startVertex === edge.a ? chain.slice() : chain.slice().reverse();
            const attrAtEndpoint =
                /**
                 * 为边界边拆分出的顶点选择复用起始还是结束角点的属性。
                 * @param vertex 拆出顶点的编号。
                 */
                (vertex: number): CornerAttr => {
                return vertex === startVertex ? tri.attrs[e0] : tri.attrs[e1];
            };
            const aStart = attrAtEndpoint(edge.a), bEnd = attrAtEndpoint(edge.b);
            const replacement: WorkTri[] = [];
            for (let i = 0; i + 1 < ordered.length; i++) {
                const u = ordered[i], v = ordered[i + 1];
                const tu = edgeLen > 0 ? dot(sub(work.positions[u], pa), dir) / len2 : 0;
                const tv = edgeLen > 0 ? dot(sub(work.positions[v], pa), dir) / len2 : 0;
                const attrU = (u === edge.a || u === edge.b) ? (u === edge.a ? aStart : bEnd) : interpolateCorner(aStart, bEnd, tu);
                const attrV = (v === edge.a || v === edge.b) ? (v === edge.a ? aStart : bEnd) : interpolateCorner(aStart, bEnd, tv);
                const newTri: WorkTri = {
                    v: [u, v, tri.v[opposite]],
                    attrs: [attrU, attrV, tri.attrs[opposite]],
                    material: tri.material, group: tri.group, smoothingGroup: tri.smoothingGroup
                };
                replacement.push(newTri);
            }
            work.tris.splice(triIndex, 1, ...replacement);
            splitCount += replacement.length - 1;
            changed = true;
            break; // 拼接后边映射已失效，需要重新计算
        }
        if (!changed) break;
    }
    return splitCount;
}

/**
 * 把被超过两个面共享的非流形边拆分为若干流形片（尽力而为），返回检测与修复数量。
 * @param work 工作网格。
 */
function repairNonManifoldEdges(work: WorkMesh): { 
    /** 检测到的非流形边数量。 */
    detected: number; 
    /** 成功拆分修复的非流形边数量。 */
    repaired: number } {
    let detected = 0, repaired = 0;
    // 每条被修改的边都会使边索引失效；每轮只处理一条边，
    // 并为大型非流形装配体留出足够轮次。
    for (let pass = 0; pass < 2048; pass++) {
        const edgeMap = triangleEdgeMap(work.tris);
        let any = false;
        for (const [key, list] of edgeMap) {
            if (list.length <= 2) continue;
            detected++;
            any = true;
            const [sa, sb] = key.split(",");
            const u = Number(sa), v = Number(sb);
            const remaining = list.slice();
            let sheetIndex = 0;
            while (remaining.length > 0) {
                // 把几何法线最相反的两个面配对（同一张片的延续）。
                let bestPair: [number, number] | null = null;
                let bestDot = Infinity;
                for (let i = 0; i < remaining.length; i++) {
                    const ti = remaining[i];
                    const ta = work.tris[ti];
                    const na = triNormal(work.positions[ta.v[0]], work.positions[ta.v[1]], work.positions[ta.v[2]]) ?? [0, 0, 0];
                    for (let j = i + 1; j < remaining.length; j++) {
                        const tj = remaining[j];
                        const tb = work.tris[tj];
                        const nb = triNormal(work.positions[tb.v[0]], work.positions[tb.v[1]], work.positions[tb.v[2]]) ?? [0, 0, 0];
                        const d = dot(na, nb);
                        if (d < bestDot) { bestDot = d; bestPair = [i, j]; }
                    }
                }
                let sheetTris: number[];
                if (bestPair) {
                    sheetTris = [remaining[bestPair[0]], remaining[bestPair[1]]];
                    remaining.splice(bestPair[1], 1);
                    remaining.splice(bestPair[0], 1);
                } else {
                    sheetTris = [remaining.shift()!];
                }
                if (sheetIndex > 0) {
                    // 为该额外片复制边上的顶点。
                    const u2 = work.positions.length;
                    work.positions.push([...work.positions[u]] as Vec3);
                    const v2 = work.positions.length;
                    work.positions.push([...work.positions[v]] as Vec3);
                    for (const ti of sheetTris) {
                        const tri = work.tris[ti];
                        for (let c = 0; c < 3; c++) {
                            if (tri.v[c] === u) tri.v[c] = u2;
                            else if (tri.v[c] === v) tri.v[c] = v2;
                        }
                    }
                    repaired++;
                }
                sheetIndex++;
            }
            if (any) break; // 拓扑已改变；在下一轮重新计算边映射
        }
        if (!any) break;
    }
    return { detected, repaired };
}

/**
 * 沿共享边一致化三角形绕序，并在启用时按有向体积把闭合连通分量翻转朝外。
 * @param work 工作网格。
 * @param scale 容差尺度。
 * @param orientClosedOutward 是否把闭合分量整体定向为朝外。
 */
function orientWorkMesh(work: WorkMesh, scale: number, orientClosedOutward = true): { 
    /** 为一致化绕序而翻转的三角形数量。 */
    flipped: number; 
    /** 整体定向的闭合分量数量。 */
    componentsOriented: number } {
    const n = work.tris.length;
    if (n === 0) return { flipped: 0, componentsOriented: 0 };
    const edgeMap = triangleEdgeMap(work.tris);
    const adjacency: number[][] = Array.from({ length: n }, () => []);
    // 记录每个三角形的有向边朝向。
    const edgeDir =
        /**
         * 判断三角形是否按 a→b 方向包含该有向边。
         * @param tri 待检查的三角形。
         * @param a 有向边起点顶点号。
         * @param b 有向边终点顶点号。
         */
        (tri: WorkTri, a: number, b: number): boolean => {
        for (let e = 0; e < 3; e++) {
            if (tri.v[e] === a && tri.v[(e + 1) % 3] === b) return true;
            if (tri.v[e] === b && tri.v[(e + 1) % 3] === a) return false;
        }
        return false;
    };
    for (const list of edgeMap.values()) {
        if (list.length < 2) continue;
        // 流形边取前两个面配对；启用拆分后非流形多余的边已分开。
        for (let i = 0; i < Math.min(list.length, 4); i++) {
            for (let j = i + 1; j < Math.min(list.length, 4); j++) {
                adjacency[list[i]].push(list[j]);
                adjacency[list[j]].push(list[i]);
            }
        }
    }
    const flipTri =
        /**
         * 翻转指定三角形的绕序并交换对应角点属性。
         * @param ti 三角形索引。
         */
        (ti: number): void => {
        const tri = work.tris[ti];
        [tri.v[1], tri.v[2]] = [tri.v[2], tri.v[1]];
        [tri.attrs[1], tri.attrs[2]] = [tri.attrs[2], tri.attrs[1]];
    };
    const visited = new Uint8Array(n);
    let flipped = 0, componentsOriented = 0;
    for (let start = 0; start < n; start++) {
        if (visited[start]) continue;
        const component: number[] = [];
        const queue: number[] = [start];
        visited[start] = 1;
        let closed = true;
        const parity = new Map<number, boolean>();
        parity.set(start, false);
        while (queue.length > 0) {
            const ti = queue.shift()!;
            component.push(ti);
            for (const tj of adjacency[ti]) {
                // 判断 tj 相对当前奇偶性是否需要翻转。
                let sharedA = -1, sharedB = -1;
                for (let e = 0; e < 3; e++) {
                    const a = work.tris[ti].v[e], b = work.tris[ti].v[(e + 1) % 3];
                    for (let f = 0; f < 3; f++) {
                        const c = work.tris[tj].v[f], d = work.tris[tj].v[(f + 1) % 3];
                        if ((a === c && b === d) || (a === d && b === c)) {
                            sharedA = a; sharedB = b; break;
                        }
                    }
                    if (sharedA >= 0) break;
                }
                if (sharedA < 0) continue;
                const sameDirection = edgeDir(work.tris[ti], sharedA, sharedB) === edgeDir(work.tris[tj], sharedA, sharedB);
                const flipTi = parity.get(ti) === true;
                const desiredFlipTj = flipTi !== sameDirection;
                if (!parity.has(tj)) {
                    // 只在遍历结束后应用一致性；相对原始状态保存奇偶性。
                    parity.set(tj, desiredFlipTj);
                    visited[tj] = 1;
                    queue.push(tj);
                } else if (parity.get(tj) !== desiredFlipTj) {
                    // 邻域不可定向（不一致）；记录但保持现状。
                    closed = false;
                }
            }
        }
        for (const ti of component) {
            if (parity.get(ti)) { flipTri(ti); flipped++; }
        }
        // 在修复后的边映射上检查闭合性：每条边必须恰好出现两次。
        const compEdges = new Map<string, number>();
        for (const ti of component) {
            const v = work.tris[ti].v;
            for (let e = 0; e < 3; e++) {
                const key = edgeKey(v[e], v[(e + 1) % 3]);
                compEdges.set(key, (compEdges.get(key) ?? 0) + 1);
            }
        }
        for (const count of compEdges.values()) if (count !== 2) { closed = false; break; }
        if (closed && component.length >= 4 && orientClosedOutward) {
            let volume = 0;
            for (const ti of component) {
                const tri = work.tris[ti];
                const a = work.positions[tri.v[0]], b = work.positions[tri.v[1]], c = work.positions[tri.v[2]];
                volume += dot(a, cross(b, c)) / 6;
            }
            if (volume < 0) {
                for (const ti of component) { flipTri(ti); flipped++; }
            }
            if (component.length >= 4 && Math.abs(volume) > Math.max(1e-18, scale * scale * scale * 1e-12)) {
                componentsOriented++;
            }
        }
    }
    return { flipped, componentsOriented };
}

// ---------------------------------------------------------------------------
// 自相交检测 + 闭合分量的体素修复
// ---------------------------------------------------------------------------

/**
 * 计算三角形的轴对齐包围盒，返回最小与最大角点。
 * @param tri 待计算的三角形。
 * @param positions 顶点位置表。
 */
function aabb(tri: WorkTri, positions: Vec3[]): [Vec3, Vec3] {
    const a = positions[tri.v[0]], b = positions[tri.v[1]], c = positions[tri.v[2]];
    const min: Vec3 = [Math.min(a[0], b[0], c[0]), Math.min(a[1], b[1], c[1]), Math.min(a[2], b[2], c[2])];
    const max: Vec3 = [Math.max(a[0], b[0], c[0]), Math.max(a[1], b[1], c[1]), Math.max(a[2], b[2], c[2])];
    return [min, max];
}

/**
 * 精确检查网格顶点坐标是否存在重复值。使用与顶点去重相同的规范化语义：
 * 任意 NaN 视为相同，-0 与 +0 相同，其余 Float32 数值按位比较。
 * @param vertices 交错 xyzw 顶点缓冲。
 * @param vertexCount 顶点数量。
 */
function hasDuplicateWeldPositions(vertices: Float32Array, vertexCount: number): boolean {
    const bits = new Uint32Array(vertices.buffer, vertices.byteOffset, vertexCount * 4);
    const buckets = new Map<number, number[]>();
    for (let i = 0; i < vertexCount; i++) {
        const o = i * 4;
        let bx = bits[o];
        let by = bits[o + 1];
        let bz = bits[o + 2];
        if (bx === 0x80000000) bx = 0;
        if (by === 0x80000000) by = 0;
        if (bz === 0x80000000) bz = 0;
        if ((bx & 0x7fffffff) > 0x7f800000) bx = 0x7fc00000;
        if ((by & 0x7fffffff) > 0x7f800000) by = 0x7fc00000;
        if ((bz & 0x7fffffff) > 0x7f800000) bz = 0x7fc00000;
        let hash = 0x811c9dc5;
        hash = Math.imul(hash ^ bx, 0x01000193);
        hash = Math.imul(hash ^ by, 0x01000193);
        hash = Math.imul(hash ^ bz, 0x01000193);
        hash ^= hash >>> 16;
        const bucket = buckets.get(hash);
        if (bucket) {
            for (const candidate of bucket) {
                const p = candidate * 4;
                let px = bits[p], py = bits[p + 1], pz = bits[p + 2];
                if (px === 0x80000000) px = 0;
                if (py === 0x80000000) py = 0;
                if (pz === 0x80000000) pz = 0;
                if ((px & 0x7fffffff) > 0x7f800000) px = 0x7fc00000;
                if ((py & 0x7fffffff) > 0x7f800000) py = 0x7fc00000;
                if ((pz & 0x7fffffff) > 0x7f800000) pz = 0x7fc00000;
                if (px === bx && py === by && pz === bz) return true;
            }
            bucket.push(i);
        } else {
            buckets.set(hash, [i]);
        }
    }
    return false;
}

/**
 * 判断 Tessellated 网格是否满足默认拓扑参数下的“确认无改动”条件。
 * 该检查只读原网格，不构造 WorkMesh；任何不确定情况都返回 null 并回退完整修复。
 * @param mesh 待检查网格。
 * @param options 当前修复选项。
 * @param diagonal 包围盒对角线尺度。
 * @returns 三角形数量与自交跳过计数；不能证明无改动时返回 null。
 */
function tessellatedNoopInfo(mesh: Mesh, options: StepTopologyOptions, diagonal: number): {
    /** 原始三角形数量。 */
    triangles: number;
    /** 本次因超过自交检测上限而跳过的计数。 */
    detectionSkipped: number;
} | null {
    const sourceType = String((mesh as any).__stepSourceType ?? "");
    if (!/^(?:COMPLEX_)?(?:TESSELLATED|TRIANGULATED)_/.test(sourceType) || mesh.type !== GeometryType.Mesh) return null;
    if (options.weld === false || (options.weldTolerance !== undefined && options.weldTolerance !== 0)) return null;
    if (options.removeDegenerate === false) return null;
    if (options.removeDuplicateFaces === true || options.repairTJunctions !== false ||
        options.splitNonManifoldEdges === true || options.orientFaces === true) return null;
    if (mesh.faces.length === 0) {
        return options.detectSelfIntersections === false ? { triangles: 0, detectionSkipped: 0 } : null;
    }
    const maxTris = defaultValue(options.maxSelfIntersectionTriangles, 4000);
    const detectionSkipped = options.detectSelfIntersections !== false && mesh.faces.length > maxTris ? 1 : 0;
    if (options.detectSelfIntersections !== false && detectionSkipped === 0) return null;
    if (mesh.vertices.length % 4 !== 0) return null;
    const vertexCount = mesh.vertices.length / 4;
    if (hasDuplicateWeldPositions(mesh.vertices, vertexCount)) return null;
    const areaEps = Math.max(1e-24, diagonal * diagonal * 1e-14);
    for (const face of mesh.faces) {
        const vi = face.vertexIndices;
        if (!(vi instanceof Uint32Array) || vi.length !== 3 ||
            !(face.textureIndices instanceof Uint32Array) ||
            !(face.normalIndices instanceof Uint32Array) ||
            !(face.tangentIndices instanceof Uint32Array) ||
            (face.colorIndices !== undefined && !(face.colorIndices instanceof Uint32Array))) return null;
        const a = vi[0], b = vi[1], c = vi[2];
        if (!Number.isInteger(a) || !Number.isInteger(b) || !Number.isInteger(c) ||
            a < 0 || b < 0 || c < 0 || a >= vertexCount || b >= vertexCount || c >= vertexCount ||
            a === b || b === c || a === c) return null;
        const ao = a * 4, bo = b * 4, co = c * 4;
        const ax = mesh.vertices[ao], ay = mesh.vertices[ao + 1], az = mesh.vertices[ao + 2];
        const ux = mesh.vertices[bo] - ax, uy = mesh.vertices[bo + 1] - ay, uz = mesh.vertices[bo + 2] - az;
        const vx = mesh.vertices[co] - ax, vy = mesh.vertices[co + 1] - ay, vz = mesh.vertices[co + 2] - az;
        const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
        const area = 0.5 * Math.hypot(cx, cy, cz);
        if (!(area > areaEps) || !Number.isFinite(area)) return null;
    }
    return { triangles: mesh.faces.length, detectionSkipped };
}

/**
 * 用 Möller–Trumbore 算法测试线段 o + t·e（t∈(eps, 1-eps)）是否严格穿过三角形内部（重心坐标严格在内部）。
 * @param o 线段起点。
 * @param e 线段方向向量。
 * @param a 三角形第一个顶点。
 * @param b 三角形第二个顶点。
 * @param c 三角形第三个顶点。
 * @param eps 数值容差。
 */
function segTriIntersect(o: Vec3, e: Vec3, a: Vec3, b: Vec3, c: Vec3, eps: number): boolean {
    // Möller–Trumbore 线段 o + t*e，t∈(eps, 1-eps)，重心坐标严格在内部。
    const d = e;
    const e1 = sub(b, a), e2 = sub(c, a);
    const pvec = cross(d, e2);
    const det = dot(e1, pvec);
    if (Math.abs(det) <= 1e-14) return false;
    const inv = 1 / det;
    const tvec = sub(o, a);
    const u = dot(tvec, pvec) * inv;
    if (u < -eps || u > 1 + eps) return false;
    const qvec = cross(tvec, e1);
    const v = dot(d, qvec) * inv;
    if (v < -eps || u + v > 1 + eps) return false;
    const t = dot(e2, qvec) * inv;
    return t > eps && t < 1 - eps && u > eps && v > eps && u + v < 1 - eps;
}

/**
 * 对两个三角形做严格自交测试（AABB 粗筛后执行边-三角形相交与共面相交判断）。
 * @param A 第一个三角形。
 * @param B 第二个三角形。
 * @param positions 顶点位置表。
 * @param eps 数值容差。
 */
function trisIntersectStrict(A: WorkTri, B: WorkTri, positions: Vec3[], eps: number): boolean {
    const a0 = positions[A.v[0]], a1 = positions[A.v[1]], a2 = positions[A.v[2]];
    const b0 = positions[B.v[0]], b1 = positions[B.v[1]], b2 = positions[B.v[2]];
    const na = cross(sub(a1, a0), sub(a2, a0));
    const nb = cross(sub(b1, b0), sub(b2, b0));
    if (!(len(na) > 1e-18) || !(len(nb) > 1e-18)) return false;
    // 用 A 的边与 B 做相交测试。
    for (const [p, q] of [[a0, a1], [a1, a2], [a2, a0]] as Array<[Vec3, Vec3]>) {
        if (segTriIntersect(p, sub(q, p), b0, b1, b2, eps)) return true;
    }
    for (const [p, q] of [[b0, b1], [b1, b2], [b2, b0]] as Array<[Vec3, Vec3]>) {
        if (segTriIntersect(p, sub(q, p), a0, a1, a2, eps)) return true;
    }
    return false;
}

/**
 * 通过 AABB 粗筛与严格相交测试找出自相交三角形对；相交测试次数超过 maxPairs 时提前停止。
 * @param work 工作网格。
 * @param scale 容差尺度。
 * @param maxPairs 允许的最大相交测试次数。
 */
function findSelfIntersectionsBruteForce(work: WorkMesh, eps: number, maxPairs: number): Array<[number, number]> {
    const boxes = work.tris.map(t => aabb(t, work.positions));
    const pairs: Array<[number, number]> = [];
    let checks = 0;
    for (let i = 0; i < work.tris.length; i++) {
        const Ai = work.tris[i];
        for (let j = i + 1; j < work.tris.length; j++) {
            const Aj = work.tris[j];
            // 忽略拓扑相邻（共享顶点索引）的三角形。
            if (Ai.v[0] === Aj.v[0] || Ai.v[0] === Aj.v[1] || Ai.v[0] === Aj.v[2] ||
                Ai.v[1] === Aj.v[0] || Ai.v[1] === Aj.v[1] || Ai.v[1] === Aj.v[2] ||
                Ai.v[2] === Aj.v[0] || Ai.v[2] === Aj.v[1] || Ai.v[2] === Aj.v[2]) continue;
            const [amin, amax] = boxes[i], [bmin, bmax] = boxes[j];
            if (amax[0] < bmin[0] - eps || bmax[0] < amin[0] - eps ||
                amax[1] < bmin[1] - eps || bmax[1] < amin[1] - eps ||
                amax[2] < bmin[2] - eps || bmax[2] < amin[2] - eps) continue;
            if (++checks > maxPairs) return pairs;
            if (trisIntersectStrict(Ai, Aj, work.positions, eps)) pairs.push([i, j]);
        }
    }
    return pairs;
}

/**
 * 通过扩边 AABB 的均匀网格生成候选对，再按原有顺序执行严格自交测试。
 * 候选按 j 升序测试，因此配对的 (i,j) 顺序、maxPairs 早停与旧全对循环一致。
 * @param work 工作网格。
 * @param scale 容差尺度。
 * @param maxPairs 允许的相交测试次数。
 */
function findSelfIntersections(work: WorkMesh, scale: number, maxPairs = 500000): Array<[number, number]> {
    const eps = Math.max(1e-9, scale * 1e-7);
    const tris = work.tris;
    const n = tris.length;
    if (n < 16) return findSelfIntersectionsBruteForce(work, eps, maxPairs);
    const positions = work.positions;
    const boxes = new Float64Array(n * 6);
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < n; i++) {
        const tri = tris[i];
        const a = positions[tri.v[0]], b = positions[tri.v[1]], c = positions[tri.v[2]];
        if (!a || !b || !c) return findSelfIntersectionsBruteForce(work, eps, maxPairs);
        const ax = a[0], ay = a[1], az = a[2];
        const bx = b[0], by = b[1], bz = b[2];
        const cx = c[0], cy = c[1], cz = c[2];
        if (!Number.isFinite(ax) || !Number.isFinite(ay) || !Number.isFinite(az) ||
            !Number.isFinite(bx) || !Number.isFinite(by) || !Number.isFinite(bz) ||
            !Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(cz)) {
            return findSelfIntersectionsBruteForce(work, eps, maxPairs);
        }
        const x0 = Math.min(ax, bx, cx), x1 = Math.max(ax, bx, cx);
        const y0 = Math.min(ay, by, cy), y1 = Math.max(ay, by, cy);
        const z0 = Math.min(az, bz, cz), z1 = Math.max(az, bz, cz);
        const o = i * 6;
        boxes[o] = x0; boxes[o + 1] = y0; boxes[o + 2] = z0;
        boxes[o + 3] = x1; boxes[o + 4] = y1; boxes[o + 5] = z1;
        if (x0 < minX) minX = x0; if (x1 > maxX) maxX = x1;
        if (y0 < minY) minY = y0; if (y1 > maxY) maxY = y1;
        if (z0 < minZ) minZ = z0; if (z1 > maxZ) maxZ = z1;
    }
    const diagonal = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ);
    if (!Number.isFinite(diagonal)) return findSelfIntersectionsBruteForce(work, eps, maxPairs);
    const cell = Math.max(eps * 2, diagonal > 0 ? diagonal / Math.max(1, Math.cbrt(n)) : 1);
    if (!(cell > 0) || !Number.isFinite(cell)) return findSelfIntersectionsBruteForce(work, eps, maxPairs);
    const grid = new Map<string, number[]>();
    const maxEntries = 64 * n + 1024;
    let entries = 0;
    for (let i = 0; i < n; i++) {
        const o = i * 6;
        const ix0 = Math.floor((boxes[o] - eps) / cell), ix1 = Math.floor((boxes[o + 3] + eps) / cell);
        const iy0 = Math.floor((boxes[o + 1] - eps) / cell), iy1 = Math.floor((boxes[o + 4] + eps) / cell);
        const iz0 = Math.floor((boxes[o + 2] - eps) / cell), iz1 = Math.floor((boxes[o + 5] + eps) / cell);
        if (!Number.isFinite(ix0) || !Number.isFinite(ix1) || !Number.isFinite(iy0) || !Number.isFinite(iy1) ||
            !Number.isFinite(iz0) || !Number.isFinite(iz1)) return findSelfIntersectionsBruteForce(work, eps, maxPairs);
        const sx = ix1 - ix0 + 1, sy = iy1 - iy0 + 1, sz = iz1 - iz0 + 1;
        if (!(sx > 0) || !(sy > 0) || !(sz > 0) || sx * sy * sz > maxEntries - entries) {
            return findSelfIntersectionsBruteForce(work, eps, maxPairs);
        }
        entries += sx * sy * sz;
        for (let ix = ix0; ix <= ix1; ix++) {
            for (let iy = iy0; iy <= iy1; iy++) {
                for (let iz = iz0; iz <= iz1; iz++) {
                    const key = `${ix},${iy},${iz}`;
                    let bucket = grid.get(key);
                    if (!bucket) { bucket = []; grid.set(key, bucket); }
                    bucket.push(i);
                }
            }
        }
    }
    const pairs: Array<[number, number]> = [];
    const stamp = new Int32Array(n);
    const candidates: number[] = [];
    let checks = 0;
    for (let i = 0; i < n; i++) {
        const o = i * 6;
        const ix0 = Math.floor((boxes[o] - eps) / cell), ix1 = Math.floor((boxes[o + 3] + eps) / cell);
        const iy0 = Math.floor((boxes[o + 1] - eps) / cell), iy1 = Math.floor((boxes[o + 4] + eps) / cell);
        const iz0 = Math.floor((boxes[o + 2] - eps) / cell), iz1 = Math.floor((boxes[o + 5] + eps) / cell);
        candidates.length = 0;
        const mark = i + 1;
        for (let ix = ix0; ix <= ix1; ix++) {
            for (let iy = iy0; iy <= iy1; iy++) {
                for (let iz = iz0; iz <= iz1; iz++) {
                    const bucket = grid.get(`${ix},${iy},${iz}`);
                    if (!bucket) continue;
                    for (const j of bucket) {
                        if (j <= i || stamp[j] === mark) continue;
                        stamp[j] = mark;
                        candidates.push(j);
                    }
                }
            }
        }
        candidates.sort((a, b) => a - b);
        const Ai = tris[i];
        for (const j of candidates) {
            const Aj = tris[j];
            if (Ai.v[0] === Aj.v[0] || Ai.v[0] === Aj.v[1] || Ai.v[0] === Aj.v[2] ||
                Ai.v[1] === Aj.v[0] || Ai.v[1] === Aj.v[1] || Ai.v[1] === Aj.v[2] ||
                Ai.v[2] === Aj.v[0] || Ai.v[2] === Aj.v[1] || Ai.v[2] === Aj.v[2]) continue;
            const p = j * 6;
            if (boxes[o + 3] < boxes[p] - eps || boxes[p + 3] < boxes[o] - eps ||
                boxes[o + 4] < boxes[p + 1] - eps || boxes[p + 4] < boxes[o + 1] - eps ||
                boxes[o + 5] < boxes[p + 2] - eps || boxes[p + 5] < boxes[o + 2] - eps) continue;
            if (++checks > maxPairs) return pairs;
            if (trisIntersectStrict(Ai, Aj, positions, eps)) pairs.push([i, j]);
        }
    }
    return pairs;
}

/**
 * 通过并查集按共享顶点把三角形划分为连通分量，返回各分量的三角形索引列表。
 * @param work 工作网格。
 */
function vertexComponents(work: WorkMesh): number[][] {
    const parent = new Int32Array(work.tris.length).map((_, i) => i);
    const find =
        /**
         * 并查集查找根节点并做路径压缩。
         * @param x 三角形索引。
         */
        (x: number): number => {
        let r = x;
        while (parent[r] !== r) r = parent[r];
        while (parent[x] !== r) { const next = parent[x]; parent[x] = r; x = next; }
        return r;
    };
    const union =
        /**
         * 在并查集中合并两个集合。
         * @param a 第一个三角形索引。
         * @param b 第二个三角形索引。
         */
        (a: number, b: number): void => {
        const ra = find(a), rb = find(b);
        if (ra !== rb) parent[rb] = ra;
    };
    const edgeMap = triangleEdgeMap(work.tris);
    for (const list of edgeMap.values()) for (let i = 1; i < list.length; i++) union(list[0], list[i]);
    // 也连接仅共享一个顶点的三角形（对于仅共享顶点的体素闭合分量，它们是非流形的；此处仅按边保持分离）
    const groups = new Map<number, number[]>();
    for (let i = 0; i < work.tris.length; i++) {
        const r = find(i);
        const arr = groups.get(r);
        if (arr) arr.push(i); else groups.set(r, [i]);
    }
    return Array.from(groups.values());
}

/**
 * 对闭合相交分量做体素化（marching tetrahedra）重建，返回新的顶点位置与三角形。
 * @param work 工作网格。
 * @param compTris 该分量的三角形索引列表。
 * @param baseIdx 顶点编号偏移基准。
 * @param resolution 体素网格分辨率。
 */
function voxelRepairComponent(work: WorkMesh, compTris: number[], baseIdx: number, resolution: number): { 
    /** 该分量的紧凑顶点位置数组。 */
    positions: Vec3[]; 
    /** 该分量的局部三角形索引数组。 */
    tris: WorkTri[] } {
    // 将分量顶点收集到紧凑数组，便于快速射线求交。
    const posMap = new Map<number, number>();
    const pos: Vec3[] = [];
    const localIdx =
        /**
         * 为分量内顶点分配紧凑的局部编号，重复引用时复用。
         * @param vi 工作网格中的顶点编号。
         */
        (vi: number): number => {
        const existing = posMap.get(vi);
        if (existing !== undefined) return existing;
        const id = pos.length;
        pos.push(work.positions[vi]);
        posMap.set(vi, id);
        return id;
    };
    const tris: Array<[number, number, number]> = compTris.map(ti => {
        const t = work.tris[ti];
        return [localIdx(t.v[0]), localIdx(t.v[1]), localIdx(t.v[2])];
    });
    const material = work.tris[compTris[0]]?.material;
    let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (const p of pos) {
        minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]);
        minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]);
        minZ = Math.min(minZ, p[2]); maxZ = Math.max(maxZ, p[2]);
    }
    const diag = Math.max(1e-9, Math.hypot(maxX - minX, maxY - minY, maxZ - minZ));
    const pad = diag * 0.02;
    minX -= pad; minY -= pad; minZ -= pad; maxX += pad; maxY += pad; maxZ += pad;
    const stepX = (maxX - minX) / resolution;
    const stepY = (maxY - minY) / resolution;
    const stepZ = (maxZ - minZ) / resolution;
    const nx = resolution + 1, ny = resolution + 1, nz = resolution + 1;
    const inside = new Uint8Array(nx * ny * nz);
    const rayDir: Vec3 = [1, 1.37e-5, 2.11e-6];
    const rayTri =
        /**
         * 用固定方向的射线与三角形求交，返回命中距离；未命中或退化时返回 -1。
         * @param origin 射线起点。
         * @param a 三角形第一个顶点。
         * @param b 三角形第二个顶点。
         * @param c 三角形第三个顶点。
         */
        (origin: Vec3, a: Vec3, b: Vec3, c: Vec3): number => {
        const e1 = sub(b, a), e2 = sub(c, a);
        const p = cross(rayDir, e2);
        const det = dot(e1, p);
        if (Math.abs(det) < 1e-15) return -1;
        const inv = 1 / det;
        const tv = sub(origin, a);
        const u = dot(tv, p) * inv;
        if (u < 1e-9 || u > 1 - 1e-9) return -1;
        const q = cross(tv, e1);
        const v = dot(rayDir, q) * inv;
        if (v < 1e-9 || u + v > 1 - 1e-9) return -1;
        return dot(e2, q) * inv;
    };
    const isInside =
        /**
         * 用非零环绕规则判断采样点是否位于体素化分量的闭合网格内部。
         * @param p 待判断的采样点。
         */
        (p: Vec3): boolean => {
        let winding = 0;
        for (const t of tris) {
            const a = pos[t[0]], b = pos[t[1]], c = pos[t[2]];
            const hit = rayTri(p, a, b, c);
            if (hit > 1e-9) {
                // 使用非零环绕（而非奇偶）规则时，体素化自相交组会把重叠的闭合
                // 壳体视为它们的并集。
                const det = dot(sub(b, a), cross(rayDir, sub(c, a)));
                winding += det > 0 ? 1 : -1;
            }
        }
        return winding !== 0;
    };
    const nodePos =
        /**
         * 将体素网格索引转换为世界坐标点。
         * @param ix X 方向网格索引。
         * @param iy Y 方向网格索引。
         * @param iz Z 方向网格索引。
         */
        (ix: number, iy: number, iz: number): Vec3 => [minX + ix * stepX, minY + iy * stepY, minZ + iz * stepZ];
    for (let iz = 0; iz < nz; iz++) for (let iy = 0; iy < ny; iy++) for (let ix = 0; ix < nx; ix++) {
        const idx = ix + nx * (iy + ny * iz);
        if (ix === 0 || iy === 0 || iz === 0 || ix === nx - 1 || iy === ny - 1 || iz === nz - 1) {
            inside[idx] = 0; // 填充后的边界视为外部
        } else {
            inside[idx] = isInside(nodePos(ix, iy, iz)) ? 1 : 0;
        }
    }
    const nodeId =
        /**
         * 将三维体素索引映射为线性顶点编号。
         * @param ix X 方向网格索引。
         * @param iy Y 方向网格索引。
         * @param iz Z 方向网格索引。
         */
        (ix: number, iy: number, iz: number): number => ix + nx * (iy + ny * iz);
    const edgeVertices = new Map<string, number>();
    const outPos: Vec3[] = [];
    const outTris: WorkTri[] = [];
    const edgeVertex =
        /**
         * 取得或创建体素网格一条边上的中点顶点编号。
         * @param ia 端点 A 的网格顶点编号。
         * @param ib 端点 B 的网格顶点编号。
         */
        (ia: number, ib: number): number => {
        const key = ia < ib ? `${ia},${ib}` : `${ib},${ia}`;
        const existing = edgeVertices.get(key);
        if (existing !== undefined) return existing;
        const coords =
            /**
             * 将网格顶点编号还原为 (ix, iy, iz) 整数索引。
             * @param idx 网格顶点编号。
             */
            (idx: number): [number, number, number] => {
            const ix = idx % nx;
            const rem = Math.floor(idx / nx);
            const iy = rem % ny;
            const iz = Math.floor(rem / ny);
            return [ix, iy, iz];
        };
        const [ax, ay, az] = coords(ia), [bx, by, bz] = coords(ib);
        // 二值占据值的 0.5 等值面；结合所有边中点做轻微平滑，
        // 保持简单且确定性。
        const t = 0.5;
        const p: Vec3 = [
            minX + (ax + (bx - ax) * t) * stepX,
            minY + (ay + (by - ay) * t) * stepY,
            minZ + (az + (bz - az) * t) * stepZ
        ];
        const id = outPos.length;
        outPos.push(p);
        edgeVertices.set(key, id);
        return id;
    };
    const emitPoly =
        /**
         * 向重建网格添加多边形：扇形三角化、跳过退化并去除连续重复顶点。
         * @param verts 顶点编号序列。
         */
        (verts: number[]): void => {
        if (verts.length < 3) return;
        // 去除连续重复的顶点编号。
        const clean: number[] = [];
        for (const v of verts) if (clean.length === 0 || clean[clean.length - 1] !== v) clean.push(v);
        if (clean.length > 1 && clean[0] === clean[clean.length - 1]) clean.pop();
        if (clean.length < 3) return;
        const normal = triNormal(outPos[clean[0]], outPos[clean[1]], outPos[clean[2]]);
        for (let i = 1; i + 1 < clean.length; i++) {
            const a = clean[0], b = clean[i], c = clean[i + 1];
            const n = triNormal(outPos[a], outPos[b], outPos[c]) ?? normal;
            outTris.push({
                v: [a, b, c],
                attrs: [{ normal: n, uv: null }, { normal: n, uv: null }, { normal: n, uv: null }],
                material
            });
        }
    };
    const tetEdges: Array<[number, number]> = [[0, 1], [0, 2], [0, 3], [1, 2], [1, 3], [2, 3]];
    // 六个共享 (0,0,0)-(1,1,1) 对角线的四面体。
    const tetCorners: number[][] = [
        [0, 1, 3, 7], [0, 1, 5, 7], [0, 2, 3, 7], [0, 2, 6, 7], [0, 4, 5, 7], [0, 4, 6, 7]
    ];
    const cornerOffsets: Array<[number, number, number]> = [
        [0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0], [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1]
    ];
    for (let iz = 0; iz < resolution; iz++) for (let iy = 0; iy < resolution; iy++) for (let ix = 0; ix < resolution; ix++) {
        const cornerIds: number[] = [];
        let insideCount = 0;
        for (const [dx, dy, dz] of cornerOffsets) {
            const id = nodeId(ix + dx, iy + dy, iz + dz);
            cornerIds.push(id);
            insideCount += inside[id];
        }
        if (insideCount === 0 || insideCount === 8) continue;
        for (const tet of tetCorners) {
            const tetIds = tet.map(ci => cornerIds[ci]);
            const flags = tet.map(ci => inside[cornerIds[ci]] === 1);
            const insideVerts = flags.map((f, i) => f ? i : -1).filter(i => i >= 0);
            if (insideVerts.length === 0 || insideVerts.length === 4) continue;
            let crossing: number[];
            if (insideVerts.length === 2) {
                // 四边形的循环顺序为 AC、AD、BD、BC，其中 A/B 是四面体内侧的两个
                // 顶点，C/D 是外侧两个顶点。
                // （绕 A-B 轴排序会退化，因为四边形平面包含该轴方向。）

                const [i0, i1] = insideVerts;
                const outs = [0, 1, 2, 3].filter(v => !insideVerts.includes(v));
                crossing = [
                    edgeVertex(tetIds[i0], tetIds[outs[0]]),
                    edgeVertex(tetIds[i0], tetIds[outs[1]]),
                    edgeVertex(tetIds[i1], tetIds[outs[1]]),
                    edgeVertex(tetIds[i1], tetIds[outs[0]])
                ];
            } else {
                crossing = [];
                for (const [a, b] of tetEdges) {
                    if (flags[a] !== flags[b]) crossing.push(edgeVertex(tetIds[a], tetIds[b]));
                }
            }
            emitPoly(crossing);
        }
    }
    return { positions: outPos, tris: outTris };
}

/**
 * 对三角网格执行拓扑修复：按序焊接顶点、移除退化/重复面、修复 T 接缝、拆分非流形边、统一绕序、检测并可选修复自交，统计写入 stats。
 * @param mesh 输入网格。
 * @param options 拓扑修复选项。
 * @param stats 可选的统计累加对象。
 */
export function repairStepMesh(mesh: Mesh, options: StepTopologyOptions = {}, stats?: StepTopologyStats): Mesh {
    if (options.enabled === false || options.keepFacesIndependent === true) {
        if (stats) {
            stats.verticesBefore += mesh.vertices.length / 4;
            stats.verticesAfter += mesh.vertices.length / 4;
            stats.trianglesBefore += mesh.faces.length;
            stats.trianglesAfter += mesh.faces.length;
        }
        return mesh;
    }
    const diagonal = meshDiagonal(mesh);
    if (stats) {
        const noop = tessellatedNoopInfo(mesh, options, diagonal);
        if (noop) {
            delete (mesh as any).__stepSourceType;
            stats.meshesProcessed++;
            stats.verticesBefore += mesh.vertices.length / 4;
            stats.verticesAfter += mesh.vertices.length / 4;
            stats.trianglesBefore += noop.triangles;
            stats.trianglesAfter += noop.triangles;
            stats.selfIntersectionDetectionSkipped += noop.detectionSkipped;
            return mesh;
        }
    }
    const weldTolerance = options.weldTolerance !== undefined && Number.isFinite(options.weldTolerance) && options.weldTolerance >= 0
        ? options.weldTolerance : 0;
    const featureTolerance = weldTolerance > 0 ? weldTolerance : diagonal * 1e-7;
    const work = extractWorkMesh(mesh);
    const beforeVerts = work.positions.length;
    const beforeTris = work.tris.length;
    let welded = 0;
    if (options.weld !== false) welded = weldWorkMesh(work, weldTolerance);
    let degenerate = 0, duplicates = 0;
    if (options.removeDegenerate !== false || options.removeDuplicateFaces !== false) {
        const removed = removeDegenerateAndDuplicates(
            work, diagonal,
            options.removeDegenerate !== false,
            options.removeDuplicateFaces !== false
        );
        degenerate = removed.degenerate;
        duplicates = removed.duplicates;
    }
    let tJunctions = 0;
    if (options.repairTJunctions !== false) tJunctions = repairTJunctions(work, featureTolerance);
    let nonManifoldDetected = 0, nonManifoldRepaired = 0;
    if (options.splitNonManifoldEdges !== false) {
        const nm = repairNonManifoldEdges(work);
        nonManifoldDetected = nm.detected;
        nonManifoldRepaired = nm.repaired;
    }
    let flipped = 0, componentsOriented = 0;
    if (options.orientFaces !== false) {
        const oriented = orientWorkMesh(work, diagonal, options.orientClosedComponentsOutward !== false);
        flipped = oriented.flipped;
        componentsOriented = oriented.componentsOriented;
    }
    let intersectionsDetected = 0, intersectionsRepaired = 0, detectionSkipped = 0;
    if (options.detectSelfIntersections !== false) {
        const maxTris = defaultValue(options.maxSelfIntersectionTriangles, 4000);
        if (work.tris.length > maxTris) {
            detectionSkipped++;
        } else {
            const pairs = findSelfIntersections(work, diagonal);
            intersectionsDetected = pairs.length;
            if (pairs.length > 0 && options.repairSelfIntersections !== false) {
                const resolution = Math.max(4, Math.min(96, Math.floor(defaultValue(options.selfIntersectionResolution, 24))));
                const components = vertexComponents(work);
                const compOf = new Int32Array(work.tris.length);
                for (let ci = 0; ci < components.length; ci++) for (const ti of components[ci]) compOf[ti] = ci;
                const parent = components.map((_, i) => i);
                const find =
                    /**
                     * 并查集查找根节点并做路径压缩。
                     * @param x 三角形索引。
                     */
                    (x: number): number => {
                    let r = x;
                    while (parent[r] !== r) r = parent[r];
                    while (parent[x] !== r) { const n = parent[x]; parent[x] = r; x = n; }
                    return r;
                };
                const union =
                    /**
                     * 在并查集中合并两个集合。
                     * @param a 第一个三角形索引。
                     * @param b 第二个三角形索引。
                     */
                    (a: number, b: number): void => {
                    const ra = find(a), rb = find(b);
                    if (ra !== rb) parent[rb] = ra;
                };
                for (const [i, j] of pairs) union(compOf[i], compOf[j]);
                const affectedRoots = new Set<number>();
                for (const [i, j] of pairs) {
                    affectedRoots.add(find(compOf[i]));
                    affectedRoots.add(find(compOf[j]));
                }
                const isClosedComponent =
                    /**
                     * 判断分量是否为闭合流形（每条无向边恰好出现两次）。
                     * @param comp 该分量的三角形索引列表。
                     */
                    (comp: number[]): boolean => {
                    const edges = new Map<string, number>();
                    for (const ti of comp) {
                        const v = work.tris[ti].v;
                        for (let e = 0; e < 3; e++) {
                            const key = edgeKey(v[e], v[(e + 1) % 3]);
                            edges.set(key, (edges.get(key) ?? 0) + 1);
                        }
                    }
                    return Array.from(edges.values()).every(c => c === 2);
                };
                const newPositions: Vec3[] = [];
                const newTris: WorkTri[] = [];
                const appendUnchanged =
                    /**
                     * 把未修复分量追加到重建网格：将引用的顶点重新编号为紧凑序列并移除未引用顶点。
                     * @param comp 该分量的三角形索引列表。
                     */
                    (comp: number[]): void => {
                    const remap = new Map<number, number>();
                    for (const ti of comp) {
                        const tri = work.tris[ti];
                        const v: number[] = [];
                        for (const vi of tri.v) {
                            let nv = remap.get(vi);
                            if (nv === undefined) {
                                nv = newPositions.length;
                                newPositions.push(work.positions[vi]);
                                remap.set(vi, nv);
                            }
                            v.push(nv);
                        }
                        newTris.push({ v: [v[0], v[1], v[2]], attrs: tri.attrs, material: tri.material, group: tri.group, smoothingGroup: tri.smoothingGroup });
                    }
                };
                const groups = new Map<number, number[]>();
                for (let ci = 0; ci < components.length; ci++) {
                    const root = find(ci);
                    const arr = groups.get(root) ?? [];
                    arr.push(ci);
                    groups.set(root, arr);
                }
                for (const [root, compIndices] of groups) {
                    if (!affectedRoots.has(root)) {
                        for (const ci of compIndices) appendUnchanged(components[ci]);
                        continue;
                    }
                    const allClosed = compIndices.every(ci => isClosedComponent(components[ci]));
                    if (!allClosed) {
                        // 开放面片无法安全体素化；保留它们并记录检测结果。
                        for (const ci of compIndices) appendUnchanged(components[ci]);
                        continue;
                    }
                    // 将所有相交的闭合壳体作为一个非零环绕实体一起体素化，
                    // 使重叠分量合并为单一正则曲面。
                    const combinedTris: number[] = [];
                    for (const ci of compIndices) combinedTris.push(...components[ci]);
                    const repaired = voxelRepairComponent(work, combinedTris, 0, resolution);
                    if (repaired.tris.length === 0) continue;
                    const base = newPositions.length;
                    newPositions.push(...repaired.positions);
                    for (const tri of repaired.tris) {
                        newTris.push({
                            v: [tri.v[0] + base, tri.v[1] + base, tri.v[2] + base],
                            attrs: tri.attrs,
                            material: tri.material,
                            group: tri.group
                        });
                    }
                    intersectionsRepaired += 1;
                }
                work.positions = newPositions;
                work.tris = newTris;
                // 之后再对体素修复结果定向：即使输入三角化原本的绕序未被改动，
                // marching tetrahedra 也不保证全局一致的绕序。

                const reoriented = orientWorkMesh(work, diagonal, options.orientClosedComponentsOutward !== false);
                flipped += reoriented.flipped;
            }
        }
    }
    const result = buildMesh(work, mesh.name);
    result.type = mesh.type;
    if (stats) {
        stats.meshesProcessed++;
        stats.verticesBefore += beforeVerts;
        stats.verticesAfter += result.vertices.length / 4;
        stats.trianglesBefore += beforeTris;
        stats.trianglesAfter += result.faces.length;
        stats.weldedVertices += welded;
        stats.degenerateFacesRemoved += degenerate;
        stats.duplicateFacesRemoved += duplicates;
        stats.tJunctionsSplit += tJunctions;
        stats.nonManifoldEdgesDetected += nonManifoldDetected;
        stats.nonManifoldEdgesRepaired += nonManifoldRepaired;
        stats.facesFlipped += flipped;
        stats.componentsOriented += componentsOriented;
        stats.selfIntersectionsDetected += intersectionsDetected;
        stats.selfIntersectionsRepaired += intersectionsRepaired;
        stats.selfIntersectionDetectionSkipped += detectionSkipped;
    }
    return result;
}

/** 创建全部计数清零的拓扑修复统计对象。 */
export function createStepTopologyStats(): StepTopologyStats {
    return {
        enabled: true,
        meshesProcessed: 0,
        verticesBefore: 0,
        verticesAfter: 0,
        trianglesBefore: 0,
        trianglesAfter: 0,
        weldedVertices: 0,
        degenerateFacesRemoved: 0,
        duplicateFacesRemoved: 0,
        tJunctionsSplit: 0,
        nonManifoldEdgesDetected: 0,
        nonManifoldEdgesRepaired: 0,
        facesFlipped: 0,
        componentsOriented: 0,
        selfIntersectionsDetected: 0,
        selfIntersectionsRepaired: 0,
        selfIntersectionDetectionSkipped: 0,
        booleanOperations: []
    };
}

/**
 * 将多个已处于同一世界坐标系的网格合并为一个三角网格，保留法线、UV、材质与分组属性。
 * @param meshes 待合并的网格列表。
 * @param name 结果网格名称。
 */
export function mergeStepMeshes(meshes: Mesh[], name: string): Mesh {
    const builder = new MeshBuilder({ dedupePositions: true, dedupeNormals: true, dedupeUVs: true });
    for (const mesh of meshes) {
        const normals = mesh.normals;
        const uvs = mesh.textureCoordinates;
        for (const face of mesh.faces) {
            const vi = Array.from(face.vertexIndices as ArrayLike<number>);
            if (vi.length < 3) continue;
            const ni = face.normalIndices ? Array.from(face.normalIndices as ArrayLike<number>) : [];
            const ti = face.textureIndices ? Array.from(face.textureIndices as ArrayLike<number>) : [];
            const addCorner =
                /**
                 * 为面内第 k 个角点登记位置、法线与 UV，返回对应的新索引集合。
                 * @param k 面内角点序号。
                 */
                (k: number): { 
                /** 面内第 k 个角点的顶点索引。 */
                v: number; 
                /** 该角点的法线索引（-1 表示无）。 */
                n: number; 
                /** 该角点的 UV 索引（-1 表示无）。 */
                uv: number } => {
                const idx = vi[k];
                const v = builder.addVertexUnique(mesh.vertices[idx * 4], mesh.vertices[idx * 4 + 1], mesh.vertices[idx * 4 + 2], 1);
                let n = -1;
                if (normals && k < ni.length) {
                    const no = ni[k] * 3;
                    if (no + 2 < normals.length) n = builder.addNormal(normals[no], normals[no + 1], normals[no + 2]);
                }
                let uv = -1;
                if (uvs && k < ti.length) {
                    const uo = ti[k] * 2;
                    if (uo + 1 < uvs.length) uv = builder.addUV(uvs[uo], uvs[uo + 1]);
                }
                return { v, n, uv };
            };
            const corners: Array<{ 
                /** 面内第 k 个角点的顶点索引。 */
                v: number; 
                /** 该角点的法线索引（-1 表示无）。 */
                n: number; 
                /** 该角点的 UV 索引（-1 表示无）。 */
                uv: number }> = [];
            for (let k = 0; k < vi.length; k++) corners.push(addCorner(k));
            for (let k = 1; k + 1 < vi.length; k++) {
                const a = corners[0], b = corners[k], c = corners[k + 1];
                const nArr = a.n >= 0 && b.n >= 0 && c.n >= 0 ? [a.n, b.n, c.n] : undefined;
                const uvArr = a.uv >= 0 && b.uv >= 0 && c.uv >= 0 ? [a.uv, b.uv, c.uv] : undefined;
                builder.addFace([a.v, b.v, c.v], {
                    normals: nArr, uvs: uvArr, material: face.material, group: face.group, smoothingGroup: face.smoothingGroup
                });
            }
        }
    }
    return builder.build(name, GeometryType.Mesh);
}

// ---------------------------------------------------------------------------
// BSP CSG 布尔运算（带 UV / 材质传递）
// ---------------------------------------------------------------------------

interface CsgVertex { 
    /** CSG 顶点的三维位置。 */
    p: Vec3; 
    /** CSG 顶点的法线（可为 null）。 */
    n: Vec3 | null; 
    /** CSG 顶点的 UV 坐标（可为 null）。 */
    uv: [number, number] | null; }
interface CsgPlane { 
    /** 平面单位法线。 */
    normal: Vec3; 
    /** 平面常数项，满足 dot(normal, x) = w。 */
    w: number; }
interface CsgPolygon { 
    /** 按绕序排列的多边形顶点列表。 */
    verts: CsgVertex[]; 
    /** 多边形所在平面。 */
    plane: CsgPlane; 
    /** 该多边形的材质名（可选）。 */
    material?: string; }

const COPLANAR = 0, FRONT = 1, BACK = 2, SPANNING = 3;

/**
 * 由三点确定 CSG 平面；三角形退化时返回 null。
 * @param a 第一个点。
 * @param b 第二个点。
 * @param c 第三个点。
 */
function csgPlaneFromPoints(a: Vec3, b: Vec3, c: Vec3): CsgPlane | null {
    const n = triNormal(a, b, c);
    if (!n) return null;
    return { normal: n, w: dot(n, a) };
}

/**
 * 翻转 CSG 平面的法线与常数项，表示平面的另一侧。
 * @param p 原平面。
 */
function csgPlaneFlip(p: CsgPlane): CsgPlane {
    return { normal: [-p.normal[0], -p.normal[1], -p.normal[2]], w: -p.w };
}

/**
 * 按参数 t 线性插值 CSG 顶点的位置、法线与 UV。
 * @param a 起点顶点。
 * @param b 终点顶点。
 * @param t 插值比例。
 */
function csgLerpVertex(a: CsgVertex, b: CsgVertex, t: number): CsgVertex {
    const p: Vec3 = [a.p[0] + (b.p[0] - a.p[0]) * t, a.p[1] + (b.p[1] - a.p[1]) * t, a.p[2] + (b.p[2] - a.p[2]) * t];
    const n = a.n && b.n ? norm([
        a.n[0] + (b.n[0] - a.n[0]) * t,
        a.n[1] + (b.n[1] - a.n[1]) * t,
        a.n[2] + (b.n[2] - a.n[2]) * t
    ]) : null;
    const uv = a.uv && b.uv ? [a.uv[0] + (b.uv[0] - a.uv[0]) * t, a.uv[1] + (b.uv[1] - a.uv[1]) * t] as [number, number] : null;
    return { p, n, uv };
}

/**
 * 用平面切分 CSG 多边形，并把结果分配到共面同向、共面反向、正面和背面四个输出列表。
 * @param plane 切分平面。
 * @param poly 待切分的多边形。
 * @param epsilon 到平面的距离容差。
 * @param coplanarFront 共面且同向片段的输出列表。
 * @param coplanarBack 共面且反向片段的输出列表。
 * @param front 正面片段的输出列表。
 * @param back 背面片段的输出列表。
 */
function csgSplitPolygon(
    plane: CsgPlane, poly: CsgPolygon, epsilon: number,
    coplanarFront: CsgPolygon[], coplanarBack: CsgPolygon[],
    front: CsgPolygon[], back: CsgPolygon[]
): void {
    let polyType = 0;
    const types: number[] = [];
    for (const v of poly.verts) {
        const t = dot(plane.normal, v.p) - plane.w;
        const type = t < -epsilon ? BACK : (t > epsilon ? FRONT : COPLANAR);
        polyType |= type;
        types.push(type);
    }
    switch (polyType) {
        case COPLANAR:
            (dot(plane.normal, poly.plane.normal) > 0 ? coplanarFront : coplanarBack).push(poly);
            break;
        case FRONT:
            front.push(poly);
            break;
        case BACK:
            back.push(poly);
            break;
        default: {
            const f: CsgVertex[] = [], b: CsgVertex[] = [];
            const n = poly.verts.length;
            for (let i = 0; i < n; i++) {
                const j = (i + 1) % n;
                const ti = types[i], tj = types[j];
                const vi = poly.verts[i], vj = poly.verts[j];
                if (ti !== BACK) f.push(vi);
                if (ti !== FRONT) b.push(ti !== BACK ? vi : vi);
                if ((ti | tj) === SPANNING) {
                    const denom = dot(plane.normal, sub(vj.p, vi.p));
                    const t = Math.abs(denom) > 1e-30 ? (plane.w - dot(plane.normal, vi.p)) / denom : 0;
                    const v = csgLerpVertex(vi, vj, t);
                    f.push(v);
                    b.push(v);
                }
            }
            if (f.length >= 3) front.push({ verts: f, plane: poly.plane, material: poly.material });
            if (b.length >= 3) back.push({ verts: b, plane: poly.plane, material: poly.material });
            break;
        }
    }
}

class CsgNode {
        /** 当前节点的分割平面；叶节点为 null。 */
    plane: CsgPlane | null = null;
        /** 位于分割平面前方的子树。 */
    front: CsgNode | null = null;
        /** 位于分割平面后方的子树。 */
    back: CsgNode | null = null;
        /** 落在当前节点分割平面上的多边形列表。 */
    polygons: CsgPolygon[] = [];
    /**
     * 创建 BSP 树节点，并在给出多边形时立即构建树。
     * @param epsilon 平面距离容差。
     * @param polygons 初始多边形列表。
     */
    constructor(private readonly epsilon: number, polygons?: CsgPolygon[]) {
        if (polygons && polygons.length > 0) this.build(polygons);
    }
    /** 递归翻转整棵 BSP 树（多边形绕序、平面以及前后子树互换），用于求补运算。 */
    invert(): void {
        const stack: CsgNode[] = [this];
        while (stack.length > 0) {
            const node = stack.pop()!;
            for (const p of node.polygons) {
                p.verts.reverse();
                p.plane = csgPlaneFlip(p.plane);
            }
            if (node.plane) node.plane = csgPlaneFlip(node.plane);
            const tmp = node.front; node.front = node.back; node.back = tmp;
            if (node.front) stack.push(node.front);
            if (node.back) stack.push(node.back);
        }
    }
    /**
     * 用当前节点平面裁剪多边形，递归丢弃位于该 BSP 内部的部分；depth 限制异常深递归。
     * @param polygons 待裁剪的多边形列表。
     * @param depth 当前递归深度。
     */
    clipPolygons(polygons: CsgPolygon[], depth = 0): CsgPolygon[] {
        if (!this.plane) return polygons.slice();
        if (depth > 1024) return polygons.slice();
        let front: CsgPolygon[] = [], back: CsgPolygon[] = [];
        for (const p of polygons) csgSplitPolygon(this.plane, p, this.epsilon, front, back, front, back);
        if (this.front) front = this.front.clipPolygons(front, depth + 1);
        if (this.back) back = this.back.clipPolygons(back, depth + 1);
        else back = [];
        return front.concat(back);
    }
    /**
     * 用另一棵 BSP 树裁剪本树各节点中的多边形。
     * @param bsp 用于裁剪的 BSP 树。
     */
    clipTo(bsp: CsgNode): void {
        const stack: CsgNode[] = [this];
        while (stack.length > 0) {
            const node = stack.pop()!;
            node.polygons = bsp.clipPolygons(node.polygons);
            if (node.front) stack.push(node.front);
            if (node.back) stack.push(node.back);
        }
    }
    /** 收集并返回整棵树中的全部多边形。 */
    allPolygons(): CsgPolygon[] {
        const out: CsgPolygon[] = [];
        const stack: CsgNode[] = [this];
        while (stack.length > 0) {
            const node = stack.pop()!;
            out.push(...node.polygons);
            if (node.front) stack.push(node.front);
            if (node.back) stack.push(node.back);
        }
        return out;
    }
    /**
     * 以迭代方式构建 BSP 树：取首个多边形所在平面分割，其余多边形分配到前/后子树。
     * @param polygons 用于构建树的多边形列表。
     */
    build(polygons: CsgPolygon[]): void {
        const work: Array<{ 
            /** 当前待处理的 BSP 节点。 */
            node: CsgNode; 
            /** 待插入该节点的多边形列表。 */
            polys: CsgPolygon[]; 
            /** 当前构建深度（用于限制递归）。 */
            depth: number }> = [{ node: this, polys: polygons, depth: 0 }];
        while (work.length > 0) {
            const { node, polys, depth } = work.pop()!;
            if (polys.length === 0) continue;
            if (depth > 2048) { node.polygons.push(...polys); continue; }
            if (!node.plane) {
                const pick = polys[Math.floor(polys.length / 2) % polys.length];
                node.plane = { normal: [...pick.plane.normal] as Vec3, w: pick.plane.w };
            }
            const front: CsgPolygon[] = [], back: CsgPolygon[] = [];
            for (const p of polys) csgSplitPolygon(node.plane, p, this.epsilon, node.polygons, node.polygons, front, back);
            if (front.length > 0) {
                if (!node.front) node.front = new CsgNode(this.epsilon);
                work.push({ node: node.front, polys: front, depth: depth + 1 });
            }
            if (back.length > 0) {
                if (!node.back) node.back = new CsgNode(this.epsilon);
                work.push({ node: node.back, polys: back, depth: depth + 1 });
            }
        }
    }
}

/**
 * 将 Mesh 的面转换为 CSG 多边形，保留位置、法线、UV 与材质。
 * @param mesh 输入网格。
 */
function meshToCsgPolygons(mesh: Mesh): CsgPolygon[] {
    const polys: CsgPolygon[] = [];
    for (const face of mesh.faces) {
        const vi = Array.from(face.vertexIndices as ArrayLike<number>);
        if (vi.length < 3) continue;
        const ni = face.normalIndices ? Array.from(face.normalIndices as ArrayLike<number>) : [];
        const ti = face.textureIndices ? Array.from(face.textureIndices as ArrayLike<number>) : [];
        const corner =
            /**
             * 为面内第 k 个角点构建 CSG 顶点。
             * @param k 面内角点序号。
             */
            (k: number): CsgVertex => {
            const idx = vi[k];
            const p: Vec3 = [mesh.vertices[idx * 4], mesh.vertices[idx * 4 + 1], mesh.vertices[idx * 4 + 2]];
            let n: Vec3 | null = null;
            if (mesh.normals && k < ni.length) {
                const o = ni[k] * 3;
                if (o + 2 < mesh.normals.length) n = [mesh.normals[o], mesh.normals[o + 1], mesh.normals[o + 2]];
            }
            let uv: [number, number] | null = null;
            if (mesh.textureCoordinates && k < ti.length) {
                const o = ti[k] * 2;
                if (o + 1 < mesh.textureCoordinates.length) uv = [mesh.textureCoordinates[o], mesh.textureCoordinates[o + 1]];
            }
            return { p, n, uv };
        };
        const verts = vi.map((_, k) => corner(k));
        const plane = csgPlaneFromPoints(verts[0].p, verts[1].p, verts[2].p);
        if (!plane) continue;
        if (verts.length === 3) {
            polys.push({ verts, plane, material: face.material });
        } else {
            for (let i = 1; i + 1 < verts.length; i++) {
                const tri = [verts[0], verts[i], verts[i + 1]];
                const p = csgPlaneFromPoints(tri[0].p, tri[1].p, tri[2].p);
                if (p) polys.push({ verts: tri, plane: p, material: face.material });
            }
        }
    }
    return polys;
}

/**
 * 将 CSG 多边形列表构建为带位置、法线、UV 与材质的 Mesh。
 * @param polys CSG 多边形列表。
 * @param name 输出网格名称。
 */
function csgPolygonsToMesh(polys: CsgPolygon[], name: string): Mesh {
    const builder = new MeshBuilder({ dedupePositions: true, dedupeNormals: true, dedupeUVs: true });
    for (const poly of polys) {
        const verts = poly.verts;
        if (verts.length < 3) continue;
        const geometric = triNormal(verts[0].p, verts[1].p, verts[2].p);
        for (let i = 1; i + 1 < verts.length; i++) {
            const tri = [verts[0], verts[i], verts[i + 1]];
            const area = len(cross(sub(tri[1].p, tri[0].p), sub(tri[2].p, tri[0].p)));
            if (!(area > 1e-18)) continue;
            const vs = tri.map(v => builder.addVertexUnique(v.p[0], v.p[1], v.p[2], 1));
            const ns = tri.map(v => {
                const n = v.n ?? geometric;
                return n ? builder.addNormal(n[0], n[1], n[2]) : -1;
            });
            const uvs = tri.map(v => v.uv ? builder.addUV(v.uv[0], v.uv[1]) : -1);
            builder.addFace(vs, {
                normals: ns.every(n => n >= 0) ? ns : undefined,
                uvs: uvs.every(u => u >= 0) ? uvs : undefined,
                material: poly.material
            });
        }
    }
    return builder.build(name, GeometryType.Mesh);
}

/**
 * 计算两个网格坐标绝对值的最大尺度，用于确定 CSG 平面容差（最小为 1）。
 * @param a 第一个网格。
 * @param b 第二个网格。
 */
function csgScale(a: Mesh, b: Mesh): number {
    let maxAbs = 1;
    for (const arr of [a.vertices, b.vertices]) {
        for (let i = 0; i < arr.length; i++) if (Number.isFinite(arr[i]) && Math.abs(arr[i]) > maxAbs) maxAbs = Math.abs(arr[i]);
    }
    return maxAbs;
}

/**
 * 用 BSP-CSG 对两个三角网格执行并集、交集或差集布尔运算，并返回结果网格。
 * @param a 第一个操作数网格。
 * @param b 第二个操作数网格。
 * @param operation 布尔运算类型。
 * @param name 结果网格名称。
 */
export function stepMeshBoolean(a: Mesh, b: Mesh, operation: "union" | "intersection" | "difference", name = `boolean_${operation}`): Mesh {
    const epsilon = csgScale(a, b) * 1e-6;
    const A = new CsgNode(epsilon, meshToCsgPolygons(a));
    const B = new CsgNode(epsilon, meshToCsgPolygons(b));
    let result: CsgNode;
    if (operation === "union") {
        A.clipTo(B);
        B.clipTo(A);
        B.invert(); B.clipTo(A); B.invert();
        A.build(B.allPolygons());
        result = A;
    } else if (operation === "difference") {
        A.invert();
        A.clipTo(B);
        B.clipTo(A);
        B.invert(); B.clipTo(A); B.invert();
        A.build(B.allPolygons());
        A.invert();
        result = A;
    } else {
        A.invert();
        B.clipTo(A);
        B.invert();
        A.clipTo(B);
        B.clipTo(A);
        A.build(B.allPolygons());
        A.invert();
        result = A;
    }
    const mesh = csgPolygonsToMesh(result.allPolygons(), name);
    // 执行朝向/拓扑清理，但默认不对布尔结果做体素化
    // （它已由经过验证的闭合操作数派生而来）。
    return repairStepMesh(mesh, { repairSelfIntersections: false, weldTolerance: epsilon * 0.5 }, undefined);
}

export { buildMesh as buildStepWorkMesh };
