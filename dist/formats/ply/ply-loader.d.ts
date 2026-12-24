import { type Model } from "../../core/model.js";
import type { ModelLoadOptions } from "../../core/load-options.js";
/** PLY 文件头声明的编码。 */
export type PLYEncoding = "ascii" | "binary_little_endian" | "binary_big_endian";
/** PLY 属性元数据表项。 */
export interface PLYPropertyMetadata {
    /** 属性在文件中的原始名称。 */
    name: string;
    /** 声明的类型名；list 属性固定为 "list"。 */
    type: string;
    /** 该属性是否为 list 属性。 */
    list: boolean;
    /** list 属性的计数类型名（仅 list 属性存在）。 */
    countType?: string;
    /** list 属性的元素类型名（仅 list 属性存在）。 */
    itemType?: string;
}
/** PLY element 元数据表项。 */
export interface PLYElementMetadata {
    /** element 在文件中的原始名称。 */
    name: string;
    /** 该 element 声明的记录数量。 */
    count: number;
    /** 该 element 内各属性的元数据列表。 */
    properties: PLYPropertyMetadata[];
}
/** PLY 模型 metadata 的稳定字段说明。 */
export interface PLYMetadata {
    /** 模型格式标识，固定为 "ply"。 */
    format: "ply";
    /** 文件头声明的 PLY 版本。 */
    version: string;
    /** 文件编码：ASCII、小端二进制或大端二进制。 */
    encoding: PLYEncoding;
    /** 文件头中的 comment 行文本列表。 */
    comments: string[];
    /** 文件头中的 obj_info 行文本列表。 */
    objInfo: string[];
    /** 文件头声明的 element 元数据列表。 */
    elements: PLYElementMetadata[];
    /** 读取到的顶点数量。 */
    vertexCount: number;
    /** 读取到的面数量。 */
    faceCount: number;
    /** 读取到的边数量。 */
    edgeCount: number;
    /** 根据实际数据判定的几何类型。 */
    geometryType: "mesh" | "pointCloud" | "line";
    /** 是否包含顶点法线。 */
    hasVertexNormals: boolean;
    /** 是否包含顶点 UV。 */
    hasVertexUVs: boolean;
    /** 是否包含顶点颜色。 */
    hasVertexColors: boolean;
    /** 顶点颜色是否带 alpha 通道。 */
    hasVertexAlpha: boolean;
    /** 是否包含逐面法线。 */
    hasFaceNormals: boolean;
    /** 是否包含逐面颜色。 */
    hasFaceColors: boolean;
    /** 是否包含逐面纹理坐标。 */
    hasFaceTexcoords: boolean;
    /** 顶点颜色归一化规则；无顶点颜色时为 null。 */
    vertexColorEncoding: string | null;
    /** 面颜色归一化规则；无面颜色时为 null。 */
    faceColorEncoding: string | null;
    /**
     * 颜色归一化规则摘要（兼容字段）：仅一组有颜色时同该组编码；
     * 两组都有颜色且编码一致时同该编码；两组不一致时为 "mixed(vertex=...,face=...)"；
     * 无颜色时为 null。
     */
    colorEncoding: string | null;
    /** 解析过程中记录的警告消息（当前实现不产生警告）。 */
    warnings: string[];
}
/**
 * PLY 加载器：支持 ASCII、binary_little_endian、binary_big_endian，
 * 保留多边形面并支持顶点/面法线、UV、颜色、逐面 texcoord 与边。
 */
export declare class PLYLoader {
    /**
     * 解析 PLY 文本或二进制数据。字符串仅支持 ASCII PLY；二进制请传 ArrayBuffer/ArrayBufferView。
     * @param content PLY 文本或二进制数据。
     * @param options 通用模型加载选项。
     * @returns 解析得到的模型。
     */
    parse(content: string | ArrayBuffer | ArrayBufferView, options?: ModelLoadOptions): Model;
    /**
     * 通过通用资源解析器加载主 PLY 文件（支持 options.fetch/resourceLoader/resources/baseUrl/signal/name）。
     * @param url PLY 文件地址。
     * @param options 通用模型加载选项。
     * @returns 解析得到的模型。
     */
    load(url: string, options?: ModelLoadOptions): Promise<Model>;
}
export default PLYLoader;
