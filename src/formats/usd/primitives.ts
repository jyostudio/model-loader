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
 * 读取有限数值：属性缺省时使用回退值，遇到非有限值时抛出带上下文的错误。
 *
 * @param value 从 prim 读取到的原始值。
 * @param fallback 缺省（undefined/null）时使用的回退值。
 * @param context 用于错误定位的属性路径上下文。
 */
function numberValue(value: any, fallback: number, context: string): number {
    if (value === undefined || value === null) return fallback;
    const n = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(n)) throw new Error(`USDLoader: ${context}: 期望有限数字，实际 ${JSON.stringify(value)}`);
    return n;
}

/**
 * 把长度至少为 3 的类数组值转换为三元数值向量；形状不符或含非有限值时返回 undefined。
 *
 * @param value 待转换的原始值。
 */
function vecFrom(value: any): [number, number, number] | undefined {
    if (!Array.isArray(value) || value.length < 3) return undefined;
    const out: [number, number, number] = [Number(value[0]), Number(value[1]), Number(value[2])];
    if (!out.every(Number.isFinite)) return undefined;
    return out;
}

/**
 * 对三维向量做单位化；长度接近零时返回 `[0, 0, 1]` 作为稳定的退化方向。
 *
 * @param v 待归一化的三维向量。
 */
function normalize3(v: [number, number, number]): [number, number, number] {
    const len = Math.hypot(v[0], v[1], v[2]);
    return len > 1e-30 ? [v[0] / len, v[1] / len, v[2] / len] : [0, 0, 1];
}

/**
 * 返回隐式几何体 `axis` 属性对应的正交基（U、V 为截面轴，W 为高度轴）；默认使用 Z 轴。
 *
 * @param axisValue 轴名称（`X`、`Y` 或 `Z`），非字符串按 `Z` 处理。
 * @param context 用于错误定位的属性路径上下文。
 */
function axisFrame(axisValue: any, context: string): { 
    /**
     * 截面第一轴（u 方向）在世界空间中的单位向量。
     */
    U: [number, number, number]; 
    /**
     * 截面第二轴（v 方向）在世界空间中的单位向量。
     */
    V: [number, number, number]; 
    /**
     * 高度轴（w 方向）在世界空间中的单位向量。
     */
    W: [number, number, number] } {
    const axis = typeof axisValue === "string" ? axisValue : "Z";
    if (axis === "X") return { U: [0, 1, 0], V: [0, 0, 1], W: [1, 0, 0] };
    if (axis === "Y") return { U: [0, 0, 1], V: [1, 0, 0], W: [0, 1, 0] };
    if (axis === "Z") return { U: [1, 0, 0], V: [0, 1, 0], W: [0, 0, 1] };
    throw new Error(`USDLoader: ${context}: 不支持的 axis "${axis}"（期望 X/Y/Z）`);
}

/**
 * 用正交基把局部坐标 `(u, v, w)` 转换到世界坐标。
 *
 * @param frame 由 `axisFrame` 生成的正交基。
 * @param u 沿 U 轴的局部坐标。
 * @param v 沿 V 轴的局部坐标。
 * @param w 沿 W 轴的局部坐标。
 */
function combine(
    frame: { 
        /**
         * 截面第一轴（u 方向）在世界空间中的单位向量。
         */
        U: [number, number, number]; 
        /**
         * 截面第二轴（v 方向）在世界空间中的单位向量。
         */
        V: [number, number, number]; 
        /**
         * 高度轴（w 方向）在世界空间中的单位向量。
         */
        W: [number, number, number] },
    u: number,
    v: number,
    w: number
): [number, number, number] {
    return [
        frame.U[0] * u + frame.V[0] * v + frame.W[0] * w,
        frame.U[1] * u + frame.V[1] * v + frame.W[1] * w,
        frame.U[2] * u + frame.V[2] * v + frame.W[2] * w
    ];
}

/**
 * 创建用于累积三角剖分结果的构建器，维护点表、面计数、索引、角点 UV 与法线。
 */
