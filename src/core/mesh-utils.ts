import { Vector3, Vector4 } from "@jyostudio/math";
import type { Face, Mesh } from "./model";

type VertexSource = ArrayLike<{
    /** 顶点的 X 坐标。 */
    x: number;
    /** 顶点的 Y 坐标。 */
    y: number;
    /** 顶点的 Z 坐标。 */
    z: number
}> | Float32Array | Float64Array | Float32Array[];

/**
 * 读取顶点位置，兼容 Vector 对象数组与 xyzw 交错的 TypedArray。
 * @param vertices 顶点存储。
 * @param index 顶点索引。
 * @param out 输出向量。
 * @returns 写入后的 out。
 */
function readVertex(vertices: VertexSource, index: number, out: Vector3): Vector3 {
    if (ArrayBuffer.isView(vertices) && !(vertices instanceof DataView)) {
        const view = vertices as unknown as ArrayLike<number>;
        const offset = index * 4;
        out.x = view[offset];
        out.y = view[offset + 1];
        out.z = view[offset + 2];
        return out;
    }
    const value = (vertices as ArrayLike<{
        /** 顶点的 X 坐标。 */
        x: number;
        /** 顶点的 Y 坐标。 */
        y: number;
        /** 顶点的 Z 坐标。 */
        z: number
    }>)[index];
    if (value) {
        out.x = value.x;
        out.y = value.y;
        out.z = value.z;
    } else {
        out.x = out.y = out.z = 0;
    }
    return out;
}

/**
 * 读取每个顶点的法线，兼容 Vector 对象数组与 xyz 交错的 TypedArray。
 * @param normals 法线存储（对象数组或 xyz 交错的 TypedArray）。
 * @param index 法线索引。
 * @param out 用于接收法线分量的输出向量。
 * @returns 写入分量后的 `out`。
 */
function readNormal(normals: any, index: number, out: Vector3): Vector3 {
    if (ArrayBuffer.isView(normals) && !(normals instanceof DataView)) {
        const view = normals as unknown as ArrayLike<number>;
        const offset = index * 3;
        out.x = view[offset] ?? 0;
        out.y = view[offset + 1] ?? 0;
        out.z = view[offset + 2] ?? 0;
        return out;
    }
    const value = normals?.[index];
    if (value) {
        out.x = value.x;
        out.y = value.y;
        out.z = value.z;
    } else {
        out.x = out.y = out.z = 0;
    }
    return out;
}

/**
 * 读取面属性索引数组中的局部下标，兼容普通数组与 TypedArray。
 * @param values 该属性的索引数组；为空时使用回退值。
 * @param index 面内的局部角下标。
 * @param fallback 索引缺失或越界时的回退值。
 * @returns 对应位置的属性索引，或回退值。
 */
function attrIndex(values: ArrayLike<number> | undefined, index: number, fallback: number): number {
    if (!values || values.length === 0) return fallback;
    return values.length > index ? values[index] : fallback;
}

/**
 * 将顶点位置读取到扁平三元数组（避免在热循环中创建/修改 Vector 对象）。
 * @param vertices 顶点存储（xyzw 交错 TypedArray 或含 x/y/z 的对象数组）。
 * @param index 顶点索引。
 * @param out 接收 x/y/z 的数组。
 */
function readVertexXYZ(vertices: VertexSource, index: number, out: Float64Array | number[]): void {
    if (ArrayBuffer.isView(vertices) && !(vertices instanceof DataView)) {
        const view = vertices as unknown as ArrayLike<number>;
        const offset = index * 4;
        out[0] = view[offset];
        out[1] = view[offset + 1];
        out[2] = view[offset + 2];
        return;
    }
    const value = (vertices as ArrayLike<{ x: number; y: number; z: number }>)[index];
    if (value) {
        out[0] = value.x;
        out[1] = value.y;
        out[2] = value.z;
    } else {
        out[0] = out[1] = out[2] = 0;
    }
}

