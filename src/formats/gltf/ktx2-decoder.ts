/**
 * KTX 2.0 容器解析与 RGBA8 解码。
 *
 * - 内嵌的 Basis Universal 转码器（KHR_texture_basisu，vkFormat=0）：
 *   `basis_transcoder.wasm`（three.js r170 分发的 Basis Universal 转码器，Apache-2.0），同步实例化，支持
 *   ETC1S（BasisLZ，supercompressionScheme=1）与 UASTC（含 Zstandard supercompression=2）
 *   → 转码为 RGBA32（cTFRGBA32），取 level 0 / layer 0 / face 0 作为主图像；
 *   容器元数据（levels/layers/faces/ETC1S/UASTC/alpha 等）一并输出。
 * - 非 Basis 的未压缩 KTX2（vkFormat≠0）：自行解析头部/level index/DFD/KVD，
 *   支持 8-bit 常见颜色格式（R8/RG8/RGB8/RGBA8/BGRA8，含 sRGB 变体）、RGBA16F、RGBA32F；
 *   supercompressionScheme=0（无压缩）与 2（Zstandard，内嵌的 fzstd 纯 JS 解压）。
 *   其余 vkFormat 明确报错。
 */
import createBasisTranscoderModule from "./vendor/basis_transcoder.js";
import { WASM_BASE64 } from "./vendor/basis_transcoder_bin.js";
import { decodeBase64 } from "./vendor/base64.js";
import { decompress as zstdDecompress } from "./vendor/fzstd.js";

/** 单个 mip level 在 KTX2 文件中占用的数据范围。 */
export interface Ktx2LevelInfo {
    /** 该 mip level 数据在文件中的字节偏移。 */
    byteOffset: number;
    /** 该 mip level 在文件中占用的字节数。 */
    byteLength: number;
    /** 该 mip level 解压后的字节数。 */
    uncompressedByteLength: number;
}

/** 从 KTX2 容器头部、level index、DFD 与 KVD 解析出的基础元数据。 */
export interface Ktx2Metadata {
    /** VkFormat 枚举值；0 表示使用 Basis Universal 转码路径。 */
    vkFormat: number;
    /** KTX2 头部记录的 typeSize 字段值。 */
    typeSize: number;
    /** 纹理基础层级的像素宽度。 */
    width: number;
    /** 纹理基础层级的像素高度。 */
    height: number;
    /** 纹理深度；二维纹理归一化为 1。 */
    depth: number;
    /** 纹理数组层数；非数组纹理归一化为 1。 */
    layerCount: number;
    /** 面数；立方体贴图为 6，普通纹理为 1。 */
    faceCount: number;
    /** 文件中包含的 mip level 数量。 */
    levelCount: number;
    /** 超压缩方案：0 为无压缩，1 为 BasisLZ，2 为 Zstandard。 */
    supercompressionScheme: number;
    /** 数据格式描述符（DFD）的字节偏移。 */
    dfdByteOffset: number;
    /** 数据格式描述符（DFD）的字节长度。 */
    dfdByteLength: number;
    /** 键值数据（KVD）的字节偏移。 */
    kvdByteOffset: number;
    /** 键值数据（KVD）的字节长度。 */
    kvdByteLength: number;
    /** 超压缩全局数据（SGD）的字节偏移。 */
    sgdByteOffset: number;
    /** 超压缩全局数据（SGD）的字节长度。 */
    sgdByteLength: number;
    /** 按 mip level 顺序排列的数据范围列表。 */
    levels: Ktx2LevelInfo[];
    /** DFD 基础块中的颜色模型编号（163 为 ETC1S，166 为 UASTC）。 */
    colorModel?: number;
    /** DFD 基础块中的颜色原色编号。 */
    colorPrimaries?: number;
    /** DFD 基础块中的传递函数编号。 */
    transferFunction?: number;
    /** DFD 基础块中的标志字节。 */
    dfdFlags?: number;
    /** 是否识别为 Basis ETC1S 编码。 */
    etc1s: boolean;
    /** 是否识别为 Basis UASTC 编码。 */
    uastc: boolean;
    /** 是否应走 Basis Universal 转码路径。 */
    basis: boolean;
    /** KVD 中解析出的键值对；没有有效条目时省略。 */
    keyValues?: Record<string, string>;
}

