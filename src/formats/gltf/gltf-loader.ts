/**
 * glTF 2.0 (.gltf JSON) 与 GLB 2.0 (.glb) 加载器。
 *
 * 设计要点：
 * - 所有输入（JSON、GLB 容器、bufferView、accessor、节点层级、动画采样器）都做严格
 *   边界/类型/索引校验，损坏输入以带上下文的 Error 失败，不静默产生 NaN 顶点。
 * - 静态网格实例的节点世界变换会烘焙进顶点/法线/切线（法线使用逆转置矩阵），
 *   同一 glTF mesh 被多个节点引用时先 cloneMesh 再分别烘焙。
 * - 多 primitive 合并为一个输出 Mesh，三角面通过 face.material 区分材质；线/点图元的
 *   材质记录在 lineMaterials / pointMaterials 扩展数组，primitiveInfos 描述来源。
 * - 蒙皮网格不烘焙节点世界变换（顶点保持在 glTF 网格/蒙皮空间），节点世界矩阵在
 *   SceneNode.worldTransform 中，meshWorldTransform 为单位矩阵。
 */
import { Matrix, Vector3 } from "@jyostudio/math";
import {
    GeometryType,
    type AnimationBoneTrack,
    type AnimationChannelData,
    type AnimationClip,
    type AnimationNodeTrack,
    type Camera,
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
    type SceneNode,
    type SkinInfo,
    type SkinningData,
    type TextureMap,
    type UVSet
} from "../../core/index.js";
import {
    defineLazyProperty,
    markKeyframesDerivedFromTracks
} from "../../core/lazy-property.js";
import { decodeText, decodeUtf8Strict, toUint8Array } from "../../utils/binary.js";
import {
    cloneMesh,
    createEmptyModel,
    transformMeshInPlace
} from "../../utils/geometry.js";
import {
    cloneMat4,
    composeWorldMat4,
    decomposeMat4,
    determinantMat4,
    identityMat4,
    isIdentityMat4,
    multiplyMat4,
    normalMatrix3Mat4,
    trsMat4,
    tryInvertMat4
} from "../../utils/transform.js";
import {
    basenameFromPath,
    decodeDataUri,
    isDataUri,
    requireResource,
    requireResourceSync,
    resolveResourceUrl
} from "../../utils/resource.js";
import {
    GLTFAccessorReader,
    resourceToUint8Array,
    type AccessorArray
} from "./accessor-reader.js";
import {
    decodeDracoPrimitive,
    type DracoAttributeRequest,
    type DracoDecodedPrimitive
} from "./draco-decoder.js";
import {
    decodeImageToRgba,
    sniffImageMime,
    type DecodedImage
} from "./image-decoder.js";
import {
    decodeImageWithImageBitmap,
    getImageBitmapDecoderEnvironment,
    inspectImageForBitmapDecode,
    type ImageBitmapDecoderEnvironment,
    type InspectedBitmapImage
} from "./image-bitmap-decoder.js";
import { parseKtx2Metadata, type Ktx2Metadata } from "./ktx2-decoder.js";
import {
    generateFlatNormals,
    generateSmoothNormals,
    generateTangents,
    isTriangleMode,
    triangleCountFor,
    type GenerationGeometry
} from "./geometry-generation.js";
import {
    resolveAnimationPointer,
    samplePropertyKeyframes,
    type GltfPropertyTrack,
    type ResolvedAnimationPointer
} from "./animation-pointer.js";
import type {
    GLBChunkInfo,
    GLBContainerInfo,
    GLTFDocument,
    GLTFLoadOptions
} from "./types.js";

const GLB_MAGIC = [0x67, 0x6c, 0x54, 0x46]; // 文件魔数 "glTF"
const GLB_CHUNK_JSON = 0x4e4f534a; // JSON chunk 魔数
const GLB_CHUNK_BIN = 0x004e4942; // BIN chunk 魔数

/**
 * 支持解析/解码的必需扩展。未知必需扩展仍然明确抛错。
 */
const SUPPORTED_REQUIRED_EXTENSIONS = new Set([
    "KHR_materials_unlit",
    "KHR_materials_emissive_strength",
    "KHR_materials_clearcoat",
    "KHR_materials_sheen",
    "KHR_materials_anisotropy",
    "KHR_materials_ior",
    "KHR_materials_specular",
    "KHR_materials_transmission",
    "KHR_materials_volume",
    "KHR_materials_iridescence",
    "KHR_materials_dispersion",
    "KHR_materials_diffuse_transmission",
    "KHR_materials_pbrSpecularGlossiness",
    "KHR_texture_transform",
    "KHR_lights_punctual",
    "KHR_mesh_quantization",
    "EXT_texture_webp",
    "KHR_texture_basisu",
    "KHR_draco_mesh_compression",
    "EXT_meshopt_compression",
    "KHR_materials_variants",
    "EXT_mesh_gpu_instancing",
    "KHR_animation_pointer",
    "KHR_xmp_json_ld"
]);

const WRAP_MODES: { [code: number]: string } = {
    10497: "Repeat",
    33071: "ClampToEdge",
    33648: "MirroredRepeat"
};

const MIN_FILTERS = new Set([9728, 9729, 9984, 9985, 9986, 9987]);
const MAG_FILTERS = new Set([9728, 9729]);
const WRAP_CODES = new Set([10497, 33071, 33648]);

const MIME_EXTENSIONS: { [mime: string]: string } = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "image/bmp": ".bmp",
    "image/ktx2": ".ktx2",
    "image/svg+xml": ".svg"
};
const SUPPORTED_IMAGE_MIMES = new Set(Object.keys(MIME_EXTENSIONS));

const EXTENSION_MIME: { [ext: string]: string } = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    webp: "image/webp",
    gif: "image/gif",
    bmp: "image/bmp",
    ktx2: "image/ktx2",
    svg: "image/svg+xml"
};

const MODE_POINTS = 0;
const MODE_LINES = 1;
const MODE_LINE_LOOP = 2;
const MODE_LINE_STRIP = 3;
const MODE_TRIANGLES = 4;
const MODE_TRIANGLE_STRIP = 5;
const MODE_TRIANGLE_FAN = 6;
const EMPTY_INDEX_ARRAY = new Uint32Array(0);

/**
 * 判断未知值是否为非数组的普通对象记录。
 * @param value 待检查的值。
 * @returns 当值为非空且非数组的对象时返回 true。
 */
function isRecord(value: unknown): value is Record<string, any> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 深拷贝 glTF 扩展中的 JSON 数据（数组/普通对象），避免多实例共享可变载荷。
 * @param value 待克隆的 JSON 值。
 * @returns 与原值结构相同且互不共享引用的副本。
 */
function clonePlainData<T>(value: T): T {
    if (Array.isArray(value)) {
        return value.map(item => clonePlainData(item)) as unknown as T;
    }
    if (isRecord(value)) {
        const out: Record<string, any> = {};
        for (const key of Object.keys(value)) out[key] = clonePlainData(value[key]);
        return out as T;
    }
    return value;
}

/**
 * 以带字段上下文的统一格式抛出 glTF 校验错误。
 * @param context 当前字段或资源的定位路径。
 * @param message 具体失败原因。
 * @returns 此函数不会返回，总是抛出 Error。
 */
function fail(context: string, message: string): never {
    throw new Error(`GLTFLoader: ${context}: ${message}`);
}

/**
 * 检查值是否为 JavaScript 安全整数。
 * @param value 待检查的值。
 * @returns 当值是安全整数时为 true。
 */
function isSafeInt(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value);
}

/**
 * 读取并校验非负整数。
 * @param value 待校验的原始值。
 * @param context 当前字段的定位路径。
 * @returns 通过校验的非负整数。
 */
function readNonNegativeInt(value: unknown, context: string): number {
    if (!isSafeInt(value) || value < 0) {
        fail(context, `必须是非负整数，实际 ${String(value)}`);
    }
    return value;
}

/**
 * 读取并校验正整数。
 * @param value 待校验的原始值。
 * @param context 当前字段的定位路径。
 * @returns 通过校验的正整数。
 */
function readPositiveInt(value: unknown, context: string): number {
    if (!isSafeInt(value) || value < 1) {
        fail(context, `必须是正整数，实际 ${String(value)}`);
    }
    return value;
}

/**
 * 读取数组索引，并确认其位于合法范围内。
 * @param value 待校验的索引值。
 * @param length 目标数组的长度。
 * @param context 当前索引字段的定位路径。
 * @returns 通过边界校验的索引。
 */
function readIndex(value: unknown, length: number, context: string): number {
    if (!isSafeInt(value) || value < 0 || value >= length) {
        fail(context, `索引 ${String(value)} 越界（可用数量 ${length}）`);
    }
    return value;
}

/**
 * 读取并校验有限数值，拒绝 NaN 与正负无穷。
 * @param value 待校验的原始值。
 * @param context 当前字段的定位路径。
 * @returns 通过校验的有限数值。
 */
function readFiniteNumber(value: unknown, context: string): number {
    if (typeof value !== "number" || !Number.isFinite(value)) {
        fail(context, `必须是有限数值，实际 ${String(value)}`);
    }
    return value;
}

/**
 * 读取可选的正整数资源上限，未设置时采用回退值。
 * @param value 用户传入的上限值。
 * @param fallback 未提供上限时使用的默认值。
 * @param context 当前选项的定位路径。
 * @returns 最终生效的正整数上限。
 */
function readPositiveLimit(value: unknown, fallback: number, context: string): number {
    if (value === undefined) return fallback;
    if (!isSafeInt(value) || value < 1) fail(context, `必须为正整数，实际 ${String(value)}`);
    return value;
}

/** 用于估算输出顶点属性内存占用的网格特征汇总。 */
interface AttributeBudgetShape {
    /** 网格的总顶点数（含 flat 法线展开后的顶点）。 */
    vertices: number;
    /** 是否输出法线数组。 */
    hasNormals: boolean;
    /** 是否输出切线数组。 */
    hasTangents: boolean;
    /** 是否输出颜色数组。 */
    hasColors: boolean;
    /** 颜色是否包含 alpha 分量。 */
    hasColorAlphas: boolean;
    /** 实际使用的 UV 通道数量。 */
    uvSetCount: number;
    /** 各 morph target 是否包含位置增量。 */
    morphPositions: boolean[];
    /** 各 morph target 是否包含法线增量。 */
    morphNormals: boolean[];
    /** 各 morph target 是否包含切线增量。 */
    morphTangents: boolean[];
    /** 是否输出蒙皮影响数据。 */
    hasInfluences: boolean;
    /** 所有顶点的影响项总数。 */
    totalInfluences: number;
}

/**
 * 估算输出网格属性数组字节数（不含面/线/点与索引等拓扑容器）。
 * 语义与 assembleMeshTemplate 中的输出分配一一对应，用于在分配前执行预算校验。
 * @param shape 待估算网格的顶点、属性和 morph 特征。
 * @returns 输出顶点属性数组占用的总字节数。
 */
function estimateAttributeBytes(shape: AttributeBudgetShape): number {
    const vertices = shape.vertices;
    let bytes = vertices * 16; // vertices: Float32Array(vertexCount * 4)
    if (shape.hasNormals) bytes += vertices * 12;
    if (shape.hasTangents) bytes += vertices * 16;
    if (shape.hasColors) {
        bytes += vertices * 12;
        if (shape.hasColorAlphas) bytes += vertices * 4;
    }
    bytes += shape.uvSetCount * vertices * 8;
    for (let t = 0; t < shape.morphPositions.length; t++) {
        if (shape.morphPositions[t]) bytes += vertices * 12;
        if (shape.morphNormals[t]) bytes += vertices * 12;
        if (shape.morphTangents[t]) bytes += vertices * 16;
    }
    if (shape.hasInfluences) {
        bytes += (vertices + 1) * 4 + shape.totalInfluences * 8;
    }
    return bytes;
}

/**
 * 读取可选字符串字段，未提供时返回 undefined。
 * @param value 待校验的原始值。
 * @param context 当前字段的定位路径。
 * @returns 原始字符串，或在字段缺失时返回 undefined。
 */
function readOptionalString(value: unknown, context: string): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "string") fail(context, "必须是字符串");
    return value;
}

/**
 * 读取有限数值数组，并可按需校验固定长度。
 * @param value 待校验的原始数组。
 * @param context 当前字段的定位路径。
 * @param expectedLength 可选的期望元素数量。
 * @returns 拷贝后的有限数值数组。
 */
function readNumberArray(value: unknown, context: string, expectedLength?: number): number[] {
    if (!Array.isArray(value)) fail(context, "必须是数值数组");
    if (expectedLength !== undefined && value.length !== expectedLength) {
        fail(context, `长度必须为 ${expectedLength}，实际 ${value.length}`);
    }
    const out = new Array<number>(value.length);
    for (let i = 0; i < value.length; i++) {
        out[i] = readFiniteNumber(value[i], `${context}[${i}]`);
    }
    return out;
}

/**
 * 读取可选数值数组，未提供时返回默认数组的副本。
 * @param value 待校验的原始值，可以缺失。
 * @param context 当前字段的定位路径。
 * @param expectedLength 存在时要求的固定元素数量。
 * @param defaultValue 字段缺失时采用的默认数值数组。
 * @returns 通过校验的新数组，不与传入的默认值共享引用。
 */
function readOptionalNumberArray(
    value: unknown,
    context: string,
    expectedLength: number,
    defaultValue: number[]
): number[] {
    if (value === undefined) return defaultValue.slice();
    return readNumberArray(value, context, expectedLength);
}

/**
 * 读取字符串数组，校验每项均为非空字符串并保持首次出现顺序去重。
 * @param value 待校验的原始值；缺失时视为空数组。
 * @param context 当前字段的定位路径。
 * @returns 去重后的非空字符串列表。
 */
function readStringArray(value: unknown, context: string): string[] {
    if (value === undefined) return [];
    if (!Array.isArray(value)) fail(context, "必须是字符串数组");
    const out: string[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < value.length; i++) {
        const item = value[i];
        if (typeof item !== "string" || item.length === 0) {
            fail(`${context}[${i}]`, "必须是非空字符串");
        }
        if (!seen.has(item)) {
            seen.add(item);
            out.push(item);
        }
    }
    return out;
}

/**
 * 基于基础名称生成集合内唯一的名称。
 * @param base 期望使用的基础名称。
 * @param used 已占用名称集合，生成的新名称会写入其中。
 * @returns 原样可用的基础名称，或追加递增编号后的唯一名称。
 */
function uniqueName(base: string, used: Set<string>): string {
    const safeBase = base.length > 0 ? base : "Unnamed";
    if (!used.has(safeBase)) {
        used.add(safeBase);
        return safeBase;
    }
    let suffix = 2;
    while (used.has(`${safeBase}_${suffix}`)) suffix++;
    const name = `${safeBase}_${suffix}`;
    used.add(name);
    return name;
}

/**
 * 将四元数归一化为单位长度，零长度输入回退为单位四元数。
 * @param x 四元数的 x 分量。
 * @param y 四元数的 y 分量。
 * @param z 四元数的 z 分量。
 * @param w 四元数的 w 分量。
 * @returns 归一化后的四元数分量。
 */
function normalizeQuat(x: number, y: number, z: number, w: number): [number, number, number, number] {
    const len = Math.hypot(x, y, z, w);
    if (!Number.isFinite(len) || len < 1e-20) return [0, 0, 0, 1];
    return [x / len, y / len, z / len, w / len];
}

/**
 * 对两个四元数执行球面线性插值，并处理最短路径与近似共线情形。
 * @param ax 起始四元数的 x 分量。
 * @param ay 起始四元数的 y 分量。
 * @param az 起始四元数的 z 分量。
 * @param aw 起始四元数的 w 分量。
 * @param bx 结束四元数的 x 分量。
 * @param by 结束四元数的 y 分量。
 * @param bz 结束四元数的 z 分量。
 * @param bw 结束四元数的 w 分量。
 * @param t 归一化插值系数，范围为 0 到 1。
 * @returns 插值并归一化后的四元数。
 */