/**
 * 将法线读取到扁平三元数组；与 {@link readNormal} 的空值语义一致。
 * @param normals 法线存储（xyz TypedArray 或对象数组）。
 * @param index 法线索引。
 * @param out 接收 x/y/z 的数组。
 */
function readNormalXYZ(normals: any, index: number, out: Float64Array | number[]): void {
    if (ArrayBuffer.isView(normals) && !(normals instanceof DataView)) {
        const view = normals as unknown as ArrayLike<number>;
        const offset = index * 3;
        out[0] = view[offset] ?? 0;
        out[1] = view[offset + 1] ?? 0;
        out[2] = view[offset + 2] ?? 0;
        return;
    }
    const value = normals?.[index];
    if (value) {
        out[0] = value.x;
        out[1] = value.y;
        out[2] = value.z;
    } else {
        out[0] = out[1] = out[2] = 0;
    }
}

/**
 * 按 @jyostudio/math Vector3.normalizeSafe(…, epsilon=0) 的同一算法就地归一化三元向量：
 * 先按最大绝对值缩放防止溢出，再使用 Math.hypot 求长度；零/非有限向量输出零。
 * @param x X 分量。
 * @param y Y 分量。
 * @param z Z 分量。
 * @param out 接收归一化结果的扁平三元数组。
 */
function normalizeXYZ(x: number, y: number, z: number, out: Float64Array | number[]): void {
    const scale = Math.max(Math.abs(x), Math.abs(y), Math.abs(z));
    if (!Number.isFinite(scale) || scale === 0) {
        out[0] = out[1] = out[2] = 0;
        return;
    }
    const ax = x / scale;
    const ay = y / scale;
    const az = z / scale;
    const length = Math.hypot(ax, ay, az);
    if (length > 0) {
        out[0] = ax / length;
        out[1] = ay / length;
        out[2] = az / length;
    } else {
        out[0] = out[1] = out[2] = 0;
    }
}

/**
 * 由法线与切线累积向量生成最终 Four 分量切线（与旧 Vector3 实现同一运算顺序）。
 * @param nx 法线 X 分量。
 * @param ny 法线 Y 分量。
 * @param nz 法线 Z 分量。
 * @param t1x 第一切线累积 X 分量。
 * @param t1y 第一切线累积 Y 分量。
 * @param t1z 第一切线累积 Z 分量。
 * @param t2x 第二切线累积 X 分量。
 * @param t2y 第二切线累积 Y 分量。
 * @param t2z 第二切线累积 Z 分量。
 * @returns 与旧实现输出一致的 Vector4。
 */
function buildTangentVector(
    nx: number, ny: number, nz: number,
    t1x: number, t1y: number, t1z: number,
    t2x: number, t2y: number, t2z: number,
    plainOutput: boolean
): any {
    const dotNT = nx * t1x + ny * t1y + nz * t1z;
    let tx = t1x - nx * dotNT;
    let ty = t1y - ny * dotNT;
    let tz = t1z - nz * dotNT;
    const scale = Math.max(Math.abs(tx), Math.abs(ty), Math.abs(tz));
    if (!Number.isFinite(scale) || scale === 0) {
        tx = ty = tz = 0;
    } else {
        const ax = tx / scale;
        const ay = ty / scale;
        const az = tz / scale;
        const len = Math.hypot(ax, ay, az);
        if (len > 0) {
            tx = ax / len;
            ty = ay / len;
            tz = az / len;
        } else {
            tx = ty = tz = 0;
        }
    }
    if (Math.hypot(tx, ty, tz) <= 1e-12) {
        return plainOutput ? { x: 1, y: 0, z: 0, w: 1 } : new Vector4(1, 0, 0, 1);
    }
    const cx = ny * t1z - nz * t1y;
    const cy = nz * t1x - nx * t1z;
    const cz = nx * t1y - ny * t1x;
    const w = (cx * t2x + cy * t2y + cz * t2z) < 0 ? -1 : 1;
    return plainOutput ? { x: tx, y: ty, z: tz, w } : new Vector4(tx, ty, tz, w);
}

