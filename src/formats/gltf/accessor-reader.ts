/**
 * glTF 2.0 accessor 解码器。
 *
 * 负责严格边界校验、交织（byteStride）、归一化整数、sparse 覆盖与矩阵列对齐，
 * 并尽量以 TypedArray 直接视图/线性循环完成 O(n) 读取。
 */
import { toUint8Array } from "../../utils/binary.js";
import {
    decodeMeshoptBuffer,
    validateMeshoptRequest,
    type MeshoptDecodeRequest
} from "./meshopt-decoder.js";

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

/** 单个组件类型的字节大小与数值类别。 */
interface ComponentInfo {
    /** 单个组件的字节大小。 */
    size: number;
    /** 组件的数值解释类别。 */
    kind: ComponentKind;
}

const COMPONENT_TYPES: { [componentType: number]: ComponentInfo } = {
    5120: { size: 1, kind: "int" },   // BYTE：8 位有符号整数
    5121: { size: 1, kind: "uint" },  // UNSIGNED_BYTE：8 位无符号整数
    5122: { size: 2, kind: "int" },   // SHORT：16 位有符号整数
    5123: { size: 2, kind: "uint" },  // UNSIGNED_SHORT：16 位无符号整数
    5124: { size: 4, kind: "int" },   // INT（非 glTF 核心类型，按 5120–5126 范围兼容读取）
    5125: { size: 4, kind: "uint" },  // UNSIGNED_INT：32 位无符号整数
    5126: { size: 4, kind: "float" }  // FLOAT：32 位浮点数
};

/** 单个 accessor 类型关键字对应的组件数量与矩阵维度。 */
interface TypeInfo {
    /** 每个元素包含的组件数量。 */
    components: number;
    /** 矩阵列数；非矩阵为 0。 */
    columns: number;
    /** 矩阵行数；非矩阵为 0。 */
    rows: number;
}

const ACCESSOR_TYPES: { [type: string]: TypeInfo } = {
    SCALAR: { components: 1, columns: 0, rows: 0 },
    VEC2: { components: 2, columns: 0, rows: 0 },
    VEC3: { components: 3, columns: 0, rows: 0 },
    VEC4: { components: 4, columns: 0, rows: 0 },
    MAT2: { components: 4, columns: 2, rows: 2 },
    MAT3: { components: 9, columns: 3, rows: 3 },
    MAT4: { components: 16, columns: 4, rows: 4 }
};

/** 单个 accessor 最多允许的组件数（64M 组件 → 最多约 256 MiB 输出）。 */
const MAX_ACCESSOR_COMPONENTS = 64 * 1024 * 1024;
/** 单个 accessor 的 count 上限，避免无 bufferView 的零填充 accessor 触发巨额分配。 */
const MAX_ACCESSOR_COUNT = MAX_ACCESSOR_COMPONENTS;

const SPARSE_INDEX_TYPES = new Set([5121, 5123, 5125]);
const HOST_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/**
 * 将交错存放的 FLOAT 组件按元素顺序拷贝到紧密输出数组。
 * @param src 从元素起点开始的 Float32Array 视图。
 * @param out 紧密排列的输出数组。
 * @param count 元素数量。
 * @param stride 相邻元素起点相距的组件数。
 * @param components 每个元素的组件数。
 */
function copyStridedFloat(
    src: Float32Array,
    out: Float32Array,
    count: number,
    stride: number,
    components: number
): void {
    let s = 0;
    let o = 0;
    if (components === 3) {
        for (let i = 0; i < count; i++, s += stride, o += 3) {
            out[o] = src[s];
            out[o + 1] = src[s + 1];
            out[o + 2] = src[s + 2];
        }
        return;
    }
    if (components === 4) {
        for (let i = 0; i < count; i++, s += stride, o += 4) {
            out[o] = src[s];
            out[o + 1] = src[s + 1];
            out[o + 2] = src[s + 2];
            out[o + 3] = src[s + 3];
        }
        return;
    }
    if (components === 2) {
        for (let i = 0; i < count; i++, s += stride, o += 2) {
            out[o] = src[s];
            out[o + 1] = src[s + 1];
        }
        return;
    }
    for (let i = 0; i < count; i++, s += stride, o += components) {
        for (let c = 0; c < components; c++) out[o + c] = src[s + c];
    }
}

/**
 * 将交错/紧打包的归一化 UNSIGNED_BYTE 转为 Float32（除以 255）。
 * @param src 源 Uint8Array 视图。
 * @param out 紧密排列的输出数组。
 * @param count 元素数量。
 * @param stride 相邻元素起点相距的组件数。
 * @param components 每个元素的组件数。
 */
function copyNormalizedUint8(
    src: Uint8Array,
    out: Float32Array,
    count: number,
    stride: number,
    components: number
): void {
    let s = 0;
    let o = 0;
    if (components === 4) {
        for (let i = 0; i < count; i++, s += stride, o += 4) {
            out[o] = src[s] / 255;
            out[o + 1] = src[s + 1] / 255;
            out[o + 2] = src[s + 2] / 255;
            out[o + 3] = src[s + 3] / 255;
        }
        return;
    }
    if (components === 3) {
        for (let i = 0; i < count; i++, s += stride, o += 3) {
            out[o] = src[s] / 255;
            out[o + 1] = src[s + 1] / 255;
            out[o + 2] = src[s + 2] / 255;
        }
        return;
    }
    for (let i = 0; i < count; i++, s += stride, o += components) {
        for (let c = 0; c < components; c++) out[o + c] = src[s + c] / 255;
    }
}

/**
 * 将交错/紧打包的归一化 SHORT 转为 Float32（下限钳制到 -1）。
 * @param src 源 Int16Array 视图。
 * @param out 紧密排列的输出数组。
 * @param count 元素数量。
 * @param stride 相邻元素起点相距的组件数。
 * @param components 每个元素的组件数。
 */
function copyNormalizedInt16(
    src: Int16Array,
    out: Float32Array,
    count: number,
    stride: number,
    components: number
): void {
    let s = 0;
    let o = 0;
    if (components === 3) {
        for (let i = 0; i < count; i++, s += stride, o += 3) {
            const r0 = src[s];
            const r1 = src[s + 1];
            const r2 = src[s + 2];
            out[o] = r0 === -32768 ? -1 : r0 / 32767;
            out[o + 1] = r1 === -32768 ? -1 : r1 / 32767;
            out[o + 2] = r2 === -32768 ? -1 : r2 / 32767;
        }
        return;
    }
    for (let i = 0; i < count; i++, s += stride, o += components) {
        for (let c = 0; c < components; c++) {
            const raw = src[s + c];
            out[o + c] = raw === -32768 ? -1 : raw / 32767;
        }
    }
}

