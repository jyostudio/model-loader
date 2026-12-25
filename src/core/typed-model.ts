import { Vector3, Vector4 } from "@jyostudio/math";
import type { Model } from "./model";
import { isLazyPropertyPending } from "./lazy-property";

/** 空索引数组共享实例（只读约定与 MeshBuilder / glTF 输出一致，避免逐面重复分配）。 */
const EMPTY_UINT32 = new Uint32Array(0);

/**
 * 将加载器内部的 Vector 对象/普通数组表示转换为紧凑的 TypedArray 输出。
 *
 * 输出约定：
 * - mesh.vertices / parameterVertices：每顶点 4 个 float（xyzw）
 * - mesh.textureCoordinates：每项 2 个 float（uv）
 * - mesh.normals / colors：每项 3 个 float（xyz / rgb）
 * - mesh.tangents：每项 4 个 float（xyzw）
 * - face 的索引数组：Uint32Array
 * - mesh.skin：扁平化 jointOffsets / jointIndices / jointWeights
 * - skinningData.bindPose / inverseBindPose：每骨骼 16 个 float（行主序）
 * - skinningData.skeletonHierarchy：Int32Array；inheritTypes：Uint8Array
 * - animationClips 的 keyframe.transform：Float32Array(16)
 * @param model 待原地转换的模型。
 * @returns 转换为 TypedArray 后的同一模型对象。
 */
export function toTypedArrays(model: Model): Model {
    for (const mesh of model.meshes as any[]) {
        if (mesh.vertices && !(mesh.vertices instanceof Float32Array)) {
            mesh.vertices = toF32(mesh.vertices, 4);
        }
        if (mesh.textureCoordinates && !(mesh.textureCoordinates instanceof Float32Array)) {
            mesh.textureCoordinates = toF32(mesh.textureCoordinates, 2);
        }
        if (mesh.textureCoordinateW && !(mesh.textureCoordinateW instanceof Float32Array)) {
            mesh.textureCoordinateW = Float32Array.from(mesh.textureCoordinateW);
        }
        if (mesh.normals && !(mesh.normals instanceof Float32Array)) {
            mesh.normals = toF32(mesh.normals, 3);
        }
        if (mesh.colors && !(mesh.colors instanceof Float32Array)) {
            mesh.colors = toF32(mesh.colors, 3);
        }
        if (mesh.tangents && !(mesh.tangents instanceof Float32Array)) {
            mesh.tangents = toF32(mesh.tangents, 4);
        }
        if (mesh.parameterVertices && !(mesh.parameterVertices instanceof Float32Array)) {
            mesh.parameterVertices = toF32(mesh.parameterVertices, 4);
        }
        if (mesh.colorAlphas && !(mesh.colorAlphas instanceof Float32Array)) {
            mesh.colorAlphas = Float32Array.from(mesh.colorAlphas);
        }
        convertLayerSetsToTyped(mesh);
        if (Array.isArray(mesh.morphTargets)) {
            for (const target of mesh.morphTargets) {
                if (Array.isArray(target.positions)) target.positions = Float32Array.from(target.positions);
                if (Array.isArray(target.normals)) target.normals = Float32Array.from(target.normals);
                if (Array.isArray(target.tangents)) target.tangents = Float32Array.from(target.tangents);
                if (Array.isArray(target.vertexIndices)) target.vertexIndices = Uint32Array.from(target.vertexIndices);
            }
        }
        for (const face of mesh.faces ?? []) {
            face.vertexIndices = toU32(face.vertexIndices);
            face.textureIndices = toU32(face.textureIndices);
            face.normalIndices = toU32(face.normalIndices);
            if (face.colorIndices) face.colorIndices = toU32(face.colorIndices);
            face.tangentIndices = toU32(face.tangentIndices);
        }
        if (mesh.skin && !mesh.skin.jointOffsets) {
            convertSkin(mesh.skin);
        }
        for (const key of ["textureCoordinates", "textureCoordinateW", "normals", "colors", "tangents", "parameterVertices", "colorAlphas"]) {
            const value = mesh[key];
            if (value instanceof Float32Array && value.length === 0) mesh[key] = undefined;
        }
    }

    const skinning = model.skinningData as any;
    if (skinning) {
        if (skinning.bindPose && !(skinning.bindPose instanceof Float32Array)) {
            skinning.bindPose = toMatrixArray(skinning.bindPose);
        }
        if (skinning.inverseBindPose && !(skinning.inverseBindPose instanceof Float32Array)) {
            skinning.inverseBindPose = toMatrixArray(skinning.inverseBindPose);
        }
        if (skinning.skeletonHierarchy && !(skinning.skeletonHierarchy instanceof Int32Array)) {
            skinning.skeletonHierarchy = Int32Array.from(skinning.skeletonHierarchy);
        }
        if (skinning.inheritTypes && !(skinning.inheritTypes instanceof Uint8Array)) {
            skinning.inheritTypes = Uint8Array.from(skinning.inheritTypes);
        }
    }
    convertAnimationClips(model.animationClips);
    convertAnimationClips((model as any).skinningData?.animationClips);
    return model;
}

