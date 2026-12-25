/**
 * USD 组合与场景提取。
 *
 * 把本地 prim spec、references/payloads、inherits 与简单的 variant
 * 选择组合成一个小型静态场景图，然后把静态变换烘焙进独立网格，
 * 并解析 UsdPreviewSurface/UsdUVTexture 材质。
 */
import { Vector3 } from "@jyostudio/math";
import type { Model, Mesh, Material, TextureMap, SceneNode } from "../../core/model.js";
import { GeometryType } from "../../core/model.js";
import type { ModelLoadOptions } from "../../core/load-options.js";
import { createEmptyModel, createEmptyMesh, MeshBuilder, transformMeshInPlace } from "../../utils/geometry.js";
import {
    IDENTITY_MAT4,
    axisAngleMat4,
    eulerMat4,
    identityMat4,
    invertMat4,
    multiplyMat4,
    quaternionMat4,
    scaleMat4,
    translationMat4,
    isIdentityMat4
} from "../../utils/transform.js";
import type {
    ComposedVariantBody,
    UsdComposedPrim,
    UsdComposedProperty,
    UsdLayer,
    UsdPrimSpec,
    UsdPropertySpec,
    UsdReference,
    UsdSpecifier,
    UsdTimeSample,
    UsdVariantBody
} from "./types.js";
import { applyListOp, cloneListOp, mergeListOpMetadata } from "./list-op.js";
import { buildPrimitiveGeometry, type PrimitiveGeometry } from "./primitives.js";
import {
    buildCurveGeometry,
    buildCurveTubeGeometry,
    buildNurbsSurfaceGeometry,
    buildTetMeshGeometry,
    type CurveGeometry
} from "./gprim-geometry.js";
import { subdivideMesh } from "./subdivision.js";
import { evaluateMaterialGraph, type TextureBindingInfo } from "./shader-graph.js";
import {
    evaluatePathExpression,
    rewritePathExpressionPrefix,
    type PathExpressionContext
} from "./path-expression.js";
import {
    applyArrayEdit,
    evaluateSpline,
    isArrayEditValue,
    isSplineValue
} from "./animation.js";
import { decodeImage, sampleImage } from "./image.js";

export interface USDLoadOptions extends ModelLoadOptions {
    /**
     * 求值 `timeSamples` 使用的时间码；缺省时采用默认值或首个采样。
     */
    time?: number;
    /**
     * `time` 的别名，提供另一个时间码选项名。
     */
    timeCode?: number;
    /**
     * `time` 的等价别名（USD 风格命名）。
     */
    usdTime?: number;
    /**
     * 请求的材质用途（例如 `preview` / `full`）；缺省表示 allPurpose。
     */
    materialPurpose?: string;
    /**
     * 默认 CPU 细分级（用于 catmullClark/loop/bilinear，默认 1，最大 4）。
     */
    subdivisionLevel?: number;
    /**
     * 可选的几何 purpose 过滤列表（例如 `["render","default"]`）；缺省保留全部。
     */
    purposes?: string[];
    /**
     * BasisCurves/NurbsCurves/HermiteCurves 每个 span 的采样段数（默认 16）。
     */
    curveTessellation?: number;
    /**
     * NurbsPatch 曲面每个参数方向每个 span 的采样段数（默认 12）。
     */
    surfaceTessellation?: number;
    /**
     * 是否把曲线 prim 作为三角化圆管输出而不是线网格（默认 false）。
     */
    curvesAsTubes?: boolean;
}

export interface ResolvedTexture {
    /**
     * 纹理文件路径。
     */
    file: string;
    /**
     * 嵌入在传入数据中的纹理内容（字节或字符串）。
     */
    embeddedContent?: Uint8Array | string;
    /**
     * 从外部资源预取得到的纹理字节。
     */
    externalContent?: Uint8Array;
}

export interface UsdBuildEnvironment {
    /**
     * 根图层键。
     */
    rootKey: string;
    /**
     * 按图层键读取图层数据。
     *
     * @param key 图层键。
     */
    getLayer(key: string): UsdLayer | undefined;
    /**
     * 解析外部引用图层；可附带引用的图层时间偏移与缩放参数。
     *
     * @param fromKey 发起引用的图层键。
     * @param assetPath 引用图层的资源路径。
     * @param refOffset 引用的图层时间偏移（默认 0）。
     * @param refScale 引用的图层时间缩放（默认 1）。
     */
    resolveReferenceLayer(
        fromKey: string,
        assetPath: string,
        refOffset?: number,
        refScale?: number
    ): { 
        /**
         * 解析出的图层键。
         */
        key: string; 
        /**
         * 解析出的图层数据。
         */
        layer: UsdLayer } | undefined;
    /**
     * 解析纹理资源为 `ResolvedTexture`（文件路径以及可选的嵌入/外部字节）。
     *
     * @param fromKey 发起纹理引用的图层键。
     * @param assetPath 纹理资产路径。
     */
    resolveTexture(fromKey: string, assetPath: string): ResolvedTexture;
    /**
     * 可选的 `<UDIM>` 模板展开钩子，返回匹配的资产路径。
     *
     * @param fromKey 发起纹理引用的图层键。
     * @param template 含 `<UDIM>` 占位符的纹理路径模板。
     */
    findUdimTextureAssets?(fromKey: string, template: string): string[];
    /**
     * 构建过程中收集的非致命限制信息。
     */
    limitations: string[];
    /**
     * 解析外部资源期间观察的可选取消信号。
     */
    signal?: AbortSignal;
}

const MAX_PRIMS = 100_000;
const MAX_FACES = 1_000_000;
const MAX_FACE_VERTICES = 1_000_000;
const MAX_COMPOSE_DEPTH = 64;
const MAX_CONNECTION_DEPTH = 12;
const MAX_STRING_LENGTH = 16 * 1024 * 1024;

const UNSUPPORTED_RENDERABLE_TYPES = new Set<string>();

const CURVE_GPRIM_TYPES = new Set([
    "BasisCurves", "NurbsCurves", "HermiteCurves", "Curves"
]);

const SURFACE_GPRIM_TYPES = new Set([
    "NurbsPatch", "NurbsSurface"
]);

const SUPPORTED_GPRIM_TYPES = new Set([
    "Cube", "Sphere", "Cone", "Capsule", "Cylinder", "Plane", "Points"
]);

/**
 * 抛出带 `USDLoader:` 前缀与上下文的错误。
 *
 * @param context 出错位置的上下文（prim 或属性路径）。
 * @param message 错误说明。
 */
function fail(context: string, message: string): never {
    throw new Error(`USDLoader: ${context}: ${message}`);
}

/**
 * 判断错误值是否具有 `AbortError` 名称。
 *
 * @param error 要检查的值。
 */
function isAbortErrorLike(error: unknown): boolean {
    return !!error && typeof error === "object" &&
        (error as { 
            /**
             * 错误名称（可能为 `AbortError`）。
             */
            name?: unknown }).name === "AbortError";
}

/**
 * 若构建环境的取消信号已触发，则抛出其中止原因或新的 AbortError。
 *
 * @param env 构建环境。
 */
function throwIfEnvAborted(env: UsdBuildEnvironment): void {
    const signal = env.signal;
    if (!signal?.aborted) return;
    if (signal.reason !== undefined) throw signal.reason;
    const error = new Error("USDLoader: 操作已中止。");
    error.name = "AbortError";
    throw error;
}

/**
 * 把布尔、数字或字符串值规范化为布尔值；无法判断时返回回退值。
 *
 * @param value 原始值。
 * @param fallback 无法判断时使用的回退值（默认 false）。
 */
function normalizeBool(value: any, fallback = false): boolean {
    if (typeof value === "boolean") return value;
    if (typeof value === "number") return value !== 0;
    if (typeof value === "string") return value === "1" || value.toLowerCase() === "true";
    return fallback;
}

/**
 * 把数字或数字字符串规范化并校验为有限数值。
 *
 * @param value 原始值。
 * @param context 用于错误定位的上下文。
 */
function normalizeNumber(value: any, context: string): number {
    let n: number;
    if (typeof value === "number") n = value;
    else if (typeof value === "string" && value.trim() !== "") n = Number(value);
    else fail(context, `期望数字，实际 ${JSON.stringify(value)}`);
    if (!Number.isFinite(n)) fail(context, `数字必须有限，实际 ${value}`);
    return n;
}

/**
 * 把值规范化为三维数值向量。
 *
 * @param value 原始值（至少 3 个分量）。
 * @param context 用于错误定位的上下文。
 */
function normalizeVec3(value: any, context: string): [number, number, number] {
    if (!Array.isArray(value) || value.length < 3) fail(context, "期望 3 分量向量");
    return [
        normalizeNumber(value[0], context),
        normalizeNumber(value[1], context),
        normalizeNumber(value[2], context)
    ];
}

/**
 * 把值规范化为二维数值向量。
 *
 * @param value 原始值（至少 2 个分量）。
 * @param context 用于错误定位的上下文。
 */
function normalizeVec2(value: any, context: string): [number, number] {
    if (!Array.isArray(value) || value.length < 2) fail(context, "期望 2 分量向量");
    return [normalizeNumber(value[0], context), normalizeNumber(value[1], context)];
}

/**
 * 把数组或类型化数组规范化为有限数值数组。
 *
 * @param value 原始值。
 * @param context 用于错误定位的上下文。
 */
function floatArray(value: any, context: string): number[] {
    if (!Array.isArray(value) && !ArrayBuffer.isView(value)) fail(context, "期望数值数组");
    const arr = value as ArrayLike<any>;
    const out = new Array<number>(arr.length);
    for (let i = 0; i < arr.length; i++) out[i] = normalizeNumber(arr[i], `${context}[${i}]`);
    return out;
}

/**
 * 把数组规范化为整数数组（遇到非整数会报错）。
 *
 * @param value 原始值。
 * @param context 用于错误定位的上下文。
 */
function intArray(value: any, context: string): number[] {
    const nums = floatArray(value, context);
    for (let i = 0; i < nums.length; i++) {
        if (!Number.isInteger(nums[i])) fail(`${context}[${i}]`, `期望整数，实际 ${nums[i]}`);
    }
    return nums;
}

/**
 * 把 relationship 值规范化为非空字符串目标数组。
 *
 * @param value relationship 的原始值。
 */
function relationshipTargets(value: any): string[] {
    if (value === undefined || value === null) return [];
    if (typeof value === "string") return value ? [value] : [];
    if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string" && v.length > 0);
    return [];
}

interface CollectionBindingName {
    /**
     * 集合绑定的用途（`allPurpose` 或具体 purpose 名）。
     */
    purpose: string;
    /**
     * 集合绑定名称。
     */
    bindingName: string;
}

/**
 * 解析 `material:binding:collection:<name>`（allPurpose）与 `material:binding:collection:<purpose>:<name>` 关系名。
 *
 * @param name 关系属性名。
 */
function parseCollectionBindingName(name: string): CollectionBindingName | undefined {
    const parts = name.split(":");
    if (parts[0] !== "material" || parts[1] !== "binding" || parts[2] !== "collection") return undefined;
    if (parts.length === 4 && parts[3]) {
        return { purpose: "allPurpose", bindingName: parts[3] };
    }
    if (parts.length === 5 && parts[3] && parts[4]) {
        return { purpose: parts[3], bindingName: parts[4] };
    }
    return undefined;
}

/**
 * 判断集合材质绑定是否带有 `strongerThanDescendants` 语义。
 *
 * @param prop 绑定关系属性。
 */
function bindingIsStrongerThanDescendants(prop: UsdComposedProperty): boolean {
    const raw = prop.metadata.bindMaterialAs;
    if (typeof raw === "string") return raw === "strongerThanDescendants";
    if (Array.isArray(raw)) return raw.length > 0 && raw[0] === "strongerThanDescendants";
    return false;
}

/**
 * 深拷贝时间采样数组（值会递归克隆）。
 *
 * @param samples 原始时间采样列表。
 */
function cloneTimeSamples(samples: UsdTimeSample[] | undefined): UsdTimeSample[] | undefined {
    return samples ? samples.map(sample => ({ time: sample.time, value: cloneValue(sample.value) })) : undefined;
}

/**
 * 递归克隆数组与普通对象，返回值不共享可变结构。
 *
 * @param value 要克隆的值。
 */
function cloneValue(value: any): any {
    if (Array.isArray(value)) return value.map(cloneValue);
    if (value && typeof value === "object") {
        const out: Record<string, any> = {};
        for (const [k, v] of Object.entries(value)) out[k] = cloneValue(v);
        return out;
    }
    return value;
}

/**
 * 克隆属性 spec 为组合属性，并记录提供该意见的图层内 prim 路径。
 *
 * @param prop 原始属性 spec。
 * @param sourcePrimPath 来源图层内 prim 路径（可选）。
 */
function cloneProperty(prop: UsdPropertySpec, sourcePrimPath?: string): UsdComposedProperty {
    const out: UsdComposedProperty = {
        ...prop,
        value: cloneValue(prop.value),
        metadata: { ...prop.metadata },
        timeSamples: cloneTimeSamples(prop.timeSamples),
        connections: prop.connections ? [...prop.connections] : undefined,
        listOps: prop.listOps ? Object.fromEntries(
            Object.entries(prop.listOps).map(([key, op]) => [key, cloneListOp(op)!])
        ) : undefined,
        spline: prop.spline ? cloneValue(prop.spline) : undefined,
        sourcePrimPath
    };
    if (!out.hasValue) out.value = undefined;
    return out;
}

/**
 * 创建一个空的组合 prim。
 *
 * @param name prim 名称。
 * @param path 组合后的绝对路径。
 * @param defined 是否已定义（默认 false）。
 */
function emptyComposed(name: string, path: string, defined = false): UsdComposedPrim {
    return {
        name,
        path,
        specifier: "over",
        metadata: {},
        properties: {},
        children: [],
        active: true,
        instanceable: false,
        defined
    };
}

/**
 * 合并较强与较弱属性意见为组合属性（处理 list-op 目标与连接、arrayEdit 以及时间采样回退）。
 *
 * @param weaker 较弱属性。
 * @param stronger 较强属性。
 */
function mergeProperty(weaker: UsdComposedProperty, stronger: UsdComposedProperty): UsdComposedProperty {
    const result: UsdComposedProperty = {
        ...weaker,
        ...stronger,
        typeName: stronger.typeName || weaker.typeName,
        metadata: { ...weaker.metadata, ...stronger.metadata },
        sourcePrimPath: stronger.sourcePrimPath ?? weaker.sourcePrimPath
    };
    // relationship 目标与属性连接的 list-op。
    const targetOp = stronger.listOps?.targets;
    const connectionOp = stronger.listOps?.connections;
    if (weaker.isRelationship || stronger.isRelationship) {
        const weakTargets = weaker.value === undefined || weaker.value === null
            ? []
            : Array.isArray(weaker.value) ? weaker.value : [weaker.value];
        if (targetOp) {
            const merged = applyListOp(targetOp, weakTargets);
            result.value = merged;
            result.hasValue = true;
        } else if (stronger.hasValue) {
            result.value = cloneValue(stronger.value);
            result.hasValue = true;
        } else {
            result.value = cloneValue(weaker.value);
            result.hasValue = weaker.hasValue;
        }
    }
    if (connectionOp) {
        result.connections = applyListOp(connectionOp, weaker.connections ?? []);
    } else if (stronger.connections) {
        result.connections = [...stronger.connections];
    } else if (weaker.connections) {
        result.connections = [...weaker.connections];
    }
    delete result.listOps;
    if (!stronger.hasValue) {
        if (weaker.hasValue && !(weaker.isRelationship || stronger.isRelationship)) {
            result.hasValue = true;
            result.value = cloneValue(weaker.value);
        } else if (!(weaker.isRelationship || stronger.isRelationship)) {
            result.hasValue = false;
            result.value = undefined;
        }
    }
    if (!stronger.timeSamples && weaker.timeSamples) result.timeSamples = cloneTimeSamples(weaker.timeSamples);
    if (stronger.isRelationship === undefined) result.isRelationship = weaker.isRelationship;
    if (stronger.hasValue && isArrayEditValue(stronger.value)) {
        const weakBase = weaker.hasValue && Array.isArray(weaker.value) ? weaker.value : [];
        result.value = applyArrayEdit(stronger.value, weakBase, stronger.typeName || weaker.typeName);
        result.hasValue = true;
    }
    return result;
}

/**
 * 按 USD 组合语义合并两个组合 prim（属性、子 prim、元数据、variantSet 以及激活与实例化状态）。
 *
 * @param weaker 较弱 prim。
 * @param stronger 较强 prim。
 */
function mergeComposed(weaker: UsdComposedPrim, stronger: UsdComposedPrim): UsdComposedPrim {
    const properties: Record<string, UsdComposedProperty> = {};
    for (const [name, prop] of Object.entries(weaker.properties)) properties[name] = prop;
    for (const [name, prop] of Object.entries(stronger.properties)) {
        properties[name] = properties[name] ? mergeProperty(properties[name], prop) : prop;
    }
    const children: UsdComposedPrim[] = weaker.children.map(child => child);
    for (const strongChild of stronger.children) {
        const index = children.findIndex(child => child.name === strongChild.name);
        if (index >= 0) children[index] = mergeComposed(children[index], strongChild);
        else children.push(strongChild);
    }
    const metadataMerge = mergeListOpMetadata(
        stronger.metadata, stronger.listOps, weaker.metadata, weaker.listOps
    );
    const metadata: Record<string, any> = metadataMerge.metadata;
    if (stronger.metadata.variants && typeof stronger.metadata.variants === "object" && !Array.isArray(stronger.metadata.variants) &&
        weaker.metadata.variants && typeof weaker.metadata.variants === "object" && !Array.isArray(weaker.metadata.variants)) {
        metadata.variants = { ...weaker.metadata.variants, ...stronger.metadata.variants };
    }
    let variantSets: Record<string, Record<string, ComposedVariantBody>> | undefined;
    if (weaker.variantSets || stronger.variantSets) {
        variantSets = {};
        for (const source of [weaker.variantSets, stronger.variantSets]) {
            if (!source) continue;
            for (const [setName, variants] of Object.entries(source)) {
                const targetSet = variantSets[setName] ?? (variantSets[setName] = {});
                for (const [variantName, body] of Object.entries(variants)) {
                    targetSet[variantName] = body;
                }
            }
        }
    }
    const specifier = stronger.specifier === "def" || weaker.specifier === "def"
        ? "def"
        : (stronger.specifier === "class" ? "class" : weaker.specifier);
    const active = stronger.metadata.active === undefined
        ? weaker.active
        : normalizeBool(stronger.metadata.active, weaker.active);
    const instanceable = stronger.metadata.instanceable === undefined
        ? weaker.instanceable
        : normalizeBool(stronger.metadata.instanceable, weaker.instanceable);
    return {
        name: stronger.name || weaker.name,
        path: stronger.path || weaker.path,
        typeName: stronger.typeName ?? weaker.typeName,
        specifier,
        metadata,
        properties,
        children,
        active,
        instanceable,
        defined: stronger.defined || weaker.defined,
        composedFromArc: stronger.composedFromArc || weaker.composedFromArc,
        sourceKey: stronger.sourceKey ?? weaker.sourceKey,
        layerPath: stronger.layerPath ?? weaker.layerPath,
        ...(variantSets ? { variantSets } : {})
    };
}

/**
 * 在图层 prim 树中按路径查找 prim spec。
 *
 * @param layer 要搜索的图层。
 * @param primPath 以 `/` 开头的 prim 路径。
 */
function findPrimSpecByPath(layer: UsdLayer, primPath: string): { 
    /**
     * 找到的 prim spec。
     */
    spec: UsdPrimSpec; 
    /**
     * 该 spec 在图层内的完整路径。
     */
    path: string } | undefined {
    if (!primPath || !primPath.startsWith("/")) return undefined;
    const segments = primPath.split("/").filter(Boolean);
    if (segments.length === 0) return undefined;
    let list = layer.prims;
    let found: UsdPrimSpec | undefined;
    let currentPath = "";
    for (const segment of segments) {
        found = list.find(prim => prim.name === segment);
        if (!found) return undefined;
        currentPath += "/" + segment;
        list = found.children;
    }
    return found ? { spec: found, path: currentPath } : undefined;
}

/**
 * 统计 prim 列表（含全部后代）的总数。
 *
 * @param prims 根 prim 列表。
 */
function primitiveCount(prims: UsdPrimSpec[]): number {
    let count = 0;
    const stack = [...prims];
    while (stack.length) {
        const prim = stack.pop()!;
        count++;
        if (prim.children.length) stack.push(...prim.children);
    }
    return count;
}

// ---------------------------------------------------------------------------
// 图层栈（subLayers）组合，使用 layerOffset/layerScale 做时间映射。
// ---------------------------------------------------------------------------

interface LayerStackEntry {
    /**
     * 栈中的图层。
     */
    layer: UsdLayer;
    /**
     * 该图层的累积时间偏移。
     */
    offset: number;
    /**
     * 该图层的累积时间缩放。
     */
    scale: number;
}

/**
 * 把图层栈的 offset/scale 传播到每个引用条目的 `layerOffset`/`layerScale` 中。
 *
 * @param raw 原始引用列表。
 * @param offset 父图层栈的累积时间偏移。
 * @param scale 父图层栈的累积时间缩放。
 */
function normalizeReferenceList(raw: unknown, offset: number, scale: number): UsdReference[] {
    if (!Array.isArray(raw)) return [];
    return raw.map(entry => {
        const ref = entry as UsdReference;
        const refOffset = typeof ref.layerOffset === "number" ? ref.layerOffset : 0;
        const refScale = typeof ref.layerScale === "number" ? ref.layerScale : 1;
        const newOffset = offset + scale * refOffset;
        const newScale = scale * refScale;
        const out: UsdReference = { assetPath: ref.assetPath ?? "" };
        if (ref.primPath !== undefined && ref.primPath !== "") out.primPath = ref.primPath;
        if (Math.abs(newOffset) > 1e-12) out.layerOffset = newOffset;
        if (Math.abs(newScale - 1) > 1e-12) out.layerScale = newScale;
        return out;
    });
}

/**
 * 对 list-op 中所有引用列表字段应用图层栈时间映射。
 *
 * @param op 原始 list-op。
 * @param offset 父图层栈的累积时间偏移。
 * @param scale 父图层栈的累积时间缩放。
 */
function normalizeListOpReferences(op: any, offset: number, scale: number): any {
    if (!op || typeof op !== "object") return op;
    const out: any = { ...op };
    for (const key of ["explicit", "prepended", "appended", "added", "deleted", "ordered"]) {
        if (Array.isArray(op[key])) {
            out[key] = normalizeReferenceList(op[key], offset, scale);
        }
    }
    return out;
}

/**
 * 克隆属性并按图层栈映射重写其时间采样的时间与引用列表。
 *
 * @param prop 原始属性 spec。
 * @param offset 图层栈的累积时间偏移。
 * @param scale 图层栈的累积时间缩放。
 */
function normalizePropertyForStack(prop: UsdPropertySpec, offset: number, scale: number): UsdPropertySpec {
    const out: UsdPropertySpec = {
        ...prop,
        value: cloneValue(prop.value),
        metadata: cloneValue(prop.metadata ?? {}),
        listOps: prop.listOps ? cloneValue(prop.listOps) : undefined,
        ...(prop.connections ? { connections: [...prop.connections] } : {})
    };
    if (prop.timeSamples) {
        out.timeSamples = prop.timeSamples
            .map(sample => ({
                time: offset + scale * sample.time,
                value: cloneValue(sample.value)
            }))
            .sort((a, b) => a.time - b.time);
    }
    if (!out.hasValue) out.value = undefined;
    return out;
}

/**
 * 递归规范化 variant body 中的属性、子 prim、引用与嵌套 variantSet。
 *
 * @param body 原始 variant body。
 * @param offset 图层栈的累积时间偏移。
 * @param scale 图层栈的累积时间缩放。
 */
function normalizeVariantBodyForStack(body: UsdVariantBody, offset: number, scale: number): UsdVariantBody {
    const out: UsdVariantBody = {
        metadata: cloneValue(body.metadata ?? {}),
        ...(body.listOps ? { listOps: cloneValue(body.listOps) } : {}),
        properties: {},
        children: body.children.map(child => normalizePrimForStack(child, offset, scale))
    };
    for (const [name, prop] of Object.entries(body.properties)) {
        out.properties[name] = normalizePropertyForStack(prop, offset, scale);
    }
    if (body.metadata?.references) out.metadata.references = normalizeReferenceList(body.metadata.references, offset, scale);
    if (body.metadata?.payload) out.metadata.payload = normalizeReferenceList(body.metadata.payload, offset, scale);
    if (out.listOps?.references) out.listOps.references = normalizeListOpReferences(out.listOps.references, offset, scale);
    if (out.listOps?.payload) out.listOps.payload = normalizeListOpReferences(out.listOps.payload, offset, scale);
    if (body.variantSets) {
        out.variantSets = {};
        for (const [setName, variants] of Object.entries(body.variantSets)) {
            const targetSet: Record<string, UsdVariantBody> = {};
            for (const [variantName, variant] of Object.entries(variants)) {
                targetSet[variantName] = normalizeVariantBodyForStack(variant, offset, scale);
            }
            out.variantSets[setName] = targetSet;
        }
    }
    return out;
}

