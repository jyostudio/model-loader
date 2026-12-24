/**
 * 内置的 Mapbox earcut（ISC 许可）：对二维多边形（可带孔洞）进行三角剖分。
 * @param data 按 [x0, y0, x1, y1, ...] 平铺的顶点坐标；维度大于 2 时可包含额外分量。
 * @param [holeIndices] 各孔洞环起始顶点的索引（以顶点计，而非坐标分量）；无孔洞时可省略或为 null。
 * @param [dim] 每个顶点的坐标分量数，默认值为 2。
 * @returns 三角形顶点索引三元组组成的扁平数组。
 */
export default function earcut(
    /** 按 [x0, y0, x1, y1, ...] 平铺的顶点坐标；维度大于 2 时可包含额外分量。 */
    data: ArrayLike<number>,
    /** 各孔洞环起始顶点的索引（以顶点计）；无孔洞时可省略或为 null。 */
    holeIndices?: ArrayLike<number> | null,
    /** 每个顶点的坐标分量数，默认值为 2。 */
    dim?: number
): number[];
