import { strict as assert } from 'node:assert';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { FBXLoader } from '../dist/index.js';
import { makeFBX, L, S, I, arrD, arrI } from './fbx-fixture.mjs';

const EPS = 1e-5;
const IDENTITY = [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1
];

function close(actual, expected, label, eps = EPS) {
    assert.ok(Number.isFinite(actual), `${label}: expected finite, got ${actual}`);
    assert.ok(Math.abs(actual - expected) <= eps, `${label}: expected ${expected}, got ${actual}`);
}

function multiply(a, b) {
    const out = new Array(16).fill(0);
    for (let row = 0; row < 4; row++) {
        for (let col = 0; col < 4; col++) {
            let sum = 0;
            for (let k = 0; k < 4; k++) sum += a[row * 4 + k] * b[k * 4 + col];
            out[row * 4 + col] = sum;
        }
    }
    return out;
}

function translation(x, y, z) {
    return [
        1, 0, 0, 0,
        0, 1, 0, 0,
        0, 0, 1, 0,
        x, y, z, 1
    ];
}

function globalize(local, hierarchy) {
    const count = hierarchy.length;
    const globals = new Array(count);
    for (let i = 0; i < count; i++) {
        const localValues = Array.from(local.subarray(i * 16, i * 16 + 16));
        const parent = hierarchy[i];
        globals[i] = parent >= 0 ? multiply(localValues, globals[parent]) : localValues;
    }
    return globals;
}

function transformPosition(vertex, matrix) {
    return [
        vertex[0] * matrix[0] + vertex[1] * matrix[4] + vertex[2] * matrix[8] + matrix[12],
        vertex[0] * matrix[1] + vertex[1] * matrix[5] + vertex[2] * matrix[9] + matrix[13],
        vertex[0] * matrix[2] + vertex[1] * matrix[6] + vertex[2] * matrix[10] + matrix[14]
    ];
}

function skinVertex(mesh, vertexIndex, globalTransforms, skinningData) {
    const result = [0, 0, 0];
    const offsets = mesh.skin.jointOffsets;
    const vertex = [
        mesh.vertices[vertexIndex * 4],
        mesh.vertices[vertexIndex * 4 + 1],
        mesh.vertices[vertexIndex * 4 + 2]
    ];
    for (let influence = offsets[vertexIndex]; influence < offsets[vertexIndex + 1]; influence++) {
        const jointIndex = mesh.skin.jointIndices[influence];
        const weight = mesh.skin.jointWeights[influence];
        const ibm = skinningData.inverseBindPose.subarray(jointIndex * 16, jointIndex * 16 + 16);
        const position = transformPosition(vertex, multiply(ibm, globalTransforms[jointIndex]));
        result[0] += position[0] * weight;
        result[1] += position[1] * weight;
        result[2] += position[2] * weight;
    }
    return result;
}

function expectIdentity(matrix, label) {
    for (let i = 0; i < 16; i++) {
        close(matrix[i], IDENTITY[i], `${label}[${i}]`);
    }
}

/**
 * 校验 FBX 蒙皮输出契约：
 * - mesh.skin.joints 是所有 skinned mesh 共享语义的全局骨骼表（长度 = skeletonHierarchy.length）；
 * - 每项 name/parent/IBM/transform 与 skinningData 对应槽位一致；
 * - jointIndices 全部是合法全局索引，且索引到的 JointInfo 的 IBM 与 skinningData.inverseBindPose 一致。
 */