/**
 * 递归规范化 prim spec（含引用与 payload、属性、子 prim 与 variantSet）。
 *
 * @param spec 原始 prim spec。
 * @param offset 图层栈的累积时间偏移。
 * @param scale 图层栈的累积时间缩放。
 */
function normalizePrimForStack(spec: UsdPrimSpec, offset: number, scale: number): UsdPrimSpec {
    const metadata: Record<string, any> = cloneValue(spec.metadata ?? {});
    if (Array.isArray(metadata.references)) metadata.references = normalizeReferenceList(metadata.references, offset, scale);
    if (Array.isArray(metadata.payload)) metadata.payload = normalizeReferenceList(metadata.payload, offset, scale);
    let listOps: Record<string, any> | undefined;
    if (spec.listOps) {
        listOps = cloneValue(spec.listOps);
        if (listOps!.references) listOps!.references = normalizeListOpReferences(listOps!.references, offset, scale);
        if (listOps!.payload) listOps!.payload = normalizeListOpReferences(listOps!.payload, offset, scale);
    }
    const out: UsdPrimSpec = {
        name: spec.name,
        specifier: spec.specifier,
        ...(spec.typeName !== undefined ? { typeName: spec.typeName } : {}),
        metadata,
        ...(listOps ? { listOps } : {}),
        properties: {},
        children: spec.children.map(child => normalizePrimForStack(child, offset, scale)),
        ...(spec.sourceIndex !== undefined ? { sourceIndex: spec.sourceIndex } : {})
    };
    for (const [name, prop] of Object.entries(spec.properties)) {
        out.properties[name] = normalizePropertyForStack(prop, offset, scale);
    }
    if (spec.variantSets) {
        out.variantSets = {};
        for (const [setName, variants] of Object.entries(spec.variantSets)) {
            const targetSet: Record<string, UsdVariantBody> = {};
            for (const [variantName, body] of Object.entries(variants)) {
                targetSet[variantName] = normalizeVariantBodyForStack(body, offset, scale);
            }
            out.variantSets[setName] = targetSet;
        }
    }
    return out;
}

/**
 * 在图层栈中合并强、弱两个属性 spec（保留弱值、时间采样与连接并处理 list-op）。
 *
 * @param strong 较强层属性。
 * @param weak 较弱层属性。
 */
function mergeLayerProperty(strong: UsdPropertySpec, weak: UsdPropertySpec): UsdPropertySpec {
    const out: UsdPropertySpec = {
        ...weak,
        ...strong,
        typeName: strong.typeName || weak.typeName,
        metadata: { ...weak.metadata, ...strong.metadata },
        hasValue: strong.hasValue ? true : weak.hasValue,
        value: strong.hasValue ? strong.value : weak.value,
        timeSamples: strong.timeSamples ?? weak.timeSamples,
        isRelationship: strong.isRelationship ?? weak.isRelationship
    };
    const strongTargetsOp = strong.listOps?.targets;
    const weakTargets = weak.value === undefined || weak.value === null
        ? []
        : Array.isArray(weak.value) ? weak.value : [weak.value];
    if (out.isRelationship || weak.isRelationship) {
        if (strongTargetsOp) {
            out.value = applyListOp(strongTargetsOp, weakTargets);
            out.hasValue = true;
        } else if (strong.hasValue) {
            out.value = cloneValue(strong.value);
            out.hasValue = true;
        } else {
            out.value = cloneValue(weak.value);
            out.hasValue = weak.hasValue;
        }
    }
    if (strong.listOps?.connections) {
        out.connections = applyListOp(strong.listOps.connections, weak.connections ?? []);
    } else if (strong.connections) {
        out.connections = [...strong.connections];
    } else if (weak.connections) {
        out.connections = [...weak.connections];
    }
    delete out.listOps;
    if (strong.hasValue && isArrayEditValue(strong.value)) {
        const weakBase = weak.hasValue && Array.isArray(weak.value) ? weak.value : [];
        out.value = applyArrayEdit(strong.value, weakBase, strong.typeName || weak.typeName);
        out.hasValue = true;
    }
    if (!out.hasValue) out.value = undefined;
    return out;
}

/**
 * 合并两个 variant body（属性、子 prim、元数据、variant 选择与嵌套 variantSet）。
 *
 * @param strong 较强 variant body。
 * @param weak 较弱 variant body。
 */
function mergeVariantBodySpec(strong: UsdVariantBody, weak: UsdVariantBody): UsdVariantBody {
    const properties: Record<string, UsdPropertySpec> = { ...weak.properties };
    for (const [name, prop] of Object.entries(strong.properties)) {
        properties[name] = properties[name] ? mergeLayerProperty(prop, properties[name]) : prop;
    }
    const children: UsdPrimSpec[] = weak.children.map(child => child);
    for (const strongChild of strong.children) {
        const index = children.findIndex(child => child.name === strongChild.name);
        if (index >= 0) children[index] = mergeLayerPrim(strongChild, children[index]);
        else children.push(strongChild);
    }
    const metadata = mergeListOpMetadata(
        strong.metadata, strong.listOps, weak.metadata, weak.listOps
    ).metadata;
    if (strong.metadata.variants && typeof strong.metadata.variants === "object" && !Array.isArray(strong.metadata.variants) &&
        weak.metadata.variants && typeof weak.metadata.variants === "object" && !Array.isArray(weak.metadata.variants)) {
        metadata.variants = { ...weak.metadata.variants, ...strong.metadata.variants };
    }
    let variantSets: Record<string, Record<string, UsdVariantBody>> | undefined;
    if (strong.variantSets || weak.variantSets) {
        variantSets = {};
        for (const source of [weak.variantSets, strong.variantSets]) {
            if (!source) continue;
            for (const [setName, variants] of Object.entries(source)) {
                const targetSet = variantSets[setName] ?? (variantSets[setName] = {});
                for (const [variantName, body] of Object.entries(variants)) {
                    targetSet[variantName] = targetSet[variantName]
                        ? mergeVariantBodySpec(body, targetSet[variantName])
                        : body;
                }
            }
        }
    }
    return {
        metadata,
        properties,
        children,
        ...(variantSets ? { variantSets } : {})
    };
}

/**
 * 合并图层栈中的两个 prim spec（属性、子 prim、元数据、variantSet 与说明符）。
 *
 * @param strong 较强层 prim。
 * @param weak 较弱层 prim。
 */
function mergeLayerPrim(strong: UsdPrimSpec, weak: UsdPrimSpec): UsdPrimSpec {
    const properties: Record<string, UsdPropertySpec> = { ...weak.properties };
    for (const [name, prop] of Object.entries(strong.properties)) {
        properties[name] = properties[name] ? mergeLayerProperty(prop, properties[name]) : prop;
    }
    const children: UsdPrimSpec[] = weak.children.map(child => child);
    for (const strongChild of strong.children) {
        const index = children.findIndex(child => child.name === strongChild.name);
        if (index >= 0) children[index] = mergeLayerPrim(strongChild, children[index]);
        else children.push(strongChild);
    }
    const metadata = mergeListOpMetadata(
        strong.metadata, strong.listOps, weak.metadata, weak.listOps
    ).metadata;
    if (strong.metadata.variants && typeof strong.metadata.variants === "object" && !Array.isArray(strong.metadata.variants) &&
        weak.metadata.variants && typeof weak.metadata.variants === "object" && !Array.isArray(weak.metadata.variants)) {
        metadata.variants = { ...weak.metadata.variants, ...strong.metadata.variants };
    }
    let variantSets: Record<string, Record<string, UsdVariantBody>> | undefined;
    if (strong.variantSets || weak.variantSets) {
        variantSets = {};
        for (const source of [weak.variantSets, strong.variantSets]) {
            if (!source) continue;
            for (const [setName, variants] of Object.entries(source)) {
                const targetSet = variantSets[setName] ?? (variantSets[setName] = {});
                for (const [variantName, body] of Object.entries(variants)) {
                    targetSet[variantName] = targetSet[variantName]
                        ? mergeVariantBodySpec(body, targetSet[variantName])
                        : body;
                }
            }
        }
    }
    const specifier: UsdSpecifier = strong.specifier === "def" || weak.specifier === "def"
        ? "def"
        : (strong.specifier === "class" ? "class" : weak.specifier);
    return {
        name: strong.name || weak.name,
        specifier,
        typeName: strong.typeName ?? weak.typeName,
        metadata,
        properties,
        children,
        ...(variantSets ? { variantSets } : {}),
        sourceIndex: strong.sourceIndex ?? weak.sourceIndex
    };
}

/**
 * 深度优先收集图层及其 subLayers，传播累积时间并检测循环。
 *
 * @param raw 原始构建环境。
 * @param baseKey 当前图层键。
 * @param offset 当前累积时间偏移。
 * @param scale 当前累积时间缩放。
 * @param ancestry 当前递归路径已访问的图层键集合。
 * @param limitations 收集限制信息的数组。
 */
function collectLayerStackEntries(
    raw: UsdBuildEnvironment,
    baseKey: string,
    offset: number,
    scale: number,
    ancestry: Set<string>,
    limitations: string[]
): LayerStackEntry[] {
    const layer = raw.getLayer(baseKey);
    if (!layer) return [];
    const entries: LayerStackEntry[] = [{ layer, offset, scale }];
    const subLayers = Array.isArray(layer.metadata.subLayers) ? layer.metadata.subLayers : [];
    for (const sub of subLayers) {
        if (!sub || typeof sub.assetPath !== "string" || !sub.assetPath) continue;
        let resolved: { 
            /**
             * 图层栈中的图层键。
             */
            key: string; 
            /**
             * 对应的图层数据。
             */
            layer: UsdLayer } | undefined;
        try {
            resolved = raw.resolveReferenceLayer(baseKey, sub.assetPath);
        } catch (error) {
            if (raw.signal?.aborted) throw error;
            limitations.push(
                `subLayer "${sub.assetPath}" 无法解析（${layer.identifier}）: ` +
                `${error instanceof Error ? error.message : String(error)}`
            );
            continue;
        }
        if (!resolved) {
            limitations.push(`subLayer "${sub.assetPath}" 无法解析（${layer.identifier}）`);
            continue;
        }
        if (ancestry.has(resolved.key)) {
            limitations.push(`检测到 subLayers 循环引用 ${sub.assetPath} @ ${baseKey}，已跳过重复层`);
            continue;
        }
        const childOffset = offset + scale * (typeof sub.layerOffset === "number" ? sub.layerOffset : 0);
        const childScale = scale * (typeof sub.layerScale === "number" ? sub.layerScale : 1);
        const nextAncestry = new Set(ancestry);
        nextAncestry.add(resolved.key);
        entries.push(...collectLayerStackEntries(raw, resolved.key, childOffset, childScale, nextAncestry, limitations));
    }
    return entries;
}

/**
 * 合并图层元数据：`apiSchemas` 求并集、`relocates` 合并，其他字段用较强值覆盖。
 *
 * @param strong 较强层元数据。
 * @param weak 较弱层元数据。
 */
function mergeLayerMetadataStrong(strong: Record<string, any>, weak: Record<string, any>): Record<string, any> {
    const out: Record<string, any> = { ...weak };
    for (const [key, value] of Object.entries(strong)) {
        if (key === "apiSchemas" && Array.isArray(value) && Array.isArray(out[key])) {
            out[key] = Array.from(new Set([...value, ...out[key]]));
        } else if ((key === "relocates") && value && typeof value === "object" && out[key] && typeof out[key] === "object") {
            out[key] = { ...out[key], ...value };
        } else {
            out[key] = value;
        }
    }
    return out;
}

/**
 * 解析子图层栈、应用时间映射并合并所有层的 prim 与元数据，构造规范化图层。
 *
 * @param raw 原始构建环境。
 * @param baseKey 根图层键。
 * @param offset 初始时间偏移。
 * @param scale 初始时间缩放。
 * @param limitations 收集限制信息的数组。
 */
function buildLayerStackLayer(
    raw: UsdBuildEnvironment,
    baseKey: string,
    offset: number,
    scale: number,
    limitations: string[]
): UsdLayer | undefined {
    const rootLayer = raw.getLayer(baseKey);
    if (!rootLayer) return undefined;
    const entries = collectLayerStackEntries(raw, baseKey, offset, scale, new Set([baseKey]), limitations);
    const normalized = entries.map(entry => ({
        layer: entry.layer,
        offset: entry.offset,
        scale: entry.scale,
        prims: entry.layer.prims.map(spec => normalizePrimForStack(spec, entry.offset, entry.scale))
    }));
    // 从强到弱合并 prim（靠前的条目更强）。
    let mergedPrims: UsdPrimSpec[] = [];
    for (const entry of normalized) {
        const ordered: UsdPrimSpec[] = mergedPrims.slice();
        for (const weakPrim of entry.prims) {
            const index = ordered.findIndex(prim => prim.name === weakPrim.name);
            if (index >= 0) ordered[index] = mergeLayerPrim(ordered[index], weakPrim);
            else ordered.push(weakPrim);
        }
        mergedPrims = ordered;
    }
    let metadata: Record<string, any> = {};
    for (let i = normalized.length - 1; i >= 0; i--) {
        metadata = mergeLayerMetadataStrong(normalized[i].layer.metadata, metadata);
    }
    // 原样保留根图层写入的 subLayers 元数据。
    if (rootLayer.metadata.subLayers !== undefined) metadata.subLayers = cloneValue(rootLayer.metadata.subLayers);
    const stackLimitations = Array.from(new Set([
        ...limitations,
        ...normalized.flatMap(entry => entry.layer.limitations ?? [])
    ]));
    return {
        encoding: rootLayer.encoding,
        identifier: rootLayer.identifier,
        metadata,
        prims: mergedPrims,
        version: rootLayer.version,
        limitations: stackLimitations
    };
}

/**
 * 包装原始构建环境，提供规范化的 subLayer 栈与
 * 引用图层的 time offset 映射。
 */
class StackedBuildEnvironment implements UsdBuildEnvironment {
    /**
     * 根图层键。
     */
    public readonly rootKey: string;
    /**
     * 限制信息数组（与原始环境共享）。
     */
    public readonly limitations: string[];
    /**
     * 取消信号。
     */
    public readonly signal?: AbortSignal;
    /**
     * 规范化（合并 subLayers 后）的图层缓存。
     */
    private readonly normalized = new Map<string, UsdLayer>();
    /**
     * 虚拟图层键到原始图层键的映射。
     */
    private readonly baseByVirtual = new Map<string, string>();
    /**
     * 图层栈自身的限制信息。
     */
    private readonly stackLimitations: string[] = [];

    /**
     * 创建带子图层栈规范化的构建环境包装器。
     *
     * @param raw 原始构建环境。
     * @param rootBaseKey 根图层键。
     */
    constructor(private readonly raw: UsdBuildEnvironment, rootBaseKey: string) {
        this.limitations = raw.limitations;
        this.signal = raw.signal;
        this.rootKey = this.ensureLayer(rootBaseKey, 0, 1);
    }

    /**
     * 生成带时间参数的虚拟图层键。
     *
     * @param baseKey 原始图层键。
     * @param offset 时间偏移。
     * @param scale 时间缩放。
     */
    private virtualKey(baseKey: string, offset: number, scale: number): string {
        return `${baseKey}\u0001${offset}\u0001${scale}`;
    }

    /**
     * 取得或构建带时间映射的规范化图层，并返回其虚拟键。
     *
     * @param baseKey 原始图层键。
     * @param offset 时间偏移。
     * @param scale 时间缩放。
     */
    private ensureLayer(baseKey: string, offset: number, scale: number): string {
        const key = this.virtualKey(baseKey, offset, scale);
        if (this.normalized.has(key)) return key;
        const layer = buildLayerStackLayer(this.raw, baseKey, offset, scale, this.raw.limitations);
        if (!layer) return baseKey;
        this.normalized.set(key, layer);
        this.baseByVirtual.set(key, baseKey);
        return key;
    }

    /**
     * 按（虚拟）图层键读取规范化图层；找不到时回退到原始环境。
     *
     * @param key 图层键。
     */
    public getLayer(key: string): UsdLayer | undefined {
        return this.normalized.get(key) ?? this.raw.getLayer(key);
    }

    /**
     * 解析引用图层，并在其自身时间与引用的 offset/scale 下建立规范化图层。
     *
     * @param fromKey 发起引用的（虚拟）图层键。
     * @param assetPath 引用图层的资源路径。
     * @param refOffset 引用的图层时间偏移（默认 0）。
     * @param refScale 引用的图层时间缩放（默认 1）。
     */
    public resolveReferenceLayer(
        fromKey: string,
        assetPath: string,
        refOffset = 0,
        refScale = 1
    ): { 
        /**
         * 解析后的虚拟图层键。
         */
        key: string; 
        /**
         * 解析后的图层数据。
         */
        layer: UsdLayer } | undefined {
        const baseKey = this.baseByVirtual.get(fromKey) ?? fromKey;
        const resolved = this.raw.resolveReferenceLayer(baseKey, assetPath);
        if (!resolved) return undefined;
        const key = this.ensureLayer(resolved.key, refOffset, refScale);
        return { key, layer: this.normalized.get(key) ?? resolved.layer };
    }

    /**
     * 把虚拟图层键还原为原始键后解析纹理。
     *
     * @param fromKey 发起纹理引用的（虚拟）图层键。
     * @param assetPath 纹理资产路径。
     */
    public resolveTexture(fromKey: string, assetPath: string): ResolvedTexture {
        return this.raw.resolveTexture(this.baseByVirtual.get(fromKey) ?? fromKey, assetPath);
    }

    /**
     * 把虚拟图层键还原为原始键后展开 UDIM 模板。
     *
     * @param fromKey 发起纹理引用的（虚拟）图层键。
     * @param template 含 `<UDIM>` 的纹理路径模板。
     */
    public findUdimTextureAssets(fromKey: string, template: string): string[] {
        if (!this.raw.findUdimTextureAssets) return [];
        return this.raw.findUdimTextureAssets(this.baseByVirtual.get(fromKey) ?? fromKey, template);
    }

    /**
     * 返回所有已构建的规范化图层键与数据。
     */
    public getLoadedLayers(): Array<[string, UsdLayer]> {
        const out: Array<[string, UsdLayer]> = [];
        for (const [key, layer] of this.normalized) out.push([key, layer]);
        return out;
    }
}

// ---------------------------------------------------------------------------
// Relocates（命名空间移动，并重映射路径与关系）。
// ---------------------------------------------------------------------------

/**
 * 把 relocates 元数据规范化为 `[source, target]` 对数组。
 *
 * @param metadata 图层或 prim 元数据。
 */
function normalizeRelocatesMap(metadata: Record<string, any> | undefined): Array<[string, string]> {
    if (!metadata) return [];
    const raw = metadata.relocates;
    if (!raw) return [];
    if (Array.isArray(raw)) {
        const out: Array<[string, string]> = [];
        for (const entry of raw) {
            if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "string") {
                out.push([entry[0], entry[1]]);
            }
        }
        return out;
    }
    if (typeof raw === "object") {
        return Object.entries(raw).filter(([k, v]) => typeof k === "string" && typeof v === "string") as Array<[string, string]>;
    }
    return [];
}

/**
 * 如果路径等于 source 或位于其子树/属性之下，则把前缀替换为 target。
 *
 * @param value 原始路径。
 * @param source 旧前缀路径。
 * @param target 新前缀路径。
 */
function rewritePathPrefix(value: string, source: string, target: string): string {
    if (value === source) return target;
    if (value.startsWith(source + "/") || value.startsWith(source + ".")) {
        return target + value.slice(source.length);
    }
    return value;
}

/**
 * 递归重写组合 prim 子树内所有节点的路径前缀。
 *
 * @param node 子树根 prim。
 * @param source 旧前缀路径。
 * @param target 新前缀路径。
 */
function rebaseSubtree(node: UsdComposedPrim, source: string, target: string): void {
    node.path = rewritePathPrefix(node.path, source, target);
    for (const child of node.children) rebaseSubtree(child, source, target);
}

/**
 * 在组合 prim 树中查找指定路径的节点及其同级列表与索引。
 *
 * @param roots 根 prim 列表。
 * @param path 要查找的绝对路径。
 */
function findComposedWithParent(
    roots: UsdComposedPrim[],
    path: string
): { 
    /**
     * 匹配到的组合 prim。
     */
    node: UsdComposedPrim; 
    /**
     * 包含该节点的同级列表。
     */
    list: UsdComposedPrim[]; 
    /**
     * 该节点在列表中的索引。
     */
    index: number } | undefined {
    const visit = 
        /**
         * 深度优先查找指定路径的组合 prim 节点。
         *
         * @param list 要遍历的同级 prim 列表。
         */
        (list: UsdComposedPrim[]): { 
        /**
         * 匹配到的组合 prim。
         */
        node: UsdComposedPrim; 
        /**
         * 包含该节点的同级列表。
         */
        list: UsdComposedPrim[]; 
        /**
         * 该节点在列表中的索引。
         */
        index: number } | undefined => {
        for (let i = 0; i < list.length; i++) {
            if (list[i].path === path) return { node: list[i], list, index: i };
            const nested = visit(list[i].children);
            if (nested) return nested;
        }
        return undefined;
    };
    return visit(roots);
}

/**
 * 取得或逐级创建组合 prim 的父级容器，返回其子级列表。
 *
 * @param roots 根 prim 列表。
 * @param parentPath 目标父路径。
 */
function ensureComposedParent(roots: UsdComposedPrim[], parentPath: string): UsdComposedPrim[] {
    if (parentPath === "/" || parentPath === "") return roots;
    const existing = findComposedWithParent(roots, parentPath);
    if (existing) return existing.node.children;
    const slash = parentPath.lastIndexOf("/");
    const grand = slash <= 0 ? "/" : parentPath.slice(0, slash);
    const name = parentPath.slice(slash + 1);
    const list = ensureComposedParent(roots, grand);
    const created = emptyComposed(name, parentPath, true);
    created.typeName = "Xform";
    created.specifier = "def";
    list.push(created);
    return created.children;
}

/**
 * 重写树中 relationship 目标、属性连接与 membershipExpression 的路径前缀。
 *
 * @param roots 根 prim 列表。
 * @param mappings 全部 relocates 映射（当前未使用）。
 * @param source 旧前缀。
 * @param target 新前缀。
 */
function remapRelocatedPathsInTree(
    roots: UsdComposedPrim[],
    mappings: Array<[string, string]>,
    source: string,
    target: string
): void {
    const visit = 
        /**
         * 递归遍历 prim 树并重写其属性中的路径引用。
         *
         * @param prims 要遍历的 prim 列表。
         */
        (prims: UsdComposedPrim[]): void => {
        for (const prim of prims) {
            for (const prop of Object.values(prim.properties)) {
                if (prop.isRelationship) {
                    if (typeof prop.value === "string") {
                        prop.value = rewritePathPrefix(prop.value, source, target);
                    } else if (Array.isArray(prop.value)) {
                        prop.value = prop.value.map(v => typeof v === "string" ? rewritePathPrefix(v, source, target) : v);
                    }
                }
                if (prop.connections) {
                    prop.connections = prop.connections.map(c => rewritePathPrefix(c, source, target));
                }
                if (!prop.isRelationship && typeof prop.value === "string" &&
                    /membershipExpression$/i.test(prop.name)) {
                    prop.value = rewritePathExpressionPrefix(prop.value, source, target);
                }
                if (!prop.isRelationship && prop.timeSamples) {
                    for (const sample of prop.timeSamples) {
                        if (typeof sample.value === "string" && /membershipExpression$/i.test(prop.name)) {
                            sample.value = rewritePathExpressionPrefix(sample.value, source, target);
                        }
                    }
                }
            }
            visit(prim.children);
        }
    };
    visit(roots);
    void mappings;
}

/**
 * 解析 relocates 链并在组合树上执行命名空间移动（含循环与非法目标检测）。
 *
 * @param roots 根 prim 列表。
 * @param mappings `[source, target]` 映射列表。
 * @param limitations 收集限制信息的数组。
 */
