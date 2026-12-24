/**
 * USDA 文本解析器、USDC Crate 读取器和 USD 场景构建器共用的内部图层模型。
 */

export type UsdSpecifier = "def" | "over" | "class";

export interface UsdReference {
    /**
     * 图层资源路径；内部引用（同一图层内引用）时为空字符串。
     */
    assetPath: string;
    /**
     * 目标 prim 路径；未指定或为空时指向被引用图层的 `defaultPrim`。
     */
    primPath?: string;
    /**
     * 图层时间偏移量，用于把被引用图层的时间映射到当前图层。
     */
    layerOffset?: number;
    /**
     * 图层时间缩放系数。
     */
    layerScale?: number;
    /**
     * 自定义数据字典，承载该引用上的 `customData` 元数据。
     */
    customData?: Record<string, any>;
}

export interface UsdSubLayer {
    /**
     * 子图层的资源路径。
     */
    assetPath: string;
    /**
     * 子图层的时间偏移量。
     */
    layerOffset?: number;
    /**
     * 子图层的时间缩放系数。
     */
    layerScale?: number;
}

export interface UsdTimeSample {
    /**
     * 时间码（TimeCode）。
     */
    time: number;
    /**
     * 该时间码对应的属性值。
     */
    value: any;
}

/**
 * 与 SdfListOp 兼容的列表字段操作（references、payload、inherits、
 * specializes、apiSchemas、variantSets、关系目标、属性连接等）。
 */
export interface UsdListOp<T = any> {
    /**
     * 是否为显式 list-op；为真时仅使用 `explicit` 列表并整体替换较弱意见。
     */
    isExplicit?: boolean;
    /**
     * 显式列表；存在时覆盖所有较弱意见。
     */
    explicit?: T[];
    /**
     * 前置项列表，按顺序插入到结果最前面。
     */
    prepended?: T[];
    /**
     * 追加项列表，移到结果末尾（必要时插入）。
     */
    appended?: T[];
    /**
     * 新增项列表，仅当结果中尚无该项时追加到末尾。
     */
    added?: T[];
    /**
     * 删除项列表，从较弱结果中移除。
     */
    deleted?: T[];
    /**
     * 排序项列表，把指定项按顺序移到结果前面。
     */
    ordered?: T[];
}

export type UsdArrayEditOp =
    | "write" | "writeRef" | "insert" | "insertRef" | "erase"
    | "minsize" | "minsizeFill" | "resize" | "resizeFill" | "maxsize";

export interface UsdArrayEditInstruction {
    /**
     * 要执行的数组编辑指令类型。
     */
    op: UsdArrayEditOp;
    /**
     * 字面量值（用于 `write`/`insert`/`minsizeFill`/`resizeFill`）。
     */
    value?: any;
    /**
     * 主索引（`write`/`insert`/`erase` 的目标索引，或引用写入的源索引）。
     */
    index?: number;
    /**
     * 目标索引（用于 `writeRef`/`insertRef`）。
     */
    toIndex?: number;
    /**
     * 尺寸参数（用于 `minsize`/`resize`/`maxsize`）。
     */
    size?: number;
}

/** 应用于较弱数组的 VtArrayEdit 兼容编辑程序。 */
export interface UsdArrayEdit {
    /**
     * 类型判别标记，用于识别 VtArrayEdit 兼容的编辑程序。
     */
    __usdArrayEdit: true;
    /**
     * 按顺序执行的数组编辑指令列表。
     */
    instructions: UsdArrayEditInstruction[];
}

export type UsdSplineCurveType = "bezier" | "hermite";
export type UsdSplineInterp = "none" | "held" | "linear" | "curve";
export type UsdSplineExtrapMode = "none" | "held" | "linear" | "sloped" | "loopRepeat" | "loopReset" | "loopOscillate";

export interface UsdSplineTangent {
    /**
     * 切线柄宽度，用于缩放切线端点导数的长度。
     */
    width?: number;
    /**
     * 切线斜率。
     */
    slope?: number;
    /**
     * 切线算法：`none`（无）、`custom`（自定义）或 `autoEase`（自动缓动）。
     */
    algorithm?: "none" | "custom" | "autoEase";
}