function assertFBXSkinContract(model, label) {
    const skinningData = model.skinningData;
    let skinnedMeshCount = 0;
    if (skinningData) {
        assert.ok(skinningData.bindPose instanceof Float32Array, `${label}: bindPose must be Float32Array`);
        assert.ok(skinningData.inverseBindPose instanceof Float32Array, `${label}: inverseBindPose must be Float32Array`);
        assert.ok(skinningData.skeletonHierarchy instanceof Int32Array, `${label}: skeletonHierarchy must be Int32Array`);
        const boneCount = skinningData.skeletonHierarchy.length;
        assert.equal(skinningData.bindPose.length, boneCount * 16, `${label}: bindPose length`);
        assert.equal(skinningData.inverseBindPose.length, boneCount * 16, `${label}: inverseBindPose length`);
        assert.ok(Array.isArray(skinningData.boneNames), `${label}: boneNames must be an array`);
        assert.equal(skinningData.boneNames.length, boneCount, `${label}: boneNames length`);
    }
    for (const mesh of model.meshes) {
        if (!mesh.skin) continue;
        skinnedMeshCount++;
        const ml = `${label}.mesh(${mesh.name})`;
        assert.ok(skinningData, `${ml}: skinned mesh requires model.skinningData`);
        const boneCount = skinningData.skeletonHierarchy.length;
        const joints = mesh.skin.joints;
        assert.ok(Array.isArray(joints), `${ml}: skin.joints must be an array`);
        assert.equal(joints.length, boneCount,
            `${ml}: skin.joints must be the global skeleton table (${boneCount} bones), got ${joints.length}`);

        for (let i = 0; i < boneCount; i++) {
            const joint = joints[i];
            const jl = `${ml}.joints[${i}]`;
            assert.ok(joint && typeof joint === 'object', `${jl}: missing joint info`);
            assert.equal(joint.name, skinningData.boneNames[i], `${jl}: name must match global boneNames`);
            assert.equal(joint.parent ?? -1, skinningData.skeletonHierarchy[i],
                `${jl}: parent must be the global parent index`);
            assert.ok(joint.inverseBindMatrix && joint.inverseBindMatrix.values,
                `${jl}: inverseBindMatrix missing`);
            assert.ok(joint.transform && joint.transform.values, `${jl}: local bind transform missing`);
            const ibmValues = joint.inverseBindMatrix.values;
            const ibmSlice = skinningData.inverseBindPose.subarray(i * 16, i * 16 + 16);
            assert.equal(ibmValues.length, 16, `${jl}: inverseBindMatrix length`);
            for (let k = 0; k < 16; k++) {
                close(ibmValues[k], ibmSlice[k], `${jl}.inverseBindMatrix[${k}]`);
            }
            const transformValues = joint.transform.values;
            const bindSlice = skinningData.bindPose.subarray(i * 16, i * 16 + 16);
            assert.equal(transformValues.length, 16, `${jl}: transform length`);
            for (let k = 0; k < 16; k++) {
                close(transformValues[k], bindSlice[k], `${jl}.transform[${k}]`);
            }
        }

        const vertexCount = mesh.vertices.length / 4;
        const offsets = mesh.skin.jointOffsets;
        const indices = mesh.skin.jointIndices;
        const weights = mesh.skin.jointWeights;
        assert.ok(offsets instanceof Uint32Array, `${ml}: jointOffsets must be Uint32Array`);
        assert.ok(indices instanceof Uint32Array, `${ml}: jointIndices must be Uint32Array`);
        assert.ok(weights instanceof Float32Array, `${ml}: jointWeights must be Float32Array`);
        assert.equal(offsets.length, vertexCount + 1, `${ml}: jointOffsets length must be vertexCount + 1`);
        assert.equal(offsets[0], 0, `${ml}: jointOffsets[0] must be 0`);
        assert.equal(offsets[vertexCount], indices.length, `${ml}: jointOffsets tail must equal index count`);
        assert.equal(weights.length, indices.length, `${ml}: jointWeights length must equal jointIndices length`);

        for (let k = 0; k < indices.length; k++) {
            const index = indices[k];
            assert.ok(Number.isInteger(index) && index >= 0 && index < boneCount,
                `${ml}: jointIndices[${k}]=${index} out of range [0, ${boneCount})`);
            assert.ok(index < joints.length, `${ml}: jointIndices[${k}]=${index} exceeds skin.joints length`);
            const referenced = joints[index];
            assert.equal(referenced.name, skinningData.boneNames[index],
                `${ml}: jointIndices[${k}] maps to the wrong global joint`);
            const ibmValues = referenced.inverseBindMatrix.values;
            const ibmSlice = skinningData.inverseBindPose.subarray(index * 16, index * 16 + 16);
            for (let c = 0; c < 16; c++) {
                close(ibmValues[c], ibmSlice[c], `${ml}: jointIndices[${k}] IBM[${c}]`);
            }
        }
        for (let v = 0; v < vertexCount; v++) {
            assert.ok(offsets[v] <= offsets[v + 1], `${ml}: jointOffsets must be monotonic at vertex ${v}`);
        }
    }
    return skinnedMeshCount;
}

