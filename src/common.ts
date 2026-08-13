import { Vector3, Vector4, Matrix, Quaternion } from "@jyostudio/geometry";
import { MatrixPool, Vector3Pool, QuaternionPool, GeometryPools } from "./common/pool";

// 导入动画相关类型以便在本文件中使用
import { AnimationSampler, type DecomposedTransform, type Keyframe, type AnimationClip, type SkinningData, type JointInfo, type SkinInfo } from "./common/animation-utils";

// 重新导出动画相关内容
export { AnimationSampler, type DecomposedTransform, type Keyframe, type AnimationClip, type SkinningData, type JointInfo, type SkinInfo };

/**
 * 面接口。
 * @interface
 */
export interface Face {
    /** 顶点索引（解析完成后为 Uint32Array；加载器内部构建阶段为 number[]）。 */
    vertexIndices: number[] | Uint32Array;
    /** 纹理坐标索引（解析完成后为 Uint32Array）。 */
    textureIndices: number[] | Uint32Array;
    /** 法线索引（解析完成后为 Uint32Array）。 */
    normalIndices: number[] | Uint32Array;
    /** 颜色索引（解析完成后为 Uint32Array）。 */
    colorIndices?: number[] | Uint32Array;
    /** 切线索引（解析完成后为 Uint32Array）。 */
    tangentIndices: number[] | Uint32Array;
    /** 材质名称。 */
    material?: string;
    /** 组名称。 */
    group?: string;
    /** 平滑组 ID。 */
    smoothingGroup?: number;
    /** 合并组 ID。 */
    mergingGroup?: number;
    /** 细节层次 (LOD)。 */
    lod?: number;
    /** 纹理贴图名称。 */
    map?: string;
    /** 是否启用倒角。 */
    bevel?: boolean;
    /** 是否启用颜色插值。 */
    colorInterpolation?: boolean;
    /** 是否启用溶解插值。 */
    dissolveInterpolation?: boolean;
}

/**
 * 曲线接口。
 * @interface
 */
export interface Curve {
    /** 曲线类型。 */
    type: string;
    /** 曲线技术。 */
    technique?: string;
    /** 曲线阶数。 */
    degree: number;
    /** 顶点索引数组。 */
    vertexIndices: number[];
    /** 起始参数。 */
    startParam: number;
    /** 结束参数。 */
    endParam: number;
    /** 基矩阵。 */
    basisMatrix?: number[];
    /** 步长。 */
    step?: number;
    /** 合并组 ID。 */
    mergingGroup?: number;
    /** 细节层次 (LOD)。 */
    lod?: number;
    /** 参数数组。 */
    parameters?: number[];
}

/**
 * 2D 曲线接口。
 * @interface
 */
export interface Curve2D {
    /** 曲线类型。 */
    type: string;
    /** 曲线技术。 */
    technique?: string;
    /** 曲线阶数。 */
    degree: number;
    /** 参数顶点索引数组。 */
    parameterVertexIndices: number[];
    /** 基矩阵。 */
    basisMatrix?: number[];
    /** 步长。 */
    step?: number;
    /** 合并组 ID。 */
    mergingGroup?: number;
    /** 细节层次 (LOD)。 */
    lod?: number;
}

/**
 * 曲面接口。
 * @interface
 */
export interface Surface {
    /** 曲面类型。 */
    type: string;
    /** 曲面技术。 */
    technique?: string;
    /** U 方向阶数。 */
    degreeU: number;
    /** V 方向阶数。 */
    degreeV: number;
    /** 顶点索引数组。 */
    vertexIndices: number[];
    /** 纹理坐标索引数组。 */
    textureIndices: number[];
    /** 法线索引数组。 */
    normalIndices: number[];
    /** U 方向起始参数。 */
    startParamU: number;
    /** U 方向结束参数。 */
    endParamU: number;
    /** V 方向起始参数。 */
    startParamV: number;
    /** V 方向结束参数。 */
    endParamV: number;
    /** U 方向基矩阵。 */
    basisMatrixU?: number[];
    /** V 方向基矩阵。 */
    basisMatrixV?: number[];
    /** U 方向步长。 */
    stepU?: number;
    /** V 方向步长。 */
    stepV?: number;
    /** 合并组 ID。 */
    mergingGroup?: number;
    /** 细节层次 (LOD)。 */
    lod?: number;
    /** 修剪循环数组。 */
    trimmingLoops?: number[][];
    /** 孔洞循环数组。 */
    holeLoops?: number[][];
    /** 特殊曲线索引数组。 */
    specialCurveIndices?: number[];
    /** 特殊点索引数组。 */
    specialPointIndices?: number[];
    /** U 方向参数数组。 */
    parametersU?: number[];
    /** V 方向参数数组。 */
    parametersV?: number[];
}

/**
 * 连接性接口。
 * @interface
 */