function applyRelocatesToRoots(
    roots: UsdComposedPrim[],
    mappings: Array<[string, string]>,
    limitations: string[]
): void {
    // 解析链，使被 relocate 的源也可以成为另一次 relocate 的目标，
    // 且结果不受顺序影响。
    const map = new Map<string, string>();
    for (const [source, target] of mappings) {
        if (!source || !target || source === target) continue;
        map.set(source.replace(/\/+$/, "") || "/", target.replace(/\/+$/, "") || "/");
    }
    if (map.size === 0) return;
    // 解析链（A -> B 且 B -> C 得到 A -> C），并优先处理更深的
    // 源路径，使嵌套 relocates 作用于不相交的子树。
    const resolvedMap = new Map<string, string>();
    for (const [source] of map) {
        let target = map.get(source)!;
        let steps = 0;
        const seen = new Set<string>([source]);
        while (map.has(target) && steps < 64) {
            if (seen.has(target)) break;
            seen.add(target);
            target = map.get(target)!;
            steps++;
        }
        resolvedMap.set(source, target);
    }
    const ordered = [...resolvedMap.entries()].sort((a, b) => {
        const depthDiff = b[0].split("/").length - a[0].split("/").length;
        return depthDiff !== 0 ? depthDiff : b[0].length - a[0].length;
    });
    for (const [source, target] of ordered) {
        const located = findComposedWithParent(roots, source);
        if (!located) continue;
        if (source === "/") {
            limitations.push("relocates 不能移动根路径 /，已忽略");
            continue;
        }
        // 不要通过祖先环把 prim relocate 到自身。
        if (target === source || target.startsWith(source + "/")) {
            limitations.push(`非法 relocates ${source} -> ${target}（目标位于源子树内），已忽略`);
            continue;
        }
        located.list.splice(located.index, 1);
        const moved = located.node;
        rebaseSubtree(moved, source, target);
        const parentPath = target.slice(0, target.lastIndexOf("/")) || "/";
        const targetName = target.slice(target.lastIndexOf("/") + 1);
        moved.name = targetName;
        const targetParentList = ensureComposedParent(roots, parentPath);
        const existingIndex = targetParentList.findIndex(child => child.path === target);
        if (existingIndex >= 0) {
            targetParentList[existingIndex] = mergeComposed(moved, targetParentList[existingIndex]);
        } else {
            targetParentList.push(moved);
        }
    }
    for (const [source, target] of ordered) {
        remapRelocatedPathsInTree(roots, ordered, source, target);
    }
}

/**
 * 把被引用图层中位于目标子树下的 relocates 映射到当前外层路径并应用。
 *
 * @param referenced 被引用的组合 prim。
 * @param layer 被引用的图层。
 * @param targetPath 引用的目标 prim 路径。
 * @param outerPath 目标在当前组合树中的外层路径。
 * @param limitations 收集限制信息的数组。
 */
function applyReferencedRelocates(
    referenced: UsdComposedPrim,
    layer: UsdLayer,
    targetPath: string,
    outerPath: string,
    limitations: string[]
): UsdComposedPrim {
    const mappings: Array<[string, string]> = [];
    for (const [source, target] of normalizeRelocatesMap(layer.metadata)) {
        if (source === targetPath || target === targetPath) continue;
        if (source.startsWith(targetPath + "/") && target.startsWith(targetPath + "/")) {
            mappings.push([
                outerPath + source.slice(targetPath.length),
                outerPath + target.slice(targetPath.length)
            ]);
        }
    }
    if (mappings.length > 0) {
        const roots = [referenced];
        applyRelocatesToRoots(roots, mappings, limitations);
        return roots[0] ?? referenced;
    }
    return referenced;
}

class UsdComposer {
    /**
     * 共享的已组合 prim 计数（用于上限检查）。
     */
    private readonly composedCounts = { value: 0 };
    /**
     * 已扫描过的图层键集合。
     */
    public readonly layersScanned = new Set<string>();
    /**
     * 图层内的 prim 查找缓存。
     */
    public readonly primSpecCache = new Map<string, Map<string, UsdPrimSpec>>();

    /**
     * 创建 USD 组合器。
     *
     * @param env 构建环境。
     * @param options 加载选项。
     */
    constructor(
        private readonly env: UsdBuildEnvironment,
        private readonly options: USDLoadOptions
    ) {}

    /**
     * 按 OpenUSD 的 LIVRPS 强度顺序组合 prim：specializes、payload、references、variant 选择、inherits 与本地 spec。
     *
     * @param layerKey 当前图层键。
     * @param spec 要组合的 prim spec。
     * @param layerPath 该 spec 在图层内的路径。
     * @param name 组合后的 prim 名称。
     * @param path 组合后的绝对路径。
     * @param stack 当前组合调用栈（用于循环检测）。
     * @param selectionOverride 可选的 variant 选择覆盖。
     */
    public compose(
        layerKey: string,
        spec: UsdPrimSpec,
        layerPath: string,
        name: string,
        path: string,
        stack: string[],
        selectionOverride?: Record<string, string>
    ): UsdComposedPrim {
        if (stack.length > MAX_COMPOSE_DEPTH) {
            fail(path, `组合引用深度超过上限 ${MAX_COMPOSE_DEPTH}（可能存在循环引用）`);
        }
        const id = `${layerKey}|${layerPath}`;
        if (stack.includes(id)) {
            this.env.limitations.push(`检测到循环组合引用 ${layerPath} @ ${layerKey}，已跳过重复弧`);
            return emptyComposed(name, path, spec.specifier === "def");
        }
        if (++this.composedCounts.value > MAX_PRIMS * 2) {
            fail(path, `组合展开 prim 数超过上限 ${MAX_PRIMS * 2}`);
        }
        const nextStack = [...stack, id];
        let result = emptyComposed(name, path, false);

        // OpenUSD LIVRPS 强度（弱 → 强）：
        // 组合弧强度：Specializes < Payload < References < Variants < Inherits < Local。
        // 每个弧列表内靠前的条目更强，因此按逆序合并
        //（越靠后越弱，先合并）。
        const layer = this.env.getLayer(layerKey);
        const ownSelectionRaw = spec.metadata.variants && typeof spec.metadata.variants === "object"
            ? spec.metadata.variants as Record<string, any>
            : {};
        const ownSelection: Record<string, string> = {};
        for (const [setName, variantName] of Object.entries(ownSelectionRaw)) {
            if (typeof variantName === "string" && variantName) ownSelection[setName] = variantName;
        }
        if (selectionOverride) {
            for (const [setName, variantName] of Object.entries(selectionOverride)) {
                if (typeof variantName === "string" && variantName) ownSelection[setName] = variantName;
                else delete ownSelection[setName];
            }
        }
        const overrideKeys = new Set(Object.keys(selectionOverride ?? {}));
        const applyClassArcs = 
            /**
             * 把 inherits 或 specializes 弧列表按弱到强顺序组合并合并进结果。
             *
             * @param raw 弧路径列表。
             * @param label 弧类型（inherits 或 specializes）。
             */
            (raw: unknown, label: "inherits" | "specializes"): void => {
            if (!Array.isArray(raw) || raw.length === 0) return;
            for (let i = raw.length - 1; i >= 0; i--) {
                const targetPath = String(raw[i]);
                const target = layer ? findPrimSpecByPath(layer, targetPath) : undefined;
                if (!target) {
                    this.env.limitations.push(`未找到 ${label} 目标 ${targetPath}（${path}）`);
                    continue;
                }
                const inherited = this.compose(
                    layerKey, target.spec, target.path, name, path, nextStack,
                    label === "specializes"
                        ? (selectionOverride ?? (Object.keys(ownSelection).length > 0 ? ownSelection : undefined))
                        : undefined
                );
                inherited.composedFromArc = true;
                result = mergeComposed(result, inherited);
            }
        };
        const applyReferenceList = 
            /**
             * 把 payload 或 references 弧列表按弱到强顺序组装并合并进结果。
             *
             * @param raw 引用列表。
             * @param payload 是否为 payload 弧。
             */
            (raw: unknown, payload: boolean): void => {
            if (!Array.isArray(raw) || raw.length === 0) return;
            for (let i = raw.length - 1; i >= 0; i--) {
                const ref = raw[i] as UsdReference;
                const referenced = this.composeReference(
                    layerKey, ref, name, path, nextStack, payload,
                    selectionOverride ?? (Object.keys(ownSelection).length > 0 ? ownSelection : undefined)
                );
                if (referenced) {
                    referenced.composedFromArc = true;
                    result = mergeComposed(result, referenced);
                }
            }
        };

        // 1）Specializes（最弱）。
        applyClassArcs(spec.metadata.specializes, "specializes");
        // 2）Payload 弧。
        applyReferenceList(spec.metadata.payload, true);
        // 3）References 弧。
        applyReferenceList(spec.metadata.references, false);

        // 4）Variant 选择叠加在 references/payloads/specializes 之上，但
        // 弱于 inherits 与本地意见。选择与 variantSet 定义
        // 可以来自引用或本地图层，且嵌套 variantSet 支持
        // 链式选择（{outer=a}{inner=b}）。
        const variantContainers: Array<Record<string, Record<string, ComposedVariantBody>>> = [];
        if (result.variantSets) variantContainers.push(result.variantSets);
        if (spec.variantSets) {
            const localSets: Record<string, Record<string, ComposedVariantBody>> = {};
            for (const [setName, variants] of Object.entries(spec.variantSets)) {
                localSets[setName] = {};
                for (const [variantName, body] of Object.entries(variants)) {
                    localSets[setName][variantName] = { body, layerKey, layerPath };
                }
            }
            variantContainers.push(localSets);
        }
        const initialSelections: Record<string, string> = {};
        if (result.metadata.variants && typeof result.metadata.variants === "object") {
            for (const [setName, variantName] of Object.entries(result.metadata.variants as Record<string, any>)) {
                if (typeof variantName === "string" && variantName) initialSelections[setName] = variantName;
            }
        }
        for (const [setName, variantName] of Object.entries(ownSelection)) {
            initialSelections[setName] = variantName;
        }
        const appliedVariants = new Set<string>();
        const appliedVariantSets = new Map<string, string>();
        const selectionMaps: Array<Record<string, any>> = [initialSelections];
        let variantSteps = 0;
        let variantProgress = true;
        let variantLimitHit = false;
        while (variantProgress && !variantLimitHit) {
            variantProgress = false;
            for (const selectionMap of selectionMaps) {
                for (const [setName, rawVariantName] of Object.entries(selectionMap)) {
                    if (typeof rawVariantName !== "string" || !rawVariantName) continue;
                    const selectionKey = `${setName}=${rawVariantName}`;
                    if (appliedVariants.has(selectionKey)) continue;
                    if (appliedVariantSets.has(setName)) continue;
                    let found: ComposedVariantBody | undefined;
                    for (let ci = variantContainers.length - 1; ci >= 0 && !found; ci--) {
                        found = variantContainers[ci][setName]?.[rawVariantName];
                    }
                    if (!found) continue;
                    if (++variantSteps > 64) {
                        this.env.limitations.push(`variant 选择链超过 64 步（${path}），已停止展开`);
                        variantLimitHit = true;
                        break;
                    }
                    appliedVariants.add(selectionKey);
                    appliedVariantSets.set(setName, rawVariantName);
                    const variantPrim = this.composeVariant(
                        found.layerKey,
                        found.body,
                        name,
                        path,
                        nextStack,
                        found.layerPath
                    );
                    result = mergeComposed(result, variantPrim);
                    if (found.body.variantSets) {
                        const nestedSets: Record<string, Record<string, ComposedVariantBody>> = {};
                        for (const [nestedSetName, variants] of Object.entries(found.body.variantSets)) {
                            nestedSets[nestedSetName] = {};
                            for (const [variantName, nestedBody] of Object.entries(variants)) {
                                nestedSets[nestedSetName][variantName] = {
                                    body: nestedBody,
                                    layerKey: found.layerKey,
                                    layerPath: found.layerPath
                                };
                            }
                        }
                        variantContainers.push(nestedSets);
                    }
                    if (found.body.metadata?.variants && typeof found.body.metadata.variants === "object") {
                        selectionMaps.push(found.body.metadata.variants as Record<string, any>);
                    }
                    variantProgress = true;
                }
            }
        }
        if (!variantLimitHit) {
            for (const selectionMap of selectionMaps) {
                for (const [setName, rawVariantName] of Object.entries(selectionMap)) {
                    if (typeof rawVariantName !== "string" || !rawVariantName) continue;
                    const selectionKey = `${setName}=${rawVariantName}`;
                    if (!appliedVariantSets.has(setName)) {
                        if (overrideKeys.has(setName)) continue;
                        this.env.limitations.push(`variant ${setName}=${rawVariantName} 在 ${path} 未找到，已忽略`);
                    }
                }
            }
        }

        // 5）Inherits（强于 variants/references/payload/specializes）。
        applyClassArcs(spec.metadata.inherits, "inherits");

        // 6）本地 spec（最强）。
        const local = this.composeLocal(layerKey, spec, layerPath, name, path, nextStack);
        result = mergeComposed(result, local);
        result.name = name;
        result.path = path;
        result.composedFromArc = result.composedFromArc || false;
        return result;
    }

    /**
     * 解析并组合单个 reference 或 payload 弧：支持内部同层引用与外部图层（含 defaultPrim 回退与 relocates 重映射）。
     *
     * @param fromKey 发起引用的图层键。
     * @param ref 引用条目。
     * @param name 目标 prim 名称。
     * @param path 目标在组合树中的路径。
     * @param stack 当前组合调用栈。
     * @param payload 是否为 payload 弧。
     * @param selectionOverride 可选的 variant 选择覆盖。
     */
    private composeReference(
        fromKey: string,
        ref: UsdReference,
        name: string,
        path: string,
        stack: string[],
        payload: boolean,
        selectionOverride?: Record<string, string>
    ): UsdComposedPrim | undefined {
        if (!ref.assetPath) {
            if (!ref.primPath) {
                this.env.limitations.push(`内部 ${payload ? "payload" : "reference"} 缺少目标路径（${path}）`);
                return undefined;
            }
            const layer = this.env.getLayer(fromKey);
            if (!layer) return undefined;
            const target = findPrimSpecByPath(layer, ref.primPath);
            if (!target) {
                this.env.limitations.push(`内部 ${payload ? "payload" : "reference"} 目标不存在 ${ref.primPath}（${path}）`);
                return undefined;
            }
            if ((ref.layerOffset !== undefined && ref.layerOffset !== 0) ||
                (ref.layerScale !== undefined && ref.layerScale !== 1)) {
                this.env.limitations.push(`内部引用（reference）的图层偏移与缩放已忽略（${path}）`);
            }
            return this.compose(fromKey, target.spec, target.path, name, path, stack, selectionOverride);
        }
        let resolved: { 
            /**
             * 解析后的引用图层键。
             */
            key: string; 
            /**
             * 解析后的引用图层数据。
             */
            layer: UsdLayer } | undefined;
        try {
            resolved = this.env.resolveReferenceLayer(
                fromKey,
                ref.assetPath,
                ref.layerOffset ?? 0,
                ref.layerScale ?? 1
            );
        } catch (error) {
            if (this.env.signal?.aborted) throw error;
            this.env.limitations.push(
                `外部 ${payload ? "payload" : "reference"} 引用的 layer "${ref.assetPath}" 无法解析（${path}）: ` +
                `${error instanceof Error ? error.message : String(error)}`
            );
            return undefined;
        }
        if (!resolved) {
            this.env.limitations.push(`外部 ${payload ? "payload" : "reference"} 引用的 layer "${ref.assetPath}" 无法解析（${path}）`);
            return undefined;
        }
        let targetPath = ref.primPath;
        if (!targetPath) {
            const defaultPrim = resolved.layer.metadata.defaultPrim;
            if (typeof defaultPrim === "string" && defaultPrim) targetPath = `/${defaultPrim}`;
            else {
                const firstDef = resolved.layer.prims.find(prim => prim.specifier === "def");
                if (firstDef) targetPath = `/${firstDef.name}`;
            }
        }
        if (!targetPath) {
            this.env.limitations.push(`引用的 layer "${ref.assetPath}" 没有 defaultPrim 或可用的根 prim（${path}）`);
            return undefined;
        }
        const target = findPrimSpecByPath(resolved.layer, targetPath);
        if (!target) {
            this.env.limitations.push(`引用的 layer "${ref.assetPath}" 中找不到 prim ${targetPath}（${path}）`);
            return undefined;
        }
        const referenced = this.compose(
            resolved.key, target.spec, target.path, name, path, stack, selectionOverride
        );
        return applyReferencedRelocates(referenced, resolved.layer, targetPath, path, this.env.limitations);
    }

    /**
     * 把选中的 variant body 组合为当前路径上的 prim。
     *
     * @param layerKey 定义该 variant 的图层键。
     * @param body variant body。
     * @param name prim 名称。
     * @param path 组合后的路径。
     * @param stack 当前组合调用栈。
     * @param ownerLayerPath 定义该 variant 的图层内 prim 路径。
     */
    private composeVariant(
        layerKey: string,
        body: UsdVariantBody,
        name: string,
        path: string,
        stack: string[],
        ownerLayerPath: string
    ): UsdComposedPrim {
        const properties: Record<string, UsdComposedProperty> = {};
        for (const [propName, prop] of Object.entries(body.properties)) properties[propName] = cloneProperty(prop, ownerLayerPath);
        const children = body.children.map(child => {
            const childPath = `${path}/${child.name}`;
            return this.compose(layerKey, child, `${ownerLayerPath}/${child.name}`, child.name, childPath, stack);
        });
        let variantSets: Record<string, Record<string, ComposedVariantBody>> | undefined;
        if (body.variantSets) {
            variantSets = {};
            for (const [setName, variants] of Object.entries(body.variantSets)) {
                variantSets[setName] = {};
                for (const [variantName, nestedBody] of Object.entries(variants)) {
                    variantSets[setName][variantName] = { body: nestedBody, layerKey, layerPath: ownerLayerPath };
                }
            }
        }
        return {
            name,
            path,
            typeName: undefined,
            specifier: "over",
            metadata: { ...body.metadata },
            ...(body.listOps ? { listOps: cloneValue(body.listOps) } : {}),
            properties,
            children,
            active: true,
            instanceable: false,
            defined: false,
            sourceKey: layerKey,
            layerPath: ownerLayerPath,
            ...(variantSets ? { variantSets } : {})
        };
    }

    /**
     * 组合本地（最强）prim spec：克隆属性、递归组合子 prim，并记录层级元数据与 variantSet。
     *
     * @param layerKey 当前图层键。
     * @param spec 本地 prim spec。
     * @param layerPath 本地 prim 在图层内的路径。
     * @param name prim 名称。
     * @param path 组合后的绝对路径。
     * @param stack 当前组合调用栈。
     */
    private composeLocal(
        layerKey: string,
        spec: UsdPrimSpec,
        layerPath: string,
        name: string,
        path: string,
        stack: string[]
    ): UsdComposedPrim {
        const properties: Record<string, UsdComposedProperty> = {};
        for (const [propName, prop] of Object.entries(spec.properties)) {
            properties[propName] = cloneProperty(prop, layerPath);
        }
        const children = spec.children.map(child => {
            const childPath = `${path}/${child.name}`;
            const childLayerPath = `${layerPath}/${child.name}`;
            return this.compose(layerKey, child, childLayerPath, child.name, childPath, stack);
        });
        const metadata: Record<string, any> = { ...spec.metadata };
        let variantSets: Record<string, Record<string, ComposedVariantBody>> | undefined;
        if (spec.variantSets) {
            variantSets = {};
            for (const [setName, variants] of Object.entries(spec.variantSets)) {
                variantSets[setName] = {};
                for (const [variantName, body] of Object.entries(variants)) {
                    variantSets[setName][variantName] = { body, layerKey, layerPath };
                }
            }
        }
        // 不要把组合弧作为活数据带入解析后的元数据；
        // 为诊断与兼容性保留它们，但暴露的是副本。
        return {
            name,
            path,
            typeName: spec.typeName,
            specifier: spec.specifier,
            metadata,
            ...(spec.listOps ? { listOps: cloneValue(spec.listOps) } : {}),
            properties,
            children,
            active: metadata.active === undefined ? true : normalizeBool(metadata.active, true),
            instanceable: metadata.instanceable === undefined ? false : normalizeBool(metadata.instanceable, false),
            defined: spec.specifier === "def" ||
                (Array.isArray(spec.metadata.references) && spec.metadata.references.length > 0) ||
                (Array.isArray(spec.metadata.payload) && spec.metadata.payload.length > 0),
            sourceKey: layerKey,
            layerPath,
            ...(variantSets ? { variantSets } : {})
        };
    }
}

/**
 * 解析单个采样值：数组编辑基于 baseValue 应用，样条按时间求值，其他值原样返回。
 *
 * @param value 采样中存储的值。
 * @param time 采样时间码。
 * @param baseValue 属性的默认值（数组编辑的基准）。
 * @param typeName 属性类型名（用于数组编辑）。
 */
function resolveSampleValue(value: any, time: number, baseValue: any, typeName?: string): any {
    if (isArrayEditValue(value)) {
        const base = Array.isArray(baseValue) ? baseValue : [];
        return applyArrayEdit(value, base, typeName);
    }
    if (isSplineValue(value)) {
        return evaluateSpline(value, time);
    }
    return value;
}

/**
 * 在指定时间码求值时间采样：精确命中返回该采样，区间内对可插值数值做线性插值，区间外取边界采样。
 *
 * @param samples 按时间排序的时间采样列表。
 * @param time 请求的时间码；undefined 时使用首个采样。
 * @param context 用于错误定位的上下文。
 * @param baseValue 属性默认值（数组编辑的基准）。
 * @param typeName 属性类型名。
 */
function evaluateTimeSamples(
    samples: UsdTimeSample[],
    time: number | undefined,
    context: string,
    baseValue?: any,
    typeName?: string
): any {
    if (samples.length === 0) return undefined;
    const resolveAt = 
        /**
         * 在时间 `t` 解析单个采样值并克隆结果。
         *
         * @param sample 时间采样。
         * @param t 采样时间码。
         */
        (sample: UsdTimeSample, t: number): any => {
        const value = resolveSampleValue(sample.value, t, baseValue, typeName);
        return value === undefined ? undefined : cloneValue(value);
    };
    if (time === undefined) {
        const first = samples[0];
        if (isSplineValue(first.value)) {
            const t = first.value.knots[0]?.time ?? 0;
            return resolveAt(first, t);
        }
        return resolveAt(first, first.time);
    }
    if (!Number.isFinite(time)) fail(context, `请求的时间码必须有限，实际 ${time}`);
    if (time <= samples[0].time) return resolveAt(samples[0], time);
    const last = samples[samples.length - 1];
    if (time >= last.time) return resolveAt(last, time);
    for (let i = 0; i < samples.length; i++) {
        if (Math.abs(samples[i].time - time) <= 1e-9) return resolveAt(samples[i], time);
        if (i + 1 < samples.length && samples[i].time < time && time < samples[i + 1].time) {
            const a = samples[i];
            const b = samples[i + 1];
            if (isSplineValue(a.value)) {
                return resolveAt(a, time);
            }
            const av = resolveSampleValue(a.value, a.time, baseValue, typeName);
            const bv = resolveSampleValue(b.value, b.time, baseValue, typeName);
            const t = (time - a.time) / (b.time - a.time);
            const interpolated = lerpValue(av, bv, t);
            return interpolated !== undefined ? interpolated : cloneValue(av);
        }
    }
    return resolveAt(last, time);
}

/**
 * 对数字或等长数值数组做线性插值；其他组合返回 undefined。
 *
 * @param a 起始值。
 * @param b 结束值。
 * @param t 插值参数（0–1）。
 */
function lerpValue(a: any, b: any, t: number): any {
    if (typeof a === "number" && typeof b === "number") return a + (b - a) * t;
    if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
        const out = new Array(a.length);
        for (let i = 0; i < a.length; i++) {
            const v = lerpValue(a[i], b[i], t);
            if (v === undefined) return undefined;
            out[i] = v;
        }
        return out;
    }
    return undefined;
}

/**
 * 读取 prim 或属性在给定时间下的有效值：处理样条、时间采样、arrayEdit 与默认值的优先级。
 *
 * @param prim 组合 prim 或属性。
 * @param propName 属性名。
 * @param time 可选时间码。
 */
function effectiveValue(prim: UsdComposedPrim | UsdComposedProperty, propName: string, time: number | undefined): any {
    if ("properties" in prim) {
        const prop = prim.properties[propName];
        if (!prop) return undefined;
        const baseValue = prop.hasValue ? prop.value : undefined;
        if (prop.spline) {
            if (time !== undefined) {
                const v = evaluateSpline(prop.spline, time);
                if (v !== undefined) return v;
            } else {
                const t = prop.spline.knots[0]?.time ?? 0;
                const v = evaluateSpline(prop.spline, t);
                if (v !== undefined) return v;
            }
        }
        // 在指定时间码下，写入的时间采样优先于
        // 默认值；在默认时间下，写入的默认值优先，
        // 否则使用最早的采样。
        if (time !== undefined && prop.timeSamples && prop.timeSamples.length > 0) {
            return evaluateTimeSamples(prop.timeSamples, time, `${prim.path}.${propName}`, baseValue, prop.typeName);
        }
        if (prop.hasValue) {
            if (isArrayEditValue(prop.value)) return applyArrayEdit(prop.value, [], prop.typeName);
            return prop.value;
        }
        if (prop.timeSamples) {
            return evaluateTimeSamples(prop.timeSamples, time, `${prim.path}.${propName}`, baseValue, prop.typeName);
        }
        return undefined;
    }
    if (time !== undefined && prim.timeSamples && prim.timeSamples.length > 0) {
        return evaluateTimeSamples(prim.timeSamples, time, propName, prim.hasValue ? prim.value : undefined, prim.typeName);
    }
    if (prim.hasValue) {
        if (isArrayEditValue(prim.value)) return applyArrayEdit(prim.value, [], prim.typeName);
        return prim.value;
    }
    if (prim.timeSamples) {
        return evaluateTimeSamples(prim.timeSamples, time, propName, prim.hasValue ? prim.value : undefined, prim.typeName);
    }
    return undefined;
}

