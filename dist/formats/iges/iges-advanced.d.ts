import { type Vec2, type Vec3 } from "./iges-math.js";
export interface ConicArcData {
    /** 一般二次方程 `a*x² + b*x*y + c*y² + d*x + e*y + f = 0` 的 x² 项系数（IGES 104 参数 1）。 */
    a: number;
    /** 一般二次方程的 xy 项系数（IGES 104 参数 2）。 */
    b: number;
    /** 一般二次方程的 y² 项系数（IGES 104 参数 3）。 */
    c: number;
    /** 一般二次方程的 x 一次项系数（IGES 104 参数 4）。 */
    d: number;
    /** 一般二次方程的 y 一次项系数（IGES 104 参数 5）。 */
    e: number;
    /** 一般二次方程的常数项（IGES 104 参数 6）。 */
    f: number;
    /** 曲线所在投影平面的 Z 坐标（IGES 104 参数 7）。 */
    zt: number;
    /** 圆锥曲线弧起点的 X 坐标。 */
    x1: number;
    /** 圆锥曲线弧起点的 Y 坐标。 */
    y1: number;
    /** 圆锥曲线弧终点的 X 坐标。 */
    x2: number;
    /** 圆锥曲线弧终点的 Y 坐标。 */
    y2: number;
}
export interface ConicArcSample {
    /** 离散后的三维曲线点列（首尾按参数顺序排列）。 */
    points: Vec3[];
    /** 起点与终点在容差内重合、按完整椭圆处理时为 `true`。 */
    closed: boolean;
    /** 圆锥曲线类型：椭圆、抛物线或双曲线。 */
    kind: "ellipse" | "parabola" | "hyperbola";
    /** 曲线起点对应的本地参数值。 */
    paramStart: number;
    /** 曲线终点对应的本地参数值（椭圆可能大于 `2π`）。 */
    paramEnd: number;
    /** 离散该曲线使用的分段数。 */
    steps: number;
}
/**
 * 采样 104 圆锥曲线弧：支持规范的标准位置（轴平行 X/Y）以及一般二次曲线（通过主轴旋转/平移化到标准位置）。参数按起点→终点有序，椭圆逆时针；起点与终点在容差内重合表示完整椭圆。
 * @param data IGES 104 圆锥曲线的二次方程系数、所在 Z 平面与弧端点
 */
export declare function sampleConicArc(data: ConicArcData): ConicArcSample | null;
/** 104 圆锥曲线的精确参数化求值器（本地参数 t 与 sampleConicArc 的 paramStart/paramEnd 一致）。 */
export interface ConicArcEvaluator {
    /** 求值器对应的圆锥曲线类型。 */
    kind: "ellipse" | "parabola" | "hyperbola";
    /** 有效本地参数区间 `[paramStart, paramEnd]`。 */
    domain: [number, number];
    /** 该参数区间是否表示完整闭合椭圆。 */
    closed: boolean;
    /**
     * 求值参数 `t` 处的圆锥曲线点。
     * @param t 与 `domain`、`paramStart` 一致的本地参数
     */
    eval(t: number): Vec3;
    /**
     * 求值参数 `t` 处的圆锥曲线一阶导数。
     * @param t 与 `domain`、`paramStart` 一致的本地参数
     */
    deriv(t: number): Vec3;
}
/**
 * 由 104 圆锥曲线数据构造精确参数化求值器；退化或无法识别曲线类型时返回 `null`。
 * @param data IGES 104 圆锥曲线数据
 */
export declare function buildConicArcEvaluator(data: ConicArcData): ConicArcEvaluator | null;
export interface IgesParametricCurve112 {
    /** IGES 112 的曲线类型码 `CTYPE`（仅记录，不影响求值）。 */
    ctype: number;
    /** 端点连续性声明 `H`（1..6，仅记录）。 */
    continuity: number;
    /** 坐标维数 `NDIM`（2 或 3）。 */
    ndim: number;
    /** 分段三次多项式的段数 `N`。 */
    segmentCount: number;
    /** N+1 个分段断点。 */
    breaks: number[];
    /** 每段 12 个系数：[AX,BX,CX,DX, AY,BY,CY,DY, AZ,BZ,CZ,DZ]。 */
    coefs: number[];
    /** 曲线有效参数区间 `[起始断点, 结束断点]`。 */
    domain: [number, number];
}
/**
 * 求值 IGES 112 分段三次参数样条曲线在参数 `u` 处的三维点。
 * @param data IGES 112 参数样条曲线数据
 * @param u 曲线参数（自动夹到有效定义域）
 */
