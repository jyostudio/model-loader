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
    const polyVerts: {
        /** 投影前顶点的 X 坐标。 */
        x: number;
        /** 投影前顶点的 Y 坐标。 */
        y: number;
        /** 投影前顶点的 Z 坐标。 */
        z: number
    }[] = new Array(numVerts);
    const temp = new Vector3(0, 0, 0);
    for (let i = 0; i < numVerts; i++) {
        readVertex(vertices, indices[i], temp);
        polyVerts[i] = { x: temp.x, y: temp.y, z: temp.z };
    }

    let nx = 0, ny = 0, nz = 0;
    for (let i = 0; i < numVerts; i++) {
        const v1 = polyVerts[i];
        const v2 = polyVerts[(i + 1) % numVerts];
        nx += (v1.y - v2.y) * (v1.z + v2.z);
        ny += (v1.z - v2.z) * (v1.x + v2.x);
        nz += (v1.x - v2.x) * (v1.y + v2.y);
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

    const verts2D: {
        /** 投影到所选平面后的 X 坐标。 */
        x: number;
        /** 投影到所选平面后的 Y 坐标。 */
        y: number
    }[] = new Array(numVerts);
    for (let i = 0; i < numVerts; i++) {
        const v = polyVerts[i];
        if (axis === 0) verts2D[i] = { x: v.y, y: v.z };
        else if (axis === 1) verts2D[i] = { x: v.z, y: v.x };
        else verts2D[i] = { x: v.x, y: v.y };
    }

    // 让 activeIndices 在当前投影平面中为逆时针（CCW）。
    let activeIndices = Array.from({ length: numVerts }, (_, i) => i);
    let signedArea2 = 0;
    for (let i = 0; i < numVerts; i++) {
        const p = verts2D[activeIndices[i]];
        const q = verts2D[activeIndices[(i + 1) % numVerts]];
        signedArea2 += p.x * q.y - q.x * p.y;
    }
    const reversed = signedArea2 < 0;
    if (reversed) activeIndices.reverse();

    const pointInTriangle =
        /**
         * 用重心坐标判断二维点是否位于三角形内或边界上。
         * @param p 待判断的二维点。
         * @param a 三角形的第一个顶点。
         * @param b 三角形的第二个顶点。
         * @param c 三角形的第三个顶点。
         * @returns 点位于三角形内（含容差边界）时返回 `true`。
         */
    (p: {
        /** 待判断点的 X 坐标。 */
        x: number;
        /** 待判断点的 Y 坐标。 */
        y: number
    }, a: {
        /** 三角形的 X 坐标。 */
        x: number;
        /** 三角形的 Y 坐标。 */
        y: number
    }, b: {
        /** 三角形的 X 坐标。 */
        x: number;
        /** 三角形的 Y 坐标。 */
        y: number
    }, c: {
        /** 三角形的 X 坐标。 */
        x: number;
        /** 三角形的 Y 坐标。 */
        y: number
    }): boolean => {
        const v0x = c.x - a.x, v0y = c.y - a.y;
        const v1x = b.x - a.x, v1y = b.y - a.y;
        const v2x = p.x - a.x, v2y = p.y - a.y;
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
    for (const p of verts2D) scale = Math.max(scale, Math.abs(p.x), Math.abs(p.y));
    const eps = Math.max(1e-12, scale * scale * 1e-12);

    let guard = numVerts * numVerts + 8;
    while (activeIndices.length > 3 && guard-- > 0) {
        const len = activeIndices.length;
        let earIndex = -1;
        for (let i = 0; i < len; i++) {
            const iPrev = (i - 1 + len) % len;
            const iNext = (i + 1) % len;
            const aIdx = activeIndices[iPrev], bIdx = activeIndices[i], cIdx = activeIndices[iNext];
            const a = verts2D[aIdx], b = verts2D[bIdx], c = verts2D[cIdx];
            const cross = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
            if (cross <= eps) continue; // 凹角/共线

            // 若三角形内出现重复点（桥接/退化），跳过该耳。
            let contains = false;
            for (let k = 0; k < len; k++) {
                if (k === i || k === iPrev || k === iNext) continue;
                const p = verts2D[activeIndices[k]];
                if ((Math.abs(p.x - a.x) < 1e-12 && Math.abs(p.y - a.y) < 1e-12) ||
                    (Math.abs(p.x - b.x) < 1e-12 && Math.abs(p.y - b.y) < 1e-12) ||
                    (Math.abs(p.x - c.x) < 1e-12 && Math.abs(p.y - c.y) < 1e-12)) {
                    continue;
                }
                if (pointInTriangle(p, a, b, c)) {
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
                const a = verts2D[activeIndices[iPrev]];
                const b = verts2D[activeIndices[i]];
                const c = verts2D[activeIndices[iNext]];
                const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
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
     */
    public static calculateNormals(mesh: any): void {
        if (!mesh.normals) mesh.normals = [];
        const faceNormals: Vector3[] = [];
        for (const face of mesh.faces) {
            if (face.vertexIndices.length < 3) {
                faceNormals.push(new Vector3(0, 0, 0));
                continue;
            }
            readVertex(mesh.vertices, face.vertexIndices[0], this.tempVec3_1);
            readVertex(mesh.vertices, face.vertexIndices[1], this.tempVec3_2);
            readVertex(mesh.vertices, face.vertexIndices[2], this.tempVec3_3);
            Vector3.subtract(this.tempVec3_2, this.tempVec3_1, this.tempVec3_2);
            Vector3.subtract(this.tempVec3_3, this.tempVec3_1, this.tempVec3_3);
            const normal = new Vector3(0, 0, 0);
            Vector3.cross(this.tempVec3_2, this.tempVec3_3, normal);
            Vector3.normalizeSafe(normal, undefined, normal);
            faceNormals.push(normal);
        }

        const smoothNormals: { [key: string]: Vector3 } = {};
        mesh.faces.forEach((face: Face, faceIndex: number) => {
            const sg = face.smoothingGroup || 0;
            if (sg === 0) return;
            const normal = faceNormals[faceIndex];
            for (const vIdx of face.vertexIndices) {
                const key = `${vIdx}_${sg}`;
                if (!smoothNormals[key]) smoothNormals[key] = new Vector3(0, 0, 0);
                Vector3.add(smoothNormals[key], normal, smoothNormals[key]);
            }
        });

        for (const key in smoothNormals) {
            Vector3.normalizeSafe(smoothNormals[key], undefined, smoothNormals[key]);
        }

        mesh.faces.forEach((face: Face, faceIndex: number) => {
            if (face.normalIndices && face.normalIndices.length > 0) return;
            const sg = face.smoothingGroup || 0;
            face.normalIndices = [];
            for (const vIdx of face.vertexIndices) {
                let normal: Vector3;
                if (sg === 0) normal = faceNormals[faceIndex];
                else normal = smoothNormals[`${vIdx}_${sg}`] || faceNormals[faceIndex];
                mesh.normals.push(normal);
                (face.normalIndices as number[]).push(mesh.normals.length - 1);
            }
        });
    }

    /**
     * 计算网格的切线。
     * @param mesh 网格对象。
     */
    public static calculateTangents(mesh: any): void {
        const tan1Accum: { [key: string]: Vector3 } = {};
        const tan2Accum: { [key: string]: Vector3 } = {};

        for (let f = 0; f < mesh.faces.length; f++) {
            const face = mesh.faces[f];
            if (face.vertexIndices.length < 3 || !face.textureIndices || face.textureIndices.length < 3 || !face.normalIndices || face.normalIndices.length < 3) {
                continue;
            }

            readVertex(mesh.vertices, face.vertexIndices[0], this.tempVec3_1);
            readVertex(mesh.vertices, face.vertexIndices[1], this.tempVec3_2);
            readVertex(mesh.vertices, face.vertexIndices[2], this.tempVec3_3);

            const uv0 = mesh.textureCoordinates[face.textureIndices[0]];
            const uv1 = mesh.textureCoordinates[face.textureIndices[1]];
            const uv2 = mesh.textureCoordinates[face.textureIndices[2]];
            if (!uv0 || !uv1 || !uv2) continue;

            Vector3.subtract(this.tempVec3_2, this.tempVec3_1, this.tempVec3_2);
            Vector3.subtract(this.tempVec3_3, this.tempVec3_1, this.tempVec3_3);

            const x1 = uv1.x - uv0.x;
            const x2 = uv2.x - uv0.x;
            const y1 = uv1.y - uv0.y;
            const y2 = uv2.y - uv0.y;
            const denom = x1 * y2 - x2 * y1;
            if (!Number.isFinite(denom) || Math.abs(denom) < 1e-20) continue;
            const r = 1.0 / denom;

            const sdir = this.tempVec3_4;
            sdir.x = (y2 * this.tempVec3_2.x - y1 * this.tempVec3_3.x) * r;
            sdir.y = (y2 * this.tempVec3_2.y - y1 * this.tempVec3_3.y) * r;
            sdir.z = (y2 * this.tempVec3_2.z - y1 * this.tempVec3_3.z) * r;

            const tdir = new Vector3(
                (x1 * this.tempVec3_3.x - x2 * this.tempVec3_2.x) * r,
                (x1 * this.tempVec3_3.y - x2 * this.tempVec3_2.y) * r,
                (x1 * this.tempVec3_3.z - x2 * this.tempVec3_2.z) * r
            );

            const sg = face.smoothingGroup || 0;
            for (let i = 0; i < 3; i++) {
                const vIdx = face.vertexIndices[i];
                const tIdx = face.textureIndices[i];
                const nIdx = face.normalIndices[i];
                const key = sg === 0
                    ? `${vIdx}_${tIdx}_${nIdx}_f${f}_${i}`
                    : `${vIdx}_${tIdx}_${nIdx}_sg${sg}`;
                if (!tan1Accum[key]) {
                    tan1Accum[key] = new Vector3(0, 0, 0);
                    tan2Accum[key] = new Vector3(0, 0, 0);
                }
                Vector3.add(tan1Accum[key], sdir, tan1Accum[key]);
                Vector3.add(tan2Accum[key], tdir, tan2Accum[key]);
            }
        }

        if (!mesh.tangents) mesh.tangents = [];
        mesh.faces.forEach((face: Face, f: number) => {
            if (face.vertexIndices.length < 3 || !face.textureIndices || face.textureIndices.length < 3 || !face.normalIndices || face.normalIndices.length < 3) return;
            face.tangentIndices = [];
            const sg = face.smoothingGroup || 0;
            for (let i = 0; i < 3; i++) {
                const vIdx = face.vertexIndices[i];
                const tIdx = face.textureIndices[i];
                const nIdx = face.normalIndices[i];
                const key = sg === 0
                    ? `${vIdx}_${tIdx}_${nIdx}_f${f}_${i}`
                    : `${vIdx}_${tIdx}_${nIdx}_sg${sg}`;
                const t = tan1Accum[key];
                const t2 = tan2Accum[key];
                const n = readNormal(mesh.normals, nIdx, this.tempNormal);
                if (!t || !t2) {
                    mesh.tangents.push(new Vector4(1, 0, 0, 1));
                    (face.tangentIndices as number[]).push(mesh.tangents.length - 1);
                    continue;
                }
                const dotNT = Vector3.dot(n, t);
                Vector3.multiply(n, dotNT, this.tempVec3_1);
                Vector3.subtract(t, this.tempVec3_1, this.tempVec3_2);
                Vector3.normalizeSafe(this.tempVec3_2, undefined, this.tempVec3_3);
                const tangent = this.tempVec3_3;
                if (Vector3.isZero(tangent, 1e-12)) {
                    mesh.tangents.push(new Vector4(1, 0, 0, 1));
                } else {
                    Vector3.cross(n, t, this.tempVec3_4);
                    const w = (Vector3.dot(this.tempVec3_4, t2) < 0.0) ? -1.0 : 1.0;
                    mesh.tangents.push(new Vector4(tangent.x, tangent.y, tangent.z, w));
                }
                (face.tangentIndices as number[]).push(mesh.tangents.length - 1);
            }
        });
    }
}

export default MeshUtils;