function makeBuilder(): {
    /**
     * 已添加的顶点位置列表。
     */
    points: Array<[number, number, number]>;
    /**
     * 每个面的顶点数量。
     */
    counts: number[];
    /**
     * 按面展开的顶点索引。
     */
    indices: number[];
    /**
     * 每个面拐角的 UV 坐标。
     */
    uvs: Array<[number, number]>;
    /**
     * 每个面拐角的法线（添加时会自动归一化）。
     */
    normals: Array<[number, number, number]>;
    /**
     * 添加一个顶点并返回它的索引。
     *
     * @param p 要添加的三维点。
     */
    addPoint: (p: [number, number, number]) => number;
    /**
     * 添加一个面：记录顶点索引、UV 与法线，并把面顶点数追加到 `counts`。
     *
     * @param indices 该面的顶点索引列表。
     * @param uvs 与各顶点一一对应的 UV 坐标。
     * @param normals 与各顶点一一对应的法线（写入前会归一化）。
     */
    addFace: (indices: number[], uvs: Array<[number, number]>, normals: Array<[number, number, number]>) => void;
} {
    const points: Array<[number, number, number]> = [];
    const counts: number[] = [];
    const indices: number[] = [];
    const uvs: Array<[number, number]> = [];
    const normals: Array<[number, number, number]> = [];
    return {
        points, counts, indices, uvs, normals,
        /**
         * 把点追加到点表并返回其索引。
         *
         * @param p 要添加的三维点。
         */
        addPoint(p) {
            const idx = points.length;
            points.push(p);
            return idx;
        },
        /**
         * 追加一个面：记录其顶点数，并逐个写入顶点索引、UV 与归一化后的法线。
         *
         * @param vIdx 该面的顶点索引列表。
         * @param fUVs 与各顶点一一对应的 UV 坐标。
         * @param fNormals 与各顶点一一对应的法线（写入前会归一化）。
         */
        addFace(vIdx, fUVs, fNormals) {
            counts.push(vIdx.length);
            for (let i = 0; i < vIdx.length; i++) {
                indices.push(vIdx[i]);
                uvs.push(fUVs[i]);
                normals.push(normalize3(fNormals[i]));
            }
        }
    };
}

/**
 * 构造以原点为中心、棱长为 `size`（默认 2）的立方体；共享 8 个顶点，法线与 UV 按面拐角存储。
 *
 * @param read 按属性名读取 prim 属性值的回调。
 * @param context 用于错误定位的 prim 路径上下文。
 */
function buildCube(read: ReadPrimValue, context: string): PrimitiveGeometry {
    const size = numberValue(read("size"), 2, `${context}.size`);
    const h = size / 2;
    const b = makeBuilder();
    const corners: Array<[number, number, number]> = [
        [-h, -h, -h], [h, -h, -h], [h, h, -h], [-h, h, -h],
        [-h, -h, h], [h, -h, h], [h, h, h], [-h, h, h]
    ];
    // 8 个立方体顶点保持共享；逐面的法线与 UV 仍按面拐角变化。
    for (const c of corners) b.addPoint(c);
    const uv = [[0, 0], [1, 0], [1, 1], [0, 1]] as Array<[number, number]>;
    const faces: Array<{ 
        /**
         * 该面的顶点索引（按四边形绕序排列）。
         */
        idx: number[]; 
        /**
         * 该面的单位法线。
         */
        n: [number, number, number] }> = [
        { idx: [0, 3, 2, 1], n: [0, 0, -1] },
        { idx: [4, 5, 6, 7], n: [0, 0, 1] },
        { idx: [0, 1, 5, 4], n: [0, -1, 0] },
        { idx: [3, 7, 6, 2], n: [0, 1, 0] },
        { idx: [0, 4, 7, 3], n: [-1, 0, 0] },
        { idx: [1, 2, 6, 5], n: [1, 0, 0] }
    ];
    for (const f of faces) {
        const n: [number, number, number] = [f.n[0], f.n[1], f.n[2]];
        b.addFace([f.idx[0], f.idx[1], f.idx[2]], [uv[0], uv[1], uv[2]], [n, n, n]);
        b.addFace([f.idx[0], f.idx[2], f.idx[3]], [uv[0], uv[2], uv[3]], [n, n, n]);
    }
    return { points: b.points, faceVertexCounts: b.counts, faceVertexIndices: b.indices, cornerUVs: b.uvs, cornerNormals: b.normals };
}

/**
 * 构造位于局部 XY 平面、以原点为中心（宽度 `width`、长度 `length`，默认均为 2）的矩形平面，法线沿 `axis` 正方向。
 *
 * @param read 按属性名读取 prim 属性值的回调。
 * @param context 用于错误定位的 prim 路径上下文。
 */
