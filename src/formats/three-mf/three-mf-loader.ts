/**
 * 3MF（3D Manufacturing Format）加载器。
 *
 * 支持：
 * - OPC/ZIP 包：优先解析 `_rels/.rels` 的 3D Model 关系，回退 `3D/3dmodel.model`（大小写不敏感）。
 * - Core 三角网格、嵌套 components、多个 build item，以及 Production Extension 的 `p:path` / UUID / Alternatives
 *   （按 modelresolution/options 自动选择替代表示并保留全部 alternatives 元数据）。
 * - Core 1.3 Triangle Sets（t:trianglesets / triangle / ref / refrange）。
 * - 行向量 4×3 仿射变换（平移在最后三个值），逐 build item 烘焙并输出独立网格。
 * - basematerials 与 Materials Extension：colorgroup、compositematerials、multiproperties（内置 PNG/JPEG
 *   解码 + tilestyle/filter 采样 + 逐像素 mix/multiply 线性 RGB/alpha 混合并生成合成 PNG 纹理）、
 *   texture2d / texture2dgroup 及 display properties（含结构化 Material.pbr 与 metadata）。
 * - Beam Lattice Extension（含 Balls）：自适应弦高细分、封闭无重叠 butt/hemisphere/sphere 端盖、
 *   clippingmode=inside/outside 的逐图元 BSP CSG 裁剪（切面继承 clippingmesh 属性）、
 *   representationmesh 替代网格替换（同时随 build item / component 变换烘焙）。
 * - Slice Extension：解析 slicestack / slice / polygon / segment / sliceref（支持外部 slice model part），
 *   按 Positive fill rule 生成填充三角面（earcut/arrangement 处理孔洞/多环/自交/重叠）、轮廓线、
 *   segment p1/p2 渐变绑定（lineProperties/segmentMaterials/角颜色）和完整切片元数据。
 * - Secure Content Extension：Key Store 解析、%3McF Cipher File、AES-GCM/CBC 内容解密、RSA-OAEP/PKCS#1
 *   /AES-KW/直接 CEK 的 KEK 解包、加密 model part 与纹理解密及明确错误；同时支持 ZIP 层加密条目。
 * - 校验模型根元素 `requiredextensions`：允许已声明且已实现的 Core / Production / Materials /
 *   BeamLattice / BeamLattice Balls / Slice / Production Alternatives / Secure Content / Triangle Sets
 *   命名空间；其余扩展按规范 MUST NOT process 立即抛错。
 * - 保留源坐标、源单位（仅元数据）和源三角绕序；3MF 无法线，因此不生成不可靠的顶点法线。
 */
import { Vector3 } from "@jyostudio/math";
import type { ModelResourceData } from "../../core/load-options.js";
import { GeometryType, type Face, type Material, type Mesh, type Model, type TextureMap } from "../../core/model.js";
import { decodeText, toUint8Array } from "../../utils/binary.js";
import {
    cloneMesh,
    createEmptyMesh,
    createEmptyModel,
    createIndexedTriangleMesh,
    transformMeshInPlace
} from "../../utils/geometry.js";
import {
    basenameFromPath,
    decodeDataUri,
    isDataUri,
    lookupResourceSync,
    requireResource,
    resolveResourceUrl,
    resourceToBytes
} from "../../utils/resource.js";
import { IDENTITY_MAT4, isIdentityMat4, multiplyMat4 } from "../../utils/transform.js";
import {
    findXmlChild,
    findXmlChildren,
    getXmlAttributeByLocalName,
    getXmlText,
    parseXml,
    type XmlElement
} from "../../utils/xml.js";
import { normalizeZipPath, resolveOpcTarget } from "../../utils/zip.js";
import {
    SECURE_CONTENT_NAMESPACE,
    SecureContentManager,
    collectZipPasswords,
    type ThreeMFLoadOptions
} from "./three-mf-crypto.js";
import { csgOperate, triangulateCsgPolygons, type CsgTriangleInput } from "./three-mf-csg.js";
import {
    decodeImageData,
    encodePngRgba,
    sampleDecodedImage,
    type DecodedImage,
    type ImageTileStyle
} from "./three-mf-image.js";
import {
    triangulateSliceRings,
    type SliceFillRule,
    type SliceRing2D
} from "./three-mf-slice.js";
import { ThreeMFZipReader } from "./three-mf-zip.js";

/**
 * 3MF 结构 XML 不需要 text/content；通过公开重载之外的内部第二个参数启用 compact 解析。
 * 公开的 parseXml 仍只有一个参数，默认行为不变。
 */
const parseXmlCompact: (source: string, compact: boolean) => XmlElement = parseXml;

export type {
    ThreeMFKeyMaterial,
    ThreeMFKeyStoreConsumerInput,
    ThreeMFLoadOptions,
    ThreeMFSecureContentOptions,
    ThreeMFSecureKeyStore,
    SecureContentMetadata
} from "./three-mf-crypto.js";
export {
    SECURE_CONTENT_NAMESPACE,
    bytesToBase64
} from "./three-mf-crypto.js";
export {
    decodeImageData,
    decodePng,
    encodePngRgba,
    sampleDecodedImage,
    type DecodedImage,
    type ImageSampleOptions,
    type RgbaSample
} from "./three-mf-image.js";
export {
    triangulateSliceRings,
    type SliceFillResult,
    type SliceFillRule,
    type SliceFillTriangle,
    type SliceRing2D
} from "./three-mf-slice.js";
export { inflateRaw, zlibInflate, zlibStore } from "../../utils/inflate.js";

/** Beam Lattice 三角化/裁剪/替代网格选项。 */
export interface ThreeMFBeamLatticeOptions {
    /** 是否执行 clippingmode=inside/outside 的 CSG 裁剪（默认 true；false 时保留未裁剪几何并记录 metadata）。 */
    clipping?: boolean;
    /** 存在 representationmesh 时是否以替代网格替换 lattice 几何（默认 true；false 时仍三角化 lattice）。 */
    useRepresentationMesh?: boolean;
    /** 弦高误差（模型单位）；优先于 beamlattice precision 属性。 */
    precision?: number;
    /** 固定径向分段数；默认 "auto" 按弦高自适应。 */
    radialSegments?: number | "auto";
    /** 固定球环数（整球）；默认按弦高自适应。 */
    sphereRings?: number | "auto";
    /** 固定半球环数；默认按弦高自适应。 */
    hemisphereRings?: number | "auto";
    /** 是否启用自适应细分（默认 true；false 回退 12/6/4 固定分段）。 */
    adaptive?: boolean;
    /** 自适应细分允许的最小径向分段数（默认 6，下限 3）。 */
    minRadialSegments?: number;
    /** 径向分段数的上限（默认 256）。 */
    maxRadialSegments?: number;
    /** 整球纬向环数的上限（默认 128）。 */
    maxSphereRings?: number;
    /** 半球纬向环数的上限（默认 128）。 */
    maxHemisphereRings?: number;
}

/** ThreeMFLoader 专属选项（仍兼容通用 ModelLoadOptions）。 */
export interface ThreeMFLoaderOptions extends ThreeMFLoadOptions {
    /** Beam Lattice 精度/裁剪/representationmesh 选项。 */
    beamLattice?: ThreeMFBeamLatticeOptions;
    /** 是否生成 slice 多边形填充三角面（默认 true；support 类型对象按规范不填充）。 */
    sliceFill?: boolean;
    /** slice 填充规则（默认 positive，按 3MF Core Positive fill rule）。 */
    sliceFillRule?: SliceFillRule;
    /** slice 三角化后端（默认 auto：简单多环用 earcut，自交/重叠用 arrangement）。 */
    sliceTriangulation?: "auto" | "earcut" | "arrangement";
    /** 期望的 Production Alternatives modelresolution（默认 auto：优先 fullres）。 */
    modelResolution?: "auto" | "fullres" | "lowres" | "obfuscated";
    /** 是否自动选择 pa:alternative（默认 true；false 时忽略 alternatives 仅使用封闭对象）。 */
    useAlternatives?: boolean;
    /** 显式 modelResolution 无匹配时是否回退到其它分辨率（默认 false：抛明确错误）。 */
    allowResolutionFallback?: boolean;
    /** 是否解码纹理并生成 multiproperties 逐像素合成纹理（默认 true）。 */
    decodeTextures?: boolean;
    /** 是否生成 multiproperties 合成纹理 PNG 字节（默认 true；false 时仅采样标量颜色/alpha）。 */
    bakeMultiPropertiesTextures?: boolean;
    /** 合成纹理最大边长（默认 256，按比例缩小）。 */
    maxBakedTextureSize?: number;
    /** 图像解码最大像素数限制（默认 64M）。 */
    maxImagePixels?: number;
    /** 是否解析 Triangle Sets 扩展（默认 true）。 */
    parseTriangleSets?: boolean;
}

const LIMITS = Object.freeze({
    maxZipEntries: 8192,
    maxEntryBytes: 128 * 1024 * 1024,
    maxTotalUncompressedBytes: 256 * 1024 * 1024,
    maxModelParts: 128,
    maxObjectsPerPart: 100000,
    maxBuildItems: 10000,
    maxComponentsPerObject: 10000,
    maxVerticesPerMesh: 2000000,
    maxTrianglesPerMesh: 2000000,
    maxTotalVertices: 4000000,
    maxTotalTriangles: 4000000,
    maxTotalColorEntries: 4000000,
    maxEntriesPerMaterialGroup: 100000,
    maxMaterials: 100000,
    maxBeamsPerLattice: 1000000,
    maxBallsPerLattice: 1000000,
    maxBeamSetsPerLattice: 1000000,
    maxRefsPerBeamSet: 4000000,
    maxSlicesPerStack: 1000000,
    maxSliceVerticesPerSlice: 2000000,
    maxSliceSegmentsPerPolygon: 4000000,
    maxTotalSliceLines: 4000000,
    maxSliceRefsPerStack: 100000,
    maxComponentDepth: 32,
    maxExpandedLeaves: 65536,
    maxTriangleSetsPerMesh: 100000,
    maxRefsPerTriangleSet: 4000000,
    maxRadialSegments: 256,
    maxSphereRings: 128
});

const UNIT_SCALE_TO_MM: Readonly<Record<string, number>> = Object.freeze({
    micron: 0.001,
    millimeter: 1,
    centimeter: 10,
    inch: 25.4,
    foot: 304.8,
    meter: 1000
});

const CORE_NAMESPACE = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02";
const PRODUCTION_NAMESPACE = "http://schemas.microsoft.com/3dmanufacturing/production/2015/06";
const MATERIALS_NAMESPACE = "http://schemas.microsoft.com/3dmanufacturing/material/2015/02";
const BEAMLATTICE_NAMESPACE = "http://schemas.microsoft.com/3dmanufacturing/beamlattice/2017/02";
const BEAMLATTICE_BALLS_NAMESPACE = "http://schemas.microsoft.com/3dmanufacturing/beamlattice/balls/2020/07";
const SLICE_NAMESPACE = "http://schemas.microsoft.com/3dmanufacturing/slice/2015/07";
const PRODUCTION_ALTERNATIVES_NAMESPACE = "http://schemas.microsoft.com/3dmanufacturing/production/alternatives/2021/04";
const TRIANGLE_SETS_NAMESPACE = "http://schemas.microsoft.com/3dmanufacturing/trianglesets/2021/07";
const SUPPORTED_REQUIRED_EXTENSION_NAMESPACES: ReadonlySet<string> = new Set([
    CORE_NAMESPACE,
    PRODUCTION_NAMESPACE,
    MATERIALS_NAMESPACE,
    BEAMLATTICE_NAMESPACE,
    BEAMLATTICE_BALLS_NAMESPACE,
    SLICE_NAMESPACE,
    PRODUCTION_ALTERNATIVES_NAMESPACE,
    SECURE_CONTENT_NAMESPACE,
    TRIANGLE_SETS_NAMESPACE
]);

const NUMBER_PATTERN = /^[+-]?(?:(?:\d+(?:\.\d*)?)|(?:\.\d+))(?:[eE][+-]?\d+)?$/;
const COLOR_PATTERN = /^#([0-9a-fA-F]{6})([0-9a-fA-F]{2})?$/;
const BEAM_LATTICE_RADIAL_SEGMENTS = 12;
const BEAM_LATTICE_SPHERE_RINGS = 6;
const BEAM_LATTICE_HEMISPHERE_RINGS = 4;
const BEAM_LATTICE_DEFAULT_PRECISION_RATIO = 0.02;
const BEAM_LATTICE_MIN_RADIAL_SEGMENTS = 6;
const BEAM_LATTICE_MIN_RINGS = 2;

const MATERIAL_GROUP_KINDS: ReadonlySet<string> = new Set([
    "basematerials",
    "colorgroup",
    "compositematerials",
    "multiproperties",
    "texture2dgroup"
]);

const DISPLAY_PROPERTY_KINDS: ReadonlySet<string> = new Set([
    "pbspeculardisplayproperties",
    "pbmetallicdisplayproperties",
    "pbspeculartexturedisplayproperties",
    "pbmetallictexturedisplayproperties",
    "translucentdisplayproperties"
]);

const KNOWN_RESOURCE_KINDS: ReadonlySet<string> = new Set([
    "object",
    "basematerials",
    "colorgroup",
    "compositematerials",
    "multiproperties",
    "texture2d",
    "texture2dgroup",
    "slicestack",
    ...DISPLAY_PROPERTY_KINDS
]);

interface RgbaColor {
    /** 红色分量（sRGB，0..1）。 */
    r: number;
    /** 绿色分量（sRGB，0..1）。 */
    g: number;
    /** 蓝色分量（sRGB，0..1）。 */
    b: number;
    /** Alpha 分量（线性，0..1）。 */
    a: number;
    /** 规范化的大写 `#RRGGBBAA` 颜色字符串。 */
    hex: string;
}

interface MaterialGroup {
    /** 资源 id。 */
    id: number;
    /** 材质/属性组类型。 */
    kind: "basematerials" | "colorgroup" | "compositematerials" | "multiproperties" | "texture2dgroup";
    /** 该组各条目注册到 `model.materials` 后的实际名称。 */
    materialNames: string[];
    /** 该组所属 model part 的路径。 */
    partPath: string;
    /** 该组可引用的条目数量。 */
    count: number;
    /** basematerials / colorgroup / compositematerials / multiproperties 的每项颜色。 */
    entries?: RgbaColor[];
    /** 关联的显示属性组 id。 */
    displayPropertiesId?: number;
    /** 已解析的显示属性资源。 */
    displayProperties?: DisplayPropertiesResource;
    /** texture2dgroup 的纹理与 UV 坐标数据。 */
    textureGroup?: Texture2DGroupData;
    /** multiproperties 的多层属性与混合数据。 */
    multi?: MultiPropertiesData;
    /** compositematerials 的基材索引与混合权重数据。 */
    composite?: CompositeMaterialsData;
    /** 注册材质时使用的候选基名（重名时追加后缀）。 */
    registrationBaseNames?: string[];
}

interface TextureResource {
    /** texture2d 资源 id。 */
    id: number;
    /** 声明该纹理的 model part 路径。 */
    partPath: string;
    /** XML 中声明的原始 path。 */
    rawPath: string;
    /** 按 OPC 规则解析后的路径（data URI 保持原样）。 */
    resolvedPath: string;
    /** 纹理的 MIME 类型（image/png 或 image/jpeg）。 */
    contentType: string;
    /** U 方向平铺方式。 */
    tileStyleU: TileStyle;
    /** V 方向平铺方式。 */
    tileStyleV: TileStyle;
    /** 纹理过滤方式（auto、linear 或 nearest）。 */
    filter: string;
    /** 是否已尝试过加载。 */
    loaded: boolean;
    /** 是否确认缺失（包内与外部资源都找不到）。 */
    missing: boolean;
    /** 字节是否来自 ZIP 包内条目。 */
    fromArchive: boolean;
    /** 读取到的编码图像字节。 */
    bytes?: Uint8Array;
    /** 解码后的 RGBA 图像。 */
    decoded?: DecodedImage;
    /** 是否已尝试解码（避免重复尝试）。 */
    decodedAttempted?: boolean;
    /** 解码失败时的错误信息。 */
    decodeError?: string;
    /** Secure Content 解密相关的附加说明。 */
    decryption?: string;
}

type TileStyle = "wrap" | "mirror" | "clamp" | "none";
type BlendMethod = "mix" | "multiply";
type CapMode = "hemisphere" | "sphere" | "butt";

interface Texture2DGroupData {
    /** 引用的 texture2d 资源 id。 */
    texid: number;
    /** 被引用的纹理资源。 */
    texture: TextureResource;
    /** 每个 `tex2coord` 条目的 UV 坐标列表。 */
    coords: Array<{
        /** U 坐标。 */
        u: number;
        /** V 坐标。 */
        v: number
    }>;
}

interface CompositeMaterialsData {
    /** 引用的 basematerials 资源 id。 */
    matid: number;
    /** 各成分在 basematerials 中的条目索引。 */
    matindices: number[];
    /** compositematerials 的每个 composite 条目。 */
    entries: Array<{
        /** `values` 属性原文。 */
        rawValues: string;
        /** 解析出的各成分非负权重值。 */
        values: number[];
        /** 归一化后的权重（总和为 1）。 */
        weights: number[];
        /** 按权重在线性 RGB 空间混合得到的颜色。 */
        color: RgbaColor;
        /** 每个成分的基材引用与混合信息。 */
        components: Array<{
            /** 成分在 basematerials 中的条目索引。 */
            baseIndex: number;
            /** 成分基材注册后的材质名。 */
            baseMaterialName?: string;
            /** 该成分归一化后的权重。 */
            weight: number;
            /** 该成分基材的颜色十六进制值。 */
            colorHex: string
        }>;
    }>;
}

interface MultiLayerValue {
    /** 该层引用的属性组 id。 */
    pid: number;
    /** 该层在属性组中的条目索引。 */
    pindex: number;
    /** 该层属性组类型。 */
    kind: string;
    /** 该层属性组条目注册后的材质名（若可用）。 */
    materialName?: string;
    /** 该层的 RGBA 颜色。 */
    color?: RgbaColor;
    /** 该层颜色的十六进制表示。 */
    colorHex?: string;
    /** 该层的纹理采样信息（若为 texture2dgroup 层）。 */
    texture?: {
        /** 该层引用的纹理资源。 */
        texture: TextureResource;
        /** 该层的 UV 坐标。 */
        uv: {
            /** U 坐标。 */
            u: number;
            /** V 坐标。 */
            v: number
        };
        /** UV 坐标所属的 texture2dgroup id。 */
        groupId: number;
        /** 纹理组所在 model part 的路径。 */
        partPath: string;
        /** UV 在该纹理组坐标表中的条目索引。 */
        texcoordIndex: number;
    };
}

interface MultiEntryData {
    /** 每个属性组对应的条目索引。 */
    pindices: number[];
    /** 各属性层的解析结果。 */
    layers: MultiLayerValue[];
    /** 按 blendmethods 混合后的参考颜色。 */
    color?: RgbaColor;
    /** 该 multiproperties 条目选用的纹理采样信息（通常取最后一个纹理层）。 */
    texture?: {
        /** 该条目引用的纹理资源。 */
        texture: TextureResource;
        /** 该条目的 UV 坐标。 */
        uv: {
            /** U 坐标。 */
            u: number;
            /** V 坐标。 */
            v: number
        };
        /** UV 坐标所属的 texture2dgroup id。 */
        groupId: number;
        /** 纹理组所在 model part 的路径。 */
        partPath: string;
        /** UV 在该纹理组坐标表中的条目索引。 */
        texcoordIndex: number;
    };
    /** 逐像素合成纹理的结果与元数据。 */
    bakedTexture?: {
        /** 合成纹理所基于的首个已解码纹理资源。 */
        texture: TextureResource;
        /** 合成纹理的 TextureMap（内嵌 PNG 字节）。 */
        map: TextureMap;
        /** 合成纹理宽度（像素）。 */
        width: number;
        /** 合成纹理高度（像素）。 */
        height: number;
        /** 参考采样的混合颜色。 */
        color: RgbaColor;
        /** 参考采样的 alpha（不透明度）。 */
        opacity: number;
        /** 参考采样点的 U 坐标。 */
        referenceU: number;
        /** 参考采样点的 V 坐标。 */
        referenceV: number;
        /** 逐层的解码/颜色摘要。 */
        layerSamples: Array<{
            /** 图层下标。 */
            layerIndex: number;
            /** 图层所属属性组类型。 */
            kind: string;
            /** 颜色图层的颜色十六进制值。 */
            colorHex?: string;
            /** 纹理图层的解析后文件路径。 */
            file?: string;
            /** 纹理图层是否成功解码。 */
            decoded: boolean;
            /** 纹理解码失败的错误信息。 */
            error?: string
        }>;
    };
}

interface MultiPropertiesData {
    /** 参与混合的属性组 id 列表（按图层顺序）。 */
    pids: number[];
    /** 对应的属性组解析结果。 */
    groups: MaterialGroup[];
    /** 相邻图层间的混合方式列表。 */
    blendMethods: BlendMethod[];
    /** 每个 `<multi>` 条目的解析结果。 */
    entries: MultiEntryData[];
}

interface DisplayPropertyEntry {
    /** 显示属性条目类型（如 pbspecular、pbmetallic）。 */
    kind: string;
    /** 条目名称。 */
    name: string;
    /** 各显示属性特有的参数（如颜色、纹理 id 或材质系数）。 */
    [key: string]: any;
}

interface DisplayPropertiesResource {
    /** 显示属性资源 id。 */
    id: number;
    /** 显示属性资源元素类型。 */
    kind: string;
    /** 该资源包含的显示属性条目。 */
    entries: DisplayPropertyEntry[];
}

interface SliceSegmentData {
    /** 线段终点的切片顶点索引。 */
    v2: number;
    /** 线段起点的属性索引（覆盖 object 默认值）。 */
    p1?: number;
    /** 线段终点的属性索引（覆盖 object 默认值）。 */
    p2?: number;
    /** 覆盖 object 默认值使用的属性组 id。 */
    pid?: number;
    /** `<segment>` 上除已知属性外的扩展属性。 */
    extraAttributes?: Record<string, string>;
}

interface SlicePolygonData {
    /** polygon 起始顶点的切片顶点索引。 */
    startv: number;
    /** 该多边形的线段列表。 */
    segments: SliceSegmentData[];
    /** `<polygon>` 上的扩展属性。 */
    extraAttributes?: Record<string, string>;
}

interface SliceData {
    /** 该切片的顶部 Z 高度。 */
    ztop: number;
    /** 切片顶点（XY 平面坐标）。 */
    vertices: Array<{
        /** X 坐标。 */
        x: number;
        /** Y 坐标。 */
        y: number
    }>;
    /** 该切片的闭合轮廓多边形。 */
    polygons: SlicePolygonData[];
}

interface SliceRefData {
    /** 引用的切片栈 id。 */
    slicestackid: number;
    /** 引用的外部切片 model part 路径。 */
    slicepath: string;
    /** 可选覆盖的切片顶部 Z 高度。 */
    ztop?: number;
    /** `<sliceref>` 上的扩展属性。 */
    extraAttributes?: Record<string, string>;
}

interface SliceStackData {
    /** slicestack 资源 id。 */
    id: number;
    /** 该切片栈所属的 model part 路径。 */
    partPath: string;
    /** 切片栈底部 Z 高度。 */
    zbottom: number;
    /** 内联的切片数据列表。 */
    slices?: SliceData[];
    /** 外部切片引用的列表。 */
    slicerefs?: SliceRefData[];
}

interface SliceObjectMetadata {
    /** 声明该切片 object 的 model part 路径。 */
    partPath: string;
    /** 实际切片栈所在的 model part 路径。 */
    targetPartPath: string;
    /** 切片 object 的 id。 */
    objectId: number;
    /** 切片 object 的名称。 */
    objectName: string;
    /** 切片 object 引用的 slicestack id。 */
    stackId: number;
    /** object 的 meshresolution 属性（缺省 fullres）。 */
    meshResolution: string;
    /** 切片 object 的 slicepath 覆盖路径。 */
    slicePath?: string;
    /** 切片栈底部 Z 高度。 */
    zBottom: number;
    /** 解析后的全部切片数据。 */
    slices: SliceData[];
    /** 通过 sliceref 引入的外部切片来源信息。 */
    sourceSliceRefs?: Array<{
        /** 外部切片来源的 model part 路径。 */
        partPath: string;
        /** 来源 slicestack 的 id。 */
        stackId: number;
        /** 来源切片栈包含的切片数量。 */
        sliceCount: number;
        /** 来源切片栈的底部 Z 高度。 */
        zBottom: number
    }>;
    /** 切片网格的顶点总数（含填充顶点）。 */
    vertexCount: number;
    /** 轮廓线段总数。 */
    lineCount: number;
    /** 逐线段绑定的材质/颜色与渐变信息。 */
    segmentMaterials?: Array<{
        /** 线段所属切片的 Z 高度。 */
        ztop: number;
        /** 线段所属 polygon 的下标。 */
        polygon: number;
        /** 线段在 polygon 中的下标。 */
        segment: number;
        /** 线段终点的切片顶点索引。 */
        v2: number;
        /** 线段起点的属性索引。 */
        p1?: number;
        /** 线段终点的属性索引。 */
        p2?: number;
        /** 线段使用的属性组 id。 */
        pid?: number;
        /** 线段起点（p1）的材质名。 */
        material?: string;
        /** 线段起点（p1）的颜色十六进制值。 */
        color?: string;
        /** 起点端的材质名。 */
        p1Material?: string;
        /** 终点端的材质名。 */
        p2Material?: string;
        /** 起点端的颜色十六进制值。 */
        p1Color?: string;
        /** 终点端的颜色十六进制值。 */
        p2Color?: string;
        /** 起点端颜色的 alpha。 */
        p1Alpha?: number;
        /** 终点端颜色的 alpha。 */
        p2Alpha?: number;
        /** 两端属性索引不同，需要线性渐变插值。 */
        gradient?: boolean;
        /** 渐变插值方式。 */
        interpolation?: string;
    }>;
    /** 逐线段的详细属性记录。 */
    lineProperties?: SliceLineProperty[];
    /** 该 object 是否按规则执行了多边形填充。 */
    fillEnabled?: boolean;
    /** 未填充时的原因说明。 */
    fillSkipReason?: string;
    /** 生成的填充三角形数。 */
    filledTriangleCount?: number;
    /** 填充区域总面积。 */
    fillArea?: number;
    /** 整体使用的填充三角化方法。 */
    fillMethod?: "earcut" | "arrangement" | "mixed" | "none";
    /** 逐切片的填充统计。 */
    sliceFillStats?: Array<{
        /** 切片 Z 高度。 */
        ztop: number;
        /** 该切片声明的 polygon 数量。 */
        polygonCount: number;
        /** 其中闭合的 polygon 数量。 */
        closedPolygonCount: number;
        /** 该切片填充生成的三角形数。 */
        triangleCount: number;
        /** 该切片填充面积。 */
        area: number;
        /** 该切片使用的三角化方法。 */
        method: "earcut" | "arrangement" | "none";
        /** 未闭合的 polygon 数量。 */
        openPolygonCount: number;
        /** 因退化被跳过的环数量。 */
        skippedDegenerateRingCount: number;
    }>;
}

interface SliceLineProperty {
    /** 所属切片的 Z 高度。 */
    ztop: number;
    /** 所属 polygon 的下标。 */
    polygon: number;
    /** 所属 segment 的下标。 */
    segment: number;
    /** 线段两端在切片顶点表中的索引。 */
    vertexIndices?: [number, number];
    /** 生效的属性组 id。 */
    pid?: number;
    /** 生效的起点属性索引。 */
    p1?: number;
    /** 生效的终点属性索引。 */
    p2?: number;
    /** 起点端材质名。 */
    p1Material?: string;
    /** 终点端材质名。 */
    p2Material?: string;
    /** 起点端颜色十六进制值。 */
    p1Color?: string;
    /** 终点端颜色十六进制值。 */
    p2Color?: string;
    /** 起点端 alpha。 */
    p1Alpha?: number;
    /** 终点端 alpha。 */
    p2Alpha?: number;
    /** 是否需要进行线性渐变插值。 */
    gradient: boolean;
    /** 插值方式（当前固定为 linear）。 */
    interpolation: "linear";
    /** 两端颜色停靠点（用于渐变输出）。 */
    colorStops?: Array<{
        /** 停靠点位置（0 为起点，1 为终点）。 */
        t: number;
        /** 停靠点颜色十六进制值。 */
        color: string;
        /** 停靠点 alpha。 */
        alpha: number;
        /** 停靠点材质名（可选）。 */
        material?: string
    }>;
}

interface BeamMetadata {
    /** beam 在 `<beams>` 中的下标。 */
    index: number;
    /** 起点顶点索引。 */
    v1: number;
    /** 终点顶点索引。 */
    v2: number;
    /** 起点半径。 */
    r1: number;
    /** 终点半径（未声明时等于 r1）。 */
    r2: number;
    /** 起点端盖模式。 */
    cap1: CapMode;
    /** 终点端盖模式。 */
    cap2: CapMode;
    /** 该 beam 的属性组 id（覆盖默认值）。 */
    pid?: number;
    /** 该 beam 的属性索引（覆盖默认值）。 */
    p1?: number;
    /** 该 beam 的第二属性索引（覆盖默认值）。 */
    p2?: number;
    /** 两顶点间的欧氏长度。 */
    length: number;
    /** 是否因长度小于 minlength（或为零）被跳过。 */
    skipped: boolean;
    /** `<beam>` 上的扩展属性。 */
    extraAttributes?: Record<string, string>;
}

interface BallMetadata {
    /** ball 在 `<balls>` 中的下标。 */
    index: number;
    /** 球心顶点索引。 */
    vindex: number;
    /** 球半径。 */
    r: number;
    /** 该 ball 的属性组 id。 */
    pid?: number;
    /** 该 ball 的属性索引。 */
    p?: number;
    /** 是否由 ballmode=all 自动生成（非显式声明）。 */
    generated?: boolean;
    /** `<ball>` 上的扩展属性。 */
    extraAttributes?: Record<string, string>;
}

interface BeamSetMetadata {
    /** beamset 在 `<beamsets>` 中的下标。 */
    index: number;
    /** `name` 属性。 */
    name?: string;
    /** `identifier` 属性。 */
    identifier?: string;
    /** 该 beamset 的全部属性（含扩展属性）。 */
    attributes: Record<string, string>;
    /** 去重后的 beam 下标列表。 */
    refs: number[];
    /** 去重后的 ball 下标列表。 */
    ballRefs: number[];
}

interface BeamLatticeMetadata {
    /** 所属 model part 的路径。 */
    partPath: string;
    /** 包含该 beamlattice 的 object id。 */
    objectId: number;
    /** 包含该 beamlattice 的 object 名称。 */
    objectName: string;
    /** `<beamlattice>` 上的扩展属性。 */
    extraAttributes?: Record<string, string>;
    /** 最小梁长度；更短的梁会被跳过。 */
    minlength: number;
    /** `precision` 属性声明的弦高容差。 */
    precision?: number;
    /** 默认梁半径。 */
    radius?: number;
    /** 默认端盖模式。 */
    cap: CapMode;
    /** 裁剪模式（none、inside 或 outside）。 */
    clippingmode: string;
    /** 作为裁剪体的 object id。 */
    clippingmesh?: number;
    /** 替代表示网格的 object id。 */
    representationmesh?: number;
    /** lattice 默认属性组 id。 */
    pid?: number;
    /** lattice 默认属性索引。 */
    pindex?: number;
    /** 球生成模式（none、mixed 或 all）。 */
    ballmode: string;
    /** 默认球半径。 */
    ballradius?: number;
    /** 解析出的梁列表。 */
    beams: BeamMetadata[];
    /** 解析出的球列表（含自动生成项）。 */
    balls: BallMetadata[];
    /** 解析出的 beamset 列表。 */
    beamsets: BeamSetMetadata[];
    /** CSG 裁剪的实际应用信息。 */
    clipping?: {
        /** 裁剪模式。 */
        mode: string;
        /** 裁剪体 object id。 */
        clippingMesh: number;
        /** 是否实际执行了 CSG 裁剪。 */
        applied: boolean;
        /** 未执行裁剪时的原因说明。 */
        reason?: string;
        /** 裁剪前 lattice 的三角形数。 */
        inputTriangles?: number;
        /** 裁剪体网格的三角形数。 */
        clippingMeshTriangles?: number;
        /** 裁剪后的三角形数。 */
        outputTriangles?: number;
        /** 裁剪产生的输出多边形数。 */
        outputPolygons?: number;
        /** 裁剪产生的输出顶点数。 */
        outputVertices?: number;
        /** 裁剪输入中被跳过的退化三角形数。 */
        skippedDegenerateInputs?: number;
    };
    /** representationmesh 替换的实际应用信息。 */
    representationMeshInfo?: {
        /** 替代网格的 object id。 */
        objectId: number;
        /** 是否实际采用替代网格。 */
        applied: boolean;
        /** 未采用替代网格时的原因说明。 */
        reason?: string;
        /** 替代网格的源顶点数。 */
        sourceVertexCount?: number;
        /** 替代网格的源三角形数。 */
        sourceTriangleCount?: number;
    };
    /** 最终几何的统计与细分参数。 */
    geometry: {
        /** 几何来源：三角化 lattice 或替代网格。 */
        mode: "triangulated" | "representation";
        /** 实际使用的最大径向分段数。 */
        radialSegments: number;
        /** 实际使用的最大整球环数。 */
        sphereRings: number;
        /** 实际使用的最大半球环数。 */
        hemisphereRings: number;
        /** 参与三角化的有效梁数量。 */
        beamCount: number;
        /** 实际生成的球数量。 */
        ballCount: number;
        /** 因过短跳过的梁数量。 */
        skippedShortBeamCount: number;
        /** 最终三角形总数。 */
        triangleCount: number;
        /** 生成的顶点总数（不含基础 mesh 顶点）。 */
        vertexCount: number;
        /** 梁几何贡献的三角形数。 */
        beamTriangleCount: number;
        /** 球几何贡献的三角形数。 */
        ballTriangleCount: number;
        /** 自适应细分使用的参数。 */
        tessellation?: {
            /** 是否启用自适应细分。 */
            adaptive: boolean;
            /** 精度来源：显式选项、precision 属性、相对比例或固定分段。 */
            precisionMode: "explicit" | "attribute" | "relative" | "fixed";
            /** 生效的显式或属性精度值（存在时）。 */
            precision?: number;
            /** 相对精度比例（默认 0.02）。 */
            relativePrecisionRatio: number;
            /** 最小径向分段数。 */
            minRadialSegments: number;
            /** 最大径向分段数。 */
            maxRadialSegments: number;
        };
    };
}

