import { Vector3, Vector4 } from "@jyostudio/geometry";
import type { Face, Mesh } from "../common";

/**
 * 网格处理工具类。
 * 提供三角化、法线计算、切线计算等通用网格处理功能。
 * @class
 */
export class MeshUtils {
    // 临时向量，用于计算
    private static tempVec3_1 = new Vector3(0, 0, 0);
    private static tempVec3_2 = new Vector3(0, 0, 0);
    private static tempVec3_3 = new Vector3(0, 0, 0);
    private static tempVec3_4 = new Vector3(0, 0, 0);

    /**
     * 三角化网格中的面（扇形三角化）。
     * @param mesh 网格对象。
     */
    public static triangulate(mesh: any): void {
        const newFaces: Face[] = [];
        for (const face of mesh.faces) {
            if (face.vertexIndices.length <= 3) {
                newFaces.push(face);
                continue;
            }

            // 简单的扇形三角化
            const v0 = face.vertexIndices[0];
            const t0 = face.textureIndices[0];
            const n0 = face.normalIndices[0];

            for (let i = 1; i < face.vertexIndices.length - 1; i++) {
                const newFace: Face = {
                    vertexIndices: [v0, face.vertexIndices[i], face.vertexIndices[i + 1]],
                    textureIndices: [],
                    normalIndices: [],
                    tangentIndices: [],
                    material: face.material,
                    map: face.map,
                    group: face.group,
                    smoothingGroup: face.smoothingGroup,
                    mergingGroup: face.mergingGroup,
                    lod: face.lod,
                    bevel: face.bevel,
                    colorInterpolation: face.colorInterpolation,
                    dissolveInterpolation: face.dissolveInterpolation
                };

                if (face.textureIndices.length > 0) {
                    newFace.textureIndices = [t0, face.textureIndices[i], face.textureIndices[i + 1]];
                }
                if (face.normalIndices.length > 0) {
                    newFace.normalIndices = [n0, face.normalIndices[i], face.normalIndices[i + 1]];
                }
                newFaces.push(newFace);
            }
        }
        mesh.faces = newFaces;
    }

