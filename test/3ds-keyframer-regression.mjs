import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const entryOverride = process.env.MODEL_LOADER_ENTRY;
const entrySpecifier = entryOverride
  ? (entryOverride.startsWith('file:') ? entryOverride : pathToFileURL(entryOverride).href)
  : '../dist/index.js';
const { ThreeDSLoader, AnimationSampler, sampleThreeDSChannel, decodeKfTrackFlags } = await import(entrySpecifier);

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = join(TEST_DIR, '../test-assets/formats/three-mf-3ds');

function readFixture(name) {
  return readFileSync(join(FIXTURE_DIR, name));
}

function close(actual, expected, tolerance = 1e-5, message = '') {
  assert.ok(
    typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance,
    `${message} 期望 ${expected}，实际 ${actual}（容差 ${tolerance}）`
  );
}

function arrayClose(actual, expected, tolerance = 1e-5, message = '') {
  assert.equal(actual.length, expected.length, `${message} 长度不一致`);
  for (let i = 0; i < expected.length; i++) {
    close(actual[i], expected[i], tolerance, `${message}[${i}]`);
  }
}

function bytesEqual(actual, expected, message = '') {
  assert.ok(actual instanceof Uint8Array, `${message} 应为 Uint8Array`);
  assert.equal(actual.length, expected.length, `${message} 长度不一致`);
  for (let i = 0; i < expected.length; i++) {
    assert.equal(actual[i], expected[i], `${message} 字节 ${i} 不一致`);
  }
}

// ---------------------------------------------------------------------------
// Independent row-vector math helpers used to verify loader outputs
// ---------------------------------------------------------------------------

function identity() {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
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

function translate(x, y, z) {
  const m = identity();
  m[12] = x; m[13] = y; m[14] = z;
  return m;
}

function scale(x, y, z) {
  const m = identity();
  m[0] = x; m[5] = y; m[10] = z;
  return m;
}

function quatRow(x, y, z, w) {
  const len = Math.hypot(x, y, z, w) || 1;
  const qx = x / len, qy = y / len, qz = z / len, qw = w / len;
  const xx = qx * qx, yy = qy * qy, zz = qz * qz;
  const xy = qx * qy, xz = qx * qz, yz = qy * qz;
  const wx = qw * qx, wy = qw * qy, wz = qw * qz;
  return [
    1 - 2 * (yy + zz), 2 * (xy + wz), 2 * (xz - wy), 0,
    2 * (xy - wz), 1 - 2 * (xx + zz), 2 * (yz + wx), 0,
    2 * (xz + wy), 2 * (yz - wx), 1 - 2 * (xx + yy), 0,
    0, 0, 0, 1
  ];
}

function trsRow(t, q, s = [1, 1, 1]) {
  return multiply(multiply(scale(s[0], s[1], s[2]), quatRow(q[0], q[1], q[2], q[3])), translate(t[0], t[1], t[2]));
}

function transformPoint(m, p) {
  return [
    p[0] * m[0] + p[1] * m[4] + p[2] * m[8] + m[12],
    p[0] * m[1] + p[1] * m[5] + p[2] * m[9] + m[13],
    p[0] * m[2] + p[1] * m[6] + p[2] * m[10] + m[14]
  ];
}

function transformMeshPoint(mesh, index, matrix) {
  return transformPoint(matrix, [
    mesh.vertices[index * 4],
    mesh.vertices[index * 4 + 1],
    mesh.vertices[index * 4 + 2]
  ]);
}

// Minimal binary builders for malformed / edge keyframer cases.
function u16(value) {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(value >>> 0, 0);
  return b;
}
function u32(value) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(value >>> 0, 0);
  return b;
}
function f32(values) {
  const b = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => b.writeFloatLE(value, index * 4));
  return b;
}
function cstr(value) {
  return Buffer.concat([Buffer.from(value, 'latin1'), Buffer.from([0])]);
}
function chunk(id, ...parts) {
  const payload = Buffer.concat(parts.map(part => Buffer.isBuffer(part) ? part : Buffer.from(part)));
  const header = Buffer.alloc(6);
  header.writeUInt16LE(id, 0);
  header.writeUInt32LE(payload.length + 6, 2);
  return Buffer.concat([header, payload]);
}
function mainChunk(...children) {
  return chunk(0x4d4d, chunk(0x0002, u32(4)), ...children);
}
function triObject(name, { faces = [[0, 1, 2, 0]], extraMesh = [], extraObject = [] } = {}) {
  const meshParts = [
    chunk(0x4110, u16(3), f32([0, 0, 0, 1, 0, 0, 0, 1, 0])),
    chunk(0x4120, u16(faces.length), ...faces.map(face => Buffer.concat(face.map(u16)))),
    ...extraMesh
  ];
  return chunk(0x4000, cstr(name), chunk(0x4100, ...meshParts), ...extraObject);
}
function simpleMorphMesh(name, vertices, faces) {
  return chunk(0x4000, cstr(name), chunk(
    0x4100,
    chunk(0x4110, u16(vertices.length), f32(vertices.flat())),
    chunk(0x4120, u16(faces.length), ...faces.map(face => Buffer.concat(face.map(u16))))
  ));
}
function kfHeader(name, frames, revision = 5) {
  return chunk(0xb00a, u16(revision), cstr(name), u32(frames));
}
function kfSegment(start, end) {
  return chunk(0xb008, u32(start), u32(end));
}
function kfNode({ id, name, parent = 0xffff, flags1 = 0, flags2 = 0, pivot = [0, 0, 0], children = [] }) {
  return chunk(
    0xb002,
    chunk(0xb030, u16(id)),
    chunk(0xb010, cstr(name), u16(flags1), u16(flags2), u16(parent)),
    chunk(0xb013, f32(pivot)),
    ...children
  );
}
function kfTrack(id, keys, { flags = 0, countOverride = null, trailing = 0 } = {}) {
  const parts = [u16(flags), u32(0), u32(0), u32(countOverride ?? keys.length)];
  for (const key of keys) {
    parts.push(u32(key.frame), u16(key.tcbFlags ?? 0));
    for (let bit = 0; bit < 5; bit++) {
      if (((key.tcbFlags ?? 0) & (1 << bit)) !== 0) parts.push(f32([key.tcb?.[bit] ?? 0]));
    }
    parts.push(key.value ?? Buffer.alloc(0));
  }
  if (trailing > 0) parts.push(Buffer.alloc(trailing));
  return chunk(id, ...parts);
}
const posKey = (frame, value, extra = {}) => ({ frame, value: f32(value), ...extra });
const hideKey = (frame) => ({ frame, value: Buffer.alloc(0) });

const loader = new ThreeDSLoader();
const png = readFixture('textures/Paint.PNG');

// ===========================================================================
// 1. Legacy behavior without keyframer / stub keyframer compatibility
// ===========================================================================
{
  const noKf = loader.parse(readFixture('scene-no-kf.3ds'));
  assert.equal(noKf.format, '3ds');
  assert.equal(noKf.metadata.hasKeyframer, false);
  assert.equal(noKf.metadata.keyframerPolicy, 'not present');
  assert.equal(noKf.metadata.keyframer, undefined);
  assert.equal(noKf.nodes, undefined);
  assert.equal(noKf.animationClips, undefined);
  assert.equal(noKf.metadata.localMatricesApplied, 0);
  assert.equal(noKf.metadata.localMatricesPreserved, 2);
  assert.equal(noKf.metadata.identityMatricesSkipped, 1);
  assert.deepEqual(Array.from(noKf.meshes[0].vertices).slice(0, 12), [0, 0, 0, 1, 1, 0, 0, 1, 0, 1, 0, 1]);
  assert.ok(noKf.metadata.warnings.some(text => /0x4160.*未应用到顶点/.test(text)));
  assert.ok(noKf.metadata.limitations.some(text => /0x4160.*未应用到顶点/.test(text)));
  assert.ok(!noKf.metadata.warnings.some(text => /keyframer/i.test(text)));
  assert.ok(noKf.metadata.warnings.some(text => /贴图 "paint\.png".*parse\(\).*未找到/.test(text)));
  assert.equal(noKf.materials.Paint.diffuseMap.file, 'paint.png');
  assert.equal(noKf.materials.Paint.diffuseMap.externalContent, undefined);
  assert.equal(noKf.materials.Paint.diffuseMap.embeddedContent, undefined);
  assert.equal(noKf.metadata.textures.find(item => item.file === 'paint.png').status, 'missing');

  // Inert 0xB000 carrying only KFSEG stays on the legacy metadata branch.
  const stub = loader.parse(readFixture('scene.3ds'));
  assert.equal(stub.metadata.hasKeyframer, true);
  assert.equal(stub.metadata.keyframerPolicy, 'present (0xB000); node placement/animation not applied');
  assert.equal(stub.metadata.keyframer, undefined);
  assert.equal(stub.nodes, undefined);
  assert.equal(stub.animationClips, undefined);
  assert.ok(stub.metadata.limitations.some(text => /未应用 Keyframer/.test(text)));
  assert.deepEqual(Array.from(stub.meshes[0].vertices).slice(0, 12), [0, 0, 0, 1, 1, 0, 0, 1, 0, 1, 0, 1]);

  // parse() can synchronously resolve external textures from resources.
  const withTexture = loader.parse(readFixture('scene-no-kf.3ds'), {
    baseUrl: 'mem/models/scene.3ds',
    resources: { 'paint.png': png }
  });
  assert.ok(withTexture.materials.Paint.diffuseMap.externalContent instanceof Uint8Array);
  bytesEqual(withTexture.materials.Paint.diffuseMap.externalContent, png, 'parse resources texture bytes');
  assert.equal(withTexture.materials.Paint.diffuseMap.resolvedUri, 'mem/models/paint.png');
  assert.ok(!withTexture.metadata.warnings.some(text => /贴图 "paint\.png"/.test(text)));
}

// ===========================================================================
// 2. Keyframer static placement, 0x4160, pivot, hierarchy, duplicates and hide
// ===========================================================================
{
  const model = loader.parse(readFixture('keyframer.3ds'));
  const metadata = model.metadata;
  assert.equal(metadata.hasKeyframer, true);
  assert.equal(metadata.keyframer.applied, true);
  assert.match(metadata.keyframerPolicy, /^applied \(0xB000\):/);
  assert.ok(!metadata.warnings.some(text => /未应用 Keyframer/.test(text)));
  assert.ok(!metadata.limitations.some(text => /未应用 Keyframer/.test(text)));
  assert.equal(metadata.keyframer.revision, 5);
  assert.equal(metadata.keyframer.name, 'KFScene');
  assert.equal(metadata.keyframer.lengthFrames, 30);
  assert.equal(metadata.keyframer.fps, 30);
  assert.match(metadata.keyframer.fpsSource, /default 30 fps/i);
  assert.deepEqual(metadata.keyframer.segment, { start: 0, end: 30 });
  assert.equal(metadata.keyframer.currentFrame, 0);
  assert.equal(metadata.keyframer.staticFrame, 0);
  assert.equal(metadata.localMatricesApplied, 1);
  assert.equal(metadata.localMatricesPreserved, 1);
  assert.deepEqual(metadata.editorMatrices.Hero, [
    2, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 0.5, 0,
    10, 20, 30, 1
  ]);
  assert.ok(metadata.unknownChunkIds.includes('0xBEEF'), 'Keyframer 子块中的未知 chunk 应安全跳过并计数');
  assert.equal(metadata.meshCount, 8);
  assert.equal(metadata.sourceMeshCount, 7);
  assert.deepEqual(model.meshes.map(mesh => mesh.name), [
    'Hero', 'Mover', 'Child', 'Dup', 'Dup', 'Blink', 'Dup', 'Loose'
  ]);

  const nodeByName = (name) => model.nodes.find(node => node.name === name);
  const nodesByName = (name) => model.nodes.filter(node => node.name === name);
  assert.equal(model.nodes.length, 9);
  assert.equal(metadata.keyframer.duplicateNodeNames.includes('Dup'), true);
  assert.deepEqual(metadata.keyframer.unmatchedMeshNames, ['Dup', 'Loose']);
  assert.deepEqual(metadata.keyframer.hiddenNodes, ['Blink']);

  // Mover has no 0x4160/pivot; POS single key [5,0,0] is baked into its mesh.
  const mover = nodeByName('Mover');
  assert.equal(mover.type, 'Mesh');
  assert.equal(mover.meshIndex, 1);
  assert.equal(mover.parent, -1);
  arrayClose(Array.from(mover.worldTransform), translate(5, 0, 0), 1e-6, 'Mover world T(5)');
  arrayClose(Array.from(mover.meshWorldTransform), Array.from(mover.worldTransform), 1e-6, 'Mover baked W');
  arrayClose(Array.from(model.meshes[mover.meshIndex].vertices).slice(0, 12), [
    5, 0, 0, 1,
    6, 0, 0, 1,
    5, 1, 0, 1
  ], 1e-6, 'Mover baked static placement');

  // Child is parented to a later dummy node through NODE_ID/parent_id.
  const rig = nodeByName('Rig');
  const child = nodeByName('Child');
  assert.equal(rig.type, 'Dummy');
  assert.equal(rig.meshIndex, undefined);
  assert.equal(rig.parent, -1);
  arrayClose(Array.from(rig.worldTransform), translate(0, 0, 1), 1e-6, 'Rig world');
  assert.equal(child.parent, model.nodes.indexOf(rig));
  arrayClose(Array.from(child.localTransform), translate(0, 2, 0), 1e-6, 'Child local');
  arrayClose(Array.from(child.worldTransform), translate(0, 2, 1), 1e-6, 'Child local * parent');
  arrayClose(Array.from(child.meshWorldTransform), translate(0, 2, 1), 1e-6, 'Child mesh bake world');
  arrayClose(Array.from(model.meshes[child.meshIndex].vertices).slice(0, 12), [
    0, 2, 1, 1,
    1, 2, 1, 1,
    0, 3, 1, 1
  ], 1e-6, 'Child baked hierarchy placement');
  const rigMeta = metadata.keyframer.nodes[model.nodes.indexOf(rig)];
  assert.equal(rigMeta.headerName, '$$$DUMMY');
  assert.equal(rigMeta.instanceName, 'Rig');
  assert.equal(rigMeta.name, 'Rig');

  // Hero: 0x4160 non-unit + pivot; node-local = inverse(M) * T(-pivot), rest world = T(pivot)*M.
  const hero = nodeByName('Hero');
  const heroMesh = model.meshes[hero.meshIndex];
  const heroM = [
    2, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 0.5, 0,
    10, 20, 30, 1
  ];
  const heroExpectedWorldRest = multiply(translate(0.5, 0, 1), heroM);
  arrayClose(Array.from(hero.worldTransform), heroExpectedWorldRest, 1e-6, 'Hero world rest T(pivot)*M');
  arrayClose(Array.from(hero.localTransform), heroExpectedWorldRest, 1e-6, 'Hero local rest');
  arrayClose(Array.from(hero.meshWorldTransform), heroExpectedWorldRest, 1e-6, 'Hero meshWorldTransform');
  const heroMeta = metadata.keyframer.nodes[model.nodes.indexOf(hero)];
  assert.deepEqual(heroMeta.pivot, [0.5, 0, 1]);
  assert.equal(heroMeta.matchedMesh, 'Hero');
  const heroK = [
    0.5, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 2, 0,
    -5.5, -20, -61, 1
  ];
  arrayClose(heroMeta.editorToNodeMatrix, heroK, 1e-6, 'Hero inverse(M)*T(-pivot)');
  // At rest K * W_rest is identity, so editor-space vertices stay world-correct.
  arrayClose(Array.from(heroMesh.vertices).slice(0, 12), [
    1, 2, 3, 1,
    2, 2, 3, 1,
    1, 3, 3, 1
  ], 1e-6, 'Hero rest baked vertices');
  // Each editor vertex maps back to node-local coordinates via inverse(meshWorldTransform).
  const heroInvWorld = [
    0.5, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 2, 0,
    -5.5, -20, -61, 1
  ];
  const heroLocalVertex = transformPoint(heroInvWorld, [
    heroMesh.vertices[0], heroMesh.vertices[1], heroMesh.vertices[2]
  ]);
  arrayClose(heroLocalVertex, [-5, -18, -55], 1e-6, 'Hero baked -> node-local recover');

  // Duplicate KF names instantiate independent mesh clones; duplicate editor name stays unmatched.
  const dups = nodesByName('Dup');
  assert.equal(dups.length, 3);
  assert.equal(dups[0].meshIndex, 3);
  assert.equal(dups[1].meshIndex, 4);
  assert.notEqual(dups[0].meshIndex, dups[1].meshIndex);
  assert.notEqual(model.meshes[dups[0].meshIndex], model.meshes[dups[1].meshIndex]);
  arrayClose(Array.from(dups[0].worldTransform), translate(10, 0, 0), 1e-6, 'first Dup at x=10');
  arrayClose(Array.from(dups[1].worldTransform), translate(20, 0, 0), 1e-6, 'second Dup at x=20');
  close(model.meshes[dups[0].meshIndex].vertices[0], 10, 1e-6, 'first Dup baked x');
  close(model.meshes[dups[1].meshIndex].vertices[0], 20, 1e-6, 'second Dup baked x');
  const unmatchedDup = dups[2];
  assert.equal(unmatchedDup.meshIndex, 6);
  assert.equal(unmatchedDup.parent, -1);
  arrayClose(Array.from(unmatchedDup.worldTransform), identity(), 1e-6, 'unmatched Dup root identity');
  arrayClose(Array.from(model.meshes[unmatchedDup.meshIndex].vertices).slice(0, 12), [
    5, 0, 0, 1,
    6, 0, 0, 1,
    5, 1, 0, 1
  ], 1e-6, 'unmatched duplicate object preserved in editor space');
  const loose = nodeByName('Loose');
  assert.equal(loose.meshIndex, 7);
  arrayClose(Array.from(model.meshes[loose.meshIndex].vertices).slice(0, 12), [
    2, 3, 4, 1,
    3, 3, 4, 1,
    2, 4, 4, 1
  ], 1e-6, 'Loose mesh preserved in editor space');

  // Hide track toggles visibility starting from shown; flags1 hidden bit is also honored.
  const blink = nodeByName('Blink');
  assert.equal(blink.hidden, true);
  assert.equal(blink.visible, false);
  assert.equal(metadata.keyframer.nodes[model.nodes.indexOf(blink)].hidden, true);
}

