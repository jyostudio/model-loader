import type { ModelLoadOptions } from "../../core/load-options.js";
import type { Model } from "../../core/model.js";
type Rgb = [number, number, number];
type TextureSlot = "diffuseMap" | "diffuseMap2" | "specularMap" | "alphaMap" | "reflectionMap" | "bumpMap" | "specularExponentMap" | "emissiveMap";
/** 3DS 加载选项（在通用 ModelLoadOptions 之上扩展 3DS 专用的时间/单位/轴向解释）。 */
export interface ThreeDSLoadOptions extends ModelLoadOptions {
    /** 帧率（默认 30，3DS 文件本身不存储帧率）。必须为有限正数。 */
    fps?: number;
    /** 统一长度缩放（默认 1）。应用到顶点、平移、相机/灯光位置/范围、morph 增量等。 */
    unitScale?: number;
    /** 目标上轴（默认 "Z"，保留 3DS 源约定）；"Y" 时执行 Z-up → Y-up 旋转： (x,y,z) → (x,z,-y)。 */
    upAxis?: "Z" | "Y";
    /** 显式轴转换开关；省略时由 upAxis === "Y" 决定。 */
    axisConversion?: boolean;
}
export interface MeshMappingInfo {
    /**
     * 0x4170 记录的原始映射类型数值（0 平面、1 柱面、2 球面）。
     */
    mapType: number;
    /**
     * 映射类型的可读名称：planar、cylindrical、spherical 或 unknown。
     */
    mapTypeName: "planar" | "cylindrical" | "spherical" | "unknown";
    /**
     * 映射平铺参数 [u, v]。
     */
    tiling: [number, number];
    /**
     * 映射 icon 在对象空间中的位置。
     */
    position: [number, number, number];
    /**
     * 映射缩放系数。
     */
    scale: number;
    /** 行向量 4×4 矩阵（3DS 4×3 icon 矩阵 + 隐式末列）。 */
    matrix: number[];
    /**
     * 平面映射尺寸 [width, height]。
     */
    planarSize: [number, number];
    /**
     * 柱面映射高度。
     */
    cylinderHeight: number;
}
export interface MeshBoxMapInfo {
    /**
     * 正面（第 1 个面）的材质名。
     */
    front: string;
    /**
     * 背面（第 2 个面）的材质名。
     */
    back: string;
    /**
     * 左面（第 3 个面）的材质名。
     */
    left: string;
    /**
     * 右面（第 4 个面）的材质名。
     */
    right: string;
    /**
     * 顶面（第 5 个面）的材质名。
     */
    top: string;
    /**
     * 底面（第 6 个面）的材质名。
     */
    bottom: string;
    /**
     * 非空的面材质名列表。
     */
    materials: string[];
}
export interface SxpDataRecord {
    /**
     * SXP 数据块的 16 位 chunk ID。
     */
    chunkId: number;
    /**
     * chunk ID 的 0xNNNN 十六进制文本。
     */
    hexId: string;
    /**
     * 该 SXP 数据所属的材质贴图槽位。
     */
    targetSlot: TextureSlot;
    /**
     * SXP 数据用于普通贴图（map）还是 mask（mask）。
     */
    role: "map" | "mask";
    /**
     * 原始数据字节长度。
     */
    byteLength: number;
    /**
     * 原始数据副本（不解释插件内部格式）。
     */
    bytes: Uint8Array;
    /**
     * 标记该数据为插件私有定义，固定为 true。
     */
    pluginDefined: true;
    /**
     * 可打印 ASCII 与数值的预览对象。
     */
    preview: {
        /** 可打印 ASCII 文本预览（前 256 字节均可打印或为 NUL，且去空白后非空时提供）。 */
        ascii?: string;
        /** 前 64 个按小端 float32 解释的数值预览。 */
        floats?: number[];
        /** 前 64 个按小端 uint32 解释的数值预览。 */
        dwords?: number[];
    };
}
export interface EditorLightSpotRecord {
    /**
     * 聚光灯照射目标位置。
     */
    target: [number, number, number];
    /**
     * 热点角（度）。
     */
    hotspot: number;
    /**
     * 衰减角（度）。
     */
    falloff: number;
    /**
     * 是否启用光线追踪阴影。
     */
    rayShadows: boolean;
    /**
     * 是否投射阴影（0x4630）。
     */
    castShadows: boolean;
    /**
     * 局部阴影参数（bias/filter/mapSize）。
     */
    localShadow?: {
        /** 阴影深度偏移（bias）。 */
        bias: number;
        /** 阴影滤波大小。 */
        filter: number;
        /** 阴影贴图尺寸。 */
        mapSize: number;
    };
    /**
     * 是否显示光锥。
     */
    seeCone: boolean;
    /**
     * 聚光灯是否使用矩形光斑。
     */
    rectangular: boolean;
    /**
     * 是否允许光斑超出衰减范围。
     */
    overshoot: boolean;
    /**
     * 投影贴图文件名。
     */
    projector?: string;
    /**
     * 聚光灯绕视线的滚转角度。
     */
    roll: number;
    /**
     * 聚光灯纵横比。
     */
    aspect?: number;
    /**
     * 光线追踪阴影偏移。
     */
    rayBias?: number;
}
export interface EditorLightRecord {
    /**
     * 灯光在编辑器对象中的顺序索引。
     */
    objectIndex: number;
    /**
     * 灯光对象名。
     */
    name: string;
    /**
     * 灯光位置（源坐标与单位）。
     */
    position: [number, number, number];
    /**
     * 灯光 RGB 颜色（0..1）。
     */
    color: Rgb;
    /**
     * 灯光是否关闭。
     */
    off: boolean;
    /**
     * 是否启用衰减。
     */
    attenuation: boolean;
    /**
     * 0x4625 衰减数值（块内带 float 时提供）。
     */
    attenuationValue?: number;
    /**
     * 不参与照明的对象名列表。
     */
    exclude: string[];
    /**
     * 内衰减范围。
     */
    innerRange?: number;
    /**
     * 外衰减范围。
     */
    outerRange?: number;
    /**
     * 灯光强度倍增系数。
     */
    multiplier?: number;
    /**
     * 聚光灯参数（仅聚光灯提供）。
     */
    spotlight?: EditorLightSpotRecord;
    /**
     * 编辑器隐藏标志（0x4010）。
     */
    editorHidden: boolean;
    /**
     * 解析到的对象标志名称列表。
     */
    objectFlags: string[];
}
export interface EditorCameraRecord {
    /**
     * 相机在编辑器对象中的顺序索引。
     */
    objectIndex: number;
    /**
     * 相机对象名。
     */
    name: string;
    /**
     * 相机位置（源坐标与单位）。
     */
    position: [number, number, number];
    /**
     * 相机观察目标位置。
     */
    target: [number, number, number];
    /**
     * 相机绕视线的滚转角度（editor.bank）。
     */
    bank: number;
    /**
     * 镜头焦距（3DS 单位）。
     */
    lens: number;
    /**
     * 由 lens 换算的视场角（2400 / |lens|，lens=0 时为 45）。
     */
    fov: number;
    /**
     * 是否显示视锥。
     */
    seeCone: boolean;
    /**
     * 近裁剪范围。
     */
    nearRange?: number;
    /**
     * 远裁剪范围。
     */
    farRange?: number;
    /**
     * 编辑器隐藏标志。
     */
    editorHidden: boolean;
    /**
     * 解析到的对象标志名称列表。
     */
    objectFlags: string[];
}
export declare class ThreeDSLoader {
    /**
     * 同步解析 3DS 二进制内容（支持带非零 byteOffset 的 ArrayBufferView），并使用 resources/resolveResource 同步解析贴图。
     * @param content 3DS 二进制内容。
     * @param [options] 加载选项（name 可覆盖模型名称）。
     * @returns 解析得到的 Model。
     */
    parse(content: string | ArrayBuffer | ArrayBufferView, options?: ThreeDSLoadOptions): Model;
    /**
     * 通过通用资源解析器读取并解析 3DS 文件，再异步预取外部贴图。
     * @param url 主文件 URL 或路径。
     * @param [options] 加载选项（name、baseUrl、signal、fetch、resources、resourceLoader 等）。
     * @returns Promise，兑现为解析后的 Model。
     */
    load(url: string, options?: ThreeDSLoadOptions): Promise<Model>;
}
export {};