/**
 * 将交错/紧打包的归一化 UNSIGNED_SHORT 转为 Float32（除以 65535）。
 * @param src 源 Uint16Array 视图。
 * @param out 紧密排列的输出数组。
 * @param count 元素数量。
 * @param stride 相邻元素起点相距的组件数。
 * @param components 每个元素的组件数。
 */
function copyNormalizedUint16(
    src: Uint16Array,
    out: Float32Array,
    count: number,
    stride: number,
    components: number
): void {
    let s = 0;
    let o = 0;
    if (components === 2) {
        for (let i = 0; i < count; i++, s += stride, o += 2) {
            out[o] = src[s] / 65535;
            out[o + 1] = src[s + 1] / 65535;
        }
        return;
    }
    for (let i = 0; i < count; i++, s += stride, o += components) {
        for (let c = 0; c < components; c++) out[o + c] = src[s + c] / 65535;
    }
}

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

/** 已解析并校验过的 `EXT_meshopt_compression` 参数。 */
interface ParsedMeshoptExtension {
    /** 压缩数据所在 buffer 的索引。 */
    bufferIndex: number;
    /** 压缩数据在该 buffer 内的起始字节偏移。 */
    byteOffset: number;
    /** 压缩数据的字节长度。 */
    byteLength: number;
    /** 解压后每个元素的字节跨距。 */
    byteStride: number;
    /** 解压后的元素数量。 */
    count: number;
    /** 传给 meshopt 解码器的请求参数。 */
    request: MeshoptDecodeRequest;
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
 * 将数值向上取整为 4 的倍数。
 * @param value 待对齐的数值。
 */
function align4(value: number): number {
    return (value + 3) & ~3;
}

/**
 * 判断值是否为非 `null`、非数组的对象记录。
 * @param value 待检查的运行时值。
 */
function isRecord(value: unknown): value is Record<string, any> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 判断值是否为安全范围内的整数。
 * @param value 待检查的运行时值。
 */
function isSafeInt(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value);
}

/**
 * 抛出带 `GLTFLoader accessor` 前缀的 accessor 校验错误。
 * @param message 面向调用方的错误原因。
 */
function error(message: string): never {
    throw new Error(`GLTFLoader accessor: ${message}`);
}

/**
 * 按 glTF 文档解码 accessor。
 * 所有 buffer 必须已按声明 byteLength 裁剪为 Uint8Array（小端）。
 */
export class GLTFAccessorReader {
    /** 原始 glTF JSON 文档。 */
    private readonly doc: Record<string, any>;
    /** 文档引用的各 buffer 字节视图，顺序与 `buffers` 数组一致。 */
    private readonly buffers: Uint8Array[];
    /** 文档声明的必需扩展名称集合。 */
    private readonly requiredExtensions: Set<string>;
    /** 仅完成边界校验、尚未解压载荷的 bufferView 元数据缓存。 */
    private readonly bufferViewMetaCache = new Map<number, BufferViewInfo>();
    /** 最终可读取的 bufferView 缓存，包含按需解压后的 meshopt 数据。 */
    private readonly bufferViewCache = new Map<number, BufferViewInfo>();
    /** 各 bufferView 的 meshopt 解压状态与回退字节可用标记。 */
    private readonly meshoptViewStates = new Map<number, {
        /** 已解析的 meshopt 扩展参数。 */
        meshopt: ParsedMeshoptExtension;
        /** meshopt 扩展非必需且视图存在有效回退字节时为真。 */
        hasFallbackBytes: boolean;
    }>();
    /** 按 accessor 索引缓存的已校验布局（数组直索引，避免热路径 Map 查找）。 */
    private readonly layoutCache: Array<AccessorLayout | undefined> = [];
    /** 按 accessor 索引缓存的解码结果（数组直索引）。 */
    private readonly valueCache: Array<AccessorArray | undefined> = [];
    /** 由本 reader 分配且当前缓存的数组 → accessor 索引；零拷贝视图不登记。 */
    private readonly ownedDecoded = new WeakMap<object, number>();
    /** 由外部压缩解码器临时注入的 accessor 数据。 */
    private readonly externalValues = new Map<number, AccessorArray>();

    /** 无 bufferView 的零初始化 accessor 允许的最大组件数量。 */
    private readonly maxZeroBackedComponents: number;
    /** 由外部压缩扩展提供数据的 accessor 索引集合。 */
    private readonly externalAccessorIndices: Set<number>;
    /** required Draco 下是否忽略外部 accessor 的 bufferView 与 byteOffset。 */
    private readonly ignoreBufferViewForExternal: boolean;
    /** 单个 meshopt bufferView 解压后的最大字节数。 */
    private readonly maxMeshoptDecodedBytes: number;
    /** 全部 meshopt bufferView 解压后的累计字节上限。 */
    private readonly maxTotalMeshoptDecodedBytes: number;
    /** 截至当前已成功解压的 meshopt 字节总数。 */
    private totalMeshoptDecodedBytes = 0;

    /**
     * 创建 accessor 读取器并保存文档、缓冲区视图及资源限制。
     * @param doc 原始 glTF JSON 文档。
     * @param buffers 与文档 `buffers` 数组顺序对应的字节视图列表。
     * @param requiredExtensions 文档声明的必需扩展名称集合。
     * @param limits 解析 accessor 时采用的资源限制与外部数据配置。
     */
    constructor(doc: Record<string, any>, buffers: Uint8Array[], requiredExtensions?: Iterable<string>, limits: AccessorReaderLimits = {}) {
        this.doc = doc;
        this.buffers = buffers;
        this.requiredExtensions = new Set(requiredExtensions ?? []);
        this.maxZeroBackedComponents = limits.maxZeroBackedComponents ?? 512 * 1024;
        this.externalAccessorIndices = new Set(limits.externalAccessorIndices ?? []);
        this.ignoreBufferViewForExternal = limits.ignoreBufferViewForExternal === true;
        this.maxMeshoptDecodedBytes = limits.maxMeshoptDecodedBytes ?? 256 * 1024 * 1024;
        this.maxTotalMeshoptDecodedBytes = limits.maxTotalMeshoptDecodedBytes ?? 512 * 1024 * 1024;
    }