// ---------------------------------------------------------------------------
// 1. 合成 FBX：全局骨骼顺序 [BoneB, BoneA]（BoneA 是 BoneB 的子骨），
//    MeshA 只绑定 BoneA，MeshB 绑定 BoneB+BoneA，MeshC 无蒙皮。
// ---------------------------------------------------------------------------
function geometryNode(id, name, positions, polygonVertexIndex) {
    return ['Geometry', [L(id), S(`Geometry::${name}`), S('Mesh')], [
        ['Vertices', [arrD(positions)], []],
        ['PolygonVertexIndex', [arrI(polygonVertexIndex)], []]
    ]];
}

function modelNode(id, name, type) {
    return ['Model', [L(id), S(name), S(type)], []];
}

function skinNode(id, name) {
    return ['Deformer', [L(id), S(name), S('Skin')], []];
}

function clusterNode(id, name, indexes, weights, transformLink, mode) {
    const children = [
        ['Indexes', [arrI(indexes)], []],
        ['Weights', [arrD(weights)], []],
        ['TransformLink', [arrD(transformLink)], []]
    ];
    if (mode !== undefined) children.push(['Mode', [I(mode)], []]);
    return ['Deformer', [L(id), S(name), S('Cluster')], children];
}

const conn = (child, parent) => ['C', [S('OO'), L(child), L(parent)], []];

const BONE_B_ID = 10;
const BONE_A_ID = 11;
const BONE_B_WORLD = translation(0, 2, 0);
const BONE_A_WORLD = translation(3, 2, 0); // BoneB 的子骨，全局绑定位于 (3,2,0)

const syntheticRoot = [
    ['Objects', [], [
        geometryNode(200, 'MeshA_geo', [0, 0, 0, 1, 0, 0, 0, 1, 0], [0, 1, -3]),
        modelNode(100, 'MeshA', 'Mesh'),
        geometryNode(201, 'MeshB_geo', [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], [0, 1, 2, -4]),
        modelNode(101, 'MeshB', 'Mesh'),
        geometryNode(202, 'MeshC_geo', [0, 0, 0, 0, 1, 0, 0, 0, 1], [0, 1, -3]),
        modelNode(102, 'MeshC', 'Mesh'),
        modelNode(BONE_B_ID, 'BoneB', 'LimbNode'),
        modelNode(BONE_A_ID, 'BoneA', 'LimbNode'),
        // MeshA 的 Skin/Cluster 先声明：全局骨骼收集最初只看到 BoneA，
        // 再沿父链补入 BoneB，最终按深度排序得到全局顺序 [BoneB, BoneA]。
        skinNode(300, 'SkinA'),
        clusterNode(400, 'ClusterA_BoneA', [0, 1, 2], [1, 1, 1], BONE_A_WORLD),
        skinNode(301, 'SkinB'),
        clusterNode(401, 'ClusterB_BoneB', [0, 1], [1, 0.25], BONE_B_WORLD),
        clusterNode(402, 'ClusterB_BoneA', [1, 2, 3], [0.75, 1, 1], BONE_A_WORLD),
    ]],
    ['Connections', [], [
        conn(200, 100), // Geometry -> Model(MeshA)
        conn(201, 101),
        conn(202, 102),
        conn(BONE_A_ID, BONE_B_ID), // BoneA 的父节点是 BoneB
        conn(300, 200), // SkinA -> Geometry(MeshA)
        conn(400, 300), // Cluster -> Skin
        conn(400, BONE_A_ID), // Cluster -> Joint(BoneA)
        conn(301, 201), // SkinB -> Geometry(MeshB)
        conn(401, 301),
        conn(401, BONE_B_ID),
        conn(402, 301),
        conn(402, BONE_A_ID),
    ]]
];

const model = new FBXLoader().parse(makeFBX(syntheticRoot));
const skinning = model.skinningData;
assert.ok(skinning, 'synthetic FBX must expose skinningData');
assert.deepEqual(Array.from(skinning.skeletonHierarchy), [-1, 0],
    'global hierarchy must be [BoneB(-1), BoneA(0)]');
