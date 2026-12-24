/**
 * 非平面 STEP B-rep 面的参数域（UV）三角化。
 *
 * 将边界环投影到曲面的 (u,v) 参数域，清理、在自相交时修复（平面布置分解）、
 * 定向，并用 earcut 三角化（外环 + 孔洞），随后在 UV 中自适应细分，
 * 使映射后的三维曲面贴合精确的曲面求值。包装曲面的折叠参数区域
 * （OFFSET_SURFACE 超出曲率半径）会被自适应裁剪。
 */
import earcut from "./earcut.js";
import type { Vec2, Vec3 } from "./curves.js";
import {
    cross3,
    distance3,
    length3,
    normalize3,
    sub3,
    type StepSurfaceEvaluator
} from "./surfaces.js";
import {
    isSelfIntersectingPolygon,
    pointInPolygonWinding,
    repairPolygonSelfIntersections,
    signedArea2D
} from "./polygon-repair.js";

export { signedArea2D };

export interface ParametricLoopInput {
        /** UV 参数域内的环顶点。 */
    points: Vec2[];
        /** 该环是否为外环；缺省时由调用方根据绕序或包含关系推断。 */
    isOuter?: boolean;
}

export interface TessellatedCorner {
        /** 角点的 UV 参数坐标。 */
    uv: Vec2;
        /** 角点对应的三维曲面点。 */
    point: Vec3;
        /** 角点处的曲面法线；在退化参数点（如极点）可为 null。 */
    normal: Vec3 | null;
}

export interface ParametricTessellationOptions {
        /** 待三角化的曲面求值器。 */
    surface: StepSurfaceEvaluator;
        /** 输入的边界环列表（外环与孔洞）。 */
    loops: ParametricLoopInput[];
    /** 输出三角形法线是否与曲面自然法线 cross(du, dv) 同向。 */
    facePositive: boolean;
    /** 弦高容差，按面的三维包围盒对角线取相对值（默认 5e-4）。 */
    chordTolerance?: number;
    /** UV 自适应细分的最大递归深度（默认 6）。 */
    maxDepth?: number;
    /** 三角形数量上限；达到后停止细分与输出，全局限制由调用方另行校验。 */
    maxTriangles?: number;
    /**
     * 回调输出一个已通过有效性检查的三角形。
     * @param a 第一个角点（含 UV、三维点与法线）。
     * @param b 第二个角点。
     * @param c 第三个角点。
     */
    emit(a: TessellatedCorner, b: TessellatedCorner, c: TessellatedCorner): void;
}

export interface ParametricTessellationResult {
        /** 是否至少成功输出了一个有效三角形。 */
    ok: boolean;
        /** 失败原因标识（如 no-valid-uv-points、all-triangles-degenerate）。 */
    reason?: string;
        /** 已输出的有效三角形数量。 */
    triangles: number;
        /** 因面积退化或坐标非有限而被跳过的三角形数量。 */
    skippedDegenerate: number;
    /** 因参数区域折叠（OFFSET_SURFACE 自相交裁剪）而丢弃的三角形数量。 */
    skippedInvalid: number;
    /** 因自相交而被分解的边界环数量。 */
    repairedSelfIntersections: number;
        /** 是否因达到 maxTriangles 预算而提前截断。 */
    truncated: boolean;
}

/**
 * 清理 UV 环：移除无效点、相邻重复点以及与首点重合的尾点。
 * @param points 输入的 UV 环顶点。
 * @param epsilon 判定点重合的距离容差。
 */
function cleanLoop(points: readonly Vec2[], epsilon: number): Vec2[] {
    const out: Vec2[] = [];
    for (const p of points) {
        if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
        const prev = out[out.length - 1];
        if (prev && Math.hypot(p[0] - prev[0], p[1] - prev[1]) <= epsilon) continue;
        out.push([p[0], p[1]]);
    }
    while (out.length > 1) {
        const first = out[0];
        const last = out[out.length - 1];
        if (Math.hypot(first[0] - last[0], first[1] - last[1]) <= epsilon) out.pop();
        else break;
    }
    return out;
}

/**
 * 移除 UV 环中近乎共线的内部点；参数空间的共线边经曲面求值仍为直线，保留密集共线点只会产生狭长退化三角形。
 * @param points 输入的 UV 环顶点。
 * @param epsilon 共线判定的距离容差。
 */