export interface Connectivity {
    /** 第一个曲面索引。 */
    surface1Index: number;
    /** 第一个曲面的 q0 参数。 */
    q0_1: number;
    /** 第一个曲面的 q1 参数。 */
    q1_1: number;
    /** 第一个曲面的 2D 曲线索引。 */
    curve2D1Index: number;
    /** 第二个曲面索引。 */
    surface2Index: number;
    /** 第二个曲面的 q0 参数。 */
    q0_2: number;
    /** 第二个曲面的 q1 参数。 */
    q1_2: number;
    /** 第二个曲面的 2D 曲线索引。 */
    curve2D2Index: number;
}

/**
 * 特殊曲线接口。
 * @interface
 */
export interface SpecialCurve {
    /** 第一个顶点索引。 */
    firstVertexIndex: number;
    /** 最后一个顶点索引。 */
    lastVertexIndex: number;
    /** 2D 曲线索引数组。 */
    curve2DIndices: number[];
}

/**
 * 特殊点接口。
 * @interface
 */
export interface SpecialPoint {
    /** 顶点索引。 */
    vertexIndex: number;
    /** 参数顶点索引数组。 */
    parameterVertexIndices: number[];
}

/**
 * 几何类型枚举。
 * @enum
 */
export enum GeometryType {
    /** 三角形网格 */
    Mesh = "mesh",
    /** 线条/折线 */
    Line = "line",
    /** 点 */
    Point = "point",
    /** NURBS 曲线 */
    NurbsCurve = "nurbsCurve",
    /** NURBS 曲面 */
    NurbsSurface = "nurbsSurface"
}

/**
 * 网格接口。
 * @interface
 */
export interface Mesh {
    /** 几何类型。 */
    type?: GeometryType;
    /** 网格名称。 */
    name: string;
    /** 顶点位置（每顶点 4 个 float：xyzw，按顶点顺序连续排列）。 */
    vertices: Float32Array;
    /** 纹理坐标（每项 2 个 float：uv）。 */
    textureCoordinates?: Float32Array;
    /** 法线（每项 3 个 float：xyz，由 face.normalIndices 引用）。 */
    normals?: Float32Array;
    /** 顶点颜色（每项 3 个 float：rgb）。 */
    colors?: Float32Array;
    /** 切线（每项 4 个 float：xyzw）。 */
    tangents?: Float32Array;
    /** 参数顶点（每项 4 个 float：xyzw）。 */
    parameterVertices?: Float32Array;
    /** 面数组。 */
    faces: Face[];
    /** 点数组。 */
    points: number[][];
    /** 线数组。 */
    lines: number[][];
    /** 曲线数组。 */
    curves: Curve[];
    /** 2D 曲线数组。 */
    curves2D: Curve2D[];
    /** 曲面数组。 */
    surfaces: Surface[];
    /** 连接性数组。 */
    connectivities: Connectivity[];
    /** 特殊曲线数组。 */
    specialCurves: SpecialCurve[];
    /** 特殊点数组。 */
    specialPoints: SpecialPoint[];
    /** 蒙皮信息。 */
    skin?: SkinInfo;
}

/**
 * 模型接口。
 * @interface
 */
export interface Model {
    /** 模型名称。 */
    name: string;
    /** 网格数组。 */
    meshes: Mesh[];
    /** 材质字典。 */
    materials: { [name: string]: Material };
    /** 材质库列表。 */
    materialLibraries: string[];
    /** 贴图库列表。 */
    mapLibraries?: string[];
    /** 阴影对象名称。 */
    shadowObject?: string;
    /** 追踪对象名称。 */
    traceObject?: string;
    /** 运行时蒙皮数据（这是处理后的、不仅限于单个网格的全局数据）。 */
    skinningData?: SkinningData;
    /** 动画片段集合。 */
    animationClips?: { [name: string]: AnimationClip };
    /** FBX 引用但未内嵌的外部动画文件。 */
    externalAnimationFiles?: string[];
}

/**
 * 纹理贴图接口。
 * @interface
 */
export interface TextureMap {
    /** 纹理文件路径。 */
    file: string;
    /** FBX 内嵌纹理内容。二进制 FBX 使用字节数组，ASCII FBX 可使用 Base64 字符串。 */
    embeddedContent?: Uint8Array | string;
    /** 纹理选项。 */
    options?: {
        /** 水平混合。 */
        blendu?: boolean;
        /** 垂直混合。 */
        blendv?: boolean;
        /** 颜色校正。 */
        cc?: boolean;
        /** 纹理夹紧。 */
        clamp?: boolean;
        /** 基础值和增益 [base, gain]。 */
        mm?: [number, number];
        /** 纹理原点偏移 [u, v, w]。 */
        o?: [number, number, number];
        /** 纹理缩放 [u, v, w]。 */
        s?: [number, number, number];
        /** 纹理湍流 [u, v, w]。 */
        t?: [number, number, number];
        /** 纹理分辨率。 */
        texres?: number;
        /** 凹凸倍增器。 */
        bm?: number;
        /** 凹凸增益倍数（用于提升标量或亮度纹理值）。 */
        boost?: number;
        /** 通道选择 (r, g, b, m, l, z)。 */
        imfchan?: string;
        /** 反射贴图类型 (sphere, cube_top, cube_bottom, cube_front, cube_back, cube_left, cube_right)。 */
        type?: string;
    };
}