    /**
     * 为当前 primitive 注入外部解码结果（KHR_draco_mesh_compression）。
     * 只影响随后的 readAccessor 调用，不写入永久缓存；传 undefined/空 Map 清除。
     * @param values 外部解码得到的 accessor 数据表；省略时清空当前注入数据。
     */
    public setExternalAccessorValues(values?: Map<number, AccessorArray>): void {
        this.externalValues.clear();
        if (!values) return;
        for (const [index, data] of values) {
            const layout = this.getLayout(index);
            if (!data || data.length !== layout.totalComponents) {
                error(`外部解码 accessor[${index}] 长度 ${data ? data.length : 0} 与期望组件数 ${layout.totalComponents} 不一致`);
            }
            this.externalValues.set(index, data);
        }
    }

    /**
     * 判断指定 accessor 当前是否由外部解码器（KHR_draco_mesh_compression）临时覆盖。
     * 调用方可据此决定能否信任归一化整数解码结果的有限性/非负性保证。
     * @param index accessor 在文档中的索引。
     */
    public hasExternalAccessorValue(index: number): boolean {
        return this.externalValues.has(index);
    }

    /**
     * 将本 reader 新分配并缓存的数组所有权移交给调用方（单实例网格输出直接接管）。
     * 零拷贝视图与外部解码结果不会被移交；移交后同 accessor 的下次读取会重新解码，
     * 因而不会让多个输出对象共享同一个可变数组。
     * @param value 先前由 readAccessor 返回的数组。
     * @returns 是否成功移交所有权。
     */
    public takeOwnedAccessorValue(value: AccessorArray): boolean {
        const index = this.ownedDecoded.get(value);
        if (index === undefined) return false;
        this.ownedDecoded.delete(value);
        if (this.valueCache[index] === value) this.valueCache[index] = undefined;
        return true;
    }

    /** 已实际解码的 EXT_meshopt_compression bufferView 索引（用于模型元数据）。 */
    public getMeshoptDecodedBufferViewIndices(): number[] {
        const indices: number[] = [];
        for (const [index, info] of this.bufferViewCache) {
            if (info.meshoptDecoded) indices.push(index);
        }
        indices.sort((a, b) => a - b);
        return indices;
    }

    /** 校验全部 bufferView 与 accessor 定义（不分配解码缓冲）。 */
    public validateAll(): void {
        const views = this.doc.bufferViews;
        if (Array.isArray(views)) {
            for (let i = 0; i < views.length; i++) this.getBufferViewMeta(i);
        }
        const accessors = this.doc.accessors;
        if (Array.isArray(accessors)) {
            for (let i = 0; i < accessors.length; i++) this.getLayout(i);
        }
    }

    /**
     * 返回 accessor 的已校验布局信息，并按索引缓存结果。
     * @param index accessor 在文档中的索引。
     */
    public getLayout(index: number): AccessorLayout {
        if (!isSafeInt(index) || index < 0) {
            error(`accessor 索引非法: ${String(index)}`);
        }
        const cached = this.layoutCache[index];
        if (cached) return cached;
        const accessors = this.doc.accessors;
        if (!Array.isArray(accessors) || index >= accessors.length) {
            error(`accessor[${index}] 索引越界（共 ${Array.isArray(accessors) ? accessors.length : 0} 个）`);
        }
        const def = accessors[index];
        const ctx = `accessor[${index}]`;
        if (!isRecord(def)) error(`${ctx} 必须是对象`);

        const componentType = def.componentType;
        const componentInfo = COMPONENT_TYPES[componentType as number];
        if (!componentInfo || !isSafeInt(componentType)) {
            error(`${ctx}.componentType 非法: ${String(componentType)}（支持 5120–5126）`);
        }
        const type = def.type;
        if (typeof type !== "string" || !ACCESSOR_TYPES[type]) {
            error(`${ctx}.type 非法: ${String(type)}（支持 SCALAR/VEC2/VEC3/VEC4/MAT2/MAT3/MAT4）`);
        }
        const typeInfo = ACCESSOR_TYPES[type];

        const count = def.count;
        if (!isSafeInt(count) || count < 1) {
            error(`${ctx}.count 必须为正整数，实际 ${String(count)}`);
        }
        if (count > MAX_ACCESSOR_COUNT) {
            error(`${ctx}.count=${count} 过大，超过安全上限 ${MAX_ACCESSOR_COUNT}（拒绝不合理分配）`);
        }
        const totalComponents = count * typeInfo.components;
        if (!Number.isSafeInteger(totalComponents) || totalComponents > MAX_ACCESSOR_COMPONENTS) {
            error(`${ctx} 组件总数 ${totalComponents} 过大（上限 ${MAX_ACCESSOR_COMPONENTS}）`);
        }

        if (def.normalized !== undefined && typeof def.normalized !== "boolean") {
            error(`${ctx}.normalized 必须是 boolean`);
        }
        const normalized = def.normalized === true;

        const ignoreExternalView = this.ignoreBufferViewForExternal && this.externalAccessorIndices.has(index);
        const byteOffset = ignoreExternalView || def.byteOffset === undefined ? 0 : def.byteOffset;
        if (!isSafeInt(byteOffset) || byteOffset < 0) {
            error(`${ctx}.byteOffset 必须是非负整数，实际 ${String(byteOffset)}`);
        }
        if (byteOffset % componentInfo.size !== 0) {
            error(`${ctx}.byteOffset=${byteOffset} 未按组件大小 ${componentInfo.size} 对齐`);
        }

        const components = typeInfo.components;
        const columnByteSize = typeInfo.columns > 0
            ? align4(typeInfo.rows * componentInfo.size)
            : components * componentInfo.size;
        const elementByteSize = typeInfo.columns > 0
            ? typeInfo.columns * columnByteSize
            : components * componentInfo.size;

        let bufferView: BufferViewInfo | undefined;
        let stride = elementByteSize;
        let absoluteOffset: number | undefined;
        if (!ignoreExternalView && def.bufferView !== undefined) {
            if (!isSafeInt(def.bufferView) || def.bufferView < 0) {
                error(`${ctx}.bufferView 非法: ${String(def.bufferView)}`);
            }
            bufferView = this.getBufferViewMeta(def.bufferView);
            if ((bufferView.byteOffset + byteOffset) % componentInfo.size !== 0) {
                error(`${ctx} 的 bufferView.byteOffset + byteOffset 未按组件大小 ${componentInfo.size} 对齐`);
            }
            const declaredStride = bufferView.byteStride;
            if (declaredStride !== undefined) {
                if (declaredStride % componentInfo.size !== 0) {
                    error(`${ctx} 的 bufferView[${bufferView.index}].byteStride=${declaredStride} 未按组件大小 ${componentInfo.size} 对齐`);
                }
                if (declaredStride < elementByteSize) {
                    error(`${ctx} 的 byteStride=${declaredStride} 小于元素大小 ${elementByteSize}`);
                }
                stride = declaredStride;
            }
            absoluteOffset = bufferView.byteOffset + byteOffset;
            // (count - 1) * stride + elementByteSize 必须完整落入 bufferView。
            const requiredEnd = byteOffset + (count - 1) * stride + elementByteSize;
            if (!Number.isSafeInteger(requiredEnd) || requiredEnd > bufferView.byteLength) {
                error(`${ctx} 数据越界：需要到 ${requiredEnd} 字节，但 bufferView[${bufferView.index}] 仅 ${bufferView.byteLength} 字节（count=${count}, stride=${stride}, element=${elementByteSize}）`);
            }
        }
        if (def.bufferView === undefined && !this.externalAccessorIndices.has(index)) {
            // 无 bufferView 的 accessor 由零填充产生；若缺少模型级上下文，极小输入即可放大成巨额分配。
            if (totalComponents > this.maxZeroBackedComponents) {
                error(`${ctx} 无 bufferView（零初始化）且组件总数 ${totalComponents} 超过上限 ${this.maxZeroBackedComponents}（可通过 options.maxZeroBackedAccessorComponents 调整）`);
            }
        }

        let sparse: AccessorLayout["sparse"];
        if (def.sparse !== undefined) {
            sparse = this.validateSparse(def.sparse, ctx, count, elementByteSize, componentInfo.size);
        }

        const layout: AccessorLayout = {
            index,
            type,
            componentType,
            componentSize: componentInfo.size,
            componentKind: componentInfo.kind,
            normalized,
            count,
            components,
            columns: typeInfo.columns,
            rows: typeInfo.rows,
            columnByteSize,
            elementByteSize,
            stride,
            bufferView: bufferView?.index,
            byteOffset,
            absoluteOffset,
            totalComponents,
            sparse
        };
        this.layoutCache[index] = layout;
        return layout;
    }

