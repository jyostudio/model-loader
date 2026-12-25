/**
 * Autodesk 3D Studio (.3ds) 二进制加载器。
 *
 * 支持常见编辑器 chunk：对象与三角网格、顶点/UV/面/面材质组/平滑组、0x4160 编辑器矩阵、
 * 材质库（颜色、shininess、transparency、自发光、材质标志、diffuse/其它贴图与 UV 缩放/偏移）。
 * 未知 chunk 按声明长度安全跳过；所有块长度、计数与父块边界均做严格校验。
 * 3DS 使用 Z-up；本加载器保留源坐标与绕序，不隐式换算轴向/单位。
 * 无 Keyframer 时保持编辑器空间顶点坐标与 metadata 兼容；存在有效 Keyframer 节点时，
 * 应用 lib3ds 语义的 0x4160/pivot 节点局部化与静态节点放置（烘焙进网格并记录
 * meshWorldTransform/SceneNode），并把 POS/ROT/SCALE 轨道转换为 AnimationClip。
 * 贴图在 parse() 中同步解析 resources/resolveResource，在 load() 中异步预取
 * resources/resolveResource/resourceLoader/fetch，并保留外部文件路径与错误信息。
 */
import { Matrix, Vector3 } from "@jyostudio/math";
import type { AnimationChannelData } from "../../core/animation-utils.js";
import { defineLazyProperty, mapLazyProperty } from "../../core/lazy-property.js";
import type { ModelLoadOptions, ModelResourceData } from "../../core/load-options.js";
import type { Camera, Face, Light, Material, Mesh, Model, MorphTarget, SceneNode, TextureMap } from "../../core/model.js";
import { decodeLatin1, toUint8Array } from "../../utils/binary.js";
import { cloneMesh, createEmptyMesh, createEmptyModel, transformMeshInPlace } from "../../utils/geometry.js";
import {
    basenameFromPath,
    decodeDataUri,
    isDataUri,
    lookupResource,
    lookupResourceSync,
    requireResource,
    resolveResourceUrl,
    resourceToBytes
} from "../../utils/resource.js";
import {
    identityMat4,
    isIdentityMat4,
    multiplyMat4,
    translationMat4,
    tryInvertMat4
} from "../../utils/transform.js";
import {
    createEmptyKeyframer,
    decodeKfTrackFlags,
    evaluateKeyframerScalar,
    evaluateKeyframerVec,
    finalizeKeyframer,
    parseKeyframerChunk,
    type FinalizedKeyframer,
    type KfFinalizedNode,
    type KfNodeRecord,
    type KfNodeType,
    type KfRotKey,
    type KfTrack,
    type KfVec3Key,
    type ParsedKeyframer
} from "./keyframer.js";

/** 3DS 面中缺省属性的共享空索引数组（只读约定，减少逐面空数组分配）。 */
const EMPTY_INDEX_ARRAY = new Uint32Array(0);

const CHUNK = Object.freeze({
    MAIN: 0x4d4d,
    VERSION: 0x0002,
    EDITOR: 0x3d3d,
    KEYFRAMER: 0xb000,
    MATERIAL: 0xafff,
    OBJECT: 0x4000,
    MESH: 0x4100,
    VERTICES: 0x4110,
    VERTEX_FLAGS: 0x4111,
    FACES: 0x4120,
    FACE_MATERIAL: 0x4130,
    UVS: 0x4140,
    SMOOTHING: 0x4150,
    LOCAL_MATRIX: 0x4160,
    MESH_COLOR: 0x4165,
    MESH_MAPPING: 0x4170,
    BOX_MAP: 0x4190,
    EDITOR_MASTER_SCALE: 0x0100,
    EDITOR_MESH_VERSION: 0x3d3e,
    EDITOR_AMBIENT: 0x2100,
    OBJECT_LIGHT: 0x4600,
    OBJECT_CAMERA: 0x4700,
    OBJ_HIDDEN: 0x4010,
    MAT_NAME: 0xa000,
    MAT_AMBIENT: 0xa010,
    MAT_DIFFUSE: 0xa020,
    MAT_SPECULAR: 0xa030,
    MAT_SHININESS: 0xa040,
    MAT_SHIN2PCT: 0xa041,
    MAT_TRANSPARENCY: 0xa050,
    MAT_XPFALL: 0xa052,
    MAT_REFBLUR: 0xa053,
    MAT_SELF_ILLUM: 0xa080,
    MAT_TWO_SIDE: 0xa081,
    MAT_DECAL: 0xa082,
    MAT_ADDITIVE: 0xa083,
    MAT_SELF_ILPCT: 0xa084,
    MAT_WIRE: 0xa085,
    MAT_WIRE_SIZE: 0xa087,
    MAT_FACEMAP: 0xa088,
    MAT_PHONGSOFT: 0xa08c,
    MAT_WIREABS: 0xa08e,
    MAT_IN_TRANC: 0xa08a,
    MAT_BUMP_PERCENT: 0xa252,
    MAT_SHADING: 0xa100,
    MAT_TEXMAP: 0xa200,
    MAT_SPECMAP: 0xa204,
    MAT_OPACMAP: 0xa210,
    MAT_REFLMAP: 0xa220,
    MAT_BUMPMAP: 0xa230,
    MAT_USE_XPFALL: 0xa240,
    MAT_USE_REFBLUR: 0xa250,
    MAT_TEX2MAP: 0xa33a,
    MAT_SHINMAP: 0xa33c,
    MAT_SELFIMAP: 0xa33d,
    MAT_TEXMASK: 0xa33e,
    MAT_TEX2MASK: 0xa340,
    MAT_OPACMASK: 0xa342,
    MAT_BUMPMASK: 0xa344,
    MAT_SHINMASK: 0xa346,
    MAT_SPECMASK: 0xa348,
    MAT_SELFIMASK: 0xa34a,
    MAT_REFLMASK: 0xa34c,
    MAT_ACUBIC: 0xa310,
    SXP_TEXT_DATA: 0xa320,
    SXP_TEXT2_DATA: 0xa321,
    SXP_OPAC_DATA: 0xa322,
    SXP_BUMP_DATA: 0xa324,
    SXP_SPEC_DATA: 0xa325,
    SXP_SHIN_DATA: 0xa326,
    SXP_SELFI_DATA: 0xa328,
    SXP_TEXTMASK_DATA: 0xa32a,
    SXP_TEXT2MASK_DATA: 0xa32c,
    SXP_OPACMASK_DATA: 0xa32e,
    SXP_BUMPMASK_DATA: 0xa330,
    SXP_SPECMASK_DATA: 0xa332,
    SXP_SHINMASK_DATA: 0xa334,
    SXP_SELFIMASK_DATA: 0xa336,
    SXP_REFLMASK_DATA: 0xa338,
    MAP_FILENAME: 0xa300,
    MAP_TILING: 0xa351,
    MAP_TEXBLUR: 0xa353,
    MAP_USCALE: 0xa354,
    MAP_VSCALE: 0xa356,
    MAP_UOFFSET: 0xa358,
    MAP_VOFFSET: 0xa35a,
    MAP_ANGLE: 0xa35c,
    MAP_COL1: 0xa360,
    MAP_COL2: 0xa362,
    MAP_RCOL: 0xa364,
    MAP_GCOL: 0xa366,
    MAP_BCOL: 0xa368,
    PROC_NAME: 0x4181,
    PROC_DATA: 0x4182,
    DL_OFF: 0x4620,
    DL_ATTENUATE: 0x4625,
    DL_RAYSHAD: 0x4627,
    DL_SHADOWED: 0x4630,
    DL_LOCAL_SHADOW2: 0x4641,
    DL_SEE_CONE: 0x4650,
    DL_SPOT_RECTANGULAR: 0x4651,
    DL_SPOT_OVERSHOOT: 0x4652,
    DL_SPOT_PROJECTOR: 0x4653,
    DL_EXCLUDE: 0x4654,
    DL_SPOT_ROLL: 0x4656,
    DL_SPOT_ASPECT: 0x4657,
    DL_RAY_BIAS: 0x4658,
    DL_INNER_RANGE: 0x4659,
    DL_OUTER_RANGE: 0x465a,
    DL_MULTIPLIER: 0x465b,
    DL_SPOTLIGHT: 0x4610,
    CAM_SEE_CONE: 0x4710,
    CAM_RANGES: 0x4720,
    COLOR_F: 0x0010,
    COLOR_24: 0x0011,
    LIN_COLOR_24: 0x0012,
    LIN_COLOR_F: 0x0013,
    INT_PERCENTAGE: 0x0030,
    FLOAT_PERCENTAGE: 0x0031
});

const MAX_UV_MISMATCH_RECORDS = 4096;

type Rgb = [number, number, number];
type TextureSlot =
    | "diffuseMap"
    | "diffuseMap2"
    | "specularMap"
    | "alphaMap"
    | "reflectionMap"
    | "bumpMap"
    | "specularExponentMap"
    | "emissiveMap";

/** 3DS 加载选项（在通用 ModelLoadOptions 之上扩展 3DS 专用的时间/单位/轴向解释）。 */
export interface ThreeDSLoadOptions extends ModelLoadOptions {
    /** 帧率（默认 30，3DS 文件本身不存储帧率）。必须为有限正数。 */
    fps?: number;
    /** 统一长度缩放（默认 1）。应用到顶点、平移、相机/灯光位置/范围、morph 增量等。 */
    unitScale?: number;
    /** 目标上轴（默认 "Z"，保留 3DS 源约定）；"Y" 时执行 Z-up → Y-up 旋转： (x,y,z) → (x,z,-y)。 */
    upAxis?: "Z" | "Y";
    /** 显式轴转换开关；省略时由 upAxis === "Y" 决定。 */
    axisConversion?: boolean;
}

export interface MeshMappingInfo {
    /**
     * 0x4170 记录的原始映射类型数值（0 平面、1 柱面、2 球面）。
     */
    mapType: number;
    /**
     * 映射类型的可读名称：planar、cylindrical、spherical 或 unknown。
     */
    mapTypeName: "planar" | "cylindrical" | "spherical" | "unknown";
    /**
     * 映射平铺参数 [u, v]。
     */
    tiling: [number, number];
    /**
     * 映射 icon 在对象空间中的位置。
     */
    position: [number, number, number];
    /**
     * 映射缩放系数。
     */
    scale: number;
    /** 行向量 4×4 矩阵（3DS 4×3 icon 矩阵 + 隐式末列）。 */
    matrix: number[];
    /**
     * 平面映射尺寸 [width, height]。
     */
    planarSize: [number, number];
    /**
     * 柱面映射高度。
     */
    cylinderHeight: number;
}

export interface MeshBoxMapInfo {
    /**
     * 正面（第 1 个面）的材质名。
     */
    front: string;
    /**
     * 背面（第 2 个面）的材质名。
     */
    back: string;
    /**
     * 左面（第 3 个面）的材质名。
     */
    left: string;
    /**
     * 右面（第 4 个面）的材质名。
     */
    right: string;
    /**
     * 顶面（第 5 个面）的材质名。
     */
    top: string;
    /**
     * 底面（第 6 个面）的材质名。
     */
    bottom: string;
    /**
     * 非空的面材质名列表。
     */
    materials: string[];
}

export interface SxpDataRecord {
    /**
     * SXP 数据块的 16 位 chunk ID。
     */
    chunkId: number;
    /**
     * chunk ID 的 0xNNNN 十六进制文本。
     */
    hexId: string;
    /**
     * 该 SXP 数据所属的材质贴图槽位。
     */
    targetSlot: TextureSlot;
    /**
     * SXP 数据用于普通贴图（map）还是 mask（mask）。
     */
    role: "map" | "mask";
    /**
     * 原始数据字节长度。
     */
    byteLength: number;
    /**
     * 原始数据副本（不解释插件内部格式）。
     */
    bytes: Uint8Array;
    /**
     * 标记该数据为插件私有定义，固定为 true。
     */
    pluginDefined: true;
    /**
     * 可打印 ASCII 与数值的预览对象。
     */
    preview: {
        /** 可打印 ASCII 文本预览（前 256 字节均可打印或为 NUL，且去空白后非空时提供）。 */
        ascii?: string;
        /** 前 64 个按小端 float32 解释的数值预览。 */
        floats?: number[];
        /** 前 64 个按小端 uint32 解释的数值预览。 */
        dwords?: number[];
    };
}

export interface EditorLightSpotRecord {
    /**
     * 聚光灯照射目标位置。
     */
    target: [number, number, number];
    /**
     * 热点角（度）。
     */
    hotspot: number;
    /**
     * 衰减角（度）。
     */
    falloff: number;
    /**
     * 是否启用光线追踪阴影。
     */
    rayShadows: boolean;
    /**
     * 是否投射阴影（0x4630）。
     */
    castShadows: boolean;
    /**
     * 局部阴影参数（bias/filter/mapSize）。
     */
    localShadow?: {
        /** 阴影深度偏移（bias）。 */
        bias: number;
        /** 阴影滤波大小。 */
        filter: number;
        /** 阴影贴图尺寸。 */
        mapSize: number;
    };
    /**
     * 是否显示光锥。
     */
    seeCone: boolean;
    /**
     * 聚光灯是否使用矩形光斑。
     */
    rectangular: boolean;
    /**
     * 是否允许光斑超出衰减范围。
     */
    overshoot: boolean;
    /**
     * 投影贴图文件名。
     */
    projector?: string;
    /**
     * 聚光灯绕视线的滚转角度。
     */
    roll: number;
    /**
     * 聚光灯纵横比。
     */
    aspect?: number;
    /**
     * 光线追踪阴影偏移。
     */
    rayBias?: number;
}

export interface EditorLightRecord {
    /**
     * 灯光在编辑器对象中的顺序索引。
     */
    objectIndex: number;
    /**
     * 灯光对象名。
     */
    name: string;
    /**
     * 灯光位置（源坐标与单位）。
     */
    position: [number, number, number];
    /**
     * 灯光 RGB 颜色（0..1）。
     */
    color: Rgb;
    /**
     * 灯光是否关闭。
     */
    off: boolean;
    /**
     * 是否启用衰减。
     */
    attenuation: boolean;
    /**
     * 0x4625 衰减数值（块内带 float 时提供）。
     */
    attenuationValue?: number;
    /**
     * 不参与照明的对象名列表。
     */
    exclude: string[];
    /**
     * 内衰减范围。
     */
    innerRange?: number;
    /**
     * 外衰减范围。
     */
    outerRange?: number;
    /**
     * 灯光强度倍增系数。
     */
    multiplier?: number;
    /**
     * 聚光灯参数（仅聚光灯提供）。
     */
    spotlight?: EditorLightSpotRecord;
    /**
     * 编辑器隐藏标志（0x4010）。
     */
    editorHidden: boolean;
    /**
     * 解析到的对象标志名称列表。
     */
    objectFlags: string[];
}

export interface EditorCameraRecord {
    /**
     * 相机在编辑器对象中的顺序索引。
     */
    objectIndex: number;
    /**
     * 相机对象名。
     */
    name: string;
    /**
     * 相机位置（源坐标与单位）。
     */
    position: [number, number, number];
    /**
     * 相机观察目标位置。
     */
    target: [number, number, number];
    /**
     * 相机绕视线的滚转角度（editor.bank）。
     */
    bank: number;
    /**
     * 镜头焦距（3DS 单位）。
     */
    lens: number;
    /**
     * 由 lens 换算的视场角（2400 / |lens|，lens=0 时为 45）。
     */
    fov: number;
    /**
     * 是否显示视锥。
     */
    seeCone: boolean;
    /**
     * 近裁剪范围。
     */
    nearRange?: number;
    /**
     * 远裁剪范围。
     */
    farRange?: number;
    /**
     * 编辑器隐藏标志。
     */
    editorHidden: boolean;
    /**
     * 解析到的对象标志名称列表。
     */
    objectFlags: string[];
}

interface Chunk {
    /**
     * chunk 的 16 位 ID。
     */
    id: number;
    /**
     * chunk 头在文件中的起始偏移。
     */
    start: number;
    /**
     * chunk 数据区起始偏移（chunk 头之后）。
     */
    dataStart: number;
    /**
     * chunk 结束偏移（不含）。
     */
    end: number;
}

interface MeshBuildState {
    /**
     * 顶点缓冲（xyz + 1，4 分量）。
     */
    vertices?: Float32Array;
    /**
     * 是否已解析顶点块。
     */
    hasVertices: boolean;
    /**
     * 面数组。
     */
    faces?: Face[];
    /**
     * 是否已解析面块。
     */
    hasFaces: boolean;
    /**
     * 逐顶点 UV 缓冲（u, v）。
     */
    rawUVs?: Float32Array;
    /**
     * UV 数量。
     */
    rawUVCount?: number;
    /**
     * 0x4160 转换后的行向量 4×4 矩阵。
     */
    localMatrix?: Float32Array;
    /**
     * 0x4165 编辑器调色板索引。
     */
    editorColorIndex?: number;
    /**
     * 0x4170 纹理映射信息。
     */
    mappingInfo?: MeshMappingInfo;
    /**
     * 0x4190 箱式映射信息。
     */
    boxMap?: MeshBoxMapInfo;
    /**
     * 0x4111 逐顶点标志。
     */
    vertexFlags?: Uint16Array;
    /**
     * 外部进程名（0x4181）。
     */
    processName?: string;
    /**
     * 外部进程参数原始字节（0x4182）。
     */
    processData?: Uint8Array;
}

interface EditorMeshRecord {
    /**
     * 编辑器对象顺序索引。
     */
    objectIndex: number;
    /**
     * 对象名。
     */
    name: string;
    /**
     * 构建完成的 Mesh。
     */
    mesh: Mesh;
    /**
     * 0x4160 行向量矩阵（如有）。
     */
    localMatrix?: Float32Array;
    /**
     * 0x4165 调色板索引。
     */
    editorColorIndex?: number;
    /**
     * 编辑器隐藏标志。
     */
    editorHidden: boolean;
    /**
     * 对象标志名称列表。
     */
    objectFlags: string[];
    /**
     * 0x4170 映射信息。
     */
    mappingInfo?: MeshMappingInfo;
    /**
     * 0x4190 箱式映射。
     */
    boxMap?: MeshBoxMapInfo;
    /**
     * 0x4111 顶点标志。
     */
    vertexFlags?: Uint16Array;
    /**
     * 外部进程名。
     */
    processName?: string;
    /**
     * 外部进程参数原始字节。
     */
    processData?: Uint8Array;
}

interface ParserState {
    /**
     * 完整文件字节数组。
     */
    bytes: Uint8Array;
    /**
     * 基于 bytes 的 DataView。
     */
    view: DataView;
    /**
     * 解析出的材质列表。
     */
    materialsList: Material[];
    /**
     * 编辑器网格记录列表。
     */
    meshes: EditorMeshRecord[];
    /**
     * 编辑器灯光记录列表。
     */
    lights: EditorLightRecord[];
    /**
     * 编辑器相机记录列表。
     */
    cameras: EditorCameraRecord[];
    /**
     * 已读取的 0x4000 对象总数。
     */
    namedObjectCount: number;
    /**
     * 是否存在 0xB000 chunk。
     */
    hasKeyframer: boolean;
    /**
     * 解析中的 Keyframer 结果。
     */
    keyframer: ParsedKeyframer;
    /**
     * 未识别 chunk 的出现次数。
     */
    unknownChunkCount: number;
    /**
     * 未识别 chunk 的 ID 集合。
     */
    unknownChunkIds: Set<number>;
    /**
     * UV 数与顶点数不一致的记录（截至上限）。
     */
    uvMismatches: Array<{
        /** 不一致的对象名。 */
        object: string;
        /** 该对象的顶点数。 */
        vertexCount: number;
        /** 该对象的 UV 数量。 */
        uvCount: number;
    }>;
    /**
     * 超出记录上限后未写入的 UV 不一致次数。
     */
    uvMismatchOverflow: number;
    /**
     * 按对象名记录的 0x4160 行向量矩阵。
     */
    editorMatrices: Record<string, number[]>;
    /**
     * 已保留 0x4160 矩阵的网格数。
     */
    localMatricesPreserved: number;
    /**
     * 接近单位矩阵的 0x4160 数量（仍保留于 metadata）。
     */
    identityMatricesSkipped: number;
    /**
     * 按对象名记录的 0x4165 调色板索引。
     */
    editorColorIndices: Record<string, number>;
    /**
     * 重复材质名集合。
     */
    duplicateMaterialNames: Set<string>;
    /**
     * 被面引用但材质库缺失的材质名集合。
     */
    missingMaterials: Set<string>;
    /**
     * 0x0100 MASTER_SCALE 数值（仅记录）。
     */
    masterScale?: number;
    /**
     * 0x3D3E MESH_VERSION 数值。
     */
    meshVersion?: number;
    /**
     * 0x2100 环境色（RGB 0..1）。
     */
    editorAmbient?: Rgb;
    /**
     * 按对象名汇总的 0x4170 映射信息。
     */
    mappingInfos: Record<string, MeshMappingInfo>;
    /**
     * 按对象名汇总的箱式映射。
     */
    boxMaps: Record<string, MeshBoxMapInfo>;
    /**
     * 按对象名汇总的顶点标志数组。
     */
    vertexFlags: Record<string, number[]>;
    /**
     * 材质特性统计。
     */
    materialFeatures: {
        /**
         * 已解析的 mask 贴图数量。
         */
        masks: number;
        /**
         * 已解析的 SXP 数据块数量。
         */
        sxpBlocks: number;
        /**
         * 合成的纯 SXP 程序贴图数量。
         */
        proceduralMaps: number;
        /**
         * ACUBIC 自动反射块数量。
         */
        autoCubicReflection: number;
        /**
         * 参与箱式映射的材质名列表。
         */
        boxMappedMaterials: string[];
    };
}

/**
 * 抛出带 ThreeDSLoader 前缀与上下文的解析错误。
 * @param context 错误所在的 chunk 或对象上下文。
 * @param message 错误说明文本。
 * @returns 该函数始终抛出 Error，不会返回。
 */
function fail(context: string, message: string): never {
    throw new Error(`ThreeDSLoader: ${context}: ${message}`);
}

/**
 * 提取错误对象的可读消息；非 Error 值转为字符串。
 * @param error 捕获到的错误值。
 * @returns 错误消息字符串。
 */
function describeError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * 把 chunk ID 格式化为 0xNNNN 大写十六进制文本。
 * @param id 16 位 chunk ID。
 * @returns 格式化后的十六进制标识。
 */
function hexId(id: number): string {
    return `0x${id.toString(16).toUpperCase().padStart(4, "0")}`;
}

/**
 * 把数值钳制到 [0, 1] 区间。
 * @param value 原始数值。
 * @returns 钳制后的数值。
 */
function clamp01(value: number): number {
    return value < 0 ? 0 : value > 1 ? 1 : value;
}

/**
 * 把百分比数值钳制到 [0, 100] 区间。
 * @param value 原始百分比数值。
 * @returns 钳制后的百分比。
 */
function clampPercent(value: number): number {
    return value < 0 ? 0 : value > 100 ? 100 : value;
}

/**
 * 3DS 规范中 0x0031 FLOAT_PERCENTAGE 以 0..1 存储，需转为 0..100 百分比；为兼容历史导出器，大于 1 的浮点值按已是百分比处理。
 * @param value 0x0031 浮点百分比原始值。
 * @returns 换算并钳制到 0..100 的百分比。
 */
function floatPercentageToPercent(value: number): number {
    const percent = value <= 1 ? value * 100 : value;
    return clampPercent(percent);
}

/**
 * 安全判断对象是否拥有自身属性（忽略原型链）。
 * @param target 目标对象。
 * @param key 属性名。
 * @returns 存在自身属性时返回 true。
 */
function hasOwn(target: object, key: string): boolean {
    return Object.prototype.hasOwnProperty.call(target, key);
}

/**
 * 以可枚举、可写、可配置的数据属性方式把值写入对象自身属性（绕过原型 setter）。
 * @param target 目标对象。
 * @param key 属性名。
 * @param value 要写入的值。
 * @returns 无返回值。
 */
function setOwn(target: { [key: string]: any }, key: string, value: any): void {
    Object.defineProperty(target, key, {
        value,
        enumerable: true,
        configurable: true,
        writable: true
    });
}

/**
 * 记录一个未识别的 chunk ID 并累加未知块计数。
 * @param state 解析状态。
 * @param id 未知 chunk 的 16 位 ID。
 * @returns 无返回值。
 */
function noteUnknown(state: ParserState, id: number): void {
    state.unknownChunkCount++;
    state.unknownChunkIds.add(id);
}

/**
 * 迭代 [start, end) 范围内的 3DS chunk，并严格校验 chunk 头长度、最小长度与父块边界。
 * @param view 底层字节视图。
 * @param start 扫描起始偏移。
 * @param end 父块结束偏移（不含）。
 * @param context 错误上下文。
 * @returns 逐个产出 chunk 的 ID 与边界信息。
 */
function* iterateChunks(view: DataView, start: number, end: number, context: string): Generator<Chunk> {
    let position = start;
    while (position < end) {
        if (end - position < 6) {
            fail(context, `chunk 头被截断（偏移 ${position}，父块剩余 ${end - position} 字节）。`);
        }
        const id = view.getUint16(position, true);
        const length = view.getUint32(position + 2, true);
        if (length < 6) {
            fail(context, `chunk ${hexId(id)} 长度非法: ${length}（偏移 ${position}，长度至少为 6）。`);
        }
        if (length > end - position) {
            fail(context, `chunk ${hexId(id)} 长度 ${length} 超出父块边界（偏移 ${position}，父块剩余 ${end - position} 字节）。`);
        }
        yield { id, start: position, dataStart: position + 6, end: position + length };
        position += length;
    }
}

/**
 * 读取以 NUL 结尾的 Latin-1 字符串。
 * @param bytes 文件字节数组。
 * @param start 字符串起始偏移。
 * @param end 所在 chunk 的结束偏移（不含）。
 * @param context 错误上下文。
 * @param requireNul 缺少 NUL 终止符时是否报错。
 * @returns 解码后的文本与下一字段的读取位置。
 */
function readCString(
    bytes: Uint8Array,
    start: number,
    end: number,
    context: string,
    requireNul: boolean
): {
    /** 解码得到的字符串。 */
    text: string;
    /** 下一字段读取位置（已跳过 NUL）。 */
    next: number;
} {
    let position = start;
    while (position < end && bytes[position] !== 0) position++;
    if (position >= end && requireNul) {
        fail(context, `字符串在 chunk 结束偏移 ${end} 前缺少 NUL 终止符（可能截断）。`);
    }
    const text = decodeLatin1(bytes.subarray(start, position));
    return { text, next: position < end ? position + 1 : end };
}

/**
 * 读取小端 float32 并校验其为有限数。
 * @param view 底层字节视图。
 * @param offset 要读取的字节偏移。
 * @param context 错误上下文。
 * @param label 字段名称，用于错误消息。
 * @returns 有限浮点值。
 */
function readFloat32(view: DataView, offset: number, context: string, label: string): number {
    const value = view.getFloat32(offset, true);
    if (!Number.isFinite(value)) {
        fail(context, `${label} 不是有限浮点数（偏移 ${offset}）。`);
    }
    return value;
}

/**
 * 把 3 个字节读取为归一化 RGB 颜色（0..1）。
 * @param view 底层字节视图。
 * @param offset 颜色起始字节偏移。
 * @returns RGB 颜色三元组。
 */
function colorFromBytes(view: DataView, offset: number): Rgb {
    return [
        view.getUint8(offset) / 255,
        view.getUint8(offset + 1) / 255,
        view.getUint8(offset + 2) / 255
    ];
}

/**
 * 读取 3 个 float 并钳制为 0..1 的 RGB 颜色。
 * @param view 底层字节视图。
 * @param offset 颜色起始字节偏移。
 * @param context 错误上下文。
 * @param label 颜色字段名称。
 * @returns RGB 颜色三元组。
 */
function colorFromFloats(view: DataView, offset: number, context: string, label: string): Rgb {
    return [
        clamp01(readFloat32(view, offset, context, `${label}.r`)),
        clamp01(readFloat32(view, offset + 4, context, `${label}.g`)),
        clamp01(readFloat32(view, offset + 8, context, `${label}.b`))
    ];
}

/**
 * 解析颜色 chunk（0x0010/0x0011/0x0012/0x0013），返回归一化 RGB 颜色。
 * @param state 解析状态。
 * @param chunk 颜色 chunk。
 * @param context 错误上下文。
 * @returns RGB 颜色三元组（0..1）。
 */
function parseColorChunk(state: ParserState, chunk: Chunk, context: string): Rgb {
    const length = chunk.end - chunk.dataStart;
    switch (chunk.id) {
        case CHUNK.COLOR_F:
        case CHUNK.LIN_COLOR_F:
            if (length !== 12) {
                fail(context, `颜色 chunk ${hexId(chunk.id)} 长度应为 12 字节（3 float），实际 ${length}。`);
            }
            return colorFromFloats(state.view, chunk.dataStart, context, hexId(chunk.id));
        case CHUNK.COLOR_24:
        case CHUNK.LIN_COLOR_24:
            if (length !== 3) {
                fail(context, `颜色 chunk ${hexId(chunk.id)} 长度应为 3 字节（RGB），实际 ${length}。`);
            }
            return colorFromBytes(state.view, chunk.dataStart);
        default:
            fail(context, `内部错误：chunk ${hexId(chunk.id)} 不是颜色 chunk。`);
    }
}

