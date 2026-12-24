import type { ModelLoadOptions } from "../../core/load-options.js";
import { type Model } from "../../core/model.js";
/** IGES 程序化曲面参数曲线（pcurve）参数约定。 */
export type IGESPcurveParameterization = "auto" | "normalized" | "native";
/** IGES pcurve 角度单位约定（角度制写出器自动识别/强制）。 */
export type IGESPcurveAngleUnits = "auto" | "radians" | "degrees";
/** 无界几何（110 Form 1/2、144 N1=0）的显示域选项。 */
export interface IGESDisplayDomain {
    /** 无界曲面 u 方向的显式参数域区间（优先于 `unboundedExtent`）。 */
    u?: [number, number];
    /** 无界曲面 v 方向的显式参数域区间（优先于 `unboundedExtent`）。 */
    v?: [number, number];
}
/** CSG 原始体细分精度（可传数字统一缩放，或按实体类型指定）。 */
export interface IGESCsgResolution {
    /** 统一细分倍率（1 = 默认高精度，0.5 = 减半，2 = 加倍）；默认 1。 */
    scale?: number;
    /** 圆柱（154）的圆周细分段数覆盖值。 */
    cylinder?: number;
    /** 圆锥（156）的圆周细分段数覆盖值。 */
    cone?: number;
    /** 球体（158）经度与纬度方向的细分段数覆盖值 `[u, v]`。 */
    sphere?: [number, number];
    /** 环面（160）环向与管截面方向的细分段数覆盖值 `[u, v]`。 */
    torus?: [number, number];
    /** 椭球（168）经度与纬度方向的细分段数覆盖值 `[u, v]`。 */
    ellipsoid?: [number, number];
    /** 旋转体（162）环向细分段数覆盖值。 */
    revolve?: number;
}
/** Binary IGES 非规范 writer 兼容选项。 */
export interface IGESBinaryOptions {
    /** Binary IGES 的字节序覆盖；`auto` 表示自动探测。 */
    endian?: "auto" | "big" | "little";
    /** format 5 相对字节指针宽度（字节）。 */
    pointerWidth?: "auto" | 2 | 3 | 4;
    /** DE 记录 4 字节字节数计数宽度。 */
    recordCountWidth?: "auto" | 3 | 4;
    /** 节/记录对齐填充。 */
    padding?: "auto" | "none" | 2 | 4 | 8;
    /** 控制字节 REPEAT 字段编码：minus-one（规范，数量-1）或 count（非规范直接数量）。 */
    repeatEncoding?: "auto" | "minus-one" | "count";
    /** 实数编码：iges（Appendix H 归一化尾数）或 ieee754。 */
    realEncoding?: "auto" | "iges" | "ieee754";
}
/** IGESLoader 扩展加载选项（在共享 ModelLoadOptions 之上）。 */
export interface IGESLoadOptions extends ModelLoadOptions {
    /** 无界直线/无界曲面的显式显示长度（正值，目录坐标单位）。 */
    unboundedExtent?: number;
    /** unboundedExtent 的别名。 */
    displaySize?: number;
    /** 无界参数曲面的显式参数域（优先于 unboundedExtent）。 */
    domain?: IGESDisplayDomain;
    /** B-Rep 三角网格拓扑修复（默认 true）：焊接/去重/绕序一致/非流形拆分。 */
    repairBrepTopology?: boolean;
    /** B-Rep 顶点焊接容差（绝对坐标单位）；省略按包围盒自动。 */
    brepWeldTolerance?: number;
    /** 程序化曲面 pcurve 参数域约定（默认 auto）。 */
    pcurveParameterization?: IGESPcurveParameterization;
    /** pcurve 角度单位（默认 auto）。 */
    pcurveAngleUnits?: IGESPcurveAngleUnits;
    /** ISOP=1 时交换 pcurve 的 (u,v) 分量（适配非规范写出器）。 */
    pcurveIsoparametricSwap?: boolean;
    /** CSG 原始体细分精度。 */
    csgResolution?: number | IGESCsgResolution;
    /** CSG 自适应精度（按曲率加密；默认 true）。 */
    csgAdaptive?: boolean;
    /** Binary IGES 兼容选项。 */
    binary?: IGESBinaryOptions;
}
/** IGES Model.metadata 稳定字段（其余扩展字段见 README.md）。 */
export interface IGESMetadata {
    /** 模型格式标识，固定为 `iges`。 */
    format: "iges";
    /** IGES 版本名称（如 `5.3` 或标准名称）。 */
    version: string;
    /** 经规范截断后实际采用的版本标志（1..11）。 */
    versionFlag: number;
    /** 源文件 Global 字段声明的原始版本标志（可能越界）。 */
    declaredVersionFlag: number;
    /** 解析得到的规范单位名（如 `inch`、`millimeter`、`custom`、`unknown`）。 */
    unit: string;
    /** 源文件 Global 字段 14 声明的单位标志。 */
    unitFlag: number;
    /** 源文件声明的单位名称文本。 */
    unitName: string;
    /** 单位换算到毫米的倍率；未知自定义单位为 `null`。 */
    unitScaleToMm: number | null;
    /** Global 字段 13 的模型空间比例（仅记录，不缩放坐标）。 */
    modelSpaceScale: number;
    /** 源格式约定的向上轴，IGES 固定为 `Z`。 */
    upAxis: "Z";
    /** 坐标是否保持源数值不做缩放（IGES 恒为 `true`）。 */
    coordinatesUnscaled: boolean;
    /** Global 字段 19 的建模器最小分辨率。 */
    minimumResolution: number;
    /** Global 字段 20 的模型坐标近似最大绝对值。 */
    approximateMaximumCoordinate: number;
    /** 不支持的实体类型号列表（最多保留 128 种）。 */
    unsupportedEntityTypes: number[];
    /** 按实体类型号统计的不支持实体数量。 */
    unsupportedEntityCounts: {
        [type: number]: number;
    };
    /** 不支持的实体总数（不受样本截断影响）。 */
    unsupportedEntityTotal: number;
    /** 按 `type/form` 键统计的已跳过不支持 Form 数量。 */
    skippedFormCounts: {
        [key: string]: number;
    };
    /** 解析与构建告警文本列表（最多保留 64 条）。 */
    warnings: string[];
    /** 解析与构建告警总条数（不受保留条数截断）。 */
    warningCount: number;
    /** 解析与构建限制文本列表（最多保留 64 条）。 */
    limitations: string[];
    /** 解析与构建限制总条数（不受保留条数截断）。 */
    limitationCount: number;
    [key: string]: any;
}
/**
 * IGES 5.3 / 6.0 Fixed ASCII 加载器。
 *
 * - `parse()` 同步解析文本（或按 BOM/UTF-8 解码的二进制输入），返回统一 Model；
 * - `load()` 通过通用资源解析器（fetch / resourceLoader / resolveResource / resources）
 *   读取主文件后调用 `parse()`，支持 options.signal / baseUrl / name。
 */
export declare class IGESLoader {
    /**
     * 解析 IGES 文本或字节输入。
     * @param content IGES 文本、ArrayBuffer 或 ArrayBufferView（UTF-8/UTF-16/Latin-1）。
     * @param options IGES 扩展加载选项（见 IGESLoadOptions）。
     */
    parse(content: string | ArrayBuffer | ArrayBufferView, options?: IGESLoadOptions): Model;
    /**
     * 通过通用资源解析器读取 URL 指向的 IGES 文件并以二进制模式取回原始字节，再统一解码、解析并构建模型；支持 `baseUrl`、`signal` 与自定义资源加载选项。
     * @param url 主 IGES 文件的 URL 或 data URL
     * @param options IGES 扩展加载选项
     */
    load(url: string, options?: IGESLoadOptions): Promise<Model>;
}
export default IGESLoader;