export declare function evaluateParametricCurve112(data: IgesParametricCurve112, u: number): Vec3;
/**
 * 求值 112 参数样条曲线，同时返回点与解析一阶导数。
 * @param data IGES 112 参数样条曲线数据
 * @param u 曲线参数（自动夹到有效定义域）
 */
export declare function evaluateParametricCurve112Derivatives(data: IgesParametricCurve112, u: number): {
    /** 参数处的曲线点。 */
    point: Vec3;
    /** 曲线对参数的一阶导数向量。 */
    du: Vec3;
};
/**
 * 在有效定义域内均匀采样 112 参数样条曲线。
 * @param data IGES 112 参数样条曲线数据
 * @param steps 定义域内均匀细分的段数
 */
export declare function sampleParametricCurve112(data: IgesParametricCurve112, steps: number): Vec3[];
export interface IgesParametricSurface114 {
    /** IGES 114 的曲线类型码 `CTYPE`（仅记录）。 */
    ctype: number;
    /** IGES 114 的参数曲面片类型 `PTYPE`（仅记录）。 */
    ptype: number;
    /** u 方向分段数 `M`。 */
    segmentsU: number;
    /** v 方向分段数 `N`。 */
    segmentsV: number;
    /** u 方向断点列表（长度 `M+1`）。 */
    breaksU: number[];
    /** v 方向断点列表（长度 `N+1`）。 */
    breaksV: number[];
    /** 块顺序：j (u 网格) 外层，k (v 网格) 内层；每块 48 值 [X16,Y16,Z16]。 */
    blocks: number[];
    /** u 方向有效参数区间。 */
    domainU: [number, number];
    /** v 方向有效参数区间。 */
    domainV: [number, number];
}
/**
 * 求值 IGES 114 张量积双三次参数样条曲面在 `(u,v)` 处的三维点。
 * @param data IGES 114 参数样条曲面数据
 * @param u u 方向参数（自动夹到有效定义域）
 * @param v v 方向参数（自动夹到有效定义域）
 */
export declare function evaluateParametricSurface114(data: IgesParametricSurface114, u: number, v: number): Vec3;
/**
 * 求值 114 参数样条曲面，同时返回点与解析一阶偏导。
 * @param data IGES 114 参数样条曲面数据
 * @param u u 方向参数（自动夹到有效定义域）
 * @param v v 方向参数（自动夹到有效定义域）
 */
export declare function evaluateParametricSurface114Derivatives(data: IgesParametricSurface114, u: number, v: number): {
    /** 参数处的曲面点。 */
    point: Vec3;
    /** 曲面沿 u 方向的一阶偏导。 */
    du: Vec3;
    /** 曲面沿 v 方向的一阶偏导。 */
    dv: Vec3;
};
export interface UVTriangulationResult {
    /** 清理并规范绕序后的二维顶点列表（外环在前、孔洞随后）。 */
    points: Vec2[];
    /** 指向 `points` 的正向三角形索引列表。 */
    triangles: [number, number, number][];
}
/**
 * 参数域多边形（外环加孔洞）的 earcut 三角化。返回的三角形顶点索引指向 `points`（外环点后接各孔洞点），绕序统一为外环 CCW、孔洞 CW。
 * @param outer 外环二维点列
 * @param holes 孔洞环二维点列列表
 */
export declare function triangulateUVLoops(outer: Vec2[], holes: Vec2[][]): UVTriangulationResult | null;
export interface ParamSpaceDomain {
    /** 参数域 u 方向下界。 */
    u0: number;
    /** 参数域 u 方向上界。 */
    u1: number;
    /** 参数域 v 方向下界。 */
    v0: number;
    /** 参数域 v 方向上界。 */
    v1: number;
}
/**
 * 在有限参数域内反求三维点对应的 `(u,v)`：粗网格搜索加阻尼 Gauss-Newton。`evalPoint` 使用局部（定义空间）坐标；`target` 必须位于同一坐标系。
 * @param evalPoint 参数曲面求值函数（输入 u、v，返回局部空间点）
 * @param domain 有限参数域矩形
 * @param target 待反求的局部空间目标点
 * @param hint 可选的上一个参数解，用于多解时保持连续性
 * @param coarseN 粗网格每方向分段数（至少按 4 处理）
 * @param evalDerivatives 可选的解析偏导函数；缺失时使用有限差分
 */