/**
 * 将 TypedArray 输出还原为 Vector 对象/普通数组表示，供需要旧式处理的工具使用
 * （例如 OBJ 的 process() 三角化/法线/切线计算）。
 * @param model 待原地还原的模型。
 * @returns 还原为旧式数组表示后的同一模型对象。
 */
export function toRawArrays(model: Model): Model {
    for (const mesh of model.meshes as any[]) {
        if (mesh.vertices instanceof Float32Array) mesh.vertices = toVector4Array(mesh.vertices);
        if (mesh.textureCoordinates instanceof Float32Array) {
            mesh.textureCoordinates = toVector2Array(mesh.textureCoordinates);
        }
        if (mesh.textureCoordinateW instanceof Float32Array) {
            mesh.textureCoordinateW = Array.from(mesh.textureCoordinateW);
        }
        if (mesh.normals instanceof Float32Array) mesh.normals = toVector3Array(mesh.normals);
        if (mesh.colors instanceof Float32Array) mesh.colors = toVector3Array(mesh.colors);
        if (mesh.tangents instanceof Float32Array) mesh.tangents = toVector4Array(mesh.tangents);
        if (mesh.parameterVertices instanceof Float32Array) {
            mesh.parameterVertices = toVector4Array(mesh.parameterVertices);
        }
        if (mesh.colorAlphas instanceof Float32Array) mesh.colorAlphas = Array.from(mesh.colorAlphas);
        convertLayerSetsToRaw(mesh);
        if (Array.isArray(mesh.morphTargets)) {
            for (const target of mesh.morphTargets) {
                if (target.positions instanceof Float32Array) target.positions = Array.from(target.positions);
                if (target.normals instanceof Float32Array) target.normals = Array.from(target.normals);
                if (target.tangents instanceof Float32Array) target.tangents = Array.from(target.tangents);
                if (target.vertexIndices instanceof Uint32Array) target.vertexIndices = Array.from(target.vertexIndices);
            }
        }
        for (const face of mesh.faces ?? []) {
            // 已经是普通数组的字段无需再复制（OBJ 等旧式原始模型直接复用）；仅 TypedArray 等需还原为数组。
            if (!Array.isArray(face.vertexIndices)) face.vertexIndices = Array.from(face.vertexIndices);
            if (!Array.isArray(face.textureIndices)) face.textureIndices = Array.from(face.textureIndices);
            if (!Array.isArray(face.normalIndices)) face.normalIndices = Array.from(face.normalIndices);
            if (face.colorIndices && !Array.isArray(face.colorIndices)) face.colorIndices = Array.from(face.colorIndices);
            if (!Array.isArray(face.tangentIndices)) face.tangentIndices = Array.from(face.tangentIndices);
        }
        if (mesh.skin?.jointOffsets) {
            unflattenSkin(mesh.skin);
        }
    }
    const skinning = model.skinningData as any;
    if (skinning) {
        if (skinning.bindPose instanceof Float32Array) {
            skinning.bindPose = splitMatrixArray(skinning.bindPose);
        }
        if (skinning.inverseBindPose instanceof Float32Array) {
            skinning.inverseBindPose = splitMatrixArray(skinning.inverseBindPose);
        }
        if (skinning.skeletonHierarchy instanceof Int32Array) {
            skinning.skeletonHierarchy = Array.from(skinning.skeletonHierarchy);
        }
        if (skinning.inheritTypes instanceof Uint8Array) {
            skinning.inheritTypes = Array.from(skinning.inheritTypes);
        }
    }
    return model;
}