assert.deepEqual(skinning.boneNames, ['BoneB', 'BoneA'],
    'global bone order must be [BoneB, BoneA]');

assert.equal(model.meshes.length, 3);
const meshA = model.meshes.find(m => m.name === 'MeshA');
const meshB = model.meshes.find(m => m.name === 'MeshB');
const meshC = model.meshes.find(m => m.name === 'MeshC');
assert.ok(meshA?.skin && meshB?.skin, 'MeshA and MeshB must be skinned');
assert.equal(meshC?.skin, undefined, 'MeshC must remain unskinned');
assert.equal(assertFBXSkinContract(model, 'synthetic'), 2, 'exactly two skinned meshes');

// 全局 joints 表对两个 mesh 完全一致（顺序、名称、父索引、IBM、local bind）
for (const mesh of [meshA, meshB]) {
    assert.equal(mesh.skin.joints.length, 2, `${mesh.name}: joints length must equal global bone count`);
    assert.deepEqual(mesh.skin.joints.map(j => j.name), ['BoneB', 'BoneA'],
        `${mesh.name}: joints must list the global skeleton table`);
    assert.deepEqual(mesh.skin.joints.map(j => j.id), ['10', '11'],
        `${mesh.name}: joint ids must be the global FBX bone ids`);
    assert.equal(mesh.skin.joints[0].parent, undefined, `${mesh.name}: root parent omitted`);
    assert.equal(mesh.skin.joints[1].parent, 0, `${mesh.name}: BoneA parent is global BoneB slot 0`);
    close(mesh.skin.joints[0].inverseBindMatrix.m41, 0, `${mesh.name}: BoneB IBM.m41`);
    close(mesh.skin.joints[0].inverseBindMatrix.m42, -2, `${mesh.name}: BoneB IBM.m42`);
    close(mesh.skin.joints[1].inverseBindMatrix.m41, -3, `${mesh.name}: BoneA IBM.m41`);
    close(mesh.skin.joints[1].inverseBindMatrix.m42, -2, `${mesh.name}: BoneA IBM.m42`);
    // BoneA 的局部绑定 = globalA * inverse(globalB) = translate(3, 0, 0)
    close(mesh.skin.joints[1].transform.m41, 3, `${mesh.name}: BoneA local bind m41`);
    close(mesh.skin.joints[1].transform.m42, 0, `${mesh.name}: BoneA local bind m42`);
}

// MeshA 只绑定 BoneA：局部索引 0 必须重映射到全局 BoneA 槽位 1（旧实现会输出越界的 1）
assert.deepEqual(Array.from(meshA.skin.jointOffsets), [0, 1, 2, 3]);
assert.deepEqual(Array.from(meshA.skin.jointIndices), [1, 1, 1],
    'MeshA jointIndices must map local BoneA -> global slot 1');
for (const index of meshA.skin.jointIndices) {
    assert.equal(index, 1);
    const slot = meshA.skin.joints[index];
    assert.equal(slot.name, 'BoneA');
    assert.equal(slot.id, '11');
    close(slot.inverseBindMatrix.m41, -3, 'MeshA referenced IBM.m41');
    close(slot.inverseBindMatrix.m42, -2, 'MeshA referenced IBM.m42');
    for (let k = 0; k < 16; k++) {
        close(slot.inverseBindMatrix.values[k], skinning.inverseBindPose[16 + k],
            `MeshA referenced IBM[${k}] vs skinningData`);
    }
}

// MeshB：顶点 0 -> BoneB(0)；顶点 1 -> BoneA(1, 0.75) + BoneB(0, 0.25)；顶点 2/3 -> BoneA(1)
assert.deepEqual(Array.from(meshB.skin.jointOffsets), [0, 1, 3, 4, 5]);
assert.deepEqual(Array.from(meshB.skin.jointIndices), [0, 1, 0, 1, 1]);
const meshBWeights = Array.from(meshB.skin.jointWeights);
[1, 0.75, 0.25, 1, 1].forEach((expected, i) => close(meshBWeights[i], expected, `MeshB weight[${i}]`));

