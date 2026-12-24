/**
 * glTF 缺失属性生成：平面/平滑法线与标准切线推导。
 *
 * - 平面法线（glTF 规范缺省语义）：每个三角面独立法线，索引共享几何会被展开为
 *   非索引（每面 3 个顶点）并同步复制所有顶点属性、蒙皮影响与 morph 增量。
 * - 平滑法线：按三角面面积加权的顶点法线（保留原索引/顶点数）。
 * - 切线：按 UV 面积加权累加的标准切线推导 + Gram-Schmidt 正交化 + 手性 w。
 *   切线 xyz 为单位长度；UV 退化时选择与法线正交的确定性备用切线（w=+1）。
 */

/** glTF 图元模式：独立三角形。 */
export const MODE_TRIANGLES = 4;
/** glTF 图元模式：三角形条带。 */
export const MODE_TRIANGLE_STRIP = 5;
/** glTF 图元模式：三角形扇。 */
export const MODE_TRIANGLE_FAN = 6;

/** 展开后每个顶点使用的稀疏蒙皮影响数据。 */
export interface GenerationInfluences {
    /** 各顶点在影响数组中的区间起点；最后一项为总影响数。 */
    offsets: Uint32Array;
    /** 按顶点影响区间拼接的关节索引。 */
    jointIndices: Uint32Array;
    /** 与关节索引一一对应的蒙皮权重。 */
    jointWeights: Float32Array;
}

/** 单个 morph target 的顶点属性增量。 */
export interface GenerationTarget {
    /** 位置增量数组，每个顶点三个分量。 */
    positions?: Float32Array;
    /** 法线增量数组，每个顶点三个分量。 */
    normals?: Float32Array;
    /** 切线增量数组，每个顶点四个分量。 */
    tangents?: Float32Array;
}

/** 用于生成法线和切线的三角几何快照。 */
export interface GenerationGeometry {
    /** 图元拓扑模式常量。 */
    mode: number;
    /** 顶点数量。 */
    vertexCount: number;
    /** 顶点位置数组，每个顶点包含三个浮点分量。 */
    positions: Float32Array;
    /** 顶点法线数组，每个顶点三个分量；缺失时表示待生成。 */
    normals?: Float32Array;
    /** 顶点切线数组，每个顶点四个分量（xyz 与手性 w）。 */
    tangents?: Float32Array;
    /** 按 UV 通道编号索引的二维纹理坐标数组。 */
    uvs: Map<number, Float32Array>;
    /** 顶点 RGB 颜色数组，每个顶点三个分量。 */
    colors?: Float32Array;
    /** 顶点透明度数组，每个顶点一个分量。 */
    colorAlphas?: Float32Array;
    /** 按图元模式排列的顶点索引数组。 */
    indices: Uint32Array;
    /** 蒙皮影响数据；几何不包含蒙皮时为 `null`。 */
    influences: GenerationInfluences | null;
    /** morph target 增量列表，顺序与网格定义一致。 */
    targets: GenerationTarget[];
}

/**
 * 判断图元模式是否为可生成法线或切线的三角模式。
 * @param mode glTF 图元拓扑模式常量。
 */
export function isTriangleMode(mode: number): boolean {
    return mode === MODE_TRIANGLES || mode === MODE_TRIANGLE_STRIP || mode === MODE_TRIANGLE_FAN;
}

/**
 * 计算三角模式展开后的三角形数量；非三角模式返回 0。
 * @param mode glTF 图元拓扑模式常量。
 * @param indexCount 图元索引数量。
 */
export function triangleCountFor(mode: number, indexCount: number): number {
    if (mode === MODE_TRIANGLES) return Math.floor(indexCount / 3);
    if (mode === MODE_TRIANGLE_STRIP || mode === MODE_TRIANGLE_FAN) return Math.max(0, indexCount - 2);
    return 0;
}

/**
 * 将三角模式索引展开为每三个角点一组的连续三角形索引，并保持对应绕序。
 * @param mode glTF 图元拓扑模式常量。
 * @param indices 图元原始顶点索引数组。
 */
