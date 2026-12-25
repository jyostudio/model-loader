/**
 * 性能与实现优化回归：
 * 1. 动画 keyframes/nodeKeyframes/属性轨道关键帧惰性烘焙；
 * 2. load() 在兼容环境使用 createImageBitmap 异步解码，Node/不兼容 Worker 回退同步 JS；
 * 3. TypedArray 零拷贝视图（accessor 动画数据、面索引共享缓冲、ImageData 像素视图、FBX 非零偏移输入）。
 * 运行：node test/optimizations-regression.mjs
 */
import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AnimationSampler,
  DAELoader,
  FBXLoader,
  GLTFLoader,
  ThreeDSLoader
} from '../dist/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureBytes = async (...parts) => new Uint8Array(await readFile(path.join(here, '..', ...parts)));
const fixtureText = async (...parts) => readFile(path.join(here, '..', ...parts), 'utf8');

function isLazyProperty(object, key) {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  return !!descriptor && typeof descriptor.get === 'function';
}

function dataUri(bytes, mime = 'application/octet-stream') {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return `data:${mime};base64,${Buffer.from(view.buffer, view.byteOffset, view.byteLength).toString('base64')}`;
}

async function expectReject(promise, pattern, label) {
  let error;
  try {
    await promise;
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof Error, `${label}: expected rejection`);
  if (pattern) assert.match(error.message, pattern, `${label}: unexpected message: ${error.message}`);
  return error;
}

function makeMorphAnimationGltf() {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const delta = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const times = new Float32Array([0, 0.5, 1]);
  const weights = new Float32Array([0, 0.5, 1]);
  const combined = new Float32Array(positions.length + delta.length + times.length + weights.length);
  combined.set(positions, 0);
  combined.set(delta, positions.length);
  combined.set(times, positions.length + delta.length);
  combined.set(weights, positions.length + delta.length + times.length);
  const bin = new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength);
  return JSON.stringify({
    asset: { version: '2.0' },
    buffers: [{ byteLength: bin.byteLength, uri: dataUri(bin) }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 36 },
      { buffer: 0, byteOffset: 72, byteLength: 12 },
      { buffer: 0, byteOffset: 84, byteLength: 12 }
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' },
      { bufferView: 1, componentType: 5126, count: 3, type: 'VEC3' },
      { bufferView: 2, componentType: 5126, count: 3, type: 'SCALAR' },
      { bufferView: 3, componentType: 5126, count: 3, type: 'SCALAR' }
    ],
    meshes: [{
      name: 'Morph',
      weights: [0],
      primitives: [{ attributes: { POSITION: 0 }, targets: [{ POSITION: 1 }], mode: 4 }]
    }],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }],
    scene: 0,
    animations: [{
      name: 'MorphAnim',
      samplers: [{ input: 2, output: 3, interpolation: 'LINEAR' }],
      channels: [{ sampler: 0, target: { node: 0, path: 'weights' } }]
    }]
  });
}

function makeTextureOnlyDoc(imageUris) {
  return JSON.stringify({
    asset: { version: '2.0' },
    images: imageUris.map((uri, index) => ({ name: `Image${index}`, uri })),
    textures: imageUris.map((_, index) => ({ source: index })),
    materials: imageUris.map((_, index) => ({
      name: `Material${index}`,
      pbrMetallicRoughness: { baseColorTexture: { index } }
    }))
  });
}

function makeOversizedPngHeader(width, height) {
  const header = new Uint8Array(45);
  header.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const dv = new DataView(header.buffer);
  dv.setUint32(8, 13, false);
  header.set([0x49, 0x48, 0x44, 0x52], 12); // IHDR
  dv.setUint32(16, width, false);
  dv.setUint32(20, height, false);
  header[24] = 8; // bit depth
  header[25] = 6; // RGBA
  header[26] = 0;
  header[27] = 0;
  header[28] = 0;
  header.set([0x49, 0x45, 0x4e, 0x44], 37); // IEND（长度 0）
  return header;
}