function buildPlane(read: ReadPrimValue, context: string): PrimitiveGeometry {
    const width = numberValue(read("width"), 2, `${context}.width`);
    const length = numberValue(read("length"), 2, `${context}.length`);
    const frame = axisFrame(read("axis"), `${context}.axis`);
    const b = makeBuilder();
    const hw = width / 2, hl = length / 2;
    b.addPoint(combine(frame, -hw, -hl, 0));
    b.addPoint(combine(frame, hw, -hl, 0));
    b.addPoint(combine(frame, hw, hl, 0));
    b.addPoint(combine(frame, -hw, hl, 0));
    b.addFace([0, 1, 2], [[0, 0], [1, 0], [1, 1]], [frame.W, frame.W, frame.W]);
    b.addFace([0, 2, 3], [[0, 0], [1, 1], [0, 1]], [frame.W, frame.W, frame.W]);
    return { points: b.points, faceVertexCounts: b.counts, faceVertexIndices: b.indices, cornerUVs: b.uvs, cornerNormals: b.normals };
}

/**
 * 构造半径为 `radius`（默认 1）的 UV 球（32 段 × 16 环），使用平滑顶点法线。
 *
 * @param read 按属性名读取 prim 属性值的回调。
 * @param context 用于错误定位的 prim 路径上下文。
 */
function buildSphere(read: ReadPrimValue, context: string): PrimitiveGeometry {
    const radius = numberValue(read("radius"), 1, `${context}.radius`);
    if (!(radius > 0)) throw new Error(`USDLoader: ${context}.radius 必须大于 0`);
    const segments = 32;
    const rings = 16;
    const b = makeBuilder();
    const top = b.addPoint([0, 0, radius]);
    const ringStart: number[] = [];
    for (let r = 1; r < rings; r++) {
        ringStart.push(b.points.length);
        const phi = Math.PI * r / rings;
        const rho = Math.sin(phi);
        const z = Math.cos(phi);
        for (let s = 0; s < segments; s++) {
            const theta = 2 * Math.PI * s / segments;
            b.addPoint([radius * rho * Math.cos(theta), radius * rho * Math.sin(theta), radius * z]);
        }
    }
    const bottom = b.addPoint([0, 0, -radius]);
    const normalAt = 
        /**
         * 返回第 `idx` 个顶点的单位化位置向量，即球心位于原点时的球面法线。
         *
         * @param idx 顶点索引。
         */
        (idx: number): [number, number, number] => normalize3(b.points[idx]);
    const u = 
        /**
         * 把段索引映射为 `[0, 1)` 的横向 UV 坐标。
         *
         * @param s 段索引。
         */
        (s: number) => s / segments;
    for (let s = 0; s < segments; s++) {
        const i0 = ringStart[0] + s;
        const i1 = ringStart[0] + (s + 1) % segments;
        b.addFace([top, i0, i1], [[u(s + 0.5), 0], [u(s), 1 / rings], [u(s + 1), 1 / rings]],
            [normalAt(top), normalAt(i0), normalAt(i1)]);
    }
    for (let r = 0; r < rings - 2; r++) {
        const v0 = (r + 1) / rings;
        const v1 = (r + 2) / rings;
        for (let s = 0; s < segments; s++) {
            const s1 = (s + 1) % segments;
            const a = ringStart[r] + s;
            const a1 = ringStart[r] + s1;
            const c = ringStart[r + 1] + s;
            const c1 = ringStart[r + 1] + s1;
            b.addFace([a, c, c1], [[u(s), v0], [u(s), v1], [u(s + 1), v1]],
                [normalAt(a), normalAt(c), normalAt(c1)]);
            b.addFace([a, c1, a1], [[u(s), v0], [u(s + 1), v1], [u(s + 1), v0]],
                [normalAt(a), normalAt(c1), normalAt(a1)]);
        }
    }
    const lastRing = ringStart[rings - 2];
    for (let s = 0; s < segments; s++) {
        const i0 = lastRing + s;
        const i1 = lastRing + (s + 1) % segments;
        b.addFace([bottom, i1, i0], [[u(s + 0.5), 1], [u(s + 1), 1 - 1 / rings], [u(s), 1 - 1 / rings]],
            [normalAt(bottom), normalAt(i1), normalAt(i0)]);
    }
    return { points: b.points, faceVertexCounts: b.counts, faceVertexIndices: b.indices, cornerUVs: b.uvs, cornerNormals: b.normals, smoothNormals: true };
}

/**
 * 构造沿 `axis` 轴、底面半径 `radius`（默认 1）、高度 `height`（默认 2）的圆锥：侧面使用平滑法线，底面法线朝下。
 *
 * @param read 按属性名读取 prim 属性值的回调。
 * @param context 用于错误定位的 prim 路径上下文。
 */
