/**
 * 3MF Beam Lattice clipping 与 Boolean 扩展共用的稳健 BSP CSG（并/差/交）。
 *
 * 实现思路沿用经典 BSP CSG（csg.js / IGES 模块），但：
 * - 每个源三角形携带类型化 payload（用于保留梁/裁剪网格的材质属性 spec）；
 * - 迭代式构建/遍历避免深递归栈溢出，带深度与多边形数量保护；
 * - 多边形在布尔运算中保持平面与绕序，输出凸多边形保持源 payload。
 */

export interface CsgVec3 {
    /** 向量 X 分量。 */
    x: number;
    /** 向量 Y 分量。 */
    y: number;
    /** 向量 Z 分量。 */
    z: number;
}

export type CsgOperation = "union" | "subtract" | "intersect";

export interface CsgTriangleInput<P> {
    /** 三角形第一个顶点。 */
    a: CsgVec3;
    /** 三角形第二个顶点。 */
    b: CsgVec3;
    /** 三角形第三个顶点。 */
    c: CsgVec3;
    /** 随三角形保留的类型化载荷（如材质属性 spec）。 */
    prop: P;
}

export interface CsgResultPolygon<P> {
    /** 多边形顶点（按绕序排列，首尾不重复）。 */
    vertices: CsgVec3[];
    /** 来源三角形的载荷，用于回填材质/属性。 */
    prop: P;
}

export interface CsgStats {
    /** 输入 A 中有效（非退化）的三角形数。 */
    inputPolygonsA: number;
    /** 输入 B 中有效（非退化）的三角形数。 */
    inputPolygonsB: number;
    /** 运算输出的多边形数。 */
    outputPolygons: number;
    /** 输出多边形按扇形三角化后的三角形数。 */
    outputTriangles: number;
    /** 输出多边形的顶点总数。 */
    outputVertices: number;
    /** 因退化被跳过的输入三角形数。 */
    skippedDegenerateInputs: number;
}

export interface CsgOptions {
    /** BSP 树中允许保留的多边形总数上限（默认 400000）。 */
    maxPolygons?: number;
    /** 构建/遍历过程中的周期性回调，可用于取消或让出执行权。 */
    onIteration?: () => void;
}

interface Plane {
    /** 平面单位法向量。 */
    normal: CsgVec3;
    /** 平面方程偏移量，满足 `dot(normal, p) = w`。 */
    w: number;
}

interface Polygon<P> {
    /** 多边形顶点列表。 */
    vertices: CsgVec3[];
    /** 多边形所在平面。 */
    plane: Plane;
    /** 多边形的来源载荷。 */
    prop: P;
}

const COPLANAR = 0;
const FRONT = 1;
const BACK = 2;
const SPANNING = 3;

/**
 * 计算两个向量的差 `a - b`。
 * @param a 被减向量。
 * @param b 减数向量。
 * @returns 差向量。
 */