/** KTX2 解码后得到的 RGBA8 图像及其容器元数据。 */
export interface Ktx2DecodeResult {
    /** 解码后图像的像素宽度。 */
    width: number;
    /** 解码后图像的像素高度。 */
    height: number;
    /** 按行优先排列的 RGBA8 像素数据（长度为 width * height * 4）。 */
    data: Uint8Array;
    /** 解码后的像素是否包含非全不透明的 alpha 值。 */
    hasAlpha: boolean;
    /** 与图像一同读取或更新的 KTX2 容器元数据。 */
    metadata: Ktx2Metadata;
    /** 经 Basis 转码时的来源编码格式；直接读取未压缩 KTX2 时省略。 */
    transcodedFrom?: "ETC1S" | "UASTC";
    /** Basis 转码器输出的纹理格式名；当前固定为 RGBA32。 */
    transcoderFormat?: string;
}

const KTX2_IDENTIFIER = [0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a];
const COLOR_MODEL_ETC1S = 163;
const COLOR_MODEL_UASTC = 166;
/** Basis 转码器纹理格式：`transcoder_texture_format::cTFRGBA32`（RGBA32）。 */
const BASIS_CTF_RGBA32 = 13;

/**
 * 抛出带统一前缀的 KTX2 解码错误。
 * @param message 具体错误原因
 * @returns 永不返回，调用总会抛出异常
 */
function fail(message: string): never {
    throw new Error(`KTX2 解码失败: ${message}`);
}

/**
 * 从字节数组指定偏移处读取小端序 32 位无符号整数。
 * @param b 待读取的字节数组
 * @param o 以字节为单位的读取偏移
 * @returns 读取到的 32 位无符号整数
 */
function readU32(b: Uint8Array, o: number): number {
    return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}
/**
 * 从字节数组指定偏移处读取小端序 64 位无符号整数，并校验 JS 安全整数范围。
 * @param b 待读取的字节数组
 * @param o 以字节为单位的读取偏移
 * @returns 读取到的 64 位无符号整数
 */
function readU64(b: Uint8Array, o: number): number {
    const lo = readU32(b, o);
    const hi = readU32(b, o + 4);
    const value = hi * 4294967296 + lo;
    if (!Number.isSafeInteger(value)) fail("64 位字段超过安全整数范围");
    return value;
}

/**
 * 解析 KTX2 头部、level index、DFD 基础描述与 KVD 字符串，不解码像素。
 * @param bytes 完整的 KTX2 文件字节
 * @returns 规范化后的容器元数据（包括默认深度、层数和 Basis 类型标记）
 */
