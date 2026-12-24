/**
 * KHR_animation_pointer 支持：RFC 6901 JSON Pointer 解析、目标分类/类型校验与属性轨道采样。
 *
 * 目标覆盖（与 glTF 2.0 Asset Object Model 对齐）：
 * - `/nodes/{i}/translation|rotation|scale|weights|weights/{j}`
 * - `/materials/{i}/alphaCutoff|emissiveFactor|normalTexture/scale|occlusionTexture/strength`
 * - `/materials/{i}/pbrMetallicRoughness/{baseColorFactor|metallicFactor|roughnessFactor}`
 * - 材质 KHR_texture_transform（核心与材质扩展 textureInfo 下）offset/rotation/scale
 * - 材质扩展数值参数（clearcoat/sheen/anisotropy/ior/specular/transmission/volume/
 *   iridescence/dispersion/emissive_strength/diffuse_transmission/pbrSpecularGlossiness）
 * - `/cameras/{i}/perspective/{aspectRatio|yfov|zfar|znear}` 与 orthographic 参数
 * - `/extensions/KHR_lights_punctual/lights/{i}/{color|intensity|range|spot/...}`
 * - `extras` 下的应用自定义路径（类型由 output accessor 推导）
 */
import type { AnimationChannelData, PropertyAnimationTrack, PropertyKeyframe } from "../../core/index.js";

/** KHR_animation_pointer 可指向的目标类别。 */
export type PointerTargetType =
    | "nodeTRS"
    | "nodeWeights"
    | "nodeWeightElement"
    | "material"
    | "camera"
    | "light"
    | "extras";

/** 解析并校验后的 KHR_animation_pointer 目标描述。 */
export interface ResolvedAnimationPointer {
    /** 原始 KHR_animation_pointer JSON Pointer 字符串。 */
    pointer: string;
    /** 目标所属的类别。 */
    targetType: PointerTargetType;
    /** 规范化属性名（如 "translation"、"pbrMetallicRoughness.baseColorFactor"）。 */
    property: string;
    /** 输出数据的向量类型关键字。 */
    outputType?: "SCALAR" | "VEC2" | "VEC3" | "VEC4";
    /** 输出是否为四元数；采样时决定是否使用球面插值。 */
    isQuaternion?: boolean;
    /** 目标节点在 `nodes` 数组中的索引。 */
    nodeIndex?: number;
    /** 目标材质在 `materials` 数组中的索引。 */
    materialIndex?: number;
    /** 目标相机在 `cameras` 数组中的索引。 */
    cameraIndex?: number;
    /** 目标灯光在 `KHR_lights_punctual.lights` 中的索引。 */
    lightIndex?: number;
    /** 需要关联网格时使用的网格索引。 */
    meshIndex?: number;
    /** 具体 morph target 在权重数组中的索引。 */
    targetIndex?: number;
    /** 默认值/当前静态值（用于属性轨道文档字段）。 */
    staticValue?: number | number[];
    /** extras 等应用自定义目标：组件数与类型由 output accessor 推断。 */
    dynamic?: boolean;
    /** 可选的权重分量数（用于权重数组目标）。 */
    weightTargetCount?: number;
}

/** 由 KHR_animation_pointer 解析得到的属性动画轨道。 */
export interface GltfPropertyTrack extends PropertyAnimationTrack {
    /** KHR_animation_pointer 原始 JSON Pointer。 */
    pointer: string;
    /** 目标所属的类别。 */
    targetType: PointerTargetType;
    /** 目标类别的兼容别名，与 `targetType` 保持一致。 */
    targetKind: PointerTargetType;
    /** 轨道输出值的向量类型关键字。 */
    outputType: "SCALAR" | "VEC2" | "VEC3" | "VEC4";
    /** 每个采样值的分量数量。 */
    componentCount: number;
    /** 关键帧时间数组（秒）。 */
    times: Float32Array;
    /** 按关键帧存储的原始输出值数组。 */
    values: Float32Array;
    /** 关键帧插值模式。 */
    interpolation: "LINEAR" | "STEP" | "CUBICSPLINE";
    /** 原始动画通道数据，用于按源插值方式精确采样。 */
    channelData: AnimationChannelData;
    /** 所属动画片段的持续时间（秒）。 */
    duration: number;
    /** 输出是否为四元数；采样时决定是否使用球面插值。 */
    isQuaternion: boolean;
    /** 目标节点在 `nodes` 数组中的索引。 */
    nodeIndex?: number;
    /** 目标材质在 `materials` 数组中的索引。 */
    materialIndex?: number;
    /** 目标相机在 `cameras` 数组中的索引。 */
    cameraIndex?: number;
    /** 目标灯光在 `KHR_lights_punctual.lights` 中的索引。 */
    lightIndex?: number;
    /** 输出模型中的网格实例索引；轨道绑定到具体网格实例时设置。 */
    meshIndex?: number;
    /** 具体 morph target 在权重数组中的索引。 */
    targetIndex?: number;
    /** 源 glTF 文档中的网格索引。 */
    gltfMeshIndex?: number;
}

