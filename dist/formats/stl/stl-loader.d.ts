import { type Model } from "../../core/model.js";
import type { ModelLoadOptions } from "../../core/load-options.js";
/** 二进制 STL 属性字的颜色解释方式。 */
export type STLColorConvention = "auto" | "viscam" | "materialise" | "none";
/** STL 加载选项（在通用加载选项上扩展可选的属性颜色解释）。 */
export interface STLLoadOptions extends ModelLoadOptions {
    /**
     * 二进制 STL 每三角属性字的解释方式：
     * - "auto"（默认）：仅在属性字明确符合 VisCAM/SolidView 有效位约定，
     *   或头部含 Materialise Magics 的 COLOR=/MATERIAL= 提示且有效位为 0 时解码；
     * - "viscam" / "materialise"：强制按指定约定解码；
     * - "none"：完全忽略属性字的颜色含义。
     */
    stlColorConvention?: STLColorConvention;
}
/** 单个 ASCII solid 的元数据摘要。 */
export interface STLSolidMetadata {
    /** 该 solid 在文件中的顺序索引（从 0 开始）。 */
    index: number;
    /** solid 名称；文件未声明时使用自动生成的名称。 */
    name: string;
    /** 名称来源：文件中的 solid 声明或自动生成。 */
    nameSource: "solid" | "generated";
    /** 源文件声明的 facet 数（含被跳过的退化面）。 */
    facetCount: number;
    /** 实际写入网格的三角形数。 */
    triangleCount: number;
    /** 因退化零面积而被跳过的三角形数量。 */
    skippedDegenerateTriangles: number;
    /** solid 声明行（已 trim）。 */
    declaration: string;
}
/** STL 模型 metadata 的稳定字段说明。 */
export interface STLMetadata {
    /** 模型格式标识，固定为 "stl"。 */
    format: "stl";
    /** 源文件的编码形式：ASCII 文本或二进制。 */
    encoding: "ascii" | "binary";
    /** 二进制为 80 字节头（去尾部 NUL）；ASCII 为首个 solid 声明行。 */
    header: string;
    /** 各 solid 的名称列表（仅 ASCII）。 */
    solidNames: string[];
    /** 各 solid 的元数据摘要（仅 ASCII）。 */
    solids: STLSolidMetadata[];
    /** 源文件声明的三角形总数。 */
    sourceTriangleCount: number;
    /** 实际写入网格的三角形数量。 */
    triangleCount: number;
    /** 因退化而被跳过的三角形总数。 */
    skippedDegenerateTriangles: number;
    /** 仅二进制存在：84 + count * 50 之后的尾随字节数。 */
    trailingBytes?: number;
    /** 仅二进制存在：非零属性字数量。 */
    nonzeroAttributeWords?: number;
    /** 仅二进制存在：最终采用的颜色约定（未启用颜色时为 null）。 */
    attributeColorConvention?: "viscam" | "materialise" | null;
    /** 仅二进制存在：属性颜色约定的判定来源。 */
    attributeColorSource?: "option" | "detected" | "header" | "none";
    /** 仅二进制存在：应用了属性颜色的三角形数量。 */
    coloredTriangles?: number;
    /** 解析过程中收集的警告消息。 */
    warnings: string[];
    /** 警告消息总数（可能多于实际保留在 warnings 中的条数）。 */
    warningCount: number;
}
/**
 * STL 加载器（ASCII 与二进制，含多 solid、精确去重与可选属性颜色）。
 */
export declare class STLLoader {
    /**
     * 解析 STL 内容。字符串一律按 ASCII STL 文本处理；ArrayBuffer/ArrayBufferView 自动识别 ASCII/二进制。
     * 退化零面积三角面会被跳过并记录在 metadata.warnings/skippedDegenerateTriangles 中。
     * @param content STL 文本或二进制数据。
     * @param options STL 加载选项。
     * @returns 解析得到的模型。
     */
    parse(content: string | ArrayBuffer | ArrayBufferView, options?: STLLoadOptions): Model;
    /**
     * 通过通用资源解析器加载主 STL 文件（支持 options.fetch/resourceLoader/resources/baseUrl/signal/name）。
     * @param url STL 文件地址。
     * @param options STL 加载选项。
     * @returns 解析得到的模型。
     */
    load(url: string, options?: STLLoadOptions): Promise<Model>;
}
export default STLLoader;