/**
 * 将单个多边形面三角化，使用耳切法并保留材质、UV/法线/颜色/切线索引等元数据。
 * 支持凹四边形、凹多边形与任意朝向；退化面回退为扇形三角化。
 * @param face 原始面。
 * @param vertices 顶点存储（Vector 数组或 xyzw TypedArray）。
 * @returns 三角形面数组。
 */
export function triangulateFace(face: Face, vertices: VertexSource): Face[] {
    const indices = Array.from(face.vertexIndices);
    const numVerts = indices.length;
    if (numVerts <= 3) return [face];
    if (numVerts < 3) return [face];

    const createTriangleFace =
        /**
         * 使用原面的属性和三个局部角下标组装一个三角形面。
         * @param i0 第一个角的局部索引。
         * @param i1 第二个角的局部索引。
         * @param i2 第三个角的局部索引。
         * @returns 保留原面材质、组和属性索引信息的三角形面。
         */
    (i0: number, i1: number, i2: number): Face => {
        const local = [i0, i1, i2];
        const triangle: any = {
            ...face,
            vertexIndices: local.map(i => indices[i]),
            textureIndices: [],
            normalIndices: [],
            tangentIndices: []
        };
        if (face.textureIndices && face.textureIndices.length > 0) {
            triangle.textureIndices = local.map(i => attrIndex(face.textureIndices, i, 0));
        }
        if (face.normalIndices && face.normalIndices.length > 0) {
            triangle.normalIndices = local.map(i => attrIndex(face.normalIndices, i, 0));
        }
        if (face.colorIndices !== undefined) {
            triangle.colorIndices = face.colorIndices.length > 0
                ? local.map(i => attrIndex(face.colorIndices, i, 0))
                : [];
        }
        if (face.tangentIndices !== undefined) {
            triangle.tangentIndices = face.tangentIndices.length > 0
                ? local.map(i => attrIndex(face.tangentIndices, i, 0))
                : [];
        }
        return triangle as Face;
    };

    // 以 Newell 法线选择投影平面（与多边形绕向无关地选最大分量轴）。
    // 使用扁平 Float64Array 与标量运算，避免为每个多边形创建 O(n) 个中间对象与 Vector 重载调用。
    const polyVerts = new Float64Array(numVerts * 3);
    const typedVertices = ArrayBuffer.isView(vertices) && !(vertices instanceof DataView);
    for (let i = 0; i < numVerts; i++) {
        const vertexIndex = indices[i];
        const out = i * 3;
        if (typedVertices) {
            const view = vertices as unknown as ArrayLike<number>;
            const offset = vertexIndex * 4;
            polyVerts[out] = view[offset];
            polyVerts[out + 1] = view[offset + 1];
            polyVerts[out + 2] = view[offset + 2];
        } else {
            const value = (vertices as ArrayLike<{ x: number; y: number; z: number }>)[vertexIndex];
            if (value) {
                polyVerts[out] = value.x;
                polyVerts[out + 1] = value.y;
                polyVerts[out + 2] = value.z;
            }
        }
    }

    let nx = 0, ny = 0, nz = 0;
    for (let i = 0; i < numVerts; i++) {
        const a = i * 3;
        const b = ((i + 1) % numVerts) * 3;
        nx += (polyVerts[a + 1] - polyVerts[b + 1]) * (polyVerts[a + 2] + polyVerts[b + 2]);
        ny += (polyVerts[a + 2] - polyVerts[b + 2]) * (polyVerts[a] + polyVerts[b]);
        nz += (polyVerts[a] - polyVerts[b]) * (polyVerts[a + 1] + polyVerts[b + 1]);
    }

    const absNx = Math.abs(nx), absNy = Math.abs(ny), absNz = Math.abs(nz);
    if (absNx <= 1e-20 && absNy <= 1e-20 && absNz <= 1e-20) {
        // 退化多边形：回退到扇形，避免死循环。
        const fallback: Face[] = [];
        for (let i = 1; i < numVerts - 1; i++) fallback.push(createTriangleFace(0, i, i + 1));
        return fallback;
    }

    let axis = 2; // 丢弃的轴：0=x, 1=y, 2=z
    if (absNx >= absNy && absNx >= absNz) axis = 0;
    else if (absNy >= absNx && absNy >= absNz) axis = 1;

    const verts2D = new Float64Array(numVerts * 2);
    for (let i = 0; i < numVerts; i++) {
        const src = i * 3;
        const dst = i * 2;
        if (axis === 0) { verts2D[dst] = polyVerts[src + 1]; verts2D[dst + 1] = polyVerts[src + 2]; }
        else if (axis === 1) { verts2D[dst] = polyVerts[src + 2]; verts2D[dst + 1] = polyVerts[src]; }
        else { verts2D[dst] = polyVerts[src]; verts2D[dst + 1] = polyVerts[src + 1]; }
    }

    // 让 activeIndices 在当前投影平面中为逆时针（CCW）。
    let activeIndices = Array.from({ length: numVerts }, (_, i) => i);
    let signedArea2 = 0;
    for (let i = 0; i < numVerts; i++) {
        const p = activeIndices[i] * 2;
        const q = activeIndices[(i + 1) % numVerts] * 2;
        signedArea2 += verts2D[p] * verts2D[q + 1] - verts2D[q] * verts2D[p + 1];
    }
    const reversed = signedArea2 < 0;
    if (reversed) activeIndices.reverse();

    const pointInTriangle =
        /**
         * 用重心坐标判断二维点是否位于三角形内或边界上。
         * @param pIdx 待判断点在 verts2D 中的顶点索引。
         * @param aIdx 三角形第一个顶点的索引。
         * @param bIdx 三角形第二个顶点的索引。
         * @param cIdx 三角形第三个顶点的索引。
         * @returns 点位于三角形内（含容差边界）时返回 `true`。
         */
    (pIdx: number, aIdx: number, bIdx: number, cIdx: number): boolean => {
        const po = pIdx * 2, ao = aIdx * 2, bo = bIdx * 2, co = cIdx * 2;
        const v0x = verts2D[co] - verts2D[ao], v0y = verts2D[co + 1] - verts2D[ao + 1];
        const v1x = verts2D[bo] - verts2D[ao], v1y = verts2D[bo + 1] - verts2D[ao + 1];
        const v2x = verts2D[po] - verts2D[ao], v2y = verts2D[po + 1] - verts2D[ao + 1];
        const dot00 = v0x * v0x + v0y * v0y;
        const dot01 = v0x * v1x + v0y * v1y;
        const dot02 = v0x * v2x + v0y * v2y;
        const dot11 = v1x * v1x + v1y * v1y;
        const dot12 = v1x * v2x + v1y * v2y;
        const denom = dot00 * dot11 - dot01 * dot01;
        if (Math.abs(denom) <= 1e-30) return false;
        const inv = 1 / denom;
        const u = (dot11 * dot02 - dot01 * dot12) * inv;
        const v = (dot00 * dot12 - dot01 * dot02) * inv;
        const eps = 1e-10;
        return u >= -eps && v >= -eps && u + v <= 1 + eps;
    };

    const result: Face[] = [];
    const emit =
        /**
         * 输出一个三角形；若投影时翻转了绕序，则交换后两个角以还原朝向。
         * @param a 第一个角的局部索引。
         * @param b 第二个角的局部索引。
         * @param c 第三个角的局部索引。
         */
    (a: number, b: number, c: number) => {
        result.push(reversed ? createTriangleFace(a, c, b) : createTriangleFace(a, b, c));
    };

    // 计算尺度相关的 epsilon，避免极大/极小坐标下判定失真。
    let scale = 0;
    for (let i = 0; i < verts2D.length; i++) scale = Math.max(scale, Math.abs(verts2D[i]));
    const eps = Math.max(1e-12, scale * scale * 1e-12);

    let guard = numVerts * numVerts + 8;
    while (activeIndices.length > 3 && guard-- > 0) {
        const len = activeIndices.length;
        let earIndex = -1;
        for (let i = 0; i < len; i++) {
            const iPrev = (i - 1 + len) % len;
            const iNext = (i + 1) % len;
            const aIdx = activeIndices[iPrev], bIdx = activeIndices[i], cIdx = activeIndices[iNext];
            const ao = aIdx * 2, bo = bIdx * 2, co = cIdx * 2;
            const cross = (verts2D[bo] - verts2D[ao]) * (verts2D[co + 1] - verts2D[ao + 1]) -
                (verts2D[bo + 1] - verts2D[ao + 1]) * (verts2D[co] - verts2D[ao]);
            if (cross <= eps) continue; // 凹角/共线

            // 若三角形内出现重复点（桥接/退化），跳过该耳。
            let contains = false;
            for (let k = 0; k < len; k++) {
                if (k === i || k === iPrev || k === iNext) continue;
                const po = activeIndices[k] * 2;
                if ((Math.abs(verts2D[po] - verts2D[ao]) < 1e-12 && Math.abs(verts2D[po + 1] - verts2D[ao + 1]) < 1e-12) ||
                    (Math.abs(verts2D[po] - verts2D[bo]) < 1e-12 && Math.abs(verts2D[po + 1] - verts2D[bo + 1]) < 1e-12) ||
                    (Math.abs(verts2D[po] - verts2D[co]) < 1e-12 && Math.abs(verts2D[po + 1] - verts2D[co + 1]) < 1e-12)) {
                    continue;
                }
                if (pointInTriangle(activeIndices[k], aIdx, bIdx, cIdx)) {
                    contains = true;
                    break;
                }
            }
            if (!contains) {
                earIndex = i;
                break;
            }
        }

        if (earIndex < 0) {
            // 找不到标准耳：退而选择任何严格凸顶点（自相交/退化多边形兜底）。
            for (let i = 0; i < len; i++) {
                const iPrev = (i - 1 + len) % len;
                const iNext = (i + 1) % len;
                const ao = activeIndices[iPrev] * 2;
                const bo = activeIndices[i] * 2;
                const co = activeIndices[iNext] * 2;
                // 保持原有兜底判定公式（注意其使用 c-b 而非 c-a）；这是既有退化多边形兼容行为。
                const cross = (verts2D[bo] - verts2D[ao]) * (verts2D[co + 1] - verts2D[bo + 1]) -
                    (verts2D[bo + 1] - verts2D[ao + 1]) * (verts2D[co] - verts2D[bo]);
                if (cross > 0) { earIndex = i; break; }
            }
        }
        if (earIndex < 0) break;

        const lenNow = activeIndices.length;
        const iPrev = (earIndex - 1 + lenNow) % lenNow;
        const iNext = (earIndex + 1) % lenNow;
        emit(activeIndices[iPrev], activeIndices[earIndex], activeIndices[iNext]);
        activeIndices.splice(earIndex, 1);
    }

    if (activeIndices.length === 3) {
        emit(activeIndices[0], activeIndices[1], activeIndices[2]);
    } else if (activeIndices.length > 3) {
        // 极端退化情况回退扇形。
        for (let i = 1; i < activeIndices.length - 1; i++) {
            emit(activeIndices[0], activeIndices[i], activeIndices[i + 1]);
        }
    }

    return result;
}

