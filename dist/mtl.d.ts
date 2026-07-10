import { type Material } from "./common.js";
declare const CONSTRUCTOR_SYMBOL: unique symbol;
/**
 * MTL 文件加载器。
 * @class
 */
export declare class MTLLoader {
    #private;
    /**
     * 新建一个 MTLLoader 实例。
     */
    constructor();
    /**
     * 结构化构造函数。
     * @returns MTLLoader 实例。
     */
    static ["##STRUCT_CONSTRUCTOR##"](): MTLLoader;
    private static [CONSTRUCTOR_SYMBOL];
    /**
     * 解析 MTL 内容。
     * @param content MTL 文件内容字符串。
     * @returns 解析后的材质字典。
     */
    parse(content: string): {
        [name: string]: Material;
    };
}
export default MTLLoader;
