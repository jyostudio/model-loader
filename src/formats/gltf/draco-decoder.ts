/**
 * 围绕内嵌的同步 Draco 解码器（three.js 分发的 wasm2js 构建 draco_decoder_gltf）
 * 实现的 KHR_draco_mesh_compression 适配器。许可证为 Apache-2.0，
 * 详见 vendor/draco-LICENSE.txt 与 THIRD_PARTY_NOTICES.md。
 */
import createDracoDecoderModule from "./vendor/draco_decoder.js";
import type { AccessorArray } from "./accessor-reader.js";

/** 描述需要从 Draco 流中读取的一个 glTF accessor 属性。 */
export interface DracoAttributeRequest {
    /** glTF 属性语义名，例如 POSITION、NORMAL 或 TEXCOORD_0。 */
    semantic: string;
    /** Draco 流中该属性对应的唯一标识符。 */
    uniqueId: number;
    /** glTF accessor 的分量类型代码（如 5126 表示 FLOAT）。 */
    componentType: number;
    /** 每个顶点在该属性中包含的分量数量。 */
    componentCount: number;
    /** 是否将整数分量归一化为浮点区间内的值。 */
    normalized: boolean;
    /** glTF accessor 声明的元素数量，用于核对 Draco 中的顶点数。 */
    expectedCount: number;
}

/** 单个 Draco 图元解码后得到的几何数据。 */
export interface DracoDecodedPrimitive {
    /** 解码得到的顶点数量。 */
    numPoints: number;
    /** 解码得到的三角形数量。 */
    numFaces: number;
    /** 按属性语义名索引的类型化数组映射。 */
    attributes: Map<string, AccessorArray>;
    /** 以每三个连续元素构成一个三角形的 Uint32 索引数组。 */
    indices?: Uint32Array;
}

/** 内嵌 Draco 模块的宽松句柄，包含运行时枚举、构造器和堆内存接口。 */
interface DracoModule {
    [key: string]: any;
}

let cachedModule: DracoModule | null = null;

/**
 * 惰性创建并缓存内嵌 Draco 解码模块；首次初始化失败时清空缓存并抛出错误。
 * @returns 已初始化的 Draco 解码模块
 */
function getModule(): DracoModule {
    if (!cachedModule) {
        cachedModule = createDracoDecoderModule({}) as DracoModule;
        if (!cachedModule || !cachedModule.Decoder) {
            cachedModule = null;
            throw new Error("GLTFLoader draco: 无法初始化内嵌 Draco 解码器");
        }
    }
    return cachedModule;
}

/**
 * 抛出带 GLTFLoader Draco 前缀的解码错误。
 * @param message 具体错误原因
 * @returns 永不返回，调用总会抛出异常
 */
function dracoFail(message: string): never {
    throw new Error(`GLTFLoader draco: ${message}`);
}

/**
 * 将 glTF accessor 的分量类型代码映射为 Draco 数据类型、字节宽度与数组构造器。
 * @param mod 已加载的 Draco 模块
 * @param componentType glTF accessor 的分量类型代码
 * @returns 对应的 Draco 数据类型、单分量字节宽度和类型化数组构造器
 */
function componentTypeInfo(mod: DracoModule, componentType: number): {
    /** Draco 模块使用的数据类型枚举值。 */
    dataType: number;
    /** 单个分量的字节宽度。 */
    byteSize: number;
    /** 用于读取原始解码数据的类型化数组构造器。 */
    ArrayCtor: any;
} {
    switch (componentType) {
        case 5120: return { dataType: mod.DT_INT8, byteSize: 1, ArrayCtor: Int8Array };
        case 5121: return { dataType: mod.DT_UINT8, byteSize: 1, ArrayCtor: Uint8Array };
        case 5122: return { dataType: mod.DT_INT16, byteSize: 2, ArrayCtor: Int16Array };
        case 5123: return { dataType: mod.DT_UINT16, byteSize: 2, ArrayCtor: Uint16Array };
        case 5124: return { dataType: mod.DT_INT32, byteSize: 4, ArrayCtor: Int32Array };
        case 5125: return { dataType: mod.DT_UINT32, byteSize: 4, ArrayCtor: Uint32Array };
        case 5126: return { dataType: mod.DT_FLOAT32, byteSize: 4, ArrayCtor: Float32Array };
        default: dracoFail(`不支持的 accessor componentType ${String(componentType)}`);
    }
}

