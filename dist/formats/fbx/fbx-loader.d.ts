import { type Model } from "../../core/index.js";
export declare class FBXLoader {
    #private;
    /**
     * 结构化构造函数。
     * @returns FBXLoader 实例。
    */
    static ["##STRUCT_CONSTRUCTOR##"](): FBXLoader;
    /**
     * 解析 FBX 内容。
     * @param content FBX 文件内容字符串、ArrayBuffer 或任意 ArrayBufferView（如 Uint8Array/Buffer/DataView）。
     * @returns 解析后的模型对象。
    */
    parse(content: string | ArrayBuffer | ArrayBufferView): Model;
    /**
     * 从 URL 加载并解析 FBX 文件（浏览器与 Node.js 18+ fetch 环境通用）。
     * @param url FBX 文件 URL。
     * @returns 解析后的模型对象。
    */
    load(url: string): Promise<Model>;
}