export function expandTriangleIndices(mode: number, indices: Uint32Array): Uint32Array {
    if (mode === MODE_TRIANGLES) {
        const count = Math.floor(indices.length / 3) * 3;
        return indices.length === count ? indices : indices.slice(0, count);
    }
    const triangles = triangleCountFor(mode, indices.length);
    const out = new Uint32Array(triangles * 3);
    let o = 0;
    if (mode === MODE_TRIANGLE_STRIP) {
        for (let i = 0; i + 2 < indices.length; i++) {
            if ((i & 1) === 0) {
                out[o++] = indices[i];
                out[o++] = indices[i + 1];
                out[o++] = indices[i + 2];
            } else {
                out[o++] = indices[i + 1];
                out[o++] = indices[i];
                out[o++] = indices[i + 2];
            }
        }
    } else if (mode === MODE_TRIANGLE_FAN) {
        for (let i = 1; i + 1 < indices.length; i++) {
            out[o++] = indices[0];
            out[o++] = indices[i];
            out[o++] = indices[i + 1];
        }
    }
    return out;
}

/**
 * 计算由三个顶点索引确定的三角面单位法线；退化三角形回退为 +Z。
 * @param px 顶点位置数组，每个顶点包含三个分量。
 * @param ax 第一个顶点的索引。
 * @param bx 第二个顶点的索引。
 * @param cx 第三个顶点的索引。
 */
function faceNormal(
    px: Float32Array, ax: number, bx: number, cx: number
): [number, number, number] {
    const axp = ax * 3, bxp = bx * 3, cxp = cx * 3;
    const e1x = px[bxp] - px[axp];
    const e1y = px[bxp + 1] - px[axp + 1];
    const e1z = px[bxp + 2] - px[axp + 2];
    const e2x = px[cxp] - px[axp];
    const e2y = px[cxp + 1] - px[axp + 1];
    const e2z = px[cxp + 2] - px[axp + 2];
    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;
    const len = Math.hypot(nx, ny, nz);
    if (!(len > 1e-20)) return [0, 0, 1];
    nx /= len; ny /= len; nz /= len;
    return [nx, ny, nz];
}

/**
 * 平面法线生成 + 顶点展开（每面独立 3 顶点）。非三角模式原样返回。
 * 返回的几何 mode 归一化为 TRIANGLES，索引为顺序数组 [0..3T-1]。
 * @param geometry 待生成平面法线的三角几何数据。
 */