// ===========================================================================
// 3. Keyframer animation clip, AnimationSampler, pivot rotation, boundary frames
// ===========================================================================
{
  const model = loader.parse(readFixture('keyframer.3ds'));
  const clip = model.animationClips?.KF;
  assert.ok(clip, '应生成 KF AnimationClip');
  assert.equal(clip.name, 'KF');
  assert.equal(clip.duration, 1);
  assert.deepEqual(clip.keyframes, []);
  assert.equal(clip.nodeTracks.length, 7);
  assert.ok(clip.nodeKeyframes.length >= 8);
  assert.ok(clip.propertyTracks.some(track => track.property === 'hidden' && track.targetName === 'Blink'));
  const hiddenTrack = clip.propertyTracks.find(track => track.property === 'hidden');
  assert.equal(hiddenTrack.keyframes.length, 2);
  assert.deepEqual(hiddenTrack.keyframes.map(key => key.value), [[1], [0]]);
  close(hiddenTrack.keyframes[0].time, 0, 1e-7, 'hide key 0 time');
  close(hiddenTrack.keyframes[1].time, 10 / 30, 1e-7, 'hide key 10 time');

  const heroIndex = model.nodes.findIndex(node => node.name === 'Hero');
  const heroTrack = clip.nodeTracks.find(track => track.nodeIndex === heroIndex);
  assert.ok(heroTrack);
  arrayClose(heroTrack.restTranslation, [11, 20, 30.5], 1e-6, 'Hero restTranslation');
  arrayClose(heroTrack.restRotation, [0, 0, 0, 1], 1e-6, 'Hero restRotation');
  arrayClose(heroTrack.restScale, [2, 1, 0.5], 1e-6, 'Hero restScale');
  assert.equal(heroTrack.translation.interpolation, 'CUBICSPLINE');
  assert.equal(heroTrack.translation.componentCount, 3);
  arrayClose(Array.from(heroTrack.translation.times), [0, 1], 1e-7, 'Hero pos times');
  assert.equal(heroTrack.translation.values.length, 18);
  arrayClose(Array.from(heroTrack.translation.values.slice(3, 6)), [11, 20, 30.5], 1e-5, 'key0 pos');
  arrayClose(Array.from(heroTrack.translation.values.slice(12, 15)), [21, 20, 30.5], 1e-5, 'key1 pos');
  assert.equal(heroTrack.rotation.interpolation, 'LINEAR');
  arrayClose(Array.from(heroTrack.rotation.times), [0, 1], 1e-7, 'Hero rot times');
  arrayClose(Array.from(heroTrack.rotation.values.slice(0, 4)), [0, 0, 0, 1], 1e-5, 'key0 rot identity');
  arrayClose(Array.from(heroTrack.rotation.values.slice(4, 8)), [0, 0, -Math.SQRT1_2, Math.SQRT1_2], 1e-5, 'key1 rot clockwise 90');
  assert.equal(heroTrack.scale.interpolation, 'CUBICSPLINE');
  assert.equal(heroTrack.scale.times.length, 1);
  arrayClose(Array.from(heroTrack.scale.values.slice(3, 6)), [2, 1, 0.5], 1e-5, 'scale constant key');

  const sampler = new AnimationSampler(clip, 0);
  const heroAt = (time, loop = false) => Array.from(sampler.sampleNode(heroIndex, time, loop).values);
  const qZero = [0, 0, 0, 1];
  const qMinus = (degrees) => [0, 0, -Math.sin(degrees * Math.PI / 360), Math.cos(degrees * Math.PI / 360)];
  arrayClose(heroAt(0), trsRow([11, 20, 30.5], qZero, [2, 1, 0.5]), 1e-4, 'Hero sample t=0');
  arrayClose(heroAt(0.25), trsRow([13.5, 20, 30.5], qMinus(22.5), [2, 1, 0.5]), 1e-4, 'Hero sample t=0.25');
  arrayClose(heroAt(0.5), trsRow([16, 20, 30.5], qMinus(45), [2, 1, 0.5]), 1e-4, 'Hero sample t=0.5');
  arrayClose(heroAt(1), trsRow([21, 20, 30.5], qMinus(90), [2, 1, 0.5]), 1e-4, 'Hero sample t=1');
  // Boundary behavior: clamp outside [0,1], wrap on loop.
  arrayClose(heroAt(-0.5, false), heroAt(0), 1e-5, 'Hero before first clamps');
  arrayClose(heroAt(1.5, false), heroAt(1), 1e-5, 'Hero after last clamps');
  arrayClose(heroAt(1.25, true), heroAt(0.25, false), 1e-4, 'Hero loop wraps at duration');
  arrayClose(heroAt(1, true), heroAt(0, false), 1e-4, 'Hero loop t=duration returns first key');

  const heroKeyframes = clip.nodeKeyframes.filter(key => key.nodeIndex === heroIndex);
  assert.deepEqual(heroKeyframes.map(key => key.time), [0, 1]);
  arrayClose(Array.from(heroKeyframes[0].transform), trsRow([11, 20, 30.5], qZero, [2, 1, 0.5]), 1e-4, 'nodeKeyframe t0');
  arrayClose(Array.from(heroKeyframes[1].transform), trsRow([21, 20, 30.5], qMinus(90), [2, 1, 0.5]), 1e-4, 'nodeKeyframe t1');

  // Pivot rotation: node-local = editor * inverse(M) * T(-pivot), then sample world.
  const hero = model.nodes[heroIndex];
  const heroMesh = model.meshes[hero.meshIndex];
  const heroK = [
    0.5, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 2, 0,
    -5.5, -20, -61, 1
  ];
  const sampleAtHalf = sampler.sampleNode(heroIndex, 0.5, false);
  const expectedAnimated = transformPoint(multiply(heroK, [
    ...sampleAtHalf.values
  ]), [1, 2, 3]);
  // Compare against transforming the baked rest vertex through inverse(restWorld) then animated world.
  const restWorld = Array.from(hero.meshWorldTransform);
  const invRestWorld = [
    0.5, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 2, 0,
    -5.5, -20, -61, 1
  ];
  const localFromBake = transformPoint(invRestWorld, [
    heroMesh.vertices[0], heroMesh.vertices[1], heroMesh.vertices[2]
  ]);
  const animatedFromBake = transformPoint(Array.from(sampleAtHalf.values), localFromBake);
  arrayClose(animatedFromBake, expectedAnimated, 1e-4, 'baked mesh -> node-local -> sampled world');
  // The pivot itself (node-local origin) follows node translation at t=0.5.
  const pivotWorld = transformPoint(Array.from(sampleAtHalf.values), [0, 0, 0]);
  arrayClose(pivotWorld, [16, 20, 30.5], 1e-4, 'pivot origin maps to node translation');
  assert.ok(restWorld.length === 16);

  const moverIndex = model.nodes.findIndex(node => node.name === 'Mover');
  const moverMatrix = sampler.sampleNode(moverIndex, 0.5, false);
  arrayClose(Array.from(moverMatrix.values), translate(5, 0, 0), 1e-6, 'Mover single-key sampled');
  const rigIndex = model.nodes.findIndex(node => node.name === 'Rig');
  const childIndex = model.nodes.findIndex(node => node.name === 'Child');
  const childLocal = sampler.sampleNode(childIndex, 0, false);
  const rigLocal = sampler.sampleNode(rigIndex, 0, false);
  arrayClose(Array.from(childLocal.values), translate(0, 2, 0), 1e-6, 'Child sampled local');
  const childWorld = multiply(Array.from(childLocal.values), Array.from(rigLocal.values));
  arrayClose(childWorld, translate(0, 2, 1), 1e-6, 'sampled hierarchy local * parent');
}

// ===========================================================================
// 4. KFCURTIME static frame (frame 10) and hide toggling at that frame
// ===========================================================================
{
  const model = loader.parse(readFixture('keyframer-frame10.3ds'));
  const metadata = model.metadata;
  assert.equal(metadata.keyframer.currentFrame, 10);
  assert.equal(metadata.keyframer.staticFrame, 10);
  assert.equal(metadata.keyframer.animation.duration, 1);
  assert.deepEqual(metadata.keyframer.hiddenNodes, []);
  const heroIndex = model.nodes.findIndex(node => node.name === 'Hero');
  const hero = model.nodes[heroIndex];
  const heroMesh = model.meshes[hero.meshIndex];
  const frame10 = 10 / 30;
  const expectedWorld = trsRow(
    [11 + (10 / 30) * 10, 20, 30.5],
    [0, 0, -Math.sin((10 / 30) * Math.PI / 4), Math.cos((10 / 30) * Math.PI / 4)],
    [2, 1, 0.5]
  );
  arrayClose(Array.from(hero.worldTransform), expectedWorld, 1e-4, 'Hero static world at KFCURTIME 10');
  arrayClose(Array.from(hero.meshWorldTransform), expectedWorld, 1e-4, 'Hero mesh baked at KFCURTIME 10');
  const sampler = new AnimationSampler(model.animationClips.KF, 0);
  arrayClose(
    Array.from(sampler.sampleNode(heroIndex, frame10, false).values),
    Array.from(hero.localTransform),
    1e-4,
    'sampleNode at KFCURTIME equals static node transform'
  );
  // Reconstruct the first baked vertex from node-local coordinates.
  const heroK = [
    0.5, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 2, 0,
    -5.5, -20, -61, 1
  ];
  const expectedVertex = transformPoint(multiply(heroK, expectedWorld), [1, 2, 3]);
  arrayClose([
    heroMesh.vertices[0], heroMesh.vertices[1], heroMesh.vertices[2]
  ], expectedVertex, 1e-4, 'Hero baked vertex at frame 10');
  const blink = model.nodes.find(node => node.name === 'Blink');
  assert.equal(blink.hidden, false);
  const duplicateHidden = model.nodes.find(node => node.name === 'Dup' && node.meshIndex === 6);
  assert.ok(duplicateHidden);
  assert.equal(model.meshes[duplicateHidden.meshIndex].vertices[0], 5);
}

// ===========================================================================
// 5. TCB Hermite, ease resampling, rotational squad resampling, cumulative rotations
// ===========================================================================
{
  const model = loader.parse(readFixture('keyframer-tcb.3ds'));
  const clip = model.animationClips.KF;
  assert.equal(clip.duration, 2);
  const sampler = new AnimationSampler(clip, 0);
  const idx = (name) => model.nodes.findIndex(node => node.name === name);
  const sampleAtFrame = (index, frame) => Array.from(sampler.sampleNode(index, frame / 30, false).values);

  const tcbIndex = idx('TCB');
  const tcbTrack = clip.nodeTracks.find(track => track.nodeIndex === tcbIndex);
  assert.equal(tcbTrack.translation.interpolation, 'CUBICSPLINE');
  assert.equal(tcbTrack.translation.times.length, 3);
  const expectedTcb = new Map([
    [0, 0],
    [15, 5.6640625],
    [30, 10],
    [45, 14.4140625],
    [60, 20]
  ]);
  for (const [frame, expectedX] of expectedTcb) {
    const matrix = sampleAtFrame(tcbIndex, frame);
    close(matrix[12], expectedX, 1e-3, `TCB sample frame ${frame} x`);
    close(matrix[13], 0, 1e-6, `TCB sample frame ${frame} y`);
    close(matrix[14], 0, 1e-6, `TCB sample frame ${frame} z`);
  }
  assert.equal(model.metadata.keyframer.nodes[tcbIndex].tracks.pos.keys[1].tension, 0.5);
  assert.equal(model.metadata.keyframer.nodes[tcbIndex].tracks.pos.keys[1].continuity, 0.25);
  assert.equal(model.metadata.keyframer.nodes[tcbIndex].tracks.pos.keys[1].bias, 0.25);

  // Non-zero rotational TCB flags select the lib3ds squad resample path.
  const spinIndex = idx('Spin');
  const spinTrack = clip.nodeTracks.find(track => track.nodeIndex === spinIndex);
  assert.equal(spinTrack.rotation.interpolation, 'LINEAR');
  assert.ok(spinTrack.rotation.times.length > 3, 'squad rotation channel should be resampled');
  assert.match(model.metadata.keyframer.nodes[spinIndex].tracks.rot.interpolation, /squad/);
  const spinStart = sampleAtFrame(spinIndex, 0);
  arrayClose(spinStart, identity(), 1e-5, 'Spin start identity');
  const spinMid = sampleAtFrame(spinIndex, 30);
  arrayClose(transformPoint(spinMid, [1, 0, 0]), [0, -1, 0], 1e-4, 'Spin cumulative -90 degrees');
  // Third key has angle 0 (relative), so cumulative orientation stays at -90 degrees.
  arrayClose(transformPoint(sampleAtFrame(spinIndex, 60), [1, 0, 0]), [0, -1, 0], 1e-4, 'relative rotation keys accumulate');

  // ease_from on the first key / ease_to on the second key time-warps the segment.
  const easeIndex = idx('Ease');
  const easeTrack = clip.nodeTracks.find(track => track.nodeIndex === easeIndex);
  assert.equal(easeTrack.translation.interpolation, 'LINEAR');
  assert.ok(easeTrack.translation.times.length > 2, 'eased channel should be resampled');
  for (const [frame, expected] of [[0, 0], [7.5, 3.75], [15, 15], [22.5, 26.25], [30, 30]]) {
    close(sampleAtFrame(easeIndex, frame)[12], expected, 1e-3, `Ease sample frame ${frame}`);
  }
  assert.match(model.metadata.keyframer.nodes[easeIndex].tracks.pos.interpolation, /eased/);
  assert.equal(model.metadata.keyframer.nodes[easeIndex].tracks.pos.keys[0].easeFrom, 0.5);
  assert.equal(model.metadata.keyframer.nodes[easeIndex].tracks.pos.keys[1].easeTo, 0.5);
}

