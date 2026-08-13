import { strict as assert } from 'node:assert';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FBXLoader } from '../dist/index.js';

const ROOT = fileURLToPath(new URL('../test-assets', import.meta.url));
const BINARY_MAGIC = 'Kaydara FBX Binary  \0';
const IDENTITY = [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1
];
const BIND_EPSILON = 2e-4;

async function findFbxFiles(directory) {
    const files = [];
    for (const entry of await readdir(directory, { withFileTypes: true })) {
        const absolute = path.join(directory, entry.name);
        if (entry.isDirectory()) files.push(...await findFbxFiles(absolute));
        else if (entry.isFile() && entry.name.toLowerCase().endsWith('.fbx')) files.push(absolute);
    }
    return files.sort();
}

function getFormat(bytes) {
    const isBinary = bytes.length >= 27 && [...bytes.subarray(0, BINARY_MAGIC.length)]
        .every((value, index) => value === BINARY_MAGIC.charCodeAt(index));
    if (isBinary) return { encoding: 'binary', version: bytes.readUInt32LE(23) };
    const header = bytes.subarray(0, Math.min(bytes.length, 300000)).toString('utf8');
    const match = header.match(/FBXVersion:\s*(\d+)/);
    assert.ok(match, 'ASCII FBX must declare FBXVersion');
    return { encoding: 'ascii', version: Number(match[1]) };
}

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

function validateModel(model, relativePath) {
    assert.ok(model.meshes.length > 0, `${relativePath} must produce at least one mesh`);
    for (const mesh of model.meshes) {
        const vertexCount = mesh.vertices.length / 4;
        for (let i = 0; i < mesh.vertices.length; i++) {
            assert.ok(Number.isFinite(mesh.vertices[i]),
                `${relativePath}/${mesh.name} contains a non-finite vertex`);
        }
        const uvCount = mesh.textureCoordinates ? mesh.textureCoordinates.length / 2 : 0;
        const normalCount = mesh.normals ? mesh.normals.length / 3 : 0;
        for (const face of mesh.faces) {
            for (const index of face.vertexIndices) {
                assert.ok(index >= 0 && index < vertexCount,
                    `${relativePath}/${mesh.name} has an invalid vertex index`);
            }
            for (const index of face.textureIndices) {
                assert.ok(index >= 0 && index < uvCount,
                    `${relativePath}/${mesh.name} has an invalid UV index`);
            }
            for (const index of face.normalIndices) {
                assert.ok(index >= 0 && index < normalCount,
                    `${relativePath}/${mesh.name} has an invalid normal index`);
            }
        }
        if (!mesh.skin) continue;
        assert.equal(mesh.skin.jointOffsets.length, vertexCount + 1,
            `${relativePath}/${mesh.name} joint offsets must cover every vertex`);
        for (let vertexIndex = 0; vertexIndex < vertexCount; vertexIndex++) {
            const start = mesh.skin.jointOffsets[vertexIndex];
            const end = mesh.skin.jointOffsets[vertexIndex + 1];
            assert.ok(end - start <= 4, `${relativePath}/${mesh.name} exceeds four skin influences`);
            for (let influence = start; influence < end; influence++) {
                const index = mesh.skin.jointIndices[influence];
                assert.ok(index >= 0 && index < model.skinningData.skeletonHierarchy.length,
                    `${relativePath}/${mesh.name} references an invalid skeleton joint`);
            }
            if (end > start) {
                let total = 0;
                for (let influence = start; influence < end; influence++) {
                    total += mesh.skin.jointWeights[influence];
                }
                assert.ok(Math.abs(total - 1) < 1e-6,
                    `${relativePath}/${mesh.name} skin weights must sum to one`);
            }
        }
    }

    const skinning = model.skinningData;
    if (!skinning) return;
    assert.equal(skinning.bindPose.length, skinning.inverseBindPose.length,
        `${relativePath} bind arrays must have equal lengths`);
    assert.equal(skinning.bindPose.length, skinning.skeletonHierarchy.length * 16,
        `${relativePath} hierarchy length must match bind matrices`);
    const globals = [];
    for (let boneIndex = 0; boneIndex < skinning.skeletonHierarchy.length; boneIndex++) {
        const parent = skinning.skeletonHierarchy[boneIndex];
        assert.ok(parent < boneIndex, `${relativePath} parent joints must precede children`);
        const local = skinning.bindPose.subarray(boneIndex * 16, boneIndex * 16 + 16);
        globals[boneIndex] = parent >= 0
            ? multiply(local, globals[parent])
            : local;
        const closure = multiply(skinning.inverseBindPose.subarray(boneIndex * 16, boneIndex * 16 + 16), globals[boneIndex]);
        assert.ok(maxMatrixError(closure, IDENTITY) < BIND_EPSILON,
            `${relativePath} bind closure failed for bone ${boneIndex}`);
    }
    for (const clip of Object.values(skinning.animationClips)) {
        assert.ok(clip.duration > 0 && clip.keyframes.length > 0,
            `${relativePath}/${clip.name} must contain timed keyframes`);
        for (const keyframe of clip.keyframes) {
            assert.ok(keyframe.boneIndex >= 0 && keyframe.boneIndex < skinning.skeletonHierarchy.length,
                `${relativePath}/${clip.name} targets an invalid bone`);
            assert.ok(keyframe.time >= 0 && keyframe.time <= clip.duration + 1e-6,
                `${relativePath}/${clip.name} has a keyframe outside its duration`);
            assert.ok(Array.from(keyframe.transform).every(Number.isFinite),
                `${relativePath}/${clip.name} contains a non-finite transform`);
        }
    }
}

const files = await findFbxFiles(ROOT);
const coverage = new Set();
const rows = [];
for (const absolutePath of files) {
    const bytes = await readFile(absolutePath);
    const format = getFormat(bytes);
    const relativePath = path.relative(fileURLToPath(new URL('..', import.meta.url)), absolutePath);
    const model = new FBXLoader().parse(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    validateModel(model, relativePath);
    coverage.add(`${format.encoding}-${format.version}`);
    rows.push({
        file: relativePath,
        ...format,
        meshes: model.meshes.length,
        skinnedMeshes: model.meshes.filter(mesh => mesh.skin).length,
        bones: model.skinningData?.skeletonHierarchy.length ?? 0,
        clips: Object.keys(model.skinningData?.animationClips ?? {}).length
    });
}

for (const expected of [
    'ascii-6100', 'binary-6100',
    'ascii-7100', 'ascii-7200',
    'binary-7400', 'binary-7500',
    'ascii-7700', 'binary-7700'
]) {
    assert.ok(coverage.has(expected), `compatibility fixtures must cover ${expected}`);
}

console.table(rows);
console.log(`FBX compatibility matrix passed: ${files.length} files across ${coverage.size} format/version combinations`);
