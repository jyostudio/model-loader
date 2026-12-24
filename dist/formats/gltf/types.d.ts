/**
 * glTF 2.0 / GLB 2.0 原始 JSON 结构与本加载器扩展选项。
 *
 * 这些类型只描述磁盘上的 glTF JSON；加载器会在读取过程中对每个字段做运行时校验，
 * 不信任文件内的任何索引、范围或类型。
 */
import type { ModelLoadOptions } from "../../core/load-options.js";
/** glTF 原始文档。 */
export interface GLTFDocument {
    /** 资产元数据对象，包含版本、生成器与版权信息。 */
    asset: GLTFAsset;
    /** 默认场景在 `scenes` 数组中的索引。 */
    scene?: number;
    /** 场景列表，定义可选场景及其根节点集合。 */
    scenes?: GLTFScene[];
    /** 场景图节点列表，描述节点变换、网格以及子节点关系。 */
    nodes?: GLTFNode[];
    /** 网格资源列表，由 primitive 组成并引用 accessor 数据。 */
    meshes?: GLTFMesh[];
    /** 材质定义列表，描述表面渲染参数与纹理引用。 */
    materials?: GLTFMaterial[];
    /** 纹理对象列表，将图像数据与采样器关联起来。 */
    textures?: GLTFTexture[];
    /** 图像数据列表，图像可来自外部 URI 或内嵌于 bufferView。 */
    images?: GLTFImage[];
    /** 纹理采样器列表，定义过滤方式与环绕模式。 */
    samplers?: GLTFSampler[];
    /** 蒙皮列表，描述关节集合、骨架根节点与逆绑定矩阵。 */
    skins?: GLTFSkin[];
    /** 动画定义列表，包含采样器及作用于节点或扩展属性的通道。 */
    animations?: GLTFAnimation[];
    /** 二进制缓冲区列表，保存模型与图像的原始字节。 */
    buffers?: GLTFBuffer[];
    /** 缓冲区视图列表，把 buffer 切分为带偏移和长度的数据区间。 */
    bufferViews?: GLTFBufferView[];
    /** accessor 列表，说明 bufferView 数据的组件类型、维度与元素数量。 */
    accessors?: GLTFAccessor[];
    /** 相机定义列表，包括透视与正交投影参数。 */
    cameras?: GLTFCamera[];
    /** 文档中使用过的扩展名称列表；这些扩展不一定都是加载所必需的。 */
    extensionsUsed?: string[];
    /** 加载器必须支持的扩展名称列表；不支持的必需扩展应导致加载失败。 */
    extensionsRequired?: string[];
    /** 顶层扩展数据对象，键为扩展名称，值由各扩展规范定义。 */
    extensions?: {
        [key: string]: any;
    };
    /** 应用自定义的附加数据，glTF 核心不解释其结构。 */
    extras?: any;
    /** 允许保留 glTF 文档中未显式声明的自定义字段。 */
    [key: string]: any;
}
export interface GLTFAsset {
    /** 资产遵循的 glTF 规范版本。 */
    version: string;
    /** 加载器正确处理该资产所需的最低 glTF 规范版本。 */
    minVersion?: string;
    /** 生成该资产的工具名称及版本。 */
    generator?: string;
    /** 资产版权声明。 */
    copyright?: string;
    /** 资产元数据上的扩展对象。 */
    extensions?: {
        [key: string]: any;
    };
    /** 资产元数据上的应用自定义附加数据。 */
    extras?: any;
}
export interface GLTFScene {
    /** 场景名称。 */
    name?: string;
    /** 作为场景根节点的节点索引数组。 */
    nodes?: number[];
    /** 场景对象上的扩展数据。 */
    extensions?: {
        [key: string]: any;
    };
    /** 场景对象上的应用自定义附加数据。 */
    extras?: any;
}
export interface GLTFNode {
    /** 节点名称。 */
    name?: string;
    /** 该节点引用的网格索引。 */
    mesh?: number;
    /** 该节点使用的蒙皮索引。 */
    skin?: number;
    /** 该节点引用的相机索引。 */
    camera?: number;
    /** 子节点在 `nodes` 数组中的索引列表。 */
    children?: number[];
    /** 按列主序存储的 4×4 局部变换矩阵；与 TRS 字段互斥。 */
    matrix?: number[];
    /** 局部平移向量（x、y、z）。 */
    translation?: number[];
    /** 局部旋转四元数（x、y、z、w）。 */
    rotation?: number[];
    /** 局部缩放向量（x、y、z）。 */
    scale?: number[];
    /** 节点引用的 morph target 默认权重列表。 */
    weights?: number[];
    /** 节点对象上的扩展数据。 */
    extensions?: {
        [key: string]: any;
    };
    /** 节点对象上的应用自定义附加数据。 */
    extras?: any;
}
export interface GLTFPrimitive {
    /** 顶点属性语义到 accessor 索引的映射（如 `POSITION`、`NORMAL`、`TEXCOORD_0`）。 */
    attributes: {
        [semantic: string]: number;
    };
    /** 索引 accessor 的索引。 */
    indices?: number;
    /** 该图元使用的材质索引。 */
    material?: number;
    /** 图元拓扑模式常量（点、线或三角形模式）。 */
    mode?: number;
    /** morph target 列表；每项将属性语义映射到存储形变的 accessor 索引。 */
    targets?: Array<{
        [semantic: string]: number;
    }>;
    /** 图元对象上的扩展数据。 */
    extensions?: {
        [key: string]: any;
    };
    /** 图元对象上的应用自定义附加数据。 */
    extras?: any;
}
export interface GLTFMesh {
    /** 网格名称。 */
    name?: string;
    /** 组成该网格的图元列表。 */
    primitives: GLTFPrimitive[];
    /** 各 morph target 的默认权重列表。 */
    weights?: number[];
    /** 网格对象上的扩展数据。 */
    extensions?: {
        [key: string]: any;
    };
    /** 网格对象上的应用自定义附加数据。 */
    extras?: any;
}
export interface GLTFTextureInfo {
    /** 纹理在 `textures` 数组中的索引。 */
    index: number;
    /** 该纹理使用的 `TEXCOORD_n` 通道索引。 */
    texCoord?: number;
    /** 可选的纹理缩放系数，用于法线纹理等需要该参数的场景。 */
    scale?: number;
    /** 可选的遮挡强度系数，用于环境光遮蔽纹理等需要该参数的场景。 */
    strength?: number;
    /** 纹理信息对象上的扩展数据。 */
    extensions?: {
        [key: string]: any;
    };
    /** 纹理信息对象上的应用自定义附加数据。 */
    extras?: any;
}
export interface GLTFNormalTextureInfo extends GLTFTextureInfo {
    /** 法线纹理的缩放系数。 */
    scale?: number;
}
export interface GLTFOcclusionTextureInfo extends GLTFTextureInfo {
    /** 遮挡纹理的强度系数。 */
    strength?: number;
}
export interface GLTFPBRMetallicRoughness {
    /** 基础颜色的线性 RGBA 分量数组。 */
    baseColorFactor?: number[];
    /** 基础颜色纹理信息。 */
    baseColorTexture?: GLTFTextureInfo;
    /** 金属度系数，取值范围为 0 到 1。 */
    metallicFactor?: number;
    /** 粗糙度系数，取值范围为 0 到 1。 */
    roughnessFactor?: number;
    /** 金属度与粗糙度共用纹理信息。 */
    metallicRoughnessTexture?: GLTFTextureInfo;
    /** PBR 金属度-粗糙度参数上的扩展数据。 */
    extensions?: {
        [key: string]: any;
    };
    /** PBR 金属度-粗糙度参数上的应用自定义附加数据。 */
    extras?: any;
}
export interface GLTFMaterial {
    /** 材质名称。 */
    name?: string;
    /** 金属度-粗糙度 PBR 模型参数。 */
    pbrMetallicRoughness?: GLTFPBRMetallicRoughness;
    /** 法线纹理信息。 */
    normalTexture?: GLTFNormalTextureInfo;
    /** 环境光遮蔽纹理信息。 */
    occlusionTexture?: GLTFOcclusionTextureInfo;
    /** 自发光纹理信息。 */
    emissiveTexture?: GLTFTextureInfo;
    /** 线性 RGB 自发光颜色分量数组。 */
    emissiveFactor?: number[];
    /** 透明度模式关键字（`OPAQUE`、`MASK` 或 `BLEND`）。 */
    alphaMode?: string;
    /** `MASK` 模式下用于判定透明度的阈值。 */
    alphaCutoff?: number;
    /** 是否关闭背面剔除并双面渲染。 */
    doubleSided?: boolean;
    /** 材质对象上的扩展数据。 */
    extensions?: {
        [key: string]: any;
    };
    /** 材质对象上的应用自定义附加数据。 */
    extras?: any;
}
export interface GLTFTexture {
    /** 纹理使用的采样器索引。 */
    sampler?: number;
    /** 纹理引用的图像索引。 */
    source?: number;
    /** 纹理名称。 */
    name?: string;
    /** 纹理对象上的扩展数据。 */
    extensions?: {
        [key: string]: any;
    };
    /** 纹理对象上的应用自定义附加数据。 */
    extras?: any;
}
export interface GLTFImage {
    /** 图像来源 URI，可以是外部文件路径或 data URI。 */
    uri?: string;
    /** 内嵌图像数据的 MIME 类型（如 `image/png` 或 `image/jpeg`）。 */
    mimeType?: string;
    /** 保存内嵌图像字节的 bufferView 索引。 */
    bufferView?: number;
    /** 图像名称。 */
    name?: string;
    /** 图像对象上的扩展数据。 */
    extensions?: {
        [key: string]: any;
    };
    /** 图像对象上的应用自定义附加数据。 */
    extras?: any;
}
export interface GLTFSampler {
    /** 纹理放大过滤方式常量。 */
    magFilter?: number;
    /** 纹理缩小过滤方式常量。 */
    minFilter?: number;
    /** 纹理 S 轴（水平方向）的环绕模式常量。 */
    wrapS?: number;
    /** 纹理 T 轴（垂直方向）的环绕模式常量。 */
    wrapT?: number;
    /** 采样器名称。 */
    name?: string;
    /** 采样器对象上的扩展数据。 */
    extensions?: {
        [key: string]: any;
    };
    /** 采样器对象上的应用自定义附加数据。 */
    extras?: any;
}
export interface GLTFSkin {
    /** 蒙皮名称。 */
    name?: string;
    /** 保存各关节逆绑定矩阵的 accessor 索引。 */
    inverseBindMatrices?: number;
    /** 作为蒙皮骨架根节点的节点索引。 */
    skeleton?: number;
    /** 参与蒙皮的关节节点索引数组。 */
    joints: number[];
    /** 蒙皮对象上的扩展数据。 */
    extensions?: {
        [key: string]: any;
    };
    /** 蒙皮对象上的应用自定义附加数据。 */
    extras?: any;
}
export interface GLTFBuffer {
    /** 缓冲区数据来源 URI，可以是外部文件路径或 data URI。 */
    uri?: string;
    /** 缓冲区声明的字节长度。 */
    byteLength: number;
    /** 缓冲区名称。 */
    name?: string;
    /** 缓冲区对象上的扩展数据。 */
    extensions?: {
        [key: string]: any;
    };
    /** 缓冲区对象上的应用自定义附加数据。 */
    extras?: any;
}
export interface GLTFBufferView {
    /** 该视图引用的 buffer 索引。 */
    buffer: number;
    /** 视图在所属 buffer 内的起始字节偏移，默认 0。 */
    byteOffset?: number;
    /** 视图的字节长度。 */
    byteLength: number;
    /** 元素之间的跨距（字节）；仅适用于顶点属性数据。 */
    byteStride?: number;
    /** 缓冲区视图的绑定目标常量（如顶点缓冲或索引缓冲）。 */
    target?: number;
    /** 缓冲区视图名称。 */
    name?: string;
    /** 缓冲区视图对象上的扩展数据。 */
    extensions?: {
        [key: string]: any;
    };
    /** 缓冲区视图对象上的应用自定义附加数据。 */
    extras?: any;
}
export interface GLTFAccessorSparseIndices {
    /** 保存稀疏索引数据的 bufferView 索引。 */
    bufferView: number;
    /** 稀疏索引数据在 bufferView 内的起始字节偏移，默认 0。 */
    byteOffset?: number;
    /** 稀疏索引的组件类型（仅允许 5121、5123 或 5125）。 */
    componentType: number;
}
export interface GLTFAccessorSparseValues {
    /** 保存稀疏值数据的 bufferView 索引。 */
    bufferView: number;
    /** 稀疏值数据在 bufferView 内的起始字节偏移，默认 0。 */
    byteOffset?: number;
}
export interface GLTFAccessorSparse {
    /** 被稀疏覆盖的元素数量。 */
    count: number;
    /** 稀疏覆盖元素的索引位置定义。 */
    indices: GLTFAccessorSparseIndices;
    /** 稀疏覆盖元素的替换值定义。 */
    values: GLTFAccessorSparseValues;
}
export interface GLTFAccessor {
    /** 提供基础数据的 bufferView 索引；省略时基础值按零初始化。 */
    bufferView?: number;
    /** 在 bufferView 内的起始字节偏移，默认 0。 */
    byteOffset?: number;
    /** accessor 各组件的数据类型常量。 */
    componentType: number;
    /** 整数组件读取后是否按规范归一化到 [0, 1] 或 [-1, 1]。 */
    normalized?: boolean;
    /** 元素数量。 */
    count: number;
    /** 元素类型关键字（`SCALAR`、`VEC2`、`VEC3`、`VEC4`、`MAT2`、`MAT3` 或 `MAT4`）。 */
    type: string;
    /** 各组件的最大值数组，按 accessor 组件顺序排列。 */
    max?: number[];
    /** 各组件的最小值数组，按 accessor 组件顺序排列。 */
    min?: number[];
    /** 可选的稀疏覆盖定义。 */
    sparse?: GLTFAccessorSparse;
    /** accessor 名称。 */
    name?: string;
    /** accessor 对象上的扩展数据。 */
    extensions?: {
        [key: string]: any;
    };
    /** accessor 对象上的应用自定义附加数据。 */
    extras?: any;
}
/** glTF 2.0 相机定义（透视或正交投影）。 */
export interface GLTFCamera {
    /** 相机名称。 */
    name?: string;
    /** 相机类型关键字，规范值为 `perspective` 或 `orthographic`。 */
    type: "perspective" | "orthographic" | string;
    /** 透视投影相机的参数对象。 */
    perspective?: {
        /** 视口宽度与高度之比；省略时由应用视口决定。 */
        aspectRatio?: number;
        /** 垂直视场角，单位为弧度。 */
        yfov: number;
        /** 远裁剪面的距离；省略时可采用无限远投影，提供时必须大于 `znear`。 */
        zfar?: number;
        /** 近裁剪面的距离，必须大于 0。 */
        znear: number;
        /** 透视相机参数上的扩展数据。 */
        extensions?: {
            [key: string]: any;
        };
        /** 透视相机参数上的应用自定义附加数据。 */
        extras?: any;
    };
    /** 正交投影相机的参数对象。 */
    orthographic?: {
        /** 正交视野在水平方向的半轴尺寸。 */
        xmag: number;
        /** 正交视野在垂直方向的半轴尺寸。 */
        ymag: number;
        /** 远裁剪面的距离，必须大于 `znear`。 */
        zfar: number;
        /** 近裁剪面的距离，必须大于 0 且小于 `zfar`。 */
        znear: number;
        /** 正交相机参数上的扩展数据。 */
        extensions?: {
            [key: string]: any;
        };
        /** 正交相机参数上的应用自定义附加数据。 */
        extras?: any;
    };
    /** 相机对象上的扩展数据。 */
    extensions?: {
        [key: string]: any;
    };
    /** 相机对象上的应用自定义附加数据。 */
    extras?: any;
}
export interface GLTFAnimationSampler {
    /** 提供关键帧时间的 accessor 索引；组件类型应为 `SCALAR`。 */
    input: number;
    /** 提供关键帧输出值的 accessor 索引。 */
    output: number;
    /** 关键帧插值模式（`LINEAR`、`STEP` 或 `CUBICSPLINE`）。 */
    interpolation?: string;
    /** 动画采样器上的扩展数据。 */
    extensions?: {
        [key: string]: any;
    };
    /** 动画采样器上的应用自定义附加数据。 */
    extras?: any;
}
export interface GLTFAnimationChannelTarget {
    /** 被驱动节点的索引；省略时表示动画通道尚未绑定到具体节点。 */
    node?: number;
    /** 要驱动的节点属性关键字（`translation`、`rotation`、`scale` 或 `weights`）。 */
    path: string;
    /** 动画通道目标上的扩展数据。 */
    extensions?: {
        [key: string]: any;
    };
    /** 动画通道目标上的应用自定义附加数据。 */
    extras?: any;
}
export interface GLTFAnimationChannel {
    /** 该通道引用的动画采样器索引。 */
    sampler: number;
    /** 动画通道的目标节点及属性。 */
    target: GLTFAnimationChannelTarget;
    /** 动画通道上的扩展数据。 */
    extensions?: {
        [key: string]: any;
    };
    /** 动画通道上的应用自定义附加数据。 */
    extras?: any;
}
export interface GLTFAnimation {
    /** 动画名称。 */
    name?: string;
    /** 驱动目标属性的动画通道列表。 */
    channels: GLTFAnimationChannel[];
    /** 供通道引用的关键帧采样器列表。 */
    samplers: GLTFAnimationSampler[];
    /** 动画对象上的扩展数据。 */
    extensions?: {
        [key: string]: any;
    };
    /** 动画对象上的应用自定义附加数据。 */
    extras?: any;
}
/** GLB 容器内一个 chunk 的描述元数据。 */
export interface GLBChunkInfo {
    /** 原始 chunk 类型（小端 uint32）。 */
    type: number;
    /** JSON / BIN 或十六进制类型名。 */
    typeName: string;
    /** chunk 数据长度（字节，含 4 字节对齐填充）。 */
    length: number;
    /** chunk 数据起始偏移。 */
    offset: number;
}
/** GLB 容器头与 chunk 列表元数据。 */
export interface GLBContainerInfo {
    /** GLB 容器格式版本号（glTF 2.0 对应值为 2）。 */
    version: number;
    /** GLB 文件声明的总字节长度。 */
    length: number;
    /** 按文件顺序排列的全部 chunk 元数据。 */
    chunks: GLBChunkInfo[];
    /** 类型未被识别、在非必需情况下忽略的 chunk 元数据。 */
    unknownChunks: GLBChunkInfo[];
    /** BIN chunk 的数据字节长度；没有 BIN chunk 时为 0。 */
    binChunkLength: number;
}
/**
 * GLTFLoader 扩展加载选项。
 *
 * - `scene` 可指定场景索引或场景名称；省略时遵循 glTF `scene` → `scenes[0]` 的默认规则。
 * - 其余字段与共享的 ModelLoadOptions 完全一致。
 */
