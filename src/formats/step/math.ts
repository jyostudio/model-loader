/**
 * STEP 放置/变换数学与平面多边形三角化辅助函数。
 * 矩阵遵循项目的行向量约定：p' = p * M，平移分量位于元素 12..14。
 */
import { StepError } from "./part21.js";
import earcut from "./earcut.js";
import { isSelfIntersectingPolygon, pointInPolygonWinding, repairPolygonSelfIntersections, signedArea2D } from "./polygon-repair.js";

export type Vec3 = [number, number, number];
/** 按行主序存储的 4×4 双精度矩阵。 */
export type Mat4 = Float64Array;

/** 创建 4×4 单位矩阵。 */
export function identityMat4(): Mat4 {
    return Float64Array.from([
        1, 0, 0, 0,
        0, 1, 0, 0,
        0, 0, 1, 0,
        0, 0, 0, 1
    ]);
}

/**
 * 将 4×4 矩阵复制为新的 Float64Array。
 * @param matrix 按行主序存放 16 个元素的源矩阵。
 */
export function cloneMat4(matrix: ArrayLike<number>): Mat4 {
    const out = new Float64Array(16);
    for (let i = 0; i < 16; i++) out[i] = matrix[i];
    return out;
}

/**
 * 按行向量约定计算矩阵乘积 out = a × b。
 * @param a 左矩阵，按行主序存放 16 个元素。
 * @param b 右矩阵，按行主序存放 16 个元素。
 * @param out 可选的输出矩阵；与 a 或 b 别名时会自动使用临时副本避免覆盖。
 */
export function multiplyMat4(a: ArrayLike<number>, b: ArrayLike<number>, out: Mat4 = new Float64Array(16)): Mat4 {
    const outCopy = out === (a as unknown) || out === (b as unknown) ? new Float64Array(16) : out;
    for (let row = 0; row < 4; row++) {
        const a0 = a[row * 4], a1 = a[row * 4 + 1], a2 = a[row * 4 + 2], a3 = a[row * 4 + 3];
        for (let col = 0; col < 4; col++) {
            outCopy[row * 4 + col] =
                a0 * b[col] + a1 * b[4 + col] + a2 * b[8 + col] + a3 * b[12 + col];
        }
    }
    if (outCopy !== out) out.set(outCopy);
    return out;
}

/**
 * 用带部分主元选取的 Gauss-Jordan 消元求 4×4 双精度逆矩阵。
 * @param matrix 待求逆的 4×4 矩阵。
 * @param context 矩阵奇异时写入 StepError 的上下文描述。
 */
export function invertMat4(matrix: ArrayLike<number>, context = "矩阵求逆"): Mat4 {
    // 专用的交错式 Gauss-Jordan 实现（更清晰，且避免索引别名问题）。
    const aug = new Float64Array(32);
    for (let row = 0; row < 4; row++) {
        for (let col = 0; col < 4; col++) aug[row * 8 + col] = matrix[row * 4 + col];
        aug[row * 8 + 4 + row] = 1;
    }
    for (let col = 0; col < 4; col++) {
        let pivotRow = col;
        let pivotAbs = Math.abs(aug[col * 8 + col]);
        for (let row = col + 1; row < 4; row++) {
            const value = Math.abs(aug[row * 8 + col]);
            if (value > pivotAbs) {
                pivotAbs = value;
                pivotRow = row;
            }
        }
        if (!(pivotAbs > 1e-14) || !Number.isFinite(pivotAbs)) {
            throw new Error(`${context}: 矩阵奇异或不可逆。`);
        }
        if (pivotRow !== col) {
            for (let c = 0; c < 8; c++) {
                const tmp = aug[col * 8 + c];
                aug[col * 8 + c] = aug[pivotRow * 8 + c];
                aug[pivotRow * 8 + c] = tmp;
            }
        }
        const pivot = aug[col * 8 + col];
        for (let c = 0; c < 8; c++) aug[col * 8 + c] /= pivot;
        for (let row = 0; row < 4; row++) {
            if (row === col) continue;
            const factor = aug[row * 8 + col];
            if (factor === 0) continue;
            for (let c = 0; c < 8; c++) aug[row * 8 + c] -= factor * aug[col * 8 + c];
        }
    }
    const out = new Float64Array(16);
    for (let row = 0; row < 4; row++) {
        for (let col = 0; col < 4; col++) out[row * 4 + col] = aug[row * 8 + 4 + col];
    }
    return out;
}