/**
 * 按 glTF accessor.normalized 规则，将整数分量缩放到归一化浮点范围。
 * @param componentType glTF accessor 的分量类型代码
 * @param value 要归一化的原始整数值
 * @returns 归一化后的数值；非整数类型的分量原样返回
 */
function normalizeInteger(componentType: number, value: number): number {
    switch (componentType) {
        case 5120: return Math.max(value / 127, -1);
        case 5121: return value / 255;
        case 5122: return Math.max(value / 32767, -1);
        case 5123: return value / 65535;
        case 5124: return Math.max(value / 2147483647, -1);
        case 5125: return value / 4294967295;
        default: return value;
    }
}

/**
 * 将 Draco 原始属性数据转换为与 glTF accessor 类型约定一致的数组。
 * @param raw Draco 解码器写入的原始类型化数组
 * @param componentType glTF accessor 的分量类型代码
 * @param normalized 是否需要将整数分量归一化为浮点值
 * @returns 适合提供给 glTF accessor 的数组
 */
function toAccessorArray(
    raw: any,
    componentType: number,
    normalized: boolean
): AccessorArray {
    if (componentType === 5126) {
        return raw instanceof Float32Array ? raw : Float32Array.from(raw);
    }
    if (normalized) {
        const out = new Float32Array(raw.length);
        for (let i = 0; i < out.length; i++) out[i] = normalizeInteger(componentType, raw[i]);
        return out;
    }
    if (componentType === 5125) {
        const out = new Uint32Array(raw.length);
        for (let i = 0; i < out.length; i++) out[i] = raw[i] >>> 0;
        return out;
    }
    if (componentType === 5120 || componentType === 5122 || componentType === 5124) {
        const out = new Int32Array(raw.length);
        for (let i = 0; i < out.length; i++) out[i] = raw[i] | 0;
        return out;
    }
    const out = new Uint32Array(raw.length);
    for (let i = 0; i < out.length; i++) out[i] = raw[i] >>> 0;
    return out;
}

/**
 * 将单个 Draco bufferView 同步解码为类型化 accessor 数据。
 * 仅支持三角网格，这是 KHR_draco_mesh_compression 的限制。
 * @param streamBytes 压缩后的 Draco 位流字节
 * @param requests 需要读取并校验的属性请求列表
 * @returns 顶点数、三角形数、各属性数组与三角形索引
 */