    /**
     * 校验并返回 bufferView 元数据，不实际解压 meshopt 载荷。
     * @param index bufferView 在文档中的索引。
     */
    private getBufferViewMeta(index: number): BufferViewInfo {
        if (!isSafeInt(index) || index < 0) error(`bufferView 索引非法: ${String(index)}`);
        const cached = this.bufferViewMetaCache.get(index);
        if (cached) return cached;
        const views = this.doc.bufferViews;
        if (!Array.isArray(views) || index >= views.length) {
            error(`bufferView[${index}] 索引越界（共 ${Array.isArray(views) ? views.length : 0} 个）`);
        }
        const def = views[index];
        const ctx = `bufferView[${index}]`;
        if (!isRecord(def)) error(`${ctx} 必须是对象`);

        const meshoptRaw = isRecord(def.extensions) ? def.extensions.EXT_meshopt_compression : undefined;
        const meshopt = meshoptRaw === undefined ? undefined : this.parseMeshoptExtension(meshoptRaw, ctx, def);
        if (meshopt) {
            const compressedBytes = this.buffers[meshopt.bufferIndex];
            if (!compressedBytes) {
                error(`${ctx} EXT_meshopt_compression 引用的 buffer[${meshopt.bufferIndex}] 不存在`);
            }
            if (meshopt.byteOffset + meshopt.byteLength > compressedBytes.byteLength) {
                error(`${ctx} EXT_meshopt_compression 压缩数据越界：[${meshopt.byteOffset}, ${meshopt.byteOffset + meshopt.byteLength}) 超出 buffer[${meshopt.bufferIndex}] 长度 ${compressedBytes.byteLength}`);
            }
            const parentOffset = def.byteOffset === undefined ? 0 : def.byteOffset;
            const parentBufferIndex = def.buffer;
            const parentBytes = isSafeInt(parentBufferIndex) && parentBufferIndex >= 0
                ? this.buffers[parentBufferIndex]
                : undefined;
            const hasFallbackBytes = !this.requiredExtensions.has("EXT_meshopt_compression") &&
                isSafeInt(def.byteLength) && def.byteLength > 0 &&
                parentBytes !== undefined &&
                isSafeInt(parentOffset) && parentOffset >= 0 &&
                parentOffset + def.byteLength <= parentBytes.byteLength;

            if (!hasFallbackBytes) {
                const decodedLength = meshopt.count * meshopt.byteStride;
                if (decodedLength > this.maxMeshoptDecodedBytes) {
                    error(`${ctx} EXT_meshopt_compression 解压后 ${decodedLength} 字节超过单 bufferView 上限 ${this.maxMeshoptDecodedBytes}（可通过 options.maxMeshoptDecodedBytes 调整）`);
                }
                this.meshoptViewStates.set(index, { meshopt, hasFallbackBytes: false });
                const meta: BufferViewInfo = {
                    index,
                    bufferIndex: meshopt.bufferIndex,
                    bytes: new Uint8Array(0),
                    byteOffset: 0,
                    byteLength: decodedLength,
                    byteStride: meshopt.byteStride,
                    hasMeshoptExtension: true,
                    meshoptDecoded: false
                };
                this.bufferViewMetaCache.set(index, meta);
                return meta;
            }
            this.meshoptViewStates.set(index, { meshopt, hasFallbackBytes: true });
        }

        const bufferIndex = def.buffer;
        if (!isSafeInt(bufferIndex) || bufferIndex < 0) {
            error(`${ctx}.buffer 非法: ${String(bufferIndex)}`);
        }
        const bytes = this.buffers[bufferIndex];
        if (!bytes) {
            error(`${ctx}.buffer=${bufferIndex} 不存在（共 ${this.buffers.length} 个 buffer）`);
        }
        const byteOffset = def.byteOffset === undefined ? 0 : def.byteOffset;
        const byteLength = def.byteLength;
        if (!isSafeInt(byteOffset) || byteOffset < 0) {
            error(`${ctx}.byteOffset 必须是非负整数，实际 ${String(byteOffset)}`);
        }
        if (!isSafeInt(byteLength) || byteLength < 1) {
            error(`${ctx}.byteLength 必须是正整数，实际 ${String(byteLength)}`);
        }
        if (byteOffset + byteLength > bytes.byteLength) {
            error(`${ctx} 越界：[${byteOffset}, ${byteOffset + byteLength}) 超出 buffer[${bufferIndex}] 长度 ${bytes.byteLength}`);
        }
        let byteStride: number | undefined;
        if (def.byteStride !== undefined) {
            const stride = def.byteStride;
            if (!isSafeInt(stride) || stride < 4 || stride > 252 || stride % 4 !== 0) {
                error(`${ctx}.byteStride 非法: ${String(stride)}（必须是 4..252 的 4 的倍数）`);
            }
            byteStride = stride;
        } else if (meshopt) {
            byteStride = meshopt.byteStride;
        }

        const info: BufferViewInfo = {
            index,
            bufferIndex,
            bytes,
            byteOffset,
            byteLength,
            byteStride,
            hasMeshoptExtension: meshoptRaw !== undefined
        };
        this.bufferViewMetaCache.set(index, info);
        return info;
    }