interface TriangleSetMetadata {
    /** 所属 model part 路径。 */
    partPath: string;
    /** 所属 object id。 */
    objectId: number;
    /** 所属 object 名称。 */
    objectName: string;
    /** triangleset 的序号（从 0 开始）。 */
    index: number;
    /** `name` 属性。 */
    name: string;
    /** `identifier` 属性。 */
    identifier: string;
    /** 去重后的被引用三角形下标列表。 */
    refs: number[];
    /** `refrange` 范围列表。 */
    refRanges: Array<{
        /** 范围起始三角形索引（含）。 */
        startindex: number;
        /** 范围结束三角形索引（含）。 */
        endindex: number
    }>;
    /** 该集合引用的不重复三角形数量。 */
    triangleCount: number;
}

interface ComponentDefinition {
    /** 组件引用的目标 object id。 */
    objectId: number;
    /** 组件的 4×4 变换矩阵（行向量约定）。 */
    transform?: Float32Array;
    /** 组件目标所在的 model part 路径（Production Extension）。 */
    path?: string;
    /** 组件的 UUID（Production Extension）。 */
    uuid?: string;
}

interface ParsedObject {
    /** object 资源 id。 */
    id: number;
    /** object 名称。 */
    name: string;
    /** `type` 属性（缺省为 model）。 */
    type?: string;
    /** `partnumber` 属性。 */
    partNumber?: string;
    /** `thumbnail` 属性。 */
    thumbnail?: string;
    /** object 的 UUID（Production Extension）。 */
    uuid?: string;
    /** `modelresolution` 属性。 */
    modelResolution?: string;
    /** object 默认属性组 id。 */
    pid?: number;
    /** object 默认属性索引。 */
    pindex?: number;
    /** 解析出的网格（mesh object）。 */
    mesh?: Mesh;
    /** 解析出的 Beam Lattice 元数据。 */
    beamLattice?: BeamLatticeMetadata;
    /** 组件定义列表。 */
    components?: ComponentDefinition[];
    /** `<alternatives>` 中的候选替代表示。 */
    alternatives?: Array<{
        /** 候选替代表示的 object id。 */
        objectId: number;
        /** 候选替代表示的 UUID。 */
        uuid?: string;
        /** 候选替代表示所在的 model part 路径。 */
        path?: string;
        /** 候选替代表示的分辨率。 */
        modelResolution?: string
    }>;
    /** 解析出的 Triangle Sets 元数据。 */
    triangleSets?: TriangleSetMetadata[];
    /** 引用的 slicestack id。 */
    sliceStackId?: number;
    /** 切片栈所在的外部 model part 路径。 */
    slicePath?: string;
    /** `meshresolution` 属性（缺省 fullres）。 */
    meshResolution?: string;
}

interface BuildItem {
    /** build item 引用的 object id。 */
    objectId: number;
    /** build item 的 4×4 变换矩阵（缺省单位阵）。 */
    transform: Float32Array;
    /** 目标 object 所在的外部 model part 路径。 */
    path?: string;
    /** build item 的 UUID。 */
    uuid?: string;
}

interface ModelPart {
    /** 该 model part 的包内路径。 */
    path: string;
    /** 模型单位（如 millimeter）。 */
    unit: string;
    /** 资源 id 到 object 的映射。 */
    objects: Map<number, ParsedObject>;
    /** 资源 id 到已解析材质/属性组的映射。 */
    groups: Map<number, MaterialGroup>;
    /** 资源 id 到 XML 元素局部名的映射。 */
    resourceKinds: Map<number, string>;
    /** 资源 id 到原始 XML 元素及其类型的映射。 */
    resourceElements: Map<number, {
        /** 资源的 XML 元素。 */
        element: XmlElement;
        /** 资源的元素局部名（类型）。 */
        kind: string
    }>;
    /** 纹理资源 id 到 TextureResource 的映射。 */
    textures: Map<number, TextureResource>;
    /** 显示属性资源 id 到资源的映射。 */
    displayProperties: Map<number, DisplayPropertiesResource>;
    /** 切片栈资源 id 到数据的映射。 */
    sliceStacks: Map<number, SliceStackData>;
    /** object id 到原始 mesh 几何的缓存（供裁剪/替代网格使用）。 */
    rawMeshCache: Map<number, {
        /** 顶点坐标扁平数组。 */
        positions: number[];
        /** 三角形列表。 */
        triangles: Array<{
            /** 三角形的三个顶点索引。 */
            indices: [number, number, number];
            /** 三角形的属性 spec。 */
            spec: TrianglePropertySpec
        }>
    }>;
}

interface TrianglePropertySpec {
    /** 覆盖 object 默认值的属性组 id。 */
    pid?: number;
    /** 第一属性索引。 */
    p1?: number;
    /** 第二属性索引。 */
    p2?: number;
    /** 第三属性索引。 */
    p3?: number;
    /** CSG 裁剪面来自无属性裁剪网格时不得继承 lattice/object 默认属性。 */
    noProperty?: boolean;
}

interface RootMetadata {
    /** 无命名空间前缀的核心 metadata（键名改为小驼峰）。 */
    known: Record<string, string>;
    /** 带前缀的厂商 metadata（保持原键名）。 */
    vendor: Record<string, string>;
    /** 全部 metadata 的原始键值。 */
    all: Record<string, string>;
}

interface RequiredExtensions {
    /** `requiredextensions` 属性的原始文本。 */
    raw: string;
    /** 解析后的必需扩展前缀与命名空间绑定。 */
    resolved: Array<{
        /** 声明的命名空间前缀。 */
        prefix: string;
        /** 该前缀绑定的命名空间 URI。 */
        namespace: string
    }>;
}

interface ParserState {
    /** 3MF ZIP 读取器。 */
    zip: ThreeMFZipReader;
    /** Secure Content 管理器。 */
    secureContent: SecureContentManager;
    /** 正在构建的输出模型。 */
    model: Model;
    /** 加载选项。 */
    options: ThreeMFLoaderOptions;
    /** 资源解析的基准 URL。 */
    baseUrl?: string;
    /** 包内路径到已解析 ModelPart 的映射。 */
    parts: Map<string, ModelPart>;
    /** 各 model part 路径到单位字符串的映射。 */
    partUnits: Record<string, string>;
    /** 根 part 的 build item 列表。 */
    rootItems: BuildItem[];
    /** 根 part 是否存在 `<build>` 元素。 */
    hasBuildElement: boolean;
    /** `<build>` 上的 UUID（Production Extension）。 */
    rootBuildUuid?: string;
    /** 引用了但未支持的属性组（路径#id）。 */
    unsupportedPropertyGroups: Set<string>;
    /** 因 basematerials 不支持渐变而回退 p1 的三角形数。 */
    basematerialGradientFallbackCount: number;
    /** 已解析网格的累计顶点数（用于全局上限）。 */
    totalParsedVertices: number;
    /** 已解析网格的累计三角形数。 */
    totalParsedTriangles: number;
    /** 已写入的颜色条目累计数。 */
    totalColorEntries: number;
    /** 已生成的切片线段累计数。 */
    totalSliceLines: number;
    /** 已注册到模型的材质数量。 */
    materialCount: number;
    /** 每个材质基名下一个可用的去重后缀。 */
    nextMaterialSuffix: Map<string, number>;
    /** 材质/属性组摘要（写入元数据）。 */
    materialGroupSummaries: Array<Record<string, any>>;
    /** 缺失的纹理 part 记录。 */
    missingTextureParts: Array<{
        /** 声明该纹理的 model part 路径。 */
        partPath: string;
        /** 纹理资源 id。 */
        textureId: number;
        /** 声明的原始纹理路径。 */
        path: string;
        /** 解析后的目标路径。 */
        resolvedPath: string
    }>;
    /** 全部 Beam Lattice 元数据。 */
    beamLattices: BeamLatticeMetadata[];
    /** 全部切片 object 元数据。 */
    sliceObjects: SliceObjectMetadata[];
    /** 切片 object 几何缓存（part 路径#object id）。 */
    sliceGeometryCache: Map<string, {
        /** 缓存的切片网格。 */
        mesh: Mesh;
        /** 对应的切片元数据。 */
        metadata: SliceObjectMetadata
    }>;
    /** 切片栈解析缓存（part 路径#stack id#depth）。 */
    sliceStackCache: Map<string, {
        /** 解析得到的切片数组。 */
        slices: SliceData[];
        /** 通过 sliceref 引入的来源信息。 */
        sourceSliceRefs?: Array<{
            /** 来源 model part 路径。 */
            partPath: string;
            /** 来源 slicestack id。 */
            stackId: number;
            /** 来源切片栈的切片数。 */
            sliceCount: number;
            /** 来源切片栈的底部 Z 高度。 */
            zBottom: number
        }>
    }>;
    /** 三个角引用不同纹理的三角形数。 */
    mixedTextureFaceCount: number;
    /** 显示属性条目数不足而未能应用的次数。 */
    displayPropertyMismatchCount: number;
    /** 纹理解码错误记录。 */
    textureDecodeErrors: Array<{
        /** 纹理所属 model part 路径。 */
        partPath: string;
        /** 纹理资源 id。 */
        textureId: number;
        /** 纹理解析后的路径。 */
        path: string;
        /** 解码错误信息。 */
        error: string
    }>;
    /** 全部 Triangle Sets 元数据。 */
    triangleSets: TriangleSetMetadata[];
    /** 已应用的 PBR 材质元数据。 */
    pbrMaterials: Array<{
        /** 材质名称。 */
        materialName: string;
        /** 结构化 PBR 参数。 */
        pbr: Record<string, any>
    }>;
    /** Alternatives 选择/跳过的记录。 */
    alternativeSelections: Array<Record<string, any>>;
    /** 切片填充生成的三角形总数。 */
    sliceFillTriangleCount: number;
    /** 切片填充面积总和。 */
    sliceFillArea: number;
}

interface LeafInstance {
    /** 该叶子实例的网格（尚未应用世界变换）。 */
    mesh: Mesh;
    /** 叶子实例的世界变换矩阵。 */
    world: Float32Array;
    /** 该叶子对应的 Beam Lattice 元数据。 */
    beamLattice?: BeamLatticeMetadata;
    /** 该叶子对应的切片元数据。 */
    slice?: SliceObjectMetadata;
}

/**
 * 抛出带加载器前缀与上下文的错误。
 * @param context 出错位置或对象的上下文。
 * @param message 具体错误说明。
 */
function fail(context: string, message: string): never {
    throw new Error(`ThreeMFLoader: ${context}: ${message}`);
}

/**
 * 提取错误值的可读消息。
 * @param error 任意错误值。
 * @returns 错误消息字符串。
 */
function describeError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * 按局部名读取 XML 属性。
 * @param element XML 元素。
 * @param localName 属性局部名（可忽略前缀）。
 * @returns 属性值；不存在时返回 undefined。
 */
function attr(element: XmlElement, localName: string): string | undefined {
    return getXmlAttributeByLocalName(element, localName);
}

/**
 * 读取必需 XML 属性，缺失时抛出带上下文的错误。
 * @param element XML 元素。
 * @param localName 必需属性的局部名。
 * @param context 错误上下文。
 * @returns 属性值。
 */
function requiredAttr(element: XmlElement, localName: string, context: string): string {
    const value = attr(element, localName);
    if (value === undefined) {
        fail(context, `<${element.name}> 缺少必需属性 ${localName}。`);
    }
    return value;
}

/**
 * 解析 3MF ST_ResourceID（1..2147483647）。
 * @param raw 属性原始字符串。
 * @param context 错误上下文。
 * @param label 属性名（用于错误信息）。
 * @returns 解析得到的资源 id。
 */
function parseResourceId(raw: string | undefined, context: string, label: string): number {
    if (raw === undefined) fail(context, `缺少属性 ${label}。`);
    const text = raw.trim();
    if (!/^\d+$/.test(text)) {
        fail(context, `${label} 必须为正整数，实际为 "${raw}"。`);
    }
    const value = Number(text);
    if (!Number.isSafeInteger(value) || value < 1 || value > 2147483647) {
        fail(context, `${label} 超出 ST_ResourceID 范围（1..2147483647）: "${raw}"。`);
    }
    return value;
}

/**
 * 解析 3MF ST_ResourceIndex（0..2147483647）。
 * @param raw 属性原始字符串。
 * @param context 错误上下文。
 * @param label 属性名（用于错误信息）。
 * @returns 解析得到的资源索引。
 */
function parseResourceIndex(raw: string | undefined, context: string, label: string): number {
    if (raw === undefined) fail(context, `缺少属性 ${label}。`);
    const text = raw.trim();
    if (!/^\d+$/.test(text)) {
        fail(context, `${label} 必须为非负整数，实际为 "${raw}"。`);
    }
    const value = Number(text);
    if (!Number.isSafeInteger(value) || value < 0 || value > 2147483647) {
        fail(context, `${label} 超出 ST_ResourceIndex 范围（0..2147483647）: "${raw}"。`);
    }
    return value;
}

/**
 * 供热路径先探测合法值：成功时返回与 parseResourceIndex 相同的结果，失败返回 undefined。
 * 调用方在 undefined 时再调用 parseResourceIndex 以生成原有上下文和错误文本。
 * @param raw 属性原值。
 * @returns 合法索引，或 undefined。
 */
function tryParseResourceIndex(raw: string | undefined): number | undefined {
    if (raw === undefined) return undefined;
    const text = raw.trim();
    if (!/^\d+$/.test(text)) return undefined;
    const value = Number(text);
    if (!Number.isSafeInteger(value) || value < 0 || value > 2147483647) return undefined;
    return value;
}

/**
 * 解析十进制浮点属性，并校验其为有限值且可表示为 Float32。
 * @param raw 属性原始字符串。
 * @param context 错误上下文。
 * @param label 属性名（用于错误信息）。
 * @returns 解析得到的数值。
 */
function parseFiniteNumber(raw: string | undefined, context: string, label: string): number {
    if (raw === undefined) fail(context, `缺少数值属性 ${label}。`);
    const text = raw.trim();
    if (!NUMBER_PATTERN.test(text)) {
        fail(context, `属性 ${label} 不是合法十进制数: "${raw}"。`);
    }
    const value = Number(text);
    if (!Number.isFinite(value)) {
        fail(context, `属性 ${label} 不是有限数值: "${raw}"。`);
    }
    if (!Number.isFinite(Math.fround(value))) {
        fail(context, `属性 ${label} 超出 Float32 可表示范围: "${raw}"。`);
    }
    return value;
}

/**
 * 供热路径先探测合法值：成功时返回与 parseFiniteNumber 相同的结果，失败返回 undefined。
 * 调用方在 undefined 时再调用 parseFiniteNumber 以生成原有上下文和错误文本。
 * @param raw 属性原值。
 * @returns 合法有限 float32 数，或 undefined。
 */
function tryParseFiniteNumber(raw: string | undefined): number | undefined {
    if (raw === undefined) return undefined;
    const text = raw.trim();
    if (!NUMBER_PATTERN.test(text)) return undefined;
    const value = Number(text);
    if (!Number.isFinite(value) || !Number.isFinite(Math.fround(value))) return undefined;
    return value;
}

/**
 * 解析模型 unit 属性，缺省为 millimeter。
 * @param raw unit 属性原文。
 * @param context 错误上下文。
 * @returns 合法的单位名称。
 */
function parseUnit(raw: string | undefined, context: string): string {
    if (raw === undefined) return "millimeter";
    const unit = raw.trim();
    if (!Object.prototype.hasOwnProperty.call(UNIT_SCALE_TO_MM, unit)) {
        fail(context, `非法 unit "${raw}"；允许值: micron、millimeter、centimeter、inch、foot、meter。`);
    }
    return unit;
}

/**
 * 3MF ST_Matrix3D：m00 m01 m02 m10 m11 m12 m20 m21 m22 m30 m31 m32（行向量，最后三个为平移）。
 * @param raw transform 属性原文（12 个以空白分隔的数）。
 * @param context 错误上下文。
 */
function parseTransform(raw: string | undefined, context: string): Float32Array | undefined {
    if (raw === undefined) return undefined;
    const tokens = raw.trim().split(/\s+/);
    if (tokens.length !== 12) {
        fail(context, `transform 必须包含 12 个数值，实际 ${tokens.length} 个: "${raw}"。`);
    }
    const m = new Float32Array(16);
    for (let i = 0; i < 9; i++) {
        m[Math.floor(i / 3) * 4 + (i % 3)] = parseFiniteNumber(tokens[i], context, `transform[${i}]`);
    }
    for (let i = 9; i < 12; i++) {
        m[12 + i - 9] = parseFiniteNumber(tokens[i], context, `transform[${i}]`);
    }
    // 行向量 4×3 + 隐式最后一列 (0, 0, 0, 1)
    m[3] = 0;
    m[7] = 0;
    m[11] = 0;
    m[15] = 1;
    return m;
}

/**
 * 解析 `#RRGGBB` 或 `#RRGGBBAA` 颜色为 RGBA 分量与十六进制字符串。
 * @param raw 颜色属性原文。
 * @param context 错误上下文。
 * @param label 属性名（用于错误信息）。
 * @returns 解析得到的颜色对象。
 */
function parseColor(raw: string | undefined, context: string, label: string): RgbaColor {
    if (raw === undefined) fail(context, `缺少颜色属性 ${label}。`);
    const text = raw.trim();
    const match = COLOR_PATTERN.exec(text);
    if (!match) {
        fail(context, `非法颜色 ${label}="${raw}"；应为 #RRGGBB 或 #RRGGBBAA。`);
    }
    const rgb = match[1];
    const alphaHex = match[2] ?? "FF";
    const r = Number.parseInt(rgb.slice(0, 2), 16) / 255;
    const g = Number.parseInt(rgb.slice(2, 4), 16) / 255;
    const b = Number.parseInt(rgb.slice(4, 6), 16) / 255;
    const a = Number.parseInt(alphaHex, 16) / 255;
    return { r, g, b, a, hex: `#${rgb.toUpperCase()}${alphaHex.toUpperCase()}` };
}

/**
 * 判断对象是否拥有自有属性（不受原型链影响）。
 * @param target 待检查的对象。
 * @param key 属性键名。
 * @returns 拥有自有属性时返回 true。
 */
function hasOwn(target: object, key: string): boolean {
    return Object.prototype.hasOwnProperty.call(target, key);
}

/**
 * 以自有可枚举属性安全写入键值（避免 `__proto__` 等键污染原型）。
 * @param target 目标对象。
 * @param key 属性键名。
 * @param value 写入的值。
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
 * 为新材料分配唯一名称：优先使用基名，重名时追加 ` (n)` 后缀。
 * @param state 解析状态（读取已注册材质与计数）。
 * @param requestedBaseName 期望的材质基名。
 * @param context 错误上下文。
 * @returns 未被占用的材质名称。
 */
function allocateMaterialName(state: ParserState, requestedBaseName: string, context: string): string {
    const baseName = requestedBaseName.trim() || "material";
    if (state.materialCount >= LIMITS.maxMaterials) {
        fail(context, `材质总数超过限制 ${LIMITS.maxMaterials}。`);
    }
    const model = state.model;
    let name: string;
    if (!hasOwn(model.materials, baseName)) {
        name = baseName;
        if (!state.nextMaterialSuffix.has(baseName)) {
            state.nextMaterialSuffix.set(baseName, 2);
        }
    } else {
        // 按基名缓存下一个候选后缀；每个被跳过的名称只会被探测一次，均摊 O(1)。
        let suffix = state.nextMaterialSuffix.get(baseName) ?? 2;
        do {
            name = `${baseName} (${suffix++})`;
        } while (hasOwn(model.materials, name));
        state.nextMaterialSuffix.set(baseName, suffix);
    }
    return name;
}

interface MaterialRegistration {
    /** 材质的基础颜色（sRGB + alpha）。 */
    color: RgbaColor;
    /** 漫反射贴图（如 texture2dgroup 或合成纹理）。 */
    diffuseMap?: TextureMap;
    /** 附加的 PBR 贴图（高光、粗糙度、金属度）。 */
    extraMaps?: Partial<Record<"specularMap" | "roughnessMap" | "metallicMap", TextureMap>>;
    /** 附加到 Material 对象上的扩展字段（pbr、composite 等）。 */
    extra?: Record<string, any>;
}

/**
 * 注册材质到模型（含颜色、贴图与扩展字段），并返回最终名称。
 * @param state 解析状态（写入模型材质表并累加计数）。
 * @param requestedBaseName 期望的材质基名。
 * @param data 材质注册数据（颜色、贴图与扩展字段）。
 * @param context 错误上下文。
 * @returns 实际注册的材质名称。
 */
function registerMaterial(state: ParserState, requestedBaseName: string, data: MaterialRegistration, context: string): string {
    const name = allocateMaterialName(state, requestedBaseName, context);
    const model = state.model;
    const material: Material = {
        name,
        diffuse: new Vector3(data.color.r, data.color.g, data.color.b),
        opacity: data.color.a
    };
    const textureMaps: TextureMap[] = [];
    if (data.diffuseMap) {
        material.diffuseMap = data.diffuseMap;
        textureMaps.push(data.diffuseMap);
    }
    if (data.extraMaps) {
        for (const key of Object.keys(data.extraMaps) as Array<"specularMap" | "roughnessMap" | "metallicMap">) {
            const map = data.extraMaps[key];
            if (!map) continue;
            material[key] = map;
            if (!textureMaps.includes(map)) textureMaps.push(map);
        }
    }
    if (textureMaps.length > 0) material.textures = textureMaps;
    if (data.extra) {
        for (const [key, value] of Object.entries(data.extra)) {
            if (value !== undefined) (material as any)[key] = value;
        }
    }
    setOwn(model.materials, name, material);
    state.materialCount++;
    return name;
}

/**
 * 按给定颜色注册一个材质并返回其唯一名称。
 * @param state 解析状态。
 * @param requestedBaseName 期望的材质基名。
 * @param color 材质颜色。
 * @param context 错误上下文。
 * @returns 实际注册的材质名称。
 */
function addUniqueMaterial(state: ParserState, requestedBaseName: string, color: RgbaColor, context: string): string {
    return registerMaterial(state, requestedBaseName, { color }, context);
}

/**
 * 读取 part 字节：如经 Secure Content 加密则先按 Key Store 解密（并缓存），否则直接读取 ZIP 条目。
 * 返回 undefined 表示缺少密钥且 options.onMissingSecureContentKey="skip" 主动跳过。
 * @param state 解析状态（提供 ZIP 与 Secure Content 管理器）。
 * @param partName 要读取的 part 路径。
 */
function readPartBytes(state: ParserState, partName: string): Uint8Array | undefined {
    const entry = state.zip.lookup(partName);
    const actual = entry ? normalizeZipPath(entry.fullName) : normalizeZipPath(partName);
    const decrypted = state.secureContent.decryptPartIfEncrypted(actual);
    if (decrypted === null) return undefined;
    if (decrypted !== undefined) return decrypted;
    return state.zip.readView(actual);
}

/**
 * 读取（必要时解密）并解析 XML part。
 * @param state 解析状态。
 * @param partName part 路径。
 * @returns 解析后的 XML 根元素。
 */
function parseXmlPart(state: ParserState, partName: string): XmlElement {
    let bytes: Uint8Array | undefined;
    try {
        bytes = readPartBytes(state, partName);
    } catch (error) {
        if (error instanceof Error && error.message.includes("ThreeMFLoader: secure content:")) {
            throw error;
        }
        fail(`part "${partName}"`, `读取 ZIP 条目失败: ${describeError(error)}`);
    }
    if (bytes === undefined) {
        fail(`part "${partName}"`, "part 已通过 Secure Content 加密但缺少可用密钥，且 options.onMissingSecureContentKey=\"skip\" 要求跳过。");
    }
    let text: string;
    try {
        text = decodeText(bytes!);
    } catch (error) {
        fail(`part "${partName}"`, `文本解码失败: ${describeError(error)}`);
    }
    try {
        return parseXmlCompact(text!, true);
    } catch (error) {
        fail(`part "${partName}"`, `XML 解析失败: ${describeError(error)}`);
    }
}

/**
 * 直接读取并解析 ZIP 中的 XML 条目（不经过 Secure Content 解密）。
 * @param zip 3MF ZIP 读取器。
 * @param partName 条目路径。
 * @returns 解析后的 XML 根元素。
 */
function parseRawXmlEntry(zip: ThreeMFZipReader, partName: string): XmlElement {
    let bytes: Uint8Array;
    try {
        bytes = zip.readView(partName);
    } catch (error) {
        fail(`part "${partName}"`, `读取 ZIP 条目失败: ${describeError(error)}`);
    }
    try {
        return parseXmlCompact(decodeText(bytes), true);
    } catch (error) {
        fail(`part "${partName}"`, `XML 解析失败: ${describeError(error)}`);
    }
}

/**
 * 查找根 3D model part：优先使用 `_rels/.rels` 的 3dmodel 关系，回退 `3D/3dmodel.model`。
 * @param zip 3MF ZIP 读取器。
 * @returns 根 model part 的包内路径。
 */
function findRootModelPart(zip: ThreeMFZipReader): string {
    if (zip.has("_rels/.rels")) {
        const entry = zip.lookup("_rels/.rels");
        const actualName = entry ? normalizeZipPath(entry.fullName) : "_rels/.rels";
        const rels = parseRawXmlEntry(zip, actualName);
        if (rels.localName !== "Relationships") {
            fail(`part "${actualName}"`, `根元素应为 Relationships，实际为 <${rels.name}>。`);
        }
        for (const rel of rels.children) {
            if (rel.localName !== "Relationship") continue;
            const type = attr(rel, "Type") ?? "";
            const targetMode = (attr(rel, "TargetMode") ?? "").trim().toLowerCase();
            if (!type.toLowerCase().includes("3dmodel") || targetMode === "external") continue;
            const target = attr(rel, "Target");
            if (!target || !target.trim()) continue;
            const candidate = resolveOpcTarget("", target.trim());
            const modelEntry = zip.lookup(candidate);
            if (modelEntry) return normalizeZipPath(modelEntry.fullName);
        }
    }
    const fallback = zip.lookup("3D/3dmodel.model");
    if (fallback) return normalizeZipPath(fallback.fullName);
    fail("包根", "未找到 3D model part：_rels/.rels 无可用 3dmodel 关系，且回退路径 3D/3dmodel.model 不存在。");
}

/**
 * 把引用路径按 OPC 规则解析为包内实际存在的 part 路径。
 * @param state 解析状态。
 * @param sourcePart 发起引用的 part 路径（用于相对路径解析）。
 * @param rawPath 引用路径原文。
 * @param context 错误上下文。
 * @returns 存在的规范化 part 路径。
 */
function resolveReferencedPart(state: ParserState, sourcePart: string, rawPath: string, context: string): string {
    const target = rawPath.trim();
    if (!target) fail(context, "p:path 不能为空。");
    const candidate = resolveOpcTarget(sourcePart, target);
    const entry = state.zip.lookup(candidate);
    if (!entry) {
        fail(context, `引用的模型 part 不存在: "${rawPath}"（解析为 "${candidate}"）。`);
    }
    return normalizeZipPath(entry.fullName);
}

/**
 * 收集根 `<model>` 的直接 `<metadata>` 子元素，区分核心键与厂商键。
 * @param root model 根元素。
 * @returns 分类后的根元数据。
 */
function parseRootMetadata(root: XmlElement): RootMetadata {
    const metadata: RootMetadata = { known: {}, vendor: {}, all: {} };
    for (const element of findXmlChildren(root, "metadata")) {
        const nameRaw = attr(element, "name");
        if (nameRaw === undefined || !nameRaw.trim()) {
            fail("model metadata", `<metadata> 缺少 name 属性。`);
        }
        const name = nameRaw.trim();
        const value = getXmlText(element);
        setOwn(metadata.all, name, value);
        const colon = name.indexOf(":");
        if (colon >= 0) {
            setOwn(metadata.vendor, name, value);
        } else {
            const key = name.charAt(0).toLowerCase() + name.slice(1);
            setOwn(metadata.known, key, value);
        }
    }
    return metadata;
}

/**
 * 收集根元素上的 xmlns 前缀声明。
 * @param root model 根元素。
 * @returns 前缀到命名空间 URI 的映射（默认命名空间前缀为空字符串）。
 */
function parseRootNamespaces(root: XmlElement): Map<string, string> {
    const namespaces = new Map<string, string>();
    for (const [key, rawValue] of Object.entries(root.attributes)) {
        if (key === "xmlns") {
            namespaces.set("", rawValue.trim());
        } else if (key.startsWith("xmlns:")) {
            const prefix = key.slice(6);
            if (prefix) namespaces.set(prefix, rawValue.trim());
        }
    }
    return namespaces;
}

/**
 * 校验 3MF model 根元素的 requiredextensions（空格分隔前缀）。
 * 每个必需前缀必须在根元素上通过 xmlns 声明，且绑定到加载器完整支持的命名空间；
 * 否则立即抛错，确保 MUST NOT process 的语义。
 * @param root model 根元素。
 * @param context 错误上下文。
 */
function validateRequiredExtensions(root: XmlElement, context: string): RequiredExtensions | undefined {
    const raw = attr(root, "requiredextensions");
    if (raw === undefined) return undefined;
    const prefixes = raw.trim().split(/\s+/).filter(Boolean);
    if (prefixes.length === 0) return { raw, resolved: [] };
    const namespaces = parseRootNamespaces(root);
    const resolved: Array<{
        /** 解析后的必需扩展前缀。 */
        prefix: string;
        /** 该前缀绑定到的命名空间 URI。 */
        namespace: string
    }> = [];
    const seen = new Set<string>();
    for (const prefix of prefixes) {
        if (seen.has(prefix)) continue;
        seen.add(prefix);
        if (!namespaces.has(prefix)) {
            fail(
                context,
                `requiredextensions 声明了必需扩展前缀 "${prefix}"，但 <model> 的 xmlns 中未声明该前缀（缺少 xmlns:${prefix}）。`
            );
        }
        const namespace = namespaces.get(prefix)!;
        if (!SUPPORTED_REQUIRED_EXTENSION_NAMESPACES.has(namespace)) {
            fail(
                context,
                `必需扩展前缀 "${prefix}" 绑定的命名空间 "${namespace}" 不受支持；当前支持 Core、Production、Materials、BeamLattice、BeamLattice Balls、Slice、Production Alternatives、Secure Content 与 Triangle Sets 命名空间。`
            );
        }
        resolved.push({ prefix, namespace });
    }
    return { raw, resolved };
}

/**
 * 收集元素上不在已知集合中的扩展属性（忽略 xmlns 声明）。
 * @param element 待检查的 XML 元素。
 * @param knownNames 已处理的属性局部名集合。
 * @returns 扩展属性映射；没有扩展属性时返回 undefined。
 */
function collectExtraAttributes(element: XmlElement, knownNames: ReadonlySet<string>): Record<string, string> | undefined {
    const extra: Record<string, string> = {};
    let any = false;
    for (const [key, value] of Object.entries(element.attributes)) {
        if (key === "xmlns" || key.startsWith("xmlns:")) continue;
        const colon = key.indexOf(":");
        const local = colon >= 0 ? key.slice(colon + 1) : key;
        if (knownNames.has(local)) continue;
        setOwn(extra, key, value);
        any = true;
    }
    return any ? extra : undefined;
}

/**
 * 解析以空白分隔的浮点数列表；属性缺失时返回 undefined。
 * @param raw 属性原文。
 * @param context 错误上下文。
 * @param label 列表名（用于错误信息）。
 * @returns 数值数组，或 undefined。
 */
function parseFiniteNumberList(raw: string | undefined, context: string, label: string): number[] | undefined {
    if (raw === undefined) return undefined;
    const trimmed = raw.trim();
    if (!trimmed) return [];
    const tokens = trimmed.split(/\s+/);
    return tokens.map((token, index) => parseFiniteNumber(token, context, `${label}[${index}]`));
}

/**
 * 解析以空白分隔的资源 id 列表。
 * @param raw 属性原文。
 * @param context 错误上下文。
 * @param label 列表名（用于错误信息）。
 * @returns 资源 id 数组。
 */
function parseResourceIdList(raw: string | undefined, context: string, label: string): number[] {
    if (raw === undefined) fail(context, `缺少属性 ${label}。`);
    const trimmed = raw.trim();
    if (!trimmed) return [];
    return trimmed.split(/\s+/).map((token, index) => parseResourceId(token, context, `${label}[${index}]`));
}

