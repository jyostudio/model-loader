import { type Connectivity, type Curve, type Curve2D, type Face, type Mesh, type Model, type SpecialCurve, type SpecialPoint, type Surface } from "../../core/index.js";
export { type Connectivity, type Curve, type Curve2D, type Face, type Mesh, type Model, type SpecialCurve, type SpecialPoint, type Surface };
/**
 * OBJ 文件加载器。
 * @class
 */
export declare class OBJLoader {
    /**
     * 结构化构造函数。
     * @returns OBJLoader 实例。
     */
    static ["##STRUCT_CONSTRUCTOR##"](): OBJLoader;
    /**
     * 加载 OBJ 文件。
     * @param url OBJ 文件路径。
     * @returns Promise<Model> 模型对象。
     */
    load(url: string): Promise<Model>;
    /**
     * 解析 OBJ 内容并返回完成三角化/法线/切线/曲线曲面镶嵌后的模型。
     * @param content OBJ 文件内容字符串。
     * @returns 解析并处理后的模型对象。
     */
    parse(content: string): Model;
    /**
     * 处理模型数据（曲线曲面镶嵌、三角化、法线、切线）。
     * 对已处理的模型重复调用会直接返回，避免重复追加顶点。
     * @param model 模型对象。
     * @returns 处理后的模型对象。
     */
    process(model: Model): Model;
}
export default OBJLoader;