// ===========================================================================
// 1. 动画关键帧惰性烘焙
// ===========================================================================
{
  // glTF：精确轨道存在时，AnimationSampler 不应触发旧式 keyframes 烘焙。
  const input = await fixtureBytes('test-assets/gltf/skinned_animated.glb');
  const model = new GLTFLoader().parse(input);
  const clip = model.animationClips.Spin;
  assert.ok(isLazyProperty(clip, 'keyframes'), 'glTF clip.keyframes should be lazy after parse');
  assert.ok(Object.keys(clip).includes('keyframes'), 'lazy keyframes remains an enumerable own property');
  const boneCount = model.skinningData.skeletonHierarchy.length;
  const sampler = new AnimationSampler(clip, boneCount);
  const sampledBefore = [...sampler.sample(0.5, false).values()].map(matrix => Array.from(matrix.values));
  assert.ok(isLazyProperty(clip, 'keyframes'), 'AnimationSampler with exact boneTracks must not materialize legacy keyframes');
  const materialized = clip.keyframes;
  assert.equal(materialized.length, 3);
  assert.ok(!isLazyProperty(clip, 'keyframes'), 'first read replaces accessor with plain data property');
  assert.ok(materialized.every(key => key.transform instanceof Float32Array && key.transform.length === 16));
  const sampledAfter = [...sampler.sample(0.5, false).values()].map(matrix => Array.from(matrix.values));
  assert.deepEqual(sampledAfter, sampledBefore, 'exact sampling is unchanged by lazy materialization');
}

{
  // glTF nodeKeyframes 与 KHR_animation_pointer propertyTracks.keyframes 均为惰性。
  const pointerModel = new GLTFLoader().parse(await fixtureBytes('test-assets/gltf/animation_pointer.glb'));
  const clip = pointerModel.animationClips.PointerAnim;
  assert.ok(isLazyProperty(clip, 'keyframes'), 'pointer clip.keyframes lazy');
  assert.ok(isLazyProperty(clip, 'nodeKeyframes'), 'pointer clip.nodeKeyframes lazy');
  assert.ok(clip.propertyTracks.length > 0);
  assert.ok(clip.propertyTracks.every(track => isLazyProperty(track, 'keyframes')), 'property track keyframes lazy');
  assert.ok('nodeKeyframes' in clip, 'lazy nodeKeyframes remains visible to property lookup');
  const nodeKeyframes = clip.nodeKeyframes;
  assert.equal(nodeKeyframes.length, 2);
  assert.ok(!isLazyProperty(clip, 'nodeKeyframes'));
  assert.ok(isLazyProperty(clip, 'keyframes'), 'reading nodeKeyframes does not resolve sibling keyframes accessor');
  assert.deepEqual(clip.keyframes, [], 'keyframes materialized with same empty array semantics');
  const propertyTrack = clip.propertyTracks[0];
  const propertyKeys = propertyTrack.keyframes;
  assert.ok(propertyKeys.length > 0);
  assert.ok(!isLazyProperty(propertyTrack, 'keyframes'));
}

{
  // glTF weights：morphWeightTracks[].keyframes 惰性，但 channelData 精确语义可直接采样。
  const morphModel = new GLTFLoader().parse(makeMorphAnimationGltf(), { generateNormals: false });
  const clip = morphModel.animationClips.MorphAnim;
  assert.ok(isLazyProperty(clip, 'keyframes'));
  assert.equal('nodeKeyframes' in clip, false, 'weights-only clip omits nodeKeyframes');
  const track = clip.morphWeightTracks[0];
  assert.ok(isLazyProperty(track, 'keyframes'), 'morphWeightTracks.keyframes lazy');
  assert.ok(track.channelData);
  const morphSampler = new AnimationSampler(clip, 0);
  assert.ok(Math.abs(morphSampler.sampleMorphWeight(track, 0.25, false) - 0.25) < 1e-6);
  assert.ok(isLazyProperty(track, 'keyframes'), 'sampleMorphWeight via channelData must not materialize legacy keyframes');
  assert.deepEqual(track.keyframes.map(item => [item.time, item.weight]), [[0, 0], [0.5, 0.5], [1, 1]]);
}