/**
 * 解析以空白分隔的资源索引列表。
 * @param raw 属性原文。
 * @param context 错误上下文。
 * @param label 列表名（用于错误信息）。
 * @returns 资源索引数组。
 */
function parseResourceIndexList(raw: string | undefined, context: string, label: string): number[] {
    if (raw === undefined) fail(context, `缺少属性 ${label}。`);
    const trimmed = raw.trim();
    if (!trimmed) return [];
    return trimmed.split(/\s+/).map((token, index) => parseResourceIndex(token, context, `${label}[${index}]`));
}

/**
 * 把 sRGB 通道值转换为线性值。
 * @param c sRGB 通道值（通常为 0..1）。
 * @returns 线性通道值。
 */
function srgbChannelToLinear(c: number): number {
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/**
 * 把线性通道值转换为 sRGB（先截断到 0..1）。
 * @param c 线性通道值。
 * @returns sRGB 通道值。
 */
function linearChannelToSrgb(c: number): number {
    const clamped = Math.max(0, Math.min(1, c));
    return clamped <= 0.0031308 ? clamped * 12.92 : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
}

/**
 * 由 0..1 的 RGBA 分量构造颜色对象并生成大写十六进制字符串。
 * @param r 红色分量。
 * @param g 绿色分量。
 * @param b 蓝色分量。
 * @param a Alpha 分量。
 * @returns 截断后的 RGBA 颜色对象。
 */
function rgbaFromChannels(r: number, g: number, b: number, a: number): RgbaColor {
    const clamp01 =
        /**
         * 把数值限制在 0..1 之间。
         * @param x 待截断的数值。
         * @returns 截断后的数值。
         */
        (x: number): number => Math.max(0, Math.min(1, x));
    const cr = clamp01(r), cg = clamp01(g), cb = clamp01(b), ca = clamp01(a);
    const toHex =
        /**
         * 把 0..1 分量转为两位大写十六进制文本。
         * @param x 待转换的分量。
         * @returns 两位十六进制字符串。
         */
        (x: number): string => Math.round(x * 255).toString(16).padStart(2, "0").toUpperCase();
    return {
        r: cr,
        g: cg,
        b: cb,
        a: ca,
        hex: `#${toHex(cr)}${toHex(cg)}${toHex(cb)}${toHex(ca)}`
    };
}

/**
 * 在线性 RGB 空间按权重混合颜色（alpha 线性加权）。
 * @param components 各颜色分量及其权重。
 * @returns 混合后的颜色。
 */
function mixColorsLinear(components: Array<{
    /** 成分颜色。 */
    color: RgbaColor;
    /** 该成分的混合权重。 */
    weight: number
}>): RgbaColor {
    let r = 0, g = 0, b = 0, a = 0, total = 0;
    for (const { color, weight } of components) {
        total += weight;
        r += srgbChannelToLinear(color.r) * weight;
        g += srgbChannelToLinear(color.g) * weight;
        b += srgbChannelToLinear(color.b) * weight;
        a += color.a * weight;
    }
    if (total <= 0) return rgbaFromChannels(1, 1, 1, 1);
    return rgbaFromChannels(
        linearChannelToSrgb(r / total),
        linearChannelToSrgb(g / total),
        linearChannelToSrgb(b / total),
        a / total
    );
}

/**
 * 按 blendmethods 在线性 RGB/alpha 上混合多个图层颜色。
 * @param layers 按图层顺序排列的颜色（缺省视为无颜色）。
 * @param methods 相邻图层间的混合方式。
 * @returns 混合后的颜色。
 */
function blendMultiColors(layers: Array<{
    /** 该图层的颜色（若提供）。 */
    color?: RgbaColor
}>, methods: BlendMethod[]): RgbaColor {
    let hasColor = false;
    let r = 1, g = 1, b = 1, a = 1;
    for (let j = 0; j < layers.length; j++) {
        const color = layers[j].color;
        if (!color) continue;
        const lr = srgbChannelToLinear(color.r);
        const lg = srgbChannelToLinear(color.g);
        const lb = srgbChannelToLinear(color.b);
        const la = color.a;
        if (!hasColor) {
            r = lr; g = lg; b = lb; a = la;
            hasColor = true;
            continue;
        }
        const method = j > 0 ? (methods[j - 1] ?? "mix") : "mix";
        if (method === "multiply") {
            r = lr * r;
            g = lg * g;
            b = lb * b;
            a = la * a;
        } else {
            r = lr * la + r * (1 - la);
            g = lg * la + g * (1 - la);
            b = lb * la + b * (1 - la);
            a = la + a * (1 - la);
        }
    }
    if (!hasColor) return rgbaFromChannels(1, 1, 1, 1);
    return rgbaFromChannels(
        linearChannelToSrgb(r),
        linearChannelToSrgb(g),
        linearChannelToSrgb(b),
        a
    );
}

interface SampledLayerColor {
    /** 红色分量（sRGB，0..1）。 */
    r: number;
    /** 绿色分量（sRGB，0..1）。 */
    g: number;
    /** 蓝色分量（sRGB，0..1）。 */
    b: number;
    /** Alpha 分量（线性，0..1）。 */
    a: number;
}

/**
 * 把数值截断到 0..1。
 * @param value 待截断的数值。
 * @returns 截断后的数值。
 */
function clampUnit(value: number): number {
    return Math.max(0, Math.min(1, value));
}

/**
 * 按 Materials Extension 5.1 在 linear RGB + alpha 上执行 mix/multiply 混合。
 * @param layers 按图层顺序排列的采样颜色（缺省表示该层无颜色）。
 * @param methods 相邻图层间的混合方式列表。
 */
function blendLinearRgbaLayers(
    layers: Array<SampledLayerColor | undefined>,
    methods: BlendMethod[]
): {
    /** 混合后的红色分量（sRGB，0..1）。 */
    r: number;
    /** 混合后的绿色分量（sRGB，0..1）。 */
    g: number;
    /** 混合后的蓝色分量（sRGB，0..1）。 */
    b: number;
    /** 混合后的 alpha（0..1）。 */
    a: number
} {
    let has = false;
    let ar = 1, ag = 1, ab = 1, aa = 1;
    for (let j = 0; j < layers.length; j++) {
        const layer = layers[j];
        if (!layer) continue;
        const lr = srgbChannelToLinear(clampUnit(layer.r));
        const lg = srgbChannelToLinear(clampUnit(layer.g));
        const lb = srgbChannelToLinear(clampUnit(layer.b));
        const la = clampUnit(layer.a);
        if (!has) {
            ar = lr; ag = lg; ab = lb; aa = la;
            has = true;
            continue;
        }
        const method = j > 0 ? (methods[j - 1] ?? "mix") : "mix";
        if (method === "multiply") {
            ar *= lr; ag *= lg; ab *= lb; aa *= la;
        } else {
            ar = lr * la + ar * (1 - la);
            ag = lg * la + ag * (1 - la);
            ab = lb * la + ab * (1 - la);
            aa = la + aa * (1 - la);
        }
    }
    if (!has) return { r: 1, g: 1, b: 1, a: 1 };
    return {
        r: linearChannelToSrgb(clampUnit(ar)),
        g: linearChannelToSrgb(clampUnit(ag)),
        b: linearChannelToSrgb(clampUnit(ab)),
        a: clampUnit(aa)
    };
}

/**
 * 在指定 UV 处采样一个 multiproperties 图层的颜色（纹理或常量）。
 * @param state 解析状态（用于按需加载纹理）。
 * @param layer 待采样的图层。
 * @param layerIndex 图层下标（0 为基层，基层的 none 平铺按 clamp 处理并忽略 alpha）。
 * @param u U 纹理坐标。
 * @param v V 纹理坐标。
 * @returns 采样得到的颜色；该层无颜色时返回 undefined。
 */
function sampleMultiLayerAt(
    state: ParserState,
    layer: MultiLayerValue,
    layerIndex: number,
    u: number,
    v: number
): SampledLayerColor | undefined {
    if (layer.texture) {
        const texture = layer.texture.texture;
        ensureTextureLoaded(state, texture);
        if (!texture.decoded) return undefined;
        const isBase = layerIndex === 0;
        let tileStyleU: ImageTileStyle = texture.tileStyleU;
        let tileStyleV: ImageTileStyle = texture.tileStyleV;
        // 规范：tilestyle=none 作为单独属性或 multi 基层时忽略 alpha，行为等同 clamp。
        if (isBase && tileStyleU === "none") tileStyleU = "clamp";
        if (isBase && tileStyleV === "none") tileStyleV = "clamp";
        const sample = sampleDecodedImage(texture.decoded, u, v, {
            tileStyleU,
            tileStyleV,
            filter: texture.filter as "auto" | "linear" | "nearest"
        });
        return { r: sample.r, g: sample.g, b: sample.b, a: isBase ? 1 : sample.a };
    }
    if (layer.color) {
        return { r: layer.color.r, g: layer.color.g, b: layer.color.b, a: layer.color.a };
    }
    return undefined;
}

/**
 * multiproperties 的逐像素合成与参考采样：
 * - 颜色图层为常量 RGBA；纹理图层按 uv 采样其解码图像（含平铺/过滤/alpha）；
 * - 按 blendmethods 在线性 RGB 与 alpha 上混合，输出合成 PNG 字节（base color + alpha）并求值参考色。
 * - 缺失/损坏纹理图层会被跳过并记录原因；全部纹理层不可解码时不生成合成纹理（回退到颜色图层混合）。
 * @param state 解析状态（读取选项与取消信号）。
 * @param part 所属 model part。
 * @param group 所属 multiproperties 组。
 * @param multi multiproperties 的解析数据（含混合方式）。
 * @param entry 待处理的 `<multi>` 条目。
 * @param entryIndex 该条目在组内的下标（用于命名合成纹理）。
 */
function bakeMultiPropertiesEntry(
    state: ParserState,
    part: ModelPart,
    group: MaterialGroup,
    multi: MultiPropertiesData,
    entry: MultiEntryData,
    entryIndex: number
): {
    /** 参考采样得到的混合颜色（sRGB）。 */
    color: RgbaColor;
    /** 参考采样的 alpha（不透明度）。 */
    opacity: number;
    /** 合成纹理结果（仅在至少一个纹理层可解码且未禁用合成时提供）。 */
    baked?: NonNullable<MultiEntryData["bakedTexture"]>;
    /** 逐层的解码/颜色摘要，用于元数据输出。 */
    layersMeta: Array<Record<string, any>>
} {
    const methods = multi.blendMethods;
    let firstDecodedTexture: TextureResource | undefined;
    let referenceU = 0.5;
    let referenceV = 0.5;
    let refSet = false;
    const layerSamples: Array<{
        /** 图层下标。 */
        layerIndex: number;
        /** 图层属性组类型。 */
        kind: string;
        /** 颜色图层的颜色十六进制值。 */
        colorHex?: string;
        /** 纹理图层的解析后文件路径。 */
        file?: string;
        /** 该纹理图层是否成功解码。 */
        decoded: boolean;
        /** 纹理解码错误信息。 */
        error?: string
    }> = [];
    for (let j = 0; j < entry.layers.length; j++) {
        const layer = entry.layers[j];
        const meta: {
            /** 图层下标。 */
            layerIndex: number;
            /** 图层属性组类型。 */
            kind: string;
            /** 颜色图层的颜色十六进制值。 */
            colorHex?: string;
            /** 纹理图层的解析后文件路径。 */
            file?: string;
            /** 纹理图层是否成功解码。 */
            decoded: boolean;
            /** 纹理解码错误信息。 */
            error?: string
        } = {
            layerIndex: j,
            kind: layer.kind,
            decoded: true
        };
        if (layer.color) meta.colorHex = layer.color.hex;
        if (layer.texture) {
            const texture = layer.texture.texture;
            ensureTextureLoaded(state, texture);
            meta.file = texture.resolvedPath;
            meta.decoded = Boolean(texture.decoded);
            if (texture.decodeError) meta.error = texture.decodeError;
            if (texture.decoded) {
                if (!firstDecodedTexture) firstDecodedTexture = texture;
                if (!refSet) {
                    referenceU = layer.texture.uv.u;
                    referenceV = layer.texture.uv.v;
                    refSet = true;
                }
            }
        }
        layerSamples.push(meta);
    }
    const referenceLayers = entry.layers.map((layer, j) => sampleMultiLayerAt(state, layer, j, referenceU, referenceV));
    const reference = blendLinearRgbaLayers(referenceLayers, methods);
    const color = rgbaFromChannels(reference.r, reference.g, reference.b, reference.a);
    if (!firstDecodedTexture) {
        return { color, opacity: reference.a, layersMeta: layerSamples };
    }
    if (state.options.bakeMultiPropertiesTextures === false) {
        return { color, opacity: reference.a, layersMeta: layerSamples };
    }
    const sourceFiles = entry.layers
        .filter(layer => layer.texture)
        .map(layer => layer.texture!.texture.resolvedPath);
    const srcW = firstDecodedTexture.decoded!.width;
    const srcH = firstDecodedTexture.decoded!.height;
    const maxSide = Math.max(1, Math.min(2048, Math.floor(state.options.maxBakedTextureSize ?? 256)));
    const scale = Math.min(1, maxSide / Math.max(srcW, srcH));
    const width = Math.max(1, Math.round(srcW * scale));
    const height = Math.max(1, Math.round(srcH * scale));
    const data = new Uint8Array(width * height * 4);
    // 若所有图层为常量颜色图层，也允许生成 1x1 合成纹理以统一消费端行为。
    for (let y = 0; y < height; y++) {
        const v = (y + 0.5) / height;
        for (let x = 0; x < width; x++) {
            if (((y * width + x) & 1023) === 0) throwIfAborted(state.options.signal);
            const u = (x + 0.5) / width;
            const layers = entry.layers.map((layer, j) => sampleMultiLayerAt(state, layer, j, u, v));
            const blended = blendLinearRgbaLayers(layers, methods);
            const dst = (y * width + x) * 4;
            data[dst] = Math.round(clampUnit(blended.r) * 255);
            data[dst + 1] = Math.round(clampUnit(blended.g) * 255);
            data[dst + 2] = Math.round(clampUnit(blended.b) * 255);
            data[dst + 3] = Math.round(clampUnit(blended.a) * 255);
        }
    }
    const pngBytes = encodePngRgba({ width, height, data });
    const map = createBakedTextureMap(firstDecodedTexture, pngBytes, width, height, group.id, entryIndex, sourceFiles);
    const baked = {
        texture: firstDecodedTexture,
        map,
        width,
        height,
        color,
        opacity: reference.a,
        referenceU,
        referenceV,
        layerSamples
    };
    return { color, opacity: reference.a, baked, layersMeta: layerSamples };
}

/**
 * 解析纹理平铺方式（wrap、mirror、clamp、none），缺省为 wrap。
 * @param raw 属性原文。
 * @param context 错误上下文。
 * @param label 属性名（用于错误信息）。
 * @returns 平铺方式。
 */
function parseTileStyle(raw: string | undefined, context: string, label: string): TileStyle {
    if (raw === undefined) return "wrap";
    const value = raw.trim();
    if (value === "wrap" || value === "mirror" || value === "clamp" || value === "none") return value;
    fail(context, `非法 ${label}="${raw}"；允许值: wrap、mirror、clamp、none。`);
}

/**
 * 解析 `<texture2d>` 元素为纹理资源描述。
 * @param part 所属 model part。
 * @param element `<texture2d>` 元素。
 * @param id 纹理资源 id。
 * @returns 纹理资源描述。
 */
function parseTex2dResource(part: ModelPart, element: XmlElement, id: number): TextureResource {
    const context = `part "${part.path}" <texture2d> id=${id}`;
    const rawPath = requiredAttr(element, "path", context).trim();
    if (!rawPath) fail(context, "texture2d path 不能为空。");
    const contentType = requiredAttr(element, "contenttype", context).trim().toLowerCase();
    if (contentType !== "image/png" && contentType !== "image/jpeg") {
        fail(context, `不支持的 texture2d contenttype="${contentType}"；允许值: image/png、image/jpeg。`);
    }
    const tileStyleU = parseTileStyle(attr(element, "tilestyleu"), context, "tilestyleu");
    const tileStyleV = parseTileStyle(attr(element, "tilestylev"), context, "tilestylev");
    const filterRaw = attr(element, "filter");
    const filter = filterRaw === undefined ? "auto" : filterRaw.trim();
    if (filter !== "auto" && filter !== "linear" && filter !== "nearest") {
        fail(context, `非法 texture2d filter="${filterRaw}"；允许值: auto、linear、nearest。`);
    }
    let resolvedPath: string;
    if (isDataUri(rawPath)) {
        resolvedPath = rawPath;
    } else {
        resolvedPath = resolveOpcTarget(part.path, rawPath);
    }
    return {
        id,
        partPath: part.path,
        rawPath,
        resolvedPath,
        contentType,
        tileStyleU,
        tileStyleV,
        filter,
        loaded: false,
        missing: false,
        fromArchive: false
    };
}

/**
 * 按需加载纹理字节：从 data URI、ZIP 或外部资源解析器读取并解码。
 * @param state 解析状态。
 * @param texture 待加载的纹理资源。
 */
function ensureTextureLoaded(state: ParserState, texture: TextureResource): void {
    if (texture.loaded || texture.missing) return;
    texture.loaded = true;
    throwIfAborted(state.options.signal);
    if (isDataUri(texture.rawPath)) {
        try {
            texture.bytes = decodeDataUri(texture.rawPath).data;
            texture.resolvedPath = texture.rawPath;
            texture.fromArchive = false;
        } catch (error) {
            fail(`part "${texture.partPath}" texture2d id=${texture.id}`, `解码 data URI 失败: ${describeError(error)}`);
        }
        decodeTextureImage(state, texture);
        return;
    }
    const canonical = resolveOpcTarget(texture.partPath, texture.rawPath);
    const entry = state.zip.lookup(canonical);
    if (entry) {
        texture.resolvedPath = normalizeZipPath(entry.fullName);
        try {
            const bytes = readPartBytes(state, texture.resolvedPath);
            if (bytes === undefined) {
                texture.loaded = false;
                texture.missing = true;
                texture.decodeError = "Secure Content: 缺少密钥且 onMissingSecureContentKey=\"skip\"，纹理已跳过。";
                state.textureDecodeErrors.push({
                    partPath: texture.partPath,
                    textureId: texture.id,
                    path: texture.resolvedPath,
                    error: texture.decodeError
                });
                return;
            }
            texture.bytes = bytes;
        } catch (error) {
            fail(`part "${texture.partPath}" texture2d id=${texture.id}`, `读取纹理 part "${texture.resolvedPath}" 失败: ${describeError(error)}`);
        }
        texture.fromArchive = true;
        decodeTextureImage(state, texture);
        return;
    }
    // 包内缺失时允许通过 parse()/load() 的 resources / resolveResource 提供字节（如外部引用/内存包）。
    const external = lookupResourceSync(texture.rawPath, state.options, state.baseUrl, true) ??
        (canonical !== texture.rawPath ? lookupResourceSync(canonical, state.options, state.baseUrl, true) : undefined);
    if (external !== undefined) {
        texture.bytes = resourceToBytes(external);
        texture.resolvedPath = canonical;
        texture.fromArchive = false;
        decodeTextureImage(state, texture);
        return;
    }
    texture.loaded = false;
    texture.resolvedPath = canonical;
    texture.missing = true;
    state.missingTextureParts.push({
        partPath: texture.partPath,
        textureId: texture.id,
        path: texture.rawPath,
        resolvedPath: canonical
    });
}

/**
 * 解码纹理像素（PNG/JPEG）。损坏/缺失图像不抛错：记录 decodeError 到纹理与 metadata.textureDecodeErrors。
 * @param state 解析状态（读取解码选项并收集错误）。
 * @param texture 待解码的纹理资源。
 */
function decodeTextureImage(state: ParserState, texture: TextureResource): void {
    if (texture.decodedAttempted) return;
    texture.decodedAttempted = true;
    if (!texture.bytes || texture.bytes.length === 0) {
        texture.decodeError = "纹理字节为空。";
        state.textureDecodeErrors.push({
            partPath: texture.partPath,
            textureId: texture.id,
            path: texture.resolvedPath,
            error: texture.decodeError
        });
        return;
    }
    if (state.options.decodeTextures === false) return;
    try {
        texture.decoded = decodeImageData(texture.bytes, texture.contentType, {
            maxPixels: state.options.maxImagePixels ?? 64 * 1024 * 1024
        });
    } catch (error) {
        texture.decodeError = describeError(error);
        state.textureDecodeErrors.push({
            partPath: texture.partPath,
            textureId: texture.id,
            path: texture.resolvedPath,
            error: texture.decodeError
        });
    }
}

/**
 * 为纹理创建材质用的 TextureMap（含包装模式、过滤与解码信息）。
 * @param state 解析状态。
 * @param texture 纹理资源。
 * @param [role] 纹理角色（如 diffuse、specular、metallic）。
 * @returns 纹理映射对象。
 */
function createTextureMap(state: ParserState, texture: TextureResource, role: string = "diffuse"): TextureMap {
    ensureTextureLoaded(state, texture);
    const mapWrap =
        /**
         * 把 3MF 平铺方式映射为 TextureMap 的 wrapMode 字符串。
         * @param style 3MF 平铺方式。
         * @returns repeat、mirror 或 clamp。
         */
        (style: TileStyle): string => style === "wrap" ? "repeat" : style === "mirror" ? "mirror" : "clamp";
    const map: TextureMap = {
        file: texture.resolvedPath,
        textureType: role,
        wrapModeU: mapWrap(texture.tileStyleU),
        wrapModeV: mapWrap(texture.tileStyleV)
    };
    if (texture.bytes) map.embeddedContent = texture.bytes;
    const options: Record<string, any> = {
        colorspace: "srgb",
        tileStyleU: texture.tileStyleU,
        tileStyleV: texture.tileStyleV,
        filter: texture.filter,
        contentType: texture.contentType
    };
    if (texture.tileStyleU === "clamp" || texture.tileStyleU === "none" ||
        texture.tileStyleV === "clamp" || texture.tileStyleV === "none") {
        options.clamp = true;
    }
    map.options = options as TextureMap["options"];
    const anyMap = map as any;
    anyMap.tileStyleU = texture.tileStyleU;
    anyMap.tileStyleV = texture.tileStyleV;
    anyMap.filter = texture.filter;
    anyMap.contentType = texture.contentType;
    anyMap.threeMfTextureId = texture.id;
    if (texture.decoded) {
        anyMap.decoded = true;
        anyMap.imageWidth = texture.decoded.width;
        anyMap.imageHeight = texture.decoded.height;
    } else if (texture.decodeError) {
        anyMap.decoded = false;
        anyMap.decodeError = texture.decodeError;
    }
    return map;
}

/**
 * 创建 multiproperties 逐像素合成后的合成纹理 TextureMap（PNG 字节内嵌，不伪造原文件）。
 * @param texture 首个已解码纹理资源（提供 id 作为来源标记）。
 * @param pngBytes 合成后的 PNG 字节。
 * @param width 合成纹理宽度。
 * @param height 合成纹理高度。
 * @param groupId multiproperties 组 id。
 * @param entryIndex 组内条目下标。
 * @param sourceTextureFiles 参与合成的源纹理文件路径。
 */
function createBakedTextureMap(
    texture: TextureResource,
    pngBytes: Uint8Array,
    width: number,
    height: number,
    groupId: number,
    entryIndex: number,
    sourceTextureFiles: string[]
): TextureMap {
    const file = `3mf-baked://multi_${groupId}_${entryIndex}.png`;
    const map: TextureMap = {
        file,
        textureType: "diffuse",
        wrapModeU: "repeat",
        wrapModeV: "repeat",
        embeddedContent: pngBytes,
        options: {
            colorspace: "srgb",
            clamp: false,
            bakeWidth: width,
            bakeHeight: height,
            sourceTextureFiles
        } as TextureMap["options"]
    };
    const anyMap = map as any;
    anyMap.baked = true;
    anyMap.width = width;
    anyMap.height = height;
    anyMap.contentType = "image/png";
    anyMap.sourceTextureFiles = sourceTextureFiles.slice();
    anyMap.threeMfMultiPropertiesId = groupId;
    anyMap.threeMfMultiIndex = entryIndex;
    anyMap.sourceTextureId = texture.id;
    anyMap.tileStyleU = "wrap";
    anyMap.tileStyleV = "wrap";
    anyMap.filter = "linear";
    return map;
}

/**
 * 解析各类显示属性（PBR）资源元素。
 * @param part 所属 model part。
 * @param element 显示属性资源元素。
 * @param id 资源 id。
 * @returns 显示属性资源描述。
 */
function parseDisplayPropertiesResource(part: ModelPart, element: XmlElement, id: number): DisplayPropertiesResource {
    const kind = element.localName;
    const context = `part "${part.path}" <${element.name}> id=${id}`;
    const entries: DisplayPropertyEntry[] = [];
    const getTexture =
        /**
         * 校验并返回被引用的 texture2d 资源 id。
         * @param raw 纹理 id 属性原文。
         * @param label 属性名（用于错误信息）。
         * @returns 存在的 texture2d id。
         */
        (raw: string | undefined, label: string): number => {
        const texId = parseResourceId(raw, context, label);
        if (!part.textures.has(texId)) {
            fail(context, `${label} 引用的 texture2d id=${texId} 不存在。`);
        }
        return texId;
    };
    switch (kind) {
        case "pbspeculardisplayproperties": {
            for (let i = 0; i < element.children.length; i++) {
                const child = element.children[i];
                if (child.localName !== "pbspecular") {
                    fail(context, `第 ${i} 个子元素应为 <pbspecular>，实际为 <${child.name}>。`);
                }
                const cc = `${context} pbspecular[${i}]`;
                const name = requiredAttr(child, "name", cc).trim() || `Specular_${id}_${i}`;
                const specularColor = parseColor(attr(child, "specularcolor") ?? "#383838", cc, "specularcolor");
                const glossiness = attr(child, "glossiness") === undefined ? 0 : parseFiniteNumber(attr(child, "glossiness"), cc, "glossiness");
                entries.push({ kind: "pbspecular", name, specularColor, glossiness });
            }
            break;
        }
        case "pbmetallicdisplayproperties": {
            for (let i = 0; i < element.children.length; i++) {
                const child = element.children[i];
                if (child.localName !== "pbmetallic") {
                    fail(context, `第 ${i} 个子元素应为 <pbmetallic>，实际为 <${child.name}>。`);
                }
                const cc = `${context} pbmetallic[${i}]`;
                const name = requiredAttr(child, "name", cc).trim() || `Metallic_${id}_${i}`;
                const metallicness = attr(child, "metallicness") === undefined ? 0 : parseFiniteNumber(attr(child, "metallicness"), cc, "metallicness");
                const roughness = attr(child, "roughness") === undefined ? 1 : parseFiniteNumber(attr(child, "roughness"), cc, "roughness");
                entries.push({ kind: "pbmetallic", name, metallicness, roughness });
            }
            break;
        }
        case "pbspeculartexturedisplayproperties": {
            const name = requiredAttr(element, "name", context).trim() || `SpecularTexture_${id}`;
            entries.push({
                kind: "pbspeculartexture",
                name,
                specularTextureId: getTexture(attr(element, "speculartextureid"), "speculartextureid"),
                glossinessTextureId: getTexture(attr(element, "glossinesstextureid"), "glossinesstextureid"),
                diffuseFactor: parseColor(attr(element, "diffusefactor") ?? "#FFFFFF", context, "diffusefactor"),
                specularFactor: parseColor(attr(element, "specularfactor") ?? "#FFFFFF", context, "specularfactor"),
                glossinessFactor: attr(element, "glossinessfactor") === undefined ? 1 : parseFiniteNumber(attr(element, "glossinessfactor"), context, "glossinessfactor")
            });
            break;
        }
        case "pbmetallictexturedisplayproperties": {
            const name = requiredAttr(element, "name", context).trim() || `MetallicTexture_${id}`;
            entries.push({
                kind: "pbmetallictexture",
                name,
                metallicTextureId: getTexture(attr(element, "metallictextureid"), "metallictextureid"),
                roughnessTextureId: getTexture(attr(element, "roughnesstextureid"), "roughnesstextureid"),
                baseColorFactor: parseColor(attr(element, "basecolorfactor") ?? "#FFFFFF", context, "basecolorfactor"),
                metallicFactor: attr(element, "metallicfactor") === undefined ? 1 : parseFiniteNumber(attr(element, "metallicfactor"), context, "metallicfactor"),
                roughnessFactor: attr(element, "roughnessfactor") === undefined ? 1 : parseFiniteNumber(attr(element, "roughnessfactor"), context, "roughnessfactor")
            });
            break;
        }
        case "translucentdisplayproperties": {
            for (let i = 0; i < element.children.length; i++) {
                const child = element.children[i];
                if (child.localName !== "translucent") {
                    fail(context, `第 ${i} 个子元素应为 <translucent>，实际为 <${child.name}>。`);
                }
                const cc = `${context} translucent[${i}]`;
                const name = requiredAttr(child, "name", cc).trim() || `Translucent_${id}_${i}`;
                const attenuationRaw = requiredAttr(child, "attenuation", cc);
                const attenuation = parseFiniteNumberList(attenuationRaw, cc, "attenuation")!;
                if (attenuation.length === 0) fail(cc, "attenuation 不能为空。");
                const refractiveIndex = parseFiniteNumberList(attr(child, "refractiveindex") ?? "1 1 1", cc, "refractiveindex")!;
                const roughness = attr(child, "roughness") === undefined ? 0 : parseFiniteNumber(attr(child, "roughness"), cc, "roughness");
                entries.push({ kind: "translucent", name, attenuation, refractiveIndex, roughness });
            }
            break;
        }
        default:
            fail(context, `未知的显示属性元素 <${element.name}>。`);
    }
    return { id, kind, entries };
}

/**
 * 按需解析并缓存材质/属性组（basematerials、colorgroup、compositematerials、multiproperties、texture2dgroup）。
 * @param state 解析状态。
 * @param part 所属 model part。
 * @param id 属性组资源 id。
 * @param context 错误上下文。
 * @returns 解析后的材质/属性组。
 */
function ensureMaterialGroup(state: ParserState, part: ModelPart, id: number, context: string): MaterialGroup {
    const existing = part.groups.get(id);
    if (existing) return existing;
    const resource = part.resourceElements.get(id);
    if (!resource) {
        fail(context, `引用的属性组 pid=${id} 在 part "${part.path}" 中不存在。`);
    }
    const element = resource.element;
    const kind = resource.kind;
    if (!MATERIAL_GROUP_KINDS.has(kind)) {
        fail(context, `资源 id=${id} 是 <${element.name}>，不是支持的材质/属性组。`);
    }
    const gc = `part "${part.path}" <${element.name}> id=${id}`;
    const readDisplayProperties =
        /**
         * 读取可选 displaypropertiesid 并解析对应的显示属性资源。
         * @returns 包含显示属性 id 与解析结果的对象（未声明时为空对象）。
         */
        (): {
        /** 显示属性组 id（未指定时缺省）。 */
        id?: number;
        /** 解析后的显示属性资源。 */
        resource?: DisplayPropertiesResource
    } => {
        const raw = attr(element, "displaypropertiesid");
        if (raw === undefined) return {};
        const dpId = parseResourceId(raw, gc, "displaypropertiesid");
        const dp = part.displayProperties.get(dpId);
        if (!dp) fail(gc, `displaypropertiesid 引用的显示属性组 id=${dpId} 不存在或不是显示属性资源。`);
        return { id: dpId, resource: dp };
    };
    const display = readDisplayProperties();
    const base: MaterialGroup = {
        id,
        kind: kind as MaterialGroup["kind"],
        materialNames: [],
        partPath: part.path,
        count: 0,
        displayPropertiesId: display.id,
        displayProperties: display.resource
    };
    if (element.children.length > LIMITS.maxEntriesPerMaterialGroup) {
        fail(gc, `条目数 ${element.children.length} 超过限制 ${LIMITS.maxEntriesPerMaterialGroup}。`);
    }
    switch (kind) {
        case "basematerials": {
            const entries: RgbaColor[] = [];
            const baseNames: string[] = [];
            for (let i = 0; i < element.children.length; i++) {
                const child = element.children[i];
                const cc = `${gc} base[${i}]`;
                if (child.localName !== "base") fail(gc, `第 ${i} 个子元素应为 <base>，实际为 <${child.name}>。`);
                const rawName = attr(child, "name");
                if (rawName === undefined) fail(cc, "缺少必需属性 name。");
                const color = parseColor(requiredAttr(child, "displaycolor", cc), cc, "displaycolor");
                entries.push(color);
                baseNames.push(rawName.trim() || `material_${id}_${i}`);
            }
            base.entries = entries;
            base.count = entries.length;
            base.registrationBaseNames = baseNames;
            break;
        }
        case "colorgroup": {
            const entries: RgbaColor[] = [];
            const baseNames: string[] = [];
            for (let i = 0; i < element.children.length; i++) {
                const child = element.children[i];
                const cc = `${gc} color[${i}]`;
                if (child.localName !== "color") fail(gc, `第 ${i} 个子元素应为 <color>，实际为 <${child.name}>。`);
                const color = parseColor(requiredAttr(child, "color", cc), cc, "color");
                entries.push(color);
                baseNames.push(`color_${id}_${i}_${color.hex.slice(1)}`);
            }
            base.entries = entries;
            base.count = entries.length;
            base.registrationBaseNames = baseNames;
            break;
        }
        case "compositematerials": {
            const matid = parseResourceId(attr(element, "matid"), gc, "matid");
            const baseResource = part.resourceElements.get(matid);
            if (!baseResource || baseResource.kind !== "basematerials") {
                fail(gc, `matid=${matid} 必须引用 <basematerials> 资源。`);
            }
            const baseGroup = ensureMaterialGroup(state, part, matid, `${gc} matid=${matid}`);
            const matindices = parseResourceIndexList(requiredAttr(element, "matindices", gc), gc, "matindices");
            if (matindices.length === 0) fail(gc, "matindices 不能为空。");
            for (const index of matindices) {
                if (index >= baseGroup.count) {
                    fail(gc, `matindices 索引越界: ${index}（basematerials id=${matid} 条目数 ${baseGroup.count}）。`);
                }
            }
            const entries: RgbaColor[] = [];
            const details: NonNullable<MaterialGroup["composite"]>["entries"] = [];
            for (let i = 0; i < element.children.length; i++) {
                const child = element.children[i];
                const cc = `${gc} composite[${i}]`;
                if (child.localName !== "composite") fail(gc, `第 ${i} 个子元素应为 <composite>，实际为 <${child.name}>。`);
                const rawValues = requiredAttr(child, "values", cc);
                const values = parseFiniteNumberList(rawValues, cc, "values")!;
                for (const value of values) {
                    if (value < 0) fail(cc, `composite values 不能为负数: ${rawValues}。`);
                }
                const rawWeights: number[] = [];
                let sum = 0;
                for (let k = 0; k < matindices.length; k++) {
                    const v = k < values.length ? values[k] : 0;
                    rawWeights.push(v);
                    sum += v;
                }
                const weights = sum > 0
                    ? rawWeights.map(v => v / sum)
                    : rawWeights.map(() => 1 / rawWeights.length);
                const components = matindices.map((baseIndex, k) => ({
                    baseIndex,
                    baseMaterialName: baseGroup.registrationBaseNames?.[baseIndex],
                    weight: weights[k],
                    colorHex: baseGroup.entries![baseIndex].hex
                }));
                const color = mixColorsLinear(components.map((component, k) => ({
                    color: baseGroup.entries![component.baseIndex],
                    weight: weights[k]
                })));
                entries.push(color);
                details.push({ rawValues, values, weights, color, components });
            }
            base.entries = entries;
            base.count = entries.length;
            base.registrationBaseNames = entries.map((_, i) => `composite_${id}_${i}`);
            base.composite = { matid, matindices, entries: details };
            break;
        }
        case "texture2dgroup": {
            const texid = parseResourceId(attr(element, "texid"), gc, "texid");
            const texture = part.textures.get(texid);
            if (!texture) fail(gc, `texture2dgroup texid=${texid} 引用的 texture2d 不存在。`);
            const coords: Array<{
                /** U 坐标。 */
                u: number;
                /** V 坐标。 */
                v: number
            }> = [];
            for (let i = 0; i < element.children.length; i++) {
                const child = element.children[i];
                const cc = `${gc} tex2coord[${i}]`;
                if (child.localName !== "tex2coord") fail(gc, `第 ${i} 个子元素应为 <tex2coord>，实际为 <${child.name}>。`);
                coords.push({
                    u: parseFiniteNumber(attr(child, "u"), cc, "u"),
                    v: parseFiniteNumber(attr(child, "v"), cc, "v")
                });
            }
            base.count = coords.length;
            base.registrationBaseNames = coords.map((_, i) => `texture_${id}_${i}`);
            base.textureGroup = { texid, texture, coords };
            break;
        }
        case "multiproperties": {
            const pids = parseResourceIdList(requiredAttr(element, "pids", gc), gc, "pids");
            if (pids.length === 0) fail(gc, "pids 不能为空。");
            const groups: MaterialGroup[] = [];
            for (let i = 0; i < pids.length; i++) {
                const pid = pids[i];
                const res = part.resourceElements.get(pid);
                if (!res || !MATERIAL_GROUP_KINDS.has(res.kind)) {
                    fail(gc, `pids[${i}]=${pid} 引用的属性组不存在或不受支持。`);
                }
                if (res.kind === "multiproperties") {
                    fail(gc, `multiproperties 不能引用另一个 multiproperties（pid=${pid}）。`);
                }
                groups.push(ensureMaterialGroup(state, part, pid, `${gc} pids[${i}]=${pid}`));
            }
            const rawBlend = attr(element, "blendmethods");
            let blendMethods: BlendMethod[] = [];
            if (rawBlend !== undefined && rawBlend.trim()) {
                const tokens = rawBlend.trim().split(/\s+/);
                for (const token of tokens) {
                    if (token !== "mix" && token !== "multiply") {
                        fail(gc, `非法 blendmethods 值 "${token}"；允许 mix 或 multiply。`);
                    }
                }
                let effective = tokens as BlendMethod[];
                if (effective.length === pids.length) effective = effective.slice(1);
                if (effective.length > pids.length - 1) {
                    fail(gc, `blendmethods 数量 ${tokens.length} 超过图层数减一（${pids.length - 1}）。`);
                }
                blendMethods = effective;
            }
            const entries: MultiEntryData[] = [];
            for (let i = 0; i < element.children.length; i++) {
                const child = element.children[i];
                const cc = `${gc} multi[${i}]`;
                if (child.localName !== "multi") fail(gc, `第 ${i} 个子元素应为 <multi>，实际为 <${child.name}>。`);
                const rawPindices = parseResourceIndexList(requiredAttr(child, "pindices", cc), cc, "pindices");
                const pindices: number[] = [];
                for (let k = 0; k < pids.length; k++) {
                    const index = k < rawPindices.length ? rawPindices[k] : 0;
                    const layerGroup = groups[k];
                    if (index >= layerGroup.count) {
                        fail(cc, `pindices[${k}]=${index} 越界（组 pid=${pids[k]} 条目数 ${layerGroup.count}）。`);
                    }
                    pindices.push(index);
                }
                const layers: MultiLayerValue[] = [];
                let selectedTexture: MultiEntryData["texture"];
                for (let k = 0; k < pids.length; k++) {
                    const layerGroup = groups[k];
                    const index = pindices[k];
                    const layer: MultiLayerValue = {
                        pid: pids[k],
                        pindex: index,
                        kind: layerGroup.kind,
                        color: layerGroup.entries ? layerGroup.entries[index] : undefined
                    };
                    if (layerGroup.kind === "texture2dgroup" && layerGroup.textureGroup) {
                        const coord = layerGroup.textureGroup.coords[index];
                        layer.texture = {
                            texture: layerGroup.textureGroup.texture,
                            uv: coord,
                            groupId: layerGroup.id,
                            partPath: layerGroup.partPath,
                            texcoordIndex: index
                        };
                    }
                    if (layer.color) layer.colorHex = layer.color.hex;
                    if (layer.texture) selectedTexture = layer.texture;
                    layers.push(layer);
                }
                const color = blendMultiColors(layers, blendMethods);
                entries.push({ pindices, layers, color, texture: selectedTexture });
            }
            base.count = entries.length;
            base.registrationBaseNames = entries.map((_, i) => `multi_${id}_${i}`);
            base.multi = { pids, groups, blendMethods, entries };
            break;
        }
    }
    part.groups.set(id, base);
    return base;
}

/**
 * 把显示属性条目应用到已注册材质（生成结构化 pbr 与 displayProperties 元数据）。
 * @param state 解析状态（收集 PBR 与不匹配统计）。
 * @param part 所属 model part。
 * @param material 待更新的材质。
 * @param group 材质所属的属性组。
 * @param index 条目在属性组中的下标。
 */
function applyDisplayProperties(
    state: ParserState,
    part: ModelPart,
    material: Material,
    group: MaterialGroup,
    index: number
): void {
    const resource = group.displayProperties;
    if (!resource) return;
    // texture2dgroup 的条目是纹理坐标而非多个材质：整个纹理材质共享同一个显示属性条目。
    const entry = group.kind === "texture2dgroup" ? resource.entries[0] : resource.entries[index];
    if (!entry) {
        state.displayPropertyMismatchCount++;
        return;
    }
    const basePbr: Record<string, any> = {
        kind: resource.kind,
        displayPropertiesId: resource.id,
        name: entry.name,
        workflow: "unknown"
    };
    switch (entry.kind) {
        case "pbspecular": {
            const c = entry.specularColor as RgbaColor;
            material.specular = new Vector3(c.r, c.g, c.b);
            material.roughness = Math.max(0, Math.min(1, 1 - entry.glossiness));
            basePbr.workflow = "specular-glossiness";
            basePbr.specularColor = c.hex;
            basePbr.specularColorLinear = [srgbChannelToLinear(c.r), srgbChannelToLinear(c.g), srgbChannelToLinear(c.b)];
            basePbr.glossiness = entry.glossiness;
            basePbr.roughness = material.roughness;
            basePbr.specularExponent = Math.max(0, entry.glossiness) * 1000;
            (material as any).pbr = basePbr;
            state.pbrMaterials.push({ materialName: material.name, pbr: basePbr });
            (material as any).displayProperties = {
                kind: resource.kind,
                id: resource.id,
                name: entry.name,
                specularColor: c.hex,
                glossiness: entry.glossiness,
                roughness: material.roughness
            };
            break;
        }
        case "pbmetallic": {
            material.metallic = entry.metallicness;
            material.roughness = entry.roughness;
            basePbr.workflow = "metallic-roughness";
            basePbr.metallic = entry.metallicness;
            basePbr.metallicness = entry.metallicness;
            basePbr.roughness = entry.roughness;
            (material as any).pbr = basePbr;
            state.pbrMaterials.push({ materialName: material.name, pbr: basePbr });
            (material as any).displayProperties = {
                kind: resource.kind,
                id: resource.id,
                name: entry.name,
                metallicness: entry.metallicness,
                roughness: entry.roughness
            };
            break;
        }
        case "pbspeculartexture": {
            const specTex = part.textures.get(entry.specularTextureId as number)!;
            const glossTex = part.textures.get(entry.glossinessTextureId as number)!;
            material.specularMap = createTextureMap(state, specTex, "specular");
            material.roughnessMap = createTextureMap(state, glossTex, "glossiness");
            const textures = material.textures ?? [];
            if (!textures.includes(material.specularMap)) textures.push(material.specularMap);
            if (!textures.includes(material.roughnessMap)) textures.push(material.roughnessMap);
            material.textures = textures;
            const shared = entry.specularTextureId === entry.glossinessTextureId;
            const diffuseFactor = entry.diffuseFactor as RgbaColor;
            const specularFactor = entry.specularFactor as RgbaColor;
            if (material.diffuseMap) {
                const existing = material.diffuseMap as any;
                existing.diffuseFactor = diffuseFactor.hex;
                existing.specularFactor = specularFactor.hex;
                existing.glossinessFactor = entry.glossinessFactor;
            }
            basePbr.workflow = "specular-glossiness";
            basePbr.diffuseFactor = diffuseFactor.hex;
            basePbr.diffuseFactorLinear = [srgbChannelToLinear(diffuseFactor.r), srgbChannelToLinear(diffuseFactor.g), srgbChannelToLinear(diffuseFactor.b)];
            basePbr.specularFactor = specularFactor.hex;
            basePbr.specularFactorLinear = [srgbChannelToLinear(specularFactor.r), srgbChannelToLinear(specularFactor.g), srgbChannelToLinear(specularFactor.b)];
            basePbr.glossinessFactor = entry.glossinessFactor;
            basePbr.roughness = Math.max(0, Math.min(1, 1 - entry.glossinessFactor));
            basePbr.sharedSpecularGlossinessTexture = shared;
            if (shared) {
                basePbr.specularFromRGB = true;
                basePbr.glossinessFromAlpha = true;
            }
            basePbr.maps = {
                specular: specTex.resolvedPath,
                glossiness: glossTex.resolvedPath,
                ...(material.diffuseMap ? { diffuse: material.diffuseMap.file } : {})
            };
            (material as any).pbr = basePbr;
            state.pbrMaterials.push({ materialName: material.name, pbr: basePbr });
            material.specularFactor = material.specularFactor ?? Math.max(specularFactor.r, specularFactor.g, specularFactor.b);
            (material as any).displayProperties = {
                kind: resource.kind,
                id: resource.id,
                name: entry.name,
                specularTextureId: entry.specularTextureId,
                glossinessTextureId: entry.glossinessTextureId,
                diffuseFactor: diffuseFactor.hex,
                specularFactor: specularFactor.hex,
                glossinessFactor: entry.glossinessFactor,
                sharedSpecularGlossinessTexture: shared
            };
            break;
        }
        case "pbmetallictexture": {
            const metallicTex = part.textures.get(entry.metallicTextureId as number)!;
            const roughnessTex = part.textures.get(entry.roughnessTextureId as number)!;
            material.metallicMap = createTextureMap(state, metallicTex, "metallic");
            material.roughnessMap = createTextureMap(state, roughnessTex, "roughness");
            const textures = material.textures ?? [];
            if (!textures.includes(material.metallicMap)) textures.push(material.metallicMap);
            if (!textures.includes(material.roughnessMap)) textures.push(material.roughnessMap);
            material.textures = textures;
            const baseColorFactor = entry.baseColorFactor as RgbaColor;
            material.metallic = material.metallic ?? entry.metallicFactor;
            material.roughness = material.roughness ?? entry.roughnessFactor;
            basePbr.workflow = "metallic-roughness";
            basePbr.baseColorFactor = baseColorFactor.hex;
            basePbr.baseColorFactorLinear = [srgbChannelToLinear(baseColorFactor.r), srgbChannelToLinear(baseColorFactor.g), srgbChannelToLinear(baseColorFactor.b)];
            basePbr.baseColorAlpha = baseColorFactor.a;
            basePbr.metallicFactor = entry.metallicFactor;
            basePbr.roughnessFactor = entry.roughnessFactor;
            basePbr.maps = {
                metallic: metallicTex.resolvedPath,
                roughness: roughnessTex.resolvedPath,
                ...(material.diffuseMap ? { baseColor: material.diffuseMap.file } : {})
            };
            (material as any).pbr = basePbr;
            state.pbrMaterials.push({ materialName: material.name, pbr: basePbr });
            (material as any).displayProperties = {
                kind: resource.kind,
                id: resource.id,
                name: entry.name,
                metallicTextureId: entry.metallicTextureId,
                roughnessTextureId: entry.roughnessTextureId,
                baseColorFactor: baseColorFactor.hex,
                metallicFactor: entry.metallicFactor,
                roughnessFactor: entry.roughnessFactor
            };
            break;
        }
        case "translucent": {
            if (material.roughness === undefined) material.roughness = entry.roughness;
            basePbr.workflow = "translucent";
            basePbr.attenuation = entry.attenuation.slice();
            basePbr.refractiveIndex = entry.refractiveIndex.slice();
            basePbr.roughness = entry.roughness;
            basePbr.transmission = 1 - (material.opacity ?? 1);
            (material as any).pbr = basePbr;
            state.pbrMaterials.push({ materialName: material.name, pbr: basePbr });
            (material as any).displayProperties = {
                kind: resource.kind,
                id: resource.id,
                name: entry.name,
                attenuation: entry.attenuation.slice(),
                refractiveIndex: entry.refractiveIndex.slice(),
                roughness: entry.roughness
            };
            break;
        }
    }
}

/**
 * 把一个材质/属性组的所有条目注册为模型材质（递归先注册依赖组）。
 * @param state 解析状态。
 * @param part 所属 model part。
 * @param group 待注册的材质/属性组。
 * @param [registeredGroups] 已注册组 id 集合，用于避免重复与递归循环。
 */
function registerMaterialGroup(
    state: ParserState,
    part: ModelPart,
    group: MaterialGroup,
    registeredGroups: Set<number> = new Set()
): void {
    if (registeredGroups.has(group.id)) return;
    if (group.kind === "compositematerials" && group.composite) {
        const baseGroup = part.groups.get(group.composite.matid);
        if (baseGroup) registerMaterialGroup(state, part, baseGroup, registeredGroups);
    } else if (group.kind === "multiproperties" && group.multi) {
        for (const layerGroup of group.multi.groups) {
            registerMaterialGroup(state, part, layerGroup, registeredGroups);
        }
    }
    const baseNames = group.registrationBaseNames ?? [];
    for (let i = 0; i < group.count; i++) {
        const gc = `part "${part.path}" <${group.kind}> id=${group.id} entry[${i}]`;
        const baseName = baseNames[i] ?? `${group.kind}_${group.id}_${i}`;
        let data: MaterialRegistration;
        if (group.kind === "basematerials" || group.kind === "colorgroup") {
            data = { color: group.entries![i] };
        } else if (group.kind === "compositematerials") {
            const color = group.composite!.entries[i].color;
            data = {
                color,
                extra: {
                    composite: {
                        matid: group.composite!.matid,
                        matindices: group.composite!.matindices.slice(),
                        values: group.composite!.entries[i].values.slice(),
                        weights: group.composite!.entries[i].weights.slice(),
                        components: group.composite!.entries[i].components.map(component => ({
                            ...component,
                            baseMaterialName: component.baseMaterialName
                                ? (state.model.materials[component.baseMaterialName]?.name ?? component.baseMaterialName)
                                : undefined
                        }))
                    }
                }
            };
            // 成分基材已注册；若存在重名，最终名称以注册表为准（这里保留解析时基名）。
            const components = group.composite!.entries[i].components;
            for (const component of components) {
                const baseGroup = part.groups.get(group.composite!.matid);
                const actual = baseGroup?.materialNames[component.baseIndex];
                if (actual) component.baseMaterialName = actual;
            }
        } else if (group.kind === "texture2dgroup") {
            const tg = group.textureGroup!;
            data = {
                color: rgbaFromChannels(1, 1, 1, 1),
                diffuseMap: createTextureMap(state, tg.texture, "diffuse"),
                extra: {
                    textureCoordinates: { groupId: group.id, texid: tg.texid, coordIndex: i, u: tg.coords[i].u, v: tg.coords[i].v }
                }
            };
        } else {
            const multi = group.multi!;
            const entry = multi.entries[i];
            const bakedResult = bakeMultiPropertiesEntry(state, part, group, multi, entry, i);
            if (bakedResult.baked) entry.bakedTexture = bakedResult.baked;
            const layers = entry.layers.map(layer => {
                const layerGroup = part.groups.get(layer.pid);
                const layerMeta = bakedResult.layersMeta.find(meta => meta.layerIndex === entry.layers.indexOf(layer));
                return {
                    pid: layer.pid,
                    pindex: layer.pindex,
                    kind: layer.kind,
                    materialName: layerGroup?.materialNames[layer.pindex],
                    color: layer.color?.hex,
                    texture: layer.texture
                        ? {
                            file: layer.texture.texture.resolvedPath,
                            textureId: layer.texture.texture.id,
                            groupId: layer.texture.groupId,
                            coordIndex: layer.texture.texcoordIndex,
                            u: layer.texture.uv.u,
                            v: layer.texture.uv.v
                        }
                        : undefined,
                    ...(layerMeta ? { decoded: layerMeta.decoded, ...(layerMeta.error ? { decodeError: layerMeta.error } : {}) } : {})
                };
            });
            const diffuseMap = bakedResult.baked?.map ??
                (entry.texture ? createTextureMap(state, entry.texture.texture, "diffuse") : undefined);
            const bakedMeta = bakedResult.baked
                ? {
                    file: bakedResult.baked.map.file,
                    format: "image/png",
                    width: bakedResult.baked.width,
                    height: bakedResult.baked.height,
                    byteLength: (bakedResult.baked.map.embeddedContent as Uint8Array).length,
                    referenceU: bakedResult.baked.referenceU,
                    referenceV: bakedResult.baked.referenceV,
                    sourceTextureFiles: entry.layers
                        .filter(layer => layer.texture)
                        .map(layer => layer.texture!.texture.resolvedPath),
                    layerSamples: bakedResult.baked.layerSamples
                }
                : undefined;
            data = {
                color: bakedResult.color ?? entry.color ?? rgbaFromChannels(1, 1, 1, 1),
                diffuseMap,
                extra: {
                    multiProperties: {
                        pids: multi.pids.slice(),
                        blendMethods: multi.blendMethods.slice(),
                        pindices: entry.pindices.slice(),
                        layers,
                        originalTextureFiles: entry.layers
                            .filter(layer => layer.texture)
                            .map(layer => layer.texture!.texture.resolvedPath),
                        ...(bakedMeta ? { bakedTexture: bakedMeta } : {})
                    }
                }
            };
        }
        const materialName = registerMaterial(state, baseName, data, gc);
        group.materialNames.push(materialName);
        const material = state.model.materials[materialName];
        applyDisplayProperties(state, part, material, group, i);
        if (group.composite) {
            // composite 的组件名称指向本次注册后的实际名字。
            const comp = (material as any).composite;
            if (comp) {
                const baseGroup = part.groups.get(group.composite.matid);
                for (let k = 0; k < comp.components.length; k++) {
                    comp.components[k].baseMaterialName = baseGroup?.materialNames[comp.components[k].baseIndex];
                }
            }
        }
    }
    state.materialGroupSummaries.push({
        partPath: part.path,
        id: group.id,
        kind: group.kind,
        entryCount: group.count,
        materialNames: group.materialNames.slice(),
        displayPropertiesId: group.displayPropertiesId
    });
    registeredGroups.add(group.id);
}

/**
 * 解析属性组条目对应的纹理采样引用（texture2dgroup 或 multiproperties）。
 * @param state 解析状态。
 * @param part 所属 model part。
 * @param group 属性组。
 * @param index 条目下标。
 * @returns 纹理引用信息；该条目没有纹理时返回 undefined。
 */
function resolveGroupTextureRef(
    state: ParserState,
    part: ModelPart,
    group: MaterialGroup,
    index: number
): {
    /** 引用的纹理资源。 */
    texture: TextureResource;
    /** UV 坐标。 */
    uv: {
        /** U 坐标。 */
        u: number;
        /** V 坐标。 */
        v: number
    };
    /** UV 所属的 texture2dgroup id。 */
    groupId: number;
    /** 纹理组所在 model part 的路径。 */
    partPath: string;
    /** UV 在纹理组坐标表中的索引。 */
    texcoordIndex: number;
    /** 纹理组所属的 ModelPart（用于随后添加 UV 数据）。 */
    ownerPart: ModelPart
} | undefined {
    if (group.kind === "texture2dgroup" && group.textureGroup) {
        const coord = group.textureGroup.coords[index];
        if (!coord) return undefined;
        return {
            texture: group.textureGroup.texture,
            uv: coord,
            groupId: group.id,
            partPath: part.path,
            texcoordIndex: index,
            ownerPart: part
        };
    }
    if (group.kind === "multiproperties" && group.multi) {
        const entry = group.multi.entries[index];
        if (entry?.texture) {
            const owner = state.parts.get(entry.texture.partPath) ?? part;
            return {
                texture: entry.texture.texture,
                uv: entry.texture.uv,
                groupId: entry.texture.groupId,
                partPath: entry.texture.partPath,
                texcoordIndex: entry.texture.texcoordIndex,
                ownerPart: owner
            };
        }
    }
    return undefined;
}

// ---------------------------------------------------------------------------
// Beam Lattice 扩展
// ---------------------------------------------------------------------------

interface Vec3 {
    /** X 分量。 */
    x: number;
    /** Y 分量。 */
    y: number;
    /** Z 分量。 */
    z: number;
}

/**
 * 计算两个三维向量的差 `a - b`。
 * @param a 被减向量。
 * @param b 减数向量。
 * @returns 差向量。
 */
function vecSub(a: Vec3, b: Vec3): Vec3 {
    return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

/**
 * 计算两个三维向量的和。
 * @param a 第一个向量。
 * @param b 第二个向量。
 * @returns 和向量。
 */
function vecAdd(a: Vec3, b: Vec3): Vec3 {
    return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
}

/**
 * 把三维向量按标量缩放。
 * @param a 待缩放向量。
 * @param s 缩放系数。
 * @returns 缩放后的向量。
 */
function vecScale(a: Vec3, s: number): Vec3 {
    return { x: a.x * s, y: a.y * s, z: a.z * s };
}

/**
 * 计算两个三维向量的叉积。
 * @param a 第一个向量。
 * @param b 第二个向量。
 * @returns 叉积向量。
 */
function vecCross(a: Vec3, b: Vec3): Vec3 {
    return {
        x: a.y * b.z - a.z * b.y,
        y: a.z * b.x - a.x * b.z,
        z: a.x * b.y - a.y * b.x
    };
}

/**
 * 归一化三维向量；零向量或非有限长度时返回零向量。
 * @param a 待归一化的向量。
 * @returns 单位向量或零向量。
 */
function vecNormalize(a: Vec3): Vec3 {
    const len = Math.hypot(a.x, a.y, a.z);
    if (len <= 0 || !Number.isFinite(len)) return { x: 0, y: 0, z: 0 };
    return { x: a.x / len, y: a.y / len, z: a.z / len };
}

/**
 * 为给定轴构造一组右手正交基向量（u、v）。
 * @param axis 参考轴（会被归一化使用）。
 * @returns 与 axis 构成右手坐标系的 u、v 两个单位向量。
 */
function makeRightHandedBasis(axis: Vec3): {
    /** 基向量 u（单位向量，与 axis 垂直）。 */
    u: Vec3;
    /** 基向量 v（单位向量，与 u、axis 构成右手基）。 */
    v: Vec3
} {
    const helper = Math.abs(axis.x) < 0.9 ? { x: 1, y: 0, z: 0 } : { x: 0, y: 1, z: 0 };
    const u = vecNormalize(vecCross(axis, helper));
    const v = vecCross(axis, u);
    return { u, v };
}

/**
 * 解析端点端盖模式（hemisphere、sphere、butt）。
 * @param raw 属性原文。
 * @param context 错误上下文。
 * @param label 属性名（用于错误信息）。
 * @param fallback 属性缺省时采用的模式。
 * @returns 端盖模式。
 */
function parseCapMode(raw: string | undefined, context: string, label: string, fallback: CapMode): CapMode {
    if (raw === undefined) return fallback;
    const value = raw.trim();
    if (value === "hemisphere" || value === "sphere" || value === "butt") return value;
    fail(context, `非法 ${label}="${raw}"；允许值: hemisphere、sphere、butt。`);
}

/**
 * 解析必须大于 0 的数值属性。
 * @param raw 属性原文。
 * @param context 错误上下文。
 * @param label 属性名（用于错误信息）。
 * @returns 正数值。
 */
function parsePositiveNumber(raw: string | undefined, context: string, label: string): number {
    const value = parseFiniteNumber(raw, context, label);
    if (!(value > 0)) fail(context, `${label} 必须为正数，实际为 "${raw}"。`);
    return value;
}

interface GeneratedTriangle {
    /** 三角形的三个顶点索引。 */
    indices: [number, number, number];
    /** 该三角形的属性 spec。 */
    spec: TrianglePropertySpec;
}

interface BeamLatticeParseResult {
    /** 解析得到的 Beam Lattice 元数据。 */
    metadata: BeamLatticeMetadata;
    /** 生成的顶点坐标扁平数组。 */
    positions: number[];
    /** 生成的三角形及属性 spec。 */
    triangles: GeneratedTriangle[];
}

/**
 * 把数值四舍五入并截断到 `[min, max]` 范围。
 * @param value 待处理的数值。
 * @param min 允许的最小值。
 * @param max 允许的最大值。
 * @returns 截断后的整数。
 */
function clampInt(value: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, Math.round(value)));
}