/**
 * 网格处理工具类。
 * 提供三角化、法线计算、切线计算等通用网格处理功能。
 * @class
 */
export class MeshUtils {
    /** 法线或切线计算中复用的第一个临时向量。 */
    private static tempVec3_1 = new Vector3(0, 0, 0);
    /** 法线或切线计算中复用的第二个临时向量。 */
    private static tempVec3_2 = new Vector3(0, 0, 0);
    /** 法线或切线计算中复用的第三个临时向量。 */
    private static tempVec3_3 = new Vector3(0, 0, 0);
    /** 切线计算中复用的第四个临时向量。 */
    private static tempVec3_4 = new Vector3(0, 0, 0);
    /** 读取法线时复用的临时向量。 */
    private static tempNormal = new Vector3(0, 0, 0);

    /**
     * 三角化网格中的面。
     * @param mesh 网格对象。
     */
    public static triangulate(mesh: any): void {
        // 全部已是三角面时无需生成新数组；保留原 faces 数组引用与原 face 对象。
        let needsTriangulation = false;
        for (const face of mesh.faces) {
            if (face.vertexIndices.length > 3) {
                needsTriangulation = true;
                break;
            }
        }
        if (!needsTriangulation) return;
        const newFaces: Face[] = [];
        for (const face of mesh.faces) {
            if (face.vertexIndices.length <= 3) {
                newFaces.push(face);
                continue;
            }
            newFaces.push(...triangulateFace(face, mesh.vertices));
        }
        mesh.faces = newFaces;
    }