function simplifyCollinearLoop(points: readonly Vec2[], epsilon: number): Vec2[] {
    let current = points.slice();
    let changed = true;
    let passes = 0;
    while (changed && current.length > 3 && passes < 8) {
        changed = false;
        passes++;
        const next: Vec2[] = [];
        const n = current.length;
        for (let i = 0; i < n; i++) {
            const prev = current[(i - 1 + n) % n];
            const p = current[i];
            const after = current[(i + 1) % n];
            const ax = p[0] - prev[0], ay = p[1] - prev[1];
            const bx = after[0] - p[0], by = after[1] - p[1];
            const cross = Math.abs(ax * by - ay * bx);
            const lenA = Math.hypot(ax, ay);
            const lenB = Math.hypot(bx, by);
            const dot = ax * bx + ay * by;
            if (dot >= 0 && cross <= epsilon * Math.max(lenA + lenB, 1e-30)) {
                changed = true;
                continue;
            }
            next.push(p);
        }
        if (next.length < 3) break;
        current = next;
    }
    return current;
}

/**
 * 求两个二维点的中点。
 * @param a 第一个二维点。
 * @param b 第二个二维点。
 */
function midpoint(a: Vec2, b: Vec2): Vec2 {
    return [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5];
}

/**
 * 求两个三维点的中点。
 * @param a 第一个三维点。
 * @param b 第二个三维点。
 */
function vecMid(a: Vec3, b: Vec3): Vec3 {
    return [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5, (a[2] + b[2]) * 0.5];
}

interface EvalCorner {
        /** 角点的 UV 参数坐标。 */
    uv: Vec2;
        /** 角点处的三维曲面点。 */
    point: Vec3;
        /** 角点处的曲面法线；无效或退化时为 null。 */
    normal: Vec3 | null;
        /** 该参数点是否位于曲面的有效区域（未被折叠裁剪）。 */
    valid: boolean;
}

interface Sector {
        /** 扇区外环的 UV 顶点。 */
    outer: Vec2[];
        /** 该扇区内孔洞的 UV 顶点列表。 */
    holes: Vec2[][];
}

/**
 * 对非平面 STEP 面进行参数域三角化：清理并修复 UV 环，earcut 剖分后按弦高容差自适应细分，映射为精确曲面点与法线；折叠或无效参数区域会被裁剪。
 * @param options 曲面求值器、UV 边界环、朝向标志、弦高容差、细分深度与三角形预算等选项。
 */