export function decodeDracoPrimitive(
    streamBytes: Uint8Array,
    requests: DracoAttributeRequest[]
): DracoDecodedPrimitive {
    if (!streamBytes || streamBytes.byteLength === 0) dracoFail("压缩数据为空");
    const mod = getModule();
    const input = new Int8Array(streamBytes.byteLength);
    input.set(streamBytes);

    let decoderBuffer: any;
    let decoder: any;
    let mesh: any;
    const allocated: number[] = [];
    try {
        decoderBuffer = new mod.DecoderBuffer();
        decoderBuffer.Init(input, input.byteLength);
        decoder = new mod.Decoder();
        const geometryType = decoder.GetEncodedGeometryType(decoderBuffer);
        if (geometryType !== mod.TRIANGULAR_MESH) {
            dracoFail(`Draco 解码失败: 不支持的几何类型/截断数据（geometryType=${String(geometryType)}，KHR_draco_mesh_compression 仅支持三角网格 TRIANGULAR_MESH=${mod.TRIANGULAR_MESH}，POINT_CLOUD=${mod.POINT_CLOUD}）`);
        }
        mesh = new mod.Mesh();
        const status = decoder.DecodeBufferToMesh(decoderBuffer, mesh);
        if (!status || !status.ok() || !mesh || mesh.ptr === 0) {
            const msg = status ? status.error_msg() : "DecodeBufferToMesh 未返回状态对象";
            throw new Error(`GLTFLoader draco: Draco 解码失败: ${msg || "未知错误"}`);
        }
        const numPoints = mesh.num_points();
        const numFaces = mesh.num_faces();
        if (!Number.isSafeInteger(numPoints) || numPoints < 1) dracoFail(`解码得到的顶点数非法: ${String(numPoints)}`);
        if (!Number.isSafeInteger(numFaces) || numFaces < 1) dracoFail(`解码得到的三角形数非法: ${String(numFaces)}`);

        const attributes = new Map<string, AccessorArray>();
        for (const request of requests) {
            if (!Number.isSafeInteger(request.uniqueId) || request.uniqueId < 0) {
                dracoFail(`${request.semantic}: uniqueId 必须是非负整数`);
            }
            if (numPoints !== request.expectedCount) {
                dracoFail(`${request.semantic}: Draco 顶点数 ${numPoints} 与 accessor.count=${request.expectedCount} 不一致`);
            }
            const attribute = decoder.GetAttributeByUniqueId(mesh, request.uniqueId);
            if (!attribute || attribute.ptr === 0) {
                dracoFail(`${request.semantic}: Draco 流中不存在 uniqueId=${request.uniqueId} 的属性`);
            }
            const componentCount = attribute.num_components();
            if (componentCount !== request.componentCount) {
                dracoFail(`${request.semantic}: Draco 属性分量数 ${componentCount} 与 accessor 类型要求 ${request.componentCount} 不一致`);
            }
            const info = componentTypeInfo(mod, request.componentType);
            const valueCount = numPoints * componentCount;
            const byteLength = valueCount * info.byteSize;
            if (!Number.isSafeInteger(byteLength) || byteLength < 1) dracoFail(`${request.semantic}: 属性字节数溢出`);
            const ptr = mod._malloc(byteLength);
            if (!ptr) dracoFail(`${request.semantic}: 无法为属性分配 ${byteLength} 字节`);
            allocated.push(ptr);
            let ok = false;
            try {
                ok = decoder.GetAttributeDataArrayForAllPoints(mesh, attribute, info.dataType, byteLength, ptr);
            } finally {
                // 仅在 ok 为真时才会在下方复制类型化数组，因此复制完成前必须保留 ptr。
            }
            if (!ok) dracoFail(`${request.semantic}: GetAttributeDataArrayForAllPoints 失败（uniqueId=${request.uniqueId}, componentType=${request.componentType}）`);
            const raw = new info.ArrayCtor(mod.HEAPU8.buffer, ptr, valueCount).slice();
            attributes.set(request.semantic, toAccessorArray(raw, request.componentType, request.normalized));
            mod._free(ptr);
            allocated.pop();
            // PointAttribute 句柄归 Mesh 所有，不能在这里单独销毁。
        }

        const numIndices = numFaces * 3;
        const indexByteLength = numIndices * 4;
        const indexPtr = mod._malloc(indexByteLength);
        if (!indexPtr) dracoFail(`无法为 ${numIndices} 个索引分配 ${indexByteLength} 字节`);
        allocated.push(indexPtr);
        let indexOk = false;
        try {
            indexOk = decoder.GetTrianglesUInt32Array(mesh, indexByteLength, indexPtr);
        } catch (error) {
            throw new Error(`GLTFLoader draco: 提取三角形索引失败: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
        }
        if (!indexOk) dracoFail("GetTrianglesUInt32Array 失败");
        const indices = new Uint32Array(mod.HEAPU8.buffer, indexPtr, numIndices).slice();
        mod._free(indexPtr);
        allocated.pop();

        return { numPoints, numFaces, attributes, indices };
    } catch (error) {
        if (error instanceof Error && error.message.startsWith("GLTFLoader ")) throw error;
        throw new Error(`GLTFLoader draco: Draco 解码失败: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    } finally {
        for (const ptr of allocated) {
            try { mod._free(ptr); } catch { /* 忽略清理失败 */ }
        }
        for (const obj of [mesh, decoder, decoderBuffer]) {
            if (obj) {
                try { mod.destroy(obj); } catch { /* 忽略清理失败 */ }
            }
        }
    }
}