    /**
     * 返回 bufferView 元数据；遇到无可用回退字节的 `EXT_meshopt_compression` 时按需解压并缓存。
     * @param index bufferView 在文档中的索引。
     */
    public getBufferView(index: number): BufferViewInfo {
        const cached = this.bufferViewCache.get(index);
        if (cached) return cached;
        const meta = this.getBufferViewMeta(index);
        const state = this.meshoptViewStates.get(index);
        if (!state || state.hasFallbackBytes) {
            this.bufferViewCache.set(index, meta);
            return meta;
        }
        const { meshopt } = state;
        const ctx = `bufferView[${index}]`;
        const compressedBytes = this.buffers[meshopt.bufferIndex];
        const decodedLength = meshopt.count * meshopt.byteStride;
        if (this.totalMeshoptDecodedBytes + decodedLength > this.maxTotalMeshoptDecodedBytes) {
            error(`${ctx} EXT_meshopt_compression 解压累计 ${this.totalMeshoptDecodedBytes + decodedLength} 字节超过模型上限 ${this.maxTotalMeshoptDecodedBytes}（可通过 options.maxTotalMeshoptDecodedBytes 调整）`);
        }
        let decoded: Uint8Array;
        try {
            decoded = decodeMeshoptBuffer(
                compressedBytes.subarray(meshopt.byteOffset, meshopt.byteOffset + meshopt.byteLength),
                meshopt.request
            );
        } catch (decodeError) {
            throw new Error(
                `GLTFLoader accessor: ${ctx} EXT_meshopt_compression 解码失败: ${decodeError instanceof Error ? decodeError.message : String(decodeError)}`,
                { cause: decodeError }
            );
        }
        if (decoded.byteLength !== decodedLength) {
            error(`${ctx} EXT_meshopt_compression 解压长度 ${decoded.byteLength} 与期望 ${decodedLength} 不一致`);
        }
        this.totalMeshoptDecodedBytes += decodedLength;
        const info: BufferViewInfo = {
            ...meta,
            bytes: decoded,
            byteOffset: 0,
            byteLength: decoded.byteLength,
            byteStride: meshopt.byteStride,
            hasMeshoptExtension: true,
            meshoptDecoded: true
        };
        this.bufferViewCache.set(index, info);
        return info;
    }

    /**
     * 解析并校验单个 bufferView 上的 `EXT_meshopt_compression` 扩展，并核对长度与步长声明。
     * @param raw 扩展的原始 JSON 值。
     * @param ctx 用于错误定位的 bufferView 上下文。
     * @param view 所属 bufferView 的原始 JSON 定义。
     */
    private parseMeshoptExtension(
        raw: unknown,
        ctx: string,
        view: Record<string, any>
    ): ParsedMeshoptExtension {
        if (!isRecord(raw)) error(`${ctx}.extensions.EXT_meshopt_compression 必须是对象`);
        const extCtx = `${ctx}.extensions.EXT_meshopt_compression`;
        if (view.byteOffset !== undefined && (!isSafeInt(view.byteOffset) || view.byteOffset < 0)) {
            error(`${ctx}.byteOffset 必须是非负整数，实际 ${String(view.byteOffset)}`);
        }
        const bufferIndex = raw.buffer;
        if (!isSafeInt(bufferIndex) || bufferIndex < 0) {
            error(`${extCtx}.buffer 必须是非负整数，实际 ${String(raw.buffer)}`);
        }
        const byteOffset = raw.byteOffset === undefined ? 0 : raw.byteOffset;
        if (!isSafeInt(byteOffset) || byteOffset < 0) {
            error(`${extCtx}.byteOffset 必须是非负整数，实际 ${String(raw.byteOffset)}`);
        }
        const byteLength = raw.byteLength;
        if (!isSafeInt(byteLength) || byteLength < 1) {
            error(`${extCtx}.byteLength 必须是正整数，实际 ${String(raw.byteLength)}`);
        }
        const byteStride = raw.byteStride;
        const count = raw.count;
        const mode = raw.mode;
        if (typeof mode !== "string") error(`${extCtx}.mode 必须是字符串`);
        const filter = raw.filter === undefined ? "NONE" : raw.filter;
        if (typeof filter !== "string") error(`${extCtx}.filter 必须是字符串`);
        const request: MeshoptDecodeRequest = {
            mode,
            count: count as number,
            byteStride: byteStride as number,
            filter
        };
        try {
            validateMeshoptRequest(request);
        } catch (validationError) {
            error(`${extCtx}: ${validationError instanceof Error ? validationError.message.replace(/^GLTFLoader meshopt: /, "") : String(validationError)}`);
        }
        if (!isSafeInt(count) || !isSafeInt(byteStride)) {
            error(`${extCtx}.count/byteStride 必须是整数`);
        }
        const expectedLength = (count as number) * (byteStride as number);
        if (!Number.isSafeInteger(expectedLength)) error(`${extCtx} 解压长度溢出`);
        if (view.byteLength !== expectedLength) {
            error(`${ctx}.byteLength=${String(view.byteLength)} 与 EXT_meshopt_compression 解压长度 count*byteStride=${expectedLength} 不一致`);
        }
        if (view.byteStride !== undefined && view.byteStride !== byteStride) {
            error(`${ctx}.byteStride=${String(view.byteStride)} 与 ${extCtx}.byteStride=${String(byteStride)} 不一致`);
        }
        return {
            bufferIndex,
            byteOffset,
            byteLength,
            byteStride: byteStride as number,
            count: count as number,
            request
        };
    }

