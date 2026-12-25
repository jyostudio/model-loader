/** accessor 解码后的数组；非归一化整数保留精确的 32 位整数。 */
export type AccessorArray = Float32Array | Uint32Array | Int32Array;
/** accessor 解码器解析 glTF 数据时使用的资源限制与外部数据配置。 */
export interface AccessorReaderLimits {
    /** 无 bufferView（零初始化）accessor 允许的最大组件数；默认 524288。 */
    maxZeroBackedComponents?: number;
    /** 由 KHR_draco_mesh_compression 提供数据的 accessor 索引（跳过零填充上限）。 */
    externalAccessorIndices?: Iterable<number>;
    /** required Draco 时按规范忽略外部 accessor 的 bufferView/byteOffset。 */
    ignoreBufferViewForExternal?: boolean;
    /** 单个 EXT_meshopt_compression bufferView 解码后的最大字节数，默认 256 MiB。 */
    maxMeshoptDecodedBytes?: number;
    /** 所有 EXT_meshopt_compression bufferView 解码后的累计字节上限，默认 512 MiB。 */
    maxTotalMeshoptDecodedBytes?: number;
}
/** 组件数值的存储与解释类别。 */
type ComponentKind = "float" | "uint" | "int";
/** 已校验并可直接读取的 bufferView 元数据。 */
export interface BufferViewInfo {
    /** bufferView 在文档中的索引。 */
    index: number;
    /** 底层 buffer 在 `buffers` 数组中的索引。 */
    bufferIndex: number;
    /** 底层 buffer 的字节视图。 */
    bytes: Uint8Array;
    /** bufferView 在 buffer 内的绝对起始偏移。 */
    byteOffset: number;
    /** bufferView 的字节长度。 */
    byteLength: number;
    /** 元素间的字节跨距；未定义表示按元素大小紧打包。 */
    byteStride?: number;
    /** 是否为声明了 `EXT_meshopt_compression` 的压缩视图。 */
    hasMeshoptExtension: boolean;
    /** 当前 `bytes` 是否来自 `EXT_meshopt_compression` 的解压结果。 */
    meshoptDecoded?: boolean;
}
/** 已校验的 accessor 数据布局。 */
export interface AccessorLayout {
    /** accessor 在文档中的索引。 */
    index: number;
    /** 元素类型关键字（SCALAR、VEC2、VEC3、VEC4、MAT2、MAT3 或 MAT4）。 */
    type: string;
    /** 组件类型常量。 */
    componentType: number;
    /** 单个组件的字节大小。 */
    componentSize: number;
    /** 组件的数值解释类别。 */
    componentKind: ComponentKind;
    /** 整数组件读取后是否归一化为浮点值。 */
    normalized: boolean;
    /** 元素数量。 */
    count: number;
    /** 每个元素包含的组件数量。 */
    components: number;
    /** 矩阵列数（非矩阵为 0）。 */
    columns: number;
    /** 矩阵行数（非矩阵为 0）。 */
    rows: number;
    /** 每列按 4 字节对齐后的字节数（非矩阵等于 components*componentSize）。 */
    columnByteSize: number;
    /** 一个元素（含矩阵列间填充）的字节数。 */
    elementByteSize: number;
    /** 元素间有效步长（byteStride 或紧打包）。 */
    stride: number;
    /** 提供基础数据的 bufferView 索引；省略时数据按零初始化。 */
    bufferView?: number;
    /** accessor 在 bufferView 内的相对偏移。 */
    byteOffset: number;
    /** accessor 第一个元素在所属 buffer 内的绝对偏移。 */
    absoluteOffset?: number;
    /** 覆盖后的总组件数。 */
    totalComponents: number;
    /** 可选的稀疏覆盖定义及其已解析的缓冲区布局。 */
    sparse?: {
        /** 稀疏覆盖的元素数量。 */
        count: number;
        /** 保存稀疏索引的 bufferView 索引。 */
        indexBufferView: number;
        /** 稀疏索引数据在对应 bufferView 内的字节偏移。 */
        indexByteOffset: number;
        /** 稀疏索引的组件类型常量。 */
        indexComponentType: number;
        /** 单个稀疏索引的字节大小。 */
        indexByteSize: number;
        /** 保存稀疏值数据的 bufferView 索引。 */
        valuesBufferView: number;
        /** 稀疏值数据在对应 bufferView 内的字节偏移。 */
        valuesByteOffset: number;
    };
}
/**
 * 按 glTF 文档解码 accessor。
 * 所有 buffer 必须已按声明 byteLength 裁剪为 Uint8Array（小端）。
 */