/**
 * 按行向量约定变换三维点 p' = p × matrix（含平移分量）。
 * @param matrix 4×4 变换矩阵。
 * @param p 待变换的三维点。
 */
export function transformPoint(matrix: ArrayLike<number>, p: Vec3): Vec3 {
    const x = p[0], y = p[1], z = p[2];
    return [
        x * matrix[0] + y * matrix[4] + z * matrix[8] + matrix[12],
        x * matrix[1] + y * matrix[5] + z * matrix[9] + matrix[13],
        x * matrix[2] + y * matrix[6] + z * matrix[10] + matrix[14]
    ];
}

/**
 * 将三维向量归一化为单位向量；零向量或非有限输入会抛出 StepError。
 * @param v 待归一化的三维向量。
 * @param context 错误信息开头的操作上下文。
 * @param label 错误信息中标识该向量的名称。
 */
function normalizeVector(v: Vec3, context: string, label: string): Vec3 {
    const length = Math.hypot(v[0], v[1], v[2]);
    if (!(length > 1e-15) || !Number.isFinite(length)) {
        throw new StepError(`${context}: ${label} 为零向量或非有限向量。`);
    }
    return [v[0] / length, v[1] / length, v[2] / length];
}

/**
 * 计算两个三维向量的叉积。
 * @param a 第一个三维向量。
 * @param b 第二个三维向量。
 */
function cross(a: Vec3, b: Vec3): Vec3 {
    return [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0]
    ];
}

/**
 * 计算两个三维向量的点积。
 * @param a 第一个三维向量。
 * @param b 第二个三维向量。
 */
