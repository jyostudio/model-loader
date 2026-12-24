import { Vector3, Vector4, Matrix, Quaternion } from "@jyostudio/math";
import type { AnimationClip, SkinInfo, SkinningData } from "./animation-utils.js";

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
 * 一组 UV 坐标（FBX 多 UV Set 时使用；数组按 corner 顺序展开）。
 */
export interface UVSet {
    /** UV Set 名称。 */
    name?: string;
    /** 每项 2 个 float（uv）。 */
    textureCoordinates: Float32Array;
}

/** 一组法线（FBX 多法线层时使用；数组按 corner 顺序展开）。 */
export interface NormalSet {
    /** 法线层名称。 */
    name?: string;
    /** 每项 3 个 float（xyz）。 */
    normals: Float32Array;
}

/** 一组颜色（FBX 多颜色层时使用；数组按 corner 顺序展开）。 */
export interface ColorSet {
    /** 颜色层名称。 */
    name?: string;
    /** 每项 3 个 float（rgb）。 */
    colors: Float32Array;
    /** 每项对应 alpha；未提供时视为 1。 */
    colorAlphas?: Float32Array;
}

/** 一组切线（FBX 多切线层时使用；数组按 corner 顺序展开）。 */
export interface TangentSet {
    /** 切线层名称。 */
    name?: string;
    /** 每项 4 个 float（xyzw）。 */
    tangents: Float32Array;
}

/** BlendShape / Morph target 数据。 */
export interface MorphTarget {
    /** Morph target 名称。 */
    name?: string;
    /** 所属 BlendShapeChannel 名称。 */
    channel?: string;
    /** 默认权重（0-1）。 */
    weight?: number;
    /** FBX FullWeights 中该 target 的满权重阈值（百分比，0-100）。 */
    fullWeight?: number;
    /** 受影响的顶点索引（缺失时按完整顶点序列处理）。 */
    vertexIndices?: Uint32Array | number[];
    /** 目标位置的增量（每顶点 3 个 float；按 vertexIndices 或全量顶点顺序）。 */
    positions?: Float32Array;
    /** 目标法线的增量（每顶点 3 个 float）。 */
    normals?: Float32Array;
    /** 目标切线的增量（每顶点 4 个 float）。 */
    tangents?: Float32Array;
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
 * 成员以字符串字面量写入 `Mesh.type`，便于 JSON 序列化和严格相等比较；
 * 这里只需要编译期类型约束，因此使用 TypeScript 字符串枚举，而不包装为运行时枚举对象。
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
    /** OBJ vt 的第三个 w 分量（每项 1 个 float；缺失时可由消费者视为 0）。 */
    textureCoordinateW?: Float32Array;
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
    /** 主 UV 层名称（单层或多层时均可用）。 */
    uvSetName?: string;
    /** 主法线层名称。 */
    normalSetName?: string;
    /** 主颜色层名称。 */
    colorSetName?: string;
    /** 主切线层名称。 */
    tangentSetName?: string;
    /** FBX 多 UV 集合：存在多个层时提供全部层（第 0 层与 textureCoordinates 指向同一数组，按 corner 顺序展开）。 */
    uvSets?: UVSet[];
    /** FBX 多法线集合（存在多个层时提供全部层，第 0 层与 normals 一致）。 */
    normalSets?: NormalSet[];
    /** FBX 多颜色集合（存在多个层时提供全部层，第 0 层与 colors 一致）。 */
    colorSets?: ColorSet[];
    /** FBX 多切线集合（存在多个层时提供全部层，第 0 层与 tangents 一致）。 */
    tangentSets?: TangentSet[];
    /** 每个颜色项对应的 alpha（长度与 colors 项数一致）。 */
    colorAlphas?: Float32Array;
    /** 关联的顶点缓存变形器（仅当存在 VertexCache 时提供）。 */
    cacheDeformers?: CacheDeformerInfo[];
    /** 已加载的顶点缓存采样帧（若通过 FBXLoader.load 读取 .pc2/.mc）。 */
    vertexCacheFrames?: Float32Array[];
    /** 顶点缓存起始帧。 */
    vertexCacheStartFrame?: number;
    /** 顶点缓存采样步长（帧）。 */
    vertexCacheSampleRate?: number;
    /** BlendShape / Morph 形态目标列表。 */
    morphTargets?: MorphTarget[];
    /** 蒙皮信息。 */
    skin?: SkinInfo;
}

/** FBX 顶点缓存变形器元数据（.mc/.pc2 等缓存文件由消费端读取）。 */
export interface CacheDeformerInfo {
    /** Deformer 节点 ID。 */
    id?: string;
    /** Deformer 名称。 */
    name?: string;
    /** 关联 Geometry/Model ID。 */
    geometryId?: string;
    /** 关联 Cache 对象 ID。 */
    cacheId?: string;
    /** 通道名称（ChannelName，例如 "FbxCacheExport" 或 "Positions"）。 */
    channelName?: string;
    /** 通道类型原始枚举。 */
    channelType?: number;
    /** 是否启用。 */
    active?: boolean;
    /** CacheSet 名称。 */
    cacheSet?: string;
    /** 缓存相对文件名。 */
    fileName?: string;
    /** 缓存绝对文件名。 */
    absoluteFileName?: string;
    /** 缓存文件类型原始枚举。 */
    cacheFileType?: number;
}