export function parseKtx2Metadata(bytes: Uint8Array): Ktx2Metadata {
    if (bytes.byteLength < 80) fail(`数据过短（${bytes.byteLength} 字节），不足 80 字节文件头`);
    for (let i = 0; i < 12; i++) {
        if (bytes[i] !== KTX2_IDENTIFIER[i]) fail("KTX2 标识符不匹配（不是 KTX 2.0 容器）");
    }
    const vkFormat = readU32(bytes, 12);
    const typeSize = readU32(bytes, 16);
    const pixelWidth = readU32(bytes, 20);
    const pixelHeight = readU32(bytes, 24);
    const pixelDepth = readU32(bytes, 28);
    const layerCount = readU32(bytes, 32);
    const faceCount = readU32(bytes, 36);
    const levelCount = readU32(bytes, 40);
    const supercompressionScheme = readU32(bytes, 44);
    const dfdByteOffset = readU32(bytes, 48);
    const dfdByteLength = readU32(bytes, 52);
    const kvdByteOffset = readU32(bytes, 56);
    const kvdByteLength = readU32(bytes, 60);
    const sgdByteOffset = readU64(bytes, 64);
    const sgdByteLength = readU64(bytes, 72);
    if (pixelWidth < 1 || pixelHeight < 1) fail(`非法尺寸 ${pixelWidth}x${pixelHeight}`);
    if (levelCount < 1 || levelCount > 32) fail(`非法 levelCount ${levelCount}`);
    if (faceCount !== 1 && faceCount !== 6) fail(`faceCount 必须为 1 或 6，实际 ${faceCount}`);
    if (layerCount > 65536) fail(`layerCount 过大 ${layerCount}`);
    const levelIndexEnd = 80 + levelCount * 24;
    if (levelIndexEnd > bytes.byteLength) fail("level index 截断");
    const levels: Ktx2LevelInfo[] = [];
    for (let i = 0; i < levelCount; i++) {
        const o = 80 + i * 24;
        const level: Ktx2LevelInfo = {
            byteOffset: readU64(bytes, o),
            byteLength: readU64(bytes, o + 8),
            uncompressedByteLength: readU64(bytes, o + 16)
        };
        if (level.byteOffset + level.byteLength > bytes.byteLength) {
            fail(`level ${i} 数据越界（offset=${level.byteOffset}, length=${level.byteLength}, 文件 ${bytes.byteLength} 字节）`);
        }
        levels.push(level);
    }
    const checkRange =
        /**
         * 校验 DFD、KVD 或 SGD 区域是否位于 level index 之后且未超出文件边界。
         * @param name 被校验区域的名称
         * @param offset 区域起始字节偏移
         * @param length 区域字节长度
         * @returns 无返回值；范围非法时抛出错误
         */
        (name: string, offset: number, length: number): void => {
            if (length > 0 && (offset + length > bytes.byteLength || offset < levelIndexEnd)) {
                fail(`${name} 范围非法（offset=${offset}, length=${length}）`);
            }
        };
    checkRange("DFD", dfdByteOffset, dfdByteLength);
    checkRange("KVD", kvdByteOffset, kvdByteLength);
    checkRange("SGD", sgdByteOffset, sgdByteLength);
    let colorModel: number | undefined;
    let colorPrimaries: number | undefined;
    let transferFunction: number | undefined;
    let dfdFlags: number | undefined;
    if (dfdByteLength >= 16 && dfdByteOffset >= levelIndexEnd) {
        // DFD 的 totalSize 占 4 字节；随后的基础块依次包含 vendorId/descriptorType（4 字节）、
        // version/blockSize（4 字节），以及 colorModel/colorPrimaries/transferFunction/flags（4 字节）。
        colorModel = bytes[dfdByteOffset + 12];
        colorPrimaries = bytes[dfdByteOffset + 13];
        transferFunction = bytes[dfdByteOffset + 14];
        dfdFlags = bytes[dfdByteOffset + 15];
    }
    let keyValues: Record<string, string> | undefined;
    if (kvdByteLength > 0) {
        keyValues = {};
        let cursor = kvdByteOffset;
        const end = kvdByteOffset + kvdByteLength;
        while (cursor + 4 <= end) {
            const len = readU32(bytes, cursor);
            cursor += 4;
            if (len === 0 || cursor + len > end) break;
            const entry = bytes.subarray(cursor, cursor + len);
            const nul = entry.indexOf(0);
            if (nul > 0) {
                const key = new TextDecoder().decode(entry.subarray(0, nul));
                const value = new TextDecoder().decode(entry.subarray(nul + 1));
                keyValues[key] = value;
            }
            cursor += len;
            cursor = (cursor + 3) & ~3;
        }
        if (Object.keys(keyValues).length === 0) keyValues = undefined;
    }
    const etc1s = colorModel === COLOR_MODEL_ETC1S;
    const uastc = colorModel === COLOR_MODEL_UASTC;
    return {
        vkFormat,
        typeSize,
        width: pixelWidth,
        height: pixelHeight,
        depth: pixelDepth > 0 ? pixelDepth : 1,
        layerCount: layerCount > 0 ? layerCount : 1,
        faceCount,
        levelCount,
        supercompressionScheme,
        dfdByteOffset,
        dfdByteLength,
        kvdByteOffset,
        kvdByteLength,
        sgdByteOffset,
        sgdByteLength,
        levels,
        ...(colorModel !== undefined ? { colorModel, colorPrimaries, transferFunction, dfdFlags } : {}),
        etc1s,
        uastc,
        basis: vkFormat === 0 || etc1s || uastc,
        ...(keyValues ? { keyValues } : {})
    };
}