function sub(a: CsgVec3, b: CsgVec3): CsgVec3 {
    return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

/**
 * 计算两个向量的点积。
 * @param a 第一个向量。
 * @param b 第二个向量。
 * @returns 点积结果。
 */
function dot(a: CsgVec3, b: CsgVec3): number {
    return a.x * b.x + a.y * b.y + a.z * b.z;
}

/**
 * 计算两个向量的叉积。
 * @param a 第一个向量。
 * @param b 第二个向量。
 * @returns 叉积向量。
 */
function cross(a: CsgVec3, b: CsgVec3): CsgVec3 {
    return {
        x: a.y * b.z - a.z * b.y,
        y: a.z * b.x - a.x * b.z,
        z: a.x * b.y - a.y * b.x
    };
}

/**
 * 计算向量的欧几里得长度。
 * @param a 待求长度的向量。
 * @returns 向量长度。
 */
function length(a: CsgVec3): number {
    return Math.hypot(a.x, a.y, a.z);
}

/**
 * 返回单位向量；零向量或非有限长度时返回 null。
 * @param a 待归一化的向量。
 * @returns 单位向量或 null。
 */
function normalize(a: CsgVec3): CsgVec3 | null {
    const len = length(a);
    if (!(len > 0) || !Number.isFinite(len)) return null;
    return { x: a.x / len, y: a.y / len, z: a.z / len };
}

/**
 * 由三个顶点构造平面；无法构造（零长度法向量）时返回 null。
 * @param a 顶点 A。
 * @param b 顶点 B。
 * @param c 顶点 C。
 * @param epsilon 判断退化与容差使用的 epsilon。
 * @returns 平面对象，或 null。
 */
function planeFromPoints(a: CsgVec3, b: CsgVec3, c: CsgVec3, epsilon: number): Plane | null {
    const n = normalize(cross(sub(b, a), sub(c, a)));
    if (!n) return null;
    if (Math.abs(dot(n, sub(c, a))) <= epsilon) {
        // 退化三角形。
        if (length(cross(sub(b, a), sub(c, a))) <= epsilon) return null;
    }
    return { normal: n, w: dot(n, a) };
}

/**
 * 翻转平面（法向量与偏移量同时取反）。
 * @param plane 待翻转的平面。
 * @returns 翻转后的新平面。
 */
function flipPlane(plane: Plane): Plane {
    return { normal: { x: -plane.normal.x, y: -plane.normal.y, z: -plane.normal.z }, w: -plane.w };
}

/**
 * 原地翻转多边形：反转顶点绕序并翻转其平面。
 * @param poly 待翻转的多边形。
 */
function flipPolygon<P>(poly: Polygon<P>): void {
    poly.vertices.reverse();
    poly.plane = flipPlane(poly.plane);
}

/**
 * 按平面把多边形分类到共面（前/后）、前侧或后侧；跨越平面的多边形会被拆分到两侧。
 * @param plane 分类使用的分割平面。
 * @param poly 待分类/拆分的多边形。
 * @param coplanarFront 共面且法向朝前的多边形输出数组。
 * @param coplanarBack 共面且法向朝后的多边形输出数组。
 * @param front 位于平面前侧的多边形输出数组。
 * @param back 位于平面后侧的多边形输出数组。
 * @param epsilon 判断点与平面关系的容差。
 */
function splitPolygon<P>(
    plane: Plane,
    poly: Polygon<P>,
    coplanarFront: Polygon<P>[],
    coplanarBack: Polygon<P>[],
    front: Polygon<P>[],
    back: Polygon<P>[],
    epsilon: number
): void {
    let polygonType = 0;
    const types: number[] = new Array(poly.vertices.length);
    for (let i = 0; i < poly.vertices.length; i++) {
        const t = dot(plane.normal, poly.vertices[i]) - plane.w;
        const type = t < -epsilon ? BACK : t > epsilon ? FRONT : COPLANAR;
        polygonType |= type;
        types[i] = type;
    }
    switch (polygonType) {
        case COPLANAR:
            if (dot(plane.normal, poly.plane.normal) > 0) coplanarFront.push(poly);
            else coplanarBack.push(poly);
            break;
        case FRONT:
            front.push(poly);
            break;
        case BACK:
            back.push(poly);
            break;
        default: {
            const f: CsgVec3[] = [];
            const b: CsgVec3[] = [];
            const n = poly.vertices.length;
            for (let i = 0; i < n; i++) {
                const j = (i + 1) % n;
                const ti = types[i], tj = types[j];
                const vi = poly.vertices[i], vj = poly.vertices[j];
                if (ti !== BACK) f.push(vi);
                if (ti !== FRONT) b.push(vi);
                if ((ti | tj) === SPANNING) {
                    const denom = dot(plane.normal, sub(vj, vi));
                    const t = denom !== 0 ? (plane.w - dot(plane.normal, vi)) / denom : 0;
                    const v: CsgVec3 = {
                        x: vi.x + (vj.x - vi.x) * t,
                        y: vi.y + (vj.y - vi.y) * t,
                        z: vi.z + (vj.z - vi.z) * t
                    };
                    f.push(v);
                    b.push(v);
                }
            }
            if (f.length >= 3) front.push({ vertices: f, plane: poly.plane, prop: poly.prop });
            if (b.length >= 3) back.push({ vertices: b, plane: poly.plane, prop: poly.prop });
            break;
        }
    }
}

class CsgNode<P> {
    /** 该 BSP 节点的分割平面。 */
    public plane: Plane | null = null;
    /** 位于平面前侧的子节点。 */
    public front: CsgNode<P> | null = null;
    /** 位于平面后侧的子节点。 */
    public back: CsgNode<P> | null = null;
    /** 与该节点共面的多边形列表。 */
    public polygons: Polygon<P>[] = [];

    /**
     * 创建 BSP 节点；给定多边形时立即构建子树。
     * @param [polygons] 初始多边形列表（可选）。
     * @param [ctx] 共享的构建上下文（提供容差、上限与回调）。
     */
    constructor(polygons?: Polygon<P>[], private readonly ctx?: BuildContext) {
        if (polygons && polygons.length > 0) this.build(polygons);
    }

    /**
     * 原地反转整个 BSP 树（翻转平面、顶点绕序并交换前后子树）。
     */
    public invert(): void {
        const stack: CsgNode<P>[] = [this];
        while (stack.length > 0) {
            const node = stack.pop()!;
            for (const polygon of node.polygons) flipPolygon(polygon);
            if (node.plane) node.plane = flipPlane(node.plane);
            const temp = node.front;
            node.front = node.back;
            node.back = temp;
            if (node.front) stack.push(node.front);
            if (node.back) stack.push(node.back);
        }
    }

    /**
     * 用本 BSP 树裁剪给定多边形集合，返回保留在多边形外侧的部分。
     * @param polygons 待裁剪的多边形。
     * @param epsilon 分类容差。
     * @returns 裁剪后的多边形列表。
     */
    public clipPolygons(polygons: Polygon<P>[], epsilon: number): Polygon<P>[] {
        if (!this.plane) return polygons.slice();
        let front: Polygon<P>[] = [];
        let back: Polygon<P>[] = [];
        for (const polygon of polygons) {
            splitPolygon(this.plane, polygon, front, back, front, back, epsilon);
        }
        if (this.front) front = this.front.clipPolygons(front, epsilon);
        if (this.back) back = this.back.clipPolygons(back, epsilon);
        else back = [];
        return front.concat(back);
    }

    /**
     * 原地用另一棵 BSP 树裁剪本树的所有节点多边形。
     * @param bsp 作为裁剪体的 BSP 树。
     * @param epsilon 分类容差。
     */
    public clipTo(bsp: CsgNode<P>, epsilon: number): void {
        const stack: CsgNode<P>[] = [this];
        let visits = 0;
        while (stack.length > 0) {
            const node = stack.pop()!;
            node.polygons = bsp.clipPolygons(node.polygons, epsilon);
            if (this.ctx && (++visits & 255) === 0) this.ctx.check();
            if (node.front) stack.push(node.front);
            if (node.back) stack.push(node.back);
        }
    }

    /**
     * 收集整棵树中的所有多边形。
     * @returns 树中全部多边形。
     */
    public allPolygons(): Polygon<P>[] {
        const out: Polygon<P>[] = [];
        const stack: CsgNode<P>[] = [this];
        while (stack.length > 0) {
            const node = stack.pop()!;
            for (const polygon of node.polygons) out.push(polygon);
            if (node.front) stack.push(node.front);
            if (node.back) stack.push(node.back);
        }
        return out;
    }

    /**
     * 迭代地把多边形集合插入 BSP 树（含深度与规模保护）。
     * @param polygons 待插入的多边形列表。
     */
    public build(polygons: Polygon<P>[]): void {
        const work: Array<{
            /** 当前待处理的 BSP 节点。 */
            node: CsgNode<P>;
            /** 待插入该节点的多边形列表。 */
            polys: Polygon<P>[];
            /** 当前节点在 BSP 树中的深度。 */
            depth: number
        }> = [{ node: this, polys: polygons, depth: 0 }];
        let visits = 0;
        while (work.length > 0) {
            const { node, polys, depth } = work.pop()!;
            if (polys.length === 0) continue;
            if (this.ctx && (++visits & 255) === 0) this.ctx.check();
            if (depth > 1024) {
                // 病态共面/自交输入的深度保护：剩余多边形直接保留在该节点。
                for (const polygon of polys) node.polygons.push(polygon);
                if (this.ctx) this.ctx.count(node.polygons.length);
                continue;
            }
            if (!node.plane) {
                const pick = polys[Math.floor(polys.length / 2) % polys.length];
                node.plane = { normal: pick.plane.normal, w: pick.plane.w };
            }
            const front: Polygon<P>[] = [];
            const back: Polygon<P>[] = [];
            for (const polygon of polys) {
                splitPolygon(node.plane, polygon, node.polygons, node.polygons, front, back, this.ctx?.epsilon ?? 1e-6);
            }
            if (this.ctx) this.ctx.count(node.polygons.length);
            if (front.length > 0) {
                if (!node.front) node.front = new CsgNode<P>(undefined, this.ctx);
                work.push({ node: node.front, polys: front, depth: depth + 1 });
            }
            if (back.length > 0) {
                if (!node.back) node.back = new CsgNode<P>(undefined, this.ctx);
                work.push({ node: node.back, polys: back, depth: depth + 1 });
            }
        }
    }
}

class BuildContext {
    /** 已计入 BSP 节点的多边形总数（用于安全上限检查）。 */
    public totalPolygons = 0;
    /**
     * 创建构建上下文。
     * @param epsilon 几何比较容差。
     * @param maxPolygons 允许的最大多边形数。
     * @param [onIteration] 周期性检查回调（可选）。
     */
    constructor(public readonly epsilon: number, private readonly maxPolygons: number, private readonly onIteration?: () => void) {}
    /**
     * 累加已计入的多边形数，超过上限时抛错。
     * @param added 本次新增的多边形数量。
     */
    public count(added: number): void {
        this.totalPolygons += added;
        if (this.totalPolygons > this.maxPolygons) {
            throw new Error(`CSG 多边形数量超过安全限制 ${this.maxPolygons}（输入网格过于复杂或病态）。`);
        }
    }
    /**
     * 触发一次周期性回调（若提供）。
     */
    public check(): void {
        this.onIteration?.();
    }
}

/**
 * 对两组带 payload 的三角形执行 CSG 运算。
 * 输出多边形保留其来源三角形 payload（A 侧或 B 侧），可直接回填材质/属性。
 * @param trianglesA A 组三角形。
 * @param trianglesB B 组三角形。
 * @param operation 布尔运算类型。
 * @param [options] 安全上限与迭代回调等选项（可选）。
 */
export function csgOperate<P>(
    trianglesA: CsgTriangleInput<P>[],
    trianglesB: CsgTriangleInput<P>[],
    operation: CsgOperation,
    options: CsgOptions = {}
): {
    /** 输出多边形列表（保留来源 payload）。 */
    polygons: CsgResultPolygon<P>[];
    /** 输入/输出与跳过数量的统计信息。 */
    stats: CsgStats
} {
    const maxPolygons = options.maxPolygons ?? 400000;
    let scale = 1;
    let skipped = 0;
    for (const list of [trianglesA, trianglesB]) {
        for (const tri of list) {
            for (const p of [tri.a, tri.b, tri.c]) {
                if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) {
                    throw new Error("CSG 输入包含非有限坐标。");
                }
                scale = Math.max(scale, Math.abs(p.x), Math.abs(p.y), Math.abs(p.z));
            }
        }
    }
    const epsilon = scale * 1e-6;
    const toPolygons =
        /**
         * 把带 payload 的三角形过滤掉退化项后转换为 BSP 多边形。
         * @param tris 待转换的三角形输入。
         * @returns 转换后的多边形列表。
         */
        (tris: CsgTriangleInput<P>[]): Polygon<P>[] => {
        const out: Polygon<P>[] = [];
        for (const tri of tris) {
            const plane = planeFromPoints(tri.a, tri.b, tri.c, epsilon);
            if (!plane) {
                skipped++;
                continue;
            }
            out.push({ vertices: [tri.a, tri.b, tri.c], plane, prop: tri.prop });
        }
        return out;
    };
    const polysA = toPolygons(trianglesA);
    const polysB = toPolygons(trianglesB);
    const ctx = new BuildContext(epsilon, maxPolygons, options.onIteration);
    const A = new CsgNode<P>(polysA, ctx);
    const B = new CsgNode<P>(polysB, ctx);
    let resultPolys: Polygon<P>[];
    if (polysA.length === 0 || polysB.length === 0) {
        if (operation === "intersect") resultPolys = [];
        else if (operation === "subtract") resultPolys = polysA;
        else resultPolys = [...polysA, ...polysB];
    } else if (operation === "union") {
        A.clipTo(B, epsilon);
        B.clipTo(A, epsilon);
        B.invert();
        B.clipTo(A, epsilon);
        B.invert();
        A.build(B.allPolygons());
        resultPolys = A.allPolygons();
    } else if (operation === "subtract") {
        A.invert();
        A.clipTo(B, epsilon);
        B.clipTo(A, epsilon);
        B.invert();
        B.clipTo(A, epsilon);
        B.invert();
        A.build(B.allPolygons());
        A.invert();
        resultPolys = A.allPolygons();
    } else {
        A.invert();
        B.clipTo(A, epsilon);
        B.invert();
        A.clipTo(B, epsilon);
        B.clipTo(A, epsilon);
        A.build(B.allPolygons());
        A.invert();
        resultPolys = A.allPolygons();
    }
    // 过滤退化/极小多边形并转换为输出。
    const polygons: Array<CsgResultPolygon<P>> = [];
    let outputTriangles = 0;
    let outputVertices = 0;
    const epsArea = epsilon * epsilon * 0.01;
    for (const poly of resultPolys) {
        if (poly.vertices.length < 3) continue;
        let area2 = 0;
        for (let i = 1; i + 1 < poly.vertices.length; i++) {
            const cr = cross(sub(poly.vertices[i], poly.vertices[0]), sub(poly.vertices[i + 1], poly.vertices[0]));
            area2 += length(cr);
        }
        if (area2 <= epsArea) continue;
        polygons.push({ vertices: poly.vertices.map(v => ({ x: v.x, y: v.y, z: v.z })), prop: poly.prop });
        outputTriangles += poly.vertices.length - 2;
        outputVertices += poly.vertices.length;
    }
    return {
        polygons,
        stats: {
            inputPolygonsA: polysA.length,
            inputPolygonsB: polysB.length,
            outputPolygons: polygons.length,
            outputTriangles,
            outputVertices,
            skippedDegenerateInputs: skipped
        }
    };
}

