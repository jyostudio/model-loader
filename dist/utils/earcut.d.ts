/**
 * 使用耳切法对二维多边形（可带孔洞）进行三角剖分。
 * @param {ArrayLike<number>} data 按 [x0, y0, x1, y1, ...] 平铺的顶点坐标；`dim` 大于 2 时可包含额外维度。
 * @param {ArrayLike<number> | null} [holeIndices] 各孔洞环起始顶点在 `data` 中的索引（以顶点计，而非坐标分量）；无孔洞时可为空。
 * @param {number} [dim] 每个顶点的坐标分量数，默认值为 2。
 * @returns {number[]} 三角形顶点索引三元组组成的扁平数组。
 */
export default function earcut(data: ArrayLike<number>, holeIndices?: ArrayLike<number> | null, dim?: number): number[];
/**
 * 计算多边形面积与其三角剖分面积之间的相对偏差，用于校验三角剖分的正确性。
 * @param {ArrayLike<number>} data 顶点坐标数组。
 * @param {ArrayLike<number>} holeIndices 孔洞起始索引数组（可为空）。
 * @param {number} dim 每个顶点的坐标分量数。
 * @param {number[]} triangles 三角形顶点索引数组。
 * @returns {number} 相对面积偏差（0 表示面积完全一致）。
 */
export function deviation(data: ArrayLike<number>, holeIndices: ArrayLike<number>, dim: number, triangles: number[]): number;
/**
 * 把 GeoJSON 风格的多维数组多边形（环数组）展平为 earcut 接受的一维坐标与孔洞索引。
 * @param {Array<Array<Array<number>>>} data 三层嵌套的多边形数据：环 → 点 → 坐标分量。
 * @returns {Object} 展平后的对象，包含 `vertices`（坐标数组）、`holes`（孔洞起始索引）与 `dimensions`（维度数）。
 */
export function flatten(data: Array<Array<Array<number>>>): Object;
