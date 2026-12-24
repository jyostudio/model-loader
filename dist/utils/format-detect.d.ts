/**
 * 模型格式扩展名映射与内容特征识别（不依赖具体加载器，避免循环依赖）。
 */
import type { ModelFormat } from "../core/load-options.js";
/**
 * 从文件名/URL/选项格式字符串规范化出格式族；无法识别返回 undefined。
 * @param input 显式格式、文件名或 URL，可为空。
 * @returns 规范化后的格式族；无法识别返回 undefined。
 */
export declare function normalizeModelFormat(input: string | undefined | null): ModelFormat | undefined;
/**
 * 从文件名/URL 提取格式族（仅扩展名映射）。
 * @param filename 文件名或 URL，可为空。
 * @returns 对应格式族；无法识别返回 undefined。
 */
export declare function formatFromFilename(filename: string | undefined | null): ModelFormat | undefined;
/** 内容格式识别选项。 */
export interface FormatDetectionOptions {
    /** 显式指定的格式（优先级最高）。 */
    format?: string;
    /** 文件名/URL（用于扩展名回退）。 */
    filename?: string;
}
/**
 * 通过显式格式、内容魔数/文本特征、文件名扩展名推断模型格式。
 * 格式族结果：gltf/glb 区分；USD 系列统一返回 "usd"；STP/IGS 归一为 step/iges。
 * @param content 模型内容（文本或二进制）。
 * @param options 显式格式与文件名提示。
 * @returns 识别出的格式族；无法识别返回 undefined。
 */
export declare function detectModelFormat(content: string | ArrayBuffer | ArrayBufferView, options?: FormatDetectionOptions): ModelFormat | undefined;
