import { Vector3, Vector4 } from "@jyostudio/geometry";
import type { Curve, Mesh, Surface } from "../common";

/**
 * 曲线/曲面处理工具类。
 * 提供贝塞尔/B样条基矩阵、曲线/曲面点评估等功能。
 * @class
 */
export class CurveUtils {
    /**
     * 获取三次贝塞尔曲线的基矩阵。
     * @param degree 曲线的度数。
     * @returns 基矩阵数组。
     */
    public static getBezierBasis(degree: number): number[] {
        if (degree === 3) {
            return [
                -1, 3, -3, 1,
                3, -6, 3, 0,
                -3, 3, 0, 0,
                1, 0, 0, 0
            ];
        }
        return []; // 目前仅支持三次曲线
    }

    /**
     * 获取三次B样条曲线的基矩阵。
     * @param degree 曲线的度数。
     * @returns 基矩阵数组。
     */
    public static getBSplineBasis(degree: number): number[] {
        if (degree === 3) {
            return [
                -1 / 6, 3 / 6, -3 / 6, 1 / 6,
                3 / 6, -6 / 6, 3 / 6, 0,
                -3 / 6, 0, 3 / 6, 0,
                1 / 6, 4 / 6, 1 / 6, 0
            ];
        }
        return [];
    }

    /**
     * 评估曲线上的点。
     * @param t 参数值，范围 [0, 1]。
     * @param degree 曲线的度数。
     * @param basis 曲线的基矩阵。
     * @param controlPoints 控制点数组。
     * @returns 评估得到的点。
     */
    public static evaluateCurvePoint(t: number, degree: number, basis: number[], controlPoints: Vector4[]): Vector4 {
        // P(t) = T * M * G
        // T = [t^3, t^2, t, 1]
        // M = 基矩阵 (4x4)
        // G = 控制点阵列 (4)

        if (degree !== 3) return new Vector4(0, 0, 0, 1.0); // 仅三次

        const T = [t * t * t, t * t, t, 1];

        // M * G（基矩阵乘以控制点）
        // 如果存在 w，则处理齐次坐标
        const MG: { x: number, y: number, z: number, w: number }[] = [];
        for (let row = 0; row < 4; row++) {
            let x = 0, y = 0, z = 0, w = 0;
            for (let col = 0; col < 4; col++) {
                const val = basis[row * 4 + col];
                const cp = controlPoints[col];
                const cpW = cp.w;

                // 转换为齐次空间进行插值
                x += val * cp.x * cpW;
                y += val * cp.y * cpW;
                z += val * cp.z * cpW;
                w += val * cpW;
            }
            MG.push({ x, y, z, w });
        }

        // T * (M * G)
        let x = 0, y = 0, z = 0, w = 0;
        for (let i = 0; i < 4; i++) {
            x += T[i] * MG[i].x;
            y += T[i] * MG[i].y;
            z += T[i] * MG[i].z;
            w += T[i] * MG[i].w;
        }

        // 透视除法
        if (w !== 0 && Math.abs(w - 1.0) > 1e-6) {
            return new Vector4(x / w, y / w, z / w, 1.0);
        }

        return new Vector4(x, y, z, 1.0);
    }

    /**
     * 评估曲面上的点。
     * @param u U 参数值，范围 [0, 1]。
     * @param v V 参数值，范围 [0, 1]。
     * @param degU U 方向的度数。
     * @param degV V 方向的度数。
     * @param basisU U 方向的基矩阵。
     * @param basisV V 方向的基矩阵。
     * @param controlPoints 控制点二维数组。
     * @returns 评估得到的点。
     */
    public static evaluateSurfacePoint(u: number, v: number, degU: number, degV: number, basisU: number[], basisV: number[], controlPoints: Vector4[][]): Vector4 {
        if (degU !== 3 || degV !== 3) return new Vector4(0, 0, 0, 1.0);

        // U 向量
        const U = [u * u * u, u * u, u, 1];
        // V 向量
        const V = [v * v * v, v * v, v, 1];

        let x = 0, y = 0, z = 0, w = 0;

        for (let i = 0; i <= degU; i++) {
            for (let j = 0; j <= degV; j++) {
                // 计算此控制点的权重：B_i(u) * B_j(v)
                // B_i(u) = sum(U[k] * M_u[k][i])
                let b_u = 0;
                for (let k = 0; k <= degU; k++) b_u += U[k] * basisU[k * 4 + i];

                let b_v = 0;
                for (let k = 0; k <= degV; k++) b_v += V[k] * basisV[k * 4 + j];

                const weight = b_u * b_v;
                const cp = controlPoints[j][i]; // 注意：controlPoints 是 [v][u]
                const cpW = cp.w;

                x += weight * cp.x * cpW;
                y += weight * cp.y * cpW;
                z += weight * cp.z * cpW;
                w += weight * cpW;
            }
        }

        if (w !== 0 && Math.abs(w - 1.0) > 1e-6) {
            return new Vector4(x / w, y / w, z / w, 1.0);
        }
        return new Vector4(x, y, z, 1.0);
    }

