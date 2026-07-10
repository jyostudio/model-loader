import { type Model } from "./common";
declare const CONSTRUCTOR_SYMBOL: unique symbol;
export declare class FBXLoader {
    #private;
    /**
     * 新建一个 FBXLoader 实例。
     */
    constructor();
    /**
     * 结构化构造函数。
     * @returns FBXLoader 实例。
     */
    static ["##STRUCT_CONSTRUCTOR##"](): FBXLoader;
    private static [CONSTRUCTOR_SYMBOL];
    /**
     * 解析 FBX 内容。
     * @param content FBX 文件内容字符串或二进制数据。
     * @returns 解析后的模型对象。
     */
    parse(content: string | ArrayBuffer): Model;
}
export {};