/**
 * 将网格的多 UV、法线、颜色和切线层数据转换为 `Float32Array`。
 * @param mesh 待转换的网格对象；各层数据会被原地替换。
 */
function convertLayerSetsToTyped(mesh: any): void {
    if (Array.isArray(mesh.uvSets)) {
        for (const set of mesh.uvSets) {
            if (set.textureCoordinates && !(set.textureCoordinates instanceof Float32Array)) {
                set.textureCoordinates = toF32(set.textureCoordinates, 2);
            }
        }
    }
    if (Array.isArray(mesh.normalSets)) {
        for (const set of mesh.normalSets) {
            if (set.normals && !(set.normals instanceof Float32Array)) {
                set.normals = toF32(set.normals, 3);
            }
        }
    }
    if (Array.isArray(mesh.colorSets)) {
        for (const set of mesh.colorSets) {
            if (set.colors && !(set.colors instanceof Float32Array)) {
                set.colors = toF32(set.colors, 3);
            }
            if (set.colorAlphas && !(set.colorAlphas instanceof Float32Array)) {
                set.colorAlphas = Float32Array.from(set.colorAlphas);
            }
        }
    }
    if (Array.isArray(mesh.tangentSets)) {
        for (const set of mesh.tangentSets) {
            if (set.tangents && !(set.tangents instanceof Float32Array)) {
                set.tangents = toF32(set.tangents, 4);
            }
        }
    }
}

/**
 * 将网格的多 UV、法线、颜色和切线层数据还原为 Vector 或普通数组。
 * @param mesh 待还原的网格对象；各层数据会被原地替换。
 */
function convertLayerSetsToRaw(mesh: any): void {
    if (Array.isArray(mesh.uvSets)) {
        for (const set of mesh.uvSets) {
            if (set.textureCoordinates instanceof Float32Array) set.textureCoordinates = toVector2Array(set.textureCoordinates);
        }
    }
    if (Array.isArray(mesh.normalSets)) {
        for (const set of mesh.normalSets) {
            if (set.normals instanceof Float32Array) set.normals = toVector3Array(set.normals);
        }
    }
    if (Array.isArray(mesh.colorSets)) {
        for (const set of mesh.colorSets) {
            if (set.colors instanceof Float32Array) set.colors = toVector3Array(set.colors);
            if (set.colorAlphas instanceof Float32Array) set.colorAlphas = Array.from(set.colorAlphas);
        }
    }
    if (Array.isArray(mesh.tangentSets)) {
        for (const set of mesh.tangentSets) {
            if (set.tangents instanceof Float32Array) set.tangents = toVector4Array(set.tangents);
        }
    }
}

/**
 * 将动画片段中每个关键帧的变换矩阵统一转换为 `Float32Array`。
 * @param clips 以片段名称为键的动画片段映射；为空时直接返回。
 */