export function generateFlatNormals(geometry: GenerationGeometry): GenerationGeometry {
    if (!isTriangleMode(geometry.mode)) return geometry;
    const corners = expandTriangleIndices(geometry.mode, geometry.indices);
    const triangles = Math.floor(corners.length / 3);
    const newVertexCount = triangles * 3;
    const normals = new Float32Array(newVertexCount * 3);
    if (newVertexCount === 0) {
        return { ...geometry, mode: MODE_TRIANGLES, vertexCount: 0, indices: new Uint32Array(0), normals };
    }

    const positions = new Float32Array(newVertexCount * 3);
    const tangents = geometry.tangents ? new Float32Array(newVertexCount * 4) : undefined;
    const colors = geometry.colors ? new Float32Array(newVertexCount * 3) : undefined;
    const colorAlphas = geometry.colorAlphas ? new Float32Array(newVertexCount) : undefined;
    const uvOut = new Map<number, Float32Array>();
    for (const [channel, src] of geometry.uvs) uvOut.set(channel, new Float32Array(newVertexCount * 2));

    const targets: GenerationTarget[] = geometry.targets.map(target => ({
        ...(target.positions ? { positions: new Float32Array(newVertexCount * 3) } : {}),
        ...(target.normals ? { normals: new Float32Array(newVertexCount * 3) } : {}),
        ...(target.tangents ? { tangents: new Float32Array(newVertexCount * 4) } : {})
    }));

    let influences: GenerationInfluences | null = null;
    if (geometry.influences) {
        const old = geometry.influences;
        const offsets = new Uint32Array(newVertexCount + 1);
        // 先计算新影响总数，分配精确大小
        let total = 0;
        for (let i = 0; i < newVertexCount; i++) {
            total += old.offsets[corners[i] + 1] - old.offsets[corners[i]];
        }
        const jointIndices = new Uint32Array(total);
        const jointWeights = new Float32Array(total);
        let cursor = 0;
        for (let i = 0; i < newVertexCount; i++) {
            const src = corners[i];
            offsets[i] = cursor;
            const start = old.offsets[src];
            const end = old.offsets[src + 1];
            for (let k = start; k < end; k++) {
                jointIndices[cursor] = old.jointIndices[k];
                jointWeights[cursor] = old.jointWeights[k];
                cursor++;
            }
        }
        offsets[newVertexCount] = cursor;
        influences = { offsets, jointIndices, jointWeights };
    }

    for (let t = 0; t < triangles; t++) {
        const a = corners[t * 3], b = corners[t * 3 + 1], c = corners[t * 3 + 2];
        const n = faceNormal(geometry.positions, a, b, c);
        for (let k = 0; k < 3; k++) {
            const src = corners[t * 3 + k];
            const dst = t * 3 + k;
            positions[dst * 3] = geometry.positions[src * 3];
            positions[dst * 3 + 1] = geometry.positions[src * 3 + 1];
            positions[dst * 3 + 2] = geometry.positions[src * 3 + 2];
            normals[dst * 3] = n[0];
            normals[dst * 3 + 1] = n[1];
            normals[dst * 3 + 2] = n[2];
            if (tangents && geometry.tangents) {
                tangents[dst * 4] = geometry.tangents[src * 4];
                tangents[dst * 4 + 1] = geometry.tangents[src * 4 + 1];
                tangents[dst * 4 + 2] = geometry.tangents[src * 4 + 2];
                tangents[dst * 4 + 3] = geometry.tangents[src * 4 + 3];
            }
            if (colors && geometry.colors) {
                colors[dst * 3] = geometry.colors[src * 3];
                colors[dst * 3 + 1] = geometry.colors[src * 3 + 1];
                colors[dst * 3 + 2] = geometry.colors[src * 3 + 2];
            }
            if (colorAlphas && geometry.colorAlphas) colorAlphas[dst] = geometry.colorAlphas[src];
            for (const [channel, srcUv] of geometry.uvs) {
                const dstUv = uvOut.get(channel)!;
                dstUv[dst * 2] = srcUv[src * 2];
                dstUv[dst * 2 + 1] = srcUv[src * 2 + 1];
            }
            for (let mt = 0; mt < targets.length; mt++) {
                const tgtOut = targets[mt];
                const tgtSrc = geometry.targets[mt];
                if (tgtOut.positions && tgtSrc.positions) {
                    tgtOut.positions[dst * 3] = tgtSrc.positions[src * 3];
                    tgtOut.positions[dst * 3 + 1] = tgtSrc.positions[src * 3 + 1];
                    tgtOut.positions[dst * 3 + 2] = tgtSrc.positions[src * 3 + 2];
                }
                if (tgtOut.normals && tgtSrc.normals) {
                    tgtOut.normals[dst * 3] = tgtSrc.normals[src * 3];
                    tgtOut.normals[dst * 3 + 1] = tgtSrc.normals[src * 3 + 1];
                    tgtOut.normals[dst * 3 + 2] = tgtSrc.normals[src * 3 + 2];
                }
                if (tgtOut.tangents && tgtSrc.tangents) {
                    tgtOut.tangents[dst * 4] = tgtSrc.tangents[src * 4];
                    tgtOut.tangents[dst * 4 + 1] = tgtSrc.tangents[src * 4 + 1];
                    tgtOut.tangents[dst * 4 + 2] = tgtSrc.tangents[src * 4 + 2];
                    tgtOut.tangents[dst * 4 + 3] = tgtSrc.tangents[src * 4 + 3];
                }
            }
        }
    }

    let sequential: Uint32Array;
    if (corners.length === newVertexCount) {
        sequential = new Uint32Array(newVertexCount);
        for (let i = 0; i < newVertexCount; i++) sequential[i] = i;
    } else {
        sequential = new Uint32Array(0);
    }
    return {
        mode: MODE_TRIANGLES,
        vertexCount: newVertexCount,
        positions,
        normals,
        ...(tangents ? { tangents } : {}),
        uvs: uvOut,
        ...(colors ? { colors } : {}),
        ...(colorAlphas ? { colorAlphas } : {}),
        indices: sequential,
        influences,
        targets
    };
}

