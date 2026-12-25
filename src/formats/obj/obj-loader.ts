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
} from "../../core/index.js";
import { stripLineComment, tokenizeLine, parseNumber, parseOptionalNumber } from "../../utils/parse-utils.js";
import { MTLLoader } from "./mtl-loader.js";

export {
    type Connectivity, type Curve,
    type Curve2D, type Face, type Mesh,
    type Model, type SpecialCurve,
    type SpecialPoint, type Surface
};

const PROCESSED_SYMBOL = Symbol("processed");

interface OBJSection {
    /** 分段名称，用作生成的网格名称。 */
    name: string;
    /** 当前 `o`（对象）语句声明的名称。 */
    object: string;
    /** 当前 `g`（组）语句声明的名称。 */
    group: string;
    /** 由 `f` 语句解析出的面列表。 */
    faces: any[];
    /** 由 `p` 语句解析出的点索引列表，每个点包含若干顶点索引。 */
    points: number[][];
    /** 由 `l` 语句解析出的线索引列表，每条线包含若干顶点索引。 */
    lines: number[][];
    /** 由 `curv` 语句解析出的三维曲线列表。 */
    curves: Curve[];
    /** 由 `curv2` 语句解析出的二维参数曲线列表。 */
    curves2D: Curve2D[];
    /** 由 `surf` 语句解析出的曲面列表。 */
    surfaces: Surface[];
    /** 由 `con` 语句解析出的曲面连接关系列表。 */
    connectivities: Connectivity[];
    /** 由 `scrv` 语句解析出的特殊曲线列表。 */
    specialCurves: SpecialCurve[];
    /** 由 `sp` 语句解析出的特殊点列表。 */
    specialPoints: SpecialPoint[];
}

/**
 * 创建一个空的 OBJ 分段，用于收集同一对象或组下的几何数据。
 * @param name 分段名称。
 * @param object 分段所属的对象名称。
 * @param group 分段所属的组名称。
 * @returns 新建的空分段。
 */
function createSection(name: string, object: string, group: string): OBJSection {
    return {
        name,
        object,
        group,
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
}

/**
 * 判断分段是否已包含任何几何内容（面、点、线、曲线或曲面）。
 * @param section 待检查的分段。
 * @returns 分段含有几何数据时返回 true，否则返回 false。
 */
function sectionHasContent(section: OBJSection): boolean {
    return section.faces.length > 0 || section.points.length > 0 || section.lines.length > 0 ||
        section.curves.length > 0 || section.curves2D.length > 0 || section.surfaces.length > 0;
}

/**
 * 解析相对 URL（支持绝对 URL、根相对路径和普通相对路径，并归一化 ../ 与查询串）。
 * @param base 基准 URL。
 * @param relative 待解析的相对引用。
 * @returns 解析并规范化后的 URL。
 */
function resolveRelativeUrl(base: string, relative: string): string {
    if (/^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\/\/)/.test(relative)) return relative;
    try {
        if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(base)) {
            return new URL(relative, base).toString();
        }
        const dummy = new URL(base, "http://model-loader.local/");
        const resolved = new URL(relative, dummy);
        const path = resolved.pathname.startsWith("http:") ? resolved.pathname : resolved.pathname;
        // 对相对 base 保留相对形式，去掉 dummy origin 与前导斜杠
        return resolved.pathname.replace(/^\/+/, "") + resolved.search + resolved.hash;
    } catch {
        return base.substring(0, base.lastIndexOf("/") + 1) + relative;
    }
}

/**
 * 解析 v/vt/vn 数值字段；只有非法值才拼接错误上下文，合法路径不产生上下文字符串。
 * 失败时委托 parseNumber 生成与旧实现完全相同的错误消息。
 * @param token 待解析 token。
 * @param keyword 当前 OBJ 关键字（v/vt/vn）。
 * @param suffix 错误消息中的分量名。
 * @returns 解析得到的有限数值。
 */
function parseNumberField(token: string | undefined, keyword: string, suffix: string): number {
    const value = token === undefined ? NaN : Number(token);
    if (!Number.isFinite(value)) return parseNumber(token, `OBJ "${keyword}" ${suffix}`);
    return value;
}

/**
 * OBJ 文件加载器。
 * @class
 */
export class OBJLoader {
    /**
     * 结构化构造函数。
     * @returns OBJLoader 实例。
     */
    public static ["##STRUCT_CONSTRUCTOR##"](): OBJLoader {
        return new OBJLoader();
    }