export declare function invertParamSurfaceNumerically(evalPoint: (u: number, v: number) => Vec3, domain: ParamSpaceDomain, target: Vec3, hint?: [number, number], coarseN?: number, evalDerivatives?: (u: number, v: number) => {
    /** 曲面沿 u 方向的一阶偏导（解析值或差分值）。 */
    du: Vec3;
    /** 曲面沿 v 方向的一阶偏导（解析值或差分值）。 */
    dv: Vec3;
}): [number, number] | null;
export interface TriangleMeshData {
    /** 交错存储的顶点坐标数组 `[x0,y0,z0,x1,...]`。 */
    positions: number[];
    /** 每个顶点的法线（可选；缺失时由加载器按面计算）。 */
    normals?: number[];
    /** 每项为三个从 0 开始的顶点下标的三角形列表。 */
    triangles: number[][];
}
/**
 * 用有向四面体体积和计算闭合三角网格的有向体积。
 * @param mesh 待计算体积的三角网格
 */
export declare function signedVolumeOfMesh(mesh: TriangleMeshData): number;
/**
 * 对闭合实体网格统一法向朝外：有向体积为负时翻转全部三角形。
 * @param mesh 待定向的三角网格
 */
export declare function orientMeshOutward(mesh: TriangleMeshData): TriangleMeshData;
/**
 * 构建 150 块体（Block）的闭合三角网格。
 * @param LX 局部 X 方向长度
 * @param LY 局部 Y 方向长度
 * @param LZ 局部 Z 方向长度
 * @param origin 局部坐标系原点
 * @param xAxis 局部 X 轴方向
 * @param zAxis 局部 Z 轴方向
 */
export declare function buildBlockMesh(LX: number, LY: number, LZ: number, origin: Vec3, xAxis: Vec3, zAxis: Vec3): TriangleMeshData;
/**
 * 构建 152 直角楔形体网格；顶面沿 X 方向长度为 `LTX`，`LTX=0` 时退化为半块。
 * @param LX 底面 X 方向长度
 * @param LY Y 方向长度
 * @param LZ Z 方向高度
 * @param LTX 顶面沿局部 X 方向的长度
 * @param origin 局部坐标系原点
 * @param xAxis 局部 X 轴方向
 * @param zAxis 局部 Z 轴方向
 */
export declare function buildWedgeMesh(LX: number, LY: number, LZ: number, LTX: number, origin: Vec3, xAxis: Vec3, zAxis: Vec3): TriangleMeshData;
/**
 * 构建 154 圆柱或 156 圆锥台的统一三角网格；`radiusTop` 为 0 时生成尖顶圆锥。
 * @param height 沿轴向的高度
 * @param radiusBase 底面半径
 * @param radiusTop 顶面半径（0 表示尖顶圆锥）
 * @param origin 底面中心点
 * @param axis 圆柱/圆锥轴向
 * @param segments 圆周分段数（限制在 8..256）
 */
export declare function buildCylinderConeMesh(height: number, radiusBase: number, radiusTop: number, origin: Vec3, axis: Vec3, segments?: number): TriangleMeshData;
/**
 * 构建 158 球体网格。
 * @param radius 球半径
 * @param origin 球心
 * @param xAxis 局部 X 轴方向
 * @param zAxis 局部 Z 轴方向
 * @param segU 经度方向分段数
 * @param segV 纬度方向分段数
 */
export declare function buildSphereMesh(radius: number, origin: Vec3, xAxis: Vec3, zAxis: Vec3, segU?: number, segV?: number): TriangleMeshData;
/**
 * 构建 160 环面网格。
 * @param majorRadius 环面主半径（旋转中心到管中心）
 * @param minorRadius 管截面半径
 * @param origin 环面中心
 * @param xAxis 局部 X 轴方向
 * @param zAxis 局部 Z 轴方向
 * @param segU 环向分段数
 * @param segV 管截面分段数
 */
export declare function buildTorusMesh(majorRadius: number, minorRadius: number, origin: Vec3, xAxis: Vec3, zAxis: Vec3, segU?: number, segV?: number): TriangleMeshData;
/**
 * 构建 168 椭球网格（三个半轴沿局部 X/Y/Z 轴）。
 * @param rx 局部 X 方向半轴长度
 * @param ry 局部 Y 方向半轴长度
 * @param rz 局部 Z 方向半轴长度
 * @param origin 椭球中心
 * @param xAxis 局部 X 轴方向
 * @param zAxis 局部 Z 轴方向
 * @param segU 经度方向分段数
 * @param segV 纬度方向分段数
 */
export declare function buildEllipsoidMesh(rx: number, ry: number, rz: number, origin: Vec3, xAxis: Vec3, zAxis: Vec3, segU?: number, segV?: number): TriangleMeshData;
/**
 * 构建 162 旋转体网格：将截面轮廓绕轴旋转 `fraction` 圈，闭合或非闭合截面均可处理。
 * @param profile 旋转截面的轮廓点列
 * @param axisOrigin 旋转轴上的原点
 * @param axisDir 旋转轴方向
 * @param fraction 旋转圈数占整圆的比例（0..1]
 * @param closedProfile 截面轮廓是否闭合
 * @param angularSegments 可选的圆周分段数
 */