/**
 * 判断 chunk ID 是否为受支持的颜色块（float 或 24 位、线性或非线性）。
 * @param id chunk 的 16 位 ID。
 * @returns 是颜色块时返回 true。
 */
function isColorChunk(id: number): boolean {
    return id === CHUNK.COLOR_F || id === CHUNK.COLOR_24 || id === CHUNK.LIN_COLOR_24 || id === CHUNK.LIN_COLOR_F;
}

/**
 * 解析颜色块：支持裸 3 字节 RGB、12 字节 float RGB 或包含颜色子块的容器；空块返回 undefined。
 * @param state 解析状态。
 * @param chunk 颜色块 chunk。
 * @param context 错误上下文。
 * @returns RGB 颜色，未提供时为 undefined。
 */
function parseColorBlock(state: ParserState, chunk: Chunk, context: string): Rgb | undefined {
    const length = chunk.end - chunk.dataStart;
    if (length === 3) return colorFromBytes(state.view, chunk.dataStart);
    if (length === 12) return colorFromFloats(state.view, chunk.dataStart, context, "原始颜色");
    if (length === 0) return undefined;
    let color: Rgb | undefined;
    for (const sub of iterateChunks(state.view, chunk.dataStart, chunk.end, `${context} ${hexId(chunk.id)}`)) {
        if (isColorChunk(sub.id)) {
            color = parseColorChunk(state, sub, `${context} ${hexId(chunk.id)}`);
        } else {
            noteUnknown(state, sub.id);
        }
    }
    return color;
}

/**
 * 解析百分比 chunk（0x0030 整数百分比或 0x0031 浮点百分比），返回 0..100 的百分数。
 * @param state 解析状态。
 * @param chunk 百分比 chunk。
 * @param context 错误上下文。
 * @returns 0..100 的百分比。
 */
function parsePercentageChunk(state: ParserState, chunk: Chunk, context: string): number {
    const length = chunk.end - chunk.dataStart;
    if (chunk.id === CHUNK.INT_PERCENTAGE) {
        if (length !== 2) {
            fail(context, `百分比 chunk 0x0030 长度应为 2 字节，实际 ${length}。`);
        }
        return clampPercent(state.view.getUint16(chunk.dataStart, true));
    }
    if (chunk.id === CHUNK.FLOAT_PERCENTAGE) {
        if (length !== 4) {
            fail(context, `百分比 chunk 0x0031 长度应为 4 字节，实际 ${length}。`);
        }
        const value = readFloat32(state.view, chunk.dataStart, context, "百分比");
        return floatPercentageToPercent(value);
    }
    fail(context, `内部错误：chunk ${hexId(chunk.id)} 不是百分比 chunk。`);
}

/**
 * 解析百分比容器：可为空、裸 2 字节整数、裸 4 字节 float，或包含 0x0030/0x0031 子块的容器。
 * @param state 解析状态。
 * @param chunk 百分比容器 chunk。
 * @param context 错误上下文。
 * @returns 0..100 的百分比；空块返回 undefined。
 */
function parsePercentageContainer(state: ParserState, chunk: Chunk, context: string): number | undefined {
    const length = chunk.end - chunk.dataStart;
    if (length === 0) return undefined;
    if (length === 2) return clampPercent(state.view.getUint16(chunk.dataStart, true));
    if (length === 4) {
        return floatPercentageToPercent(readFloat32(state.view, chunk.dataStart, context, "百分比"));
    }
    let percentage: number | undefined;
    for (const sub of iterateChunks(state.view, chunk.dataStart, chunk.end, `${context} ${hexId(chunk.id)}`)) {
        if (sub.id === CHUNK.INT_PERCENTAGE || sub.id === CHUNK.FLOAT_PERCENTAGE) {
            percentage = parsePercentageChunk(state, sub, `${context} ${hexId(chunk.id)}`);
        } else {
            noteUnknown(state, sub.id);
        }
    }
    return percentage;
}

/**
 * 解析自发光（0xA080）块：支持直接颜色/百分比或其子块组合。
 * @param state 解析状态。
 * @param chunk 自发光块 chunk。
 * @param context 错误上下文。
 * @returns 包含可选 color 与 percentage 的对象。
 */
function parseEmissiveBlock(
    state: ParserState,
    chunk: Chunk,
    context: string
): {
    /** 自发光颜色（块内提供时）。 */
    color?: Rgb;
    /** 自发光百分比（0..100，块内提供时）。 */
    percentage?: number;
} {
    const length = chunk.end - chunk.dataStart;
    if (length === 0) return {};
    if (length === 3) return { color: colorFromBytes(state.view, chunk.dataStart) };
    if (length === 4) {
        return {
            percentage: floatPercentageToPercent(readFloat32(state.view, chunk.dataStart, context, "0xA080 百分比"))
        };
    }
    if (length === 12) return { color: colorFromFloats(state.view, chunk.dataStart, context, "0xA080") };
    const result: {
        /** 自发光颜色（块内提供时）。 */
        color?: Rgb;
        /** 自发光百分比（0..100，块内提供时）。 */
        percentage?: number;
    } = {};
    for (const sub of iterateChunks(state.view, chunk.dataStart, chunk.end, `${context} ${hexId(chunk.id)}`)) {
        if (isColorChunk(sub.id)) {
            result.color = parseColorChunk(state, sub, `${context} ${hexId(chunk.id)}`);
        } else if (sub.id === CHUNK.INT_PERCENTAGE || sub.id === CHUNK.FLOAT_PERCENTAGE) {
            result.percentage = parsePercentageChunk(state, sub, `${context} ${hexId(chunk.id)}`);
        } else {
            noteUnknown(state, sub.id);
        }
    }
    return result;
}

const SXP_SLOT_INFO: Record<number, {
    /** 对应的材质贴图槽位。 */
    slot: TextureSlot;
    /** map 或 mask 角色。 */
    role: "map" | "mask";
    /** 贴图类型字符串。 */
    type: string;
}> = {
    [CHUNK.SXP_TEXT_DATA]: { slot: "diffuseMap", role: "map", type: "diffuse:sxp" },
    [CHUNK.SXP_TEXT2_DATA]: { slot: "diffuseMap2", role: "map", type: "diffuse2:sxp" },
    [CHUNK.SXP_OPAC_DATA]: { slot: "alphaMap", role: "map", type: "opacity:sxp" },
    [CHUNK.SXP_BUMP_DATA]: { slot: "bumpMap", role: "map", type: "bump:sxp" },
    [CHUNK.SXP_SPEC_DATA]: { slot: "specularMap", role: "map", type: "specular:sxp" },
    [CHUNK.SXP_SHIN_DATA]: { slot: "specularExponentMap", role: "map", type: "shininess:sxp" },
    [CHUNK.SXP_SELFI_DATA]: { slot: "emissiveMap", role: "map", type: "emissive:sxp" },
    [CHUNK.SXP_TEXTMASK_DATA]: { slot: "diffuseMap", role: "mask", type: "mask:diffuse:sxp" },
    [CHUNK.SXP_TEXT2MASK_DATA]: { slot: "diffuseMap2", role: "mask", type: "mask:diffuse2:sxp" },
    [CHUNK.SXP_OPACMASK_DATA]: { slot: "alphaMap", role: "mask", type: "mask:opacity:sxp" },
    [CHUNK.SXP_BUMPMASK_DATA]: { slot: "bumpMap", role: "mask", type: "mask:bump:sxp" },
    [CHUNK.SXP_SPECMASK_DATA]: { slot: "specularMap", role: "mask", type: "mask:specular:sxp" },
    [CHUNK.SXP_SHINMASK_DATA]: { slot: "specularExponentMap", role: "mask", type: "mask:shininess:sxp" },
    [CHUNK.SXP_SELFIMASK_DATA]: { slot: "emissiveMap", role: "mask", type: "mask:emissive:sxp" },
    [CHUNK.SXP_REFLMASK_DATA]: { slot: "reflectionMap", role: "mask", type: "mask:reflection:sxp" }
};

/**
 * 判断 chunk ID 是否为已知的 SXP 程序纹理数据块。
 * @param id chunk 的 16 位 ID。
 * @returns 是 SXP 数据块时返回 true。
 */
function isSxpChunk(id: number): boolean {
    return hasOwn(SXP_SLOT_INFO, String(id));
}

/**
 * 读取 SXP 插件私有数据块，保留原始字节并生成 ASCII/float/dword 预览。
 * @param state 解析状态。
 * @param chunk SXP 数据 chunk。
 * @param info 该 chunk 对应的槽位、map/mask 角色与类型。
 * @returns SXP 数据记录（含原始字节与预览）。
 */
function parseSxpRecord(
    state: ParserState,
    chunk: Chunk,
    info: {
        /** 对应的材质贴图槽位。 */
        slot: TextureSlot;
        /** map 或 mask 角色。 */
        role: "map" | "mask";
        /** 贴图类型字符串。 */
        type: string;
    }
): SxpDataRecord {
    const length = chunk.end - chunk.dataStart;
    const bytes = state.bytes.slice(chunk.dataStart, chunk.end);
    const preview: SxpDataRecord["preview"] = {};
    let ascii = "";
    let printable = length > 0;
    for (let i = 0; i < length && i < 256; i++) {
        const b = bytes[i];
        if (b >= 32 && b < 127) ascii += String.fromCharCode(b);
        else if (b !== 0) {
            printable = false;
            break;
        }
    }
    if (printable && ascii.trim().length > 0) preview.ascii = ascii;
    if (length > 0 && length % 4 === 0) {
        const count = Math.min(length / 4, 64);
        const floats = new Array<number>(count);
        const dwords = new Array<number>(count);
        for (let i = 0; i < count; i++) {
            floats[i] = state.view.getFloat32(chunk.dataStart + i * 4, true);
            dwords[i] = state.view.getUint32(chunk.dataStart + i * 4, true);
        }
        preview.floats = floats;
        preview.dwords = dwords;
    }
    return {
        chunkId: chunk.id,
        hexId: hexId(chunk.id),
        targetSlot: info.slot,
        role: info.role,
        byteLength: length,
        bytes,
        pluginDefined: true,
        preview
    };
}

/**
 * 解析纹理贴图块：文件名、tiling、UV 变换、强度、模糊、tint、SXP 与全部附加选项。
 * @param state 解析状态。
 * @param chunk 贴图块 chunk。
 * @param context 错误上下文。
 * @param textureType 贴图类型标识（diffuse、opacity、mask:diffuse 等）。
 * @param [opts] 解析选项：allowEmptyFile 允许无文件名但含 mask/SXP 数据的块仍生成贴图。
 * @returns 构造出的 TextureMap；空贴图块返回 undefined。
 */
function parseTextureMap(
    state: ParserState,
    chunk: Chunk,
    context: string,
    textureType: string,
    opts: {
        /** 允许文件名缺失但存在其他数据时仍生成贴图。 */
        allowEmptyFile?: boolean;
    } = {}
): TextureMap | undefined {
    const view = state.view;
    const mapContext = `${context} texture-map ${hexId(chunk.id)}`;
    let filename = "";
    let tiling = 0;
    let uScale = 1;
    let vScale = 1;
    let uOffset = 0;
    let vOffset = 0;
    let angle = 0;
    let strength: number | undefined;
    let blur: number | undefined;
    let tintCol1: Rgb | undefined;
    let tintCol2: Rgb | undefined;
    let tintR: Rgb | undefined;
    let tintG: Rgb | undefined;
    let tintB: Rgb | undefined;
    let sawData = false;
    const localSxp: SxpDataRecord[] = [];
    for (const sub of iterateChunks(view, chunk.dataStart, chunk.end, mapContext)) {
        const length = sub.end - sub.dataStart;
        switch (sub.id) {
            case CHUNK.MAP_FILENAME: {
                filename = readCString(state.bytes, sub.dataStart, sub.end, `${mapContext} 0xA300`, false).text;
                sawData = true;
                break;
            }
            case CHUNK.MAP_TILING: {
                if (length !== 2) fail(mapContext, `0xA351 长度应为 2 字节，实际 ${length}。`);
                tiling = view.getUint16(sub.dataStart, true);
                sawData = true;
                break;
            }
            case CHUNK.MAP_TEXBLUR: {
                if (length !== 4) fail(mapContext, `0xA353 长度应为 4 字节，实际 ${length}。`);
                blur = readFloat32(view, sub.dataStart, mapContext, "0xA353 texblur");
                sawData = true;
                break;
            }
            case CHUNK.MAP_USCALE: {
                if (length !== 4) fail(mapContext, `0xA354 长度应为 4 字节，实际 ${length}。`);
                uScale = readFloat32(view, sub.dataStart, mapContext, "0xA354 uScale");
                sawData = true;
                break;
            }
            case CHUNK.MAP_VSCALE: {
                if (length !== 4) fail(mapContext, `0xA356 长度应为 4 字节，实际 ${length}。`);
                vScale = readFloat32(view, sub.dataStart, mapContext, "0xA356 vScale");
                sawData = true;
                break;
            }
            case CHUNK.MAP_UOFFSET: {
                if (length !== 4) fail(mapContext, `0xA358 长度应为 4 字节，实际 ${length}。`);
                uOffset = readFloat32(view, sub.dataStart, mapContext, "0xA358 uOffset");
                sawData = true;
                break;
            }
            case CHUNK.MAP_VOFFSET: {
                if (length !== 4) fail(mapContext, `0xA35A 长度应为 4 字节，实际 ${length}。`);
                vOffset = readFloat32(view, sub.dataStart, mapContext, "0xA35A vOffset");
                sawData = true;
                break;
            }
            case CHUNK.MAP_ANGLE: {
                if (length !== 4) fail(mapContext, `0xA35C 长度应为 4 字节，实际 ${length}。`);
                angle = readFloat32(view, sub.dataStart, mapContext, "0xA35C angle");
                sawData = true;
                break;
            }
            case CHUNK.INT_PERCENTAGE:
            case CHUNK.FLOAT_PERCENTAGE: {
                strength = parsePercentageChunk(state, sub, mapContext);
                sawData = true;
                break;
            }
            case CHUNK.MAP_COL1: {
                if (length !== 3) fail(mapContext, `0xA360 长度应为 3 字节，实际 ${length}。`);
                tintCol1 = colorFromBytes(view, sub.dataStart);
                sawData = true;
                break;
            }
            case CHUNK.MAP_COL2: {
                if (length !== 3) fail(mapContext, `0xA362 长度应为 3 字节，实际 ${length}。`);
                tintCol2 = colorFromBytes(view, sub.dataStart);
                sawData = true;
                break;
            }
            case CHUNK.MAP_RCOL: {
                if (length !== 3) fail(mapContext, `0xA364 长度应为 3 字节，实际 ${length}。`);
                tintR = colorFromBytes(view, sub.dataStart);
                sawData = true;
                break;
            }
            case CHUNK.MAP_GCOL: {
                if (length !== 3) fail(mapContext, `0xA366 长度应为 3 字节，实际 ${length}。`);
                tintG = colorFromBytes(view, sub.dataStart);
                sawData = true;
                break;
            }
            case CHUNK.MAP_BCOL: {
                if (length !== 3) fail(mapContext, `0xA368 长度应为 3 字节，实际 ${length}。`);
                tintB = colorFromBytes(view, sub.dataStart);
                sawData = true;
                break;
            }
            default: {
                if (isSxpChunk(sub.id)) {
                    const sxp = parseSxpRecord(state, sub, SXP_SLOT_INFO[sub.id]);
                    localSxp.push(sxp);
                    state.materialFeatures.sxpBlocks++;
                    sawData = true;
                } else {
                    noteUnknown(state, sub.id);
                }
                break;
            }
        }
    }
    const file = filename.trim();
    if (!file && !(opts.allowEmptyFile && sawData) && localSxp.length === 0) return undefined;
    const noTile = (tiling & 0x10) !== 0;
    const mirror = (tiling & 0x02) !== 0;
    const wrapMode = noTile ? "clamp" : mirror ? "mirror" : "repeat";
    const decal = (tiling & 0x01) !== 0;
    const negate = (tiling & 0x08) !== 0;
    const summedArea = (tiling & 0x20) !== 0;
    const alphaSource = (tiling & 0x40) !== 0;
    const tint = (tiling & 0x80) !== 0;
    const ignoreAlpha = (tiling & 0x100) !== 0;
    const rgbTint = (tiling & 0x200) !== 0;
    const options: NonNullable<TextureMap["options"]> & { [key: string]: any } = {
        s: [uScale, vScale, 1],
        o: [uOffset, vOffset, 0],
        ...(noTile ? { clamp: true } : {}),
        uvTransform: {
            scale: [uScale, vScale],
            offset: [uOffset, vOffset],
            rotation: angle,
            wrapModeU: wrapMode,
            wrapModeV: wrapMode
        }
    };
    if (decal) options.decal = true;
    if (mirror) options.mirror = true;
    if (negate) options.negate = true;
    if (summedArea) options.summedArea = true;
    if (alphaSource) options.alphaSource = true;
    if (tint) options.tint = true;
    if (ignoreAlpha) options.ignoreAlpha = true;
    if (rgbTint) options.rgbTint = true;
    const map: TextureMap = {
        file,
        textureType,
        translation: [uOffset, vOffset],
        scaling: [uScale, vScale],
        rotation: [angle, 0, 0],
        wrapModeU: wrapMode,
        wrapModeV: wrapMode,
        options
    };
    (map as any).tiling = tiling;
    if (strength !== undefined) (map as any).strength = strength;
    if (blur !== undefined) (map as any).blur = blur;
    if (localSxp.length > 0) {
        (map as any).procedural = true;
        (map as any).sxp = localSxp[0];
        (map as any).sxpBlocks = localSxp;
    }
    if (tintCol1 || tintCol2 || tintR || tintG || tintB) {
        (map as any).tintColors = {
            ...(tintCol1 ? { col1: tintCol1 } : {}),
            ...(tintCol2 ? { col2: tintCol2 } : {}),
            ...(tintR ? { r: tintR } : {}),
            ...(tintG ? { g: tintG } : {}),
            ...(tintB ? { b: tintB } : {})
        };
    }
    return map;
}

/**
 * 把材质贴图 chunk ID 映射到材质槽位与类型名。
 * @param id chunk 的 16 位 ID。
 * @returns 槽位与类型；非贴图块返回 undefined。
 */
function mapSlotForChunk(id: number): {
    /** 材质贴图槽位名。 */
    slot: TextureSlot;
    /** 贴图类型字符串。 */
    type: string;
} | undefined {
    switch (id) {
        case CHUNK.MAT_TEXMAP: return { slot: "diffuseMap", type: "diffuse" };
        case CHUNK.MAT_TEX2MAP: return { slot: "diffuseMap2", type: "diffuse2" };
        case CHUNK.MAT_SPECMAP: return { slot: "specularMap", type: "specular" };
        case CHUNK.MAT_OPACMAP: return { slot: "alphaMap", type: "opacity" };
        case CHUNK.MAT_REFLMAP: return { slot: "reflectionMap", type: "reflection" };
        case CHUNK.MAT_BUMPMAP: return { slot: "bumpMap", type: "bump" };
        case CHUNK.MAT_SHINMAP: return { slot: "specularExponentMap", type: "shininess" };
        case CHUNK.MAT_SELFIMAP: return { slot: "emissiveMap", type: "emissive" };
        default: return undefined;
    }
}

/**
 * 把材质 mask chunk ID 映射到材质槽位与类型名。
 * @param id chunk 的 16 位 ID。
 * @returns 槽位与类型；非 mask 块返回 undefined。
 */
function maskSlotForChunk(id: number): {
    /** 材质贴图槽位名。 */
    slot: TextureSlot;
    /** mask 贴图类型字符串。 */
    type: string;
} | undefined {
    switch (id) {
        case CHUNK.MAT_TEXMASK: return { slot: "diffuseMap", type: "mask:diffuse" };
        case CHUNK.MAT_TEX2MASK: return { slot: "diffuseMap2", type: "mask:diffuse2" };
        case CHUNK.MAT_OPACMASK: return { slot: "alphaMap", type: "mask:opacity" };
        case CHUNK.MAT_BUMPMASK: return { slot: "bumpMap", type: "mask:bump" };
        case CHUNK.MAT_SHINMASK: return { slot: "specularExponentMap", type: "mask:shininess" };
        case CHUNK.MAT_SPECMASK: return { slot: "specularMap", type: "mask:specular" };
        case CHUNK.MAT_SELFIMASK: return { slot: "emissiveMap", type: "mask:emissive" };
        case CHUNK.MAT_REFLMASK: return { slot: "reflectionMap", type: "mask:reflection" };
        default: return undefined;
    }
}

/**
 * 根据 mask 贴图的 tiling 位与参数构建 map.options.mask 结构（强度、透明度、alpha 来源、反相、tint 等）。
 * @param mask 已解析的 mask 贴图。
 * @returns 供 TextureMap.options.mask 使用的对象。
 */
function buildMaskOptions(mask: TextureMap): Record<string, any> {
    const tiling = ((mask as any).tiling as number | undefined) ?? 0;
    const strength = ((mask as any).strength as number | undefined) ?? 100;
    return {
        enabled: true,
        file: mask.file || null,
        textureType: mask.textureType,
        strength,
        weight: strength / 100,
        opacity: strength / 100,
        invert: (tiling & 0x08) !== 0,
        negate: (tiling & 0x08) !== 0,
        useAlpha: (tiling & 0x40) !== 0,
        alphaSource: (tiling & 0x40) !== 0,
        ignoreAlpha: (tiling & 0x100) !== 0,
        decal: (tiling & 0x01) !== 0,
        mirror: (tiling & 0x02) !== 0,
        summedArea: (tiling & 0x20) !== 0,
        tint: (tiling & 0x80) !== 0,
        rgbTint: (tiling & 0x200) !== 0,
        clamp: (tiling & 0x10) !== 0,
        blur: (mask as any).blur ?? 0,
        scaling: mask.scaling ? [...mask.scaling] : [1, 1],
        translation: mask.translation ? [...mask.translation] : [0, 0],
        rotation: mask.rotation ? [...mask.rotation] : [0, 0, 0],
        ...((mask as any).tintColors ? { tintColors: (mask as any).tintColors } : {})
    };
}

/**
 * 把 SXP 数据挂到贴图上（首个写入 sxp，后续追加到 sxpBlocks），并标记 procedural。
 * @param map 目标贴图。
 * @param sxp 要附加的 SXP 数据记录。
 * @returns 无返回值。
 */
function attachSxpToMap(map: TextureMap, sxp: SxpDataRecord): void {
    (map as any).procedural = true;
    const existing = (map as any).sxpBlocks as SxpDataRecord[] | undefined;
    if (existing) existing.push(sxp);
    else if ((map as any).sxp) (map as any).sxpBlocks = [(map as any).sxp, sxp];
    else (map as any).sxp = sxp;
}

/**
 * 解析材质 chunk（0xAFFF）：颜色、shininess、透明度、自发光、标志、全部贴图/mask、SXP 与 ACUBIC 信息。
 * @param state 解析状态。
 * @param chunk 材质 chunk。
 * @param materialIndex 材质在库中的索引（用于缺省名称）。
 * @param context 错误上下文。
 * @returns 构造完成的 Material（含纹理列表与附加扩展字段）。
 */