export interface GLTFLoadOptions extends ModelLoadOptions {
    /** 要加载的场景（索引或名称）；未指定时使用 glTF 默认 scene 或 scenes[0]。 */
    scene?: number | string;
    /**
     * 无 bufferView（零初始化）accessor 允许的最大组件数，默认 524288。
     * 用于防止极小 JSON 通过零填充 accessor 放大为巨额内存分配。
     */
    maxZeroBackedAccessorComponents?: number;
    /** 输出模型的顶点总数上限，默认 4,000,000。 */
    maxTotalVertices?: number;
    /** 输出模型的三角形/面总数上限，默认 2,000,000。 */
    maxTotalTriangles?: number;
    /**
     * 每个 primitive 及每个输出 mesh 允许的不同 TEXCOORD_n 通道数上限，默认 8。
     * 在分配任何 UV typed array 之前校验；非连续高编号（如 TEXCOORD_1000000）
     * 按实际通道数计数，不会按最大编号预分配。
     */
    maxUVSets?: number;
    /**
     * 输出网格属性数组的累计字节预算，默认 268435456（256 MiB）。
     * 按输出 mesh 实例估算并累计 vertices/normals/tangents/colors/colorAlphas/UV 集/
     * morph targets/JOINTS-WEIGHTS 属性数组（不含面、线、点与索引等拓扑容器）。
     * 共享同一 glTF mesh 的多个实例按实例累计。
     */
    maxTotalAttributeBytes?: number;
    /**
     * 单个 EXT_meshopt_compression bufferView 解压后的字节上限，默认 268435456（256 MiB）。
     * 在分配解码缓冲前与 accessor/几何预算一同校验，防止极小压缩载荷放大内存。
     */
    maxMeshoptDecodedBytes?: number;
    /** 全部 EXT_meshopt_compression bufferView 解压后的累计字节上限，默认 536870912（512 MiB）。 */
    maxTotalMeshoptDecodedBytes?: number;
    /**
     * 选择的 KHR_materials_variants 材质变体（索引或名称）。未指定时使用 primitive 的默认 material。
     * `materialVariant` 是同一语义的别名；两者同时出现时以 `variant` 为准。
     */
    variant?: number | string;
    /** `variant` 的别名。 */
    materialVariant?: number | string;
    /** `variant` 的别名。 */
    materialsVariant?: number | string;
    /** `variant` 的别名（与扩展名同名写法）。 */
    materialsVariants?: number | string;
    /**
     * 是否在纹理被材质引用时把图像解码为 RGBA8 像素（PNG/JPEG/WebP/KTX2/Basis/BMP/
     * GIF 首帧），结果写入 TextureMap.decodedImage / imageData；默认 true。
     * SVG 为矢量图不栅格化（保留字节）。
     */
    decodeImages?: boolean;
    /**
     * 图像内容损坏/无法解码时是否抛出错误；默认 false——保留原始字节并把原因记录到
     * TextureMap.decodeError 与 metadata.imageDecodeErrors。设为 true 则严格抛错。
     */
    strictImageDecode?: boolean;
    /** 单张图像允许解码的最大像素数，默认 67,108,864（64 MP）。 */
    maxDecodedImagePixels?: number;
    /** 全部图像累计解码像素上限，默认 134,217,728（128 MP）。 */
    maxTotalDecodedImagePixels?: number;
    /**
     * 缺失 NORMAL 时是否生成法线；默认 true（glTF 规范：缺失法线按平面法线处理）。
     * 设为 false 保持原始缺失状态（线与点图元始终不生成法线）。
     */
    generateNormals?: boolean;
    /** 生成法线的模式：`flat`（默认，规范缺省，每面独立法线并展开共享顶点）或 `smooth`（面积加权平滑法线）。 */
    normalMode?: "flat" | "smooth";
    /**
     * 缺失 TANGENT 时是否按源法线（或生成法线）与主 UV 推导标准切线；默认 false
     * （保持源数据字节级不变，可显式开启）。四元数符号 w 按 bitangent 手性输出。
     */
    generateTangents?: boolean;
}
