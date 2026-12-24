/**
 * 二维多边形自相交检测与平面布置（arrangement）修复。
 *
 * 在所有交叉/接触线段的交点处切分线段，构建平面图，提取有界面，
 * 并按输入环的非零环绕规则保留填充区域。结果为一个或多个简单
 * 逆时针多边形，适合 earcut 或曲面参数域三角化。
 */
import type { Vec2 } from "./curves.js";

/**
 * 计算二维多边形的有向面积（逆时针绕序为正）。
 * @param points 二维多边形顶点序列。
 */
export function signedArea2D(points: readonly Vec2[]): number {
    let sum = 0;
    const n = points.length;
    for (let i = 0; i < n; i++) {
        const a = points[i];
        const b = points[(i + 1) % n];
        sum += a[0] * b[1] - b[0] * a[1];
    }
    return sum * 0.5;
}

/**
 * 用绕数法判断点相对多边形的包含关系：返回 0 表示在边界上，非零绕数表示内部。
 * @param point 待判断的二维点。
 * @param polygon 多边形顶点序列。
 * @param epsilon 边界判定的几何容差。
 */
export function pointInPolygonWinding(point: Vec2, polygon: readonly Vec2[], epsilon = 1e-12): number {
    let winding = 0;
    const n = polygon.length;
    for (let i = 0; i < n; i++) {
        const a = polygon[i];
        const b = polygon[(i + 1) % n];
        const ay = a[1] - point[1];
        const by = b[1] - point[1];
        const cross = (a[0] - point[0]) * by - (b[0] - point[0]) * ay;
        if (Math.abs(ay) <= epsilon && Math.abs(cross) <= epsilon &&
            point[0] >= Math.min(a[0], b[0]) - epsilon && point[0] <= Math.max(a[0], b[0]) + epsilon) {
            return 0; // 位于边界上
        }
        if (ay <= 0) {
            if (by > 0 && cross > epsilon) winding++;
        } else {
            if (by <= 0 && cross < -epsilon) winding--;
        }
    }
    return winding;
}

/**
 * 清理二维环：丢弃非有限点、相邻重复点以及与首点重合的尾点。
 * @param points 输入的二维环。
 * @param eps 判定点重合的距离容差。
 */
function clean(points: readonly Vec2[], eps: number): Vec2[] {
    const out: Vec2[] = [];
    for (const p of points) {
        if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
        const prev = out[out.length - 1];
        if (prev && Math.hypot(p[0] - prev[0], p[1] - prev[1]) <= eps) continue;
        out.push([p[0], p[1]]);
    }
    while (out.length > 1) {
        const a = out[0], b = out[out.length - 1];
        if (Math.hypot(a[0] - b[0], a[1] - b[1]) <= eps) out.pop();
        else break;
    }
    return out;
}

/**
 * 计算二维点集包围盒的最长边，作为相对容差的尺度基准；无有效点时返回 1。
 * @param points 输入点集。
 */
function polygonExtent(points: readonly Vec2[]): number {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of points) {
        minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]);
        minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]);
    }
    return Number.isFinite(minX) ? Math.max(maxX - minX, maxY - minY, 1e-12) : 1;
}

interface SplitPoint { 
    /** 交点在所属线段参数区间 [0, 1] 内的参数值。 */
    t: number; 
    /** 分割点的二维坐标。 */
    p: Vec2; }

/**
 * 求两条线段的相交/接触情况，并在交点位于线段内部时记录分割参数与坐标；返回是否需要把任一线段拆出内部交点。
 * @param a 第一条线段的起点。
 * @param b 第一条线段的终点。
 * @param c 第二条线段的起点。
 * @param d 第二条线段的终点。
 * @param eps 几何容差。
 * @param outA 第一条线段内部交点的输出列表（以参数 t 表示）。
 * @param outB 第二条线段内部交点的输出列表（以参数 t 表示）。
 */