/**
 * 在指定上下文中抛出带 `GLTFLoader` 前缀的错误。
 * @param context 出错位置或字段上下文。
 * @param message 面向调用方的错误原因。
 */
function fail(context: string, message: string): never {
    throw new Error(`GLTFLoader: ${context}: ${message}`);
}

/**
 * 判断值是否为非 `null`、非数组的对象记录。
 * @param value 待检查的运行时值。
 */
function isRecord(value: unknown): value is Record<string, any> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 解析 RFC 6901 JSON Pointer 为已解码的引用 token 列表。
 * @param pointer 待解析的 JSON Pointer 字符串。
 * @param context 用于错误定位的上下文前缀。
 */
export function parseJsonPointer(pointer: string, context: string): string[] {
    if (typeof pointer !== "string") fail(context, "pointer 必须是字符串");
    if (pointer.length === 0) return [];
    if (pointer.charCodeAt(0) !== 0x2f) fail(context, `JSON Pointer 必须以 "/" 开头，实际 "${pointer}"`);
    const rawTokens = pointer.slice(1).split("/");
    const tokens: string[] = [];
    for (const raw of rawTokens) {
        let decoded = "";
        for (let i = 0; i < raw.length; i++) {
            const ch = raw[i];
            if (ch === "~") {
                const next = raw[i + 1];
                if (next === "0") { decoded += "~"; i++; }
                else if (next === "1") { decoded += "/"; i++; }
                else fail(context, `JSON Pointer 含非法转义 "~${next ?? ""}"（"${pointer}"）`);
            } else {
                decoded += ch;
            }
        }
        tokens.push(decoded);
    }
    return tokens;
}

/**
 * 将 JSON Pointer 的单个 token 解析为数组索引，并校验格式与边界。
 * @param token 待解析的 Pointer token。
 * @param length 目标数组的可用元素数量。
 * @param context 用于错误定位的上下文前缀。
 * @param what 索引所属目标的名称，用于生成错误说明。
 */
function parseArrayIndex(token: string, length: number, context: string, what: string): number {
    if (!/^(0|[1-9][0-9]*)$/.test(token)) {
        fail(context, `${what} 索引 "${token}" 非法（必须为无前导零的非负整数）`);
    }
    const index = Number(token);
    if (!Number.isSafeInteger(index) || index < 0 || index >= length) {
        fail(context, `${what} 索引 ${index} 越界（可用数量 ${length}）`);
    }
    return index;
}