function parseMaterial(state: ParserState, chunk: Chunk, materialIndex: number, context: string): Material {
    const view = state.view;
    const materialContext = `${context} material[${materialIndex}]`;
    let name = "";
    let ambient: Rgb | undefined;
    let diffuse: Rgb | undefined;
    let specular: Rgb | undefined;
    let emissive: Rgb | undefined;
    let shininess: number | undefined;
    let transparency: number | undefined;
    let selfIllumination: number | undefined;
    let selfIlluminationFlag = false;
    let shininessStrength: number | undefined;
    let transparencyFalloff: number | undefined;
    let reflectionBlur: number | undefined;
    let twoSided = false;
    let decal = false;
    let additive = false;
    let wireframe = false;
    let wireframeSize: number | undefined;
    let faceMap = false;
    let phongSoft = false;
    let wireAbsolute = false;
    let useTransparencyFalloff = false;
    let useReflectionBlur = false;
    let inTranc = false;
    let bumpPercent: number | undefined;
    let autoReflection: Record<string, any> | undefined;
    let shading: number | undefined;
    const maps: Array<{
        /** 该贴图对应的材质槽位。 */
        slot: TextureSlot;
        /** 已解析的贴图对象。 */
        map: TextureMap;
    }> = [];
    const maskEntries: Array<{
        /** 该 mask 对应的材质槽位。 */
        slot: TextureSlot;
        /** 已解析的 mask 贴图对象。 */
        map: TextureMap;
    }> = [];
    const sxpEntries: SxpDataRecord[] = [];

    for (const sub of iterateChunks(view, chunk.dataStart, chunk.end, materialContext)) {
        const mapInfo = mapSlotForChunk(sub.id);
        if (mapInfo) {
            const map = parseTextureMap(state, sub, materialContext, mapInfo.type);
            if (map) maps.push({ slot: mapInfo.slot, map });
            continue;
        }
        const maskInfo = maskSlotForChunk(sub.id);
        if (maskInfo) {
            const mask = parseTextureMap(state, sub, materialContext, maskInfo.type, { allowEmptyFile: true });
            if (mask) {
                maskEntries.push({ slot: maskInfo.slot, map: mask });
                state.materialFeatures.masks++;
            }
            continue;
        }
        if (isSxpChunk(sub.id)) {
            sxpEntries.push(parseSxpRecord(state, sub, SXP_SLOT_INFO[sub.id]));
            state.materialFeatures.sxpBlocks++;
            continue;
        }
        switch (sub.id) {
            case CHUNK.MAT_NAME:
                name = readCString(state.bytes, sub.dataStart, sub.end, `${materialContext} 0xA000`, false).text.trim();
                break;
            case CHUNK.MAT_AMBIENT:
                ambient = parseColorBlock(state, sub, `${materialContext} 0xA010 ambient`);
                break;
            case CHUNK.MAT_DIFFUSE:
                diffuse = parseColorBlock(state, sub, `${materialContext} 0xA020 diffuse`);
                break;
            case CHUNK.MAT_SPECULAR:
                specular = parseColorBlock(state, sub, `${materialContext} 0xA030 specular`);
                break;
            case CHUNK.MAT_SELF_ILLUM: {
                selfIlluminationFlag = true;
                const emissiveInfo = parseEmissiveBlock(state, sub, `${materialContext} 0xA080 self-illumination`);
                if (emissiveInfo.color) emissive = emissiveInfo.color;
                if (emissiveInfo.percentage !== undefined) selfIllumination = emissiveInfo.percentage;
                break;
            }
            case CHUNK.MAT_SELF_ILPCT:
                selfIllumination = parsePercentageContainer(state, sub, `${materialContext} 0xA084 self-illumination`);
                break;
            case CHUNK.MAT_SHININESS:
                shininess = parsePercentageContainer(state, sub, `${materialContext} 0xA040 shininess`);
                break;
            case CHUNK.MAT_TRANSPARENCY:
                transparency = parsePercentageContainer(state, sub, `${materialContext} 0xA050 transparency`);
                break;
            case CHUNK.MAT_SHIN2PCT:
                shininessStrength = parsePercentageContainer(state, sub, `${materialContext} 0xA041 高光强度`);
                break;
            case CHUNK.MAT_XPFALL:
                transparencyFalloff = parsePercentageContainer(state, sub, `${materialContext} 0xA052 透明度衰减`);
                break;
            case CHUNK.MAT_REFBLUR:
                reflectionBlur = parsePercentageContainer(state, sub, `${materialContext} 0xA053 反射模糊`);
                break;
            case CHUNK.MAT_BUMP_PERCENT:
                bumpPercent = parsePercentageContainer(state, sub, `${materialContext} 0xA252 凹凸百分比`);
                break;
            case CHUNK.MAT_WIRE_SIZE: {
                const length = sub.end - sub.dataStart;
                if (length !== 4) fail(materialContext, `0xA087 线宽长度应为 4 字节，实际 ${length}。`);
                wireframeSize = readFloat32(view, sub.dataStart, materialContext, "0xA087 线宽");
                break;
            }
            case CHUNK.MAT_SHADING: {
                const length = sub.end - sub.dataStart;
                if (length !== 2) fail(materialContext, `0xA100 shading 长度应为 2 字节，实际 ${length}。`);
                shading = view.getUint16(sub.dataStart, true);
                break;
            }
            case CHUNK.MAT_ACUBIC: {
                const length = sub.end - sub.dataStart;
                if (length !== 12) fail(materialContext, `0xA310 ACUBIC 长度应为 12 字节，实际 ${length}。`);
                const antiAlias = state.bytes[sub.dataStart + 1];
                const flags = view.getUint16(sub.dataStart + 2, true);
                const size = view.getUint32(sub.dataStart + 4, true);
                const frameStep = view.getUint32(sub.dataStart + 8, true);
                autoReflection = {
                    enabled: (flags & 0x0001) !== 0,
                    antiAlias,
                    flags,
                    size,
                    frameStep,
                    firstFrameOnly: (flags & 0x0004) !== 0,
                    flatMirror: (flags & 0x0008) !== 0
                };
                state.materialFeatures.autoCubicReflection++;
                break;
            }
            case CHUNK.MAT_TWO_SIDE:
                twoSided = true;
                break;
            case CHUNK.MAT_DECAL:
                decal = true;
                break;
            case CHUNK.MAT_ADDITIVE:
                additive = true;
                break;
            case CHUNK.MAT_WIRE:
                wireframe = true;
                break;
            case CHUNK.MAT_FACEMAP:
                faceMap = true;
                break;
            case CHUNK.MAT_PHONGSOFT:
                phongSoft = true;
                break;
            case CHUNK.MAT_WIREABS:
                wireAbsolute = true;
                break;
            case CHUNK.MAT_USE_XPFALL:
                useTransparencyFalloff = true;
                break;
            case CHUNK.MAT_USE_REFBLUR:
                useReflectionBlur = true;
                break;
            case CHUNK.MAT_IN_TRANC:
                inTranc = true;
                break;
            default:
                noteUnknown(state, sub.id);
                break;
        }
    }

    const material: Material = { name: name || `Material_${materialIndex + 1}` };
    if (ambient) material.ambient = new Vector3(ambient[0], ambient[1], ambient[2]);
    if (diffuse) material.diffuse = new Vector3(diffuse[0], diffuse[1], diffuse[2]);
    if (specular) material.specular = new Vector3(specular[0], specular[1], specular[2]);
    if (emissive) material.emissive = new Vector3(emissive[0], emissive[1], emissive[2]);
    if (shininess !== undefined) material.specularExponent = shininess;
    if (transparency !== undefined) material.opacity = clamp01(1 - transparency / 100);
    if (selfIllumination !== undefined) {
        const factor = clamp01(selfIllumination / 100);
        material.emissiveFactor = factor;
        if (!emissive) material.emissive = new Vector3(factor, factor, factor);
    }
    if (selfIlluminationFlag) (material as any).selfIlluminated = true;
    if (shininessStrength !== undefined) (material as any).shininessStrength = shininessStrength;
    if (transparencyFalloff !== undefined) (material as any).transparencyFalloff = transparencyFalloff;
    if (reflectionBlur !== undefined) (material as any).reflectionBlur = reflectionBlur;
    if (bumpPercent !== undefined) (material as any).bumpPercent = bumpPercent;
    if (inTranc) (material as any).inTranc = true;
    if (autoReflection) (material as any).autoReflection = autoReflection;
    if (twoSided) {
        (material as any).doubleSided = true;
        (material as any).twoSided = true;
    }
    if (decal) (material as any).decal = true;
    if (additive) (material as any).additive = true;
    if (wireframe) (material as any).wireframe = true;
    if (wireframeSize !== undefined) (material as any).wireframeSize = wireframeSize;
    if (faceMap) (material as any).faceMap = true;
    if (phongSoft) (material as any).phongSoft = true;
    if (wireAbsolute) (material as any).wireframeAbsolute = true;
    if (useTransparencyFalloff) (material as any).useTransparencyFalloff = true;
    if (useReflectionBlur) (material as any).useReflectionBlur = true;
    if (shading !== undefined) {
        const shadingNames = ["wireframe", "flat", "gouraud", "phong", "metal"];
        (material as any).shadingMode = shading;
        (material as any).shading = shadingNames[shading] ?? `unknown_${shading}`;
    }

    const textureList: TextureMap[] = [];
    for (const item of maps) {
        (material as any)[item.slot] = item.map;
        textureList.push(item.map);
    }
    if (maskEntries.length > 0) {
        const masksRecord: Record<string, TextureMap> = {};
        for (const item of maskEntries) {
            masksRecord[item.slot] = item.map;
            const maskOptions = buildMaskOptions(item.map);
            (item.map as any).maskOptions = maskOptions;
            const parent = maps.find(entry => entry.slot === item.slot)?.map;
            if (parent) {
                (parent as any).mask = item.map;
                (parent as any).maskEnabled = true;
                (parent as any).maskStrength = maskOptions.strength;
                (parent as any).maskOpacity = maskOptions.opacity;
                (parent as any).maskInvert = maskOptions.invert;
                (parent as any).maskUseAlpha = maskOptions.useAlpha;
                (parent as any).maskIgnoreAlpha = maskOptions.ignoreAlpha;
                const parentOptions = parent.options ?? (parent.options = {});
                (parentOptions as any).mask = maskOptions;
                (parentOptions as any).maskEnabled = true;
                (parentOptions as any).maskInvert = maskOptions.invert;
                (parentOptions as any).maskStrength = maskOptions.strength;
                (parentOptions as any).maskUseAlpha = maskOptions.useAlpha;
                (parentOptions as any).maskIgnoreAlpha = maskOptions.ignoreAlpha;
            } else {
                (item.map as any).orphan = true;
            }
            textureList.push(item.map);
        }
        (material as any).masks = masksRecord;
    }
    if (sxpEntries.length > 0) {
        const proceduralTextures: TextureMap[] = [];
        for (const sxp of sxpEntries) {
            const targetMap = maps.find(entry => entry.slot === sxp.targetSlot)?.map;
            const targetMask = maskEntries.find(entry => entry.slot === sxp.targetSlot)?.map;
            if (sxp.role === "map" && targetMap) {
                attachSxpToMap(targetMap, sxp);
            } else if (sxp.role === "mask" && targetMask) {
                attachSxpToMap(targetMask, sxp);
            } else {
                const procedural: TextureMap = {
                    file: "",
                    textureType: `sxp:${sxp.targetSlot}:${sxp.role}`,
                    options: {}
                };
                (procedural as any).procedural = true;
                (procedural as any).sxp = sxp;
                (procedural as any).sxpBlocks = [sxp];
                (procedural as any).slot = sxp.targetSlot;
                (procedural as any).role = sxp.role;
                proceduralTextures.push(procedural);
                textureList.push(procedural);
                if (sxp.role === "map" && !(material as any)[sxp.targetSlot]) {
                    (material as any)[sxp.targetSlot] = procedural;
                }
                state.materialFeatures.proceduralMaps++;
            }
        }
        const allSxp: SxpDataRecord[] = [...sxpEntries];
        for (const item of [...maps, ...maskEntries]) {
            const blocks = (item.map as any).sxpBlocks as SxpDataRecord[] | undefined;
            if (blocks) {
                for (const block of blocks) {
                    if (!allSxp.includes(block)) allSxp.push(block);
                }
            } else if ((item.map as any).sxp && !allSxp.includes((item.map as any).sxp)) {
                allSxp.push((item.map as any).sxp);
            }
        }
        (material as any).sxp = allSxp;
        if (proceduralTextures.length > 0) (material as any).proceduralTextures = proceduralTextures;
    }
    if (textureList.length > 0) material.textures = textureList;
    return material;
}

/**
 * 解析顶点块 0x4110 为 4 分量（xyz + 1）Float32Array，并校验 count 与长度。
 * @param state 解析状态。
 * @param chunk 顶点 chunk。
 * @param meshState 当前网格的构建状态。
 * @param context 错误上下文。
 * @returns 无返回值；顶点写入 meshState。
 */
function parseVertices(state: ParserState, chunk: Chunk, meshState: MeshBuildState, context: string): void {
    const view = state.view;
    const length = chunk.end - chunk.dataStart;
    if (length < 2) fail(context, `顶点 chunk 0x4110 截断：需要至少 2 字节 count，实际 ${length}。`);
    const count = view.getUint16(chunk.dataStart, true);
    const required = 2 + count * 12;
    if (required > length) {
        fail(context, `顶点 chunk 0x4110 截断：count=${count} 需要 ${required} 字节，实际 ${length}。`);
    }
    if (required !== length) {
        fail(context, `顶点 chunk 0x4110 长度与 count 不一致：count=${count} 期望 ${required} 字节，实际 ${length}。`);
    }
    const vertices = new Float32Array(count * 4);
    let offset = chunk.dataStart + 2;
    for (let i = 0; i < count; i++) {
        const vc = `${context} vertex[${i}]`;
        const x = view.getFloat32(offset, true);
        if (!Number.isFinite(x)) fail(vc, `x 不是有限浮点数（偏移 ${offset}）。`);
        const y = view.getFloat32(offset + 4, true);
        if (!Number.isFinite(y)) fail(vc, `y 不是有限浮点数（偏移 ${offset + 4}）。`);
        const z = view.getFloat32(offset + 8, true);
        if (!Number.isFinite(z)) fail(vc, `z 不是有限浮点数（偏移 ${offset + 8}）。`);
        vertices[i * 4] = x;
        vertices[i * 4 + 1] = y;
        vertices[i * 4 + 2] = z;
        vertices[i * 4 + 3] = 1;
        offset += 12;
    }
    meshState.vertices = vertices;
    meshState.hasVertices = true;
}

/**
 * 解析逐顶点 UV 块 0x4140 为 2 分量 Float32Array，并校验 count 与长度。
 * @param state 解析状态。
 * @param chunk UV chunk。
 * @param meshState 当前网格的构建状态。
 * @param context 错误上下文。
 * @returns 无返回值；UV 写入 meshState。
 */
function parseUvs(state: ParserState, chunk: Chunk, meshState: MeshBuildState, context: string): void {
    const view = state.view;
    const length = chunk.end - chunk.dataStart;
    if (length < 2) fail(context, `UV chunk 0x4140 截断：需要至少 2 字节 count，实际 ${length}。`);
    const count = view.getUint16(chunk.dataStart, true);
    const required = 2 + count * 8;
    if (required > length) {
        fail(context, `UV chunk 0x4140 截断：count=${count} 需要 ${required} 字节，实际 ${length}。`);
    }
    if (required !== length) {
        fail(context, `UV chunk 0x4140 长度与 count 不一致：count=${count} 期望 ${required} 字节，实际 ${length}。`);
    }
    const uvs = new Float32Array(count * 2);
    let offset = chunk.dataStart + 2;
    for (let i = 0; i < count; i++) {
        const uc = `${context} uv[${i}]`;
        const u = view.getFloat32(offset, true);
        if (!Number.isFinite(u)) fail(uc, `u 不是有限浮点数（偏移 ${offset}）。`);
        const v = view.getFloat32(offset + 4, true);
        if (!Number.isFinite(v)) fail(uc, `v 不是有限浮点数（偏移 ${offset + 4}）。`);
        uvs[i * 2] = u;
        uvs[i * 2 + 1] = v;
        offset += 8;
    }
    meshState.rawUVs = uvs;
    meshState.rawUVCount = count;
}

/**
 * 解析面材质组 0x4130，把材质名写入对应面的 face.material。
 * @param state 解析状态。
 * @param chunk 面材质组 chunk。
 * @param meshState 当前网格的构建状态。
 * @param context 错误上下文。
 * @returns 无返回值。
 */
function applyMaterialGroup(state: ParserState, chunk: Chunk, meshState: MeshBuildState, context: string): void {
    const faces = meshState.faces;
    if (!faces || !meshState.hasFaces) {
        fail(context, `面材质组 0x4130 出现在面 chunk 0x4120 之前或缺少面数据。`);
    }
    const { text: materialName, next } = readCString(
        state.bytes,
        chunk.dataStart,
        chunk.end,
        `${context} 0x4130 材质名`,
        true
    );
    const cleanMaterialName = materialName.trim();
    if (!cleanMaterialName) fail(context, `面材质组 0x4130 的材质名为空。`);
    if (next + 2 > chunk.end) {
        fail(context, `面材质组 0x4130 截断：材质名后缺少 2 字节面索引数量。`);
    }
    const count = state.view.getUint16(next, true);
    const listStart = next + 2;
    const listBytes = count * 2;
    if (listStart + listBytes > chunk.end) {
        fail(context, `面材质组 0x4130 截断：count=${count} 需要 ${listBytes} 字节索引，剩余 ${chunk.end - listStart}。`);
    }
    if (listStart + listBytes !== chunk.end) {
        fail(context, `面材质组 0x4130 长度与 count 不一致：count=${count} 后有多余 ${chunk.end - (listStart + listBytes)} 字节。`);
    }
    for (let i = 0; i < count; i++) {
        const faceIndex = state.view.getUint16(listStart + i * 2, true);
        if (faceIndex >= faces.length) {
            fail(context, `面材质组 "${cleanMaterialName}" 引用越界面索引 ${faceIndex}（面数 ${faces.length}）。`);
        }
        faces[faceIndex].material = cleanMaterialName;
    }
}

/**
 * 解析平滑组 0x4150，把 32 位位掩码写入每个面的 smoothingGroup。
 * @param state 解析状态。
 * @param chunk 平滑组 chunk。
 * @param meshState 当前网格的构建状态。
 * @param context 错误上下文。
 * @returns 无返回值。
 */
function applySmoothingGroups(state: ParserState, chunk: Chunk, meshState: MeshBuildState, context: string): void {
    const faces = meshState.faces;
    if (!faces || !meshState.hasFaces) {
        fail(context, `平滑组 0x4150 出现在面 chunk 0x4120 之前或缺少面数据。`);
    }
    const length = chunk.end - chunk.dataStart;
    const expected = faces.length * 4;
    if (length !== expected) {
        fail(context, `平滑组 0x4150 长度 ${length} 与面数 ${faces.length} 不一致（期望 ${expected} 字节）。`);
    }
    for (let i = 0; i < faces.length; i++) {
        const mask = state.view.getUint32(chunk.dataStart + i * 4, true);
        faces[i].smoothingGroup = mask;
    }
}

/**
 * 解析面块 0x4120 的三角形索引与 flags，并处理内嵌的面材质组、平滑组与箱式映射子块。
 * @param state 解析状态。
 * @param chunk 面 chunk。
 * @param meshState 当前网格的构建状态。
 * @param context 错误上下文。
 * @returns 无返回值；面写入 meshState。
 */
function parseFaces(state: ParserState, chunk: Chunk, meshState: MeshBuildState, context: string): void {
    const view = state.view;
    const length = chunk.end - chunk.dataStart;
    if (!meshState.vertices || !meshState.hasVertices) {
        fail(context, `面 chunk 0x4120 缺少前置顶点 chunk 0x4110。`);
    }
    if (length < 2) fail(context, `面 chunk 0x4120 截断：需要至少 2 字节 count，实际 ${length}。`);
    const count = view.getUint16(chunk.dataStart, true);
    const arrayEnd = chunk.dataStart + 2 + count * 8;
    if (arrayEnd > chunk.end) {
        fail(context, `面 chunk 0x4120 截断：count=${count} 需要 ${2 + count * 8} 字节面数组，实际 ${length}。`);
    }
    const vertexCount = meshState.vertices.length / 4;
    const faces: Face[] = new Array(count);
    for (let i = 0; i < count; i++) {
        const offset = chunk.dataStart + 2 + i * 8;
        const a = view.getUint16(offset, true);
        const b = view.getUint16(offset + 2, true);
        const c = view.getUint16(offset + 4, true);
        const flags = view.getUint16(offset + 6, true);
        if (a >= vertexCount) fail(context, `面[${i}] 顶点索引越界：a=${a}，顶点数 ${vertexCount}。`);
        if (b >= vertexCount) fail(context, `面[${i}] 顶点索引越界：b=${b}，顶点数 ${vertexCount}。`);
        if (c >= vertexCount) fail(context, `面[${i}] 顶点索引越界：c=${c}，顶点数 ${vertexCount}。`);
        faces[i] = {
            vertexIndices: Uint32Array.of(a, b, c),
            textureIndices: EMPTY_INDEX_ARRAY,
            normalIndices: EMPTY_INDEX_ARRAY,
            tangentIndices: EMPTY_INDEX_ARRAY,
            ...({ flags, edgeVisibility: flags & 0x0007 } as any)
        };
    }
    meshState.faces = faces;
    meshState.hasFaces = true;

    for (const sub of iterateChunks(view, arrayEnd, chunk.end, `${context} 0x4120`)) {
        if (sub.id === CHUNK.FACE_MATERIAL) {
            applyMaterialGroup(state, sub, meshState, context);
        } else if (sub.id === CHUNK.SMOOTHING) {
            applySmoothingGroups(state, sub, meshState, context);
        } else if (sub.id === CHUNK.BOX_MAP) {
            parseBoxMap(state, sub, meshState, context);
        } else {
            noteUnknown(state, sub.id);
        }
    }
}

/**
 * 解析 0x4160 编辑器矩阵（3DS 4×3：X/Y/Z 轴 + 原点），转换为行向量 4×4 矩阵并保留在构建状态中。
 * @param state 解析状态。
 * @param chunk 局部矩阵 chunk。
 * @param meshState 当前网格的构建状态。
 * @param context 错误上下文。
 * @returns 无返回值。
 */
function parseLocalMatrix(state: ParserState, chunk: Chunk, meshState: MeshBuildState, context: string): void {
    const length = chunk.end - chunk.dataStart;
    if (length !== 48) {
        fail(context, `局部矩阵 0x4160 长度应为 48 字节（12 float / 4×3），实际 ${length}。`);
    }
    const raw = new Float32Array(12);
    for (let i = 0; i < 12; i++) {
        raw[i] = readFloat32(state.view, chunk.dataStart + i * 4, context, `0x4160[${i}]`);
    }
    // 3DS 0x4160 布局：4 行 × 3 列 = X axis, Y axis, Z axis, Origin。
    // 与行向量矩阵（平移位于 12..14）逐行对应，隐式最后一列补 (0, 0, 0, 1)。
    const matrix = new Float32Array(16);
    matrix[0] = raw[0]; matrix[1] = raw[1]; matrix[2] = raw[2]; matrix[3] = 0;
    matrix[4] = raw[3]; matrix[5] = raw[4]; matrix[6] = raw[5]; matrix[7] = 0;
    matrix[8] = raw[6]; matrix[9] = raw[7]; matrix[10] = raw[8]; matrix[11] = 0;
    matrix[12] = raw[9]; matrix[13] = raw[10]; matrix[14] = raw[11]; matrix[15] = 1;
    meshState.localMatrix = matrix;
}

interface ParsedMeshResult {
    /**
     * 构建完成的 Mesh。
     */
    mesh: Mesh;
    /**
     * 0x4160 行向量矩阵（如有）。
     */
    localMatrix?: Float32Array;
    /**
     * 0x4165 调色板索引。
     */
    editorColorIndex?: number;
    /**
     * 0x4170 映射信息。
     */
    mappingInfo?: MeshMappingInfo;
    /**
     * 0x4190 箱式映射。
     */
    boxMap?: MeshBoxMapInfo;
    /**
     * 0x4111 顶点标志。
     */
    vertexFlags?: Uint16Array;
    /**
     * 外部进程名。
     */
    processName?: string;
    /**
     * 外部进程参数原始字节。
     */
    processData?: Uint8Array;
}

interface ParsedEditorObject {
    /**
     * mesh 对象记录（如有）。
     */
    mesh?: EditorMeshRecord;
    /**
     * 灯光对象记录（如有）。
     */
    light?: EditorLightRecord;
    /**
     * 相机对象记录（如有）。
     */
    camera?: EditorCameraRecord;
}

const OBJECT_FLAG_NAMES: Record<number, string> = {
    0x4010: "hidden",
    0x4011: "visibleInLofter",
    0x4012: "castNoShadows",
    0x4013: "matte",
    0x4014: "fastDisplay",
    0x4015: "procedural",
    0x4016: "frozen",
    0x4017: "receiveNoShadows"
};

/**
 * 读取 3 个连续 float32 组成三维向量。
 * @param view 底层字节视图。
 * @param offset 向量起始字节偏移。
 * @param context 错误上下文。
 * @param label 向量字段名称。
 * @returns 读取得到的 [x, y, z] 向量。
 */
function readVec3At(view: DataView, offset: number, context: string, label: string): [number, number, number] {
    return [
        readFloat32(view, offset, context, `${label}.x`),
        readFloat32(view, offset + 4, context, `${label}.y`),
        readFloat32(view, offset + 8, context, `${label}.z`)
    ];
}

/**
 * 解析布尔标志块：空块视为 true；长度为 1/2/4 时按小端无符号数判断非零；其他长度逐字节判断是否存在非零字节。
 * @param state 解析状态。
 * @param chunk 标志 chunk。
 * @returns 标志值。
 */
function parseFlagChunk(state: ParserState, chunk: Chunk): boolean {
    const length = chunk.end - chunk.dataStart;
    if (length === 0) return true;
    if (length === 1) return state.bytes[chunk.dataStart] !== 0;
    if (length === 2) return state.view.getUint16(chunk.dataStart, true) !== 0;
    if (length === 4) return state.view.getUint32(chunk.dataStart, true) !== 0;
    for (let i = chunk.dataStart; i < chunk.end; i++) {
        if (state.bytes[i] !== 0) return true;
    }
    return false;
}

/**
 * 解析仅含一个 float32 的子块。
 * @param state 解析状态。
 * @param chunk 单浮点 chunk。
 * @param context 错误上下文。
 * @param label 字段名称。
 * @returns 读取到的浮点值。
 */
function parseSingleFloatChunk(state: ParserState, chunk: Chunk, context: string, label: string): number {
    const length = chunk.end - chunk.dataStart;
    if (length !== 4) fail(context, `${label} (${hexId(chunk.id)}) 长度应为 4 字节，实际 ${length}。`);
    return readFloat32(state.view, chunk.dataStart, context, label);
}

/**
 * 解析仅含一个 NUL 结尾字符串的子块（去首尾空白）。
 * @param state 解析状态。
 * @param chunk 字符串 chunk。
 * @param context 错误上下文。
 * @param label 字段名称。
 * @returns 去空白后的字符串。
 */
function parseSingleStringChunk(state: ParserState, chunk: Chunk, context: string, label: string): string {
    return readCString(state.bytes, chunk.dataStart, chunk.end, `${context} ${label} ${hexId(chunk.id)}`, true).text.trim();
}

/**
 * 解析 0x4170 纹理映射信息（86 字节）：映射类型、tiling、icon 位置、缩放、4×3 矩阵、平面尺寸与柱高。
 * @param state 解析状态。
 * @param chunk 映射信息 chunk。
 * @param meshState 当前网格的构建状态。
 * @param context 错误上下文。
 * @returns 无返回值；结果写入 meshState.mappingInfo。
 */
function parseMeshMapping(state: ParserState, chunk: Chunk, meshState: MeshBuildState, context: string): void {
    const view = state.view;
    const length = chunk.end - chunk.dataStart;
    if (length !== 86) fail(context, `纹理映射信息 0x4170 长度应为 86 字节（2+8+12+4+48+8+4），实际 ${length}。`);
    let position = chunk.dataStart;
    const mapType = view.getUint16(position, true);
    position += 2;
    const tiling: [number, number] = [
        readFloat32(view, position, context, "0x4170 tiling.u"),
        readFloat32(view, position + 4, context, "0x4170 tiling.v")
    ];
    position += 8;
    const iconPosition = readVec3At(view, position, context, "0x4170 position");
    position += 12;
    const scale = readFloat32(view, position, context, "0x4170 scale");
    position += 4;
    const matrix = new Array<number>(16).fill(0);
    for (let row = 0; row < 4; row++) {
        for (let col = 0; col < 3; col++) {
            matrix[row * 4 + col] = readFloat32(view, position + (row * 3 + col) * 4, context, `0x4170 matrix[${row}][${col}]`);
        }
    }
    matrix[15] = 1;
    position += 48;
    const planarSize: [number, number] = [
        readFloat32(view, position, context, "0x4170 planarWidth"),
        readFloat32(view, position + 4, context, "0x4170 planarHeight")
    ];
    position += 8;
    const cylinderHeight = readFloat32(view, position, context, "0x4170 cylinderHeight");
    const mapTypeName = mapType === 0 ? "planar" : mapType === 1 ? "cylindrical" : mapType === 2 ? "spherical" : "unknown";
    meshState.mappingInfo = {
        mapType,
        mapTypeName,
        tiling,
        position: iconPosition,
        scale,
        matrix,
        planarSize,
        cylinderHeight
    };
}

/**
 * 解析 0x4190 箱式映射的 6 个面材质名（front/back/left/right/top/bottom）。
 * @param state 解析状态。
 * @param chunk 箱式映射 chunk。
 * @param meshState 当前网格的构建状态。
 * @param context 错误上下文。
 * @returns 无返回值；结果写入 meshState.boxMap。
 */
function parseBoxMap(state: ParserState, chunk: Chunk, meshState: MeshBuildState, context: string): void {
    const names: string[] = [];
    let position = chunk.dataStart;
    for (let i = 0; i < 6; i++) {
        const { text, next } = readCString(
            state.bytes,
            position,
            chunk.end,
            `${context} 箱式映射 0x4190 材质名[${i}]`,
            true
        );
        names.push(text.trim());
        position = next;
    }
    if (position !== chunk.end) {
        fail(context, `箱式映射 0x4190 在 6 个材质名之后仍有多余 ${chunk.end - position} 字节。`);
    }
    meshState.boxMap = {
        front: names[0],
        back: names[1],
        left: names[2],
        right: names[3],
        top: names[4],
        bottom: names[5],
        materials: names.filter(name => name.length > 0)
    };
}

/**
 * 解析对象 mesh 块 0x4100 的全部子块，校验顶点/面完整性，并构建 Mesh 及附加扩展数据。
 * @param state 解析状态。
 * @param chunk mesh chunk。
 * @param objectName 所属对象名。
 * @param context 错误上下文。
 * @returns 解析结果（网格及原始矩阵、映射、标志、外部进程数据等）。
 */
function parseMeshChunk(state: ParserState, chunk: Chunk, objectName: string, context: string): ParsedMeshResult {
    const view = state.view;
    const meshState: MeshBuildState = {
        hasVertices: false,
        hasFaces: false
    };
    for (const sub of iterateChunks(view, chunk.dataStart, chunk.end, `${context} mesh 0x4100`)) {
        switch (sub.id) {
            case CHUNK.VERTICES:
                parseVertices(state, sub, meshState, context);
                break;
            case CHUNK.FACES:
                parseFaces(state, sub, meshState, context);
                break;
            case CHUNK.UVS:
                parseUvs(state, sub, meshState, context);
                break;
            case CHUNK.FACE_MATERIAL:
                applyMaterialGroup(state, sub, meshState, context);
                break;
            case CHUNK.SMOOTHING:
                applySmoothingGroups(state, sub, meshState, context);
                break;
            case CHUNK.LOCAL_MATRIX:
                parseLocalMatrix(state, sub, meshState, context);
                break;
            case CHUNK.MESH_COLOR: {
                if (sub.end <= sub.dataStart) fail(context, `对象颜色 chunk 0x4165 为空。`);
                meshState.editorColorIndex = state.view.getUint8(sub.dataStart);
                break;
            }
            case CHUNK.VERTEX_FLAGS: {
                const length = sub.end - sub.dataStart;
                if (length < 2) fail(context, `顶点标志 0x4111 截断：需要至少 2 字节 count，实际 ${length}。`);
                const count = view.getUint16(sub.dataStart, true);
                const required = 2 + count * 2;
                if (length !== required) {
                    fail(context, `顶点标志 0x4111 长度 ${length} 与 count=${count} 不一致（期望 ${required} 字节）。`);
                }
                const flags = new Uint16Array(count);
                for (let i = 0; i < count; i++) flags[i] = view.getUint16(sub.dataStart + 2 + i * 2, true);
                meshState.vertexFlags = flags;
                break;
            }
            case CHUNK.MESH_MAPPING:
                parseMeshMapping(state, sub, meshState, context);
                break;
            case CHUNK.BOX_MAP:
                parseBoxMap(state, sub, meshState, context);
                break;
            case CHUNK.PROC_NAME:
                meshState.processName = parseSingleStringChunk(state, sub, context, "外部进程名");
                break;
            case CHUNK.PROC_DATA:
                meshState.processData = state.bytes.slice(sub.dataStart, sub.end);
                break;
            default:
                noteUnknown(state, sub.id);
                break;
        }
    }
    if (!meshState.hasVertices || !meshState.vertices) {
        fail(context, `对象 "${objectName}" 的 mesh 缺少顶点 chunk 0x4110。`);
    }
    if (!meshState.hasFaces || !meshState.faces) {
        fail(context, `对象 "${objectName}" 的 mesh 缺少面 chunk 0x4120。`);
    }

    const vertexCount = meshState.vertices.length / 4;
    const faces = meshState.faces;
    let textureCoordinates: Float32Array | undefined;
    if (meshState.rawUVs) {
        const uvCount = meshState.rawUVCount ?? 0;
        if (uvCount === vertexCount && vertexCount > 0) {
            textureCoordinates = meshState.rawUVs;
            for (const face of faces) {
                face.textureIndices = (face.vertexIndices as Uint32Array).slice();
            }
        } else if (uvCount !== vertexCount) {
            if (state.uvMismatches.length < MAX_UV_MISMATCH_RECORDS) {
                state.uvMismatches.push({ object: objectName, vertexCount, uvCount });
            } else {
                state.uvMismatchOverflow++;
            }
        }
    }

    const mesh = createEmptyMesh(objectName);
    mesh.vertices = meshState.vertices;
    mesh.faces = faces;
    if (textureCoordinates) mesh.textureCoordinates = textureCoordinates;

    if (meshState.localMatrix) {
        // 3DS 编辑器顶点通常已是世界坐标，0x4160 是局部基/枢轴而非应直接乘到顶点上的
        // 本地→世界矩阵。保留矩阵供调用方按需使用，不烘焙进顶点。
        setOwn(state.editorMatrices, objectName, Array.from(meshState.localMatrix));
        state.localMatricesPreserved++;
        if (isIdentityMat4(meshState.localMatrix, 1e-7)) {
            state.identityMatricesSkipped++;
        }
    }
    for (let i = 0; i < mesh.vertices.length; i += 4) {
        if (
            !Number.isFinite(mesh.vertices[i]) ||
            !Number.isFinite(mesh.vertices[i + 1]) ||
            !Number.isFinite(mesh.vertices[i + 2])
        ) {
            fail(context, `对象 "${objectName}" 出现非有限顶点坐标。`);
        }
    }
    if (meshState.editorColorIndex !== undefined) {
        setOwn(state.editorColorIndices, objectName, meshState.editorColorIndex);
    }
    if (meshState.mappingInfo) {
        (mesh as any).textureMapping = meshState.mappingInfo;
        setOwn(state.mappingInfos, objectName, meshState.mappingInfo);
    }
    if (meshState.boxMap) {
        (mesh as any).boxMap = meshState.boxMap;
        setOwn(state.boxMaps, objectName, meshState.boxMap);
    }
    if (meshState.vertexFlags) {
        (mesh as any).vertexFlags = meshState.vertexFlags;
        setOwn(state.vertexFlags, objectName, Array.from(meshState.vertexFlags));
    }
    if (meshState.processName !== undefined || meshState.processData !== undefined) {
        (mesh as any).externalProcess = {
            name: meshState.processName ?? null,
            data: meshState.processData ?? null
        };
    }
    return {
        mesh,
        ...(meshState.localMatrix ? { localMatrix: meshState.localMatrix } : {}),
        ...(meshState.editorColorIndex !== undefined ? { editorColorIndex: meshState.editorColorIndex } : {}),
        ...(meshState.mappingInfo ? { mappingInfo: meshState.mappingInfo } : {}),
        ...(meshState.boxMap ? { boxMap: meshState.boxMap } : {}),
        ...(meshState.vertexFlags ? { vertexFlags: meshState.vertexFlags } : {}),
        ...(meshState.processName !== undefined ? { processName: meshState.processName } : {}),
        ...(meshState.processData !== undefined ? { processData: meshState.processData } : {})
    };
}

