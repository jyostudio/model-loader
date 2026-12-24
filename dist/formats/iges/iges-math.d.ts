export type Vec2 = [number, number];
export type Vec3 = [number, number, number];
/**
 * 将数值限制在闭区间 `[min, max]` 内。
 * @param value 待限制的数值
 * @param min 区间下界
 * @param max 区间上界
 */
export declare function clamp(value: number, min: number, max: number): number;
/** 创建长度为 16 的 `Float32Array` 行向量单位矩阵。 */
export declare function identityMat(): Float32Array;
/**
 * 在给定容差内判断 4×4 矩阵是否为单位矩阵。
 * @param m 待检查的 4×4 矩阵
 * @param eps 逐元素允许的最大绝对误差
 */
export declare function isIdentityMat(m: ArrayLike<number>, eps?: number): boolean;
/**
 * 按项目行向量约定相乘两个 4×4 矩阵（`a·b`）。
 * @param a 左乘矩阵（行向量约定）
 * @param b 右乘矩阵（行向量约定）
 */
export declare function multiplyRowMat4(a: ArrayLike<number>, b: ArrayLike<number>): Float32Array;
/**
 * 用行向量 4×4 矩阵变换三维点，并计入第 12..14 个元素中的平移量。
 * @param m 行向量 4×4 变换矩阵
 * @param p 待变换的三维点
 */
export declare function applyMat4Point(m: ArrayLike<number>, p: Vec3): Vec3;
/**
 * 批量用 4×4 矩阵变换点列；矩阵为单位矩阵时返回点坐标的副本。
 * @param points 待变换的三维点列表
 * @param m 行向量 4×4 变换矩阵
 */
export declare function transformPoints(points: Vec3[], m: ArrayLike<number>): Vec3[];
/**
 * 返回两个三维向量的差 `a - b`。
 * @param a 被减向量
 * @param b 减去的向量
 */
export declare function vecSub(a: Vec3, b: Vec3): Vec3;
/**
 * 返回两个三维向量的和 `a + b`。
 * @param a 第一个三维向量
 * @param b 第二个三维向量
 */
export declare function vecAdd(a: Vec3, b: Vec3): Vec3;
/**
 * 将三维向量按标量缩放。
 * @param a 待缩放的三维向量
 * @param s 标量缩放因子
 */
export declare function vecScale(a: Vec3, s: number): Vec3;
/**
 * 计算两个三维向量的点积。
 * @param a 第一个三维向量
 * @param b 第二个三维向量
 */
export declare function vecDot(a: Vec3, b: Vec3): number;
/**
 * 计算两个三维向量的叉积。
 * @param a 第一个三维向量
 * @param b 第二个三维向量
 */
export declare function vecCross(a: Vec3, b: Vec3): Vec3;
/**
 * 计算三维向量的欧氏长度。
 * @param a 待求长度的三维向量
 */
export declare function vecLength(a: Vec3): number;
/**
 * 将三维向量归一化为单位向量；长度为零或非有限值时返回 `null`。
 * @param a 待归一化的三维向量
 */
export declare function normalizeVec3(a: Vec3): Vec3 | null;
/**
 * 计算两点之间的三维欧氏距离。
 * @param a 第一个三维点
 * @param b 第二个三维点
 */
export declare function distance3(a: Vec3, b: Vec3): number;
/**
 * 由单位法向构造右手平面基 `(X, Y)`，满足 `X × Y = N`。
 * @param normal 平面的法向向量（无需预先归一化）
 */
export declare function planeBasisFromNormal(normal: Vec3): {
    /** 右手平面基的 X 轴单位向量。 */
    x: Vec3;
    /** 右手平面基的 Y 轴单位向量。 */
    y: Vec3;
};
/**
 * 由法向和可选参考方向构造正交平面基：X 沿参考方向在平面内的投影，Y = N × X；参考方向退化时回退到仅由法向构造。
 * @param normal 平面的法向向量
 * @param refDir 可选的参考方向，用于确定 X 轴朝向
 */