export function tessellateParametricFace(options: ParametricTessellationOptions): ParametricTessellationResult {
    const result: ParametricTessellationResult = {
        ok: false,
        triangles: 0,
        skippedDegenerate: 0,
        skippedInvalid: 0,
        repairedSelfIntersections: 0,
        truncated: false
    };
    let minU = Infinity, minV = Infinity, maxU = -Infinity, maxV = -Infinity;
    for (const loop of options.loops) {
        for (const p of loop.points) {
            if (!p) continue;
            if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
            minU = Math.min(minU, p[0]); maxU = Math.max(maxU, p[0]);
            minV = Math.min(minV, p[1]); maxV = Math.max(maxV, p[1]);
        }
    }
    if (!Number.isFinite(minU) || !Number.isFinite(minV)) {
        result.reason = "no-valid-uv-points";
        return result;
    }
    const extent = Math.max(maxU - minU, maxV - minV);
    const epsilon = Math.max(1e-12, extent * 1e-9);
    const loops: Array<{ 
        /** 环的 UV 顶点序列。 */
        points: Vec2[]; 
        /** 该环是否为外环。 */
        isOuter: boolean; 
        /** 环的有向面积（逆时针为正）。 */
        area: number }> = [];
    for (const input of options.loops) {
        let cleaned = cleanLoop(input.points, epsilon);
        if (cleaned.length < 3) continue;
        cleaned = simplifyCollinearLoop(cleaned, 1e-9);
        if (cleaned.length < 3) continue;
        const area = signedArea2D(cleaned);
        const zeroAreaLimit = Math.max(1e-16, extent * extent * 1e-12);
        // 蝴蝶结形自相交环的净有向面积可能为零；保留它，以便后面的
        // 平面布置修复分解其填充叶片。
        if (!Number.isFinite(area) || (Math.abs(area) <= zeroAreaLimit && !isSelfIntersectingPolygon(cleaned))) continue;
        loops.push({ points: cleaned, isOuter: input.isOuter === true, area });
    }
    if (loops.length === 0) {
        result.reason = "no-non-degenerate-uv-loops";
        return result;
    }
    let outerIndex = loops.findIndex(loop => loop.isOuter);
    if (outerIndex < 0) {
        let best = 0;
        for (let i = 1; i < loops.length; i++) {
            if (Math.abs(loops[i].area) > Math.abs(loops[best].area)) best = i;
        }
        outerIndex = best;
    }
    const width = maxU - minU;
    const height = maxV - minV;
    if (!(width > 0) || !(height > 0)) {
        result.reason = "degenerate-uv-extent";
        return result;
    }

    // ---------------------------------------------------------------------
    // 将自相交分解为若干简单外扇区 + 孔洞。
    // ---------------------------------------------------------------------
    const outerOriginal = loops[outerIndex];
    let outerPieces: Vec2[][];
    const holesPieces: Vec2[][] = [];
    const outerSelfIntersects = isSelfIntersectingPolygon(outerOriginal.points);
    if (outerSelfIntersects) {
        const repaired = repairPolygonSelfIntersections(outerOriginal.points, epsilon);
        if (repaired.length === 0) {
            result.reason = "self-intersection-repair-failed";
            return result;
        }
        outerPieces = repaired;
        result.repairedSelfIntersections++;
    } else {
        outerPieces = [outerOriginal.points];
    }
    for (let i = 0; i < loops.length; i++) {
        if (i === outerIndex) continue;
        const hole = loops[i];
        if (isSelfIntersectingPolygon(hole.points)) {
            const repaired = repairPolygonSelfIntersections(hole.points, epsilon);
            if (repaired.length === 0) continue;
            for (const piece of repaired) holesPieces.push(piece);
            result.repairedSelfIntersections++;
        } else {
            holesPieces.push(hole.points);
        }
    }
    // 将外环片规范为逆时针、孔洞规范为顺时针。
    outerPieces = outerPieces.map(p => signedArea2D(p) < 0 ? p.slice().reverse() : p.slice());
    const sectors: Sector[] = outerPieces.map(outer => ({ outer, holes: [] }));
    const outerAreas = sectors.map(s => Math.abs(signedArea2D(s.outer)));
    for (const holeInput of holesPieces) {
        const hole = signedArea2D(holeInput) > 0 ? holeInput.slice().reverse() : holeInput.slice();
        let assigned = -1;
        const sample = hole[0];
        for (let s = 0; s < sectors.length; s++) {
            if (pointInPolygonWinding(sample, sectors[s].outer, epsilon) !== 0) { assigned = s; break; }
        }
        if (assigned < 0 && sectors.length > 0) {
            // 回退：分配给最大的扇区，使行为可预测，而不是静默丢弃孔洞。
            let best = 0;
            for (let i = 1; i < outerAreas.length; i++) if (outerAreas[i] > outerAreas[best]) best = i;
            assigned = best;
        }
        if (assigned >= 0) sectors[assigned].holes.push(hole);
    }
    if (sectors.length === 0) {
        result.reason = "no-valid-uv-loops";
        return result;
    }

    const combinedBoundsUv: Vec2[] = [];
    for (const s of sectors) {
        combinedBoundsUv.push(...s.outer);
        for (const h of s.holes) combinedBoundsUv.push(...h);
    }
    const sx = 1 / width;
    const sy = 1 / height;
    const toNorm =
        /**
         * 将 UV 点线性映射到归一化矩形 [0, 1] × [0, 1]。
         * @param p 参数域内的 UV 点。
         */
        (p: Vec2): [number, number] => [(p[0] - minU) * sx, (p[1] - minV) * sy];

    const surface = options.surface;
    const evalCache = new Map<string, EvalCorner>();
    const cacheKey =
        /**
         * 为 UV 点生成固定精度的缓存键。
         * @param uv UV 坐标。
         */
        (uv: Vec2): string => `${uv[0].toFixed(12)},${uv[1].toFixed(12)}`;
    const evaluateUv =
        /**
         * 求值并缓存 UV 处的曲面点与法线，按面的正向标志翻转法线方向，并记录该参数点是否有效。
         * @param uv UV 坐标。
         */
        (uv: Vec2): EvalCorner => {
        const key = cacheKey(uv);
        const cached = evalCache.get(key);
        if (cached) return cached;
        const evalResult = surface.evaluate(uv[0], uv[1]);
        let normal = evalResult.normal;
        if (normal && !options.facePositive) normal = [-normal[0], -normal[1], -normal[2]];
        const corner: EvalCorner = { uv, point: evalResult.point, normal, valid: evalResult.valid !== false };
        evalCache.set(key, corner);
        return corner;
    };

    // 预先求值初始顶点以及 UV 包围盒内部采样点，以获得稳定的三维容差尺度。
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    const scaleSamples: Vec2[] = combinedBoundsUv.slice();
    for (let iv = 0; iv <= 4; iv++) {
        for (let iu = 0; iu <= 4; iu++) {
            scaleSamples.push([minU + ((maxU - minU) * iu) / 4, minV + ((maxV - minV) * iv) / 4]);
        }
    }
    for (const uv of scaleSamples) {
        const p = evaluateUv(uv).point;
        minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]);
        minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]);
        minZ = Math.min(minZ, p[2]); maxZ = Math.max(maxZ, p[2]);
    }
    const diag = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ);
    const scale = diag > 1e-12 ? diag : 1;
    const tolerance = Math.max(scale * (options.chordTolerance ?? 5e-4), 1e-12);
    const maxDepth = Math.max(0, Math.floor(options.maxDepth ?? 6));
    const maxTriangles = options.maxTriangles ?? Number.POSITIVE_INFINITY;
    const zeroAreaEpsilon = Math.max(1e-24, scale * scale * 1e-14);

    const emitTriangle =
        /**
         * 输出一个三角形：跳过含无效角点或面积退化的三角形，并遵守三角形预算与截断标记。
         * @param a 第一个求值角点。
         * @param b 第二个求值角点。
         * @param c 第三个求值角点。
         */
        (a: EvalCorner, b: EvalCorner, c: EvalCorner): void => {
        if (!a.valid || !b.valid || !c.valid) {
            result.skippedInvalid++;
            return;
        }
        const areaNormal = cross3(sub3(b.point, a.point), sub3(c.point, a.point));
        const areaLen = length3(areaNormal);
        if (!(areaLen > zeroAreaEpsilon) || !Number.isFinite(areaLen)) {
            result.skippedDegenerate++;
            return;
        }
        if (result.triangles >= maxTriangles) {
            result.truncated = true;
            return;
        }
        let na = a.normal, nb = b.normal, nc = c.normal;
        if (!na || !nb || !nc) {
            const geometric = normalize3(areaNormal);
            na = na ?? geometric;
            nb = nb ?? geometric;
            nc = nc ?? geometric;
        }
        // UV 中逆时针为正向（cross(du,dv) 为正）；面朝向为负时交换绕序。
        if (options.facePositive) {
            options.emit({ uv: a.uv, point: a.point, normal: na }, { uv: b.uv, point: b.point, normal: nb }, { uv: c.uv, point: c.point, normal: nc });
        } else {
            options.emit({ uv: a.uv, point: a.point, normal: na }, { uv: c.uv, point: c.point, normal: nc }, { uv: b.uv, point: b.point, normal: nb });
        }
        result.triangles++;
    };

    // 对轴对齐、无孔洞、无自相交修复且无折叠参数区域的矩形 UV 域，
    // 走结构化网格快速路径。
    const onlySector = sectors.length === 1 ? sectors[0] : null;
    if (
        result.repairedSelfIntersections === 0 &&
        onlySector && onlySector.holes.length === 0 && outerOriginal.points.length === 4
    ) {
        const uLo = minU, uHi = maxU, vLo = minV, vHi = maxV;
        const cornerTol = Math.max(1e-9, extent * 1e-7);
        const hasCorner =
            /**
             * 判断给定 UV 坐标是否为原始四角环的角点（带容差）。
             * @param u 参数 u 坐标。
             * @param v 参数 v 坐标。
             */
            (u: number, v: number): boolean =>
            outerOriginal.points.some(p => Math.abs(p[0] - u) <= cornerTol && Math.abs(p[1] - v) <= cornerTol);
        if (hasCorner(uLo, vLo) && hasCorner(uHi, vLo) && hasCorner(uLo, vHi) && hasCorner(uHi, vHi)) {
            const maxDiv = Math.min(2048, Math.pow(2, maxDepth));
            const chooseCount =
                /**
                 * 沿指定方向估算满足弦高容差所需的最少网格分段数，按 2 的幂递增直至达到上限或误差合格。
                 * @param alongU 为 true 时沿 u 方向统计，否则沿 v 方向。
                 */
                (alongU: boolean): number => {
                let count = 1;
                while (count < maxDiv) {
                    let maxDev = 0;
                    const crossSamples = 6;
                    for (let s = 1; s < crossSamples; s++) {
                        const fixed = alongU
                            ? vLo + ((vHi - vLo) * s) / crossSamples
                            : uLo + ((uHi - uLo) * s) / crossSamples;
                        for (let i = 0; i < count; i++) {
                            const a0 = (alongU ? uLo : vLo) + ((alongU ? uHi - uLo : vHi - vLo) * i) / count;
                            const b0 = (alongU ? uLo : vLo) + ((alongU ? uHi - uLo : vHi - vLo) * (i + 1)) / count;
                            const m0 = (a0 + b0) * 0.5;
                            const ua = alongU ? a0 : fixed, va = alongU ? fixed : a0;
                            const ub = alongU ? b0 : fixed, vb = alongU ? fixed : b0;
                            const um = alongU ? m0 : fixed, vm = alongU ? fixed : m0;
                            const pa = evaluateUv([ua, va]).point;
                            const pb = evaluateUv([ub, vb]).point;
                            const pm = evaluateUv([um, vm]).point;
                            const dev = distance3(pm, vecMid(pa, pb));
                            if (dev > maxDev) maxDev = dev;
                        }
                        if (maxDev > tolerance) break;
                    }
                    if (maxDev <= tolerance) break;
                    count *= 2;
                }
                return count;
            };
            const nx = chooseCount(true);
            const ny = chooseCount(false);
            for (let j = 0; j < ny && !result.truncated; j++) {
                const va = vLo + ((vHi - vLo) * j) / ny;
                const vb = vLo + ((vHi - vLo) * (j + 1)) / ny;
                for (let i = 0; i < nx && !result.truncated; i++) {
                    const ua = uLo + ((uHi - uLo) * i) / nx;
                    const ub = uLo + ((uHi - uLo) * (i + 1)) / nx;
                    const p00 = evaluateUv([ua, va]);
                    const p10 = evaluateUv([ub, va]);
                    const p11 = evaluateUv([ub, vb]);
                    const p01 = evaluateUv([ua, vb]);
                    if (surface.hasInvalidRegions) {
                        // 网格对齐环的拓扑；细分阶段检查折叠的中点/质心有效性，
                        // 并裁剪无效子区域。
                        refine(p00, p10, p11, 0);
                        refine(p00, p11, p01, 0);
                    } else {
                        emitTriangle(p00, p10, p11);
                        emitTriangle(p00, p11, p01);
                    }
                }
            }
            if (result.triangles > 0 || result.truncated) {
                result.ok = result.triangles > 0;
                if (!result.ok) result.reason = "all-triangles-degenerate";
                return result;
            }
        }
    }

    /**
     * 递归细分 UV 三角形：存在折叠或无效角点时丢弃无效子区，否则在弦高超过容差且未达深度/预算限制时做 1 拆 4 细分。
     * @param a 第一个角点。
     * @param b 第二个角点。
     * @param c 第三个角点。
     * @param depth 当前递归深度。
     */
    function refine(a: EvalCorner, b: EvalCorner, c: EvalCorner, depth: number): void {
        if (result.truncated) return;
        const mabUv = midpoint(a.uv, b.uv);
        const mbcUv = midpoint(b.uv, c.uv);
        const mcaUv = midpoint(c.uv, a.uv);
        const mab = evaluateUv(mabUv);
        const mbc = evaluateUv(mbcUv);
        const mca = evaluateUv(mcaUv);
        const centroidUv: Vec2 = [
            (a.uv[0] + b.uv[0] + c.uv[0]) / 3,
            (a.uv[1] + b.uv[1] + c.uv[1]) / 3
        ];
        const centroid = evaluateUv(centroidUv);
        const anyInvalid = !a.valid || !b.valid || !c.valid || !mab.valid || !mbc.valid || !mca.valid || !centroid.valid;
        if (anyInvalid) {
            const allInvalid = !a.valid && !b.valid && !c.valid && !mab.valid && !mbc.valid && !mca.valid && !centroid.valid;
            if (allInvalid) {
                result.skippedInvalid++;
                return;
            }
            if (depth >= maxDepth) {
                result.skippedInvalid++;
                return;
            }
            // 1 拆 4 可定位折叠边界；完全无效的子三角形会在下一层被丢弃，
            // 得到裁剪后的非折叠面片。
            refine(a, mab, mca, depth + 1);
            refine(mab, b, mbc, depth + 1);
            refine(mca, mbc, c, depth + 1);
            refine(mab, mbc, mca, depth + 1);
            return;
        }
        if (depth >= maxDepth) {
            emitTriangle(a, b, c);
            return;
        }
        const centroidLinear: Vec3 = [
            (a.point[0] + b.point[0] + c.point[0]) / 3,
            (a.point[1] + b.point[1] + c.point[1]) / 3,
            (a.point[2] + b.point[2] + c.point[2]) / 3
        ];
        const devAB = distance3(mab.point, vecMid(a.point, b.point));
        const devBC = distance3(mbc.point, vecMid(b.point, c.point));
        const devCA = distance3(mca.point, vecMid(c.point, a.point));
        const devC = distance3(centroid.point, centroidLinear);
        let markAB = devAB > tolerance;
        let markBC = devBC > tolerance;
        let markCA = devCA > tolerance;
        if (!markAB && !markBC && !markCA) {
            if (devC <= tolerance) {
                emitTriangle(a, b, c);
                return;
            }
            // 仅考虑内部曲率：沿最长的三维边切分。
            const lenAB = distance3(a.point, b.point);
            const lenBC = distance3(b.point, c.point);
            const lenCA = distance3(c.point, a.point);
            if (lenAB >= lenBC && lenAB >= lenCA) markAB = true;
            else if (lenBC >= lenCA) markBC = true;
            else markCA = true;
        }
        const markCount = (markAB ? 1 : 0) + (markBC ? 1 : 0) + (markCA ? 1 : 0);
        if (markCount === 3) {
            refine(a, mab, mca, depth + 1);
            refine(mab, b, mbc, depth + 1);
            refine(mca, mbc, c, depth + 1);
            refine(mab, mbc, mca, depth + 1);
        } else if (markCount === 1) {
            if (markAB) {
                refine(a, mab, c, depth + 1);
                refine(mab, b, c, depth + 1);
            } else if (markBC) {
                refine(b, mbc, a, depth + 1);
                refine(mbc, c, a, depth + 1);
            } else {
                refine(c, mca, b, depth + 1);
                refine(mca, a, b, depth + 1);
            }
        } else if (markAB && markBC) {
            refine(mab, b, mbc, depth + 1);
            refine(a, mab, mbc, depth + 1);
            refine(a, mbc, c, depth + 1);
        } else if (markBC && markCA) {
            refine(mbc, c, mca, depth + 1);
            refine(a, b, mbc, depth + 1);
            refine(a, mbc, mca, depth + 1);
        } else {
            refine(mca, a, mab, depth + 1);
            refine(b, c, mca, depth + 1);
            refine(b, mca, mab, depth + 1);
        }
    }

    for (const sector of sectors) {
        if (result.truncated) break;
        const combinedUv: Vec2[] = sector.outer.slice();
        const holeIndices: number[] = [];
        for (const hole of sector.holes) {
            if (hole.length < 3) continue;
            holeIndices.push(combinedUv.length);
            combinedUv.push(...hole);
        }
        const flat: number[] = [];
        for (const p of combinedUv) {
            const q = toNorm(p);
            flat.push(q[0], q[1]);
        }
        let raw: number[] = [];
        try {
            raw = earcut(flat, holeIndices.length > 0 ? holeIndices : null, 2);
        } catch {
            raw = [];
        }
        if (raw.length < 3) continue;
        for (let i = 0; i + 2 < raw.length; i += 3) {
            const ia = raw[i], ib = raw[i + 1], ic = raw[i + 2];
            if (!Number.isInteger(ia) || !Number.isInteger(ib) || !Number.isInteger(ic)) continue;
            if (ia < 0 || ib < 0 || ic < 0 || ia >= combinedUv.length || ib >= combinedUv.length || ic >= combinedUv.length) continue;
            if (ia === ib || ib === ic || ia === ic) continue;
            const a = evaluateUv(combinedUv[ia]);
            const b = evaluateUv(combinedUv[ib]);
            const c = evaluateUv(combinedUv[ic]);
            refine(a, b, c, 0);
            if (result.truncated) break;
        }
    }
    if (result.triangles === 0) {
        result.reason = result.skippedInvalid > 0 ? "all-triangles-invalid" : "all-triangles-degenerate";
        return result;
    }
    result.ok = true;
    return result;
}