    /**
     * 读取 bufferView 的原始字节切片。
     * 返回 `subarray` 视图；调用方需要独立副本时应自行复制。
     * @param index bufferView 在文档中的索引。
     */
    public getBufferViewBytes(index: number): Uint8Array {
        const view = this.getBufferView(index);
        return view.bytes.subarray(view.byteOffset, view.byteOffset + view.byteLength);
    }

    /**
     * 将 accessor 解码为 TypedArray。结果会被缓存，调用方不应修改返回的数组。
     * @param index accessor 在文档中的索引。
     */
    public readAccessor(index: number): AccessorArray {
        const external = this.externalValues.get(index);
        if (external) return external;
        const cached = this.valueCache[index];
        if (cached) return cached;
        const layout = this.getLayout(index);
        const view = layout.bufferView !== undefined ? this.getBufferView(layout.bufferView) : undefined;
        const normalized = layout.normalized;
        const componentType = layout.componentType;

        // 快速路径：未归一化的 4 字节组件（FLOAT/UNSIGNED_INT/INT）、紧打包且 4 字节对齐
        // → 直接建立与输出类型一致的 TypedArray 视图（零拷贝）。
        const directView = componentType === 5126 || componentType === 5125 || componentType === 5124;
        if (HOST_LITTLE_ENDIAN && directView && !normalized && !layout.sparse && view && layout.absoluteOffset !== undefined) {
            const byteStride = view.byteStride;
            if ((byteStride === undefined || byteStride === layout.elementByteSize) &&
                layout.elementByteSize === layout.components * 4 &&
                (view.bytes.byteOffset + layout.absoluteOffset) % 4 === 0) {
                const buffer = view.bytes.buffer;
                const byteOffset = view.bytes.byteOffset + layout.absoluteOffset;
                const direct: AccessorArray = componentType === 5126
                    ? new Float32Array(buffer, byteOffset, layout.totalComponents)
                    : componentType === 5125
                        ? new Uint32Array(buffer, byteOffset, layout.totalComponents)
                        : new Int32Array(buffer, byteOffset, layout.totalComponents);
                this.valueCache[index] = direct;
                return direct;
            }
        }

        const output: AccessorArray = normalized || layout.componentKind === "float"
            ? new Float32Array(layout.totalComponents)
            : layout.componentKind === "uint"
                ? new Uint32Array(layout.totalComponents)
                : new Int32Array(layout.totalComponents);

        const ctx = `accessor[${index}]`;
        const baseDecoded = view && layout.absoluteOffset !== undefined
            ? this.decodeBaseWithTypedArrays(layout, view, output)
            : false;
        if (!baseDecoded && view && layout.absoluteOffset !== undefined) {
            const dataView = new DataView(view.bytes.buffer, view.bytes.byteOffset, view.bytes.byteLength);
            const readRaw = this.makeComponentReader(dataView, componentType, ctx);
            const convert = normalized ? this.makeNormalizer(componentType) : null;
            const count = layout.count;
            const absoluteOffset = layout.absoluteOffset;
            const stride = layout.stride;

            if (layout.columns > 0) {
                const rows = layout.rows;
                const columns = layout.columns;
                const columnByteSize = layout.columnByteSize;
                const componentSize = layout.componentSize;
                for (let i = 0; i < count; i++) {
                    const elementBase = absoluteOffset + i * stride;
                    const outBase = i * layout.components;
                    for (let col = 0; col < columns; col++) {
                        const columnBase = elementBase + col * columnByteSize;
                        const outColumn = outBase + col * rows;
                        for (let row = 0; row < rows; row++) {
                            const raw = readRaw(columnBase + row * componentSize);
                            output[outColumn + row] = convert ? convert(raw) : raw;
                        }
                    }
                }
            } else {
                const components = layout.components;
                const componentSize = layout.componentSize;
                for (let i = 0; i < count; i++) {
                    const elementBase = absoluteOffset + i * stride;
                    const outBase = i * components;
                    for (let c = 0; c < components; c++) {
                        const raw = readRaw(elementBase + c * componentSize);
                        output[outBase + c] = convert ? convert(raw) : raw;
                    }
                }
            }
        }

        if (layout.sparse) {
            const sparse = layout.sparse;
            const idxView = this.getBufferView(sparse.indexBufferView);
            const valView = this.getBufferView(sparse.valuesBufferView);
            const idxDv = new DataView(idxView.bytes.buffer, idxView.bytes.byteOffset, idxView.bytes.byteLength);
            const valDv = new DataView(valView.bytes.buffer, valView.bytes.byteOffset, valView.bytes.byteLength);
            const readIndex = this.makeSparseIndexReader(idxDv, sparse.indexComponentType, ctx);
            const idxBase = idxView.byteOffset + sparse.indexByteOffset;
            const valBase = valView.byteOffset + sparse.valuesByteOffset;
            const readRaw = this.makeComponentReader(valDv, componentType, ctx);
            const convert = normalized ? this.makeNormalizer(componentType) : null;
            const elementByteSize = layout.elementByteSize;
            const componentSize = layout.componentSize;

            for (let s = 0; s < sparse.count; s++) {
                const targetIndex = readIndex(idxBase + s * sparse.indexByteSize);
                if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= layout.count) {
                    error(`${ctx}.sparse.indices[${s}]=${targetIndex} 越界（accessor.count=${layout.count}）`);
                }
                const elementBase = valBase + s * elementByteSize;
                const outBase = targetIndex * layout.components;
                if (layout.columns > 0) {
                    for (let col = 0; col < layout.columns; col++) {
                        const columnBase = elementBase + col * layout.columnByteSize;
                        const outColumn = outBase + col * layout.rows;
                        for (let row = 0; row < layout.rows; row++) {
                            const raw = readRaw(columnBase + row * componentSize);
                            output[outColumn + row] = convert ? convert(raw) : raw;
                        }
                    }
                } else {
                    for (let c = 0; c < layout.components; c++) {
                        const raw = readRaw(elementBase + c * componentSize);
                        output[outBase + c] = convert ? convert(raw) : raw;
                    }
                }
            }
        }

