import { Vector3, Vector4 } from "@jyostudio/geometry";
import type { Model } from "../common";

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
 */
export function toTypedArrays(model: Model): Model {
    for (const mesh of model.meshes as any[]) {
        if (mesh.vertices && !(mesh.vertices instanceof Float32Array)) {
            mesh.vertices = toF32x4(mesh.vertices, 4);
        }
        if (mesh.textureCoordinates && !(mesh.textureCoordinates instanceof Float32Array)) {
            mesh.textureCoordinates = toF32x4(mesh.textureCoordinates, 2);
        }
        if (mesh.normals && !(mesh.normals instanceof Float32Array)) {
            mesh.normals = toF32x4(mesh.normals, 3);
        }
        if (mesh.colors && !(mesh.colors instanceof Float32Array)) {
            mesh.colors = toF32x4(mesh.colors, 3);
        }
        if (mesh.tangents && !(mesh.tangents instanceof Float32Array)) {
            mesh.tangents = toF32x4(mesh.tangents, 4);
        }
        if (mesh.parameterVertices && !(mesh.parameterVertices instanceof Float32Array)) {
            mesh.parameterVertices = toF32x4(mesh.parameterVertices, 4);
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
    return model;
}

/**
 * 将 TypedArray 输出还原为 Vector 对象/普通数组表示，供需要旧式处理的工具使用
 * （例如 OBJ 的 process() 三角化/法线/切线计算）。
 */
export function toRawArrays(model: Model): Model {
    for (const mesh of model.meshes as any[]) {
        if (mesh.vertices instanceof Float32Array) mesh.vertices = toVector4Array(mesh.vertices);
        if (mesh.textureCoordinates instanceof Float32Array) {
            mesh.textureCoordinates = toVector2Array(mesh.textureCoordinates);
        }
        if (mesh.normals instanceof Float32Array) mesh.normals = toVector3Array(mesh.normals);
        if (mesh.colors instanceof Float32Array) mesh.colors = toVector3Array(mesh.colors);
        if (mesh.tangents instanceof Float32Array) mesh.tangents = toVector4Array(mesh.tangents);
        if (mesh.parameterVertices instanceof Float32Array) {
            mesh.parameterVertices = toVector4Array(mesh.parameterVertices);
        }
        for (const face of mesh.faces ?? []) {
            face.vertexIndices = Array.from(face.vertexIndices);
            face.textureIndices = Array.from(face.textureIndices);
            face.normalIndices = Array.from(face.normalIndices);
            if (face.colorIndices) face.colorIndices = Array.from(face.colorIndices);
            face.tangentIndices = Array.from(face.tangentIndices);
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

function toF32x4(values: any[], stride: number): Float32Array {
    const out = new Float32Array(values.length * stride);
    for (let i = 0; i < values.length; i++) {
        const value = values[i];
        const offset = i * stride;
        out[offset] = value.x;
        out[offset + 1] = value.y;
        out[offset + 2] = value.z;
        if (stride > 3) out[offset + 3] = value.w ?? 1;
    }
    return out;
}

function toU32(values: number[] | Uint32Array): Uint32Array {
    return values instanceof Uint32Array ? values : Uint32Array.from(values);
}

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

function convertSkin(skin: any): void {
    const flat = flattenSkinInfluences(skin.jointIndices, skin.jointWeights);
    skin.jointOffsets = flat.jointOffsets;
    skin.jointIndices = flat.jointIndices;
    skin.jointWeights = flat.jointWeights;
}

/**
 * 将“每顶点一个影响数组”的蒙皮数据扁平化为 offsets + 连续索引/权重数组。
 */
export function flattenSkinInfluences(
    jointIndices: number[][],
    jointWeights: number[][]
): { jointOffsets: Uint32Array; jointIndices: Uint32Array; jointWeights: Float32Array } {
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

function toVector4Array(values: Float32Array): Vector4[] {
    const out: Vector4[] = [];
    for (let i = 0; i < values.length; i += 4) {
        out.push(new Vector4(values[i], values[i + 1], values[i + 2], values[i + 3]));
    }
    return out;
}

function toVector3Array(values: Float32Array): Vector3[] {
    const out: Vector3[] = [];
    for (let i = 0; i < values.length; i += 3) {
        out.push(new Vector3(values[i], values[i + 1], values[i + 2]));
    }
    return out;
}

function toVector2Array(values: Float32Array): Vector3[] {
    const out: Vector3[] = [];
    for (let i = 0; i < values.length; i += 2) {
        out.push(new Vector3(values[i], values[i + 1], 0));
    }
    return out;
}

function splitMatrixArray(values: Float32Array): number[][] {
    const out: number[][] = [];
    for (let i = 0; i < values.length; i += 16) {
        out.push(Array.from(values.subarray(i, i + 16)));
    }
    return out;
}