interface ParsedLightPayload {
    /**
     * 灯光位置。
     */
    position: [number, number, number];
    /**
     * 灯光 RGB 颜色（0..1）。
     */
    color: Rgb;
    /**
     * 灯光是否关闭。
     */
    off: boolean;
    /**
     * 是否启用衰减。
     */
    attenuation: boolean;
    /**
     * 衰减数值（可选）。
     */
    attenuationValue?: number;
    /**
     * 排除照明的对象名列表。
     */
    exclude: string[];
    /**
     * 内衰减范围。
     */
    innerRange?: number;
    /**
     * 外衰减范围。
     */
    outerRange?: number;
    /**
     * 强度倍增系数。
     */
    multiplier?: number;
    /**
     * 聚光灯参数。
     */
    spotlight?: EditorLightSpotRecord;
}

/**
 * 解析聚光灯块 0x4610 的 target/hotspot/falloff 与阴影、投影、roll/aspect 等子块。
 * @param state 解析状态。
 * @param chunk 聚光灯 chunk。
 * @param context 错误上下文。
 * @returns 聚光灯记录。
 */
function parseSpotlightPayload(state: ParserState, chunk: Chunk, context: string): EditorLightSpotRecord {
    const view = state.view;
    const length = chunk.end - chunk.dataStart;
    if (length < 20) fail(context, `聚光灯 0x4610 截断：需要 20 字节（target/hotspot/falloff），实际 ${length}。`);
    const target = readVec3At(view, chunk.dataStart, context, "0x4610 target");
    const hotspot = readFloat32(view, chunk.dataStart + 12, context, "0x4610 hotspot");
    const falloff = readFloat32(view, chunk.dataStart + 16, context, "0x4610 falloff");
    const result: EditorLightSpotRecord = {
        target,
        hotspot,
        falloff,
        rayShadows: false,
        castShadows: false,
        seeCone: false,
        rectangular: false,
        overshoot: false,
        roll: 0
    };
    for (const sub of iterateChunks(view, chunk.dataStart + 20, chunk.end, `${context} spot 0x4610`)) {
        switch (sub.id) {
            case CHUNK.DL_RAYSHAD:
                result.rayShadows = parseFlagChunk(state, sub);
                break;
            case CHUNK.DL_SHADOWED:
                result.castShadows = parseFlagChunk(state, sub);
                break;
            case CHUNK.DL_LOCAL_SHADOW2: {
                const l = sub.end - sub.dataStart;
                if (l !== 10) fail(context, `0x4641 局部阴影参数长度应为 10 字节，实际 ${l}。`);
                result.localShadow = {
                    bias: readFloat32(view, sub.dataStart, context, "0x4641 shadowBias"),
                    filter: readFloat32(view, sub.dataStart + 4, context, "0x4641 shadowFilter"),
                    mapSize: view.getUint16(sub.dataStart + 8, true)
                };
                break;
            }
            case CHUNK.DL_SEE_CONE:
                result.seeCone = parseFlagChunk(state, sub);
                break;
            case CHUNK.DL_SPOT_RECTANGULAR:
                result.rectangular = parseFlagChunk(state, sub);
                break;
            case CHUNK.DL_SPOT_OVERSHOOT:
                result.overshoot = parseFlagChunk(state, sub);
                break;
            case CHUNK.DL_SPOT_PROJECTOR:
                result.projector = parseSingleStringChunk(state, sub, context, "0x4653 projector");
                break;
            case CHUNK.DL_SPOT_ROLL:
                result.roll = parseSingleFloatChunk(state, sub, context, "0x4656 聚光灯滚转");
                break;
            case CHUNK.DL_SPOT_ASPECT:
                result.aspect = parseSingleFloatChunk(state, sub, context, "0x4657 聚光灯纵横比");
                break;
            case CHUNK.DL_RAY_BIAS:
                result.rayBias = parseSingleFloatChunk(state, sub, context, "0x4658 光线偏移");
                break;
            default:
                noteUnknown(state, sub.id);
                break;
        }
    }
    return result;
}

/**
 * 解析编辑器灯光块 0x4600：位置、颜色、开关、衰减、排除对象、范围、倍增与聚光灯子块。
 * @param state 解析状态。
 * @param chunk 灯光 chunk。
 * @param context 错误上下文。
 * @returns 灯光载荷。
 */
function parseLightPayload(state: ParserState, chunk: Chunk, context: string): ParsedLightPayload {
    const view = state.view;
    const length = chunk.end - chunk.dataStart;
    if (length < 12) fail(context, `灯光 0x4600 截断：需要 12 字节位置向量，实际 ${length}。`);
    const position = readVec3At(view, chunk.dataStart, context, "0x4600 light.position");
    let color: Rgb = [1, 1, 1];
    let off = false;
    let attenuation = false;
    let attenuationValue: number | undefined;
    const exclude: string[] = [];
    let innerRange: number | undefined;
    let outerRange: number | undefined;
    let multiplier: number | undefined;
    let spotlight: EditorLightSpotRecord | undefined;
    for (const sub of iterateChunks(view, chunk.dataStart + 12, chunk.end, `${context} light 0x4600`)) {
        if (isColorChunk(sub.id)) {
            color = parseColorChunk(state, sub, `${context} 灯光颜色`);
            continue;
        }
        switch (sub.id) {
            case CHUNK.DL_OFF:
                off = parseFlagChunk(state, sub);
                break;
            case CHUNK.DL_ATTENUATE: {
                const l = sub.end - sub.dataStart;
                if (l === 0) {
                    attenuation = true;
                } else if (l === 4) {
                    attenuation = true;
                    attenuationValue = readFloat32(view, sub.dataStart, context, "0x4625 attenuation");
                } else {
                    fail(context, `0x4625 衰减块长度应为 0 或 4 字节，实际 ${l}。`);
                }
                break;
            }
            case CHUNK.DL_EXCLUDE:
                exclude.push(parseSingleStringChunk(state, sub, context, "0x4654 exclude"));
                break;
            case CHUNK.DL_INNER_RANGE:
                innerRange = parseSingleFloatChunk(state, sub, context, "0x4659 内范围");
                break;
            case CHUNK.DL_OUTER_RANGE:
                outerRange = parseSingleFloatChunk(state, sub, context, "0x465A 外范围");
                break;
            case CHUNK.DL_MULTIPLIER:
                multiplier = parseSingleFloatChunk(state, sub, context, "0x465B multiplier");
                break;
            case CHUNK.DL_SPOTLIGHT:
                if (spotlight) fail(context, "灯光对象包含多个 0x4610 聚光灯块。");
                spotlight = parseSpotlightPayload(state, sub, `${context} spotlight`);
                break;
            default:
                noteUnknown(state, sub.id);
                break;
        }
    }
    return {
        position,
        color,
        off,
        attenuation,
        ...(attenuationValue !== undefined ? { attenuationValue } : {}),
        exclude,
        ...(innerRange !== undefined ? { innerRange } : {}),
        ...(outerRange !== undefined ? { outerRange } : {}),
        ...(multiplier !== undefined ? { multiplier } : {}),
        ...(spotlight ? { spotlight } : {})
    };
}

interface ParsedCameraPayload {
    /**
     * 相机位置。
     */
    position: [number, number, number];
    /**
     * 相机观察目标。
     */
    target: [number, number, number];
    /**
     * 相机 bank（滚转）角度。
     */
    bank: number;
    /**
     * 镜头焦距。
     */
    lens: number;
    /**
     * 换算后的视场角（度）。
     */
    fov: number;
    /**
     * 是否显示视锥。
     */
    seeCone: boolean;
    /**
     * 近裁剪范围。
     */
    nearRange?: number;
    /**
     * 远裁剪范围。
     */
    farRange?: number;
}

/**
 * 解析编辑器相机块 0x4700：位置、目标、bank、lens（换算 fov）与裁剪范围、锥体显示标志。
 * @param state 解析状态。
 * @param chunk 相机 chunk。
 * @param context 错误上下文。
 * @returns 相机载荷。
 */
function parseCameraPayload(state: ParserState, chunk: Chunk, context: string): ParsedCameraPayload {
    const view = state.view;
    const length = chunk.end - chunk.dataStart;
    if (length < 32) fail(context, `相机 0x4700 截断：需要 32 字节（position/target/bank/lens），实际 ${length}。`);
    const position = readVec3At(view, chunk.dataStart, context, "0x4700 camera.position");
    const target = readVec3At(view, chunk.dataStart + 12, context, "0x4700 camera.target");
    const bank = readFloat32(view, chunk.dataStart + 24, context, "0x4700 camera.bank");
    const lens = readFloat32(view, chunk.dataStart + 28, context, "0x4700 camera.lens");
    const fov = Math.abs(lens) > 1e-6 ? 2400 / Math.abs(lens) : 45;
    let seeCone = false;
    let nearRange: number | undefined;
    let farRange: number | undefined;
    for (const sub of iterateChunks(view, chunk.dataStart + 32, chunk.end, `${context} camera 0x4700`)) {
        switch (sub.id) {
            case CHUNK.CAM_SEE_CONE:
                seeCone = parseFlagChunk(state, sub);
                break;
            case CHUNK.CAM_RANGES: {
                const l = sub.end - sub.dataStart;
                if (l !== 8) fail(context, `0x4720 相机裁剪范围长度应为 8 字节，实际 ${l}。`);
                nearRange = readFloat32(view, sub.dataStart, context, "0x4720 近裁剪范围");
                farRange = readFloat32(view, sub.dataStart + 4, context, "0x4720 远裁剪范围");
                break;
            }
            default:
                noteUnknown(state, sub.id);
                break;
        }
    }
    return { position, target, bank, lens, fov, seeCone, nearRange, farRange };
}

/**
 * 解析对象块 0x4000：对象名、隐藏与其他标志，以及 mesh/灯光/相机载荷之一。
 * @param state 解析状态。
 * @param chunk 对象 chunk。
 * @param objectIndex 对象顺序索引。
 * @param context 错误上下文。
 * @returns 包含可选 mesh、light 或 camera 的解析对象。
 */
function parseObjectChunk(state: ParserState, chunk: Chunk, objectIndex: number, context: string): ParsedEditorObject {
    const { text: rawName, next } = readCString(
        state.bytes,
        chunk.dataStart,
        chunk.end,
        `${context} 对象[${objectIndex}] 0x4000 对象名`,
        true
    );
    const name = rawName.trim() || `Object_${objectIndex + 1}`;
    const objectContext = `${context} object "${name}"`;
    let parsedMesh: ParsedMeshResult | undefined;
    let lightPayload: ParsedLightPayload | undefined;
    let cameraPayload: ParsedCameraPayload | undefined;
    let editorHidden = false;
    const objectFlags: string[] = [];
    for (const sub of iterateChunks(state.view, next, chunk.end, objectContext)) {
        const flagName = OBJECT_FLAG_NAMES[sub.id];
        if (flagName) {
            if (sub.id === CHUNK.OBJ_HIDDEN) editorHidden = true;
            if (!objectFlags.includes(flagName)) objectFlags.push(flagName);
            continue;
        }
        if (sub.id === CHUNK.MESH) {
            if (parsedMesh || lightPayload || cameraPayload) {
                fail(objectContext, "对象包含多个 0x4100/0x4600/0x4700 载荷 chunk。");
            }
            parsedMesh = parseMeshChunk(state, sub, name, objectContext);
        } else if (sub.id === CHUNK.OBJECT_LIGHT) {
            if (parsedMesh || lightPayload || cameraPayload) {
                fail(objectContext, "对象包含多个 0x4100/0x4600/0x4700 载荷 chunk。");
            }
            lightPayload = parseLightPayload(state, sub, objectContext);
        } else if (sub.id === CHUNK.OBJECT_CAMERA) {
            if (parsedMesh || lightPayload || cameraPayload) {
                fail(objectContext, "对象包含多个 0x4100/0x4600/0x4700 载荷 chunk。");
            }
            cameraPayload = parseCameraPayload(state, sub, objectContext);
        } else {
            noteUnknown(state, sub.id);
        }
    }
    const result: ParsedEditorObject = {};
    if (parsedMesh) {
        if (editorHidden) (parsedMesh.mesh as any).hidden = true;
        result.mesh = {
            objectIndex,
            name,
            mesh: parsedMesh.mesh,
            ...(parsedMesh.localMatrix ? { localMatrix: parsedMesh.localMatrix } : {}),
            ...(parsedMesh.editorColorIndex !== undefined ? { editorColorIndex: parsedMesh.editorColorIndex } : {}),
            editorHidden,
            objectFlags,
            ...(parsedMesh.mappingInfo ? { mappingInfo: parsedMesh.mappingInfo } : {}),
            ...(parsedMesh.boxMap ? { boxMap: parsedMesh.boxMap } : {}),
            ...(parsedMesh.vertexFlags ? { vertexFlags: parsedMesh.vertexFlags } : {}),
            ...(parsedMesh.processName !== undefined ? { processName: parsedMesh.processName } : {}),
            ...(parsedMesh.processData !== undefined ? { processData: parsedMesh.processData } : {})
        };
    }
    if (lightPayload) {
        result.light = {
            objectIndex,
            name,
            ...lightPayload,
            editorHidden,
            objectFlags
        };
    }
    if (cameraPayload) {
        result.camera = {
            objectIndex,
            name,
            ...cameraPayload,
            editorHidden,
            objectFlags
        };
    }
    return result;
}

/**
 * 把 Keyframer 节点类型映射为 SceneNode.type 字符串。
 * @param type Keyframer 节点类型。
 * @returns 场景节点类型名称。
 */
function kfNodeTypeToSceneType(type: KfNodeType): string {
    switch (type) {
        case "object": return "Object";
        case "camera": return "Camera";
        case "target": return "Target";
        case "light":
        case "spot": return "Light";
        case "lightTarget": return "Target";
        case "ambient": return "Ambient";
    }
}

/**
 * 把 Keyframer 轨道序列化为 metadata 可读结构（flags 解码、key 列表、时间与插值信息）。
 * @param track 待序列化的轨道，可缺省。
 * @param kind 轨道种类（pos/rot/morph/hide 等）。
 * @param fps 帧率，用于帧号转秒。
 * @returns 序列化结果；轨道缺省时返回 undefined。
 */
function serializeKfTrack(
    track: KfTrack<any> | undefined,
    kind: string,
    fps: number
): Record<string, any> | undefined {
    if (!track) return undefined;
    const decoded = decodeKfTrackFlags(track.flags);
    const keys = track.keys.map((key: any) => {
        const out: Record<string, any> = {
            frame: key.frame,
            time: key.frame / fps,
            tcbFlags: key.tcbFlags
        };
        if (key.tcbFlags !== 0) {
            out.tension = key.tension;
            out.continuity = key.continuity;
            out.bias = key.bias;
            out.easeTo = key.easeTo;
            out.easeFrom = key.easeFrom;
        }
        if (kind === "rot") {
            out.angle = key.angle;
            out.axis = [...key.axis];
        } else if (kind === "morph") {
            out.name = key.name;
        } else if (kind !== "hide") {
            out.value = Array.isArray(key.value) ? [...key.value] : key.value;
        }
        return out;
    });
    return {
        flags: track.flags,
        repeat: decoded.repeat,
        duplicate: decoded.duplicate,
        smooth: decoded.smooth,
        loopMode: decoded.loopMode,
        loopModeName: decoded.loopModeName,
        lock: [...decoded.lock],
        unlink: [...decoded.unlink],
        lockedAxes: [...decoded.lockedAxes],
        unlinkedAxes: [...decoded.unlinkedAxes],
        keyCount: keys.length,
        keys
    };
}

/**
 * 判断向量轨道是否包含启用了 ease 位且参数非零的关键帧。
 * @param track 向量轨道。
 * @returns 存在有效 ease 时返回 true。
 */
function isVecTrackEased(track: KfTrack<KfVec3Key>): boolean {
    return track.keys.some(
        key => (key.tcbFlags & 0x0018) !== 0 && (key.easeTo !== 0 || key.easeFrom !== 0)
    );
}

/**
 * 判断旋转轨道是否需要重采样（repeat 标志或任一 key 的非零 TCB/ease）。
 * @param track 旋转轨道。
 * @returns 需要重采样时返回 true。
 */
function isRotTrackResampled(track: KfTrack<KfRotKey>): boolean {
    if ((track.flags & 0x0003) !== 0) return true;
    return track.keys.some(
        key => key.tension !== 0 || key.continuity !== 0 || key.bias !== 0 ||
            ((key.tcbFlags & 0x0018) !== 0 && (key.easeTo !== 0 || key.easeFrom !== 0))
    );
}


interface KfNodeLinkExtra {
    /**
     * 关联到 Model.cameras 的索引。
     */
    cameraIndex?: number;
    /**
     * 关联到 Model.lights 的索引。
     */
    lightIndex?: number;
    /**
     * 目标节点索引。
     */
    targetNodeIndex?: number;
    /**
     * 目标节点 ID 字符串。
     */
    targetNodeId?: string;
    /**
     * 该节点作为目标所服务的相机索引。
     */
    targetOfCameraIndex?: number;
    /**
     * 该节点作为目标所服务的灯光索引。
     */
    targetOfLightIndex?: number;
    /**
     * 场景角色标签（camera、light、cameraTarget、lightTarget 等）。
     */
    role?: string;
}

/**
 * 把 Keyframer 节点及其轨道、姿态、关联索引序列化为 metadata.keyframer.nodes 条目。
 * @param finalized 收尾后的 Keyframer 结果。
 * @param node 收尾后的单个节点。
 * @param matchedMeshName 匹配到的编辑器 mesh 名；未匹配为 null。
 * @param meshIndex 输出 Mesh 索引；未匹配为 undefined。
 * @param editorToNodeMatrix 编辑器空间到节点空间的矩阵，可缺省。
 * @param editorHidden 编辑器对象是否隐藏。
 * @param [extra] 相机/灯光/目标等关联附加信息。
 * @returns 节点 metadata 对象。
 */
function serializeKfNode(
    finalized: FinalizedKeyframer,
    node: KfFinalizedNode,
    matchedMeshName: string | null,
    meshIndex: number | undefined,
    editorToNodeMatrix: Float32Array | undefined,
    editorHidden: boolean,
    extra: KfNodeLinkExtra = {}
): Record<string, any> {
    const record = node.record;
    const fps = finalized.fps;
    const tracks: Record<string, any> = {};
    const pos = serializeKfTrack(record.pos, "pos", fps);
    if (pos) {
        pos.interpolation = record.pos && isVecTrackEased(record.pos)
            ? "LINEAR (eased resample)"
            : record.pos && (record.pos.flags & 0x0003) !== 0
                ? "LINEAR (repeat/eased resample)"
                : "CUBICSPLINE (TCB Hermite)";
        tracks.pos = pos;
    }
    const rot = serializeKfTrack(record.rot, "rot", fps);
    if (rot) {
        rot.interpolation = record.rot && isRotTrackResampled(record.rot)
            ? "LINEAR (squad/eased/repeat resample)"
            : "LINEAR (shortest-arc slerp)";
        tracks.rot = rot;
    }
    const scl = serializeKfTrack(record.scl, "scl", fps);
    if (scl) {
        scl.interpolation = record.scl && isVecTrackEased(record.scl)
            ? "LINEAR (eased resample)"
            : record.scl && (record.scl.flags & 0x0003) !== 0
                ? "LINEAR (repeat/eased resample)"
                : "CUBICSPLINE (TCB Hermite)";
        tracks.scl = scl;
    }
    for (const [key, kind] of [
        ["hide", "hide"],
        ["fov", "fov"],
        ["roll", "roll"],
        ["col", "col"],
        ["morph", "morph"],
        ["hot", "hot"],
        ["fall", "fall"]
    ] as const) {
        const serialized = serializeKfTrack((record as any)[key], kind, fps);
        if (serialized) tracks[key] = serialized;
    }
    return {
        index: record.index,
        id: String(record.nodeId),
        nodeId: record.nodeId,
        explicitNodeId: record.hasExplicitNodeId,
        name: record.displayName,
        headerName: record.headerName,
        instanceName: record.instanceName || null,
        type: record.type,
        parentId: record.parentId === 0xffff ? null : record.parentId,
        parentIndex: record.parentIndex,
        pivot: [...record.pivot],
        ...(record.boundBox ? { boundBox: { min: [...record.boundBox.min], max: [...record.boundBox.max] } } : {}),
        ...(record.morphSmooth !== undefined ? { morphSmooth: record.morphSmooth } : {}),
        flags1: record.flags1,
        flags2: record.flags2,
        hidden: node.hidden,
        visible: !node.hidden,
        editorHidden,
        staticFrame: finalized.staticFrame,
        rest: {
            translation: [...node.restTranslation],
            rotation: [...node.restRotation],
            scale: [...node.restScale]
        },
        staticPose: {
            translation: [...node.pose.translation],
            rotation: [...node.pose.rotation],
            scale: [...node.pose.scale]
        },
        localMatrix: Array.from(node.localMatrix),
        worldMatrix: Array.from(node.worldMatrix),
        meshIndex: meshIndex ?? null,
        matchedMesh: matchedMeshName,
        editorToNodeMatrix: editorToNodeMatrix ? Array.from(editorToNodeMatrix) : null,
        meshWorldTransform: meshIndex !== undefined ? Array.from(node.worldMatrix) : null,
        cameraIndex: extra.cameraIndex ?? null,
        lightIndex: extra.lightIndex ?? null,
        targetNodeIndex: extra.targetNodeIndex ?? null,
        targetNodeId: extra.targetNodeId ?? null,
        targetOfCameraIndex: extra.targetOfCameraIndex ?? null,
        targetOfLightIndex: extra.targetOfLightIndex ?? null,
        sceneRole: extra.role ?? (meshIndex !== undefined ? "mesh" : null),
        tracks
    };
}

// ---------------------------------------------------------------------------
// 0x4160 singular recovery (nearest orthogonal matrix via 3×3 SVD)
// ---------------------------------------------------------------------------

/**
 * 对对称 3×3 矩阵执行 Jacobi 特征分解，返回特征值与特征向量矩阵。
 * @param input 3×3 对称矩阵（按行数组）。
 * @returns 特征值数组与特征向量矩阵（列为特征向量）。
 */
function symmetricEigen3x3(input: number[][]): {
    /** 特征值数组 [λ0, λ1, λ2]。 */
    values: [number, number, number];
    /** 特征向量矩阵（列为特征向量）。 */
    vectors: number[][];
} {
    const A = input.map(row => row.slice());
    const V = [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1]
    ];
    for (let iter = 0; iter < 64; iter++) {
        let p = 0;
        let q = 1;
        let max = Math.abs(A[0][1]);
        if (Math.abs(A[0][2]) > max) {
            p = 0;
            q = 2;
            max = Math.abs(A[0][2]);
        }
        if (Math.abs(A[1][2]) > max) {
            p = 1;
            q = 2;
            max = Math.abs(A[1][2]);
        }
        if (max < 1e-15) break;
        const app = A[p][p];
        const aqq = A[q][q];
        const apq = A[p][q];
        const phi = 0.5 * Math.atan2(2 * apq, aqq - app);
        const c = Math.cos(phi);
        const s = Math.sin(phi);
        for (let k = 0; k < 3; k++) {
            const akp = A[k][p];
            const akq = A[k][q];
            A[k][p] = c * akp - s * akq;
            A[k][q] = s * akp + c * akq;
        }
        for (let k = 0; k < 3; k++) {
            const apk = A[p][k];
            const aqk = A[q][k];
            A[p][k] = c * apk - s * aqk;
            A[q][k] = s * apk + c * aqk;
        }
        for (let k = 0; k < 3; k++) {
            const vkp = V[k][p];
            const vkq = V[k][q];
            V[k][p] = c * vkp - s * vkq;
            V[k][q] = s * vkp + c * vkq;
        }
    }
    return { values: [A[0][0], A[1][1], A[2][2]], vectors: V };
}

/**
 * 对奇异 0x4160 矩阵的 3×3 线性部分执行 SVD 极分解，恢复最近的正交矩阵与逆矩阵，并返回诊断信息。
 * @param matrix 行向量 4×4 编辑器矩阵。
 * @returns 恢复结果：方法名、恢复矩阵、逆矩阵、行列式、奇异值、残差与平移。
 */