        this.ownedDecoded.set(output, index);
        this.valueCache[index] = output;
        return output;
    }

    /**
     * 使用与组件类型匹配的 TypedArray 视图解码非矩阵 base 数据，避免逐组件 DataView 回调。
     * 覆盖紧打包与按 byteStride 交错的常见布局；列填充矩阵、非对齐视图和小端以外的宿主
     * 回退到通用 DataView 路径。归一化转换的数值与 `<componentType>` 规范逐项一致。
     * @param layout 已校验的 accessor 布局。
     * @param view 提供基础数据的 bufferView。
     * @param output 已按输出类型分配的数组。
     * @returns 是否已完成 base 数据解码（sparse 覆盖仍由调用方处理）。
     */
    private decodeBaseWithTypedArrays(
        layout: AccessorLayout,
        view: BufferViewInfo,
        output: AccessorArray
    ): boolean {
        const absoluteOffset = layout.absoluteOffset;
        const componentSize = layout.componentSize;
        const componentType = layout.componentType;
        if (!HOST_LITTLE_ENDIAN ||
            absoluteOffset === undefined ||
            layout.columns !== 0 ||
            layout.stride % componentSize !== 0) {
            return false;
        }
        const baseByteOffset = view.bytes.byteOffset + absoluteOffset;
        if (baseByteOffset % componentSize !== 0) return false;
        const stride = layout.stride / componentSize;
        const components = layout.components;
        const count = layout.count;
        const span = (count - 1) * stride + components;
        // base 数据必须完整落在 bufferView 内（getLayout 已校验，这里同时保证 TypedArray 视图不越界）。
        if (absoluteOffset + span * componentSize > view.byteOffset + view.byteLength) return false;
        const buffer = view.bytes.buffer;
        const tight = stride === components;
        const normalized = layout.normalized;

        switch (componentType) {
            case 5126: {
                const src = new Float32Array(buffer, baseByteOffset, span);
                const out = output as Float32Array;
                if (tight) {
                    out.set(src);
                } else {
                    copyStridedFloat(src, out, count, stride, components);
                }
                return true;
            }
            case 5120: {
                const src = new Int8Array(buffer, baseByteOffset, span);
                if (normalized) {
                    const out = output as Float32Array;
                    let s = 0;
                    let o = 0;
                    for (let i = 0; i < count; i++, s += stride, o += components) {
                        for (let c = 0; c < components; c++) {
                            const raw = src[s + c];
                            out[o + c] = raw === -128 ? -1 : raw / 127;
                        }
                    }
                } else if (tight) {
                    (output as Int32Array).set(src);
                } else {
                    const out = output as Int32Array;
                    let s = 0;
                    let o = 0;
                    for (let i = 0; i < count; i++, s += stride, o += components) {
                        for (let c = 0; c < components; c++) out[o + c] = src[s + c];
                    }
                }
                return true;
            }
            case 5121: {
                const src = new Uint8Array(buffer, baseByteOffset, span);
                if (normalized) {
                    copyNormalizedUint8(src, output as Float32Array, count, stride, components);
                } else if (tight) {
                    (output as Uint32Array).set(src);
                } else {
                    const out = output as Uint32Array;
                    let s = 0;
                    let o = 0;
                    for (let i = 0; i < count; i++, s += stride, o += components) {
                        for (let c = 0; c < components; c++) out[o + c] = src[s + c];
                    }
                }
                return true;
            }
            case 5122: {
                const src = new Int16Array(buffer, baseByteOffset, span);
                if (normalized) {
                    copyNormalizedInt16(src, output as Float32Array, count, stride, components);
                } else if (tight) {
                    (output as Int32Array).set(src);
                } else {
                    const out = output as Int32Array;
                    let s = 0;
                    let o = 0;
                    for (let i = 0; i < count; i++, s += stride, o += components) {
                        for (let c = 0; c < components; c++) out[o + c] = src[s + c];
                    }
                }
                return true;
            }
            case 5123: {
                const src = new Uint16Array(buffer, baseByteOffset, span);
                if (normalized) {
                    copyNormalizedUint16(src, output as Float32Array, count, stride, components);
                } else if (tight) {
                    (output as Uint32Array).set(src);
                } else {
                    const out = output as Uint32Array;
                    let s = 0;
                    let o = 0;
                    for (let i = 0; i < count; i++, s += stride, o += components) {
                        for (let c = 0; c < components; c++) out[o + c] = src[s + c];
                    }
                }
                return true;
            }
            case 5124: {
                const src = new Int32Array(buffer, baseByteOffset, span);
                if (normalized) {
                    const out = output as Float32Array;
                    let s = 0;
                    let o = 0;
                    for (let i = 0; i < count; i++, s += stride, o += components) {
                        for (let c = 0; c < components; c++) {
                            const raw = src[s + c];
                            out[o + c] = raw === -2147483648 ? -1 : raw / 2147483647;
                        }
                    }
                } else if (tight) {
                    (output as Int32Array).set(src);
                } else {
                    const out = output as Int32Array;
                    let s = 0;
                    let o = 0;
                    for (let i = 0; i < count; i++, s += stride, o += components) {
                        for (let c = 0; c < components; c++) out[o + c] = src[s + c];
                    }
                }
                return true;
            }
            case 5125: {
                const src = new Uint32Array(buffer, baseByteOffset, span);
                if (normalized) {
                    const out = output as Float32Array;
                    let s = 0;
                    let o = 0;
                    for (let i = 0; i < count; i++, s += stride, o += components) {
                        for (let c = 0; c < components; c++) out[o + c] = src[s + c] / 4294967295;
                    }
                } else if (tight) {
                    (output as Uint32Array).set(src);
                } else {
                    const out = output as Uint32Array;
                    let s = 0;
                    let o = 0;
                    for (let i = 0; i < count; i++, s += stride, o += components) {
                        for (let c = 0; c < components; c++) out[o + c] = src[s + c];
                    }
                }
                return true;
            }
            default:
                return false;
        }
    }

    /**
     * 将 accessor 读为数字数组，便于动画、权重等同时兼容浮点与整数 accessor。
     * @param index accessor 在文档中的索引。
     */
    public readAccessorNumbers(index: number): ArrayLike<number> {
        return this.readAccessor(index);
    }

    /**
     * 校验 accessor 的 sparse 定义，并解析索引与值缓冲区的边界布局。
     * @param sparse 原始 sparse 对象。
     * @param ctx accessor 的错误定位上下文。
     * @param count accessor 声明的元素数量。
     * @param valueElementByteSize 每个稀疏值元素的字节大小（含矩阵列间填充）。
     * @param componentSize 单个组件的字节大小。
     */
    private validateSparse(
        sparse: unknown,
        ctx: string,
        count: number,
        valueElementByteSize: number,
        componentSize: number
    ): AccessorLayout["sparse"] {
        if (!isRecord(sparse)) error(`${ctx}.sparse 必须是对象`);
        const sparseCount = sparse.count;
        if (!isSafeInt(sparseCount) || sparseCount < 1) {
            error(`${ctx}.sparse.count 必须为正整数，实际 ${String(sparseCount)}`);
        }
        if (sparseCount > count) {
            error(`${ctx}.sparse.count=${sparseCount} 超过 accessor.count=${count}`);
        }
        const indices = sparse.indices;
        const values = sparse.values;
        if (!isRecord(indices)) error(`${ctx}.sparse.indices 必须是对象`);
        if (!isRecord(values)) error(`${ctx}.sparse.values 必须是对象`);

        const indexBufferView = indices.bufferView;
        if (!isSafeInt(indexBufferView) || indexBufferView < 0) {
            error(`${ctx}.sparse.indices.bufferView 非法: ${String(indexBufferView)}`);
        }
        const indexComponentType = indices.componentType;
        if (!SPARSE_INDEX_TYPES.has(indexComponentType as number)) {
            error(`${ctx}.sparse.indices.componentType 非法: ${String(indexComponentType)}（仅支持 5121/5123/5125）`);
        }
        const indexByteSize = COMPONENT_TYPES[indexComponentType as number].size;
        const indexByteOffset = indices.byteOffset === undefined ? 0 : indices.byteOffset;
        if (!isSafeInt(indexByteOffset) || indexByteOffset < 0) {
            error(`${ctx}.sparse.indices.byteOffset 必须是非负整数`);
        }
        const indexView = this.getBufferView(indexBufferView);
        if (indexView.byteStride !== undefined) {
            error(`${ctx}.sparse.indices 引用的 bufferView[${indexView.index}] 不得定义 byteStride`);
        }
        const idxRequired = indexByteOffset + sparseCount * indexByteSize;
        if (!Number.isSafeInteger(idxRequired) || idxRequired > indexView.byteLength) {
            error(`${ctx}.sparse.indices 数据越界：需要 ${idxRequired} 字节，bufferView[${indexView.index}] 仅 ${indexView.byteLength} 字节`);
        }

        const valuesBufferView = values.bufferView;
        if (!isSafeInt(valuesBufferView) || valuesBufferView < 0) {
            error(`${ctx}.sparse.values.bufferView 非法: ${String(valuesBufferView)}`);
        }
        const valuesByteOffset = values.byteOffset === undefined ? 0 : values.byteOffset;
        if (!isSafeInt(valuesByteOffset) || valuesByteOffset < 0) {
            error(`${ctx}.sparse.values.byteOffset 必须是非负整数`);
        }
        const valuesView = this.getBufferView(valuesBufferView);
        if (valuesView.byteStride !== undefined) {
            error(`${ctx}.sparse.values 引用的 bufferView[${valuesView.index}] 不得定义 byteStride`);
        }
        if (valuesByteOffset % componentSize !== 0) {
            error(`${ctx}.sparse.values.byteOffset=${valuesByteOffset} 未按组件大小 ${componentSize} 对齐`);
        }
        const valRequired = valuesByteOffset + sparseCount * valueElementByteSize;
        if (!Number.isSafeInteger(valRequired) || valRequired > valuesView.byteLength) {
            error(`${ctx}.sparse.values 数据越界：需要 ${valRequired} 字节，bufferView[${valuesView.index}] 仅 ${valuesView.byteLength} 字节`);
        }

        return {
            count: sparseCount,
            indexBufferView,
            indexByteOffset,
            indexComponentType: indexComponentType as number,
            indexByteSize,
            valuesBufferView,
            valuesByteOffset
        };
    }

    /**
     * 创建按指定组件类型从 DataView 读取一个标量组件的函数。
     * @param view 封装当前 bufferView 字节的 DataView。
     * @param componentType glTF 组件类型常量。
     * @param ctx 用于错误信息的 accessor 上下文。
     */
    private makeComponentReader(view: DataView, componentType: number, ctx: string): (offset: number) => number {
        switch (componentType) {
            case 5120: return (offset) => view.getInt8(offset);
            case 5121: return (offset) => view.getUint8(offset);
            case 5122: return (offset) => view.getInt16(offset, true);
            case 5123: return (offset) => view.getUint16(offset, true);
            case 5124: return (offset) => view.getInt32(offset, true);
            case 5125: return (offset) => view.getUint32(offset, true);
            case 5126: return (offset) => view.getFloat32(offset, true);
            default: error(`${ctx}.componentType=${componentType} 不受支持`);
        }
    }

    /**
     * 创建按稀疏索引组件类型从 DataView 读取一个索引的函数。
     * @param view 封装当前 bufferView 字节的 DataView。
     * @param componentType 稀疏索引的组件类型常量。
     * @param ctx 用于错误信息的 accessor 上下文。
     */
    private makeSparseIndexReader(view: DataView, componentType: number, ctx: string): (offset: number) => number {
        switch (componentType) {
            case 5121: return (offset) => view.getUint8(offset);
            case 5123: return (offset) => view.getUint16(offset, true);
            case 5125: return (offset) => view.getUint32(offset, true);
            default: error(`${ctx}.sparse.indices.componentType=${componentType} 不受支持`);
        }
    }

    /**
     * 创建组件归一化函数，将整数值线性映射到 glTF 规定的浮点范围。
     * @param componentType glTF 组件类型常量。
     */
    private makeNormalizer(componentType: number): (raw: number) => number {
        switch (componentType) {
            case 5120: return (v) => Math.max(v / 127, -1);
            case 5121: return (v) => v / 255;
            case 5122: return (v) => Math.max(v / 32767, -1);
            case 5123: return (v) => v / 65535;
            case 5124: return (v) => Math.max(v / 2147483647, -1);
            case 5125: return (v) => v / 4294967295;
            case 5126: return (v) => v;
            default: return (v) => v;
        }
    }
}

/**
 * 将 ModelResourceData 规范为 `Uint8Array` 视图，用于 buffer 或 image 加载结果。
 * @param data 待转换的字符串、ArrayBuffer 或 ArrayBufferView 资源数据。
 */
export function resourceToUint8Array(data: string | ArrayBuffer | ArrayBufferView): Uint8Array {
    if (typeof data === "string") {
        const encoder = new TextEncoder();
        return encoder.encode(data);
    }
    return data instanceof Uint8Array ? data : toUint8Array(data);
}