interface RawMeshGeometry {
    /** 顶点坐标扁平数组。 */
    positions: number[];
    /** 三角形列表。 */
    triangles: Array<{
        /** 三角形的三个顶点索引。 */
        indices: [number, number, number];
        /** 三角形的属性 spec。 */
        spec: TrianglePropertySpec
    }>;
}

/**
 * 直接读取 object 资源中的声明三角网格（含原始 pid/p1/p2/p3 属性），用于 clipping/representation 引用。
 * @param part 所属 model part。
 * @param objectId 要读取的 mesh object id。
 */
function readRawMeshGeometry(part: ModelPart, objectId: number): RawMeshGeometry {
    const cached = part.rawMeshCache.get(objectId);
    if (cached) return cached;
    const resource = part.resourceElements.get(objectId);
    if (!resource) fail(`part "${part.path}"`, `资源 id=${objectId} 不存在。`);
    const context = `part "${part.path}" object id=${objectId}`;
    const meshEl = findXmlChild(resource.element, "mesh");
    if (!meshEl) fail(context, "引用的对象不是 <mesh> 对象（缺少 <mesh>）。");
    const verticesEl = findXmlChild(meshEl, "vertices");
    const trianglesEl = findXmlChild(meshEl, "triangles");
    if (!verticesEl) fail(context, "mesh 缺少 <vertices>。");
    if (!trianglesEl) fail(context, "mesh 缺少 <triangles>。");
    const vertexElements = verticesEl.children;
    const positions: number[] = new Array(vertexElements.length * 3);
    for (let i = 0; i < vertexElements.length; i++) {
        const el = vertexElements[i];
        const vc = `${context} vertex[${i}]`;
        positions[i * 3] = parseFiniteNumber(attr(el, "x"), vc, "x");
        positions[i * 3 + 1] = parseFiniteNumber(attr(el, "y"), vc, "y");
        positions[i * 3 + 2] = parseFiniteNumber(attr(el, "z"), vc, "z");
    }
    const triangles: RawMeshGeometry["triangles"] = [];
    const triElements = trianglesEl.children;
    for (let i = 0; i < triElements.length; i++) {
        const el = triElements[i];
        if (el.localName !== "triangle") fail(context, `<triangles> 仅允许 <triangle>，发现 <${el.name}>。`);
        const tc = `${context} triangle[${i}]`;
        const v1 = parseResourceIndex(attr(el, "v1"), tc, "v1");
        const v2 = parseResourceIndex(attr(el, "v2"), tc, "v2");
        const v3 = parseResourceIndex(attr(el, "v3"), tc, "v3");
        if (v1 >= vertexElements.length || v2 >= vertexElements.length || v3 >= vertexElements.length) {
            fail(tc, `三角形顶点索引越界（顶点数 ${vertexElements.length}）。`);
        }
        const spec: TrianglePropertySpec = {};
        if (attr(el, "pid") !== undefined) spec.pid = parseResourceId(attr(el, "pid"), tc, "pid");
        if (attr(el, "p1") !== undefined) spec.p1 = parseResourceIndex(attr(el, "p1"), tc, "p1");
        if (attr(el, "p2") !== undefined) spec.p2 = parseResourceIndex(attr(el, "p2"), tc, "p2");
        if (attr(el, "p3") !== undefined) spec.p3 = parseResourceIndex(attr(el, "p3"), tc, "p3");
        triangles.push({ indices: [v1, v2, v3], spec });
    }
    const result = { positions, triangles };
    part.rawMeshCache.set(objectId, result);
    return result;
}

/**
 * 校验 clippingmesh / representationmesh 引用的 object 合法性。
 * @param part 所属 model part。
 * @param objectId 当前 lattice 所在 object 的 id。
 * @param targetId 被引用 object 的 id。
 * @param label 引用属性名（用于错误信息）。
 * @param selfObjectId 当前 object 的 id（用于阻止自引用）。
 * @param context 错误上下文。
 * @returns 被引用的合法 mesh object。
 */
function validateLatticeReferenceObject(
    part: ModelPart,
    objectId: number,
    targetId: number,
    label: string,
    selfObjectId: number,
    context: string
): ParsedObject {
    if (targetId === selfObjectId || targetId === objectId) {
        fail(context, `${label} 不能自引用当前 object id=${targetId}。`);
    }
    const target = part.objects.get(targetId);
    if (!target) {
        fail(context, `${label} 引用的 object id=${targetId} 不存在（必须为当前文件中、当前对象之前声明的 mesh 对象）。`);
    }
    if (!target.mesh || target.components) {
        fail(context, `${label} 引用的 object id=${targetId} 必须为 mesh 对象而不是 components 对象。`);
    }
    const type = target.type ?? "model";
    if (type !== "model") {
        fail(context, `${label} 引用的 object id=${targetId} 类型必须为 "model"，实际为 "${type}"。`);
    }
    if (target.beamLattice) {
        fail(context, `${label} 引用的 object id=${targetId} 不能包含 beamlattice。`);
    }
    return target;
}

/**
 * 解析 `<beamlattice>`（梁、球、beamsets），并按精度自适应三角化、裁剪或采用替代网格。
 * @param state 解析状态（读取选项并登记元数据）。
 * @param part 所属 model part。
 * @param element `<beamlattice>` 元素。
 * @param vertexPositions 基础 mesh 的顶点坐标扁平数组。
 * @param vertexCount 基础 mesh 的顶点数量。
 * @param context 错误上下文。
 * @param objectPid object 默认属性组 id。
 * @param objectPindex object 默认属性索引。
 * @param selfObjectId 包含该 lattice 的 object id。
 * @returns Beam Lattice 元数据与生成的几何。
 */