/**
 * 解析属性的插值方式；primvar 未声明时按 USD 规范默认为 constant，否则使用回退值。
 *
 * @param prop 属性 spec。
 * @param fallback 非 primvar 属性使用的回退插值。
 */
function propertyInterpolation(
    prop: UsdComposedProperty,
    fallback: string
): string {
    const authored = prop.metadata.interpolation;
    if (typeof authored === "string" && authored) {
        const normalized = authored.toLowerCase();
        if (["constant", "uniform", "vertex", "varying", "facevarying"].includes(normalized)) {
            return normalized === "facevarying" ? "faceVarying" : normalized;
        }
        fail(prop.name, `不支持的 primvar 插值方式（interpolation）"${authored}"`);
    }
    // 按 USD primvar 规范，primvar 的插值元数据默认
    // 为 "constant"。不要根据值数量猜测 vertex/faceVarying。
    // 固定 schema 属性（例如 normals）可通过 fallback
    // 传入自己的 schema 默认值。
    if (prop.name.startsWith("primvars:")) return "constant";
    return fallback;
}

/**
 * 把数组规范化为三维向量列表。
 *
 * @param value 原始数组。
 * @param context 用于错误定位的上下文。
 */
function vec3List(value: any, context: string): Array<[number, number, number]> {
    if (!Array.isArray(value)) fail(context, "期望向量数组");
    const out: Array<[number, number, number]> = [];
    for (let i = 0; i < value.length; i++) out.push(normalizeVec3(value[i], `${context}[${i}]`));
    return out;
}

/**
 * 把数组规范化为二维向量（UV）列表。
 *
 * @param value 原始数组。
 * @param context 用于错误定位的上下文。
 */
function vec2List(value: any, context: string): Array<[number, number]> {
    if (!Array.isArray(value)) fail(context, "期望 UV 数组");
    const out: Array<[number, number]> = [];
    for (let i = 0; i < value.length; i++) out.push(normalizeVec2(value[i], `${context}[${i}]`));
    return out;
}

interface PrimvarSelection {
    /**
     * 该 primvar 的属性 spec。
     */
    prop: UsdComposedProperty;
    /**
     * 生效的插值方式（constant/uniform/vertex/varying/faceVarying）。
     */
    interpolation: string;
    /**
     * primvar 值数组。
     */
    values: any[];
    /**
     * 可选的索引数组。
     */
    indices?: number[];
}

/**
 * 读取并校验 primvar（值数组、插值与可选索引）。
 *
 * @param prim 所属组合 prim。
 * @param propName primvar 属性名。
 * @param time 可选时间码。
 * @param fallbackInterpolation 属性未声明插值时的回退值。
 */
function selectPrimvar(
    prim: UsdComposedPrim,
    propName: string,
    time: number | undefined,
    fallbackInterpolation: string
): PrimvarSelection | undefined {
    const prop = prim.properties[propName];
    if (!prop) return undefined;
    const raw = effectiveValue(prim, propName, time);
    if (!Array.isArray(raw)) fail(`${prim.path}.${propName}`, "primvar 值必须是数组");
    const interpolation = propertyInterpolation(prop, fallbackInterpolation);
    if (interpolation === "constant" && raw.length === 0) {
        fail(`${prim.path}.${propName}`, "constant primvar 值数组为空");
    }
    let indices: number[] | undefined;
    const indicesProp = prim.properties[`${propName}:indices`];
    // 常量 primvar 对所有元素使用第一个值；按 USD 语义，
    // 索引会被忽略（也不做校验）。
    if (interpolation !== "constant" && indicesProp) {
        const rawIndices = effectiveValue(prim, `${propName}:indices`, time);
        indices = intArray(rawIndices, `${prim.path}.${propName}:indices`);
        for (let i = 0; i < indices.length; i++) {
            if (indices[i] < 0 || indices[i] >= raw.length) {
                fail(`${prim.path}.${propName}:indices`, `索引 ${indices[i]} 越界（值数量 ${raw.length}）`);
            }
        }
    }
    return { prop, interpolation, values: raw, indices };
}

/**
 * 根据 primvar 插值方式计算某个面拐角对应的值元素索引。
 *
 * @param selection primvar 选择结果。
 * @param pointIndex 该拐角对应的顶点索引。
 * @param faceIndex 面索引。
 * @param cornerOrdinal 该拐角在全部面角中的序号。
 * @param pointCount 顶点总数。
 * @param faceCount 面总数。
 * @param cornerCount 面角总数。
 * @param context 用于错误定位的上下文。
 */
function primvarElementIndex(
    selection: PrimvarSelection,
    pointIndex: number,
    faceIndex: number,
    cornerOrdinal: number,
    pointCount: number,
    faceCount: number,
    cornerCount: number,
    context: string
): number {
    const { interpolation, values, indices } = selection;
    let sourceIndex: number;
    if (interpolation === "faceVarying") {
        if (indices) {
            if (indices.length !== cornerCount) {
                fail(context, `faceVarying primvar indices 长度 ${indices.length} 与面角数 ${cornerCount} 不匹配`);
            }
            sourceIndex = indices[cornerOrdinal];
        } else {
            if (values.length !== cornerCount) {
                fail(context, `faceVarying primvar 值数量 ${values.length} 与面角数 ${cornerCount} 不匹配`);
            }
            sourceIndex = cornerOrdinal;
        }
        return sourceIndex;
    }
    if (interpolation === "uniform") {
        if (indices) {
            if (indices.length !== faceCount) fail(context, `uniform primvar indices 长度 ${indices.length} 与面数 ${faceCount} 不匹配`);
            return indices[faceIndex];
        }
        if (values.length !== faceCount) fail(context, `uniform primvar 值数量 ${values.length} 与面数 ${faceCount} 不匹配`);
        return faceIndex;
    }
    if (interpolation === "constant") {
        return 0;
    }
    // vertex / varying：按顶点索引。
    if (indices) {
        if (indices.length !== pointCount) fail(context, `${interpolation} primvar indices 长度 ${indices.length} 与顶点数 ${pointCount} 不匹配`);
        return indices[pointIndex];
    }
    if (values.length !== pointCount) fail(context, `${interpolation} primvar 值数量 ${values.length} 与顶点数 ${pointCount} 不匹配`);
    return pointIndex;
}

/**
 * 读取 primvar 值数组中的指定索引并校验越界。
 *
 * @param array primvar 值数组。
 * @param index 要读取的索引。
 * @param context 用于错误定位的上下文。
 */
function readSub(array: any[], index: number, context: string): any {
    if (index < 0 || index >= array.length) fail(context, `primvar 索引 ${index} 越界（数量 ${array.length}）`);
    return array[index];
}

/**
 * 把 matrix4d（16 个数字或 4×4 嵌套数组）展平为 Float32Array。
 *
 * @param value 原始矩阵值。
 * @param context 用于错误定位的上下文。
 */
function flattenMatrix4(value: any, context: string): Float32Array {
    let flat: any[] | undefined;
    if (Array.isArray(value) && value.length === 4 && Array.isArray(value[0])) {
        flat = [];
        for (let r = 0; r < 4; r++) {
            if (!Array.isArray(value[r]) || value[r].length !== 4) fail(context, "matrix4d 必须是 4×4");
            for (let c = 0; c < 4; c++) flat.push(normalizeNumber(value[r][c], `${context}[${r}][${c}]`));
        }
    } else if (Array.isArray(value) && value.length === 16) {
        flat = value;
    } else {
        fail(context, "matrix4d 必须是 16 个数字或 4×4 嵌套元组");
    }
    const out = new Float32Array(16);
    for (let i = 0; i < 16; i++) out[i] = normalizeNumber(flat[i], `${context}[${i}]`);
    return out;
}

interface XformResult {
    /**
     * 局部变换矩阵。
     */
    matrix: Float32Array;
    /**
     * 是否通过 `!resetXformStack!` 重置父级变换。
     */
    resetParent: boolean;
}

/**
 * 根据 xformOp 名称与值构造单个变换矩阵（平移、缩放、旋转、orient、transform）。
 *
 * @param opName 属性名（例如 `xformOp:translate`）。
 * @param value 该 xformOp 的原始值。
 * @param context 用于错误定位的上下文。
 */
function buildOpMatrix(opName: string, value: any, context: string): Float32Array {
    const op = opName.replace(/^xformOp:/, "");
   const baseOp = op.split(":")[0];
    switch (baseOp) {
        case "translate": {
            const v = normalizeVec3(value, context);
            return translationMat4(v[0], v[1], v[2]);
        }
        case "translateX": {
            const v = typeof value === "number" ? value : (Array.isArray(value) ? value[0] : value);
            return translationMat4(normalizeNumber(v, context), 0, 0);
        }
        case "translateY": {
            const v = typeof value === "number" ? value : (Array.isArray(value) ? value[0] : value);
            return translationMat4(0, normalizeNumber(v, context), 0);
        }
        case "translateZ": {
            const v = typeof value === "number" ? value : (Array.isArray(value) ? value[0] : value);
            return translationMat4(0, 0, normalizeNumber(v, context));
        }
        case "scale": {
            if (typeof value === "number") {
                const s = normalizeNumber(value, context);
                return scaleMat4(s, s, s);
            }
            const v = normalizeVec3(value, context);
            return scaleMat4(v[0], v[1], v[2]);
        }
        case "scaleX": {
            const v = typeof value === "number" ? value : (Array.isArray(value) ? value[0] : value);
            return scaleMat4(normalizeNumber(v, context), 1, 1);
        }
        case "scaleY": {
            const v = typeof value === "number" ? value : (Array.isArray(value) ? value[0] : value);
            return scaleMat4(1, normalizeNumber(v, context), 1);
        }
        case "scaleZ": {
            const v = typeof value === "number" ? value : (Array.isArray(value) ? value[0] : value);
            return scaleMat4(1, 1, normalizeNumber(v, context));
        }
        case "rotateX":
        case "rotateY":
        case "rotateZ": {
            const angle = normalizeNumber(Array.isArray(value) ? value[0] : value, context);
            const rad = angle * Math.PI / 180;
            if (baseOp === "rotateX") return axisAngleMat4(1, 0, 0, rad);
            if (baseOp === "rotateY") return axisAngleMat4(0, 1, 0, rad);
            return axisAngleMat4(0, 0, 1, rad);
        }
        case "rotateXYZ":
        case "rotateXZY":
        case "rotateYXZ":
        case "rotateYZX":
        case "rotateZXY":
        case "rotateZYX": {
            const v = normalizeVec3(value, context);
            const order = baseOp.slice("rotate".length);
            return eulerMat4(v[0] * Math.PI / 180, v[1] * Math.PI / 180, v[2] * Math.PI / 180, order);
        }
        case "orient": {
            if (!Array.isArray(value) || value.length < 4) fail(context, "orient 期望四元数 (w, x, y, z)");
            const w = normalizeNumber(value[0], context);
            const x = normalizeNumber(value[1], context);
            const y = normalizeNumber(value[2], context);
            const z = normalizeNumber(value[3], context);
            return quaternionMat4(x, y, z, w);
        }
        case "transform": {
            return flattenMatrix4(value, context);
        }
        default:
            fail(context, `不支持的 xformOp "${opName}"`);
    }
}

/**
 * 按 `xformOpOrder` 合成局部变换矩阵并解析 `!resetXformStack!`/`!invert!`；缺少 `xformOpOrder` 时按属性声明顺序回退。
 *
 * @param prim 组合 prim。
 * @param time 可选时间码。
 * @param limitations 收集限制信息的数组。
 */
function getLocalTransform(prim: UsdComposedPrim, time: number | undefined, limitations: string[]): XformResult {
    const orderProp = prim.properties.xformOpOrder;
    let order: string[];
    if (orderProp) {
        const rawOrder = effectiveValue(prim, "xformOpOrder", time);
        order = Array.isArray(rawOrder) ? rawOrder.map(String) : [];
    } else {
        // 对省略 xformOpOrder 的写入保持宽松：按属性声明顺序
        // 应用 xform 操作（不符合标准 USD 语义，会记录限制）。
        order = Object.keys(prim.properties).filter(name => name.startsWith("xformOp:"));
        if (order.length > 0) limitations.push(`${prim.path}: 缺少 xformOpOrder，按属性声明顺序应用 xform 操作`);
    }
    // 按 OpenUSD 约定：xformOpOrder 从强到弱；对行向量 p' = p * M，
    // 本地矩阵为 op[last] * ... * op[first] 的乘积。
    // 最后一个 !resetXformStack! 之前的 op 会被忽略。
    let resetParent = false;
    let start = 0;
    for (let i = 0; i < order.length; i++) {
        if (order[i] === "!resetXformStack!") {
            resetParent = true;
            start = i + 1;
        }
    }
    let matrix = identityMat4();
    for (let i = order.length - 1; i >= start; i--) {
        const entry = order[i];
        if (!entry || entry === "!resetXformStack!") continue;
        let inverse = false;
        let opName = entry;
        if (opName.startsWith("!invert!")) {
            inverse = true;
            opName = opName.slice("!invert!".length);
        }
        const prop = prim.properties[opName];
        if (!prop) continue;
        const raw = effectiveValue(prim, opName, time);
        if (raw === undefined) continue;
        const baseOp = opName.replace(/^xformOp:/, "").split(":")[0];
        const supported = new Set([
            "translate", "translateX", "translateY", "translateZ",
            "scale", "scaleX", "scaleY", "scaleZ",
            "rotateX", "rotateY", "rotateZ",
            "rotateXYZ", "rotateXZY", "rotateYXZ", "rotateYZX", "rotateZXY", "rotateZYX",
            "orient", "transform"
        ]);
        if (!supported.has(baseOp)) {
            limitations.push(`${prim.path}: 不支持的 xformOp "${opName}"，已按单位矩阵忽略`);
            continue;
        }
        const opMatrix = buildOpMatrix(opName, raw, `${prim.path}.${opName}`);
        const applied = inverse ? invertMat4(opMatrix) : opMatrix;
        matrix = multiplyMat4(matrix, applied, matrix);
    }
    return { matrix, resetParent };
}

const ROLE_MAP: Array<{ 
    /**
     * UsdPreviewSurface 的输入属性名。
     */
    input: string; 
    /**
     * 对应的 `Material` 贴图字段名。
     */
    mapField: keyof Material; 
    /**
     * 贴图角色（用于材质元数据）。
     */
    role: string }> = [
    { input: "inputs:diffuseColor", mapField: "diffuseMap", role: "diffuse" },
    { input: "inputs:emissiveColor", mapField: "emissiveMap", role: "emissive" },
    { input: "inputs:roughness", mapField: "roughnessMap", role: "roughness" },
    { input: "inputs:metallic", mapField: "metalnessMap", role: "metallic" },
    { input: "inputs:opacity", mapField: "alphaMap", role: "opacity" },
    { input: "inputs:normal", mapField: "normalMap", role: "normal" },
    { input: "inputs:occlusion", mapField: "aoMap", role: "occlusion" },
    { input: "inputs:specularColor", mapField: "specularMap", role: "specular" },
    { input: "inputs:clearcoat", mapField: "clearcoatMap", role: "clearcoat" },
    { input: "inputs:clearcoatRoughness", mapField: "clearcoatRoughnessMap", role: "clearcoatRoughness" },
    { input: "inputs:sheenColor", mapField: "sheenMap", role: "sheen" },
    { input: "inputs:anisotropy", mapField: "anisotropyMap", role: "anisotropy" },
    { input: "inputs:anisotropyRotation", mapField: "anisotropyRotationMap", role: "anisotropyRotation" },
    { input: "inputs:displacement", mapField: "displacementMap", role: "displacement" }
];

// ---------------------------------------------------------------------------
// CollectionAPI membershipExpression（SdfPathExpression 的常用子集）。
// ---------------------------------------------------------------------------

type ExprToken =
    | { 
        /**
         * token 类型：运算符。
         */
        kind: "op"; 
        /**
         * 运算符文本。
         */
        value: "!" | "&" | "|" | "(" | ")" }
    | { 
        /**
         * token 类型：路径模式。
         */
        kind: "path"; 
        /**
         * 路径模式文本。
         */
        value: string };

/**
 * 把 membershipExpression 文本拆分为路径与运算符 token；空路径时返回 undefined。
 *
 * @param expr membershipExpression 文本。
 */
function tokenizeMembershipExpression(expr: string): ExprToken[] | undefined {
    const tokens: ExprToken[] = [];
    let i = 0;
    while (i < expr.length) {
        const ch = expr[i];
        if (/\s/.test(ch)) { i++; continue; }
        if (ch === "(" || ch === ")" || ch === "!") {
            tokens.push({ kind: "op", value: ch });
            i++;
            continue;
        }
        if (ch === "~") {
            tokens.push({ kind: "op", value: "!" });
            i++;
            continue;
        }
        if (ch === "&") {
            tokens.push({ kind: "op", value: "&" });
            i += expr[i + 1] === "&" ? 2 : 1;
            continue;
        }
        if (ch === "|") {
            tokens.push({ kind: "op", value: "|" });
            i += expr[i + 1] === "|" ? 2 : 1;
            continue;
        }
        const start = i;
        while (i < expr.length && !/[\s()!~&|]/.test(expr[i])) i++;
        if (i === start) return undefined;
        tokens.push({ kind: "path", value: expr.slice(start, i) });
    }
    return tokens;
}

/**
 * 用支持 `*` 的段级通配符匹配单个路径段。
 *
 * @param pattern 模式段（可含 `*`）。
 * @param value 待匹配的段。
 */
function wildcardSegmentMatch(pattern: string, value: string): boolean {
    if (!pattern.includes("*")) return pattern === value;
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    return new RegExp(`^${escaped}$`).test(value);
}

/**
 * 判断 membershipExpression 中的路径模式（含 `//` 子树与前缀通配）是否匹配目标路径。
 *
 * @param pattern 路径模式。
 * @param target 目标路径。
 */
function matchExpressionPath(pattern: string, target: string): boolean {
    if (!pattern || pattern === ".") return false;
    const subtree = pattern.startsWith("//");
    let path = subtree ? pattern.slice(2) : pattern;
    if (!path.startsWith("/")) path = "/" + path;
    path = path.replace(/\/+$/, "") || "/";
    const wildcard = path.includes("*");
    if (subtree) {
        const patternSegs = path.split("/").filter(Boolean);
        const targetSegs = target.split("/").filter(Boolean);
        if (targetSegs.length < patternSegs.length) return false;
        for (let i = 0; i < patternSegs.length; i++) {
            if (!wildcardSegmentMatch(patternSegs[i], targetSegs[i])) return false;
        }
        return true;
    }
    if (wildcard) {
        const patternSegs = path.split("/").filter(Boolean);
        const targetSegs = target.split("/").filter(Boolean);
        if (patternSegs.length !== targetSegs.length) return false;
        return patternSegs.every((seg, i) => wildcardSegmentMatch(seg, targetSegs[i]));
    }
    return target === path || target.startsWith(path + ".") && target.indexOf("/", path.length) < 0;
}

/**
 * 求值布尔 membershipExpression（含 `!`、`&`、`|`、隐式并集与括号）。
 *
 * @param expr 表达式文本。
 * @param targetPath 目标 prim 路径。
 * @param mapPattern 把表达式中的路径模式映射到当前舞台路径的函数。
 */
function evaluateMembershipExpression(
    expr: string,
    targetPath: string,
    mapPattern: (pattern: string) => string
): boolean {
    const tokens = tokenizeMembershipExpression(expr);
    if (!tokens || tokens.length === 0) return false;
    let pos = 0;
    const peek = 
        /**
         * 查看当前 token 而不前进。
         */
        (): ExprToken | undefined => tokens[pos];
    const consume = 
        /**
         * 读取并前进到下一个 token。
         */
        (): ExprToken | undefined => tokens[pos++];
    const parseOr = 
        /**
         * 解析以 `|` 或隐式并集连接的析取层。
         */
        (): boolean => {
        let value = parseAnd();
        while (true) {
            const token = peek();
            if (token?.kind === "op" && token.value === "|") {
                consume();
                const rhs = parseAnd();
                value = value || rhs;
            } else if (token && (token.kind === "path" || (token.kind === "op" && (token.value === "(" || token.value === "!")))) {
                // 在 SdfPathExpression 列表中，相邻项之间是隐式并集。
                const rhs = parseAnd();
                value = value || rhs;
            } else {
                break;
            }
        }
        return value;
    };
    const parseAnd = 
        /**
         * 解析以 `&` 连接的合取层。
         */
        (): boolean => {
        let value = parseUnary();
        while (peek()?.kind === "op" && (peek() as any).value === "&") {
            consume();
            const rhs = parseUnary();
            value = value && rhs;
        }
        return value;
    };
    const parseUnary = 
        /**
         * 解析 `!`、括号与路径原子。
         */
        (): boolean => {
        const token = consume();
        if (!token) return false;
        if (token.kind === "op") {
            if (token.value === "!") return !parseUnary();
            if (token.value === "(") {
                const value = parseOr();
                if (peek()?.kind === "op" && (peek() as any).value === ")") consume();
                return value;
            }
            return false;
        }
        return matchExpressionPath(mapPattern(token.value), targetPath);
    };
    const result = parseOr();
    return pos >= tokens.length ? result : false;
}

interface MaterialEntry {
    /**
     * 组合后的材质路径。
     */
    path: string;
    /**
     * 材质在来源图层内的路径。
     */
    layerPath?: string;
    /**
     * 材质来源图层键。
     */
    sourceKey?: string;
    /**
     * 构建出的材质对象。
     */
    material: Material;
    /**
     * 对应的组合 prim。
     */
    prim: UsdComposedPrim;
}

class SceneBuilder {
    /**
     * 构建环境。
     */
    private readonly env: UsdBuildEnvironment;
    /**
     * 加载选项。
     */
    private readonly options: USDLoadOptions;
    /**
     * 生成时使用的可选时间码。
     */
    private readonly time: number | undefined;
    /**
     * 正在构建的模型。
     */
    private readonly model: Model;
    /**
     * 组合 prim 索引（路径 → prim）。
     */
    private readonly composedByPath = new Map<string, UsdComposedPrim>();
    /**
     * 材质索引（组合路径 → 材质条目）。
     */
    private readonly materialByPath = new Map<string, MaterialEntry>();
    /**
     * 图层内路径 → 材质条目列表。
     */
    private readonly materialByLayerPath = new Map<string, MaterialEntry[]>();
    /**
     * 已生成的场景节点列表。
     */
    private readonly visualNodes: SceneNode[] = [];
    /**
     * 每个网格的元数据列表。
     */
    private readonly meshMetadata: any[] = [];
    /**
     * 不支持的可渲染 prim 记录列表。
     */
    private readonly unsupportedPrims: Array<{ 
        /**
         * prim 路径。
         */
        path: string; 
        /**
         * prim 类型名。
         */
        typeName: string }> = [];
    /**
     * 细分未执行并回退到 cage 的路径与原因列表。
     */
    private readonly subdivisionFallbackPaths: string[] = [];
    /**
     * 组合后的根 prim 列表。
     */
    private readonly rootPrims: UsdComposedPrim[];
    /**
     * 由 displayColor 生成的材质名缓存（按颜色值）。
     */
    private readonly displayMaterialNames = new Map<string, string>();
    /**
     * 组合器。
     */
    private readonly composed: UsdComposer;
    /**
     * 根图层键。
     */
    private readonly rootKey: string;
    /**
     * 作为 PointInstancer 原型被引用的 prim 路径集合。
     */
    private readonly prototypePaths = new Set<string>();
    /**
     * 当前正在生成实例时的 PointInstancer 覆盖上下文。
     */
    private instanceOverride?: { 
        /**
         * 当前实例所属的 PointInstancer prim。
         */
        instancer: UsdComposedPrim; 
        /**
         * 当前实例在实例数组中的索引。
         */
        index: number; 
        /**
         * 当前实例的 id。
         */
        id: number };

    /**
     * 创建场景构建器并组合根 prim（同时应用根图层 relocates）。
     *
     * @param env 构建环境。
     * @param options 加载选项。
     * @param name 模型名称。
     */
    constructor(env: UsdBuildEnvironment, options: USDLoadOptions, name: string) {
        this.env = env;
        this.options = options;
        this.time = options.time ?? options.timeCode ?? options.usdTime;
        this.model = createEmptyModel(name, "usd");
        this.rootKey = env.rootKey;
        const rootLayer = env.getLayer(env.rootKey);
        if (!rootLayer) fail("<root>", `缺少根图层 ${env.rootKey}`);
        this.composed = new UsdComposer(env, options);
        this.rootPrims = this.composeRoots(rootLayer);
        const relocates = normalizeRelocatesMap(rootLayer.metadata);
        if (relocates.length > 0) {
            applyRelocatesToRoots(this.rootPrims, relocates, this.env.limitations);
        }
    }

