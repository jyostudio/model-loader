/**
 * USD 动画值辅助函数：VtArrayEdit 应用与 TsSpline 求值
 * （支持 Bezier/Hermite 节点、held/linear/curve 区间，以及
 * none/held/linear/sloped/loop 外推）。
 */
import type {
    UsdArrayEdit,
    UsdArrayEditInstruction,
    UsdSpline,
    UsdSplineKnot
} from "./types.js";

/**
 * 判断值是否为 VtArrayEdit 兼容的编辑程序对象（带 `__usdArrayEdit` 标记且 `instructions` 为数组）。
 *
 * @param value 要检查的值。
 */
export function isArrayEditValue(value: any): value is UsdArrayEdit {
    return !!value && typeof value === "object" && value.__usdArrayEdit === true &&
        Array.isArray(value.instructions);
}

/**
 * 判断值是否为解析后的 TsSpline 对象（带 `__usdSpline` 标记且 `knots` 为数组）。
 *
 * @param value 要检查的值。
 */
export function isSplineValue(value: any): value is UsdSpline {
    return !!value && typeof value === "object" && value.__usdSpline === true &&
        Array.isArray(value.knots);
}

/**
 * 按值的形状生成零值模板：数字为 0、布尔为 false、字符串为空串，数组与对象递归生成同形状的默认值。
 *
 * @param value 用作形状模板的值。
 */
function defaultValueFor(value: any): any {
    if (typeof value === "number") return 0;
    if (typeof value === "boolean") return false;
    if (typeof value === "string") return "";
    if (Array.isArray(value)) return value.map(defaultValueFor);
    if (value && typeof value === "object") {
        // 很少需要真正克隆元组/向量类对象，
        // 常见向量形状直接生成同形状的零值即可。
        const out: Record<string, any> = {};
        for (const key of Object.keys(value)) out[key] = defaultValueFor(value[key]);
        return out;
    }
    return 0;
}

/**
 * 返回数组首项作为扩容时的零值模板；空数组时返回 0。
 *
 * @param arr 模板数组。
 */
function templateForArray(arr: any[]): any {
    if (arr.length > 0) return arr[0];
    return 0;
}

/**
 * 根据 USD 属性类型名（如 `point3f[]`、`matrix4d`）返回该类型的零值；数组类型先去掉 `[]` 后缀取基类型。
 *
 * @param typeName USD 类型名；未提供时返回 0。
 */
function defaultForType(typeName: string | undefined): any {
    if (!typeName) return 0;
    const base = typeName.endsWith("[]") ? typeName.slice(0, -2) : typeName;
    switch (base) {
        case "bool": return false;
        case "string": case "token": case "asset": return "";
        case "point2f": case "point2d": case "point2h":
        case "vector2f": case "vector2d": case "vector2h":
        case "normal2f": case "texCoord2f": case "texCoord2d": case "texCoord2h":
        case "float2": case "double2": case "half2": case "int2":
            return [0, 0];
        case "point3f": case "point3d": case "point3h":
        case "vector3f": case "vector3d": case "vector3h":
        case "normal3f": case "normal3d": case "normal3h":
        case "color3f": case "color3d": case "color3h":
        case "texCoord3f": case "texCoord3d": case "texCoord3h":
        case "float3": case "double3": case "half3": case "int3": return [0, 0, 0];
        case "color4f": case "color4d": case "color4h":
        case "float4": case "double4": case "half4": case "int4":
        case "quatd": case "quatf": case "quath": return [0, 0, 0, 0];
        case "matrix2d": return new Array(4).fill(0);
        case "matrix3d": return new Array(9).fill(0);
        case "matrix4d": case "frame4d": return new Array(16).fill(0);
        default: return 0;
    }
}

/**
 * 按 VtArrayEditBuilder 的语义把 VtArrayEdit 指令序列应用到基准数组上，返回新数组而不修改原数组。
 *
 * @param edit 要应用的数组编辑程序；未提供时返回基准数组的副本。
 * @param base 基准数组。
 * @param elementType 元素类型名，用于在空数组扩容时确定默认零值。
 */