function parseBeamLattice(
    state: ParserState,
    part: ModelPart,
    element: XmlElement,
    vertexPositions: number[],
    vertexCount: number,
    context: string,
    objectPid: number | undefined,
    objectPindex: number | undefined,
    selfObjectId: number
): BeamLatticeParseResult {
    const lc = `${context} <${element.name}>`;
    const minlength = parseFiniteNumber(requiredAttr(element, "minlength", lc), lc, "minlength");
    if (minlength < 0) fail(lc, `minlength 不能为负数: "${attr(element, "minlength")}"。`);
    const radius = attr(element, "radius") === undefined ? undefined : parsePositiveNumber(attr(element, "radius"), lc, "radius");
    const cap = parseCapMode(attr(element, "cap") ?? attr(element, "capmode"), lc, "cap", "sphere");
    const clippingmodeRaw = (attr(element, "clippingmode") ?? attr(element, "clipmode") ?? "none").trim();
    if (clippingmodeRaw !== "none" && clippingmodeRaw !== "inside" && clippingmodeRaw !== "outside") {
        fail(lc, `非法 clippingmode="${clippingmodeRaw}"；允许值: none、inside、outside。`);
    }
    const clippingmesh = attr(element, "clippingmesh") === undefined ? undefined : parseResourceId(attr(element, "clippingmesh"), lc, "clippingmesh");
    const representationmesh = attr(element, "representationmesh") === undefined ? undefined : parseResourceId(attr(element, "representationmesh"), lc, "representationmesh");
    if (clippingmodeRaw !== "none" && clippingmesh === undefined) {
        fail(lc, `clippingmode="${clippingmodeRaw}" 时必须指定 clippingmesh。`);
    }
    const pid = attr(element, "pid") === undefined ? undefined : parseResourceId(attr(element, "pid"), lc, "pid");
    const pindex = attr(element, "pindex") === undefined ? undefined : parseResourceIndex(attr(element, "pindex"), lc, "pindex");
    const ballmode = (attr(element, "ballmode") ?? "none").trim();
    if (ballmode !== "none" && ballmode !== "mixed" && ballmode !== "all") {
        fail(lc, `非法 ballmode="${ballmode}"；允许值: none、mixed、all。`);
    }
    const ballradius = attr(element, "ballradius") === undefined ? undefined : parsePositiveNumber(attr(element, "ballradius"), lc, "ballradius");
    if (ballmode !== "none" && ballradius === undefined) {
        fail(lc, `ballmode="${ballmode}" 时必须提供 ballradius。`);
    }
    const precisionAttr = attr(element, "precision") === undefined ? undefined : parseFiniteNumber(attr(element, "precision"), lc, "precision");
    const extraAttributes = collectExtraAttributes(element, new Set([
        "minlength", "radius", "cap", "capmode", "clippingmode", "clipmode", "clippingmesh",
        "representationmesh", "pid", "pindex", "ballmode", "ballradius", "precision"
    ]));
    const vertexAt =
        /**
         * 按索引读取基础网格的顶点坐标。
         * @param index 顶点索引。
         * @returns 顶点坐标对象。
         */
        (index: number): Vec3 => ({
        x: vertexPositions[index * 3],
        y: vertexPositions[index * 3 + 1],
        z: vertexPositions[index * 3 + 2]
    });

    // 引用校验（必须在解析/几何生成前完成；规范要求 clippingmesh/representationmesh 引用更早的 mesh 对象）。
    let clippingObject: ParsedObject | undefined;
    if (clippingmesh !== undefined || clippingmodeRaw !== "none") {
        if (clippingmesh === undefined) fail(lc, `clippingmode="${clippingmodeRaw}" 时必须指定 clippingmesh。`);
        clippingObject = validateLatticeReferenceObject(part, selfObjectId, clippingmesh!, "clippingmesh", selfObjectId, lc);
    }
    let representationObject: ParsedObject | undefined;
    if (representationmesh !== undefined) {
        representationObject = validateLatticeReferenceObject(part, selfObjectId, representationmesh, "representationmesh", selfObjectId, lc);
    }

    const beamsElement = findXmlChild(element, "beams");
    if (!beamsElement) fail(lc, "beamlattice 缺少 <beams>。");
    const beamElements = beamsElement.children.filter(child => child.localName === "beam");
    if (beamElements.length > LIMITS.maxBeamsPerLattice) {
        fail(lc, `beams 数 ${beamElements.length} 超过限制 ${LIMITS.maxBeamsPerLattice}。`);
    }
    const beams: BeamMetadata[] = [];
    const beamKnownAttrs = new Set(["v1", "v2", "r1", "r2", "p1", "p2", "pid", "cap1", "cap2"]);
    for (let i = 0; i < beamElements.length; i++) {
        if ((i & 4095) === 0) throwIfAborted(state.options.signal);
        const child = beamElements[i];
        const bc = `${lc} beam[${i}]`;
        const v1 = parseResourceIndex(attr(child, "v1"), bc, "v1");
        const v2 = parseResourceIndex(attr(child, "v2"), bc, "v2");
        if (v1 >= vertexCount) fail(bc, `v1 顶点索引越界: ${v1}（顶点数 ${vertexCount}）。`);
        if (v2 >= vertexCount) fail(bc, `v2 顶点索引越界: ${v2}（顶点数 ${vertexCount}）。`);
        if (v1 === v2) fail(bc, `beam 两端顶点索引必须互不相同：v1=${v1}, v2=${v2}。`);
        const r1Raw = attr(child, "r1");
        const r2Raw = attr(child, "r2");
        if (r2Raw !== undefined && r1Raw === undefined) {
            fail(bc, "beam 定义了 r2 但没有 r1。");
        }
        let r1: number;
        if (r1Raw !== undefined) r1 = parsePositiveNumber(r1Raw, bc, "r1");
        else if (radius !== undefined) r1 = radius;
        else fail(bc, "beam 未定义 r1，且 beamlattice 未定义默认 radius。");
        const r2 = r2Raw !== undefined ? parsePositiveNumber(r2Raw, bc, "r2") : r1;
        const cap1 = parseCapMode(attr(child, "cap1"), bc, "cap1", cap);
        const cap2 = parseCapMode(attr(child, "cap2"), bc, "cap2", cap);
        const beamPid = attr(child, "pid") === undefined ? undefined : parseResourceId(attr(child, "pid"), bc, "pid");
        const p1 = attr(child, "p1") === undefined ? undefined : parseResourceIndex(attr(child, "p1"), bc, "p1");
        const p2 = attr(child, "p2") === undefined ? undefined : parseResourceIndex(attr(child, "p2"), bc, "p2");
        const a = vertexAt(v1);
        const b = vertexAt(v2);
        const length = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
        const skipped = length <= 0 || length < minlength;
        const beam: BeamMetadata = {
            index: i, v1, v2, r1, r2, cap1, cap2, pid: beamPid, p1, p2, length, skipped
        };
        const extra = collectExtraAttributes(child, beamKnownAttrs);
        if (extra) beam.extraAttributes = extra;
        beams.push(beam);
    }

    const balls: BallMetadata[] = [];
    const ballsElement = findXmlChild(element, "balls");
    if (ballsElement) {
        const ballElements = ballsElement.children.filter(child => child.localName === "ball");
        if (ballElements.length > LIMITS.maxBallsPerLattice) {
            fail(lc, `balls 数 ${ballElements.length} 超过限制 ${LIMITS.maxBallsPerLattice}。`);
        }
        const ballKnownAttrs = new Set(["vindex", "r", "p", "pid"]);
        for (let i = 0; i < ballElements.length; i++) {
            const child = ballElements[i];
            const bc = `${lc} ball[${i}]`;
            const vindex = parseResourceIndex(attr(child, "vindex"), bc, "vindex");
            if (vindex >= vertexCount) fail(bc, `vindex 顶点索引越界: ${vindex}（顶点数 ${vertexCount}）。`);
            let r: number;
            if (attr(child, "r") !== undefined) r = parsePositiveNumber(attr(child, "r"), bc, "r");
            else if (ballradius !== undefined) r = ballradius;
            else fail(bc, "ball 未定义 r，且 beamlattice 未定义默认 ballradius。");
            const ball: BallMetadata = {
                index: i,
                vindex,
                r,
                pid: attr(child, "pid") === undefined ? undefined : parseResourceId(attr(child, "pid"), bc, "pid"),
                p: attr(child, "p") === undefined ? undefined : parseResourceIndex(attr(child, "p"), bc, "p")
            };
            const extra = collectExtraAttributes(child, ballKnownAttrs);
            if (extra) ball.extraAttributes = extra;
            balls.push(ball);
        }
        if (ballElements.length === 0) fail(lc, "<balls> 至少需要一个 <ball>。");
    }

    const beamsets: BeamSetMetadata[] = [];
    const beamsetsElement = findXmlChild(element, "beamsets");
    if (beamsetsElement) {
        const setElements = beamsetsElement.children.filter(child => child.localName === "beamset");
        if (setElements.length > LIMITS.maxBeamSetsPerLattice) {
            fail(lc, `beamset 数 ${setElements.length} 超过限制 ${LIMITS.maxBeamSetsPerLattice}。`);
        }
        for (let i = 0; i < setElements.length; i++) {
            const child = setElements[i];
            const sc = `${lc} beamset[${i}]`;
            const attributes: Record<string, string> = {};
            for (const [key, value] of Object.entries(child.attributes)) {
                if (key === "xmlns" || key.startsWith("xmlns:")) continue;
                setOwn(attributes, key, value);
            }
            const refs: number[] = [];
            const ballRefs: number[] = [];
            const seenRefs = new Set<number>();
            const seenBallRefs = new Set<number>();
            let refCount = 0;
            for (const sub of child.children) {
                if (sub.localName === "ref") {
                    const index = parseResourceIndex(attr(sub, "index"), sc, "ref index");
                    if (index >= beams.length) fail(sc, `ref index=${index} 越界（beam 数 ${beams.length}）。`);
                    if (!seenRefs.has(index)) {
                        seenRefs.add(index);
                        refs.push(index);
                    }
                    if (++refCount > LIMITS.maxRefsPerBeamSet) fail(sc, `beamset 引用数超过限制 ${LIMITS.maxRefsPerBeamSet}。`);
                } else if (sub.localName === "ballref") {
                    const index = parseResourceIndex(attr(sub, "index"), sc, "ballref index");
                    if (index >= balls.length) fail(sc, `ballref index=${index} 越界（ball 数 ${balls.length}）。`);
                    if (!seenBallRefs.has(index)) {
                        seenBallRefs.add(index);
                        ballRefs.push(index);
                    }
                    if (++refCount > LIMITS.maxRefsPerBeamSet) fail(sc, `beamset 引用数超过限制 ${LIMITS.maxRefsPerBeamSet}。`);
                }
            }
            beamsets.push({
                index: i,
                name: attr(child, "name"),
                identifier: attr(child, "identifier"),
                attributes,
                refs,
                ballRefs
            });
        }
    }

    const latticeOptions = state.options.beamLattice ?? {};
    const adaptiveEnabled = latticeOptions.adaptive !== false;
    const maxRadial = clampInt(latticeOptions.maxRadialSegments ?? LIMITS.maxRadialSegments, 3, LIMITS.maxRadialSegments);
    const maxSphere = clampInt(latticeOptions.maxSphereRings ?? LIMITS.maxSphereRings, 2, LIMITS.maxSphereRings);
    const maxHemi = clampInt(latticeOptions.maxHemisphereRings ?? LIMITS.maxSphereRings, 2, LIMITS.maxSphereRings);
    const minRadial = clampInt(latticeOptions.minRadialSegments ?? BEAM_LATTICE_MIN_RADIAL_SEGMENTS, 3, maxRadial);
    const minRings = clampInt(BEAM_LATTICE_MIN_RINGS, 2, Math.min(maxSphere, maxHemi));
    const fixedRadial = typeof latticeOptions.radialSegments === "number"
        ? clampInt(latticeOptions.radialSegments, 3, maxRadial) : undefined;
    const fixedSphereRings = typeof latticeOptions.sphereRings === "number"
        ? clampInt(latticeOptions.sphereRings, 2, maxSphere) : undefined;
    const fixedHemiRings = typeof latticeOptions.hemisphereRings === "number"
        ? clampInt(latticeOptions.hemisphereRings, 2, maxHemi) : undefined;

    const resolvePrecision =
        /**
         * 确定给定半径对应的弦高精度值与来源。
         * @param r 梁或球的半径。
         * @returns 精度值与精度模式。
         */
        (r: number): {
        /** 该精度对应的弦高容差值。 */
        value: number;
        /** 精度来源：显式选项、precision 属性、相对比例或固定分段。 */
        mode: "explicit" | "attribute" | "relative" | "fixed"
    } => {
        if (!adaptiveEnabled) return { value: 0, mode: "fixed" };
        if (typeof latticeOptions.precision === "number" && latticeOptions.precision > 0) {
            return { value: latticeOptions.precision, mode: "explicit" };
        }
        if (precisionAttr !== undefined && precisionAttr > 0) {
            return { value: precisionAttr, mode: "attribute" };
        }
        if (fixedRadial !== undefined) {
            return { value: Math.max(1e-9, r * BEAM_LATTICE_DEFAULT_PRECISION_RATIO), mode: "fixed" };
        }
        return { value: Math.max(1e-9, r * BEAM_LATTICE_DEFAULT_PRECISION_RATIO), mode: "relative" };
    };
    const chordSegmentsFor =
        /**
         * 按弦高容差计算圆截面所需的最少径向分段数。
         * @param r 截面半径。
         * @param precisionValue 弦高容差值（不大于 0 时使用默认分段）。
         * @returns 径向分段数。
         */
        (r: number, precisionValue: number): number => {
        if (!(precisionValue > 0)) return clampInt(BEAM_LATTICE_RADIAL_SEGMENTS, 3, maxRadial);
        if (precisionValue >= r) return minRadial;
        const ratio = 1 - precisionValue / r;
        const angle = Math.acos(Math.max(-1, Math.min(1, ratio)));
        if (!(angle > 1e-9)) return maxRadial;
        return clampInt(Math.ceil(Math.PI / angle), minRadial, maxRadial);
    };
    const radialFor =
        /**
         * 确定给定半径的径向分段数（固定、非自适应或按弦高自适应）。
         * @param r 截面半径。
         * @returns 径向分段数。
         */
        (r: number): number => {
        if (fixedRadial !== undefined) return fixedRadial;
        if (!adaptiveEnabled) return clampInt(BEAM_LATTICE_RADIAL_SEGMENTS, 3, maxRadial);
        const precisionInfo = resolvePrecision(r);
        return chordSegmentsFor(r, precisionInfo.value);
    };
    const ringsFor =
        /**
         * 确定给定半径下整球或半球的纬向环数。
         * @param r 球半径。
         * @param hemisphere 为 true 时计算半球环数，否则计算整球环数。
         * @returns 纬向环数。
         */
        (r: number, hemisphere: boolean): number => {
        if (hemisphere) {
            if (fixedHemiRings !== undefined) return fixedHemiRings;
            if (!adaptiveEnabled) return clampInt(BEAM_LATTICE_HEMISPHERE_RINGS, 2, maxHemi);
            const precisionInfo = resolvePrecision(r);
            if (!(precisionInfo.value > 0) || precisionInfo.value >= r) return minRings;
            const step = 2 * Math.acos(Math.max(-1, Math.min(1, 1 - precisionInfo.value / r)));
            if (!(step > 1e-9)) return maxHemi;
            return clampInt(Math.ceil((Math.PI / 2) / step), minRings, maxHemi);
        }
        if (fixedSphereRings !== undefined) return fixedSphereRings;
        if (!adaptiveEnabled) return clampInt(BEAM_LATTICE_SPHERE_RINGS, 2, maxSphere);
        const precisionInfo = resolvePrecision(r);
        if (!(precisionInfo.value > 0) || precisionInfo.value >= r) return minRings;
        const step = 2 * Math.acos(Math.max(-1, Math.min(1, 1 - precisionInfo.value / r)));
        if (!(step > 1e-9)) return maxSphere;
        return clampInt(Math.ceil(Math.PI / step), minRings, maxSphere);
    };

    let maxRadialUsed = 0;
    let maxSphereRingsUsed = 0;
    let maxHemiRingsUsed = 0;

    const positions: number[] = [];
    const triangles: GeneratedTriangle[] = [];
    /** 每个封闭图元（一根梁或一个球）的三角形范围，用于逐图元裁剪（重叠图元按并集语义保留）。 */
    const triangleGroups: Array<{
        /** 该图元三角形范围的起始下标。 */
        start: number;
        /** 该图元三角形范围的结束下标（不含）。 */
        end: number
    }> = [];
    let beamTriangleCount = 0;
    let ballTriangleCount = 0;
    const pushVertex =
        /**
         * 追加一个顶点并返回其索引（位于基础顶点之后）。
         * @param pt 顶点坐标。
         * @returns 新顶点的索引。
         */
        (pt: Vec3): number => {
        const index = vertexCount + positions.length / 3;
        positions.push(pt.x, pt.y, pt.z);
        return index;
    };
    const pushTriangle =
        /**
         * 追加一个三角形，并按 isBall 累计梁/球三角形数量。
         * @param a 第一个顶点索引。
         * @param b 第二个顶点索引。
         * @param c 第三个顶点索引。
         * @param spec 三角形的属性 spec。
         * @param isBall 是否属于球几何。
         */
        (a: number, b: number, c: number, spec: TrianglePropertySpec, isBall: boolean): void => {
        triangles.push({ indices: [a, b, c], spec });
        if (isBall) ballTriangleCount++;
        else beamTriangleCount++;
    };
    const addDisc =
        /**
         * 生成平面圆形端盖（butt）；可复用已存在的 equator 环顶点。
         * @param center 圆盘中心。
         * @param outwardAxis 圆盘朝外的单位轴。
         * @param r 圆盘半径。
         * @param segments 径向分段数。
         * @param spec 三角形的属性 spec。
         * @param isBall 是否属于球几何。
         * @param [equator] 可复用的环顶点索引（长度等于 segments 时复用）。
         */
        (center: Vec3, outwardAxis: Vec3, r: number, segments: number, spec: TrianglePropertySpec, isBall: boolean, equator?: number[]): void => {
        const { u, v } = makeRightHandedBasis(outwardAxis);
        const centerIndex = pushVertex(center);
        let ring: number[];
        if (equator && equator.length === segments) {
            ring = equator;
        } else {
            ring = [];
            for (let k = 0; k < segments; k++) {
                const theta = (k / segments) * Math.PI * 2;
                const dir = vecAdd(vecScale(u, Math.cos(theta)), vecScale(v, Math.sin(theta)));
                ring.push(pushVertex(vecAdd(center, vecScale(dir, r))));
            }
        }
        for (let k = 0; k < segments; k++) {
            pushTriangle(centerIndex, ring[k], ring[(k + 1) % segments], spec, isBall);
        }
    };
    /**
     * 生成从 equator 到极点的半球端盖（共享 equator 顶点索引，得到几何封闭的梁端）。
     * equator 必须已按 outwardAxis 的右手方向逆时针排列。
     */
    const addHemisphereCap =
        /**
         * 由 equator 环向极点逐环生成封闭半球端盖。
         * @param center 半球球心。
         * @param outwardAxis 半球朝外的单位轴。
         * @param r 半球半径。
         * @param segments 径向分段数。
         * @param rings 半球纬向环数（含 equator 与极点之间的环）。
         * @param equator 已按右手方向逆时针排列的 equator 顶点索引。
         * @param spec 三角形的属性 spec。
         * @param isBall 是否属于球几何。
         */
        (
        center: Vec3, outwardAxis: Vec3, r: number, segments: number, rings: number,
        equator: number[], spec: TrianglePropertySpec, isBall: boolean
    ): void => {
        const { u, v } = makeRightHandedBasis(outwardAxis);
        let previous = equator;
        for (let j = 1; j < rings; j++) {
            const phi = (j / rings) * (Math.PI / 2);
            const ringCenter = vecAdd(center, vecScale(outwardAxis, r * Math.sin(phi)));
            const ringRadius = r * Math.cos(phi);
            const ring: number[] = [];
            for (let k = 0; k < segments; k++) {
                const theta = (k / segments) * Math.PI * 2;
                const dir = vecAdd(vecScale(u, Math.cos(theta)), vecScale(v, Math.sin(theta)));
                ring.push(pushVertex(vecAdd(ringCenter, vecScale(dir, ringRadius))));
            }
            for (let k = 0; k < segments; k++) {
                const k2 = (k + 1) % segments;
                const a = previous[k], b = previous[k2], c = ring[k2], d = ring[k];
                pushTriangle(a, b, c, spec, isBall);
                pushTriangle(a, c, d, spec, isBall);
            }
            previous = ring;
        }
        const pole = pushVertex(vecAdd(center, vecScale(outwardAxis, r)));
        for (let k = 0; k < segments; k++) {
            pushTriangle(previous[k], previous[(k + 1) % segments], pole, spec, isBall);
        }
    };
    /** 生成整球（球心 center，半径 r）；极点与经线环共享顶点索引，封闭无重叠。 */
    const addSphere =
        /**
         * 生成封闭整球几何（极点与纬环共享顶点）。
         * @param center 球心。
         * @param r 球半径。
         * @param spec 三角形的属性 spec。
         * @param isBall 是否属于球几何（用于三角形计数）。
         */
        (center: Vec3, r: number, spec: TrianglePropertySpec, isBall: boolean): void => {
        const segments = radialFor(r);
        const rings = ringsFor(r, false);
        maxRadialUsed = Math.max(maxRadialUsed, segments);
        maxSphereRingsUsed = Math.max(maxSphereRingsUsed, rings);
        const axis = { x: 0, y: 0, z: 1 };
        const { u, v } = makeRightHandedBasis(axis);
        const ringsList: number[][] = [];
        for (let j = 1; j < rings; j++) {
            const phi = -Math.PI / 2 + (j / rings) * Math.PI;
            const ringCenter = vecAdd(center, vecScale(axis, r * Math.sin(phi)));
            const ringRadius = r * Math.cos(phi);
            const ring: number[] = [];
            for (let k = 0; k < segments; k++) {
                const theta = (k / segments) * Math.PI * 2;
                const dir = vecAdd(vecScale(u, Math.cos(theta)), vecScale(v, Math.sin(theta)));
                ring.push(pushVertex(vecAdd(ringCenter, vecScale(dir, ringRadius))));
            }
            ringsList.push(ring);
        }
        const bottomPole = pushVertex(vecAdd(center, vecScale(axis, -r)));
        const topPole = pushVertex(vecAdd(center, vecScale(axis, r)));
        const first = ringsList[0];
        for (let k = 0; k < segments; k++) {
            pushTriangle(bottomPole, first[(k + 1) % segments], first[k], spec, isBall);
        }
        for (let j = 0; j + 1 < ringsList.length; j++) {
            for (let k = 0; k < segments; k++) {
                const k2 = (k + 1) % segments;
                const a = ringsList[j][k], b = ringsList[j][k2], c = ringsList[j + 1][k2], d = ringsList[j + 1][k];
                pushTriangle(a, b, c, spec, isBall);
                pushTriangle(a, c, d, spec, isBall);
            }
        }
        const last = ringsList[ringsList.length - 1];
        for (let k = 0; k < segments; k++) {
            pushTriangle(topPole, last[k], last[(k + 1) % segments], spec, isBall);
        }
    };

    const resolveBeamSpec =
        /**
         * 计算梁的生效属性组与属性索引（beam → lattice → object 逐级覆盖）。
         * @param beam 梁元数据。
         * @param bc 该梁的上下文（用于错误信息）。
         * @returns 填入三个属性索引的 spec。
         */
        (beam: BeamMetadata, bc: string): TrianglePropertySpec => {
        const effPid = beam.pid ?? pid ?? objectPid;
        const effP1 = beam.p1 ?? pindex ?? objectPindex;
        if (effPid !== undefined && effP1 === undefined) {
            fail(bc, "beam 指定了属性组但没有属性索引（beam/lattice 未定义 pindex，object 也未定义默认 pindex）。");
        }
        if (effPid === undefined && effP1 !== undefined) {
            fail(bc, "beam 指定了属性索引但没有 pid（beam/lattice/object 均未定义 pid）。");
        }
        return { pid: effPid, p1: effP1, p2: effP1, p3: effP1 };
    };

    const metadataClipping: BeamLatticeMetadata["clipping"] = clippingmodeRaw !== "none" && clippingmesh !== undefined
        ? { mode: clippingmodeRaw, clippingMesh: clippingmesh, applied: false }
        : undefined;
    let metadataRepresentation: BeamLatticeMetadata["representationMeshInfo"] = representationmesh !== undefined
        ? { objectId: representationmesh, applied: false }
        : undefined;

    const useRepresentation = representationmesh !== undefined &&
        representationObject !== undefined &&
        latticeOptions.useRepresentationMesh !== false;
    let mode: "triangulated" | "representation" = "triangulated";
    let generatedBallCount = 0;

    if (useRepresentation) {
        mode = "representation";
        const repGeometry = readRawMeshGeometry(part, representationmesh!);
        positions.push(...repGeometry.positions);
        for (const tri of repGeometry.triangles) {
            const spec: TrianglePropertySpec = { ...tri.spec };
            const effPid = spec.pid ?? representationObject!.pid ?? objectPid;
            const effP1 = spec.p1 ?? representationObject!.pindex ?? objectPindex;
            if (effPid !== undefined && effP1 !== undefined) {
                spec.pid = effPid;
                spec.p1 = effP1;
                spec.p2 = spec.p2 ?? effP1;
                spec.p3 = spec.p3 ?? effP1;
            } else {
                spec.noProperty = true;
                delete spec.pid;
                delete spec.p1;
                delete spec.p2;
                delete spec.p3;
            }
            triangles.push({ indices: tri.indices, spec });
        }
        // representation 几何顶点追加在 core 顶点之后：把局部索引平移为绝对索引。
        for (let ti = triangles.length - repGeometry.triangles.length; ti < triangles.length; ti++) {
            const idx = triangles[ti].indices;
            triangles[ti] = {
                indices: [idx[0] + vertexCount, idx[1] + vertexCount, idx[2] + vertexCount],
                spec: triangles[ti].spec
            };
        }
        beamTriangleCount = triangles.length;
        ballTriangleCount = 0;
        metadataRepresentation = {
            objectId: representationmesh!,
            applied: true,
            sourceVertexCount: repGeometry.positions.length / 3,
            sourceTriangleCount: repGeometry.triangles.length
        };
        if (metadataClipping) {
            metadataClipping.applied = false;
            metadataClipping.reason = "使用 representationmesh 替代 lattice 几何后不再对代表网格执行 lattice clipping。";
        }
    } else {
        for (let i = 0; i < beams.length; i++) {
            if ((i & 1023) === 0) throwIfAborted(state.options.signal);
            const beam = beams[i];
            if (beam.skipped) continue;
            const bc = `${lc} beam[${i}]`;
            const spec = resolveBeamSpec(beam, bc);
            const p1 = vertexAt(beam.v1);
            const p2 = vertexAt(beam.v2);
            const delta = vecSub(p2, p1);
            const length = Math.hypot(delta.x, delta.y, delta.z);
            if (!(length > 0)) continue;
            const groupStart = triangles.length;
            const axis = vecScale(delta, 1 / length);
            const segments = radialFor(Math.max(beam.r1, beam.r2));
            maxRadialUsed = Math.max(maxRadialUsed, segments);
            const { u, v } = makeRightHandedBasis(axis);
            const ring1: number[] = [];
            const ring2: number[] = [];
            for (let k = 0; k < segments; k++) {
                const theta = (k / segments) * Math.PI * 2;
                const dir = vecAdd(vecScale(u, Math.cos(theta)), vecScale(v, Math.sin(theta)));
                ring1.push(pushVertex(vecAdd(p1, vecScale(dir, beam.r1))));
                ring2.push(pushVertex(vecAdd(p2, vecScale(dir, beam.r2))));
            }
            for (let k = 0; k < segments; k++) {
                const k2 = (k + 1) % segments;
                const a = ring1[k], b = ring1[k2], c = ring2[k2], d = ring2[k];
                pushTriangle(a, b, c, spec, false);
                pushTriangle(a, c, d, spec, false);
            }
            const negAxis = vecScale(axis, -1);
            // 绕 -axis 逆时针的 equator：ring1 顺序反转（保留 ring1[0] 起点）。
            const ring1NegOrder: number[] = [ring1[0]];
            for (let k = segments - 1; k >= 1; k--) ring1NegOrder.push(ring1[k]);
            const addCap =
                /**
                 * 按端盖模式为梁端生成 butt 圆盘或半球端盖。
                 * @param center 端盖中心。
                 * @param outward 朝外轴。
                 * @param r 端盖半径。
                 * @param capMode 端盖模式。
                 * @param equator 已按朝外轴右手方向排列的环顶点。
                 */
                (center: Vec3, outward: Vec3, r: number, capMode: CapMode, equator: number[]): void => {
                if (capMode === "butt") {
                    addDisc(center, outward, r, segments, spec, false, equator);
                } else {
                    // cap="sphere"/"hemisphere"：梁体与端球体的并集外表面 = 圆锥台侧面 + 半球（无内部重叠平面/整球）。
                    const hemiRings = ringsFor(r, true);
                    maxHemiRingsUsed = Math.max(maxHemiRingsUsed, hemiRings);
                    // 对 r1/r2 不同的圆锥台：球体靠内一侧位于圆锥台内部，并集外表面同样为端点半球。
                    addHemisphereCap(center, outward, r, segments, hemiRings, equator, spec, false);
                }
            };
            addCap(p1, negAxis, beam.r1, beam.cap1, ring1NegOrder);
            addCap(p2, axis, beam.r2, beam.cap2, ring2);
            if (triangles.length > groupStart) triangleGroups.push({ start: groupStart, end: triangles.length });
        }

        const addBallGeometry =
            /**
             * 计算球的生效属性并生成球几何。
             * @param ball 球元数据。
             * @param bc 该球的上下文（用于错误信息）。
             */
            (ball: BallMetadata, bc: string): void => {
            const effPid = ball.pid ?? pid ?? objectPid;
            const effP = ball.p ?? pindex ?? objectPindex;
            if (effPid !== undefined && effP === undefined) {
                fail(bc, "ball 指定了属性组但没有属性索引（ball/lattice 未定义 pindex，object 也未定义默认 pindex）。");
            }
            if (effPid === undefined && effP !== undefined) {
                fail(bc, "ball 指定了属性索引但没有 pid（ball/lattice/object 均未定义 pid）。");
            }
            const groupStart = triangles.length;
            addSphere(vertexAt(ball.vindex), ball.r, { pid: effPid, p1: effP, p2: effP, p3: effP }, true);
            if (triangles.length > groupStart) triangleGroups.push({ start: groupStart, end: triangles.length });
            generatedBallCount++;
        };
        if (ballmode === "mixed") {
            for (let i = 0; i < balls.length; i++) addBallGeometry(balls[i], `${lc} ball[${i}]`);
        } else if (ballmode === "all") {
            const endVertices = new Set<number>();
            for (const beam of beams) {
                if (beam.skipped) continue;
                endVertices.add(beam.v1);
                endVertices.add(beam.v2);
            }
            const explicitByVertex = new Map<number, BallMetadata>();
            for (const ball of balls) {
                explicitByVertex.set(ball.vindex, ball);
                if (!endVertices.has(ball.vindex)) {
                    addBallGeometry(ball, `${lc} ball[${ball.index}]`);
                }
            }
            for (const vindex of endVertices) {
                const explicit = explicitByVertex.get(vindex);
                if (explicit) {
                    addBallGeometry(explicit, `${lc} ball[${explicit.index}]`);
                } else {
                    const generated: BallMetadata = {
                        index: balls.length,
                        vindex,
                        r: ballradius!,
                        generated: true
                    };
                    balls.push(generated);
                    addBallGeometry(generated, `${lc} generated ball[${generated.index}]`);
                }
            }
        }

        if (metadataClipping && clippingmodeRaw !== "none" && clippingmesh !== undefined) {
            if (latticeOptions.clipping === false) {
                metadataClipping.applied = false;
                metadataClipping.reason = "options.beamLattice.clipping=false 禁用了 CSG 裁剪。";
            } else {
                const clipGeometry = readRawMeshGeometry(part, clippingmesh);
                const clipObject = clippingObject!;
                const corePositions: number[] = new Array(vertexCount * 3);
                for (let i = 0; i < vertexCount * 3; i++) corePositions[i] = vertexPositions[i];
                const fullPositions = corePositions.concat(positions);
                const clipInputs: CsgTriangleInput<{
                    /** 裁剪体三角形的属性 spec。 */
                    spec: TrianglePropertySpec
                }>[] = [];
                for (const tri of clipGeometry.triangles) {
                    const ia = tri.indices[0], ib = tri.indices[1], ic = tri.indices[2];
                    const spec: TrianglePropertySpec = { ...tri.spec };
                    const effPid = spec.pid ?? clipObject.pid;
                    const effP1 = spec.p1 ?? clipObject.pindex;
                    if (effPid !== undefined && effP1 !== undefined) {
                        spec.pid = effPid;
                        spec.p1 = effP1;
                        spec.p2 = spec.p2 ?? effP1;
                        spec.p3 = spec.p3 ?? effP1;
                    } else {
                        spec.noProperty = true;
                        delete spec.pid;
                        delete spec.p1;
                        delete spec.p2;
                        delete spec.p3;
                    }
                    clipInputs.push({
                        a: { x: clipGeometry.positions[ia * 3], y: clipGeometry.positions[ia * 3 + 1], z: clipGeometry.positions[ia * 3 + 2] },
                        b: { x: clipGeometry.positions[ib * 3], y: clipGeometry.positions[ib * 3 + 1], z: clipGeometry.positions[ib * 3 + 2] },
                        c: { x: clipGeometry.positions[ic * 3], y: clipGeometry.positions[ic * 3 + 1], z: clipGeometry.positions[ic * 3 + 2] },
                        prop: { spec }
                    });
                }
                const inputTriangleCount = triangles.length;
                const operation = clippingmodeRaw === "inside" ? "intersect" : "subtract";
                const newPositions: number[] = [];
                const newTriangles: GeneratedTriangle[] = [];
                let outputPolygons = 0;
                let outputVertices = 0;
                let skippedDegenerateInputs = 0;
                // 按封闭图元（每根梁 / 每个球）分别裁剪：重叠梁/球按 3MF positive fill 并集语义保留，
                // 避免把多个相互重叠的封闭壳当作单一实体送入 BSP 造成内部面误判。
                const groups = triangleGroups.length > 0 ? triangleGroups : [{ start: 0, end: triangles.length }];
                for (const group of groups) {
                    if (group.end <= group.start) continue;
                    throwIfAborted(state.options.signal);
                    const latticeInputs: CsgTriangleInput<{
                        /** lattice 三角形的属性 spec。 */
                        spec: TrianglePropertySpec
                    }>[] = [];
                    for (let ti = group.start; ti < group.end; ti++) {
                        const tri = triangles[ti];
                        const ia = tri.indices[0], ib = tri.indices[1], ic = tri.indices[2];
                        latticeInputs.push({
                            a: { x: fullPositions[ia * 3], y: fullPositions[ia * 3 + 1], z: fullPositions[ia * 3 + 2] },
                            b: { x: fullPositions[ib * 3], y: fullPositions[ib * 3 + 1], z: fullPositions[ib * 3 + 2] },
                            c: { x: fullPositions[ic * 3], y: fullPositions[ic * 3 + 1], z: fullPositions[ic * 3 + 2] },
                            prop: { spec: tri.spec }
                        });
                    }
                    let csgResult;
                    try {
                        csgResult = csgOperate(latticeInputs, clipInputs, operation, {
                            maxPolygons: 400000,
                            onIteration:
                                /**
                                 * 在每次 CSG 迭代时检查取消信号。
                                 */
                                () => throwIfAborted(state.options.signal)
                        });
                    } catch (error) {
                        fail(`${lc} clipping`, `CSG 裁剪失败: ${describeError(error)}`);
                    }
                    outputPolygons += csgResult.stats.outputPolygons;
                    outputVertices += csgResult.stats.outputVertices;
                    skippedDegenerateInputs += csgResult.stats.skippedDegenerateInputs;
                    const triangulated = triangulateCsgPolygons(csgResult.polygons);
                    const offset = vertexCount + newPositions.length / 3;
                    newPositions.push(...triangulated.positions);
                    for (const tri of triangulated.triangles) {
                        newTriangles.push({
                            indices: [tri.indices[0] + offset, tri.indices[1] + offset, tri.indices[2] + offset],
                            spec: tri.prop.spec
                        });
                    }
                }
                positions.length = 0;
                positions.push(...newPositions);
                triangles.length = 0;
                triangles.push(...newTriangles);
                beamTriangleCount = triangles.length;
                ballTriangleCount = 0;
                metadataClipping.applied = true;
                metadataClipping.inputTriangles = inputTriangleCount;
                metadataClipping.clippingMeshTriangles = clipGeometry.triangles.length;
                metadataClipping.outputTriangles = triangles.length;
                metadataClipping.outputPolygons = outputPolygons;
                metadataClipping.outputVertices = outputVertices;
                metadataClipping.skippedDegenerateInputs = skippedDegenerateInputs;
            }
        }
    }

    const representativePrecision = resolvePrecision(beamOrBallRadiusDefault(beams, balls, radius, ballradius));
    const metadata: BeamLatticeMetadata = {
        partPath: part.path,
        objectId: 0,
        objectName: "",
        extraAttributes,
        minlength,
        precision: precisionAttr,
        radius,
        cap,
        clippingmode: clippingmodeRaw,
        clippingmesh,
        representationmesh,
        pid,
        pindex,
        ballmode,
        ballradius,
        beams,
        balls,
        beamsets,
        ...(metadataClipping ? { clipping: metadataClipping } : {}),
        ...(metadataRepresentation ? { representationMeshInfo: metadataRepresentation } : {}),
        geometry: {
            mode,
            radialSegments: maxRadialUsed,
            sphereRings: maxSphereRingsUsed,
            hemisphereRings: maxHemiRingsUsed,
            beamCount: beams.filter(beam => !beam.skipped).length,
            ballCount: generatedBallCount,
            skippedShortBeamCount: beams.filter(beam => beam.skipped).length,
            triangleCount: triangles.length,
            vertexCount: positions.length / 3,
            beamTriangleCount,
            ballTriangleCount,
            tessellation: {
                adaptive: adaptiveEnabled,
                precisionMode: representativePrecision.mode,
                ...(representativePrecision.mode === "explicit" || representativePrecision.mode === "attribute"
                    ? { precision: representativePrecision.value } : {}),
                relativePrecisionRatio: BEAM_LATTICE_DEFAULT_PRECISION_RATIO,
                minRadialSegments: minRadial,
                maxRadialSegments: maxRadial
            }
        }
    };
    return { metadata, positions, triangles };
}

