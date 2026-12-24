/**
 * WebP 解码器：内嵌 Squoosh libwebp（webp_dec.wasm，Apache-2.0/BSD-3-Clause），
 * 通过自定义 `instantiateWasm` 钩子同步实例化，兼容浏览器与 Node，不依赖外部 WASM 文件。
 * 支持有损（VP8）、无损（VP8L）、带 alpha（ALPH）与动图首帧解码，输出 RGBA8。
 */
import createWebpDecoderModule from "./vendor/webp_dec.js";
import { WASM_BASE64 } from "./vendor/webp_dec_bin.js";
import { decodeBase64 } from "./vendor/base64.js";

/** WebP 解码得到的 RGBA8 图像。 */
export interface WebpDecodeResult {
    /** 图像像素宽度。 */
    width: number;
    /** 图像像素高度。 */
    height: number;
    /** 按行优先排列的 RGBA8 像素数据（长度为 width * height * 4）。 */
    data: Uint8Array;
    /** 解码后的像素是否包含非全不透明的 alpha 值。 */
    hasAlpha: boolean;
    /** 输入是否采用无损 VP8L 编码。 */
    lossless: boolean;
}

let cachedModule: any = null;
let cachedWasm: Uint8Array | null = null;

/**
 * 惰性创建并缓存内嵌 WebP 解码模块，同时校验必需的 `decode` 导出。
 * @returns 已初始化且可直接调用 `decode` 的 WebP 解码模块
 */
function getDecoderModule(): any {
    if (cachedModule) return cachedModule;
    const wasmBytes = cachedWasm ?? (cachedWasm = decodeBase64(WASM_BASE64));
    const moduleArg: Record<string, any> = {
        wasmBinary: wasmBytes,
        /**
         * 使用内嵌 WASM 字节同步实例化解码器，并通知 Emscripten 实例化已完成。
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
        createWebpDecoderModule(moduleArg);
    } catch (error) {
        throw new Error(`WebP 解码器初始化失败: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (typeof moduleArg.decode !== "function") {
        throw new Error("WebP 解码器初始化失败: 缺少 decode 导出");
    }
    cachedModule = moduleArg;
    return cachedModule;
}

/**
 * 从字节数组指定偏移处读取小端序 16 位无符号整数。
 * @param b 待读取的字节数组
 * @param o 以字节为单位的读取偏移
 * @returns 读取到的 16 位无符号整数
 */
function u16(b: Uint8Array, o: number): number { return b[o] | (b[o + 1] << 8); }
/**
 * 从字节数组指定偏移处读取小端序 24 位无符号整数。
 * @param b 待读取的字节数组
 * @param o 以字节为单位的读取偏移
 * @returns 读取到的 24 位无符号整数
 */
function u24(b: Uint8Array, o: number): number { return b[o] | (b[o + 1] << 8) | (b[o + 2] << 16); }
/**
 * 从字节数组指定偏移处读取小端序 32 位无符号整数。
 * @param b 待读取的字节数组
 * @param o 以字节为单位的读取偏移
 * @returns 读取到的 32 位无符号整数
 */
function u32(b: Uint8Array, o: number): number {
    return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}

/**
 * 在真正解码前读取 RIFF/WebP 头中的尺寸与编码类型，供调用方执行像素预算校验。
 * @param bytes 完整的 WebP 文件字节
 * @returns 从文件头解析出的宽度、高度和无损编码标记
 */
function inspectWebpHeader(bytes: Uint8Array): {
    /** 文件头声明的图像宽度（像素）。 */
    width: number;
    /** 文件头声明的图像高度（像素）。 */
    height: number;
    /** 输入是否为无损 VP8L 编码。 */
    lossless: boolean;
} {
    if (bytes.byteLength < 20) throw new Error("WebP 解码失败: 数据过短");
    const riff = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
    const webp = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    if (riff !== "RIFF" || webp !== "WEBP") throw new Error("WebP 解码失败: 缺少 RIFF/WEBP 签名");
    const fourcc = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
    let width = 0;
    let height = 0;
    let lossless = false;
    if (fourcc === "VP8X") {
        if (bytes.byteLength < 30) throw new Error("WebP 解码失败: VP8X 头截断");
        width = u24(bytes, 24) + 1;
        height = u24(bytes, 27) + 1;
        lossless = false;
    } else if (fourcc === "VP8L") {
        if (bytes.byteLength < 25) throw new Error("WebP 解码失败: VP8L 头截断");
        if (bytes[20] !== 0x2f) throw new Error("WebP 解码失败: VP8L 签名非法");
        const bits = u32(bytes, 21);
        width = (bits & 0x3fff) + 1;
        height = ((bits >>> 14) & 0x3fff) + 1;
        lossless = true;
    } else if (fourcc === "VP8 ") {
        if (bytes.byteLength < 30) throw new Error("WebP 解码失败: VP8 头截断");
        if (!(bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a)) {
            throw new Error("WebP 解码失败: VP8 帧起始码非法");
        }
        width = u16(bytes, 26) & 0x3fff;
        height = u16(bytes, 28) & 0x3fff;
    }
    return { width, height, lossless };
}

/**
 * 将 WebP 解码为 RGBA8。
 * @param bytes 完整 WebP 字节
 * @param [options] 解码选项，其中 maxPixels 限制允许的最大像素数（默认 67,108,864）
 * @returns 尺寸、RGBA8 像素、透明通道状态和无损编码标记
 */
export function decodeWebpRgba(
    bytes: Uint8Array,
    options: {
        /** 允许解码的最大像素总数（默认 67,108,864）。 */
        maxPixels?: number;
    } = {}
): WebpDecodeResult {
    const maxPixels = options.maxPixels ?? 67_108_864;
    const header = inspectWebpHeader(bytes);
    if (header.width > 0 && header.height > 0 && header.width * header.height > maxPixels) {
        throw new Error(`WebP 解码失败: 像素数 ${header.width * header.height} 超过上限 ${maxPixels}`);
    }
    const decoder = getDecoderModule();
    let result: any;
    try {
        result = decoder.decode(bytes);
    } catch (error) {
        throw new Error(`WebP 解码失败: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!result || typeof result.width !== "number" || typeof result.height !== "number" || !result.data) {
        throw new Error("WebP 解码失败: 解码结果为空");
    }
    const width = result.width as number;
    const height = result.height as number;
    const pixels = width * height;
    if (!(width > 0) || !(height > 0) || pixels > maxPixels) {
        throw new Error(`WebP 解码失败: 非法尺寸 ${width}x${height}`);
    }
    const source = result.data as ArrayLike<number>;
    if (source.length !== pixels * 4) {
        throw new Error(`WebP 解码失败: 像素缓冲长度 ${source.length} 与尺寸 ${width}x${height} 不匹配`);
    }
    // 拷贝出 wasm 堆视图，避免后续内存增长使返回视图失效。
    const data = new Uint8Array(pixels * 4);
    let hasAlpha = false;
    for (let i = 0; i < pixels; i++) {
        const o = i * 4;
        data[o] = source[o];
        data[o + 1] = source[o + 1];
        data[o + 2] = source[o + 2];
        const a = source[o + 3];
        data[o + 3] = a;
        if (a !== 255) hasAlpha = true;
    }
    return { width, height, data, hasAlpha, lossless: header.lossless };
}