// bind pose / inverse bind 映射：IBM * globalBind = I
const bindGlobals = globalize(skinning.bindPose, skinning.skeletonHierarchy);
for (let i = 0; i < bindGlobals.length; i++) {
    const ibm = skinning.inverseBindPose.subarray(i * 16, i * 16 + 16);
    expectIdentity(multiply(ibm, bindGlobals[i]), `bind closure bone ${i}`);
}
// local bind 由全局绑定推导：bindPose[1] = translate(3, 0, 0)
[1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 3, 0, 0, 1].forEach((expected, i) =>
    close(skinning.bindPose[16 + i], expected, `skin bindPose[1][${i}]`));

// 绑定姿势下顶点不变（验证 jointIndices -> 正确 IBM/global 组合）
for (const mesh of [meshA, meshB]) {
    const vertexCount = mesh.vertices.length / 4;
    for (let v = 0; v < vertexCount; v++) {
        const rest = [
            mesh.vertices[v * 4],
            mesh.vertices[v * 4 + 1],
            mesh.vertices[v * 4 + 2]
        ];
        const skinned = skinVertex(mesh, v, bindGlobals, skinning);
        for (let axis = 0; axis < 3; axis++) {
            close(skinned[axis], rest[axis], `${mesh.name}: rest skin vertex ${v}[${axis}]`);
        }
    }
}

// 仅移动全局 BoneA(+1, 0, 0)：位移应等于顶点对 BoneA 的权重
const movedGlobals = [
    bindGlobals[0],
    translation(4, 2, 0)
];
for (let v = 0; v < meshA.vertices.length / 4; v++) {
    const rest = [meshA.vertices[v * 4], meshA.vertices[v * 4 + 1], meshA.vertices[v * 4 + 2]];
    const skinned = skinVertex(meshA, v, movedGlobals, skinning);
    close(skinned[0], rest[0] + 1, `MeshA moved vertex ${v}.x`);
    close(skinned[1], rest[1], `MeshA moved vertex ${v}.y`);
    close(skinned[2], rest[2], `MeshA moved vertex ${v}.z`);
}
const expectedMeshBShift = [0, 0.75, 1, 1];
for (let v = 0; v < meshB.vertices.length / 4; v++) {
    const rest = [meshB.vertices[v * 4], meshB.vertices[v * 4 + 1], meshB.vertices[v * 4 + 2]];
    const skinned = skinVertex(meshB, v, movedGlobals, skinning);
    close(skinned[0], rest[0] + expectedMeshBShift[v], `MeshB moved vertex ${v}.x`);
    close(skinned[1], rest[1], `MeshB moved vertex ${v}.y`);
    close(skinned[2], rest[2], `MeshB moved vertex ${v}.z`);
}

// 多 mesh 隔离策略：独立 joints 数组 + 独立 JointInfo 对象；Matrix 引用只读共享
assert.notEqual(meshA.skin.joints, meshB.skin.joints, 'meshes must not share the joints array');
assert.notEqual(meshA.skin.joints[0], meshB.skin.joints[0], 'meshes must not share JointInfo objects');
assert.notEqual(meshA.skin.joints[1], meshB.skin.joints[1], 'meshes must not share JointInfo objects');
assert.equal(meshA.skin.joints[0].inverseBindMatrix, meshB.skin.joints[0].inverseBindMatrix,
    'inverseBindMatrix Matrix references are shared read-only to avoid per-mesh matrix copies');
const originalBoneBNames = meshB.skin.joints.map(j => j.name);
meshA.skin.joints[0].name = 'MutatedBone';
meshA.skin.joints[1].parent = 42;
meshA.skin.joints.push({ name: 'ExtraJoint' });
meshA.skin.joints.splice(0, 1);
assert.deepEqual(meshB.skin.joints.map(j => j.name), originalBoneBNames,
    'mutating meshA.skin.joints must not affect meshB.skin.joints');
assert.equal(meshB.skin.joints[1].parent, 0,
    'mutating meshA.skin.joints[1].parent must not affect meshB');
assert.deepEqual(skinning.boneNames, ['BoneB', 'BoneA'],
    'mutating meshA.skin.joints must not affect skinningData.boneNames');