function buildCone(read: ReadPrimValue, context: string): PrimitiveGeometry {
    const radius = numberValue(read("radius"), 1, `${context}.radius`);
    const height = numberValue(read("height"), 2, `${context}.height`);
    if (!(radius > 0)) throw new Error(`USDLoader: ${context}.radius 必须大于 0`);
    const frame = axisFrame(read("axis"), `${context}.axis`);
    const segments = 32;
    const b = makeBuilder();
    const ring: number[] = [];
    for (let s = 0; s < segments; s++) {
        const theta = 2 * Math.PI * s / segments;
        ring.push(b.addPoint(combine(frame, radius * Math.cos(theta), radius * Math.sin(theta), -height / 2)));
    }
    const baseCenter = b.addPoint(combine(frame, 0, 0, -height / 2));
    const apex = b.addPoint(combine(frame, 0, 0, height / 2));
    const radial = 
        /**
         * 返回截面平面上方位角 `theta` 对应的径向单位向量。
         *
         * @param theta 方位角（弧度）。
         */
        (theta: number): [number, number, number] => combine(frame, Math.cos(theta), Math.sin(theta), 0);
    const sideNormal = 
        /**
         * 返回圆锥侧面上方位角 `theta` 处的单位法线，由高度与半径的比例合成径向和轴向分量。
         *
         * @param theta 方位角（弧度）。
         */
        (theta: number): [number, number, number] => normalize3([
        radial(theta)[0] * height + frame.W[0] * radius,
        radial(theta)[1] * height + frame.W[1] * radius,
        radial(theta)[2] * height + frame.W[2] * radius
    ]);
    const negW: [number, number, number] = [-frame.W[0], -frame.W[1], -frame.W[2]];
    for (let s = 0; s < segments; s++) {
        const s1 = (s + 1) % segments;
        const t0 = 2 * Math.PI * s / segments;
        const t1 = 2 * Math.PI * s1 / segments;
        b.addFace([ring[s], ring[s1], apex], [[s / segments, 0], [(s + 1) / segments, 0], [(s + 0.5) / segments, 1]],
            [sideNormal(t0), sideNormal(t1), sideNormal((t0 + t1) / 2)]);
        const p0 = [0.5 + 0.5 * Math.cos(t0), 0.5 + 0.5 * Math.sin(t0)] as [number, number];
        const p1 = [0.5 + 0.5 * Math.cos(t1), 0.5 + 0.5 * Math.sin(t1)] as [number, number];
        b.addFace([baseCenter, ring[s1], ring[s]], [[0.5, 0.5], p1, p0], [negW, negW, negW]);
    }
    return { points: b.points, faceVertexCounts: b.counts, faceVertexIndices: b.indices, cornerUVs: b.uvs, cornerNormals: b.normals };
}

/**
 * 构造沿 `axis` 轴、底面半径 `radius`（默认 1）、高度 `height`（默认 2）的圆柱：侧面法线沿径向，上下盖板法线分别朝 ±W。
 *
 * @param read 按属性名读取 prim 属性值的回调。
 * @param context 用于错误定位的 prim 路径上下文。
 */
