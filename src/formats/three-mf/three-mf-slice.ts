/**
 * 3MF Slice Extension 的 2D 多边形填充三角化。
 *
 * 规则：
 * - 按 3MF Core 的 Positive fill rule（winding number > 0 视为实体内部）处理多环、孔洞、
 *   自交与重叠多边形；可配置 fillRule 为 positive（默认）/nonzero/evenodd。
 * - 无相交的简单多多边形集合（外环 + 孔洞 + 岛屿）使用内置的 earcut（ISC）快速三角化；
 *   自交/重叠/复杂嵌套则使用平面扫描梯形分解（精确按 winding number 求交并输出互不重叠的填充三角形）。
 * - 输出三角形均为 XY 平面逆时针（法线 +Z）。
 */
import earcut from "../../utils/earcut.js";

export interface Point2D {
    /** X 坐标。 */
    x: number;
    /** Y 坐标。 */
    y: number;
}

export interface SliceRing2D {
    /** 闭合轮廓的顶点序列。 */
    points: Point2D[];
    /** 源多边形索引（用于填充三角形归组/材质回填）。 */
    polygonIndex: number;
}

export type SliceFillRule = "positive" | "nonzero" | "evenodd";

export interface SliceFillTriangle {
    /** 填充三角形的三个顶点索引。 */
    indices: [number, number, number];
    /** 填充三角形所属的源 polygon 索引。 */
    polygonIndex: number;
}

export interface SliceFillResult {
    /** 输出三角化使用的共享顶点坐标。 */
    points: Point2D[];
    /** 输出的填充三角形列表。 */
    triangles: SliceFillTriangle[];
    /** 实际使用的三角化方法（earcut 或 arrangement）。 */
    method: "earcut" | "arrangement";
    /** 参与三角化的有效环数量（清理后）。 */
    ringCount: number;
    /** 因退化为点或为空而被跳过的环数量。 */
    skippedDegenerateRingCount: number;
}

interface CleanRing {
    /** 清理后的轮廓顶点。 */
    points: Point2D[];
    /** 来源 polygon 的索引。 */
    polygonIndex: number;
    /** 有向面积（逆时针为正）。 */
    area: number;
    /** 面积符号：正绕序为 1，反之为 -1。 */
    sign: 1 | -1;
    /** 包围盒最小 X。 */
    minX: number;
    /** 包围盒最大 X。 */
    maxX: number;
    /** 包围盒最小 Y。 */
    minY: number;
    /** 包围盒最大 Y。 */
    maxY: number;
}

interface Segment2D {
    /** 线段起点 X。 */
    ax: number;
    /** 线段起点 Y。 */
    ay: number;
    /** 线段终点 X。 */
    bx: number;
    /** 线段终点 Y。 */
    by: number;
    /** 线段包围盒最小 X。 */
    minX: number;
    /** 线段包围盒最大 X。 */
    maxX: number;
    /** 线段包围盒最小 Y。 */
    minY: number;
    /** 线段包围盒最大 Y。 */
    maxY: number;
    /** 线段所属源 polygon 的索引。 */
    polygonIndex: number;
}

const EPS = 1e-9;

/**
 * 用鞋带公式计算多边形环的有向面积。
 * @param points 轮廓顶点序列。
 * @returns 有向面积（逆时针为正）。
 */
function signedArea(points: Point2D[]): number {
    let sum = 0;
    for (let i = 0; i < points.length; i++) {
        const a = points[i];
        const b = points[(i + 1) % points.length];
        sum += a.x * b.y - b.x * a.y;
    }
    return sum * 0.5;
}

/**
 * 清理轮廓：移除非有限点、相邻重复点与重复的闭合首尾；退化环返回 undefined。
 * @param ring 待清理的轮廓。
 * @returns 清理后的环信息，或 undefined。
 */
