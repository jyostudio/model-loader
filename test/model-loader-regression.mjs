/**
 * 统一加载器 ModelLoader / parseModel / loadModel 回归：
 * 格式自动识别、显式格式别名、外部资源加载、相对 URL、options 透传与错误路径。
 */
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import {
  ModelLoader, MTLLoader, parseModel, loadModel, detectModelFormat,
  SUPPORTED_MODEL_FORMATS, SUPPORTED_MODEL_EXTENSIONS
} from '../dist/index.js';
import { assertModelContract, makeStoredZip, countTriangles } from './test-helpers.mjs';

const asset = rel => readFileSync(new URL(`../test-assets/${rel}`, import.meta.url));
const assetText = rel => readFileSync(new URL(`../test-assets/${rel}`, import.meta.url), 'utf8');
const loader = new ModelLoader();

// 支持列表完整性
for (const fmt of ['obj', 'fbx', 'gltf', 'glb', 'stl', 'ply', '3mf', 'dae', '3ds', 'step', 'iges', 'usd']) {
  assert.ok(SUPPORTED_MODEL_FORMATS.includes(fmt), `supportedFormats 缺少 ${fmt}`);
}
for (const ext of ['obj', 'fbx', 'gltf', 'glb', 'stl', 'ply', '3mf', 'dae', '3ds', 'step', 'stp', 'iges', 'igs', 'usd', 'usda', 'usdc', 'usdz']) {
  assert.ok(SUPPORTED_MODEL_EXTENSIONS.includes(ext), `supportedExtensions 缺少 ${ext}`);
}

const smallObj = 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n';
const smallStl = 'solid triangle\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid triangle\n';
const smallPly = 'ply\nformat ascii 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nelement face 1\nproperty list uchar int vertex_indices\nend_header\n0 0 0\n1 0 0\n0 1 0\n3 0 1 2\n';
const smallUsda = '#usda 1.0\n(\n defaultPrim = "Root"\n)\ndef Mesh "Root"\n{\n int[] faceVertexCounts = [3]\n int[] faceVertexIndices = [0, 1, 2]\n point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]\n}\n';
const smallStep = assetText('formats/step/ap242-cube.stp');
const smallIges = assetText('formats/iges/unit-cube.igs');

const parseCases = [
  ['obj', smallObj, 'obj'],
  ['gltf', assetText('gltf/triangle.gltf'), 'gltf'],
  ['glb', asset('gltf/triangle.glb'), 'glb'],
  ['stl', smallStl, 'stl'],
  ['ply', smallPly, 'ply'],
  ['3mf', asset('formats/three-mf-3ds/assembly-inch.3mf'), '3mf'],
  ['dae', assetText('formats/dae/triangle_no_up.dae'), 'dae'],
  ['3ds', asset('formats/three-mf-3ds/scene.3ds'), '3ds'],
  ['usda', smallUsda, 'usd'],
  ['usdc', asset('formats/usd/scene.usdc'), 'usd'],
  ['usdz', asset('formats/usd/scene.usdz'), 'usd'],
  ['step', smallStep, 'step'],
  ['iges', smallIges, 'iges'],
];
for (const [label, content, expectedFormat] of parseCases) {
  const model = loader.parse(content, { name: `sample.${label}` });
  assertModelContract(model, `ModelLoader.parse(${label})`);
  assert.equal(model.format, expectedFormat, `${label}: format 应为 ${expectedFormat}`);
  assert.equal(model.name, `sample.${label}`);
  assert.ok(model.meshes.some(m => m.faces.length > 0), `${label}: 应产出非空几何`);
}
// FBX 自动识别
{
  const fbxText = assetText('box.fbx');
  const model = parseModel(fbxText, { name: 'box.fbx' });
  assertModelContract(model, 'ModelLoader.parse(fbx)');
  assert.equal(model.format, 'fbx');
  assert.ok(model.meshes.length > 0);
}
// 显式 format 别名应覆盖扩展名
{
  assert.equal(detectModelFormat(smallStep, { format: 'stp' }), 'step');
  assert.equal(parseModel(smallIges, { format: 'igs' }).format, 'iges');
  assert.equal(parseModel(smallUsda, { format: 'usda' }).format, 'usd');
  assert.equal(parseModel(smallUsda, { format: 'usd' }).format, 'usd');
  assert.equal(parseModel(asset('formats/usd/scene.usdc'), { format: 'usdc' }).format, 'usd');
  assert.equal(parseModel(asset('formats/usd/scene.usdz'), { format: 'usdz' }).format, 'usd');
  assert.equal(parseModel(smallObj, { format: 'wavefront', name: 'alias' }).format, 'obj');
  assert.equal(parseModel(assetText('formats/dae/triangle_no_up.dae'), { format: 'collada' }).format, 'dae');
}
// 无提示内容识别（不提供文件名/format）
{
  assert.equal(parseModel(smallObj).format, 'obj');
  assert.equal(parseModel(smallStl).format, 'stl');
  assert.equal(parseModel(smallPly).format, 'ply');
  assert.equal(parseModel(smallUsda).format, 'usd');
  assert.equal(parseModel(smallStep).format, 'step');
  assert.equal(parseModel(smallIges).format, 'iges');
  assert.equal(parseModel(asset('gltf/triangle.glb')).format, 'glb');
  const dae = `<?xml version="1.0"?><!--${'注释'.repeat(3000)}--><COLLADA xmlns="http://www.collada.org/2005/11/COLLADASchema" version="1.4.1"><asset><up_axis>Y_UP</up_axis></asset><library_geometries><geometry id="g"><mesh><source id="p"><float_array id="pa" count="9">0 0 0 1 0 0 0 1 0</float_array><technique_common><accessor source="#pa" count="3" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source><vertices id="v"><input semantic="POSITION" source="#p"/></vertices><triangles count="1"><input semantic="VERTEX" source="#v" offset="0"/><p>0 1 2</p></triangles></mesh></geometry></library_geometries></COLLADA>`;
  assert.equal(parseModel(dae).format, 'dae');
}

