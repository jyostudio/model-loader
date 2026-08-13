import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { FBXLoader } from '../dist/index.js';

const EPSILON = 2e-4;
const IDENTITY = [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1
];
const TEXTURE_MAP_KEYS = [
    'ambientMap', 'diffuseMap', 'specularMap', 'specularExponentMap',
    'alphaMap', 'transparencyMap', 'bumpMap', 'displacementMap',
    'stencilMap', 'emissiveMap', 'reflectionMap', 'roughnessMap',
    'metallicMap', 'sheenMap', 'normalMap', 'anisotropyMap',
    'anisotropyRotationMap', 'aoMap', 'clearcoatMap',
    'clearcoatRoughnessMap', 'metalnessMap'
];

function multiply(a, b) {
    const result = new Array(16).fill(0);
    for (let row = 0; row < 4; row++) {
        for (let column = 0; column < 4; column++) {
            for (let index = 0; index < 4; index++) {
                result[row * 4 + column] += a[row * 4 + index] * b[index * 4 + column];
            }
        }
    }
    return result;
}

function maxMatrixError(actual, expected) {
    return Math.max(...actual.map((value, index) => Math.abs(value - expected[index])));
}

function globalize(localTransforms, hierarchy) {
    const globalTransforms = [];
    const boneCount = localTransforms instanceof Float32Array
        ? localTransforms.length / 16
        : localTransforms.length;
    const matrixAt = (index) => localTransforms instanceof Float32Array
        ? localTransforms.subarray(index * 16, index * 16 + 16)
        : localTransforms[index];
    for (let index = 0; index < boneCount; index++) {
        const parent = hierarchy[index];
        globalTransforms[index] = parent >= 0
            ? multiply(matrixAt(index), globalTransforms[parent])
            : matrixAt(index);
    }
    return globalTransforms;
}

function transformPosition(vertex, matrix) {
    return [
        vertex.x * matrix[0] + vertex.y * matrix[4] + vertex.z * matrix[8] + matrix[12],
        vertex.x * matrix[1] + vertex.y * matrix[5] + vertex.z * matrix[9] + matrix[13],
        vertex.x * matrix[2] + vertex.y * matrix[6] + vertex.z * matrix[10] + matrix[14]
    ];
}

function skinPosition(mesh, vertexIndex, globalTransforms, skinningData) {
    const result = [0, 0, 0];
    const offset = mesh.skin.jointOffsets[vertexIndex];
    const end = mesh.skin.jointOffsets[vertexIndex + 1];
    const vertex = {
        x: mesh.vertices[vertexIndex * 4],
        y: mesh.vertices[vertexIndex * 4 + 1],
        z: mesh.vertices[vertexIndex * 4 + 2]
    };
    for (let influence = offset; influence < end; influence++) {
        const jointIndex = mesh.skin.jointIndices[influence];
        const weight = mesh.skin.jointWeights[influence];
        const skinMatrix = multiply(
            skinningData.inverseBindPose.subarray(jointIndex * 16, jointIndex * 16 + 16),
            globalTransforms[jointIndex]
        );
        const position = transformPosition(vertex, skinMatrix);
        for (let axis = 0; axis < 3; axis++) {
            result[axis] += position[axis] * weight;
        }
    }
    return result;
}

const file = await readFile(new URL('../test-assets/boy/boyBli.fbx', import.meta.url));
const buffer = file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength);
const model = new FBXLoader().parse(buffer);
const skinning = model.skinningData;

assert.ok(skinning, 'boyBli.fbx must expose skinning data');
assert.equal(skinning.bindPose.length, skinning.inverseBindPose.length);
assert.equal(skinning.bindPose.length, skinning.skeletonHierarchy.length * 16);
assert.equal(skinning.inheritTypes.length, skinning.skeletonHierarchy.length);
assert.equal(skinning.skeletonHierarchy.filter(parent => parent < 0).length, 1,
    'boyBli must have one skeleton root');