    /**
     * 收集所有被 PointInstancer 的 `prototypes` 引用的 prim 路径，避免它们作为普通节点重复输出。
     */
    private collectPrototypePaths(): void {
        const visit = 
            /**
             * 递归扫描 prim 树，记录 PointInstancer 原型路径。
             *
             * @param prims 要扫描的 prim 列表。
             */
            (prims: UsdComposedPrim[]): void => {
            for (const prim of prims) {
                if (prim.typeName === "PointInstancer") {
                    const prototypesProp = prim.properties.prototypes;
                    const raw = relationshipTargets(effectiveValue(prim, "prototypes", this.time));
                    for (const target of raw) {
                        let resolved = this.composedByPath.get(target) ??
                            this.composedByPath.get(this.remapAuthoredPath(prim, target, prototypesProp?.sourcePrimPath));
                        if (!resolved && !target.startsWith("/")) {
                            resolved = this.composedByPath.get(`${prim.path}/${target}`);
                        }
                        if (resolved) this.prototypePaths.add(resolved.path);
                    }
                }
                visit(prim.children);
            }
        };
        visit(this.rootPrims);
    }

    /**
     * 读取 prim 的 purpose（缺省时继承父级）。
     *
     * @param prim 组合 prim。
     * @param inherited 父级继承的 purpose（默认 `default`）。
     */
    private primPurpose(prim: UsdComposedPrim, inherited = "default"): string {
        const raw = effectiveValue(prim, "purpose", this.time);
        return typeof raw === "string" && raw ? raw : inherited;
    }

    /**
     * 判断 prim 是否会产生可渲染几何。
     *
     * @param prim 组合 prim。
     */
    private isRenderablePrim(prim: UsdComposedPrim): boolean {
        const type = prim.typeName ?? "";
        if (type === "Mesh" || type === "Points" || type === "PointInstancer" || type === "TetMesh") return true;
        if (CURVE_GPRIM_TYPES.has(type) || SURFACE_GPRIM_TYPES.has(type)) return true;
        if (SUPPORTED_GPRIM_TYPES.has(type)) return true;
        return !!(prim.properties.points && prim.properties.faceVertexIndices && prim.properties.faceVertexCounts);
    }

    /**
     * 读取 prim 的 visibility（缺省为 inherited）。
     *
     * @param prim 组合 prim。
     */
    private primVisibility(prim: UsdComposedPrim): "inherited" | "invisible" | string {
        const raw = effectiveValue(prim, "visibility", this.time);
        return typeof raw === "string" && raw ? raw : "inherited";
    }

    /**
     * 对网格应用世界变换并校验有限性，再把网格挂到场景节点。
     *
     * @param node 目标场景节点。
     * @param mesh 要挂接的网格。
     * @param world 世界变换矩阵。
     * @param contextPath 用于错误定位的上下文路径。
     */
    private attachMeshToNode(
        node: SceneNode,
        mesh: Mesh,
        world: Float32Array,
        contextPath: string
    ): void {
        if (!isIdentityMat4(world, 1e-12)) transformMeshInPlace(mesh, world);
        assertMeshFinite(mesh, `${contextPath} (world transform)`);
        const meshIndex = this.model.meshes.length;
        this.model.meshes.push(mesh);
        node.meshIndex = meshIndex;
        node.meshWorldTransform = new Float32Array(world);
    }

    /**
     * 按 `defaultPrim`（如存在）选择并组合根 prim，否则采用全部 `def`。
     *
     * @param layer 根图层。
     */
    private composeRoots(layer: UsdLayer): UsdComposedPrim[] {
        const definitions = layer.prims.filter(prim => prim.specifier !== "class");
        const defaultPrim = layer.metadata.defaultPrim;
        let selected: UsdPrimSpec[];
        if (typeof defaultPrim === "string" && defaultPrim.length > 0) {
            const defaultSpec = definitions.find(prim => prim.name === defaultPrim);
            if (defaultSpec) selected = [defaultSpec];
            else {
                this.env.limitations.push(`defaultPrim "${defaultPrim}" 未在根 layer 中找到，回退到所有根 prim`);
                selected = definitions.filter(prim => prim.specifier === "def");
            }
        } else {
            selected = definitions.filter(prim => prim.specifier === "def");
        }
        const rootsByName = new Map<string, UsdComposedPrim>();
        for (const spec of selected) {
            const p = `/${spec.name}`;
            const composed = this.composed.compose(this.rootKey, spec, p, spec.name, p, []);
            if (composed.specifier === "class" || !composed.defined) continue;
            const existing = rootsByName.get(composed.name);
            rootsByName.set(composed.name, existing ? mergeComposed(existing, composed) : composed);
        }
        return [...rootsByName.values()];
    }

    /**
     * 递归索引组合 prim 树到 `composedByPath`，并可选调用回调。
     *
     * @param prims 要索引的 prim 列表。
     * @param cb 每个 prim 的回调（可选）。
     */
    private indexComposedTree(prims: UsdComposedPrim[], cb?: (prim: UsdComposedPrim) => void): void {
        for (const prim of prims) {
            this.composedByPath.set(prim.path, prim);
            cb?.(prim);
            this.indexComposedTree(prim.children, cb);
        }
    }

    /**
     * 预先收集并构建全部材质（含外部图层中的材质），解析 UsdPreviewSurface/UsdUVTexture 参数与纹理绑定。
     */
    private buildMaterials(): void {
        // 先收集所有 Material prim，以便绑定可以前向引用。
        this.indexComposedTree(this.rootPrims, prim => {
            if (prim.typeName === "Material" || prim.children.some(c => c.typeName === "Shader" || c.properties["info:id"])) {
                if (prim.typeName === "Material") {
                    const entry = this.buildMaterialEntry(prim);
                    this.materialByPath.set(prim.path, entry);
                    if (prim.layerPath) {
                        const list = this.materialByLayerPath.get(prim.layerPath) ?? [];
                        list.push(entry);
                        this.materialByLayerPath.set(prim.layerPath, list);
                    }
                }
            }
        });
        // 同时暴露可能被引用内部图层本地绝对路径引用的
        // 外部图层中的材质。
        for (const [key, layer] of this.collectLoadedLayers()) {
            const visit = 
                /**
                 * 递归扫描图层 prim spec，为尚未构建的材质建立组合 prim 与材质条目。
                 *
                 * @param specs 要扫描的图层 prim spec 列表。
                 * @param basePath 当前图层内路径前缀。
                 * @param prefixPath 当前组合路径前缀。
                 */
                (specs: UsdPrimSpec[], basePath: string, prefixPath: string): void => {
                for (const spec of specs) {
                    const layerPath = `${basePath}/${spec.name}`;
                    const composedPath = `${prefixPath}/${spec.name}`;
                    if (spec.typeName === "Material" && !this.materialByPath.has(composedPath)) {
                        const existing = this.materialByLayerPath.get(layerPath);
                        if (!existing || existing.length === 0) {
                            // 构建一个精简的独立组合 prim，使声明在 defaultPrim
                            // 之外的材质也能通过绝对绑定路径
                            // 被解析到。
                            const composed = this.composed.compose(key, spec, layerPath, spec.name, composedPath, []);
                            const entry = this.buildMaterialEntry(composed);
                            this.materialByLayerPath.set(layerPath, [entry]);
                            this.materialByPath.set(composedPath, entry);
                        }
                    }
                    visit(spec.children, layerPath, `${composedPath}`);
                }
            };
            visit(layer.prims, "", "");
        }
    }

    /**
     * 收集当前环境中已加载的全部图层（存在 `getLoadedLayers` 钩子时使用它，否则仅根图层）。
     */
    private collectLoadedLayers(): Map<string, UsdLayer> {
        const map = new Map<string, UsdLayer>();
        // 环境只直接暴露根键；若对象上存在 getter，
        // 则通过它惰性遍历引用（index.ts 提供该钩子）。
        const anyEnv = this.env as any;
        if (typeof anyEnv.getLoadedLayers === "function") {
            const entries: Array<[string, UsdLayer]> = anyEnv.getLoadedLayers();
            for (const [key, layer] of entries) map.set(key, layer);
        } else {
            const root = this.env.getLayer(this.rootKey);
            if (root) map.set(this.rootKey, root);
        }
        return map;
    }

    /**
     * 创建 TextureMap：解析纹理资源、拷贝嵌入/外部字节并附带 wrap 与 colorspace 选项。
     *
     * @param filePath 纹理文件路径。
     * @param shaderPrim 引用该纹理的着色器 prim。
     * @param role 贴图角色（例如 diffuse、normal）。
     * @param textureNode 可选的 UsdUVTexture 节点（用于读取 wrap/colorSpace）。
     */
    private makeTextureMap(
        filePath: string,
        shaderPrim: UsdComposedPrim,
        role: string,
        textureNode?: UsdComposedPrim
    ): TextureMap | undefined {
        if (!filePath) return undefined;
        if (filePath.length > MAX_STRING_LENGTH) fail(shaderPrim.path, "纹理路径过长");
        const fromKey = shaderPrim.sourceKey ?? this.rootKey;
        let resolved: ResolvedTexture;
        try {
            resolved = this.env.resolveTexture(fromKey, filePath);
        } catch (error) {
            if (this.env.signal?.aborted) {
                if (error === this.env.signal.reason || isAbortErrorLike(error)) throw error;
                throw this.env.signal.reason ?? error;
            }
            if (isAbortErrorLike(error)) throw error;
            this.env.limitations.push(`纹理 "${filePath}"（${shaderPrim.path}）无法解析: ${error instanceof Error ? error.message : String(error)}`);
            resolved = { file: filePath };
        }
        const texture: TextureMap = { file: resolved.file };
        if (resolved.embeddedContent !== undefined) texture.embeddedContent = resolved.embeddedContent;
        if (resolved.externalContent !== undefined) (texture as any).externalContent = resolved.externalContent;
        texture.options = {};
        if (textureNode) {
            const wrapS = effectiveValue(textureNode, "inputs:wrapS", this.time);
            const wrapT = effectiveValue(textureNode, "inputs:wrapT", this.time);
            const colorspace = effectiveValue(textureNode, "inputs:sourceColorSpace", this.time);
            if (typeof wrapS === "string") (texture.options as any).wrapModeU = wrapS;
            if (typeof wrapT === "string") (texture.options as any).wrapModeV = wrapT;
            if (typeof colorspace === "string") texture.options.colorspace = colorspace;
        }
        (texture as any).role = role;
        return texture;
    }

    /**
     * 为 UsdUVTexture 常量 UV 采样提供像素采样器（UDIM 按 st 选择 tile）。
     *
     * @param shaderPrim 着色器 prim（UsdUVTexture 节点）。
     * @param _outputName 请求的输出名（当前未使用）。
     * @param options 采样选项（st、fallback、scale、bias、wrapS/wrapT、colorspace）。
     */
    private sampleTextureNode(
        shaderPrim: UsdComposedPrim,
        _outputName: string,
        options: {
            /**
             * 纹理坐标。
             */
            st?: number[];
            /**
             * 纹理不可用时的回退颜色。
             */
            fallback?: number[];
            /**
             * 采样结果的逐通道缩放系数。
             */
            scale?: number[];
            /**
             * 采样结果的逐通道偏移量。
             */
            bias?: number[];
            /**
             * S 方向的 wrap 模式。
             */
            wrapS?: string;
            /**
             * T 方向的 wrap 模式。
             */
            wrapT?: string;
            /**
             * 源色彩空间。
             */
            colorspace?: string;
        }
    ): number[] | undefined {
        const rawFile = effectiveValue(shaderPrim, "inputs:file", this.time);
        if (typeof rawFile !== "string" || !rawFile) return undefined;
        const st = options.st && options.st.length >= 2 ? options.st : [0, 0];
        let filePath = rawFile;
        if (rawFile.includes("<UDIM>")) {
            const udim = 1001 + Math.floor(st[0]) + 10 * Math.floor(st[1]);
            filePath = rawFile.replace(/<UDIM>/g, String(udim));
        }
        const fromKey = shaderPrim.sourceKey ?? this.rootKey;
        let resolved: ResolvedTexture;
        try {
            resolved = this.env.resolveTexture(fromKey, filePath);
        } catch (error) {
            if (this.env.signal?.aborted) throw error;
            return undefined;
        }
        const content = resolved.embeddedContent ?? resolved.externalContent;
        if (!content) return undefined;
        const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
        const image = decodeImage(bytes);
        if (!image) return undefined;
        return sampleImage(image, st[0], st[1], {
            wrapS: options.wrapS ?? "repeat",
            wrapT: options.wrapT ?? "repeat",
            colorspace: options.colorspace,
            scale: options.scale,
            bias: options.bias,
            fallback: options.fallback
        });
    }