// 错误路径
assert.throws(() => loader.parse('not a model at all'), /无法识别模型格式/);
assert.throws(() => loader.parse(smallObj, { format: 'unknown' }), /无法识别模型格式/);
assert.throws(() => loader.parse('{"asset":{"version":"2.0"},"buffers":[{"byteLength":100,"uri":"missing.bin"}],"bufferViews":[{"buffer":0,"byteOffset":0,"byteLength":100}]}', { format: 'gltf' }), /外部资源|missing\.bin/);
assert.throws(() => parseModel('mtllib missing.mtl\n' + smallObj, { format: 'obj', name: 'missing-obj.obj' }), /材质库|missing\.mtl|无法同步解析/);
await assert.rejects(loadModel('https://models.test/missing.obj', {
  fetch: async () => ({ ok: false, status: 404, statusText: 'Not Found', text: async () => '', arrayBuffer: async () => new ArrayBuffer(0) })
}), /404|Not Found|无法加载/);

// 外部依赖与相对 URL：mock fetch
function makeFetch(files) {
  const requested = [];
  const fn = async (url) => {
    requested.push(url);
    const value = files[url];
    if (value === undefined) {
      return { ok: false, status: 404, statusText: 'Not Found', text: async () => '', arrayBuffer: async () => new ArrayBuffer(0) };
    }
    return {
      ok: true, status: 200, statusText: 'OK',
      text: async () => typeof value === 'string' ? value : new TextDecoder().decode(value),
      arrayBuffer: async () => typeof value === 'string' ? new TextEncoder().encode(value).buffer : value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)
    };
  };
  fn.requested = requested;
  return fn;
}

// OBJ + MTL
{
  const fetchFn = makeFetch({
    'https://models.test/a/tri.obj': 'mtllib tri.mtl\n' + smallObj,
    'https://models.test/a/tri.mtl': 'newmtl MatA\nKd 0.8 0.2 0.1\n'
  });
  const model = await loader.load('https://models.test/a/tri.obj', { fetch: fetchFn });
  assertModelContract(model, 'load(obj)');
  assert.equal(model.format, 'obj');
  assert.equal(model.name, 'tri.obj');
  assert.equal(model.materials.MatA.name, 'MatA');
  assert.ok(fetchFn.requested.includes('https://models.test/a/tri.mtl'));
  // 相对主 URL + 显式 baseUrl：MTL 应相对主文件实际解析后的 URL
  const fetchBase = makeFetch({
    'https://cdn.test/root/models/cube.obj': 'mtllib cube.mtl\n' + smallObj,
    'https://cdn.test/root/models/cube.mtl': 'newmtl CDNMat\nKd 0.1 0.2 0.3\n'
  });
  const cdnModel = await loader.load('models/cube.obj', { baseUrl: 'https://cdn.test/root/', fetch: fetchBase });
  assert.equal(cdnModel.materials.CDNMat.name, 'CDNMat');
  assert.ok(fetchBase.requested.includes('https://cdn.test/root/models/cube.mtl'));
}