for (let index = 0; index < skinning.skeletonHierarchy.length; index++) {
    const parent = skinning.skeletonHierarchy[index];
    assert.ok(parent < index, `bone ${index} must follow its parent ${parent}`);
    const visited = new Set();
    let cursor = index;
    while (cursor >= 0) {
        assert.ok(!visited.has(cursor), `cycle detected from bone ${index}`);
        visited.add(cursor);
        cursor = skinning.skeletonHierarchy[cursor];
    }
}

const bindGlobals = globalize(skinning.bindPose, skinning.skeletonHierarchy);
for (let index = 0; index < bindGlobals.length; index++) {
    const skinMatrix = multiply(
        skinning.inverseBindPose.subarray(index * 16, index * 16 + 16),
        bindGlobals[index]
    );
    assert.ok(maxMatrixError(skinMatrix, IDENTITY) < EPSILON,
        `bind closure failed for ${skinning.boneNames?.[index] ?? index}`);
}

for (const mesh of model.meshes) {
    if (!mesh.skin) continue;
    const offsets = mesh.skin.jointOffsets;
    for (let vertexIndex = 0; vertexIndex < offsets.length - 1; vertexIndex++) {
        const start = offsets[vertexIndex];
        const end = offsets[vertexIndex + 1];
        if (end - start === 0) continue;
        let sum = 0;
        for (let influence = start; influence < end; influence++) {
            sum += mesh.skin.jointWeights[influence];
        }
        assert.ok(Math.abs(sum - 1) < 1e-6, `skin weights must sum to one in ${mesh.name}`);
        assert.ok(end - start <= 4, `at most four skin weights are supported in ${mesh.name}`);
    }
}

const textureMaps = new Set();
for (const material of Object.values(model.materials)) {
    for (const key of TEXTURE_MAP_KEYS) {
        if (material[key]) textureMaps.add(material[key]);
    }
    for (const textureMap of material.textures ?? []) textureMaps.add(textureMap);
}
assert.ok(textureMaps.size > 0, 'boyBli must expose material textures');
for (const textureMap of textureMaps) {
    assert.ok(textureMap.embeddedContent instanceof Uint8Array,
        `${textureMap.file} must use its embedded FBX media instead of a sidecar file`);
    const bytes = textureMap.embeddedContent;
    const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    const isPng = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
    assert.ok(isJpeg || isPng, `${textureMap.file} has an unsupported embedded image signature`);
}

assert.deepEqual(model.externalAnimationFiles, ['Take_001.tak'],
    'boyBli must expose its missing external animation dependency');
assert.equal(Object.keys(skinning.animationClips).length, 0,
    'boyBli must not synthesize a static animation clip without keyframe data');

const animatedFile = await readFile(new URL('../test-assets/dude/dude.fbx', import.meta.url));
const animatedBuffer = animatedFile.buffer.slice(
    animatedFile.byteOffset,
    animatedFile.byteOffset + animatedFile.byteLength
);
const animatedModel = new FBXLoader().parse(animatedBuffer);
const animatedSkinning = animatedModel.skinningData;
assert.ok(animatedSkinning, 'dude.fbx must expose skinning data');
const animatedMesh = animatedModel.meshes.find(mesh => mesh.skin);
assert.ok(animatedMesh?.skin, 'dude.fbx mesh must retain its FBX 6.x Skin -> Model attachment');
assert.equal(animatedMesh.skin.joints.length, animatedSkinning.skeletonHierarchy.length,
    'dude.fbx mesh joints must map to the global skeleton');
const animatedVertexCount = animatedMesh.vertices.length / 4;
let animatedWeightedVertices = 0;
{
    const offsets = animatedMesh.skin.jointOffsets;
    for (let vertexIndex = 0; vertexIndex < offsets.length - 1; vertexIndex++) {
        let any = false;
        for (let influence = offsets[vertexIndex]; influence < offsets[vertexIndex + 1]; influence++) {
            if (animatedMesh.skin.jointWeights[influence] > 0) { any = true; break; }
        }
        if (any) animatedWeightedVertices++;
    }
}
assert.equal(animatedWeightedVertices, animatedVertexCount,
    'every dude.fbx vertex must retain skin weights');