{
  // DAE：nodeKeyframes / propertyTracks / morphWeightTracks 惰性；精确 boneTracks 采样不触发烘焙。
  const advanced = new DAELoader().parse(await fixtureText('test-assets/formats/dae/advanced_animation.dae'));
  const advancedClip = advanced.animationClips.MainClip;
  assert.ok(isLazyProperty(advancedClip, 'keyframes'));
  assert.ok(isLazyProperty(advancedClip, 'nodeKeyframes'));
  assert.ok(advancedClip.propertyTracks.every(track => isLazyProperty(track, 'keyframes')));
  assert.equal(advancedClip.nodeKeyframes.length, 6);
  assert.equal(advancedClip.propertyTracks[0].keyframes.length > 0, true);
  assert.deepEqual(advancedClip.keyframes, []);

  const morph = new DAELoader().parse(await fixtureText('test-assets/formats/dae/morph_triangle.dae'));
  const morphClip = morph.animationClips.MorphSweep;
  const morphTrack = morphClip.morphWeightTracks[0];
  assert.ok(isLazyProperty(morphTrack, 'keyframes'), 'DAE morph track keyframes lazy');
  const morphExactSampler = new AnimationSampler(morphClip, 0);
  const weight = morphExactSampler.sampleMorphWeight(morphTrack, 0.5, false);
  assert.ok(Number.isFinite(weight));
  assert.ok(isLazyProperty(morphTrack, 'keyframes'), 'DAE channelData morph sampling avoids legacy bake');
  assert.ok(morphTrack.keyframes.length > 0);

  const skinned = new DAELoader().parse(await fixtureText('test-assets/formats/dae/skinned_animated_triangle.dae'));
  const skinnedClip = skinned.animationClips.Swing;
  assert.ok(isLazyProperty(skinnedClip, 'keyframes'), 'DAE bone keyframes lazy');
  const skinnedSampler = new AnimationSampler(skinnedClip, skinned.skinningData.skeletonHierarchy.length);
  skinnedSampler.sample(0.5, false);
  assert.ok(isLazyProperty(skinnedClip, 'keyframes'), 'DAE exact boneTracks avoid legacy keyframes bake');
  assert.ok(skinnedClip.keyframes.length > 0);
}

{
  // 3DS：nodeKeyframes / propertyTracks.keyframes / metadata 计数均惰性，且坐标后处理不提前触发。
  const model = new ThreeDSLoader().parse(await fixtureBytes('test-assets/formats/three-mf-3ds/lights-cameras-kf.3ds'));
  const clip = model.animationClips.KF;
  assert.ok(isLazyProperty(clip, 'nodeKeyframes'), '3DS nodeKeyframes lazy');
  const channelTrack = clip.propertyTracks.find(track => track.channelData);
  assert.ok(channelTrack, 'fixture should include a channel-backed property track');
  assert.ok(isLazyProperty(channelTrack, 'keyframes'), '3DS property track keyframes lazy');
  const metadataAnimation = model.metadata.keyframer.animation;
  assert.ok(isLazyProperty(metadataAnimation, 'nodeKeyframeCount'), '3DS metadata nodeKeyframeCount lazy');
  const keys = clip.nodeKeyframes;
  assert.ok(keys.length > 0);
  assert.ok(!isLazyProperty(clip, 'nodeKeyframes'));
  assert.equal(metadataAnimation.nodeKeyframeCount, keys.length);
  assert.equal(channelTrack.keyframes.length, channelTrack.channelData.times.length);

  const morphModel = new ThreeDSLoader().parse(await fixtureBytes('test-assets/formats/three-mf-3ds/morph.3ds'));
  const morphClip = morphModel.animationClips.KF;
  assert.ok(morphClip.morphWeightTracks.length > 0);
  for (const track of [...morphClip.morphWeightTracks, ...morphClip.propertyTracks.filter(t => t.channelData)]) {
    assert.ok(isLazyProperty(track, 'keyframes'), '3DS morph/property keyframes lazy');
  }
  assert.ok(morphClip.morphWeightTracks[0].keyframes.length > 0);
}

