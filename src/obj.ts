import { Vector3, Vector4 } from "@jyostudio/geometry";
import overload from "@jyostudio/overload";
import {
    type Connectivity,
    type Curve,
    type Curve2D,
    type Face,
    type Mesh,
    type Model,
    type SpecialCurve,
    type SpecialPoint,
    type Surface,
    GeometryType,
    MeshUtils,
    CurveUtils,
    toTypedArrays,
    toRawArrays,
} from "./common.js";
import { MTLLoader } from "./mtl.js";

export {
    type Connectivity, type Curve,
    type Curve2D, type Face, type Mesh,
    type Model, type SpecialCurve,
    type SpecialPoint, type Surface
};

const CONSTRUCTOR_SYMBOL = Symbol("constructor");

/**
 * OBJ 文件加载器。
 * @class
 */
export class OBJLoader {
    /**
     * 新建一个 OBJLoader 实例。
     */
    constructor();
    constructor(...params: any) {
        OBJLoader[CONSTRUCTOR_SYMBOL].apply(this, params);
    }

    /**
     * 结构化构造函数。
     * @returns OBJLoader 实例。
     */
    public static ["##STRUCT_CONSTRUCTOR##"](): OBJLoader {
        return new OBJLoader();
    }

    private static [CONSTRUCTOR_SYMBOL](...params: any): void {
        OBJLoader[CONSTRUCTOR_SYMBOL] = overload()
            .add([], function (this: OBJLoader) {
            });
        return OBJLoader[CONSTRUCTOR_SYMBOL].apply(this, params);
    }

    /**
     * 加载 OBJ 文件。
     * @param url OBJ 文件路径。
     * @returns Promise<Model> 模型对象。
     */
    public load(url: string): Promise<Model>;
    public load(...params: any): any {
        (OBJLoader.prototype.load as any) = overload([String], async function (this: OBJLoader, url: string) {
            const response = await fetch(url);
            if (!response.ok) {
                throw new Error(`加载 OBJ 文件失败: ${response.statusText}`);
            }
            const content = await response.text();
            const model = this.parse(content);
            model.name = url.split("/").pop() || "model";

            if (model.materialLibraries.length > 0) {
                const mtlLoader = new MTLLoader();
                const baseUrl = url.substring(0, url.lastIndexOf("/") + 1);
                const loadedLibraries = new Set<string>();

                for (const lib of model.materialLibraries) {
                    if (loadedLibraries.has(lib)) continue;
                    loadedLibraries.add(lib);

                    try {
                        const mtlUrl = baseUrl + lib;
                        const mtlResponse = await fetch(mtlUrl);
                        if (mtlResponse.ok) {
                            const mtlContent = await mtlResponse.text();
                            const materials = mtlLoader.parse(mtlContent);
                            model.materials = { ...model.materials, ...materials };
                        } else {
                            throw new Error(`加载 MTL 文件失败: ${mtlUrl} (${mtlResponse.statusText})`);
                        }
                    } catch (e) {
                        throw new Error(`加载 MTL 文件 ${lib} 时出错:`, { cause: e });
                    }
                }
            }

            return this.process(model);
        });
        return OBJLoader.prototype.load.apply(this, params);
    }