    /**
     * 为含 `<UDIM>` 的纹理模板构造带 tiles 列表的 TextureMap。
     *
     * @param template 含 `<UDIM>` 的纹理路径模板。
     * @param shaderPrim 引用该纹理的着色器 prim。
     * @param role 贴图角色。
     * @param textureNode 可选的 UsdUVTexture 节点。
     * @param textureOptions 已解析的纹理选项（scale/bias/fallback/wrap/transform 等）。
     */
    private makeUdimTextureMap(
        template: string,
        shaderPrim: UsdComposedPrim,
        role: string,
        textureNode: UsdComposedPrim | undefined,
        textureOptions: Record<string, any>
    ): TextureMap {
        const fromKey = shaderPrim.sourceKey ?? this.rootKey;
        const base: TextureMap = { file: template, options: {} } as TextureMap;
        if (Array.isArray(textureOptions.scale)) (base.options as any).scale = textureOptions.scale;
        if (Array.isArray(textureOptions.bias)) (base.options as any).bias = textureOptions.bias;
        if (Array.isArray(textureOptions.fallback)) (base.options as any).fallback = textureOptions.fallback;
        if (typeof textureOptions.wrapS === "string") (base.options as any).wrapModeU = textureOptions.wrapS;
        if (typeof textureOptions.wrapT === "string") (base.options as any).wrapModeV = textureOptions.wrapT;
        if (typeof textureOptions.sourceColorSpace === "string") base.options!.colorspace = textureOptions.sourceColorSpace;
        if (textureOptions.transform) {
            (base.options as any).uvTransform = textureOptions.transform;
            const transform = textureOptions.transform;
            if (Array.isArray(transform.translation)) base.translation = transform.translation;
            if (Array.isArray(transform.scaling)) base.scaling = transform.scaling;
            if (typeof transform.rotation === "number") base.rotation = [0, 0, transform.rotation];
            if (typeof transform.uvSet === "string") base.uvSet = transform.uvSet;
        }
        (base as any).role = role;
        const tiles: Array<Record<string, any>> = [];
        const candidates = this.env.findUdimTextureAssets
            ? this.env.findUdimTextureAssets(fromKey, template)
            : [];
        const escape = 
            /**
             * 转义字符串中的正则元字符。
             *
             * @param s 待转义的字符串。
             */
            (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const regex = new RegExp("^" + escape(template).replace(/<UDIM>/g, "(\\d{4})") + "$");
        for (const assetPath of candidates) {
            let udim: number | undefined;
            const direct = regex.exec(assetPath);
            if (direct) udim = Number(direct[1]);
            if (udim === undefined) {
                const m = /(\d{4})(?=\.[A-Za-z0-9]+$)/.exec(assetPath);
                if (m) udim = Number(m[1]);
            }
            try {
                const resolved = this.env.resolveTexture(fromKey, assetPath);
                const tile: Record<string, any> = { file: resolved.file, udim };
                if (resolved.embeddedContent !== undefined) tile.embeddedContent = resolved.embeddedContent;
                if (resolved.externalContent !== undefined) tile.externalContent = resolved.externalContent;
                tiles.push(tile);
            } catch (error) {
                if (this.env.signal?.aborted) throw error;
                this.env.limitations.push(
                    `${shaderPrim.path}: UDIM tile "${assetPath}" 无法解析: ${error instanceof Error ? error.message : String(error)}`
                );
            }
        }
        tiles.sort((a, b) => (a.udim ?? 0) - (b.udim ?? 0));
        (base as any).udimTiles = tiles;
        if (tiles.length === 0) {
            this.env.limitations.push(`${shaderPrim.path}: UDIM 模板 "${template}" 没有匹配的 tile`);
        }
        void textureNode;
        return base;
    }

    /**
     * 在材质 prim 子树中按绝对路径、相对路径、图层内路径或唯一名称查找目标 prim。
     *
     * @param materialPrim 材质 prim。
     * @param materialPath 材质 prim 的组合路径。
     * @param targetPath 连接或绑定中的目标路径。
     */
    private findDescendantByLayerOrPath(
        materialPrim: UsdComposedPrim,
        materialPath: string,
        targetPath: string
    ): UsdComposedPrim | undefined {
        const direct = this.composedByPath.get(targetPath);
        if (direct) return direct;
        // 尝试相对于材质的路径（当图层内本地连接路径是在
        // 被引用实例中写入时）。
        const relative = targetPath.startsWith(materialPath + "/")
            ? targetPath
            : `${materialPath}${targetPath.startsWith("/") ? targetPath : "/" + targetPath}`;
        const relativeMatch = this.composedByPath.get(relative);
        if (relativeMatch) return relativeMatch;
        const matches: UsdComposedPrim[] = [];
        const visit = 
            /**
             * 递归按 `layerPath` 查找匹配的 prim。
             *
             * @param prim 当前遍历的 prim。
             */
            (prim: UsdComposedPrim): void => {
            if (prim.layerPath === targetPath) matches.push(prim);
            for (const child of prim.children) visit(child);
        };
        visit(materialPrim);
        if (matches.length === 1) return matches[0];
        const basename = targetPath.slice(targetPath.lastIndexOf("/") + 1);
        const byName: UsdComposedPrim[] = [];
        const visitName = 
            /**
             * 递归按名称（basename）收集候选 prim。
             *
             * @param prim 当前遍历的 prim。
             */
            (prim: UsdComposedPrim): void => {
            if (prim !== materialPrim && prim.name === basename) byName.push(prim);
            for (const child of prim.children) visitName(child);
        };
        visitName(materialPrim);
        return byName.length === 1 ? byName[0] : undefined;
    }

    /**
     * 沿连接追踪到 UsdUVTexture，返回纹理 prim 与输出名；遇到未知着色器时记录限制。
     *
     * @param connectionPath 连接路径（prim 路径加输出名）。
     * @param materialPrim 所属材质 prim。
     * @param materialPath 材质 prim 的组合路径。
     * @param depth 当前递归深度（默认 0）。
     */
    private traceTextureConnection(
        connectionPath: string,
        materialPrim: UsdComposedPrim,
        materialPath: string,
        depth = 0
    ): { 
        /**
         * 找到的 UsdUVTexture 节点 prim。
         */
        texturePrim: UsdComposedPrim; 
        /**
         * 纹理输出名。
         */
        outputName: string } | undefined {
        if (depth > MAX_CONNECTION_DEPTH) {
            this.env.limitations.push(`材质连接追踪超过深度 ${MAX_CONNECTION_DEPTH}（${materialPath}）`);
            return undefined;
        }
        const dot = connectionPath.lastIndexOf(".");
        if (dot <= 0) return undefined;
        const targetPrimPath = connectionPath.slice(0, dot);
        const targetPropName = connectionPath.slice(dot + 1);
        const targetPrim = this.findDescendantByLayerOrPath(materialPrim, materialPath, targetPrimPath);
        if (!targetPrim) {
            this.env.limitations.push(`材质连接目标 ${connectionPath} 未找到（${materialPath}）`);
            return undefined;
        }
        const infoId = effectiveValue(targetPrim, "info:id", this.time);
        if (infoId === "UsdUVTexture") {
            return { texturePrim: targetPrim, outputName: targetPropName };
        }
        if (targetPrim.typeName === "Shader" || typeof infoId === "string") {
            // 仅当目标本身是简单的接口连接时，才跟随未知
            // 着色器的透传输入/连接。
            const targetProp = targetPrim.properties[targetPropName];
            if (targetProp?.connections && targetProp.connections.length > 0) {
                return this.traceTextureConnection(targetProp.connections[0], materialPrim, materialPath, depth + 1);
            }
            this.env.limitations.push(`不支持的着色器节点 ${String(infoId ?? targetPrim.name)}（${targetPrim.path}），未解析其输出`);
            return undefined;
        }
        // 材质接口输入连接（例如 </Paint.inputs:diffuseColor>）。
        const ifaceProp = targetPrim.properties[targetPropName];
        if (ifaceProp?.connections && ifaceProp.connections.length > 0) {
            return this.traceTextureConnection(ifaceProp.connections[0], materialPrim, materialPath, depth + 1);
        }
        return undefined;
    }

    /**
     * 把组合 Material prim 构建为 `Material` 对象（UsdPreviewSurface 参数、贴图角色绑定与纹理列表）。
     *
     * @param prim 材质 prim。
     */
    private buildMaterialEntry(prim: UsdComposedPrim): MaterialEntry {
        let name = prim.name || "Material";
        if (this.model.materials[name]) {
            let suffix = 2;
            while (this.model.materials[`${name}_${suffix}`]) suffix++;
            name = `${name}_${suffix}`;
        }
        const material: Material = { name };
        (material as any).sourcePath = prim.path;
        const shaders: UsdComposedPrim[] = [];
        const collectShaders = 
            /**
             * 递归收集 prim 子树中的 Shader 节点。
             *
             * @param node 当前遍历的 prim。
             */
            (node: UsdComposedPrim): void => {
            if (node.typeName === "Shader" || node.properties["info:id"]) shaders.push(node);
            for (const child of node.children) collectShaders(child);
        };
        for (const child of prim.children) collectShaders(child);

        let surfaceShader: UsdComposedPrim | undefined;
        const surfaceConnections = prim.properties["outputs:surface"]?.connections;
        if (surfaceConnections && surfaceConnections.length > 0) {
            const path = surfaceConnections[0];
            const dot = path.lastIndexOf(".");
            const targetPath = dot > 0 ? path.slice(0, dot) : path;
            surfaceShader = this.findDescendantByLayerOrPath(prim, prim.path, targetPath);
        }
        if (!surfaceShader) {
            surfaceShader = shaders.find(shader => effectiveValue(shader, "info:id", this.time) === "UsdPreviewSurface")
                ?? shaders[0];
        }
        if (surfaceShader) {
            const infoId = effectiveValue(surfaceShader, "info:id", this.time);
            (material as any).sourcePath = `${prim.path}`;
            (material as any).shaderPrimPath = surfaceShader.path;
            (material as any).shaderId = infoId ?? surfaceShader.typeName ?? "";
            const graph = evaluateMaterialGraph(surfaceShader, prim, prim.path, {
                time: this.time,
                limitations: this.env.limitations,
                resolvePrim: 
                    /**
                     * 在材质子树中解析连接目标 prim。
                     *
                     * @param materialPrim 材质 prim。
                     * @param materialPath 材质 prim 的组合路径。
                     * @param targetPath 连接中的目标路径。
                     */
                    (materialPrim, materialPath, targetPath) =>
                    this.findDescendantByLayerOrPath(materialPrim, materialPath, targetPath),
                effective: 
                    /**
                     * 读取着色器属性在构建时间下的有效值。
                     *
                     * @param shaderPrim 着色器 prim。
                     * @param propName 属性名。
                     */
                    (shaderPrim, propName) => effectiveValue(shaderPrim, propName, this.time),
                sampleTexture: 
                    /**
                     * 为材质图求值提供像素采样。
                     *
                     * @param node 纹理节点 prim。
                     * @param outputName 请求的输出名。
                     * @param options 采样选项。
                     */
                    (node, outputName, options) => this.sampleTextureNode(node, outputName, options)
            });
            (material as any).shaderGraphNodes = graph.evaluatedNodes;
            const readInput = 
                /**
                 * 读取材质输入：优先使用图求值结果，否则回退到着色器属性的有效值。
                 *
                 * @param inputName 输入属性名。
                 */
                (inputName: string): any => {
                if (Object.prototype.hasOwnProperty.call(graph.values, inputName)) {
                    return graph.values[inputName];
                }
                return effectiveValue(surfaceShader!, inputName, this.time);
            };
            const isTextureObject = 
                /**
                 * 判断值是否为未解析的纹理绑定对象。
                 *
                 * @param value 要检查的值。
                 */
                (value: any): boolean =>
                !!value && typeof value === "object" && (value as any).__texture === true;
            const diffuseColor = readInput("inputs:diffuseColor");
            if (Array.isArray(diffuseColor) && !isTextureObject(diffuseColor)) {
                const rgb = normalizeVec3(diffuseColor, `${surfaceShader.path}.inputs:diffuseColor`);
                material.diffuse = new Vector3(rgb[0], rgb[1], rgb[2]);
            } else {
                material.diffuse = new Vector3(0.18, 0.18, 0.18);
            }
            const specularColor = readInput("inputs:specularColor");
            if (Array.isArray(specularColor) && !isTextureObject(specularColor)) {
                const rgb = normalizeVec3(specularColor, `${surfaceShader.path}.inputs:specularColor`);
                material.specular = new Vector3(rgb[0], rgb[1], rgb[2]);
            }
            const emissiveColor = readInput("inputs:emissiveColor");
            if (Array.isArray(emissiveColor) && !isTextureObject(emissiveColor)) {
                const rgb = normalizeVec3(emissiveColor, `${surfaceShader.path}.inputs:emissiveColor`);
                material.emissive = new Vector3(rgb[0], rgb[1], rgb[2]);
            }
            const sheenColor = readInput("inputs:sheenColor");
            if (Array.isArray(sheenColor) && !isTextureObject(sheenColor)) {
                const rgb = normalizeVec3(sheenColor, `${surfaceShader.path}.inputs:sheenColor`);
                (material as any).sheenColor = new Vector3(rgb[0], rgb[1], rgb[2]);
            }
            for (const [inputName, field] of [
                ["inputs:roughness", "roughness"],
                ["inputs:metallic", "metallic"],
                ["inputs:opacity", "opacity"],
                ["inputs:clearcoat", "clearcoat"],
                ["inputs:clearcoatRoughness", "clearcoatRoughness"],
                ["inputs:specularExponent", "specularExponent"],
                ["inputs:sheenRoughness", "sheenRoughness"],
                ["inputs:opacityThreshold", "opacityThreshold"],
                ["inputs:anisotropy", "anisotropy"],
                ["inputs:anisotropyRotation", "anisotropyRotation"],
                ["inputs:displacement", "displacement"],
                ["inputs:occlusion", "occlusion"]
            ] as const) {
                const v = readInput(inputName);
                if (typeof v === "number" && Number.isFinite(v)) (material as any)[field] = v;
                else if (Array.isArray(v) && v.length > 0 && typeof v[0] === "number") (material as any)[field] = v[0];
            }
            const ior = readInput("inputs:ior");
            if (typeof ior === "number" && Number.isFinite(ior)) (material as any).ior = ior;
            const specWorkflow = readInput("inputs:useSpecularWorkflow");
            if (specWorkflow !== undefined) (material as any).useSpecularWorkflow = normalizeBool(specWorkflow, false);
            const normalVector = readInput("inputs:normal");
            if (Array.isArray(normalVector) && !isTextureObject(normalVector) &&
                !graph.texturesByInput.has("inputs:normal")) {
                const rgb = normalizeVec3(normalVector, `${surfaceShader.path}.inputs:normal`);
                (material as any).normal = new Vector3(rgb[0], rgb[1], rgb[2]);
            }

            const textures: TextureMap[] = [];
            for (const { input, mapField, role } of ROLE_MAP) {
                const bindings = graph.texturesByInput.get(input);
                const binding = bindings?.[0];
                if (!binding) continue;
                const rawFile = effectiveValue(binding.texturePrim, "inputs:file", this.time);
                if (typeof rawFile !== "string" || !rawFile) {
                    this.env.limitations.push(
                        `纹理节点 ${binding.texturePrim.path} 的 inputs:file 不是静态 asset，无法解析 ${input}`
                    );
                    continue;
                }
                const options = binding.textureOptions;
                const map = rawFile.includes("<UDIM>")
                    ? this.makeUdimTextureMap(
                        rawFile,
                        binding.texturePrim,
                        role,
                        binding.texturePrim,
                        { ...(effectiveValue(binding.texturePrim, "inputs:wrapS", this.time) ? { wrapS: effectiveValue(binding.texturePrim, "inputs:wrapS", this.time) } : {}),
                          ...(effectiveValue(binding.texturePrim, "inputs:wrapT", this.time) ? { wrapT: effectiveValue(binding.texturePrim, "inputs:wrapT", this.time) } : {}),
                          ...(effectiveValue(binding.texturePrim, "inputs:sourceColorSpace", this.time) ? { sourceColorSpace: effectiveValue(binding.texturePrim, "inputs:sourceColorSpace", this.time) } : {}),
                          ...(options.scale ? { scale: options.scale } : {}),
                          ...(options.bias ? { bias: options.bias } : {}),
                          ...(options.fallback ? { fallback: options.fallback } : {}),
                          ...(options.transform ? { transform: options.transform } : {}) }
                    )
                    : this.makeTextureMap(rawFile, binding.texturePrim, role, binding.texturePrim);
                if (!map) continue;
                if (typeof options.wrapS === "string") (map.options as any).wrapModeU = options.wrapS;
                if (typeof options.wrapT === "string") (map.options as any).wrapModeV = options.wrapT;
                if (typeof options.sourceColorSpace === "string") map.options!.colorspace = options.sourceColorSpace;
                if (Array.isArray(options.scale)) (map.options as any).scale = options.scale;
                if (Array.isArray(options.bias)) (map.options as any).bias = options.bias;
                if (Array.isArray(options.fallback)) (map.options as any).fallback = options.fallback;
                if (Array.isArray(options.st)) (map.options as any).st = options.st;
                if (options.transform) {
                    const transform = options.transform;
                    (map.options as any).uvTransform = transform;
                    if (Array.isArray(transform.translation)) map.translation = transform.translation;
                    if (Array.isArray(transform.scaling)) map.scaling = transform.scaling;
                    if (typeof transform.rotation === "number") map.rotation = [0, 0, transform.rotation];
                    if (typeof transform.uvSet === "string") map.uvSet = transform.uvSet;
                }
                (material as any)[mapField] = map;
                textures.push(map);
            }
            if (textures.length > 0) material.textures = textures;
        } else {
            this.env.limitations.push(`Material ${prim.path} 未找到 surface shader，仅保留名称`);
        }
        Object.defineProperty(this.model.materials, name, {
            value: material,
            enumerable: true,
            configurable: true,
            writable: true
        });
        return {
            path: prim.path,
            layerPath: prim.layerPath,
            sourceKey: prim.sourceKey,
            material,
            prim
        };
    }

    /**
     * 按组合路径、图层内路径或后缀查找材质条目；同源候选优先选择 prim 路径前缀最长的一项。
     *
     * @param target 目标材质路径。
     * @param prim 发起绑定的 prim（用于前缀匹配）。
     */
    private findMaterialEntry(target: string, prim: UsdComposedPrim): MaterialEntry | undefined {
        const direct = this.materialByPath.get(target);
        if (direct) return direct;
        const byLayer = this.materialByLayerPath.get(target);
        if (byLayer && byLayer.length > 0) {
            const sameSource = byLayer.filter(entry => entry.sourceKey === prim.sourceKey);
            const candidates = sameSource.length > 0 ? sameSource : byLayer;
            // 优先选择与引用网格共享最长 prim 路径前缀的
            // 材质实例（让不同的引用实例保留在各自
            // 重映射后的材质条目上）。
            const prefixLen = 
                /**
                 * 计算两个 prim 路径的公共前缀段数。
                 *
                 * @param a 第一个路径。
                 * @param b 第二个路径。
                 */
                (a: string, b: string): number => {
                const as = a.split("/").filter(Boolean);
                const bs = b.split("/").filter(Boolean);
                let n = 0;
                while (n < as.length && n < bs.length && as[n] === bs[n]) n++;
                return n;
            };
            let best = candidates[0];
            let bestScore = prefixLen(best.path, prim.path);
            for (let i = 1; i < candidates.length; i++) {
                const score = prefixLen(candidates[i].path, prim.path);
                if (score > bestScore) { best = candidates[i]; bestScore = score; }
            }
            return best;
        }
        // 尝试相对于根/基础路径进行匹配。
        for (const [path, entry] of this.materialByPath) {
            if (path.endsWith(target)) return entry;
        }
        return undefined;
    }

    /**
     * 把图层内写入的 prim/属性路径重映射到当前舞台命名空间。
     *
     * @param context 当前组合 prim 上下文。
     * @param authored 原始写入路径。
     * @param sourceLayerPath 发起写入的图层内 prim 路径（可选）。
     */
    private remapAuthoredPath(context: UsdComposedPrim, authored: string, sourceLayerPath?: string): string {
        if (!authored) return authored;
        const dot = authored.lastIndexOf(".");
        const slash = authored.lastIndexOf("/");
        const hasProperty = dot > slash;
        const primPart = hasProperty ? authored.slice(0, dot) : authored;
        const suffix = hasProperty ? authored.slice(dot) : "";
        if (this.composedByPath.has(primPart)) return authored;
        if (!primPart.startsWith("/")) {
            const candidate = primPart.startsWith(".")
                ? context.path + primPart.slice(1)
                : `${context.path}/${primPart}`;
            return candidate + suffix;
        }
        const layerPath = sourceLayerPath ?? context.layerPath;
        if (!layerPath) return authored;
        const ctxLayerSegs = layerPath.split("/").filter(Boolean);
        const authSegs = primPart.split("/").filter(Boolean);
        let common = 0;
        while (common < ctxLayerSegs.length && common < authSegs.length &&
            ctxLayerSegs[common] === authSegs[common]) common++;
        if (common === 0) return authored;
        const ctxStageSegs = context.path.split("/").filter(Boolean);
        const stagePrefixLen = ctxStageSegs.length - (ctxLayerSegs.length - common);
        if (stagePrefixLen < 0) return authored;
        const mapped = "/" + [...ctxStageSegs.slice(0, stagePrefixLen), ...authSegs.slice(common)].join("/");
        return mapped + suffix;
    }

    /**
     * 判断 prim 路径是否属于指定的 CollectionAPI 集合（支持 includes/excludes、expand 规则与 membershipExpression）。
     *
     * @param collectionPath 集合属性路径（例如 `/Root.collection:materialBind:all`）。
     * @param primPath 要测试的 prim 路径。
     * @param depth 当前 membershipExpression 引用嵌套深度（默认 0）。
     */
    private collectionIncludes(collectionPath: string, primPath: string, depth = 0): boolean {
        if (depth > 16) {
            this.env.limitations.push(`collection membershipExpression 引用嵌套超过 16 层（${collectionPath}）`);
            return false;
        }
        const dot = collectionPath.lastIndexOf(".");
        const slash = collectionPath.lastIndexOf("/");
        if (dot <= slash) {
            this.env.limitations.push(`collection 路径 "${collectionPath}" 缺少属性段，已忽略该绑定`);
            return false;
        }
        const ownerPath = collectionPath.slice(0, dot);
        const collectionProp = collectionPath.slice(dot + 1);
        const owner = this.composedByPath.get(ownerPath);
        if (!owner) {
            this.env.limitations.push(`collection "${collectionPath}" 的所属 prim "${ownerPath}" 未找到`);
            return false;
        }
        const includesName = `${collectionProp}:includes`;
        const excludesName = `${collectionProp}:excludes`;
        const expansionName = `${collectionProp}:expansionRule`;
        const expressionName = `${collectionProp}:membershipExpression`;
        const includeRootName = `${collectionProp}:includeRoot`;
        const modeName = `${collectionProp}:mode`;
        const includesProp = owner.properties[includesName];
        const excludesProp = owner.properties[excludesName];
        const includes = (includesProp
            ? relationshipTargets(effectiveValue(owner, includesName, this.time))
            : []).map(authored => this.remapAuthoredPath(owner, authored, includesProp?.sourcePrimPath));
        const excludes = (excludesProp
            ? relationshipTargets(effectiveValue(owner, excludesName, this.time))
            : []).map(authored => this.remapAuthoredPath(owner, authored, excludesProp?.sourcePrimPath));
        const includeRootProp = owner.properties[includeRootName];
        const includeRoot = includeRootProp
            ? normalizeBool(effectiveValue(owner, includeRootName, this.time), false)
            : false;
        const expansionProp = owner.properties[expansionName];
        const rawRule = expansionProp ? effectiveValue(owner, expansionName, this.time) : undefined;
        let rule = typeof rawRule === "string" && rawRule ? rawRule : "expandPrims";
        if (rule === "expandOnlyIncluded") rule = "explicitOnly";
        if (!["explicitOnly", "expandPrims", "expandPrimsAndProperties"].includes(rule)) {
            this.env.limitations.push(`${owner.path}: 不支持的 collection 展开规则（expansionRule）"${rule}"，按 expandPrims 处理`);
            rule = "expandPrims";
        }
        const primPart = 
            /**
             * 去掉路径中的属性段，返回 prim 部分。
             *
             * @param path 原始路径。
             */
            (path: string): string => {
            const d = path.lastIndexOf(".");
            const s = path.lastIndexOf("/");
            return d > s ? path.slice(0, d) : path;
        };
        const matches = 
            /**
             * 按集合 expansionRule 判断目标路径是否位于根路径的展开范围内。
             *
             * @param rootPath 集合包含的根路径。
             * @param targetPath 要测试的目标路径。
             */
            (rootPath: string, targetPath: string): boolean => {
            const root = primPart(rootPath);
            if (rule === "explicitOnly") return targetPath === root;
            if (rule === "expandPrimsAndProperties") {
                return targetPath === root || targetPath.startsWith(root === "/" ? "/" : `${root}/`) ||
                    targetPath.startsWith(`${root}.`);
            }
            return targetPath === root || targetPath.startsWith(root.endsWith("/") ? root : `${root}/`);
        };
        const expressionProp = owner.properties[expressionName];
        const expression = expressionProp ? effectiveValue(owner, expressionName, this.time) : undefined;
        const modeProp = owner.properties[modeName];
        const mode = modeProp ? effectiveValue(owner, modeName, this.time) : undefined;
        const basicMembership = 
            /**
             * 按 includes/excludes/includeRoot/mode 与展开规则计算基础成员资格。
             *
             * @param targetPath 要测试的目标路径。
             */
            (targetPath: string): boolean => {
            let roots = includes.slice();
            if (includeRoot && rule !== "explicitOnly") roots.push("/");
            let included = roots.some(root => matches(root, targetPath));
            if (typeof mode === "string" && mode.toLowerCase() === "exclude") included = !included;
            if (included && excludes.some(root => matches(root, targetPath))) included = false;
            return included;
        };
        const relationshipMode = includes.length > 0 || excludes.length > 0 || includeRoot;
        if (!relationshipMode && typeof expression === "string" && expression.trim()) {
            if (rule === "explicitOnly") return false;
            const isPropertyPath = primPath.lastIndexOf(".") > primPath.lastIndexOf("/");
            if (isPropertyPath && rule !== "expandPrimsAndProperties") return false;
            const ctx: PathExpressionContext = {
                anchorPath: ownerPath,
                limitation: 
                    /**
                     * 把 membershipExpression 的限制信息记录到所属 prim 的路径下。
                     *
                     * @param message 限制说明。
                     */
                    message => this.env.limitations.push(`${owner.path}: ${message}`),
                resolvePrim: 
                    /**
                     * 为路径表达式谓词求值解析 prim 事实信息。
                     *
                     * @param path 要解析的 prim 路径。
                     */
                    path => {
                    const prim = this.composedByPath.get(path);
                    if (!prim) return undefined;
                    return {
                        typeName: prim.typeName,
                        specifier: prim.specifier,
                        defined: prim.defined,
                        metadata: prim.metadata,
                        properties: prim.properties
                    };
                },
                resolveReference: 
                    /**
                     * 解析 membershipExpression 中的 `%path:name` 或 `%_` 集合引用并递归判断成员资格。
                     *
                     * @param ref 表达式引用节点。
                     * @param target 目标路径。
                     */
                    (ref, target) => {
                    if (ref.name === "_") {
                        return false;
                    }
                    let refOwnerPath = ref.path
                        ? (ref.path.startsWith("/")
                            ? this.remapAuthoredPath(owner, ref.path, expressionProp?.sourcePrimPath)
                            : `${ownerPath}/${ref.path.replace(/^\.\//, "")}`)
                        : ownerPath;
                    let refOwner = this.composedByPath.get(refOwnerPath);
                    if (!refOwner) {
                        this.env.limitations.push(
                            `${owner.path}: membershipExpression 引用 %${ref.path}:${ref.name} 的 prim 未找到`
                        );
                        return false;
                    }
                    const candidates = ref.name.startsWith("collection:")
                        ? [ref.name]
                        : [`collection:${ref.name}`, ref.name];
                    let refCollectionPath: string | undefined;
                    for (const candidate of candidates) {
                        if (refOwner.properties[`${candidate}:membershipExpression`] ||
                            refOwner.properties[`${candidate}:includes`] ||
                            refOwner.properties[`${candidate}:excludes`] ||
                            refOwner.properties[`${candidate}:includeRoot`]) {
                            refCollectionPath = `${refOwnerPath}.${candidate}`;
                            break;
                        }
                    }
                    if (!refCollectionPath) {
                        this.env.limitations.push(
                            `${owner.path}: membershipExpression 引用的 collection ${ref.path}:${ref.name} 未找到`
                        );
                        return false;
                    }
                    return this.collectionIncludes(refCollectionPath, target, depth + 1);
                }
            };
            try {
                let expressionText = expression;
                const layerPrefix = expressionProp?.sourcePrimPath ?? owner.layerPath;
                if (layerPrefix && layerPrefix !== owner.path) {
                    expressionText = rewritePathExpressionPrefix(expressionText, layerPrefix, owner.path);
                }
                return evaluatePathExpression(expressionText, primPath, ctx);
            } catch (error) {
                this.env.limitations.push(
                    `${owner.path}: membershipExpression 解析/求值失败（${error instanceof Error ? error.message : String(error)}）`
                );
                return false;
            }
        }
        return basicMembership(primPath);
    }

    /**
     * 沿祖先链解析 prim 生效的材质绑定（集合绑定优先于直接绑定，支持 strongerThanDescendants 与用途过滤）。
     *
     * @param prim 要解析绑定的 prim。
     */
    private resolveMaterial(prim: UsdComposedPrim): MaterialEntry | undefined {
        const requested = typeof this.options.materialPurpose === "string" && this.options.materialPurpose.length > 0
            ? this.options.materialPurpose
            : "allPurpose";
        const purposes = requested === "allPurpose" ? ["allPurpose"] : [requested, "allPurpose"];
        // 从该 prim 到根的祖先链。
        const chain: UsdComposedPrim[] = [];
        let path = prim.path;
        while (path) {
            const node = this.composedByPath.get(path);
            if (node) chain.push(node);
            if (path === "/") break;
            const slash = path.lastIndexOf("/");
            path = slash <= 0 ? "/" : path.slice(0, slash);
        }
        for (const purpose of purposes) {
            let bound: MaterialEntry | undefined;
            for (const node of chain) {
                let chosenAtPrim = false;
                // 1）基于集合的绑定：在同一 prim 上强于直接绑定；
                // 属性写入顺序使更早写入的集合绑定
                // 更强。
                for (const [propName, prop] of Object.entries(node.properties)) {
                    if (!prop.isRelationship) continue;
                    const parsed = parseCollectionBindingName(propName);
                    if (!parsed || parsed.purpose !== purpose) continue;
                    const targets = relationshipTargets(effectiveValue(node, propName, this.time));
                    if (targets.length < 2) {
                        this.env.limitations.push(
                            `${node.path}: collection 绑定 ${propName} 需要 [collectionPath, materialPath] 双目标，已忽略`
                        );
                        continue;
                    }
                    const collectionPath = this.remapAuthoredPath(node, targets[0], prop.sourcePrimPath);
                    const materialPath = this.remapAuthoredPath(node, targets[1], prop.sourcePrimPath);
                    const underBindingPrim = prim.path === node.path || prim.path.startsWith(`${node.path}/`);
                    if (!underBindingPrim) continue;
                    if (!this.collectionIncludes(collectionPath, prim.path)) continue;
                    const stronger = bindingIsStrongerThanDescendants(prop);
                    if (stronger || !bound) {
                        const entry = this.findMaterialEntry(materialPath, prim);
                        if (entry) {
                            bound = entry;
                            chosenAtPrim = true;
                            break;
                        }
                        this.env.limitations.push(`${node.path}: 材质绑定目标 ${materialPath} 未找到`);
                    }
                }
                if (chosenAtPrim) continue;
                // 2）直接绑定（作为该 prim 内的回退）。
                const directName = purpose === "allPurpose" ? "material:binding" : `material:binding:${purpose}`;
                const directProp = node.properties[directName];
                if (directProp?.isRelationship) {
                    const stronger = bindingIsStrongerThanDescendants(directProp);
                    if (stronger || !bound) {
                        const targets = relationshipTargets(effectiveValue(node, directName, this.time));
                        if (targets.length > 0) {
                            const entry = this.findMaterialEntry(
                                this.remapAuthoredPath(node, targets[0], directProp.sourcePrimPath),
                                prim
                            );
                            if (entry) bound = entry;
                            else this.env.limitations.push(`${node.path}: 材质绑定目标 ${targets[0]} 未找到`);
                        }
                    }
                }
            }
            if (bound) return bound;
        }
        return undefined;
    }

    /**
     * 为 displayColor 创建或复用按颜色键缓存的 `displayColor_N` 材质，并返回材质名。
     *
     * @param r 红色分量。
     * @param g 绿色分量。
     * @param b 蓝色分量。
     * @param alpha 不透明度（alpha）。
     */
    private ensureDisplayMaterial(r: number, g: number, b: number, alpha: number): string {
        const rr = Math.round(r * 10000) / 10000;
        const gg = Math.round(g * 10000) / 10000;
        const bb = Math.round(b * 10000) / 10000;
        const aa = Math.round(alpha * 10000) / 10000;
        const key = `${rr},${gg},${bb},${aa}`;
        const existing = this.displayMaterialNames.get(key);
        if (existing) return existing;
        let name = `displayColor_${this.displayMaterialNames.size + 1}`;
        while (this.model.materials[name]) name += "_";
        const material: Material = {
            name,
            diffuse: new Vector3(rr, gg, bb),
            opacity: aa
        };
        (material as any).source = "primvars:displayColor";
        Object.defineProperty(this.model.materials, name, {
            value: material,
            enumerable: true,
            configurable: true,
            writable: true
        });
        this.displayMaterialNames.set(key, name);
        return name;
    }

    /**
     * 为场景几何选择 primvar：处于 PointInstancer 实例中时，优先读取实例器上的逐实例 primvar。
     *
     * @param prim 组合 prim。
     * @param propName primvar 属性名。
     * @param time 可选时间码。
     * @param fallbackInterpolation 回退插值方式。
     */
    private selectScenePrimvar(
        prim: UsdComposedPrim,
        propName: string,
        time: number | undefined,
        fallbackInterpolation: string
    ): PrimvarSelection | undefined {
        const override = this.instanceOverride;
        if (override) {
            const instancer = override.instancer;
            const candidates = propName.startsWith("primvars:") ? [propName] : [`primvars:${propName}`, propName];
            for (const candidate of candidates) {
                const prop = instancer.properties[candidate];
                const indicesProp = instancer.properties[`${candidate}:indices`];
                if (!prop && !indicesProp) continue;
                let selection: PrimvarSelection | undefined;
                if (prop) {
                    const raw = effectiveValue(instancer, candidate, this.time);
                    if (!Array.isArray(raw)) continue;
                    let instanceIndex = override.index;
                    if (indicesProp) {
                        const rawIndices = effectiveValue(instancer, `${candidate}:indices`, this.time);
                        const indices = intArray(rawIndices, `${instancer.path}.${candidate}:indices`);
                        const selected = indices[instanceIndex];
                        if (selected === undefined) continue;
                        instanceIndex = selected;
                    } else {
                        const positionsRaw = effectiveValue(instancer, "positions", this.time);
                        const instanceCount = Array.isArray(positionsRaw) ? positionsRaw.length : -1;
                        if (raw.length !== instanceCount && raw.length !== 1) {
                            const activeRaw = effectiveValue(instancer, "indices", this.time);
                            if (!Array.isArray(activeRaw) && raw.length <= instanceIndex) continue;
                        }
                        if (raw.length === 1) instanceIndex = 0;
                    }
                    if (instanceIndex < 0 || instanceIndex >= raw.length) continue;
                    const value = raw[instanceIndex];
                    selection = {
                        prop,
                        interpolation: "constant",
                        values: [value]
                    };
                }
                if (selection) return selection;
            }
        }
        return selectPrimvar(prim, propName, time, fallbackInterpolation);
    }

    /**
     * 从组合 prim 或过程化几何提取三角/多边形网格（含 UV、法线、颜色、材质、细分与有效性校验）。
     *
     * @param prim 组合 prim。
     * @param primitive 可选的过程化几何（来自隐式 Gprim、曲线等）。
     * @param authoredPrimvars 是否读取写入的 primvar（默认 true）。
     */
    private extractMesh(prim: UsdComposedPrim, primitive?: PrimitiveGeometry, authoredPrimvars = true): Mesh {
        const context = prim.path;
        const pointsRaw = primitive ? primitive.points : effectiveValue(prim, "points", this.time);
        if (!Array.isArray(pointsRaw)) fail(context, primitive ? `${prim.typeName} 缺少 points` : "Mesh 缺少 points 数组");
        if (pointsRaw.length > MAX_FACE_VERTICES) fail(context, `Mesh 顶点数 ${pointsRaw.length} 超过上限`);
        const points = vec3List(pointsRaw, `${context}.points`);
        const pointCount = points.length;
        if (pointCount === 0) fail(context, "Mesh points 为空");

        const countsRaw = primitive ? primitive.faceVertexCounts : effectiveValue(prim, "faceVertexCounts", this.time);
        const indicesRaw = primitive ? primitive.faceVertexIndices : effectiveValue(prim, "faceVertexIndices", this.time);
        if (!Array.isArray(countsRaw) || !Array.isArray(indicesRaw)) {
            fail(context, "Mesh 缺少 faceVertexCounts 或 faceVertexIndices");
        }
        if (countsRaw.length > MAX_FACES) fail(context, `Mesh 面数 ${countsRaw.length} 超过上限 ${MAX_FACES}`);
        if (indicesRaw.length > MAX_FACE_VERTICES) fail(context, `Mesh 面角数 ${indicesRaw.length} 超过上限 ${MAX_FACE_VERTICES}`);
        const counts = intArray(countsRaw, `${context}.faceVertexCounts`);
        const indices = intArray(indicesRaw, `${context}.faceVertexIndices`);
        if (counts.length === 0) fail(context, "Mesh 面数为 0");
        let cornerCount = 0;
        for (let i = 0; i < counts.length; i++) {
            if (counts[i] < 3) fail(`${context}.faceVertexCounts[${i}]`, `多边形至少需要 3 个顶点，实际 ${counts[i]}`);
            cornerCount += counts[i];
            if (cornerCount > MAX_FACE_VERTICES) fail(context, `Mesh 面角数超过上限 ${MAX_FACE_VERTICES}`);
        }
        if (cornerCount !== indices.length) {
            fail(context, `faceVertexCounts 总和 ${cornerCount} 与 faceVertexIndices 长度 ${indices.length} 不一致`);
        }
        for (let i = 0; i < indices.length; i++) {
            if (indices[i] < 0 || indices[i] >= pointCount) {
                fail(`${context}.faceVertexIndices[${i}]`, `顶点索引 ${indices[i]} 越界（顶点数 ${pointCount}）`);
            }
        }

        const orientationRaw = effectiveValue(prim, "orientation", this.time);
        const orientation = typeof orientationRaw === "string" ? orientationRaw : "rightHanded";
        if (orientation !== "rightHanded" && orientation !== "leftHanded") {
            fail(context, `不支持的朝向设置（orientation）"${orientation}"`);
        }
        const leftHanded = orientation === "leftHanded";

        const builder = new MeshBuilder();
        for (const p of points) builder.addVertex(p[0], p[1], p[2], 1);

        // UV 选择（写入的 primvar 优先；过程化 Gprim 回退到
        // 其生成的逐角点 UV）。
        let uvSelection = authoredPrimvars ? this.selectScenePrimvar(prim, "primvars:st", this.time, "faceVarying") : undefined;
        if (!uvSelection && authoredPrimvars) uvSelection = this.selectScenePrimvar(prim, "primvars:UVMap", this.time, "faceVarying");
        if (!uvSelection && authoredPrimvars) {
            for (const name of Object.keys(prim.properties)) {
                if (!name.startsWith("primvars:") || name.endsWith(":indices")) continue;
                if (name === "primvars:displayColor" || name === "primvars:displayOpacity" || name === "primvars:normals") continue;
                const prop = prim.properties[name];
                if (/texCoord|float2|double2|half2/i.test(prop.typeName)) {
                    uvSelection = this.selectScenePrimvar(prim, name, this.time, "faceVarying");
                    break;
                }
            }
        }
        const useGeneratedUV = !uvSelection && !!primitive?.cornerUVs;

        // 法线选择。
        let normalSelection = authoredPrimvars ? this.selectScenePrimvar(prim, "normals", this.time, "vertex") : undefined;
        if (!normalSelection && authoredPrimvars) normalSelection = this.selectScenePrimvar(prim, "primvars:normals", this.time, "vertex");
        const useGeneratedNormals = !normalSelection && !!primitive?.cornerNormals;

        // 颜色选择。
        const colorSelection = authoredPrimvars ? this.selectScenePrimvar(prim, "primvars:displayColor", this.time, "constant") : undefined;
        const opacitySelection = authoredPrimvars ? this.selectScenePrimvar(prim, "primvars:displayOpacity", this.time, "constant") : undefined;

        // 常规 primvar 路径（无过程化 cornerUVs/cornerNormals）可按面即时发射：
        // 不再保存四组“每面数组的外层数组”，无 authored normals 时直接生成 Newell 法线。
        // 过程化 corner 属性可能残缺，其错误优先级仍由下方收集路径统一保证。
        const canStream = !useGeneratedUV && !useGeneratedNormals;
        const uvIndicesPerFace: number[][] | undefined = canStream ? undefined : [];
        const normalIndicesPerFace: number[][] | undefined = canStream ? undefined : [];
        const colorIndicesPerFace: number[][] | undefined = canStream ? undefined : [];
        const pointIndicesPerFace: number[][] | undefined = canStream ? undefined : [];
        const faceColorRows: Array<Array<[number, number, number, number]>> = [];
        const hasColorOutput = colorSelection !== undefined || opacitySelection !== undefined;
        let hasAnyNormal = false;

        let cursor = 0;
        for (let faceIndex = 0; faceIndex < counts.length; faceIndex++) {
            const count = counts[faceIndex];
            const start = cursor;
            cursor += count;
            const vIdx: number[] = [];
            const uvIdx: number[] = [];
            const nIdx: number[] = [];
            const cIdx: number[] = [];
            const rowColors: Array<[number, number, number, number]> | undefined = hasColorOutput ? [] : undefined;
            for (let k = 0; k < count; k++) {
                const corner = start + k;
                const pIdx = indices[corner];
                vIdx.push(pIdx);
                if (uvSelection) {
                    const valueIdx = primvarElementIndex(uvSelection, pIdx, faceIndex, corner, pointCount, counts.length, cornerCount, `${context}.${uvSelection.prop.name}`);
                    const [u, v] = normalizeVec2(readSub(uvSelection.values, valueIdx, `${context}.${uvSelection.prop.name}`), `${context}.${uvSelection.prop.name}[${valueIdx}]`);
                    uvIdx.push(builder.addUV(u, v));
                } else if (useGeneratedUV && primitive?.cornerUVs?.[corner]) {
                    const uv = primitive.cornerUVs[corner];
                    uvIdx.push(builder.addUV(uv[0], uv[1]));
                }
                if (normalSelection) {
                    const valueIdx = primvarElementIndex(normalSelection, pIdx, faceIndex, corner, pointCount, counts.length, cornerCount, `${context}.${normalSelection.prop.name}`);
                    const [nx, ny, nz] = normalizeVec3(readSub(normalSelection.values, valueIdx, `${context}.${normalSelection.prop.name}`), `${context}.${normalSelection.prop.name}[${valueIdx}]`);
                    nIdx.push(builder.addNormal(nx, ny, nz));
                    hasAnyNormal = true;
                } else if (useGeneratedNormals && primitive?.cornerNormals?.[corner]) {
                    const n = primitive.cornerNormals[corner];
                    nIdx.push(builder.addNormal(n[0], n[1], n[2]));
                    hasAnyNormal = true;
                }
                if (colorSelection) {
                    const valueIdx = primvarElementIndex(colorSelection, pIdx, faceIndex, corner, pointCount, counts.length, cornerCount, `${context}.${colorSelection.prop.name}`);
                    const color = normalizeVec3(readSub(colorSelection.values, valueIdx, `${context}.${colorSelection.prop.name}`), `${context}.${colorSelection.prop.name}[${valueIdx}]`);
                    let alpha = 1;
                    if (opacitySelection) {
                        const oIdx = primvarElementIndex(opacitySelection, pIdx, faceIndex, corner, pointCount, counts.length, cornerCount, `${context}.${opacitySelection.prop.name}`);
                        const rawOpacity = readSub(opacitySelection.values, oIdx, `${context}.${opacitySelection.prop.name}`);
                        alpha = Array.isArray(rawOpacity) ? normalizeNumber(rawOpacity[0], `${context}.displayOpacity`) : normalizeNumber(rawOpacity, `${context}.displayOpacity`);
                    }
                    cIdx.push(builder.addColor(color[0], color[1], color[2], alpha));
                    rowColors!.push([color[0], color[1], color[2], alpha]);
                } else if (opacitySelection) {
                    const oIdx = primvarElementIndex(opacitySelection, pIdx, faceIndex, corner, pointCount, counts.length, cornerCount, `${context}.displayOpacity`);
                    const rawOpacity = readSub(opacitySelection.values, oIdx, `${context}.displayOpacity`);
                    const alpha = Array.isArray(rawOpacity) ? normalizeNumber(rawOpacity[0], `${context}.displayOpacity`) : normalizeNumber(rawOpacity, `${context}.displayOpacity`);
                    cIdx.push(builder.addColor(1, 1, 1, alpha));
                    rowColors!.push([1, 1, 1, alpha]);
                }
            }
            if (leftHanded) {
                vIdx.reverse();
                uvIdx.reverse();
                nIdx.reverse();
                cIdx.reverse();
                rowColors?.reverse();
            }
            if (canStream) {
                if (!normalSelection) {
                    // canStream 已排除 useGeneratedNormals，此时每个面都需要生成法线；
                    // 直接填入当前面的索引槽，不再创建长度为 count 的新数组。
                    const n = newellNormal(vIdx, points);
                    const normalIndex = builder.addNormal(n[0], n[1], n[2]);
                    for (let k = 0; k < vIdx.length; k++) nIdx.push(normalIndex);
                }
                if (rowColors) faceColorRows.push(rowColors);
                const options = {
                    uvs: uvSelection ? uvIdx : undefined,
                    normals: nIdx,
                    colors: colorSelection || opacitySelection ? cIdx : undefined
                };
                if (count === 3) {
                    builder.addTriangle(vIdx[0], vIdx[1], vIdx[2], options);
                } else {
                    builder.addFace(vIdx, options);
                }
            } else {
                pointIndicesPerFace!.push(vIdx);
                uvIndicesPerFace!.push(uvIdx);
                normalIndicesPerFace!.push(nIdx);
                colorIndicesPerFace!.push(cIdx);
                if (rowColors) faceColorRows.push(rowColors);
            }
        }

        if (!canStream) {
            if (!hasAnyNormal) {
                for (let faceIndex = 0; faceIndex < pointIndicesPerFace!.length; faceIndex++) {
                    const vIdx = pointIndicesPerFace![faceIndex];
                    const n = newellNormal(vIdx, points);
                    const normalIndex = builder.addNormal(n[0], n[1], n[2]);
                    normalIndicesPerFace![faceIndex] = new Array(vIdx.length).fill(normalIndex);
                }
                hasAnyNormal = true;
            }

            for (let faceIndex = 0; faceIndex < pointIndicesPerFace!.length; faceIndex++) {
                const vIdx = pointIndicesPerFace![faceIndex];
                builder.addFace(vIdx, {
                    uvs: uvSelection || useGeneratedUV ? uvIndicesPerFace![faceIndex] : undefined,
                    normals: normalIndicesPerFace![faceIndex],
                    colors: colorSelection || opacitySelection ? colorIndicesPerFace![faceIndex] : undefined
                });
            }
        }
        let mesh = builder.build(prim.name, GeometryType.Mesh);
        const bound = this.resolveMaterial(prim);
        if (!bound && (colorSelection || opacitySelection)) {
            for (let faceIndex = 0; faceIndex < mesh.faces.length; faceIndex++) {
                const color = faceColorRows[faceIndex]?.[0] ?? [1, 1, 1, 1];
                const matName = this.ensureDisplayMaterial(color[0], color[1], color[2], color[3]);
                mesh.faces[faceIndex].material = matName;
            }
        }

        const subdivisionRaw = primitive ? "none" : effectiveValue(prim, "subdivisionScheme", this.time);
        const subdivisionScheme = typeof subdivisionRaw === "string" && subdivisionRaw ? subdivisionRaw : "catmullClark";
        let subdivisionApplied = subdivisionScheme === "none" || subdivisionScheme === "polygonal";
        const subdivisionLevel = Math.max(0, Math.min(4, Math.trunc(this.options.subdivisionLevel ?? 1)));
        if (!subdivisionApplied) {
            if (subdivisionLevel === 0) {
                subdivisionApplied = true;
            } else {
                const creaseSharpness = new Map<string, number>();
                const cornerSharpness = new Map<number, number>();
                const creaseIdxRaw = effectiveValue(prim, "creaseIndices", this.time);
                const creaseSharpRaw = effectiveValue(prim, "creaseSharpnesses", this.time);
                if (Array.isArray(creaseIdxRaw) && creaseIdxRaw.length >= 2) {
                    const idx = intArray(creaseIdxRaw, `${context}.creaseIndices`);
                    const sharp = Array.isArray(creaseSharpRaw)
                        ? floatArray(creaseSharpRaw, `${context}.creaseSharpnesses`)
                        : (typeof creaseSharpRaw === "number" ? [creaseSharpRaw] : []);
                    for (let i = 0; i + 1 < idx.length; i += 2) {
                        const a = idx[i], b = idx[i + 1];
                        if (a < 0 || a >= pointCount || b < 0 || b >= pointCount) {
                            fail(`${context}.creaseIndices[${i}]`, "折痕顶点索引越界");
                        }
                        const key = a < b ? `${a},${b}` : `${b},${a}`;
                        creaseSharpness.set(key, sharp[Math.floor(i / 2)] ?? 1);
                    }
                }
                const cornerIdxRaw = effectiveValue(prim, "cornerIndices", this.time);
                const cornerSharpRaw = effectiveValue(prim, "cornerSharpnesses", this.time);
                if (Array.isArray(cornerIdxRaw) && cornerIdxRaw.length > 0) {
                    const idx = intArray(cornerIdxRaw, `${context}.cornerIndices`);
                    const sharp = Array.isArray(cornerSharpRaw)
                        ? floatArray(cornerSharpRaw, `${context}.cornerSharpnesses`)
                        : (typeof cornerSharpRaw === "number" ? [cornerSharpRaw] : []);
                    for (let i = 0; i < idx.length; i++) {
                        if (idx[i] < 0 || idx[i] >= pointCount) fail(`${context}.cornerIndices[${i}]`, "折角顶点索引越界");
                        cornerSharpness.set(idx[i], sharp[i] ?? 1);
                    }
                }
                (mesh as any).__subdivisionRecomputeNormals = normalSelection
                    ? "none"
                    : (/^(?:catmullclark|loop)$/i.test(subdivisionScheme) ? "smooth" : "flat");
                const result = subdivideMesh(mesh, subdivisionScheme, {
                    level: subdivisionLevel,
                    creaseSharpness,
                    cornerSharpness,
                    interpolateBoundary: (() => {
                        const raw = effectiveValue(prim, "interpolateBoundary", this.time);
                        return raw === "none" || raw === "edgeAndCorner" || raw === "edgeOnly"
                            ? raw
                            : "edgeOnly";
                    })(),
                    maxFaces: MAX_FACES,
                    maxVertices: MAX_FACE_VERTICES,
                    limitations: this.env.limitations
                });
                if (result.applied) {
                    mesh = result.mesh;
                    subdivisionApplied = true;
                } else {
                    this.subdivisionFallbackPaths.push(`${prim.path} (${subdivisionScheme}): ${result.limitation ?? "未执行"}`);
                    subdivisionApplied = false;
                }
            }
        }

        assertMeshFinite(mesh, context);
        (mesh as any).primPath = prim.path;
        (mesh as any).doubleSided = normalizeBool(effectiveValue(prim, "doubleSided", this.time), false);
        (mesh as any).orientation = orientation;
        (mesh as any).subdivisionScheme = subdivisionScheme;
        (mesh as any).subdivisionApplied = subdivisionApplied;
        (mesh as any).subdivisionLevel = subdivisionLevel;
        if (primitive) (mesh as any).primitiveType = prim.typeName;
        const extentRaw = effectiveValue(prim, "extent", this.time);
        if (Array.isArray(extentRaw) && extentRaw.length >= 2) {
            const lo = normalizeVec3(extentRaw[0], `${context}.extent[0]`);
            const hi = normalizeVec3(extentRaw[1], `${context}.extent[1]`);
            (mesh as any).extent = [lo, hi];
        } else if (primitive) {
            (mesh as any).extent = computeMeshExtent(mesh);
        }
        if (bound) {
            for (const face of mesh.faces) face.material = bound.material.name;
        } else if (colorSelection || opacitySelection) {
            this.env.limitations.push(`${prim.path}: 无材质绑定，使用 primvars:displayColor 生成 mesh.colors 与 displayColor_N 材质`);
        }
        let finalFaceCount = 0;
        let finalCornerCount = 0;
        for (const face of mesh.faces) {
            finalFaceCount++;
            finalCornerCount += face.vertexIndices.length;
        }
        this.meshMetadata.push({
            path: prim.path,
            name: prim.name,
            pointCount: mesh.vertices.length / 4,
            faceCount: finalFaceCount,
            cornerCount: finalCornerCount,
            normals: normalSelection
                ? (subdivisionScheme !== "none" && subdivisionScheme !== "polygonal" && subdivisionApplied
                    ? "subdivided-interpolated" : "authored")
                : useGeneratedNormals ? "primitive-generated"
                : (subdivisionScheme !== "none" && subdivisionScheme !== "polygonal" && subdivisionApplied
                    ? "subdivided-generated-smooth" : "generated-flat"),
            uvSet: uvSelection?.prop.name ?? (useGeneratedUV ? "generated" : undefined),
            uvInterpolation: uvSelection?.interpolation,
            normalInterpolation: normalSelection?.interpolation,
            hasDisplayColor: !!colorSelection,
            subdivisionScheme,
            subdivisionApplied,
            subdivisionLevel,
            ...(primitive ? { primitiveType: prim.typeName } : {}),
            doubleSided: (mesh as any).doubleSided,
            orientation,
            sourceLayer: prim.sourceKey,
            layerPath: prim.layerPath
        });
        if (this.instanceOverride) {
            const inst = this.instanceOverride.instancer;
            const overrides: Record<string, any> = {};
            for (const key of Object.keys(inst.properties)) {
                if (!key.startsWith("primvars:") || key.endsWith(":indices")) continue;
                const raw = effectiveValue(inst, key, this.time);
                if (!Array.isArray(raw)) continue;
                let idx = this.instanceOverride.index;
                const indicesKey = `${key}:indices`;
                if (inst.properties[indicesKey]) {
                    const indices = intArray(effectiveValue(inst, indicesKey, this.time), `${inst.path}.${indicesKey}`);
                    idx = indices[idx];
                } else if (raw.length === 1) {
                    idx = 0;
                }
                if (idx >= 0 && idx < raw.length) overrides[key] = raw[idx];
            }
            (mesh as any).instancePrimvars = overrides;
        }
        return mesh;
    }

    /**
     * 提取曲线 prim 为线网格，或在启用 `curvesAsTubes` 时生成三角化圆管网格。
     *
     * @param prim 组合 prim。
     * @param typeName 曲线 prim 类型名。
     */
    private extractCurvePrim(prim: UsdComposedPrim, typeName: string): Mesh {
        const context = prim.path;
        const read = 
            /**
             * 读取 prim 属性在当前时间下的有效值。
             *
             * @param name 属性名。
             */
            (name: string): any => effectiveValue(prim, name, this.time);
        const curves: CurveGeometry = buildCurveGeometry(typeName, read, context, {
            curveTessellation: this.options.curveTessellation
        });
        if (this.options.curvesAsTubes) {
            const tube = buildCurveTubeGeometry(curves, 8);
            const mesh = this.extractMesh(prim, tube, false);
            (mesh as any).primitiveType = typeName;
            (mesh as any).curveCount = curves.polylines.length;
            (mesh as any).curveWidths = curves.widths.slice();
            const meta = this.meshMetadata[this.meshMetadata.length - 1];
            if (meta) {
                meta.primitiveType = typeName;
                meta.curveCount = curves.polylines.length;
                meta.curvesAsTubes = true;
            }
            return mesh;
        }
        const builder = new MeshBuilder();
        for (const p of curves.points) builder.addVertex(p[0], p[1], p[2], 1);
        for (const line of curves.polylines) builder.addLine(line);
        const stSelection = this.selectScenePrimvar(prim, "primvars:st", this.time, "vertex");
        if (stSelection) {
            for (let i = 0; i < curves.points.length; i++) {
                const raw = this.pointPrimvarValue(stSelection, i, curves.points.length, `${context}.primvars:st`);
                const uv = normalizeVec2(raw, `${context}.primvars:st[${i}]`);
                builder.addUV(uv[0], uv[1]);
            }
        } else if (curves.polylineUVs) {
            for (const lineUVs of curves.polylineUVs) {
                for (const uv of lineUVs) builder.addUV(uv[0], uv[1]);
            }
        }
        // 顶点/常量 displayColor primvar。
        const colorSelection = this.selectScenePrimvar(prim, "primvars:displayColor", this.time, "constant");
        const opacitySelection = this.selectScenePrimvar(prim, "primvars:displayOpacity", this.time, "constant");
        if (colorSelection || opacitySelection) {
            for (let i = 0; i < curves.points.length; i++) {
                let r = 1, g = 1, b = 1, a = 1;
                if (colorSelection) {
                    const raw = this.pointPrimvarValue(colorSelection, i, curves.points.length, `${context}.displayColor`);
                    const rgb = normalizeVec3(raw, `${context}.displayColor[${i}]`);
                    r = rgb[0]; g = rgb[1]; b = rgb[2];
                }
                if (opacitySelection) {
                    const raw = this.pointPrimvarValue(opacitySelection, i, curves.points.length, `${context}.displayOpacity`);
                    a = Array.isArray(raw) ? normalizeNumber(raw[0], `${context}.displayOpacity`) : normalizeNumber(raw, `${context}.displayOpacity`);
                    if (!colorSelection) { r = g = b = 1; }
                }
                builder.addColor(r, g, b, a);
            }
        }
        const mesh = builder.build(prim.name, GeometryType.Line);
        (mesh as any).primPath = prim.path;
        (mesh as any).subdivisionScheme = "none";
        (mesh as any).subdivisionApplied = true;
        (mesh as any).primitiveType = typeName;
        (mesh as any).curveCount = curves.polylines.length;
        (mesh as any).curveWidths = curves.widths.slice();
        (mesh as any).doubleSided = normalizeBool(read("doubleSided"), false);
        (mesh as any).orientation = typeof read("orientation") === "string" ? read("orientation") : "rightHanded";
        const extentRaw = read("extent");
        if (Array.isArray(extentRaw) && extentRaw.length >= 2) {
            (mesh as any).extent = [
                normalizeVec3(extentRaw[0], `${context}.extent[0]`),
                normalizeVec3(extentRaw[1], `${context}.extent[1]`)
            ];
        } else {
            (mesh as any).extent = computeMeshExtent(mesh);
        }
        const bound = this.resolveMaterial(prim);
        if (bound) (mesh as any).material = bound.material.name;
        this.meshMetadata.push({
            path: prim.path,
            name: prim.name,
            pointCount: mesh.vertices.length / 4,
            faceCount: 0,
            cornerCount: 0,
            lineCount: curves.polylines.length,
            normals: "none",
            primitiveType: typeName,
            subdivisionScheme: "none",
            subdivisionApplied: true,
            doubleSided: (mesh as any).doubleSided,
            curveCount: curves.polylines.length,
            curveWidths: curves.widths.slice(),
            sourceLayer: prim.sourceKey,
            layerPath: prim.layerPath
        });
        return mesh;
    }

    /**
     * 提取 NurbsPatch/NurbsSurface 为采样后的三角网格。
     *
     * @param prim 组合 prim。
     */
    private extractSurfacePrim(prim: UsdComposedPrim): Mesh {
        const read = 
            /**
             * 读取 prim 属性在当前时间下的有效值。
             *
             * @param name 属性名。
             */
            (name: string): any => effectiveValue(prim, name, this.time);
        const geometry = buildNurbsSurfaceGeometry(read, prim.path, {
            surfaceTessellation: this.options.surfaceTessellation
        });
        const mesh = this.extractMesh(prim, geometry);
        (mesh as any).primitiveType = prim.typeName;
        const meta = this.meshMetadata[this.meshMetadata.length - 1];
        if (meta) meta.primitiveType = prim.typeName;
        return mesh;
    }

    /**
     * 提取 TetMesh 为表面三角网格，并附带四面体数量与体积。
     *
     * @param prim 组合 prim。
     */
    private extractTetMesh(prim: UsdComposedPrim): Mesh {
        const read = 
            /**
             * 读取 prim 属性在当前时间下的有效值。
             *
             * @param name 属性名。
             */
            (name: string): any => effectiveValue(prim, name, this.time);
        const geometry = buildTetMeshGeometry(read, prim.path);
        const mesh = this.extractMesh(prim, geometry);
        (mesh as any).primitiveType = "TetMesh";
        (mesh as any).tetrahedronCount = geometry.tetCount;
        (mesh as any).tetCount = geometry.tetCount;
        (mesh as any).tetrahedralVolume = geometry.tetrahedralVolume;
        const meta = this.meshMetadata[this.meshMetadata.length - 1];
        if (meta) {
            meta.primitiveType = "TetMesh";
            meta.tetrahedronCount = geometry.tetCount;
            meta.tetrahedralVolume = geometry.tetrahedralVolume;
        }
        return mesh;
    }

    /**
     * 按 prim 类型分派几何提取并把网格挂到场景节点（PointInstancer 交给 `addPointInstances`）。
     *
     * @param prim 组合 prim。
     * @param node 目标场景节点。
     * @param world 世界变换矩阵。
     */
    private emitPrimGeometry(prim: UsdComposedPrim, node: SceneNode, world: Float32Array): void {
        const type = prim.typeName ?? "";
        if (type === "PointInstancer") {
            const nodeIndex = this.visualNodes.indexOf(node);
            this.addPointInstances(prim, nodeIndex >= 0 ? nodeIndex : this.visualNodes.length - 1, world);
            return;
        }
        if (CURVE_GPRIM_TYPES.has(type)) {
            this.attachMeshToNode(node, this.extractCurvePrim(prim, type), world, prim.path);
            return;
        }
        if (SURFACE_GPRIM_TYPES.has(type)) {
            this.attachMeshToNode(node, this.extractSurfacePrim(prim), world, prim.path);
            return;
        }
        if (type === "TetMesh") {
            this.attachMeshToNode(node, this.extractTetMesh(prim), world, prim.path);
            return;
        }
        if (SUPPORTED_GPRIM_TYPES.has(type) && type !== "Points") {
            const geometry = buildPrimitiveGeometry(type, name => effectiveValue(prim, name, this.time), prim.path);
            if (geometry) this.attachMeshToNode(node, this.extractMesh(prim, geometry), world, prim.path);
            return;
        }
        if (type === "Points") {
            this.attachMeshToNode(node, this.extractPoints(prim), world, prim.path);
            return;
        }
        if (type === "Mesh" ||
            (prim.properties.points && prim.properties.faceVertexIndices && prim.properties.faceVertexCounts)) {
            this.attachMeshToNode(node, this.extractMesh(prim), world, prim.path);
        }
    }

    /**
     * 为 Points/Curves 读取逐点 primvar 值（constant/uniform/vertex/varying）。
     *
     * @param selection primvar 选择结果。
     * @param pointIndex 顶点索引。
     * @param pointCount 顶点总数。
     * @param context 用于错误定位的上下文。
     */
    private pointPrimvarValue(selection: PrimvarSelection, pointIndex: number, pointCount: number, context: string): any {
        const { interpolation, values, indices } = selection;
        if (interpolation === "constant") return values[0];
        let idx = pointIndex;
        if (indices) {
            if (indices.length !== pointCount) fail(context, `${interpolation} primvar indices 长度 ${indices.length} 与点数 ${pointCount} 不匹配`);
            idx = indices[pointIndex];
        } else if (interpolation === "uniform") {
            idx = pointIndex < values.length ? pointIndex : 0;
        } else if (values.length !== pointCount) {
            fail(context, `${interpolation} primvar 值数量 ${values.length} 与点数 ${pointCount} 不匹配`);
        }
        return readSub(values, idx, context);
    }

    /**
     * 提取 UsdGeom Points 为点云网格（包含逐点颜色与宽度）。
     *
     * @param prim 组合 prim。
     */
    private extractPoints(prim: UsdComposedPrim): Mesh {
        const context = prim.path;
        const pointsRaw = effectiveValue(prim, "points", this.time);
        if (!Array.isArray(pointsRaw)) fail(context, "Points 缺少 points 数组");
        if (pointsRaw.length === 0) fail(context, "Points points 为空");
        if (pointsRaw.length > MAX_FACE_VERTICES) fail(context, `Points 顶点数 ${pointsRaw.length} 超过上限`);
        const points = vec3List(pointsRaw, `${context}.points`);
        const pointCount = points.length;
        const colorSelection = this.selectScenePrimvar(prim, "primvars:displayColor", this.time, "constant");
        const opacitySelection = this.selectScenePrimvar(prim, "primvars:displayOpacity", this.time, "constant");
        const builder = new MeshBuilder();
        for (let i = 0; i < pointCount; i++) {
            const p = points[i];
            const vi = builder.addVertex(p[0], p[1], p[2], 1);
            builder.addPoint([vi]);
            let r = 1, g = 1, b = 1, a = 1;
            if (colorSelection) {
                const raw = this.pointPrimvarValue(colorSelection, i, pointCount, `${context}.${colorSelection.prop.name}`);
                const rgb = normalizeVec3(raw, `${context}.${colorSelection.prop.name}[${i}]`);
                r = rgb[0]; g = rgb[1]; b = rgb[2];
            }
            if (opacitySelection) {
                const raw = this.pointPrimvarValue(opacitySelection, i, pointCount, `${context}.${opacitySelection.prop.name}`);
                a = Array.isArray(raw) ? normalizeNumber(raw[0], `${context}.displayOpacity`) : normalizeNumber(raw, `${context}.displayOpacity`);
            }
            if (colorSelection || opacitySelection) builder.addColor(r, g, b, a);
        }
        const mesh = builder.build(prim.name, GeometryType.Point);
        (mesh as any).primPath = prim.path;
        (mesh as any).subdivisionScheme = "none";
        (mesh as any).subdivisionApplied = true;
        (mesh as any).primitiveType = "Points";
        const extentRaw = effectiveValue(prim, "extent", this.time);
        if (Array.isArray(extentRaw) && extentRaw.length >= 2) {
            (mesh as any).extent = [
                normalizeVec3(extentRaw[0], `${context}.extent[0]`),
                normalizeVec3(extentRaw[1], `${context}.extent[1]`)
            ];
        } else {
            (mesh as any).extent = computeMeshExtent(mesh);
        }
        const widths = effectiveValue(prim, "widths", this.time);
        if (Array.isArray(widths) || typeof widths === "number") (mesh as any).pointWidths = widths;
        const bound = this.resolveMaterial(prim);
        if (bound) (mesh as any).material = bound.material.name;
        this.meshMetadata.push({
            path: prim.path,
            name: prim.name,
            pointCount,
            faceCount: 0,
            cornerCount: 0,
            normals: "none",
            pointCloud: true,
            primitiveType: "Points",
            subdivisionScheme: "none",
            subdivisionApplied: true,
            doubleSided: false,
            sourceLayer: prim.sourceKey,
            layerPath: prim.layerPath
        });
        return mesh;
    }

    /**
     * 解析 PointInstancer 原型目标路径为组合 prim。
     *
     * @param instancer PointInstancer prim。
     * @param target 原型目标路径。
     * @param sourceLayerPath 原始写入的图层内路径（可选）。
     */
    private resolvePrototypePrim(
        instancer: UsdComposedPrim,
        target: string,
        sourceLayerPath?: string
    ): UsdComposedPrim | undefined {
        const direct = this.composedByPath.get(target) ??
            this.composedByPath.get(this.remapAuthoredPath(instancer, target, sourceLayerPath));
        if (direct) return direct;
        if (!target.startsWith("/")) return this.composedByPath.get(`${instancer.path}/${target}`);
        return undefined;
    }

    /**
     * 为 PointInstancer 原型（及其子树）生成带唯一 id 前缀的实例几何节点。
     *
     * @param proto 原型 prim。
     * @param parentNodeIndex 父场景节点索引。
     * @param parentWorld 父级世界变换。
     * @param idPrefix 实例 id 前缀。
     * @param relPrefix 相对路径前缀。
     * @param parentPurpose 父级继承的 purpose（默认 `default`）。
     */
    private emitPrototypeGeometry(
        proto: UsdComposedPrim,
        parentNodeIndex: number,
        parentWorld: Float32Array,
        idPrefix: string,
        relPrefix: string,
        parentPurpose = "default"
    ): void {
        if (proto.specifier === "class" || !proto.defined || !proto.active) return;
        if (this.primVisibility(proto) === "invisible") return;
        const { matrix: local, resetParent } = getLocalTransform(proto, this.time, this.env.limitations);
        const world = resetParent ? local : multiplyMat4(local, parentWorld);
        if (!matricesFinite(world) || !matricesFinite(local)) fail(proto.path, "原型变换矩阵包含非有限值");
        const relPath = `${relPrefix}/${proto.name}`;
        const purpose = this.primPurpose(proto, parentPurpose);
        const purposeExcluded = !!(this.options.purposes && this.options.purposes.length > 0 &&
            !this.options.purposes.includes(purpose) && purpose !== "default");
        if (purposeExcluded && this.isRenderablePrim(proto)) {
            for (const child of proto.children) {
                this.emitPrototypeGeometry(child, parentNodeIndex, world, idPrefix, relPath, purpose);
            }
            return;
        }
        const node: SceneNode = {
            id: `${idPrefix}${relPath}`,
            name: proto.name,
            type: proto.typeName ?? proto.specifier,
            parent: parentNodeIndex,
            localTransform: new Float32Array(local),
            worldTransform: new Float32Array(world)
        };
        if (purpose !== "default") (node as any).purpose = purpose;
        const nodeIndex = this.visualNodes.length;
        this.visualNodes.push(node);

        try {
            this.emitPrimGeometry(proto, node, world);
            if (proto.typeName === "PointInstancer") {
                // emitPrimGeometry 已经把该 prim 分派给 addPointInstances。
            }
        } catch (error) {
            if (this.env.signal?.aborted) throw error;
            if (error instanceof Error && error.message.startsWith("USDLoader:")) throw error;
            throw error;
        }
        for (const child of proto.children) {
            this.emitPrototypeGeometry(child, nodeIndex, world, idPrefix, relPath, purpose);
        }
    }

    /**
     * 按 PointInstancer 的 positions/protoIndices/orientations/scales/indices 生成实例节点并实例化原型几何。
     *
     * @param prim PointInstancer prim。
     * @param instancerNodeIndex 实例器场景节点索引。
     * @param instancerWorld 实例器世界变换矩阵。
     */
    private addPointInstances(
        prim: UsdComposedPrim,
        instancerNodeIndex: number,
        instancerWorld: Float32Array
    ): void {
        const context = prim.path;
        const positionsRaw = effectiveValue(prim, "positions", this.time);
        if (!Array.isArray(positionsRaw)) fail(context, "PointInstancer 缺少 positions 数组");
        const positions = vec3List(positionsRaw, `${context}.positions`);
        const protoRaw = effectiveValue(prim, "protoIndices", this.time) ?? effectiveValue(prim, "prototypeIndices", this.time);
        if (!Array.isArray(protoRaw)) fail(context, "PointInstancer 缺少 protoIndices 数组");
        const protoIndices = intArray(protoRaw, `${context}.protoIndices`);
        if (protoIndices.length !== positions.length) {
            fail(context, `protoIndices 长度 ${protoIndices.length} 与 positions 长度 ${positions.length} 不一致`);
        }
        const prototypesProp = prim.properties.prototypes;
        const prototypeTargets = relationshipTargets(effectiveValue(prim, "prototypes", this.time));
        const resolvedPrototypes: Array<UsdComposedPrim | undefined> = prototypeTargets.map(target => {
            const resolved = this.resolvePrototypePrim(prim, target, prototypesProp?.sourcePrimPath);
            if (!resolved) this.env.limitations.push(`${context}: PointInstancer 原型 ${target} 未找到`);
            return resolved;
        });
        if (resolvedPrototypes.length === 0) {
            this.env.limitations.push(`${context}: PointInstancer 没有 prototypes，未实例化任何原型`);
            return;
        }
        const orientationRaw = effectiveValue(prim, "orientations", this.time);
        let orientations: Array<[number, number, number, number]> | undefined;
        if (Array.isArray(orientationRaw) && orientationRaw.length > 0) {
            if (orientationRaw.length !== positions.length) fail(context, "orientations 长度与 positions 不一致");
            orientations = orientationRaw.map((q, i) => {
                if (!Array.isArray(q) || q.length < 4) fail(`${context}.orientations[${i}]`, "期望四元数 (w,x,y,z)");
                return [
                    normalizeNumber(q[0], `${context}.orientations[${i}]`),
                    normalizeNumber(q[1], `${context}.orientations[${i}]`),
                    normalizeNumber(q[2], `${context}.orientations[${i}]`),
                    normalizeNumber(q[3], `${context}.orientations[${i}]`)
                ];
            });
        }
        const scaleRaw = effectiveValue(prim, "scales", this.time);
        let scales: Array<[number, number, number]> | undefined;
        if (scaleRaw !== undefined) {
            if (!Array.isArray(scaleRaw) || scaleRaw.length !== positions.length) {
                fail(context, "scales 长度与 positions 不一致");
            }
            scales = scaleRaw.map((s, i) => {
                if (typeof s === "number") {
                    const v = normalizeNumber(s, `${context}.scales[${i}]`);
                    return [v, v, v];
                }
                return normalizeVec3(s, `${context}.scales[${i}]`);
            });
        }
        const indicesRaw = effectiveValue(prim, "indices", this.time);
        let activeIndices: number[];
        if (Array.isArray(indicesRaw) && indicesRaw.length > 0) {
            activeIndices = intArray(indicesRaw, `${context}.indices`);
            for (let i = 0; i < activeIndices.length; i++) {
                if (activeIndices[i] < 0 || activeIndices[i] >= positions.length) {
                    fail(`${context}.indices[${i}]`, `实例索引 ${activeIndices[i]} 越界（数量 ${positions.length}）`);
                }
            }
        } else {
            activeIndices = positions.map((_, i) => i);
        }
        const inactiveRaw = effectiveValue(prim, "inactiveIds", this.time);
        const inactiveIds = new Set<number>(
            Array.isArray(inactiveRaw) ? intArray(inactiveRaw, `${context}.inactiveIds`) : []
        );
        const idsRaw = effectiveValue(prim, "ids", this.time);
        const ids = Array.isArray(idsRaw) ? intArray(idsRaw, `${context}.ids`) : undefined;
        const instancePurpose = this.primPurpose(
            prim,
            (this.visualNodes[instancerNodeIndex] as any)?.purpose ?? "default"
        );
        let emitted = 0;
        for (const i of activeIndices) {
            const id = ids?.[i] ?? i;
            if (inactiveIds.has(id)) continue;
            const protoIndex = protoIndices[i];
            if (protoIndex < 0 || protoIndex >= resolvedPrototypes.length) {
                this.env.limitations.push(
                    `${context}: protoIndices[${i}]=${protoIndex} 越界（原型数 ${resolvedPrototypes.length}），已跳过该实例`
                );
                continue;
            }
            const proto = resolvedPrototypes[protoIndex];
            if (!proto) continue;
            const pos = positions[i];
            const q = orientations?.[i] ?? [1, 0, 0, 0];
            const s = scales?.[i] ?? [1, 1, 1];
            const scaleM = scaleMat4(s[0], s[1], s[2]);
            const rotM = quaternionMat4(q[1], q[2], q[3], q[0]);
            const transM = translationMat4(pos[0], pos[1], pos[2]);
            const local = multiplyMat4(multiplyMat4(scaleM, rotM), transM);
            const world = multiplyMat4(local, instancerWorld);
            if (!matricesFinite(world)) fail(`${context}[${id}]`, "实例变换矩阵包含非有限值");
            const instanceId = `${prim.path}[${id}]`;
            const instanceNode: SceneNode = {
                id: instanceId,
                name: `${prim.name}[${id}]`,
                type: "PointInstancerInstance",
                parent: instancerNodeIndex,
                localTransform: new Float32Array(local),
                worldTransform: new Float32Array(world)
            };
            if (instancePurpose !== "default") (instanceNode as any).purpose = instancePurpose;
            const instanceNodeIndex = this.visualNodes.length;
            this.visualNodes.push(instanceNode);
            const previousOverride = this.instanceOverride;
            this.instanceOverride = { instancer: prim, index: i, id };
            try {
                this.emitPrototypeGeometry(proto, instanceNodeIndex, world, instanceId, "", instancePurpose);
            } finally {
                this.instanceOverride = previousOverride;
            }
            emitted++;
        }
        if (emitted > 0) {
            (this.visualNodes[instancerNodeIndex] as any).instanceCount = emitted;
        }
    }

    /**
     * 为 prim 创建场景节点（应用局部/世界变换与 purpose/visibility），并递归处理子 prim。
     *
     * @param prim 组合 prim。
     * @param parentNodeIndex 父节点索引（根节点为 undefined）。
     * @param parentWorld 父级世界变换。
     * @param parentPurpose 父级继承的 purpose（默认 `default`）。
     */
    private addNodeForPrim(
        prim: UsdComposedPrim,
        parentNodeIndex: number | undefined,
        parentWorld: Float32Array,
        parentPurpose = "default"
    ): void {
        if (prim.specifier === "class" || !prim.defined || !prim.active) return;
        if (this.prototypePaths.has(prim.path)) return;
        const type = prim.typeName ?? "";
        if (type === "Material" || type === "Shader" || type === "NodeGraph" || type === "UsdUVTexture") {
            return;
        }
        const visibility = this.primVisibility(prim);
        if (visibility === "invisible") return;
        if (visibility !== "inherited") {
            this.env.limitations.push(`${prim.path}: 不支持的可见性设置（visibility）"${visibility}"，按 inherited 处理`);
        }
        const purpose = this.primPurpose(prim, parentPurpose);
        const { matrix: local, resetParent } = getLocalTransform(prim, this.time, this.env.limitations);
        const world = resetParent ? local : multiplyMat4(local, parentWorld);
        if (!matricesFinite(world) || !matricesFinite(local)) fail(prim.path, "变换矩阵包含非有限值");
        const purposeExcluded = !!(this.options.purposes && this.options.purposes.length > 0 &&
            !this.options.purposes.includes(purpose) && purpose !== "default");
        if (purposeExcluded && this.isRenderablePrim(prim)) {
            for (const child of prim.children) {
                this.addNodeForPrim(child, parentNodeIndex, world, purpose);
            }
            return;
        }

        const node: SceneNode = {
            id: prim.path,
            name: prim.name,
            type: prim.typeName ?? prim.specifier,
            ...(parentNodeIndex !== undefined ? { parent: parentNodeIndex } : {}),
            localTransform: new Float32Array(local),
            worldTransform: new Float32Array(world)
        };
        if (purpose !== "default") (node as any).purpose = purpose;
        if (prim.instanceable) (node as any).instanceable = true;
        const nodeIndex = this.visualNodes.length;
        this.visualNodes.push(node);

        if (UNSUPPORTED_RENDERABLE_TYPES.has(type)) {
            this.unsupportedPrims.push({ path: prim.path, typeName: type });
            this.env.limitations.push(
                `未支持的可渲染图元 ${type} @ ${prim.path}（仅保留节点，不生成几何）`
            );
        }

        this.emitPrimGeometry(prim, node, world);
        for (const child of prim.children) {
            this.addNodeForPrim(child, nodeIndex, world, purpose);
        }
    }

    /**
     * 构建模型：生成材质、场景节点与元数据，并汇总限制信息。
     */
    public build(): Model {
        throwIfEnvAborted(this.env);
        this.buildMaterials();
        this.collectPrototypePaths();
        // 根 prim 可能会被 defaultPrim 过滤，但为了可见性检查
        // 仍需索引所有组合节点。
        for (const prim of this.rootPrims) {
            this.addNodeForPrim(prim, undefined, identityMat4());
        }
        this.model.nodes = this.visualNodes;
        const rootLayer = this.env.getLayer(this.rootKey)!;
        const meta = rootLayer.metadata;
        const limitations = Array.from(new Set([...rootLayer.limitations, ...this.env.limitations]));
        if (this.subdivisionFallbackPaths.length > 0) {
            limitations.push(
                `细分未执行/已回退 cage: ${this.subdivisionFallbackPaths.join(", ")}`
            );
        }
        if (this.options.format && !/^(usd|usda|usdc|usdz)$/i.test(this.options.format)) {
            // 仅作提示；实际以内容魔数为准
        }
        this.model.metadata = {
            encoding: rootLayer.encoding,
            version: rootLayer.version,
            upAxis: typeof meta.upAxis === "string" ? meta.upAxis : "Y",
            metersPerUnit: typeof meta.metersPerUnit === "number" ? meta.metersPerUnit : 0.01,
            timeCodesPerSecond: typeof meta.timeCodesPerSecond === "number" ? meta.timeCodesPerSecond : 24,
            framesPerSecond: typeof meta.framesPerSecond === "number" ? meta.framesPerSecond : 24,
            startTimeCode: typeof meta.startTimeCode === "number" ? meta.startTimeCode : 0,
            endTimeCode: typeof meta.endTimeCode === "number" ? meta.endTimeCode : 0,
            defaultPrim: typeof meta.defaultPrim === "string" ? meta.defaultPrim : undefined,
            layerMetadata: meta,
            requestedTime: this.time,
            timeSamplesPolicy: "default value, else first sample; numeric samples linearly interpolated when options.time/timeCode/usdTime is set",
            displayColorPolicy: "mesh.colors + face.material -> displayColor_N materials when no material binding",
            materials: Object.keys(this.model.materials),
            meshes: this.meshMetadata,
            unsupportedPrims: this.unsupportedPrims,
            limits: {
                maxPrims: MAX_PRIMS,
                maxFaces: MAX_FACES,
                maxFaceVertices: MAX_FACE_VERTICES,
                maxComposeDepth: MAX_COMPOSE_DEPTH
            },
            limitations
        };
        throwIfEnvAborted(this.env);
        return this.model;
    }
}

/**
 * 判断 4×4 矩阵的前 16 个元素是否都为有限数。
 *
 * @param m 矩阵（类数组）。
 */
function matricesFinite(m: ArrayLike<number>): boolean {
    for (let i = 0; i < 16; i++) if (!Number.isFinite(m[i])) return false;
    return true;
}

/**
 * 校验网格的顶点、UV、法线、颜色与切线数据均不含非有限值。
 *
 * @param mesh 要校验的网格。
 * @param context 用于错误定位的上下文。
 */
function assertMeshFinite(mesh: Mesh, context: string): void {
    const arrays: Array<[string, ArrayLike<number> | undefined]> = [
        ["vertices", mesh.vertices],
        ["textureCoordinates", mesh.textureCoordinates],
        ["normals", mesh.normals],
        ["colors", mesh.colors],
        ["colorAlphas", mesh.colorAlphas],
        ["tangents", mesh.tangents]
    ];
    for (const [name, data] of arrays) {
        if (!data) continue;
        for (let i = 0; i < data.length; i++) {
            if (!Number.isFinite(data[i])) {
                fail(context, `${name}[${i}] 在 float32 转换/变换后为非有限值（可能超出 float32 范围或源值为 NaN/Infinity）`);
            }
        }
    }
}


/**
 * 根据顶点位置计算轴对齐包围盒 `[min, max]`（没有顶点时返回零尺寸）。
 *
 * @param mesh 网格。
 */
function computeMeshExtent(mesh: Mesh): [[number, number, number], [number, number, number]] {
    const min: [number, number, number] = [Infinity, Infinity, Infinity];
    const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < mesh.vertices.length; i += 4) {
        for (let k = 0; k < 3; k++) {
            const v = mesh.vertices[i + k];
            if (v < min[k]) min[k] = v;
            if (v > max[k]) max[k] = v;
        }
    }
    if (!Number.isFinite(min[0])) return [[0, 0, 0], [0, 0, 0]];
    return [min, max];
}

