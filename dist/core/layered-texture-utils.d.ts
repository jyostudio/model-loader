import type { LayeredTexture, TextureMap } from "./model";
/** 解析后的有效纹理层。 */
export interface ResolvedLayeredTexture {
    /** 对应的叶纹理贴图。 */
    texture: TextureMap;
    /** 该层使用的混合模式名称。 */
    blendMode?: string;
    /** 该层的 Alpha 权重（0-1）。 */
    alpha?: number;
    /** 该层在分层纹理树中的嵌套深度。 */
    depth: number;
}
/** 解码后的 RGBA 图像数据。 */
export interface LayeredTextureImage {
    /** 图像宽度（像素）。 */
    width: number;
    /** 图像高度（像素）。 */
    height: number;
    /** 按行优先排列的 RGBA 像素数据，每个通道占一个字节。 */
    data: Uint8ClampedArray;
}
/** 分层纹理描述求值工具（将嵌套 LayeredTexture 展开为有序有效层）。 */
export declare class LayeredTextureUtils {
    /**
     * 展开分层纹理树，按连接顺序返回叶纹理及其所在节点记录的混合模式与 Alpha。
     * @param layered 待展开的分层纹理描述；未提供时返回空数组。
     * @returns 按连接顺序排列的叶纹理层。
     */
    static resolve(layered: LayeredTexture | undefined): ResolvedLayeredTexture[];
    /**
     * 将分层纹理合成为 RGBA 像素数据（调用方提供已解码的纹理图像）。
     * @param layered 待合成的分层纹理描述。
     * @param resolveImage 解码或查找单张纹理图像的回调；无法获取时返回 `undefined`。
     * @param width 可选的输出宽度；省略时取第一张可用图像的宽度。
     * @param height 可选的输出高度；省略时取第一张可用图像的高度。
     * @returns 合成后的 RGBA 图像；没有可用图像或输出尺寸无效时返回 `null`。
     */
    static composite(layered: LayeredTexture | undefined, resolveImage: (texture: TextureMap) => LayeredTextureImage | undefined, width?: number, height?: number): LayeredTextureImage | null;
}
export default LayeredTextureUtils;