export declare function planeBasisFromNormalAndRef(normal: Vec3, refDir: Vec3 | null | undefined): {
    /** 右手平面基的 X 轴单位向量（优先沿参考方向投影）。 */
    x: Vec3;
    /** 右手平面基的 Y 轴单位向量（由 `N × X` 得到）。 */
    y: Vec3;
};
/**
 * 稳定垂直向量：构造与给定单位向量正交的任意单位向量。
 * @param v 参考单位向量
 */
export declare function perpendicularUnit(v: Vec3): Vec3;
export interface IgesNurbsCurveData {
    /** 样条曲线次数（多项式阶数减一）。 */
    degree: number;
    /** 控制点数量 = K + 1。 */
    count: number;
    /** 结点向量，长度 = count + degree + 1（对应 T(-M)..T(K+1)）。 */
    knots: number[];
    /** 控制点对应的有理权重列表。 */
    weights: number[];
    /** 控制点 xyz 交错（3 * count）。 */
    controlPoints: number[];
    /** 有效参数定义域 `[起始值, 结束值]`。 */
    domain: [number, number];
}
export interface IgesNurbsSurfaceData {
    /** u 方向样条次数。 */
    degreeU: number;
    /** v 方向样条次数。 */
    degreeV: number;
    /** u 方向控制点数量 = K1 + 1。 */
    countU: number;
    /** v 方向控制点数量 = K2 + 1。 */
    countV: number;
    /** u 方向 NURBS 结点向量。 */
    knotsU: number[];
    /** v 方向 NURBS 结点向量。 */
    knotsV: number[];
    /** 权重，u 下标变化最快：index = j * countU + i。 */
    weights: number[];
    /** 控制点 xyz，u 下标变化最快。 */
    controlPoints: number[];
    /** u 方向有效参数定义域。 */
    domainU: [number, number];
    /** v 方向有效参数定义域。 */
    domainV: [number, number];
}
/**
 * 在结点向量中查找包含参数 `u` 的节点区间（NURBS Book A2.1）。
 * @param n 控制点数量减一（最高控制点下标）
 * @param p 样条次数
 * @param u 待定位的参数值
 * @param U NURBS 结点向量
 */
export declare function findKnotSpan(n: number, p: number, u: number, U: number[]): number;
/**
 * 计算 `span` 处非零的 `p+1` 个 B 样条基函数（NURBS Book A2.2）。
 * @param span 当前参数所在的结点区间下标
 * @param u 参数值
 * @param p 样条次数
 * @param U NURBS 结点向量
 * @param out 可选复用的输出数组（长度至少为 `p+1`）
 */
export declare function computeBasisFunctions(span: number, u: number, p: number, U: number[], out?: Float64Array): Float64Array;
/**
 * 计算 `span` 处非零基函数及其一阶导数（NURBS Book A2.3，`nders=1`）。返回长度为 `p+1` 的 `N` 与 `dN`，其中 `dN[r] = dN_{span-p+r}/du`。
 * @param span 当前参数所在的结点区间下标
 * @param u 参数值
 * @param p 样条次数
 * @param U NURBS 结点向量
 */
export declare function computeBasisDerivatives(span: number, u: number, p: number, U: number[]): {
    /** 长度 `p+1` 的非零 B 样条基函数值。 */
    N: Float64Array;
    /** 长度 `p+1` 的基函数一阶导数值。 */
    dN: Float64Array;
};
/**
 * 求值 IGES 126 有理 B 样条曲线（模型空间 xyz）。
 * @param curve IGES 126 曲线数据
 * @param u 曲线参数值（自动限制到有效定义域）
 */
export declare function evaluateNurbsCurve(curve: IgesNurbsCurveData, u: number): Vec3;
/**
 * 求值 126 曲线的 `(u,v)` 参数曲线（取控制点的 X、Y 分量，忽略 Z）。
 * @param curve IGES 126 曲线数据
 * @param t 曲线参数值
 */