function segmentsIntersectSplits(
    a: Vec2, b: Vec2, c: Vec2, d: Vec2,
    eps: number, outA: SplitPoint[], outB: SplitPoint[]
): boolean {
    const rx = b[0] - a[0], ry = b[1] - a[1];
    const sx = d[0] - c[0], sy = d[1] - c[1];
    const rLen = Math.hypot(rx, ry);
    const sLen = Math.hypot(sx, sy);
    if (!(rLen > eps) || !(sLen > eps)) return false;
    const denom = rx * sy - ry * sx;
    const qpx = c[0] - a[0], qpy = c[1] - a[1];
    const collinearTol = eps * Math.max(rLen, sLen, 1);
    if (Math.abs(denom) > eps * rLen * sLen) {
        const t = (qpx * sy - qpy * sx) / denom;
        const u = (qpx * ry - qpy * rx) / denom;
        const tTol = eps / rLen;
        const uTol = eps / sLen;
        if (t < -tTol || t > 1 + tTol || u < -uTol || u > 1 + uTol) return false;
        const tc = Math.min(1, Math.max(0, t));
        const uc = Math.min(1, Math.max(0, u));
        const p: Vec2 = [a[0] + rx * tc, a[1] + ry * tc];
        let touched = false;
        if (tc > tTol && tc < 1 - tTol) { outA.push({ t: tc, p }); touched = true; }
        if (uc > uTol && uc < 1 - uTol) { outB.push({ t: uc, p }); touched = true; }
        // 端点落在线段内部时仍需拆分被接触的那条线段。
        if (tc <= tTol) {
            const distC = Math.hypot(c[0] - a[0], c[1] - a[1]);
            if (distC <= eps) { /* 公共端点；此处无需再拆分线段内部 */ }
        }
        return touched;
    }
    // 平行情形：检查共线性。
    const cross = Math.abs(qpx * ry - qpy * rx);
    if (cross > collinearTol) return false;
    // 将两条线段的端点分别投影到对方线段上。
    const rLen2 = rx * rx + ry * ry;
    const sLen2 = sx * sx + sy * sy;
    let touched = false;
    for (const p of [c, d]) {
        const t = ((p[0] - a[0]) * rx + (p[1] - a[1]) * ry) / rLen2;
        const tol = eps / rLen;
        if (t > tol && t < 1 - tol) {
            const q: Vec2 = [a[0] + rx * t, a[1] + ry * t];
            if (Math.hypot(q[0] - p[0], q[1] - p[1]) <= eps * 4) { outA.push({ t, p: q }); touched = true; }
        }
    }
    for (const p of [a, b]) {
        const u = ((p[0] - c[0]) * sx + (p[1] - c[1]) * sy) / sLen2;
        const tol = eps / sLen;
        if (u > tol && u < 1 - tol) {
            const q: Vec2 = [c[0] + sx * u, c[1] + sy * u];
            if (Math.hypot(q[0] - p[0], q[1] - p[1]) <= eps * 4) { outB.push({ t: u, p: q }); touched = true; }
        }
    }
    return touched;
}

/**
 * 为面环求一个尽量位于内部且远离边界的探测点：优先取质心，其次取相邻三顶点构成的三角形重心，必要时作微小偏移。
 * @param face 面环的顶点列表。
 * @param extent 面域的几何尺度，用于按比例计算偏移量。
 */