function convertAnimationClips(clips: any): void {
    if (!clips) return;
    for (const clip of Object.values<any>(clips)) {
        if (!clip) continue;
        // 惰性 keyframes 首次生成时已经输出 Float32Array，这里跳过读取以避免提前触发烘焙。
        if (isLazyPropertyPending(clip, "keyframes")) continue;
        if (!Array.isArray(clip.keyframes)) continue;
        for (const keyframe of clip.keyframes) {
            const transform = keyframe.transform;
            if (transform instanceof Float32Array) continue;
            if (transform && ArrayBuffer.isView(transform)) {
                keyframe.transform = Float32Array.from(transform as any);
            } else if (Array.isArray(transform)) {
                keyframe.transform = Float32Array.from(transform);
            } else if (transform && transform.values) {
                keyframe.transform = Float32Array.from(transform.values);
            }
        }
    }
}

/**
 * 将含 `x`、`y`、`z`、`w` 分量的对象数组展平为 `Float32Array`。
 * @param values 含分量字段的对象数组。
 * @param stride 每个元素写入的分量数（例如位置 4、法线 3、UV 2）。
 * @returns 按元素顺序连续排列的浮点数组；缺少的 `w` 分量按 1 写入。
 */
function toF32(values: any[], stride: number): Float32Array {
    const out = new Float32Array(values.length * stride);
    for (let i = 0; i < values.length; i++) {
        const value = values[i];
        const offset = i * stride;
        out[offset] = value.x;
        if (stride > 1) out[offset + 1] = value.y;
        if (stride > 2) out[offset + 2] = value.z;
        if (stride > 3) out[offset + 3] = value.w ?? 1;
    }
    return out;
}

/**
 * 将索引数据统一为 `Uint32Array`。
 * @param values 普通索引数组或已有的 `Uint32Array`。
 * @returns 已有的 `Uint32Array` 本身，或由普通数组新建的 `Uint32Array`。
 */
function toU32(values: number[] | Uint32Array): Uint32Array {
    if (values instanceof Uint32Array) return values;
    if (values.length === 0) return EMPTY_UINT32;
    return Uint32Array.from(values);
}

/**
 * 将矩阵列表展平为每个矩阵连续占 16 个元素的 `Float32Array`。
 * @param matrices 矩阵对象、一维数组或含 `values` 分量的矩阵数据列表。
 * @returns 按行主序连续排列的浮点矩阵数据。
 */
function toMatrixArray(matrices: any[]): Float32Array {
    const out = new Float32Array(matrices.length * 16);
    let offset = 0;
    for (const matrix of matrices) {
        // 注意：Float32Array/Array 自带 values() 方法，不能直接读 .values 属性
        if (matrix instanceof Float32Array || Array.isArray(matrix)) {
            for (let i = 0; i < 16; i++) out[offset + i] = matrix[i];
        } else {
            const values = matrix.values;
            for (let i = 0; i < 16; i++) out[offset + i] = values[i];
        }
        offset += 16;
    }
    return out;
}

/**
 * 将按顶点分组的蒙皮影响数组展平，并把结果写回蒙皮对象。
 * @param skin 含 `jointIndices` 与 `jointWeights` 的蒙皮对象；转换结果会写回其 `jointOffsets` 等字段。
 */
function convertSkin(skin: any): void {
    const flat = flattenSkinInfluences(skin.jointIndices, skin.jointWeights);
    skin.jointOffsets = flat.jointOffsets;
    skin.jointIndices = flat.jointIndices;
    skin.jointWeights = flat.jointWeights;
}

/**
 * 将“每顶点一个影响数组”的蒙皮数据扁平化为 offsets + 连续索引/权重数组。
 * @param jointIndices 每个顶点对应的骨骼索引数组。
 * @param jointWeights 每个顶点对应的骨骼权重数组，与索引数组逐项对应。
 * @returns 每个顶点影响区间的起始偏移，以及拼接后的骨骼索引和权重数组。
 */