    /**
     * 评估曲面上的法线。
     * @param u U 参数值，范围 [0, 1]。
     * @param v V 参数值，范围 [0, 1]。
     * @param degU U 方向的度数。
     * @param degV V 方向的度数。
     * @param basisU U 方向的基矩阵。
     * @param basisV V 方向的基矩阵。
     * @param controlPoints 控制点二维数组。
     * @returns 评估得到的法线。
     */
    public static evaluateSurfaceNormal(u: number, v: number, degU: number, degV: number, basisU: number[], basisV: number[], controlPoints: Vector4[][]): Vector3 {
        if (degU !== 3 || degV !== 3) return new Vector3(0, 1, 0);

        const U = [u * u * u, u * u, u, 1];
        const V = [v * v * v, v * v, v, 1];
        const dU = [3 * u * u, 2 * u, 1, 0];
        const dV = [3 * v * v, 2 * v, 1, 0];

        let du_x = 0, du_y = 0, du_z = 0;
        let dv_x = 0, dv_y = 0, dv_z = 0;

        for (let i = 0; i <= degU; i++) {
            for (let j = 0; j <= degV; j++) {
                // 基函数
                let b_u = 0;
                for (let k = 0; k <= degU; k++) b_u += U[k] * basisU[k * 4 + i];
                let db_u = 0;
                for (let k = 0; k <= degU; k++) db_u += dU[k] * basisU[k * 4 + i];

                let b_v = 0;
                for (let k = 0; k <= degV; k++) b_v += V[k] * basisV[k * 4 + j];
                let db_v = 0;
                for (let k = 0; k <= degV; k++) db_v += dV[k] * basisV[k * 4 + j];

                const cp = controlPoints[j][i];

                // dP/du：对 u 求导，保持 v 不变
                const w_du = db_u * b_v;
                du_x += w_du * cp.x;
                du_y += w_du * cp.y;
                du_z += w_du * cp.z;

                // dP/dv：保持 u 不变，对 v 求导
                const w_dv = b_u * db_v;
                dv_x += w_dv * cp.x;
                dv_y += w_dv * cp.y;
                dv_z += w_dv * cp.z;
            }
        }

        // 叉积
        const nx = du_y * dv_z - du_z * dv_y;
        const ny = du_z * dv_x - du_x * dv_z;
        const nz = du_x * dv_y - du_y * dv_x;

        const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
        if (len > 0) return new Vector3(nx / len, ny / len, nz / len);
        return new Vector3(0, 1, 0);
    }

    /**
     * 曲线镶嵌处理。
     * @param mesh 网格对象。
     */
    public static tessellateCurves(mesh: any): void {
        for (const curve of mesh.curves) {
            const step = curve.step || 10;
            let basis = curve.basisMatrix;

            if (!basis) {
                if (curve.type.includes("bezier")) basis = this.getBezierBasis(curve.degree);
                else if (curve.type.includes("bspline")) basis = this.getBSplineBasis(curve.degree);
            }

            if (!basis) continue;

            const numCP = curve.vertexIndices.length;
            const degree = curve.degree;
            const stride = curve.type.includes("bezier") ? degree : 1;

            for (let i = 0; i + degree < numCP; i += stride) {
                const controlPoints = curve.vertexIndices.slice(i, i + degree + 1).map((idx: number) => mesh.vertices[idx]);

                let prevIdx = -1;
                for (let j = 0; j <= step; j++) {
                    const t = j / step;
                    const pt = this.evaluateCurvePoint(t, degree, basis, controlPoints);

                    mesh.vertices.push(pt);
                    const newIdx = mesh.vertices.length - 1;

                    if (prevIdx !== -1) {
                        mesh.lines.push([prevIdx, newIdx]);
                    }
                    prevIdx = newIdx;
                }
            }
        }
    }