const MATERIAL_EXTENSION_PROPERTIES: { [ext: string]: { [path: string]: "SCALAR" | "VEC2" | "VEC3" | "VEC4" } } = {
    KHR_materials_anisotropy: { anisotropyStrength: "SCALAR", anisotropyRotation: "SCALAR" },
    KHR_materials_clearcoat: {
        clearcoatFactor: "SCALAR",
        clearcoatRoughnessFactor: "SCALAR",
        "clearcoatNormalTexture/scale": "SCALAR"
    },
    KHR_materials_dispersion: { dispersion: "SCALAR" },
    KHR_materials_emissive_strength: { emissiveStrength: "SCALAR" },
    KHR_materials_ior: { ior: "SCALAR" },
    KHR_materials_iridescence: {
        iridescenceFactor: "SCALAR",
        iridescenceIor: "SCALAR",
        iridescenceThicknessMinimum: "SCALAR",
        iridescenceThicknessMaximum: "SCALAR"
    },
    KHR_materials_sheen: { sheenColorFactor: "VEC3", sheenRoughnessFactor: "SCALAR" },
    KHR_materials_specular: { specularFactor: "SCALAR", specularColorFactor: "VEC3" },
    KHR_materials_transmission: { transmissionFactor: "SCALAR" },
    KHR_materials_volume: {
        attenuationColor: "VEC3",
        attenuationDistance: "SCALAR",
        thicknessFactor: "SCALAR"
    },
    KHR_materials_diffuse_transmission: {
        diffuseTransmissionFactor: "SCALAR",
        diffuseTransmissionColorFactor: "VEC3"
    },
    KHR_materials_pbrSpecularGlossiness: {
        diffuseFactor: "VEC4",
        specularFactor: "VEC3",
        glossinessFactor: "SCALAR"
    }
};

const TEXTURE_TRANSFORM_TYPES: { [prop: string]: "SCALAR" | "VEC2" } = {
    offset: "VEC2",
    rotation: "SCALAR",
    scale: "VEC2"
};

/**
 * 按已解码的 JSON Pointer token 从根对象逐层读取字段或数组元素。
 * @param root 待遍历的 glTF 数据根节点。
 * @param tokens JSON Pointer 解码后的 token 列表。
 */
function getByTokens(root: unknown, tokens: string[]): {
    /** 路径是否成功解析到现有值。 */
    found: boolean;
    /** 解析成功时对应的值。 */
    value?: unknown;
} {
    let cursor: any = root;
    for (const token of tokens) {
        if (Array.isArray(cursor)) {
            if (!/^(0|[1-9][0-9]*)$/.test(token)) return { found: false };
            const idx = Number(token);
            if (idx >= cursor.length) return { found: false };
            cursor = cursor[idx];
        } else if (isRecord(cursor)) {
            if (!(token in cursor)) return { found: false };
            cursor = cursor[token];
        } else {
            return { found: false };
        }
    }
    return { found: true, value: cursor };
}

/**
 * 将值校验并复制为指定长度、仅包含有限数字的数组；不满足要求时返回 `undefined`。
 * @param value 待校验的未知值。
 * @param expectedLength 期望的数组长度。
 */
function asFiniteArray(value: unknown, expectedLength: number): number[] | undefined {
    if (!Array.isArray(value) || value.length !== expectedLength) return undefined;
    const out: number[] = [];
    for (const item of value) {
        if (typeof item !== "number" || !Number.isFinite(item)) return undefined;
        out.push(item);
    }
    return out;
}

/**
 * 依据 glTF 文档与目标索引，解析/校验一个 KHR_animation_pointer 目标。
 * `nodeInfo` 会收到节点索引 `nodeIndex`，并返回加载器已解析的节点 morph 信息与静态变换上下文。
 * @param doc 原始 glTF JSON 文档对象。
 * @param pointer 待解析的 KHR_animation_pointer JSON Pointer。
 * @param context 用于错误定位的上下文前缀。
 * @param nodeInfo 按节点索引查询节点上下文（是否带网格、morph target 数量、是否有静态矩阵及静止 TRS）的回调。
 */