// ===========================================================================
// 6. In-memory keyframer edge and malformed cases
// ===========================================================================
{
  const editor = chunk(0x3d3d, triObject('Node'), triObject('Par'));
  const build = (kfChildren) => mainChunk(editor, chunk(0xb000, ...kfChildren));

  // Duplicate frames: later key wins; unordered keys are sorted.
  {
    const model = loader.parse(build([
      kfHeader('Sort', 30),
      kfSegment(0, 30),
      kfNode({
        id: 0,
        name: 'Node',
        children: [
          kfTrack(0xb020, [
            posKey(30, [20, 0, 0]),
            posKey(0, [0, 0, 0]),
            posKey(30, [10, 0, 0])
          ])
        ]
      })
    ]));
    const track = model.animationClips.KF.nodeTracks[0].translation;
    arrayClose(Array.from(track.times), [0, 1], 1e-7, 'sorted/deduped times');
    const sampler = new AnimationSampler(model.animationClips.KF, 0);
    close(sampler.sampleNode(0, 1, false).m41, 10, 1e-5, 'later duplicate frame replaces earlier');
  }

  // Header-only frame length supplies duration when KFSEG is absent; flags1 hidden bit works.
  {
    const model = loader.parse(build([
      kfHeader('NoSeg', 45),
      kfNode({
        id: 0,
        name: 'Node',
        flags1: 0x0800,
        children: [kfTrack(0xb020, [posKey(0, [0, 0, 0]), posKey(15, [15, 0, 0])])]
      })
    ]));
    assert.equal(model.animationClips.KF.duration, 1.5);
    assert.equal(model.metadata.keyframer.staticFrame, 0);
    const node = model.nodes.find(item => item.name === 'Node');
    assert.equal(node.hidden, true);
  }

  // Parent cycle is broken to root with a warning instead of recursing forever.
  {
    const model = loader.parse(build([
      kfHeader('Cycle', 10),
      kfSegment(0, 10),
      kfNode({ id: 0, name: 'Node', parent: 1, children: [kfTrack(0xb020, [posKey(0, [0, 0, 0])])] }),
      kfNode({ id: 1, name: 'Par', parent: 0, children: [kfTrack(0xb020, [posKey(0, [0, 0, 0])])] })
    ]));
    assert.ok(model.metadata.keyframer.cyclicNodeIds.length >= 1);
    assert.ok(model.metadata.warnings.some(text => /循环/.test(text)));
    for (const node of model.nodes) {
      assert.ok(node.parent === -1 || model.nodes[node.parent]);
    }
  }

  // Unknown parent id becomes root with warning.
  {
    const model = loader.parse(build([
      kfHeader('MissingParent', 10),
      kfSegment(0, 10),
      kfNode({ id: 0, name: 'Node', parent: 4321, children: [kfTrack(0xb020, [posKey(0, [0, 0, 0])])] })
    ]));
    assert.deepEqual(model.metadata.keyframer.missingParentIds, [4321]);
    assert.equal(model.nodes[0].parent, -1);
    assert.ok(model.metadata.warnings.some(text => /父节点/.test(text)));
  }

  // Non-finite key value is rejected.
  assert.throws(
    () => loader.parse(build([
      kfHeader('NaN', 10),
      kfSegment(0, 10),
      kfNode({ id: 0, name: 'Node', children: [kfTrack(0xb020, [posKey(0, [Number.NaN, 0, 0])])] })
    ])),
    /不是有限浮点数/,
    'non-finite keyframe value'
  );

  // Declared key count beyond remaining bytes is rejected before allocation.
  assert.throws(
    () => loader.parse(build([
      kfHeader('ShortTrack', 10),
      kfSegment(0, 10),
      kfNode({
        id: 0,
        name: 'Node',
        children: [kfTrack(0xb020, [posKey(0, [0, 0, 0])], { countOverride: 2 })]
      })
    ])),
    /track keyCount=2 超出 chunk 剩余/,
    'truncated key frame count'
  );

  // Trailing bytes after track keys are rejected by strict length checks.
  assert.throws(
    () => loader.parse(build([
      kfHeader('Trailing', 10),
      kfSegment(0, 10),
      kfNode({
        id: 0,
        name: 'Node',
        children: [kfTrack(0xb020, [posKey(0, [0, 0, 0])], { trailing: 4 })]
      })
    ])),
    /track 长度与 keyCount=1 不一致/,
    'track trailing bytes'
  );

  // Reversed segment is rejected.
  assert.throws(
    () => loader.parse(build([
      kfHeader('BadSeg', 10),
      kfSegment(20, 10)
    ])),
    /起始帧 20 大于结束帧 10/,
    'invalid KFSEG range'
  );

  // Negative node scale mirrors vertices and flips winding; singular 0x4160 degrades with warning.
  {
    const singularMatrix = new Array(12).fill(0);
    const identity4160 = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
    const singularEditor = chunk(
      0x3d3d,
      triObject('Neg', { extraMesh: [chunk(0x4160, f32(identity4160))] }),
      triObject('Sing', { extraMesh: [chunk(0x4160, f32(singularMatrix))] })
    );
    const model = loader.parse(mainChunk(
      singularEditor,
      chunk(
        0xb000,
        kfHeader('NegativeAndSingular', 10),
        kfSegment(0, 10),
        kfNode({
          id: 0,
          name: 'Neg',
          children: [
            kfTrack(0xb020, [posKey(0, [0, 0, 0])]),
            kfTrack(0xb022, [{ frame: 0, value: f32([-1, 1, 1]) }])
          ]
        }),
        kfNode({
          id: 1,
          name: 'Sing',
          children: [kfTrack(0xb020, [posKey(0, [0, 0, 0])])]
        })
      )
    ));
    const negNode = model.nodes.find(node => node.name === 'Neg');
    const negMesh = model.meshes[negNode.meshIndex];
    close(negMesh.vertices[4], -1, 1e-6, 'negative scale mirrors vertex x');
    assert.deepEqual(Array.from(negMesh.faces[0].vertexIndices), [0, 2, 1], 'negative determinant flips winding');
    const singNode = model.nodes.find(node => node.name === 'Sing');
    assert.ok(singNode);
    assert.ok(model.metadata.warnings.some(text => /奇异矩阵/.test(text)));
    assert.ok(model.metadata.limitations.some(text => /奇异矩阵/.test(text)));
    assert.equal(model.metadata.localMatricesApplied, 2, 'identity 0x4160 and SVD-recovered singular 0x4160 are both applied');
    const recovery = model.metadata.editorMatrixRecoveries?.Sing;
    assert.ok(recovery, '奇异 0x4160 应记录 editorMatrixRecoveries.Sing');
    assert.equal(recovery.method, 'svd-polar-nearest-orthogonal');
    assert.equal(recovery.determinant, 0);
    arrayClose(recovery.singularValues, [0, 0, 0], 1e-6, 'singular values');
    arrayClose(recovery.recovered, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], 1e-6, 'zero matrix nearest orthogonal is identity');
    assert.ok(!model.metadata.limitations.some(text => /pivot-only|仅枢轴|仅轴心/.test(text)), '不再退化为 pivot-only');
  }
}

// ===========================================================================
// 7. Editor extras, material extension flags, face flags, hidden object flag
// ===========================================================================
{
  const material = chunk(
    0xafff,
    chunk(0xa000, cstr('Flags')),
    chunk(0xa020, chunk(0x0011, Buffer.from([255, 0, 0]))),
    chunk(0xa081),
    chunk(0xa083),
    chunk(0xa085),
    chunk(0xa087, f32([1.5])),
    chunk(0xa100, u16(4)),
    chunk(0xa041, chunk(0x0030, u16(80))),
    chunk(0xa052, chunk(0x0030, u16(25))),
    chunk(0xa053, chunk(0x0030, u16(10))),
    chunk(0xa240),
    chunk(0xa250)
  );
  const obj = triObject('Flagged', {
    faces: [[0, 1, 2, 0x0005]],
    extraObject: [chunk(0x4010)]
  });
  const editor = chunk(
    0x3d3d,
    chunk(0x3d3e, u32(3)),
    chunk(0x0100, f32([2.5])),
    chunk(0x2100, chunk(0x0011, Buffer.from([10, 20, 30]))),
    material,
    obj
  );
  const model = loader.parse(mainChunk(editor));
  assert.equal(model.metadata.meshVersion, 3);
  assert.equal(model.metadata.masterScale, 2.5);
  arrayClose(model.metadata.editorAmbient, [10 / 255, 20 / 255, 30 / 255], 1e-6, 'editor ambient');
  assert.ok(!model.metadata.unknownChunkIds.includes('0x0100'));
  assert.ok(!model.metadata.unknownChunkIds.includes('0x3D3E'));
  const flags = model.materials.Flags;
  assert.equal(flags.doubleSided, true);
  assert.equal(flags.twoSided, true);
  assert.equal(flags.additive, true);
  assert.equal(flags.wireframe, true);
  assert.equal(flags.wireframeSize, 1.5);
  assert.equal(flags.shadingMode, 4);
  assert.equal(flags.shading, 'metal');
  assert.equal(flags.shininessStrength, 80);
  assert.equal(flags.transparencyFalloff, 25);
  assert.equal(flags.reflectionBlur, 10);
  assert.equal(flags.useTransparencyFalloff, true);
  assert.equal(flags.useReflectionBlur, true);
  assert.equal(model.meshes[0].faces[0].flags, 5);
  assert.equal(model.meshes[0].faces[0].edgeVisibility, 5);
  assert.equal(model.meshes[0].hidden, true);
  assert.deepEqual(model.metadata.hiddenObjectNames, ['Flagged']);
  // Master scale is metadata only, never implicitly baked into vertices.
  close(model.meshes[0].vertices[4], 1, 1e-6, 'master scale not applied to vertices');
}