/**
 * 取所有梁/球与默认半径中的最大半径，用于代表性精度估算。
 * @param beams 梁列表。
 * @param balls 球列表。
 * @param radius 默认梁半径。
 * @param ballradius 默认球半径。
 * @returns 最大半径。
 */
function beamOrBallRadiusDefault(
    beams: BeamMetadata[],
    balls: BallMetadata[],
    radius: number | undefined,
    ballradius: number | undefined
): number {
    let maxR = radius ?? ballradius ?? 1;
    for (const beam of beams) maxR = Math.max(maxR, beam.r1, beam.r2);
    for (const ball of balls) maxR = Math.max(maxR, ball.r);
    return maxR;
}

// ---------------------------------------------------------------------------
// Slice 扩展
// ---------------------------------------------------------------------------

/**
 * 解析单个 `<slice>`（顶点与 polygon/segment 结构）。
 * @param element `<slice>` 元素。
 * @param context 错误上下文。
 * @returns 解析后的切片数据。
 */
function parseSliceData(element: XmlElement, context: string): SliceData {
    const ztop = parseFiniteNumber(requiredAttr(element, "ztop", context), context, "ztop");
    const verticesElement = findXmlChild(element, "vertices");
    const vertices: Array<{
        /** 顶点 X 坐标。 */
        x: number;
        /** 顶点 Y 坐标。 */
        y: number
    }> = [];
    if (verticesElement) {
        const vertexElements = verticesElement.children;
        if (vertexElements.length > LIMITS.maxSliceVerticesPerSlice) {
            fail(context, `slice 顶点数 ${vertexElements.length} 超过限制 ${LIMITS.maxSliceVerticesPerSlice}。`);
        }
        for (let i = 0; i < vertexElements.length; i++) {
            const child = vertexElements[i];
            const vc = `${context} vertex[${i}]`;
            if (child.localName !== "vertex") fail(context, `<vertices> 仅允许 <vertex>，发现 <${child.name}>。`);
            vertices.push({
                x: parseFiniteNumber(attr(child, "x"), vc, "x"),
                y: parseFiniteNumber(attr(child, "y"), vc, "y")
            });
        }
    }
    const polygons: SlicePolygonData[] = [];
    for (const child of element.children) {
        if (child.localName !== "polygon") continue;
        const pc = `${context} polygon[${polygons.length}]`;
        const startv = parseResourceIndex(attr(child, "startv"), pc, "startv");
        if (startv >= vertices.length) {
            fail(pc, `startv 顶点索引越界: ${startv}（顶点数 ${vertices.length}）。`);
        }
        const segments: SliceSegmentData[] = [];
        for (const segEl of child.children) {
            if (segEl.localName !== "segment") continue;
            if (segments.length >= LIMITS.maxSliceSegmentsPerPolygon) {
                fail(pc, `segment 数超过限制 ${LIMITS.maxSliceSegmentsPerPolygon}。`);
            }
            const sc = `${pc} segment[${segments.length}]`;
            const v2 = parseResourceIndex(attr(segEl, "v2"), sc, "v2");
            if (v2 >= vertices.length) {
                fail(sc, `v2 顶点索引越界: ${v2}（顶点数 ${vertices.length}）。`);
            }
            const segment: SliceSegmentData = {
                v2,
                p1: attr(segEl, "p1") === undefined ? undefined : parseResourceIndex(attr(segEl, "p1"), sc, "p1"),
                p2: attr(segEl, "p2") === undefined ? undefined : parseResourceIndex(attr(segEl, "p2"), sc, "p2"),
                pid: attr(segEl, "pid") === undefined ? undefined : parseResourceId(attr(segEl, "pid"), sc, "pid")
            };
            const extra = collectExtraAttributes(segEl, new Set(["v2", "p1", "p2", "pid"]));
            if (extra) segment.extraAttributes = extra;
            segments.push(segment);
        }
        if (segments.length === 0) fail(pc, "<polygon> 至少需要一个 <segment>。");
        const polygonExtra = collectExtraAttributes(child, new Set(["startv"]));
        polygons.push({
            startv,
            segments,
            ...(polygonExtra ? { extraAttributes: polygonExtra } : {})
        });
    }
    if (polygons.length > 0 && !verticesElement) {
        fail(context, "slice 含有 <polygon> 时缺少 <vertices>。");
    }
    return { ztop, vertices, polygons };
}

/**
 * 解析 `<slicestack>`（内联 slices 或外部 slicerefs）。
 * @param part 所属 model part。
 * @param element `<slicestack>` 元素。
 * @param id 切片栈资源 id。
 * @returns 解析后的切片栈数据。
 */
function parseSliceStack(part: ModelPart, element: XmlElement, id: number): SliceStackData {
    const context = `part "${part.path}" <${element.name}> id=${id}`;
    const zbottom = attr(element, "zbottom") === undefined ? 0 : parseFiniteNumber(attr(element, "zbottom"), context, "zbottom");
    const sliceElements: XmlElement[] = [];
    const refElements: XmlElement[] = [];
    for (const child of element.children) {
        if (child.localName === "slice") sliceElements.push(child);
        else if (child.localName === "sliceref") refElements.push(child);
    }
    if (sliceElements.length > 0 && refElements.length > 0) {
        fail(context, "slicestack 不能同时包含 <slice> 与 <sliceref>。");
    }
    if (sliceElements.length > LIMITS.maxSlicesPerStack) {
        fail(context, `slice 数 ${sliceElements.length} 超过限制 ${LIMITS.maxSlicesPerStack}。`);
    }
    if (refElements.length > LIMITS.maxSliceRefsPerStack) {
        fail(context, `sliceref 数 ${refElements.length} 超过限制 ${LIMITS.maxSliceRefsPerStack}。`);
    }
    if (sliceElements.length > 0) {
        const slices: SliceData[] = [];
        let previousZtop: number | undefined;
        for (let i = 0; i < sliceElements.length; i++) {
            const slice = parseSliceData(sliceElements[i], `${context} slice[${i}]`);
            if (previousZtop !== undefined && !(slice.ztop > previousZtop)) {
                fail(context, `slice[${i}] ztop=${slice.ztop} 必须严格大于前一个 ztop=${previousZtop}。`);
            }
            previousZtop = slice.ztop;
            slices.push(slice);
        }
        return { id, partPath: part.path, zbottom, slices };
    }
    if (refElements.length > 0) {
        const slicerefs: SliceRefData[] = [];
        for (let i = 0; i < refElements.length; i++) {
            const child = refElements[i];
            const rc = `${context} sliceref[${i}]`;
            const slicestackid = parseResourceId(attr(child, "slicestackid"), rc, "slicestackid");
            const slicepath = requiredAttr(child, "slicepath", rc).trim();
            if (!slicepath) fail(rc, "slicepath 不能为空。");
            const ref: SliceRefData = {
                slicestackid,
                slicepath,
                ztop: attr(child, "ztop") === undefined ? undefined : parseFiniteNumber(attr(child, "ztop"), rc, "ztop")
            };
            const extra = collectExtraAttributes(child, new Set(["slicestackid", "slicepath", "ztop"]));
            if (extra) ref.extraAttributes = extra;
            slicerefs.push(ref);
        }
        return { id, partPath: part.path, zbottom, slicerefs };
    }
    return { id, partPath: part.path, zbottom, slices: [] };
}

/**
 * 解析切片栈并展开外部 sliceref，返回按 ztop 递增排列的切片列表。
 * @param state 解析状态（缓存与加载外部 part）。
 * @param part 切片栈所属的 model part。
 * @param stackId slicestack id。
 * @param context 错误上下文。
 * @param [depth] sliceref 展开深度（嵌套引用会被拒绝）。
 * @returns 切片数组与外部来源信息。
 */
function resolveSliceStack(
    state: ParserState,
    part: ModelPart,
    stackId: number,
    context: string,
    depth: number = 0
): {
    /** 解析得到的切片数组。 */
    slices: SliceData[];
    /** 通过 sliceref 引入的来源信息。 */
    sourceSliceRefs?: Array<{
        /** 来源 model part 路径。 */
        partPath: string;
        /** 来源 slicestack id。 */
        stackId: number;
        /** 来源切片栈的切片数。 */
        sliceCount: number;
        /** 来源切片栈的底部 Z 高度。 */
        zBottom: number
    }>
} {
    const cacheKey = `${part.path}#${stackId}#${depth}`;
    const cached = state.sliceStackCache.get(cacheKey);
    if (cached) return cached;
    const stack = part.sliceStacks.get(stackId);
    if (!stack) fail(context, `引用的 slicestack id=${stackId} 在 part "${part.path}" 中不存在。`);
    if (stack.slices !== undefined) {
        const result = { slices: stack.slices };
        state.sliceStackCache.set(cacheKey, result);
        return result;
    }
    if (depth > 0) {
        fail(context, `sliceref 不允许嵌套引用（part "${part.path}" slicestack id=${stackId}）。`);
    }
    const slices: SliceData[] = [];
    const sourceSliceRefs: Array<{
        /** 来源 model part 路径。 */
        partPath: string;
        /** 来源 slicestack id。 */
        stackId: number;
        /** 来源切片栈的切片数。 */
        sliceCount: number;
        /** 来源切片栈的底部 Z 高度。 */
        zBottom: number
    }> = [];
    let lastZtop: number | undefined;
    for (let i = 0; i < (stack.slicerefs?.length ?? 0); i++) {
        const ref = stack.slicerefs![i];
        const rc = `${context} sliceref[${i}]`;
        const targetPart = loadPartByPath(state, part.path, ref.slicepath, rc);
        const targetStack = targetPart.sliceStacks.get(ref.slicestackid);
        if (!targetStack) {
            fail(rc, `sliceref 引用的 slicestack id=${ref.slicestackid} 在 part "${targetPart.path}" 中不存在。`);
        }
        if (targetStack.slicerefs !== undefined && targetStack.slicerefs.length > 0) {
            fail(rc, `sliceref 不允许嵌套：part "${targetPart.path}" slicestack id=${ref.slicestackid} 仍包含 sliceref。`);
        }
        const targetSlices = targetStack.slices ?? [];
        sourceSliceRefs.push({
            partPath: targetPart.path,
            stackId: ref.slicestackid,
            sliceCount: targetSlices.length,
            zBottom: targetStack.zbottom
        });
        for (const slice of targetSlices) {
            if (lastZtop !== undefined && !(slice.ztop > lastZtop)) {
                fail(rc, `引用切片 ztop=${slice.ztop} 必须严格大于前一个切片 ztop=${lastZtop}。`);
            }
            lastZtop = slice.ztop;
            slices.push(slice);
        }
    }
    const result = { slices, sourceSliceRefs };
    state.sliceStackCache.set(cacheKey, result);
    return result;
}

/**
 * 解析 segment 的生效属性组、两端索引以及对应的材质名与颜色。
 * @param state 解析状态（记录不支持的属性组）。
 * @param part 所属 model part。
 * @param object 所属切片 object。
 * @param segment 待解析的线段。
 * @param context 错误上下文。
 * @returns 生效属性与两端的材质/颜色信息。
 */
function resolveSliceSegmentProperties(
    state: ParserState,
    part: ModelPart,
    object: ParsedObject,
    segment: SliceSegmentData,
    context: string
): {
    /** 生效的属性组 id（segment 覆盖 object 默认值）。 */
    effPid?: number;
    /** 生效的起点属性索引。 */
    effP1?: number;
    /** 生效的终点属性索引。 */
    effP2?: number;
    /** 起点端材质名。 */
    p1Material?: string;
    /** 终点端材质名。 */
    p2Material?: string;
    /** 起点端颜色。 */
    p1Color?: RgbaColor;
    /** 终点端颜色。 */
    p2Color?: RgbaColor;
} {
    const effPid = segment.pid ?? object.pid;
    const effP1 = segment.p1 ?? object.pindex;
    const effP2 = segment.p2 ?? effP1;
    if (effPid === undefined || effP1 === undefined) return { effPid, effP1, effP2 };
    const group = part.groups.get(effPid);
    if (!group) {
        if (part.resourceKinds.has(effPid)) {
            state.unsupportedPropertyGroups.add(`${part.path}#${effPid}`);
        }
        return { effPid, effP1, effP2 };
    }
    if (effP1 >= group.count || (effP2 !== undefined && effP2 >= group.count)) {
        fail(context, `切片属性索引越界（组 pid=${effPid} 条目数 ${group.count}）。`);
    }
    return {
        effPid,
        effP1,
        effP2,
        p1Material: group.materialNames[effP1],
        p2Material: group.materialNames[effP2 ?? effP1],
        p1Color: group.entries?.[effP1],
        p2Color: group.entries?.[effP2 ?? effP1]
    };
}

/**
 * 构建切片 object 的网格（轮廓线 + 按规则填充面）及完整元数据。
 * @param state 解析状态（缓存统计与元数据）。
 * @param part 所属 model part。
 * @param object 切片 object 定义。
 * @param context 错误上下文。
 * @returns 切片网格与元数据。
 */
function buildSliceGeometry(
    state: ParserState,
    part: ModelPart,
    object: ParsedObject,
    context: string
): {
    /** 生成的切片网格（顶点、轮廓线与填充面）。 */
    mesh: Mesh;
    /** 切片 object 的元数据。 */
    metadata: SliceObjectMetadata
} {
    const cacheKey = `${part.path}#${object.id}`;
    const cached = state.sliceGeometryCache.get(cacheKey);
    if (cached) return cached;
    if (object.sliceStackId === undefined) fail(context, "object 缺少 slicestackid。");
    const targetPart = object.slicePath
        ? loadPartByPath(state, part.path, object.slicePath, context)
        : part;
    const resolved = resolveSliceStack(state, targetPart, object.sliceStackId, context);
    const objectType = (object.type ?? "model").trim();
    const fillRequested = state.options.sliceFill !== false &&
        (objectType === "model" || objectType === "solidsupport");
    const fillRule: SliceFillRule = state.options.sliceFillRule ?? "positive";
    const triangulationMethod = state.options.sliceTriangulation ?? "auto";
    const fillSkipReason = state.options.sliceFill === false
        ? "options.sliceFill=false"
        : (objectType !== "model" && objectType !== "solidsupport")
            ? `object type="${objectType}" 按 Slice 规范不执行多边形填充`
            : undefined;

    const vertexData: number[] = [];
    const lines: number[][] = [];
    const faces: Face[] = [];
    const colorRgb: number[] = [];
    const colorAlpha: number[] = [];
    const segmentMaterials: NonNullable<SliceObjectMetadata["segmentMaterials"]> = [];
    const lineProperties: SliceLineProperty[] = [];
    const sliceFillStats: NonNullable<SliceObjectMetadata["sliceFillStats"]> = [];
    let filledTriangleCount = 0;
    let fillAreaTotal = 0;
    let openPolygonCountTotal = 0;
    let fillMethodObserved: "earcut" | "arrangement" | "mixed" | undefined;

    for (let si = 0; si < resolved.slices.length; si++) {
        if ((si & 255) === 0) throwIfAborted(state.options.signal);
        const slice = resolved.slices[si];
        const base = vertexData.length / 4;
        for (const vertex of slice.vertices) {
            vertexData.push(vertex.x, vertex.y, slice.ztop, 1);
        }
        const rings: SliceRing2D[] = [];
        const polygonFirstProps: Array<ReturnType<typeof resolveSliceSegmentProperties>> = [];
        const vertexColorByIndex = new Map<number, RgbaColor>();
        const polygonInfo: Array<{
            /** 该 polygon 是否闭合。 */
            closed: boolean;
            /** 该 polygon 首个 segment 的属性解析结果（用于填充色）。 */
            first: ReturnType<typeof resolveSliceSegmentProperties>
        }> = [];
        let openPolygonCount = 0;

        for (let pi = 0; pi < slice.polygons.length; pi++) {
            const polygon = slice.polygons[pi];
            const pc = `${context} slice[${si}] polygon[${pi}]`;
            let current = polygon.startv;
            const ringVertexIndices: number[] = [current];
            const firstProps = polygon.segments.length > 0
                ? resolveSliceSegmentProperties(state, part, object, polygon.segments[0], `${pc} segment[0]`)
                : { effPid: undefined, effP1: undefined, effP2: undefined };
            polygonFirstProps.push(firstProps);
            for (let sgi = 0; sgi < polygon.segments.length; sgi++) {
                const segment = polygon.segments[sgi];
                const next = segment.v2;
                const lineIndices = [base + current, base + next];
                lines.push(lineIndices);
                if (state.totalSliceLines + lines.length > LIMITS.maxTotalSliceLines) {
                    fail(context, `切片线段总数超过限制 ${LIMITS.maxTotalSliceLines}。`);
                }
                const props = resolveSliceSegmentProperties(state, part, object, segment, `${pc} segment[${sgi}]`);
                // 构建逐顶点颜色表（用于填充三角形角颜色/渐变绑定）：出边 p1 优先，入边 p2 补缺。
                if (props.p1Color && !vertexColorByIndex.has(current)) vertexColorByIndex.set(current, props.p1Color);
                if (props.p2Color && !vertexColorByIndex.has(next)) vertexColorByIndex.set(next, props.p2Color);
                const gradient = props.effP1 !== undefined && props.effP2 !== undefined && props.effP1 !== props.effP2;
                if (props.p1Material !== undefined || props.p1Color !== undefined) {
                    segmentMaterials.push({
                        ztop: slice.ztop,
                        polygon: pi,
                        segment: sgi,
                        v2: segment.v2,
                        p1: segment.p1,
                        p2: segment.p2,
                        pid: segment.pid,
                        ...(props.p1Material !== undefined ? { material: props.p1Material } : {}),
                        ...(props.p1Color !== undefined ? { color: props.p1Color.hex } : {}),
                        ...(props.p2Material !== undefined ? { p2Material: props.p2Material } : {}),
                        ...(props.p2Color !== undefined ? { p2Color: props.p2Color.hex } : {}),
                        ...(props.p1Color !== undefined ? { p1Alpha: props.p1Color.a } : {}),
                        ...(props.p2Color !== undefined ? { p2Alpha: props.p2Color.a } : {}),
                        gradient,
                        interpolation: "linear"
                    });
                }
                lineProperties.push({
                    ztop: slice.ztop,
                    polygon: pi,
                    segment: sgi,
                    vertexIndices: [current, next],
                    ...(props.effPid !== undefined ? { pid: props.effPid } : {}),
                    ...(props.effP1 !== undefined ? { p1: props.effP1 } : {}),
                    ...(props.effP2 !== undefined ? { p2: props.effP2 } : {}),
                    ...(props.p1Material !== undefined ? { p1Material: props.p1Material } : {}),
                    ...(props.p2Material !== undefined ? { p2Material: props.p2Material } : {}),
                    ...(props.p1Color !== undefined ? { p1Color: props.p1Color.hex } : {}),
                    ...(props.p2Color !== undefined ? { p2Color: props.p2Color.hex } : {}),
                    ...(props.p1Color !== undefined ? { p1Alpha: props.p1Color.a } : {}),
                    ...(props.p2Color !== undefined ? { p2Alpha: props.p2Color.a } : {}),
                    gradient,
                    interpolation: "linear",
                    ...((props.p1Color || props.p2Color) ? {
                        colorStops: [
                            { t: 0, color: (props.p1Color ?? props.p2Color)!.hex, alpha: (props.p1Color ?? props.p2Color)!.a, ...(props.p1Material ? { material: props.p1Material } : {}) },
                            { t: 1, color: (props.p2Color ?? props.p1Color)!.hex, alpha: (props.p2Color ?? props.p1Color)!.a, ...(props.p2Material ? { material: props.p2Material } : {}) }
                        ]
                    } : {})
                });
                current = next;
            }
            // ringVertexIndices 以 startv 开始；逐 segment 追加 v2，闭合时末段回到 startv 不重复加入。
            let walk = polygon.startv;
            for (const segment of polygon.segments) {
                walk = segment.v2;
                if (walk === polygon.startv && segment === polygon.segments[polygon.segments.length - 1]) break;
                ringVertexIndices.push(walk);
            }
            const isClosed = walk === polygon.startv;
            polygonInfo.push({ closed: isClosed, first: firstProps });
            if (!isClosed) {
                openPolygonCount++;
                continue;
            }
            if (ringVertexIndices.length >= 3) {
                rings.push({
                    polygonIndex: pi,
                    points: ringVertexIndices.map(index => ({ x: slice.vertices[index].x, y: slice.vertices[index].y }))
                });
            }
        }

        let sliceTriangles = 0;
        let sliceArea = 0;
        let sliceMethod: "earcut" | "arrangement" | "none" = "none";
        if (fillRequested && rings.length > 0) {
            const result = triangulateSliceRings(rings, { fillRule, method: triangulationMethod });
            sliceMethod = result.method;
            fillMethodObserved = fillMethodObserved && fillMethodObserved !== result.method ? "mixed" : result.method;
            const pointBase = vertexData.length / 4;
            for (const point of result.points) {
                vertexData.push(point.x, point.y, slice.ztop, 1);
            }
            // 原始切片顶点颜色（按坐标量化）→ 用于填充三角形角颜色。
            const coordColor = new Map<string, RgbaColor>();
            for (const [vertexIndex, color] of vertexColorByIndex) {
                const v = slice.vertices[vertexIndex];
                coordColor.set(`${Math.round(v.x * 1e7)},${Math.round(v.y * 1e7)}`, color);
            }
            for (const tri of result.triangles) {
                const [a, b, c] = tri.indices;
                const pa = result.points[a], pb = result.points[b], pc = result.points[c];
                const area2 = (pb.x - pa.x) * (pc.y - pa.y) - (pb.y - pa.y) * (pc.x - pa.x);
                sliceArea += Math.abs(area2) * 0.5;
                const info = polygonInfo[tri.polygonIndex];
                const props = info?.first ?? polygonFirstProps[tri.polygonIndex] ?? { effPid: undefined, effP1: undefined, effP2: undefined };
                const defaultColor = props.p1Color;
                const cornerColors: Array<RgbaColor | undefined> = [pa, pb, pc].map(p => {
                    const key = `${Math.round(p.x * 1e7)},${Math.round(p.y * 1e7)}`;
                    return coordColor.get(key) ?? defaultColor;
                });
                const face: Face = {
                    vertexIndices: Uint32Array.of(pointBase + a, pointBase + b, pointBase + c),
                    textureIndices: new Uint32Array(0),
                    normalIndices: new Uint32Array(0),
                    tangentIndices: new Uint32Array(0)
                };
                if (props.p1Material !== undefined) face.material = props.p1Material;
                const anyColor = cornerColors.some(c => c !== undefined);
                if (anyColor) {
                    const baseColor = colorRgb.length / 3;
                    for (const color of cornerColors) {
                        const c = color ?? rgbaFromChannels(1, 1, 1, 1);
                        colorRgb.push(c.r, c.g, c.b);
                        colorAlpha.push(c.a);
                    }
                    face.colorIndices = Uint32Array.of(baseColor, baseColor + 1, baseColor + 2);
                    const uniq = new Set(cornerColors.filter(Boolean).map(c => c!.hex));
                    face.colorInterpolation = uniq.size > 1 || Boolean(props.effP1 !== props.effP2);
                }
                faces.push(face);
                sliceTriangles++;
                filledTriangleCount++;
            }
        }
        fillAreaTotal += sliceArea;
        openPolygonCountTotal += openPolygonCount;
        sliceFillStats.push({
            ztop: slice.ztop,
            polygonCount: slice.polygons.length,
            closedPolygonCount: slice.polygons.length - openPolygonCount,
            triangleCount: sliceTriangles,
            area: sliceArea,
            method: sliceMethod,
            openPolygonCount,
            skippedDegenerateRingCount: 0
        });
    }
    const stack = targetPart.sliceStacks.get(object.sliceStackId);
    const mesh = createEmptyMesh(`${object.name}:slices`);
    mesh.vertices = Float32Array.from(vertexData);
    mesh.lines = lines;
    mesh.faces = faces;
    if (colorRgb.length > 0) {
        mesh.colors = Float32Array.from(colorRgb);
        mesh.colorAlphas = Float32Array.from(colorAlpha);
    }
    // 填充范围内未闭合多边形时不静默：记录到 metadata；完全未填充时记录 fillSkipReason。
    const fillMethod: SliceObjectMetadata["fillMethod"] = fillRequested
        ? (fillMethodObserved ?? "none")
        : "none";
    let effectiveSkipReason = fillSkipReason;
    if (!effectiveSkipReason && fillRequested && openPolygonCountTotal > 0 && filledTriangleCount === 0) {
        effectiveSkipReason = `存在 ${openPolygonCountTotal} 个未闭合 polygon，按规范不填充`;
    }
    const metadata: SliceObjectMetadata = {
        partPath: part.path,
        targetPartPath: targetPart.path,
        objectId: object.id,
        objectName: object.name,
        stackId: object.sliceStackId,
        meshResolution: object.meshResolution ?? "fullres",
        ...(object.slicePath ? { slicePath: object.slicePath } : {}),
        zBottom: stack?.zbottom ?? 0,
        slices: resolved.slices,
        ...(resolved.sourceSliceRefs ? { sourceSliceRefs: resolved.sourceSliceRefs } : {}),
        vertexCount: vertexData.length / 4,
        lineCount: lines.length,
        ...(segmentMaterials.length > 0 ? { segmentMaterials } : {}),
        ...(lineProperties.length > 0 ? { lineProperties } : {}),
        fillEnabled: fillRequested,
        ...(effectiveSkipReason ? { fillSkipReason: effectiveSkipReason } : {}),
        filledTriangleCount,
        fillArea: fillAreaTotal,
        fillMethod,
        sliceFillStats
    };
    state.totalSliceLines += lines.length;
    state.sliceFillTriangleCount += filledTriangleCount;
    state.sliceFillArea += fillAreaTotal;
    const result = { mesh, metadata };
    state.sliceGeometryCache.set(cacheKey, result);
    state.sliceObjects.push(metadata);
    return result;
}

interface ParsedMeshResult {
    /** 解析得到的网格。 */
    mesh: Mesh;
    /** 解析出的 Beam Lattice 元数据。 */
    beamLattice?: BeamLatticeMetadata;
    /** 解析出的 Triangle Sets 元数据。 */
    triangleSets?: TriangleSetMetadata[];
}

/**
 * 解析 Core spec 1.3 的 Triangle Sets 扩展（t:trianglesets/triangleset/ref/refrange）。
 * @param state 解析状态（读取 parseTriangleSets 选项）。
 * @param part 所属 model part。
 * @param meshElement `<mesh>` 元素。
 * @param objectId 所属 object id。
 * @param objectName 所属 object 名称。
 * @param declaredTriangleCount `<triangles>` 中声明的三角形数量（引用越界检查）。
 * @param context 错误上下文。
 */
function parseTriangleSets(
    state: ParserState,
    part: ModelPart,
    meshElement: XmlElement,
    objectId: number,
    objectName: string,
    declaredTriangleCount: number,
    context: string
): TriangleSetMetadata[] {
    const containers = meshElement.children.filter(child => child.localName === "trianglesets");
    if (containers.length === 0 || state.options.parseTriangleSets === false) return [];
    const results: TriangleSetMetadata[] = [];
    const seenIdentifiers = new Set<string>();
    let setIndex = 0;
    for (const container of containers) {
        for (const child of container.children) {
            if (child.localName !== "triangleset") {
                fail(`${context} <trianglesets>`, `仅允许 <triangleset>，发现 <${child.name}>。`);
            }
            if (setIndex >= LIMITS.maxTriangleSetsPerMesh) {
                fail(`${context} <trianglesets>`, `三角形集合数超过限制 ${LIMITS.maxTriangleSetsPerMesh}。`);
            }
            const sc = `${context} triangleset[${setIndex}]`;
            const nameRaw = attr(child, "name");
            const identifierRaw = attr(child, "identifier");
            const name = (nameRaw ?? "").trim();
            const identifier = (identifierRaw ?? "").trim();
            if (!name) fail(sc, "triangleset 缺少 name 或 name 为空。");
            if (!identifier) fail(sc, "triangleset 缺少 identifier 或 identifier 为空。");
            if (seenIdentifiers.has(identifier)) fail(sc, `triangleset identifier="${identifier}" 在 mesh 内不唯一。`);
            seenIdentifiers.add(identifier);
            const refs: number[] = [];
            const refRanges: Array<{
                /** 范围起始三角形索引（含）。 */
                startindex: number;
                /** 范围结束三角形索引（含）。 */
                endindex: number
            }> = [];
            const seenRefs = new Set<number>();
            let refCount = 0;
            const addRef =
                /**
                 * 校验并记录一个被引用的三角形索引（去重并检查数量上限）。
                 * @param index 被引用的三角形下标。
                 */
                (index: number): void => {
                if (index >= declaredTriangleCount) {
                    fail(sc, `ref index=${index} 越界（mesh <triangles> 三角形数 ${declaredTriangleCount}）。`);
                }
                if (++refCount > LIMITS.maxRefsPerTriangleSet) {
                    fail(sc, `三角形集合引用数超过限制 ${LIMITS.maxRefsPerTriangleSet}。`);
                }
                if (!seenRefs.has(index)) {
                    seenRefs.add(index);
                    refs.push(index);
                }
            };
            for (const sub of child.children) {
                if (sub.localName === "ref") {
                    addRef(parseResourceIndex(attr(sub, "index"), sc, "ref index"));
                } else if (sub.localName === "refrange") {
                    const startindex = parseResourceIndex(attr(sub, "startindex"), sc, "refrange startindex");
                    const endindex = parseResourceIndex(attr(sub, "endindex"), sc, "refrange endindex");
                    if (endindex < startindex) {
                        fail(sc, `refrange endindex=${endindex} 不能小于 startindex=${startindex}。`);
                    }
                    if (endindex >= declaredTriangleCount) {
                        fail(sc, `refrange endindex=${endindex} 越界（mesh <triangles> 三角形数 ${declaredTriangleCount}）。`);
                    }
                    refRanges.push({ startindex, endindex });
                    for (let index = startindex; index <= endindex; index++) addRef(index);
                } else {
                    fail(sc, `triangleset 仅允许 <ref>/<refrange>，发现 <${sub.name}>。`);
                }
            }
            results.push({
                partPath: part.path,
                objectId,
                objectName,
                index: setIndex,
                name,
                identifier,
                refs,
                refRanges,
                triangleCount: refs.length
            });
            setIndex++;
        }
    }
    return results;
}