export function resolveAnimationPointer(
    doc: Record<string, any>,
    pointer: string,
    context: string,
    nodeInfo: (nodeIndex: number) => {
        /** 节点是否引用带 morph target 的网格。 */
        hasMesh: boolean;
        /** 节点所引用网格的 morph target 数量。 */
        targetCount: number;
        /** 节点是否使用静态 `matrix` 而非 TRS 定义变换。 */
        hasStaticMatrix: boolean;
        /** 节点的静止平移向量。 */
        restTranslation: number[];
        /** 节点的静止旋转四元数。 */
        restRotation: number[];
        /** 节点的静止缩放向量。 */
        restScale: number[];
    }
): ResolvedAnimationPointer {
    const tokens = parseJsonPointer(pointer, context);
    if (tokens.length === 0) fail(context, "pointer 不能为空");
    // extras 路径：允许应用自定义（需在原始文档中真实存在）。
    const extrasIndex = tokens.indexOf("extras");
    if (extrasIndex > 0 || (extrasIndex === 0 && tokens.length > 1)) {
        const resolved = getByTokens(doc, tokens);
        if (!resolved.found) fail(context, `extras 指针 "${pointer}" 在文档中不存在`);
        if (isRecord(resolved.value) || Array.isArray(resolved.value)) {
            // 指向对象/数组本身（非数值/向量属性）不可动画
            if (!Array.isArray(resolved.value)) fail(context, `extras 指针 "${pointer}" 指向对象而非数值/数组属性`);
        }
        return { pointer, targetType: "extras", property: tokens.slice(extrasIndex + 1).join(".") || "extras", dynamic: true };
    }

    const root = tokens[0];
    const rawNodes = Array.isArray(doc.nodes) ? doc.nodes : [];
    const rawMaterials = Array.isArray(doc.materials) ? doc.materials : [];
    const rawCameras = Array.isArray(doc.cameras) ? doc.cameras : [];
    const rawMeshes = Array.isArray(doc.meshes) ? doc.meshes : [];

    if (root === "nodes") {
        if (tokens.length < 3) fail(context, `节点指针 "${pointer}" 缺少属性`);
        const nodeIndex = parseArrayIndex(tokens[1], rawNodes.length, context, "nodes");
        const rawNode = rawNodes[nodeIndex];
        if (!isRecord(rawNode)) fail(context, `node[${nodeIndex}] 不是对象`);
        const info = nodeInfo(nodeIndex);
        const prop = tokens[2];
        if (tokens.length === 3 && (prop === "translation" || prop === "rotation" || prop === "scale")) {
            if (info.hasStaticMatrix && (prop === "rotation" || prop === "scale")) {
                fail(context, `节点 ${nodeIndex} 定义了静态 matrix，/${pointer.slice(1)} 按 Object Model 未定义（rotation/scale 不可动画）`);
            }
            const outputType = prop === "rotation" ? "VEC4" : "VEC3";
            const staticValue = prop === "translation" ? info.restTranslation
                : prop === "rotation" ? info.restRotation : info.restScale;
            return {
                pointer, targetType: "nodeTRS", property: prop, outputType,
                isQuaternion: prop === "rotation", nodeIndex, staticValue: staticValue.slice()
            };
        }
        if (prop === "weights") {
            if (!info.hasMesh || info.targetCount < 1) {
                fail(context, `节点 ${nodeIndex} 没有带 morph target 的 mesh，weights 指针未定义`);
            }
            if (tokens.length === 3) {
                return {
                    pointer, targetType: "nodeWeights", property: "weights", outputType: "SCALAR",
                    isQuaternion: false, nodeIndex, weightTargetCount: info.targetCount
                };
            }
            if (tokens.length === 4) {
                const targetIndex = parseArrayIndex(tokens[3], info.targetCount, context, "节点权重");
                return {
                    pointer, targetType: "nodeWeightElement", property: `weights.${targetIndex}`, outputType: "SCALAR",
                    isQuaternion: false, nodeIndex, targetIndex, weightTargetCount: info.targetCount
                };
            }
            fail(context, `weights 指针 "${pointer}" 层级过深`);
        }
        if (prop === "matrix") {
            fail(context, `"${pointer}" 为只读节点矩阵（不可动画）`);
        }
        fail(context, `不支持的节点动画指针 "${pointer}"`);
    }

    if (root === "materials") {
        if (tokens.length < 3) fail(context, `材质指针 "${pointer}" 缺少属性`);
        const materialIndex = parseArrayIndex(tokens[1], rawMaterials.length, context, "materials");
        const rawMaterial = rawMaterials[materialIndex];
        if (!isRecord(rawMaterial)) fail(context, `material[${materialIndex}] 不是对象`);
        const rest = tokens.slice(2);
        // 核心标量/向量
        if (rest.length === 1) {
            if (rest[0] === "alphaCutoff") return { pointer, targetType: "material", property: "alphaCutoff", outputType: "SCALAR", materialIndex };
            if (rest[0] === "emissiveFactor") return { pointer, targetType: "material", property: "emissiveFactor", outputType: "VEC3", materialIndex };
            fail(context, `不支持的材质动画指针 "${pointer}"`);
        }
        if (rest.length === 2) {
            if (rest[0] === "normalTexture" && rest[1] === "scale") {
                return { pointer, targetType: "material", property: "normalTexture.scale", outputType: "SCALAR", materialIndex };
            }
            if (rest[0] === "occlusionTexture" && rest[1] === "strength") {
                return { pointer, targetType: "material", property: "occlusionTexture.strength", outputType: "SCALAR", materialIndex };
            }
            if (rest[0] === "pbrMetallicRoughness") {
                const p = rest[1];
                if (p === "baseColorFactor") return { pointer, targetType: "material", property: "pbrMetallicRoughness.baseColorFactor", outputType: "VEC4", materialIndex };
                if (p === "metallicFactor") return { pointer, targetType: "material", property: "pbrMetallicRoughness.metallicFactor", outputType: "SCALAR", materialIndex };
                if (p === "roughnessFactor") return { pointer, targetType: "material", property: "pbrMetallicRoughness.roughnessFactor", outputType: "SCALAR", materialIndex };
            }
            fail(context, `不支持的材质动画指针 "${pointer}"`);
        }
        // KHR_texture_transform（核心 textureInfo 或材质扩展 textureInfo）
        if (rest.length >= 5 && rest[rest.length - 3] === "extensions" && rest[rest.length - 2] === "KHR_texture_transform") {
            const prop = rest[rest.length - 1];
            const type = TEXTURE_TRANSFORM_TYPES[prop];
            if (!type) fail(context, `KHR_texture_transform 属性 "${prop}" 不可动画（支持 offset/rotation/scale）`);
            const texturePath = rest.slice(0, rest.length - 3);
            const transformInfo = getByTokens(rawMaterial, [...texturePath, "extensions", "KHR_texture_transform"]);
            if (!transformInfo.found || !isRecord(transformInfo.value)) {
                fail(context, `"${pointer}" 未定义：对应 textureInfo 缺少 extensions.KHR_texture_transform`);
            }
            return { pointer, targetType: "material", property: `${texturePath.join(".")}.KHR_texture_transform.${prop}`, outputType: type, materialIndex };
        }
        // 材质扩展参数
        if (rest[0] === "extensions" && rest.length >= 3) {
            const extName = rest[1];
            const rawExt = isRecord(rawMaterial.extensions) ? rawMaterial.extensions[extName] : undefined;
            if (!isRecord(rawExt)) {
                fail(context, `"${pointer}" 未定义：material[${materialIndex}] 缺少 extensions.${extName}`);
            }
            const table = MATERIAL_EXTENSION_PROPERTIES[extName];
            if (!table) fail(context, `不支持的材质扩展动画指针 "${pointer}"（扩展 ${extName} 未定义可动画属性）`);
            const propPath = rest.slice(2).join("/");
            const type = table[propPath];
            if (!type) fail(context, `不支持的材质扩展动画指针 "${pointer}"（${extName}.${propPath} 不可动画）`);
            return {
                pointer, targetType: "material", property: `extensions.${extName}.${propPath}`,
                outputType: type, materialIndex
            };
        }
        fail(context, `不支持的材质动画指针 "${pointer}"`);
    }

    if (root === "cameras") {
        if (tokens.length !== 4) fail(context, `相机指针 "${pointer}" 格式应为 /cameras/{i}/{perspective|orthographic}/{prop}`);
        const cameraIndex = parseArrayIndex(tokens[1], rawCameras.length, context, "cameras");
        const rawCamera = rawCameras[cameraIndex];
        if (!isRecord(rawCamera)) fail(context, `camera[${cameraIndex}] 不是对象`);
        const kind = tokens[2];
        const prop = tokens[3];
        if (kind === "perspective") {
            if (rawCamera.type !== "perspective") fail(context, `camera[${cameraIndex}] 类型为 ${String(rawCamera.type)}，不能指向 perspective.${prop}`);
            if (!isRecord(rawCamera.perspective)) fail(context, `camera[${cameraIndex}] 缺少 perspective 对象`);
            const allowed = ["aspectRatio", "yfov", "zfar", "znear"];
            if (!allowed.includes(prop)) fail(context, `不支持的相机动画指针 "${pointer}"`);
            const optionalNoDefault = prop === "aspectRatio" || prop === "zfar";
            if (optionalNoDefault && rawCamera.perspective[prop] === undefined) {
                fail(context, `"${pointer}" 未定义：perspective.${prop} 无规范默认值且未显式定义`);
            }
            return { pointer, targetType: "camera", property: `perspective.${prop}`, outputType: "SCALAR", cameraIndex };
        }
        if (kind === "orthographic") {
            if (rawCamera.type !== "orthographic") fail(context, `camera[${cameraIndex}] 类型为 ${String(rawCamera.type)}，不能指向 orthographic.${prop}`);
            if (!isRecord(rawCamera.orthographic)) fail(context, `camera[${cameraIndex}] 缺少 orthographic 对象`);
            if (!["xmag", "ymag", "zfar", "znear"].includes(prop)) fail(context, `不支持的相机动画指针 "${pointer}"`);
            return { pointer, targetType: "camera", property: `orthographic.${prop}`, outputType: "SCALAR", cameraIndex };
        }
        fail(context, `不支持的相机动画指针 "${pointer}"`);
    }

    if (root === "extensions") {
        if (tokens.length >= 5 && tokens[1] === "KHR_lights_punctual" && tokens[2] === "lights") {
            const topExt = isRecord(doc.extensions) ? doc.extensions.KHR_lights_punctual : undefined;
            if (!isRecord(topExt) || !Array.isArray(topExt.lights)) {
                fail(context, `"${pointer}" 未定义：缺少 extensions.KHR_lights_punctual.lights`);
            }
            const lightIndex = parseArrayIndex(tokens[3], topExt.lights.length, context, "KHR_lights_punctual.lights");
            const rawLight = topExt.lights[lightIndex];
            if (!isRecord(rawLight)) fail(context, `KHR_lights_punctual.lights[${lightIndex}] 不是对象`);
            const rest = tokens.slice(4);
            if (rest.length === 1) {
                if (rest[0] === "color") return { pointer, targetType: "light", property: "color", outputType: "VEC3", lightIndex };
                if (rest[0] === "intensity") return { pointer, targetType: "light", property: "intensity", outputType: "SCALAR", lightIndex };
                if (rest[0] === "range") {
                    if (rawLight.range === undefined) fail(context, `"${pointer}" 未定义：light[${lightIndex}].range 无默认值且未显式定义`);
                    return { pointer, targetType: "light", property: "range", outputType: "SCALAR", lightIndex };
                }
                fail(context, `不支持的灯光动画指针 "${pointer}"`);
            }
            if (rest.length === 2 && rest[0] === "spot" && (rest[1] === "innerConeAngle" || rest[1] === "outerConeAngle")) {
                if (rawLight.type !== "spot") fail(context, `light[${lightIndex}] 类型为 ${String(rawLight.type)}，不能指向 spot.${rest[1]}`);
                if (!isRecord(rawLight.spot)) fail(context, `"${pointer}" 未定义：light[${lightIndex}] 缺少 spot 对象`);
                return { pointer, targetType: "light", property: `spot.${rest[1]}`, outputType: "SCALAR", lightIndex };
            }
            fail(context, `不支持的灯光动画指针 "${pointer}"`);
        }
        fail(context, `不支持的 extensions 动画指针 "${pointer}"`);
    }

    if (root === "meshes") {
        // Object Model 中 meshes/*/weights 未被列为可变属性；权重通过 /nodes/{i}/weights 表达。
        if (tokens.length >= 3) {
            const meshIndex = parseArrayIndex(tokens[1], rawMeshes.length, context, "meshes");
            if (tokens[2] === "weights") {
                fail(context, `"${pointer}" 不可动画：请使用 /nodes/{i}/weights 对实例化节点的 morph 权重动画（Object Model 仅定义节点权重为可变属性）`);
            }
            fail(context, `不支持的 mesh 动画指针 "${pointer}"`);
        }
        fail(context, `不支持的 mesh 动画指针 "${pointer}"`);
    }

    fail(context, `不支持的 KHR_animation_pointer 目标 "${pointer}"`);
}