function cleanRing(ring: SliceRing2D): CleanRing | undefined {
    const pts: Point2D[] = [];
    for (const point of ring.points) {
        if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) continue;
        const prev = pts[pts.length - 1];
        if (prev && Math.abs(prev.x - point.x) <= 1e-12 && Math.abs(prev.y - point.y) <= 1e-12) continue;
        pts.push({ x: point.x, y: point.y });
    }
    while (pts.length > 1) {
        const first = pts[0];
        const last = pts[pts.length - 1];
        if (Math.abs(first.x - last.x) <= 1e-12 && Math.abs(first.y - last.y) <= 1e-12) pts.pop();
        else break;
    }
    if (pts.length < 3) return undefined;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of pts) {
        minX = Math.min(minX, p.x);
        maxX = Math.max(maxX, p.x);
        minY = Math.min(minY, p.y);
        maxY = Math.max(maxY, p.y);
    }
    const area = signedArea(pts);
    const span = Math.max(Math.abs(maxX - minX), Math.abs(maxY - minY));
    // 注意：自交多边形（如对称蝴蝶结）净有向面积可能为 0，但仍可能有正 winding 的填充区域，
    // 因此不能仅按面积丢弃；仅丢弃所有点重合/退化为点的环。
    if (span <= 1e-12) return undefined;
    return { points: pts, polygonIndex: ring.polygonIndex, area, sign: area > 0 ? 1 : -1, minX, maxX, minY, maxY };
}

/**
 * 用 winding number 判断点是否在环内（非零即在内）。
 * @param px 测试点 X 坐标。
 * @param py 测试点 Y 坐标。
 * @param ring 待测试的环。
 * @returns 点在环内时返回 true。
 */
function pointInRing(px: number, py: number, ring: CleanRing): boolean {
    let winding = 0;
    const pts = ring.points;
    for (let i = 0; i < pts.length; i++) {
        const a = pts[i];
        const b = pts[(i + 1) % pts.length];
        if (a.y <= py) {
            if (b.y > py && (b.x - a.x) * (py - a.y) - (px - a.x) * (b.y - a.y) > 0) winding++;
        } else if (b.y <= py && (b.x - a.x) * (py - a.y) - (px - a.x) * (b.y - a.y) < 0) {
            winding--;
        }
    }
    return winding !== 0;
}

interface SegHit {
    /** 交点在第一条线段上的参数（0 为起点，1 为终点）。 */
    t: number;
    /** 交点在第二条线段上的参数。 */
    u: number;
    /** 交点坐标。 */
    point: Point2D;
    /** 关系类型：相交或端点接触。 */
    kind: "cross" | "touch";
}

/**
 * 计算三点有向面积（二维叉积），用于判断方向与共线。
 * @param ax 点 A 的 X 坐标。
 * @param ay 点 A 的 Y 坐标。
 * @param bx 点 B 的 X 坐标。
 * @param by 点 B 的 Y 坐标。
 * @param cx 点 C 的 X 坐标。
 * @param cy 点 C 的 Y 坐标。
 * @returns 三点构成的二维叉积值。
 */