/**
 * 材质接口。
 * @interface
 */
export interface Material {
    /** 材质名称。 */
    name: string;
    /** 环境光颜色 (Ka)。 */
    ambient?: Vector3;
    /** 漫反射颜色 (Kd)。 */
    diffuse?: Vector3;
    /** 镜面反射颜色 (Ks)。 */
    specular?: Vector3;
    /** 自发光颜色 (Ke)。 */
    emissive?: Vector3;
    /** 镜面反射指数 (Ns)。 */
    specularExponent?: number;
    /** 不透明度 (d 或 Tr)。 */
    opacity?: number;
    /** 是否使用光晕衰减（d -halo）。 */
    haloDissolve?: boolean;
    /** 光照模型 (illum)。 */
    illumination?: number;
    /** 光学密度 (Ni)。 */
    opticalDensity?: number;
    /** 透射滤光片 (Tf)。 */
    transmissionFilter?: Vector3;
    /** 清晰度 (sharpness)。 */
    sharpness?: number;

    // PBR 扩展
    /** 粗糙度 (Pr)。 */
    roughness?: number;
    /** 金属度 (Pm)。 */
    metallic?: number;
    /** 光泽度 (Ps)。 */
    sheen?: number;
    /** 清漆层 (Pc)。 */
    clearcoat?: number;
    /** 清漆层粗糙度 (Pcr)。 */
    clearcoatRoughness?: number;
    /** 各向异性 (aniso)。 */
    anisotropy?: number;
    /** 各向异性旋转角度 (anisor)。 */
    anisotropyRotation?: number;

    /** 环境光贴图 (map_Ka)。 */
    ambientMap?: TextureMap;
    /** 漫反射贴图 (map_Kd)。 */
    diffuseMap?: TextureMap;
    /** 镜面反射贴图 (map_Ks)。 */
    specularMap?: TextureMap;
    /** 镜面反射指数贴图 (map_Ns)。 */
    specularExponentMap?: TextureMap;
    /** Alpha 贴图 (map_d)。 */
    alphaMap?: TextureMap;
    /** 透明度贴图 (map_Tr)。 */
    transparencyMap?: TextureMap;
    /** 凹凸贴图 (map_bump 或 bump)。 */
    bumpMap?: TextureMap;
    /** 置换贴图 (disp)。 */
    displacementMap?: TextureMap;
    /** 模版贴图 (decal)。 */
    stencilMap?: TextureMap;
    /** 自发光贴图 (map_Ke)。 */
    emissiveMap?: TextureMap;
    /** 反射贴图 (refl)。 */
    reflectionMap?: TextureMap;

    // PBR 贴图扩展
    /** 粗糙度贴图 (map_Pr)。 */
    roughnessMap?: TextureMap;
    /** 金属度贴图 (map_Pm)。 */
    metallicMap?: TextureMap;
    /** 光泽度贴图 (map_Ps)。 */
    sheenMap?: TextureMap;
    /** 法线贴图 (norm)。 */
    normalMap?: TextureMap;
    /** 各向异性贴图 (map_aniso)。 */
    anisotropyMap?: TextureMap;
    /** 各向异性旋转贴图 (map_anisor)。 */
    anisotropyRotationMap?: TextureMap;
    /** 环境遮蔽贴图 (map_ao / AmbientOcclusion)。 */
    aoMap?: TextureMap;
    /** 清漆贴图 (map_Pc)。 */
    clearcoatMap?: TextureMap;
    /** 清漆粗糙度贴图 (map_Pcr)。 */
    clearcoatRoughnessMap?: TextureMap;
    /** 金属度贴图 (Metalness / Metallic)。 */
    metalnessMap?: TextureMap;
    /**
     * 所有关联的纹理列表。
     * 当 FBX 文件不包含纹理用途元数据时，所有纹理会存储在此数组中。
     * 应用层可根据需要自行解释这些纹理的用途。
     */
    textures?: TextureMap[];
}

// 重新导出对象池类，方便外部使用
export { MatrixPool, Vector3Pool, QuaternionPool, GeometryPools } from "./common/pool";

// 重新导出通用工具类
export { MeshUtils, CurveUtils, NurbsUtils, MatrixUtils, toTypedArrays, toRawArrays, flattenSkinInfluences } from "./common/index";