/** FBX 分层纹理（保留层顺序与各层 TextureMap）。 */
export interface LayeredTexture {
    /** 节点 ID。 */
    id?: string;
    /** 名称。 */
    name?: string;
    /** 各层混合模式原始数值。 */
    blendModes?: number[];
    /** 混合模式名称（Translucent/Additive/Modulate/...）。 */
    blendModeNames?: string[];
    /** 各层 Alpha 权重（原始数值）。 */
    alpha?: number[];
    /** 按连接顺序展开的纹理层（含嵌套层）。 */
    textures?: TextureMap[];
    /** 嵌套的 LayeredTexture 子树。 */
    children?: LayeredTexture[];
}

/** FBX 约束目标。 */
export interface ConstraintTarget {
    /** 目标 Model ID。 */
    modelId?: string;
    /** 目标权重（0-1，按 FBX Weight 百分比换算）。 */
    weight?: number;
    /** 目标平移偏移。 */
    translationOffset?: number[];
    /** 目标旋转偏移。 */
    rotationOffset?: number[];
    /** 目标缩放偏移。 */
    scalingOffset?: number[];
}

/** FBX 约束节点（结构化目标、权重、偏移与轴向开关）。 */
export interface Constraint {
    /** 节点 ID。 */
    id?: string;
    /** 名称。 */
    name?: string;
    /** 约束类型（Aim/Parent/Position/Rotation/Scale/Single Chain IK 等）。 */
    type?: string;
    /** 被约束的 Model ID。 */
    modelId?: string;
    /** 是否启用。 */
    active?: boolean;
    /** 约束总体权重（0-1）。 */
    weight?: number;
    /** 约束目标列表。 */
    targets?: ConstraintTarget[];
    /** Parent 约束的平移偏移。 */
    translation?: number[];
    /** Parent 约束的旋转偏移。 */
    rotation?: number[];
    /** Parent 约束的缩放偏移。 */
    scaling?: number[];
    /** Aim 约束的对齐方向向量。 */
    aimVector?: number[];
    /** Aim 约束的上方向向量。 */
    upVector?: number[];
    /** Aim 约束的世界坐标上方向类型。 */
    worldUpType?: number;
    /** Aim 约束中作为世界上方向参照的节点 ID。 */
    worldUpNodeId?: string;
    /** 各轴平移影响开关。 */
    affectTranslation?: [boolean, boolean, boolean];
    /** 各轴旋转影响开关。 */
    affectRotation?: [boolean, boolean, boolean];
    /** 各轴缩放影响开关。 */
    affectScaling?: [boolean, boolean, boolean];
    /** Properties70/60 的原始属性字典。 */
    properties?: { [name: string]: any };
}

/** FBX 场景节点（保留层级、本地/世界变换以及与网格/动画的关联）。 */
export interface SceneNode {
    /** FBX 节点 ID。 */
    id?: string;
    /** 节点名称。 */
    name: string;
    /** 节点类型（Mesh/Null/LimbNode/Camera/Light/NurbsCurve/NurbsSurface 等）。 */
    type?: string;
    /** 父节点在 Model.nodes 中的索引；根节点为 -1 或省略。 */
    parent?: number;
    /** 本地变换（16 float 行主序；FBX 源坐标）。 */
    localTransform?: Float32Array;
    /** 世界变换（16 float 行主序；已含单位/轴向修正）。 */
    worldTransform?: Float32Array;
    /** 对应的 Model.meshes 索引（若该节点产出网格）。 */
    meshIndex?: number;
    /** 网格顶点烘焙时使用过的完整世界矩阵（逆矩阵可用于还原节点空间）。 */
    meshWorldTransform?: Float32Array;
    /** 关联的 Camera 在 Model.cameras 中的索引。 */
    cameraIndex?: number;
    /** 关联的 Light 在 Model.lights 中的索引。 */
    lightIndex?: number;
}

/**
 * FBX Camera 节点（保留基础光学参数与烘焙后的世界矩阵）。
 */
export interface Camera {
    /** 节点名称。 */
    name: string;
    /** FBX 节点 ID。 */
    id?: string;
    /** 相机投影类型。 */
    type?: string;
    /** 世界变换矩阵（行主序）。 */
    worldTransform?: Matrix;
    /** 焦距（mm）。 */
    focalLength?: number;
    /** 垂直视场角（度）。 */
    fieldOfView?: number;
    /** 水平视场角（度）。 */
    fieldOfViewX?: number;
    /** 垂直视场角（度）。 */
    fieldOfViewY?: number;
    /** 胶片宽度（mm）。 */
    filmWidth?: number;
    /** 胶片高度（mm）。 */
    filmHeight?: number;
    /** 近裁剪面。 */
    nearPlane?: number;
    /** 远裁剪面。 */
    farPlane?: number;
    /** 宽高比。 */
    aspectRatio?: number;
}

