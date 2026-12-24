/**
 * 核心模块入口：统一模型类型、几何处理、动画与工具类。
 */

export * from "./model.js";
export * from "./load-options.js";
export { MeshUtils, triangulateFace } from "./mesh-utils.js";
export { CurveUtils } from "./curve-utils.js";
export { NurbsUtils } from "./nurbs-utils.js";
export { VertexCacheUtils, type VertexCacheData } from "./vertex-cache.js";
export { ConstraintUtils } from "./constraint-utils.js";
export { LayeredTextureUtils, type ResolvedLayeredTexture, type LayeredTextureImage } from "./layered-texture-utils.js";
export { toTypedArrays, toRawArrays, flattenSkinInfluences } from "./typed-model.js";
export * from "./animation-utils.js";
export { MatrixPool, Vector3Pool, QuaternionPool, GeometryPools } from "./pool.js";
