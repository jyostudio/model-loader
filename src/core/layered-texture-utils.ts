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
export class LayeredTextureUtils {
    /**
     * 展开分层纹理树，按连接顺序返回叶纹理及其所在节点记录的混合模式与 Alpha。
     * @param layered 待展开的分层纹理描述；未提供时返回空数组。
     * @returns 按连接顺序排列的叶纹理层。
     */
    public static resolve(layered: LayeredTexture | undefined): ResolvedLayeredTexture[] {
        const layers: ResolvedLayeredTexture[] = [];
        const visit =
            /**
             * 深度优先访问分层纹理节点，并把其叶纹理追加到结果。
             * @param node 当前访问的分层纹理节点。
             * @param depth 当前节点在树中的嵌套深度。
             */
        (node: LayeredTexture | undefined, depth: number): void => {
            if (!node) return;
            const modes = node.blendModeNames ?? node.blendModes?.map(String);
            const alphas = node.alpha;
            const childIds = new Set((node.children || []).map(c => c.id));
            const childrenById = new Map((node.children || []).map(c => [c.id, c]));
            let index = 0;
            // 优先按嵌套 children 顺序展开，若没有 children 则按 textures 平铺
            if (node.children && node.children.length > 0) {
                for (const child of node.children) {
                    if (child.textures?.length === 0) continue;
                    visit(child, depth + 1);
                }
            }
            for (const texture of node.textures || []) {
                // 已经在子层中展开过的纹理不重复加入（按对象引用近似）
                const inChild = (node.children || []).some(c => (c.textures || []).includes(texture));
                if (inChild) continue;
                layers.push({
                    texture,
                    blendMode: modes?.[index],
                    alpha: alphas?.[index],
                    depth
                });
                index++;
            }
        };
        visit(layered, 0);
        return layers;
    }

    /**
     * 将分层纹理合成为 RGBA 像素数据（调用方提供已解码的纹理图像）。
     * @param layered 待合成的分层纹理描述。
     * @param resolveImage 解码或查找单张纹理图像的回调；无法获取时返回 `undefined`。
     * @param width 可选的输出宽度；省略时取第一张可用图像的宽度。
     * @param height 可选的输出高度；省略时取第一张可用图像的高度。
     * @returns 合成后的 RGBA 图像；没有可用图像或输出尺寸无效时返回 `null`。
     */
    public static composite(
        layered: LayeredTexture | undefined,
        resolveImage: (texture: TextureMap) => LayeredTextureImage | undefined,
        width?: number,
        height?: number
    ): LayeredTextureImage | null {
        const layers = this.resolve(layered);
        const firstImage = layers.map(l => resolveImage(l.texture)).find(Boolean);
        const w = width ?? firstImage?.width ?? 0;
        const h = height ?? firstImage?.height ?? 0;
        if (w <= 0 || h <= 0) return null;
        const out = new Uint8ClampedArray(w * h * 4);
        for (const layer of layers) {
            const img = resolveImage(layer.texture);
            if (!img) continue;
            const layerAlpha = layer.alpha === undefined ? 1 : Math.max(0, Math.min(1, layer.alpha));
            const mode = (layer.blendMode || "Translucent").toLowerCase();
            const copyW = Math.min(w, img.width), copyH = Math.min(h, img.height);
            for (let y = 0; y < copyH; y++) {
                for (let x = 0; x < copyW; x++) {
                    const si = (y * img.width + x) * 4;
                    const di = (y * w + x) * 4;
                    const sa = (img.data[si + 3] / 255) * layerAlpha;
                    if (sa <= 0) continue;
                    const sr = img.data[si], sg = img.data[si + 1], sb = img.data[si + 2];
                    const dr = out[di], dg = out[di + 1], db = out[di + 2], da = out[di + 3] / 255;
                    const blend =
                        /**
                         * 按当前层的混合模式混合一个颜色通道。
                         * @param s 源通道值（0-255）。
                         * @param d 目标通道当前值（0-255）。
                         * @returns 混合后的通道值。
                         */
                    (s: number, d: number): number => {
                        if (mode.includes("add")) return Math.min(255, d + s * sa);
                        if (mode.includes("modulate2")) return Math.min(255, d * (2 * s / 255) * sa + d * (1 - sa));
                        if (mode.includes("modulate")) return d * (s / 255) * sa + d * (1 - sa);
                        if (mode.includes("realistic")) return (d + s - d * s / 255) * sa + d * (1 - sa);
                        return s * sa + d * (1 - sa); // 半透明模式：默认按 source-over 规则混合。
                    };
                    out[di] = blend(sr, dr);
                    out[di + 1] = blend(sg, dg);
                    out[di + 2] = blend(sb, db);
                    out[di + 3] = Math.round((sa + da * (1 - sa)) * 255);
                }
            }
        }
        return { width: w, height: h, data: out };
    }
}

export default LayeredTextureUtils;