/**
 * FBX Light 节点（保留基础灯光参数与烘焙后的世界矩阵）。
 */
export interface Light {
    /** 节点名称。 */
    name: string;
    /** FBX 节点 ID。 */
    id?: string;
    /** 灯光类型（Point/Spot/Directional/Area 等）。 */
    type?: string;
    /** 世界变换矩阵（行主序）。 */
    worldTransform?: Matrix;
    /** 颜色。 */
    color?: Vector3;
    /** 强度（Intensity）。 */
    intensity?: number;
    /** 聚光外角（度）。 */
    coneAngle?: number;
    /** 聚光内角（度）。 */
    innerConeAngle?: number;
    /** 衰减类型。 */
    decayType?: number;
    /** 是否投射阴影。 */
    castShadows?: boolean;
}

/**
 * 模型接口。
 * @interface
 */
export interface Model {
    /** 模型名称。 */
    name: string;
    /** 源文件格式标识（obj/fbx/gltf/glb/stl/step/iges/ply/3mf/usd/usda/usdc/usdz/3ds/dae）。 */
    format?: string;
    /** 格式相关的源元数据（版本、单位、原始上轴、生成器等）。 */
    metadata?: { [key: string]: any };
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
    /** FBX 场景节点列表（含层级信息）。 */
    nodes?: SceneNode[];
    /** FBX 约束节点集合（原始结构与属性）。 */
    constraints?: Constraint[];
    /** FBX 顶点缓存变形器列表（.mc/.pc2 等文件元数据）。 */
    caches?: CacheDeformerInfo[];
    /** FBX 相机节点集合。 */
    cameras?: Camera[];
    /** FBX 灯光节点集合。 */
    lights?: Light[];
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
        /** 纹理色彩空间（MTL -colorspace 扩展）。 */
        colorspace?: string;
    };
    /** FBX 纹理使用的 UV Set 名称（如 "UVMap"、"UVChannel_1"）。 */
    uvSet?: string;
    /** FBX 纹理类型（TextureType / TextureTypeUse）。 */
    textureType?: string;
    /** FBX 纹理用途（TextureUse）。 */
    textureUse?: string;
    /** FBX 纹理 UV 平移（Translation）。 */
    translation?: [number, number];
    /** FBX 纹理 UV 缩放（Scaling）。 */
    scaling?: [number, number];
    /** FBX 纹理 UV 旋转 [u, v, w]（Rotation）。 */
    rotation?: [number, number, number];
    /** FBX 纹理 UV 旋转轴心（RotationPivot）。 */
    rotationPivot?: [number, number];
    /** FBX 水平/Wrap 模式。 */
    wrapModeU?: string;
    /** FBX 垂直/Wrap 模式。 */
    wrapModeV?: string;
    /** FBX 纹理裁剪区域 [u0, v0, u1, v1]（Crop）。 */
    crop?: [number, number, number, number];
    /** FBX Alpha 来源。 */
    alphaSource?: string;
    /** FBX 是否预乘 Alpha。 */
    premultiplyAlpha?: boolean;
    /** FBX 混合/透射模式。 */
    blendMode?: string;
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
    /** 漫反射系数（DiffuseFactor）。 */
    diffuseFactor?: number;
    /** 环境光系数（AmbientFactor）。 */
    ambientFactor?: number;
    /** 镜面反射系数（SpecularFactor）。 */
    specularFactor?: number;
    /** 自发光系数（EmissiveFactor）。 */
    emissiveFactor?: number;
    /** 透明系数（TransparencyFactor）。 */
    transparencyFactor?: number;
    /** 反射系数（ReflectionFactor）。 */
    reflectionFactor?: number;
    /** 位移系数（DisplacementFactor）。 */
    displacementFactor?: number;
    /** 凹凸系数（BumpFactor）。 */
    bumpFactor?: number;
    /** 透明颜色（TransparentColor）。 */
    transparentColor?: Vector3;
    /** 反射颜色（ReflectionColor）。 */
    reflectionColor?: Vector3;
    /** MTL spectral 指令引用的文件（按指令名保存，如 Ka/Kd/Ks/Ke/Tf）。 */
    spectralFiles?: { [statement: string]: string };
    /** MTL spectral 引用及解码后的采样/RGB 结果（由 MTLLoader.load 填充）。 */
    spectralData?: {
        [statement: string]: {
            /** 光谱数据文件的路径或引用名。 */
            file: string;
            /** 光谱强度系数。 */
            factor?: number;
            /** 从文件读取的波长与强度采样对。 */
            samples?: Array<{
                /** 采样波长。 */
                wavelength: number;
                /** 该波长对应的采样强度。 */
                value: number
            }>;
            /** 由光谱采样换算得到的线性 RGB 颜色。 */
            rgb?: Vector3
        }
    };
    /** 分层纹理（存在 LayeredTexture 连接时提供）。 */
    layeredTextures?: LayeredTexture[];
    /**
     * 所有关联的纹理列表。
     * 当 FBX 文件不包含纹理用途元数据时，所有纹理会存储在此数组中。
     * 应用层可根据需要自行解释这些纹理的用途。
     */
    textures?: TextureMap[];
}
