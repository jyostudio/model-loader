/**
 * 针对 USD Mesh prim 的 CPU 细分曲面求值。
 *
 * 支持 Catmull-Clark（内部及边界/折痕规则）、Loop（三角形）
 * 与双线性/均匀线性细分。拐角属性（UV、颜色、authored 法线）
 * 会与位置一起做双线性插值。
 */
import type { Mesh, Face } from "../../core/model.js";
import { GeometryType } from "../../core/model.js";
import { MeshBuilder } from "../../utils/geometry.js";

export interface SubdivisionOptions {
    /**
     * 细分级别（迭代次数，会被限制在 0–4）。
     */
    level: number;
    /**
     * 边折痕锐度表：边键（`"a,b"`）→ 锐度值。
     */
    creaseSharpness?: Map<string, number>;
    /**
     * 顶点折角锐度表：顶点索引 → 锐度值。
     */
    cornerSharpness?: Map<number, number>;
    /**
     * 边界插值规则（对应 USD 的 `interpolateBoundary`）：`none`、`edgeOnly` 或 `edgeAndCorner`。
     */
    interpolateBoundary?: "none" | "edgeOnly" | "edgeAndCorner";
    /**
     * 细分后允许的最大面数上限。
     */
    maxFaces?: number;
    /**
     * 细分后允许的最大顶点数上限。
     */
    maxVertices?: number;
    /**
     * 用于收集细分过程非致命提示的数组。
     */
    limitations?: string[];
}

export interface SubdivisionResult {
    /**
     * 细分后（或保留的）网格。
     */
    mesh: Mesh;
    /**
     * 是否实际应用了细分。
     */
    applied: boolean;
    /**
     * 未应用细分时说明原因的限制信息。
     */
    limitation?: string;
}

type Vec3 = [number, number, number];

interface CornerAttrs {
    /**
     * 拐角的 UV 坐标。
     */
    uv?: number[];
    /**
     * 拐角的颜色值（RGB 或 RGBA）。
     */
    color?: number[];
    /**
     * 拐角的法线向量。
     */
    normal?: Vec3;
}

interface FaceData {
    /**
     * 该面的顶点索引列表。
     */
    indices: number[];
    /**
     * 与 `indices` 一一对应的拐角属性。
     */
    corners: CornerAttrs[];
    /**
     * 面材质名（若存在）。
     */
    material?: string;
    /**
     * 需要随面保留的其他网格字段（`group`、`smoothingGroup` 等）。
     */
    extra: Record<string, any>;
}

interface MeshData {
    /**
     * 顶点位置数组。
     */
    positions: Vec3[];
    /**
     * 面数据数组。
     */
    faces: FaceData[];
    /**
     * 网格是否带 UV 属性。
     */
    hasUV: boolean;
    /**
     * 网格是否带顶点颜色。
     */
    hasColor: boolean;
    /**
     * 网格是否带法线。
     */
    hasNormal: boolean;
}

/**
 * 返回无向边的规范化键（把较小索引放在前面）。
 *
 * @param a 边的一个端点索引。
 * @param b 边的另一个端点索引。
 */
function edgeKey(a: number, b: number): string {
    return a < b ? `${a},${b}` : `${b},${a}`;
}

/**
 * 把公共 Mesh 转换为细分用的内部数据（位置、面、拐角属性与额外字段）。
 *
 * @param mesh 源网格。
 */
function cloneMeshData(mesh: Mesh): MeshData {
    const positions: Vec3[] = [];
    for (let i = 0; i < mesh.vertices.length; i += 4) {
        positions.push([mesh.vertices[i], mesh.vertices[i + 1], mesh.vertices[i + 2]]);
    }
    let hasUV = false;
    let hasColor = false;
    let hasNormal = false;
    const faces: FaceData[] = mesh.faces.map(face => {
        const indices = Array.from(face.vertexIndices);
        const corners: CornerAttrs[] = indices.map(() => ({}));
        if (mesh.textureCoordinates && face.textureIndices && face.textureIndices.length === indices.length) {
            hasUV = true;
            for (let i = 0; i < indices.length; i++) {
                const ti = face.textureIndices[i];
                corners[i].uv = [mesh.textureCoordinates[ti * 2], mesh.textureCoordinates[ti * 2 + 1]];
            }
        }
        if (mesh.colors && face.colorIndices && face.colorIndices.length === indices.length) {
            hasColor = true;
            for (let i = 0; i < indices.length; i++) {
                const ci = face.colorIndices[i];
                const color = [mesh.colors[ci * 3], mesh.colors[ci * 3 + 1], mesh.colors[ci * 3 + 2]];
                if (mesh.colorAlphas && ci < mesh.colorAlphas.length) color.push(mesh.colorAlphas[ci]);
                corners[i].color = color;
            }
        }
        if (mesh.normals && face.normalIndices && face.normalIndices.length === indices.length) {
            hasNormal = true;
            for (let i = 0; i < indices.length; i++) {
                const ni = face.normalIndices[i];
                corners[i].normal = [mesh.normals[ni * 3], mesh.normals[ni * 3 + 1], mesh.normals[ni * 3 + 2]];
            }
        }
        const extra: Record<string, any> = {};
        for (const key of ["group", "smoothingGroup", "mergingGroup", "lod", "map", "bevel", "colorInterpolation", "dissolveInterpolation"]) {
            if ((face as any)[key] !== undefined) extra[key] = (face as any)[key];
        }
        return { indices, corners, material: face.material, extra };
    });
    return { positions, faces, hasUV, hasColor, hasNormal };
}

/**
 * 计算两个三维向量之和。
 *
 * @param a 第一个向量。
 * @param b 第二个向量。
 */