/**
 * 用 Newell 方法计算多边形面的单位法线；退化时返回 `[0, 0, 1]`。
 *
 * @param indices 面的顶点索引。
 * @param points 顶点位置数组。
 */
function newellNormal(indices: number[], points: Array<[number, number, number]>): [number, number, number] {
    let nx = 0, ny = 0, nz = 0;
    for (let i = 0; i < indices.length; i++) {
        const current = points[indices[i]];
        const next = points[indices[(i + 1) % indices.length]];
        nx += (current[1] - next[1]) * (current[2] + next[2]);
        ny += (current[2] - next[2]) * (current[0] + next[0]);
        nz += (current[0] - next[0]) * (current[1] + next[1]);
    }
    const len = Math.hypot(nx, ny, nz);
    if (!(len > 1e-30)) return [0, 0, 1];
    return [nx / len, ny / len, nz / len];
}

/**
 * 基于已组合的根图层与环境构建 Model。
 *
 * @param env 构建环境。
 * @param options 加载选项。
 * @param name 模型名称。
 */
export function buildUsdModel(env: UsdBuildEnvironment, options: USDLoadOptions, name: string): Model {
    const stacked = new StackedBuildEnvironment(env, env.rootKey);
    return new SceneBuilder(stacked, options, name).build();
}