function dot(a: Vec3, b: Vec3): number {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

/**
 * 按 ISO 10303-42 的 first_proj_axis 规则构造与 zAxis 正交的参考轴；arg 缺省时采用确定性的回退轴。
 * @param zAxis 已归一化的主法向（局部 Z 轴）。
 * @param arg 可选的参考方向。
 * @param context 错误信息中的操作上下文。
 * @param label 错误信息中标识该轴的名称。
 */
function firstProjectedAxis(zAxis: Vec3, arg: Vec3 | null | undefined, context: string, label: string): Vec3 {
    let v: Vec3;
    if (!arg) {
        const isXAxis = Math.abs(Math.abs(zAxis[0]) - 1) < 1e-12 && Math.abs(zAxis[1]) < 1e-12 && Math.abs(zAxis[2]) < 1e-12;
        v = isXAxis ? [0, 1, 0] : [1, 0, 0];
    } else {
        const candidate = normalizeVector(arg, context, label);
        const c = cross(candidate, zAxis);
        const cLen = Math.hypot(c[0], c[1], c[2]);
        if (!(cLen > 1e-12)) {
            throw new StepError(`${context}: ${label} 与 placement axis 平行或退化。`);
        }
        v = candidate;
    }
    const projection = dot(v, zAxis);
    const ortho: Vec3 = [
        v[0] - projection * zAxis[0],
        v[1] - projection * zAxis[1],
        v[2] - projection * zAxis[2]
    ];
    const length = Math.hypot(ortho[0], ortho[1], ortho[2]);
    if (!(length > 1e-12)) {
        throw new StepError(`${context}: 无法从参考方向构造正交 X 轴（退化）。`);
    }
    return [ortho[0] / length, ortho[1] / length, ortho[2] / length];
}

/**
 * 为由 location、axis 和 refDirection 定义的 AXIS2_PLACEMENT_3D 构造行向量放置矩阵；前三行为局部 X/Y/Z 轴，末行为原点。
 * @param location 局部原点坐标。
 * @param axis 可选的局部 Z 轴方向，缺省为 +Z。
 * @param refDirection 可选的局部 X 轴参考方向。
 * @param context 构造失败时写入 StepError 的上下文描述。
 */
export function buildAxis2Placement(
    location: Vec3,
    axis: Vec3 | null | undefined,
    refDirection: Vec3 | null | undefined,
    context = "AXIS2_PLACEMENT_3D"
): Mat4 {
    let zAxis: Vec3;
    if (axis) zAxis = normalizeVector(axis, context, "axis");
    else zAxis = [0, 0, 1];
    const xAxis = firstProjectedAxis(zAxis, refDirection, context, "ref_direction");
    const yCross = cross(zAxis, xAxis);
    const yAxis = normalizeVector(yCross, context, "Y 轴");
    const matrix = new Float64Array(16);
    matrix[0] = xAxis[0]; matrix[1] = xAxis[1]; matrix[2] = xAxis[2]; matrix[3] = 0;
    matrix[4] = yAxis[0]; matrix[5] = yAxis[1]; matrix[6] = yAxis[2]; matrix[7] = 0;
    matrix[8] = zAxis[0]; matrix[9] = zAxis[1]; matrix[10] = zAxis[2]; matrix[11] = 0;
    matrix[12] = location[0]; matrix[13] = location[1]; matrix[14] = location[2]; matrix[15] = 1;
    return matrix;
}

/**
 * 按 ISO 10303-42 的 base_axis 语义构造 CARTESIAN_TRANSFORMATION_OPERATOR_3D 的行向量变换矩阵：axis3 为 Z 轴、axis1 投影为 X 轴、axis2 选择 Y 轴，并叠加统一缩放与局部原点平移。
 * @param axis1 可选的 X 轴参考方向。
 * @param axis2 可选的 Y 轴参考方向。
 * @param origin 局部原点坐标。
 * @param scale 可选的正统一缩放因子，缺省为 1。
 * @param axis3 可选的 Z 轴方向，缺省为 +Z。
 * @param context 构造失败时写入 StepError 的上下文描述。
 */
export function buildCartesianTransformationOperator3d(
    axis1: Vec3 | null | undefined,
    axis2: Vec3 | null | undefined,
    origin: Vec3,
    scale: number | null | undefined,
    axis3: Vec3 | null | undefined,
    context = "CARTESIAN_TRANSFORMATION_OPERATOR_3D"
): Mat4 {
    const s = scale === null || scale === undefined ? 1 : scale;
    if (!Number.isFinite(s) || !(s > 0)) {
        throw new StepError(`${context}: scale 必须为正有限数，实际 ${String(scale)}。`);
    }
    const zAxis = axis3 ? normalizeVector(axis3, context, "axis3") : ([0, 0, 1] as Vec3);
    const xAxis = firstProjectedAxis(zAxis, axis1, context, "axis1");

    // second_proj_axis：将 axis2（默认 +Y）投影到与 z、x 正交的平面上。
    const rawY: Vec3 = axis2 ? axis2 : [0, 1, 0];
    if (axis2) normalizeVector(axis2, context, "axis2");
    const dz = dot(rawY, zAxis);
    const dx = dot(rawY, xAxis);
    const projectedY: Vec3 = [
        rawY[0] - dz * zAxis[0] - dx * xAxis[0],
        rawY[1] - dz * zAxis[1] - dx * xAxis[1],
        rawY[2] - dz * zAxis[2] - dx * xAxis[2]
    ];
    const yLength = Math.hypot(projectedY[0], projectedY[1], projectedY[2]);
    let yAxis: Vec3;
    if (yLength > 1e-12) {
        yAxis = [projectedY[0] / yLength, projectedY[1] / yLength, projectedY[2] / yLength];
    } else if (!axis2) {
        const fallback = cross(zAxis, xAxis);
        yAxis = normalizeVector(fallback, context, "Y 轴");
    } else {
        throw new StepError(`${context}: axis2 与由 axis3/axis1 确定的平面退化（无法构造 Y 轴）。`);
    }
    const matrix = new Float64Array(16);
    matrix[0] = s * xAxis[0]; matrix[1] = s * xAxis[1]; matrix[2] = s * xAxis[2]; matrix[3] = 0;
    matrix[4] = s * yAxis[0]; matrix[5] = s * yAxis[1]; matrix[6] = s * yAxis[2]; matrix[7] = 0;
    matrix[8] = s * zAxis[0]; matrix[9] = s * zAxis[1]; matrix[10] = s * zAxis[2]; matrix[11] = 0;
    matrix[12] = origin[0]; matrix[13] = origin[1]; matrix[14] = origin[2]; matrix[15] = 1;
    return matrix;
}

/**
 * 计算三点构成三角形的单位法线；退化或含非有限坐标时返回 null。
 * @param p0 三角形的第一个顶点。
 * @param p1 三角形的第二个顶点。
 * @param p2 三角形的第三个顶点。
 */
export function computeTriangleNormal(p0: Vec3, p1: Vec3, p2: Vec3): Vec3 | null {
    const e1x = p1[0] - p0[0], e1y = p1[1] - p0[1], e1z = p1[2] - p0[2];
    const e2x = p2[0] - p0[0], e2y = p2[1] - p0[1], e2z = p2[2] - p0[2];
    const scale = Math.max(Math.abs(e1x), Math.abs(e1y), Math.abs(e1z), Math.abs(e2x), Math.abs(e2y), Math.abs(e2z));
    if (!(scale > 0) || !Number.isFinite(scale)) return null;
    const a1x = e1x / scale, a1y = e1y / scale, a1z = e1z / scale;
    const a2x = e2x / scale, a2y = e2y / scale, a2z = e2z / scale;
    const nx = a1y * a2z - a1z * a2y;
    const ny = a1z * a2x - a1x * a2z;
    const nz = a1x * a2y - a1y * a2x;
    const len = Math.hypot(nx, ny, nz);
    if (!(len > 0) || !Number.isFinite(len)) return null;
    return [nx / len, ny / len, nz / len];
}

/**
 * 用 Newell 方法计算多边形法线，返回归一化法线及原始模长；坐标无效或法线退化时返回 null。
 * @param points 按顺序排列的多边形顶点。
 */
export function computeNewellNormal(points: readonly Vec3[]): {
    /** 归一化后的 Newell 多边形法线。 */
    normal: Vec3;
    /** Newell 法向量缩放前的模长（与环面积成正比）。 */
    length: number;
} | null {
    let nx = 0, ny = 0, nz = 0;
    const count = points.length;
    for (let i = 0; i < count; i++) {
        const a = points[i];
        const b = points[(i + 1) % count];
        if (!a || !b) return null;
        nx += (a[1] - b[1]) * (a[2] + b[2]);
        ny += (a[2] - b[2]) * (a[0] + b[0]);
        nz += (a[0] - b[0]) * (a[1] + b[1]);
    }
    const length = Math.hypot(nx, ny, nz);
    if (!(length > 0) || !Number.isFinite(length)) return null;
    return { normal: [nx / length, ny / length, nz / length], length };
}

export interface PlanarTriangulationResult {
    /** 按工作顺序合并后的顶点：外环在前，随后依次为各孔洞顶点。 */
    points: Vec3[];
    /** 以 points 为索引的三角形列表，已恢复原始外环绕序。 */
    triangles: Array<[number, number, number]>;
    /** 三角化期间产生的警告消息。 */
    warnings: string[];
    /** 因退化或无效而被跳过的孔洞数量。 */
    skippedHoles: number;
    /** 经自相交分解修复的平面环数量。 */
    repairedSelfIntersections?: number;
}

/**
 * 丢弃无效或重复的顶点，并移除与首点重合的尾点，返回清理后的三维环。
 * @param points 输入的环顶点序列。
 * @param epsilon 判定相邻点重合的距离容差。
 */
function cleanRing(points: readonly Vec3[], epsilon: number): Vec3[] {
    const result: Vec3[] = [];
    for (const p of points) {
        if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1]) || !Number.isFinite(p[2])) continue;
        const prev = result[result.length - 1];
        if (prev && Math.hypot(p[0] - prev[0], p[1] - prev[1], p[2] - prev[2]) <= epsilon) continue;
        result.push([p[0], p[1], p[2]]);
    }
    while (result.length > 1) {
        const first = result[0];
        const last = result[result.length - 1];
        if (Math.hypot(first[0] - last[0], first[1] - last[1], first[2] - last[2]) <= epsilon) {
            result.pop();
        } else {
            break;
        }
    }
    return result;
}