function add3(a: Vec3, b: Vec3): Vec3 { return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]; }
/**
 * 计算三维向量与标量的乘积。
 *
 * @param a 三维向量。
 * @param s 标量系数。
 */
function mul3(a: Vec3, s: number): Vec3 { return [a[0] * s, a[1] * s, a[2] * s]; }
/**
 * 返回三维向量的长度。
 *
 * @param a 三维向量。
 */
function len3(a: Vec3): number { return Math.hypot(a[0], a[1], a[2]); }
/**
 * 对三维向量做单位化；长度接近零时返回 `[0, 0, 1]`。
 *
 * @param a 三维向量。
 */
function norm3(a: Vec3): Vec3 {
    const l = len3(a);
    return l > 1e-30 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 1];
}
/**
 * 对若干等长数值向量逐分量求平均；空列表返回 undefined。
 *
 * @param list 数值向量列表。
 */
function averageVec(list: number[][]): number[] | undefined {
    if (list.length === 0) return undefined;
    const out = new Array(list[0].length).fill(0);
    for (const item of list) {
        for (let i = 0; i < out.length; i++) out[i] += item[i] ?? 0;
    }
    for (let i = 0; i < out.length; i++) out[i] /= list.length;
    return out;
}

/**
 * 在数值向量 a 与 b 之间做线性插值 `a*(1-t) + b*t`（长度取较短者）。
 *
 * @param a 起点向量。
 * @param b 终点向量。
 * @param t 插值参数（0–1）。
 */
function blendVec(a: number[], b: number[], t: number): number[] {
    const out = new Array(Math.min(a.length, b.length));
    for (let i = 0; i < out.length; i++) out[i] = a[i] * (1 - t) + b[i] * t;
    return out;
}

/**
 * 返回若干三维点的算术平均；空列表返回 `[0, 0, 0]`。
 *
 * @param list 三维点列表。
 */
function average3(list: Vec3[]): Vec3 {
    const out: Vec3 = [0, 0, 0];
    for (const v of list) { out[0] += v[0]; out[1] += v[1]; out[2] += v[2]; }
    const inv = list.length > 0 ? 1 / list.length : 0;
    return [out[0] * inv, out[1] * inv, out[2] * inv];
}

/**
 * 在两组拐角属性之间线性插值 UV、颜色与法线。
 *
 * @param a 起点拐角属性。
 * @param b 终点拐角属性。
 * @param t 插值参数（0–1）。
 */
function cornerAttrsBlend(a: CornerAttrs, b: CornerAttrs, t: number): CornerAttrs {
    const out: CornerAttrs = {};
    if (a.uv && b.uv) out.uv = blendVec(a.uv, b.uv, t);
    if (a.color && b.color) out.color = blendVec(a.color, b.color, t);
    if (a.normal && b.normal) out.normal = [
        a.normal[0] * (1 - t) + b.normal[0] * t,
        a.normal[1] * (1 - t) + b.normal[1] * t,
        a.normal[2] * (1 - t) + b.normal[2] * t
    ];
    return out;
}

/**
 * 对拐角属性列表逐项求平均（法线结果会归一化）。
 *
 * @param list 拐角属性列表。
 */
function cornerAttrsAverage(list: CornerAttrs[]): CornerAttrs {
    const out: CornerAttrs = {};
    const uvs = list.map(c => c.uv).filter((v): v is number[] => !!v);
    if (uvs.length > 0) out.uv = averageVec(uvs);
    const colors = list.map(c => c.color).filter((v): v is number[] => !!v);
    if (colors.length > 0) out.color = averageVec(colors);
    const normals = list.map(c => c.normal).filter((v): v is Vec3 => !!v);
    if (normals.length > 0) {
        const avg = average3(normals);
        out.normal = norm3(avg);
    }
    return out;
}

interface EdgeInfo {
    /**
     * 边的一个端点（较小索引）。
     */
    a: number;
    /**
     * 边的另一个端点（较大索引）。
     */
    b: number;
    /**
     * 与该边相邻的面及其在面内的角索引。
     */
    faces: Array<{ 
        /**
         * 相邻面的索引。
         */
        fi: number; 
        /**
         * 该边在面内的起始角索引。
         */
        ci: number }>;
}

interface EdgeCollection {
    /**
     * 按首次出现顺序排列的无向边；数组索引即本步内的稠密边 ID。
     */
    edges: EdgeInfo[];
    /**
     * 每个面每个角对应的无向边 ID（角 i 的边连接顶点 i 与 i+1）。
     * 退化自边（a === b）沿用原收集逻辑跳过，ID 为 -1。
     */
    faceEdgeIds: number[][];
}

/**
 * 收集所有无向边及其相邻面与角信息。
 *
 * @param faces 面数据列表。
 * @param vertexCount 顶点数量（用于将无向端点对打包为整数键；顶点数受上游上限约束，键保持安全整数）。
 */
function collectEdges(faces: FaceData[], vertexCount: number): EdgeCollection {
    const edges: EdgeInfo[] = [];
    const edgeIdByKey = new Map<number, number>();
    const faceEdgeIds: number[][] = new Array(faces.length);
    for (let fi = 0; fi < faces.length; fi++) {
        const face = faces[fi];
        const n = face.indices.length;
        const ids = new Array<number>(n);
        for (let ci = 0; ci < n; ci++) {
            const a = face.indices[ci];
            const b = face.indices[(ci + 1) % n];
            if (a === b) {
                ids[ci] = -1;
                continue;
            }
            const lo = a < b ? a : b;
            const hi = a < b ? b : a;
            const key = lo * vertexCount + hi;
            let id = edgeIdByKey.get(key);
            if (id === undefined) {
                id = edges.length;
                edgeIdByKey.set(key, id);
                edges.push({ a: lo, b: hi, faces: [] });
            }
            edges[id].faces.push({ fi, ci });
            ids[ci] = id;
        }
        faceEdgeIds[fi] = ids;
    }
    return { edges, faceEdgeIds };
}