function orient2D(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
    return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

/**
 * 判断两条线段的相交、共线或无交关系，并给出交点参数。
 * @param a 第一条线段。
 * @param b 第二条线段。
 * @param eps 几何容差。
 * @returns 关系类型与交点参数列表。
 */
function segmentRelationships(a: Segment2D, b: Segment2D, eps: number): {
    /** 两条线段的关系：不相交、交叉或共线。 */
    kind: "none" | "cross" | "collinear";
    /** 交点列表（非共线且相交时最多一个）。 */
    hits: Array<{
        /** 交点在 a 线段上的参数。 */
        t: number;
        /** 交点在 b 线段上的参数。 */
        u: number;
        /** 交点坐标。 */
        point: Point2D
    }>
} {
    const dax = a.bx - a.ax, day = a.by - a.ay;
    const dbx = b.bx - b.ax, dby = b.by - b.ay;
    const denom = dax * dby - day * dbx;
    const scale = Math.max(1, Math.hypot(dax, day), Math.hypot(dbx, dby));
    const hits: Array<{
        /** 交点在 a 上的参数。 */
        t: number;
        /** 交点在 b 上的参数。 */
        u: number;
        /** 交点坐标。 */
        point: Point2D
    }> = [];
    if (Math.abs(denom) <= 1e-12 * scale * scale) {
        // 平行：检查是否共线且投影区间重叠。
        const cross = orient2D(a.ax, a.ay, a.bx, a.by, b.ax, b.ay);
        if (Math.abs(cross) > eps * scale * 4) return { kind: "none", hits };
        const len2 = dax * dax + day * day;
        if (len2 <= 0) return { kind: "none", hits };
        const proj =
            /**
             * 把点投影到线段 a 的参数坐标（0..1 对应起终点，可越界）。
             * @param x 点的 X 坐标。
             * @param y 点的 Y 坐标。
             * @returns 参数值（可为负或大于 1）。
             */
            (x: number, y: number): number => ((x - a.ax) * dax + (y - a.ay) * day) / len2;
        const tb1 = proj(b.ax, b.ay);
        const tb2 = proj(b.bx, b.by);
        const lo = Math.min(tb1, tb2);
        const hi = Math.max(tb1, tb2);
        if (hi < -1e-9 || lo > 1 + 1e-9) return { kind: "none", hits };
        // 共线重叠（含端点接触）：作为交叉处理，交由扫描线按 winding 计算。
        return { kind: "collinear", hits };
    }
    const t = ((b.ax - a.ax) * dby - (b.ay - a.ay) * dbx) / denom;
    const u = ((b.ax - a.ax) * day - (b.ay - a.ay) * dax) / denom;
    const tol = 1e-9;
    if (t < -tol || t > 1 + tol || u < -tol || u > 1 + tol) return { kind: "none", hits };
    const tc = Math.max(0, Math.min(1, t));
    const uc = Math.max(0, Math.min(1, u));
    hits.push({
        t: tc,
        u: uc,
        point: { x: a.ax + dax * tc, y: a.ay + day * tc }
    });
    return { kind: "cross", hits };
}

/**
 * 判断两条线段是否在非端点处真正相交（共线时要求投影重叠有长度）。
 * @param a 第一条线段。
 * @param b 第二条线段。
 * @param eps 几何容差。
 * @returns 真正相交时返回 true。
 */
function segIntersectOpen(a: Segment2D, b: Segment2D, eps: number): boolean {
    const rel = segmentRelationships(a, b, eps);
    if (rel.kind === "collinear") {
        // 共线：若投影有重叠（非仅端点）则视为相交。
        const dax = a.bx - a.ax, day = a.by - a.ay;
        const len2 = dax * dax + day * day;
        if (len2 <= 0) return false;
        const proj =
            /**
             * 把点投影到线段 a 的参数坐标（0..1 对应起终点，可越界）。
             * @param x 点的 X 坐标。
             * @param y 点的 Y 坐标。
             * @returns 参数值（可为负或大于 1）。
             */
            (x: number, y: number): number => ((x - a.ax) * dax + (y - a.ay) * day) / len2;
        const tb1 = proj(b.ax, b.ay);
        const tb2 = proj(b.bx, b.by);
        const lo = Math.max(0, Math.min(tb1, tb2));
        const hi = Math.min(1, Math.max(tb1, tb2));
        return hi - lo > 1e-9;
    }
    if (rel.kind !== "cross" || rel.hits.length === 0) return false;
    const { t, u } = rel.hits[0];
    const da = Math.hypot(a.bx - a.ax, a.by - a.ay);
    const db = Math.hypot(b.bx - b.ax, b.by - b.ay);
    const ta = Math.min(t, 1 - t) * da;
    const ub = Math.min(u, 1 - u) * db;
    return ta > eps * 4 && ub > eps * 4;
}

/**
 * 检查环是否为简单多边形（无自交、无重复的非相邻顶点）。
 * @param ring 待检查的环。
 * @param eps 几何容差。
 * @returns 简单环返回 true。
 */
function ringIsSimple(ring: CleanRing, eps: number): boolean {
    const pts = ring.points;
    const n = pts.length;
    const segs: Segment2D[] = [];
    for (let i = 0; i < n; i++) {
        const a = pts[i], b = pts[(i + 1) % n];
        segs.push({
            ax: a.x, ay: a.y, bx: b.x, by: b.y,
            minX: Math.min(a.x, b.x), maxX: Math.max(a.x, b.x),
            minY: Math.min(a.y, b.y), maxY: Math.max(a.y, b.y),
            polygonIndex: ring.polygonIndex
        });
    }
    for (let i = 0; i < n; i++) {
        for (let j = i + 1; j < n; j++) {
            if (j === i || j === (i + 1) % n || i === (j + 1) % n) continue;
            const a = segs[i], b = segs[j];
            if (a.maxX < b.minX - eps || b.maxX < a.minX - eps || a.maxY < b.minY - eps || b.maxY < a.minY - eps) continue;
            if (segIntersectOpen(a, b, eps)) return false;
            // 非相邻顶点重复也视为非简单。
            const da = Math.min(Math.hypot(a.bx - b.ax, a.by - b.ay), Math.hypot(a.bx - b.bx, a.by - b.by));
            if (!((j === i + 1) || (i === 0 && j === n - 1)) && da <= eps) return false;
        }
    }
    return true;
}

/**
 * 判断两个环是否相交或接触（含共线重叠与端点落在段内）。
 * @param a 第一个环。
 * @param b 第二个环。
 * @param eps 几何容差。
 * @returns 存在接触或相交时返回 true。
 */
function ringsIntersect(a: CleanRing, b: CleanRing, eps: number): boolean {
    if (a.maxX < b.minX - eps || b.maxX < a.minX - eps || a.maxY < b.minY - eps || b.maxY < a.minY - eps) return false;
    const na = a.points.length, nb = b.points.length;
    for (let i = 0; i < na; i++) {
        const a0 = a.points[i], a1 = a.points[(i + 1) % na];
        const sa: Segment2D = {
            ax: a0.x, ay: a0.y, bx: a1.x, by: a1.y,
            minX: Math.min(a0.x, a1.x), maxX: Math.max(a0.x, a1.x),
            minY: Math.min(a0.y, a1.y), maxY: Math.max(a0.y, a1.y),
            polygonIndex: a.polygonIndex
        };
        for (let j = 0; j < nb; j++) {
            const b0 = b.points[j], b1 = b.points[(j + 1) % nb];
            const sb: Segment2D = {
                ax: b0.x, ay: b0.y, bx: b1.x, by: b1.y,
                minX: Math.min(b0.x, b1.x), maxX: Math.max(b0.x, b1.x),
                minY: Math.min(b0.y, b1.y), maxY: Math.max(b0.y, b1.y),
                polygonIndex: b.polygonIndex
            };
            if (sa.maxX < sb.minX - eps || sb.maxX < sa.minX - eps || sa.maxY < sb.minY - eps || sb.maxY < sa.minY - eps) continue;
            const rel = segmentRelationships(sa, sb, eps);
            if (rel.kind === "cross") return true;
            if (rel.kind === "collinear") {
                // 共线则检测是否有接触（端点落在段内）。
                if (segIntersectOpen(sa, sb, eps)) return true;
                const dax = sa.bx - sa.ax, day = sa.by - sa.ay;
                const len2 = dax * dax + day * day;
                if (len2 > 0) {
                    const proj =
                        /**
                         * 把点投影到线段 sa 的参数坐标（0..1 对应起终点，可越界）。
                         * @param x 点的 X 坐标。
                         * @param y 点的 Y 坐标。
                         * @returns 参数值（可为负或大于 1）。
                         */
                        (x: number, y: number): number => ((x - sa.ax) * dax + (y - sa.ay) * day) / len2;
                    for (const t of [proj(sb.ax, sb.ay), proj(sb.bx, sb.by)]) {
                        if (t > -1e-9 && t < 1 + 1e-9) return true;
                    }
                }
            }
        }
    }
    return false;
}

/**
 * 创建按量化坐标去重顶点的焊点器。
 * @returns 包含共享顶点数组与 add 方法的对象。
 */
function makePointWelder(): {
    /** 去重后的顶点数组，下标即焊接后的点编号。 */
    points: Point2D[];
    /**
     * 把坐标加入焊接点集合并返回索引（已存在时复用）。
     * @param x 点的 X 坐标。
     * @param y 点的 Y 坐标。
     * @returns 该点在 points 中的索引。
     */
    add(x: number, y: number): number
} {
    const points: Point2D[] = [];
    const map = new Map<string, number>();
    return {
        points,
        /**
         * 把坐标加入焊接点集合并返回索引（按 1e-7 量化去重）。
         * @param x 点的 X 坐标。
         * @param y 点的 Y 坐标。
         * @returns 该点在 points 中的索引。
         */
        add(x: number, y: number): number {
            const key = `${Math.round(x * 1e7)},${Math.round(y * 1e7)}`;
            const existing = map.get(key);
            if (existing !== undefined) return existing;
            const index = points.length;
            points.push({ x, y });
            map.set(key, index);
            return index;
        }
    };
}

/**
 * 按逆时针绕序输出一个非退化填充三角形。
 * @param points 共享顶点数组。
 * @param triangles 输出三角形列表。
 * @param a 第一个顶点索引。
 * @param b 第二个顶点索引。
 * @param c 第三个顶点索引。
 * @param polygonIndex 所属源 polygon 索引。
 */
function emitTriangle(points: Point2D[], triangles: SliceFillTriangle[], a: number, b: number, c: number, polygonIndex: number): void {
    if (a === b || b === c || a === c) return;
    const pa = points[a], pb = points[b], pc = points[c];
    const area2 = (pb.x - pa.x) * (pc.y - pa.y) - (pb.y - pa.y) * (pc.x - pa.x);
    if (Math.abs(area2) <= 1e-14) return;
    if (area2 < 0) triangles.push({ indices: [a, c, b], polygonIndex });
    else triangles.push({ indices: [a, b, c], polygonIndex });
}

interface SimpleNesting {
    /** 每个外环及其直接孔洞。 */
    outers: Array<{
        /** 外环。 */
        ring: CleanRing;
        /** 该外环内的孔洞环列表。 */
        holes: CleanRing[]
    }>;
}

/**
 * 对互不相交的环集合按包含关系分类出外环与孔洞；结构超出 earcut 能力时返回 undefined。
 * @param rings 清理后的环列表。
 * @param eps 几何容差。
 * @returns 简单嵌套结构，或 undefined。
 */
function classifySimpleNesting(rings: CleanRing[], eps: number): SimpleNesting | undefined {
    const n = rings.length;
    const parent = new Int32Array(n).fill(-1);
    for (let i = 0; i < n; i++) {
        const probe = rings[i].points[0];
        let best = -1;
        let bestArea = Infinity;
        for (let j = 0; j < n; j++) {
            if (i === j) continue;
            if (Math.abs(rings[j].area) <= Math.abs(rings[i].area)) continue;
            if (probe.x < rings[j].minX - eps || probe.x > rings[j].maxX + eps ||
                probe.y < rings[j].minY - eps || probe.y > rings[j].maxY + eps) continue;
            if (!pointInRing(probe.x, probe.y, rings[j])) continue;
            const area = Math.abs(rings[j].area);
            if (area < bestArea) {
                bestArea = area;
                best = j;
            }
        }
        parent[i] = best;
    }
    const windingBefore = new Int32Array(n);
    const classify =
        /**
         * 计算某环所有祖先环的带符号绕数之和（即进入该环之前的 winding）。
         * @param i 待计算的环下标。
         * @returns 该环之前的 winding number。
         */
        (i: number): number => {
        if (parent[i] < 0) return 0;
        let w = 0;
        let cur = parent[i];
        while (cur >= 0) {
            w += rings[cur].sign;
            cur = parent[cur];
        }
        return w;
    };
    const outerByRing = new Map<number, {
        /** 外环。 */
        ring: CleanRing;
        /** 该外环对应的孔洞列表。 */
        holes: CleanRing[]
    }>();
    for (let i = 0; i < n; i++) {
        const before = classify(i);
        windingBefore[i] = before;
        const inside = before + rings[i].sign;
        if (rings[i].sign === 1 && before === 0 && inside === 1) {
            outerByRing.set(i, { ring: rings[i], holes: [] });
        } else if (rings[i].sign === -1 && before === 1 && inside === 0) {
            // 孔洞必须归属于直接父外环。
            const parentOuter = outerByRing.get(parent[i]);
            if (!parentOuter) return undefined;
            parentOuter.holes.push(rings[i]);
        } else {
            // 冗余边界 / 负向区域 / 更深嵌套 → 使用通用 arrangement。
            return undefined;
        }
    }
    return { outers: [...outerByRing.values()] };
}

/**
 * 使用 earcut 对外环及其孔洞做快速三角化，结果写入共享三角形列表。
 * @param rings 清理后的环（提供 polygonIndex 映射）。
 * @param nesting 外环/孔洞嵌套分类。
 * @param welder 共享点焊接器。
 * @param triangles 输出三角形列表。
 */
function triangulateSimple(rings: CleanRing[], nesting: SimpleNesting, welder: ReturnType<typeof makePointWelder>, triangles: SliceFillTriangle[]): void {
    for (const { ring, holes } of nesting.outers) {
        const coords: number[] = [];
        const indexMap: number[] = [];
        const pushRing =
            /**
             * 把环的顶点加入 earcut 坐标数组并记录焊接后的索引。
             * @param r 待追加的环。
             */
            (r: CleanRing): void => {
            for (const p of r.points) {
                coords.push(p.x, p.y);
                indexMap.push(welder.add(p.x, p.y));
            }
        };
        pushRing(ring);
        const holeIndices: number[] = [];
        for (const hole of holes) {
            holeIndices.push(indexMap.length);
            pushRing(hole);
        }
        const tris = earcut(coords, holeIndices, 2) as number[];
        for (let i = 0; i + 2 < tris.length; i += 3) {
            emitTriangle(welder.points, triangles, indexMap[tris[i]], indexMap[tris[i + 1]], indexMap[tris[i + 2]], ring.polygonIndex);
        }
    }
}

interface SubSegment {
    /** 子线段起点 X。 */
    ax: number;
    /** 子线段起点 Y。 */
    ay: number;
    /** 子线段终点 X。 */
    bx: number;
    /** 子线段终点 Y。 */
    by: number;
    /** 子线段来源 polygon 的索引。 */
    polygonIndex: number;
}

/**
 * 用平面扫描求交并按填充规则生成互不重叠的填充三角形（处理自交与重叠）。
 * @param rings 清理后的环列表。
 * @param welder 共享点焊接器。
 * @param triangles 输出三角形列表。
 * @param fillRule 填充规则。
 */
function arrangementTriangulate(rings: CleanRing[], welder: ReturnType<typeof makePointWelder>, triangles: SliceFillTriangle[], fillRule: SliceFillRule): void {
    let scale = 1;
    for (const ring of rings) {
        for (const p of ring.points) scale = Math.max(scale, Math.abs(p.x), Math.abs(p.y));
    }
    const eps = scale * 1e-9;
    const segments: Segment2D[] = [];
    for (const ring of rings) {
        const pts = ring.points;
        for (let i = 0; i < pts.length; i++) {
            const a = pts[i], b = pts[(i + 1) % pts.length];
            if (Math.hypot(b.x - a.x, b.y - a.y) <= eps) continue;
            segments.push({
                ax: a.x, ay: a.y, bx: b.x, by: b.y,
                minX: Math.min(a.x, b.x), maxX: Math.max(a.x, b.x),
                minY: Math.min(a.y, b.y), maxY: Math.max(a.y, b.y),
                polygonIndex: ring.polygonIndex
            });
        }
    }
    const splitParams: number[][] = segments.map(() => [0, 1]);
    // 按 x 扫描的候选对求交，收集分割参数。
    const order = segments.map((_, i) => i).sort((i, j) => segments[i].minX - segments[j].minX);
    const active: number[] = [];
    for (const idx of order) {
        const s = segments[idx];
        for (let a = active.length - 1; a >= 0; a--) {
            if (segments[active[a]].maxX < s.minX - eps) active.splice(a, 1);
        }
        for (const otherIdx of active) {
            const o = segments[otherIdx];
            if (o.maxX < s.minX - eps || o.minY > s.maxY + eps || s.minY > o.maxY + eps) continue;
            const rel = segmentRelationships(s, o, eps);
            if (rel.kind === "cross" && rel.hits.length > 0) {
                const hit = rel.hits[0];
                if (hit.t > 1e-10 && hit.t < 1 - 1e-10) splitParams[idx].push(hit.t);
                if (hit.u > 1e-10 && hit.u < 1 - 1e-10) splitParams[otherIdx].push(hit.u);
            } else if (rel.kind === "collinear") {
                // 把另一线段端点在本线段上的投影加入分割参数。
                const add =
                    /**
                     * 把另一线段端点投影到目标线段并记录内部分割参数。
                     * @param targetIdx 接收分割参数的目标线段下标。
                     * @param from 端点所在的来源线段。
                     * @param x 端点 X 坐标。
                     * @param y 端点 Y 坐标。
                     */
                    (targetIdx: number, from: Segment2D, x: number, y: number): void => {
                    const t = segments[targetIdx];
                    const dx = t.bx - t.ax, dy = t.by - t.ay;
                    const len2 = dx * dx + dy * dy;
                    if (len2 <= eps * eps) return;
                    const tt = ((x - t.ax) * dx + (y - t.ay) * dy) / len2;
                    if (tt > 1e-10 && tt < 1 - 1e-10) splitParams[targetIdx].push(tt);
                };
                add(idx, o, o.ax, o.ay);
                add(idx, o, o.bx, o.by);
                add(otherIdx, s, s.ax, s.ay);
                add(otherIdx, s, s.bx, s.by);
            }
        }
        active.push(idx);
    }
    const subSegments: SubSegment[] = [];
    for (let i = 0; i < segments.length; i++) {
        const s = segments[i];
        const params = splitParams[i].sort((a, b) => a - b);
        const unique: number[] = [];
        for (const t of params) {
            if (unique.length === 0 || Math.abs(t - unique[unique.length - 1]) > 1e-9) unique.push(t);
        }
        const dx = s.bx - s.ax, dy = s.by - s.ay;
        for (let k = 0; k + 1 < unique.length; k++) {
            const t0 = unique[k], t1 = unique[k + 1];
            if ((t1 - t0) * Math.hypot(dx, dy) <= eps) continue;
            subSegments.push({
                ax: s.ax + dx * t0, ay: s.ay + dy * t0,
                bx: s.ax + dx * t1, by: s.ay + dy * t1,
                polygonIndex: s.polygonIndex
            });
        }
    }
    // 收集 x 事件。
    const rawXs: number[] = [];
    for (const s of subSegments) {
        rawXs.push(s.ax, s.bx);
    }
    rawXs.sort((a, b) => a - b);
    const xs: number[] = [];
    for (const x of rawXs) {
        if (xs.length === 0 || Math.abs(x - xs[xs.length - 1]) > eps) xs.push(x);
    }
    const crossings: Array<{
        /** 扫描线与该边的交点 Y。 */
        y: number;
        /** 跨越该边时的 winding 增量（+1 或 -1，取决于线段方向）。 */
        delta: number;
        /** 产生该交点的子线段。 */
        seg: SubSegment
    }> = [];
    for (let xi = 0; xi + 1 < xs.length; xi++) {
        const x0 = xs[xi], x1 = xs[xi + 1];
        if (x1 - x0 <= eps) continue;
        const midX = (x0 + x1) * 0.5;
        crossings.length = 0;
        for (const s of subSegments) {
            const minX = Math.min(s.ax, s.bx), maxX = Math.max(s.ax, s.bx);
            if (minX > x0 + eps || maxX < x1 - eps) continue;
            if (Math.abs(s.bx - s.ax) <= eps) continue;
            const t = (midX - s.ax) / (s.bx - s.ax);
            const y = s.ay + (s.by - s.ay) * t;
            crossings.push({ y, delta: s.bx > s.ax ? 1 : -1, seg: s });
        }
        crossings.sort((a, b) => a.y - b.y);
        let winding = 0;
        let activePolygon = -1;
        for (let k = 0; k + 1 < crossings.length; k++) {
            const lower = crossings[k];
            winding += lower.delta;
            const filled = fillRule === "positive" ? winding > 0 : fillRule === "nonzero" ? winding !== 0 : (winding & 1) !== 0;
            if (filled && activePolygon < 0) activePolygon = lower.seg.polygonIndex;
            if (!filled) activePolygon = -1;
            if (!filled || activePolygon < 0) continue;
            const upper = crossings[k + 1];
            if (upper.y - lower.y <= eps) continue;
            const yAt =
                /**
                 * 求子线段在指定 x 处的 y 值（竖直线段返回起点 y）。
                 * @param s 待求值的子线段。
                 * @param x 横坐标。
                 * @returns 线段在该 x 处的 y 值。
                 */
                (s: SubSegment, x: number): number => {
                if (Math.abs(s.bx - s.ax) <= eps) return s.ay;
                return s.ay + (s.by - s.ay) * ((x - s.ax) / (s.bx - s.ax));
            };
            const low0 = yAt(lower.seg, x0), low1 = yAt(lower.seg, x1);
            const high0 = yAt(upper.seg, x0), high1 = yAt(upper.seg, x1);
            if (high0 - low0 <= eps && high1 - low1 <= eps) continue;
            const i0 = welder.add(x0, low0);
            const i1 = welder.add(x1, low1);
            const i2 = welder.add(x1, high1);
            const i3 = welder.add(x0, high0);
            emitTriangle(welder.points, triangles, i0, i1, i2, activePolygon);
            emitTriangle(welder.points, triangles, i0, i2, i3, activePolygon);
        }
    }
}

/**
 * 对一组闭合切片轮廓执行填充三角化。
 * @param rings 每个 polygon 的闭合轮廓点（不要求重复首点；由调用方保证按 segment 顺序闭合）。
 * @param [options] 三角化选项：填充规则与后端偏好。
 */
export function triangulateSliceRings(
    rings: SliceRing2D[],
    options: {
        /** 填充规则（缺省为 positive：winding number > 0 视为内部）。 */
        fillRule?: SliceFillRule;
        /** 三角化方法偏好（auto 时自动选择 earcut 或 arrangement）。 */
        method?: "auto" | "earcut" | "arrangement"
    } = {}
): SliceFillResult {
    const fillRule = options.fillRule ?? "positive";
    const methodPreference = options.method ?? "auto";
    const cleaned: CleanRing[] = [];
    let skipped = 0;
    for (const ring of rings) {
        const clean = cleanRing(ring);
        if (!clean) {
            skipped++;
            continue;
        }
        cleaned.push(clean);
    }
    const welder = makePointWelder();
    const triangles: SliceFillTriangle[] = [];
    if (cleaned.length === 0) {
        return { points: [], triangles: [], method: "earcut", ringCount: 0, skippedDegenerateRingCount: skipped };
    }
    if (methodPreference !== "arrangement" && fillRule === "positive") {
        let scale = 1;
        for (const ring of cleaned) for (const p of ring.points) scale = Math.max(scale, Math.abs(p.x), Math.abs(p.y));
        const eps = scale * 1e-9;
        const edgeCount = cleaned.reduce((sum, ring) => sum + ring.points.length, 0);
        let simple = edgeCount <= 4000;
        if (simple) {
            for (const ring of cleaned) {
                if (!ringIsSimple(ring, eps)) {
                    simple = false;
                    break;
                }
            }
        }
        if (simple) {
            // 环之间可能相交，但此时不能使用 earcut；到下面检测。
            for (let i = 0; i < cleaned.length && simple; i++) {
                for (let j = i + 1; j < cleaned.length && simple; j++) {
                    if (ringsIntersect(cleaned[i], cleaned[j], eps)) simple = false;
                }
            }
        }
        if (simple) {
            const nesting = classifySimpleNesting(cleaned, eps);
            if (nesting) {
                triangulateSimple(cleaned, nesting, welder, triangles);
                return { points: welder.points, triangles, method: "earcut", ringCount: cleaned.length, skippedDegenerateRingCount: skipped };
            }
        }
    }
    arrangementTriangulate(cleaned, welder, triangles, fillRule);
    return { points: welder.points, triangles, method: "arrangement", ringCount: cleaned.length, skippedDegenerateRingCount: skipped };
}