// ===========================================================================
// 2. createImageBitmap 异步路径与环境回退
// ===========================================================================
const texturedGlb = await fixtureBytes('test-assets/gltf/textured.glb');
const imageExpected = JSON.parse(await fixtureText('test-assets/gltf/image_expected.json'));

function createFakeBitmapEnvironment(options = {}) {
  const previousCreate = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
  const previousCanvas = Object.getOwnPropertyDescriptor(globalThis, 'OffscreenCanvas');
  const calls = [];
  const closed = [];
  const contexts = [];
  const imageDatas = [];
  const mapping = {
    'image/png:115': imageExpected['tex_rgba.png'],
    'image/jpeg:679': imageExpected['tex_rgb.jpg'],
    'image/webp:84': imageExpected['tex_lossy.webp']
  };
  class FakeOffscreenCanvas {
    constructor(width, height) {
      this.width = width;
      this.height = height;
      this._bitmap = null;
    }
    getContext(kind, contextOptions) {
      contexts.push({ kind, options: contextOptions });
      if (kind !== '2d') return null;
      return {
        drawImage: bitmap => { this._bitmap = bitmap; },
        getImageData: (x, y, width, height) => {
          const data = new Uint8ClampedArray(this._bitmap._rgba);
          imageDatas.push({ mime: this._bitmap._mime, data });
          return { data, width, height };
        }
      };
    }
  }
  const fakeCreateImageBitmap = async (blob, bitmapOptions) => {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    calls.push({ type: blob.type, length: bytes.byteLength, options: bitmapOptions });
    if (options.failMime && blob.type === options.failMime) {
      throw new Error(`fake createImageBitmap rejected ${blob.type}`);
    }
    const expected = mapping[`${blob.type}:${bytes.byteLength}`];
    if (!expected) throw new Error(`fake createImageBitmap unsupported ${blob.type}:${bytes.byteLength}`);
    return {
      width: expected.width,
      height: expected.height,
      _mime: blob.type,
      _rgba: expected.rgba,
      close() { closed.push(blob.type); }
    };
  };
  if (options.omitCreate) delete globalThis.createImageBitmap;
  else globalThis.createImageBitmap = fakeCreateImageBitmap;
  if (options.omitCanvas) delete globalThis.OffscreenCanvas;
  else globalThis.OffscreenCanvas = FakeOffscreenCanvas;
  return {
    calls,
    closed,
    contexts,
    imageDatas,
    restore() {
      if (previousCreate) Object.defineProperty(globalThis, 'createImageBitmap', previousCreate);
      else delete globalThis.createImageBitmap;
      if (previousCanvas) Object.defineProperty(globalThis, 'OffscreenCanvas', previousCanvas);
      else delete globalThis.OffscreenCanvas;
    }
  };
}