export declare function evaluateNurbsCurve2D(curve: IgesNurbsCurveData, t: number): Vec2;
/**
 * 求值 IGES 128 有理 B 样条曲面。
 * @param surface IGES 128 曲面数据
 * @param u u 方向参数值
 * @param v v 方向参数值
 */
export declare function evaluateNurbsSurface(surface: IgesNurbsSurfaceData, u: number, v: number): Vec3;
/**
 * 求值 126 有理 B 样条曲线，同时返回点与解析一阶导数 `dP/du`。
 * @param curve IGES 126 曲线数据
 * @param u 曲线参数值
 */
export declare function evaluateNurbsCurveDerivatives(curve: IgesNurbsCurveData, u: number): {
    /** 参数处的曲线点。 */
    point: Vec3;
    /** 曲线一阶导数向量 `dP/du`。 */
    du: Vec3;
};
/**
 * 求值 128 有理 B 样条曲面，同时返回点与解析一阶偏导 `dP/du`、`dP/dv`。
 * @param surface IGES 128 曲面数据
 * @param u u 方向参数值
 * @param v v 方向参数值
 */
export declare function evaluateNurbsSurfaceDerivatives(surface: IgesNurbsSurfaceData, u: number, v: number): {
    /** 参数处的曲面点。 */
    point: Vec3;
    /** 曲面沿 u 方向的一阶偏导 `dP/du`。 */
    du: Vec3;
    /** 曲面沿 v 方向的一阶偏导 `dP/dv`。 */
    dv: Vec3;
};
/**
 * 计算曲面单位法向（解析偏导 `dS/du × dS/dv` 后归一化；退化时回退为 `(0,0,1)`）。
 * @param surface IGES 128 曲面数据
 * @param u u 方向参数值
 * @param v v 方向参数值
 */
export declare function evaluateSurfaceNormal(surface: IgesNurbsSurfaceData, u: number, v: number): Vec3;
/**
 * 统计定义域内互异内部结点区间对应的跨度数量（至少为 1）。
 * @param knots NURBS 结点向量
 * @param degree 样条次数
 * @param count 控制点数量
 * @param domainStart 统计区间起点
 * @param domainEnd 统计区间终点
 */
export declare function countKnotSpans(knots: number[], degree: number, count: number, domainStart: number, domainEnd: number): number;
/**
 * 计算 126 曲线默认采样步数：综合控制点数与跨度数，并限制在 `[16, 256]`。
 * @param curve IGES 126 曲线数据
 */
export declare function defaultCurveSteps(curve: IgesNurbsCurveData): number;
/**
 * 计算 128 曲面两个方向的默认采样步数：未裁剪最小 8、裁剪最小 24，每方向最大 64。
 * @param surface IGES 128 曲面数据
 * @param trimmed 曲面是否处于修剪路径
 */
export declare function defaultSurfaceSteps(surface: IgesNurbsSurfaceData, trimmed?: boolean): [number, number];
/**
 * 在曲线有效定义域上均匀采样 126 曲线的三维点（返回 `steps+1` 个点）。
 * @param curve IGES 126 曲线数据
 * @param steps 定义域内均匀细分的段数
 */
export declare function sampleNurbsCurve3D(curve: IgesNurbsCurveData, steps: number): Vec3[];
/**
 * 在曲线有效定义域上均匀采样 126 曲线的参数空间 `(u,v)` 点（返回 `steps+1` 个点）。
 * @param curve IGES 126 曲线数据
 * @param steps 定义域内均匀细分的段数
 */
export declare function sampleNurbsCurve2D(curve: IgesNurbsCurveData, steps: number): Vec2[];
export interface Arc2DResult {
    /** 圆弧离散后的二维点列（闭合时包含首尾重复点）。 */
    points: Vec2[];
    /** 从起点到终点沿逆时针经过的扫掠角（弧度）。 */
    sweep: number;
    /** 用于离散圆弧的段数。 */
    steps: number;
    /** 起点与终点重合、按整圆离散时为 `true`。 */
    fullCircle: boolean;
    /** 圆弧半径（由圆心到起点计算）。 */
    radius: number;
}
/**
 * 在 XY 平面内逆时针离散圆弧（起点与终点重合表示整圆）。每段约 5°，步数限制在 `[8, 256]`。
 * @param cx 圆心 X 坐标
 * @param cy 圆心 Y 坐标
 * @param sx 圆弧起点 X 坐标
 * @param sy 圆弧起点 Y 坐标
 * @param ex 圆弧终点 X 坐标
 * @param ey 圆弧终点 Y 坐标
 */