/** 采样通用属性通道所需的原始关键帧数据。 */
export interface PropertyChannelInput {
    /** 关键帧时间数组（秒）。 */
    times: ArrayLike<number>;
    /** 按关键帧顺序存储的输出值；`CUBICSPLINE` 每帧依次包含入切线、值和出切线。 */
    values: ArrayLike<number>;
    /** 每个关键帧值的分量数量。 */
    componentCount: number;
    /** 关键帧插值模式。 */
    interpolation: "LINEAR" | "STEP" | "CUBICSPLINE";
    /** 输出是否为四元数；为真且四分量时启用四元数归一化与球面插值。 */
    isQuaternion?: boolean;
}

/**
 * 在单调不减的时间数组中查找满足 `times[i] <= t < times[i + 1]` 的区间起点。
 * @param times 单调不减的关键帧时间数组。
 * @param t 待定位的时间值。
 */
function findInterval(times: ArrayLike<number>, t: number): number {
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
 * 以与 AnimationSampler 一致的方式对原始属性通道采样，返回长度为 componentCount 的新数组。
 * @param channel 原始属性关键帧通道。
 * @param rawTime 要采样的时间（秒）。
 * @param options 可选采样设置，用于控制循环回绕及回绕周期。
 */
export function samplePropertyChannel(
    channel: PropertyChannelInput,
    rawTime: number,
    options: {
        /** 是否按周期对采样时间取模回绕。 */
        loop?: boolean;
        /** 回绕周期（秒）；省略时使用末个关键帧时间。 */
        duration?: number;
    } = {}
): number[] {
    const times = channel.times;
    const values = channel.values;
    const count = times.length;
    const components = channel.componentCount;
    if (count === 0) return new Array(components).fill(0);
    let time = Number.isFinite(rawTime) ? rawTime : 0;
    if (options.loop) {
        const duration = options.duration ?? (count > 0 ? times[count - 1] : 0);
        if (duration > 0) {
            time = ((time % duration) + duration) % duration;
        }
    }
    const readKey =
        /**
         * 读取指定关键帧的输出值；四元数输出会被归一化。
         * @param keyIndex 关键帧索引。
         */
        (keyIndex: number): number[] => {
            const base = channel.interpolation === "CUBICSPLINE"
                ? (keyIndex * 3 + 1) * components
                : keyIndex * components;
            const out = new Array<number>(components);
            for (let c = 0; c < components; c++) out[c] = values[base + c] ?? 0;
            if (channel.isQuaternion && components === 4) {
                const len = Math.hypot(out[0], out[1], out[2], out[3]);
                if (len > 1e-20) {
                    out[0] /= len; out[1] /= len; out[2] /= len; out[3] /= len;
                } else {
                    out[0] = 0; out[1] = 0; out[2] = 0; out[3] = 1;
                }
            }
            return out;
        };
    if (count === 1 || time <= times[0]) return readKey(0);
    if (time >= times[count - 1]) return readKey(count - 1);
    const lo = findInterval(times, time);
    if (time === times[lo]) return readKey(lo);
    if (channel.interpolation === "STEP") return readKey(lo);
    const hi = lo + 1;
    if (times[hi] === times[lo]) return readKey(lo);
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
            const outT0 = values[base0 + 2 * components + c];
            const inT1 = values[base1 + c];
            const v1 = values[base1 + components + c];
            out[c] = h00 * v0 + h10 * dt * outT0 + h01 * v1 + h11 * dt * inT1;
        }
        if (channel.isQuaternion && components === 4) {
            const len = Math.hypot(out[0], out[1], out[2], out[3]);
            if (len > 1e-20) {
                out[0] /= len; out[1] /= len; out[2] /= len; out[3] /= len;
            } else {
                out[0] = 0; out[1] = 0; out[2] = 0; out[3] = 1;
            }
        }
        return out;
    }
    const base0 = lo * components;
    const base1 = hi * components;
    if (channel.isQuaternion && components === 4) {
        const a = readKey(lo);
        let b = readKey(hi);
        let dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
        if (dot < 0) { b = [-b[0], -b[1], -b[2], -b[3]]; dot = -dot; }
        if (dot > 0.9995) {
            const out = [a[0] + (b[0] - a[0]) * s, a[1] + (b[1] - a[1]) * s, a[2] + (b[2] - a[2]) * s, a[3] + (b[3] - a[3]) * s];
            const len = Math.hypot(out[0], out[1], out[2], out[3]) || 1;
            return [out[0] / len, out[1] / len, out[2] / len, out[3] / len];
        }
        const theta0 = Math.acos(Math.max(-1, Math.min(1, dot)));
        const sinTheta0 = Math.sin(theta0);
        const theta = theta0 * s;
        const k0 = Math.sin(theta0 - theta) / sinTheta0;
        const k1 = Math.sin(theta) / sinTheta0;
        const out = [a[0] * k0 + b[0] * k1, a[1] * k0 + b[1] * k1, a[2] * k0 + b[2] * k1, a[3] * k0 + b[3] * k1];
        const len = Math.hypot(out[0], out[1], out[2], out[3]) || 1;
        return [out[0] / len, out[1] / len, out[2] / len, out[3] / len];
    }
    const out = new Array<number>(components);
    for (let c = 0; c < components; c++) {
        const a = values[base0 + c];
        out[c] = a + (values[base1 + c] - a) * s;
    }
    return out;
}