/**
 * 对带可选孔洞的平面三维多边形进行三角化：使用 earcut 处理凹多边形与任意输入绕序，恢复原始外环绕序，失败时回退为外环扇形并记录警告。
 * @param outerInput 外环顶点序列。
 * @param holesInput 孔洞环列表。
 */
export function triangulatePlanarPolygon(
    outerInput: readonly Vec3[],
    holesInput: readonly Vec3[][]
): PlanarTriangulationResult {
    const warnings: string[] = [];
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (const p of outerInput) {
        if (!p) continue;
        minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]);
        minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]);
        minZ = Math.min(minZ, p[2]); maxZ = Math.max(maxZ, p[2]);
    }
    for (const hole of holesInput) {
        for (const p of hole) {
            if (!p) continue;
            minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]);
            minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]);
            minZ = Math.min(minZ, p[2]); maxZ = Math.max(maxZ, p[2]);
        }
    }
    const extent = Number.isFinite(minX)
        ? Math.max(maxX - minX, maxY - minY, maxZ - minZ)
        : 0;
    const epsilon = Math.max(1e-12, extent * 1e-10);
    const outer = cleanRing(outerInput, epsilon);
    if (outer.length < 3) {
        return { points: [], triangles: [], warnings: ["外环少于 3 个有效顶点（退化），已跳过该面。"], skippedHoles: holesInput.length };
    }
    // 即使外环是 Newell 向量相互抵消为零的自相交蝴蝶结环，也要确定稳健的平面法线。

    let baseNormal: Vec3 | null = null;
    let bestLength = 0;
    for (const ring of [outer, ...holesInput.map(h => cleanRing(h, epsilon))]) {
        if (ring.length < 3) continue;
        const n = computeNewellNormal(ring);
        if (n && n.length > bestLength) { bestLength = n.length; baseNormal = n.normal; }
    }
    if (!baseNormal) {
        for (let i = 0; i < outer.length - 2 && !baseNormal; i++) {
            for (let j = i + 1; j < outer.length - 1 && !baseNormal; j++) {
                for (let k = j + 1; k < outer.length; k++) {
                    baseNormal = computeTriangleNormal(outer[i], outer[j], outer[k]);
                    if (baseNormal) break;
                }
            }
        }
    }
    if (!baseNormal) {
        return { points: [], triangles: [], warnings: ["外环共线/退化，无法确定平面，已跳过该面。"], skippedHoles: holesInput.length };
    }
    const origin = outer[0];
    // 构造正交二维基底，使 u × v = baseNormal。
    let uAxis: Vec3 | null = null;
    for (let i = 1; i < outer.length; i++) {
        const dx = outer[i][0] - origin[0], dy = outer[i][1] - origin[1], dz = outer[i][2] - origin[2];
        const len = Math.hypot(dx, dy, dz);
        if (len > epsilon) { uAxis = [dx / len, dy / len, dz / len]; break; }
    }
    if (!uAxis) {
        return { points: [], triangles: [], warnings: ["外环所有顶点重合，已跳过该面。"], skippedHoles: holesInput.length };
    }
    let vAxis = cross(baseNormal, uAxis);
    const vLen = Math.hypot(vAxis[0], vAxis[1], vAxis[2]);
    if (!(vLen > 1e-12)) {
        return { points: [], triangles: [], warnings: ["平面基底退化，已跳过该面。"], skippedHoles: holesInput.length };
    }
    vAxis = [vAxis[0] / vLen, vAxis[1] / vLen, vAxis[2] / vLen];
    const project =
    /**
     * 将三维点投影到拟合平面上的 (u, v) 坐标。
     * @param p 待投影的三维点。
     */
    (p: Vec3): [number, number] => {
        const dx = p[0] - origin[0], dy = p[1] - origin[1], dz = p[2] - origin[2];
        return [dx * uAxis![0] + dy * uAxis![1] + dz * uAxis![2], dx * vAxis[0] + dy * vAxis[1] + dz * vAxis[2]];
    };
    const lift =
    /**
     * 把投影平面上的 (u, v) 坐标还原为三维点。
     * @param p 平面内的二维坐标。
     */
    (p: [number, number]): Vec3 => [
        origin[0] + uAxis![0] * p[0] + vAxis[0] * p[1],
        origin[1] + uAxis![1] * p[0] + vAxis[1] * p[1],
        origin[2] + uAxis![2] * p[0] + vAxis[2] * p[1]
    ];

    let outer2d: [number, number][] = outer.map(project);
    const clean2d =
    /**
     * 清理二维环中的无效或相邻重复点，并移除与首点重合的尾点。
     * @param pts 输入的二维顶点序列。
     */
    (pts: readonly [number, number][]): [number, number][] => {
        const out: [number, number][] = [];
        for (const p of pts) {
            const prev = out[out.length - 1];
            if (prev && Math.hypot(p[0] - prev[0], p[1] - prev[1]) <= epsilon) continue;
            out.push([p[0], p[1]]);
        }
        while (out.length > 1) {
            const a = out[0], b = out[out.length - 1];
            if (Math.hypot(a[0] - b[0], a[1] - b[1]) <= epsilon) out.pop(); else break;
        }
        return out;
    };
    outer2d = clean2d(outer2d);
    if (outer2d.length < 3) {
        return { points: [], triangles: [], warnings: ["外环投影少于 3 个有效顶点（退化），已跳过该面。"], skippedHoles: holesInput.length };
    }
    const originalOuterArea = signedArea2D(outer2d);
    const areaEpsilon = Math.max(1e-16, extent * extent * 1e-14);
    let repairedSelfIntersections = 0;
    let outerPieces: [number, number][][];
    if (isSelfIntersectingPolygon(outer2d)) {
        outerPieces = repairPolygonSelfIntersections(outer2d, epsilon) as [number, number][][];
        if (outerPieces.length > 0) repairedSelfIntersections++;
    } else {
        outerPieces = [signedArea2D(outer2d) < 0 ? outer2d.slice().reverse() : outer2d.slice()];
    }
    // 修复孔洞并规范化为顺时针方向。
    const holePieces: [number, number][][] = [];
    let skippedHoles = 0;
    for (const holeInput of holesInput) {
        const hole3d = cleanRing(holeInput, epsilon);
        if (hole3d.length < 3) { skippedHoles++; continue; }
        let hole2d = clean2d(hole3d.map(project));
        if (hole2d.length < 3) { skippedHoles++; continue; }
        if (Math.abs(signedArea2D(hole2d)) <= areaEpsilon) { skippedHoles++; continue; }
        let pieces: [number, number][][];
        if (isSelfIntersectingPolygon(hole2d)) {
            pieces = repairPolygonSelfIntersections(hole2d, epsilon) as [number, number][][];
            if (pieces.length > 0) repairedSelfIntersections++;
        } else {
            pieces = [hole2d];
        }
        for (const piece of pieces) {
            hole2d = signedArea2D(piece) > 0 ? piece.slice().reverse() : piece.slice();
            holePieces.push(hole2d);
        }
    }
    if (outerPieces.length === 0) {
        return { points: [], triangles: [], warnings: ["外环自相交修复失败（退化），已跳过该面。"], skippedHoles };
    }
    const sectors = outerPieces.map(outerPts => ({
        outer: signedArea2D(outerPts) < 0 ? outerPts.slice().reverse() : outerPts.slice(),
        holes: [] as [number, number][][]
    }));
    const sectorAreas = sectors.map(s => Math.abs(signedArea2D(s.outer)));
    for (const hole of holePieces) {
        let assigned = -1;
        for (let i = 0; i < sectors.length; i++) {
            if (pointInPolygonWinding(hole[0], sectors[i].outer, epsilon) !== 0) { assigned = i; break; }
        }
        if (assigned < 0 && sectors.length > 0) {
            let best = 0;
            for (let i = 1; i < sectorAreas.length; i++) if (sectorAreas[i] > sectorAreas[best]) best = i;
            assigned = best;
        }
        if (assigned >= 0) sectors[assigned].holes.push(hole);
        else skippedHoles++;
    }
    const flipOutput = Math.abs(originalOuterArea) > areaEpsilon ? originalOuterArea < 0 : false;
    const outPoints: Vec3[] = [];
    const outTriangles: Array<[number, number, number]> = [];
    let failedSector = false;
    for (const sector of sectors) {
        const ring2d: [number, number][] = [...sector.outer];
        const holeIndices: number[] = [];
        for (const hole of sector.holes) {
            if (hole.length < 3) continue;
            holeIndices.push(ring2d.length);
            ring2d.push(...hole);
        }
        let minU = Infinity, minV = Infinity, maxU = -Infinity, maxV = -Infinity;
        for (const p of ring2d) {
            minU = Math.min(minU, p[0]); maxU = Math.max(maxU, p[0]);
            minV = Math.min(minV, p[1]); maxV = Math.max(maxV, p[1]);
        }
        const spanU = maxU - minU, spanV = maxV - minV;
        if (!(spanU > 0) || !(spanV > 0)) continue;
        const flat: number[] = [];
        for (const p of ring2d) flat.push((p[0] - minU) / spanU, (p[1] - minV) / spanV);
        let raw: number[] = [];
        try {
            raw = earcut(flat, holeIndices.length > 0 ? holeIndices : null, 2);
        } catch {
            raw = [];
        }
        if (raw.length < 3) { failedSector = true; continue; }
        const base = outPoints.length;
        for (const p of ring2d) outPoints.push(lift(p));
        for (let i = 0; i + 2 < raw.length; i += 3) {
            let a = raw[i], b = raw[i + 1], c = raw[i + 2];
            if (!Number.isInteger(a) || !Number.isInteger(b) || !Number.isInteger(c)) continue;
            if (a < 0 || b < 0 || c < 0 || a >= ring2d.length || b >= ring2d.length || c >= ring2d.length) continue;
            if (a === b || b === c || a === c) continue;
            if (flipOutput) { const t = b; b = c; c = t; }
            outTriangles.push([base + a, base + b, base + c]);
        }
    }
    if (outTriangles.length === 0) {
        warnings.push(holePieces.length > 0
            ? "带孔多边形三角化失败，已回退为仅外环扇形三角化（内孔丢失）。"
            : "多边形三角化未产生有效三角形，已回退为外环扇形三角化。");
        const fallbackPoints: Vec3[] = outer.slice();
        const fallbackTriangles: Array<[number, number, number]> = [];
        for (let i = 1; i + 1 < outer.length; i++) fallbackTriangles.push([0, i, i + 1]);
        return { points: fallbackPoints, triangles: fallbackTriangles, warnings, skippedHoles, repairedSelfIntersections };
    }
    void failedSector;
    return { points: outPoints, triangles: outTriangles, warnings, skippedHoles, repairedSelfIntersections };
}