export function applyArrayEdit(
    edit: UsdArrayEdit | undefined,
    base: readonly any[] = [],
    elementType?: string
): any[] {
    const out: any[] = Array.isArray(base) ? base.slice() : [];
    const normalizeRef = 
        /**
         * 把可能为负的引用索引转换为 `[0, size)` 内的合法索引；越界时返回 undefined。
         *
         * @param index 原始索引。
         * @param size 当前数组长度。
         */
        (index: number, size: number): number | undefined => {
        let i = index;
        if (i < 0) i += size;
        return i >= 0 && i < size ? i : undefined;
    };
    const normalizeInsert = 
        /**
         * 把插入位置规范化为 `[0, size]` 内的合法索引：负索引从末尾换算，undefined、MIN_SAFE_INTEGER 或负无穷等哨兵值表示追加到末尾；越界时返回 undefined。
         *
         * @param index 原始插入位置。
         * @param size 当前数组长度。
         */
        (index: number | undefined, size: number): number | undefined => {
        if (index === undefined || index === Number.MIN_SAFE_INTEGER) return size;
        let i = index;
        if (i === Number.NEGATIVE_INFINITY) return size;
        if (i < 0) i += size;
        return i >= 0 && i <= size ? i : undefined;
    };
    for (const ins of edit?.instructions ?? []) {
        switch (ins.op) {
            case "write": {
                const idx = normalizeRef(ins.index ?? 0, out.length);
                if (idx !== undefined) out[idx] = ins.value;
                break;
            }
            case "writeRef": {
                const src = normalizeRef(ins.index ?? 0, out.length);
                const dst = normalizeRef(ins.toIndex ?? 0, out.length);
                if (src !== undefined && dst !== undefined) out[dst] = out[src];
                break;
            }
            case "insert": {
                const idx = normalizeInsert(ins.index, out.length);
                if (idx !== undefined) out.splice(idx, 0, ins.value);
                break;
            }
            case "insertRef": {
                const src = normalizeRef(ins.index ?? 0, out.length);
                if (src === undefined) break;
                const value = out[src];
                const dst = normalizeInsert(ins.toIndex, out.length);
                if (dst !== undefined) out.splice(dst, 0, value);
                break;
            }
            case "erase": {
                const idx = normalizeRef(ins.index ?? 0, out.length);
                if (idx !== undefined) out.splice(idx, 1);
                break;
            }
            case "minsize":
            case "resize": {
                const size = ins.size ?? 0;
                if (!Number.isInteger(size) || size < 0) break;
                if (ins.op === "minsize") {
                    if (out.length < size) {
                        while (out.length < size) {
                            out.push(out.length > 0 ? defaultValueFor(templateForArray(out)) : defaultForType(elementType));
                        }
                    }
                } else {
                    while (out.length < size) {
                        out.push(ins.value !== undefined
                            ? structuredCloneLike(ins.value)
                            : (out.length > 0 ? defaultValueFor(templateForArray(out)) : defaultForType(elementType)));
                    }
                    if (out.length > size) out.length = size;
                }
                break;
            }
            case "minsizeFill":
            case "resizeFill": {
                const size = ins.size ?? 0;
                if (!Number.isInteger(size) || size < 0) break;
                const fill = ins.value;
                if (ins.op === "minsizeFill") {
                    while (out.length < size) out.push(structuredCloneLike(fill));
                } else {
                    while (out.length < size) out.push(structuredCloneLike(fill));
                    if (out.length > size) out.length = size;
                }
                break;
            }
            case "maxsize": {
                const size = ins.size ?? 0;
                if (Number.isInteger(size) && size >= 0 && out.length > size) out.length = size;
                break;
            }
            default:
                break;
        }
    }
    return out;
}

/**
 * 递归克隆数组与普通对象，返回不共享可变结构的副本。
 *
 * @param value 要克隆的值。
 */
function structuredCloneLike(value: any): any {
    if (Array.isArray(value)) return value.map(structuredCloneLike);
    if (value && typeof value === "object") {
        const out: Record<string, any> = {};
        for (const [k, v] of Object.entries(value)) out[k] = structuredCloneLike(v);
        return out;
    }
    return value;
}

/**
 * 读取节点在指定一侧的切线斜率；未定义或非有限时返回 0。
 *
 * @param knot 样条节点。
 * @param side 取进入节点的前置切线（`pre`）还是离开节点的后置切线（`post`）。
 */
function slopeAt(knot: UsdSplineKnot, side: "pre" | "post"): number {
    const tangent = side === "pre" ? knot.preTangent : knot.postTangent;
    if (tangent && typeof tangent.slope === "number" && Number.isFinite(tangent.slope)) return tangent.slope;
    return 0;
}

/**
 * 在区间 `[0, dt]` 上按 Hermite 基函数插值，同时匹配两端的值与切线斜率。
 *
 * @param va 区间起点的值。
 * @param vb 区间终点的值。
 * @param ma 起点的切线斜率（值/时间）。
 * @param mb 终点的切线斜率（值/时间）。
 * @param dt 区间时长。
 * @param u 归一化参数（0–1）。
 */
function hermite(va: number, vb: number, ma: number, mb: number, dt: number, u: number): number {
    const u2 = u * u;
    const u3 = u2 * u;
    const h00 = 2 * u3 - 3 * u2 + 1;
    const h10 = u3 - 2 * u2 + u;
    const h01 = -2 * u3 + 3 * u2;
    const h11 = u3 - u2;
    return h00 * va + h10 * dt * ma + h01 * vb + h11 * dt * mb;
}

/**
 * 计算两个相邻节点之间在给定时间码处的值，支持 held/none、linear 与 curve（Hermite 或 Bezier）插值。
 *
 * @param a 左节点。
 * @param b 右节点。
 * @param time 要求值的时间码。
 */