export interface UsdSplineKnot {
    /**
     * 节点的时间码。
     */
    time: number;
    /**
     * 节点处的样条值。
     */
    value: number;
    /**
     * 左极限值；仅在双值节点（`dualValued`）上使用。
     */
    preValue?: number;
    /**
     * 该节点是否为双值节点（左右极限值不同）。
     */
    dualValued?: boolean;
    /**
     * 从该节点到下一节点区间所用的插值方式。
     */
    nextInterp?: UsdSplineInterp;
    /**
     * 该节点之后区间的曲线类型（Bezier 或 Hermite）。
     */
    curveType?: UsdSplineCurveType;
    /**
     * 进入该节点时的前置切线。
     */
    preTangent?: UsdSplineTangent;
    /**
     * 离开该节点时的后置切线。
     */
    postTangent?: UsdSplineTangent;
    /**
     * 节点携带的自定义数据。
     */
    customData?: Record<string, any>;
}

export interface UsdSplineExtrapolation {
    /**
     * 外推模式：`none`、`held`、`linear`、`sloped` 或循环模式。
     */
    mode: UsdSplineExtrapMode;
    /**
     * `sloped` 外推使用的斜率。
     */
    slope?: number;
    /**
     * 循环外推模式：`repeat`（重复）、`reset`（重置）或 `oscillate`（往返振荡）。
     */
    loopMode?: "repeat" | "reset" | "oscillate";
    /**
     * 循环边界的周期时长（以时间码为单位）。
     */
    loopBoundaryTime?: number;
}

export interface UsdSplineLoopParams {
    /**
     * 原型区间的起始时间码。
     */
    protoStart: number;
    /**
     * 原型区间的结束时间码。
     */
    protoEnd: number;
    /**
     * 原型之前需要重复的循环次数。
     */
    numPreLoops: number;
    /**
     * 原型之后需要重复的循环次数。
     */
    numPostLoops: number;
    /**
     * 每次循环重复时叠加的值偏移量。
     */
    valueOffset: number;
}

/**
 * 解析后的 TsSpline 值表示（对应 USDA 的 `.spline = {...}` 或
 * Crate 的 Spline 值类型）。
 */
export interface UsdSpline {
    /**
     * 类型判别标记，用于识别解析后的 TsSpline 值。
     */
    __usdSpline: true;
    /**
     * 样条的默认曲线类型（Bezier 或 Hermite）。
     */
    curveType: UsdSplineCurveType;
    /**
     * 样条值的数据类型名，例如 `float`。
     */
    valueType?: string;
    /**
     * 第一个节点之前的外推设置。
     */
    preExtrapolation: UsdSplineExtrapolation;
    /**
     * 最后一个节点之后的外推设置。
     */
    postExtrapolation: UsdSplineExtrapolation;
    /**
     * 循环外推所需的参数（原型区间与循环次数）。
     */
    loopParams?: UsdSplineLoopParams;
    /**
     * 按时间排序的样条节点列表。
     */
    knots: UsdSplineKnot[];
}

export interface UsdPropertySpec {
    /**
     * 属性名（不含所属 prim 的路径前缀）。
     */
    name: string;
    /**
     * 声明的属性类型（例如 `point3f[]`）；关系的类型名为 `rel`。
     */
    typeName: string;
    /**
     * 该属性是否为关系（relationship）。
     */
    isRelationship?: boolean;
    /**
     * USD 可变性标记（例如 `uniform` 或 `varying`）。
     */
    variability?: string;
    /**
     * 该属性是否为 custom 属性。
     */
    custom?: boolean;
    /**
     * 属性的默认值（非时间采样值）。
     */
    value?: any;
    /**
     * 是否已写入默认值，用于区分“没有值”与“值为 `undefined`”。
     */
    hasValue?: boolean;
    /**
     * 该属性的时间采样列表。
     */
    timeSamples?: UsdTimeSample[];
    /**
     * 属性连接（connection）的目标路径列表。
     */
    connections?: string[];
    /**
     * 关系目标或属性连接的 list-op 元数据。
     */
    listOps?: Record<string, UsdListOp>;
    /**
     * 当文件中出现 `.spline = {...}` 时解析得到的样条。
     */
    spline?: UsdSpline;
    /**
     * 属性级元数据字典。
     */
    metadata: Record<string, any>;
}