    /**
     * 曲面镶嵌处理。
     * @param mesh 网格对象。
     */
    public static tessellateSurfaces(mesh: any): void {
        for (const surf of mesh.surfaces) {
            const stepU = surf.stepU || 10;
            const stepV = surf.stepV || 10;

            let basisU = surf.basisMatrixU;
            if (!basisU) {
                if (surf.type.includes("bezier")) basisU = this.getBezierBasis(surf.degreeU);
                else if (surf.type.includes("bspline")) basisU = this.getBSplineBasis(surf.degreeU);
            }

            let basisV = surf.basisMatrixV;
            if (!basisV) {
                if (surf.type.includes("bezier")) basisV = this.getBezierBasis(surf.degreeV);
                else if (surf.type.includes("bspline")) basisV = this.getBSplineBasis(surf.degreeV);
            }

            if (!basisU || !basisV) continue;

            const degreeU = surf.degreeU;
            const degreeV = surf.degreeV;

            const numU = degreeU + 1;
            const numV = degreeV + 1;

            if (surf.vertexIndices.length !== numU * numV) continue;

            const controlPoints: Vector4[][] = [];
            for (let v = 0; v < numV; v++) {
                const row: Vector4[] = [];
                for (let u = 0; u < numU; u++) {
                    const idx = surf.vertexIndices[v * numU + u];
                    row.push(mesh.vertices[idx]);
                }
                controlPoints.push(row);
            }

            const grid: { v: number, t: number, n: number }[][] = [];

            for (let iv = 0; iv <= stepV; iv++) {
                const row: { v: number, t: number, n: number }[] = [];
                const v = iv / stepV;
                for (let iu = 0; iu <= stepU; iu++) {
                    const u = iu / stepU;

                    // 位置
                    const pt = this.evaluateSurfacePoint(u, v, degreeU, degreeV, basisU, basisV, controlPoints);
                    mesh.vertices.push(pt);
                    const vIdx = mesh.vertices.length - 1;

                    // 纹理坐标
                    const paramU = surf.startParamU + u * (surf.endParamU - surf.startParamU);
                    const paramV = surf.startParamV + v * (surf.endParamV - surf.startParamV);
                    mesh.textureCoordinates.push(new Vector3(paramU, paramV, 0));
                    const tIdx = mesh.textureCoordinates.length - 1;

                    // 法线
                    const normal = this.evaluateSurfaceNormal(u, v, degreeU, degreeV, basisU, basisV, controlPoints);
                    mesh.normals.push(normal);
                    const nIdx = mesh.normals.length - 1;

                    row.push({ v: vIdx, t: tIdx, n: nIdx });
                }
                grid.push(row);
            }

            for (let iv = 0; iv < stepV; iv++) {
                for (let iu = 0; iu < stepU; iu++) {
                    const p0 = grid[iv][iu];
                    const p1 = grid[iv][iu + 1];
                    const p2 = grid[iv + 1][iu];
                    const p3 = grid[iv + 1][iu + 1];

                    // 三角形 1: p0, p1, p2
                    mesh.faces.push({
                        vertexIndices: [p0.v, p1.v, p2.v],
                        textureIndices: [p0.t, p1.t, p2.t],
                        normalIndices: [p0.n, p1.n, p2.n],
                        tangentIndices: []
                    });

                    // 三角形 2: p1, p3, p2
                    mesh.faces.push({
                        vertexIndices: [p1.v, p3.v, p2.v],
                        textureIndices: [p1.t, p3.t, p2.t],
                        normalIndices: [p1.n, p3.n, p2.n],
                        tangentIndices: []
                    });
                }
            }
        }
    }
}

export default CurveUtils;