function faceInteriorPoint(face: Vec2[], extent: number): Vec2 {
    let cx = 0, cy = 0;
    for (const p of face) { cx += p[0]; cy += p[1]; }
    cx /= face.length; cy /= face.length;
    // 为避免点落在边界上或边界附近，同时尝试相邻三个顶点所成三角形的重心
    // （对凸角三角形而言该重心必定在内部）。
    const candidates: Vec2[] = [[cx, cy]];
    for (let i = 0; i < face.length; i++) {
        const a = face[(i - 1 + face.length) % face.length];
        const b = face[i];
        const c = face[(i + 1) % face.length];
        candidates.push([(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3]);
        if (candidates.length > 8) break;
    }
    const probe = extent * 1e-7;
    for (const p of candidates) {
        const shifted: Vec2 = [p[0] + probe * 0.731, p[1] + probe * 0.413];
        // 明显位于内部时优先使用未偏移的候选点。
        if (!candidates.some(q => q !== p && Math.hypot(q[0] - p[0], q[1] - p[1]) < probe)) return p;
        return shifted;
    }
    return [cx, cy];
}

/**
 * 将自相交多边形分解为零个或多个逆时针简单多边形，其并集等于输入按非零环绕规则填充的区域；已是简单环或退化环时原样返回。
 * @param pointsInput 输入多边形顶点。
 * @param epsilon 可选几何容差，缺省按包围盒尺度取 1e-9。
 */
export function repairPolygonSelfIntersections(pointsInput: readonly Vec2[], epsilon?: number): Vec2[][] {
    const extent = polygonExtent(pointsInput);
    const eps = epsilon ?? extent * 1e-9;
    const points = clean(pointsInput, eps);
    if (points.length < 3) return [];
    if (points.length > 4096) return [points]; // 极端情况防护；调用方仍会尝试 earcut。
    const n = points.length;
    const splits: SplitPoint[][] = points.map((p, i) => {
        const q = points[(i + 1) % n];
        return [{ t: 0, p: [p[0], p[1]] }, { t: 1, p: [q[0], q[1]] }];
    });
    let intersectionFound = false;
    for (let i = 0; i < n; i++) {
        const a = points[i], b = points[(i + 1) % n];
        const abMinX = Math.min(a[0], b[0]) - eps, abMaxX = Math.max(a[0], b[0]) + eps;
        const abMinY = Math.min(a[1], b[1]) - eps, abMaxY = Math.max(a[1], b[1]) + eps;
        for (let j = i + 1; j < n; j++) {
            if (j === i + 1 || (i === 0 && j === n - 1)) continue;
            const c = points[j], d = points[(j + 1) % n];
            if (Math.max(c[0], d[0]) < abMinX || Math.min(c[0], d[0]) > abMaxX ||
                Math.max(c[1], d[1]) < abMinY || Math.min(c[1], d[1]) > abMaxY) continue;
            const outA: SplitPoint[] = [];
            const outB: SplitPoint[] = [];
            if (segmentsIntersectSplits(a, b, c, d, eps, outA, outB) || outA.length > 0 || outB.length > 0) {
                if (outA.length > 0 || outB.length > 0) intersectionFound = true;
                splits[i].push(...outA);
                splits[j].push(...outB);
            }
        }
    }
    if (!intersectionFound) return [points];

    // 构建量化节点映射。
    const minX = Math.min(...points.map(p => p[0]));
    const minY = Math.min(...points.map(p => p[1]));
    const grid = eps * 4;
    const nodes: Vec2[] = [];
    const nodeKey =
        /**
         * 为二维点生成量化网格的字符串键。
         * @param p 二维点。
         */
        (p: Vec2): string => `${Math.round((p[0] - minX) / grid)},${Math.round((p[1] - minY) / grid)}`;
    const nodeId =
        /**
         * 返回量化网格节点的编号，首次出现时登记新节点。
         * @param p 二维点。
         */
        (p: Vec2): number => {
        const key = nodeKey(p);
        // 用 key -> id 的 Map 避免量化键冲突时的线性查找。
        const existing = keyToNode.get(key);
        if (existing !== undefined) return existing;
        const id = nodes.length;
        nodes.push([p[0], p[1]]);
        keyToNode.set(key, id);
        return id;
    };
    const keyToNode = new Map<string, number>();
    const edges = new Map<string, [number, number]>();
    const addEdge =
        /**
         * 登记一条无向边，忽略自环并按端点编号排序去重。
         * @param u 第一个端点的节点编号。
         * @param v 第二个端点的节点编号。
         */
        (u: number, v: number): void => {
        if (u === v) return;
        const key = u < v ? `${u},${v}` : `${v},${u}`;
        if (!edges.has(key)) edges.set(key, u < v ? [u, v] : [v, u]);
    };
    for (let i = 0; i < n; i++) {
        const list = splits[i].sort((a, b) => a.t - b.t);
        const dedup: SplitPoint[] = [];
        for (const s of list) {
            if (dedup.length === 0 || Math.abs(s.t - dedup[dedup.length - 1].t) > 1e-9) dedup.push(s);
        }
        let prevId = -1;
        for (const s of dedup) {
            const id = nodeId(s.p);
            if (prevId >= 0) addEdge(prevId, id);
            prevId = id;
        }
    }
    if (edges.size === 0) return [];
    const adjacency: number[][] = nodes.map(() => []);
    for (const [u, v] of edges.values()) { adjacency[u].push(v); adjacency[v].push(u); }
    for (let i = 0; i < adjacency.length; i++) {
        adjacency[i].sort((a, b) => {
            const aa = Math.atan2(nodes[a][1] - nodes[i][1], nodes[a][0] - nodes[i][0]);
            const bb = Math.atan2(nodes[b][1] - nodes[i][1], nodes[b][0] - nodes[i][0]);
            return aa - bb;
        });
    }
    // 遍历有向半边：下一条边是反向边顺时针方向紧邻的边，
    // 从而使每个有界面保持在左侧。
    const visited = new Set<string>();
    const faces: Vec2[][] = [];
    const areaEps = Math.max(1e-16, extent * extent * 1e-12);
    for (const [u0, v0] of edges.values()) {
        for (const [startU, startV] of [[u0, v0], [v0, u0]] as Array<[number, number]>) {
            if (visited.has(`${startU},${startV}`)) continue;
            let prev = startU, cur = startV;
            const cycle: number[] = [startU];
            let steps = 0;
            let closed = false;
            while (steps++ < edges.size * 3 + 8) {
                const k = `${prev},${cur}`;
                if (visited.has(k) && !(prev === startU && cur === startV)) break;
                visited.add(k);
                cycle.push(cur);
                const neighbors = adjacency[cur];
                const idx = neighbors.indexOf(prev);
                if (idx < 0 || neighbors.length === 0) break;
                const next = neighbors[(idx - 1 + neighbors.length) % neighbors.length];
                prev = cur;
                cur = next;
                if (prev === startU && cur === startV) { closed = true; break; }
            }
            if (!closed || cycle.length < 4) continue;
            // 移除重复的闭合节点及连续重复节点。
            const ringIds: number[] = [];
            for (let i = 0; i < cycle.length - 1; i++) {
                if (ringIds.length === 0 || ringIds[ringIds.length - 1] !== cycle[i]) ringIds.push(cycle[i]);
            }
            while (ringIds.length > 1 && ringIds[0] === ringIds[ringIds.length - 1]) ringIds.pop();
            if (ringIds.length < 3) continue;
            const ring = ringIds.map(id => nodes[id]);
            const area = signedArea2D(ring);
            if (!(area > areaEps)) continue;
            const sample = faceInteriorPoint(ring, extent);
            if (pointInPolygonWinding(sample, points, eps * 0.01) === 0) continue;
            faces.push(ring);
        }
    }
    if (faces.length === 0) return [points];
    // 移除几何上完全重复的面（重叠共线边可能在不同图遍历中产生相同环）。

    const unique: Vec2[][] = [];
    const seen = new Set<string>();
    for (const f of faces) {
        const key = f.map(p => `${Math.round((p[0] - minX) / grid)},${Math.round((p[1] - minY) / grid)}`).sort().join(";");
        if (seen.has(key)) continue;
        seen.add(key);
        unique.push(f);
    }
    return unique;
}

/**
 * 判断二维多边形是否存在非相邻边的相交或接触；退化环返回 false。
 * @param points 二维多边形顶点序列。
 */
export function isSelfIntersectingPolygon(points: readonly Vec2[]): boolean {
    const extent = polygonExtent(points);
    const eps = extent * 1e-9;
    const cleaned = clean(points, eps);
    if (cleaned.length < 3) return false;
    const n = cleaned.length;
    for (let i = 0; i < n; i++) {
        const a = cleaned[i], b = cleaned[(i + 1) % n];
        for (let j = i + 1; j < n; j++) {
            if (j === i + 1 || (i === 0 && j === n - 1)) continue;
            const c = cleaned[j], d = cleaned[(j + 1) % n];
            const outA: SplitPoint[] = [], outB: SplitPoint[] = [];
            if (segmentsIntersectSplits(a, b, c, d, eps, outA, outB) || outA.length > 0 || outB.length > 0) return true;
        }
    }
    return false;
}