// ===========================================================================
// 8. Texture resolution: resources, resolveResource, load/fetch, dedupe, abort
// ===========================================================================
{
  const fixture = readFixture('textures.3ds');

  // Sync parse without resources: external paths retained, data URI decoded.
  const parsedMissing = loader.parse(fixture);
  assert.equal(parsedMissing.materials.Tiled.diffuseMap.file, 'Textures/Paint.PNG');
  assert.equal(parsedMissing.materials.Tiled.diffuseMap.originalFile, 'Textures\\Paint.PNG');
  assert.equal(parsedMissing.materials.Tiled.specularMap.file, 'textures/paint.png');
  assert.equal(parsedMissing.materials.Tiled.bumpMap.file, 'Textures/Missing.PBM');
  assert.equal(parsedMissing.materials.Tiled.diffuseMap.externalContent, undefined);
  assert.equal(parsedMissing.materials.Inline.diffuseMap.embeddedContent.length, png.length);
  bytesEqual(parsedMissing.materials.Inline.diffuseMap.embeddedContent, png, 'data URI embedded PNG');
  assert.equal(parsedMissing.materials.Inline.diffuseMap.externalContent, undefined);
  assert.equal(parsedMissing.metadata.loadedTextureCount, 1);
  assert.equal(parsedMissing.metadata.unloadedTextureCount, 2);
  assert.ok(parsedMissing.metadata.limitations.some(text => /贴图 "Textures\/Paint\.PNG".*parse\(\).*未找到/.test(text)));
  assert.ok(parsedMissing.metadata.limitations.some(text => /贴图 "Textures\/Missing\.PBM".*parse\(\).*未找到/.test(text)));
  // Material flags also parse from this fixture.
  assert.equal(parsedMissing.materials.Tiled.doubleSided, true);
  assert.equal(parsedMissing.materials.Tiled.shading, 'phong');
  assert.equal(parsedMissing.materials.Tiled.shininessStrength, 75);

  // Sync parse with case-insensitive / backslash resources + dedupe of same image.
  const missingBytes = Uint8Array.of(9, 8, 7, 6);
  const parsedResources = loader.parse(fixture, {
    baseUrl: 'mem/models/scene.3ds',
    resources: {
      'TEXTURES\\PAINT.PNG': png,
      'TEXTURES\\MISSING.PBM': missingBytes
    }
  });
  const tiledRes = parsedResources.materials.Tiled;
  bytesEqual(tiledRes.diffuseMap.externalContent, png, 'resource diffuse PNG');
  bytesEqual(tiledRes.specularMap.externalContent, png, 'resource specular dedupe PNG');
  assert.equal(tiledRes.diffuseMap.externalContent, tiledRes.specularMap.externalContent, 'duplicate texture shares bytes');
  assert.equal(tiledRes.diffuseMap.resolvedUri, 'mem/models/Textures/Paint.PNG');
  bytesEqual(tiledRes.bumpMap.externalContent, missingBytes, 'resource missing-map-payload');
  assert.equal(parsedResources.metadata.loadedTextureCount, 3);
  assert.equal(parsedResources.metadata.unloadedTextureCount, 0);
  assert.equal(parsedResources.metadata.textures.find(item => item.normalizedFile === 'textures/paint.png').usages.length, 2);
  assert.ok(!parsedResources.metadata.limitations.some(text => /贴图 "/.test(text)));

  // Sync parse with resolveResource callback.
  const resolvedCalls = [];
  const parsedResolved = loader.parse(fixture, {
    baseUrl: 'https://sync.example/models/',
    resolveResource(uri, context) {
      resolvedCalls.push({ uri, context });
      if (/paint\.png$/i.test(uri)) return png;
      if (/missing\.pbm$/i.test(uri)) return missingBytes;
      return null;
    }
  });
  assert.ok(resolvedCalls.some(call => /paint\.png$/i.test(call.uri)));
  assert.equal(resolvedCalls[0].context.binary, true);
  assert.equal(parsedResolved.materials.Tiled.diffuseMap.resolvedUri, 'https://sync.example/models/Textures/Paint.PNG');
  bytesEqual(parsedResolved.materials.Tiled.diffuseMap.externalContent, png, 'resolveResource texture bytes');

  // Async load(): mock fetch receives the main file, paint once (deduped), and missing map candidates.
  const controller = new AbortController();
  const fetchCalls = [];
  const mockFetch = async (input, init) => {
    const url = String(input);
    fetchCalls.push({ url, init });
    if (url.endsWith('/scene/textures.3ds')) return new Response(fixture, { status: 200 });
    if (/\/textures\/paint\.png$/i.test(url)) return new Response(png, { status: 200 });
    return new Response(null, { status: 404, statusText: 'Not Found' });
  };
  const loaded = await loader.load('scene/textures.3ds', {
    baseUrl: 'https://assets.example/',
    fetch: mockFetch,
    signal: controller.signal
  });
  assert.equal(fetchCalls[0].url, 'https://assets.example/scene/textures.3ds');
  assert.equal(fetchCalls.filter(call => /paint\.png$/i.test(call.url)).length, 1, '重复纹理只 fetch 一次');
  assert.equal(fetchCalls.find(call => /paint\.png$/i.test(call.url)).url, 'https://assets.example/scene/Textures/Paint.PNG');
  assert.ok(fetchCalls.every(call => call.init?.signal === controller.signal));
  const loadedTiled = loaded.materials.Tiled;
  bytesEqual(loadedTiled.diffuseMap.externalContent, png, 'load external PNG');
  assert.equal(loadedTiled.specularMap.externalContent, loadedTiled.diffuseMap.externalContent, 'load dedupes bytes');
  assert.equal(loadedTiled.diffuseMap.resolvedUri, 'https://assets.example/scene/Textures/Paint.PNG');
  assert.equal(loadedTiled.diffuseMap.embeddedContent, undefined);
  assert.equal(loadedTiled.bumpMap.externalContent, undefined);
  assert.equal(loadedTiled.bumpMap.file, 'Textures/Missing.PBM');
  assert.ok(loaded.metadata.warnings.some(text => /贴图 "Textures\/Missing\.PBM".*load\(\).*加载/.test(text)));
  assert.ok(loaded.metadata.limitations.some(text => /贴图 "Textures\/Missing\.PBM".*load\(\).*加载/.test(text)));
  assert.equal(loaded.materials.Inline.diffuseMap.embeddedContent.length, png.length);
  assert.equal(loaded.metadata.sourceUrl, 'scene/textures.3ds');
  assert.equal(loaded.metadata.baseUrl, 'https://assets.example/');
  assert.equal(loaded.metadata.textureBaseUrl, 'https://assets.example/scene/textures.3ds');

  // load(): resourceLoader supplies async bytes.
  const resourceLoaderCalls = [];
  const loadedByLoader = await loader.load('mem/custom.3ds', {
    resources: { 'mem/custom.3ds': fixture },
    resourceLoader: async (uri, context) => {
      resourceLoaderCalls.push({ uri, context });
      if (/paint\.png$/i.test(uri)) return png;
      if (/missing\.pbm$/i.test(uri)) return missingBytes;
      return undefined;
    }
  });
  assert.ok(resourceLoaderCalls.some(call => call.uri === 'Textures/Paint.PNG'));
  assert.equal(resourceLoaderCalls[0].context.baseUrl, 'mem/custom.3ds');
  bytesEqual(loadedByLoader.materials.Tiled.diffuseMap.externalContent, png, 'resourceLoader PNG');
  assert.equal(loadedByLoader.materials.Tiled.diffuseMap.resolvedUri, 'mem/Textures/Paint.PNG');
  assert.ok(!loadedByLoader.metadata.warnings.some(text => /贴图 "/.test(text)));

  // Abort during texture fetch propagates the exact reason.
  const abortController = new AbortController();
  const abortReason = new Error('texture phase aborted');
  let markTextureStarted;
  const textureStarted = new Promise(resolve => { markTextureStarted = resolve; });
  const abortingFetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/scene/textures.3ds')) return new Response(fixture, { status: 200 });
    if (/\/textures\/paint\.png$/i.test(url)) {
      markTextureStarted();
      return await new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
      });
    }
    return new Response(null, { status: 404, statusText: 'Not Found' });
  };
  const pending = loader.load('scene/textures.3ds', {
    baseUrl: 'https://assets.example/',
    fetch: abortingFetch,
    signal: abortController.signal
  });
  await textureStarted;
  abortController.abort(abortReason);
  await assert.rejects(pending, error => error === abortReason, '纹理阶段取消应传播 reason');

  // Non-abort fetch error is retained as a texture warning rather than silently dropped.
  const failingLoad = await loader.load('scene/textures.3ds', {
    baseUrl: 'https://assets.example/',
    fetch: async (input) => {
      const url = String(input);
      if (url.endsWith('/scene/textures.3ds')) return new Response(fixture, { status: 200 });
      if (/\/textures\/paint\.png$/i.test(url)) throw new TypeError('network down');
      return new Response(null, { status: 404 });
    }
  });
  const failedEntry = failingLoad.metadata.textures.find(item => item.normalizedFile === 'textures/paint.png');
  assert.equal(failedEntry.status, 'error');
  assert.match(failedEntry.error, /network down/);
  assert.equal(failingLoad.materials.Tiled.diffuseMap.file, 'Textures/Paint.PNG');
  assert.ok(failingLoad.metadata.warnings.some(text => /network down/.test(text)));
}


// ===========================================================================
// 10. Morph tracks -> morphWeightTracks + Mesh.morphTargets (TCB scalar basis)
// ===========================================================================
{
  const model = loader.parse(readFixture('morph.3ds'));
  const clip = model.animationClips.KF;
  const face = model.meshes[0];
  assert.equal(face.name, 'Face');
  assert.ok(Array.isArray(face.morphTargets), 'Face 应生成 MorphTarget 列表');
  assert.deepEqual(face.morphTargets.map(target => target.name), ['Face', 'FaceWide', 'FaceTall']);
  assert.equal(face.morphTargets[0].weight, 1, 'staticFrame 0 时 base 目标权重为 1');
  assert.equal(face.morphTargets[1].weight, 0);
  assert.equal(face.morphTargets[2].weight, 0);
  arrayClose(Array.from(face.morphTargets[1].positions), [
    0, 0, 0,
    1, 0, 0,
    1, 0, 0,
    0, 0, 0
  ], 1e-6, 'FaceWide 相对基网格的顶点增量');
  arrayClose(Array.from(face.morphTargets[2].positions), [
    0, 0, 0,
    0, 0, 0,
    0, 1, 0,
    0, 1, 0
  ], 1e-6, 'FaceTall 相对基网格的顶点增量');

  assert.ok(Array.isArray(clip.morphWeightTracks), 'clip 应包含 morphWeightTracks');
  assert.deepEqual(clip.morphWeightTracks.map(track => track.channel), ['Face', 'FaceWide', 'FaceTall']);
  const wide = clip.morphWeightTracks.find(track => track.channel === 'FaceWide');
  assert.equal(wide.meshIndex, 0);
  assert.equal(wide.targetIndex, 1);
  assert.equal(wide.resolved, true);
  assert.equal(wide.channelId, '0:morph:FaceWide');
  assert.equal(wide.channelData.interpolation, 'CUBICSPLINE');
  assert.equal(wide.channelData.componentCount, 1);
  assert.equal(wide.channelData.values.length, wide.channelData.times.length * 3);
  assert.ok(wide.channelData.analytic, 'morph 通道附带 analytic 描述符');
  assert.equal(wide.channelData.analytic.kind, 'morph');
  assert.equal(wide.channelData.analytic.morphTarget, 'FaceWide');

  const sampler = new AnimationSampler(clip, 0);
  const weightsAt = frame => clip.morphWeightTracks.map(track => sampler.sampleMorphWeight(track, frame / 30, false));
  // 独立标量 TCB Hermite（Cardinal，tension=continuity=bias=0）基函数：
  // frame 15: Face=0.4375, FaceWide=0.625, FaceTall=-0.0625（Σ=1，可出现过冲）
  arrayClose(weightsAt(0), [1, 0, 0], 1e-5, 'morph weights @0');
  arrayClose(weightsAt(15), [0.4375, 0.625, -0.0625], 1e-5, 'morph weights @15');
  arrayClose(weightsAt(30), [0, 1, 0], 1e-5, 'morph weights @30');
  arrayClose(weightsAt(45), [-0.0625, 0.625, 0.4375], 1e-5, 'morph weights @45');
  arrayClose(weightsAt(60), [0, 0, 1], 1e-5, 'morph weights @60');
  // 权重基函数对顶点位置的线性组合在 frame 30 精确还原 FaceWide 形状
  const w30 = weightsAt(30);
  for (let v = 0; v < 4; v++) {
    const point = [face.vertices[v * 4], face.vertices[v * 4 + 1], face.vertices[v * 4 + 2]];
    for (let t = 0; t < 3; t++) {
      const delta = face.morphTargets[t].positions;
      point[0] += w30[t] * delta[v * 3];
      point[1] += w30[t] * delta[v * 3 + 1];
      point[2] += w30[t] * delta[v * 3 + 2];
    }
    assert.ok(Number.isFinite(point[0]));
  }
  arrayClose(Array.from(face.morphTargets[1].positions), [
    0, 0, 0,
    1, 0, 0,
    1, 0, 0,
    0, 0, 0
  ], 1e-6, 'morph delta 与烘焙后的节点世界空间一致（world 为单位矩阵）');
  arrayClose(sampleThreeDSChannel(wide.channelData, 15 / 30, { duration: clip.duration }), [0.625], 1e-5, 'morph analytic helper');

  // 节点 metadata + morph 汇总
  const morphMeta = model.metadata.keyframer.morph;
  assert.equal(morphMeta.nodes.length, 2);
  assert.equal(morphMeta.nodes[0].name, 'Face');
  assert.deepEqual(morphMeta.nodes[0].targets.map(target => target.name), ['Face', 'FaceWide', 'FaceTall']);
  assert.equal(morphMeta.weightTrackCount, 3);
  assert.ok(morphMeta.unresolvedTargets.some(entry => entry.node === 'Broken' && entry.target === 'MissingTarget'));
  assert.ok(model.metadata.warnings.some(text => /MissingTarget/.test(text) && /morphWeight:MissingTarget/.test(text)));
  assert.ok(!model.metadata.limitations.some(text => /morph/i.test(text)), 'morph 不再写入 limitations');

  // 未解析目标：几何不生成、morphWeightTracks 过滤，但 weight 通道保留在 propertyTracks
  const broken = model.meshes.find(mesh => mesh.name === 'Broken');
  assert.equal(broken.morphTargets, undefined);
  assert.ok(!clip.morphWeightTracks.some(track => track.channel === 'MissingTarget'));
  const missingProp = clip.propertyTracks.find(track => track.targetName === 'Broken' && track.property === 'morphWeight:MissingTarget');
  assert.ok(missingProp, '未解析 morph 目标保留为 propertyTracks 通道');
  assert.deepEqual(missingProp.keyframes.map(key => key.value), [[1], [0]]);
  assert.equal(missingProp.channelData.componentCount, 1);
  assert.equal(missingProp.morphTarget, 'MissingTarget');
  assert.equal(sampleThreeDSChannel(missingProp, 0, { duration: clip.duration })[0], 1);

  // 拓扑不匹配（顶点数不同）的目标不生成 morphTarget，记录 warning 原因
  const mismatchTarget = chunk(0x4000, cstr('Wide4'), chunk(0x4100,
    chunk(0x4110, u16(4), f32([0, 0, 0, 2, 0, 0, 2, 1, 0, 0, 1, 0])),
    chunk(0x4120, u16(1), u16(0), u16(1), u16(2), u16(7))
  ));
  const mismatchModel = loader.parse(mainChunk(
    chunk(0x3d3d, triObject('Base'), mismatchTarget),
    chunk(0xb000, kfHeader('MorphMismatch', 10), kfSegment(0, 10), kfNode({
      id: 0,
      name: 'Base',
      children: [kfTrack(0xb026, [{ frame: 0, value: cstr('Wide4') }])]
    }))
  ));
  assert.equal(mismatchModel.meshes.find(mesh => mesh.name === 'Base').morphTargets, undefined);
  assert.ok(mismatchModel.metadata.warnings.some(text => /Wide4/.test(text) && /拓扑.*不一致/.test(text)));
  assert.equal(mismatchModel.animationClips.KF.morphWeightTracks, undefined);
  const retained = mismatchModel.animationClips.KF.propertyTracks.find(track => track.property === 'morphWeight:Wide4');
  assert.ok(retained, '拓扑不匹配时仍有 weight 动画通道');
  assert.equal(retained.keyframes.length, 1);

  // 带节点世界缩放/平移时，morph 增量与烘焙后的网格顶点处于同一空间
  const scaledBase = simpleMorphMesh('M', [[0, 0, 0], [1, 0, 0], [0, 1, 0]], [[0, 1, 2, 7]]);
  const scaledTarget = simpleMorphMesh('MTarget', [[0, 0, 0], [2, 0, 0], [0, 3, 0]], [[0, 1, 2, 7]]);
  const scaledMorph = loader.parse(mainChunk(
    chunk(0x3d3d, scaledBase, scaledTarget),
    chunk(0xb000, kfHeader('MorphWorld', 10), kfSegment(0, 10), kfNode({
      id: 0,
      name: 'M',
      children: [
        kfTrack(0xb020, [posKey(0, [10, 0, 0])]),
        kfTrack(0xb022, [{ frame: 0, value: f32([2, 1, 1]) }]),
        kfTrack(0xb026, [{ frame: 0, value: cstr('MTarget') }], { flags: 0 })
      ]
    }))
  ));
  const scaledMesh = scaledMorph.meshes.find(mesh => mesh.name === 'M');
  arrayClose(Array.from(scaledMesh.morphTargets[0].positions), [
    0, 0, 0,
    2, 0, 0,
    0, 2, 0
  ], 1e-6, 'morph delta 与烘焙顶点同空间（应用节点世界矩阵线性部分）');
  const morphed = Array.from(scaledMesh.vertices);
  const weight = scaledMesh.morphTargets[0].weight;
  for (let i = 0; i < morphed.length; i += 4) {
    morphed[i] += weight * scaledMesh.morphTargets[0].positions[(i / 4) * 3];
    morphed[i + 1] += weight * scaledMesh.morphTargets[0].positions[(i / 4) * 3 + 1];
    morphed[i + 2] += weight * scaledMesh.morphTargets[0].positions[(i / 4) * 3 + 2];
  }
  arrayClose(morphed, [
    10, 0, 0, 1,
    14, 0, 0, 1,
    10, 3, 0, 1
  ], 1e-5, 'weight=1 时重建目标形状 (target * nodeWorld)');

  // morph 增量遵循 unitScale / upAxis 转换
  const convertedMorph = loader.parse(readFixture('morph.3ds'), { unitScale: 2, upAxis: 'Y' });
  const convertedFace = convertedMorph.meshes[0];
  arrayClose(Array.from(convertedFace.morphTargets[1].positions), [
    0, 0, 0,
    2, 0, 0,
    2, 0, 0,
    0, 0, 0
  ], 1e-5, 'morph delta 应用 unitScale=2 与 Y-up');
  arrayClose(Array.from(convertedFace.morphTargets[2].positions).slice(6, 9), [0, 0, -2], 1e-5, 'morph delta +Y → -Z');
  close(convertedFace.morphTargets[1].maxDelta, 2, 1e-5, 'morph maxDelta 随 unitScale 缩放');
  assert.equal(convertedFace.morphTargets[1].weight, 0);
  arrayClose(sampleThreeDSChannel(convertedMorph.animationClips.KF.morphWeightTracks[1].channelData, 15 / 30, { duration: convertedMorph.animationClips.KF.duration }), [0.625], 1e-5, 'converted morph analytic 权重不变');
}

// ===========================================================================
// 11. Editor 0x4600/0x4700 lights & cameras, KF node matching, synthesis
// ===========================================================================
{
  const model = loader.parse(readFixture('lights-cameras.3ds'));
  assert.equal(model.metadata.objectCount, 4);
  assert.equal(model.metadata.cameraCount, 1);
  assert.equal(model.metadata.lightCount, 2);
  assert.equal(model.cameras.length, 1);
  assert.equal(model.lights.length, 2);
  assert.equal(model.nodes.length, 4);
  assert.equal(model.metadata.keyframerPolicy, 'not present; 1 camera(s) and 2 light(s) placed from editor chunks');

  const cam = model.cameras[0];
  assert.equal(cam.name, 'Cam');
  assert.equal(cam.type, 'perspective');
  close(cam.focalLength, 48, 1e-6, 'camera focalLength (mm)');
  close(cam.fieldOfView, 50, 1e-6, 'camera fov = 2400 / lens');
  close(cam.bank, 10, 1e-6, 'camera bank degrees');
  assert.equal(cam.nearPlane, 1);
  assert.equal(cam.farPlane, 1000);
  arrayClose(cam.position, [0, -10, 5], 1e-6, 'camera position');
  arrayClose(cam.target, [0, 0, 0], 1e-6, 'camera target');
  const camMatrix = Array.from(cam.worldTransform.values);
  const distance = Math.hypot(0, 10, -5);
  arrayClose([-camMatrix[8], -camMatrix[9], -camMatrix[10]], [0, 10 / distance, -5 / distance], 1e-5, 'camera local -Z 指向 target');
  // 基向量正交归一
  for (const rowA of [0, 4, 8]) {
    for (const rowB of [0, 4, 8]) {
      const dot = camMatrix[rowA] * camMatrix[rowB] + camMatrix[rowA + 1] * camMatrix[rowB + 1] + camMatrix[rowA + 2] * camMatrix[rowB + 2];
      close(dot, rowA === rowB ? 1 : 0, 1e-5, `camera basis row ${rowA}·${rowB}`);
    }
  }
  // bank=10° 绕视线滚转：right 行 = r0*cos(10°) + u0*sin(10°)
  const forward = [0, 10 / distance, -5 / distance];
  const rawRight = [forward[1], -forward[0], 0];
  const rightLen = Math.hypot(...rawRight);
  const right0 = rawRight.map(value => value / rightLen);
  const up0 = [
    right0[1] * forward[2] - right0[2] * forward[1],
    right0[2] * forward[0] - right0[0] * forward[2],
    right0[0] * forward[1] - right0[1] * forward[0]
  ];
  const rolledRight = [camMatrix[0], camMatrix[1], camMatrix[2]];
  const cos10 = Math.cos(10 * Math.PI / 180);
  const sin10 = Math.sin(10 * Math.PI / 180);
  close(rolledRight[0] * right0[0] + rolledRight[1] * right0[1] + rolledRight[2] * right0[2], cos10, 1e-5, 'camera roll: right·r0 = cos(bank)');
  close(rolledRight[0] * up0[0] + rolledRight[1] * up0[1] + rolledRight[2] * up0[2], sin10, 1e-5, 'camera roll: right·u0 = sin(bank)');

  const omni = model.lights.find(light => light.name === 'Omni');
  assert.ok(omni);
  assert.equal(omni.type, 'point');
  arrayClose(omni.position, [1, 2, 3], 1e-6, 'omni position');
  arrayClose([omni.color.x, omni.color.y, omni.color.z], [0.25, 0.5, 0.75], 1e-6, 'omni color');
  close(omni.intensity, 1.5, 1e-6, 'omni multiplier -> intensity');
  assert.equal(omni.off, true);
  assert.equal(omni.enabled, false);
  assert.equal(omni.attenuation, true);
  close(omni.attenuationValue, 2.5, 1e-6);
  close(omni.innerRange, 5, 1e-6);
  close(omni.outerRange, 30, 1e-6);
  assert.deepEqual(omni.exclude, ['Tri']);
  assert.equal(omni.worldTransform.values[12], 1);
  assert.equal(omni.worldTransform.values[13], 2);
  assert.equal(omni.worldTransform.values[14], 3);

  const spot = model.lights.find(light => light.name === 'Spot');
  assert.ok(spot);
  assert.equal(spot.type, 'spot');
  arrayClose(spot.position, [0, 0, 10], 1e-6, 'spot position');
  arrayClose(spot.target, [0, 0, 0], 1e-6, 'spot target');
  arrayClose([spot.color.x, spot.color.y, spot.color.z], [1, 128 / 255, 0], 1e-6, 'spot color 24-bit');
  close(spot.intensity, 2, 1e-6);
  close(spot.innerConeAngle, 20, 1e-6, 'hotspot');
  close(spot.coneAngle, 40, 1e-6, 'falloff');
  close(spot.hotspot, 20, 1e-6);
  close(spot.falloff, 40, 1e-6);
  close(spot.roll, 15, 1e-6);
  close(spot.aspect, 1.5, 1e-6);
  close(spot.rayBias, 0.01, 1e-6);
  close(spot.shadowBias, 0.02, 1e-6);
  close(spot.shadowFilter, 3, 1e-6);
  assert.equal(spot.shadowMapSize, 512);
  assert.equal(spot.projector, 'proj.png');
  assert.equal(spot.castShadows, true);
  assert.equal(spot.rayShadows, true);
  assert.equal(spot.rectangular, true);
  assert.equal(spot.overshoot, true);
  assert.equal(spot.seeCone, true);
  close(spot.innerRange, 2, 1e-6);
  close(spot.outerRange, 25, 1e-6);
  const spotMatrix = Array.from(spot.worldTransform.values);
  arrayClose([-spotMatrix[8], -spotMatrix[9], -spotMatrix[10]], [0, 0, -1], 1e-5, 'spot 朝向 target');

  // SceneNode 引用（no-KF 文件因存在相机/灯光而生成本地根节点）
  const omniNode = model.nodes.find(node => node.name === 'Omni');
  const spotNode = model.nodes.find(node => node.name === 'Spot');
  const camNode = model.nodes.find(node => node.name === 'Cam');
  assert.equal(omniNode.lightIndex, 0);
  assert.equal(omniNode.type, 'Light');
  assert.equal(spotNode.lightIndex, 1);
  assert.equal(camNode.cameraIndex, 0);
  assert.equal(camNode.type, 'Camera');
  assert.equal(model.nodes.find(node => node.name === 'Tri').meshIndex, 0);
  assert.equal(model.metadata.cameras[0].fovSource, 'editor.lens');
  assert.equal(model.metadata.lights[0].colorSource, 'editor');
  assert.equal(model.metadata.synthesizedCameraNames.length, 0);
}
{
  const model = loader.parse(readFixture('lights-cameras-kf.3ds'));
  const clip = model.animationClips.KF;
  assert.equal(model.cameras.length, 2);
  assert.equal(model.lights.length, 2);
  assert.equal(model.nodes.length, 8, '7 个 KF 节点 + 1 个未匹配编辑器网格 Tri');

  const cam = model.cameras.find(item => item.name === 'Cam');
  assert.equal(cam.source, 'editor+keyframer');
  arrayClose(cam.position, [0, -12, 5], 1e-6, 'KF camera position (staticFrame 0)');
  arrayClose(cam.target, [0, 0, 2], 1e-6, 'KF camera target node');
  close(cam.fieldOfView, 40, 1e-6, 'KF camera FOV track static value');
  close(cam.focalLength, 60, 1e-6, 'KF fov -> focalLength = 2400/40');
  close(cam.bank, 5, 1e-6, 'KF camera roll track static value');
  assert.equal(cam.fovSource, 'keyframer');
  assert.equal(cam.rollSource, 'keyframer');
  assert.equal(cam.targetSource, 'keyframer');
  assert.equal(cam.nearPlane, 1);
  assert.equal(cam.farPlane, 1000);
  const camForward = [-cam.worldTransform.values[8], -cam.worldTransform.values[9], -cam.worldTransform.values[10]];
  const camDelta = [0, 0 - (-12), 2 - 5];
  const camLen = Math.hypot(...camDelta);
  arrayClose(camForward, camDelta.map(value => value / camLen), 1e-5, 'KF camera forward 指向 target node');

  const kfCam = model.cameras.find(item => item.name === 'KfOnlyCam');
  assert.ok(kfCam, '仅存在于 Keyframer 的相机节点应合成 Model.cameras 条目');
  assert.equal(kfCam.source, 'keyframer');
  close(kfCam.fieldOfView, 30, 1e-6);
  arrayClose(kfCam.position, [5, 5, 5], 1e-6);
  arrayClose(kfCam.target, [0, 0, 0], 1e-6);
  assert.deepEqual(model.metadata.synthesizedCameraNames, ['KfOnlyCam']);

  const spot = model.lights.find(item => item.name === 'Spot');
  arrayClose([spot.color.x, spot.color.y, spot.color.z], [0.5, 0.5, 0.5], 1e-6, 'KF spotlight color track static value');
  close(spot.hotspot, 10, 1e-6, 'KF hotspot track');
  close(spot.falloff, 30, 1e-6, 'KF falloff track');
  close(spot.innerConeAngle, 10, 1e-6);
  close(spot.coneAngle, 30, 1e-6);
  arrayClose(spot.target, [0, 0, 0], 1e-6, 'KF spot target node');
  assert.equal(spot.colorSource, 'keyframer');
  assert.equal(spot.hotspotSource, 'keyframer');
  assert.equal(spot.falloffSource, 'keyframer');

  const omni = model.lights.find(item => item.name === 'Omni');
  arrayClose(omni.position, [1, 2, 4], 1e-6, 'KF omni position track');
  assert.equal(omni.type, 'point');
  assert.equal(omni.target, undefined, 'omni 不应绑定 spotlight target 节点');
  arrayClose([omni.color.x, omni.color.y, omni.color.z], [0.1, 0.2, 0.3], 1e-6, 'KF omni color track');
  assert.equal(omni.castShadows, false);

  const camNode = model.nodes.find(node => node.name === 'Cam');
  const camTargetNode = model.nodes.find(node => node.name === 'Cam.Target');
  const spotNode = model.nodes.find(node => node.name === 'Spot');
  const spotTargetNode = model.nodes.find(node => node.name === 'Spot.Target');
  const omniNode = model.nodes.find(node => node.name === 'Omni');
  const kfCamNode = model.nodes.find(node => node.name === 'KfOnlyCam');
  const kfCamTargetNode = model.nodes.find(node => node.name === 'KfOnlyCam.Target');
  assert.equal(camNode.cameraIndex, 0);
  assert.equal(camNode.targetNodeIndex, model.nodes.indexOf(camTargetNode));
  assert.equal(camTargetNode.cameraTargetIndex, 0);
  assert.equal(camTargetNode.sceneRole, 'cameraTarget');
  assert.equal(spotNode.lightIndex, 1);
  assert.equal(spotNode.targetNodeIndex, model.nodes.indexOf(spotTargetNode));
  assert.equal(spotTargetNode.lightTargetIndex, 1);
  assert.equal(omniNode.lightIndex, 0);
  assert.equal(omniNode.targetNodeIndex, undefined);
  assert.equal(kfCamNode.cameraIndex, 1);
  assert.equal(kfCamNode.targetNodeIndex, model.nodes.indexOf(kfCamTargetNode));
  assert.equal(kfCamTargetNode.cameraTargetIndex, 1);

  const metaCam = model.metadata.keyframer.nodes[model.nodes.indexOf(camNode)];
  assert.equal(metaCam.cameraIndex, 0);
  assert.equal(metaCam.targetNodeIndex, model.nodes.indexOf(camTargetNode));
  assert.equal(metaCam.sceneRole, 'camera');
  const metaSpot = model.metadata.keyframer.nodes[model.nodes.indexOf(spotNode)];
  assert.equal(metaSpot.lightIndex, 1);
  assert.equal(model.metadata.keyframer.nodes[model.nodes.indexOf(spotTargetNode)].lightTargetIndex, 1);
  assert.equal(model.metadata.synthesizedCameraNames.includes('KfOnlyCam'), true);

  // 非 TRS 属性轨道（FOV/roll/color/hotspot/falloff）与精确采样
  const fovTrack = clip.propertyTracks.find(track => track.targetName === 'Cam' && track.property === 'fov');
  assert.ok(fovTrack, '相机 FOV 轨道应写入 propertyTracks');
  assert.deepEqual(fovTrack.keyframes.map(key => key.value), [[40], [60]]);
  assert.equal(fovTrack.unit, 'degrees');
  assert.ok(fovTrack.channelData && fovTrack.analytic === fovTrack.channelData.analytic);
  arrayClose(sampleThreeDSChannel(fovTrack, 15 / 30, { duration: clip.duration }), [50], 1e-5, 'fov helper frame15');
  arrayClose(sampleThreeDSChannel(fovTrack, 7.5 / 30, { duration: clip.duration }), [45], 1e-5, 'fov helper frame7.5 (TCB Hermite smoothstep)');
  const rollTrack = clip.propertyTracks.find(track => track.targetName === 'Cam' && track.property === 'roll');
  arrayClose(sampleThreeDSChannel(rollTrack, 15 / 30, { duration: clip.duration }), [10], 1e-5, 'roll helper frame15');
  const spotColorTrack = clip.propertyTracks.find(track => track.targetName === 'Spot' && track.property === 'color');
  assert.ok(spotColorTrack);
  assert.equal(spotColorTrack.keyframes.length, 2);
  assert.deepEqual(spotColorTrack.keyframes.map(key => key.value), [[0.5, 0.5, 0.5], [1, 1, 1]]);
  arrayClose(spotColorTrack.keyframes[1].value, [1, 1, 1], 1e-6);
  arrayClose(sampleThreeDSChannel(spotColorTrack, 15 / 30, { duration: clip.duration }), [0.75, 0.75, 0.75], 1e-5, 'spot color helper frame15');
  const hotTrack = clip.propertyTracks.find(track => track.targetName === 'Spot' && track.property === 'hotspot');
  const fallTrack = clip.propertyTracks.find(track => track.targetName === 'Spot' && track.property === 'falloff');
  assert.deepEqual(hotTrack.keyframes.map(key => key.value), [[10], [20]]);
  assert.deepEqual(fallTrack.keyframes.map(key => key.value), [[30], [50]]);
  assert.equal(hotTrack.targetId, String(spotNode.kfNodeId));
  assert.equal(clip.nodeTracks.filter(track => track.nodeIndex === model.nodes.indexOf(omniNode)).length, 1);
}
{
  // 相机/灯光也遵循 unitScale / upAxis 转换
  const converted = loader.parse(readFixture('lights-cameras-kf.3ds'), { unitScale: 2, upAxis: 'Y' });
  const cam = converted.cameras.find(item => item.name === 'Cam');
  arrayClose(cam.position, [0, 10, 24], 1e-4, 'converted camera position (x,z,-y)*2');
  arrayClose(cam.target, [0, 4, 0], 1e-4, 'converted camera target');
  close(cam.nearPlane, 2, 1e-5, 'converted camera near range ×2');
  close(cam.farPlane, 2000, 1e-5, 'converted camera far range ×2');
  close(cam.fieldOfView, 40, 1e-6, 'converted camera FOV unchanged');
  close(cam.bank, 5, 1e-6, 'converted camera bank unchanged');
  const spot = converted.lights.find(item => item.name === 'Spot');
  arrayClose(spot.position, [0, 20, 0], 1e-4, 'converted spot position');
  arrayClose(spot.target, [0, 0, 0], 1e-4, 'converted spot target');
  close(spot.innerRange, 4, 1e-5, 'converted light innerRange ×2');
  close(spot.outerRange, 50, 1e-5, 'converted light outerRange ×2');
  arrayClose([spot.color.x, spot.color.y, spot.color.z], [0.5, 0.5, 0.5], 1e-6, 'converted light color unchanged');
  const convertedSpotMatrix = spot.worldTransform.values;
  const spotForward = [-convertedSpotMatrix[8], -convertedSpotMatrix[9], -convertedSpotMatrix[10]];
  arrayClose(spotForward, [0, -1, 0], 1e-5, 'converted spot forward points from (0,20,0) to origin');
  const convertedSpotNode = converted.nodes.find(node => node.name === 'Spot');
  arrayClose([convertedSpotNode.worldTransform[12], convertedSpotNode.worldTransform[13], convertedSpotNode.worldTransform[14]], [0, 20, 0], 1e-5, 'converted KF spot node translation');
  assert.equal(converted.nodes.find(node => node.name === 'Cam').cameraIndex, 0);
  assert.equal(converted.metadata.keyframer.nodes[converted.nodes.indexOf(converted.nodes.find(node => node.name === 'Cam'))].cameraIndex, 0);
}

// ===========================================================================
// 12. Material masks (A33E..A34C), SXP procedural data (A320..A338),
//     BoxMap (0x4190), mesh mapping info (0x4170), ACUBIC / flags
// ===========================================================================
{
  const brickBytes = Uint8Array.of(1, 2, 3);
  const maskBytes = Uint8Array.of(4, 5, 6);
  const secondMaskBytes = Uint8Array.of(7);
  const model = loader.parse(readFixture('materials-advanced.3ds'), {
    resources: { 'brick.png': brickBytes, 'mask.png': maskBytes, 'second-mask.png': secondMaskBytes }
  });
  const mesh = model.meshes[0];
  assert.equal(model.metadata.unknownChunkCount, 0, '所有 3DS 已知块都不再记为 unknown');
  assert.ok(!model.metadata.unknownChunkIds.includes('0x4190'));

  // 0x4190 box map（位于 0x4120 面块内）
  assert.deepEqual(mesh.boxMap, {
    front: 'FrontMat', back: 'BackMat', left: 'LeftMat', right: 'RightMat', top: 'TopMat', bottom: 'BottomMat',
    materials: ['FrontMat', 'BackMat', 'LeftMat', 'RightMat', 'TopMat', 'BottomMat']
  });
  assert.equal(mesh.boxMap, model.metadata.boxMaps.Mapped);
  // 0x4170 mesh texture info
  const mapping = mesh.textureMapping;
  assert.equal(mapping, model.metadata.meshMappings.Mapped);
  assert.equal(mapping.mapType, 1);
  assert.equal(mapping.mapTypeName, 'cylindrical');
  arrayClose(mapping.tiling, [2, 3], 1e-6);
  arrayClose(mapping.position, [1, 2, 3], 1e-6);
  close(mapping.scale, 0.5, 1e-6);
  arrayClose(mapping.matrix, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 4, 5, 6, 1], 1e-6);
  arrayClose(mapping.planarSize, [4, 5], 1e-6);
  close(mapping.cylinderHeight, 8, 1e-6);
  // 0x4111 / 0x4181 / 0x4182
  arrayClose(Array.from(mesh.vertexFlags), [1, 2, 3, 4], 0, 'vertex flags');
  assert.deepEqual(model.metadata.meshVertexFlags.Mapped, [1, 2, 3, 4]);
  assert.equal(mesh.externalProcess.name, 'PROCNAME');
  bytesEqual(mesh.externalProcess.data, Uint8Array.of(9, 8, 7), '0x4182 external process data');

  const rich = model.materials.Rich;
  const dm = rich.diffuseMap;
  assert.equal(dm.file, 'brick.png');
  close(dm.strength, 80, 1e-6);
  close(dm.blur, 0.1, 1e-6);
  assert.deepEqual(dm.options.uvTransform, {
    scale: [2, 3], offset: [0.25, 0.5], rotation: 0.75, wrapModeU: 'repeat', wrapModeV: 'repeat'
  });
  assert.deepEqual(dm.tintColors, {
    col1: [10 / 255, 20 / 255, 30 / 255],
    col2: [200 / 255, 210 / 255, 220 / 255],
    r: [1, 0, 0], g: [0, 1, 0], b: [0, 0, 1]
  });
  // 0x4170 网格映射信息附加到使用该网格的材质贴图 options（UV 变换保持贴图自身参数）
  assert.equal(rich.textureMapping, mesh.textureMapping);
  assert.equal(dm.options.mappingType, 'cylindrical');
  assert.equal(dm.options.mappingTypeId, 1);
  assert.deepEqual(dm.options.mappingTiling, [2, 3]);
  assert.equal(dm.options.mappingScale, 0.5);
  assert.deepEqual(dm.options.mappingPosition, [1, 2, 3]);
  assert.equal(rich.bumpMap.options.mappingType, 'cylindrical');
  assert.equal(dm.options.uvTransform.wrapModeU, 'repeat', '网格映射类型不覆盖贴图自身 wrap/UV transform');

  // 8 个 mask 通道全部解析并挂到对应 TextureMap
  assert.deepEqual(Object.keys(rich.masks).sort(), [
    'alphaMap', 'bumpMap', 'diffuseMap', 'diffuseMap2', 'emissiveMap', 'reflectionMap', 'specularExponentMap', 'specularMap'
  ].sort());
  for (const slot of Object.keys(rich.masks)) {
    assert.equal(rich[slot].mask, rich.masks[slot], `${slot}.mask 引用`);
    assert.equal(rich[slot].options.mask.enabled, true, `${slot}.options.mask.enabled`);
    assert.equal(rich[slot].maskEnabled, true);
  }
  // A33E 主纹理 mask：强度(float%)、透明度、反相、alpha 通道、clamp、decal、scale/offset/rotation/blur
  assert.equal(dm.mask.file, 'mask.png');
  assert.equal(dm.mask.textureType, 'mask:diffuse');
  close(dm.mask.strength, 50, 1e-6);
  assert.equal(dm.mask.wrapModeU, 'clamp');
  assert.equal(dm.options.mask.enabled, true);
  close(dm.options.mask.strength, 50, 1e-6);
  close(dm.options.mask.opacity, 0.5, 1e-6);
  close(dm.options.mask.weight, 0.5, 1e-6);
  assert.equal(dm.options.mask.invert, true);
  assert.equal(dm.options.mask.negate, true);
  assert.equal(dm.options.mask.useAlpha, true);
  assert.equal(dm.options.mask.alphaSource, true);
  assert.equal(dm.options.mask.ignoreAlpha, false);
  assert.equal(dm.options.mask.decal, true);
  assert.equal(dm.options.mask.clamp, true);
  close(dm.options.mask.blur, 0.05, 1e-6);
  arrayClose(dm.options.mask.scaling, [0.5, 0.25], 1e-6);
  arrayClose(dm.options.mask.translation, [0.125, 0.25], 1e-6);
  close(dm.options.mask.rotation[0], 0.2, 1e-6);
  close(dm.maskStrength, 50, 1e-6);
  close(dm.maskOpacity, 0.5, 1e-6);
  assert.equal(dm.maskInvert, true);
  assert.equal(dm.maskUseAlpha, true);
  assert.equal(dm.maskIgnoreAlpha, false);
  assert.equal(dm.options.maskEnabled, true);
  close(dm.options.maskStrength, 50, 1e-6);
  assert.equal(dm.options.maskInvert, true);
  assert.equal(dm.options.maskUseAlpha, true);
  assert.equal(dm.options.maskIgnoreAlpha, false);
  // A340 第二纹理 mask：rgbTint 与 tint 色
  const dm2 = rich.diffuseMap2;
  assert.equal(dm2.mask.file, 'second-mask.png');
  close(dm2.options.mask.strength, 60, 1e-6);
  assert.equal(dm2.options.mask.rgbTint, true);
  assert.equal(dm2.options.mask.ignoreAlpha, false);
  assert.deepEqual(dm2.options.mask.tintColors, {
    r: [9 / 255, 8 / 255, 7 / 255],
    g: [6 / 255, 5 / 255, 4 / 255],
    b: [3 / 255, 2 / 255, 1 / 255]
  });
  // 其余 mask 强度与 tint
  close(rich.specularMap.options.mask.strength, 25, 1e-6);
  close(rich.bumpMap.options.mask.strength, 40, 1e-6);
  assert.equal(rich.bumpMap.options.mask.tint, true);
  close(rich.alphaMap.options.mask.strength, 70, 1e-6);
  close(rich.specularExponentMap.options.mask.strength, 55, 1e-6);
  close(rich.emissiveMap.options.mask.strength, 65, 1e-6);
  close(rich.reflectionMap.options.mask.strength, 75, 1e-6);

  // SXP 程序纹理：材料级 + 贴图块内嵌两处都解析并保留原始 bytes/参数预览
  assert.equal(rich.sxp.length, 4);
  const sxpMain = rich.sxp.find(item => item.hexId === '0xA320' && item.byteLength === 22);
  assert.ok(sxpMain);
  assert.equal(sxpMain.targetSlot, 'diffuseMap');
  assert.equal(sxpMain.role, 'map');
  assert.equal(sxpMain.pluginDefined, true);
  assert.equal(Buffer.from(sxpMain.bytes.subarray(0, 10)).toString('latin1'), 'SXP-MARBLE');
  close(sxpMain.bytes.buffer ? new DataView(sxpMain.bytes.buffer, sxpMain.bytes.byteOffset, sxpMain.bytes.byteLength).getFloat32(10, true) : NaN, 0.25, 1e-6, 'SXP param float[0]');
  close(new DataView(sxpMain.bytes.buffer, sxpMain.bytes.byteOffset, sxpMain.bytes.byteLength).getFloat32(14, true), 0.5, 1e-6, 'SXP param float[1]');
  close(new DataView(sxpMain.bytes.buffer, sxpMain.bytes.byteOffset, sxpMain.bytes.byteLength).getFloat32(18, true), 1.5, 1e-6, 'SXP param float[2]');
  assert.equal(dm.procedural, true);
  const nestedSxp = dm.sxpBlocks.find(item => item.byteLength === 15);
  assert.ok(nestedSxp, '0xA200 内嵌的 0xA320 被解析');
  assert.equal(Buffer.from(nestedSxp.bytes.subarray(0, 6)).toString('latin1'), 'NESTED');
  const bumpSxp = rich.bumpMap.sxp;
  assert.equal(bumpSxp.hexId, '0xA324');
  assert.equal(bumpSxp.byteLength, 16);
  arrayClose(bumpSxp.preview.floats, [1, 2, 3, 4], 1e-6, 'SXP float preview');
  assert.deepEqual(Array.from(bumpSxp.preview.dwords), [0x3f800000, 0x40000000, 0x40400000, 0x40800000]);
  const reflMaskSxp = rich.reflectionMap.mask.sxp;
  assert.equal(reflMaskSxp.hexId, '0xA338');
  assert.equal(reflMaskSxp.role, 'mask');
  assert.deepEqual(reflMaskSxp.preview.dwords, [0x04030201]);
  bytesEqual(reflMaskSxp.bytes, Uint8Array.of(1, 2, 3, 4), 'SXP bytes 原样保留');

  // ACUBIC / A08A / A252
  assert.deepEqual(rich.autoReflection, {
    enabled: true, antiAlias: 2, flags: 5, size: 256, frameStep: 3, firstFrameOnly: true, flatMirror: false
  });
  assert.equal(rich.inTranc, true);
  close(rich.bumpPercent, 35, 1e-6);

  // BoxMap 面材质回填到材质（含所有 6 面）
  for (const sideName of ['FrontMat', 'BackMat', 'LeftMat', 'RightMat', 'TopMat', 'BottomMat']) {
    const material = model.materials[sideName];
    assert.equal(material.boxMap.enabled, true, `${sideName}.boxMap`);
    assert.equal(material.boxMap.mappingType, 'box');
    assert.equal(material.boxMap.options.mappingType, 'box');
    assert.deepEqual(material.boxMap.options.sideNames, ['front', 'back', 'left', 'right', 'top', 'bottom']);
    assert.deepEqual(material.boxMap.meshes, ['Mapped']);
    assert.equal(material.boxMap.sides.length, 6);
  }
  assert.deepEqual(model.metadata.materialFeatures.boxMappedMaterials.slice().sort(), [
    'BackMat', 'BottomMat', 'FrontMat', 'LeftMat', 'RightMat', 'TopMat'
  ]);
  assert.equal(model.metadata.materialFeatures.masks, 8);
  assert.equal(model.metadata.materialFeatures.sxpBlocks, 4);
  assert.equal(model.metadata.materialFeatures.autoCubicReflection, 1);

  // mask 贴图也进入资源解析：resources 命中并写入 externalContent
  bytesEqual(rich.diffuseMap.externalContent, brickBytes, 'diffuse brick bytes');
  bytesEqual(rich.diffuseMap.mask.externalContent, maskBytes, 'mask bytes');
  bytesEqual(rich.diffuseMap2.mask.externalContent, secondMaskBytes, 'second mask bytes');
  const maskSummary = model.metadata.textures.find(item => item.normalizedFile === 'mask.png');
  assert.equal(maskSummary.status, 'loaded');
  assert.deepEqual(maskSummary.usages, ['Rich.mask:diffuse']);
  assert.equal(model.metadata.textures.some(item => item.file === ''), false, '纯 SXP 程序贴图不应作为外部文件加载');

  // 仅含 SXP 程序数据而没有普通贴图块：合成 procedural TextureMap 并保留参数
  const sxpOnly = loader.parse(mainChunk(chunk(0x3d3d, chunk(
    0xafff,
    chunk(0xa000, cstr('OnlySxp')),
    chunk(0xa320, Buffer.from('MARBLE\0SXP', 'latin1'))
  ))));
  const only = sxpOnly.materials.OnlySxp;
  assert.equal(only.diffuseMap.procedural, true);
  assert.equal(only.diffuseMap.file, '');
  assert.equal(only.proceduralTextures.length, 1);
  bytesEqual(only.diffuseMap.sxp.bytes, Buffer.from('MARBLE\0SXP', 'latin1'), 'SXP-only bytes');
  assert.equal(sxpOnly.metadata.materialFeatures.proceduralMaps, 1);
  assert.equal(sxpOnly.metadata.textureCount, 0);
}

