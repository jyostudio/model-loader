/**
 * STEP 几何的 B 样条 / NURBS / Bezier 曲线求值辅助函数。
 *
 * 曲线以齐次控制点张量数据表示，可为二维（参数域 pcurve）或三维
 * （模型空间边 / 扫掠轮廓）。实现遵循 Piegl & Tiller 的《The NURBS Book》，
 * 采用基函数求值（每次采样 O(p²)）；对 CAD 交换文件中常见的低次数曲线，
 * 这种方式兼具确定性与较低的内存分配开销。
 */
export type Vec2 = [number, number];
export type Vec3 = [number, number, number];
/** 样条求值使用的通用定维向量。 */
export type AnyVec = number[];
export interface SplineCurveData<T extends AnyVec = Vec3> {
    /** 样条曲线的次数（阶数减一）。 */
    degree: number;
    /** 按参数顺序排列的控制点列表。 */
    controlPoints: T[];
    /** 逐控制点权重；非有理 B 样条为 null。 */
    weights: number[] | null;
    /** 展开后的完整结点向量（长度 = controlPoints.length + degree + 1）。 */
    knots: number[];
    /** 曲线是否闭合（周期样条）。 */
    closed: boolean;
}
export interface Curve3DLike {
    /** 曲线的有效参数域 [最小值, 最大值]。 */
    readonly domain: readonly [number, number];
    /**
     * 在参数 t 处求曲线上的三维点。
     * @param t 曲线参数。
     */
    evaluate(t: number): Vec3;
    /**
     * 求曲线在参数 t 处的一阶导数（切向量）。
     * @param t 曲线参数。
     */
    derivative(t: number): Vec3;
    /**
     * 可选方法：求曲线上距给定三维点最近的参数及对应距离。
     * @param point 目标三维点。
     * @param hint 可选的初始参数提示。
     */
    nearest?(point: Vec3, hint?: number): {
        /** 最近点的曲线参数。 */
        t: number;
        /** 目标点到最近曲线点的欧氏距离。 */
        distance: number;
    };
}
/**
 * 将数值钳制到闭区间 [min, max] 内。
 * @param value 待钳制的数值。
 * @param min 区间下界。
 * @param max 区间上界。
 */
export declare function clampNumber(value: number, min: number, max: number): number;
/**
 * 按各结点值的重数将压缩结点列表展开为完整的升序结点向量。
 * @param multiplicities 与 knots 一一对应的结点重数。
 * @param knots 升序排列的结点值。
 */
export declare function expandKnots(multiplicities: readonly number[], knots: readonly number[]): number[];
/**
 * 构造次数为 degree 的 Bezier 曲线结点向量：首尾各重复 degree+1 次，取值分别为 0 和 1。
 * @param degree 曲线次数。
 */
export declare function buildBezierKnots(degree: number): number[];
/**
 * 构造归一化到 [0, 1] 的夹紧准均匀结点向量。
 * @param controlPointCount 控制点数量。
 * @param degree 曲线次数。
 */
export declare function buildQuasiUniformKnots(controlPointCount: number, degree: number): number[];
/**
 * 构造开（未夹紧）均匀结点向量 t_i = i；B 样条基函数具有平移不变性。
 * @param controlPointCount 控制点数量。
 * @param degree 曲线次数。
 */
export declare function buildUniformKnots(controlPointCount: number, degree: number): number[];
/**
 * 将原始结点列表规范为可用的完整结点向量；对缺少一个结点值的闭合周期曲线，通过重复末结点补齐。无法构成有效向量时返回 null。
 * @param rawKnots 原始结点向量。
 * @param controlPointCount 控制点数量。
 * @param degree 曲线次数。
 * @param closed 曲线是否闭合（允许短周期形式）。
 */
export declare function normalizeKnotVector(rawKnots: readonly number[], controlPointCount: number, degree: number, closed: boolean): number[] | null;
/**
 * 用二分查找定位参数 u 所在的结点跨度索引（findSpan）。
 * @param controlPointCount 控制点数量。
 * @param degree 曲线次数。
 * @param u 待定位的参数值。
 * @param knots 完整结点向量。
 */
