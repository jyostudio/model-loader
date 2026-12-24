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
export declare function signedArea2D(points: readonly Vec2[]): number;
/**
 * 用绕数法判断点相对多边形的包含关系：返回 0 表示在边界上，非零绕数表示内部。
 * @param point 待判断的二维点。
 * @param polygon 多边形顶点序列。
 * @param epsilon 边界判定的几何容差。
 */
export declare function pointInPolygonWinding(point: Vec2, polygon: readonly Vec2[], epsilon?: number): number;
/**
 * 将自相交多边形分解为零个或多个逆时针简单多边形，其并集等于输入按非零环绕规则填充的区域；已是简单环或退化环时原样返回。
 * @param pointsInput 输入多边形顶点。
 * @param epsilon 可选几何容差，缺省按包围盒尺度取 1e-9。
 */
export declare function repairPolygonSelfIntersections(pointsInput: readonly Vec2[], epsilon?: number): Vec2[][];
/**
 * 判断二维多边形是否存在非相邻边的相交或接触；退化环返回 false。
 * @param points 二维多边形顶点序列。
 */
export declare function isSelfIntersectingPolygon(points: readonly Vec2[]): boolean;