// ===========================================================================
// 13. Track flags (repeat / lock / unlink) and exact analytic channel sampling
// ===========================================================================
{
  const flags = decodeKfTrackFlags(0x0001 | 0x0008 | 0x0400);
  assert.equal(flags.flags, 0x0409);
  assert.equal(flags.repeat, true);
  assert.equal(flags.smooth, false);
  assert.equal(flags.loopMode, 1);
  assert.equal(flags.loopModeName, 'repeat-smooth');
  assert.deepEqual(flags.lock, [true, false, false]);
  assert.deepEqual(flags.unlink, [false, false, true]);
  assert.deepEqual(flags.lockedAxes, ['x']);
  assert.deepEqual(flags.unlinkedAxes, ['z']);
  const smoothRepeat = decodeKfTrackFlags(0x0002);
  assert.equal(smoothRepeat.repeat, true);
  assert.equal(smoothRepeat.smooth, true);
  assert.equal(smoothRepeat.loopModeName, 'repeat');
  const loopFlags = decodeKfTrackFlags(0x0003);
  assert.equal(loopFlags.repeat, true);
  assert.equal(loopFlags.loopModeName, 'loop');
  const single = decodeKfTrackFlags(0);
  assert.equal(single.repeat, false);
  assert.equal(single.smooth, false);
  assert.equal(single.loopModeName, 'single');
}
{
  const model = loader.parse(readFixture('flags-repeat.3ds'));
  const clip = model.animationClips.KF;
  assert.equal(clip.duration, 1);
  assert.equal(model.metadata.keyframer.staticFrame, 5);
  const sampler = new AnimationSampler(clip, 0);
  const idx = name => model.nodes.findIndex(node => node.name === name);
  const repeatIdx = idx('Repeat');
  const repeatTrack = clip.nodeTracks.find(track => track.nodeIndex === repeatIdx);
  assert.equal(repeatTrack.translation.interpolation, 'LINEAR');
  assert.ok(repeatTrack.translation.times.length > 100, 'repeat 轨道按 clip 长度加密重采样');
  close(repeatTrack.translation.times[repeatTrack.translation.times.length - 1], 1, 1e-6, 'repeat 通道覆盖到 clip 末尾');
  assert.ok(repeatTrack.translation.analytic, '重采样通道附带 analytic 描述符');
  assert.equal(repeatTrack.translation.analytic.repeat, true);
  assert.equal(repeatTrack.translation.analytic.keys.length, 2);
  assert.equal(repeatTrack.translation.keyframerFlags.repeat, true);
  assert.deepEqual(repeatTrack.translation.keyframerFlags.lockedAxes, ['x']);
  assert.deepEqual(repeatTrack.translation.keyframerFlags.unlinkedAxes, ['z']);

  const samplePos = frame => Array.from(new AnimationSampler(clip, 0).sampleNode(repeatIdx, frame / 30, false).values).slice(12, 15);
  // lock X 保持 staticFrame(=5) 的值 6；unlink Z 保持首 key/rest 值 0；Y 在 10 帧周期内 0→20 循环
  for (const [frame, expectedY] of [[0, 0], [5, 10], [10, 20], [15, 10], [25, 10], [30, 0]]) {
    arrayClose(samplePos(frame), [6, expectedY, 0], 2e-3, `Repeat sample frame ${frame}`);
    arrayClose(sampleThreeDSChannel(repeatTrack.translation, frame / 30, { duration: clip.duration }), [6, expectedY, 0], 1e-5, `Repeat analytic frame ${frame}`);
  }
  // frame 12.5 回绕到周期内 2.5；2-key TCB 两端切线均为差值时退化为线性：20 * (2.5/10) = 5
  arrayClose(sampleThreeDSChannel(repeatTrack.translation, 12.5 / 30, { duration: clip.duration }), [6, 5, 0], 1e-5, 'analytic exact repeat wrap frame 12.5');
  arrayClose(samplePos(12.5), [6, 5, 0], 5e-2, 'core sampler repeat wrap frame 12.5');
  // 循环回绕（loop=true，按 clip duration 秒）
  arrayClose(sampleThreeDSChannel(repeatTrack.translation, 1.5, { loop: true, duration: clip.duration }), [6, 10, 0], 1e-5, 'analytic loop wrap 1.5s → frame 15');

  // scale：unlink Y 保持 1，X/Z 动画在末 key 后钳制
  const sampleScale = frame => {
    const values = new AnimationSampler(clip, 0).sampleNode(repeatIdx, frame / 30, false).values;
    return [values[0], values[5], values[10]];
  };
  arrayClose(sampleScale(0), [1, 1, 1], 1e-5, 'scale start');
  arrayClose(sampleScale(5), [1.5, 1, 4.5], 1e-4, 'scale mid');
  arrayClose(sampleScale(10), [2, 1, 8], 1e-4, 'scale end');
  arrayClose(sampleScale(25), [2, 1, 8], 1e-4, 'scale clamp after last key');
  const scaleTrack = clip.nodeTracks.find(track => track.nodeIndex === repeatIdx).scale;
  arrayClose(sampleThreeDSChannel(scaleTrack, 5 / 30, { duration: clip.duration }), [1.5, 1, 4.5], 1e-5, 'scale analytic unlink Y');

  // metadata 中 flags 准确输出
  const repeatMeta = model.metadata.keyframer.nodes[repeatIdx];
  assert.equal(repeatMeta.tracks.pos.repeat, true);
  assert.equal(repeatMeta.tracks.pos.smooth, false);
  assert.deepEqual(repeatMeta.tracks.pos.lock, [true, false, false]);
  assert.deepEqual(repeatMeta.tracks.pos.unlink, [false, false, true]);
  assert.deepEqual(repeatMeta.tracks.pos.lockedAxes, ['x']);
  assert.deepEqual(repeatMeta.tracks.pos.unlinkedAxes, ['z']);
  assert.deepEqual(repeatMeta.tracks.scl.unlink, [false, true, false]);
  assert.match(repeatMeta.tracks.pos.interpolation, /repeat/);
  assert.equal(repeatMeta.staticPose.translation[0], 6, 'static pose 应用 lock 保持');

  // Repeat(0x2) 与 Loop(0x3) 低两位任一置位都按各自周期重复
  for (const [name, expected] of [['RepeatSmooth', [5, 0, 0]], ['RepeatOnly', [0, 2.5, 0]]]) {
    const index = idx(name);
    const track = clip.nodeTracks.find(item => item.nodeIndex === index).translation;
    assert.equal(track.analytic.repeat, true, `${name} 低两位任一置位即重复`);
    for (const frame of [15, 25]) {
      const values = new AnimationSampler(clip, 0).sampleNode(index, frame / 30, false).values;
      arrayClose([values[12], values[13], values[14]], expected, 2e-3, `${name} frame ${frame}`);
      arrayClose(sampleThreeDSChannel(track, frame / 30, { duration: clip.duration }), expected, 1e-5, `${name} analytic frame ${frame}`);
    }
  }

  // 仅存在于 Keyframer 的灯光节点（B005）合成 Model.lights，并导出 color/hotspot/falloff 属性轨道
  const spotLight = model.lights.find(light => light.name === 'ColorSpot');
  assert.ok(spotLight, 'KF-only light node 合成 Model.lights');
  assert.equal(spotLight.source, 'keyframer');
  assert.deepEqual(model.metadata.synthesizedLightNames, ['ColorSpot']);
  arrayClose([spotLight.color.x, spotLight.color.y, spotLight.color.z], [0.5, 0.5, 0], 1e-3, 'synthesized light static color @frame5');
  close(spotLight.hotspot, 20, 1e-4, 'locked hotspot at staticFrame 5');
  close(spotLight.falloff, 30, 1e-4, 'eased falloff at frame 5');
  assert.equal(model.nodes[idx('ColorSpot')].lightIndex, 0);
  const colorTrack = clip.propertyTracks.find(track => track.targetName === 'ColorSpot' && track.property === 'color');
  const hotTrack = clip.propertyTracks.find(track => track.targetName === 'ColorSpot' && track.property === 'hotspot');
  const fallTrack = clip.propertyTracks.find(track => track.targetName === 'ColorSpot' && track.property === 'falloff');
  assert.ok(colorTrack.channelData && colorTrack.analytic && colorTrack.analytic.repeat === true);
  assert.equal(hotTrack.keyframes.length, 2);
  assert.deepEqual(hotTrack.keyframes.map(key => key.value), [[20], [20]], 'lock 标量轨道所有 key 保持 staticFrame 值');
  assert.deepEqual(hotTrack.channelData.keyframerFlags.lockedAxes, ['x']);
  arrayClose(sampleThreeDSChannel(hotTrack, 5 / 30, { duration: clip.duration }), [20], 1e-6, 'locked hotspot analytic');
  arrayClose(sampleThreeDSChannel(colorTrack, 5 / 30, { duration: clip.duration }), [0.5, 0.5, 0], 1e-4, 'color analytic frame5');
  arrayClose(sampleThreeDSChannel(colorTrack, 15 / 30, { duration: clip.duration }), [0.5, 0.5, 0], 1e-4, 'color analytic frame15 repeats');
  arrayClose(sampleThreeDSChannel(fallTrack, 5 / 30, { duration: clip.duration }), [30], 1e-5, 'eased falloff analytic frame5');
  assert.equal(sampleThreeDSChannel({}, 0), undefined, '没有 analytic 时 helper 返回 undefined');
}
{
  // 三轴全部 lock / unlink 的旋转轨道：lock 保持 staticFrame 旋转，unlink 保持首 key 旋转
  const rotModel = loader.parse(mainChunk(
    chunk(0x3d3d, triObject('SpinHold'), triObject('SpinUnlink')),
    chunk(
      0xb000,
      kfHeader('RotFlags', 10),
      kfSegment(0, 10),
      chunk(0xb009, u32(5)),
      kfNode({
        id: 0,
        name: 'SpinHold',
        children: [kfTrack(0xb021, [
          { frame: 0, value: f32([0, 0, 0, 1]) },
          { frame: 10, value: f32([Math.PI / 2, 0, 0, 1]) }
        ], { flags: 0x0038 })]
      }),
      kfNode({
        id: 1,
        name: 'SpinUnlink',
        children: [kfTrack(0xb021, [
          { frame: 0, value: f32([0, 0, 0, 1]) },
          { frame: 10, value: f32([Math.PI / 2, 0, 0, 1]) }
        ], { flags: 0x0700 })]
      })
    )
  ));
  const rotClip = rotModel.animationClips.KF;
  const holdIdx = rotModel.nodes.findIndex(node => node.name === 'SpinHold');
  const unlinkIdx = rotModel.nodes.findIndex(node => node.name === 'SpinUnlink');
  const holdTrack = rotClip.nodeTracks.find(track => track.nodeIndex === holdIdx).rotation;
  const unlinkTrack = rotClip.nodeTracks.find(track => track.nodeIndex === unlinkIdx).rotation;
  const half = -Math.sin(Math.PI / 8);
  const halfW = Math.cos(Math.PI / 8);
  assert.equal(holdTrack.analytic.holdRotation, true);
  assert.equal(unlinkTrack.analytic.holdRotation, true);
  assert.deepEqual(rotModel.metadata.keyframer.nodes[holdIdx].tracks.rot.lock, [true, true, true]);
  assert.deepEqual(rotModel.metadata.keyframer.nodes[unlinkIdx].tracks.rot.unlink, [true, true, true]);
  for (const frame of [0, 5, 10]) {
    const holdValues = new AnimationSampler(rotClip, 0).sampleNode(holdIdx, frame / 30, false).values;
    const unlinkValues = new AnimationSampler(rotClip, 0).sampleNode(unlinkIdx, frame / 30, false).values;
    // 只有旋转时矩阵前 3×3 为单位四元数对应的旋转；从矩阵反推四元数符号困难，改为直接验证 helper 与采样矩阵作用一致
    const holdQuat = sampleThreeDSChannel(holdTrack, frame / 30, { duration: rotClip.duration });
    const unlinkQuat = sampleThreeDSChannel(unlinkTrack, frame / 30, { duration: rotClip.duration });
    arrayClose(holdQuat, [0, 0, half, halfW], 1e-6, `locked rotation held at staticFrame quat frame ${frame}`);
    arrayClose(unlinkQuat, [0, 0, 0, 1], 1e-6, `unlinked rotation held at first-key identity frame ${frame}`);
    const holdMat = quatRow(holdQuat[0], holdQuat[1], holdQuat[2], holdQuat[3]);
    for (const c of [0, 1, 2, 4, 5, 6, 8, 9, 10]) close(holdValues[c], holdMat[c], 1e-5, `locked rotation matrix[${c}]`);
    const unlinkMat = quatRow(unlinkQuat[0], unlinkQuat[1], unlinkQuat[2], unlinkQuat[3]);
    for (const c of [0, 1, 2, 4, 5, 6, 8, 9, 10]) close(unlinkValues[c], unlinkMat[c], 1e-5, `unlinked rotation matrix[${c}]`);
  }
}
{
  // TCB / ease / squad 解析精度与 core AnimationSampler 对照
  const model = loader.parse(readFixture('keyframer-tcb.3ds'));
  const clip = model.animationClips.KF;
  const idx = name => model.nodes.findIndex(node => node.name === name);
  const sampler = new AnimationSampler(clip, 0);
  const tcbTrack = clip.nodeTracks.find(track => track.nodeIndex === idx('TCB')).translation;
  assert.equal(tcbTrack.interpolation, 'CUBICSPLINE');
  assert.ok(tcbTrack.analytic, 'CUBICSPLINE 通道同样附带 analytic 描述符');
  arrayClose(sampleThreeDSChannel(tcbTrack, 15 / 30, { duration: clip.duration }), [5.6640625, 0, 0], 1e-5, 'TCB analytic frame15');
  close(sampler.sampleNode(idx('TCB'), 15 / 30, false).values[12], 5.6640625, 1e-3, 'TCB core sample frame15');

  // lib3ds ease 闭式：a=easeFrom=0.5, b=easeTo=0.5，Hermite 两端切线为等值差
  const easeIdx = idx('Ease');
  const easeTrack = clip.nodeTracks.find(track => track.nodeIndex === easeIdx).translation;
  const easeExpected = frame => {
    const u = frame / 30;
    const a = 0.5, b = 0.5;
    const k = 1 / (2 - a - b);
    let e;
    if (u < a) e = (k / a) * u * u;
    else if (u > 1 - b) e = 1 - (k / b) * (1 - u) * (1 - u);
    else e = (2 * u - a) * k;
    const u2 = e * e, u3 = u2 * e;
    const h10 = u3 - 2 * u2 + e;
    const h01 = -2 * u3 + 3 * u2;
    const h11 = u3 - u2;
    return 30 * (h10 + h01 + h11);
  };
  for (const frame of [3, 7.5, 12.25, 15, 21.7, 26]) {
    const expected = easeExpected(frame);
    close(sampleThreeDSChannel(easeTrack, frame / 30, { duration: clip.duration })[0], expected, 1e-5, `ease analytic frame ${frame}`);
    close(sampler.sampleNode(easeIdx, frame / 30, false).values[12], expected, 1e-2, `ease resampled core frame ${frame}`);
  }
  // loop 回绕：clip duration=2s，2.25s 回绕到 0.25s（frame 7.5）
  close(sampleThreeDSChannel(easeTrack, 2.25, { loop: true, duration: clip.duration })[0], easeExpected(7.5), 1e-5, 'ease analytic loop wrap');

  // squad 旋转：helper 精确球面 squad 与加密 LINEAR 通道误差在小容差内
  const spinIdx = idx('Spin');
  const spinTrack = clip.nodeTracks.find(track => track.nodeIndex === spinIdx).rotation;
  assert.equal(spinTrack.interpolation, 'LINEAR');
  assert.ok(spinTrack.analytic);
  assert.equal(spinTrack.analytic.usesSquad, true);
  assert.equal(spinTrack.analytic.keys.length, 3);
  for (const frame of [5, 17.5, 25]) {
    const core = new AnimationSampler(clip, 0).sampleNode(spinIdx, frame / 30, false).values;
    const q = sampleThreeDSChannel(spinTrack, frame / 30, { duration: clip.duration });
    const qm = quatRow(q[0], q[1], q[2], q[3]);
    for (const component of [0, 1, 2, 4, 5, 6, 8, 9, 10]) {
      close(core[component], qm[component], 2e-2, `squad core vs analytic frame ${frame}[${component}]`);
    }
  }
  arrayClose(sampleThreeDSChannel(spinTrack, 30 / 30, { duration: clip.duration }), [0, 0, -Math.SQRT1_2, Math.SQRT1_2], 1e-4, 'squad analytic frame30 (relative angle 0 keeps cumulative -90° about Z)');
}