export declare function findSpan(controlPointCount: number, degree: number, u: number, knots: readonly number[]): number;
/**
 * 计算参数 u 处非零的 degree+1 个 B 样条基函数值，按 span-degree 到 span 的顺序返回。
 * @param span 由 findSpan 得到的结点跨度索引。
 * @param u 参数值。
 * @param degree 曲线次数。
 * @param knots 完整结点向量。
 */
export declare function basisFuns(span: number, u: number, degree: number, knots: readonly number[]): number[];
/**
 * 用 Piegl & Tiller 算法 A2.3（dersBasisFuns，n=1）计算参数 u 处非零 B 样条基函数的一阶导数，能正确处理重复结点与端点参数。
 * @param span 结点跨度索引。
 * @param u 参数值。
 * @param degree 曲线次数。
 * @param knots 完整结点向量。
 */
export declare function basisDerivs1(span: number, u: number, degree: number, knots: readonly number[]): number[];
/**
 * 返回样条曲线的有效参数域 [knots[degree], knots[n+1]]；参数域退化时回退为 [lower, lower+1]。
 * @param curve 样条曲线数据。
 */
export declare function splineDomain(curve: SplineCurveData<AnyVec>): [number, number];
/**
 * 在参数 t 处求（可能为有理的）样条曲线上的点；超出参数域时先钳制到端点。
 * @param curve 样条曲线数据。
 * @param t 曲线参数。
 */
export declare function evaluateSplinePoint<T extends AnyVec>(curve: SplineCurveData<T>, t: number): T;
/**
 * 求（可能为有理的）样条曲线在参数 t 处的点与一阶导数。
 * @param curve 样条曲线数据。
 * @param t 曲线参数。
 */
export declare function evaluateSplineWithDerivative<T extends AnyVec>(curve: SplineCurveData<T>, t: number): {
    /** 参数 t 处的曲线点。 */
    point: T;
    /** 参数 t 处的一阶导数值。 */
    derivative: T;
};
/**
 * 由控制点及可选权重构造次数为 controlPoints.length - 1 的 Bezier 曲线数据；权重数量不匹配时按非有理曲线处理。
 * @param controlPoints 按顺序排列的控制点。
 * @param weights 可选的逐控制点权重，缺省表示非有理曲线。
 */
export declare function makeBezierCurveData<T extends AnyVec>(controlPoints: T[], weights?: number[] | null): SplineCurveData<T>;
export interface SplineSampleOptions {
    /** 绝对弦高偏差容差。 */
    tolerance?: number;
    /** 整个参数域内允许生成的线性段数量上限。 */
    maxSegments?: number;
    /** 自适应细分的最大递归深度。 */
    maxDepth?: number;
}
/**
 * 依据中点与四分点弦高偏差在 [t0, t1] 上自适应采样样条曲线，结果始终包含精确端点。
 * @param curve 样条曲线数据。
 * @param t0 起始参数。
 * @param t1 结束参数。
 * @param options 采样选项：弦高容差、最大线段数和最大递归深度。
 */
export declare function sampleSplineCurve<T extends AnyVec>(curve: SplineCurveData<T>, t0: number, t1: number, options?: SplineSampleOptions): T[];
/**
 * 通过粗网格搜索与黄金分割细化，求曲线上距 target 最近的参数及对应距离。
 * @param curve 样条曲线数据。
 * @param target 目标点坐标（与曲线公共维度比较）。
 * @param hint 可选的初始参数提示。
 */
export declare function nearestSplineParameter<T extends AnyVec>(curve: SplineCurveData<T>, target: readonly number[], hint?: number): {
    /** 最近点的曲线参数。 */
    t: number;
    /** 目标点到最近曲线点的欧氏距离。 */
    distance: number;
};
/**
 * 对任意参数化求值函数进行自适应弦高采样（支持 2D/3D 曲线），结果始终包含精确端点。
 * @param evaluate 将参数 t 映射为曲线点的求值函数。
 * @param t0 起始参数。
 * @param t1 结束参数。
 * @param scaleHint 用于默认容差的比例尺，通常取曲线包围盒对角线；非正值按 1 处理。
 * @param options 采样选项：弦高容差、最大线段数和最大递归深度。
 */
export declare function sampleEvaluatedCurve<T extends AnyVec>(evaluate: (t: number) => T, t0: number, t1: number, scaleHint: number, options?: SplineSampleOptions): T[];