export declare function sampleArc2D(cx: number, cy: number, sx: number, sy: number, ex: number, ey: number): Arc2DResult;
/**
 * 用 Newell 方法计算多边形环的法向（未归一化，模长与环面积相关）。
 * @param points 组成多边形环的三维点列表
 */
export declare function newellNormal(points: Vec3[]): Vec3;
/**
 * 计算二维多边形的有符号面积；逆时针为正、顺时针为负。
 * @param poly 二维多边形顶点序列
 */
export declare function signedArea2D(poly: Vec2[]): number;
/**
 * 用射线法（even-odd 规则）判断二维点是否位于多边形内部。
 * @param px 待判断点的 X 坐标
 * @param py 待判断点的 Y 坐标
 * @param poly 二维多边形顶点序列
 */
export declare function pointInPolygon2D(px: number, py: number, poly: Vec2[]): boolean;
/**
 * 判断简单多边形是否合法（非相邻边不相交且无重复点）；超过 512 个顶点时跳过检查并返回 `true`。
 * @param poly 待检查的二维多边形顶点序列
 */
export declare function isSimplePolygon2D(poly: Vec2[]): boolean;
/**
 * 将若干孔洞环桥接到外轮廓中（外轮廓 CCW、孔洞 CW），返回含桥接重复顶点的弱简单多边形。使用暴力可见性判定选择合法桥接边，失败时返回 `null`。
 * @param outer2 外轮廓的二维投影点列（逆时针）
 * @param outer3 外轮廓的三维点列
 * @param holes2 孔洞环的二维投影点列列表（顺时针）
 * @param holes3 孔洞环的三维点列列表
 */
export declare function bridgeHoles2D(outer2: Vec2[], outer3: Vec3[], holes2: Vec2[][], holes3: Vec3[][]): {
    /** 桥接后包含重复桥接点的二维轮廓点列。 */
    contour2: Vec2[];
    /** 桥接后包含重复桥接点的三维轮廓点列。 */
    contour3: Vec3[];
} | null;
export interface PlanarTriangulation {
    /** 三角化使用的顶点（外轮廓 + 桥接后的孔洞顶点，桥接处有重复顶点）。 */
    vertices: Vec3[];
    /** 三角形索引（指向 vertices）。 */
    triangles: number[][];
    /** 外轮廓 Newell 法向（单位化）。 */
    normal: Vec3;
}
/**
 * 平面多边形（可带孔洞）三角化。
 * - 外轮廓与孔洞可为任意绕向，内部规范为外轮廓 CCW、孔洞 CW；
 * - 投影到 Newell 法向定义的右手平面基后，使用仓库内附带的 Mapbox earcut（ISC 许可）三角化；
 * - 输出顶点为“外轮廓 + 各孔洞”的去重环点，三角形绕序与 `normal` 一致；
 * - 自相交、退化、超限或 earcut 无有效输出时返回 `null`。
 * @param outerPoints 外轮廓三维点列
 * @param holePoints 各孔洞环的三维点列（可选）
 */
export declare function triangulatePlanarPolygons(outerPoints: Vec3[], holePoints?: Vec3[][]): PlanarTriangulation | null;
/**
 * 计算三角形面积向量在指定法向上的有符号投影，用于校验三角化覆盖面积。
 * @param a 三角形第一个顶点
 * @param b 三角形第二个顶点
 * @param c 三角形第三个顶点
 * @param normal 投影参考法向
 */
export declare function projectedTriangleArea(a: Vec3, b: Vec3, c: Vec3, normal: Vec3): number;