/**
 * 解析 `<mesh>` 的顶点/三角形（含 Beam Lattice 与属性绑定），生成网格与元数据。
 * @param state 解析状态（累计规模并登记元数据）。
 * @param part 所属 model part。
 * @param meshElement `<mesh>` 元素。
 * @param objectId 所属 object id。
 * @param objectName 所属 object 名称。
 * @param objectPid object 默认属性组 id。
 * @param objectPindex object 默认属性索引。
 * @returns 网格、Beam Lattice 与 Triangle Sets 元数据。
 */
function parseMeshObject(
    state: ParserState,
    part: ModelPart,
    meshElement: XmlElement,
    objectId: number,
    objectName: string,
    objectPid: number | undefined,
    objectPindex: number | undefined
): ParsedMeshResult {
    const context = `part "${part.path}" object id=${objectId} name="${objectName}"`;
    const verticesElement = findXmlChild(meshElement, "vertices");
    const trianglesElement = findXmlChild(meshElement, "triangles");
    const beamLatticeElements = findXmlChildren(meshElement, "beamlattice");
    if (!verticesElement) fail(context, "mesh 缺少 <vertices>。");
    if (!trianglesElement && beamLatticeElements.length === 0) fail(context, "mesh 缺少 <triangles>。");
    if (beamLatticeElements.length > 1) fail(context, "mesh 只能包含一个 <beamlattice>。");

    const vertexElements = verticesElement.children;
    for (const child of vertexElements) {
        if (child.localName !== "vertex") {
            fail(context, `<vertices> 仅允许 <vertex>，发现 <${child.name}>。`);
        }
    }
    const triangleElements = trianglesElement ? trianglesElement.children : [];
    for (const child of triangleElements) {
        if (child.localName !== "triangle") {
            fail(context, `<triangles> 仅允许 <triangle>，发现非三角元素 <${child.name}>。`);
        }
    }
    const vertexCount = vertexElements.length;
    const triangleCount = triangleElements.length;
    if (vertexCount > LIMITS.maxVerticesPerMesh) {
        fail(context, `顶点数 ${vertexCount} 超过单网格限制 ${LIMITS.maxVerticesPerMesh}。`);
    }
    if (triangleCount > LIMITS.maxTrianglesPerMesh) {
        fail(context, `三角形数 ${triangleCount} 超过单网格限制 ${LIMITS.maxTrianglesPerMesh}。`);
    }

    const hasBeamLattice = beamLatticeElements.length === 1;
    const beamPositions: number[] | undefined = hasBeamLattice ? new Array<number>(vertexCount * 3) : undefined;
    const positions: Float32Array | number[] = beamPositions ?? new Float32Array(vertexCount * 3);
    for (let i = 0; i < vertexCount; i++) {
        const element = vertexElements[i];
        let x = tryParseFiniteNumber(attr(element, "x"));
        if (x === undefined) x = parseFiniteNumber(attr(element, "x"), `${context} vertex[${i}]`, "x");
        positions[i * 3] = x;
        let y = tryParseFiniteNumber(attr(element, "y"));
        if (y === undefined) y = parseFiniteNumber(attr(element, "y"), `${context} vertex[${i}]`, "y");
        positions[i * 3 + 1] = y;
        let z = tryParseFiniteNumber(attr(element, "z"));
        if (z === undefined) z = parseFiniteNumber(attr(element, "z"), `${context} vertex[${i}]`, "z");
        positions[i * 3 + 2] = z;
    }

    const beamIndices: number[] | undefined = hasBeamLattice ? new Array<number>(triangleCount * 3) : undefined;
    const indices: Uint32Array | number[] = beamIndices ?? new Uint32Array(triangleCount * 3);
    const specs = new Array<TrianglePropertySpec | undefined>(triangleCount);
    let hasTrianglePropertyAttrs = false;
    for (let i = 0; i < triangleCount; i++) {
        const element = triangleElements[i];
        const rawV1 = attr(element, "v1");
        let v1 = tryParseResourceIndex(rawV1);
        if (v1 === undefined) v1 = parseResourceIndex(rawV1, `${context} triangle[${i}]`, "v1");
        if (v1 >= vertexCount) fail(`${context} triangle[${i}]`, `v1 顶点索引越界: ${v1}（顶点数 ${vertexCount}）。`);
        const rawV2 = attr(element, "v2");
        let v2 = tryParseResourceIndex(rawV2);
        if (v2 === undefined) v2 = parseResourceIndex(rawV2, `${context} triangle[${i}]`, "v2");
        if (v2 >= vertexCount) fail(`${context} triangle[${i}]`, `v2 顶点索引越界: ${v2}（顶点数 ${vertexCount}）。`);
        const rawV3 = attr(element, "v3");
        let v3 = tryParseResourceIndex(rawV3);
        if (v3 === undefined) v3 = parseResourceIndex(rawV3, `${context} triangle[${i}]`, "v3");
        if (v3 >= vertexCount) fail(`${context} triangle[${i}]`, `v3 顶点索引越界: ${v3}（顶点数 ${vertexCount}）。`);
        if (v1 === v2 || v2 === v3 || v1 === v3) {
            fail(`${context} triangle[${i}]`, `三角形顶点索引必须互不相同：v1=${v1}, v2=${v2}, v3=${v3}。`);
        }
        indices[i * 3] = v1;
        indices[i * 3 + 1] = v2;
        indices[i * 3 + 2] = v3;
        const rawPid = attr(element, "pid");
        const rawP1 = attr(element, "p1");
        const rawP2 = attr(element, "p2");
        const rawP3 = attr(element, "p3");
        if (rawPid !== undefined || rawP1 !== undefined || rawP2 !== undefined || rawP3 !== undefined) {
            hasTrianglePropertyAttrs = true;
            const tc = `${context} triangle[${i}]`;
            const spec: TrianglePropertySpec = {};
            if (rawPid !== undefined) spec.pid = parseResourceId(rawPid, tc, "pid");
            if (rawP1 !== undefined) spec.p1 = parseResourceIndex(rawP1, tc, "p1");
            if (rawP2 !== undefined) spec.p2 = parseResourceIndex(rawP2, tc, "p2");
            if (rawP3 !== undefined) spec.p3 = parseResourceIndex(rawP3, tc, "p3");
            specs[i] = spec;
        }
    }

    let beamLattice: BeamLatticeMetadata | undefined;
    let hasBeamTriangles = false;
    if (hasBeamLattice) {
        const beamResult = parseBeamLattice(
            state, part, beamLatticeElements[0], beamPositions!, vertexCount, context, objectPid, objectPindex, objectId
        );
        beamLattice = beamResult.metadata;
        beamLattice.objectId = objectId;
        beamLattice.objectName = objectName;
        for (const value of beamResult.positions) beamPositions!.push(value);
        for (const tri of beamResult.triangles) {
            beamIndices!.push(tri.indices[0], tri.indices[1], tri.indices[2]);
            specs.push(tri.spec);
        }
        hasBeamTriangles = beamResult.triangles.length > 0;
    }
    const totalVertexCount = positions.length / 3;
    const totalTriangleCount = indices.length / 3;
    if (totalVertexCount > LIMITS.maxVerticesPerMesh) {
        fail(context, `顶点数 ${totalVertexCount}（含 beamlattice 生成几何）超过单网格限制 ${LIMITS.maxVerticesPerMesh}。`);
    }
    if (totalTriangleCount > LIMITS.maxTrianglesPerMesh) {
        fail(context, `三角形数 ${totalTriangleCount}（含 beamlattice 生成几何）超过单网格限制 ${LIMITS.maxTrianglesPerMesh}。`);
    }
    if (state.totalParsedVertices + totalVertexCount > LIMITS.maxTotalVertices) {
        fail(context, `已加载顶点总数将超过限制 ${LIMITS.maxTotalVertices}。`);
    }
    if (state.totalParsedTriangles + totalTriangleCount > LIMITS.maxTotalTriangles) {
        fail(context, `已加载三角形总数将超过限制 ${LIMITS.maxTotalTriangles}。`);
    }
    state.totalParsedVertices += totalVertexCount;
    state.totalParsedTriangles += totalTriangleCount;

    const mesh = createIndexedTriangleMesh(objectName, { positions, indices });
    const colorRgb: number[] = [];
    const colorAlpha: number[] = [];
    const uvData: number[] = [];
    const uvBaseByGroup = new Map<string, number>();
    const ensureGroupUvBase =
        /**
         * 确保某纹理组的 UV 坐标已追加到网格纹理坐标数组，并返回起始下标。
         * @param ownerPart 纹理组所属的 model part。
         * @param group 纹理组（texture2dgroup）。
         * @returns 该组 UV 在 textureCoordinates 中的起始下标。
         */
        (ownerPart: ModelPart, group: MaterialGroup): number => {
        const key = `${ownerPart.path}#${group.id}`;
        const existing = uvBaseByGroup.get(key);
        if (existing !== undefined) return existing;
        const coords = group.textureGroup?.coords ?? [];
        const base = uvData.length / 2;
        for (const coord of coords) uvData.push(coord.u, coord.v);
        uvBaseByGroup.set(key, base);
        return base;
    };
    const entryColor =
        /**
         * 读取属性组条目的颜色（multiproperties 使用层的混合颜色）。
         * @param group 属性组。
         * @param index 条目下标。
         * @returns 颜色的 RGBA 对象；没有颜色时返回 undefined。
         */
        (group: MaterialGroup, index: number): RgbaColor | undefined => {
        if (group.kind === "multiproperties") return group.multi?.entries[index]?.color;
        return group.entries?.[index];
    };

    // 无对象默认属性、无逐面属性时，循环内所有三角面都会走 effectivePid === undefined 的空分支。
    // beam 生成的三角形可能带 noProperty/属性绑定，保留循环以维持其原有语义。
    const needsPropertyLoop = objectPid !== undefined || objectPindex !== undefined ||
        hasTrianglePropertyAttrs || hasBeamTriangles;
    if (needsPropertyLoop) {
    for (let i = 0; i < totalTriangleCount; i++) {
        const spec = specs[i];
        const face = mesh.faces[i];
        if (spec?.noProperty) continue;
        const effectivePid = spec?.pid ?? objectPid;
        const p1 = spec?.p1 ?? objectPindex;
        const hasAnyIndex = p1 !== undefined || spec?.p2 !== undefined || spec?.p3 !== undefined;
        if (effectivePid === undefined) {
            if (hasAnyIndex) {
                fail(`${context} triangle[${i}]`, "指定了属性索引但没有 pid（object 也未定义 pid）。");
            }
            continue;
        }
        if (p1 === undefined) {
            fail(`${context} triangle[${i}]`, `缺少属性索引 p1，且 object 未定义默认 pindex（pid=${effectivePid}）。`);
        }
        let p2 = spec?.p2;
        let p3 = spec?.p3;
        // Core 规范：p2 或 p3 缺省时，p1 适用于整个三角形。
        if (p2 === undefined || p3 === undefined) {
            p2 = p1;
            p3 = p1;
        }
        const group = part.groups.get(effectivePid);
        if (!group) {
            if (part.resourceKinds.has(effectivePid)) {
                state.unsupportedPropertyGroups.add(`${part.path}#${effectivePid}`);
                continue;
            }
            fail(`${context} triangle[${i}]`, `引用的属性组 pid=${effectivePid} 不存在。`);
        }
        for (const [label, value] of [["p1", p1], ["p2", p2], ["p3", p3]] as const) {
            if (value >= group.count) {
                fail(`${context} triangle[${i}]`, `${label} 属性索引越界: ${value}（组 pid=${effectivePid} 条目数 ${group.count}）。`);
            }
        }
        face.material = group.materialNames[p1];
        if (group.kind === "colorgroup" || group.kind === "compositematerials" ||
            (group.kind === "multiproperties" && !group.multi!.entries[p1].texture &&
                !group.multi!.entries[p2].texture && !group.multi!.entries[p3].texture)) {
            if (state.totalColorEntries + 3 > LIMITS.maxTotalColorEntries) {
                fail(`${context} triangle[${i}]`, `颜色条目总数超过限制 ${LIMITS.maxTotalColorEntries}。`);
            }
            const base = colorRgb.length / 3;
            for (const propertyIndex of [p1, p2, p3]) {
                const color = entryColor(group, propertyIndex);
                if (!color) fail(`${context} triangle[${i}]`, `属性组 pid=${effectivePid} 的条目 ${propertyIndex} 没有可输出的颜色。`);
                colorRgb.push(color.r, color.g, color.b);
                colorAlpha.push(color.a);
            }
            state.totalColorEntries += 3;
            face.colorIndices = Uint32Array.of(base, base + 1, base + 2);
        } else if (p1 !== p2 || p1 !== p3) {
            if (group.kind === "basematerials") state.basematerialGradientFallbackCount++;
        }
        const texRefs = [p1, p2, p3].map(index => resolveGroupTextureRef(state, part, group, index));
        if (texRefs.some(ref => ref !== undefined)) {
            const first = texRefs.find(ref => ref !== undefined)!;
            const sameTexture = texRefs.every(ref => ref !== undefined &&
                ref.texture.id === first.texture.id &&
                ref.texture.partPath === first.texture.partPath &&
                ref.texture.rawPath === first.texture.rawPath);
            if (!sameTexture) state.mixedTextureFaceCount++;
            const uvIndices: number[] = [];
            for (let corner = 0; corner < 3; corner++) {
                const ref = sameTexture ? texRefs[corner]! : first;
                const ownerGroup = ref.ownerPart.groups.get(ref.groupId);
                if (!ownerGroup || !ownerGroup.textureGroup) {
                    fail(`${context} triangle[${i}]`, `纹理层引用的 texture2dgroup id=${ref.groupId} 不可用。`);
                }
                const base = ensureGroupUvBase(ref.ownerPart, ownerGroup);
                uvIndices.push(base + ref.texcoordIndex);
            }
            face.textureIndices = Uint32Array.of(uvIndices[0], uvIndices[1], uvIndices[2]);
            face.map = first.texture.resolvedPath;
        }
        if (face.material !== undefined) {
            const material = state.model.materials[face.material];
            const bakedMap = material?.diffuseMap as any;
            if (bakedMap?.baked === true) face.map = bakedMap.file;
        }
    }
    }

    if (colorRgb.length > 0) {
        mesh.colors = Float32Array.from(colorRgb);
        mesh.colorAlphas = Float32Array.from(colorAlpha);
    }
    if (uvData.length > 0) mesh.textureCoordinates = Float32Array.from(uvData);
    const triangleSets = parseTriangleSets(state, part, meshElement, objectId, objectName, triangleCount, context);
    return { mesh, beamLattice, ...(triangleSets.length > 0 ? { triangleSets } : {}) };
}

/**
 * 读取任意命名空间下的 UUID 属性（局部名不区分大小写）。
 * @param element XML 元素。
 * @param context 错误上下文。
 * @returns UUID 字符串；不存在时返回 undefined。
 */
function readUuidAttribute(element: XmlElement, context: string): string | undefined {
    for (const [key, value] of Object.entries(element.attributes)) {
        const local = key.includes(":") ? key.slice(key.lastIndexOf(":") + 1) : key;
        if (local.toLowerCase() === "uuid") {
            const trimmed = value.trim();
            if (!trimmed) fail(context, "UUID 不能为空。");
            return trimmed;
        }
    }
    return undefined;
}

/**
 * 解析 `<object>` 资源（mesh 或 components）并登记到 part。
 * @param state 解析状态（登记 Beam Lattice 与 Triangle Sets）。
 * @param part 所属 model part。
 * @param element `<object>` 元素。
 */
function parseObject(state: ParserState, part: ModelPart, element: XmlElement): void {
    const idRaw = requiredAttr(element, "id", `part "${part.path}" object`);
    const id = parseResourceId(idRaw, `part "${part.path}" object`, "id");
    const context = `part "${part.path}" object id=${id}`;
    const nameRaw = attr(element, "name");
    const name = (nameRaw ?? "").trim() || `object-${id}`;
    const rawPid = attr(element, "pid");
    const rawPindex = attr(element, "pindex");
    const pid = rawPid !== undefined ? parseResourceId(rawPid, context, "pid") : undefined;
    const pindex = rawPindex !== undefined ? parseResourceIndex(rawPindex, context, "pindex") : undefined;
    if (pindex !== undefined && pid === undefined) {
        fail(context, "object 指定了 pindex 但缺少 pid。");
    }
    const uuid = readUuidAttribute(element, context);
    const typeRaw = attr(element, "type");
    const type = typeRaw === undefined ? undefined : typeRaw.trim();
    const partNumber = attr(element, "partnumber");
    const thumbnail = attr(element, "thumbnail");
    const modelResolution = attr(element, "modelresolution");
    if (modelResolution !== undefined) {
        const trimmed = modelResolution.trim();
        if (trimmed !== "fullres" && trimmed !== "lowres" && trimmed !== "obfuscated") {
            fail(context, `非法 modelresolution="${modelResolution}"；允许值: fullres、lowres、obfuscated。`);
        }
    }
    const sliceStackRaw = attr(element, "slicestackid");
    const sliceStackId = sliceStackRaw === undefined
        ? undefined
        : parseResourceId(sliceStackRaw, context, "slicestackid");
    const slicePathRaw = attr(element, "slicepath");
    const slicePath = slicePathRaw === undefined ? undefined : slicePathRaw.trim();
    if (slicePathRaw !== undefined && !slicePath) fail(context, "slicepath 不能为空。");
    const meshResolution = attr(element, "meshresolution")?.trim() ?? "fullres";
    const meshElements = findXmlChildren(element, "mesh");
    const componentsElements = findXmlChildren(element, "components");
    if (meshElements.length + componentsElements.length !== 1) {
        fail(context, `object 必须且只能包含一个 <mesh> 或一个 <components>（实际 mesh=${meshElements.length}, components=${componentsElements.length}）。`);
    }

    const parsed: ParsedObject = {
        id, name, pid, pindex,
        ...(type !== undefined ? { type } : {}),
        ...(partNumber !== undefined ? { partNumber } : {}),
        ...(thumbnail !== undefined ? { thumbnail } : {}),
        ...(uuid !== undefined ? { uuid } : {}),
        ...(modelResolution !== undefined ? { modelResolution } : {}),
        ...(sliceStackId !== undefined ? { sliceStackId, slicePath, meshResolution } : {})
    };
    const alternativesElement = findXmlChild(element, "alternatives");
    if (alternativesElement) {
        const alternatives: NonNullable<ParsedObject["alternatives"]> = [];
        for (const alt of alternativesElement.children) {
            if (alt.localName !== "alternative") continue;
            const ac = `${context} alternative[${alternatives.length}]`;
            const altResolutionRaw = attr(alt, "modelresolution");
            if (altResolutionRaw !== undefined) {
                const trimmed = altResolutionRaw.trim();
                if (trimmed !== "fullres" && trimmed !== "lowres" && trimmed !== "obfuscated") {
                    fail(ac, `非法 modelresolution="${altResolutionRaw}"；允许值: fullres、lowres、obfuscated。`);
                }
            }
            alternatives.push({
                objectId: parseResourceId(attr(alt, "objectid"), ac, "objectid"),
                uuid: readUuidAttribute(alt, ac),
                path: attr(alt, "path")?.trim(),
                modelResolution: altResolutionRaw?.trim()
            });
        }
        parsed.alternatives = alternatives;
    }
    if (meshElements.length === 1) {
        const meshResult = parseMeshObject(state, part, meshElements[0], id, name, pid, pindex);
        parsed.mesh = meshResult.mesh;
        parsed.beamLattice = meshResult.beamLattice;
        if (parsed.beamLattice) state.beamLattices.push(parsed.beamLattice);
        if (meshResult.triangleSets) {
            parsed.triangleSets = meshResult.triangleSets;
            for (const triangleSet of meshResult.triangleSets) state.triangleSets.push(triangleSet);
        }
    } else {
        const componentsElement = componentsElements[0];
        if (componentsElement.children.length === 0) {
            fail(context, "<components> 不能为空。");
        }
        if (componentsElement.children.length > LIMITS.maxComponentsPerObject) {
            fail(context, `组件数 ${componentsElement.children.length} 超过限制 ${LIMITS.maxComponentsPerObject}。`);
        }
        const components: ComponentDefinition[] = [];
        for (let i = 0; i < componentsElement.children.length; i++) {
            const child = componentsElement.children[i];
            if (child.localName !== "component") {
                fail(context, `<components> 仅允许 <component>，发现 <${child.name}>。`);
            }
            const cc = `${context} component[${i}]`;
            const objectId = parseResourceId(attr(child, "objectid"), cc, "objectid");
            const transform = parseTransform(attr(child, "transform"), cc);
            const pathRaw = attr(child, "path");
            let path: string | undefined;
            if (pathRaw !== undefined) {
                path = pathRaw.trim();
                if (!path) fail(cc, "path 不能为空。");
            }
            const componentUuid = readUuidAttribute(child, cc);
            components.push({ objectId, transform, path, ...(componentUuid !== undefined ? { uuid: componentUuid } : {}) });
        }
        parsed.components = components;
    }
    if (part.objects.has(id)) {
        fail(context, "object id 重复。");
    }
    part.objects.set(id, parsed);
}

/**
 * 解析根 part 的 `<build>` 与全部 build item。
 * @param state 解析状态（写入 rootItems）。
 * @param root model 根元素。
 * @param rootPath 根 part 路径（用于上下文）。
 */
function parseBuild(state: ParserState, root: XmlElement, rootPath: string): void {
    const build = findXmlChild(root, "build");
    state.hasBuildElement = Boolean(build);
    state.rootItems = [];
    state.rootBuildUuid = undefined;
    if (!build) return;
    const context = `part "${rootPath}" <build>`;
    state.rootBuildUuid = readUuidAttribute(build, context);
    if (build.children.length > LIMITS.maxBuildItems) {
        fail(context, `build item 数 ${build.children.length} 超过限制 ${LIMITS.maxBuildItems}。`);
    }
    const items: BuildItem[] = [];
    for (let i = 0; i < build.children.length; i++) {
        const child = build.children[i];
        if (child.localName !== "item") {
            fail(context, `<build> 仅允许 <item>，发现 <${child.name}>。`);
        }
        const ic = `${context} item[${i}]`;
        const objectId = parseResourceId(attr(child, "objectid"), ic, "objectid");
        const transform = parseTransform(attr(child, "transform"), ic) ?? Float32Array.from(IDENTITY_MAT4);
        const pathRaw = attr(child, "path");
        let path: string | undefined;
        if (pathRaw !== undefined) {
            path = pathRaw.trim();
            if (!path) fail(ic, "path 不能为空。");
        }
        const uuid = readUuidAttribute(child, ic);
        items.push({ objectId, transform, path, ...(uuid !== undefined ? { uuid } : {}) });
    }
    state.rootItems = items;
}

/**
 * 解析单个 model part：根元素校验、资源解析、材质注册与 object 解析。
 * @param state 解析状态。
 * @param partPath part 的包内路径。
 * @param isRoot 是否为根 model part（决定是否解析根 metadata 与 build）。
 * @returns 解析得到的 part 及根级信息。
 */
function parseModelPart(
    state: ParserState,
    partPath: string,
    isRoot: boolean
): {
    /** 解析后的 ModelPart。 */
    part: ModelPart;
    /** 根 part 的根级 metadata（仅 isRoot 为 true 时解析）。 */
    metadata?: RootMetadata;
    /** model 根 XML 元素。 */
    rootElement: XmlElement;
    /** `requiredextensions` 的解析结果。 */
    requiredExtensions?: RequiredExtensions
} {
    const context = `part "${partPath}"`;
    const root = parseXmlPart(state, partPath);
    if (root.localName !== "model") {
        fail(context, `<model> 根元素缺失，实际根元素为 <${root.name}>。`);
    }
    const requiredExtensions = validateRequiredExtensions(root, `${context} <model>`);
    const unit = parseUnit(attr(root, "unit"), `${context} <model>`);
    const part: ModelPart = {
        path: partPath,
        unit,
        objects: new Map(),
        groups: new Map(),
        resourceKinds: new Map(),
        resourceElements: new Map(),
        textures: new Map(),
        displayProperties: new Map(),
        sliceStacks: new Map(),
        rawMeshCache: new Map()
    };
    state.partUnits[partPath] = unit;
    const rootMetadata = isRoot ? parseRootMetadata(root) : undefined;

    const resources = findXmlChild(root, "resources");
    if (resources) {
        const elements = resources.children;
        const ids = new Map<XmlElement, number>();
        for (let i = 0; i < elements.length; i++) {
            const child = elements[i];
            if (child.localName === "metadata") continue;
            const rawId = attr(child, "id");
            if (rawId === undefined) {
                if (KNOWN_RESOURCE_KINDS.has(child.localName)) {
                    fail(`${context} resources[${i}] <${child.name}>`, "缺少必需属性 id。");
                }
                continue;
            }
            const id = parseResourceId(rawId, `${context} resources[${i}] <${child.name}>`, "id");
            if (part.resourceKinds.has(id)) {
                fail(`${context} resources[${i}] <${child.name}>`, `资源 id=${id} 重复（已用于 <${part.resourceKinds.get(id)}>）。`);
            }
            part.resourceKinds.set(id, child.localName);
            part.resourceElements.set(id, { element: child, kind: child.localName });
            ids.set(child, id);
        }
        throwIfAborted(state.options.signal);
        for (const [id, resource] of part.resourceElements) {
            if (resource.kind === "texture2d") {
                part.textures.set(id, parseTex2dResource(part, resource.element, id));
            }
        }
        for (const [id, resource] of part.resourceElements) {
            if (DISPLAY_PROPERTY_KINDS.has(resource.kind)) {
                part.displayProperties.set(id, parseDisplayPropertiesResource(part, resource.element, id));
            }
        }
        for (const [id, resource] of part.resourceElements) {
            if (resource.kind === "slicestack") {
                part.sliceStacks.set(id, parseSliceStack(part, resource.element, id));
            }
        }
        const orderedGroups: MaterialGroup[] = [];
        for (const child of elements) {
            if (!MATERIAL_GROUP_KINDS.has(child.localName)) continue;
            const id = ids.get(child)!;
            orderedGroups.push(ensureMaterialGroup(state, part, id, `${context} <${child.name}> id=${id}`));
        }
        // 按资源顺序注册；复合材质/multiproperties 前向引用时先递归注册依赖组以获取实际材质名。
        const registeredGroups = new Set<number>();
        for (const group of orderedGroups) {
            registerMaterialGroup(state, part, group, registeredGroups);
        }
        throwIfAborted(state.options.signal);
        let objectCount = 0;
        for (const child of elements) {
            if (child.localName !== "object") continue;
            if (++objectCount > LIMITS.maxObjectsPerPart) {
                fail(context, `对象数超过单 part 限制 ${LIMITS.maxObjectsPerPart}。`);
            }
            parseObject(state, part, child);
        }
    }

    if (isRoot) parseBuild(state, root, partPath);
    state.parts.set(partPath, part);
    return { part, metadata: rootMetadata, rootElement: root, requiredExtensions };
}

/**
 * 按引用路径加载（并缓存）外部 model part。
 * @param state 解析状态（part 缓存）。
 * @param sourcePart 发起引用的 part 路径。
 * @param rawPath 引用路径原文。
 * @param context 错误上下文。
 * @returns 目标 model part。
 */
function loadPartByPath(state: ParserState, sourcePart: string, rawPath: string, context: string): ModelPart {
    const canonical = resolveReferencedPart(state, sourcePart, rawPath, context);
    const existing = state.parts.get(canonical);
    if (existing) return existing;
    if (state.parts.size >= LIMITS.maxModelParts) {
        fail(context, `加载的 model part 数量超过限制 ${LIMITS.maxModelParts}。`);
    }
    return parseModelPart(state, canonical, false).part;
}

interface ObjectResolution {
    /** 最终定位到的目标 model part。 */
    part: ModelPart;
    /** 最终选定的 object（替代表示或封闭对象）。 */
    object: ParsedObject;
    /** 选择记录（仅在 object 带 alternatives 且启用自动选择时提供）。 */
    selection?: Record<string, any>;
}

/**
 * Production Alternatives 自动切换：
 * - 候选顺序：pa:alternative 声明顺序，封闭对象（enclosing object）优先级最低；
 * - 分辨率优先级：options.modelResolution="auto" 时 fullres > lowres > obfuscated，同分辨率按声明顺序；
 * - 显式 modelResolution 只选择匹配候选（无匹配且 allowResolutionFallback!==true 时抛明确错误）；
 * - 替代目标自身不得再包含 alternatives（规范 MUST NOT）；加密/缺失的替代自动跳过并回退下一候选；
 * - 选择结果记录到 metadata.production.alternativeSelections 与 mesh.buildItem/modelResolution。
 * @param state 解析状态（记录选择结果）。
 * @param part object 所在的 model part。
 * @param objectId 待解析的 object id。
 * @param context 错误上下文。
 */