function recoverSingularEditorMatrix(matrix: Float32Array): {
    /**
     * 恢复方法名（固定为 svd-polar-nearest-orthogonal）。
     */
    method: string;
    /**
     * 恢复后的正交行向量矩阵。
     */
    recovered: Float32Array;
    /**
     * 恢复矩阵的逆矩阵。
     */
    inverse: Float32Array;
    /**
     * 原矩阵线性部分的行列式。
     */
    determinant: number;
    /**
     * 按降序排列的 3 个奇异值。
     */
    singularValues: [number, number, number];
    /**
     * 恢复矩阵与原矩阵的 Frobenius 残差。
     */
    residual: number;
    /**
     * 原矩阵保留的平移分量。
     */
    translation: [number, number, number];
} {
    const L = [
        [matrix[0], matrix[1], matrix[2]],
        [matrix[4], matrix[5], matrix[6]],
        [matrix[8], matrix[9], matrix[10]]
    ];
    // A = Lᵀ L；特征向量 V 给出右奇异向量
    const A = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (let i = 0; i < 3; i++) {
        for (let j = 0; j < 3; j++) {
            let sum = 0;
            for (let k = 0; k < 3; k++) sum += L[k][i] * L[k][j];
            A[i][j] = sum;
        }
    }
    const eigen = symmetricEigen3x3(A);
    const order = [0, 1, 2].sort((a, b) => eigen.values[b] - eigen.values[a]);
    const singularValues: [number, number, number] = [0, 0, 0];
    const vCols: Array<[number, number, number]> = [];
    const uCols: Array<[number, number, number] | undefined> = [];
    for (let idx = 0; idx < 3; idx++) {
        const column = order[idx];
        const sigma = Math.sqrt(Math.max(0, eigen.values[column]));
        singularValues[idx] = sigma;
        const v: [number, number, number] = [
            eigen.vectors[0][column],
            eigen.vectors[1][column],
            eigen.vectors[2][column]
        ];
        const vlen = Math.hypot(v[0], v[1], v[2]) || 1;
        v[0] /= vlen; v[1] /= vlen; v[2] /= vlen;
        vCols.push(v);
        if (sigma > 1e-12) {
            const ux = L[0][0] * v[0] + L[0][1] * v[1] + L[0][2] * v[2];
            const uy = L[1][0] * v[0] + L[1][1] * v[1] + L[1][2] * v[2];
            const uz = L[2][0] * v[0] + L[2][1] * v[1] + L[2][2] * v[2];
            const ulen = Math.hypot(ux, uy, uz) || 1;
            uCols.push([ux / ulen, uy / ulen, uz / ulen]);
        } else {
            uCols.push(undefined);
        }
    }
    // 补全缺失的 U 列（秩亏时选择与已有列正交的标准基）
    const basis: Array<[number, number, number]> = [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1]
    ];
    for (let idx = 0; idx < 3; idx++) {
        if (uCols[idx]) continue;
        let best: [number, number, number] | undefined;
        let bestNorm = -1;
        for (const candidate of basis) {
            const u: [number, number, number] = [candidate[0], candidate[1], candidate[2]];
            for (const existing of uCols) {
                if (!existing) continue;
                const dot = u[0] * existing[0] + u[1] * existing[1] + u[2] * existing[2];
                u[0] -= dot * existing[0];
                u[1] -= dot * existing[1];
                u[2] -= dot * existing[2];
            }
            const len = Math.hypot(u[0], u[1], u[2]);
            if (len > bestNorm) {
                bestNorm = len;
                best = len > 1e-12 ? [u[0] / len, u[1] / len, u[2] / len] : undefined;
            }
        }
        uCols[idx] = best ?? [idx === 0 ? 1 : 0, idx === 1 ? 1 : 0, idx === 2 ? 1 : 0];
    }
    // R = U Vᵀ（行向量矩阵，最小化 ||R - L||_F）
    const R = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (let i = 0; i < 3; i++) {
        for (let j = 0; j < 3; j++) {
            let sum = 0;
            for (let k = 0; k < 3; k++) {
                const u = uCols[k]!;
                sum += u[i] * vCols[k][j];
            }
            R[i][j] = sum;
        }
    }
    const recovered = new Float32Array(16);
    recovered[0] = R[0][0]; recovered[1] = R[0][1]; recovered[2] = R[0][2]; recovered[3] = 0;
    recovered[4] = R[1][0]; recovered[5] = R[1][1]; recovered[6] = R[1][2]; recovered[7] = 0;
    recovered[8] = R[2][0]; recovered[9] = R[2][1]; recovered[10] = R[2][2]; recovered[11] = 0;
    recovered[12] = matrix[12]; recovered[13] = matrix[13]; recovered[14] = matrix[14]; recovered[15] = 1;
    let inverse = tryInvertMat4(recovered);
    if (!inverse) {
        recovered.set(identityMat4());
        recovered[12] = matrix[12]; recovered[13] = matrix[13]; recovered[14] = matrix[14];
        inverse = tryInvertMat4(recovered)!;
    }
    const determinant =
        L[0][0] * (L[1][1] * L[2][2] - L[1][2] * L[2][1]) -
        L[0][1] * (L[1][0] * L[2][2] - L[1][2] * L[2][0]) +
        L[0][2] * (L[1][0] * L[2][1] - L[1][1] * L[2][0]);
    let residualSq = 0;
    for (let i = 0; i < 3; i++) {
        for (let j = 0; j < 3; j++) {
            const d = R[i][j] - L[i][j];
            residualSq += d * d;
        }
    }
    return {
        method: "svd-polar-nearest-orthogonal",
        recovered,
        inverse,
        determinant,
        singularValues,
        residual: Math.sqrt(residualSq),
        translation: [matrix[12], matrix[13], matrix[14]]
    };
}

// ---------------------------------------------------------------------------
// Camera / light helpers
// ---------------------------------------------------------------------------

/**
 * 构建行向量约定的相机/灯光 look-at 矩阵：局部 -Z 指向目标、+Y 向上，并按 roll 绕视线旋转。
 * @param position 世界空间位置。
 * @param target 世界空间观察目标。
 * @param [rollDegrees] 绕视线的滚转角度（度）。
 * @param [upWorld] 世界参考上方向，默认 Z-up。
 * @returns 16 float 行主序矩阵。
 */
function lookAtRowMatrix(
    position: ArrayLike<number>,
    target: ArrayLike<number>,
    rollDegrees = 0,
    upWorld: [number, number, number] = [0, 0, 1]
): Float32Array {
    const px = position[0], py = position[1], pz = position[2];
    let fx = target[0] - px;
    let fy = target[1] - py;
    let fz = target[2] - pz;
    const fLen = Math.hypot(fx, fy, fz);
    if (!(fLen > 1e-12)) {
        return translationMat4(px, py, pz);
    }
    fx /= fLen; fy /= fLen; fz /= fLen;
    let rx = fy * upWorld[2] - fz * upWorld[1];
    let ry = fz * upWorld[0] - fx * upWorld[2];
    let rz = fx * upWorld[1] - fy * upWorld[0];
    let rLen = Math.hypot(rx, ry, rz);
    if (!(rLen > 1e-9)) {
        // 视线与世界上轴平行：改用另一参考上向量
        const altUp: [number, number, number] = [0, 1, 0];
        rx = fy * altUp[2] - fz * altUp[1];
        ry = fz * altUp[0] - fx * altUp[2];
        rz = fx * altUp[1] - fy * altUp[0];
        rLen = Math.hypot(rx, ry, rz) || 1;
    }
    rx /= rLen; ry /= rLen; rz /= rLen;
    // up = cross(right, forward)
    let ux = ry * fz - rz * fy;
    let uy = rz * fx - rx * fz;
    let uz = rx * fy - ry * fx;
    const uLen = Math.hypot(ux, uy, uz) || 1;
    ux /= uLen; uy /= uLen; uz /= uLen;
    const roll = (rollDegrees * Math.PI) / 180;
    if (roll !== 0) {
        const c = Math.cos(roll);
        const s = Math.sin(roll);
        const nrx = rx * c + ux * s;
        const nry = ry * c + uy * s;
        const nrz = rz * c + uz * s;
        const nux = -rx * s + ux * c;
        const nuy = -ry * s + uy * c;
        const nuz = -rz * s + uz * c;
        rx = nrx; ry = nry; rz = nrz;
        ux = nux; uy = nuy; uz = nuz;
    }
    const out = new Float32Array(16);
    out[0] = rx; out[1] = ry; out[2] = rz; out[3] = 0;
    out[4] = ux; out[5] = uy; out[6] = uz; out[7] = 0;
    out[8] = -fx; out[9] = -fy; out[10] = -fz; out[11] = 0;
    out[12] = px; out[13] = py; out[14] = pz; out[15] = 1;
    return out;
}

/**
 * 根据收尾后的 Keyframer 节点构建输出网格、场景节点、节点 metadata 与 morph 目标，并在静态帧烘焙节点局部化与放置变换。
 * @param state 解析状态（编辑器网格、矩阵与标志）。
 * @param finalized 收尾后的 Keyframer 数据。
 * @returns 场景构建结果（网格、节点、metadata 及匹配/恢复统计）。
 */
function buildKeyframerScene(
    state: ParserState,
    finalized: FinalizedKeyframer
): {
    /**
     * 输出网格列表。
     */
    meshes: Mesh[];
    /**
     * 输出场景节点列表。
     */
    nodes: SceneNode[];
    /**
     * 各节点的 metadata 数组。
     */
    nodeMetadata: Array<Record<string, any>>;
    /**
     * 匹配到编辑器网格的 Keyframer 节点数。
     */
    matchedCount: number;
    /**
     * 实际应用 0x4160（含恢复）的网格数。
     */
    localMatricesApplied: number;
    /**
     * 未被任何 KF 节点引用的编辑器网格名。
     */
    unmatchedMeshNames: string[];
    /**
     * 带 0x4160 但未应用的网格名。
     */
    unappliedLocalMatrixNames: string[];
    /**
     * 0x4160 奇异并被恢复的网格名。
     */
    singularMatrixNames: string[];
    /**
     * 按对象名记录的奇异矩阵恢复结果。
     */
    recoveredMatrices: Record<string, Record<string, any>>;
    /**
     * 各节点的 morph 目标解析摘要。
     */
    morphSummary: Array<Record<string, any>>;
    /**
     * 含 morph 轨道的节点显示名。
     */
    morphTrackNodes: string[];
    /**
     * 已应用 0x4160 的源对象索引集合。
     */
    appliedLocalMatrixSourceIndices: Set<number>;
} {
    const sourceByName = new Map<string, EditorMeshRecord>();
    const sourceByLowerName = new Map<string, EditorMeshRecord | null>();
    for (const source of state.meshes) {
        if (!sourceByName.has(source.name)) sourceByName.set(source.name, source);
        const lower = source.name.toLowerCase();
        const existing = sourceByLowerName.get(lower);
        if (existing === undefined) sourceByLowerName.set(lower, source);
        else if (existing !== source) sourceByLowerName.set(lower, null);
    }
    const findEditorMesh =
        /**
         * 按名称（先精确、后大小写不敏感的唯一匹配）查找编辑器网格。
         * @param name 待查找的对象名。
         * @returns 匹配到的编辑器网格记录。
         */
        (name: string): EditorMeshRecord | undefined => {
        const exact = sourceByName.get(name);
        if (exact) return exact;
        return sourceByLowerName.get(name.toLowerCase()) ?? undefined;
    };
    const findSource =
        /**
         * 为 Keyframer 对象节点匹配编辑器网格（header 名优先，其次 instance 名，支持大小写不敏感）。
         * @param node Keyframer 节点记录。
         * @returns 匹配到的源网格与匹配方式。
         */
        (
        node: KfNodeRecord
    ): {
        /** 匹配到的编辑器网格记录。 */
        source: EditorMeshRecord;
        /** 匹配方式（headerName/instanceName 及其大小写不敏感变体）。 */
        matchedBy: string;
    } | undefined => {
        const exactCandidates: Array<{
            /** 候选名称。 */
            name: string;
            /** 匹配方式标签。 */
            matchedBy: string;
        }> = [];
        if (node.headerName) exactCandidates.push({ name: node.headerName, matchedBy: "headerName" });
        if (node.instanceName && node.instanceName !== node.headerName) {
            exactCandidates.push({ name: node.instanceName, matchedBy: "instanceName" });
        }
        for (const candidate of exactCandidates) {
            const match = sourceByName.get(candidate.name);
            if (match) return { source: match, matchedBy: candidate.matchedBy };
        }
        for (const candidate of exactCandidates) {
            const lowerMatch = sourceByLowerName.get(candidate.name.toLowerCase());
            if (lowerMatch) return { source: lowerMatch, matchedBy: `${candidate.matchedBy}:case-insensitive` };
        }
        return undefined;
    };
    const outMeshes: Mesh[] = [];
    const outNodes: SceneNode[] = [];
    const nodeMetadata: Array<Record<string, any>> = [];
    const matchedSourceIndices = new Set<number>();
    const appliedLocalMatrixSourceIndices = new Set<number>();
    const unappliedLocalMatrixNames: string[] = [];
    const singularMatrixNames: string[] = [];
    const recoveredMatrices: Record<string, Record<string, any>> = {};
    const morphSummary: Array<Record<string, any>> = [];
    const morphTrackNodes: string[] = [];
    const allMorphTracks = finalized.clip?.morphWeightTracks ?? [];
    let matchedCount = 0;
    let localMatricesApplied = 0;
    for (let finalizedIndex = 0; finalizedIndex < finalized.nodes.length; finalizedIndex++) {
        const finalizedNode = finalized.nodes[finalizedIndex];
        const node = finalizedNode.record;
        const match = node.type === "object" ? findSource(node) : undefined;
        let meshIndex: number | undefined;
        let editorToNodeMatrix: Float32Array | undefined;
        let matchedMeshName: string | null = null;
        let editorHidden = false;
        let nodeMorphEntries: Array<Record<string, any>> | undefined;
        if (match) {
            const source = match.source;
            matchedCount++;
            matchedSourceIndices.add(source.objectIndex);
            matchedMeshName = source.name;
            editorHidden = source.editorHidden;
            const pivot = node.pivot;
            const pivotInverse = translationMat4(-pivot[0], -pivot[1], -pivot[2]);
            if (source.localMatrix) {
                let inverse = tryInvertMat4(source.localMatrix);
                if (inverse) {
                    appliedLocalMatrixSourceIndices.add(source.objectIndex);
                    localMatricesApplied++;
                } else {
                    const recovery = recoverSingularEditorMatrix(source.localMatrix);
                    inverse = recovery.inverse;
                    recoveredMatrices[source.name] = {
                        ...recovery,
                        recovered: Array.from(recovery.recovered),
                        inverse: Array.from(recovery.inverse)
                    };
                    if (!singularMatrixNames.includes(source.name)) singularMatrixNames.push(source.name);
                    if (!appliedLocalMatrixSourceIndices.has(source.objectIndex)) {
                        appliedLocalMatrixSourceIndices.add(source.objectIndex);
                        localMatricesApplied++;
                    }
                }
                editorToNodeMatrix = multiplyMat4(inverse, pivotInverse);
            } else {
                editorToNodeMatrix = pivotInverse;
            }
            const meshClone = cloneMesh(source.mesh, source.name);
            if (editorToNodeMatrix && !isIdentityMat4(editorToNodeMatrix, 1e-7)) {
                transformMeshInPlace(meshClone, editorToNodeMatrix);
            }
            // 在节点局部空间（应用 worldMatrix 之前）解析 morph 目标，记录相对基网格的顶点增量
            if (node.morph && node.morph.keys.length > 0) {
                const targetNames: string[] = [];
                for (const key of node.morph.keys) {
                    if (key.name && !targetNames.includes(key.name)) targetNames.push(key.name);
                }
                const morphTargets: MorphTarget[] = [];
                nodeMorphEntries = [];
                for (const targetName of targetNames) {
                    const targetSource = findEditorMesh(targetName);
                    const entry: Record<string, any> = { name: targetName, resolved: false };
                    const baseVertexCount = source.mesh.vertices.length / 4;
                    const targetVertexCount = targetSource ? targetSource.mesh.vertices.length / 4 : 0;
                    const baseFaces = source.mesh.faces;
                    const targetFaces = targetSource?.mesh.faces;
                    const topologyMatches = !!targetSource && targetFaces !== undefined && targetFaces.length === baseFaces.length &&
                        baseFaces.every((face, faceIndex) => {
                            const other = targetFaces![faceIndex];
                            const a = face.vertexIndices;
                            const b = other.vertexIndices;
                            return a.length === b.length && a.length === 3 &&
                                a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
                        });
                    if (!targetSource) {
                        entry.reason = "在编辑器 chunk 中未找到目标网格对象";
                    } else if (targetVertexCount !== baseVertexCount || !topologyMatches) {
                        entry.reason = "目标网格拓扑与基础网格不一致";
                        entry.baseVertexCount = baseVertexCount;
                        entry.targetVertexCount = targetVertexCount;
                    } else {
                        const targetClone = cloneMesh(targetSource.mesh, targetSource.name);
                        if (editorToNodeMatrix && !isIdentityMat4(editorToNodeMatrix, 1e-7)) {
                            transformMeshInPlace(targetClone, editorToNodeMatrix);
                        }
                        const positions = new Float32Array(baseVertexCount * 3);
                        let maxDelta = 0;
                        const bakeWorld = !isIdentityMat4(finalizedNode.worldMatrix, 1e-7);
                        const wm = finalizedNode.worldMatrix;
                        for (let v = 0; v < baseVertexCount; v++) {
                            const dx = targetClone.vertices[v * 4] - meshClone.vertices[v * 4];
                            const dy = targetClone.vertices[v * 4 + 1] - meshClone.vertices[v * 4 + 1];
                            const dz = targetClone.vertices[v * 4 + 2] - meshClone.vertices[v * 4 + 2];
                            // 与烘焙后的网格顶点同一空间：增量按节点世界矩阵线性部分变换
                            const px = bakeWorld ? dx * wm[0] + dy * wm[4] + dz * wm[8] : dx;
                            const py = bakeWorld ? dx * wm[1] + dy * wm[5] + dz * wm[9] : dy;
                            const pz = bakeWorld ? dx * wm[2] + dy * wm[6] + dz * wm[10] : dz;
                            positions[v * 3] = px;
                            positions[v * 3 + 1] = py;
                            positions[v * 3 + 2] = pz;
                            const abs = Math.max(Math.abs(px), Math.abs(py), Math.abs(pz));
                            if (abs > maxDelta) maxDelta = abs;
                        }
                        const targetIndex = morphTargets.length;
                        const morphTarget: MorphTarget & Record<string, any> = {
                            name: targetName,
                            channel: targetName,
                            weight: 0,
                            fullWeight: 100,
                            positions,
                            sourceObjectName: targetSource.name,
                            sourceObjectIndex: targetSource.objectIndex,
                            vertexCount: baseVertexCount,
                            maxDelta
                        };
                        morphTargets.push(morphTarget);
                        entry.resolved = true;
                        entry.targetIndex = targetIndex;
                        entry.targetObjectIndex = targetSource.objectIndex;
                        entry.vertexCount = baseVertexCount;
                        entry.maxDelta = maxDelta;
                    }
                    nodeMorphEntries.push(entry);
                }
                if (morphTargets.length > 0) {
                    meshClone.morphTargets = morphTargets;
                    (meshClone as any).morphTargetNames = targetNames.filter(name => nodeMorphEntries!.find(e => e.name === name)?.resolved);
                }
            }
            if (!isIdentityMat4(finalizedNode.worldMatrix, 1e-7)) {
                transformMeshInPlace(meshClone, finalizedNode.worldMatrix);
            }
            meshIndex = outMeshes.length;
            outMeshes.push(meshClone);
            if (nodeMorphEntries) {
                morphTrackNodes.push(node.displayName);
                // 绑定已解析的 morphWeightTracks，并移除未解析目标（保留其 propertyTracks 通道）
                for (const weightTrack of allMorphTracks) {
                    if ((weightTrack as any).nodeIndex !== finalizedIndex) continue;
                    const entry = nodeMorphEntries.find(item => item.name === weightTrack.channel);
                    const targetIndex = entry && entry.resolved ? entry.targetIndex as number : -1;
                    if (targetIndex >= 0 && meshClone.morphTargets) {
                        (weightTrack as any).resolved = true;
                        (weightTrack as any).meshIndex = meshIndex;
                        (weightTrack as any).targetIndex = targetIndex;
                        (weightTrack as any).targetName = weightTrack.channel;
                        meshClone.morphTargets[targetIndex].weight = (weightTrack as any).staticWeight ?? 0;
                        entry!.weightTrackChannelId = weightTrack.channelId;
                    }
                }
                morphSummary.push({
                    nodeIndex: finalizedIndex,
                    nodeId: String(node.nodeId),
                    name: node.displayName,
                    meshIndex,
                    meshName: meshClone.name,
                    morphSmooth: node.morphSmooth ?? null,
                    targets: nodeMorphEntries
                });
            }
        } else if (node.morph && node.morph.keys.length > 0) {
            morphTrackNodes.push(node.displayName);
            morphSummary.push({
                nodeIndex: finalizedIndex,
                nodeId: String(node.nodeId),
                name: node.displayName,
                meshIndex: null,
                meshName: null,
                targets: [],
                reason: "该节点没有匹配到网格"
            });
        }
        const hidden = finalizedNode.hidden || editorHidden;
        const sceneNode: SceneNode = {
            id: String(node.nodeId),
            name: node.displayName,
            type: meshIndex !== undefined
                ? "Mesh"
                : node.type === "object" && node.headerName === "$$$DUMMY"
                    ? "Dummy"
                    : kfNodeTypeToSceneType(node.type),
            parent: node.parentIndex >= 0 ? node.parentIndex : -1,
            localTransform: finalizedNode.localMatrix,
            worldTransform: finalizedNode.worldMatrix,
            ...(meshIndex !== undefined
                ? {
                    meshIndex,
                    meshWorldTransform: new Float32Array(finalizedNode.worldMatrix)
                }
                : {})
        };
        (sceneNode as any).hidden = hidden;
        (sceneNode as any).visible = !hidden;
        (sceneNode as any).kfNodeId = node.nodeId;
        (sceneNode as any).pivot = [...node.pivot];
        (sceneNode as any).kfNodeType = node.type;
        if (meshIndex !== undefined) {
            (sceneNode as any).sourceMeshName = matchedMeshName;
            (sceneNode as any).editorToNodeMatrix = editorToNodeMatrix
                ? new Float32Array(editorToNodeMatrix)
                : undefined;
        }
        outNodes.push(sceneNode);
        nodeMetadata.push(
            serializeKfNode(
                finalized,
                finalizedNode,
                matchedMeshName,
                meshIndex,
                editorToNodeMatrix,
                editorHidden
            )
        );
    }
    // 过滤掉未解析目标的 morphWeightTracks，避免消费方引用不存在的 mesh.morphTargets
    if (finalized.clip && finalized.clip.morphWeightTracks) {
        const resolved = finalized.clip.morphWeightTracks.filter(track => (track as any).resolved === true);
        if (resolved.length > 0) finalized.clip.morphWeightTracks = resolved;
        else delete finalized.clip.morphWeightTracks;
    }
    const unmatchedMeshNames: string[] = [];
    for (const source of state.meshes) {
        if (matchedSourceIndices.has(source.objectIndex)) continue;
        const meshIndex = outMeshes.length;
        outMeshes.push(source.mesh);
        unmatchedMeshNames.push(source.name);
        if (source.editorHidden) (source.mesh as any).hidden = true;
        const identity = identityMat4();
        const sceneNode: SceneNode = {
            id: `editor:${source.objectIndex}`,
            name: source.name,
            type: "Mesh",
            parent: -1,
            localTransform: identity,
            worldTransform: new Float32Array(identity),
            meshIndex,
            meshWorldTransform: new Float32Array(identity)
        };
        (sceneNode as any).hidden = source.editorHidden;
        (sceneNode as any).visible = !source.editorHidden;
        (sceneNode as any).editorSpacePreserved = true;
        (sceneNode as any).sourceObjectIndex = source.objectIndex;
        outNodes.push(sceneNode);
    }
    for (const source of state.meshes) {
        if (
            source.localMatrix &&
            !appliedLocalMatrixSourceIndices.has(source.objectIndex) &&
            !singularMatrixNames.includes(source.name) &&
            !unappliedLocalMatrixNames.includes(source.name)
        ) {
            unappliedLocalMatrixNames.push(source.name);
        }
    }
    return {
        meshes: outMeshes,
        nodes: outNodes,
        nodeMetadata,
        matchedCount,
        localMatricesApplied,
        unmatchedMeshNames,
        unappliedLocalMatrixNames,
        singularMatrixNames,
        recoveredMatrices,
        morphSummary,
        morphTrackNodes,
        appliedLocalMatrixSourceIndices
    };
}

interface CameraLightRig {
    /**
     * 构建出的相机列表。
     */
    cameras: Camera[];
    /**
     * 构建出的灯光列表。
     */
    lights: Light[];
    /**
     * 相机 metadata 摘要。
     */
    cameraSummaries: Array<Record<string, any>>;
    /**
     * 灯光 metadata 摘要。
     */
    lightSummaries: Array<Record<string, any>>;
    /**
     * KF 节点索引到相机/灯光关联信息的映射。
     */
    nodeLinks: Map<number, KfNodeLinkExtra>;
    /**
     * KF 目标节点索引到关联信息的映射。
     */
    targetLinks: Map<number, KfNodeLinkExtra>;
    /**
     * 仅由 Keyframer 节点合成的相机名。
     */
    synthesizedCameraNames: string[];
    /**
     * 仅由 Keyframer 节点合成的灯光名。
     */
    synthesizedLightNames: string[];
    /**
     * 未匹配到 KF 节点的编辑器相机索引。
     */
    editorOnlyCameraIndices: number[];
    /**
     * 未匹配到 KF 节点的编辑器灯光索引。
     */
    editorOnlyLightIndices: number[];
}

/**
 * 从编辑器相机/灯光与 Keyframer 节点构建 Model 的相机、灯光列表及节点关联映射。
 * @param state 解析状态。
 * @param finalized 收尾后的 Keyframer 数据。
 * @returns 包含相机/灯光、摘要与节点链接的结果。
 */