export function flattenSkinInfluences(
    jointIndices: number[][],
    jointWeights: number[][]
): {
    /** 每个顶点影响区间的起始偏移，长度为顶点数加一。 */
    jointOffsets: Uint32Array;
    /** 各顶点影响按顺序连续拼接后的骨骼索引。 */
    jointIndices: Uint32Array;
    /** 各顶点影响按顺序连续拼接后的权重。 */
    jointWeights: Float32Array
} {
    const vertexCount = jointIndices.length;
    const offsets = new Uint32Array(vertexCount + 1);
    let total = 0;
    for (let i = 0; i < vertexCount; i++) {
        offsets[i] = total;
        total += jointIndices[i].length;
    }
    offsets[vertexCount] = total;
    const flatIndices = new Uint32Array(total);
    const flatWeights = new Float32Array(total);
    let offset = 0;
    for (let i = 0; i < vertexCount; i++) {
        const indices = jointIndices[i];
        const weights = jointWeights[i];
        for (let k = 0; k < indices.length; k++) {
            flatIndices[offset] = indices[k];
            flatWeights[offset] = weights[k];
            offset++;
        }
    }
    return { jointOffsets: offsets, jointIndices: flatIndices, jointWeights: flatWeights };
}

/**
 * 根据 `jointOffsets` 将扁平蒙皮数据拆回每顶点一个索引数组和一个权重数组。
 * @param skin 含扁平蒙皮字段的蒙皮对象；转换会原地删除 `jointOffsets` 并写回嵌套数组。
 */
function unflattenSkin(skin: any): void {
    const offsets = skin.jointOffsets;
    const jointIndices: number[][] = [];
    const jointWeights: number[][] = [];
    for (let v = 0; v < offsets.length - 1; v++) {
        const indices: number[] = [];
        const weights: number[] = [];
        for (let k = offsets[v]; k < offsets[v + 1]; k++) {
            indices.push(skin.jointIndices[k]);
            weights.push(skin.jointWeights[k]);
        }
        jointIndices.push(indices);
        jointWeights.push(weights);
    }
    skin.jointIndices = jointIndices;
    skin.jointWeights = jointWeights;
    delete skin.jointOffsets;
}

/**
 * 将连续的四分量数据拆分为 `Vector4` 数组。
 * @param values 每个元素占 4 个 float 的分量数组。
 * @returns `Vector4` 数组；缺失的 `w` 分量取 1。
 */
function toVector4Array(values: Float32Array): Vector4[] {
    const out: Vector4[] = [];
    for (let i = 0; i < values.length; i += 4) {
        out.push(new Vector4(values[i], values[i + 1], values[i + 2], values[i + 3] ?? 1));
    }
    return out;
}

/**
 * 将连续的三分量数据拆分为 `Vector3` 数组。
 * @param values 每个元素占 3 个 float 的分量数组。
 * @returns `Vector3` 数组。
 */
function toVector3Array(values: Float32Array): Vector3[] {
    const out: Vector3[] = [];
    for (let i = 0; i < values.length; i += 3) {
        out.push(new Vector3(values[i], values[i + 1], values[i + 2]));
    }
    return out;
}

/**
 * 将连续的二维分量数据拆分为 `Vector3` 数组，第三个分量固定为 0。
 * @param values 每个元素占 2 个 float 的分量数组。
 * @returns 使用二维分量构造且 `z` 为 0 的 `Vector3` 数组。
 */
function toVector2Array(values: Float32Array): Vector3[] {
    const out: Vector3[] = [];
    for (let i = 0; i < values.length; i += 2) {
        out.push(new Vector3(values[i], values[i + 1], 0));
    }
    return out;
}

/**
 * 将连续排列的矩阵数据按每 16 个元素拆分。
 * @param values 连续排列的矩阵分量数据。
 * @returns 每个元素为包含 16 个矩阵分量的普通数组。
 */
function splitMatrixArray(values: Float32Array): number[][] {
    const out: number[][] = [];
    for (let i = 0; i < values.length; i += 16) {
        out.push(Array.from(values.subarray(i, i + 16)));
    }
    return out;
}