    /**
     * 计算网格的法线（缺失法线索引的面）。支持 Vector 数组与 xyzw TypedArray 顶点。
     * @param mesh 网格对象。
     * @param plainOutput 是否以普通 `{x,y,z}` 对象写出（加载器内部用于直接转换 TypedArray；默认输出 Vector3）。
     */
    public static calculateNormals(mesh: any, plainOutput = false): void {
        if (!mesh.normals) mesh.normals = [];
        const faces: Face[] = mesh.faces;
        // 所有面已带法线索引时本函数不产生任何修改；直接返回，避免为大型模型白算全部面法线。
        let needsAnyNormal = false;
        for (let fi = 0; fi < faces.length; fi++) {
            const face = faces[fi];
            if (!(face.vertexIndices.length >= 3 && face.normalIndices && face.normalIndices.length > 0)) {
                needsAnyNormal = true;
                break;
            }
        }
        if (!needsAnyNormal) return;

        const faceCount = faces.length;
        const faceNormals = new Float64Array(faceCount * 3);
        const va = new Float64Array(3);
        const vb = new Float64Array(3);
        const vc = new Float64Array(3);
        const tmp = new Float64Array(3);
        for (let fi = 0; fi < faceCount; fi++) {
            const face = faces[fi];
            const base = fi * 3;
            if (face.vertexIndices.length < 3) {
                faceNormals[base] = 0;
                faceNormals[base + 1] = 0;
                faceNormals[base + 2] = 0;
                continue;
            }
            readVertexXYZ(mesh.vertices, face.vertexIndices[0], va);
            readVertexXYZ(mesh.vertices, face.vertexIndices[1], vb);
            readVertexXYZ(mesh.vertices, face.vertexIndices[2], vc);
            const e1x = vb[0] - va[0], e1y = vb[1] - va[1], e1z = vb[2] - va[2];
            const e2x = vc[0] - va[0], e2y = vc[1] - va[1], e2z = vc[2] - va[2];
            normalizeXYZ(
                e1y * e2z - e1z * e2y,
                e1z * e2x - e1x * e2z,
                e1x * e2y - e1y * e2x,
                tmp
            );
            faceNormals[base] = tmp[0];
            faceNormals[base + 1] = tmp[1];
            faceNormals[base + 2] = tmp[2];
        }

        const smoothSums = new Map<string, Float64Array>();
        for (let faceIndex = 0; faceIndex < faceCount; faceIndex++) {
            const face = faces[faceIndex];
            const sg = face.smoothingGroup || 0;
            if (sg === 0) continue;
            const base = faceIndex * 3;
            const nx = faceNormals[base], ny = faceNormals[base + 1], nz = faceNormals[base + 2];
            for (const vIdx of face.vertexIndices) {
                const key = `${vIdx}_${sg}`;
                let sum = smoothSums.get(key);
                if (!sum) {
                    sum = new Float64Array(3);
                    smoothSums.set(key, sum);
                }
                sum[0] += nx;
                sum[1] += ny;
                sum[2] += nz;
            }
        }

        const makeNormal = (x: number, y: number, z: number): any => plainOutput ? { x, y, z } : new Vector3(x, y, z);
        const smoothNormals = new Map<string, any>();
        for (const [key, sum] of smoothSums) {
            normalizeXYZ(sum[0], sum[1], sum[2], tmp);
            smoothNormals.set(key, makeNormal(tmp[0], tmp[1], tmp[2]));
        }

        for (let faceIndex = 0; faceIndex < faceCount; faceIndex++) {
            const face = faces[faceIndex];
            if (face.normalIndices && face.normalIndices.length > 0) continue;
            const sg = face.smoothingGroup || 0;
            face.normalIndices = [];
            const base = faceIndex * 3;
            let flatNormal: any;
            for (const vIdx of face.vertexIndices) {
                let normal: any;
                if (sg === 0) {
                    normal = flatNormal ?? (flatNormal = makeNormal(faceNormals[base], faceNormals[base + 1], faceNormals[base + 2]));
                } else {
                    const smooth = smoothNormals.get(`${vIdx}_${sg}`);
                    normal = smooth ?? (flatNormal ?? (flatNormal = makeNormal(faceNormals[base], faceNormals[base + 1], faceNormals[base + 2])));
                }
                mesh.normals.push(normal);
                (face.normalIndices as number[]).push(mesh.normals.length - 1);
            }
        }
    }