function buildCameraLightRig(state: ParserState, finalized: FinalizedKeyframer): CameraLightRig {
    const staticFrame = finalized.staticFrame;
    const nodes = finalized.nodes;
    const cameras: Camera[] = [];
    const lights: Light[] = [];
    const cameraSummaries: Array<Record<string, any>> = [];
    const lightSummaries: Array<Record<string, any>> = [];
    const nodeLinks = new Map<number, KfNodeLinkExtra>();
    const targetLinks = new Map<number, KfNodeLinkExtra>();
    const synthesizedCameraNames: string[] = [];
    const synthesizedLightNames: string[] = [];
    const editorOnlyCameraIndices: number[] = [];
    const editorOnlyLightIndices: number[] = [];
    const claimedCameraNodes = new Set<number>();
    const claimedLightNodes = new Set<number>();
    const claimedTargetNodes = new Set<number>();

    const nodeNamesOf =
        /**
         * 收集节点可用于匹配的候选名称（header、instance 与显示名）。
         * @param record Keyframer 节点记录。
         * @returns 候选名称数组。
         */
        (record: KfNodeRecord): string[] => {
        const names: string[] = [];
        if (record.headerName) names.push(record.headerName);
        if (record.instanceName) names.push(record.instanceName);
        if (record.displayName) names.push(record.displayName);
        return names;
    };
    const findNodeForEditor =
        /**
         * 按名称（精确优先、大小写不敏感其次）在指定类型的 Keyframer 节点中查找第一个匹配。
         * @param name 编辑器对象名。
         * @param types 允许匹配的节点类型列表。
         * @returns 匹配节点索引；未找到为 undefined。
         */
        (name: string, types: KfNodeType[]): number | undefined => {
        for (let i = 0; i < nodes.length; i++) {
            const record = nodes[i].record;
            if (!types.includes(record.type)) continue;
            if (nodeNamesOf(record).includes(name)) return i;
        }
        const lower = name.toLowerCase();
        for (let i = 0; i < nodes.length; i++) {
            const record = nodes[i].record;
            if (!types.includes(record.type)) continue;
            if (nodeNamesOf(record).some(candidate => candidate.toLowerCase() === lower)) return i;
        }
        return undefined;
    };
    const findTargetNode =
        /**
         * 为相机/灯光查找对应的目标节点：按命名约定匹配，其次使用相邻节点启发与唯一剩余目标回退。
         * @param ownerName 相机/灯光所有者名称。
         * @param ownerNodeIndex 所有者在 KF 节点数组中的索引，可缺省。
         * @param targetTypes 允许的目标节点类型。
         * @returns 目标节点索引；找不到为 undefined。
         */
        (
        ownerName: string,
        ownerNodeIndex: number | undefined,
        targetTypes: KfNodeType[]
    ): number | undefined => {
        const candidates = new Set<string>();
        const addName =
            /**
             * 把名称及其常见 target/lookat 命名变体加入候选集合（统一小写）。
             * @param name 要扩展的名称。
             * @returns 无返回值。
             */
            (name: string): void => {
            const lower = name.toLowerCase();
            if (!lower) return;
            candidates.add(lower);
            candidates.add(`${lower}.target`);
            candidates.add(`${lower}_target`);
            candidates.add(`${lower}target`);
            candidates.add(`${lower}.lookat`);
        };
        addName(ownerName);
        if (ownerNodeIndex !== undefined) {
            for (const candidate of nodeNamesOf(nodes[ownerNodeIndex].record)) addName(candidate);
        }
        for (let i = 0; i < nodes.length; i++) {
            if (claimedTargetNodes.has(i)) continue;
            const record = nodes[i].record;
            if (!targetTypes.includes(record.type)) continue;
            if (nodeNamesOf(record).some(name => candidates.has(name.toLowerCase()))) {
                return i;
            }
        }
        // 邻近启发：3DS 导出器通常把 target 节点紧跟在 camera/light 节点之后
        if (ownerNodeIndex !== undefined) {
            const nextIndex = ownerNodeIndex + 1;
            if (nextIndex < nodes.length && !claimedTargetNodes.has(nextIndex) &&
                targetTypes.includes(nodes[nextIndex].record.type)) {
                return nextIndex;
            }
        }
        // 唯一剩余 target 节点时作为回退
        const remaining: number[] = [];
        for (let i = 0; i < nodes.length; i++) {
            if (!claimedTargetNodes.has(i) && targetTypes.includes(nodes[i].record.type)) remaining.push(i);
        }
        if (remaining.length === 1) return remaining[0];
        return undefined;
    };

    const buildCamera =
        /**
         * 综合编辑器相机与 Keyframer 轨道构建 Camera 对象及 metadata 摘要。
         * @param name 相机名称。
         * @param editor 编辑器相机记录，可缺省。
         * @param cameraNodeIndex 对应 KF 相机节点索引，可缺省。
         * @param targetNodeIndex KF 目标节点索引，可缺省。
         * @returns 相机与其 metadata 摘要。
         */
        (
        name: string,
        editor: EditorCameraRecord | undefined,
        cameraNodeIndex: number | undefined,
        targetNodeIndex: number | undefined
    ): {
        /** 构建出的相机对象。 */
        camera: Camera;
        /** 相机 metadata 摘要。 */
        summary: Record<string, any>;
    } => {
        const cameraNode = cameraNodeIndex !== undefined ? nodes[cameraNodeIndex] : undefined;
        const targetNode = targetNodeIndex !== undefined ? nodes[targetNodeIndex] : undefined;
        const position: [number, number, number] = cameraNode?.record.pos?.keys.length
            ? [cameraNode.pose.translation[0], cameraNode.pose.translation[1], cameraNode.pose.translation[2]]
            : editor
                ? [editor.position[0], editor.position[1], editor.position[2]]
                : cameraNode
                    ? [cameraNode.pose.translation[0], cameraNode.pose.translation[1], cameraNode.pose.translation[2]]
                    : [0, 0, 0];
        let target: [number, number, number];
        if (targetNode?.record.pos?.keys.length) {
            target = [targetNode.pose.translation[0], targetNode.pose.translation[1], targetNode.pose.translation[2]];
        } else if (targetNode) {
            target = [targetNode.pose.translation[0], targetNode.pose.translation[1], targetNode.pose.translation[2]];
        } else if (editor) {
            target = [editor.target[0], editor.target[1], editor.target[2]];
        } else {
            target = [position[0], position[1] + 1, position[2]];
        }
        let fov: number;
        let fovSource: string;
        if (cameraNode?.record.fov?.keys.length) {
            fov = evaluateKeyframerScalar(cameraNode.record.fov, staticFrame, staticFrame);
            fovSource = "keyframer";
        } else if (editor) {
            fov = editor.fov;
            fovSource = "editor.lens";
        } else {
            fov = 45;
            fovSource = "default";
        }
        let roll: number;
        let rollSource: string;
        if (cameraNode?.record.roll?.keys.length) {
            roll = evaluateKeyframerScalar(cameraNode.record.roll, staticFrame, staticFrame);
            rollSource = "keyframer";
        } else if (editor) {
            roll = editor.bank;
            rollSource = "editor.bank";
        } else {
            roll = 0;
            rollSource = "default";
        }
        const lens = fov > 1e-9 ? 2400 / fov : editor?.lens ?? 0;
        const world = lookAtRowMatrix(position, target, roll, [0, 0, 1]);
        const camera: Camera & Record<string, any> = {
            name,
            ...(cameraNode ? { id: String(cameraNode.record.nodeId) } : {}),
            type: "perspective",
            worldTransform: new Matrix(...Array.from(world) as [number, number, number, number, number, number, number, number, number, number, number, number, number, number, number, number]),
            focalLength: lens,
            fieldOfView: fov,
            fieldOfViewY: fov,
            ...(editor?.nearRange !== undefined ? { nearPlane: editor.nearRange } : {}),
            ...(editor?.farRange !== undefined ? { farPlane: editor.farRange } : {}),
            position,
            target,
            bank: roll,
            bankDegrees: roll,
            bankRadians: (roll * Math.PI) / 180,
            roll: (roll * Math.PI) / 180,
            lens,
            ...(editor?.nearRange !== undefined ? { nearRange: editor.nearRange } : {}),
            ...(editor?.farRange !== undefined ? { farRange: editor.farRange } : {}),
            seeCone: editor?.seeCone ?? false,
            fovSource,
            rollSource,
            positionSource: cameraNode?.record.pos?.keys.length ? "keyframer" : editor ? "editor" : "keyframer",
            targetSource: targetNode?.record.pos?.keys.length ? "keyframer" : editor ? "editor" : "default",
            source: cameraNode && editor ? "editor+keyframer" : cameraNode ? "keyframer" : "editor"
        };
        const summary: Record<string, any> = {
            name,
            id: camera.id ?? null,
            type: "perspective",
            position,
            target,
            bank: roll,
            focalLength: lens,
            fieldOfView: fov,
            nearPlane: editor?.nearRange ?? null,
            farPlane: editor?.farRange ?? null,
            seeCone: editor?.seeCone ?? false,
            fovSource,
            rollSource,
            positionSource: (camera as any).positionSource,
            targetSource: (camera as any).targetSource,
            source: (camera as any).source,
            worldTransform: Array.from(world)
        };
        return { camera, summary };
    };

    const buildLight =
        /**
         * 综合编辑器灯光与 Keyframer 轨道构建 Light 对象及 metadata 摘要。
         * @param name 灯光名称。
         * @param editor 编辑器灯光记录，可缺省。
         * @param lightNodeIndex 对应 KF 灯光节点索引，可缺省。
         * @param targetNodeIndex KF 目标节点索引，可缺省。
         * @returns 灯光与其 metadata 摘要。
         */
        (
        name: string,
        editor: EditorLightRecord | undefined,
        lightNodeIndex: number | undefined,
        targetNodeIndex: number | undefined
    ): {
        /** 构建出的灯光对象。 */
        light: Light;
        /** 灯光 metadata 摘要。 */
        summary: Record<string, any>;
    } => {
        const lightNode = lightNodeIndex !== undefined ? nodes[lightNodeIndex] : undefined;
        const targetNode = targetNodeIndex !== undefined ? nodes[targetNodeIndex] : undefined;
        const position: [number, number, number] = lightNode?.record.pos?.keys.length
            ? [lightNode.pose.translation[0], lightNode.pose.translation[1], lightNode.pose.translation[2]]
            : editor
                ? [editor.position[0], editor.position[1], editor.position[2]]
                : lightNode
                    ? [lightNode.pose.translation[0], lightNode.pose.translation[1], lightNode.pose.translation[2]]
                    : [0, 0, 0];
        const spot = editor?.spotlight;
        const isSpot = lightNode ? lightNode.record.type === "spot" : !!spot;
        let target: [number, number, number] | undefined;
        if (isSpot) {
            if (targetNode) {
                target = [targetNode.pose.translation[0], targetNode.pose.translation[1], targetNode.pose.translation[2]];
            } else if (spot) {
                target = [spot.target[0], spot.target[1], spot.target[2]];
            } else {
                target = [position[0], position[1] + 1, position[2]];
            }
        }
        let color: [number, number, number] = editor
            ? [editor.color[0], editor.color[1], editor.color[2]]
            : [1, 1, 1];
        let colorSource = editor ? "editor" : "default";
        if (lightNode?.record.col?.keys.length) {
            const evaluated = evaluateKeyframerVec(lightNode.record.col, staticFrame, staticFrame);
            color = [evaluated[0], evaluated[1], evaluated[2]];
            colorSource = "keyframer";
        }
        let hotspot = spot?.hotspot ?? 45;
        let hotspotSource = spot ? "editor" : "default";
        if (lightNode?.record.hot?.keys.length) {
            hotspot = evaluateKeyframerScalar(lightNode.record.hot, staticFrame, staticFrame);
            hotspotSource = "keyframer";
        }
        let falloff = spot?.falloff ?? 45;
        let falloffSource = spot ? "editor" : "default";
        if (lightNode?.record.fall?.keys.length) {
            falloff = evaluateKeyframerScalar(lightNode.record.fall, staticFrame, staticFrame);
            falloffSource = "keyframer";
        }
        const roll = spot?.roll ?? 0;
        const world = isSpot && target
            ? lookAtRowMatrix(position, target, roll, [0, 0, 1])
            : translationMat4(position[0], position[1], position[2]);
        const intensity = editor?.multiplier ?? 1;
        const light: Light & Record<string, any> = {
            name,
            ...(lightNode ? { id: String(lightNode.record.nodeId) } : {}),
            type: isSpot ? "spot" : "point",
            worldTransform: new Matrix(...Array.from(world) as [number, number, number, number, number, number, number, number, number, number, number, number, number, number, number, number]),
            color: new Vector3(color[0], color[1], color[2]),
            intensity,
            ...(isSpot ? { coneAngle: falloff, innerConeAngle: hotspot } : {}),
            position,
            ...(target ? { target } : {}),
            enabled: editor ? !editor.off : true,
            off: editor?.off ?? false,
            attenuation: editor?.attenuation ?? false,
            ...(editor?.attenuationValue !== undefined ? { attenuationValue: editor.attenuationValue } : {}),
            ...(editor?.innerRange !== undefined ? { innerRange: editor.innerRange } : {}),
            ...(editor?.outerRange !== undefined ? { outerRange: editor.outerRange } : {}),
            ...(editor?.multiplier !== undefined ? { multiplier: editor.multiplier } : {}),
            ...(isSpot
                ? {
                    hotspot,
                    falloff,
                    roll,
                    rectangular: spot?.rectangular ?? false,
                    overshoot: spot?.overshoot ?? false,
                    ...(spot?.aspect !== undefined ? { aspect: spot.aspect } : {}),
                    ...(spot?.projector !== undefined ? { projector: spot.projector } : {}),
                    seeCone: spot?.seeCone ?? false
                }
                : (lightNode?.record.hot?.keys.length || lightNode?.record.fall?.keys.length)
                    ? { hotspot, falloff, hot: hotspot, fall: falloff }
                    : {}),
            castShadows: spot?.castShadows ?? false,
            castsShadows: spot?.castShadows ?? false,
            rayShadows: spot?.rayShadows ?? false,
            ...(spot?.rayBias !== undefined ? { rayBias: spot.rayBias } : {}),
            ...(spot?.localShadow
                ? {
                    shadowBias: spot.localShadow.bias,
                    shadowFilter: spot.localShadow.filter,
                    shadowMapSize: spot.localShadow.mapSize
                }
                : {}),
            exclude: editor ? [...editor.exclude] : [],
            colorSource,
            hotspotSource,
            falloffSource,
            positionSource: lightNode?.record.pos?.keys.length ? "keyframer" : editor ? "editor" : "keyframer",
            source: lightNode && editor ? "editor+keyframer" : lightNode ? "keyframer" : "editor"
        };
        const summary: Record<string, any> = {
            name,
            id: light.id ?? null,
            type: light.type,
            position,
            ...(target ? { target } : {}),
            color,
            intensity,
            ...(isSpot ? { hotspot, falloff, roll } : {}),
            innerRange: editor?.innerRange ?? null,
            outerRange: editor?.outerRange ?? null,
            attenuation: editor?.attenuation ?? false,
            off: editor?.off ?? false,
            exclude: editor ? [...editor.exclude] : [],
            castShadows: spot?.castShadows ?? false,
            rayShadows: spot?.rayShadows ?? false,
            colorSource,
            hotspotSource,
            falloffSource,
            positionSource: (light as any).positionSource,
            source: (light as any).source,
            worldTransform: Array.from(world)
        };
        return { light, summary };
    };

    // 编辑器相机
    for (const editorCamera of state.cameras) {
        const cameraNodeIndex = findNodeForEditor(editorCamera.name, ["camera"]);
        const targetNodeIndex = findTargetNode(editorCamera.name, cameraNodeIndex, ["target"]);
        if (cameraNodeIndex !== undefined) claimedCameraNodes.add(cameraNodeIndex);
        if (targetNodeIndex !== undefined) claimedTargetNodes.add(targetNodeIndex);
        const { camera, summary } = buildCamera(
            editorCamera.name,
            editorCamera,
            cameraNodeIndex,
            targetNodeIndex
        );
        const cameraIndex = cameras.length;
        cameras.push(camera);
        cameraSummaries.push(summary);
        if (cameraNodeIndex !== undefined) {
            nodeLinks.set(cameraNodeIndex, {
                cameraIndex,
                targetNodeIndex,
                targetNodeId: targetNodeIndex !== undefined ? String(nodes[targetNodeIndex].record.nodeId) : undefined,
                role: "camera"
            });
        } else {
            editorOnlyCameraIndices.push(cameraIndex);
        }
        if (targetNodeIndex !== undefined) {
            targetLinks.set(targetNodeIndex, { targetOfCameraIndex: cameraIndex, role: "cameraTarget" });
        }
    }
    // 仅存在于 Keyframer 的相机节点
    for (let i = 0; i < nodes.length; i++) {
        if (nodes[i].record.type !== "camera" || claimedCameraNodes.has(i)) continue;
        const record = nodes[i].record;
        const targetNodeIndex = findTargetNode(record.displayName || record.headerName, i, ["target"]);
        if (targetNodeIndex !== undefined) claimedTargetNodes.add(targetNodeIndex);
        const { camera, summary } = buildCamera(record.displayName, undefined, i, targetNodeIndex);
        const cameraIndex = cameras.length;
        cameras.push(camera);
        cameraSummaries.push(summary);
        synthesizedCameraNames.push(camera.name);
        nodeLinks.set(i, {
            cameraIndex,
            targetNodeIndex,
            targetNodeId: targetNodeIndex !== undefined ? String(nodes[targetNodeIndex].record.nodeId) : undefined,
            role: "camera"
        });
        if (targetNodeIndex !== undefined) {
            targetLinks.set(targetNodeIndex, { targetOfCameraIndex: cameraIndex, role: "cameraTarget" });
        }
    }
    // 编辑器灯光
    for (const editorLight of state.lights) {
        const lightNodeIndex = findNodeForEditor(editorLight.name, ["light", "spot"]);
        const isSpotLight = !!editorLight.spotlight ||
            (lightNodeIndex !== undefined && nodes[lightNodeIndex].record.type === "spot");
        const targetNodeIndex = isSpotLight
            ? findTargetNode(editorLight.name, lightNodeIndex, ["lightTarget"])
            : undefined;
        if (lightNodeIndex !== undefined) claimedLightNodes.add(lightNodeIndex);
        if (targetNodeIndex !== undefined) claimedTargetNodes.add(targetNodeIndex);
        const { light, summary } = buildLight(
            editorLight.name,
            editorLight,
            lightNodeIndex,
            targetNodeIndex
        );
        const lightIndex = lights.length;
        lights.push(light);
        lightSummaries.push(summary);
        if (lightNodeIndex !== undefined) {
            nodeLinks.set(lightNodeIndex, {
                lightIndex,
                targetNodeIndex,
                targetNodeId: targetNodeIndex !== undefined ? String(nodes[targetNodeIndex].record.nodeId) : undefined,
                role: "light"
            });
        } else {
            editorOnlyLightIndices.push(lightIndex);
        }
        if (targetNodeIndex !== undefined) {
            targetLinks.set(targetNodeIndex, { targetOfLightIndex: lightIndex, role: "lightTarget" });
        }
    }
    // 仅存在于 Keyframer 的灯光节点
    for (let i = 0; i < nodes.length; i++) {
        const type = nodes[i].record.type;
        if ((type !== "light" && type !== "spot") || claimedLightNodes.has(i)) continue;
        const record = nodes[i].record;
        const targetNodeIndex = type === "spot"
            ? findTargetNode(record.displayName || record.headerName, i, ["lightTarget"])
            : undefined;
        if (targetNodeIndex !== undefined) claimedTargetNodes.add(targetNodeIndex);
        const { light, summary } = buildLight(record.displayName, undefined, i, targetNodeIndex);
        const lightIndex = lights.length;
        lights.push(light);
        lightSummaries.push(summary);
        synthesizedLightNames.push(light.name);
        nodeLinks.set(i, {
            lightIndex,
            targetNodeIndex,
            targetNodeId: targetNodeIndex !== undefined ? String(nodes[targetNodeIndex].record.nodeId) : undefined,
            role: "light"
        });
        if (targetNodeIndex !== undefined) {
            targetLinks.set(targetNodeIndex, { targetOfLightIndex: lightIndex, role: "lightTarget" });
        }
    }
    return {
        cameras,
        lights,
        cameraSummaries,
        lightSummaries,
        nodeLinks,
        targetLinks,
        synthesizedCameraNames,
        synthesizedLightNames,
        editorOnlyCameraIndices,
        editorOnlyLightIndices
    };
}

// ---------------------------------------------------------------------------
// Unit / axis conversion (applied to final model when unitScale != 1 or upAxis = "Y")
// ---------------------------------------------------------------------------

interface CoordinateTransform {
    /**
     * 是否实际需要变换（unitScale ≠ 1 或启用轴转换）。
     */
    applied: boolean;
    /**
     * 统一长度缩放系数。
     */
    unitScale: number;
    /**
     * 是否启用 Z-up 到 Y-up 轴转换。
     */
    axisConvert: boolean;
    /**
     * 行向量变换矩阵（含缩放与轴转换）。
     */
    G: Float32Array;
    /**
     * 变换矩阵 G 的逆矩阵。
     */
    Ginv: Float32Array;
    /**
     * 轴转换对应的四元数。
     */
    qAxis: [number, number, number, number];
    /**
     * 轴转换四元数的逆。
     */
    qAxisInv: [number, number, number, number];
}

/**
 * 计算两个四元数的 Hamilton 积（分量顺序 x、y、z、w）。
 * @param a 左操作数四元数。
 * @param b 右操作数四元数。
 * @returns 乘积四元数。
 */
function quatMul4(a: ArrayLike<number>, b: ArrayLike<number>): [number, number, number, number] {
    return [
        a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
        a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
        a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
        a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]
    ];
}

/**
 * 构建单位缩放与 Z-up 到 Y-up 轴转换的行向量矩阵 G/G⁻¹，以及对应的轴转换四元数。
 * @param unitScale 统一长度缩放系数。
 * @param axisConvert 是否把 Z-up 转换为 Y-up。
 * @returns 坐标变换上下文。
 */
function buildCoordinateTransform(unitScale: number, axisConvert: boolean): CoordinateTransform {
    const G = new Float32Array(16);
    G[15] = 1;
    if (axisConvert) {
        // 行向量 (x,y,z) -> (x, z, -y) × unitScale
        G[0] = unitScale;
        G[5] = 0;
        G[6] = -unitScale;
        G[9] = unitScale;
        G[10] = 0;
    } else {
        G[0] = unitScale;
        G[5] = unitScale;
        G[10] = unitScale;
    }
    const Ginv = tryInvertMat4(G) ?? identityMat4();
    const s = Math.SQRT1_2;
    return {
        applied: unitScale !== 1 || axisConvert,
        unitScale,
        axisConvert,
        G,
        Ginv,
        qAxis: [-s, 0, 0, s],
        qAxisInv: [s, 0, 0, s]
    };
}

/**
 * 按变换上下文缩放并按需执行 (x,y,z) 到 (x,z,-y) 的位置向量转换。
 * @param p 原位置向量（至少 3 个分量）。
 * @param ct 坐标变换上下文。
 * @returns 变换后的位置。
 */
function transformPos3(p: ArrayLike<number>, ct: CoordinateTransform): [number, number, number] {
    const x = p[0], y = p[1], z = p[2];
    const s = ct.unitScale;
    return ct.axisConvert ? [x * s, z * s, -y * s] : [x * s, y * s, z * s];
}

/**
 * 只做轴旋转（不缩放）：启用轴转换时为 (x,z,-y)，否则原样复制。
 * @param axis 原轴向量。
 * @param ct 坐标变换上下文。
 * @returns 旋转后的轴向量。
 */
function rotateAxisOnly(axis: ArrayLike<number>, ct: CoordinateTransform): [number, number, number] {
    if (!ct.axisConvert) return [axis[0], axis[1], axis[2]];
    return [axis[0], axis[2], -axis[1]];
}

/**
 * 启用轴转换时对旋转四元数做共轭变换 qAxis * q * qAxisInv，否则原样复制。
 * @param q 旋转四元数 (x,y,z,w)。
 * @param ct 坐标变换上下文。
 * @returns 变换后的四元数。
 */
function conjugateQuat4(q: ArrayLike<number>, ct: CoordinateTransform): [number, number, number, number] {
    const source: [number, number, number, number] = [q[0], q[1], q[2], q[3]];
    if (!ct.axisConvert) return source;
    return quatMul4(ct.qAxis, quatMul4(source, ct.qAxisInv));
}

/**
 * 对行向量 4×4 矩阵执行 G⁻¹·M·G 共轭变换（含缩放与轴向转换）。
 * @param matrix 原 16 元素行向量矩阵。
 * @param ct 坐标变换上下文。
 * @returns 变换后的新矩阵。
 */
function conjugateMat4Row(matrix: ArrayLike<number>, ct: CoordinateTransform): Float32Array {
    const m = new Float32Array(16);
    for (let i = 0; i < 16; i++) m[i] = matrix[i] ?? 0;
    return multiplyMat4(multiplyMat4(ct.Ginv, m), ct.G);
}

/**
 * 同步转换 analytic 描述符中的 pos/scl/rot 关键值与保持值，使精确采样结果与通道一致。
 * @param analytic 通道或属性轨道附带的 KfChannelAnalytic 描述符。
 * @param ct 坐标变换上下文。
 * @returns 无返回值；描述符原地更新。
 */
function transformAnalyticDescriptor(analytic: any, ct: CoordinateTransform): void {
    if (!analytic || analytic.version !== 1) return;
    if (analytic.kind === "vec3" && analytic.trackType === "pos") {
        if (Array.isArray(analytic.keys)) {
            for (const key of analytic.keys) {
                if (Array.isArray(key.value)) key.value = transformPos3(key.value, ct);
            }
        }
        if (Array.isArray(analytic.heldValues)) analytic.heldValues = transformPos3(analytic.heldValues, ct);
    } else if (analytic.kind === "vec3" && analytic.trackType === "scl" && ct.axisConvert) {
        // 局部轴 Z-up → Y-up 交换 y/z 后，scale 的分量也随局部轴交换
        if (Array.isArray(analytic.keys)) {
            for (const key of analytic.keys) {
                if (Array.isArray(key.value) && key.value.length >= 3) {
                    key.value = [key.value[0], key.value[2], key.value[1]];
                }
            }
        }
        if (Array.isArray(analytic.heldValues) && analytic.heldValues.length >= 3) {
            analytic.heldValues = [analytic.heldValues[0], analytic.heldValues[2], analytic.heldValues[1]];
        }
    } else if (analytic.kind === "rot") {
        if (Array.isArray(analytic.keys)) {
            for (const key of analytic.keys) {
                if (Array.isArray(key.axis)) key.axis = rotateAxisOnly(key.axis, ct);
            }
        }
        if (analytic.holdRotation && Array.isArray(analytic.heldRotation)) {
            analytic.heldRotation = conjugateQuat4(analytic.heldRotation, ct);
        }
    }
}

/**
 * 按轨道类型原地转换动画通道数值（pos 缩放与轴向、rot 共轭、scl 交换 y/z），并同步 analytic 描述符。
 * @param channel 动画通道。
 * @param trackType 轨道类型（pos、rot 或 scl）。
 * @param ct 坐标变换上下文。
 * @returns 无返回值；通道数值原地更新。
 */
function transformChannelData(channel: AnimationChannelData, trackType: string, ct: CoordinateTransform): void {
    const values = channel.values;
    if (trackType === "pos") {
        for (let i = 0; i + 2 < values.length; i += 3) {
            const t = transformPos3([values[i], values[i + 1], values[i + 2]], ct);
            values[i] = t[0];
            values[i + 1] = t[1];
            values[i + 2] = t[2];
        }
    } else if (trackType === "rot") {
        for (let i = 0; i + 3 < values.length; i += 4) {
            const q = conjugateQuat4([values[i], values[i + 1], values[i + 2], values[i + 3]], ct);
            values[i] = q[0];
            values[i + 1] = q[1];
            values[i + 2] = q[2];
            values[i + 3] = q[3];
        }
    } else if (trackType === "scl" && ct.axisConvert) {
        // 局部轴转换交换局部 Y/Z：scale 分量 (sx, sy, sz) → (sx, sz, sy)
        for (let i = 0; i + 2 < values.length; i += 3) {
            const sy = values[i + 1];
            values[i + 1] = values[i + 2];
            values[i + 2] = sy;
        }
    }
    transformAnalyticDescriptor((channel as any).analytic, ct);
}

/**
 * 在模型最终输出前统一应用单位缩放与轴向转换：网格、morph、节点矩阵、相机/灯光、动画通道及 metadata 副本。
 * @param model 待转换的模型（原地修改）。
 * @param metadata 模型 metadata（同步转换其中记录的副本）。
 * @param ct 坐标变换上下文。
 * @returns 无返回值。
 */
