import { type Connectivity, type Curve, type Curve2D, type Face, type Mesh, type Model, type SpecialCurve, type SpecialPoint, type Surface } from "./common.js";
export { type Connectivity, type Curve, type Curve2D, type Face, type Mesh, type Model, type SpecialCurve, type SpecialPoint, type Surface };
declare const CONSTRUCTOR_SYMBOL: unique symbol;
/**
 * OBJ 文件加载器。
 * @class
 */
export declare class OBJLoader {
    /**
     * 新建一个 OBJLoader 实例。
     */
    constructor();
    /**
     * 结构化构造函数。
     * @returns OBJLoader 实例。
     */
    static ["##STRUCT_CONSTRUCTOR##"](): OBJLoader;
    private static [CONSTRUCTOR_SYMBOL];
    /**
     * 加载 OBJ 文件。
     * @param url OBJ 文件路径。
     * @returns Promise<Model> 模型对象。
     */
    load(url: string): Promise<Model>;
    /**
     * 解析 OBJ 内容。
     * @param content OBJ 文件内容字符串。
     * @returns 解析后的模型对象。
     */
    parse(content: string): Model;
    /**
     * 处理模型数据（三角化、计算法线、切线等）。
     * @param model 模型对象。
     * @returns 处理后的模型对象。
     */
    process(model: Model): Model;
}
export default OBJLoader;