// ===========================================================================
// 14. fps / unitScale / upAxis / axisConversion options and singular 0x4160 recovery
// ===========================================================================
{
  const baseFixture = readFixture('keyframer.3ds');
  const base = loader.parse(baseFixture);
  const baseHeroIndex = base.nodes.findIndex(node => node.name === 'Hero');
  const baseSampler = new AnimationSampler(base.animationClips.KF, 0);

  // fps 选项：默认 30，可覆盖为 60 / 24；帧数据不变，仅时间换算变化
  const fps60 = loader.parse(baseFixture, { fps: 60 });
  assert.equal(fps60.metadata.fps, 60);
  assert.equal(fps60.metadata.fpsSource, 'options.fps override (60 fps; 3DS KFHDR does not store a frame rate)');
  assert.equal(fps60.metadata.keyframer.fps, 60);
  assert.match(fps60.metadata.keyframer.fpsSource, /options\.fps/);
  assert.equal(fps60.animationClips.KF.duration, 0.5);
  assert.equal(fps60.metadata.keyframer.animation.duration, 0.5);
  const heroIdx60 = fps60.nodes.findIndex(node => node.name === 'Hero');
  const heroTrack60 = fps60.animationClips.KF.nodeTracks.find(track => track.nodeIndex === heroIdx60);
  arrayClose(Array.from(heroTrack60.translation.times), [0, 0.5], 1e-6, 'fps60 times');
  assert.equal(fps60.metadata.keyframer.nodes[heroIdx60].tracks.pos.keys[1].time, 0.5);
  const fps60Sampler = new AnimationSampler(fps60.animationClips.KF, 0);
  for (const frame of [0, 7.5, 15, 30]) {
    const m30 = baseSampler.sampleNode(baseHeroIndex, frame / 30, false).values;
    const m60 = fps60Sampler.sampleNode(heroIdx60, frame / 60, false).values;
    for (let i = 0; i < 16; i++) close(m60[i], m30[i], 1e-4, `fps60 pose == fps30 at frame ${frame}[${i}]`);
  }
  for (const bad of [0, -30, Number.NaN, Infinity, '30']) {
    assert.throws(() => loader.parse(baseFixture, { fps: bad }), /fps 必须为有限正数/, `invalid fps ${String(bad)}`);
  }
  for (const bad of [0, -1, Number.NaN, Infinity]) {
    assert.throws(() => loader.parse(baseFixture, { unitScale: bad }), /unitScale 必须为有限正数/, `invalid unitScale ${String(bad)}`);
  }
  assert.throws(() => loader.parse(baseFixture, { upAxis: 'X' }), /upAxis/);
  assert.throws(() => loader.parse(baseFixture, { axisConversion: 'yes' }), /axisConversion/);

  // unitScale：缩放长度量，不改动无量纲的 scale track；记录 metadata
  const scaled = loader.parse(baseFixture, { unitScale: 2 });
  assert.equal(scaled.metadata.unitScale, 2);
  assert.equal(scaled.metadata.unitScaleApplied, true);
  assert.equal(scaled.metadata.upAxis, 'Z');
  assert.equal(scaled.metadata.axisConversionApplied, false);
  assert.equal(scaled.metadata.sourceUpAxis, 'Z');
  const scaledHeroIndex = scaled.nodes.findIndex(node => node.name === 'Hero');
  const scaledHeroMesh = scaled.meshes[scaled.nodes[scaledHeroIndex].meshIndex];
  for (let i = 0; i < scaledHeroMesh.vertices.length; i += 4) {
    for (let k = 0; k < 3; k++) close(scaledHeroMesh.vertices[i + k], base.meshes[0].vertices[i + k] * 2, 1e-4, `unitScale hero vertex[${i + k}]`);
    assert.equal(scaledHeroMesh.vertices[i + 3], 1, 'unitScale keeps w=1');
  }
  arrayClose(scaled.metadata.editorMatrices.Hero.slice(12, 15), [20, 40, 60], 1e-4, 'unitScale editor matrix origin');
  const scaledTrack = scaled.animationClips.KF.nodeTracks.find(track => track.nodeIndex === scaledHeroIndex);
  arrayClose(scaledTrack.restScale, [2, 1, 0.5], 1e-6, 'unitScale preserves scale track values');
  arrayClose(scaledTrack.restTranslation, [22, 40, 61], 1e-4, 'unitScale restTranslation');
  arrayClose(scaled.metadata.keyframer.nodes[scaledHeroIndex].pivot, [1, 0, 2], 1e-6, 'unitScale pivot');
  arrayClose(scaled.metadata.keyframer.nodes[scaledHeroIndex].tracks.pos.keys[1].value, [42, 40, 61], 1e-4, 'unitScale serialized pos key');

  // upAxis: "Y" → Z-up 源坐标转换 (x,y,z) → (x,z,-y)，旋转、平移、通道、helper 保持一致
  const yUp = loader.parse(baseFixture, { upAxis: 'Y' });
  assert.equal(yUp.metadata.upAxis, 'Y');
  assert.equal(yUp.metadata.sourceUpAxis, 'Z');
  assert.equal(yUp.metadata.axisConversionApplied, true);
  assert.ok(Array.isArray(yUp.metadata.axisConversionMatrix));
  const baseVertex = [base.meshes[0].vertices[0], base.meshes[0].vertices[1], base.meshes[0].vertices[2]];
  arrayClose(Array.from(yUp.meshes[0].vertices.slice(0, 3)), [baseVertex[0], baseVertex[2], -baseVertex[1]], 1e-4, 'Y-up mesh vertex (x,z,-y)');
  const yHeroIndex = yUp.nodes.findIndex(node => node.name === 'Hero');
  const yHeroTrack = yUp.animationClips.KF.nodeTracks.find(track => track.nodeIndex === yHeroIndex);
  const ySampler = new AnimationSampler(yUp.animationClips.KF, 0);
  const yStart = ySampler.sampleNode(yHeroIndex, 0, false).values;
  arrayClose([yStart[12], yStart[13], yStart[14]], [11, 30.5, -20], 1e-4, 'Y-up translation (x,z,-y)');
  for (const frame of [7.5, 15, 22.5]) {
    const mat = new AnimationSampler(yUp.animationClips.KF, 0).sampleNode(yHeroIndex, frame / 30, false).values;
    const hTrans = sampleThreeDSChannel(yHeroTrack.translation, frame / 30, { duration: yUp.animationClips.KF.duration });
    const hRot = sampleThreeDSChannel(yHeroTrack.rotation, frame / 30, { duration: yUp.animationClips.KF.duration });
    // 局部轴 Z-up → Y-up 交换局部 Y/Z：scale (2,1,0.5) → (2,0.5,1)
    const expectedMat = trsRow(hTrans, hRot, [2, 0.5, 1]);
    for (let component = 0; component < 16; component++) {
      close(mat[component], expectedMat[component], 2e-2, `Y-up TRS helper vs core sample frame ${frame}[${component}]`);
    }
  }
  // 原 90° 绕 Z 旋转在 Y-up 下变为绕 Y 旋转：局部 X 轴 (scale 2) → +Z
  const yEnd = new AnimationSampler(yUp.animationClips.KF, 0).sampleNode(yHeroIndex, 30 / 30, false).values;
  arrayClose([yEnd[0], yEnd[1], yEnd[2]], [0, 0, 2], 1e-3, 'Y-up rotation maps local X to +Z at frame 30');
  // 序列化 metadata 同步转换
  arrayClose(yUp.metadata.editorMatrices.Hero.slice(12, 15), [10, 30, -20], 1e-4, 'Y-up editor matrix origin (10,30,-20)');
  arrayClose(yUp.metadata.keyframer.nodes[yHeroIndex].pivot, [0.5, 1, 0], 1e-6, 'Y-up pivot (x,z,-y)');
  arrayClose(yUp.metadata.keyframer.nodes[yHeroIndex].staticPose.translation, [11, 30.5, -20], 1e-4, 'Y-up staticPose translation');
  arrayClose(yUp.metadata.keyframer.nodes[yHeroIndex].staticPose.scale, [2, 0.5, 1], 1e-6, 'Y-up staticPose scale swaps local y/z');
  arrayClose(yUp.metadata.keyframer.nodes[yHeroIndex].tracks.rot.keys[1].axis, [0, 1, 0], 1e-6, 'Y-up rotation axis Z → Y');
  arrayClose(yUp.metadata.keyframer.nodes[yHeroIndex].tracks.scl.keys[0].value, [2, 0.5, 1], 1e-6, 'Y-up scale track keys swap local y/z');
  arrayClose(yHeroTrack.restScale, [2, 0.5, 1], 1e-6, 'Y-up restScale swaps local y/z');

  const conv = loader.parse(baseFixture, { axisConversion: true });
  assert.equal(conv.metadata.upAxis, 'Y');
  assert.equal(conv.metadata.axisConversionApplied, true);
  const convOff = loader.parse(baseFixture, { upAxis: 'Y', axisConversion: false });
  assert.equal(convOff.metadata.upAxis, 'Z');
  assert.equal(convOff.metadata.axisConversionApplied, false);
  const convOff2 = loader.parse(baseFixture, { axisConversion: false });
  assert.equal(convOff2.metadata.upAxis, 'Z');

  // 组合：fps + unitScale + upAxis
  const combo = loader.parse(baseFixture, { fps: 24, unitScale: 0.5, upAxis: 'Y' });
  assert.equal(combo.metadata.fps, 24);
  assert.equal(combo.metadata.unitScale, 0.5);
  assert.equal(combo.metadata.upAxis, 'Y');
  assert.equal(combo.animationClips.KF.duration, 30 / 24);
  arrayClose(combo.metadata.editorMatrices.Hero.slice(12, 15), [5, 15, -10], 1e-4, 'combo editor matrix origin (x,z,-y)*0.5');
  const comboHeroIndex = combo.nodes.findIndex(node => node.name === 'Hero');
  const comboTrack = combo.animationClips.KF.nodeTracks.find(track => track.nodeIndex === comboHeroIndex);
  arrayClose(comboTrack.restTranslation, [5.5, 15.25, -10], 1e-4, 'combo restTranslation');
  const comboStart = new AnimationSampler(combo.animationClips.KF, 0).sampleNode(comboHeroIndex, 0, false).values;
  arrayClose([comboStart[12], comboStart[13], comboStart[14]], [5.5, 15.25, -10], 1e-4, 'combo sampler start translation');
  arrayClose([comboStart[0], comboStart[1], comboStart[2]], [2, 0, 0], 1e-4, 'combo sampler start basis includes unchanged scale track sx=2');
  arrayClose([comboStart[5], comboStart[10]], [0.5, 1], 1e-4, 'combo sampler scale track swaps local y/z under upAxis Y; unitScale does not scale factors');

  // 非零秩亏（rank-2）0x4160 的最近正交恢复
  const rank2 = loader.parse(mainChunk(
    chunk(0x3d3d, triObject('Rank2', {
      extraMesh: [chunk(0x4160, f32([2, 0, 0, 0, 1, 0, 0, 0, 0, 3, 4, 5]))]
    })),
    chunk(0xb000, kfHeader('Rank2KF', 0), kfSegment(0, 0), kfNode({ id: 0, name: 'Rank2', children: [] }))
  ));
  const rankRecovery = rank2.metadata.editorMatrixRecoveries.Rank2;
  assert.ok(rankRecovery);
  assert.equal(rankRecovery.method, 'svd-polar-nearest-orthogonal');
  arrayClose(rankRecovery.singularValues, [2, 1, 0], 1e-5, 'rank-2 singular values');
  arrayClose(rankRecovery.recovered, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 3, 4, 5, 1], 1e-5, 'rank-2 nearest orthogonal keeps origin');
  close(rankRecovery.residual, Math.SQRT2, 1e-5, 'rank-2 Frobenius residual');
  assert.equal(rankRecovery.determinant, 0);
  assert.equal(rank2.metadata.localMatricesApplied, 1, '恢复的正交矩阵被计入 applied');
  assert.ok(rank2.metadata.warnings.some(text => /奇异矩阵/.test(text)));
  assert.ok(!rank2.metadata.limitations.some(text => /pivot-only|仅枢轴|仅轴心/.test(text)));

  // load() 同样透传 fps / unitScale / upAxis
  const loadedOptions = await loader.load('models/keyframer.3ds', {
    resources: { 'models/keyframer.3ds': baseFixture },
    fps: 60,
    unitScale: 2,
    upAxis: 'Y'
  });
  assert.equal(loadedOptions.metadata.fps, 60);
  assert.equal(loadedOptions.metadata.unitScale, 2);
  assert.equal(loadedOptions.metadata.upAxis, 'Y');
  assert.equal(loadedOptions.animationClips.KF.duration, 0.5);
  assert.equal(loadedOptions.metadata.sourceUrl, 'models/keyframer.3ds');
}
{
  // 新增 chunk 的严格长度/截断校验
  const badMapping = mainChunk(chunk(0x3d3d, chunk(0x4000, cstr('BadMap'), chunk(0x4100,
    chunk(0x4110, u16(3), f32([0, 0, 0, 1, 0, 0, 0, 1, 0])),
    chunk(0x4170, Buffer.alloc(84)),
    chunk(0x4120, u16(1), u16(0), u16(1), u16(2), u16(7))
  ))));
  assert.throws(() => loader.parse(badMapping), /0x4170 长度应为 86 字节/, 'bad 4170 length');
  const badBoxMap = mainChunk(chunk(0x3d3d, chunk(0x4000, cstr('BadBox'), chunk(0x4100,
    chunk(0x4110, u16(3), f32([0, 0, 0, 1, 0, 0, 0, 1, 0])),
    chunk(0x4120, u16(1), u16(0), u16(1), u16(2), u16(7), chunk(0x4190, cstr('A'), cstr('B'), cstr('C'), cstr('D'), cstr('E'), cstr('F'), Buffer.from([1])))
  ))));
  assert.throws(() => loader.parse(badBoxMap), /0x4190.*多余/, 'trailing bytes after 6 boxmap names');
  const truncatedLight = mainChunk(chunk(0x3d3d, chunk(0x4000, cstr('BadLight'), chunk(0x4600, Buffer.alloc(8)))));
  assert.throws(() => loader.parse(truncatedLight), /灯光 0x4600 截断/, 'truncated light');
  const truncatedCamera = mainChunk(chunk(0x3d3d, chunk(0x4000, cstr('BadCam'), chunk(0x4700, Buffer.alloc(20)))));
  assert.throws(() => loader.parse(truncatedCamera), /相机 0x4700 截断/, 'truncated camera');
  const truncatedSpot = mainChunk(chunk(0x3d3d, chunk(0x4000, cstr('BadSpot'), chunk(0x4600, f32([0, 0, 0]), chunk(0x4610, Buffer.alloc(12))))));
  assert.throws(() => loader.parse(truncatedSpot), /聚光灯 0x4610 截断/, 'truncated spotlight');
  const badMaskColor = mainChunk(chunk(0x3d3d, chunk(0xafff,
    chunk(0xa000, cstr('BadTint')),
    chunk(0xa200, chunk(0xa300, cstr('x.png')), chunk(0xa360, Buffer.from([1, 2])))
  )));
  assert.throws(() => loader.parse(badMaskColor), /0xA360 长度应为 3 字节/, 'bad map tint color length');
  const nonFiniteLight = mainChunk(chunk(0x3d3d, chunk(0x4000, cstr('NaNLight'), chunk(0x4600, f32([Number.NaN, 0, 0])))));
  assert.throws(() => loader.parse(nonFiniteLight), /不是有限浮点数/, 'non-finite light position');
}

console.log('ALL 3DS KEYFRAMER/TEXTURE TESTS PASSED');
