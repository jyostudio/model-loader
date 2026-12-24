import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { GLTFLoader, GLBLoader, AnimationSampler } from '../dist/index.js';

const EPS = 1e-4;
const loader = new GLTFLoader();

// 旧回归以 generateNormals=false 保持历史字节级输出（源数据优先、单实例模板自动复用）；
// 新特性测试使用默认 loader（generateNormals 默认 true，按 glTF 规范生成平面法线）。
const legacyParse = (content, options = {}) => loader.parse(content, { generateNormals: false, ...options });
const legacyLoad = (url, options = {}) => loader.load(url, { generateNormals: false, ...options });

function close(actual, expected, epsilon = EPS, label = '') {
  assert.ok(Number.isFinite(actual), `${label}: expected finite, got ${actual}`);
  assert.ok(Math.abs(actual - expected) <= epsilon, `${label}: expected ${expected}, got ${actual}`);
}

function arrayClose(actual, expected, epsilon = EPS, label = '') {
  assert.equal(actual.length, expected.length, `${label}: length mismatch`);
  for (let i = 0; i < expected.length; i++) {
    close(actual[i], expected[i], epsilon, `${label}[${i}]`);
  }
}

function expectThrow(fn, pattern, label) {
  let error;
  try {
    fn();
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof Error, `${label}: expected Error to be thrown`);
  if (pattern) {
    assert.match(error.message, pattern, `${label}: unexpected error message: ${error.message}`);
  }
  return error;
}

async function expectReject(promise, pattern, label) {
  let error;
  try {
    await promise;
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof Error, `${label}: expected rejection`);
  if (pattern) {
    assert.match(error.message, pattern, `${label}: unexpected rejection: ${error.message}`);
  }
  return error;
}

function align4(value) {
  return (value + 3) & ~3;
}

function toBytes(view) {
  if (view instanceof Uint8Array) return view;
  if (view instanceof ArrayBuffer) return new Uint8Array(view);
  return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}

function concatBytes(chunks) {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function dataUri(bytes, mime = 'application/octet-stream') {
  return `data:${mime};base64,${Buffer.from(toBytes(bytes)).toString('base64')}`;
}

function makeBinWriter() {
  const chunks = [];
  let offset = 0;
  return {
    addView(data, extra = {}) {
      const raw = toBytes(data).slice();
      const pad = align4(offset) - offset;
      if (pad > 0) {
        chunks.push(new Uint8Array(pad));
        offset += pad;
      }
      const byteOffset = offset;
      chunks.push(raw);
      offset += raw.length;
      return { buffer: 0, byteOffset, byteLength: raw.length, ...extra };
    },
    bytes() {
      return concatBytes(chunks);
    }
  };
}

function makeAccessor(componentType, count, type, bufferView, extra = {}) {
  const out = { componentType, count, type };
  if (bufferView !== undefined) out.bufferView = bufferView;
  return { ...out, ...extra };
}

function makeGlb(doc, bin, options = {}) {
  const jsonRaw = new TextEncoder().encode(JSON.stringify(doc));
  const jsonData = new Uint8Array(align4(jsonRaw.length));
  jsonData.fill(0x20);
  jsonData.set(jsonRaw);
  const chunks = [];
  const pushChunk = (type, data) => {
    const header = new Uint8Array(8);
    const dv = new DataView(header.buffer);
    dv.setUint32(0, data.length, true);
    dv.setUint32(4, type, true);
    chunks.push(header, data);
  };
  pushChunk(0x4e4f534a, jsonData);
  if (bin) {
    const binRaw = toBytes(bin);
    const binData = new Uint8Array(align4(binRaw.length));
    binData.set(binRaw);
    pushChunk(0x004e4942, binData);
  }
  for (const extra of options.extraChunks || []) {
    const raw = toBytes(extra.data);
    const padded = new Uint8Array(align4(raw.length));
    padded.set(raw);
    padded.fill(extra.fill ?? 0, raw.length);
    pushChunk(extra.type, padded);
  }
  const total = 12 + chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const header = new Uint8Array(12);
  const hv = new DataView(header.buffer);
  header.set([0x67, 0x6c, 0x54, 0x46]);
  hv.setUint32(4, 2, true);
  hv.setUint32(8, total, true);
  return concatBytes([header, ...chunks]);
}

function makeDoc(bin, bufferViews, accessors, rest = {}) {
  const doc = {
    asset: { version: '2.0', generator: 'gltf-regression in-memory' },
    buffers: bin ? [{ byteLength: bin.length, uri: dataUri(bin) }] : [],
    bufferViews,
    accessors,
    ...rest
  };
  return doc;
}

const IDENTITY = [
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  0, 0, 0, 1
];

function multiplyMat4(a, b) {
  const out = new Array(16).fill(0);
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      for (let k = 0; k < 4; k++) out[r * 4 + c] += a[r * 4 + k] * b[k * 4 + c];
    }
  }
  return out;
}

function transformPoint(m, p) {
  return [
    p[0] * m[0] + p[1] * m[4] + p[2] * m[8] + p[3] * m[12],
    p[0] * m[1] + p[1] * m[5] + p[2] * m[9] + p[3] * m[13],
    p[0] * m[2] + p[1] * m[6] + p[2] * m[10] + p[3] * m[14]
  ];
}

function transpose3(m) {
  return [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
}

function inverse3(m) {
  const [a, b, c, d, e, f, g, h, i] = m;
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  const invDet = 1 / det;
  return [
    (e * i - f * h) * invDet, (c * h - b * i) * invDet, (b * f - c * e) * invDet,
    (f * g - d * i) * invDet, (a * i - c * g) * invDet, (c * d - a * f) * invDet,
    (d * h - e * g) * invDet, (b * g - a * h) * invDet, (a * e - b * d) * invDet
  ];
}

function normalMatrix(m) {
  const linear = [m[0], m[1], m[2], m[4], m[5], m[6], m[8], m[9], m[10]];
  return transpose3(inverse3(linear));
}

function transformNormal(m, n) {
  const nm = normalMatrix(m);
  return [
    n[0] * nm[0] + n[1] * nm[3] + n[2] * nm[6],
    n[0] * nm[1] + n[1] * nm[4] + n[2] * nm[7],
    n[0] * nm[2] + n[1] * nm[5] + n[2] * nm[8]
  ];
}

function normalize3(v) {
  const len = Math.hypot(v[0], v[1], v[2]);
  return len > 0 ? [v[0] / len, v[1] / len, v[2] / len] : [0, 0, 0];
}

function normalize4(q) {
  const len = Math.hypot(q[0], q[1], q[2], q[3]);
  return len > 0 ? [q[0] / len, q[1] / len, q[2] / len, q[3] / len] : [0, 0, 0, 1];
}

function signedVolume(mesh) {
  let volume = 0;
  for (const face of mesh.faces) {
    const ids = face.vertexIndices;
    const p = i => [mesh.vertices[i * 4], mesh.vertices[i * 4 + 1], mesh.vertices[i * 4 + 2]];
    const [a, b, c] = [p(ids[0]), p(ids[1]), p(ids[2])];
    volume += (
      a[0] * (b[1] * c[2] - b[2] * c[1]) -
      a[1] * (b[0] * c[2] - b[2] * c[0]) +
      a[2] * (b[0] * c[1] - b[1] * c[0])
    ) / 6;
  }
  return volume;
}

function quatToRowMatrix(q) {
  const len = Math.hypot(q[0], q[1], q[2], q[3]);
  const x = q[0] / len, y = q[1] / len, z = q[2] / len, w = q[3] / len;
  const xx = x * x, yy = y * y, zz = z * z, xy = x * y, xz = x * z, yz = y * z, wx = w * x, wy = w * y, wz = w * z;
  return [
    1 - 2 * (yy + zz), 2 * (xy + wz), 2 * (xz - wy), 0,
    2 * (xy - wz), 1 - 2 * (zz + xx), 2 * (yz + wx), 0,
    2 * (xz + wy), 2 * (yz - wx), 1 - 2 * (yy + xx), 0,
    0, 0, 0, 1
  ];
}

function trsMatrix(t, q, s) {
  const scaleM = [
    s[0], 0, 0, 0,
    0, s[1], 0, 0,
    0, 0, s[2], 0,
    0, 0, 0, 1
  ];
  const translationM = [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    t[0], t[1], t[2], 1
  ];
  return multiplyMat4(multiplyMat4(scaleM, quatToRowMatrix(q)), translationM);
}

function makeTriangleDoc() {
  // 3 vertices with POSITION/NORMAL/TEXCOORD_0/indices and a morph target.
  const w = makeBinWriter();
  const pos = w.addView(new Float32Array([
    0, 0, 0,
    1, 0, 0,
    0, 1, 0
  ]));
  const nor = w.addView(new Float32Array([
    0, 0, 1,
    0, 0, 1,
    0, 0, 1
  ]));
  const tan = w.addView(new Float32Array([
    1, 0, 0, 1,
    1, 0, 0, 1,
    1, 0, 0, 1
  ]));
  const uv = w.addView(new Float32Array([0, 0, 1, 0, 0, 1]));
  const idx = w.addView(new Uint16Array([0, 1, 2]));
  const mPos = w.addView(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]));
  const mNor = w.addView(new Float32Array([0, 0, 0, 0, 0, 0, 0, 0, 0]));
  const mTan = w.addView(new Float32Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
  const bin = w.bytes();
  const doc = makeDoc(bin, [pos, nor, tan, uv, idx, mPos, mNor, mTan], [
    makeAccessor(5126, 3, 'VEC3', 0),
    makeAccessor(5126, 3, 'VEC3', 1),
    makeAccessor(5126, 3, 'VEC4', 2),
    makeAccessor(5126, 3, 'VEC2', 3),
    makeAccessor(5123, 3, 'SCALAR', 4),
    makeAccessor(5126, 3, 'VEC3', 5),
    makeAccessor(5126, 3, 'VEC3', 6),
    makeAccessor(5126, 3, 'VEC4', 7)
  ], {
    meshes: [{
      name: 'Tri',
      primitives: [{
        attributes: { POSITION: 0, NORMAL: 1, TANGENT: 2, TEXCOORD_0: 3 },
        indices: 4,
        targets: [{ POSITION: 5, NORMAL: 6, TANGENT: 7 }]
      }]
    }],
    nodes: [{ name: 'TriNode', mesh: 0 }],
    scene: 0,
    scenes: [{ nodes: [0] }]
  });
  return { doc, bin };
}

// ---------------------------------------------------------------------------
// 1. Existing real fixtures: triangle.gltf / triangle.glb / skinned_animated.glb
// ---------------------------------------------------------------------------
{
  const text = await readFile(new URL('../test-assets/gltf/triangle.gltf', import.meta.url), 'utf8');
  const model = legacyParse(text);
  assert.equal(model.format, 'gltf');
  assert.equal(model.name, 'GLTFModel');
  assert.equal(GLBLoader, GLTFLoader, 'GLBLoader alias must reference GLTFLoader');
  assert.equal(model.metadata.version, '2.0');
  assert.equal(model.metadata.generator, '@jyostudio/model-loader test-assets');
  assert.deepEqual(model.metadata.extensionsUsed, []);
  assert.deepEqual(model.metadata.extensionsRequired, []);
  assert.equal(model.metadata.scene, 0);
  assert.deepEqual(model.metadata.sceneRoots, [0]);
  assert.equal(model.meshes.length, 1);
  const mesh = model.meshes[0];
  assert.equal(mesh.name, 'Triangle');
  assert.equal(mesh.vertices.length / 4, 3);
  assert.equal(mesh.faces.length, 1);
  assert.deepEqual(Array.from(mesh.faces[0].vertexIndices), [0, 1, 2]);
  assert.deepEqual(Array.from(mesh.textureCoordinates), [0, 0, 1, 0, 0, 1]);
  arrayClose(mesh.normals, [0, 0, 1, 0, 0, 1, 0, 0, 1]);
  arrayClose(mesh.colors, [1, 0, 0, 0, 1, 0, 0, 0, 1]);
  arrayClose(mesh.colorAlphas, [1, 1, 1]);
  assert.equal(mesh.uvSets, undefined, 'single UV set follows FBX convention: uvSets only for multiple sets');
  assert.equal(mesh.tangents, undefined, 'loader must not fabricate missing tangents');

  assert.ok(model.materials.triMat);
  const material = model.materials.triMat;
  arrayClose([material.diffuse.x, material.diffuse.y, material.diffuse.z], [1, 1, 1]);
  assert.equal(material.opacity, 1);
  assert.equal(material.metallic, 0);
  assert.equal(material.roughness, 0.8);
  assert.equal(material.alphaMode, 'OPAQUE');
  assert.equal(material.doubleSided, false);
  assert.ok(material.diffuseMap);
  assert.equal(material.diffuseMap.uvSet, 'TEXCOORD_0');
  assert.ok(material.diffuseMap.embeddedContent instanceof Uint8Array);
  assert.deepEqual(Array.from(material.diffuseMap.embeddedContent.subarray(0, 8)), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(material.diffuseMap.embeddedContent.length, 70);
  assert.equal(material.diffuseMap.wrapModeU, 'ClampToEdge');
  assert.equal(material.diffuseMap.wrapModeV, 'ClampToEdge');
  assert.equal(material.diffuseMap.wrapS, 33071);
  assert.equal(material.diffuseMap.wrapT, 33071);
  assert.equal(material.diffuseMap.options.wrapS, 33071);
  assert.equal(material.diffuseMap.mimeType, 'image/png');
  assert.equal(material.textures.length, 1);
  assert.equal(model.nodes.length, 1);
  assert.equal(model.nodes[0].meshIndex, 0);
  assert.equal(model.nodes[0].type, 'Mesh');
  assert.equal(model.nodes[0].parent, -1);
  assert.equal(model.skinningData, undefined);

  // Custom name override.
  const named = legacyParse(text, { name: 'CustomName' });
  assert.equal(named.name, 'CustomName');
  // Binary UTF-8 JSON (non-GLB) is detected as glTF JSON.
  const fromUtf8Bytes = legacyParse(new TextEncoder().encode(text));
  assert.equal(fromUtf8Bytes.format, 'gltf');
  assert.equal(fromUtf8Bytes.meshes[0].faces.length, 1);
}

{
  const glbBytes = await readFile(new URL('../test-assets/gltf/triangle.glb', import.meta.url));
  // Pass an ArrayBufferView with a non-zero byteOffset to verify offset handling.
  const padded = new Uint8Array(glbBytes.length + 16);
  padded.fill(0xaa, 0, 8);
  padded.set(glbBytes, 8);
  padded.fill(0x55, 8 + glbBytes.length);
  const subview = padded.subarray(8, 8 + glbBytes.length);
  const model = legacyParse(subview);
  assert.equal(model.format, 'glb');
  assert.equal(model.metadata.glb.version, 2);
  assert.equal(model.metadata.glb.length, 1536);
  assert.equal(model.metadata.glb.binChunkLength, 220);
  assert.equal(model.metadata.glb.chunks.length, 2);
  assert.equal(model.metadata.glb.chunks[0].typeName, 'JSON');
  assert.equal(model.metadata.glb.chunks[1].typeName, 'BIN');
  assert.equal(model.meshes.length, 1);
  assert.equal(model.materials.triMat.diffuseMap.embeddedContent.length, 70);
  assert.equal(model.materials.triMat.roughness, 0.8);
  arrayClose(model.meshes[0].textureCoordinates, [0, 0, 1, 0, 0, 1]);
  // ArrayBuffer (not only view) path.
  const ab = glbBytes.buffer.slice(glbBytes.byteOffset, glbBytes.byteOffset + glbBytes.byteLength);
  const fromArrayBuffer = legacyParse(ab);
  assert.equal(fromArrayBuffer.format, 'glb');

  // Unknown chunks after BIN are ignored but recorded.
  const header = glbBytes.subarray(0, 12);
  const jsonLen = new DataView(glbBytes.buffer, glbBytes.byteOffset + 12, 8).getUint32(0, true);
  const jsonChunk = glbBytes.subarray(12, 20 + jsonLen);
  const binStart = 20 + jsonLen;
  const binLen = new DataView(glbBytes.buffer, glbBytes.byteOffset + binStart, 8).getUint32(0, true);
  const binChunk = glbBytes.subarray(binStart, binStart + 8 + binLen);
  const unknownData = new Uint8Array(8);
  unknownData.set([1, 2, 3, 4, 5, 6, 7, 8]);
  const unknownHeader = new Uint8Array(8);
  new DataView(unknownHeader.buffer).setUint32(0, 8, true);
  new DataView(unknownHeader.buffer).setUint32(4, 0x12345678, true);
  const combined = concatBytes([header, jsonChunk, binChunk, unknownHeader, unknownData]);
  new DataView(combined.buffer).setUint32(8, combined.length, true);
  const withUnknown = legacyParse(combined);
  assert.equal(withUnknown.format, 'glb');
  assert.equal(withUnknown.metadata.glb.unknownChunks.length, 1);
  assert.equal(withUnknown.metadata.glb.unknownChunks[0].type, 0x12345678);
  assert.equal(withUnknown.metadata.glb.unknownChunks[0].length, 8);
  assert.equal(withUnknown.meshes[0].faces.length, 1);
  // Valid GLB without a BIN chunk (empty glTF document) parses successfully.
  const emptyGlb = legacyParse(makeGlb({ asset: { version: '2.0' } }, null));
  assert.equal(emptyGlb.format, 'glb');
  assert.equal(emptyGlb.meshes.length, 0);
  assert.equal(emptyGlb.metadata.glb.binChunkLength, 0);
}

{
  const bytes = await readFile(new URL('../test-assets/gltf/skinned_animated.glb', import.meta.url));
  const model = legacyParse(bytes);
  assert.equal(model.format, 'glb');
  assert.equal(model.meshes.length, 1);
  const mesh = model.meshes[0];
  assert.equal(mesh.skin.joints.length, 2);
  assert.equal(mesh.skin.joints[0].name, 'bone0');
  assert.equal(mesh.skin.joints[1].name, 'bone1');
  assert.equal(mesh.skin.joints[1].parent, 0);
  close(mesh.skin.joints[1].inverseBindMatrix.m41, -1, 1e-6, 'joint 1 IBM m41');
  assert.deepEqual(Array.from(mesh.skin.jointOffsets), [0, 4, 8, 12, 16]);
  assert.deepEqual(Array.from(mesh.skin.jointIndices), [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1]);
  arrayClose(mesh.skin.jointWeights, [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]);

  const skinning = model.skinningData;
  assert.ok(skinning);
  assert.deepEqual(skinning.boneNames, ['bone0', 'bone1']);
  assert.deepEqual(Array.from(skinning.skeletonHierarchy), [-1, 0]);
  assert.equal(skinning.bindPose.length, 32);
  assert.equal(skinning.inverseBindPose.length, 32);
  assert.deepEqual(Array.from(skinning.bindPose.subarray(0, 16)), IDENTITY);
  arrayClose(skinning.bindPose.subarray(16, 32), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 1]);
  assert.deepEqual(Array.from(skinning.inverseBindPose.subarray(0, 16)), IDENTITY);
  arrayClose(skinning.inverseBindPose.subarray(16, 32), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -1, 0, 0, 1]);
  const bindGlobal = multiplyMat4(skinning.bindPose.subarray(0, 16), IDENTITY);
  const bindGlobal2 = multiplyMat4(skinning.bindPose.subarray(16, 32), bindGlobal);
  const closure0 = multiplyMat4(skinning.inverseBindPose.subarray(0, 16), bindGlobal);
  const closure1 = multiplyMat4(skinning.inverseBindPose.subarray(16, 32), bindGlobal2);
  arrayClose(closure0, IDENTITY, 1e-5, 'bind closure 0');
  arrayClose(closure1, IDENTITY, 1e-5, 'bind closure 1');

  assert.equal(model.nodes.length, 3);
  assert.equal(model.nodes[0].name, 'Quad');
  assert.equal(model.nodes[0].parent, -1);
  assert.equal(model.nodes[0].meshIndex, 0);
  assert.equal(model.nodes[0].type, 'Mesh');
  assert.equal(model.nodes[1].name, 'bone0');
  assert.equal(model.nodes[1].type, 'Joint');
  assert.equal(model.nodes[1].jointIndex, 0);
  assert.equal(model.nodes[2].name, 'bone1');
  assert.equal(model.nodes[2].parent, 1);
  assert.equal(model.nodes[2].type, 'Joint');
  arrayClose(model.nodes[2].localTransform, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 1]);
  arrayClose(model.nodes[2].worldTransform, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 1]);
  assert.deepEqual(Array.from(model.nodes[0].meshWorldTransform), IDENTITY, 'skinned mesh keeps mesh-space vertices (no world bake)');

  assert.deepEqual(Object.keys(model.animationClips), ['Spin']);
  assert.equal(model.animationClips.Spin, skinning.animationClips.Spin);
  const clip = model.animationClips.Spin;
  assert.equal(clip.name, 'Spin');
  assert.equal(clip.duration, 1);
  assert.equal(clip.keyframes.length, 3);
  const keys = clip.keyframes.filter(k => k.boneIndex === 1).sort((a, b) => a.time - b.time);
  assert.deepEqual(keys.map(k => k.time), [0, 0.5, 1]);
  for (const key of keys) assert.ok(key.transform instanceof Float32Array && key.transform.length === 16);
  arrayClose(keys[0].transform, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 1], 1e-5, 'Spin key 0');
  arrayClose(keys[1].transform, [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 1], 1e-5, 'Spin key 0.5');
  arrayClose(keys[2].transform, [-1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 1], 1e-5, 'Spin key 1');
  assert.equal(clip.nodeKeyframes, undefined);
  assert.equal(clip.morphWeightTracks, undefined);
  // AnimationSampler compatibility.
  const sampler = new AnimationSampler(clip, 2);
  const sampled = sampler.sample(0.5, false);
  const sampledMatrix = sampled.get(1);
  close(sampledMatrix.m41, 1, 1e-5, 'AnimationSampler m41');
  close(sampledMatrix.m11, 0, 1e-5, 'AnimationSampler m11');
  close(sampledMatrix.m21, -1, 1e-5, 'AnimationSampler m21');
}

// ---------------------------------------------------------------------------
// 2. Accessors: interleaved, normalized, sparse, all component types
// ---------------------------------------------------------------------------
{
  // Interleaved stride 36: POSITION float3(12) | NORMAL float3(12) | TEXCOORD_0 normalized ushort2(4) | COLOR_0 normalized ubyte4(4) | 4 pad
  const base = new Uint8Array(36 * 3);
  const dv = new DataView(base.buffer);
  const positions = [
    [0, 0, 0], [1, 0, 0], [0, 1, 0]
  ];
  const normals = [
    [0, 0, 1], [0, 0, 1], [0, 0, 1]
  ];
  const uvs = [[0, 0], [65535, 0], [32768, 65535]];
  const colors = [[255, 0, 0, 255], [0, 255, 0, 128], [0, 0, 255, 0]];
  for (let i = 0; i < 3; i++) {
    const o = i * 36;
    for (let k = 0; k < 3; k++) dv.setFloat32(o + k * 4, positions[i][k], true);
    for (let k = 0; k < 3; k++) dv.setFloat32(o + 12 + k * 4, normals[i][k], true);
    dv.setUint16(o + 24, uvs[i][0], true);
    dv.setUint16(o + 26, uvs[i][1], true);
    dv.setUint8(o + 28, colors[i][0]);
    dv.setUint8(o + 29, colors[i][1]);
    dv.setUint8(o + 30, colors[i][2]);
    dv.setUint8(o + 31, colors[i][3]);
  }
  const w = makeBinWriter();
  const interleaved = w.addView(base, { byteStride: 36 });
  // Sparse override for vertex 2: position [5, 6, 7], color normalized ubyte4? override position only here.
  const sparseIdx = w.addView(new Uint8Array([2]));
  const sparsePos = w.addView(new Float32Array([5, 6, 7]));
  // Base-less sparse accessor for vertex 0 (zero base) with normalized BYTE uv [127, -128] -> [1, -1].
  const sparseIdx0 = w.addView(new Uint8Array([0]));
  const sparseUv = w.addView(new Int8Array([127, -128]));
  const bin = w.bytes();
  const doc = makeDoc(bin, [
    interleaved,
    sparseIdx,
    sparsePos,
    sparseIdx0,
    sparseUv
  ], [
    makeAccessor(5126, 3, 'VEC3', 0, { byteOffset: 0, sparse: { count: 1, indices: { bufferView: 1, componentType: 5121 }, values: { bufferView: 2 } } }),
    makeAccessor(5126, 3, 'VEC3', 0, { byteOffset: 12 }),
    makeAccessor(5123, 3, 'VEC2', 0, { byteOffset: 24, normalized: true }),
    makeAccessor(5121, 3, 'VEC4', 0, { byteOffset: 28, normalized: true }),
    makeAccessor(5121, 3, 'SCALAR', undefined, { sparse: { count: 1, indices: { bufferView: 3, componentType: 5121 }, values: { bufferView: 4 } } })
  ], {
    meshes: [{
      name: 'Interleaved',
      primitives: [{
        attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2, COLOR_0: 3 }
      }]
    }],
    nodes: [{ name: 'InterleavedNode', mesh: 0 }],
    scenes: [{ nodes: [0] }]
  });
  const model = legacyParse(JSON.stringify(doc));
  const mesh = model.meshes[0];
  assert.deepEqual(Array.from(mesh.faces[0].vertexIndices), [0, 1, 2]);
  assert.deepEqual(Array.from(mesh.vertices), [0, 0, 0, 1, 1, 0, 0, 1, 5, 6, 7, 1]);
  arrayClose(mesh.normals, [0, 0, 1, 0, 0, 1, 0, 0, 1]);
  arrayClose(mesh.textureCoordinates, [0, 0, 1, 0, 32768 / 65535, 1], 1e-6);
  arrayClose(mesh.colors, [1, 0, 0, 0, 1, 0, 0, 0, 1]);
  arrayClose(mesh.colorAlphas, [1, 128 / 255, 0], 1e-6);
  // Face references stay aligned with combined vertex-indexed attributes.
  assert.deepEqual(Array.from(mesh.faces[0].normalIndices), [0, 1, 2]);
  assert.deepEqual(Array.from(mesh.faces[0].textureIndices), [0, 1, 2]);
  assert.deepEqual(Array.from(mesh.faces[0].colorIndices), [0, 1, 2]);

  // Base-less sparse accessor is zero-initialized + overwritten (raw index data).
  const zeroDoc = makeDoc(bin, [
    interleaved,
    sparseIdx0,
    sparseUv
  ], [
    makeAccessor(5126, 3, 'VEC3', 0, { byteOffset: 0 }),
    makeAccessor(5120, 3, 'VEC2', undefined, { normalized: true, sparse: { count: 1, indices: { bufferView: 1, componentType: 5121 }, values: { bufferView: 2 } } })
  ], {
    meshes: [{
      name: 'SparseUV',
      primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 } }]
    }],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }]
  });
  const sparseModel = legacyParse(JSON.stringify(zeroDoc));
  arrayClose(sparseModel.meshes[0].textureCoordinates, [1, -1, 0, 0, 0, 0], 1e-6, 'base-less sparse normalized uv');
}

{
  // Exercise every component type and normalized conversion through real attributes.
  const w = makeBinWriter();
  const p0 = w.addView(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]));
  const i0 = w.addView(new Uint16Array([0, 1, 2]));
  const tByte = w.addView(new Int8Array([127, -128, 64, -64, 0, 127]));        // 5120 normalized VEC2
  const tShort = w.addView(new Int16Array([32767, -32768, 16384, -16384, 0, 32767])); // 5122 normalized VEC2
  const tUInt = w.addView(new Uint32Array([4294967295, 0, 2147483648, 1073741824, 0, 4294967295])); // 5125 normalized VEC2
  const colorInt = w.addView(new Int32Array([2147483647, -2147483648, 0, 1073741824, 0, 0, 0, 0, 0])); // 5124 normalized VEC3
  const p1 = w.addView(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]));
  const tUByte = w.addView(new Uint8Array([0, 255, 128, 0, 255, 128]));
  const bin = w.bytes();
  const doc = makeDoc(bin, [p0, i0, tByte, tShort, tUInt, colorInt, p1, tUByte], [
    makeAccessor(5126, 3, 'VEC3', 0),
    makeAccessor(5123, 3, 'SCALAR', 1),
    makeAccessor(5120, 3, 'VEC2', 2, { normalized: true }),
    makeAccessor(5122, 3, 'VEC2', 3, { normalized: true }),
    makeAccessor(5125, 3, 'VEC2', 4, { normalized: true }),
    makeAccessor(5124, 3, 'VEC3', 5, { normalized: true }),
    makeAccessor(5126, 3, 'VEC3', 6),
    makeAccessor(5121, 3, 'VEC2', 7, { normalized: true })
  ], {
    meshes: [{
      name: 'ComponentTypes',
      primitives: [
        { attributes: { POSITION: 0, TEXCOORD_0: 2 }, indices: 1, material: 0 },
        { attributes: { POSITION: 0, TEXCOORD_0: 3 }, indices: 1, material: 1 },
        { attributes: { POSITION: 0, TEXCOORD_0: 4 }, indices: 1, material: 2 },
        { attributes: { POSITION: 0, COLOR_0: 5 }, indices: 1, material: 3 },
        { attributes: { POSITION: 6, TEXCOORD_0: 7 }, indices: 1, material: 4 }
      ]
    }],
    materials: [{ name: 'A' }, { name: 'B' }, { name: 'C' }, { name: 'D' }, { name: 'E' }],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }]
  });
  const model = legacyParse(JSON.stringify(doc));
  const mesh = model.meshes[0];
  assert.equal(mesh.faces.length, 5);
  // All primitives share UV channel 0: combined values in primitive order.
  const expectedUV = [
    1, -1, 64 / 127, -64 / 127, 0, 1,
    1, -1, 16384 / 32767, -16384 / 32767, 0, 1,
    1, 0, 2147483648 / 4294967295, 1073741824 / 4294967295, 0, 1,
    0, 0, 0, 0, 0, 0,
    0, 1, 128 / 255, 0, 1, 128 / 255
  ];
  arrayClose(mesh.textureCoordinates, expectedUV, 1e-5, 'all normalized uv component types');
  const expectedColors = new Array(5 * 3 * 3).fill(0);
  expectedColors[9 * 3] = 1;
  expectedColors[9 * 3 + 1] = -1;
  expectedColors[10 * 3] = 1073741824 / 2147483647;
  arrayClose(mesh.colors, expectedColors, 1e-5, 'normalized INT color decode');
  assert.deepEqual(mesh.faces.map(f => f.material), ['A', 'B', 'C', 'D', 'E']);
  // Primitive without COLOR_0 has no colorIndices; sparse? none here.
  assert.equal(mesh.faces[0].colorIndices, undefined);
  assert.ok(mesh.faces[3].colorIndices);
}

// ---------------------------------------------------------------------------
// 3. Primitive modes + multi-primitive merge with per-face / per-element material
// ---------------------------------------------------------------------------
{
  const w = makeBinWriter();
  const pos = w.addView(new Float32Array([
    0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0
  ]));
  const idx4 = w.addView(new Uint16Array([0, 1, 2, 3]));
  const idx3 = w.addView(new Uint16Array([0, 1, 2]));
  const bin = w.bytes();
  const doc = makeDoc(bin, [pos, idx4, idx3], [
    makeAccessor(5126, 4, 'VEC3', 0),
    makeAccessor(5123, 4, 'SCALAR', 1),
    makeAccessor(5123, 3, 'SCALAR', 2)
  ], {
    meshes: [
      {
        name: 'MixedPrimitives',
        primitives: [
          { attributes: { POSITION: 0 }, indices: 1, mode: 5, material: 0 }, // TRIANGLE_STRIP
          { attributes: { POSITION: 0 }, indices: 1, mode: 6, material: 1 }, // TRIANGLE_FAN
          { attributes: { POSITION: 0 }, indices: 1, mode: 1, material: 2 }, // LINES
          { attributes: { POSITION: 0 }, indices: 2, mode: 3, material: 3 }, // LINE_STRIP
          { attributes: { POSITION: 0 }, indices: 1, mode: 2, material: 4 }, // LINE_LOOP
          { attributes: { POSITION: 0 }, indices: 2, mode: 0, material: 5 }  // POINTS
        ]
      },
      {
        name: 'PointsOnly',
        primitives: [{ attributes: { POSITION: 0 }, indices: 2, mode: 0, material: 5 }]
      },
      {
        name: 'LinesOnly',
        primitives: [{ attributes: { POSITION: 0 }, indices: 2, mode: 3, material: 3 }]
      }
    ],
    materials: [
      { name: 'StripMat' }, { name: 'FanMat' }, { name: 'LinesMat' },
      { name: 'StripLineMat' }, { name: 'LoopMat' }, { name: 'PtsMat' }
    ],
    nodes: [{ name: 'Mixed', mesh: 0 }, { name: 'Points', mesh: 1 }, { name: 'Lines', mesh: 2 }],
    scenes: [{ nodes: [0, 1, 2] }]
  });
  const model = legacyParse(JSON.stringify(doc));
  assert.equal(model.meshes.length, 3);
  const mesh = model.meshes[0];
  assert.equal(mesh.name, 'MixedPrimitives');
  assert.equal(mesh.vertices.length / 4, 24);
  assert.equal(mesh.faces.length, 4);
  // TRIANGLE_STRIP: (0,1,2), (2,1,3); TRIANGLE_FAN: (0,1,2), (0,2,3).
  assert.deepEqual(mesh.faces.map(f => Array.from(f.vertexIndices)), [
    [0, 1, 2], [2, 1, 3], [4, 5, 6], [4, 6, 7]
  ]);
  assert.deepEqual(mesh.faces.map(f => f.material), ['StripMat', 'StripMat', 'FanMat', 'FanMat']);
  assert.equal(mesh.faces[0].textureIndices.length, 0);
  assert.equal(mesh.faces[0].normalIndices.length, 0);
  assert.equal(mesh.faces[0].tangentIndices.length, 0);
  // LINES primitive base=8, LINE_STRIP base=12, LINE_LOOP base=16, POINTS base=20.
  assert.deepEqual(mesh.lines, [
    [8, 9], [10, 11],
    [12, 13, 14],
    [16, 17, 18, 19, 16]
  ]);
  assert.deepEqual(mesh.lineMaterials, ['LinesMat', 'LinesMat', 'StripLineMat', 'LoopMat']);
  assert.deepEqual(mesh.points, [[20], [21], [22]]);
  assert.deepEqual(mesh.pointMaterials, ['PtsMat', 'PtsMat', 'PtsMat']);
  assert.equal(mesh.primitiveInfos.length, 6);
  assert.deepEqual(
    mesh.primitiveInfos.map(p => [p.mode, p.vertexOffset, p.vertexCount, p.material, p.faceCount, p.lineCount, p.pointCount]),
    [
      [5, 0, 4, 'StripMat', 2, 0, 0],
      [6, 4, 4, 'FanMat', 2, 0, 0],
      [1, 8, 4, 'LinesMat', 0, 2, 0],
      [3, 12, 4, 'StripLineMat', 0, 1, 0],
      [2, 16, 4, 'LoopMat', 0, 1, 0],
      [0, 20, 4, 'PtsMat', 0, 0, 3]
    ]
  );
  assert.equal(model.meshes[1].type, 'point');
  assert.equal(model.meshes[1].faces.length, 0);
  assert.deepEqual(model.meshes[1].points, [[0], [1], [2]]);
  assert.equal(model.meshes[2].type, 'line');
  assert.deepEqual(model.meshes[2].lines, [[0, 1, 2]]);
  // Materials survive in the model dictionary even though only non-face primitives use them.
  for (const name of ['StripMat', 'FanMat', 'LinesMat', 'StripLineMat', 'LoopMat', 'PtsMat']) {
    assert.ok(model.materials[name], `missing material ${name}`);
  }
}

// ---------------------------------------------------------------------------
// 4. TRS/matrix nodes, hierarchy, non-uniform scale, mirror, instancing
// ---------------------------------------------------------------------------
{
  const w = makeBinWriter();
  const pos = w.addView(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]));
  const nor = w.addView(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]));
  const tan = w.addView(new Float32Array([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]));
  const idx = w.addView(new Uint16Array([0, 1, 2]));
  const bin = w.bytes();
  const qz90 = [0, 0, Math.SQRT1_2, Math.SQRT1_2];
  const parentLocal = trsMatrix([1, 2, 3], qz90, [2, 1, 0.5]);
  const childLocal = trsMatrix([1, 0, 0], [0, 0, 0, 1], [1, 2, 1]);
  const childWorld = multiplyMat4(childLocal, parentLocal);
  const mirrorMatrix = [
    -1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    5, 0, 0, 1
  ];
  const doc = makeDoc(bin, [pos, nor, tan, idx], [
    makeAccessor(5126, 3, 'VEC3', 0),
    makeAccessor(5126, 3, 'VEC3', 1),
    makeAccessor(5126, 3, 'VEC4', 2),
    makeAccessor(5123, 3, 'SCALAR', 3)
  ], {
    meshes: [{
      name: 'TransformTriangle',
      primitives: [{ attributes: { POSITION: 0, NORMAL: 1, TANGENT: 2 }, indices: 3, material: 0 }]
    }],
    materials: [{ name: 'M' }],
    nodes: [
      { name: 'Parent', translation: [1, 2, 3], rotation: qz90, scale: [2, 1, 0.5], children: [1] },
      { name: 'Child', translation: [1, 0, 0], scale: [1, 2, 1], mesh: 0 },
      { name: 'Mirror', matrix: mirrorMatrix, mesh: 0 }
    ],
    scene: 0,
    scenes: [{ nodes: [0, 2] }]
  });
  const model = legacyParse(JSON.stringify(doc));
  assert.equal(model.meshes.length, 2, 'same glTF mesh instanced by two nodes must produce two meshes');
  assert.equal(model.nodes.length, 3);
  const parentNode = model.nodes[0];
  const childNode = model.nodes[1];
  const mirrorNode = model.nodes[2];
  assert.equal(parentNode.id, '0');
  assert.equal(parentNode.name, 'Parent');
  assert.equal(parentNode.parent, -1);
  assert.equal(parentNode.meshIndex, undefined);
  assert.equal(parentNode.type, 'Node');
  arrayClose(parentNode.localTransform, parentLocal, 1e-5, 'parent local');
  arrayClose(parentNode.worldTransform, parentLocal, 1e-5, 'parent world');
  assert.equal(childNode.parent, 0);
  assert.equal(childNode.meshIndex, 0);
  arrayClose(childNode.localTransform, childLocal, 1e-5, 'child local');
  arrayClose(childNode.worldTransform, childWorld, 1e-5, 'child world');
  arrayClose(childNode.meshWorldTransform, childWorld, 1e-5, 'child meshWorldTransform');
  assert.equal(mirrorNode.parent, -1);
  assert.equal(mirrorNode.meshIndex, 1);
  arrayClose(mirrorNode.localTransform, mirrorMatrix, 1e-6, 'mirror matrix local');
  arrayClose(mirrorNode.worldTransform, mirrorMatrix, 1e-6, 'mirror matrix world');
  arrayClose(mirrorNode.meshWorldTransform, mirrorMatrix, 1e-6, 'mirror meshWorldTransform');

  const bakedChild = model.meshes[0];
  const bakedMirror = model.meshes[1];
  assert.notEqual(bakedChild, bakedMirror);
  assert.notEqual(bakedChild.vertices.buffer, bakedMirror.vertices.buffer, 'instances must not share vertex buffers');
  // Positions transformed by full world matrix.
  for (let v = 0; v < 3; v++) {
    const src = [v === 0 ? 0 : v === 1 ? 1 : 0, v === 2 ? 1 : 0, 0, 1];
    const expected = transformPoint(childWorld, src);
    arrayClose(Array.from(bakedChild.vertices.subarray(v * 4, v * 4 + 3)), expected, 1e-4, `child vertex ${v}`);
  }
  // Normals use inverse-transpose (normalized); tangents use linear part + normalization, w preserved for det>0.
  const expectedChildNormal = normalize3(transformNormal(childWorld, [0, 0, 1]));
  const expectedChildTangent = normalize3([childWorld[0], childWorld[1], childWorld[2]]);
  for (let v = 0; v < 3; v++) {
    arrayClose(Array.from(bakedChild.normals.subarray(v * 3, v * 3 + 3)), expectedChildNormal, 1e-4, `child normal ${v}`);
    arrayClose(Array.from(bakedChild.tangents.subarray(v * 4, v * 4 + 3)), expectedChildTangent, 1e-4, `child tangent ${v}`);
    assert.equal(bakedChild.tangents[v * 4 + 3], 1, 'positive determinant keeps tangent w');
  }
  // Mirror (negative determinant): x -> 5 - x, tangent direction flips, tangent w flips sign.
  arrayClose(bakedMirror.vertices.subarray(0, 12), [5, 0, 0, 1, 4, 0, 0, 1, 5, 1, 0, 1], 1e-5, 'mirror vertices');
  for (let v = 0; v < 3; v++) {
    arrayClose(Array.from(bakedMirror.normals.subarray(v * 3, v * 3 + 3)), [0, 0, 1], 1e-5, `mirror normal ${v}`);
  arrayClose(Array.from(bakedMirror.tangents.subarray(v * 4, v * 4 + 3)), [-1, 0, 0], 1e-5, `mirror tangent ${v}`);
    assert.equal(bakedMirror.tangents[v * 4 + 3], -1, 'negative determinant flips tangent w sign');
  }
  // glTF column-major rotation matrix (Z +90°) is usable directly as a row-vector matrix.
  const rotationDoc = {
    ...doc,
    nodes: [{ name: 'MatrixRot', matrix: [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 5, 0, 0, 1], mesh: 0 }],
    scenes: [{ nodes: [0] }]
  };
  const rotationModel = legacyParse(JSON.stringify(rotationDoc));
  arrayClose(rotationModel.meshes[0].vertices.subarray(4, 12), [5, 1, 0, 1, 4, 0, 0, 1], 1e-5, 'column-major matrix node bake');
  arrayClose(rotationModel.nodes[0].localTransform, [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 5, 0, 0, 1], 1e-6, 'matrix stored row-vector');
}

// ---------------------------------------------------------------------------
// 5. Default scene selection / options.scene / no-scenes traversal
// ---------------------------------------------------------------------------
{
  const w = makeBinWriter();
  const pos = w.addView(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]));
  const idx = w.addView(new Uint16Array([0, 1, 2]));
  const bin = w.bytes();
  const base = {
    asset: { version: '2.0' },
    buffers: [{ byteLength: bin.length }],
    bufferViews: [pos, idx],
    accessors: [makeAccessor(5126, 3, 'VEC3', 0), makeAccessor(5123, 3, 'SCALAR', 1)],
    meshes: [
      { name: 'MeshA', primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] },
      { name: 'MeshB', primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }
    ],
    nodes: [{ name: 'NodeA', mesh: 0 }, { name: 'NodeB', mesh: 1 }],
    scenes: [{ name: 'SceneA', nodes: [0] }, { name: 'SceneB', nodes: [1] }],
    scene: 1
  };
  // Make the buffer resolvable from JSON via data URI by cloning base with an external data URI in a separate path.
  // Here we use GLB so no external URI is required.
  const glb = makeGlb(base, bin);
  const model = legacyParse(glb);
  assert.equal(model.metadata.scene, 1);
  assert.equal(model.metadata.sceneName, 'SceneB');
  assert.deepEqual(model.metadata.sceneRoots, [1]);
  assert.equal(model.meshes.length, 1);
  assert.equal(model.meshes[0].name, 'MeshB');
  assert.equal(model.nodes[0].meshIndex, undefined);
  assert.equal(model.nodes[1].meshIndex, 0);
  assert.deepEqual(model.metadata.uninstantiatedMeshIndices, [0]);
  assert.deepEqual(model.metadata.nonSceneNodeIndices, [0]);
  assert.deepEqual(model.metadata.scenes.map(s => s.name), ['SceneA', 'SceneB']);

  const overrideA = legacyParse(glb, { scene: 0 });
  assert.equal(overrideA.metadata.scene, 0);
  assert.equal(overrideA.meshes.length, 1);
  assert.equal(overrideA.meshes[0].name, 'MeshA');
  assert.equal(overrideA.nodes[0].meshIndex, 0);
  const overrideName = legacyParse(glb, { scene: 'SceneB' });
  assert.equal(overrideName.metadata.scene, 1);
  assert.equal(overrideName.meshes[0].name, 'MeshB');
  expectThrow(() => legacyParse(glb, { scene: 3 }), /scene/, 'out-of-range options.scene');
  expectThrow(() => legacyParse(glb, { scene: 'NoSuchScene' }), /未找到/, 'unknown options.scene name');

  const noScenes = { ...base };
  delete noScenes.scene;
  delete noScenes.scenes;
  const allRoots = legacyParse(makeGlb(noScenes, bin));
  assert.equal(allRoots.metadata.scene, null);
  assert.deepEqual(allRoots.metadata.sceneRoots, [0, 1]);
  assert.deepEqual(allRoots.meshes.map(m => m.name), ['MeshA', 'MeshB']);
  assert.equal(allRoots.nodes[0].meshIndex, 0);
  assert.equal(allRoots.nodes[1].meshIndex, 1);

  // Scene 0 is used when `scene` is omitted but scenes[] exists.
  const noDefaultScene = { ...base };
  delete noDefaultScene.scene;
  const firstScene = legacyParse(makeGlb(noDefaultScene, bin));
  assert.equal(firstScene.metadata.scene, 0);
  assert.equal(firstScene.meshes[0].name, 'MeshA');
}

// ---------------------------------------------------------------------------
// 6. Morph targets and per-node weights/instances
// ---------------------------------------------------------------------------
{
  const w = makeBinWriter();
  const pos = w.addView(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]));
  const idx = w.addView(new Uint16Array([0, 1, 2]));
  const t0p = w.addView(new Float32Array([1, 0, 0, 0, 2, 0, 0, 0, 3]));
  const t0n = w.addView(new Float32Array([0, 0, 0.5, 0, 0, 0.5, 0, 0, 0.5]));
  const t0t = w.addView(new Float32Array([0, 1, 0, 0.5, 0, 1, 0, 0.5, 0, 1, 0, 0.5]));
  const t1p = w.addView(new Float32Array([-1, 0, 0, 0, -2, 0, 0, 0, -3]));
  const t1t = w.addView(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1])); // glTF morph TANGENT is VEC3
  const bin = w.bytes();
  const doc = makeDoc(bin, [pos, idx, t0p, t0n, t0t, t1p, t1t], [
    makeAccessor(5126, 3, 'VEC3', 0),
    makeAccessor(5123, 3, 'SCALAR', 1),
    makeAccessor(5126, 3, 'VEC3', 2),
    makeAccessor(5126, 3, 'VEC3', 3),
    makeAccessor(5126, 3, 'VEC4', 4),
    makeAccessor(5126, 3, 'VEC3', 5),
    makeAccessor(5126, 3, 'VEC3', 6)
  ], {
    meshes: [{
      name: 'MorphMesh',
      weights: [0.25, 0.75],
      extras: { targetNames: ['Smile', 'Blink'] },
      primitives: [{
        attributes: { POSITION: 0 },
        indices: 1,
        targets: [{ POSITION: 2, NORMAL: 3, TANGENT: 4 }, { POSITION: 5, TANGENT: 6 }]
      }]
    }],
    nodes: [
      { name: 'MorphA', mesh: 0, translation: [10, 0, 0], weights: [0.4, 0.6] },
      { name: 'MorphB', mesh: 0, translation: [20, 0, 0] }
    ],
    scenes: [{ nodes: [0, 1] }]
  });
  const model = legacyParse(JSON.stringify(doc));
  assert.equal(model.meshes.length, 2);
  const a = model.meshes[0];
  const b = model.meshes[1];
  assert.notEqual(a.morphTargets, b.morphTargets);
  assert.notEqual(a.morphTargets[0].positions, b.morphTargets[0].positions);
  assert.equal(a.morphTargets.length, 2);
  assert.deepEqual(a.morphTargets.map(t => t.name), ['Smile', 'Blink']);
  assert.deepEqual(a.morphTargets.map(t => t.channel), ['Smile', 'Blink']);
  arrayClose(a.morphTargets.map(t => t.weight), [0.4, 0.6], 1e-6, 'node weights override');
  arrayClose(b.morphTargets.map(t => t.weight), [0.25, 0.75], 1e-6, 'mesh default weights');
  arrayClose(a.morphTargets[0].positions, [1, 0, 0, 0, 2, 0, 0, 0, 3], 1e-6, 'morph positions not translated');
  arrayClose(a.morphTargets[0].normals, [0, 0, 0.5, 0, 0, 0.5, 0, 0, 0.5], 1e-6, 'morph normals');
  arrayClose(a.morphTargets[0].tangents, [0, 1, 0, 0.5, 0, 1, 0, 0.5, 0, 1, 0, 0.5], 1e-6, 'morph tangents');
  assert.equal(a.morphTargets[1].normals, undefined);
  arrayClose(a.morphTargets[1].tangents, [0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0], 1e-6, 'glTF VEC3 morph tangent expanded to xyzw (w delta 0)');
  arrayClose(a.vertices.subarray(0, 4), [10, 0, 0, 1], 1e-6, 'instance A position');
  arrayClose(b.vertices.subarray(0, 4), [20, 0, 0, 1], 1e-6, 'instance B position');
  arrayClose(b.morphTargets[0].positions, [1, 0, 0, 0, 2, 0, 0, 0, 3], 1e-6, 'instance B morph positions');
}

// ---------------------------------------------------------------------------
// 7. Skinning + multi-animation (LINEAR / STEP / CUBICSPLINE), merged timelines,
//    joint keyframes vs non-joint nodeKeyframes vs morphWeightTracks
// ---------------------------------------------------------------------------
{
  const w = makeBinWriter();
  const bufferViews = [];
  const accessors = [];
  const addFloatAccessor = (values, type, count, extra = {}) => {
    const comps = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 }[type];
    assert.equal(values.length, count * comps, 'bad fixture construction');
    const viewIndex = bufferViews.length;
    bufferViews.push(w.addView(new Float32Array(values)));
    const accIndex = accessors.length;
    accessors.push(makeAccessor(5126, count, type, viewIndex, extra));
    return accIndex;
  };
  const pos = addFloatAccessor([0, 0, 0, 1, 0, 0, 0, 1, 0], 'VEC3', 3);
  const idxView = w.addView(new Uint16Array([0, 1, 2]));
  const idxViewIndex = bufferViews.length;
  bufferViews.push(idxView);
  const idx = accessors.length;
  accessors.push(makeAccessor(5123, 3, 'SCALAR', idxViewIndex));
  const jointsView = w.addView(new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0]));
  bufferViews.push(jointsView);
  const jointsAcc = accessors.length;
  accessors.push(makeAccessor(5121, 3, 'VEC4', bufferViews.length - 1));
  const weightsView = w.addView(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]));
  bufferViews.push(weightsView);
  const weightsAcc = accessors.length;
  accessors.push(makeAccessor(5126, 3, 'VEC4', bufferViews.length - 1));
  const morph0 = addFloatAccessor([0, 0, 1, 0, 1, 0, 0, 0, 1], 'VEC3', 3);
  const morph1 = addFloatAccessor([1, 0, 0, 0, 0, 1, 0, 1, 0], 'VEC3', 3);
  const ibmAcc = addFloatAccessor([
    1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
    1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -1, 0, 0, 1
  ], 'MAT4', 2);

  const inTrans1 = addFloatAccessor([0, 2], 'SCALAR', 2);
  const outTrans1 = addFloatAccessor([0, 0, 0, 10, 0, 0], 'VEC3', 2);
  const inRot1 = addFloatAccessor([0, 1, 2], 'SCALAR', 3);
  const outRot1 = addFloatAccessor([
    0, 0, 0, 1,
    0, 0, Math.SQRT1_2, Math.SQRT1_2,
    0, 0, 1, 0
  ], 'VEC4', 3);
  const inScale1 = addFloatAccessor([0, 0.5], 'SCALAR', 2);
  const outScale1 = addFloatAccessor([1, 1, 1, 3, 1, 1], 'VEC3', 2);
  const inTrans2 = addFloatAccessor([0, 1], 'SCALAR', 2);
  const outTrans2 = addFloatAccessor([0, 0, 0, 4, 0, 0], 'VEC3', 2);
  const inScale2 = addFloatAccessor([0, 0.5, 1], 'SCALAR', 3);
  const outScale2 = addFloatAccessor([1, 1, 1, 2, 2, 2, 3, 3, 3], 'VEC3', 3);
  const inRot2 = addFloatAccessor([0, 0.25, 1], 'SCALAR', 3);
  const outRot2 = addFloatAccessor([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1], 'VEC4', 3);
  const inRoot = addFloatAccessor([0, 0.5, 1], 'SCALAR', 3);
  const outRoot = addFloatAccessor([0, 0, 0, 0, 2, 0, 0, 4, 0], 'VEC3', 3);
  const inWeights = addFloatAccessor([0, 1, 2], 'SCALAR', 3);
  const outWeights = addFloatAccessor([0, 0, 0.5, 1, 1, 0], 'SCALAR', 6);
  const inCubic = addFloatAccessor([0, 1], 'SCALAR', 2);
  const outCubicTrans = addFloatAccessor([
    0, 0, 0, 0, 0, 0, 2, 0, 0,
    0, 0, 0, 2, 0, 0, 0, 0, 0
  ], 'VEC3', 6);
  const outCubicRot = addFloatAccessor([
    0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0.5, 0,
    0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0
  ], 'VEC4', 6);
  const inCubicScale = addFloatAccessor([0, 0.5, 1], 'SCALAR', 3);
  const outCubicScale = addFloatAccessor([1, 1, 1, 1, 1, 1, 1, 1, 1], 'VEC3', 3);
  const inCubicMorph = addFloatAccessor([0, 1], 'SCALAR', 2);
  const outCubicMorph = addFloatAccessor([
    0, 0, 0, 0, 0, 0,
    0, 0, 1, 0.5, 0, 0
  ], 'SCALAR', 12);
  const inCubicMorphTRS = addFloatAccessor([0, 0.5, 1], 'SCALAR', 3);
  const outCubicMorphTRS = addFloatAccessor([0, 0, 0, 0, 0, 0, 0, 0, 0], 'VEC3', 3);
  const bin = w.bytes();

  const doc = makeDoc(bin, bufferViews, accessors, {
    meshes: [{
      name: 'SkinnedMorphMesh',
      weights: [0, 0],
      extras: { targetNames: ['Open', 'Wide'] },
      primitives: [{
        attributes: { POSITION: pos, JOINTS_0: jointsAcc, WEIGHTS_0: weightsAcc },
        indices: idx,
        targets: [{ POSITION: morph0 }, { POSITION: morph1 }]
      }]
    }],
    nodes: [
      { name: 'RigRoot', children: [1, 3] },
      { name: 'BoneA', children: [2] },
      { name: 'BoneB', translation: [1, 0, 0] },
      {
        name: 'CubicNode',
        translation: [10, 0, 0],
        rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2],
        scale: [2, 3, 4]
      },
      { name: 'MorphNode', mesh: 0, skin: 0 }
    ],
    scenes: [{ nodes: [0, 4] }],
    skins: [{ name: 'Rig', inverseBindMatrices: ibmAcc, joints: [1, 2] }],
    animations: [
      {
        name: 'MoveAndSpin',
        samplers: [
          { input: inTrans1, output: outTrans1, interpolation: 'LINEAR' },
          { input: inRot1, output: outRot1, interpolation: 'LINEAR' },
          { input: inScale1, output: outScale1, interpolation: 'LINEAR' },
          { input: inTrans2, output: outTrans2, interpolation: 'LINEAR' },
          { input: inScale2, output: outScale2, interpolation: 'STEP' },
          { input: inRot2, output: outRot2, interpolation: 'LINEAR' },
          { input: inRoot, output: outRoot, interpolation: 'LINEAR' },
          { input: inWeights, output: outWeights, interpolation: 'LINEAR' }
        ],
        channels: [
          { sampler: 0, target: { node: 1, path: 'translation' } },
          { sampler: 1, target: { node: 1, path: 'rotation' } },
          { sampler: 2, target: { node: 1, path: 'scale' } },
          { sampler: 3, target: { node: 2, path: 'translation' } },
          { sampler: 4, target: { node: 2, path: 'scale' } },
          { sampler: 5, target: { node: 2, path: 'rotation' } },
          { sampler: 6, target: { node: 0, path: 'translation' } },
          { sampler: 7, target: { node: 4, path: 'weights' } }
        ]
      },
      {
        name: 'Cubic',
        samplers: [
          { input: inCubic, output: outCubicTrans, interpolation: 'CUBICSPLINE' },
          { input: inCubic, output: outCubicRot, interpolation: 'CUBICSPLINE' },
          { input: inCubicScale, output: outCubicScale, interpolation: 'LINEAR' }
        ],
        channels: [
          { sampler: 0, target: { node: 3, path: 'translation' } },
          { sampler: 1, target: { node: 3, path: 'rotation' } },
          { sampler: 2, target: { node: 3, path: 'scale' } }
        ]
      },
      {
        name: 'CubicMorph',
        samplers: [
          { input: inCubicMorph, output: outCubicMorph, interpolation: 'CUBICSPLINE' },
          { input: inCubicMorphTRS, output: outCubicMorphTRS, interpolation: 'LINEAR' }
        ],
        channels: [
          { sampler: 0, target: { node: 4, path: 'weights' } },
          { sampler: 1, target: { node: 4, path: 'translation' } }
        ]
      },
      {
        name: 'RestFallback',
        samplers: [{ input: inRoot, output: outRoot, interpolation: 'LINEAR' }],
        channels: [{ sampler: 0, target: { node: 3, path: 'translation' } }]
      }
    ]
  });
  const model = legacyParse(JSON.stringify(doc));
  assert.equal(model.meshes.length, 1);
  const modelMesh = model.meshes[0];
  assert.equal(modelMesh.skin.joints.length, 2);
  assert.equal(modelMesh.skin.joints[0].name, 'BoneA');
  assert.equal(modelMesh.skin.joints[1].name, 'BoneB');
  assert.deepEqual(Array.from(modelMesh.skin.jointOffsets), [0, 4, 8, 12]);
  arrayClose(modelMesh.skin.jointIndices, [0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0]);
  arrayClose(modelMesh.skin.jointWeights, [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]);
  const skinning = model.skinningData;
  assert.deepEqual(skinning.boneNames, ['BoneA', 'BoneB']);
  assert.deepEqual(Array.from(skinning.skeletonHierarchy), [-1, 0]);
  assert.deepEqual(Array.from(skinning.bindPose), [
    1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
    1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 1
  ]);
  assert.deepEqual(Array.from(skinning.inverseBindPose), [
    1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
    1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -1, 0, 0, 1
  ]);
  assert.equal(model.nodes[1].jointIndex, 0);
  assert.equal(model.nodes[2].jointIndex, 1);
  assert.equal(model.nodes[2].parent, 1);
  assert.equal(model.nodes[4].meshIndex, 0);
  assert.equal(model.nodes[4].worldTransform[12], 0);
  assert.equal(model.nodes[4].meshWorldTransform[12], 0);

  assert.deepEqual(Object.keys(model.animationClips), ['MoveAndSpin', 'Cubic', 'CubicMorph', 'RestFallback']);
  assert.equal(model.animationClips, skinning.animationClips);

  const move = model.animationClips.MoveAndSpin;
  assert.equal(move.name, 'MoveAndSpin');
  assert.equal(move.duration, 2);
  const bone0Keys = move.keyframes.filter(k => k.boneIndex === 0).sort((a, b) => a.time - b.time);
  assert.deepEqual(bone0Keys.map(k => k.time), [0, 0.5, 1, 2]);
  for (const key of bone0Keys) assert.ok(key.transform instanceof Float32Array && key.transform.length === 16);
  arrayClose(bone0Keys[0].transform, IDENTITY, 1e-5, 'Move bone0 t=0');
  const q45 = [0, 0, Math.sin(Math.PI / 8), Math.cos(Math.PI / 8)];
  arrayClose(bone0Keys[1].transform, trsMatrix([2.5, 0, 0], q45, [3, 1, 1]), 1e-4, 'Move bone0 t=0.5 slerp + merged scale/translation');
  arrayClose(bone0Keys[2].transform, trsMatrix([5, 0, 0], [0, 0, Math.SQRT1_2, Math.SQRT1_2], [3, 1, 1]), 1e-4, 'Move bone0 t=1');
  arrayClose(bone0Keys[3].transform, trsMatrix([10, 0, 0], [0, 0, 1, 0], [3, 1, 1]), 1e-4, 'Move bone0 t=2');
  // Quaternion slerp must stay normalized (matrix rotation columns orthonormal).
  const t45 = bone0Keys[1].transform;
  close(Math.hypot(t45[0], t45[1], t45[2]), 3, 1e-4, 'scaled rotation row length');
  close(t45[0] * t45[4] + t45[1] * t45[5] + t45[2] * t45[6], 0, 1e-4, 'rotation row orthogonal');

  const bone1Keys = move.keyframes.filter(k => k.boneIndex === 1).sort((a, b) => a.time - b.time);
  assert.deepEqual(bone1Keys.map(k => k.time), [0, 0.25, 0.5, 1]);
  arrayClose(bone1Keys[1].transform, trsMatrix([1, 0, 0], [0, 0, 0, 1], [1, 1, 1]), 1e-5, 'STEP scale holds 1 at t=0.25');
  arrayClose(bone1Keys[2].transform, trsMatrix([2, 0, 0], [0, 0, 0, 1], [2, 2, 2]), 1e-5, 'STEP scale 2 at t=0.5');
  arrayClose(bone1Keys[3].transform, trsMatrix([4, 0, 0], [0, 0, 0, 1], [3, 3, 3]), 1e-5, 'STEP scale 3 at t=1');
  // Non-joint RigRoot goes to nodeKeyframes.
  assert.ok(move.nodeKeyframes);
  assert.equal(move.nodeKeyframes.length, 3);
  assert.deepEqual(move.nodeKeyframes.map(k => [k.nodeIndex, k.time]), [[0, 0], [0, 0.5], [0, 1]]);
  arrayClose(move.nodeKeyframes.map(k => k.transform[13]), [0, 2, 4], 1e-5, 'nodeKeyframes translation');
  // Morph weights merged at their own channel times (node 4 has no TRS channels in this clip).
  assert.equal(move.morphWeightTracks.length, 2);
  assert.deepEqual(move.morphWeightTracks.map(t => t.channel), ['Open', 'Wide']);
  assert.deepEqual(move.morphWeightTracks[0].keyframes.map(k => [k.time, k.weight]), [[0, 0], [1, 0.5], [2, 1]]);
  assert.deepEqual(move.morphWeightTracks[1].keyframes.map(k => [k.time, k.weight]), [[0, 0], [1, 1], [2, 0]]);
  assert.equal(move.morphWeightTracks[0].nodeIndex, 4);
  assert.equal(move.morphWeightTracks[0].targetIndex, 0);
  assert.equal(move.morphWeightTracks[1].targetIndex, 1);

  const cubic = model.animationClips.Cubic;
  assert.equal(cubic.duration, 1);
  assert.equal(cubic.keyframes.length, 0);
  assert.equal(cubic.nodeKeyframes.length, 3);
  assert.deepEqual(cubic.nodeKeyframes.map(k => [k.nodeIndex, k.time]), [[3, 0], [3, 0.5], [3, 1]]);
  const cubicMid = cubic.nodeKeyframes[1].transform;
  // Hermite with h00=.5, h10=.125, h01=.5, h11=-.125, dt=1: x=.125*2 + .5*2 = 1.25.
  // Rotation Hermite raw q=(0,0,.5625,.5), normalized; matrix columns must stay orthonormal.
  arrayClose(cubicMid, trsMatrix([1.25, 0, 0], [0, 0, 0.5625, 0.5], [1, 1, 1]), 1e-4, 'CUBICSPLINE translation+rotation at t=0.5');
  arrayClose(cubic.nodeKeyframes[2].transform, trsMatrix([2, 0, 0], [0, 0, 1, 0], [1, 1, 1]), 1e-4, 'CUBICSPLINE endpoint t=1');

  const cubicMorph = model.animationClips.CubicMorph;
  assert.equal(cubicMorph.duration, 1);
  assert.equal(cubicMorph.morphWeightTracks.length, 2);
  assert.deepEqual(cubicMorph.morphWeightTracks[0].keyframes.map(k => k.time), [0, 0.5, 1]);
  arrayClose(cubicMorph.morphWeightTracks[0].keyframes.map(k => k.weight), [0, 0.5, 1], 1e-5, 'CUBICSPLINE weights target0');
  arrayClose(cubicMorph.morphWeightTracks[1].keyframes.map(k => k.weight), [0, 0.25, 0.5], 1e-5, 'CUBICSPLINE weights target1');
  // Node 4 also gets transform keyframes because this clip has a translation channel on it.
  assert.deepEqual(cubicMorph.nodeKeyframes.map(k => [k.nodeIndex, k.time]), [[4, 0], [4, 0.5], [4, 1]]);

  const restFallback = model.animationClips.RestFallback;
  assert.equal(restFallback.duration, 1);
  assert.equal(restFallback.keyframes.length, 0);
  assert.deepEqual(restFallback.nodeKeyframes.map(k => [k.nodeIndex, k.time]), [[3, 0], [3, 0.5], [3, 1]]);
  arrayClose(
    restFallback.nodeKeyframes[0].transform,
    trsMatrix([0, 0, 0], [0, 0, Math.SQRT1_2, Math.SQRT1_2], [2, 3, 4]),
    1e-4,
    'unanimated rotation/scale fall back to node rest TRS'
  );
  arrayClose(
    restFallback.nodeKeyframes[1].transform,
    trsMatrix([0, 2, 0], [0, 0, Math.SQRT1_2, Math.SQRT1_2], [2, 3, 4]),
    1e-4,
    'partial translation channel keeps rest rotation/scale'
  );

  // core AnimationSampler consumes joint keyframes and interpolates between them.
  const sampler = new AnimationSampler(move, 2);
  const quarter = sampler.sample(0.25, false).get(0);
  close(quarter.m41, 1.25, 1e-4, 'AnimationSampler interpolated bone0 m41');
  const half = sampler.sample(0.5, false).get(0);
  close(half.m41, 2.5, 1e-4, 'AnimationSampler keyed bone0 m41');
}

// ---------------------------------------------------------------------------
// 8. External resources, data URIs, parse() sync resolution, load() fetch/loader/baseUrl
// ---------------------------------------------------------------------------
{
  const w = makeBinWriter();
  const posView = w.addView(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]));
  const idxView = w.addView(new Uint16Array([0, 1, 2]));
  const geoBin = w.bytes();
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7]);

  const makeExternalDoc = (bufferUri, imageUri) => ({
    asset: { version: '2.0', generator: 'external-fixture' },
    buffers: [{ uri: bufferUri, byteLength: geoBin.length }],
    bufferViews: [posView, idxView],
    accessors: [
      makeAccessor(5126, 3, 'VEC3', 0),
      makeAccessor(5123, 3, 'SCALAR', 1)
    ],
    images: [imageUri === undefined ? { name: 'embedded', bufferView: 0, mimeType: 'image/png' } : { uri: imageUri, name: 'Albedo' }],
    samplers: [{ wrapS: 33648, wrapT: 10497, minFilter: 9987, magFilter: 9728 }],
    textures: [{ source: 0, sampler: 0 }],
    materials: [{
      name: 'ExtMat',
      pbrMetallicRoughness: {
        baseColorFactor: [0.5, 0.25, 0.75, 0.5],
        metallicFactor: 0.2,
        roughnessFactor: 0.4,
        baseColorTexture: { index: 0 }
      }
    }],
    meshes: [{ name: 'ExtMesh', primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }] }],
    nodes: [{ name: 'ExtNode', mesh: 0 }],
    scenes: [{ nodes: [0] }]
  });

  const externalDoc = makeExternalDoc('geo.bin', 'textures/tex.png');
  const externalJson = JSON.stringify(externalDoc);
  expectThrow(() => legacyParse(externalJson), /无法加载|geo\.bin|同步解析/, 'parse missing external buffer');
  expectThrow(
    () => legacyParse(externalJson, { resources: { 'geo.bin': geoBin } }),
    /tex\.png|无法加载|同步解析/,
    'parse missing external image'
  );
  const parsed = legacyParse(externalJson, {
    baseUrl: 'https://example.test/models/model.gltf',
    resources: {
      'geo.bin': geoBin,
      'textures/tex.png': png
    }
  });
  assert.equal(parsed.format, 'gltf');
  assert.equal(parsed.metadata.baseUrl, 'https://example.test/models/model.gltf');
  const parsedMat = parsed.materials.ExtMat;
  arrayClose([parsedMat.diffuse.x, parsedMat.diffuse.y, parsedMat.diffuse.z], [0.5, 0.25, 0.75], 1e-6);
  assert.equal(parsedMat.opacity, 0.5);
  assert.equal(parsedMat.metallic, 0.2);
  assert.equal(parsedMat.roughness, 0.4);
  assert.equal(parsedMat.diffuseMap.file, 'textures/tex.png');
  assert.equal(parsedMat.diffuseMap.embeddedContent, undefined, 'external image path belongs in file, not embeddedContent');
  assert.ok(parsedMat.diffuseMap.externalContent instanceof Uint8Array);
  assert.deepEqual(Array.from(parsedMat.diffuseMap.externalContent), Array.from(png));
  assert.equal(parsedMat.diffuseMap.resolvedUri, 'https://example.test/models/textures/tex.png');
  assert.equal(parsedMat.diffuseMap.uvSet, 'TEXCOORD_0');
  assert.equal(parsedMat.diffuseMap.wrapModeU, 'MirroredRepeat');
  assert.equal(parsedMat.diffuseMap.wrapModeV, 'Repeat');
  assert.equal(parsedMat.diffuseMap.wrapS, 33648);
  assert.equal(parsedMat.diffuseMap.minFilter, 9987);
  assert.equal(parsedMat.diffuseMap.magFilter, 9728);
  assert.equal(parsedMat.diffuseMap.options.minFilter, 9987);
  assert.equal(parsedMat.diffuseMap.sampler.wrapS, 33648);
  assert.equal(parsedMat.textures.length, 1);

  // options.resources may be keyed by baseUrl-resolved relative path.
  const relativeResolved = legacyParse(externalJson, {
    baseUrl: 'mem/models/model.gltf',
    resources: {
      'mem/models/geo.bin': geoBin,
      'mem/models/textures/tex.png': png
    }
  });
  assert.equal(relativeResolved.meshes[0].faces.length, 1);
  assert.equal(relativeResolved.materials.ExtMat.diffuseMap.resolvedUri, 'mem/models/textures/tex.png');

  // options.resolveResource receives URI + context.baseUrl.
  const resolverCalls = [];
  const resolvedByCallback = legacyParse(externalJson, {
    baseUrl: 'callback://folder/model.gltf',
    resolveResource(uri, context) {
      resolverCalls.push([uri, context.baseUrl, context.format, context.binary]);
      if (uri === 'geo.bin') return geoBin;
      if (uri === 'textures/tex.png') return png;
      return null;
    }
  });
  assert.equal(resolvedByCallback.meshes[0].faces.length, 1);
  assert.ok(resolverCalls.some(call => call[0] === 'geo.bin' && call[1] === 'callback://folder/model.gltf' && call[3] === true));
  assert.ok(resolverCalls.some(call => call[0] === 'textures/tex.png' && call[1] === 'callback://folder/model.gltf'));

  // Data URI buffer + data URI image: embedded bytes must land in embeddedContent.
  const dataDoc = makeExternalDoc(dataUri(geoBin), dataUri(png, 'image/png'));
  const fromDataUri = legacyParse(JSON.stringify(dataDoc));
  const dataMat = fromDataUri.materials.ExtMat;
  assert.ok(dataMat.diffuseMap.embeddedContent instanceof Uint8Array);
  assert.deepEqual(Array.from(dataMat.diffuseMap.embeddedContent), Array.from(png));
  assert.equal(dataMat.diffuseMap.externalContent, undefined);
  assert.match(dataMat.diffuseMap.file, /Albedo/);
  assert.equal(dataMat.diffuseMap.mimeType, 'image/png');
  assert.equal(fromDataUri.meshes[0].faces.length, 1);

  // load(url) with injectable fetch; external base resolves from main file URL.
  const mainUrl = 'https://fixture.test/models/model.gltf';
  const fetched = [];
  const fetchMap = new Map([
    [mainUrl, new TextEncoder().encode(externalJson).buffer],
    ['https://fixture.test/models/geo.bin', geoBin.slice().buffer],
    ['https://fixture.test/models/textures/tex.png', png.slice().buffer]
  ]);
  const fakeFetch = async (url) => {
    fetched.push(String(url));
    const data = fetchMap.get(String(url));
    if (!data) return { ok: false, status: 404, statusText: 'Not Found', arrayBuffer: async () => new ArrayBuffer(0), text: async () => '' };
    return {
      ok: true, status: 200, statusText: 'OK',
      arrayBuffer: async () => data.slice(0),
      text: async () => new TextDecoder().decode(data)
    };
  };
  const loaded = await legacyLoad(mainUrl, { fetch: fakeFetch });
  assert.equal(loaded.name, 'model.gltf');
  assert.equal(loaded.metadata.baseUrl, mainUrl);
  assert.equal(loaded.format, 'gltf');
  assert.equal(loaded.meshes[0].faces.length, 1);
  assert.equal(loaded.materials.ExtMat.diffuseMap.file, 'textures/tex.png');
  assert.deepEqual(Array.from(loaded.materials.ExtMat.diffuseMap.externalContent), Array.from(png));
  assert.deepEqual(new Set(fetched), new Set([
    mainUrl,
    'https://fixture.test/models/geo.bin',
    'https://fixture.test/models/textures/tex.png'
  ]));

  // Missing external image over load() must reject clearly.
  await expectReject(
    legacyLoad(mainUrl, {
      fetch: async (url) => {
        if (String(url).endsWith('tex.png')) {
          return { ok: false, status: 404, statusText: 'Not Found' };
        }
        const data = fetchMap.get(String(url));
        if (!data) return { ok: false, status: 404, statusText: 'Not Found' };
        return { ok: true, status: 200, statusText: 'OK', arrayBuffer: async () => data.slice(0), text: async () => new TextDecoder().decode(data) };
      }
    }),
    /tex\.png|无法加载/,
    'load missing external image'
  );

  // baseUrl directory + relative main URL.
  const dirFetched = [];
  const dirFetch = async (url) => {
    const s = String(url);
    dirFetched.push(s);
    const rel = s.replace('https://cdn.test/dir/', '');
    const data = rel === 'model.gltf' ? new TextEncoder().encode(externalJson).buffer
      : rel === 'geo.bin' ? geoBin.slice().buffer
      : rel === 'textures/tex.png' ? png.slice().buffer : undefined;
    if (!data) return { ok: false, status: 404, statusText: 'Not Found' };
    return { ok: true, status: 200, statusText: 'OK', arrayBuffer: async () => data.slice(0), text: async () => new TextDecoder().decode(data) };
  };
  const loadedRelative = await legacyLoad('model.gltf', { baseUrl: 'https://cdn.test/dir/', fetch: dirFetch });
  assert.equal(loadedRelative.name, 'model.gltf');
  assert.equal(loadedRelative.materials.ExtMat.diffuseMap.resolvedUri, 'https://cdn.test/dir/textures/tex.png');
  assert.deepEqual(new Set(dirFetched), new Set([
    'https://cdn.test/dir/model.gltf',
    'https://cdn.test/dir/geo.bin',
    'https://cdn.test/dir/textures/tex.png'
  ]));

  // resourceLoader receives baseUrl = main document URL for dependencies.
  const loaderCalls = [];
  const customLoaded = await legacyLoad('https://loader.test/a/model.gltf', {
    resourceLoader(uri, context) {
      loaderCalls.push([uri, context.baseUrl, context.binary]);
      const main = 'https://loader.test/a/model.gltf';
      if (uri === main) return new TextEncoder().encode(externalJson);
      const resolved = context.baseUrl ? new URL(uri, context.baseUrl).href : uri;
      if (resolved === 'https://loader.test/a/geo.bin') return geoBin;
      if (resolved === 'https://loader.test/a/textures/tex.png') return png;
      return null;
    }
  });
  assert.equal(customLoaded.meshes[0].faces.length, 1);
  assert.ok(loaderCalls.some(call => call[0] === 'geo.bin' && call[1] === 'https://loader.test/a/model.gltf' && call[2] === true));
  assert.ok(loaderCalls.some(call => call[0] === 'textures/tex.png' && call[1] === 'https://loader.test/a/model.gltf'));

  // options.resources can satisfy load() completely (no fetch).
  let fetchCalled = false;
  const resourceLoaded = await legacyLoad('https://res.test/model.gltf', {
    resources: {
      'https://res.test/model.gltf': externalJson,
      'https://res.test/geo.bin': geoBin,
      'https://res.test/textures/tex.png': png
    },
    fetch: async () => { fetchCalled = true; throw new Error('fetch must not be called'); }
  });
  assert.equal(fetchCalled, false);
  assert.equal(resourceLoaded.meshes[0].faces.length, 1);
  await expectReject(legacyLoad('https://res.test/missing.gltf', { resources: {} }), /无法加载主文件|missing\.gltf/, 'load missing main file');
}

// ---------------------------------------------------------------------------
// 9. Multi-UV sets, samplers, common material extensions/metadata
// ---------------------------------------------------------------------------
{
  const w = makeBinWriter();
  const pos = w.addView(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]));
  const uv0 = w.addView(new Float32Array([0, 0, 1, 0, 0, 1]));
  const uv1 = w.addView(new Float32Array([0.1, 0.2, 0.3, 0.4, 0.5, 0.6]));
  const idx = w.addView(new Uint16Array([0, 1, 2]));
  const bin = w.bytes();
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7]);
  const doc = makeDoc(bin, [pos, uv0, uv1, idx], [
    makeAccessor(5126, 3, 'VEC3', 0),
    makeAccessor(5126, 3, 'VEC2', 1),
    makeAccessor(5126, 3, 'VEC2', 2),
    makeAccessor(5123, 3, 'SCALAR', 3)
  ], {
    asset: { version: '2.0', generator: 'material-ext' },
    extensionsUsed: [
      'KHR_materials_unlit', 'KHR_materials_emissive_strength', 'KHR_materials_clearcoat',
      'KHR_materials_ior', 'KHR_texture_transform'
    ],
    extensionsRequired: ['KHR_materials_unlit', 'KHR_materials_emissive_strength'],
    images: [{ name: 'Pixel', uri: dataUri(png, 'image/png') }],
    samplers: [
      { wrapS: 10497, wrapT: 33648, minFilter: 9986, magFilter: 9729, name: 'SamplerA' }
    ],
    textures: [{ source: 0, sampler: 0, name: 'TexA' }],
    materials: [{
      name: 'ExtMat',
      pbrMetallicRoughness: {
        baseColorFactor: [0.2, 0.3, 0.4, 0.5],
        metallicFactor: 0.7,
        roughnessFactor: 0.6,
        baseColorTexture: {
          index: 0,
          texCoord: 0,
          extensions: {
            KHR_texture_transform: {
              offset: [0.1, 0.2],
              scale: [2, 3],
              rotation: 0.25,
              texCoord: 1
            }
          }
        },
        metallicRoughnessTexture: { index: 0 }
      },
      normalTexture: { index: 0, scale: 0.5 },
      occlusionTexture: { index: 0, strength: 0.75 },
      emissiveTexture: { index: 0 },
      emissiveFactor: [1, 0.5, 0.25],
      alphaMode: 'MASK',
      alphaCutoff: 0.25,
      doubleSided: true,
      extensions: {
        KHR_materials_unlit: {},
        KHR_materials_emissive_strength: { emissiveStrength: 4 },
        KHR_materials_clearcoat: { clearcoatFactor: 0.8, clearcoatRoughnessFactor: 0.2 },
        KHR_materials_ior: { ior: 1.4 }
      }
    }],
    meshes: [{
      name: 'UVTriangle',
      primitives: [{
        attributes: { POSITION: 0, TEXCOORD_0: 1, TEXCOORD_1: 2 },
        indices: 3,
        material: 0
      }]
    }],
    nodes: [{ name: 'UVNode', mesh: 0 }],
    scenes: [{ nodes: [0] }]
  });
  const model = legacyParse(JSON.stringify(doc));
  assert.deepEqual(model.metadata.extensionsUsed, doc.extensionsUsed);
  assert.deepEqual(model.metadata.extensionsRequired, doc.extensionsRequired);
  const mesh = model.meshes[0];
  arrayClose(mesh.textureCoordinates, [0, 0, 1, 0, 0, 1]);
  assert.equal(mesh.uvSetName, 'TEXCOORD_0');
  assert.equal(mesh.uvSets.length, 2);
  assert.equal(mesh.uvSets[0].name, 'TEXCOORD_0');
  assert.equal(mesh.uvSets[1].name, 'TEXCOORD_1');
  assert.equal(mesh.uvSets[0].textureCoordinates, mesh.textureCoordinates, 'uvSets[0] aliases primary textureCoordinates');
  arrayClose(mesh.uvSets[1].textureCoordinates, [0.1, 0.2, 0.3, 0.4, 0.5, 0.6]);
  assert.deepEqual(mesh.uvSetChannels, [0, 1]);
  assert.deepEqual(Array.from(mesh.faces[0].textureIndices), [0, 1, 2]);

  const m = model.materials.ExtMat;
  arrayClose([m.diffuse.x, m.diffuse.y, m.diffuse.z], [0.2, 0.3, 0.4], 1e-6);
  assert.equal(m.opacity, 0.5);
  assert.equal(m.metallic, 0.7);
  assert.equal(m.roughness, 0.6);
  arrayClose([m.emissive.x, m.emissive.y, m.emissive.z], [1, 0.5, 0.25], 1e-6);
  assert.equal(m.emissiveStrength, 4);
  assert.equal(m.emissiveFactor, 4);
  assert.equal(m.unlit, true);
  assert.equal(m.shadingModel, 'unlit');
  assert.equal(m.alphaMode, 'MASK');
  assert.equal(m.alphaCutoff, 0.25);
  assert.equal(m.doubleSided, true);
  assert.equal(m.clearcoat, 0.8);
  assert.equal(m.clearcoatRoughness, 0.2);
  assert.equal(m.ior, 1.4);
  assert.equal(m.extensions.KHR_materials_emissive_strength.emissiveStrength, 4);
  assert.ok(m.diffuseMap);
  assert.equal(m.diffuseMap.uvSet, 'TEXCOORD_1', 'KHR_texture_transform texCoord override');
  assert.equal(m.diffuseMap.texCoord, 1);
  assert.deepEqual(m.diffuseMap.translation, [0.1, 0.2]);
  assert.deepEqual(m.diffuseMap.scaling, [2, 3]);
  assert.deepEqual(m.diffuseMap.rotation, [0, 0, 0.25]);
  assert.deepEqual(m.diffuseMap.transform, { offset: [0.1, 0.2], scale: [2, 3], rotation: 0.25, texCoord: 1 });
  assert.equal(m.diffuseMap.wrapModeU, 'Repeat');
  assert.equal(m.diffuseMap.wrapModeV, 'MirroredRepeat');
  assert.equal(m.diffuseMap.minFilter, 9986);
  assert.equal(m.diffuseMap.magFilter, 9729);
  assert.equal(m.diffuseMap.embeddedContent instanceof Uint8Array, true);
  assert.deepEqual(Array.from(m.diffuseMap.embeddedContent), Array.from(png));
  assert.ok(m.roughnessMap);
  assert.equal(m.roughnessMap, m.metallicMap);
  assert.equal(m.roughnessMap, m.metalnessMap);
  assert.equal(m.normalMap.scale, 0.5);
  assert.equal(m.aoMap.strength, 0.75);
  assert.ok(m.emissiveMap);
  assert.equal(m.textures.length, 5);
}

// ---------------------------------------------------------------------------
// 10. Corrupted / malformed inputs and unsupported compression extensions
// ---------------------------------------------------------------------------
{
  expectThrow(() => legacyParse('{not json'), /JSON/, 'bad JSON');
  expectThrow(() => legacyParse('[]'), /根节点/, 'non-object JSON root');
  expectThrow(() => legacyParse('{}'), /asset/, 'missing asset');
  expectThrow(() => legacyParse(JSON.stringify({ asset: { version: '1.1' } })), /2\.x|2\.0/, 'glTF 1.x');
  expectThrow(() => legacyParse(new Uint8Array(8)), /过短|JSON/, 'too-short binary');

  const triangle = makeTriangleDoc();
  const goodGlb = makeGlb(triangle.doc, triangle.bin);
  // Bad magic
  const badMagic = goodGlb.slice();
  badMagic[0] = 0;
  expectThrow(() => legacyParse(badMagic), /magic/, 'GLB bad magic');
  // Bad version
  const badVersion = goodGlb.slice();
  new DataView(badVersion.buffer).setUint32(4, 1, true);
  expectThrow(() => legacyParse(badVersion), /GLB 2\.0|版本/, 'GLB bad version');
  // Declared length mismatch
  const badLength = goodGlb.slice();
  new DataView(badLength.buffer).setUint32(8, goodGlb.length + 4, true);
  expectThrow(() => legacyParse(badLength), /不一致/, 'GLB length mismatch');
  // Truncated chunk header / chunk boundary
  const truncatedChunk = goodGlb.slice(0, 16);
  new DataView(truncatedChunk.buffer).setUint32(8, truncatedChunk.length, true);
  expectThrow(() => legacyParse(truncatedChunk), /不完整|越界/, 'GLB truncated chunk header');
  const badChunkLength = goodGlb.slice();
  new DataView(badChunkLength.buffer).setUint32(12, goodGlb.length, true);
  expectThrow(() => legacyParse(badChunkLength), /越界|chunk/, 'GLB chunk length beyond file');
  // First chunk not JSON
  const wrongFirstChunk = goodGlb.slice();
  new DataView(wrongFirstChunk.buffer).setUint32(16, 0x12345678, true);
  expectThrow(() => legacyParse(wrongFirstChunk), /第一个 chunk|JSON/, 'GLB first chunk not JSON');
  // Duplicate JSON / duplicate BIN
  const dupJson = makeGlb(triangle.doc, triangle.bin, { extraChunks: [{ type: 0x4e4f534a, data: new Uint8Array([0x7b, 0x7d]), fill: 0x20 }] });
  expectThrow(() => legacyParse(dupJson), /重复的 JSON/, 'GLB duplicate JSON');
  const dupBin = makeGlb(triangle.doc, triangle.bin, { extraChunks: [{ type: 0x004e4942, data: new Uint8Array([0, 0, 0, 0]) }] });
  expectThrow(() => legacyParse(dupBin), /重复的 BIN/, 'GLB duplicate BIN');
  // Non-4-byte-aligned chunk length
  const unaligned = makeGlb(triangle.doc, triangle.bin, { extraChunks: [{ type: 0x12345678, data: new Uint8Array([1, 2, 3, 4]) }] });
  const dvUnaligned = new DataView(unaligned.buffer);
  // Locate the final chunk header and set length to 3.
  dvUnaligned.setUint32(unaligned.length - 12, 3, true);
  expectThrow(() => legacyParse(unaligned), /对齐/, 'GLB unaligned chunk');

  // Accessor / bufferView errors
  {
    const w = makeBinWriter();
    const view = w.addView(new Float32Array([1, 2, 3, 4, 5, 6]));
    const bin = w.bytes();
    const base = (accessor, extra = {}) => makeDoc(bin, [view], [accessor], {
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      nodes: [{ mesh: 0 }],
      scenes: [{ nodes: [0] }],
      ...extra
    });
    expectThrow(() => legacyParse(JSON.stringify(base({ componentType: 5126, count: -1, type: 'VEC3', bufferView: 0 }))), /count/, 'negative accessor count');
    expectThrow(() => legacyParse(JSON.stringify(base({ componentType: 5126, count: 0x7fffffff, type: 'VEC3' }))), /过大|安全上限/, 'huge accessor count without bufferView');
    expectThrow(() => legacyParse(JSON.stringify(base({ componentType: 9999, count: 2, type: 'VEC3', bufferView: 0 }))), /componentType/, 'invalid componentType');
    expectThrow(() => legacyParse(JSON.stringify(base({ componentType: 5126, count: 2, type: 'MAT5', bufferView: 0 }))), /type/, 'invalid accessor type');
    expectThrow(() => legacyParse(JSON.stringify(base({ componentType: 5126, count: 2, type: 'VEC3', bufferView: 99 }))), /bufferView/, 'invalid bufferView index');
    expectThrow(() => legacyParse(JSON.stringify(makeDoc(bin, [{ buffer: 0, byteOffset: 0, byteLength: 999 }], [{ componentType: 5126, count: 2, type: 'VEC3', bufferView: 0 }], { meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }] }))), /越界/, 'bufferView out of buffer bounds');
    expectThrow(() => legacyParse(JSON.stringify(base({ componentType: 5126, count: 10, type: 'VEC3', bufferView: 0 }))), /越界/, 'accessor out of bufferView bounds');
    expectThrow(() => legacyParse(JSON.stringify(base({ componentType: 5126, count: 2, type: 'VEC3', byteOffset: 2, bufferView: 0 }))), /对齐/, 'accessor byteOffset misaligned');
    expectThrow(() => legacyParse(JSON.stringify(base({ componentType: 5126, count: 2, type: 'VEC3', bufferView: 0 }, { bufferViews: [{ ...view, byteStride: 2 }] }))), /byteStride/, 'invalid byteStride alignment');
    expectThrow(() => legacyParse(JSON.stringify(base({ componentType: 5126, count: 2, type: 'VEC3', bufferView: 0 }, { bufferViews: [{ ...view, byteStride: 8 }] }))), /byteStride|小于元素大小/, 'byteStride smaller than element');
  }
  // Sparse out-of-range index and count.
  {
    const w = makeBinWriter();
    const baseView = w.addView(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]));
    const badIdx = w.addView(new Uint8Array([5]));
    const vals = w.addView(new Float32Array([9, 9, 9]));
    const bin = w.bytes();
    const mk = (sparse) => makeDoc(bin, [baseView, badIdx, vals], [
      makeAccessor(5126, 3, 'VEC3', 0, { sparse })
    ], { meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }] });
    expectThrow(() => legacyParse(JSON.stringify(mk({ count: 1, indices: { bufferView: 1, componentType: 5121 }, values: { bufferView: 2 } }))), /越界/, 'sparse index out of range');
    expectThrow(() => legacyParse(JSON.stringify(mk({ count: 4, indices: { bufferView: 1, componentType: 5121 }, values: { bufferView: 2 } }))), /sparse\.count/, 'sparse count exceeds accessor count');
  }
  // Truncated external buffer.
  {
    const json = JSON.stringify({
      asset: { version: '2.0' },
      buffers: [{ uri: 'tiny.bin', byteLength: 100 }],
      bufferViews: [], accessors: [], meshes: [], nodes: [], scenes: []
    });
    expectThrow(() => legacyParse(json, { resources: { 'tiny.bin': new Uint8Array(4) } }), /截断|byteLength/, 'truncated external buffer');
  }

  // Geometry / node / scene validation.
  {
    const w = makeBinWriter();
    const pos = w.addView(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]));
    const badIdx = w.addView(new Uint16Array([0, 1, 99]));
    const negJ = w.addView(new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
    const negW = w.addView(new Float32Array([-0.5, 1, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]));
    const zeroW = w.addView(new Float32Array([0, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]));
    const bigJ = w.addView(new Uint8Array([9, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
    const posW = w.addView(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]));
    const bin = w.bytes();
    const mk = (primitive, nodes = [{ mesh: 0 }], scenes = [{ nodes: [0] }], extra = {}) => makeDoc(
      bin,
      [pos, badIdx, negJ, negW, zeroW, bigJ, posW],
      [
        makeAccessor(5126, 3, 'VEC3', 0),
        makeAccessor(5123, 3, 'SCALAR', 1),
        makeAccessor(5121, 3, 'VEC4', 2),
        makeAccessor(5126, 3, 'VEC4', 3),
        makeAccessor(5126, 3, 'VEC4', 4),
        makeAccessor(5121, 3, 'VEC4', 5),
        makeAccessor(5126, 3, 'VEC4', 6)
      ],
      { meshes: [{ primitives: [primitive] }], nodes, scenes, ...extra }
    );
    expectThrow(() => legacyParse(JSON.stringify(mk({ attributes: {} }))), /POSITION/, 'missing POSITION');
    expectThrow(() => legacyParse(JSON.stringify(mk({ attributes: { POSITION: 0 }, indices: 1 }))), /越界/, 'index out of range');
    expectThrow(() => legacyParse(JSON.stringify(mk({ attributes: { POSITION: 0 }, mode: 7 }))), /mode/, 'unsupported primitive mode');
    const stripTooShort = makeDoc(bin, [pos], [makeAccessor(5126, 2, 'VEC3', 0)], {
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 5 }] }], nodes: [{ mesh: 0 }], scenes: [{ nodes: [0] }]
    });
    expectThrow(() => legacyParse(JSON.stringify(stripTooShort)), />= 3/, 'TRIANGLE_STRIP with fewer than 3 indices');
    expectThrow(() => legacyParse(JSON.stringify(mk({ attributes: { POSITION: 0, JOINTS_0: 2, WEIGHTS_0: 3 } }, [{ mesh: 0, skin: 0 }], undefined, { skins: [{ joints: [0], inverseBindMatrices: undefined }] }))), /负权重/, 'negative skin weight');
    expectThrow(() => legacyParse(JSON.stringify(mk({ attributes: { POSITION: 0, JOINTS_0: 2, WEIGHTS_0: 4 } }, [{ mesh: 0, skin: 0 }], undefined, { skins: [{ joints: [0] }] }))), /权重和/, 'zero skin weight sum');
    expectThrow(() => legacyParse(JSON.stringify(mk({ attributes: { POSITION: 0, JOINTS_0: 5, WEIGHTS_0: 6 } }, [{ mesh: 0, skin: 0 }], undefined, { skins: [{ joints: [0] }] }))), /JOINTS 索引|越界/, 'joint index out of skin range');
    expectThrow(() => legacyParse(JSON.stringify(mk({ attributes: { POSITION: 0 }, material: 3 }))), /material/, 'invalid material index');
    expectThrow(() => legacyParse(JSON.stringify(mk({ attributes: { POSITION: 0 } }, [{ mesh: 9 }]))), /mesh/, 'invalid node mesh index');
    expectThrow(() => legacyParse(JSON.stringify(mk({ attributes: { POSITION: 0 } }, [{ children: [1] }, { children: [0] }]))), /循环/, 'node hierarchy cycle');
    expectThrow(() => legacyParse(JSON.stringify(mk({ attributes: { POSITION: 0 } }, [{ children: [1] }, {}, { children: [1] }]))), /已有父节点/, 'node with multiple parents');
    expectThrow(() => legacyParse(JSON.stringify(mk({ attributes: { POSITION: 0 } }, [{ matrix: IDENTITY, translation: [0, 0, 0] }]))), /matrix/, 'node matrix plus TRS');
    expectThrow(() => legacyParse(JSON.stringify(mk({ attributes: { POSITION: 0 } }, [{ mesh: 0 }], [{ nodes: [4] }]))), /越界/, 'scene root index out of range');
  }
  // Animation validation.
  {
    const w = makeBinWriter();
    const pos = w.addView(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]));
    const idx = w.addView(new Uint16Array([0, 1, 2]));
    const times = w.addView(new Float32Array([0, 1]));
    const badTimes = w.addView(new Float32Array([1, 0]));
    const negTimes = w.addView(new Float32Array([-1, 1]));
    const out3 = w.addView(new Float32Array([0, 0, 0, 1, 0, 0]));
    const outBad = w.addView(new Float32Array([0, 0, 0]));
    const bin = w.bytes();
    const mkAnim = (animation) => makeDoc(bin, [pos, idx, times, badTimes, negTimes, out3, outBad], [
      makeAccessor(5126, 3, 'VEC3', 0),
      makeAccessor(5123, 3, 'SCALAR', 1),
      makeAccessor(5126, 2, 'SCALAR', 2),
      makeAccessor(5126, 2, 'SCALAR', 3),
      makeAccessor(5126, 2, 'SCALAR', 4),
      makeAccessor(5126, 2, 'VEC3', 5),
      makeAccessor(5126, 1, 'VEC3', 6)
    ], {
      meshes: [{ name: 'AnimMesh', primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
      nodes: [{ name: 'AnimNode', mesh: 0 }],
      scenes: [{ nodes: [0] }],
      animations: [animation]
    });
    const valid = {
      name: 'A', samplers: [{ input: 2, output: 5, interpolation: 'LINEAR' }],
      channels: [{ sampler: 0, target: { node: 0, path: 'translation' } }]
    };
    assert.equal(legacyParse(JSON.stringify(mkAnim(valid))).animationClips.A.duration, 1);
    expectThrow(() => legacyParse(JSON.stringify(mkAnim({ ...valid, channels: [{ sampler: 3, target: { node: 0, path: 'translation' } }] }))), /sampler/, 'invalid animation sampler index');
    expectThrow(() => legacyParse(JSON.stringify(mkAnim({ ...valid, channels: [{ sampler: 0, target: { node: 9, path: 'translation' } }] }))), /target\.node|越界/, 'invalid animation target node');
    expectThrow(() => legacyParse(JSON.stringify(mkAnim({ ...valid, channels: [{ sampler: 0, target: { node: 0, path: 'bogus' } }] }))), /target\.path|不支持/, 'unsupported animation path');
    expectThrow(() => legacyParse(JSON.stringify(mkAnim({ ...valid, samplers: [{ input: 2, output: 6, interpolation: 'LINEAR' }] }))), /组件数|不一致/, 'animation output component mismatch');
    expectThrow(() => legacyParse(JSON.stringify(mkAnim({ ...valid, samplers: [{ input: 3, output: 5, interpolation: 'LINEAR' }] }))), /非递减/, 'animation decreasing times');
    expectThrow(() => legacyParse(JSON.stringify(mkAnim({ ...valid, samplers: [{ input: 4, output: 5, interpolation: 'LINEAR' }] }))), /不能为负/, 'animation negative time');
    expectThrow(() => legacyParse(JSON.stringify(mkAnim({ ...valid, samplers: [{ input: 2, output: 5, interpolation: 'BEZIER' }] }))), /interpolation/, 'unsupported animation interpolation');
    expectThrow(() => legacyParse(JSON.stringify(mkAnim({ ...valid, channels: [{ sampler: 0, target: { node: 0, path: 'weights' } }] }))), /morph targets/, 'weights channel without morph targets');
  }

  // Required extension declarations: geometry compression extensions no longer
  // reject at header time when they are declared but unused; unknown required
  // extensions still fail. Actual decoding/fallback paths are covered below.
  {
    const withReq = { ...triangle.doc, extensionsUsed: ['KHR_draco_mesh_compression'], extensionsRequired: ['KHR_draco_mesh_compression'] };
    assert.equal(legacyParse(JSON.stringify(withReq)).meshes[0].faces.length, 1, 'required Draco declaration without primitive extension parses core geometry');
    const withMeshopt = { ...triangle.doc, extensionsUsed: ['EXT_meshopt_compression'], extensionsRequired: ['EXT_meshopt_compression'] };
    assert.equal(legacyParse(JSON.stringify(withMeshopt)).meshes[0].faces.length, 1, 'required meshopt declaration without compressed views parses core geometry');
    const withUnknown = { ...triangle.doc, extensionsUsed: ['VENDOR_unsupported'], extensionsRequired: ['VENDOR_unsupported'] };
    expectThrow(() => legacyParse(JSON.stringify(withUnknown)), /不支持的必需扩展/, 'unknown required extension');

    const dracoMissingBufferView = {
      asset: { version: '2.0' },
      extensionsUsed: ['KHR_draco_mesh_compression'],
      buffers: [],
      bufferViews: [],
      accessors: [{ componentType: 5126, count: 3, type: 'VEC3' }],
      meshes: [{
        name: 'Compressed',
        primitives: [{
          attributes: { POSITION: 0 },
          extensions: { KHR_draco_mesh_compression: { bufferView: 0, attributes: { POSITION: 0 } } }
        }]
      }],
      nodes: [{ mesh: 0 }],
      scenes: [{ nodes: [0] }]
    };
    expectThrow(() => legacyParse(JSON.stringify(dracoMissingBufferView)), /KHR_draco_mesh_compression\.bufferView|越界/, 'Draco with invalid bufferView');

    // Non-required Draco WITH uncompressed fallback data parses fallback geometry explicitly.
    const fallbackDoc = JSON.parse(JSON.stringify(triangle.doc));
    fallbackDoc.extensionsUsed = ['KHR_draco_mesh_compression'];
    fallbackDoc.meshes[0].primitives[0].extensions = {
      KHR_draco_mesh_compression: { bufferView: 0, attributes: { POSITION: 0 } }
    };
    const fallbackModel = legacyParse(JSON.stringify(fallbackDoc));
    assert.equal(fallbackModel.meshes[0].compressionFallback, 'KHR_draco_mesh_compression');
    assert.equal(fallbackModel.meshes[0].faces.length, 1);

    // meshopt bufferView without fallback.
    const meshoptNoFallback = {
      asset: { version: '2.0' },
      extensionsUsed: ['EXT_meshopt_compression'],
      buffers: [{ byteLength: 12 }],
      bufferViews: [{ byteOffset: 0, byteLength: 12, extensions: { EXT_meshopt_compression: {} } }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 1, type: 'VEC3' }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      nodes: [{ mesh: 0 }],
      scenes: [{ nodes: [0] }]
    };
    expectThrow(() => legacyParse(JSON.stringify(meshoptNoFallback)), /EXT_meshopt_compression|回退|buffer/, 'non-required meshopt without fallback');
  }
}

// ---------------------------------------------------------------------------
// 11. Multi-set JOINTS_n/WEIGHTS_n merging + missing inverseBindMatrices
//     identity fallback + non-required meshopt bufferView fallback
// ---------------------------------------------------------------------------
{
  const w = makeBinWriter();
  const pos = w.addView(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]));
  const idx = w.addView(new Uint16Array([0, 1, 2]));
  const j0 = w.addView(new Uint8Array([0, 1, 2, 0, 0, 1, 2, 0, 0, 1, 2, 0]));
  const w0 = w.addView(new Float32Array([
    0.5, 0.25, 0, 0,
    1, 0, 0, 0,
    0.6, 0.2, 0, 0
  ]));
  const j1 = w.addView(new Uint8Array([2, 1, 0, 0, 0, 1, 2, 0, 2, 1, 0, 0]));
  const w1 = w.addView(new Float32Array([
    0.25, 0, 0, 0,
    0, 0, 0, 0,
    0.6, 0.2, 0.2, 0
  ]));
  const bin = w.bytes();
  const doc = makeDoc(bin, [pos, idx, j0, w0, j1, w1], [
    makeAccessor(5126, 3, 'VEC3', 0),
    makeAccessor(5123, 3, 'SCALAR', 1),
    makeAccessor(5121, 3, 'VEC4', 2),
    makeAccessor(5126, 3, 'VEC4', 3),
    makeAccessor(5121, 3, 'VEC4', 4),
    makeAccessor(5126, 3, 'VEC4', 5)
  ], {
    meshes: [{
      name: 'MultiWeightMesh',
      primitives: [{
        attributes: { POSITION: 0, JOINTS_0: 2, WEIGHTS_0: 3, JOINTS_1: 4, WEIGHTS_1: 5 },
        indices: 1
      }]
    }],
    nodes: [
      { name: 'Skinned', mesh: 0, skin: 0 },
      { name: 'J0' }, { name: 'J1' }, { name: 'J2' }
    ],
    scenes: [{ nodes: [0] }],
    skins: [{ joints: [1, 2, 3] }] // no inverseBindMatrices -> identity fallback
  });
  const model = legacyParse(JSON.stringify(doc));
  const mesh = model.meshes[0];
  assert.equal(mesh.skin.joints.length, 3);
  assert.deepEqual(mesh.skin.joints.map(j => j.name), ['J0', 'J1', 'J2']);
  for (const joint of mesh.skin.joints) {
    arrayClose(Array.from(joint.inverseBindMatrix.values), IDENTITY, 1e-6, 'missing IBM identity');
  }
  assert.deepEqual(Array.from(mesh.skin.jointOffsets), [0, 8, 16, 24]);
  assert.deepEqual(Array.from(mesh.skin.jointIndices), [
    0, 1, 2, 0, 2, 1, 0, 0,
    0, 1, 2, 0, 0, 1, 2, 0,
    0, 1, 2, 0, 2, 1, 0, 0
  ]);
  const weights = Array.from(mesh.skin.jointWeights);
  for (let v = 0; v < 3; v++) {
    const slice = weights.slice(v * 8, v * 8 + 8);
    close(slice.reduce((a, b) => a + b, 0), 1, 1e-6, `vertex ${v} normalized multi-set weights`);
  }
  arrayClose(weights.slice(0, 8), [
    0.5, 0.25, 0, 0, 0.25, 0, 0, 0
  ], 1e-6, 'vertex 0 combined weights');
  arrayClose(weights.slice(8, 16), [
    1, 0, 0, 0, 0, 0, 0, 0
  ], 1e-6, 'vertex 1 combined weights');
  arrayClose(weights.slice(16, 24), [
    0.6 / 1.8, 0.2 / 1.8, 0, 0, 0.6 / 1.8, 0.2 / 1.8, 0.2 / 1.8, 0
  ], 1e-6, 'vertex 2 renormalized weights');

  assert.deepEqual(model.skinningData.boneNames, ['J0', 'J1', 'J2']);
  assert.deepEqual(Array.from(model.skinningData.skeletonHierarchy), [-1, -1, -1]);
  assert.equal(model.skinningData.inverseBindPose.length, 3 * 16);
  for (let j = 0; j < 3; j++) {
    arrayClose(Array.from(model.skinningData.inverseBindPose.subarray(j * 16, j * 16 + 16)), IDENTITY, 1e-6, 'skinningData missing IBM identity');
  }
  for (const node of [model.nodes[1], model.nodes[2], model.nodes[3]]) {
    assert.equal(node.type, 'Joint');
  }
}

{
  // Non-required EXT_meshopt_compression with valid uncompressed fallback data uses fallback.
  const w = makeBinWriter();
  const pos = w.addView(new Float32Array([0, 0, 0, 2, 0, 0, 0, 2, 0]));
  const fallbackBin = w.bytes();
  const compressed = new Uint8Array([9, 8, 7, 6, 5, 4]);
  const doc = {
    asset: { version: '2.0' },
    extensionsUsed: ['EXT_meshopt_compression'],
    buffers: [
      { byteLength: fallbackBin.length, uri: dataUri(fallbackBin) },
      { byteLength: compressed.length, uri: dataUri(compressed) }
    ],
    bufferViews: [{
      ...pos,
      extensions: {
        EXT_meshopt_compression: {
          buffer: 1, byteOffset: 0, byteLength: compressed.length,
          byteStride: 12, count: 3, mode: 'ATTRIBUTES'
        }
      }
    }],
    accessors: [makeAccessor(5126, 3, 'VEC3', 0)],
    meshes: [{ name: 'MeshoptFallback', primitives: [{ attributes: { POSITION: 0 } }] }],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }]
  };
  const model = legacyParse(JSON.stringify(doc));
  arrayClose(model.meshes[0].vertices, [0, 0, 0, 1, 2, 0, 0, 1, 0, 2, 0, 1], 1e-6, 'meshopt fallback geometry');
}

// ---------------------------------------------------------------------------
// 12. Exact animation tracks: STEP/CUBICSPLINE bone & node tracks, morph weight
//     channelData, wrap boundaries, duplicate times and quaternion normalization
// ---------------------------------------------------------------------------
{
  const w = makeBinWriter();
  const bufferViews = [];
  const accessors = [];
  const addFloat = (values, type, count) => {
    const comps = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 }[type];
    assert.equal(values.length, count * comps, 'bad animation fixture construction');
    const view = w.addView(new Float32Array(values));
    const vi = bufferViews.length;
    bufferViews.push(view);
    const ai = accessors.length;
    accessors.push(makeAccessor(5126, count, type, vi));
    return ai;
  };
  const pos = addFloat([0, 0, 0, 1, 0, 0, 0, 1, 0], 'VEC3', 3);
  const idxView = w.addView(new Uint16Array([0, 1, 2]));
  const idxVi = bufferViews.length;
  bufferViews.push(idxView);
  const idx = accessors.length;
  accessors.push(makeAccessor(5123, 3, 'SCALAR', idxVi));
  const jointsView = w.addView(new Uint8Array([
    0, 0, 0, 0,
    1, 0, 0, 0,
    0, 0, 0, 0
  ]));
  const jointsVi = bufferViews.length;
  bufferViews.push(jointsView);
  const jointsAcc = accessors.length;
  accessors.push(makeAccessor(5121, 3, 'VEC4', jointsVi));
  const weightsAcc = addFloat([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], 'VEC4', 3);
  const morphPos = addFloat([1, 0, 0, 0, 1, 0, 0, 0, 1], 'VEC3', 3);

  const in2 = addFloat([0, 0.5, 1], 'SCALAR', 3);
  const outStep3 = addFloat([0, 0, 0, 4, 0, 0, 8, 0, 0], 'VEC3', 3);
  const in01 = addFloat([0, 1], 'SCALAR', 2);
  // key0 [inT, v, outT] = [(0,0,0), (1,2,1), (2,0,0)]; key1 = [(-4,0,0), (5,4,1), (0,0,0)]
  const outCubicScale = addFloat([
    0, 0, 0, 1, 2, 1, 2, 0, 0,
    -4, 0, 0, 5, 4, 1, 0, 0, 0
  ], 'VEC3', 6);
  // Non-unit quaternions: key0 value (0,0,0,2), key1 value (0,0,2,2), tangents zero.
  const outCubicRot = addFloat([
    0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0, 2, 2, 0, 0, 0, 0
  ], 'VEC4', 6);
  const outNodeTrans = addFloat([5, 0, 0, 6, 0, 0, 9, 0, 0], 'VEC3', 3);
  const outStepRot = addFloat([
    0, 0, 0, 0,
    0, 0, 2, 2,
    0, 0, 2, 0
  ], 'VEC4', 3);
  // key0 [inT=0, v=0, outT=2], key1 [inT=0, v=1, outT=0]
  const outCubicMorph = addFloat([0, 0, 2, 0, 1, 0], 'SCALAR', 6);

  const inWrap = addFloat([0.25, 0.75], 'SCALAR', 2);
  const outWrapLin = addFloat([0, 0, 0, 10, 0, 0], 'VEC3', 2);
  const outWrapCubic = addFloat([
    0, 0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0, 4, 0, 0, 0, 0, 0
  ], 'VEC3', 6);
  const inScaleStep = addFloat([0, 0.5, 1], 'SCALAR', 3);
  const outScaleStep = addFloat([1, 1, 1, 2, 2, 2, 3, 3, 3], 'VEC3', 3);
  const inDup = addFloat([0, 0.5, 0.5, 1], 'SCALAR', 4);
  const outDup = addFloat([0, 0, 0, 2, 0, 0, 4, 0, 0, 6, 0, 0], 'VEC3', 4);
  const inStepMorph = addFloat([0, 0.5, 1], 'SCALAR', 3);
  const outStepMorph = addFloat([1, 1, 0], 'SCALAR', 3);

  const bin = w.bytes();
  const doc = makeDoc(bin, bufferViews, accessors, {
    meshes: [{
      name: 'AnimMesh',
      weights: [0],
      extras: { targetNames: ['Open'] },
      primitives: [{
        attributes: { POSITION: pos, JOINTS_0: jointsAcc, WEIGHTS_0: weightsAcc },
        indices: idx,
        targets: [{ POSITION: morphPos }]
      }]
    }],
    nodes: [
      { name: 'BoneA', translation: [10, 0, 0], children: [3] },
      { name: 'NodeA', translation: [3, 0, 0] },
      { name: 'MeshNode', mesh: 0, skin: 0, translation: [0, 5, 0] },
      { name: 'BoneB', translation: [0, 1, 0] },
      { name: 'StepNode', translation: [0, 0, 7] }
    ],
    scenes: [{ nodes: [0, 1, 2, 4] }],
    skins: [{ joints: [0, 3] }],
    animations: [
      {
        name: 'Exact',
        samplers: [
          { input: in2, output: outStep3, interpolation: 'STEP' },
          { input: in01, output: outCubicScale, interpolation: 'CUBICSPLINE' },
          { input: in01, output: outCubicRot, interpolation: 'CUBICSPLINE' },
          { input: in2, output: outNodeTrans, interpolation: 'STEP' },
          { input: in01, output: outCubicRot, interpolation: 'CUBICSPLINE' },
          { input: in2, output: outStepRot, interpolation: 'STEP' },
          { input: in01, output: outCubicMorph, interpolation: 'CUBICSPLINE' }
        ],
        channels: [
          { sampler: 0, target: { node: 0, path: 'translation' } },
          { sampler: 1, target: { node: 0, path: 'scale' } },
          { sampler: 2, target: { node: 3, path: 'rotation' } },
          { sampler: 3, target: { node: 1, path: 'translation' } },
          { sampler: 4, target: { node: 1, path: 'rotation' } },
          { sampler: 5, target: { node: 4, path: 'rotation' } },
          { sampler: 6, target: { node: 2, path: 'weights' } }
        ]
      },
      {
        name: 'StepMorph',
        samplers: [{ input: inStepMorph, output: outStepMorph, interpolation: 'STEP' }],
        channels: [{ sampler: 0, target: { node: 2, path: 'weights' } }]
      },
      {
        name: 'Wrap',
        samplers: [
          { input: inWrap, output: outWrapLin, interpolation: 'LINEAR' },
          { input: inWrap, output: outWrapCubic, interpolation: 'CUBICSPLINE' },
          { input: inScaleStep, output: outScaleStep, interpolation: 'STEP' }
        ],
        channels: [
          { sampler: 0, target: { node: 0, path: 'translation' } },
          { sampler: 1, target: { node: 1, path: 'translation' } },
          { sampler: 2, target: { node: 1, path: 'scale' } }
        ]
      },
      {
        name: 'Dup',
        samplers: [{ input: inDup, output: outDup, interpolation: 'LINEAR' }],
        channels: [{ sampler: 0, target: { node: 1, path: 'translation' } }]
      }
    ]
  });
  const model = legacyParse(JSON.stringify(doc));
  const exact = model.animationClips.Exact;
  assert.ok(exact);

  // Backward-compatible baked keyframes remain, alongside exact tracks.
  assert.equal(exact.keyframes.length, 5);
  assert.equal(exact.nodeKeyframes.length, 6);
  assert.equal(exact.boneTracks.length, 2);
  assert.equal(exact.nodeTracks.length, 4);
  assert.deepEqual(exact.nodeTracks.map(t => t.nodeIndex), [0, 1, 3, 4]);
  const bone0Track = exact.boneTracks.find(t => t.boneIndex === 0);
  assert.ok(bone0Track);
  assert.equal(bone0Track.translation.interpolation, 'STEP');
  assert.equal(bone0Track.scale.interpolation, 'CUBICSPLINE');
  arrayClose(bone0Track.restTranslation, [10, 0, 0]);
  const bone1Track = exact.boneTracks.find(t => t.boneIndex === 1);
  assert.ok(bone1Track);
  assert.equal(bone1Track.rotation.interpolation, 'CUBICSPLINE');
  assert.equal(bone1Track.translation, undefined);

  const exactBone0 = exact.keyframes.filter(k => k.boneIndex === 0).sort((a, b) => a.time - b.time);
  assert.deepEqual(exactBone0.map(k => k.time), [0, 0.5, 1]);
  arrayClose(exactBone0[0].transform, trsMatrix([0, 0, 0], [0, 0, 0, 1], [1, 2, 1]), 1e-4, 'Exact bone0 keyframed t=0');
  arrayClose(exactBone0[1].transform, trsMatrix([4, 0, 0], [0, 0, 0, 1], [3.75, 3, 1]), 1e-4, 'Exact bone0 keyframed t=0.5');
  arrayClose(exactBone0[2].transform, trsMatrix([8, 0, 0], [0, 0, 0, 1], [5, 4, 1]), 1e-4, 'Exact bone0 keyframed t=1');

  const exactBone1 = exact.keyframes.filter(k => k.boneIndex === 1).sort((a, b) => a.time - b.time);
  assert.deepEqual(exactBone1.map(k => k.time), [0, 1]);
  arrayClose(exactBone1[0].transform, trsMatrix([0, 1, 0], [0, 0, 0, 1], [1, 1, 1]), 1e-4, 'Exact bone1 keyframed t=0 normalized');
  arrayClose(exactBone1[1].transform, trsMatrix([0, 1, 0], [0, 0, Math.SQRT1_2, Math.SQRT1_2], [1, 1, 1]), 1e-4, 'Exact bone1 keyframed t=1 normalized');

  const node1Keys = exact.nodeKeyframes.filter(k => k.nodeIndex === 1).sort((a, b) => a.time - b.time);
  assert.deepEqual(node1Keys.map(k => k.time), [0, 0.5, 1]);
  arrayClose(node1Keys[0].transform, trsMatrix([5, 0, 0], [0, 0, 0, 1], [1, 1, 1]), 1e-4, 'Exact NodeA t=0');
  arrayClose(node1Keys[1].transform, trsMatrix([6, 0, 0], normalize4([0, 0, 1, 2]), [1, 1, 1]), 1e-4, 'Exact NodeA t=0.5');
  arrayClose(node1Keys[2].transform, trsMatrix([9, 0, 0], [0, 0, Math.SQRT1_2, Math.SQRT1_2], [1, 1, 1]), 1e-4, 'Exact NodeA t=1');

  const node4Keys = exact.nodeKeyframes.filter(k => k.nodeIndex === 4).sort((a, b) => a.time - b.time);
  assert.deepEqual(node4Keys.map(k => k.time), [0, 0.5, 1]);
  arrayClose(node4Keys[0].transform, trsMatrix([0, 0, 7], [0, 0, 0, 1], [1, 1, 1]), 1e-4, 'StepNode zero quaternion falls back to identity');
  arrayClose(node4Keys[2].transform, trsMatrix([0, 0, 7], [0, 0, 1, 0], [1, 1, 1]), 1e-4, 'StepNode 180deg rotation normalized');

  const q25 = normalize4([0, 0, 0.3125, 2]);
  const q50 = normalize4([0, 0, 1, 2]);
  const sampler = new AnimationSampler(exact, 2);
  const at25 = sampler.sample(0.25, false);
  const at50 = sampler.sample(0.5, false);
  // STEP translation holds key0 at 0.25; CUBIC Hermite scale is exact per component.
  arrayClose(at25.get(0).values, trsMatrix([0, 0, 0], [0, 0, 0, 1], [2.09375, 2.3125, 1]), 1e-4, 'bone0 STEP+CUBIC at t=0.25');
  arrayClose(at50.get(0).values, trsMatrix([4, 0, 0], [0, 0, 0, 1], [3.75, 3, 1]), 1e-4, 'bone0 STEP+CUBIC at t=0.5');
  arrayClose(at25.get(1).values, trsMatrix([0, 1, 0], q25, [1, 1, 1]), 1e-4, 'bone1 CUBIC rotation normalized at t=0.25');
  arrayClose(at50.get(1).values, trsMatrix([0, 1, 0], q50, [1, 1, 1]), 1e-4, 'bone1 CUBIC rotation normalized at t=0.5');
  close(Math.hypot(q25[0], q25[1], q25[2], q25[3]), 1, 1e-6, 'normalized quaternion norm');

  const node25 = sampler.sampleNode(1, 0.25, false);
  const node50 = sampler.sampleNode(1, 0.5, false);
  assert.ok(node25 && node50);
  arrayClose(node25.values, trsMatrix([5, 0, 0], q25, [1, 1, 1]), 1e-4, 'sampleNode NodeA STEP+CUBIC at t=0.25');
  arrayClose(node50.values, trsMatrix([6, 0, 0], q50, [1, 1, 1]), 1e-4, 'sampleNode NodeA STEP+CUBIC at t=0.5');
  assert.equal(sampler.sampleNode(2, 0.5, false), undefined, 'weights-only node has no TRS nodeTrack');
  // STEP at t=0 and t=duration (wrap to first key) must return the first key value.
  close(sampler.sampleNode(1, 0, true).m41, 5, 1e-5, 'STEP nodeTrack t=0 returns first key');
  close(sampler.sampleNode(1, 1, true).m41, 5, 1e-5, 'STEP nodeTrack wrapped duration returns first key');
  close(sampler.sampleNode(1, 1, false).m41, 9, 1e-5, 'STEP nodeTrack clamped end returns last key');

  const step25 = sampler.sampleNode(4, 0.25, false);
  const step50 = sampler.sampleNode(4, 0.5, false);
  assert.ok(step25 && step50);
  arrayClose(step25.values, trsMatrix([0, 0, 7], [0, 0, 0, 1], [1, 1, 1]), 1e-4, 'STEP zero quaternion seed');
  arrayClose(step50.values, trsMatrix([0, 0, 7], [0, 0, Math.SQRT1_2, Math.SQRT1_2], [1, 1, 1]), 1e-4, 'STEP rotation holds key1 at t=0.5');

  const allNodes = sampler.sampleAllNodes(0.5, false);
  assert.deepEqual([...allNodes.keys()].sort((a, b) => a - b), [0, 1, 3, 4]);
  assert.equal(allNodes.has(2), false);

  // Morph weight channelData keeps per-target STEP/CUBICSPLINE semantics.
  const morphTrack = exact.morphWeightTracks[0];
  assert.equal(exact.morphWeightTracks.length, 1);
  assert.equal(morphTrack.channel, 'Open');
  assert.equal(morphTrack.channelId, '2:weights:0');
  assert.equal(morphTrack.nodeIndex, 2);
  assert.equal(morphTrack.targetIndex, 0);
  assert.equal(morphTrack.meshIndex, 0);
  assert.equal(morphTrack.gltfMeshIndex, 0);
  assert.ok(morphTrack.channelData);
  assert.equal(morphTrack.channelData.componentCount, 1);
  assert.equal(morphTrack.channelData.interpolation, 'CUBICSPLINE');
  arrayClose(morphTrack.channelData.times, [0, 1]);
  arrayClose(morphTrack.channelData.values, [0, 0, 2, 0, 1, 0]);
  assert.deepEqual(morphTrack.keyframes.map(k => [k.time, k.weight]), [[0, 0], [1, 1]]);
  close(sampler.sampleMorphWeight(morphTrack, 0.25, false), 0.4375, 1e-4, 'sampleMorphWeight CUBIC at 0.25');
  close(sampler.sampleMorphWeight(morphTrack, 0.5, false), 0.75, 1e-4, 'sampleMorphWeight CUBIC at 0.5');
  close(sampler.sampleMorphWeight(morphTrack, 0, false), 0, 1e-5, 'sampleMorphWeight CUBIC start');
  close(sampler.sampleMorphWeight(morphTrack, 1, false), 1, 1e-5, 'sampleMorphWeight CUBIC end');

  const stepMorph = model.animationClips.StepMorph;
  assert.equal(stepMorph.keyframes.length, 0);
  assert.equal(stepMorph.nodeKeyframes, undefined);
  assert.equal(stepMorph.nodeTracks, undefined);
  const stepWeightTrack = stepMorph.morphWeightTracks[0];
  assert.equal(stepWeightTrack.channelData.interpolation, 'STEP');
  assert.equal(stepWeightTrack.channelData.componentCount, 1);
  arrayClose(stepWeightTrack.channelData.values, [1, 1, 0]);
  assert.deepEqual(stepWeightTrack.keyframes.map(k => [k.time, k.weight]), [[0, 1], [0.5, 1], [1, 0]]);
  const weightSampler = new AnimationSampler(stepMorph, 2);
  close(weightSampler.sampleMorphWeight(stepWeightTrack, 0, true), 1, 1e-6, 'STEP weight t=0 returns first key');
  close(weightSampler.sampleMorphWeight(stepWeightTrack, 0.25, true), 1, 1e-6, 'STEP weight holds first key at 0.25');
  close(weightSampler.sampleMorphWeight(stepWeightTrack, 0.5, false), 1, 1e-6, 'STEP weight key1 at 0.5');
  close(weightSampler.sampleMorphWeight(stepWeightTrack, 0.75, false), 1, 1e-6, 'STEP weight holds key1 at 0.75');
  close(weightSampler.sampleMorphWeight(stepWeightTrack, 1, true), 1, 1e-6, 'STEP weight wrapped duration returns first key');
  close(weightSampler.sampleMorphWeight(stepWeightTrack, 1, false), 0, 1e-6, 'STEP weight clamped end returns last key');

  // Wrap interpolation for LINEAR bone and CUBICSPLINE node channels.
  const wrap = model.animationClips.Wrap;
  assert.equal(wrap.duration, 1);
  const wrapSampler = new AnimationSampler(wrap, 2);
  close(wrapSampler.sample(0.9, true).get(0).m41, 7, 1e-4, 'LINEAR bone wrap at 0.9');
  close(wrapSampler.sample(1.1, true).get(0).m41, 3, 1e-4, 'LINEAR bone wrap at 1.1');
  close(wrapSampler.sample(1.25, true).get(0).m41, 0, 1e-4, 'LINEAR bone wrap reaches first key at 1.25');
  close(wrapSampler.sample(-0.1, true).get(0).m41, 7, 1e-4, 'LINEAR bone negative time wraps to 0.9');
  close(wrapSampler.sample(1.25, false).get(0).m41, 10, 1e-4, 'LINEAR bone non-loop clamps to last key');
  close(wrapSampler.sample(0, false).get(0).m41, 0, 1e-4, 'LINEAR bone non-loop clamps to first key');
  const wrappedNode = wrapSampler.sampleNode(1, 0.9, true);
  close(wrappedNode.m41, 3.136, 1e-4, 'CUBIC node wrap translation at 0.9');
  close(wrappedNode.m11, 2, 1e-4, 'STEP node scale at 0.9');
  close(wrapSampler.sampleNode(1, 1.1, true).m41, 0.864, 1e-4, 'CUBIC node wrap translation at 1.1');
  const clampedNode = wrapSampler.sampleNode(1, 0.9, false);
  close(clampedNode.m41, 4, 1e-4, 'CUBIC node non-loop clamps to last value');
  close(clampedNode.m11, 2, 1e-4, 'STEP node scale non-loop at 0.9');
  close(wrapSampler.sampleNode(1, 0, true).m11, 1, 1e-4, 'STEP node scale t=0 first value');
  close(wrapSampler.sampleNode(1, 1, true).m11, 1, 1e-4, 'STEP node scale wrapped duration first value');
  close(wrapSampler.sampleNode(1, 1, false).m11, 3, 1e-4, 'STEP node scale clamped end last value');

  // Duplicate input times are accepted (non-decreasing) and remain finite.
  const dup = model.animationClips.Dup;
  assert.equal(dup.duration, 1);
  assert.deepEqual(dup.nodeKeyframes.map(k => [k.nodeIndex, k.time]), [[1, 0], [1, 0.5], [1, 1]]);
  assert.ok(Number.isFinite(dup.nodeKeyframes[1].transform[12]), 'duplicate-time baked keyframe finite');
  arrayClose(dup.nodeKeyframes[2].transform, trsMatrix([6, 0, 0], [0, 0, 0, 1], [1, 1, 1]), 1e-4, 'duplicate-time last key');
  const dupSampler = new AnimationSampler(dup, 2);
  close(dupSampler.sampleNode(1, 0.25, false).m41, 1, 1e-5, 'duplicate-time sample at 0.25');
  close(dupSampler.sampleNode(1, 0.75, false).m41, 5, 1e-5, 'duplicate-time sample at 0.75');
  const dupMid = dupSampler.sampleNode(1, 0.5, false).m41;
  assert.ok(Number.isFinite(dupMid), 'duplicate-time exact sample finite');
  assert.ok(Math.abs(dupMid - 2) <= 1e-5 || Math.abs(dupMid - 4) <= 1e-5, `duplicate-time exact sample picks a key value, got ${dupMid}`);
}

// ---------------------------------------------------------------------------
// 13. Multi-skin global slots: same joint node with different IBM gets distinct
//     slots; identical IBM is reused; mesh.skin.joints is the global table and
//     duplicate-slot animations emit keyframes / boneTracks for every slot
// ---------------------------------------------------------------------------
{
  const w = makeBinWriter();
  const bufferViews = [];
  const accessors = [];
  const addFloat = (values, type, count) => {
    const comps = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 }[type];
    assert.equal(values.length, count * comps, 'bad multi-skin fixture construction');
    const view = w.addView(new Float32Array(values));
    const vi = bufferViews.length;
    bufferViews.push(view);
    const ai = accessors.length;
    accessors.push(makeAccessor(5126, count, type, vi));
    return ai;
  };
  const addU8 = (values, type, count) => {
    const comps = { VEC4: 4 }[type];
    assert.equal(values.length, count * comps, 'bad multi-skin joints fixture construction');
    const view = w.addView(new Uint8Array(values));
    const vi = bufferViews.length;
    bufferViews.push(view);
    const ai = accessors.length;
    accessors.push(makeAccessor(5121, count, type, vi));
    return ai;
  };

  const pos = addFloat([0, 0, 0, 1, 0, 0, 0, 1, 0], 'VEC3', 3);
  const idxView = w.addView(new Uint16Array([0, 1, 2]));
  const idxVi = bufferViews.length;
  bufferViews.push(idxView);
  const idx = accessors.length;
  accessors.push(makeAccessor(5123, 3, 'SCALAR', idxVi));
  const jointsA = addU8([0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0], 'VEC4', 3);
  const jointsB = addU8([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 'VEC4', 3);
  const weights = addFloat([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], 'VEC4', 3);
  const ibmA = addFloat([
    1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -1, 0, 0, 1,
    1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -5, 0, 0, 1
  ], 'MAT4', 2);
  const ibmB = addFloat([
    1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -2, 0, 0, 1
  ], 'MAT4', 1);
  const in3 = addFloat([0, 0.5, 1], 'SCALAR', 3);
  const outStep = addFloat([0, 0, 0, 10, 0, 0, 20, 0, 0], 'VEC3', 3);
  const in01 = addFloat([0, 1], 'SCALAR', 2);
  const outLinear = addFloat([0, 0, 0, 5, 0, 0], 'VEC3', 2);
  const bin = w.bytes();

  const doc = makeDoc(bin, bufferViews, accessors, {
    meshes: [
      { name: 'MeshA', primitives: [{ attributes: { POSITION: pos, JOINTS_0: jointsB, WEIGHTS_0: weights }, indices: idx }] },
      { name: 'MeshB', primitives: [{ attributes: { POSITION: pos, JOINTS_0: jointsB, WEIGHTS_0: weights }, indices: idx }] },
      { name: 'MeshC', primitives: [{ attributes: { POSITION: pos, JOINTS_0: jointsA, WEIGHTS_0: weights }, indices: idx }] }
    ],
    nodes: [
      { name: 'MeshNodeA', mesh: 0, skin: 0 },
      { name: 'RigRoot', children: [2] },
      { name: 'JointA', children: [3] },
      { name: 'JointB', translation: [1, 0, 0] },
      { name: 'MeshNodeB', mesh: 1, skin: 1 },
      { name: 'MeshNodeC', mesh: 2, skin: 2 }
    ],
    scenes: [{ nodes: [0, 1, 4, 5] }],
    skins: [
      { name: 'SkinA', joints: [2, 3], inverseBindMatrices: ibmA },
      { name: 'SkinB', joints: [2], inverseBindMatrices: ibmB },
      { name: 'SkinC', joints: [2, 3], inverseBindMatrices: ibmA }
    ],
    animations: [{
      name: 'Flex',
      samplers: [
        { input: in3, output: outStep, interpolation: 'STEP' },
        { input: in01, output: outLinear, interpolation: 'LINEAR' }
      ],
      channels: [
        { sampler: 0, target: { node: 2, path: 'translation' } },
        { sampler: 1, target: { node: 3, path: 'translation' } }
      ]
    }]
  });
  const model = legacyParse(JSON.stringify(doc));
  const skinning = model.skinningData;
  assert.ok(skinning);
  assert.deepEqual(skinning.boneNames, ['JointA', 'JointB', 'JointA']);
  assert.deepEqual(Array.from(skinning.skeletonHierarchy), [-1, 0, -1]);
  assert.equal(skinning.inverseBindPose.length, 48);
  close(skinning.inverseBindPose[0 * 16 + 12], -1, 1e-6, 'global slot 0 IBM');
  close(skinning.inverseBindPose[1 * 16 + 12], -5, 1e-6, 'global slot 1 IBM');
  close(skinning.inverseBindPose[2 * 16 + 12], -2, 1e-6, 'global slot 2 IBM');
  close(skinning.bindPose[0 * 16 + 12], 0, 1e-6, 'slot 0 bind translation');
  close(skinning.bindPose[1 * 16 + 12], 1, 1e-6, 'slot 1 bind local translation');
  close(skinning.bindPose[2 * 16 + 12], 0, 1e-6, 'slot 2 bind translation');
  for (const parent of skinning.skeletonHierarchy) {
    assert.ok(parent === -1 || (parent >= 0 && parent < 3), 'skeletonHierarchy parent within range');
  }
  assert.deepEqual(Array.from(skinning.skeletonHierarchy), [-1, 0, -1]);
  for (let g = 0; g < 3; g++) {
    let cursor = g;
    let steps = 0;
    while (cursor !== -1) {
      cursor = skinning.skeletonHierarchy[cursor];
      steps++;
      assert.ok(steps <= 3, 'skeletonHierarchy must be acyclic');
    }
  }

  assert.deepEqual(model.meshes.map(m => m.name), ['MeshA', 'MeshB', 'MeshC']);
  const [meshA, meshB, meshC] = model.meshes;
  for (const mesh of [meshA, meshB, meshC]) {
    // mesh.skin.joints is the global skeleton table shared by all meshes.
    assert.equal(mesh.skin.joints.length, 3);
    assert.deepEqual(mesh.skin.joints.map(j => j.name), ['JointA', 'JointB', 'JointA']);
    assert.deepEqual(mesh.skin.joints.map(j => j.inverseBindMatrix.m41), [-1, -5, -2]);
    assert.equal(mesh.skin.joints[0].parent, undefined);
    assert.equal(mesh.skin.joints[1].parent, 0);
    assert.equal(mesh.skin.joints[2].parent, undefined);
    assert.deepEqual(Array.from(mesh.skin.jointOffsets), [0, 4, 8, 12]);
  }
  assert.deepEqual(Array.from(meshA.skin.jointIndices), [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(Array.from(meshB.skin.jointIndices), [2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2]);
  assert.deepEqual(Array.from(meshC.skin.jointIndices), [0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(meshA.skin.joints[0].inverseBindMatrix.m41, -1);
  assert.equal(meshA.skin.joints[1].inverseBindMatrix.m41, -5);
  assert.equal(meshB.skin.joints[2].inverseBindMatrix.m41, -2);

  assert.equal(model.nodes[2].type, 'Joint');
  assert.equal(model.nodes[2].jointIndex, 0);
  assert.equal(model.nodes[3].type, 'Joint');
  assert.equal(model.nodes[3].jointIndex, 1);

  const flex = model.animationClips.Flex;
  assert.ok(flex);
  const slot0Keys = flex.keyframes.filter(k => k.boneIndex === 0).sort((a, b) => a.time - b.time);
  const slot2Keys = flex.keyframes.filter(k => k.boneIndex === 2).sort((a, b) => a.time - b.time);
  const slot1Keys = flex.keyframes.filter(k => k.boneIndex === 1).sort((a, b) => a.time - b.time);
  assert.deepEqual(slot0Keys.map(k => k.time), [0, 0.5, 1]);
  assert.deepEqual(slot2Keys.map(k => k.time), [0, 0.5, 1]);
  assert.deepEqual(slot1Keys.map(k => k.time), [0, 1]);
  arrayClose(slot0Keys.map(k => k.transform[12]), [0, 10, 20], 1e-5, 'slot0 translation keyframes');
  arrayClose(slot2Keys.map(k => k.transform[12]), [0, 10, 20], 1e-5, 'slot2 translation keyframes');
  arrayClose(slot1Keys.map(k => k.transform[12]), [0, 5], 1e-5, 'slot1 translation keyframes');

  assert.equal(flex.boneTracks.length, 3);
  assert.deepEqual(flex.boneTracks.map(t => t.boneIndex).sort((a, b) => a - b), [0, 1, 2]);
  for (const slot of [0, 2]) {
    const track = flex.boneTracks.find(t => t.boneIndex === slot);
    assert.ok(track, `missing boneTrack for slot ${slot}`);
    assert.ok(track.translation, `missing translation channel for slot ${slot}`);
    assert.equal(track.translation.interpolation, 'STEP');
    arrayClose(track.translation.values, [0, 0, 0, 10, 0, 0, 20, 0, 0]);
    arrayClose(track.restTranslation, [0, 0, 0]);
  }
  const sampler = new AnimationSampler(flex, 3);
  const q25 = sampler.sample(0.25, false);
  close(q25.get(0).m41, 0, 1e-5, 'slot0 sampled STEP at 0.25');
  close(q25.get(2).m41, 0, 1e-5, 'slot2 sampled STEP at 0.25');
  close(q25.get(1).m41, 1.25, 1e-4, 'slot1 sampled LINEAR at 0.25');
  const q75 = sampler.sample(0.75, false);
  close(q75.get(0).m41, 10, 1e-5, 'slot0 sampled STEP at 0.75');
  close(q75.get(2).m41, 10, 1e-5, 'slot2 sampled STEP at 0.75');
  close(q75.get(1).m41, 3.75, 1e-4, 'slot1 sampled LINEAR at 0.75');
}

// ---------------------------------------------------------------------------
// 14. KHR_lights_punctual: directional/point/spot properties, world transform,
//     node.lightIndex, SceneNode.extensions, metadata.extensions and validation
// ---------------------------------------------------------------------------
{
  const lightDoc = {
    asset: { version: '2.0' },
    extensionsUsed: ['KHR_lights_punctual'],
    extensionsRequired: ['KHR_lights_punctual'],
    extensions: {
      KHR_lights_punctual: {
        lights: [
          { name: 'Sun', type: 'directional', color: [1, 0.5, 0.25], intensity: 2 },
          { name: 'Bulb', type: 'point', color: [0.2, 0.4, 0.6], intensity: 3, range: 12 },
          {
            name: 'Spot',
            type: 'spot',
            color: [1, 1, 1],
            intensity: 4,
            range: 20,
            spot: { innerConeAngle: Math.PI / 6, outerConeAngle: Math.PI / 3 }
          },
          { name: 'DefaultPoint', type: 'point' }
        ]
      },
      VENDOR_top: { enabled: true }
    },
    nodes: [
      { name: 'LightRig', translation: [10, 0, 0], scale: [2, 2, 2], children: [1, 2, 3] },
      {
        name: 'SunNode',
        translation: [1, 0, 0],
        extensions: { KHR_lights_punctual: { light: 0 }, VENDOR_node: { tag: 'sun' } }
      },
      {
        name: 'BulbNode',
        translation: [0, 2, 0],
        extensions: { KHR_lights_punctual: { light: 1 } }
      },
      {
        name: 'SpotNode',
        translation: [0, 0, 3],
        extensions: { KHR_lights_punctual: { light: 2 } }
      }
    ],
    scenes: [{ nodes: [0] }]
  };
  const model = legacyParse(JSON.stringify(lightDoc));
  assert.ok(Array.isArray(model.lights));
  assert.equal(model.lights.length, 4);
  const [sun, bulb, spot, defaultPoint] = model.lights;
  assert.equal(sun.name, 'Sun');
  assert.equal(sun.type, 'Directional');
  assert.equal(sun.intensity, 2);
  arrayClose([sun.color.x, sun.color.y, sun.color.z], [1, 0.5, 0.25], 1e-6, 'directional light color');
  assert.equal(sun.range, undefined);
  assert.equal(sun.nodeIndex, 1);
  const sunWorld = sun.worldTransform.values;
  arrayClose(sunWorld, [
    2, 0, 0, 0,
    0, 2, 0, 0,
    0, 0, 2, 0,
    12, 0, 0, 1
  ], 1e-6, 'directional light worldTransform');

  assert.equal(bulb.name, 'Bulb');
  assert.equal(bulb.type, 'Point');
  assert.equal(bulb.intensity, 3);
  arrayClose([bulb.color.x, bulb.color.y, bulb.color.z], [0.2, 0.4, 0.6], 1e-6, 'point light color');
  assert.equal(bulb.range, 12);
  assert.equal(bulb.nodeIndex, 2);
  arrayClose(bulb.worldTransform.values.subarray(12, 15), [10, 4, 0], 1e-6, 'point light world translation');

  assert.equal(spot.name, 'Spot');
  assert.equal(spot.type, 'Spot');
  assert.equal(spot.intensity, 4);
  assert.equal(spot.range, 20);
  close(spot.innerConeAngle, 30, 1e-5, 'spot inner cone degrees');
  close(spot.coneAngle, 60, 1e-5, 'spot outer cone degrees');
  assert.equal(spot.nodeIndex, 3);
  arrayClose(spot.worldTransform.values.subarray(12, 15), [10, 0, 6], 1e-6, 'spot light world translation');

  assert.equal(defaultPoint.type, 'Point');
  arrayClose([defaultPoint.color.x, defaultPoint.color.y, defaultPoint.color.z], [1, 1, 1], 1e-6, 'default light color');
  assert.equal(defaultPoint.intensity, 1);
  assert.equal(defaultPoint.nodeIndex, undefined);
  assert.equal(defaultPoint.worldTransform, undefined);

  // Node light attachment and raw extensions preserved.
  assert.equal(model.nodes[1].lightIndex, 0);
  assert.equal(model.nodes[2].lightIndex, 1);
  assert.equal(model.nodes[3].lightIndex, 2);
  assert.equal(model.nodes[0].lightIndex, undefined);
  assert.equal(model.nodes[1].extensions.KHR_lights_punctual.light, 0);
  assert.equal(model.nodes[1].extensions.VENDOR_node.tag, 'sun');
  assert.equal(model.nodes[0].extensions, undefined);

  // Top-level extensions survive in metadata.
  assert.deepEqual(model.metadata.extensionsUsed, ['KHR_lights_punctual']);
  assert.deepEqual(model.metadata.extensionsRequired, ['KHR_lights_punctual']);
  assert.ok(model.metadata.extensions);
  assert.equal(model.metadata.extensions.KHR_lights_punctual.lights.length, 4);
  assert.equal(model.metadata.extensions.VENDOR_top.enabled, true);

  const cloneDoc = () => JSON.parse(JSON.stringify(lightDoc));
  {
    const missingTop = cloneDoc();
    delete missingTop.extensions.KHR_lights_punctual;
    expectThrow(() => legacyParse(JSON.stringify(missingTop)), /KHR_lights_punctual|顶层/, 'light node ref without top-level definition');
  }
  {
    const badIndex = cloneDoc();
    badIndex.nodes[1].extensions.KHR_lights_punctual.light = 99;
    expectThrow(() => legacyParse(JSON.stringify(badIndex)), /灯光索引|越界/, 'light index out of range');
  }
  {
    const badType = cloneDoc();
    badType.extensions.KHR_lights_punctual.lights[0].type = 'area';
    expectThrow(() => legacyParse(JSON.stringify(badType)), /灯光类型|不支持/, 'unsupported light type');
  }
  {
    const badSpotOrder = cloneDoc();
    badSpotOrder.extensions.KHR_lights_punctual.lights[2].spot.innerConeAngle = Math.PI / 3;
    badSpotOrder.extensions.KHR_lights_punctual.lights[2].spot.outerConeAngle = Math.PI / 4;
    expectThrow(() => legacyParse(JSON.stringify(badSpotOrder)), /spot|innerConeAngle/, 'spot inner angle >= outer');
  }
  {
    const badSpotOuter = cloneDoc();
    badSpotOuter.extensions.KHR_lights_punctual.lights[2].spot.outerConeAngle = Math.PI;
    expectThrow(() => legacyParse(JSON.stringify(badSpotOuter)), /spot|outerConeAngle/, 'spot outer angle > PI/2');
  }
  {
    const badColor = cloneDoc();
    badColor.extensions.KHR_lights_punctual.lights[0].color = [-1, 0, 0];
    expectThrow(() => legacyParse(JSON.stringify(badColor)), /颜色/, 'negative light color');
  }
  {
    const badIntensity = cloneDoc();
    badIntensity.extensions.KHR_lights_punctual.lights[0].intensity = -1;
    expectThrow(() => legacyParse(JSON.stringify(badIntensity)), /强度/, 'negative light intensity');
  }
  {
    const badRange = cloneDoc();
    badRange.extensions.KHR_lights_punctual.lights[1].range = 0;
    expectThrow(() => legacyParse(JSON.stringify(badRange)), /范围/, 'non-positive light range');
  }
}

// ---------------------------------------------------------------------------
// 15. KHR_materials_variants metadata retention (runtime selection/validation in
//     the compression & extension section below).
// ---------------------------------------------------------------------------
{
  const base = makeTriangleDoc();
  const doc = JSON.parse(JSON.stringify(base.doc));
  doc.extensionsUsed = ['KHR_materials_variants'];
  doc.extensions = {
    KHR_materials_variants: {
      variants: [{ name: 'Red' }, { name: 'Blue' }]
    },
    VENDOR_keep: { value: 1 }
  };
  doc.materials = [{ name: 'RedMat' }, { name: 'BlueMat' }];
  doc.meshes[0].extensions = {
    KHR_materials_variants: { meshLevel: true, nested: { keep: 'yes' } }
  };
  doc.meshes[0].primitives[0].material = 0;
  doc.meshes[0].primitives[0].extensions = {
    KHR_materials_variants: {
      mappings: [
        { material: 0, variants: [0] },
        { material: 1, variants: [1] }
      ]
    }
  };
  const model = legacyParse(JSON.stringify(doc));
  assert.equal(model.meshes.length, 1);
  assert.ok(model.metadata.extensions);
  assert.deepEqual(
    model.metadata.extensions.KHR_materials_variants.variants.map(v => v.name),
    ['Red', 'Blue']
  );
  assert.equal(model.metadata.extensions.VENDOR_keep.value, 1);
  const mesh = model.meshes[0];
  assert.deepEqual(mesh.extensions, {
    KHR_materials_variants: { meshLevel: true, nested: { keep: 'yes' } }
  });
  assert.equal(mesh.primitiveInfos.length, 1);
  assert.equal(mesh.primitiveInfos[0].material, 'RedMat');
  const mappings = mesh.primitiveInfos[0].extensions.KHR_materials_variants.mappings;
  assert.deepEqual(mappings, [
    { material: 0, variants: [0] },
    { material: 1, variants: [1] }
  ]);
  // Mutating model-side extension data must not affect the source document.
  mesh.extensions.KHR_materials_variants.nested.keep = 'changed';
  mappings[0].variants.push(99);
  assert.equal(doc.meshes[0].extensions.KHR_materials_variants.nested.keep, 'yes');
  assert.deepEqual(doc.meshes[0].primitives[0].extensions.KHR_materials_variants.mappings[0].variants, [0]);

  const required = JSON.parse(JSON.stringify(doc));
  required.extensionsRequired = ['KHR_materials_variants'];
  const requiredModel = legacyParse(JSON.stringify(required));
  assert.equal(requiredModel.meshes[0].faces[0].material, 'RedMat', 'required variants defaults to primitive.material');
  assert.deepEqual(requiredModel.metadata.extensionsRequired, ['KHR_materials_variants']);
}

// ---------------------------------------------------------------------------
// 16. Resource budgets: zero-backed accessor limit, maxTotalVertices /
//     maxTotalTriangles / maxUVSets / maxTotalAttributeBytes
//     (multi-primitive and multi-instance accumulation)
// ---------------------------------------------------------------------------
{
  // Zero-backed accessor: 210000 * VEC3 = 630000 components > default 524288.
  const zeroDoc = {
    asset: { version: '2.0' },
    accessors: [{ componentType: 5126, count: 210000, type: 'VEC3' }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }]
  };
  const zeroErr = expectThrow(
    () => legacyParse(JSON.stringify(zeroDoc)),
    /零初始化|maxZeroBackedAccessorComponents|上限/,
    'zero-backed accessor over default component budget'
  );
  assert.match(zeroErr.message, /options\.maxZeroBackedAccessorComponents/, 'zero-backed error suggests option');
  const zeroAllowed = legacyParse(JSON.stringify(zeroDoc), { maxZeroBackedAccessorComponents: 630000 });
  assert.equal(zeroAllowed.meshes[0].vertices.length / 4, 210000);
  assert.equal(zeroAllowed.meshes[0].faces.length, 70000);

  // Default vertex budget (4,000,000) with raised zero-backed accessor allowance.
  const overVerticesDoc = {
    asset: { version: '2.0' },
    accessors: [{ componentType: 5126, count: 4000001, type: 'VEC3' }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 0 }] }],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }]
  };
  const overVerticesErr = expectThrow(
    () => legacyParse(JSON.stringify(overVerticesDoc), { maxZeroBackedAccessorComponents: 12100000 }),
    /顶点数.*4000000|maxTotalVertices/,
    'default maxTotalVertices limit'
  );
  assert.match(overVerticesErr.message, /options\.maxTotalVertices/, 'vertex limit error suggests option');

  // Default triangle/element budget (2,000,000): 6,000,003 indices => 2,000,001 triangles.
  const overTrianglesDoc = {
    asset: { version: '2.0' },
    accessors: [
      { componentType: 5126, count: 3, type: 'VEC3' },
      { componentType: 5125, count: 6000003, type: 'SCALAR' }
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }]
  };
  const overTrianglesErr = expectThrow(
    () => legacyParse(JSON.stringify(overTrianglesDoc), { maxZeroBackedAccessorComponents: 7000000 }),
    /三角形\/图元元素数|maxTotalTriangles/,
    'default maxTotalTriangles limit'
  );
  assert.match(overTrianglesErr.message, /options\.maxTotalTriangles/, 'triangle limit error suggests option');

  // Small fixture with two primitives sharing accessors: totals are per output, not deduplicated.
  const multiPrimitiveDoc = {
    asset: { version: '2.0' },
    accessors: [
      { componentType: 5126, count: 3, type: 'VEC3' },
      { componentType: 5123, count: 3, type: 'SCALAR' }
    ],
    meshes: [{
      primitives: [
        { attributes: { POSITION: 0 }, indices: 1 },
        { attributes: { POSITION: 0 }, indices: 1 }
      ]
    }],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }]
  };
  expectThrow(
    () => legacyParse(JSON.stringify(multiPrimitiveDoc), { maxTotalVertices: 5 }),
    /顶点数.*maxTotalVertices/,
    'multi-primitive maxTotalVertices accumulation'
  );
  expectThrow(
    () => legacyParse(JSON.stringify(multiPrimitiveDoc), { maxTotalVertices: 6, maxTotalTriangles: 1 }),
    /三角形.*maxTotalTriangles/,
    'multi-primitive maxTotalTriangles accumulation'
  );
  const multiPrimitiveOk = legacyParse(JSON.stringify(multiPrimitiveDoc), { maxTotalVertices: 6, maxTotalTriangles: 2 });
  assert.equal(multiPrimitiveOk.meshes[0].vertices.length / 4, 6);
  assert.equal(multiPrimitiveOk.meshes[0].faces.length, 2);
  expectThrow(
    () => legacyParse(JSON.stringify(multiPrimitiveDoc), { maxTotalVertices: 0 }),
    /maxTotalVertices/,
    'invalid maxTotalVertices option'
  );

  // Three scene instances of one triangle: accumulated output budget.
  const instancesDoc = {
    asset: { version: '2.0' },
    accessors: [
      { componentType: 5126, count: 3, type: 'VEC3' },
      { componentType: 5123, count: 3, type: 'SCALAR' }
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    nodes: [{ mesh: 0 }, { mesh: 0 }, { mesh: 0 }],
    scenes: [{ nodes: [0, 1, 2] }]
  };
  expectThrow(
    () => legacyParse(JSON.stringify(instancesDoc), { maxTotalVertices: 8 }),
    /输出顶点总数.*maxTotalVertices/,
    'multi-instance maxTotalVertices accumulation'
  );
  expectThrow(
    () => legacyParse(JSON.stringify(instancesDoc), { maxTotalTriangles: 2 }),
    /输出三角形\/图元元素总数.*maxTotalTriangles/,
    'multi-instance maxTotalTriangles accumulation'
  );
  const instancesOk = legacyParse(JSON.stringify(instancesDoc), { maxTotalVertices: 9, maxTotalTriangles: 3 });
  assert.equal(instancesOk.meshes.length, 3);
  assert.equal(instancesOk.meshes.reduce((sum, m) => sum + m.faces.length, 0), 3);

  // --- maxUVSets / maxTotalAttributeBytes --------------------------------

  const makeUvAmplifyGlb = (vertexCount, triCount, channels) => {
    const w = makeBinWriter();
    const positions = new Float32Array(vertexCount * 3);
    for (let i = 0; i < vertexCount; i++) {
      positions[i * 3] = i % 1024;
      positions[i * 3 + 1] = Math.floor(i / 1024);
      positions[i * 3 + 2] = (i % 97) / 97;
    }
    const uvs = new Float32Array(vertexCount * 2);
    for (let i = 0; i < vertexCount; i++) {
      uvs[i * 2] = ((i % 251) + 0.5) / 251;
      uvs[i * 2 + 1] = ((i % 127) + 1) / 127;
    }
    const indices = new Uint32Array(triCount * 3);
    for (let t = 0; t < triCount; t++) {
      const base = (t * 3) % (vertexCount - 3);
      indices[t * 3] = base;
      indices[t * 3 + 1] = base + 1;
      indices[t * 3 + 2] = base + 2;
    }
    const bufferViews = [w.addView(positions), w.addView(indices), w.addView(uvs)];
    const bin = w.bytes();
    const attributes = { POSITION: 0 };
    const channelList = Array.isArray(channels) ? channels : Array.from({ length: channels }, (_, c) => c);
    for (const channel of channelList) attributes[`TEXCOORD_${channel}`] = 2;
    const doc = {
      asset: { version: '2.0' },
      buffers: [{ byteLength: bin.length }],
      bufferViews,
      accessors: [
        makeAccessor(5126, vertexCount, 'VEC3', 0),
        makeAccessor(5125, triCount * 3, 'SCALAR', 1),
        makeAccessor(5126, vertexCount, 'VEC2', 2)
      ],
      meshes: [{ name: 'UvAmplify', primitives: [{ attributes, indices: 1 }] }],
      nodes: [{ mesh: 0 }],
      scenes: [{ nodes: [0] }],
      scene: 0
    };
    return makeGlb(doc, bin);
  };

  // 128 TEXCOORD channels sharing one UV accessor (100k vertices, 10k tris).
  // Default maxUVSets=8 must reject before allocating any UV output arrays.
  const uvAmplify128 = makeUvAmplifyGlb(100000, 10000, 128);
  const uvRejectAbBefore = process.memoryUsage().arrayBuffers;
  const uv128Err = expectThrow(
    () => legacyParse(uvAmplify128),
    /TEXCOORD 集合数量 128 超过上限 8（可通过 options\.maxUVSets 调整）/,
    'default maxUVSets rejects 128 TEXCOORD channels'
  );
  assert.match(uv128Err.message, /mesh\[0\]\.primitives\[0\]/, 'UV channel limit error includes primitive index');
  assert.match(uv128Err.message, /options\.maxUVSets/, 'UV channel limit error suggests option');
  const uvRejectAbAfter = process.memoryUsage().arrayBuffers;
  assert.ok(
    uvRejectAbAfter - uvRejectAbBefore < 16 * 1024 * 1024,
    `UV channel rejection must not allocate UV arrays (arrayBuffers delta ${uvRejectAbAfter - uvRejectAbBefore})`
  );

  // 100000 * (16 + 128 * 8) = 104000000 bytes exact attribute estimate.
  expectThrow(
    () => legacyParse(uvAmplify128, { maxUVSets: 128, maxTotalAttributeBytes: 103999999 }),
    /输出属性字节累计 104000000 超过模型上限 103999999（可通过 options\.maxTotalAttributeBytes 调整）/,
    '128-channel model rejects under-estimated attribute budget'
  );
  const uv128Model = legacyParse(uvAmplify128, { maxUVSets: 128, maxTotalAttributeBytes: 104000000 });
  const uv128Mesh = uv128Model.meshes[0];
  assert.equal(uv128Mesh.uvSetChannels.length, 128, '128-channel channel list');
  assert.deepEqual(uv128Mesh.uvSetChannels.slice(0, 3), [0, 1, 2]);
  assert.equal(uv128Mesh.uvSetChannels[127], 127);
  assert.equal(uv128Mesh.uvSets.length, 128, '128 UV sets emitted');
  assert.equal(uv128Mesh.uvSets[0].name, 'TEXCOORD_0');
  assert.equal(uv128Mesh.uvSets[127].name, 'TEXCOORD_127');
  assert.equal(uv128Mesh.uvSets[0].textureCoordinates, uv128Mesh.textureCoordinates, 'uvSets[0] aliases primary textureCoordinates');
  const uvExpected0 = 0.5 / 251;
  const uvExpectedV0 = 1 / 127;
  const uvLast = 99999;
  const uvExpectedULast = ((uvLast % 251) + 0.5) / 251;
  const uvExpectedVLast = ((uvLast % 127) + 1) / 127;
  for (const index of [0, 1, 63, 127]) {
    const uvArray = uv128Mesh.uvSets[index].textureCoordinates;
    assert.ok(uvArray instanceof Float32Array, `uvSets[${index}] must be Float32Array`);
    assert.equal(uvArray.length, 200000, `uvSets[${index}] length`);
    close(uvArray[0], uvExpected0, 1e-6, `uvSets[${index}] u0`);
    close(uvArray[1], uvExpectedV0, 1e-6, `uvSets[${index}] v0`);
    close(uvArray[uvLast * 2], uvExpectedULast, 1e-6, `uvSets[${index}] uLast`);
    close(uvArray[uvLast * 2 + 1], uvExpectedVLast, 1e-6, `uvSets[${index}] vLast`);
  }

  // 8 channels (default maxUVSets allows) at 100k vertices:
  // 100000 * (16 + 8 * 8) = 8000000 bytes.
  const uvAmplify8 = makeUvAmplifyGlb(100000, 10000, 8);
  const uv8RejectAbBefore = process.memoryUsage().arrayBuffers;
  const uv8SmallErr = expectThrow(
    () => legacyParse(uvAmplify8, { maxTotalAttributeBytes: 7999999 }),
    /输出属性字节累计 8000000 超过模型上限 7999999（可通过 options\.maxTotalAttributeBytes 调整）/,
    'attribute budget rejects 8-UV 100k model before allocating arrays'
  );
  assert.match(uv8SmallErr.message, /options\.maxTotalAttributeBytes/, 'attribute budget error suggests option');
  const uv8RejectAbAfter = process.memoryUsage().arrayBuffers;
  assert.ok(
    uv8RejectAbAfter - uv8RejectAbBefore < 16 * 1024 * 1024,
    `attribute budget rejection must not allocate output arrays (arrayBuffers delta ${uv8RejectAbAfter - uv8RejectAbBefore})`
  );
  const uv8Model = legacyParse(uvAmplify8);
  assert.equal(uv8Model.meshes[0].uvSets.length, 8, 'default maxUVSets=8 accepts 8 channels');
  assert.equal(uv8Model.meshes[0].uvSetChannels[7], 7);
  arrayClose(uv8Model.meshes[0].uvSets[0].textureCoordinates.subarray(0, 4), [uvExpected0, uvExpectedV0, ((1 % 251) + 0.5) / 251, ((1 % 127) + 1) / 127], 1e-6, '8-channel UV values');

  // Sparse high channel numbers: TEXCOORD_1000000 must count as one channel and
  // must not preallocate a million-entry structure.
  const makeSparseUvGlb = (channels) => {
    const w = makeBinWriter();
    const posView = w.addView(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]));
    const idxView = w.addView(new Uint16Array([0, 1, 2]));
    const uvView = w.addView(new Float32Array([0.1, 0.2, 0.3, 0.4, 0.5, 0.6]));
    const bin = w.bytes();
    const attributes = { POSITION: 0 };
    for (const channel of channels) attributes[`TEXCOORD_${channel}`] = 2;
    const doc = {
      asset: { version: '2.0' },
      buffers: [{ byteLength: bin.length }],
      bufferViews: [posView, idxView, uvView],
      accessors: [
        makeAccessor(5126, 3, 'VEC3', 0),
        makeAccessor(5123, 3, 'SCALAR', 1),
        makeAccessor(5126, 3, 'VEC2', 2)
      ],
      meshes: [{ primitives: [{ attributes, indices: 1 }] }],
      nodes: [{ mesh: 0 }],
      scenes: [{ nodes: [0] }],
      scene: 0
    };
    return makeGlb(doc, bin);
  };
  const sparseHighGlb = makeSparseUvGlb([1000000]);
  const sparseAbBefore = process.memoryUsage().arrayBuffers;
  const sparseStart = Date.now();
  const sparseModel = legacyParse(sparseHighGlb, { maxUVSets: 1 });
  const sparseElapsed = Date.now() - sparseStart;
  const sparseAbAfter = process.memoryUsage().arrayBuffers;
  const sparseMesh = sparseModel.meshes[0];
  assert.deepEqual(sparseMesh.uvSetChannels, [1000000], 'single high TEXCOORD channel counts as one');
  assert.equal(sparseMesh.uvSets, undefined, 'single UV set does not emit uvSets');
  assert.equal(sparseMesh.uvSetName, 'TEXCOORD_1000000');
  arrayClose(sparseMesh.textureCoordinates, [0.1, 0.2, 0.3, 0.4, 0.5, 0.6], 1e-6, 'sparse high channel UV values');
  assert.ok(
    sparseAbAfter - sparseAbBefore < 4 * 1024 * 1024,
    `high TEXCOORD number must not preallocate channels (arrayBuffers delta ${sparseAbAfter - sparseAbBefore})`
  );
  assert.ok(sparseElapsed < 2000, `sparse high channel parse took ${sparseElapsed}ms`);
  const sparsePairGlb = makeSparseUvGlb([1000000, 0]);
  expectThrow(
    () => legacyParse(sparsePairGlb, { maxUVSets: 1 }),
    /TEXCOORD 集合数量 2 超过上限 1（可通过 options\.maxUVSets 调整）/,
    'maxUVSets counts actual channels of sparse pair'
  );
  const sparsePair = legacyParse(sparsePairGlb, { maxUVSets: 2 });
  assert.deepEqual(sparsePair.meshes[0].uvSetChannels, [0, 1000000]);
  assert.deepEqual(sparsePair.meshes[0].uvSets.map(s => s.name), ['TEXCOORD_0', 'TEXCOORD_1000000']);
  assert.equal(sparsePair.meshes[0].uvSets[0].textureCoordinates, sparsePair.meshes[0].textureCoordinates);
  arrayClose(sparsePair.meshes[0].uvSets[1].textureCoordinates, [0.1, 0.2, 0.3, 0.4, 0.5, 0.6], 1e-6, 'sparse pair second channel');
  expectThrow(
    () => legacyParse(makeSparseUvGlb([1000001])),
    /TEXCOORD 集合编号非法 1000001/,
    'TEXCOORD channel number above 1000000 rejected'
  );

  // Mesh-level UV channel union across primitives is also limited.
  const multiPrimUvGlb = (() => {
    const w = makeBinWriter();
    const posView = w.addView(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]));
    const uvView = w.addView(new Float32Array([0, 0, 1, 0, 0, 1]));
    const idxView = w.addView(new Uint16Array([0, 1, 2]));
    const bin = w.bytes();
    const firstAttrs = { POSITION: 0 };
    for (let c = 0; c < 5; c++) firstAttrs[`TEXCOORD_${c}`] = 1;
    const secondAttrs = { POSITION: 0 };
    for (let c = 5; c < 9; c++) secondAttrs[`TEXCOORD_${c}`] = 1;
    const doc = {
      asset: { version: '2.0' },
      buffers: [{ byteLength: bin.length }],
      bufferViews: [posView, uvView, idxView],
      accessors: [
        makeAccessor(5126, 3, 'VEC3', 0),
        makeAccessor(5126, 3, 'VEC2', 1),
        makeAccessor(5123, 3, 'SCALAR', 2)
      ],
      meshes: [{ primitives: [
        { attributes: firstAttrs, indices: 2 },
        { attributes: secondAttrs, indices: 2 }
      ] }],
      nodes: [{ mesh: 0 }],
      scenes: [{ nodes: [0] }],
      scene: 0
    };
    return makeGlb(doc, bin);
  })();
  expectThrow(
    () => legacyParse(multiPrimUvGlb),
    /TEXCOORD 集合总数 9 超过上限 8（可通过 options\.maxUVSets 调整）/,
    'mesh-level UV channel union limit across primitives'
  );
  const multiPrimUvOk = legacyParse(multiPrimUvGlb, { maxUVSets: 9 });
  assert.deepEqual(multiPrimUvOk.meshes[0].uvSetChannels, [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(multiPrimUvOk.meshes[0].uvSets.length, 9);

  // maxTotalAttributeBytes counts vertices/normals/tangents/colors/UV arrays.
  // 3 vertices * (16 + 12 + 16 + 16 + 8) = 204 bytes.
  const fullAttrGlb = (() => {
    const w = makeBinWriter();
    const views = [];
    const accessors = [];
    const pushFloat = (values, type) => {
      const comps = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }[type];
      const viewIndex = views.length;
      views.push(w.addView(new Float32Array(values)));
      const accIndex = accessors.length;
      accessors.push(makeAccessor(5126, values.length / comps, type, viewIndex));
      return accIndex;
    };
    const posIndex = pushFloat([0, 0, 0, 1, 0, 0, 0, 1, 0], 'VEC3');
    const idxView = views.length;
    views.push(w.addView(new Uint16Array([0, 1, 2])));
    const idxIndex = accessors.length;
    accessors.push(makeAccessor(5123, 3, 'SCALAR', idxView));
    const attributes = {
      POSITION: posIndex,
      NORMAL: pushFloat([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3'),
      TANGENT: pushFloat([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1], 'VEC4'),
      COLOR_0: pushFloat([1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1], 'VEC4'),
      TEXCOORD_0: pushFloat([0, 0, 1, 0, 0, 1], 'VEC2')
    };
    const bin = w.bytes();
    const doc = {
      asset: { version: '2.0' },
      buffers: [{ byteLength: bin.length }],
      bufferViews: views,
      accessors,
      meshes: [{ primitives: [{ attributes, indices: idxIndex }] }],
      nodes: [{ mesh: 0 }],
      scenes: [{ nodes: [0] }],
      scene: 0
    };
    return makeGlb(doc, bin);
  })();
  const fullAttrErr = expectThrow(
    () => legacyParse(fullAttrGlb, { maxTotalAttributeBytes: 203 }),
    /输出属性字节累计 204 超过模型上限 203（可通过 options\.maxTotalAttributeBytes 调整）/,
    'attribute budget counts vertices/normals/tangents/colors/UV arrays'
  );
  assert.match(fullAttrErr.message, /options\.maxTotalAttributeBytes/, 'attribute budget error suggests option');
  const fullAttrOk = legacyParse(fullAttrGlb, { maxTotalAttributeBytes: 204 });
  assert.equal(fullAttrOk.meshes[0].faces.length, 1);
  assert.equal(fullAttrOk.meshes[0].colorAlphas.length, 3);

  // Morph target arrays are counted: 48 (vertices) + 36 (morph positions) = 84.
  const morphBudgetGlb = (() => {
    const w = makeBinWriter();
    const posView = w.addView(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]));
    const idxView = w.addView(new Uint16Array([0, 1, 2]));
    const deltaView = w.addView(new Float32Array([0.1, 0, 0, 0, 0.1, 0, 0, 0, 0.1]));
    const bin = w.bytes();
    const doc = {
      asset: { version: '2.0' },
      buffers: [{ byteLength: bin.length }],
      bufferViews: [posView, idxView, deltaView],
      accessors: [
        makeAccessor(5126, 3, 'VEC3', 0),
        makeAccessor(5123, 3, 'SCALAR', 1),
        makeAccessor(5126, 3, 'VEC3', 2)
      ],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, targets: [{ POSITION: 2 }] }] }],
      nodes: [{ mesh: 0 }],
      scenes: [{ nodes: [0] }],
      scene: 0
    };
    return makeGlb(doc, bin);
  })();
  expectThrow(
    () => legacyParse(morphBudgetGlb, { maxTotalAttributeBytes: 83 }),
    /输出属性字节累计 84 超过模型上限 83（可通过 options\.maxTotalAttributeBytes 调整）/,
    'attribute budget counts morph target arrays'
  );
  const morphBudgetOk = legacyParse(morphBudgetGlb, { maxTotalAttributeBytes: 84 });
  assert.equal(morphBudgetOk.meshes[0].morphTargets[0].positions.length, 9);

  // Skinning attributes are counted: 48 (vertices) + 16 (offsets, 3+1 uint32)
  // + 48 (jointIndices) + 48 (jointWeights) = 160 bytes per instance.
  const skinBudgetGlb = (() => {
    const w = makeBinWriter();
    const posView = w.addView(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]));
    const jointsView = w.addView(new Uint16Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
    const weightsView = w.addView(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]));
    const idxView = w.addView(new Uint16Array([0, 1, 2]));
    const ibmView = w.addView(new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]));
    const bin = w.bytes();
    const doc = {
      asset: { version: '2.0' },
      buffers: [{ byteLength: bin.length }],
      bufferViews: [posView, jointsView, weightsView, idxView, ibmView],
      accessors: [
        makeAccessor(5126, 3, 'VEC3', 0),
        makeAccessor(5123, 3, 'VEC4', 1),
        makeAccessor(5126, 3, 'VEC4', 2),
        makeAccessor(5123, 3, 'SCALAR', 3),
        makeAccessor(5126, 1, 'MAT4', 4)
      ],
      meshes: [{ primitives: [{ attributes: { POSITION: 0, JOINTS_0: 1, WEIGHTS_0: 2 }, indices: 3 }] }],
      skins: [{ joints: [1], inverseBindMatrices: 4 }],
      nodes: [{ mesh: 0, skin: 0 }, { name: 'Joint' }],
      scenes: [{ nodes: [0, 1] }],
      scene: 0
    };
    return makeGlb(doc, bin);
  })();
  expectThrow(
    () => legacyParse(skinBudgetGlb, { maxTotalAttributeBytes: 159 }),
    /输出属性字节累计 160 超过模型上限 159（可通过 options\.maxTotalAttributeBytes 调整）/,
    'attribute budget counts merged JOINTS/WEIGHTS arrays'
  );
  const skinBudgetOk = legacyParse(skinBudgetGlb, { maxTotalAttributeBytes: 160 });
  assert.equal(skinBudgetOk.meshes[0].skin.jointIndices.length, 12);

  // Multi-instance accumulation: 3 instances * (48 + 24) = 216 bytes.
  const instanceBudgetGlb = (() => {
    const w = makeBinWriter();
    const posView = w.addView(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]));
    const uvView = w.addView(new Float32Array([0, 0, 1, 0, 0, 1]));
    const idxView = w.addView(new Uint16Array([0, 1, 2]));
    const bin = w.bytes();
    const doc = {
      asset: { version: '2.0' },
      buffers: [{ byteLength: bin.length }],
      bufferViews: [posView, uvView, idxView],
      accessors: [
        makeAccessor(5126, 3, 'VEC3', 0),
        makeAccessor(5126, 3, 'VEC2', 1),
        makeAccessor(5123, 3, 'SCALAR', 2)
      ],
      meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 2 }] }],
      nodes: [{ mesh: 0 }, { mesh: 0 }, { mesh: 0 }],
      scenes: [{ nodes: [0, 1, 2] }],
      scene: 0
    };
    return makeGlb(doc, bin);
  })();
  const instanceBudgetErr1 = expectThrow(
    () => legacyParse(instanceBudgetGlb, { maxTotalAttributeBytes: 143 }),
    /输出属性字节累计 144 超过模型上限 143（可通过 options\.maxTotalAttributeBytes 调整）/,
    'multi-instance attribute budget accumulates second instance'
  );
  assert.match(instanceBudgetErr1.message, /options\.maxTotalAttributeBytes/, 'multi-instance budget error suggests option');
  expectThrow(
    () => legacyParse(instanceBudgetGlb, { maxTotalAttributeBytes: 150 }),
    /输出属性字节累计 216 超过模型上限 150（可通过 options\.maxTotalAttributeBytes 调整）/,
    'multi-instance attribute budget accumulates third instance'
  );
  const instanceBudgetOk = legacyParse(instanceBudgetGlb, { maxTotalAttributeBytes: 216 });
  assert.equal(instanceBudgetOk.meshes.length, 3);
  assert.notEqual(instanceBudgetOk.meshes[0].textureCoordinates, instanceBudgetOk.meshes[1].textureCoordinates);
  assert.notEqual(instanceBudgetOk.meshes[1].textureCoordinates, instanceBudgetOk.meshes[2].textureCoordinates);
  arrayClose(instanceBudgetOk.meshes[2].textureCoordinates, [0, 0, 1, 0, 0, 1], 1e-6, 'multi-instance UV copy');

  // Invalid budget options are rejected (0 / negative / NaN / fractional / Infinity).
  for (const [name, bad] of [
    ['maxUVSets', 0],
    ['maxUVSets', -1],
    ['maxUVSets', NaN],
    ['maxUVSets', 1.5],
    ['maxUVSets', Infinity],
    ['maxTotalAttributeBytes', 0],
    ['maxTotalAttributeBytes', -1024],
    ['maxTotalAttributeBytes', NaN],
    ['maxTotalAttributeBytes', 1.25],
    ['maxTotalAttributeBytes', Infinity]
  ]) {
    expectThrow(
      () => legacyParse(instanceBudgetGlb, { [name]: bad }),
      new RegExp(`options\\.${name}`),
      `invalid ${name}=${String(bad)}`
    );
  }
}

// ---------------------------------------------------------------------------
// 17. morphWeightTracks.meshIndex points at the output Model.meshes instance
//     (scene order / shared mesh instances); gltfMeshIndex keeps the source index
// ---------------------------------------------------------------------------
{
  const w = makeBinWriter();
  const bufferViews = [];
  const accessors = [];
  const addFloat = (values, type, count) => {
    const comps = { SCALAR: 1, VEC3: 3 }[type];
    assert.equal(values.length, count * comps, 'bad morph instance fixture construction');
    const view = w.addView(new Float32Array(values));
    const vi = bufferViews.length;
    bufferViews.push(view);
    const ai = accessors.length;
    accessors.push(makeAccessor(5126, count, type, vi));
    return ai;
  };
  const posView = w.addView(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]));
  const posVi = bufferViews.length;
  bufferViews.push(posView);
  const pos = accessors.length;
  accessors.push(makeAccessor(5126, 3, 'VEC3', posVi));
  const idxView = w.addView(new Uint16Array([0, 1, 2]));
  const idxVi = bufferViews.length;
  bufferViews.push(idxView);
  const idx = accessors.length;
  accessors.push(makeAccessor(5123, 3, 'SCALAR', idxVi));
  const morphPos = addFloat([1, 0, 0, 0, 1, 0, 0, 0, 1], 'VEC3', 3);
  const in01 = addFloat([0, 1], 'SCALAR', 2);
  const outNode0 = addFloat([0, 1], 'SCALAR', 2);
  const outNode2 = addFloat([1, 0], 'SCALAR', 2);
  const outNode3 = addFloat([0.5, 0.5], 'SCALAR', 2);
  const outNode4 = addFloat([0.25, 0.75], 'SCALAR', 2);
  const bin = w.bytes();
  const doc = makeDoc(bin, bufferViews, accessors, {
    meshes: [
      {
        name: 'MorphA',
        weights: [0],
        extras: { targetNames: ['Open'] },
        primitives: [{ attributes: { POSITION: pos }, indices: idx, targets: [{ POSITION: morphPos }] }]
      },
      {
        name: 'OtherB',
        primitives: [{ attributes: { POSITION: pos }, indices: idx }]
      }
    ],
    nodes: [
      { name: 'Node0', mesh: 0, weights: [0.1], translation: [1, 0, 0] },
      { name: 'Node1', mesh: 1, translation: [2, 0, 0] },
      { name: 'Node2', mesh: 0, weights: [0.2], translation: [3, 0, 0] },
      { name: 'Node3', mesh: 0, weights: [0.3], translation: [4, 0, 0] },
      { name: 'Node4', mesh: 0, weights: [0.4], translation: [5, 0, 0] }
    ],
    scenes: [{ nodes: [2, 1, 0, 3] }],
    animations: [{
      name: 'Weights',
      samplers: [
        { input: in01, output: outNode0, interpolation: 'LINEAR' },
        { input: in01, output: outNode2, interpolation: 'LINEAR' },
        { input: in01, output: outNode3, interpolation: 'LINEAR' },
        { input: in01, output: outNode4, interpolation: 'LINEAR' }
      ],
      channels: [
        { sampler: 0, target: { node: 0, path: 'weights' } },
        { sampler: 1, target: { node: 2, path: 'weights' } },
        { sampler: 2, target: { node: 3, path: 'weights' } },
        { sampler: 3, target: { node: 4, path: 'weights' } }
      ]
    }]
  });
  const model = legacyParse(JSON.stringify(doc));
  // Scene root order [2,1,0,3] determines output mesh order; node 4 is non-scene.
  assert.deepEqual(model.meshes.map(m => m.name), ['MorphA', 'OtherB', 'MorphA', 'MorphA']);
  assert.equal(model.nodes[2].meshIndex, 0);
  assert.equal(model.nodes[1].meshIndex, 1);
  assert.equal(model.nodes[0].meshIndex, 2);
  assert.equal(model.nodes[3].meshIndex, 3);
  assert.equal(model.nodes[4].meshIndex, undefined);
  assert.equal(model.nodes[0].gltfMeshIndex, 0);
  assert.equal(model.nodes[1].gltfMeshIndex, 1);
  assert.equal(model.nodes[4].gltfMeshIndex, 0);
  close(model.meshes[0].morphTargets[0].weight, 0.2, 1e-6, 'node2 instance default weight');
  close(model.meshes[2].morphTargets[0].weight, 0.1, 1e-6, 'node0 instance default weight');
  close(model.meshes[3].morphTargets[0].weight, 0.3, 1e-6, 'node3 instance default weight');

  const clip = model.animationClips.Weights;
  assert.equal(clip.morphWeightTracks.length, 4);
  const byNode = new Map(clip.morphWeightTracks.map(t => [t.nodeIndex, t]));
  const track0 = byNode.get(0);
  const track2 = byNode.get(2);
  const track3 = byNode.get(3);
  const track4 = byNode.get(4);
  assert.ok(track0 && track2 && track3 && track4);
  assert.equal(track0.meshIndex, 2, 'node0 track points to scene-ordered output mesh 2');
  assert.equal(track2.meshIndex, 0, 'node2 track points to first output instance');
  assert.equal(track3.meshIndex, 3, 'node3 track points to last output instance');
  assert.equal(track4.meshIndex, undefined, 'non-scene node has no output mesh instance');
  for (const track of [track0, track2, track3, track4]) {
    assert.equal(track.gltfMeshIndex, 0);
    assert.equal(track.meshName, 'MorphA');
    assert.equal(track.channel, 'Open');
  }
  assert.deepEqual(track0.keyframes.map(k => [k.time, k.weight]), [[0, 0], [1, 1]]);
  assert.deepEqual(track2.keyframes.map(k => [k.time, k.weight]), [[0, 1], [1, 0]]);
  assert.deepEqual(track3.keyframes.map(k => [k.time, k.weight]), [[0, 0.5], [1, 0.5]]);
  assert.deepEqual(track4.keyframes.map(k => [k.time, k.weight]), [[0, 0.25], [1, 0.75]]);
  // Track meshIndex agrees with the node instance and its baked morph weight.
  for (const track of [track0, track2, track3]) {
    assert.equal(track.meshIndex, model.nodes[track.nodeIndex].meshIndex);
  }
  const sampler = new AnimationSampler(clip, 0);
  close(sampler.sampleMorphWeight(track0, 0.5, false), 0.5, 1e-6, 'sampleMorphWeight on reordered track');
  close(sampler.sampleMorphWeight(track4, 0.5, false), 0.5, 1e-6, 'sampleMorphWeight on non-scene track');
}

// ---------------------------------------------------------------------------
// 18. GLTFLoader.load preserves AbortError name/reason for the main document
//     and for external-resource prefetch failures
// ---------------------------------------------------------------------------
{
  const okResponse = text => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    text: async () => text,
    arrayBuffer: async () => new TextEncoder().encode(text).buffer
  });
  const mainAbort = Object.assign(new Error('main aborted'), {
    name: 'AbortError',
    reason: { code: 'MAIN_ABORT' }
  });
  const errMain = await expectReject(
    legacyLoad('https://abort.test/model.gltf', {
      fetch: async () => { throw mainAbort; }
    }),
    /main aborted/,
    'main fetch AbortError rejection'
  );
  assert.equal(errMain.name, 'AbortError');
  assert.equal(errMain, mainAbort, 'AbortError object is rethrown without wrapping');
  assert.deepEqual(errMain.reason, { code: 'MAIN_ABORT' });

  const controller = new AbortController();
  const signalReason = Object.assign(new Error('signal aborted'), {
    name: 'AbortError',
    reason: { code: 'SIGNAL_ABORT' }
  });
  controller.abort(signalReason);
  let fetchCalled = false;
  const errSignal = await expectReject(
    legacyLoad('https://abort.test/model.gltf', {
      signal: controller.signal,
      fetch: async () => {
        fetchCalled = true;
        throw new Error('fetch must not run for an aborted signal');
      }
    }),
    /signal aborted/,
    'pre-aborted signal rejection'
  );
  assert.equal(fetchCalled, false);
  assert.equal(errSignal, signalReason);
  assert.equal(errSignal.name, 'AbortError');
  assert.deepEqual(errSignal.reason, { code: 'SIGNAL_ABORT' });

  const externalDoc = JSON.stringify({
    asset: { version: '2.0' },
    buffers: [{ uri: 'deps/geo.bin', byteLength: 12 }]
  });
  const depAbort = Object.assign(new Error('dependency aborted'), {
    name: 'AbortError',
    reason: { code: 'DEP_ABORT' }
  });
  const errDep = await expectReject(
    legacyLoad('https://abort.test/model.gltf', {
      fetch: async url => {
        if (String(url).endsWith('.gltf')) return okResponse(externalDoc);
        throw depAbort;
      }
    }),
    /dependency aborted/,
    'external prefetch AbortError rejection'
  );
  assert.equal(errDep.name, 'AbortError');
  assert.equal(errDep, depAbort, 'prefetch AbortError object is rethrown without wrapping');
  assert.deepEqual(errDep.reason, { code: 'DEP_ABORT' });

  // Prefetch path also surfaces signal.reason when the signal aborts mid-prefetch.
  const prefetchController = new AbortController();
  const prefetchReason = Object.assign(new Error('prefetch signal stopped'), {
    name: 'AbortError',
    reason: { code: 'PREFETCH_SIGNAL' }
  });
  const errPrefetchSignal = await expectReject(
    legacyLoad('https://abort.test/model.gltf', {
      signal: prefetchController.signal,
      fetch: async url => {
        if (String(url).endsWith('.gltf')) return okResponse(externalDoc);
        prefetchController.abort(prefetchReason);
        throw new Error('dependency transport failed');
      }
    }),
    /prefetch signal stopped/,
    'prefetch signal abort reason rejection'
  );
  assert.equal(errPrefetchSignal, prefetchReason);
  assert.equal(errPrefetchSignal.name, 'AbortError');
  assert.deepEqual(errPrefetchSignal.reason, { code: 'PREFETCH_SIGNAL' });
}

// ---------------------------------------------------------------------------
// 19. Mirror baking: tangent w flips once, shared face indices flip winding
//     once (signed volume stays positive and unchanged); cloneMesh keeps shared
//     and empty index arrays, uvSets[0] alias and independent extension fields
// ---------------------------------------------------------------------------
{
  const w = makeBinWriter();
  const pos = w.addView(new Float32Array([1, 0, 1, 2, 0, 1, 1, 1, 1]));
  const nor = w.addView(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]));
  const tan = w.addView(new Float32Array([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]));
  const uv = w.addView(new Float32Array([0, 0, 1, 0, 0, 1]));
  const idx = w.addView(new Uint16Array([0, 1, 2]));
  const bin = w.bytes();
  const doc = makeDoc(bin, [pos, nor, tan, uv, idx], [
    makeAccessor(5126, 3, 'VEC3', 0),
    makeAccessor(5126, 3, 'VEC3', 1),
    makeAccessor(5126, 3, 'VEC4', 2),
    makeAccessor(5126, 3, 'VEC2', 3),
    makeAccessor(5123, 3, 'SCALAR', 4)
  ], {
    meshes: [{
      name: 'MirrorTrig',
      primitives: [{
        attributes: { POSITION: 0, NORMAL: 1, TANGENT: 2, TEXCOORD_0: 3 },
        indices: 4
      }]
    }],
    nodes: [
      { name: 'Base', mesh: 0 },
      {
        name: 'Mirror',
        mesh: 0,
        matrix: [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 0, 0, 1]
      }
    ],
    scenes: [{ nodes: [0, 1] }]
  });
  const model = legacyParse(JSON.stringify(doc));
  assert.equal(model.meshes.length, 2);
  const baseMesh = model.meshes[0];
  const mirrored = model.meshes[1];
  const baseFace = baseMesh.faces[0];
  const mirrorFace = mirrored.faces[0];
  const shared = [
    'vertexIndices', 'textureIndices', 'normalIndices', 'tangentIndices'
  ];
  for (const key of shared) {
    assert.equal(baseFace[key], baseFace.vertexIndices, `base face shares ${key}`);
    assert.equal(mirrorFace[key], mirrorFace.vertexIndices, `mirrored face shares ${key}`);
  }
  assert.deepEqual(Array.from(baseFace.vertexIndices), [0, 1, 2]);
  assert.deepEqual(Array.from(mirrorFace.vertexIndices), [0, 2, 1], 'mirror flips winding exactly once');
  close(signedVolume(baseMesh), 1 / 6, 1e-6, 'base signed volume');
  assert.ok(signedVolume(mirrored) > 0, 'mirrored signed volume stays positive');
  close(signedVolume(mirrored), signedVolume(baseMesh), 1e-6, 'mirrored signed volume equals base');
  arrayClose(mirrored.vertices, [4, 0, 1, 1, 3, 0, 1, 1, 4, 1, 1, 1], 1e-5, 'mirrored positions');
  for (let v = 0; v < 3; v++) {
    arrayClose(Array.from(mirrored.normals.subarray(v * 3, v * 3 + 3)), [0, 0, 1], 1e-5, `mirror normal ${v}`);
    arrayClose(Array.from(mirrored.tangents.subarray(v * 4, v * 4 + 4)), [-1, 0, 0, -1], 1e-5, `mirror tangent+w ${v}`);
  }
  assert.equal(baseMesh.tangents[3], 1, 'positive determinant keeps tangent w');
}

{
  const w = makeBinWriter();
  const pos = w.addView(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]));
  const nor = w.addView(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]));
  const tan = w.addView(new Float32Array([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]));
  const uv0 = w.addView(new Float32Array([0, 0, 1, 0, 0, 1]));
  const uv1 = w.addView(new Float32Array([0.1, 0.2, 0.3, 0.4, 0.5, 0.6]));
  const color = w.addView(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]));
  const triIdx = w.addView(new Uint16Array([0, 1, 2]));
  const lineIdx = w.addView(new Uint16Array([0, 1, 1, 2]));
  const bin = w.bytes();
  const doc = makeDoc(bin, [pos, nor, tan, uv0, uv1, color, triIdx, lineIdx], [
    makeAccessor(5126, 3, 'VEC3', 0),
    makeAccessor(5126, 3, 'VEC3', 1),
    makeAccessor(5126, 3, 'VEC4', 2),
    makeAccessor(5126, 3, 'VEC2', 3),
    makeAccessor(5126, 3, 'VEC2', 4),
    makeAccessor(5126, 3, 'VEC3', 5),
    makeAccessor(5123, 3, 'SCALAR', 6),
    makeAccessor(5123, 4, 'SCALAR', 7)
  ], {
    extensionsUsed: ['KHR_materials_variants'],
    extensions: {
      KHR_materials_variants: { variants: [{ name: 'Red' }, { name: 'Blue' }] }
    },
    materials: [{ name: 'M0' }, { name: 'M1' }, { name: 'M2' }],
    meshes: [{
      name: 'CloneMesh',
      extensions: {
        KHR_materials_variants: { source: 'mesh', nested: { keep: true } }
      },
      primitives: [
        {
          attributes: {
            POSITION: 0,
            NORMAL: 1,
            TANGENT: 2,
            TEXCOORD_0: 3,
            TEXCOORD_1: 4,
            COLOR_0: 5
          },
          indices: 6,
          material: 0,
          extensions: {
            KHR_materials_variants: {
              mappings: [
                { material: 0, variants: [0] },
                { material: 1, variants: [1] }
              ]
            }
          }
        },
        {
          mode: 1,
          attributes: { POSITION: 0 },
          indices: 7,
          material: 1,
          extensions: {
            KHR_materials_variants: {
              mappings: [{ material: 1, variants: [1] }]
            }
          }
        },
        {
          mode: 0,
          attributes: { POSITION: 0 },
          indices: 6,
          material: 2
        },
        {
          attributes: { POSITION: 0 },
          indices: 6,
          material: 0
        }
      ]
    }],
    nodes: [
      { name: 'A', mesh: 0 },
      { name: 'B', mesh: 0, translation: [5, 0, 0] }
    ],
    scenes: [{ nodes: [0, 1] }]
  });
  const model = legacyParse(JSON.stringify(doc));
  assert.equal(model.meshes.length, 2);
  const a = model.meshes[0];
  const b = model.meshes[1];
  assert.equal(a.name, 'CloneMesh');
  assert.equal(b.name, 'CloneMesh');

  // Nested extensions are deep-copied per instance and isolated from the source doc.
  assert.deepEqual(a.extensions, {
    KHR_materials_variants: { source: 'mesh', nested: { keep: true } }
  });
  assert.deepEqual(b.extensions, a.extensions);
  assert.notEqual(a.extensions, b.extensions);
  assert.notEqual(a.extensions.KHR_materials_variants, b.extensions.KHR_materials_variants);
  assert.notEqual(
    a.extensions.KHR_materials_variants.nested,
    b.extensions.KHR_materials_variants.nested
  );
  assert.deepEqual(
    a.primitiveInfos[0].extensions.KHR_materials_variants.mappings,
    [
      { material: 0, variants: [0] },
      { material: 1, variants: [1] }
    ]
  );
  assert.deepEqual(
    a.primitiveInfos[1].extensions.KHR_materials_variants.mappings,
    [{ material: 1, variants: [1] }]
  );
  assert.ok(a.primitiveInfos !== b.primitiveInfos);
  assert.ok(a.primitiveInfos[0] !== b.primitiveInfos[0]);
  assert.ok(
    a.primitiveInfos[0].extensions.KHR_materials_variants !==
    b.primitiveInfos[0].extensions.KHR_materials_variants
  );
  assert.ok(
    a.primitiveInfos[0].extensions.KHR_materials_variants.mappings !==
    b.primitiveInfos[0].extensions.KHR_materials_variants.mappings
  );
  a.extensions.KHR_materials_variants.nested.keep = false;
  a.primitiveInfos[0].extensions.KHR_materials_variants.mappings[0].variants.push(99);
  a.primitiveInfos[0].vertexCount = 9999;
  assert.equal(b.extensions.KHR_materials_variants.nested.keep, true, 'instance B extensions unaffected');
  assert.deepEqual(
    b.primitiveInfos[0].extensions.KHR_materials_variants.mappings[0].variants,
    [0],
    'instance B nested mappings unaffected'
  );
  assert.equal(b.primitiveInfos[0].vertexCount, 3, 'instance B primitiveInfos unaffected');
  assert.equal(doc.meshes[0].extensions.KHR_materials_variants.nested.keep, true, 'source doc unaffected');
  assert.deepEqual(
    doc.meshes[0].primitives[0].extensions.KHR_materials_variants.mappings[0].variants,
    [0],
    'source doc mappings unaffected'
  );

  // lineMaterials / pointMaterials / uvSetChannels arrays are per-instance.
  assert.deepEqual(a.lineMaterials, ['M1', 'M1']);
  assert.deepEqual(a.pointMaterials, ['M2', 'M2', 'M2']);
  assert.notEqual(a.lineMaterials, b.lineMaterials);
  assert.notEqual(a.pointMaterials, b.pointMaterials);
  assert.deepEqual(a.primitiveInfos.map(i => i.material), ['M0', 'M1', 'M2', 'M0']);
  a.lineMaterials[0] = 'Changed';
  a.pointMaterials[0] = 'Changed';
  assert.deepEqual(b.lineMaterials, ['M1', 'M1']);
  assert.deepEqual(b.pointMaterials, ['M2', 'M2', 'M2']);
  assert.deepEqual(a.uvSetChannels, [0, 1]);
  assert.deepEqual(b.uvSetChannels, [0, 1]);
  assert.notEqual(a.uvSetChannels, b.uvSetChannels);
  a.uvSetChannels.push(9);
  assert.deepEqual(b.uvSetChannels, [0, 1]);

  // uvSets[0] stays aliased to textureCoordinates in each clone; other layers copy.
  for (const mesh of [a, b]) {
    assert.equal(mesh.uvSets.length, 2);
    assert.equal(mesh.uvSets[0].name, 'TEXCOORD_0');
    assert.equal(mesh.uvSets[1].name, 'TEXCOORD_1');
    assert.equal(mesh.uvSets[0].textureCoordinates, mesh.textureCoordinates, 'uvSets[0] alias preserved');
    assert.notEqual(mesh.uvSets[1].textureCoordinates, mesh.textureCoordinates);
    arrayClose(mesh.uvSets[0].textureCoordinates.subarray(0, 6), [0, 0, 1, 0, 0, 1], 1e-6, 'uv0 first primitive');
    arrayClose(mesh.uvSets[1].textureCoordinates.subarray(0, 6), [0.1, 0.2, 0.3, 0.4, 0.5, 0.6], 1e-6, 'uv1 first primitive');
    for (let i = 6; i < mesh.textureCoordinates.length; i++) {
      close(mesh.uvSets[0].textureCoordinates[i], 0, 1e-6, `uv0 padding ${i}`);
      close(mesh.uvSets[1].textureCoordinates[i], 0, 1e-6, `uv1 padding ${i}`);
    }
  }
  assert.notEqual(a.textureCoordinates, b.textureCoordinates);
  assert.notEqual(a.uvSets, b.uvSets);
  assert.notEqual(a.uvSets[0], b.uvSets[0]);
  assert.notEqual(a.uvSets[1].textureCoordinates, b.uvSets[1].textureCoordinates);
  assert.notEqual(a.normals, b.normals);
  assert.notEqual(a.tangents, b.tangents);
  assert.notEqual(a.colors, b.colors);

  // Faces keep shared triangleIndices within a mesh; missing attribute indices share EMPTY.
  assert.equal(a.faces.length, 2);
  const fullFace = a.faces[0];
  assert.equal(fullFace.textureIndices, fullFace.vertexIndices);
  assert.equal(fullFace.normalIndices, fullFace.vertexIndices);
  assert.equal(fullFace.tangentIndices, fullFace.vertexIndices);
  assert.equal(fullFace.colorIndices, fullFace.vertexIndices);
  assert.deepEqual(Array.from(fullFace.vertexIndices), [0, 1, 2]);
  const plainFace = a.faces[1];
  assert.deepEqual(Array.from(plainFace.vertexIndices), [9, 10, 11]);
  assert.equal(plainFace.textureIndices.length, 0);
  assert.equal(plainFace.textureIndices, plainFace.normalIndices);
  assert.equal(plainFace.textureIndices, plainFace.tangentIndices);
  assert.equal(plainFace.colorIndices, undefined);
  assert.equal(a.faces[1].textureIndices, b.faces[1].textureIndices, 'empty indices shared across clones');
  assert.notEqual(a.faces[0].vertexIndices, b.faces[0].vertexIndices);
  assert.notEqual(fullFace.vertexIndices, plainFace.vertexIndices);
  // Mutating a cloned face's index array must not leak to the other instance.
  fullFace.vertexIndices[0] = 2;
  assert.deepEqual(Array.from(b.faces[0].vertexIndices), [0, 1, 2]);
  assert.notEqual(a.lines, b.lines);
  a.lines[0][0] = 2;
  assert.deepEqual(b.lines[0], [3, 4]);
}

// ---------------------------------------------------------------------------
// 18. Geometry compression: EXT_meshopt_compression (real glTF-Transform GLBs,
//     all filters/modes via reference vectors, fallback/no-fallback, sparse,
//     corruption and decompression-budget enforcement)
// ---------------------------------------------------------------------------
{
  function splitGlb(bytes) {
    const u8 = toBytes(bytes);
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const jsonLength = dv.getUint32(12, true);
    const doc = JSON.parse(new TextDecoder().decode(u8.subarray(20, 20 + jsonLength)));
    const binHeader = 20 + jsonLength;
    if (binHeader + 8 > u8.length) return { doc, bin: new Uint8Array(0) };
    const binLength = dv.getUint32(binHeader, true);
    return { doc, bin: u8.subarray(binHeader + 8, binHeader + 8 + binLength) };
  }
  const fromBase64 = text => new Uint8Array(Buffer.from(text, 'base64'));
  const typedFromBytes = (bytes, Ctor) => {
    const raw = toBytes(bytes);
    return new Ctor(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
  };

  const meshoptBytes = new Uint8Array(await readFile(new URL('../test-assets/gltf/triangle_meshopt.glb', import.meta.url)));
  for (const [name, bad] of [
    ['maxMeshoptDecodedBytes', 0],
    ['maxMeshoptDecodedBytes', -1],
    ['maxMeshoptDecodedBytes', 1.5],
    ['maxTotalMeshoptDecodedBytes', 0],
    ['maxTotalMeshoptDecodedBytes', NaN],
    ['maxTotalMeshoptDecodedBytes', Infinity]
  ]) {
    expectThrow(
      () => legacyParse(meshoptBytes, { [name]: bad }),
      new RegExp(`options\\.${name}`),
      `invalid ${name}=${String(bad)}`
    );
  }
  const meshoptModel = legacyParse(meshoptBytes);
  const mm = meshoptModel.meshes[0];
  arrayClose(mm.vertices, [0, 0, 0, 1, 1, 0, 0, 1, 0, 1, 0, 1], 1e-4, 'meshopt GLB positions');
  arrayClose(mm.normals, [0, 0, 1, 0, 0, 1, 0, 0, 1], 1e-4, 'meshopt GLB normals');
  arrayClose(mm.textureCoordinates, [0, 0, 1, 0, 0, 1], 1e-4, 'meshopt GLB UVs');
  arrayClose(mm.colors, [1, 0, 0, 0, 1, 0, 0, 0, 1], 1e-4, 'meshopt GLB colors');
  arrayClose(mm.colorAlphas, [1, 1, 1], 1e-4, 'meshopt GLB color alphas');
  assert.deepEqual(Array.from(mm.faces[0].vertexIndices), [0, 1, 2]);
  assert.equal(mm.compression, 'EXT_meshopt_compression');
  assert.deepEqual(mm.compressionExtensions, ['EXT_meshopt_compression']);
  assert.deepEqual(meshoptModel.metadata.compression.meshoptDecodedBufferViews, [1, 2, 3, 4, 5]);
  assert.equal(meshoptModel.metadata.extensionsRequired.includes('EXT_meshopt_compression'), true);

  const richMeshoptBytes = new Uint8Array(await readFile(new URL('../test-assets/gltf/rich_meshopt.glb', import.meta.url)));
  const richMeshopt = legacyParse(richMeshoptBytes);
  const rm = richMeshopt.meshes[0];
  assert.equal(rm.vertices.length / 4, 4);
  assert.equal(rm.faces.length, 2);
  arrayClose(rm.normals, [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], 1e-3, 'rich meshopt normals');
  arrayClose(rm.tangents, [1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1], 1e-3, 'rich meshopt tangents');
  arrayClose(rm.textureCoordinates, [0, 0, 1, 0, 1, 1, 0, 1], 1e-3, 'rich meshopt UVs');
  arrayClose(rm.colors, [1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 1, 1], 1e-3, 'rich meshopt colors');
  arrayClose(rm.colorAlphas, [1, 128 / 255, 64 / 255, 1], 1e-3, 'rich meshopt alphas');
  assert.deepEqual(rm.faces.map(f => Array.from(f.vertexIndices)), [[0, 1, 2], [0, 2, 3]]);
  assert.ok(rm.skin, 'rich meshopt skin decoded');
  assert.deepEqual(Array.from(rm.skin.jointOffsets), [0, 4, 8, 12, 16]);
  assert.deepEqual(Array.from(rm.skin.jointIndices), [0, 1, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]);
  arrayClose(rm.skin.jointWeights, [
    191 / 255, 64 / 255, 0, 0,
    128 / 255, 127 / 255, 0, 0,
    191 / 255, 64 / 255, 0, 0,
    1, 0, 0, 0
  ], 1.5e-3, 'rich meshopt normalized weights');
  assert.deepEqual(richMeshopt.metadata.compression.meshoptDecodedBufferViews.length > 0, true);

  // The fixture's own accessors were normalized with KHR_mesh_quantization;
  // source positions for this skinned mesh are [-1,1] after glTF-Transform quantize.
  arrayClose(rm.vertices, [-1, -1, 0, 1, 1, -1, 0, 1, 1, 1, 0, 1, -1, 1, 0, 1], 1e-3, 'rich meshopt normalized positions');

  const vectors = JSON.parse(await readFile(new URL('../test-assets/gltf/meshopt_vectors.json', import.meta.url), 'utf8'));
  const makeAttrDoc = (vector, semantic, accessor) => {
    const stream = fromBase64(vector.stream);
    const count = vector.count;
    const positions = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      positions[i * 3] = i;
      positions[i * 3 + 1] = i * 2;
      positions[i * 3 + 2] = 0;
    }
    const posBytes = toBytes(positions);
    const ext = {
      buffer: 1, byteOffset: 0, byteLength: stream.length,
      byteStride: vector.stride, count, mode: 'ATTRIBUTES'
    };
    if (vector.filter && vector.filter !== 'NONE') ext.filter = vector.filter;
    return {
      asset: { version: '2.0' },
      extensionsUsed: ['EXT_meshopt_compression'],
      buffers: [
        { byteLength: posBytes.length, uri: dataUri(posBytes) },
        { byteLength: stream.length, uri: dataUri(stream) },
        { byteLength: count * vector.stride }
      ],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: posBytes.length, target: 34962 },
        {
          buffer: 2, byteOffset: 0, byteLength: count * vector.stride, target: 34962,
          extensions: { EXT_meshopt_compression: ext }
        }
      ],
      accessors: [
        { bufferView: 0, componentType: 5126, count, type: 'VEC3' },
        { bufferView: 1, count, ...accessor }
      ],
      meshes: [{ primitives: [{ attributes: { POSITION: 0, [semantic]: 1 }, mode: 0 }] }],
      nodes: [{ mesh: 0 }],
      scenes: [{ nodes: [0] }]
    };
  };

  {
    const v = vectors.oct8;
    const model = legacyParse(JSON.stringify(makeAttrDoc(v, 'TANGENT', {
      componentType: 5120, type: 'VEC4', normalized: false
    })));
    const expected = typedFromBytes(fromBase64(v.expected), Int8Array);
    arrayClose(model.meshes[0].tangents, expected, 1e-6, 'OCTAHEDRAL 8-bit filter');
    assert.equal(model.meshes[0].points.length, v.count);
  }
  {
    const v = vectors.oct12;
    const model = legacyParse(JSON.stringify(makeAttrDoc(v, 'TANGENT', {
      componentType: 5122, type: 'VEC4', normalized: false
    })));
    const expected = typedFromBytes(fromBase64(v.expected), Int16Array);
    arrayClose(model.meshes[0].tangents, expected, 1e-6, 'OCTAHEDRAL 16-bit filter');
  }
  {
    const v = vectors.quat12;
    const model = legacyParse(JSON.stringify(makeAttrDoc(v, 'TANGENT', {
      componentType: 5122, type: 'VEC4', normalized: false
    })));
    const expected = typedFromBytes(fromBase64(v.expected), Int16Array);
    arrayClose(model.meshes[0].tangents, expected, 1e-6, 'QUATERNION filter');
  }
  {
    const v = vectors.exp;
    const model = legacyParse(JSON.stringify(makeAttrDoc(v, 'NORMAL', {
      componentType: 5126, type: 'VEC3', normalized: false
    })));
    const expected = typedFromBytes(fromBase64(v.expected), Float32Array);
    arrayClose(model.meshes[0].normals, expected, 1e-4, 'EXPONENTIAL filter');
  }
  {
    const v = vectors.color8;
    const model = legacyParse(JSON.stringify(makeAttrDoc(v, 'COLOR_0', {
      componentType: 5121, type: 'VEC4', normalized: true
    })));
    const expected = typedFromBytes(fromBase64(v.expected), Uint8Array);
    const rgb = [], alpha = [];
    for (let i = 0; i < v.count; i++) {
      rgb.push(expected[i * 4] / 255, expected[i * 4 + 1] / 255, expected[i * 4 + 2] / 255);
      alpha.push(expected[i * 4 + 3] / 255);
    }
    arrayClose(model.meshes[0].colors, rgb, 1e-5, 'COLOR 8-bit filter RGB');
    arrayClose(model.meshes[0].colorAlphas, alpha, 1e-5, 'COLOR 8-bit filter alpha');
  }
  {
    const v = vectors.color12;
    const model = legacyParse(JSON.stringify(makeAttrDoc(v, 'COLOR_0', {
      componentType: 5123, type: 'VEC4', normalized: true
    })));
    const expected = typedFromBytes(fromBase64(v.expected), Uint16Array);
    const rgb = [], alpha = [];
    for (let i = 0; i < v.count; i++) {
      rgb.push(expected[i * 4] / 65535, expected[i * 4 + 1] / 65535, expected[i * 4 + 2] / 65535);
      alpha.push(expected[i * 4 + 3] / 65535);
    }
    arrayClose(model.meshes[0].colors, rgb, 1e-5, 'COLOR 16-bit filter RGB');
    arrayClose(model.meshes[0].colorAlphas, alpha, 1e-5, 'COLOR 16-bit filter alpha');
  }
  {
    const v = vectors.attr_v0;
    const model = legacyParse(JSON.stringify(makeAttrDoc(v, 'TANGENT', {
      componentType: 5126, type: 'VEC4', normalized: false
    })));
    const expected = typedFromBytes(fromBase64(v.expected), Float32Array);
    arrayClose(model.meshes[0].tangents, expected, 1e-5, 'attribute stream v0 (non-block-aligned count)');
  }

  // INDICES mode (index sequence) via LINES.
  {
    const v = vectors.indices_u16;
    const stream = fromBase64(v.stream);
    const positions = new Float32Array([0, 0, 0, 1, 0, 0]);
    const posBytes = toBytes(positions);
    const doc = {
      asset: { version: '2.0' },
      extensionsUsed: ['EXT_meshopt_compression'],
      buffers: [
        { byteLength: posBytes.length, uri: dataUri(posBytes) },
        { byteLength: stream.length, uri: dataUri(stream) },
        { byteLength: v.count * v.stride }
      ],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: posBytes.length, target: 34962 },
        {
          buffer: 2, byteOffset: 0, byteLength: v.count * v.stride, target: 34963,
          extensions: {
            EXT_meshopt_compression: {
              buffer: 1, byteOffset: 0, byteLength: stream.length,
              byteStride: v.stride, count: v.count, mode: 'INDICES'
            }
          }
        }
      ],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 2, type: 'VEC3' },
        { bufferView: 1, componentType: 5123, count: v.count, type: 'SCALAR' }
      ],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, mode: 1 }] }],
      nodes: [{ mesh: 0 }],
      scenes: [{ nodes: [0] }]
    };
    const model = legacyParse(JSON.stringify(doc));
    assert.deepEqual(model.meshes[0].lines, [[0, 1], [0, 1], [0, 1]], 'INDICES mode LINES topology');
  }
  // TRIANGLES mode with 32-bit indices.
  {
    const v = vectors.triangles_u32;
    const stream = fromBase64(v.stream);
    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]);
    const posBytes = toBytes(positions);
    const doc = {
      asset: { version: '2.0' },
      extensionsUsed: ['EXT_meshopt_compression'],
      buffers: [
        { byteLength: posBytes.length, uri: dataUri(posBytes) },
        { byteLength: stream.length, uri: dataUri(stream) },
        { byteLength: v.count * v.stride }
      ],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: posBytes.length, target: 34962 },
        {
          buffer: 2, byteOffset: 0, byteLength: v.count * v.stride, target: 34963,
          extensions: {
            EXT_meshopt_compression: {
              buffer: 1, byteOffset: 0, byteLength: stream.length,
              byteStride: v.stride, count: v.count, mode: 'TRIANGLES'
            }
          }
        }
      ],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 4, type: 'VEC3' },
        { bufferView: 1, componentType: 5125, count: v.count, type: 'SCALAR' }
      ],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
      nodes: [{ mesh: 0 }],
      scenes: [{ nodes: [0] }]
    };
    const model = legacyParse(JSON.stringify(doc));
    assert.deepEqual(model.meshes[0].faces.map(f => Array.from(f.vertexIndices)), [[0, 1, 2], [0, 2, 3]], 'TRIANGLES mode u32');
  }
  // Sparse overlay on a compressed base accessor.
  {
    const v = vectors.positions_f32;
    const stream = fromBase64(v.stream);
    const sparseIndices = new Uint8Array([1]);
    const sparseValues = new Float32Array([9, 8, 7]);
    const sparseIdxBytes = toBytes(sparseIndices);
    const sparseValBytes = toBytes(sparseValues);
    const doc = {
      asset: { version: '2.0' },
      extensionsUsed: ['EXT_meshopt_compression'],
      extensionsRequired: ['EXT_meshopt_compression'],
      buffers: [
        { byteLength: stream.length, uri: dataUri(stream) },
        { byteLength: v.count * v.stride },
        { byteLength: sparseIdxBytes.length, uri: dataUri(sparseIdxBytes) },
        { byteLength: sparseValBytes.length, uri: dataUri(sparseValBytes) }
      ],
      bufferViews: [
        {
          buffer: 1, byteOffset: 0, byteLength: v.count * v.stride, target: 34962,
          extensions: {
            EXT_meshopt_compression: {
              buffer: 0, byteOffset: 0, byteLength: stream.length,
              byteStride: v.stride, count: v.count, mode: 'ATTRIBUTES'
            }
          }
        },
        { buffer: 2, byteOffset: 0, byteLength: 1 },
        { buffer: 3, byteOffset: 0, byteLength: 12 }
      ],
      accessors: [{
        bufferView: 0, componentType: 5126, count: 3, type: 'VEC3',
        sparse: {
          count: 1,
          indices: { bufferView: 1, componentType: 5121 },
          values: { bufferView: 2 }
        }
      }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, mode: 0 }] }],
      nodes: [{ mesh: 0 }],
      scenes: [{ nodes: [0] }]
    };
    const model = legacyParse(JSON.stringify(doc));
    arrayClose(model.meshes[0].vertices, [0, 0, 0, 1, 9, 8, 7, 1, 0, 1, 0, 1], 1e-5, 'meshopt compressed sparse base + overlay');
  }

  // Meshopt validation, truncation, unsupported bitstream modes and bombs.
  {
    const goodStream = fromBase64(vectors.positions_f32.stream);
    const makePositionCompressedDoc = (stream, extOverrides = {}) => ({
      asset: { version: '2.0' },
      extensionsUsed: ['EXT_meshopt_compression'],
      extensionsRequired: ['EXT_meshopt_compression'],
      buffers: [
        { byteLength: stream.length, uri: dataUri(stream) },
        { byteLength: 36 }
      ],
      bufferViews: [{
        buffer: 1, byteOffset: 0, byteLength: 36, target: 34962,
        extensions: {
          EXT_meshopt_compression: {
            buffer: 0, byteOffset: 0, byteLength: stream.length,
            byteStride: 12, count: 3, mode: 'ATTRIBUTES', ...extOverrides
          }
        }
      }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      nodes: [{ mesh: 0 }],
      scenes: [{ nodes: [0] }]
    });
    assert.equal(legacyParse(JSON.stringify(makePositionCompressedDoc(goodStream))).meshes[0].faces.length, 1, 'required meshopt with placeholder fallback decodes');
    const truncated = goodStream.subarray(0, goodStream.length - 6);
    expectThrow(
      () => legacyParse(JSON.stringify(makePositionCompressedDoc(truncated))),
      /EXT_meshopt_compression 解码失败|截断|越界/,
      'meshopt truncated stream'
    );
    const badHeader = goodStream.slice();
    badHeader[0] = 0;
    expectThrow(
      () => legacyParse(JSON.stringify(makePositionCompressedDoc(badHeader))),
      /头字节非法|解码失败/,
      'meshopt invalid header'
    );
    expectThrow(
      () => legacyParse(JSON.stringify(makePositionCompressedDoc(goodStream, { mode: 'QUADS', byteStride: 12, count: 3 }))),
      /不支持的 mode.*QUADS/,
      'meshopt QUADS is not a defined EXT bitstream mode'
    );
    expectThrow(
      () => legacyParse(JSON.stringify(makePositionCompressedDoc(goodStream, { filter: 'OCTAHEDRAL' }))),
      /OCTAHEDRAL 要求 byteStride/,
      'meshopt invalid filter stride'
    );
    expectThrow(
      () => legacyParse(JSON.stringify(makePositionCompressedDoc(goodStream, { count: 2 }))),
      /解压长度|不一致/,
      'meshopt count/byteLength mismatch'
    );
    expectThrow(
      () => legacyParse(JSON.stringify(makePositionCompressedDoc(goodStream)), { maxMeshoptDecodedBytes: 20 }),
      /maxMeshoptDecodedBytes|单 bufferView 上限/,
      'meshopt per-view decoded byte cap'
    );
    expectThrow(
      () => legacyParse(JSON.stringify(makePositionCompressedDoc(goodStream)), { maxTotalMeshoptDecodedBytes: 20 }),
      /maxTotalMeshoptDecodedBytes|解压累计/,
      'meshopt cumulative decoded byte cap'
    );
    const bombCount = 2_000_000;
    const bombStride = 256;
    const bomb = {
      asset: { version: '2.0' },
      extensionsUsed: ['EXT_meshopt_compression'],
      extensionsRequired: ['EXT_meshopt_compression'],
      buffers: [
        { byteLength: 6, uri: dataUri(new Uint8Array([0xa1, 0, 0, 0, 0, 0])) },
        { byteLength: bombCount * bombStride }
      ],
      bufferViews: [{
        buffer: 1, byteOffset: 0, byteLength: bombCount * bombStride, target: 34962,
        extensions: {
          EXT_meshopt_compression: {
            buffer: 0, byteOffset: 0, byteLength: 6,
            byteStride: bombStride, count: bombCount, mode: 'ATTRIBUTES'
          }
        }
      }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      nodes: [{ mesh: 0 }],
      scenes: [{ nodes: [0] }]
    };
    const bombError = expectThrow(
      () => legacyParse(JSON.stringify(bomb)),
      /maxMeshoptDecodedBytes|单 bufferView 上限/,
      'meshopt compression bomb rejected before allocation'
    );
    assert.match(bombError.message, /512000000/);

    expectThrow(
      () => legacyParse(meshoptBytes, { maxTotalVertices: 2 }),
      /maxTotalVertices/,
      'post-decompression maxTotalVertices enforced'
    );
    expectThrow(
      () => legacyParse(richMeshoptBytes, { maxTotalTriangles: 1 }),
      /maxTotalTriangles/,
      'post-decompression maxTotalTriangles enforced'
    );
    expectThrow(
      () => legacyParse(meshoptBytes, { maxTotalAttributeBytes: 16 }),
      /maxTotalAttributeBytes/,
      'post-decompression maxTotalAttributeBytes enforced'
    );
  }

  // Non-required meshopt with no fallback still decodes (real fixture, patch extensionsRequired away).
  {
    const parts = splitGlb(meshoptBytes);
    const doc = JSON.parse(JSON.stringify(parts.doc));
    doc.extensionsRequired = doc.extensionsRequired.filter(x => x !== 'EXT_meshopt_compression');
    const model = legacyParse(makeGlb(doc, parts.bin));
    assert.equal(model.meshes[0].faces.length, 1);
    arrayClose(model.meshes[0].vertices, [0, 0, 0, 1, 1, 0, 0, 1, 0, 1, 0, 1], 1e-4, 'non-required meshopt no fallback');
  }
}

// ---------------------------------------------------------------------------
// 19. Geometry compression: KHR_draco_mesh_compression (vendored synchronous
//     Draco decoder; real glTF-Transform GLBs, all attributes, fallback,
//     mode handling, corruption and budget limits)
// ---------------------------------------------------------------------------
{
  function splitGlb(bytes) {
    const u8 = toBytes(bytes);
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const jsonLength = dv.getUint32(12, true);
    const doc = JSON.parse(new TextDecoder().decode(u8.subarray(20, 20 + jsonLength)));
    const binHeader = 20 + jsonLength;
    if (binHeader + 8 > u8.length) return { doc, bin: new Uint8Array(0) };
    const binLength = dv.getUint32(binHeader, true);
    return { doc, bin: u8.subarray(binHeader + 8, binHeader + 8 + binLength) };
  }

  const triangleDracoBytes = new Uint8Array(await readFile(new URL('../test-assets/gltf/triangle_draco.glb', import.meta.url)));
  const td = legacyParse(triangleDracoBytes);
  const tdm = td.meshes[0];
  arrayClose(tdm.vertices, [0, 0, 0, 1, 1, 0, 0, 1, 0, 1, 0, 1], 1e-4, 'Draco required positions');
  arrayClose(tdm.normals, [0, 0, 1, 0, 0, 1, 0, 0, 1], 1e-4, 'Draco required normals');
  arrayClose(tdm.textureCoordinates, [0, 0, 1, 0, 0, 1], 1e-4, 'Draco required UVs');
  arrayClose(tdm.colors, [1, 0, 0, 0, 1, 0, 0, 0, 1], 1e-4, 'Draco required colors');
  arrayClose(tdm.colorAlphas, [1, 1, 1], 1e-4, 'Draco required alphas');
  assert.deepEqual(Array.from(tdm.faces[0].vertexIndices), [0, 1, 2]);
  assert.equal(tdm.compression, 'KHR_draco_mesh_compression');
  assert.equal(tdm.compressionFallback, undefined);

  const richDracoBytes = new Uint8Array(await readFile(new URL('../test-assets/gltf/rich_draco.glb', import.meta.url)));
  const rd = legacyParse(richDracoBytes);
  const rdm = rd.meshes[0];
  assert.equal(rdm.vertices.length / 4, 4);
  assert.equal(rdm.faces.length, 2);
  arrayClose(rdm.vertices, [0, 1, 0, 1, 0, 0, 0, 1, 1, 1, 0, 1, 1, 0, 0, 1], 1e-4, 'rich Draco positions');
  arrayClose(rdm.normals, [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], 1e-4, 'rich Draco normals');
  arrayClose(rdm.tangents, [1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1], 1e-4, 'rich Draco tangents');
  arrayClose(rdm.textureCoordinates, [0, 1, 0, 0, 1, 1, 1, 0], 1e-4, 'rich Draco UVs');
  arrayClose(rdm.colors, [1, 1, 1, 1, 0, 0, 0, 0, 1, 0, 1, 0], 1e-4, 'rich Draco colors');
  arrayClose(rdm.colorAlphas, [1, 1, 0.25, 0.5], 1e-3, 'rich Draco alphas');
  assert.deepEqual(rdm.faces.map(f => Array.from(f.vertexIndices)), [[0, 1, 2], [1, 3, 2]]);
  assert.ok(rdm.skin, 'rich Draco skin decoded');
  assert.deepEqual(Array.from(rdm.skin.jointIndices), [0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0]);
  arrayClose(rdm.skin.jointWeights, [1, 0, 0, 0, 0.75, 0.25, 0, 0, 0.25, 0.75, 0, 0, 0.5, 0.5, 0, 0], 1e-3, 'rich Draco normalized weights');

  // Non-required Draco without fallback still decodes.
  {
    const parts = splitGlb(triangleDracoBytes);
    const doc = JSON.parse(JSON.stringify(parts.doc));
    doc.extensionsRequired = (doc.extensionsRequired || []).filter(x => x !== 'KHR_draco_mesh_compression');
    const model = legacyParse(makeGlb(doc, parts.bin));
    assert.equal(model.meshes[0].faces.length, 1);
    assert.equal(model.meshes[0].compression, 'KHR_draco_mesh_compression');
    assert.equal(model.meshes[0].compressionFallback, undefined);
  }
  // TRIANGLE_STRIP primitive with Draco decoded triangle list.
  {
    const parts = splitGlb(triangleDracoBytes);
    const doc = JSON.parse(JSON.stringify(parts.doc));
    doc.meshes[0].primitives[0].mode = 5;
    const model = legacyParse(makeGlb(doc, parts.bin));
    assert.equal(model.meshes[0].faces.length, 1, 'Draco strip decoded as triangle list');
    assert.deepEqual(Array.from(model.meshes[0].faces[0].vertexIndices), [0, 1, 2]);
  }
  // Unsupported primitive modes, missing attributes/unique IDs, corrupt/truncated streams.
  {
    const parts = splitGlb(richDracoBytes);
    const withDoc = mutate => {
      const doc = JSON.parse(JSON.stringify(parts.doc));
      mutate(doc, doc.meshes[0].primitives[0]);
      return makeGlb(doc, parts.bin);
    };
    expectThrow(
      () => legacyParse(withDoc((doc, prim) => { prim.mode = 0; })),
      /仅支持 TRIANGLES|TRIANGLE_STRIP|mode/,
      'Draco POINTS mode rejected'
    );
    expectThrow(
      () => legacyParse(withDoc((doc, prim) => { prim.extensions.KHR_draco_mesh_compression.attributes.POSITION = 99; })),
      /uniqueId=99|不存在/,
      'Draco missing unique attribute id'
    );
    expectThrow(
      () => legacyParse(withDoc((doc, prim) => { prim.extensions.KHR_draco_mesh_compression.bufferView = 99; })),
      /bufferView|越界/,
      'Draco bufferView out of range'
    );
    const corruptBin = toBytes(parts.bin).slice();
    const prim = parts.doc.meshes[0].primitives[0];
    const dracoView = parts.doc.bufferViews[prim.extensions.KHR_draco_mesh_compression.bufferView];
    for (let i = 0; i < 24; i++) corruptBin[dracoView.byteOffset + 20 + i] ^= 0xff;
    expectThrow(
      () => legacyParse(makeGlb(parts.doc, corruptBin)),
      /Draco 解码失败|解码/,
      'Draco corrupt compressed stream'
    );
    const truncatedDoc = JSON.parse(JSON.stringify(parts.doc));
    truncatedDoc.bufferViews[prim.extensions.KHR_draco_mesh_compression.bufferView].byteLength = 8;
    expectThrow(
      () => legacyParse(makeGlb(truncatedDoc, parts.bin)),
      /Draco 解码失败|解码/,
      'Draco truncated compressed stream'
    );
    // Required Draco ignores accessor.bufferView/byteOffset (even bogus fallback references).
    const bogusFallbackDoc = JSON.parse(JSON.stringify(parts.doc));
    bogusFallbackDoc.accessors[1].bufferView = 99;
    bogusFallbackDoc.accessors[1].byteOffset = 7;
    const ignored = legacyParse(makeGlb(bogusFallbackDoc, parts.bin));
    assert.equal(ignored.meshes[0].faces.length, 2, 'required Draco ignores accessor bufferView/byteOffset');
  }
  // Budgets apply after Draco decompression.
  {
    expectThrow(
      () => legacyParse(richDracoBytes, { maxTotalVertices: 3 }),
      /maxTotalVertices/,
      'post-Draco maxTotalVertices enforced'
    );
    expectThrow(
      () => legacyParse(richDracoBytes, { maxTotalTriangles: 1 }),
      /maxTotalTriangles/,
      'post-Draco maxTotalTriangles enforced'
    );
    expectThrow(
      () => legacyParse(richDracoBytes, { maxTotalAttributeBytes: 16 }),
      /maxTotalAttributeBytes/,
      'post-Draco maxTotalAttributeBytes enforced'
    );
  }
}

// ---------------------------------------------------------------------------
// 20. Cameras: core perspective/orthographic parsing, node attachment,
//     world transforms and validation.
// ---------------------------------------------------------------------------
{
  const base = makeTriangleDoc();
  const doc = JSON.parse(JSON.stringify(base.doc));
  doc.cameras = [
    {
      name: 'MainCam',
      type: 'perspective',
      perspective: { aspectRatio: 1.5, yfov: Math.PI / 3, znear: 0.1, zfar: 100 },
      extras: { tag: 'hero' }
    },
    {
      type: 'orthographic',
      orthographic: { xmag: 4, ymag: 2, znear: 0.5, zfar: 50 }
    }
  ];
  doc.nodes[0].camera = 0;
  doc.nodes[0].translation = [1, 2, 3];
  doc.nodes.push({
    name: 'OrthoNode',
    camera: 1,
    translation: [4, 5, 6],
    rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2]
  });
  doc.scenes[0].nodes.push(1);
  const model = legacyParse(JSON.stringify(doc));
  assert.ok(Array.isArray(model.cameras));
  assert.equal(model.cameras.length, 2);
  const [persp, ortho] = model.cameras;
  assert.equal(model.metadata.counts.cameras, 2);

  assert.equal(persp.name, 'MainCam');
  assert.equal(persp.type, 'Perspective');
  assert.equal(persp.projectionType, 'perspective');
  close(persp.fieldOfView, 60, 1e-6, 'perspective fieldOfView degrees');
  close(persp.fieldOfViewY, 60, 1e-6, 'perspective fieldOfViewY degrees');
  assert.equal(persp.nearPlane, 0.1);
  assert.equal(persp.farPlane, 100);
  assert.equal(persp.aspectRatio, 1.5);
  assert.equal(persp.yfov, Math.PI / 3);
  assert.equal(persp.znear, 0.1);
  assert.equal(persp.zfar, 100);
  assert.equal(persp.nodeIndex, 0);
  assert.deepEqual(persp.nodeIndices, [0]);
  assert.equal(persp.extras.tag, 'hero');
  arrayClose(persp.worldTransform.values.subarray(12, 15), [1, 2, 3], 1e-6, 'perspective camera world translation');

  assert.equal(ortho.name, 'Camera_1');
  assert.equal(ortho.type, 'Orthographic');
  assert.equal(ortho.projectionType, 'orthographic');
  assert.equal(ortho.xmag, 4);
  assert.equal(ortho.ymag, 2);
  assert.equal(ortho.orthographicSize, 2);
  assert.equal(ortho.aspectRatio, 2);
  assert.equal(ortho.nearPlane, 0.5);
  assert.equal(ortho.farPlane, 50);
  assert.equal(ortho.nodeIndex, 1);
  arrayClose(ortho.worldTransform.values.subarray(12, 15), [4, 5, 6], 1e-6, 'orthographic camera world translation');
  // Local rotation 90deg about Z maps +X to +Y (row-vector convention).
  arrayClose(ortho.worldTransform.values.subarray(0, 3), [0, 1, 0], 1e-6, 'orthographic camera world rotation');

  assert.equal(model.nodes[0].cameraIndex, 0);
  assert.equal(model.nodes[0].gltfCameraIndex, 0);
  assert.equal(model.nodes[0].type, 'Mesh', 'mesh node keeps Mesh type when also carrying a camera');
  assert.equal(model.nodes[1].cameraIndex, 1);
  assert.equal(model.nodes[1].type, 'Camera');

  // Multiple nodes may share one camera definition.
  {
    const shared = JSON.parse(JSON.stringify(doc));
    shared.nodes[1].camera = 0;
    const sharedModel = legacyParse(JSON.stringify(shared));
    assert.deepEqual(sharedModel.cameras[0].nodeIndices, [0, 1]);
    assert.equal(sharedModel.nodes[1].cameraIndex, 0);
  }

  // Invalid camera definitions / references.
  const mutateCamera = fn => {
    const clone = JSON.parse(JSON.stringify(doc));
    fn(clone);
    return JSON.stringify(clone);
  };
  expectThrow(() => legacyParse(mutateCamera(d => { d.nodes[0].camera = 9; })), /camera|越界/, 'node camera index out of range');
  expectThrow(() => legacyParse(mutateCamera(d => { d.cameras[0].type = 'fisheye'; })), /perspective|orthographic/, 'unknown camera type');
  expectThrow(() => legacyParse(mutateCamera(d => { delete d.cameras[0].perspective.yfov; })), /yfov/, 'perspective missing yfov');
  expectThrow(() => legacyParse(mutateCamera(d => { d.cameras[0].perspective.yfov = 0; })), /yfov/, 'perspective non-positive yfov');
  expectThrow(() => legacyParse(mutateCamera(d => { d.cameras[0].perspective.znear = -1; })), /znear/, 'perspective negative znear');
  expectThrow(() => legacyParse(mutateCamera(d => { d.cameras[0].perspective.zfar = 0.05; })), /zfar/, 'perspective zfar <= znear');
  expectThrow(() => legacyParse(mutateCamera(d => { d.cameras[0].perspective.aspectRatio = 0; })), /aspectRatio/, 'perspective non-positive aspectRatio');
  expectThrow(() => legacyParse(mutateCamera(d => { delete d.cameras[1].orthographic; })), /orthographic/, 'orthographic missing object');
  expectThrow(() => legacyParse(mutateCamera(d => { d.cameras[1].orthographic.xmag = 0; })), /xmag/, 'orthographic non-positive xmag');
  expectThrow(() => legacyParse(mutateCamera(d => { d.cameras[1].orthographic.ymag = -2; })), /ymag/, 'orthographic negative ymag');
  expectThrow(() => legacyParse(mutateCamera(d => { d.cameras[1].orthographic.zfar = 0.2; })), /zfar/, 'orthographic zfar <= znear');
}

// ---------------------------------------------------------------------------
// 21. KHR_materials_variants runtime selection: options.variant and aliases,
//     default fallback, required support, metadata and validation.
// ---------------------------------------------------------------------------
{
  const base = makeTriangleDoc();
  const doc = JSON.parse(JSON.stringify(base.doc));
  doc.extensionsUsed = ['KHR_materials_variants'];
  doc.extensionsRequired = ['KHR_materials_variants'];
  doc.extensions = {
    KHR_materials_variants: {
      variants: [{ name: 'Red' }, { name: 'Blue' }]
    }
  };
  doc.materials = [
    { name: 'DefaultMat' },
    { name: 'RedMat' },
    { name: 'BlueMat' },
    { name: 'SecondMat' }
  ];
  doc.meshes[0].primitives = [
    {
      ...doc.meshes[0].primitives[0],
      material: 0,
      extensions: {
        KHR_materials_variants: {
          mappings: [
            { material: 1, variants: [0] },
            { material: 2, variants: [1] }
          ]
        }
      }
    },
    {
      ...doc.meshes[0].primitives[0],
      material: 3,
      targets: undefined
    }
  ];
  // Keep mesh-level morph target count consistent after duplicating without targets.
  doc.meshes[0].primitives[0].targets = undefined;

  const parseWith = (options, d = doc) => legacyParse(JSON.stringify(d), options);
  const defaultModel = parseWith();
  assert.equal(defaultModel.metadata.materialVariant, null);
  assert.deepEqual(defaultModel.metadata.materialsVariants.variants, [
    { index: 0, name: 'Red' },
    { index: 1, name: 'Blue' }
  ]);
  assert.equal(defaultModel.metadata.materialsVariants.selectedIndex, null);
  assert.deepEqual(defaultModel.meshes[0].faces.map(f => f.material), ['DefaultMat', 'SecondMat']);

  const byIndex = parseWith({ variant: 0 });
  assert.deepEqual(byIndex.meshes[0].faces.map(f => f.material), ['RedMat', 'SecondMat']);
  assert.deepEqual(byIndex.metadata.materialVariant, { index: 0, name: 'Red' });
  assert.equal(byIndex.metadata.materialsVariants.selectedIndex, 0);
  assert.equal(byIndex.metadata.materialsVariants.selectedName, 'Red');
  assert.equal(byIndex.materialsVariants.selectedIndex, 0);
  assert.deepEqual(byIndex.materialVariant, { index: 0, name: 'Red' });
  assert.deepEqual(byIndex.meshes[0].primitiveInfos.map(i => i.material), ['RedMat', 'SecondMat']);
  // Raw mappings remain intact alongside the resolved material names.
  assert.deepEqual(byIndex.meshes[0].primitiveInfos[0].extensions.KHR_materials_variants.mappings, [
    { material: 1, variants: [0] },
    { material: 2, variants: [1] }
  ]);

  assert.deepEqual(parseWith({ variant: 'Blue' }).meshes[0].faces.map(f => f.material), ['BlueMat', 'SecondMat']);
  assert.deepEqual(parseWith({ materialVariant: 1 }).meshes[0].faces.map(f => f.material), ['BlueMat', 'SecondMat']);
  assert.deepEqual(parseWith({ materialsVariants: 'Red' }).meshes[0].faces.map(f => f.material), ['RedMat', 'SecondMat']);
  assert.deepEqual(parseWith(null).meshes[0].faces.map(f => f.material), ['DefaultMat', 'SecondMat']);

  // Alias precedence: variant > materialVariant > materialsVariants.
  assert.deepEqual(
    parseWith({ variant: 'Red', materialVariant: 'Blue', materialsVariants: 1 }).meshes[0].faces.map(f => f.material),
    ['RedMat', 'SecondMat']
  );

  expectThrow(() => parseWith({ variant: 5 }), /variant|越界/, 'variant index out of range');
  expectThrow(() => parseWith({ variant: 'Green' }), /未找到.*Green/, 'variant name not found');
  expectThrow(() => parseWith({ variant: true }), /variant|整数|字符串/, 'invalid variant option type');
  {
    const noVariants = JSON.parse(JSON.stringify(doc));
    delete noVariants.extensions;
    delete noVariants.extensionsUsed;
    delete noVariants.extensionsRequired;
    delete noVariants.meshes[0].primitives[0].extensions;
    expectThrow(() => parseWith({ variant: 0 }, noVariants), /没有 KHR_materials_variants/, 'variant requested without extension');
  }
  {
    const missingTop = JSON.parse(JSON.stringify(doc));
    delete missingTop.extensions;
    expectThrow(() => parseWith(undefined, missingTop), /缺少扩展定义/, 'required variants missing top-level definition');
  }
  {
    const missingTopUsed = JSON.parse(JSON.stringify(doc));
    delete missingTopUsed.extensions;
    delete missingTopUsed.extensionsRequired;
    expectThrow(() => parseWith(undefined, missingTopUsed), /缺少顶层|variants/, 'primitive mappings missing top-level variants');
  }
  {
    const duplicateNames = JSON.parse(JSON.stringify(doc));
    duplicateNames.extensions.KHR_materials_variants.variants = [{ name: 'Red' }, { name: 'Red' }];
    expectThrow(() => parseWith(undefined, duplicateNames), /重复/, 'duplicate variant names');
  }
  {
    const badVariantRef = JSON.parse(JSON.stringify(doc));
    badVariantRef.meshes[0].primitives[0].extensions.KHR_materials_variants.mappings[0].variants = [5];
    expectThrow(() => parseWith(undefined, badVariantRef), /越界/, 'mapping variant index out of range');
  }
  {
    const duplicateMapping = JSON.parse(JSON.stringify(doc));
    duplicateMapping.meshes[0].primitives[0].extensions.KHR_materials_variants.mappings = [
      { material: 1, variants: [0, 1] },
      { material: 2, variants: [1] }
    ];
    expectThrow(() => parseWith(undefined, duplicateMapping), /重复/, 'duplicate variant index across mappings');
  }
  {
    const badMaterial = JSON.parse(JSON.stringify(doc));
    badMaterial.meshes[0].primitives[0].extensions.KHR_materials_variants.mappings[0].material = 99;
    expectThrow(() => parseWith(undefined, badMaterial), /material|越界/, 'mapping material out of range');
  }
  {
    const emptyVariants = JSON.parse(JSON.stringify(doc));
    emptyVariants.meshes[0].primitives[0].extensions.KHR_materials_variants.mappings[0].variants = [];
    expectThrow(() => parseWith(undefined, emptyVariants), /variants|非空/, 'mapping variants must be non-empty');
  }
}

// ---------------------------------------------------------------------------
// 22. Texture source selection (core / KHR_texture_basisu / EXT_texture_webp),
//     MIME checks, and complete KHR_materials_* metadata extraction.
// ---------------------------------------------------------------------------
{
  const base = makeTriangleDoc();
  const doc = JSON.parse(JSON.stringify(base.doc));
  const pngBytes = new Uint8Array([1, 2, 3, 4]);
  const ktxBytes = new Uint8Array([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a]);
  const webpBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50]);
  doc.images = [
    { name: 'Core', uri: dataUri(pngBytes, 'image/png') },
    { name: 'Basis', uri: dataUri(ktxBytes, 'image/ktx2') },
    { name: 'Webp', uri: dataUri(webpBytes, 'image/webp') }
  ];
  doc.textures = [{
    source: 0,
    extensions: {
      KHR_texture_basisu: { source: 1 },
      EXT_texture_webp: { source: 2 }
    }
  }];
  doc.materials = [{
    name: 'FullExt',
    pbrMetallicRoughness: { baseColorTexture: { index: 0 } },
    extensions: {
      KHR_materials_sheen: {
        sheenColorFactor: [0.2, 0.3, 0.4], sheenRoughnessFactor: 0.6,
        sheenColorTexture: { index: 0 }, sheenRoughnessTexture: { index: 0 }
      },
      KHR_materials_volume: {
        thicknessFactor: 0.25, attenuationDistance: 3.5,
        attenuationColor: [0.7, 0.8, 0.9], thicknessTexture: { index: 0 }
      },
      KHR_materials_iridescence: {
        iridescenceFactor: 0.4, iridescenceIor: 1.7,
        iridescenceThicknessMinimum: 120, iridescenceThicknessMaximum: 450,
        iridescenceTexture: { index: 0 }, iridescenceThicknessTexture: { index: 0 }
      },
      KHR_materials_dispersion: { dispersion: 0.15 },
      KHR_materials_diffuse_transmission: {
        diffuseTransmissionFactor: 0.3,
        diffuseTransmissionColorFactor: [0.2, 0.5, 0.8],
        diffuseTransmissionTexture: { index: 0 },
        diffuseTransmissionColorTexture: { index: 0 }
      },
      KHR_materials_pbrSpecularGlossiness: {
        diffuseFactor: [0.2, 0.4, 0.6, 0.8],
        specularFactor: [0.1, 0.2, 0.3], glossinessFactor: 0.75,
        specularGlossinessTexture: { index: 0 }
      }
    }
  }];
  doc.nodes[0].mesh = 0;
  doc.meshes[0].primitives[0].material = 0;
  doc.extensionsUsed = [
    'KHR_texture_basisu', 'EXT_texture_webp', 'KHR_materials_sheen', 'KHR_materials_volume',
    'KHR_materials_iridescence', 'KHR_materials_dispersion', 'KHR_materials_diffuse_transmission',
    'KHR_materials_pbrSpecularGlossiness'
  ];
  doc.extensionsRequired = [
    'KHR_materials_sheen', 'KHR_materials_volume', 'KHR_materials_iridescence',
    'KHR_materials_dispersion', 'KHR_materials_diffuse_transmission',
    'KHR_materials_pbrSpecularGlossiness'
  ];

  // No texture extension required: core source is preferred.
  const coreModel = legacyParse(JSON.stringify(doc));
  const coreMat = coreModel.materials.FullExt;
  assert.equal(coreMat.diffuseMap.imageIndex, 0);
  assert.equal(coreMat.diffuseMap.textureSource, 'core');
  assert.equal(coreMat.diffuseMap.mimeType, 'image/png');
  assert.deepEqual(Array.from(coreMat.diffuseMap.embeddedContent), Array.from(pngBytes));

  // Material extension parameters and texture maps.
  arrayClose(coreMat.sheenColorFactor, [0.2, 0.3, 0.4], 1e-6, 'sheenColorFactor');
  assert.equal(coreMat.sheen, 0.6);
  assert.equal(coreMat.sheenRoughnessFactor, 0.6);
  assert.ok(coreMat.sheenMap);
  assert.ok(coreMat.sheenRoughnessMap);
  assert.equal(coreMat.thicknessFactor, 0.25);
  assert.equal(coreMat.attenuationDistance, 3.5);
  arrayClose(coreMat.attenuationColor, [0.7, 0.8, 0.9], 1e-6, 'attenuationColor');
  assert.ok(coreMat.thicknessMap);
  assert.equal(coreMat.iridescenceFactor, 0.4);
  assert.equal(coreMat.iridescenceIor, 1.7);
  assert.equal(coreMat.iridescenceThicknessMinimum, 120);
  assert.equal(coreMat.iridescenceThicknessMaximum, 450);
  assert.ok(coreMat.iridescenceMap);
  assert.ok(coreMat.iridescenceThicknessMap);
  assert.equal(coreMat.dispersion, 0.15);
  assert.equal(coreMat.diffuseTransmissionFactor, 0.3);
  arrayClose(coreMat.diffuseTransmissionColorFactor, [0.2, 0.5, 0.8], 1e-6, 'diffuseTransmissionColorFactor');
  assert.ok(coreMat.diffuseTransmissionMap);
  assert.ok(coreMat.diffuseTransmissionColorMap);
  arrayClose(coreMat.diffuseFactor, [0.2, 0.4, 0.6, 0.8], 1e-6, 'specGloss diffuseFactor');
  arrayClose(coreMat.specularFactor, [0.1, 0.2, 0.3], 1e-6, 'specGloss specularFactor');
  assert.equal(coreMat.glossinessFactor, 0.75);
  assert.ok(coreMat.specularGlossinessMap);
  assert.equal(coreMat.textures.length, 9);
  assert.equal(coreMat.diffuseMap.colorspace ?? coreMat.diffuseMap.options.colorspace, 'srgb');

  // Required basisu selects the KTX2 source even when core/webp fallbacks exist.
  {
    const d = JSON.parse(JSON.stringify(doc));
    d.extensionsRequired.push('KHR_texture_basisu');
    const m = legacyParse(JSON.stringify(d)).materials.FullExt;
    assert.equal(m.diffuseMap.imageIndex, 1);
    assert.equal(m.diffuseMap.textureSource, 'KHR_texture_basisu');
    assert.equal(m.diffuseMap.mimeType, 'image/ktx2');
    assert.deepEqual(Array.from(m.diffuseMap.embeddedContent), Array.from(ktxBytes));
  }
  // Required webp selects the WebP source.
  {
    const d = JSON.parse(JSON.stringify(doc));
    d.extensionsRequired.push('EXT_texture_webp');
    const m = legacyParse(JSON.stringify(d)).materials.FullExt;
    assert.equal(m.diffuseMap.imageIndex, 2);
    assert.equal(m.diffuseMap.textureSource, 'EXT_texture_webp');
    assert.equal(m.diffuseMap.mimeType, 'image/webp');
    assert.deepEqual(Array.from(m.diffuseMap.embeddedContent), Array.from(webpBytes));
  }
  // Non-required, no core fallback: use extension source (basisu preferred over webp).
  {
    const d = JSON.parse(JSON.stringify(doc));
    delete d.textures[0].source;
    const m = legacyParse(JSON.stringify(d)).materials.FullExt;
    assert.equal(m.diffuseMap.imageIndex, 1);
    assert.equal(m.diffuseMap.textureSource, 'KHR_texture_basisu');
  }
  {
    const d = JSON.parse(JSON.stringify(doc));
    delete d.textures[0].source;
    delete d.textures[0].extensions.KHR_texture_basisu;
    const m = legacyParse(JSON.stringify(d)).materials.FullExt;
    assert.equal(m.diffuseMap.imageIndex, 2);
    assert.equal(m.diffuseMap.textureSource, 'EXT_texture_webp');
  }
  // Required source missing or wrong MIME rejects.
  {
    const d = JSON.parse(JSON.stringify(doc));
    d.extensionsRequired.push('KHR_texture_basisu');
    delete d.textures[0].extensions.KHR_texture_basisu;
    expectThrow(() => legacyParse(JSON.stringify(d)), /KHR_texture_basisu|source/, 'required basisu missing source');
  }
  {
    const d = JSON.parse(JSON.stringify(doc));
    d.extensionsRequired.push('EXT_texture_webp');
    delete d.textures[0].extensions.EXT_texture_webp;
    expectThrow(() => legacyParse(JSON.stringify(d)), /EXT_texture_webp|source/, 'required webp missing source');
  }
  {
    const d = JSON.parse(JSON.stringify(doc));
    d.extensionsRequired.push('KHR_texture_basisu');
    d.images[1].uri = dataUri(ktxBytes, 'image/png');
    expectThrow(() => legacyParse(JSON.stringify(d)), /image\/ktx2/, 'basisu MIME mismatch');
  }
  {
    const d = JSON.parse(JSON.stringify(doc));
    d.extensionsRequired.push('EXT_texture_webp');
    d.images[2].uri = dataUri(webpBytes, 'image/png');
    expectThrow(() => legacyParse(JSON.stringify(d)), /image\/webp/, 'webp MIME mismatch');
  }
  // Invalid material extension scalar (volume attenuationDistance <= 0).
  {
    const d = JSON.parse(JSON.stringify(doc));
    d.materials[0].extensions.KHR_materials_volume.attenuationDistance = 0;
    expectThrow(() => legacyParse(JSON.stringify(d)), /attenuationDistance/, 'volume non-positive attenuationDistance');
  }
  {
    const d = JSON.parse(JSON.stringify(doc));
    d.images[0].uri = dataUri(pngBytes, 'text/plain');
    expectThrow(() => legacyParse(JSON.stringify(d)), /图像 MIME|text\/plain/, 'unsupported image MIME');
  }
}


// ===========================================================================
// 16. 图像解码（PNG / JPEG / WebP / KTX2-Basis / BMP / GIF）— 直接 API 与真实夹具
// ===========================================================================
{
  const { decodeImageToRgba, sniffImageMime, decodeKtx2Rgba, parseKtx2Metadata, decodePngRgba } = await import('../dist/index.js');
  const assetDir = new URL('../test-assets/gltf/', import.meta.url);
  const fixture = async (name) => new Uint8Array(await readFile(new URL(name, assetDir)));
  const expected = JSON.parse(await readFile(new URL('image_expected.json', assetDir), 'utf8'));
  const mimeOf = (f) => ({
    png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', bmp: 'image/bmp', gif: 'image/gif', ktx2: 'image/ktx2'
  })[f.split('.').pop()];
  const fnv1a = (bytes) => {
    let h = 0x811c9dc5;
    for (let i = 0; i < bytes.length; i++) { h ^= bytes[i]; h = Math.imul(h, 0x01000193) >>> 0; }
    return (h >>> 0).toString(16);
  };

  for (const [file, exp] of Object.entries(expected)) {
    const bytes = await fixture(file);
    const mime = mimeOf(file);
    assert.equal(sniffImageMime(bytes), mime, `${file}: magic sniff`);
    const dec = decodeImageToRgba(bytes, mime, {});
    assert.ok(dec, `${file}: decoded`);
    assert.equal(dec.width, exp.width, `${file}: width`);
    assert.equal(dec.height, exp.height, `${file}: height`);
    assert.equal(dec.channels, 4, `${file}: RGBA channels`);
    assert.equal(dec.data.length, exp.width * exp.height * 4, `${file}: RGBA length`);
    assert.equal(dec.format, 'rgba8');
    assert.equal(dec.mimeType, mime, `${file}: normalized mimeType`);
    const isJpeg = mime === 'image/jpeg';
    let maxDiff = 0;
    let sumDiff = 0;
    for (let i = 0; i < exp.rgba.length; i++) {
      const d = Math.abs(dec.data[i] - exp.rgba[i]);
      if (d > maxDiff) maxDiff = d;
      sumDiff += d;
    }
    if (isJpeg) {
      // jpeg-js 的整数 IDCT 与 libjpeg 存在 ≤11 的舍入差；用均值/最大误差容差验证。
      const maxAllowed = file === 'tex_solid.jpg' ? 2 : 16;
      assert.ok(maxDiff <= maxAllowed, `${file}: JPEG max channel diff ${maxDiff} > ${maxAllowed}`);
      assert.ok(sumDiff / exp.rgba.length <= 3, `${file}: JPEG mean abs diff ${(sumDiff / exp.rgba.length).toFixed(2)}`);
    } else {
      assert.equal(maxDiff, 0, `${file}: pixel-exact vs PIL (maxDiff=${maxDiff}, sum=${sumDiff})`);
    }
    if (file === 'tex_rgba.png' || file === 'tex_palette.png' || file === 'tex_alpha.webp' || file === 'tex_lossless.webp' || file === 'tex_rgba.bmp' || file === 'tex_first.gif') {
      assert.equal(dec.hasAlpha, true, `${file}: hasAlpha`);
    }
    if (file === 'tex_rgb.png' || file === 'tex_lossy.webp' || file === 'tex_rgb.jpg' || file === 'tex_progressive.jpg') {
      assert.equal(dec.hasAlpha, false, `${file}: opaque`);
    }
    if (file === 'tex_lossless.webp') assert.equal(dec.webpLossless, true, 'lossless webp flagged');
    if (file === 'tex_lossy.webp') assert.equal(dec.webpLossless, false, 'lossy webp flagged');
    if (file === 'tex_first.gif') assert.equal(dec.gifFrameCount, 1, 'gif frame count');
    if (file === 'tex_palette.png') { assert.equal(dec.pngColorType, 3, 'palette PNG color type'); assert.equal(dec.hasAlpha, true); }
    if (file === 'tex_gray16.png') { assert.equal(dec.pngBitDepth, 16, '16-bit PNG bit depth'); assert.equal(dec.pngColorType, 0); }
  }
  // JPEG 解码器与 libjpeg 的像素差异在容差内（记录实际误差上界供回归）。
  {
    const dec = decodeImageToRgba(await fixture('tex_rgb.jpg'), 'image/jpeg', {});
    const exp = expected['tex_rgb.jpg'].rgba;
    let maxDiff = 0;
    for (let i = 0; i < exp.length; i++) maxDiff = Math.max(maxDiff, Math.abs(dec.data[i] - exp[i]));
    assert.ok(maxDiff > 0 && maxDiff <= 16, `JPEG baseline diff recorded (${maxDiff})`);
  }
  // 声明 MIME 与内容不一致时按 magic 解码；SVG 不解码（返回 undefined）。
  {
    const png = await fixture('tex_rgb.png');
    const dec = decodeImageToRgba(png, 'image/jpeg', {});
    assert.equal(dec.mimeType, 'image/png', 'magic overrides wrong declared MIME');
    assert.equal(decodeImageToRgba(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'image/svg+xml', {}), undefined);
    expectThrow(() => decodeImageToRgba(new Uint8Array([1, 2, 3, 4]), 'image/png', {}), /无法识别|PNG/, 'garbage image decode error');
    expectThrow(() => decodeImageToRgba(new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50]), 'image/webp', {}), /WebP|RIFF|数据过短/, 'truncated webp');
  }

  // 合成 Adam7 隔行 RGBA PNG（5×3）与 RGB8+tRNS PNG（2×1），覆盖隔行/透明色路径。
  {
    const zlib = await import('node:zlib');
    const crcTable = (() => {
      const t = new Uint32Array(256);
      for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); t[n] = c >>> 0; }
      return t;
    })();
    const crc32 = (bytes, start = 0, end = bytes.length) => {
      let c = 0xffffffff;
      for (let i = start; i < end; i++) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
      return (c ^ 0xffffffff) >>> 0;
    };
    const chunk = (type, data) => {
      const out = new Uint8Array(12 + data.length);
      const dv = new DataView(out.buffer);
      dv.setUint32(0, data.length, false);
      for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
      out.set(data, 8);
      dv.setUint32(8 + data.length, crc32(out, 4, 8 + data.length), false);
      return out;
    };
    const concat = (chunks) => {
      let total = 0; for (const c of chunks) total += c.length;
      const out = new Uint8Array(total); let o = 0; for (const c of chunks) { out.set(c, o); o += c.length; } return out;
    };
    const makePng = ({ width, height, colorType, bitDepth, interlace, rawScanlines, extraChunks = [] }) => {
      const ihdr = new Uint8Array(13);
      const dv = new DataView(ihdr.buffer);
      dv.setUint32(0, width, false); dv.setUint32(4, height, false);
      ihdr[8] = bitDepth; ihdr[9] = colorType; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = interlace;
      const idat = zlib.deflateSync(Buffer.from(rawScanlines));
      return concat([
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', ihdr),
        ...extraChunks.map(([t, d]) => chunk(t, d)),
        chunk('IDAT', idat),
        chunk('IEND', new Uint8Array(0))
      ]);
    };
    // Adam7 RGBA 5×3
    const wA = 5, hA = 3;
    const pixels = new Uint8Array(wA * hA * 4);
    for (let y = 0; y < hA; y++) for (let x = 0; x < wA; x++) {
      const o = (y * wA + x) * 4;
      pixels[o] = x * 50 + 5; pixels[o + 1] = y * 80 + 7; pixels[o + 2] = 200 - x * 17; pixels[o + 3] = 255 - (x + y) * 12;
    }
    const startsX = [0, 4, 0, 2, 0, 1, 0];
    const startsY = [0, 0, 4, 0, 2, 0, 1];
    const stepX = [8, 8, 4, 4, 2, 2, 1];
    const stepY = [8, 8, 8, 4, 4, 2, 2];
    const rows = [];
    for (let p = 0; p < 7; p++) {
      for (let y = startsY[p]; y < hA; y += stepY[p]) {
        const row = [0];
        for (let x = startsX[p]; x < wA; x += stepX[p]) {
          const o = (y * wA + x) * 4;
          row.push(pixels[o], pixels[o + 1], pixels[o + 2], pixels[o + 3]);
        }
        if (row.length > 1) rows.push(...row);
      }
    }
    const interlaced = makePng({ width: wA, height: hA, colorType: 6, bitDepth: 8, interlace: 1, rawScanlines: Uint8Array.from(rows) });
    const decA = decodePngRgba(interlaced, {});
    assert.equal(decA.interlaced, true, 'Adam7 flag');
    assert.equal(decA.width, wA); assert.equal(decA.height, hA);
    assert.deepEqual(Array.from(decA.data), Array.from(pixels), 'Adam7 RGBA pixels');

    // RGB8 + tRNS
    const rgbRaw = Uint8Array.from([0, 10, 20, 30, 200, 210, 220]);
    const withTrns = makePng({
      width: 2, height: 1, colorType: 2, bitDepth: 8, interlace: 0, rawScanlines: rgbRaw,
      extraChunks: [['tRNS', Uint8Array.from([0, 10, 0, 20, 0, 30])]]
    });
    const decT = decodePngRgba(withTrns, {});
    assert.deepEqual(Array.from(decT.data), [10, 20, 30, 0, 200, 210, 220, 255], 'RGB tRNS transparency');
    assert.equal(decT.hasAlpha, true);

    // 损坏 CRC 必须报错
    const corrupt = withTrns.slice();
    corrupt[corrupt.length - 13] ^= 0xff;
    expectThrow(() => decodePngRgba(corrupt, {}), /CRC|PNG/, 'corrupt PNG CRC');
    // 非法的位深/颜色类型组合
    const badIhdr = new Uint8Array(13); new DataView(badIhdr.buffer).setUint32(0, 1, false); new DataView(badIhdr.buffer).setUint32(4, 1, false);
    badIhdr[8] = 8; badIhdr[9] = 1; badIhdr[10] = 0; badIhdr[11] = 0; badIhdr[12] = 0;
    const badPng = concat([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', badIhdr), chunk('IDAT', zlib.deflateSync(Buffer.from([0, 0, 0, 0]))), chunk('IEND', new Uint8Array(0))]);
    expectThrow(() => decodePngRgba(badPng, {}), /颜色类型|位深/, 'illegal PNG colorType');
  }

  // KTX2 真实夹具：BasisLZ ETC1S / UASTC(+zstd) / 未压缩 RGBA8(+zstd)
  {
    const etcBytes = await fixture('tex_basis_etc1s.ktx2');
    const etcMeta = parseKtx2Metadata(etcBytes);
    assert.equal(etcMeta.vkFormat, 0); assert.equal(etcMeta.width, 512); assert.equal(etcMeta.height, 512);
    assert.equal(etcMeta.levelCount, 10); assert.equal(etcMeta.supercompressionScheme, 1);
    assert.equal(etcMeta.layerCount, 1); assert.equal(etcMeta.faceCount, 1); assert.equal(etcMeta.depth, 1);
    assert.equal(etcMeta.etc1s, true); assert.equal(etcMeta.uastc, false); assert.equal(etcMeta.basis, true);
    assert.equal(etcMeta.colorModel, 163);
    assert.ok(etcMeta.keyValues && typeof etcMeta.keyValues.KTXwriter === 'string', 'KTX2 KVD KTXwriter');
    const etc = decodeKtx2Rgba(etcBytes, {});
    assert.equal(etc.transcodedFrom, 'ETC1S'); assert.equal(etc.transcoderFormat, 'RGBA32');
    assert.equal(etc.data.length, 512 * 512 * 4);
    assert.equal(etc.metadata.etc1s, true); assert.equal(etc.metadata.uastc, false);
    assert.deepEqual(Array.from(etc.data.slice(0, 4)), [220, 0, 0, 255], 'ETC1S first pixel');
    assert.equal(fnv1a(etc.data), '6bc64514', 'ETC1S RGBA32 hash');
    assert.equal(etc.hasAlpha, false);

    const uastcBytes = await fixture('tex_basis_uastc.ktx2');
    const uastcMeta = parseKtx2Metadata(uastcBytes);
    assert.equal(uastcMeta.supercompressionScheme, 2); assert.equal(uastcMeta.uastc, true); assert.equal(uastcMeta.etc1s, false);
    assert.equal(uastcMeta.colorModel, 166);
    const uastc = decodeKtx2Rgba(uastcBytes, {});
    assert.equal(uastc.transcodedFrom, 'UASTC');
    assert.deepEqual(Array.from(uastc.data.slice(0, 4)), [0, 220, 0, 255], 'UASTC first pixel');
    assert.equal(fnv1a(uastc.data), 'fe546a1', 'UASTC RGBA32 hash');

    const rawBytes = await fixture('tex_rgba8.ktx2');
    const rawMeta = parseKtx2Metadata(rawBytes);
    assert.equal(rawMeta.vkFormat, 43); assert.equal(rawMeta.supercompressionScheme, 2);
    assert.equal(rawMeta.etc1s, false); assert.equal(rawMeta.uastc, false); assert.equal(rawMeta.basis, false);
    const rawDec = decodeKtx2Rgba(rawBytes, {});
    assert.equal(rawDec.transcodedFrom, undefined);
    assert.equal(rawDec.width, 512); assert.equal(rawDec.height, 512);
    assert.deepEqual(Array.from(rawDec.data.slice(0, 4)), [220, 59, 0, 255], 'KTX2 RGBA8+zstd first pixel');
    assert.equal(fnv1a(rawDec.data), 'b7c90a43', 'KTX2 RGBA8+zstd RGBA hash');
  }

  // 合成未压缩 KTX2（scheme 0）：RGBA8 与 BGRA8；错误路径。
  {
    const makeKtx2Raw = (vkFormat, width, height, pixels) => {
      const buf = new Uint8Array(80 + 24 + pixels.length);
      buf.set([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a], 0);
      const dv = new DataView(buf.buffer);
      dv.setUint32(12, vkFormat, true); dv.setUint32(16, 1, true);
      dv.setUint32(20, width, true); dv.setUint32(24, height, true);
      dv.setUint32(28, 0, true); dv.setUint32(32, 0, true); dv.setUint32(36, 1, true);
      dv.setUint32(40, 1, true); dv.setUint32(44, 0, true);
      dv.setUint32(48, 0, true); dv.setUint32(52, 0, true); dv.setUint32(56, 0, true); dv.setUint32(60, 0, true);
      dv.setUint32(64, 0, true); dv.setUint32(68, 0, true); dv.setUint32(72, 0, true); dv.setUint32(76, 0, true);
      dv.setUint32(80, 104, true); dv.setUint32(84, 0, true); dv.setUint32(88, pixels.length, true);
      dv.setUint32(92, 0, true); dv.setUint32(96, pixels.length, true); dv.setUint32(100, width * height * 4, true);
      buf.set(pixels, 104);
      return buf;
    };
    const rgbaPixels = [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 128, 128, 128, 64];
    const k = decodeKtx2Rgba(makeKtx2Raw(37, 2, 2, Uint8Array.from(rgbaPixels)), {});
    assert.equal(k.width, 2); assert.equal(k.height, 2);
    assert.deepEqual(Array.from(k.data), rgbaPixels, 'synthetic uncompressed RGBA8 KTX2');
    const bgraPixels = [10, 20, 30, 255, 40, 50, 60, 200, 70, 80, 90, 255, 100, 110, 120, 0];
    const kb = decodeKtx2Rgba(makeKtx2Raw(44, 2, 2, Uint8Array.from(bgraPixels)), {});
    assert.deepEqual(Array.from(kb.data), [30, 20, 10, 255, 60, 50, 40, 200, 90, 80, 70, 255, 120, 110, 100, 0], 'synthetic BGRA8 KTX2 swizzle');
    // RGBA16F（vkFormat 97，typeSize 2）：1.0/0.0/0.5/1.0 → 255/0/128/255
    const f16 = makeKtx2Raw(97, 1, 1, Uint8Array.from([0x00, 0x3c, 0, 0, 0x00, 0x38, 0x00, 0x3c]));
    new DataView(f16.buffer).setUint32(16, 2, true);
    const kf16 = decodeKtx2Rgba(f16, {});
    assert.deepEqual(Array.from(kf16.data), [255, 0, 128, 255], 'synthetic RGBA16F KTX2 → RGBA8');
    expectThrow(() => decodeKtx2Rgba(makeKtx2Raw(9999, 1, 1, new Uint8Array(4)), {}), /vkFormat/, 'unsupported vkFormat');
    expectThrow(() => decodeKtx2Rgba(Uint8Array.from([0xab, 0x4b, 0x54, 0x58]), {}), /KTX2|数据过短/, 'truncated KTX2');
    const badMagic = makeKtx2Raw(37, 1, 1, new Uint8Array(4)); badMagic[2] = 0;
    expectThrow(() => decodeKtx2Rgba(badMagic, {}), /标识符/, 'KTX2 bad identifier');
  }
}

// ===========================================================================
// 17. 图像解码与 glTF 材质集成（真实 textured.glb / 选项 / 错误契约）
// ===========================================================================
{
  const assetDir = new URL('../test-assets/gltf/', import.meta.url);
  const fixture = async (name) => new Uint8Array(await readFile(new URL(name, assetDir)));
  const expected = JSON.parse(await readFile(new URL('image_expected.json', assetDir), 'utf8'));
  const textured = await fixture('textured.glb');
  const model = loader.parse(textured);
  const pngMap = model.materials.MatPng.diffuseMap;
  const jpgMap = model.materials.MatJpg.diffuseMap;
  const webpMap = model.materials.MatWebp.diffuseMap;
  const ktxMap = model.materials.MatKtx.diffuseMap;

  assert.ok(pngMap.decodedImage, 'PNG decodedImage present');
  assert.equal(pngMap.imageData, pngMap.decodedImage, 'imageData aliases decodedImage');
  assert.equal(pngMap.decodedImage.width, 8); assert.equal(pngMap.decodedImage.height, 8);
  assert.equal(pngMap.decodedImage.channels, 4); assert.equal(pngMap.decodedImage.format, 'rgba8');
  assert.equal(pngMap.decodedImage.mimeType, 'image/png');
  assert.deepEqual(Array.from(pngMap.decodedImage.data), expected['tex_rgba.png'].rgba, 'PNG material pixels');
  assert.ok(pngMap.embeddedContent && pngMap.embeddedContent.length > 0, 'original PNG bytes preserved');

  assert.equal(jpgMap.decodedImage.width, 16); assert.equal(jpgMap.decodedImage.height, 16);
  assert.equal(jpgMap.decodedImage.mimeType, 'image/jpeg');
  {
    const exp = expected['tex_rgb.jpg'].rgba; let maxDiff = 0;
    for (let i = 0; i < exp.length; i++) maxDiff = Math.max(maxDiff, Math.abs(jpgMap.decodedImage.data[i] - exp[i]));
    assert.ok(maxDiff <= 16, `JPEG material pixels within tolerance (max=${maxDiff})`);
  }

  assert.equal(webpMap.decodedImage.width, 16); assert.equal(webpMap.decodedImage.height, 16);
  assert.equal(webpMap.decodedImage.mimeType, 'image/webp');
  assert.equal(webpMap.imageIndex, 2, 'webp source from EXT_texture_webp');
  assert.deepEqual(Array.from(webpMap.decodedImage.data), expected['tex_lossy.webp'].rgba, 'WebP material pixels exact');
  assert.equal(webpMap.textureSource, 'EXT_texture_webp');

  assert.equal(ktxMap.decodedImage.width, 512); assert.equal(ktxMap.decodedImage.height, 512);
  assert.equal(ktxMap.decodedImage.mimeType, 'image/ktx2');
  assert.equal(ktxMap.imageIndex, 3, 'basis source from KHR_texture_basisu');
  assert.equal(ktxMap.textureSource, 'KHR_texture_basisu');
  assert.equal(ktxMap.decodedImage.transcodedFrom, 'ETC1S');
  assert.deepEqual(Array.from(ktxMap.decodedImage.data.slice(0, 4)), [220, 0, 0, 255], 'KTX2 material pixels');
  assert.ok(ktxMap.ktx2, 'ktx2 metadata on TextureMap');
  assert.equal(ktxMap.ktx2.width, 512); assert.equal(ktxMap.ktx2.etc1s, true); assert.equal(ktxMap.ktx2.uastc, false);
  assert.equal(ktxMap.ktx2.levelCount, 10); assert.equal(ktxMap.ktx2.supercompressionScheme, 1);

  assert.equal(model.metadata.images.decodedCount, 4);
  assert.equal(model.metadata.images.decodedPixels, 8 * 8 + 16 * 16 + 16 * 16 + 512 * 512);
  assert.equal(model.metadata.imageDecodeErrors.length, 0);
  assert.equal(model.metadata.counts.decodedImages, 4);

  // decodeImages=false：只保留字节/MIME/KTX2 元数据，不做像素解码。
  {
    const noDecode = loader.parse(textured, { decodeImages: false });
    const km = noDecode.materials.MatKtx.diffuseMap;
    assert.equal(km.decodedImage, undefined, 'decodeImages=false skips pixels');
    assert.equal(km.imageData, undefined);
    assert.ok(km.embeddedContent && km.embeddedContent.length > 0, 'bytes still preserved');
    assert.equal(km.mimeType, 'image/ktx2');
    assert.ok(km.ktx2 && km.ktx2.width === 512 && km.ktx2.etc1s === true, 'KTX2 metadata parsed without transcode');
    assert.equal(noDecode.materials.MatPng.diffuseMap.decodedImage, undefined);
    assert.equal(noDecode.metadata.images.decodedCount, 0);
    assert.equal(noDecode.metadata.images.decodedPixels, 0);
  }

  // 损坏图像：默认记录 decodeError + metadata.imageDecodeErrors，保留字节；strictImageDecode 抛错。
  {
    const w = makeBinWriter();
    const pos = w.addView(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]));
    const badPng = new Uint8Array([1, 2, 3, 4]);
    const doc = makeDoc(w.bytes(), [pos], [makeAccessor(5126, 3, 'VEC3', 0)], {
      images: [{ uri: dataUri(badPng, 'image/png'), name: 'bad' }],
      textures: [{ source: 0 }],
      materials: [{ name: 'Bad', pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
      meshes: [{ name: 'T', primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
      nodes: [{ mesh: 0 }],
      scenes: [{ nodes: [0] }]
    });
    const tolerant = loader.parse(JSON.stringify(doc));
    const badMap = tolerant.materials.Bad.diffuseMap;
    assert.equal(badMap.decodedImage, undefined);
    assert.match(badMap.decodeError || '', /PNG|解码失败/, 'decodeError recorded');
    assert.deepEqual(Array.from(badMap.embeddedContent), [1, 2, 3, 4], 'corrupt bytes preserved');
    assert.equal(tolerant.metadata.imageDecodeErrors.length, 1);
    assert.equal(tolerant.metadata.imageDecodeErrors[0].imageIndex, 0);
    expectThrow(() => loader.parse(JSON.stringify(doc), { strictImageDecode: true }), /image\[0\].*解码失败|strictImageDecode/, 'strictImageDecode throws');
  }

  // SVG：保留字节但跳过栅格化（不算解码错误）。
  {
    const w = makeBinWriter();
    const pos = w.addView(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]));
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
    const doc = makeDoc(w.bytes(), [pos], [makeAccessor(5126, 3, 'VEC3', 0)], {
      images: [{ uri: dataUri(svg, 'image/svg+xml'), name: 'vec' }],
      textures: [{ source: 0 }],
      materials: [{ name: 'SvgMat', pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
      meshes: [{ name: 'T', primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
      nodes: [{ mesh: 0 }],
      scenes: [{ nodes: [0] }]
    });
    const m = loader.parse(JSON.stringify(doc));
    const map = m.materials.SvgMat.diffuseMap;
    assert.equal(map.decodedImage, undefined);
    assert.equal(map.decodeError, undefined, 'SVG is not an error');
    assert.equal(map.imageDecodeSkipped, true, 'SVG marked skipped');
    assert.ok(map.embeddedContent && map.embeddedContent.length > 0);
    assert.equal(m.metadata.imageDecodeErrors.length, 0);
  }

  // 像素预算：单张与累计上限始终抛错（独立于 strictImageDecode）。
  {
    expectThrow(() => loader.parse(textured, { maxDecodedImagePixels: 1000 }), /超过上限|maxDecodedImagePixels/, 'maxDecodedImagePixels');
    expectThrow(() => loader.parse(textured, { maxDecodedImagePixels: 100000, maxTotalDecodedImagePixels: 500 }), /maxTotalDecodedImagePixels|超过上限/, 'maxTotalDecodedImagePixels');
    expectThrow(() => loader.parse(textured, { decodeImages: 'yes' }), /options.decodeImages/, 'invalid decodeImages option');
    expectThrow(() => loader.parse(textured, { maxDecodedImagePixels: 0 }), /options.maxDecodedImagePixels/, 'invalid pixel budget');
  }
}

// ===========================================================================
// 18. 缺失 NORMAL / TANGENT 生成（默认平面法线；smooth / generateTangents 选项）
// ===========================================================================
{
  const assetDir = new URL('../test-assets/gltf/', import.meta.url);
  const fixture = async (name) => new Uint8Array(await readFile(new URL(name, assetDir)));
  const normalsTangents = await fixture('normals_tangents.glb');

  // 默认：平面法线（规范语义）+ 共享顶点展开为每面 3 顶点。
  const flat = loader.parse(normalsTangents);
  {
    const mesh = flat.meshes[0];
    assert.equal(mesh.vertices.length / 4, 6, 'flat normals split indexed quad into 6 vertices');
    assert.equal(mesh.faces.length, 2);
    assert.deepEqual(Array.from(mesh.faces[0].vertexIndices), [0, 1, 2]);
    assert.deepEqual(Array.from(mesh.faces[1].vertexIndices), [3, 4, 5]);
    assert.equal(mesh.normals.length, 18);
    for (let i = 0; i < 6; i++) {
      arrayClose(Array.from(mesh.normals.slice(i * 3, i * 3 + 3)), [0, 0, 1], 1e-6, `flat normal ${i}`);
    }
    assert.equal(mesh.tangents, undefined, 'tangents not generated by default');
    assert.equal(mesh.normalsGenerated, true, 'normalsGenerated flag');
    assert.equal(mesh.tangentsGenerated, undefined);
    assert.equal(flat.metadata.generatedAttributes.normals, 1);
    assert.equal(flat.metadata.generatedAttributes.tangents, 0);
    assert.equal(flat.metadata.generatedAttributes.normalMode, 'flat');
    // 展开后属性/UV 与面索引保持一致（顶点 4 是原顶点 1，UV [1,0]）
    arrayClose(Array.from(mesh.vertices.slice(4 * 4, 4 * 4 + 3)), [1, 0, 0], 1e-6, 'expanded vertex 4 position');
    arrayClose(Array.from(mesh.textureCoordinates.slice(4 * 2, 4 * 2 + 2)), [1, 0], 1e-6, 'expanded vertex 4 uv');
  }

  // generateTangents=true（flat）：+U → +X，bitangent +Y，w=+1。
  {
    const m = loader.parse(normalsTangents, { generateTangents: true });
    const mesh = m.meshes[0];
    assert.equal(mesh.vertices.length / 4, 6);
    assert.equal(mesh.tangents.length, 24);
    for (let i = 0; i < 6; i++) {
      arrayClose(Array.from(mesh.tangents.slice(i * 4, i * 4 + 4)), [1, 0, 0, 1], 1e-5, `flat tangent ${i}`);
    }
    assert.equal(mesh.tangentsGenerated, true);
    assert.equal(m.metadata.generatedAttributes.tangents, 1);
  }

  // smooth 模式：保留 4 顶点与索引，法线归一化；切线仍可生成。
  {
    const m = loader.parse(normalsTangents, { normalMode: 'smooth', generateTangents: true });
    const mesh = m.meshes[0];
    assert.equal(mesh.vertices.length / 4, 4, 'smooth keeps shared vertices');
    assert.deepEqual(Array.from(mesh.faces[0].vertexIndices), [0, 1, 2]);
    assert.deepEqual(Array.from(mesh.faces[1].vertexIndices), [2, 1, 3]);
    assert.equal(mesh.normals.length, 12);
    for (let i = 0; i < 4; i++) arrayClose(Array.from(mesh.normals.slice(i * 3, i * 3 + 3)), [0, 0, 1], 1e-6, `smooth normal ${i}`);
    for (let i = 0; i < 4; i++) arrayClose(Array.from(mesh.tangents.slice(i * 4, i * 4 + 4)), [1, 0, 0, 1], 1e-5, `smooth tangent ${i}`);
    assert.equal(mesh.normalsGenerated, true);
    assert.equal(mesh.tangentsGenerated, true);
  }

  // generateNormals=false：保持缺失（即便 generateTangents=true 也无源法线可推导）。
  {
    const m = loader.parse(normalsTangents, { generateNormals: false, generateTangents: true });
    assert.equal(m.meshes[0].vertices.length / 4, 4);
    assert.equal(m.meshes[0].normals, undefined);
    assert.equal(m.meshes[0].tangents, undefined);
    assert.equal(m.metadata.generatedAttributes.normals, 0);
  }

  // 两三角折面：flat 每面独立法线/6 顶点；smooth 共享边平均法线。
  {
    const w = makeBinWriter();
    const pos = w.addView(new Float32Array([
      0, 0, 0, 1, 0, 0, 0, 1, 0,
      0, 0, 1
    ]));
    const idx = w.addView(new Uint16Array([0, 1, 2, 0, 2, 3]));
    const doc = makeDoc(w.bytes(), [pos, idx], [
      makeAccessor(5126, 4, 'VEC3', 0), makeAccessor(5123, 6, 'SCALAR', 1)
    ], {
      meshes: [{ name: 'Crease', primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
      nodes: [{ mesh: 0 }], scenes: [{ nodes: [0] }]
    });
    const flatDoc = loader.parse(JSON.stringify(doc));
    const fm = flatDoc.meshes[0];
    assert.equal(fm.vertices.length / 4, 6, 'crease flat → 6 verts');
    arrayClose(Array.from(fm.normals.slice(0, 3)), [0, 0, 1], 1e-6, 'crease face0 normal');
    arrayClose(Array.from(fm.normals.slice(9, 12)), [1, 0, 0], 1e-6, 'crease face1 normal');
    const smoothDoc = loader.parse(JSON.stringify(doc), { normalMode: 'smooth' });
    const sm = smoothDoc.meshes[0];
    assert.equal(sm.vertices.length / 4, 4, 'crease smooth → 4 verts');
    const invSqrt2 = Math.SQRT1_2;
    arrayClose(Array.from(sm.normals.slice(0, 3)), [invSqrt2, 0, invSqrt2], 1e-6, 'crease shared vertex0 smooth normal');
    arrayClose(Array.from(sm.normals.slice(2 * 3, 2 * 3 + 3)), [invSqrt2, 0, invSqrt2], 1e-6, 'crease shared vertex2 smooth normal');
    arrayClose(Array.from(sm.normals.slice(1 * 3, 1 * 3 + 3)), [0, 0, 1], 1e-6, 'crease vertex1');
    arrayClose(Array.from(sm.normals.slice(3 * 3, 3 * 3 + 3)), [1, 0, 0], 1e-6, 'crease vertex3');
  }

  // 非索引 / TRIANGLE_STRIP 的平面法线生成。
  {
    const w = makeBinWriter();
    const pos = w.addView(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0]));
    const idx = w.addView(new Uint16Array([0, 1, 2, 3]));
    const doc = makeDoc(w.bytes(), [pos, idx], [
      makeAccessor(5126, 4, 'VEC3', 0), makeAccessor(5123, 4, 'SCALAR', 1)
    ], {
      meshes: [{ name: 'Strip', primitives: [{ attributes: { POSITION: 0 }, indices: 1, mode: 5 }] }],
      nodes: [{ mesh: 0 }], scenes: [{ nodes: [0] }]
    });
    const m = loader.parse(JSON.stringify(doc));
    const mesh = m.meshes[0];
    assert.equal(mesh.faces.length, 2, 'strip → 2 faces');
    assert.equal(mesh.vertices.length / 4, 6, 'strip flat → 6 verts');
    assert.deepEqual(Array.from(mesh.faces[0].vertexIndices), [0, 1, 2]);
    assert.deepEqual(Array.from(mesh.faces[1].vertexIndices), [3, 4, 5]);
    // 交替绕序：第二个三角 (2,1,3) → 归一化面法线 (0,0,1)
    for (let f = 0; f < 2; f++) {
      arrayClose(Array.from(mesh.normals.slice(f * 9, f * 9 + 3)), [0, 0, 1], 1e-6, `strip flat normal face${f}`);
    }
  }

  // 源数据优先：已提供 NORMAL/TANGENT 的图元不被改写。
  {
    const w = makeBinWriter();
    const pos = w.addView(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]));
    const nrm = w.addView(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]));
    const tan = w.addView(new Float32Array([1, 0, 0, -1, 1, 0, 0, -1, 1, 0, 0, -1]));
    const doc = makeDoc(w.bytes(), [pos, nrm, tan], [
      makeAccessor(5126, 3, 'VEC3', 0), makeAccessor(5126, 3, 'VEC3', 1), makeAccessor(5126, 3, 'VEC4', 2)
    ], {
      meshes: [{ name: 'SourceAttrs', primitives: [{ attributes: { POSITION: 0, NORMAL: 1, TANGENT: 2 } }] }],
      nodes: [{ mesh: 0 }], scenes: [{ nodes: [0] }]
    });
    const m = loader.parse(JSON.stringify(doc), { generateTangents: true, normalMode: 'flat' });
    const mesh = m.meshes[0];
    assert.deepEqual(Array.from(mesh.normals), [0, 1, 0, 0, 1, 0, 0, 1, 0], 'source normals kept');
    assert.deepEqual(Array.from(mesh.tangents), [1, 0, 0, -1, 1, 0, 0, -1, 1, 0, 0, -1], 'source tangents kept');
    assert.equal(mesh.normalsGenerated, undefined);
    assert.equal(mesh.tangentsGenerated, undefined);
  }

  // 展开时同步复制 UV / JOINTS / WEIGHTS / morph 增量，并保持蒙皮映射一致。
  {
    const w = makeBinWriter();
    const pos = w.addView(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0]));
    const uv = w.addView(new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]));
    const joints = w.addView(new Uint16Array([0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0]));
    const weights = w.addView(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]));
    const morph = w.addView(new Float32Array([0, 0, 0.1, 0, 0, 0.1, 0, 0, 0.1, 0, 0, 0.1]));
    const idx = w.addView(new Uint16Array([0, 1, 2, 2, 1, 3]));
    const doc = makeDoc(w.bytes(), [pos, uv, joints, weights, morph, idx], [
      makeAccessor(5126, 4, 'VEC3', 0), makeAccessor(5126, 4, 'VEC2', 1),
      makeAccessor(5123, 4, 'VEC4', 2), makeAccessor(5126, 4, 'VEC4', 3),
      makeAccessor(5126, 4, 'VEC3', 4), makeAccessor(5123, 6, 'SCALAR', 5)
    ], {
      meshes: [{
        name: 'SkinnedQuad',
        primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1, JOINTS_0: 2, WEIGHTS_0: 3 }, indices: 5, targets: [{ POSITION: 4 }] }],
        weights: [1]
      }],
      skins: [{ joints: [1, 2] }],
      nodes: [
        { name: 'Skinned', mesh: 0, skin: 0 },
        { name: 'JointA' }, { name: 'JointB' }
      ],
      scenes: [{ nodes: [0, 1, 2] }]
    });
    const m = loader.parse(JSON.stringify(doc), { generateTangents: true });
    const mesh = m.meshes[0];
    assert.equal(mesh.vertices.length / 4, 6, 'skinned quad flat → 6 verts');
    assert.equal(mesh.textureCoordinates.length, 12, 'UV duplicated to 6 verts');
    arrayClose(Array.from(mesh.textureCoordinates.slice(4 * 2, 4 * 2 + 2)), [1, 0], 1e-6, 'duplicated UV vertex4');
    assert.equal(mesh.tangents.length, 24, 'tangents over expanded verts');
    assert.equal(mesh.morphTargets[0].positions.length, 18, 'morph POSITION deltas duplicated');
    arrayClose(Array.from(mesh.morphTargets[0].positions.slice(4 * 3, 4 * 3 + 3)), [0, 0, 0.1], 1e-6, 'morph delta vertex4');
    assert.equal(mesh.skin.jointOffsets.length, 7, 'skin offsets for 6 verts + 1');
    assert.equal(mesh.skin.jointOffsets[6], 24, 'JOINTS_0 VEC4 keeps 4 influence slots per expanded vertex');
    assert.equal(mesh.skin.jointIndices.length, 24, '4 influence slots × 6 expanded verts');
    assert.deepEqual(Array.from(mesh.skin.jointIndices.filter((_, i) => i % 4 === 0)), [0, 1, 0, 0, 1, 1], 'expanded corner joint mapping');
    for (let v = 0; v < 6; v++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) sum += mesh.skin.jointWeights[v * 4 + k];
      close(sum, 1, 1e-6, `weight sum vertex ${v}`);
      close(mesh.skin.jointWeights[v * 4], 1, 1e-6, `weight0 vertex ${v}`);
    }
  }

  // 切线手性：翻转 U → 切线 -X、w=-1；退化 UV → 单位且与法线正交、w=1、无 NaN。
  {
    const w = makeBinWriter();
    const pos = w.addView(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0]));
    const uvFlipped = w.addView(new Float32Array([1, 0, 0, 0, 1, 1, 0, 1]));
    const uvZero = w.addView(new Float32Array(8));
    const idx = w.addView(new Uint16Array([0, 1, 2, 2, 1, 3]));
    const base = {
      meshes: [{ name: 'Hand', primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 2 }] }],
      nodes: [{ mesh: 0 }], scenes: [{ nodes: [0] }]
    };
    const docFlipped = makeDoc(w.bytes(), [pos, uvFlipped, idx], [
      makeAccessor(5126, 4, 'VEC3', 0), makeAccessor(5126, 4, 'VEC2', 1), makeAccessor(5123, 6, 'SCALAR', 2)
    ], JSON.parse(JSON.stringify(base)));
    const mf = loader.parse(JSON.stringify(docFlipped), { generateTangents: true });
    for (let i = 0; i < 6; i++) {
      arrayClose(Array.from(mf.meshes[0].tangents.slice(i * 4, i * 4 + 4)), [-1, 0, 0, -1], 1e-5, `flipped-UV tangent ${i}`);
    }
    const docZero = makeDoc(w.bytes(), [pos, uvZero, idx], [
      makeAccessor(5126, 4, 'VEC3', 0), makeAccessor(5126, 4, 'VEC2', 1), makeAccessor(5123, 6, 'SCALAR', 2)
    ], JSON.parse(JSON.stringify(base)));
    const mz = loader.parse(JSON.stringify(docZero), { generateTangents: true });
    const tz = mz.meshes[0].tangents;
    assert.equal(tz.length, 24);
    for (let i = 0; i < 6; i++) {
      const tx = tz[i * 4], ty = tz[i * 4 + 1], tzZ = tz[i * 4 + 2], tw = tz[i * 4 + 3];
      close(Math.hypot(tx, ty, tzZ), 1, 1e-5, `degenerate UV tangent unit ${i}`);
      close(tx * 0 + ty * 0 + tzZ * 1, 0, 1e-6, `degenerate UV tangent orthogonal to +Z normal ${i}`);
      assert.ok(tw === 1 || tw === -1, 'tangent w is ±1');
      assert.ok(Number.isFinite(tx + ty + tzZ + tw), 'no NaN/Infinity in tangent');
    }
  }

  // 没有 UV 时 generateTangents 不报错、tangents 保持缺失。
  {
    const w = makeBinWriter();
    const pos = w.addView(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]));
    const doc = makeDoc(w.bytes(), [pos], [makeAccessor(5126, 3, 'VEC3', 0)], {
      meshes: [{ name: 'NoUV', primitives: [{ attributes: { POSITION: 0 } }] }],
      nodes: [{ mesh: 0 }], scenes: [{ nodes: [0] }]
    });
    const m = loader.parse(JSON.stringify(doc), { generateTangents: true });
    assert.equal(m.meshes[0].tangents, undefined, 'no UV → no tangent generation');
    assert.ok(m.meshes[0].normals && m.meshes[0].normals.length === 9, 'normals still generated');
  }

  // 预算：展开后的顶点数纳入 maxTotalVertices/maxTotalAttributeBytes 校验。
  {
    expectThrow(() => loader.parse(normalsTangents, { maxTotalVertices: 5 }), /顶点数|maxTotalVertices/, 'flat expansion vertex budget');
    const legacy = loader.parse(normalsTangents, { generateNormals: false, maxTotalVertices: 5 });
    assert.equal(legacy.meshes[0].vertices.length / 4, 4, 'legacy avoids expansion under same budget');
    expectThrow(() => loader.parse(normalsTangents, { maxTotalAttributeBytes: 200 }), /属性字节|maxTotalAttributeBytes/, 'generated normals attribute budget');
    expectThrow(() => loader.parse(normalsTangents, { generateNormals: 'yes' }), /options.generateNormals/, 'invalid generateNormals');
    expectThrow(() => loader.parse(normalsTangents, { normalMode: 'average' }), /options.normalMode/, 'invalid normalMode');
    expectThrow(() => loader.parse(normalsTangents, { generateTangents: 1 }), /options.generateTangents/, 'invalid generateTangents');
  }
}

// ===========================================================================
// 19. EXT_mesh_gpu_instancing（真实 instancing.glb + accessor 变体 + 蒙皮/预算/错误）
// ===========================================================================
{
  const assetDir = new URL('../test-assets/gltf/', import.meta.url);
  const fixture = async (name) => new Uint8Array(await readFile(new URL(name, assetDir)));
  const TRI = [0, 0, 0, 1, 0, 0, 0, 1, 0];
  const model = loader.parse(await fixture('instancing.glb'));
  assert.deepEqual(model.metadata.extensionsRequired, ['EXT_mesh_gpu_instancing']);
  assert.equal(model.nodes.length, 3, 'host + 2 instance nodes');
  const host = model.nodes[0];
  const inst0 = model.nodes[1];
  const inst1 = model.nodes[2];
  assert.equal(host.id, '0'); assert.equal(host.name, 'InstancedHost'); assert.equal(host.parent, -1);
  assert.equal(host.type, 'Node', 'instancing host has no direct mesh');
  assert.equal(host.meshIndex, undefined, 'host does not own a mesh instance');
  assert.equal(host.instanced, true);
  assert.equal(host.instanceCount, 2);
  assert.deepEqual(Array.from(host.instanceNodes), [1, 2]);
  assert.deepEqual(Array.from(host.instanceMeshes), [0, 1]);
  assert.equal(inst0.id, '0:instance:0'); assert.equal(inst0.name, 'InstancedHost_instance_0');
  assert.equal(inst1.id, '0:instance:1');
  assert.equal(inst0.parent, 0); assert.equal(inst1.parent, 0);
  assert.equal(inst0.type, 'Mesh'); assert.equal(inst0.meshIndex, 0); assert.equal(inst1.meshIndex, 1);
  assert.equal(inst0.instanceIndex, 0); assert.equal(inst1.instanceIndex, 1);
  assert.equal(inst0.instanceCount, 2); assert.equal(inst0.instanceOf, 0); assert.equal(inst0.gltfNodeIndex, 0);
  assert.equal(inst0.gltfMeshIndex, 0); assert.equal(inst1.gltfMeshIndex, 0);

  const hostWorld = Array.from(host.worldTransform);
  const sin45 = Math.SQRT1_2;
  const inst0World = multiplyMat4(trsMatrix([0, 0, 0], [0, 0, 0, 1], [1, 1, 1]), hostWorld);
  const inst1World = multiplyMat4(trsMatrix([5, 0, 0], [0, 0, sin45, sin45], [2, 2, 2]), hostWorld);
  arrayClose(Array.from(inst0.worldTransform), inst0World, 1e-5, 'instance0 world = I * host world');
  arrayClose(Array.from(inst1.worldTransform), inst1World, 1e-5, 'instance1 world = TRS * host world');
  arrayClose(Array.from(inst1.localTransform), trsMatrix([5, 0, 0], [0, 0, sin45, sin45], [2, 2, 2]), 1e-5, 'instance1 local = instance TRS');
  close(inst1.worldTransform[12], 15, 1e-5, 'instance1 world tx');
  close(inst0.worldTransform[12], 10, 1e-5, 'instance0 world tx');

  assert.equal(model.meshes.length, 2, 'one cloned mesh per instance');
  const mesh0 = model.meshes[0];
  const mesh1 = model.meshes[1];
  assert.notEqual(mesh0, mesh1);
  assert.notEqual(mesh0.vertices, mesh1.vertices, 'instance meshes own independent arrays');
  assert.equal(mesh0.vertices.length / 4, 3);
  assert.equal(mesh1.vertices.length / 4, 3);
  arrayClose(Array.from(mesh0.vertices.slice(0, 4)), [10, 0, 0, 1], 1e-5, 'mesh0 v0');
  arrayClose(Array.from(mesh0.vertices.slice(4, 8)), [11, 0, 0, 1], 1e-5, 'mesh0 v1');
  arrayClose(Array.from(mesh0.vertices.slice(8, 12)), [10, 1, 0, 1], 1e-5, 'mesh0 v2');
  arrayClose(Array.from(mesh1.vertices.slice(0, 4)), [15, 0, 0, 1], 1e-5, 'mesh1 v0 (T5+host10)');
  arrayClose(Array.from(mesh1.vertices.slice(4, 8)), [15, 2, 0, 1], 1e-5, 'mesh1 v1 (scale2, rotZ90, T5, host10)');
  arrayClose(Array.from(mesh1.vertices.slice(8, 12)), [13, 0, 0, 1], 1e-5, 'mesh1 v2 (scale2, rotZ90, T5, host10)');
  assert.ok(mesh1.normals, 'flat normals generated per instance');
  for (let i = 0; i < 3; i++) arrayClose(Array.from(mesh1.normals.slice(i * 3, i * 3 + 3)), [0, 0, 1], 1e-5, `mesh1 normal ${i}`);

  assert.equal(model.metadata.instancing.extension, 'EXT_mesh_gpu_instancing');
  assert.equal(model.metadata.instancing.groups.length, 1);
  assert.deepEqual(model.metadata.instancing.groups[0], {
    nodeIndex: 0, nodeName: 'InstancedHost', gltfMeshIndex: 0, instanceCount: 2,
    outputNodeIndices: [1, 2], outputMeshIndices: [0, 1]
  });
  assert.equal(model.metadata.counts.instances, 2);
  assert.equal(model.metadata.counts.outputNodes, 3);
  assert.deepEqual(model.metadata.sceneNodeIndices, [0, 1, 2], 'sceneNodeIndices includes appended instance nodes after host');
  assert.deepEqual(model.metadata.nonSceneNodeIndices, []);
  assert.equal(host.extensions.EXT_mesh_gpu_instancing.attributes.TRANSLATION, 1, 'original extension retained');

  // 预算按实例累计（2 实例 × 3 顶点 = 6）。
  const instancingBytes = await fixture('instancing.glb');
  expectThrow(() => loader.parse(instancingBytes, { maxTotalVertices: 5 }), /顶点总数|maxTotalVertices/, 'instancing vertex budget');
  expectThrow(() => loader.parse(instancingBytes, { maxTotalTriangles: 1 }), /三角形|maxTotalTriangles/, 'instancing triangle budget');

  // in-memory 基准（用于 used-only / 错误变体）
  const makeInstancingDoc = (opts = {}) => {
    const w = makeBinWriter();
    const pos = w.addView(new Float32Array(TRI));
    const trans = w.addView(new Float32Array([0, 0, 0, 5, 0, 0]));
    const rot = w.addView(opts.zeroRotation
      ? new Float32Array(8)
      : new Float32Array([0, 0, 0, 1, 0, 0, 0, 1]));
    const scale = w.addView(new Float32Array([1, 1, 1, 2, 2, 2]));
    const bin = w.bytes();
    const doc = makeDoc(bin, [pos, trans, rot, scale], [
      makeAccessor(5126, 3, 'VEC3', 0),
      makeAccessor(5126, 2, 'VEC3', 1),
      makeAccessor(5126, 2, 'VEC4', 2),
      makeAccessor(5126, 2, 'VEC3', 3)
    ], {
      extensionsUsed: ['EXT_mesh_gpu_instancing'],
      meshes: [{ name: 'Tri', primitives: [{ attributes: { POSITION: 0 } }] }],
      nodes: [{
        name: 'Host', mesh: 0,
        extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 1, ROTATION: 2, SCALE: 3 } } }
      }],
      scenes: [{ nodes: [0] }]
    });
    return JSON.parse(JSON.stringify(doc));
  };
  const usedOnly = loader.parse(JSON.stringify(makeInstancingDoc()));
  assert.equal(usedOnly.meshes.length, 2, 'used-only EXT_mesh_gpu_instancing works');
  assert.equal(usedOnly.nodes.length, 3);

  // 仅 TRANSLATION + _CUSTOM 也有效；缺失的 ROTATION/SCALE 使用默认值（单位四元数/1）。
  {
    const d = makeInstancingDoc();
    d.nodes[0].extensions.EXT_mesh_gpu_instancing.attributes = { TRANSLATION: 1 };
    const m = loader.parse(JSON.stringify(d));
    assert.equal(m.meshes[0].vertices[4], 1, 'instance0 v1.x unchanged (T=0, defaults R=I/S=1)');
    assert.equal(m.meshes[1].vertices[4], 6, 'instance1 v1.x = 1 + translation.x 5');
    arrayClose(Array.from(m.meshes[1].vertices.slice(4, 7)), [6, 0, 0], 1e-6, 'instance1 v1 position');
  }

  // 多节点/多实例共享同一 glTF mesh：每个 host 的实例都生成独立 Mesh，模板只解析一次。
  {
    const d = makeInstancingDoc();
    d.nodes.push({
      name: 'Host2', mesh: 0,
      extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 1, SCALE: 3 } } }
    });
    d.scenes[0].nodes = [0, 1];
    const m = loader.parse(JSON.stringify(d));
    assert.equal(m.meshes.length, 4, '2 hosts × 2 instances = 4 output meshes');
    assert.equal(m.nodes.length, 6, '2 hosts + 4 appended instance nodes');
    assert.equal(m.metadata.instancing.groups.length, 2);
    assert.deepEqual(m.metadata.instancing.groups.map(g => g.nodeIndex), [0, 1]);
    assert.deepEqual(m.metadata.sceneNodeIndices, [0, 2, 3, 1, 4, 5], 'scene order: host0, its instances, host1, its instances');
    assert.equal(new Set(m.meshes).size, 4, 'all meshes are distinct objects');
    assert.notEqual(m.meshes[0].vertices, m.meshes[2].vertices, 'meshes across hosts own independent arrays');
    arrayClose(Array.from(m.meshes[2].vertices.slice(4, 7)), [1, 0, 0], 1e-6, 'host2 instance0 v1');
    arrayClose(Array.from(m.meshes[3].vertices.slice(4, 7)), [7, 0, 0], 1e-6, 'host2 instance1 v1 = scale2 + T5');
  }

  // 归一化 SHORT 四元数 + sparse 零基 TRANSLATION + 交错 bufferView SCALE/_ID。
  {
    const w = makeBinWriter();
    const pos = w.addView(new Float32Array(TRI));
    const sparseIdx = w.addView(new Uint8Array([1]));
    const sparseVal = w.addView(new Float32Array([4, 0, 0]));
    const rot = w.addView(new Int16Array([0, 0, 0, 32767, 0, 0, 23170, 23170]));
    const interleaved = w.addView(new Float32Array([1, 1, 1, 7, 7, 7, 2, 3, 4, 9, 9, 9]), { byteStride: 24 });
    const doc = makeDoc(w.bytes(), [pos, sparseIdx, sparseVal, rot, interleaved], [
      makeAccessor(5126, 3, 'VEC3', 0),
      { componentType: 5126, count: 2, type: 'VEC3', sparse: { count: 1, indices: { bufferView: 1, componentType: 5121 }, values: { bufferView: 2 } } },
      makeAccessor(5122, 2, 'VEC4', 3, { normalized: true }),
      makeAccessor(5126, 2, 'VEC3', 4),
      makeAccessor(5126, 2, 'VEC3', 4, { byteOffset: 12 })
    ], {
      extensionsUsed: ['EXT_mesh_gpu_instancing'],
      meshes: [{ name: 'Tri', primitives: [{ attributes: { POSITION: 0 } }] }],
      nodes: [{
        name: 'Host', mesh: 0,
        extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 1, ROTATION: 2, SCALE: 3, _ID: 4 } } }
      }],
      scenes: [{ nodes: [0] }]
    });
    const m = loader.parse(JSON.stringify(doc));
    assert.equal(m.meshes.length, 2);
    arrayClose(Array.from(m.meshes[1].vertices.slice(4, 7)), [4, 2, 0], 1e-4, 'normalized/sparse/interleaved instance v1');
    arrayClose(Array.from(m.meshes[0].vertices.slice(4, 7)), [1, 0, 0], 1e-4, 'instance0 identity rotation');
    arrayClose(Array.from(m.meshes[1].vertices.slice(8, 11)), [1, 0, 0], 1e-4, 'scale 3 on y → rotated x=-3 then +4');
    assert.deepEqual(m.metadata.instancing.groups[0].customAttributes, ['_ID']);
  }

  // 蒙皮网格 + instancing：每实例独立 mesh/skin，顶点保持绑定空间（不烘焙实例变换）。
  {
    const w = makeBinWriter();
    const pos = w.addView(new Float32Array(TRI));
    const joints = w.addView(new Uint16Array(12));
    const weights = w.addView(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]));
    const trans = w.addView(new Float32Array([0, 0, 0, 0, 5, 0]));
    const doc = makeDoc(w.bytes(), [pos, joints, weights, trans], [
      makeAccessor(5126, 3, 'VEC3', 0),
      makeAccessor(5123, 3, 'VEC4', 1),
      makeAccessor(5126, 3, 'VEC4', 2),
      makeAccessor(5126, 2, 'VEC3', 3)
    ], {
      extensionsUsed: ['EXT_mesh_gpu_instancing'],
      meshes: [{ name: 'SkinnedTri', primitives: [{ attributes: { POSITION: 0, JOINTS_0: 1, WEIGHTS_0: 2 } }] }],
      skins: [{ name: 'S', joints: [1] }],
      nodes: [
        { name: 'SkinnedHost', mesh: 0, skin: 0, extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 3 } } } },
        { name: 'Joint' }
      ],
      scenes: [{ nodes: [0, 1] }]
    });
    const m = loader.parse(JSON.stringify(doc));
    assert.equal(m.meshes.length, 2);
    assert.equal(m.nodes.length, 4, 'base node0, joint node1, 2 appended instance nodes');
    const a = m.meshes[0], b = m.meshes[1];
    assert.notEqual(a, b);
    assert.notEqual(a.skin, b.skin, 'skins are independent per instance');
    assert.deepEqual(Array.from(a.vertices.slice(0, 4)), [0, 0, 0, 1], 'skinned vertices stay in bind space');
    arrayClose(Array.from(b.vertices.slice(4, 7)), [1, 0, 0], 1e-6, 'skinned instance 1 vertices not translated');
    assert.deepEqual(Array.from(m.nodes[2].meshWorldTransform), IDENTITY, 'skinned meshWorldTransform identity');
    assert.deepEqual(Array.from(m.nodes[3].meshWorldTransform), IDENTITY, 'skinned instance meshWorldTransform identity');
    close(m.nodes[2].worldTransform[13], 0, 1e-6, 'inst0 world y');
    close(m.nodes[3].worldTransform[13], 5, 1e-6, 'inst1 world y');
    assert.equal(a.skin.jointOffsets[3], 12, '3 verts × 4 influence slots');
    assert.equal(a.skin.jointIndices.length, 12); assert.equal(b.skin.jointIndices.length, 12);
    assert.equal(a.skin.joints.length, 1);
    assert.deepEqual(Array.from(a.skin.jointIndices.filter((_, i) => i % 4 === 0)), [0, 0, 0], 'skin indices bound to global slot 0');
    assert.deepEqual(Array.from(b.skin.jointIndices.filter((_, i) => i % 4 === 0)), [0, 0, 0], 'instance skin bound to same global slot');
  }

  // 校验错误
  {
    const dCount = makeInstancingDoc();
    dCount.accessors[3].count = 1;
    expectThrow(() => loader.parse(JSON.stringify(dCount)), /count.*不一致/, 'instancing count mismatch');

    const dType = makeInstancingDoc();
    dType.accessors[1].type = 'VEC2';
    expectThrow(() => loader.parse(JSON.stringify(dType)), /VEC3/, 'instancing translation type');

    const dUnknown = makeInstancingDoc();
    dUnknown.nodes[0].extensions.EXT_mesh_gpu_instancing.attributes = { FOO: 1 };
    expectThrow(() => loader.parse(JSON.stringify(dUnknown)), /未知实例属性/, 'instancing unknown semantic');

    expectThrow(() => loader.parse(JSON.stringify(makeInstancingDoc({ zeroRotation: true }))), /四元数长度为 0/, 'instancing zero quaternion');

    const dInt = makeInstancingDoc();
    dInt.accessors[1].componentType = 5123;
    dInt.accessors[1].normalized = false;
    expectThrow(() => loader.parse(JSON.stringify(dInt)), /FLOAT 或归一化整数/, 'instancing non-normalized integer translation');

    const dNoMesh = makeInstancingDoc();
    delete dNoMesh.nodes[0].mesh;
    expectThrow(() => loader.parse(JSON.stringify(dNoMesh)), /只能用于带 mesh/, 'instancing on node without mesh');

    const dEmpty = makeInstancingDoc();
    dEmpty.nodes[0].extensions.EXT_mesh_gpu_instancing.attributes = {};
    expectThrow(() => loader.parse(JSON.stringify(dEmpty)), /不能为空/, 'instancing empty attributes');

    const dBad = makeInstancingDoc();
    dBad.nodes[0].extensions.EXT_mesh_gpu_instancing = [];
    expectThrow(() => loader.parse(JSON.stringify(dBad)), /EXT_mesh_gpu_instancing.*必须是对象/, 'instancing extension must be object');

    const dBadIndex = makeInstancingDoc();
    dBadIndex.nodes[0].extensions.EXT_mesh_gpu_instancing.attributes.TRANSLATION = 99;
    expectThrow(() => loader.parse(JSON.stringify(dBadIndex)), /越界/, 'instancing accessor index out of range');

    // 非有限实例数值（NaN）
    {
      const w = makeBinWriter();
      const pos = w.addView(new Float32Array(TRI));
      const trans = w.addView(new Float32Array([0, 0, 0, NaN, 0, 0]));
      const doc = makeDoc(w.bytes(), [pos, trans], [
        makeAccessor(5126, 3, 'VEC3', 0), makeAccessor(5126, 2, 'VEC3', 1)
      ], {
        extensionsUsed: ['EXT_mesh_gpu_instancing'],
        meshes: [{ name: 'Tri', primitives: [{ attributes: { POSITION: 0 } }] }],
        nodes: [{ mesh: 0, extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 1 } } } }],
        scenes: [{ nodes: [0] }]
      });
      expectThrow(() => loader.parse(JSON.stringify(doc)), /非有限/, 'instancing non-finite translation');
    }
  }
}

// ===========================================================================
// 20. KHR_animation_pointer（真实 animation_pointer.glb + 采样 helper + 全目标/错误）
// ===========================================================================
{
  const assetDir = new URL('../test-assets/gltf/', import.meta.url);
  const fixture = async (name) => new Uint8Array(await readFile(new URL(name, assetDir)));
  const { sampleGltfPropertyTrack: sampleTrack, parseJsonPointer } = await import('../dist/index.js');
  const TRI = [0, 0, 0, 1, 0, 0, 0, 1, 0];
  const pngBytesForDoc = await fixture('tex_rgba.png');

  assert.deepEqual(parseJsonPointer('/nodes/0/extras/a~1b~0c', 'test'), ['nodes', '0', 'extras', 'a/b~c']);
  assert.deepEqual(parseJsonPointer('/a~01/b', 'test'), ['a~1', 'b'], '~01 decodes to ~1 (not /)');
  expectThrow(() => parseJsonPointer('nodes/0', 'test'), /必须以 "\/" 开头/, 'pointer must start with slash');
  expectThrow(() => parseJsonPointer('/nodes/~2', 'test'), /非法转义/, 'pointer invalid escape');

  // ---- 真实夹具 ----
  const model = loader.parse(await fixture('animation_pointer.glb'));
  const clip = model.animationClips.PointerAnim;
  assert.ok(clip);
  assert.equal(clip.duration, 1);
  assert.equal(clip.nodeTracks.length, 1);
  assert.equal(clip.nodeKeyframes.length, 2, 'pointer /nodes/0/translation feeds nodeKeyframes');
  assert.equal(clip.boneTracks, undefined);
  assert.equal(clip.propertyTracks.length, 6, 'all pointer channels recorded as propertyTracks');
  const byPointer = new Map(clip.propertyTracks.map(t => [t.pointer, t]));
  const pTrans = byPointer.get('/nodes/0/translation');
  const pBase = byPointer.get('/materials/0/pbrMetallicRoughness/baseColorFactor');
  const pYfov = byPointer.get('/cameras/0/perspective/yfov');
  const pInt = byPointer.get('/extensions/KHR_lights_punctual/lights/0/intensity');
  const pOffset = byPointer.get('/materials/0/pbrMetallicRoughness/baseColorTexture/extensions/KHR_texture_transform/offset');
  const pExtras = byPointer.get('/nodes/0/extras/a~1b~0c');
  for (const [name, t] of Object.entries({ pTrans, pBase, pYfov, pInt, pOffset, pExtras })) {
    assert.ok(t, `${name} propertyTrack exists`);
    assert.ok(t.times instanceof Float32Array && t.times.length === 2, `${name} times`);
    assert.ok(t.values instanceof Float32Array, `${name} values`);
    assert.equal(t.channelData.length, undefined);
    assert.equal(t.channelData.interpolation, 'LINEAR');
    assert.equal(t.channelData.componentCount, t.componentCount);
    assert.equal(t.channelData.times, t.times);
    assert.equal(t.channelData.values, t.values);
    assert.equal(t.duration, 1);
    assert.equal(t.keyframes.length, 2);
    assert.ok(Array.isArray(t.keyframes[0].value) && t.keyframes[0].value.length === t.componentCount);
  }
  assert.equal(pTrans.targetType, 'nodeTRS'); assert.equal(pTrans.property, 'translation'); assert.equal(pTrans.outputType, 'VEC3');
  assert.equal(pTrans.targetId, '0'); assert.equal(pTrans.targetName, 'root'); assert.equal(pTrans.nodeIndex, 0);
  assert.equal(pTrans.isQuaternion, false);
  assert.equal(pBase.targetType, 'material'); assert.equal(pBase.property, 'pbrMetallicRoughness.baseColorFactor');
  assert.equal(pBase.outputType, 'VEC4'); assert.equal(pBase.componentCount, 4);
  assert.equal(pBase.targetId, 'PointerMat'); assert.equal(pBase.targetName, 'PointerMat'); assert.equal(pBase.materialIndex, 0);
  assert.equal(pYfov.targetType, 'camera'); assert.equal(pYfov.cameraIndex, 0); assert.equal(pYfov.componentCount, 1);
  assert.equal(pInt.targetType, 'light'); assert.equal(pInt.lightIndex, 0); assert.equal(pInt.property, 'intensity');
  assert.equal(pOffset.outputType, 'VEC2'); assert.equal(pOffset.componentCount, 2);
  assert.equal(pOffset.property, 'pbrMetallicRoughness.baseColorTexture.KHR_texture_transform.offset');
  assert.equal(pExtras.targetType, 'extras'); assert.equal(pExtras.outputType, 'VEC3'); assert.equal(pExtras.property, 'a/b~c');

  arrayClose(sampleTrack(pTrans, 0.5), [0.5, 1, 1.5], 1e-6, 'sample node translation @0.5');
  arrayClose(sampleTrack(pTrans, 2), [1, 2, 3], 1e-6, 'sample clamps end');
  arrayClose(sampleTrack(pTrans, -1), [0, 0, 0], 1e-6, 'sample clamps start');
  arrayClose(sampleTrack(pTrans, 1.25, true), [0.25, 0.5, 0.75], 1e-6, 'sample loop wrap @1.25');
  arrayClose(sampleTrack(pBase, 0.5), [0.5, 0.5, 0, 1], 1e-6, 'sample baseColorFactor @0.5');
  arrayClose(sampleTrack(pYfov, 0.5), [0.85], 1e-6, 'sample camera yfov @0.5');
  arrayClose(sampleTrack(pInt, 0.5), [2.5], 1e-6, 'sample light intensity @0.5');
  arrayClose(sampleTrack(pOffset, 0.5), [0.25, 0.125], 1e-6, 'sample texture transform offset @0.5');
  arrayClose(sampleTrack(pExtras, 0.5), [0, 0, 0.5], 1e-6, 'sample escaped extras pointer @0.5');
  assert.deepEqual(pTrans.keyframes.map(k => k.time), [0, 1]);

  // nodeTracks 与 core 通道一致：AnimationSampler.sampleNode 可直接采样 pointer TRS。
  const sampler0 = new AnimationSampler(clip, 3);
  const sampledNode = sampler0.sampleNode(0, 0.5, false);
  assert.ok(sampledNode);
  arrayClose(Array.from(sampledNode.values), trsMatrix([0.5, 1, 1.5], [0, 0, 0, 1], [1, 1, 1]), 1e-4, 'sampleNode via pointer translation');
  assert.equal(clip.nodeTracks[0].translation.values.length, 6);
  assert.equal(clip.nodeTracks[0].rotation, undefined);

  // metadata 记录
  assert.equal(model.metadata.animationPointers.extension, 'KHR_animation_pointer');
  assert.equal(model.metadata.animationPointers.count, 6);
  assert.equal(model.metadata.animationPointers.channels.length, 6);
  assert.deepEqual(model.metadata.animationPointers.channels.map(c => c.pointer), [
    '/nodes/0/translation',
    '/materials/0/pbrMetallicRoughness/baseColorFactor',
    '/cameras/0/perspective/yfov',
    '/extensions/KHR_lights_punctual/lights/0/intensity',
    '/materials/0/pbrMetallicRoughness/baseColorTexture/extensions/KHR_texture_transform/offset',
    '/nodes/0/extras/a~1b~0c'
  ]);
  assert.equal(model.metadata.animationPointers.channels[1].animation, 'PointerAnim');
  assert.equal(model.metadata.animationPointers.channels[1].targetType, 'material');
  assert.equal(model.cameras[0].fieldOfView, 0.7 * 180 / Math.PI, 'static camera value untouched by animation track');
  assert.equal(model.lights[0].intensity, 1, 'static light value untouched');

  // ---- in-memory 基础文档（含 morph target / 材质扩展 / 相机 / 灯光 / extras） ----
  const baseDoc = () => {
    const w = makeBinWriter();
    const pos = w.addView(new Float32Array(TRI));
    const t0 = w.addView(new Float32Array(9));
    const t1 = w.addView(new Float32Array(9));
    return JSON.parse(JSON.stringify(makeDoc(w.bytes(), [pos, t0, t1], [
      makeAccessor(5126, 3, 'VEC3', 0), makeAccessor(5126, 3, 'VEC3', 1), makeAccessor(5126, 3, 'VEC3', 2)
    ], {
      extensionsUsed: ['KHR_animation_pointer', 'KHR_lights_punctual', 'KHR_texture_transform', 'KHR_materials_clearcoat'],
      extensionsRequired: ['KHR_animation_pointer'],
      extensions: {
        KHR_lights_punctual: {
          lights: [{ name: 'Spot', type: 'spot', color: [1, 1, 1], intensity: 1, range: 10, spot: { innerConeAngle: 0.1, outerConeAngle: 0.5 } }]
        }
      },
      images: [{ uri: dataUri(pngBytesForDoc, 'image/png') }],
      textures: [{ source: 0 }],
      materials: [{
        name: 'Mat',
        pbrMetallicRoughness: {
          baseColorFactor: [1, 1, 1, 1], metallicFactor: 1, roughnessFactor: 1,
          baseColorTexture: { index: 0, extensions: { KHR_texture_transform: { offset: [0, 0], scale: [1, 1], rotation: 0 } } }
        },
        normalTexture: { index: 0, scale: 1 },
        occlusionTexture: { index: 0, strength: 1 },
        emissiveFactor: [0, 0, 0],
        alphaCutoff: 0.5,
        extras: { foo: 1, 'x/y~z': [0, 0] },
        extensions: {
          KHR_materials_clearcoat: {
            clearcoatFactor: 0, clearcoatRoughnessFactor: 0,
            clearcoatNormalTexture: { index: 0, scale: 1, extensions: { KHR_texture_transform: { offset: [0, 0], scale: [1, 1], rotation: 0 } } }
          }
        }
      }],
      cameras: [
        { name: 'Persp', type: 'perspective', perspective: { aspectRatio: 1, yfov: 0.7, znear: 0.1, zfar: 10 } },
        { name: 'Ortho', type: 'orthographic', orthographic: { xmag: 1, ymag: 1, znear: 0.1, zfar: 10 } }
      ],
      meshes: [{ name: 'MorphTri', primitives: [{ attributes: { POSITION: 0 }, targets: [{ POSITION: 1 }, { POSITION: 2 }] }], weights: [0, 0] }],
      nodes: [
        { name: 'Node0', mesh: 0, weights: [0, 0], translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
        { name: 'StaticMatrixNode', matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] },
        { name: 'NoMeshNode' }
      ],
      scenes: [{ nodes: [0, 1, 2] }]
    })));
  };
  const addPointers = (doc, specs, name = 'PtrAnim') => {
    const comps = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
    const w = makeBinWriter();
    const views = [];
    const defs = [];
    for (const spec of specs) {
      const times = spec.times ?? [0, 1];
      const type = spec.type ?? 'SCALAR';
      const c = comps[type];
      const tv = w.addView(new Float32Array(times));
      const ov = w.addView(new Float32Array(spec.values));
      views.push(tv, ov);
      defs.push({ times: times.length, outCount: spec.values.length / c, type });
    }
    const bin = w.bytes();
    const bufferIndex = doc.buffers.length;
    doc.buffers.push({ byteLength: bin.length, uri: dataUri(bin) });
    const viewBase = doc.bufferViews.length;
    for (const v of views) doc.bufferViews.push({ buffer: bufferIndex, byteOffset: v.byteOffset, byteLength: v.byteLength });
    const accBase = doc.accessors.length;
    defs.forEach((d, i) => {
      doc.accessors.push(makeAccessor(5126, d.times, 'SCALAR', viewBase + i * 2));
      doc.accessors.push(makeAccessor(5126, d.outCount, d.type, viewBase + i * 2 + 1));
    });
    const samplers = [];
    const channels = [];
    specs.forEach((spec, i) => {
      samplers.push({ input: accBase + i * 2, output: accBase + i * 2 + 1, ...(spec.interpolation ? { interpolation: spec.interpolation } : {}) });
      channels.push({
        sampler: i,
        target: { path: 'pointer', extensions: { KHR_animation_pointer: { pointer: spec.pointer } } }
      });
    });
    doc.animations = [{ name, samplers, channels }];
    return doc;
  };
  const parsePointer = (specs, mutate) => {
    const doc = addPointers(baseDoc(), specs);
    if (mutate) mutate(doc);
    return loader.parse(JSON.stringify(doc));
  };

  // morph weights 数组与单元素指针（含 STEP）
  {
    const doc = addPointers(baseDoc(), [
      { pointer: '/nodes/0/weights', type: 'SCALAR', values: [0, 0, 1, 0.5], interpolation: 'LINEAR' }
    ]);
    const m = loader.parse(JSON.stringify(doc));
    const c = m.animationClips.PtrAnim;
    assert.equal(c.morphWeightTracks.length, 2);
    const t0 = c.morphWeightTracks.find(t => t.targetIndex === 0);
    const t1 = c.morphWeightTracks.find(t => t.targetIndex === 1);
    assert.ok(t0 && t1);
    assert.equal(t0.channelId, '0:weights:0'); assert.equal(t0.channelData.componentCount, 1);
    assert.equal(t0.channelData.values.length, 2);
    const ws = new AnimationSampler(c, 2);
    close(ws.sampleMorphWeight(t0, 0.5, false), 0.5, 1e-5, 'weights array target0 @0.5');
    close(ws.sampleMorphWeight(t1, 0.5, false), 0.25, 1e-5, 'weights array target1 @0.5');
    const pt = c.propertyTracks[0];
    assert.equal(pt.targetType, 'nodeWeights'); assert.equal(pt.componentCount, 2); assert.equal(pt.outputType, 'SCALAR');
    arrayClose(sampleTrack(pt, 0.5), [0.5, 0.25], 1e-5, 'sample weights array track');
    assert.deepEqual(t0.meshIndex, 0, 'morph track meshIndex points to output mesh');
  }
  {
    const doc = addPointers(baseDoc(), [
      { pointer: '/nodes/0/weights/1', type: 'SCALAR', values: [0, 1], interpolation: 'STEP' }
    ]);
    const m = loader.parse(JSON.stringify(doc));
    const c = m.animationClips.PtrAnim;
    assert.equal(c.morphWeightTracks.length, 1, 'single weight element → only one morph track');
    const t = c.morphWeightTracks[0];
    assert.equal(t.targetIndex, 1); assert.equal(t.channelId, '0:weights:1');
    assert.deepEqual(t.keyframes.map(k => k.weight), [0, 1], 'single weight element legacy keyframes');
    const ws = new AnimationSampler(c, 2);
    close(ws.sampleMorphWeight(t, 0.5, false), 0, 1e-6, 'STEP weight element @0.5');
    close(ws.sampleMorphWeight(t, 1, false), 1, 1e-6, 'STEP weight element @1');
    const pt = c.propertyTracks[0];
    assert.equal(pt.targetType, 'nodeWeightElement'); assert.equal(pt.targetIndex, 1); assert.equal(pt.componentCount, 1);
    assert.deepEqual(sampleTrack(pt, 0.99), [0], 'STEP property track holds previous key');
    assert.deepEqual(sampleTrack(pt, 1), [1]);
  }

  // 旋转四元数 pointer（LINEAR slerp）/ 与 core scale 通道合并 / CUBICSPLINE 标量
  {
    const doc = addPointers(baseDoc(), [
      { pointer: '/nodes/0/rotation', type: 'VEC4', values: [0, 0, 0, 1, 0, 0, Math.SQRT1_2, Math.SQRT1_2] },
      { pointer: '/materials/0/pbrMetallicRoughness/metallicFactor', type: 'SCALAR', values: [0, 0, 2, 0, 1, 0], interpolation: 'CUBICSPLINE' }
    ]);
    // 追加 core scale 通道（与 pointer translation/rotation 合并到同一 nodeTrack）
    const w = makeBinWriter();
    const scaleView = w.addView(new Float32Array([1, 1, 1, 4, 4, 4]));
    const bin = w.bytes();
    const bIdx = doc.buffers.length;
    doc.buffers.push({ byteLength: bin.length, uri: dataUri(bin) });
    const vIdx = doc.bufferViews.length;
    doc.bufferViews.push({ buffer: bIdx, byteOffset: scaleView.byteOffset, byteLength: scaleView.byteLength });
    const aIdx = doc.accessors.length;
    doc.accessors.push(makeAccessor(5126, 2, 'VEC3', vIdx));
    const timesAcc = doc.animations[0].samplers[0].input;
    doc.animations[0].samplers.push({ input: timesAcc, output: aIdx, interpolation: 'LINEAR' });
    doc.animations[0].channels.push({ sampler: 2, target: { node: 0, path: 'scale' } });
    const m = loader.parse(JSON.stringify(doc));
    const c = m.animationClips.PtrAnim;
    const rotTrack = c.propertyTracks.find(t => t.pointer === '/nodes/0/rotation');
    const metalTrack = c.propertyTracks.find(t => t.pointer.includes('metallicFactor'));
    assert.equal(rotTrack.isQuaternion, true); assert.equal(rotTrack.targetType, 'nodeTRS');
    const q25 = [0, 0, Math.sin(Math.PI / 16), Math.cos(Math.PI / 16)];
    arrayClose(sampleTrack(rotTrack, 0.25), q25, 1e-6, 'quaternion pointer slerp @0.25 (22.5°, half of 45° key)');
    arrayClose(sampleTrack(metalTrack, 0.5), [0.75], 1e-6, 'CUBICSPLINE metallicFactor Hermite @0.5');
    assert.deepEqual(sampleTrack(metalTrack, 0.5, true), [0.75], 'CUBIC loop same time');
    const track0 = c.nodeTracks[0];
    assert.ok(track0.translation === undefined && track0.rotation && track0.scale, 'pointer rotation merged with core scale');
    const s = new AnimationSampler(c, 2);
    const half = s.sampleNode(0, 0.5, false);
    const q50 = [0, 0, Math.sin(Math.PI / 8), Math.cos(Math.PI / 8)];
    arrayClose(Array.from(half.values), trsMatrix([0, 0, 0], q50, [2.5, 2.5, 2.5]), 1e-4, 'sampleNode merges pointer rotation + core scale');
  }

  // 材质/相机/灯光/纹理变换指针覆盖（全部用解析验证 + 单个通道采样）
  {
    const specs = [
      { pointer: '/materials/0/pbrMetallicRoughness/metallicFactor', type: 'SCALAR', values: [0.2, 0.8], interpolation: 'STEP' },
      { pointer: '/materials/0/pbrMetallicRoughness/roughnessFactor', type: 'SCALAR', values: [0.1, 0.9] },
      { pointer: '/materials/0/alphaCutoff', type: 'SCALAR', values: [0.25, 0.75] },
      { pointer: '/materials/0/emissiveFactor', type: 'VEC3', values: [0, 0, 0, 1, 0.5, 0.25] },
      { pointer: '/materials/0/normalTexture/scale', type: 'SCALAR', values: [1, 2] },
      { pointer: '/materials/0/occlusionTexture/strength', type: 'SCALAR', values: [0.5, 1] },
      { pointer: '/materials/0/pbrMetallicRoughness/baseColorTexture/extensions/KHR_texture_transform/rotation', type: 'SCALAR', values: [0, 1.5707963] },
      { pointer: '/materials/0/pbrMetallicRoughness/baseColorTexture/extensions/KHR_texture_transform/scale', type: 'VEC2', values: [1, 1, 2, 2] },
      { pointer: '/materials/0/extensions/KHR_materials_clearcoat/clearcoatFactor', type: 'SCALAR', values: [0, 1] },
      { pointer: '/materials/0/extensions/KHR_materials_clearcoat/clearcoatNormalTexture/scale', type: 'SCALAR', values: [1, 3] },
      { pointer: '/materials/0/extensions/KHR_materials_clearcoat/clearcoatNormalTexture/extensions/KHR_texture_transform/offset', type: 'VEC2', values: [0, 0, 0.5, 0.5] },
      { pointer: '/cameras/0/perspective/aspectRatio', type: 'SCALAR', values: [1, 2] },
      { pointer: '/cameras/0/perspective/zfar', type: 'SCALAR', values: [10, 20] },
      { pointer: '/cameras/1/orthographic/xmag', type: 'SCALAR', values: [1, 3] },
      { pointer: '/cameras/1/orthographic/ymag', type: 'SCALAR', values: [1, 4] },
      { pointer: '/extensions/KHR_lights_punctual/lights/0/color', type: 'VEC3', values: [1, 1, 1, 1, 0, 0] },
      { pointer: '/extensions/KHR_lights_punctual/lights/0/intensity', type: 'SCALAR', values: [1, 5] },
      { pointer: '/extensions/KHR_lights_punctual/lights/0/range', type: 'SCALAR', values: [10, 20] },
      { pointer: '/extensions/KHR_lights_punctual/lights/0/spot/innerConeAngle', type: 'SCALAR', values: [0.1, 0.2] },
      { pointer: '/extensions/KHR_lights_punctual/lights/0/spot/outerConeAngle', type: 'SCALAR', values: [0.5, 0.8] },
      { pointer: '/materials/0/extras/foo', type: 'SCALAR', values: [1, 2] },
      { pointer: '/materials/0/extras/x~1y~0z', type: 'VEC2', values: [0, 0, 1, 1] }
    ];
    const m = parsePointer(specs);
    const c = m.animationClips.PtrAnim;
    assert.equal(c.propertyTracks.length, specs.length);
    assert.equal(m.metadata.animationPointers.count, specs.length);
    const byPtr = new Map(c.propertyTracks.map(t => [t.pointer, t]));
    const metallic = byPtr.get('/materials/0/pbrMetallicRoughness/metallicFactor');
    arrayClose(sampleTrack(metallic, 0.5), [0.2], 1e-6, 'STEP material metallicFactor @0.5');
    arrayClose(sampleTrack(metallic, 1), [0.8], 1e-6, 'STEP material metallicFactor @1');
    arrayClose(sampleTrack(metallic, 0, true), [0.2], 1e-6, 'STEP material metallicFactor loop @0');
    const lightColor = byPtr.get('/extensions/KHR_lights_punctual/lights/0/color');
    assert.equal(lightColor.targetType, 'light'); assert.equal(lightColor.targetName, 'Spot');
    arrayClose(sampleTrack(lightColor, 0.5), [1, 0.5, 0.5], 1e-6, 'light color interpolation');
    assert.equal(byPtr.get('/cameras/1/orthographic/xmag').targetType, 'camera');
    assert.equal(byPtr.get('/materials/0/extras/foo').targetType, 'extras');
    assert.equal(byPtr.get('/materials/0/extras/x~1y~0z').outputType, 'VEC2');
    assert.equal(byPtr.get('/materials/0/extensions/KHR_materials_clearcoat/clearcoatFactor').targetType, 'material');
  }

  // 错误路径（非法指针/目标/类型/重复/只读等）
  {
    const base = () => baseDoc();
    const expectPointerError = (specs, pattern, label, mutate) => {
      const doc = addPointers(base(), specs);
      if (mutate) mutate(doc);
      expectThrow(() => loader.parse(JSON.stringify(doc)), pattern, label);
    };
    // 缺少扩展对象
    expectPointerError([{ pointer: '/materials/0/pbrMetallicRoughness/metallicFactor', values: [0, 1] }], /KHR_animation_pointer/, 'pointer channel missing extension object',
      d => { delete d.animations[0].channels[0].target.extensions; });
    // target.node 与 pointer 同时出现
    expectPointerError([{ pointer: '/nodes/0/translation', type: 'VEC3', values: [0, 0, 0, 1, 0, 0] }], /不能同时定义 node/, 'pointer with target.node',
      d => { d.animations[0].channels[0].target.node = 0; });
    // 非法语法/转义/非字符串
    expectPointerError([{ pointer: 'nodes/0/translation', type: 'VEC3', values: [0, 0, 0, 1, 0, 0] }], /必须.*以 "\/" 开头/, 'pointer missing leading slash');
    expectPointerError([{ pointer: '/nodes/0/extras/a~2b', type: 'SCALAR', values: [0, 1] }], /非法转义/, 'pointer bad escape');
    expectPointerError([{ pointer: '/materials/0/pbrMetallicRoughness/metallicFactor', values: [0, 1] }], /必须.*以 "\/" 开头/, 'pointer non-string',
      d => { d.animations[0].channels[0].target.extensions.KHR_animation_pointer.pointer = 123; });
    // 未知/只读目标
    expectPointerError([{ pointer: '/materials/0/unknown', values: [0, 1] }], /不支持的材质动画指针/, 'unknown material pointer');
    expectPointerError([{ pointer: '/nodes/0/matrix', values: [0, 1] }], /只读/, 'readonly node matrix pointer');
    expectPointerError([{ pointer: '/nodes/1/rotation', type: 'VEC4', values: [0, 0, 0, 1, 0, 0, 0, 1] }], /静态 matrix/, 'rotation pointer on static-matrix node');
    expectPointerError([{ pointer: '/nodes/2/weights', values: [0, 0] }], /weights 指针未定义|没有带 morph target/, 'weights pointer on node without mesh');
    expectPointerError([{ pointer: '/nodes/0/weights/5', values: [0, 1] }], /越界/, 'weights element out of range');
    expectPointerError([{ pointer: '/meshes/0/weights', values: [0, 0, 0, 0] }], /不可动画|请使用 \/nodes/, 'mesh weights pointer not mutable');
    expectPointerError([{ pointer: '/scene', values: [0, 1] }], /不支持的 KHR_animation_pointer 目标/, 'unsupported scene pointer');
    expectPointerError([{ pointer: '/nodes/0/extras/missing', values: [0, 1] }], /extras 指针.*不存在/, 'extras pointer nonexistent');
    expectPointerError([{ pointer: '/cameras/0/perspective/zfar', values: [10, 20] }], /未定义/, 'camera zfar pointer not defined',
      d => { delete d.cameras[0].perspective.zfar; });
    expectPointerError([{ pointer: '/materials/0/extensions/KHR_materials_clearcoat/clearcoatFactor', values: [0, 1] }], /未定义/, 'material extension pointer requires raw extension object',
      d => { delete d.materials[0].extensions.KHR_materials_clearcoat; });
    expectPointerError([{ pointer: '/materials/0/extensions/KHR_materials_unlit/unlit', values: [0, 1] }], /未定义|不支持/, 'unknown material extension pointer');
    // 类型/分量数不匹配
    expectPointerError([{ pointer: '/materials/0/pbrMetallicRoughness/baseColorFactor', type: 'VEC3', values: [0, 0, 0, 1, 1, 1] }], /output accessor 类型必须为 VEC4/, 'pointer output type mismatch');
    expectPointerError([{ pointer: '/materials/0/pbrMetallicRoughness/metallicFactor', type: 'SCALAR', values: [0, 1, 2] }], /组件数/, 'pointer output component count mismatch');
    expectPointerError([{ pointer: '/materials/0/pbrMetallicRoughness/metallicFactor', type: 'VEC2', values: [0, 0, 1, 1] }], /类型必须为 SCALAR/, 'pointer scalar target with VEC2 accessor');
    // 重复/重叠
    expectPointerError([
      { pointer: '/materials/0/pbrMetallicRoughness/metallicFactor', values: [0, 1] },
      { pointer: '/materials/0/pbrMetallicRoughness/metallicFactor', values: [1, 0] }
    ], /重复|重叠/, 'duplicate pointer channel');
    expectPointerError([
      { pointer: '/nodes/0/weights', values: [0, 0, 1, 0.5] },
      { pointer: '/nodes/0/weights/0', values: [0, 1] }
    ], /重叠/, 'weights array + element overlap');
    expectPointerError([
      { pointer: '/nodes/0/translation', type: 'VEC3', values: [0, 0, 0, 1, 0, 0] },
      { pointer: '/nodes/0/translation', type: 'VEC3', values: [1, 0, 0, 0, 0, 0] }
    ], /重复|重叠/, 'duplicate node TRS pointer');
    // pointer 与 core 通道指向同一属性
    {
      const doc = addPointers(base(), [{ pointer: '/nodes/0/translation', type: 'VEC3', values: [0, 0, 0, 1, 0, 0] }]);
      const timesAcc = doc.animations[0].samplers[0].input;
      const outAcc = doc.animations[0].samplers[0].output;
      doc.animations[0].samplers.push({ input: timesAcc, output: outAcc, interpolation: 'LINEAR' });
      doc.animations[0].channels.push({ sampler: 1, target: { node: 0, path: 'translation' } });
      expectThrow(() => loader.parse(JSON.stringify(doc)), /重复|重叠/, 'pointer + core channel duplicate');
    }
    // 无扩展对象的 path=pointer（旧行为：明确报错）
    {
      const doc = addPointers(base(), [{ pointer: '/materials/0/pbrMetallicRoughness/metallicFactor', values: [0, 1] }]);
      delete doc.animations[0].channels[0].target.extensions;
      expectThrow(() => loader.parse(JSON.stringify(doc)), /KHR_animation_pointer/, 'path=pointer without extension');
    }
  }
}

// ===========================================================================
// 21. 多 skin 共享 joint 不同 IBM：jointIndices / skeletonHierarchy / 动画全覆盖
// ===========================================================================
{
  const assetDir = new URL('../test-assets/gltf/', import.meta.url);
  const fixture = async (name) => new Uint8Array(await readFile(new URL(name, assetDir)));
  const model = loader.parse(await fixture('multi_skin.glb'));
  const skinning = model.skinningData;
  assert.ok(skinning);
  // 全局槽位：0=rootA, 1=childA, 2=rootB, 3=childB, 4=childC
  assert.deepEqual(skinning.boneNames, ['root', 'child', 'root', 'child', 'child']);
  assert.deepEqual(Array.from(skinning.skeletonHierarchy), [-1, 0, -1, 2, 2], 'skin-aware parents: childC(parent slot 2, not first root slot 0)');
  assert.equal(model.metadata.counts.jointSlots, 5);
  assert.equal(model.nodes.length, 5, 'no extra nodes for core multi-skin');

  // SceneNode / Model.nodes 兼容字段
  assert.equal(model.nodes[0].jointIndex, 0, 'legacy jointIndex = first slot');
  assert.deepEqual(Array.from(model.nodes[0].jointIndices), [0, 2], 'root occupies slots 0 and 2');
  assert.equal(model.nodes[1].jointIndex, 1);
  assert.deepEqual(Array.from(model.nodes[1].jointIndices), [1, 3, 4], 'child occupies slots 1, 3, 4');
  assert.equal(model.nodes[2].jointIndices, undefined, 'non-joint mesh node has no jointIndices');
  assert.equal(model.nodes[0].type, 'Joint'); assert.equal(model.nodes[1].type, 'Joint');
  assert.equal(model.metadata.skins.length, 3);
  assert.deepEqual(model.metadata.skins[0].localToGlobal, [0, 1]);
  assert.deepEqual(model.metadata.skins[1].localToGlobal, [2, 3]);
  assert.deepEqual(model.metadata.skins[2].localToGlobal, [2, 4], 'skin2 reuses rootB slot 2, new childC slot 4');
  const slotsMeta = model.metadata.jointSlots;
  assert.equal(slotsMeta.length, 5);
  assert.deepEqual(slotsMeta.map(s => s.parentSlot), [-1, 0, -1, 2, 2]);
  assert.deepEqual(slotsMeta[2].skins, [1, 2], 'slot 2 shared by skin1 and skin2');
  assert.equal(slotsMeta[4].skins[0], 2);
  assert.equal(slotsMeta[4].parentNodeIndex, 0);

  // IBM / bindPose 自洽：每个槽位独立 IBM；局部绑定矩阵基于节点世界矩阵（与槽位无关）。
  const expectedIbmTx = [-1, -1, -3, -3, -5];
  const expectedIbmTy = [0, -2, 0, -4, -6];
  const expectedLocalBindZ = [0, 3, 0, 3, 3];
  for (let g = 0; g < 5; g++) {
    close(skinning.inverseBindPose[g * 16 + 12], expectedIbmTx[g], 1e-6, `slot ${g} IBM tx`);
    close(skinning.inverseBindPose[g * 16 + 13], expectedIbmTy[g], 1e-6, `slot ${g} IBM ty`);
    close(skinning.bindPose[g * 16 + 12], 0, 1e-6, `slot ${g} local bind tx`);
    close(skinning.bindPose[g * 16 + 14], expectedLocalBindZ[g], 1e-6, `slot ${g} local bind tz`);
    close(skinning.bindPose[g * 16 + 15], 1, 1e-6, `slot ${g} bind w`);
  }
  // JointInfo parent 与 skeletonHierarchy 一致（IK 链）
  const joints = model.meshes[0].skin.joints;
  assert.equal(joints.length, 5, 'mesh.skin.joints exposes global skeleton table');
  assert.equal(joints[1].parent, 0);
  assert.equal(joints[3].parent, 2);
  assert.equal(joints[4].parent, 2, 'JointInfo parent uses skin-aware slot');
  assert.equal(joints[0].parent, undefined);
  assert.equal(joints[2].parent, undefined);
  const chain = [];
  let cursor = 4;
  while (cursor !== -1) { chain.push(cursor); cursor = skinning.skeletonHierarchy[cursor]; }
  assert.deepEqual(chain, [4, 2], 'IK chain childC → rootB');
  const chainB = [];
  cursor = 3;
  while (cursor !== -1) { chainB.push(cursor); cursor = skinning.skeletonHierarchy[cursor]; }
  assert.deepEqual(chainB, [3, 2], 'IK chain childB → rootB');
  const chainA = [];
  cursor = 1;
  while (cursor !== -1) { chainA.push(cursor); cursor = skinning.skeletonHierarchy[cursor]; }
  assert.deepEqual(chainA, [1, 0], 'IK chain childA → rootA');

  // mesh 的局部→全局映射：meshA(skin0)=[0,1]，meshB(skin1)=[2,3]，meshC(skin2)=[2,4]
  assert.equal(model.meshes.length, 3);
  assert.deepEqual(Array.from(new Set(model.meshes[0].skin.jointIndices)).sort(), [0, 1]);
  assert.deepEqual(Array.from(new Set(model.meshes[1].skin.jointIndices)).sort(), [2, 3]);
  assert.deepEqual(Array.from(new Set(model.meshes[2].skin.jointIndices)).sort(), [2, 4]);
  // 权重与影响按顶点保留且归一化
  assert.equal(model.meshes[0].skin.jointOffsets.length, 4);
  assert.equal(model.meshes[0].skin.jointOffsets[3], 12);
  assert.equal(model.meshes[0].skin.jointIndices.length, 12, 'JOINTS_0 VEC4 → 4 slots × 3 verts');

  // 动画覆盖全部重复槽位（root → bone 0 与 2）。
  const clip = model.animationClips.RootMove;
  assert.ok(clip);
  assert.equal(clip.boneTracks.length, 2, 'boneTracks for both root slots');
  assert.deepEqual(clip.boneTracks.map(t => t.boneIndex).sort(), [0, 2]);
  assert.equal(clip.nodeTracks.length, 1, 'nodeTracks keeps single node track');
  assert.equal(clip.nodeTracks[0].nodeIndex, 0);
  assert.equal(clip.keyframes.length, 4, 'keyframes for slots 0,2 × times 0,1');
  assert.deepEqual([...new Set(clip.keyframes.map(k => k.boneIndex))].sort(), [0, 2]);
  const animSampler = new AnimationSampler(clip, 5);
  const bonesAtHalf = animSampler.sample(0.5, false);
  assert.equal(bonesAtHalf.size, 5);
  close(bonesAtHalf.get(0).m42, 3, 1e-5, 'slot 0 animated translation.y @0.5');
  close(bonesAtHalf.get(2).m42, 3, 1e-5, 'slot 2 animated translation.y @0.5');
  close(animSampler.sampleNode(0, 0.5, false).m42, 3, 1e-5, 'nodeTrack root @0.5');

  // 额外场景：skin 只包含 child（不含祖先 root）→ 父槽位回退最近祖先节点的首个槽位。
  {
    const w = makeBinWriter();
    const pos = w.addView(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]));
    const j = w.addView(new Uint16Array(12));
    const wt = w.addView(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]));
    const ibm = w.addView(new Float32Array([
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -1, 0, 0, 1,
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -2, 0, 0, 1,
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -3, 0, 0, 1
    ]));
    const doc = makeDoc(w.bytes(), [pos, j, wt, ibm], [
      makeAccessor(5126, 3, 'VEC3', 0), makeAccessor(5123, 3, 'VEC4', 1),
      makeAccessor(5126, 3, 'VEC4', 2), makeAccessor(5126, 3, 'MAT4', 3)
    ], {
      meshes: [{ name: 'M', primitives: [{ attributes: { POSITION: 0, JOINTS_0: 1, WEIGHTS_0: 2 } }] }],
      skins: [
        { name: 'RootA', joints: [0], inverseBindMatrices: 3 },
        { name: 'ChildOnly', joints: [1], inverseBindMatrices: 3 }, // count 3 ≥ 1, uses first IBM row
        { name: 'RootB', joints: [0], inverseBindMatrices: 3 }
      ],
      nodes: [{ name: 'root', children: [1] }, { name: 'child' }, { name: 'meshNode', mesh: 0, skin: 1 }],
      scenes: [{ nodes: [0, 2] }]
    });
    const m = loader.parse(JSON.stringify(doc));
    // 槽位：rootA=0(-1), rootB=1(-3), child=2(-1, 复用 rootA 的 IBM 行)... skin1 的 child IBM=-1 与 rootA 不同节点不比较
    const hierarchy = Array.from(m.skinningData.skeletonHierarchy);
    const childSlot = m.skinningData.boneNames.indexOf('child');
    const rootSlotA = m.nodes[0].jointIndices[0];
    assert.equal(hierarchy[childSlot], rootSlotA, 'child-only skin falls back to nearest ancestor first slot');
  }
}

// ===========================================================================
// 22. KHR_xmp_json_ld 元数据保留（真实 animation_pointer.glb + 校验）
// ===========================================================================
{
  const assetDir = new URL('../test-assets/gltf/', import.meta.url);
  const fixture = async (name) => new Uint8Array(await readFile(new URL(name, assetDir)));
  const model = loader.parse(await fixture('animation_pointer.glb'));
  const xmp = model.metadata.xmp;
  assert.ok(xmp, 'metadata.xmp present');
  assert.equal(xmp.extension, 'KHR_xmp_json_ld');
  assert.equal(xmp.packets.length, 7);
  assert.equal(xmp.references.length, 7);
  assert.equal(xmp.assetPacketIndex, 0);
  assert.equal(xmp.asset['dc:title'], 'Asset packet');
  assert.equal(xmp.scenePacketIndex, 6);
  assert.equal(xmp.scene['ex:scene'], 'scene0');
  assert.deepEqual(xmp.references.map(r => r.collection).sort(), ['animations', 'asset', 'images', 'materials', 'meshes', 'nodes', 'scenes']);
  assert.equal(model.nodes[0].xmpPacketIndex, 1);
  assert.equal(model.nodes[0].xmp['ex:node'], 'root');
  assert.equal(model.materials.PointerMat.xmpPacketIndex, 2);
  assert.equal(model.materials.PointerMat.xmp['ex:material'], 'red-to-green');
  assert.equal(model.meshes[0].xmpPacketIndex, 3);
  assert.equal(model.meshes[0].xmp['ex:mesh'], 'tri');
  assert.equal(model.materials.PointerMat.diffuseMap.xmpPacketIndex, 4);
  assert.equal(model.materials.PointerMat.diffuseMap.xmp['ex:image'], 'rgba');
  const clip = model.animationClips.PointerAnim;
  assert.equal(clip.xmpPacketIndex, 5);
  assert.equal(clip.xmp['ex:anim'], 'pointer');
  // 嵌套对象被深拷贝隔离（修改模型对象上的 xmp 不影响 metadata.xmp.packets）
  model.nodes[0].xmp['@context'].ex = 'mutated';
  assert.equal(xmp.packets[1]['@context'].ex, 'https://example.test/ns/', 'xmp packets are cloned');

  // 错误：packet 索引越界 / packets 非数组 / required 但缺顶层定义
  {
    const w = makeBinWriter();
    const pos = w.addView(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]));
    const base = () => makeDoc(w.bytes(), [pos], [makeAccessor(5126, 3, 'VEC3', 0)], {
      extensionsUsed: ['KHR_xmp_json_ld'],
      extensions: { KHR_xmp_json_ld: { packets: [{ '@context': {}, title: 'p0' }] } },
      meshes: [{ name: 'T', primitives: [{ attributes: { POSITION: 0 } }] }],
      nodes: [{ name: 'N', mesh: 0 }],
      scenes: [{ nodes: [0] }]
    });
    const good = base();
    good.nodes[0].extensions = { KHR_xmp_json_ld: { packet: 0 } };
    const m = loader.parse(JSON.stringify(good));
    assert.equal(m.nodes[0].xmpPacketIndex, 0);
    assert.equal(m.nodes[0].xmp.title, 'p0');
    assert.equal(m.metadata.xmp.references.length, 1);

    const badIndex = base();
    badIndex.nodes[0].extensions = { KHR_xmp_json_ld: { packet: 3 } };
    expectThrow(() => loader.parse(JSON.stringify(badIndex)), /packet 索引 3 越界/, 'xmp packet out of range');

    const badPacket = base();
    badPacket.nodes[0].extensions = { KHR_xmp_json_ld: { packet: -1 } };
    expectThrow(() => loader.parse(JSON.stringify(badPacket)), /packet 索引 -1 越界/, 'xmp negative packet index');

    const notArray = base();
    notArray.extensions.KHR_xmp_json_ld.packets = {};
    expectThrow(() => loader.parse(JSON.stringify(notArray)), /packets.*必须是数组/, 'xmp packets must be array');

    const notObject = base();
    notObject.extensions.KHR_xmp_json_ld.packets = ['bad'];
    expectThrow(() => loader.parse(JSON.stringify(notObject)), /packets\[0\].*必须是对象/, 'xmp packet must be object');

    const missingTop = base();
    missingTop.extensionsRequired = ['KHR_xmp_json_ld'];
    delete missingTop.extensions;
    expectThrow(() => loader.parse(JSON.stringify(missingTop)), /KHR_xmp_json_ld.*顶层缺少/, 'required xmp missing top-level extension');

    const requiredOk = base();
    requiredOk.extensionsRequired = ['KHR_xmp_json_ld'];
    requiredOk.nodes[0].extensions = { KHR_xmp_json_ld: { packet: 0 } };
    const reqModel = loader.parse(JSON.stringify(requiredOk));
    assert.equal(reqModel.metadata.extensionsRequired.includes('KHR_xmp_json_ld'), true);
    assert.equal(reqModel.nodes[0].xmp.title, 'p0');
  }
}

// 名为 "__proto__" 的材质必须是 materials 字典的 own enumerable 属性，不能改写原型。
{
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const gltf = {
    asset: { version: '2.0' },
    scenes: [{ nodes: [0] }],
    scene: 0,
    nodes: [{ mesh: 0 }],
    materials: [{ name: '__proto__' }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
    accessors: [{ componentType: 5126, count: 3, type: 'VEC3', bufferView: 0 }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }],
    buffers: [{
      byteLength: 36,
      uri: 'data:application/octet-stream;base64,' + Buffer.from(positions.buffer).toString('base64')
    }]
  };
  const model = new GLTFLoader().parse(JSON.stringify(gltf), { generateNormals: false });
  assert.ok(Object.prototype.hasOwnProperty.call(model.materials, '__proto__'));
  assert.deepEqual(Object.keys(model.materials), ['__proto__']);
  assert.equal(model.materials['__proto__'].name, '__proto__');
  assert.equal(Object.getPrototypeOf(model.materials), Object.prototype);
  assert.equal(model.meshes[0].faces[0].material, '__proto__');
}

// 多个节点共享同一 KHR_lights_punctual 灯光时，所有节点都必须建立 lightIndex 关联。
{
  const gltf = {
    asset: { version: '2.0' },
    extensionsUsed: ['KHR_lights_punctual'],
    extensions: { KHR_lights_punctual: { lights: [{ type: 'point', color: [1, 1, 1], intensity: 2 }] } },
    scenes: [{ nodes: [0, 1] }],
    scene: 0,
    nodes: [
      { name: 'A', extensions: { KHR_lights_punctual: { light: 0 } } },
      { name: 'B', extensions: { KHR_lights_punctual: { light: 0 } } }
    ]
  };
  const model = new GLTFLoader().parse(JSON.stringify(gltf));
  assert.equal(model.lights.length, 1);
  assert.deepEqual(model.lights[0].nodeIndices, [0, 1]);
  assert.equal(model.lights[0].nodeIndex, 0);
  assert.equal(model.nodes[0].lightIndex, 0);
  assert.equal(model.nodes[1].lightIndex, 0);
}

console.log('ALL GLTF REGRESSION TESTS PASSED');