const animatedBindGlobals = globalize(animatedSkinning.bindPose, animatedSkinning.skeletonHierarchy);
for (let index = 0; index < animatedBindGlobals.length; index++) {
    const skinMatrix = multiply(
        animatedSkinning.inverseBindPose.subarray(index * 16, index * 16 + 16),
        animatedBindGlobals[index]
    );
    assert.ok(maxMatrixError(skinMatrix, IDENTITY) < EPSILON,
        `dude.fbx bind closure failed for ${animatedSkinning.boneNames?.[index] ?? index}`);
}

const animatedClips = Object.values(animatedSkinning.animationClips ?? {});
assert.ok(animatedClips.length > 0, 'dude.fbx must retain its embedded animation clip');
assert.ok(animatedClips.some(clip => {
    const firstTransformByBone = new Map();
    for (const keyframe of clip.keyframes) {
        const first = firstTransformByBone.get(keyframe.boneIndex);
        if (!first) {
            firstTransformByBone.set(keyframe.boneIndex, keyframe.transform);
            continue;
        }
        if (maxMatrixError(keyframe.transform, first) > 1e-5) return true;
    }
    return false;
}), 'dude.fbx animation must contain changing bone transforms');

const animatedClip = animatedClips[0];
const tracks = new Map();
for (const keyframe of animatedClip.keyframes) {
    if (!tracks.has(keyframe.boneIndex)) tracks.set(keyframe.boneIndex, []);
    tracks.get(keyframe.boneIndex).push(keyframe);
}
for (const keyframes of tracks.values()) keyframes.sort((a, b) => a.time - b.time);
const globalsAt = time => globalize(Array.from({ length: animatedSkinning.skeletonHierarchy.length }, (_, boneIndex) => {
    const keyframes = tracks.get(boneIndex);
    if (!keyframes) return animatedSkinning.bindPose.subarray(boneIndex * 16, boneIndex * 16 + 16);
    return keyframes.reduce((nearest, keyframe) =>
        Math.abs(keyframe.time - time) < Math.abs(nearest.time - time) ? keyframe : nearest
    ).transform;
}), animatedSkinning.skeletonHierarchy);
const firstGlobals = globalsAt(0);
const middleGlobals = globalsAt(animatedClip.duration * 0.5);
let maxVertexDisplacement = 0;
const sampleStep = Math.max(1, Math.floor(animatedVertexCount / 3000));
for (let vertexIndex = 0; vertexIndex < animatedVertexCount; vertexIndex += sampleStep) {
    const first = skinPosition(animatedMesh, vertexIndex, firstGlobals, animatedSkinning);
    const middle = skinPosition(animatedMesh, vertexIndex, middleGlobals, animatedSkinning);
    maxVertexDisplacement = Math.max(maxVertexDisplacement, Math.hypot(
        middle[0] - first[0], middle[1] - first[1], middle[2] - first[2]
    ));
}
assert.ok(maxVertexDisplacement > 1e-3,
    'dude.fbx animation must deform weighted mesh vertices');

const layeredTextureFile = await readFile(new URL('../test-assets/ml/ml.fbx', import.meta.url));
const layeredTextureBuffer = layeredTextureFile.buffer.slice(
    layeredTextureFile.byteOffset,
    layeredTextureFile.byteOffset + layeredTextureFile.byteLength
);
const layeredTextureModel = new FBXLoader().parse(layeredTextureBuffer);
assert.deepEqual(Object.fromEntries(Object.entries(layeredTextureModel.materials)
    .map(([name, material]) => [name, material.diffuseMap?.file])), {
    'Material #66': 'ml1-2.png',
    'Material #65': 'ml1-1.png',
    'Material #68': 'ml1-4.png',
    'Material #67': 'ml1-3.png'
}, 'ml.fbx must resolve FBX 6.x TextureId values against each Model texture list');

console.log(`boyBli regression passed: ${skinning.skeletonHierarchy.length} bones, ` +
    `${model.meshes.filter(mesh => mesh.skin).length} skinned meshes, ` +
    `${textureMaps.size} embedded textures, external animation reported; ` +
    `animated FBX control deformed vertices by ${maxVertexDisplacement.toFixed(3)}; ` +
    `layered texture control passed`);