/**
 * 组装细分后的内部网格数据。
 *
 * @param positions 新顶点位置。
 * @param newFaces 新的面数据。
 * @param hasUV 是否保留 UV 属性。
 * @param hasColor 是否保留颜色属性。
 * @param hasNormal 是否保留法线属性。
 */
function buildData(
    positions: Vec3[],
    newFaces: Array<{ 
        /**
         * 面的顶点索引列表。
         */
        indices: number[]; 
        /**
         * 面的拐角属性列表。
         */
        corners: CornerAttrs[]; 
        /**
         * 面材质名。
         */
        material?: string; 
        /**
         * 随面保留的额外字段。
         */
        extra: Record<string, any> }>,
    hasUV: boolean,
    hasColor: boolean,
    hasNormal: boolean
): MeshData {
    return { positions, faces: newFaces, hasUV, hasColor, hasNormal };
}

interface SharpnessState {
    /**
     * 边的当前锐度表。
     */
    edge: Map<string, number>;
    /**
     * 顶点的当前锐度表。
     */
    vertex: Map<number, number>;
}

type VertexRule = "smooth" | "crease" | "corner";

interface VertexMask {
    /**
     * 原顶点的权重。
     */
    vertex: number;
    /**
     * 各邻边点的权重（按邻边顺序）。
     */
    edges: number[];
    /**
     * 各面点的权重（按相邻面顺序）。
     */
    faces: number[];
    /**
     * 掩码是否包含边点权重。
     */
    hasEdges: boolean;
    /**
     * 掩码是否包含面点权重。
     */
    hasFaces: boolean;
}

/**
 * 按均匀折痕规则计算细化后的锐度：大于等于 10 保持 10，大于 1 减 1，否则归零。
 *
 * @param s 当前锐度。
 */
function decrementSharpness(s: number): number {
    if (!(s > 0)) return 0;
    if (s >= 10) return 10;
    if (s > 1) return s - 1;
    return 0;
}

/**
 * 根据顶点与邻边锐度判断顶点规则：`corner`、`crease` 或 `smooth`。
 *
 * @param vertexSharpness 顶点自身锐度。
 * @param edgeSharpness 邻边锐度列表。
 */
function determineVertexRule(vertexSharpness: number, edgeSharpness: number[]): VertexRule {
    if (vertexSharpness > 0) return "corner";
    let sharp = 0;
    for (const s of edgeSharpness) if (s > 0) sharp++;
    if (sharp > 2) return "corner";
    if (sharp === 2) return "crease";
    return "smooth";
}

/**
 * 执行一步 Catmull-Clark 细分：生成边点/面点/更新顶点位置，插值拐角属性，并更新半锐折痕与顶点锐度状态。
 *
 * @param data 当前网格数据。
 * @param options 细分选项（边界规则等）。
 * @param state 当前折痕/顶点锐度状态。
 */
