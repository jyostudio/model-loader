/**
 * 模型格式扩展名映射与内容特征识别（不依赖具体加载器，避免循环依赖）。
 */
import type { ModelFormat } from "../core/load-options.js";
import { decodeText, startsWithAscii, toUint8Array } from "./binary.js";
import { ZipReader } from "./zip.js";

/** 扩展名 → 规范格式族。 */
const EXTENSION_FORMATS: Record<string, ModelFormat> = {
    obj: "obj",
    fbx: "fbx",
    gltf: "gltf",
    glb: "glb",
    stl: "stl",
    step: "step",
    stp: "step",
    iges: "iges",
    igs: "iges",
    ply: "ply",
    "3mf": "3mf",
    usd: "usd",
    usda: "usd",
    usdc: "usd",
    usdz: "usd",
    "3ds": "3ds",
    dae: "dae"
};

/** 格式别名 → 规范格式族。 */
const FORMAT_ALIASES: Record<string, ModelFormat> = {
    ...EXTENSION_FORMATS,
    wavefront: "obj",
    collada: "dae",
    "collada-dae": "dae",
    "3dsmax": "3ds",
    gltf2: "gltf",
    "step-ap203": "step",
    "step-ap214": "step",
    "step-ap242": "step",
    "three-mf": "3mf",
    three_mf: "3mf",
    "3dmf": "3mf",
    openusd: "usd"
};

/**
 * 从文件名/URL/选项格式字符串规范化出格式族；无法识别返回 undefined。
 * @param input 显式格式、文件名或 URL，可为空。
 * @returns 规范化后的格式族；无法识别返回 undefined。
 */