export interface UsdVariantBody {
    /**
     * variant body 的元数据字典。
     */
    metadata: Record<string, any>;
    /**
     * 在该 variant body 上直接写入的原始 list-op 字段。
     */
    listOps?: Record<string, UsdListOp>;
    /**
     * 该 variant body 中的属性表（按属性名索引）。
     */
    properties: Record<string, UsdPropertySpec>;
    /**
     * 该 variant body 直接包含的子 prim 列表。
     */
    children: UsdPrimSpec[];
    /**
     * 该 variant body 内部嵌套的 variantSet：`variantSet` 名 → variant 名 → variant body。
     */
    variantSets?: Record<string, Record<string, UsdVariantBody>>;
}

export interface UsdPrimSpec {
    /**
     * prim 名称（不含父路径）。
     */
    name: string;
    /**
     * prim 说明符（`def`、`over` 或 `class`）。
     */
    specifier: UsdSpecifier;
    /**
     * prim 的类型名（例如 `Mesh`、`Xform`）；未声明时为空。
     */
    typeName?: string;
    /**
     * prim 级元数据字典。
     */
    metadata: Record<string, any>;
    /**
     * 在该 prim 上直接写入的原始 list-op 字段（用于精确组合）。
     */
    listOps?: Record<string, UsdListOp>;
    /**
     * 该 prim 的属性表（按属性名索引）。
     */
    properties: Record<string, UsdPropertySpec>;
    /**
     * 该 prim 直接包含的子 prim 列表。
     */
    children: UsdPrimSpec[];
    /**
     * `variantSet` 名 → variant 名 → 该 variant 下写入的内容。
     */
    variantSets?: Record<string, Record<string, UsdVariantBody>>;
    /**
     * 诊断用的来源位置：USDA 为源码行号，USDC 为 spec 索引。
     */
    sourceIndex?: number;
}

export interface UsdLayer {
    /**
     * 图层编码格式（`usda` 文本或 `usdc` Crate 二进制）。
     */
    encoding: "usda" | "usdc";
    /**
     * 规范化图层标识符（包内路径或解析后的 URL/路径）。
     */
    identifier: string;
    /**
     * 图层级元数据字典。
     */
    metadata: Record<string, any>;
    /**
     * 图层根级 prim 列表。
     */
    prims: UsdPrimSpec[];
    /**
     * USDA 文本版本 token 或 USDC 版本三元组字符串。
     */
    version: string;
    /**
     * 非致命解析提示，最终通过 `model.metadata.limitations` 暴露。
     */
    limitations: string[];
}

export interface UsdComposedProperty extends UsdPropertySpec {
    /**
     * 提供获胜意见的图层内 prim 路径。
     */
    sourcePrimPath?: string;
    /**
     * 仍需由更强意见继续应用的 list-op 操作。
     */
    listOps?: Record<string, UsdListOp>;
}

export interface UsdComposedPrim {
    /**
     * prim 名称。
     */
    name: string;
    /**
     * 组合后的绝对 prim 路径。
     */
    path: string;
    /**
     * prim 类型名。
     */
    typeName?: string;
    /**
     * 组合后生效的 prim 说明符。
     */
    specifier: UsdSpecifier;
    /**
     * 组合后的 prim 元数据。
     */
    metadata: Record<string, any>;
    /**
     * 最强本地 spec 写入、尚未应用到较弱 arc 的 list-op。
     */
    listOps?: Record<string, UsdListOp>;
    /**
     * 组合后的属性表。
     */
    properties: Record<string, UsdComposedProperty>;
    /**
     * 组合后的子 prim 列表。
     */
    children: UsdComposedPrim[];
    /**
     * 该 prim 是否处于激活状态（active）。
     */
    active: boolean;
    /**
     * 该 prim 是否标记为 instanceable。
     */
    instanceable: boolean;
    /**
     * 当 `def` 或 reference/payload 提供定义时为真。
     */
    defined: boolean;
    /**
     * 提供获胜 prim 头的图层键。
     */
    sourceKey?: string;
    /**
     * 提供获胜 prim 头的图层内 prim 路径。
     */
    layerPath?: string;
    /**
     * 该 prim 是否来自 reference/inherit 展开，而不是直接嵌套。
     */
    composedFromArc?: boolean;
    /**
     * 合并后的 variantSet 及其定义图层上下文（用于 variant 选择）。
     */
    variantSets?: Record<string, Record<string, ComposedVariantBody>>;
}

export interface ComposedVariantBody {
    /**
     * 该 variant 对应的原始 variant body。
     */
    body: UsdVariantBody;
    /**
     * 定义该 variant 的图层键。
     */
    layerKey: string;
    /**
     * 该 variant 所属的图层内 prim 路径。
     */
    layerPath: string;
}