/**
 * 由 CSG 多边形（凸多边形）扇形三角化为三角形索引/顶点列表。
 * @param polygons CSG 输出的凸多边形列表。
 */
export function triangulateCsgPolygons<P>(
    polygons: CsgResultPolygon<P>[]
): {
    /** 三角形顶点坐标的扁平数组（每顶点 x、y、z 三个数）。 */
    positions: number[];
    /** 三角形列表，每个三角形带顶点下标与来源载荷。 */
    triangles: Array<{
        /** 三角形的三个顶点索引。 */
        indices: [number, number, number];
        /** 该三角形的来源载荷。 */
        prop: P
    }>
} {
    const positions: number[] = [];
    const triangles: Array<{
        /** 该三角形的三个顶点索引。 */
        indices: [number, number, number];
        /** 该三角形的来源载荷。 */
        prop: P
    }> = [];
    for (const poly of polygons) {
        const base = positions.length / 3;
        for (const v of poly.vertices) positions.push(v.x, v.y, v.z);
        for (let i = 1; i + 1 < poly.vertices.length; i++) {
            triangles.push({ indices: [base, base + i, base + i + 1], prop: poly.prop });
        }
    }
    return { positions, triangles };
}

/**
 * 计算闭合网格的 signed volume（用于绕序/朝向校验）。
 * @param positions 顶点坐标扁平数组（每顶点 3 个分量）。
 * @param indices 三角形顶点索引（每三个一组）。
 */
export function signedVolumeFromTriangles(
    positions: ArrayLike<number>,
    indices: ArrayLike<number>
): number {
    let volume = 0;
    for (let i = 0; i + 2 < indices.length; i += 3) {
        const ia = indices[i] * 3, ib = indices[i + 1] * 3, ic = indices[i + 2] * 3;
        const ax = positions[ia], ay = positions[ia + 1], az = positions[ia + 2];
        const bx = positions[ib], by = positions[ib + 1], bz = positions[ib + 2];
        const cx = positions[ic], cy = positions[ic + 1], cz = positions[ic + 2];
        volume += (ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)) / 6;
    }
    return volume;
}