/**
 * 供测试与诊断使用的工具：在单一图层上组合根 prim（感知 defaultPrim）。
 *
 * @param layer 要组合的图层。
 * @param layerKey 图层键（默认 `<test>`）。
 */
export function composeUsdRootLayerForTest(layer: UsdLayer, layerKey = "<test>"): UsdComposedPrim[] {
    const layers = new Map<string, UsdLayer>([[layerKey, layer]]);
    const env: UsdBuildEnvironment = {
        rootKey: layerKey,
        getLayer: 
            /**
             * 从单图层映射中读取图层。
             *
             * @param key 图层键。
             */
            key => layers.get(key),
        resolveReferenceLayer: 
            /**
             * 解析引用图层（该诊断环境不解析外部引用，始终返回 undefined）。
             */
            () => undefined,
        resolveTexture: 
            /**
             * 解析纹理（该诊断环境仅返回文件路径）。
             *
             * @param _key 发起纹理引用的图层键（未使用）。
             * @param assetPath 纹理资产路径。
             */
            (_key, assetPath) => ({ file: assetPath }),
        limitations: []
    };
    const composer = new UsdComposer(env, {});
    // 用于诊断的内联根组合（感知 defaultPrim）。
    const defs = layer.prims.filter(p => p.specifier !== "class");
    const defaultName = typeof layer.metadata.defaultPrim === "string" ? layer.metadata.defaultPrim : undefined;
    const chosen = defaultName ? defs.filter(p => p.name === defaultName) : defs.filter(p => p.specifier === "def");
    return chosen.map(spec => composer.compose(layerKey, spec, `/${spec.name}`, spec.name, `/${spec.name}`, []));
}