function buildCylinder(read: ReadPrimValue, context: string): PrimitiveGeometry {
    const radius = numberValue(read("radius"), 1, `${context}.radius`);
    const height = numberValue(read("height"), 2, `${context}.height`);
    if (!(radius > 0)) throw new Error(`USDLoader: ${context}.radius 必须大于 0`);
    const frame = axisFrame(read("axis"), `${context}.axis`);
    const segments = 32;
    const b = makeBuilder();
    const bottom: number[] = [];
    const top: number[] = [];
    for (let s = 0; s < segments; s++) {
        const theta = 2 * Math.PI * s / segments;
        bottom.push(b.addPoint(combine(frame, radius * Math.cos(theta), radius * Math.sin(theta), -height / 2)));
    }
    for (let s = 0; s < segments; s++) {
        const theta = 2 * Math.PI * s / segments;
        top.push(b.addPoint(combine(frame, radius * Math.cos(theta), radius * Math.sin(theta), height / 2)));
    }
    const bottomCenter = b.addPoint(combine(frame, 0, 0, -height / 2));
    const topCenter = b.addPoint(combine(frame, 0, 0, height / 2));
    const radial = 
        /**
         * 返回截面平面上方位角 `theta` 对应的径向单位向量。
         *
         * @param theta 方位角（弧度）。
         */
        (theta: number): [number, number, number] => combine(frame, Math.cos(theta), Math.sin(theta), 0);
    const W = frame.W;
    const negW: [number, number, number] = [-W[0], -W[1], -W[2]];
    for (let s = 0; s < segments; s++) {
        const s1 = (s + 1) % segments;
        const t0 = 2 * Math.PI * s / segments;
        const t1 = 2 * Math.PI * s1 / segments;
        b.addFace([bottom[s], bottom[s1], top[s1]],
            [[s / segments, 0], [(s + 1) / segments, 0], [(s + 1) / segments, 1]],
            [radial(t0), radial(t1), radial(t1)]);
        b.addFace([bottom[s], top[s1], top[s]],
            [[s / segments, 0], [(s + 1) / segments, 1], [s / segments, 1]],
            [radial(t0), radial(t1), radial(t0)]);
        const p0 = [0.5 + 0.5 * Math.cos(t0), 0.5 + 0.5 * Math.sin(t0)] as [number, number];
        const p1 = [0.5 + 0.5 * Math.cos(t1), 0.5 + 0.5 * Math.sin(t1)] as [number, number];
        b.addFace([topCenter, top[s], top[s1]], [[0.5, 0.5], p0, p1], [W, W, W]);
        b.addFace([bottomCenter, bottom[s1], bottom[s]], [[0.5, 0.5], p1, p0], [negW, negW, negW]);
    }
    return { points: b.points, faceVertexCounts: b.counts, faceVertexIndices: b.indices, cornerUVs: b.uvs, cornerNormals: b.normals };
}

/**
 * 构造沿 `axis` 轴、半径为 `radius`（默认 1）、圆柱段高度为 `height`（默认 2）的胶囊体：由上下半球与中间圆柱带组成，使用平滑法线。
 *
 * @param read 按属性名读取 prim 属性值的回调。
 * @param context 用于错误定位的 prim 路径上下文。
 */