function applyCoordinateTransform(model: Model, metadata: Record<string, any>, ct: CoordinateTransform): void {
    if (!ct.applied) return;
    const s = ct.unitScale;
    // Meshes: vertices, morph deltas, mesh mapping info
    for (const mesh of model.meshes) {
        const vertices = mesh.vertices;
        for (let i = 0; i + 3 < vertices.length; i += 4) {
            const t = transformPos3([vertices[i], vertices[i + 1], vertices[i + 2]], ct);
            vertices[i] = t[0];
            vertices[i + 1] = t[1];
            vertices[i + 2] = t[2];
        }
        if (mesh.morphTargets) {
            for (const target of mesh.morphTargets) {
                if (target.positions) target.positions = Float32Array.from(transformPos3Array(target.positions, ct));
                if (target.normals) target.normals = Float32Array.from(transformPos3Array(target.normals, ct));
                if (target.tangents) {
                    const tangents = target.tangents;
                    for (let i = 0; i + 3 < tangents.length; i += 4) {
                        const t = rotateAxisOnly([tangents[i], tangents[i + 1], tangents[i + 2]], ct);
                        tangents[i] = t[0];
                        tangents[i + 1] = t[1];
                        tangents[i + 2] = t[2];
                    }
                }
                if (typeof (target as any).maxDelta === "number") (target as any).maxDelta *= s;
            }
        }
        const mapping = (mesh as any).textureMapping as MeshMappingInfo | undefined;
        if (mapping) {
            mapping.position = transformPos3(mapping.position, ct);
            mapping.scale = mapping.scale * s;
            mapping.matrix = Array.from(conjugateMat4Row(mapping.matrix, ct));
            mapping.planarSize = [mapping.planarSize[0] * s, mapping.planarSize[1] * s];
            mapping.cylinderHeight = mapping.cylinderHeight * s;
        }
    }
    // Scene nodes
    if (model.nodes) {
        for (const node of model.nodes) {
            if (node.localTransform) node.localTransform = conjugateMat4Row(node.localTransform, ct);
            if (node.worldTransform) node.worldTransform = conjugateMat4Row(node.worldTransform, ct);
            if (node.meshWorldTransform) node.meshWorldTransform = conjugateMat4Row(node.meshWorldTransform, ct);
            if ((node as any).pivot) (node as any).pivot = transformPos3((node as any).pivot, ct);
        }
    }
    // Cameras / lights
    for (const camera of model.cameras ?? []) {
        const c = camera as any;
        if (Array.isArray(c.position)) c.position = transformPos3(c.position, ct);
        if (Array.isArray(c.target)) c.target = transformPos3(c.target, ct);
        if (typeof c.nearPlane === "number") c.nearPlane *= s;
        if (typeof c.farPlane === "number") c.farPlane *= s;
        if (typeof c.nearRange === "number") c.nearRange *= s;
        if (typeof c.farRange === "number") c.farRange *= s;
        if (Array.isArray(c.position)) {
            // 相机局部 -Z / +Y 约定在输出坐标系中保持规范：由转换后的 position/target/bank 重建 look-at
            const target = Array.isArray(c.target) ? c.target : c.position;
            const world = lookAtRowMatrix(c.position, target, Number.isFinite(c.bank) ? c.bank : 0, [0, 0, 1]);
            c.worldTransform = new Matrix(...Array.from(world) as [number, number, number, number, number, number, number, number, number, number, number, number, number, number, number, number]);
        }
    }
    for (const light of model.lights ?? []) {
        const l = light as any;
        if (Array.isArray(l.position)) l.position = transformPos3(l.position, ct);
        if (Array.isArray(l.target)) l.target = transformPos3(l.target, ct);
        if (typeof l.innerRange === "number") l.innerRange *= s;
        if (typeof l.outerRange === "number") l.outerRange *= s;
        if (typeof l.rayBias === "number") l.rayBias *= s;
        if (typeof l.shadowBias === "number") l.shadowBias *= s;
        if (Array.isArray(l.position)) {
            const world = l.type === "spot" && Array.isArray(l.target)
                ? lookAtRowMatrix(l.position, l.target, Number.isFinite(l.roll) ? l.roll : 0, [0, 0, 1])
                : translationMat4(l.position[0], l.position[1], l.position[2]);
            l.worldTransform = new Matrix(...Array.from(world) as [number, number, number, number, number, number, number, number, number, number, number, number, number, number, number, number]);
        }
    }
    // Animation clips
    for (const clip of Object.values(model.animationClips ?? {})) {
        // nodeKeyframes 可能是惰性字段：把坐标转换挂到解析函数上，避免此处提前触发烘焙。
        mapLazyProperty(clip, "nodeKeyframes", keys => {
            if (!keys) return keys;
            for (const key of keys) key.transform = conjugateMat4Row(key.transform, ct);
            return keys;
        });
        for (const track of clip.nodeTracks ?? []) {
            if (track.restTranslation) track.restTranslation = transformPos3(track.restTranslation, ct);
            if (track.restRotation) track.restRotation = conjugateQuat4(track.restRotation, ct);
            if (track.restScale && ct.axisConvert) {
                const restScale = track.restScale as any;
                track.restScale = [restScale[0], restScale[2], restScale[1]];
            }
            if (track.translation) transformChannelData(track.translation, "pos", ct);
            if (track.rotation) transformChannelData(track.rotation, "rot", ct);
            if (track.scale) transformChannelData(track.scale, "scl", ct);
        }
        for (const track of clip.propertyTracks ?? []) {
            transformAnalyticDescriptor((track as any).analytic, ct);
            const property = track.property;
            if (property !== "fov" && property !== "roll" && property !== "hotspot" && property !== "falloff" && property !== "color" && property !== "hidden") {
                // 其余属性（morphWeight:* 等）不随空间变换改变
            }
        }
    }
    // Metadata copies
    if (metadata.editorMatrices) {
        for (const name of Object.keys(metadata.editorMatrices)) {
            metadata.editorMatrices[name] = Array.from(conjugateMat4Row(metadata.editorMatrices[name], ct));
        }
    }
    if (metadata.keyframer && Array.isArray(metadata.keyframer.nodes)) {
        for (const nodeMeta of metadata.keyframer.nodes) {
            if (Array.isArray(nodeMeta.pivot)) nodeMeta.pivot = transformPos3(nodeMeta.pivot, ct);
            for (const poseKey of ["rest", "staticPose"]) {
                const pose = nodeMeta[poseKey];
                if (!pose) continue;
                if (Array.isArray(pose.translation)) pose.translation = transformPos3(pose.translation, ct);
                if (Array.isArray(pose.rotation)) pose.rotation = conjugateQuat4(pose.rotation, ct);
                if (Array.isArray(pose.scale) && ct.axisConvert) {
                    pose.scale = [pose.scale[0], pose.scale[2], pose.scale[1]];
                }
            }
            for (const matrixKey of ["localMatrix", "worldMatrix", "editorToNodeMatrix", "meshWorldTransform"]) {
                if (Array.isArray(nodeMeta[matrixKey])) {
                    nodeMeta[matrixKey] = Array.from(conjugateMat4Row(nodeMeta[matrixKey], ct));
                }
            }
            if (nodeMeta.boundBox) {
                if (Array.isArray(nodeMeta.boundBox.min)) nodeMeta.boundBox.min = transformPos3(nodeMeta.boundBox.min, ct);
                if (Array.isArray(nodeMeta.boundBox.max)) nodeMeta.boundBox.max = transformPos3(nodeMeta.boundBox.max, ct);
            }
            const posTrack = nodeMeta.tracks?.pos;
            if (posTrack && Array.isArray(posTrack.keys)) {
                for (const key of posTrack.keys) {
                    if (Array.isArray(key.value)) key.value = transformPos3(key.value, ct);
                }
            }
            const rotTrack = nodeMeta.tracks?.rot;
            if (rotTrack && Array.isArray(rotTrack.keys)) {
                for (const key of rotTrack.keys) {
                    if (Array.isArray(key.axis)) key.axis = rotateAxisOnly(key.axis, ct);
                }
            }
            const sclTrack = nodeMeta.tracks?.scl;
            if (sclTrack && Array.isArray(sclTrack.keys) && ct.axisConvert) {
                for (const key of sclTrack.keys) {
                    if (Array.isArray(key.value) && key.value.length >= 3) {
                        key.value = [key.value[0], key.value[2], key.value[1]];
                    }
                }
            }
        }
        if (metadata.keyframer.morph && Array.isArray(metadata.keyframer.morph.nodes)) {
            for (const entry of metadata.keyframer.morph.nodes) {
                if (!Array.isArray(entry.targets)) continue;
                for (const target of entry.targets) {
                    if (typeof target.maxDelta === "number") target.maxDelta *= s;
                }
            }
        }
    }
    if (metadata.editorMatrixRecoveries) {
        for (const name of Object.keys(metadata.editorMatrixRecoveries)) {
            const recovery = metadata.editorMatrixRecoveries[name];
            if (Array.isArray(recovery.recovered)) recovery.recovered = Array.from(conjugateMat4Row(recovery.recovered, ct));
            if (Array.isArray(recovery.inverse)) recovery.inverse = Array.from(conjugateMat4Row(recovery.inverse, ct));
            if (Array.isArray(recovery.translation)) recovery.translation = transformPos3(recovery.translation, ct);
            if (Array.isArray(recovery.singularValues)) recovery.singularValues = recovery.singularValues.map((v: number) => v * s);
            if (typeof recovery.residual === "number") recovery.residual *= s;
            if (typeof recovery.determinant === "number") recovery.determinant *= s * s * s;
        }
    }
    if (Array.isArray(metadata.cameras)) {
        for (const summary of metadata.cameras) {
            if (Array.isArray(summary.position)) summary.position = transformPos3(summary.position, ct);
            if (Array.isArray(summary.target)) summary.target = transformPos3(summary.target, ct);
            if (typeof summary.nearPlane === "number") summary.nearPlane *= s;
            if (typeof summary.farPlane === "number") summary.farPlane *= s;
            if (Array.isArray(summary.position)) {
                const target = Array.isArray(summary.target) ? summary.target : summary.position;
                summary.worldTransform = Array.from(lookAtRowMatrix(summary.position, target, Number.isFinite(summary.bank) ? summary.bank : 0, [0, 0, 1]));
            }
        }
    }
    if (Array.isArray(metadata.lights)) {
        for (const summary of metadata.lights) {
            if (Array.isArray(summary.position)) summary.position = transformPos3(summary.position, ct);
            if (Array.isArray(summary.target)) summary.target = transformPos3(summary.target, ct);
            if (typeof summary.innerRange === "number") summary.innerRange *= s;
            if (typeof summary.outerRange === "number") summary.outerRange *= s;
            if (Array.isArray(summary.position)) {
                summary.worldTransform = Array.from(summary.type === "spot" && Array.isArray(summary.target)
                    ? lookAtRowMatrix(summary.position, summary.target, Number.isFinite(summary.roll) ? summary.roll : 0, [0, 0, 1])
                    : translationMat4(summary.position[0], summary.position[1], summary.position[2]));
            }
        }
    }
}

/**
 * 对紧凑排列的三维位置数组逐点应用位置变换并返回新数组。
 * @param values 原位置数值数组（每 3 个一组）。
 * @param ct 坐标变换上下文。
 * @returns 变换后的数值数组。
 */
function transformPos3Array(values: ArrayLike<number>, ct: CoordinateTransform): number[] {
    const out = new Array<number>(values.length);
    for (let i = 0; i < values.length; i++) out[i] = values[i];
    for (let i = 0; i + 2 < out.length; i += 3) {
        const t = transformPos3([out[i], out[i + 1], out[i + 2]], ct);
        out[i] = t[0];
        out[i + 1] = t[1];
        out[i + 2] = t[2];
    }
    return out;
}

const EMPTY_FINALIZED_KEYFRAMER: FinalizedKeyframer = {
    fps: 30,
    staticFrame: 0,
    nodes: [],
    durationFrames: 0,
    maxKeyFrame: 0,
    hiddenNodes: [],
    duplicateNodeNames: [],
    duplicateNodeIds: [],
    missingParentIds: [],
    cyclicNodeIds: [],
    morphTrackNodes: [],
    warnings: [],
    limitations: []
};

/**
 * 解析 3DS 二进制数据为完整 Model（模型、场景、相机/灯光、动画、metadata，并应用单位/轴转换）。
 * @param bytes 完整 3DS 文件字节。
 * @param options 加载选项（fps、unitScale、upAxis、axisConversion、name 等）。
 * @returns 解析得到的 Model。
 */
function parse3dsCore(bytes: Uint8Array, options: ModelLoadOptions): Model {
    if (bytes.byteLength < 6) {
        fail("文件", `数据过短：主 chunk 头需要 6 字节，实际 ${bytes.byteLength}。`);
    }
    const rawOptions = options as ThreeDSLoadOptions;
    let fps = 30;
    let fpsSource = "default 30 fps (3DS KFHDR does not store a frame rate)";
    if (rawOptions.fps !== undefined) {
        if (typeof rawOptions.fps !== "number" || !Number.isFinite(rawOptions.fps) || rawOptions.fps <= 0) {
            fail("选项", `fps 必须为有限正数，实际 ${String(rawOptions.fps)}。`);
        }
        fps = rawOptions.fps;
        fpsSource = `options.fps override (${fps} fps; 3DS KFHDR does not store a frame rate)`;
    }
    let unitScale = 1;
    if (rawOptions.unitScale !== undefined) {
        if (typeof rawOptions.unitScale !== "number" || !Number.isFinite(rawOptions.unitScale) || rawOptions.unitScale <= 0) {
            fail("选项", `unitScale 必须为有限正数，实际 ${String(rawOptions.unitScale)}。`);
        }
        unitScale = rawOptions.unitScale;
    }
    let requestedUpAxis: "Y" | "Z" | undefined;
    if (rawOptions.upAxis !== undefined) {
        const normalized = String(rawOptions.upAxis).toUpperCase();
        if (normalized !== "Y" && normalized !== "Z") {
            fail("选项", `upAxis 只能为 "Y" 或 "Z"，实际 ${String(rawOptions.upAxis)}。`);
        }
        requestedUpAxis = normalized as "Y" | "Z";
    }
    let axisConvert: boolean;
    if (rawOptions.axisConversion !== undefined) {
        if (typeof rawOptions.axisConversion !== "boolean") {
            fail("选项", `axisConversion 必须为 boolean，实际 ${String(rawOptions.axisConversion)}。`);
        }
        axisConvert = rawOptions.axisConversion;
    } else {
        axisConvert = requestedUpAxis === "Y";
    }
    const outputUpAxis: "Y" | "Z" = axisConvert ? "Y" : "Z";

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const mainId = view.getUint16(0, true);
    if (mainId !== CHUNK.MAIN) {
        fail("文件", `缺少主 chunk 0x4D4D，实际文件头为 ${hexId(mainId)}。`);
    }
    const mainLength = view.getUint32(2, true);
    if (mainLength < 6) {
        fail("文件", `主 chunk 长度非法: ${mainLength}。`);
    }
    if (mainLength > bytes.byteLength) {
        fail("文件", `主 chunk 声明长度 ${mainLength} 超过文件实际长度 ${bytes.byteLength}（文件截断）。`);
    }
    const trailingBytes = bytes.byteLength - mainLength;
    const state: ParserState = {
        bytes,
        view,
        materialsList: [],
        meshes: [],
        lights: [],
        cameras: [],
        namedObjectCount: 0,
        hasKeyframer: false,
        keyframer: createEmptyKeyframer(),
        unknownChunkCount: 0,
        unknownChunkIds: new Set(),
        uvMismatches: [],
        uvMismatchOverflow: 0,
        editorMatrices: {},
        localMatricesPreserved: 0,
        identityMatricesSkipped: 0,
        editorColorIndices: {},
        duplicateMaterialNames: new Set(),
        missingMaterials: new Set(),
        masterScale: undefined,
        meshVersion: undefined,
        editorAmbient: undefined,
        mappingInfos: {},
        boxMaps: {},
        vertexFlags: {},
        materialFeatures: {
            masks: 0,
            sxpBlocks: 0,
            proceduralMaps: 0,
            autoCubicReflection: 0,
            boxMappedMaterials: []
        }
    };
    let version: number | undefined;
    let editorFound = false;

    for (const chunk of iterateChunks(view, 6, mainLength, "主 chunk 0x4D4D")) {
        if (chunk.id === CHUNK.VERSION) {
            const length = chunk.end - chunk.dataStart;
            if (length !== 4) {
                fail("主 chunk", `版本 chunk 0x0002 长度应为 4 字节，实际 ${length}。`);
            }
            version = view.getUint32(chunk.dataStart, true);
        } else if (chunk.id === CHUNK.EDITOR) {
            editorFound = true;
            for (const sub of iterateChunks(view, chunk.dataStart, chunk.end, "编辑器 chunk 0x3D3D")) {
                if (sub.id === CHUNK.MATERIAL) {
                    state.materialsList.push(
                        parseMaterial(state, sub, state.materialsList.length, "编辑器 chunk 0x3D3D")
                    );
                } else if (sub.id === CHUNK.OBJECT) {
                    const objectIndex = state.namedObjectCount++;
                    const object = parseObjectChunk(state, sub, objectIndex, "编辑器 chunk 0x3D3D");
                    if (object.mesh) state.meshes.push(object.mesh);
                    if (object.light) state.lights.push(object.light);
                    if (object.camera) state.cameras.push(object.camera);
                } else if (sub.id === CHUNK.EDITOR_MASTER_SCALE) {
                    const length = sub.end - sub.dataStart;
                    if (length !== 4) {
                        fail("编辑器 0x3D3D", `MASTER_SCALE 0x0100 长度应为 4 字节，实际 ${length}。`);
                    }
                    state.masterScale = readFloat32(view, sub.dataStart, "编辑器 0x3D3D", "masterScale");
                } else if (sub.id === CHUNK.EDITOR_MESH_VERSION) {
                    const length = sub.end - sub.dataStart;
                    if (length !== 4) {
                        fail("编辑器 0x3D3D", `MESH_VERSION 0x3D3E 长度应为 4 字节，实际 ${length}。`);
                    }
                    state.meshVersion = view.getUint32(sub.dataStart, true);
                } else if (sub.id === CHUNK.EDITOR_AMBIENT) {
                    const ambient = parseColorBlock(state, sub, "编辑器 0x3D3D ambient");
                    if (ambient) state.editorAmbient = ambient;
                } else {
                    noteUnknown(state, sub.id);
                }
            }
        } else if (chunk.id === CHUNK.KEYFRAMER) {
            state.hasKeyframer = true;
            parseKeyframerChunk(
                bytes,
                view,
                chunk.dataStart,
                chunk.end,
                state.keyframer,
                "Keyframer 块 0xB000",
                id => noteUnknown(state, id)
            );
        } else {
            noteUnknown(state, chunk.id);
        }
    }

    const hasActiveKeyframer = state.keyframer.nodes.length > 0;
    const finalizedKf = hasActiveKeyframer ? finalizeKeyframer(state.keyframer, fps) : undefined;
    const name = options.name !== undefined && options.name.trim().length > 0
        ? options.name.trim()
        : "3DSModel";
    const model = createEmptyModel(name, "3ds");

    const rig = buildCameraLightRig(
        state,
        finalizedKf ?? { ...EMPTY_FINALIZED_KEYFRAMER, fps }
    );

    let outputMeshes: Mesh[];
    let outputNodes: SceneNode[] | undefined;
    let nodeMetadata: Array<Record<string, any>> | undefined;
    let kfScene: ReturnType<typeof buildKeyframerScene> | undefined;
    if (hasActiveKeyframer && finalizedKf) {
        kfScene = buildKeyframerScene(state, finalizedKf);
        outputMeshes = kfScene.meshes;
        outputNodes = kfScene.nodes;
        nodeMetadata = kfScene.nodeMetadata;
        // 将相机/灯光/目标节点引用写入 SceneNode 与 metadata
        for (const [nodeIndex, link] of rig.nodeLinks) {
            const sceneNode = outputNodes[nodeIndex];
            if (sceneNode) {
                if (link.cameraIndex !== undefined) sceneNode.cameraIndex = link.cameraIndex;
                if (link.lightIndex !== undefined) sceneNode.lightIndex = link.lightIndex;
                if (link.targetNodeIndex !== undefined) (sceneNode as any).targetNodeIndex = link.targetNodeIndex;
                if (link.targetNodeId !== undefined) (sceneNode as any).targetNodeId = link.targetNodeId;
                (sceneNode as any).sceneRole = link.role;
            }
            const metaNode = nodeMetadata[nodeIndex];
            if (metaNode) {
                metaNode.cameraIndex = link.cameraIndex ?? null;
                metaNode.lightIndex = link.lightIndex ?? null;
                metaNode.targetNodeIndex = link.targetNodeIndex ?? null;
                metaNode.targetNodeId = link.targetNodeId ?? null;
                metaNode.sceneRole = link.role ?? metaNode.sceneRole;
            }
        }
        for (const [nodeIndex, link] of rig.targetLinks) {
            const sceneNode = outputNodes[nodeIndex];
            if (sceneNode) {
                if (link.targetOfCameraIndex !== undefined) (sceneNode as any).cameraTargetIndex = link.targetOfCameraIndex;
                if (link.targetOfLightIndex !== undefined) (sceneNode as any).lightTargetIndex = link.targetOfLightIndex;
                (sceneNode as any).sceneRole = link.role;
            }
            const metaNode = nodeMetadata[nodeIndex];
            if (metaNode) {
                metaNode.targetOfCameraIndex = link.targetOfCameraIndex ?? null;
                metaNode.targetOfLightIndex = link.targetOfLightIndex ?? null;
                metaNode.cameraTargetIndex = link.targetOfCameraIndex ?? null;
                metaNode.lightTargetIndex = link.targetOfLightIndex ?? null;
                metaNode.sceneRole = link.role ?? metaNode.sceneRole;
            }
        }
        // 未被 Keyframer 节点引用的编辑器相机/灯光：追加为根节点
        for (const cameraIndex of rig.editorOnlyCameraIndices) {
            const camera = rig.cameras[cameraIndex] as any;
            const world = camera.worldTransform?.values instanceof Float32Array
                ? Float32Array.from(camera.worldTransform.values)
                : identityMat4();
            const editorCamera = state.cameras.find(item => item.name === camera.name);
            const hidden = editorCamera?.editorHidden ?? false;
            const sceneNode: SceneNode = {
                id: `editor:camera:${cameraIndex}`,
                name: camera.name,
                type: "Camera",
                parent: -1,
                localTransform: new Float32Array(world),
                worldTransform: world,
                cameraIndex
            };
            (sceneNode as any).hidden = hidden;
            (sceneNode as any).visible = !hidden;
            (sceneNode as any).editorSpacePreserved = false;
            outputNodes.push(sceneNode);
        }
        for (const lightIndex of rig.editorOnlyLightIndices) {
            const light = rig.lights[lightIndex] as any;
            const world = light.worldTransform?.values instanceof Float32Array
                ? Float32Array.from(light.worldTransform.values)
                : identityMat4();
            const editorLight = state.lights.find(item => item.name === light.name);
            const hidden = editorLight?.editorHidden ?? false;
            const sceneNode: SceneNode = {
                id: `editor:light:${lightIndex}`,
                name: light.name,
                type: "Light",
                parent: -1,
                localTransform: new Float32Array(world),
                worldTransform: world,
                lightIndex
            };
            (sceneNode as any).hidden = hidden;
            (sceneNode as any).visible = !hidden;
            (sceneNode as any).editorSpacePreserved = false;
            outputNodes.push(sceneNode);
        }
    } else {
        outputMeshes = state.meshes.map(record => record.mesh);
        if (state.cameras.length > 0 || state.lights.length > 0) {
            const nodes: SceneNode[] = [];
            for (let meshIndex = 0; meshIndex < state.meshes.length; meshIndex++) {
                const source = state.meshes[meshIndex];
                const identity = identityMat4();
                const sceneNode: SceneNode = {
                    id: `editor:${source.objectIndex}`,
                    name: source.name,
                    type: "Mesh",
                    parent: -1,
                    localTransform: identity,
                    worldTransform: new Float32Array(identity),
                    meshIndex,
                    meshWorldTransform: new Float32Array(identity)
                };
                (sceneNode as any).hidden = source.editorHidden;
                (sceneNode as any).visible = !source.editorHidden;
                (sceneNode as any).editorSpacePreserved = true;
                (sceneNode as any).sourceObjectIndex = source.objectIndex;
                nodes.push(sceneNode);
            }
            for (let cameraIndex = 0; cameraIndex < rig.cameras.length; cameraIndex++) {
                const camera = rig.cameras[cameraIndex] as any;
                const world = camera.worldTransform?.values instanceof Float32Array
                    ? Float32Array.from(camera.worldTransform.values)
                    : identityMat4();
                const editorCamera = state.cameras.find(item => item.name === camera.name);
                const hidden = editorCamera?.editorHidden ?? false;
                const sceneNode: SceneNode = {
                    id: `editor:camera:${cameraIndex}`,
                    name: camera.name,
                    type: "Camera",
                    parent: -1,
                    localTransform: new Float32Array(world),
                    worldTransform: world,
                    cameraIndex
                };
                (sceneNode as any).hidden = hidden;
                (sceneNode as any).visible = !hidden;
                nodes.push(sceneNode);
            }
            for (let lightIndex = 0; lightIndex < rig.lights.length; lightIndex++) {
                const light = rig.lights[lightIndex] as any;
                const world = light.worldTransform?.values instanceof Float32Array
                    ? Float32Array.from(light.worldTransform.values)
                    : identityMat4();
                const editorLight = state.lights.find(item => item.name === light.name);
                const hidden = editorLight?.editorHidden ?? false;
                const sceneNode: SceneNode = {
                    id: `editor:light:${lightIndex}`,
                    name: light.name,
                    type: "Light",
                    parent: -1,
                    localTransform: new Float32Array(world),
                    worldTransform: world,
                    lightIndex
                };
                (sceneNode as any).hidden = hidden;
                (sceneNode as any).visible = !hidden;
                nodes.push(sceneNode);
            }
            outputNodes = nodes;
        }
    }
    model.meshes = outputMeshes;
    if (rig.cameras.length > 0) model.cameras = rig.cameras;
    if (rig.lights.length > 0) model.lights = rig.lights;
    if (outputNodes !== undefined) model.nodes = outputNodes;

    for (const material of state.materialsList) {
        if (hasOwn(model.materials, material.name)) {
            state.duplicateMaterialNames.add(material.name);
        }
        setOwn(model.materials, material.name, material);
    }
    let faceCount = 0;
    let vertexCount = 0;
    for (const mesh of outputMeshes) {
        faceCount += mesh.faces.length;
        vertexCount += mesh.vertices.length / 4;
        for (const face of mesh.faces) {
            if (face.material !== undefined && !hasOwn(model.materials, face.material)) {
                state.missingMaterials.add(face.material);
                setOwn(model.materials, face.material, { name: face.material });
            }
        }
    }
    // 箱式映射：把 6 个面的材质名回填到材质库（含占位材质）
    for (const [meshName, info] of Object.entries(state.boxMaps)) {
        for (const sideName of info.materials) {
            const material: any = (model.materials as any)[sideName];
            if (!material) continue;
            if (!material.boxMap) {
                material.boxMap = {
                    enabled: true,
                    mappingType: "box",
                    sides: info.materials.slice(),
                    meshes: [meshName],
                    sideNames: ["front", "back", "left", "right", "top", "bottom"],
                    options: {
                        mappingType: "box",
                        sideNames: ["front", "back", "left", "right", "top", "bottom"],
                        materials: info.materials.slice()
                    }
                };
            } else {
                if (!material.boxMap.meshes.includes(meshName)) material.boxMap.meshes.push(meshName);
                for (const side of info.materials) {
                    if (!material.boxMap.sides.includes(side)) material.boxMap.sides.push(side);
                }
            }
            if (!state.materialFeatures.boxMappedMaterials.includes(sideName)) {
                state.materialFeatures.boxMappedMaterials.push(sideName);
            }
        }
    }
    // 将网格的 0x4170 映射信息附加到其面材质的 TextureMap.options（不覆盖材质自身的 UV 变换）
    for (const mesh of outputMeshes) {
        const mapping = (mesh as any).textureMapping as MeshMappingInfo | undefined;
        if (!mapping) continue;
        const materialNames = new Set<string>();
        for (const face of mesh.faces) {
            if (face.material) materialNames.add(face.material);
        }
        for (const materialName of materialNames) {
            const material: any = (model.materials as any)[materialName];
            if (!material) continue;
            material.textureMapping = mapping;
            for (const map of material.textures ?? []) {
                if (!map.options) map.options = {};
                (map.options as any).mappingType = mapping.mapTypeName;
                (map.options as any).mappingTypeId = mapping.mapType;
                (map.options as any).mappingTiling = [...mapping.tiling];
                (map.options as any).mappingScale = mapping.scale;
                (map.options as any).mappingPosition = [...mapping.position];
            }
        }
    }

    const warnings: string[] = [];
    const limitations: string[] = [];
    let keyframerPolicy = "not present";
    let localMatricesApplied = 0;
    let editorMatrixRecoveries: Record<string, any> | undefined;
    if (hasActiveKeyframer && finalizedKf && kfScene) {
        warnings.push(...finalizedKf.warnings);
        limitations.push(...finalizedKf.limitations);
        if (kfScene.unappliedLocalMatrixNames.length > 0) {
            warnings.push(
                `未匹配到 Keyframer 节点的网格，其 0x4160 矩阵仍未应用；已保留编辑器空间坐标：${kfScene.unappliedLocalMatrixNames.join(", ")}。`
            );
        }
        if (kfScene.singularMatrixNames.length > 0) {
            const message = `网格 ${kfScene.singularMatrixNames.join(", ")} 的 0x4160 矩阵为奇异矩阵；已通过 SVD 极分解恢复最近的正交基并应用（详见 metadata.editorMatrixRecoveries）。`;
            warnings.push(message);
            limitations.push(message);
        }
        if (Object.keys(kfScene.recoveredMatrices).length > 0) {
            editorMatrixRecoveries = kfScene.recoveredMatrices;
        }
        if (kfScene.morphSummary.length > 0) {
            for (const entry of kfScene.morphSummary) {
                if (!entry.meshIndex && entry.reason) {
                    warnings.push(
                        `节点 "${entry.name}" 的 Morph 轨道没有匹配到网格（${entry.reason}）；morph 权重仍保留在 propertyTracks/metadata 中。`
                    );
                    continue;
                }
                const morphTargets = entry.targets ?? [];
                if (entry.meshIndex && morphTargets.length === 0) {
                    warnings.push(
                        `节点 "${entry.name}" 的 Morph 轨道不包含目标对象名；未生成 morph 目标和权重通道（原始轨道 key 保留在 metadata 中）。`
                    );
                }
                for (const target of morphTargets) {
                    if (!target.resolved) {
                        warnings.push(
                            `节点 "${entry.name}" 上的 Morph 目标 "${target.name}" 无法解析到匹配的编辑器几何体（${target.reason ?? "未知原因"}）；其权重仍可通过 propertyTracks["morphWeight:${target.name}"] 获取。`
                        );
                    }
                }
            }
        }
        localMatricesApplied = kfScene.localMatricesApplied;
        keyframerPolicy = `applied (0xB000): ${state.keyframer.nodes.length} keyframer node(s), ${kfScene.matchedCount} mesh placement(s)` +
            (finalizedKf.clip ? ", 1 animation clip (KF)" : ", no animation tracks") +
            `, ${rig.cameras.length} camera(s), ${rig.lights.length} light(s)`;
        if (finalizedKf.clip) {
            model.animationClips = { KF: finalizedKf.clip };
        }
    } else {
        if (state.localMatricesPreserved > 0) {
            const message = "0x4160 编辑器矩阵已记录在 metadata.editorMatrices 中，但未应用到顶点；已保留源编辑器空间坐标。";
            warnings.push(message);
            limitations.push(message);
        }
        if (state.hasKeyframer) {
            const message = "存在 Keyframer (0xB000)，但未应用 Keyframer 节点放置与动画；输出使用编辑器空间顶点坐标。";
            warnings.push(message);
            limitations.push(message);
        } else {
            if (state.cameras.length > 0 || state.lights.length > 0) {
                keyframerPolicy = `not present; ${state.cameras.length} camera(s) and ${state.lights.length} light(s) placed from editor chunks`;
            } else {
                keyframerPolicy = "not present";
            }
        }
        if (state.hasKeyframer) {
            keyframerPolicy = "present (0xB000); node placement/animation not applied";
        }
    }

    const keyframerAnimationMetadata: Record<string, any> | null = finalizedKf?.clip
        ? (() => {
            const clip = finalizedKf.clip;
            const animation: Record<string, any> = {
                clipName: clip.name,
                duration: clip.duration,
                durationFrames: finalizedKf.durationFrames,
                nodeTrackCount: clip.nodeTracks?.length ?? 0,
                nodeKeyframeCount: undefined as any,
                propertyTrackCount: clip.propertyTracks?.length ?? 0,
                morphWeightTrackCount: clip.morphWeightTracks?.length ?? 0
            };
            // 读取计数与读取 nodeKeyframes 保持一致语义，但不在解析阶段提前生成关键帧。
            defineLazyProperty(animation, "nodeKeyframeCount", () => clip.nodeKeyframes?.length ?? 0);
            return animation;
        })()
        : null;

    const keyframerMetadata = hasActiveKeyframer && finalizedKf && kfScene
        ? {
            applied: true,
            revision: state.keyframer.revision ?? null,
            name: state.keyframer.name || null,
            lengthFrames: state.keyframer.frames ?? null,
            fps: finalizedKf.fps,
            fpsSource,
            segment: state.keyframer.segment ?? null,
            currentFrame: state.keyframer.currentFrame ?? null,
            staticFrame: finalizedKf.staticFrame,
            nodeCount: state.keyframer.nodes.length,
            meshNodeCount: kfScene.matchedCount,
            matchedMeshCount: kfScene.matchedCount,
            unmatchedMeshNames: kfScene.unmatchedMeshNames,
            duplicateNodeNames: finalizedKf.duplicateNodeNames,
            duplicateNodeIds: finalizedKf.duplicateNodeIds,
            missingParentIds: finalizedKf.missingParentIds,
            cyclicNodeIds: finalizedKf.cyclicNodeIds,
            hiddenNodes: finalizedKf.hiddenNodes,
            rotationInterpolation: "cumulative axis-angle quaternions (lib3ds clockwise sign) + shortest-arc slerp; non-zero rotational TCB/smooth/ease/repeat flags switch to lib3ds squad resampling with analytic descriptors",
            translationScaleInterpolation: "lib3ds TCB Hermite tangents mapped to CUBICSPLINE; ease/repeat flags use dense LINEAR resampling with analytic descriptors; lock/unlink axes hold values",
            trackFlags: "low two bits: repeat/loop + smooth; bits 3..5 lock X/Y/Z (hold staticFrame value); bits 8..10 unlink X/Y/Z (hold first-key/rest value); see decodeKfTrackFlags",
            morph: {
                nodes: kfScene.morphSummary,
                weightTrackCount: finalizedKf.clip?.morphWeightTracks?.length ?? 0,
                unresolvedTargets: kfScene.morphSummary.flatMap((entry: any) =>
                    (entry.targets ?? []).filter((target: any) => !target.resolved).map((target: any) => ({
                        node: entry.name,
                        target: target.name,
                        reason: target.reason ?? "未知原因"
                    }))
                )
            },
            animation: keyframerAnimationMetadata,
            nodes: nodeMetadata ?? []
        }
        : undefined;

    const cameraLightMetadata = (rig.cameras.length > 0 || rig.lights.length > 0)
        ? {
            cameraCount: rig.cameras.length,
            lightCount: rig.lights.length,
            cameras: rig.cameraSummaries,
            lights: rig.lightSummaries,
            synthesizedCameraNames: rig.synthesizedCameraNames,
            synthesizedLightNames: rig.synthesizedLightNames,
            policy: "editor 0x4700 camera / 0x4600 light parsed into Model.cameras/Model.lights; when keyframer nodes match by name, staticFrame values from POS/COL/FOV/ROLL/HOT/FALL tracks and target nodes override editor rest values; look-at matrices use Z-up world with local -Z forward and bank/roll around line of sight; focalLength = 2400 / fovDegrees (0 lens -> 45 deg)"
        }
        : {};

    const metadata: Record<string, any> = {
        upAxis: outputUpAxis,
        sourceUpAxis: "Z",
        axisConversionApplied: axisConvert,
        ...(axisConvert ? { axisConversionMatrix: Array.from(buildCoordinateTransform(unitScale, true).G) } : {}),
        unitScale,
        unitScaleApplied: unitScale !== 1,
        fps,
        fpsSource,
        hasEditorData: editorFound,
        hasKeyframer: state.hasKeyframer,
        keyframerApplied: hasActiveKeyframer,
        keyframerPolicy,
        ...(keyframerMetadata ? { keyframer: keyframerMetadata } : {}),
        objectCount: state.namedObjectCount,
        namedObjectCount: state.namedObjectCount,
        meshCount: outputMeshes.length,
        sourceMeshCount: state.meshes.length,
        sourceMaterialCount: state.materialsList.length,
        materialCount: Object.keys(model.materials).length,
        faceCount,
        vertexCount,
        ...cameraLightMetadata,
        unknownChunkCount: state.unknownChunkCount,
        unknownChunkIds: [...state.unknownChunkIds]
            .sort((a, b) => a - b)
            .map(id => hexId(id)),
        uvMismatches: state.uvMismatches,
        uvMismatchOverflow: state.uvMismatchOverflow,
        localMatricesApplied,
        localMatricesPreserved: state.localMatricesPreserved,
        identityMatricesSkipped: state.identityMatricesSkipped,
        editorMatrices: state.editorMatrices,
        ...(editorMatrixRecoveries ? { editorMatrixRecoveries } : {}),
        meshMappings: state.mappingInfos,
        boxMaps: state.boxMaps,
        meshVertexFlags: state.vertexFlags,
        materialFeatures: state.materialFeatures,
        smoothingGroupEncoding: "raw 32-bit bitmask from 0x4150",
        textureCoordinatePolicy: "vertex-indexed 0x4140; omitted when count differs from vertex count",
        colorChunkPolicy: "0x0010/0x0011/0x0012/0x0013 accepted as RGB; linear vs gamma flag is not applied",
        materialFallbackPolicy: "materials referenced by faces but absent from library become name-only placeholders",
        missingMaterials: [...state.missingMaterials].sort(),
        duplicateMaterialNames: [...state.duplicateMaterialNames].sort(),
        editorColorIndices: state.editorColorIndices,
        editorColorPaletteNote: "0x4165 stores an editor palette index; the palette itself is not embedded in .3ds",
        normals: "not present in 3DS; no normals generated",
        windingPreserved: true,
        matrixPolicy: hasActiveKeyframer
            ? "keyframer placement: editor vertices are converted to node space by inverse(0x4160) * T(-pivot), then the static node world matrix is baked into the mesh; SceneNode.meshWorldTransform records the baked node world matrix; meshes without a keyframer node keep editor-space coordinates; singular 0x4160 matrices use the nearest orthogonal recovery recorded in metadata.editorMatrixRecoveries; localMatricesApplied counts unique source 0x4160 matrices applied through keyframer nodes"
            : "0x4160 editor/local matrices (X/Y/Z axes + origin) are recorded as row-vector 4×4 arrays in metadata.editorMatrices, keyed by object name, and are NOT baked into vertices; source editor-space coordinates and winding are preserved; localMatricesApplied is always 0; near-identity matrices are counted in identityMatricesSkipped but preserved in metadata",
        ...(state.masterScale !== undefined ? { masterScale: state.masterScale } : {}),
        ...(state.meshVersion !== undefined ? { meshVersion: state.meshVersion } : {}),
        ...(state.editorAmbient
            ? { editorAmbient: [state.editorAmbient[0], state.editorAmbient[1], state.editorAmbient[2]] }
            : {}),
        hiddenObjectNames: [
            ...state.meshes.filter(record => record.editorHidden).map(record => record.name),
            ...state.lights.filter(record => record.editorHidden).map(record => record.name),
            ...state.cameras.filter(record => record.editorHidden).map(record => record.name)
        ],
        materialExtensions: "two-sided/decal/additive/wire/wireframeSize/faceMap/phongSoft/wireframeAbsolute/shadingMode/shininessStrength/transparencyFalloff/reflectionBlur/selfIlluminated/inTranc/bumpPercent/autoReflection stored on Material when present; masks on map.mask + map.options.mask; boxMap on mesh.boxMap + Material.boxMap; SXP procedural data in material.sxp + map.sxp (raw bytes preserved)",
        faceFlagsPolicy: "0x4120 face flags stored as face.flags (raw 16-bit) and face.edgeVisibility (low 3 bits); winding is not changed",
        warnings,
        limitations
    };
    if (version !== undefined) metadata.version = version;
    if (trailingBytes > 0) metadata.trailingBytes = trailingBytes;
    metadata.texturePolicy = "external URI bytes -> TextureMap.externalContent + resolvedUri (file preserved); data: URIs -> TextureMap.embeddedContent; parse() resolves synchronously via resources/resolveResource, load() prefetches asynchronously via resources/resolveResource/resourceLoader/fetch; missing textures preserve file and record warnings/limitations";
    model.metadata = metadata;
    model.format = "3ds";

    const ct = buildCoordinateTransform(unitScale, axisConvert);
    applyCoordinateTransform(model, metadata, ct);
    return model;
}