    /**
     * 计算网格的法线。
     * @param mesh 网格对象。
     */
    public static calculateNormals(mesh: any): void {
        // 1. 计算面法线
        const faceNormals: Vector3[] = [];
        for (const face of mesh.faces) {
            const v0 = mesh.vertices[face.vertexIndices[0]];
            const v1 = mesh.vertices[face.vertexIndices[1]];
            const v2 = mesh.vertices[face.vertexIndices[2]];

            const v0_3 = new Vector3(v0.x, v0.y, v0.z);
            const v1_3 = new Vector3(v1.x, v1.y, v1.z);
            const v2_3 = new Vector3(v2.x, v2.y, v2.z);

            Vector3.subtract(v1_3, v0_3, this.tempVec3_1);
            Vector3.subtract(v2_3, v0_3, this.tempVec3_2);
            Vector3.cross(this.tempVec3_1, this.tempVec3_2, this.tempVec3_3);
            const normal = new Vector3(0, 0, 0);
            Vector3.normalize(this.tempVec3_3, normal);
            faceNormals.push(normal);
        }

        // 2. 累积平滑组的法线
        // 键: vertexIndex_smoothingGroup
        const smoothNormals: { [key: string]: Vector3 } = {};

        mesh.faces.forEach((face: Face, faceIndex: number) => {
            const sg = face.smoothingGroup || 0;
            if (sg === 0) return; // 平面着色，稍后处理

            const normal = faceNormals[faceIndex];
            for (const vIdx of face.vertexIndices) {
                const key = `${vIdx}_${sg}`;
                if (!smoothNormals[key]) {
                    smoothNormals[key] = new Vector3(0, 0, 0);
                }
                Vector3.add(smoothNormals[key], normal, smoothNormals[key]);
            }
        });

        // 归一化累积的法线
        for (const key in smoothNormals) {
            Vector3.normalize(smoothNormals[key], smoothNormals[key]);
        }

        // 3. 将法线分配给面
        mesh.faces.forEach((face: Face, faceIndex: number) => {
            // 仅在缺失时生成
            if (face.normalIndices.length > 0) return;

            const sg = face.smoothingGroup || 0;

            face.normalIndices = [];
            for (const vIdx of face.vertexIndices) {
                let normal: Vector3;
                if (sg === 0) {
                    // 平面着色：使用面法线
                    normal = faceNormals[faceIndex];
                } else {
                    // 平滑着色
                    normal = smoothNormals[`${vIdx}_${sg}`];
                    if (!normal) normal = faceNormals[faceIndex]; // 回退
                }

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
        // 累积切线和副切线的临时存储
        // 键: vertexIndex_textureIndex_normalIndex_smoothingGroup
        const tan1Accum: { [key: string]: Vector3 } = {};
        const tan2Accum: { [key: string]: Vector3 } = {};

        for (let f = 0; f < mesh.faces.length; f++) {
            const face = mesh.faces[f];
            if (face.vertexIndices.length < 3 || face.textureIndices.length < 3 || face.normalIndices.length < 3) {
                continue;
            }

            const v0 = mesh.vertices[face.vertexIndices[0]];
            const v1 = mesh.vertices[face.vertexIndices[1]];
            const v2 = mesh.vertices[face.vertexIndices[2]];

            const v0_3 = new Vector3(v0.x, v0.y, v0.z);
            const v1_3 = new Vector3(v1.x, v1.y, v1.z);
            const v2_3 = new Vector3(v2.x, v2.y, v2.z);

            const uv0 = mesh.textureCoordinates[face.textureIndices[0]];
            const uv1 = mesh.textureCoordinates[face.textureIndices[1]];
            const uv2 = mesh.textureCoordinates[face.textureIndices[2]];

            Vector3.subtract(v1_3, v0_3, this.tempVec3_1);
            Vector3.subtract(v2_3, v0_3, this.tempVec3_2);

            const x1 = uv1.x - uv0.x;
            const x2 = uv2.x - uv0.x;
            const y1 = uv1.y - uv0.y;
            const y2 = uv2.y - uv0.y;

            const r = 1.0 / (x1 * y2 - x2 * y1);

            if (!isFinite(r)) continue;

            const sdir = this.tempVec3_3;
            sdir.x = (y2 * this.tempVec3_1.x - y1 * this.tempVec3_2.x) * r;
            sdir.y = (y2 * this.tempVec3_1.y - y1 * this.tempVec3_2.y) * r;
            sdir.z = (y2 * this.tempVec3_1.z - y1 * this.tempVec3_2.z) * r;

            const tdir = this.tempVec3_4;
            tdir.x = (x1 * this.tempVec3_2.x - x2 * this.tempVec3_1.x) * r;
            tdir.y = (x1 * this.tempVec3_2.y - x2 * this.tempVec3_1.y) * r;
            tdir.z = (x1 * this.tempVec3_2.z - x2 * this.tempVec3_1.z) * r;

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

        // 将切线分配给面
        mesh.faces.forEach((face: Face, f: number) => {
            if (face.vertexIndices.length < 3 || face.textureIndices.length < 3 || face.normalIndices.length < 3) {
                return;
            }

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
                const n = mesh.normals[nIdx];

                if (!t || !t2 || !n) {
                    mesh.tangents.push(new Vector4(1, 0, 0, 1));
                    (face.tangentIndices as number[]).push(mesh.tangents.length - 1);
                    continue;
                }

                // 格拉姆-施密特正交化
                const dotNT = Vector3.dot(n, t);
                Vector3.multiply(n, dotNT, this.tempVec3_1);
                Vector3.subtract(t, this.tempVec3_1, this.tempVec3_2);
                Vector3.normalize(this.tempVec3_2, this.tempVec3_3);
                const tangent = this.tempVec3_3;

                // 计算手性
                Vector3.cross(n, t, this.tempVec3_4);
                const w = (Vector3.dot(this.tempVec3_4, t2) < 0.0) ? -1.0 : 1.0;

                mesh.tangents.push(new Vector4(tangent.x, tangent.y, tangent.z, w));
                (face.tangentIndices as number[]).push(mesh.tangents.length - 1);
            }
        });
    }
}

export default MeshUtils;