function catmullClarkStep(
    data: MeshData,
    options: SubdivisionOptions,
    state: SharpnessState
): { 
    /**
     * 本步细分后的网格数据。
     */
    data: MeshData; 
    /**
     * 传给下一步的折痕锐度状态。
     */
    nextState: SharpnessState } {
    const { edges, faceEdgeIds } = collectEdges(data.faces, data.positions.length);
    const edgeCount = edges.length;
    const facePoints: Vec3[] = data.faces.map(face => average3(face.indices.map(i => data.positions[i])));
    const faceCornerAverage: CornerAttrs[] = data.faces.map(face => cornerAttrsAverage(face.corners));
    const edgePoints: Vec3[] = new Array(edgeCount);
    const edgeCornerAttrs: CornerAttrs[][] = new Array(edgeCount);
    const crease = state.edge;
    const boundaryMode = options.interpolateBoundary ?? "edgeOnly";
    const edgeSharpness = new Float64Array(edgeCount);
    for (let ei = 0; ei < edgeCount; ei++) {
        const edge = edges[ei];
        if (edge.faces.length === 1) {
            edgeSharpness[ei] = boundaryMode === "none" ? 0 : 10;
        } else {
            edgeSharpness[ei] = crease.get(edgeKey(edge.a, edge.b)) ?? 0;
        }
    }
    for (let ei = 0; ei < edgeCount; ei++) {
        const edge = edges[ei];
        const pa = data.positions[edge.a];
        const pb = data.positions[edge.b];
        const sharpness = edgeSharpness[ei];
        const midpoint: Vec3 = [(pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2, (pa[2] + pb[2]) / 2];
        let smoothEdge: Vec3;
        if (edge.faces.length >= 2) {
            const f1 = facePoints[edge.faces[0].fi];
            const f2 = facePoints[edge.faces[1].fi];
            smoothEdge = [
                (pa[0] + pb[0] + f1[0] + f2[0]) / 4,
                (pa[1] + pb[1] + f1[1] + f2[1]) / 4,
                (pa[2] + pb[2] + f1[2] + f2[2]) / 4
            ];
        } else {
            smoothEdge = midpoint;
        }
        if (!(sharpness > 0)) {
            edgePoints[ei] = smoothEdge;
        } else if (sharpness >= 1) {
            edgePoints[ei] = midpoint;
        } else {
            // 半锐过渡：在光滑掩码与折痕中点掩码之间，
            // 使用与 OpenSubdiv 一致的精确边顶点掩码混合。
            const w = Math.min(1, sharpness);
            edgePoints[ei] = [
                smoothEdge[0] * (1 - w) + midpoint[0] * w,
                smoothEdge[1] * (1 - w) + midpoint[1] * w,
                smoothEdge[2] * (1 - w) + midpoint[2] * w
            ];
        }
        // 该边的双线性拐角属性：对所有沿面方向接触
        // 该边端点的相邻面拐角取平均。
        const attrs: CornerAttrs[] = [];
        for (const hit of edge.faces) {
            const face = data.faces[hit.fi];
            const n = face.indices.length;
            const c0 = face.corners[hit.ci];
            const c1 = face.corners[(hit.ci + 1) % n];
            attrs.push(cornerAttrsBlend(c0, c1, 0.5));
        }
        edgeCornerAttrs[ei] = attrs;
    }

    const incidentEdges: number[][] = data.positions.map(() => []);
    for (let ei = 0; ei < edgeCount; ei++) {
        const edge = edges[ei];
        incidentEdges[edge.a].push(ei);
        incidentEdges[edge.b].push(ei);
    }
    const incidentFaces: number[][] = data.positions.map(() => []);
    data.faces.forEach((face, fi) => {
        for (const vi of new Set(face.indices)) incidentFaces[vi].push(fi);
    });

    const applyMask = 
        /**
         * 按顶点掩码组合原顶点、邻边点与面点，得到新的顶点位置。
         *
         * @param mask 顶点掩码（原顶点/边/面权重）。
         * @param vi 要更新的顶点索引。
         * @param eKeys 与该顶点关联的边 ID 列表。
         * @param neighborIndices 与 eKeys 对应的邻点索引。
         * @param fIndices 与该顶点相邻的面索引。
         */
        (mask: VertexMask, vi: number, eKeys: number[], neighborIndices: number[], fIndices: number[]): Vec3 => {
        const P = data.positions[vi];
        let x = mask.vertex * P[0], y = mask.vertex * P[1], z = mask.vertex * P[2];
        if (mask.hasEdges) {
            for (let i = 0; i < eKeys.length; i++) {
                const w = mask.edges[i] ?? 0;
                if (w === 0) continue;
                const nb = data.positions[neighborIndices[i]];
                x += w * nb[0]; y += w * nb[1]; z += w * nb[2];
            }
        }
        if (mask.hasFaces) {
            for (let i = 0; i < fIndices.length; i++) {
                const w = mask.faces[i] ?? 0;
                if (w === 0) continue;
                const fp = facePoints[fIndices[i]];
                x += w * fp[0]; y += w * fp[1]; z += w * fp[2];
            }
        }
        return [x, y, z];
    };
    const smoothMask = 
        /**
         * 为光滑顶点构建 Catmull-Clark 掩码（`(n-2)/n` 与 `1/n²` 权重）。
         *
         * @param vi 顶点索引（权重只依赖邻边数）。
         * @param eKeys 与该顶点关联的边 ID 列表。
         * @param fIndices 与该顶点相邻的面索引。
         */
        (vi: number, eKeys: number[], fIndices: number[]): VertexMask => {
        const n = eKeys.length;
        if (n === 0) return { vertex: 1, edges: [], faces: [], hasEdges: false, hasFaces: false };
        const vWeight = (n - 2) / n;
        const fWeight = 1 / (n * n);
        const edges = new Array(n).fill(fWeight);
        const faces = new Array(fIndices.length).fill(fWeight);
        void vi;
        return { vertex: vWeight, edges, faces, hasEdges: true, hasFaces: true };
    };
    const creaseMask = 
        /**
         * 为位于折痕上的顶点构建掩码：两条锐边各占 1/8，原顶点占 3/4。
         *
         * @param vi 顶点索引。
         * @param eKeys 与该顶点关联的边 ID 列表。
         * @param sharpIndices 锐边在 `eKeys` 中的索引列表。
         */
        (vi: number, eKeys: number[], sharpIndices: number[]): VertexMask => {
        const edges = new Array(eKeys.length).fill(0);
        for (const idx of sharpIndices.slice(0, 2)) edges[idx] = 0.125;
        return { vertex: 0.75, edges, faces: [], hasEdges: true, hasFaces: false };
    };
    const cornerMask = 
        /**
         * 返回固定顶点位置的折角掩码（原顶点权重为 1）。
         */
        (): VertexMask => ({ vertex: 1, edges: [], faces: [], hasEdges: false, hasFaces: false });
    const combineMasks = 
        /**
         * 按父/子掩码与权重线性混合，生成半锐过渡用的组合掩码。
         *
         * @param parentMask 父级规则的掩码。
         * @param childMask 子级规则的掩码。
         * @param pWeight 父级掩码的权重（子级为 `1 - pWeight`）。
         * @param eLen 邻边数量。
         * @param fLen 相邻面数量。
         */
        (parentMask: VertexMask, childMask: VertexMask, pWeight: number, eLen: number, fLen: number): VertexMask => {
        const cWeight = 1 - pWeight;
        const edges = new Array(eLen).fill(0);
        const faces = new Array(fLen).fill(0);
        for (let i = 0; i < eLen; i++) {
            if (parentMask.hasEdges && childMask.hasEdges) edges[i] = pWeight * (parentMask.edges[i] ?? 0) + cWeight * (childMask.edges[i] ?? 0);
            else if (parentMask.hasEdges) edges[i] = pWeight * (parentMask.edges[i] ?? 0);
            else if (childMask.hasEdges) edges[i] = cWeight * (childMask.edges[i] ?? 0);
        }
        for (let i = 0; i < fLen; i++) {
            if (parentMask.hasFaces && childMask.hasFaces) faces[i] = pWeight * (parentMask.faces[i] ?? 0) + cWeight * (childMask.faces[i] ?? 0);
            else if (parentMask.hasFaces) faces[i] = pWeight * (parentMask.faces[i] ?? 0);
            else if (childMask.hasFaces) faces[i] = cWeight * (childMask.faces[i] ?? 0);
        }
        return {
            vertex: pWeight * parentMask.vertex + cWeight * childMask.vertex,
            edges, faces,
            hasEdges: parentMask.hasEdges || childMask.hasEdges,
            hasFaces: parentMask.hasFaces || childMask.hasFaces
        };
    };
    const computeVertexPosition = 
        /**
         * 计算第 `vi` 个顶点在这一细分步中的新位置：根据顶点/边锐度选择父/子规则，必要时按分数权重混合掩码。
         *
         * @param vi 顶点索引。
         */
        (vi: number): Vec3 => {
        const P = data.positions[vi];
        const eKeys = incidentEdges[vi];
        if (eKeys.length === 0) return [...P] as Vec3;
        const neighborIndices = eKeys.map(eid => {
            const edge = edges[eid];
            return edge.a === vi ? edge.b : edge.a;
        });
        const fIndices = incidentFaces[vi];
        let vertexSharp = state.vertex.get(vi) ?? 0;
        if (boundaryMode === "edgeAndCorner") {
            const hasBoundaryEdge = eKeys.some(eid => edges[eid].faces.length === 1);
            if (hasBoundaryEdge) vertexSharp = 10;
        }
        const parentEdgeSharp = eKeys.map(eid => edgeSharpness[eid]);
        const pRule = determineVertexRule(vertexSharp, parentEdgeSharp);
        const childVertexSharp = decrementSharpness(vertexSharp);
        const childEdgeSharp = parentEdgeSharp.map((s, idx) => {
            const edge = edges[eKeys[idx]];
            if (edge.faces.length === 1) return boundaryMode === "none" ? 0 : 10;
            return decrementSharpness(s);
        });
        const cRule = determineVertexRule(childVertexSharp, childEdgeSharp);
        const maskForRule = 
            /**
             * 根据顶点规则生成对应掩码（smooth/crease/corner）。
             *
             * @param rule 顶点规则。
             * @param edgeSharps 当前上下文下的邻边锐度列表。
             */
            (rule: VertexRule, edgeSharps: number[]): VertexMask => {
            if (rule === "smooth") return smoothMask(vi, eKeys, fIndices);
            if (rule === "crease") {
                const sharpIndices: number[] = [];
                for (let i = 0; i < edgeSharps.length; i++) if (edgeSharps[i] > 0) sharpIndices.push(i);
                if (sharpIndices.length < 2) return cornerMask();
                return creaseMask(vi, eKeys, sharpIndices);
            }
            return cornerMask();
        };
        const parentMask = maskForRule(pRule, parentEdgeSharp);
        if (pRule === cRule) return applyMask(parentMask, vi, eKeys, neighborIndices, fIndices);
        const childMask = maskForRule(cRule, childEdgeSharp);
        // 与 OpenSubdiv 的 ComputeFractionalWeightAtVertex 完全一致的分数权重（均匀折痕）。
        let transitionCount = 0;
        let transitionSum = 0;
        if (vertexSharp > 0 && childVertexSharp === 0) {
            transitionCount++;
            transitionSum += vertexSharp;
        }
        for (const s of parentEdgeSharp) {
            if (s > 0 && s <= 1) {
                transitionCount++;
                transitionSum += s;
            }
        }
        const pWeight = transitionCount === 0 ? 0 : Math.min(1, transitionSum / transitionCount);
        const merged = combineMasks(parentMask, childMask, pWeight, eKeys.length, fIndices.length);
        return applyMask(merged, vi, eKeys, neighborIndices, fIndices);
    };
    const newVertexPositions: Vec3[] = data.positions.map((_, vi) => computeVertexPosition(vi));

    // 新顶点顺序：原顶点、边点、面点。
    const positions: Vec3[] = [...newVertexPositions];
    const edgeIndex = new Uint32Array(edgeCount);
    for (let ei = 0; ei < edgeCount; ei++) {
        edgeIndex[ei] = positions.length;
        positions.push(edgePoints[ei]);
    }
    const faceIndex: number[] = facePoints.map(fp => {
        const idx = positions.length;
        positions.push(fp);
        return idx;
    });
    // 计算子边的锐度（均匀半锐递减规则）。
    const nextEdgeSharp = new Map<string, number>();
    const nextVertexSharp = new Map<number, number>();
    for (let vi = 0; vi < data.positions.length; vi++) {
        let s = state.vertex.get(vi) ?? 0;
        if (boundaryMode === "edgeAndCorner") {
            const eKeys = incidentEdges[vi];
            if (eKeys.some(eid => edges[eid].faces.length === 1)) s = 10;
        }
        const ns = decrementSharpness(s);
        if (ns > 0) nextVertexSharp.set(vi, ns);
    }
    for (let ei = 0; ei < edgeCount; ei++) {
        const edge = edges[ei];
        const s = edgeSharpness[ei];
        const ns = decrementSharpness(s);
        if (edge.faces.length === 1) continue; // 边界边保持边界状态
        if (ns <= 0) continue;
        const eIdx = edgeIndex[ei];
        nextEdgeSharp.set(edgeKey(edge.a, eIdx), ns);
        nextEdgeSharp.set(edgeKey(eIdx, edge.b), ns);
    }

    const faces: FaceData[] = [];
    data.faces.forEach((face, fi) => {
        const n = face.indices.length;
        for (let ci = 0; ci < n; ci++) {
            const vi = face.indices[ci];
            const next = face.indices[(ci + 1) % n];
            const prev = face.indices[(ci - 1 + n) % n];
            const eNextId = faceEdgeIds[fi][ci];
            const ePrevId = faceEdgeIds[fi][(ci - 1 + n) % n];
            const eNext = edgeIndex[eNextId];
            const ePrev = edgeIndex[ePrevId];
            const fIdx = faceIndex[fi];
            const cornerNext = cornerAttrsBlend(face.corners[ci], face.corners[(ci + 1) % n], 0.5);
            const cornerPrev = cornerAttrsBlend(face.corners[ci], face.corners[(ci - 1 + n) % n], 0.5);
            const faceAvg = faceCornerAverage[fi];
            // 对两个相邻面的边拐角权重取平均，使面共享
            // 相同值时 UV/颜色属性在公共边上保持无缝。
            const edgeAttrsNext = edgeCornerAttrs[eNextId];
            const edgeAttrsPrev = edgeCornerAttrs[ePrevId];
            const nextAvg = edgeAttrsNext && edgeAttrsNext.length > 1
                ? cornerAttrsAverage(edgeAttrsNext) : cornerNext;
            const prevAvg = edgeAttrsPrev && edgeAttrsPrev.length > 1
                ? cornerAttrsAverage(edgeAttrsPrev) : cornerPrev;
            faces.push({
                indices: [vi, eNext, fIdx, ePrev],
                corners: [face.corners[ci], nextAvg, faceAvg, prevAvg],
                material: face.material,
                extra: { ...face.extra }
            });
        }
    });
    return {
        data: buildData(positions, faces, data.hasUV, data.hasColor, data.hasNormal),
        nextState: { edge: nextEdgeSharp, vertex: nextVertexSharp }
    };
}

/**
 * 执行一步 Loop 细分（仅三角形）：生成边点、新顶点位置并拆分为 4 个子三角形，同时插值拐角属性。
 *
 * @param data 当前网格数据。
 * @param options 细分选项（当前实现未使用，保留签名）。
 * @param levelIndex 当前细分级别索引（当前实现未使用）。
 */
function loopStep(data: MeshData, options: SubdivisionOptions, levelIndex: number): MeshData {
    const { edges, faceEdgeIds } = collectEdges(data.faces, data.positions.length);
    const edgeCount = edges.length;
    const facePoints = data.faces.map(face => average3(face.indices.map(i => data.positions[i])));
    const edgePoints: Vec3[] = new Array(edgeCount);
    for (let ei = 0; ei < edgeCount; ei++) {
        const edge = edges[ei];
        const pa = data.positions[edge.a];
        const pb = data.positions[edge.b];
        if (edge.faces.length === 2) {
            const opposite = 
                /**
                 * 返回三角形中与给定边相对的第 3 个顶点位置。
                 *
                 * @param hit 边在面中的位置（面索引与角索引）。
                 */
                (hit: { 
                /**
                 * 相邻面的索引。
                 */
                fi: number; 
                /**
                 * 边在该面内的起始角索引。
                 */
                ci: number }): Vec3 => {
                const face = data.faces[hit.fi];
                const n = face.indices.length;
                const c = face.indices[(hit.ci + 2) % n];
                return data.positions[c];
            };
            const c = opposite(edge.faces[0]);
            const d = opposite(edge.faces[1]);
            edgePoints[ei] = [
                (pa[0] + pb[0]) * 0.375 + (c[0] + d[0]) * 0.125,
                (pa[1] + pb[1]) * 0.375 + (c[1] + d[1]) * 0.125,
                (pa[2] + pb[2]) * 0.375 + (c[2] + d[2]) * 0.125
            ];
        } else {
            edgePoints[ei] = [(pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2, (pa[2] + pb[2]) / 2];
        }
    }
    const incidentEdges: number[][] = data.positions.map(() => []);
    for (let ei = 0; ei < edgeCount; ei++) {
        const edge = edges[ei];
        incidentEdges[edge.a].push(ei);
        incidentEdges[edge.b].push(ei);
    }
    const newVertexPositions: Vec3[] = data.positions.map((P, vi) => {
        const eKeys = incidentEdges[vi];
        const neighbors: number[] = [];
        const boundary: number[] = [];
        for (const eid of eKeys) {
            const edge = edges[eid];
            const other = edge.a === vi ? edge.b : edge.a;
            neighbors.push(other);
            if (edge.faces.length === 1) boundary.push(other);
        }
        if (boundary.length > 0) {
            if (boundary.length === 2) {
                const a = data.positions[boundary[0]];
                const b = data.positions[boundary[1]];
                return [
                    P[0] * 0.75 + (a[0] + b[0]) * 0.125,
                    P[1] * 0.75 + (a[1] + b[1]) * 0.125,
                    P[2] * 0.75 + (a[2] + b[2]) * 0.125
                ];
            }
            return [...P] as Vec3;
        }
        const n = neighbors.length;
        if (n < 3) return [...P] as Vec3;
        const beta = (1 / n) * (5 / 8 - Math.pow(3 / 8 + Math.cos((2 * Math.PI) / n) / 4, 2));
        const sum: Vec3 = [0, 0, 0];
        for (const nb of neighbors) {
            const q = data.positions[nb];
            sum[0] += q[0]; sum[1] += q[1]; sum[2] += q[2];
        }
        const weight = 1 - n * beta;
        return [
            weight * P[0] + beta * sum[0],
            weight * P[1] + beta * sum[1],
            weight * P[2] + beta * sum[2]
        ];
    });
    const positions: Vec3[] = [...newVertexPositions];
    const edgeIndex = new Uint32Array(edgeCount);
    for (let ei = 0; ei < edgeCount; ei++) {
        edgeIndex[ei] = positions.length;
        positions.push(edgePoints[ei]);
    }
    const faces: FaceData[] = [];
    data.faces.forEach((face, fi) => {
        const [a, b, c] = face.indices;
        const [ca, cb, cc] = face.corners;
        const ids = faceEdgeIds[fi];
        const ab = edgeIndex[ids[0]];
        const bc = edgeIndex[ids[1]];
        const caIdx = edgeIndex[ids[2]];
        const eAB = cornerAttrsAverage([ca, cb]);
        const eBC = cornerAttrsAverage([cb, cc]);
        const eCA = cornerAttrsAverage([cc, ca]);
        const center = cornerAttrsAverage([ca, cb, cc]);
        faces.push(
            { indices: [a, ab, caIdx], corners: [ca, eAB, eCA], material: face.material, extra: { ...face.extra } },
            { indices: [ab, b, bc], corners: [eAB, cb, eBC], material: face.material, extra: { ...face.extra } },
            { indices: [caIdx, bc, c], corners: [eCA, eBC, cc], material: face.material, extra: { ...face.extra } },
            { indices: [ab, bc, caIdx], corners: [eAB, eBC, eCA], material: face.material, extra: { ...face.extra } }
        );
    });
    void options; void levelIndex;
    return buildData(positions, faces, data.hasUV, data.hasColor, data.hasNormal);
}

/**
 * 执行一步双线性/均匀线性细分：生成边中点与面点，并拆分为四个四边形，同时线性插值拐角属性。
 *
 * @param data 当前网格数据。
 * @param levelIndex 当前细分级别索引（当前实现未使用）。
 */
function bilinearStep(data: MeshData, levelIndex: number): MeshData {
    const { edges, faceEdgeIds } = collectEdges(data.faces, data.positions.length);
    const edgeCount = edges.length;
    const facePoints: Vec3[] = data.faces.map(face => average3(face.indices.map(i => data.positions[i])));
    const faceCornerAverage: CornerAttrs[] = data.faces.map(face => cornerAttrsAverage(face.corners));
    const positions: Vec3[] = data.positions.map(p => [...p] as Vec3);
    const edgeIndex = new Uint32Array(edgeCount);
    for (let ei = 0; ei < edgeCount; ei++) {
        const edge = edges[ei];
        const pa = data.positions[edge.a];
        const pb = data.positions[edge.b];
        edgeIndex[ei] = positions.length;
        positions.push([(pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2, (pa[2] + pb[2]) / 2]);
    }
    const faceIndex = facePoints.map(fp => {
        const idx = positions.length;
        positions.push(fp);
        return idx;
    });
    const faces: FaceData[] = [];
    data.faces.forEach((face, fi) => {
        const n = face.indices.length;
        for (let ci = 0; ci < n; ci++) {
            const vi = face.indices[ci];
            const next = face.indices[(ci + 1) % n];
            const prev = face.indices[(ci - 1 + n) % n];
            const eNext = edgeIndex[faceEdgeIds[fi][ci]];
            const ePrev = edgeIndex[faceEdgeIds[fi][(ci - 1 + n) % n]];
            const fIdx = faceIndex[fi];
            const nextAttr = cornerAttrsBlend(face.corners[ci], face.corners[(ci + 1) % n], 0.5);
            const prevAttr = cornerAttrsBlend(face.corners[ci], face.corners[(ci - 1 + n) % n], 0.5);
            faces.push({
                indices: [vi, eNext, fIdx, ePrev],
                corners: [face.corners[ci], nextAttr, faceCornerAverage[fi], prevAttr],
                material: face.material,
                extra: { ...face.extra }
            });
        }
    });
    void levelIndex;
    return buildData(positions, faces, data.hasUV, data.hasColor, data.hasNormal);
}

/**
 * 把内部网格数据转换回公共 Mesh，按需重算法线并复制原网格的附加字段。
 *
 * @param data 细分后的内部网格数据。
 * @param name 输出网格名称。
 * @param recomputeNormals 法线处理方式：`none` 使用插值后的 authored 法线、`smooth` 重算平滑法线、`flat` 使用面法线。
 * @param originalMesh 原网格（用于名称、类型及附加字段）。
 */
function outputMesh(
    data: MeshData,
    name: string,
    recomputeNormals: "none" | "smooth" | "flat",
    originalMesh: Mesh
): Mesh {
    const builder = new MeshBuilder();
    for (const p of data.positions) builder.addVertex(p[0], p[1], p[2], 1);
    let vertexNormals: Vec3[] | undefined;
    let faceNormals: Vec3[] | undefined;
    if (data.hasNormal && recomputeNormals === "none") {
        // 使用插值后的 authored 法线。
    } else if (recomputeNormals === "smooth") {
        vertexNormals = data.positions.map(() => [0, 0, 0] as Vec3);
        for (const face of data.faces) {
            const n = faceNormal(data.positions, face.indices);
            for (const vi of face.indices) {
                vertexNormals![vi][0] += n[0];
                vertexNormals![vi][1] += n[1];
                vertexNormals![vi][2] += n[2];
            }
        }
        vertexNormals = vertexNormals.map(norm3);
    } else {
        faceNormals = data.faces.map(face => faceNormal(data.positions, face.indices));
    }
    data.faces.forEach((face, fi) => {
        const vIdx = face.indices;
        const uvIdx: number[] = [];
        const nIdx: number[] = [];
        const cIdx: number[] = [];
        for (let i = 0; i < vIdx.length; i++) {
            if (data.hasUV && face.corners[i].uv) {
                uvIdx.push(builder.addUV(face.corners[i].uv![0], face.corners[i].uv![1]));
            }
            if (data.hasColor && face.corners[i].color) {
                const c = face.corners[i].color!;
                cIdx.push(builder.addColor(c[0], c[1], c[2], c[3]));
            }
            let n: Vec3 | undefined;
            if (data.hasNormal && recomputeNormals === "none" && face.corners[i].normal) {
                n = norm3(face.corners[i].normal!);
            } else if (vertexNormals) {
                n = vertexNormals[vIdx[i]];
            } else if (faceNormals) {
                n = faceNormals[fi];
            }
            if (n) nIdx.push(builder.addNormal(n[0], n[1], n[2]));
        }
        builder.addFace(vIdx, {
            uvs: uvIdx.length === vIdx.length ? uvIdx : undefined,
            normals: nIdx.length === vIdx.length ? nIdx : undefined,
            colors: cIdx.length === vIdx.length ? cIdx : undefined,
            material: face.material,
            extra: face.extra
        });
    });
    const mesh = builder.build(name, originalMesh.type ?? GeometryType.Mesh);
    for (const key of Object.keys(originalMesh)) {
        if (["vertices", "faces", "textureCoordinates", "textureCoordinateW", "normals", "colors", "colorAlphas", "tangents", "points", "lines"].includes(key)) continue;
        (mesh as any)[key] = (originalMesh as any)[key];
    }
    return mesh;
}

/**
 * 用 Newell 方法计算多边形面的单位法线。
 *
 * @param positions 顶点位置列表。
 * @param indices 面的顶点索引。
 */
function faceNormal(positions: Vec3[], indices: number[]): Vec3 {
    let nx = 0, ny = 0, nz = 0;
    for (let i = 0; i < indices.length; i++) {
        const a = positions[indices[i]];
        const b = positions[indices[(i + 1) % indices.length]];
        nx += (a[1] - b[1]) * (a[2] + b[2]);
        ny += (a[2] - b[2]) * (a[0] + b[0]);
        nz += (a[0] - b[0]) * (a[1] + b[1]);
    }
    return norm3([nx, ny, nz]);
}

/**
 * 对网格执行细分：支持 Catmull-Clark、Loop（仅三角形）以及双线性/均匀细分；当方案不支持或超出上限时，返回 `applied: false` 并附带限制说明。
 *
 * @param mesh 要细分的网格。
 * @param scheme 细分方案名（不区分大小写）。
 * @param options 细分选项（级别、锐度、上限等）。
 */
export function subdivideMesh(
    mesh: Mesh,
    scheme: string,
    options: SubdivisionOptions
): SubdivisionResult {
    const normalized = scheme.toLowerCase();
    let kind: "catmullClark" | "loop" | "bilinear" | undefined;
    if (normalized === "catmullclark" || normalized === "catmull-clark") kind = "catmullClark";
    else if (normalized === "loop") kind = "loop";
    else if (normalized === "bilinear" || normalized === "uniform") kind = "bilinear";
    if (!kind) {
        return { mesh, applied: false, limitation: `不支持的 subdivisionScheme "${scheme}"，按 cage 输出` };
    }
    const level = Math.max(0, Math.min(4, Math.trunc(options.level)));
    if (kind === "loop") {
        const bad = mesh.faces.find(face => face.vertexIndices.length !== 3);
        if (bad) {
            return { mesh, applied: false, limitation: "Loop 细分要求所有面为三角形，已保留 cage" };
        }
    }
    const maxFaces = options.maxFaces ?? 1_000_000;
    const maxVertices = options.maxVertices ?? 1_000_000;
    let data = cloneMeshData(mesh);
    const edgeCheck = collectEdges(data.faces, data.positions.length);
    let nonManifold = false;
    for (const edge of edgeCheck.edges) {
        if (edge.faces.length > 2) { nonManifold = true; break; }
    }
    if (nonManifold && options.limitations) {
        options.limitations.push(`细分网格包含非流形边（>2 个相邻面），按前两个相邻面近似处理`);
    }
    let working = mesh;
    let sharpnessState: SharpnessState = {
        edge: new Map(options.creaseSharpness ?? []),
        vertex: new Map(options.cornerSharpness ?? [])
    };
    for (let l = 0; l < level; l++) {
        if (kind === "catmullClark") {
            const result = catmullClarkStep(data, options, sharpnessState);
            data = result.data;
            sharpnessState = result.nextState;
        } else if (kind === "loop") {
            data = loopStep(data, options, l);
        } else {
            data = bilinearStep(data, l);
        }
        if (data.faces.length > maxFaces) {
            return { mesh, applied: false, limitation: `细分后面数 ${data.faces.length} 超过上限 ${maxFaces}，已保留 cage` };
        }
        if (data.positions.length > maxVertices) {
            return { mesh, applied: false, limitation: `细分后顶点数 ${data.positions.length} 超过上限 ${maxVertices}，已保留 cage` };
        }
        working = { ...mesh };
    }
    const recompute = (!data.hasNormal || options.creaseSharpness?.size)
        ? "smooth"
        : (kind === "bilinear" ? "flat" : "none");
    // 了解源法线是按平面生成的调用方，原本可通过
    // options.limitations 传标记？现在改为通过网格标志显式控制重算。
    const forced = (mesh as any).__subdivisionRecomputeNormals as ("none" | "smooth" | "flat" | undefined);
    const mode = forced ?? recompute;
    const out = outputMesh(data, mesh.name, mode, working);
    delete (out as any).__subdivisionRecomputeNormals;
    return { mesh: out, applied: true };
}