export declare function buildRevolvedMesh(profile: Vec3[], axisOrigin: Vec3, axisDir: Vec3, fraction: number, closedProfile: boolean, angularSegments?: number): TriangleMeshData | null;
/**
 * 构建 164 线性拉伸体网格：将闭合截面沿方向拉伸 `length`。
 * @param profile 拉伸截面的三维轮廓点列
 * @param length 沿方向的拉伸长度
 * @param direction 拉伸方向向量
 */
export declare function buildExtrusionMesh(profile: Vec3[], length: number, direction: Vec3): TriangleMeshData | null;
/**
 * 对两个闭合三角网格执行 BSP CSG 并集，返回朝外定向的网格。
 * @param a 第一个闭合网格
 * @param b 第二个闭合网格
 */
export declare function csgUnion(a: TriangleMeshData, b: TriangleMeshData): TriangleMeshData;
/**
 * 对两个闭合三角网格执行 BSP CSG 差集（`a - b`）。
 * @param a 被减的闭合网格
 * @param b 减去的闭合网格
 */
export declare function csgSubtract(a: TriangleMeshData, b: TriangleMeshData): TriangleMeshData;
/**
 * 对两个闭合三角网格执行 BSP CSG 交集，返回朝外定向的网格。
 * @param a 第一个闭合网格
 * @param b 第二个闭合网格
 */
export declare function csgIntersect(a: TriangleMeshData, b: TriangleMeshData): TriangleMeshData;
/**
 * 将若干网格变换到同一空间后合并（用于 184 实体装配等）。
 * @param meshes 待合并的三角网格列表
 */
export declare function mergeTriangleMeshes(meshes: TriangleMeshData[]): TriangleMeshData;
export interface MeshRepairOptions {
    /** 顶点焊接容差（绝对单位）；省略时按包围盒对角线 × 1e-7 自动选取。 */
    weldTolerance?: number;
    /** 是否统一三角形绕序（默认 true）。 */
    orient?: boolean;
    /** 期望闭合分量的有向体积符号：+1 外法向朝外，-1 内腔（孔洞壳），0/undefined 按原始多数朝向。 */
    targetVolumeSign?: number;
    /** 是否按流形连通分量拆分非流形共享顶点（默认 true）。 */
    splitNonManifold?: boolean;
    /** 是否移除重复面（含反向重复，默认 true）。 */
    removeDuplicates?: boolean;
    /** 是否移除零面积/重复顶点三角形（默认 true）。 */
    removeDegenerate?: boolean;
}
export interface MeshRepairStats {
    /** 输入网格顶点数。 */
    inputVertices: number;
    /** 修复后网格顶点数。 */
    outputVertices: number;
    /** 焊接时合并掉的顶点数。 */
    mergedVertices: number;
    /** 输入三角形数。 */
    inputTriangles: number;
    /** 输出三角形数。 */
    outputTriangles: number;
    /** 移除的零面积或重复顶点三角形数。 */
    removedDegenerateTriangles: number;
    /** 移除的重复或反向重复面数。 */
    removedDuplicateTriangles: number;
    /** 为统一朝向而翻转的三角形数。 */
    orientationFlips: number;
    /** 仅被一个三角形使用的边界边数。 */
    boundaryEdges: number;
    /** 恰好被两个三角形共享的流形边数。 */
    manifoldEdges: number;
    /** 非流形拆分前被超过两个三角形共享的边数。 */
    nonManifoldEdgesBeforeSplit: number;
    /** 修复结束时仍为非流形的边数。 */
    nonManifoldEdges: number;
    /** 按流形边连接的最终连通分量数。 */
    components: number;
    /** 因拆分非流形共享顶点而涉及的原流形分量数（0 表示未拆分）。 */
    splitComponents: number;
}
export interface MeshRepairResult {
    /** 拓扑修复后的三角网格。 */
    mesh: TriangleMeshData;
    /** 本次拓扑修复的统计信息。 */
    stats: MeshRepairStats;
    /** 输出三角形对应的输入三角形下标（用于保留面材质/分组）。 */
    sources: number[];
}
/**
 * 对一个 B-Rep 壳体的三角形集合执行全局拓扑修复：空间哈希焊接顶点、去退化与去重、按共享边统一绕序、按流形边连通分量拆分非流形共享顶点，并输出紧凑顶点与来源下标。
 * @param input 原始三角网格数据
 * @param options 可选的焊接容差与修复开关
 */
export declare function repairTriangleMeshTopology(input: TriangleMeshData, options?: MeshRepairOptions): MeshRepairResult;