// ---------------------------------------------------------------------------
// 2. LinkMode 语义：mesh 局部 joints 顺序 [BoneA, BoneC, BoneB] 与全局
//    [BoneB, BoneA, BoneC] 不同；Cluster 的 LinkMode（FBX Mode: 1=Additive, 2=TotalOne）
//    必须按局部 cluster 索引取值，不能用全局骨骼索引回查 raw.joints。
// ---------------------------------------------------------------------------
const MODE_BONE_B_ID = 20;
const MODE_BONE_A_ID = 21;
const MODE_BONE_C_ID = 22;
const MODE_BONE_B_WORLD = translation(0, 2, 0);
const MODE_BONE_A_WORLD = translation(3, 2, 0);
const MODE_BONE_C_WORLD = translation(0, 5, 0);

const linkModeRoot = [
    ['Objects', [], [
        geometryNode(620, 'MeshModes_geo', [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], [0, 1, 2, -4]),
        modelNode(610, 'MeshModes', 'Mesh'),
        modelNode(MODE_BONE_B_ID, 'BoneB', 'LimbNode'),
        modelNode(MODE_BONE_A_ID, 'BoneA', 'LimbNode'),
        modelNode(MODE_BONE_C_ID, 'BoneC', 'LimbNode'),
        skinNode(630, 'SkinModes'),
        // 局部 cluster 顺序：BoneA(local 0 -> global 1, Additive)
        //                  BoneC(local 1 -> global 2, TotalOne)
        //                  BoneB(local 2 -> global 0, TotalOne)
        clusterNode(631, 'Cluster_A_Additive', [0, 2, 3], [2.0, 1.5, 0.5], MODE_BONE_A_WORLD, 1),
        clusterNode(632, 'Cluster_C_TotalOne', [2], [1.0], MODE_BONE_C_WORLD, 2),
        clusterNode(633, 'Cluster_B_TotalOne', [1, 2], [3.0, 3.0], MODE_BONE_B_WORLD, 2),
    ]],
    ['Connections', [], [
        conn(620, 610), // Geometry -> Model(MeshModes)
        conn(MODE_BONE_A_ID, MODE_BONE_B_ID), // BoneA / BoneC 是 BoneB 的子骨
        conn(MODE_BONE_C_ID, MODE_BONE_B_ID),
        conn(630, 620), // Skin -> Geometry
        conn(631, 630), conn(631, MODE_BONE_A_ID),
        conn(632, 630), conn(632, MODE_BONE_C_ID),
        conn(633, 630), conn(633, MODE_BONE_B_ID),
    ]]
];

const linkModeModel = new FBXLoader().parse(makeFBX(linkModeRoot));
const linkSkinning = linkModeModel.skinningData;
assert.ok(linkSkinning, 'LinkMode fixture must expose skinningData');
assert.deepEqual(Array.from(linkSkinning.skeletonHierarchy), [-1, 0, 0],
    'LinkMode fixture hierarchy must be [BoneB(-1), BoneA(0), BoneC(0)]');
assert.deepEqual(linkSkinning.boneNames, ['BoneB', 'BoneA', 'BoneC'],
    'LinkMode fixture global order must differ from mesh-local [BoneA, BoneC, BoneB]');
const modeMesh = linkModeModel.meshes.find(m => m.name === 'MeshModes');
assert.ok(modeMesh?.skin, 'MeshModes must be skinned');
assert.equal(assertFBXSkinContract(linkModeModel, 'linkmode'), 1);
assert.deepEqual(modeMesh.skin.joints.map(j => j.name), ['BoneB', 'BoneA', 'BoneC']);

// 顶点 0：仅 BoneA Additive 2.0 -> 全 Additive 影响保持原权重（不归一化为 1）
// 顶点 1：仅 BoneB TotalOne 3.0  -> TotalOne 组和 3 > 1，先除 3 得 1.0，最终仍为 1.0
// 顶点 2：BoneA Additive 1.5 + BoneB TotalOne 3.0 + BoneC TotalOne 1.0
//         -> TotalOne 组和 4 > 1 -> BoneB 0.75, BoneC 0.25；Additive 保持 1.5；
//            总影响权重 2.5，非全 Additive 时最终除以 2.5 -> 0.6/0.3/0.1
// 顶点 3：仅 BoneA Additive 0.5 -> 保持 0.5
assert.deepEqual(Array.from(modeMesh.skin.jointOffsets), [0, 1, 2, 5, 6]);
assert.deepEqual(Array.from(modeMesh.skin.jointIndices), [1, 0, 1, 0, 2, 1],
    'LinkMode fixture jointIndices must point to global BoneA/BoneB/BoneC slots');