// glTF + 外部 .bin
{
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const indices = new Uint16Array([0, 1, 2]);
  const bin = new Uint8Array(positions.byteLength + indices.byteLength + 2);
  bin.set(new Uint8Array(positions.buffer), 0);
  bin.set(new Uint8Array(indices.buffer), positions.byteLength);
  const gltf = JSON.stringify({
    asset: { version: '2.0' },
    buffers: [{ byteLength: bin.length, uri: 'tri.bin' }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: positions.byteLength }, { buffer: 0, byteOffset: positions.byteLength, byteLength: indices.byteLength }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' }, { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' }],
    meshes: [{ name: 'Tri', primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    nodes: [{ mesh: 0 }], scenes: [{ nodes: [0] }], scene: 0
  });
  const fetchFn = makeFetch({ 'https://models.test/g/tri.gltf': gltf, 'https://models.test/g/tri.bin': bin });
  const model = await loader.load('https://models.test/g/tri.gltf', { fetch: fetchFn });
  assertModelContract(model, 'load(gltf external bin)');
  assert.equal(model.format, 'gltf');
  assert.equal(model.meshes.length, 1);
  assert.equal(model.meshes[0].faces.length, 1);
  assert.ok(fetchFn.requested.includes('https://models.test/g/tri.bin'));
}

// 相对 URL 主文件不应重复拼接目录（3MF / 3DS 回归）
{
  const zipBytes = asset('formats/three-mf-3ds/assembly-inch.3mf');
  const dsBytes = asset('formats/three-mf-3ds/scene.3ds');
  const fetchFn = makeFetch({ 'models/part.3mf': zipBytes, 'models/scene.3ds': dsBytes });
  const m3 = await loader.load('models/part.3mf', { fetch: fetchFn });
  assert.equal(m3.format, '3mf');
  assert.ok(!fetchFn.requested.includes('models/models/part.3mf'), '3MF 不应重复拼接目录');
  assert.ok(fetchFn.requested.includes('models/part.3mf'));
  const m3d = await loader.load('models/scene.3ds', { fetch: fetchFn });
  assert.equal(m3d.format, '3ds');
  assert.ok(!fetchFn.requested.includes('models/models/scene.3ds'), '3DS 不应重复拼接目录');
  assert.ok(fetchFn.requested.includes('models/scene.3ds'));
}

// DAE / USD / USDZ / STEP / IGES / STL / PLY 通过 resources 或 fetch 加载
{
  const fetchFn = makeFetch({ 'https://models.test/t.dae': assetText('formats/dae/triangle_no_up.dae') });
  const dae = await loader.load('https://models.test/t.dae', { fetch: fetchFn });
  assert.equal(dae.format, 'dae');
  assert.ok(dae.meshes.length > 0);

  const resources = {
    'https://models.test/scene.usda': assetText('formats/usd/scene.usda'),
    'https://models.test/scene.usdz': asset('formats/usd/scene.usdz'),
    'https://models.test/cube.step': smallStep,
    'https://models.test/cube.igs': smallIges,
    'https://models.test/tri.stl': smallStl,
    'https://models.test/tri.ply': smallPly,
    'https://models.test/tri.obj': smallObj
  };
  for (const [url, expected] of [
    ['https://models.test/scene.usda', 'usd'],
    ['https://models.test/scene.usdz', 'usd'],
    ['https://models.test/cube.step', 'step'],
    ['https://models.test/cube.igs', 'iges'],
    ['https://models.test/tri.stl', 'stl'],
    ['https://models.test/tri.ply', 'ply'],
    ['https://models.test/tri.obj', 'obj']
  ]) {
    const model = await loadModel(url, { resources });
    assertModelContract(model, `load(${url})`);
    assert.equal(model.format, expected, `${url} format`);
  }
}