function buildCapsule(read: ReadPrimValue, context: string): PrimitiveGeometry {
    const radius = numberValue(read("radius"), 1, `${context}.radius`);
    const height = numberValue(read("height"), 2, `${context}.height`);
    if (!(radius > 0)) throw new Error(`USDLoader: ${context}.radius 必须大于 0`);
    const frame = axisFrame(read("axis"), `${context}.axis`);
    const segments = 24;
    const capRings = 8;
    interface Level {
        /**
         * 当该层退化为单个极点时，对应的顶点索引。
         */
        single?: number;
        /**
         * 该层的环顶点索引列表（与 `segments` 等长）。
         */
        ring?: number[];
        /**
         * 该层各顶点的法线；极点层只有一个法线。
         */
        normals: Array<[number, number, number]>;
        /**
         * 该层在整体高度上的归一化纵向 UV 坐标。
         */
        v: number;
    }
    const b = makeBuilder();
    const levels: Level[] = [];
    const topPole = b.addPoint(combine(frame, 0, 0, height / 2 + radius));
    const topN: [number, number, number] = frame.W;
    levels.push({ single: topPole, normals: [topN], v: 0 });
    const fullRadial = 
        /**
         * 组合径向与轴向分量并归一化，得到胶囊体表面在方位角 `theta` 处的平滑法线。
         *
         * @param theta 方位角（弧度）。
         * @param radialWeight 径向分量权重（半球处为 sin，柱面带处为 1）。
         * @param wWeight 轴向（W 轴）分量权重（半球处为 cos，柱面带处为 0）。
         */
        (theta: number, radialWeight: number, wWeight: number): [number, number, number] =>
        normalize3([
            frame.U[0] * Math.cos(theta) * radialWeight + frame.V[0] * Math.sin(theta) * radialWeight + frame.W[0] * wWeight,
            frame.U[1] * Math.cos(theta) * radialWeight + frame.V[1] * Math.sin(theta) * radialWeight + frame.W[1] * wWeight,
            frame.U[2] * Math.cos(theta) * radialWeight + frame.V[2] * Math.sin(theta) * radialWeight + frame.W[2] * wWeight
        ]);
    const totalLevels = 1 + capRings + 1 + (capRings - 1) + 1;
    let vCursor = 0;
    const addRing = 
        /**
         * 在指定半径与高度处添加一圈顶点及法线，并递增纵向 UV 游标后记录该层。
         *
         * @param rho 环的半径。
         * @param w 环所在高度（沿 W 轴）。
         * @param radialWeight 该环法线的径向权重。
         * @param wWeight 该环法线的轴向权重。
         */
        (rho: number, w: number, radialWeight: number, wWeight: number): void => {
        const ring: number[] = [];
        const normals: Array<[number, number, number]> = [];
        for (let s = 0; s < segments; s++) {
            const theta = 2 * Math.PI * s / segments;
            ring.push(b.addPoint(combine(frame, rho * Math.cos(theta), rho * Math.sin(theta), w)));
            normals.push(fullRadial(theta, radialWeight, wWeight));
        }
        vCursor++;
        levels.push({ ring, normals, v: vCursor / totalLevels });
    };
    // 上半球：角度从 1 到 capRings（极点作为第 0 层）。
    for (let k = 1; k <= capRings; k++) {
        const phi = (Math.PI / 2) * (1 - k / capRings);
        addRing(radius * Math.sin(phi), height / 2 + radius * Math.cos(phi), Math.sin(phi), Math.cos(phi));
    }
    // 中间圆柱带向下延伸到 -height/2。
    addRing(radius, -height / 2, 1, 0);
    // 下半球各环（不含极点）。
    for (let k = 1; k < capRings; k++) {
        const psi = (Math.PI / 2) * (k / capRings);
        addRing(radius * Math.cos(psi), -height / 2 - radius * Math.sin(psi), Math.cos(psi), -Math.sin(psi));
    }
    const bottomPole = b.addPoint(combine(frame, 0, 0, -height / 2 - radius));
    const bottomN: [number, number, number] = [-frame.W[0], -frame.W[1], -frame.W[2]];
    levels.push({ single: bottomPole, normals: [bottomN], v: 1 });
    const u = 
        /**
         * 把段索引映射为 `[0, 1)` 的横向 UV 坐标。
         *
         * @param s 段索引。
         */
        (s: number) => s / segments;
    for (let li = 0; li < levels.length - 1; li++) {
        const upper = levels[li];
        const lower = levels[li + 1];
        if (upper.single !== undefined && lower.ring) {
            for (let s = 0; s < segments; s++) {
                const s1 = (s + 1) % segments;
                b.addFace([upper.single, lower.ring[s], lower.ring[s1]],
                    [[u(s + 0.5), upper.v], [u(s), lower.v], [u(s + 1), lower.v]],
                    [upper.normals[0], lower.normals[s], lower.normals[s1]]);
            }
        } else if (upper.ring && lower.single !== undefined) {
            for (let s = 0; s < segments; s++) {
                const s1 = (s + 1) % segments;
                b.addFace([lower.single, upper.ring[s1], upper.ring[s]],
                    [[u(s + 0.5), lower.v], [u(s + 1), upper.v], [u(s), upper.v]],
                    [lower.normals[0], upper.normals[s1], upper.normals[s]]);
            }
        } else if (upper.ring && lower.ring) {
            for (let s = 0; s < segments; s++) {
                const s1 = (s + 1) % segments;
                b.addFace([
                    upper.ring[s], lower.ring[s], lower.ring[s1]
                ], [
                    [u(s), upper.v], [u(s), lower.v], [u(s + 1), lower.v]
                ], [
                    upper.normals[s], lower.normals[s], lower.normals[s1]
                ]);
                b.addFace([
                    upper.ring[s], lower.ring[s1], upper.ring[s1]
                ], [
                    [u(s), upper.v], [u(s + 1), lower.v], [u(s + 1), upper.v]
                ], [
                    upper.normals[s], lower.normals[s1], upper.normals[s1]
                ]);
            }
        }
    }
    return { points: b.points, faceVertexCounts: b.counts, faceVertexIndices: b.indices, cornerUVs: b.uvs, cornerNormals: b.normals, smoothNormals: true };
}

/**
 * 为受支持的隐式 Gprim 类型（Cube、Sphere、Cone、Cylinder、Capsule、Plane）生成几何体；非过程化或不支持的类型返回 undefined。
 *
 * @param typeName prim 类型名。
 * @param read 按属性名读取 prim 属性值的回调。
 * @param context 用于错误定位的 prim 路径上下文。
 */
export function buildPrimitiveGeometry(typeName: string, read: ReadPrimValue, context: string): PrimitiveGeometry | undefined {
    switch (typeName) {
        case "Cube": return buildCube(read, context);
        case "Sphere": return buildSphere(read, context);
        case "Cone": return buildCone(read, context);
        case "Cylinder": return buildCylinder(read, context);
        case "Capsule": return buildCapsule(read, context);
        case "Plane": return buildPlane(read, context);
        default: return undefined;
    }
}