/**
 * 生成按三角面面积加权的平滑顶点法线，不改变顶点数量与索引；非三角模式原样返回。
 * @param geometry 待生成平滑法线的三角几何数据。
 */
export function generateSmoothNormals(geometry: GenerationGeometry): GenerationGeometry {
    if (!isTriangleMode(geometry.mode)) return geometry;
    const corners = expandTriangleIndices(geometry.mode, geometry.indices);
    const normals = new Float32Array(geometry.vertexCount * 3);
    const p = geometry.positions;
    for (let t = 0; t + 2 < corners.length; t += 3) {
        const a = corners[t], b = corners[t + 1], c = corners[t + 2];
        const ax = a * 3, bx = b * 3, cx = c * 3;
        const e1x = p[bx] - p[ax], e1y = p[bx + 1] - p[ax + 1], e1z = p[bx + 2] - p[ax + 2];
        const e2x = p[cx] - p[ax], e2y = p[cx + 1] - p[ax + 1], e2z = p[cx + 2] - p[ax + 2];
        // 未归一化的叉积 = 2 × 面积 × 面法线，天然按面积加权。
        const nx = e1y * e2z - e1z * e2y;
        const ny = e1z * e2x - e1x * e2z;
        const nz = e1x * e2y - e1y * e2x;
        for (const v of [a, b, c]) {
            normals[v * 3] += nx;
            normals[v * 3 + 1] += ny;
            normals[v * 3 + 2] += nz;
        }
    }
    for (let v = 0; v < geometry.vertexCount; v++) {
        const x = normals[v * 3], y = normals[v * 3 + 1], z = normals[v * 3 + 2];
        const len = Math.hypot(x, y, z);
        if (len > 1e-20) {
            normals[v * 3] = x / len;
            normals[v * 3 + 1] = y / len;
            normals[v * 3 + 2] = z / len;
        } else {
            normals[v * 3] = 0; normals[v * 3 + 1] = 0; normals[v * 3 + 2] = 1;
        }
    }
    return { ...geometry, normals };
}

/**
 * 为给定法线构造与其正交的确定性单位备用切线；完全退化时回退为 +X。
 * @param nx 法线的 X 分量。
 * @param ny 法线的 Y 分量。
 * @param nz 法线的 Z 分量。
 */
function fallbackTangent(nx: number, ny: number, nz: number): [number, number, number] {
    // 选择与法线最不平行的坐标轴做叉积
    const ax = Math.abs(nx), ay = Math.abs(ny), az = Math.abs(nz);
    let ux = 0, uy = 0, uz = 1;
    if (ax <= ay && ax <= az) { ux = 1; uy = 0; uz = 0; }
    else if (ay <= az) { ux = 0; uy = 1; uz = 0; }
    // 切线方向计算：t = normalize(cross(n, u))
    let tx = ny * uz - nz * uy;
    let ty = nz * ux - nx * uz;
    let tz = nx * uy - ny * ux;
    const len = Math.hypot(tx, ty, tz);
    if (!(len > 1e-20)) return [1, 0, 0];
    tx /= len; ty /= len; tz /= len;
    return [tx, ty, tz];
}

/**
 * 标准切线推导。需要已存在的法线（源法线或生成的法线）与至少一个 UV 集合。
 * 缺少法线或 UV 时返回 undefined（调用方保留 tangents 为缺失）。
 * @param geometry 待生成切线的三角几何数据。
 * @param uvChannel 可选 UV 通道编号；省略时优先使用通道 0，否则使用编号最小的可用通道。
 */