let basisModule: any = null;
let basisWasm: Uint8Array | null = null;

/**
 * 惰性创建并缓存 Basis Universal 转码器，校验导出并完成 Basis 初始化。
 * @returns 已完成初始化的 Basis 转码器模块
 */
function getBasisModule(): any {
    if (basisModule) return basisModule;
    const wasmBytes = basisWasm ?? (basisWasm = decodeBase64(WASM_BASE64));
    const moduleArg: Record<string, any> = {
        wasmBinary: wasmBytes,
        /**
         * 使用内嵌 WASM 字节同步实例化 Basis 转码器，并通知 Emscripten 实例化已完成。
         * @param imports 由 Emscripten 胶水代码提供的导入对象
         * @param successCallback 接收 WebAssembly 实例与模块的完成回调
         * @returns 实例导出的 WebAssembly 接口对象
         */
        instantiateWasm(imports: WebAssembly.Imports, successCallback: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void) {
            const module = new WebAssembly.Module(wasmBytes as unknown as BufferSource);
            const instance = new WebAssembly.Instance(module, imports);
            const exports = instance.exports;
            successCallback(instance, module);
            return exports;
        },
        locateFile:
            /**
             * 原样返回请求的资源路径；本实现不访问外部 WASM 文件。
             * @param path 请求定位的资源路径
             * @returns 原样返回的路径
             */
            (path: string) => path
    };
    try {
        createBasisTranscoderModule(moduleArg);
    } catch (error) {
        throw new Error(`KTX2 解码失败: Basis 转码器初始化失败: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (typeof moduleArg.initializeBasis !== "function" || typeof moduleArg.KTX2File !== "function") {
        throw new Error("KTX2 解码失败: Basis 转码器缺少 initializeBasis/KTX2File 导出");
    }
    try {
        moduleArg.initializeBasis();
    } catch (error) {
        throw new Error(`KTX2 解码失败: Basis 初始化失败: ${error instanceof Error ? error.message : String(error)}`);
    }
    basisModule = moduleArg;
    return basisModule;
}

/**
 * 使用 Basis 转码器把 KTX2 的 level 0、layer 0、face 0 转码为 RGBA8。
 * @param bytes 完整的 KTX2 文件字节
 * @param metadata 已解析且会被转码结果更新的容器元数据
 * @returns RGBA8 像素、更新后的元数据及转码来源信息
 */
function transcodeBasisKtx2(bytes: Uint8Array, metadata: Ktx2Metadata): Ktx2DecodeResult {
    const basis = getBasisModule();
    let file: any;
    try {
        file = new basis.KTX2File(bytes as unknown as Uint8Array<ArrayBuffer>);
        if (!file || !file.isValid()) {
            fail("Basis 转码器判定 KTX2 文件无效或不受支持");
        }
        const isUastc = typeof file.isUASTC === "function" ? !!file.isUASTC() : metadata.uastc;
        const isEtc1s = typeof file.isETC1S === "function" ? !!file.isETC1S() : metadata.etc1s;
        const width = file.getWidth() as number;
        const height = file.getHeight() as number;
        const levels = file.getLevels() as number;
        const layers = (file.getLayers() as number) || 1;
        const faces = (file.getFaces() as number) || 1;
        if (!(width > 0) || !(height > 0) || !(levels > 0)) {
            fail(`Basis 转码器报告的纹理参数非法：${width}x${height}，levels=${levels}`);
        }
        const hasAlpha = typeof file.getHasAlpha === "function" ? !!file.getHasAlpha() : false;
        metadata.width = width;
        metadata.height = height;
        metadata.levelCount = levels;
        metadata.layerCount = layers;
        metadata.faceCount = faces;
        metadata.etc1s = isEtc1s;
        metadata.uastc = isUastc;
        metadata.basis = true;
        if (!file.startTranscoding()) {
            fail("Basis startTranscoding() 失败");
        }
        const size = file.getImageTranscodedSizeInBytes(0, 0, 0, BASIS_CTF_RGBA32) as number;
        const expected = width * height * 4;
        if (size !== expected) {
            fail(`Basis 转码输出大小 ${size} 与期望 ${expected} 不一致`);
        }
        const data = new Uint8Array(size);
        let ok = false;
        try {
            ok = !!file.transcodeImage(data, 0, 0, 0, BASIS_CTF_RGBA32, 0, -1, -1);
        } catch (error) {
            fail(`Basis transcodeImage() 抛出异常: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (!ok) fail("Basis transcodeImage() 失败");
        // KTX2File 的 level 0 对应 Base 纹理；验证输出 RGBA 的 alpha 通道信息。
        let alphaObserved = false;
        if (!hasAlpha) {
            for (let i = 3; i < data.length; i += 4) {
                if (data[i] !== 255) { alphaObserved = true; break; }
            }
        }
        return {
            width,
            height,
            data,
            hasAlpha: hasAlpha || alphaObserved,
            metadata,
            transcodedFrom: isUastc ? "UASTC" : isEtc1s ? "ETC1S" : undefined,
            transcoderFormat: "RGBA32"
        };
    } finally {
        try { file?.close?.(); } catch { /* 忽略清理失败 */ }
        try { file?.delete?.(); } catch { /* 忽略清理失败 */ }
    }
}

/**
 * 将 IEEE 754 半精度浮点数的位模式转换为 JavaScript 数值。
 * @param half 包含半精度浮点值的 16 位整数
 * @returns 对应的 JavaScript 浮点数
 */
function halfToFloat(half: number): number {
    const sign = (half & 0x8000) ? -1 : 1;
    const exponent = (half >>> 10) & 0x1f;
    const fraction = half & 0x3ff;
    if (exponent === 0) return sign * Math.pow(2, -14) * (fraction / 1024);
    if (exponent === 31) return fraction ? NaN : sign * Infinity;
    return sign * Math.pow(2, exponent - 15) * (1 + fraction / 1024);
}

/**
 * 将浮点分量钳制到 0–255 并四舍五入为字节值；非有限值按 0 处理。
 * @param value 待转换的浮点分量
 * @returns 0 到 255 之间的字节值
 */
function clampByte(value: number): number {
    if (!Number.isFinite(value)) return 0;
    return Math.max(0, Math.min(255, Math.round(value * 255)));
}

/**
 * 读取受支持的未压缩 KTX2 格式（或 Zstandard 超压缩数据）的 level 0 并转换为 RGBA8。
 * @param bytes 完整的 KTX2 文件字节
 * @param metadata 已解析的 KTX2 容器元数据
 * @returns 基础层级的 RGBA8 图像与容器元数据
 */
function decodeRawKtx2(bytes: Uint8Array, metadata: Ktx2Metadata): Ktx2DecodeResult {
    if (metadata.depth > 1) fail(`不支持 3D 纹理（pixelDepth=${metadata.depth}）`);
    if (metadata.layerCount > 1) fail(`未压缩 KTX2 暂不支持多层纹理（layerCount=${metadata.layerCount}）`);
    if (metadata.faceCount !== 1) fail("未压缩 KTX2 暂不支持立方体贴图（faceCount=6）");
    const format = metadata.vkFormat;
    let components: number;
    let bytesPerComponent: number;
    let kind: "uint8" | "bgra8" | "float16" | "float32";
    switch (format) {
        case 9: case 15: components = 1; bytesPerComponent = 1; kind = "uint8"; break;
        case 16: case 22: components = 2; bytesPerComponent = 1; kind = "uint8"; break;
        case 23: case 29: components = 3; bytesPerComponent = 1; kind = "uint8"; break;
        case 37: case 43: case 44: case 50: components = 4; bytesPerComponent = 1; kind = (format === 44 || format === 50) ? "bgra8" : "uint8"; break;
        case 97: components = 4; bytesPerComponent = 2; kind = "float16"; break;
        case 109: components = 4; bytesPerComponent = 4; kind = "float32"; break;
        default:
            fail(`不支持的 vkFormat=${format}（支持 Basis vkFormat=0 以及 R8/RG8/RGB8/RGBA8/BGRA8/RGBA16F/RGBA32F）`);
    }
    const level = metadata.levels[0];
    const expected = metadata.width * metadata.height * components * bytesPerComponent;
    let raw: Uint8Array;
    const slice = bytes.subarray(level.byteOffset, level.byteOffset + level.byteLength);
    if (metadata.supercompressionScheme === 0) {
        raw = slice;
    } else if (metadata.supercompressionScheme === 2) {
        try {
            raw = zstdDecompress(slice);
        } catch (error) {
            fail(`Zstandard 解压失败: ${error instanceof Error ? error.message : String(error)}`);
        }
    } else {
        fail(`不支持的 supercompressionScheme=${metadata.supercompressionScheme}`);
    }
    if (raw.length < expected) {
        fail(`level 0 数据长度 ${raw.length} 小于期望 ${expected}`);
    }
    const pixels = metadata.width * metadata.height;
    const data = new Uint8Array(pixels * 4);
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    let hasAlpha = components === 4;
    for (let i = 0; i < pixels; i++) {
        const o = i * 4;
        let r = 0, g = 0, b = 255, a = 255;
        if (kind === "uint8" || kind === "bgra8") {
            const base = i * components;
            if (kind === "bgra8") {
                b = raw[base]; g = raw[base + 1]; r = raw[base + 2]; a = raw[base + 3];
            } else if (components === 1) {
                r = g = b = raw[base];
            } else if (components === 2) {
                r = g = b = raw[base]; a = raw[base + 1];
            } else if (components === 3) {
                r = raw[base]; g = raw[base + 1]; b = raw[base + 2];
            } else {
                r = raw[base]; g = raw[base + 1]; b = raw[base + 2]; a = raw[base + 3];
            }
        } else if (kind === "float16") {
            const base = i * 8;
            r = clampByte(halfToFloat(view.getUint16(base, true)));
            g = clampByte(halfToFloat(view.getUint16(base + 2, true)));
            b = clampByte(halfToFloat(view.getUint16(base + 4, true)));
            a = clampByte(halfToFloat(view.getUint16(base + 6, true)));
        } else {
            const base = i * 16;
            r = clampByte(view.getFloat32(base, true));
            g = clampByte(view.getFloat32(base + 4, true));
            b = clampByte(view.getFloat32(base + 8, true));
            a = clampByte(view.getFloat32(base + 12, true));
        }
        data[o] = r; data[o + 1] = g; data[o + 2] = b; data[o + 3] = a;
        if (!hasAlpha && a !== 255) hasAlpha = true;
    }
    return { width: metadata.width, height: metadata.height, data, hasAlpha, metadata };
}

/**
 * 将 KTX2（Basis ETC1S/UASTC 或受支持的未压缩格式）解码为 RGBA8（level 0 / layer 0 / face 0）。
 * @param bytes 完整的 KTX2 文件字节
 * @param [options] 解码选项，其中 maxPixels 限制基础层级的像素总数（默认 67,108,864）
 * @returns 解码后的 RGBA8 图像、容器元数据及可选的 Basis 转码来源信息
 */
export function decodeKtx2Rgba(
    bytes: Uint8Array,
    options: {
        /** 允许解码的最大像素总数（默认 67,108,864）。 */
        maxPixels?: number;
    } = {}
): Ktx2DecodeResult {
    const maxPixels = options.maxPixels ?? 67_108_864;
    const metadata = parseKtx2Metadata(bytes);
    if (metadata.width * metadata.height > maxPixels) {
        fail(`像素数 ${metadata.width * metadata.height} 超过上限 ${maxPixels}`);
    }
    if (metadata.vkFormat === 0 || metadata.etc1s || metadata.uastc) {
        return transcodeBasisKtx2(bytes, metadata);
    }
    return decodeRawKtx2(bytes, metadata);
}
