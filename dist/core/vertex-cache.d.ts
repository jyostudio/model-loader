import type { Mesh } from "./model";
/** 解析后的顶点缓存数据（每帧为连续 xyz Float32Array）。 */
export interface VertexCacheData {
    /** 缓存包含的顶点数。 */
    vertexCount: number;
    /** 起始帧（浮点帧号）。 */
    startFrame: number;
    /** 采样步长（帧）。 */
    sampleRate: number;
    /** 每帧位置数据，长度 = vertexCount * 3。 */
    samples: Float32Array[];
}
/** 顶点缓存文件解析工具（PC2 文本/二进制与 Maya IFF .mc 基础通道）。 */
export declare class VertexCacheUtils {
    /**
     * 解析 PC2 或 Maya .mc 缓存。
     * @param input 缓存文本、`ArrayBuffer` 或字节视图。
     * @returns 解析得到的顶点缓存；无法识别或数据不足时返回 `null`。
     */
    static parse(input: ArrayBuffer | ArrayBufferView | string): VertexCacheData | null;
    /**
     * 解析 PC2 文本格式。
     * @param text PC2 文本内容。
     * @returns 解析得到的顶点缓存；头部无效或没有完整采样帧时返回 `null`。
     */
    static parsePC2Text(text: string): VertexCacheData | null;
    /**
     * 解析 PC2 二进制格式。
     * @param bytes 原始 PC2 字节数据。
     * @returns 解析得到的顶点缓存；头部无效或没有完整采样帧时返回 `null`。
     */
    static parsePC2Binary(bytes: Uint8Array): VertexCacheData | null;
    /**
     * 基础 Maya IFF .mc 缓存扫描器：提取通道名称与 DVCA/DVCC 浮点数据。
     * @param bytes 原始 Maya 缓存字节数据。
     * @returns 解析得到的位置缓存；未找到有效位置通道时返回 `null`。
     */
    static parseMayaCache(bytes: Uint8Array): VertexCacheData | null;
    /**
     * 将某帧位置应用到网格顶点（长度不匹配时返回 false）。
     * @param mesh 待更新的网格；顶点位置会被覆盖，第四个分量重置为 1。
     * @param cache 提供采样帧的顶点缓存。
     * @param frameIndex 要应用的帧索引，默认为 0；越界时会钳制到有效范围。
     * @returns 是否成功应用该帧；缺少顶点数据、没有采样帧，或该帧长度不足以覆盖网格全部顶点时返回 `false`。
     */
    static applyToMesh(mesh: Mesh, cache: VertexCacheData, frameIndex?: number): boolean;
}
export default VertexCacheUtils;