export function generateTangents(geometry: GenerationGeometry, uvChannel?: number): Float32Array | undefined {
    if (!isTriangleMode(geometry.mode)) return undefined;
    if (!geometry.normals) return undefined;
    let channel = uvChannel;
    if (channel === undefined) {
        if (geometry.uvs.size === 0) return undefined;
        channel = geometry.uvs.has(0) ? 0 : Math.min(...geometry.uvs.keys());
    }
    const uvs = geometry.uvs.get(channel);
    if (!uvs) return undefined;
    const corners = expandTriangleIndices(geometry.mode, geometry.indices);
    const vcount = geometry.vertexCount;
    const tanAcc = new Float32Array(vcount * 3);
    const bitanAcc = new Float32Array(vcount * 3);
    const p = geometry.positions;
    for (let t = 0; t + 2 < corners.length; t += 3) {
        const a = corners[t], b = corners[t + 1], c = corners[t + 2];
        const ax = a * 3, bx = b * 3, cx = c * 3;
        const e1x = p[bx] - p[ax], e1y = p[bx + 1] - p[ax + 1], e1z = p[bx + 2] - p[ax + 2];
        const e2x = p[cx] - p[ax], e2y = p[cx + 1] - p[ax + 1], e2z = p[cx + 2] - p[ax + 2];
        const au = a * 2, bu = b * 2, cu = c * 2;
        const du1 = uvs[bu] - uvs[au], dv1 = uvs[bu + 1] - uvs[au + 1];
        const du2 = uvs[cu] - uvs[au], dv2 = uvs[cu + 1] - uvs[au + 1];
        const det = du1 * dv2 - du2 * dv1;
        if (Math.abs(det) < 1e-20) continue;
        const r = 1 / det;
        const tx = (e1x * dv2 - e2x * dv1) * r;
        const ty = (e1y * dv2 - e2y * dv1) * r;
        const tz = (e1z * dv2 - e2z * dv1) * r;
        const bxv = (e2x * du1 - e1x * du2) * r;
        const byv = (e2y * du1 - e1y * du2) * r;
        const bzv = (e2z * du1 - e1z * du2) * r;
        for (const v of [a, b, c]) {
            const o = v * 3;
            tanAcc[o] += tx; tanAcc[o + 1] += ty; tanAcc[o + 2] += tz;
            bitanAcc[o] += bxv; bitanAcc[o + 1] += byv; bitanAcc[o + 2] += bzv;
        }
    }
    const out = new Float32Array(vcount * 4);
    const nrm = geometry.normals;
    for (let v = 0; v < vcount; v++) {
        const o = v * 3;
        let nx = nrm[o], ny = nrm[o + 1], nz = nrm[o + 2];
        let nlen = Math.hypot(nx, ny, nz);
        if (!(nlen > 1e-20)) { nx = 0; ny = 0; nz = 1; nlen = 1; }
        nx /= nlen; ny /= nlen; nz /= nlen;
        let tx = tanAcc[o], ty = tanAcc[o + 1], tz = tanAcc[o + 2];
        const bxv = bitanAcc[o], byv = bitanAcc[o + 1], bzv = bitanAcc[o + 2];
        // Gram-Schmidt 正交化：t = normalize(tAcc - n * dot(n, tAcc))
        const dot = nx * tx + ny * ty + nz * tz;
        tx -= nx * dot; ty -= ny * dot; tz -= nz * dot;
        let tlen = Math.hypot(tx, ty, tz);
        let w = 1;
        if (!(tlen > 1e-12)) {
            const fb = fallbackTangent(nx, ny, nz);
            tx = fb[0]; ty = fb[1]; tz = fb[2];
            w = 1;
        } else {
            tx /= tlen; ty /= tlen; tz /= tlen;
            // bitangent 方向：b' = cross(n, t)；w = sign(dot(b', bAcc))
            const cx = ny * tz - nz * ty;
            const cy = nz * tx - nx * tz;
            const cz = nx * ty - ny * tx;
            const handed = cx * bxv + cy * byv + cz * bzv;
            if (handed < -1e-20) w = -1;
        }
        const d = v * 4;
        out[d] = tx; out[d + 1] = ty; out[d + 2] = tz; out[d + 3] = w;
    }
    return out;
}
