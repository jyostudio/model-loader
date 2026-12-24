import { type Material } from "../../core/index.js";
/**
 * MTL 文件加载器。
 */
export declare class MTLLoader {
    #private;
    /**
     * 结构化构造函数。
     * @returns MTLLoader 实例。
     */
    static ["##STRUCT_CONSTRUCTOR##"](): MTLLoader;
    /**
     * 解析 MTL 内容。
     * @param content MTL 文件内容字符串。
     * @returns 材质字典。
     */
    parse(content: string): {
        [name: string]: Material;
    };
    /**
     * 加载 MTL 文件并解析引用的 spectral 光谱文件。
     * @param url MTL 文件地址。
     * @returns 以材质名为键的材质字典。
     */
    load(url: string): Promise<{
        [name: string]: Material;
    }>;
}
export default MTLLoader;
