/**
 * 生成 glTF 新特性回归夹具（GLB 2.0）。依赖同目录下由 PIL 生成的真实图像夹具：
 * tex_rgba.png / tex_rgb.jpg / tex_lossy.webp / tex_basis_etc1s.ktx2。
 *
 * 运行：node test-assets/gltf/generate-fixtures.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));

function align4(n) { return (n + 3) & ~3; }

class BinWriter {
  constructor() { this.chunks = []; this.length = 0; }
  addView(bytes, extra = {}) {
    const raw = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const pad = align4(this.length) - this.length;
    if (pad > 0) { this.chunks.push(new Uint8Array(pad)); this.length += pad; }
    const byteOffset = this.length;
    const copy = raw.slice();
    this.chunks.push(copy);
    this.length += copy.length;
    return { buffer: 0, byteOffset, byteLength: copy.length, ...extra };
  }
  bytes() {
    const out = new Uint8Array(align4(this.length));
    let o = 0;
    for (const c of this.chunks) { out.set(c, o); o += c.length; }
    return out;
  }
}

function accessor(componentType, count, type, bufferView, extra = {}) {
  return { componentType, count, type, bufferView, ...extra };
}

function buildGlb(doc, bin) {
  const json = new TextEncoder().encode(JSON.stringify(doc));
  const jsonChunk = new Uint8Array(align4(json.length));
  jsonChunk.fill(0x20);
  jsonChunk.set(json);
  const binChunk = new Uint8Array(align4(bin.length));
  binChunk.set(bin);
  const total = 12 + 8 + jsonChunk.length + 8 + binChunk.length;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  out.set([0x67, 0x6c, 0x54, 0x46]);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, total, true);
  dv.setUint32(12, jsonChunk.length, true);
  dv.setUint32(16, 0x4e4f534a, true);
  out.set(jsonChunk, 20);
  const binStart = 20 + jsonChunk.length;
  dv.setUint32(binStart, binChunk.length, true);
  dv.setUint32(binStart + 4, 0x004e4942, true);
  out.set(binChunk, binStart + 8);
  return out;
}

function writeDoc(name, doc, bin) {
  const bytes = buildGlb(doc, bin);
  fs.writeFileSync(path.join(dir, name), bytes);
  console.log('generated', name, bytes.length, 'bytes');
}

const TRI_POS = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);

// ---------------------------------------------------------------------------
// instancing.glb
// ---------------------------------------------------------------------------
{
  const w = new BinWriter();
  const pos = w.addView(TRI_POS, { target: 34962 });
  const trans = w.addView(new Float32Array([0, 0, 0, 5, 0, 0]), { target: 34962 });
  const rot = w.addView(new Float32Array([0, 0, 0, 1, 0, 0, 0.70710678, 0.70710678]), { target: 34962 });
  const scale = w.addView(new Float32Array([1, 1, 1, 2, 2, 2]), { target: 34962 });
  const doc = {
    asset: { version: '2.0', generator: 'gltf-fixtures generate-fixtures.mjs' },
    extensionsUsed: ['EXT_mesh_gpu_instancing'],
    extensionsRequired: ['EXT_mesh_gpu_instancing'],
    buffers: [{ byteLength: w.bytes().length }],
    bufferViews: [pos, trans, rot, scale],
    accessors: [
      accessor(5126, 3, 'VEC3', 0, { min: [0, 0, 0], max: [1, 1, 0] }),
      accessor(5126, 2, 'VEC3', 1),
      accessor(5126, 2, 'VEC4', 2),
      accessor(5126, 2, 'VEC3', 3)
    ],
    meshes: [{ name: 'InstancedTri', primitives: [{ attributes: { POSITION: 0 } }] }],
    nodes: [{
      name: 'InstancedHost',
      mesh: 0,
      translation: [10, 0, 0],
      extensions: {
        EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 1, ROTATION: 2, SCALE: 3 } }
      }
    }],
    scenes: [{ name: 'Scene', nodes: [0] }],
    scene: 0
  };
  writeDoc('instancing.glb', doc, w.bytes());
}

// ---------------------------------------------------------------------------
// animation_pointer.glb (含 KHR_animation_pointer / KHR_lights_punctual /
// KHR_texture_transform / KHR_xmp_json_ld)
// ---------------------------------------------------------------------------
{
  const w = new BinWriter();
  const pos = w.addView(TRI_POS, { target: 34962 });
  const png = fs.readFileSync(path.join(dir, 'tex_rgba.png'));
  const imageView = w.addView(png);
  const times = w.addView(new Float32Array([0, 1]));
  const outTranslation = w.addView(new Float32Array([0, 0, 0, 1, 2, 3]));
  const outBaseColor = w.addView(new Float32Array([1, 0, 0, 1, 0, 1, 0, 1]));
  const outYfov = w.addView(new Float32Array([0.7, 1.0]));
  const outIntensity = w.addView(new Float32Array([1, 4]));
  const outOffset = w.addView(new Float32Array([0, 0, 0.5, 0.25]));
  const outExtras = w.addView(new Float32Array([0, 0, 0, 0, 0, 1]));
  const buf = w.bytes();
  const pointer = (p) => ({ path: 'pointer', extensions: { KHR_animation_pointer: { pointer: p } } });
  const viewCount = 10;
  const doc = {
    asset: {
      version: '2.0',
      generator: 'gltf-fixtures generate-fixtures.mjs',
      extensions: { KHR_xmp_json_ld: { packet: 0 } }
    },
    extensionsUsed: ['KHR_animation_pointer', 'KHR_lights_punctual', 'KHR_texture_transform', 'KHR_xmp_json_ld'],
    extensionsRequired: ['KHR_animation_pointer'],
    extensions: {
      KHR_lights_punctual: {
        lights: [{ name: 'MainLight', type: 'point', color: [1, 1, 1], intensity: 1, range: 10 }]
      },
      KHR_xmp_json_ld: {
        packets: [
          { '@context': { dc: 'http://purl.org/dc/elements/1.1/' }, '@id': '', 'dc:title': 'Asset packet' },
          { '@context': { ex: 'https://example.test/ns/' }, '@id': '', 'ex:node': 'root' },
          { '@context': { ex: 'https://example.test/ns/' }, '@id': '', 'ex:material': 'red-to-green' },
          { '@context': { ex: 'https://example.test/ns/' }, '@id': '', 'ex:mesh': 'tri' },
          { '@context': { ex: 'https://example.test/ns/' }, '@id': '', 'ex:image': 'rgba' },
          { '@context': { ex: 'https://example.test/ns/' }, '@id': '', 'ex:anim': 'pointer' },
          { '@context': { ex: 'https://example.test/ns/' }, '@id': '', 'ex:scene': 'scene0' }
        ]
      }
    },
    buffers: [{ byteLength: buf.length }],
    bufferViews: [
      pos,
      imageView,
      times,
      outTranslation,
      outBaseColor,
      outYfov,
      outIntensity,
      outOffset,
      outExtras,
      // placeholder to keep indices easy: view 9 unused? (kept minimal)
    ].slice(0, 9),
    accessors: [
      accessor(5126, 3, 'VEC3', 0, { min: [0, 0, 0], max: [1, 1, 0] }),
      accessor(5126, 2, 'SCALAR', 2, { min: [0], max: [1] }),
      accessor(5126, 2, 'VEC3', 3),
      accessor(5126, 2, 'VEC4', 4),
      accessor(5126, 2, 'SCALAR', 5),
      accessor(5126, 2, 'SCALAR', 6),
      accessor(5126, 2, 'VEC2', 7),
      accessor(5126, 2, 'VEC3', 8)
    ],
    images: [{ name: 'rgba', bufferView: 1, mimeType: 'image/png', extensions: { KHR_xmp_json_ld: { packet: 4 } } }],
    textures: [{ source: 0, sampler: 0 }],
    samplers: [{ magFilter: 9729, minFilter: 9987 }],
    materials: [{
      name: 'PointerMat',
      pbrMetallicRoughness: {
        baseColorFactor: [1, 1, 1, 1],
        metallicFactor: 0.5,
        roughnessFactor: 0.5,
        baseColorTexture: {
          index: 0,
          extensions: { KHR_texture_transform: { offset: [0, 0], scale: [1, 1], rotation: 0 } }
        }
      },
      extensions: { KHR_materials_emissive_strength: { emissiveStrength: 1 } },
      extras: { note: 'material' }
    }],
    meshes: [{
      name: 'PointerTri',
      primitives: [{ attributes: { POSITION: 0 }, material: 0 }],
      extensions: { KHR_xmp_json_ld: { packet: 3 } }
    }],
    cameras: [{
      name: 'PointerCam',
      type: 'perspective',
      perspective: { aspectRatio: 1, yfov: 0.7, znear: 0.1, zfar: 100 }
    }],
    nodes: [{
      name: 'root',
      mesh: 0,
      camera: 0,
      translation: [0, 0, 0],
      rotation: [0, 0, 0, 1],
      scale: [1, 1, 1],
      extras: { 'a/b~c': [0, 0, 0], label: 'node-extra' },
      extensions: {
        KHR_lights_punctual: { light: 0 },
        KHR_xmp_json_ld: { packet: 1 }
      }
    }],
    scenes: [{ name: 'Scene', nodes: [0], extensions: { KHR_xmp_json_ld: { packet: 6 } } }],
    scene: 0,
    animations: [{
      name: 'PointerAnim',
      extensions: { KHR_xmp_json_ld: { packet: 5 } },
      samplers: [
        { input: 1, output: 2, interpolation: 'LINEAR' },
        { input: 1, output: 3, interpolation: 'LINEAR' },
        { input: 1, output: 4, interpolation: 'LINEAR' },
        { input: 1, output: 5, interpolation: 'LINEAR' },
        { input: 1, output: 6, interpolation: 'LINEAR' },
        { input: 1, output: 7, interpolation: 'LINEAR' }
      ],
      channels: [
        { sampler: 0, target: pointer('/nodes/0/translation') },
        { sampler: 1, target: pointer('/materials/0/pbrMetallicRoughness/baseColorFactor') },
        { sampler: 2, target: pointer('/cameras/0/perspective/yfov') },
        { sampler: 3, target: pointer('/extensions/KHR_lights_punctual/lights/0/intensity') },
        { sampler: 4, target: pointer('/materials/0/pbrMetallicRoughness/baseColorTexture/extensions/KHR_texture_transform/offset') },
        { sampler: 5, target: pointer('/nodes/0/extras/a~1b~0c') }
      ]
    }]
  };
  void viewCount;
  // xmp packet on material: add reference (packet 2)
  doc.materials[0].extensions.KHR_xmp_json_ld = { packet: 2 };
  writeDoc('animation_pointer.glb', doc, buf);
}

// ---------------------------------------------------------------------------
// textured.glb (PNG / JPEG / WebP / KTX2-Basis 真实图像)
// ---------------------------------------------------------------------------
{
  const w = new BinWriter();
  const pos = w.addView(TRI_POS, { target: 34962 });
  const files = [
    ['tex_rgba.png', 'image/png'],
    ['tex_rgb.jpg', 'image/jpeg'],
    ['tex_lossy.webp', 'image/webp'],
    ['tex_basis_etc1s.ktx2', 'image/ktx2']
  ];
  const views = [pos];
  for (const [file, mime] of files) {
    views.push(w.addView(fs.readFileSync(path.join(dir, file))));
  }
  const buf = w.bytes();
  const doc = {
    asset: { version: '2.0', generator: 'gltf-fixtures generate-fixtures.mjs' },
    extensionsUsed: ['EXT_texture_webp', 'KHR_texture_basisu'],
    buffers: [{ byteLength: buf.length }],
    bufferViews: views,
    accessors: [accessor(5126, 3, 'VEC3', 0, { min: [0, 0, 0], max: [1, 1, 0] })],
    images: [
      { name: 'png', bufferView: 1, mimeType: files[0][1] },
      { name: 'jpg', bufferView: 2, mimeType: files[1][1] },
      { name: 'webp', bufferView: 3, mimeType: files[2][1] },
      { name: 'basis', bufferView: 4, mimeType: files[3][1] }
    ],
    samplers: [{ magFilter: 9729, minFilter: 9729, wrapS: 33071, wrapT: 33071 }],
    textures: [
      { source: 0, sampler: 0 },
      { source: 1, sampler: 0 },
      { sampler: 0, extensions: { EXT_texture_webp: { source: 2 } } },
      { extensions: { KHR_texture_basisu: { source: 3 } }, sampler: 0 }
    ],
    materials: [
      { name: 'MatPng', pbrMetallicRoughness: { baseColorTexture: { index: 0 } } },
      { name: 'MatJpg', pbrMetallicRoughness: { baseColorTexture: { index: 1 } } },
      { name: 'MatWebp', pbrMetallicRoughness: { baseColorTexture: { index: 2 } } },
      { name: 'MatKtx', pbrMetallicRoughness: { baseColorTexture: { index: 3 } } }
    ],
    meshes: [{
      name: 'TexturedTri',
      primitives: [
        { attributes: { POSITION: 0 }, material: 0 },
        { attributes: { POSITION: 0 }, material: 1 },
        { attributes: { POSITION: 0 }, material: 2 },
        { attributes: { POSITION: 0 }, material: 3 }
      ]
    }],
    nodes: [{ name: 'TexturedNode', mesh: 0 }],
    scenes: [{ name: 'Scene', nodes: [0] }],
    scene: 0
  };
  writeDoc('textured.glb', doc, buf);
}

// ---------------------------------------------------------------------------
// normals_tangents.glb (缺失 NORMAL/TANGENT 的带 UV 索引四边形)
// ---------------------------------------------------------------------------
{
  const w = new BinWriter();
  const pos = w.addView(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0]), { target: 34962 });
  const uv = w.addView(new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), { target: 34962 });
  const idx = w.addView(new Uint16Array([0, 1, 2, 2, 1, 3]), { target: 34963 });
  const buf = w.bytes();
  const doc = {
    asset: { version: '2.0', generator: 'gltf-fixtures generate-fixtures.mjs' },
    buffers: [{ byteLength: buf.length }],
    bufferViews: [pos, uv, idx],
    accessors: [
      accessor(5126, 4, 'VEC3', 0, { min: [0, 0, 0], max: [1, 1, 0] }),
      accessor(5126, 4, 'VEC2', 1),
      accessor(5123, 6, 'SCALAR', 2)
    ],
    meshes: [{ name: 'QuadNoNormals', primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 2 }] }],
    nodes: [{ name: 'Quad', mesh: 0 }],
    scenes: [{ name: 'Scene', nodes: [0] }],
    scene: 0
  };
  writeDoc('normals_tangents.glb', doc, buf);
}

// ---------------------------------------------------------------------------
// multi_skin.glb（3 个 skin 共享 root/child 节点，IBM 不同；skin2 复用 skin1 的 root IBM）
// ---------------------------------------------------------------------------
{
  const w = new BinWriter();
  const pos = w.addView(TRI_POS, { target: 34962 });
  const joints = w.addView(new Uint16Array([0, 1, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0]), { target: 34962 });
  const weights = w.addView(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]), { target: 34962 });
  const ibm = (t) => {
    // 行向量约定下平移位于 12..14；不同 skin 使用不同的平移分量以区分槽位。
    const m = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, t[0], t[1], t[2], 1];
    return new Float32Array(m);
  };
  const ibmA = w.addView(new Float32Array([...ibm([-1, 0, 0]), ...ibm([-1, -2, 0])]));
  const ibmB = w.addView(new Float32Array([...ibm([-3, 0, 0]), ...ibm([-3, -4, 0])]));
  const ibmC = w.addView(new Float32Array([...ibm([-3, 0, 0]), ...ibm([-5, -6, 0])]));
  const animTimes = w.addView(new Float32Array([0, 1]));
  const animOut = w.addView(new Float32Array([0, 2, 0, 0, 4, 0]));
  const buf = w.bytes();
  const doc = {
    asset: { version: '2.0', generator: 'gltf-fixtures generate-fixtures.mjs' },
    buffers: [{ byteLength: buf.length }],
    bufferViews: [pos, joints, weights, ibmA, ibmB, ibmC, animTimes, animOut],
    accessors: [
      accessor(5126, 3, 'VEC3', 0, { min: [0, 0, 0], max: [1, 1, 0] }),
      accessor(5123, 3, 'VEC4', 1),
      accessor(5126, 3, 'VEC4', 2),
      accessor(5126, 2, 'MAT4', 3),
      accessor(5126, 2, 'MAT4', 4),
      accessor(5126, 2, 'MAT4', 5),
      accessor(5126, 2, 'SCALAR', 6, { min: [0], max: [1] }),
      accessor(5126, 2, 'VEC3', 7)
    ],
    meshes: [
      { name: 'SkinnedA', primitives: [{ attributes: { POSITION: 0, JOINTS_0: 1, WEIGHTS_0: 2 } }] },
      { name: 'SkinnedB', primitives: [{ attributes: { POSITION: 0, JOINTS_0: 1, WEIGHTS_0: 2 } }] }
    ],
    skins: [
      { name: 'SkinA', joints: [0, 1], inverseBindMatrices: 3, skeleton: 0 },
      { name: 'SkinB', joints: [0, 1], inverseBindMatrices: 4, skeleton: 0 },
      { name: 'SkinC', joints: [0, 1], inverseBindMatrices: 5, skeleton: 0 }
    ],
    nodes: [
      { name: 'root', translation: [0, 2, 0], children: [1] },
      { name: 'child', translation: [0, 0, 3] },
      { name: 'meshA', mesh: 0, skin: 0 },
      { name: 'meshB', mesh: 1, skin: 1 },
      { name: 'meshC', mesh: 1, skin: 2 }
    ],
    scenes: [{ name: 'Scene', nodes: [0, 2, 3, 4] }],
    scene: 0,
    animations: [{
      name: 'RootMove',
      samplers: [{ input: 6, output: 7, interpolation: 'LINEAR' }],
      channels: [{ sampler: 0, target: { node: 0, path: 'translation' } }]
    }]
  };
  writeDoc('multi_skin.glb', doc, buf);
}
