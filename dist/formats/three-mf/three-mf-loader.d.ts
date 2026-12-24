import { type Model } from "../../core/model.js";
import { type ThreeMFLoadOptions } from "./three-mf-crypto.js";
import { type SliceFillRule } from "./three-mf-slice.js";
export type { ThreeMFKeyMaterial, ThreeMFKeyStoreConsumerInput, ThreeMFLoadOptions, ThreeMFSecureContentOptions, ThreeMFSecureKeyStore, SecureContentMetadata } from "./three-mf-crypto.js";
export { SECURE_CONTENT_NAMESPACE, bytesToBase64 } from "./three-mf-crypto.js";
export { decodeImageData, decodePng, encodePngRgba, sampleDecodedImage, type DecodedImage, type ImageSampleOptions, type RgbaSample } from "./three-mf-image.js";
export { triangulateSliceRings, type SliceFillResult, type SliceFillRule, type SliceFillTriangle, type SliceRing2D } from "./three-mf-slice.js";
export { inflateRaw, zlibInflate, zlibStore } from "../../utils/inflate.js";
/** Beam Lattice 三角化/裁剪/替代网格选项。 */
export interface ThreeMFBeamLatticeOptions {
    /** 是否执行 clippingmode=inside/outside 的 CSG 裁剪（默认 true；false 时保留未裁剪几何并记录 metadata）。 */
    clipping?: boolean;
    /** 存在 representationmesh 时是否以替代网格替换 lattice 几何（默认 true；false 时仍三角化 lattice）。 */
    useRepresentationMesh?: boolean;
    /** 弦高误差（模型单位）；优先于 beamlattice precision 属性。 */
    precision?: number;
    /** 固定径向分段数；默认 "auto" 按弦高自适应。 */
    radialSegments?: number | "auto";
    /** 固定球环数（整球）；默认按弦高自适应。 */
    sphereRings?: number | "auto";
    /** 固定半球环数；默认按弦高自适应。 */
    hemisphereRings?: number | "auto";
    /** 是否启用自适应细分（默认 true；false 回退 12/6/4 固定分段）。 */
    adaptive?: boolean;
    /** 自适应细分允许的最小径向分段数（默认 6，下限 3）。 */
    minRadialSegments?: number;
    /** 径向分段数的上限（默认 256）。 */
    maxRadialSegments?: number;
    /** 整球纬向环数的上限（默认 128）。 */
    maxSphereRings?: number;
    /** 半球纬向环数的上限（默认 128）。 */
    maxHemisphereRings?: number;
}
/** ThreeMFLoader 专属选项（仍兼容通用 ModelLoadOptions）。 */
export interface ThreeMFLoaderOptions extends ThreeMFLoadOptions {
    /** Beam Lattice 精度/裁剪/representationmesh 选项。 */
    beamLattice?: ThreeMFBeamLatticeOptions;
    /** 是否生成 slice 多边形填充三角面（默认 true；support 类型对象按规范不填充）。 */
    sliceFill?: boolean;
    /** slice 填充规则（默认 positive，按 3MF Core Positive fill rule）。 */
    sliceFillRule?: SliceFillRule;
    /** slice 三角化后端（默认 auto：简单多环用 earcut，自交/重叠用 arrangement）。 */
    sliceTriangulation?: "auto" | "earcut" | "arrangement";
    /** 期望的 Production Alternatives modelresolution（默认 auto：优先 fullres）。 */
    modelResolution?: "auto" | "fullres" | "lowres" | "obfuscated";
    /** 是否自动选择 pa:alternative（默认 true；false 时忽略 alternatives 仅使用封闭对象）。 */
    useAlternatives?: boolean;
    /** 显式 modelResolution 无匹配时是否回退到其它分辨率（默认 false：抛明确错误）。 */
    allowResolutionFallback?: boolean;
    /** 是否解码纹理并生成 multiproperties 逐像素合成纹理（默认 true）。 */
    decodeTextures?: boolean;
    /** 是否生成 multiproperties 合成纹理 PNG 字节（默认 true；false 时仅采样标量颜色/alpha）。 */
    bakeMultiPropertiesTextures?: boolean;
    /** 合成纹理最大边长（默认 256，按比例缩小）。 */
    maxBakedTextureSize?: number;
    /** 图像解码最大像素数限制（默认 64M）。 */
    maxImagePixels?: number;
    /** 是否解析 Triangle Sets 扩展（默认 true）。 */
    parseTriangleSets?: boolean;
}
export declare class ThreeMFLoader {
    /**
     * 同步解析 3MF（ZIP/OPC）二进制内容。
     * @param content ZIP 包二进制。
     * @param options 加载选项（name 可覆盖模型名称）。
     */
    parse(content: string | ArrayBuffer | ArrayBufferView, options?: ThreeMFLoaderOptions): Model;
    /**
     * 通过通用资源解析器读取并解析 3MF 文件。
     * 尊重 options.name / baseUrl / signal / fetch / resources / resourceLoader。
     * @param url 3MF 资源 URL 或路径。
     * @param [options] 加载选项（可选）。
     */
    load(url: string, options?: ThreeMFLoaderOptions): Promise<Model>;
}