function assertTexturedModel(model, label) {
  const pngMap = model.materials.MatPng.diffuseMap;
  const jpgMap = model.materials.MatJpg.diffuseMap;
  const webpMap = model.materials.MatWebp.diffuseMap;
  const ktxMap = model.materials.MatKtx.diffuseMap;
  assert.equal(pngMap.decodedImage, pngMap.imageData, `${label}: imageData alias`);
  assert.equal(pngMap.decodedImage.width, 8);
  assert.equal(pngMap.decodedImage.height, 8);
  assert.deepEqual(Array.from(pngMap.decodedImage.data), imageExpected['tex_rgba.png'].rgba, `${label}: PNG pixels`);
  assert.equal(pngMap.decodedImage.hasAlpha, true);
  assert.equal(pngMap.decodedImage.pngBitDepth, 8);
  assert.equal(pngMap.decodedImage.pngColorType, 6);
  assert.equal(pngMap.decodedImage.pngInterlaced, false);
  assert.equal(jpgMap.decodedImage.width, 16);
  assert.equal(jpgMap.decodedImage.hasAlpha, false);
  assert.equal(webpMap.decodedImage.width, 16);
  assert.equal(webpMap.decodedImage.webpLossless, false);
  assert.deepEqual(Array.from(webpMap.decodedImage.data), imageExpected['tex_lossy.webp'].rgba, `${label}: WebP pixels`);
  assert.equal(ktxMap.decodedImage.width, 512);
  assert.equal(ktxMap.decodedImage.transcodedFrom, 'ETC1S');
  assert.deepEqual(Array.from(ktxMap.decodedImage.data.slice(0, 4)), [220, 0, 0, 255], `${label}: KTX2 pixels`);
  assert.equal(model.metadata.images.decodedCount, 4, `${label}: decodedCount`);
  assert.equal(model.metadata.images.decodedPixels, 8 * 8 + 16 * 16 + 16 * 16 + 512 * 512, `${label}: decodedPixels`);
  assert.equal(model.metadata.counts.decodedImages, 4, `${label}: counts.decodedImages`);
  assert.equal(model.metadata.imageDecodeErrors.length, 0, `${label}: imageDecodeErrors`);
}

{
  const env = createFakeBitmapEnvironment();
  try {
    const model = await new GLTFLoader().load('https://fixture.test/textured.glb', {
      resources: { 'https://fixture.test/textured.glb': texturedGlb }
    });
    assertTexturedModel(model, 'native image bitmap');
    assert.equal(env.calls.length, 3, 'PNG/JPEG/WebP use native path; KTX2 stays on JS decoder');
    assert.deepEqual(env.calls.map(call => call.type).sort(), ['image/jpeg', 'image/png', 'image/webp']);
    assert.equal(env.closed.length, 3, 'all ImageBitmaps are closed');
    assert.ok(env.contexts.length >= 3);
    assert.equal(env.contexts[0].kind, '2d');
    assert.equal(env.contexts[0].options.willReadFrequently, true);
    for (const call of env.calls) {
      assert.deepEqual(call.options, {
        imageOrientation: 'none',
        premultiplyAlpha: 'none',
        colorSpaceConversion: 'none'
      });
    }
    const pngData = env.imageDatas.find(entry => entry.mime === 'image/png');
    assert.ok(pngData, 'fake getImageData output recorded');
    const pngDecoded = model.materials.MatPng.diffuseMap.decodedImage;
    assert.ok(pngDecoded.data instanceof Uint8Array);
    assert.equal(pngDecoded.data.buffer, pngData.data.buffer, 'decodedImage.data reuses ImageData buffer (zero-copy view)');
  } finally {
    env.restore();
  }
}

{
  // 原生路径失败的单张图像回退到 JS 解码，结果保持不变。
  const env = createFakeBitmapEnvironment({ failMime: 'image/png' });
  try {
    const model = await new GLTFLoader().load('https://fixture.test/textured.glb', {
      resources: { 'https://fixture.test/textured.glb': texturedGlb }
    });
    assertTexturedModel(model, 'native failure fallback');
    assert.equal(env.calls.length, 3);
    assert.equal(env.closed.length, 2, 'bitmaps created for JPEG/WebP are closed');
    // PNG 回退同步解码得到精确像素。
    assert.deepEqual(Array.from(model.materials.MatPng.diffuseMap.decodedImage.data), imageExpected['tex_rgba.png'].rgba);
  } finally {
    env.restore();
  }
}