// 使用 format 显式指定无扩展名 URL，以及 name 覆盖
{
  const fetchFn = makeFetch({ 'https://models.test/download': smallStep });
  const model = await loadModel('https://models.test/download', { format: 'stp', name: 'custom-name', fetch: fetchFn });
  assert.equal(model.format, 'step');
  assert.equal(model.name, 'custom-name');
}

// USD time 选项透传
{
  const timeModel = parseModel(assetText('formats/usd/scene.usda'), { format: 'usd', time: 10 });
  assertModelContract(timeModel, 'USD time option');
  assert.equal(timeModel.format, 'usd');
}

// STEP limits 选项经统一入口透传
{
  assert.throws(() => parseModel(smallStep, { format: 'step', limits: { maxTriangles: 4 } }), /三角形数量超过上限/);
  const limitedOk = parseModel(smallStep, { format: 'step', limits: { maxTriangles: 100 } });
  assert.equal(countTriangles(limitedOk), 12);
}

// AbortSignal 预中止（经统一入口）
{
  const ac = new AbortController(); ac.abort();
  await assert.rejects(loadModel('https://models.test/tri.obj', { fetch: makeFetch({}), signal: ac.signal }), e => e.name === 'AbortError');
  assert.throws(() => parseModel(smallObj, { signal: ac.signal }), e => e.name === 'AbortError');
  // 加载进行中取消：fetch 遵循 signal，统一入口应原样抛出 AbortError
  const live = new AbortController();
  const pending = loadModel('https://models.test/slow.obj', {
    signal: live.signal,
    fetch: async (_url, init) => await new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    })
  });
  setTimeout(() => live.abort(), 5);
  await assert.rejects(pending, e => e.name === 'AbortError');
}

// load() 未知格式 URL 的内容识别
{
  const fetchFn = makeFetch({ 'https://models.test/blob': smallObj });
  const model = await loader.load('https://models.test/blob', { fetch: fetchFn });
  assert.equal(model.format, 'obj');
  assert.equal(fetchFn.requested.filter(u => u === 'https://models.test/blob').length, 1, '无扩展名 URL 主文件不应重复下载');
}

// 自动识别与端到端解析：二进制 PLY、空二进制 STL、最小 glTF。
{
  const header = new TextEncoder().encode('ply\nformat binary_little_endian 1.0\nelement vertex 1\nproperty float x\nproperty float y\nproperty float z\nend_header\n');
  const buffer = new Uint8Array(header.length + 12);
  buffer.set(header, 0);
  const view = new DataView(buffer.buffer);
  view.setFloat32(header.length, 1.5, true);
  view.setFloat32(header.length + 4, 2.5, true);
  view.setFloat32(header.length + 8, 3.5, true);
  const plyModel = parseModel(buffer);
  assert.equal(plyModel.format, 'ply');
  assert.deepEqual(Array.from(plyModel.meshes[0].vertices.slice(0, 3)), [1.5, 2.5, 3.5]);

  const emptyStlModel = parseModel(new Uint8Array(84));
  assert.equal(emptyStlModel.format, 'stl');
  assert.equal(emptyStlModel.meshes.length, 0);

  const minimalGltfModel = parseModel('{"asset":{"version":"2.0"}}');
  assert.equal(minimalGltfModel.format, 'gltf');
  assert.equal(minimalGltfModel.meshes.length, 0);
}

// 源名称 "__proto__" 的 MTL/OBJ 材质必须作为 own property 保留。
{
  const materials = new MTLLoader().parse('newmtl __proto__\nKd 1 0 0\n');
  assert.ok(Object.prototype.hasOwnProperty.call(materials, '__proto__'));
  assert.deepEqual(Object.keys(materials), ['__proto__']);
  assert.equal(materials['__proto__'].name, '__proto__');
  assert.equal(Object.getPrototypeOf(materials), Object.prototype);
  const model = parseModel('mtllib a.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n', {
    format: 'obj',
    resources: { 'a.mtl': 'newmtl __proto__\nKd 1 0 0\n' }
  });
  assert.ok(Object.prototype.hasOwnProperty.call(model.materials, '__proto__'));
  assert.equal(model.materials['__proto__'].name, '__proto__');
}

console.log('MODEL LOADER REGRESSION TESTS PASSED');