function segmentValue(a: UsdSplineKnot, b: UsdSplineKnot, time: number): number {
    const dt = b.time - a.time;
    if (!(dt > 0)) return a.value;
    const u = Math.min(1, Math.max(0, (time - a.time) / dt));
    const mode = a.nextInterp ?? "curve";
    const vb = b.dualValued && b.preValue !== undefined && time < b.time ? b.preValue : b.value;
    if (mode === "held" || mode === "none") return a.value;
    if (mode === "linear") return a.value + (vb - a.value) * u;
    // "curve" 或未指定：使用 Hermite/Bezier 插值。
    let va = a.value;
    if (a.dualValued && a.preValue !== undefined && time === a.time) va = a.value;
    const ma = slopeAt(a, "post");
    const mb = slopeAt(b, "pre");
    if (a.curveType === "bezier" || b.curveType === "bezier") {
        // Bezier 切线宽度会缩窄或放宽切线柄；这里使用
        // 由宽度推导出的、相对当前区间的端点导数。
        const wa = a.postTangent?.width;
        const wb = b.preTangent?.width;
        const da = wa && wa > 0 ? ma * (dt / (3 * wa)) : ma;
        const db = wb && wb > 0 ? mb * (dt / (3 * wb)) : mb;
        return hermite(va, vb, da, db, dt, u);
    }
    return hermite(va, vb, ma, mb, dt, u);
}

/**
 * 根据样条的外推设置计算区间外某个时间点的值；返回 undefined 表示 `none` 模式下该时间无值。
 *
 * @param spline 样条定义。
 * @param knot 边界节点（首个或最后一个）。
 * @param time 区间外的时间码。
 * @param before 为真表示在首个节点之前，否则在最后一个节点之后。
 */
function extrapolate(spline: UsdSpline, knot: UsdSplineKnot, time: number, before: boolean): number | undefined {
    const extrap = before ? spline.preExtrapolation : spline.postExtrapolation;
    const mode = extrap?.mode ?? "held";
    if (mode === "none") return undefined;
    if (mode === "held") return knot.value;
    const edge = before ? spline.knots[0] : spline.knots[spline.knots.length - 1];
    if (mode === "sloped") return knot.value + (extrap.slope ?? 0) * (time - edge.time);
    if (mode === "linear") {
        if (spline.knots.length < 2) return knot.value;
        const a = before ? spline.knots[0] : spline.knots[spline.knots.length - 2];
        const b = before ? spline.knots[1] : spline.knots[spline.knots.length - 1];
        const dt = b.time - a.time;
        if (!(dt > 0)) return knot.value;
        const slope = (b.value - a.value) / dt;
        return knot.value + slope * (time - edge.time);
    }
    if (mode === "loopRepeat" || mode === "loopReset" || mode === "loopOscillate") {
        if (spline.knots.length < 2) return knot.value;
        const start = spline.loopParams?.protoStart ?? spline.knots[0].time;
        const end = spline.loopParams?.protoEnd ?? spline.knots[spline.knots.length - 1].time;
        const period = end - start;
        if (!(period > 0)) return knot.value;
        const offset = spline.loopParams?.valueOffset ?? 0;
        let local = start + ((((time - start) % period) + period) % period);
        let valueOffset = 0;
        if (mode === "loopRepeat") {
            const n = Math.floor((time - start) / period);
            valueOffset = n * ((spline.knots[spline.knots.length - 1].value - spline.knots[0].value) + offset);
        } else if (mode === "loopOscillate") {
            const phase = Math.floor((time - start) / period);
            if (phase % 2 !== 0) local = end - (local - start);
        }
        // 在节点区间内对映射后的时间求值。
        const v = evaluateSplineCore(spline, local, true);
        return v === undefined ? knot.value : v + valueOffset;
    }
    return knot.value;
}

/**
 * 在节点区间内对样条求值：节点上直接返回值，区间内使用段插值，区间外调用外推；假定样条至少有一个节点。
 *
 * @param spline 样条定义。
 * @param time 时间码。
 * @param _insideLoop 循环求值内部标记（当前未使用，保留以匹配调用签名）。
 */
function evaluateSplineCore(spline: UsdSpline, time: number, _insideLoop = false): number | undefined {
    const knots = spline.knots;
    if (knots.length === 0) return 0;
    if (knots.length === 1) return knots[0].value;
    if (time < knots[0].time) return extrapolate(spline, knots[0], time, true);
    if (time > knots[knots.length - 1].time) {
        const last = knots[knots.length - 1];
        return extrapolate(spline, last, time, false);
    }
    for (let i = 0; i < knots.length; i++) {
        if (Math.abs(knots[i].time - time) <= 1e-12) return knots[i].value;
        if (i + 1 < knots.length && time > knots[i].time && time < knots[i + 1].time) {
            return segmentValue(knots[i], knots[i + 1], time);
        }
    }
    return knots[knots.length - 1].value;
}

/**
 * 对 TsSpline 在给定时间求值；输入不是样条或时间非有限时返回 undefined。
 *
 * @param spline 要计算的样条。
 * @param time 时间码。
 */
export function evaluateSpline(spline: UsdSpline, time: number): number | undefined {
    if (!isSplineValue(spline)) return undefined;
    if (!Number.isFinite(time)) return undefined;
    return evaluateSplineCore(spline, time);
}