    /**
     * 计算网格的切线。
     * @param mesh 网格对象。
     * @param plainOutput 是否以普通 `{x,y,z,w}` 对象写出（加载器内部用于直接转换 TypedArray；默认输出 Vector4）。
     */
    public static calculateTangents(mesh: any, plainOutput = false): void {
        const faces: Face[] = mesh.faces;
        const tan1Accum = new Map<string, Float64Array>();
        const tan2Accum = new Map<string, Float64Array>();
        const precomputed = new Array<any>(faces.length * 3);
        const va = new Float64Array(3);
        const vb = new Float64Array(3);
        const vc = new Float64Array(3);
        const nrm = new Float64Array(3);

        for (let f = 0; f < faces.length; f++) {
            const face = faces[f];
            if (face.vertexIndices.length < 3 || !face.textureIndices || face.textureIndices.length < 3 || !face.normalIndices || face.normalIndices.length < 3) {
                continue;
            }

            readVertexXYZ(mesh.vertices, face.vertexIndices[0], va);
            readVertexXYZ(mesh.vertices, face.vertexIndices[1], vb);
            readVertexXYZ(mesh.vertices, face.vertexIndices[2], vc);

            const uv0 = mesh.textureCoordinates[face.textureIndices[0]];
            const uv1 = mesh.textureCoordinates[face.textureIndices[1]];
            const uv2 = mesh.textureCoordinates[face.textureIndices[2]];
            if (!uv0 || !uv1 || !uv2) continue;

            const e1x = vb[0] - va[0], e1y = vb[1] - va[1], e1z = vb[2] - va[2];
            const e2x = vc[0] - va[0], e2y = vc[1] - va[1], e2z = vc[2] - va[2];

            const x1 = uv1.x - uv0.x;
            const x2 = uv2.x - uv0.x;
            const y1 = uv1.y - uv0.y;
            const y2 = uv2.y - uv0.y;
            const denom = x1 * y2 - x2 * y1;
            if (!Number.isFinite(denom) || Math.abs(denom) < 1e-20) continue;
            const r = 1.0 / denom;

            const sdirX = (y2 * e1x - y1 * e2x) * r;
            const sdirY = (y2 * e1y - y1 * e2y) * r;
            const sdirZ = (y2 * e1z - y1 * e2z) * r;
            const tdirX = (x1 * e2x - x2 * e1x) * r;
            const tdirY = (x1 * e2y - x2 * e1y) * r;
            const tdirZ = (x1 * e2z - x2 * e1z) * r;

            const sg = face.smoothingGroup || 0;
            for (let i = 0; i < 3; i++) {
                const vIdx = face.vertexIndices[i];
                const tIdx = face.textureIndices[i];
                const nIdx = face.normalIndices[i];
                if (sg === 0) {
                    // 非平滑组每个面角只被自身使用，无需分配键/Map 累积，直接算最终切线缓存到输出阶段。
                    readNormalXYZ(mesh.normals, nIdx, nrm);
                    precomputed[f * 3 + i] = buildTangentVector(
                        nrm[0], nrm[1], nrm[2],
                        // 等价于旧实现从 +0 累加 Vector3 的第一次 add：把 -0 归一为 +0。
                        0 + sdirX, 0 + sdirY, 0 + sdirZ,
                        0 + tdirX, 0 + tdirY, 0 + tdirZ,
                        plainOutput
                    );
                    continue;
                }
                const key = `${vIdx}_${tIdx}_${nIdx}_sg${sg}`;
                let tan1 = tan1Accum.get(key);
                let tan2 = tan2Accum.get(key);
                if (!tan1) {
                    tan1 = new Float64Array(3);
                    tan2 = new Float64Array(3);
                    tan1Accum.set(key, tan1);
                    tan2Accum.set(key, tan2);
                }
                tan1[0] += sdirX;
                tan1[1] += sdirY;
                tan1[2] += sdirZ;
                tan2![0] += tdirX;
                tan2![1] += tdirY;
                tan2![2] += tdirZ;
            }
        }

        if (!mesh.tangents) mesh.tangents = [];
        for (let f = 0; f < faces.length; f++) {
            const face = faces[f];
            if (face.vertexIndices.length < 3 || !face.textureIndices || face.textureIndices.length < 3 || !face.normalIndices || face.normalIndices.length < 3) continue;
            face.tangentIndices = [];
            const sg = face.smoothingGroup || 0;
            for (let i = 0; i < 3; i++) {
                const vIdx = face.vertexIndices[i];
                const tIdx = face.textureIndices[i];
                const nIdx = face.normalIndices[i];
                if (sg === 0) {
                    const tangent = precomputed[f * 3 + i] ?? (plainOutput ? { x: 1, y: 0, z: 0, w: 1 } : new Vector4(1, 0, 0, 1));
                    mesh.tangents.push(tangent);
                    (face.tangentIndices as number[]).push(mesh.tangents.length - 1);
                    continue;
                }
                const key = `${vIdx}_${tIdx}_${nIdx}_sg${sg}`;
                const t = tan1Accum.get(key);
                const t2 = tan2Accum.get(key);
                if (!t || !t2) {
                    mesh.tangents.push(plainOutput ? { x: 1, y: 0, z: 0, w: 1 } : new Vector4(1, 0, 0, 1));
                    (face.tangentIndices as number[]).push(mesh.tangents.length - 1);
                    continue;
                }
                readNormalXYZ(mesh.normals, nIdx, nrm);
                mesh.tangents.push(buildTangentVector(
                    nrm[0], nrm[1], nrm[2],
                    t[0], t[1], t[2],
                    t2[0], t2[1], t2[2],
                    plainOutput
                ));
                (face.tangentIndices as number[]).push(mesh.tangents.length - 1);
            }
        }
    }
}

export default MeshUtils;