export declare class GLTFAccessorReader {
    /** 原始 glTF JSON 文档。 */
    private readonly doc;
    /** 文档引用的各 buffer 字节视图，顺序与 `buffers` 数组一致。 */
    private readonly buffers;
    /** 文档声明的必需扩展名称集合。 */
    private readonly requiredExtensions;
    /** 仅完成边界校验、尚未解压载荷的 bufferView 元数据缓存。 */
    private readonly bufferViewMetaCache;
    /** 最终可读取的 bufferView 缓存，包含按需解压后的 meshopt 数据。 */
    private readonly bufferViewCache;
    /** 各 bufferView 的 meshopt 解压状态与回退字节可用标记。 */
    private readonly meshoptViewStates;
    /** 按 accessor 索引缓存的已校验布局（数组直索引，避免热路径 Map 查找）。 */
    private readonly layoutCache;
    /** 按 accessor 索引缓存的解码结果（数组直索引）。 */
    private readonly valueCache;
    /** 由本 reader 分配且当前缓存的数组 → accessor 索引；零拷贝视图不登记。 */
    private readonly ownedDecoded;
    /** 由外部压缩解码器临时注入的 accessor 数据。 */
    private readonly externalValues;
    /** 无 bufferView 的零初始化 accessor 允许的最大组件数量。 */
    private readonly maxZeroBackedComponents;
    /** 由外部压缩扩展提供数据的 accessor 索引集合。 */
    private readonly externalAccessorIndices;
    /** required Draco 下是否忽略外部 accessor 的 bufferView 与 byteOffset。 */
    private readonly ignoreBufferViewForExternal;
    /** 单个 meshopt bufferView 解压后的最大字节数。 */
    private readonly maxMeshoptDecodedBytes;
    /** 全部 meshopt bufferView 解压后的累计字节上限。 */
    private readonly maxTotalMeshoptDecodedBytes;
    /** 截至当前已成功解压的 meshopt 字节总数。 */
    private totalMeshoptDecodedBytes;
    /**
     * 创建 accessor 读取器并保存文档、缓冲区视图及资源限制。
     * @param doc 原始 glTF JSON 文档。
     * @param buffers 与文档 `buffers` 数组顺序对应的字节视图列表。
     * @param requiredExtensions 文档声明的必需扩展名称集合。
     * @param limits 解析 accessor 时采用的资源限制与外部数据配置。
     */
    constructor(doc: Record<string, any>, buffers: Uint8Array[], requiredExtensions?: Iterable<string>, limits?: AccessorReaderLimits);
    /**
     * 为当前 primitive 注入外部解码结果（KHR_draco_mesh_compression）。
     * 只影响随后的 readAccessor 调用，不写入永久缓存；传 undefined/空 Map 清除。
     * @param values 外部解码得到的 accessor 数据表；省略时清空当前注入数据。
     */
    setExternalAccessorValues(values?: Map<number, AccessorArray>): void;
    /**
     * 判断指定 accessor 当前是否由外部解码器（KHR_draco_mesh_compression）临时覆盖。
     * 调用方可据此决定能否信任归一化整数解码结果的有限性/非负性保证。
     * @param index accessor 在文档中的索引。
     */
    hasExternalAccessorValue(index: number): boolean;
    /**
     * 将本 reader 新分配并缓存的数组所有权移交给调用方（单实例网格输出直接接管）。
     * 零拷贝视图与外部解码结果不会被移交；移交后同 accessor 的下次读取会重新解码，
     * 因而不会让多个输出对象共享同一个可变数组。
     * @param value 先前由 readAccessor 返回的数组。
     * @returns 是否成功移交所有权。
     */
    takeOwnedAccessorValue(value: AccessorArray): boolean;
    /** 已实际解码的 EXT_meshopt_compression bufferView 索引（用于模型元数据）。 */
    getMeshoptDecodedBufferViewIndices(): number[];
    /** 校验全部 bufferView 与 accessor 定义（不分配解码缓冲）。 */
    validateAll(): void;
    /**
     * 返回 accessor 的已校验布局信息，并按索引缓存结果。
     * @param index accessor 在文档中的索引。
     */
    getLayout(index: number): AccessorLayout;
    /**
     * 校验并返回 bufferView 元数据，不实际解压 meshopt 载荷。
     * @param index bufferView 在文档中的索引。
     */
    private getBufferViewMeta;
    /**
     * 返回 bufferView 元数据；遇到无可用回退字节的 `EXT_meshopt_compression` 时按需解压并缓存。
     * @param index bufferView 在文档中的索引。
     */
    getBufferView(index: number): BufferViewInfo;
    /**
     * 解析并校验单个 bufferView 上的 `EXT_meshopt_compression` 扩展，并核对长度与步长声明。
     * @param raw 扩展的原始 JSON 值。
     * @param ctx 用于错误定位的 bufferView 上下文。
     * @param view 所属 bufferView 的原始 JSON 定义。
     */
    private parseMeshoptExtension;
    /**
     * 读取 bufferView 的原始字节切片。
     * 返回 `subarray` 视图；调用方需要独立副本时应自行复制。
     * @param index bufferView 在文档中的索引。
     */
    getBufferViewBytes(index: number): Uint8Array;
    /**
     * 将 accessor 解码为 TypedArray。结果会被缓存，调用方不应修改返回的数组。
     * @param index accessor 在文档中的索引。
     */
    readAccessor(index: number): AccessorArray;
    /**
     * 使用与组件类型匹配的 TypedArray 视图解码非矩阵 base 数据，避免逐组件 DataView 回调。
     * 覆盖紧打包与按 byteStride 交错的常见布局；列填充矩阵、非对齐视图和小端以外的宿主
     * 回退到通用 DataView 路径。归一化转换的数值与 `<componentType>` 规范逐项一致。
     * @param layout 已校验的 accessor 布局。
     * @param view 提供基础数据的 bufferView。
     * @param output 已按输出类型分配的数组。
     * @returns 是否已完成 base 数据解码（sparse 覆盖仍由调用方处理）。
     */
    private decodeBaseWithTypedArrays;
    /**
     * 将 accessor 读为数字数组，便于动画、权重等同时兼容浮点与整数 accessor。
     * @param index accessor 在文档中的索引。
     */
    readAccessorNumbers(index: number): ArrayLike<number>;
    /**
     * 校验 accessor 的 sparse 定义，并解析索引与值缓冲区的边界布局。
     * @param sparse 原始 sparse 对象。
     * @param ctx accessor 的错误定位上下文。
     * @param count accessor 声明的元素数量。
     * @param valueElementByteSize 每个稀疏值元素的字节大小（含矩阵列间填充）。
     * @param componentSize 单个组件的字节大小。
     */
    private validateSparse;
    /**
     * 创建按指定组件类型从 DataView 读取一个标量组件的函数。
     * @param view 封装当前 bufferView 字节的 DataView。
     * @param componentType glTF 组件类型常量。
     * @param ctx 用于错误信息的 accessor 上下文。
     */
    private makeComponentReader;
    /**
     * 创建按稀疏索引组件类型从 DataView 读取一个索引的函数。
     * @param view 封装当前 bufferView 字节的 DataView。
     * @param componentType 稀疏索引的组件类型常量。
     * @param ctx 用于错误信息的 accessor 上下文。
     */
    private makeSparseIndexReader;
    /**
     * 创建组件归一化函数，将整数值线性映射到 glTF 规定的浮点范围。
     * @param componentType glTF 组件类型常量。
     */
    private makeNormalizer;
}
/**
 * 将 ModelResourceData 规范为 `Uint8Array` 视图，用于 buffer 或 image 加载结果。
 * @param data 待转换的字符串、ArrayBuffer 或 ArrayBufferView 资源数据。
 */
export declare function resourceToUint8Array(data: string | ArrayBuffer | ArrayBufferView): Uint8Array;
export {};