export function normalizeModelFormat(input: string | undefined | null): ModelFormat | undefined {
    if (!input) return undefined;
    const cleaned = input.trim().toLowerCase().replace(/^\./, "");
    if (Object.prototype.hasOwnProperty.call(FORMAT_ALIASES, cleaned)) return FORMAT_ALIASES[cleaned];
    const withoutQuery = cleaned.replace(/[?#].*$/, "");
    const lastDot = withoutQuery.lastIndexOf(".");
    if (lastDot >= 0) {
        const ext = withoutQuery.slice(lastDot + 1);
        if (Object.prototype.hasOwnProperty.call(EXTENSION_FORMATS, ext)) return EXTENSION_FORMATS[ext];
    }
    return undefined;
}

/**
 * 从文件名/URL 提取格式族（仅扩展名映射）。
 * @param filename 文件名或 URL，可为空。
 * @returns 对应格式族；无法识别返回 undefined。
 */
export function formatFromFilename(filename: string | undefined | null): ModelFormat | undefined {
    if (!filename) return undefined;
    return normalizeModelFormat(filename);
}

/** 内容格式识别选项。 */
export interface FormatDetectionOptions {
    /** 显式指定的格式（优先级最高）。 */
    format?: string;
    /** 文件名/URL（用于扩展名回退）。 */
    filename?: string;
}

/**
 * 通过前 512 字节中的 NUL 与控制字符占比，粗略判断内容是否更像文本。
 * @param bytes 待检查的字节数据。
 * @returns 是否更可能是文本。
 */
function isProbablyText(bytes: Uint8Array): boolean {
    const sample = Math.min(bytes.length, 512);
    let suspicious = 0;
    for (let i = 0; i < sample; i++) {
        const b = bytes[i];
        if (b === 0) return false;
        if (b < 7 || (b > 13 && b < 32)) suspicious++;
    }
    return suspicious <= sample * 0.02;
}

/**
 * 识别以 ASCII "ply" 头开头的 PLY（含二进制 PLY）。
 * 不能复用 isProbablyText：短头部（常见 < 200 字节）后的二进制顶点数据往往在
 * 前 512 字节内就包含 NUL，从而被文本启发式拒绝。这里只扫描头部，确认
 * 存在结束行标记后再判定为 ply。
 * @param bytes 候选模型字节。
 * @returns 是否以 PLY 头开头并包含 end_header 标记。
 */
function looksLikePlyHeader(bytes: Uint8Array): boolean {
    if (bytes.length < 4 || !startsWithAscii(bytes, "ply")) return false;
    const next = bytes[3];
    if (next !== 0x20 && next !== 0x09 && next !== 0x0a && next !== 0x0d) return false;
    const limit = Math.min(bytes.length, 1024 * 1024);
    const marker = "end_header";
    outer: for (let i = 0; i + marker.length <= limit; i++) {
        for (let j = 0; j < marker.length; j++) {
            if (bytes[i + j] !== marker.charCodeAt(j)) continue outer;
        }
        return true;
    }
    return false;
}

/**
 * 跳过 BOM/空白/XML 声明/注释/DOCTYPE 后返回根元素本地名（大写）。
 * @param source XML 源文本。
 * @returns 根元素的本地名（大写）；无法确定时返回 undefined。
 */
function findXmlRootLocalName(source: string): string | undefined {
    let pos = source.charCodeAt(0) === 0xfeff ? 1 : 0;
    const len = source.length;
    while (pos < len) {
        while (pos < len && /\s/.test(source[pos])) pos++;
        if (source.startsWith("<?", pos)) {
            const end = source.indexOf("?>", pos + 2);
            if (end < 0) return undefined;
            pos = end + 2;
            continue;
        }
        if (source.startsWith("<!--", pos)) {
            const end = source.indexOf("-->", pos + 4);
            if (end < 0) return undefined;
            pos = end + 3;
            continue;
        }
        if (source.startsWith("<!", pos)) {
            // DOCTYPE 或其他声明：跳过内部子集、引号、注释与 PI
            let i = pos + 2, bracket = 0, quote = "";
            for (; i < len; i++) {
                const ch = source[i];
                if (quote) { if (ch === quote) quote = ""; }
                else if (source.startsWith("<!--", i)) {
                    const endComment = source.indexOf("-->", i + 4);
                    if (endComment < 0) return undefined;
                    i = endComment + 2;
                } else if (source.startsWith("<?", i)) {
                    const endPi = source.indexOf("?>", i + 2);
                    if (endPi < 0) return undefined;
                    i = endPi + 1;
                }
                else if (ch === "\"" || ch === "'") quote = ch;
                else if (ch === "[") bracket++;
                else if (ch === "]") { if (bracket > 0) bracket--; }
                else if (ch === ">" && bracket === 0) break;
            }
            if (i >= len) return undefined;
            pos = i + 1;
            continue;
        }
        if (source[pos] === "<" && source[pos + 1] !== "/" && source[pos + 1] !== "!") {
            const start = pos + 1;
            let end = start;
            while (end < len && /[^\s/>]/.test(source[end])) end++;
            const name = source.slice(start, end);
            const colon = name.lastIndexOf(":");
            return (colon >= 0 ? name.slice(colon + 1) : name).toUpperCase();
        }
        return undefined;
    }
    return undefined;
}

/**
 * 根据 ZIP 目录、mimetype 与 OPC 关系文件识别 USDZ 或 3MF 容器。
 * @param bytes ZIP 文件字节。
 * @param filenameHint 可选的文件名提示，用于目录特征不足时回退。
 * @returns 识别出的格式族；不是受支持的 ZIP 模型时返回 undefined。
 */
function detectZipFormat(bytes: Uint8Array, filenameHint?: string): ModelFormat | undefined {
    let zip: ZipReader | undefined;
    try {
        zip = new ZipReader(bytes, { maxEntryBytes: 1024 * 1024 });
        const names = zip.list().map(entry => entry.name.toLowerCase());
        if (names.includes("mimetype") && zip.has("mimetype")) {
            const mime = zip.readText("mimetype").trim().toLowerCase();
            if (mime === "model/vnd.usdz+zip" || mime.includes("usdz")) return "usd";
        }
        if (names.some(name => name.endsWith(".usd") || name.endsWith(".usda") || name.endsWith(".usdc"))) return "usd";
        if (zip.has("_rels/.rels")) {
            const rels = zip.readText("_rels/.rels").toLowerCase();
            if (rels.includes("3dmodel") || rels.includes("3dmanufacturing")) return "3mf";
        }
        if (names.includes("3d/3dmodel.model")) return "3mf";
    } catch {
        return undefined;
    } finally {
        zip?.close();
    }
    const filenameFormat = formatFromFilename(filenameHint);
    return filenameFormat === "3mf" || filenameFormat === "usd" ? filenameFormat : undefined;
}

/**
 * 跳过 JSON 空白字符，返回下一个非空白字符的下标。
 * @param text JSON 文本。
 * @param index 起始下标。
 * @returns 跳过空白后的下标。
 */
function skipJsonWhitespace(text: string, index: number): number {
    while (index < text.length) {
        const c = text.charCodeAt(index);
        if (c === 32 || c === 9 || c === 10 || c === 13) index++;
        else break;
    }
    return index;
}

/**
 * 跳过位于 index 处的 JSON 字符串字面量，返回结束引号之后的下标。
 * @param text JSON 文本。
 * @param index 起始引号的下标。
 * @returns 字符串字面量结束后的下标。
 */
function skipJsonString(text: string, index: number): number {
    // index 指向起始引号
    let i = index + 1;
    while (i < text.length) {
        const c = text.charCodeAt(i);
        if (c === 92) { i += 2; continue; } // 反斜杠转义
        if (c === 34) return i + 1;
        i++;
    }
    return i;
}

/**
 * 跳过一个 JSON 值（字符串、对象、数组或原始标记），返回其后的下标。
 * @param text JSON 文本。
 * @param index 值的起始下标。
 * @returns 该值结束后的下标。
 */
function skipJsonValue(text: string, index: number): number {
    let i = skipJsonWhitespace(text, index);
    if (i >= text.length) return i;
    const c = text.charCodeAt(i);
    if (c === 34) return skipJsonString(text, i);
    if (c === 123 || c === 91) { // '{' 或 '['
        const stack: number[] = [c === 123 ? 125 : 93];
        i++;
        while (i < text.length && stack.length > 0) {
            const ch = text.charCodeAt(i);
            if (ch === 34) { i = skipJsonString(text, i); continue; }
            if (ch === 123) stack.push(125);
            else if (ch === 91) stack.push(93);
            else if (ch === stack[stack.length - 1]) stack.pop();
            i++;
        }
        return i;
    }
    while (i < text.length) {
        const ch = text.charCodeAt(i);
        if (ch === 44 || ch === 125 || ch === 93) break;
        i++;
    }
    return i;
}

/**
 * 轻量扫描 JSON 顶层键，避免对大 glTF 做完整 JSON.parse（检测阶段只关心 asset 键）。
 * @param text JSON 文本。
 * @returns 顶层对象是否包含 asset 键。
 */
function looksLikeGltfJson(text: string): boolean {
    let i = skipJsonWhitespace(text, 0);
    if (text.charCodeAt(i) !== 123) return false;
    i++;
    let hasAsset = false;
    while (i < text.length) {
        i = skipJsonWhitespace(text, i);
        if (i >= text.length) break;
        const c = text.charCodeAt(i);
        if (c === 125) break;
        if (c === 44) { i++; continue; }
        if (c !== 34) return false;
        const keyEnd = skipJsonString(text, i);
        if (text.charCodeAt(keyEnd - 1) !== 34) return false;
        const key = text.slice(i + 1, keyEnd - 1);
        i = skipJsonWhitespace(text, keyEnd);
        if (text.charCodeAt(i) !== 58) return false; // ':'
        i = skipJsonValue(text, i + 1);
        if (key === "asset") hasAsset = true;
    }
    // 只有 asset.version 的最小合法 glTF 没有几何/缓冲键，也应按 gltf 识别。
    return hasAsset;
}

/**
 * 根据文本头与结构特征识别模型格式。
 * @param text 已解码的文本内容。
 * @returns 识别出的格式族；无法识别返回 undefined。
 */
function detectTextFormat(text: string): ModelFormat | undefined {
    const stripped = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    const trimmed = stripped.trimStart();
    if (!trimmed) return undefined;
    if (/^ISO-10303-21\s*;/i.test(trimmed)) return "step";
    if (/^ply\s*(?:\r?\n|$)/.test(trimmed)) return "ply";
    if (/^#(?:usda|sdf)\b/i.test(trimmed)) return "usd";
    if (/^<\?xml\b/i.test(trimmed) || trimmed.startsWith("<")) {
        if (findXmlRootLocalName(stripped) === "COLLADA") return "dae";
        // 其他 XML 不是受支持的模型格式
        return undefined;
    }
    if (trimmed.startsWith("{")) {
        if (looksLikeGltfJson(stripped)) return "gltf";
    }
    if (/^;?\s*FBXHeaderExtension\b/i.test(trimmed) || /^; FBX\b/i.test(trimmed)) return "fbx";
    if (/^solid(?:\s|$)/i.test(trimmed) && /\b(?:facet|endsolid)\b/i.test(stripped.slice(0, 65536))) return "stl";
    // IGES 固定 80 列文本：每行第 73 列（索引 72）为分节字母 S/G/D/P/T。
    let sawStart = false, sawGlobal = false, sawDirectory = false;
    let lineStart = 0;
    const totalLen = stripped.length;
    while (lineStart < totalLen) {
        let lineEnd = stripped.indexOf("\n", lineStart);
        if (lineEnd < 0) lineEnd = totalLen;
        let contentEnd = lineEnd;
        if (contentEnd > lineStart && stripped.charCodeAt(contentEnd - 1) === 13) contentEnd--;
        if (contentEnd - lineStart > 72) {
            const section = stripped[lineStart + 72];
            if (section === "S") sawStart = true;
            else if (section === "G") sawGlobal = true;
            else if (section === "D") sawDirectory = true;
            if (sawStart && (sawGlobal || sawDirectory)) return "iges";
        }
        if (lineEnd >= totalLen) break;
        lineStart = lineEnd + 1;
    }
    // OBJ 文本特征：含顶点与面/对象/材质语句
    const objProbe = stripped.slice(0, 200000);
    if (/^\s*v\s+[+-]?\d/im.test(objProbe) && /^(?:\s*(?:f|o|g|usemtl|mtllib|vt|vn)\b)/im.test(objProbe)) return "obj";
    return undefined;
}

/**
 * 通过显式格式、内容魔数/文本特征、文件名扩展名推断模型格式。
 * 格式族结果：gltf/glb 区分；USD 系列统一返回 "usd"；STP/IGS 归一为 step/iges。
 * @param content 模型内容（文本或二进制）。
 * @param options 显式格式与文件名提示。
 * @returns 识别出的格式族；无法识别返回 undefined。
 */
export function detectModelFormat(
    content: string | ArrayBuffer | ArrayBufferView,
    options: FormatDetectionOptions = {}
): ModelFormat | undefined {
    if (options.format) {
        return normalizeModelFormat(options.format);
    }
    const filenameFormat = formatFromFilename(options.filename);
    if (typeof content === "string") {
        return detectTextFormat(content) ?? filenameFormat;
    }
    const bytes = toUint8Array(content);
    if (bytes.length === 0) return filenameFormat;

    // 魔数优先
    if (startsWithAscii(bytes, "glTF")) return "glb";
    if (startsWithAscii(bytes, "Kaydara FBX Binary  \x00")) return "fbx";
    if (startsWithAscii(bytes, "PXR-USDC")) return "usd";
    if (looksLikePlyHeader(bytes)) return "ply";
    if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07)) {
        const zipFormat = detectZipFormat(bytes, options.filename);
        if (zipFormat) return zipFormat;
    }
    // 3DS 主 chunk：0x4D4D + 合法长度
    if (bytes.length >= 6 && bytes[0] === 0x4d && bytes[1] === 0x4d) {
        const total = bytes[2] | (bytes[3] << 8) | (bytes[4] << 16) | (bytes[5] << 24);
        if (total >= 6 && total <= bytes.length) return "3ds";
    }
    // 二进制 STL：84 + count * 50
    if (bytes.length >= 84) {
        const count = (bytes[80] | (bytes[81] << 8) | (bytes[82] << 16) | (bytes[83] << 24)) >>> 0;
        // 84 字节 + count=0 是合法的空二进制 STL；二进制 STL 头不要求以 "solid" 开头。
        const emptyBinaryStl = count === 0 && bytes.length === 84;
        if ((count > 0 && 84 + count * 50 === bytes.length) || emptyBinaryStl) return "stl";
    }
    // 文本内容
    if (isProbablyText(bytes)) {
        const limit = 64 * 1024 * 1024;
        const text = decodeText(bytes.length > limit ? bytes.subarray(0, limit) : bytes);
        const textFormat = detectTextFormat(text);
        if (textFormat) return textFormat;
    }
    // 扩展名回退（如 .stl 二进制、.3mf 等）
    if (filenameFormat) return filenameFormat;
    return undefined;
}