function resolveObjectRepresentation(
    state: ParserState,
    part: ModelPart,
    objectId: number,
    context: string
): ObjectResolution {
    const object = part.objects.get(objectId);
    if (!object) fail(context, `引用的 objectid=${objectId} 在 part "${part.path}" 中不存在。`);
    const options = state.options;
    if (options.useAlternatives === false || !object.alternatives || object.alternatives.length === 0) {
        return { part, object };
    }
    const desired = options.modelResolution ?? "auto";
    const resolutionRank =
        /**
         * 返回分辨率的优先级序号（fullres 最高）。
         * @param resolution 分辨率名称。
         * @returns 排序用的非负序号。
         */
        (resolution: string): number =>
        resolution === "fullres" ? 0 : resolution === "lowres" ? 1 : resolution === "obfuscated" ? 2 : 3;
    interface Candidate {
        /** 候选类型：替代表示或封闭对象。 */
        kind: "alternative" | "object";
        /** 候选顺序（替代按声明顺序，封闭对象排在最后）。 */
        order: number;
        /** 候选的分辨率（fullres、lowres 或 obfuscated）。 */
        resolution: string;
        /** 候选目标所在的 model part。 */
        targetPart: ModelPart;
        /** 候选目标的 object。 */
        targetObject: ParsedObject;
        /** 对应的 alternative 在列表中的下标。 */
        alternativeIndex?: number;
        /** 对应的 alternative 原始定义。 */
        alternative?: NonNullable<ParsedObject["alternatives"]>[number];
        /** 候选被跳过的原因（预留字段）。 */
        skippedReason?: string;
    }
    const candidates: Candidate[] = [];
    const recordSelection =
        /**
         * 按唯一键记录或更新一条 Alternatives 选择/跳过记录。
         * @param key 用于查找既有记录的唯一键。
         * @param record 待写入的记录内容。
         */
        (key: string, record: Record<string, any>): void => {
        const existingIndex = state.alternativeSelections.findIndex(item => item.__key === key);
        const stored = { __key: key, ...record };
        if (existingIndex >= 0) state.alternativeSelections[existingIndex] = stored;
        else state.alternativeSelections.push(stored);
    };
    for (let ai = 0; ai < object.alternatives.length; ai++) {
        const alt = object.alternatives[ai];
        const ac = `${context} object id=${objectId} alternative[${ai}]`;
        let targetPart: ModelPart;
        try {
            if (alt.path !== undefined) {
                let resolvedPath = alt.path.trim();
                if (!resolvedPath) fail(ac, "alternative path 不能为空。");
                targetPart = loadPartByPath(state, part.path, resolvedPath, ac);
            } else {
                targetPart = part;
            }
        } catch (error) {
            const message = describeError(error);
            // 加密/缺失的替代表示可被跳过（Secure Content + Alternatives 规范语义）；记录原因。
            recordSelection(`skipped:${part.path}#${objectId}#${ai}`, {
                partPath: part.path,
                objectId,
                objectName: object.name,
                alternativeIndex: ai,
                decision: "skipped",
                reason: message
            });
            continue;
        }
        const targetObject = targetPart.objects.get(alt.objectId);
        if (!targetObject) {
            recordSelection(`skipped:${part.path}#${objectId}#${ai}`, {
                partPath: part.path,
                objectId,
                objectName: object.name,
                alternativeIndex: ai,
                decision: "skipped",
                reason: `目标 object id=${alt.objectId} 在 part "${targetPart.path}" 中不存在`
            });
            continue;
        }
        if (targetObject.alternatives && targetObject.alternatives.length > 0) {
            fail(ac, `替代对象 ${targetPart.path}#${alt.objectId} 不得再包含 alternatives（Production Alternatives 规范 MUST NOT）。`);
        }
        const resolution = alt.modelResolution ?? targetObject.modelResolution ?? "fullres";
        candidates.push({
            kind: "alternative",
            order: ai,
            resolution,
            targetPart,
            targetObject,
            alternativeIndex: ai,
            alternative: alt
        });
    }
    const enclosingResolution = object.modelResolution ?? "fullres";
    candidates.push({
        kind: "object",
        order: Number.MAX_SAFE_INTEGER,
        resolution: enclosingResolution,
        targetPart: part,
        targetObject: object
    });
    let pool = candidates;
    if (desired === "auto") {
        pool = candidates.slice().sort((a, b) => {
            const rankDiff = resolutionRank(a.resolution) - resolutionRank(b.resolution);
            if (rankDiff !== 0) return rankDiff;
            return a.order - b.order;
        });
    } else {
        const matching = candidates.filter(c => c.resolution === desired);
        if (matching.length > 0) {
            pool = matching.slice().sort((a, b) => a.order - b.order);
        } else if (options.allowResolutionFallback === true) {
            pool = candidates.slice().sort((a, b) => {
                const rankDiff = resolutionRank(a.resolution) - resolutionRank(b.resolution);
                if (rankDiff !== 0) return rankDiff;
                return a.order - b.order;
            });
        } else {
            const available = [...new Set(candidates.map(c => c.resolution))].join(", ");
            fail(
                context,
                `object id=${objectId} 没有符合 modelResolution="${desired}" 的替代表示（可用: ${available}）；` +
                `可设置 options.allowResolutionFallback=true 允许回退。`
            );
        }
    }
    const chosen = pool[0];
    if (chosen.kind === "alternative") {
        const selection: Record<string, any> = {
            partPath: part.path,
            objectId,
            objectName: object.name,
            decision: "selected",
            selectedKind: "alternative",
            alternativeIndex: chosen.alternativeIndex,
            selectedObjectId: chosen.targetObject.id,
            selectedPartPath: chosen.targetPart.path,
            selectedName: chosen.targetObject.name,
            modelResolution: chosen.resolution,
            requestedResolution: desired,
            ...(chosen.alternative?.uuid !== undefined ? { uuid: chosen.alternative.uuid } : {}),
            ...(chosen.alternative?.path !== undefined ? { path: chosen.alternative.path } : {})
        };
        recordSelection(`alternative:${part.path}#${objectId}#${chosen.alternativeIndex}`, selection);
        return { part: chosen.targetPart, object: chosen.targetObject, selection };
    }
    const selection: Record<string, any> = {
        partPath: part.path,
        objectId,
        objectName: object.name,
        decision: "selected",
        selectedKind: "object",
        selectedObjectId: object.id,
        selectedPartPath: part.path,
        selectedName: object.name,
        modelResolution: enclosingResolution,
        requestedResolution: desired
    };
    recordSelection(`object:${part.path}#${objectId}`, selection);
    return { part, object, selection };
}

/**
 * 展开 object/components 树，收集带世界变换的叶子网格实例并统计规模。
 * @param state 解析状态。
 * @param part 起始 object 所在的 model part。
 * @param objectId 待展开的 object id。
 * @param world 作用于该子树的世界变换矩阵。
 * @param depth 当前组件嵌套深度。
 * @param stack 当前递归路径的 object 键列表（用于检测循环）。
 * @param leaves 收集叶子实例的输出数组。
 * @param stats 累计的叶子/顶点/三角形统计。
 * @param itemContext 错误上下文。
 * @param [reachable] 记录可达 object 键的集合（用于统计未引用对象）。
 * @param [suppressSlices] 是否抑制切片网格（父 object 已有切片时避免重复添加）。
 */
function collectLeaves(
    state: ParserState,
    part: ModelPart,
    objectId: number,
    world: Float32Array,
    depth: number,
    stack: string[],
    leaves: LeafInstance[],
    stats: {
        /** 已展开的网格实例数。 */
        leaves: number;
        /** 已展开的顶点总数。 */
        vertices: number;
        /** 已展开的三角形总数。 */
        triangles: number
    },
    itemContext: string,
    reachable?: Set<string>,
    suppressSlices: boolean = false
): void {
    if (depth > LIMITS.maxComponentDepth) {
        fail(itemContext, `组件嵌套深度超过限制 ${LIMITS.maxComponentDepth}。`);
    }
    const resolved = resolveObjectRepresentation(state, part, objectId, itemContext);
    const activePart = resolved.part;
    const object = resolved.object;
    const activeObjectId = object.id;
    const key = `${activePart.path}#${activeObjectId}`;
    const cycleAt = stack.indexOf(key);
    if (cycleAt >= 0) {
        fail(itemContext, `检测到组件循环引用: ${stack.slice(cycleAt).concat(key).join(" -> ")}。`);
    }
    reachable?.add(key);
    stack.push(key);
    try {
        const appendSliceLeaf =
            /**
             * 若该 object 关联切片栈，则生成切片网格并作为一个叶子加入。
             */
            (): void => {
            if (object.sliceStackId === undefined || suppressSlices) return;
            const sliceGeometry = buildSliceGeometry(state, activePart, object, itemContext);
            stats.leaves++;
            if (stats.leaves > LIMITS.maxExpandedLeaves) {
                fail(itemContext, `展开后的网格实例数超过限制 ${LIMITS.maxExpandedLeaves}。`);
            }
            stats.vertices += sliceGeometry.mesh.vertices.length / 4;
            if (stats.vertices > LIMITS.maxTotalVertices) {
                fail(itemContext, `展开后的顶点总数超过限制 ${LIMITS.maxTotalVertices}。`);
            }
            leaves.push({ mesh: sliceGeometry.mesh, world, slice: sliceGeometry.metadata });
        };
        if (object.mesh) {
            stats.leaves++;
            if (stats.leaves > LIMITS.maxExpandedLeaves) {
                fail(itemContext, `展开后的网格实例数超过限制 ${LIMITS.maxExpandedLeaves}。`);
            }
            stats.vertices += object.mesh.vertices.length / 4;
            stats.triangles += object.mesh.faces.length;
            if (stats.vertices > LIMITS.maxTotalVertices) {
                fail(itemContext, `展开后的顶点总数超过限制 ${LIMITS.maxTotalVertices}。`);
            }
            if (stats.triangles > LIMITS.maxTotalTriangles) {
                fail(itemContext, `展开后的三角形总数超过限制 ${LIMITS.maxTotalTriangles}。`);
            }
            leaves.push({
                mesh: object.mesh,
                world,
                ...(object.beamLattice ? { beamLattice: object.beamLattice } : {})
            });
            appendSliceLeaf();
            return;
        }
        if (object.components) {
            appendSliceLeaf();
            const childSuppressSlices = suppressSlices || object.sliceStackId !== undefined;
            for (let i = 0; i < object.components.length; i++) {
                const component = object.components[i];
                const cc = `${itemContext} object id=${activeObjectId} component[${i}]`;
                const targetPart = component.path
                    ? loadPartByPath(state, activePart.path, component.path, cc)
                    : activePart;
                const childWorld = component.transform
                    ? multiplyMat4(component.transform, world)
                    : world;
                collectLeaves(
                    state, targetPart, component.objectId, childWorld, depth + 1, stack, leaves, stats,
                    itemContext, reachable, childSuppressSlices
                );
            }
            return;
        }
        fail(itemContext, `object id=${activeObjectId} 既没有 mesh 也没有 components。`);
    } finally {
        stack.pop();
    }
}

/**
 * 把多个叶子网格烘焙世界变换后合并为单个网格（含顶点/颜色/UV 重映射）。
 * @param leaves 待合并的叶子实例。
 * @param name 输出网格名称。
 * @returns 合并后的网格。
 */
function mergeBakedLeaves(leaves: LeafInstance[], name: string): Mesh {
    let vertexCount = 0;
    let colorCount = 0;
    let uvCount = 0;
    let faceCount = 0;
    let lineCount = 0;
    let pointCount = 0;
    let usesUvW = false;
    for (const leaf of leaves) {
        vertexCount += leaf.mesh.vertices.length / 4;
        if (leaf.mesh.colors) colorCount += leaf.mesh.colors.length / 3;
        if (leaf.mesh.textureCoordinates) uvCount += Math.ceil(leaf.mesh.textureCoordinates.length / 2);
        faceCount += leaf.mesh.faces.length;
        lineCount += leaf.mesh.lines.length;
        pointCount += leaf.mesh.points.length;
        if (leaf.mesh.textureCoordinateW) usesUvW = true;
    }
    if (colorCount > LIMITS.maxTotalColorEntries) {
        throw new Error(`ThreeMFLoader: 网格 "${name}" 展开后的颜色条目数 ${colorCount} 超过限制 ${LIMITS.maxTotalColorEntries}。`);
    }
    const vertices = new Float32Array(vertexCount * 4);
    const colorData = colorCount > 0 ? new Float32Array(colorCount * 3) : undefined;
    const colorAlphaData = colorCount > 0 ? new Float32Array(colorCount) : undefined;
    if (colorAlphaData) colorAlphaData.fill(1);
    const uvData = uvCount > 0 ? new Float32Array(uvCount * 2) : undefined;
    const uvWData = usesUvW && uvCount > 0 ? new Float32Array(uvCount) : undefined;
    const faces = new Array<Face>(faceCount);
    const lines = new Array<number[]>(lineCount);
    const points = new Array<number[]>(pointCount);
    // 每次合并使用独立的空数组，避免跨 build item 共享同一数组实例。
    const emptyIndex = new Uint32Array(0);
    let vertexOffset = 0;
    let colorCursor = 0;
    let uvCursor = 0;
    let faceCursor = 0;
    let lineCursor = 0;
    let pointCursor = 0;

    for (const leaf of leaves) {
        let baked = leaf.mesh;
        if (!isIdentityMat4(leaf.world, 0)) {
            baked = cloneMesh(leaf.mesh);
            transformMeshInPlace(baked, leaf.world);
        }
        const srcVertices = baked.vertices;
        const vertexBase = vertexOffset * 4;
        for (let i = 0; i < srcVertices.length; i++) {
            const value = srcVertices[i];
            if (!Number.isFinite(value)) {
                throw new Error(`ThreeMFLoader: 网格 "${name}" 变换后出现非有限坐标。`);
            }
            vertices[vertexBase + i] = value;
        }
        let colorBase = 0;
        if (baked.colors) {
            colorBase = colorCursor;
            const count = baked.colors.length / 3;
            for (let j = 0; j < count; j++) {
                const src = j * 3;
                const dst = (colorCursor + j) * 3;
                colorData![dst] = baked.colors[src];
                colorData![dst + 1] = baked.colors[src + 1];
                colorData![dst + 2] = baked.colors[src + 2];
                colorAlphaData![colorCursor + j] = baked.colorAlphas ? baked.colorAlphas[j] : 1;
            }
            colorCursor += count;
        }
        const uvBase = uvCursor;
        if (baked.textureCoordinates) {
            const count = Math.ceil(baked.textureCoordinates.length / 2);
            for (let j = 0; j < count; j++) {
                const src = j * 2;
                const dst = (uvCursor + j) * 2;
                uvData![dst] = baked.textureCoordinates[src];
                uvData![dst + 1] = baked.textureCoordinates[src + 1];
            }
            if (usesUvW) {
                for (let j = 0; j < count; j++) {
                    uvWData![uvCursor + j] = baked.textureCoordinateW ? baked.textureCoordinateW[j] : 0;
                }
            }
            uvCursor += count;
        }
        for (const face of baked.faces) {
            const vertexIndices = new Uint32Array(face.vertexIndices.length);
            for (let k = 0; k < vertexIndices.length; k++) vertexIndices[k] = face.vertexIndices[k] + vertexOffset;
            let textureIndices = emptyIndex;
            if (face.textureIndices.length > 0) {
                textureIndices = new Uint32Array(face.textureIndices.length);
                for (let k = 0; k < textureIndices.length; k++) textureIndices[k] = face.textureIndices[k] + uvBase;
            }
            let normalIndices = emptyIndex;
            if (face.normalIndices.length > 0) {
                normalIndices = new Uint32Array(face.normalIndices.length);
                normalIndices.set(face.normalIndices);
            }
            let tangentIndices = emptyIndex;
            if (face.tangentIndices.length > 0) {
                tangentIndices = new Uint32Array(face.tangentIndices.length);
                tangentIndices.set(face.tangentIndices);
            }
            const mergedFace: any = {
                vertexIndices,
                textureIndices,
                normalIndices,
                tangentIndices
            };
            if (face.colorIndices !== undefined) {
                const colorIndices = new Uint32Array(face.colorIndices.length);
                for (let k = 0; k < colorIndices.length; k++) colorIndices[k] = face.colorIndices[k] + colorBase;
                mergedFace.colorIndices = colorIndices;
            }
            if (face.material !== undefined) mergedFace.material = face.material;
            if (face.group !== undefined) mergedFace.group = face.group;
            if (face.smoothingGroup !== undefined) mergedFace.smoothingGroup = face.smoothingGroup;
            if (face.mergingGroup !== undefined) mergedFace.mergingGroup = face.mergingGroup;
            if (face.lod !== undefined) mergedFace.lod = face.lod;
            if (face.map !== undefined) mergedFace.map = face.map;
            if (face.bevel !== undefined) mergedFace.bevel = face.bevel;
            if (face.colorInterpolation !== undefined) mergedFace.colorInterpolation = face.colorInterpolation;
            if (face.dissolveInterpolation !== undefined) mergedFace.dissolveInterpolation = face.dissolveInterpolation;
            faces[faceCursor++] = mergedFace as Face;
        }
        for (const line of baked.lines) {
            lines[lineCursor++] = line.map(index => index + vertexOffset);
        }
        for (const point of baked.points) {
            points[pointCursor++] = point.map(index => index + vertexOffset);
        }
        vertexOffset += baked.vertices.length / 4;
    }

    const mesh = createEmptyMesh(name);
    mesh.vertices = vertices;
    mesh.faces = faces;
    mesh.lines = lines;
    mesh.points = points;
    if (colorData) {
        mesh.colors = colorData;
        mesh.colorAlphas = colorAlphaData!;
    }
    if (uvData) mesh.textureCoordinates = uvData;
    if (uvWData) mesh.textureCoordinateW = uvWData;
    return mesh;
}

/**
 * 深拷贝普通对象与数组（TypedArray 仍按引用保留）。
 * @param value 待克隆的值。
 * @returns 克隆后的值。
 */
function clonePlainValue<T>(value: T): T {
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map(item => clonePlainValue(item)) as unknown as T;
    if (value instanceof Uint8Array || ArrayBuffer.isView(value)) return value;
    const out: Record<string, any> = {};
    for (const key of Object.keys(value as Record<string, any>)) {
        out[key] = clonePlainValue((value as Record<string, any>)[key]);
    }
    return out as T;
}

/**
 * 把叶子上的 Beam Lattice 与切片元数据克隆后附加到输出网格。
 * @param mesh 带扩展元数据的输出网格。
 * @param leaves 叶子实例数组。
 */
function attachLeafMetadata(mesh: Mesh, leaves: LeafInstance[]): void {
    const beamLattices = leaves
        .filter(leaf => leaf.beamLattice !== undefined)
        .map(leaf => clonePlainValue(leaf.beamLattice!));
    if (beamLattices.length > 0) (mesh as any).beamLattices = beamLattices;
    const slices = leaves
        .filter(leaf => leaf.slice !== undefined)
        .map(leaf => clonePlainValue(leaf.slice!));
    if (slices.length > 0) {
        (mesh as any).slices = slices;
        const lineProperties = slices.flatMap(slice => (slice as any).lineProperties ?? []);
        if (lineProperties.length > 0) (mesh as any).lineProperties = lineProperties;
        const segments = slices.flatMap(slice => (slice as any).segmentMaterials ?? []);
        if (segments.length > 0) (mesh as any).segmentMaterials = segments;
    }
}

/**
 * 把 build item 的叶子实例组装成最终网格（零个、单个或多个叶子的分支处理）。
 * @param leaves 叶子实例数组。
 * @param name 输出网格名称。
 * @returns 组装后的网格。
 */
function assembleItemMesh(leaves: LeafInstance[], name: string): Mesh {
    if (leaves.length === 0) return createEmptyMesh(name);
    if (leaves.length === 1) {
        const mesh = cloneMesh(leaves[0].mesh, name);
        if (!isIdentityMat4(leaves[0].world, 0)) {
            transformMeshInPlace(mesh, leaves[0].world);
        }
        for (let i = 0; i < mesh.vertices.length; i += 4) {
            if (
                !Number.isFinite(mesh.vertices[i]) ||
                !Number.isFinite(mesh.vertices[i + 1]) ||
                !Number.isFinite(mesh.vertices[i + 2])
            ) {
                throw new Error(`ThreeMFLoader: 网格 "${name}" 变换后出现非有限坐标。`);
            }
        }
        attachLeafMetadata(mesh, leaves);
        return mesh;
    }
    const mesh = mergeBakedLeaves(leaves, name);
    attachLeafMetadata(mesh, leaves);
    return mesh;
}

/**
 * 去除文件名末尾的扩展名。
 * @param fileName 文件名。
 * @returns 去扩展名后的名称。
 */
function stripExtension(fileName: string): string {
    return fileName.replace(/\.[^./]+$/, "");
}

/**
 * 若信号已中止则抛出其 reason；未提供 reason 时构造 AbortError。
 * @param signal 待检查的中止信号。
 */
function throwIfAborted(signal: AbortSignal | undefined): void {
    if (!signal?.aborted) return;
    if (signal.reason !== undefined) throw signal.reason;
    throw new DOMException("操作已中止。", "AbortError");
}

export class ThreeMFLoader {
    /**
     * 同步解析 3MF（ZIP/OPC）二进制内容。
     * @param content ZIP 包二进制。
     * @param options 加载选项（name 可覆盖模型名称）。
     */
    public parse(content: string | ArrayBuffer | ArrayBufferView, options: ThreeMFLoaderOptions = {}): Model {
        if (typeof content === "string") {
            throw new TypeError("ThreeMFLoader.parse: 3MF 是 ZIP 二进制格式，content 必须是 ArrayBuffer 或 ArrayBufferView，不支持文本字符串。");
        }
        if (!(content instanceof ArrayBuffer) && !ArrayBuffer.isView(content)) {
            throw new TypeError("ThreeMFLoader.parse: content 必须是 ArrayBuffer 或 ArrayBufferView。");
        }
        throwIfAborted(options.signal);
        const bytes = toUint8Array(content);
        let zip: ThreeMFZipReader;
        try {
            zip = new ThreeMFZipReader(bytes, {
                maxEntryBytes: LIMITS.maxEntryBytes,
                passwords: collectZipPasswords(options)
            });
        } catch (error) {
            fail("ZIP", `无效的 3MF 包: ${describeError(error)}`);
        }
        try {
            const entries = zip.list();
            if (entries.length > LIMITS.maxZipEntries) {
                fail("ZIP", `条目数 ${entries.length} 超过限制 ${LIMITS.maxZipEntries}。`);
            }
            let totalUncompressed = 0;
            for (const entry of entries) {
                totalUncompressed += entry.length;
                if (totalUncompressed > LIMITS.maxTotalUncompressedBytes) {
                    fail("ZIP", `声明的解压总大小超过限制 ${LIMITS.maxTotalUncompressedBytes} 字节。`);
                }
            }

            const secureContent = new SecureContentManager(zip, options);
            const rootPartPath = findRootModelPart(zip);
            if (secureContent.isEncryptedPart(rootPartPath)) {
                fail(`part "${rootPartPath}"`, "根 model part 不允许被 Secure Content 加密（规范仅允许非根 OPC part 加密）。");
            }
            const model = createEmptyModel("3MFModel", "3mf");
            const state: ParserState = {
                zip,
                secureContent,
                model,
                options,
                baseUrl: options.baseUrl,
                parts: new Map(),
                partUnits: {},
                rootItems: [],
                hasBuildElement: false,
                rootBuildUuid: undefined,
                unsupportedPropertyGroups: new Set(),
                basematerialGradientFallbackCount: 0,
                totalParsedVertices: 0,
                totalParsedTriangles: 0,
                totalColorEntries: 0,
                totalSliceLines: 0,
                materialCount: 0,
                nextMaterialSuffix: new Map(),
                materialGroupSummaries: [],
                missingTextureParts: [],
                beamLattices: [],
                sliceObjects: [],
                sliceGeometryCache: new Map(),
                sliceStackCache: new Map(),
                mixedTextureFaceCount: 0,
                displayPropertyMismatchCount: 0,
                textureDecodeErrors: [],
                triangleSets: [],
                pbrMaterials: [],
                alternativeSelections: [],
                sliceFillTriangleCount: 0,
                sliceFillArea: 0
            };

            const rootParsed = parseModelPart(state, rootPartPath, true);
            const rootPart = rootParsed.part;
            const rootMetadata = rootParsed.metadata!;
            const reachable = new Set<string>();
            const buildItems = state.rootItems;
            const itemLeaves: LeafInstance[][] = [];
            const itemNames: string[] = [];
            const itemObjects: ParsedObject[] = [];
            const itemResolutions: Array<Record<string, any> | undefined> = [];
            const expansionStats = { leaves: 0, vertices: 0, triangles: 0 };

            for (let i = 0; i < buildItems.length; i++) {
                const item = buildItems[i];
                const ic = `build item[${i}]`;
                const targetPart = item.path
                    ? loadPartByPath(state, rootPartPath, item.path, ic)
                    : rootPart;
                const resolution = resolveObjectRepresentation(state, targetPart, item.objectId, ic);
                if (!resolution.object) {
                    fail(ic, `引用的 objectid=${item.objectId} 在 part "${resolution.part.path}" 中不存在。`);
                }
                const leaves: LeafInstance[] = [];
                collectLeaves(state, resolution.part, resolution.object.id, item.transform, 0, [], leaves, expansionStats, ic, reachable);
                const baseName = resolution.object.name;
                itemNames.push(buildItems.length > 1 ? `${baseName}#${i + 1}` : baseName);
                itemLeaves.push(leaves);
                itemObjects.push(resolution.object);
                itemResolutions.push(resolution.selection);
            }

            for (let i = 0; i < itemLeaves.length; i++) {
                const item = buildItems[i];
                const mesh = assembleItemMesh(itemLeaves[i], itemNames[i]);
                (mesh as any).buildItem = {
                    index: i,
                    objectId: item.objectId,
                    ...(itemResolutions[i] ? {
                        resolvedObjectId: itemResolutions[i]!.selectedObjectId,
                        resolvedPath: itemResolutions[i]!.selectedPartPath,
                        selectedKind: itemResolutions[i]!.selectedKind,
                        modelResolution: itemResolutions[i]!.modelResolution,
                        ...(itemResolutions[i]!.alternativeIndex !== undefined ? { alternativeIndex: itemResolutions[i]!.alternativeIndex } : {})
                    } : {}),
                    ...(item.path !== undefined ? { path: item.path } : {}),
                    ...(item.uuid !== undefined ? { uuid: item.uuid } : {}),
                    ...(itemObjects[i]?.uuid !== undefined ? { objectUuid: itemObjects[i].uuid } : {})
                };
                if (itemResolutions[i]) {
                    (mesh as any).modelResolution = itemResolutions[i]!.modelResolution;
                } else if (itemObjects[i]?.modelResolution) {
                    (mesh as any).modelResolution = itemObjects[i]!.modelResolution;
                }
                if (item.uuid !== undefined) (mesh as any).uuid = item.uuid;
                model.meshes.push(mesh);
            }

            let loadedObjectCount = 0;
            for (const part of state.parts.values()) loadedObjectCount += part.objects.size;
            const unreferencedObjectCount = loadedObjectCount - reachable.size;
            const loadedParts = [...state.parts.keys()];
            const textureSummaries: Array<Record<string, any>> = [];
            for (const part of state.parts.values()) {
                for (const texture of part.textures.values()) {
                    textureSummaries.push({
                        partPath: texture.partPath,
                        id: texture.id,
                        path: texture.rawPath,
                        resolvedPath: texture.resolvedPath,
                        contentType: texture.contentType,
                        tileStyleU: texture.tileStyleU,
                        tileStyleV: texture.tileStyleV,
                        filter: texture.filter,
                        loaded: texture.loaded,
                        fromArchive: texture.fromArchive,
                        missing: texture.missing,
                        byteLength: texture.bytes ? texture.bytes.length : null,
                        decoded: Boolean(texture.decoded),
                        imageWidth: texture.decoded?.width ?? null,
                        imageHeight: texture.decoded?.height ?? null,
                        ...(texture.decodeError ? { decodeError: texture.decodeError } : {})
                    });
                }
            }
            const productionObjects: Array<Record<string, any>> = [];
            const productionComponents: Array<Record<string, any>> = [];
            const productionAlternatives: Array<Record<string, any>> = [];
            let hasProductionData = state.rootBuildUuid !== undefined ||
                buildItems.some(item => item.uuid !== undefined || item.path !== undefined);
            for (const part of state.parts.values()) {
                for (const object of part.objects.values()) {
                    if (object.uuid !== undefined || object.alternatives !== undefined || object.modelResolution !== undefined) {
                        hasProductionData = true;
                    }
                    productionObjects.push({
                        partPath: part.path,
                        objectId: object.id,
                        name: object.name,
                        ...(object.uuid !== undefined ? { uuid: object.uuid } : {}),
                        ...(object.type !== undefined ? { type: object.type } : {}),
                        ...(object.partNumber !== undefined ? { partNumber: object.partNumber } : {}),
                        ...(object.thumbnail !== undefined ? { thumbnail: object.thumbnail } : {}),
                        ...(object.modelResolution !== undefined ? { modelResolution: object.modelResolution } : {})
                    });
                    if (object.components) {
                        for (let ci = 0; ci < object.components.length; ci++) {
                            const component = object.components[ci];
                            if (component.uuid !== undefined || component.path !== undefined) hasProductionData = true;
                            productionComponents.push({
                                partPath: part.path,
                                objectId: object.id,
                                index: ci,
                                targetObjectId: component.objectId,
                                ...(component.path !== undefined ? { path: component.path } : {}),
                                ...(component.uuid !== undefined ? { uuid: component.uuid } : {})
                            });
                        }
                    }
                    if (object.alternatives) {
                        for (let ai = 0; ai < object.alternatives.length; ai++) {
                            const alt = object.alternatives[ai];
                            hasProductionData = true;
                            productionAlternatives.push({
                                partPath: part.path,
                                objectId: object.id,
                                index: ai,
                                targetObjectId: alt.objectId,
                                ...(alt.uuid !== undefined ? { uuid: alt.uuid } : {}),
                                ...(alt.path !== undefined ? { path: alt.path } : {}),
                                ...(alt.modelResolution !== undefined ? { modelResolution: alt.modelResolution } : {})
                            });
                        }
                    }
                }
            }
            const normalMetadata: Record<string, any> = {
                ...rootMetadata.known,
                unit: rootPart.unit,
                unitScaleToMm: UNIT_SCALE_TO_MM[rootPart.unit],
                upAxis: "Z",
                modelPart: rootPartPath,
                modelPartsLoaded: loadedParts,
                externalModelParts: loadedParts.filter(name => name !== rootPartPath),
                partUnits: state.partUnits,
                objectCount: loadedObjectCount,
                rootObjectCount: rootPart.objects.size,
                buildItemCount: buildItems.length,
                outputMeshCount: model.meshes.length,
                unreferencedObjectCount,
                unreferencedObjectCountScope: "已加载的 model part",
                emptyBuild: buildItems.length === 0,
                hasBuildElement: state.hasBuildElement,
                emptyBuildPolicy: "仅输出 build items；build 为空或缺失时不回退输出未引用对象",
                normals: "3MF 不包含法线；因此未生成法线。",
                windingPreserved: true,
                vertexColorsFromColorGroups: true,
                basematerialGradientFallbackCount: state.basematerialGradientFallbackCount,
                basematerialGradientPolicy: "basematerials 使用 p1 作为面材质；3MF basematerials 不支持渐变。",
                unsupportedPropertyGroups: [...state.unsupportedPropertyGroups].sort(),
                materialGroups: state.materialGroupSummaries,
                textures: textureSummaries,
                textureCount: textureSummaries.length,
                missingTextureParts: state.missingTextureParts,
                textureDecodeErrors: state.textureDecodeErrors,
                beamLatticeCount: state.beamLattices.length,
                beamLattices: state.beamLattices,
                sliceObjectCount: state.sliceObjects.length,
                sliceObjects: state.sliceObjects,
                sliceLineCount: state.totalSliceLines,
                sliceFillTriangleCount: state.sliceFillTriangleCount,
                sliceFillArea: state.sliceFillArea,
                triangleSetCount: state.triangleSets.length,
                triangleSets: state.triangleSets,
                pbrMaterials: state.pbrMaterials,
                displayPropertiesGroups: [...state.parts.values()].flatMap(part =>
                    [...part.displayProperties.values()].map(dp => ({
                        partPath: part.path,
                        id: dp.id,
                        kind: dp.kind,
                        entryCount: dp.entries.length,
                        entries: dp.entries.map(entry => {
                            const copy: Record<string, any> = { ...entry };
                            for (const key of ["specularTextureId", "glossinessTextureId", "metallicTextureId", "roughnessTextureId"]) {
                                if (typeof copy[key] === "number") {
                                    const tex = part.textures.get(copy[key]);
                                    copy[`${key}File`] = tex?.resolvedPath;
                                }
                            }
                            return copy;
                        })
                    }))
                ),
                mixedTextureFaceCount: state.mixedTextureFaceCount,
                displayPropertyMismatchCount: state.displayPropertyMismatchCount,
                sourceMetadata: rootMetadata.all
            };
            const secureContentMeta = state.secureContent.getMetadata();
            if (secureContentMeta) {
                normalMetadata.secureContent = secureContentMeta;
            } else if (state.secureContent.getEncryptedRelationshipTargets().length > 0) {
                normalMetadata.secureContent = {
                    encryptedFileRelationshipTargets: state.secureContent.getEncryptedRelationshipTargets(),
                    decryptedParts: [],
                    keysStoredInModel: false
                };
            }
            normalMetadata.alternativeSelectionCount = state.alternativeSelections.filter(item => item.decision === "selected").length;
            normalMetadata.requestedModelResolution = options.modelResolution ?? "auto";
            if (hasProductionData) {
                normalMetadata.production = {
                    buildUuid: state.rootBuildUuid,
                    items: buildItems.map((item, index) => ({
                        index,
                        objectId: item.objectId,
                        ...(item.path !== undefined ? { path: item.path } : {}),
                        ...(item.uuid !== undefined ? { uuid: item.uuid } : {}),
                        transform: Array.from(item.transform)
                    })),
                    objects: productionObjects,
                    components: productionComponents,
                    alternatives: productionAlternatives,
                    alternativeSelections: state.alternativeSelections.map(item => {
                        const copy: Record<string, any> = { ...item };
                        delete copy.__key;
                        return copy;
                    })
                };
            }
            if (Object.keys(rootMetadata.vendor).length > 0) {
                normalMetadata.vendorMetadata = rootMetadata.vendor;
            }
            const lang = attr(rootParsed.rootElement, "lang");
            if (lang !== undefined) normalMetadata.language = lang;
            if (rootParsed.requiredExtensions) {
                normalMetadata.requiredExtensions = rootParsed.requiredExtensions.raw;
                if (rootParsed.requiredExtensions.resolved.length > 0) {
                    const requiredNamespaces: Record<string, string> = {};
                    for (const item of rootParsed.requiredExtensions.resolved) {
                        setOwn(requiredNamespaces, item.prefix, item.namespace);
                    }
                    normalMetadata.requiredExtensionNamespaces = requiredNamespaces;
                }
            }
            normalMetadata.materialCount = state.materialCount;
            throwIfAborted(options.signal);
            model.metadata = normalMetadata;

            const title = rootMetadata.known.title;
            if (options.name !== undefined && options.name.trim().length > 0) {
                model.name = options.name.trim();
            } else if (typeof title === "string" && title.trim().length > 0) {
                model.name = title.trim();
            }
            model.format = "3mf";
            return model;
        } finally {
            zip.close();
        }
    }

    /**
     * 通过通用资源解析器读取并解析 3MF 文件。
     * 尊重 options.name / baseUrl / signal / fetch / resources / resourceLoader。
     * @param url 3MF 资源 URL 或路径。
     * @param [options] 加载选项（可选）。
     */
    public async load(url: string, options: ThreeMFLoaderOptions = {}): Promise<Model> {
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
        const baseName = stripExtension(fileName) || "3MFModel";
        const effectiveBaseUrl = resolveResourceUrl(options.baseUrl, url) || options.baseUrl || url;
        const model = this.parse(bytes, {
            ...options,
            name: options.name ?? baseName,
            baseUrl: effectiveBaseUrl
        });
        if (model.metadata) {
            model.metadata.sourceUrl = url;
            model.metadata.baseUrl = effectiveBaseUrl;
        }
        return model;
    }
}