/**
 * 采样 KHR_animation_pointer 属性轨道，支持 LINEAR、STEP、CUBICSPLINE 与四元数球面插值。
 * `time` 超出范围时按 glTF 语义钳制首/尾值；`loop=true` 时按 `track.duration` 取模回绕。
 * @param track 属性动画轨道；存在 `channelData` 时优先使用其中的原始通道数据。
 * @param time 要采样的时间（秒）。
 * @param loop 是否按轨道持续时间循环回绕。
 */
export function sampleGltfPropertyTrack(
    track: Pick<GltfPropertyTrack, "times" | "values" | "componentCount" | "interpolation" | "channelData" | "duration" | "isQuaternion"> | PropertyAnimationTrack & {
        /** 可选的直接关键帧时间数组。 */
        times?: Float32Array;
        /** 可选的直接关键帧输出值数组。 */
        values?: Float32Array;
        /** 可选的每个采样值分量数量。 */
        componentCount?: number;
        /** 可选的关键帧插值模式。 */
        interpolation?: "LINEAR" | "STEP" | "CUBICSPLINE";
        /** 可选的原始动画通道数据。 */
        channelData?: AnimationChannelData;
        /** 可选的动画持续时间（秒），用于循环回绕。 */
        duration?: number;
        /** 可选的输出四元数标记。 */
        isQuaternion?: boolean;
    },
    time: number,
    loop: boolean = false
): number[] {
    const anyTrack = track as any;
    const channel = anyTrack.channelData
        ? {
            times: anyTrack.channelData.times,
            values: anyTrack.channelData.values,
            componentCount: anyTrack.channelData.componentCount,
            interpolation: anyTrack.channelData.interpolation,
            isQuaternion: !!anyTrack.isQuaternion
        }
        : {
            times: anyTrack.times,
            values: anyTrack.values,
            componentCount: anyTrack.componentCount,
            interpolation: anyTrack.interpolation ?? "LINEAR",
            isQuaternion: !!anyTrack.isQuaternion
        };
    return samplePropertyChannel(channel, time, { loop, duration: anyTrack.duration });
}

/**
 * 在给定时间点采样属性通道，构造可写入 PropertyAnimationTrack 的关键帧列表。
 * @param track 待采样的原始属性通道。
 * @param times 要采样的时间数组（秒）。
 */
export function samplePropertyKeyframes(track: PropertyChannelInput, times: ArrayLike<number>): PropertyKeyframe[] {
    const out: PropertyKeyframe[] = [];
    for (let i = 0; i < times.length; i++) {
        out.push({ time: times[i], value: samplePropertyChannel(track, times[i]) });
    }
    return out;
}