const modeWeights = Array.from(modeMesh.skin.jointWeights);
[2.0, 1.0, 0.6, 0.3, 0.1, 0.5].forEach((expected, i) =>
    close(modeWeights[i], expected, `LinkMode vertex weights[${i}]`));
const namesAtVertex = (vertexIndex) => {
    const start = modeMesh.skin.jointOffsets[vertexIndex];
    const end = modeMesh.skin.jointOffsets[vertexIndex + 1];
    return Array.from(modeMesh.skin.jointIndices.subarray(start, end),
        index => modeMesh.skin.joints[index].name);
};
assert.deepEqual(namesAtVertex(0), ['BoneA'], 'vertex 0 must reference only BoneA');
assert.deepEqual(namesAtVertex(1), ['BoneB'], 'vertex 1 must reference only BoneB');
assert.deepEqual(namesAtVertex(2), ['BoneA', 'BoneB', 'BoneC'],
    'vertex 2 must reference BoneA/BoneB/BoneC in descending final weight order');
assert.deepEqual(namesAtVertex(3), ['BoneA'], 'vertex 3 must reference only BoneA');

// ---------------------------------------------------------------------------
// 3. 无骨骼 / 无蒙皮 / 空 Skin：不崩溃，不产生错误 skin
// ---------------------------------------------------------------------------
const unskinnedRoot = [
    ['Objects', [], [
        geometryNode(500, 'Loose_geo', [0, 0, 0, 1, 0, 0, 0, 1, 0], [0, 1, -3]),
        modelNode(510, 'Loose', 'Mesh'),
        geometryNode(501, 'EmptySkin_geo', [0, 0, 0, 1, 0, 0, 0, 1, 0], [0, 1, -3]),
        modelNode(511, 'EmptySkin', 'Mesh'),
        skinNode(520, 'EmptySkin'),
    ]],
    ['Connections', [], [
        conn(500, 510),
        conn(501, 511),
        conn(520, 501), // Skin 连接到 Geometry，但没有任何 Cluster/Joint
    ]]
];
const unskinnedModel = new FBXLoader().parse(makeFBX(unskinnedRoot));
assert.equal(unskinnedModel.skinningData, undefined, 'no bones -> no skinningData');
assert.equal(unskinnedModel.meshes.length, 2);
for (const mesh of unskinnedModel.meshes) {
    assert.equal(mesh.skin, undefined, `${mesh.name}: must not have a skin without resolved joints`);
}

// ---------------------------------------------------------------------------
// 4. 可选：现成小 fixture (dude.fbx) 的全局 joints 契约校验；缺失时跳过
// ---------------------------------------------------------------------------
const dudeUrl = new URL('../test-assets/dude/dude.fbx', import.meta.url);
let fixtureNote = 'dude.fbx skipped (test-assets unavailable)';
if (existsSync(dudeUrl)) {
    const file = await readFile(dudeUrl);
    const buffer = file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength);
    const dudeModel = new FBXLoader().parse(buffer);
    const skinnedCount = assertFBXSkinContract(dudeModel, 'dude.fbx');
    assert.ok(skinnedCount > 0, 'dude.fbx should contain at least one skinned mesh');
    assert.ok(dudeModel.skinningData.skeletonHierarchy.length > 0, 'dude.fbx skeleton must be non-empty');
    fixtureNote = `dude.fbx contract passed (${dudeModel.skinningData.skeletonHierarchy.length} bones, ` +
        `${skinnedCount} skinned meshes)`;
}

console.log(`FBX skin contract regression passed: synthetic global joints table [BoneB, BoneA], ` +
    `MeshA subset indices=[1,1,1], MeshB indices=[0,1,0,1,1], bind/inverse-bind closure and deformation ` +
    `verified; joints isolation verified; LinkMode Additive/TotalOne with local≠global joint order verified; ` +
    `empty/unskinned fixtures safe; ${fixtureNote}`);