{
  // decodeImages=false 时不得触发原生解码调用。
  const env = createFakeBitmapEnvironment();
  try {
    const model = await new GLTFLoader().load('https://fixture.test/textured.glb', {
      resources: { 'https://fixture.test/textured.glb': texturedGlb },
      decodeImages: false
    });
    assert.equal(env.calls.length, 0, 'decodeImages=false skips native decode');
    assert.equal(model.materials.MatPng.diffuseMap.decodedImage, undefined);
    assert.equal(model.materials.MatKtx.diffuseMap.decodedImage, undefined);
    assert.ok(model.materials.MatKtx.diffuseMap.ktx2, 'KTX2 metadata still parsed');
    assert.equal(model.metadata.images.decodedCount, 0);
    assert.equal(model.metadata.images.decodedPixels, 0);
  } finally {
    env.restore();
  }
}

for (const [label, options] of [
  ['missing OffscreenCanvas', { omitCanvas: true }],
  ['missing createImageBitmap', { omitCreate: true }]
]) {
  const env = createFakeBitmapEnvironment(options);
  try {
    const model = await new GLTFLoader().load('https://fixture.test/textured.glb', {
      resources: { 'https://fixture.test/textured.glb': texturedGlb }
    });
    assertTexturedModel(model, label);
    assert.equal(env.calls.length, 0, `${label}: JS fallback without native calls`);
  } finally {
    env.restore();
  }
}

{
  // 同步 parse() 不走异步路径，即使环境提供原生能力。
  const env = createFakeBitmapEnvironment();
  try {
    const model = new GLTFLoader().parse(texturedGlb);
    assertTexturedModel(model, 'sync parse with native env present');
    assert.equal(env.calls.length, 0, 'parse() always uses synchronous JS decoder');
  } finally {
    env.restore();
  }
}

{
  // 像素预算在 createImageBitmap 之前按文件头拦截，超限图像不会分配原生位图。
  const env = createFakeBitmapEnvironment();
  try {
    const oversized = makeTextureOnlyDoc([dataUri(makeOversizedPngHeader(2000, 2000), 'image/png')]);
    await expectReject(new GLTFLoader().load('https://fixture.test/budget.gltf', {
      resources: { 'https://fixture.test/budget.gltf': oversized },
      maxDecodedImagePixels: 1000
    }), /超过上限|maxDecodedImagePixels/, 'oversized native image preflight');
    assert.equal(env.calls.length, 0, 'oversized image must be rejected before createImageBitmap');

    const pngBytes = await fixtureBytes('test-assets/gltf/tex_rgba.png');
    const totalBudgetDoc = makeTextureOnlyDoc([dataUri(pngBytes, 'image/png'), dataUri(pngBytes, 'image/png')]);
    await expectReject(new GLTFLoader().load('https://fixture.test/total-budget.gltf', {
      resources: { 'https://fixture.test/total-budget.gltf': totalBudgetDoc },
      maxTotalDecodedImagePixels: 100
    }), /超过上限|maxTotalDecodedImagePixels/, 'cumulative native pixel budget');
    assert.equal(env.calls.length, 1, 'only the first 8x8 image may start before total budget is exceeded');
  } finally {
    env.restore();
  }
}

{
  // 文件头损坏的图像不进入 createImageBitmap，回退同步解码并保持错误记录/strict 策略。
  const env = createFakeBitmapEnvironment();
  try {
    const corruptDoc = makeTextureOnlyDoc([dataUri(new Uint8Array([1, 2, 3, 4]), 'image/png')]);
    const tolerant = await new GLTFLoader().load('https://fixture.test/corrupt.gltf', {
      resources: { 'https://fixture.test/corrupt.gltf': corruptDoc }
    });
    assert.equal(env.calls.length, 0, 'corrupt header must not reach createImageBitmap');
    assert.equal(tolerant.materials.Material0.diffuseMap.decodedImage, undefined);
    assert.match(tolerant.materials.Material0.diffuseMap.decodeError || '', /PNG|数据过短|解码失败/);
    assert.equal(tolerant.metadata.imageDecodeErrors.length, 1);
    await expectReject(new GLTFLoader().load('https://fixture.test/corrupt.gltf', {
      resources: { 'https://fixture.test/corrupt.gltf': corruptDoc },
      strictImageDecode: true
    }), /image\[0\].*(解码失败|strictImageDecode)/, 'strict async fallback error');
    assert.equal(env.calls.length, 0);
  } finally {
    env.restore();
  }
}