interface TextureCandidate {
    /**
     * 原始候选 URI。
     */
    uri: string;
    /**
     * 相对 baseUrl 解析后的 URI。
     */
    resolvedUri: string;
}

interface TextureAssetRef {
    /**
     * 去重 key（小写路径或完整 data URI）。
     */
    key: string;
    /**
     * 规范化后的贴图文件名。
     */
    file: string;
    /**
     * 原始贴图字符串。
     */
    originalFile: string;
    /**
     * 是否为 data URI。
     */
    isData: boolean;
    /**
     * 候选 URI 列表。
     */
    candidates: TextureCandidate[];
    /**
     * 共享该资源的贴图对象。
     */
    maps: TextureMap[];
    /**
     * 使用位置列表（material.slot）。
     */
    usages: string[];
}

interface TextureApplyResult {
    /**
     * 对应纹理资源引用。
     */
    ref: TextureAssetRef;
    /**
     * 加载状态：loaded、missing 或 error。
     */
    status: "loaded" | "missing" | "error";
    /**
     * 内容来源：embedded 或 external。
     */
    source?: "embedded" | "external";
    /**
     * 解析后的 URI。
     */
    resolvedUri?: string;
    /**
     * 字节长度。
     */
    byteLength?: number;
    /**
     * 失败原因（如有）。
     */
    error?: string;
}

/**
 * 规范化 3DS 贴图路径：去空白与引号、反斜杠转斜杠、去除前导 ./ 与重复斜杠；data URI 与 URL 保持原样。
 * @param raw 原始贴图路径字符串。
 * @returns 规范化后的 file、originalFile 与是否发生变化。
 */
function normalize3dsTexturePath(raw: string): {
    /** 规范化后的贴图文件名。 */
    file: string;
    /** 原始输入字符串。 */
    originalFile: string;
    /** 规范化是否改变了字符串。 */
    changed: boolean;
} {
    const trimmed = raw.trim();
    if (isDataUri(trimmed)) {
        return { file: trimmed, originalFile: raw, changed: trimmed !== raw };
    }
    let file = trimmed;
    if (
        (file.startsWith('"') && file.endsWith('"')) ||
        (file.startsWith("'") && file.endsWith("'"))
    ) {
        file = file.slice(1, -1).trim();
    }
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(file) || file.startsWith("//")) {
        return { file, originalFile: raw, changed: file !== raw };
    }
    file = file.replace(/\\/g, "/");
    while (file.startsWith("./")) file = file.slice(2);
    file = file.replace(/\/{2,}/g, "/");
    return { file, originalFile: raw, changed: file !== raw };
}

/**
 * 为贴图文件路径生成候选 URI 与解析后的 URL（Windows 盘符路径额外尝试 basename 与去盘符路径）。
 * @param file 规范化后的贴图文件路径。
 * @param baseUrl 主文件或 baseUrl，用于解析相对路径。
 * @returns 去重后的候选列表；data URI 返回空数组。
 */
function buildTextureCandidates(file: string, baseUrl: string | undefined): TextureCandidate[] {
    if (isDataUri(file)) return [];
    const uris: string[] = [];
    const baseName = basenameFromPath(file);
    if (/^[A-Za-z]:\//.test(file)) {
        if (baseName) uris.push(baseName);
        uris.push(file.slice(2));
    } else {
        uris.push(file);
    }
    const seen = new Set<string>();
    const candidates: TextureCandidate[] = [];
    for (const uri of uris) {
        if (!uri || seen.has(uri)) continue;
        seen.add(uri);
        candidates.push({ uri, resolvedUri: resolveResourceUrl(baseUrl, uri) });
    }
    return candidates;
}

/**
 * 收集模型材质贴图中的所有唯一纹理资源，规范化文件名并按小写 key（data URI 按全文）去重。
 * @param model 已解析的模型。
 * @returns 纹理资源引用数组。
 */
function collectTextureAssets(model: Model): TextureAssetRef[] {
    const refsByKey = new Map<string, TextureAssetRef>();
    const refs: TextureAssetRef[] = [];
    const seenMaps = new Set<TextureMap>();
    const slots: string[] = [
        "diffuseMap",
        "diffuseMap2",
        "specularMap",
        "alphaMap",
        "reflectionMap",
        "bumpMap",
        "specularExponentMap",
        "emissiveMap"
    ];
    const register =
        /**
         * 把一个贴图登记到所属纹理资源（去重、规范化并记录使用位置）。
         * @param materialName 材质名。
         * @param slot 材质槽位名。
         * @param map 贴图对象，可缺省。
         * @returns 无返回值。
         */
        (materialName: string, slot: string, map: TextureMap | undefined): void => {
        if (!map || seenMaps.has(map)) return;
        if (typeof map.file !== "string" || map.file.trim().length === 0) return;
        seenMaps.add(map);
        const normalized = normalize3dsTexturePath(map.file);
        map.file = normalized.file;
        (map as any).originalFile = normalized.originalFile;
        const data = isDataUri(normalized.file);
        const key = data ? `data:${normalized.file}` : normalized.file.toLowerCase();
        let ref = refsByKey.get(key);
        if (!ref) {
            ref = {
                key,
                file: normalized.file,
                originalFile: normalized.originalFile,
                isData: data,
                candidates: [],
                maps: [],
                usages: []
            };
            refsByKey.set(key, ref);
            refs.push(ref);
        }
        ref.maps.push(map);
        ref.usages.push(`${materialName}.${slot}`);
    };
    for (const material of Object.values(model.materials)) {
        for (const map of material.textures ?? []) {
            const slot = slots.find(candidate => (material as any)[candidate] === map) ??
                map.textureType ?? "texture";
            register(material.name, String(slot), map);
        }
        for (const slot of slots) {
            register(material.name, String(slot), (material as any)[slot] as TextureMap | undefined);
        }
    }
    return refs;
}

/**
 * 生成资源查找用的规范化 key：斜杠统一、去前导 ./ 与 /、去查询与片段、转小写。
 * @param key 原始资源 key。
 * @returns 规范化后的查找 key。
 */
function normalizedResourceKey(key: string): string {
    return key
        .replace(/\\/g, "/")
        .replace(/^\.\//, "")
        .replace(/^\/+/, "")
        .split(/[?#]/)[0]
        .toLowerCase();
}

/**
 * 在内存资源表中以大小写不敏感方式查找贴图：先精确规范化 key，再唯一后缀匹配，最后唯一 basename 匹配。
 * @param resources options.resources 映射。
 * @param candidate 贴图候选（原始 URI 与解析后 URI）。
 * @returns 匹配到的资源数据；未找到为 undefined。
 */
function findResourceCaseInsensitive(
    resources: Record<string, ModelResourceData> | undefined,
    candidate: TextureCandidate
): ModelResourceData | undefined {
    if (!resources) return undefined;
    const entries = Object.keys(resources).map(key => ({
        key,
        norm: normalizedResourceKey(key)
    }));
    for (const variant of [candidate.uri, candidate.resolvedUri]) {
        const norm = normalizedResourceKey(variant);
        const exact = entries.find(entry => entry.norm === norm);
        if (exact) return resources[exact.key];
        const suffixMatches = entries.filter(
            entry => norm.endsWith(`/${entry.norm}`) || entry.norm.endsWith(`/${norm}`)
        );
        if (suffixMatches.length === 1) return resources[suffixMatches[0].key];
        const baseName = basenameFromPath(variant).toLowerCase();
        const baseMatches = entries.filter(
            entry => entry.norm === baseName || entry.norm.endsWith(`/${baseName}`)
        );
        if (baseMatches.length === 1) return resources[baseMatches[0].key];
    }
    return undefined;
}

/**
 * 把解析得到的贴图字节写入该资源的所有贴图（内嵌写 embeddedContent，外部写 externalContent 与 resolvedUri）。
 * @param ref 纹理资源引用。
 * @param bytes 贴图字节。
 * @param source 内容来源：embedded 或 external。
 * @param [resolvedUri] 外部资源的解析后 URI，可缺省。
 * @returns 无返回值。
 */
function assignTextureBytes(
    ref: TextureAssetRef,
    bytes: Uint8Array,
    source: "embedded" | "external",
    resolvedUri?: string
): void {
    for (const map of ref.maps) {
        if (source === "embedded") {
            map.embeddedContent = bytes;
        } else {
            (map as any).externalContent = bytes;
            if (resolvedUri !== undefined) (map as any).resolvedUri = resolvedUri;
        }
        (map as any).contentSource = source;
    }
}

/**
 * 判断错误或信号是否表示取消（signal 已中止或错误为 AbortError）。
 * @param error 捕获到的错误，可缺省。
 * @param signal 取消信号，可缺省。
 * @returns 表示取消时返回 true。
 */
function isAbortFailure(error: unknown, signal: AbortSignal | undefined): boolean {
    return signal?.aborted === true || (error instanceof Error && error.name === "AbortError");
}

/**
 * 若已取消则抛出 signal.reason（或原始错误）；AbortError 直接重抛，否则不处理。
 * @param error 捕获到的错误。
 * @param signal 取消信号，可缺省。
 * @returns 无返回值；需要时抛出取消错误。
 */
function rethrowIfAbort(error: unknown, signal: AbortSignal | undefined): void {
    if (signal?.aborted) {
        if (signal.reason !== undefined) throw signal.reason;
        throw error;
    }
    if (error instanceof Error && error.name === "AbortError") throw error;
}

/**
 * 同步解析单个纹理资源：data URI 解码、内存资源、lookupResourceSync；失败时保留路径并返回状态结果。
 * @param ref 纹理资源引用。
 * @param options 加载选项。
 * @param baseUrl 贴图解析基准 URL，可缺省。
 * @returns 加载结果（状态、来源、URI、字节数与错误）。
 */
function resolveTextureSync(
    ref: TextureAssetRef,
    options: ModelLoadOptions,
    baseUrl: string | undefined
): TextureApplyResult {
    throwIfAborted(options.signal);
    if (ref.isData) {
        try {
            const decoded = decodeDataUri(ref.file);
            assignTextureBytes(ref, decoded.data, "embedded");
            return {
                ref,
                status: "loaded",
                source: "embedded",
                byteLength: decoded.data.byteLength
            };
        } catch (error) {
            rethrowIfAbort(error, options.signal);
            return { ref, status: "error", error: describeError(error) };
        }
    }
    ref.candidates = buildTextureCandidates(ref.file, baseUrl);
    let lastError: string | undefined;
    for (const candidate of ref.candidates) {
        throwIfAborted(options.signal);
        let data: ModelResourceData | undefined;
        const memory = findResourceCaseInsensitive(options.resources, candidate);
        if (memory !== undefined) {
            data = memory;
        } else {
            try {
                data = lookupResourceSync(candidate.uri, options, baseUrl, true);
            } catch (error) {
                rethrowIfAbort(error, options.signal);
                lastError = describeError(error);
            }
        }
        if (data === undefined) continue;
        try {
            const bytes = resourceToBytes(data);
            assignTextureBytes(ref, bytes, "external", candidate.resolvedUri);
            return {
                ref,
                status: "loaded",
                source: "external",
                resolvedUri: candidate.resolvedUri,
                byteLength: bytes.byteLength
            };
        } catch (error) {
            rethrowIfAbort(error, options.signal);
            lastError = describeError(error);
        }
    }
    return {
        ref,
        status: lastError ? "error" : "missing",
        error: lastError,
        resolvedUri: ref.candidates[0]?.resolvedUri
    };
}

/**
 * 异步解析单个纹理资源：data URI 解码、内存资源、lookupResource；支持 signal 取消。
 * @param ref 纹理资源引用。
 * @param options 加载选项。
 * @param baseUrl 贴图解析基准 URL，可缺省。
 * @returns Promise 形式的加载结果。
 */
async function resolveTextureAsync(
    ref: TextureAssetRef,
    options: ModelLoadOptions,
    baseUrl: string | undefined
): Promise<TextureApplyResult> {
    throwIfAborted(options.signal);
    if (ref.isData) {
        try {
            const decoded = decodeDataUri(ref.file);
            assignTextureBytes(ref, decoded.data, "embedded");
            return {
                ref,
                status: "loaded",
                source: "embedded",
                byteLength: decoded.data.byteLength
            };
        } catch (error) {
            rethrowIfAbort(error, options.signal);
            return { ref, status: "error", error: describeError(error) };
        }
    }
    ref.candidates = buildTextureCandidates(ref.file, baseUrl);
    let lastError: string | undefined;
    for (const candidate of ref.candidates) {
        throwIfAborted(options.signal);
        let data: ModelResourceData | undefined;
        const memory = findResourceCaseInsensitive(options.resources, candidate);
        if (memory !== undefined) {
            data = memory;
        } else {
            try {
                data = await lookupResource(candidate.uri, options, baseUrl, true);
            } catch (error) {
                rethrowIfAbort(error, options.signal);
                lastError = describeError(error);
            }
            throwIfAborted(options.signal);
        }
        if (data === undefined) continue;
        try {
            const bytes = resourceToBytes(data);
            assignTextureBytes(ref, bytes, "external", candidate.resolvedUri);
            return {
                ref,
                status: "loaded",
                source: "external",
                resolvedUri: candidate.resolvedUri,
                byteLength: bytes.byteLength
            };
        } catch (error) {
            rethrowIfAbort(error, options.signal);
            lastError = describeError(error);
        }
    }
    return {
        ref,
        status: lastError ? "error" : "missing",
        error: lastError,
        resolvedUri: ref.candidates[0]?.resolvedUri
    };
}

/**
 * 汇总纹理加载结果：写入 metadata.textures 与计数，并把加载失败/缺失记录为 warning 与 limitation。
 * @param model 模型（写入 metadata）。
 * @param refs 全部纹理资源引用。
 * @param results 各资源的加载结果。
 * @param mode 调用模式（parse 或 load），用于生成提示文案。
 * @returns 无返回值。
 */
function finalizeTextureResults(
    model: Model,
    refs: TextureAssetRef[],
    results: TextureApplyResult[],
    mode: "parse" | "load"
): void {
    const metadata = model.metadata ?? (model.metadata = {});
    const warnings: string[] = Array.isArray(metadata.warnings) ? metadata.warnings : [];
    const limitations: string[] = Array.isArray(metadata.limitations) ? metadata.limitations : [];
    metadata.warnings = warnings;
    metadata.limitations = limitations;
    const summaries: Array<Record<string, any>> = [];
    let loadedCount = 0;
    let mapCount = 0;
    for (const ref of refs) mapCount += ref.maps.length;
    for (const result of results) {
        const ref = result.ref;
        if (result.status === "loaded") {
            loadedCount++;
            summaries.push({
                file: ref.isData ? `${ref.file.slice(0, 80)}${ref.file.length > 80 ? "…" : ""}` : ref.file,
                normalizedFile: ref.isData ? null : ref.file.toLowerCase(),
                originalFile: ref.originalFile,
                isDataUri: ref.isData,
                status: "loaded",
                source: result.source,
                ...(result.resolvedUri !== undefined ? { resolvedUri: result.resolvedUri } : {}),
                byteLength: result.byteLength,
                usages: ref.usages
            });
            continue;
        }
        let message: string;
        if (ref.isData) {
            message = `贴图 data URI（${ref.file.slice(0, 60)}${ref.file.length > 60 ? "…" : ""}）无法在 ${mode}() 期间解码：${result.error ?? "无效的 data URI"}。`;
        } else if (mode === "parse") {
            message = result.error
                ? `贴图 "${ref.file}" 无法在 parse() 期间加载：${result.error}。已保留文件路径；请提供 options.resources / options.resolveResource，或改用 load()。`
                : `贴图 "${ref.file}" 在 parse() 期间未找到：请提供 options.resources / options.resolveResource，或改用 load()。已保留文件路径。`;
        } else {
            message = `贴图 "${ref.file}" 无法在 load() 期间加载：${result.error ?? "未找到资源"}。已保留文件路径。`;
        }
        warnings.push(message);
        limitations.push(message);
        summaries.push({
            file: ref.isData ? `${ref.file.slice(0, 80)}${ref.file.length > 80 ? "…" : ""}` : ref.file,
            normalizedFile: ref.isData ? null : ref.file.toLowerCase(),
            originalFile: ref.originalFile,
            isDataUri: ref.isData,
            status: result.status,
            error: result.error ?? "未找到",
            ...(result.resolvedUri !== undefined ? { resolvedUri: result.resolvedUri } : {}),
            usages: ref.usages
        });
    }
    metadata.textureCount = mapCount;
    metadata.textureAssetCount = refs.length;
    metadata.loadedTextureCount = loadedCount;
    metadata.unloadedTextureCount = refs.length - loadedCount;
    metadata.textures = summaries;
}

/**
 * 同步收集并解析模型全部贴图资源，然后写入 metadata。
 * @param model 模型。
 * @param options 加载选项。
 * @param [baseUrl] 贴图解析基准 URL，可缺省（回退 options.baseUrl）。
 * @returns 无返回值。
 */
function applyTexturesSync(model: Model, options: ModelLoadOptions, baseUrl?: string): void {
    const refs = collectTextureAssets(model);
    const effectiveBase = baseUrl ?? options.baseUrl;
    const results = refs.map(ref => resolveTextureSync(ref, options, effectiveBase));
    finalizeTextureResults(model, refs, results, "parse");
}

/**
 * 异步并发解析模型全部贴图资源，全部完成后写入 metadata，并检查取消状态。
 * @param model 模型。
 * @param options 加载选项。
 * @param baseUrl 贴图解析基准 URL。
 * @returns Promise，在全部贴图处理完成后兑现。
 */
async function applyTexturesAsync(
    model: Model,
    options: ModelLoadOptions,
    baseUrl: string | undefined
): Promise<void> {
    const refs = collectTextureAssets(model);
    if (refs.length === 0) {
        finalizeTextureResults(model, refs, [], "load");
        return;
    }
    const results = await Promise.all(refs.map(ref => resolveTextureAsync(ref, options, baseUrl)));
    throwIfAborted(options.signal);
    finalizeTextureResults(model, refs, results, "load");
}

/**
 * 若 signal 已中止则抛出其 reason；没有 reason 时抛出 AbortError。
 * @param signal 取消信号，可缺省。
 * @returns 无返回值；已中止时抛出错误。
 */
function throwIfAborted(signal: AbortSignal | undefined): void {
    if (!signal?.aborted) return;
    if (signal.reason !== undefined) throw signal.reason;
    throw new DOMException("操作已中止。", "AbortError");
}

export class ThreeDSLoader {
    /**
     * 同步解析 3DS 二进制内容（支持带非零 byteOffset 的 ArrayBufferView），并使用 resources/resolveResource 同步解析贴图。
     * @param content 3DS 二进制内容。
     * @param [options] 加载选项（name 可覆盖模型名称）。
     * @returns 解析得到的 Model。
     */
    public parse(content: string | ArrayBuffer | ArrayBufferView, options: ThreeDSLoadOptions = {}): Model {
        if (typeof content === "string") {
            throw new TypeError("ThreeDSLoader.parse: 3DS 是二进制 chunk 格式，content 必须是 ArrayBuffer 或 ArrayBufferView，不支持文本字符串。");
        }
        if (!(content instanceof ArrayBuffer) && !ArrayBuffer.isView(content)) {
            throw new TypeError("ThreeDSLoader.parse: content 必须是 ArrayBuffer 或 ArrayBufferView。");
        }
        try {
            const model = parse3dsCore(toUint8Array(content), options);
            applyTexturesSync(model, options);
            return model;
        } catch (error) {
            if (options.signal?.aborted && options.signal.reason !== undefined) throw options.signal.reason;
            if (error instanceof Error && error.name === "AbortError") throw error;
            if (error instanceof Error && error.message.startsWith("ThreeDSLoader:")) throw error;
            fail("解析", describeError(error));
        }
    }

    /**
     * 通过通用资源解析器读取并解析 3DS 文件，再异步预取外部贴图。
     * @param url 主文件 URL 或路径。
     * @param [options] 加载选项（name、baseUrl、signal、fetch、resources、resourceLoader 等）。
     * @returns Promise，兑现为解析后的 Model。
     */
    public async load(url: string, options: ThreeDSLoadOptions = {}): Promise<Model> {
        throwIfAborted(options.signal);
        let resource: ModelResourceData;
        try {
            resource = await requireResource(url, options, options.baseUrl, true);
        } catch (error) {
            throwIfAborted(options.signal);
            throw error;
        }
        throwIfAborted(options.signal);
        const bytes = resourceToBytes(resource);
        const fileName = basenameFromPath(url);
        const baseName = fileName.replace(/\.[^./]+$/, "") || "3DSModel";
        const effectiveBaseUrl = options.baseUrl ?? url;
        const textureBaseUrl = resolveResourceUrl(options.baseUrl, url) || effectiveBaseUrl;
        const model = parse3dsCore(bytes, {
            ...options,
            name: options.name ?? baseName,
            baseUrl: effectiveBaseUrl
        });
        const textureOptions: ModelLoadOptions = { ...options, baseUrl: textureBaseUrl };
        await applyTexturesAsync(model, textureOptions, textureBaseUrl);
        throwIfAborted(options.signal);
        if (model.metadata) {
            model.metadata.sourceUrl = url;
            model.metadata.baseUrl = effectiveBaseUrl;
            model.metadata.textureBaseUrl = textureBaseUrl;
        }
        return model;
    }
}