function slerpQuat(
    ax: number, ay: number, az: number, aw: number,
    bx: number, by: number, bz: number, bw: number,
    t: number
): [number, number, number, number] {
    const a = normalizeQuat(ax, ay, az, aw);
    let b = normalizeQuat(bx, by, bz, bw);
    let dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
    if (dot < 0) {
        b = [-b[0], -b[1], -b[2], -b[3]];
        dot = -dot;
    }
    if (dot > 0.9995 || dot > 1) {
        return normalizeQuat(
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
    return normalizeQuat(
        a[0] * s0 + b[0] * s1,
        a[1] * s0 + b[1] * s1,
        a[2] * s0 + b[2] * s1,
        a[3] * s0 + b[3] * s1
    );
}

/**
 * 将 16 个平铺数值构造成列布局的 Matrix。
 * @param values 至少包含 16 个数值的索引容器。
 * @returns 由前 16 个数值构成的新矩阵。
 */
function matrixFromFlat(values: ArrayLike<number>): Matrix {
    return new Matrix(
        values[0], values[1], values[2], values[3],
        values[4], values[5], values[6], values[7],
        values[8], values[9], values[10], values[11],
        values[12], values[13], values[14], values[15]
    );
}

/**
 * 根据 URI 路径的扩展名推断图像 MIME 类型。
 * @param uri 图像资源 URI，可带查询串或片段。
 * @returns 已知扩展名对应的 MIME 类型，无法识别时返回 undefined。
 */
function inferMimeFromUri(uri: string): string | undefined {
    const clean = uri.split(/[?#]/)[0];
    const dot = clean.lastIndexOf(".");
    if (dot < 0) return undefined;
    const ext = clean.slice(dot + 1).toLowerCase();
    return EXTENSION_MIME[ext];
}

/**
 * 返回图像 MIME 类型对应的首选文件扩展名。
 * @param mimeType 待查询的 MIME 类型。
 * @returns 带前导点的扩展名，未知或缺失时返回空字符串。
 */
function extensionFromMime(mimeType: string | undefined): string {
    if (!mimeType) return "";
    return MIME_EXTENSIONS[mimeType.toLowerCase()] ?? "";
}

/**
 * 为内嵌图像构造带合适扩展名的展示文件名。
 * @param name 可选的 glTF 图像名称。
 * @param index 图像在 images 数组中的索引，用于生成回退名称。
 * @param mimeType 可选的图像 MIME 类型，用于补充文件扩展名。
 * @returns 已具备扩展名或补全扩展名后的内嵌文件名。
 */
function makeEmbeddedFileName(name: string | undefined, index: number, mimeType: string | undefined): string {
    const base = name && name.length > 0 ? name : `embedded_image_${index}`;
    const ext = extensionFromMime(mimeType);
    if (!ext || /\.[a-zA-Z0-9]{2,5}$/.test(base)) return base;
    return `${base}${ext}`;
}

/**
 * 将 GLB chunk 的类型标识转换为便于报错的名称。
 * @param type 小端读取的 32 位 chunk 类型值。
 * @returns JSON、BIN 或补足八位的十六进制表示。
 */
function chunkTypeName(type: number): string {
    if (type === GLB_CHUNK_JSON) return "JSON";
    if (type === GLB_CHUNK_BIN) return "BIN";
    return `0x${type.toString(16).padStart(8, "0")}`;
}

/** 解码主输入后得到的容器信息，用于后续同步构建模型。 */
interface DecodedContainer {
    /** 输入容器格式是纯 JSON 的 gltf 还是二进制 glb。 */
    format: "gltf" | "glb";
    /** 已通过 JSON 根节点校验的 glTF 文档。 */
    doc: GLTFDocument;
    /** GLB 的 BIN chunk 数据。 */
    binChunk?: Uint8Array;
    /** GLB 容器头部与 chunk 的汇总信息。 */
    glbInfo?: GLBContainerInfo;
}

/** 从 glTF 文档 asset 与扩展声明中提取的已校验头部信息。 */
interface HeaderInfo {
    /** 原始 asset 对象的浅拷贝。 */
    asset: Record<string, any>;
    /** 文档声明的 glTF 版本字符串。 */
    version: string;
    /** 可选的生成工具名称。 */
    generator?: string;
    /** 文档声明的 extensionsUsed 列表。 */
    extensionsUsed: string[];
    /** 文档声明的必需扩展列表。 */
    extensionsRequired: string[];
}

/**
 * 解析 glTF JSON 文本并确认根节点为对象。
 * @param text 可能带 UTF-8 BOM 的 JSON 文本。
 * @param sourceContext 输入来源描述，用于构造错误消息。
 * @returns 解析后的 glTF 文档对象。
 */
function parseJsonRoot(text: string, sourceContext: string): GLTFDocument {
    const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    let parsed: unknown;
    try {
        parsed = JSON.parse(clean);
    } catch (error) {
        throw new Error(`GLTFLoader: ${sourceContext} JSON 解析失败: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    if (!isRecord(parsed)) {
        fail(sourceContext, "JSON 根节点必须是对象");
    }
    return parsed as GLTFDocument;
}

/**
 * 解析 GLB 2.0 容器，校验 magic、总长度、chunk 边界与 JSON/BIN 唯一性。
 * @param bytes 完整的主文件字节数据。
 * @returns 包含 JSON 文档、BIN chunk 与容器元信息的解码结果。
 */
function parseGlbBytes(bytes: Uint8Array): DecodedContainer {
    if (bytes.byteLength < 12) {
        fail("GLB", `数据过短（${bytes.byteLength} 字节），不足 12 字节文件头`);
    }
    for (let i = 0; i < 4; i++) {
        if (bytes[i] !== GLB_MAGIC[i]) fail("GLB", `magic 非 "glTF"（实际字节 ${Array.from(bytes.subarray(0, 4)).join(",")}）`);
    }
    const dataView = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const version = dataView.getUint32(4, true);
    if (version !== 2) fail("GLB", `仅支持 GLB 2.0，实际容器版本 ${version}`);
    const totalLength = dataView.getUint32(8, true);
    if (totalLength < 12) fail("GLB", `声明总长度 ${totalLength} 非法（< 12）`);
    if (totalLength !== bytes.byteLength) {
        fail("GLB", `声明总长度 ${totalLength} 与实际数据长度 ${bytes.byteLength} 不一致（截断或多余字节）`);
    }

    let offset = 12;
    let chunkIndex = 0;
    let jsonBytes: Uint8Array | undefined;
    let binChunk: Uint8Array | undefined;
    const chunks: GLBChunkInfo[] = [];
    const unknownChunks: GLBChunkInfo[] = [];

    while (offset < totalLength) {
        if (totalLength - offset < 8) {
            fail("GLB", `偏移 ${offset} 处 chunk 头不完整（剩余 ${totalLength - offset} 字节）`);
        }
        const chunkLength = dataView.getUint32(offset, true);
        const chunkType = dataView.getUint32(offset + 4, true);
        const dataStart = offset + 8;
        if (chunkLength % 4 !== 0) {
            fail("GLB", `chunk[${chunkIndex}] 类型 ${chunkTypeName(chunkType)} 长度 ${chunkLength} 未按 4 字节对齐`);
        }
        if (chunkLength > totalLength - dataStart) {
            fail("GLB", `chunk[${chunkIndex}] 类型 ${chunkTypeName(chunkType)} 长度 ${chunkLength} 越界（仅剩 ${totalLength - dataStart} 字节）`);
        }
        const info: GLBChunkInfo = {
            type: chunkType,
            typeName: chunkTypeName(chunkType),
            length: chunkLength,
            offset: dataStart
        };
        chunks.push(info);
        const chunkBytes = bytes.subarray(dataStart, dataStart + chunkLength);

        if (chunkIndex === 0) {
            if (chunkType !== GLB_CHUNK_JSON) {
                fail("GLB", `第一个 chunk 必须是 JSON，实际 ${chunkTypeName(chunkType)}`);
            }
            jsonBytes = chunkBytes;
        } else if (chunkType === GLB_CHUNK_JSON) {
            fail("GLB", `出现重复的 JSON chunk（偏移 ${offset}）`);
        } else if (chunkType === GLB_CHUNK_BIN) {
            if (binChunk) fail("GLB", `出现重复的 BIN chunk（偏移 ${offset}）`);
            binChunk = chunkBytes;
        } else {
            unknownChunks.push(info);
        }
        offset = dataStart + chunkLength;
        chunkIndex++;
    }
    if (offset !== totalLength) fail("GLB", `chunk 遍历结束偏移 ${offset} 与声明总长度 ${totalLength} 不一致`);
    if (!jsonBytes) fail("GLB", "缺少 JSON chunk");

    let jsonEnd = jsonBytes.length;
    while (jsonEnd > 0) {
        const b = jsonBytes[jsonEnd - 1];
        if (b === 0x00 || b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) jsonEnd--;
        else break;
    }
    let jsonText: string;
    try {
        jsonText = decodeUtf8Strict(jsonBytes.subarray(0, jsonEnd));
    } catch (error) {
        throw new Error(`GLTFLoader: GLB JSON chunk 不是有效 UTF-8: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    const doc = parseJsonRoot(jsonText, "GLB JSON chunk");
    const glbInfo: GLBContainerInfo = {
        version,
        length: totalLength,
        chunks,
        unknownChunks,
        binChunkLength: binChunk?.byteLength ?? 0
    };
    return { format: "glb", doc, binChunk, glbInfo };
}

/**
 * 根据输入类型和开头的 magic 自动识别并解码 glTF JSON 或 GLB 二进制。
 * @param content 主文件文本或二进制内容。
 * @returns 解析后的 glTF/GLB 容器。
 */
function decodeGltfInput(content: string | ArrayBuffer | ArrayBufferView): DecodedContainer {
    if (typeof content === "string") {
        return { format: "gltf", doc: parseJsonRoot(content, "glTF") };
    }
    if (content instanceof ArrayBuffer || ArrayBuffer.isView(content)) {
        const bytes = toUint8Array(content);
        if (bytes.byteLength >= 4 &&
            bytes[0] === GLB_MAGIC[0] && bytes[1] === GLB_MAGIC[1] &&
            bytes[2] === GLB_MAGIC[2] && bytes[3] === GLB_MAGIC[3]) {
            return parseGlbBytes(bytes);
        }
        // 二进制 JSON 以 BOM/空白/{/[ 开头；否则按损坏的 GLB 容器处理，
        // 以便给出明确的 magic/容器错误，而不是把二进制误报为 JSON 语法错误。
        let probe = 0;
        if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) probe = 3;
        while (probe < bytes.byteLength) {
            const b = bytes[probe];
            if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) probe++;
            else break;
        }
        if (probe >= bytes.byteLength || (bytes[probe] !== 0x7b && bytes[probe] !== 0x5b)) {
            return parseGlbBytes(bytes);
        }
        const text = decodeText(bytes);
        return { format: "gltf", doc: parseJsonRoot(text, "glTF") };
    }
    throw new TypeError("GLTFLoader: content 必须是 string、ArrayBuffer 或 ArrayBufferView。");
}

/**
 * 校验 glTF asset 版本、必需扩展与顶层集合的类型，并汇总头部信息。
 * @param doc 待校验的文档根值。
 * @returns 经过校验的头部摘要。
 */
function validateHeader(doc: unknown): HeaderInfo {
    if (!isRecord(doc)) fail("文档", "根节点必须是对象");
    const asset = doc.asset;
    if (!isRecord(asset)) fail("文档", "缺少 asset 对象");
    const version = asset.version;
    if (typeof version !== "string" || version.trim().length === 0) {
        fail("asset.version", "必须是非空字符串");
    }
    const versionMatch = /^(\d+)(?:\.(\d+))?/.exec(version.trim());
    if (!versionMatch || Number(versionMatch[1]) !== 2) {
        fail("asset.version", `仅支持 glTF 2.x，实际 "${version}"`);
    }
    if (asset.minVersion !== undefined) {
        if (typeof asset.minVersion !== "string" || asset.minVersion.trim().length === 0) {
            fail("asset.minVersion", "必须是字符串");
        }
        const minMatch = /^(\d+)(?:\.(\d+))?/.exec(asset.minVersion.trim());
        if (!minMatch) fail("asset.minVersion", `格式非法 "${asset.minVersion}"`);
        const minMajor = Number(minMatch[1]);
        const minMinor = minMatch[2] === undefined ? 0 : Number(minMatch[2]);
        if (minMajor > 2 || (minMajor === 2 && minMinor > 0)) {
            fail("asset.minVersion", `需要 glTF ${asset.minVersion}，本加载器仅支持 2.0`);
        }
    }
    const generator = readOptionalString(asset.generator, "asset.generator");
    const extensionsUsed = readStringArray(doc.extensionsUsed, "extensionsUsed");
    const extensionsRequired = readStringArray(doc.extensionsRequired, "extensionsRequired");

    for (const extension of extensionsRequired) {
        if (!SUPPORTED_REQUIRED_EXTENSIONS.has(extension)) {
            fail("extensionsRequired", `不支持的必需扩展 "${extension}"`);
        }
    }

    for (const key of [
        "buffers", "bufferViews", "accessors", "images", "samplers", "textures",
        "materials", "meshes", "nodes", "scenes", "skins", "animations", "cameras"
    ]) {
        if (doc[key] !== undefined && !Array.isArray(doc[key])) {
            fail(key, "必须是数组");
        }
    }

    return {
        asset: { ...asset },
        version,
        generator,
        extensionsUsed,
        extensionsRequired
    };
}

/** 单个 glTF 图像资源及其加载、解码状态的缓存记录。 */
interface ImageInfo {
    /** 图像在 images 数组中的索引。 */
    index: number;
    /** 对外输出的文件名或原始外部 URI。 */
    file: string;
    /** 来自 data URI 或 bufferView 的内嵌图像字节。 */
    embeddedContent?: Uint8Array;
    /** 从外部 URI 加载的图像字节。 */
    externalContent?: Uint8Array;
    /** 图像 MIME 类型。 */
    mimeType?: string;
    /** glTF 中声明的图像名称。 */
    name?: string;
    /** 按 baseUrl 解析后的外部资源地址。 */
    resolvedUri?: string;
    /** 解码后的 RGBA8 像素（decodeImages 且解码成功时）。 */
    decoded?: DecodedImage;
    /** 是否等待异步阶段（createImageBitmap 快路径或同步回退）解码像素。 */
    decodeDeferred?: boolean;
    /** 解码失败原因（非严格模式记录）。 */
    decodeError?: string;
    /** 是否为不解码的矢量图（SVG）。 */
    decodeSkipped?: boolean;
    /** KTX2 容器/转码元数据（即使 decodeImages=false 也尽力解析）。 */
    ktx2Metadata?: Ktx2Metadata;
}

/** 节点 EXT_mesh_gpu_instancing 实例属性（已解码为 Float32Array；缺失时使用单位变换默认值）。 */
interface InstancingData {
    /** 该节点要生成的实例数量。 */
    count: number;
    /** 逐实例的平移向量，每个实例包含三个分量。 */
    translations?: Float32Array;
    /** 逐实例的归一化四元数旋转，每个实例包含四个分量。 */
    rotations?: Float32Array;
    /** 逐实例的缩放向量，每个实例包含三个分量。 */
    scales?: Float32Array;
    /** “_” 前缀自定义实例属性语义到 accessor 索引的映射。 */
    customAttributes?: { [semantic: string]: number };
}

/** 已校验并合并默认值的纹理采样器设置。 */
interface SamplerInfo {
    /** 采样器在 samplers 数组中的索引；使用默认采样器时缺失。 */
    index?: number;
    /** S 方向环绕模式的 GL 枚举值。 */
    wrapS: number;
    /** T 方向环绕模式的 GL 枚举值。 */
    wrapT: number;
    /** 可选的小型化过滤模式。 */
    minFilter?: number;
    /** 可选的放大过滤模式。 */
    magFilter?: number;
}

/** 保留扩展来源选择的 glTF 纹理记录。 */
interface TextureRecord {
    /** 纹理在 textures 数组中的索引。 */
    index: number;
    /** 最终选用的图像索引。 */
    imageIndex: number;
    /** 可选的采样器索引。 */
    samplerIndex?: number;
    /** glTF 中声明的纹理名称。 */
    name?: string;
    /** 纹理级扩展对象的浅拷贝。 */
    extensions?: Record<string, any>;
    /** 最终图像来源是核心 source 还是指定纹理扩展。 */
    sourceExtension: "core" | "KHR_texture_basisu" | "EXT_texture_webp";
}

/** 已解析的 glTF 节点层级、变换、网格/蒙皮引用与实例化信息。 */
interface ParsedNode {
    /** 节点在 nodes 数组中的索引。 */
    index: number;
    /** 输出时使用的非空节点名称。 */
    name: string;
    /** 父节点索引；根节点为 -1。 */
    parent: number;
    /** 子节点索引列表，保持文档声明顺序。 */
    children: number[];
    /** 行向量约定下由节点局部矩阵展平的 16 个分量。 */
    local: Float32Array;
    /** 行向量约定下节点世界矩阵展平的 16 个分量。 */
    world: Float32Array;
    /** 分解后的静态 TRS，供无对应动画通道时恢复姿态。 */
    rest: {
        /** 节点静止姿态的平移分量。 */
        translation: [number, number, number];
        /** 节点静止姿态的归一化旋转四元数。 */
        rotation: [number, number, number, number];
        /** 节点静止姿态的缩放分量。 */
        scale: [number, number, number];
    };
    /** 可选的 glTF mesh 索引。 */
    gltfMesh?: number;
    /** 可选的 glTF skin 索引。 */
    gltfSkin?: number;
    /** 可选的 glTF camera 索引。 */
    gltfCamera?: number;
    /** 可选的节点级 morph 权重覆盖值。 */
    weights?: number[];
    /** 节点是否被任意 skin 引用为关节。 */
    isJoint: boolean;
    /** 该节点作为关节时的首个全局骨骼槽位；非关节为 -1。 */
    jointIndex: number;
    /** 该节点对应的全部全局骨骼槽位（共享 joint 不同 IBM 时可能有多个）。 */
    jointSlots: number[];
    /** 节点级扩展对象的原始引用。 */
    extensions?: Record<string, any>;
    /** 节点 EXT_mesh_gpu_instancing 解码后的实例属性。 */
    instancing?: InstancingData;
}

/** 单个 glTF mesh 经校验后的元数据与 morph 配置。 */
interface MeshMeta {
    /** 网格在 meshes 数组中的索引。 */
    index: number;
    /** 原始 mesh 对象，供图元解析复用。 */
    raw: Record<string, any>;
    /** 输出时使用的非空网格名称。 */
    name: string;
    /** 所有图元共享的 morph target 数量。 */
    targetCount: number;
    /** 可选的 morph target 名称列表。 */
    targetNames?: string[];
    /** mesh 级 morph target 默认权重。 */
    defaultWeights: number[];
}

/** 可变长度蒙皮影响在顶点与扁平索引/权重数组之间的偏移表。 */
interface PrimitiveInfluences {
    /** 每个顶点在扁平数组中的起始偏移，末项为总影响数。 */
    offsets: Uint32Array;
    /** 展平后的关节索引。 */
    jointIndices: Uint32Array;
    /** 与关节索引一一对应的归一化权重。 */
    jointWeights: Float32Array;
}

/** 单个图元中已读取的 morph target 增量。 */
interface ParsedPrimitiveTarget {
    /** 逐顶点位置增量。 */
    positions?: Float32Array;
    /** 逐顶点法线增量。 */
    normals?: Float32Array;
    /** 逐顶点切线增量。 */
    tangents?: Float32Array;
}

/** 已解析的图元几何、属性、蒙皮影响、扩展和生成标记。 */
interface ParsedPrimitive {
    /** 归一化后的图元拓扑模式。 */
    mode: number;
    /** 该图元最终解析到的材质名称。 */
    materialName?: string;
    /** 图元最终顶点数（flat 法线展开后可能增加）。 */
    vertexCount: number;
    /** 预计输出的属性数组字节数。 */
    attributeBytes: number;
    /** 逐顶点位置数组。 */
    positions: Float32Array;
    /** 可选的逐顶点法线数组。 */
    normals?: Float32Array;
    /** 可选的逐顶点切线数组。 */
    tangents?: Float32Array;
    /** 通道编号到逐顶点 UV 数组的映射。 */
    uvs: Map<number, Float32Array>;
    /** 可选的逐顶点 RGB 颜色数组。 */
    colors?: Float32Array;
    /** 可选的逐顶点颜色 alpha 数组。 */
    colorAlphas?: Float32Array;
    /** 图元顶点索引。 */
    indices: Uint32Array;
    /** 合并并归一化后的蒙皮影响，非蒙皮图元为 null。 */
    influences: PrimitiveInfluences | null;
    /** 按 morph target 顺序记录的增量数组。 */
    targets: ParsedPrimitiveTarget[];
    /** 图元扩展对象的原始引用。 */
    extensions?: Record<string, any>;
    /** 是否使用 KHR_draco_mesh_compression 解码几何。 */
    dracoDecoded?: boolean;
    /** 是否因扩展非必需而退回到核心 accessor 数据。 */
    dracoFallbackUsed?: boolean;
    /** 是否使用 EXT_meshopt_compression 解码了相关缓冲。 */
    meshoptDecoded?: boolean;
    /** 本图元是否生成过缺失法线。 */
    generatedNormals?: boolean;
    /** 本图元是否生成过缺失切线。 */
    generatedTangents?: boolean;
}

/** 多图元合并后，记录单个来源图元在输出网格中的切片与拓扑范围。 */
interface PrimitiveInfoRecord {
    /** 来源图元在 mesh.primitives 中的索引。 */
    primitive: number;
    /** 来源图元的归一化拓扑模式。 */
    mode: number;
    /** 合并后该图元顶点数组的起始顶点偏移。 */
    vertexOffset: number;
    /** 该图元贡献的顶点数量。 */
    vertexCount: number;
    /** 图元使用的材质名称。 */
    material?: string;
    /** 三角面数组的起始索引。 */
    faceStart: number;
    /** 该图元生成的三角面数量。 */
    faceCount: number;
    /** 线数组的起始索引。 */
    lineStart: number;
    /** 该图元生成的线条数量。 */
    lineCount: number;
    /** 点数组的起始索引。 */
    pointStart: number;
    /** 该图元生成的点数量。 */
    pointCount: number;
    /** 图元扩展对象的深拷贝。 */
    extensions?: Record<string, any>;
}

/** 可复用的网格模板及其蒙皮与图元来源信息。 */
interface MeshTemplate {
    /** 来源 glTF mesh 的索引。 */
    gltfMeshIndex: number;
    /** 已组装但尚未按节点实例烘焙变换的 Mesh。 */
    mesh: Mesh;
    /** 模板顶点与 morph 属性分配的估算字节数。 */
    attributeBytes: number;
    /** 跨图元合并后的蒙皮影响数据。 */
    influences: PrimitiveInfluences | null;
    /** 所有图元是否都提供完整蒙皮属性。 */
    hasSkinAttributes: boolean;
    /** 各来源图元在合并网格中的范围记录。 */
    primitiveInfos: PrimitiveInfoRecord[];
}

/** 已解析的 glTF 蒙皮定义及局部关节到全局骨骼槽位的映射。 */
interface ParsedSkin {
    /** 蒙皮在 skins 数组中的索引。 */
    index: number;
    /** glTF 中声明的蒙皮名称。 */
    name?: string;
    /** 该蒙皮引用的节点索引列表。 */
    joints: number[];
    /** 与 joints 一一对应的全局骨骼槽位索引。 */
    localToGlobal: number[];
}

/** 合并后用于输出的单个节点变换或 morph 权重动画通道。 */
interface RawAnimationChannel {
    /** 动画目标节点的索引。 */
    nodeIndex: number;
    /** 动画驱动的节点属性路径。 */
    path: "translation" | "rotation" | "scale" | "weights";
    /** 该通道的插值算法。 */
    interpolation: "LINEAR" | "STEP" | "CUBICSPLINE";
    /** 按时间升序排列的关键帧时间。 */
    times: Float32Array;
    /** 与时间及插值布局对应的输出数值。 */
    values: Float32Array;
    /** 每个关键帧输出的分量数量。 */
    componentCount: number;
}

/**
 * 收集由 KHR_draco_mesh_compression 提供数据的 accessor（免于零填充 accessor 上限）。
 * @param doc 原始 glTF 文档对象。
 * @returns 仅由 Draco 扩展供数、不属于常规属性或索引的 accessor 索引集合。
 */
function collectDracoAccessorIndices(doc: Record<string, any>): Set<number> {
    const draco = new Set<number>();
    const regular = new Set<number>();
    const rawMeshes = Array.isArray(doc.meshes) ? doc.meshes : [];
    const accessorCount = Array.isArray(doc.accessors) ? doc.accessors.length : 0;
    const add =
        /**
         * 将合法的 accessor 索引加入指定集合。
         * @param set 接收索引的目标集合。
         * @param value 候选 accessor 索引。
         * @returns 无返回值。
         */
        (set: Set<number>, value: unknown): void => {
        if (isSafeInt(value) && value >= 0 && value < accessorCount) set.add(value);
    };
    for (const rawMesh of rawMeshes) {
        if (!isRecord(rawMesh) || !Array.isArray(rawMesh.primitives)) continue;
        for (const prim of rawMesh.primitives) {
            if (!isRecord(prim)) continue;
            const ext = isRecord(prim.extensions) ? prim.extensions.KHR_draco_mesh_compression : undefined;
            const mapped = isRecord(ext) && isRecord(ext.attributes) ? ext.attributes : undefined;
            const attrs = isRecord(prim.attributes) ? prim.attributes : undefined;
            if (isRecord(ext) && attrs) {
                if (mapped) {
                    for (const semantic of Object.keys(mapped)) add(draco, attrs[semantic]);
                }
                for (const semantic of Object.keys(attrs)) {
                    if (!mapped || !(semantic in mapped)) add(regular, attrs[semantic]);
                }
                add(draco, prim.indices);
                if (Array.isArray(prim.targets)) {
                    for (const target of prim.targets) {
                        if (!isRecord(target)) continue;
                        for (const value of Object.values(target)) add(regular, value);
                    }
                }
            } else if (attrs) {
                for (const value of Object.values(attrs)) add(regular, value);
                add(regular, prim.indices);
                if (Array.isArray(prim.targets)) {
                    for (const target of prim.targets) {
                        if (!isRecord(target)) continue;
                        for (const value of Object.values(target)) add(regular, value);
                    }
                }
            }
        }
    }
    for (const index of regular) draco.delete(index);
    return draco;
}

/** 在单次 glTF/GLB 加载中汇总解析状态并构建核心 Model 的内部构造器。 */
class GLTFModelBuilder {
    /** 已确认根节点为对象的原始 glTF 文档。 */
    private readonly doc: Record<string, any>;
    /** 主输入采用的 glTF JSON 或 GLB 容器格式。 */
    private readonly format: "gltf" | "glb";
    /** 本次加载使用的完整选项。 */
    private readonly options: GLTFLoadOptions;
    /** 外部 buffer 与图像资源的解析基址。 */
    private readonly baseUrl?: string;
    /** 异步加载阶段按原始 URI 预取的外部资源字节。 */
    private readonly prefetched: Map<string, Uint8Array>;
    /** 主文件名派生的模型默认名称。 */
    private readonly loadName?: string;
    /** GLB 容器中的 BIN chunk 字节。 */
    private readonly glbBin?: Uint8Array;
    /** GLB 容器头部与 chunk 汇总信息。 */
    private readonly glbInfo?: GLBContainerInfo;

    /** 经 validateHeader 校验后的文档头部摘要。 */
    private header!: HeaderInfo;
    /** 按 buffers 数组顺序解析得到的字节视图。 */
    private buffers: Uint8Array[] = [];
    /** 统一处理 bufferView、accessor 与压缩扩展的访问器。 */
    private reader!: GLTFAccessorReader;

    /** 与 glTF nodes 数组一一对应的解析节点。 */
    private nodes: ParsedNode[] = [];
    /** 输出给 Model.nodes 的节点列表，含实例节点与孤立网格节点。 */
    private sceneNodes: SceneNode[] = [];
    /** 当前选中的场景索引；没有场景时为 null。 */
    private selectedSceneIndex: number | null = null;
    /** 当前选中场景的名称。 */
    private selectedSceneName?: string;
    /** 当前场景的根节点索引列表。 */
    private sceneRoots: number[] = [];
    /** 从当前场景根节点按稳定前序遍历得到的可达节点索引。 */
    private reachableNodes: number[] = [];
    /** 供模型元数据使用的场景索引、名称与根节点摘要。 */
    private scenesSummary: Array<{
        /** 场景在 scenes 数组中的索引。 */
        index: number;
        /** 可选的场景名称。 */
        name?: string;
        /** 场景声明的根节点索引。 */
        nodes: number[];
    }> = [];

    /** 材质数组索引到唯一输出名称的映射。 */
    private materialNames: string[] = [];
    /** 以输出名称为键的材质字典。 */
    private materials: { [name: string]: Material } = {};
    /** 图像索引到加载及解码状态的缓存。 */
    private imageCache = new Map<number, ImageInfo>();
    /** 采样器索引到已校验采样器配置的缓存。 */
    private samplerCache = new Map<number, SamplerInfo>();
    /** 纹理索引到最终图像与采样器选择的缓存。 */
    private textureCache = new Map<number, TextureRecord>();
    /** 网格索引到 morph 与命名元数据的缓存。 */
    private meshMetaCache = new Map<number, MeshMeta>();
    /** 网格索引到可复用输出模板的缓存。 */
    private meshTemplateCache = new Map<number, MeshTemplate>();

    /** 与 glTF skins 数组一致的已解析蒙皮记录。 */
    private skins: ParsedSkin[] = [];
    /** 每个全局骨骼槽位对应的 glTF 节点索引。 */
    private globalJointNodeIndices: number[] = [];
    /** 节点到其首选全局骨骼槽位的映射。 */
    private jointNodeToGlobal = new Map<number, number>();
    /** 节点到其全部全局骨骼槽位的映射，用于区分不同逆绑定矩阵。 */
    private jointNodeToGlobals = new Map<number, number[]>();
    /** 与全局骨骼槽位对齐输出的关节信息。 */
    private globalJointInfos: JointInfo[] = [];
    /** 供 Model 挂接的骨架绑定姿态与动画片段集合。 */
    private skinningData?: SkinningData;
    /** 未被任何场景节点引用的网格所生成的合成节点对应索引。 */
    private orphanMeshIndices: number[] = [];
    /** 全模型允许输出的最大顶点数。 */
    private readonly maxTotalVertices: number;
    /** 全模型允许输出的最大三角面及点线元素数。 */
    private readonly maxTotalTriangles: number;
    /** 单个网格允许的 UV 通道上限。 */
    private readonly maxUVSets: number;
    /** 全模型输出属性数组的字节预算。 */
    private readonly maxTotalAttributeBytes: number;
    /** 单次 EXT_meshopt_compression bufferView 解码的字节上限。 */
    private readonly maxMeshoptDecodedBytes: number;
    /** 一次加载中累计的 meshopt 解码字节上限。 */
    private readonly maxTotalMeshoptDecodedBytes: number;
    /** 由 KHR_draco_mesh_compression 提供数据的 accessor 索引集合。 */
    private dracoAccessorIndices = new Set<number>();
    /** 按 Draco bufferView 与属性请求生成的解码几何缓存。 */
    private readonly dracoGeometryCache = new Map<string, DracoDecodedPrimitive>();
    /** 顶层 KHR_materials_variants 中声明的变体摘要。 */
    private variantsSummary: Array<{
        /** 变体在 variants 数组中的索引。 */
        index: number;
        /** 变体的非空唯一名称。 */
        name: string;
    }> = [];
    /** 根据加载选项选中的材质变体索引。 */
    private selectedVariantIndex: number | null = null;
    /** 根据加载选项选中的材质变体名称。 */
    private selectedVariantName?: string;
    /** 已实例化到输出模型中的累计顶点数。 */
    private outputVertexCount = 0;
    /** 已实例化到输出模型中的累计三角面及点线元素数。 */
    private outputTriangleCount = 0;
    /** 已实例化到输出模型中的累计属性字节数。 */
    private outputAttributeBytes = 0;
    /** glTF 网格索引到其输出实例数量的映射。 */
    private meshInstanceCounts = new Map<number, number>();
    /** 是否将支持的图像解码为 RGBA8 像素。 */
    private readonly decodeImages: boolean;
    /** 是否把像素解码推迟到 buildAsync 的异步阶段（仅在原生快路径可用时开启）。 */
    private deferImageDecode = false;
    /** 按首次引用顺序登记待解码图像，保证异步阶段的像素预算顺序与同步路径一致。 */
    private readonly deferredImageInfos: ImageInfo[] = [];
    /** 图像索引到引用它的纹理映射列表；异步解码完成后回填 decodedImage。 */
    private readonly textureMapsByImage = new Map<number, any[]>();
    /** 图像解码失败时是否立即中止加载。 */
    private readonly strictImageDecode: boolean;
    /** 单张图像允许解码的最大像素数。 */
    private readonly maxDecodedImagePixels: number;
    /** 本次加载累计允许解码的最大像素数。 */
    private readonly maxTotalDecodedImagePixels: number;
    /** 是否为缺少法线的三角图元生成法线。 */
    private readonly generateNormals: boolean;
    /** 生成法线时采用的平面或平滑模式。 */
    private readonly normalMode: "flat" | "smooth";
    /** 是否为缺少切线的三角图元生成切线。 */
    private readonly generateTangents: boolean;
    /** 当前已成功解码并计入预算的像素总数。 */
    private decodedImagePixels = 0;
    /** 非严格图像解码模式下收集的失败记录。 */
    private imageDecodeErrors: Array<{
        /** 解码失败的图像索引。 */
        imageIndex: number;
        /** 图像文件名或外部 URI。 */
        file: string;
        /** 解码时使用的 MIME 类型。 */
        mimeType?: string;
        /** 解码器给出的失败原因。 */
        message: string;
    }> = [];
    /** 本次加载中成功生成的网格法线数量。 */
    private generatedNormalsCount = 0;
    /** 本次加载中成功生成的网格切线数量。 */
    private generatedTangentsCount = 0;
    /** EXT_mesh_gpu_instancing 的宿主节点与输出实例索引汇总。 */
    private instancingGroups: Array<{
        /** 承载实例化扩展的原始节点索引。 */
        nodeIndex: number;
        /** 宿主节点的输出名称。 */
        nodeName: string;
        /** 宿主节点引用的 glTF 网格索引。 */
        gltfMeshIndex: number;
        /** 宿主节点引用的 glTF 蒙皮索引。 */
        gltfSkinIndex?: number;
        /** 扩展生成的实例总数。 */
        instanceCount: number;
        /** 每个实例对应的输出 SceneNode 索引。 */
        outputNodeIndices: number[];
        /** 每个实例对应的输出 Model.meshes 索引。 */
        outputMeshIndices: number[];
        /** 实例提供的 “_” 前缀自定义属性名称。 */
        customAttributes?: string[];
    }> = [];
    /** 顶层 KHR_xmp_json_ld 声明的 XMP 数据包副本。 */
    private xmpPackets: any[] = [];
    /** 各 glTF 对象引用 XMP 数据包的索引记录。 */
    private xmpReferences: Array<{
        /** glTF 集合的复数名称。 */
        collection: string;
        /** 对象在该集合数组中的索引。 */
        index: number;
        /** 引用的 XMP packets 数组索引。 */
        packet: number;
        /** 可选的 glTF 对象名称。 */
        name?: string;
    }> = [];
    /** “集合:索引” 键到 XMP packets 数组索引的查找表。 */
    private xmpPacketByKey = new Map<string, number>();
    /** 文档是否声明了顶层 KHR_xmp_json_ld 扩展。 */
    private hasXmpExtension = false;
    /** 供模型元数据输出的 animation pointer 通道摘要。 */
    private animationPointerSummary: Array<Record<string, any>> = [];
    /** 本次加载解析出的 animation pointer 通道总数。 */
    private animationPointerTotal = 0;

    /**
     * 创建一次 glTF/GLB 构建过程，并校验与读取资源上限选项。
     * @param decoded 已完成容器解码的 glTF 文档与 GLB 附件。
     * @param options 本次加载使用的调用选项。
     * @param prefetched 异步阶段按 URI 预取的资源字节映射。
     * @param loadName 可选的、来自主文件名的模型默认名称。
     */
    constructor(
        decoded: DecodedContainer,
        options: GLTFLoadOptions,
        prefetched: Map<string, Uint8Array>,
        loadName?: string
    ) {
        this.doc = decoded.doc as Record<string, any>;
        this.format = decoded.format;
        this.options = options;
        this.baseUrl = options.baseUrl;
        this.prefetched = prefetched;
        this.loadName = loadName;
        this.glbBin = decoded.binChunk;
        this.glbInfo = decoded.glbInfo;
        this.maxTotalVertices = readPositiveLimit(options.maxTotalVertices, 4_000_000, "options.maxTotalVertices");
        this.maxTotalTriangles = readPositiveLimit(options.maxTotalTriangles, 2_000_000, "options.maxTotalTriangles");
        this.maxUVSets = readPositiveLimit(options.maxUVSets, 8, "options.maxUVSets");
        this.maxTotalAttributeBytes = readPositiveLimit(options.maxTotalAttributeBytes, 256 * 1024 * 1024, "options.maxTotalAttributeBytes");
        this.maxMeshoptDecodedBytes = readPositiveLimit(options.maxMeshoptDecodedBytes, 256 * 1024 * 1024, "options.maxMeshoptDecodedBytes");
        this.maxTotalMeshoptDecodedBytes = readPositiveLimit(options.maxTotalMeshoptDecodedBytes, 512 * 1024 * 1024, "options.maxTotalMeshoptDecodedBytes");
        if (options.decodeImages !== undefined && typeof options.decodeImages !== "boolean") {
            fail("options.decodeImages", "必须是 boolean");
        }
        if (options.strictImageDecode !== undefined && typeof options.strictImageDecode !== "boolean") {
            fail("options.strictImageDecode", "必须是 boolean");
        }
        if (options.generateNormals !== undefined && typeof options.generateNormals !== "boolean") {
            fail("options.generateNormals", "必须是 boolean");
        }
        if (options.generateTangents !== undefined && typeof options.generateTangents !== "boolean") {
            fail("options.generateTangents", "必须是 boolean");
        }
        if (options.normalMode !== undefined && options.normalMode !== "flat" && options.normalMode !== "smooth") {
            fail("options.normalMode", `必须是 "flat" 或 "smooth"，实际 ${String(options.normalMode)}`);
        }
        this.decodeImages = options.decodeImages !== false;
        this.strictImageDecode = options.strictImageDecode === true;
        this.maxDecodedImagePixels = readPositiveLimit(options.maxDecodedImagePixels, 67_108_864, "options.maxDecodedImagePixels");
        this.maxTotalDecodedImagePixels = readPositiveLimit(options.maxTotalDecodedImagePixels, 134_217_728, "options.maxTotalDecodedImagePixels");
        this.generateNormals = options.generateNormals !== false;
        this.normalMode = options.normalMode ?? "flat";
        this.generateTangents = options.generateTangents === true;
    }

    /**
     * 顺序解析全部 glTF 内容并组装为可用的核心 Model。
     * @returns 解析完成的模型对象。
     */
    public build(): Model {
        this.header = validateHeader(this.doc);
        this.prepareBuffers();
        this.dracoAccessorIndices = collectDracoAccessorIndices(this.doc);
        this.reader = new GLTFAccessorReader(this.doc, this.buffers, this.header.extensionsRequired, {
            maxZeroBackedComponents: readPositiveLimit(this.options.maxZeroBackedAccessorComponents, 512 * 1024, "options.maxZeroBackedAccessorComponents"),
            externalAccessorIndices: this.dracoAccessorIndices,
            ignoreBufferViewForExternal: this.header.extensionsRequired.includes("KHR_draco_mesh_compression"),
            maxMeshoptDecodedBytes: this.maxMeshoptDecodedBytes,
            maxTotalMeshoptDecodedBytes: this.maxTotalMeshoptDecodedBytes
        });
        this.reader.validateAll();
        this.parseXmp();

        this.parseNodesAndScene();
        this.parseMaterials();
        this.parseMaterialVariantsInfo();
        this.buildSkeletons();

        const modelName = this.options.name
            ?? this.loadName
            ?? this.selectedSceneName
            ?? "GLTFModel";
        const model = createEmptyModel(modelName, this.format);
        model.materials = this.materials;
        model.materialLibraries = [];

        this.instantiateMeshes(model);
        this.buildAnimations(model);
        this.parseCameras(model);
        this.parseLights(model);
        this.attachMetadata(model);
        return model;
    }

    /**
     * 异步构建模型：在具备 createImageBitmap/OffscreenCanvas 的环境中使用原生图片解码快路径，
     * 不兼容环境（Node、缺少能力的 Worker 等）保持同步 JS 解码路径不变。
     * @param signal 可选中止信号；在异步解码批次之间检查。
     * @returns 异步构建完成的模型。
     */
    public async buildAsync(signal?: AbortSignal): Promise<Model> {
        const abort = (): never => {
            if (signal?.reason !== undefined) throw signal.reason;
            const error = new Error("GLTFLoader.load 已中止（AbortSignal）。");
            error.name = "AbortError";
            throw error;
        };
        if (signal?.aborted) abort();
        const environment = this.decodeImages ? getImageBitmapDecoderEnvironment() : undefined;
        if (!environment) return this.build();

        this.deferImageDecode = true;
        let model: Model;
        try {
            model = this.build();
        } finally {
            this.deferImageDecode = false;
        }
        if (this.deferredImageInfos.length > 0) {
            await this.decodeDeferredImages(environment, signal, abort);
            this.attachMetadata(model);
        }
        return model;
    }

    /**
     * 解码 build() 阶段延迟登记的图像：
     * - 原生支持的格式先做文件头预检与像素预算校验，再按有界并发调用 createImageBitmap；
     * - KTX2/SVG、文件头预检失败或原生解码失败的图像回退到同步 JS 解码器；
     * - 以首次引用顺序提交结果，像素累计上限语义与同步路径一致。
     * @param environment 已检测到的原生解码环境。
     * @param signal 可选中止信号。
     * @param abort 已中止时抛出错误的回调。
     */
    private async decodeDeferredImages(
        environment: ImageBitmapDecoderEnvironment,
        signal: AbortSignal | undefined,
        abort: () => never
    ): Promise<void> {
        if (signal?.aborted) abort();
        /** 原生路径队列项。 */
        interface NativeImageTask {
            /** 队列项类型。 */
            kind: "native";
            /** 待写回状态的图像记录。 */
            info: ImageInfo;
            /** 原始图像字节。 */
            bytes: Uint8Array;
            /** 文件头预检结果。 */
            inspected: InspectedBitmapImage;
            /** 像素总数。 */
            pixels: number;
        }
        /** 同步回退队列项。 */
        interface FallbackImageTask {
            /** 队列项类型。 */
            kind: "fallback";
            /** 待同步解码的图像记录。 */
            info: ImageInfo;
        }
        const queue: Array<NativeImageTask | FallbackImageTask> = [];
        for (const info of this.deferredImageInfos) {
            const bytes = info.embeddedContent ?? info.externalContent;
            if (!bytes) {
                info.decodeDeferred = false;
                continue;
            }
            let inspected: InspectedBitmapImage | undefined;
            try {
                inspected = inspectImageForBitmapDecode(bytes, info.mimeType);
            } catch {
                // 文件头损坏/不支持的文件头交给同步解码器生成原有错误与记录语义。
                inspected = undefined;
            }
            if (!inspected) {
                queue.push({ kind: "fallback", info });
                continue;
            }
            if (inspected.pixels > this.maxDecodedImagePixels) {
                fail(
                    `image[${info.index}]`,
                    `${inspected.mimeType} 解码失败: 像素数 ${inspected.pixels} 超过上限 ${this.maxDecodedImagePixels}（像素预算超限；可通过 options.maxDecodedImagePixels / options.maxTotalDecodedImagePixels 调整）`
                );
            }
            queue.push({ kind: "native", info, bytes, inspected, pixels: inspected.pixels });
        }

        /** 同时在途的原生位图解码数量上限，避免一次性放大过多像素缓冲。 */
        const maxConcurrent = 4;
        let cursor = 0;
        while (cursor < queue.length) {
            if (signal?.aborted) abort();
            const batch: NativeImageTask[] = [];
            while (batch.length < maxConcurrent && cursor < queue.length) {
                const item = queue[cursor];
                if (item.kind === "fallback") {
                    if (batch.length > 0) break;
                    cursor++;
                    item.info.decodeDeferred = false;
                    this.decodeImageInfoSync(item.info);
                    this.syncDecodedImageToTextureMaps(item.info);
                    continue;
                }
                let reserved = 0;
                for (const running of batch) reserved += running.pixels;
                const remainingTotal = this.maxTotalDecodedImagePixels - this.decodedImagePixels - reserved;
                if (item.pixels > remainingTotal) {
                    if (batch.length > 0) break;
                    fail(
                        `image[${item.info.index}]`,
                        `图像解码像素累计 ${this.decodedImagePixels + item.pixels} 超过上限 ${this.maxTotalDecodedImagePixels}（可通过 options.maxTotalDecodedImagePixels 调整）`
                    );
                }
                cursor++;
                batch.push(item);
            }
            if (batch.length === 0) continue;

            const outcomes = await Promise.all(batch.map(async task => {
                try {
                    const decoded = await decodeImageWithImageBitmap(task.bytes, task.inspected, environment, {
                        maxPixels: this.maxDecodedImagePixels,
                        signal
                    });
                    return { ok: true as const, decoded };
                } catch (error) {
                    if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
                    return { ok: false as const };
                }
            }));
            if (signal?.aborted) abort();

            for (let i = 0; i < batch.length; i++) {
                const task = batch[i];
                const outcome = outcomes[i];
                task.info.decodeDeferred = false;
                if (outcome.ok) {
                    const pixels = outcome.decoded.width * outcome.decoded.height;
                    if (this.decodedImagePixels + pixels > this.maxTotalDecodedImagePixels) {
                        fail(
                            `image[${task.info.index}]`,
                            `图像解码像素累计 ${this.decodedImagePixels + pixels} 超过上限 ${this.maxTotalDecodedImagePixels}（可通过 options.maxTotalDecodedImagePixels 调整）`
                        );
                    }
                    this.decodedImagePixels += pixels;
                    task.info.decoded = outcome.decoded;
                    if (outcome.decoded.ktx2) task.info.ktx2Metadata = outcome.decoded.ktx2;
                    if (task.info.mimeType === undefined) task.info.mimeType = outcome.decoded.mimeType;
                } else {
                    // 单个图像在浏览器中不支持/解码失败时回退 JS，保持与同步路径一致的结果与错误记录。
                    this.decodeImageInfoSync(task.info);
                }
                this.syncDecodedImageToTextureMaps(task.info);
            }
        }
        for (const info of this.deferredImageInfos) {
            if (info.decodeDeferred) {
                info.decodeDeferred = false;
                this.decodeImageInfoSync(info);
            }
            this.syncDecodedImageToTextureMaps(info);
        }
    }

    // ---------------------------------------------------------------------
    // 缓冲区与外部资源
    // ---------------------------------------------------------------------

    /**
     * 读取外部资源原始字节，优先命中异步阶段按 URI 预取的缓存。
     * @param uri glTF 中声明的相对或绝对资源 URI。
     * @param context 发起请求的 buffer 或 image 定位信息。
     * @returns 作为 Uint8Array 返回的资源内容。
     */
    private loadBytes(uri: string, context: string): Uint8Array {
        const cached = this.prefetched.get(uri);
        if (cached) return cached;
        try {
            const data = requireResourceSync(uri, this.options, this.baseUrl, true);
            return resourceToUint8Array(data);
        } catch (error) {
            throw new Error(
                `GLTFLoader: 无法加载外部资源（${context}）"${uri}": ${error instanceof Error ? error.message : String(error)}`,
                { cause: error }
            );
        }
    }

    /**
     * 解析所有 buffer，支持 data URI、外部资源、GLB BIN chunk 与 meshopt 占位缓冲。
     * @returns 无返回值，结果写入 this.buffers。
     */
    private prepareBuffers(): void {
        const rawBuffers = Array.isArray(this.doc.buffers) ? this.doc.buffers : [];
        const meshoptCompressedBuffers = new Set<number>();
        const meshoptFallbackBuffers = new Set<number>();
        const rawViews = Array.isArray(this.doc.bufferViews) ? this.doc.bufferViews : [];
        for (const rawView of rawViews) {
            if (!isRecord(rawView) || !isRecord(rawView.extensions)) continue;
            const ext = rawView.extensions.EXT_meshopt_compression;
            if (!isRecord(ext)) continue;
            if (isSafeInt(ext.buffer) && ext.buffer >= 0) meshoptCompressedBuffers.add(ext.buffer);
            if (isSafeInt(rawView.buffer) && rawView.buffer >= 0) meshoptFallbackBuffers.add(rawView.buffer);
        }
        this.buffers = new Array<Uint8Array>(rawBuffers.length);
        for (let i = 0; i < rawBuffers.length; i++) {
            const ctx = `buffer[${i}]`;
            const raw = rawBuffers[i];
            if (!isRecord(raw)) fail(ctx, "必须是对象");
            const byteLength = readPositiveInt(raw.byteLength, `${ctx}.byteLength`);
            if (raw.uri !== undefined) {
                if (typeof raw.uri !== "string" || raw.uri.length === 0) {
                    fail(`${ctx}.uri`, "必须是非空字符串");
                }
                const bytes = this.loadBytes(raw.uri, `${ctx} "${raw.uri}"`);
                if (bytes.byteLength < byteLength) {
                    fail(ctx, `声明 byteLength=${byteLength}，但资源仅 ${bytes.byteLength} 字节（数据被截断）`);
                }
                this.buffers[i] = bytes.subarray(0, byteLength);
            } else if (this.format === "glb" && i === 0 && this.glbBin) {
                if (byteLength > this.glbBin.byteLength) {
                    fail(ctx, `声明 byteLength=${byteLength}，但 GLB BIN chunk 仅 ${this.glbBin.byteLength} 字节（数据被截断）`);
                }
                if (this.glbBin.byteLength - byteLength > 3) {
                    fail(ctx, `GLB BIN chunk 长度 ${this.glbBin.byteLength} 超出 buffer.byteLength=${byteLength} 超过 3 字节对齐填充`);
                }
                this.buffers[i] = this.glbBin.subarray(0, byteLength);
            } else if (this.format === "glb" && i === 0) {
                fail(ctx, "GLB 中 buffer[0] 缺少 uri 且没有 BIN chunk");
            } else {
                // EXT_meshopt_compression 允许“无 URI 的占位 fallback buffer”：压缩数据位于其他 buffer，
                // 解码时不需要这张未压缩表；仅分配空占位视图，避免按声明 byteLength 放大内存。
                const ext = isRecord(raw.extensions) && isRecord(raw.extensions.EXT_meshopt_compression)
                    ? raw.extensions.EXT_meshopt_compression
                    : undefined;
                const isFallbackPlaceholder = (ext && ext.fallback === true) ||
                    meshoptFallbackBuffers.has(i);
                if (isFallbackPlaceholder && meshoptCompressedBuffers.size > 0) {
                    this.buffers[i] = new Uint8Array(0);
                } else {
                    fail(`${ctx}.uri`, "缺少 uri（非 GLB BIN buffer 必须提供外部资源或 data URI）");
                }
            }
        }
    }

    // ---------------------------------------------------------------------
    // 图像、采样器、纹理与材质
    // ---------------------------------------------------------------------

    // ---------------------------------------------------------------------
    // KHR_xmp_json_ld 元数据
    // ---------------------------------------------------------------------

    /** 解析顶层 KHR_xmp_json_ld.packets 及 asset/scene/node/mesh/material/image/animation 引用。 */
    private parseXmp(): void {
        this.xmpPackets = [];
        this.xmpReferences = [];
        this.xmpPacketByKey = new Map<string, number>();
        this.hasXmpExtension = false;
        if (this.doc.extensions !== undefined && !isRecord(this.doc.extensions)) {
            fail("extensions", "必须是对象");
        }
        const rawTop = isRecord(this.doc.extensions) ? this.doc.extensions.KHR_xmp_json_ld : undefined;
        if (rawTop === undefined) {
            if (this.header.extensionsRequired.includes("KHR_xmp_json_ld")) {
                fail("extensions.KHR_xmp_json_ld", "已在 extensionsRequired 中声明，但顶层缺少扩展定义");
            }
            return;
        }
        this.hasXmpExtension = true;
        if (!isRecord(rawTop)) fail("extensions.KHR_xmp_json_ld", "必须是对象");
        const packets = rawTop.packets === undefined ? [] : rawTop.packets;
        if (!Array.isArray(packets)) fail("extensions.KHR_xmp_json_ld.packets", "必须是数组");
        const clones: any[] = [];
        for (let i = 0; i < packets.length; i++) {
            if (!isRecord(packets[i])) fail(`extensions.KHR_xmp_json_ld.packets[${i}]`, "必须是对象");
            clones.push(clonePlainData(packets[i]));
        }
        this.xmpPackets = clones;

        const recordRef =
            /**
             * 记录单个 glTF 对象对 XMP 数据包的引用，并校验 packet 索引范围。
             * @param collection 该对象所属集合名称。
             * @param index 对象在对应集合数组中的索引。
             * @param obj 带有可选 KHR_xmp_json_ld 扩展的原始对象。
             * @param ctx 当前对象的字段定位路径。
             * @returns 无返回值，引用记录写入构建器状态。
             */
            (collection: string, index: number, obj: Record<string, any>, ctx: string): void => {
            if (!isRecord(obj.extensions) || obj.extensions.KHR_xmp_json_ld === undefined) return;
            const ext = obj.extensions.KHR_xmp_json_ld;
            const ectx = `${ctx}.extensions.KHR_xmp_json_ld`;
            if (!isRecord(ext)) fail(ectx, "必须是对象");
            if (!isSafeInt(ext.packet) || ext.packet < 0 || ext.packet >= clones.length) {
                fail(`${ectx}.packet`, `packet 索引 ${String(ext.packet)} 越界（packets 共 ${clones.length} 项）`);
            }
            this.xmpPacketByKey.set(`${collection}:${index}`, ext.packet);
            this.xmpReferences.push({
                collection,
                index,
                packet: ext.packet,
                ...(typeof obj.name === "string" ? { name: obj.name } : {})
            });
        };
        if (isRecord(this.doc.asset)) recordRef("asset", 0, this.doc.asset, "asset");
        const collections: Array<[string, string, unknown]> = [
            ["scene", "scenes", this.doc.scenes],
            ["node", "nodes", this.doc.nodes],
            ["mesh", "meshes", this.doc.meshes],
            ["material", "materials", this.doc.materials],
            ["image", "images", this.doc.images],
            ["animation", "animations", this.doc.animations]
        ];
        for (const [singular, plural, value] of collections) {
            if (!Array.isArray(value)) continue;
            for (let i = 0; i < value.length; i++) {
                if (isRecord(value[i])) recordRef(plural, i, value[i], `${singular}[${i}]`);
            }
        }
    }

    /**
     * 按“集合:索引”键读取对应 XMP 数据包的副本。
     * @param key 由集合名和对象索引组成的查找键。
     * @returns 数据包索引与副本；没有关联时返回 undefined。
     */
    private getXmpPacket(key: string): {
        /** 在顶层 XMP packets 数组中的索引。 */
        index: number;
        /** 深拷贝后的 XMP 数据包内容。 */
        packet: any;
    } | undefined {
        const idx = this.xmpPacketByKey.get(key);
        if (idx === undefined) return undefined;
        return { index: idx, packet: clonePlainData(this.xmpPackets[idx]) };
    }

    // ---------------------------------------------------------------------
    // 图像、采样器、纹理与材质
    // ---------------------------------------------------------------------

    /**
     * 按 options.decodeImages 解码图像为 RGBA8；非严格模式下记录错误而不中断。
     * @param info 待处理并写回解码状态、错误或 KTX2 元数据的图像记录。
     */
    private decodeImageInfo(info: ImageInfo): void {
        const bytes = info.embeddedContent ?? info.externalContent;
        const mime = info.mimeType?.toLowerCase();
        if (mime === "image/svg+xml") {
            info.decodeSkipped = true;
            return;
        }
        if (!bytes) return;
        if (mime === "image/ktx2" || sniffImageMime(bytes) === "image/ktx2") {
            try {
                info.ktx2Metadata = parseKtx2Metadata(bytes);
            } catch (error) {
                if (!this.decodeImages) return; // 关闭像素解码时，容器元数据解析失败不视为错误。
            }
        }
        if (!this.decodeImages) return;
        if (this.deferImageDecode) {
            info.decodeDeferred = true;
            this.deferredImageInfos.push(info);
            return;
        }
        this.decodeImageInfoSync(info);
    }

    /**
     * 使用同步 JS 解码器处理图像像素：非严格模式下记录错误而不中断，像素预算超限始终抛错。
     * @param info 待读取内容并写回解码状态、错误或 KTX2 元数据的图像记录。
     */
    private decodeImageInfoSync(info: ImageInfo): void {
        const bytes = info.embeddedContent ?? info.externalContent;
        if (!bytes) return;
        try {
            const remaining = this.maxTotalDecodedImagePixels - this.decodedImagePixels;
            if (remaining <= 0) {
                fail(`image[${info.index}]`, `图像解码像素累计已达上限 ${this.maxTotalDecodedImagePixels}（可通过 options.maxTotalDecodedImagePixels 调整）`);
            }
            const decoded = decodeImageToRgba(bytes, info.mimeType, {
                maxPixels: Math.min(this.maxDecodedImagePixels, remaining)
            });
            if (!decoded) {
                info.decodeSkipped = true;
                return;
            }
            const pixels = decoded.width * decoded.height;
            if (this.decodedImagePixels + pixels > this.maxTotalDecodedImagePixels) {
                fail(`image[${info.index}]`, `图像解码像素累计 ${this.decodedImagePixels + pixels} 超过上限 ${this.maxTotalDecodedImagePixels}（可通过 options.maxTotalDecodedImagePixels 调整）`);
            }
            this.decodedImagePixels += pixels;
            info.decoded = decoded;
            if (decoded.ktx2) info.ktx2Metadata = decoded.ktx2;
            if (info.mimeType === undefined) info.mimeType = decoded.mimeType;
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (this.strictImageDecode) {
                fail(`image[${info.index}]`, `图像解码失败（strictImageDecode=true）: ${message}`);
            }
            if (message.includes("超过上限")) {
                fail(`image[${info.index}]`, `${message}（像素预算超限；可通过 options.maxDecodedImagePixels / options.maxTotalDecodedImagePixels 调整）`);
            }
            info.decodeError = message;
            this.imageDecodeErrors.push({
                imageIndex: info.index,
                file: info.file,
                ...(info.mimeType !== undefined ? { mimeType: info.mimeType } : {}),
                message
            });
        }
    }

    /**
     * 把图像最新解码结果同步到引用它的全部 TextureMap，供延迟解码路径在构建完成后回填。
     * @param info 已更新 decoded/ktx2Metadata/decodeError/decodeSkipped 的图像记录。
     */
    private syncDecodedImageToTextureMaps(info: ImageInfo): void {
        const maps = this.textureMapsByImage.get(info.index);
        if (!maps || maps.length === 0) return;
        for (const anyMap of maps) {
            if (info.decoded !== undefined) {
                anyMap.decodedImage = info.decoded;
                anyMap.imageData = info.decoded;
                if (info.decoded.ktx2 !== undefined) anyMap.ktx2 = info.decoded.ktx2;
            } else if (info.ktx2Metadata !== undefined) {
                anyMap.ktx2 = info.ktx2Metadata;
            }
            if (info.decodeError !== undefined) anyMap.decodeError = info.decodeError;
            if (info.decodeSkipped) anyMap.imageDecodeSkipped = true;
        }
    }

    /**
     * 读取并缓存单个 glTF 图像，按需要从 bufferView、data URI 或外部 URI 获取字节。
     * @param index 图像在 images 数组中的索引。
     * @param context 引用该图像的字段定位路径。
     * @returns 包含内容、MIME 类型与解码状态的图像记录。
     */
    private getImage(index: number, context: string): ImageInfo {
        const rawImages = Array.isArray(this.doc.images) ? this.doc.images : [];
        readIndex(index, rawImages.length, `${context}.index`);
        const cached = this.imageCache.get(index);
        if (cached) return cached;
        const ctx = `image[${index}]`;
        const raw = rawImages[index];
        if (!isRecord(raw)) fail(ctx, "必须是对象");
        const hasUri = raw.uri !== undefined;
        const hasView = raw.bufferView !== undefined;
        if (hasUri && hasView) fail(ctx, "不能同时定义 uri 与 bufferView");
        if (!hasUri && !hasView) fail(ctx, "必须定义 uri 或 bufferView 之一");
        const name = readOptionalString(raw.name, `${ctx}.name`);
        const declaredMime = readOptionalString(raw.mimeType, `${ctx}.mimeType`);
        if (declaredMime !== undefined && declaredMime.trim().length === 0) {
            fail(`${ctx}.mimeType`, "必须是非空 MIME 类型");
        }
        if (declaredMime !== undefined && !SUPPORTED_IMAGE_MIMES.has(declaredMime.toLowerCase())) {
            fail(`${ctx}.mimeType`, `不支持的图像 MIME "${declaredMime}"（支持 PNG/JPEG/WebP/KTX2/GIF/BMP/SVG）`);
        }

        let info: ImageInfo;
        if (hasView) {
            const viewIndex = readIndex(raw.bufferView, Array.isArray(this.doc.bufferViews) ? this.doc.bufferViews.length : 0, `${ctx}.bufferView`);
            if (!declaredMime) fail(`${ctx}.mimeType`, "使用 bufferView 的 image 必须声明非空 mimeType");
            // 保留独立副本：图像字节会随输出材质长期存活；直接引用 GLB buffer 子视图会让小纹理钉住整个大 buffer。
            const bytes = this.reader.getBufferViewBytes(viewIndex).slice();
            info = {
                index,
                file: makeEmbeddedFileName(name, index, declaredMime),
                embeddedContent: bytes,
                mimeType: declaredMime,
                name
            };
        } else {
            if (typeof raw.uri !== "string" || raw.uri.length === 0) {
                fail(`${ctx}.uri`, "必须是非空字符串");
            }
            const uri = raw.uri as string;
            if (isDataUri(uri)) {
                let decoded: ReturnType<typeof decodeDataUri>;
                try {
                    decoded = decodeDataUri(uri);
                } catch (error) {
                    throw new Error(`GLTFLoader: ${ctx} data URI 解码失败: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
                }
                const mime = declaredMime ?? decoded.mediaType;
                if (mime && !SUPPORTED_IMAGE_MIMES.has(mime.toLowerCase())) {
                    fail(`${ctx} data URI`, `不支持的图像 MIME "${mime}"（支持 PNG/JPEG/WebP/KTX2/GIF/BMP/SVG）`);
                }
                info = {
                    index,
                    file: makeEmbeddedFileName(name, index, mime),
                    embeddedContent: decoded.data,
                    mimeType: mime,
                    name
                };
            } else {
                const bytes = this.loadBytes(uri, `image[${index}] "${uri}"`);
                const mime = declaredMime ?? inferMimeFromUri(uri);
                info = {
                    index,
                    file: uri,
                    externalContent: bytes,
                    mimeType: mime,
                    name,
                    resolvedUri: resolveResourceUrl(this.baseUrl, uri)
                };
            }
        }
        this.decodeImageInfo(info);
        this.imageCache.set(index, info);
        return info;
    }

    /**
     * 读取并缓存纹理采样器；未指定索引时返回 glTF 默认的重复采样配置。
     * @param index 可选的采样器索引。
     * @param context 引用该采样器的字段定位路径。
     * @returns 合并默认值后的采样器设置。
     */
    private getSampler(index: number | undefined, context: string): SamplerInfo {
        if (index === undefined) {
            return { wrapS: 10497, wrapT: 10497 };
        }
        const rawSamplers = Array.isArray(this.doc.samplers) ? this.doc.samplers : [];
        readIndex(index, rawSamplers.length, `${context}.sampler`);
        const cached = this.samplerCache.get(index);
        if (cached) return cached;
        const ctx = `sampler[${index}]`;
        const raw = rawSamplers[index];
        if (!isRecord(raw)) fail(ctx, "必须是对象");
        const wrapS = raw.wrapS === undefined ? 10497 : raw.wrapS;
        const wrapT = raw.wrapT === undefined ? 10497 : raw.wrapT;
        if (!WRAP_CODES.has(wrapS as number)) fail(`${ctx}.wrapS`, `非法值 ${String(raw.wrapS)}`);
        if (!WRAP_CODES.has(wrapT as number)) fail(`${ctx}.wrapT`, `非法值 ${String(raw.wrapT)}`);
        let minFilter: number | undefined;
        if (raw.minFilter !== undefined) {
            if (!MIN_FILTERS.has(raw.minFilter as number)) fail(`${ctx}.minFilter`, `非法值 ${String(raw.minFilter)}`);
            minFilter = raw.minFilter as number;
        }
        let magFilter: number | undefined;
        if (raw.magFilter !== undefined) {
            if (!MAG_FILTERS.has(raw.magFilter as number)) fail(`${ctx}.magFilter`, `非法值 ${String(raw.magFilter)}`);
            magFilter = raw.magFilter as number;
        }
        const sampler: SamplerInfo = {
            index,
            wrapS: wrapS as number,
            wrapT: wrapT as number,
            minFilter,
            magFilter
        };
        this.samplerCache.set(index, sampler);
        return sampler;
    }

    /**
     * 读取并缓存纹理，依照必需扩展优先级选择核心、KTX2 或 WebP 图像源。
     * @param index 纹理在 textures 数组中的索引。
     * @param context 引用该纹理的字段定位路径。
     * @returns 已解析来源扩展、图像和采样器的纹理记录。
     */
    private getTexture(index: number, context: string): TextureRecord {
        const rawTextures = Array.isArray(this.doc.textures) ? this.doc.textures : [];
        readIndex(index, rawTextures.length, `${context}.index`);
        const cached = this.textureCache.get(index);
        if (cached) return cached;
        const ctx = `texture[${index}]`;
        const raw = rawTextures[index];
        if (!isRecord(raw)) fail(ctx, "必须是对象");
        if (raw.extensions !== undefined && !isRecord(raw.extensions)) fail(`${ctx}.extensions`, "必须是对象");
        const rawImages = Array.isArray(this.doc.images) ? this.doc.images : [];
        let coreSource: number | undefined;
        let basisuSource: number | undefined;
        let webpSource: number | undefined;
        if (raw.source !== undefined) {
            coreSource = readIndex(raw.source, rawImages.length, `${ctx}.source`);
        }
        const rawExtensions = isRecord(raw.extensions) ? raw.extensions : undefined;
        if (rawExtensions && rawExtensions.KHR_texture_basisu !== undefined) {
            const ext = rawExtensions.KHR_texture_basisu;
            if (!isRecord(ext)) fail(`${ctx}.extensions.KHR_texture_basisu`, "必须是对象");
            basisuSource = readIndex(ext.source, rawImages.length, `${ctx}.extensions.KHR_texture_basisu.source`);
        }
        if (rawExtensions && rawExtensions.EXT_texture_webp !== undefined) {
            const ext = rawExtensions.EXT_texture_webp;
            if (!isRecord(ext)) fail(`${ctx}.extensions.EXT_texture_webp`, "必须是对象");
            webpSource = readIndex(ext.source, rawImages.length, `${ctx}.extensions.EXT_texture_webp.source`);
        }
        const basisuRequired = this.header.extensionsRequired.includes("KHR_texture_basisu");
        const webpRequired = this.header.extensionsRequired.includes("EXT_texture_webp");
        let imageIndex: number;
        let sourceExtension: TextureRecord["sourceExtension"];
        if (basisuRequired) {
            if (basisuSource === undefined) {
                fail(ctx, "KHR_texture_basisu 已在 extensionsRequired 中声明，但 texture 缺少 extensions.KHR_texture_basisu.source");
            }
            imageIndex = basisuSource;
            sourceExtension = "KHR_texture_basisu";
        } else if (webpRequired) {
            if (webpSource === undefined) {
                fail(ctx, "EXT_texture_webp 已在 extensionsRequired 中声明，但 texture 缺少 extensions.EXT_texture_webp.source");
            }
            imageIndex = webpSource;
            sourceExtension = "EXT_texture_webp";
        } else if (coreSource !== undefined) {
            imageIndex = coreSource;
            sourceExtension = "core";
        } else if (basisuSource !== undefined) {
            imageIndex = basisuSource;
            sourceExtension = "KHR_texture_basisu";
        } else if (webpSource !== undefined) {
            imageIndex = webpSource;
            sourceExtension = "EXT_texture_webp";
        } else {
            fail(ctx, "缺少 source（无法确定图像）");
        }
        const rawSamplers = Array.isArray(this.doc.samplers) ? this.doc.samplers : [];
        const samplerIndex = raw.sampler === undefined
            ? undefined
            : readIndex(raw.sampler, rawSamplers.length, `${ctx}.sampler`);
        const record: TextureRecord = {
            index,
            imageIndex,
            samplerIndex,
            name: readOptionalString(raw.name, `${ctx}.name`),
            extensions: rawExtensions ? { ...rawExtensions } : undefined,
            sourceExtension
        };
        this.textureCache.set(index, record);
        return record;
    }

    /**
     * 将 glTF textureInfo 转换为输出 TextureMap，并附加采样器、扩展变换及图像元数据。
     * @param textureInfo 原始的纹理引用对象。
     * @param usage 该贴图使用 sRGB 还是线性颜色空间。
     * @param context 当前贴图字段的定位路径。
     * @param extra 可选的贴图缩放或遮蔽强度覆盖值。
     * @returns 可用于材质绑定的 TextureMap。
     */
    private createTextureMap(
        textureInfo: unknown,
        usage: "srgb" | "linear",
        context: string,
        extra: {
            /** 可选的法线贴图缩放系数覆盖值。 */
            scale?: number;
            /** 可选的遮蔽贴图强度覆盖值。 */
            strength?: number;
        } = {}
    ): TextureMap {
        if (!isRecord(textureInfo)) fail(context, "必须是 textureInfo 对象");
        const infoCtx = `${context}.textureInfo`;
        const textureIndex = readIndex(textureInfo.index, Array.isArray(this.doc.textures) ? this.doc.textures.length : 0, `${infoCtx}.index`);
        let texCoord = textureInfo.texCoord === undefined ? 0 : readNonNegativeInt(textureInfo.texCoord, `${infoCtx}.texCoord`);
        const texture = this.getTexture(textureIndex, infoCtx);
        const image = this.getImage(texture.imageIndex, `texture[${textureIndex}]`);
        const sampler = this.getSampler(texture.samplerIndex, `texture[${textureIndex}]`);
        if (texture.sourceExtension === "KHR_texture_basisu" &&
            image.mimeType !== undefined && image.mimeType.toLowerCase() !== "image/ktx2") {
            fail(`texture[${textureIndex}]`, `KHR_texture_basisu 需要 image/ktx2 图像，实际 mimeType="${image.mimeType}"`);
        }
        if (texture.sourceExtension === "EXT_texture_webp" &&
            image.mimeType !== undefined && image.mimeType.toLowerCase() !== "image/webp") {
            fail(`texture[${textureIndex}]`, `EXT_texture_webp 需要 image/webp 图像，实际 mimeType="${image.mimeType}"`);
        }

        let scale: number | undefined = extra.scale;
        if (textureInfo.scale !== undefined && extra.scale === undefined) scale = readFiniteNumber(textureInfo.scale, `${infoCtx}.scale`);
        let strength: number | undefined = extra.strength;
        if (textureInfo.strength !== undefined && extra.strength === undefined) strength = readFiniteNumber(textureInfo.strength, `${infoCtx}.strength`);

        const map: TextureMap = { file: image.file };
        if (image.embeddedContent !== undefined) map.embeddedContent = image.embeddedContent;
        map.uvSet = `TEXCOORD_${texCoord}`;
        map.wrapModeU = WRAP_MODES[sampler.wrapS];
        map.wrapModeV = WRAP_MODES[sampler.wrapT];

        const options: NonNullable<TextureMap["options"]> = {
            colorspace: usage === "srgb" ? "srgb" : "linear"
        };
        (options as any).wrapS = sampler.wrapS;
        (options as any).wrapT = sampler.wrapT;
        if (sampler.minFilter !== undefined) (options as any).minFilter = sampler.minFilter;
        if (sampler.magFilter !== undefined) (options as any).magFilter = sampler.magFilter;
        map.options = options;

        const anyMap = map as any;
        anyMap.wrapS = sampler.wrapS;
        anyMap.wrapT = sampler.wrapT;
        if (sampler.minFilter !== undefined) anyMap.minFilter = sampler.minFilter;
        if (sampler.magFilter !== undefined) anyMap.magFilter = sampler.magFilter;
        if (sampler.index !== undefined) anyMap.samplerIndex = sampler.index;
        anyMap.sampler = {
            wrapS: sampler.wrapS,
            wrapT: sampler.wrapT,
            ...(sampler.minFilter !== undefined ? { minFilter: sampler.minFilter } : {}),
            ...(sampler.magFilter !== undefined ? { magFilter: sampler.magFilter } : {})
        };
        anyMap.textureIndex = texture.index;
        anyMap.imageIndex = image.index;
        anyMap.textureSource = texture.sourceExtension;
        anyMap.texCoord = texCoord;
        if (texture.name !== undefined) anyMap.textureName = texture.name;
        if (image.name !== undefined) anyMap.imageName = image.name;
        if (image.mimeType !== undefined) anyMap.mimeType = image.mimeType;
        if (image.externalContent !== undefined) anyMap.externalContent = image.externalContent;
        if (image.resolvedUri !== undefined) anyMap.resolvedUri = image.resolvedUri;
        if (texture.extensions !== undefined) anyMap.textureExtensions = texture.extensions;
        if (scale !== undefined) anyMap.scale = scale;
        if (strength !== undefined) anyMap.strength = strength;
        if (isRecord(textureInfo.extensions)) {
            anyMap.extensions = { ...textureInfo.extensions };
            const transform = textureInfo.extensions.KHR_texture_transform;
            if (transform !== undefined) {
                if (!isRecord(transform)) fail(`${infoCtx}.extensions.KHR_texture_transform`, "必须是对象");
                const offset = transform.offset === undefined ? [0, 0] : readNumberArray(transform.offset, `${infoCtx}.extensions.KHR_texture_transform.offset`, 2);
                const tScale = transform.scale === undefined ? [1, 1] : readNumberArray(transform.scale, `${infoCtx}.extensions.KHR_texture_transform.scale`, 2);
                const rotation = transform.rotation === undefined ? 0 : readFiniteNumber(transform.rotation, `${infoCtx}.extensions.KHR_texture_transform.rotation`);
                if (transform.texCoord !== undefined) {
                    texCoord = readNonNegativeInt(transform.texCoord, `${infoCtx}.extensions.KHR_texture_transform.texCoord`);
                    map.uvSet = `TEXCOORD_${texCoord}`;
                    anyMap.texCoord = texCoord;
                }
                anyMap.transform = {
                    offset: offset.slice(),
                    scale: tScale.slice(),
                    rotation,
                    ...(transform.texCoord !== undefined ? { texCoord } : {})
                };
                map.translation = [offset[0], offset[1]];
                map.scaling = [tScale[0], tScale[1]];
                map.rotation = [0, 0, rotation];
            }
        }
        // 解码后的图像像素（decodeImages 且成功）与 KTX2 元数据；decodedImage 与 imageData 指向同一对象。
        if (image.decoded !== undefined) {
            anyMap.decodedImage = image.decoded;
            anyMap.imageData = image.decoded;
            if (image.decoded.ktx2 !== undefined) anyMap.ktx2 = image.decoded.ktx2;
        } else if (image.ktx2Metadata !== undefined) {
            anyMap.ktx2 = image.ktx2Metadata;
        }
        if (image.decodeError !== undefined) anyMap.decodeError = image.decodeError;
        if (image.decodeSkipped) anyMap.imageDecodeSkipped = true;
        const imageXmp = this.getXmpPacket(`images:${image.index}`);
        if (imageXmp) {
            anyMap.xmpPacketIndex = imageXmp.index;
            anyMap.xmp = imageXmp.packet;
        }
        let imageMaps = this.textureMapsByImage.get(image.index);
        if (!imageMaps) {
            imageMaps = [];
            this.textureMapsByImage.set(image.index, imageMaps);
        }
        imageMaps.push(anyMap);
        return map;
    }

    /**
     * 解析全部材质及其 PBR 贴图，应用材质扩展和 XMP 引用，并生成唯一材质名。
     * @returns 无返回值，结果写入 this.materials 与 this.materialNames。
     */
    private parseMaterials(): void {
        const rawMaterials = Array.isArray(this.doc.materials) ? this.doc.materials : [];
        const rawSamplers = Array.isArray(this.doc.samplers) ? this.doc.samplers : [];
        for (let i = 0; i < rawSamplers.length; i++) this.getSampler(i, `sampler[${i}]`);

        const usedNames = new Set<string>();
        this.materials = {};
        this.materialNames = new Array<string>(rawMaterials.length);
        for (let i = 0; i < rawMaterials.length; i++) {
            const ctx = `material[${i}]`;
            const raw = rawMaterials[i];
            if (!isRecord(raw)) fail(ctx, "必须是对象");
            const rawName = readOptionalString(raw.name, `${ctx}.name`);
            const name = uniqueName(rawName && rawName.length > 0 ? rawName : `Material_${i}`, usedNames);
            this.materialNames[i] = name;

            const pbrRaw = raw.pbrMetallicRoughness === undefined ? {} : raw.pbrMetallicRoughness;
            if (!isRecord(pbrRaw)) fail(`${ctx}.pbrMetallicRoughness`, "必须是对象");
            const baseColorFactor = pbrRaw.baseColorFactor === undefined
                ? [1, 1, 1, 1]
                : readNumberArray(pbrRaw.baseColorFactor, `${ctx}.pbrMetallicRoughness.baseColorFactor`, 4);
            const metallicFactor = pbrRaw.metallicFactor === undefined
                ? 1
                : readFiniteNumber(pbrRaw.metallicFactor, `${ctx}.pbrMetallicRoughness.metallicFactor`);
            const roughnessFactor = pbrRaw.roughnessFactor === undefined
                ? 1
                : readFiniteNumber(pbrRaw.roughnessFactor, `${ctx}.pbrMetallicRoughness.roughnessFactor`);

            const emissiveFactorRaw = raw.emissiveFactor === undefined
                ? [0, 0, 0]
                : readNumberArray(raw.emissiveFactor, `${ctx}.emissiveFactor`, 3);
            let alphaMode = raw.alphaMode === undefined ? "OPAQUE" : raw.alphaMode;
            if (typeof alphaMode !== "string" || (alphaMode !== "OPAQUE" && alphaMode !== "MASK" && alphaMode !== "BLEND")) {
                fail(`${ctx}.alphaMode`, `必须是 OPAQUE/MASK/BLEND，实际 ${String(raw.alphaMode)}`);
            }
            const alphaCutoff = raw.alphaCutoff === undefined
                ? 0.5
                : readFiniteNumber(raw.alphaCutoff, `${ctx}.alphaCutoff`);
            const doubleSided = raw.doubleSided === undefined ? false : raw.doubleSided;
            if (typeof doubleSided !== "boolean") fail(`${ctx}.doubleSided`, "必须是 boolean");

            const rawExtensions = raw.extensions === undefined ? undefined : raw.extensions;
            if (rawExtensions !== undefined && !isRecord(rawExtensions)) {
                fail(`${ctx}.extensions`, "必须是对象");
            }
            let emissiveStrength = 1;
            if (rawExtensions && rawExtensions.KHR_materials_emissive_strength !== undefined) {
                const ext = rawExtensions.KHR_materials_emissive_strength;
                if (!isRecord(ext)) fail(`${ctx}.extensions.KHR_materials_emissive_strength`, "必须是对象");
                emissiveStrength = ext.emissiveStrength === undefined
                    ? 1
                    : readFiniteNumber(ext.emissiveStrength, `${ctx}.extensions.KHR_materials_emissive_strength.emissiveStrength`);
                if (emissiveStrength < 0) fail(`${ctx}.extensions.KHR_materials_emissive_strength.emissiveStrength`, "不能为负数");
            }

            const material: Material = {
                name,
                diffuse: new Vector3(baseColorFactor[0], baseColorFactor[1], baseColorFactor[2]),
                opacity: baseColorFactor[3],
                metallic: metallicFactor,
                roughness: roughnessFactor,
                emissive: new Vector3(emissiveFactorRaw[0], emissiveFactorRaw[1], emissiveFactorRaw[2]),
                emissiveFactor: emissiveStrength
            };
            const anyMaterial = material as any;
            anyMaterial.baseColorFactor = baseColorFactor.slice();
            anyMaterial.metallicFactor = metallicFactor;
            anyMaterial.roughnessFactor = roughnessFactor;
            anyMaterial.alphaMode = alphaMode;
            anyMaterial.alphaCutoff = alphaCutoff;
            anyMaterial.doubleSided = doubleSided;
            anyMaterial.emissiveFactorRGB = emissiveFactorRaw.slice();
            anyMaterial.emissiveStrength = emissiveStrength;
            if (rawExtensions !== undefined) anyMaterial.extensions = { ...rawExtensions };

            const usedMaps: TextureMap[] = [];
            const addMap =
                /**
                 * 将贴图加入当前材质的去重列表，并原样返回该贴图。
                 * @param map 要登记的输出贴图。
                 * @returns 传入的同一个贴图对象。
                 */
                (map: TextureMap): TextureMap => {
                if (!usedMaps.includes(map)) usedMaps.push(map);
                return map;
            };

            if (pbrRaw.baseColorTexture !== undefined) {
                material.diffuseMap = addMap(this.createTextureMap(pbrRaw.baseColorTexture, "srgb", `${ctx}.pbrMetallicRoughness.baseColorTexture`));
            }
            if (pbrRaw.metallicRoughnessTexture !== undefined) {
                const map = addMap(this.createTextureMap(pbrRaw.metallicRoughnessTexture, "linear", `${ctx}.pbrMetallicRoughness.metallicRoughnessTexture`));
                material.roughnessMap = map;
                material.metallicMap = map;
                material.metalnessMap = map;
            }
            if (raw.normalTexture !== undefined) {
                if (!isRecord(raw.normalTexture)) fail(`${ctx}.normalTexture`, "必须是对象");
                const normalScale = raw.normalTexture.scale === undefined
                    ? 1
                    : readFiniteNumber(raw.normalTexture.scale, `${ctx}.normalTexture.scale`);
                material.normalMap = addMap(this.createTextureMap(raw.normalTexture, "linear", `${ctx}.normalTexture`, { scale: normalScale }));
            }
            if (raw.occlusionTexture !== undefined) {
                if (!isRecord(raw.occlusionTexture)) fail(`${ctx}.occlusionTexture`, "必须是对象");
                const occlusionStrength = raw.occlusionTexture.strength === undefined
                    ? 1
                    : readFiniteNumber(raw.occlusionTexture.strength, `${ctx}.occlusionTexture.strength`);
                material.aoMap = addMap(this.createTextureMap(raw.occlusionTexture, "linear", `${ctx}.occlusionTexture`, { strength: occlusionStrength }));
            }
            if (raw.emissiveTexture !== undefined) {
                material.emissiveMap = addMap(this.createTextureMap(raw.emissiveTexture, "srgb", `${ctx}.emissiveTexture`));
            }

            this.applyMaterialExtensions(material, rawExtensions, {
                hasBaseColorTexture: pbrRaw.baseColorTexture !== undefined,
                addMap,
                context: ctx
            });
            if (usedMaps.length > 0) material.textures = usedMaps;
            const materialXmp = this.getXmpPacket(`materials:${i}`);
            if (materialXmp) {
                anyMaterial.xmpPacketIndex = materialXmp.index;
                anyMaterial.xmp = materialXmp.packet;
            }
            Object.defineProperty(this.materials, name, {
                value: material,
                enumerable: true,
                configurable: true,
                writable: true
            });
        }
    }

    /**
     * 解析并应用 KHR_materials_* 等材质扩展，将原始参数映射到核心材质字段和贴图。
     * @param material 正在构建的目标材质。
     * @param rawExtensions 原始材质 extensions 对象。
     * @param opts 解析上下文、基础色贴图检测结果与贴图登记回调。
     * @returns 无返回值，直接更新材质对象。
     */
    private applyMaterialExtensions(
        material: Material,
        rawExtensions: Record<string, any> | undefined,
        opts: {
            /** 基础 PBR 材质是否已提供 baseColorTexture。 */
            hasBaseColorTexture: boolean;
            /** 将扩展贴图加入当前材质列表的回调。 */
            addMap: (map: TextureMap) => TextureMap;
            /** 当前材质字段的定位路径。 */
            context: string;
        }
    ): void {
        if (!rawExtensions) return;
        const anyMaterial = material as any;
        const ctx = opts.context;

        if (rawExtensions.KHR_materials_unlit !== undefined) {
            if (!isRecord(rawExtensions.KHR_materials_unlit)) fail(`${ctx}.extensions.KHR_materials_unlit`, "必须是对象");
            anyMaterial.unlit = true;
            anyMaterial.shadingModel = "unlit";
        }

        const clearcoat = rawExtensions.KHR_materials_clearcoat;
        if (clearcoat !== undefined) {
            if (!isRecord(clearcoat)) fail(`${ctx}.extensions.KHR_materials_clearcoat`, "必须是对象");
            material.clearcoat = clearcoat.clearcoatFactor === undefined
                ? 0
                : readFiniteNumber(clearcoat.clearcoatFactor, `${ctx}.extensions.KHR_materials_clearcoat.clearcoatFactor`);
            material.clearcoatRoughness = clearcoat.clearcoatRoughnessFactor === undefined
                ? 0
                : readFiniteNumber(clearcoat.clearcoatRoughnessFactor, `${ctx}.extensions.KHR_materials_clearcoat.clearcoatRoughnessFactor`);
            if (clearcoat.clearcoatTexture !== undefined) {
                material.clearcoatMap = opts.addMap(this.createTextureMap(clearcoat.clearcoatTexture, "linear", `${ctx}.extensions.KHR_materials_clearcoat.clearcoatTexture`));
            }
            if (clearcoat.clearcoatRoughnessTexture !== undefined) {
                material.clearcoatRoughnessMap = opts.addMap(this.createTextureMap(clearcoat.clearcoatRoughnessTexture, "linear", `${ctx}.extensions.KHR_materials_clearcoat.clearcoatRoughnessTexture`));
            }
            if (clearcoat.clearcoatNormalTexture !== undefined) {
                anyMaterial.clearcoatNormalMap = opts.addMap(this.createTextureMap(clearcoat.clearcoatNormalTexture, "linear", `${ctx}.extensions.KHR_materials_clearcoat.clearcoatNormalTexture`));
            }
        }

        const sheen = rawExtensions.KHR_materials_sheen;
        if (sheen !== undefined) {
            if (!isRecord(sheen)) fail(`${ctx}.extensions.KHR_materials_sheen`, "必须是对象");
            anyMaterial.sheenColorFactor = sheen.sheenColorFactor === undefined
                ? [0, 0, 0]
                : readNumberArray(sheen.sheenColorFactor, `${ctx}.extensions.KHR_materials_sheen.sheenColorFactor`, 3);
            const sheenRoughness = sheen.sheenRoughnessFactor === undefined
                ? 0
                : readFiniteNumber(sheen.sheenRoughnessFactor, `${ctx}.extensions.KHR_materials_sheen.sheenRoughnessFactor`);
            anyMaterial.sheenRoughnessFactor = sheenRoughness;
            material.sheen = sheenRoughness;
            if (sheen.sheenColorTexture !== undefined) {
                material.sheenMap = opts.addMap(this.createTextureMap(sheen.sheenColorTexture, "srgb", `${ctx}.extensions.KHR_materials_sheen.sheenColorTexture`));
            }
            if (sheen.sheenRoughnessTexture !== undefined) {
                anyMaterial.sheenRoughnessMap = opts.addMap(this.createTextureMap(sheen.sheenRoughnessTexture, "linear", `${ctx}.extensions.KHR_materials_sheen.sheenRoughnessTexture`));
            }
        }

        const anisotropy = rawExtensions.KHR_materials_anisotropy;
        if (anisotropy !== undefined) {
            if (!isRecord(anisotropy)) fail(`${ctx}.extensions.KHR_materials_anisotropy`, "必须是对象");
            material.anisotropy = anisotropy.anisotropyStrength === undefined
                ? 0
                : readFiniteNumber(anisotropy.anisotropyStrength, `${ctx}.extensions.KHR_materials_anisotropy.anisotropyStrength`);
            material.anisotropyRotation = anisotropy.anisotropyRotation === undefined
                ? 0
                : readFiniteNumber(anisotropy.anisotropyRotation, `${ctx}.extensions.KHR_materials_anisotropy.anisotropyRotation`);
            if (anisotropy.anisotropyTexture !== undefined) {
                material.anisotropyMap = opts.addMap(this.createTextureMap(anisotropy.anisotropyTexture, "linear", `${ctx}.extensions.KHR_materials_anisotropy.anisotropyTexture`));
            }
        }

        const ior = rawExtensions.KHR_materials_ior;
        if (ior !== undefined) {
            if (!isRecord(ior)) fail(`${ctx}.extensions.KHR_materials_ior`, "必须是对象");
            anyMaterial.ior = ior.ior === undefined ? 1.5 : readFiniteNumber(ior.ior, `${ctx}.extensions.KHR_materials_ior.ior`);
        }

        const transmission = rawExtensions.KHR_materials_transmission;
        if (transmission !== undefined) {
            if (!isRecord(transmission)) fail(`${ctx}.extensions.KHR_materials_transmission`, "必须是对象");
            anyMaterial.transmissionFactor = transmission.transmissionFactor === undefined
                ? 0
                : readFiniteNumber(transmission.transmissionFactor, `${ctx}.extensions.KHR_materials_transmission.transmissionFactor`);
            if (transmission.transmissionTexture !== undefined) {
                anyMaterial.transmissionMap = opts.addMap(this.createTextureMap(transmission.transmissionTexture, "linear", `${ctx}.extensions.KHR_materials_transmission.transmissionTexture`));
            }
        }

        const specular = rawExtensions.KHR_materials_specular;
        if (specular !== undefined) {
            if (!isRecord(specular)) fail(`${ctx}.extensions.KHR_materials_specular`, "必须是对象");
            anyMaterial.specularFactor = specular.specularFactor === undefined
                ? 1
                : readFiniteNumber(specular.specularFactor, `${ctx}.extensions.KHR_materials_specular.specularFactor`);
            if (specular.specularColorFactor !== undefined) {
                anyMaterial.specularColorFactor = readNumberArray(specular.specularColorFactor, `${ctx}.extensions.KHR_materials_specular.specularColorFactor`, 3);
            }
            if (specular.specularTexture !== undefined) {
                anyMaterial.specularMap = opts.addMap(this.createTextureMap(specular.specularTexture, "linear", `${ctx}.extensions.KHR_materials_specular.specularTexture`));
            }
            if (specular.specularColorTexture !== undefined) {
                anyMaterial.specularColorMap = opts.addMap(this.createTextureMap(specular.specularColorTexture, "srgb", `${ctx}.extensions.KHR_materials_specular.specularColorTexture`));
            }
        }

        const sg = rawExtensions.KHR_materials_pbrSpecularGlossiness;
        if (sg !== undefined) {
            if (!isRecord(sg)) fail(`${ctx}.extensions.KHR_materials_pbrSpecularGlossiness`, "必须是对象");
            if (sg.diffuseFactor !== undefined) {
                const diffuse = readNumberArray(sg.diffuseFactor, `${ctx}.extensions.KHR_materials_pbrSpecularGlossiness.diffuseFactor`, 4);
                material.diffuse = new Vector3(diffuse[0], diffuse[1], diffuse[2]);
                material.opacity = diffuse[3];
            }
            anyMaterial.diffuseFactor = sg.diffuseFactor === undefined ? [1, 1, 1, 1] : readNumberArray(sg.diffuseFactor, `${ctx}.extensions.KHR_materials_pbrSpecularGlossiness.diffuseFactor`, 4);
            if (!opts.hasBaseColorTexture && sg.diffuseTexture !== undefined) {
                material.diffuseMap = opts.addMap(this.createTextureMap(sg.diffuseTexture, "srgb", `${ctx}.extensions.KHR_materials_pbrSpecularGlossiness.diffuseTexture`));
            }
            if (sg.glossinessFactor !== undefined) {
                const glossiness = readFiniteNumber(sg.glossinessFactor, `${ctx}.extensions.KHR_materials_pbrSpecularGlossiness.glossinessFactor`);
                material.roughness = Math.max(0, Math.min(1, 1 - glossiness));
            }
            anyMaterial.glossinessFactor = sg.glossinessFactor === undefined
                ? 1
                : readFiniteNumber(sg.glossinessFactor, `${ctx}.extensions.KHR_materials_pbrSpecularGlossiness.glossinessFactor`);
            anyMaterial.specularFactor = sg.specularFactor === undefined
                ? [1, 1, 1]
                : readNumberArray(sg.specularFactor, `${ctx}.extensions.KHR_materials_pbrSpecularGlossiness.specularFactor`, 3);
            if (sg.specularGlossinessTexture !== undefined) {
                anyMaterial.specularGlossinessMap = opts.addMap(this.createTextureMap(sg.specularGlossinessTexture, "linear", `${ctx}.extensions.KHR_materials_pbrSpecularGlossiness.specularGlossinessTexture`));
            }
        }

        const volume = rawExtensions.KHR_materials_volume;
        if (volume !== undefined) {
            if (!isRecord(volume)) fail(`${ctx}.extensions.KHR_materials_volume`, "必须是对象");
            const volumeCtx = `${ctx}.extensions.KHR_materials_volume`;
            anyMaterial.thicknessFactor = volume.thicknessFactor === undefined
                ? 0
                : readFiniteNumber(volume.thicknessFactor, `${volumeCtx}.thicknessFactor`);
            if (anyMaterial.thicknessFactor < 0) fail(`${volumeCtx}.thicknessFactor`, "不能为负数");
            if (volume.attenuationDistance !== undefined) {
                const distance = readFiniteNumber(volume.attenuationDistance, `${volumeCtx}.attenuationDistance`);
                if (distance <= 0) fail(`${volumeCtx}.attenuationDistance`, "必须大于 0");
                anyMaterial.attenuationDistance = distance;
            }
            if (volume.attenuationColor !== undefined) {
                anyMaterial.attenuationColor = readNumberArray(volume.attenuationColor, `${volumeCtx}.attenuationColor`, 3);
            }
            if (volume.thicknessTexture !== undefined) {
                anyMaterial.thicknessMap = opts.addMap(this.createTextureMap(volume.thicknessTexture, "linear", `${volumeCtx}.thicknessTexture`));
            }
        }
        const iridescence = rawExtensions.KHR_materials_iridescence;
        if (iridescence !== undefined) {
            if (!isRecord(iridescence)) fail(`${ctx}.extensions.KHR_materials_iridescence`, "必须是对象");
            const irCtx = `${ctx}.extensions.KHR_materials_iridescence`;
            anyMaterial.iridescenceFactor = iridescence.iridescenceFactor === undefined
                ? 0
                : readFiniteNumber(iridescence.iridescenceFactor, `${irCtx}.iridescenceFactor`);
            anyMaterial.iridescenceIor = iridescence.iridescenceIor === undefined
                ? 1.3
                : readFiniteNumber(iridescence.iridescenceIor, `${irCtx}.iridescenceIor`);
            anyMaterial.iridescenceThicknessMinimum = iridescence.iridescenceThicknessMinimum === undefined
                ? 100
                : readFiniteNumber(iridescence.iridescenceThicknessMinimum, `${irCtx}.iridescenceThicknessMinimum`);
            anyMaterial.iridescenceThicknessMaximum = iridescence.iridescenceThicknessMaximum === undefined
                ? 400
                : readFiniteNumber(iridescence.iridescenceThicknessMaximum, `${irCtx}.iridescenceThicknessMaximum`);
            if (iridescence.iridescenceTexture !== undefined) {
                anyMaterial.iridescenceMap = opts.addMap(this.createTextureMap(iridescence.iridescenceTexture, "linear", `${irCtx}.iridescenceTexture`));
            }
            if (iridescence.iridescenceThicknessTexture !== undefined) {
                anyMaterial.iridescenceThicknessMap = opts.addMap(this.createTextureMap(iridescence.iridescenceThicknessTexture, "linear", `${irCtx}.iridescenceThicknessTexture`));
            }
        }
        const dispersion = rawExtensions.KHR_materials_dispersion;
        if (dispersion !== undefined) {
            if (!isRecord(dispersion)) fail(`${ctx}.extensions.KHR_materials_dispersion`, "必须是对象");
            anyMaterial.dispersion = dispersion.dispersion === undefined
                ? 0
                : readFiniteNumber(dispersion.dispersion, `${ctx}.extensions.KHR_materials_dispersion.dispersion`);
        }
        const diffuseTransmission = rawExtensions.KHR_materials_diffuse_transmission;
        if (diffuseTransmission !== undefined) {
            if (!isRecord(diffuseTransmission)) fail(`${ctx}.extensions.KHR_materials_diffuse_transmission`, "必须是对象");
            const dtCtx = `${ctx}.extensions.KHR_materials_diffuse_transmission`;
            anyMaterial.diffuseTransmissionFactor = diffuseTransmission.diffuseTransmissionFactor === undefined
                ? 0
                : readFiniteNumber(diffuseTransmission.diffuseTransmissionFactor, `${dtCtx}.diffuseTransmissionFactor`);
            anyMaterial.diffuseTransmissionColorFactor = diffuseTransmission.diffuseTransmissionColorFactor === undefined
                ? [1, 1, 1]
                : readNumberArray(diffuseTransmission.diffuseTransmissionColorFactor, `${dtCtx}.diffuseTransmissionColorFactor`, 3);
            if (diffuseTransmission.diffuseTransmissionTexture !== undefined) {
                anyMaterial.diffuseTransmissionMap = opts.addMap(this.createTextureMap(diffuseTransmission.diffuseTransmissionTexture, "linear", `${dtCtx}.diffuseTransmissionTexture`));
            }
            if (diffuseTransmission.diffuseTransmissionColorTexture !== undefined) {
                anyMaterial.diffuseTransmissionColorMap = opts.addMap(this.createTextureMap(diffuseTransmission.diffuseTransmissionColorTexture, "srgb", `${dtCtx}.diffuseTransmissionColorTexture`));
            }
        }
    }

    /** 解析顶层 KHR_materials_variants 并解析 options.variant（或别名）选择。 */
    private parseMaterialVariantsInfo(): void {
        this.variantsSummary = [];
        this.selectedVariantIndex = null;
        this.selectedVariantName = undefined;
        if (this.doc.extensions !== undefined && !isRecord(this.doc.extensions)) {
            fail("extensions", "必须是对象");
        }
        const topExt = isRecord(this.doc.extensions) ? this.doc.extensions.KHR_materials_variants : undefined;
        if (topExt !== undefined) {
            if (!isRecord(topExt)) fail("extensions.KHR_materials_variants", "必须是对象");
            const rawVariants = topExt.variants === undefined ? [] : topExt.variants;
            if (!Array.isArray(rawVariants)) fail("extensions.KHR_materials_variants.variants", "必须是数组");
            const names = new Set<string>();
            for (let i = 0; i < rawVariants.length; i++) {
                const raw = rawVariants[i];
                if (!isRecord(raw)) fail(`extensions.KHR_materials_variants.variants[${i}]`, "必须是对象");
                if (typeof raw.name !== "string" || raw.name.length === 0) {
                    fail(`extensions.KHR_materials_variants.variants[${i}].name`, "必须是非空字符串");
                }
                if (names.has(raw.name)) {
                    fail(`extensions.KHR_materials_variants.variants[${i}].name`, `变体名称 "${raw.name}" 重复`);
                }
                names.add(raw.name);
                this.variantsSummary.push({ index: i, name: raw.name });
            }
        } else if (this.header.extensionsRequired.includes("KHR_materials_variants")) {
            fail("extensions.KHR_materials_variants", "KHR_materials_variants 已在 extensionsRequired 中声明，但顶层缺少扩展定义");
        }

        const anyOptions = this.options as Record<string, any>;
        const selection = this.options.variant !== undefined
            ? this.options.variant
            : this.options.materialVariant !== undefined
                ? this.options.materialVariant
                : anyOptions.materialsVariant !== undefined
                    ? anyOptions.materialsVariant
                    : anyOptions.materialsVariants;
        if (selection === undefined || selection === null) return;
        if (this.variantsSummary.length === 0) {
            fail("options.variant", "请求了材质变体，但文档没有 KHR_materials_variants.variants 定义");
        }
        if (typeof selection === "number") {
            if (!isSafeInt(selection) || selection < 0 || selection >= this.variantsSummary.length) {
                fail("options.variant", `变体索引 ${String(selection)} 越界（共 ${this.variantsSummary.length} 个）`);
            }
            this.selectedVariantIndex = selection;
        } else if (typeof selection === "string") {
            const found = this.variantsSummary.find(v => v.name === selection);
            if (!found) fail("options.variant", `未找到名为 "${selection}" 的材质变体`);
            this.selectedVariantIndex = found.index;
        } else {
            fail("options.variant", "必须是变体索引（整数）或变体名称（字符串）");
        }
        this.selectedVariantName = this.variantsSummary[this.selectedVariantIndex].name;
    }

    /**
     * 解析 primitive 的 KHR_materials_variants.mappings；已选择变体时返回对应材质名称。
     * @param raw 原始 primitive 对象。
     * @param ctx 当前 primitive 的字段定位路径。
     * @returns 最终选中的材质名称；未绑定材质时返回 undefined。
     */
    private resolvePrimitiveMaterial(raw: Record<string, any>, ctx: string): string | undefined {
        let materialIndex: number | undefined;
        if (raw.material !== undefined) {
            materialIndex = readIndex(raw.material, this.materialNames.length, `${ctx}.material`);
        }
        const rawExtensions = isRecord(raw.extensions) ? raw.extensions : undefined;
        const pv = rawExtensions ? rawExtensions.KHR_materials_variants : undefined;
        if (pv !== undefined) {
            if (!isRecord(pv)) fail(`${ctx}.extensions.KHR_materials_variants`, "必须是对象");
            if (this.variantsSummary.length === 0) {
                fail(`${ctx}.extensions.KHR_materials_variants`, "缺少顶层 extensions.KHR_materials_variants.variants 定义");
            }
            const mappings = pv.mappings === undefined ? [] : pv.mappings;
            if (!Array.isArray(mappings)) fail(`${ctx}.extensions.KHR_materials_variants.mappings`, "必须是数组");
            const seenVariants = new Set<number>();
            let selectedMaterial: number | undefined;
            for (let i = 0; i < mappings.length; i++) {
                const mapping = mappings[i];
                const mctx = `${ctx}.extensions.KHR_materials_variants.mappings[${i}]`;
                if (!isRecord(mapping)) fail(mctx, "必须是对象");
                const mappedMaterial = readIndex(mapping.material, this.materialNames.length, `${mctx}.material`);
                if (!Array.isArray(mapping.variants) || mapping.variants.length === 0) {
                    fail(`${mctx}.variants`, "必须是非空数组");
                }
                for (let k = 0; k < mapping.variants.length; k++) {
                    const variantIndex = readIndex(mapping.variants[k], this.variantsSummary.length, `${mctx}.variants[${k}]`);
                    if (seenVariants.has(variantIndex)) {
                        fail(`${mctx}.variants[${k}]`, `变体索引 ${variantIndex} 在多个 mappings 中重复`);
                    }
                    seenVariants.add(variantIndex);
                    if (this.selectedVariantIndex !== null && variantIndex === this.selectedVariantIndex) {
                        selectedMaterial = mappedMaterial;
                    }
                }
            }
            if (selectedMaterial !== undefined) materialIndex = selectedMaterial;
        }
        return materialIndex !== undefined ? this.materialNames[materialIndex] : undefined;
    }

    // ---------------------------------------------------------------------
    // 节点与场景
    // ---------------------------------------------------------------------

    /**
     * 解析节点层级、TRS/矩阵变换、实例化属性、场景选择及可达节点集合。
     * @returns 无返回值，解析结果写入节点与场景相关缓存。
     */
    private parseNodesAndScene(): void {
        const rawNodes = Array.isArray(this.doc.nodes) ? this.doc.nodes : [];
        const nodeCount = rawNodes.length;
        const parent = new Int32Array(nodeCount).fill(-1);
        const locals: Float32Array[] = new Array<Float32Array>(nodeCount);
        const worlds: Float32Array[] = new Array<Float32Array>(nodeCount);
        const childrenLists: number[][] = new Array<number[]>(nodeCount);
        const rawWeightsList: Array<number[] | undefined> = new Array(nodeCount);

        /** 在完成父链校验与世界矩阵计算前暂存的节点数据。 */
        interface NodeTemp {
            /** 节点在 nodes 数组中的索引。 */
            index: number;
            /** 非空输出节点名称。 */
            name: string;
            /** 可选的 glTF 网格索引。 */
            gltfMesh?: number;
            /** 可选的 glTF 蒙皮索引。 */
            gltfSkin?: number;
            /** 可选的 glTF 相机索引。 */
            gltfCamera?: number;
            /** 从节点局部变换提取的静止 TRS。 */
            rest: ParsedNode["rest"];
            /** 可选的节点级原始扩展对象。 */
            extensions?: Record<string, any>;
            /** 可选的解码后实例属性。 */
            instancing?: InstancingData;
        }
        const temps: NodeTemp[] = new Array(nodeCount);
        const rawAccessorsAll = Array.isArray(this.doc.accessors) ? this.doc.accessors : [];

        for (let i = 0; i < nodeCount; i++) {
            const ctx = `node[${i}]`;
            const raw = rawNodes[i];
            if (!isRecord(raw)) fail(ctx, "必须是对象");
            const rawName = readOptionalString(raw.name, `${ctx}.name`);
            const name = rawName && rawName.length > 0 ? rawName : `Node_${i}`;
            const rawMeshes = Array.isArray(this.doc.meshes) ? this.doc.meshes : [];
            const rawSkins = Array.isArray(this.doc.skins) ? this.doc.skins : [];
            const rawCameras = Array.isArray(this.doc.cameras) ? this.doc.cameras : [];
            const gltfMesh = raw.mesh === undefined ? undefined : readIndex(raw.mesh, rawMeshes.length, `${ctx}.mesh`);
            const gltfSkin = raw.skin === undefined ? undefined : readIndex(raw.skin, rawSkins.length, `${ctx}.skin`);
            const gltfCamera = raw.camera === undefined ? undefined : readIndex(raw.camera, rawCameras.length, `${ctx}.camera`);
            if (raw.extensions !== undefined && !isRecord(raw.extensions)) fail(`${ctx}.extensions`, "必须是对象");
            if (gltfSkin !== undefined && gltfMesh === undefined) {
                fail(ctx, "定义 skin 但未定义 mesh");
            }

            // EXT_mesh_gpu_instancing：按实例 TRS accessor 生成逐实例变换（自定义 "_" 属性保留在 metadata）。
            let instancing: InstancingData | undefined;
            const rawInstancingExt = isRecord(raw.extensions) ? raw.extensions.EXT_mesh_gpu_instancing : undefined;
            if (rawInstancingExt !== undefined) {
                const ictx = `${ctx}.extensions.EXT_mesh_gpu_instancing`;
                if (!isRecord(rawInstancingExt)) fail(ictx, "必须是对象");
                if (gltfMesh === undefined) fail(ictx, "只能用于带 mesh 的节点");
                if (!isRecord(rawInstancingExt.attributes)) fail(`${ictx}.attributes`, "必须是对象");
                const attrKeys = Object.keys(rawInstancingExt.attributes);
                if (attrKeys.length === 0) fail(`${ictx}.attributes`, "不能为空对象");
                let instanceCount: number | undefined;
                let translations: Float32Array | undefined;
                let rotations: Float32Array | undefined;
                let scales: Float32Array | undefined;
                let customAttributes: { [semantic: string]: number } | undefined;
                for (const semantic of attrKeys) {
                    const actx = `${ictx}.attributes.${semantic}`;
                    const accIndex = readIndex(rawInstancingExt.attributes[semantic], rawAccessorsAll.length, actx);
                    const layout = this.reader.getLayout(accIndex);
                    if (instanceCount === undefined) {
                        instanceCount = layout.count;
                    } else if (layout.count !== instanceCount) {
                        fail(actx, `accessor count=${layout.count} 与前序实例属性 count=${instanceCount} 不一致`);
                    }
                    if (semantic.charCodeAt(0) === 95) {
                        // 规范允许 "_" 前缀的应用自定义实例属性；保留索引，不参与节点变换。
                        customAttributes = customAttributes ?? {};
                        customAttributes[semantic] = accIndex;
                        continue;
                    }
                    if (semantic !== "TRANSLATION" && semantic !== "ROTATION" && semantic !== "SCALE") {
                        fail(actx, `未知实例属性 "${semantic}"（仅支持 TRANSLATION/ROTATION/SCALE 或 "_" 前缀自定义属性）`);
                    }
                    const expectedType = semantic === "ROTATION" ? "VEC4" : "VEC3";
                    if (layout.type !== expectedType) {
                        fail(actx, `accessor[${accIndex}] 类型必须为 ${expectedType}，实际 ${layout.type}`);
                    }
                    if (layout.componentType !== 5126 && !layout.normalized) {
                        fail(actx, `accessor[${accIndex}] 必须为 FLOAT 或归一化整数（量化）类型`);
                    }
                    const data = this.readFloatAttribute(accIndex, expectedType, layout.count, actx);
                    if (semantic === "TRANSLATION") {
                        translations = data;
                    } else if (semantic === "SCALE") {
                        scales = data;
                    } else {
                        const normalized = new Float32Array(layout.count * 4);
                        for (let k = 0; k < layout.count; k++) {
                            const x = data[k * 4], y = data[k * 4 + 1], z = data[k * 4 + 2], w = data[k * 4 + 3];
                            const len = Math.hypot(x, y, z, w);
                            if (!(len > 1e-12)) {
                                fail(actx, `实例 ${k} 的四元数长度为 0（无法归一化）`);
                            }
                            normalized[k * 4] = x / len;
                            normalized[k * 4 + 1] = y / len;
                            normalized[k * 4 + 2] = z / len;
                            normalized[k * 4 + 3] = w / len;
                        }
                        rotations = normalized;
                    }
                }
                if (instanceCount === undefined || instanceCount < 1) {
                    fail(`${ictx}.attributes`, "实例数量必须 >= 1");
                }
                instancing = {
                    count: instanceCount,
                    ...(translations ? { translations } : {}),
                    ...(rotations ? { rotations } : {}),
                    ...(scales ? { scales } : {}),
                    ...(customAttributes ? { customAttributes } : {})
                };
            }

            const children: number[] = [];
            if (raw.children !== undefined) {
                if (!Array.isArray(raw.children)) fail(`${ctx}.children`, "必须是数组");
                const seenChildren = new Set<number>();
                for (let c = 0; c < raw.children.length; c++) {
                    const child = readIndex(raw.children[c], nodeCount, `${ctx}.children[${c}]`);
                    if (child === i) fail(`${ctx}.children[${c}]`, `节点不能以自身为子节点（循环）`);
                    if (seenChildren.has(child)) fail(`${ctx}.children[${c}]`, `重复的子节点 node[${child}]`);
                    seenChildren.add(child);
                    if (parent[child] !== -1 && parent[child] !== i) {
                        fail(`${ctx}.children[${c}]`, `node[${child}] 已有父节点 node[${parent[child]}]（节点层级必须是森林）`);
                    }
                    parent[child] = i;
                    children.push(child);
                }
            }
            childrenLists[i] = children;

            if (raw.weights !== undefined) {
                rawWeightsList[i] = readNumberArray(raw.weights, `${ctx}.weights`);
            }

            const hasTRS = raw.translation !== undefined || raw.rotation !== undefined || raw.scale !== undefined;
            let local: Float32Array;
            let rest: ParsedNode["rest"];
            if (raw.matrix !== undefined) {
                if (hasTRS) fail(ctx, "matrix 不能与 translation/rotation/scale 同时定义");
                const matrixArray = readNumberArray(raw.matrix, `${ctx}.matrix`, 16);
                local = Float32Array.from(matrixArray);
                const decomposed = decomposeMat4(local);
                rest = {
                    translation: [decomposed.translation[0], decomposed.translation[1], decomposed.translation[2]],
                    rotation: normalizeQuat(
                        decomposed.rotation[0], decomposed.rotation[1],
                        decomposed.rotation[2], decomposed.rotation[3]
                    ),
                    scale: [decomposed.scale[0], decomposed.scale[1], decomposed.scale[2]]
                };
            } else {
                const translation = readOptionalNumberArray(raw.translation, `${ctx}.translation`, 3, [0, 0, 0]);
                const rotationRaw = readOptionalNumberArray(raw.rotation, `${ctx}.rotation`, 4, [0, 0, 0, 1]);
                const scale = readOptionalNumberArray(raw.scale, `${ctx}.scale`, 3, [1, 1, 1]);
                rest = {
                    translation: [translation[0], translation[1], translation[2]],
                    rotation: normalizeQuat(rotationRaw[0], rotationRaw[1], rotationRaw[2], rotationRaw[3]),
                    scale: [scale[0], scale[1], scale[2]]
                };
                local = trsMat4(translation, rotationRaw, scale);
            }
            locals[i] = local;
            temps[i] = { index: i, name, gltfMesh, gltfSkin, gltfCamera, rest, extensions: raw.extensions as Record<string, any> | undefined, instancing };
        }

        // 循环检测（沿 parent 链，O(n)）。
        const state = new Uint8Array(nodeCount); // 0=未访问 1=当前路径 2=已完成
        for (let i = 0; i < nodeCount; i++) {
            if (state[i] !== 0) continue;
            const path: number[] = [];
            let cursor = i;
            while (cursor !== -1 && state[cursor] === 0) {
                state[cursor] = 1;
                path.push(cursor);
                cursor = parent[cursor];
            }
            if (cursor !== -1 && state[cursor] === 1) {
                fail(`node[${i}]`, `节点层级存在循环（经过 node[${cursor}]）`);
            }
            for (let k = 0; k < path.length; k++) state[path[k]] = 2;
        }

        // 计算世界矩阵：world = local * parentWorld（行向量约定），沿父链迭代求解。
        for (let i = 0; i < nodeCount; i++) {
            if (worlds[i]) continue;
            const path: number[] = [];
            let cursor = i;
            while (cursor !== -1 && !worlds[cursor]) {
                path.push(cursor);
                cursor = parent[cursor];
            }
            for (let k = path.length - 1; k >= 0; k--) {
                const idx = path[k];
                const p = parent[idx];
                worlds[idx] = p >= 0
                    ? composeWorldMat4(locals[idx], worlds[p])
                    : cloneMat4(locals[idx]);
            }
        }

        this.nodes = new Array<ParsedNode>(nodeCount);
        for (let i = 0; i < nodeCount; i++) {
            const temp = temps[i];
            this.nodes[i] = {
                index: i,
                name: temp.name,
                parent: parent[i],
                children: childrenLists[i],
                local: locals[i],
                world: worlds[i],
                rest: temp.rest,
                gltfMesh: temp.gltfMesh,
                gltfSkin: temp.gltfSkin,
                gltfCamera: temp.gltfCamera,
                isJoint: false,
                jointIndex: -1,
                jointSlots: [],
                extensions: temp.extensions,
                ...(temp.instancing ? { instancing: temp.instancing } : {})
            };
        }

        // 节点 morph 权重与网格 targets 数量校验。
        for (let i = 0; i < nodeCount; i++) {
            const node = this.nodes[i];
            const rawWeights = rawWeightsList[i];
            if (node.gltfMesh === undefined) {
                if (rawWeights !== undefined) fail(`node[${i}].weights`, "节点没有 mesh 却定义了 weights");
                continue;
            }
            const meta = this.getMeshMeta(node.gltfMesh);
            if (rawWeights !== undefined) {
                if (rawWeights.length !== meta.targetCount) {
                    fail(`node[${i}].weights`, `长度 ${rawWeights.length} 与 mesh[${node.gltfMesh}] 的 morph target 数量 ${meta.targetCount} 不一致`);
                }
                node.weights = rawWeights;
            }
        }

        // 场景列表校验。
        const rawScenes = Array.isArray(this.doc.scenes) ? this.doc.scenes : [];
        const sceneInfos: Array<{
            /** 场景在 scenes 数组中的索引。 */
            index: number;
            /** 可选的场景名称。 */
            name?: string;
            /** 场景声明的根节点索引列表。 */
            nodes: number[];
        }> = [];
        for (let s = 0; s < rawScenes.length; s++) {
            const ctx = `scene[${s}]`;
            const raw = rawScenes[s];
            if (!isRecord(raw)) fail(ctx, "必须是对象");
            const name = readOptionalString(raw.name, `${ctx}.name`);
            const roots: number[] = [];
            if (raw.nodes !== undefined) {
                if (!Array.isArray(raw.nodes)) fail(`${ctx}.nodes`, "必须是数组");
                for (let k = 0; k < raw.nodes.length; k++) {
                    roots.push(readIndex(raw.nodes[k], nodeCount, `${ctx}.nodes[${k}]`));
                }
            }
            sceneInfos.push({ index: s, name, nodes: roots });
        }
        this.scenesSummary = sceneInfos.map(s => ({ index: s.index, name: s.name, nodes: s.nodes.slice() }));

        if (this.doc.scene !== undefined) {
            readIndex(this.doc.scene, sceneInfos.length, "scene");
        }

        let selectedIndex: number | null = null;
        const requestedScene = this.options.scene;
        if (requestedScene !== undefined && requestedScene !== null) {
            if (typeof requestedScene === "number") {
                selectedIndex = readIndex(requestedScene, sceneInfos.length, "options.scene");
            } else if (typeof requestedScene === "string") {
                const found = sceneInfos.findIndex(s => s.name === requestedScene);
                if (found < 0) fail("options.scene", `未找到名为 "${requestedScene}" 的场景`);
                selectedIndex = found;
            } else {
                fail("options.scene", "必须是场景索引（整数）或场景名称（字符串）");
            }
        } else if (this.doc.scene !== undefined) {
            selectedIndex = this.doc.scene;
        } else if (sceneInfos.length > 0) {
            selectedIndex = 0;
        }

        this.selectedSceneIndex = selectedIndex;
        this.selectedSceneName = selectedIndex !== null ? sceneInfos[selectedIndex].name : undefined;

        const rootsSource = selectedIndex !== null
            ? sceneInfos[selectedIndex].nodes
            : this.nodes.filter(n => n.parent === -1).map(n => n.index);
        const seenRoots = new Set<number>();
        this.sceneRoots = [];
        for (const root of rootsSource) {
            if (!seenRoots.has(root)) {
                seenRoots.add(root);
                this.sceneRoots.push(root);
            }
        }

        // 从选中场景根节点遍历（前序、子节点顺序稳定、迭代实现避免深树爆栈）。
        const reachable: number[] = [];
        const visited = new Uint8Array(nodeCount);
        for (const root of this.sceneRoots) {
            const stack: number[] = [root];
            while (stack.length > 0) {
                const current = stack.pop()!;
                if (visited[current]) continue;
                visited[current] = 1;
                reachable.push(current);
                const children = this.nodes[current].children;
                for (let c = children.length - 1; c >= 0; c--) {
                    if (!visited[children[c]]) stack.push(children[c]);
                }
            }
        }
        this.reachableNodes = reachable;

        this.sceneNodes = this.nodes.map(node => {
            const sceneNode: SceneNode = {
                id: String(node.index),
                name: node.name,
                type: node.gltfMesh !== undefined ? "Mesh" : node.gltfCamera !== undefined ? "Camera" : "Node",
                parent: node.parent,
                localTransform: cloneMat4(node.local),
                worldTransform: cloneMat4(node.world)
            };
            const anyNode = sceneNode as any;
            anyNode.gltfNodeIndex = node.index;
            if (node.gltfMesh !== undefined) anyNode.gltfMeshIndex = node.gltfMesh;
            if (node.gltfSkin !== undefined) anyNode.gltfSkinIndex = node.gltfSkin;
            if (node.gltfCamera !== undefined) anyNode.gltfCameraIndex = node.gltfCamera;
            if (node.extensions !== undefined) anyNode.extensions = node.extensions;
            const nodeXmp = this.getXmpPacket(`nodes:${node.index}`);
            if (nodeXmp) {
                anyNode.xmpPacketIndex = nodeXmp.index;
                anyNode.xmp = nodeXmp.packet;
            }
            return sceneNode;
        });
    }

    /**
     * 读取并校验网格级 morph 数量、默认权重与 targetNames 元数据。
     * @param meshIndex 网格在 meshes 数组中的索引。
     * @returns 该网格的解析元数据。
     */
    private getMeshMeta(meshIndex: number): MeshMeta {
        const cached = this.meshMetaCache.get(meshIndex);
        if (cached) return cached;
        const rawMeshes = Array.isArray(this.doc.meshes) ? this.doc.meshes : [];
        readIndex(meshIndex, rawMeshes.length, "mesh");
        const ctx = `mesh[${meshIndex}]`;
        const raw = rawMeshes[meshIndex];
        if (!isRecord(raw)) fail(ctx, "必须是对象");
        if (raw.extensions !== undefined && !isRecord(raw.extensions)) fail(`${ctx}.extensions`, "必须是对象");
        if (!Array.isArray(raw.primitives) || raw.primitives.length === 0) {
            fail(`${ctx}.primitives`, "必须是非空数组");
        }
        let targetCount: number | undefined;
        for (let p = 0; p < raw.primitives.length; p++) {
            const prim = raw.primitives[p];
            const pctx = `${ctx}.primitives[${p}]`;
            if (!isRecord(prim)) fail(pctx, "必须是对象");
            if (!isRecord(prim.attributes)) fail(`${pctx}.attributes`, "必须是对象");
            const targets = prim.targets === undefined ? [] : prim.targets;
            if (!Array.isArray(targets)) fail(`${pctx}.targets`, "必须是数组");
            for (let t = 0; t < targets.length; t++) {
                if (!isRecord(targets[t])) fail(`${pctx}.targets[${t}]`, "必须是对象");
            }
            if (targetCount === undefined) targetCount = targets.length;
            else if (targetCount !== targets.length) {
                fail(`${pctx}.targets`, `morph target 数量 ${targets.length} 与首个图元 ${targetCount} 不一致`);
            }
        }
        const count = targetCount ?? 0;
        let defaultWeights: number[];
        if (raw.weights !== undefined) {
            if (!Array.isArray(raw.weights)) fail(`${ctx}.weights`, "必须是数值数组");
            if (raw.weights.length !== count) {
                fail(`${ctx}.weights`, `长度 ${raw.weights.length} 与 morph target 数量 ${count} 不一致`);
            }
            defaultWeights = readNumberArray(raw.weights, `${ctx}.weights`);
        } else {
            defaultWeights = new Array<number>(count).fill(0);
        }
        let targetNames: string[] | undefined;
        const rawNames = isRecord(raw.extras) ? raw.extras.targetNames : undefined;
        if (rawNames !== undefined) {
            if (!Array.isArray(rawNames)) fail(`${ctx}.extras.targetNames`, "必须是字符串数组");
            targetNames = rawNames.map((value: unknown, idx: number) => {
                if (typeof value !== "string") fail(`${ctx}.extras.targetNames[${idx}]`, "必须是字符串");
                return value;
            });
        }
        const name = typeof raw.name === "string" && raw.name.length > 0 ? raw.name : `Mesh_${meshIndex}`;
        const meta: MeshMeta = {
            index: meshIndex,
            raw,
            name,
            targetCount: count,
            targetNames,
            defaultWeights
        };
        this.meshMetaCache.set(meshIndex, meta);
        return meta;
    }

    // ---------------------------------------------------------------------
    // 蒙皮与骨架
    // ---------------------------------------------------------------------

    /**
     * 解析全部蒙皮与逆绑定矩阵，建立去重的全局骨骼槽位、层级和绑定姿态。
     * @returns 无返回值，骨架信息写入 skinningData 与节点输出。
     */
    private buildSkeletons(): void {
        const rawSkins = Array.isArray(this.doc.skins) ? this.doc.skins : [];
        if (rawSkins.length === 0) return;

        /** 构建全局骨骼表前保存的单个蒙皮及其展平逆绑定矩阵。 */
        interface SkinTemp {
            /** 蒙皮在 skins 数组中的索引。 */
            index: number;
            /** 可选的蒙皮名称。 */
            name?: string;
            /** 该蒙皮按顺序引用的关节节点索引。 */
            joints: number[];
            /** 按关节顺序、每个矩阵 16 个分量展平的逆绑定矩阵。 */
            ibmFlat: Float32Array;
        }
        const temps: SkinTemp[] = [];
        const rawAccessors = Array.isArray(this.doc.accessors) ? this.doc.accessors : [];

        for (let s = 0; s < rawSkins.length; s++) {
            const ctx = `skin[${s}]`;
            const raw = rawSkins[s];
            if (!isRecord(raw)) fail(ctx, "必须是对象");
            const name = readOptionalString(raw.name, `${ctx}.name`);
            if (raw.skeleton !== undefined) {
                readIndex(raw.skeleton, this.nodes.length, `${ctx}.skeleton`);
            }
            if (!Array.isArray(raw.joints) || raw.joints.length === 0) {
                fail(`${ctx}.joints`, "必须是非空节点索引数组");
            }
            const joints: number[] = [];
            const seen = new Set<number>();
            for (let j = 0; j < raw.joints.length; j++) {
                const jointNode = readIndex(raw.joints[j], this.nodes.length, `${ctx}.joints[${j}]`);
                if (seen.has(jointNode)) fail(`${ctx}.joints[${j}]`, `关节 node[${jointNode}] 重复`);
                seen.add(jointNode);
                joints.push(jointNode);
            }
            const ibmFlat = new Float32Array(joints.length * 16);
            if (raw.inverseBindMatrices === undefined) {
                for (let j = 0; j < joints.length; j++) {
                    ibmFlat[j * 16] = 1;
                    ibmFlat[j * 16 + 5] = 1;
                    ibmFlat[j * 16 + 10] = 1;
                    ibmFlat[j * 16 + 15] = 1;
                }
            } else {
                const accIndex = readIndex(raw.inverseBindMatrices, rawAccessors.length, `${ctx}.inverseBindMatrices`);
                const layout = this.reader.getLayout(accIndex);
                if (layout.type !== "MAT4") {
                    fail(`${ctx}.inverseBindMatrices`, `accessor[${accIndex}] 类型必须为 MAT4，实际 ${layout.type}`);
                }
                if (layout.count < joints.length) {
                    fail(`${ctx}.inverseBindMatrices`, `accessor[${accIndex}].count=${layout.count} 少于关节数 ${joints.length}`);
                }
                const data = this.reader.readAccessor(accIndex);
                for (let j = 0; j < joints.length; j++) {
                    for (let k = 0; k < 16; k++) {
                        const value = Number(data[j * 16 + k]);
                        if (!Number.isFinite(value)) {
                            fail(`${ctx}.inverseBindMatrices`, `accessor[${accIndex}] 第 ${j} 个矩阵包含非有限数值`);
                        }
                        ibmFlat[j * 16 + k] = value;
                    }
                }
            }
            temps.push({ index: s, name, joints, ibmFlat });
        }

        // 全局骨骼表：每个 (joint node, inverseBindMatrix) 组合占一个独立槽位。
        // 同一 joint node 被多个 skin 使用但 IBM 不同（例如不同绑定空间）时必须分开，
        // 否则后续 mesh 会被错误绑定到首个 skin 的 IBM。
        this.jointNodeToGlobal = new Map<number, number>();
        this.jointNodeToGlobals = new Map<number, number[]>();
        this.globalJointNodeIndices = [];
        const globalIbm: Float32Array[] = [];
        const matricesEqual =
            /**
             * 在给定容差内比较两个逆绑定矩阵是否等价。
             * @param a 第一个 16 分量矩阵。
             * @param b 第二个 16 分量矩阵。
             * @returns 所有分量的最大差异不超过容差时为 true。
             */
            (a: Float32Array, b: Float32Array): boolean => {
            for (let k = 0; k < 16; k++) {
                if (Math.abs(a[k] - b[k]) > 1e-6) return false;
            }
            return true;
        };
        for (const temp of temps) {
            const localToGlobal: number[] = new Array(temp.joints.length);
            for (let j = 0; j < temp.joints.length; j++) {
                const nodeIndex = temp.joints[j];
                const ibm = temp.ibmFlat.subarray(j * 16, j * 16 + 16);
                let candidates = this.jointNodeToGlobals.get(nodeIndex);
                let globalIndex = candidates?.find(g => matricesEqual(globalIbm[g], ibm));
                if (globalIndex === undefined) {
                    globalIndex = this.globalJointNodeIndices.length;
                    this.globalJointNodeIndices.push(nodeIndex);
                    globalIbm.push(ibm.slice());
                    if (!candidates) {
                        candidates = [];
                        this.jointNodeToGlobals.set(nodeIndex, candidates);
                    }
                    candidates.push(globalIndex);
                    if (!this.jointNodeToGlobal.has(nodeIndex)) this.jointNodeToGlobal.set(nodeIndex, globalIndex);
                }
                localToGlobal[j] = globalIndex;
            }
            this.skins.push({
                index: temp.index,
                name: temp.name,
                joints: temp.joints,
                localToGlobal
            });
        }

        const globalCount = this.globalJointNodeIndices.length;
        // 每个全局槽位归属的 skin 列表（同槽位可被多个 skin 共享）。
        const slotSkins: number[][] = new Array(globalCount);
        for (let g = 0; g < globalCount; g++) slotSkins[g] = [];
        for (const skin of this.skins) {
            for (const g of skin.localToGlobal) {
                if (!slotSkins[g].includes(skin.index)) slotSkins[g].push(skin.index);
            }
        }
        for (const list of slotSkins) list.sort((a, b) => a - b);
        const hierarchy = new Int32Array(globalCount);
        for (let g = 0; g < globalCount; g++) {
            let cursor = this.nodes[this.globalJointNodeIndices[g]].parent;
            let parentGlobal = -1;
            while (cursor >= 0) {
                const found = this.jointNodeToGlobals.get(cursor);
                if (found && found.length > 0) {
                    // 按所属 skin 选择父槽位：优先取当前槽位所属 skin 中把最近祖先关节映射到的槽位
                    // （同一 skin 内的父子关系），保证多 skin 共享 joint 不同 IBM 时 IK/蒙皮链自洽；
                    // 若祖先关节不属于任何同一 skin，回退其首个全局槽位。
                    let chosen: number | undefined;
                    for (const skinIndex of slotSkins[g]) {
                        const skin = this.skins[skinIndex];
                        const jointPos = skin.joints.indexOf(cursor);
                        if (jointPos >= 0) {
                            chosen = skin.localToGlobal[jointPos];
                            break;
                        }
                    }
                    parentGlobal = chosen !== undefined ? chosen : found[0];
                    break;
                }
                cursor = this.nodes[cursor].parent;
            }
            hierarchy[g] = parentGlobal;
        }

        const bindPose = new Float32Array(globalCount * 16);
        const inverseBindPose = new Float32Array(globalCount * 16);
        const boneNames: string[] = new Array(globalCount);
        const jointInfos: JointInfo[] = new Array(globalCount);
        for (let g = 0; g < globalCount; g++) {
            const node = this.nodes[this.globalJointNodeIndices[g]];
            const parentGlobal = hierarchy[g];
            let localBind: Float32Array;
            if (parentGlobal >= 0) {
                const parentWorld = this.nodes[this.globalJointNodeIndices[parentGlobal]].world;
                const invParent = tryInvertMat4(parentWorld);
                localBind = invParent ? multiplyMat4(node.world, invParent) : cloneMat4(node.world);
            } else {
                localBind = cloneMat4(node.world);
            }
            bindPose.set(localBind, g * 16);
            inverseBindPose.set(globalIbm[g], g * 16);
            boneNames[g] = node.name;
            jointInfos[g] = {
                name: node.name,
                id: String(node.index),
                inverseBindMatrix: matrixFromFlat(globalIbm[g]),
                ...(parentGlobal >= 0 ? { parent: parentGlobal } : {}),
                transform: matrixFromFlat(localBind)
            };
        }
        this.globalJointInfos = jointInfos;

        for (let globalIndex = 0; globalIndex < globalCount; globalIndex++) {
            const node = this.nodes[this.globalJointNodeIndices[globalIndex]];
            node.isJoint = true;
            if (!node.jointSlots.includes(globalIndex)) node.jointSlots.push(globalIndex);
            if (node.jointIndex < 0) node.jointIndex = globalIndex;
        }
        for (const node of this.nodes) {
            if (!node.isJoint) continue;
            const sceneNode = this.sceneNodes[node.index];
            const slots = node.jointSlots.slice().sort((a, b) => a - b);
            const first = slots.length > 0 ? slots[0] : node.jointIndex;
            node.jointIndex = first;
            if (sceneNode) {
                sceneNode.type = node.gltfMesh !== undefined ? "Mesh" : "Joint";
                const anySceneNode = sceneNode as any;
                anySceneNode.jointIndex = first;
                anySceneNode.jointIndices = slots;
            }
        }

        this.skinningData = {
            bindPose,
            inverseBindPose,
            skeletonHierarchy: hierarchy,
            boneNames,
            animationClips: {}
        };
    }

    // ---------------------------------------------------------------------
    // 网格与图元
    // ---------------------------------------------------------------------

    /**
     * 读取浮点属性 accessor，校验类型、数量与每个数值均为有限数。
     * @param accIndex 属性 accessor 的索引。
     * @param expectedType 期望的 accessor 类型（如 VEC3）。
     * @param expectedCount 期望的顶点数量。
     * @param context 属性读取失败时的字段定位路径。
     * @returns 按访问器组件布局拷贝的 Float32Array。
     */
    private readFloatAttribute(
        accIndex: number,
        expectedType: string,
        expectedCount: number,
        context: string
    ): Float32Array {
        const layout = this.reader.getLayout(accIndex);
        if (layout.type !== expectedType) {
            fail(context, `accessor[${accIndex}] 类型 ${layout.type} 不符合期望 ${expectedType}`);
        }
        if (layout.count !== expectedCount) {
            fail(context, `accessor[${accIndex}].count=${layout.count} 与期望顶点数 ${expectedCount} 不一致`);
        }
        const data = this.reader.readAccessor(accIndex);
        if (data instanceof Float32Array && data.length === layout.totalComponents) {
            // 归一化整数由整数分量除以固定分母得到，所有可能结果均为有限浮点数；
            // 外部解码覆盖（Draco）时仍走逐元素校验，保持相同错误契约。
            if (layout.normalized && layout.componentKind !== "float" && !this.reader.hasExternalAccessorValue(accIndex)) {
                return data;
            }
            for (let i = 0; i < data.length; i++) {
                if (!Number.isFinite(data[i])) {
                    fail(context, `accessor[${accIndex}] 包含非有限数值（组件 ${i}）`);
                }
            }
            return data;
        }
        const out = new Float32Array(layout.totalComponents);
        for (let i = 0; i < out.length; i++) {
            const value = Number(data[i]);
            if (!Number.isFinite(value)) {
                fail(context, `accessor[${accIndex}] 包含非有限数值（组件 ${i}）`);
            }
            out[i] = value;
        }
        return out;
    }

    /**
     * 读取并校验图元索引 accessor，拒绝归一化、非无符号整数与越界索引。
     * @param accIndex 索引 accessor 的索引。
     * @param vertexCount 合法顶点索引的上界。
     * @param context 索引读取失败时的字段定位路径。
     * @returns 转换为 32 位无符号整数的索引数组。
     */
    private readIndicesAttribute(accIndex: number, vertexCount: number, context: string): Uint32Array {
        const layout = this.reader.getLayout(accIndex);
        if (layout.type !== "SCALAR") {
            fail(context, `索引 accessor[${accIndex}] 类型必须为 SCALAR，实际 ${layout.type}`);
        }
        if (![5121, 5123, 5125].includes(layout.componentType) || layout.normalized) {
            fail(context, `索引 accessor[${accIndex}] 必须是非归一化的 UNSIGNED_BYTE/UNSIGNED_SHORT/UNSIGNED_INT`);
        }
        const data = this.reader.readAccessor(accIndex);
        if (data instanceof Uint32Array && data.length === layout.count) {
            for (let i = 0; i < data.length; i++) {
                const value = data[i];
                if (value >= vertexCount) {
                    fail(context, `索引[${i}]=${value} 越界（顶点数 ${vertexCount}）`);
                }
            }
            return data;
        }
        const out = new Uint32Array(layout.count);
        for (let i = 0; i < layout.count; i++) {
            const value = Number(data[i]);
            if (!Number.isInteger(value) || value < 0 || value >= vertexCount) {
                fail(context, `索引[${i}]=${value} 越界（顶点数 ${vertexCount}）`);
            }
            out[i] = value;
        }
        return out;
    }

    /**
     * 读取并校验 VEC4 关节索引属性，确保每个分量都是非负整数。
     * @param accIndex JOINTS_n accessor 的索引。
     * @param expectedCount 与图元一致的期望顶点数。
     * @param context 读取失败时的字段定位路径。
     * @returns 按组件顺序展平的 32 位无符号关节索引。
     */
    private readJointsAttribute(accIndex: number, expectedCount: number, context: string): Uint32Array {
        const layout = this.reader.getLayout(accIndex);
        if (layout.type !== "VEC4") {
            fail(context, `JOINTS accessor[${accIndex}] 类型必须为 VEC4，实际 ${layout.type}`);
        }
        if (layout.count !== expectedCount) {
            fail(context, `JOINTS accessor[${accIndex}].count=${layout.count} 与顶点数 ${expectedCount} 不一致`);
        }
        if (layout.normalized || ![5121, 5123, 5125].includes(layout.componentType)) {
            fail(context, `JOINTS accessor[${accIndex}] 必须是非归一化的无符号整数类型`);
        }
        const data = this.reader.readAccessor(accIndex);
        if (data instanceof Uint32Array && data.length === layout.totalComponents) {
            // Uint32Array 视图天然保证非负整数；校验收敛在后续蒙皮索引组装处。
            return data;
        }
        const out = new Uint32Array(layout.totalComponents);
        for (let i = 0; i < out.length; i++) {
            const value = Number(data[i]);
            if (!Number.isInteger(value) || value < 0) {
                fail(context, `JOINTS accessor[${accIndex}] 包含非法关节索引 ${value}（组件 ${i}）`);
            }
            out[i] = value;
        }
        return out;
    }

    /**
     * 读取并校验 VEC4 蒙皮权重属性，确保各分量有限且非负。
     * @param accIndex WEIGHTS_n accessor 的索引。
     * @param expectedCount 与图元一致的期望顶点数。
     * @param context 读取失败时的字段定位路径。
     * @returns 按组件顺序展平的浮点权重数组。
     */
    private readWeightsAttribute(accIndex: number, expectedCount: number, context: string): Float32Array {
        const layout = this.reader.getLayout(accIndex);
        if (layout.type !== "VEC4") {
            fail(context, `WEIGHTS accessor[${accIndex}] 类型必须为 VEC4，实际 ${layout.type}`);
        }
        if (layout.count !== expectedCount) {
            fail(context, `WEIGHTS accessor[${accIndex}].count=${layout.count} 与顶点数 ${expectedCount} 不一致`);
        }
        const data = this.reader.readAccessor(accIndex);
        if (data instanceof Float32Array && data.length === layout.totalComponents) {
            const normalizedInteger = layout.normalized && layout.componentKind !== "float" && !this.reader.hasExternalAccessorValue(accIndex);
            // 归一化无符号整数保证有限且非负；归一化有符号整数保证有限但仍需拒绝负权重。
            if (normalizedInteger && layout.componentKind === "uint") {
                return data;
            }
            if (normalizedInteger) {
                for (let i = 0; i < data.length; i++) {
                    if (data[i] < 0) {
                        fail(context, `WEIGHTS accessor[${accIndex}] 包含负权重 ${data[i]}（组件 ${i}）`);
                    }
                }
                return data;
            }
            for (let i = 0; i < data.length; i++) {
                if (!Number.isFinite(data[i])) {
                    fail(context, `WEIGHTS accessor[${accIndex}] 包含非有限数值（组件 ${i}）`);
                }
                if (data[i] < 0) {
                    fail(context, `WEIGHTS accessor[${accIndex}] 包含负权重 ${data[i]}（组件 ${i}）`);
                }
            }
            return data;
        }
        const out = new Float32Array(layout.totalComponents);
        for (let i = 0; i < out.length; i++) {
            const value = Number(data[i]);
            if (!Number.isFinite(value)) {
                fail(context, `WEIGHTS accessor[${accIndex}] 包含非有限数值（组件 ${i}）`);
            }
            if (value < 0) {
                fail(context, `WEIGHTS accessor[${accIndex}] 包含负权重 ${value}（组件 ${i}）`);
            }
            out[i] = value;
        }
        return out;
    }

    /**
     * 在解析 primitive（分配任何属性 typed array）之前，根据 accessor 布局与属性语义
     * 预估输出网格模板的属性字节，并校验 TEXCOORD_n 通道上限与累计属性字节预算。
     * 文档形状不符合预期时退回由 parsePrimitive 给出规范校验错误。
     * @param meshIndex 待预检网格在 meshes 数组中的索引。
     * @param meta 已通过基础校验的网格元数据。
     */
    private preflightMeshAttributeBudget(meshIndex: number, meta: MeshMeta): void {
        const rawPrimitives = meta.raw.primitives;
        if (!Array.isArray(rawPrimitives)) return;
        const rawAccessors = Array.isArray(this.doc.accessors) ? this.doc.accessors : [];
        let totalVertices = 0;
        let estimatedFeatures = 0;
        let hasNormals = false;
        let hasTangents = false;
        let hasColors = false;
        let hasColorAlphas = false;
        let totalInfluences = 0;
        let anyUV = false;
        const uvChannels = new Set<number>();
        const morphPositions = new Array<boolean>(meta.targetCount).fill(false);
        const morphNormals = new Array<boolean>(meta.targetCount).fill(false);
        const morphTangents = new Array<boolean>(meta.targetCount).fill(false);
        for (let p = 0; p < rawPrimitives.length; p++) {
            const ctx = `mesh[${meshIndex}].primitives[${p}]`;
            const prim = rawPrimitives[p];
            if (!isRecord(prim) || !isRecord(prim.attributes)) return;
            const attrs = prim.attributes;
            const positionIndex = attrs.POSITION;
            if (!isSafeInt(positionIndex) || positionIndex < 0 || positionIndex >= rawAccessors.length) return;
            const positionLayout = this.reader.getLayout(positionIndex);
            if (positionLayout.type !== "VEC3") return;
            const rawVertexCount = positionLayout.count;
            const rawMode = prim.mode === undefined ? MODE_TRIANGLES : prim.mode;
            totalVertices += rawVertexCount;
            if (totalVertices > this.maxTotalVertices) {
                fail(`mesh[${meshIndex}]`, `顶点数 ${totalVertices} 超过模型上限 ${this.maxTotalVertices}（可通过 options.maxTotalVertices 调整）`);
            }
            let indexCount = rawVertexCount;
            if (prim.indices !== undefined) {
                if (!isSafeInt(prim.indices) || prim.indices < 0 || prim.indices >= rawAccessors.length) return;
                indexCount = this.reader.getLayout(prim.indices).count;
            }
            if (isSafeInt(rawMode) && rawMode >= 0 && rawMode <= 6) {
                switch (rawMode) {
                    case MODE_TRIANGLES: estimatedFeatures += Math.floor(indexCount / 3); break;
                    case MODE_TRIANGLE_STRIP:
                    case MODE_TRIANGLE_FAN: estimatedFeatures += Math.max(0, indexCount - 2); break;
                    case MODE_LINES: estimatedFeatures += Math.floor(indexCount / 2); break;
                    case MODE_LINE_LOOP:
                    case MODE_LINE_STRIP: estimatedFeatures += 1; break;
                    case MODE_POINTS: estimatedFeatures += indexCount; break;
                }
                if (estimatedFeatures > this.maxTotalTriangles) {
                    fail(`mesh[${meshIndex}]`, `三角形/图元元素数 ${estimatedFeatures} 超过模型上限 ${this.maxTotalTriangles}（可通过 options.maxTotalTriangles 调整）`);
                }
            }
            const primUvChannels = new Set<number>();
            const jointChannels = new Set<number>();
            let primHasNormal = false;
            let primHasTangent = false;
            for (const semantic of Object.keys(attrs)) {
                const accIndex = attrs[semantic];
                if (!isSafeInt(accIndex) || accIndex < 0 || accIndex >= rawAccessors.length) return;
                const layout = this.reader.getLayout(accIndex);
                if (semantic === "NORMAL") {
                    if (layout.type !== "VEC3" || layout.count !== rawVertexCount) return;
                    primHasNormal = true;
                } else if (semantic === "TANGENT") {
                    if (layout.type !== "VEC4" || layout.count !== rawVertexCount) return;
                    primHasTangent = true;
                } else if (semantic === "COLOR_0") {
                    if ((layout.type !== "VEC3" && layout.type !== "VEC4") || layout.count !== rawVertexCount) return;
                    hasColors = true;
                    if (layout.type === "VEC4") hasColorAlphas = true;
                } else {
                    const uvMatch = /^TEXCOORD_(\d+)$/.exec(semantic);
                    if (uvMatch) {
                        const channel = Number(uvMatch[1]);
                        if (!Number.isSafeInteger(channel) || channel > 1_000_000) return;
                        if (primUvChannels.has(channel)) return;
                        primUvChannels.add(channel);
                    }
                    const jointMatch = /^JOINTS_(\d+)$/.exec(semantic);
                    if (jointMatch) {
                        const channel = Number(jointMatch[1]);
                        if (Number.isSafeInteger(channel) && channel >= 0) jointChannels.add(channel);
                    }
                }
            }
            if (primUvChannels.size > this.maxUVSets) {
                fail(`${ctx}.attributes`, `TEXCOORD 集合数量 ${primUvChannels.size} 超过上限 ${this.maxUVSets}（可通过 options.maxUVSets 调整）`);
            }
            // 与 parsePrimitive 一致：缺失 NORMAL 且开启生成时，flat 模式展开顶点（每三角 3 顶点）。
            let effectiveVertexCount = rawVertexCount;
            const triangles = triangleCountFor(rawMode as number, indexCount);
            const willGenerateNormals = !primHasNormal && this.generateNormals && isTriangleMode(rawMode as number) && triangles > 0;
            if (primHasNormal || willGenerateNormals) hasNormals = true;
            if (willGenerateNormals && this.normalMode === "flat") effectiveVertexCount = triangles * 3;
            if (primHasTangent) hasTangents = true;
            if (effectiveVertexCount > rawVertexCount) {
                totalVertices += effectiveVertexCount - rawVertexCount;
                if (totalVertices > this.maxTotalVertices) {
                    fail(`mesh[${meshIndex}]`, `顶点数 ${totalVertices} 超过模型上限 ${this.maxTotalVertices}（可通过 options.maxTotalVertices 调整）`);
                }
            }
            for (const channel of primUvChannels) uvChannels.add(channel);
            if (primUvChannels.size > 0) anyUV = true;
            if (jointChannels.size > 0) totalInfluences += effectiveVertexCount * jointChannels.size * 4;
            const targets = prim.targets === undefined ? [] : prim.targets;
            if (!Array.isArray(targets)) return;
            for (let t = 0; t < targets.length && t < meta.targetCount; t++) {
                const target = targets[t];
                if (!isRecord(target)) return;
                if (target.POSITION !== undefined) morphPositions[t] = true;
                if (target.NORMAL !== undefined) morphNormals[t] = true;
                if (target.TANGENT !== undefined) morphTangents[t] = true;
            }
        }
        if (uvChannels.size > this.maxUVSets) {
            fail(`mesh[${meshIndex}]`, `TEXCOORD 集合总数 ${uvChannels.size} 超过上限 ${this.maxUVSets}（可通过 options.maxUVSets 调整）`);
        }
        if (this.generateTangents && anyUV && hasNormals) hasTangents = true;
        const estimated = estimateAttributeBytes({
            vertices: totalVertices,
            hasNormals,
            hasTangents,
            hasColors,
            hasColorAlphas,
            uvSetCount: uvChannels.size,
            morphPositions,
            morphNormals,
            morphTangents,
            hasInfluences: totalInfluences > 0,
            totalInfluences
        });
        if (this.outputAttributeBytes + estimated > this.maxTotalAttributeBytes) {
            fail(`mesh[${meshIndex}]`, `输出属性字节累计 ${this.outputAttributeBytes + estimated} 超过模型上限 ${this.maxTotalAttributeBytes}（可通过 options.maxTotalAttributeBytes 调整）`);
        }
    }

    /**
     * 解析单个图元的位置、属性、索引、蒙皮、morph target 与压缩扩展。
     * @param meshIndex 所属网格在 meshes 数组中的索引。
     * @param primitiveIndex 图元在 mesh.primitives 中的索引。
     * @param meta 所属网格的共享元数据。
     * @returns 已解码并校验的图元数据。
     */
    private parsePrimitive(meshIndex: number, primitiveIndex: number, meta: MeshMeta): ParsedPrimitive {
        const rawMesh = meta.raw;
        const raw = rawMesh.primitives[primitiveIndex];
        const ctx = `mesh[${meshIndex}].primitives[${primitiveIndex}]`;
        if (!isRecord(raw)) fail(ctx, "必须是对象");
        const rawAccessors = Array.isArray(this.doc.accessors) ? this.doc.accessors : [];
        const attrMap = new Map<string, number>();
        for (const semantic of Object.keys(raw.attributes)) {
            if (semantic.length === 0) fail(`${ctx}.attributes`, "属性语义不能为空");
            const attrIndex = readIndex(raw.attributes[semantic], rawAccessors.length, `${ctx}.attributes.${semantic}`);
            this.reader.getLayout(attrIndex);
            attrMap.set(semantic, attrIndex);
        }
        // 在分配任何属性 typed array 之前收集并校验全部 TEXCOORD_n 通道：
        // 使用稀疏 Map（仅实际出现的通道），不按最大编号预分配。
        const uvEntries: Array<{
            /** 来源属性语义名称（如 TEXCOORD_0）。 */
            semantic: string;
            /** 从语义后缀解析出的数字 UV 通道。 */
            channel: number;
            /** 对应的 accessor 索引。 */
            accessorIndex: number;
        }> = [];
        const uvChannelsSeen = new Set<number>();
        for (const [semantic, accessorIndex] of attrMap) {
            const match = /^TEXCOORD_(\d+)$/.exec(semantic);
            if (!match) continue;
            const channel = Number(match[1]);
            if (!Number.isSafeInteger(channel) || channel > 1_000_000) {
                fail(`${ctx}.attributes.${semantic}`, `TEXCOORD 集合编号非法 ${match[1]}`);
            }
            if (uvChannelsSeen.has(channel)) {
                fail(`${ctx}.attributes.${semantic}`, `TEXCOORD_${channel} 通道编号重复`);
            }
            uvChannelsSeen.add(channel);
            uvEntries.push({ semantic, channel, accessorIndex });
        }
        if (uvEntries.length > this.maxUVSets) {
            fail(`${ctx}.attributes`, `TEXCOORD 集合数量 ${uvEntries.length} 超过上限 ${this.maxUVSets}（可通过 options.maxUVSets 调整）`);
        }

        const rawTargets: unknown[] = raw.targets === undefined ? [] : raw.targets;
        if (!Array.isArray(rawTargets)) fail(`${ctx}.targets`, "必须是数组");
        if (rawTargets.length !== meta.targetCount) {
            fail(`${ctx}.targets`, `数量 ${rawTargets.length} 与 mesh 的 morph target 数量 ${meta.targetCount} 不一致`);
        }
        if (raw.indices !== undefined) {
            readIndex(raw.indices, rawAccessors.length, `${ctx}.indices`);
        }

        if (raw.extensions !== undefined && !isRecord(raw.extensions)) fail(`${ctx}.extensions`, "必须是对象");
        const rawExtensions = isRecord(raw.extensions) ? raw.extensions : undefined;
        const dracoExt = rawExtensions ? rawExtensions.KHR_draco_mesh_compression : undefined;
        let dracoAttributeIds: Map<string, number> | undefined;
        let dracoBufferViewIndex: number | undefined;
        if (dracoExt !== undefined) {
            const extCtx = `${ctx}.extensions.KHR_draco_mesh_compression`;
            if (!isRecord(dracoExt)) fail(extCtx, "必须是对象");
            const rawViews = Array.isArray(this.doc.bufferViews) ? this.doc.bufferViews : [];
            dracoBufferViewIndex = readIndex(dracoExt.bufferView, rawViews.length, `${extCtx}.bufferView`);
            if (!isRecord(dracoExt.attributes)) fail(`${extCtx}.attributes`, "必须是对象");
            dracoAttributeIds = new Map<string, number>();
            for (const semantic of Object.keys(dracoExt.attributes)) {
                if (!attrMap.has(semantic)) {
                    fail(`${extCtx}.attributes.${semantic}`, "引用的属性未在 primitive.attributes 中定义");
                }
                const uniqueId = dracoExt.attributes[semantic];
                if (!isSafeInt(uniqueId) || uniqueId < 0) {
                    fail(`${extCtx}.attributes.${semantic}`, `Draco uniqueId 必须是非负整数，实际 ${String(uniqueId)}`);
                }
                dracoAttributeIds.set(semantic, uniqueId);
            }
        }

        let mode = raw.mode === undefined ? MODE_TRIANGLES : raw.mode;
        if (!isSafeInt(mode) || mode < 0 || mode > 6) {
            fail(`${ctx}.mode`, `非法图元模式 ${String(raw.mode)}（支持 0–6）`);
        }
        if (dracoExt !== undefined && mode !== MODE_TRIANGLES && mode !== MODE_TRIANGLE_STRIP) {
            fail(`${ctx}.mode`, `KHR_draco_mesh_compression 仅支持 TRIANGLES(4) 或 TRIANGLE_STRIP(5)，实际 ${mode}`);
        }

        const positionAccessor = attrMap.get("POSITION");
        if (positionAccessor === undefined) fail(`${ctx}.attributes`, "缺少 POSITION 属性，无法构建顶点位置");
        const positionLayout = this.reader.getLayout(positionAccessor);
        if (positionLayout.type !== "VEC3") {
            fail(`${ctx}.attributes.POSITION`, `accessor[${positionAccessor}] 类型必须为 VEC3，实际 ${positionLayout.type}`);
        }
        let vertexCount = positionLayout.count;
        const jointChannelSet = new Set<number>();
        for (const semantic of attrMap.keys()) {
            const jm = /^JOINTS_(\d+)$/.exec(semantic);
            if (jm) {
                const channel = Number(jm[1]);
                if (Number.isSafeInteger(channel) && channel >= 0) jointChannelSet.add(channel);
            }
        }
        const colorAccessorForEstimate = attrMap.get("COLOR_0");
        const colorLayoutForEstimate = colorAccessorForEstimate !== undefined
            ? this.reader.getLayout(colorAccessorForEstimate)
            : undefined;
        let attributeBytes = estimateAttributeBytes({
            vertices: vertexCount,
            hasNormals: attrMap.has("NORMAL"),
            hasTangents: attrMap.has("TANGENT"),
            hasColors: colorAccessorForEstimate !== undefined,
            hasColorAlphas: colorLayoutForEstimate?.type === "VEC4",
            uvSetCount: uvEntries.length,
            morphPositions: rawTargets.map(t => isRecord(t) && t.POSITION !== undefined),
            morphNormals: rawTargets.map(t => isRecord(t) && t.NORMAL !== undefined),
            morphTangents: rawTargets.map(t => isRecord(t) && t.TANGENT !== undefined),
            hasInfluences: jointChannelSet.size > 0,
            totalInfluences: vertexCount * jointChannelSet.size * 4
        });
        if (this.outputAttributeBytes + attributeBytes > this.maxTotalAttributeBytes) {
            fail(ctx, `输出属性字节累计 ${this.outputAttributeBytes + attributeBytes} 超过模型上限 ${this.maxTotalAttributeBytes}（可通过 options.maxTotalAttributeBytes 调整）`);
        }

        let dracoDecoded = false;
        let dracoFallbackUsed = false;
        let decodedIndicesOverride: Uint32Array | undefined;
        if (dracoExt !== undefined && dracoAttributeIds !== undefined && dracoBufferViewIndex !== undefined) {
            const required = this.header.extensionsRequired.includes("KHR_draco_mesh_compression");
            let allFallback = true;
            for (const semantic of dracoAttributeIds.keys()) {
                const layout = this.reader.getLayout(attrMap.get(semantic)!);
                if (layout.bufferView === undefined && !layout.sparse) {
                    allFallback = false;
                    break;
                }
            }
            if (allFallback && raw.indices !== undefined) {
                const indexLayout = this.reader.getLayout(raw.indices);
                if (indexLayout.bufferView === undefined && !indexLayout.sparse) allFallback = false;
            }
            if (!required && allFallback) {
                dracoFallbackUsed = true;
            } else {
                const requests: DracoAttributeRequest[] = [];
                for (const [semantic, uniqueId] of dracoAttributeIds) {
                    const accessorIndex = attrMap.get(semantic)!;
                    const layout = this.reader.getLayout(accessorIndex);
                    requests.push({
                        semantic,
                        uniqueId,
                        componentType: layout.componentType,
                        componentCount: layout.components,
                        normalized: layout.normalized,
                        expectedCount: layout.count
                    });
                }
                const cacheKey = `${dracoBufferViewIndex}|${requests.map(r =>
                    `${r.semantic}:${r.uniqueId}:${r.componentType}:${r.componentCount}:${r.normalized ? 1 : 0}:${r.expectedCount}`
                ).join(";")}`;
                let decoded = this.dracoGeometryCache.get(cacheKey);
                if (!decoded) {
                    const streamBytes = this.reader.getBufferViewBytes(dracoBufferViewIndex);
                    try {
                        decoded = decodeDracoPrimitive(streamBytes, requests);
                    } catch (error) {
                        fail(
                            `${ctx}.extensions.KHR_draco_mesh_compression`,
                            error instanceof Error
                                ? error.message.replace(/^GLTFLoader (draco|meshopt): /, "")
                                : String(error)
                        );
                    }
                    this.dracoGeometryCache.set(cacheKey, decoded!);
                }
                const geometry = decoded!;
                if (geometry.indices) {
                    if (raw.indices !== undefined) {
                        const indexLayout = this.reader.getLayout(raw.indices);
                        if (indexLayout.count !== geometry.indices.length) {
                            fail(`${ctx}.indices`, `Draco 解码索引数 ${geometry.indices.length} 与 accessor[${raw.indices}].count=${indexLayout.count} 不一致`);
                        }
                    } else {
                        decodedIndicesOverride = geometry.indices;
                        for (let i = 0; i < decodedIndicesOverride.length; i++) {
                            const value = decodedIndicesOverride[i];
                            if (value >= vertexCount) {
                                fail(ctx, `Draco 解码索引[${i}]=${value} 越界（顶点数 ${vertexCount}）`);
                            }
                        }
                    }
                } else if (raw.indices !== undefined) {
                    fail(`${ctx}.indices`, "Draco 解码结果缺少三角形索引");
                }
                const overrides = new Map<number, AccessorArray>();
                for (const semantic of dracoAttributeIds.keys()) {
                    const data = geometry.attributes.get(semantic);
                    if (!data) fail(ctx, `Draco 解码结果缺少属性 ${semantic}`);
                    overrides.set(attrMap.get(semantic)!, data);
                }
                if (raw.indices !== undefined && geometry.indices) overrides.set(raw.indices, geometry.indices);
                this.reader.setExternalAccessorValues(overrides);
                dracoDecoded = true;
                if (mode === MODE_TRIANGLE_STRIP) mode = MODE_TRIANGLES;
            }
        }
        let positions = this.readFloatAttribute(positionAccessor, "VEC3", vertexCount, `${ctx}.POSITION`);

        let normals: Float32Array | undefined;
        if (attrMap.has("NORMAL")) {
            normals = this.readFloatAttribute(attrMap.get("NORMAL")!, "VEC3", vertexCount, `${ctx}.NORMAL`);
        }
        let tangents: Float32Array | undefined;
        if (attrMap.has("TANGENT")) {
            tangents = this.readFloatAttribute(attrMap.get("TANGENT")!, "VEC4", vertexCount, `${ctx}.TANGENT`);
        }

        let uvs = new Map<number, Float32Array>();
        for (const entry of uvEntries) {
            uvs.set(entry.channel, this.readFloatAttribute(entry.accessorIndex, "VEC2", vertexCount, `${ctx}.${entry.semantic}`));
        }

        let colors: Float32Array | undefined;
        let colorAlphas: Float32Array | undefined;
        const colorAccessor = attrMap.get("COLOR_0");
        if (colorAccessor !== undefined) {
            const layout = this.reader.getLayout(colorAccessor);
            if (layout.type !== "VEC3" && layout.type !== "VEC4") {
                fail(`${ctx}.attributes.COLOR_0`, `accessor[${colorAccessor}] 类型必须为 VEC3 或 VEC4，实际 ${layout.type}`);
            }
            if (layout.count !== vertexCount) {
                fail(`${ctx}.attributes.COLOR_0`, `accessor[${colorAccessor}].count=${layout.count} 与顶点数 ${vertexCount} 不一致`);
            }
            const data = this.reader.readAccessor(colorAccessor);
            const components = layout.type === "VEC4" ? 4 : 3;
            const colorContext = `${ctx}.attributes.COLOR_0`;
            const colorData = new Float32Array(vertexCount * 3);
            const alphaData = components === 4 ? new Float32Array(vertexCount) : undefined;
            colors = colorData;
            colorAlphas = alphaData;
            if (data instanceof Float32Array) {
                const finiteGuaranteed = layout.normalized &&
                    layout.componentKind !== "float" &&
                    !this.reader.hasExternalAccessorValue(colorAccessor);
                if (components === 3) {
                    if (finiteGuaranteed) {
                        // 归一化整数解码结果必为有限浮点数，RGB 与源数组一一对应，可直接整段拷贝。
                        colorData.set(data);
                    } else {
                        // VEC3 的 RGB 输出与源数组逐分量一一对应，直接顺序拷贝并检查有限性。
                        for (let i = 0; i < data.length; i++) {
                            const value = data[i];
                            if (!Number.isFinite(value)) {
                                fail(colorContext, `accessor[${colorAccessor}] 包含非有限颜色值（顶点 ${Math.floor(i / 3)}）`);
                            }
                            colorData[i] = value;
                        }
                    }
                } else {
                    if (finiteGuaranteed) {
                        for (let v = 0, src = 0, dst = 0; v < vertexCount; v++, src += 4, dst += 3) {
                            colorData[dst] = data[src];
                            colorData[dst + 1] = data[src + 1];
                            colorData[dst + 2] = data[src + 2];
                            alphaData![v] = data[src + 3];
                        }
                    } else {
                        for (let v = 0, src = 0, dst = 0; v < vertexCount; v++, src += 4, dst += 3) {
                            const r = data[src];
                            const g = data[src + 1];
                            const b = data[src + 2];
                            const a = data[src + 3];
                            if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(a)) {
                                fail(colorContext, `accessor[${colorAccessor}] 包含非有限颜色值（顶点 ${v}）`);
                            }
                            colorData[dst] = r;
                            colorData[dst + 1] = g;
                            colorData[dst + 2] = b;
                            alphaData![v] = a;
                        }
                    }
                }
            } else {
                for (let v = 0; v < vertexCount; v++) {
                    const base = v * components;
                    for (let c = 0; c < components; c++) {
                        const value = Number(data[base + c]);
                        if (!Number.isFinite(value)) {
                            fail(colorContext, `accessor[${colorAccessor}] 包含非有限颜色值（顶点 ${v}）`);
                        }
                        if (c < 3) colorData[v * 3 + c] = value;
                        else if (alphaData) alphaData[v] = value;
                    }
                }
            }
        }

        // 合并 JOINTS_n / WEIGHTS_n 并逐顶点归一化。
        const jointChannels = new Set<number>();
        const weightChannels = new Set<number>();
        for (const semantic of attrMap.keys()) {
            const jm = /^JOINTS_(\d+)$/.exec(semantic);
            if (jm) jointChannels.add(Number(jm[1]));
            const wm = /^WEIGHTS_(\d+)$/.exec(semantic);
            if (wm) weightChannels.add(Number(wm[1]));
        }
        for (const channel of jointChannels) {
            if (!weightChannels.has(channel)) {
                fail(`${ctx}.attributes`, `存在 JOINTS_${channel} 但缺少对应的 WEIGHTS_${channel}`);
            }
        }
        for (const channel of weightChannels) {
            if (!jointChannels.has(channel)) {
                fail(`${ctx}.attributes`, `存在 WEIGHTS_${channel} 但缺少对应的 JOINTS_${channel}`);
            }
        }
        let influences: PrimitiveInfluences | null = null;
        if (jointChannels.size > 0) {
            const channels = [...jointChannels].sort((a, b) => a - b);
            const sets = channels.map(channel => ({
                joints: this.readJointsAttribute(attrMap.get(`JOINTS_${channel}`)!, vertexCount, `${ctx}.JOINTS_${channel}`),
                weights: this.readWeightsAttribute(attrMap.get(`WEIGHTS_${channel}`)!, vertexCount, `${ctx}.WEIGHTS_${channel}`)
            }));
            const perVertex = channels.length * 4;
            const offsets = new Uint32Array(vertexCount + 1);
            const jointIndices = new Uint32Array(vertexCount * perVertex);
            const jointWeights = new Float32Array(vertexCount * perVertex);
            if (sets.length === 1) {
                const joints = sets[0].joints;
                const weights = sets[0].weights;
                for (let v = 0, k = 0; v < vertexCount; v++, k += 4) {
                    offsets[v] = k;
                    const sum = weights[k] + weights[k + 1] + weights[k + 2] + weights[k + 3];
                    if (!Number.isFinite(sum) || !(sum > 0)) {
                        fail(ctx, `顶点 ${v} 的蒙皮权重和必须大于 0（实际 ${sum}），无法归一化`);
                    }
                    const inv = 1 / sum;
                    jointIndices[k] = joints[k];
                    jointIndices[k + 1] = joints[k + 1];
                    jointIndices[k + 2] = joints[k + 2];
                    jointIndices[k + 3] = joints[k + 3];
                    jointWeights[k] = weights[k] * inv;
                    jointWeights[k + 1] = weights[k + 1] * inv;
                    jointWeights[k + 2] = weights[k + 2] * inv;
                    jointWeights[k + 3] = weights[k + 3] * inv;
                }
            } else {
                let k = 0;
                for (let v = 0; v < vertexCount; v++) {
                    offsets[v] = k;
                    let sum = 0;
                    for (const set of sets) {
                        for (let c = 0; c < 4; c++) sum += set.weights[v * 4 + c];
                    }
                    if (!Number.isFinite(sum) || !(sum > 0)) {
                        fail(ctx, `顶点 ${v} 的蒙皮权重和必须大于 0（实际 ${sum}），无法归一化`);
                    }
                    const inv = 1 / sum;
                    for (const set of sets) {
                        for (let c = 0; c < 4; c++) {
                            const srcIndex = v * 4 + c;
                            jointIndices[k] = set.joints[srcIndex];
                            jointWeights[k] = set.weights[srcIndex] * inv;
                            k++;
                        }
                    }
                }
            }
            offsets[vertexCount] = vertexCount * perVertex;
            influences = { offsets, jointIndices, jointWeights };
        }

        let indices: Uint32Array;
        if (decodedIndicesOverride !== undefined) {
            indices = decodedIndicesOverride;
        } else if (raw.indices === undefined) {
            indices = new Uint32Array(vertexCount);
            for (let i = 0; i < vertexCount; i++) indices[i] = i;
        } else {
            indices = this.readIndicesAttribute(raw.indices, vertexCount, `${ctx}.indices`);
        }
        const indexCount = indices.length;
        switch (mode) {
            case MODE_POINTS:
                if (indexCount < 1) fail(ctx, "POINTS 图元索引数量必须 >= 1");
                break;
            case MODE_LINES:
                if (indexCount < 2 || indexCount % 2 !== 0) fail(ctx, `LINES 图元索引数量 ${indexCount} 必须为 >=2 的偶数`);
                break;
            case MODE_LINE_LOOP:
            case MODE_LINE_STRIP:
                if (indexCount < 2) fail(ctx, `线图元索引数量 ${indexCount} 必须 >= 2`);
                break;
            case MODE_TRIANGLES:
                if (indexCount < 3 || indexCount % 3 !== 0) fail(ctx, `TRIANGLES 图元索引数量 ${indexCount} 必须为 >=3 的 3 的倍数`);
                break;
            case MODE_TRIANGLE_STRIP:
            case MODE_TRIANGLE_FAN:
                if (indexCount < 3) fail(ctx, `三角带/扇图元索引数量 ${indexCount} 必须 >= 3`);
                break;
        }

        const materialName = this.resolvePrimitiveMaterial(raw, ctx);

        const targets: ParsedPrimitiveTarget[] = [];
        for (let t = 0; t < rawTargets.length; t++) {
            const targetRaw = rawTargets[t];
            if (!isRecord(targetRaw)) fail(`${ctx}.targets[${t}]`, "必须是对象");
            for (const semantic of Object.keys(targetRaw)) {
                const idx = readIndex(targetRaw[semantic], rawAccessors.length, `${ctx}.targets[${t}].${semantic}`);
                this.reader.getLayout(idx);
            }
            const target: ParsedPrimitiveTarget = {};
            if (targetRaw.POSITION !== undefined) {
                target.positions = this.readFloatAttribute(targetRaw.POSITION, "VEC3", vertexCount, `${ctx}.targets[${t}].POSITION`);
            }
            if (targetRaw.NORMAL !== undefined) {
                target.normals = this.readFloatAttribute(targetRaw.NORMAL, "VEC3", vertexCount, `${ctx}.targets[${t}].NORMAL`);
            }
            if (targetRaw.TANGENT !== undefined) {
                const tangentLayout = this.reader.getLayout(targetRaw.TANGENT);
                if (tangentLayout.type === "VEC3") {
                    // glTF 2.0 规范：morph target 的 TANGENT 为 VEC3（w 分量不能位移），
                    // 按核心 MorphTarget 契约展开为每顶点 4 float，w 增量填 0。
                    const vec3 = this.readFloatAttribute(targetRaw.TANGENT, "VEC3", vertexCount, `${ctx}.targets[${t}].TANGENT`);
                    const expanded = new Float32Array(vertexCount * 4);
                    for (let v = 0; v < vertexCount; v++) {
                        expanded[v * 4] = vec3[v * 3];
                        expanded[v * 4 + 1] = vec3[v * 3 + 1];
                        expanded[v * 4 + 2] = vec3[v * 3 + 2];
                        expanded[v * 4 + 3] = 0;
                    }
                    target.tangents = expanded;
                } else if (tangentLayout.type === "VEC4") {
                    target.tangents = this.readFloatAttribute(targetRaw.TANGENT, "VEC4", vertexCount, `${ctx}.targets[${t}].TANGENT`);
                } else {
                    fail(`${ctx}.targets[${t}].TANGENT`, `accessor[${targetRaw.TANGENT}] 类型必须为 VEC3（glTF 规范）或 VEC4，实际 ${tangentLayout.type}`);
                }
            }
            targets.push(target);
        }

        // 缺失 NORMAL/TANGENT 生成（源数据优先；仅三角图元）。
        let generatedNormals = false;
        let generatedTangents = false;
        if (isTriangleMode(mode)) {
            if (normals === undefined && this.generateNormals) {
                const geom: GenerationGeometry = {
                    mode,
                    vertexCount,
                    positions,
                    ...(normals ? { normals } : {}),
                    ...(tangents ? { tangents } : {}),
                    uvs,
                    ...(colors ? { colors } : {}),
                    ...(colorAlphas ? { colorAlphas } : {}),
                    indices,
                    influences,
                    targets
                };
                if (this.normalMode === "flat") {
                    const generated = generateFlatNormals(geom);
                    mode = generated.mode;
                    vertexCount = generated.vertexCount;
                    positions = generated.positions;
                    normals = generated.normals;
                    tangents = generated.tangents;
                    uvs = generated.uvs;
                    colors = generated.colors;
                    colorAlphas = generated.colorAlphas;
                    indices = generated.indices;
                    influences = generated.influences;
                    for (let t = 0; t < generated.targets.length; t++) targets[t] = generated.targets[t];
                } else {
                    const generated = generateSmoothNormals(geom);
                    normals = generated.normals;
                }
                generatedNormals = true;
                this.generatedNormalsCount++;
            }
            if (tangents === undefined && this.generateTangents && normals !== undefined) {
                const generated = generateTangents({
                    mode,
                    vertexCount,
                    positions,
                    normals,
                    ...(tangents ? { tangents } : {}),
                    uvs,
                    ...(colors ? { colors } : {}),
                    ...(colorAlphas ? { colorAlphas } : {}),
                    indices,
                    influences,
                    targets
                });
                if (generated) {
                    tangents = generated;
                    generatedTangents = true;
                    this.generatedTangentsCount++;
                }
            }
        }
        if (generatedNormals || generatedTangents) {
            attributeBytes = estimateAttributeBytes({
                vertices: vertexCount,
                hasNormals: normals !== undefined,
                hasTangents: tangents !== undefined,
                hasColors: colors !== undefined,
                hasColorAlphas: colorAlphas !== undefined,
                uvSetCount: uvs.size,
                morphPositions: targets.map(t => t.positions !== undefined),
                morphNormals: targets.map(t => t.normals !== undefined),
                morphTangents: targets.map(t => t.tangents !== undefined),
                hasInfluences: influences !== null,
                totalInfluences: influences ? influences.jointIndices.length : 0
            });
            if (this.outputAttributeBytes + attributeBytes > this.maxTotalAttributeBytes) {
                fail(ctx, `输出属性字节累计 ${this.outputAttributeBytes + attributeBytes} 超过模型上限 ${this.maxTotalAttributeBytes}（可通过 options.maxTotalAttributeBytes 调整）`);
            }
            if (this.outputVertexCount + vertexCount > this.maxTotalVertices) {
                fail(ctx, `顶点数 ${this.outputVertexCount + vertexCount} 超过模型上限 ${this.maxTotalVertices}（可通过 options.maxTotalVertices 调整）`);
            }
        }

        this.reader.setExternalAccessorValues();
        return {
            mode,
            materialName,
            vertexCount,
            attributeBytes,
            positions,
            normals,
            tangents,
            uvs,
            colors,
            colorAlphas,
            indices,
            influences,
            targets,
            extensions: isRecord(raw.extensions) ? raw.extensions as Record<string, any> : undefined,
            dracoDecoded,
            dracoFallbackUsed,
            ...(generatedNormals ? { generatedNormals: true } : {}),
            ...(generatedTangents ? { generatedTangents: true } : {})
        };
    }

    /**
     * 获取或创建网格的可复用输出模板，并聚合 Draco、meshopt 与 XMP 元信息。
     * @param meshIndex 网格在 meshes 数组中的索引。
     * @returns 尚未按实例烘焙变换的网格模板。
     */
    private getMeshTemplate(meshIndex: number): MeshTemplate {
        const cached = this.meshTemplateCache.get(meshIndex);
        if (cached) return cached;
        const meta = this.getMeshMeta(meshIndex);
        this.preflightMeshAttributeBudget(meshIndex, meta);
        const rawMesh = meta.raw;
        const primitives: ParsedPrimitive[] = [];
        let dracoFallbackUsed = false;
        let dracoDecoded = false;
        let meshoptDecoded = false;
        for (let p = 0; p < rawMesh.primitives.length; p++) {
            const primRaw = rawMesh.primitives[p];
            const parsed = this.parsePrimitive(meshIndex, p, meta);
            if (parsed.dracoFallbackUsed) dracoFallbackUsed = true;
            if (parsed.dracoDecoded) dracoDecoded = true;
            if (!meshoptDecoded && isRecord(primRaw) && isRecord(primRaw.attributes)) {
                const accessorIndices: unknown[] = [...Object.values(primRaw.attributes)];
                if (primRaw.indices !== undefined) accessorIndices.push(primRaw.indices);
                if (Array.isArray(primRaw.targets)) {
                    for (const target of primRaw.targets) {
                        if (isRecord(target)) accessorIndices.push(...Object.values(target));
                    }
                }
                for (const accessorIndex of accessorIndices) {
                    if (!isSafeInt(accessorIndex) || accessorIndex < 0) continue;
                    try {
                        const layout = this.reader.getLayout(accessorIndex);
                        if (layout.bufferView !== undefined && this.reader.getBufferView(layout.bufferView).meshoptDecoded) {
                            meshoptDecoded = true;
                            break;
                        }
                    } catch { /* parsePrimitive 已校验过 accessor。 */ }
                }
            }
            primitives.push(parsed);
        }
        const template = this.assembleMeshTemplate(meta, primitives);
        const meshXmp = this.getXmpPacket(`meshes:${meshIndex}`);
        if (meshXmp) {
            (template.mesh as any).xmpPacketIndex = meshXmp.index;
            (template.mesh as any).xmp = meshXmp.packet;
        }
        const compressionExtensions: string[] = [];
        if (dracoDecoded) compressionExtensions.push("KHR_draco_mesh_compression");
        if (meshoptDecoded) compressionExtensions.push("EXT_meshopt_compression");
        if (compressionExtensions.length > 0) {
            (template.mesh as any).compressionExtensions = compressionExtensions;
            (template.mesh as any).compression = compressionExtensions[0];
        }
        if (dracoFallbackUsed) {
            (template.mesh as any).compressionFallback = "KHR_draco_mesh_compression";
        }
        this.meshTemplateCache.set(meshIndex, template);
        return template;
    }

    /**
     * 将多个已解析图元合并成单个 Mesh，保留材质索引、UV 通道、morph 与蒙皮数据。
     * @param meta 所属 glTF 网格元数据。
     * @param primitives 按 mesh.primitives 顺序解析出的图元列表。
     * @returns 合并后的网格模板。
     */
    private assembleMeshTemplate(meta: MeshMeta, primitives: ParsedPrimitive[]): MeshTemplate {
        let totalVertices = 0;
        let estimatedFeatures = 0;
        for (const prim of primitives) {
            totalVertices += prim.vertexCount;
            const len = prim.indices.length;
            switch (prim.mode) {
                case MODE_TRIANGLES: estimatedFeatures += Math.floor(len / 3); break;
                case MODE_TRIANGLE_STRIP:
                case MODE_TRIANGLE_FAN: estimatedFeatures += Math.max(0, len - 2); break;
                case MODE_LINES: estimatedFeatures += Math.floor(len / 2); break;
                case MODE_LINE_LOOP:
                case MODE_LINE_STRIP: estimatedFeatures += 1; break;
                case MODE_POINTS: estimatedFeatures += len; break;
            }
        }
        if (totalVertices > this.maxTotalVertices) {
            fail(`mesh[${meta.index}]`, `顶点数 ${totalVertices} 超过模型上限 ${this.maxTotalVertices}（可通过 options.maxTotalVertices 调整）`);
        }
        if (estimatedFeatures > this.maxTotalTriangles) {
            fail(`mesh[${meta.index}]`, `三角形/图元元素数 ${estimatedFeatures} 超过模型上限 ${this.maxTotalTriangles}（可通过 options.maxTotalTriangles 调整）`);
        }

        const hasNormals = primitives.some(p => p.normals !== undefined);
        const hasTangents = primitives.some(p => p.tangents !== undefined);
        const hasColors = primitives.some(p => p.colors !== undefined);
        const hasColorAlphas = primitives.some(p => p.colorAlphas !== undefined);
        const singlePrim = primitives.length === 1 ? primitives[0] : undefined;

        const uvChannelSet = new Set<number>();
        for (const prim of primitives) {
            for (const channel of prim.uvs.keys()) uvChannelSet.add(channel);
        }
        const uvChannels = [...uvChannelSet].sort((a, b) => a - b);
        if (uvChannels.length > this.maxUVSets) {
            fail(`mesh[${meta.index}]`, `TEXCOORD 集合总数 ${uvChannels.length} 超过上限 ${this.maxUVSets}（可通过 options.maxUVSets 调整）`);
        }
        const morphPositions: boolean[] = [];
        const morphNormals: boolean[] = [];
        const morphTangents: boolean[] = [];
        for (let t = 0; t < meta.targetCount; t++) {
            morphPositions.push(primitives.some(p => p.targets[t]?.positions !== undefined));
            morphNormals.push(primitives.some(p => p.targets[t]?.normals !== undefined));
            morphTangents.push(primitives.some(p => p.targets[t]?.tangents !== undefined));
        }
        let totalInfluences = 0;
        for (const prim of primitives) {
            if (prim.influences) totalInfluences += prim.influences.jointIndices.length;
        }
        const hasInfluencesAny = primitives.some(p => p.influences !== null);
        const attributeBytes = estimateAttributeBytes({
            vertices: totalVertices,
            hasNormals,
            hasTangents,
            hasColors,
            hasColorAlphas,
            uvSetCount: uvChannels.length,
            morphPositions,
            morphNormals,
            morphTangents,
            hasInfluences: hasInfluencesAny,
            totalInfluences
        });
        if (this.outputAttributeBytes + attributeBytes > this.maxTotalAttributeBytes) {
            fail(`mesh[${meta.index}]`, `输出属性字节累计 ${this.outputAttributeBytes + attributeBytes} 超过模型上限 ${this.maxTotalAttributeBytes}（可通过 options.maxTotalAttributeBytes 调整）`);
        }

        const vertices = new Float32Array(totalVertices * 4);
        let normals: Float32Array | undefined;
        let tangents: Float32Array | undefined;
        if (singlePrim) {
            // 单图元网格：reader 新分配的法线/切线可直接移交所有权；零拷贝视图则复制一份，
            // 保持“输出数组不与输入缓冲或其它网格共享可变缓冲区”的契约。
            normals = singlePrim.normals
                ? (this.reader.takeOwnedAccessorValue(singlePrim.normals) ? singlePrim.normals : singlePrim.normals.slice())
                : undefined;
            tangents = singlePrim.tangents
                ? (this.reader.takeOwnedAccessorValue(singlePrim.tangents) ? singlePrim.tangents : singlePrim.tangents.slice())
                : undefined;
        } else {
            normals = hasNormals ? new Float32Array(totalVertices * 3) : undefined;
            tangents = hasTangents ? new Float32Array(totalVertices * 4) : undefined;
        }
        // 单图元网格中颜色数组由 parsePrimitive 新建且只属于当前解析结果，可直接接管，
        // 省去一次整段拷贝；多图元仍需按顶点偏移拼接。
        const colors = singlePrim
            ? singlePrim.colors
            : hasColors ? new Float32Array(totalVertices * 3) : undefined;
        const colorAlphas = singlePrim
            ? singlePrim.colorAlphas
            : hasColors && hasColorAlphas ? new Float32Array(totalVertices).fill(1) : undefined;
        const uvArrays = new Map<number, Float32Array>();
        if (singlePrim) {
            for (const channel of uvChannels) {
                const source = singlePrim.uvs.get(channel)!;
                uvArrays.set(channel, this.reader.takeOwnedAccessorValue(source) ? source : source.slice());
            }
        } else {
            for (const channel of uvChannels) uvArrays.set(channel, new Float32Array(totalVertices * 2));
        }

        let baseVertex = 0;
        for (const prim of primitives) {
            const vertexCount = prim.vertexCount;
            const positions = prim.positions;
            for (let v = 0, src = 0, dst = baseVertex * 4; v < vertexCount; v++, src += 3, dst += 4) {
                vertices[dst] = positions[src];
                vertices[dst + 1] = positions[src + 1];
                vertices[dst + 2] = positions[src + 2];
                vertices[dst + 3] = 1;
            }
            if (!singlePrim) {
                if (normals && prim.normals) normals.set(prim.normals, baseVertex * 3);
                if (tangents && prim.tangents) tangents.set(prim.tangents, baseVertex * 4);
                if (colors && prim.colors) colors.set(prim.colors, baseVertex * 3);
                if (colorAlphas && prim.colorAlphas) colorAlphas.set(prim.colorAlphas, baseVertex);
                for (const [channel, uvs] of prim.uvs) {
                    uvArrays.get(channel)!.set(uvs, baseVertex * 2);
                }
            }
            baseVertex += vertexCount;
        }

        const primaryChannel = uvChannels.length > 0 ? (uvChannels.includes(0) ? 0 : uvChannels[0]) : undefined;
        const primaryUVs = primaryChannel !== undefined ? uvArrays.get(primaryChannel) : undefined;

        let faceCapacity = 0;
        for (const prim of primitives) {
            if (prim.mode === MODE_TRIANGLES) faceCapacity += Math.floor(prim.indices.length / 3);
            else if (prim.mode === MODE_TRIANGLE_STRIP || prim.mode === MODE_TRIANGLE_FAN) {
                faceCapacity += Math.max(0, prim.indices.length - 2);
            }
        }
        const faces: Face[] = [];
        // 全部三角面的索引写入同一连续缓冲区，再以 subarray 标出每个面的 3 个索引；
        // 避免每个三角面都单独分配一个 Uint32Array + ArrayBuffer，同时各面区间互不重叠。
        const faceIndexBuffer = new Uint32Array(faceCapacity * 3);
        let faceIndexCursor = 0;
        const points: number[][] = [];
        const lines: number[][] = [];
        const lineMaterials: Array<string | undefined> = [];
        const pointMaterials: Array<string | undefined> = [];
        const primitiveInfos: PrimitiveInfoRecord[] = [];

        let offset = 0;
        for (let p = 0; p < primitives.length; p++) {
            const prim = primitives[p];
            const material = prim.materialName;
            const hasUV = primaryChannel !== undefined && prim.uvs.has(primaryChannel);
            const hasN = prim.normals !== undefined;
            const hasT = prim.tangents !== undefined;
            const hasC = prim.colors !== undefined;
            const faceStart = faces.length;
            const lineStart = lines.length;
            const pointStart = points.length;

            const addFace =
                /**
                 * 添加一个引用图元局部顶点序号的三角面，并设置可用的属性索引与材质。
                 * @param a 三角面第一个顶点的图元局部索引。
                 * @param b 三角面第二个顶点的图元局部索引。
                 * @param c 三角面第三个顶点的图元局部索引。
                 * @returns 无返回值，直接追加到 faces 数组。
                 */
                (a: number, b: number, c: number): void => {
                const ia = offset + a;
                const ib = offset + b;
                const ic = offset + c;
                const base = faceIndexCursor;
                faceIndexBuffer[base] = ia;
                faceIndexBuffer[base + 1] = ib;
                faceIndexBuffer[base + 2] = ic;
                faceIndexCursor = base + 3;
                const triangleIndices = faceIndexBuffer.subarray(base, base + 3);
                const face: any = {
                    vertexIndices: triangleIndices,
                    textureIndices: hasUV ? triangleIndices : EMPTY_INDEX_ARRAY,
                    normalIndices: hasN ? triangleIndices : EMPTY_INDEX_ARRAY,
                    tangentIndices: hasT ? triangleIndices : EMPTY_INDEX_ARRAY
                };
                if (hasC) face.colorIndices = triangleIndices;
                if (material !== undefined) face.material = material;
                faces.push(face as Face);
            };

            if (prim.mode === MODE_TRIANGLES) {
                for (let i = 0; i < prim.indices.length; i += 3) {
                    addFace(prim.indices[i], prim.indices[i + 1], prim.indices[i + 2]);
                }
            } else if (prim.mode === MODE_TRIANGLE_STRIP) {
                for (let i = 0; i + 2 < prim.indices.length; i++) {
                    if (i % 2 === 0) addFace(prim.indices[i], prim.indices[i + 1], prim.indices[i + 2]);
                    else addFace(prim.indices[i + 1], prim.indices[i], prim.indices[i + 2]);
                }
            } else if (prim.mode === MODE_TRIANGLE_FAN) {
                for (let i = 1; i + 1 < prim.indices.length; i++) {
                    addFace(prim.indices[0], prim.indices[i], prim.indices[i + 1]);
                }
            } else if (prim.mode === MODE_LINES) {
                for (let i = 0; i < prim.indices.length; i += 2) {
                    lines.push([offset + prim.indices[i], offset + prim.indices[i + 1]]);
                    lineMaterials.push(material);
                }
            } else if (prim.mode === MODE_LINE_STRIP) {
                const line: number[] = [];
                for (let i = 0; i < prim.indices.length; i++) line.push(offset + prim.indices[i]);
                lines.push(line);
                lineMaterials.push(material);
            } else if (prim.mode === MODE_LINE_LOOP) {
                const line: number[] = [];
                for (let i = 0; i < prim.indices.length; i++) line.push(offset + prim.indices[i]);
                if (line.length >= 2 && line[line.length - 1] !== line[0]) line.push(line[0]);
                lines.push(line);
                lineMaterials.push(material);
            } else if (prim.mode === MODE_POINTS) {
                for (let i = 0; i < prim.indices.length; i++) {
                    points.push([offset + prim.indices[i]]);
                    pointMaterials.push(material);
                }
            }

            const info: PrimitiveInfoRecord = {
                primitive: p,
                mode: prim.mode,
                vertexOffset: offset,
                vertexCount: prim.vertexCount,
                material,
                faceStart,
                faceCount: faces.length - faceStart,
                lineStart,
                lineCount: lines.length - lineStart,
                pointStart,
                pointCount: points.length - pointStart
            };
            if (prim.extensions !== undefined) info.extensions = clonePlainData(prim.extensions);
            primitiveInfos.push(info);
            offset += prim.vertexCount;
        }

        let meshType: GeometryType;
        if (faces.length > 0) meshType = GeometryType.Mesh;
        else if (lines.length > 0 && points.length === 0) meshType = GeometryType.Line;
        else if (points.length > 0 && lines.length === 0) meshType = GeometryType.Point;
        else if (lines.length === 0 && points.length === 0) meshType = GeometryType.Mesh;
        else meshType = GeometryType.Mesh;

        const mesh: Mesh = {
            type: meshType,
            name: meta.name,
            vertices,
            faces,
            points,
            lines,
            curves: [],
            curves2D: [],
            surfaces: [],
            connectivities: [],
            specialCurves: [],
            specialPoints: []
        };
        if (isRecord(meta.raw.extensions)) {
            (mesh as any).extensions = clonePlainData(meta.raw.extensions);
        }
        if (primaryUVs) {
            mesh.textureCoordinates = primaryUVs;
            mesh.uvSetName = `TEXCOORD_${primaryChannel}`;
        }
        if (uvChannels.length > 1) {
            const uvSets: UVSet[] = uvChannels.map(channel => ({
                name: `TEXCOORD_${channel}`,
                textureCoordinates: uvArrays.get(channel)!
            }));
            mesh.uvSets = uvSets;
        }
        if (uvChannels.length > 0) {
            (mesh as any).uvSetChannels = uvChannels.slice();
        }
        if (normals) mesh.normals = normals;
        if (tangents) mesh.tangents = tangents;
        if (normals && primitives.some(p => p.generatedNormals)) (mesh as any).normalsGenerated = true;
        if (tangents && primitives.some(p => p.generatedTangents)) (mesh as any).tangentsGenerated = true;
        if (colors) {
            mesh.colors = colors;
            if (colorAlphas) mesh.colorAlphas = colorAlphas;
        }
        if (lines.length > 0) (mesh as any).lineMaterials = lineMaterials;
        if (points.length > 0) (mesh as any).pointMaterials = pointMaterials;
        (mesh as any).primitiveInfos = primitiveInfos;

        if (meta.targetCount > 0) {
            const morphTargets: MorphTarget[] = [];
            for (let t = 0; t < meta.targetCount; t++) {
                const anyPos = morphPositions[t];
                const anyNorm = morphNormals[t];
                const anyTan = morphTangents[t];
                const positions = anyPos ? new Float32Array(totalVertices * 3) : undefined;
                const normalDeltas = anyNorm ? new Float32Array(totalVertices * 3) : undefined;
                const tangentDeltas = anyTan ? new Float32Array(totalVertices * 4) : undefined;
                let base = 0;
                for (const prim of primitives) {
                    const target = prim.targets[t];
                    if (target?.positions && positions) positions.set(target.positions, base * 3);
                    if (target?.normals && normalDeltas) normalDeltas.set(target.normals, base * 3);
                    if (target?.tangents && tangentDeltas) tangentDeltas.set(target.tangents, base * 4);
                    base += prim.vertexCount;
                }
                const targetName = meta.targetNames?.[t] ?? `target_${t}`;
                const morph: MorphTarget = {
                    name: targetName,
                    channel: targetName,
                    weight: meta.defaultWeights[t] ?? 0
                };
                if (positions) morph.positions = positions;
                if (normalDeltas) morph.normals = normalDeltas;
                if (tangentDeltas) morph.tangents = tangentDeltas;
                morphTargets.push(morph);
            }
            mesh.morphTargets = morphTargets;
        }

        let influences: PrimitiveInfluences | null = null;
        if (hasInfluencesAny) {
            if (singlePrim && singlePrim.influences) {
                // 单图元的 offsets/jointIndices/jointWeights 已按最终顶点顺序完整构造，直接接管。
                influences = singlePrim.influences;
            } else {
                const offsets = new Uint32Array(totalVertices + 1);
                const jointIndices = new Uint32Array(totalInfluences);
                const jointWeights = new Float32Array(totalInfluences);
                let vertexBase = 0;
                let influenceCursor = 0;
                for (const prim of primitives) {
                    if (prim.influences) {
                        for (let v = 0; v < prim.vertexCount; v++) {
                            offsets[vertexBase + v] = influenceCursor;
                            const start = prim.influences.offsets[v];
                            const end = prim.influences.offsets[v + 1];
                            for (let k = start; k < end; k++) {
                                jointIndices[influenceCursor] = prim.influences.jointIndices[k];
                                jointWeights[influenceCursor] = prim.influences.jointWeights[k];
                                influenceCursor++;
                            }
                        }
                    } else {
                        for (let v = 0; v < prim.vertexCount; v++) {
                            offsets[vertexBase + v] = influenceCursor;
                        }
                    }
                    vertexBase += prim.vertexCount;
                }
                offsets[totalVertices] = influenceCursor;
                influences = { offsets, jointIndices, jointWeights };
            }
        }
        const hasSkinAttributes = primitives.length > 0 && primitives.every(p => p.influences !== null);

        return {
            gltfMeshIndex: meta.index,
            mesh,
            attributeBytes,
            influences,
            hasSkinAttributes,
            primitiveInfos
        };
    }

    /**
     * 将节点世界变换烘焙到静态网格的位置、法线、切线及 morph 增量中。
     * @param mesh 要就地变换的网格。
     * @param matrix 行向量约定下展平的 16 分量世界矩阵。
     * @returns 无返回值，直接修改网格及其 morphTargets。
     */
    private bakeMeshTransform(mesh: Mesh, matrix: Float32Array): void {
        // transformMeshInPlace 已负责位置、法线（逆转置）、切线归一化与负行列式 w 翻转。
        transformMeshInPlace(mesh, matrix);
        if (mesh.morphTargets) {
            const m = matrix;
            const nm = normalMatrix3Mat4(matrix);
            const sign = determinantMat4(matrix) < 0 ? -1 : 1;
            for (const target of mesh.morphTargets) {
                if (target.positions) {
                    const arr = target.positions;
                    for (let i = 0; i < arr.length; i += 3) {
                        const x = arr[i], y = arr[i + 1], z = arr[i + 2];
                        arr[i] = x * m[0] + y * m[4] + z * m[8];
                        arr[i + 1] = x * m[1] + y * m[5] + z * m[9];
                        arr[i + 2] = x * m[2] + y * m[6] + z * m[10];
                    }
                }
                if (target.normals) {
                    const arr = target.normals;
                    for (let i = 0; i < arr.length; i += 3) {
                        const x = arr[i], y = arr[i + 1], z = arr[i + 2];
                        arr[i] = x * nm[0] + y * nm[3] + z * nm[6];
                        arr[i + 1] = x * nm[1] + y * nm[4] + z * nm[7];
                        arr[i + 2] = x * nm[2] + y * nm[5] + z * nm[8];
                    }
                }
                if (target.tangents) {
                    const arr = target.tangents;
                    for (let i = 0; i < arr.length; i += 4) {
                        const x = arr[i], y = arr[i + 1], z = arr[i + 2];
                        arr[i] = x * m[0] + y * m[4] + z * m[8];
                        arr[i + 1] = x * m[1] + y * m[5] + z * m[9];
                        arr[i + 2] = x * m[2] + y * m[6] + z * m[10];
                        const w = arr[i + 3];
                        if (Number.isFinite(w)) arr[i + 3] = w * sign;
                    }
                }
            }
        }
    }

    /**
     * 将模板中的局部关节索引重映射为全局骨骼槽位，并为该实例生成 SkinInfo。
     * @param template 图元模板及其蒙皮影响数据。
     * @param skinIndex 节点引用的 glTF 蒙皮索引。
     * @param nodeIndex 引用该蒙皮的节点索引，用于错误定位。
     * @param reuseTemplateInfluences 是否可直接接管模板的蒙皮数组所有权（单实例网格）。
     * @returns 使用全局骨骼信息与实例权重的蒙皮数据。
     */
    private buildMeshSkin(
        template: MeshTemplate,
        skinIndex: number,
        nodeIndex: number,
        reuseTemplateInfluences = false
    ): SkinInfo {
        const skin = this.skins[skinIndex];
        if (!skin) fail(`skin[${skinIndex}]`, "不存在");
        if (!template.hasSkinAttributes || !template.influences) {
            fail(`node[${nodeIndex}]`, `使用 skin[${skinIndex}] 但 mesh[${template.gltfMeshIndex}] 的图元缺少 JOINTS_0/WEIGHTS_0 蒙皮属性`);
        }
        const influences = template.influences;
        const localToGlobal = skin.localToGlobal;
        const jointCount = influences.jointIndices.length;
        const jointOffsets = reuseTemplateInfluences ? influences.offsets : influences.offsets.slice();
        const jointWeights = reuseTemplateInfluences ? influences.jointWeights : influences.jointWeights.slice();
        const jointIndices = reuseTemplateInfluences
            ? influences.jointIndices
            : new Uint32Array(jointCount);
        // 常见 skin 的局部关节到全局槽位是连续等差数列（每个 skin 依次分配连续槽位）；
        // 这种情况只需越界校验与常量偏移，省去逐元素数组查表。
        const localJointCount = localToGlobal.length;
        let affineBase = localJointCount > 0 ? localToGlobal[0] : 0;
        let affine = true;
        for (let j = 1; j < localJointCount; j++) {
            if (localToGlobal[j] !== affineBase + j) {
                affine = false;
                break;
            }
        }
        if (affine) {
            const source = influences.jointIndices;
            const sourceLimit = source.length;
            if (reuseTemplateInfluences && affineBase === 0) {
                for (let k = 0; k < sourceLimit; k++) {
                    const localIndex = source[k];
                    if (localIndex >= localJointCount) {
                        fail(`node[${nodeIndex}]`, `mesh[${template.gltfMeshIndex}] 的 JOINTS 索引 ${localIndex} 越界（skin[${skinIndex}].joints 共 ${localJointCount} 个）`);
                    }
                }
            } else if (affineBase === 0) {
                for (let k = 0; k < sourceLimit; k++) {
                    const localIndex = source[k];
                    if (localIndex >= localJointCount) {
                        fail(`node[${nodeIndex}]`, `mesh[${template.gltfMeshIndex}] 的 JOINTS 索引 ${localIndex} 越界（skin[${skinIndex}].joints 共 ${localJointCount} 个）`);
                    }
                    jointIndices[k] = localIndex;
                }
            } else {
                for (let k = 0; k < sourceLimit; k++) {
                    const localIndex = source[k];
                    if (localIndex >= localJointCount) {
                        fail(`node[${nodeIndex}]`, `mesh[${template.gltfMeshIndex}] 的 JOINTS 索引 ${localIndex} 越界（skin[${skinIndex}].joints 共 ${localJointCount} 个）`);
                    }
                    jointIndices[k] = localIndex + affineBase;
                }
            }
            return {
                joints: this.globalJointInfos.map(joint => ({ ...joint })),
                jointOffsets,
                jointIndices,
                jointWeights
            };
        }
        for (let k = 0; k < jointIndices.length; k++) {
            const localIndex = influences.jointIndices[k];
            if (localIndex >= localJointCount) {
                fail(`node[${nodeIndex}]`, `mesh[${template.gltfMeshIndex}] 的 JOINTS 索引 ${localIndex} 越界（skin[${skinIndex}].joints 共 ${localJointCount} 个）`);
            }
            jointIndices[k] = localToGlobal[localIndex];
        }
        return {
            joints: this.globalJointInfos.map(joint => ({ ...joint })),
            jointOffsets,
            jointIndices,
            jointWeights
        };
    }

    /**
     * 按节点实例生成输出网格，处理模板克隆、morph 权重、蒙皮或静态变换烘焙。
     * @param meta 节点引用的网格元数据。
     * @param worldTransform 节点或实例的世界变换矩阵。
     * @param skinIndex 可选的 glTF 蒙皮索引。
     * @param nodeIndex 所属节点索引，用于错误定位。
     * @param nodeWeights 可选的节点级 morph 权重。
     * @returns 输出网格，以及 SceneNode 应使用的网格世界矩阵。
     */
    private createMeshInstance(
        meta: MeshMeta,
        worldTransform: Float32Array,
        skinIndex: number | undefined,
        nodeIndex: number,
        nodeWeights?: number[]
    ): {
        /** 已完成变换或蒙皮绑定的输出网格。 */
        mesh: Mesh;
        /** 与输出网格配套的 SceneNode.meshWorldTransform。 */
        meshWorldTransform: Float32Array;
    } {
        const template = this.getMeshTemplate(meta.index);
        const addVertices = template.mesh.vertices.length / 4;
        const addFeatures = template.mesh.faces.length + template.mesh.lines.length + template.mesh.points.length;
        if (this.outputVertexCount + addVertices > this.maxTotalVertices) {
            fail(`mesh[${meta.index}]`, `输出顶点总数 ${this.outputVertexCount + addVertices} 超过模型上限 ${this.maxTotalVertices}（可通过 options.maxTotalVertices 调整）`);
        }
        if (this.outputTriangleCount + addFeatures > this.maxTotalTriangles) {
            fail(`mesh[${meta.index}]`, `输出三角形/图元元素总数 ${this.outputTriangleCount + addFeatures} 超过模型上限 ${this.maxTotalTriangles}（可通过 options.maxTotalTriangles 调整）`);
        }
        const addAttributeBytes = template.attributeBytes;
        if (this.outputAttributeBytes + addAttributeBytes > this.maxTotalAttributeBytes) {
            fail(`mesh[${meta.index}]`, `输出属性字节累计 ${this.outputAttributeBytes + addAttributeBytes} 超过模型上限 ${this.maxTotalAttributeBytes}（可通过 options.maxTotalAttributeBytes 调整）`);
        }
        this.outputVertexCount += addVertices;
        this.outputTriangleCount += addFeatures;
        this.outputAttributeBytes += addAttributeBytes;
        // 仅被单个节点实例化的 mesh 可直接接管模板，避免常见单实例场景复制全部顶点/面数组；
        // 多实例共享同一 glTF mesh 时保持模板不可变，为每个实例独立 clone。
        const singleInstance = (this.meshInstanceCounts.get(meta.index) ?? 1) <= 1;
        const clone: any = singleInstance
            ? template.mesh
            : cloneMesh(template.mesh, template.mesh.name);

        if (clone.morphTargets) {
            const weights = nodeWeights ?? meta.defaultWeights;
            for (let t = 0; t < clone.morphTargets.length; t++) {
                clone.morphTargets[t].weight = weights[t] ?? 0;
            }
        }

        let meshWorldTransform: Float32Array;
        if (skinIndex !== undefined) {
            clone.skin = this.buildMeshSkin(template, skinIndex, nodeIndex, singleInstance);
            meshWorldTransform = identityMat4();
        } else {
            meshWorldTransform = cloneMat4(worldTransform);
            if (!isIdentityMat4(worldTransform)) {
                this.bakeMeshTransform(clone, worldTransform);
            }
        }
        return { mesh: clone as Mesh, meshWorldTransform };
    }

    /**
     * 将可达节点和孤立网格实例化到 Model，并展开 EXT_mesh_gpu_instancing 实例。
     * @param model 接收网格、节点与孤立网格摘要的目标模型。
     * @returns 无返回值，直接更新模型及构建器实例统计。
     */
    private instantiateMeshes(model: Model): void {
        const rawMeshes = Array.isArray(this.doc.meshes) ? this.doc.meshes : [];
        const rawNodesAll = Array.isArray(this.doc.nodes) ? this.doc.nodes : [];
        const referencedMeshes = new Set<number>();
        for (const rawNode of rawNodesAll) {
            if (isRecord(rawNode) && rawNode.mesh !== undefined) referencedMeshes.add(rawNode.mesh);
        }
        this.meshInstanceCounts = new Map<number, number>();
        const bumpInstanceCount =
            /**
             * 累加指定 glTF 网格的预计实例数量。
             * @param meshIndex 网格在 meshes 数组中的索引。
             * @param count 本次增加的实例数量。
             * @returns 无返回值，更新 meshInstanceCounts。
             */
            (meshIndex: number, count: number): void => {
            this.meshInstanceCounts.set(meshIndex, (this.meshInstanceCounts.get(meshIndex) ?? 0) + count);
        };
        for (const nodeIndex of this.reachableNodes) {
            const node = this.nodes[nodeIndex];
            const gltfMesh = node.gltfMesh;
            if (gltfMesh !== undefined) bumpInstanceCount(gltfMesh, node.instancing?.count ?? 1);
        }
        for (let meshIndex = 0; meshIndex < rawMeshes.length; meshIndex++) {
            if (!referencedMeshes.has(meshIndex)) bumpInstanceCount(meshIndex, 1);
        }
        this.instancingGroups = [];
        for (const nodeIndex of this.reachableNodes) {
            const node = this.nodes[nodeIndex];
            if (node.gltfMesh === undefined) continue;
            const meta = this.getMeshMeta(node.gltfMesh);
            const sceneNode = this.sceneNodes[nodeIndex];
            if (node.instancing) {
                // EXT_mesh_gpu_instancing：host 节点保留层级/动画目标身份，不直接持有 meshIndex；
                // 每个实例生成独立 SceneNode（parent = host，local = 实例 TRS，world = 实例 TRS * host.world）
                // 与独立克隆 Mesh（静态实例已烘焙世界变换；蒙皮实例保持绑定空间）。
                const data = node.instancing;
                const outputNodeIndices: number[] = [];
                const outputMeshIndices: number[] = [];
                (sceneNode as any).instanced = true;
                (sceneNode as any).instanceCount = data.count;
                if (sceneNode.type === "Mesh") {
                    sceneNode.type = node.gltfCamera !== undefined ? "Camera" : "Node";
                }
                for (let k = 0; k < data.count; k++) {
                    const tx = data.translations ? data.translations[k * 3] : 0;
                    const ty = data.translations ? data.translations[k * 3 + 1] : 0;
                    const tz = data.translations ? data.translations[k * 3 + 2] : 0;
                    const qx = data.rotations ? data.rotations[k * 4] : 0;
                    const qy = data.rotations ? data.rotations[k * 4 + 1] : 0;
                    const qz = data.rotations ? data.rotations[k * 4 + 2] : 0;
                    const qw = data.rotations ? data.rotations[k * 4 + 3] : 1;
                    const sx = data.scales ? data.scales[k * 3] : 1;
                    const sy = data.scales ? data.scales[k * 3 + 1] : 1;
                    const sz = data.scales ? data.scales[k * 3 + 2] : 1;
                    const instanceLocal = trsMat4([tx, ty, tz], [qx, qy, qz, qw], [sx, sy, sz]);
                    const instanceWorld = multiplyMat4(instanceLocal, node.world);
                    const instance = this.createMeshInstance(
                        meta,
                        instanceWorld,
                        node.gltfSkin,
                        node.index,
                        node.weights
                    );
                    const outMeshIndex = model.meshes.length;
                    model.meshes.push(instance.mesh);
                    const outNodeIndex = this.sceneNodes.length;
                    const instNode: SceneNode = {
                        id: `${nodeIndex}:instance:${k}`,
                        name: `${node.name}_instance_${k}`,
                        type: "Mesh",
                        parent: nodeIndex,
                        localTransform: instanceLocal,
                        worldTransform: cloneMat4(instanceWorld),
                        meshIndex: outMeshIndex,
                        meshWorldTransform: instance.meshWorldTransform
                    };
                    const anyInst = instNode as any;
                    anyInst.gltfNodeIndex = nodeIndex;
                    anyInst.instanceOf = nodeIndex;
                    anyInst.instanceIndex = k;
                    anyInst.instanceCount = data.count;
                    anyInst.gltfMeshIndex = node.gltfMesh;
                    if (node.gltfSkin !== undefined) anyInst.gltfSkinIndex = node.gltfSkin;
                    if ((sceneNode as any).extensions !== undefined) anyInst.extensions = clonePlainData((sceneNode as any).extensions);
                    if ((sceneNode as any).xmpPacketIndex !== undefined) {
                        anyInst.xmpPacketIndex = (sceneNode as any).xmpPacketIndex;
                        anyInst.xmp = clonePlainData((sceneNode as any).xmp);
                    }
                    this.sceneNodes.push(instNode);
                    outputNodeIndices.push(outNodeIndex);
                    outputMeshIndices.push(outMeshIndex);
                }
                (sceneNode as any).instanceNodes = outputNodeIndices.slice();
                (sceneNode as any).instanceMeshes = outputMeshIndices.slice();
                this.instancingGroups.push({
                    nodeIndex,
                    nodeName: node.name,
                    gltfMeshIndex: node.gltfMesh,
                    ...(node.gltfSkin !== undefined ? { gltfSkinIndex: node.gltfSkin } : {}),
                    instanceCount: data.count,
                    outputNodeIndices,
                    outputMeshIndices,
                    ...(data.customAttributes ? { customAttributes: Object.keys(data.customAttributes) } : {})
                });
                continue;
            }
            const instance = this.createMeshInstance(
                meta,
                node.world,
                node.gltfSkin,
                node.index,
                node.weights
            );
            const meshIndex = model.meshes.length;
            model.meshes.push(instance.mesh);
            sceneNode.meshIndex = meshIndex;
            sceneNode.meshWorldTransform = instance.meshWorldTransform;
        }

        this.orphanMeshIndices = [];
        for (let meshIndex = 0; meshIndex < rawMeshes.length; meshIndex++) {
            if (referencedMeshes.has(meshIndex)) continue;
            const meta = this.getMeshMeta(meshIndex);
            const identity = identityMat4();
            const instance = this.createMeshInstance(meta, identity, undefined, -1);
            const outputMeshIndex = model.meshes.length;
            model.meshes.push(instance.mesh);
            const synthetic: SceneNode = {
                id: `mesh:${meshIndex}`,
                name: meta.name,
                type: "Mesh",
                parent: -1,
                localTransform: identityMat4(),
                worldTransform: identityMat4(),
                meshIndex: outputMeshIndex,
                meshWorldTransform: instance.meshWorldTransform
            };
            (synthetic as any).orphan = true;
            (synthetic as any).gltfMeshIndex = meshIndex;
            this.sceneNodes.push(synthetic);
            this.orphanMeshIndices.push(meshIndex);
        }
        if (this.sceneNodes.length > 0) model.nodes = this.sceneNodes;
    }

    // ---------------------------------------------------------------------
    // 动画
    // ---------------------------------------------------------------------

    /**
     * 根据解析后的 animation pointer 目标生成元数据中的目标标识与名称。
     * @param res 已解析的 animation pointer 目标描述。
     * @returns 目标 ID 与可选的可读名称。
     */
    private describePointerTarget(res: ResolvedAnimationPointer): {
        /** 供输出元数据使用的稳定目标标识。 */
        targetId: string;
        /** 目标节点、材质、相机或灯光的可读名称。 */
        targetName?: string;
    } {
        if (res.nodeIndex !== undefined) {
            const node = this.nodes[res.nodeIndex];
            return { targetId: String(res.nodeIndex), ...(node ? { targetName: node.name } : {}) };
        }
        if (res.materialIndex !== undefined) {
            const name = this.materialNames[res.materialIndex] ?? `Material_${res.materialIndex}`;
            return { targetId: name, targetName: name };
        }
        if (res.cameraIndex !== undefined) {
            const rawCameras = Array.isArray(this.doc.cameras) ? this.doc.cameras : [];
            const raw = rawCameras[res.cameraIndex];
            const name = isRecord(raw) && typeof raw.name === "string" && raw.name.length > 0
                ? raw.name : `Camera_${res.cameraIndex}`;
            return { targetId: String(res.cameraIndex), targetName: name };
        }
        if (res.lightIndex !== undefined) {
            const topExt = isRecord(this.doc.extensions) ? this.doc.extensions.KHR_lights_punctual : undefined;
            const rawLights = isRecord(topExt) && Array.isArray(topExt.lights) ? topExt.lights : [];
            const raw = rawLights[res.lightIndex];
            const name = isRecord(raw) && typeof raw.name === "string" && raw.name.length > 0
                ? raw.name : `Light_${res.lightIndex}`;
            return { targetId: String(res.lightIndex), targetName: name };
        }
        return { targetId: res.pointer };
    }

    /**
     * 解析全部动画采样器与通道，生成节点、骨骼、morph 权重及属性指针轨道。
     * @param model 接收 animationClips 与蒙皮动画片段的目标模型。
     * @returns 无返回值，结果写入模型和 animation pointer 元数据缓存。
     */
    private buildAnimations(model: Model): void {
        const rawAnimations = Array.isArray(this.doc.animations) ? this.doc.animations : [];
        const rawAccessors = Array.isArray(this.doc.accessors) ? this.doc.accessors : [];
        const rawNodes = Array.isArray(this.doc.nodes) ? this.doc.nodes : [];
        const clips: { [name: string]: AnimationClip } = {};
        const usedNames = new Set<string>();
        this.animationPointerSummary = [];
        this.animationPointerTotal = 0;

        /** 已读取并校验时间与数值数据的动画采样器。 */
        interface DecodedSampler {
            /** 采样器采用的插值方式。 */
            interpolation: "LINEAR" | "STEP" | "CUBICSPLINE";
            /** 按升序排列的关键帧时间数组。 */
            times: Float32Array;
            /** 按 glTF 布局展平的采样器输出数值。 */
            values: Float32Array;
            /** 输出 accessor 的完整布局描述。 */
            outputLayout: ReturnType<GLTFAccessorReader["getLayout"]>;
        }
        /** 等待写入属性轨道的 animation pointer 通道临时记录。 */
        interface PointerChannelTemp {
            /** 通道在 animation.channels 中的索引。 */
            channelIndex: number;
            /** 原始 JSON Pointer 字符串。 */
            pointer: string;
            /** 解析后的指针目标与静态语义。 */
            resolved: ResolvedAnimationPointer;
            /** 该通道复用的已解码采样器。 */
            sampler: DecodedSampler;
            /** 每个关键帧的逻辑输出分量数。 */
            componentCount: number;
            /** 指针输出 accessor 的类型。 */
            outputType: "SCALAR" | "VEC2" | "VEC3" | "VEC4";
            /** 目标是否为需要四元数插值的旋转值。 */
            isQuaternion: boolean;
        }
        /** 单个节点通过指针通道驱动的 weights 整体与单元素轨道。 */
        interface PointerWeightsTemp {
            /** 指向整个 weights 数组的通道。 */
            full?: RawAnimationChannel;
            /** 以 morph target 索引为键的单元素通道。 */
            elements: Map<number, RawAnimationChannel>;
        }

        for (let a = 0; a < rawAnimations.length; a++) {
            const ctx = `animation[${a}]`;
            const raw = rawAnimations[a];
            if (!isRecord(raw)) fail(ctx, "必须是对象");
            if (!Array.isArray(raw.channels)) fail(`${ctx}.channels`, "必须是数组");
            if (!Array.isArray(raw.samplers)) fail(`${ctx}.samplers`, "必须是数组");
            const animationName = readOptionalString(raw.name, `${ctx}.name`);

            const samplerCache = new Map<number, DecodedSampler>();
            const decodeSampler =
                /**
                 * 读取并缓存采样器的时间、输出数值与插值方式。
                 * @param samplerIndex 采样器在 animation.samplers 中的索引。
                 * @param sctx 当前采样器的字段定位路径。
                 * @returns 已校验并解码的动画采样器。
                 */
                (samplerIndex: number, sctx: string): DecodedSampler => {
                const cached = samplerCache.get(samplerIndex);
                if (cached) return cached;
                const rawSampler = raw.samplers[samplerIndex];
                if (!isRecord(rawSampler)) fail(sctx, "必须是对象");
                const interpolation = rawSampler.interpolation === undefined ? "LINEAR" : rawSampler.interpolation;
                if (interpolation !== "LINEAR" && interpolation !== "STEP" && interpolation !== "CUBICSPLINE") {
                    fail(`${sctx}.interpolation`, `不支持 "${String(rawSampler.interpolation)}"（支持 LINEAR/STEP/CUBICSPLINE）`);
                }
                const inputAccessor = readIndex(rawSampler.input, rawAccessors.length, `${sctx}.input`);
                const outputAccessor = readIndex(rawSampler.output, rawAccessors.length, `${sctx}.output`);
                const inputLayout = this.reader.getLayout(inputAccessor);
                if (inputLayout.type !== "SCALAR") {
                    fail(`${sctx}.input`, `accessor[${inputAccessor}] 类型必须为 SCALAR`);
                }
                const inputData = this.reader.readAccessor(inputAccessor);
                // 已打包的 FLOAT accessor 在 reader 中就是零拷贝 Float32Array 视图；
                // 校验通过后直接复用为通道 times，避免再复制/逐元素写入一份完全相同的数据。
                let times: Float32Array;
                if (inputData instanceof Float32Array && inputData.length === inputLayout.count) {
                    times = inputData;
                    for (let i = 0; i < inputLayout.count; i++) {
                        const t = times[i];
                        if (!Number.isFinite(t)) fail(`${sctx}.input`, `accessor[${inputAccessor}] 包含非有限时间`);
                        if (t < 0) fail(`${sctx}.input`, `时间值不能为负（索引 ${i}: ${t}）`);
                        if (i > 0 && t < times[i - 1]) {
                            fail(`${sctx}.input`, `时间关键帧必须非递减（索引 ${i}: ${t} < ${times[i - 1]}）`);
                        }
                    }
                } else {
                    times = new Float32Array(inputLayout.count);
                    for (let i = 0; i < inputLayout.count; i++) {
                        const t = Number(inputData[i]);
                        if (!Number.isFinite(t)) fail(`${sctx}.input`, `accessor[${inputAccessor}] 包含非有限时间`);
                        if (t < 0) fail(`${sctx}.input`, `时间值不能为负（索引 ${i}: ${t}）`);
                        if (i > 0 && t < times[i - 1]) {
                            fail(`${sctx}.input`, `时间关键帧必须非递减（索引 ${i}: ${t} < ${times[i - 1]}）`);
                        }
                        times[i] = t;
                    }
                }
                const outputLayout = this.reader.getLayout(outputAccessor);
                const outputData = this.reader.readAccessor(outputAccessor);
                let values: Float32Array;
                if (outputData instanceof Float32Array && outputData.length === outputLayout.totalComponents) {
                    values = outputData;
                    for (let i = 0; i < values.length; i++) {
                        if (!Number.isFinite(values[i])) {
                            fail(`${sctx}.output`, `accessor[${outputAccessor}] 包含非有限数值（组件 ${i}）`);
                        }
                    }
                } else {
                    values = new Float32Array(outputLayout.totalComponents);
                    for (let i = 0; i < values.length; i++) {
                        const value = Number(outputData[i]);
                        if (!Number.isFinite(value)) {
                            fail(`${sctx}.output`, `accessor[${outputAccessor}] 包含非有限数值（组件 ${i}）`);
                        }
                        values[i] = value;
                    }
                }
                const decoded: DecodedSampler = {
                    interpolation: interpolation as DecodedSampler["interpolation"],
                    times,
                    values,
                    outputLayout
                };
                samplerCache.set(samplerIndex, decoded);
                return decoded;
            };

            type ChannelPath = RawAnimationChannel["path"];
            const grouped = new Map<number, Map<ChannelPath, RawAnimationChannel>>();
            const pointerWeights = new Map<number, PointerWeightsTemp>();
            const pointerChannels: PointerChannelTemp[] = [];
            const usedTargetKeys = new Set<string>();
            let maxTime = 0;
            let skippedChannels = 0;

            const registerKey =
                /**
                 * 为动画通道登记唯一目标键，阻止同一目标出现重复或重叠驱动。
                 * @param key 规范化后的目标唯一键。
                 * @param cctx 当前通道的字段定位路径。
                 * @param what 用于错误说明的目标名称。
                 * @returns 无返回值，登记结果写入 usedTargetKeys。
                 */
                (key: string, cctx: string, what: string): void => {
                if (usedTargetKeys.has(key)) {
                    fail(cctx, `同一动画中对 ${what} 定义了重复/重叠通道`);
                }
                usedTargetKeys.add(key);
            };

            for (let c = 0; c < raw.channels.length; c++) {
                const cctx = `${ctx}.channels[${c}]`;
                const channelRaw = raw.channels[c];
                if (!isRecord(channelRaw)) fail(cctx, "必须是对象");
                if (channelRaw.extensions !== undefined && !isRecord(channelRaw.extensions)) fail(`${cctx}.extensions`, "必须是对象");
                const target = channelRaw.target;
                if (!isRecord(target)) fail(`${cctx}.target`, "必须是对象");
                const path = target.path;
                if (typeof path !== "string") fail(`${cctx}.target.path`, "必须是字符串");
                const samplerIndex = readIndex(channelRaw.sampler, raw.samplers.length, `${cctx}.sampler`);
                const sampler = decodeSampler(samplerIndex, `${ctx}.samplers[${samplerIndex}]`);
                const cubicFactor = sampler.interpolation === "CUBICSPLINE" ? 3 : 1;

                if (path === "pointer") {
                    // KHR_animation_pointer：target.path="pointer"，指针位于
                    // target.extensions.KHR_animation_pointer.pointer（兼容 channel 级同名字段）。
                    if (target.node !== undefined) {
                        fail(`${cctx}.target.node`, `path="pointer" 的 target 不能同时定义 node`);
                    }
                    const targetExt = isRecord(target.extensions) ? target.extensions.KHR_animation_pointer : undefined;
                    const channelExt = isRecord(channelRaw.extensions) ? channelRaw.extensions.KHR_animation_pointer : undefined;
                    const ext = targetExt !== undefined ? targetExt : channelExt;
                    if (ext === undefined) {
                        fail(`${cctx}.target.path`, `path="pointer" 需要 target.extensions.KHR_animation_pointer（缺少扩展对象）`);
                    }
                    const pctx = `${cctx}.target.extensions.KHR_animation_pointer`;
                    if (!isRecord(ext)) fail(pctx, "必须是对象");
                    const pointer = ext.pointer;
                    if (typeof pointer !== "string" || pointer.length === 0 || pointer.charCodeAt(0) !== 0x2f) {
                        fail(`${pctx}.pointer`, `必须是以 "/" 开头的非空 JSON Pointer 字符串，实际 ${String(pointer)}`);
                    }
                    const resolved = resolveAnimationPointer(this.doc, pointer, `${pctx}.pointer`, (nodeIndex: number) => {
                        const node = this.nodes[nodeIndex];
                        const hasMesh = node !== undefined && node.gltfMesh !== undefined;
                        const targetCount = hasMesh ? this.getMeshMeta(node.gltfMesh!).targetCount : 0;
                        const rawNode = rawNodes[nodeIndex];
                        return {
                            hasMesh,
                            targetCount,
                            hasStaticMatrix: isRecord(rawNode) && rawNode.matrix !== undefined,
                            restTranslation: node ? node.rest.translation : [0, 0, 0],
                            restRotation: node ? node.rest.rotation : [0, 0, 0, 1],
                            restScale: node ? node.rest.scale : [1, 1, 1]
                        };
                    });
                    let outputType: "SCALAR" | "VEC2" | "VEC3" | "VEC4";
                    let componentCount: number;
                    if (resolved.dynamic) {
                        const t = sampler.outputLayout.type;
                        if (t !== "SCALAR" && t !== "VEC2" && t !== "VEC3" && t !== "VEC4") {
                            fail(cctx, `extras 指针 "${pointer}" 的 output accessor 类型必须为 SCALAR/VEC2/VEC3/VEC4，实际 ${t}`);
                        }
                        outputType = t;
                        componentCount = sampler.outputLayout.components;
                    } else if (resolved.targetType === "nodeWeights") {
                        outputType = "SCALAR";
                        if (sampler.outputLayout.type !== "SCALAR") {
                            fail(cctx, `target.path="pointer"（${pointer}）：weights 数组的 output accessor 类型必须为 SCALAR，实际 ${sampler.outputLayout.type}`);
                        }
                        componentCount = resolved.weightTargetCount ?? 0;
                    } else {
                        outputType = resolved.outputType!;
                        if (sampler.outputLayout.type !== outputType) {
                            fail(cctx, `target.path="pointer"（${pointer}）：output accessor 类型必须为 ${outputType}，实际 ${sampler.outputLayout.type}`);
                        }
                        componentCount = sampler.outputLayout.components;
                    }
                    const expectedComponents = sampler.times.length * componentCount * cubicFactor;
                    if (sampler.outputLayout.totalComponents !== expectedComponents) {
                        fail(
                            cctx,
                            `target.path="pointer"（${pointer}）：output accessor 组件数 ${sampler.outputLayout.totalComponents} 与期望 ${expectedComponents} 不一致` +
                            `（input=${sampler.times.length}, components=${componentCount}, interpolation=${sampler.interpolation}）`
                        );
                    }
                    const isQuaternion = !!resolved.isQuaternion;
                    if (resolved.targetType === "nodeTRS") {
                        const trsPath = resolved.property as "translation" | "rotation" | "scale";
                        registerKey(`node:${resolved.nodeIndex}:${trsPath}`, cctx, `node[${resolved.nodeIndex}].${trsPath}`);
                        let channelMap = grouped.get(resolved.nodeIndex!);
                        if (!channelMap) {
                            channelMap = new Map<ChannelPath, RawAnimationChannel>();
                            grouped.set(resolved.nodeIndex!, channelMap);
                        }
                        channelMap.set(trsPath, {
                            nodeIndex: resolved.nodeIndex!,
                            path: trsPath,
                            interpolation: sampler.interpolation,
                            times: sampler.times,
                            values: sampler.values,
                            componentCount
                        });
                    } else if (resolved.targetType === "nodeWeights") {
                        if (usedTargetKeys.has(`node:${resolved.nodeIndex}:weights`)) {
                            fail(cctx, `同一动画对 node[${resolved.nodeIndex}] 的 weights 定义了重复通道`);
                        }
                        for (const key of usedTargetKeys) {
                            if (key.startsWith(`node:${resolved.nodeIndex}:weights:`)) {
                                fail(cctx, `同一动画对 node[${resolved.nodeIndex}] 的 weights 数组与单个权重元素定义了重叠通道`);
                            }
                        }
                        registerKey(`node:${resolved.nodeIndex}:weights`, cctx, `node[${resolved.nodeIndex}].weights`);
                        let entry = pointerWeights.get(resolved.nodeIndex!);
                        if (!entry) {
                            entry = { elements: new Map() };
                            pointerWeights.set(resolved.nodeIndex!, entry);
                        }
                        entry.full = {
                            nodeIndex: resolved.nodeIndex!,
                            path: "weights",
                            interpolation: sampler.interpolation,
                            times: sampler.times,
                            values: sampler.values,
                            componentCount
                        };
                    } else if (resolved.targetType === "nodeWeightElement") {
                        const targetIndex = resolved.targetIndex!;
                        if (usedTargetKeys.has(`node:${resolved.nodeIndex}:weights`)) {
                            fail(cctx, `同一动画对 node[${resolved.nodeIndex}] 的 weights 数组与单个权重元素定义了重叠通道`);
                        }
                        registerKey(`node:${resolved.nodeIndex}:weights:${targetIndex}`, cctx, `node[${resolved.nodeIndex}].weights[${targetIndex}]`);
                        let entry = pointerWeights.get(resolved.nodeIndex!);
                        if (!entry) {
                            entry = { elements: new Map() };
                            pointerWeights.set(resolved.nodeIndex!, entry);
                        }
                        entry.elements.set(targetIndex, {
                            nodeIndex: resolved.nodeIndex!,
                            path: "weights",
                            interpolation: sampler.interpolation,
                            times: sampler.times,
                            values: sampler.values,
                            componentCount: 1
                        });
                    } else {
                        registerKey(`pointer:${pointer}`, cctx, `动画指针 "${pointer}"`);
                    }
                    pointerChannels.push({ channelIndex: c, pointer, resolved, sampler, componentCount, outputType, isQuaternion });
                    maxTime = Math.max(maxTime, sampler.times[sampler.times.length - 1] ?? 0);
                    continue;
                }

                if (path !== "translation" && path !== "rotation" && path !== "scale" && path !== "weights") {
                    fail(`${cctx}.target.path`, `不支持的动画目标路径 "${path}"`);
                }
                const nodeIndex = readIndex(target.node, this.nodes.length, `${cctx}.target.node`);
                const node = this.nodes[nodeIndex];
                let componentCount: number;
                let expectedType: string;
                if (path === "weights") {
                    if (node.gltfMesh === undefined) {
                        fail(`${cctx}.target`, `node[${nodeIndex}] 没有 mesh，不能作为 weights 通道目标`);
                    }
                    const meta = this.getMeshMeta(node.gltfMesh);
                    if (meta.targetCount < 1) {
                        fail(`${cctx}.target`, `node[${nodeIndex}] 的 mesh[${node.gltfMesh}] 没有 morph targets`);
                    }
                    componentCount = meta.targetCount;
                    expectedType = "SCALAR";
                } else if (path === "rotation") {
                    componentCount = 4;
                    expectedType = "VEC4";
                } else {
                    componentCount = 3;
                    expectedType = "VEC3";
                }
                if (sampler.outputLayout.type !== expectedType) {
                    fail(`${cctx}`, `目标路径 "${path}" 的 output accessor 类型必须为 ${expectedType}，实际 ${sampler.outputLayout.type}`);
                }
                const expectedComponents = sampler.times.length * componentCount * cubicFactor;
                if (sampler.outputLayout.totalComponents !== expectedComponents) {
                    fail(
                        `${cctx}`,
                        `output accessor 组件数 ${sampler.outputLayout.totalComponents} 与期望 ${expectedComponents} 不一致` +
                        `（input=${sampler.times.length}, components=${componentCount}, interpolation=${sampler.interpolation}）`
                    );
                }
                if (path === "weights") {
                    if (usedTargetKeys.has(`node:${nodeIndex}:weights`)) {
                        fail(cctx, `同一动画对 node[${nodeIndex}] 的 "weights" 定义了重复/重叠通道`);
                    }
                    for (const key of usedTargetKeys) {
                        if (key.startsWith(`node:${nodeIndex}:weights:`)) {
                            fail(cctx, `同一动画对 node[${nodeIndex}] 的 "weights" 定义了重复/重叠通道`);
                        }
                    }
                } else {
                    const targetKey = `node:${nodeIndex}:${path}`;
                    if (usedTargetKeys.has(targetKey)) {
                        fail(cctx, `同一动画对 node[${nodeIndex}].${path} 定义了重复/重叠通道`);
                    }
                    usedTargetKeys.add(targetKey);
                }
                let channelMap = grouped.get(nodeIndex);
                if (!channelMap) {
                    channelMap = new Map<ChannelPath, RawAnimationChannel>();
                    grouped.set(nodeIndex, channelMap);
                }
                if (channelMap.has(path as ChannelPath)) {
                    fail(cctx, `同一动画对 node[${nodeIndex}] 的 "${path}" 定义了重复通道`);
                }
                const channel: RawAnimationChannel = {
                    nodeIndex,
                    path: path as ChannelPath,
                    interpolation: sampler.interpolation,
                    times: sampler.times,
                    values: sampler.values,
                    componentCount
                };
                channelMap.set(path as ChannelPath, channel);
                maxTime = Math.max(maxTime, sampler.times[sampler.times.length - 1]);
            }

            const morphTracks: MorphWeightTrack[] = [];
            const boneTracks: AnimationBoneTrack[] = [];
            const nodeTracks: AnimationNodeTrack[] = [];
            let hasLegacyBoneKeyframes = false;
            let hasLegacyNodeKeyframes = false;
            const nodeIndices: number[] = [];
            if (pointerWeights.size === 0) {
                for (const key of grouped.keys()) nodeIndices.push(key);
            } else {
                const seenNodeIndices = new Set<number>();
                for (const key of grouped.keys()) {
                    seenNodeIndices.add(key);
                    nodeIndices.push(key);
                }
                for (const key of pointerWeights.keys()) {
                    if (!seenNodeIndices.has(key)) nodeIndices.push(key);
                }
            }
            nodeIndices.sort((x, y) => x - y);
            const nodesForLookup = this.nodes;
            const jointNodeToGlobals = this.jointNodeToGlobals;
            const noJointGlobals: number[] = [];
            /** 供旧式关键帧与权重轨道惰性物化时重建该节点的全部通道（TRS 后接 weights）。 */
            const collectNodeChannels =
                /**
                 * 收集指定节点在本动画中的 TRS 与 weights 通道，顺序与原实现一致。
                 * @param nodeIndex 节点索引。
                 * @returns 新数组；仅在惰性物化路径调用。
                 */
                (nodeIndex: number): RawAnimationChannel[] => {
                const channels: RawAnimationChannel[] = [];
                const channelMap = grouped.get(nodeIndex);
                let coreWeights: RawAnimationChannel | undefined;
                if (channelMap) {
                    for (const ch of channelMap.values()) {
                        if (ch.path === "weights") coreWeights = ch;
                        else channels.push(ch);
                    }
                }
                if (coreWeights) channels.push(coreWeights);
                const pointer = pointerWeights.get(nodeIndex);
                if (pointer?.full) channels.push(pointer.full);
                if (pointer?.elements) {
                    for (const el of pointer.elements.values()) channels.push(el);
                }
                return channels;
            };
            let mergedTimesCache: Map<number, number[]> | undefined;
            /** 惰性合并指定节点的时间线并在本动画内缓存。 */
            const getMergedTimesForNode =
                /**
                 * @param nodeIndex 节点索引。
                 * @returns 去重排序后的合并时间点。
                 */
                (nodeIndex: number): number[] => {
                let times = mergedTimesCache?.get(nodeIndex);
                if (times === undefined) {
                    times = mergeChannelTimes(collectNodeChannels(nodeIndex));
                    (mergedTimesCache ??= new Map<number, number[]>()).
                        set(nodeIndex, times);
                }
                return times;
            };

            for (const nodeIndex of nodeIndices) {
                const channelMap = grouped.get(nodeIndex);
                const pw = pointerWeights.get(nodeIndex);
                const coreWeights = channelMap?.get("weights");
                const node = nodesForLookup[nodeIndex];
                const translationChannel = channelMap?.get("translation");
                const rotationChannel = channelMap?.get("rotation");
                const scaleChannel = channelMap?.get("scale");
                const hasTRS = translationChannel !== undefined || rotationChannel !== undefined || scaleChannel !== undefined;

                if (hasTRS) {
                    const restTranslation = node.rest.translation;
                    const restRotation = node.rest.rotation;
                    const restScale = node.rest.scale;
                    const translationData = translationChannel ? channelToData(translationChannel) : undefined;
                    const rotationData = rotationChannel ? channelToData(rotationChannel) : undefined;
                    const scaleData = scaleChannel ? channelToData(scaleChannel) : undefined;
                    const nodeTrack: AnimationNodeTrack = {
                        nodeIndex,
                        nodeId: String(nodeIndex),
                        restTranslation,
                        restRotation,
                        restScale
                    };
                    if (translationData) nodeTrack.translation = translationData;
                    if (rotationData) nodeTrack.rotation = rotationData;
                    if (scaleData) nodeTrack.scale = scaleData;
                    nodeTracks.push(nodeTrack);
                    const jointGlobalIndices = node.jointIndex >= 0
                        ? (jointNodeToGlobals.get(nodeIndex) ?? [node.jointIndex])
                        : noJointGlobals;
                    for (const boneIndex of jointGlobalIndices) {
                        const boneTrack: AnimationBoneTrack = {
                            boneIndex,
                            restTranslation,
                            restRotation,
                            restScale
                        };
                        if (translationData) boneTrack.translation = translationData;
                        if (rotationData) boneTrack.rotation = rotationData;
                        if (scaleData) boneTrack.scale = scaleData;
                        boneTracks.push(boneTrack);
                    }
                    if (node.jointIndex >= 0) {
                        if (jointGlobalIndices.length > 0) hasLegacyBoneKeyframes = true;
                    } else {
                        hasLegacyNodeKeyframes = true;
                    }
                }

                if ((coreWeights !== undefined || pw?.full !== undefined || (pw?.elements && pw.elements.size > 0)) &&
                    node.gltfMesh !== undefined) {
                    const meta = this.getMeshMeta(node.gltfMesh);
                    const targetCount = meta.targetCount;
                    const outputNode = this.sceneNodes[nodeIndex] as any;
                    const outputMeshIndex = outputNode?.meshIndex;
                    const outputMeshIndices: number[] | undefined = outputNode?.instanceMeshes;
            const emitWeightTrack =
                /**
                 * 为指定 morph target 生成权重轨道并写入给定通道在每个采样时刻的数值。
                 * @param targetIndex morph target 在该网格中的索引。
                 * @param channel 提供权重数值的整体或单元素动画通道。
                 * @returns 无返回值，直接将轨道追加到 morphTracks。
                 */
                (targetIndex: number, channel: RawAnimationChannel): void => {
                const targetName = meta.targetNames?.[targetIndex];
                        const track: MorphWeightTrack = {
                            channelId: `${nodeIndex}:weights:${targetIndex}`,
                            channel: targetName ?? `target_${targetIndex}`,
                            keyframes: undefined as any,
                            channelData: channel.componentCount === 1
                                ? channelToData(channel)
                                : weightChannelForTarget(channel, targetIndex)
                        };
                        defineLazyProperty(track, "keyframes", () => {
                            const times = getMergedTimesForNode(nodeIndex);
                            const keyframes: Array<{ time: number; weight: number }> = [];
                            for (const time of times) {
                                const sampled = sampleChannel(channel, time, channel.componentCount);
                                // 单元素指针通道（/nodes/{i}/weights/{j}）自身就是 1 分量，
                                // 目标下标只用于多分量 weights 数组通道。
                                keyframes.push({
                                    time,
                                    weight: sampled[channel.componentCount === 1 ? 0 : targetIndex]
                                });
                            }
                            return keyframes;
                        });
                        (track as any).nodeIndex = nodeIndex;
                        (track as any).targetIndex = targetIndex;
                        (track as any).gltfMeshIndex = node.gltfMesh;
                        if (outputMeshIndex !== undefined) {
                            (track as any).meshIndex = outputMeshIndex;
                        } else if (outputMeshIndices && outputMeshIndices.length > 0) {
                            (track as any).meshIndex = outputMeshIndices[0];
                        }
                        if (outputMeshIndices && outputMeshIndices.length > 0) (track as any).meshIndices = outputMeshIndices.slice();
                        if (channel.componentCount === 1) (track as any).viaAnimationPointer = true;
                        (track as any).meshName = meta.name;
                        morphTracks.push(track);
                    };
                    if (coreWeights) {
                        if (coreWeights.componentCount !== targetCount) {
                            fail(ctx, `node[${nodeIndex}] weights 通道分量数 ${coreWeights.componentCount} 与 morph target 数 ${targetCount} 不一致`);
                        }
                        for (let t = 0; t < targetCount; t++) emitWeightTrack(t, coreWeights);
                    }
                    if (pw?.full) {
                        if (pw.full.componentCount !== targetCount) {
                            fail(ctx, `node[${nodeIndex}] weights 指针通道分量数 ${pw.full.componentCount} 与 morph target 数 ${targetCount} 不一致`);
                        }
                        for (let t = 0; t < targetCount; t++) emitWeightTrack(t, pw.full);
                    }
                    if (pw?.elements) {
                        for (const [targetIndex, channel] of pw.elements) {
                            if (targetIndex < 0 || targetIndex >= targetCount) {
                                fail(ctx, `node[${nodeIndex}] weights[${targetIndex}] 越界（morph target 数 ${targetCount}）`);
                            }
                            emitWeightTrack(targetIndex, channel);
                        }
                    }
                }
            }

            // 旧式 keyframes/nodeKeyframes 仅为兼容消费者保留：这里只登记惰性求值来源，
            // 首次读取对应字段时才合并时间线并采样生成矩阵。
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
                for (const legacyNodeIndex of nodeIndices) {
                    const channelMap = grouped.get(legacyNodeIndex);
                    const translationChannel = channelMap?.get("translation");
                    const rotationChannel = channelMap?.get("rotation");
                    const scaleChannel = channelMap?.get("scale");
                    if (translationChannel === undefined && rotationChannel === undefined && scaleChannel === undefined) {
                        continue;
                    }
                    const node = nodesForLookup[legacyNodeIndex];
                    const times = mergeChannelTimes(collectNodeChannels(legacyNodeIndex));
                    const isJointNode = node.jointIndex >= 0;
                    const jointGlobalIndices = isJointNode
                        ? (jointNodeToGlobals.get(legacyNodeIndex) ?? [node.jointIndex])
                        : undefined;
                    for (const time of times) {
                        const t = translationChannel
                            ? sampleChannel(translationChannel, time, 3)
                            : node.rest.translation;
                        const r = rotationChannel
                            ? sampleChannel(rotationChannel, time, 4)
                            : node.rest.rotation;
                        const s = scaleChannel
                            ? sampleChannel(scaleChannel, time, 3)
                            : node.rest.scale;
                        const transform = trsMat4(t, r, s);
                        if (jointGlobalIndices) {
                            for (const boneIndex of jointGlobalIndices) {
                                keyframes.push({ boneIndex, time, transform });
                            }
                        } else {
                            nodeKeyframes.push({
                                nodeIndex: legacyNodeIndex,
                                nodeId: String(legacyNodeIndex),
                                time,
                                transform
                            });
                        }
                    }
                }
                keyframes.sort((x, y) => (x.time - y.time) || (x.boneIndex - y.boneIndex));
                nodeKeyframes.sort((x, y) => (x.time - y.time) || (x.nodeIndex - y.nodeIndex));
                legacyKeyframesCache = { keyframes, nodeKeyframes };
                return legacyKeyframesCache;
            };
            const clipName = uniqueName(
                animationName && animationName.length > 0 ? animationName : `Animation_${a}`,
                usedNames
            );
            const clipDuration = Math.max(0, maxTime);
            const propertyTracks: GltfPropertyTrack[] = [];
            for (const pc of pointerChannels) {
                const res = pc.resolved;
                const targetInfo = this.describePointerTarget(res);
                const channelData: AnimationChannelData = {
                    times: pc.sampler.times,
                    values: pc.sampler.values,
                    componentCount: pc.componentCount,
                    interpolation: pc.sampler.interpolation
                };
                const input = {
                    times: channelData.times,
                    values: channelData.values,
                    componentCount: pc.componentCount,
                    interpolation: channelData.interpolation,
                    isQuaternion: pc.isQuaternion
                };
                const track: GltfPropertyTrack = {
                    pointer: pc.pointer,
                    targetType: res.targetType,
                    targetKind: res.targetType,
                    outputType: pc.outputType,
                    componentCount: pc.componentCount,
                    times: channelData.times,
                    values: channelData.values,
                    interpolation: channelData.interpolation,
                    channelData,
                    duration: clipDuration,
                    isQuaternion: pc.isQuaternion,
                    targetId: targetInfo.targetId,
                    ...(targetInfo.targetName !== undefined ? { targetName: targetInfo.targetName } : {}),
                    property: res.property,
                    keyframes: undefined as any,
                    ...(res.nodeIndex !== undefined ? { nodeIndex: res.nodeIndex } : {}),
                    ...(res.materialIndex !== undefined ? { materialIndex: res.materialIndex } : {}),
                    ...(res.cameraIndex !== undefined ? { cameraIndex: res.cameraIndex } : {}),
                    ...(res.lightIndex !== undefined ? { lightIndex: res.lightIndex } : {}),
                    ...(res.meshIndex !== undefined ? { meshIndex: res.meshIndex } : {}),
                    ...(res.targetIndex !== undefined ? { targetIndex: res.targetIndex } : {}),
                    ...(res.staticValue !== undefined ? { staticValue: res.staticValue } : {}),
                    ...(res.weightTargetCount !== undefined ? { weightTargetCount: res.weightTargetCount } : {})
                };
                defineLazyProperty(track, "keyframes", () =>
                    samplePropertyKeyframes(input, channelData.times)
                );
                propertyTracks.push(track);
                this.animationPointerTotal++;
                this.animationPointerSummary.push({
                    animation: clipName,
                    animationIndex: a,
                    channel: pc.channelIndex,
                    pointer: pc.pointer,
                    targetType: res.targetType,
                    property: res.property,
                    outputType: pc.outputType,
                    componentCount: pc.componentCount,
                    interpolation: pc.sampler.interpolation,
                    ...(res.nodeIndex !== undefined ? { nodeIndex: res.nodeIndex } : {}),
                    ...(res.materialIndex !== undefined ? { materialIndex: res.materialIndex } : {}),
                    ...(res.cameraIndex !== undefined ? { cameraIndex: res.cameraIndex } : {}),
                    ...(res.lightIndex !== undefined ? { lightIndex: res.lightIndex } : {}),
                    ...(res.targetIndex !== undefined ? { targetIndex: res.targetIndex } : {})
                });
            }
            const clip: AnimationClip = {
                name: clipName,
                duration: clipDuration,
                keyframes: undefined as any
            };
            defineLazyProperty(clip, "keyframes", () => materializeLegacyKeyframes().keyframes);
            if (hasLegacyNodeKeyframes) {
                defineLazyProperty(clip, "nodeKeyframes", () => materializeLegacyKeyframes().nodeKeyframes);
            }
            if (hasLegacyBoneKeyframes) markKeyframesDerivedFromTracks(clip);
            if (morphTracks.length > 0) clip.morphWeightTracks = morphTracks;
            if (boneTracks.length > 0) clip.boneTracks = boneTracks;
            if (nodeTracks.length > 0) clip.nodeTracks = nodeTracks;
            if (propertyTracks.length > 0) clip.propertyTracks = propertyTracks;
            if (skippedChannels > 0) (clip as any).skippedChannels = skippedChannels;
            const animXmp = this.getXmpPacket(`animations:${a}`);
            if (animXmp) {
                (clip as any).xmpPacketIndex = animXmp.index;
                (clip as any).xmp = animXmp.packet;
            }
            clips[clipName] = clip;
        }

        if (this.skinningData) this.skinningData.animationClips = clips;
        if (Object.keys(clips).length > 0) model.animationClips = clips;
    }

    /**
     * 解析 glTF 相机到 model.cameras，并把节点 camera 引用映射为 SceneNode.cameraIndex。
     * @param model 接收解析后相机集合的目标模型。
     * @returns 无返回值，直接写入 model.cameras 与对应场景节点的相机引用。
     */
    private parseCameras(model: Model): void {
        const rawCameras = Array.isArray(this.doc.cameras) ? this.doc.cameras : [];
        if (rawCameras.length === 0) return;
        const rawNodes = Array.isArray(this.doc.nodes) ? this.doc.nodes : [];
        const refsByCamera = new Map<number, number[]>();
        for (let i = 0; i < rawNodes.length; i++) {
            const rawNode = rawNodes[i];
            if (!isRecord(rawNode) || rawNode.camera === undefined) continue;
            const cameraIndex = readIndex(rawNode.camera, rawCameras.length, `node[${i}].camera`);
            const list = refsByCamera.get(cameraIndex);
            if (list) list.push(i);
            else refsByCamera.set(cameraIndex, [i]);
        }

        const cameras: Camera[] = [];
        for (let i = 0; i < rawCameras.length; i++) {
            const ctx = `camera[${i}]`;
            const raw = rawCameras[i];
            if (!isRecord(raw)) fail(ctx, "必须是对象");
            if (raw.type !== "perspective" && raw.type !== "orthographic") {
                fail(`${ctx}.type`, `必须是 perspective 或 orthographic，实际 ${String(raw.type)}`);
            }
            const name = readOptionalString(raw.name, `${ctx}.name`) || `Camera_${i}`;
            const camera: Camera & Record<string, any> = {
                name,
                id: String(i),
                gltfCameraIndex: i,
                projectionType: raw.type
            };
            if (raw.type === "perspective") {
                if (!isRecord(raw.perspective)) fail(`${ctx}.perspective`, "perspective 相机必须定义 perspective 对象");
                const p = raw.perspective;
                const pctx = `${ctx}.perspective`;
                const yfov = readFiniteNumber(p.yfov, `${pctx}.yfov`);
                const znear = readFiniteNumber(p.znear, `${pctx}.znear`);
                if (!(yfov > 0)) fail(`${pctx}.yfov`, "必须大于 0");
                if (!(znear > 0)) fail(`${pctx}.znear`, "必须大于 0");
                let zfar: number | undefined;
                if (p.zfar !== undefined) {
                    zfar = readFiniteNumber(p.zfar, `${pctx}.zfar`);
                    if (!(zfar > znear)) fail(`${pctx}.zfar`, "必须大于 znear");
                }
                let aspectRatio: number | undefined;
                if (p.aspectRatio !== undefined) {
                    aspectRatio = readFiniteNumber(p.aspectRatio, `${pctx}.aspectRatio`);
                    if (!(aspectRatio > 0)) fail(`${pctx}.aspectRatio`, "必须大于 0");
                }
                const yfovDeg = yfov * 180 / Math.PI;
                camera.type = "Perspective";
                camera.fieldOfView = yfovDeg;
                camera.fieldOfViewY = yfovDeg;
                camera.nearPlane = znear;
                if (zfar !== undefined) camera.farPlane = zfar;
                if (aspectRatio !== undefined) camera.aspectRatio = aspectRatio;
                camera.yfov = yfov;
                camera.znear = znear;
                if (zfar !== undefined) camera.zfar = zfar;
                if (aspectRatio !== undefined) camera.aspectRatio = aspectRatio;
                if (isRecord(p.extensions)) camera.extensions = { ...p.extensions };
                if (p.extras !== undefined) camera.extras = p.extras;
            } else {
                if (!isRecord(raw.orthographic)) fail(`${ctx}.orthographic`, "orthographic 相机必须定义 orthographic 对象");
                const o = raw.orthographic;
                const octx = `${ctx}.orthographic`;
                const xmag = readFiniteNumber(o.xmag, `${octx}.xmag`);
                const ymag = readFiniteNumber(o.ymag, `${octx}.ymag`);
                const znear = readFiniteNumber(o.znear, `${octx}.znear`);
                const zfar = readFiniteNumber(o.zfar, `${octx}.zfar`);
                if (!(xmag > 0)) fail(`${octx}.xmag`, "必须大于 0");
                if (!(ymag > 0)) fail(`${octx}.ymag`, "必须大于 0");
                if (!(znear > 0)) fail(`${octx}.znear`, "必须大于 0");
                if (!(zfar > znear)) fail(`${octx}.zfar`, "必须大于 znear");
                camera.type = "Orthographic";
                camera.nearPlane = znear;
                camera.farPlane = zfar;
                camera.xmag = xmag;
                camera.ymag = ymag;
                camera.orthographicSize = ymag;
                camera.aspectRatio = xmag / ymag;
                camera.znear = znear;
                camera.zfar = zfar;
                if (isRecord(o.extensions)) camera.extensions = { ...o.extensions };
                if (o.extras !== undefined) camera.extras = o.extras;
            }
            if (raw.extensions !== undefined) {
                if (!isRecord(raw.extensions)) fail(`${ctx}.extensions`, "必须是对象");
                camera.extensions = { ...raw.extensions };
            }
            if (raw.extras !== undefined) camera.extras = raw.extras;
            const refs = refsByCamera.get(i) ?? [];
            if (refs.length > 0) {
                camera.nodeIndex = refs[0];
                camera.nodeIndices = refs.slice();
                const w = this.nodes[refs[0]].world;
                camera.worldTransform = new Matrix(
                    w[0], w[1], w[2], w[3],
                    w[4], w[5], w[6], w[7],
                    w[8], w[9], w[10], w[11],
                    w[12], w[13], w[14], w[15]
                );
                for (const ref of refs) {
                    const sceneNode = this.sceneNodes[ref];
                    if (!sceneNode) continue;
                    sceneNode.cameraIndex = i;
                    if (sceneNode.type === "Node") sceneNode.type = "Camera";
                }
            }
            cameras.push(camera);
        }
        model.cameras = cameras;
    }

    /**
     * 解析 KHR_lights_punctual，将光源写入 model.lights，并在 SceneNode.lightIndex 关联节点。
     * @param model 接收解析后光源集合的目标模型。
     * @returns 无返回值，直接写入 model.lights 与对应场景节点的光源引用。
     */
    private parseLights(model: Model): void {
        const rawNodes = Array.isArray(this.doc.nodes) ? this.doc.nodes : [];
        const nodeLightRefs: Array<{
            /** 引用光源的节点索引。 */
            nodeIndex: number;
            /** 被节点引用的光源索引。 */
            lightIndex: number;
        }> = [];
        let referenced = false;
        for (let i = 0; i < rawNodes.length; i++) {
            const raw = rawNodes[i];
            if (!isRecord(raw) || !isRecord(raw.extensions) || raw.extensions.KHR_lights_punctual === undefined) continue;
            const ext = raw.extensions.KHR_lights_punctual;
            if (!isRecord(ext)) fail(`node[${i}].extensions.KHR_lights_punctual`, "必须是对象");
            referenced = true;
            if (ext.light !== undefined) {
                if (!isSafeInt(ext.light) || ext.light < 0) fail(`node[${i}].extensions.KHR_lights_punctual.light`, "必须是非负整数");
                nodeLightRefs.push({ nodeIndex: i, lightIndex: ext.light });
            }
        }
        if (this.doc.extensions !== undefined && !isRecord(this.doc.extensions)) {
            fail("extensions", "必须是对象");
        }
        const topExt = isRecord(this.doc.extensions) ? this.doc.extensions.KHR_lights_punctual : undefined;
        if (topExt === undefined) {
            if (referenced) fail("extensions.KHR_lights_punctual", "节点引用了灯光，但顶层缺少 KHR_lights_punctual 定义");
            return;
        }
        if (!isRecord(topExt)) fail("extensions.KHR_lights_punctual", "必须是对象");
        const rawLights = topExt.lights === undefined ? [] : topExt.lights;
        if (!Array.isArray(rawLights)) fail("extensions.KHR_lights_punctual.lights", "必须是数组");

        const lights: Light[] = [];
        const typeMap: { [key: string]: string } = { directional: "Directional", point: "Point", spot: "Spot" };
        for (let i = 0; i < rawLights.length; i++) {
            const ctx = `extensions.KHR_lights_punctual.lights[${i}]`;
            const raw = rawLights[i];
            if (!isRecord(raw)) fail(ctx, "必须是对象");
            if (typeof raw.type !== "string" || typeMap[raw.type] === undefined) {
                fail(`${ctx}.type`, `不支持的灯光类型 "${String(raw.type)}"（支持 directional/point/spot）`);
            }
            const type = typeMap[raw.type];
            const colorArr = readOptionalNumberArray(raw.color, `${ctx}.color`, 3, [1, 1, 1]);
            if (colorArr.some(v => v < 0)) fail(`${ctx}.color`, "颜色分量不能为负");
            const intensity = raw.intensity === undefined ? 1 : readFiniteNumber(raw.intensity, `${ctx}.intensity`);
            if (intensity < 0) fail(`${ctx}.intensity`, "强度不能为负");
            const name = readOptionalString(raw.name, `${ctx}.name`) || `Light_${i}`;
            const attachedRefs = nodeLightRefs.filter(ref => ref.lightIndex === i);
            const attached = attachedRefs[0];
            const light: Light = {
                name,
                id: String(i),
                type,
                color: new Vector3(colorArr[0], colorArr[1], colorArr[2]),
                intensity
            };
            if (attached) {
                // 同一灯光可被多个节点引用；与相机一致，记录全部节点并逐个建立关联。
                for (const ref of attachedRefs) {
                    const sceneNode = this.sceneNodes[ref.nodeIndex];
                    if (sceneNode) sceneNode.lightIndex = i;
                }
                const w = this.nodes[attached.nodeIndex].world;
                light.worldTransform = new Matrix(
                    w[0], w[1], w[2], w[3],
                    w[4], w[5], w[6], w[7],
                    w[8], w[9], w[10], w[11],
                    w[12], w[13], w[14], w[15]
                );
                (light as any).nodeIndex = attached.nodeIndex;
                (light as any).nodeIndices = attachedRefs.map(ref => ref.nodeIndex);
            }
            if (raw.range !== undefined) {
                const range = readFiniteNumber(raw.range, `${ctx}.range`);
                if (range <= 0) fail(`${ctx}.range`, "范围必须大于 0");
                (light as any).range = range;
            }
            if (raw.type === "spot") {
                const spot = raw.spot === undefined ? {} : raw.spot;
                if (!isRecord(spot)) fail(`${ctx}.spot`, "必须是对象");
                const inner = spot.innerConeAngle === undefined ? 0 : readFiniteNumber(spot.innerConeAngle, `${ctx}.spot.innerConeAngle`);
                const outer = spot.outerConeAngle === undefined ? Math.PI / 4 : readFiniteNumber(spot.outerConeAngle, `${ctx}.spot.outerConeAngle`);
                if (inner < 0 || outer <= 0 || outer > Math.PI / 2 + 1e-6 || inner >= outer) {
                    fail(`${ctx}.spot`, "要求 0 <= innerConeAngle < outerConeAngle <= PI/2");
                }
                light.innerConeAngle = inner * 180 / Math.PI;
                light.coneAngle = outer * 180 / Math.PI;
            }
            if (raw.extras !== undefined) (light as any).extras = raw.extras;
            lights.push(light);
        }
        for (const ref of nodeLightRefs) {
            if (ref.lightIndex >= lights.length) {
                fail(`node[${ref.nodeIndex}].extensions.KHR_lights_punctual.light`, `灯光索引 ${ref.lightIndex} 越界（共 ${lights.length} 盏）`);
            }
        }
        if (lights.length > 0) model.lights = lights;
    }

    // ---------------------------------------------------------------------
    // 元数据
    // ---------------------------------------------------------------------

    /**
     * 汇总场景、资源、实例化、压缩、XMP、材质变体与动画指针信息并挂接到模型元数据。
     * @param model 接收 metadata、skinningData 和变体信息的输出模型。
     * @returns 无返回值，直接写入模型的元数据与扩展字段。
     */
    private attachMetadata(model: Model): void {
        const rawMeshes = Array.isArray(this.doc.meshes) ? this.doc.meshes : [];
        const sceneReachable = new Set<number>(this.reachableNodes);
        const nonSceneNodes: number[] = [];
        for (const node of this.nodes) {
            if (!sceneReachable.has(node.index)) nonSceneNodes.push(node.index);
        }
        const uninstantiatedMeshes: number[] = [];
        for (let i = 0; i < rawMeshes.length; i++) {
            if (!this.meshTemplateCache.has(i)) uninstantiatedMeshes.push(i);
        }
        const metadata: Record<string, any> = {
            asset: { ...this.header.asset },
            version: this.header.version,
            generator: this.header.generator,
            extensionsUsed: this.header.extensionsUsed.slice(),
            extensionsRequired: this.header.extensionsRequired.slice(),
            scene: this.selectedSceneIndex,
            sceneIndex: this.selectedSceneIndex,
            sceneName: this.selectedSceneName,
            sceneRoots: this.sceneRoots.slice(),
            scenes: this.scenesSummary.map(s => ({ ...s, nodes: s.nodes.slice() })),
            selectedScene: this.selectedSceneIndex !== null ? {
                index: this.selectedSceneIndex,
                name: this.selectedSceneName,
                nodes: this.sceneRoots.slice()
            } : null,
            sceneCount: this.scenesSummary.length,
            baseUrl: this.baseUrl,
            counts: {
                nodes: this.nodes.length,
                outputNodes: this.sceneNodes.length,
                meshes: rawMeshes.length,
                materials: Object.keys(this.materials).length,
                skins: this.skins.length,
                jointSlots: this.globalJointNodeIndices.length,
                animations: Array.isArray(this.doc.animations) ? this.doc.animations.length : 0,
                cameras: Array.isArray(this.doc.cameras) ? this.doc.cameras.length : 0,
                lights: model.lights ? model.lights.length : 0,
                instances: this.instancingGroups.reduce((sum, group) => sum + group.instanceCount, 0),
                animationPointers: this.animationPointerTotal,
                decodedImages: [...this.imageCache.values()].filter(info => info.decoded !== undefined).length,
                imageDecodeErrors: this.imageDecodeErrors.length
            },
            variants: this.variantsSummary.map(v => ({ index: v.index, name: v.name })),
            materialVariant: this.selectedVariantIndex !== null
                ? { index: this.selectedVariantIndex, name: this.selectedVariantName }
                : null,
            materialsVariants: {
                variants: this.variantsSummary.map(v => ({ index: v.index, name: v.name })),
                selectedIndex: this.selectedVariantIndex,
                selectedName: this.selectedVariantName ?? null
            },
            compression: {
                meshoptDecodedBufferViews: this.reader.getMeshoptDecodedBufferViewIndices()
            },
            sceneNodeIndices: (() => {
                const instanceNodesByHost = new Map<number, number[]>();
                for (const group of this.instancingGroups) instanceNodesByHost.set(group.nodeIndex, group.outputNodeIndices);
                const indices: number[] = [];
                for (const nodeIndex of this.reachableNodes) {
                    indices.push(nodeIndex);
                    const inst = instanceNodesByHost.get(nodeIndex);
                    if (inst) indices.push(...inst);
                }
                return indices;
            })(),
            nonSceneNodeIndices: nonSceneNodes,
            uninstantiatedMeshIndices: uninstantiatedMeshes,
            orphanMeshIndices: this.orphanMeshIndices.slice()
        };
        if (this.glbInfo) {
            metadata.glb = {
                ...this.glbInfo,
                chunks: this.glbInfo.chunks.map(chunk => ({ ...chunk })),
                unknownChunks: this.glbInfo.unknownChunks.map(chunk => ({ ...chunk }))
            };
        }
        if (this.doc.extensions !== undefined) metadata.extensions = this.doc.extensions;
        if (this.doc.extras !== undefined) metadata.extras = this.doc.extras;
        metadata.generatedAttributes = {
            normals: this.generatedNormalsCount,
            tangents: this.generatedTangentsCount,
            generateNormals: this.generateNormals,
            normalMode: this.normalMode,
            generateTangents: this.generateTangents
        };
        if (this.instancingGroups.length > 0) {
            metadata.instancing = {
                extension: "EXT_mesh_gpu_instancing",
                groups: this.instancingGroups.map(group => ({
                    ...group,
                    outputNodeIndices: group.outputNodeIndices.slice(),
                    outputMeshIndices: group.outputMeshIndices.slice(),
                    ...(group.customAttributes ? { customAttributes: group.customAttributes.slice() } : {})
                }))
            };
        }
        if (this.animationPointerTotal > 0) {
            metadata.animationPointers = {
                extension: "KHR_animation_pointer",
                count: this.animationPointerTotal,
                channels: this.animationPointerSummary.map(item => ({ ...item }))
            };
        }
        const decodedImages: Array<Record<string, any>> = [];
        for (const info of this.imageCache.values()) {
            decodedImages.push({
                imageIndex: info.index,
                file: info.file,
                ...(info.name !== undefined ? { name: info.name } : {}),
                ...(info.mimeType !== undefined ? { mimeType: info.mimeType } : {}),
                ...(info.decoded
                    ? {
                        decoded: true,
                        width: info.decoded.width,
                        height: info.decoded.height,
                        channels: info.decoded.channels,
                        format: info.decoded.format,
                        hasAlpha: info.decoded.hasAlpha,
                        ...(info.decoded.ktx2 !== undefined ? { ktx2: info.decoded.ktx2 } : {}),
                        ...(info.decoded.transcodedFrom !== undefined ? { transcodedFrom: info.decoded.transcodedFrom } : {})
                    }
                    : {}),
                ...(info.ktx2Metadata !== undefined ? { ktx2: info.ktx2Metadata } : {}),
                ...(info.decodeError !== undefined ? { decodeError: info.decodeError } : {}),
                ...(info.decodeSkipped ? { decodeSkipped: true } : {})
            });
        }
        metadata.images = {
            decodedCount: decodedImages.filter(item => item.decoded).length,
            decodedPixels: this.decodedImagePixels,
            entries: decodedImages
        };
        metadata.imageDecodeErrors = this.imageDecodeErrors.map(item => ({ ...item }));
        if (this.skins.length > 0) {
            metadata.skins = this.skins.map(skin => ({
                index: skin.index,
                ...(skin.name !== undefined ? { name: skin.name } : {}),
                joints: skin.joints.slice(),
                localToGlobal: skin.localToGlobal.slice()
            }));
            const jointSlots: Array<Record<string, any>> = [];
            for (let g = 0; g < this.globalJointNodeIndices.length; g++) {
                const nodeIndex = this.globalJointNodeIndices[g];
                const parentSlot = this.skinningData ? this.skinningData.skeletonHierarchy[g] : -1;
                const skinIndices: number[] = [];
                for (const skin of this.skins) {
                    if (skin.localToGlobal.includes(g)) skinIndices.push(skin.index);
                }
                jointSlots.push({
                    slot: g,
                    nodeIndex,
                    nodeName: this.nodes[nodeIndex]?.name,
                    skins: skinIndices,
                    parentSlot,
                    parentNodeIndex: parentSlot >= 0 ? this.globalJointNodeIndices[parentSlot] : -1
                });
            }
            metadata.jointSlots = jointSlots;
        }
        if (this.hasXmpExtension || this.xmpPackets.length > 0) {
            metadata.xmp = {
                extension: "KHR_xmp_json_ld",
                packets: clonePlainData(this.xmpPackets),
                references: this.xmpReferences.map(ref => ({ ...ref }))
            };
            const assetXmp = this.getXmpPacket("asset:0");
            if (assetXmp) {
                metadata.xmp.assetPacketIndex = assetXmp.index;
                metadata.xmp.asset = assetXmp.packet;
            }
            if (this.selectedSceneIndex !== null) {
                const sceneXmp = this.getXmpPacket(`scenes:${this.selectedSceneIndex}`);
                if (sceneXmp) {
                    metadata.xmp.scenePacketIndex = sceneXmp.index;
                    metadata.xmp.scene = sceneXmp.packet;
                }
            }
        }
        model.metadata = metadata;
        if (this.skinningData) model.skinningData = this.skinningData;
        if (this.variantsSummary.length > 0 || this.selectedVariantIndex !== null) {
            (model as any).materialsVariants = {
                variants: metadata.materialsVariants.variants.map((v: any) => ({ ...v })),
                selectedIndex: metadata.materialsVariants.selectedIndex,
                selectedName: metadata.materialsVariants.selectedName
            };
            (model as any).materialVariant = metadata.materialVariant === null
                ? null
                : { ...metadata.materialVariant };
        }
    }
}

/**
 * 在升序关键帧时间中查找包含给定时间的区间左端点索引。
 * @param times 严格非递减的关键帧时间数组。
 * @param t 待查找的采样时间，调用方保证其位于首尾时间之间。
 * @returns 满足 times[index] <= t 的最大索引。
 */
function findIntervalIndex(times: Float32Array, t: number): number {
    // 前提：times[0] <= t < times[times.length - 1]
    let lo = 0;
    let hi = times.length - 1;
    while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1;
        if (times[mid] <= t) lo = mid;
        else hi = mid;
    }
    return lo;
}

/**
 * 按通道的 STEP、LINEAR 或 CUBICSPLINE 插值规则在给定时间采样动画数值。
 * @param channel 包含时间、输出数值与插值方式的动画通道。
 * @param time 要采样的时间点。
 * @param componentCount 输出向量应包含的分量数量。
 * @returns 采样得到的各分量数值；旋转输出会归一化。
 */
function sampleChannel(channel: RawAnimationChannel, time: number, componentCount: number): number[] {
    const times = channel.times;
    const values = channel.values;
    const count = times.length;
    const components = componentCount;
    const isRotation = channel.path === "rotation";

    const readKeyValue =
        /**
         * 读取单个关键帧值，跳过 CUBICSPLINE 的前置输入切线并归一化旋转。
         * @param keyIndex 关键帧在时间数组中的索引。
         * @returns 该关键帧的数值分量。
         */
        (keyIndex: number): number[] => {
        const base = channel.interpolation === "CUBICSPLINE"
            ? (keyIndex * 3 + 1) * components
            : keyIndex * components;
        const out = new Array<number>(components);
        for (let c = 0; c < components; c++) out[c] = values[base + c];
        if (isRotation) {
            return normalizeQuat(out[0], out[1], out[2], out[3]);
        }
        return out;
    };

    if (count === 1 || time <= times[0]) return readKeyValue(0);
    if (time >= times[count - 1]) return readKeyValue(count - 1);

    const lo = findIntervalIndex(times, time);
    if (time === times[lo]) return readKeyValue(lo);

    if (channel.interpolation === "STEP") {
        return readKeyValue(lo);
    }

    const hi = lo + 1;
    const dt = times[hi] - times[lo];
    const s = dt > 0 ? (time - times[lo]) / dt : 0;

    if (channel.interpolation === "CUBICSPLINE") {
        const base0 = lo * 3 * components;
        const base1 = hi * 3 * components;
        const s2 = s * s;
        const s3 = s2 * s;
        const h00 = 2 * s3 - 3 * s2 + 1;
        const h10 = s3 - 2 * s2 + s;
        const h01 = -2 * s3 + 3 * s2;
        const h11 = s3 - s2;
        const out = new Array<number>(components);
        for (let c = 0; c < components; c++) {
            const v0 = values[base0 + components + c];
            const outTangent0 = values[base0 + 2 * components + c];
            const inTangent1 = values[base1 + c];
            const v1 = values[base1 + components + c];
            out[c] = h00 * v0 + h10 * dt * outTangent0 + h01 * v1 + h11 * dt * inTangent1;
        }
        if (isRotation) {
            return normalizeQuat(out[0], out[1], out[2], out[3]);
        }
        return out;
    }

    const base0 = lo * components;
    const base1 = hi * components;
    if (isRotation) {
        return slerpQuat(
            values[base0], values[base0 + 1], values[base0 + 2], values[base0 + 3],
            values[base1], values[base1 + 1], values[base1 + 2], values[base1 + 3],
            s
        );
    }
    const out = new Array<number>(components);
    for (let c = 0; c < components; c++) {
        const a = values[base0 + c];
        out[c] = a + (values[base1 + c] - a) * s;
    }
    return out;
}

/**
 * 将内部动画通道转换为核心 AnimationChannelData。
 * @param channel 待转换的动画通道。
 * @returns 共享原通道时间与数值数组的通道数据。
 */
function channelToData(channel: RawAnimationChannel): AnimationChannelData {
    return {
        times: channel.times,
        values: channel.values,
        componentCount: channel.componentCount,
        interpolation: channel.interpolation
    };
}

/**
 * 从多分量 weights 通道中提取单个 morph target 的分量并保留 CUBICSPLINE 布局。
 * @param channel 原始的节点 weights 动画通道。
 * @param targetIndex 要提取的 morph target 索引。
 * @returns 只含一个分量（及对应切线）的动画通道数据。
 */
function weightChannelForTarget(channel: RawAnimationChannel, targetIndex: number): AnimationChannelData {
    const count = channel.times.length;
    const components = channel.componentCount;
    const cubic = channel.interpolation === "CUBICSPLINE";
    const values = new Float32Array(count * (cubic ? 3 : 1));
    for (let k = 0; k < count; k++) {
        if (cubic) {
            const base = k * 3 * components;
            values[k * 3] = channel.values[base + targetIndex] ?? 0;
            values[k * 3 + 1] = channel.values[base + components + targetIndex] ?? 0;
            values[k * 3 + 2] = channel.values[base + 2 * components + targetIndex] ?? 0;
        } else {
            values[k] = channel.values[k * components + targetIndex] ?? 0;
        }
    }
    return {
        times: channel.times,
        values,
        componentCount: 1,
        interpolation: channel.interpolation
    };
}

/**
 * 合并多个通道的关键帧时间，在浮点容差内去重并维持升序。
 * @param channels 同一节点参与合并的全部动画通道。
 * @returns 去重排序后的统一时间点列表。
 */
function mergeChannelTimes(channels: RawAnimationChannel[]): number[] {
    const all: number[] = [];
    for (const channel of channels) {
        for (let i = 0; i < channel.times.length; i++) all.push(channel.times[i]);
    }
    all.sort((a, b) => a - b);
    const merged: number[] = [];
    for (const time of all) {
        if (merged.length === 0) {
            merged.push(time);
            continue;
        }
        const last = merged[merged.length - 1];
        const tolerance = 1e-7 * Math.max(1, Math.abs(time), Math.abs(last));
        if (time - last > tolerance) merged.push(time);
    }
    return merged;
}

/**
 * glTF 2.0 / GLB 2.0 模型加载器。
 *
 * - `parse(content, options)` 同步解析；外部 buffer/image 通过 `options.resources` /
 *   `options.resolveResource` / `options.baseUrl` 同步解析，缺失时抛出带资源 URI 的错误。
 * - `load(url, options)` 异步读取主文件并预取外部 buffer/image；支持 `options.fetch`、
 *   `options.resourceLoader`、`options.resources` 与 `options.signal`，并自动将主文件 URL
 *   作为外部资源的 baseUrl。
 */
export class GLTFLoader {
    /**
     * 同步解析 .gltf JSON 文本或 .gltf/.glb 的二进制内容。
     * 通过内容 magic（"glTF"）区分 GLB 与 JSON，并设置 model.format。
     * @param content glTF JSON 文本或 glTF/GLB 主文件的二进制内容。
     * @param options 可选的资源解析、场景选择、解码及预算配置。
     */
    public parse(
        content: string | ArrayBuffer | ArrayBufferView,
        options?: GLTFLoadOptions
    ): Model {
        const effectiveOptions: GLTFLoadOptions = options ? { ...options } : {};
        const decoded = decodeGltfInput(content);
        const builder = new GLTFModelBuilder(decoded, effectiveOptions, new Map<string, Uint8Array>());
        return builder.build();
    }

    /**
     * 异步加载并解析 .gltf / .glb。
     * @param url 主文件地址，可为相对/绝对 URL 或受支持的 data URI。
     * @param options 可选的资源解析、预取、解码与预算配置。
     * @returns 解析完成的模型 Promise。
     */
    public async load(url: string, options?: GLTFLoadOptions): Promise<Model> {
        if (typeof url !== "string" || url.length === 0) {
            throw new TypeError("GLTFLoader.load: url 必须是非空字符串。");
        }
        const sourceOptions: GLTFLoadOptions = options ? { ...options } : {};
        const mainPath = url.split(/[?#]/)[0].toLowerCase();
        const mainBinary = !mainPath.endsWith(".gltf");
        let mainContent: string | ArrayBuffer | ArrayBufferView;
        try {
            const data = await requireResource(url, sourceOptions, sourceOptions.baseUrl, mainBinary);
            mainContent = data;
        } catch (error) {
            if (sourceOptions.signal?.aborted) {
                throw sourceOptions.signal.reason ?? error;
            }
            if (error instanceof Error && error.name === "AbortError") throw error;
            throw new Error(
                `GLTFLoader.load: 无法加载主文件 "${url}": ${error instanceof Error ? error.message : String(error)}`,
                { cause: error }
            );
        }

        const decoded = decodeGltfInput(mainContent);
        validateHeader(decoded.doc);

        const effectiveBaseUrl = resolveResourceUrl(sourceOptions.baseUrl, url);
        const effectiveOptions: GLTFLoadOptions = { ...sourceOptions, baseUrl: effectiveBaseUrl };
        const doc = decoded.doc as Record<string, any>;
        const resourceContexts = new Map<string, string[]>();
        const addResource =
            /**
             * 登记需要异步预取的外部 URI 及其引用位置。
             * @param uri glTF 中声明的外部资源 URI。
             * @param context 引用该资源的 buffer 或 image 定位路径。
             * @returns 无返回值，重复 URI 会合并引用上下文。
             */
            (uri: string, context: string): void => {
            const list = resourceContexts.get(uri);
            if (list) list.push(context);
            else resourceContexts.set(uri, [context]);
        };
        const rawBuffers = Array.isArray(doc.buffers) ? doc.buffers : [];
        for (let i = 0; i < rawBuffers.length; i++) {
            const raw = rawBuffers[i];
            if (isRecord(raw) && typeof raw.uri === "string" && raw.uri.length > 0 && !isDataUri(raw.uri)) {
                addResource(raw.uri, `buffer[${i}]`);
            }
        }
        const rawImages = Array.isArray(doc.images) ? doc.images : [];
        for (let i = 0; i < rawImages.length; i++) {
            const raw = rawImages[i];
            if (isRecord(raw) && typeof raw.uri === "string" && raw.uri.length > 0 && !isDataUri(raw.uri)) {
                addResource(raw.uri, `image[${i}]`);
            }
        }

        const prefetched = new Map<string, Uint8Array>();
        await Promise.all([...resourceContexts.entries()].map(async ([uri, contexts]) => {
            try {
                const data = await requireResource(uri, effectiveOptions, effectiveBaseUrl, true);
                prefetched.set(uri, resourceToUint8Array(data));
            } catch (error) {
                if (effectiveOptions.signal?.aborted) {
                    throw effectiveOptions.signal.reason ?? error;
                }
                if (error instanceof Error && error.name === "AbortError") throw error;
                throw new Error(
                    `GLTFLoader: 无法加载外部资源 "${uri}"（用于 ${contexts.join(", ")}）: ${error instanceof Error ? error.message : String(error)}`,
                    { cause: error }
                );
            }
        }));

        const builder = new GLTFModelBuilder(
            decoded,
            effectiveOptions,
            prefetched,
            isDataUri(url) ? undefined : (basenameFromPath(url) || "GLTFModel")
        );
        return builder.buildAsync(sourceOptions.signal);
    }
}

/** GLB 专用别名（与 GLTFLoader 完全等价，可自动识别 .gltf/.glb）。 */
export { GLTFLoader as GLBLoader };
export default GLTFLoader;
