/**
 * COLLADA 1.4.x / 1.5.x（.dae）加载器。
 *
 * 约定说明（已对照 COLLADA 1.4.1 第二版与 1.5.0 规范验证）：
 * - `<matrix>` 存储的是列向量矩阵，在 XML 中按行书写
 *   （因此平移分量位于 XML 的第 3、7、11 位）。解析时会将其转置为
 *   本项目的行向量约定（平移分量位于第 12、13、14 位）。
 * - `<node>` 按文档顺序右乘各变换元素
 *   （列向量数学中为 `M = X1 * X2 * ...`）。在行向量形式下等价于
 *   按文档顺序预乘 `X1^T * X2^T * ...`；因此对于常见的
 *   `<translate/><rotate/><scale/>` 顺序，点会依次经历缩放、旋转与平移。
 * - 节点层级按 `world = local * parent` 组合。
 * - `asset/unit` 与 `asset/up_axis` 仅记录在 metadata 中；源坐标与绕序
 *   原样保留，不做隐式轴向或单位换算。
 */
import { Matrix, Vector3 } from "@jyostudio/math";
import {
    GeometryType,
    toTypedArrays,
    type AnimationBoneTrack,
    type AnimationChannelData,
    type AnimationChannelSet,
    type AnimationClip,
    type AnimationNodeTrack,
    type Camera,
    type ColorSet,
    type Face,
    type JointInfo,
    type Keyframe,
    type Light,
    type Material,
    type Mesh,
    type Model,
    type MorphTarget,
    type MorphWeightTrack,
    type NodeKeyframe,
    type NormalSet,
    type SceneNode,
    type SkinningData,
    type TangentSet,
    type TextureMap,
    type UVSet
} from "../../core/index.js";
import {
    defineLazyProperty,
    markKeyframesDerivedFromTracks
} from "../../core/lazy-property.js";
import type { ModelLoadOptions, ModelResourceData } from "../../core/load-options.js";
import {
    MeshBuilder,
    cloneMesh,
    createEmptyModel,
    transformMeshInPlace,
    type AddFaceOptions
} from "../../utils/geometry.js";
import {
    IDENTITY_MAT4,
    axisAngleMat4,
    decomposeMat4,
    determinantMat4,
    eulerMat4,
    identityMat4,
    isIdentityMat4,
    multiplyMat4,
    normalMatrix3Mat4,
    scaleMat4,
    translationMat4,
    trsMat4,
    tryInvertMat4
} from "../../utils/transform.js";
import {
    findXmlChild,
    findXmlChildren,
    getXmlAttribute,
    getXmlText,
    parseXml,
    parseXmlBytes,
    type XmlElement
} from "../../utils/xml.js";
import { decodeText, toUint8Array } from "../../utils/binary.js";
import {
    basenameFromPath,
    decodeDataUri,
    isDataUri,
    lookupResource,
    resolveResourceUrl,
    resourceToBytes
} from "../../utils/resource.js";
import earcut from "./earcut.js";

const SHADER_TYPES = new Set(["lambert", "phong", "blinn", "constant"]);
const PRIMITIVE_TYPES = new Set(["triangles", "polylist", "polygons", "tristrips", "trifans", "lines", "linestrips"]);
const MAP_FIELD_BY_PROPERTY: Record<string, keyof Material> = {
    ambient: "ambientMap",
    diffuse: "diffuseMap",
    specular: "specularMap",
    emission: "emissiveMap",
    reflective: "reflectionMap",
    transparent: "alphaMap",
    transparency: "transparencyMap",
    bump: "bumpMap",
    normal: "normalMap"
};
const MATERIAL_MAP_FIELDS: (keyof Material)[] = [
    "ambientMap", "diffuseMap", "specularMap", "specularExponentMap", "alphaMap",
    "transparencyMap", "bumpMap", "displacementMap", "stencilMap", "emissiveMap",
    "reflectionMap", "roughnessMap", "metallicMap", "sheenMap", "normalMap",
    "anisotropyMap", "anisotropyRotationMap", "aoMap", "clearcoatMap",
    "clearcoatRoughnessMap", "metalnessMap"
];
const MAX_NODE_DEPTH = 512;
const MAX_SKIN_INFLUENCES = 4;
const CURVE_SAMPLE_TOLERANCE = 1e-5;
const CURVE_MAX_SUBDIVISIONS = 64;

/**
 * 抛出带 `DAELoader: <context>: <message>` 前缀的加载错误，立即中止当前解析。
 * @param context 错误定位（当前元素或解析步骤）。
 * @param message 错误详情。
 */
function fail(context: string, message: string): never {
    throw new Error(`DAELoader: ${context}: ${message}`);
}

/**
 * 读取 XML 元素上指定名称的属性并去除首尾空白；元素缺失或属性不存在时返回 undefined。
 * @param element 目标元素；可为空。
 * @param name 属性名。
 */
function attr(element: XmlElement | undefined | null, name: string): string | undefined {
    if (!element) return undefined;
    const value = getXmlAttribute(element, name);
    return value === undefined ? undefined : value.trim();
}

/**
 * 将空字符串视为缺失：仅在文本非空时原样返回，否则返回 undefined。
 * @param value 待检查的文本。
 */
function optionalText(value: string | undefined): string | undefined {
    return value !== undefined && value.length > 0 ? value : undefined;
}

/**
 * 查找元素下第一个指定本地名的直接子元素。
 * @param element 父元素；可为空。
 * @param localName 子元素的本地名（不含命名空间前缀）。
 */
function child(element: XmlElement | undefined | null, localName: string): XmlElement | undefined {
    return findXmlChild(element, localName);
}

/**
 * 返回元素下所有指定本地名的直接子元素。
 * @param element 父元素；可为空。
 * @param localName 子元素的本地名（不含命名空间前缀）。
 */
function children(element: XmlElement | undefined | null, localName: string): XmlElement[] {
    return findXmlChildren(element, localName);
}

/**
 * 读取元素上的必需属性；属性缺失或为空字符串时抛出错误。
 * @param element 目标元素。
 * @param name 必需属性名。
 * @param context 出错时用于定位的上下文描述。
 */
function requireAttr(element: XmlElement, name: string, context: string): string {
    const value = attr(element, name);
    if (value === undefined || value.length === 0) fail(context, `缺少必需属性 ${name}。`);
    return value;
}

/**
 * 规范化 id 引用：去除首尾空白，并去掉 `#` 及其之前的部分，仅保留目标 id。
 * @param value 原始引用文本（可带或不带 `#` 前缀）。
 */
function stripIdRef(value: string): string {
    let result = value.trim();
    const hash = result.indexOf("#");
    if (hash >= 0) result = result.slice(hash + 1);
    return result;
}

/**
 * 严格解析非负十进制整数文本，拒绝符号、小数及超出安全整数范围的值。
 * @param value 待解析的数字文本。
 * @param context 错误上下文。
 * @param label 错误信息中的字段说明。
 */
function parseUnsignedInteger(value: string, context: string, label: string): number {
    const trimmed = value.trim();
    if (!/^[0-9]+$/.test(trimmed)) fail(context, `${label} 必须是非负整数，实际为 "${value}"。`);
    const result = Number(trimmed);
    if (!Number.isSafeInteger(result)) fail(context, `${label} 超出安全整数范围："${value}"。`);
    return result;
}

/**
 * 读取并解析元素上的必需无符号整数属性。
 * @param element 目标元素。
 * @param name 属性名。
 * @param context 错误上下文。
 */
function parseRequiredUIntAttr(element: XmlElement, name: string, context: string): number {
    return parseUnsignedInteger(requireAttr(element, name, context), context, `属性 ${name}`);
}

/**
 * 读取可选的无符号整数属性；属性缺失或为空时返回给定的默认值。
 * @param element 目标元素。
 * @param name 属性名。
 * @param fallback 属性缺失或为空时使用的默认值。
 * @param context 错误上下文。
 */
function parseOptionalUIntAttr(element: XmlElement, name: string, fallback: number, context: string): number {
    const value = attr(element, name);
    if (value === undefined || value.length === 0) return fallback;
    return parseUnsignedInteger(value, context, `属性 ${name}`);
}

/**
 * 判断字符码是否为 XML 空白字符（空格、制表符、换行、回车）。
 * @param code 字符的 UTF-16 码元值。
 */
function isXmlWhitespace(code: number): boolean {
    return code === 32 || code === 9 || code === 10 || code === 13;
}

/**
 * 线性时间严格扫描以 XML 空白分隔的浮点数文本。提供 expectedCount 时直接累积进定长 Float64Array 并在结束后校验数量；未提供时按需扩容并返回实际长度。
 * @param text 包含浮点数的文本。
 * @param context 错误上下文。
 * @param expectedCount 可选的期望浮点数个数；给出时必须与文本中的数量一致。
 */
function parseFloatNumbers(text: string, context: string, expectedCount?: number): Float64Array {
    let buffer = expectedCount !== undefined ? new Float64Array(expectedCount) : new Float64Array(32);
    let count = 0;
    const length = text.length;
    let i = 0;
    while (i < length) {
        while (i < length && isXmlWhitespace(text.charCodeAt(i))) i++;
        if (i >= length) break;
        const start = i;
        const firstCode = text.charCodeAt(i);
        let fast = true;
        let negative = false;
        let mantissa = 0;
        let fractionDigits = 0;
        let exponent = 0;
        if (firstCode === 43 || firstCode === 45) {
            negative = firstCode === 45;
            i++; // + / -
        }
        let digits = 0;
        while (i < length) {
            const code = text.charCodeAt(i);
            if (code < 48 || code > 57) break;
            if (fast) {
                const digit = code - 48;
                if (mantissa > (Number.MAX_SAFE_INTEGER - digit) / 10) fast = false;
                else mantissa = mantissa * 10 + digit;
            }
            i++;
            digits++;
        }
        if (i < length && text.charCodeAt(i) === 46) { // .
            i++;
            while (i < length) {
                const code = text.charCodeAt(i);
                if (code < 48 || code > 57) break;
                if (fast) {
                    const digit = code - 48;
                    if (mantissa > (Number.MAX_SAFE_INTEGER - digit) / 10) fast = false;
                    else mantissa = mantissa * 10 + digit;
                    fractionDigits++;
                }
                i++;
                digits++;
            }
        }
        if (digits === 0) {
            fail(context, `非法浮点数（偏移 ${start}）："${text.slice(start, Math.min(length, start + 24))}"。`);
        }
        if (i < length && (text.charCodeAt(i) === 69 || text.charCodeAt(i) === 101)) { // E / e
            i++;
            let exponentNegative = false;
            if (i < length && (text.charCodeAt(i) === 43 || text.charCodeAt(i) === 45)) {
                exponentNegative = text.charCodeAt(i) === 45;
                i++;
            }
            let exponentDigits = 0;
            while (i < length) {
                const code = text.charCodeAt(i);
                if (code < 48 || code > 57) break;
                if (fast) {
                    exponent = exponent * 10 + (code - 48);
                    if (exponent > 1000) fast = false;
                }
                i++;
                exponentDigits++;
            }
            if (exponentDigits === 0) {
                fail(context, `非法浮点指数（偏移 ${start}）："${text.slice(start, Math.min(length, start + 24))}"。`);
            }
            if (fast && exponentNegative) exponent = -exponent;
        }
        if (i < length && !isXmlWhitespace(text.charCodeAt(i))) {
            fail(context, `浮点数组中包含非法字符 "${text[i]}"（偏移 ${i}）。`);
        }
        let value: number | undefined;
        if (fast) {
            // 在尾数 ≤ 2^53 且十进制指数落在 ±22 时，乘/除 10^k 的两个操作数均精确可表示，
            // 单次 IEEE 运算的舍入结果与 Number(token) 一致；其余情况全部回退原字符串解析。
            const decimalExponent = exponent - fractionDigits;
            if (decimalExponent >= -22 && decimalExponent <= 22) {
                if (mantissa === 0) {
                    value = negative ? -0 : 0;
                } else {
                    const magnitude = decimalExponent >= 0
                        ? mantissa * (10 ** decimalExponent)
                        : mantissa / (10 ** -decimalExponent);
                    value = negative ? -magnitude : magnitude;
                }
            }
        }
        if (value === undefined) {
            const token = text.slice(start, i);
            value = Number(token);
            if (!Number.isFinite(value)) fail(context, `非有限浮点数 "${token}"（偏移 ${start}）。`);
        }
        if (expectedCount !== undefined) {
            if (count >= expectedCount) {
                fail(context, `浮点数量超过声明的 count=${expectedCount}。`);
            }
        } else if (count >= buffer.length) {
            const expanded = new Float64Array(buffer.length * 2);
            expanded.set(buffer);
            buffer = expanded;
        }
        buffer[count++] = value;
    }
    if (expectedCount !== undefined) {
        if (count !== expectedCount) {
            fail(context, `浮点数量 ${count} 与声明的 count=${expectedCount} 不一致（数据截断或多余）。`);
        }
        return buffer;
    }
    return count === buffer.length ? buffer : buffer.slice(0, count);
}

/**
 * 解析以 XML 空白分隔的整数列表，可选择是否接受负号；拒绝 `+` 前缀与越界值。
 * @param text 包含整数的文本。
 * @param context 错误上下文。
 * @param allowNegative 是否允许负整数。
 */
function parseIntegerNumbers(text: string, context: string, allowNegative: boolean): number[] {
    const result: number[] = [];
    const length = text.length;
    let i = 0;
    while (i < length) {
        while (i < length && isXmlWhitespace(text.charCodeAt(i))) i++;
        if (i >= length) break;
        const start = i;
        let negative = false;
        if (text.charCodeAt(i) === 45) {
            if (!allowNegative) fail(context, `不允许负整数（偏移 ${i}）。`);
            i++;
            negative = true;
        } else if (text.charCodeAt(i) === 43) {
            fail(context, `整数列表不允许 '+' 前缀（偏移 ${i}）。`);
        }
        let magnitude = 0;
        let overflow = false;
        let digits = 0;
        while (i < length) {
            const code = text.charCodeAt(i);
            if (code < 48 || code > 57) break;
            if (!overflow) {
                magnitude = magnitude * 10 + (code - 48);
                if (magnitude > Number.MAX_SAFE_INTEGER) overflow = true;
            }
            i++;
            digits++;
        }
        if (digits === 0) fail(context, `非法整数（偏移 ${start}）。`);
        if (i < length && !isXmlWhitespace(text.charCodeAt(i))) {
            fail(context, `整数数组中包含非法字符 "${text[i]}"（偏移 ${i}）。`);
        }
        let value: number;
        if (overflow) {
            const token = text.slice(start, i);
            value = Number(token);
            if (!Number.isSafeInteger(value)) fail(context, `整数越界 "${token}"（偏移 ${start}）。`);
        } else {
            value = negative ? -magnitude : magnitude;
        }
        if (!allowNegative && value < 0) fail(context, `不允许负整数 "${text.slice(start, i)}"。`);
        result.push(value);
    }
    return result;
}

/**
 * 解析恰好包含一个浮点数的文本。
 * @param text 包含单个浮点数的文本。
 * @param context 错误上下文。
 */
function parseFloatText(text: string, context: string): number {
    const values = parseFloatNumbers(text, context, 1);
    return values[0];
}

/**
 * 读取元素文本并解析为固定数量的浮点数，数量不符时报错。
 * @param element 包含浮点数文本的元素。
 * @param count 期望的浮点数个数。
 * @param context 错误上下文。
 */
function parseFixedFloats(element: XmlElement, count: number, context: string): Float64Array {
    return parseFloatNumbers(getXmlText(element), context, count);
}

/**
 * 将三维向量归一化为单位向量；零长度向量会抛出错误。
 * @param x 向量的 x 分量。
 * @param y 向量的 y 分量。
 * @param z 向量的 z 分量。
 * @param context 错误上下文。
 */
function normalize3(x: number, y: number, z: number, context: string): [number, number, number] {
    const length = Math.hypot(x, y, z);
    if (!(length > 1e-30)) fail(context, "向量长度为零，无法归一化。");
    return [x / length, y / length, z / length];
}

/**
 * 计算两个三维向量的点积。
 * @param a 第一个三维向量。
 * @param b 第二个三维向量。
 */
function dot3(a: [number, number, number], b: [number, number, number]): number {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

/**
 * 计算两个三维向量的叉积。
 * @param a 第一个三维向量。
 * @param b 第二个三维向量。
 */
function cross3(a: [number, number, number], b: [number, number, number]): [number, number, number] {
    return [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0]
    ];
}

// ---------------------------------------------------------------------------
// 已解析文档上下文
// ---------------------------------------------------------------------------

interface ParsedImage {
    /**
     * `<image>` 元素的 id。
     */
    id: string;
    /**
     * 图片名称（name 属性，未提供时为 undefined）。
     */
    name?: string;
    /**
     * 图片引用的文件路径或 URL（来自 `<init_from>`）。
     */
    file: string;
    /**
     * 内嵌图片的二进制内容（例如 data URI 解码结果）。
     */
    embeddedContent?: Uint8Array;
}

interface ParsedEffect {
    /**
     * `<effect>` 元素的 id。
     */
    id: string;
    /**
     * 效果名称（name 属性）。
     */
    name?: string;
    /**
     * 效果使用的 profile 标识（如 COMMON、GLSL）。
     */
    profile?: string;
    /**
     * 标准 profile 的着色器类型（lambert、phong、blinn、constant 等）。
     */
    shader?: string;
    /**
     * 该效果构建出的材质对象。
     */
    material: Material;
    /** 非 profile_COMMON 的程序化 profile 元数据（CG/GLSL/HLSL/GLES）。 */
    programmable?: boolean;
    /**
     * 原始 profile 元素名（例如 profile_COMMON、profile_GLSL）。
     */
    profileElementName?: string;
    /**
     * profile 内 newparam 元素按 sid 建立的索引。
     */
    newParams?: Map<string, XmlElement>;
    /**
     * newparam 的 sid 到材质属性名的映射。
     */
    paramToProperty?: Record<string, string>;
    /**
     * 可编程 profile 的技术、通道与渲染状态等原始元数据。
     */
    profileMetadata?: any;
}

interface SkinInputBinding {
    /**
     * 该输入在 `<v>` 单个影响条目中的字段偏移。
     */
    offset: number;
    /**
     * 输入语义（JOINT 或 WEIGHT）。
     */
    semantic: string;
}

interface SkinTemplate {
    /**
     * skin 控制器的 id。
     */
    id: string;
    /**
     * skin 控制器名称。
     */
    name?: string;
    /**
     * 绑定形状矩阵（已按本项目行向量约定存储）。
     */
    bindShapeMatrix: Float32Array;
    /**
     * 按关节索引排列的名称列表。
     */
    jointNames: string[];
    /** 每个关节的原始 INV_BIND_MATRICES（已转置为行向量矩阵，未乘 bind_shape_matrix）。 */
    inverseBindMatrices: Float32Array[];
    /**
     * `vertex_weights` 声明的顶点数。
     */
    vertexCount: number;
    /**
     * 每个顶点的影响数量（`<vcount>`）。
     */
    vcount: number[];
    /**
     * 展平存储的关节索引与权重索引数据（`<v>`）。
     */
    v: number[];
    /**
     * `<v>` 中每个影响条目的字段数（各输入 offset 最大值加一）。
     */
    stride: number;
    /**
     * JOINT 输入的字段偏移与 source 引用。
     */
    jointInputs: Array<{
        /** JOINT 字段在单个影响条目中的偏移。 */
        offset: number;
        /** JOINT source 的 id。 */
        sourceId: string;
    }>;
    /**
     * WEIGHT 输入的字段偏移与 source 引用。
     */
    weightInputs: Array<{
        /** WEIGHT 字段在单个影响条目中的偏移。 */
        offset: number;
        /** WEIGHT source 的 id。 */
        sourceId: string;
    }>;
    /**
     * 主 WEIGHT source（第一个权重输入对应的数值流）。
     */
    weightSource: RawFloatSource;
    /**
     * 按权重输入顺序排列的 WEIGHT source，支持多个权重流。
     */
    pairedWeightSources: RawFloatSource[];
    /**
     * `<skeleton>` 元素引用的根节点 id 列表。
     */
    skeletonRefs: string[];
}

interface MorphTemplate {
    /**
     * morph 控制器的 id。
     */
    id: string;
    /**
     * morph 控制器名称。
     */
    name?: string;
    /**
     * 变形差值方法：NORMALIZED 或 RELATIVE。
     */
    method: "NORMALIZED" | "RELATIVE";
    /**
     * MORPH_TARGET 输入引用的目标 geometry/controller id。
     */
    targetIds: string[];
    /**
     * MORPH_WEIGHT 提供的默认变形权重。
     */
    weights: number[];
    /** 内联 source（source id -> 原始位置数据）或引用 geometry/controller id。 */
    targetSources: Array<
        | {
            /** 内联来源标记。 */
            kind: "inline";
            /** 内联目标位置数据源。 */
            source: RawFloatSource;
            /** 内联 source 的 id。 */
            sourceId: string;
        }
        | {
            /** 引用来源标记。 */
            kind: "reference";
            /** 被引用的 geometry 或 controller 的 id。 */
            id: string;
        }
    >;
}

interface ControllerInfo {
    /**
     * 控制器的 id。
     */
    id: string;
    /**
     * 控制器名称。
     */
    name?: string;
    /**
     * 控制器类型（skin 或 morph）。
     */
    type: "skin" | "morph";
    /**
     * 控制器作用的原始 geometry id。
     */
    sourceRef: string;
    /**
     * skin 控制器解析结果（type 为 skin 时存在）。
     */
    skin?: SkinTemplate;
    /**
     * morph 控制器解析结果（type 为 morph 时存在）。
     */
    morph?: MorphTemplate;
}

interface CameraDef {
    /**
     * 相机 id。
     */
    id: string;
    /**
     * 相机名称。
     */
    name: string;
    /**
     * 投影类型（透视或正交）。
     */
    type: "perspective" | "orthographic";
    /**
     * 主视场角（度），透视相机优先取垂直视场角。
     */
    fieldOfView?: number;
    /**
     * 水平视场角（度，`<xfov>` 或由垂直视场角与宽高比换算）。
     */
    fieldOfViewX?: number;
    /**
     * 垂直视场角（度，`<yfov>` 或由水平视场角与宽高比换算）。
     */
    fieldOfViewY?: number;
    /**
     * 宽高比（`<aspect_ratio>`）。
     */
    aspectRatio?: number;
    /**
     * 近裁剪面距离（`<znear>`）。
     */
    nearPlane?: number;
    /**
     * 远裁剪面距离（`<zfar>`）。
     */
    farPlane?: number;
    /**
     * 正交相机水平放大倍数（`<xmag>`）。
     */
    xmag?: number;
    /**
     * 正交相机垂直放大倍数（`<ymag>`）。
     */
    ymag?: number;
}

interface LightDef {
    /**
     * 灯光 id。
     */
    id: string;
    /**
     * 灯光名称。
     */
    name: string;
    /**
     * 灯光类型（ambient、directional、point、spot）。
     */
    type: string;
    /**
     * 灯光颜色。
     */
    color: Vector3;
    /**
     * 灯光强度，未声明时默认为 1。
     */
    intensity: number;
    /**
     * 聚光灯外角（度，来自 falloff_angle）。
     */
    coneAngle?: number;
    /**
     * 聚光灯内角（度）。
     */
    innerConeAngle?: number;
    /**
     * 衰减类型（COLLADA 扩展字段）。
     */
    decayType?: number;
    /**
     * 是否投射阴影，解析时默认 true。
     */
    castShadows?: boolean;
    /** 允许保存解析过程中附加的扩展字段。 */
    [key: string]: any;
}

interface ParsedSourceStream {
    /**
     * source 的 id。
     */
    id: string;
    /**
     * source 名称。
     */
    name?: string;
    /**
     * 解析后的原始数值数组。
     */
    values: Float64Array;
    /**
     * accessor 起始元素偏移。
     */
    offset: number;
    /**
     * accessor 的步长（每个元素占用的分量数）。
     */
    stride: number;
    /**
     * accessor 声明的元素数量。
     */
    count: number;
    /**
     * 每个组件在 param 列表中的来源索引（重排后）。
     */
    componentIndices: number[];
    /**
     * accessor 的 param 名称列表。
     */
    paramNames: (string | undefined)[];
    /**
     * 每个元素可用的连续分量数量（等于 accessor stride）。
     */
    componentCount: number;
}

interface GeometryTemplate {
    /**
     * geometry 的 id。
     */
    id: string;
    /**
     * geometry 名称。
     */
    name: string;
    /**
     * 构建完成的网格模板。
     */
    mesh: Mesh;
    /** 原始 `<vertices>` 的 POSITION 顶点数量（未去重），用于 skin/morph 对齐校验。 */
    rawVertexCount: number;
    /**
     * 按原始顶点索引排列的 POSITION 坐标（每顶点 3 个分量）。
     */
    basePositions: Float64Array;
    /** 凸包计算使用的原始点集（spline 使用控制点；缺省使用 basePositions）。 */
    hullPoints?: Float64Array;
    /**
     * 原始顶点索引到输出网格顶点索引的映射（-1 表示未输出）。
     */
    rawToOutputVertex: Int32Array;
    /**
     * 输出网格顶点索引到原始顶点索引的映射。
     */
    outputToRawVertex: Int32Array;
    /**
     * geometry 上 `<extra>` 提取出的可序列化元数据。
     */
    extras?: any;
}

interface NodeRecord {
    /**
     * 该记录对应的 `<node>` 元素。
     */
    nodeEl: XmlElement;
    /**
     * 节点在 sceneNodes 数组中的索引。
     */
    sceneIndex: number;
    /**
     * 父节点的 sceneIndex；根节点为 undefined。
     */
    parentIndex?: number;
    /**
     * 按文档顺序解析出的变换项列表。
     */
    items: NodeTransformItem[];
    /**
     * 局部变换矩阵（16 元素，行向量约定）。
     */
    local: Float32Array;
    /**
     * 世界变换矩阵（16 元素，行向量约定）。
     */
    world: Float32Array;
    /**
     * 节点名称（name 属性，缺省回退到 id）。
     */
    name: string;
    /**
     * 节点 id（若有）。
     */
    id?: string;
    /**
     * 带作用域前缀的 sid，用于骨骼/目标查找。
     */
    scopedSid?: string;
}

interface PendingSkinInstance {
    /**
     * 待蒙皮的网格在 model.meshes 中的索引。
     */
    meshIndex: number;
    /**
     * 最外层 skin 控制器 id。
     */
    controllerId: string;
    /**
     * 解析后的 skin 模板。
     */
    skin: SkinTemplate;
    /**
     * 被蒙皮的原始 geometry 模板 id。
     */
    geometryTemplateId: string;
    /** controller 链中全部 skin controller id（outer -> inner）。 */
    controllerIds?: string[];
}

interface ResolvedSkinTable {
    /**
     * skin 控制器 id。
     */
    controllerId: string;
    /**
     * 该控制器的 skin 模板。
     */
    skin: SkinTemplate;
    /**
     * 局部关节索引到全局关节（JointInfo）索引的映射。
     */
    localToGlobal: number[];
    /**
     * 每个局部关节对应的节点 sceneIndex。
     */
    localSceneIndices: number[];
    /**
     * 每个局部关节的名称。
     */
    localJointNames: string[];
}

interface SceneState {
    /**
     * 输出到 Model.scene 的场景节点列表。
     */
    sceneNodes: SceneNode[];
    /**
     * 所有节点记录（索引与 sceneNodes 一一对应）。
     */
    nodeRecords: NodeRecord[];
    /**
     * `<node>` 元素到其节点记录列表的映射（同一元素可被多次实例化）。
     */
    recordsByElement: Map<XmlElement, NodeRecord[]>;
    /**
     * sceneIndex 到节点记录的映射。
     */
    recordsBySceneIndex: Map<number, NodeRecord>;
    /**
     * 节点 id 到节点记录列表的索引。
     */
    nodeLookupById: Map<string, NodeRecord[]>;
    /**
     * 节点 sid 到节点记录列表的索引。
     */
    nodeLookupBySid: Map<string, NodeRecord[]>;
    /**
     * 节点名称到节点记录列表的索引。
     */
    nodeLookupByName: Map<string, NodeRecord[]>;
    /**
     * 等待在场景建好后处理的蒙皮实例。
     */
    pendingSkins: PendingSkinInstance[];
    /**
     * 已解析的 skin 表（按控制器 id 缓存）。
     */
    resolvedSkins: Map<string, ResolvedSkinTable>;
    /**
     * 关节 sceneIndex 到全局关节索引列表的映射。
     */
    jointSceneToGlobals: Map<number, number[]>;
    /**
     * 全局关节信息列表（供蒙皮数据引用）。
     */
    globalJointInfos: JointInfo[];
    /**
     * 场景蒙皮数据（存在 skin 时构建）。
     */
    skinningData?: SkinningData;
}

interface ParseContext {
    /**
     * 正在构建的模型对象。
     */
    model: Model;
    /**
     * 写入 model.metadata 的解析元数据。
     */
    metadata: Record<string, any>;
    /**
     * 解析过程中收集的警告信息（去重）。
     */
    warnings: string[];
    /**
     * 解析过程中记录的功能限制说明（去重）。
     */
    limitations: string[];
    /**
     * 文档内全部 id 到 XML 元素的索引。
     */
    idIndex: Map<string, XmlElement>;
    /**
     * 已解析的图片表（按 id）。
     */
    images: Map<string, ParsedImage>;
    /**
     * 已解析的效果表（按 id）。
     */
    effects: Map<string, ParsedEffect>;
    /**
     * 材质 id 到材质名称的映射。
     */
    materialNameById: Map<string, string>;
    /**
     * 已解析的几何体模板表（按 id）。
     */
    geometries: Map<string, GeometryTemplate>;
    /**
     * 不支持的几何体 id 到其元素类型的映射。
     */
    unsupportedGeometries: Map<string, string>;
    /**
     * 已解析的控制器表（按 id）。
     */
    controllers: Map<string, ControllerInfo>;
    /**
     * 已解析的相机表（按 id）。
     */
    cameras: Map<string, CameraDef>;
    /**
     * 已解析的灯光表（按 id）。
     */
    lights: Map<string, LightDef>;
    /**
     * 场景构建状态（进入 processScene 后设置）。
     */
    scene?: SceneState;
    /**
     * 网格名称去重计数，用于生成唯一名称。
     */
    meshNameCounts: Map<string, number>;
    /**
     * 追加一条去重的警告信息。
     * @param message 警告文本。
     */
    addWarning(message: string): void;
    /**
     * 追加一条去重的功能限制说明。
     * @param message 限制说明文本。
     */
    addLimitation(message: string): void;
}

/**
 * 创建整次解析共享的上下文，初始化各 id 索引表、警告/限制集合，并挂载到 model.metadata。
 * @param model 待填充的模型对象。
 * @param metadata 写入 model.metadata 的对象。
 * @param idIndex 文档内 id 到元素的索引。
 */
function createParseContext(model: Model, metadata: Record<string, any>, idIndex: Map<string, XmlElement>): ParseContext {
    const warnings: string[] = [];
    const limitations: string[] = [];
    const warningSet = new Set<string>();
    const limitationSet = new Set<string>();
    metadata.warnings = warnings;
    metadata.limitations = limitations;
    return {
        model,
        metadata,
        warnings,
        limitations,
        idIndex,
        images: new Map(),
        effects: new Map(),
        materialNameById: new Map(),
        geometries: new Map(),
        unsupportedGeometries: new Map(),
        controllers: new Map(),
        cameras: new Map(),
        lights: new Map(),
        meshNameCounts: new Map(),
        /**
         * 添加去重警告：若相同警告尚未记录则追加到 warnings 与 metadata.warnings。
         * @param message 警告文本。
         */
        addWarning(message: string): void {
            if (warningSet.has(message)) return;
            warningSet.add(message);
            warnings.push(message);
        },
        /**
         * 添加去重的功能限制说明，同时写入 metadata.limitations。
         * @param message 限制说明文本。
         */
        addLimitation(message: string): void {
            if (limitationSet.has(message)) return;
            limitationSet.add(message);
            limitations.push(message);
        }
    };
}

// ---------------------------------------------------------------------------
// COLLADA spline / NURBS / Bezier / B-spline 几何
// ---------------------------------------------------------------------------

interface DaeSplineDescriptor {
    /**
     * 样条类型：`curve` 表示一维参数曲线，`surface` 表示二维参数曲面（由 `v` 方向次数/节点/计数、元素名或 `type` 推导）。
     */
    kind: "curve" | "surface";
    /**
     * 规范化后的数学表示类型：`nurbs`（NURBS/B-spline，使用节点向量）、`bezier`、`bezier_piecewise`、`linear`、`cardinal`、`hermite` 或 `tcb`，决定求值路径；类型声明中的 `bspline` 目前由解析器归入 `nurbs`。
     */
    representation: "nurbs" | "bezier" | "bspline" | "linear" | "cardinal" | "hermite" | "bezier_piecewise" | "tcb";
    /**
     * 基函数次数：曲线为其曲线次数，曲面为 `max(degreeU, degreeV)`。
     */
    degree: number;
    /**
     * `u` 方向基函数次数；曲线时即曲线次数。
     */
    degreeU: number;
    /**
     * `v` 方向基函数次数；曲线固定为 0。
     */
    degreeV: number;
    /**
     * 控制顶点列表，每项为 `[x, y, z]`，优先取自 `POSITION` 输入（否则按名称或分量数回退）；曲面按 `j * uCount + i` 行主序展开。
     */
    controlPoints: number[][];
    /**
     * 与控制点一一对应的齐次权重，缺失或不足时按 1 补齐、过长时截断，并校验为正有限数。
     */
    weights: number[];
    /**
     * 是否存在不等于 1 的权重（有理表示标记），由 `weights` 实际内容推导，而非直接照搬 XML 的 `rational` 属性。
     */
    rational: boolean;
    /**
     * 已展开并校验的节点向量；曲线用于求值，曲面时保存 `knotsU` 的副本，非 NURBS 表示会被清空。
     */
    knots: number[];
    /**
     * `u` 方向已展开的节点向量（曲面求值使用；曲线输入 `knots_u` 时会作为 `knots` 的回退）；非 NURBS 表示为空。
     */
    knotsU: number[];
    /**
     * 曲面 `v` 方向已展开的节点向量；曲线为空。
     */
    knotsV: number[];
    /**
     * 文档中给出的 `knots` 原始重数列表（可选），用于保留压缩节点信息；实际求值使用展开后的 `knots`。
     */
    multiplicities?: number[];
    /**
     * `u` 方向未展开的节点重数列表（文档提供时存在，曲面求值会先展开到 `knotsU`）。
     */
    multiplicitiesU?: number[];
    /**
     * `v` 方向未展开的节点重数列表（文档提供时存在，曲面求值会先展开到 `knotsV`）。
     */
    multiplicitiesV?: number[];
    /**
     * 是否闭合：曲线由 `closed`/`periodic` 属性与周期状态推出，曲面为 `closedU || closedV`；闭合曲线采样时首尾段可环绕。
     */
    closed: boolean;
    /**
     * 是否周期：曲线为周期标记，曲面为 `periodicU || periodicV`；周期轴求值时会环绕扩展控制点。
     */
    periodic: boolean;
    /**
     * 曲面 `u` 方向是否闭合；曲线恒为 `false`。
     */
    closedU: boolean;
    /**
     * 曲面 `v` 方向是否闭合；曲线恒为 `false`。
     */
    closedV: boolean;
    /**
     * 曲面 `u` 方向是否周期（求值时扩展 `2 * degreeU` 个环绕控制点）；曲线恒为 `false`。
     */
    periodicU: boolean;
    /**
     * 曲面 `v` 方向是否周期（求值时扩展 `2 * degreeV` 个环绕控制点）；曲线恒为 `false`。
     */
    periodicV: boolean;
    /**
     * 曲线为控制点总数；曲面为 `u` 方向控制点网格数，满足 `uCount * vCount === controlPoints.length`。
     */
    uCount: number;
    /**
     * 曲面 `v` 方向控制点网格数；曲线固定为 1。
     */
    vCount: number;
    /**
     * 参数定义域；求值前会把 `u`（以及曲面的 `v`）钳制到该范围，缺省值依表示类型与节点取值推导。
     */
    domain: {
        /**
         * `u` 参数下界；非周期 NURBS 默认取首个有效节点（曲线 `knots[degree]`、曲面 `knotsU[degreeU]`），其余情况默认 0。
         */
        uMin: number;
        /**
         * `u` 参数上界；非周期 NURBS 默认取最后一个有效节点，周期 NURBS 默认取控制点数（曲线）或 `uCount`（曲面），其他表示默认 1 或分段数。
         */
        uMax: number;
        /**
         * `v` 参数下界；曲线固定为 0，非周期 NURBS 曲面默认取 `knotsV[degreeV]`，周期时为 0。
         */
        vMin: number;
        /**
         * `v` 参数上界；曲线固定为 1，NURBS 曲面默认取最后有效节点（周期时取 `vCount`），其余曲面表示默认 1。
         */
        vMax: number;
    };
    /**
     * 可选的逐段插值类型表，来自 COLLADA 1.4.1 的 `INTERPOLATION` 输入；每段为 `LINEAR`、`LINEAR_NORM`、`STEP`、`BEZIER`、`CARDINAL`、`HERMITE` 或 `BSPLINE`。
     */
    segmentInterpolations?: DaeInterpolation[];
    /**
     * 曲面参数空间（UV）的修剪环列表，网格化时用 `earcut` 三角化；每项含一个外环和若干孔环。
     */
    trimLoops?: Array<{
        /**
         * 修剪环的外边界 UV 点列，每点为 `[u, v]`，至少 3 个点。
         */
        outer: number[][];
        /**
         * 修剪环的孔洞 UV 点列列表，每项为至少 3 个 `[u, v]` 点的环。
         */
        holes: number[][][];
    }>;
    /**
     * `u` 方向采样分段数（来自 `u_samples` 等属性，否则继承通用 `segments`/`steps`/`resolution`）；0 表示由跨度自适应，显式值须为 1..4096。
     */
    uSamples: number;
    /**
     * 曲面 `v` 方向采样分段数；0 表示由跨度自适应，显式值须为 1..4096。
     */
    vSamples: number;
    /**
     * 可选的材质引用（取自 spline 或 `control_vertices` 的 `material` 属性），采样生成的面会带上该引用。
     */
    material?: string;
    /** 参与求值的控制顶点数量（POSITION source 的 count），与权重、切线表等按索引一一对应。 */
    controlPointCount: number;
    /** 控制顶点上的 TEXCOORD/UV 控制网（若提供，则与几何使用同一基函数求值）。 */
    textureControlPoints?: number[][];
    /** COLLADA 1.4.1 control_vertices 的切线/TCB 辅助数据（用于 BEZIER/HERMITE/CARDINAL/TCB 分段）。 */
    tangentData?: {
        /**
         * 按控制点索引的入口切线表，每项 `[x, y, z]`，来自 `IN_TANGENT` 输入；用于 `BEZIER` 的后控制点与 `HERMITE` 段终点切线。
         */
        inTangents?: number[][];
        /**
         * 按控制点索引的出口切线表，每项 `[x, y, z]`，来自 `OUT_TANGENT` 输入；用于 `BEZIER` 的前控制点与 `HERMITE` 段起点切线。
         */
        outTangents?: number[][];
        /**
         * TCB 分段参数表，每项 `[tension, continuity, bias]`，来自 `TCB` 输入，仅在 `representation === "tcb"` 时参与切线计算。
         */
        tcb?: number[][];
        /**
         * 曲线整体张力值（来自 `tension` 属性）；普通 `CARDINAL` 分段按 `1 - tension` 缩放切线，缺省相当于 0。
         */
        tension?: number;
    };
}

/**
 * 解析样条布尔属性文本：去除首尾空白并忽略大小写，把 `true`/`1` 解析为真、`false`/`0` 解析为假，其他内容或缺失时返回回退值。
 * @param value 原始属性文本，可为 `undefined`。
 * @param fallback 文本缺失或无法识别时返回的默认布尔值。
 * @returns 解析得到的布尔值，或 `fallback`。
 */
function parseSplineBool(value: string | undefined, fallback: boolean): boolean {
    if (value === undefined) return fallback;
    const normalized = value.trim().toLowerCase();
    if (normalized === "true" || normalized === "1") return true;
    if (normalized === "false" || normalized === "0") return false;
    return fallback;
}

/**
 * 把空白分隔的浮点文本解析为数组，空文本直接返回空数组；非法数值片段由 `parseFloatNumbers` 结合 `context` 报错。
 * @param text 待解析的数值文本（通常来自 XML 元素文本或属性）。
 * @param context 用于错误信息的定位上下文。
 * @returns 按文本顺序排列的浮点数数组；空文本时为 `[]`。
 */
function parseSplineFloatList(text: string, context: string): number[] {
    const trimmed = text.trim();
    if (trimmed.length === 0) return [];
    return Array.from(parseFloatNumbers(trimmed, context));
}

/**
 * 把空白分隔的重数文本解析为非负整数数组：先按浮点解析，逐项要求四舍五入后误差不超过 `1e-9` 且非负，否则通过 `fail` 报错；空文本返回空数组。
 * @param text 待解析的重数文本。
 * @param context 用于报错提示的上下文前缀。
 * @returns 非负整数数组；空文本时为 `[]`。
 */
function parseSplineIntList(text: string, context: string): number[] {
    const trimmed = text.trim();
    if (trimmed.length === 0) return [];
    const floats = parseFloatNumbers(trimmed, context);
    const result: number[] = [];
    for (let i = 0; i < floats.length; i++) {
        const rounded = Math.round(floats[i]);
        if (Math.abs(floats[i] - rounded) > 1e-9 || rounded < 0) {
            fail(context, `重数/multiplicity 必须是非负整数，实际为 ${floats[i]}。`);
        }
        result.push(rounded);
    }
    return result;
}

/**
 * 按元素顺序从数值 source 中读取每个元素的前 `componentCount` 个连续分量（从分量 0 开始），展平为一维数组。
 * @param source 已解析的数值 source（含 `offset`、`stride`、`count` 与 `values`）。
 * @param componentCount 每个元素要读取的连续分量数量。
 * @returns 长度为 `source.count * componentCount` 的一维浮点数组。
 */
function readSplineSourceFloats(
    source: RawFloatSource,
    componentCount: number
): number[] {
    const result: number[] = [];
    for (let i = 0; i < source.count; i++) {
        for (let c = 0; c < componentCount; c++) {
            result.push(readRawFloat(source, i, c));
        }
    }
    return result;
}

/**
 * 按 `localNames` 给出的优先级，查找 `parent` 下首个文本非空的直接子元素并将其解析为浮点列表；都不存在或为空文本时返回 `undefined`。
 * @param parent 要查找直接子元素的父 XML 元素。
 * @param localNames 候选子元素的本地名列表，按优先级尝试（如 `knots_u`、`knotsU`、`u_knots`）。
 * @param context 用于错误信息的上下文前缀。
 * @returns 解析出的浮点数组；未找到有效子元素时为 `undefined`。
 */
function findSplineChildFloats(
    parent: XmlElement,
    localNames: string[],
    context: string
): number[] | undefined {
    for (const name of localNames) {
        const el = child(parent, name);
        if (el) {
            const text = getXmlText(el).trim();
            if (text.length > 0) return parseSplineFloatList(text, `${context}/${name}`);
        }
    }
    return undefined;
}

/**
 * 按 `localNames` 给出的优先级，查找 `parent` 下首个文本非空的直接子元素并解析为非负整数列表；都不存在或为空文本时返回 `undefined`。
 * @param parent 要查找直接子元素的父 XML 元素。
 * @param localNames 候选子元素的本地名列表，按优先级尝试（如 `multiplicities`、`multiplicity`）。
 * @param context 用于错误信息的上下文前缀。
 * @returns 解析出的非负整数数组；未找到有效子元素时为 `undefined`。
 */
function findSplineChildInts(
    parent: XmlElement,
    localNames: string[],
    context: string
): number[] | undefined {
    for (const name of localNames) {
        const el = child(parent, name);
        if (el) {
            const text = getXmlText(el).trim();
            if (text.length > 0) return parseSplineIntList(text, `${context}/${name}`);
        }
    }
    return undefined;
}

/**
 * 展开带重数的节点向量：无重数时原样返回；重数与节点等长时按重数逐项重复；重数之和等于节点数时视为已展开并原样返回；其余不匹配情况调用 `fail`；无节点时返回空数组。
 * @param knots 紧凑或已展开的节点值列表；为 `undefined` 时返回空节点数组。
 * @param multiplicities 与节点对应的重数列表（可选）。
 * @param context 节点数量与重数不匹配时用于报错的上下文。
 * @returns 含展开后 `knots` 的对象；提供重数时另带展开后的节点总数 `multiplicitySum`。
 */
function expandSplineKnots(
    knots: number[] | undefined,
    multiplicities: number[] | undefined,
    context: string
): {
    /**
     * 展开后的最终节点向量（由 `expandSplineKnots` 返回）；无节点输入时为空数组。
     */
    knots: number[];
    /**
     * 可选的展开后节点总数，仅在提供重数时出现：重数与节点等长时为按重数展开的长度，否则为重数之和。
     */
    multiplicitySum?: number;
} {
    if (!knots) return { knots: [] };
    if (!multiplicities) return { knots };
    if (multiplicities.length === knots.length) {
        const expanded: number[] = [];
        for (let i = 0; i < knots.length; i++) {
            for (let k = 0; k < multiplicities[i]; k++) expanded.push(knots[i]);
        }
        return { knots: expanded, multiplicitySum: expanded.length };
    }
    const sum = multiplicities.reduce((total, value) => total + value, 0);
    if (sum === knots.length) return { knots, multiplicitySum: sum };
    fail(context, `knots 数量 ${knots.length} 与 multiplicities 数量 ${multiplicities.length} 不匹配（重数和 ${sum}）。`);
}

/**
 * 按 `sources` 的插入顺序，以 `id` 与 `source.name` 拼接成标签并逐一测试 `patterns` 中的正则，返回首个匹配的数值 source；无匹配时返回 `undefined`。
 * @param sources 从 id 到数值 source 的映射表。
 * @param patterns 按顺序尝试的匹配正则列表。
 * @returns 首个匹配的 `RawFloatSource`；没有匹配时为 `undefined`。
 */
function findSplineSourceByPattern(
    sources: Map<string, RawFloatSource>,
    patterns: RegExp[]
): RawFloatSource | undefined {
    for (const [id, source] of sources) {
        const label = `${id} ${source.name ?? ""}`;
        if (patterns.some(pattern => pattern.test(label))) return source;
    }
    return undefined;
}

/**
 * 为非周期 B-spline/NURBS 生成钳制（clamped）均匀节点向量：首尾各重复 `degree + 1` 个 `0` 和 `1`，中间 `count - degree - 1` 个节点取 `i / (interior + 1)`。
 * @param count 控制点数量 `n`。
 * @param degree 样条次数 `p`。
 * @returns 长度为 `count + degree + 1`、取值范围 `[0, 1]` 的节点向量。
 */
function generateClampedUniformKnots(count: number, degree: number): number[] {
    const knots: number[] = [];
    for (let i = 0; i <= degree; i++) knots.push(0);
    const interior = count - degree - 1;
    for (let i = 1; i <= interior; i++) knots.push(i / (interior + 1));
    for (let i = 0; i <= degree; i++) knots.push(1);
    return knots;
}

/**
 * 递归扫描 spline 元素下的 `trim`/`trimming`/`trim_loop`，解析每个修剪环的 UV 外环与孔洞（支持 `points`/`coordinates`/`uv` 属性、内嵌数组文本及 `source`）；只保留外环至少 3 点的环，并忽略不足 3 点的孔，未找到有效环时返回 `undefined`。
 * @param splineEl 待扫描的样条 XML 元素。
 * @param context 错误定位用的上下文前缀（如 `geometry #id/spline`）。
 * @returns 修剪环数组（每项含 `outer` 与 `holes`）；没有有效外环时为 `undefined`。
 */
function parseSplineTrimLoops(splineEl: XmlElement, context: string): Array<{
    /**
     * 该修剪元素解析出的外环 UV 点列，每项为 `[u, v]`，至少 3 个点。
     */
    outer: number[][];
    /**
     * 该修剪元素下收集到的有效孔洞环列表，每个孔环至少 3 个 `[u, v]` 点。
     */
    holes: number[][][];
}> | undefined {
    const readLoopPoints =
        /**
         * 从 `trim`/`hole` 元素读取有序 UV 点列：依次尝试 `points`/`coordinates`/`uv` 属性、`p`/`float_array`/`points`/`coordinates`/`texcoord` 子元素文本以及 `source` 输入；只接受偶数个且至少 6 个浮点数（两两组成 `[u, v]`），无有效数据时返回空数组。
         * @param loopEl 承载环点的修剪环或孔洞 XML 元素。
         * @returns 解析出的 `[u, v]` 点数组；没有有效数据时为 `[]`。
         */
        (loopEl: XmlElement): number[][] => {
        const attrPoints = attr(loopEl, "points") ?? attr(loopEl, "coordinates") ?? attr(loopEl, "uv");
        if (attrPoints) {
            const values = parseSplineFloatList(attrPoints, `${context}/trim@points`);
            if (values.length >= 6 && values.length % 2 === 0) {
                const pts: number[][] = [];
                for (let i = 0; i < values.length; i += 2) pts.push([values[i], values[i + 1]]);
                return pts;
            }
        }
        for (const nestedName of ["p", "float_array", "points", "coordinates", "texcoord"]) {
            for (const nested of children(loopEl, nestedName)) {
                const text = getXmlText(nested).trim();
                if (!text) continue;
                const values = parseSplineFloatList(text, `${context}/trim/${nestedName}`);
                if (values.length >= 6 && values.length % 2 === 0) {
                    const pts: number[][] = [];
                    for (let i = 0; i < values.length; i += 2) pts.push([values[i], values[i + 1]]);
                    return pts;
                }
            }
        }
        for (const sourceEl of children(loopEl, "source")) {
            const source = parseRawFloatSource(sourceEl, `${context}/trim/`, new Map(), 2);
            if (source.componentCount >= 2 && source.count >= 3) {
                const pts: number[][] = [];
                for (let i = 0; i < source.count; i++) {
                    pts.push([readRawFloat(source, i, 0), readRawFloat(source, i, 1)]);
                }
                return pts;
            }
        }
        return [];
    };
    const trimEls: XmlElement[] = [];
    const stack: Array<{
        /**
         * 递归回溯栈中保存的当前待检查 XML 元素。
         */
        el: XmlElement;
        /**
         * 标记当前元素是否已处于某个修剪环/孔洞子树内，避免把嵌套子元素重复当作独立修剪环收集。
         */
        inTrim: boolean;
    }> = [...splineEl.children].reverse().map(el => ({ el, inTrim: false }));
    while (stack.length > 0) {
        const { el, inTrim } = stack.pop()!;
        const lower = el.localName.toLowerCase();
        const isHole = /hole/.test(lower);
        const isTrim = !isHole && (/^trim/.test(lower) || /trimming/.test(lower) || lower === "trim_loop");
        if (isTrim && !inTrim) trimEls.push(el);
        const nextInTrim = inTrim || isTrim || isHole;
        if (isTrim && !inTrim) {
            // 不继续向 trim 元素内部压入普通探查（其内部由 readLoopPoints 处理），但保留 hole 探查。
            for (let i = el.children.length - 1; i >= 0; i--) {
                const nested = el.children[i];
                if (/hole|trim/i.test(nested.localName)) stack.push({ el: nested, inTrim: true });
            }
            continue;
        }
        if (isHole) continue;
        for (let i = el.children.length - 1; i >= 0; i--) stack.push({ el: el.children[i], inTrim: nextInTrim });
    }
    const result: Array<{
        /**
         * 通过点数校验的外环 UV 点列（至少 3 个 `[u, v]` 点），随修剪结果返回。
         */
        outer: number[][];
        /**
         * 该有效修剪环收集到的孔洞 UV 点列列表，每个孔至少 3 点。
         */
        holes: number[][][];
    }> = [];
    for (const trimEl of trimEls) {
        const outer = readLoopPoints(trimEl);
        if (outer.length < 3) continue;
        const holes: number[][][] = [];
        const holeEls = trimEl.children.filter(nested => /hole/i.test(nested.localName));
        for (const holeEl of holeEls) {
            const hole = readLoopPoints(holeEl);
            if (hole.length >= 3) holes.push(hole);
        }
        result.push({ outer, holes });
    }
    return result.length > 0 ? result : undefined;
}

/**
 * 解析单个 COLLADA 样条/曲面元素，归一化控制顶点、权重、UV 控制网、节点与重数、次数、定义域、闭合/周期、切线/TCB、修剪环和采样设置，校验并补全默认值后返回 `DaeSplineDescriptor`。
 * @param splineEl 待解析的样条元素（`<spline>`、`<nurbs>`、`<curve>`、`<surface>` 等）。
 * @param geometryId 所属 `<geometry>` 的 id，用于构造 `geometry #id/...` 错误上下文。
 * @param context 解析上下文，提供 `idIndex`、去重警告与元数据存储。
 * @returns 规范化的样条描述符；可恢复的配置偏差写入警告，致命错误通过 `fail` 抛出。
 */
function parseSplineDescriptor(
    splineEl: XmlElement,
    geometryId: string,
    context: ParseContext
): DaeSplineDescriptor {
    const baseContext = `geometry #${geometryId}/${splineEl.localName}`;
    const sources = new Map<string, RawFloatSource>();
    for (const sourceEl of children(splineEl, "source")) {
        try {
            const source = parseRawFloatSource(sourceEl, `${baseContext}/`, context.idIndex, 1);
            if (sources.has(source.id)) fail(baseContext, `重复的 source id "${source.id}"。`);
            sources.set(source.id, source);
        } catch (error) {
            // INTERPOLATION 等 Name_array/IDREF_array source 不作为数值 source；在 INTERPOLATION 解析分支读取。
            const nonNumeric = sourceEl.children.some(childEl =>
                childEl.localName === "Name_array" || childEl.localName === "IDREF_array"
            );
            if (!nonNumeric) throw error;
        }
    }
    // 某些扩展把 source 放在 <nurbs>/<spline> 的直接子级之外（例如 <geometry><spline><curve>...）；一并收集。
    const collectNestedSources =
        /**
         * 深度优先收集 `el` 子树中的 `<source>`（跳过 `<extra>` 子树），把尚未登记的 id 尝试解析为 `RawFloatSource` 放入闭包内的 `sources` 映射；辅助 source 解析失败时静默忽略，真正引用时再由解析流程报错。
         * @param el 递归扫描的当前 XML 元素，首次调用传入 spline 元素。
         */
        (el: XmlElement): void => {
        for (const nested of el.children) {
            if (nested.localName === "source") {
                const id = optionalText(attr(nested, "id"));
                if (id && !sources.has(id)) {
                    try {
                        sources.set(id, parseRawFloatSource(nested, `${baseContext}/`, context.idIndex, 1));
                    } catch {
                        // 忽略无法解析的辅助 source，真正引用时再报错。
                    }
                }
            } else if (nested.localName !== "extra") {
                collectNestedSources(nested);
            }
        }
    };
    collectNestedSources(splineEl);

    const controlVerticesEl = (() => {
        const stack: XmlElement[] = [...splineEl.children].reverse();
        while (stack.length > 0) {
            const el = stack.pop()!;
            if (el.localName === "control_vertices" || el.localName === "control_vertex") return el;
            for (let i = el.children.length - 1; i >= 0; i--) stack.push(el.children[i]);
        }
        return undefined;
    })();
    const inputContainer = controlVerticesEl ?? splineEl;
    const inputs = new Map<string, string>();
    for (const inputEl of children(inputContainer, "input")) {
        const semantic = (attr(inputEl, "semantic") ?? "").toUpperCase();
        const sourceRef = stripIdRef(attr(inputEl, "source") ?? "");
        if (semantic && sourceRef && !inputs.has(semantic)) inputs.set(semantic, sourceRef);
    }
    const resolveInputSource =
        /**
         * 按 `input` 语义名查找已声明的 source 引用，并从局部 source 映射解析为 `RawFloatSource`；未声明该语义返回 `undefined`，已声明但 source 缺失则通过 `fail` 报错。
         * @param semantic 大写的 COLLADA input 语义名（如 `POSITION`、`TEXCOORD`、`WEIGHT`、`KNOTS_U`）。
         * @returns 对应的数值 source；该语义没有 input 声明时为 `undefined`。
         */
        (semantic: string): RawFloatSource | undefined => {
        const ref = inputs.get(semantic);
        if (!ref) return undefined;
        const source = sources.get(ref);
        if (!source) fail(baseContext, `input semantic="${semantic}" 引用的 source #${ref} 不存在。`);
        return source;
    };

    let positionSource = resolveInputSource("POSITION");
    if (!positionSource) {
        positionSource = findSplineSourceByPattern(sources, [/position|control|point|\bcv\b|vertex/i])
            ?? Array.from(sources.values()).find(source => source.componentCount >= 3);
    }
    if (!positionSource || positionSource.componentCount < 3) {
        fail(baseContext, "spline 缺少可用的 POSITION 控制顶点 source。");
    }
    const controlPointCount = positionSource.count;
    if (controlPointCount === 0) fail(baseContext, "spline 的 POSITION source 不包含控制顶点。");
    if (controlPointCount > 65536) fail(baseContext, `控制顶点数量 ${controlPointCount} 过大。`);
    const controlPoints: number[][] = [];
    const weightsFromPosition: number[] = [];
    const positionParamFourth = (positionSource.paramNames[3] ?? "").toUpperCase();
    const homogeneous = parseSplineBool(attr(splineEl, "rational") ?? attr(splineEl, "homogeneous"), false)
        || positionSource.componentCount >= 4 && (positionParamFourth === "W" || positionParamFourth === "WEIGHT");
    for (let i = 0; i < controlPointCount; i++) {
        controlPoints.push([
            readRawFloat(positionSource, i, 0),
            readRawFloat(positionSource, i, 1),
            readRawFloat(positionSource, i, 2)
        ]);
        weightsFromPosition.push(positionSource.componentCount >= 4 ? readRawFloat(positionSource, i, 3) : 1);
    }

    let weights: number[] | undefined;
    const weightSource = resolveInputSource("WEIGHT") ?? resolveInputSource("WEIGHTS")
        ?? findSplineSourceByPattern(sources, [/^weights?$/i, /\bweights?\b/i]);
    const weightEl = child(splineEl, "weights") ?? child(splineEl, "weight");
    if (weightEl) {
        weights = parseSplineFloatList(getXmlText(weightEl), `${baseContext}/weights`);
    } else if (weightSource && weightSource !== positionSource) {
        weights = readSplineSourceFloats(weightSource, 1);
        if (weightSource.componentCount >= 2 && weights.length < controlPointCount) {
            weights = readSplineSourceFloats(weightSource, weightSource.componentCount);
        }
    } else if (homogeneous && weightsFromPosition.some(w => w !== 1)) {
        weights = weightsFromPosition.slice();
    }
    if (!weights || weights.length === 0) weights = new Array(controlPointCount).fill(1);
    if (weights.length < controlPointCount) {
        context.addWarning(`${baseContext}: weights 数量 ${weights.length} 少于控制点数 ${controlPointCount}，缺失部分按 1 处理。`);
        while (weights.length < controlPointCount) weights.push(1);
    }
    if (weights.length > controlPointCount) weights = weights.slice(0, controlPointCount);
    let weightsDifferFromOne = false;
    for (let i = 0; i < weights.length; i++) {
        if (!(weights[i] > 0) || !Number.isFinite(weights[i])) {
            fail(baseContext, `weights[${i}] 必须是正有限数，实际为 ${weights[i]}。`);
        }
        if (weights[i] !== 1) weightsDifferFromOne = true;
    }

    let textureControlPoints: number[][] | undefined;
    const uvSource = resolveInputSource("TEXCOORD") ?? resolveInputSource("TEXCOORD_0") ?? resolveInputSource("UV")
        ?? findSplineSourceByPattern(sources, [/texcoord|^uv$/i]);
    if (uvSource && uvSource !== positionSource && uvSource !== weightSource && uvSource.count === controlPointCount && uvSource.componentCount >= 2) {
        textureControlPoints = [];
        for (let i = 0; i < controlPointCount; i++) {
            textureControlPoints.push([readRawFloat(uvSource, i, 0), readRawFloat(uvSource, i, 1)]);
        }
    }

    // 节点向量 / 重数
    let knotSource = resolveInputSource("KNOTS") ?? findSplineSourceByPattern(sources, [/^knots?$/i, /knot.*?(vector)?$/i]);
    let knotsU = findSplineChildFloats(splineEl, ["knots_u", "knotsU", "u_knots"], baseContext);
    let knotsV = findSplineChildFloats(splineEl, ["knots_v", "knotsV", "v_knots"], baseContext);
    let knotsFlat = findSplineChildFloats(splineEl, ["knots", "knot_vector", "knotvector"], baseContext);
    const inputKnotsU = resolveInputSource("KNOTS_U") ?? resolveInputSource("KNOT_VECTOR_U");
    const inputKnotsV = resolveInputSource("KNOTS_V") ?? resolveInputSource("KNOT_VECTOR_V");
    if (inputKnotsU) knotsU = readSplineSourceFloats(inputKnotsU, inputKnotsU.componentCount);
    if (inputKnotsV) knotsV = readSplineSourceFloats(inputKnotsV, inputKnotsV.componentCount);
    if (!knotsFlat && knotSource) knotsFlat = readSplineSourceFloats(knotSource, knotSource.componentCount);
    let multiplicitiesFlat = findSplineChildInts(splineEl, ["multiplicities", "multiplicity"], baseContext);
    let multiplicitiesU = findSplineChildInts(splineEl, ["multiplicities_u", "multiplicitiesU", "u_multiplicities"], baseContext);
    let multiplicitiesV = findSplineChildInts(splineEl, ["multiplicities_v", "multiplicitiesV", "v_multiplicities"], baseContext);
    const inputMultU = resolveInputSource("MULTIPLICITIES_U");
    const inputMultV = resolveInputSource("MULTIPLICITIES_V");
    const inputMult = resolveInputSource("MULTIPLICITIES");
    if (inputMultU) multiplicitiesU = readSplineSourceFloats(inputMultU, 1).map(v => Math.round(v));
    if (inputMultV) multiplicitiesV = readSplineSourceFloats(inputMultV, 1).map(v => Math.round(v));
    if (!multiplicitiesFlat && inputMult) multiplicitiesFlat = readSplineSourceFloats(inputMult, 1).map(v => Math.round(v));

    // 次数 / 阶数
    const parseDegreeValue =
        /**
         * 解析次数属性或元素文本为 `1..64` 的整数；缺失或空文本返回 `undefined`，非整数或越界时通过 `fail` 抛错。
         * @param raw 原始次数文本（来自 `degree`、`degree_u`/`degree_v` 等属性或子元素），可为空。
         * @returns 合法的次数；无输入时为 `undefined`。
         */
        (raw: string | undefined): number | undefined => {
        if (raw === undefined || raw.trim().length === 0) return undefined;
        const value = parseFloatText(raw, `${baseContext}/degree`);
        if (!Number.isInteger(value) || value < 1 || value > 64) {
            fail(baseContext, `degree 必须是 1..64 的整数，实际为 ${raw}。`);
        }
        return value;
    };
    const parseOrderValue =
        /**
         * 解析 COLLADA 的阶数（order）文本为 `2..65` 的整数并换算成 degree（`order - 1`）；缺失或空文本返回 `undefined`，非法时通过 `fail` 抛错。
         * @param raw 原始阶数文本，可为 `undefined` 或空字符串。
         * @returns 换算后的次数（`order - 1`）；无输入时为 `undefined`。
         */
        (raw: string | undefined): number | undefined => {
        if (raw === undefined || raw.trim().length === 0) return undefined;
        const order = parseFloatText(raw, `${baseContext}/order`);
        if (!Number.isInteger(order) || order < 2 || order > 65) {
            fail(baseContext, `order 必须是 2..65 的整数，实际为 ${raw}。`);
        }
        return order - 1;
    };
    const degreeFlat = parseDegreeValue(attr(splineEl, "degree")) ?? parseOrderValue(attr(splineEl, "order"))
        ?? (child(splineEl, "degree") ? parseDegreeValue(getXmlText(child(splineEl, "degree")!)) : undefined);
    const degreeUAttr = parseDegreeValue(attr(splineEl, "degree_u") ?? attr(splineEl, "degreeU") ?? attr(splineEl, "u_degree"))
        ?? parseOrderValue(attr(splineEl, "order_u") ?? attr(splineEl, "u_order"))
        ?? (child(splineEl, "degree_u") || child(splineEl, "degreeU")
            ? parseDegreeValue(getXmlText((child(splineEl, "degree_u") ?? child(splineEl, "degreeU"))!))
            : undefined);
    const degreeVAttr = parseDegreeValue(attr(splineEl, "degree_v") ?? attr(splineEl, "degreeV") ?? attr(splineEl, "v_degree"))
        ?? parseOrderValue(attr(splineEl, "order_v") ?? attr(splineEl, "v_order"))
        ?? (child(splineEl, "degree_v") || child(splineEl, "degreeV")
            ? parseDegreeValue(getXmlText((child(splineEl, "degree_v") ?? child(splineEl, "degreeV"))!))
            : undefined);

    // 计数
    const parseCountValue =
        /**
         * 把 `u_count`/`v_count` 等计数文本解析为非负安全整数（经 `parseUnsignedInteger` 校验）；缺失或空文本返回 `undefined`，格式非法或超界时抛错。
         * @param raw 计数属性或子元素的原始文本。
         * @returns 非负整数计数；无输入时为 `undefined`。
         */
        (raw: string | undefined): number | undefined => {
        if (raw === undefined || raw.trim().length === 0) return undefined;
        return parseUnsignedInteger(raw, baseContext, "count");
    };
    let uCount = parseCountValue(attr(splineEl, "u_count") ?? attr(splineEl, "uCount") ?? attr(splineEl, "u_size") ?? attr(splineEl, "usize"))
        ?? (child(splineEl, "u_count") || child(splineEl, "uCount") ? parseCountValue(getXmlText((child(splineEl, "u_count") ?? child(splineEl, "uCount"))!)) : undefined);
    let vCount = parseCountValue(attr(splineEl, "v_count") ?? attr(splineEl, "vCount") ?? attr(splineEl, "v_size") ?? attr(splineEl, "vsize"))
        ?? (child(splineEl, "v_count") || child(splineEl, "vCount") ? parseCountValue(getXmlText((child(splineEl, "v_count") ?? child(splineEl, "vCount"))!)) : undefined);

    // 插值段类型（COLLADA 1.4.1 spline control_vertices/INTERPOLATION）
    let segmentNames: string[] | undefined;
    const interpRef = inputs.get("INTERPOLATION");
    if (interpRef) {
        const interpSourceEl = context.idIndex.get(interpRef);
        if (interpSourceEl && (interpSourceEl.localName === "source")) {
            try {
                const nameSource = parseRawNameSource(interpSourceEl, `${baseContext}/`, context.idIndex);
                segmentNames = [];
                for (let i = 0; i < nameSource.count; i++) {
                    segmentNames.push(nameSource.values[nameSource.offset + i * nameSource.stride]);
                }
            } catch {
                // 可能 INTERPOLATION 是数字 source，忽略。
            }
        } else {
            const local = splineEl.children.find(el => el.localName === "source" && attr(el, "id") === interpRef);
            if (local) {
                try {
                    const nameSource = parseRawNameSource(local, `${baseContext}/`, context.idIndex);
                    segmentNames = [];
                    for (let i = 0; i < nameSource.count; i++) {
                        segmentNames.push(nameSource.values[nameSource.offset + i * nameSource.stride]);
                    }
                } catch {
                    // 忽略
                }
            }
        }
    }
    const typeAttr = (attr(splineEl, "type") ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
    const isSurfaceExplicit = degreeVAttr !== undefined || knotsV !== undefined || vCount !== undefined
        || /surface/.test(splineEl.localName.toLowerCase()) || /surface/.test(typeAttr);
    const kind: "curve" | "surface" = isSurfaceExplicit ? "surface" : "curve";

    // 节点向量展开
    const expandedFlat = expandSplineKnots(knotsFlat, multiplicitiesFlat, `${baseContext}/knots`);
    const expandedU = expandSplineKnots(knotsU, multiplicitiesU, `${baseContext}/knots_u`);
    const expandedV = expandSplineKnots(knotsV, multiplicitiesV, `${baseContext}/knots_v`);
    let finalKnots = expandedFlat.knots;
    let finalKnotsU = expandedU.knots;
    let finalKnotsV = expandedV.knots;
    if (kind === "curve" && finalKnots.length === 0 && finalKnotsU.length > 0) finalKnots = finalKnotsU;
    if (kind === "surface") {
        if (finalKnotsU.length === 0 && finalKnots.length > 0 && vCount === undefined) finalKnotsU = finalKnots;
        if (finalKnotsV.length === 0 && finalKnots.length > 0 && vCount !== undefined) finalKnotsV = finalKnots;
    }

    // 次数推导
    let degree = degreeFlat ?? degreeUAttr ?? (finalKnots.length > 0 && kind === "curve"
        ? finalKnots.length - controlPointCount - 1
        : undefined);
    let degreeU = degreeUAttr ?? (kind === "curve" ? degree : undefined);
    let degreeV = degreeVAttr;
    if (kind === "surface") {
        if (degreeU === undefined && finalKnotsU.length > 0 && uCount !== undefined) {
            const derived = finalKnotsU.length - uCount - 1;
            if (derived >= 1) degreeU = derived;
        }
        if (degreeV === undefined && finalKnotsV.length > 0 && vCount !== undefined) {
            const derived = finalKnotsV.length - vCount - 1;
            if (derived >= 1) degreeV = derived;
        }
        if (uCount === undefined && vCount !== undefined && finalKnotsU.length > 0 && degreeU !== undefined) {
            const derived = finalKnotsU.length - degreeU - 1;
            if (derived > 0) uCount = derived;
        }
        if (vCount === undefined && uCount !== undefined && finalKnotsV.length > 0 && degreeV !== undefined) {
            const derived = finalKnotsV.length - degreeV - 1;
            if (derived > 0) vCount = derived;
        }
        if ((uCount === undefined || vCount === undefined) && finalKnotsU.length > 0 && finalKnotsV.length > 0) {
            // 周期/非周期统一候选：len - degree - 1。
            const cu = finalKnotsU.length - (degreeU ?? 3) - 1;
            const cv = finalKnotsV.length - (degreeV ?? 3) - 1;
            if (cu > 0 && cv > 0 && cu * cv === controlPointCount) {
                if (uCount === undefined) uCount = cu;
                if (vCount === undefined) vCount = cv;
            }
        }
        if (uCount === undefined && vCount !== undefined && controlPointCount % vCount === 0) {
            uCount = controlPointCount / vCount;
        }
        if (vCount === undefined && uCount !== undefined && controlPointCount % uCount === 0) {
            vCount = controlPointCount / uCount;
        }
        if (uCount === undefined && vCount === undefined) {
            const root = Math.round(Math.sqrt(controlPointCount));
            if (root * root === controlPointCount) { uCount = root; vCount = root; }
        }
        if (uCount === undefined || vCount === undefined) {
            fail(baseContext, `无法推断 NURBS 曲面的控制点网格维度（控制点数 ${controlPointCount}；请提供 u_count/v_count 或 knots_u/knots_v）。`);
        }
        if (uCount * vCount !== controlPointCount) {
            fail(baseContext, `NURBS 曲面控制点数 ${controlPointCount} 与 u_count(${uCount}) × v_count(${vCount}) = ${uCount * vCount} 不一致。`);
        }
        if (degreeU === undefined) degreeU = Math.min(3, Math.max(1, uCount - 1));
        if (degreeV === undefined) degreeV = Math.min(3, Math.max(1, vCount - 1));
        if (degreeU >= uCount) degreeU = Math.max(1, uCount - 1);
        if (degreeV >= vCount) degreeV = Math.max(1, vCount - 1);
        degree = Math.max(degreeU, degreeV);
    } else {
        if (degree === undefined && segmentNames) degree = 3;
        if (degree === undefined) degree = 1;
        if (degree >= controlPointCount) {
            if (finalKnots.length > 0) fail(baseContext, `degree=${degree} 必须小于控制点数 ${controlPointCount}。`);
            degree = Math.max(1, controlPointCount - 1);
        }
        if (degreeU === undefined) degreeU = degree;
        degreeV = 0;
        uCount = controlPointCount;
        vCount = 1;
    }

    // 闭合 / 周期
    const pointsEqual =
        /**
         * 按分量比较两个三维点是否在 `1e-8` 绝对误差内相等，用于判断闭合曲线或曲面边界的首尾控制点是否重合。
         * @param a 第一个点 `[x, y, z]`。
         * @param b 第二个点 `[x, y, z]`。
         * @returns 三个分量的绝对差都不超过 `1e-8` 时为 `true`。
         */
        (a: number[], b: number[]): boolean =>
        Math.abs(a[0] - b[0]) <= 1e-8 && Math.abs(a[1] - b[1]) <= 1e-8 && Math.abs(a[2] - b[2]) <= 1e-8;
    let closedAttr = parseSplineBool(attr(splineEl, "closed") ?? attr(splineEl, "closed_u"), false);
    let periodicAttr = parseSplineBool(attr(splineEl, "periodic"), false);
    let closed = closedAttr || periodicAttr;
    let periodic = periodicAttr;
    let closedU = false;
    let closedV = false;
    let periodicU = false;
    let periodicV = false;
    if (kind === "curve") {
        if (closed && !periodic) {
            if (controlPoints.length > degree && pointsEqual(controlPoints[0], controlPoints[controlPoints.length - 1])) {
                periodic = false; // 首尾已重合，使用普通（非周期）节点向量。
            } else if (finalKnots.length === 0 || parseSplineBool(attr(splineEl, "periodic"), true)) {
                periodic = true;
            }
        }
        closed = closed || periodic;
    } else {
        const closedUAttr = parseSplineBool(attr(splineEl, "closed_u") ?? attr(splineEl, "closedU") ?? attr(splineEl, "u_closed"), false);
        const closedVAttr = parseSplineBool(attr(splineEl, "closed_v") ?? attr(splineEl, "closedV") ?? attr(splineEl, "v_closed"), false);
        const periodicUAttr = parseSplineBool(attr(splineEl, "periodic_u") ?? attr(splineEl, "periodicU") ?? attr(splineEl, "u_periodic"), false);
        const periodicVAttr = parseSplineBool(attr(splineEl, "periodic_v") ?? attr(splineEl, "periodicV") ?? attr(splineEl, "v_periodic"), false);
        const genericClosed = closedAttr || periodicAttr;
        closedU = closedUAttr || periodicUAttr || (genericClosed && !closedVAttr && !periodicVAttr);
        closedV = closedVAttr || periodicVAttr || (genericClosed && !closedUAttr && !periodicUAttr);
        periodicU = periodicUAttr || (genericClosed && !periodicVAttr && !closedVAttr);
        periodicV = periodicVAttr || (genericClosed && !periodicUAttr && !closedUAttr);
        if (closedU && !periodicU) {
            let same = true;
            for (let j = 0; j < vCount && same; j++) {
                same = pointsEqual(controlPoints[j * uCount], controlPoints[j * uCount + uCount - 1]);
            }
            if (!same) periodicU = true;
        }
        if (closedV && !periodicV) {
            let same = true;
            for (let i = 0; i < uCount && same; i++) {
                same = pointsEqual(controlPoints[i], controlPoints[(vCount - 1) * uCount + i]);
            }
            if (!same) periodicV = true;
        }
        closedU = closedU || periodicU;
        closedV = closedV || periodicV;
        closed = closedU || closedV;
        periodic = periodicU || periodicV;
    }

    // 表示类型
    let representation: DaeSplineDescriptor["representation"];
    if (segmentNames && kind === "curve" && finalKnots.length === 0) {
        representation = "bezier_piecewise";
    } else if (typeAttr === "bezier" && finalKnots.length === 0 && finalKnotsU.length === 0 && finalKnotsV.length === 0) {
        representation = "bezier";
    } else if (typeAttr === "linear" && (finalKnots.length === 0 && finalKnotsU.length === 0)) {
        representation = "linear";
    } else if (typeAttr === "cardinal" || typeAttr === "hermite" || typeAttr === "tcb") {
        representation = typeAttr as DaeSplineDescriptor["representation"];
    } else if (
        finalKnots.length > 0 || finalKnotsU.length > 0 || finalKnotsV.length > 0
        || typeAttr === "nurbs" || typeAttr === "bspline" || typeAttr === "b_spline"
        || degreeFlat !== undefined || degreeUAttr !== undefined || degreeVAttr !== undefined
    ) {
        representation = "nurbs";
    } else if (kind === "surface") {
        representation = "bezier";
    } else {
        representation = "linear";
    }
    // 非 NURBS 表示不需要节点向量；Bezier 用 Bernstein 基。
    if (representation !== "nurbs") {
        finalKnots = [];
        finalKnotsU = [];
        finalKnotsV = [];
    } else if (kind === "curve") {
        // 非周期 B-spline/NURBS 需要 clamp 端点；缺失时生成 clamped uniform。
        if (!periodic) {
            if (finalKnots.length === 0) finalKnots = generateClampedUniformKnots(controlPointCount, degree);
            const required = controlPointCount + degree + 1;
            if (finalKnots.length < required) {
                fail(baseContext, `knots 长度 ${finalKnots.length} 小于 n(=${controlPointCount}) + degree(=${degree}) + 1 = ${required}。`);
            }
            if (finalKnots.length > required) finalKnots = finalKnots.slice(0, required);
        } else {
            const expectedPeriodicKnotCount = controlPointCount + 3 * degree + 1;
            if (finalKnots.length !== expectedPeriodicKnotCount) {
                if (finalKnots.length > 0) {
                    context.addWarning(
                        `${baseContext}: 周期 NURBS 的 knots 长度 ${finalKnots.length} 不是 n+3p+1=${expectedPeriodicKnotCount}，已使用均匀周期节点向量。`
                    );
                }
                finalKnots = Array.from({ length: expectedPeriodicKnotCount }, (_, i) => i);
            }
        }
    } else if (kind === "surface") {
        const ensureSurfaceKnots =
            /**
             * 规范化曲面单轴节点向量：周期轴要求长度恰为 `count + 3 * degreeValue + 1`，不符时（原向量非空会告警）改用 `0..len-1` 的均匀周期序列；非周期轴缺失时生成 clamped uniform 向量，过短抛错、过长截断到 `count + degreeValue + 1`。
             * @param vector 该轴已展开的节点向量（可能为空）。
             * @param count 该轴控制点数量（`uCount` 或 `vCount`）。
             * @param degreeValue 该轴基函数次数（`degreeU` 或 `degreeV`）。
             * @param periodicAxis 该轴是否周期（`periodicU` 或 `periodicV`）。
             * @param axis 轴标识 `u` 或 `v`，仅用于告警和错误文案。
             * @returns 校验并补全后的该轴节点向量。
             */
            (vector: number[], count: number, degreeValue: number, periodicAxis: boolean, axis: string): number[] => {
            if (periodicAxis) {
                const expected = count + 3 * degreeValue + 1;
                if (vector.length !== expected) {
                    if (vector.length > 0) {
                        context.addWarning(
                            `${baseContext}: 周期 NURBS 的 knots_${axis} 长度 ${vector.length} 不是 expected=${expected}，已使用均匀周期节点向量。`
                        );
                    }
                    return Array.from({ length: expected }, (_, i) => i);
                }
                return vector;
            }
            let result = vector.length > 0 ? vector : generateClampedUniformKnots(count, degreeValue);
            const required = count + degreeValue + 1;
            if (result.length < required) {
                fail(baseContext, `knots_${axis} 长度 ${result.length} 小于 n(=${count}) + degree(=${degreeValue}) + 1 = ${required}。`);
            }
            if (result.length > required) result = result.slice(0, required);
            return result;
        };
        finalKnotsU = ensureSurfaceKnots(finalKnotsU, uCount!, degreeU, periodicU, "u");
        finalKnotsV = ensureSurfaceKnots(finalKnotsV, vCount!, degreeV, periodicV, "v");
        finalKnots = finalKnotsU;
    }

    // 定义域
    const parseDomainValue =
        /**
         * 解析样条定义域边界属性或子元素文本为浮点数；缺失或空文本返回 `undefined`，非法文本经 `parseFloatText` 带上下文抛错。
         * @param raw 原始定义域边界文本（如 `u_min`/`uMax`），可为空。
         * @returns 解析出的浮点数；无输入时为 `undefined`。
         */
        (raw: string | undefined): number | undefined => {
        if (raw === undefined || raw.trim().length === 0) return undefined;
        return parseFloatText(raw, `${baseContext}/domain`);
    };
    let uMin = parseDomainValue(attr(splineEl, "u_min") ?? attr(splineEl, "uMin") ?? attr(splineEl, "u0"))
        ?? parseDomainValue(child(splineEl, "u_min") ? getXmlText(child(splineEl, "u_min")!) : undefined);
    let uMax = parseDomainValue(attr(splineEl, "u_max") ?? attr(splineEl, "uMax") ?? attr(splineEl, "u1"))
        ?? parseDomainValue(child(splineEl, "u_max") ? getXmlText(child(splineEl, "u_max")!) : undefined);
    let vMin = parseDomainValue(attr(splineEl, "v_min") ?? attr(splineEl, "vMin") ?? attr(splineEl, "v0"))
        ?? parseDomainValue(child(splineEl, "v_min") ? getXmlText(child(splineEl, "v_min")!) : undefined);
    let vMax = parseDomainValue(attr(splineEl, "v_max") ?? attr(splineEl, "vMax") ?? attr(splineEl, "v1"))
        ?? parseDomainValue(child(splineEl, "v_max") ? getXmlText(child(splineEl, "v_max")!) : undefined);
    const defaultUMax = representation === "nurbs"
        ? (periodic || periodicU
            ? (kind === "curve" ? controlPointCount : uCount!)
            : (kind === "curve" ? finalKnots[degree] : finalKnotsU[degreeU]) === undefined
                ? 1
                : (kind === "curve"
                    ? finalKnots[finalKnots.length - degree - 1]
                    : finalKnotsU[finalKnotsU.length - degreeU - 1]))
        : representation === "bezier_piecewise"
            ? (closed ? controlPointCount : Math.max(controlPointCount - 1, 1))
            : 1;
    const defaultUMin = representation === "nurbs" && !(periodic || periodicU)
        ? (kind === "curve" ? finalKnots[degree] : finalKnotsU[degreeU]) ?? 0
        : 0;
    if (uMin === undefined) uMin = defaultUMin;
    if (uMax === undefined) uMax = defaultUMax;
    if (kind === "surface") {
        const defaultVMax = representation === "nurbs"
            ? (periodicV ? vCount! : finalKnotsV[finalKnotsV.length - degreeV - 1] ?? 1)
            : 1;
        const defaultVMin = representation === "nurbs" && !periodicV ? finalKnotsV[degreeV] ?? 0 : 0;
        if (vMin === undefined) vMin = defaultVMin;
        if (vMax === undefined) vMax = defaultVMax;
    } else {
        vMin = 0;
        vMax = 1;
    }
    if (!(uMax > uMin)) fail(baseContext, `spline 的 u 定义域非法：[${uMin}, ${uMax}]。`);
    if (kind === "surface" && !(vMax! > vMin!)) fail(baseContext, `spline 的 v 定义域非法：[${vMin}, ${vMax}]。`);

    const parseSamples =
        /**
         * 解析采样分段数：缺失或空文本返回 0（供上层按跨度自适应）；否则四舍五入为整数并要求位于 `1..4096`，非法时抛错。
         * @param raw 原始采样设置文本（`segments`/`steps`/`resolution` 或 `u_samples`/`v_steps` 等），可为空。
         * @returns 采样分段数；0 表示未指定、需要自适应。
         */
        (raw: string | undefined): number => {
        if (raw === undefined || raw.trim().length === 0) return 0;
        const value = Math.round(parseFloatText(raw, `${baseContext}/samples`));
        if (!(value >= 1) || value > 4096) fail(baseContext, `采样分段数必须是 1..4096 的整数，实际为 ${raw}。`);
        return value;
    };
    const sharedSamples = parseSamples(attr(splineEl, "segments") ?? attr(splineEl, "steps") ?? attr(splineEl, "resolution"));
    const uSamples = parseSamples(attr(splineEl, "u_samples") ?? attr(splineEl, "u_steps") ?? attr(splineEl, "u_segments") ?? attr(splineEl, "uSamples")) || sharedSamples;
    const vSamples = parseSamples(attr(splineEl, "v_samples") ?? attr(splineEl, "v_steps") ?? attr(splineEl, "v_segments") ?? attr(splineEl, "vSamples")) || sharedSamples;

    const segmentInterpolations = segmentNames && segmentNames.length > 0
        ? segmentNames.map(name => normalizeDaeInterpolation(name, context, `${baseContext}/INTERPOLATION`))
        : undefined;
    void weightsDifferFromOne;

    const readVectorInput =
        /**
         * 读取指定 input 语义下的向量表：每个 source 元素取前 `components` 个分量，源分量不足时复用该行末分量（或 0）补齐；该语义未声明时返回 `undefined`。
         * @param semantic input 语义名（如 `IN_TANGENT`、`OUT_TANGENT`、`TCB`）。
         * @param components 每个向量应包含的分量数（此处为 3）。
         * @returns 二维向量数组；语义未声明时为 `undefined`。
         */
        (semantic: string, components: number): number[][] | undefined => {
        const source = resolveInputSource(semantic);
        if (!source) return undefined;
        const rows: number[][] = [];
        const comps = Math.min(components, Math.max(1, source.componentCount));
        for (let i = 0; i < source.count; i++) {
            const row: number[] = [];
            for (let c = 0; c < comps; c++) row.push(readRawFloat(source, i, c));
            while (row.length < components) row.push(row[row.length - 1] ?? 0);
            rows.push(row);
        }
        return rows;
    };
    const inTangents = kind === "curve" ? readVectorInput("IN_TANGENT", 3) : undefined;
    const outTangents = kind === "curve" ? readVectorInput("OUT_TANGENT", 3) : undefined;
    const tcb = kind === "curve" ? readVectorInput("TCB", 3) : undefined;
    const tensionAttrText = attr(splineEl, "tension");
    const tensionValue = tensionAttrText !== undefined && tensionAttrText.length > 0
        ? parseFloatText(tensionAttrText, `${baseContext}/tension`)
        : undefined;
    const tangentData = inTangents || outTangents || tcb || tensionValue !== undefined
        ? {
            ...(inTangents ? { inTangents } : {}),
            ...(outTangents ? { outTangents } : {}),
            ...(tcb ? { tcb } : {}),
            ...(tensionValue !== undefined ? { tension: tensionValue } : {})
        }
        : undefined;

    const trimLoops = kind === "surface" ? parseSplineTrimLoops(splineEl, baseContext) : undefined;
    const material = optionalText(attr(splineEl, "material")) ?? optionalText(attr(controlVerticesEl, "material"));
    return {
        kind,
        representation,
        degree,
        degreeU,
        degreeV,
        controlPoints,
        weights,
        rational: weightsDifferFromOne,
        knots: finalKnots,
        knotsU: finalKnotsU,
        knotsV: finalKnotsV,
        ...(multiplicitiesFlat ? { multiplicities: multiplicitiesFlat } : {}),
        ...(multiplicitiesU ? { multiplicitiesU } : {}),
        ...(multiplicitiesV ? { multiplicitiesV } : {}),
        closed,
        periodic,
        closedU,
        closedV,
        periodicU,
        periodicV,
        uCount: uCount!,
        vCount: vCount!,
        domain: { uMin, uMax, vMin: vMin!, vMax: vMax! },
        ...(segmentInterpolations ? { segmentInterpolations } : {}),
        ...(trimLoops ? { trimLoops } : {}),
        uSamples,
        vSamples,
        ...(material ? { material } : {}),
        controlPointCount,
        ...(textureControlPoints ? { textureControlPoints } : {}),
        ...(tangentData ? { tangentData } : {})
    };
}

/**
 * 把数值钳制到闭区间 `[min, max]`，低于下界取下界、高于上界取上界。
 * @param value 待钳制的数值。
 * @param min 区间下界。
 * @param max 区间上界。
 * @returns 钳制后的数值。
 */
function splineClamp(value: number, min: number, max: number): number {
    return value < min ? min : value > max ? max : value;
}

/**
 * 用二分查找定位参数 `u` 在节点向量 `U` 中所在的节点区间索引，使非零 B-spline 基函数对应 `span - p .. span`；`u <= U[p]` 返回 `p`，`u >= U[n + 1]` 返回 `n`。
 * @param n 最高控制点索引（控制点数量减 1）。
 * @param p 基函数次数。
 * @param u 参数值。
 * @param U 非递减节点向量（长度至少 `n + p + 2`）。
 * @returns 节点区间起始索引，范围 `[p, n]`。
 */
function findKnotSpan(n: number, p: number, u: number, U: number[]): number {
    if (u >= U[n + 1]) return n;
    if (u <= U[p]) return p;
    let lo = p, hi = n + 1;
    while (hi - lo > 1) {
        const m = (lo + hi) >> 1;
        if (u < U[m]) hi = m; else lo = m;
    }
    return Math.min(Math.max(lo, p), n);
}

/**
 * 用 Cox–de Boor 递推计算参数 `u` 所在区间 `span` 上的 `p + 1` 个非零 B-spline 基函数值，临时数组 `left`/`right` 用于递推。
 * @param span 由 `findKnotSpan` 得到的节点区间起始索引。
 * @param u 参数值。
 * @param p 基函数次数。
 * @param U 节点向量。
 * @returns 长度 `p + 1` 的 `Float64Array`，第 `j` 项对应控制点索引 `span - p + j`。
 */
function basisFunctions(span: number, u: number, p: number, U: number[]): Float64Array {
    const N = new Float64Array(p + 1);
    const left = new Float64Array(p + 1);
    const right = new Float64Array(p + 1);
    N[0] = 1;
    for (let j = 1; j <= p; j++) {
        left[j] = u - U[span + 1 - j];
        right[j] = U[span + j] - u;
        let saved = 0;
        for (let r = 0; r < j; r++) {
            const temp = N[r] / (right[r + 1] + left[j - r]);
            N[r] = saved + right[r + 1] * temp;
            saved = left[j - r] * temp;
        }
        N[j] = saved;
    }
    return N;
}

/** 返回指定次数基函数在全部控制点索引上的值（只填充 span-p..span）。
 * @param count 控制点总数（输出数组长度与索引上界）。
 * @param p B-spline 基函数次数。
 * @param u 待求值的参数。
 * @param U 节点向量（需与 `count`、`p` 对应）。
 */
function fullBasisValues(count: number, p: number, u: number, U: number[]): Float64Array {
    const values = new Float64Array(count);
    if (p < 0) return values;
    const span = findKnotSpan(count - 1, p, u, U);
    const N = basisFunctions(span, u, p, U);
    for (let j = 0; j <= p; j++) {
        const idx = span - p + j;
        if (idx >= 0 && idx < count) values[idx] = N[j];
    }
    return values;
}

/** B-spline 基函数一阶导数（通过低一次基函数递推）。
 * @param count 控制点总数（输出数组长度与索引上界）。
 * @param p B-spline 基函数次数；小于 1 时返回全零数组。
 * @param u 待求值的参数。
 * @param U 节点向量（需与 `count`、`p` 对应）。
 */
function fullBasisDerivatives(count: number, p: number, u: number, U: number[]): Float64Array {
    const values = new Float64Array(count);
    if (p < 1) return values;
    const lower = fullBasisValues(count, p - 1, u, U);
    for (let i = 0; i < count; i++) {
        const denomA = U[i + p] - U[i];
        const denomB = i + 1 < count ? U[i + p + 1] - U[i + 1] : 0;
        const termA = denomA > 0 ? lower[i] / denomA : 0;
        const termB = denomB > 0 && i + 1 < count ? lower[i + 1] / denomB : 0;
        values[i] = p * (termA - termB);
    }
    return values;
}

/**
 * 计算次数为 `degree` 的全部 Bernstein 基函数在 `t` 处的值（`i = 0..degree`），使用组合数公式 `C(degree, i) * t^i * (1 - t)^(degree - i)`。
 * @param degree 多项式次数，也等于控制点数量减 1。
 * @param t 归一化参数，通常位于 `[0, 1]`。
 * @returns 长度 `degree + 1` 的 `Float64Array`，第 `i` 项为 `B_{i,degree}(t)`。
 */
function bernsteinValues(degree: number, t: number): Float64Array {
    const B = new Float64Array(degree + 1);
    const mt = 1 - t;
    for (let i = 0; i <= degree; i++) {
        let c = 1;
        for (let k = 1; k <= i; k++) c = c * (degree - k + 1) / k;
        B[i] = c * Math.pow(t, i) * Math.pow(mt, degree - i);
    }
    return B;
}

/**
 * 计算 Bernstein 基函数在 `t` 处的一阶导数：由 `degree - 1` 次基函数递推 `D_i = degree * (B_{i-1,degree-1} - B_{i,degree-1})`，次数小于 1 时返回全零。
 * @param degree 多项式次数。
 * @param t 归一化参数，通常位于 `[0, 1]`。
 * @returns 长度 `degree + 1` 的 `Float64Array`，第 `i` 项为 `B'_{i,degree}(t)`。
 */
function bernsteinDerivatives(degree: number, t: number): Float64Array {
    const D = new Float64Array(degree + 1);
    if (degree < 1) return D;
    const lower = bernsteinValues(degree - 1, t);
    for (let i = 0; i <= degree; i++) {
        D[i] = degree * ((i > 0 ? lower[i - 1] : 0) - (i < degree ? lower[i] : 0));
    }
    return D;
}

/**
 * 逐分量计算 `a + b * scale`，返回新的三维向量 `[x, y, z]`。
 * @param a 被加向量（至少 3 个分量）。
 * @param b 参与缩放的向量（至少 3 个分量）。
 * @param scale 对 `b` 的缩放系数。
 * @returns 组合后的三维向量。
 */
function combineVec3(a: number[], b: number[], scale: number): [number, number, number] {
    return [a[0] + b[0] * scale, a[1] + b[1] * scale, a[2] + b[2] * scale];
}

interface SplineEvalCurveResult {
    /**
     * 曲线在求值参数处的三维位置 `[x, y, z]`。
     */
    position: [number, number, number];
    /**
     * 曲线位置对参数的一阶导数（切向量）`[dx/ds, dy/ds, dz/ds]`，未按弧长归一化。
     */
    derivative: [number, number, number];
}

interface SplineEvalSurfaceResult {
    /**
     * 曲面在参数 `(u, v)` 处的三维位置 `[x, y, z]`。
     */
    position: [number, number, number];
    /**
     * 曲面位置对 `u` 的偏导向量 `[dx/du, dy/du, dz/du]`，用于构造切平面与法线。
     */
    dU: [number, number, number];
    /**
     * 曲面位置对 `v` 的偏导向量 `[dx/dv, dy/dv, dz/dv]`，用于构造切平面与法线。
     */
    dV: [number, number, number];
}

/**
 * 求值 NURBS/B-spline 曲线及一阶导数；周期模式会按 `degree` 环绕扩展控制点/权重并将参数偏移 `+degree`，再以齐次坐标计算位置与切向量，权重和绝对值不大于 `1e-30` 时返回零结果。
 * @param controlPoints 控制点列表，每点为 `[x, y, z]`。
 * @param weights 与原始控制点一一对应的齐次权重（正数）。
 * @param degree 曲线次数 `p`。
 * @param u 曲线参数（非周期时为节点定义域内参数，周期时函数内部会加 `degree`）。
 * @param knots 已展开的节点向量；周期曲线需为 `count + 3 * degree + 1` 长度的扩展向量。
 * @param periodic 是否按周期曲线求值（向两侧各环绕扩展 `degree` 个控制点）。
 * @param count 原始控制点数量（不含周期扩展）。
 * @returns 含 `position` 与 `derivative` 的求值结果；退化时两者均为 `[0, 0, 0]`。
 */
function evaluateNurbsExtended(
    controlPoints: number[][],
    weights: number[],
    degree: number,
    u: number,
    knots: number[],
    periodic: boolean,
    count: number
): SplineEvalCurveResult {
    const extendedCount = periodic ? count + 2 * degree : count;
    const points: number[][] = new Array(extendedCount);
    const ws: number[] = new Array(extendedCount);
    for (let i = 0; i < extendedCount; i++) {
        const idx = periodic ? (((i - degree) % count) + count) % count : i;
        points[i] = controlPoints[idx];
        ws[i] = weights[idx];
    }
    const effectiveU = periodic ? u + degree : u;
    const span = findKnotSpan(extendedCount - 1, degree, effectiveU, knots);
    const N = basisFunctions(span, effectiveU, degree, knots);
    const lowerCount = extendedCount;
    const lower = degree >= 1 ? fullBasisValues(lowerCount, degree - 1, effectiveU, knots) : undefined;
    let A0x = 0, A0y = 0, A0z = 0, w0 = 0;
    let A1x = 0, A1y = 0, A1z = 0, w1 = 0;
    for (let j = 0; j <= degree; j++) {
        const idx = span - degree + j;
        if (idx < 0 || idx >= extendedCount) continue;
        const basis = N[j];
        const w = ws[idx];
        const pt = points[idx];
        A0x += basis * w * pt[0]; A0y += basis * w * pt[1]; A0z += basis * w * pt[2];
        w0 += basis * w;
        if (lower) {
            const denomA = knots[idx + degree] - knots[idx];
            const denomB = idx + 1 < extendedCount ? knots[idx + degree + 1] - knots[idx + 1] : 0;
            const deriv = degree * (
                (denomA > 0 ? lower[idx] / denomA : 0) -
                (denomB > 0 && idx + 1 < extendedCount ? lower[idx + 1] / denomB : 0)
            );
            A1x += deriv * w * pt[0]; A1y += deriv * w * pt[1]; A1z += deriv * w * pt[2];
            w1 += deriv * w;
        }
    }
    if (!(Math.abs(w0) > 1e-30)) {
        return { position: [0, 0, 0], derivative: [0, 0, 0] };
    }
    const cx = A0x / w0, cy = A0y / w0, cz = A0z / w0;
    return {
        position: [cx, cy, cz],
        derivative: [(A1x - w1 * cx) / w0, (A1y - w1 * cy) / w0, (A1z - w1 * cz) / w0]
    };
}

/**
 * 用 Bernstein 基函数及其导数对单段 Bezier 曲线做齐次求值，返回 `t` 处的位置与切向量；控制点为空或权重和绝对值不大于 `1e-30` 时返回零结果。
 * @param controlPoints Bezier 控制点列表，每点为 `[x, y, z]`，数量 `n` 决定次数 `n - 1`。
 * @param weights 各控制点权重，缺失项按 1 处理。
 * @param t 归一化参数（`0` 为起点、`1` 为终点，通常位于 `[0, 1]`）。
 * @returns 包含 `position` 与 `derivative` 的求值结果。
 */
function evaluateBezierCurve(
    controlPoints: number[][],
    weights: number[],
    t: number
): SplineEvalCurveResult {
    const n = controlPoints.length;
    if (n === 0) return { position: [0, 0, 0], derivative: [0, 0, 0] };
    const degree = n - 1;
    const B = bernsteinValues(degree, t);
    const D = bernsteinDerivatives(degree, t);
    let ax = 0, ay = 0, az = 0, w0 = 0;
    let dx = 0, dy = 0, dz = 0, w1 = 0;
    for (let i = 0; i < n; i++) {
        const w = weights[i] ?? 1;
        const pt = controlPoints[i];
        ax += B[i] * w * pt[0]; ay += B[i] * w * pt[1]; az += B[i] * w * pt[2];
        w0 += B[i] * w;
        dx += D[i] * w * pt[0]; dy += D[i] * w * pt[1]; dz += D[i] * w * pt[2];
        w1 += D[i] * w;
    }
    if (!(Math.abs(w0) > 1e-30)) return { position: [0, 0, 0], derivative: [0, 0, 0] };
    const cx = ax / w0, cy = ay / w0, cz = az / w0;
    return {
        position: [cx, cy, cz],
        derivative: [(dx - w1 * cx) / w0, (dy - w1 * cy) / w0, (dz - w1 * cz) / w0]
    };
}

/**
 * 求值张量积 Bezier 曲面：两方向次数分别为 `uCount - 1`、`vCount - 1`，按行主序控制点和 Bernstein 基/导数计算齐次位置及 `u`、`v` 偏导；权重和近零时返回零结果。
 * @param controlPoints 控制点数组，按 `j * uCount + i`（`v` 行主序）排列，每点为 `[x, y, z]`。
 * @param weights 与控制点对应的权重数组（缺失项按 1 处理）。
 * @param uCount `u` 方向控制点数量（次数为 `uCount - 1`）。
 * @param vCount `v` 方向控制点数量（次数为 `vCount - 1`）。
 * @param u 归一化 `u` 参数（通常位于 `[0, 1]`）。
 * @param v 归一化 `v` 参数（通常位于 `[0, 1]`）。
 * @returns 含 `position`、`dU`、`dV` 的曲面求值结果。
 */
function evaluateBezierSurface(
    controlPoints: number[][],
    weights: number[],
    uCount: number,
    vCount: number,
    u: number,
    v: number
): SplineEvalSurfaceResult {
    const degreeU = uCount - 1, degreeV = vCount - 1;
    const Bu = bernsteinValues(degreeU, u), Du = bernsteinDerivatives(degreeU, u);
    const Bv = bernsteinValues(degreeV, v), Dv = bernsteinDerivatives(degreeV, v);
    const A = [0, 0, 0], Au = [0, 0, 0], Av = [0, 0, 0];
    let w = 0, wu = 0, wv = 0;
    for (let j = 0; j < vCount; j++) {
        for (let i = 0; i < uCount; i++) {
            const idx = j * uCount + i;
            const wt = weights[idx] ?? 1;
            const pt = controlPoints[idx];
            const b = Bu[i] * Bv[j];
            const bu = Du[i] * Bv[j];
            const bv = Bu[i] * Dv[j];
            for (let c = 0; c < 3; c++) {
                A[c] += b * wt * pt[c];
                Au[c] += bu * wt * pt[c];
                Av[c] += bv * wt * pt[c];
            }
            w += b * wt; wu += bu * wt; wv += bv * wt;
        }
    }
    if (!(Math.abs(w) > 1e-30)) return { position: [0, 0, 0], dU: [0, 0, 0], dV: [0, 0, 0] };
    const C: [number, number, number] = [A[0] / w, A[1] / w, A[2] / w];
    return {
        position: C,
        dU: [(Au[0] - wu * C[0]) / w, (Au[1] - wu * C[1]) / w, (Au[2] - wu * C[2]) / w],
        dV: [(Av[0] - wv * C[0]) / w, (Av[1] - wv * C[1]) / w, (Av[2] - wv * C[2]) / w]
    };
}

/**
 * 求值张量积 NURBS/B-spline 曲面：支持 `u`、`v` 方向独立周期（环绕扩展控制点并偏移参数），用 `knotsU`/`knotsV` 上的基函数与导数计算齐次位置及偏导，权重和近零时返回零结果。
 * @param desc 规范化曲面描述符，需提供控制点、权重、`uCount`/`vCount`、`degreeU`/`degreeV`、`periodicU`/`periodicV` 与 `knotsU`/`knotsV`。
 * @param u `u` 方向参数（周期方向会在函数内部加 `degreeU`）。
 * @param v `v` 方向参数（周期方向会在函数内部加 `degreeV`）。
 * @returns 含 `position`、`dU`、`dV` 的曲面求值结果。
 */
function evaluateNurbsSurface(
    desc: DaeSplineDescriptor,
    u: number,
    v: number
): SplineEvalSurfaceResult {
    const { controlPoints, weights, uCount, vCount, degreeU, degreeV, periodicU, periodicV, knotsU, knotsV } = desc;
    const extU = periodicU ? uCount + 2 * degreeU : uCount;
    const extV = periodicV ? vCount + 2 * degreeV : vCount;
    const nu = periodicU ? u + degreeU : u;
    const nv = periodicV ? v + degreeV : v;
    const spanU = findKnotSpan(extU - 1, degreeU, nu, knotsU);
    const spanV = findKnotSpan(extV - 1, degreeV, nv, knotsV);
    const Bu = basisFunctions(spanU, nu, degreeU, knotsU);
    const Bv = basisFunctions(spanV, nv, degreeV, knotsV);
    const lowerU = degreeU >= 1 ? fullBasisValues(extU, degreeU - 1, nu, knotsU) : undefined;
    const lowerV = degreeV >= 1 ? fullBasisValues(extV, degreeV - 1, nv, knotsV) : undefined;
    const A = [0, 0, 0], Au = [0, 0, 0], Av = [0, 0, 0];
    let w = 0, wu = 0, wv = 0;
    for (let bvIndex = 0; bvIndex <= degreeV; bvIndex++) {
        const extJ = spanV - degreeV + bvIndex;
        if (extJ < 0 || extJ >= extV) continue;
        const origJ = periodicV ? (((extJ - degreeV) % vCount) + vCount) % vCount : extJ;
        const basisV = Bv[bvIndex];
        let derivV = 0;
        if (lowerV) {
            const da = knotsV[extJ + degreeV] - knotsV[extJ];
            const db = extJ + 1 < extV ? knotsV[extJ + degreeV + 1] - knotsV[extJ + 1] : 0;
            derivV = degreeV * (
                (da > 0 ? lowerV[extJ] / da : 0) -
                (db > 0 && extJ + 1 < extV ? lowerV[extJ + 1] / db : 0)
            );
        }
        for (let buIndex = 0; buIndex <= degreeU; buIndex++) {
            const extI = spanU - degreeU + buIndex;
            if (extI < 0 || extI >= extU) continue;
            const origI = periodicU ? (((extI - degreeU) % uCount) + uCount) % uCount : extI;
            const basisU = Bu[buIndex];
            let derivU = 0;
            if (lowerU) {
                const da = knotsU[extI + degreeU] - knotsU[extI];
                const db = extI + 1 < extU ? knotsU[extI + degreeU + 1] - knotsU[extI + 1] : 0;
                derivU = degreeU * (
                    (da > 0 ? lowerU[extI] / da : 0) -
                    (db > 0 && extI + 1 < extU ? lowerU[extI + 1] / db : 0)
                );
            }
            const srcIndex = origJ * uCount + origI;
            const pt = controlPoints[srcIndex];
            const wt = weights[srcIndex] ?? 1;
            const b = basisU * basisV;
            const bu = derivU * basisV;
            const bv = basisU * derivV;
            for (let c = 0; c < 3; c++) {
                A[c] += b * wt * pt[c];
                Au[c] += bu * wt * pt[c];
                Av[c] += bv * wt * pt[c];
            }
            w += b * wt; wu += bu * wt; wv += bv * wt;
        }
    }
    if (!(Math.abs(w) > 1e-30)) return { position: [0, 0, 0], dU: [0, 0, 0], dV: [0, 0, 0] };
    const C: [number, number, number] = [A[0] / w, A[1] / w, A[2] / w];
    return {
        position: C,
        dU: [(Au[0] - wu * C[0]) / w, (Au[1] - wu * C[1]) / w, (Au[2] - wu * C[2]) / w],
        dV: [(Av[0] - wv * C[0]) / w, (Av[1] - wv * C[1]) / w, (Av[2] - wv * C[2]) / w]
    };
}

/**
 * 求值分段参数曲线：把段参数 `s` 映射为段索引与局部 `t`，按每段的 `INTERPOLATION`（缺省由 `representation` 推导）选择 `STEP`、`LINEAR`/`LINEAR_NORM`、`BEZIER`、`HERMITE`、`CARDINAL`/TCB 或 `BSPLINE` 分支并返回位置与导数，支持闭合环绕及切线回退。
 * @param desc 曲线样条描述符（使用控制点、`closed`/`periodic`、`representation`、`segmentInterpolations` 等）。
 * @param s 段参数：整数对应控制点边界（`0` 为首点、`k` 为第 `k` 段起点），函数内部钳制到 `[0, 段数]`。
 * @param extra 分段插值所需的外部分段数据（`inTangents`、`outTangents`、`tcb` 与 `tension`），缺省为空对象。
 * @returns 该段参数处的位置与一阶导数。
 */
function evaluatePiecewiseCurve(
    desc: DaeSplineDescriptor,
    s: number,
    extra: {
        /**
         * 分段插值用的入口切线表（按控制点索引，每项 `[x, y, z]`），用于 `BEZIER` 的后控制点或 `HERMITE` 段终点切线。
         */
        inTangents?: number[][];
        /**
         * 分段插值用的出口切线表（按控制点索引，每项 `[x, y, z]`），用于 `BEZIER` 的前控制点或 `HERMITE` 段起点切线。
         */
        outTangents?: number[][];
        /**
         * 每个控制点的 TCB 参数行 `[tension, continuity, bias]`，仅在 `representation === "tcb"` 的 `CARDINAL` 分支中用于计算切线。
         */
        tcb?: number[][];
        /**
         * `CARDINAL` 分段的全局张力，切线按 `1 - tension` 缩放；缺省视为 0。
         */
        tension?: number;
    } = {}
): SplineEvalCurveResult {
    const points = desc.controlPoints;
    const count = points.length;
    const closed = desc.periodic || desc.closed;
    const segments = Math.max(1, closed ? count : count - 1);
    const clamped = splineClamp(s, 0, segments);
    const segIndex = Math.min(segments - 1, Math.floor(clamped));
    const t = clamped - segIndex;
    const p =
        /**
         * 按索引取分段曲线的控制点 `[x, y, z]`：闭合曲线按 `count` 取模环绕，开放曲线把索引钳制到 `[0, count - 1]`，用于首尾段的越界访问。
         * @param index 控制点索引（可为负或超出末尾，函数内部处理环绕/钳制）。
         * @returns 对应控制点的坐标数组。
         */
        (index: number): number[] => {
        if (closed) return points[((index % count) + count) % count];
        return points[Math.max(0, Math.min(count - 1, index))];
    };
    const interp = desc.segmentInterpolations && desc.segmentInterpolations.length > 0
        ? desc.segmentInterpolations[Math.min(segIndex, desc.segmentInterpolations.length - 1)]
        : (desc.representation === "bezier" ? "BEZIER"
            : desc.representation === "cardinal" ? "CARDINAL"
                : desc.representation === "hermite" ? "HERMITE"
                    : desc.representation === "tcb" ? "CARDINAL"
                        : desc.representation === "nurbs" ? "BSPLINE" : "LINEAR");
    const p0 = p(segIndex), p1 = p(segIndex + 1);
    const lerp =
        /**
         * 对两个三维点做线性插值，返回 `a + (b - a) * f` 的新数组。
         * @param a 起点坐标（至少 3 个分量）。
         * @param b 终点坐标（至少 3 个分量）。
         * @param f 插值权重（通常位于 `[0, 1]`）。
         * @returns 长度 3 的插值坐标。
         */
        (a: number[], b: number[], f: number): [number, number, number] =>
        [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
    const tangentAt =
        /**
         * 从切线表安全取值：表缺失或为空时返回回退切线，闭合曲线按切线表长度取模环绕，开放曲线把索引钳制到有效范围。
         * @param arr 切线表（可为 `undefined` 或空数组，每项为三维向量）。
         * @param index 控制点索引（可为负或越界）。
         * @param fallback 切线表不可用时的回退切线。
         * @returns 选中的切线向量或 `fallback`。
         */
        (arr: number[][] | undefined, index: number, fallback: number[]): number[] => {
        if (!arr || arr.length === 0) return fallback;
        if (closed) return arr[((index % arr.length) + arr.length) % arr.length];
        return arr[Math.max(0, Math.min(arr.length - 1, index))];
    };
    switch (interp) {
        case "STEP":
            return { position: [p0[0], p0[1], p0[2]], derivative: [0, 0, 0] };
        case "LINEAR":
        case "LINEAR_NORM":
            return {
                position: lerp(p0, p1, t),
                derivative: [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]]
            };
        case "BEZIER": {
            const c1 = tangentAt(extra.outTangents, segIndex, lerp(p0, p1, 1 / 3));
            const c2 = tangentAt(extra.inTangents, segIndex + 1, lerp(p0, p1, 2 / 3));
            const mt = 1 - t;
            const pos: [number, number, number] = [0, 0, 0];
            const der: [number, number, number] = [0, 0, 0];
            const b0 = mt * mt * mt, b1 = 3 * mt * mt * t, b2 = 3 * mt * t * t, b3 = t * t * t;
            const d0 = 3 * mt * mt, d1 = 6 * mt * t, d2 = 3 * t * t;
            for (let c = 0; c < 3; c++) {
                pos[c] = b0 * p0[c] + b1 * c1[c] + b2 * c2[c] + b3 * p1[c];
                der[c] = d0 * (c1[c] - p0[c]) + d1 * (c2[c] - c1[c]) + d2 * (p1[c] - c2[c]);
            }
            return { position: pos, derivative: der };
        }
        case "HERMITE": {
            const m0 = tangentAt(extra.outTangents, segIndex, [0, 0, 0]);
            const m1 = tangentAt(extra.inTangents, segIndex + 1, [0, 0, 0]);
            const t2 = t * t, t3 = t2 * t;
            const h00 = 2 * t3 - 3 * t2 + 1, h10 = t3 - 2 * t2 + t;
            const h01 = -2 * t3 + 3 * t2, h11 = t3 - t2;
            const dh00 = 6 * t2 - 6 * t, dh10 = 3 * t2 - 4 * t + 1;
            const dh01 = -6 * t2 + 6 * t, dh11 = 3 * t2 - 2 * t;
            const pos: [number, number, number] = [0, 0, 0];
            const der: [number, number, number] = [0, 0, 0];
            for (let c = 0; c < 3; c++) {
                pos[c] = h00 * p0[c] + h10 * m0[c] + h01 * p1[c] + h11 * m1[c];
                der[c] = dh00 * p0[c] + dh10 * m0[c] + dh01 * p1[c] + dh11 * m1[c];
            }
            return { position: pos, derivative: der };
        }
        case "CARDINAL": {
            const tcbRows = extra.tcb;
            if (tcbRows && tcbRows.length > 0 && desc.representation === "tcb") {
                const param =
                    /**
                     * 读取 TCB 参数表中 `index` 处的 `[tension, continuity, bias]` 三元组；闭合时按 `tcbRows.length` 取模、开放时钳制索引，缺失分量补 0。
                     * @param index 控制点索引。
                     * @returns 长度为 3 的 TCB 参数数组。
                     */
                    (index: number): number[] => {
                    const row = closed
                        ? tcbRows[((index % tcbRows.length) + tcbRows.length) % tcbRows.length]
                        : tcbRows[Math.max(0, Math.min(tcbRows.length - 1, index))];
                    return [row[0] ?? 0, row[1] ?? 0, row[2] ?? 0];
                };
                const computeTcbTangent =
                    /**
                     * 按 Kochanek–Bartels（TCB）公式，使用 `index` 处的 `tension`/`continuity`/`bias` 以及相邻控制点 `p(index - 1)`、`p(index)`、`p(index + 1)` 计算切线向量。
                     * @param index 待求切线的控制点索引。
                     * @returns 该控制点处的三维切线向量。
                     */
                    (index: number): [number, number, number] => {
                    const cur = p(index), prev = p(index - 1), next = p(index + 1);
                    const [tension, continuity, bias] = param(index);
                    const a = 0.5 * (1 - tension) * (1 + bias) * (1 - continuity);
                    const b = 0.5 * (1 - tension) * (1 - bias) * (1 + continuity);
                    return [
                        a * (cur[0] - prev[0]) + b * (next[0] - cur[0]),
                        a * (cur[1] - prev[1]) + b * (next[1] - cur[1]),
                        a * (cur[2] - prev[2]) + b * (next[2] - cur[2])
                    ];
                };
                const m0 = computeTcbTangent(segIndex);
                const m1 = computeTcbTangent(segIndex + 1);
                const t2 = t * t, t3 = t2 * t;
                const h00 = 2 * t3 - 3 * t2 + 1, h10 = t3 - 2 * t2 + t;
                const h01 = -2 * t3 + 3 * t2, h11 = t3 - t2;
                const dh00 = 6 * t2 - 6 * t, dh10 = 3 * t2 - 4 * t + 1;
                const dh01 = -6 * t2 + 6 * t, dh11 = 3 * t2 - 2 * t;
                const pos: [number, number, number] = [0, 0, 0];
                const der: [number, number, number] = [0, 0, 0];
                for (let c = 0; c < 3; c++) {
                    pos[c] = h00 * p0[c] + h10 * m0[c] + h01 * p1[c] + h11 * m1[c];
                    der[c] = dh00 * p0[c] + dh10 * m0[c] + dh01 * p1[c] + dh11 * m1[c];
                }
                return { position: pos, derivative: der };
            }
            const tension = extra.tension ?? 0;
            const scale = 1 - tension;
            const prev = p(segIndex - 1), next = p(segIndex + 2);
            const m0: [number, number, number] = [
                0.5 * scale * (p1[0] - prev[0]),
                0.5 * scale * (p1[1] - prev[1]),
                0.5 * scale * (p1[2] - prev[2])
            ];
            const m1: [number, number, number] = [
                0.5 * scale * (next[0] - p0[0]),
                0.5 * scale * (next[1] - p0[1]),
                0.5 * scale * (next[2] - p0[2])
            ];
            const t2 = t * t, t3 = t2 * t;
            const h00 = 2 * t3 - 3 * t2 + 1, h10 = t3 - 2 * t2 + t;
            const h01 = -2 * t3 + 3 * t2, h11 = t3 - t2;
            const pos: [number, number, number] = [0, 0, 0];
            const der: [number, number, number] = [0, 0, 0];
            const dh00 = 6 * t2 - 6 * t, dh10 = 3 * t2 - 4 * t + 1;
            const dh01 = -6 * t2 + 6 * t, dh11 = 3 * t2 - 2 * t;
            for (let c = 0; c < 3; c++) {
                pos[c] = h00 * p0[c] + h10 * m0[c] + h01 * p1[c] + h11 * m1[c];
                der[c] = dh00 * p0[c] + dh10 * m0[c] + dh01 * p1[c] + dh11 * m1[c];
            }
            return { position: pos, derivative: der };
        }
        case "BSPLINE": {
            const pPrev = p(segIndex - 1), pNext = p(segIndex + 2);
            const mt = 1 - t;
            const pos: [number, number, number] = [0, 0, 0];
            const bPrev = mt * mt * mt / 6;
            const b0 = (3 * t * t * t - 6 * t * t + 4) / 6;
            const b1 = (-3 * t * t * t + 3 * t * t + 3 * t + 1) / 6;
            const bNext = t * t * t / 6;
            for (let c = 0; c < 3; c++) {
                pos[c] = bPrev * pPrev[c] + b0 * p0[c] + b1 * p1[c] + bNext * pNext[c];
            }
            const delta = 1e-4;
            const at =
                /**
                 * 在局部参数 `tt` 处按 4 个控制点的均匀三次 B-spline 基函数求值，作为 `BSPLINE` 分支中心差分导数的被求值函数。
                 * @param tt 局部段参数，通常位于 `[0, 1]`。
                 * @returns 该参数处的三维位置。
                 */
                (tt: number): [number, number, number] => {
                const m = 1 - tt;
                const wPrev = m * m * m / 6;
                const w0 = (3 * tt * tt * tt - 6 * tt * tt + 4) / 6;
                const w1 = (-3 * tt * tt * tt + 3 * tt * tt + 3 * tt + 1) / 6;
                const wNext = tt * tt * tt / 6;
                return [
                    wPrev * pPrev[0] + w0 * p0[0] + w1 * p1[0] + wNext * pNext[0],
                    wPrev * pPrev[1] + w0 * p0[1] + w1 * p1[1] + wNext * pNext[1],
                    wPrev * pPrev[2] + w0 * p0[2] + w1 * p1[2] + wNext * pNext[2]
                ];
            };
            const a = at(Math.max(0, t - delta)), b = at(Math.min(1, t + delta));
            const span = Math.min(1, t + delta) - Math.max(0, t - delta);
            return {
                position: pos,
                derivative: span > 0 ? [(b[0] - a[0]) / span, (b[1] - a[1]) / span, (b[2] - a[2]) / span] : [0, 0, 0]
            };
        }
        default:
            return {
                position: lerp(p0, p1, t),
                derivative: [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]]
            };
    }
}

/**
 * 曲线顶层求值入口：先把 `s` 钳制到 `desc.domain` 的 `u` 范围，再按表示类型分派到 NURBS（`evaluateNurbsExtended`）、Bezier（归一化到 `[0, 1]` 后调用 `evaluateBezierCurve`）或分段曲线求值器，返回位置与导数。
 * @param desc 曲线样条描述符，提供控制点、权重、节点、定义域、`representation` 与切线数据。
 * @param s 曲线参数（定义域内；超出范围会在求值前被钳制）。
 * @param extra 分段插值附加数据（`inTangents`、`outTangents`、`tension`）；缺省为空对象，NURBS/Bezier 表示不使用。
 * @returns 该参数处的位置与一阶导数。
 */
function evaluateSplineCurve(
    desc: DaeSplineDescriptor,
    s: number,
    extra: {
        /**
         * 分段曲线求值所用的入口切线表（每项 `[x, y, z]`）。
         */
        inTangents?: number[][];
        /**
         * 分段曲线求值所用的出口切线表（每项 `[x, y, z]`）。
         */
        outTangents?: number[][];
        /**
         * 分段 `CARDINAL` 等曲线求值所用的全局张力值。
         */
        tension?: number;
    } = {}
): SplineEvalCurveResult {
    const clampedS = splineClamp(s, desc.domain.uMin, desc.domain.uMax);
    if (desc.representation === "nurbs") {
        return evaluateNurbsExtended(
            desc.controlPoints,
            desc.weights,
            desc.degree,
            clampedS,
            desc.knots,
            desc.periodic,
            desc.uCount
        );
    }
    if (desc.representation === "bezier") {
        const t = desc.domain.uMax > desc.domain.uMin
            ? (clampedS - desc.domain.uMin) / (desc.domain.uMax - desc.domain.uMin)
            : 0;
        return evaluateBezierCurve(desc.controlPoints, desc.weights, splineClamp(t, 0, 1));
    }
    return evaluatePiecewiseCurve(desc, clampedS, extra);
}

/**
 * 曲面顶层求值入口：先把 `u`/`v` 钳制到定义域；NURBS 表示调用 `evaluateNurbsSurface`，其他（Bezier）表示将两参数归一化到 `[0, 1]` 后调用 `evaluateBezierSurface`，返回位置与两个偏导。
 * @param desc 曲面样条描述符（含 `domain`、`representation`、控制点、权重与网格维度）。
 * @param u 曲面 `u` 参数，超出定义域会被钳制。
 * @param v 曲面 `v` 参数，超出定义域会被钳制。
 * @returns 含 `position`、`dU`、`dV` 的曲面求值结果。
 */
function evaluateSplineSurface(
    desc: DaeSplineDescriptor,
    u: number,
    v: number
): SplineEvalSurfaceResult {
    const cu = splineClamp(u, desc.domain.uMin, desc.domain.uMax);
    const cv = splineClamp(v, desc.domain.vMin, desc.domain.vMax);
    if (desc.representation === "nurbs") {
        return evaluateNurbsSurface(desc, cu, cv);
    }
    const tu = desc.domain.uMax > desc.domain.uMin ? (cu - desc.domain.uMin) / (desc.domain.uMax - desc.domain.uMin) : 0;
    const tv = desc.domain.vMax > desc.domain.vMin ? (cv - desc.domain.vMin) / (desc.domain.vMax - desc.domain.vMin) : 0;
    return evaluateBezierSurface(desc.controlPoints, desc.weights, desc.uCount, desc.vCount, splineClamp(tu, 0, 1), splineClamp(tv, 0, 1));
}

/**
 * 由曲面两个参数偏导的叉积 `dU × dV` 计算单位法线；叉积长度不大于 `1e-20`（退化）时回退为 `[0, 0, 1]`。
 * @param dU 对 `u` 的偏导向量。
 * @param dV 对 `v` 的偏导向量。
 * @returns 归一化法线（或退化回退向量）。
 */
function splineNormalFromUV(dU: [number, number, number], dV: [number, number, number]): [number, number, number] {
    const n = cross3(dU, dV);
    const length = Math.hypot(n[0], n[1], n[2]);
    if (!(length > 1e-20)) return [0, 0, 1];
    return [n[0] / length, n[1] / length, n[2] / length];
}

/**
 * 由归一切线与参考上方向叉积求曲线单位法线：切线退化时返回 `[0, 1, 0]`，切线与 `up` 近平行（叉积长度不大于 `1e-6`）时改为与 `[1, 0, 0]` 叉乘，最终归一化并保留退化回退。
 * @param tangent 曲线切向量（不必预先归一化）。
 * @param up 参考上方向，例如 `[0, 1, 0]`。
 * @returns 归一化后的曲线法线向量。
 */
function splineCurveNormal(tangent: [number, number, number], up: [number, number, number]): [number, number, number] {
    const tLen = Math.hypot(tangent[0], tangent[1], tangent[2]);
    if (!(tLen > 1e-20)) return [0, 1, 0];
    const t: [number, number, number] = [tangent[0] / tLen, tangent[1] / tLen, tangent[2] / tLen];
    let n = cross3(t, up);
    if (!(Math.hypot(n[0], n[1], n[2]) > 1e-6)) n = cross3(t, [1, 0, 0]);
    const len = Math.hypot(n[0], n[1], n[2]);
    return len > 1e-20 ? [n[0] / len, n[1] / len, n[2] / len] : [0, 1, 0];
}

/**
 * 计算样条在指定轴的参数分段数：非 NURBS 曲线按控制点数（闭合/周期取 `count`，否则 `count - 1`，至少 1），非 NURBS 曲面返回 1；NURBS 只统计与定义域相交的非空节点区间（周期轴扣除 `degree` 偏移），结果至少为 1。
 * @param desc 待统计的样条描述符。
 * @param axis 统计轴：`u` 或 `v`（曲线使用 `u`）。
 * @returns 该轴的参数分段数（下界为 1），用于确定采样密度。
 */
function countSplineSpans(desc: DaeSplineDescriptor, axis: "u" | "v"): number {
    if (desc.representation !== "nurbs") {
        if (desc.kind === "curve") return Math.max(1, (desc.periodic || desc.closed) ? desc.controlPointCount : desc.controlPointCount - 1);
        return 1;
    }
    const knots = axis === "u" ? desc.knotsU : desc.knotsV;
    const degree = axis === "u" ? desc.degreeU : desc.degreeV;
    const periodic = axis === "u" ? desc.periodicU : desc.periodicV;
    const min = axis === "u" ? desc.domain.uMin : desc.domain.vMin;
    const max = axis === "u" ? desc.domain.uMax : desc.domain.vMax;
    const offset = periodic ? degree : 0;
    let spans = 0;
    for (let i = degree; i < knots.length - degree - 1; i++) {
        const a = knots[i] - offset;
        const b = knots[i + 1] - offset;
        if (b > a && b > min + 1e-12 && a < max - 1e-12) spans++;
    }
    return Math.max(1, spans);
}

/**
 * 把样条描述符采样为网格并返回采样统计：曲线生成 `GeometryType.NurbsCurve` 折线；曲面有 `trimLoops` 时用 `earcut` 三角化修剪区域，否则在 `u`/`v` 定义域上构建规则三角网格；法线由参数偏导叉积得出，UV 优先对 `textureControlPoints` 按同一表示求值，否则按参数归一化。
 * @param desc 已规范化的曲线或曲面描述符。
 * @param name 生成网格的名称。
 * @returns `mesh`（`Mesh` 对象）及记录分段/网格尺寸、修剪统计和顶点/面数的 `sampling` 元数据。
 */
function sampleSplineToMesh(
    desc: DaeSplineDescriptor,
    name: string
): {
    /**
     * 采样生成的 `Mesh`，类型为 `GeometryType.NurbsCurve`（折线）或 `GeometryType.NurbsSurface`（三角化曲面）。
     */
    mesh: Mesh;
    /**
     * 采样统计元数据（`any`）：曲线含 `segments`、`sampleCount`、`vertexCount` 等，曲面含 `gridU`/`gridV`、修剪环与三角形数量、`vertexCount`/`faceCount` 等。
     */
    sampling: any;
} {
    const builder = new MeshBuilder();
    const material = desc.material;
    const evalUv =
        /**
         * 计算取样点的纹理坐标：若描述符带 `textureControlPoints`，则将其作为二维控制网按同一表示类型与基函数求值；否则把 `u`（及曲面 `v`）从定义域线性映射到 `[0, 1]`，曲线 `v` 固定为 0。
         * @param u 当前 `u` 参数（位于定义域内）。
         * @param v 当前 `v` 参数；曲线忽略此值。
         * @returns 求得的纹理坐标 `[u', v']`。
         */
        (u: number, v: number): [number, number] => {
        if (!desc.textureControlPoints) {
            return desc.kind === "curve"
                ? [desc.domain.uMax > desc.domain.uMin ? (u - desc.domain.uMin) / (desc.domain.uMax - desc.domain.uMin) : 0, 0]
                : [
                    desc.domain.uMax > desc.domain.uMin ? (u - desc.domain.uMin) / (desc.domain.uMax - desc.domain.uMin) : 0,
                    desc.domain.vMax > desc.domain.vMin ? (v - desc.domain.vMin) / (desc.domain.vMax - desc.domain.vMin) : 0
                ];
        }
        const uvDesc: DaeSplineDescriptor = {
            ...desc,
            controlPoints: desc.textureControlPoints.map(point => [point[0], point[1], 0]),
            textureControlPoints: undefined
        };
        const evaluated = desc.kind === "curve"
            ? evaluateSplineCurve(uvDesc, u, desc.tangentData).position
            : evaluateSplineSurface(uvDesc, u, v).position;
        return [evaluated[0], evaluated[1]];
    };

    if (desc.kind === "curve") {
        const domain = desc.domain;
        const spans = countSplineSpans(desc, "u");
        const segments = desc.uSamples
            || Math.min(1024, Math.max(16, spans * Math.max(8, desc.degree * 4), desc.representation === "bezier_piecewise" ? spans * 8 : 0));
        const indices: number[] = [];
        for (let i = 0; i <= segments; i++) {
            const s = domain.uMin + (domain.uMax - domain.uMin) * (i / segments);
            const evaluated = evaluateSplineCurve(desc, s, desc.tangentData);
            let derivative = evaluated.derivative;
            if (!(Math.hypot(derivative[0], derivative[1], derivative[2]) > 1e-14)) {
                const delta = (domain.uMax - domain.uMin) * 1e-4 || 1e-4;
                const a = evaluateSplineCurve(desc, splineClamp(s - delta, domain.uMin, domain.uMax), desc.tangentData);
                const b = evaluateSplineCurve(desc, splineClamp(s + delta, domain.uMin, domain.uMax), desc.tangentData);
                derivative = [
                    (b.position[0] - a.position[0]) / (2 * delta),
                    (b.position[1] - a.position[1]) / (2 * delta),
                    (b.position[2] - a.position[2]) / (2 * delta)
                ];
            }
            const normal = splineCurveNormal(derivative, [0, 1, 0]);
            const uv = evalUv(s, 0);
            const vi = builder.addVertex(evaluated.position[0], evaluated.position[1], evaluated.position[2], 1);
            builder.addNormal(normal[0], normal[1], normal[2]);
            builder.addUV(uv[0], uv[1]);
            indices.push(vi);
        }
        builder.addLine(indices);
        const mesh = builder.build(name, GeometryType.NurbsCurve);
        return {
            mesh,
            sampling: {
                kind: "curve",
                segments,
                sampleCount: segments + 1,
                vertexCount: segments + 1,
                lineCount: 1,
                faceCount: 0
            }
        };
    }

    let trimTriangleCount = 0;
    let gridU = desc.uSamples;
    let gridV = desc.vSamples;
    if (desc.trimLoops && desc.trimLoops.length > 0) {
        for (const loop of desc.trimLoops) {
            const flatUV: number[] = [];
            const holeIndices: number[] = [];
            for (const point of loop.outer) flatUV.push(point[0], point[1]);
            for (const hole of loop.holes) {
                holeIndices.push(flatUV.length / 2);
                for (const point of hole) flatUV.push(point[0], point[1]);
            }
            if (flatUV.length < 6) continue;
            const triangles = earcut(flatUV, holeIndices, 2);
            const vertexMap: number[] = [];
            for (let i = 0; i < flatUV.length; i += 2) {
                const u = flatUV[i], v = flatUV[i + 1];
                const evaluated = evaluateSplineSurface(desc, u, v);
                const normal = splineNormalFromUV(evaluated.dU, evaluated.dV);
                const uv = evalUv(u, v);
                const vi = builder.addVertex(evaluated.position[0], evaluated.position[1], evaluated.position[2], 1);
                builder.addNormal(normal[0], normal[1], normal[2]);
                builder.addUV(uv[0], uv[1]);
                vertexMap.push(vi);
            }
            for (let t = 0; t + 2 < triangles.length; t += 3) {
                const ia = triangles[t], ib = triangles[t + 1], ic = triangles[t + 2];
                const ax = flatUV[ia * 2], ay = flatUV[ia * 2 + 1];
                const bx = flatUV[ib * 2], by = flatUV[ib * 2 + 1];
                const cx = flatUV[ic * 2], cy = flatUV[ic * 2 + 1];
                const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
                const order = area >= 0 ? [ia, ib, ic] : [ia, ic, ib];
                builder.addFace(order.map(index => vertexMap[index]), {
                    uvs: order.map(index => vertexMap[index]),
                    normals: order.map(index => vertexMap[index]),
                    ...(material !== undefined ? { material } : {})
                });
                trimTriangleCount++;
            }
        }
        gridU = 0;
        gridV = 0;
    } else {
        const spansU = countSplineSpans(desc, "u");
        const spansV = countSplineSpans(desc, "v");
        if (!gridU) {
            gridU = Math.min(256, Math.max(8, spansU * Math.max(4, desc.degreeU * 2)));
            if (desc.representation === "bezier") gridU = Math.min(256, Math.max(12, desc.degreeU * 6));
        }
        if (!gridV) {
            gridV = Math.min(256, Math.max(8, spansV * Math.max(4, desc.degreeV * 2)));
            if (desc.representation === "bezier") gridV = Math.min(256, Math.max(12, desc.degreeV * 6));
        }
        const domain = desc.domain;
        const rowSize = gridU + 1;
        for (let j = 0; j <= gridV; j++) {
            const v = domain.vMin + (domain.vMax - domain.vMin) * (j / gridV);
            for (let i = 0; i <= gridU; i++) {
                const u = domain.uMin + (domain.uMax - domain.uMin) * (i / gridU);
                const evaluated = evaluateSplineSurface(desc, u, v);
                const normal = splineNormalFromUV(evaluated.dU, evaluated.dV);
                const uv = evalUv(u, v);
                builder.addVertex(evaluated.position[0], evaluated.position[1], evaluated.position[2], 1);
                builder.addNormal(normal[0], normal[1], normal[2]);
                builder.addUV(uv[0], uv[1]);
            }
        }
        for (let j = 0; j < gridV; j++) {
            for (let i = 0; i < gridU; i++) {
                const a = j * rowSize + i;
                const b = a + 1;
                const c = a + rowSize + 1;
                const d = a + rowSize;
                builder.addFace([a, b, c], {
                    uvs: [a, b, c],
                    normals: [a, b, c],
                    ...(material !== undefined ? { material } : {})
                });
                builder.addFace([a, c, d], {
                    uvs: [a, c, d],
                    normals: [a, c, d],
                    ...(material !== undefined ? { material } : {})
                });
            }
        }
    }
    const mesh = builder.build(name, GeometryType.NurbsSurface);
    return {
        mesh,
        sampling: {
            kind: "surface",
            gridU,
            gridV,
            trimApplied: Boolean(desc.trimLoops && desc.trimLoops.length > 0),
            trimLoopCount: desc.trimLoops?.length ?? 0,
            trimTriangleCount,
            vertexCount: mesh.vertices.length / 4,
            faceCount: mesh.faces.length
        }
    };
}

/**
 * 解析 spline 并生成几何模板：调用 `parseSplineDescriptor` 与 `sampleSplineToMesh`，把描述符/采样统计/`extras` 挂到网格扩展字段（`daeGeometryId`、`splines`、`daeSpline`、`daeSplineSampling`、`daeExtras`），构建顶点缓冲、恒等映射与控制点凸包点集，并向 `context.metadata.splines` 追加记录。
 * @param splineEl 待解析的样条 XML 元素。
 * @param geometryEl 所属 `<geometry>` 元素（用于提取 geometry 级 `extras`）。
 * @param id geometry 的 id，也是输出模板的 id。
 * @param name geometry 与网格名称。
 * @param context 解析上下文，提供 `idIndex`、元数据与警告收集。
 * @returns 包含网格、顶点映射、基础位置/凸包点集和可选 extras 的 `GeometryTemplate`。
 */
function parseSplineGeometryTemplate(
    splineEl: XmlElement,
    geometryEl: XmlElement,
    id: string,
    name: string,
    context: ParseContext
): GeometryTemplate {
    const descriptor = parseSplineDescriptor(splineEl, id, context);
    const { mesh, sampling } = sampleSplineToMesh(descriptor, name);
    (mesh as any).daeGeometryId = id;
    (mesh as any).splines = [descriptor];
    (mesh as any).daeSpline = descriptor;
    (mesh as any).daeSplineSampling = sampling;
    const geometryExtras = extractExtras(geometryEl);
    const splineExtras = extractExtras(splineEl);
    const extras = geometryExtras || splineExtras
        ? [...(geometryExtras ?? []), ...(splineExtras ?? [])]
        : undefined;
    if (extras) (mesh as any).daeExtras = extras;
    const vertexCount = mesh.vertices.length / 4;
    const basePositions = new Float64Array(vertexCount * 3);
    for (let i = 0; i < vertexCount; i++) {
        basePositions[i * 3] = mesh.vertices[i * 4];
        basePositions[i * 3 + 1] = mesh.vertices[i * 4 + 1];
        basePositions[i * 3 + 2] = mesh.vertices[i * 4 + 2];
    }
    const rawToOutputVertex = new Int32Array(vertexCount);
    const outputToRawVertex = new Int32Array(vertexCount);
    for (let i = 0; i < vertexCount; i++) {
        rawToOutputVertex[i] = i;
        outputToRawVertex[i] = i;
    }
    const hullPoints = new Float64Array(descriptor.controlPoints.length * 3);
    for (let i = 0; i < descriptor.controlPoints.length; i++) {
        const point = descriptor.controlPoints[i];
        hullPoints[i * 3] = point[0];
        hullPoints[i * 3 + 1] = point[1];
        hullPoints[i * 3 + 2] = point[2];
    }
    if (!Array.isArray(context.metadata.splines)) context.metadata.splines = [];
    context.metadata.splines.push({
        geometryId: id,
        name,
        kind: descriptor.kind,
        representation: descriptor.representation,
        degree: descriptor.degree,
        degreeU: descriptor.degreeU,
        degreeV: descriptor.degreeV,
        uCount: descriptor.uCount,
        vCount: descriptor.vCount,
        controlPointCount: descriptor.controlPointCount,
        rational: descriptor.weights.some(weight => weight !== 1),
        closed: descriptor.closed,
        periodic: descriptor.periodic,
        periodicU: descriptor.periodicU,
        periodicV: descriptor.periodicV,
        domain: { ...descriptor.domain },
        ...(descriptor.multiplicities ? { multiplicities: descriptor.multiplicities.slice() } : {}),
        ...(descriptor.segmentInterpolations ? { segmentInterpolations: descriptor.segmentInterpolations.slice() } : {}),
        ...(descriptor.trimLoops ? { trimLoopCount: descriptor.trimLoops.length } : {}),
        sampling
    });
    return {
        id,
        name,
        mesh,
        rawVertexCount: vertexCount,
        basePositions,
        hullPoints,
        rawToOutputVertex,
        outputToRawVertex,
        ...(extras ? { extras } : {})
    };
}

/**
 * 用显式栈深度优先遍历 XML 树，把所有带非空 `id` 属性的元素按先序收集为 `Map<id, XmlElement>`；若出现重复 id，后遍历到的元素会覆盖先前的映射。
 * @param root 遍历起点（通常是 COLLADA 根元素）。
 * @returns 文档内 `id` 到 XML 元素的映射。
 */
function buildIdIndex(root: XmlElement): Map<string, XmlElement> {
    const index = new Map<string, XmlElement>();
    const stack: XmlElement[] = [root];
    while (stack.length > 0) {
        const element = stack.pop()!;
        const id = attr(element, "id");
        if (id !== undefined && id.length > 0) index.set(id, element);
        for (let i = element.children.length - 1; i >= 0; i--) {
            stack.push(element.children[i]);
        }
    }
    return index;
}

// ---------------------------------------------------------------------------
// 资源：图片、效果与材质
// ---------------------------------------------------------------------------

/**
 * 解析 `<asset>` 元数据并写入 `context.metadata`：文档版本、单位名称与 `meter` 换算系数（必须大于 0）、上轴（默认 `Y_UP`）、贡献者/工具/版权/注释/来源数据、创建与修改时间以及 asset extras；缺少 `<asset>` 时写回默认 `meter`/1 与 `Y_UP`。
 * @param root COLLADA 根元素（读取 `version` 并查找 `<asset>`）。
 * @param context 解析上下文，其 `metadata` 为写入目标。
 */
function parseAsset(root: XmlElement, context: ParseContext): void {
    const asset = child(root, "asset");
    const metadata = context.metadata;
    metadata.colladaVersion = optionalText(attr(root, "version")) ?? null;
    metadata.version = metadata.colladaVersion;
    if (!asset) {
        metadata.unit = { name: "meter", meter: 1 };
        metadata.unitName = "meter";
        metadata.unitMeter = 1;
        metadata.upAxis = "Y_UP";
        return;
    }
    const unitEl = child(asset, "unit");
    let unitName = "meter";
    let unitMeter = 1;
    if (unitEl) {
        unitName = optionalText(attr(unitEl, "name")) ?? "meter";
        const meterText = attr(unitEl, "meter");
        if (meterText !== undefined && meterText.length > 0) {
            unitMeter = parseFloatText(meterText, "asset/unit@meter");
            if (!(unitMeter > 0)) fail("asset/unit@meter", `单位换算系数必须大于 0，实际为 ${unitMeter}。`);
        }
    }
    metadata.unit = { name: unitName, meter: unitMeter };
    metadata.unitName = unitName;
    metadata.unitMeter = unitMeter;

    const upAxisEl = child(asset, "up_axis");
    metadata.upAxis = optionalText(upAxisEl ? getXmlText(upAxisEl).toUpperCase() : undefined) ?? "Y_UP";

    const contributorEl = child(asset, "contributor");
    const contributorText =
        /**
         * 读取 `<asset><contributor>` 下指定名称子元素的非空文本，元素不存在或文本为空时返回 `undefined`，结果用于填充 `metadata.contributor` 等字段。
         * @param name 贡献者子元素本地名，如 `author`、`authoring_tool`、`copyright`、`comments`。
         * @returns 去空白后的非空文本，或 `undefined`。
         */
        (name: string): string | undefined => {
        const element = contributorEl ? child(contributorEl, name) : undefined;
        if (!element) return undefined;
        return optionalText(getXmlText(element));
    };
    const author = contributorText("author");
    const authoringTool = contributorText("authoring_tool");
    const copyright = contributorText("copyright");
    const comments = contributorText("comments");
    const sourceData = contributorEl
        ? children(contributorEl, "source_data").map(el => getXmlText(el)).filter(Boolean)
        : [];
    metadata.author = author ?? null;
    metadata.authoringTool = authoringTool ?? null;
    metadata.authoring_tool = authoringTool ?? null;
    metadata.tool = authoringTool ?? null;
    metadata.tooling = authoringTool ?? null;
    metadata.contributor = {
        ...(author !== undefined ? { author } : {}),
        ...(authoringTool !== undefined ? { authoringTool } : {}),
        ...(copyright !== undefined ? { copyright } : {}),
        ...(comments !== undefined ? { comments } : {}),
        ...(sourceData.length > 0 ? { sourceData } : {})
    };
    const createdEl = child(asset, "created");
    const modifiedEl = child(asset, "modified");
    metadata.created = optionalText(createdEl ? getXmlText(createdEl) : undefined) ?? null;
    metadata.modified = optionalText(modifiedEl ? getXmlText(modifiedEl) : undefined) ?? null;
    const assetExtras = extractExtras(asset);
    if (assetExtras) metadata.assetExtras = assetExtras;
}

/**
 * 解析所有 `<library_images>/<image>`：要求 `id` 与 `<init_from>`（优先读取 `<ref>` 子元素文本，否则读取外层文本），将 `file` 与可选 `embeddedContent` 登记进 `context.images`；data URI 会解码为二进制，缺失字段或解码失败时抛错。
 * @param root COLLADA 根元素。
 * @param context 解析上下文，其 `images` Map 为写入目标。
 */
function parseImages(root: XmlElement, context: ParseContext): void {
    for (const library of children(root, "library_images")) {
        for (const imageEl of children(library, "image")) {
            const id = requireAttr(imageEl, "id", "library_images/image");
            const ctxLabel = `image #${id}`;
            const initEl = child(imageEl, "init_from");
            if (!initEl) fail(ctxLabel, "缺少 <init_from>。");
            const refEl = child(initEl, "ref");
            const file = (refEl ? getXmlText(refEl) : getXmlText(initEl)).trim();
            if (!file) fail(ctxLabel, "<init_from> 为空。");
            let embeddedContent: Uint8Array | undefined;
            if (isDataUri(file)) {
                try {
                    embeddedContent = decodeDataUri(file).data;
                } catch (error) {
                    fail(ctxLabel, `data URI 解码失败：${error instanceof Error ? error.message : String(error)}`);
                }
            }
            context.images.set(id, {
                id,
                name: optionalText(attr(imageEl, "name")),
                file,
                ...(embeddedContent ? { embeddedContent } : {})
            });
        }
    }
}

type EffectValue =
    | {
        /**
         * 颜色分支的判别标记，固定为字符串 `color`。
         */
        kind: "color";
        /**
         * RGBA 颜色四分量 `[r, g, b, a]`；3 分量颜色会补 alpha 为 1，2 分量 `float2` 会补成 `[x, y, 0, 1]`。
         */
        rgba: [number, number, number, number];
    }
    | {
        /**
         * 标量分支的判别标记，固定为字符串 `scalar`。
         */
        kind: "scalar";
        /**
         * 标量数值：`float`/`int` 为解析后的数值，`bool` 会转换为 `1`（真）或 `0`（假）。
         */
        value: number;
    }
    | {
        /**
         * 纹理分支的判别标记，固定为字符串 `texture`。
         */
        kind: "texture";
        /**
         * 纹理或 sampler 引用：直接来自 `<texture>` 的 `texture`（缺失时取 `sampler`）属性；经 `resolveParamEffectValue` 解析 sampler/surface 时也可能是 newparam 的 sid。
         */
        texture: string;
        /**
         * 可选纹理坐标（UV 语义/集合名），来自 `<texture>` 的 `texcoord` 属性，转换贴图时写入 `TextureMap.uvSet`。
         */
        texcoord?: string;
        /**
         * 可选纹理单元（UV 通道序号），仅当 `unit` 属性为非负整数字符串时解析，转换贴图时写入 `textureUnit`。
         */
        unit?: number;
    }
    | {
        /**
         * 参数引用分支的判别标记，固定为字符串 `param`。
         */
        kind: "param";
        /**
         * 对效果作用域内 `newparam` 的引用 sid，来自 `<param>` 的 `ref` 属性，可带 `#` 前缀。
         */
        ref: string;
    };

/**
 * 把单个效果属性元素的子元素归一化为 `EffectValue`：`color`/`float2`/`float3`/`float4` 转颜色（短向量补零）或标量、`float`/`int`/`bool` 转标量、`texture` 转纹理引用、`param` 转参数引用；缺少必需属性或数值个数非法时抛错，没有可识别子元素时返回 `undefined`。
 * @param propEl 属性 XML 元素（如 `<diffuse>`），其子节点承载具体值。
 * @param propName 属性名（如 `diffuse`、`shininess`、`transparent`），用于错误与日志上下文。
 * @param effectLabel 所属效果标签（如 `effect #id`），用于错误上下文。
 * @returns 归一化的颜色/标量/纹理/参数值；没有可识别子节点时为 `undefined`。
 */
function parseEffectValue(propEl: XmlElement, propName: string, effectLabel: string): EffectValue | undefined {
    const valueContext = `${effectLabel}/${propName}`;
    const colorEl = child(propEl, "color");
    if (colorEl) {
        const values = parseFloatNumbers(getXmlText(colorEl), `${valueContext}/color`);
        if (values.length !== 3 && values.length !== 4) {
            fail(valueContext, `<color> 需要 3 或 4 个浮点数，实际为 ${values.length} 个。`);
        }
        return {
            kind: "color",
            rgba: [values[0], values[1], values[2], values.length === 4 ? values[3] : 1]
        };
    }
    for (const tag of ["float4", "float3", "float2"]) {
        const vectorEl = child(propEl, tag);
        if (!vectorEl) continue;
        const values = parseFloatNumbers(getXmlText(vectorEl), `${valueContext}/${tag}`);
        if (values.length === 1) return { kind: "scalar", value: values[0] };
        if (values.length === 2) return { kind: "color", rgba: [values[0], values[1], 0, 1] };
        if (values.length === 3 || values.length === 4) {
            return {
                kind: "color",
                rgba: [values[0], values[1], values[2], values.length === 4 ? values[3] : 1]
            };
        }
        fail(valueContext, `<${tag}> 需要 1~4 个浮点数，实际为 ${values.length} 个。`);
    }
    const floatEl = child(propEl, "float");
    if (floatEl) {
        return { kind: "scalar", value: parseFloatText(getXmlText(floatEl), `${valueContext}/float`) };
    }
    const intEl = child(propEl, "int");
    if (intEl) {
        return { kind: "scalar", value: parseFloatText(getXmlText(intEl), `${valueContext}/int`) };
    }
    const boolEl = child(propEl, "bool");
    if (boolEl) {
        const text = getXmlText(boolEl).trim().toLowerCase();
        return {
            kind: "scalar",
            value: text === "true" || text === "1" ? 1 : 0
        };
    }
    const textureEl = child(propEl, "texture");
    if (textureEl) {
        const texture = optionalText(attr(textureEl, "texture")) ?? optionalText(attr(textureEl, "sampler"));
        if (!texture) fail(valueContext, "<texture> 缺少必需属性 texture。");
        const unitText = optionalText(attr(textureEl, "unit"));
        const unit = unitText !== undefined && /^[0-9]+$/.test(unitText) ? Number(unitText) : undefined;
        return {
            kind: "texture",
            texture,
            ...(optionalText(attr(textureEl, "texcoord")) ? { texcoord: attr(textureEl, "texcoord") } : {}),
            ...(unit !== undefined ? { unit } : {})
        };
    }
    const paramEl = child(propEl, "param");
    if (paramEl) {
        const ref = optionalText(attr(paramEl, "ref"));
        if (!ref) fail(valueContext, "<param> 缺少必需属性 ref。");
        return { kind: "param", ref };
    }
    return undefined;
}

/**
 * 将纹理引用递归解析为已登记的 `ParsedImage`：先按去 `#` 的 id 直接查 `context.images`；否则在 `newParams` 中查找同名参数并探查其 `sampler*`、`surface`、`image` 子元素（`source` 文本、`instance_image` 的 url、`init_from` 引用、内嵌 image 的 id），用 `stack` 防止参数引用成环，解析不到时返回 `undefined`。
 * @param reference 要解析的图像或参数引用文本（可带 `#` 前缀）。
 * @param newParams 作用域内 `sid → newparam 元素` 的映射，用于追踪 sampler/surface 间接引用。
 * @param context 解析上下文，提供 `images` 登记表。
 * @param effectLabel 所属效果上下文标签（由上层统一传入，当前实现不参与分支或输出）。
 * @param stack 已访问的参数 id 集合，用于循环检测；首次调用可省略。
 * @returns 找到的图片记录（含 `file` 与可选 `embeddedContent`）；无法解析或引用成环时为 `undefined`。
 */
function resolveEffectImageRef(
    reference: string,
    newParams: Map<string, XmlElement>,
    context: ParseContext,
    effectLabel: string,
    stack: Set<string> = new Set()
): ParsedImage | undefined {
    const id = stripIdRef(reference);
    if (!id) return undefined;
    const direct = context.images.get(id);
    if (direct) return direct;
    if (stack.has(id)) return undefined;
    const paramEl = newParams.get(id);
    if (!paramEl) return undefined;
    const nextStack = new Set(stack);
    nextStack.add(id);
    for (const nested of paramEl.children) {
        if (/^sampler/i.test(nested.localName)) {
            const sourceEl = child(nested, "source");
            const instanceImage = child(nested, "instance_image");
            const nextRef = sourceEl
                ? getXmlText(sourceEl).trim()
                : instanceImage
                    ? attr(instanceImage, "url")
                    : undefined;
            if (nextRef) return resolveEffectImageRef(nextRef, newParams, context, effectLabel, nextStack);
        }
        if (nested.localName === "surface") {
            const instanceImage = child(nested, "instance_image");
            if (instanceImage) {
                const url = attr(instanceImage, "url");
                if (url) return resolveEffectImageRef(url, newParams, context, effectLabel, nextStack);
            }
            for (const initEl of children(nested, "init_from")) {
                const refEl = child(initEl, "ref");
                const nextRef = (refEl ? getXmlText(refEl) : getXmlText(initEl)).trim();
                if (nextRef) {
                    const resolved = resolveEffectImageRef(nextRef, newParams, context, effectLabel, nextStack);
                    if (resolved) return resolved;
                }
            }
        }
        if (nested.localName === "image") {
            const imageId = attr(nested, "id");
            if (imageId && context.images.has(imageId)) return context.images.get(imageId);
        }
    }
    return undefined;
}

/**
 * 把 `texture` 效果值转换成 `TextureMap`：通过 `resolveEffectImageRef` 定位图片并填入 `file` 与可选 `embeddedContent`；解析失败时记录去重警告并回退为去 `#` 的原始引用，另把 `texcoord` 写入 `uvSet`、数字 `unit` 写入 `textureUnit`。
 * @param value `kind` 为 `texture` 的效果值，携带纹理引用及可选 `texcoord`/`unit`。
 * @param newParams 作用域内 newparam 映射，传给图片引用解析。
 * @param context 解析上下文，用于收集警告。
 * @param effectLabel 所属效果标签，用于警告定位。
 * @param propName 当前材质属性名（如 `diffuse`），用于警告定位。
 * @returns 可供材质使用的 `TextureMap`。
 */
function createTextureMap(
    value: Extract<EffectValue, {
        /**
         * `texture` 分支的判别标记，固定为字符串 `texture`。
         */
        kind: "texture";
    }>,
    newParams: Map<string, XmlElement>,
    context: ParseContext,
    effectLabel: string,
    propName: string
): TextureMap {
    const image = resolveEffectImageRef(value.texture, newParams, context, effectLabel);
    let file: string;
    if (image) {
        file = image.file;
    } else {
        context.addWarning(`${effectLabel}/${propName}: 无法将 texture="${value.texture}" 解析到 image，已保留原始引用作为 file。`);
        file = stripIdRef(value.texture) || value.texture;
    }
    const map: TextureMap = { file };
    if (image?.embeddedContent) map.embeddedContent = image.embeddedContent;
    if (value.texcoord) map.uvSet = value.texcoord;
    if (value.unit !== undefined) (map as any).textureUnit = value.unit;
    return map;
}

/**
 * 把 `param` 效果值沿作用域 `newparam` 链递归展开为实际值：识别 `color`/`float2`/`float3`/`float4`/`float`/`int`/`bool`、`sampler*`、`surface`、`texture` 与嵌套 `param`；非 param 值原样返回，引用缺失或成环时记录警告并返回 `undefined`，数值个数非法时抛错。
 * @param value 待解析的效果值；只有 `kind` 为 `param` 时才会展开引用。
 * @param newParams 作用域内 `sid → newparam 元素` 的映射。
 * @param context 解析上下文，用于记录无法解析或循环引用的警告。
 * @param effectLabel 所属效果标签，用于警告/错误定位。
 * @param propName 当前材质/效果属性名，用于警告/错误定位。
 * @param seen 已访问的参数 sid 集合，用于检测循环；首次调用可省略。
 * @returns 解析得到的颜色/标量/纹理值；引用缺失、成环或参数没有可用内容时为 `undefined`。
 */
function resolveParamEffectValue(
    value: EffectValue,
    newParams: Map<string, XmlElement>,
    context: ParseContext,
    effectLabel: string,
    propName: string,
    seen: Set<string> = new Set()
): EffectValue | undefined {
    if (value.kind !== "param") return value;
    const sid = stripIdRef(value.ref);
    if (seen.has(sid)) {
        context.addWarning(`${effectLabel}/${propName}: param ref="${value.ref}" 形成循环。`);
        return undefined;
    }
    const paramEl = newParams.get(sid);
    if (!paramEl) {
        context.addWarning(`${effectLabel}/${propName}: 无法解析 param ref="${value.ref}"。`);
        return undefined;
    }
    const nextSeen = new Set(seen);
    nextSeen.add(sid);
    for (const nested of paramEl.children) {
        if (nested.localName === "color" || nested.localName === "float3" || nested.localName === "float4") {
            const values = parseFloatNumbers(getXmlText(nested), `${effectLabel}/newparam@${sid}/${nested.localName}`);
            if (values.length !== 3 && values.length !== 4) {
                if (nested.localName !== "color" && values.length === 2) {
                    return { kind: "color", rgba: [values[0], values[1], 0, 1] };
                }
                fail(`${effectLabel}/newparam@${sid}/${nested.localName}`, `<${nested.localName}> 需要 3 或 4 个浮点数，实际为 ${values.length} 个。`);
            }
            return { kind: "color", rgba: [values[0], values[1], values[2], values.length === 4 ? values[3] : 1] };
        }
        if (nested.localName === "float" || nested.localName === "int") {
            return { kind: "scalar", value: parseFloatText(getXmlText(nested), `${effectLabel}/newparam@${sid}/${nested.localName}`) };
        }
        if (nested.localName === "bool") {
            const text = getXmlText(nested).trim().toLowerCase();
            return { kind: "scalar", value: text === "true" || text === "1" ? 1 : 0 };
        }
        if (nested.localName === "float2") {
            const values = parseFloatNumbers(getXmlText(nested), `${effectLabel}/newparam@${sid}/float2`);
            if (values.length >= 1 && values.length <= 2) {
                return { kind: "color", rgba: [values[0], values[1] ?? 0, 0, 1] };
            }
            fail(`${effectLabel}/newparam@${sid}/float2`, `float2 需要 2 个浮点数，实际为 ${values.length} 个。`);
        }
        if (/^sampler/i.test(nested.localName) || nested.localName === "surface") {
            return { kind: "texture", texture: sid };
        }
        if (nested.localName === "texture") {
            const texture = optionalText(attr(nested, "texture")) ?? optionalText(attr(nested, "sampler")) ?? sid;
            if (!texture) fail(`${effectLabel}/newparam@${sid}/texture`, "缺少 texture 属性。");
            return {
                kind: "texture",
                texture,
                ...(optionalText(attr(nested, "texcoord")) ? { texcoord: attr(nested, "texcoord") } : {}),
                ...(optionalText(attr(nested, "unit")) && /^[0-9]+$/.test(attr(nested, "unit")!)
                    ? { unit: Number(attr(nested, "unit")) }
                    : {})
            };
        }
        if (nested.localName === "param") {
            const ref = optionalText(attr(nested, "ref"));
            if (ref) return resolveParamEffectValue({ kind: "param", ref }, newParams, context, effectLabel, propName, nextSeen);
        }
    }
    return undefined;
}

/**
 * 按固定系数 `0.212671 * r + 0.715160 * g + 0.072169 * b` 计算 RGB 加权亮度，用于 `RGB_ZERO`/`RGB_ONE` 透明模式的不透明度换算。
 * @param r 红色分量（通常位于 `0..1`）。
 * @param g 绿色分量（通常位于 `0..1`）。
 * @param b 蓝色分量（通常位于 `0..1`）。
 * @returns 加权亮度值。
 */
function luminance(r: number, g: number, b: number): number {
    return r * 0.212671 + g * 0.715160 + b * 0.072169;
}

interface TransparencyAccumulator {
    /**
     * `<transparent>` 颜色的 alpha 分量，默认 1；`A_ONE` 下作为不透明度因子，`A_ZERO` 下按 1 减该值处理。
     */
    transparentColorAlpha: number;
    /**
     * `<transparent>` 的 RGB 分量 `[r, g, b]`，默认 `[1, 1, 1]`；用于 `RGB_ZERO`/`RGB_ONE` 模式的亮度换算。
     */
    transparentRgb: [number, number, number];
    /**
     * `<transparent>` 的 `opaque` 属性取大写后的模式名（`A_ONE`、`A_ZERO`、`RGB_ZERO`、`RGB_ONE`），默认 `A_ONE`，决定最终不透明度公式。
     */
    transparentOpaque: string;
    /**
     * 可选的 `<transparency>` 标量值；在非贴图路径中缺省按 1 参与计算，贴图路径中会作为 `material.transparencyFactor` 保留。
     */
    transparencyValue?: number;
    /**
     * 是否已经处理过 `transparent` 或 `transparency` 属性，用于判断最终是否执行透明度汇总。
     */
    hasTransparency: boolean;
    /**
     * 是否已经处理过 `transparent` 属性；为真时最终会把 `transparentOpaqueMode` 与 `transparentAsTexture` 写回材质。
     */
    transparentSeen: boolean;
    /**
     * `transparent` 属性是否由纹理驱动，决定最终 `opacitySource` 是否为 `texture` 以及透明贴图处理方式。
     */
    transparentIsTexture: boolean;
    /**
     * 是否已经处理过 `transparency` 属性；为真时最终会写入 `transparencyAsTexture` 与 `transparencyMode`。
     */
    transparencySeen: boolean;
    /**
     * `transparency` 属性是否由纹理驱动；与 `transparentIsTexture` 共同决定最终是否走贴图透明度路径。
     */
    transparencyIsTexture: boolean;
}

/**
 * 创建材质透明度汇总用的初始状态：颜色 alpha 为 1、RGB 为 `[1, 1, 1]`、`opaque` 为 `A_ONE`，所有 seen/贴图标记为 `false` 且未设置标量值。
 * @returns 新的可变 `TransparencyAccumulator` 对象。
 */
function createTransparencyAccumulator(): TransparencyAccumulator {
    return {
        transparentColorAlpha: 1,
        transparentRgb: [1, 1, 1],
        transparentOpaque: "A_ONE",
        hasTransparency: false,
        transparentSeen: false,
        transparentIsTexture: false,
        transparencySeen: false,
        transparencyIsTexture: false
    };
}

/**
 * 将单个材质属性值应用到 Material。profile_COMMON 与 profile_CG/GLSL/HLSL/GLES 共用，
 * 保证透明/贴图/颜色语义完全一致。
 * @param material 目标 `Material` 对象，会直接写入颜色、标量、对应贴图及透明度状态。
 * @param propName COLLADA 材质属性名（`ambient`、`diffuse`、`shininess`、`transparent`、`transparency`、`index_of_refraction` 等）。
 * @param value 已完成 param 展开的单个属性值（颜色、标量或纹理）。
 * @param propEl 原始属性 XML 元素；可为 `undefined`，仅在读取 `transparent` 的 `opaque` 属性时使用。
 * @param newParams 当前作用域内的 `newparam` 映射，用于创建纹理贴图时追踪图片引用。
 * @param context 解析上下文，用于创建贴图及记录警告。
 * @param effectLabel 所属效果标签，用于警告上下文。
 * @param maps 输出参数：本次材质解析中已创建的全部 `TextureMap` 会追加到此数组。
 * @param transparency 透明度累积器，跨属性记录 `transparent`/`transparency` 的值与标记，供最终汇总使用。
 */
function applyMaterialPropertyValue(
    material: Material,
    propName: string,
    value: EffectValue,
    propEl: XmlElement | undefined,
    newParams: Map<string, XmlElement>,
    context: ParseContext,
    effectLabel: string,
    maps: TextureMap[],
    transparency: TransparencyAccumulator
): void {
    if (propName === "transparent") {
        transparency.hasTransparency = true;
        transparency.transparentSeen = true;
        transparency.transparentOpaque = ((propEl ? attr(propEl, "opaque") : undefined) ?? "A_ONE").toUpperCase();
    }
    if (propName === "transparency") {
        transparency.hasTransparency = true;
        transparency.transparencySeen = true;
    }
    if (value.kind === "color") {
        const [r, g, b, a] = value.rgba;
        const color = new Vector3(r, g, b);
        switch (propName) {
            case "ambient": material.ambient = color; break;
            case "diffuse": material.diffuse = color; break;
            case "specular": material.specular = color; break;
            case "emission": material.emissive = color; break;
            case "reflective": material.reflectionColor = color; break;
            case "transparent":
                material.transparentColor = color;
                transparency.transparentColorAlpha = a;
                transparency.transparentRgb = [r, g, b];
                break;
            default:
                context.addWarning(`${effectLabel}/${propName}: color 值不适用于该属性，已忽略。`);
        }
    } else if (value.kind === "scalar") {
        switch (propName) {
            case "shininess": material.specularExponent = value.value; break;
            case "reflectivity": material.reflectionFactor = value.value; break;
            case "transparency": transparency.transparencyValue = value.value; break;
            case "index_of_refraction": material.opticalDensity = value.value; break;
            default:
                context.addWarning(`${effectLabel}/${propName}: scalar 值不适用于该属性，已忽略。`);
        }
    } else if (value.kind === "texture") {
        const field = MAP_FIELD_BY_PROPERTY[propName];
        if (!field) return;
        const map = createTextureMap(value, newParams, context, effectLabel, propName);
        if (propName === "transparent") transparency.transparentIsTexture = true;
        else if (propName === "transparency") transparency.transparencyIsTexture = true;
        (material as any)[field] = map;
        maps.push(map);
    }
}

/**
 * 在材质属性收集完成后合并透明信息：写入透明模式与 `*AsTexture` 标记，按 `A_ONE`/`A_ZERO`/`RGB_ONE`/`RGB_ZERO` 计算并钳制 `opacity`，或把透明度标记为由贴图驱动。
 * @param material 待写入透明度结果的目标材质，会设置 `opacity`、`transparencyFactor`、`opacitySource` 以及透明模式相关的扩展字段。
 * @param transparency 解析期间累积的透明颜色 RGBA、不透明模式、`transparency` 标量，以及透明颜色/透明度是否由贴图提供的标志。
 */
function finalizeMaterialTransparency(
    material: Material,
    transparency: TransparencyAccumulator
): void {
    if (!transparency.hasTransparency) return;
    const {
        transparentColorAlpha, transparentRgb, transparentOpaque, transparencyValue,
        transparentSeen, transparentIsTexture, transparencySeen, transparencyIsTexture
    } = transparency;
    if (transparentSeen) {
        (material as any).transparentOpaqueMode = transparentOpaque;
        (material as any).transparentAsTexture = transparentIsTexture;
    }
    if (transparencySeen) {
        (material as any).transparencyAsTexture = transparencyIsTexture;
        (material as any).transparencyMode = transparencyIsTexture ? "texture" : "float";
    }
    const textureDriven = transparentIsTexture || transparencyIsTexture;
    if (textureDriven) {
        // 贴图驱动的透明度不能由默认白色或占位颜色推导标量 opacity；
        // 保留 alphaMap/transparencyMap 与 opaque 模式，由消费方采样贴图后计算。
        (material as any).opacitySource = "texture";
        if (transparentIsTexture && material.alphaMap) {
            (material.alphaMap as any).opaqueMode = transparentOpaque;
        }
        if (transparencyIsTexture && material.transparencyMap) {
            (material.transparencyMap as any).opaqueMode = transparentOpaque;
        }
        if (transparencyValue !== undefined) material.transparencyFactor = transparencyValue;
    } else {
        (material as any).opacitySource = "computed";
        const transparencyFactor = transparencyValue ?? 1;
        let opacity: number;
        switch (transparentOpaque) {
            case "A_ZERO":
                opacity = 1 - transparentColorAlpha * transparencyFactor;
                break;
            case "RGB_ZERO":
                opacity = 1 - luminance(transparentRgb[0], transparentRgb[1], transparentRgb[2]) * transparencyFactor;
                break;
            case "RGB_ONE":
                opacity = luminance(transparentRgb[0], transparentRgb[1], transparentRgb[2]) * transparencyFactor;
                break;
            case "A_ONE":
            default:
                opacity = transparentColorAlpha * transparencyFactor;
                break;
        }
        material.opacity = Math.max(0, Math.min(1, opacity));
        material.transparencyFactor = transparencyFactor;
    }
}

/**
 * 解析单个 `<effect>`：没有 `profile_COMMON` 时按优先级（GLSL、CG、HLSL、GLES2、GLES）转交可编程解析，否则解析 COMMON 的 lambert/phong/blinn/constant shader 并映射颜色、标量与贴图；不支持的 profile 仅保留材质名称并记录限制。
 * @param effectEl `library_effects` 下的 `<effect>` 元素，需提供 `id` 属性。
 * @param context 解析上下文，用于记录警告与限制、注册 effect，并访问贴图等资源。
 * @returns 包含 `id`、`name`、profile 信息、可编程参数映射与已解析 `material` 的 `ParsedEffect`。
 */
function parseStandardEffect(
    effectEl: XmlElement,
    context: ParseContext
): ParsedEffect {
    const id = requireAttr(effectEl, "id", "library_effects/effect");
    const name = optionalText(attr(effectEl, "name"));
    const effectLabel = `effect #${id}`;
    const material: Material = { name: name ?? id };
    const parsed: ParsedEffect = { id, name, material };
    const profiles = effectEl.children.filter(el => /^profile_/i.test(el.localName));
    const profileCommon = child(effectEl, "profile_COMMON");
    if (!profileCommon) {
        const candidate = PROGRAMMABLE_PROFILE_PRIORITY.find(item => child(effectEl, item.element));
        if (candidate) {
            const profileEl = child(effectEl, candidate.element)!;
            parsed.profile = candidate.name;
            parsed.programmable = true;
            parsed.profileElementName = profileEl.localName;
            const result = parseProgrammableProfile(effectEl, profileEl, candidate.name, context, effectLabel, material);
            parsed.newParams = result.newParams;
            parsed.paramToProperty = result.paramToProperty;
            parsed.profileMetadata = result.metadata;
            parsed.material = material;
            return parsed;
        }
        parsed.profile = profiles[0]?.localName;
        context.addLimitation(`${effectLabel} 使用不支持的 profile ${parsed.profile ?? "(none)"}，仅保留材质名称。`);
        context.addWarning(`${effectLabel}: 不支持的 profile ${parsed.profile ?? "(none)"}，仅保留材质名称。`);
        return parsed;
    }
    parsed.profile = "COMMON";

    const newParams = new Map<string, XmlElement>();
    const paramStack: XmlElement[] = [profileCommon];
    while (paramStack.length > 0) {
        const element = paramStack.pop()!;
        for (let i = element.children.length - 1; i >= 0; i--) {
            const nested = element.children[i];
            if (nested.localName === "newparam") {
                const sid = optionalText(attr(nested, "sid"));
                if (sid && !newParams.has(sid)) newParams.set(sid, nested);
            }
            paramStack.push(nested);
        }
    }

    let shaderEl: XmlElement | undefined;
    for (const techniqueEl of children(profileCommon, "technique")) {
        for (const nested of techniqueEl.children) {
            if (SHADER_TYPES.has(nested.localName.toLowerCase())) {
                shaderEl = nested;
                break;
            }
        }
        if (shaderEl) break;
    }
    if (!shaderEl) {
        for (const nested of profileCommon.children) {
            if (SHADER_TYPES.has(nested.localName.toLowerCase())) {
                shaderEl = nested;
                break;
            }
        }
    }
    if (!shaderEl) {
        context.addWarning(`${effectLabel}: profile_COMMON 中未找到 lambert/phong/blinn/constant shader。`);
        return parsed;
    }
    const shader = shaderEl.localName.toLowerCase();
    parsed.shader = shader;
    const illuminationByShader: Record<string, number> = { constant: 0, lambert: 1, phong: 2, blinn: 3 };
    material.illumination = illuminationByShader[shader];
    (material as any).daeProfile = shader;

    const transparency = createTransparencyAccumulator();
    const maps: TextureMap[] = [];

    for (const propEl of shaderEl.children) {
        const propName = propEl.localName.toLowerCase();
        if (!["ambient", "diffuse", "specular", "emission", "reflective", "transparent", "transparency", "shininess", "reflectivity", "index_of_refraction", "bump", "normal"].includes(propName)) {
            continue;
        }
        let value = parseEffectValue(propEl, propName, effectLabel);
        if (!value) {
            context.addWarning(`${effectLabel}/${propName}: 未识别的参数结构，已忽略。`);
            continue;
        }
        value = resolveParamEffectValue(value, newParams, context, effectLabel, propName);
        if (!value) continue;
        applyMaterialPropertyValue(material, propName, value, propEl, newParams, context, effectLabel, maps, transparency);
    }

    finalizeMaterialTransparency(material, transparency);

    if (maps.length > 0) material.textures = maps;
    parsed.material = material;
    return parsed;
}

// ---------------------------------------------------------------------------
// 可编程效果：profile_CG / profile_GLSL / profile_HLSL / profile_GLES(2)
// ---------------------------------------------------------------------------

const STANDARD_EFFECT_PROPERTIES = new Set([
    "ambient", "diffuse", "specular", "emission", "reflective", "transparent",
    "transparency", "shininess", "reflectivity", "index_of_refraction", "bump", "normal"
]);

const PROGRAMMABLE_PROFILE_PRIORITY: Array<{
    /**
     * `<effect>` 中的 profile 子元素名（如 `profile_GLSL`），用于通过 `child(effectEl, item.element)` 查找该 profile。
     */
    element: string;
    /**
     * 该 profile 对应的标准化名称（如 `GLSL`），写入 `parsed.profile` 与材质元数据。
     */
    name: string;
}> = [
    { element: "profile_GLSL", name: "GLSL" },
    { element: "profile_CG", name: "CG" },
    { element: "profile_HLSL", name: "HLSL" },
    { element: "profile_GLES2", name: "GLES2" },
    { element: "profile_GLES", name: "GLES" }
];

const CAMERA_PROPERTY_ALIASES: Record<string, string> = {
    xfov: "fieldOfViewX",
    yfov: "fieldOfViewY",
    fov: "fieldOfView",
    fieldofview: "fieldOfView",
    fieldofviewx: "fieldOfViewX",
    fieldofviewy: "fieldOfViewY",
    aspect_ratio: "aspectRatio",
    aspectratio: "aspectRatio",
    znear: "nearPlane",
    nearplane: "nearPlane",
    zfar: "farPlane",
    farplane: "farPlane",
    xmag: "xmag",
    ymag: "ymag"
};

const LIGHT_PROPERTY_ALIASES: Record<string, string> = {
    color: "color",
    colour: "color",
    intensity: "intensity",
    falloff_angle: "coneAngle",
    falloffangle: "coneAngle",
    coneangle: "coneAngle",
    falloff_exponent: "falloffExponent",
    falloffexponent: "falloffExponent",
    constant_attenuation: "constantAttenuation",
    constantattenuation: "constantAttenuation",
    linear_attenuation: "linearAttenuation",
    linearattenuation: "linearAttenuation",
    quadratic_attenuation: "quadraticAttenuation",
    quadraticattenuation: "quadraticAttenuation"
};

const LIGHT_VECTOR_PROPERTIES = new Set(["color"]);

/**
 * 递归深拷贝普通数据：数组逐项复制，TypedArray 用 `slice()` 复制，普通对象逐属性复制，原始值原样返回。
 * @param value 待复制的值；支持数组、TypedArray 与嵌套普通对象，不处理循环引用。
 * @returns 与输入结构相同但可独立修改的深拷贝结果。
 */
function clonePlainData<T>(value: T): T {
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map(item => clonePlainData(item)) as unknown as T;
    if (ArrayBuffer.isView(value)) return (value as any).slice();
    const result: Record<string, any> = {};
    for (const [key, nested] of Object.entries(value as Record<string, any>)) {
        result[key] = clonePlainData(nested);
    }
    return result as T;
}

/**
 * 收集可编程 effect 的 `newparam`：先登记 `<effect>` 下的直接子元素（按 `sid`、回退到 `id` 去重），再深度优先遍历 profile 内的嵌套 `newparam`，同名定义以首次出现者为准。
 * @param effectEl 所属 `<effect>` 元素，其直接子级 `newparam` 会先被登记。
 * @param profileEl 可编程 profile 元素，遍历其所有后代 `newparam` 并补充尚未登记的名称。
 * @returns 从 `sid`（回退到 `id`）到 `newparam` 元素的映射表，保留首次出现的定义。
 */
function collectNewParamsFromElement(effectEl: XmlElement, profileEl: XmlElement): Map<string, XmlElement> {
    const map = new Map<string, XmlElement>();
    for (const nested of effectEl.children) {
        if (nested.localName !== "newparam") continue;
        const sid = optionalText(attr(nested, "sid")) ?? optionalText(attr(nested, "id"));
        if (sid && !map.has(sid)) map.set(sid, nested);
    }
    const stack: XmlElement[] = [...profileEl.children].reverse();
    while (stack.length > 0) {
        const element = stack.pop()!;
        if (element.localName === "newparam") {
            const sid = optionalText(attr(element, "sid")) ?? optionalText(attr(element, "id"));
            if (sid && !map.has(sid)) map.set(sid, element);
        }
        for (let i = element.children.length - 1; i >= 0; i--) stack.push(element.children[i]);
    }
    return map;
}

/**
 * 将可编程 profile 中带类型的值元素解析为 `{ type, value }`：支持 `float`、`int`、`bool`、`float2`/`float3`/`float4` 与 `color`（三通道时自动补 alpha 为 1）；空的 `float`/`int` 按 0 处理。
 * @param element 类型值 XML 元素，按其 `localName` 决定解析方式。
 * @param label 数值解析失败时用于定位的上下文标签。
 * @returns 类型标签与实际值组成的对象；不支持的标签返回 `undefined`。
 */
function parseTypedValueElement(element: XmlElement, label: string): {
    /**
     * 解析得到的 COLLADA 值类型标签：`float`、`int`、`bool`、`float2`–`float4` 或 `color`。
     */
    type: string;
    /**
     * 对应的值：标量或布尔值、`float2/3/4` 的数值数组，以及补齐 4 分量的 `color` RGBA 数组。
     */
    value: any;
} | undefined {
    switch (element.localName) {
        case "float":
        case "int": {
            const text = getXmlText(element).trim();
            return { type: element.localName, value: text.length > 0 ? parseFloatText(text, label) : 0 };
        }
        case "bool": {
            const text = getXmlText(element).trim().toLowerCase();
            return { type: "bool", value: text === "true" || text === "1" };
        }
        case "float2":
        case "float3":
        case "float4": {
            const expected = element.localName === "float2" ? 2 : element.localName === "float3" ? 3 : 4;
            const values = parseFloatNumbers(getXmlText(element), label, expected);
            return { type: element.localName, value: Array.from(values) };
        }
        case "color": {
            const values = parseFloatNumbers(getXmlText(element), label);
            if (values.length !== 3 && values.length !== 4) {
                fail(label, `<color> 需要 3 或 4 个浮点数，实际为 ${values.length} 个。`);
            }
            return { type: "color", value: [values[0], values[1], values[2], values.length === 4 ? values[3] : 1] };
        }
        default:
            return undefined;
    }
}

/**
 * 为单个 `newparam` 生成元数据摘要：识别 sampler、surface、texture、param 与标量/向量/颜色值，并解析其引用的图片、采样/包围/过滤设置及 `texcoord`。
 * @param sid 该 `newparam` 的 `sid`，作为摘要中的参数标识。
 * @param newParamEl 要描述的 `newparam` XML 元素。
 * @param newParams 当前 effect 的全部 `newparam` 映射，用于递归解析 sampler/surface 的图片引用。
 * @param context 解析上下文，用于解析图片并记录相关诊断。
 * @param effectLabel 所属 effect 的标签（如 `effect #id`），拼入诊断信息与子元素标签。
 * @returns 描述该参数的摘要对象，包含 `sid`、`type` 及按类型收集的附加字段。
 */
function describeProgrammableNewParam(
    sid: string,
    newParamEl: XmlElement,
    newParams: Map<string, XmlElement>,
    context: ParseContext,
    effectLabel: string
): any {
    const label = `${effectLabel}/newparam@${sid}`;
    const rawType = newParamEl.children.find(el => el.localName !== "annotate" && el.localName !== "semantic")?.localName
        ?? "unknown";
    if (/^sampler/i.test(rawType)) {
        const body = child(newParamEl, rawType)!;
        const sourceEl = child(body, "source");
        const instanceImage = child(body, "instance_image");
        const sourceRef = sourceEl
            ? stripIdRef(getXmlText(sourceEl).trim())
            : optionalText(attr(instanceImage ?? undefined, "url"))
                ? stripIdRef(attr(instanceImage!, "url")!)
                : undefined;
        const image = resolveEffectImageRef(sid, newParams, context, effectLabel);
        const textureEl = child(newParamEl, "texture");
        const summary: any = {
            sid,
            type: rawType,
            ...(sourceRef !== undefined ? { source: sourceRef } : {}),
            ...(image ? { image: image.id, file: image.file } : {}),
            ...(textureEl ? {
                texture: optionalText(attr(textureEl, "texture")) ?? optionalText(attr(textureEl, "sampler")),
                ...(optionalText(attr(textureEl, "texcoord")) ? { texcoord: attr(textureEl, "texcoord") } : {})
            } : {})
        };
        for (const key of ["wrap_s", "wrap_t", "wrap_p", "minfilter", "magfilter", "mipfilter", "texcoord", "border_color"]) {
            const childEl = child(body, key);
            if (childEl) {
                const text = getXmlText(childEl).trim();
                summary[key] = key === "border_color"
                    ? Array.from(parseFloatNumbers(text, `${label}/${key}`))
                    : text;
            }
        }
        return summary;
    }
    if (rawType === "surface") {
        const body = child(newParamEl, "surface")!;
        let imageRef: string | undefined;
        const instanceImage = child(body, "instance_image");
        if (instanceImage) imageRef = optionalText(attr(instanceImage, "url"));
        for (const initEl of children(body, "init_from")) {
            const refEl = child(initEl, "ref");
            const text = (refEl ? getXmlText(refEl) : getXmlText(initEl)).trim();
            if (text.length > 0) { imageRef = text; break; }
        }
        const image = resolveEffectImageRef(sid, newParams, context, effectLabel);
        return {
            sid,
            type: "surface",
            surfaceType: optionalText(attr(body, "type")) ?? "2D",
            ...(imageRef !== undefined ? { image: stripIdRef(imageRef) } : {}),
            ...(image ? { file: image.file } : {})
        };
    }
    if (rawType === "texture") {
        const body = child(newParamEl, "texture")!;
        return {
            sid,
            type: "texture",
            texture: optionalText(attr(body, "texture")) ?? optionalText(attr(body, "sampler")) ?? sid,
            ...(optionalText(attr(body, "texcoord")) ? { texcoord: attr(body, "texcoord") } : {})
        };
    }
    if (rawType === "param") {
        return { sid, type: "param", ref: optionalText(attr(child(newParamEl, "param")!, "ref")) };
    }
    for (const nested of newParamEl.children) {
        const typed = parseTypedValueElement(nested, `${label}/${nested.localName}`);
        if (typed) return { sid, ...typed };
    }
    return { sid, type: rawType };
}

/**
 * 按 uniform/sampler 的 `sid` 命名习惯猜测对应的 COLLADA 材质属性（如 `normal`、`bump`、`diffuse`、`transparency`、`shininess`），仅在缺少显式属性时作为推断依据。
 * @param sid 待推断的参数名，会转为小写后匹配常见关键词。
 * @param isTexture 为 `true` 时按贴图槽位（normal/bump/emission/diffuse 等）匹配，否则按标量或颜色属性匹配。
 * @returns 匹配到的材质属性名；无法识别时返回 `undefined`。
 */
function inferMaterialPropertyFromName(sid: string, isTexture: boolean): string | undefined {
    const lower = sid.toLowerCase();
    if (isTexture) {
        if (/normal/.test(lower)) return "normal";
        if (/bump|height/.test(lower)) return "bump";
        if (/displace/.test(lower)) return "displacement";
        if (/emissi/.test(lower)) return "emission";
        if (/ambient|occlusion|\bao\b/.test(lower)) return "ambient";
        if (/specular/.test(lower)) return "specular";
        if (/reflect/.test(lower)) return "reflective";
        if (/transparen|alpha|opacity/.test(lower)) return "transparent";
        if (/diffus|albedo|basecolor|base_?map|colou?rmap/.test(lower)) return "diffuse";
        return undefined;
    }
    if (/shininess|specular_?power|specularexponent|gloss/.test(lower)) return "shininess";
    if (/reflectivity|reflection_?factor/.test(lower)) return "reflectivity";
    if (/index_?of_?refraction|\bior\b|refraction/.test(lower)) return "index_of_refraction";
    if (/ambient/.test(lower)) return "ambient";
    if (/emissi/.test(lower)) return "emission";
    if (/specular/.test(lower)) return "specular";
    if (/reflect/.test(lower)) return "reflective";
    if (/transparen|opacity/.test(lower)) return "transparency";
    if (/diffus|albedo|base_?colou?r/.test(lower)) return "diffuse";
    return undefined;
}

/**
 * 扫描可编程 profile 的 `<technique>`/`<pass>`，收集 shader 或 program 的 `stage`、`language`、`entry`、`name`、源码引用与内联源码，以及渲染状态列表；只做元数据提取，不编译着色器。
 * @param profileEl 可编程 profile 元素，扫描其下的 technique 与 pass。
 * @param context 解析上下文；当前实现以 `void context` 显式忽略，仅为统一接口保留。
 * @param label 所属 effect 的标签；当前实现同样未使用，仅保留参数。
 * @returns 每项含可选 `sid`/`id` 与 `passes`（每 pass 含 `shaders`、可选 `renderStates`）的 technique 元数据数组。
 */
function collectProgrammableShaderInfo(profileEl: XmlElement, context: ParseContext, label: string): any[] {
    const techniques: any[] = [];
    const techniqueEls = profileEl.children.filter(el => el.localName === "technique");
    for (const techniqueEl of techniqueEls) {
        const passes: any[] = [];
        const passEls = techniqueEl.children.filter(el => el.localName === "pass");
        const effectivePasses = passEls.length > 0 ? passEls : [techniqueEl];
        for (let passIndex = 0; passIndex < effectivePasses.length; passIndex++) {
            const passEl = effectivePasses[passIndex];
            const shaders: any[] = [];
            const stack: XmlElement[] = [...passEl.children].reverse();
            const visited = new Set<XmlElement>();
            while (stack.length > 0) {
                const element = stack.pop()!;
                if (visited.has(element)) continue;
                visited.add(element);
                if (element.localName === "shader" || element.localName === "program") {
                    if (element.localName === "program" && children(element, "shader").length > 0) {
                        // <program><shader>...</shader></program> 包装：由内层 shader 负责记录源码。
                        for (let i = element.children.length - 1; i >= 0; i--) stack.push(element.children[i]);
                        continue;
                    }
                    const imports: string[] = [];
                    let inline = "";
                    let language: string | undefined = optionalText(attr(element, "language"));
                    const inlineChildren = children(element, "inline");
                    if (inlineChildren.length > 0) {
                        inline = inlineChildren.map(el => getXmlText(el)).join("\n").trim();
                    }
                    for (const sourcesEl of children(element, "sources")) {
                        for (const importEl of children(sourcesEl, "import")) {
                            const ref = optionalText(attr(importEl, "ref"));
                            if (ref) imports.push(ref);
                            if (optionalText(attr(importEl, "language"))) language = attr(importEl, "language");
                        }
                        for (const inlineEl of children(sourcesEl, "inline")) {
                            const text = getXmlText(inlineEl).trim();
                            if (text.length > 0) inline = inline ? `${inline}\n${text}` : text;
                        }
                    }
                    if (!inline && element.localName === "program") {
                        const programText = getXmlText(element).trim();
                        if (programText.length > 0) inline = programText;
                    }
                    const shaderEntry: any = {
                        ...(optionalText(attr(element, "stage")) ? { stage: attr(element, "stage")!.toUpperCase() } : {}),
                        ...(language ? { language } : {}),
                        ...(optionalText(attr(element, "entry")) ? { entry: attr(element, "entry") } : {}),
                        ...(optionalText(attr(element, "name")) ? { name: attr(element, "name") } : {}),
                        imports,
                        inlineLength: inline.length
                    };
                    if (inline.length > 0) shaderEntry.inline = inline;
                    shaders.push(shaderEntry);
                    // 不进入 shader 内部继续扫描，避免把 GLSL 内联文本当 XML 结构处理。
                    continue;
                }
                if (element.localName === "newparam" || element.localName === "annotate") continue;
                for (let i = element.children.length - 1; i >= 0; i--) stack.push(element.children[i]);
            }
            const statesEl = child(passEl, "states");
            const renderStates: any[] = [];
            if (statesEl) {
                const statesStack: XmlElement[] = [...statesEl.children].reverse();
                while (statesStack.length > 0) {
                    const stateEl = statesStack.pop()!;
                    renderStates.push({
                        name: stateEl.localName,
                        ...(Object.keys(stateEl.attributes ?? {}).length > 0 ? { attributes: { ...stateEl.attributes } } : {}),
                        text: getXmlText(stateEl).trim()
                    });
                    for (let i = stateEl.children.length - 1; i >= 0; i--) statesStack.push(stateEl.children[i]);
                }
            }
            passes.push({
                index: passIndex,
                ...(optionalText(attr(passEl, "sid")) ? { sid: attr(passEl, "sid") } : {}),
                shaders,
                ...(renderStates.length > 0 ? { renderStates } : {})
            });
        }
        techniques.push({
            ...(optionalText(attr(techniqueEl, "sid")) ? { sid: attr(techniqueEl, "sid") } : {}),
            ...(optionalText(attr(techniqueEl, "id")) ? { id: attr(techniqueEl, "id") } : {}),
            passes
        });
    }
    void context;
    void label;
    return techniques;
}

/**
 * 收集可编程 profile 的纹理单元：扫描 `<texture>` 的 `unit`、`texture`/`sampler` 引用与 `texcoord` 并去重，再把未被显式引用、但类型为 sampler 的 `newparam` 作为 `implicit: true` 的候选追加。
 * @param profileEl 可编程 profile 元素，递归扫描其中的 `<texture>`（跳过 `newparam` 内部）。
 * @param newParams 当前 effect 的 `newparam` 映射，用于解析 sampler 对应的图片并补充隐式纹理单元。
 * @param context 解析上下文，用于通过 `context.images` 查找图片及生成诊断信息。
 * @param effectLabel 所属 effect 的标签，用于解析图片引用时的诊断信息。
 * @returns 纹理单元元数据数组，每项可含 `unit`、`sampler`、`texcoord`、`image`、`file`，隐式项带 `implicit: true`（并可能带 `platform`）。
 */
function collectProgrammableTextureUnits(profileEl: XmlElement, newParams: Map<string, XmlElement>, context: ParseContext, effectLabel: string): any[] {
    const units: any[] = [];
    const seen = new Set<string>();
    const stack: XmlElement[] = [...profileEl.children].reverse();
    while (stack.length > 0) {
        const element = stack.pop()!;
        if (element.localName === "texture") {
            const samplerRef = optionalText(attr(element, "texture")) ?? optionalText(attr(element, "sampler"));
            const unitText = optionalText(attr(element, "unit"));
            const texcoord = optionalText(attr(element, "texcoord"));
            const key = `${unitText ?? ""}|${samplerRef ?? ""}|${texcoord ?? ""}`;
            if ((samplerRef || unitText !== undefined) && !seen.has(key)) {
                seen.add(key);
                const image = samplerRef && newParams.has(stripIdRef(samplerRef))
                    ? resolveEffectImageRef(samplerRef, newParams, context, effectLabel)
                    : samplerRef && context.images.get(stripIdRef(samplerRef))
                        ? context.images.get(stripIdRef(samplerRef))
                        : undefined;
                units.push({
                    ...(unitText !== undefined ? { unit: Number(unitText) } : {}),
                    ...(samplerRef ? { sampler: stripIdRef(samplerRef) } : {}),
                    ...(texcoord ? { texcoord } : {}),
                    ...(image ? { image: image.id, file: image.file } : {})
                });
            }
        }
        if (element.localName === "newparam") continue;
        for (let i = element.children.length - 1; i >= 0; i--) stack.push(element.children[i]);
    }
    // 同时把未被 <texture> 显式引用的 sampler newparam 记录为纹理单元候选。
    let implicitIndex = 0;
    for (const [sid, paramEl] of newParams) {
        const anyTextureElement = units.some(unit => unit.sampler === sid);
        if (anyTextureElement) continue;
        const first = paramEl.children[0];
        if (!first || !/^sampler/i.test(first.localName)) continue;
        const image = resolveEffectImageRef(sid, newParams, context, effectLabel);
        units.push({
            unit: implicitIndex++,
            sampler: sid,
            ...(optionalText(attr(first, "platform")) ? { platform: attr(first, "platform") } : {}),
            ...(image ? { image: image.id, file: image.file } : {}),
            implicit: true
        });
    }
    return units;
}

/**
 * 解析可编程 profile（GLSL/CG/HLSL/GLES/GLES2）：汇总 `newparam`，应用显式材质属性，按命名推断未显式给出的属性，并记录纹理单元、shader 元数据、推断结果及参数到属性的映射。
 * @param effectEl 包含该 profile 的 `<effect>` 元素，用于读取 effect 级 `newparam`。
 * @param profileEl 要解析的可编程 profile XML 元素。
 * @param profileName 标准化后的 profile 名称（如 `GLSL`），写入 `daeProfile` 与元数据。
 * @param context 解析上下文，用于记录警告/限制及访问图片等资源。
 * @param effectLabel 所属 effect 的标签，用于诊断信息与子元素标签。
 * @param material 要填充的材质对象，函数会写入颜色、标量、贴图、`illumination`、`opacity` 与 `daeProfileMetadata` 等字段。
 * @returns `{ newParams, metadata, paramToProperty }`：原始 `newparam` 表、写入 `material.daeProfileMetadata` 的元数据，以及 `sid` 到材质属性名的映射。
 */
function parseProgrammableProfile(
    effectEl: XmlElement,
    profileEl: XmlElement,
    profileName: string,
    context: ParseContext,
    effectLabel: string,
    material: Material
): {
    /**
     * 从 effect 与 profile 收集到的 `sid` → `newparam` 元素映射，供后续解析 `setparam` 与参数引用时复用。
     */
    newParams: Map<string, XmlElement>;
    /**
     * 写入 `material.daeProfileMetadata` 的描述信息，含 profile、参数摘要、纹理单元、属性来源、推断结果与 shader 元数据。
     */
    metadata: any;
    /**
     * `newparam` 的 `sid` 到已确定材质属性名的映射，用于在 `instance_effect/setparam` 中把覆盖值应用到正确的材质槽。
     */
    paramToProperty: Record<string, string>;
} {
    const newParams = collectNewParamsFromElement(effectEl, profileEl);
    const paramSummaries: Record<string, any> = {};
    for (const [sid, paramEl] of newParams) {
        paramSummaries[sid] = describeProgrammableNewParam(sid, paramEl, newParams, context, effectLabel);
    }
    const transparency = createTransparencyAccumulator();
    const maps: TextureMap[] = [];
    const propertySummary: Record<string, any> = {};
    const paramToProperty: Record<string, string> = {};
    const inferredProperties: Record<string, string> = {};
    const explicitFields = new Set<string>();

    // 1) 显式材质属性元素（profile/technique/pass 任意层级，newparam 内部除外）。
    const propertyElements: XmlElement[] = [];
    const stack: XmlElement[] = [...profileEl.children].reverse();
    while (stack.length > 0) {
        const element = stack.pop()!;
        const lower = element.localName.toLowerCase();
        if (STANDARD_EFFECT_PROPERTIES.has(lower)) propertyElements.push(element);
        if (element.localName === "newparam" || element.localName === "shader" || element.localName === "program") continue;
        for (let i = element.children.length - 1; i >= 0; i--) stack.push(element.children[i]);
    }
    for (const propEl of propertyElements) {
        const propName = propEl.localName.toLowerCase();
        let value = parseEffectValue(propEl, propName, effectLabel);
        if (!value) continue;
        const referencedSid = value.kind === "param"
            ? stripIdRef(value.ref)
            : value.kind === "texture"
                ? stripIdRef(value.texture)
                : undefined;
        value = resolveParamEffectValue(value, newParams, context, effectLabel, propName) ?? value;
        if (referencedSid && value.kind !== "param") paramToProperty[referencedSid] = propName;
        applyMaterialPropertyValue(material, propName, value, propEl, newParams, context, effectLabel, maps, transparency);
        explicitFields.add(value.kind === "texture" ? (MAP_FIELD_BY_PROPERTY[propName] ?? propName) : propName);
        const summary: any = { source: "explicit", kind: value.kind };
        if (value.kind === "color") summary.value = value.rgba.slice();
        else if (value.kind === "scalar") summary.value = value.value;
        else if (value.kind === "texture") {
            const map = (material as any)[MAP_FIELD_BY_PROPERTY[propName]];
            summary.texture = stripIdRef(value.texture);
            if (value.texcoord) summary.texcoord = value.texcoord;
            if (map?.file) summary.file = map.file;
        }
        propertySummary[propName] = summary;
    }

    // 2) 按 uniform/newparam 命名惯例推断材质参数/贴图（显式属性优先）。
    const scalarFieldByProp: Record<string, string> = {
        shininess: "specularExponent",
        reflectivity: "reflectionFactor",
        index_of_refraction: "opticalDensity",
        transparency: "transparency"
    };
    for (const [sid, summary] of Object.entries(paramSummaries) as Array<[string, any]>) {
        const isTexture = /^sampler/i.test(summary.type) || summary.type === "surface" || summary.type === "texture";
        const isValue = ["float", "int", "bool", "float2", "float3", "float4", "color"].includes(summary.type);
        const propName = inferMaterialPropertyFromName(sid, isTexture);
        if (!propName) continue;
        if (isTexture) {
            const mapField = MAP_FIELD_BY_PROPERTY[propName] as string | undefined;
            if (!mapField) continue;
            if (explicitFields.has(mapField) || (material as any)[mapField] !== undefined) continue;
            const texcoord = summary.texcoord ?? summary.texture?.texcoord;
            const value: EffectValue = {
                kind: "texture",
                texture: sid,
                ...(texcoord ? { texcoord } : {})
            };
            applyMaterialPropertyValue(material, propName, value, undefined, newParams, context, effectLabel, maps, transparency);
            if ((material as any)[mapField] !== undefined) {
                inferredProperties[sid] = propName;
                paramToProperty[sid] = propName;
                explicitFields.add(mapField);
                propertySummary[propName] = {
                    source: "inferred",
                    kind: "texture",
                    sampler: sid,
                    ...((material as any)[mapField]?.file ? { file: (material as any)[mapField].file } : {})
                };
            }
        } else if (isValue) {
            if (scalarFieldByProp[propName]) {
                const scalarField = scalarFieldByProp[propName];
                if (explicitFields.has(scalarField) || (material as any)[scalarField] !== undefined) continue;
                const raw = summary.value;
                const scalar = Array.isArray(raw)
                    ? (propName === "transparency" && raw.length >= 4 ? raw[3] : raw[0])
                    : typeof raw === "boolean" ? (raw ? 1 : 0) : raw;
                if (typeof scalar !== "number") continue;
                applyMaterialPropertyValue(material, propName, { kind: "scalar", value: scalar }, undefined, newParams, context, effectLabel, maps, transparency);
                inferredProperties[sid] = propName;
                paramToProperty[sid] = propName;
                explicitFields.add(scalarField);
                propertySummary[propName] = { source: "inferred", kind: "scalar", value: scalar, parameter: sid };
            } else if (["ambient", "diffuse", "specular", "emission", "reflective", "transparent"].includes(propName)) {
                if (explicitFields.has(propName) || (material as any)[propName] !== undefined) continue;
                const raw = summary.value;
                let rgba: [number, number, number, number] | undefined;
                if (Array.isArray(raw)) {
                    if (raw.length === 2) rgba = [raw[0], raw[1], 0, 1];
                    else if (raw.length === 3) rgba = [raw[0], raw[1], raw[2], 1];
                    else if (raw.length >= 4) rgba = [raw[0], raw[1], raw[2], raw[3]];
                } else if (typeof raw === "number") {
                    rgba = [raw, raw, raw, 1];
                }
                if (!rgba) continue;
                applyMaterialPropertyValue(material, propName, { kind: "color", rgba }, undefined, newParams, context, effectLabel, maps, transparency);
                inferredProperties[sid] = propName;
                paramToProperty[sid] = propName;
                explicitFields.add(propName);
                propertySummary[propName] = { source: "inferred", kind: "color", value: rgba.slice(), parameter: sid };
            }
        }
    }
    finalizeMaterialTransparency(material, transparency);
    if (maps.length > 0) {
        const existing = material.textures ? material.textures.slice() : [];
        for (const map of maps) if (!existing.includes(map)) existing.push(map);
        material.textures = existing;
    }
    if (material.opacity === undefined && material.transparencyFactor !== undefined) {
        // 显式透明度的标量路径已在 finalize 中写入 opacity；保留此分支作为透明标志。
    }
    const hasSpecular = material.specular !== undefined || material.specularMap !== undefined;
    const hasDiffuse = material.diffuse !== undefined || material.diffuseMap !== undefined;
    if (material.illumination === undefined) {
        material.illumination = hasSpecular && material.specularExponent !== undefined ? 2 : hasSpecular ? 3 : hasDiffuse ? 1 : 0;
    }
    (material as any).daeProfile = profileName;

    // 3) 贴图单元与着色器源码元数据（不编译着色器）。
    const textureUnits = collectProgrammableTextureUnits(profileEl, newParams, context, effectLabel);
    for (const map of maps) {
        if ((map as any).textureUnit !== undefined) continue;
        const matchedIndex = textureUnits.findIndex(unit =>
            unit.file === map.file && (unit.texcoord === undefined || unit.texcoord === map.uvSet)
        );
        if (matchedIndex >= 0) (map as any).textureUnit = textureUnits[matchedIndex].unit ?? matchedIndex;
    }
    const techniques = collectProgrammableShaderInfo(profileEl, context, effectLabel);
    const metadata: any = {
        profile: profileName,
        profileElement: profileEl.localName,
        platform: optionalText(attr(profileEl, "platform")) ?? null,
        parameters: paramSummaries,
        textureUnits,
        properties: propertySummary,
        inferredProperties,
        techniques,
        setparams: {},
        shaderCompilation: "not-performed",
        shaderCount: techniques.reduce((sum, technique) => sum + technique.passes.reduce((pSum: number, pass: any) => pSum + pass.shaders.length, 0), 0)
    };
    (material as any).daeProfileMetadata = metadata;
    return { newParams, metadata, paramToProperty };
}

/**
 * 应用 `<instance_effect>` 中的 `technique_hint` 与 `setparam` 覆盖：把覆盖值解析为颜色、标量或贴图并写入 `material`，同时更新 `daeProfileMetadata` 的 `techniqueHints`、`parameters` 与 `setparams` 记录。
 * @param material 由 effect 复制的材质，函数会按 `setparam` 覆盖其属性并追加贴图。
 * @param effect 对应的可编程 `ParsedEffect`，需带 `newParams` 与 `profileMetadata`，并提供 `paramToProperty` 用于定位属性。
 * @param instanceEffectEl 材质中的 `<instance_effect>` 元素，从中读取 `technique_hint` 和 `setparam`。
 * @param context 解析上下文，用于记录无法解析覆盖值或未匹配到属性的警告。
 */
function applyProgrammableSetparams(
    material: Material,
    effect: ParsedEffect,
    instanceEffectEl: XmlElement,
    context: ParseContext
): void {
    if (!effect.programmable || !effect.newParams || !effect.profileMetadata) return;
    const metadata = (material as any).daeProfileMetadata;
    if (!metadata) return;
    const newParams = effect.newParams;
    const effectLabel = `effect #${effect.id}/instance_effect`;
    const transparency = createTransparencyAccumulator();
    const maps: TextureMap[] = [];
    for (const hintEl of children(instanceEffectEl, "technique_hint")) {
        const hint = {
            ...(optionalText(attr(hintEl, "platform")) ? { platform: attr(hintEl, "platform") } : {}),
            ...(optionalText(attr(hintEl, "profile")) ? { profile: attr(hintEl, "profile") } : {}),
            ...(optionalText(attr(hintEl, "ref")) ? { ref: attr(hintEl, "ref") } : {})
        };
        if (!metadata.techniqueHints) metadata.techniqueHints = [];
        metadata.techniqueHints.push(hint);
    }
    for (const setparamEl of children(instanceEffectEl, "setparam")) {
        const ref = optionalText(attr(setparamEl, "ref"));
        if (!ref) continue;
        const sid = stripIdRef(ref);
        let value = parseEffectValue(setparamEl, `setparam@${sid}`, effectLabel);
        if (!value) {
            const first = setparamEl.children[0];
            if (first && /^sampler/i.test(first.localName)) {
                value = { kind: "texture", texture: sid };
            } else if (first && first.localName === "surface") {
                value = { kind: "texture", texture: sid };
            }
        }
        if (!value) {
            context.addWarning(`${effectLabel}: setparam ref="${ref}" 的值无法解析，已忽略。`);
            continue;
        }
        if (value.kind === "param") {
            value = resolveParamEffectValue(value, newParams, context, effectLabel, `setparam@${sid}`) ?? value;
        }
        const propName = effect.paramToProperty?.[sid] ?? inferMaterialPropertyFromName(sid, value.kind === "texture");
        if (!propName) {
            context.addWarning(`${effectLabel}: setparam ref="${ref}" 未匹配到材质属性，仅记录到元数据。`);
        } else {
            applyMaterialPropertyValue(material, propName, value, setparamEl, newParams, context, effectLabel, maps, transparency);
        }
        const record: any = { kind: value.kind };
        if (value.kind === "color") record.value = value.rgba.slice();
        else if (value.kind === "scalar") record.value = value.value;
        else if (value.kind === "texture") {
            record.texture = stripIdRef(value.texture);
            const map = propName ? (material as any)[MAP_FIELD_BY_PROPERTY[propName] as string] : undefined;
            if (map?.file) record.file = map.file;
        }
        metadata.setparams[sid] = record;
        if (metadata.parameters[sid]) {
            metadata.parameters[sid] = { ...metadata.parameters[sid], ...record, overridden: true };
        } else {
            metadata.parameters[sid] = { sid, overridden: true, ...record };
        }
    }
    finalizeMaterialTransparency(material, transparency);
    if (maps.length > 0) {
        const existing = material.textures ? material.textures : (material.textures = []);
        for (const map of maps) if (!existing.includes(map)) existing.push(map);
    }
    if (effect.paramToProperty) metadata.paramToProperty = { ...effect.paramToProperty };
}

/**
 * 解析文档中所有 `library_effects` 下的 `<effect>`，把结果写入 `context.effects`，并向 `context.metadata.effects` 添加 effect 摘要（profile、shader、着色器/参数/纹理单元数量与贴图数）。
 * @param root COLLADA 文档根元素（或其包含 `library_effects` 的祖先元素）。
 * @param context 解析上下文，提供 effect 注册表与元数据输出。
 */
function parseEffects(root: XmlElement, context: ParseContext): void {
    const summaries: any[] = [];
    for (const library of children(root, "library_effects")) {
        for (const effectEl of children(library, "effect")) {
            const parsed = parseStandardEffect(effectEl, context);
            context.effects.set(parsed.id, parsed);
            const material = parsed.material;
            summaries.push({
                id: parsed.id,
                name: parsed.name ?? parsed.id,
                profile: parsed.profile ?? null,
                ...(parsed.shader ? { shader: parsed.shader } : {}),
                programmable: parsed.programmable === true,
                ...(parsed.profileMetadata
                    ? {
                        shaderCount: parsed.profileMetadata.shaderCount,
                        parameterCount: Object.keys(parsed.profileMetadata.parameters).length,
                        textureUnitCount: parsed.profileMetadata.textureUnits.length,
                        techniques: parsed.profileMetadata.techniques.map((technique: any) => technique.sid ?? null)
                    }
                    : {}),
                textureCount: material.textures?.length ?? 0
            });
        }
    }
    if (summaries.length > 0) context.metadata.effects = summaries;
}

/**
 * 复制材质并改用指定名称：顶层字段浅拷贝，同时逐个复制全部贴图槽、`textures` 数组以及 `daeProfileMetadata`/`daeExtras`，避免多个 material 共享可变对象。
 * @param material 要复制的源材质，通常来自已解析的 effect。
 * @param name 副本使用的新名称（取 `library_materials/material` 的 `name`，缺省为 `id`）。
 * @returns 字段值相互独立、名称为 `name` 的材质副本。
 */
function copyMaterial(material: Material, name: string): Material {
    const clone: Material = { ...material, name };
    for (const field of MATERIAL_MAP_FIELDS) {
        const map = material[field] as TextureMap | undefined;
        if (map) (clone as any)[field] = { ...map };
    }
    if (material.textures) clone.textures = material.textures.map(map => ({ ...map }));
    if ((material as any).daeProfileMetadata) {
        (clone as any).daeProfileMetadata = clonePlainData((material as any).daeProfileMetadata);
    }
    if ((material as any).daeExtras) {
        (clone as any).daeExtras = clonePlainData((material as any).daeExtras);
    }
    return clone;
}

/**
 * 解析 `library_materials`：按 `instance_effect` 的 `url` 找到对应 effect，复制其材质并应用可编程 `setparam` 覆盖，再以名称为键注册到 `context.model.materials`，同时记录 `id` 到名称的映射。
 * @param root COLLADA 文档根元素（或包含 `library_materials` 的祖先元素）。
 * @param context 解析上下文，提供 effect 表、目标模型、警告收集与 `materialNameById` 映射。
 */
function parseMaterials(root: XmlElement, context: ParseContext): void {
    for (const library of children(root, "library_materials")) {
        for (const materialEl of children(library, "material")) {
            const id = requireAttr(materialEl, "id", "library_materials/material");
            const name = optionalText(attr(materialEl, "name")) ?? id;
            const instanceEffect = child(materialEl, "instance_effect");
            let material: Material = { name };
            if (instanceEffect) {
                const url = optionalText(attr(instanceEffect, "url"));
                if (!url) {
                    context.addWarning(`material #${id}: instance_effect 缺少 url，使用空材质。`);
                } else {
                    const effectId = stripIdRef(url);
                    const effect = context.effects.get(effectId);
                    if (!effect) {
                        context.addWarning(`material #${id}: instance_effect 引用不存在的 effect #${effectId}，使用空材质。`);
                    } else {
                        material = copyMaterial(effect.material, name);
                        (material as any).effectId = effectId;
                        if (effect.shader) (material as any).daeProfile = effect.shader;
                        if (effect.programmable) {
                            applyProgrammableSetparams(material, effect, instanceEffect, context);
                        }
                    }
                }
            } else {
                context.addWarning(`material #${id}: 缺少 instance_effect，使用空材质。`);
            }
            context.materialNameById.set(id, name);
            if (Object.prototype.hasOwnProperty.call(context.model.materials, name)) {
                context.addWarning(`多个 material 使用相同名称 "${name}"，后者覆盖前者。`);
            }
            const materialExtras = extractExtras(materialEl);
            if (materialExtras) (material as any).daeExtras = materialExtras;
            Object.defineProperty(context.model.materials, name, {
                value: material,
                enumerable: true,
                configurable: true,
                writable: true
            });
        }
    }
}

// ---------------------------------------------------------------------------
// 几何 source 与图元
// ---------------------------------------------------------------------------

interface VerticesDef {
    /**
     * `<vertices>` 的 `id`，图元的 `VERTEX` 输入通过它查找该定义。
     */
    id: string;
    /**
     * `<vertices>` 的可选 `name` 属性，仅作为可读标识保留。
     */
    name?: string;
    /**
     * 该 `<vertices>` 下所有 `<input>` 的语义、source 引用与可选层号列表。
     */
    inputs: Array<{
        /**
         * 转成大写后的输入语义（如 `POSITION`、`NORMAL`、`TEXCOORD`），来自 `<input semantic>`。
         */
        semantic: string;
        /**
         * `<input source>` 去掉 `#` 前缀后的 source `id`。
         */
        sourceRef: string;
        /**
         * `<input set>` 解析出的非负层号；未提供时省略。
         */
        set?: number;
    }>;
}

interface StreamBinding {
    /**
     * 属性语义：已知属性会规范化为 `POSITION`、`NORMAL`、`TEXCOORD`、`COLOR`、`TANGENT`、`TEXBINORMAL`，未消费的输入保留原始语义并进入校验列表。
     */
    semantic: string;
    /**
     * 该绑定的层号，如 `TEXCOORD1` 或带 `set=2` 的颜色输入会归入对应的 set。
     */
    set: number;
    /**
     * 用于读取该属性的几何 `ParsedSourceStream`。
     */
    source: ParsedSourceStream;
    /**
     * 该属性在交错 `<p>` 每个顶点角中的索引偏移；`vertex` 模式下恒为 0。
     */
    offset: number;
    /**
     * 索引来源：`p` 表示从 `<p>` 的该偏移取索引，`vertex` 表示直接复用当前位置的顶点索引。
     */
    mode: "p" | "vertex";
}

interface CompiledBindings {
    /**
     * 交错索引步长，等于图元所有外层 `<input>` 的 `offset` 最大值加 1，即每顶点角占用的索引个数。
     */
    stride: number;
    /**
     * 始终启用的 `POSITION` 绑定，来自 `VERTEX` 输入并通过 `<vertices>` 指向位置 source。
     */
    position: StreamBinding;
    /**
     * 法线层集合，键为 `set`，值为对应流绑定。
     */
    normals: Map<number, StreamBinding>;
    /**
     * UV 层集合，键为 `set`，值为对应流绑定。
     */
    uv: Map<number, StreamBinding>;
    /**
     * 颜色层集合，键为 `set`，值为对应流绑定。
     */
    colors: Map<number, StreamBinding>;
    /**
     * 切线层集合（`TANGENT` 或 `TEXTANGENT`），键为 `set`。
     */
    tangents: Map<number, StreamBinding>;
    /**
     * 副法线层集合（`TEXBINORMAL` 或 `BINORMAL`），键为 `set`。
     */
    binormals: Map<number, StreamBinding>;
    /**
     * 其它未专门消费的输入语义绑定，仅参与索引范围校验，不写入输出网格。
     */
    validation: StreamBinding[];
}

interface PolygonDef {
    /**
     * 外轮廓的顶点角索引数组，采用交错布局，长度须为 `stride` 的整数倍。
     */
    outerP: number[];
    /**
     * 各孔洞的顶点角索引数组；每个数组同样采用交错布局，且至少包含 3 个顶点角。
     */
    holesP: number[][];
}

type PrimitiveKind = "triangles" | "polylist" | "polygons" | "tristrips" | "trifans" | "lines" | "linestrips";

interface ParsedPrimitive {
    /**
     * 图元类型，取 COLLADA 元素名：`triangles`、`polylist`、`polygons`、`tristrips`、`trifans`、`lines` 或 `linestrips`。
     */
    kind: PrimitiveKind;
    /**
     * 图元元素的可选 `name` 属性，在输出中用作面的 `group` 分组名。
     */
    name?: string;
    /**
     * 图元元素的 `material` 属性，即材质符号（symbol），后续通过 `bind_material/instance_material` 解析为真正的材质名称。
     */
    material?: string;
    /**
     * 该图元编译后的输入绑定，包含 `stride`、位置流和所有属性层。
     */
    bindings: CompiledBindings;
    /**
     * 交错索引数组，用于 `triangles` 与 `polylist`；每 `stride` 个整数构成一个顶点角。
     */
    p?: number[];
    /**
     * `polylist` 中各多边形的顶点数，总和须与 `<p>` 的顶点角数一致。
     */
    vcount?: number[];
    /**
     * `polygons` 图元的多边形定义列表（外环与孔洞索引数组）。
     */
    polygons?: PolygonDef[];
    /**
     * `tristrips`/`trifans`/`lines`/`linestrips` 的多个 `<p>` 索引数组，每项对应一个 strip/fan 或线列表片段。
     */
    pArrays?: number[][];
}

/**
 * 解析 `<float_array>`：先校验声明的 `count` 不超过文本长度（防止截断数据），再按 `count` 读取浮点数，并返回可选 `id`、`name` 与数值数组。
 * @param arrayEl 要解析的 `<float_array>` 元素，必须提供非负整数 `count` 属性。
 * @param context 出现非法 `count` 或浮点数解析失败时用于错误定位的标签。
 * @returns `{ id?, name?, values }`，其中 `values` 为按 `count` 解析得到的 `Float64Array`。
 */
function parseFloatArrayElement(
    arrayEl: XmlElement,
    context: string
): {
    /**
     * `<float_array>` 的 `id` 属性（若提供），供 accessor 的 `source` 引用。
     */
    id?: string;
    /**
     * `<float_array>` 的可选 `name` 属性，仅保留为可读标识。
     */
    name?: string;
    /**
     * 按声明的 `count` 解析得到的 `Float64Array` 数值。
     */
    values: Float64Array;
} {
    const count = parseRequiredUIntAttr(arrayEl, "count", context);
    const text = getXmlText(arrayEl);
    if (count > text.length) {
        fail(
            context,
            `float_array 声明的 count=${count} 超过文本长度 ${text.length}，数据截断或 count 非法。`
        );
    }
    const values = parseFloatNumbers(text, context, count);
    return {
        id: optionalText(attr(arrayEl, "id")),
        name: optionalText(attr(arrayEl, "name")),
        values
    };
}

interface RawFloatSource {
    /**
     * `<source>` 的 `id`。
     */
    id: string;
    /**
     * `<source>` 的可选 `name` 属性。
     */
    name?: string;
    /**
     * `float_array` 元素中的原始浮点值。
     */
    values: Float64Array;
    /**
     * accessor 的起始偏移（以数组元素计，缺省为 0）。
     */
    offset: number;
    /**
     * 相邻元素在 `values` 中的间隔（以浮点分量计），可大于实际分量数。
     */
    stride: number;
    /**
     * accessor 声明的元素数量；没有 accessor 时为 `values.length / stride`。
     */
    count: number;
    /**
     * 按 `param` 顺序记录的 `name`，未命名的参数以 `undefined` 占位。
     */
    paramNames: (string | undefined)[];
    /**
     * 按 `param` 顺序记录的 `type`，未声明时以 `undefined` 占位。
     */
    paramTypes: (string | undefined)[];
    /** 每个元素可用的连续分量数量（等于 accessor stride）。 */
    componentCount: number;
    /**
     * 是否存在 `technique_common/accessor`；为 `false` 时直接按 `defaultStride` 切分 `float_array`。
     */
    hasAccessor: boolean;
}

interface RawNameSource {
    /**
     * `<source>` 的 `id`。
     */
    id: string;
    /**
     * `<source>` 的可选 `name` 属性。
     */
    name?: string;
    /**
     * `Name_array`/`IDREF_array` 按空白切分得到的名称或引用 token 列表。
     */
    values: string[];
    /**
     * accessor 的起始偏移（以 token 计，缺省为 0）。
     */
    offset: number;
    /**
     * 元素在 token 列表中的间隔（缺省为 1）。
     */
    stride: number;
    /**
     * accessor 声明的元素数量；没有 accessor 时为 token 总数。
     */
    count: number;
}

/**
 * 按原始访问器布局读取一个浮点分量，位置为 `offset + elementIndex * stride + component`；不做边界检查，调用方需先按 `count` 与 `stride` 校验范围。
 * @param source 由 `parseRawFloatSource` 得到的数值 source，提供 `values`、`offset` 与 `stride`。
 * @param elementIndex 元素（如关键帧）下标，从 0 开始且应小于 `source.count`。
 * @param component 该元素内的分量下标（例如 float4x4 的 0–15）。
 * @returns 对应位置的原始浮点值。
 */
function readRawFloat(source: RawFloatSource, elementIndex: number, component: number): number {
    return source.values[
        source.offset + elementIndex * source.stride + component
    ];
}

/**
 * 在 `<source>` 的直接子元素中查找 `id` 等于 `arrayId` 的数组；找不到时回退到文档 `idIndex`，且只接受非 `<source>` 元素，避免把 source 自身当成数组。
 * @param sourceEl 所属 `<source>` 元素，优先在其直接子级中查找。
 * @param arrayId accessor 的 `source` 属性去掉 `#` 后的数组 ID。
 * @param idIndex 文档级 ID 索引，用于查找位于 source 外部的共享数组。
 * @returns 匹配的 XML 数组元素；未找到时返回 `undefined`。
 */
function findSourceArrayElement(
    sourceEl: XmlElement,
    arrayId: string,
    idIndex: Map<string, XmlElement>
): XmlElement | undefined {
    for (const nested of sourceEl.children) {
        if (attr(nested, "id") === arrayId) return nested;
    }
    const indexed = idIndex.get(arrayId);
    return indexed && indexed.localName !== "source" ? indexed : undefined;
}

/**
 * 读取动画/控制器使用的数值 source。与几何 source 不同，float4x4 等参数只声明一个
 * param 名称却跨越 16 个分量，因此这里以 accessor 的 stride 作为分量数。
 * @param sourceEl 要读取的 `<source>` 元素；accessor 所引用的数组必须是 `<float_array>`。
 * @param context 报错与标签使用的上下文前缀，也用于解析 accessor 与数组引用。
 * @param idIndex 文档级 ID 索引，供 accessor 引用 `<source>` 外部的数组时查找。
 * @param defaultStride 缺少 `technique_common/accessor` 时每个元素占用的分量数，默认值为 1。
 */
function parseRawFloatSource(
    sourceEl: XmlElement,
    context: string,
    idIndex: Map<string, XmlElement>,
    defaultStride = 1
): RawFloatSource {
    const id = requireAttr(sourceEl, "id", context);
    const name = optionalText(attr(sourceEl, "name"));
    const accessorEl = child(child(sourceEl, "technique_common"), "accessor");
    let arrayEl: XmlElement | undefined;
    if (accessorEl) {
        const accessorSource = requireAttr(accessorEl, "source", `${context}source #${id}/accessor`);
        const arrayId = stripIdRef(accessorSource);
        arrayEl = findSourceArrayElement(sourceEl, arrayId, idIndex);
        if (!arrayEl) fail(`${context}source #${id}`, `accessor 引用的数组 #${arrayId} 不存在。`);
    } else {
        arrayEl = sourceEl.children.find(nested =>
            nested.localName === "float_array" || nested.localName === "Name_array" || nested.localName === "IDREF_array"
        );
        if (!arrayEl) fail(`${context}source #${id}`, "缺少数组元素与 technique_common/accessor。");
    }
    if (arrayEl.localName !== "float_array") {
        fail(`${context}source #${id}`, `accessor 引用的数组 #${attr(arrayEl, "id") ?? "?"} 类型为 <${arrayEl.localName}>，需要 float_array。`);
    }
    const array = parseFloatArrayElement(arrayEl, `${context}source #${id}/float_array #${attr(arrayEl, "id") ?? "?"}`);
    let count: number;
    let offset = 0;
    let stride = defaultStride;
    const paramNames: (string | undefined)[] = [];
    const paramTypes: (string | undefined)[] = [];
    const hasAccessor = accessorEl !== undefined;
    if (accessorEl) {
        count = parseRequiredUIntAttr(accessorEl, "count", `${context}source #${id}/accessor`);
        offset = parseOptionalUIntAttr(accessorEl, "offset", 0, `${context}source #${id}/accessor`);
        stride = parseOptionalUIntAttr(accessorEl, "stride", 1, `${context}source #${id}/accessor`);
        if (stride < 1) fail(`${context}source #${id}/accessor`, `stride 必须 >= 1，实际为 ${stride}。`);
        for (const paramEl of children(accessorEl, "param")) {
            paramNames.push(optionalText(attr(paramEl, "name")));
            paramTypes.push(optionalText(attr(paramEl, "type")));
        }
        const requiredEnd = offset + count * stride;
        if (!Number.isSafeInteger(requiredEnd) || requiredEnd > array.values.length || offset > array.values.length) {
            fail(
                `${context}source #${id}/accessor`,
                `访问范围越界：offset=${offset}, count=${count}, stride=${stride} 需要索引至 ${requiredEnd}，` +
                `但 float_array 长度为 ${array.values.length}。`
            );
        }
    } else {
        if (stride < 1) stride = 1;
        if (array.values.length % stride !== 0) {
            fail(
                `${context}source #${id}`,
                `缺少 accessor 时 float_array 长度 ${array.values.length} 必须能被默认 stride=${stride} 整除。`
            );
        }
        count = array.values.length / stride;
    }
    return {
        id,
        ...(name !== undefined ? { name } : {}),
        values: array.values,
        offset,
        stride,
        count,
        paramNames,
        paramTypes,
        componentCount: stride,
        hasAccessor
    };
}

/**
 * 解析名称类 source（用于蒙皮/动画等）：支持 `<Name_array>` 与 `<IDREF_array>`，校验声明的 `count` 与文本 token 数一致，并按可选 accessor 的 `count`/`offset`/`stride` 确定切分范围。
 * @param sourceEl 要读取的 `<source>` 元素，须包含 `Name_array` 或 `IDREF_array`。
 * @param context 错误定位与标签使用的上下文前缀。
 * @param idIndex 文档级 ID 索引，用于解析 accessor 指向的外部数组。
 * @returns `RawNameSource`，包含 `id`、可选 `name`、字符串 `values`、`offset`、`stride` 与 `count`。
 */
function parseRawNameSource(
    sourceEl: XmlElement,
    context: string,
    idIndex: Map<string, XmlElement>
): RawNameSource {
    const id = requireAttr(sourceEl, "id", context);
    const name = optionalText(attr(sourceEl, "name"));
    const accessorEl = child(child(sourceEl, "technique_common"), "accessor");
    let arrayEl: XmlElement | undefined;
    if (accessorEl) {
        const accessorSource = requireAttr(accessorEl, "source", `${context}source #${id}/accessor`);
        const arrayId = stripIdRef(accessorSource);
        arrayEl = findSourceArrayElement(sourceEl, arrayId, idIndex);
        if (!arrayEl) fail(`${context}source #${id}`, `accessor 引用的数组 #${arrayId} 不存在。`);
    } else {
        arrayEl = sourceEl.children.find(nested =>
            nested.localName === "Name_array" || nested.localName === "IDREF_array"
        );
        if (!arrayEl) fail(`${context}source #${id}`, "缺少 Name_array/IDREF_array。");
    }
    if (arrayEl.localName !== "Name_array" && arrayEl.localName !== "IDREF_array") {
        fail(`${context}source #${id}`, `数组 #${attr(arrayEl, "id") ?? "?"} 类型为 <${arrayEl.localName}>，需要 Name_array/IDREF_array。`);
    }
    const declaredCount = parseRequiredUIntAttr(arrayEl, "count", `${context}source #${id}/${arrayEl.localName}`);
    const text = getXmlText(arrayEl).trim();
    const tokens = text.length === 0 ? [] : text.split(/\s+/);
    if (tokens.length !== declaredCount) {
        fail(
            `${context}source #${id}/${arrayEl.localName}`,
            `名称数量 ${tokens.length} 与声明的 count=${declaredCount} 不一致。`
        );
    }
    let count: number;
    let offset = 0;
    let stride = 1;
    if (accessorEl) {
        count = parseRequiredUIntAttr(accessorEl, "count", `${context}source #${id}/accessor`);
        offset = parseOptionalUIntAttr(accessorEl, "offset", 0, `${context}source #${id}/accessor`);
        stride = parseOptionalUIntAttr(accessorEl, "stride", 1, `${context}source #${id}/accessor`);
        if (stride < 1) fail(`${context}source #${id}/accessor`, `stride 必须 >= 1，实际为 ${stride}。`);
        const requiredEnd = offset + count * stride;
        if (!Number.isSafeInteger(requiredEnd) || requiredEnd > tokens.length || offset > tokens.length) {
            fail(
                `${context}source #${id}/accessor`,
                `访问范围越界：offset=${offset}, count=${count}, stride=${stride} 超过名称数量 ${tokens.length}。`
            );
        }
    } else {
        count = tokens.length;
    }
    return {
        id,
        ...(name !== undefined ? { name } : {}),
        values: tokens,
        offset,
        stride,
        count
    };
}

/**
 * 解析几何使用的浮点 source：要求存在 `technique_common/accessor` 且引用 `<float_array>`，校验 `param` 数量不超过 `stride`、访问范围不越界，并建立命名分量映射（未命名的 param 被跳过；没有任何 param 时使用全部 stride 分量）。
 * @param sourceEl 要解析的几何 `<source>` 元素。
 * @param context 错误定位与标签使用的上下文前缀。
 * @param idIndex 文档级 ID 索引，用于 accessor 引用外部数组。
 * @returns `ParsedSourceStream`，包含原始数值、`offset`、`stride`、`count`、`componentIndices`、`paramNames` 与命名分量数 `componentCount`。
 */
function parseSourceElement(
    sourceEl: XmlElement,
    context: string,
    idIndex: Map<string, XmlElement>
): ParsedSourceStream {
    const id = requireAttr(sourceEl, "id", context);
    const name = optionalText(attr(sourceEl, "name"));
    const accessorEl = child(child(sourceEl, "technique_common"), "accessor");
    if (!accessorEl) fail(`${context}source #${id}`, "缺少 technique_common/accessor。");
    const accessorSource = requireAttr(accessorEl, "source", `${context}source #${id}/accessor`);
    const arrayId = stripIdRef(accessorSource);
    let arrayEl: XmlElement | undefined;
    for (const nested of sourceEl.children) {
        if (attr(nested, "id") === arrayId) {
            arrayEl = nested;
            break;
        }
    }
    if (!arrayEl) arrayEl = idIndex.get(arrayId);
    if (!arrayEl) fail(`${context}source #${id}`, `accessor 引用的数组 #${arrayId} 不存在。`);
    if (arrayEl.localName !== "float_array") {
        fail(`${context}source #${id}`, `accessor 引用的数组 #${arrayId} 类型为 <${arrayEl.localName}>，仅支持 float_array。`);
    }
    const array = parseFloatArrayElement(arrayEl, `${context}source #${id}/float_array #${arrayId}`);
    const count = parseRequiredUIntAttr(accessorEl, "count", `${context}source #${id}/accessor`);
    const offset = parseOptionalUIntAttr(accessorEl, "offset", 0, `${context}source #${id}/accessor`);
    const stride = parseOptionalUIntAttr(accessorEl, "stride", 1, `${context}source #${id}/accessor`);
    if (stride < 1) fail(`${context}source #${id}/accessor`, `stride 必须 >= 1，实际为 ${stride}。`);
    const paramEls = children(accessorEl, "param");
    if (paramEls.length > stride) {
        fail(`${context}source #${id}/accessor`, `param 数量 ${paramEls.length} 超过 stride=${stride}。`);
    }
    const paramNames = paramEls.map(el => optionalText(attr(el, "name")));
    let componentIndices = paramNames
        .map((paramName, index) => (paramName !== undefined ? index : -1))
        .filter(index => index >= 0);
    if (componentIndices.length === 0) {
        if (paramEls.length === 0) {
            componentIndices = Array.from({ length: stride }, (_, index) => index);
        } else {
            fail(`${context}source #${id}/accessor`, "所有 param 均未提供 name，无法映射分量。");
        }
    }
    const requiredEnd = offset + count * stride;
    if (!Number.isSafeInteger(requiredEnd) || requiredEnd > array.values.length || offset > array.values.length) {
        fail(
            `${context}source #${id}/accessor`,
            `访问范围越界：offset=${offset}, count=${count}, stride=${stride} 需要索引至 ${requiredEnd}，` +
            `但 float_array 长度为 ${array.values.length}。`
        );
    }
    return {
        id,
        ...(name !== undefined ? { name } : {}),
        values: array.values,
        offset,
        stride,
        count,
        componentIndices,
        paramNames,
        componentCount: componentIndices.length
    };
}

/**
 * 解析 `<vertices>`：读取每个 `<input>` 的大写 semantic、去掉 `#` 的 source 引用及可选非负 `set`，并要求至少存在一个 `POSITION` 输入。
 * @param element `<vertices>` 元素，须带 `id`。
 * @param context 错误标签上下文前缀。
 * @returns 包含 `id`、可选 `name` 与 `inputs` 数组的 `VerticesDef`。
 */
function parseVerticesDef(element: XmlElement, context: string): VerticesDef {
    const id = requireAttr(element, "id", `${context}vertices`);
    const inputs = children(element, "input").map(inputEl => {
        const semantic = requireAttr(inputEl, "semantic", `${context}vertices #${id}/input`).toUpperCase();
        const sourceRef = stripIdRef(requireAttr(inputEl, "source", `${context}vertices #${id}/input`));
        const setAttr = attr(inputEl, "set");
        const set = setAttr !== undefined && setAttr.length > 0
            ? parseUnsignedInteger(setAttr, `${context}vertices #${id}/input`, "属性 set")
            : undefined;
        return { semantic, sourceRef, set };
    });
    if (!inputs.some(input => input.semantic === "POSITION")) {
        fail(`${context}vertices #${id}`, "缺少 semantic=\"POSITION\" 的 input。");
    }
    return {
        id,
        name: optionalText(attr(element, "name")),
        inputs
    };
}

/**
 * 把 COLLADA 输入语义规范化为 `{ base, set }`：支持标准的 `TEXCOORD`/`COLOR` 加 `set`，也识别 `TEXCOORD0`、`COLOR_1` 这类编号写法与 `UV` 别名；显式 `set` 优先于编号里的序号。
 * @param semantic 已转大写的 `<input>` 语义，如 `TEXCOORD`、`TEXCOORD1`、`UV` 或 `NORMAL`。
 * @param explicitSet `<input>` 的 `set` 属性值；未提供时为 `undefined`。
 * @returns `{ base, set }`：`base` 为规范化后的基础语义（`UV` 映射为 `TEXCOORD`），`set` 为层号（缺省取语义内编号，再回退到 0）。
 */
function classifyInputSemantic(
    semantic: string,
    explicitSet: number | undefined
): {
    /**
     * 规范化后的基础语义：`TEXCOORD`、`COLOR` 或原始语义（`UV` 会转为 `TEXCOORD`）。
     */
    base: string;
    /**
     * 合并显式 `set` 与语义编号后得到的层号，缺省为 0。
     */
    set: number;
} {
    const numbered = /^(TEXCOORD|COLOR)_?(\d+)$/.exec(semantic);
    if (numbered) {
        return {
            base: numbered[1],
            set: explicitSet ?? Number(numbered[2])
        };
    }
    if (semantic === "UV") return { base: "TEXCOORD", set: explicitSet ?? 0 };
    return { base: semantic, set: explicitSet ?? 0 };
}

/**
 * 校验 source 的命名分量数是否达到某语义的最低要求（如 `POSITION`/`NORMAL` 需要 3 个、`TEXCOORD` 需要 2 个），不足时抛出带 source ID 与语义的解析错误。
 * @param stream 待检查的 source 流，使用其 `componentCount`。
 * @param minimum 该语义要求的最少命名分量数。
 * @param semantic 语义名称，用于错误消息。
 * @param context 错误定位的标签上下文。
 */
function requireSourceComponents(
    stream: ParsedSourceStream,
    minimum: number,
    semantic: string,
    context: string
): void {
    if (stream.componentCount < minimum) {
        fail(
            context,
            `${semantic} source #${stream.id} 只有 ${stream.componentCount} 个命名分量，至少需要 ${minimum} 个。`
        );
    }
}

/**
 * 编译图元的输入绑定：要求恰好一个 `VERTEX` 输入并经 `<vertices>` 找到至少 3 分量的 `POSITION`；把 `NORMAL`、`TEXCOORD`、`COLOR`、`TANGENT`/`TEXTANGENT`、`TEXBINORMAL`/`BINORMAL` 分派到各层集合，其它语义进入 `validation` 以便仍参与索引校验，同时按最大 `offset` 计算交错 `stride`。
 * @param meshSources 几何内 source ID 到 `ParsedSourceStream` 的映射。
 * @param verticesDefs `<vertices>` ID 到 `VerticesDef` 的映射，用于解析 `VERTEX` 输入。
 * @param primitiveEl 要解析的图元元素（`triangles`、`polylist` 等）。
 * @param context 错误与标签上下文。
 * @returns 编译后的 `CompiledBindings`，含 `stride`、`position`、各属性按 `set` 分组的地图与 `validation` 列表。
 */
function parsePrimitiveBindings(
    meshSources: Map<string, ParsedSourceStream>,
    verticesDefs: Map<string, VerticesDef>,
    primitiveEl: XmlElement,
    context: string
): CompiledBindings {
    const inputEls = children(primitiveEl, "input");
    if (inputEls.length === 0) fail(context, "图元缺少 <input>。");
    const outerInputs = inputEls.map(inputEl => {
        const semantic = requireAttr(inputEl, "semantic", `${context}/input`).toUpperCase();
        const sourceRef = stripIdRef(requireAttr(inputEl, "source", `${context}/input`));
        const offset = parseRequiredUIntAttr(inputEl, "offset", `${context}/input`);
        const setAttr = attr(inputEl, "set");
        const set = setAttr !== undefined && setAttr.length > 0
            ? parseUnsignedInteger(setAttr, `${context}/input`, "属性 set")
            : undefined;
        return { semantic, sourceRef, offset, set };
    });
    const vertexInputs = outerInputs.filter(input => input.semantic === "VERTEX");
    if (vertexInputs.length === 0) fail(context, "图元缺少 semantic=\"VERTEX\" 的 <input>。");
    if (vertexInputs.length > 1) fail(context, "图元包含多个 semantic=\"VERTEX\" 的 <input>。");
    const vertexInput = vertexInputs[0];
    const verticesDef = verticesDefs.get(vertexInput.sourceRef);
    if (!verticesDef) fail(context, `VERTEX 引用不存在的 vertices #${vertexInput.sourceRef}。`);
    const positionInput = verticesDef.inputs.find(input => input.semantic === "POSITION");
    if (!positionInput) fail(context, `vertices #${verticesDef.id} 缺少 POSITION。`);
    const positionSource = meshSources.get(positionInput.sourceRef);
    if (!positionSource) fail(context, `vertices #${verticesDef.id} 的 POSITION 引用不存在的 source #${positionInput.sourceRef}。`);
    requireSourceComponents(positionSource, 3, "POSITION", context);
    const position: StreamBinding = {
        semantic: "POSITION",
        set: 0,
        source: positionSource,
        offset: vertexInput.offset,
        mode: "p"
    };
    const normals = new Map<number, StreamBinding>();
    const uv = new Map<number, StreamBinding>();
    const colors = new Map<number, StreamBinding>();
    const tangents = new Map<number, StreamBinding>();
    const binormals = new Map<number, StreamBinding>();
    const validation: StreamBinding[] = [];
    const maxOffset = Math.max(...outerInputs.map(input => input.offset));
    const stride = maxOffset + 1;

    const resolveOuterSource =
        /**
         * 按 `sourceRef` 从图元所在 `<mesh>` 的 source 映射中取出外层 `<input>` 引用的流，缺失时立即以语义和 source ID 报错。
         * @param input 图元外层 `<input>` 的语义与去掉 `#` 的 source 引用。
         * @returns 解析到的 `ParsedSourceStream`。
         */
        (input: {
            /**
             * 外层 `<input>` 的语义，用于构造缺失 source 时的错误消息。
             */
            semantic: string;
            /**
             * 去掉 `#` 的 source 引用 ID，用于在 `meshSources` 中查找。
             */
            sourceRef: string;
        }): ParsedSourceStream => {
        const source = meshSources.get(input.sourceRef);
        if (!source) fail(context, `${input.semantic} 引用不存在的 source #${input.sourceRef}。`);
        return source;
    };
    const insertAttribute =
        /**
         * 把一个外部或 `<vertices>` 内的输入登记到指定语义的分层绑定表；同一 `set` 已存在时按 `allowExisting` 决定保留先前定义或报错，并在写入前校验 source 的分量数。
         * @param target 以 `set` 为键的绑定表（`normals`、`uv` 等）。
         * @param source 该输入引用的 source 流。
         * @param semantic 写入绑定的规范化语义（如 `TEXCOORD`、`TANGENT`）。
         * @param set 分层号，用于区分多个 UV、颜色或法线层。
         * @param offset 该 input 在交错 `<p>` 顶点角中的分量偏移。
         * @param mode `p` 表示索引取自 `<p>` 的对应槽位，`vertex` 表示复用 `VERTEX` 的顶点索引。
         * @param minimumComponents 该语义要求的最少命名分量数。
         * @param allowExisting 同一 `set` 已存在时是否保留已有绑定而不报错（`<vertices>` 内层输入为 `true`）。
         */
        (
        target: Map<number, StreamBinding>,
        source: ParsedSourceStream,
        semantic: string,
        set: number,
        offset: number,
        mode: "p" | "vertex",
        minimumComponents: number,
        allowExisting: boolean
    ): void => {
        if (target.has(set)) {
            if (allowExisting) return;
            fail(context, `重复的 ${semantic} 输入（set=${set}）。`);
        }
        requireSourceComponents(source, minimumComponents, semantic, context);
        target.set(set, { semantic, set, source, offset, mode });
    };

    for (const input of outerInputs) {
        if (input.semantic === "VERTEX") continue;
        const source = resolveOuterSource(input);
        const classified = classifyInputSemantic(input.semantic, input.set);
        switch (classified.base) {
            case "NORMAL":
                insertAttribute(normals, source, "NORMAL", classified.set, input.offset, "p", 3, false);
                break;
            case "TEXCOORD":
                insertAttribute(uv, source, "TEXCOORD", classified.set, input.offset, "p", 2, false);
                break;
            case "COLOR":
                insertAttribute(colors, source, "COLOR", classified.set, input.offset, "p", 3, false);
                break;
            case "TANGENT":
            case "TEXTANGENT":
                insertAttribute(tangents, source, "TANGENT", classified.set, input.offset, "p", 3, false);
                break;
            case "TEXBINORMAL":
            case "BINORMAL":
                insertAttribute(binormals, source, "TEXBINORMAL", classified.set, input.offset, "p", 3, false);
                break;
            default:
                validation.push({
                    semantic: input.semantic,
                    set: classified.set,
                    source,
                    offset: input.offset,
                    mode: "p"
                });
                break;
        }
    }
    for (const nested of verticesDef.inputs) {
        if (nested.semantic === "POSITION") continue;
        const source = meshSources.get(nested.sourceRef);
        if (!source) fail(context, `vertices #${verticesDef.id} 的 ${nested.semantic} 引用不存在的 source #${nested.sourceRef}。`);
        const classified = classifyInputSemantic(nested.semantic, nested.set);
        switch (classified.base) {
            case "NORMAL":
                insertAttribute(normals, source, "NORMAL", classified.set, 0, "vertex", 3, true);
                break;
            case "TEXCOORD":
                insertAttribute(uv, source, "TEXCOORD", classified.set, 0, "vertex", 2, true);
                break;
            case "COLOR":
                insertAttribute(colors, source, "COLOR", classified.set, 0, "vertex", 3, true);
                break;
            case "TANGENT":
            case "TEXTANGENT":
                insertAttribute(tangents, source, "TANGENT", classified.set, 0, "vertex", 3, true);
                break;
            case "TEXBINORMAL":
            case "BINORMAL":
                insertAttribute(binormals, source, "TEXBINORMAL", classified.set, 0, "vertex", 3, true);
                break;
            default:
                validation.push({
                    semantic: nested.semantic,
                    set: classified.set,
                    source,
                    offset: 0,
                    mode: "vertex"
                });
                break;
        }
    }
    return { stride, position, normals, uv, colors, tangents, binormals, validation };
}

/**
 * 读取图元下唯一的 `<p>` 并解析为整数数组；出现多个 `<p>` 时报错，没有 `<p>` 时返回空数组，`allowNegative` 决定是否接受负索引（用于 strip/fan 的重启标记）。
 * @param element 包含 `<p>` 的图元元素。
 * @param context 错误定位与子标签使用的上下文。
 * @param allowNegative 是否允许 `-1` 等负索引（`tristrips`/`trifans` 的原始重启标记）。
 * @returns 解析得到的索引数组；缺少 `<p>` 时为空数组。
 */
function getSinglePArray(
    element: XmlElement,
    context: string,
    allowNegative: boolean
): number[] {
    let pEl: XmlElement | undefined;
    for (const nested of element.children) {
        if (nested.localName !== "p") continue;
        if (pEl) fail(context, "图元包含多个 <p>。");
        pEl = nested;
    }
    return pEl ? parseIntegerNumbers(getXmlText(pEl), `${context}/p`, allowNegative) : [];
}

/**
 * 确认 `<p>` 的长度能被交错 `stride` 整除并返回顶点角数量，否则以实际长度和 `stride` 报错。
 * @param p 从 `<p>` 解析出的交错索引数组。
 * @param stride 每个顶点角占用的索引数（`maxOffset + 1`）。
 * @param context 错误定位上下文标签。
 * @returns 顶点角数量（`p.length / stride`）。
 */
function ensurePCornerDivisibility(p: number[], stride: number, context: string): number {
    if (p.length % stride !== 0) {
        fail(context, `<p> 长度 ${p.length} 不是 stride(${stride}) 的整数倍。`);
    }
    return p.length / stride;
}

/**
 * 解析单个图元元素为 `ParsedPrimitive`：先编译输入绑定，再按 `triangles`、`polylist`、`polygons`（含 `<ph>` 孔洞）、`tristrips`/`trifans`、`lines`、`linestrips` 分别读取 `<p>`/`<vcount>`，并校验 `count`、顶点角数、多边形顶点数与线段数。
 * @param primitiveEl 要解析的图元 XML 元素，其 `localName` 决定图元类型。
 * @param meshSources 几何 source ID 到解析结果的映射。
 * @param verticesDefs vertices ID 到 `VerticesDef` 的映射。
 * @param context 错误定位与标签上下文。
 * @returns `ParsedPrimitive`，含 `kind`、可选 `name`/`material`、`bindings` 及对应类型的索引数据（`p`、`vcount`、`polygons` 或 `pArrays`）。
 */
function parsePrimitiveElement(
    primitiveEl: XmlElement,
    meshSources: Map<string, ParsedSourceStream>,
    verticesDefs: Map<string, VerticesDef>,
    context: string
): ParsedPrimitive {
    const kind = primitiveEl.localName as PrimitiveKind;
    const name = optionalText(attr(primitiveEl, "name"));
    const material = optionalText(attr(primitiveEl, "material"));
    const bindings = parsePrimitiveBindings(meshSources, verticesDefs, primitiveEl, context);
    const base: ParsedPrimitive = {
        kind,
        ...(name !== undefined ? { name } : {}),
        ...(material !== undefined ? { material } : {}),
        bindings
    };
    const stride = bindings.stride;
    if (kind === "triangles") {
        const count = parseRequiredUIntAttr(primitiveEl, "count", context);
        const p = getSinglePArray(primitiveEl, context, false);
        const corners = ensurePCornerDivisibility(p, stride, context);
        if (corners !== count * 3) {
            fail(context, `triangles count=${count} 需要 ${count * 3} 个顶点角，实际为 ${corners}。`);
        }
        return { ...base, p };
    }
    if (kind === "polylist") {
        const count = parseRequiredUIntAttr(primitiveEl, "count", context);
        const vcountEl = child(primitiveEl, "vcount");
        if (!vcountEl && count > 0) fail(context, "polylist 缺少 <vcount>。");
        const vcount = vcountEl ? parseIntegerNumbers(getXmlText(vcountEl), `${context}/vcount`, false) : [];
        if (vcount.length !== count) {
            fail(context, `polylist count=${count} 与 vcount 数量 ${vcount.length} 不一致。`);
        }
        let totalCorners = 0;
        for (let i = 0; i < vcount.length; i++) {
            if (vcount[i] < 3) fail(context, `vcount[${i}]=${vcount[i]} 非法，多边形至少需要 3 个顶点。`);
            totalCorners += vcount[i];
        }
        const p = getSinglePArray(primitiveEl, context, false);
        const corners = ensurePCornerDivisibility(p, stride, context);
        if (corners !== totalCorners) {
            fail(context, `polylist 的 vcount 总和 ${totalCorners} 与 <p> 顶点角数 ${corners} 不一致。`);
        }
        return { ...base, vcount, p };
    }
    if (kind === "polygons") {
        const countAttr = attr(primitiveEl, "count");
        const expectedCount = countAttr !== undefined && countAttr.length > 0
            ? parseUnsignedInteger(countAttr, context, "属性 count")
            : undefined;
        const polygons: PolygonDef[] = [];
        for (const nested of primitiveEl.children) {
            if (nested.localName === "p") {
                const outerP = parseIntegerNumbers(getXmlText(nested), `${context}/p`, false);
                const corners = ensurePCornerDivisibility(outerP, stride, `${context}/p`);
                if (corners < 3) fail(`${context}/p`, `多边形至少需要 3 个顶点，实际为 ${corners}。`);
                polygons.push({ outerP, holesP: [] });
            } else if (nested.localName === "ph") {
                const pEls = children(nested, "p");
                if (pEls.length !== 1) fail(`${context}/ph`, `<ph> 必须包含恰好一个 <p>。`);
                const outerP = parseIntegerNumbers(getXmlText(pEls[0]), `${context}/ph/p`, false);
                const outerCorners = ensurePCornerDivisibility(outerP, stride, `${context}/ph/p`);
                if (outerCorners < 3) fail(`${context}/ph/p`, `多边形至少需要 3 个顶点，实际为 ${outerCorners}。`);
                const holesP: number[][] = [];
                for (const hEl of children(nested, "h")) {
                    const holeP = parseIntegerNumbers(getXmlText(hEl), `${context}/ph/h`, false);
                    const holeCorners = ensurePCornerDivisibility(holeP, stride, `${context}/ph/h`);
                    if (holeCorners < 3) fail(`${context}/ph/h`, `孔洞多边形至少需要 3 个顶点，实际为 ${holeCorners}。`);
                    holesP.push(holeP);
                }
                polygons.push({ outerP, holesP });
            }
        }
        if (expectedCount !== undefined && polygons.length !== expectedCount) {
            fail(context, `polygons count=${expectedCount} 与实际多边形数量 ${polygons.length} 不一致。`);
        }
        if ((expectedCount ?? 0) > 0 && polygons.length === 0) fail(context, "polygons 声明了 count>0 但没有多边形。");
        return { ...base, polygons };
    }
    if (kind === "tristrips" || kind === "trifans") {
        const count = parseRequiredUIntAttr(primitiveEl, "count", context);
        const pEls = children(primitiveEl, "p");
        if (pEls.length !== count) {
            fail(context, `${kind} count=${count} 与 <p> 数量 ${pEls.length} 不一致。`);
        }
        const pArrays = pEls.map((pEl, index) => {
            const p = parseIntegerNumbers(getXmlText(pEl), `${context}/p[${index}]`, true);
            ensurePCornerDivisibility(p, stride, `${context}/p[${index}]`);
            return p;
        });
        return { ...base, pArrays };
    }
    if (kind === "lines") {
        const count = parseRequiredUIntAttr(primitiveEl, "count", context);
        const pEls = children(primitiveEl, "p");
        if (pEls.length === 0 && count > 0) fail(context, "lines 缺少 <p>。");
        const pArrays = pEls.map((pEl, index) => {
            const p = parseIntegerNumbers(getXmlText(pEl), `${context}/p[${index}]`, false);
            const corners = ensurePCornerDivisibility(p, stride, `${context}/p[${index}]`);
            if (corners % 2 !== 0) fail(`${context}/p[${index}]`, `lines 的顶点角数 ${corners} 不是偶数。`);
            return p;
        });
        const lineCount = pArrays.reduce((sum, p) => sum + p.length / stride / 2, 0);
        if (lineCount !== count) fail(context, `lines count=${count} 与实际线段数 ${lineCount} 不一致。`);
        return { ...base, pArrays };
    }
    if (kind === "linestrips") {
        const count = parseRequiredUIntAttr(primitiveEl, "count", context);
        const pEls = children(primitiveEl, "p");
        if (pEls.length !== count) {
            fail(context, `linestrips count=${count} 与 <p> 数量 ${pEls.length} 不一致。`);
        }
        const pArrays = pEls.map((pEl, index) => {
            const p = parseIntegerNumbers(getXmlText(pEl), `${context}/p[${index}]`, false);
            const corners = ensurePCornerDivisibility(p, stride, `${context}/p[${index}]`);
            if (corners > 0 && corners < 2) {
                fail(`${context}/p[${index}]`, `linestrip 至少需要 2 个顶点，实际为 ${corners}。`);
            }
            return p;
        });
        return { ...base, pArrays };
    }
    return fail(context, `不支持的图元 <${kind}>。`);
}

/**
 * 遍历图元全部 `<p>` 顶点角并校验索引：位置流按 `VERTEX` 索引读取，`vertex` 模式复用顶点索引而 `p` 模式按自身偏移取值；拒绝越界或非整数索引与非法负值，`allowRestart` 时仅当位置索引为 `-1` 且同一角各成员均不小于 `-1` 才视为重启标记并跳过该角。
 * @param primitive 已解析的图元，使用其 `kind`、`bindings` 与索引数组。
 * @param context 错误标签上下文。
 * @param allowRestart 是否接受 strip/fan 的 `-1` 重启标记。
 */
function validatePrimitiveIndices(primitive: ParsedPrimitive, context: string, allowRestart: boolean): void {
    const bindings = primitive.bindings;
    const stride = bindings.stride;
    const streams: StreamBinding[] = [
        bindings.position,
        ...bindings.normals.values(),
        ...bindings.uv.values(),
        ...bindings.colors.values(),
        ...bindings.tangents.values(),
        ...bindings.binormals.values(),
        ...bindings.validation
    ];
    const checkP =
        /**
         * 逐个顶点角检查一个 `<p>` 数组：验证 `VERTEX` 位置索引以及所有法线、UV、颜色等绑定索引是否在规定范围内，并处理可选的 `-1` 重启标记，出错时附上角下标与语义。
         * @param p 一个图元片段的交错索引数组。
         * @param pLabel 该数组在诊断中的标签（如 `p`、`polygons[0]` 或 `p[1]`）。
         */
        (p: number[], pLabel: string): void => {
        const corners = p.length / stride;
        for (let c = 0; c < corners; c++) {
            const base = c * stride;
            const vertexIndex = p[base + bindings.position.offset];
            if (vertexIndex < 0) {
                if (allowRestart && vertexIndex === -1) {
                    let validRestart = true;
                    for (let k = 0; k < stride; k++) {
                        if (p[base + k] < -1) {
                            validRestart = false;
                            break;
                        }
                    }
                    if (validRestart) continue;
                }
                fail(
                    `${context}/${pLabel}`,
                    `顶点角 ${c} 的 VERTEX 索引非法：${vertexIndex}（不允许负索引）。`
                );
            }
            for (let k = 0; k < stride; k++) {
                if (p[base + k] < 0) {
                    fail(`${context}/${pLabel}`, `顶点角 ${c} 包含未映射到重启标记的负值 ${p[base + k]}（offset=${k}）。`);
                }
            }
            for (const stream of streams) {
                const index = stream === bindings.position
                    ? vertexIndex
                    : stream.mode === "vertex"
                        ? vertexIndex
                        : p[base + stream.offset];
                if (!Number.isInteger(index) || index < 0 || index >= stream.source.count) {
                    fail(
                        `${context}/${pLabel}`,
                        `顶点角 ${c} 的 ${stream.semantic} 索引越界：${index}（source #${stream.source.id} 可用数量 ${stream.source.count}）。`
                    );
                }
            }
        }
    };
    if (primitive.kind === "triangles" || primitive.kind === "polylist") {
        checkP(primitive.p ?? [], "p");
    } else if (primitive.kind === "polygons") {
        for (let polyIndex = 0; polyIndex < (primitive.polygons?.length ?? 0); polyIndex++) {
            const polygon = primitive.polygons![polyIndex];
            checkP(polygon.outerP, `polygons[${polyIndex}]`);
            for (let holeIndex = 0; holeIndex < polygon.holesP.length; holeIndex++) {
                checkP(polygon.holesP[holeIndex], `polygons[${polyIndex}].hole[${holeIndex}]`);
            }
        }
    } else {
        const pArrays = primitive.pArrays ?? [];
        for (let index = 0; index < pArrays.length; index++) {
            checkP(pArrays[index], `p[${index}]`);
        }
    }
}

interface LayerSetInfo {
    /**
     * 所有图元出现过的 UV 层号，按数值升序去重。
     */
    uvSets: number[];
    /**
     * 所有图元出现过的法线层号，按数值升序去重。
     */
    normalSets: number[];
    /**
     * 所有图元出现过的颜色层号，按数值升序去重。
     */
    colorSets: number[];
    /**
     * 所有图元出现过的切线层号，按数值升序去重。
     */
    tangentSets: number[];
    /**
     * 所有图元出现过的副法线层号，按数值升序去重。
     */
    binormalSets: number[];
    /**
     * 作为主 UV 输出的层号（取 `uvSets` 最小值）；没有任何 UV 层时省略。
     */
    primaryUv?: number;
    /**
     * 作为主法线输出的层号（取 `normalSets` 最小值）；没有任何法线层时省略。
     */
    primaryNormal?: number;
    /**
     * 作为主颜色输出的层号（取 `colorSets` 最小值）；没有任何颜色层时省略。
     */
    primaryColor?: number;
    /**
     * 作为主切线输出的层号（取 `tangentSets` 最小值）；没有任何切线层时省略。
     */
    primaryTangent?: number;
    /**
     * 作为主副法线输出的层号（取 `binormalSets` 最小值）；没有任何副法线层时省略。
     */
    primaryBinormal?: number;
}

/**
 * 汇总所有图元绑定中出现的 UV、法线、颜色、切线、副法线 `set` 编号，按数值升序去重，并把每组最小的 `set` 记为对应的主层 `primary*`。
 * @param primitives 同一几何内已解析的图元列表。
 * @returns `LayerSetInfo`，包含各属性排序后的 `*Sets` 及可选的主层编号。
 */
function collectLayerSets(primitives: ParsedPrimitive[]): LayerSetInfo {
    const uv = new Set<number>();
    const normal = new Set<number>();
    const color = new Set<number>();
    const tangent = new Set<number>();
    const binormal = new Set<number>();
    for (const primitive of primitives) {
        for (const key of primitive.bindings.uv.keys()) uv.add(key);
        for (const key of primitive.bindings.normals.keys()) normal.add(key);
        for (const key of primitive.bindings.colors.keys()) color.add(key);
        for (const key of primitive.bindings.tangents.keys()) tangent.add(key);
        for (const key of primitive.bindings.binormals.keys()) binormal.add(key);
    }
    const sorted =
        /**
         * 把 `set` 中的层号转成按数值升序排列的数组。
         * @param set 从绑定表键收集得到的 `set` 编号集合。
         * @returns 升序排列的层号数组。
         */
        (set: Set<number>): number[] => Array.from(set).sort((a, b) => a - b);
    const uvSets = sorted(uv);
    const normalSets = sorted(normal);
    const colorSets = sorted(color);
    const tangentSets = sorted(tangent);
    const binormalSets = sorted(binormal);
    return {
        uvSets,
        normalSets,
        colorSets,
        tangentSets,
        binormalSets,
        ...(uvSets.length > 0 ? { primaryUv: uvSets[0] } : {}),
        ...(normalSets.length > 0 ? { primaryNormal: normalSets[0] } : {}),
        ...(colorSets.length > 0 ? { primaryColor: colorSets[0] } : {}),
        ...(tangentSets.length > 0 ? { primaryTangent: tangentSets[0] } : {}),
        ...(binormalSets.length > 0 ? { primaryBinormal: binormalSets[0] } : {})
    };
}

/**
 * 按几何 source 的分量映射读取一个数值：用 `componentIndices[component]` 定位 `values` 中的命名分量，索引为 `offset + elementIndex * stride + 映射下标`。
 * @param stream 已解析的 `ParsedSourceStream`。
 * @param elementIndex 元素（顶点）下标，从 0 开始。
 * @param component 命名分量（例如 UV 的 `u`/`v` 为 0/1）的下标。
 * @returns 对应分量的浮点值。
 */
function readStreamComponent(stream: ParsedSourceStream, elementIndex: number, component: number): number {
    return stream.values[
        stream.offset + elementIndex * stream.stride + stream.componentIndices[component]
    ];
}

interface EmittedCorner {
    /**
     * 该顶点角在装配器中的连续编号，用作 `makeFace` 的角索引。
     */
    corner: number;
    /**
     * 该角在输出网格中的顶点索引（已按 POSITION 原始索引去重）。
     */
    vertex: number;
    /**
     * 该角位置的 X 分量，直接取自 POSITION source（保持源坐标单位）。
     */
    x: number;
    /**
     * 该角位置的 Y 分量，直接取自 POSITION source。
     */
    y: number;
    /**
     * 该角位置的 Z 分量，直接取自 POSITION source。
     */
    z: number;
}

class MeshAssembler {
    /**
     * 底层 `MeshBuilder`，累积顶点、法线、UV、颜色、切线、副法线、面与线。
     */
    private readonly builder = new MeshBuilder();
    /**
     * 顶点角编号到输出顶点索引的映射数组，`addCorner` 按角编号写入。
     */
    private readonly cornerVertexIndices: number[] = [];
    /**
     * 按 POSITION source 缓存原始顶点索引到输出顶点索引的 `Int32Array`，未写出的原始顶点为 `-1`。
     */
    private readonly positionCaches = new Map<ParsedSourceStream, Int32Array>();
    /**
     * 非主 UV 层的逐角数据缓冲，每个角依次存入 `u`、`v` 两个浮点。
     */
    private readonly uvSecondary = new Map<number, number[]>();
    /**
     * 非主法线层的逐角数据缓冲，每个角依次存入 `nx`、`ny`、`nz`。
     */
    private readonly normalSecondary = new Map<number, number[]>();
    /**
     * 非主切线层的逐角数据缓冲，每个角依次存入 `tx`、`ty`、`tz`、`tw`。
     */
    private readonly tangentSecondary = new Map<number, number[]>();
    /**
     * 非主颜色层的逐角颜色与 alpha 缓冲区，键为颜色层号。
     */
    private readonly colorSecondary = new Map<number, {
        /**
         * 该次颜色层逐角的 RGB 分量，每个角依次存入 `r`、`g`、`b` 三个浮点。
         */
        colors: number[];
        /**
         * 该次颜色层逐角的 alpha 值；角没有 alpha 来源时补 1。
         */
        alphas: number[];
        /**
         * 该层是否至少有一个角提供了 alpha 分量，决定输出颜色层时是否附带 `colorAlphas`。
         */
        hasAlpha: boolean;
    }>();
    /**
     * 各副法线层的逐角副法线数据，每个角依次存入 `bx`、`by`、`bz`。
     */
    private readonly binormalData = new Map<number, number[]>();
    /**
     * 已写入的顶点角总数，用于分配角编号并判断是否需要输出副法线字段。
     */
    public cornerCount = 0;
    /**
     * 已提交的线段数量，在没有面时用于把生成几何的类型选为 `Line`。
     */
    public lineCount = 0;

    /**
     * 为给定的层集合创建装配器：初始化 `MeshBuilder`，为非主层的 UV、法线、切线、颜色预建逐角缓冲，并为所有副法线层预建缓冲。
     * @param layers 由 `collectLayerSets` 得到的分层信息，指定主层与所有次层编号；保存为只读属性 `layers`。
     */
    constructor(public readonly layers: LayerSetInfo) {
        for (const set of layers.uvSets) {
            if (set !== layers.primaryUv) this.uvSecondary.set(set, []);
        }
        for (const set of layers.normalSets) {
            if (set !== layers.primaryNormal) this.normalSecondary.set(set, []);
        }
        for (const set of layers.tangentSets) {
            if (set !== layers.primaryTangent) this.tangentSecondary.set(set, []);
        }
        for (const set of layers.colorSets) {
            if (set !== layers.primaryColor) {
                this.colorSecondary.set(set, { colors: [], alphas: [], hasAlpha: false });
            }
        }
        for (const set of layers.binormalSets) this.binormalData.set(set, []);
    }

    /**
     * 获取或创建 `stream` 中原始顶点在输出网格里的索引：按 POSITION 流缓存 `raw → output` 映射以避免重复写出共享顶点，可选传入已读出的坐标以免再次读取，并校验索引范围。
     * @param rawVertexIndex 在 `stream` 中的原始顶点下标，需为 `[0, stream.count)` 内的整数。
     * @param stream POSITION source 流，同时用作位置缓存的键。
     * @param context 位置索引非法时用于报错的上下文。
     * @param coordinates 调用方已读取的 `[x, y, z]` 坐标；省略时从 `stream` 读取前三个分量。
     * @returns 输出网格中的顶点索引（`MeshBuilder.addVertex` 的返回值）。
     */
    private getVertex(
        rawVertexIndex: number,
        stream: ParsedSourceStream,
        context: string,
        coordinates?: [number, number, number]
    ): number {
        if (!Number.isInteger(rawVertexIndex) || rawVertexIndex < 0 || rawVertexIndex >= stream.count) {
            fail(context, `位置索引越界：${rawVertexIndex}（source #${stream.id} 可用数量 ${stream.count}）。`);
        }
        let cache = this.positionCaches.get(stream);
        if (!cache) {
            cache = new Int32Array(stream.count);
            cache.fill(-1);
            this.positionCaches.set(stream, cache);
        }
        const cached = cache[rawVertexIndex];
        if (cached >= 0) return cached;
        const [x, y, z] = coordinates ?? [
            readStreamComponent(stream, rawVertexIndex, 0),
            readStreamComponent(stream, rawVertexIndex, 1),
            readStreamComponent(stream, rawVertexIndex, 2)
        ];
        const index = this.builder.addVertex(x, y, z, 1);
        cache[rawVertexIndex] = index;
        return index;
    }

    /**
     * 为单个顶点角写入全部属性层并返回角信息：读取位置并复用 `getVertex` 的顶点缓存，按层写入主/次法线、UV（含可选 `w`）、颜色（含可选 alpha）、切线（含可选 `w`）与副法线；缺失绑定的属性用 0 填充（切线 `w` 为 1，alpha 按缺失处理）。
     * @param bindings 图元编译后的绑定（stride、位置流与各属性层）。
     * @param p 包含该角的交错 `<p>` 索引数组。
     * @param rawCornerIndex 要处理顶点角在 `<p>` 中的下标（从 0 开始）。
     * @param context 索引或读取错误时用于定位的上下文。
     * @returns `EmittedCorner`，含连续角编号 `corner`、输出顶点索引 `vertex` 与位置坐标 `x`/`y`/`z`。
     */
    public addCorner(
        bindings: CompiledBindings,
        p: number[],
        rawCornerIndex: number,
        context: string
    ): EmittedCorner {
        const base = rawCornerIndex * bindings.stride;
        const rawVertexIndex = p[base + bindings.position.offset];
        const positionStream = bindings.position.source;
        const x = readStreamComponent(positionStream, rawVertexIndex, 0);
        const y = readStreamComponent(positionStream, rawVertexIndex, 1);
        const z = readStreamComponent(positionStream, rawVertexIndex, 2);
        const vertex = this.getVertex(rawVertexIndex, positionStream, context, [x, y, z]);
        const streamIndex =
            /**
             * 根据绑定模式返回该属性应读取的顶点索引：`vertex` 模式复用当前角的 `VERTEX` 索引，`p` 模式从 `<p>` 的对应偏移读取自身索引。
             * @param binding 某个属性层的流绑定，决定索引取值方式。
             * @returns 用于读取该属性 source 的索引。
             */
            (binding: StreamBinding): number =>
            binding.mode === "vertex" ? rawVertexIndex : p[base + binding.offset];

        for (const set of this.layers.normalSets) {
            const binding = bindings.normals.get(set);
            let nx = 0, ny = 0, nz = 0;
            if (binding) {
                const index = streamIndex(binding);
                nx = readStreamComponent(binding.source, index, 0);
                ny = readStreamComponent(binding.source, index, 1);
                nz = readStreamComponent(binding.source, index, 2);
            }
            if (set === this.layers.primaryNormal) {
                this.builder.addNormal(nx, ny, nz);
            } else {
                const target = this.normalSecondary.get(set);
                if (target) target.push(nx, ny, nz);
            }
        }
        for (const set of this.layers.uvSets) {
            const binding = bindings.uv.get(set);
            let u = 0, v = 0;
            let w: number | undefined;
            if (binding) {
                const index = streamIndex(binding);
                u = readStreamComponent(binding.source, index, 0);
                v = readStreamComponent(binding.source, index, 1);
                if (binding.source.componentCount >= 3) {
                    w = readStreamComponent(binding.source, index, 2);
                }
            }
            if (set === this.layers.primaryUv) {
                this.builder.addUV(u, v, w);
            } else {
                this.uvSecondary.get(set)?.push(u, v);
            }
        }
        for (const set of this.layers.colorSets) {
            const binding = bindings.colors.get(set);
            let r = 0, g = 0, b = 0;
            let a: number | undefined;
            if (binding) {
                const index = streamIndex(binding);
                r = readStreamComponent(binding.source, index, 0);
                g = readStreamComponent(binding.source, index, 1);
                b = readStreamComponent(binding.source, index, 2);
                if (binding.source.componentCount >= 4) {
                    a = readStreamComponent(binding.source, index, 3);
                }
            }
            if (set === this.layers.primaryColor) {
                this.builder.addColor(r, g, b, a);
            } else {
                const data = this.colorSecondary.get(set);
                if (data) {
                    data.colors.push(r, g, b);
                    if (a !== undefined) {
                        data.hasAlpha = true;
                        data.alphas.push(a);
                    } else {
                        data.alphas.push(1);
                    }
                }
            }
        }
        for (const set of this.layers.tangentSets) {
            const binding = bindings.tangents.get(set);
            let tx = 0, ty = 0, tz = 0, tw = 1;
            if (binding) {
                const index = streamIndex(binding);
                tx = readStreamComponent(binding.source, index, 0);
                ty = readStreamComponent(binding.source, index, 1);
                tz = readStreamComponent(binding.source, index, 2);
                if (binding.source.componentCount >= 4) {
                    tw = readStreamComponent(binding.source, index, 3);
                }
            }
            if (set === this.layers.primaryTangent) {
                this.builder.addTangent(tx, ty, tz, tw);
            } else {
                this.tangentSecondary.get(set)?.push(tx, ty, tz, tw);
            }
        }
        for (const set of this.layers.binormalSets) {
            const binding = bindings.binormals.get(set);
            let bx = 0, by = 0, bz = 0;
            if (binding) {
                const index = streamIndex(binding);
                bx = readStreamComponent(binding.source, index, 0);
                by = readStreamComponent(binding.source, index, 1);
                bz = readStreamComponent(binding.source, index, 2);
            }
            this.binormalData.get(set)?.push(bx, by, bz);
        }
        const corner = this.cornerCount++;
        this.cornerVertexIndices[corner] = vertex;
        return { corner, vertex, x, y, z };
    }

    /**
     * 为不读取位置坐标的三角形/多边形顶点角写入全部属性层，返回连续角编号。
     * 与 addCorner 的属性层顺序相同，但不会读取 x/y/z、创建 [x,y,z] 参数、闭包或 EmittedCorner 对象；
     * 位置索引仍在 getVertex 中按原规则校验并缓存，POSITION source 只在顶点缓存 miss 时读取。
     * @param bindings 图元编译后的绑定。
     * @param p 包含该角的交错 `<p>` 索引数组。
     * @param rawCornerIndex 要处理的顶点角在 `<p>` 中的下标。
     * @param context 索引或读取错误时用于定位的上下文。
     * @returns 该角的连续编号，与 addCorner 返回的 `.corner` 相同。
     */
    public addCornerIndex(
        bindings: CompiledBindings,
        p: number[],
        rawCornerIndex: number,
        context: string
    ): number {
        const base = rawCornerIndex * bindings.stride;
        const rawVertexIndex = p[base + bindings.position.offset];
        const positionStream = bindings.position.source;
        const vertex = this.getVertex(rawVertexIndex, positionStream, context);

        for (const set of this.layers.normalSets) {
            const binding = bindings.normals.get(set);
            let nx = 0, ny = 0, nz = 0;
            if (binding) {
                const index = binding.mode === "vertex" ? rawVertexIndex : p[base + binding.offset];
                nx = readStreamComponent(binding.source, index, 0);
                ny = readStreamComponent(binding.source, index, 1);
                nz = readStreamComponent(binding.source, index, 2);
            }
            if (set === this.layers.primaryNormal) {
                this.builder.addNormal(nx, ny, nz);
            } else {
                const target = this.normalSecondary.get(set);
                if (target) target.push(nx, ny, nz);
            }
        }
        for (const set of this.layers.uvSets) {
            const binding = bindings.uv.get(set);
            let u = 0, v = 0;
            let w: number | undefined;
            if (binding) {
                const index = binding.mode === "vertex" ? rawVertexIndex : p[base + binding.offset];
                u = readStreamComponent(binding.source, index, 0);
                v = readStreamComponent(binding.source, index, 1);
                if (binding.source.componentCount >= 3) {
                    w = readStreamComponent(binding.source, index, 2);
                }
            }
            if (set === this.layers.primaryUv) {
                this.builder.addUV(u, v, w);
            } else {
                this.uvSecondary.get(set)?.push(u, v);
            }
        }
        for (const set of this.layers.colorSets) {
            const binding = bindings.colors.get(set);
            let r = 0, g = 0, b = 0;
            let a: number | undefined;
            if (binding) {
                const index = binding.mode === "vertex" ? rawVertexIndex : p[base + binding.offset];
                r = readStreamComponent(binding.source, index, 0);
                g = readStreamComponent(binding.source, index, 1);
                b = readStreamComponent(binding.source, index, 2);
                if (binding.source.componentCount >= 4) {
                    a = readStreamComponent(binding.source, index, 3);
                }
            }
            if (set === this.layers.primaryColor) {
                this.builder.addColor(r, g, b, a);
            } else {
                const data = this.colorSecondary.get(set);
                if (data) {
                    data.colors.push(r, g, b);
                    if (a !== undefined) {
                        data.hasAlpha = true;
                        data.alphas.push(a);
                    } else {
                        data.alphas.push(1);
                    }
                }
            }
        }
        for (const set of this.layers.tangentSets) {
            const binding = bindings.tangents.get(set);
            let tx = 0, ty = 0, tz = 0, tw = 1;
            if (binding) {
                const index = binding.mode === "vertex" ? rawVertexIndex : p[base + binding.offset];
                tx = readStreamComponent(binding.source, index, 0);
                ty = readStreamComponent(binding.source, index, 1);
                tz = readStreamComponent(binding.source, index, 2);
                if (binding.source.componentCount >= 4) {
                    tw = readStreamComponent(binding.source, index, 3);
                }
            }
            if (set === this.layers.primaryTangent) {
                this.builder.addTangent(tx, ty, tz, tw);
            } else {
                this.tangentSecondary.get(set)?.push(tx, ty, tz, tw);
            }
        }
        for (const set of this.layers.binormalSets) {
            const binding = bindings.binormals.get(set);
            let bx = 0, by = 0, bz = 0;
            if (binding) {
                const index = binding.mode === "vertex" ? rawVertexIndex : p[base + binding.offset];
                bx = readStreamComponent(binding.source, index, 0);
                by = readStreamComponent(binding.source, index, 1);
                bz = readStreamComponent(binding.source, index, 2);
            }
            this.binormalData.get(set)?.push(bx, by, bz);
        }
        const corner = this.cornerCount++;
        this.cornerVertexIndices[corner] = vertex;
        return corner;
    }

    /**
     * 用一组已写入的顶点角创建一个面：按角编号映射到输出顶点索引，并在主层存在对应绑定时把角索引作为法线、UV、颜色、切线索引及副法线索引传给 `MeshBuilder.addFace`，同时附带材质符号与分组名。
     * @param corners 按环绕顺序排列的顶点角编号（`addCorner` 的返回值）。
     * @param bindings 该图元的编译后绑定，用于判断主层是否存在对应属性。
     * @param material 图元 `material` 属性给出的材质符号名称；`undefined` 时不设置。
     * @param group 写入面分组的名称（调用方传入图元 `name`）；`undefined` 时不设置。
     */
    public makeFace(
        corners: number[],
        bindings: CompiledBindings,
        material: string | undefined,
        group: string | undefined
    ): void {
        const vertexIndices = corners.map(corner => this.cornerVertexIndices[corner]);
        const options: AddFaceOptions = {};
        if (material !== undefined) options.material = material;
        if (group !== undefined) options.group = group;
        if (this.layers.primaryNormal !== undefined && bindings.normals.has(this.layers.primaryNormal)) {
            options.normals = corners;
        }
        if (this.layers.primaryUv !== undefined && bindings.uv.has(this.layers.primaryUv)) {
            options.uvs = corners;
        }
        if (this.layers.primaryColor !== undefined && bindings.colors.has(this.layers.primaryColor)) {
            options.colors = corners;
        }
        if (this.layers.primaryTangent !== undefined && bindings.tangents.has(this.layers.primaryTangent)) {
            options.tangents = corners;
        }
        if (this.layers.primaryBinormal !== undefined && bindings.binormals.has(this.layers.primaryBinormal)) {
            options.extra = {
                binormalIndices: Uint32Array.from(corners)
            } as any;
        }
        this.builder.addFace(vertexIndices, options);
    }

    /**
     * 按给定的 `<p>` 顶点角下标创建一条线段：通过 `getVertex` 把每个角的 `VERTEX` 位置索引转为输出顶点索引后调用 `MeshBuilder.addLine`，并递增 `lineCount`。
     * @param p 包含这些角的交错 `<p>` 索引数组。
     * @param rawCornerIndices 组成线段的顶点角在 `p` 中的下标（如 `[c, c+1]`，或整条 linestrip）。
     * @param bindings 图元绑定，提供 `stride` 与位置槽偏移。
     * @param context 位置索引校验或出错时使用的上下文。
     */
    public addLineFromPCorners(
        p: number[],
        rawCornerIndices: number[],
        bindings: CompiledBindings,
        context: string
    ): void {
        const stream = bindings.position.source;
        const lineIndices = rawCornerIndices.map(cornerIndex => {
            const rawVertexIndex = p[cornerIndex * bindings.stride + bindings.position.offset];
            return this.getVertex(rawVertexIndex, stream, context);
        });
        this.builder.addLine(lineIndices);
        this.lineCount++;
    }

    /** 返回某个 POSITION 流的原始顶点索引到输出网格顶点索引的映射。
 * @param stream 装配过程中使用过的 POSITION source 流；未出现过时按全部未映射（`-1`）处理。
     */
    public getPositionMapping(stream: ParsedSourceStream): {
        /**
         * 按 POSITION 原始顶点索引排列的输出顶点索引数组，长度为 `stream.count`，未被引用的原始顶点为 `-1`。
         */
        rawToOutput: Int32Array;
        /**
         * 反向映射：按输出顶点索引排列的 POSITION 原始顶点索引，未使用位置为 `-1`，长度为已用输出索引最大值加一。
         */
        outputToRaw: Int32Array;
    } {
        const rawToOutput = this.positionCaches.get(stream)?.slice() ?? new Int32Array(stream.count).fill(-1);
        let maxOutput = -1;
        for (let i = 0; i < rawToOutput.length; i++) {
            if (rawToOutput[i] > maxOutput) maxOutput = rawToOutput[i];
        }
        const outputCount = Math.max(maxOutput + 1, 0);
        const outputToRaw = new Int32Array(outputCount).fill(-1);
        for (let raw = 0; raw < rawToOutput.length; raw++) {
            const out = rawToOutput[raw];
            if (out >= 0) outputToRaw[out] = raw;
        }
        return { rawToOutput, outputToRaw };
    }

    /**
     * 生成最终 `Mesh`：由 `MeshBuilder` 构建几何（有面时为 `Mesh`，无面但有线时为 `Line`，两者皆无时仍为 `Mesh`），写入主层的 `*SetName`，并在该属性有多层时补充完整 `*Sets`；副法线以扩展字段挂在网格对象上。
     * @param name 生成网格的名称（通常取几何的 `id` 或 `name`）。
     * @returns 包含几何数据、主层命名与多个 set 集合的 `Mesh`。
     */
    public build(name: string): Mesh {
        const type = this.builder.faceCount > 0
            ? GeometryType.Mesh
            : this.lineCount > 0
                ? GeometryType.Line
                : GeometryType.Mesh;
        const mesh = this.builder.build(name, type);
        const layers = this.layers;
        if (layers.primaryNormal !== undefined && mesh.normals) {
            mesh.normalSetName = `NORMAL${layers.primaryNormal}`;
            if (layers.normalSets.length > 1) {
                const sets: NormalSet[] = layers.normalSets.map(set => ({
                    name: `NORMAL${set}`,
                    normals: set === layers.primaryNormal
                        ? mesh.normals!
                        : Float32Array.from(this.normalSecondary.get(set) ?? [])
                }));
                mesh.normalSets = sets;
            }
        }
        if (layers.primaryUv !== undefined && mesh.textureCoordinates) {
            mesh.uvSetName = `TEXCOORD${layers.primaryUv}`;
            if (layers.uvSets.length > 1) {
                const sets: UVSet[] = layers.uvSets.map(set => ({
                    name: `TEXCOORD${set}`,
                    textureCoordinates: set === layers.primaryUv
                        ? mesh.textureCoordinates!
                        : Float32Array.from(this.uvSecondary.get(set) ?? [])
                }));
                mesh.uvSets = sets;
            }
        }
        if (layers.primaryColor !== undefined && mesh.colors) {
            mesh.colorSetName = `COLOR${layers.primaryColor}`;
            if (layers.colorSets.length > 1) {
                const sets: ColorSet[] = layers.colorSets.map(set => {
                    if (set === layers.primaryColor) {
                        const result: ColorSet = { name: `COLOR${set}`, colors: mesh.colors! };
                        if (mesh.colorAlphas) result.colorAlphas = mesh.colorAlphas;
                        return result;
                    }
                    const data = this.colorSecondary.get(set)!;
                    const result: ColorSet = {
                        name: `COLOR${set}`,
                        colors: Float32Array.from(data.colors)
                    };
                    if (data.hasAlpha) result.colorAlphas = Float32Array.from(data.alphas);
                    return result;
                });
                mesh.colorSets = sets;
            }
        }
        if (layers.primaryTangent !== undefined && mesh.tangents) {
            mesh.tangentSetName = `TANGENT${layers.primaryTangent}`;
            if (layers.tangentSets.length > 1) {
                const sets: TangentSet[] = layers.tangentSets.map(set => ({
                    name: `TANGENT${set}`,
                    tangents: set === layers.primaryTangent
                        ? mesh.tangents!
                        : Float32Array.from(this.tangentSecondary.get(set) ?? [])
                }));
                mesh.tangentSets = sets;
            }
        }
        if (layers.primaryBinormal !== undefined && this.cornerCount > 0) {
            const primaryData = this.binormalData.get(layers.primaryBinormal) ?? [];
            const binormals = Float32Array.from(primaryData);
            const extended = mesh as any;
            extended.binormals = binormals;
            extended.binormalSetName = `BINORMAL${layers.primaryBinormal}`;
            if (layers.binormalSets.length > 1) {
                extended.binormalSets = layers.binormalSets.map(set => ({
                    name: `BINORMAL${set}`,
                    binormals: set === layers.primaryBinormal
                        ? binormals
                        : Float32Array.from(this.binormalData.get(set) ?? [])
                }));
            }
        }
        return mesh;
    }
}

/**
 * 用 Newell 方法计算多边形（可非平面）的面积加权法线：沿环绕顺序对每条边累加叉积分量；结果未经归一化，长度与多边形面积成正比。
 * @param points 按环绕顺序排列的三维点。
 * @returns 未归一化的法线向量 `[nx, ny, nz]`。
 */
function newellNormal(points: Array<[number, number, number]>): [number, number, number] {
    let nx = 0, ny = 0, nz = 0;
    for (let i = 0; i < points.length; i++) {
        const a = points[i];
        const b = points[(i + 1) % points.length];
        nx += (a[1] - b[1]) * (a[2] + b[2]);
        ny += (a[2] - b[2]) * (a[0] + b[0]);
        nz += (a[0] - b[0]) * (a[1] + b[1]);
    }
    return [nx, ny, nz];
}

/**
 * 计算三角形 `(a, b, c)` 的法线，返回 `(b - a) × (c - a)`；方向随顶点绕序而变，结果未归一化。
 * @param a 三角形第一个顶点坐标。
 * @param b 三角形第二个顶点坐标。
 * @param c 三角形第三个顶点坐标。
 * @returns 未归一化的三角形法线 `[nx, ny, nz]`。
 */
function triangleNormal(
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number]
): [number, number, number] {
    return cross3(
        [b[0] - a[0], b[1] - a[1], b[2] - a[2]],
        [c[0] - a[0], c[1] - a[1], c[2] - a[2]]
    );
}

/**
 * 用内置 earcut 对外环与孔洞组成的三维多边形做三角化：以 Newell 法线确定投影平面（去掉绝对值最大的法线轴），返回对拼接点数组 `[外环..., 孔0..., ...]` 的下标三角形，并逐个校正绕序使其与外环法线同向。
 * @param points 拼接后的三维点数组，顺序为外环顶点后接各孔洞顶点。
 * @param outerCount 开头属于外环的顶点数量，用于计算外环法线与首个孔洞的起始下标。
 * @param holeLengths 每个孔洞的顶点数量，用于换算 earcut 的孔洞起始下标。
 * @param context 外环退化、三角化失败或结果为空时用于报错的上下文标签。
 * @returns 三角形数组，每项为指向 `points` 的三个下标，已被校正为与外环同向；退化或失败时抛出解析错误。
 */
function triangulatePolygonWithHoles(
    points: Array<[number, number, number]>,
    outerCount: number,
    holeLengths: number[],
    context: string
): Array<[number, number, number]> {
    const outerPoints = points.slice(0, outerCount);
    const normal = newellNormal(outerPoints);
    if (!(Math.hypot(normal[0], normal[1], normal[2]) > 1e-30)) {
        fail(context, "带孔多边形的外环法线为零（退化或面积为零），无法三角化。");
    }
    const abs = [Math.abs(normal[0]), Math.abs(normal[1]), Math.abs(normal[2])];
    let dropAxis = 0;
    if (abs[1] > abs[dropAxis]) dropAxis = 1;
    if (abs[2] > abs[dropAxis]) dropAxis = 2;
    const flat = new Float64Array(points.length * 2);
    for (let i = 0; i < points.length; i++) {
        const point = points[i];
        if (dropAxis === 0) {
            flat[i * 2] = point[1];
            flat[i * 2 + 1] = point[2];
        } else if (dropAxis === 1) {
            flat[i * 2] = point[0];
            flat[i * 2 + 1] = point[2];
        } else {
            flat[i * 2] = point[0];
            flat[i * 2 + 1] = point[1];
        }
    }
    const holeIndices: number[] = [];
    let offset = outerCount;
    for (const length of holeLengths) {
        holeIndices.push(offset);
        offset += length;
    }
    const rawTriangles = earcut(flat, holeIndices, 2);
    if (rawTriangles.length === 0) fail(context, "带孔多边形三角化失败（earcut 未产生三角形）。");
    const triangles: Array<[number, number, number]> = [];
    for (let i = 0; i < rawTriangles.length; i += 3) {
        let a = rawTriangles[i], b = rawTriangles[i + 1], c = rawTriangles[i + 2];
        if (a === b || b === c || a === c) continue;
        const triNormal = triangleNormal(points[a], points[b], points[c]);
        if (dot3(triNormal, normal) < 0) {
            const tmp = b;
            b = c;
            c = tmp;
        }
        triangles.push([a, b, c]);
    }
    if (triangles.length === 0) fail(context, "带孔多边形三角化结果为空。");
    return triangles;
}

/**
 * 生成图元诊断标签：`geometry #<id>/<kind>[<index>]`，图元有 `name` 时再追加 `name` 属性。
 * @param geometryId 所属几何的 `id`。
 * @param primitive 用于获取 `kind` 与可选 `name` 的已解析图元。
 * @param primIndex 该图元在几何内的下标，从 0 开始。
 * @returns 用于警告与失败消息的上下文字符串。
 */
function primitiveContext(geometryId: string, primitive: ParsedPrimitive, primIndex: number): string {
    const name = primitive.name ? ` name="${primitive.name}"` : "";
    return `geometry #${geometryId}/${primitive.kind}[${primIndex}]${name}`;
}

/**
 * 把解析后的图元写入 `MeshAssembler`：`triangles`/`polylist` 逐面提交，`polygons` 用 earcut 对含孔多边形三角化，`tristrips`/`trifans` 展开为三角面（遇到 `-1` 重启标记则切分），`lines`/`linestrips` 生成线段。
 * @param assembler 累积顶点、属性与面的装配器。
 * @param primitives 同一几何内已解析的图元列表。
 * @param geometryId 几何 `id`，用于构造诊断标签。
 * @param context 解析上下文；当前函数体未直接使用，仅随统一签名传入。
 */
function emitGeometryPrimitives(
    assembler: MeshAssembler,
    primitives: ParsedPrimitive[],
    geometryId: string,
    context: ParseContext
): void {
    for (let primIndex = 0; primIndex < primitives.length; primIndex++) {
        const primitive = primitives[primIndex];
        const label = primitiveContext(geometryId, primitive, primIndex);
        const bindings = primitive.bindings;
        const material = primitive.material;
        const group = primitive.name;
        if (primitive.kind === "triangles") {
            const p = primitive.p ?? [];
            const cornerCount = p.length / bindings.stride;
            for (let c = 0; c < cornerCount; c += 3) {
                const corners = [
                    assembler.addCornerIndex(bindings, p, c, label),
                    assembler.addCornerIndex(bindings, p, c + 1, label),
                    assembler.addCornerIndex(bindings, p, c + 2, label)
                ];
                assembler.makeFace(corners, bindings, material, group);
            }
        } else if (primitive.kind === "polylist") {
            const p = primitive.p ?? [];
            const vcount = primitive.vcount ?? [];
            let cornerOffset = 0;
            for (const polygonSize of vcount) {
                const corners: number[] = [];
                for (let k = 0; k < polygonSize; k++) {
                    corners.push(assembler.addCornerIndex(bindings, p, cornerOffset++, label));
                }
                assembler.makeFace(corners, bindings, material, group);
            }
        } else if (primitive.kind === "polygons") {
            const polygons = primitive.polygons ?? [];
            for (let polyIndex = 0; polyIndex < polygons.length; polyIndex++) {
                const polygon = polygons[polyIndex];
                const emittedOuter = polygon.outerP.length > 0
                    ? Array.from(
                        { length: polygon.outerP.length / bindings.stride },
                        (_, cornerIndex) => assembler.addCorner(bindings, polygon.outerP, cornerIndex, `${label}/polygon[${polyIndex}]`)
                    )
                    : [];
                if (polygon.holesP.length === 0) {
                    assembler.makeFace(emittedOuter.map(corner => corner.corner), bindings, material, group);
                    continue;
                }
                const allPoints: Array<[number, number, number]> = emittedOuter.map(corner => [corner.x, corner.y, corner.z]);
                const allCorners: number[] = emittedOuter.map(corner => corner.corner);
                const holeLengths: number[] = [];
                for (let holeIndex = 0; holeIndex < polygon.holesP.length; holeIndex++) {
                    const holeP = polygon.holesP[holeIndex];
                    const holeCornerCount = holeP.length / bindings.stride;
                    holeLengths.push(holeCornerCount);
                    for (let cornerIndex = 0; cornerIndex < holeCornerCount; cornerIndex++) {
                        const emitted = assembler.addCorner(bindings, holeP, cornerIndex, `${label}/polygon[${polyIndex}]/hole[${holeIndex}]`);
                        allPoints.push([emitted.x, emitted.y, emitted.z]);
                        allCorners.push(emitted.corner);
                    }
                }
                const triangles = triangulatePolygonWithHoles(
                    allPoints,
                    emittedOuter.length,
                    holeLengths,
                    `${label}/polygon[${polyIndex}]`
                );
                for (const triangle of triangles) {
                    assembler.makeFace(
                        [allCorners[triangle[0]], allCorners[triangle[1]], allCorners[triangle[2]]],
                        bindings,
                        material,
                        group
                    );
                }
            }
        } else if (primitive.kind === "tristrips" || primitive.kind === "trifans") {
            const pArrays = primitive.pArrays ?? [];
            for (let pIndex = 0; pIndex < pArrays.length; pIndex++) {
                const p = pArrays[pIndex];
                const stripCorners: number[] = [];
                const flush =
                    /**
                     * 把 `stripCorners` 中已累积的连续角编号转成三角形并提交：`tristrips` 按奇偶交替翻转环绕方向，`trifans` 以首角为扇心展开，提交后清空缓冲；遇到 `-1` 重启标记或 `<p>` 结束时调用。
                     */
                    (): void => {
                    const n = stripCorners.length;
                    if (primitive.kind === "tristrips") {
                        for (let i = 0; i + 2 < n; i++) {
                            const tri = i % 2 === 0
                                ? [stripCorners[i], stripCorners[i + 1], stripCorners[i + 2]]
                                : [stripCorners[i + 1], stripCorners[i], stripCorners[i + 2]];
                            assembler.makeFace(tri, bindings, material, group);
                        }
                    } else {
                        for (let i = 1; i + 1 < n; i++) {
                            assembler.makeFace(
                                [stripCorners[0], stripCorners[i], stripCorners[i + 1]],
                                bindings,
                                material,
                                group
                            );
                        }
                    }
                    stripCorners.length = 0;
                };
                const cornerCount = p.length / bindings.stride;
                for (let c = 0; c < cornerCount; c++) {
                    const vIdx = p[c * bindings.stride + bindings.position.offset];
                    if (vIdx === -1) {
                        flush();
                        continue;
                    }
                    stripCorners.push(assembler.addCornerIndex(bindings, p, c, `${label}/p[${pIndex}]`));
                }
                flush();
            }
        } else if (primitive.kind === "lines") {
            const pArrays = primitive.pArrays ?? [];
            for (let pIndex = 0; pIndex < pArrays.length; pIndex++) {
                const p = pArrays[pIndex];
                const cornerCount = p.length / bindings.stride;
                for (let c = 0; c < cornerCount; c += 2) {
                    assembler.addLineFromPCorners(p, [c, c + 1], bindings, `${label}/p[${pIndex}]`);
                }
            }
        } else if (primitive.kind === "linestrips") {
            const pArrays = primitive.pArrays ?? [];
            for (let pIndex = 0; pIndex < pArrays.length; pIndex++) {
                const p = pArrays[pIndex];
                const cornerCount = p.length / bindings.stride;
                if (cornerCount < 2) continue;
                const cornerIndices = Array.from({ length: cornerCount }, (_, i) => i);
                assembler.addLineFromPCorners(p, cornerIndices, bindings, `${label}/p[${pIndex}]`);
            }
        }
    }
}

// ---------------------------------------------------------------------------
// 三维凸包（用于 <convex_mesh convex_hull_of="...">）
// ---------------------------------------------------------------------------

interface ConvexHullInfo {
    /**
     * 输入点集的总点数（按容差去重之前）。
     */
    pointCount: number;
    /**
     * 按容差去重后实际参与凸包计算的点数。
     */
    uniquePointCount: number;
    /**
     * 最终凸包网格的顶点数：点退化为 1、共线为 2、共面为二维凸包点数，三维凸包为实际参与输出的顶点数。
     */
    hullVertexCount: number;
    /**
     * 最终凸包网格的三角形面数：点或共线退化为 0，共面双面网格为 2，三维凸包为三角形个数。
     */
    faceCount: number;
    /**
     * 凸包网格所围成的体积（以源点坐标的立方为单位）；点、共线或共面等退化点云为 0。
     */
    volume: number;
    /**
     * 点集退化时的类型：`point`、`collinear` 或 `coplanar`；能构成完整三维凸包时省略该字段。
     */
    degenerate?: "point" | "collinear" | "coplanar";
}

type Point3 = [number, number, number];

/**
 * 返回三维向量 `a - b`（各分量相减）。
 * @param a 被减向量。
 * @param b 减数向量。
 * @returns 差向量 `[a0-b0, a1-b1, a2-b2]`。
 */
function sub3(a: Point3, b: Point3): Point3 {
    return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

/**
 * 用 `Math.hypot` 计算三维向量的欧几里得长度。
 * @param a 输入三维向量。
 * @returns 向量长度（非负）。
 */
function len3(a: Point3): number {
    return Math.hypot(a[0], a[1], a[2]);
}

/**
 * 把三维向量归一化为长度 1 的单位向量；长度不大于 1e-30 时通过 `fail` 在 `context` 处报错。
 * @param a 待归一化的三维向量。
 * @param context 报错定位上下文（如 `geometry #id/...`）。
 * @returns 归一化后的单位向量。
 */
function normalizePoint3(a: Point3, context: string): Point3 {
    const length = len3(a);
    if (!(length > 1e-30)) fail(context, "退化向量长度为零，无法归一化。");
    return [a[0] / length, a[1] / length, a[2] / length];
}

/**
 * 对三角形面列表累加 `dot(pa, cross(pb, pc)) / 6`，求凸包相对于坐标原点的有符号体积（散度定理）；绕序朝内时结果为负。
 * @param vertices 顶点坐标数组，由下面的面按索引引用。
 * @param faces 三角形面列表，每项是三个顶点下标 `[a, b, c]`。
 * @returns 有符号体积，单位为坐标单位的三次方。
 */
function signedHullVolume(vertices: Point3[], faces: Array<[number, number, number]>): number {
    let volume = 0;
    for (const [a, b, c] of faces) {
        const pa = vertices[a], pb = vertices[b], pc = vertices[c];
        volume += dot3(pa, cross3(pb, pc)) / 6;
    }
    return volume;
}

/**
 * 在 `(u, v)` 投影上用单调链算法求二维凸包：先按 `u`、`v` 排序并以 `span` 相关容差去重，再剔除叉积不超过容差的共线点，返回凸包顶点在原数组中的 `index` 列表。
 * @param projected 投影点数组，每项带平面坐标 `u`、`v` 和回指原顶点的 `index`。
 * @param span 投影区域的特征尺度，用来推导去重与共线判断的容差。
 * @returns 逆时针顺序的凸包顶点 `index` 数组。
 */
function convexHull2DOrder(projected: Array<{
    /**
     * 投影到二维平面后的横坐标 `u`。
     */
    u: number;
    /**
     * 投影到二维平面后的纵坐标 `v`。
     */
    v: number;
    /**
     * 该投影点对应原始三维点数组中的下标。
     */
    index: number;
}>, span: number): number[] {
    const sorted = projected.slice().sort((a, b) => (a.u - b.u) || (a.v - b.v));
    const duplicateTol = Math.max(span * 1e-9, 1e-12);
    const crossTol = Math.max(span * span * 1e-12, 1e-24);
    const unique: Array<{
        /**
         * 排序去重后保留点的平面横坐标 `u`。
         */
        u: number;
        /**
         * 排序去重后保留点的平面纵坐标 `v`。
         */
        v: number;
        /**
         * 该点在原始三维点数组中的下标；凸包结果返回的就是它。
         */
        index: number;
    }> = [];
    for (const point of sorted) {
        const last = unique[unique.length - 1];
        if (last && Math.hypot(point.u - last.u, point.v - last.v) <= duplicateTol) continue;
        unique.push(point);
    }
    if (unique.length <= 2) return unique.map(point => point.index);
    const cross2 =
        /**
         * 计算二维叉积 `(a - o) × (b - o)`，用于单调链凸包判断三点转向并剔除共线点。
         * @param o 基准点。
         * @param a 第一个向量端点。
         * @param b 第二个向量端点。
         * @returns 叉积的 z 分量；大于 0 表示 `o→a→b` 为逆时针转向。
         */
        (
        o: {
            /**
             * 基准点 `o` 的投影横坐标 `u`。
             */
            u: number;
            /**
             * 基准点 `o` 的投影纵坐标 `v`。
             */
            v: number;
        },
        a: {
            /**
             * 端点 `a` 的投影横坐标 `u`。
             */
            u: number;
            /**
             * 端点 `a` 的投影纵坐标 `v`。
             */
            v: number;
        },
        b: {
            /**
             * 端点 `b` 的投影横坐标 `u`。
             */
            u: number;
            /**
             * 端点 `b` 的投影纵坐标 `v`。
             */
            v: number;
        }
    ): number => (a.u - o.u) * (b.v - o.v) - (a.v - o.v) * (b.u - o.u);
    const lower: typeof unique = [];
    for (const point of unique) {
        while (lower.length >= 2 && cross2(lower[lower.length - 2], lower[lower.length - 1], point) <= crossTol) {
            lower.pop();
        }
        lower.push(point);
    }
    const upper: typeof unique = [];
    for (let i = unique.length - 1; i >= 0; i--) {
        const point = unique[i];
        while (upper.length >= 2 && cross2(upper[upper.length - 2], upper[upper.length - 1], point) <= crossTol) {
            upper.pop();
        }
        upper.push(point);
    }
    lower.pop();
    upper.pop();
    return [...lower, ...upper].map(point => point.index);
}

/**
 * 为零体积的退化点云构造凸包网格：`point` 输出单点（`GeometryType.Point`），`collinear` 输出连接两端点的线段，`coplanar` 输出带相反法线的正反两面多边形网格。
 * @param kind 退化类型：`point`、`collinear` 或 `coplanar`。
 * @param points 原始三维点集。
 * @param order 边界点索引序列；点取第 0 项、共线取前两项、共面按环绕顺序使用全部项。
 * @param planeNormal 共面时的单位法线；缺省时使用 `[0, 0, 1]`。
 * @param name 输出网格名称。
 * @returns 构造出的退化网格。
 */
function buildDegenerateHullMesh(
    kind: "point" | "collinear" | "coplanar",
    points: Point3[],
    order: number[],
    planeNormal: Point3 | undefined,
    name: string
): Mesh {
    const builder = new MeshBuilder();
    if (kind === "point") {
        builder.addVertex(points[order[0]][0], points[order[0]][1], points[order[0]][2], 1);
        builder.addPoint([0]);
        return builder.build(name, GeometryType.Point);
    }
    if (kind === "collinear") {
        builder.addVertex(points[order[0]][0], points[order[0]][1], points[order[0]][2], 1);
        builder.addVertex(points[order[1]][0], points[order[1]][1], points[order[1]][2], 1);
        builder.addLine([0, 1]);
        return builder.build(name, GeometryType.Line);
    }
    for (const index of order) {
        const point = points[index];
        builder.addVertex(point[0], point[1], point[2], 1);
    }
    const normal = planeNormal ?? [0, 0, 1];
    const frontNormal = builder.addNormal(normal[0], normal[1], normal[2]);
    const backNormal = builder.addNormal(-normal[0], -normal[1], -normal[2]);
    const frontIndices = order.map((_, i) => i);
    const backIndices = order.map((_, i) => order.length - 1 - i);
    builder.addFace(frontIndices, { normals: frontIndices.map(() => frontNormal) });
    builder.addFace(backIndices, { normals: backIndices.map(() => backNormal) });
    return builder.build(name, GeometryType.Mesh);
}

/**
 * 计算任意点集的三维凸包。使用增量法（初始四面体 + 可见面删除 + 地平线重建），
 * 输出带有朝外法线与正体积绕序的三角形网格；对点、共线、共面点云输出零体积闭合/退化网格。
 * @param inputPoints 待求凸包的三维点集；为空时通过 `fail` 报错。
 * @param name 输出凸包网格的名称。
 * @param context 错误定位上下文，传给 `fail` 生成报错信息。
 */
function computeConvexHullMesh(
    inputPoints: Point3[],
    name: string,
    context: string
): {
    /**
     * 增量法求得的三维凸包网格；退化点云时为点、线或双面片网格。
     */
    mesh: Mesh;
    /**
     * 凸包统计信息：原始点数、去重后点数、凸包顶点数、面数、体积与退化标记。
     */
    info: ConvexHullInfo;
} {
    if (inputPoints.length === 0) fail(context, "凸包输入点集为空。");
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (const p of inputPoints) {
        if (p[0] < minX) minX = p[0];
        if (p[1] < minY) minY = p[1];
        if (p[2] < minZ) minZ = p[2];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] > maxY) maxY = p[1];
        if (p[2] > maxZ) maxZ = p[2];
    }
    const span = Math.max(maxX - minX, maxY - minY, maxZ - minZ, 0);
    const scale = Math.max(span, 1e-12);
    const eps = Math.max(span * 1e-9, 1e-12);
    const seen = new Map<string, number>();
    const points: Point3[] = [];
    for (const p of inputPoints) {
        const key = `${Math.round(p[0] / eps)},${Math.round(p[1] / eps)},${Math.round(p[2] / eps)}`;
        if (seen.has(key)) continue;
        seen.set(key, points.length);
        points.push([p[0], p[1], p[2]]);
    }
    const pointCount = inputPoints.length;
    const uniquePointCount = points.length;

    // 初始四面体：极端点 -> 最远点 -> 最远线外点 -> 最远面外点。
    let i0 = 0;
    for (let i = 1; i < points.length; i++) {
        const p = points[i], q = points[i0];
        if (p[0] < q[0] - eps || (Math.abs(p[0] - q[0]) <= eps && (
            p[1] < q[1] - eps || (Math.abs(p[1] - q[1]) <= eps && p[2] < q[2] - eps)
        ))) i0 = i;
    }
    let i1 = i0, best = -1;
    for (let i = 0; i < points.length; i++) {
        const d = sub3(points[i], points[i0]);
        const dist = dot3(d, d);
        if (dist > best) { best = dist; i1 = i; }
    }
    if (!(best > eps * eps)) {
        const mesh = buildDegenerateHullMesh("point", points, [i0], undefined, name);
        return {
            mesh,
            info: { pointCount, uniquePointCount, hullVertexCount: 1, faceCount: 0, volume: 0, degenerate: "point" }
        };
    }
    const dir1 = sub3(points[i1], points[i0]);
    const dir1LenSq = dot3(dir1, dir1);
    let i2 = i0, bestLine = -1;
    for (let i = 0; i < points.length; i++) {
        const rel = sub3(points[i], points[i0]);
        const cr = cross3(dir1, rel);
        const distSq = dot3(cr, cr) / dir1LenSq;
        if (distSq > bestLine) { bestLine = distSq; i2 = i; }
    }
    if (!(bestLine > eps * eps)) {
        // 共线：沿方向取两端点。
        const dir = normalizePoint3(dir1, context);
        let minProj = Infinity, maxProj = -Infinity, lo = i0, hi = i0;
        for (let i = 0; i < points.length; i++) {
            const proj = dot3(sub3(points[i], points[i0]), dir);
            if (proj < minProj) { minProj = proj; lo = i; }
            if (proj > maxProj) { maxProj = proj; hi = i; }
        }
        const mesh = buildDegenerateHullMesh("collinear", points, [lo, hi], undefined, name);
        return {
            mesh,
            info: { pointCount, uniquePointCount, hullVertexCount: 2, faceCount: 0, volume: 0, degenerate: "collinear" }
        };
    }
    const baseNormalRaw = cross3(sub3(points[i1], points[i0]), sub3(points[i2], points[i0]));
    const baseNormalLen = len3(baseNormalRaw);
    const baseNormal = [baseNormalRaw[0] / baseNormalLen, baseNormalRaw[1] / baseNormalLen, baseNormalRaw[2] / baseNormalLen] as Point3;
    let i3 = i0, bestPlane = -1;
    for (let i = 0; i < points.length; i++) {
        const dist = Math.abs(dot3(sub3(points[i], points[i0]), baseNormal));
        if (dist > bestPlane) { bestPlane = dist; i3 = i; }
    }
    if (!(bestPlane > eps)) {
        // 共面：投影到基底平面做二维凸包，输出正反双面。
        const u = normalizePoint3(sub3(points[i1], points[i0]), context);
        const v = cross3(baseNormal, u);
        const projected = points.map((point, index) => {
            const rel = sub3(point, points[i0]);
            return { u: dot3(rel, u), v: dot3(rel, v), index };
        });
        const projectedUSpan = Math.max(...projected.map(point => point.u)) - Math.min(...projected.map(point => point.u));
        const projectedVSpan = Math.max(...projected.map(point => point.v)) - Math.min(...projected.map(point => point.v));
        let hullOrder = convexHull2DOrder(projected, Math.max(projectedUSpan, projectedVSpan, 1e-12));
        if (hullOrder.length < 3) {
            const mesh = buildDegenerateHullMesh("collinear", points, hullOrder.slice(0, 2), undefined, name);
            return {
                mesh,
                info: { pointCount, uniquePointCount, hullVertexCount: 2, faceCount: 0, volume: 0, degenerate: "collinear" }
            };
        }
        // 确保 (u,v) 平面逆时针（法线 +baseNormal）。
        let doubleArea = 0;
        for (let k = 0; k < hullOrder.length; k++) {
            const a = projected[hullOrder[k]];
            const b = projected[hullOrder[(k + 1) % hullOrder.length]];
            doubleArea += a.u * b.v - a.v * b.u;
        }
        if (doubleArea < 0) hullOrder = hullOrder.slice().reverse();
        const mesh = buildDegenerateHullMesh("coplanar", points, hullOrder, baseNormal, name);
        return {
            mesh,
            info: {
                pointCount,
                uniquePointCount,
                hullVertexCount: hullOrder.length,
                faceCount: 2,
                volume: 0,
                degenerate: "coplanar"
            }
        };
    }

    const interior: Point3 = [0, 0, 0];
    for (const index of [i0, i1, i2, i3]) {
        interior[0] += points[index][0] * 0.25;
        interior[1] += points[index][1] * 0.25;
        interior[2] += points[index][2] * 0.25;
    }
    interface HullFace {
        /**
         * 三角形第一个顶点的下标（`points` 数组索引）。
         */
        a: number;
        /** 三角形第二个顶点的下标（`points` 数组索引）。 */
        b: number;
        /** 三角形第三个顶点的下标（`points` 数组索引）。 */
        c: number;
        /**
         * 该面单位法线的 x 分量，已调整为朝外（背离内部参考点）。
         */
        nx: number;
        /** 该面单位法线的 y 分量，已调整为朝外。 */
        ny: number;
        /** 该面单位法线的 z 分量，已调整为朝外。 */
        nz: number;
        /** 平面常数项 `n·pa`，用 `n·p - d` 的符号判断点位于面的哪一侧。 */
        d: number;
        /**
         * 面是否仍然存活；插入新点时被判为可见的面会置为 `false` 以删除。
         */
        alive: boolean;
    }
    const faces: HullFace[] = [];
    const addFace =
        /**
         * 向凸包面数组追加一个三角形：由三顶点计算单位法线，若法线背离内部参考点则交换 `b`、`c` 并取反以保证朝外，法线长度不合法时直接丢弃。
         * @param a 三角形第一个顶点下标。
         * @param b 三角形第二个顶点下标。
         * @param c 三角形第三个顶点下标。
         */
        (a: number, b: number, c: number): void => {
        const pa = points[a], pb = points[b], pc = points[c];
        let normal = cross3(sub3(pb, pa), sub3(pc, pa));
        const length = len3(normal);
        if (!(length > 1e-20)) return;
        normal = [normal[0] / length, normal[1] / length, normal[2] / length];
        if (dot3(normal, sub3(pa, interior)) < 0) {
            const tmp = b; b = c; c = tmp;
            normal = [-normal[0], -normal[1], -normal[2]];
        }
        faces.push({
            a, b, c,
            nx: normal[0], ny: normal[1], nz: normal[2],
            d: dot3(normal, pa),
            alive: true
        });
    };
    addFace(i0, i1, i2);
    addFace(i0, i2, i3);
    addFace(i0, i3, i1);
    addFace(i1, i3, i2);
    if (faces.length < 4) fail(context, "凸包初始四面体退化，无法构建。");

    const initialSet = new Set([i0, i1, i2, i3]);
    for (let p = 0; p < points.length; p++) {
        if (initialSet.has(p)) continue;
        const point = points[p];
        const visible: HullFace[] = [];
        for (const face of faces) {
            if (!face.alive) continue;
            const dist = face.nx * point[0] + face.ny * point[1] + face.nz * point[2] - face.d;
            if (dist > eps) visible.push(face);
        }
        if (visible.length === 0) continue;
        const edges = new Map<string, {
            /**
             * 无向边的一个端点下标。
             */
            u: number;
            /**
             * 无向边的另一个端点下标。
             */
            v: number;
            /**
             * 该无向边在所有被删除可见面中出现的次数；计数为 1 的边组成地平线，用于与新点重建面。
             */
            count: number;
        }>();
        for (const face of visible) {
            face.alive = false;
            const pairs: Array<[number, number]> = [[face.a, face.b], [face.b, face.c], [face.c, face.a]];
            for (const [u, v] of pairs) {
                const key = u < v ? `${u},${v}` : `${v},${u}`;
                const existing = edges.get(key);
                if (existing) existing.count++;
                else edges.set(key, { u, v, count: 1 });
            }
        }
        for (const edge of edges.values()) {
            if (edge.count === 1) addFace(edge.u, edge.v, p);
        }
    }

    const aliveFaces = faces.filter(face => face.alive);
    if (aliveFaces.length < 4) fail(context, "凸包面数量不足，点集可能退化。");
    const used = new Map<number, number>();
    const hullPoints: Point3[] = [];
    const triangles: Array<[number, number, number]> = [];
    for (const face of aliveFaces) {
        const remap =
            /**
             * 把 `points` 中的凸包顶点下标映射为去重后的输出下标；首次遇到时追加到 `hullPoints` 并返回新下标。
             * @param index 原始点数组 `points` 的下标。
             * @returns `hullPoints` 中的紧凑输出下标。
             */
            (index: number): number => {
            let mapped = used.get(index);
            if (mapped === undefined) {
                mapped = hullPoints.length;
                used.set(index, mapped);
                hullPoints.push(points[index]);
            }
            return mapped;
        };
        triangles.push([remap(face.a), remap(face.b), remap(face.c)]);
    }
    let volume = signedHullVolume(hullPoints, triangles);
    if (volume < 0) {
        volume = -volume;
        for (const triangle of triangles) {
            const tmp = triangle[1]; triangle[1] = triangle[2]; triangle[2] = tmp;
        }
    }

    const builder = new MeshBuilder();
    for (const point of hullPoints) builder.addVertex(point[0], point[1], point[2], 1);
    for (const [a, b, c] of triangles) {
        const pa = hullPoints[a], pb = hullPoints[b], pc = hullPoints[c];
        let normal = cross3(sub3(pb, pa), sub3(pc, pa));
        normal = normalizePoint3(normal, context);
        const normalIndex = builder.addNormal(normal[0], normal[1], normal[2]);
        builder.addFace([a, b, c], { normals: [normalIndex, normalIndex, normalIndex] });
    }
    const mesh = builder.build(name, GeometryType.Mesh);
    return {
        mesh,
        info: {
            pointCount,
            uniquePointCount,
            hullVertexCount: hullPoints.length,
            faceCount: triangles.length,
            volume
        }
    };
}

/**
 * 把 `<mesh>` 或 `<convex_mesh>` 主体解析为几何模板：解析全部 source 与 vertices，按顺序解析图元并校验索引，由 `MeshAssembler` 合并成网格，同时记录主 POSITION 流的原始位置及原始/输出顶点映射。
 * @param meshBodyEl `<mesh>` 或 `<convex_mesh>` 元素，含 source、vertices 与图元子节点。
 * @param id 几何体 id，用于报错定位、`daeGeometryId` 与图元标签。
 * @param name 产出网格的名称。
 * @param idIndex 文档范围的 id 索引，供解析 source 引用。
 * @param context 解析上下文，用于记录警告/限制与几何信息。
 * @param baseContext 本几何体的上下文前缀（如 `geometry #id/`）。
 * @param externalExtras 来自外层 `<geometry>` 的已提取 extras；与 mesh 自身 extras 合并后写入 `daeExtras`。
 * @returns 包含 `mesh`、原始顶点数与位置、双向顶点映射的 `GeometryTemplate`。
 */
function buildMeshTemplateFromBody(
    meshBodyEl: XmlElement,
    id: string,
    name: string,
    idIndex: Map<string, XmlElement>,
    context: ParseContext,
    baseContext: string,
    externalExtras?: any[]
): GeometryTemplate {
    const meshSources = new Map<string, ParsedSourceStream>();
    for (const sourceEl of children(meshBodyEl, "source")) {
        const source = parseSourceElement(sourceEl, baseContext, idIndex);
        if (meshSources.has(source.id)) fail(baseContext, `重复的 source id "${source.id}"。`);
        meshSources.set(source.id, source);
    }
    const verticesDefs = new Map<string, VerticesDef>();
    for (const verticesEl of children(meshBodyEl, "vertices")) {
        const def = parseVerticesDef(verticesEl, baseContext);
        verticesDefs.set(def.id, def);
    }
    const primitives: ParsedPrimitive[] = [];
    const primitiveEls = meshBodyEl.children.filter(nested => PRIMITIVE_TYPES.has(nested.localName));
    for (let index = 0; index < primitiveEls.length; index++) {
        const primitiveEl = primitiveEls[index];
        const label = `geometry #${id}/${primitiveEl.localName}[${index}]`;
        const primitive = parsePrimitiveElement(primitiveEl, meshSources, verticesDefs, label);
        validatePrimitiveIndices(
            primitive,
            label,
            primitive.kind === "tristrips" || primitive.kind === "trifans"
        );
        primitives.push(primitive);
    }
    const layers = collectLayerSets(primitives);
    const assembler = new MeshAssembler(layers);
    emitGeometryPrimitives(assembler, primitives, id, context);
    const mesh = assembler.build(name);
    (mesh as any).daeGeometryId = id;
    const meshExtras = extractExtras(meshBodyEl);
    const extras = externalExtras || meshExtras
        ? [...(externalExtras ?? []), ...(meshExtras ?? [])]
        : undefined;
    if (extras) (mesh as any).daeExtras = extras;

    // 选取几何体的主 POSITION 流（优先第一个图元 VERTEX 引用的 vertices）。
    let primaryVerticesDef: VerticesDef | undefined;
    const firstPrimitiveEl = primitiveEls[0];
    if (firstPrimitiveEl) {
        const vertexInputEl = children(firstPrimitiveEl, "input").find(inputEl =>
            (attr(inputEl, "semantic") ?? "").toUpperCase() === "VERTEX"
        );
        const vertexSourceId = vertexInputEl ? stripIdRef(attr(vertexInputEl, "source") ?? "") : "";
        primaryVerticesDef = verticesDefs.get(vertexSourceId);
    }
    if (!primaryVerticesDef) {
        primaryVerticesDef = Array.from(verticesDefs.values()).find(def =>
            def.inputs.some(input => input.semantic === "POSITION")
        );
    }
    const positionInput = primaryVerticesDef?.inputs.find(input => input.semantic === "POSITION");
    const positionSource = positionInput ? meshSources.get(positionInput.sourceRef) : undefined;
    let rawVertexCount = 0;
    let basePositions = new Float64Array(0);
    let rawToOutputVertex: Int32Array = new Int32Array(0);
    let outputToRawVertex: Int32Array = new Int32Array(0);
    if (positionSource) {
        rawVertexCount = positionSource.count;
        basePositions = new Float64Array(rawVertexCount * 3);
        for (let raw = 0; raw < rawVertexCount; raw++) {
            basePositions[raw * 3] = readStreamComponent(positionSource, raw, 0);
            basePositions[raw * 3 + 1] = readStreamComponent(positionSource, raw, 1);
            basePositions[raw * 3 + 2] = readStreamComponent(positionSource, raw, 2);
        }
        const mapping = assembler.getPositionMapping(positionSource);
        rawToOutputVertex = mapping.rawToOutput;
        outputToRawVertex = mapping.outputToRaw;
    } else if (mesh.vertices.length > 0) {
        rawVertexCount = mesh.vertices.length / 4;
        basePositions = new Float64Array(rawVertexCount * 3);
        for (let i = 0; i < rawVertexCount; i++) {
            basePositions[i * 3] = mesh.vertices[i * 4];
            basePositions[i * 3 + 1] = mesh.vertices[i * 4 + 1];
            basePositions[i * 3 + 2] = mesh.vertices[i * 4 + 2];
        }
        rawToOutputVertex = new Int32Array(rawVertexCount);
        outputToRawVertex = new Int32Array(rawVertexCount);
        for (let i = 0; i < rawVertexCount; i++) {
            rawToOutputVertex[i] = i;
            outputToRawVertex[i] = i;
        }
    }
    if (outputToRawVertex.length > 0 && mesh.vertices.length / 4 !== outputToRawVertex.length) {
        // 极少数几何体使用多个 POSITION 流；保持映射长度与输出顶点数一致。
        const count = mesh.vertices.length / 4;
        const adjusted = new Int32Array(count).fill(-1);
        for (let i = 0; i < Math.min(count, outputToRawVertex.length); i++) adjusted[i] = outputToRawVertex[i];
        outputToRawVertex = adjusted;
    }
    return {
        id,
        name,
        mesh,
        rawVertexCount,
        basePositions,
        rawToOutputVertex,
        outputToRawVertex,
        ...(extras ? { extras } : {})
    };
}

/**
 * 解析单个 `<geometry>`：将 spline/NURBS 交给 `parseSplineGeometryTemplate`，将 `<mesh>`/`<convex_mesh>` 主体交给 `buildMeshTemplateFromBody`；其余类型（含由 `parseGeometries` 单独分流的 B-rep/CSG 扩展）计入不支持项、告警并返回 null。
 * @param geometryEl 待解析的 `<geometry>` 元素。
 * @param idIndex 文档范围的 id 索引，用于解析引用。
 * @param context 解析上下文，用于登记几何模板与限制/警告。
 * @param geometryFallbackId 缺少 `id` 属性时使用的回退 id（如 `geometry-1`）。
 * @returns 解析出的几何模板；无法解析时为 null。
 */
function parseGeometryElement(
    geometryEl: XmlElement,
    idIndex: Map<string, XmlElement>,
    context: ParseContext,
    geometryFallbackId: string
): GeometryTemplate | null {
    const id = optionalText(attr(geometryEl, "id")) ?? geometryFallbackId;
    const name = optionalText(attr(geometryEl, "name")) ?? id;
    const splineEl = geometryEl.children.find(el =>
        ["spline", "nurbs", "nurbs_curve", "nurbs_surface", "bspline", "bezier"].includes(el.localName)
    );
    if (splineEl) {
        const hasUsableContent = splineEl.children.some(childEl =>
            childEl.localName === "control_vertices"
            || childEl.localName === "control_vertex"
            || childEl.localName === "knots"
            || childEl.localName === "knots_u"
            || childEl.localName === "knots_v"
            || (childEl.localName === "source" && childEl.children.some(grand =>
                grand.localName === "float_array" || grand.localName === "Name_array" || grand.localName === "IDREF_array"
            ))
        );
        if (!hasUsableContent) {
            // 不完整/空 spline（旧版测试与损坏导出器）：保留 warning/limitation 并跳过。
            context.unsupportedGeometries.set(id, splineEl.localName);
            context.addWarning(`geometry #${id}: 不支持的 geometry 类型 <${splineEl.localName}>，已跳过。`);
            context.addLimitation(`未解析 <${splineEl.localName}> 类型的 geometry（例如 spline/NURBS）；仅支持 mesh/convex_mesh 多边形网格。`);
            return null;
        }
        return parseSplineGeometryTemplate(splineEl, geometryEl, id, name, context);
    }
    const meshEl = child(geometryEl, "mesh");
    const convexMeshEl = child(geometryEl, "convex_mesh");
    const meshBodyEl = meshEl ?? convexMeshEl;
    if (!meshBodyEl) {
        const type = geometryEl.children.find(nested => nested.localName !== "extra" && nested.localName !== "asset")?.localName ?? "unknown";
        context.unsupportedGeometries.set(id, type);
        context.addWarning(`geometry #${id}: 不支持的 geometry 类型 <${type}>，已跳过。`);
        context.addLimitation(`未解析 <${type}> 类型的 geometry；支持 mesh/convex_mesh/spline(NURBS) 与扩展 B-rep/CSG。`);
        return null;
    }
    return buildMeshTemplateFromBody(
        meshBodyEl,
        id,
        name,
        idIndex,
        context,
        `geometry #${id}/`,
        extractExtras(geometryEl)
    );
}

// ---------------------------------------------------------------------------
// B-rep / CSG 扩展几何
// ---------------------------------------------------------------------------

interface DaeCsgPlane {
    /**
     * 平面单位法线 `[x, y, z]`，指向多边形的正侧。
     */
    normal: [number, number, number];
    /**
     * 平面偏移量：平面方程为 `normal · x = w`，即原点到该平面沿法线的有符号距离。
     */
    w: number;
}

interface DaeCsgPolygon {
    /**
     * 多边形的顶点坐标环（至少 3 个，顺序决定法线与绕序）。
     */
    vertices: Array<[number, number, number]>;
    /**
     * 由顶点算出的平面，供 BSP 分类与切分使用。
     */
    plane: DaeCsgPlane;
}

const CSG_EPSILON = 1e-5;

/**
 * 由三个点确定 CSG 平面：返回单位法线及偏移 `w`（满足 `normal · a = w`）；叉积长度不大于 1e-12 时返回 null。
 * @param a 平面上的第一个点。
 * @param b 平面上的第二个点。
 * @param c 平面上的第三个点。
 * @returns `{normal, w}` 平面，三点退化时为 null。
 */
function csgPlaneFromPoints(a: [number, number, number], b: [number, number, number], c: [number, number, number]): DaeCsgPlane | null {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    if (!(len > 1e-12)) return null;
    nx /= len; ny /= len; nz /= len;
    return { normal: [nx, ny, nz], w: nx * a[0] + ny * a[1] + nz * a[2] };
}

/**
 * 由顶点环构造 CSG 多边形：清除相邻重复点与首尾重复点，用 Newell 法求法线（兼容非严格共面或凹多边形），顶点数不足或法线退化时返回 null。
 * @param vertices 多边形顶点坐标环。
 * @returns 带 `vertices` 与 `plane` 的多边形，或 null。
 */
function csgPolygonFromVertices(vertices: Array<[number, number, number]>): DaeCsgPolygon | null {
    const cleaned: Array<[number, number, number]> = [];
    for (const v of vertices) {
        const last = cleaned[cleaned.length - 1];
        if (!last || Math.hypot(v[0] - last[0], v[1] - last[1], v[2] - last[2]) > 1e-9) cleaned.push(v);
    }
    if (cleaned.length > 1) {
        const first = cleaned[0], last = cleaned[cleaned.length - 1];
        if (Math.hypot(first[0] - last[0], first[1] - last[1], first[2] - last[2]) <= 1e-9) cleaned.pop();
    }
    if (cleaned.length < 3) return null;
    // Newell 法向，兼容非严格共面/凹多边形。
    let nx = 0, ny = 0, nz = 0;
    for (let i = 0; i < cleaned.length; i++) {
        const a = cleaned[i], b = cleaned[(i + 1) % cleaned.length];
        nx += (a[1] - b[1]) * (a[2] + b[2]);
        ny += (a[2] - b[2]) * (a[0] + b[0]);
        nz += (a[0] - b[0]) * (a[1] + b[1]);
    }
    const len = Math.hypot(nx, ny, nz);
    if (!(len > 1e-12)) return null;
    nx /= len; ny /= len; nz /= len;
    const w = nx * cleaned[0][0] + ny * cleaned[0][1] + nz * cleaned[0][2];
    return { vertices: cleaned, plane: { normal: [nx, ny, nz], w } };
}

/**
 * 用平面切分多边形：按 `CSG_EPSILON`（1e-5）容差把顶点分为共面、正、负，共面片按法线朝向入 `coplanarFront`/`coplanarBack`，整片入 `front`/`back`，跨越平面时在边交点处拆成前后两个多边形并沿用原平面。
 * @param plane 切分平面。
 * @param polygon 待切分的多边形。
 * @param coplanarFront 接收与切分平面共面且法线同向的多边形。
 * @param coplanarBack 接收与切分平面共面且法线反向的多边形。
 * @param front 接收位于平面正侧的多边形或拆分后的正侧部分。
 * @param back 接收位于平面负侧的多边形或拆分后的负侧部分。
 */
function csgSplitPolygon(
    plane: DaeCsgPlane,
    polygon: DaeCsgPolygon,
    coplanarFront: DaeCsgPolygon[],
    coplanarBack: DaeCsgPolygon[],
    front: DaeCsgPolygon[],
    back: DaeCsgPolygon[]
): void {
    const COPLANAR = 0, FRONT = 1, BACK = 2, SPANNING = 3;
    let polygonType = 0;
    const types: number[] = [];
    for (const vertex of polygon.vertices) {
        const t = plane.normal[0] * vertex[0] + plane.normal[1] * vertex[1] + plane.normal[2] * vertex[2] - plane.w;
        const type = t < -CSG_EPSILON ? BACK : t > CSG_EPSILON ? FRONT : COPLANAR;
        polygonType |= type;
        types.push(type);
    }
    switch (polygonType) {
        case COPLANAR: {
            const dot = plane.normal[0] * polygon.plane.normal[0] + plane.normal[1] * polygon.plane.normal[1] + plane.normal[2] * polygon.plane.normal[2];
            if (dot > 0) coplanarFront.push(polygon); else coplanarBack.push(polygon);
            break;
        }
        case FRONT:
            front.push(polygon);
            break;
        case BACK:
            back.push(polygon);
            break;
        default: {
            const f: Array<[number, number, number]> = [];
            const b: Array<[number, number, number]> = [];
            const n = polygon.vertices.length;
            for (let i = 0; i < n; i++) {
                const j = (i + 1) % n;
                const ti = types[i], tj = types[j];
                const vi = polygon.vertices[i], vj = polygon.vertices[j];
                if (ti !== BACK) f.push(vi);
                if (ti !== FRONT) b.push(ti !== BACK ? [vi[0], vi[1], vi[2]] : vi);
                if ((ti | tj) === SPANNING) {
                    const di = plane.normal[0] * vi[0] + plane.normal[1] * vi[1] + plane.normal[2] * vi[2] - plane.w;
                    const dj = plane.normal[0] * vj[0] + plane.normal[1] * vj[1] + plane.normal[2] * vj[2] - plane.w;
                    const denom = di - dj;
                    const t = Math.abs(denom) > 1e-20 ? di / denom : 0;
                    const split: [number, number, number] = [
                        vi[0] + (vj[0] - vi[0]) * t,
                        vi[1] + (vj[1] - vi[1]) * t,
                        vi[2] + (vj[2] - vi[2]) * t
                    ];
                    f.push(split);
                    b.push([split[0], split[1], split[2]]);
                }
            }
            if (f.length >= 3) {
                front.push({
                    vertices: f,
                    plane: { normal: [...polygon.plane.normal] as [number, number, number], w: polygon.plane.w }
                });
            }
            if (b.length >= 3) {
                back.push({
                    vertices: b,
                    plane: { normal: [...polygon.plane.normal] as [number, number, number], w: polygon.plane.w }
                });
            }
        }
    }
}

class DaeCsgNode {
    /**
     * 本节点用于切分的平面；尚未插入多边形的空节点为 null。
     */
    public plane: DaeCsgPlane | null = null;
    /**
     * 切分平面正侧的子树；不存在时为 null。
     */
    public front: DaeCsgNode | null = null;
    /**
     * 切分平面负侧的子树；不存在时为 null。
     */
    public back: DaeCsgNode | null = null;
    /**
     * 落在本节点平面上的多边形列表（`build` 时由 `csgSplitPolygon` 放入的共面片）。
     */
    public polygons: DaeCsgPolygon[];

    /**
     * 创建 CSG BSP 节点：初始化空多边形列表，传入非空多边形数组时立即调用 `build` 构建子树。
     * @param polygons 初始多边形列表；默认为空数组，仅生成空节点。
     */
    constructor(polygons: DaeCsgPolygon[] = []) {
        this.polygons = [];
        if (polygons.length > 0) this.build(polygons);
    }

    /**
     * 深拷贝整棵 BSP 树：复制本节点平面与所有多边形（顶点和平面数组逐项复制），并递归克隆正、负子树，使布尔运算修改副本时不影响原树。
     * @returns 结构与数据相同的新根节点。
     */
    public clone(): DaeCsgNode {
        const node = new DaeCsgNode();
        node.plane = this.plane ? { normal: [...this.plane.normal] as [number, number, number], w: this.plane.w } : null;
        node.front = this.front ? this.front.clone() : null;
        node.back = this.back ? this.back.clone() : null;
        node.polygons = this.polygons.map(polygon => ({
            vertices: polygon.vertices.map(v => [v[0], v[1], v[2]] as [number, number, number]),
            plane: { normal: [...polygon.plane.normal] as [number, number, number], w: polygon.plane.w }
        }));
        return node;
    }

    /**
     * 原地反转实体：翻转本节点每个多边形及平面的法线与 `w`，交换正、负子节点，再递归反转两个子树，从而得到补集语义。
     */
    public invert(): void {
        for (const polygon of this.polygons) {
            polygon.vertices.reverse();
            polygon.plane.normal = [-polygon.plane.normal[0], -polygon.plane.normal[1], -polygon.plane.normal[2]];
            polygon.plane.w = -polygon.plane.w;
        }
        if (this.plane) {
            this.plane.normal = [-this.plane.normal[0], -this.plane.normal[1], -this.plane.normal[2]];
            this.plane.w = -this.plane.w;
        }
        const temp = this.front;
        this.front = this.back;
        this.back = temp;
        if (this.front) this.front.invert();
        if (this.back) this.back.invert();
    }

    /**
     * 用当前节点及子树定义的实体裁剪多边形数组：按节点平面拆分每个多边形，正侧交给正子树、负侧交给负子树（无负子树时丢弃负侧），返回保留下来的多边形。
     * @param polygons 待裁剪的多边形数组。
     * @returns 裁剪后保留的多边形数组（正侧在前、负侧在后）。
     */
    public clipPolygons(polygons: DaeCsgPolygon[]): DaeCsgPolygon[] {
        if (!this.plane) return polygons.slice();
        let front: DaeCsgPolygon[] = [];
        let back: DaeCsgPolygon[] = [];
        for (const polygon of polygons) {
            csgSplitPolygon(this.plane, polygon, front, back, front, back);
        }
        if (this.front) front = this.front.clipPolygons(front);
        if (this.back) back = this.back.clipPolygons(back);
        else back = [];
        return front.concat(back);
    }

    /**
     * 用 `bsp` 实体的边界裁剪本树：对本节点多边形调用 `bsp.clipPolygons`，然后递归裁剪正、负子树。
     * @param bsp 充当裁剪体的 BSP 根节点。
     */
    public clipTo(bsp: DaeCsgNode): void {
        this.polygons = bsp.clipPolygons(this.polygons);
        if (this.front) this.front.clipTo(bsp);
        if (this.back) this.back.clipTo(bsp);
    }

    /**
     * 收集本节点与全部子树中的多边形（本节点在前，随后正子树、负子树）。
     * @returns 整棵树的多边形数组。
     */
    public allPolygons(): DaeCsgPolygon[] {
        const result = this.polygons.slice();
        if (this.front) result.push(...this.front.allPolygons());
        if (this.back) result.push(...this.back.allPolygons());
        return result;
    }

    /**
     * 把多边形插入 BSP 树：首次插入时取第一个多边形的平面作为节点平面，其余多边形按共面/正/负分类，正、负部分交给对应子树（不存在时新建并递归构建）。
     * @param polygons 待插入的多边形数组。
     */
    public build(polygons: DaeCsgPolygon[]): void {
        if (polygons.length === 0) return;
        if (!this.plane) {
            this.plane = {
                normal: [...polygons[0].plane.normal] as [number, number, number],
                w: polygons[0].plane.w
            };
        }
        const front: DaeCsgPolygon[] = [], back: DaeCsgPolygon[] = [];
        for (const polygon of polygons) {
            csgSplitPolygon(this.plane, polygon, this.polygons, this.polygons, front, back);
        }
        if (front.length > 0) {
            if (!this.front) this.front = new DaeCsgNode();
            this.front.build(front);
        }
        if (back.length > 0) {
            if (!this.back) this.back = new DaeCsgNode();
            this.back.build(back);
        }
    }
}

/**
 * 求两个 CSG 实体的并集并返回新树（先 `clone` 两个输入，不修改原树）：双向裁剪掉相互重叠的部分后合并剩余多边形。
 * @param a 第一个实体的 BSP 根节点。
 * @param b 第二个实体的 BSP 根节点。
 * @returns 并集结果的 BSP 根节点。
 */
function csgUnion(a: DaeCsgNode, b: DaeCsgNode): DaeCsgNode {
    const A = a.clone(), B = b.clone();
    A.clipTo(B);
    B.clipTo(A);
    B.invert();
    B.clipTo(A);
    B.invert();
    A.build(B.allPolygons());
    return A;
}

/**
 * 求两个 CSG 实体的交集并返回新树（`clone` 后通过反转与双向裁剪保留公共部分，输入保持不变）。
 * @param a 第一个实体的 BSP 根节点。
 * @param b 第二个实体的 BSP 根节点。
 * @returns 交集结果的 BSP 根节点。
 */
function csgIntersect(a: DaeCsgNode, b: DaeCsgNode): DaeCsgNode {
    const A = a.clone(), B = b.clone();
    A.invert();
    B.clipTo(A);
    B.invert();
    A.clipTo(B);
    B.clipTo(A);
    A.build(B.allPolygons());
    A.invert();
    return A;
}

/**
 * 求差集 `a - b` 并返回新树（`clone` 后反转 `a`、双向裁剪并重新合并，输入保持不变）。
 * @param a 被减去方的 BSP 根节点。
 * @param b 减去方的 BSP 根节点。
 * @returns 差集结果的 BSP 根节点。
 */
function csgSubtract(a: DaeCsgNode, b: DaeCsgNode): DaeCsgNode {
    const A = a.clone(), B = b.clone();
    A.invert();
    A.clipTo(B);
    B.clipTo(A);
    B.invert();
    B.clipTo(A);
    B.invert();
    A.build(B.allPolygons());
    A.invert();
    return A;
}

/**
 * 把网格转成 CSG 多边形：遍历 `mesh.faces`，可选先用行向量 4x4 矩阵变换顶点；三角形直接生成，超过三个顶点的面以首顶点扇形拆成三角形，退化三角形跳过。
 * @param mesh 源网格，读取 `vertices`（4 分量步长）与 `faces`。
 * @param matrix 可选的行主序 4x4 仿射矩阵（平移位于 12~14 号元素）；缺省时使用原始坐标。
 * @returns 转换得到的 CSG 多边形数组。
 */
function meshToCsgPolygons(mesh: Mesh, matrix?: Float32Array): DaeCsgPolygon[] {
    const polygons: DaeCsgPolygon[] = [];
    const transform =
        /**
         * 按可选的行向量 4x4 矩阵对顶点做仿射变换；未提供矩阵时原样返回坐标。
         * @param x x 坐标。
         * @param y y 坐标。
         * @param z z 坐标。
         * @returns 变换后的 `[x, y, z]`。
         */
        (x: number, y: number, z: number): [number, number, number] => {
        if (!matrix) return [x, y, z];
        return [
            x * matrix[0] + y * matrix[4] + z * matrix[8] + matrix[12],
            x * matrix[1] + y * matrix[5] + z * matrix[9] + matrix[13],
            x * matrix[2] + y * matrix[6] + z * matrix[10] + matrix[14]
        ];
    };
    for (const face of mesh.faces) {
        const indices = Array.from(face.vertexIndices);
        const vertices: Array<[number, number, number]> = [];
        for (const index of indices) {
            const o = index * 4;
            vertices.push(transform(mesh.vertices[o], mesh.vertices[o + 1], mesh.vertices[o + 2]));
        }
        if (vertices.length === 3) {
            const plane = csgPlaneFromPoints(vertices[0], vertices[1], vertices[2]);
            if (plane) polygons.push({ vertices, plane });
        } else if (vertices.length > 3) {
            for (let i = 1; i + 1 < vertices.length; i++) {
                const tri: Array<[number, number, number]> = [vertices[0], vertices[i], vertices[i + 1]];
                const plane = csgPlaneFromPoints(tri[0], tri[1], tri[2]);
                if (plane) polygons.push({ vertices: tri, plane });
            }
        }
    }
    return polygons;
}

/**
 * 把 CSG 多边形导出为三角网格：为每个顶点写入位置与所属平面法线，并以扇形（`0`、`i`、`i+1`）三角化每个多边形。
 * @param polygons 待导出的 CSG 多边形数组。
 * @param name 产出网格名称。
 * @returns `GeometryType.Mesh` 类型的网格。
 */
function csgPolygonsToMesh(polygons: DaeCsgPolygon[], name: string): Mesh {
    const builder = new MeshBuilder();
    for (const polygon of polygons) {
        const normal = polygon.plane.normal;
        const indices: number[] = [];
        const normalIndices: number[] = [];
        for (const vertex of polygon.vertices) {
            indices.push(builder.addVertex(vertex[0], vertex[1], vertex[2], 1));
            normalIndices.push(builder.addNormal(normal[0], normal[1], normal[2]));
        }
        for (let i = 1; i + 1 < indices.length; i++) {
            builder.addFace([indices[0], indices[i], indices[i + 1]], {
                normals: [normalIndices[0], normalIndices[i], normalIndices[i + 1]]
            });
        }
    }
    return builder.build(name, GeometryType.Mesh);
}

/**
 * 按中心与轴对齐尺寸构造长方体网格：8 个角点与 6 个四边形面，绕序朝外。
 * @param size 三轴完整边长 `[sx, sy, sz]`。
 * @param center 长方体中心 `[cx, cy, cz]`。
 * @param name 输出网格名称。
 * @returns 长方体网格。
 */
function buildBoxMesh(size: [number, number, number], center: [number, number, number], name: string): Mesh {
    const [sx, sy, sz] = size;
    const [cx, cy, cz] = center;
    const x0 = cx - sx / 2, x1 = cx + sx / 2;
    const y0 = cy - sy / 2, y1 = cy + sy / 2;
    const z0 = cz - sz / 2, z1 = cz + sz / 2;
    const builder = new MeshBuilder();
    const v =
        /**
         * 向 `MeshBuilder` 加入齐次坐标 `w = 1` 的顶点并返回其索引。
         * @param x x 坐标。
         * @param y y 坐标。
         * @param z z 坐标。
         * @returns 新加入顶点的索引。
         */
        (x: number, y: number, z: number): number => builder.addVertex(x, y, z, 1);
    const corners = [
        v(x0, y0, z0), v(x1, y0, z0), v(x1, y1, z0), v(x0, y1, z0),
        v(x0, y0, z1), v(x1, y0, z1), v(x1, y1, z1), v(x0, y1, z1)
    ];
    const faces = [
        [0, 3, 2, 1], // -z
        [4, 5, 6, 7], // +z
        [0, 1, 5, 4], // -y
        [3, 7, 6, 2], // +y
        [0, 4, 7, 3], // -x
        [1, 2, 6, 5]  // +x
    ];
    for (const face of faces) {
        builder.addFace(face.map(i => corners[i]));
    }
    return builder.build(name, GeometryType.Mesh);
}

/**
 * 构造以 `center` 为球心的经纬球网格：`rings` 条纬度环乘以 `segments` 个经度段，两极不生成退化三角形。
 * @param radius 球半径。
 * @param center 球心坐标。
 * @param segments 经度方向分段数。
 * @param rings 纬度方向环数（南极到北极的分段数）。
 * @param name 输出网格名称。
 * @returns 球体网格。
 */
function buildSphereMesh(
    radius: number,
    center: [number, number, number],
    segments: number,
    rings: number,
    name: string
): Mesh {
    const builder = new MeshBuilder();
    const grid: number[][] = [];
    for (let j = 0; j <= rings; j++) {
        const lat = -Math.PI / 2 + Math.PI * (j / rings);
        const cy = Math.sin(lat), cr = Math.cos(lat);
        const row: number[] = [];
        for (let i = 0; i <= segments; i++) {
            const lon = (2 * Math.PI * i) / segments;
            row.push(builder.addVertex(
                center[0] + radius * cr * Math.cos(lon),
                center[1] + radius * cy,
                center[2] + radius * cr * Math.sin(lon),
                1
            ));
        }
        grid.push(row);
    }
    for (let j = 0; j < rings; j++) {
        for (let i = 0; i < segments; i++) {
            const a = grid[j][i], b = grid[j + 1][i], c = grid[j + 1][i + 1], d = grid[j][i + 1];
            if (j > 0) builder.addFace([a, b, d]);
            if (j < rings - 1) builder.addFace([b, c, d]);
        }
    }
    return builder.build(name, GeometryType.Mesh);
}

/**
 * 沿 `axis` 构造带上下封盖的圆柱网格：在垂直于轴的基底上按 `segments` 生成两圈顶点，以 `center` 为中心、`height` 为总高，并用扇形补齐两端盖。
 * @param radius 圆柱半径。
 * @param height 沿柱轴的总高度。
 * @param center 圆柱几何中心。
 * @param axis 柱轴方向向量，函数内部会先归一化。
 * @param segments 圆周分段数。
 * @param name 输出网格名称。
 * @returns 圆柱网格。
 */
function buildCylinderMesh(
    radius: number,
    height: number,
    center: [number, number, number],
    axis: [number, number, number],
    segments: number,
    name: string
): Mesh {
    const axisLength = Math.hypot(axis[0], axis[1], axis[2]) || 1;
    const ax: [number, number, number] = [axis[0] / axisLength, axis[1] / axisLength, axis[2] / axisLength];
    const ref: [number, number, number] = Math.abs(ax[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
    let ux = ref[1] * ax[2] - ref[2] * ax[1];
    let uy = ref[2] * ax[0] - ref[0] * ax[2];
    let uz = ref[0] * ax[1] - ref[1] * ax[0];
    const uLen = Math.hypot(ux, uy, uz) || 1;
    ux /= uLen; uy /= uLen; uz /= uLen;
    const vx = ax[1] * uz - ax[2] * uy;
    const vy = ax[2] * ux - ax[0] * uz;
    const vz = ax[0] * uy - ax[1] * ux;
    const builder = new MeshBuilder();
    const bottom: number[] = [], top: number[] = [];
    const h2 = height / 2;
    for (let i = 0; i < segments; i++) {
        const angle = (2 * Math.PI * i) / segments;
        const cs = Math.cos(angle) * radius, sn = Math.sin(angle) * radius;
        const ox = ux * cs + vx * sn, oy = uy * cs + vy * sn, oz = uz * cs + vz * sn;
        bottom.push(builder.addVertex(
            center[0] + ox - ax[0] * h2,
            center[1] + oy - ax[1] * h2,
            center[2] + oz - ax[2] * h2,
            1
        ));
        top.push(builder.addVertex(
            center[0] + ox + ax[0] * h2,
            center[1] + oy + ax[1] * h2,
            center[2] + oz + ax[2] * h2,
            1
        ));
    }
    const bottomCenter = builder.addVertex(center[0] - ax[0] * h2, center[1] - ax[1] * h2, center[2] - ax[2] * h2, 1);
    const topCenter = builder.addVertex(center[0] + ax[0] * h2, center[1] + ax[1] * h2, center[2] + ax[2] * h2, 1);
    for (let i = 0; i < segments; i++) {
        const j = (i + 1) % segments;
        builder.addFace([bottom[i], bottom[j], top[j], top[i]]);
        builder.addFace([bottomCenter, bottom[j], bottom[i]]);
        builder.addFace([topCenter, top[i], top[j]]);
    }
    return builder.build(name, GeometryType.Mesh);
}

/**
 * 依次从属性名列表与子元素名列表读取浮点三元组：只有一个数时三轴取同值，至少三个数时取前三个；都未命中或文本为空时返回 undefined。
 * @param element 待读取的 CSG 元素（如 box、sphere、cylinder）。
 * @param attrNames 按优先级依次尝试的属性名列表。
 * @param childNames 属性缺失时依次尝试的子元素名列表。
 * @param context 解析定位上下文，用于数值解析报错。
 * @returns `[x, y, z]`，或全部缺失时的 `undefined`。
 */
function parseCsgFloatTriple(element: XmlElement, attrNames: string[], childNames: string[], context: string): [number, number, number] | undefined {
    for (const name of attrNames) {
        const raw = attr(element, name);
        if (raw !== undefined && raw.trim().length > 0) {
            const values = parseFloatNumbers(raw, `${context}@${name}`);
            if (values.length === 1) return [values[0], values[0], values[0]];
            if (values.length >= 3) return [values[0], values[1], values[2]];
        }
    }
    for (const name of childNames) {
        const el = child(element, name);
        if (el) {
            const values = parseFloatNumbers(getXmlText(el), `${context}/${name}`);
            if (values.length === 1) return [values[0], values[0], values[0]];
            if (values.length >= 3) return [values[0], values[1], values[2]];
        }
    }
    return undefined;
}

/**
 * 把扩展 CSG 几何体解析为几何模板：识别根操作（union/intersection/subtract 及其别名）与操作数（子元素、属性引用或 geometry 引用），将操作数转为网格后执行布尔运算；`active` 用于检出引用环。
 * @param csgEl CSG 根元素（`<csg>`、`<solid>`、`<union>` 等）。
 * @param geometryEl 外层 `<geometry>` 元素，用于提取 extras 和写 `daeGeometryId`。
 * @param id 几何体 id，写入模板与 `daeGeometryId`。
 * @param name 几何体名称，用作网格名前缀。
 * @param idIndex 文档范围的 id 索引，供解析操作数引用。
 * @param context 解析上下文，用于登记几何与警告。
 * @param active 当前递归路径上已进入的 geometry id 集合，用于检测 CSG 引用循环。
 * @returns 转换出的几何模板；无有效网格时为 null。
 */
function parseCsgGeometryBody(
    csgEl: XmlElement,
    geometryEl: XmlElement,
    id: string,
    name: string,
    idIndex: Map<string, XmlElement>,
    context: ParseContext,
    active: Set<string> = new Set()
): GeometryTemplate | null {
    const baseContext = `geometry #${id}/${csgEl.localName}`;
    if (active.has(id)) fail(baseContext, `CSG 引用形成循环：${[...active, id].join(" -> ")}。`);
    active.add(id);
    try {
        const meshFromCsgElement =
            /**
             * 把单个 CSG 操作数元素转成网格：支持 `<mesh>`/图元集合、`box`/`cube`、`sphere`、`cylinder`/`capsule` 与 `ref`/`url` 引用；有多个非变换子元素时按隐式并集求值，无法识别时返回 null。
             * @param el 待转换的操作数元素。
             * @param label 用于网格名称与 id 后缀的标签。
             * @returns 转换得到的网格，或 null。
             */
            (el: XmlElement, label: string): Mesh | null => {
            const tag = el.localName.toLowerCase();
            if (tag === "mesh" || PRIMITIVE_TYPES.has(tag) || (el.children.some(c => PRIMITIVE_TYPES.has(c.localName)) && el.children.some(c => c.localName === "vertices"))) {
                const bodyEl = tag === "mesh" ? el : el;
                const template = buildMeshTemplateFromBody(bodyEl, `${id}:${label}`, `${name}_${label}`, idIndex, context, `${baseContext}/${label}/`);
                return template.mesh;
            }
            if (tag === "box" || tag === "cube") {
                const center = parseCsgFloatTriple(el, ["center", "position"], ["center", "position"], `${baseContext}/${label}`) ?? [0, 0, 0];
                let size = parseCsgFloatTriple(el, ["size", "extents", "dimensions"], ["size", "extents", "dimensions"], `${baseContext}/${label}`);
                if (!size) {
                    const min = parseCsgFloatTriple(el, ["min"], ["min"], `${baseContext}/${label}`);
                    const max = parseCsgFloatTriple(el, ["max"], ["max"], `${baseContext}/${label}`);
                    if (min && max) {
                        size = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
                        center[0] = (min[0] + max[0]) / 2;
                        center[1] = (min[1] + max[1]) / 2;
                        center[2] = (min[2] + max[2]) / 2;
                    }
                }
                const half = parseCsgFloatTriple(el, ["half_extents", "halfExtents"], ["half_extents"], `${baseContext}/${label}`);
                if (!size && half) size = [half[0] * 2, half[1] * 2, half[2] * 2];
                if (!size) size = [1, 1, 1];
                return buildBoxMesh(size, center, `${name}_${label}`);
            }
            if (tag === "sphere") {
                const center = parseCsgFloatTriple(el, ["center", "position"], ["center"], `${baseContext}/${label}`) ?? [0, 0, 0];
                const radiusRaw = attr(el, "radius");
                const radius = radiusRaw !== undefined ? parseFloatText(radiusRaw, `${baseContext}/${label}@radius`) : 1;
                const segments = parseOptionalUIntAttr(el, "segments", 16, `${baseContext}/${label}`);
                const rings = parseOptionalUIntAttr(el, "rings", Math.max(4, Math.round(segments / 2)), `${baseContext}/${label}`);
                return buildSphereMesh(radius, center, Math.max(3, segments), Math.max(2, rings), `${name}_${label}`);
            }
            if (tag === "cylinder" || tag === "capsule") {
                const center = parseCsgFloatTriple(el, ["center", "position"], ["center"], `${baseContext}/${label}`) ?? [0, 0, 0];
                const radiusRaw = attr(el, "radius");
                const heightRaw = attr(el, "height") ?? attr(el, "length");
                const radius = radiusRaw !== undefined ? parseFloatText(radiusRaw, `${baseContext}/${label}@radius`) : 1;
                const height = heightRaw !== undefined ? parseFloatText(heightRaw, `${baseContext}/${label}@height`) : 1;
                const axis = parseCsgFloatTriple(el, ["axis", "direction"], ["axis"], `${baseContext}/${label}`) ?? [0, 1, 0];
                const segments = Math.max(3, parseOptionalUIntAttr(el, "segments", 16, `${baseContext}/${label}`));
                return buildCylinderMesh(radius, height, center, axis, segments, `${name}_${label}`);
            }
            if (["ref", "reference", "geometry", "instance_geometry", "operand", "use"].includes(tag)) {
                const refText = attr(el, "url") ?? attr(el, "ref") ?? attr(el, "geometry") ?? getXmlText(el).trim();
                const refId = stripIdRef(refText);
                if (!refId) return null;
                let template = context.geometries.get(refId);
                if (!template) {
                    const refEl = idIndex.get(refId);
                    if (refEl && refEl.localName === "geometry") {
                        const parsed = parseGeometryElement(refEl, idIndex, context, `${id}:ref-${refId}`);
                        if (parsed) {
                            context.geometries.set(parsed.id, parsed);
                            template = parsed;
                        }
                    }
                }
                return template ? cloneTemplateMesh(template.mesh, `${name}_${refId}`) : null;
            }
            // 带子操作的元素（例如 <a><box/><sphere/></a>）作为隐式 union 处理。
            const operands = el.children.filter(c => !["extra", "asset", "matrix", "translate", "rotate", "scale"].includes(c.localName));
            if (operands.length >= 2) {
                return evaluateCsgOperation("union", operands, `${label}`, new Set(active));
            }
            if (operands.length === 1) return meshFromCsgElement(operands[0], label);
            return null;
        };

        const applyOperandTransform =
            /**
             * 把操作数元素上的变换（`matrix`/`translate`/`rotate`/`scale`/`lookat`/`skew`）解析为局部矩阵并就地烘焙到网格；无变换时直接返回，解析失败时记告警并保留网格原状。
             * @param operandEl 操作数 XML 元素。
             * @param mesh 已求值的操作数网格（可能被就地变换）。
             * @returns 同一个（或原样的）网格对象。
             */
            (operandEl: XmlElement, mesh: Mesh): Mesh => {
            const hasTransform = operandEl.children.some(c =>
                ["matrix", "translate", "rotate", "scale", "lookat", "skew"].includes(c.localName)
            );
            if (!hasTransform) return mesh;
            try {
                const items = parseNodeTransformItems(operandEl, `${baseContext}/operand`);
                const local = computeLocalMatrixFromItems(items, `${baseContext}/operand`);
                if (!isIdentityMat4(local, 1e-9)) applyWorldTransform(mesh, local);
            } catch (error) {
                context.addWarning(`${baseContext}: CSG 操作数变换解析失败：${error instanceof Error ? error.message : String(error)}`);
            }
            return mesh;
        };

        /**
         * 递归求值单个 CSG 操作数：对 union/intersection/subtract/difference/merge 或 `<csg>`/`<boolean>`/`<solid>` 按标签或 `operation` 属性确定运算，求值后应用该元素的变换；没有显式运算时按单个图元解析，普通图元也直接转网格。
         * @param operandEl 当前操作数元素。
         * @param label 用于命名与定位的标签。
         * @param activeIds 当前递归路径的 geometry id 集合，传递以检测循环。
         * @returns 求值得到的网格，或 null。
         */
        function evaluateOperand(operandEl: XmlElement, label: string, activeIds: Set<string>): Mesh | null {
            const tag = operandEl.localName.toLowerCase();
            if (["union", "intersection", "subtract", "difference", "merge"].includes(tag)) {
                const op = tag === "subtract" || tag === "difference" ? "subtract" : tag === "intersection" ? "intersect" : "union";
                const children = operandEl.children.filter(c => !["extra", "asset"].includes(c.localName));
                const result = evaluateCsgOperation(op, children, label, activeIds);
                return result ? applyOperandTransform(operandEl, result) : null;
            }
            if (tag === "csg" || tag === "boolean" || tag === "solid" || tag === "csg_node") {
                const opName = (attr(operandEl, "operation") ?? attr(operandEl, "op") ?? attr(operandEl, "type") ?? "").toLowerCase();
                const op = /inter/.test(opName) ? "intersect" : /(diff|sub)/.test(opName) ? "subtract" : "union";
                const children = operandEl.children.filter(c => !["extra", "asset"].includes(c.localName));
                if (children.length === 0) {
                    // <csg> 也可能直接包裹 <mesh>/<box> 等单个图元，由 meshFromCsgElement 处理；这里仅当存在操作数子元素时求值。
                    const single = meshFromCsgElement(operandEl, label);
                    return single ? applyOperandTransform(operandEl, single) : null;
                }
                const hasExplicitOp = /(union|inter|diff|sub)/.test(opName);
                if (hasExplicitOp || children.some(c => /union|intersect|subtract|difference|merge/.test(c.localName.toLowerCase()))) {
                    const result = evaluateCsgOperation(op, children, label, activeIds);
                    return result ? applyOperandTransform(operandEl, result) : null;
                }
                const single = meshFromCsgElement(operandEl, label);
                return single ? applyOperandTransform(operandEl, single) : null;
            }
            const mesh = meshFromCsgElement(operandEl, label);
            return mesh ? applyOperandTransform(operandEl, mesh) : null;
        }

        /**
         * 按 `op` 对各操作数网格做左折叠布尔运算：逐个解析操作数（跳过 extra/asset/变换元素，`url`/`ref` 属性自动当作引用操作数），转成 `DaeCsgNode` 后依次执行并、交或差，最后导回单个网格。
         * @param op 运算类型：`union`、`intersect` 或 `subtract`。
         * @param operandEls 参与运算的操作数元素（按顺序左折叠）。
         * @param label 本层运算的标签，用于命名子操作数。
         * @param activeIds 当前递归路径的 geometry id 集合，传给下一级求值。
         * @returns 结果网格；没有任何有效操作数时为 null。
         */
        function evaluateCsgOperation(op: string, operandEls: XmlElement[], label: string, activeIds: Set<string>): Mesh | null {
            const meshes: Mesh[] = [];
            for (let index = 0; index < operandEls.length; index++) {
                const operand = operandEls[index];
                const tag = operand.localName.toLowerCase();
                if (["extra", "asset", "matrix", "translate", "rotate", "scale"].includes(tag)) continue;
                // 属性的引用形式：<union a="#g1" b="#g2"/> 或 operand/left/right
                const refAttr = attr(operand, "url") ?? attr(operand, "ref");
                if (refAttr) {
                    const synthetic: XmlElement = {
                        ...operand,
                        children: operand.children,
                        localName: "ref",
                        name: "ref"
                    };
                    const mesh = evaluateOperand(synthetic, `${label}_${index}`, activeIds);
                    if (mesh) meshes.push(mesh);
                    continue;
                }
                const mesh = evaluateOperand(operand, `${label}_${index}`, activeIds);
                if (mesh) meshes.push(mesh);
                else context.addWarning(`${baseContext}: CSG 操作数 <${operand.localName}> 无法转换为网格，已忽略。`);
            }
            if (meshes.length === 0) return null;
            if (meshes.length === 1) return meshes[0];
            let node = new DaeCsgNode(meshToCsgPolygons(meshes[0]));
            for (let i = 1; i < meshes.length; i++) {
                const rhs = new DaeCsgNode(meshToCsgPolygons(meshes[i]));
                if (op === "union") node = csgUnion(node, rhs);
                else if (op === "intersect") node = csgIntersect(node, rhs);
                else node = csgSubtract(node, rhs);
            }
            return csgPolygonsToMesh(node.allPolygons(), `${name}_csg`);
        }

        // 根元素可能是 <csg>/<solid>/<union>/<intersection>/<difference>/<boolean>。
        const rootTag = csgEl.localName.toLowerCase();
        let rootOp = (attr(csgEl, "operation") ?? attr(csgEl, "op") ?? attr(csgEl, "type") ?? "").toLowerCase();
        if (/inter/.test(rootOp)) rootOp = "intersect";
        else if (/(diff|sub)/.test(rootOp)) rootOp = "subtract";
        else if (/union|merge/.test(rootOp)) rootOp = "union";
        const rootKind = ["union", "intersection", "subtract", "difference", "merge"].includes(rootTag)
            ? (rootTag === "intersection" ? "intersect" : (rootTag === "subtract" || rootTag === "difference") ? "subtract" : "union")
            : (rootOp || "union");
        let mesh: Mesh | null = null;
        const children = csgEl.children.filter(c => !["extra", "asset", "matrix", "translate", "rotate", "scale"].includes(c.localName));
        if (children.length > 0 && ["union", "intersect", "subtract"].includes(rootKind)
            && (["union", "intersection", "subtract", "difference", "merge", "csg", "boolean", "solid"].includes(rootTag)
                || children.some(c => ["union", "intersection", "subtract", "difference", "merge"].includes(c.localName.toLowerCase())))) {
            // 属性形式的操作数引用（<csg operation="union" a="#g1" b="#g2"/>）
            const attrOperands: XmlElement[] = [];
            for (const key of ["a", "b", "left", "right", "operand", "geometry", "url", "ref"]) {
                const raw = attr(csgEl, key);
                if (raw && raw.trim().length > 0) {
                    attrOperands.push({
                        name: "ref",
                        localName: "ref",
                        attributes: { url: raw },
                        children: [],
                        text: ""
                    });
                }
            }
            let evaluated: Mesh | null;
            if (attrOperands.length >= 2) {
                evaluated = evaluateCsgOperation(rootKind, attrOperands, "root", active);
            } else if (children.length === 1 && !["union", "intersection", "subtract", "difference", "merge"].includes(children[0].localName.toLowerCase())
                && !/(union|inter|diff|sub)/.test(rootOp)) {
                evaluated = evaluateOperand(children[0], "root", active);
            } else {
                evaluated = evaluateCsgOperation(rootKind, children, "root", active);
            }
            mesh = evaluated;
        } else if (children.length > 0) {
            mesh = evaluateCsgOperation(rootKind, children, "root", active);
        } else {
            mesh = meshFromCsgElement(csgEl, "root");
        }
        if (!mesh) return null;
        (mesh as any).daeGeometryId = id;
        (mesh as any).daeExtras = extractExtras(geometryEl) ?? extractExtras(csgEl);
        (mesh as any).csgInfo = { operation: rootKind };
        const vertexCount = mesh.vertices.length / 4;
        const basePositions = new Float64Array(vertexCount * 3);
        for (let i = 0; i < vertexCount; i++) {
            basePositions[i * 3] = mesh.vertices[i * 4];
            basePositions[i * 3 + 1] = mesh.vertices[i * 4 + 1];
            basePositions[i * 3 + 2] = mesh.vertices[i * 4 + 2];
        }
        const rawToOutputVertex = new Int32Array(vertexCount);
        const outputToRawVertex = new Int32Array(vertexCount);
        for (let i = 0; i < vertexCount; i++) { rawToOutputVertex[i] = i; outputToRawVertex[i] = i; }
        return {
            id,
            name,
            mesh,
            rawVertexCount: vertexCount,
            basePositions,
            rawToOutputVertex,
            outputToRawVertex,
            extras: (mesh as any).daeExtras
        };
    } finally {
        active.delete(id);
    }
}

/**
 * 对三维多边形做三角化：用 Newell 法向选择投影平面（绝对值最大的坐标分量），投影后用 `earcut` 求三角剖分并返回原顶点下标三元组。
 * @param points 多边形顶点坐标（按环绕顺序）。
 * @returns 三角形下标数组，每三个一组。
 */
function triangulatePolygon3D(points: Array<[number, number, number]>): number[][] {
    if (points.length < 3) return [];
    if (points.length === 3) return [[0, 1, 2]];
    // 投影到 Newell 法向绝对值最大的坐标平面。
    let nx = 0, ny = 0, nz = 0;
    for (let i = 0; i < points.length; i++) {
        const a = points[i], b = points[(i + 1) % points.length];
        nx += (a[1] - b[1]) * (a[2] + b[2]);
        ny += (a[2] - b[2]) * (a[0] + b[0]);
        nz += (a[0] - b[0]) * (a[1] + b[1]);
    }
    const ax = Math.abs(nx), ay = Math.abs(ny), az = Math.abs(nz);
    const flat: number[] = [];
    for (const p of points) {
        if (ax >= ay && ax >= az) flat.push(p[1], p[2]);
        else if (ay >= ax && ay >= az) flat.push(p[0], p[2]);
        else flat.push(p[0], p[1]);
    }
    const tri = earcut(flat, undefined, 2);
    const result: number[][] = [];
    for (let i = 0; i + 2 < tri.length; i += 3) result.push([tri[i], tri[i + 1], tri[i + 2]]);
    return result;
}

/**
 * 解析扩展 B-rep 几何体：先处理内嵌 `<mesh>` 或图元加 vertices 的结构，否则收集点集（points/positions/source）与全部 face/polygon/facet/loop，按索引或内联坐标取点，经 `triangulatePolygon3D` 三角化后生成几何模板；没有生成任何面时返回 null。
 * @param brepEl B-rep 体元素（`<brep>`、`<shell_based_surface_model>` 等）。
 * @param geometryEl 外层 `<geometry>` 元素，用于提取 extras。
 * @param id 几何体 id。
 * @param name 几何体名称，用作产出网格名。
 * @param idIndex 文档范围的 id 索引，供内嵌 mesh 解析。
 * @param context 解析上下文。
 * @returns 几何模板；没有有效面时返回 null。
 */
function parseBrepGeometryBody(
    brepEl: XmlElement,
    geometryEl: XmlElement,
    id: string,
    name: string,
    idIndex: Map<string, XmlElement>,
    context: ParseContext
): GeometryTemplate | null {
    const baseContext = `geometry #${id}/${brepEl.localName}`;
    // 1) 直接包含 mesh 结构（triangles/polylist 或 <mesh> 子元素）
    const nestedMesh = child(brepEl, "mesh");
    if (nestedMesh) {
        const template = buildMeshTemplateFromBody(nestedMesh, id, name, idIndex, context, `${baseContext}/mesh/`, extractExtras(geometryEl));
        return template;
    }
    if (brepEl.children.some(c => PRIMITIVE_TYPES.has(c.localName)) && brepEl.children.some(c => c.localName === "vertices")) {
        return buildMeshTemplateFromBody(brepEl, id, name, idIndex, context, `${baseContext}/`, extractExtras(geometryEl));
    }

    // 2) 解析 points/vertices 与 face/polygon/loop 结构
    const pointSets: Array<{
        /**
         * 从该 source/positions 元素读出的三维点列表（按每三个浮点数一组切分）。
         */
        points: Array<[number, number, number]>;
        /**
         * 该点集元素的 `id` 属性，供面或 facet 的 `source` 引用匹配；无 id 时省略。
         */
        id?: string;
    }> = [];
    const readFloatSourcePoints =
        /**
         * 读取元素中的浮点数组并组装为三维点：优先 `<float_array>`/`<array>` 子元素，否则依次尝试 positions/coordinates/point 类子元素或元素自身文本。
         * @param el 点集所在的 source、positions、points 或 vertices 元素。
         * @returns 解析出的 `[x, y, z]` 数组。
         */
        (el: XmlElement): Array<[number, number, number]> => {
        const values: number[] = [];
        const arrayEl = el.children.find(c => c.localName === "float_array" || c.localName === "array");
        if (arrayEl) {
            const text = getXmlText(arrayEl).trim();
            if (text) values.push(...parseSplineFloatList(text, `${baseContext}/${el.localName}`));
            else values.push(...parseSplineFloatList(getXmlText(el), `${baseContext}/${el.localName}`));
        } else {
            // 可能直接子元素里是 <positions>/<coordinates>/<point>
            for (const nested of el.children) {
                if (/position|coord|point|xyz/i.test(nested.localName)) {
                    const text = getXmlText(nested).trim();
                    if (text) values.push(...parseSplineFloatList(text, `${baseContext}/${nested.localName}`));
                }
            }
            if (values.length === 0) {
                const text = getXmlText(el).trim();
                if (text) values.push(...parseSplineFloatList(text, `${baseContext}/${el.localName}`));
            }
        }
        const pts: Array<[number, number, number]> = [];
        for (let i = 0; i + 2 < values.length; i += 3) pts.push([values[i], values[i + 1], values[i + 2]]);
        return pts;
    };
    for (const sourceEl of brepEl.children.filter(c => c.localName === "source" || c.localName === "positions" || c.localName === "vertices" || c.localName === "points")) {
        const points = readFloatSourcePoints(sourceEl);
        if (points.length > 0) pointSets.push({ points, ...(attr(sourceEl, "id") ? { id: attr(sourceEl, "id") } : {}) });
    }
    // 若 points 在更深层，搜索 <positions>/<points>/<coordinates> 且内容为数字三元组。
    if (pointSets.length === 0) {
        const stack: XmlElement[] = [...brepEl.children].reverse();
        while (stack.length > 0 && pointSets.length === 0) {
            const el = stack.pop()!;
            if (/^(positions|points|coordinates|vertices)$/i.test(el.localName) && el.children.length === 0) {
                const text = getXmlText(el).trim();
                if (text.length > 0 && /^[\s0-9eE+\-.,]+$/.test(text)) {
                    const vals = parseSplineFloatList(text, `${baseContext}/${el.localName}`);
                    const pts: Array<[number, number, number]> = [];
                    for (let i = 0; i + 2 < vals.length; i += 3) pts.push([vals[i], vals[i + 1], vals[i + 2]]);
                    if (pts.length > 0) pointSets.push({ points: pts, ...(attr(el, "id") ? { id: attr(el, "id") } : {}) });
                }
            }
            for (let i = el.children.length - 1; i >= 0; i--) stack.push(el.children[i]);
        }
    }
    const defaultPoints = pointSets[0]?.points ?? [];
    const faceEls: XmlElement[] = [];
    const faceStack: XmlElement[] = [...brepEl.children].reverse();
    while (faceStack.length > 0) {
        const el = faceStack.pop()!;
        const lowerTag = el.localName.toLowerCase();
        if (["face", "polygon", "facet", "loop"].includes(lowerTag)) {
            faceEls.push(el);
            continue;
        }
        if (!["source", "positions", "points", "vertices", "coordinates", "extra"].includes(lowerTag)) {
            for (let i = el.children.length - 1; i >= 0; i--) faceStack.push(el.children[i]);
        }
    }
    const builder = new MeshBuilder();
    const pointIndexCache = new Map<string, number>();
    const addPointVertex =
        /**
         * 按坐标字符串缓存并复用顶点：同一坐标只在 builder 中添加一次，返回已有或新建的顶点索引。
         * @param p 顶点坐标 `[x, y, z]`。
         * @returns 该坐标对应的顶点索引。
         */
        (p: [number, number, number]): number => {
        const key = `${p[0]},${p[1]},${p[2]}`;
        const cached = pointIndexCache.get(key);
        if (cached !== undefined) return cached;
        const index = builder.addVertex(p[0], p[1], p[2], 1);
        pointIndexCache.set(key, index);
        return index;
    };
    let faceCount = 0;
    for (const faceEl of faceEls) {
        const faceTag = faceEl.localName.toLowerCase();
        let polygonPoints: Array<[number, number, number]> = [];
        let sourcePoints = defaultPoints;
        const sourceRef = attr(faceEl, "source") ?? (() => {
            const inputEl = children(faceEl, "input").find(i => (attr(i, "semantic") ?? "").toUpperCase() === "POSITION");
            return inputEl ? attr(inputEl, "source") : undefined;
        })();
        if (sourceRef) {
            const refId = stripIdRef(sourceRef);
            const matched = pointSets.find(set => set.id === refId);
            if (matched) sourcePoints = matched.points;
        }
        const indexTexts: string[] = [];
        const inlinePointTokens: number[] = [];
        const collectFaceData =
            /**
             * 递归收集面元素内的几何数据：`p`/`indices`/`index`/`v`/`vertex_index`/`vertex_indices` 的文本中，`p` 含小数或逗号时按坐标收集、否则作为索引；`point`/`position`/`xyz`/`coordinates`/`vertex` 及含小数的 `float_array`/`points` 文本进入 `itemPointTexts`，索引文本进入 `indexTexts`，其余含子元素的节点继续递归（input、extra 除外）。
             * @param el 面元素（或遍历到的子元素）。
             */
            (el: XmlElement): void => {
            for (const nested of el.children) {
                const tag = nested.localName.toLowerCase();
                if (["p", "indices", "index", "v", "vertex_index", "vertex_indices"].includes(tag)) {
                    const text = getXmlText(nested).trim();
                    // 若文本包含小数或逗号分隔三维坐标，则按坐标处理。
                    if (tag === "p" && /[.eE,]/.test(text) && !/^[0-9\s\-+]+$/.test(text)) {
                        itemPointTexts.push(text);
                    } else if (text) indexTexts.push(text);
                } else if (["point", "position", "xyz", "coordinates", "vertex"].includes(tag)) {
                    const text = getXmlText(nested).trim();
                    if (text) itemPointTexts.push(text);
                } else if (!["input", "extra"].includes(tag) && nested.children.length > 0) {
                    collectFaceData(nested);
                } else if (["float_array", "coordinates", "points"].includes(tag)) {
                    const text = getXmlText(nested).trim();
                    if (text && /[.eE,]/.test(text)) itemPointTexts.push(text);
                }
            }
        };
        const itemPointTexts: string[] = [];
        collectFaceData(faceEl);
        for (const text of itemPointTexts) {
            const cleaned = text.replace(/,/g, " ");
            const values = parseSplineFloatList(cleaned, `${baseContext}/${faceEl.localName}`);
            for (let i = 0; i + 2 < values.length; i += 3) {
                polygonPoints.push([values[i], values[i + 1], values[i + 2]]);
            }
        }
        if (polygonPoints.length === 0) {
            for (const text of indexTexts) {
                const indices = parseIntegerNumbers(text.replace(/,/g, " "), `${baseContext}/${faceEl.localName}`, false);
                let cursor = 0;
                const stride = (() => {
                    const idxEl = faceEl.children.find(c => ["p", "indices"].includes(c.localName));
                    const idxAttr = idxEl ? attr(idxEl, "stride") : undefined;
                    if (idxAttr) return Math.max(1, Number(idxAttr));
                    return 1;
                })();
                while (cursor + stride - 1 < indices.length) {
                    const pointIndex = indices[cursor];
                    const point = sourcePoints[pointIndex];
                    if (!point) {
                        fail(`${baseContext}/${faceEl.localName}`, `B-rep 面顶点索引 ${pointIndex} 越界（点数 ${sourcePoints.length}）。`);
                    }
                    polygonPoints.push(point);
                    cursor += stride;
                }
            }
        }
        if (polygonPoints.length < 3) {
            if (faceTag === "loop") continue;
            continue;
        }
        const vertexIndices = polygonPoints.map(addPointVertex);
        // 按投影三角化（保持绕序）。
        const triangles = triangulatePolygon3D(polygonPoints);
        for (const tri of triangles) {
            const pts = tri.map(i => polygonPoints[i]);
            const plane = csgPlaneFromPoints(pts[0], pts[1], pts[2]);
            if (!plane) continue;
            builder.addFace(tri.map(i => vertexIndices[i]));
            faceCount++;
        }
    }
    if (faceCount === 0) return null;
    const mesh = builder.build(name, GeometryType.Mesh);
    (mesh as any).daeGeometryId = id;
    (mesh as any).brepInfo = {
        faceCount,
        pointCount: defaultPoints.length,
        converted: true
    };
    const vertexCount = mesh.vertices.length / 4;
    const basePositions = new Float64Array(vertexCount * 3);
    for (let i = 0; i < vertexCount; i++) {
        basePositions[i * 3] = mesh.vertices[i * 4];
        basePositions[i * 3 + 1] = mesh.vertices[i * 4 + 1];
        basePositions[i * 3 + 2] = mesh.vertices[i * 4 + 2];
    }
    const rawToOutputVertex = new Int32Array(vertexCount);
    const outputToRawVertex = new Int32Array(vertexCount);
    for (let i = 0; i < vertexCount; i++) { rawToOutputVertex[i] = i; outputToRawVertex[i] = i; }
    return {
        id,
        name,
        mesh,
        rawVertexCount: vertexCount,
        basePositions,
        rawToOutputVertex,
        outputToRawVertex,
        extras: extractExtras(geometryEl)
    };
}

/**
 * 检查 `<geometry>` 的直接子元素是否属于扩展 B-rep（`brep*`、`boundary_representation`、`manifold_solid_brep`、`shell_based_surface_model`）或 CSG（`csg*`、`boolean`、`solid`），返回匹配的种类与元素，未匹配时返回 undefined。
 * @param geometryEl `<geometry>` 元素。
 * @returns `{kind, element}`；无匹配时为 `undefined`。
 */
function detectBrepCsgElement(geometryEl: XmlElement): {
    /**
     * 匹配到的扩展种类：`brep` 或 `csg`。
     */
    kind: "brep" | "csg";
    /**
     * 匹配到的扩展体元素，后续交给对应的 B-rep 或 CSG 解析器。
     */
    element: XmlElement;
} | undefined {
    for (const nested of geometryEl.children) {
        const lower = nested.localName.toLowerCase();
        if (/^brep$|^brep_|^boundary_representation$|^manifold_solid_brep$|^shell_based_surface_model$/.test(lower)) {
            return { kind: "brep", element: nested };
        }
        if (/^csg$|^csg_|^boolean$|^solid$/.test(lower)) {
            return { kind: "csg", element: nested };
        }
    }
    return undefined;
}

/**
 * 解析所有 `library_geometries` 下的 `<geometry>`：普通网格与 spline 立即解析；带 `convex_hull_of` 的请求与 B-rep/CSG 扩展先收集，再在其余几何处理完后统一解析；只保留成功转换的模板，失败或无法转换的以结构化元数据加告警记录。
 * @param root `<COLLADA>` 根元素。
 * @param idIndex 文档范围的 id 索引。
 * @param context 解析上下文（写入 `geometries`、`unsupportedGeometries` 与 `metadata`）。
 */
function parseGeometries(root: XmlElement, idIndex: Map<string, XmlElement>, context: ParseContext): void {
    let fallbackCounter = 0;
    interface HullRequest {
        /**
         * 提出凸包请求的 geometry id（带 `convex_hull_of` 属性的那个）。
         */
        id: string;
        /**
         * 该 geometry 的名称；无 `name` 属性时回退为 id。
         */
        name: string;
        /**
         * 声明凸包的 `<geometry>` 元素，用于提取 extras。
         */
        geometryEl: XmlElement;
        /**
         * 去掉 `#` 前缀后、`convex_hull_of` 指向的目标 geometry id。
         */
        targetId: string;
        /**
         * `convex_hull_of` 的原始属性文本，用于报错消息。
         */
        rawTarget: string;
    }
    const hullRequests = new Map<string, HullRequest>();
    const pendingExtensionGeometries: Array<{
        /**
         * 扩展 geometry 的 id；无 `id` 属性时取 `fallbackId`。
         */
        id: string;
        /**
         * 缺少 `id` 属性时生成的 `geometry-<序号>` 回退 id。
         */
        fallbackId: string;
        /**
         * 扩展 geometry 的外层 `<geometry>` 元素。
         */
        geometryEl: XmlElement;
        /**
         * 扩展结构种类：`brep` 或 `csg`。
         */
        kind: "brep" | "csg";
        /**
         * 检测到的 B-rep/CSG 体子元素，第二遍解析时交给对应解析器。
         */
        bodyEl: XmlElement;
    }> = [];
    for (const library of children(root, "library_geometries")) {
        for (const geometryEl of children(library, "geometry")) {
            fallbackCounter++;
            const fallbackId = `geometry-${fallbackCounter}`;
            const id = optionalText(attr(geometryEl, "id")) ?? fallbackId;
            const extension = detectBrepCsgElement(geometryEl);
            if (extension) {
                pendingExtensionGeometries.push({
                    id,
                    fallbackId,
                    geometryEl,
                    kind: extension.kind,
                    bodyEl: extension.element
                });
                continue;
            }
            const convexMeshEl = child(geometryEl, "convex_mesh");
            const splineEl = geometryEl.children.find(el =>
                ["spline", "nurbs", "nurbs_curve", "nurbs_surface", "bspline", "bezier"].includes(el.localName)
            );
            const hullOf = (convexMeshEl ? attr(convexMeshEl, "convex_hull_of") : undefined)
                ?? (splineEl ? (attr(splineEl, "convex_hull_of") ?? attr(splineEl, "convexHullOf")) : undefined);
            if (hullOf !== undefined && hullOf.length > 0) {
                hullRequests.set(id, {
                    id,
                    name: optionalText(attr(geometryEl, "name")) ?? id,
                    geometryEl,
                    targetId: stripIdRef(hullOf),
                    rawTarget: hullOf
                });
                continue;
            }
            const template = parseGeometryElement(geometryEl, idIndex, context, fallbackId);
            if (template) context.geometries.set(template.id, template);
        }
    }
    // 第二遍：解析非标准扩展 B-rep / CSG（可引用第一遍与彼此已解析的 geometry）。
    const brepSummaries: any[] = [];
    const csgSummaries: any[] = [];
    for (const pending of pendingExtensionGeometries) {
        const name = optionalText(attr(pending.geometryEl, "name")) ?? pending.id;
        try {
            const template = pending.kind === "csg"
                ? parseCsgGeometryBody(pending.bodyEl, pending.geometryEl, pending.id, name, idIndex, context)
                : parseBrepGeometryBody(pending.bodyEl, pending.geometryEl, pending.id, name, idIndex, context);
            if (template) {
                context.geometries.set(template.id, template);
                const summary = pending.kind === "csg"
                    ? {
                        geometryId: pending.id,
                        kind: "csg",
                        operation: (template.mesh as any).csgInfo?.operation ?? "union",
                        converted: true,
                        faceCount: template.mesh.faces.length,
                        vertexCount: template.mesh.vertices.length / 4
                    }
                    : {
                        geometryId: pending.id,
                        kind: "brep",
                        converted: true,
                        faceCount: template.mesh.faces.length,
                        vertexCount: template.mesh.vertices.length / 4,
                        ...((template.mesh as any).brepInfo ?? {})
                    };
                if (pending.kind === "csg") csgSummaries.push(summary);
                else brepSummaries.push(summary);
            } else {
                const entry = {
                    geometryId: pending.id,
                    kind: pending.kind,
                    converted: false,
                    raw: serializeXmlElement(pending.bodyEl)
                };
                if (pending.kind === "csg") csgSummaries.push(entry);
                else brepSummaries.push(entry);
                context.unsupportedGeometries.set(pending.id, pending.bodyEl.localName);
                context.addWarning(`geometry #${pending.id}: ${pending.kind.toUpperCase()} 扩展结构无法转换为网格，已保留结构化元数据。`);
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const entry = {
                geometryId: pending.id,
                kind: pending.kind,
                converted: false,
                error: message,
                raw: serializeXmlElement(pending.bodyEl)
            };
            if (pending.kind === "csg") csgSummaries.push(entry);
            else brepSummaries.push(entry);
            context.unsupportedGeometries.set(pending.id, pending.bodyEl.localName);
            context.addWarning(`geometry #${pending.id}: ${pending.kind.toUpperCase()} 转换失败（${message}），已保留结构化元数据。`);
        }
    }
    if (brepSummaries.length > 0) context.metadata.brep = brepSummaries;
    if (csgSummaries.length > 0) context.metadata.csg = csgSummaries;
    const convexHullSummaries: any[] = [];
    const resolveHull =
        /**
         * 求值一条 `convex_hull_of` 请求：必要时递归解析目标 geometry（检测循环与缺失），读取目标的基础点集（`hullPoints` 或 `basePositions`），调用 `computeConvexHullMesh` 生成凸包模板，并登记到 `context.geometries` 与凸包统计元数据。
         * @param id 要解析的凸包 geometry id。
         * @param stack 递归路径上已访问的 geometry id，用于检测 `convex_hull_of` 循环。
         * @returns 生成的凸包几何模板；没有对应请求时返回 undefined。
         */
        (id: string, stack: string[]): GeometryTemplate | undefined => {
        const existing = context.geometries.get(id);
        if (existing) return existing;
        const request = hullRequests.get(id);
        if (!request) return undefined;
        if (stack.includes(id)) {
            fail(`geometry #${id}`, `convex_hull_of 引用形成循环：${[...stack, id].join(" -> ")}。`);
        }
        const nextStack = [...stack, id];
        let target = context.geometries.get(request.targetId);
        if (!target) {
            if (context.unsupportedGeometries.has(request.targetId)) {
                fail(
                    `geometry #${id}`,
                    `convex_mesh convex_hull_of="${request.rawTarget}" 引用的 geometry #${request.targetId} 类型 <${context.unsupportedGeometries.get(request.targetId)}> 不支持。`
                );
            }
            target = resolveHull(request.targetId, nextStack);
        }
        if (!target) {
            fail(
                `geometry #${id}`,
                `convex_mesh convex_hull_of="${request.rawTarget}" 引用的 geometry #${request.targetId} 不存在。`
            );
        }
        const points: Point3[] = [];
        const hullSource = target.hullPoints ?? target.basePositions;
        for (let i = 0; i + 2 < hullSource.length; i += 3) {
            points.push([
                hullSource[i],
                hullSource[i + 1],
                hullSource[i + 2]
            ]);
        }
        const { mesh, info } = computeConvexHullMesh(points, request.name, `geometry #${id}/convex_mesh`);
        (mesh as any).daeGeometryId = id;
        (mesh as any).convexHullOf = request.targetId;
        (mesh as any).convexHull = info;
        const extras = extractExtras(request.geometryEl);
        if (extras) (mesh as any).daeExtras = extras;
        const hullRawCount = mesh.vertices.length / 4;
        const basePositions = new Float64Array(hullRawCount * 3);
        for (let i = 0; i < hullRawCount; i++) {
            basePositions[i * 3] = mesh.vertices[i * 4];
            basePositions[i * 3 + 1] = mesh.vertices[i * 4 + 1];
            basePositions[i * 3 + 2] = mesh.vertices[i * 4 + 2];
        }
        const rawToOutputVertex = new Int32Array(hullRawCount);
        const outputToRawVertex = new Int32Array(hullRawCount);
        for (let i = 0; i < hullRawCount; i++) {
            rawToOutputVertex[i] = i;
            outputToRawVertex[i] = i;
        }
        const template: GeometryTemplate = {
            id,
            name: request.name,
            mesh,
            rawVertexCount: hullRawCount,
            basePositions,
            rawToOutputVertex,
            outputToRawVertex,
            ...(extras ? { extras } : {})
        };
        context.geometries.set(id, template);
        convexHullSummaries.push({
            geometryId: id,
            hullOf: request.targetId,
            ...info
        });
        return template;
    };
    for (const id of hullRequests.keys()) resolveHull(id, []);
    if (convexHullSummaries.length > 0) context.metadata.convexHulls = convexHullSummaries;
}

// ---------------------------------------------------------------------------
// extras / technique 保留
// ---------------------------------------------------------------------------

/**
 * 把 XML 元素转成可安全序列化的普通对象：保留 `name`、属性、文本与递归 `children`，并限制最多展开 32 层嵌套。
 * @param element 待序列化的 XML 元素。
 * @param depth 当前递归深度，根调用为 0；达到 32 后不再输出子节点。
 * @returns `{name, attributes?, text?, children?}` 形式的普通对象。
 */
function serializeXmlElement(element: XmlElement, depth = 0): any {
    const attributes: Record<string, string> = {};
    for (const [name, value] of Object.entries(element.attributes ?? {})) {
        attributes[name] = value;
    }
    const text = getXmlText(element).trim();
    const result: any = { name: element.name };
    if (Object.keys(attributes).length > 0) result.attributes = attributes;
    if (text.length > 0) result.text = text;
    if (depth < 32 && element.children.length > 0) {
        result.children = element.children.map(childEl => serializeXmlElement(childEl, depth + 1));
    }
    return result;
}

/** 提取 `<extra><technique ...>` 为可序列化元数据（保留 profile、属性与嵌套节点）。
 * @param parentEl 要提取 `<extra>` 的父元素；为空或没有任何 `<extra>` 时返回 undefined。
 */
function extractExtras(parentEl: XmlElement | undefined | null): any[] | undefined {
    if (!parentEl) return undefined;
    const extraEls = children(parentEl, "extra");
    if (extraEls.length === 0) return undefined;
    const result = extraEls.map(extraEl => ({
        ...(Object.keys(extraEl.attributes ?? {}).length > 0
            ? { attributes: { ...extraEl.attributes } }
            : {}),
        techniques: children(extraEl, "technique").map(techniqueEl => ({
            ...(attr(techniqueEl, "profile") !== undefined ? { profile: attr(techniqueEl, "profile") } : {}),
            ...(Object.keys(techniqueEl.attributes ?? {}).length > 0
                ? { attributes: { ...techniqueEl.attributes } }
                : {}),
            children: techniqueEl.children.map(childEl => serializeXmlElement(childEl))
        }))
    }));
    return result.length > 0 ? result : undefined;
}

// ---------------------------------------------------------------------------
// 相机与灯光
// ---------------------------------------------------------------------------

/**
 * 读取指定直接子元素的单个浮点文本；子元素不存在或文本为空时返回 undefined，数值解析失败时在 `context/name` 处报错。
 * @param element 父元素。
 * @param name 直接子元素名。
 * @param context 报错定位上下文。
 * @returns 解析得到的浮点数，或 undefined。
 */
function optionalFloatChild(element: XmlElement, name: string, context: string): number | undefined {
    const el = child(element, name);
    if (!el) return undefined;
    const text = getXmlText(el).trim();
    if (text.length === 0) return undefined;
    const values = parseFloatNumbers(text, `${context}/${name}`, 1);
    return values[0];
}

/**
 * 解析 `library_cameras` 中的 `<camera>`：读取 `perspective`（`xfov`/`yfov` 可借 `aspect_ratio` 互推另一方向，视场角单位为度）或 `orthographic`（`xmag`/`ymag`）及 `znear`/`zfar`，登记到 `context.cameras`；缺少光学定义时告警跳过。
 * @param root `<COLLADA>` 根元素。
 * @param context 解析上下文，相机写入 `cameras`。
 */
function parseCameras(root: XmlElement, context: ParseContext): void {
    for (const library of children(root, "library_cameras")) {
        for (const cameraEl of children(library, "camera")) {
            const id = requireAttr(cameraEl, "id", "library_cameras/camera");
            const name = optionalText(attr(cameraEl, "name")) ?? id;
            const label = `camera #${id}`;
            const optics = child(cameraEl, "optics");
            const techniqueCommon = child(optics, "technique_common");
            const perspective = child(techniqueCommon, "perspective");
            const orthographic = child(techniqueCommon, "orthographic");
            if (!perspective && !orthographic) {
                context.addWarning(`${label}: 缺少 perspective/orthographic 光学定义，已忽略。`);
                continue;
            }
            if (perspective) {
                const xfov = optionalFloatChild(perspective, "xfov", label);
                const yfov = optionalFloatChild(perspective, "yfov", label);
                const aspectRatio = optionalFloatChild(perspective, "aspect_ratio", label);
                const nearPlane = optionalFloatChild(perspective, "znear", label);
                const farPlane = optionalFloatChild(perspective, "zfar", label);
                let fieldOfViewX = xfov;
                let fieldOfViewY = yfov;
                if (fieldOfViewX !== undefined && fieldOfViewY === undefined && aspectRatio !== undefined && aspectRatio > 0) {
                    fieldOfViewY = 2 * Math.atan(Math.tan(fieldOfViewX * Math.PI / 360) / aspectRatio) * 180 / Math.PI;
                } else if (fieldOfViewY !== undefined && fieldOfViewX === undefined && aspectRatio !== undefined && aspectRatio > 0) {
                    fieldOfViewX = 2 * Math.atan(Math.tan(fieldOfViewY * Math.PI / 360) * aspectRatio) * 180 / Math.PI;
                }
                context.cameras.set(id, {
                    id,
                    name,
                    type: "perspective",
                    ...(fieldOfViewX !== undefined ? { fieldOfViewX } : {}),
                    ...(fieldOfViewY !== undefined ? { fieldOfViewY } : {}),
                    ...(fieldOfViewX !== undefined || fieldOfViewY !== undefined
                        ? { fieldOfView: fieldOfViewY ?? fieldOfViewX }
                        : {}),
                    ...(aspectRatio !== undefined ? { aspectRatio } : {}),
                    ...(nearPlane !== undefined ? { nearPlane } : {}),
                    ...(farPlane !== undefined ? { farPlane } : {})
                });
            } else if (orthographic) {
                const xmag = optionalFloatChild(orthographic, "xmag", label);
                const ymag = optionalFloatChild(orthographic, "ymag", label);
                const aspectRatio = optionalFloatChild(orthographic, "aspect_ratio", label);
                const nearPlane = optionalFloatChild(orthographic, "znear", label);
                const farPlane = optionalFloatChild(orthographic, "zfar", label);
                context.cameras.set(id, {
                    id,
                    name,
                    type: "orthographic",
                    ...(xmag !== undefined ? { xmag } : {}),
                    ...(ymag !== undefined ? { ymag } : {}),
                    ...(aspectRatio !== undefined ? { aspectRatio } : {}),
                    ...(nearPlane !== undefined ? { nearPlane } : {}),
                    ...(farPlane !== undefined ? { farPlane } : {})
                });
            }
        }
    }
}

/**
 * 解析 `library_lights` 中的 `<light>`：读取 ambient/directional/point/spot 类型、`color`（需 3 或 4 个分量）、`intensity`（缺省 1）、`falloff_angle`/`falloff_exponent` 与三项衰减系数，登记到 `context.lights`（`castShadows` 恒为 true）；缺少定义时告警跳过。
 * @param root `<COLLADA>` 根元素。
 * @param context 解析上下文，灯光写入 `lights`。
 */
function parseLights(root: XmlElement, context: ParseContext): void {
    for (const library of children(root, "library_lights")) {
        for (const lightEl of children(library, "light")) {
            const id = requireAttr(lightEl, "id", "library_lights/light");
            const name = optionalText(attr(lightEl, "name")) ?? id;
            const label = `light #${id}`;
            const commonEl = child(lightEl, "technique_common");
            const lightBody = commonEl
                ? commonEl.children.find(el => ["ambient", "directional", "point", "spot"].includes(el.localName))
                : undefined;
            if (!lightBody) {
                context.addWarning(`${label}: 缺少 ambient/directional/point/spot 定义，已忽略。`);
                continue;
            }
            const type = lightBody.localName;
            let color = new Vector3(1, 1, 1);
            const colorEl = child(lightBody, "color");
            if (colorEl) {
                const values = parseFloatNumbers(getXmlText(colorEl), `${label}/${type}/color`);
                if (values.length !== 3 && values.length !== 4) {
                    fail(`${label}/${type}/color`, `<color> 需要 3 或 4 个浮点数，实际为 ${values.length} 个。`);
                }
                color = new Vector3(values[0], values[1], values[2]);
            }
            const intensity = optionalFloatChild(lightBody, "intensity", label) ?? 1;
            const coneAngle = optionalFloatChild(lightBody, "falloff_angle", label);
            const falloffExponent = optionalFloatChild(lightBody, "falloff_exponent", label);
            const constantAttenuation = optionalFloatChild(lightBody, "constant_attenuation", label);
            const linearAttenuation = optionalFloatChild(lightBody, "linear_attenuation", label);
            const quadraticAttenuation = optionalFloatChild(lightBody, "quadratic_attenuation", label);
            const def: LightDef = {
                id,
                name,
                type,
                color,
                intensity,
                ...(coneAngle !== undefined ? { coneAngle } : {}),
                ...(falloffExponent !== undefined ? { falloffExponent } : {}),
                ...(constantAttenuation !== undefined ? { constantAttenuation } : {}),
                ...(linearAttenuation !== undefined ? { linearAttenuation } : {}),
                ...(quadraticAttenuation !== undefined ? { quadraticAttenuation } : {}),
                castShadows: true
            };
            context.lights.set(id, def);
        }
    }
}

// ---------------------------------------------------------------------------
// 运动学 / 物理 / 约束（结构化元数据，不做仿真）
// ---------------------------------------------------------------------------

/**
 * 读取指定子元素的布尔文本：忽略大小写与空白后 `true`/`1` 为 true，`false`/`0` 为 false，其他情况或子元素缺失返回 undefined。
 * @param element 父元素。
 * @param name 直接子元素名。
 * @returns 解析出的布尔值，或 undefined。
 */
function readOptionalBoolChild(element: XmlElement, name: string): boolean | undefined {
    const el = child(element, name);
    if (!el) return undefined;
    const text = getXmlText(el).trim().toLowerCase();
    if (text === "true" || text === "1") return true;
    if (text === "false" || text === "0") return false;
    return undefined;
}

/**
 * 读取指定子元素的浮点列表文本并返回 `number[]`；子元素缺失或文本为空时返回 undefined。
 * @param element 父元素。
 * @param name 直接子元素名。
 * @param context 浮点解析报错定位上下文。
 * @returns 浮点数数组，或 undefined。
 */
function readOptionalFloatListChild(element: XmlElement, name: string, context: string): number[] | undefined {
    const el = child(element, name);
    if (!el) return undefined;
    const text = getXmlText(el).trim();
    if (text.length === 0) return undefined;
    return Array.from(parseFloatNumbers(text, `${context}/${name}`));
}

/**
 * 收集容器下所有名称以 `bind` 开头的子元素：每条记录保留 `type` 与全部属性；`axis`/`param`/`value`/`target` 子元素保存文本，含子节点的子元素保存序列化对象，其余保存文本。
 * @param container 被扫描的容器元素（如 `kinematics_scene`）。
 * @returns 绑定记录数组。
 */
function parseKinematicsBinds(container: XmlElement): any[] {
    const binds: any[] = [];
    for (const nested of container.children) {
        if (!/^bind/.test(nested.localName)) continue;
        const entry: any = {
            type: nested.localName,
            ...(Object.keys(nested.attributes ?? {}).length > 0 ? { attributes: { ...nested.attributes } } : {})
        };
        for (const part of nested.children) {
            const text = getXmlText(part).trim();
            if (part.localName === "axis" || part.localName === "param" || part.localName === "value" || part.localName === "target") {
                entry[part.localName] = text;
            } else if (part.children.length > 0) {
                entry[part.localName] = serializeXmlElement(part);
            } else {
                entry[part.localName] = text;
            }
        }
        binds.push(entry);
    }
    return binds;
}

/**
 * 解析 `<kinematics_model>` 为结构化元数据：递归收集 link、joint（含 `axis`、`origin`、`limits` 与 raw）、attachment 与 `instance_kinematics_model`，建立 `sid` 列表并用 attachment 的 `@joint` 补充关节到 link 的映射；不做运动学求解。
 * @param kinematicsModelEl `<kinematics_model>` 元素。
 * @param context 解析上下文（主要用于记录警告）。
 * @returns 含 links、joints、attachments、instances 及计数的元数据对象。
 */
function parseKinematicsModel(kinematicsModelEl: XmlElement, context: ParseContext): any {
    const id = optionalText(attr(kinematicsModelEl, "id")) ?? "kinematics_model";
    const label = `kinematics_model #${id}`;
    const links: any[] = [];
    const joints: any[] = [];
    const attachments: any[] = [];
    const instances: any[] = [];
    const linkIds: string[] = [];
    const jointIds: string[] = [];
    const walk =
        /**
         * 深度优先遍历运动学模型：遇到 `link` 时记录 `sid` 与父 link/joint 并递归其内部；遇到 `joint` 时读取轴、原点与限位并把后续内容挂到该 joint；`attachment*` 记录关联关系；`instance_kinematics_model` 只收集实例不深入。
         * @param element 当前遍历的父元素。
         * @param parentLink 当前所属的父 link `sid`，顶层为 null。
         * @param parentJoint 当前所属的父 joint `sid`，顶层为 null。
         */
        (element: XmlElement, parentLink: string | null, parentJoint: string | null): void => {
        for (const nested of element.children) {
            const tag = nested.localName;
            if (tag === "extra" || tag === "asset") continue;
            if (tag === "link") {
                const sid = optionalText(attr(nested, "sid")) ?? optionalText(attr(nested, "id")) ?? optionalText(attr(nested, "name")) ?? `link_${links.length}`;
                const record = {
                    sid,
                    ...(optionalText(attr(nested, "id")) ? { id: attr(nested, "id") } : {}),
                    ...(optionalText(attr(nested, "name")) ? { name: attr(nested, "name") } : {}),
                    parentLink,
                    parentJoint,
                    attributes: { ...nested.attributes }
                };
                links.push(record);
                linkIds.push(sid);
                walk(nested, sid, parentJoint);
                continue;
            }
            if (tag === "joint") {
                const sid = optionalText(attr(nested, "sid")) ?? optionalText(attr(nested, "id")) ?? optionalText(attr(nested, "name")) ?? `joint_${joints.length}`;
                const axisEl = nested.children.find(c => c.localName === "axis" || c.localName === "axis_xyz");
                let axis: number[] | undefined;
                if (axisEl) {
                    const xyzEl = child(axisEl, "xyz");
                    const text = (xyzEl ? getXmlText(xyzEl) : getXmlText(axisEl)).trim();
                    if (text.length > 0) {
                        try { axis = Array.from(parseFloatNumbers(text, `${label}/joint@${sid}/axis`)); } catch { axis = undefined; }
                    }
                }
                const originEl = nested.children.find(c => c.localName === "origin" || c.localName === "frame_origin");
                let origin: number[] | undefined;
                if (originEl) {
                    const xyzEl = child(originEl, "xyz") ?? child(originEl, "translate");
                    const text = (xyzEl ? getXmlText(xyzEl) : getXmlText(originEl)).trim();
                    if (text.length > 0) {
                        try { origin = Array.from(parseFloatNumbers(text, `${label}/joint@${sid}/origin`)); } catch { origin = undefined; }
                    }
                }
                const limitsEl = child(nested, "limits");
                let limits: any;
                if (limitsEl) {
                    const minEl = child(limitsEl, "min"), maxEl = child(limitsEl, "max");
                    const parseMinMax =
                        /**
                         * 读取 `limits` 中 `min` 或 `max` 元素内的浮点值（优先其 `<float>` 子元素文本）；元素缺失或解析失败时返回 undefined。
                         * @param el `min` 或 `max` 元素，可为 undefined。
                         * @returns 限位数值，或 undefined。
                         */
                        (el: XmlElement | undefined): number | undefined => {
                        if (!el) return undefined;
                        const floatChild = child(el, "float");
                        try { return parseFloatText((floatChild ? getXmlText(floatChild) : getXmlText(el)).trim(), `${label}/joint@${sid}/limits`); } catch { return undefined; }
                    };
                    limits = { min: parseMinMax(minEl), max: parseMinMax(maxEl), raw: serializeXmlElement(limitsEl) };
                }
                const record: any = {
                    sid,
                    ...(optionalText(attr(nested, "id")) ? { id: attr(nested, "id") } : {}),
                    ...(optionalText(attr(nested, "name")) ? { name: attr(nested, "name") } : {}),
                    type: optionalText(attr(nested, "type")) ?? null,
                    parentLink,
                    parentJoint,
                    attributes: { ...nested.attributes },
                    ...(axis ? { axis } : {}),
                    ...(origin ? { origin } : {}),
                    ...(limits ? { limits } : {}),
                    raw: serializeXmlElement(nested)
                };
                joints.push(record);
                jointIds.push(sid);
                walk(nested, parentLink, sid);
                continue;
            }
            if (/^attachment(_full|_start|_end)?$/.test(tag)) {
                attachments.push({
                    type: tag,
                    joint: optionalText(attr(nested, "joint")) ?? null,
                    link: optionalText(attr(nested, "link")) ?? parentLink,
                    parentJoint,
                    attributes: { ...nested.attributes },
                    raw: serializeXmlElement(nested)
                });
                walk(nested, parentLink, parentJoint);
                continue;
            }
            if (tag === "instance_kinematics_model") {
                instances.push({
                    url: optionalText(attr(nested, "url")) ?? null,
                    sid: optionalText(attr(nested, "sid")) ?? null,
                    ...(nested.children.length > 0 ? { raw: serializeXmlElement(nested) } : {})
                });
                continue;
            }
            walk(nested, parentLink, parentJoint);
        }
    };
    walk(kinematicsModelEl, null, null);
    // 关节联动关系：attachment_full/@joint 指向的关节与 link 建立映射。
    for (const attachment of attachments) {
        if (attachment.joint) {
            const joint = joints.find(item => item.sid === attachment.joint || item.id === attachment.joint);
            if (joint) {
                if (attachment.link && !joint.link) joint.link = attachment.link;
                if (!joint.attachments) joint.attachments = [];
                joint.attachments.push({ type: attachment.type, link: attachment.link });
            }
        }
    }
    return {
        id,
        ...(optionalText(attr(kinematicsModelEl, "name")) ? { name: attr(kinematicsModelEl, "name") } : {}),
        attributes: { ...kinematicsModelEl.attributes },
        links,
        linkCount: links.length,
        joints,
        jointCount: joints.length,
        jointSids: jointIds,
        linkSids: linkIds,
        attachments,
        instances,
        extras: extractExtras(kinematicsModelEl)
    };
}

/**
 * 解析 `<kinematics_scene>`：无 `id` 时用 `kinematics_scene_<index>` 命名，收集 `instance_kinematics_model` 实例与 `bind*` 绑定，返回带实例计数和 extras 的元数据。
 * @param sceneEl `<kinematics_scene>` 元素。
 * @param index 无 `id` 属性时用于生成默认 id 的场景序号。
 * @returns 场景元数据对象。
 */
function parseKinematicsScene(sceneEl: XmlElement, index: number): any {
    const id = optionalText(attr(sceneEl, "id")) ?? `kinematics_scene_${index}`;
    const models: any[] = [];
    for (const nested of sceneEl.children) {
        if (nested.localName === "instance_kinematics_model") {
            models.push({
                url: optionalText(attr(nested, "url")) ?? null,
                sid: optionalText(attr(nested, "sid")) ?? null,
                attributes: { ...nested.attributes },
                ...(nested.children.length > 0 ? { raw: serializeXmlElement(nested) } : {})
            });
        }
    }
    return {
        id,
        ...(optionalText(attr(sceneEl, "name")) ? { name: attr(sceneEl, "name") } : {}),
        attributes: { ...sceneEl.attributes },
        instances: models,
        modelCount: models.length,
        binds: parseKinematicsBinds(sceneEl),
        extras: extractExtras(sceneEl)
    };
}

/**
 * 解析 `<rigid_body>`：读取 `sid`、`id`、`name`、`parent` 与 `technique_common` 中的 `dynamic`、`mass`、`inertia`、质量及惯性参考系，并收集直接子元素和 `technique_common` 下的 `instance_shape` 引用，附上原始 XML 供回退。
 * @param rigidBodyEl `<rigid_body>` 元素。
 * @param label 解析定位前缀（`physics_model #id`），用于子字段解析报错。
 */
function parseRigidBody(rigidBodyEl: XmlElement, label: string): any {
    const sid = optionalText(attr(rigidBodyEl, "sid")) ?? optionalText(attr(rigidBodyEl, "id")) ?? optionalText(attr(rigidBodyEl, "name")) ?? "rigid_body";
    const tc = child(rigidBodyEl, "technique_common");
    const shapes: any[] = [];
    for (const nested of rigidBodyEl.children) {
        if (nested.localName === "instance_shape") {
            shapes.push({
                url: optionalText(attr(nested, "url")) ?? null,
                ...(optionalText(attr(nested, "sid")) ? { sid: attr(nested, "sid") } : {}),
                attributes: { ...nested.attributes },
                ...(nested.children.length > 0 ? { raw: serializeXmlElement(nested) } : {})
            });
        }
    }
    if (tc) {
        for (const nested of children(tc, "instance_shape")) {
            shapes.push({
                url: optionalText(attr(nested, "url")) ?? null,
                attributes: { ...nested.attributes }
            });
        }
    }
    return {
        sid,
        ...(optionalText(attr(rigidBodyEl, "id")) ? { id: attr(rigidBodyEl, "id") } : {}),
        ...(optionalText(attr(rigidBodyEl, "name")) ? { name: attr(rigidBodyEl, "name") } : {}),
        ...(optionalText(attr(rigidBodyEl, "parent")) ? { parent: attr(rigidBodyEl, "parent") } : {}),
        attributes: { ...rigidBodyEl.attributes },
        ...(tc ? {
            dynamic: readOptionalBoolChild(tc, "dynamic"),
            mass: readOptionalFloatListChild(tc, "mass", label)?.[0],
            inertia: readOptionalFloatListChild(tc, "inertia", label),
            massFrame: (() => {
                const el = child(tc, "mass_frame") ?? child(tc, "mass_center");
                return el ? serializeXmlElement(el) : undefined;
            })(),
            inertiaFrame: (() => {
                const el = child(tc, "inertia_frame") ?? child(tc, "inertia_center");
                return el ? serializeXmlElement(el) : undefined;
            })(),
            techniqueCommonRaw: serializeXmlElement(tc)
        } : {}),
        shapes,
        ...(child(rigidBodyEl, "technique") ? { techniqueRaw: child(rigidBodyEl, "technique")!.children.map(c => serializeXmlElement(c)) } : {}),
        raw: serializeXmlElement(rigidBodyEl)
    };
}

/**
 * 解析 `<rigid_constraint>`：收集 `<ref>`（attachment 与文本）到 `refs`，其余子元素及 `technique_common` 的 `enabled`/`interpenetrate`/`limits` 等写入 `parameters`，并返回 `sid`、`modelId`、属性与原始 XML。
 * @param constraintEl `<rigid_constraint>` 元素。
 * @param modelId 约束所属 physics_model 的 id。
 */
function parseRigidConstraint(constraintEl: XmlElement, modelId: string): any {
    const sid = optionalText(attr(constraintEl, "sid")) ?? optionalText(attr(constraintEl, "id")) ?? "rigid_constraint";
    const refs: any[] = [];
    const parameters: any = {};
    for (const nested of constraintEl.children) {
        if (nested.localName === "ref") {
            refs.push({
                attachment: optionalText(attr(nested, "attachment")) ?? null,
                text: getXmlText(nested).trim(),
                attributes: { ...nested.attributes }
            });
        } else if (nested.localName === "extra" || nested.localName === "technique_common") {
            continue;
        } else {
            parameters[nested.localName] = nested.children.length > 0
                ? serializeXmlElement(nested)
                : (getXmlText(nested).trim() || { ...nested.attributes });
        }
    }
    const tc = child(constraintEl, "technique_common");
    if (tc) {
        for (const nested of tc.children) {
            if (nested.localName === "enabled") parameters.enabled = readOptionalBoolChild(tc, "enabled");
            else if (nested.localName === "interpenetrate") parameters.interpenetrate = readOptionalBoolChild(tc, "interpenetrate");
            else if (nested.localName === "limits") parameters.limits = serializeXmlElement(nested);
            else parameters[nested.localName] = serializeXmlElement(nested);
        }
    }
    return {
        sid,
        modelId,
        ...(optionalText(attr(constraintEl, "id")) ? { id: attr(constraintEl, "id") } : {}),
        ...(optionalText(attr(constraintEl, "name")) ? { name: attr(constraintEl, "name") } : {}),
        attributes: { ...constraintEl.attributes },
        refs,
        parameters,
        raw: serializeXmlElement(constraintEl)
    };
}

/**
 * 解析 `<physics_model>`：收集 `rigid_body`、`rigid_constraint` 与 `instance_physics_model`（含其中的刚体和约束实例），返回带各类计数、属性与 extras 的元数据对象。
 * @param physicsModelEl `<physics_model>` 元素。
 * @param context 解析上下文。
 */
function parsePhysicsModel(physicsModelEl: XmlElement, context: ParseContext): any {
    const id = optionalText(attr(physicsModelEl, "id")) ?? "physics_model";
    const label = `physics_model #${id}`;
    const rigidBodies: any[] = [];
    const rigidConstraints: any[] = [];
    const instanceModels: any[] = [];
    for (const nested of physicsModelEl.children) {
        if (nested.localName === "rigid_body") rigidBodies.push(parseRigidBody(nested, label));
        else if (nested.localName === "rigid_constraint") rigidConstraints.push(parseRigidConstraint(nested, id));
        else if (nested.localName === "instance_physics_model") {
            instanceModels.push({
                url: optionalText(attr(nested, "url")) ?? null,
                sid: optionalText(attr(nested, "sid")) ?? null,
                parent: optionalText(attr(nested, "parent")) ?? null,
                attributes: { ...nested.attributes },
                rigidBodies: children(nested, "instance_rigid_body").map(rb => parseInstanceRigidBody(rb, label)),
                rigidConstraints: children(nested, "instance_rigid_constraint").map(rc => parseInstanceRigidConstraint(rc))
            });
        }
    }
    return {
        id,
        ...(optionalText(attr(physicsModelEl, "name")) ? { name: attr(physicsModelEl, "name") } : {}),
        attributes: { ...physicsModelEl.attributes },
        rigidBodies,
        rigidBodyCount: rigidBodies.length,
        rigidConstraints,
        rigidConstraintCount: rigidConstraints.length,
        instanceModels,
        extras: extractExtras(physicsModelEl)
    };
}

/**
 * 解析 `<instance_rigid_body>`：读取 `body`/`target` 引用及 `technique_common` 下的 `dynamic`、`mass`、`mass_frame`、`inertia`、`velocity`、`angular_velocity`，保留属性与原始 XML。
 * @param el `<instance_rigid_body>` 元素。
 * @param label 子字段解析的定位前缀。
 */
function parseInstanceRigidBody(el: XmlElement, label: string): any {
    const tc = child(el, "technique_common");
    return {
        body: optionalText(attr(el, "body")) ?? null,
        target: optionalText(attr(el, "target")) ?? null,
        ...(optionalText(attr(el, "sid")) ? { sid: attr(el, "sid") } : {}),
        attributes: { ...el.attributes },
        ...(tc ? {
            dynamic: readOptionalBoolChild(tc, "dynamic"),
            mass: readOptionalFloatListChild(tc, "mass", label)?.[0],
            massFrame: (() => { const f = child(tc, "mass_frame") ?? child(tc, "mass_center"); return f ? serializeXmlElement(f) : undefined; })(),
            inertia: readOptionalFloatListChild(tc, "inertia", label),
            velocity: readOptionalFloatListChild(tc, "velocity", label),
            angularVelocity: readOptionalFloatListChild(tc, "angular_velocity", label),
            raw: serializeXmlElement(tc)
        } : {}),
        raw: serializeXmlElement(el)
    };
}

/**
 * 解析 `<instance_rigid_constraint>`：读取 `constraint`、`target` 引用、可选 `sid`、全部属性并序列化原始 XML。
 * @param el `<instance_rigid_constraint>` 元素。
 */
function parseInstanceRigidConstraint(el: XmlElement): any {
    return {
        constraint: optionalText(attr(el, "constraint")) ?? null,
        target: optionalText(attr(el, "target")) ?? null,
        ...(optionalText(attr(el, "sid")) ? { sid: attr(el, "sid") } : {}),
        attributes: { ...el.attributes },
        raw: serializeXmlElement(el)
    };
}

/**
 * 解析 `<physics_scene>`：生成 id，读取 `technique_common` 下的 `gravity`（浮点数组）与 `time_step`，收集 `instance_physics_model` 实例（含刚体、约束及嵌套实例），返回场景元数据。
 * @param sceneEl `<physics_scene>` 元素。
 * @param index 缺省 id 时使用的场景序号。
 */
function parsePhysicsScene(sceneEl: XmlElement, index: number): any {
    const id = optionalText(attr(sceneEl, "id")) ?? `physics_scene_${index}`;
    const label = `physics_scene #${id}`;
    const tc = child(sceneEl, "technique_common");
    const instances: any[] = [];
    for (const nested of sceneEl.children) {
        if (nested.localName === "instance_physics_model") {
            instances.push({
                url: optionalText(attr(nested, "url")) ?? null,
                sid: optionalText(attr(nested, "sid")) ?? null,
                parent: optionalText(attr(nested, "parent")) ?? null,
                attributes: { ...nested.attributes },
                rigidBodies: children(nested, "instance_rigid_body").map(rb => parseInstanceRigidBody(rb, label)),
                rigidConstraints: children(nested, "instance_rigid_constraint").map(rc => parseInstanceRigidConstraint(rc)),
                instances: children(nested, "instance_physics_model").map(inner => ({
                    url: optionalText(attr(inner, "url")) ?? null,
                    sid: optionalText(attr(inner, "sid")) ?? null,
                    raw: serializeXmlElement(inner)
                }))
            });
        }
    }
    return {
        id,
        ...(optionalText(attr(sceneEl, "name")) ? { name: attr(sceneEl, "name") } : {}),
        attributes: { ...sceneEl.attributes },
        gravity: (() => { const g = tc ? child(tc, "gravity") : undefined; if (!g) return undefined; const text = getXmlText(g).trim(); return text ? Array.from(parseFloatNumbers(text, `${label}/gravity`)) : undefined; })(),
        timeStep: (() => { const ts = tc ? child(tc, "time_step") : undefined; if (!ts) return undefined; const text = getXmlText(ts).trim(); return text ? parseFloatText(text, `${label}/time_step`) : undefined; })(),
        instances,
        instanceCount: instances.length,
        extras: extractExtras(sceneEl)
    };
}

/**
 * 解析运动学与物理各库并汇总：kinematics models/scenes、articulated_system（原样保存），physics models/scenes/materials/force_fields/constraints；有内容时写入 `context.metadata` 并挂到模型对象的 `kinematics`/`physics` 相关字段。
 * @param root `<COLLADA>` 根元素。
 * @param context 解析上下文（写入 `metadata.kinematics`/`physics` 等）。
 */
function parsePhysicsAndKinematics(root: XmlElement, context: ParseContext): void {
    const kinematics: any = { models: [], scenes: [], instances: [] };
    for (const library of children(root, "library_kinematics_models")) {
        for (const modelEl of children(library, "kinematics_model")) {
            kinematics.models.push(parseKinematicsModel(modelEl, context));
        }
    }
    let sceneIndex = 0;
    for (const library of children(root, "library_kinematics_scenes")) {
        for (const sceneEl of children(library, "kinematics_scene")) {
            kinematics.scenes.push(parseKinematicsScene(sceneEl, sceneIndex++));
        }
    }
    for (const library of children(root, "library_articulated_systems")) {
        for (const systemEl of children(library, "articulated_system")) {
            kinematics.models.push({
                kind: "articulated_system",
                id: optionalText(attr(systemEl, "id")) ?? null,
                raw: serializeXmlElement(systemEl)
            });
        }
    }
    if (kinematics.models.length > 0 || kinematics.scenes.length > 0) {
        context.metadata.kinematics = kinematics;
        (context.model as any).kinematics = kinematics;
        (context.model as any).kinematicsModels = kinematics.models;
        (context.model as any).kinematicsScenes = kinematics.scenes;
    }

    const physics: any = { models: [], scenes: [], materials: [], forceFields: [], constraints: [] };
    let physicsIndex = 0;
    for (const library of children(root, "library_physics_models")) {
        for (const modelEl of children(library, "physics_model")) {
            const model = parsePhysicsModel(modelEl, context);
            physics.models.push(model);
            for (const constraint of model.rigidConstraints) physics.constraints.push(constraint);
        }
    }
    for (const library of children(root, "library_physics_scenes")) {
        for (const sceneEl of children(library, "physics_scene")) {
            physics.scenes.push(parsePhysicsScene(sceneEl, physicsIndex++));
        }
    }
    for (const library of children(root, "library_physics_materials")) {
        for (const materialEl of children(library, "physics_material")) {
            const id = optionalText(attr(materialEl, "id")) ?? `physics_material_${physics.materials.length}`;
            const tc = child(materialEl, "technique_common");
            physics.materials.push({
                id,
                ...(optionalText(attr(materialEl, "name")) ? { name: attr(materialEl, "name") } : {}),
                friction: tc ? readOptionalFloatListChild(tc, "friction", `physics_material #${id}`)?.[0] : undefined,
                restitution: tc ? readOptionalFloatListChild(tc, "restitution", `physics_material #${id}`)?.[0] : undefined,
                raw: serializeXmlElement(materialEl)
            });
        }
    }
    for (const library of children(root, "library_force_fields")) {
        for (const fieldEl of children(library, "force_field")) {
            physics.forceFields.push({
                id: optionalText(attr(fieldEl, "id")) ?? null,
                name: optionalText(attr(fieldEl, "name")) ?? null,
                ...(child(fieldEl, "technique_common") ? { techniqueCommon: serializeXmlElement(child(fieldEl, "technique_common")!) } : {}),
                raw: serializeXmlElement(fieldEl)
            });
        }
    }
    for (const library of children(root, "library_constraints")) {
        for (const constraintEl of children(library, "constraint")) {
            physics.constraints.push({
                sid: optionalText(attr(constraintEl, "sid")) ?? optionalText(attr(constraintEl, "id")) ?? "constraint",
                kind: constraintEl.children[0]?.localName ?? "constraint",
                raw: serializeXmlElement(constraintEl)
            });
        }
    }
    if (physics.models.length > 0 || physics.scenes.length > 0 || physics.materials.length > 0
        || physics.forceFields.length > 0 || physics.constraints.length > 0) {
        context.metadata.physics = physics;
        context.metadata.constraints = physics.constraints;
        (context.model as any).physics = physics;
        (context.model as any).physicsModels = physics.models;
        (context.model as any).physicsScenes = physics.scenes;
        (context.model as any).physicsConstraints = physics.constraints;
    }
}

// ---------------------------------------------------------------------------
// 控制器（skin / morph）
// ---------------------------------------------------------------------------

/**
 * 查找 source 元素：先在 `ownerEl` 的直接 `<source>` 子元素中按去掉 `#` 的 id 匹配，再退回全局 `idIndex`（且必须是 `<source>`），都没有时通过 `context` 报错。
 * @param ownerEl 优先生效的局部所有者元素。
 * @param sourceId source 引用（可带 `#` 前缀）。
 * @param idIndex 文档范围的 id 索引。
 * @param context 找不到 source 时的报错定位上下文。
 * @returns 找到的 `<source>` 元素。
 */
function findLocalSource(
    ownerEl: XmlElement,
    sourceId: string,
    idIndex: Map<string, XmlElement>,
    context: string
): XmlElement {
    const id = stripIdRef(sourceId);
    for (const nested of ownerEl.children) {
        if (nested.localName === "source" && attr(nested, "id") === id) return nested;
    }
    const indexed = idIndex.get(id);
    if (indexed && indexed.localName === "source") return indexed;
    fail(context, `引用的 source #${id} 不存在。`);
}

/**
 * 解析 `<skin>`：读取并转置 `bind_shape_matrix`，校验并读取 JOINT 名称与转置后的 INV_BIND_MATRICES，解析 `vertex_weights` 的 JOINT/WEIGHT input、`vcount` 与 `v`（步长和长度必须一致），并收集各 weight source 与 skeleton 引用。
 * @param controllerId 所属 controller 的 id，用于定位与模板 id。
 * @param skinEl `<skin>` 元素。
 * @param context 解析上下文。
 * @param idIndex 文档范围的 id 索引，供 source 引用查找。
 * @returns `SkinTemplate` 蒙皮模板。
 */
function parseSkinTemplate(
    controllerId: string,
    skinEl: XmlElement,
    context: ParseContext,
    idIndex: Map<string, XmlElement>
): SkinTemplate {
    const ctx = `controller #${controllerId}/skin`;
    const bindShapeEl = child(skinEl, "bind_shape_matrix");
    let bindShapeMatrix: Float32Array;
    if (bindShapeEl) {
        const raw = parseFixedFloats(bindShapeEl, 16, `${ctx}/bind_shape_matrix`);
        bindShapeMatrix = transposeXmlMatrix16(raw);
    } else {
        bindShapeMatrix = Float32Array.from(IDENTITY_MAT4);
    }
    const skeletonRefs = children(skinEl, "skeleton")
        .map(el => stripIdRef(getXmlText(el)))
        .filter(ref => ref.length > 0);

    const jointsEl = child(skinEl, "joints");
    if (!jointsEl) fail(ctx, "缺少 <joints> 元素。");
    const jointsInputs = children(jointsEl, "input");
    const jointNamesInput = jointsInputs.find(el => (attr(el, "semantic") ?? "").toUpperCase() === "JOINT");
    const ibmInput = jointsInputs.find(el => (attr(el, "semantic") ?? "").toUpperCase() === "INV_BIND_MATRICES");
    if (!jointNamesInput) fail(`${ctx}/joints`, "缺少 semantic=\"JOINT\" 的 input。");
    if (!ibmInput) fail(`${ctx}/joints`, "缺少 semantic=\"INV_BIND_MATRICES\" 的 input。");
    const jointNameSourceId = stripIdRef(requireAttr(jointNamesInput, "source", `${ctx}/joints/input`));
    const ibmSourceId = stripIdRef(requireAttr(ibmInput, "source", `${ctx}/joints/input`));
    const jointNameSourceEl = findLocalSource(skinEl, jointNameSourceId, idIndex, `${ctx}/joints`);
    const jointNameSource = parseRawNameSource(jointNameSourceEl, `${ctx}/`, idIndex);
    const jointNames: string[] = [];
    for (let i = 0; i < jointNameSource.count; i++) {
        const name = jointNameSource.values[jointNameSource.offset + i * jointNameSource.stride];
        if (!name || name.length === 0) fail(`${ctx}/joints`, `JOINT source 第 ${i} 个名称为空。`);
        jointNames.push(name);
    }
    if (jointNames.length === 0) fail(`${ctx}/joints`, "JOINT source 不包含任何关节名称。");

    const ibmSourceEl = findLocalSource(skinEl, ibmSourceId, idIndex, `${ctx}/joints`);
    const ibmSource = parseRawFloatSource(ibmSourceEl, `${ctx}/`, idIndex, 16);
    if (ibmSource.componentCount < 16) {
        fail(
            `${ctx}/joints`,
            `INV_BIND_MATRICES source #${ibmSourceId} 的 stride=${ibmSource.componentCount} 小于 16。`
        );
    }
    if (ibmSource.count < jointNames.length) {
        fail(
            `${ctx}/joints`,
            `INV_BIND_MATRICES 数量 ${ibmSource.count} 少于关节数 ${jointNames.length}。`
        );
    }
    const inverseBindMatrices: Float32Array[] = [];
    for (let j = 0; j < jointNames.length; j++) {
        const raw = new Float32Array(16);
        for (let k = 0; k < 16; k++) raw[k] = readRawFloat(ibmSource, j, k);
        inverseBindMatrices.push(transposeXmlMatrix16(raw));
    }

    const vertexWeightsEl = child(skinEl, "vertex_weights");
    if (!vertexWeightsEl) fail(ctx, "缺少 <vertex_weights> 元素。");
    const vertexCount = parseRequiredUIntAttr(vertexWeightsEl, "count", `${ctx}/vertex_weights`);
    const jointInputs: Array<{
        /**
         * 该 JOINT input 在 `vertex_weights` 的 `<v>` 交错数组中的列偏移。
         */
        offset: number;
        /**
         * JOINT source 的 id 引用（已去掉 `#`）。
         */
        sourceId: string;
    }> = [];
    const weightInputs: Array<{
        /**
         * 该 WEIGHT input 在 `<v>` 交错数组中的列偏移。
         */
        offset: number;
        /**
         * WEIGHT source 的 id 引用（已去掉 `#`）。
         */
        sourceId: string;
    }> = [];
    let stride = 1;
    for (const inputEl of children(vertexWeightsEl, "input")) {
        const semantic = (attr(inputEl, "semantic") ?? "").toUpperCase();
        const offset = parseRequiredUIntAttr(inputEl, "offset", `${ctx}/vertex_weights/input`);
        const sourceId = stripIdRef(requireAttr(inputEl, "source", `${ctx}/vertex_weights/input`));
        stride = Math.max(stride, offset + 1);
        if (/^JOINTS?_?\d*$/.test(semantic)) {
            jointInputs.push({ offset, sourceId });
        } else if (/^WEIGHTS?_?\d*$/.test(semantic)) {
            weightInputs.push({ offset, sourceId });
        }
    }
    if (jointInputs.length === 0) fail(`${ctx}/vertex_weights`, "缺少 semantic=\"JOINT\" 的 input。");
    if (weightInputs.length === 0) fail(`${ctx}/vertex_weights`, "缺少 semantic=\"WEIGHT\" 的 input。");

    const vcountEl = child(vertexWeightsEl, "vcount");
    if (!vcountEl && vertexCount > 0) fail(`${ctx}/vertex_weights`, "缺少 <vcount>。");
    const vcount = vcountEl ? parseIntegerNumbers(getXmlText(vcountEl), `${ctx}/vertex_weights/vcount`, false) : [];
    if (vcount.length !== vertexCount) {
        fail(
            `${ctx}/vertex_weights`,
            `count=${vertexCount} 与 vcount 数量 ${vcount.length} 不一致。`
        );
    }
    let totalInfluences = 0;
    for (let v = 0; v < vcount.length; v++) totalInfluences += vcount[v];
    const vEl = child(vertexWeightsEl, "v");
    if (!vEl && totalInfluences > 0) fail(`${ctx}/vertex_weights`, "缺少 <v>。");
    const v = vEl ? parseIntegerNumbers(getXmlText(vEl), `${ctx}/vertex_weights/v`, true) : [];
    if (v.length !== totalInfluences * stride) {
        fail(
            `${ctx}/vertex_weights`,
            `<v> 长度 ${v.length} 与 vcount 总和 ${totalInfluences} × stride ${stride} = ${totalInfluences * stride} 不一致。`
        );
    }
    for (let i = 0; i < v.length; i++) {
        if (v[i] < -1) fail(`${ctx}/vertex_weights/v`, `非法负索引 ${v[i]}（仅允许 -1 表示绑定形状影响）。`);
        void i;
    }
    const pairedWeightSources: RawFloatSource[] = [];
    for (const input of weightInputs) {
        const sourceEl = findLocalSource(skinEl, input.sourceId, idIndex, `${ctx}/vertex_weights`);
        pairedWeightSources.push(parseRawFloatSource(sourceEl, `${ctx}/`, idIndex, 1));
    }
    const weightSource = pairedWeightSources[0];
    for (const input of jointInputs) {
        findLocalSource(skinEl, input.sourceId, idIndex, `${ctx}/vertex_weights`);
    }

    return {
        id: controllerId,
        bindShapeMatrix,
        jointNames,
        inverseBindMatrices,
        vertexCount,
        vcount,
        v,
        stride,
        jointInputs,
        weightInputs,
        weightSource,
        pairedWeightSources,
        skeletonRefs
    };
}

/**
 * 解析 `<morph>`：校验 method 仅接受 NORMALIZED/RELATIVE（缺省 NORMALIZED），从 `targets` 读取 MORPH_TARGET 目标 id 与 MORPH_WEIGHT 权重（数量不足补 0 并告警），本地 source 解析为三维目标偏移，其余目标记为引用。
 * @param controllerId 所属 controller 的 id。
 * @param morphEl `<morph>` 元素。
 * @param context 解析上下文（记录警告）。
 * @param idIndex 文档范围的 id 索引。
 * @returns `MorphTemplate` 变形目标模板。
 */
function parseMorphTemplate(
    controllerId: string,
    morphEl: XmlElement,
    context: ParseContext,
    idIndex: Map<string, XmlElement>
): MorphTemplate {
    const ctx = `controller #${controllerId}/morph`;
    const methodText = (attr(morphEl, "method") ?? "NORMALIZED").toUpperCase();
    if (methodText !== "NORMALIZED" && methodText !== "RELATIVE") {
        fail(ctx, `不支持的 morph method="${methodText}"（仅支持 NORMALIZED/RELATIVE）。`);
    }
    const method = methodText as "NORMALIZED" | "RELATIVE";
    const targetsEl = child(morphEl, "targets");
    if (!targetsEl) fail(ctx, "缺少 <targets> 元素。");
    let targetSourceId = "";
    let weightSourceId = "";
    for (const inputEl of children(targetsEl, "input")) {
        const semantic = (attr(inputEl, "semantic") ?? "").toUpperCase();
        if (semantic === "MORPH_TARGET") targetSourceId = stripIdRef(requireAttr(inputEl, "source", `${ctx}/targets/input`));
        else if (semantic === "MORPH_WEIGHT") weightSourceId = stripIdRef(requireAttr(inputEl, "source", `${ctx}/targets/input`));
    }
    if (!targetSourceId) fail(`${ctx}/targets`, "缺少 semantic=\"MORPH_TARGET\" 的 input。");
    const targetSourceEl = findLocalSource(morphEl, targetSourceId, idIndex, `${ctx}/targets`);
    const targetNameSource = parseRawNameSource(targetSourceEl, `${ctx}/`, idIndex);
    const targetIds: string[] = [];
    for (let i = 0; i < targetNameSource.count; i++) {
        const rawName = targetNameSource.values[targetNameSource.offset + i * targetNameSource.stride];
        if (!rawName) fail(`${ctx}/targets`, `MORPH_TARGET 第 ${i} 项为空。`);
        targetIds.push(stripIdRef(rawName));
    }
    if (targetIds.length === 0) fail(`${ctx}/targets`, "MORPH_TARGET 不包含任何目标。");
    const weights: number[] = new Array(targetIds.length).fill(0);
    if (weightSourceId) {
        const weightSourceEl = findLocalSource(morphEl, weightSourceId, idIndex, `${ctx}/targets`);
        const weightSource = parseRawFloatSource(weightSourceEl, `${ctx}/`, idIndex, 1);
        const available = Math.min(weightSource.count, targetIds.length);
        if (weightSource.count < targetIds.length) {
            context.addWarning(
                `${ctx}: MORPH_WEIGHT 数量 ${weightSource.count} 少于目标数 ${targetIds.length}，缺失权重按 0 处理。`
            );
        }
        for (let i = 0; i < available; i++) weights[i] = readRawFloat(weightSource, i, 0);
    } else {
        context.addWarning(`${ctx}/targets: 缺少 semantic=\"MORPH_WEIGHT\" 的 input，默认权重按 0 处理。`);
    }
    const targetSources: MorphTemplate["targetSources"] = [];
    for (const targetId of targetIds) {
        let localSourceEl: XmlElement | undefined;
        for (const nested of morphEl.children) {
            if (nested.localName === "source" && attr(nested, "id") === targetId) {
                localSourceEl = nested;
                break;
            }
        }
        if (localSourceEl) {
            targetSources.push({
                kind: "inline",
                sourceId: targetId,
                source: parseRawFloatSource(localSourceEl, `${ctx}/`, idIndex, 3)
            });
        } else {
            targetSources.push({ kind: "reference", id: targetId });
        }
    }
    return { id: controllerId, method, targetIds, weights, targetSources };
}

/**
 * 解析 `library_controllers`：按 `<skin>`/`<morph>` 分派到 `parseSkinTemplate`/`parseMorphTemplate`，登记到 `context.controllers`，并在 `context.metadata.controllers` 写入摘要（类型、source、关节与顶点数或形变方法与目标数）。
 * @param root `<COLLADA>` 根元素。
 * @param context 解析上下文。
 */
function parseControllers(root: XmlElement, context: ParseContext): void {
    const idIndex = context.idIndex;
    for (const library of children(root, "library_controllers")) {
        for (const controllerEl of children(library, "controller")) {
            const id = requireAttr(controllerEl, "id", "library_controllers/controller");
            const name = optionalText(attr(controllerEl, "name"));
            const skinEl = child(controllerEl, "skin");
            const morphEl = child(controllerEl, "morph");
            const sourceEl = skinEl ?? morphEl;
            if (!sourceEl) {
                context.addWarning(`controller #${id}: 缺少 skin/morph 内容，已忽略。`);
                continue;
            }
            const sourceRef = stripIdRef(requireAttr(sourceEl, "source", `controller #${id}/${sourceEl.localName}`));
            if (skinEl) {
                const skin = parseSkinTemplate(id, skinEl, context, idIndex);
                if (name !== undefined) skin.name = name;
                context.controllers.set(id, {
                    id,
                    ...(name !== undefined ? { name } : {}),
                    type: "skin",
                    sourceRef,
                    skin
                });
            } else {
                const morph = parseMorphTemplate(id, morphEl!, context, idIndex);
                if (name !== undefined) morph.name = name;
                context.controllers.set(id, {
                    id,
                    ...(name !== undefined ? { name } : {}),
                    type: "morph",
                    sourceRef,
                    morph
                });
            }
        }
    }
    if (context.controllers.size > 0) {
        context.metadata.controllers = Array.from(context.controllers.values()).map(controller => ({
            id: controller.id,
            name: controller.name ?? controller.id,
            type: controller.type,
            source: controller.sourceRef,
            ...(controller.skin
                ? {
                    jointCount: controller.skin.jointNames.length,
                    vertexCount: controller.skin.vertexCount
                }
                : {}),
            ...(controller.morph
                ? {
                    morphMethod: controller.morph.method,
                    targetCount: controller.morph.targetIds.length
                }
                : {})
        }));
    }
}

interface ResolvedControllerChain {
    /**
     * 控制器链最终解析到的 geometry id。
     */
    geometryId: string;
    /**
     * 从起始 controller 沿 `sourceRef` 追溯到几何体的完整 controller 链（按追溯顺序）。
     */
    chain: ControllerInfo[];
    /**
     * `chain` 中类型为 `skin` 的 controller 子集（保持链顺序）。
     */
    skins: ControllerInfo[];
    /**
     * `chain` 中类型为 `morph` 的 controller 子集（保持链顺序）。
     */
    morphs: ControllerInfo[];
    /**
     * 控制器链上各 controller 的 id（按追溯顺序，不含最终 geometry）。
     */
    chainIds: string[];
}

/**
 * 从 `controllerId` 开始沿 `sourceRef` 逐级追溯，直到命中 geometry，返回链、id 列表及 skin/morph 子集；遇循环、缺失 controller、缺失或不支持的 geometry 时用 `label` 报错。
 * @param controllerId 起始 controller id（来自 `instance_controller`）。
 * @param context 解析上下文（使用 `controllers`、`geometries`、`unsupportedGeometries`）。
 * @param label 报错定位上下文。
 * @returns 解析出的控制器链结构。
 */
function resolveControllerChain(
    controllerId: string,
    context: ParseContext,
    label: string
): ResolvedControllerChain {
    const chain: ControllerInfo[] = [];
    const chainIds: string[] = [];
    const seen = new Set<string>();
    let current = controllerId;
    for (;;) {
        if (seen.has(current)) {
            fail(label, `controller 引用形成循环：${[...chainIds, current].join(" -> ")}。`);
        }
        const controller = context.controllers.get(current);
        if (!controller) fail(label, `instance_controller 引用不存在的 controller #${current}。`);
        seen.add(current);
        chainIds.push(current);
        chain.push(controller);
        const sourceId = controller.sourceRef;
        if (context.geometries.has(sourceId)) {
            return {
                geometryId: sourceId,
                chain,
                chainIds,
                skins: chain.filter(item => item.type === "skin"),
                morphs: chain.filter(item => item.type === "morph")
            };
        }
        if (context.unsupportedGeometries.has(sourceId)) {
            fail(
                label,
                `controller #${current} 引用的 geometry #${sourceId} 类型为 <${context.unsupportedGeometries.get(sourceId)}>，不支持。`
            );
        }
        if (context.controllers.has(sourceId)) {
            current = sourceId;
            continue;
        }
        fail(label, `controller #${current} 引用的 geometry/controller #${sourceId} 不存在。`);
    }
}

// ---------------------------------------------------------------------------
// 节点变换（COLLADA 列向量数学 → 本项目行向量数学）
// ---------------------------------------------------------------------------

type TransformKind = "matrix" | "translate" | "rotate" | "scale" | "skew" | "lookat";

interface NodeTransformItem {
    /**
     * 变换元素的类型：`matrix`、`translate`、`rotate`、`scale`、`skew` 或 `lookat`。
     */
    kind: TransformKind;
    /**
     * 变换元素的 `sid`（可选），用于动画通道寻址。
     */
    sid?: string;
    /**
     * 该变换解析出的原始浮点值数组（长度随类型不同，如 matrix 16、rotate 4）。
     */
    values: number[];
}

/** XML 中的 COLLADA 4x4 矩阵为行主序书写的列向量矩阵；转置为本项目行向量矩阵。
 * @param values XML 中按行书写的 16 个浮点数（语义为列向量矩阵）。
 */
function transposeXmlMatrix16(values: ArrayLike<number>): Float32Array {
    const rowMatrix = new Float32Array(16);
    for (let row = 0; row < 4; row++) {
        for (let col = 0; col < 4; col++) {
            rowMatrix[row * 4 + col] = values[col * 4 + row];
        }
    }
    return rowMatrix;
}

/**
 * 按文档顺序收集节点下的变换子元素，按类型校验浮点数个数（matrix 16、translate/scale 3、rotate 4、skew 7、lookat 9），保留可选 `sid`，忽略其它子元素。
 * @param nodeEl 含变换子元素的节点或操作数元素。
 * @param context 数值解析报错定位上下文。
 * @returns 按出现顺序排列的变换项数组。
 */
function parseNodeTransformItems(nodeEl: XmlElement, context: string): NodeTransformItem[] {
    const items: NodeTransformItem[] = [];
    for (const nested of nodeEl.children) {
        const kind = nested.localName as TransformKind;
        if (kind !== "matrix" && kind !== "translate" && kind !== "rotate" &&
            kind !== "scale" && kind !== "skew" && kind !== "lookat") {
            continue;
        }
        const expected = kind === "matrix" ? 16
            : kind === "translate" || kind === "scale" ? 3
                : kind === "rotate" ? 4
                    : kind === "skew" ? 7 : 9;
        const raw = parseFixedFloats(nested, expected, `${context}/${kind}`);
        const sid = optionalText(attr(nested, "sid"));
        items.push({
            kind,
            ...(sid !== undefined ? { sid } : {}),
            values: Array.from(raw)
        });
    }
    return items;
}

/**
 * 把单个变换项转成项目约定的行向量 4x4 矩阵：`matrix` 转置，`rotate` 轴角按度转弧度，`skew` 由角度正切及旋转/平移轴构造，`lookat` 生成视图矩阵；数值个数不符或轴/方向退化时报错。
 * @param item 待转换的变换项。
 * @param context 报错定位上下文。
 * @returns 行向量 4x4 变换矩阵。
 */
function transformItemToRowMatrix(item: NodeTransformItem, context: string): Float32Array {
    const values = item.values;
    switch (item.kind) {
        case "matrix":
            if (values.length !== 16) fail(context, `matrix 需要 16 个浮点数，实际为 ${values.length} 个。`);
            return transposeXmlMatrix16(values);
        case "translate":
            if (values.length < 3) fail(context, `translate 需要 3 个浮点数，实际为 ${values.length} 个。`);
            return translationMat4(values[0], values[1], values[2]);
        case "rotate": {
            if (values.length < 4) fail(context, `rotate 需要 4 个浮点数，实际为 ${values.length} 个。`);
            if (!(Math.hypot(values[0], values[1], values[2]) > 1e-30)) {
                fail(`${context}/rotate`, "旋转轴长度为零。");
            }
            return axisAngleMat4(values[0], values[1], values[2], values[3] * Math.PI / 180);
        }
        case "scale":
            if (values.length < 3) fail(context, `scale 需要 3 个浮点数，实际为 ${values.length} 个。`);
            return scaleMat4(values[0], values[1], values[2]);
        case "skew": {
            if (values.length < 7) fail(context, `skew 需要 7 个浮点数，实际为 ${values.length} 个。`);
            const angle = values[0] * Math.PI / 180;
            const rotationAxis: [number, number, number] = [values[1], values[2], values[3]];
            const translationAxis: [number, number, number] = [values[4], values[5], values[6]];
            if (!(Math.hypot(rotationAxis[0], rotationAxis[1], rotationAxis[2]) > 1e-30)) {
                fail(`${context}/skew`, "旋转轴长度为零。");
            }
            if (!(Math.hypot(translationAxis[0], translationAxis[1], translationAxis[2]) > 1e-30)) {
                fail(`${context}/skew`, "平移轴长度为零。");
            }
            const tangent = Math.tan(angle);
            if (!Number.isFinite(tangent)) fail(`${context}/skew`, "tan(angle) 非有限值。");
            const skewMatrix = Float32Array.from(IDENTITY_MAT4);
            for (let row = 0; row < 3; row++) {
                for (let col = 0; col < 3; col++) {
                    skewMatrix[row * 4 + col] +=
                        tangent * rotationAxis[row] * translationAxis[col];
                }
            }
            return skewMatrix;
        }
        case "lookat": {
            if (values.length < 9) fail(context, `lookat 需要 9 个浮点数，实际为 ${values.length} 个。`);
            const eye: [number, number, number] = [values[0], values[1], values[2]];
            const interest: [number, number, number] = [values[3], values[4], values[5]];
            const up: [number, number, number] = [values[6], values[7], values[8]];
            const forward = normalize3(
                interest[0] - eye[0],
                interest[1] - eye[1],
                interest[2] - eye[2],
                `${context}/lookat`
            );
            const sideRaw = cross3(forward, up);
            if (!(Math.hypot(sideRaw[0], sideRaw[1], sideRaw[2]) > 1e-30)) {
                fail(`${context}/lookat`, "interest 方向与 up 向量平行，lookat 退化。");
            }
            const side = normalize3(sideRaw[0], sideRaw[1], sideRaw[2], `${context}/lookat`);
            const trueUpRaw = cross3(side, forward);
            const trueUp = normalize3(trueUpRaw[0], trueUpRaw[1], trueUpRaw[2], `${context}/lookat`);
            // 对 GLU 风格列向量视图矩阵做转置：
            // eye -> 原点，interest -> (0,0,-d)，up -> +Y。
            return new Float32Array([
                side[0], trueUp[0], -forward[0], 0,
                side[1], trueUp[1], -forward[1], 0,
                side[2], trueUp[2], -forward[2], 0,
                -dot3(side, eye), -dot3(trueUp, eye), dot3(forward, eye), 1
            ]);
        }
    }
}

/**
 * 按出现顺序遍历 `items`，把每项转成矩阵后以 `multiplyMat4(matrix, local)` 逐个左乘累积（初始为单位矩阵），得到节点的局部 4x4 矩阵。
 * @param items 节点的有序变换项。
 * @param context 报错定位上下文。
 * @returns 合成后的局部矩阵。
 */
function computeLocalMatrixFromItems(items: NodeTransformItem[], context: string): Float32Array {
    let local: Float32Array = Float32Array.from(IDENTITY_MAT4);
    for (const item of items) {
        const matrix = transformItemToRowMatrix(item, context);
        local = multiplyMat4(matrix, local, new Float32Array(16));
    }
    return local;
}

// ---------------------------------------------------------------------------
// 网格克隆与世界变换烘焙
// ---------------------------------------------------------------------------

/**
 * 克隆模板网格并同步副本的扩展数据：复制自定义 `binormals`/`binormalSets` 与面上的 `binormalIndices`，并让各 set 首项与主数组引用同一份数据。
 * @param template 要克隆的源网格。
 * @param name 克隆网格的新名称。
 * @returns 拥有独立数据的网格副本。
 */
function cloneTemplateMesh(template: Mesh, name: string): Mesh {
    const clone = cloneMesh(template, name);
    const sourceAny = template as any;
    const cloneAny = clone as any;
    if (sourceAny.binormals instanceof Float32Array) {
        cloneAny.binormals = sourceAny.binormals.slice();
    }
    if (Array.isArray(sourceAny.binormalSets)) {
        cloneAny.binormalSets = sourceAny.binormalSets.map((set: any) => ({
            ...set,
            binormals: set.binormals.slice()
        }));
    }
    if (typeof sourceAny.binormalSetName === "string") {
        cloneAny.binormalSetName = sourceAny.binormalSetName;
    }
    if (Array.isArray(cloneAny.binormalSets) && cloneAny.binormals instanceof Float32Array) {
        cloneAny.binormalSets[0].binormals = cloneAny.binormals;
    }
    if (clone.uvSets && clone.uvSets.length > 0 && clone.textureCoordinates) {
        clone.uvSets[0].textureCoordinates = clone.textureCoordinates;
    }
    if (clone.normalSets && clone.normalSets.length > 0 && clone.normals) {
        clone.normalSets[0].normals = clone.normals;
    }
    if (clone.tangentSets && clone.tangentSets.length > 0 && clone.tangents) {
        clone.tangentSets[0].tangents = clone.tangents;
    }
    if (clone.colorSets && clone.colorSets.length > 0 && clone.colors) {
        clone.colorSets[0].colors = clone.colors;
        if (clone.colorAlphas) clone.colorSets[0].colorAlphas = clone.colorAlphas;
    }
    return clone;
}

/**
 * 把行向量 4x4 世界矩阵就地烘焙到网格：变换位置与切线（行列式为负时翻转切线 `w` 符号），用 `normalMatrix3Mat4` 的逆转置变换并归一化法线/副法线，同时变换 `morphTargets`；单位矩阵时直接返回。
 * @param mesh 待变换的网格（原地修改）。
 * @param matrix 行向量约定的 4x4 变换矩阵。
 */
function applyWorldTransform(mesh: Mesh, matrix: Float32Array): void {
    if (isIdentityMat4(matrix, 1e-7)) return;
    transformMeshInPlace(mesh, matrix);
    const normalMatrix = normalMatrix3Mat4(matrix);
    const transformNormalArray =
        /**
         * 用 `applyWorldTransform` 算出的法线矩阵变换并归一化每组法线，每 3 个分量一组、原地写回。
         * @param values 交错的法线数组（步长 3）。
         */
        (values: Float32Array): void => {
        for (let i = 0; i < values.length; i += 3) {
            const x = values[i], y = values[i + 1], z = values[i + 2];
            const nx = x * normalMatrix[0] + y * normalMatrix[3] + z * normalMatrix[6];
            const ny = x * normalMatrix[1] + y * normalMatrix[4] + z * normalMatrix[7];
            const nz = x * normalMatrix[2] + y * normalMatrix[5] + z * normalMatrix[8];
            const len = Math.hypot(nx, ny, nz) || 1;
            values[i] = nx / len;
            values[i + 1] = ny / len;
            values[i + 2] = nz / len;
        }
    };
    const seenNormals = new Set<Float32Array>();
    if (mesh.normals) seenNormals.add(mesh.normals);
    if (mesh.normalSets) {
        for (const set of mesh.normalSets) {
            if (!seenNormals.has(set.normals)) {
                seenNormals.add(set.normals);
                transformNormalArray(set.normals);
            }
        }
    }
    const tangentWSign = determinantMat4(matrix) < 0 ? -1 : 1;
    const transformTangentArray =
        /**
         * 用世界矩阵的线性部分变换并归一化每组切线，并在矩阵行列式为负时翻转每条切线的手性 `w`（每 4 个分量一组、原地写回）。
         * @param values 交错的切线数组（xyz 加手性 w，步长 4）。
         */
        (values: Float32Array): void => {
        for (let i = 0; i < values.length; i += 4) {
            const x = values[i], y = values[i + 1], z = values[i + 2];
            const tx = x * matrix[0] + y * matrix[4] + z * matrix[8];
            const ty = x * matrix[1] + y * matrix[5] + z * matrix[9];
            const tz = x * matrix[2] + y * matrix[6] + z * matrix[10];
            const len = Math.hypot(tx, ty, tz) || 1;
            values[i] = tx / len;
            values[i + 1] = ty / len;
            values[i + 2] = tz / len;
            values[i + 3] *= tangentWSign;
        }
    };
    const seenTangents = new Set<Float32Array>();
    if (mesh.tangents) seenTangents.add(mesh.tangents);
    if (mesh.tangentSets) {
        for (const set of mesh.tangentSets) {
            if (!seenTangents.has(set.tangents)) {
                seenTangents.add(set.tangents);
                transformTangentArray(set.tangents);
            }
        }
    }
    const transformBinormalArray =
        /**
         * 用世界矩阵的线性部分变换并归一化每组副法线（每 3 个分量一组、原地写回）；长度不大于 1e-30 的向量保持原值。
         * @param values 交错的副法线数组（步长 3）。
         */
        (values: Float32Array): void => {
        for (let i = 0; i < values.length; i += 3) {
            const x = values[i], y = values[i + 1], z = values[i + 2];
            const nx = x * matrix[0] + y * matrix[4] + z * matrix[8];
            const ny = x * matrix[1] + y * matrix[5] + z * matrix[9];
            const nz = x * matrix[2] + y * matrix[6] + z * matrix[10];
            const len = Math.hypot(nx, ny, nz);
            if (len > 1e-30) {
                values[i] = nx / len;
                values[i + 1] = ny / len;
                values[i + 2] = nz / len;
            }
        }
    };
    const seenBinormals = new Set<Float32Array>();
    const extended = mesh as any;
    if (extended.binormals instanceof Float32Array) {
        seenBinormals.add(extended.binormals);
        transformBinormalArray(extended.binormals);
    }
    if (Array.isArray(extended.binormalSets)) {
        for (const set of extended.binormalSets) {
            if (set.binormals instanceof Float32Array && !seenBinormals.has(set.binormals)) {
                seenBinormals.add(set.binormals);
                transformBinormalArray(set.binormals);
            }
        }
    }
    if (mesh.morphTargets) {
        for (const target of mesh.morphTargets) {
            if (target.positions) {
                const arr = target.positions;
                for (let i = 0; i < arr.length; i += 3) {
                    const x = arr[i], y = arr[i + 1], z = arr[i + 2];
                    arr[i] = x * matrix[0] + y * matrix[4] + z * matrix[8];
                    arr[i + 1] = x * matrix[1] + y * matrix[5] + z * matrix[9];
                    arr[i + 2] = x * matrix[2] + y * matrix[6] + z * matrix[10];
                }
            }
            if (target.normals) {
                const arr = target.normals;
                for (let i = 0; i < arr.length; i += 3) {
                    const x = arr[i], y = arr[i + 1], z = arr[i + 2];
                    arr[i] = x * normalMatrix[0] + y * normalMatrix[3] + z * normalMatrix[6];
                    arr[i + 1] = x * normalMatrix[1] + y * normalMatrix[4] + z * normalMatrix[7];
                    arr[i + 2] = x * normalMatrix[2] + y * normalMatrix[5] + z * normalMatrix[8];
                }
            }
            if (target.tangents) {
                const arr = target.tangents;
                for (let i = 0; i < arr.length; i += 4) {
                    const x = arr[i], y = arr[i + 1], z = arr[i + 2];
                    arr[i] = x * matrix[0] + y * matrix[4] + z * matrix[8];
                    arr[i + 1] = x * matrix[1] + y * matrix[5] + z * matrix[9];
                    arr[i + 2] = x * matrix[2] + y * matrix[6] + z * matrix[10];
                    arr[i + 3] *= tangentWSign;
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// 材质绑定与场景实例化
// ---------------------------------------------------------------------------

/**
 * 解析材质符号最终写入 `Face.material` 的材质名：优先取 `bindings` 中 `symbol` 的绑定结果，其次用 `context.materialNameById` 把 id 转成材质名，均未命中则保留原符号；若 `model.materials` 尚无该键，会注册仅含 `name` 的占位材质（标记 `daePlaceholder`）并记录警告。
 * @param symbol 几何体 primitive 上声明的材质符号（`<triangles material="...">` 的值）。
 * @param bindings 当前实例的 `bind_material` 绑定表，键为材质符号、值为 `instance_material` 解析出的目标材质名。
 * @param context 解析上下文，提供 `materialNameById`、可写的 `model.materials` 以及 `addWarning`。
 * @returns 最终应写入面的 `material` 字段、且已存在于 `model.materials` 的材质名。
 */
function resolveMaterialSymbol(
    symbol: string,
    bindings: Map<string, string>,
    context: ParseContext
): string {
    const bound = bindings.get(symbol);
    const resolved = bound ?? context.materialNameById.get(symbol) ?? symbol;
    if (!Object.prototype.hasOwnProperty.call(context.model.materials, resolved)) {
        // 与 3DS 一致：缺失材质注册仅含名称的占位材质，保证 Face.material 不悬空。
        const placeholder: Material = { name: resolved };
        (placeholder as any).daePlaceholder = true;
        Object.defineProperty(context.model.materials, resolved, {
            value: placeholder,
            enumerable: true,
            configurable: true,
            writable: true
        });
        context.addWarning(
            bound !== undefined
                ? `instance_material symbol="${symbol}" 绑定的材质名称 "${resolved}" 未找到材质，已注册仅含名称的占位材质。`
                : `primitive 材质 symbol "${symbol}" 未绑定且未找到材质，已注册仅含名称的占位材质。`
        );
    }
    return resolved;
}

/**
 * 按实例缓存材质符号的最终解析结果；第一次仍调用 resolveMaterialSymbol 完成占位材质注册和警告，后续相同符号直接复用。
 * @param symbol 几何体 primitive 上声明的材质符号。
 * @param bindings 当前实例的材质绑定表。
 * @param context 解析上下文。
 * @param cache 本次实例内 symbol → 最终材质名的缓存。
 * @returns 最终材质名。
 */
function resolveMaterialSymbolCached(
    symbol: string,
    bindings: Map<string, string>,
    context: ParseContext,
    cache: Map<string, string>
): string {
    let resolved = cache.get(symbol);
    if (resolved === undefined) {
        resolved = resolveMaterialSymbol(symbol, bindings, context);
        cache.set(symbol, resolved);
    }
    return resolved;
}

/**
 * 从 `<instance_geometry>` 或 `<instance_controller>` 下读取 `<bind_material>/<technique_common>/<instance_material>`，构建 `symbol` 到材质名的绑定表；缺少 `symbol` 或 `target` 会调用 `fail` 报错，`target` 去掉 `#` 后优先经 `context.materialNameById` 解析，其次认可 `model.materials` 中已有键，未找到时记录警告并沿用 target 文本。
 * @param instanceEl 承载 `bind_material` 的实例元素（`instance_geometry` 或 `instance_controller`）。
 * @param context 解析上下文，用于按 id 查材质名、检查 `model.materials` 并记录警告。
 * @param label 诊断标签前缀，指出当前实例所在的节点与几何/控制器，用于错误和警告定位。
 * @returns `symbol → 材质名` 的映射；实例没有 `bind_material` 或 `technique_common` 时返回空 `Map`。
 */
function parseBindMaterial(
    instanceEl: XmlElement,
    context: ParseContext,
    label: string
): Map<string, string> {
    const result = new Map<string, string>();
    const bindMaterial = child(instanceEl, "bind_material");
    if (!bindMaterial) return result;
    const techniqueCommon = child(bindMaterial, "technique_common");
    if (!techniqueCommon) return result;
    for (const instanceMaterial of children(techniqueCommon, "instance_material")) {
        const symbol = attr(instanceMaterial, "symbol");
        const target = attr(instanceMaterial, "target");
        if (!symbol || symbol.length === 0) fail(`${label}/bind_material`, "instance_material 缺少 symbol。");
        if (!target || target.length === 0) fail(`${label}/bind_material`, `instance_material symbol="${symbol}" 缺少 target。`);
        const targetId = stripIdRef(target);
        const resolvedName = context.materialNameById.get(targetId)
            ?? (Object.prototype.hasOwnProperty.call(context.model.materials, targetId) ? targetId : undefined);
        if (resolvedName === undefined) {
            context.addWarning(`${label}: instance_material symbol="${symbol}" 的 target="${target}" 未找到材质，保留 target 名称。`);
            result.set(symbol, targetId);
        } else {
            result.set(symbol, resolvedName);
        }
    }
    return result;
}

/**
 * 克隆几何模板生成一个场景网格实例：按模板 id 分配唯一网格名（首次用原名，之后追加 `#2`、`#3`…），用 `bindings` 解析各面材质符号，对克隆网格应用世界变换 `world` 后追加到 `context.model.meshes`，返回新网格索引。
 * @param template 要实例化的几何模板，包含模板 `Mesh`、id、显示名与原始顶点映射。
 * @param bindings 该实例的 `symbol → 材质名` 绑定表；没有 `bind_material` 时传空 `Map`。
 * @param world 16 元素行向量约定的世界变换矩阵，用于就地烘焙顶点位置、法线、切线与 morph 增量。
 * @param context 解析上下文，提供网格名计数、材质解析/占位注册和目标模型。
 * @returns 新网格在 `context.model.meshes` 中的索引。
 */
function instantiateGeometry(
    template: GeometryTemplate,
    bindings: Map<string, string>,
    world: Float32Array,
    context: ParseContext
): number {
    const count = context.meshNameCounts.get(template.id) ?? 0;
    context.meshNameCounts.set(template.id, count + 1);
    const meshName = count === 0 ? template.name : `${template.name}#${count + 1}`;
    const clone = cloneTemplateMesh(template.mesh, meshName);
    const materialSymbolCache = new Map<string, string>();
    for (const face of clone.faces) {
        if (face.material !== undefined) {
            face.material = resolveMaterialSymbolCached(face.material, bindings, context, materialSymbolCache);
        }
    }
    applyWorldTransform(clone, world);
    const index = context.model.meshes.length;
    context.model.meshes.push(clone);
    return index;
}

/**
 * 当 `visual_scene` 没有实例化出任何网格但文档存在 `library_geometries` 时的兜底：设置 `metadata.fallbackUninstantiatedGeometries` 并告警，随后对每个几何模板以单位矩阵和空材质绑定调用 `instantiateGeometry`，为每个网格生成类型为 `GEOMETRY`、id 为 `geometry:<id>` 的根级节点并覆盖写入 `context.model.nodes`。
 * @param context 解析上下文；遍历 `context.geometries`，向 `context.model.meshes` 与 `context.model.nodes` 写入兜底结果。
 */
function instantiateFallbackGeometries(context: ParseContext): void {
    const identity = Float32Array.from(IDENTITY_MAT4);
    const nodes: SceneNode[] = [];
    context.metadata.fallbackUninstantiatedGeometries = true;
    context.addWarning("未找到可用的 visual_scene 几何实例；已按单位变换输出 library_geometries 中的全部几何。");
    for (const template of context.geometries.values()) {
        const meshIndex = instantiateGeometry(template, new Map(), identity, context);
        nodes.push({
            id: `geometry:${template.id}`,
            name: template.name,
            type: "GEOMETRY",
            localTransform: Float32Array.from(identity),
            worldTransform: Float32Array.from(identity),
            meshIndex,
            meshWorldTransform: Float32Array.from(identity)
        });
    }
    context.model.nodes = nodes;
}

/**
 * 把 16 个数值组成的扁平数组按行主序（`m11` 到 `m44`）封装为 `@jyostudio/math` 的 `Matrix` 实例。
 * @param values 长度至少 16 的行主序矩阵元素数组（如 `Float32Array` 世界矩阵）。
 * @returns 包含这 16 个元素的新 `Matrix` 对象。
 */
function matrixFromFlatArray(values: ArrayLike<number>): Matrix {
    return new Matrix(
        values[0], values[1], values[2], values[3],
        values[4], values[5], values[6], values[7],
        values[8], values[9], values[10], values[11],
        values[12], values[13], values[14], values[15]
    );
}

/**
 * 为几何模板的又一个实例分配唯一网格名：用 `context.meshNameCounts` 按模板 id 计数，首次返回 `template.name`，后续实例返回 `${name}#${count + 1}`。
 * @param context 解析上下文；其 `meshNameCounts` 记录每个几何模板已分配的实例数，会被本函数递增。
 * @param template 几何模板；以其 `id` 作为计数键、`name` 作为名称基干。
 * @returns 该实例的网格名（首次与模板名相同，后续带 `#N` 后缀）。
 */
function allocateMeshName(context: ParseContext, template: GeometryTemplate): string {
    const count = context.meshNameCounts.get(template.id) ?? 0;
    context.meshNameCounts.set(template.id, count + 1);
    return count === 0 ? template.name : `${template.name}#${count + 1}`;
}

/**
 * 读取一个 morph 目标在原始顶点层面的位置数据（长度 `rawVertexCount * 3` 的 `Float64Array`）。内联来源按 `componentCount` 分情况逐顶点读取 XYZ 或按扁平序列读取并校验数量；引用来源解析 geometry 或 controller 链，要求其原始顶点数与基础几何一致并返回 `basePositions` 副本。无基础顶点、数量不足、顶点数不一致或目标无法解析时调用 `fail` 抛错。
 * @param targetSource `MorphTemplate.targetSources` 中的一项，`inline` 类型携带 source，`reference` 类型携带 geometry/controller id。
 * @param template 基础几何模板，提供 `rawVertexCount` 作为读取长度和一致性校验基准。
 * @param context 解析上下文，用于访问 `context.geometries`/`context.controllers` 并解析引用目标。
 * @param label 错误信息中的定位标签，调用方会拼入 controller 与目标 id。
 * @returns 按原始顶点索引排列的 XYZ 位置数组副本，每个原始顶点占 3 个连续浮点数。
 */
function readMorphTargetRawPositions(
    targetSource: MorphTemplate["targetSources"][number],
    template: GeometryTemplate,
    context: ParseContext,
    label: string
): Float64Array {
    const rawCount = template.rawVertexCount;
    if (rawCount === 0) fail(label, "基础几何体没有可用于 morph 的顶点。");
    if (targetSource.kind === "inline") {
        const source = targetSource.source;
        const result = new Float64Array(rawCount * 3);
        if (source.componentCount >= 3) {
            if (source.count < rawCount) {
                fail(label, `morph 目标 source #${source.id} 的 count=${source.count} 少于基础几何顶点数 ${rawCount}。`);
            }
            for (let i = 0; i < rawCount; i++) {
                result[i * 3] = readRawFloat(source, i, 0);
                result[i * 3 + 1] = readRawFloat(source, i, 1);
                result[i * 3 + 2] = readRawFloat(source, i, 2);
            }
        } else {
            if (source.count * source.componentCount < rawCount * 3) {
                fail(label, `morph 目标 source #${source.id} 数据量不足（需要 ${rawCount * 3} 个浮点数）。`);
            }
            for (let i = 0; i < rawCount * 3; i++) {
                result[i] = readRawFloat(source, i, 0);
            }
        }
        return result;
    }
    const id = targetSource.id;
    let targetTemplate: GeometryTemplate | undefined = context.geometries.get(id);
    if (!targetTemplate && context.controllers.has(id)) {
        const chain = resolveControllerChain(id, context, label);
        targetTemplate = context.geometries.get(chain.geometryId);
    }
    if (!targetTemplate) {
        fail(label, `morph 目标 "${id}" 既不是内联 source，也不是可解析的 geometry/controller。`);
    }
    if (targetTemplate.rawVertexCount !== rawCount) {
        fail(
            label,
            `morph 目标 "${id}" 的顶点数 ${targetTemplate.rawVertexCount} 与基础几何顶点数 ${rawCount} 不一致。`
        );
    }
    return targetTemplate.basePositions.slice();
}

/**
 * 把 controller 链中各 morph 控制器的目标写入输出网格：逐目标读取原始位置，按 `template.outputToRawVertex` 映射到去重后的输出顶点，`RELATIVE` 方法直接采用目标位置，非 `RELATIVE`（即 `NORMALIZED`）则减去基础位置得到位移；默认权重取 `morph.weights[t]`（缺省 0），有目标时写入 `mesh.morphTargets`。
 * @param mesh 已克隆的输出 `Mesh`，函数会在存在目标时为其设置 `morphTargets`。
 * @param template 基础几何模板，提供 `rawVertexCount`、`basePositions` 与 `outputToRawVertex` 映射。
 * @param chain 解析后的 controller 链，其中 `morphs` 列出链上所有 morph 控制器。
 * @param context 解析上下文，用于解析目标 source 或 geometry/controller 并记录警告。
 * @param label 传给底层读取与报错的定位标签，通常包含节点和 controller 信息。
 */
function applyMorphControllersToMesh(
    mesh: Mesh,
    template: GeometryTemplate,
    chain: ResolvedControllerChain,
    context: ParseContext,
    label: string
): void {
    if (chain.morphs.length === 0) return;
    const targets: MorphTarget[] = [];
    const rawCount = template.rawVertexCount;
    const outputVertexCount = mesh.vertices.length / 4;
    for (const controller of chain.morphs) {
        const morph = controller.morph!;
        for (let t = 0; t < morph.targetSources.length; t++) {
            const targetId = morph.targetIds[t];
            const rawPositions = readMorphTargetRawPositions(
                morph.targetSources[t],
                template,
                context,
                `${label}/morph#${controller.id}/target#${targetId}`
            );
            const delta = new Float32Array(outputVertexCount * 3);
            for (let v = 0; v < outputVertexCount; v++) {
                const raw = template.outputToRawVertex[v];
                if (raw === undefined || raw < 0 || raw >= rawCount) continue;
                for (let k = 0; k < 3; k++) {
                    const baseValue = template.basePositions[raw * 3 + k];
                    const targetValue = rawPositions[raw * 3 + k];
                    delta[v * 3 + k] = morph.method === "RELATIVE"
                        ? targetValue
                        : targetValue - baseValue;
                }
            }
            targets.push({
                name: targetId,
                channel: targetId,
                weight: morph.weights[t] ?? 0,
                positions: delta
            });
        }
    }
    if (targets.length > 0) mesh.morphTargets = targets;
}

interface DaeSkinFullInfluences {
    /**
     * 完整影响表的顶点偏移（CSR），长度 `输出顶点数 + 1`；第 v 个顶点的完整影响项位于 `jointOffsets[v]` 到 `jointOffsets[v+1] - 1`。
     */
    jointOffsets: Uint32Array;
    /**
     * 每个完整影响项对应的全局关节槽索引（`Int32Array`），`-1` 表示 `JOINT=-1` 的绑定形状（未蒙皮）余量；与 `jointWeights`、`rawJointWeights` 按位置对齐。
     */
    jointIndices: Int32Array;
    /**
     * 每个完整影响项按“全部权重（含绑定形状）”归一化后的权重（`Float32Array`），同一顶点各项之和为 1。
     */
    jointWeights: Float32Array;
    /**
     * 每个完整影响项的原始权重（`Float32Array`，未归一化，取自 WEIGHT source），与 `jointIndices` 按位置对齐，包含 JOINT=-1 的绑定形状权重。
     */
    rawJointWeights: Float32Array;
    /**
     * 每个输出顶点来自 `JOINT=-1` 的原始权重之和（`Float32Array`，长度 V，未归一化，无绑定形状影响的顶点为 0）。
     */
    bindShapeWeight: Float32Array;
    /**
     * 每个输出顶点绑定形状余量按总权重（含所有关节与绑定形状）归一化后的权重（`Float32Array`，长度 V，无余量时为 0）。
     */
    bindShapeNormalizedWeight: Float32Array;
    /**
     * 全部输出顶点的完整影响条目总数（含 `JOINT=-1` 项，等于 `jointIndices.length`）。
     */
    influenceCount: number;
    /**
     * 单个输出顶点在完整影响集中拥有的最大影响数（含绑定形状项、只计正权重）。
     */
    maxInfluencesPerVertex: number;
    /**
     * 归一化策略标记，固定为 `all-influences-including-bind-shape`，表示权重按含绑定形状的全部影响归一化。
     */
    normalized: "all-influences-including-bind-shape";
    /**
     * 绑定形状余量在 `jointIndices` 中使用的哨兵索引，固定为 `-1`。
     */
    bindShapeJointIndex: -1;
}

interface ComputedDaeSkinLayer {
    /**
     * 本层权重来自的 skin 控制器 id。
     */
    controllerId: string;
    /**
     * core top-4 影响表的顶点偏移（CSR），长度 `输出顶点数 + 1`，用于索引 `jointIndices`/`jointWeights`。
     */
    jointOffsets: Uint32Array;
    /**
     * core top-4 影响的全局关节槽索引（`Uint32Array`，仅有效关节，不含 JOINT=-1），每顶点按权重降序最多 4 项。
     */
    jointIndices: Uint32Array;
    /**
     * core top-4 影响的权重（`Float32Array`），在有效关节内按权重降序截断后重新归一化，同一顶点之和为 1。
     */
    jointWeights: Float32Array;
    /**
     * 该层未截断的完整影响表（保留文档顺序、全部关节与 `JOINT=-1` 绑定形状项），供精确蒙皮和诊断使用。
     */
    fullInfluences: DaeSkinFullInfluences;
    /**
     * 每个输出顶点的归一化绑定形状余量权重（`Float32Array`，长度 V，原始绑定形状权重除以含绑定形状的总权重）。
     */
    bindShapeWeights: Float32Array;
    /**
     * 每个输出顶点的原始绑定形状权重（`Float32Array`，长度 V，为 JOINT=-1 项权重之和，未归一化）。
     */
    bindShapeRawWeights: Float32Array;
    /**
     * 超出 core top-4 被丢弃的额外影响项的顶点偏移（CSR），长度 `输出顶点数 + 1`。
     */
    extraJointOffsets: Uint32Array;
    /**
     * 超出 core top-4 被丢弃的有效关节影响对应的全局关节槽索引（`Uint32Array`）。
     */
    extraJointIndices: Uint32Array;
    /**
     * 超出 core top-4 的额外关节影响权重（`Float32Array`），按含绑定形状的总权重归一化，与 `extraJointIndices` 对齐。
     */
    extraJointWeights: Float32Array;
    /**
     * 本层解析与截断的统计计数（截断影响数、绑定形状顶点数、完整影响数等），同时用于实例摘要和 warning 判定。
     */
    stats: {
        /**
         * 因超过 `MAX_SKIN_INFLUENCES`（4）个有效关节影响而被 core top-4 截断的总影响条目数。
         */
        truncatedInfluences: number;
        /**
         * 写入 `extraJointIndices`/`extraJointWeights` 的额外影响条目总数，当前与 `truncatedInfluences` 数值一致。
         */
        extraInfluenceCount: number;
        /**
         * 所有输出顶点中权重为正的 `JOINT=-1` 绑定形状影响条目总数。
         */
        bindShapeInfluences: number;
        /**
         * 存在正绑定形状权重的输出顶点数量。
         */
        bindShapeVertices: number;
        /**
         * 没有任何有效关节权重、仅含绑定形状权重而在 core top-4 中回退为关节 0（权重 1）的输出顶点数。
         */
        bindShapeOnlyVertices: number;
        /**
         * 本层所有输出顶点的完整影响条目总数（含绑定形状项）。
         */
        fullInfluenceCount: number;
        /**
         * 单个输出顶点在完整影响集中的最大影响条目数（含绑定形状项）。
         */
        maxInfluencesFull: number;
        /**
         * 单个输出顶点在截断前拥有的最大有效关节影响数（只计正权重、不含绑定形状项）。
         */
        maxJointInfluencesRaw: number;
    };
}

/**
 * 为一个 skin 控制器层计算输出顶点的蒙皮权重表：校验 `skin.vertexCount` 与几何原始顶点数一致，按 `outputToRawVertex` 把每个输出顶点映射回 `<vertex_weights>`，读取并校验 JOINT/WEIGHT（权重须非负有限、索引不越界），把 `JOINT=-1` 累计为绑定形状余量；随后生成按权重降序、仅有效关节并重归一化的 core top-4（`jointOffsets`/`jointIndices`/`jointWeights`），同时输出未截断的 `fullInfluences`、被截断的 `extraJoint*` 与统计数据。
 * @param controllerId 当前 skin 控制器的 id，用于错误定位和结果标识。
 * @param skin 解析后的 `SkinTemplate`，提供 `vertex_weights` 的 vcount/v、JOINT/WEIGHT 输入及各权重 source。
 * @param template 基础几何模板，提供 `rawVertexCount` 与输出顶点到原始顶点的 `outputToRawVertex` 映射。
 * @param mesh 已构建的输出网格，函数以 `mesh.vertices.length / 4` 确定输出顶点数。
 * @param resolved 该控制器的关节解析表，主要用 `localToGlobal` 把局部关节索引转成全局关节槽。
 * @param state 场景状态；为统一层计算签名而保留，当前实现未直接读取。
 * @param context 解析上下文；为统一层计算签名而保留，当前实现未直接使用（错误通过 `fail` 抛出）。
 * @returns 该层的 core top-4、完整影响、额外影响、绑定形状权重与统计信息组成的 `ComputedDaeSkinLayer`。
 */
function computeDaeSkinLayer(
    controllerId: string,
    skin: SkinTemplate,
    template: GeometryTemplate,
    mesh: Mesh,
    resolved: ResolvedSkinTable,
    state: SceneState,
    context: ParseContext
): ComputedDaeSkinLayer {
    const rawVertexCount = template.rawVertexCount;
    if (skin.vertexCount !== rawVertexCount) {
        fail(
            `controller #${controllerId}/skin`,
            `vertex_weights count=${skin.vertexCount} 与几何体 #${template.id} 的原始顶点数 ${rawVertexCount} 不一致。`
        );
    }
    const prefix = new Uint32Array(skin.vcount.length + 1);
    for (let i = 0; i < skin.vcount.length; i++) prefix[i + 1] = prefix[i] + skin.vcount[i];
    const vertexCount = mesh.vertices.length / 4;
    const offsets = new Uint32Array(vertexCount + 1);
    const indices: number[] = [];
    const weights: number[] = [];
    const fullOffsets = new Uint32Array(vertexCount + 1);
    const fullIndices: number[] = [];
    const fullWeights: number[] = [];
    const fullRawWeights: number[] = [];
    const extraOffsets = new Uint32Array(vertexCount + 1);
    const extraIndices: number[] = [];
    const extraWeights: number[] = [];
    const bindShapeWeights = new Float32Array(vertexCount);
    const bindShapeRawWeights = new Float32Array(vertexCount);
    let truncatedInfluences = 0;
    let extraInfluenceCount = 0;
    let bindShapeInfluences = 0;
    let bindShapeVertices = 0;
    let bindShapeOnlyVertices = 0;
    let fullInfluenceCount = 0;
    let maxInfluencesFull = 0;
    let maxJointInfluencesRaw = 0;
    const pairCount = Math.min(skin.jointInputs.length, skin.weightInputs.length);
    for (let v = 0; v < vertexCount; v++) {
        offsets[v] = indices.length;
        fullOffsets[v] = fullIndices.length;
        extraOffsets[v] = extraIndices.length;
        const raw = template.outputToRawVertex[v];
        if (raw === undefined || raw < 0 || raw >= rawVertexCount) {
            fail(
                `controller #${controllerId}/skin`,
                `输出顶点 ${v} 无法映射回原始顶点索引（原始顶点数 ${rawVertexCount}）。`
            );
        }
        const start = prefix[raw];
        const end = prefix[raw + 1];
        const jointCandidates: Array<{
            /**
             * 该条有效影响对应的局部关节索引（0 起始，指向当前 skin 的 `jointNames`）；`-1` 绑定形状项和越界索引已在入队前过滤或报错。
             */
            joint: number;
            /**
             * 该条影响的原始非负权重，从 WEIGHT source 读取，尚未归一化。
             */
            weight: number;
        }> = [];
        const allRaw: Array<{
            /**
             * 文档顺序中的原始关节索引：`-1` 表示绑定形状（JOINT=-1）项，非负值指向局部关节。
             */
            joint: number;
            /**
             * 文档顺序中该影响项的原始非负权重，`-1` 项也计入总权重供归一化。
             */
            weight: number;
        }> = [];
        let bindShapeWeight = 0;
        for (let k = start; k < end; k++) {
            const row = k * skin.stride;
            for (let p = 0; p < pairCount; p++) {
                const jointValue = skin.v[row + skin.jointInputs[p].offset];
                const weightIndex = skin.v[row + skin.weightInputs[p].offset];
                const weightSource = skin.pairedWeightSources?.[p] ?? skin.weightSource;
                if (!Number.isInteger(weightIndex) || weightIndex < 0 || weightIndex >= weightSource.count) {
                    fail(
                        `controller #${controllerId}/skin`,
                        `顶点 ${raw} 的 WEIGHT 索引越界：${weightIndex}（weight source 数量 ${weightSource.count}）。`
                    );
                }
                const weight = readRawFloat(weightSource, weightIndex, 0);
                if (!Number.isFinite(weight) || weight < 0) {
                    fail(
                        `controller #${controllerId}/skin`,
                        `顶点 ${raw} 的权重必须是非负有限数，实际为 ${weight}。`
                    );
                }
                if (jointValue === -1) {
                    if (weight > 0) {
                        bindShapeWeight += weight;
                        bindShapeInfluences++;
                        allRaw.push({ joint: -1, weight });
                    }
                    continue;
                }
                if (jointValue < 0 || jointValue >= resolved.localToGlobal.length) {
                    fail(
                        `controller #${controllerId}/skin`,
                        `顶点 ${raw} 的关节索引越界：${jointValue}（skin 关节数 ${resolved.localToGlobal.length}）。`
                    );
                }
                if (weight > 0) {
                    jointCandidates.push({ joint: jointValue, weight });
                    allRaw.push({ joint: jointValue, weight });
                }
            }
        }
        let totalRawWeight = bindShapeWeight;
        for (const candidate of jointCandidates) totalRawWeight += candidate.weight;
        if (!(totalRawWeight > 0) || !Number.isFinite(totalRawWeight)) {
            fail(`controller #${controllerId}/skin`, `顶点 ${raw} 的蒙皮权重和为 0，无法归一化。`);
        }
        // 完整影响：保留文档顺序、全部关节（不截断至 4）与 JOINT=-1 绑定形状项，按总权重归一化。
        for (const entry of allRaw) {
            fullIndices.push(entry.joint === -1 ? -1 : resolved.localToGlobal[entry.joint]);
            fullWeights.push(entry.weight / totalRawWeight);
            fullRawWeights.push(entry.weight);
        }
        fullInfluenceCount += allRaw.length;
        if (allRaw.length > maxInfluencesFull) maxInfluencesFull = allRaw.length;
        if (jointCandidates.length > maxJointInfluencesRaw) maxJointInfluencesRaw = jointCandidates.length;
        if (bindShapeWeight > 0) {
            bindShapeVertices++;
            bindShapeWeights[v] = bindShapeWeight / totalRawWeight;
            bindShapeRawWeights[v] = bindShapeWeight;
        }

        // core top-4：仅有效关节，按权重降序截断并重归一化（保持既有契约）。
        const sorted = jointCandidates.slice().sort((a, b) => b.weight - a.weight);
        const core = sorted.slice(0, MAX_SKIN_INFLUENCES);
        if (sorted.length > MAX_SKIN_INFLUENCES) {
            const dropped = sorted.slice(MAX_SKIN_INFLUENCES);
            truncatedInfluences += dropped.length;
            extraInfluenceCount += dropped.length;
            for (const candidate of dropped) {
                extraIndices.push(resolved.localToGlobal[candidate.joint]);
                extraWeights.push(candidate.weight / totalRawWeight);
            }
        }
        if (core.length === 0) {
            if (bindShapeWeight > 0) {
                core.push({ joint: 0, weight: 1 });
                bindShapeOnlyVertices++;
            } else {
                fail(
                    `controller #${controllerId}/skin`,
                    `顶点 ${raw} 的蒙皮权重和为 0，无法归一化。`
                );
            }
        }
        let coreSum = 0;
        for (const candidate of core) coreSum += candidate.weight;
        if (!(coreSum > 0) || !Number.isFinite(coreSum)) {
            fail(`controller #${controllerId}/skin`, `顶点 ${raw} 的蒙皮权重和非法：${coreSum}。`);
        }
        for (const candidate of core) {
            indices.push(resolved.localToGlobal[candidate.joint]);
            weights.push(candidate.weight / coreSum);
        }
    }
    offsets[vertexCount] = indices.length;
    fullOffsets[vertexCount] = fullIndices.length;
    extraOffsets[vertexCount] = extraIndices.length;
    return {
        controllerId,
        jointOffsets: offsets,
        jointIndices: Uint32Array.from(indices),
        jointWeights: Float32Array.from(weights),
        fullInfluences: {
            jointOffsets: fullOffsets,
            jointIndices: Int32Array.from(fullIndices),
            jointWeights: Float32Array.from(fullWeights),
            rawJointWeights: Float32Array.from(fullRawWeights),
            bindShapeWeight: bindShapeRawWeights.slice(),
            bindShapeNormalizedWeight: bindShapeWeights.slice(),
            influenceCount: fullInfluenceCount,
            maxInfluencesPerVertex: maxInfluencesFull,
            normalized: "all-influences-including-bind-shape",
            bindShapeJointIndex: -1
        },
        bindShapeWeights,
        bindShapeRawWeights,
        extraJointOffsets: extraOffsets,
        extraJointIndices: Uint32Array.from(extraIndices),
        extraJointWeights: Float32Array.from(extraWeights),
        stats: {
            truncatedInfluences,
            extraInfluenceCount,
            bindShapeInfluences,
            bindShapeVertices,
            bindShapeOnlyVertices,
            fullInfluenceCount,
            maxInfluencesFull,
            maxJointInfluencesRaw
        }
    };
}

/**
 * 在场景节点全部建立后完成所有待处理 skin：按 sid/id/name（含 `/` 作用域尾段回退）解析关节引用，用 `<skeleton>` 根节点子树限定候选，计算 `bind_shape_matrix * inverse_bind_matrix` 有效逆绑定矩阵并复用同节点同矩阵的全局关节槽；再按 outer→inner 记录、inner→outer 应用的顺序为每个待蒙皮网格逐层调用 `computeDaeSkinLayer`，写入 `resolvedSkins`、`globalJointInfos`、`skinningData`、`mesh.skin`/`skins`/`skinLayers`/`skinStack` 及 `metadata.skinning` 摘要，并告警截断和绑定形状情况。
 * @param state 场景状态；提供节点、待蒙皮实例与查找表，函数会填充 `resolvedSkins`、`jointSceneToGlobals`、`globalJointInfos`、`skinningData`。
 * @param context 解析上下文，用于取 controller/skin 模板、写入 `model.skinningData`、记录警告与 `metadata.skinning`。
 */
function finalizeSkins(state: SceneState, context: ParseContext): void {
    if (state.pendingSkins.length === 0) return;
    const isDescendantOf =
        /**
         * 沿 `recordsBySceneIndex` 的 `parentIndex` 链向上回溯，判断 `sceneIndex` 是否为 `rootSceneIndex` 的后代（或就是该根自身）；最多回溯 100000 步以避免异常层级死循环。
         * @param sceneIndex 待判定节点的 `sceneIndex`（在 `sceneNodes` 数组中的位置）。
         * @param rootSceneIndex 候选根节点的 `sceneIndex`，来自 `<skeleton>` 引用解析。
         * @returns 节点位于该根子树内（含根节点本身）时为 `true`，否则为 `false`。
         */
        (sceneIndex: number, rootSceneIndex: number): boolean => {
        let cursor: number | undefined = sceneIndex;
        let guard = 0;
        while (cursor !== undefined && cursor >= 0 && guard++ < 100000) {
            if (cursor === rootSceneIndex) return true;
            cursor = state.recordsBySceneIndex.get(cursor)?.parentIndex;
        }
        return false;
    };
    const resolveJointCandidates =
        /**
         * 按关节引用名称收集候选节点记录：依次查询 `nodeLookupBySid`、`nodeLookupById`、`nodeLookupByName`，以 `sceneIndex` 去重且保持首次出现顺序；若名称包含 `/`（带作用域前缀的 sid），再用最后一段分别重查这三类索引。调用方随后会做 `<skeleton>` 子树过滤并取首个候选。
         * @param name `<skin>/<joints>` 中给出的关节引用文本，可以是 sid、节点 id、name 或含 `/` 的作用域路径。
         * @returns 去重后的 `NodeRecord` 候选数组。
         */
        (name: string): NodeRecord[] => {
        const map = new Map<number, NodeRecord>();
        const add =
            /**
             * 将一批节点记录并入当前候选集合，已存在相同 `sceneIndex` 的记录不会重复加入。
             * @param records 来自某一类节点索引的记录列表；为 `undefined` 时直接忽略。
             */
            (records: NodeRecord[] | undefined): void => {
            if (!records) return;
            for (const record of records) {
                if (!map.has(record.sceneIndex)) map.set(record.sceneIndex, record);
            }
        };
        add(state.nodeLookupBySid.get(name));
        add(state.nodeLookupById.get(name));
        add(state.nodeLookupByName.get(name));
        if (name.includes("/")) {
            const tail = name.slice(name.lastIndexOf("/") + 1);
            add(state.nodeLookupBySid.get(tail));
            add(state.nodeLookupById.get(tail));
            add(state.nodeLookupByName.get(tail));
        }
        return Array.from(map.values());
    };

    interface GlobalSlot {
        /**
         * 该全局关节槽对应的场景节点 `sceneIndex`，用于取节点记录、骨骼名和层级关系。
         */
        sceneIndex: number;
        /**
         * 首次创建该全局槽的 skin 控制器 id（同一节点可因不同有效逆绑定矩阵拥有多个槽）。
         */
        skinId: string;
        /**
         * 该槽对应关节在 `skin.jointNames` 中的局部索引。
         */
        localIndex: number;
        /**
         * 该 skin 控制器 `jointNames` 中声明的关节引用名称原文。
         */
        jointName: string;
        /**
         * 该关节的有效逆绑定矩阵（16 元素、行向量约定），等于 `bind_shape_matrix * inverse_bind_matrix`；同节点槽位是否复用取决于此矩阵是否近似相等。
         */
        ibmEffective: Float32Array;
    }
    const globalSlots: GlobalSlot[] = [];
    state.jointSceneToGlobals = new Map();
    const matricesEqual =
        /**
         * 逐元素比较两个 16 元素矩阵数组是否近似相等：每个元素的绝对差不超过 `1e-6` 即视为相等，用于判断同一节点上的有效逆绑定矩阵能否共用全局关节槽。
         * @param a 待比较的第一个 16 元素矩阵数组。
         * @param b 待比较的第二个 16 元素矩阵数组。
         * @returns 16 个元素均在 `1e-6` 容差内相等时返回 `true`。
         */
        (a: Float32Array, b: Float32Array): boolean => {
        for (let k = 0; k < 16; k++) {
            if (Math.abs(a[k] - b[k]) > 1e-6) return false;
        }
        return true;
    };

    const orderedControllerIds: string[] = [];
    const seenControllers = new Set<string>();
    for (const pending of state.pendingSkins) {
        for (const controllerId of pending.controllerIds ?? [pending.controllerId]) {
            if (!seenControllers.has(controllerId)) {
                seenControllers.add(controllerId);
                orderedControllerIds.push(controllerId);
            }
        }
    }

    for (const controllerId of orderedControllerIds) {
        const controller = context.controllers.get(controllerId);
        if (!controller || !controller.skin) {
            fail(`controller #${controllerId}`, "skin 控制器定义缺失。");
        }
        const skin = controller.skin;
        const skeletonRoots: number[] = [];
        for (const ref of skin.skeletonRefs) {
            for (const record of resolveJointCandidates(ref)) skeletonRoots.push(record.sceneIndex);
        }
        const localSceneIndices: number[] = [];
        const localJointNames: string[] = [];
        for (const jointName of skin.jointNames) {
            let candidates = resolveJointCandidates(jointName);
            if (candidates.length === 0) {
                fail(
                    `controller #${controllerId}/skin`,
                    `无法解析关节名称 "${jointName}"：未在 visual_scene 中找到对应节点。`
                );
            }
            if (skeletonRoots.length > 0) {
                const scoped = candidates.filter(record =>
                    skeletonRoots.some(root => isDescendantOf(record.sceneIndex, root))
                );
                if (scoped.length > 0) {
                    candidates = scoped;
                } else {
                    context.addWarning(
                        `controller #${controllerId}/skin: 关节 "${jointName}" 不在 <skeleton> 引用的子树内，回退到全局节点查找。`
                    );
                }
            }
            const chosen = candidates[0];
            localSceneIndices.push(chosen.sceneIndex);
            localJointNames.push(jointName);
        }

        const localToGlobal: number[] = new Array(localSceneIndices.length);
        for (let j = 0; j < localSceneIndices.length; j++) {
            const sceneIndex = localSceneIndices[j];
            const ibmEffective = multiplyMat4(skin.bindShapeMatrix, skin.inverseBindMatrices[j], new Float32Array(16));
            let globalIndex: number | undefined;
            const existingSlots = state.jointSceneToGlobals.get(sceneIndex);
            if (existingSlots) {
                for (const candidate of existingSlots) {
                    if (matricesEqual(globalSlots[candidate].ibmEffective, ibmEffective)) {
                        globalIndex = candidate;
                        break;
                    }
                }
            }
            if (globalIndex === undefined) {
                globalIndex = globalSlots.length;
                globalSlots.push({
                    sceneIndex,
                    skinId: controllerId,
                    localIndex: j,
                    jointName: skin.jointNames[j],
                    ibmEffective
                });
                const list = state.jointSceneToGlobals.get(sceneIndex);
                if (list) list.push(globalIndex);
                else state.jointSceneToGlobals.set(sceneIndex, [globalIndex]);
            }
            localToGlobal[j] = globalIndex;
        }
        state.resolvedSkins.set(controllerId, {
            controllerId,
            skin,
            localToGlobal,
            localSceneIndices,
            localJointNames
        });
    }

    const globalCount = globalSlots.length;
    const hierarchy = new Int32Array(globalCount).fill(-1);
    const bindPose = new Float32Array(globalCount * 16);
    const inverseBindPose = new Float32Array(globalCount * 16);
    const boneNames: string[] = new Array(globalCount);
    const jointInfos: JointInfo[] = new Array(globalCount);
    for (let g = 0; g < globalCount; g++) {
        const slot = globalSlots[g];
        const resolved = state.resolvedSkins.get(slot.skinId)!;
        const record = state.recordsBySceneIndex.get(slot.sceneIndex);
        let cursor: number | undefined = record?.parentIndex;
        let parentGlobal = -1;
        let guard = 0;
        while (cursor !== undefined && cursor >= 0 && guard++ < 100000) {
            const sameSkinLocal = resolved.localSceneIndices.indexOf(cursor);
            if (sameSkinLocal >= 0) {
                parentGlobal = resolved.localToGlobal[sameSkinLocal];
                break;
            }
            const anySlots = state.jointSceneToGlobals.get(cursor);
            if (anySlots && anySlots.length > 0) {
                parentGlobal = anySlots[0];
                break;
            }
            cursor = state.recordsBySceneIndex.get(cursor)?.parentIndex;
        }
        if (parentGlobal === g) parentGlobal = -1;
        hierarchy[g] = parentGlobal;

        const sceneNode = state.sceneNodes[slot.sceneIndex];
        const jointWorld = sceneNode.worldTransform ?? Float32Array.from(IDENTITY_MAT4);
        let localBind: Float32Array;
        if (parentGlobal >= 0) {
            const parentSceneNode = state.sceneNodes[globalSlots[parentGlobal].sceneIndex];
            const parentWorld = parentSceneNode.worldTransform ?? Float32Array.from(IDENTITY_MAT4);
            const invParent = tryInvertMat4(parentWorld);
            localBind = invParent
                ? multiplyMat4(jointWorld, invParent, new Float32Array(16))
                : Float32Array.from(jointWorld);
        } else {
            localBind = Float32Array.from(jointWorld);
        }
        bindPose.set(localBind, g * 16);
        inverseBindPose.set(slot.ibmEffective, g * 16);
        boneNames[g] = sceneNode.name;
        jointInfos[g] = {
            name: sceneNode.name,
            id: sceneNode.id ?? slot.jointName,
            inverseBindMatrix: matrixFromFlatArray(slot.ibmEffective),
            ...(parentGlobal >= 0 ? { parent: parentGlobal } : {}),
            transform: matrixFromFlatArray(localBind)
        };
    }
    state.globalJointInfos = jointInfos;
    for (const [sceneIndex, slots] of state.jointSceneToGlobals) {
        const node = state.sceneNodes[sceneIndex];
        const extended = node as any;
        extended.jointIndices = slots.slice();
        if (extended.jointIndex === undefined) extended.jointIndex = slots[0];
        extended.isJoint = true;
        if (node.meshIndex === undefined && (!node.type || node.type === "NODE")) {
            node.type = "Joint";
        }
    }

    state.skinningData = {
        bindPose,
        inverseBindPose,
        skeletonHierarchy: hierarchy,
        boneNames,
        animationClips: {}
    };
    context.model.skinningData = state.skinningData;

    const instanceSummaries: any[] = [];
    let globalMaxInfluencesFull = 0;
    let multiSkinMeshCount = 0;
    for (const pending of state.pendingSkins) {
        const template = context.geometries.get(pending.geometryTemplateId);
        if (!template) fail(`controller #${pending.controllerId}`, `基础 geometry #${pending.geometryTemplateId} 不存在。`);
        const mesh = context.model.meshes[pending.meshIndex];
        if (!mesh) fail(`controller #${pending.controllerId}`, `mesh#${pending.meshIndex} 不存在。`);
        const vertexCount = mesh.vertices.length / 4;
        const controllerIds = pending.controllerIds && pending.controllerIds.length > 0
            ? pending.controllerIds
            : [pending.controllerId];
        // controllerIds 由 processScene 按 outer -> inner 记录；应用顺序为 inner -> outer。
        const layersOuterToInner: any[] = [];
        for (let layerIndex = 0; layerIndex < controllerIds.length; layerIndex++) {
            const controllerId = controllerIds[layerIndex];
            const controllerInfo = context.controllers.get(controllerId);
            const skin = controllerInfo?.skin;
            if (!skin) fail(`controller #${controllerId}`, "skin 控制器定义缺失。");
            const resolved = state.resolvedSkins.get(controllerId);
            if (!resolved) fail(`controller #${controllerId}`, "skin 表未解析。");
            const computed = computeDaeSkinLayer(controllerId, skin, template, mesh, resolved, state, context);
            const jointsSnapshot = state.globalJointInfos.map(joint => ({ ...joint }));
            const layer: any = {
                controllerId,
                role: layerIndex === 0
                    ? (controllerIds.length > 1 ? "outer" : "single")
                    : (layerIndex === controllerIds.length - 1 ? "inner" : "middle"),
                applicationOrder: controllerIds.length - 1 - layerIndex,
                joints: jointsSnapshot,
                jointOffsets: computed.jointOffsets,
                jointIndices: computed.jointIndices,
                jointWeights: computed.jointWeights,
                jointNames: resolved.localJointNames.slice(),
                localJointCount: resolved.localJointNames.length,
                bindShapeMatrix: Float32Array.from(skin.bindShapeMatrix),
                fullInfluences: computed.fullInfluences,
                bindShapeWeights: computed.bindShapeWeights,
                bindShapeRawWeights: computed.bindShapeRawWeights,
                extraJointOffsets: computed.extraJointOffsets,
                extraJointIndices: computed.extraJointIndices,
                extraJointWeights: computed.extraJointWeights,
                maxInfluences: MAX_SKIN_INFLUENCES,
                fullInfluenceCount: computed.stats.fullInfluenceCount,
                maxInfluencesFull: computed.stats.maxInfluencesFull,
                stats: computed.stats
            };
            layersOuterToInner.push(layer);
            if (computed.stats.truncatedInfluences > 0) {
                context.addWarning(
                    `controller #${controllerId}/skin: ${computed.stats.truncatedInfluences} 个超出 ${MAX_SKIN_INFLUENCES} 个的顶点影响已截断到 core top-4` +
                    "（完整影响保留在 mesh.skin.fullInfluences 与 extraJoint*）。"
                );
            }
            if (computed.stats.bindShapeInfluences > 0) {
                context.addWarning(
                    `controller #${controllerId}/skin: 检测到 JOINT=-1（绑定形状影响），core top-4 按有效关节权重重归一化，` +
                    "完整未蒙皮余量保留在 fullInfluences/bindShapeWeights" +
                    (computed.stats.bindShapeOnlyVertices > 0
                        ? `；${computed.stats.bindShapeOnlyVertices} 个仅含绑定形状权重的顶点在 core 中回退到首个关节。`
                        : "。")
                );
            }
            if (computed.stats.maxInfluencesFull > globalMaxInfluencesFull) {
                globalMaxInfluencesFull = computed.stats.maxInfluencesFull;
            }
        }
        const outer = layersOuterToInner[0];
        mesh.skin = outer;
        if (layersOuterToInner.length > 1) {
            multiSkinMeshCount++;
            const layersInnerToOuter = layersOuterToInner.slice().reverse();
            (mesh as any).skins = layersOuterToInner;
            (mesh as any).skinLayers = layersInnerToOuter;
            (mesh as any).skinStack = {
                order: "inner-to-outer",
                composition: "sequential",
                layerCount: layersInnerToOuter.length,
                layers: layersInnerToOuter.map((layer: any) => ({
                    controllerId: layer.controllerId,
                    role: layer.role,
                    applicationOrder: layer.applicationOrder,
                    jointNames: layer.jointNames.slice(),
                    localJointCount: layer.localJointCount,
                    bindShapeMatrix: Float32Array.from(layer.bindShapeMatrix),
                    inverseBindMatrixSource: "joints[g].inverseBindMatrix"
                })),
                formula: "v = L_outer(...L_inner(v)); L_layer(p) = Σ w_j * (p * joints[g].inverseBindMatrix * globalJointMatrix[g]) + bindShapeWeight * p; " +
                    "layers are applied in skinLayers/skinStack.layers order (inner -> outer); " +
                    "fullInfluences.jointIndices uses -1 for JOINT=-1 bind-shape residual and global joint slot indices otherwise."
            };
        }
        instanceSummaries.push({
            controllerId: pending.controllerId,
            controllerIds: controllerIds.slice(),
            layerCount: controllerIds.length,
            geometryId: template.id,
            meshIndex: pending.meshIndex,
            vertexCount,
            influenceCount: outer.jointIndices.length,
            truncatedInfluences: outer.stats.truncatedInfluences,
            extraInfluenceCount: outer.stats.extraInfluenceCount,
            bindShapeInfluences: outer.stats.bindShapeInfluences,
            bindShapeVertices: outer.stats.bindShapeVertices,
            bindShapeOnlyVertices: outer.stats.bindShapeOnlyVertices,
            fullInfluenceCount: outer.stats.fullInfluenceCount,
            maxInfluencesFull: outer.stats.maxInfluencesFull,
            layers: layersOuterToInner.map((layer: any) => ({
                controllerId: layer.controllerId,
                role: layer.role,
                applicationOrder: layer.applicationOrder,
                vertexCount,
                influenceCount: layer.jointIndices.length,
                fullInfluenceCount: layer.fullInfluenceCount,
                maxInfluencesFull: layer.maxInfluencesFull,
                truncatedInfluences: layer.stats.truncatedInfluences,
                bindShapeVertices: layer.stats.bindShapeVertices,
                bindShapeOnlyVertices: layer.stats.bindShapeOnlyVertices
            }))
        });
    }
    context.metadata.skinning = {
        skinControllerCount: state.resolvedSkins.size,
        skinInstanceCount: state.pendingSkins.length,
        multiSkinMeshCount,
        jointSlotCount: globalCount,
        boneNames: boneNames.slice(),
        maxInfluences: MAX_SKIN_INFLUENCES,
        maxInfluencesFull: globalMaxInfluencesFull,
        supportsFullInfluences: true,
        bindShapePolicy: "core top-4 仅有效关节并重归一化；完整权重（含 JOINT=-1）见 skin.fullInfluences / skin.bindShapeWeights",
        nestedSkinPolicy: "同一 instance_controller 链的多个 skin 按 inner->outer 逐层应用；每层独立 jointOffsets/jointIndices/jointWeights/fullInfluences，见 mesh.skinLayers/skins/skinStack",
        fullInfluencePolicy: "完整影响保留文档顺序并按全部权重（含绑定形状）归一化，joint=-1 表示未蒙皮余量；core top-4 字段保持兼容",
        instances: instanceSummaries
    };
}

/**
 * 解析 COLLADA 场景：创建 `SceneState` 赋给 `context.scene`，选取 `<scene>/<instance_visual_scene>` 指定的 `visual_scene`（未指定或找不到时回退到第一个，指定了但未命中会告警），递归处理其中的 `<node>` 与 `instance_node`，实例化几何/控制器/相机/灯光并登记运动学与物理元数据；随后调用 `finalizeSkins` 完成蒙皮，若始终没有网格则用 `instantiateFallbackGeometries` 兜底或告警，最后在存在节点记录时写回 `model.nodes` 并汇总相机/灯光元数据摘要。
 * @param root COLLADA 根元素（`<COLLADA>`），用于查找 `library_visual_scenes` 与 `scene`。
 * @param context 解析上下文，提供几何/控制器/相机/灯光定义、`idIndex`、警告收集和输出模型。
 */
function processScene(root: XmlElement, context: ParseContext): void {
    const state: SceneState = {
        sceneNodes: [],
        nodeRecords: [],
        recordsByElement: new Map(),
        recordsBySceneIndex: new Map(),
        nodeLookupById: new Map(),
        nodeLookupBySid: new Map(),
        nodeLookupByName: new Map(),
        pendingSkins: [],
        resolvedSkins: new Map(),
        jointSceneToGlobals: new Map(),
        globalJointInfos: []
    };
    context.scene = state;
    const activeNodes = new Set<XmlElement>();
    const rootWorld = Float32Array.from(IDENTITY_MAT4);

    const processNode =
        /**
         * 递归解析一个 `<node>`：校验 `MAX_NODE_DEPTH` 嵌套上限与循环实例化，读取 id/name/type，解析变换项得到局部矩阵并与 `parentWorld` 相乘得到世界矩阵；创建主 `SceneNode` 与 `NodeRecord`、登记 id/sid（含父子拼接的 `scopedSid`）/name 查找，再遍历子元素处理子 `<node>`、`instance_geometry`、`instance_controller`、`instance_node`、`instance_camera`、`instance_light` 以及运动学/物理实例，同一节点的多个网格实例经 `addMeshInstance` 拆分到附加节点。
         * @param nodeEl 当前 `<node>` 的 XML 元素。
         * @param parentIndex 父节点在 `sceneNodes` 中的索引；场景顶层节点为 `undefined`。
         * @param parentWorld 父节点的 16 元素世界变换矩阵（行向量约定）；顶层节点传单位矩阵。
         * @param depth 当前递归深度，顶层为 0，每进入一层子节点加 1。
         */
        (
        nodeEl: XmlElement,
        parentIndex: number | undefined,
        parentWorld: Float32Array,
        depth: number
    ): void => {
        if (depth > MAX_NODE_DEPTH) fail("visual_scene", `node 嵌套超过 ${MAX_NODE_DEPTH} 层，可能存在循环结构。`);
        if (activeNodes.has(nodeEl)) {
            fail("visual_scene", `检测到 node 循环实例化（#${attr(nodeEl, "id") ?? attr(nodeEl, "name") ?? "?"}）。`);
        }
        const nodeId = optionalText(attr(nodeEl, "id"));
        const nodeName = optionalText(attr(nodeEl, "name")) ?? nodeId ?? "Node";
        const nodeType = optionalText(attr(nodeEl, "type")) ?? "NODE";
        const nodeContext = `node ${nodeId ? `#${nodeId}` : `"${nodeName}"`}`;
        const items = parseNodeTransformItems(nodeEl, nodeContext);
        const local = computeLocalMatrixFromItems(items, nodeContext);
        const world = multiplyMat4(local, parentWorld, new Float32Array(16));
        activeNodes.add(nodeEl);
        try {
            const primary: SceneNode = {
                ...(nodeId !== undefined ? { id: nodeId } : {}),
                name: nodeName,
                type: nodeType,
                ...(parentIndex !== undefined ? { parent: parentIndex } : {}),
                localTransform: Float32Array.from(local),
                worldTransform: Float32Array.from(world)
            };
            const primaryIndex = state.sceneNodes.length;
            state.sceneNodes.push(primary);

            const record: NodeRecord = {
                nodeEl,
                sceneIndex: primaryIndex,
                ...(parentIndex !== undefined ? { parentIndex } : {}),
                items,
                local: Float32Array.from(local),
                world: Float32Array.from(world),
                name: nodeName,
                ...(nodeId !== undefined ? { id: nodeId } : {})
            };
            state.nodeRecords.push(record);
            const elementRecords = state.recordsByElement.get(nodeEl);
            if (elementRecords) elementRecords.push(record);
            else state.recordsByElement.set(nodeEl, [record]);
            state.recordsBySceneIndex.set(primaryIndex, record);
            const registerLookup =
                /**
                 * 把当前节点的 `record` 追加到以 `key` 为键的查询表：`key` 为空时直接返回，否则追加到已有数组或新建单元素数组。
                 * @param map 目标查找表，如 `state.nodeLookupById`、`nodeLookupBySid` 或 `nodeLookupByName`。
                 * @param key 节点 id、sid（含作用域路径）或 name；`undefined`/空字符串不登记。
                 */
                (map: Map<string, NodeRecord[]>, key: string | undefined): void => {
                if (!key) return;
                const list = map.get(key);
                if (list) list.push(record);
                else map.set(key, [record]);
            };
            registerLookup(state.nodeLookupById, nodeId);
            const nodeSid = optionalText(attr(nodeEl, "sid"));
            const parentScopedSid = parentIndex !== undefined
                ? state.recordsBySceneIndex.get(parentIndex)?.scopedSid
                : undefined;
            const scopedSid = nodeSid
                ? (parentScopedSid ? `${parentScopedSid}/${nodeSid}` : nodeSid)
                : undefined;
            if (scopedSid !== undefined) record.scopedSid = scopedSid;
            registerLookup(state.nodeLookupBySid, nodeSid);
            if (scopedSid !== undefined && scopedSid !== nodeSid) {
                registerLookup(state.nodeLookupBySid, scopedSid);
            }
            registerLookup(state.nodeLookupByName, optionalText(attr(nodeEl, "name")));
            const extras = extractExtras(nodeEl);
            if (extras) (primary as any).extras = extras;

            const meshIndices: number[] = [];
            const addMeshInstance =
                /**
                 * 为当前节点登记一个网格实例：首个实例写入主 `SceneNode` 的 `meshIndex` 与 `meshWorldTransform`；后续实例复制为同父节点、同局部/世界矩阵的额外 `SceneNode`，名称追加 `__instanceN`（有节点 id 时 id 也追加），并记录 `instanceOf` 与 `instanceSource`；所有实例索引收进 `meshIndices`，超过一个时写回主节点的 `meshIndices`。
                 * @param meshIndex 新实例在 `context.model.meshes` 中的索引。
                 * @param source 实例来源标识（如 `geometry:<id>` 或 `controller:<id>->geometry:<id>`），写入额外节点的 `instanceSource`。
                 * @param meshWorldTransform 网格实例的 16 元素世界矩阵；带 skin 的网格传单位矩阵（由关节矩阵驱动），否则为节点世界矩阵。
                 */
                (meshIndex: number, source: string, meshWorldTransform: Float32Array): void => {
                if (meshIndices.length === 0) {
                    primary.meshIndex = meshIndex;
                    primary.meshWorldTransform = Float32Array.from(meshWorldTransform);
                } else {
                    const instanceNumber = meshIndices.length + 1;
                    const extra: SceneNode = {
                        ...(nodeId !== undefined ? { id: `${nodeId}__instance${instanceNumber}` } : {}),
                        name: `${nodeName}__instance${instanceNumber}`,
                        type: nodeType,
                        ...(parentIndex !== undefined ? { parent: parentIndex } : {}),
                        localTransform: Float32Array.from(local),
                        worldTransform: Float32Array.from(world),
                        meshIndex,
                        meshWorldTransform: Float32Array.from(meshWorldTransform)
                    };
                    (extra as any).instanceOf = primaryIndex;
                    (extra as any).instanceSource = source;
                    state.sceneNodes.push(extra);
                }
                meshIndices.push(meshIndex);
            };

            for (const nested of nodeEl.children) {
                if (nested.localName === "node") {
                    processNode(nested, primaryIndex, world, depth + 1);
                } else if (nested.localName === "instance_geometry") {
                    const url = requireAttr(nested, "url", `${nodeContext}/instance_geometry`);
                    const geometryId = stripIdRef(url);
                    const template = context.geometries.get(geometryId);
                    if (!template) {
                        if (context.unsupportedGeometries.has(geometryId)) {
                            fail(
                                `${nodeContext}/instance_geometry`,
                                `geometry #${geometryId} 类型 <${context.unsupportedGeometries.get(geometryId)}> 不受支持。`
                            );
                        }
                        fail(`${nodeContext}/instance_geometry`, `引用的 geometry #${geometryId} 不存在。`);
                    }
                    const bindings = parseBindMaterial(
                        nested,
                        context,
                        `${nodeContext}/instance_geometry#${geometryId}`
                    );
                    const meshIndex = instantiateGeometry(template, bindings, world, context);
                    addMeshInstance(meshIndex, `geometry:${geometryId}`, world);
                } else if (nested.localName === "instance_controller") {
                    const url = requireAttr(nested, "url", `${nodeContext}/instance_controller`);
                    const controllerId = stripIdRef(url);
                    const label = `${nodeContext}/instance_controller#${controllerId}`;
                    const chain = resolveControllerChain(controllerId, context, label);
                    const template = context.geometries.get(chain.geometryId);
                    if (!template) {
                        fail(label, `controller 最终引用的 geometry #${chain.geometryId} 不存在或不支持。`);
                    }
                    const bindings = parseBindMaterial(nested, context, label);
                    const meshName = allocateMeshName(context, template);
                    const mesh = cloneTemplateMesh(template.mesh, meshName);
                    const materialSymbolCache = new Map<string, string>();
                    for (const face of mesh.faces) {
                        if (face.material !== undefined) {
                            face.material = resolveMaterialSymbolCached(face.material, bindings, context, materialSymbolCache);
                        }
                    }
                    applyMorphControllersToMesh(mesh, template, chain, context, label);
                    const hasSkin = chain.skins.length > 0;
                    const meshIndex = context.model.meshes.length;
                    const meshWorldTransform = hasSkin ? Float32Array.from(IDENTITY_MAT4) : Float32Array.from(world);
                    if (hasSkin) {
                        state.pendingSkins.push({
                            meshIndex,
                            controllerId: chain.skins[0].id,
                            skin: chain.skins[0].skin!,
                            geometryTemplateId: template.id,
                            controllerIds: chain.skins.map(item => item.id)
                        });
                    } else {
                        applyWorldTransform(mesh, world);
                    }
                    (mesh as any).daeControllerChain = chain.chainIds.slice();
                    context.model.meshes.push(mesh);
                    addMeshInstance(meshIndex, `controller:${controllerId}->geometry:${chain.geometryId}`, meshWorldTransform);
                } else if (nested.localName === "instance_node") {
                    const url = requireAttr(nested, "url", `${nodeContext}/instance_node`);
                    const refId = stripIdRef(url);
                    const prototype = context.idIndex.get(refId);
                    if (!prototype || prototype.localName !== "node") {
                        fail(`${nodeContext}/instance_node`, `引用的 node #${refId} 不存在。`);
                    }
                    if (activeNodes.has(prototype)) {
                        fail(`${nodeContext}/instance_node`, `instance_node 检测到循环引用 #${refId}。`);
                    }
                    processNode(prototype, primaryIndex, world, depth + 1);
                } else if (nested.localName === "instance_camera") {
                    const url = requireAttr(nested, "url", `${nodeContext}/instance_camera`);
                    const cameraId = stripIdRef(url);
                    const def = context.cameras.get(cameraId);
                    if (!def) fail(`${nodeContext}/instance_camera`, `引用的 camera #${cameraId} 不存在。`);
                    const camera: Camera = {
                        name: def.name,
                        id: def.id,
                        type: def.type,
                        worldTransform: matrixFromFlatArray(world),
                        ...(def.fieldOfView !== undefined ? { fieldOfView: def.fieldOfView } : {}),
                        ...(def.fieldOfViewX !== undefined ? { fieldOfViewX: def.fieldOfViewX } : {}),
                        ...(def.fieldOfViewY !== undefined ? { fieldOfViewY: def.fieldOfViewY } : {}),
                        ...(def.nearPlane !== undefined ? { nearPlane: def.nearPlane } : {}),
                        ...(def.farPlane !== undefined ? { farPlane: def.farPlane } : {}),
                        ...(def.aspectRatio !== undefined ? { aspectRatio: def.aspectRatio } : {})
                    };
                    if (def.xmag !== undefined) (camera as any).xmag = def.xmag;
                    if (def.ymag !== undefined) (camera as any).ymag = def.ymag;
                    if (!context.model.cameras) context.model.cameras = [];
                    const cameraIndex = context.model.cameras.length;
                    context.model.cameras.push(camera);
                    if (primary.cameraIndex === undefined) primary.cameraIndex = cameraIndex;
                    else {
                        const list = (primary as any).cameraIndices ?? [primary.cameraIndex];
                        list.push(cameraIndex);
                        (primary as any).cameraIndices = list;
                    }
                } else if (nested.localName === "instance_light") {
                    const url = requireAttr(nested, "url", `${nodeContext}/instance_light`);
                    const lightId = stripIdRef(url);
                    const def = context.lights.get(lightId);
                    if (!def) fail(`${nodeContext}/instance_light`, `引用的 light #${lightId} 不存在。`);
                    const light: Light = {
                        name: def.name,
                        id: def.id,
                        type: def.type,
                        color: new Vector3(def.color.x, def.color.y, def.color.z),
                        intensity: def.intensity,
                        worldTransform: matrixFromFlatArray(world),
                        ...(def.coneAngle !== undefined ? { coneAngle: def.coneAngle } : {}),
                        ...(def.innerConeAngle !== undefined ? { innerConeAngle: def.innerConeAngle } : {}),
                        ...(def.decayType !== undefined ? { decayType: def.decayType } : {}),
                        ...(def.castShadows !== undefined ? { castShadows: def.castShadows } : {})
                    };
                    for (const key of ["falloffExponent", "constantAttenuation", "linearAttenuation", "quadraticAttenuation"]) {
                        if (def[key] !== undefined) (light as any)[key] = def[key];
                    }
                    if (!context.model.lights) context.model.lights = [];
                    const lightIndex = context.model.lights.length;
                    context.model.lights.push(light);
                    if (primary.lightIndex === undefined) primary.lightIndex = lightIndex;
                    else {
                        const list = (primary as any).lightIndices ?? [primary.lightIndex];
                        list.push(lightIndex);
                        (primary as any).lightIndices = list;
                    }
                } else if (nested.localName === "instance_kinematics_scene" || nested.localName === "instance_articulated_system") {
                    const url = requireAttr(nested, "url", `${nodeContext}/${nested.localName}`);
                    const sceneRef = stripIdRef(url);
                    const kinematics = context.metadata.kinematics ?? (context.metadata.kinematics = { models: [], scenes: [], instances: [] });
                    if (!Array.isArray(kinematics.instances)) kinematics.instances = [];
                    kinematics.instances.push({
                        nodeIndex: primaryIndex,
                        nodeId: nodeId ?? null,
                        nodeName,
                        type: nested.localName,
                        url,
                        sceneId: sceneRef,
                        sid: optionalText(attr(nested, "sid")) ?? null,
                        binds: parseKinematicsBinds(nested)
                    });
                    (primary as any).kinematicsScene = sceneRef;
                } else if (nested.localName === "instance_rigid_body" || nested.localName === "instance_rigid_constraint") {
                    const physics = context.metadata.physics ?? (context.metadata.physics = {
                        models: [], scenes: [], materials: [], forceFields: [], constraints: []
                    });
                    if (!Array.isArray(physics.nodeInstances)) physics.nodeInstances = [];
                    const record = {
                        nodeIndex: primaryIndex,
                        nodeId: nodeId ?? null,
                        nodeName,
                        type: nested.localName,
                        raw: serializeXmlElement(nested)
                    };
                    physics.nodeInstances.push(record);
                    (primary as any).physicsNodeInstance = record;
                }
            }
            if (meshIndices.length > 1) {
                (primary as any).meshIndices = meshIndices;
            }
        } finally {
            activeNodes.delete(nodeEl);
        }
    };

    const visualScenes: XmlElement[] = [];
    for (const library of children(root, "library_visual_scenes")) {
        for (const visualSceneEl of children(library, "visual_scene")) {
            visualScenes.push(visualSceneEl);
        }
    }
    const sceneEl = child(root, "scene");
    const instanceVisualScene = child(sceneEl, "instance_visual_scene");
    const requestedUrl = optionalText(attr(instanceVisualScene, "url"));
    let selectedVisualScene: XmlElement | undefined;
    if (requestedUrl) {
        const requestedId = stripIdRef(requestedUrl);
        selectedVisualScene = visualScenes.find(el => attr(el, "id") === requestedId);
        if (!selectedVisualScene) {
            context.addWarning(
                `scene/instance_visual_scene url="${requestedUrl}" 未找到对应的 visual_scene，回退到第一个 visual_scene。`
            );
        }
    }
    if (!selectedVisualScene) selectedVisualScene = visualScenes[0];

    if (selectedVisualScene) {
        const visualSceneId = optionalText(attr(selectedVisualScene, "id")) ?? null;
        const visualSceneName = optionalText(attr(selectedVisualScene, "name")) ?? visualSceneId;
        context.metadata.selectedVisualScene = { id: visualSceneId, name: visualSceneName };
        context.metadata.visualSceneId = visualSceneId;
        context.metadata.visualSceneName = visualSceneName;
        for (const nested of selectedVisualScene.children) {
            if (nested.localName === "node") {
                processNode(nested, undefined, rootWorld, 0);
            } else if (nested.localName === "instance_node") {
                const url = requireAttr(nested, "url", "visual_scene/instance_node");
                const refId = stripIdRef(url);
                const prototype = context.idIndex.get(refId);
                if (!prototype || prototype.localName !== "node") {
                    fail("visual_scene/instance_node", `引用的 node #${refId} 不存在。`);
                }
                processNode(prototype, undefined, rootWorld, 0);
            }
        }
    } else {
        context.metadata.selectedVisualScene = null;
    }

    finalizeSkins(state, context);

    if (state.nodeRecords.length > 0) context.model.nodes = state.sceneNodes;
    if (context.model.cameras) {
        context.metadata.cameras = context.model.cameras.map(camera => ({
            id: camera.id ?? null,
            name: camera.name,
            type: camera.type ?? null
        }));
    }
    if (context.model.lights) {
        context.metadata.lights = context.model.lights.map(light => ({
            id: light.id ?? null,
            name: light.name,
            type: light.type ?? null
        }));
    }
    if (context.model.meshes.length === 0 && context.geometries.size > 0) {
        instantiateFallbackGeometries(context);
    } else if (context.model.meshes.length === 0 && context.geometries.size === 0) {
        context.addWarning("文档中没有可实例化的 mesh geometry。");
    }
}

// ---------------------------------------------------------------------------
// 动画
// ---------------------------------------------------------------------------

type DaeInterpolation = "LINEAR" | "STEP" | "BEZIER" | "CARDINAL" | "HERMITE" | "BSPLINE" | "LINEAR_NORM";

interface DaeTangentSource {
    /**
     * 切线数值源（`RawFloatSource`），按关键帧排列；每帧有 `componentCount` 个值分量，`hasTime` 为真时最前面额外多一个时间分量。
     */
    source: RawFloatSource;
    /**
     * 该切线 source 是否每帧自带时间分量（此时每帧宽度为 `componentCount + 1`，第 0 分量为时间）；为假时切线时间取关键帧时间或调用方回退值。
     */
    hasTime: boolean;
}

interface DaeSampler {
    /**
     * sampler 的 `id` 属性；缺少时采用解析时传入的 `label`。
     */
    id: string;
    /**
     * 关键帧时间数组（`Float64Array`，长度 `keyCount`），解析时已保证非递减，微小的逆序在 `1e-12` 容差内会被钳平。
     */
    times: Float64Array;
    /**
     * 关键帧数量，等于 INPUT 时间 source 的 `count` 及 `times.length`。
     */
    keyCount: number;
    /**
     * OUTPUT 引用的浮点 source；第 k 帧第 c 个分量通过 `readRawFloat(output, k, c)` 读取，至少包含 `keyCount * componentCount` 个可用值。
     */
    output: RawFloatSource;
    /**
     * 每个关键帧输出值的分量数，由 OUTPUT source 的 accessor stride（`RawFloatSource.componentCount`）决定。
     */
    componentCount: number;
    /** 每段（keyCount-1）的插值；单元素表示全部段共用。 */
    segmentInterpolations: DaeInterpolation[];
    /**
     * 可选的入切线（`IN_TANGENT` 输入）：在 BEZIER 中作为后一控制点、在 HERMITE 或带切线的 CARDINAL 中作为入切线向量；仅当 sampler 提供且分量数合法时存在。
     */
    inTangent?: DaeTangentSource;
    /**
     * 可选的出切线（`OUT_TANGENT` 输入）：在 BEZIER 中作为前一控制点、在 HERMITE 或带切线的 CARDINAL 中作为出切线向量；仅当 sampler 提供且分量数合法时存在。
     */
    outTangent?: DaeTangentSource;
    /**
     * CARDINAL 插值的张力参数（来自 `TENSION` 输入，缺省为 0）；CARDINAL 段未同时提供入/出切线时，切线缩放系数为 `1 - tension`。
     */
    tension: number;
    /**
     * 可选的 `LINEAR_STEPS` 输入首值，随采样器原样保留并序列化到描述符，作为线性细分步数提示；未提供时为 `undefined`。
     */
    linearSteps?: number;
}

interface RawDaeChannel {
    /**
     * 对应的原始 `<channel>` XML 元素。
     */
    channelEl: XmlElement;
    /**
     * 该通道的诊断标签（含动画来源位置），用于警告与错误信息定位。
     */
    label: string;
    /**
     * 该通道的 `<sampler>` 解析结果（时间、输出、逐段插值、切线与张力）。
     */
    sampler: DaeSampler;
    /**
     * `<channel target>` 的原始文本，如 `nodeId/transform.sid`、`nodeId/translate.X` 或 `morphId(0)`。
     */
    targetText: string;
}

interface ParsedChannelTarget {
    /**
     * 解析得到的通道目标类别：`node` 节点变换、`morph` 变形权重、`camera` 相机属性或 `light` 灯光属性。
     */
    kind: "node" | "morph" | "camera" | "light";
    /**
     * `kind` 为 `node` 时匹配到的节点记录列表（同一 id/sid/name 可对应多个实例化节点）。
     */
    records?: NodeRecord[];
    /**
     * 节点目标中余下的变换项 sid 或路径（如 `translate`、`transform.sid`）；未给出时表示不指定变换项，由 sampler 分量数自动匹配。
     */
    transformSid?: string;
    /**
     * 目标后缀解析出的零基分量索引（如 `X`→0、`Y`→1、`W`→3 或数字）；未指定时为 `undefined`。
     */
    component?: number;
    /**
     * morph 目标所属控制器的 id（`<morph>` controller）。
     */
    morphControllerId?: string;
    /**
     * morph 目标序号：由 `morphId(0)` 或 `morphId.0` 这类后缀经 `parseComponentIndex` 解析得到；未指定时为 `undefined`，该通道按 sampler 分量下标对应各个目标分量。
     */
    morphTargetIndex?: number;
    /**
     * 相机目标的相机 id（`context.cameras` 的键）。
     */
    cameraId?: string;
    /**
     * 灯光目标的灯光 id（`context.lights` 的键）。
     */
    lightId?: string;
    /**
     * 从相机/灯光 target 中提取并去掉 `(分量)`、`.分量` 尾部后的原始属性名（未做别名规范化）。
     */
    propertyName?: string;
    /**
     * 相机/灯光属性名经 `normalizeDaeCameraProperty` 或 `normalizeDaeLightProperty` 映射后的标准属性名。
     */
    canonicalProperty?: string;
}

interface NodeChannelBinding {
    /**
     * 该通道绑定的节点记录（`NodeRecord`），提供节点变换项 `items` 供矩阵求值。
     */
    record: NodeRecord;
    /**
     * 对应的原始通道信息（`RawDaeChannel`：`channelEl`、`label`、`sampler`、`targetText`）。
     */
    channel: RawDaeChannel;
    /**
     * 该绑定使用的解析后 sampler；与 `channel.sampler` 相同，方便直接取用。
     */
    sampler: DaeSampler;
    /**
     * 匹配到的节点变换项在 `record.items` 中的索引列表（见 `matchTransformItems`），通道只驱动这些变换项。
     */
    itemIndexes: number[];
    /**
     * 变换项内部被驱动的分量索引（例如 translate 的 X/Y/Z 或 rotate 的角度），未指定时为 `undefined`。
     */
    component?: number;
    /**
     * 为 `true` 时表示目标为整节点局部矩阵：未指定 sid 且 sampler 至少 16 个分量（节点变换项不恰好为 1 项时），或指定 sid 未命中、节点没有变换项且 sampler 至少 16 个分量。
     */
    wholeNodeMatrix: boolean;
}

/**
 * 将 COLLADA 插值字符串规范化为内部 `DaeInterpolation`：去空白并转大写、把空白和 `-` 统一为 `_`，识别 `LINEAR`、`LINEAR_NORM`、`STEP`/`CONSTANT`（归为 `STEP`）、`BEZIER`、`CARDINAL`、`HERMITE`、`BSPLINE`/`B_SPLINE`（归为 `BSPLINE`）；未知值记录警告并按 `LINEAR` 处理。
 * @param raw 从 `<interpolation>` source 读取的原始插值名称。
 * @param context 解析上下文，遇未知插值时经其 `addWarning` 告警。
 * @param label 警告前缀，标识所属 sampler 或动画位置。
 * @returns 规范化的插值枚举；未知值返回 `LINEAR`。
 */
function normalizeDaeInterpolation(
    raw: string,
    context: ParseContext,
    label: string
): DaeInterpolation {
    const normalized = raw.trim().toUpperCase().replace(/[\s-]+/g, "_");
    switch (normalized) {
        case "LINEAR": return "LINEAR";
        case "LINEAR_NORM": return "LINEAR_NORM";
        case "STEP":
        case "CONSTANT": return "STEP";
        case "BEZIER": return "BEZIER";
        case "CARDINAL": return "CARDINAL";
        case "HERMITE": return "HERMITE";
        case "BSPLINE":
        case "B_SPLINE": return "BSPLINE";
        default: {
            context.addWarning(`${label}: 未知插值类型 "${raw}"，按 LINEAR 处理。`);
            return "LINEAR";
        }
    }
}

/**
 * 读取 sampler 的字符串 `source`（如 `<interpolation>` 引用的 `Name_array`）：用 `parseRawNameSource` 解析 accessor 的 offset/stride/count，再按 `values[offset + i * stride]` 取出每个元素的首个字段，返回 `count` 个字符串。
 * @param sourceEl sampler 引用的 source 元素（含 `Name_array` 与 `technique_common/accessor`）。
 * @param context 解析上下文，用于提供 `idIndex`。
 * @param label 传给 `parseRawNameSource` 的诊断标签前缀。
 * @returns 按顺序读取的字符串值数组，长度为 source 的 `count`。
 */
function readSamplerStringValues(sourceEl: XmlElement, context: ParseContext, label: string): string[] {
    const nameSource = parseRawNameSource(sourceEl, `${label}/`, context.idIndex);
    const values: string[] = [];
    for (let i = 0; i < nameSource.count; i++) {
        values.push(nameSource.values[nameSource.offset + i * nameSource.stride]);
    }
    return values;
}

/**
 * 解析 `<sampler>` 的 INPUT/OUTPUT/INTERPOLATION 及可选 TENSION、LINEAR_STEPS、IN_TANGENT、OUT_TANGENT，生成内部 `DaeSampler`：校验时间非递减（`1e-12` 容差内钳平）、OUTPUT 数量与分量数、切线分量数（N 或 N+1，后者含时间分量）与关键帧数量，并把逐段插值展开为 `segmentInterpolations`（不足时沿用最后一个插值）；`BEZIER`/`HERMITE` 段缺少入或出切线时告警并降级为 `LINEAR`。INPUT 时间 source 为空时返回 `null`。
 * @param samplerEl `<sampler>` XML 元素。
 * @param resolveSourceElement 按已去掉 `#` 的 source id 返回 source 元素的回调，用于跨 `<animation>` 作用域解析引用。
 * @param context 解析上下文，用于记录警告/错误并解析 source。
 * @param label 诊断标签前缀（包含动画/通道位置）。
 * @returns 解析后的 `DaeSampler`；INPUT 时间 source 的 `count` 为 0 时返回 `null`。
 */
function parseDaeSampler(
    samplerEl: XmlElement,
    resolveSourceElement: (sourceId: string) => XmlElement | undefined,
    context: ParseContext,
    label: string
): DaeSampler | null {
    const id = optionalText(attr(samplerEl, "id")) ?? label;
    const inputs = children(samplerEl, "input");
    const findInput =
        /**
         * 在当前 sampler 的 `<input>` 子元素中按 `semantic` 查找：比较时把 XML 的 `semantic` 属性（缺省为空串）转大写，返回首个语义相等的输入元素。
         * @param semantic 目标语义名（大写，如 `INPUT`、`OUTPUT`、`INTERPOLATION`、`TENSION`、`IN_TANGENT`）。
         * @returns 匹配的 `<input>` 元素；未找到时为 `undefined`。
         */
        (semantic: string): XmlElement | undefined =>
        inputs.find(inputEl => (attr(inputEl, "semantic") ?? "").toUpperCase() === semantic);
    const requireInputSource =
        /**
         * 从 sampler 的某个 `<input>` 读取 `source` 属性、经 `stripIdRef` 去掉 `#` 后通过 `resolveSourceElement` 找到 source 元素，再用 `parseRawFloatSource` 按默认 stride 1 解析为 `RawFloatSource`；缺 `source` 属性、source 不存在或解析失败时以 `label/input[<semantic>]` 报错。
         * @param inputEl 已找到的带对应 semantic 的 `<input>` 元素。
         * @param semantic 语义名称，用于错误标签定位（如 `INPUT`、`OUTPUT`、`TENSION`）。
         * @returns 解析后的浮点 source。
         */
        (inputEl: XmlElement, semantic: string): RawFloatSource => {
        const sourceId = stripIdRef(requireAttr(inputEl, "source", `${label}/input[${semantic}]`));
        const sourceEl = resolveSourceElement(sourceId);
        if (!sourceEl) fail(label, `sampler #${id} 的 ${semantic} 引用不存在的 source #${sourceId}。`);
        return parseRawFloatSource(sourceEl, `${label}/`, context.idIndex, 1);
    };
    const inputInput = findInput("INPUT");
    const outputInput = findInput("OUTPUT");
    if (!inputInput) fail(label, "sampler 缺少 semantic=\"INPUT\" 的输入。");
    if (!outputInput) fail(label, "sampler 缺少 semantic=\"OUTPUT\" 的输入。");
    const timesSource = requireInputSource(inputInput, "INPUT");
    if (timesSource.count === 0) return null;
    const keyCount = timesSource.count;
    const times = new Float64Array(keyCount);
    for (let i = 0; i < keyCount; i++) times[i] = readRawFloat(timesSource, i, 0);
    for (let i = 1; i < keyCount; i++) {
        if (times[i] < times[i - 1] - 1e-12) {
            fail(label, `sampler #${id} 的 INPUT 时间不是非递减序列（索引 ${i}: ${times[i]} < ${times[i - 1]}）。`);
        }
        if (times[i] < times[i - 1]) times[i] = times[i - 1];
    }
    const output = requireInputSource(outputInput, "OUTPUT");
    if (output.count < keyCount) {
        fail(
            label,
            `sampler #${id} 的 OUTPUT 数量 ${output.count} 少于 INPUT 数量 ${keyCount}。`
        );
    }
    const componentCount = output.componentCount;
    if (componentCount < 1) fail(label, `sampler #${id} 的 OUTPUT 没有分量。`);

    let interpolationNames: string[] = ["LINEAR"];
    const interpolationInput = findInput("INTERPOLATION");
    if (interpolationInput) {
        const sourceId = stripIdRef(requireAttr(interpolationInput, "source", `${label}/input[INTERPOLATION]`));
        const sourceEl = resolveSourceElement(sourceId);
        if (!sourceEl) fail(label, `sampler #${id} 的 INTERPOLATION 引用不存在的 source #${sourceId}。`);
        interpolationNames = readSamplerStringValues(sourceEl, context, `${label}/sampler#${id}/INTERPOLATION`);
    }
    const parsedInterpolations = interpolationNames.map(name =>
        normalizeDaeInterpolation(name, context, `${label}/sampler#${id}`)
    );
    const segmentInterpolations: DaeInterpolation[] = [];
    const segmentCount = Math.max(keyCount - 1, 0);
    if (segmentCount === 0) {
        segmentInterpolations.push(parsedInterpolations[0] ?? "LINEAR");
    } else {
        for (let i = 0; i < segmentCount; i++) {
            segmentInterpolations.push(parsedInterpolations[Math.min(i, parsedInterpolations.length - 1)] ?? "LINEAR");
        }
    }

    let tension = 0;
    const tensionInput = findInput("TENSION");
    if (tensionInput) {
        const source = requireInputSource(tensionInput, "TENSION");
        if (source.count > 0) tension = readRawFloat(source, 0, 0);
    }
    let linearSteps: number | undefined;
    const linearStepsInput = findInput("LINEAR_STEPS");
    if (linearStepsInput) {
        const source = requireInputSource(linearStepsInput, "LINEAR_STEPS");
        if (source.count > 0) linearSteps = readRawFloat(source, 0, 0);
    }

    const parseTangent =
        /**
         * 解析 `IN_TANGENT` 或 `OUT_TANGENT` 输入：不存在时返回 `undefined`；存在时要求 source 分量数为 `componentCount`（纯值切线）或 `componentCount + 1`（每帧首分量为时间），且数量不少于关键帧数，否则调用 `fail` 报错。返回带 `hasTime` 标记的切线源。
         * @param semantic 切线语义，只能是 `IN_TANGENT` 或 `OUT_TANGENT`。
         * @returns 切线数据源及其是否含时间分量；未提供该输入时为 `undefined`。
         */
        (semantic: "IN_TANGENT" | "OUT_TANGENT"): DaeTangentSource | undefined => {
        const inputEl = findInput(semantic);
        if (!inputEl) return undefined;
        const source = requireInputSource(inputEl, semantic);
        if (source.componentCount !== componentCount && source.componentCount !== componentCount + 1) {
            fail(
                label,
                `sampler #${id} 的 ${semantic} source #${source.id} 分量数 ${source.componentCount} 必须为 ${componentCount}（1D 切线）或 ${componentCount + 1}（含时间分量）。`
            );
        }
        const hasTime = source.componentCount === componentCount + 1;
        if (source.count < keyCount) {
            fail(label, `sampler #${id} 的 ${semantic} 数量 ${source.count} 少于关键帧数 ${keyCount}。`);
        }
        return { source, hasTime };
    };
    const inTangent = parseTangent("IN_TANGENT");
    const outTangent = parseTangent("OUT_TANGENT");
    const hasCurved = segmentInterpolations.some(interp =>
        interp === "BEZIER" || interp === "HERMITE" || interp === "CARDINAL" || interp === "BSPLINE"
    );
    if (hasCurved) {
        const needsTangents = segmentInterpolations.some(interp => interp === "BEZIER" || interp === "HERMITE");
        if (needsTangents && (!inTangent || !outTangent)) {
            context.addWarning(
                `${label}/sampler#${id}: BEZIER/HERMITE 缺少 IN_TANGENT/OUT_TANGENT，相关段按 LINEAR 处理。`
            );
            for (let i = 0; i < segmentInterpolations.length; i++) {
                if (segmentInterpolations[i] === "BEZIER" || segmentInterpolations[i] === "HERMITE") {
                    segmentInterpolations[i] = "LINEAR";
                }
            }
        }
    }
    return {
        id,
        times,
        keyCount,
        output,
        componentCount,
        segmentInterpolations,
        ...(inTangent ? { inTangent } : {}),
        ...(outTangent ? { outTangent } : {}),
        tension,
        ...(linearSteps !== undefined ? { linearSteps } : {})
    };
}

/**
 * 读取某关键帧、某分量上的切线值：切线带时间时从每帧第 0 个分量取时间、从 `1 + component` 取切线值；否则切线值取第 `component` 分量，并使用调用方给定的 `fallbackTime` 作为时间（BEZIER 默认取 `t0 + dt/3` 或 `t0 + 2*dt/3` 的控制点时间，HERMITE 传 0）。
 * @param tangent 要读取的入/出切线源（含 `hasTime` 与 `source`）。
 * @param keyIndex 关键帧索引（HERMITE 用出切线取 `lo`、入切线取 `hi`；BEZIER 取对应控制点所在帧）。
 * @param component 输出值分量索引（从 0 开始）。
 * @param fallbackTime 切线源不含时间分量时使用的替代时间值。
 * @returns `{ time, value }`：控制点时间与切线值，均取自切线 source（或 fallback 时间）。
 */
function readTangentValue(
    tangent: DaeTangentSource,
    keyIndex: number,
    component: number,
    fallbackTime: number
): {
    /**
     * 切线控制点的时间坐标：切线带 `hasTime` 时来自每帧第 0 个分量，否则为传入的回退时间。
     */
    time: number;
    /**
     * 该关键帧、该分量的切线值（BEZIER 中即对应控制点的值坐标）。
     */
    value: number;
} {
    if (tangent.hasTime) {
        return {
            time: readRawFloat(tangent.source, keyIndex, 0),
            value: readRawFloat(tangent.source, keyIndex, 1 + component)
        };
    }
    return {
        time: fallbackTime,
        value: readRawFloat(tangent.source, keyIndex, component)
    };
}

/**
 * 求时间→标量值三次 Bezier 曲线在 `time` 处的值：控制点为 `(t0,v0)`、`(c0t,c0v)`、`(c1t,c1v)`、`(t1,v1)`。先按时间轴三次多项式用牛顿法反解参数 `u`（最多 10 次），残差过大时以 48 次二分兜底；若两控制点时间恰在区间的 1/3、2/3 处则直接按线性参数求值。时间区间退化（`t1 <= t0`）时返回 `v0`。
 * @param t0 起始关键帧时间。
 * @param v0 起始关键帧值。
 * @param c0t 第一个控制点的时间坐标（BEZIER 为出切线时间，HERMITE 为 `t0 + outTangent.time / 3`）。
 * @param c0v 第一个控制点的值坐标。
 * @param c1t 第二个控制点的时间坐标（BEZIER 为入切线时间，HERMITE 为 `t1 - inTangent.time / 3`）。
 * @param c1v 第二个控制点的值坐标。
 * @param t1 结束关键帧时间。
 * @param v1 结束关键帧值。
 * @param time 待求值的时间；反解出的参数会被钳制到 `[0, 1]`。
 * @returns 该时间处的插值结果。
 */
function cubicBezierEvaluate(
    t0: number, v0: number,
    c0t: number, c0v: number,
    c1t: number, c1v: number,
    t1: number, v1: number,
    time: number
): number {
    const dt = t1 - t0;
    if (!(dt > 0)) return v0;
    let u: number;
    const linearControls = Math.abs(c0t - (t0 + dt / 3)) <= 1e-9 * Math.max(1, Math.abs(dt)) &&
        Math.abs(c1t - (t0 + 2 * dt / 3)) <= 1e-9 * Math.max(1, Math.abs(dt));
    if (linearControls) {
        u = (time - t0) / dt;
    } else {
        const bezierX =
            /**
             * 三次 Bezier 时间轴多项式在曲线参数 `x` 处的取值：`(1-x)^3*t0 + 3(1-x)^2*x*c0t + 3(1-x)x^2*c1t + x^3*t1`。
             * @param x Bezier 曲线参数，迭代过程中位于 `[0, 1]`。
             * @returns 该参数对应的时间坐标。
             */
            (x: number): number => {
            const inv = 1 - x;
            return inv * inv * inv * t0 + 3 * inv * inv * x * c0t + 3 * inv * x * x * c1t + x * x * x * t1;
        };
        const derivativeX =
            /**
             * 时间轴三次 Bezier 多项式对参数 `x` 的导数，用于牛顿法反解：`3(1-x)^2*(c0t-t0) + 6(1-x)x*(c1t-c0t) + 3x^2*(t1-c1t)`。
             * @param x Bezier 曲线参数。
             * @returns 时间坐标对参数的导数。
             */
            (x: number): number => {
            const inv = 1 - x;
            return 3 * inv * inv * (c0t - t0) + 6 * inv * x * (c1t - c0t) + 3 * x * x * (t1 - c1t);
        };
        u = Math.max(0, Math.min(1, (time - t0) / dt));
        for (let iteration = 0; iteration < 10; iteration++) {
            const x = bezierX(u) - time;
            if (Math.abs(x) < 1e-12 * Math.max(1, Math.abs(time))) break;
            const derivative = derivativeX(u);
            if (Math.abs(derivative) < 1e-15) break;
            const next = Math.max(0, Math.min(1, u - x / derivative));
            if (Math.abs(next - u) < 1e-14) { u = next; break; }
            u = next;
        }
        if (Math.abs(bezierX(u) - time) > 1e-8 * Math.max(1, Math.abs(time))) {
            let lo = 0, hi = 1;
            for (let iteration = 0; iteration < 48; iteration++) {
                const mid = (lo + hi) * 0.5;
                if (bezierX(mid) < time) lo = mid;
                else hi = mid;
            }
            u = (lo + hi) * 0.5;
        }
    }
    u = Math.max(0, Math.min(1, u));
    const inv = 1 - u;
    return inv * inv * inv * v0 + 3 * inv * inv * u * c0v + 3 * inv * u * u * c1v + u * u * u * v1;
}

/**
 * 原始 sampler 的求值核心：将 `time` 钳制在首尾关键帧范围内，二分定位关键帧区间后按该段插值类型把结果写入 `out`（长度 `componentCount`）。支持 `STEP`、`LINEAR`/`LINEAR_NORM`、`CARDINAL`（无切线时按带张力的 Hermite 与相邻点计算）、`BSPLINE`（均匀三次 B 样条，不经过内部关键帧）、`BEZIER`（以切线为控制点）以及 `HERMITE`/带切线的 `CARDINAL`（把切线换算为三次 Bezier 控制点）；缺少切线的曲线段回退为线性插值。
 * @param sampler 已解析的 `DaeSampler`，提供时间、输出、逐段插值类型与切线。
 * @param time 待求值的动画时间（与 `sampler.times` 同单位）。
 * @param out 输出缓冲，长度至少为 `sampler.componentCount`，函数会就地写入所有分量。
 */
function evaluateDaeSamplerRaw(
    sampler: DaeSampler,
    time: number,
    out: Float64Array
): void {
    const times = sampler.times;
    const count = sampler.keyCount;
    const components = sampler.componentCount;
    const readKey =
        /**
         * 从 sampler 的 OUTPUT source 读取指定关键帧、指定分量的原始值（即 `readRawFloat(sampler.output, keyIndex, component)`）。
         * @param keyIndex 关键帧索引（`0` 到 `keyCount - 1`）。
         * @param component 分量索引（`0` 到 `componentCount - 1`）。
         * @returns 该关键帧该分量的数值。
         */
        (keyIndex: number, component: number): number => readRawFloat(sampler.output, keyIndex, component);
    if (count === 1 || time <= times[0]) {
        for (let c = 0; c < components; c++) out[c] = readKey(0, c);
        return;
    }
    if (time >= times[count - 1]) {
        for (let c = 0; c < components; c++) out[c] = readKey(count - 1, c);
        return;
    }
    let lo = 0, hi = count - 1;
    while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1;
        if (times[mid] <= time) lo = mid;
        else hi = mid;
    }
    const interp = sampler.segmentInterpolations[Math.min(lo, sampler.segmentInterpolations.length - 1)];
    // BSPLINE 不经过内部关键帧（只插值首尾），不能把 time == times[lo] 直接当作关键值返回。
    if (time === times[lo] && interp !== "BSPLINE") {
        for (let c = 0; c < components; c++) out[c] = readKey(lo, c);
        return;
    }
    const t0 = times[lo], t1 = times[hi];
    const dt = t1 - t0;
    const u = dt > 0 ? (time - t0) / dt : 0;
    if (interp === "STEP") {
        for (let c = 0; c < components; c++) out[c] = readKey(lo, c);
        return;
    }
    if (interp === "LINEAR" || interp === "LINEAR_NORM") {
        for (let c = 0; c < components; c++) {
            const v0 = readKey(lo, c), v1 = readKey(hi, c);
            out[c] = v0 + (v1 - v0) * u;
        }
        return;
    }
    const cardinalWithTangents = interp === "CARDINAL" && sampler.inTangent !== undefined && sampler.outTangent !== undefined;
    if (interp === "CARDINAL" && !cardinalWithTangents) {
        const scale = 1 - sampler.tension;
        for (let c = 0; c < components; c++) {
            const v0 = readKey(lo, c);
            const v1 = readKey(hi, c);
            const prev = lo - 1 >= 0 ? readKey(lo - 1, c) : 2 * v0 - v1;
            const next = hi + 1 < count ? readKey(hi + 1, c) : 2 * v1 - v0;
            const tangent0 = 0.5 * scale * (v1 - prev);
            const tangent1 = 0.5 * scale * (next - v0);
            const u2 = u * u, u3 = u2 * u;
            const h00 = 2 * u3 - 3 * u2 + 1;
            const h10 = u3 - 2 * u2 + u;
            const h01 = -2 * u3 + 3 * u2;
            const h11 = u3 - u2;
            out[c] = h00 * v0 + h10 * tangent0 + h01 * v1 + h11 * tangent1;
        }
        return;
    }
    if (interp === "BSPLINE") {
        for (let c = 0; c < components; c++) {
            const v0 = readKey(lo, c);
            const v1 = readKey(hi, c);
            const prev = lo - 1 >= 0 ? readKey(lo - 1, c) : 2 * v0 - v1;
            const next = hi + 1 < count ? readKey(hi + 1, c) : 2 * v1 - v0;
            const u2 = u * u, u3 = u2 * u;
            const inv = 1 - u;
            out[c] = (
                inv * inv * inv * prev +
                (3 * u3 - 6 * u2 + 4) * v0 +
                (-3 * u3 + 3 * u2 + 3 * u + 1) * v1 +
                u3 * next
            ) / 6;
        }
        return;
    }
    if (interp === "BEZIER" || interp === "HERMITE" || cardinalWithTangents) {
        const outTangent = sampler.outTangent;
        const inTangent = sampler.inTangent;
        if (!outTangent || !inTangent) {
            for (let c = 0; c < components; c++) {
                const v0 = readKey(lo, c), v1 = readKey(hi, c);
                out[c] = v0 + (v1 - v0) * u;
            }
            return;
        }
        for (let c = 0; c < components; c++) {
            const v0 = readKey(lo, c);
            const v1 = readKey(hi, c);
            const isBezier = interp === "BEZIER";
            const outT = readTangentValue(outTangent, lo, c, isBezier ? t0 + dt / 3 : 0);
            const inT = readTangentValue(inTangent, hi, c, isBezier ? t0 + 2 * dt / 3 : 0);
            if (isBezier) {
                out[c] = cubicBezierEvaluate(
                    t0, v0, outT.time, outT.value, inT.time, inT.value, t1, v1, time
                );
            } else {
                const c0t = t0 + outT.time / 3;
                const c0v = v0 + outT.value / 3;
                const c1t = t1 - inT.time / 3;
                const c1v = v1 - inT.value / 3;
                out[c] = cubicBezierEvaluate(
                    t0, v0, c0t, c0v, c1t, c1v, t1, v1, time
                );
            }
        }
        return;
    }
    for (let c = 0; c < components; c++) {
        const v0 = readKey(lo, c), v1 = readKey(hi, c);
        out[c] = v0 + (v1 - v0) * u;
    }
}

export interface DaeSamplerDescriptor {
    /**
     * 来源 sampler 的 id（解析时缺少 id 会使用 label），用于标识与诊断原始曲线。
     */
    id: string;
    /**
     * 插值摘要：所有段同类型时是单个 `DaeInterpolation` 字符串，逐段不同时是插值数组（与 `segmentInterpolations` 一致）。
     */
    interpolation: DaeInterpolation | DaeInterpolation[];
    /**
     * 逐段插值类型数组，每段一项（`keyCount - 1` 段，单关键帧时 1 项），保留每段可能不同的曲线类型。
     */
    segmentInterpolations: DaeInterpolation[];
    /**
     * 每个关键帧的分量数（如标量权重 1、translate 3、完整矩阵 16）。
     */
    componentCount: number;
    /**
     * 关键帧数量，即 `times.length` 与 `values.length / componentCount`。
     */
    keyCount: number;
    /**
     * 按非递减顺序排列的关键帧时间（`Float32Array`），单位与动画时间轴一致。
     */
    times: Float32Array;
    /**
     * 展平的关键帧输出值（`Float32Array`，长度 `keyCount * componentCount`），按帧主序存放：第 k 帧第 c 个分量位于 `k * componentCount + c`。
     */
    values: Float32Array;
    /**
     * CARDINAL 插值的张力（对应 COLLADA `TENSION` 输入，默认 0）；CARDINAL 段未同时提供入/出切线时，切线按 `1 - tension` 缩放。
     */
    tension: number;
    /**
     * 可选的 `LINEAR_STEPS` 原始值（线性细分步数）；原 sampler 未提供该输入时为 `undefined`。
     */
    linearSteps?: number;
    /**
     * 可选的入切线数据；仅当原 sampler 提供 `IN_TANGENT` 输入时存在。
     */
    inTangents?: {
        /**
         * 入切线每帧是否带时间分量（宽度为 `componentCount + 1`，首分量是时间）。
         */
        hasTime: boolean;
        /**
         * 展平的入切线数据（`Float32Array`），长度 `keyCount * (componentCount + (hasTime ? 1 : 0))`；每帧先放时间（若有）再放各值分量的切线。
         */
        values: Float32Array;
    };
    /**
     * 可选的出切线数据；仅当原 sampler 提供 `OUT_TANGENT` 输入时存在。
     */
    outTangents?: {
        /**
         * 出切线每帧是否带时间分量（宽度为 `componentCount + 1`，首分量是时间）。
         */
        hasTime: boolean;
        /**
         * 展平的出切线数据（`Float32Array`），长度 `keyCount * (componentCount + (hasTime ? 1 : 0))`；每帧先放时间（若有）再放各值分量的切线。
         */
        values: Float32Array;
    };
}

/** 将解析后的 COLLADA sampler 序列化为可保留原始曲线类型/关键帧的精确描述符。
 * @param sampler 要序列化的解析后 sampler；其输出值、时间、逐段插值、张力和入/出切线会被拷贝进 Float32Array 描述符。
 */
function serializeDaeSampler(sampler: DaeSampler): DaeSamplerDescriptor {
    const components = sampler.componentCount;
    const values = new Float32Array(sampler.keyCount * components);
    for (let k = 0; k < sampler.keyCount; k++) {
        for (let c = 0; c < components; c++) {
            values[k * components + c] = readRawFloat(sampler.output, k, c);
        }
    }
    const serializeTangent =
        /**
         * 把切线源展平为 `Float32Array`：宽度为 `componentCount + (hasTime ? 1 : 0)`，按关键帧顺序逐帧拷贝每帧的全部切线分量（含时间分量，若存在）。
         * @param tangent 要序列化的 `DaeTangentSource`，提供 `hasTime` 与 `source`。
         * @returns `{ hasTime, values }` 对象，可直接用作描述符的 `inTangents`/`outTangents`。
         */
        (tangent: DaeTangentSource): {
            /**
             * 切线每帧是否含时间分量（为真时每帧宽度为 `componentCount + 1`，首分量为时间）。
             */
            hasTime: boolean;
            /**
             * 展平的切线 `Float32Array`，长度 `keyCount * 宽度`，按关键帧主序存放。
             */
            values: Float32Array;
        } => {
        const width = components + (tangent.hasTime ? 1 : 0);
        const data = new Float32Array(sampler.keyCount * width);
        for (let k = 0; k < sampler.keyCount; k++) {
            for (let c = 0; c < width; c++) {
                data[k * width + c] = readRawFloat(tangent.source, k, c);
            }
        }
        return { hasTime: tangent.hasTime, values: data };
    };
    const uniqueInterpolations = Array.from(new Set(sampler.segmentInterpolations));
    return {
        id: sampler.id,
        interpolation: uniqueInterpolations.length === 1 ? uniqueInterpolations[0] : sampler.segmentInterpolations.slice(),
        segmentInterpolations: sampler.segmentInterpolations.slice(),
        componentCount: components,
        keyCount: sampler.keyCount,
        times: Float32Array.from(sampler.times),
        values,
        tension: sampler.tension,
        ...(sampler.linearSteps !== undefined ? { linearSteps: sampler.linearSteps } : {}),
        ...(sampler.inTangent ? { inTangents: serializeTangent(sampler.inTangent) } : {}),
        ...(sampler.outTangent ? { outTangents: serializeTangent(sampler.outTangent) } : {})
    };
}

/**
 * 按原始 COLLADA 曲线类型（LINEAR/STEP/BEZIER/HERMITE/CARDINAL/BSPLINE）精确求值 sampler 描述符。
 * 不依赖自适应重采样后的 LINEAR 轨道，适用于 nodeTracks.sourceSamplers / morph/property track 的 daeSampler。
 * @param descriptor 序列化后的 sampler 描述符；按其 `times`、`values`、`segmentInterpolations`/`interpolation` 与切线数据重建原曲线求值。
 * @param time 待求值的时间（与描述符 `times` 同单位）。
 * @param out 可选输出缓冲；长度不小于 `componentCount` 时写入其中（`Float64Array` 入参仍返回新的 `Float32Array`），否则新建 `Float32Array` 返回。
 */
export function sampleDaeSamplerDescriptor(
    descriptor: DaeSamplerDescriptor,
    time: number,
    out?: Float64Array | Float32Array
): Float32Array {
    const components = descriptor.componentCount;
    const makeSource =
        /**
         * 用描述符里展平的 `Float32Array` 构造临时 `RawFloatSource`（沿用 `descriptor.id`，`offset=0`、`stride=width`、`count=keyCount`、`componentCount=width`、`hasAccessor=true`），以便复用原始 sampler 求值路径。
         * @param values 展平的数据数组（关键帧输出值或切线值）。
         * @param width 每帧宽度：输出为 `componentCount`，切线为 `componentCount + (hasTime ? 1 : 0)`。
         * @returns 可被 `readRawFloat` 直接读取的临时 source。
         */
        (values: Float32Array, width: number): RawFloatSource => ({
        id: descriptor.id,
        values: Float64Array.from(values),
        offset: 0,
        stride: width,
        count: descriptor.keyCount,
        paramNames: [],
        paramTypes: [],
        componentCount: width,
        hasAccessor: true
    });
    const tangentSource =
        /**
         * 把描述符中的切线 `{ hasTime, values }` 转为内部 `DaeTangentSource`：用 `makeSource` 包成 `RawFloatSource`（`hasTime` 为真时宽度加 1），并保留 `hasTime` 标记。
         * @param tangent 描述符中的切线数据对象；未提供时为 `undefined`，此时返回 `undefined`。
         * @returns 内部切线源；无切线时为 `undefined`。
         */
        (tangent: {
            /**
             * 该切线是否每帧带有时间分量（决定每帧宽度是 `componentCount` 还是 `componentCount + 1`）。
             */
            hasTime: boolean;
            /**
             * 展平的切线数据 `Float32Array`，按帧存放，每帧宽度为 `componentCount + (hasTime ? 1 : 0)`。
             */
            values: Float32Array;
        } | undefined): DaeTangentSource | undefined => {
        if (!tangent) return undefined;
        return {
            source: makeSource(tangent.values, components + (tangent.hasTime ? 1 : 0)),
            hasTime: tangent.hasTime
        };
    };
    const sampler: DaeSampler = {
        id: descriptor.id,
        times: Float64Array.from(descriptor.times),
        keyCount: descriptor.keyCount,
        output: makeSource(descriptor.values, components),
        componentCount: components,
        segmentInterpolations: descriptor.segmentInterpolations?.length
            ? descriptor.segmentInterpolations.slice()
            : [Array.isArray(descriptor.interpolation) ? descriptor.interpolation[0] ?? "LINEAR" : descriptor.interpolation],
        ...(descriptor.inTangents ? { inTangent: tangentSource(descriptor.inTangents) } : {}),
        ...(descriptor.outTangents ? { outTangent: tangentSource(descriptor.outTangents) } : {}),
        tension: descriptor.tension ?? 0,
        ...(descriptor.linearSteps !== undefined ? { linearSteps: descriptor.linearSteps } : {})
    };
    const temp = new Float64Array(components);
    evaluateDaeSamplerRaw(sampler, time, temp);
    if (out && out.length >= components) {
        out.set(temp);
        return out instanceof Float32Array ? out : Float32Array.from(temp);
    }
    return Float32Array.from(temp);
}

/**
 * 合并多组关键帧时间：合并后升序排序，按相对容差 `1e-7 * max(1, |t|, |last|)` 去掉与上一保留值过近的重复点，返回严格递增的时间数组。
 * @param groups 待合并的各组时间序列（数组或 `Float64Array` 等类数组），只读取不修改。
 * @returns 升序且近似去重后的时间数组。
 */
function mergeSampleTimes(groups: ArrayLike<number>[]): number[] {
    const all: number[] = [];
    for (const group of groups) {
        for (let i = 0; i < group.length; i++) all.push(group[i]);
    }
    all.sort((a, b) => a - b);
    const result: number[] = [];
    for (const time of all) {
        if (result.length === 0) {
            result.push(time);
            continue;
        }
        const last = result[result.length - 1];
        if (time - last > 1e-7 * Math.max(1, Math.abs(time), Math.abs(last))) result.push(time);
    }
    return result;
}

/**
 * 为 sampler 计算烘焙/重采样用的时间采样点：保留原始关键帧时间；对曲线段（BEZIER、CARDINAL、HERMITE、BSPLINE，或 `forceCurve` 为真时的非 STEP 段）做最多 6 层中点二分细分，当中点值与两端线性插值之差不超过 `CURVE_SAMPLE_TOLERANCE * max(1, 轨道峰值) * max(1, 端/中点值绝对值)` 时停止并输出中点与端点；`addStepBreakpoints` 为真时在 STEP 段结束前 `0.1%` 处插入断点以保留阶跃。结果排序后按 `1e-9` 去重。
 * @param sampler 提供关键帧时间、输出值和逐段插值类型的 `DaeSampler`。
 * @param forceCurve 为 `true` 时即使段类型是 LINEAR 等非曲线类型，除 STEP 外也执行自适应曲线细分（用于需要精确重采样的通道）。
 * @param addStepBreakpoints 为 `true` 时在每个 STEP 段结束前约 `0.1%` 段长处追加断点时间，使烘焙后的线性轨道能复现阶跃。
 * @returns 升序的时间数组，包含原始关键帧、细分点与阶跃断点。
 */
function computeChannelSampleTimes(
    sampler: DaeSampler,
    forceCurve: boolean,
    addStepBreakpoints: boolean
): number[] {
    const times = Array.from(sampler.times);
    const count = sampler.keyCount;
    const components = sampler.componentCount;
    if (count <= 1) return times;
    const outA = new Float64Array(components);
    const outB = new Float64Array(components);
    const outMid = new Float64Array(components);
    const maxAbs =
        /**
         * 返回数组前 `componentCount` 个分量绝对值的最大值，并与 1 取较大者，作为误差容限的缩放基准（下限为 1）。
         * @param arr 某个时间的采样值数组（通常为 `Float64Array`，至少 `componentCount` 个元素）。
         * @returns `max(1, max_c |arr[c]|)`。
         */
        (arr: Float64Array): number => {
        let max = 1;
        for (let c = 0; c < components; c++) max = Math.max(max, Math.abs(arr[c]));
        return max;
    };
    let peak = 1;
    for (let k = 0; k < count; k++) {
        for (let c = 0; c < components; c++) peak = Math.max(peak, Math.abs(readRawFloat(sampler.output, k, c)));
    }
    const tolerance = CURVE_SAMPLE_TOLERANCE * Math.max(1, peak);
    const result: number[] = [];
    const emit =
        /**
         * 向结果追加一个采样时间：若与上一次追加的时间相差不超过 `1e-9` 则忽略，避免近重复点。
         * @param time 待追加的采样时间（与 sampler 的 `times` 同单位）。
         */
        (time: number): void => {
        if (result.length === 0 || time - result[result.length - 1] > 1e-9) result.push(time);
    };
    emit(times[0]);
    for (let i = 0; i < count - 1; i++) {
        const t0 = times[i], t1 = times[i + 1];
        const interp = sampler.segmentInterpolations[Math.min(i, sampler.segmentInterpolations.length - 1)];
        if (!(t1 > t0)) continue;
        const curved = interp === "BEZIER" || interp === "CARDINAL" || interp === "HERMITE" || interp === "BSPLINE";
        const shouldCurve = curved || (forceCurve && interp !== "STEP");
        if (interp === "STEP" && addStepBreakpoints) {
            const breakTime = t1 - (t1 - t0) * 1e-3;
            if (breakTime > t0) emit(breakTime);
            emit(t1);
            continue;
        }
        if (!shouldCurve) {
            emit(t1);
            continue;
        }
        evaluateDaeSamplerRaw(sampler, t0, outA);
        evaluateDaeSamplerRaw(sampler, t1, outB);
        const subdivide =
            /**
             * 在时间区间 `[a, b]` 内自适应细分曲线：求中点值并与两端值的线性插值比较，误差不超过 `CURVE_SAMPLE_TOLERANCE * max(1, 轨道峰值) * max(1, 端/中点值绝对值)` 或 `depth <= 0` 时把中点和 `b` 输出到结果；否则分别递归细分 `[a, mid]` 与 `[mid, b]`。
             * @param a 区间起始时间。
             * @param b 区间结束时间。
             * @param va `a` 处的求值结果副本（至少 `componentCount` 个分量）。
             * @param vb `b` 处的求值结果副本。
             * @param depth 剩余细分深度；顶层调用传 6，`<= 0` 时停止细分。
             */
            (a: number, b: number, va: Float64Array, vb: Float64Array, depth: number): void => {
            const mid = (a + b) * 0.5;
            evaluateDaeSamplerRaw(sampler, mid, outMid);
            let error = 0;
            const midCopy = outMid.slice();
            for (let c = 0; c < components; c++) {
                error = Math.max(error, Math.abs(midCopy[c] - 0.5 * (va[c] + vb[c])));
            }
            const scale = Math.max(1, maxAbs(va), maxAbs(vb), maxAbs(midCopy));
            if (depth <= 0 || error <= tolerance * scale) {
                emit(mid);
                emit(b);
                return;
            }
            subdivide(a, mid, va, midCopy, depth - 1);
            evaluateDaeSamplerRaw(sampler, mid, outMid);
            subdivide(mid, b, outMid.slice(), vb, depth - 1);
        };
        subdivide(t0, t1, outA.slice(), outB.slice(), 6);
    }
    result.sort((a, b) => a - b);
    const unique: number[] = [];
    for (const time of result) {
        if (unique.length === 0 || time - unique[unique.length - 1] > 1e-9) unique.push(time);
    }
    return unique;
}

/**
 * 按顺序在 `nodeLookupById`、`nodeLookupBySid`、`nodeLookupByName` 中解析节点键，返回首个命中的节点记录列表；三类索引均未命中时返回 `undefined`。
 * @param state 场景状态，提供三类节点查找表。
 * @param key 通道目标中的节点键（id、sid 或 name）。
 * @returns 匹配的节点记录列表（可能因实例化而有多个），未找到时为 `undefined`。
 */
function resolveNodeRecordsByKey(state: SceneState, key: string): NodeRecord[] | undefined {
    return state.nodeLookupById.get(key) ?? state.nodeLookupBySid.get(key) ?? state.nodeLookupByName.get(key);
}

/**
 * 将通道目标的分量后缀解析为零基索引：`X`/`S`→0、`Y`/`T`→1、`Z`→2、`W`/`ANGLE`→3；纯十进制数字按非负安全整数解析；其余文本返回 `undefined`。
 * @param text 分量后缀文本（如 `X`、`Y`、`Z`、`W`、`ANGLE` 或 `0`、`1` 等数字）。
 * @returns 对应的零基分量索引；无法识别或数字超出安全整数范围时为 `undefined`。
 */
function parseComponentIndex(text: string): number | undefined {
    const upper = text.trim().toUpperCase();
    if (upper === "X" || upper === "S") return 0;
    if (upper === "Y" || upper === "T") return 1;
    if (upper === "Z") return 2;
    if (upper === "W" || upper === "ANGLE") return 3;
    if (/^[0-9]+$/.test(upper)) {
        const value = Number(upper);
        return Number.isSafeInteger(value) ? value : undefined;
    }
    return undefined;
}

/**
 * 规范化相机属性名：去除首尾空白并转小写后查 `CAMERA_PROPERTY_ALIASES`；未命中时把连字符和空白替换为 `_` 再查，仍未命中则返回去空白后的原始文本。
 * @param name 从通道 target 提取的相机属性名（可能含大小写或 `-`/空格等分隔符变体）。
 * @returns 别名表映射后的规范相机属性名，或未命中时的去空白原名。
 */
function normalizeDaeCameraProperty(name: string): string {
    const trimmed = name.trim();
    const lower = trimmed.toLowerCase();
    return CAMERA_PROPERTY_ALIASES[lower] ?? CAMERA_PROPERTY_ALIASES[lower.replace(/[-\s]+/g, "_")] ?? trimmed;
}

/**
 * 规范化灯光属性名：去除首尾空白并转小写后查 `LIGHT_PROPERTY_ALIASES`；未命中时把连字符和空白替换为 `_` 再查，仍未命中则返回去空白后的原始文本。
 * @param name 从通道 target 提取的灯光属性名（可能含大小写或 `-`/空格等分隔符变体）。
 * @returns 别名表映射后的规范灯光属性名，或未命中时的去空白原名。
 */
function normalizeDaeLightProperty(name: string): string {
    const trimmed = name.trim();
    const lower = trimmed.toLowerCase();
    return LIGHT_PROPERTY_ALIASES[lower] ?? LIGHT_PROPERTY_ALIASES[lower.replace(/[-\s]+/g, "_")] ?? trimmed;
}

/**
 * 尝试把通道 target 识别为已解析相机或灯光的属性通道：按 `id/.../prop`、`id.prop`、`id(prop)` 前缀形式匹配相机（先）与灯光（后）的 id，取属性段并剥去尾部 `(分量)` 或 `.分量` 得到 `propertyName`，再经对应规范化函数得到 `canonicalProperty`。
 * @param target 已去掉前导 `#` 的 `<channel target>` 文本。
 * @param context 解析上下文，其 `cameras` 与 `lights` 映射的键作为候选 id 集合。
 * @returns 匹配到的 `camera`/`light` 目标描述（含 id、属性原名与规范名）；没有任何相机或灯光 id 前缀匹配时返回 `null`。
 */
function matchCameraOrLightChannelTarget(
    target: string,
    context: ParseContext
): ParsedChannelTarget | null {
    const candidates: Array<{
        /**
         * 候选目标类别，区分相机 `camera` 与灯光 `light`，决定后续属性规范化与输出方向。
         */
        type: "camera" | "light";
        /**
         * 候选相机或灯光的 id（来自 `context.cameras` / `context.lights` 的键）。
         */
        id: string;
    }> = [];
    for (const id of context.cameras.keys()) candidates.push({ type: "camera", id });
    for (const id of context.lights.keys()) candidates.push({ type: "light", id });
    for (const candidate of candidates) {
        const id = candidate.id;
        let propertyText: string | undefined;
        if (target.startsWith(`${id}/`)) {
            const remainder = target.slice(id.length + 1);
            const segments = remainder.split("/").filter(segment => segment.length > 0);
            propertyText = segments[segments.length - 1];
        } else if (target.startsWith(`${id}.`)) {
            propertyText = target.slice(id.length + 1);
        } else if (target.startsWith(`${id}(`) && target.endsWith(")")) {
            propertyText = target.slice(id.length + 1, -1);
        }
        if (!propertyText) continue;
        const baseProperty = propertyText.replace(/\([^()]*\)$/, "").replace(/\.[^.]+$/, "");
        if (candidate.type === "camera") {
            return {
                kind: "camera",
                cameraId: id,
                propertyName: baseProperty,
                canonicalProperty: normalizeDaeCameraProperty(baseProperty)
            };
        }
        return {
            kind: "light",
            lightId: id,
            propertyName: baseProperty,
            canonicalProperty: normalizeDaeLightProperty(baseProperty)
        };
    }
    return null;
}

/**
 * 将 `<channel target>` 解析为结构化目标：先去掉前导 `#`；若直接匹配 morph controller id 或 `morphId(0)`/`morphId.0` 形式则返回带可选 `morphTargetIndex` 的 `morph`；再尝试相机/灯光属性匹配；对含 `/` 的节点目标从右向左尝试把较长前缀当作节点键（id/sid/name）、剩余部分作为 `transformSid` 与可选分量后缀（若首个候选记录的变换项中存在 sid 恰为完整剩余部分则不拆分分量），否则把整个 target 当作节点键。无法匹配时返回 `null`。
 * @param targetText `<channel>` 的原始 `target` 属性文本。
 * @param context 解析上下文，用于查 morph controller、相机与灯光。
 * @param state 场景状态，用于按 id/sid/name 查找节点记录。
 * @returns 解析后的 `ParsedChannelTarget`；无法识别任何节点、morph、相机或灯光目标时为 `null`。
 */
function parseChannelTarget(
    targetText: string,
    context: ParseContext,
    state: SceneState
): ParsedChannelTarget | null {
    let target = targetText.trim();
    if (target.startsWith("#")) target = target.slice(1);
    if (target.length === 0) return null;

    // morph 控制器：target="morphId" / "morphId(0)" / "morphId.0"
    const morphExact = context.controllers.get(target);
    if (morphExact && morphExact.type === "morph") {
        return { kind: "morph", morphControllerId: morphExact.id };
    }
    const morphSuffix = /^(.*?)(?:\(([^()]*)\)|\.([^.()]+))$/.exec(target);
    if (morphSuffix) {
        const baseController = context.controllers.get(morphSuffix[1]);
        if (baseController && baseController.type === "morph") {
            const indexText = morphSuffix[2] ?? morphSuffix[3];
            const parsedIndex = indexText !== undefined ? parseComponentIndex(indexText) : undefined;
            return {
                kind: "morph",
                morphControllerId: baseController.id,
                ...(parsedIndex !== undefined ? { morphTargetIndex: parsedIndex } : {})
            };
        }
    }

    const cameraOrLight = matchCameraOrLightChannelTarget(target, context);
    if (cameraOrLight) return cameraOrLight;

    if (target.includes("/")) {
        const parts = target.split("/");
        for (let split = parts.length - 1; split >= 1; split--) {
            const nodeKey = parts.slice(0, split).join("/");
            const remainder = parts.slice(split).join("/");
            const records = resolveNodeRecordsByKey(state, nodeKey);
            if (records && records.length > 0) {
                let sidText = remainder;
                let component: number | undefined;
                const componentMatch = /^(.*?)(?:\(([^()]*)\)|\.([^.()]+))$/.exec(remainder);
                if (componentMatch) {
                    const candidateBase = componentMatch[1];
                    const componentText = componentMatch[2] ?? componentMatch[3] ?? "";
                    const baseRecords = records;
                    const exactSidExists = baseRecords[0].items.some(item => item.sid === remainder);
                    if (!exactSidExists) {
                        sidText = candidateBase;
                        component = parseComponentIndex(componentText);
                    }
                }
                return {
                    kind: "node",
                    records,
                    transformSid: sidText,
                    ...(component !== undefined ? { component } : {})
                };
            }
        }
        return null;
    }

    const records = resolveNodeRecordsByKey(state, target);
    if (records && records.length > 0) {
        return { kind: "node", records };
    }
    return null;
}

interface TransformTargetMatch {
    /**
     * 匹配到的节点变换项在 `record.items` 中的索引列表；整节点矩阵目标或未匹配时为空（是否匹配由 `matched` 标记）。
     */
    itemIndexes: number[];
    /**
     * 变换项内被驱动的分量索引（如 translate 的 X/Y/Z 或 rotate 的 Y/ANGLE），沿用目标解析出的值；未指定时为 `undefined`。
     */
    component?: number;
    /**
     * 匹配结果是否要求把 16 分量通道作为整个节点的局部矩阵覆盖应用，而不是写入 `record.items` 中的单个变换项。
     */
    wholeNodeMatrix: boolean;
    /**
     * 是否确实找到可接收该通道的节点变换项或整节点矩阵；`false` 时调用方会跳过该绑定并记录告警。
     */
    matched: boolean;
}

/**
 * 把已解析的动画目标匹配到节点变换项：优先按精确 `sid`，再按小写变换种类和语义关键词（translate/rotate/scale/matrix）猜测，并在缺少 `sid` 时依据采样器分量数选择候选项或回退到整节点矩阵。
 * @param record 目标节点记录，提供按文档顺序保存的 `items` 以及各项的 `sid`、`kind`。
 * @param target `parseChannelTarget` 解析出的节点目标，包含可选的 `transformSid` 和分量索引 `component`。
 * @param sampler 通道对应的 DAE 采样器；`componentCount` 用于按 1/3/4/16 分量推断可匹配的变换类型或整矩阵回退。
 * @returns 匹配结果，包含命中项下标 `itemIndexes`、是否需要整节点矩阵覆盖以及是否匹配成功；多个同名 `sid` 或同类候选项可同时命中。
 */
function matchTransformItems(
    record: NodeRecord,
    target: ParsedChannelTarget,
    sampler: DaeSampler
): TransformTargetMatch {
    const items = record.items;
    if (target.transformSid === undefined) {
        if (sampler.componentCount >= 16) {
            if (items.length === 1) {
                return { itemIndexes: [0], wholeNodeMatrix: false, matched: true };
            }
            return { itemIndexes: [], wholeNodeMatrix: true, matched: true };
        }
        const candidateItems = items.filter(item =>
            (item.kind === "translate" && sampler.componentCount <= 3 && sampler.componentCount >= 1) ||
            (item.kind === "rotate" && (sampler.componentCount === 1 || sampler.componentCount === 3 || sampler.componentCount === 4)) ||
            (item.kind === "scale" && sampler.componentCount <= 3 && sampler.componentCount >= 1)
        );
        if (candidateItems.length === 1) {
            const index = items.indexOf(candidateItems[0]);
            return {
                itemIndexes: [index],
                ...(target.component !== undefined ? { component: target.component } : {}),
                wholeNodeMatrix: false,
                matched: true
            };
        }
        return { itemIndexes: [], wholeNodeMatrix: false, matched: false };
    }
    const rawSid = target.transformSid;
    const exact: number[] = [];
    for (let i = 0; i < items.length; i++) {
        if (items[i].sid === rawSid) exact.push(i);
    }
    if (exact.length > 0) {
        return {
            itemIndexes: exact,
            ...(target.component !== undefined ? { component: target.component } : {}),
            wholeNodeMatrix: false,
            matched: true
        };
    }
    const lower = rawSid.toLowerCase();
    const kindExact: number[] = [];
    for (let i = 0; i < items.length; i++) {
        if (items[i].kind === lower) kindExact.push(i);
    }
    if (kindExact.length > 0) {
        return {
            itemIndexes: kindExact,
            ...(target.component !== undefined ? { component: target.component } : {}),
            wholeNodeMatrix: false,
            matched: true
        };
    }
    let guessedKind: TransformKind | undefined;
    if (/translat|location|position/i.test(rawSid)) guessedKind = "translate";
    else if (/rotat|orientation/i.test(rawSid)) guessedKind = "rotate";
    else if (/scale|scaling/i.test(rawSid)) guessedKind = "scale";
    else if (/matrix|transform/i.test(rawSid)) guessedKind = "matrix";
    if (guessedKind) {
        const guessed = items
            .map((item, index) => item.kind === guessedKind ? index : -1)
            .filter(index => index >= 0);
        if (guessed.length === 1) {
            return {
                itemIndexes: guessed,
                ...(target.component !== undefined ? { component: target.component } : {}),
                wholeNodeMatrix: false,
                matched: true
            };
        }
    }
    if (sampler.componentCount >= 16 && items.length === 0) {
        return { itemIndexes: [], wholeNodeMatrix: true, matched: true };
    }
    return { itemIndexes: [], wholeNodeMatrix: false, matched: false };
}

/**
 * 判断节点通道绑定是否只指向一个 `rotate` 变换项，只有该情形才标记为旋转目标。
 * @param binding 已解析的节点通道绑定，包含 `itemIndexes` 及其引用的节点变换项。
 * @returns 当绑定恰有一个目标项且该项目的类型为 `rotate` 时返回 `true`；无目标、多个目标或目标不是 `rotate` 时返回 `false`。
 */
function isRotationTarget(binding: NodeChannelBinding): boolean {
    if (binding.itemIndexes.length !== 1) return false;
    return binding.record.items[binding.itemIndexes[0]].kind === "rotate";
}

/**
 * 检查 4 分量轴角旋转采样的关键帧轴是否同向或反向共线：任一轴长度近零，或归一化后与首轴点积的绝对值小于 `1-1e-5` 即返回 `false`；非 4 分量通道直接返回 `true`。
 * @param sampler 待检查的 DAE 采样器，提供 `keyCount`、`componentCount` 与原始输出分量。
 * @returns 所有关键帧轴都非退化且与首轴共线时返回 `true`，否则返回 `false`。
 */
function rotationChannelAxesAreParallel(sampler: DaeSampler): boolean {
    if (sampler.componentCount !== 4) return true;
    const reference: [number, number, number] = [0, 0, 0];
    let haveReference = false;
    for (let k = 0; k < sampler.keyCount; k++) {
        const ax = readRawFloat(sampler.output, k, 0);
        const ay = readRawFloat(sampler.output, k, 1);
        const az = readRawFloat(sampler.output, k, 2);
        const length = Math.hypot(ax, ay, az);
        if (!(length > 1e-20)) return false;
        const axis: [number, number, number] = [ax / length, ay / length, az / length];
        if (!haveReference) {
            reference[0] = axis[0]; reference[1] = axis[1]; reference[2] = axis[2];
            haveReference = true;
        } else {
            const dot = reference[0] * axis[0] + reference[1] * axis[1] + reference[2] * axis[2];
            if (Math.abs(dot) < 1 - 1e-5) return false;
        }
    }
    return true;
}

/**
 * 判断旋转通道是否能安全地按关键帧四元数 slerp 表示；
 * 多轴（axis-angle 轴变化）、欧拉角或单段角度跨度超过 180° 时必须按原始分量重采样，
 * 否则 slerp 的最短弧会偏离 COLLADA LINEAR 角度插值语义。
 * @param sampler 待检查的 DAE 旋转采样器，提供关键帧数、每个关键帧的分量数与原始输出数据。
 * @param angleIsScalarComponent 为 `true` 时表示通道只覆盖同一静态旋转轴的标量角度分量，只检查相邻角度跳变是否超过 180°；默认 `false` 还会检查分量数以及四元数形式下各轴是否平行。
 */
function rotationChannelNeedsCurve(sampler: DaeSampler, angleIsScalarComponent = false): boolean {
    if (angleIsScalarComponent) {
        let previous = readRawFloat(sampler.output, 0, 0);
        for (let k = 1; k < sampler.keyCount; k++) {
            const current = readRawFloat(sampler.output, k, 0);
            if (Math.abs(current - previous) > 180 + 1e-6) return true;
            previous = current;
        }
        return false;
    }
    if (sampler.componentCount === 3 || sampler.componentCount > 4 || sampler.componentCount === 2) return true;
    if (sampler.componentCount === 4 && !rotationChannelAxesAreParallel(sampler)) return true;
    const angleComponent = sampler.componentCount === 4 ? 3 : 0;
    let previous = readRawFloat(sampler.output, 0, angleComponent);
    for (let k = 1; k < sampler.keyCount; k++) {
        const current = readRawFloat(sampler.output, k, angleComponent);
        if (Math.abs(current - previous) > 180 + 1e-6) return true;
        previous = current;
    }
    return false;
}

/**
 * 用轴角表示构造旋转四元数；输入轴无需预先归一化，内部按 `hypot(ax, ay, az)` 归一化并把角度从度换算为弧度，零长度轴返回单位四元数。
 * @param ax 旋转轴在 X 方向的分量，可为任意非零长度。
 * @param ay 旋转轴在 Y 方向的分量，可为任意非零长度。
 * @param az 旋转轴在 Z 方向的分量，可为任意非零长度。
 * @param angleDegrees 绕该轴的旋转角度，单位为度；内部取一半并转换为弧度。
 * @returns 按 `[x, y, z, w]` 排列的单位四元数；轴长度近零时为 `[0, 0, 0, 1]`。
 */
function quaternionFromAxisAngleDegrees(ax: number, ay: number, az: number, angleDegrees: number): [number, number, number, number] {
    const length = Math.hypot(ax, ay, az);
    if (!(length > 1e-30)) return [0, 0, 0, 1];
    const half = angleDegrees * Math.PI / 360;
    const s = Math.sin(half) / length;
    return [ax * s, ay * s, az * s, Math.cos(half)];
}

/**
 * 对核心 `AnimationChannelData` 在指定时间做烘焙采样：空通道返回零向量，时间越界钳制到首尾关键帧，区间内按 `STEP` 保持左值或按分量线性插值；4 分量旋转通道改用四元数 `slerp`。
 * @param data 包含 `times`、`values`、`componentCount` 和 `interpolation` 的通道数据；每帧各占 `componentCount` 个连续值。
 * @param time 待采样时间，单位与 `data.times` 一致（DAE 通常为秒）；超出范围会钳制到首尾关键帧。
 * @param rotation 是否把 4 分量通道解释为四元数 `[x, y, z, w]` 并执行 `slerp`；仅当 `componentCount === 4` 时生效，其余分量仍做线性插值。
 * @returns 长度为 `componentCount` 的采样数组；空通道返回全零数组。
 */
function sampleCoreChannel(
    data: AnimationChannelData,
    time: number,
    rotation: boolean
): number[] {
    const times = data.times;
    const values = data.values;
    const components = data.componentCount;
    const count = times.length;
    const readKey =
        /**
         * 在 `sampleCoreChannel` 内按关键帧索引读取一整帧分量：从 `data.values` 的 `keyIndex * componentCount` 偏移取出 `componentCount` 个值并返回新数组。
         * @param keyIndex 从 0 开始的关键帧下标，由调用方的边界钳制和二分搜索保证有效。
         * @returns 该关键帧各分量组成的新数值数组。
         */
        (keyIndex: number): number[] => {
        const result = new Array<number>(components);
        for (let c = 0; c < components; c++) result[c] = values[keyIndex * components + c];
        return result;
    };
    if (count === 0) return new Array(components).fill(0);
    if (count === 1 || time <= times[0]) return readKey(0);
    if (time >= times[count - 1]) return readKey(count - 1);
    let lo = 0, hi = count - 1;
    while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1;
        if (times[mid] <= time) lo = mid;
        else hi = mid;
    }
    if (time === times[lo]) return readKey(lo);
    if (data.interpolation === "STEP") return readKey(lo);
    const hiIndex = hi === 0 ? 0 : hi;
    const t0 = times[lo], t1 = times[hiIndex];
    const u = t1 > t0 ? (time - t0) / (t1 - t0) : 0;
    const a = readKey(lo), b = readKey(hiIndex);
    if (rotation && components === 4) {
        return slerpQuaternion(a[0], a[1], a[2], a[3], b[0], b[1], b[2], b[3], u);
    }
    const result = new Array<number>(components);
    for (let c = 0; c < components; c++) result[c] = a[c] + (b[c] - a[c]) * u;
    return result;
}

/**
 * 把四分量 `[x, y, z, w]` 归一化为单位四元数；长度不大于 `1e-20` 时按退化输入返回单位四元数 `[0, 0, 0, 1]`。
 * @param x 四元数的虚部 X 分量。
 * @param y 四元数的虚部 Y 分量。
 * @param z 四元数的虚部 Z 分量。
 * @param w 四元数的实部 W 分量。
 * @returns 归一化后的四元数元组 `[x, y, z, w]`；退化输入返回单位四元数。
 */
function normalizeQuaternionArray(x: number, y: number, z: number, w: number): [number, number, number, number] {
    const length = Math.hypot(x, y, z, w);
    if (!(length > 1e-20)) return [0, 0, 0, 1];
    return [x / length, y / length, z / length, w / length];
}

/**
 * 对两个四元数执行最短弧球面线性插值：先归一化端点，点积为负时翻转后一个四元数，点积大于 `0.9995` 时退化为归一化线性插值，最后返回单位四元数。
 * @param ax 起点四元数的 X 分量。
 * @param ay 起点四元数的 Y 分量。
 * @param az 起点四元数的 Z 分量。
 * @param aw 起点四元数的 W 分量。
 * @param bx 终点四元数的 X 分量。
 * @param by 终点四元数的 Y 分量。
 * @param bz 终点四元数的 Z 分量。
 * @param bw 终点四元数的 W 分量。
 * @param t 两端之间的插值比例，通常为 0–1；函数不钳制该值。
 * @returns 归一化后的四元数数组 `[x, y, z, w]`。
 */
function slerpQuaternion(
    ax: number, ay: number, az: number, aw: number,
    bx: number, by: number, bz: number, bw: number,
    t: number
): number[] {
    const a = normalizeQuaternionArray(ax, ay, az, aw);
    let b = normalizeQuaternionArray(bx, by, bz, bw);
    let dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
    if (dot < 0) {
        b = [-b[0], -b[1], -b[2], -b[3]] as any;
        dot = -dot;
    }
    if (dot > 0.9995) {
        return normalizeQuaternionArray(
            a[0] + (b[0] - a[0]) * t,
            a[1] + (b[1] - a[1]) * t,
            a[2] + (b[2] - a[2]) * t,
            a[3] + (b[3] - a[3]) * t
        );
    }
    const clamped = Math.max(-1, Math.min(1, dot));
    const theta0 = Math.acos(clamped);
    const sinTheta0 = Math.sin(theta0);
    const theta = theta0 * t;
    const sinTheta = Math.sin(theta);
    const s0 = Math.sin(theta0 - theta) / sinTheta0;
    const s1 = sinTheta / sinTheta0;
    return normalizeQuaternionArray(
        a[0] * s0 + b[0] * s1,
        a[1] * s0 + b[1] * s1,
        a[2] * s0 + b[2] * s1,
        a[3] * s0 + b[3] * s1
    );
}

/**
 * 把 `times` 与 `rows` 合并为紧凑的 `AnimationChannelData`：丢弃时间倒退的帧，用 `1e-9` 容差合并同时间帧并以较新行覆盖，每帧缺失分量补 0；最终时间和分量都转成 `Float32Array`，无有效帧时返回 `null`。
 * @param times 关键帧时间数组，单位沿用原通道时间（通常为秒）。
 * @param rows 与 `times` 按下标对应的逐帧分量数组；缺少的分量按 0 补齐。
 * @param componentCount 每帧输出分量数，例如平移/缩放为 3、四元数旋转为 4、矩阵为 16。
 * @param interpolation 写入结果通道的插值策略，只保留 `LINEAR` 或 `STEP`。
 * @returns 去重并压缩后的 `AnimationChannelData`；没有任何有效关键帧时返回 `null`。
 */
function buildKeyedChannelData(
    times: number[],
    rows: number[][],
    componentCount: number,
    interpolation: "LINEAR" | "STEP"
): AnimationChannelData | null {
    const outTimes: number[] = [];
    const outValues: number[] = [];
    for (let i = 0; i < times.length && i < rows.length; i++) {
        const time = times[i];
        const row = rows[i];
        if (outTimes.length > 0) {
            const lastTime = outTimes[outTimes.length - 1];
            if (Math.abs(time - lastTime) <= 1e-9) {
                for (let c = 0; c < componentCount; c++) {
                    outValues[(outTimes.length - 1) * componentCount + c] = row[c] ?? 0;
                }
                continue;
            }
            if (time < lastTime) continue;
        }
        outTimes.push(time);
        for (let c = 0; c < componentCount; c++) outValues.push(row[c] ?? 0);
    }
    if (outTimes.length === 0) return null;
    return {
        times: Float32Array.from(outTimes),
        values: Float32Array.from(outValues),
        componentCount,
        interpolation
    };
}

interface EvaluatedNodeAnimation {
    /**
     * 该节点的动画通道集合：包含可直接采样的平移、旋转、缩放 `AnimationChannelData`，以及缺失通道回退到 `record.local` 的静止 TRS 分量。
     */
    channelSet: AnimationChannelSet;
    /**
     * 节点轨道的采样时间列表，来自通道时间合并或自适应细分，沿用动画时间单位（DAE 通常为秒）。
     */
    times: number[];
    /**
     * 在指定时间求节点局部变换矩阵的 16 分量 `Float32Array` 闭包；缺失的 TRS 通道使用静止值，精确路径用 TRS 合成，通用路径直接求原变换栈。
     */
    sampleTransform: (time: number) => Float32Array;
}

/**
 * 为固定旋转轴的一组单轴角度关键帧生成四元数行：逐帧从 `sampler.output` 的 `angleComponent` 读取原始角度，乘以 `scaleAngle` 后调用 `quaternionFromAxisAngleDegrees`，每行按 `[x, y, z, w]` 排列。
 * @param sampler 提供关键帧数与原始输出数据的 DAE 采样器。
 * @param axis 固定旋转轴的三维方向，无需预先归一化。
 * @param angleComponent 每帧角度在采样器输出行中的零基分量偏移。
 * @param scaleAngle 乘到原始角度上的换算系数，可在采样值转角度前调整数值尺度。
 * @returns 与关键帧一一对应的四元数行数组，每个元素为 `[x, y, z, w]`。
 */
function buildSingleAxisRotationRows(
    sampler: DaeSampler,
    axis: [number, number, number],
    angleComponent: number,
    scaleAngle: number
): number[][] {
    const rows: number[][] = [];
    for (let k = 0; k < sampler.keyCount; k++) {
        const angle = readRawFloat(sampler.output, k, angleComponent) * scaleAngle;
        rows.push(quaternionFromAxisAngleDegrees(axis[0], axis[1], axis[2], angle));
    }
    return rows;
}

/**
 * 尝试为简单 TRS 节点构建无需重采样的精确通道：仅当每个绑定落到单个 `translate`/`rotate`/`scale` 项、每类至多一项、插值只含 `LINEAR`/`LINEAR_NORM`/`STEP` 且各段不混用时成立，并生成通道数据、合并时间和基于 `trsMat4` 的采样闭包；其余情况返回 `null` 交给通用路径。
 * @param record 待动画化的节点记录，保存原始变换项 `items` 和静止局部矩阵 `local`。
 * @param bindings 指向该节点、由 `matchTransformItems` 匹配得到的通道绑定列表。
 * @param context 当前解析上下文，提供节点与模型信息以及告警入口；本函数在规则不满足时返回 `null`。
 * @returns 成功时返回包含 `channelSet`、采样时间和局部矩阵 `sampleTransform` 的 `EvaluatedNodeAnimation`；不满足精确 TRS 条件或无可用通道时返回 `null`。
 */
function buildExactNodeAnimation(
    record: NodeRecord,
    bindings: NodeChannelBinding[],
    context: ParseContext
): EvaluatedNodeAnimation | null {
    if (bindings.length === 0) return null;
    if (record.items.some(item => item.kind !== "translate" && item.kind !== "rotate" && item.kind !== "scale")) {
        return null;
    }
    const kindCount = new Map<TransformKind, number>();
    for (const item of record.items) kindCount.set(item.kind, (kindCount.get(item.kind) ?? 0) + 1);
    for (const count of kindCount.values()) if (count > 1) return null;
    const semanticCount = new Map<string, number>();
    for (const binding of bindings) {
        if (binding.wholeNodeMatrix || binding.itemIndexes.length !== 1) return null;
        const item = record.items[binding.itemIndexes[0]];
        const interp = binding.sampler.segmentInterpolations;
        if (interp.some(value => value !== "LINEAR" && value !== "LINEAR_NORM" && value !== "STEP")) return null;
        const hasStepSegment = interp.some(value => value === "STEP");
        const hasInterpolatedSegment = interp.some(value => value !== "STEP");
        if (hasStepSegment && hasInterpolatedSegment) return null;
        if (item.kind === "rotate") {
            if (binding.component !== undefined && binding.component !== 3) return null;
            if (binding.component === undefined) {
                if (binding.sampler.componentCount === 1) {
                    // 单轴角度：固定轴来自静态 rotate。
                } else if (binding.sampler.componentCount === 4) {
                    if (!rotationChannelAxesAreParallel(binding.sampler)) return null;
                } else {
                    return null;
                }
            }
            if (rotationChannelNeedsCurve(binding.sampler, binding.component === 3)) return null;
        }
        semanticCount.set(item.kind, (semanticCount.get(item.kind) ?? 0) + 1);
        if ((semanticCount.get(item.kind) ?? 0) > 1) return null;
    }

    const decomposedRest = decomposeMat4(record.local);
    const channelSet: AnimationChannelSet = {
        restTranslation: decomposedRest.translation,
        restRotation: decomposedRest.rotation,
        restScale: decomposedRest.scale
    };

    const buildTranslateOrScale =
        /**
         * 在 `buildExactNodeAnimation` 内为 `translate` 或 `scale` 绑定生成三分量关键帧：以静态变换项各分量为基值，按 `component` 仅替换有效单轴（0–2），或按采样器的 1–3 个分量覆盖并保留其余轴；全 `STEP` 输出 `STEP`，混有 `STEP` 与非 `STEP` 时跳过，其余输出 `LINEAR`。
         * @param kind 要填充的通道种类 `translate` 或 `scale`，决定缺省基值和写入的通道字段。
         * @param binding 节点平移/缩放绑定，提供目标变换项、采样器及可选的分量覆盖。
         */
        (
        kind: "translate" | "scale",
        binding: NodeChannelBinding
    ): void => {
        const item = record.items[binding.itemIndexes[0]];
        const fallback: [number, number, number] = kind === "translate" ? [0, 0, 0] : [1, 1, 1];
        const base = item ? item.values.slice(0, 3) : fallback.slice();
        const sampler = binding.sampler;
        const rows: number[][] = [];
        for (let k = 0; k < sampler.keyCount; k++) {
            const row = [base[0] ?? fallback[0], base[1] ?? fallback[1], base[2] ?? fallback[2]];
            if (binding.component !== undefined) {
                const index = binding.component;
                if (index >= 0 && index < 3) row[index] = readRawFloat(sampler.output, k, 0);
            } else if (sampler.componentCount >= 3) {
                row[0] = readRawFloat(sampler.output, k, 0);
                row[1] = readRawFloat(sampler.output, k, 1);
                row[2] = readRawFloat(sampler.output, k, 2);
            } else if (sampler.componentCount === 2) {
                row[0] = readRawFloat(sampler.output, k, 0);
                row[1] = readRawFloat(sampler.output, k, 1);
            } else if (sampler.componentCount === 1) {
                row[0] = readRawFloat(sampler.output, k, 0);
            }
            rows.push(row);
        }
        const interpolation = sampler.segmentInterpolations.every(value => value === "STEP") ? "STEP" : "LINEAR";
        if (sampler.segmentInterpolations.some(value => value === "STEP") &&
            sampler.segmentInterpolations.some(value => value !== "STEP")) {
            return;
        }
        const data = buildKeyedChannelData(Array.from(sampler.times), rows, 3, interpolation);
        if (!data) return;
        if (kind === "translate") channelSet.translation = data;
        else channelSet.scale = data;
    };

    const buildRotation =
        /**
         * 在 `buildExactNodeAnimation` 内把旋转绑定转为四元数关键帧：单分量或显式角度分量使用静态 `rotate` 轴，4 分量轴角使用首帧归一化轴并在每帧轴反向时翻转角度；仅接受全 `STEP` 或全线性段，合法数据会写入 `channelSet.rotation`。
         * @param binding 节点旋转绑定，包含单个 `rotate` 项索引、可选的 `component` 及采样器。
         * @returns 返回是否接受该旋转绑定：合法时返回 `true`（得到有效键数据后写入旋转通道），分量、插值或轴不满足要求时返回 `false`。
         */
        (binding: NodeChannelBinding): boolean => {
        const item = record.items[binding.itemIndexes[0]];
        const sampler = binding.sampler;
        const staticAxis: [number, number, number] = [
            item.values[0] ?? 0, item.values[1] ?? 0, item.values[2] ?? 1
        ];
        let rows: number[][];
        if (binding.component !== undefined) {
            if (binding.component !== 3) return false;
            rows = buildSingleAxisRotationRows(sampler, staticAxis, 0, 1);
        } else if (sampler.componentCount === 1) {
            rows = buildSingleAxisRotationRows(sampler, staticAxis, 0, 1);
        } else if (sampler.componentCount === 4) {
            const firstLength = Math.hypot(
                readRawFloat(sampler.output, 0, 0),
                readRawFloat(sampler.output, 0, 1),
                readRawFloat(sampler.output, 0, 2)
            );
            if (!(firstLength > 1e-30)) return false;
            const axis: [number, number, number] = [
                readRawFloat(sampler.output, 0, 0) / firstLength,
                readRawFloat(sampler.output, 0, 1) / firstLength,
                readRawFloat(sampler.output, 0, 2) / firstLength
            ];
            rows = [];
            for (let k = 0; k < sampler.keyCount; k++) {
                const angle = readRawFloat(sampler.output, k, 3);
                const rawAxisLength = Math.hypot(
                    readRawFloat(sampler.output, k, 0),
                    readRawFloat(sampler.output, k, 1),
                    readRawFloat(sampler.output, k, 2)
                );
                if (!(rawAxisLength > 1e-30)) return false;
                const dot = axis[0] * readRawFloat(sampler.output, k, 0) +
                    axis[1] * readRawFloat(sampler.output, k, 1) +
                    axis[2] * readRawFloat(sampler.output, k, 2);
                rows.push(quaternionFromAxisAngleDegrees(
                    axis[0], axis[1], axis[2], dot >= 0 ? angle : -angle
                ));
            }
        } else {
            return false;
        }
        const allStep = sampler.segmentInterpolations.every(value => value === "STEP");
        const allLinear = sampler.segmentInterpolations.every(value => value !== "STEP");
        if (!allStep && !allLinear) return false;
        const data = buildKeyedChannelData(
            Array.from(sampler.times),
            rows,
            4,
            allStep ? "STEP" : "LINEAR"
        );
        if (data) channelSet.rotation = data;
        return true;
    };

    for (const binding of bindings) {
        const item = record.items[binding.itemIndexes[0]];
        if (item.kind === "translate") buildTranslateOrScale("translate", binding);
        else if (item.kind === "scale") buildTranslateOrScale("scale", binding);
        else if (item.kind === "rotate") {
            if (!buildRotation(binding)) return null;
        }
    }
    if (!channelSet.translation && !channelSet.rotation && !channelSet.scale) return null;

    const timeGroups: number[][] = [];
    if (channelSet.translation) timeGroups.push(Array.from(channelSet.translation.times));
    if (channelSet.rotation) timeGroups.push(Array.from(channelSet.rotation.times));
    if (channelSet.scale) timeGroups.push(Array.from(channelSet.scale.times));
    const times = mergeSampleTimes(timeGroups);
    const sampleTransform =
        /**
         * `buildExactNodeAnimation` 返回的局部矩阵采样闭包：分别用 `sampleCoreChannel` 取平移、旋转、缩放（缺失通道使用 `decomposedRest` 的静止值），再用 `trsMat4` 合成为 16 分量矩阵。
         * @param time 动画采样时间，单位沿用采样器时间轴（DAE 通常为秒）。
         * @returns 该时刻的 16 元素行主序局部矩阵。
         */
        (time: number): Float32Array => {
        const translation = channelSet.translation
            ? sampleCoreChannel(channelSet.translation, time, false)
            : [decomposedRest.translation[0], decomposedRest.translation[1], decomposedRest.translation[2]];
        const rotation = channelSet.rotation
            ? sampleCoreChannel(channelSet.rotation, time, true)
            : [decomposedRest.rotation[0], decomposedRest.rotation[1], decomposedRest.rotation[2], decomposedRest.rotation[3]];
        const scale = channelSet.scale
            ? sampleCoreChannel(channelSet.scale, time, false)
            : [decomposedRest.scale[0], decomposedRest.scale[1], decomposedRest.scale[2]];
        return trsMat4(translation, rotation, scale);
    };
    return { channelSet, times, sampleTransform };
}

/**
 * 按绑定在给定时间逐通道求值并重建节点局部矩阵：复制原始变换项，把 1/3/4 分量旋转、轴角、矩阵、`skew`、`lookat` 等采样结果应用到对应项（3 分量欧拉角直接生成覆盖矩阵，整节点矩阵则整体替换），最后按文档顺序相乘；无绑定时直接返回 `record.local`。
 * @param record 节点记录，提供原始 `items` 和未动画时的 `local` 矩阵。
 * @param bindings 该节点上的通道绑定；每个绑定携带采样器和目标项索引或分量。
 * @param time 待求值时间，单位与采样器关键帧时间一致。
 * @param context 当前解析上下文，用于维持此次求值的模型解析状态。
 * @returns 16 元素、行主序行向量约定的 `Float32Array` 局部矩阵。
 */
function evaluateNodeLocalMatrixAt(
    record: NodeRecord,
    bindings: NodeChannelBinding[],
    time: number,
    context: ParseContext
): Float32Array {
    if (bindings.length === 0) return Float32Array.from(record.local);
    const itemValues = record.items.map(item => item.values.slice());
    const matrixOverrides = new Map<number, Float32Array>();
    let wholeNodeMatrix: Float32Array | undefined;
    for (const binding of bindings) {
        const sampler = binding.sampler;
        const out = new Float64Array(sampler.componentCount);
        evaluateDaeSamplerRaw(sampler, time, out);
        if (binding.wholeNodeMatrix) {
            if (sampler.componentCount >= 16) {
                const raw = new Float32Array(16);
                for (let k = 0; k < 16; k++) raw[k] = out[k];
                wholeNodeMatrix = transposeXmlMatrix16(raw);
            }
            continue;
        }
        if (binding.itemIndexes.length === 0) continue;
        for (const itemIndex of binding.itemIndexes) {
            const item = record.items[itemIndex];
            const values = itemValues[itemIndex];
            const comps = sampler.componentCount;
            if (binding.component !== undefined) {
                const index = binding.component;
                if (index >= 0 && index < values.length) {
                    values[index] = out[0];
                } else if (index >= 0 && index < 16 && item.kind === "matrix") {
                    values[index] = out[0];
                }
                continue;
            }
            switch (item.kind) {
                case "translate":
                case "scale": {
                    const count = Math.min(3, comps, values.length);
                    for (let c = 0; c < count; c++) values[c] = out[c];
                    if (comps === 1 && values.length >= 3) values[0] = out[0];
                    break;
                }
                case "rotate": {
                    if (comps === 1) {
                        values[3] = out[0];
                    } else if (comps === 4) {
                        values[0] = out[0]; values[1] = out[1]; values[2] = out[2]; values[3] = out[3];
                    } else if (comps === 3) {
                        matrixOverrides.set(itemIndex, eulerMat4(
                            out[0] * Math.PI / 180,
                            out[1] * Math.PI / 180,
                            out[2] * Math.PI / 180,
                            "XYZ"
                        ));
                    }
                    break;
                }
                case "matrix": {
                    if (comps >= 16) {
                        for (let k = 0; k < 16; k++) values[k] = out[k];
                    }
                    break;
                }
                case "skew": {
                    const count = Math.min(values.length, comps);
                    for (let k = 0; k < count; k++) values[k] = out[k];
                    break;
                }
                case "lookat": {
                    const count = Math.min(values.length, comps);
                    for (let k = 0; k < count; k++) values[k] = out[k];
                    break;
                }
            }
        }
    }
    if (wholeNodeMatrix) return wholeNodeMatrix;
    let local: Float32Array = Float32Array.from(IDENTITY_MAT4);
    for (let i = 0; i < record.items.length; i++) {
        const item = record.items[i];
        const override = matrixOverrides.get(i);
        const matrix = override ?? transformItemToRowMatrix({
            kind: item.kind,
            values: itemValues[i]
        }, "animation");
        local = multiplyMat4(matrix, local, new Float32Array(16));
    }
    return local;
}

/**
 * 为无法走精确 TRS 快捷路径的节点构建通用轨道：先按各通道原始插值收集采样时间，对纯 TRS 的多通道或整矩阵节点按局部矩阵重建误差 `1e-5` 做自适应细分，再逐时刻求精确局部矩阵并分解成线性 TRS 通道；`sampleTransform` 始终直接调用 `evaluateNodeLocalMatrixAt`，因此剪切、`matrix`、`skew`、`lookat` 仍保持精确。
 * @param record 目标节点记录，包含原始变换项和静止局部矩阵。
 * @param bindings 该节点所有已解析的通道绑定，用于合并时间和逐时刻求精确局部矩阵。
 * @param context 当前解析上下文，供求值过程访问节点与模型解析状态。
 * @returns 包含填充后的 TRS `channelSet`、采样时间列表和能直接求精确局部矩阵的 `sampleTransform` 的 `EvaluatedNodeAnimation`。
 */
function buildUnifiedNodeAnimation(
    record: NodeRecord,
    bindings: NodeChannelBinding[],
    context: ParseContext
): EvaluatedNodeAnimation {
    const timeGroups: number[][] = [];
    for (const binding of bindings) {
        const isRotate = isRotationTarget(binding);
        const forceCurve = isRotate && rotationChannelNeedsCurve(binding.sampler, binding.component === 3);
        const shouldBreakSteps = true;
        timeGroups.push(computeChannelSampleTimes(binding.sampler, forceCurve, shouldBreakSteps));
    }
    let times = mergeSampleTimes(timeGroups);
    // 多个通道或包含 matrix/skew/lookat 时，TRS 线性插值不等价于逐通道 COLLADA 语义
    // （例如两个串联 rotate 分别线性插值），对间隙做基于矩阵误差的自适应细分。
    // 含 skew/lookat/matrix 的节点无法用 TRS 误差度量（剪切误差不会随细分收敛），
    // 直接采用通道级采样时间；精确矩阵由 nodeTrack.matrix / clip.matrixTracks 提供。
    const hasNonTrsItem = record.items.some(item =>
        item.kind !== "translate" && item.kind !== "rotate" && item.kind !== "scale"
    );
    const needsAdaptiveSubdivision = !hasNonTrsItem && (bindings.length > 1 || bindings.some(binding => binding.wholeNodeMatrix));
    if (needsAdaptiveSubdivision && times.length >= 2 && times.length <= 4096) {
        const decomposeAt =
            /**
             * 求节点在给定时间的精确局部矩阵并用 `decomposeMat4` 分解为平移、四元数旋转和缩放，供自适应细分比较误差。
             * @param time 待分解的动画时间，单位与原轨道一致。
             * @returns `decomposeMat4` 返回的 TRS 分解结果。
             */
            (time: number): ReturnType<typeof decomposeMat4> =>
            decomposeMat4(evaluateNodeLocalMatrixAt(record, bindings, time, context));
        const adaptiveTimes: number[] = [times[0]];
        const subdivide =
            /**
             * 对采样时间区间 `[a,b]` 递归做矩阵误差驱动的细分：用两端点的 TRS 分解做线性平移/缩放和中点四元数 `slerp`，重建中点矩阵并与 `evaluateNodeLocalMatrixAt` 的精确结果比较；相对误差超过 `1e-5` 且还有 `depth` 时继续细分，否则把中点和 `b` 追加到 `adaptiveTimes`，达到递归深度或采样上限也会直接收束。
             * @param a 区间左端时间。
             * @param b 区间右端时间。
             * @param da `a` 时刻已分解的 TRS。
             * @param db `b` 时刻已分解的 TRS。
             * @param depth 剩余递归深度；初始调用为 6，降为 0 后保存中点并停止细分。
             */
            (
            a: number,
            b: number,
            da: ReturnType<typeof decomposeMat4>,
            db: ReturnType<typeof decomposeMat4>,
            depth: number
        ): void => {
            const mid = (a + b) * 0.5;
            if (!(mid > a && mid < b) || adaptiveTimes.length > 20000) {
                adaptiveTimes.push(b);
                return;
            }
            const dm = decomposeAt(mid);
            const localMid = evaluateNodeLocalMatrixAt(record, bindings, mid, context);
            const reconstructed = trsMat4(
                [
                    (da.translation[0] + db.translation[0]) * 0.5,
                    (da.translation[1] + db.translation[1]) * 0.5,
                    (da.translation[2] + db.translation[2]) * 0.5
                ],
                slerpQuaternion(
                    da.rotation[0], da.rotation[1], da.rotation[2], da.rotation[3],
                    db.rotation[0], db.rotation[1], db.rotation[2], db.rotation[3],
                    0.5
                ),
                [
                    (da.scale[0] + db.scale[0]) * 0.5,
                    (da.scale[1] + db.scale[1]) * 0.5,
                    (da.scale[2] + db.scale[2]) * 0.5
                ]
            );
            let error = 0;
            let magnitude = 1;
            for (let i = 0; i < 16; i++) {
                error = Math.max(error, Math.abs(localMid[i] - reconstructed[i]));
                magnitude = Math.max(magnitude, Math.abs(localMid[i]), Math.abs(reconstructed[i]));
            }
            if (depth > 0 && error > 1e-5 * magnitude) {
                subdivide(a, mid, da, dm, depth - 1);
                subdivide(mid, b, dm, db, depth - 1);
            } else {
                adaptiveTimes.push(mid);
                adaptiveTimes.push(b);
            }
        };
        for (let i = 0; i < times.length - 1; i++) {
            const a = times[i], b = times[i + 1];
            const da = decomposeAt(a);
            const db = decomposeAt(b);
            subdivide(a, b, da, db, 6);
        }
        adaptiveTimes.sort((a, b) => a - b);
        const unique: number[] = [];
        for (const time of adaptiveTimes) {
            if (unique.length === 0 || time - unique[unique.length - 1] > 1e-8) unique.push(time);
        }
        times = unique;
    }
    const translationRows: number[][] = [];
    const rotationRows: number[][] = [];
    const scaleRows: number[][] = [];
    for (const time of times) {
        const local = evaluateNodeLocalMatrixAt(record, bindings, time, context);
        const decomposed = decomposeMat4(local);
        translationRows.push(decomposed.translation.slice());
        rotationRows.push(decomposed.rotation.slice());
        scaleRows.push(decomposed.scale.slice());
    }
    const rest = decomposeMat4(record.local);
    const channelSet: AnimationChannelSet = {
        restTranslation: rest.translation,
        restRotation: rest.rotation,
        restScale: rest.scale
    };
    const translation = buildKeyedChannelData(times, translationRows, 3, "LINEAR");
    const rotation = buildKeyedChannelData(times, rotationRows, 4, "LINEAR");
    const scale = buildKeyedChannelData(times, scaleRows, 3, "LINEAR");
    if (translation) channelSet.translation = translation;
    if (rotation) channelSet.rotation = rotation;
    if (scale) channelSet.scale = scale;
    return {
        channelSet,
        times,
        sampleTransform:
            /**
             * `buildUnifiedNodeAnimation` 返回对象上的 `sampleTransform` 回调：在给定时间直接调用 `evaluateNodeLocalMatrixAt(record, bindings, time, context)` 精确求节点局部矩阵，不经过已分解的 TRS 近似。
             * @param time 要求值的动画时间，单位与原通道时间轴一致。
             * @returns 该时刻精确的 16 元素行主序局部矩阵。
             */
            (time: number): Float32Array => {
            return evaluateNodeLocalMatrixAt(record, bindings, time, context);
        }
    };
}

interface ParsedAnimationCollection {
    /**
     * 从根元素各 `<library_animations>` 直接读取的顶层 `<animation>` 元素列表，保持文档顺序，不包含嵌套 animation。
     */
    topLevel: XmlElement[];
    /**
     * 顶层 `<animation>` 到其完整 `<channel>` 元素列表的映射；列表包含该顶层动画所有嵌套 animation 下的通道，即使没有通道也保留空数组条目。
     */
    channelElsByTopLevel: Map<XmlElement, XmlElement[]>;
    /**
     * 动画子树内 `<sampler>` 的 id 到首个同名 XML 元素的映射，用于按引用解析采样器并避免全文反复查找。
     */
    samplerEls: Map<string, XmlElement>;
    /**
     * 动画子树内 `<source>` 的 id 到首个同名 XML 元素的映射，供采样器输入、输出及插值源解析。
     */
    sourceEls: Map<string, XmlElement>;
}

/**
 * 扫描根节点下各 `<library_animations>` 的顶层 `<animation>`，建立顶层动画列表、每个顶层动画的通道映射，以及动画子树内按 id 去重索引的 `<sampler>` 与 `<source>` 元素。
 * @param root 已解析的 COLLADA `<COLLADA>` 根元素。
 * @returns 包含 `topLevel`、`channelElsByTopLevel`、`samplerEls` 和 `sourceEls` 的动画元素集合。
 */
function collectAnimationElements(root: XmlElement): ParsedAnimationCollection {
    const topLevel: XmlElement[] = [];
    const channelElsByTopLevel = new Map<XmlElement, XmlElement[]>();
    const samplerEls = new Map<string, XmlElement>();
    const sourceEls = new Map<string, XmlElement>();
    const walk =
        /**
         * 递归遍历动画子树：在 `inAnimation` 为真时登记带非空 id 的 `<source>`/`<sampler>`（首次出现者优先），把 `<channel>` 归到所属顶层 `owner` 的列表，并继续访问全部子元素。
         * @param el 当前访问的 XML 元素。
         * @param owner 通道归属的顶层 `<animation>` 元素，用于 `channelElsByTopLevel` 分组。
         * @param inAnimation 是否处于动画子树；为 `false` 时立即返回，不登记任何元素。
         */
        (el: XmlElement, owner: XmlElement | undefined, inAnimation: boolean): void => {
        if (!inAnimation) return;
        if (el.localName === "source") {
            const id = optionalText(attr(el, "id"));
            if (id && !sourceEls.has(id)) sourceEls.set(id, el);
        } else if (el.localName === "sampler") {
            const id = optionalText(attr(el, "id"));
            if (id && !samplerEls.has(id)) samplerEls.set(id, el);
        } else if (el.localName === "channel" && owner) {
            const list = channelElsByTopLevel.get(owner);
            if (list) list.push(el);
            else channelElsByTopLevel.set(owner, [el]);
        }
        for (const nested of el.children) {
            walk(nested, owner, true);
        }
    };
    for (const library of children(root, "library_animations")) {
        for (const animationEl of children(library, "animation")) {
            topLevel.push(animationEl);
            channelElsByTopLevel.set(animationEl, []);
            for (const nested of animationEl.children) {
                walk(nested, animationEl, true);
            }
        }
    }
    return { topLevel, channelElsByTopLevel, samplerEls, sourceEls };
}

/**
 * 从 COLLADA 的 `<library_animation_clips>`（也兼容 `<library_animations_clips>`）构建 `Model.animationClips`，生成节点 TRS、精确 `matrixTracks`、Morph 权重与相机/灯光 `propertyTracks`；当文档完全没有 `animation_clip` 元素时，改为让每个顶层 `<animation>` 各自形成片段，并写入时长、跳过通道警告和动画统计，在存在时同步 `skinningData.animationClips`。
 * @param root 已解析的 COLLADA `<COLLADA>` 根元素。
 * @param context 当前解析上下文，提供场景状态、模型、id 索引和告警收集器。
 */
function buildAnimationClips(root: XmlElement, context: ParseContext): void {
    const state = context.scene;
    if (!state) return;
    const collection = collectAnimationElements(root);
    if (collection.topLevel.length === 0) return;
    const samplerCache = new Map<XmlElement, DaeSampler | null>();
    const resolveSourceElement =
        /**
         * 在动画剪辑构建器中按 id 查找 `<source>`：优先使用动画集合内的 `sourceEls`，找不到时回退到全文 `idIndex`。
         * @param sourceId 去掉 `#` 前缀的源元素 id。
         * @returns 对应的 `<source>` XML 元素；两处索引都找不到时返回 `undefined`。
         */
        (sourceId: string): XmlElement | undefined =>
        collection.sourceEls.get(sourceId) ?? context.idIndex.get(sourceId);
    const getSampler =
        /**
         * 解析并缓存某个 `<sampler>` 元素：首次调用 `parseDaeSampler` 按源引用解析时间、输出、分量数和插值，之后直接复用缓存结果，解析失败得到的 `null` 也会被缓存。
         * @param samplerEl 动画子树中的 `<sampler>` XML 元素。
         * @param label 传给 `parseDaeSampler` 的诊断标签，用于在告警或错误中定位通道。
         * @returns 解析成功返回 `DaeSampler`；解析失败返回 `null`，且空结果同样会被缓存。
         */
        (samplerEl: XmlElement, label: string): DaeSampler | null => {
        if (samplerCache.has(samplerEl)) return samplerCache.get(samplerEl) ?? null;
        const parsed = parseDaeSampler(samplerEl, resolveSourceElement, context, label);
        samplerCache.set(samplerEl, parsed);
        return parsed;
    };
    const getSamplerById =
        /**
         * 按 id 定位 `<sampler>` 元素，先查动画集合的 `samplerEls`，再回退到全文 `idIndex`；仅当回退目标确实是 `<sampler>` 时才返回。
         * @param samplerId 去掉 `#` 前缀的采样器 id。
         * @returns 对应的 `<sampler>` 元素；未找到或 id 指向其它元素时返回 `undefined`。
         */
        (samplerId: string): XmlElement | undefined =>
        collection.samplerEls.get(samplerId) ??
        (context.idIndex.get(samplerId)?.localName === "sampler" ? context.idIndex.get(samplerId) : undefined);

    const usedClipNames = new Set<string>();
    const interpolationSet = new Set<string>();
    let totalChannelCount = 0;
    let totalMatrixTrackCount = 0;
    let totalPropertyTrackCount = 0;
    let totalResampledNodeTrackCount = 0;
    const propertyTrackSummaries: any[] = [];
    /** 按剪辑名称索引的动画片段字典（重名时追加数字后缀）。 */
    const clips: { [name: string]: AnimationClip } = {};

    const buildClipFromAnimations =
        /**
         * 在 `buildAnimationClips` 内把一个或多个顶层 `<animation>` 组装为单个 `AnimationClip`：解析全部 `<channel>` 并绑定节点/骨骼、Morph、相机或灯光轨道，计算最大时长、生成重名后缀，并写入片段字典与统计。
         * @param baseName 片段名称的基名；空字符串回退为 `Animation`，重名时追加 `_2`、`_3` 等后缀。
         * @param animationEls 参与合成的顶层 `<animation>` 元素列表。
         * @param clipRange 可选的剪辑范围；`start`/`end` 会写入结果片段的同名字段，`end` 大于已有轨道时长时抬高 `duration`，`id` 仅作为调用方携带的源标识。
         */
        (
        baseName: string,
        animationEls: XmlElement[],
        clipRange?: {
            /**
             * 可选剪辑范围的起始时间（来自 `<animation_clip start>`），沿用动画时间单位；会原样写入结果片段的 `start`，当前不裁剪轨道关键帧。
             */
            start?: number;
            /**
             * 可选剪辑范围的结束时间（来自 `<animation_clip end>`），沿用动画时间单位；若大于轨道最大时间会抬高片段 `duration`，并写入 `clip.end`。
             */
            end?: number;
            /**
             * 调用方携带的源 `<animation_clip>` 标识，用于把范围参数与其来源关联；此构建过程不把它写入结果片段。
             */
            id?: string;
        }
    ): void => {
        const rawChannels: RawDaeChannel[] = [];
        for (const animationEl of animationEls) {
            const channelEls = collection.channelElsByTopLevel.get(animationEl) ?? [];
            for (let i = 0; i < channelEls.length; i++) {
                const channelEl = channelEls[i];
                const label = `animation#${attr(animationEl, "id") ?? baseName}/channel[${i}]`;
                const samplerRef = stripIdRef(requireAttr(channelEl, "source", `${label}/sampler`));
                const samplerEl = getSamplerById(samplerRef);
                if (!samplerEl) {
                    context.addWarning(`${label}: 引用的 sampler #${samplerRef} 不存在，通道已跳过。`);
                    continue;
                }
                const sampler = getSampler(samplerEl, label);
                if (!sampler) continue;
                const targetText = requireAttr(channelEl, "target", label);
                for (const interp of sampler.segmentInterpolations) interpolationSet.add(interp);
                rawChannels.push({ channelEl, label, sampler, targetText });
            }
        }
        totalChannelCount += rawChannels.length;
        const skippedMessages: string[] = [];
        const nodeBindingsByScene = new Map<number, NodeChannelBinding[]>();
        const nodeBindingsByElement = new Map<NodeRecord, NodeChannelBinding[]>();
        const bindingKey =
            /**
             * 把已匹配的节点通道绑定追加到两个分组：按 `record.sceneIndex` 分组的 `nodeBindingsByScene` 和按节点记录对象分组的 `nodeBindingsByElement`，供后续逐节点生成动画轨道。
             * @param record 绑定所属节点记录，提供场景节点索引 `sceneIndex`。
             * @param binding 已由 `matchTransformItems` 填充目标项和整矩阵标记的节点通道绑定。
             */
            (record: NodeRecord, binding: NodeChannelBinding): void => {
            let group = nodeBindingsByScene.get(record.sceneIndex);
            if (!group) { group = []; nodeBindingsByScene.set(record.sceneIndex, group); }
            group.push(binding);
            let elementGroup = nodeBindingsByElement.get(record);
            if (!elementGroup) { elementGroup = []; nodeBindingsByElement.set(record, elementGroup); }
            elementGroup.push(binding);
        };

        interface MorphChannelBinding {
            /**
             * 对应的原始 DAE `<channel>` 记录，保留通道元素、诊断标签、采样器和原始 `target` 文本。
             */
            channel: RawDaeChannel;
            /**
             * 该 Morph 通道解析出的 `DaeSampler`，用于读取关键帧时间、输出分量数及原始权重。
             */
            sampler: DaeSampler;
            /**
             * 通道目标指向的 morph controller id，已由 `parseChannelTarget` 解析并规范化。
             */
            controllerId: string;
            /**
             * 可选的显式 Morph 目标下标（来自 `morphId(0)` 或 `morphId.0` 等目标后缀）；省略时由多分量采样器按目标位置选择对应的输出分量。
             */
            targetIndex?: number;
        }
        const morphBindings: MorphChannelBinding[] = [];
        interface PropertyChannelBinding {
            /**
             * 对应的原始 DAE `<channel>` 记录，包含元素、诊断标签、已解析采样器和原始目标文本。
             */
            channel: RawDaeChannel;
            /**
             * 该属性通道解析出的 `DaeSampler`，提供关键帧时间与输出值供相机或灯光属性轨道采样。
             */
            sampler: DaeSampler;
            /**
             * 属性通道的目标类别，决定结果写入 `model.cameras` 还是 `model.lights`。
             */
            targetType: "camera" | "light";
            /**
             * 目标相机或灯光的源 id（从 COLLADA 目标中解析并规范化），用于匹配模型实例。
             */
            targetId: string;
            /**
             * 写入模型的规范属性名，例如相机的 `fieldOfViewX`、`nearPlane`，或灯光的 `color`、`intensity`、`coneAngle`。
             */
            property: string;
            /**
             * COLLADA 通道目标中的原始属性名（如 `xfov`、`falloff_angle`），保留用于诊断与来源追踪。
             */
            sourceProperty: string;
        }
        const propertyBindings: PropertyChannelBinding[] = [];

        for (const channel of rawChannels) {
            const parsedTarget = parseChannelTarget(channel.targetText, context, state);
            if (!parsedTarget) {
                skippedMessages.push(`${channel.label}: 动画目标 "${channel.targetText}" 无法解析，通道已跳过。`);
                continue;
            }
            if (parsedTarget.kind === "morph") {
                if (!parsedTarget.morphControllerId) continue;
                morphBindings.push({
                    channel,
                    sampler: channel.sampler,
                    controllerId: parsedTarget.morphControllerId,
                    ...(parsedTarget.morphTargetIndex !== undefined ? { targetIndex: parsedTarget.morphTargetIndex } : {})
                });
                continue;
            }
            if (parsedTarget.kind === "camera" || parsedTarget.kind === "light") {
                const targetId = parsedTarget.kind === "camera" ? parsedTarget.cameraId : parsedTarget.lightId;
                if (targetId && parsedTarget.propertyName) {
                    propertyBindings.push({
                        channel,
                        sampler: channel.sampler,
                        targetType: parsedTarget.kind,
                        targetId,
                        property: parsedTarget.canonicalProperty ?? parsedTarget.propertyName,
                        sourceProperty: parsedTarget.propertyName
                    });
                }
                continue;
            }
            if (!parsedTarget.records || parsedTarget.records.length === 0) {
                skippedMessages.push(`${channel.label}: 动画目标 "${channel.targetText}" 对应的节点未在场景中实例化，通道已跳过。`);
                continue;
            }
            let anyMatched = false;
            for (const record of parsedTarget.records) {
                const match = matchTransformItems(record, parsedTarget, channel.sampler);
                if (!match.matched) {
                    skippedMessages.push(
                        `${channel.label}: 节点 ${record.id ?? record.name} 上找不到动画目标 "${channel.targetText}" 对应的变换，通道已跳过。`
                    );
                    continue;
                }
                anyMatched = true;
                bindingKey(record, {
                    record,
                    channel,
                    sampler: channel.sampler,
                    itemIndexes: match.itemIndexes,
                    ...(match.component !== undefined ? { component: match.component } : {}),
                    wholeNodeMatrix: match.wholeNodeMatrix
                });
            }
            void anyMatched;
        }
        for (const message of skippedMessages) context.addWarning(message);

        const boneTracks: AnimationBoneTrack[] = [];
        const nodeTracks: AnimationNodeTrack[] = [];
        const matrixTracks: any[] = [];
        let hasLegacyBoneKeyframes = false;
        let hasLegacyNodeKeyframes = false;
        const legacyKeyframeSources: Array<{
            /** 节点在场景节点数组中的索引。 */
            sceneIndex: number;
            /** 源节点 ID（若有）。 */
            nodeId?: string;
            /** 该节点对应的全部全局骨骼槽位。 */
            jointSlots: number[];
            /** 该轨道重采样后的时间点。 */
            times: ArrayLike<number>;
            /** 给定时间的本地矩阵采样函数。 */
            sampleTransform: (time: number) => Float32Array;
        }> = [];
        let duration = 0;
        for (const [sceneIndex, bindings] of nodeBindingsByScene) {
            const record = state.recordsBySceneIndex.get(sceneIndex);
            if (!record) continue;
            const exact = buildExactNodeAnimation(record, bindings, context);
            const evaluated = exact ?? buildUnifiedNodeAnimation(record, bindings, context);
            const sourceSamplers = bindings.map(binding => serializeDaeSampler(binding.sampler));
            const sourceInterpolations = Array.from(new Set(
                bindings.flatMap(binding => binding.sampler.segmentInterpolations)
            )).sort();
            const resamplingInfo = {
                resampled: exact === null,
                exact: exact !== null,
                tolerance: CURVE_SAMPLE_TOLERANCE,
                sourceInterpolations,
                sourceSamplers,
                ...(exact === null ? {
                    exactMatrixInMatrixTrack: true,
                    note: "非简单 TRS 动画（含剪切/矩阵/skew/lookat 或多通道）的 nodeTracks TRS 为近似分解；精确局部矩阵见 nodeTrack.matrix 与 clip.matrixTracks，可用 sampleDaeNodeTrack/sampleDaeClipNodeTransforms 采样。"
                } : {})
            };
            let matrixChannel: AnimationChannelData | undefined;
            if (exact === null) {
                const rows: number[][] = [];
                for (const time of evaluated.times) {
                    const matrix = evaluated.sampleTransform(time);
                    rows.push(Array.from(matrix));
                }
                matrixChannel = buildKeyedChannelData(evaluated.times, rows, 16, "LINEAR") ?? undefined;
            }
            const nodeTrack: any = {
                nodeIndex: sceneIndex,
                ...(record.id !== undefined ? { nodeId: record.id } : {}),
                ...evaluated.channelSet,
                sourceSamplers,
                resampling: resamplingInfo
            };
            if (matrixChannel) {
                nodeTrack.matrix = matrixChannel;
                nodeTrack.matrixExact = true;
                matrixTracks.push({
                    nodeIndex: sceneIndex,
                    ...(record.id !== undefined ? { nodeId: record.id } : {}),
                    times: matrixChannel.times,
                    values: matrixChannel.values,
                    componentCount: 16,
                    interpolation: "LINEAR",
                    exact: true,
                    space: "local-row-vector-row-major"
                });
            }
            nodeTracks.push(nodeTrack);
            const jointSlots = state.jointSceneToGlobals.get(sceneIndex) ?? [];
            for (const boneIndex of jointSlots) {
                const boneTrack: any = {
                    boneIndex,
                    nodeIndex: sceneIndex,
                    ...evaluated.channelSet,
                    sourceSamplers,
                    resampling: resamplingInfo
                };
                if (matrixChannel) {
                    boneTrack.matrix = matrixChannel;
                    boneTrack.matrixExact = true;
                }
                boneTracks.push(boneTrack);
            }
            // 旧式 keyframes/nodeKeyframes 仅为兼容消费者保留，首次读取时再采样。
            if (evaluated.times.length > 0) {
                for (const time of evaluated.times) {
                    if (time > duration) duration = time;
                }
                legacyKeyframeSources.push({
                    sceneIndex,
                    ...(record.id !== undefined ? { nodeId: record.id } : {}),
                    jointSlots,
                    times: evaluated.times,
                    sampleTransform: evaluated.sampleTransform
                });
                if (jointSlots.length > 0) hasLegacyBoneKeyframes = true;
                else hasLegacyNodeKeyframes = true;
            }
        }

        let legacyKeyframesCache: {
            /** 骨骼关键帧。 */
            keyframes: Keyframe[];
            /** 非骨骼节点关键帧。 */
            nodeKeyframes: NodeKeyframe[];
        } | undefined;
        const materializeLegacyKeyframes = (): {
            /** 骨骼关键帧。 */
            keyframes: Keyframe[];
            /** 非骨骼节点关键帧。 */
            nodeKeyframes: NodeKeyframe[];
        } => {
            if (legacyKeyframesCache) return legacyKeyframesCache;
            const keyframes: Keyframe[] = [];
            const nodeKeyframes: NodeKeyframe[] = [];
            for (const source of legacyKeyframeSources) {
                for (let i = 0; i < source.times.length; i++) {
                    const time = source.times[i];
                    const transform = source.sampleTransform(time);
                    if (source.jointSlots.length > 0) {
                        for (const boneIndex of source.jointSlots) {
                            keyframes.push({ boneIndex, time, transform });
                        }
                    } else {
                        nodeKeyframes.push({
                            nodeIndex: source.sceneIndex,
                            ...(source.nodeId !== undefined ? { nodeId: source.nodeId } : {}),
                            time,
                            transform
                        });
                    }
                }
            }
            keyframes.sort((a, b) => (a.time - b.time) || (a.boneIndex - b.boneIndex));
            nodeKeyframes.sort((a, b) => (a.time - b.time) || (a.nodeIndex - b.nodeIndex));
            legacyKeyframesCache = { keyframes, nodeKeyframes };
            return legacyKeyframesCache;
        };

        // 相机 / 灯光属性轨道（镜头参数、灯光颜色/强度/衰减等）。
        const propertyTracks: any[] = [];
        for (const binding of propertyBindings) {
            const sampler = binding.sampler;
            const isColorVector = binding.targetType === "light" && binding.property === "color";
            const components = isColorVector ? Math.max(1, Math.min(sampler.componentCount, 4)) : 1;
            const curved = sampler.segmentInterpolations.some(interp =>
                interp !== "LINEAR" && interp !== "LINEAR_NORM" && interp !== "STEP"
            );
            const stepOnly = sampler.segmentInterpolations.every(interp => interp === "STEP");
            let times: number[];
            if (!curved) {
                const originalTimes: number[] = [];
                for (let k = 0; k < sampler.keyCount; k++) {
                    const time = sampler.times[k];
                    if (originalTimes.length > 0 && Math.abs(time - originalTimes[originalTimes.length - 1]) <= 1e-9) {
                        originalTimes[originalTimes.length - 1] = time;
                        continue;
                    }
                    originalTimes.push(time);
                }
                times = originalTimes;
            } else {
                times = computeChannelSampleTimes(sampler, true, false);
            }
            const out = new Float64Array(sampler.componentCount);
            const values: number[] = [];
            const dedupTimes: number[] = [];
            for (const time of times) {
                evaluateDaeSamplerRaw(sampler, time, out);
                const row: number[] = [];
                for (let c = 0; c < components; c++) row.push(out[c]);
                if (dedupTimes.length > 0 && Math.abs(time - dedupTimes[dedupTimes.length - 1]) <= 1e-9) {
                    for (let c = 0; c < components; c++) {
                        values[(dedupTimes.length - 1) * components + c] = row[c];
                    }
                    continue;
                }
                dedupTimes.push(time);
                for (let c = 0; c < components; c++) values.push(row[c]);
                if (time > duration) duration = time;
            }
            if (dedupTimes.length === 0) continue;
            const interpolation: "LINEAR" | "STEP" = stepOnly ? "STEP" : "LINEAR";
            const channelData: AnimationChannelData = {
                times: Float32Array.from(dedupTimes),
                values: Float32Array.from(values),
                componentCount: components,
                interpolation
            };
            const targetIndices: number[] = [];
            if (binding.targetType === "camera" && context.model.cameras) {
                context.model.cameras.forEach((camera, index) => {
                    if (camera.id === binding.targetId || (camera as any).daeSourceId === binding.targetId) targetIndices.push(index);
                });
            } else if (binding.targetType === "light" && context.model.lights) {
                context.model.lights.forEach((light, index) => {
                    if (light.id === binding.targetId || (light as any).daeSourceId === binding.targetId) targetIndices.push(index);
                });
            }
            const track: any = {
                targetType: binding.targetType,
                targetId: binding.targetId,
                property: binding.property,
                sourceProperty: binding.sourceProperty,
                originalTarget: binding.channel.targetText,
                channelData,
                keyframes: undefined,
                daeSampler: serializeDaeSampler(sampler),
                ...(targetIndices.length > 0 ? { targetIndex: targetIndices[0], targetIndices } : {})
            };
            const keyframeTimes = dedupTimes.slice();
            const keyframeValues = values.slice();
            defineLazyProperty(track, "keyframes", () => keyframeTimes.map((time, index) => ({
                time,
                ...(components === 1
                    ? { value: keyframeValues[index] }
                    : { value: keyframeValues.slice(index * components, (index + 1) * components) })
            })));
            propertyTracks.push(track);
        }

        // 变形权重轨道
        const morphWeightTracks: MorphWeightTrack[] = [];
        const morphByController = new Map<string, MorphChannelBinding[]>();
        for (const binding of morphBindings) {
            const list = morphByController.get(binding.controllerId);
            if (list) list.push(binding);
            else morphByController.set(binding.controllerId, [binding]);
        }
        for (const [controllerId, list] of morphByController) {
            const controller = context.controllers.get(controllerId);
            if (!controller || !controller.morph) {
                context.addWarning(`morph 动画目标 #${controllerId} 不是有效的 morph controller，通道已跳过。`);
                continue;
            }
            const morph = controller.morph;
            const targetCount = morph.targetIds.length;
            const meshIndices: number[] = [];
            context.model.meshes.forEach((mesh, index) => {
                const chain = (mesh as any).daeControllerChain as string[] | undefined;
                if (chain && chain.includes(controllerId)) meshIndices.push(index);
            });
            for (let targetIndex = 0; targetIndex < targetCount; targetIndex++) {
                let selected: MorphChannelBinding | undefined;
                for (const binding of list) {
                    if (binding.targetIndex !== undefined) {
                        if (binding.targetIndex === targetIndex) { selected = binding; break; }
                    } else if (binding.sampler.componentCount > targetIndex) {
                        selected = binding;
                        break;
                    }
                }
                if (!selected) continue;
                const sampler = selected.sampler;
                const sampleAt =
                    /**
                     * 在 Morph 权重轨道生成过程中采样当前绑定的 sampler，并取出当前 Morph 目标对应的权重分量：若绑定显式指定 `targetIndex` 就使用该索引，否则使用外层的 `targetIndex`，索引超过输出分量数时钳制到最后一个分量。
                     * @param time 待采样的时间，单位与采样器关键帧时间一致（DAE 通常为秒）。
                     * @returns 该 Morph 目标在此刻的标量权重值。
                     */
                    (time: number): number => {
                    const out = new Float64Array(sampler.componentCount);
                    evaluateDaeSamplerRaw(sampler, time, out);
                    if (selected!.targetIndex !== undefined) {
                        const idx = Math.min(selected!.targetIndex, sampler.componentCount - 1);
                        return out[idx];
                    }
                    const idx = Math.min(targetIndex, sampler.componentCount - 1);
                    return out[idx];
                };
                const curved = sampler.segmentInterpolations.some(interp =>
                    interp !== "LINEAR" && interp !== "LINEAR_NORM" && interp !== "STEP"
                );
                let times: number[];
                let interpolation: "LINEAR" | "STEP" = "LINEAR";
                if (!curved) {
                    const stepOnly = sampler.segmentInterpolations.every(interp => interp === "STEP");
                    interpolation = stepOnly ? "STEP" : "LINEAR";
                    const originalTimes: number[] = [];
                    for (let k = 0; k < sampler.keyCount; k++) {
                        const time = sampler.times[k];
                        if (originalTimes.length > 0 && Math.abs(time - originalTimes[originalTimes.length - 1]) <= 1e-9) {
                            originalTimes[originalTimes.length - 1] = time;
                            continue;
                        }
                        originalTimes.push(time);
                    }
                    times = originalTimes;
                } else {
                    times = computeChannelSampleTimes(sampler, true, false);
                }
                const values: number[] = [];
                const dedupTimes: number[] = [];
                for (const time of times) {
                    const value = sampleAt(time);
                    if (dedupTimes.length > 0 && Math.abs(time - dedupTimes[dedupTimes.length - 1]) <= 1e-9) {
                        values[dedupTimes.length - 1] = value;
                        continue;
                    }
                    dedupTimes.push(time);
                    values.push(value);
                    if (time > duration) duration = time;
                }
                if (dedupTimes.length === 0) continue;
                const channelData: AnimationChannelData = {
                    times: Float32Array.from(dedupTimes),
                    values: Float32Array.from(values),
                    componentCount: 1,
                    interpolation
                };
                const track: MorphWeightTrack = {
                    channelId: `${controllerId}:weights:${targetIndex}`,
                    channel: morph.targetIds[targetIndex],
                    keyframes: undefined as any,
                    channelData
                };
                const keyframeTimes = dedupTimes.slice();
                const keyframeValues = values.slice();
                defineLazyProperty(track, "keyframes", () =>
                    keyframeTimes.map((time, index) => ({ time, weight: keyframeValues[index] }))
                );
                (track as any).controllerId = controllerId;
                (track as any).targetIndex = targetIndex;
                if (meshIndices.length > 0) {
                    (track as any).meshIndex = meshIndices[0];
                    (track as any).meshIndices = meshIndices.slice();
                }
                morphWeightTracks.push(track);
            }
        }

        if (clipRange?.end !== undefined && clipRange.end > duration) duration = clipRange.end;
        if (duration < 0) duration = 0;
        const base = baseName && baseName.length > 0 ? baseName : "Animation";
        let clipName = base;
        if (usedClipNames.has(base)) {
            let suffix = 2;
            while (usedClipNames.has(`${base}_${suffix}`)) suffix++;
            clipName = `${base}_${suffix}`;
        }
        usedClipNames.add(clipName);
        const clip: AnimationClip = {
            name: clipName,
            duration,
            keyframes: undefined as any
        };
        defineLazyProperty(clip, "keyframes", () => materializeLegacyKeyframes().keyframes);
        if (hasLegacyNodeKeyframes) {
            defineLazyProperty(clip, "nodeKeyframes", () => materializeLegacyKeyframes().nodeKeyframes);
        }
        if (hasLegacyBoneKeyframes) markKeyframesDerivedFromTracks(clip);
        if (morphWeightTracks.length > 0) clip.morphWeightTracks = morphWeightTracks;
        if (boneTracks.length > 0) clip.boneTracks = boneTracks;
        if (nodeTracks.length > 0) clip.nodeTracks = nodeTracks;
        if (matrixTracks.length > 0) {
            (clip as any).matrixTracks = matrixTracks;
            totalMatrixTrackCount += matrixTracks.length;
        }
        if (propertyTracks.length > 0) {
            (clip as any).propertyTracks = propertyTracks;
            totalPropertyTrackCount += propertyTracks.length;
            for (const track of propertyTracks) {
                propertyTrackSummaries.push({
                    clip: clipName,
                    targetType: track.targetType,
                    targetId: track.targetId,
                    property: track.property,
                    sourceProperty: track.sourceProperty,
                    keyCount: track.channelData.times.length,
                    channelId: `${track.targetType}:${track.targetId}:${track.property}`
                });
            }
        }
        totalResampledNodeTrackCount += nodeTracks.filter((track: any) => track.resampling?.resampled).length;
        if (skippedMessages.length > 0) (clip as any).skippedChannels = skippedMessages.length;
        if (clipRange?.start !== undefined) (clip as any).start = clipRange.start;
        if (clipRange?.end !== undefined) (clip as any).end = clipRange.end;
        clips[clipName] = clip;
    };

    const animationIdToElement = new Map<string, XmlElement>();
    for (const el of collection.topLevel) {
        const id = optionalText(attr(el, "id"));
        if (id) animationIdToElement.set(id, el);
    }
    const animationClipEls: XmlElement[] = [];
    for (const tag of ["library_animation_clips", "library_animations_clips"]) {
        for (const library of children(root, tag)) {
            for (const clipEl of children(library, "animation_clip")) animationClipEls.push(clipEl);
        }
    }
    const referencedTopLevel = new Set<XmlElement>();
    for (let i = 0; i < animationClipEls.length; i++) {
        const clipEl = animationClipEls[i];
        const clipId = optionalText(attr(clipEl, "id")) ?? `clip_${i}`;
        const clipName = optionalText(attr(clipEl, "name")) ?? clipId;
        const startText = optionalText(attr(clipEl, "start"));
        const endText = optionalText(attr(clipEl, "end"));
        const start = startText !== undefined ? parseFloatText(startText, `animation_clip #${clipId}@start`) : undefined;
        const end = endText !== undefined ? parseFloatText(endText, `animation_clip #${clipId}@end`) : undefined;
        const referenced: XmlElement[] = [];
        for (const instanceEl of children(clipEl, "instance_animation")) {
            const url = requireAttr(instanceEl, "url", `animation_clip #${clipId}`);
            const animId = stripIdRef(url);
            const animationEl = animationIdToElement.get(animId);
            if (!animationEl) {
                context.addWarning(`animation_clip #${clipId}: instance_animation url="${url}" 未找到顶层 animation #${animId}，已跳过。`);
                continue;
            }
            referenced.push(animationEl);
            referencedTopLevel.add(animationEl);
        }
        if (referenced.length === 0) continue;
        buildClipFromAnimations(clipName, referenced, {
            ...(start !== undefined ? { start } : {}),
            ...(end !== undefined ? { end } : {}),
            id: clipId
        });
    }
    // 没有 library_animation_clips 时，每个顶层 animation 输出为独立 clip。
    if (animationClipEls.length === 0) {
        for (let i = 0; i < collection.topLevel.length; i++) {
            const animationEl = collection.topLevel[i];
            if (referencedTopLevel.has(animationEl)) continue;
            const name = optionalText(attr(animationEl, "name")) ??
                optionalText(attr(animationEl, "id")) ??
                `Animation_${i}`;
            buildClipFromAnimations(name, [animationEl]);
        }
    }

    if (Object.keys(clips).length > 0) {
        context.model.animationClips = clips;
        if (state.skinningData) state.skinningData.animationClips = clips;
    }
    context.metadata.animations = {
        count: collection.topLevel.length,
        names: collection.topLevel.map((el, index) =>
            optionalText(attr(el, "name")) ?? optionalText(attr(el, "id")) ?? `animation_${index}`
        ),
        clips: Object.keys(clips),
        clipCount: Object.keys(clips).length,
        channelCount: totalChannelCount,
        interpolations: Array.from(interpolationSet).sort()
    };
    context.metadata.animationExtensions = {
        matrixTrackCount: totalMatrixTrackCount,
        propertyTrackCount: totalPropertyTrackCount,
        propertyTracks: propertyTrackSummaries,
        resampledNodeTrackCount: totalResampledNodeTrackCount,
        samplingPolicy: "曲线/复杂节点动画按 1e-5 容差自适应重采样为 LINEAR/STEP 轨道；每个 nodeTrack 保留 sourceSamplers（原始插值与关键帧）可用 sampleDaeSamplerDescriptor 精确求值；含剪切/矩阵/skew/lookat/多通道的节点额外输出 clip.matrixTracks 与 nodeTrack.matrix（16 分量局部矩阵，row-major 行向量）",
        propertyTrackPolicy: "相机（xfov/yfov/znear/zfar/xmag/ymag/aspect_ratio）与灯光（color/intensity/falloff_angle/falloff_exponent/*_attenuation）动画写入 clip.propertyTracks；可用 sampleDaePropertyTrack/applyDaePropertyTracks 采样并应用到 Model.cameras/Model.lights"
    };
}

// ---------------------------------------------------------------------------
// 公开加载器
// ---------------------------------------------------------------------------

/**
 * 把已取消的 `AbortSignal` 转为加载错误：若 `signal.reason` 是 `Error` 则原样返回，否则创建 `name = "AbortError"` 且消息为中文中止提示的新 `Error`。
 * @param signal 已触发中止的 `AbortSignal`；函数本身不检查 `aborted` 状态，由调用方决定何时中止。
 * @returns 可作为 Promise 拒绝原因抛出的 `Error`。
 */
function abortError(signal: AbortSignal): Error {
    const reason = (signal as AbortSignal & {
        /**
         * 可选的中止原因（`AbortSignal.reason`）；若为 `Error` 会由 `abortError` 原样抛出，否则忽略其具体值并生成名为 `AbortError` 的新错误。
         */
        reason?: unknown;
    }).reason;
    if (reason instanceof Error) return reason;
    const error = new Error("DAELoader.load 已中止（AbortSignal）。");
    error.name = "AbortError";
    return error;
}

/**
 * 把加载器输入统一为文本：字符串原样返回，`ArrayBuffer` 或任意 `ArrayBufferView` 经 `toUint8Array` 后交给 `decodeText` 解码；其他类型抛出带加载器名的 `TypeError`。
 * @param content 待解码的主文档内容，允许文本、`ArrayBuffer` 或任意 `ArrayBufferView`。
 * @param loaderName 调用加载器名称，仅用于拼装类型错误信息（如 `DAELoader.load`）。
 * @returns 解码后的 COLLADA 文档文本。
 */
function decodeInputText(content: string | ArrayBuffer | ArrayBufferView, loaderName: string): string {
    if (typeof content === "string") return content;
    if (content instanceof ArrayBuffer || ArrayBuffer.isView(content)) {
        return decodeText(toUint8Array(content));
    }
    throw new TypeError(`${loaderName}: content 必须是 string、ArrayBuffer 或 ArrayBufferView。`);
}

export interface DAELoadMetadata {
    /**
     * 根 `<COLLADA>` 元素的 `version` 属性去空白后的原值，表示文档声明的 COLLADA 规范版本；属性缺失时为 `null`。
     */
    colladaVersion: string | null;
    /**
     * `colladaVersion` 的兼容别名，与前者指向同一个版本字符串；缺失时同为 `null`。
     */
    version: string | null;
    /**
     * `<asset><unit>` 解析出的单位描述对象：`name` 为文档单位名，`meter` 为每个文档单位对应的米数；缺少 `<asset>` 或 `<unit>` 时默认为 `{ name: "meter", meter: 1 }`。
     */
    unit: {
        /**
         * COLLADA `<unit name>` 声明的单位名称；未提供时回退为 `meter`。
         */
        name: string;
        /**
         * `<unit meter>` 声明的单位换算系数，表示 1 个文档长度单位等于多少米；必须大于 0，缺省为 1，非法值会在解析时报错。
         */
        meter: number;
    };
    /**
     * `metadata.unit.name` 的扁平别名，便于直接读取文档单位名称。
     */
    unitName: string;
    /**
     * `metadata.unit.meter` 的扁平别名，表示每个文档长度单位折合的米数（缺省为 1）。
     */
    unitMeter: number;
    /**
     * `<asset><up_axis>` 文本转大写后的上轴标识（如 `Y_UP`、`Z_UP`），缺失时默认为 `Y_UP`。
     */
    upAxis: string;
    /**
     * `<asset><contributor><author>` 的文本内容；元素缺失或内容为空时为 `null`。
     */
    author: string | null;
    /**
     * `<contributor><authoring_tool>` 的文本内容，缺失或为空时为 `null`；同一值也以 `authoring_tool`、`tool`、`tooling` 等兼容字段暴露。
     */
    authoringTool: string | null;
    /**
     * 把 `<asset><contributor>` 中解析到的作者、创作工具、版权、注释和源数据聚成一个对象；未出现或为空的字段不写入，`sourceData` 仅在至少有一项时出现。
     */
    contributor: {
        /**
         * contributor 中的作者文本，来自 `<contributor><author>`；为空时该可选字段不出现。
         */
        author?: string;
        /**
         * contributor 中的创作工具文本，来自 `<contributor><authoring_tool>`；为空时该可选字段不出现。
         */
        authoringTool?: string;
        /**
         * contributor 中的版权文本，来自 `<contributor><copyright>`；为空时该可选字段不出现。
         */
        copyright?: string;
        /**
         * contributor 中的注释文本，来自 `<contributor><comments>`；为空时该可选字段不出现。
         */
        comments?: string;
        /**
         * contributor 中所有非空 `<source_data>` 文本组成的数组；仅在至少有一项时出现。
         */
        sourceData?: string[];
    };
    /**
     * `<asset><created>` 的文本（去除首尾空白）；元素缺失或内容为空时为 `null`，此处不校验时间格式。
     */
    created: string | null;
    /**
     * `<asset><modified>` 的文本（去除首尾空白）；元素缺失或内容为空时为 `null`，此处不校验时间格式。
     */
    modified: string | null;
    /**
     * 解析器最终选中的 `<visual_scene>` 摘要：优先匹配 `<scene><instance_visual_scene url>` 的 id，未找到则回退到第一个可视场景；文档没有可视场景时为 `null`。
     */
    selectedVisualScene: {
        /**
         * 选中 `<visual_scene>` 的 `id` 属性；缺失时为 `null`。
         */
        id: string | null;
        /**
         * 选中 `<visual_scene>` 的 `name` 属性；未提供时回退为 id，二者都没有时为 `null`。
         */
        name: string | null;
    } | null;
    /**
     * 可选的兼容降级标记；当场景未实例化任何几何而解析器改为按单位变换输出 `library_geometries` 中全部几何时设为 `true`，同时记录告警。
     */
    fallbackUninstantiatedGeometries?: boolean;
    /**
     * 解析和 `load()` 纹理预取期间累积的非致命告警文本（如未解析引用、跳过的通道、纹理缺失）；由解析上下文与纹理预取分别去重后写入，加载流程继续。
     */
    warnings: string[];
    /**
     * 解析阶段及 `load()` 纹理预取期间记录的功能限制文本，例如不支持的 effect profile、未解析的 geometry 类型或不可用的纹理资源。
     */
    limitations: string[];
    /** 允许附加自定义的扩展元数据字段。 */
    [key: string]: any;
}

interface DaeTextureGroup {
    /**
     * 该组统一的纹理文件标识，取各 `TextureMap.file` 去除首尾空白后的字符串；它作为分组键使用，不会改写贴图对象上的原始 `file`。
     */
    file: string;
    /**
     * 该组 `file` 是否以 `data:` 开头（大小写不敏感的 data URI），决定预取时走内嵌解码而不是外部资源查找。
     */
    isData: boolean;
    /**
     * 共享同一去空白 `file` 的 `TextureMap` 对象数组，按模型材质扫描时首次出现的顺序排列，每个对象引用只收录一次。
     */
    maps: TextureMap[];
    /**
     * 与 `maps` 下标一一对应的材质属性路径列表（例如 `Material.diffuseMap` 或 `Material.textures[0]`），用于说明每张贴图被哪些槽位引用。
     */
    usages: string[];
}

/**
 * 提取用于错误文本的诊断消息：`Error` 返回其 `message`，其他值用 `String` 转换；不读取堆栈或错误码。
 * @param error 捕获到的任意错误值，可能是 `Error`、字符串或其它抛出内容。
 * @returns 可直接拼入告警或限制信息的字符串消息。
 */
function describeDaeError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * 为纹理加载摘要压缩文件标识：普通外部路径原样返回；data URI 超过 120 个字符时截为前 117 个字符再加 `...`，避免元数据里嵌入完整图片数据。
 * @param file 纹理的 `file` 字符串，可能是相对路径或 data URI。
 * @param isData 该文件是否为 data URI；为 `false` 时不截断。
 * @returns 供 `metadata.textures` 摘要显示的路径或截断后的 URI。
 */
function summarizeDaeTextureFile(file: string, isData: boolean): string {
    if (!isData) return file;
    return file.length > 120 ? `${file.slice(0, 117)}...` : file;
}

/**
 * 扫描模型材质的 `MATERIAL_MAP_FIELDS` 字段和 `material.textures` 数组，按去空白后的 `file` 聚合有效 `TextureMap`，记录每组用途路径及唯一贴图对象数；忽略非对象、空文件和重复引用的贴图，并跳过与字段贴图同签名的数组副本。
 * @param model 已完成解析的模型，提供 `materials` 字典供扫描。
 * @returns `{ groups, mapCount }`：`groups` 是按文件聚合的 `DaeTextureGroup` 列表，`mapCount` 是纳入的唯一贴图对象数。
 */
function collectDaeTextureGroups(model: Model): {
    /**
     * 按去空白 `file` 聚合后的纹理文件组列表；每组保存该文件对应的全部 `TextureMap`、用途路径及是否为 data URI。
     */
    groups: DaeTextureGroup[];
    /**
     * 扫描材质时实际纳入的唯一 `TextureMap` 对象数；按对象引用去重，且只统计 `file` 为非空字符串的贴图。
     */
    mapCount: number;
} {
    const groupsByFile = new Map<string, DaeTextureGroup>();
    const seenMaps = new Set<TextureMap>();
    let mapCount = 0;
    const addMap =
        /**
         * 把一个材质贴图槽登记到按其去空白 `file` 聚合的组中，同时记录材质属性路径 `usage`；忽略非对象、`file` 为空或纯空白以及已登记的同一 `TextureMap` 引用，`usages` 与 `maps` 按下标对齐。
         * @param candidate 来自材质已知贴图字段或 `material.textures[i]` 的候选值，仅在为带有效 `file` 的对象时登记。
         * @param usage 写给人读的用途路径，例如 `Material.diffuseMap` 或 `MaterialName.textures[0]`。
         */
        (candidate: unknown, usage: string): void => {
        if (!candidate || typeof candidate !== "object") return;
        const map = candidate as TextureMap;
        if (typeof map.file !== "string" || map.file.trim().length === 0) return;
        if (seenMaps.has(map)) return;
        seenMaps.add(map);
        mapCount++;
        const file = map.file.trim();
        let group = groupsByFile.get(file);
        if (!group) {
            group = { file, isData: isDataUri(file), maps: [], usages: [] };
            groupsByFile.set(file, group);
        }
        group.maps.push(map);
        group.usages.push(usage);
    };
    for (const [materialName, material] of Object.entries(model.materials)) {
        if (!material) continue;
        const fieldSignatures = new Set<string>();
        const signatureOf =
            /**
             * 计算字段贴图与 `material.textures` 数组贴图的去重签名，由 `file`、`uvSet` 和 `opaqueMode` 以 NUL 拼接；数组项签名命中任一字段贴图时不再重复计数。
             * @param map 待生成签名的 `TextureMap`，读取 `file`、可选的 `uvSet` 与 `opaqueMode`。
             * @returns 由三个字段拼接而成的字符串签名。
             */
            (map: TextureMap): string =>
            `${map.file}\u0000${(map as any).uvSet ?? ""}\u0000${(map as any).opaqueMode ?? ""}`;
        for (const field of MATERIAL_MAP_FIELDS) {
            const candidate = (material as any)[field];
            if (candidate && typeof candidate === "object" && typeof (candidate as TextureMap).file === "string") {
                fieldSignatures.add(signatureOf(candidate as TextureMap));
            }
            addMap(candidate, `${materialName}.${String(field)}`);
        }
        if (Array.isArray(material.textures)) {
            material.textures.forEach((map, index) => {
                if (seenMaps.has(map) || (map && typeof map === "object" && fieldSignatures.has(signatureOf(map)))) return;
                addMap(map, `${materialName}.textures[${index}]`);
            });
        }
    }
    return { groups: Array.from(groupsByFile.values()), mapCount };
}

/**
 * load() 阶段预取外部纹理：
 * - 相对路径按主文档 URL（或组合后的 baseUrl）解析；
 * - 查询顺序由 lookupResource 提供：resources → resolveResource → resourceLoader → fetch；
 * - 成功写入 TextureMap.externalContent + resolvedUri，保留源 file；
 * - data URI 保留/补齐 embeddedContent；
 * - 缺失或失败记录 warning + limitation（不中断模型加载），AbortSignal 取消直接抛出且不被吞掉。
 * @param model 已解析的 DAE 模型；函数会扫描其 `materials` 中的贴图，并把加载结果、数组统计和纹理策略写回 `metadata`。
 * @param options 加载选项，提供 `signal` 供中止检查，并把 `baseUrl`、`format` 等传入资源查找流程。
 * @param baseUrl 纹理相对路径解析与 `lookupResource` 使用的基准 URL（由 `load()` 计算），会覆盖选项中的基准。
 */
async function prefetchDaeTextures(
    model: Model,
    options: ModelLoadOptions,
    baseUrl: string | undefined
): Promise<void> {
    const metadata = model.metadata ?? (model.metadata = {});
    const warnings: string[] = Array.isArray(metadata.warnings) ? metadata.warnings : [];
    const limitations: string[] = Array.isArray(metadata.limitations) ? metadata.limitations : [];
    metadata.warnings = warnings;
    metadata.limitations = limitations;
    const addWarning =
        /**
         * 把纹理预取的告警文本追加到 `model.metadata.warnings`，若相同文本已存在则跳过。
         * @param message 要登记的非致命告警文本，例如外部纹理缺失或 data URI 解码失败。
         */
        (message: string): void => {
        if (!warnings.includes(message)) warnings.push(message);
    };
    const addLimitation =
        /**
         * 把纹理预取的功能限制说明追加到 `model.metadata.limitations`，若相同文本已存在则跳过。
         * @param message 要登记的限制说明，例如纹理缺失、加载失败或数据转换失败。
         */
        (message: string): void => {
        if (!limitations.includes(message)) limitations.push(message);
    };
    const signal = options.signal;
    if (signal?.aborted) throw abortError(signal);
    const { groups, mapCount } = collectDaeTextureGroups(model);
    const lookupOptions: ModelLoadOptions = {
        ...options,
        baseUrl,
        format: options.format ?? "dae"
    };
    const summaries: any[] = [];
    let loadedCount = 0;
    for (const group of groups) {
        if (signal?.aborted) throw abortError(signal);
        if (group.isData) {
            let decodeError: string | undefined;
            for (const map of group.maps) {
                if (!map.embeddedContent) {
                    try {
                        map.embeddedContent = decodeDataUri(group.file).data;
                    } catch (error) {
                        if (signal?.aborted) throw abortError(signal);
                        decodeError = describeDaeError(error);
                    }
                }
            }
            const loaded = group.maps.every(map => map.embeddedContent !== undefined);
            if (loaded) {
                loadedCount++;
                for (const map of group.maps) (map as any).contentSource = "embedded";
                const firstContent = group.maps[0].embeddedContent;
                summaries.push({
                    file: summarizeDaeTextureFile(group.file, true),
                    isDataUri: true,
                    status: "loaded",
                    source: "embedded",
                    ...(typeof firstContent === "object" && firstContent && "byteLength" in firstContent
                        ? { byteLength: (firstContent as Uint8Array).byteLength }
                        : {}),
                    usages: group.usages.slice()
                });
            } else {
                const message = `DAELoader.load: 纹理 data URI 解码失败：${decodeError ?? "无效的数据 URI"}。`;
                addWarning(message);
                addLimitation(message);
                summaries.push({
                    file: summarizeDaeTextureFile(group.file, true),
                    isDataUri: true,
                    status: "error",
                    error: decodeError ?? "无效的数据 URI",
                    usages: group.usages.slice()
                });
            }
            continue;
        }
        const resolvedUri = resolveResourceUrl(baseUrl, group.file);
        let data: ModelResourceData | undefined;
        let errorMessage: string | undefined;
        try {
            data = await lookupResource(group.file, lookupOptions, baseUrl, true);
            if (signal?.aborted) throw abortError(signal);
        } catch (error) {
            if (signal?.aborted) throw abortError(signal);
            if (error instanceof Error && error.name === "AbortError") throw error;
            errorMessage = describeDaeError(error);
            data = undefined;
        }
        if (data === undefined) {
            const status = errorMessage ? "error" : "missing";
            const message = status === "missing"
                ? `DAELoader.load: 外部纹理 "${group.file}" 未找到（resolvedUri="${resolvedUri}"），已保留源 file 路径。`
                : `DAELoader.load: 外部纹理 "${group.file}" 加载失败：${errorMessage}（resolvedUri="${resolvedUri}"），已保留源 file 路径。`;
            addWarning(message);
            addLimitation(message);
            summaries.push({
                file: group.file,
                isDataUri: false,
                status,
                resolvedUri,
                ...(errorMessage !== undefined ? { error: errorMessage } : {}),
                usages: group.usages.slice()
            });
            continue;
        }
        let bytes: Uint8Array;
        try {
            bytes = resourceToBytes(data);
        } catch (error) {
            if (signal?.aborted) throw abortError(signal);
            if (error instanceof Error && error.name === "AbortError") throw error;
            errorMessage = describeDaeError(error);
            const message = `DAELoader.load: 外部纹理 "${group.file}" 数据转换失败：${errorMessage}（resolvedUri="${resolvedUri}"），已保留源 file 路径。`;
            addWarning(message);
            addLimitation(message);
            summaries.push({
                file: group.file,
                isDataUri: false,
                status: "error",
                resolvedUri,
                error: errorMessage,
                usages: group.usages.slice()
            });
            continue;
        }
        for (const map of group.maps) {
            (map as any).externalContent = bytes;
            (map as any).resolvedUri = resolvedUri;
            (map as any).contentSource = "external";
        }
        loadedCount++;
        summaries.push({
            file: group.file,
            isDataUri: false,
            status: "loaded",
            source: "external",
            resolvedUri,
            byteLength: bytes.byteLength,
            usages: group.usages.slice()
        });
    }
    metadata.texturePolicy =
        "load() 按主文档/baseUrl 解析相对纹理路径，并依次通过 resources/resolveResource/resourceLoader/fetch 预取字节：" +
        "外部纹理写入 TextureMap.externalContent 与 resolvedUri（保留源 file）；data URI 写入/保留 embeddedContent；" +
        "缺失或失败保留 file 并记录 warnings/limitations（不中断加载）；AbortSignal 取消直接抛出。";
    metadata.textureCount = mapCount;
    metadata.textureAssetCount = groups.length;
    metadata.loadedTextureCount = loadedCount;
    metadata.unloadedTextureCount = groups.length - loadedCount;
    metadata.textures = summaries;
}

export type DaeJointMatrixInput =
    | Float32Array
    | ArrayLike<number>[]
    | Array<{
        /**
         * `{ values }` 包装项中可选的关节全局矩阵数组，通常含 16 个数字；`readDaeJointMatrix` 会对非函数且带数值 `length` 的 `values` 优先解包。
         */
        values?: ArrayLike<number>;
    }>;

/**
 * 读取指定关节槽位的全局矩阵：连续 `Float32Array` 直接取 `subarray(slot*16, slot*16+16)`；数组中的每个槽位项可以是矩阵数组或 `{ values }` 包装；其它带 `subarray` 的数值视图若以连续 16 分量平铺，也按槽位切片。
 * @param globals 按关节槽位组织的当前全局关节矩阵，可传连续 `Float32Array`、各槽位为矩阵数组或 `{ values }` 的数组，或支持 `subarray` 的数值视图。
 * @param slot 从 0 开始的关节槽位，与蒙皮层 `layer.jointIndices` 保存的 joint 索引一致。
 * @returns 该槽位的矩阵数组或视图（最多 16 个元素）；数组/对象路径缺失槽位或候选不可识别时返回 `undefined`，`Float32Array` 越界切片可能为空。
 */
function readDaeJointMatrix(globals: DaeJointMatrixInput, slot: number): ArrayLike<number> | undefined {
    if (globals instanceof Float32Array) return globals.subarray(slot * 16, slot * 16 + 16);
    const resolveMatrix =
        /**
         * 从候选值中取出可用矩阵数组：若对象具有非函数且带数值 `length` 的 `values` 字段，优先返回 `values`；否则在候选自身具有数值 `length` 时返回候选，否则返回 `undefined`。
         * @param candidate 某个关节槽位值、`{ values }` 包装或空值。
         * @returns 可直接按索引访问的矩阵数组；无法识别时返回 `undefined`。
         */
        (candidate: any): ArrayLike<number> | undefined => {
        if (!candidate) return undefined;
        if (candidate.values && typeof candidate.values !== "function" && typeof candidate.values.length === "number") {
            return candidate.values as ArrayLike<number>;
        }
        return typeof candidate.length === "number" ? candidate as ArrayLike<number> : undefined;
    };
    if (!Array.isArray(globals) && !ArrayBuffer.isView(globals)) {
        const candidate = (globals as any)[slot];
        return resolveMatrix(candidate);
    }
    const candidate = (globals as any)[slot];
    if (!candidate) return undefined;
    if (typeof candidate === "number") {
        return (globals as any).subarray(slot * 16, slot * 16 + 16);
    }
    return resolveMatrix(candidate);
}

/**
 * 用行主序、行向量约定的 4x4 矩阵变换三维点：分别计算 `x*matrix[0] + y*matrix[4] + z*matrix[8] + matrix[12]` 等三行，并返回 `[x, y, z]`；不除以透视分量。
 * @param x 待变换点在 X 方向的坐标。
 * @param y 待变换点在 Y 方向的坐标。
 * @param z 待变换点在 Z 方向的坐标。
 * @param matrix 至少用到索引 0–14 的 4x4 变换矩阵，按行主序存储，平移位于索引 12–14。
 * @returns 变换后的三维坐标 `[x, y, z]`。
 */
function transformDaePoint(x: number, y: number, z: number, matrix: ArrayLike<number>): [number, number, number] {
    return [
        x * matrix[0] + y * matrix[4] + z * matrix[8] + matrix[12],
        x * matrix[1] + y * matrix[5] + z * matrix[9] + matrix[13],
        x * matrix[2] + y * matrix[6] + z * matrix[10] + matrix[14]
    ];
}

/**
 * 对带有 DAE 多层 skin（mesh.skinLayers，inner -> outer）或单层 skin 的网格执行 CPU 蒙皮：
 * 逐层应用 L_layer(p) = Σ w_j * ((p * inverseBindMatrix[g_j]) * globalJointMatrix[g_j]) + bindShapeWeight * p，
 * 再按 inner -> outer 顺序组合各层。对于 fullInfluences 缺失的旧式单层 skin 退化使用 core jointOffsets/Indices/Weights。
 *
 * @returns Float32Array，每顶点 3 个 float（xyz），顶点顺序与 mesh.vertices 一致。
 * @param mesh 待蒙皮的网格：读取每顶点 4 个 float 的 `vertices`（取 xyz），并优先使用 `skinLayers`（inner → outer）或退回 `skin` 层；没有蒙皮层时仅复制位置。
 * @param globalJointMatrices 按关节槽位索引提供的当前全局关节矩阵，支持连续 `Float32Array`、数组中的逐个矩阵数组或 `{ values }` 包装。
 */
export function applyDaeSkinStack(mesh: Mesh, globalJointMatrices: DaeJointMatrixInput): Float32Array {
    const vertexCount = mesh.vertices.length / 4;
    const result = new Float32Array(vertexCount * 3);
    const meshAny = mesh as any;
    const layers: any[] = Array.isArray(meshAny.skinLayers) && meshAny.skinLayers.length > 0
        ? meshAny.skinLayers
        : mesh.skin
            ? [mesh.skin]
            : [];
    if (layers.length === 0) {
        for (let v = 0; v < vertexCount; v++) {
            result[v * 3] = mesh.vertices[v * 4];
            result[v * 3 + 1] = mesh.vertices[v * 4 + 1];
            result[v * 3 + 2] = mesh.vertices[v * 4 + 2];
        }
        return result;
    }
    for (let v = 0; v < vertexCount; v++) {
        let px = mesh.vertices[v * 4], py = mesh.vertices[v * 4 + 1], pz = mesh.vertices[v * 4 + 2];
        for (const layer of layers) {
            const full = layer.fullInfluences;
            let ox = 0, oy = 0, oz = 0;
            let influenceStart = 0, influenceEnd = 0;
            const fullInfluences = full && full.jointOffsets;
            if (fullInfluences) {
                influenceStart = full.jointOffsets[v];
                influenceEnd = full.jointOffsets[v + 1];
                for (let k = influenceStart; k < influenceEnd; k++) {
                    const joint = full.jointIndices[k];
                    const weight = full.jointWeights[k];
                    if (joint === -1) {
                        ox += px * weight; oy += py * weight; oz += pz * weight;
                        continue;
                    }
                    const jointInfo = layer.joints[joint];
                    const global = readDaeJointMatrix(globalJointMatrices, joint);
                    if (!jointInfo || !global) continue;
                    const ibm = (jointInfo.inverseBindMatrix as any)?.values ?? jointInfo.inverseBindMatrix;
                    if (!ibm) continue;
                    const bindPoint = transformDaePoint(px, py, pz, ibm);
                    const skinned = transformDaePoint(bindPoint[0], bindPoint[1], bindPoint[2], global);
                    ox += skinned[0] * weight; oy += skinned[1] * weight; oz += skinned[2] * weight;
                }
            } else {
                influenceStart = layer.jointOffsets[v];
                influenceEnd = layer.jointOffsets[v + 1];
                for (let k = influenceStart; k < influenceEnd; k++) {
                    const joint = layer.jointIndices[k];
                    const weight = layer.jointWeights[k];
                    const jointInfo = layer.joints[joint];
                    const global = readDaeJointMatrix(globalJointMatrices, joint);
                    if (!jointInfo || !global) continue;
                    const ibm = (jointInfo.inverseBindMatrix as any)?.values ?? jointInfo.inverseBindMatrix;
                    if (!ibm) continue;
                    const bindPoint = transformDaePoint(px, py, pz, ibm);
                    const skinned = transformDaePoint(bindPoint[0], bindPoint[1], bindPoint[2], global);
                    ox += skinned[0] * weight; oy += skinned[1] * weight; oz += skinned[2] * weight;
                }
            }
            px = ox; py = oy; pz = oz;
        }
        result[v * 3] = px;
        result[v * 3 + 1] = py;
        result[v * 3 + 2] = pz;
    }
    return result;
}

/**
 * 在关键帧时间轴上采样 16 分量矩阵通道：空数据返回单位矩阵，时间越界钳制到首尾关键帧，精确命中关键帧或 `STEP` 模式返回左值，否则对 16 个分量逐一线性插值；`componentCount` 缺省按 16 处理。
 * @param data 包含 `times`、`values`、可选 `componentCount`（默认 16）和 `interpolation` 的矩阵通道对象。
 * @param time 待采样时间，单位与通道 `times` 一致（DAE 通常为秒）。
 * @returns 16 个 float 的行主序局部矩阵。
 */
function sampleDaeMatrixChannelData(data: any, time: number): Float32Array {
    const times: ArrayLike<number> = data.times;
    const values: ArrayLike<number> = data.values;
    const components = data.componentCount ?? 16;
    const count = times.length;
    const out = new Float32Array(16);
    if (count === 0) {
        out[0] = out[5] = out[10] = out[15] = 1;
        return out;
    }
    const readKey =
        /**
         * 在 `sampleDaeMatrixChannelData` 内读取第 `index` 个关键帧的 16 个矩阵分量；源数据不足 16 个分量时缺失项补 0。
         * @param index 从 0 开始的关键帧下标，由调用方保证已钳制到有效范围。
         * @returns 新分配的 16 元素 `Float32Array`。
         */
        (index: number): Float32Array =>
        Float32Array.from({ length: 16 }, (_, c) => values[index * components + c] ?? 0);
    if (count === 1 || time <= times[0]) return readKey(0);
    if (time >= times[count - 1]) return readKey(count - 1);
    let lo = 0, hi = count - 1;
    while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1;
        if (times[mid] <= time) lo = mid; else hi = mid;
    }
    const a = readKey(lo);
    if (time === times[lo] || data.interpolation === "STEP") return a;
    const b = readKey(hi);
    const t0 = times[lo], t1 = times[hi];
    const u = t1 > t0 ? (time - t0) / (t1 - t0) : 0;
    for (let c = 0; c < 16; c++) out[c] = a[c] + (b[c] - a[c]) * u;
    return out;
}

/**
 * 采样 clip.matrixTracks 中的一条精确矩阵轨道（或带 matrix/times/values 的轨道），
 * 返回 16 个 float 的 row-major 行向量局部矩阵。
 * @param track `clip.matrixTracks` 中的精确矩阵轨道，或直接传带 `times`、`values`、`componentCount` 的矩阵通道（也接受 `channelData` 包装）；缺少矩阵数据时返回单位矩阵。
 * @param time 采样时间，单位与轨道时间轴一致（DAE 通常为秒）。
 */
export function sampleDaeMatrixTrack(track: any, time: number): Float32Array {
    const data = track?.channelData ?? track;
    if (!data || !data.times) return Float32Array.from(IDENTITY_MAT4);
    return sampleDaeMatrixChannelData(data, time);
}

/**
 * 采样 nodeTracks 中的一条轨道：优先 nodeTrack.matrix（含剪切等的精确局部矩阵），
 * 否则用 translation/rotation/scale 通道（与 AnimationSampler.sampleNode 相同的 TRS 语义）合成。
 * @param track `clip.nodeTracks` 中的节点轨道（或带相同字段的轨道对象），可含 `matrix` 精确通道，或 `translation`/`rotation`/`scale` 通道和 `rest*` 默认值。
 * @param time 采样时间，单位与轨道时间轴一致（DAE 通常为秒）。
 */
export function sampleDaeNodeTrack(track: any, time: number): Float32Array {
    if (track?.matrix && track.matrix.times) return sampleDaeMatrixChannelData(track.matrix, time);
    if (track?.componentCount === 16 && track.times && track.values) return sampleDaeMatrixChannelData(track, time);
    const restT: ArrayLike<number> = track?.restTranslation ?? [0, 0, 0];
    const restR: ArrayLike<number> = track?.restRotation ?? [0, 0, 0, 1];
    const restS: ArrayLike<number> = track?.restScale ?? [1, 1, 1];
    const translation = track?.translation ? sampleCoreChannel(track.translation, time, false) : Array.from(restT, Number);
    const rotation = track?.rotation ? sampleCoreChannel(track.rotation, time, true) : Array.from(restR, Number);
    const scale = track?.scale ? sampleCoreChannel(track.scale, time, false) : Array.from(restS, Number);
    return trsMat4(translation, rotation, scale);
}

/**
 * 采样 clip 中所有有节点动画的节点局部变换：返回 Map<nodeIndex, Float32Array(16)>。
 * 对含剪切/矩阵/skew/lookat/多通道的节点使用精确 matrixTracks，不受 AnimationSampler 仅支持 TRS 的限制。
 * @param clip 包含 `nodeTracks` 或 `matrixTracks` 的动画片段（兼容普通对象）；两条轨道列表都为空时返回空 Map。
 * @param time 采样时间，单位与轨道时间轴一致（DAE 通常为秒）。
 */
export function sampleDaeClipNodeTransforms(clip: AnimationClip | any, time: number): Map<number, Float32Array> {
    const result = new Map<number, Float32Array>();
    for (const track of clip?.nodeTracks ?? []) {
        result.set(track.nodeIndex, sampleDaeNodeTrack(track, time));
    }
    for (const matrixTrack of clip?.matrixTracks ?? []) {
        if (!result.has(matrixTrack.nodeIndex)) {
            result.set(matrixTrack.nodeIndex, sampleDaeMatrixTrack(matrixTrack, time));
        }
    }
    return result;
}

/** 采样一条 propertyTrack（相机镜头参数 / 灯光颜色、强度、衰减等）。
 * @param track `clip.propertyTracks` 中的属性轨道，或直接传带 `componentCount` 的通道数据（也支持 `channelData` 包装）；缺少数据时返回 0。
 * @param time 采样时间，单位与轨道时间轴一致（DAE 通常为秒）。
 */
export function sampleDaePropertyTrack(track: any, time: number): number | number[] {
    const data = track?.channelData ?? track;
    if (!data) return 0;
    const values = sampleCoreChannel(data, time, false);
    return data.componentCount === 1 ? values[0] : values;
}

/**
 * 将 clip.propertyTracks 在指定时间应用到 model.cameras / model.lights，返回已应用的记录。
 * @param clip 带有 `propertyTracks` 的动画片段（兼容普通对象），每条轨道指定相机或灯光目标及规范属性名。
 * @param time 采样时间，单位与轨道时间轴一致（DAE 通常为秒）。
 * @param model 会被原地修改的模型；根据轨道的 `targetIndices` 或 `targetId` 定位 `cameras` / `lights` 中的实例并写入属性。
 */
export function applyDaePropertyTracks(
    clip: AnimationClip | any,
    time: number,
    model: Model
): Array<{
    /**
     * 应用记录中的目标类别：`camera` 或 `light`，决定目标位于 `model.cameras` 还是 `model.lights`。
     */
    targetType: "camera" | "light";
    /**
     * 解析得到的相机或灯光资源 id，用于匹配模型实例，不是目标数组下标。
     */
    targetId: string;
    /**
     * 写入目标对象的规范属性名，例如相机的 `fieldOfViewX`/`nearPlane`、灯光的 `color`/`intensity`/`coneAngle`。
     */
    property: string;
    /**
     * 该目标在 `model.cameras` 或 `model.lights` 数组中的零基实例下标。
     */
    index: number;
    /**
     * 本次记录对应的采样值：相机与标量灯光属性为 number；灯光 `color` 在多分量时是数值数组，若采样为标量则此处保留标量（模型颜色仍按三个相同分量写入）。
     */
    value: number | number[];
}> {
    const applied: Array<{
        /**
         * 逐次应用记录的目标类别：`camera` 或 `light`，标识本次实际写入的模型对象类型。
         */
        targetType: "camera" | "light";
        /**
         * 本次写入目标的源相机或灯光 id，取自轨道的 `targetId`，不表示模型数组中的位置。
         */
        targetId: string;
        /**
         * 本次写入的规范属性名（如 `fieldOfViewY`、`color`、`intensity`），直接用作相机或灯光对象的键。
         */
        property: string;
        /**
         * 本次写入的相机或灯光实例在对应模型数组中的零基下标；同一轨道可命中多个实例并生成多条记录。
         */
        index: number;
        /**
         * 本次记录的采样值：相机与标量灯光属性为 number；灯光 `color` 在多分量时是数值数组，若采样为标量则此处保留标量（模型颜色仍按三个相同分量写入）。
         */
        value: number | number[];
    }> = [];
    const tracks: any[] = clip?.propertyTracks ?? [];
    for (const track of tracks) {
        const value = sampleDaePropertyTrack(track, time);
        if (track.targetType === "camera") {
            const cameras = model.cameras ?? [];
            const indices: number[] = Array.isArray(track.targetIndices)
                ? track.targetIndices
                : cameras.map((camera, index) => (camera.id === track.targetId ? index : -1)).filter(index => index >= 0);
            for (const index of indices) {
                const camera: any = cameras[index];
                if (!camera) continue;
                const scalar = typeof value === "number" ? value : value[0];
                const property = track.property;
                camera[property] = scalar;
                if (property === "fieldOfViewX" || property === "fieldOfViewY") {
                    camera.fieldOfView = camera.fieldOfViewY ?? camera.fieldOfViewX;
                }
                applied.push({ targetType: "camera", targetId: track.targetId, property, index, value: scalar });
            }
        } else if (track.targetType === "light") {
            const lights = model.lights ?? [];
            const indices: number[] = Array.isArray(track.targetIndices)
                ? track.targetIndices
                : lights.map((light, index) => (light.id === track.targetId ? index : -1)).filter(index => index >= 0);
            for (const index of indices) {
                const light: any = lights[index];
                if (!light) continue;
                const property = track.property;
                if (property === "color") {
                    const arr = typeof value === "number" ? [value, value, value] : value;
                    light.color = new Vector3(arr[0] ?? 0, arr[1] ?? 0, arr[2] ?? 0);
                    applied.push({ targetType: "light", targetId: track.targetId, property, index, value });
                } else {
                    const scalar = typeof value === "number" ? value : value[0];
                    light[property] = scalar;
                    applied.push({ targetType: "light", targetId: track.targetId, property, index, value: scalar });
                }
            }
        }
    }
    return applied;
}

/**
 * COLLADA (.dae) loader for both browser and Node.js environments.
 */
export class DAELoader {
        /**
     * 同步解析 COLLADA 文档（XML 文本或字节缓冲区）为统一的 `Model`，依次构建材质、几何、控制器、相机/灯光、场景节点与动画轨道并写入 `metadata`；外部纹理的异步预取只在 `load()` 中执行。
     * @param content 完整 COLLADA XML 文本，或包含其编码字节的 `ArrayBuffer`/`ArrayBufferView`；空输入、非法 XML 或根元素不是 `<COLLADA>` 时会抛错。
     * @param options 可选加载选项；`name` 用作模型名称（缺省为 `COLLADA`），`baseUrl` 会记录到 `metadata.baseUrl`。
     * @returns 包含 `format: "dae"`、解析后的场景/材质/蒙皮/动画片段及 `DAELoadMetadata` 诊断信息的 `Model`。
         */
    public parse(
        content: string | ArrayBuffer | ArrayBufferView,
        options?: ModelLoadOptions
    ): Model {
        let root: XmlElement;
        if (typeof content === "string") {
            if (content.trim().length === 0) {
                throw new Error("DAELoader.parse: 输入文档为空。");
            }
            root = parseXml(content);
        } else if (content instanceof ArrayBuffer || ArrayBuffer.isView(content)) {
            const bytes = toUint8Array(content);
            if (bytes.byteLength === 0) {
                throw new Error("DAELoader.parse: 输入文档为空（0 字节）。");
            }
            root = parseXmlBytes(bytes);
        } else {
            throw new TypeError("DAELoader.parse: content 必须是 string、ArrayBuffer 或 ArrayBufferView。");
        }
        if (root.localName !== "COLLADA") {
            throw new Error(`DAELoader.parse: 根元素必须是 COLLADA，实际为 <${root.name}>。`);
        }
        const modelName = options?.name?.trim() || "COLLADA";
        const model = createEmptyModel(modelName, "dae");
        const metadata: Record<string, any> = {
            ...(options?.baseUrl ? { baseUrl: options.baseUrl } : {})
        };
        model.metadata = metadata;
        const _typedMetadata = metadata as DAELoadMetadata;
        void _typedMetadata;
        const idIndex = buildIdIndex(root);
        const context = createParseContext(model, metadata, idIndex);
        parseAsset(root, context);
        parseImages(root, context);
        parseEffects(root, context);
        parseMaterials(root, context);
        parseGeometries(root, idIndex, context);
        parseControllers(root, context);
        parseCameras(root, context);
        parseLights(root, context);
        parsePhysicsAndKinematics(root, context);
        const rootExtras = extractExtras(root);
        if (rootExtras) metadata.extras = rootExtras;
        processScene(root, context);
        buildAnimationClips(root, context);
        return toTypedArrays(model);
    }

        /**
     * 异步读取并解析 DAE 文档：通过 `lookupResource` 从 URL、内存资源或自定义加载器取得主文档，调用 `parse()` 后记录 `sourceUrl`、`baseUrl` 和 `textureBaseUrl`，再预取材质引用的纹理并写入资源统计。
     * @param url 主文档 URL 或可由 `options.resources`/`resolveResource` 命中的资源键，必须是非空字符串。
     * @param options 加载选项；`fetch`、`resourceLoader`、`resources`、`resolveResource` 控制资源获取，`signal` 支持中止，`baseUrl` 覆盖相对路径基准，`name` 覆盖模型名，`format` 默认为 `dae`。
     * @returns 解析并完成纹理预取的 `Model`；主文档读取失败、输入无效或被 `AbortSignal` 取消时 Promise 拒绝。
         */
    public async load(url: string, options: ModelLoadOptions = {}): Promise<Model> {
        if (!url || typeof url !== "string") {
            throw new TypeError("DAELoader.load: url 必须是非空字符串。");
        }
        const signal = options.signal;
        if (signal?.aborted) throw abortError(signal);
        const loadOptions: ModelLoadOptions = {
            ...options,
            format: options.format ?? "dae"
        };
        let resource: ModelResourceData | undefined;
        try {
            resource = await lookupResource(url, loadOptions, options.baseUrl, false);
        } catch (error) {
            if (signal?.aborted) throw abortError(signal);
            throw error;
        }
        if (signal?.aborted) throw abortError(signal);
        if (resource === undefined) {
            throw new Error(
                `DAELoader.load: 无法读取主文档 "${url}"` +
                (options.baseUrl ? `（baseUrl="${options.baseUrl}"）` : "") +
                "。请检查 URL、options.fetch 或 options.resourceLoader。"
            );
        }
        const text = decodeInputText(resource, "DAELoader.load");
        const cleanUrl = url.split(/[?#]/)[0];
        const defaultName = basenameFromPath(cleanUrl) || "COLLADA";
        const effectiveBaseUrl = options.baseUrl ?? cleanUrl;
        const textureBaseUrl = options.baseUrl ? resolveResourceUrl(options.baseUrl, url) : cleanUrl;
        const model = this.parse(text, {
            ...options,
            name: options.name?.trim() || defaultName,
            baseUrl: effectiveBaseUrl
        });
        if (model.metadata) {
            model.metadata.sourceUrl = url;
            model.metadata.baseUrl = effectiveBaseUrl;
            model.metadata.textureBaseUrl = textureBaseUrl;
        }
        await prefetchDaeTextures(model, { ...loadOptions, baseUrl: textureBaseUrl }, textureBaseUrl);
        return model;
    }
}

export default DAELoader;