// ===========================================================================
// 3. TypedArray 零拷贝
// ===========================================================================
{
  // glTF：FLOAT accessor 的动画数据直接复用输入 GLB buffer；面索引写入共享底层缓冲区。
  const inputBytes = new Uint8Array(await fixtureBytes('test-assets/gltf/skinned_animated.glb'));
  const model = new GLTFLoader().parse(inputBytes);
  const rotation = model.animationClips.Spin.boneTracks[0].rotation;
  assert.ok(rotation.times instanceof Float32Array && rotation.values instanceof Float32Array);
  assert.equal(rotation.times.buffer, inputBytes.buffer, 'animation times reuses input accessor buffer view');
  assert.equal(rotation.values.buffer, inputBytes.buffer, 'animation values reuses input accessor buffer view');
  const mesh = model.meshes[0];
  assert.ok(mesh.faces.length >= 2);
  const first = mesh.faces[0];
  const second = mesh.faces[1];
  assert.equal(first.vertexIndices.buffer, second.vertexIndices.buffer, 'all triangle faces share one index backing store');
  assert.notEqual(first.vertexIndices, second.vertexIndices, 'each face keeps its own view');
  assert.notEqual(first.vertexIndices.byteOffset, second.vertexIndices.byteOffset, 'face index ranges are disjoint');
  const secondBefore = Array.from(second.vertexIndices);
  first.vertexIndices[0] = 0xffff;
  assert.deepEqual(Array.from(second.vertexIndices), secondBefore, 'mutating one face view cannot change neighboring faces');
  const otherShared = new GLTFLoader().parse(new Uint8Array(await fixtureBytes('test-assets/gltf/skinned_animated.glb')));
  const sharedFace = otherShared.meshes[0].faces[0];
  if (sharedFace.textureIndices === sharedFace.vertexIndices) {
    // 同一面的 vertex/texture 索引可以共享同一视图；其余属性字段按同一规则处理。
    assert.equal(sharedFace.normalIndices, sharedFace.vertexIndices);
  }
}

{
  // FBX：非零 byteOffset 的二进制输入视图可直接解析（不再复制整份文件到 0 偏移 buffer）。
  const raw = await fixtureBytes('test-assets/box高版本.fbx');
  const prefix = 8;
  const wrapper = new Uint8Array(prefix + raw.byteLength);
  wrapper.set(raw, prefix);
  const view = wrapper.subarray(prefix);
  assert.equal(view.byteOffset, prefix);
  const directModel = new FBXLoader().parse(raw);
  const viewModel = new FBXLoader().parse(view);
  assert.equal(viewModel.meshes.length, directModel.meshes.length);
  assert.deepEqual(viewModel.meshes.map(mesh => mesh.name), directModel.meshes.map(mesh => mesh.name));
  assert.deepEqual(Array.from(viewModel.meshes[0].vertices), Array.from(directModel.meshes[0].vertices));
  assert.equal(viewModel.meshes[0].faces.length, directModel.meshes[0].faces.length);

  // ASCII 分支同样应尊重输入视图的偏移。
  const asciiRaw = await fixtureBytes('test-assets/cube_ascii.fbx');
  const asciiWrapper = new Uint8Array(4 + asciiRaw.byteLength);
  asciiWrapper.set(asciiRaw, 4);
  const asciiView = asciiWrapper.subarray(4);
  const asciiDirect = new FBXLoader().parse(asciiRaw);
  const asciiFromView = new FBXLoader().parse(asciiView);
  assert.equal(asciiFromView.meshes.length, asciiDirect.meshes.length);
  assert.deepEqual(Array.from(asciiFromView.meshes[0].vertices), Array.from(asciiDirect.meshes[0].vertices));
}

console.log('ALL OPTIMIZATION REGRESSION TESTS PASSED');