    /**
     * 加载 OBJ 文件。
     * @param url OBJ 文件路径。
     * @returns Promise<Model> 模型对象。
     */
    public async load(url: string): Promise<Model> {
            const response = await fetch(url);
            if (!response.ok) {
                throw new Error(`加载 OBJ 文件失败: ${response.statusText}`);
            }
            const content = await response.text();
            const model = this.parse(content);
            model.name = url.split(/[?#]/)[0].split("/").pop() || "model";

            if (model.materialLibraries.length > 0) {
                const mtlLoader = new MTLLoader();
                const loadedLibraries = new Set<string>();

                for (const lib of model.materialLibraries) {
                    if (loadedLibraries.has(lib)) continue;
                    loadedLibraries.add(lib);

                    try {
                        const mtlUrl = resolveRelativeUrl(url, lib);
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

            return model;
    }

    /**
     * 解析 OBJ 内容并返回完成三角化/法线/切线/曲线曲面镶嵌后的模型。
     * @param content OBJ 文件内容字符串。
     * @returns 解析并处理后的模型对象。
     */
    public parse(content: string): Model {
            // 处理行连接符
            if (content.includes("\\")) content = content.replace(/\\\r?\n/g, " ");

            const vertices: Array<{ x: number; y: number; z: number; w: number }> = [];
            const textureCoordinates: Array<{ x: number; y: number; z: number }> = [];
            const textureCoordinateW: number[] = [];
            let hasTextureCoordinateW = false;
            const normals: Array<{ x: number; y: number; z: number }> = [];
            const parameterVertices: Array<{ x: number; y: number; z: number; w: number }> = [];
            const vertexColors: ([number, number, number] | null)[] = [];
            let hasVertexColors = false;

            const model: Model = {
                name: "",
                format: "obj",
                meshes: [],
                materials: {},
                materialLibraries: [],
                mapLibraries: []
            };

            const sections: OBJSection[] = [];
            let currentSection = createSection("", "", "");
            sections.push(currentSection);
            let currentMaterial = "";
            let currentMap = "";
            let currentObject = "";
            let currentGroup = "";
            let currentSmoothingGroup = 0;
            let currentMerngGroup = 0;
            let currentLOD = 0;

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
            let currentStepU = 0;
            let currentStepV = 0;
            let pendingParametersU: number[] = [];
            let pendingParametersV: number[] = [];

            const parseIndex =
            /**
             * 解析 OBJ 索引：正数从 1 开始计数，负数表示从当前末尾向前回退。
             * @param raw 待解析的索引文本。
             * @param length 对应属性数组的当前长度。
             * @param context 用于错误消息的上下文标签。
             * @returns 从 0 开始的索引。
             */
            (raw: string | undefined, length: number, context: string): number => {
                const value = Number.parseInt(raw ?? "", 10);
                if (!Number.isFinite(value) || value === 0) {
                    throw new Error(`${context}: 无效索引 "${raw ?? ""}"`);
                }
                const index = value > 0 ? value - 1 : length + value;
                if (index < 0) {
                    throw new Error(`${context}: 索引 ${value} 超出范围（当前数量 ${length}）`);
                }
                return index;
            };

            const switchObject =
            /**
             * 切换当前对象；若当前分段已有内容，则新建分段继续收集。
             * @param name 新的对象名称。
             */
            (name: string) => {
                currentObject = name;
                currentGroup = "";
                if (!sectionHasContent(currentSection)) {
                    currentSection.object = name;
                    currentSection.group = "";
                    currentSection.name = name;
                } else {
                    const newSection = createSection(name, name, "");
                    sections.push(newSection);
                    currentSection = newSection;
                }
            };

            const switchGroup =
            /**
             * 切换当前组；若当前分段已有内容，则新建分段并按对象与组的组合命名。
             * @param groupName 新的组名称。
             */
            (groupName: string) => {
                currentGroup = groupName;
                if (!sectionHasContent(currentSection)) {
                    currentSection.group = groupName;
                    if (!currentObject && groupName) currentSection.name = groupName;
                    else if (currentObject) currentSection.name = currentObject;
                    else currentSection.name = groupName;
                    return;
                }
                const name = currentObject
                    ? (groupName ? `${currentObject}_${groupName}` : currentObject)
                    : (groupName || `group_${sections.length}`);
                const newSection = createSection(name, currentObject, groupName);
                sections.push(newSection);
                currentSection = newSection;
            };

            const restOfLine =
            /**
             * 将从指定位置起的 token 用空格重新拼接为一行文本。
             * @param tokens 已拆分的 token 数组。
             * @param start 起始 token 下标。
             * @returns 拼接并去除首尾空白后的文本。
             */
            (tokens: string[], start: number): string => tokens.slice(start).join(" ").trim();

            for (const rawLine of content.split("\n")) {
                const line = stripLineComment(rawLine).trim();
                if (line.length === 0) continue;
                const tokens = tokenizeLine(line);
                if (tokens.length === 0) continue;
                const keyword = tokens[0];
                // v/vt/vn 在合法路径上不需要行级上下文；出错时由 parseNumberField 按原格式拼接。
                const context = keyword === "v" || keyword === "vt" || keyword === "vn" ? "" : `OBJ "${keyword}"`;

                switch (keyword) {
                    case "mtllib":
                        for (let i = 1; i < tokens.length; i++) model.materialLibraries.push(tokens[i]);
                        break;
                    case "maplib":
                        if (!model.mapLibraries) model.mapLibraries = [];
                        for (let i = 1; i < tokens.length; i++) model.mapLibraries.push(tokens[i]);
                        break;
                    case "usemap":
                        if (tokens.length < 2) throw new Error(`无效的 usemap 定义: ${line}`);
                        currentMap = tokens[1] === "off" ? "" : restOfLine(tokens, 1);
                        break;
                    case "shadow_obj":
                        model.shadowObject = restOfLine(tokens, 1);
                        break;
                    case "trace_obj":
                        model.traceObject = restOfLine(tokens, 1);
                        break;
                    case "v": {
                        const x = parseNumberField(tokens[1], keyword, "x");
                        const y = parseNumberField(tokens[2], keyword, "y");
                        const z = parseNumberField(tokens[3], keyword, "z");
                        let w = 1.0;
                        let color: [number, number, number] | null = null;
                        if (tokens.length >= 8) {
                            // v x y z w r g b
                            w = parseNumberField(tokens[4], keyword, "w");
                            color = [
                                parseNumberField(tokens[5], keyword, "r"),
                                parseNumberField(tokens[6], keyword, "g"),
                                parseNumberField(tokens[7], keyword, "b")
                            ];
                        } else if (tokens.length === 7) {
                            // v x y z r g b
                            color = [
                                parseNumberField(tokens[4], keyword, "r"),
                                parseNumberField(tokens[5], keyword, "g"),
                                parseNumberField(tokens[6], keyword, "b")
                            ];
                        } else if (tokens.length >= 5) {
                            w = parseOptionalNumber(tokens[4], 1.0);
                        }
                        vertices.push({ x, y, z, w });
                        vertexColors.push(color);
                        if (color) hasVertexColors = true;
                        break;
                    }
                    case "vt": {
                        const u = parseNumberField(tokens[1], keyword, "u");
                        const v = parseOptionalNumber(tokens[2], 0);
                        const w = parseOptionalNumber(tokens[3], 0);
                        if (tokens.length > 3) hasTextureCoordinateW = true;
                        textureCoordinates.push({ x: u, y: v, z: w });
                        textureCoordinateW.push(w);
                        break;
                    }
                    case "vn":
                        normals.push({
                            x: parseNumberField(tokens[1], keyword, "x"),
                            y: parseNumberField(tokens[2], keyword, "y"),
                            z: parseNumberField(tokens[3], keyword, "z")
                        });
                        break;
                    case "vp": {
                        const u = parseNumber(tokens[1], `${context} u`);
                        const v = parseOptionalNumber(tokens[2], 0);
                        const w = parseOptionalNumber(tokens[3], 0);
                        parameterVertices.push({ x: u, y: v, z: w, w: 1.0 });
                        break;
                    }
                    case "s": {
                        const group = (tokens[1] ?? "off").toLowerCase();
                        currentSmoothingGroup = (group === "off" || group === "0") ? 0 : (Number.parseInt(group, 10) || 0);
                        break;
                    }
                    case "mg": {
                        const mg = (tokens[1] ?? "off").toLowerCase();
                        currentMerngGroup = (mg === "off" || mg === "0") ? 0 : (Number.parseInt(mg, 10) || 0);
                        break;
                    }
                    case "lod":
                        currentLOD = Number.parseInt(tokens[1] ?? "0", 10) || 0;
                        break;
                    case "bevel":
                        currentBevel = tokens[1] === "on";
                        break;
                    case "c_interp":
                        currentColorInterpolation = tokens[1] === "on";
                        break;
                    case "d_interp":
                        currentDissolveInterpolation = tokens[1] === "on";
                        break;
                    case "cstype":
                        currentCurveType = restOfLine(tokens, 1);
                        break;
                    case "ctech":
                        currentCurveTechnique = restOfLine(tokens, 1);
                        break;
                    case "stech":
                        currentSurfaceTechnique = restOfLine(tokens, 1);
                        break;
                    case "deg": {
                        const degU = Number.parseInt(tokens[1] ?? "", 10);
                        currentDegreeU = Number.isFinite(degU) && degU > 0 ? degU : 3;
                        if (tokens.length > 2) {
                            const degV = Number.parseInt(tokens[2], 10);
                            currentDegreeV = Number.isFinite(degV) && degV > 0 ? degV : currentDegreeU;
                        } else {
                            currentDegreeV = currentDegreeU;
                        }
                        break;
                    }
                    case "step": {
                        const stepU = parseInt(tokens[1] ?? "", 10);
                        if (tokens.length > 2) {
                            const stepV = parseInt(tokens[2], 10);
                            currentStepU = Number.isFinite(stepU) && stepU > 0 ? stepU : 0;
                            currentStepV = Number.isFinite(stepV) && stepV > 0 ? stepV : currentStepU;
                        } else {
                            currentStepU = Number.isFinite(stepU) && stepU > 0 ? stepU : 0;
                            currentStepV = currentStepU;
                        }
                        break;
                    }
                    case "bmat": {
                        const axis = tokens[1];
                        const matrix: number[] = [];
                        for (let i = 2; i < tokens.length; i++) matrix.push(parseNumber(tokens[i], `${context} bmat`));
                        if (axis === "u") currentBasisMatrixU = matrix;
                        else if (axis === "v") currentBasisMatrixV = matrix;
                        break;
                    }
                    case "p": {
                        const pointIndices: number[] = [];
                        for (let i = 1; i < tokens.length; i++) pointIndices.push(parseIndex(tokens[i], vertices.length, context));
                        currentSection.points.push(pointIndices);
                        break;
                    }
                    case "l": {
                        const lineIndices: number[] = [];
                        for (let i = 1; i < tokens.length; i++) {
                            const indices = tokens[i].split("/");
                            lineIndices.push(parseIndex(indices[0], vertices.length, context));
                        }
                        currentSection.lines.push(lineIndices);
                        break;
                    }
                    case "curv": {
                        const startParam = parseNumber(tokens[1], `${context} startParam`);
                        const endParam = parseNumber(tokens[2], `${context} endParam`);
                        const curveIndices: number[] = [];
                        for (let i = 3; i < tokens.length; i++) curveIndices.push(parseIndex(tokens[i], vertices.length, context));
                        currentSection.curves.push({
                            type: currentCurveType,
                            technique: currentCurveTechnique,
                            degree: currentDegreeU || 3,
                            startParam,
                            endParam,
                            vertexIndices: curveIndices,
                            basisMatrix: currentBasisMatrixU.length > 0 ? currentBasisMatrixU : undefined,
                            step: currentStepU,
                            mergingGroup: currentMerngGroup,
                            lod: currentLOD,
                            parameters: pendingParametersU.length > 0 ? pendingParametersU.slice() : undefined
                        });
                        pendingParametersU = [];
                        pendingParametersV = [];
                        break;
                    }
                    case "curv2": {
                        const curve2DIndices: number[] = [];
                        for (let i = 1; i < tokens.length; i++) curve2DIndices.push(parseIndex(tokens[i], parameterVertices.length, context));
                        currentSection.curves2D.push({
                            type: currentCurveType,
                            technique: currentCurveTechnique,
                            degree: currentDegreeU || 3,
                            parameterVertexIndices: curve2DIndices,
                            basisMatrix: currentBasisMatrixU.length > 0 ? currentBasisMatrixU : undefined,
                            step: currentStepU,
                            mergingGroup: currentMerngGroup,
                            lod: currentLOD
                        });
                        break;
                    }
                    case "surf": {
                        const s0 = parseNumber(tokens[1], `${context} s0`);
                        const s1 = parseNumber(tokens[2], `${context} s1`);
                        const t0 = parseNumber(tokens[3], `${context} t0`);
                        const t1 = parseNumber(tokens[4], `${context} t1`);
                        const surf: Surface = {
                            type: currentCurveType,
                            technique: currentSurfaceTechnique,
                            degreeU: currentDegreeU || 3,
                            degreeV: currentDegreeV || currentDegreeU || 3,
                            startParamU: s0,
                            endParamU: s1,
                            startParamV: t0,
                            endParamV: t1,
                            vertexIndices: [],
                            textureIndices: [],
                            normalIndices: [],
                            basisMatrixU: currentBasisMatrixU.length > 0 ? currentBasisMatrixU : undefined,
                            basisMatrixV: currentBasisMatrixV.length > 0 ? currentBasisMatrixV : undefined,
                            stepU: currentStepU || undefined,
                            stepV: currentStepV || undefined,
                            mergingGroup: currentMerngGroup,
                            lod: currentLOD
                        };
                        for (let i = 5; i < tokens.length; i++) {
                            const indices = tokens[i].split("/");
                            surf.vertexIndices.push(parseIndex(indices[0], vertices.length, context));
                            if (indices.length > 1 && indices[1].length > 0) surf.textureIndices.push(parseIndex(indices[1], textureCoordinates.length, context));
                            if (indices.length > 2 && indices[2].length > 0) surf.normalIndices.push(parseIndex(indices[2], normals.length, context));
                        }
                        if (pendingParametersU.length > 0) surf.parametersU = pendingParametersU.slice();
                        if (pendingParametersV.length > 0) surf.parametersV = pendingParametersV.slice();
                        pendingParametersU = [];
                        pendingParametersV = [];
                        currentSection.surfaces.push(surf);
                        break;
                    }
                    case "parm": {
                        const pAxis = tokens[1];
                        const pValues: number[] = [];
                        for (let i = 2; i < tokens.length; i++) pValues.push(parseNumber(tokens[i], `${context} value`));
                        if (pAxis === "u") { pendingParametersU.push(...pValues); }
                        else if (pAxis === "v") { pendingParametersV.push(...pValues); }
                        break;
                    }
                    case "trim":
                    case "hole": {
                        const surf = currentSection.surfaces[currentSection.surfaces.length - 1];
                        if (surf) {
                            const key = keyword === "trim" ? "trimmingLoops" : "holeLoops";
                            (surf[key] ||= []);
                            const loop: number[] = [];
                            for (let i = 1; i < tokens.length; i++) loop.push(parseIndex(tokens[i], currentSection.curves2D.length, context));
                            surf[key]!.push(loop);
                        }
                        break;
                    }
                    case "scrv": {
                        const surf = currentSection.surfaces[currentSection.surfaces.length - 1];
                        if (surf) {
                            surf.specialCurveIndices ||= [];
                            const specialCurve: SpecialCurve = {
                                firstVertexIndex: parseIndex(tokens[1], vertices.length, context),
                                lastVertexIndex: parseIndex(tokens[2], vertices.length, context),
                                curve2DIndices: []
                            };
                            for (let i = 3; i < tokens.length; i++) {
                                specialCurve.curve2DIndices.push(parseIndex(tokens[i], currentSection.curves2D.length, context));
                            }
                            currentSection.specialCurves.push(specialCurve);
                            surf.specialCurveIndices.push(currentSection.specialCurves.length - 1);
                        }
                        break;
                    }
                    case "sp": {
                        const surf = currentSection.surfaces[currentSection.surfaces.length - 1];
                        if (surf) {
                            surf.specialPointIndices ||= [];
                            const specialPoint: SpecialPoint = {
                                vertexIndex: parseIndex(tokens[1], vertices.length, context),
                                parameterVertexIndices: []
                            };
                            for (let i = 2; i < tokens.length; i++) {
                                specialPoint.parameterVertexIndices.push(parseIndex(tokens[i], parameterVertices.length, context));
                            }
                            currentSection.specialPoints.push(specialPoint);
                            surf.specialPointIndices.push(currentSection.specialPoints.length - 1);
                        }
                        break;
                    }
                    case "con": {
                        currentSection.connectivities.push({
                            surface1Index: parseIndex(tokens[1], currentSection.surfaces.length, context),
                            q0_1: parseNumber(tokens[2], `${context} q0_1`),
                            q1_1: parseNumber(tokens[3], `${context} q1_1`),
                            curve2D1Index: parseIndex(tokens[4], currentSection.curves2D.length, context),
                            surface2Index: parseIndex(tokens[5], currentSection.surfaces.length, context),
                            q0_2: parseNumber(tokens[6], `${context} q0_2`),
                            q1_2: parseNumber(tokens[7], `${context} q1_2`),
                            curve2D2Index: parseIndex(tokens[8], currentSection.curves2D.length, context)
                        });
                        break;
                    }
                    case "end":
                        break;
                    case "f": {
                        const face: any = {
                            vertexIndices: [],
                            textureIndices: [],
                            normalIndices: [],
                            tangentIndices: [],
                            colorIndices: [],
                            material: currentMaterial,
                            map: currentMap,
                            group: currentGroup,
                            smoothingGroup: currentSmoothingGroup,
                            mergingGroup: currentMerngGroup,
                            lod: currentLOD,
                            bevel: currentBevel,
                            colorInterpolation: currentColorInterpolation,
                            dissolveInterpolation: currentDissolveInterpolation
                        };
                        for (let i = 1; i < tokens.length; i++) {
                            const corner = tokens[i];
                            const slash1 = corner.indexOf("/");
                            if (slash1 < 0) {
                                face.vertexIndices.push(parseIndex(corner, vertices.length, `${context} vertex`));
                                continue;
                            }
                            face.vertexIndices.push(parseIndex(corner.slice(0, slash1), vertices.length, `${context} vertex`));
                            const textureStart = slash1 + 1;
                            const slash2 = corner.indexOf("/", textureStart);
                            const textureEnd = slash2 < 0 ? corner.length : slash2;
                            if (textureEnd > textureStart) {
                                face.textureIndices.push(parseIndex(
                                    corner.slice(textureStart, textureEnd), textureCoordinates.length, `${context} texture`
                                ));
                            }
                            if (slash2 >= 0) {
                                const normalStart = slash2 + 1;
                                const slash3 = corner.indexOf("/", normalStart);
                                const normalEnd = slash3 < 0 ? corner.length : slash3;
                                if (normalEnd > normalStart) {
                                    face.normalIndices.push(parseIndex(
                                        corner.slice(normalStart, normalEnd), normals.length, `${context} normal`
                                    ));
                                }
                            }
                        }
                        if (face.vertexIndices.length < 3) {
                            throw new Error(`${context}: 面至少需要 3 个顶点`);
                        }
                        currentSection.faces.push(face);
                        break;
                    }
                    case "usemtl":
                        currentMaterial = restOfLine(tokens, 1);
                        break;
                    case "g":
                        switchGroup(restOfLine(tokens, 1));
                        break;
                    case "o":
                        switchObject(restOfLine(tokens, 1));
                        break;
                }
            }

            // 按 section 生成独立 Mesh，并将全局属性索引重映射到各 Mesh 的局部属性。
            const sectionsWithContent = sections.filter(sectionHasContent);
            if (sectionsWithContent.length === 0) sectionsWithContent.push(currentSection);

            const makeMapper =
            /**
             * 为某个属性数组创建按需映射器，只保留当前分段实际引用的属性并压缩为从 0 开始的局部索引。
             * @param sourceLength 源属性数组的长度。
             * @param label 用于错误消息的属性类别标签。
             * @returns 包含索引映射函数和已使用索引列表的映射器。
             */
            (sourceLength: number, label: string) => {
                const map = new Map<number, number>();
                const used: number[] = [];
                return {
                    /**
                     * 将全局属性索引映射为当前分段内的局部索引，首次引用时登记新的局部索引。
                     * @param index 全局属性索引。
                     * @returns 当前分段内的局部属性索引。
                     */
                    map(index: number): number {
                        if (!Number.isInteger(index) || index < 0 || index >= sourceLength) {
                            throw new Error(`OBJ ${label} 索引 ${index} 超出范围（0..${sourceLength - 1}）`);
                        }
                        let mapped = map.get(index);
                        if (mapped === undefined) {
                            mapped = used.length;
                            map.set(index, mapped);
                            used.push(index);
                        }
                        return mapped;
                    },
                    used
                };
            };

            for (const section of sectionsWithContent) {
                const vertexMapper = makeMapper(vertices.length, "顶点");
                const uvMapper = makeMapper(textureCoordinates.length, "纹理坐标");
                const normalMapper = makeMapper(normals.length, "法线");
                const paramMapper = makeMapper(parameterVertices.length, "参数顶点");

                const faces: any[] = section.faces;
                for (const face of faces) {
                    face.vertexIndices = face.vertexIndices.map((i: number) => vertexMapper.map(i));
                    face.textureIndices = (face.textureIndices || []).map((i: number) => uvMapper.map(i));
                    face.normalIndices = (face.normalIndices || []).map((i: number) => normalMapper.map(i));
                    face.tangentIndices = [];
                    if (hasVertexColors) face.colorIndices = face.vertexIndices.slice();
                }

                const mappedPoints = section.points.map(point => point.map(i => vertexMapper.map(i)));
                const mappedLines = section.lines.map(line => line.map(i => vertexMapper.map(i)));
                const mappedCurves = section.curves.map(curve => ({
                    ...curve,
                    vertexIndices: curve.vertexIndices.map(i => vertexMapper.map(i))
                }));
                const mappedCurves2D = section.curves2D.map(curve => ({
                    ...curve,
                    parameterVertexIndices: curve.parameterVertexIndices.map(i => paramMapper.map(i))
                }));
                const mappedSurfaces = section.surfaces.map(surf => ({
                    ...surf,
                    vertexIndices: surf.vertexIndices.map(i => vertexMapper.map(i)),
                    textureIndices: surf.textureIndices.map(i => uvMapper.map(i)),
                    normalIndices: surf.normalIndices.map(i => normalMapper.map(i))
                }));
                const mappedSpecialCurves = section.specialCurves.map(sc => ({
                    ...sc,
                    firstVertexIndex: vertexMapper.map(sc.firstVertexIndex),
                    lastVertexIndex: vertexMapper.map(sc.lastVertexIndex)
                }));
                const mappedSpecialPoints = section.specialPoints.map(sp => ({
                    ...sp,
                    vertexIndex: vertexMapper.map(sp.vertexIndex),
                    parameterVertexIndices: sp.parameterVertexIndices.map(i => paramMapper.map(i))
                }));

                const mesh: any = {
                    type: GeometryType.Mesh,
                    name: section.name,
                    vertices: vertexMapper.used.map(i => vertices[i]),
                    textureCoordinates: uvMapper.used.map(i => textureCoordinates[i]),
                    normals: normalMapper.used.map(i => normals[i]),
                    tangents: [],
                    parameterVertices: paramMapper.used.map(i => parameterVertices[i]),
                    faces,
                    points: mappedPoints,
                    lines: mappedLines,
                    curves: mappedCurves,
                    curves2D: mappedCurves2D,
                    surfaces: mappedSurfaces,
                    connectivities: section.connectivities,
                    specialCurves: mappedSpecialCurves,
                    specialPoints: mappedSpecialPoints
                };
                if (hasTextureCoordinateW) {
                    mesh.textureCoordinateW = uvMapper.used.map(i => textureCoordinateW[i] ?? 0);
                }
                if (hasVertexColors) {
                    mesh.colors = vertexMapper.used.map(i => {
                        const c = vertexColors[i] || [1, 1, 1];
                        return { x: c[0], y: c[1], z: c[2] };
                    });
                }
                model.meshes.push(mesh);
            }

            return this.process(model);
    }

    /**
     * 处理模型数据（曲线曲面镶嵌、三角化、法线、切线）。
     * 对已处理的模型重复调用会直接返回，避免重复追加顶点。
     * @param model 模型对象。
     * @returns 处理后的模型对象。
     */
    public process(model: Model): Model {
        if (model && (model as any)[PROCESSED_SYMBOL]) return model;
            model = toRawArrays(model);
            for (const mesh of model.meshes) {
                CurveUtils.tessellateCurves(mesh);
                CurveUtils.tessellateSurfaces(mesh);
                MeshUtils.triangulate(mesh);
                MeshUtils.calculateNormals(mesh, true);
                MeshUtils.calculateTangents(mesh, true);
            }
            model = toTypedArrays(model);
            Object.defineProperty(model, PROCESSED_SYMBOL, {
                value: true,
                configurable: true,
                enumerable: false
            });
            return model;
    }
}

export default OBJLoader;