    /**
     * 解析 OBJ 内容。
     * @param content OBJ 文件内容字符串。
     * @returns 解析后的模型对象。
     */
    public parse(content: string): Model;
    public parse(...params: any): any {
        OBJLoader.prototype.parse = overload([String], function (this: OBJLoader, content: string) {
            // 处理行连接符
            content = content.replace(/\\\r?\n/g, " ");

            const mesh: any = {
                type: GeometryType.Mesh,
                name: "",
                vertices: [],
                textureCoordinates: [],
                normals: [],
                tangents: [],
                parameterVertices: [],
                faces: [],
                points: [],
                lines: [],
                curves: [],
                curves2D: [],
                surfaces: [],
                connectivities: [],
                specialCurves: [],
                specialPoints: []
            };

            const model: Model = {
                name: "",
                meshes: [mesh],
                materials: {},
                materialLibraries: [],
                mapLibraries: []
            };

            const lines = content.split("\n");
            let currentMaterial = "";
            let currentMap = "";
            let currentGroup = "";
            let currentSmoothingGroup = 0;

            // 渲染状态
            let currentBevel = false;
            let currentColorInterpolation = false;
            let currentDissolveInterpolation = false;

            // 自由形式几何状态
            let currentCurveType = "";
            let currentCurveTechnique = "";
            let currentSurfaceTechnique = "";
            let currentDegreeU = 0;
            let currentDegreeV = 0;
            let currentBasisMatrixU: number[] = [];
            let currentBasisMatrixV: number[] = [];
            let currentStepU = 1;
            let currentStepV = 1;
            let currentMergingGroup = 0;
            let currentLOD = 0;

            const parseIndex = (idx: number, length: number) => {
                return idx >= 0 ? idx - 1 : length + idx;
            };

            for (let line of lines) {
                line = line.trim();
                if (line.length === 0 || line.startsWith("#")) {
                    continue;
                }

                const parts = line.split(/\s+/);
                const keyword = parts[0];

                switch (keyword) {
                    case "mtllib":
                        for (let i = 1; i < parts.length; i++) {
                            model.materialLibraries.push(parts[i]);
                        }
                        break;
                    case "maplib":
                        if (!model.mapLibraries) model.mapLibraries = [];
                        for (let i = 1; i < parts.length; i++) {
                            model.mapLibraries.push(parts[i]);
                        }
                        break;
                    case "usemap":
                        if (parts.length < 2) {
                            throw new Error(`无效的 usemap 定义: ${line}`);
                        }
                        currentMap = parts[1] === "off" ? "" : parts[1];
                        break;
                    case "shadow_obj":
                        model.shadowObject = parts[1];
                        break;
                    case "trace_obj":
                        model.traceObject = parts[1];
                        break;
                    case "v":
                        const x = parseFloat(parts[1]);
                        const y = parseFloat(parts[2]);
                        const z = parseFloat(parts[3]);
                        let w = 1.0;
                        if (parts.length === 5) {
                            w = parseFloat(parts[4]);
                        } else if (parts.length >= 7) {
                            // r = parseFloat(parts[4]);
                            // g = parseFloat(parts[5]);
                            // b = parseFloat(parts[6]);
                        }
                        mesh.vertices.push(new Vector4(x, y, z, w));
                        break;
                    case "vt":
                        mesh.textureCoordinates.push(new Vector3(
                            parseFloat(parts[1]),
                            parseFloat(parts[2]),
                            parts[3] ? parseFloat(parts[3]) : 0
                        ));
                        break;
                    case "vn":
                        mesh.normals.push(new Vector3(
                            parseFloat(parts[1]),
                            parseFloat(parts[2]),
                            parseFloat(parts[3])
                        ));
                        break;
                    case "vp":
                        mesh.parameterVertices.push(new Vector4(
                            parseFloat(parts[1]),
                            parseFloat(parts[2]),
                            parts[3] ? parseFloat(parts[3]) : 0,
                            1.0
                        ));
                        break;
                    case "s":
                        const group = parts[1].toLowerCase();
                        currentSmoothingGroup = (group === "off" || group === "0") ? 0 : parseInt(group);
                        break;
                    case "mg":
                        const mg = parts[1].toLowerCase();
                        currentMergingGroup = (mg === "off" || mg === "0") ? 0 : parseInt(mg);
                        break;
                    case "lod":
                        currentLOD = parseInt(parts[1]);
                        break;
                    case "bevel":
                        currentBevel = parts[1] === "on";
                        break;
                    case "c_interp":
                        currentColorInterpolation = parts[1] === "on";
                        break;
                    case "d_interp":
                        currentDissolveInterpolation = parts[1] === "on";
                        break;
                    case "cstype":
                        currentCurveType = parts.slice(1).join(" ");
                        break;
                    case "ctech":
                        currentCurveTechnique = parts.slice(1).join(" ");
                        break;
                    case "stech":
                        currentSurfaceTechnique = parts.slice(1).join(" ");
                        break;
                    case "deg":
                        currentDegreeU = parseInt(parts[1]);
                        currentDegreeV = parts.length > 2 ? parseInt(parts[2]) : currentDegreeU;
                        break;
                    case "step":
                        currentStepU = parseInt(parts[1]);
                        currentStepV = parts.length > 2 ? parseInt(parts[2]) : currentStepU;
                        break;
                    case "bmat":
                        const axis = parts[1];
                        const matrix: number[] = [];
                        for (let i = 2; i < parts.length; i++) {
                            matrix.push(parseFloat(parts[i]));
                        }
                        if (axis === "u") {
                            currentBasisMatrixU = matrix;
                        } else if (axis === "v") {
                            currentBasisMatrixV = matrix;
                        }
                        break;
                    case "p":
                        const pointIndices: number[] = [];
                        for (let i = 1; i < parts.length; i++) {
                            pointIndices.push(parseIndex(parseInt(parts[i]), mesh.vertices.length));
                        }
                        mesh.points.push(pointIndices);
                        break;
                    case "l":
                        const lineIndices: number[] = [];
                        for (let i = 1; i < parts.length; i++) {
                            const indices = parts[i].split("/");
                            lineIndices.push(parseIndex(parseInt(indices[0]), mesh.vertices.length));
                        }
                        mesh.lines.push(lineIndices);
                        break;
                    case "curv":
                        const startParam = parseFloat(parts[1]);
                        const endParam = parseFloat(parts[2]);
                        const curveIndices: number[] = [];
                        for (let i = 3; i < parts.length; i++) {
                            curveIndices.push(parseIndex(parseInt(parts[i]), mesh.vertices.length));
                        }
                        mesh.curves.push({
                            type: currentCurveType,
                            technique: currentCurveTechnique,
                            degree: currentDegreeU,
                            startParam,
                            endParam,
                            vertexIndices: curveIndices,
                            basisMatrix: currentBasisMatrixU,
                            step: currentStepU,
                            mergingGroup: currentMergingGroup,
                            lod: currentLOD
                        });
                        break;
                    case "curv2":
                        const curve2DIndices: number[] = [];
                        for (let i = 1; i < parts.length; i++) {
                            curve2DIndices.push(parseIndex(parseInt(parts[i]), mesh.parameterVertices.length));
                        }
                        mesh.curves2D.push({
                            type: currentCurveType,
                            technique: currentCurveTechnique,
                            degree: currentDegreeU,
                            parameterVertexIndices: curve2DIndices,
                            basisMatrix: currentBasisMatrixU,
                            step: currentStepU,
                            mergingGroup: currentMergingGroup,
                            lod: currentLOD
                        });
                        break;
                    case "surf":
                        const s0 = parseFloat(parts[1]);
                        const s1 = parseFloat(parts[2]);
                        const t0 = parseFloat(parts[3]);
                        const t1 = parseFloat(parts[4]);

                        const surf: Surface = {
                            type: currentCurveType,
                            technique: currentSurfaceTechnique,
                            degreeU: currentDegreeU,
                            degreeV: currentDegreeV,
                            startParamU: s0,
                            endParamU: s1,
                            startParamV: t0,
                            endParamV: t1,
                            vertexIndices: [],
                            textureIndices: [],
                            normalIndices: [],
                            basisMatrixU: currentBasisMatrixU,
                            basisMatrixV: currentBasisMatrixV,
                            stepU: currentStepU,
                            stepV: currentStepV,
                            mergingGroup: currentMergingGroup,
                            lod: currentLOD
                        };

                        for (let i = 5; i < parts.length; i++) {
                            const indices = parts[i].split("/");
                            surf.vertexIndices.push(parseIndex(parseInt(indices[0]), mesh.vertices.length));
                            if (indices.length > 1 && indices[1].length > 0) surf.textureIndices.push(parseIndex(parseInt(indices[1]), mesh.textureCoordinates.length));
                            if (indices.length > 2 && indices[2].length > 0) surf.normalIndices.push(parseIndex(parseInt(indices[2]), mesh.normals.length));
                        }
                        mesh.surfaces.push(surf);
                        break;
                    case "parm":
                        const pAxis = parts[1];
                        const pValues: number[] = [];
                        for (let i = 2; i < parts.length; i++) {
                            pValues.push(parseFloat(parts[i]));
                        }

                        // 应用于最后一个曲面或曲线
                        if (mesh.surfaces.length > 0) {
                            const lastSurf = mesh.surfaces[mesh.surfaces.length - 1];
                            if (pAxis === "u") {
                                if (!lastSurf.parametersU) lastSurf.parametersU = [];
                                lastSurf.parametersU.push(...pValues);
                            } else if (pAxis === "v") {
                                if (!lastSurf.parametersV) lastSurf.parametersV = [];
                                lastSurf.parametersV.push(...pValues);
                            }
                        } else if (mesh.curves.length > 0) {
                            const lastCurve = mesh.curves[mesh.curves.length - 1];
                            if (pAxis === "u") {
                                if (!lastCurve.parameters) lastCurve.parameters = [];
                                lastCurve.parameters.push(...pValues);
                            }
                        }
                        break;
                    case "trim":
                        if (mesh.surfaces.length > 0) {
                            const lastSurf = mesh.surfaces[mesh.surfaces.length - 1];
                            if (!lastSurf.trimmingLoops) lastSurf.trimmingLoops = [];
                            const loop: number[] = [];
                            for (let i = 1; i < parts.length; i++) {
                                loop.push(parseIndex(parseInt(parts[i]), mesh.curves2D.length));
                            }
                            lastSurf.trimmingLoops.push(loop);
                        }
                        break;
                    case "hole":
                        if (mesh.surfaces.length > 0) {
                            const lastSurf = mesh.surfaces[mesh.surfaces.length - 1];
                            if (!lastSurf.holeLoops) lastSurf.holeLoops = [];
                            const loop: number[] = [];
                            for (let i = 1; i < parts.length; i++) {
                                loop.push(parseIndex(parseInt(parts[i]), mesh.curves2D.length));
                            }
                            lastSurf.holeLoops.push(loop);
                        }
                        break;
                    case "scrv":
                        if (mesh.surfaces.length > 0) {
                            const lastSurf = mesh.surfaces[mesh.surfaces.length - 1];
                            if (!lastSurf.specialCurveIndices) lastSurf.specialCurveIndices = [];

                            const firstV = parseIndex(parseInt(parts[1]), mesh.vertices.length);
                            const lastV = parseIndex(parseInt(parts[2]), mesh.vertices.length);
                            const c2dIndices: number[] = [];
                            for (let i = 3; i < parts.length; i++) {
                                c2dIndices.push(parseIndex(parseInt(parts[i]), mesh.curves2D.length));
                            }

                            const specialCurve: SpecialCurve = {
                                firstVertexIndex: firstV,
                                lastVertexIndex: lastV,
                                curve2DIndices: c2dIndices
                            };
                            mesh.specialCurves.push(specialCurve);
                            lastSurf.specialCurveIndices.push(mesh.specialCurves.length - 1);
                        }
                        break;
                    case "sp":
                        if (mesh.surfaces.length > 0) {
                            const lastSurf = mesh.surfaces[mesh.surfaces.length - 1];
                            if (!lastSurf.specialPointIndices) lastSurf.specialPointIndices = [];

                            const vIdx = parseIndex(parseInt(parts[1]), mesh.vertices.length);
                            const vpIndices: number[] = [];
                            for (let i = 2; i < parts.length; i++) {
                                vpIndices.push(parseIndex(parseInt(parts[i]), mesh.parameterVertices.length));
                            }

                            const specialPoint: SpecialPoint = {
                                vertexIndex: vIdx,
                                parameterVertexIndices: vpIndices
                            };
                            mesh.specialPoints.push(specialPoint);
                            lastSurf.specialPointIndices.push(mesh.specialPoints.length - 1);
                        }
                        break;
                    case "con":
                        const conn: Connectivity = {
                            surface1Index: parseIndex(parseInt(parts[1]), mesh.surfaces.length),
                            q0_1: parseFloat(parts[2]),
                            q1_1: parseFloat(parts[3]),
                            curve2D1Index: parseIndex(parseInt(parts[4]), mesh.curves2D.length),
                            surface2Index: parseIndex(parseInt(parts[5]), mesh.surfaces.length),
                            q0_2: parseFloat(parts[6]),
                            q1_2: parseFloat(parts[7]),
                            curve2D2Index: parseIndex(parseInt(parts[8]), mesh.curves2D.length)
                        };
                        mesh.connectivities.push(conn);
                        break;
                    case "end":
                        // 结束语句，此解析器结构不需要操作
                        break;
                    case "f":
                        const face: any = {
                            vertexIndices: [],
                            textureIndices: [],
                            normalIndices: [],
                            tangentIndices: [],
                            material: currentMaterial,
                            map: currentMap,
                            group: currentGroup,
                            smoothingGroup: currentSmoothingGroup,
                            mergingGroup: currentMergingGroup,
                            lod: currentLOD,
                            bevel: currentBevel,
                            colorInterpolation: currentColorInterpolation,
                            dissolveInterpolation: currentDissolveInterpolation
                        };

                        for (let i = 1; i < parts.length; i++) {
                            const indices = parts[i].split("/");
                            face.vertexIndices.push(parseIndex(parseInt(indices[0]), mesh.vertices.length));

                            if (indices.length > 1 && indices[1].length > 0) {
                                face.textureIndices.push(parseIndex(parseInt(indices[1]), mesh.textureCoordinates.length));
                            }

                            if (indices.length > 2 && indices[2].length > 0) {
                                face.normalIndices.push(parseIndex(parseInt(indices[2]), mesh.normals.length));
                            }
                        }
                        mesh.faces.push(face);
                        break;
                    case "usemtl":
                        currentMaterial = parts[1];
                        break;
                    case "g":
                        currentGroup = parts[1];
                        break;
                    case "o":
                        mesh.name = parts[1];
                        break;
                }
            }

            return toTypedArrays(model);
        });
        return OBJLoader.prototype.parse.apply(this, params);
    }

    /**
     * 处理模型数据（三角化、计算法线、切线等）。
     * @param model 模型对象。
     * @returns 处理后的模型对象。
     */
    public process(model: Model): Model;
    public process(...params: any): any {
        OBJLoader.prototype.process = overload([Object], function (this: OBJLoader, model: any) {
            // process() 的输入可能是 parse() 已转换的 TypedArray 输出，先还原为内部表示再处理
            model = toRawArrays(model);
            for (const mesh of model.meshes) {
                CurveUtils.tessellateCurves(mesh);
                CurveUtils.tessellateSurfaces(mesh);
                MeshUtils.triangulate(mesh);
                MeshUtils.calculateNormals(mesh);
                MeshUtils.calculateTangents(mesh);
            }
            return toTypedArrays(model);
        });
        return OBJLoader.prototype.process.apply(this, params);
    }
}

export default OBJLoader;
