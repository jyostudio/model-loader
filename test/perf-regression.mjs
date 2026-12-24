/**
 * 性能回归与吞吐基线：使用 101×101 顶点 / 20,000 三角形的合成网格覆盖所有主要格式。
 * 运行：node --expose-gc test/perf-regression.mjs
 * 可用 PERF_RUNS 调整采样次数（默认 3，取中位数）；预算阈值刻意宽松，用于捕捉 O(n²)/异常退化。
 */
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import {
  GLTFLoader, STLLoader, PLYLoader, ThreeMFLoader, ThreeDSLoader, DAELoader,
  STEPLoader, IGESLoader, USDLoader, OBJLoader
} from '../dist/index.js';
import { ByteWriter, makeStoredZip, countTriangles, computeBounds } from './test-helpers.mjs';

const N = 100;
const VERTS = (N + 1) * (N + 1);
const TRIS = N * N * 2;
const RUNS = Math.max(1, Number(process.env.PERF_RUNS || 3));

function makeGrid() {
  const positions = new Float32Array(VERTS * 3);
  const normals = new Float32Array(VERTS * 3);
  const uvs = new Float32Array(VERTS * 2);
  for (let y = 0; y <= N; y++) for (let x = 0; x <= N; x++) {
    const i = y * (N + 1) + x;
    positions[i * 3] = x; positions[i * 3 + 1] = y;
    positions[i * 3 + 2] = Math.sin(x * 0.1) * Math.cos(y * 0.1);
    normals[i * 3 + 2] = 1;
    uvs[i * 2] = x / N; uvs[i * 2 + 1] = y / N;
  }
  const indices = new Uint32Array(TRIS * 3);
  let k = 0;
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const i = y * (N + 1) + x;
    indices[k++] = i; indices[k++] = i + N + 1; indices[k++] = i + 1;
    indices[k++] = i + 1; indices[k++] = i + N + 1; indices[k++] = i + N + 2;
  }
  return { positions, normals, uvs, indices };
}
const grid = makeGrid();

function pad4(bytes, fill = 0) {
  const len = (bytes.length + 3) & ~3;
  const out = new Uint8Array(len); out.fill(fill); out.set(bytes); return out;
}

function buildGlb() {
  const parts = [grid.positions, grid.normals, grid.uvs, grid.indices];
  const views = []; let off = 0;
  for (const p of parts) { views.push({ buffer: 0, byteOffset: off, byteLength: p.byteLength }); off += p.byteLength; while (off % 4) off++; }
  const bin = new Uint8Array(off);
  parts.forEach((p, i) => bin.set(new Uint8Array(p.buffer, p.byteOffset, p.byteLength), views[i].byteOffset));
  const json = {
    asset: { version: '2.0' }, buffers: [{ byteLength: bin.length }], bufferViews: views,
    accessors: [
      { bufferView: 0, componentType: 5126, count: VERTS, type: 'VEC3' },
      { bufferView: 1, componentType: 5126, count: VERTS, type: 'VEC3' },
      { bufferView: 2, componentType: 5126, count: VERTS, type: 'VEC2' },
      { bufferView: 3, componentType: 5125, count: TRIS * 3, type: 'SCALAR' }
    ],
    meshes: [{ name: 'Grid', primitives: [{ attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, indices: 3 }] }],
    nodes: [{ mesh: 0 }], scenes: [{ nodes: [0] }], scene: 0
  };
  const jb = pad4(new TextEncoder().encode(JSON.stringify(json)), 0x20);
  const bb = pad4(bin, 0);
  const out = new Uint8Array(12 + 8 + jb.length + 8 + bb.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, out.length, true);
  dv.setUint32(12, jb.length, true); dv.setUint32(16, 0x4e4f534a, true); out.set(jb, 20);
  let at = 20 + jb.length; dv.setUint32(at, bb.length, true); dv.setUint32(at + 4, 0x004e4942, true); out.set(bb, at + 8);
  return out;
}

function buildStl() {
  const w = new ByteWriter(); const header = new TextEncoder().encode('perf grid');
  w.push(header); w.zeros(80 - header.length); w.uint32(TRIS);
  const p = grid.positions, idx = grid.indices;
  for (let t = 0; t < TRIS; t++) {
    w.float32(0); w.float32(0); w.float32(1);
    for (let c = 0; c < 3; c++) { const v = idx[t * 3 + c] * 3; w.float32(p[v]); w.float32(p[v + 1]); w.float32(p[v + 2]); }
    w.uint16(0);
  }
  return w.build();
}

function buildPlyBinary() {
  const header = new TextEncoder().encode([
    'ply', 'format binary_little_endian 1.0', `element vertex ${VERTS}`,
    'property float x', 'property float y', 'property float z',
    'property float nx', 'property float ny', 'property float nz',
    `element face ${TRIS}`, 'property list uchar int vertex_indices', 'end_header', ''
  ].join('\n'));
  const faceBytes = TRIS * 13; // uchar count + 3 * int32
  const out = new Uint8Array(header.length + VERTS * 24 + faceBytes);
  out.set(header, 0); let off = header.length;
  const dv = new DataView(out.buffer);
  for (let i = 0; i < VERTS; i++) {
    dv.setFloat32(off, grid.positions[i * 3], true); dv.setFloat32(off + 4, grid.positions[i * 3 + 1], true); dv.setFloat32(off + 8, grid.positions[i * 3 + 2], true);
    dv.setFloat32(off + 12, grid.normals[i * 3], true); dv.setFloat32(off + 16, grid.normals[i * 3 + 1], true); dv.setFloat32(off + 20, grid.normals[i * 3 + 2], true);
    off += 24;
  }
  for (let t = 0; t < TRIS; t++) {
    out[off++] = 3;
    dv.setInt32(off, grid.indices[t * 3], true); dv.setInt32(off + 4, grid.indices[t * 3 + 1], true); dv.setInt32(off + 8, grid.indices[t * 3 + 2], true);
    off += 12;
  }
  return out;
}

function buildDae() {
  const pos = Array.from(grid.positions, v => Number(v).toFixed(4)).join(' ');
  const p = [];
  for (let i = 0; i < grid.indices.length; i++) p.push(grid.indices[i]);
  return `<?xml version="1.0"?><COLLADA xmlns="http://www.collada.org/2005/11/COLLADASchema" version="1.4.1"><asset><up_axis>Y_UP</up_axis></asset><library_geometries><geometry id="g"><mesh><source id="pos"><float_array id="pa" count="${VERTS * 3}">${pos}</float_array><technique_common><accessor source="#pa" count="${VERTS}" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source><vertices id="v"><input semantic="POSITION" source="#pos"/></vertices><triangles count="${TRIS}" material="m"><input semantic="VERTEX" source="#v" offset="0"/><p>${p.join(' ')}</p></triangles></mesh></geometry></library_geometries><library_visual_scenes><visual_scene id="s"><node id="n"><instance_geometry url="#g"/></node></visual_scene></library_visual_scenes><scene><instance_visual_scene url="#s"/></scene></COLLADA>`;
}

function build3mf() {
  const v = []; for (let i = 0; i < VERTS; i++) v.push(`<vertex x="${grid.positions[i * 3].toFixed(3)}" y="${grid.positions[i * 3 + 1].toFixed(3)}" z="${grid.positions[i * 3 + 2].toFixed(3)}"/>`);
  const t = []; for (let i = 0; i < TRIS; i++) t.push(`<triangle v1="${grid.indices[i * 3]}" v2="${grid.indices[i * 3 + 1]}" v3="${grid.indices[i * 3 + 2]}"/>`);
  const model = `<?xml version="1.0"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="1" name="Grid" type="model"><mesh><vertices>${v.join('')}</vertices><triangles>${t.join('')}</triangles></mesh></object></resources><build><item objectid="1"/></build></model>`;
  const rels = '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="r1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>';
  return makeStoredZip({ '_rels/.rels': rels, '3D/3dmodel.model': model });
}

function chunk3ds(id, payload) {
  const b = new Uint8Array(6 + payload.length); const dv = new DataView(b.buffer);
  dv.setUint16(0, id, true); dv.setUint32(2, b.length, true); b.set(payload, 6); return b;
}
function build3ds() {
  const vw = new ByteWriter(); vw.uint16(VERTS);
  for (let i = 0; i < VERTS; i++) { vw.float32(grid.positions[i * 3]); vw.float32(grid.positions[i * 3 + 1]); vw.float32(grid.positions[i * 3 + 2]); }
  const fw = new ByteWriter(); fw.uint16(TRIS);
  for (let i = 0; i < TRIS; i++) { fw.uint16(grid.indices[i * 3]); fw.uint16(grid.indices[i * 3 + 1]); fw.uint16(grid.indices[i * 3 + 2]); fw.uint16(0); }
  const mesh = chunk3ds(0x4100, new ByteWriter().push(chunk3ds(0x4110, vw.build())).push(chunk3ds(0x4120, fw.build())).build());
  const obj = chunk3ds(0x4000, new ByteWriter().cstring('Grid').push(mesh).build());
  const ver = chunk3ds(0x0002, Uint8Array.of(3, 0, 0, 0));
  return chunk3ds(0x4D4D, new ByteWriter().push(ver).push(chunk3ds(0x3D3D, new ByteWriter().push(ver).push(obj).build())).build());
}

function buildStep() {
  const pts = []; for (let i = 0; i < VERTS; i++) pts.push(`(${grid.positions[i * 3].toFixed(4)},${grid.positions[i * 3 + 1].toFixed(4)},${grid.positions[i * 3 + 2].toFixed(4)})`);
  const tris = []; for (let i = 0; i < TRIS; i++) tris.push(`(${grid.indices[i * 3] + 1},${grid.indices[i * 3 + 1] + 1},${grid.indices[i * 3 + 2] + 1})`);
  return `ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION(('perf'),'2;1');\nFILE_NAME('grid.stp','2026-01-01T00:00:00',(''),(''),'','','');\nFILE_SCHEMA(('AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF { 1 0 10303 442 1 1 4 }'));\nENDSEC;\nDATA;\n#1=COORDINATES_LIST('grid',${VERTS},(${pts.join(',')}));\n#2=TRIANGULATED_FACE('grid',#1,0,(),$,(),(${tris.join(',')}));\n#3=TESSELLATED_SOLID('Grid',(#2),$);\n#4=TESSELLATED_SHAPE_REPRESENTATION('GridRep',(#3),#5);\n#5=REPRESENTATION_CONTEXT('','3D');\nENDSEC;\nEND-ISO-10303-21;\n`;
}

function buildUsda() {
  const pts = []; for (let i = 0; i < VERTS; i++) pts.push(`(${grid.positions[i * 3].toFixed(4)}, ${grid.positions[i * 3 + 1].toFixed(4)}, ${grid.positions[i * 3 + 2].toFixed(4)})`);
  const counts = new Array(TRIS).fill(3).join(', ');
  const idx = Array.from(grid.indices).join(', ');
  return `#usda 1.0\n(\n defaultPrim = "Root"\n)\ndef Mesh "Root"\n{\n int[] faceVertexCounts = [${counts}]\n int[] faceVertexIndices = [${idx}]\n point3f[] points = [${pts.join(', ')}]\n}\n`;
}

function buildObj() {
  const lines = ['o Grid'];
  for (let i = 0; i < VERTS; i++) lines.push(`v ${grid.positions[i * 3].toFixed(4)} ${grid.positions[i * 3 + 1].toFixed(4)} ${grid.positions[i * 3 + 2].toFixed(4)}`);
  for (let i = 0; i < TRIS; i++) lines.push(`f ${grid.indices[i * 3] + 1} ${grid.indices[i * 3 + 1] + 1} ${grid.indices[i * 3 + 2] + 1}`);
  return lines.join('\n') + '\n';
}

const bytesOf = v => typeof v === 'string' ? new TextEncoder().encode(v).length : v.byteLength;
const glb = buildGlb();
const stlBytes = buildStl();
const plyBytes = buildPlyBinary();
const daeText = buildDae();
const threeMfBytes = build3mf();
const threeDsBytes = build3ds();
const stepText = buildStep();
const usdaText = buildUsda();
const objText = buildObj();
const igesPath = new URL('../test-assets/formats/iges/instanced-assembly-subfigures.igs', import.meta.url);
const igesText = readFileSync(igesPath, 'utf8');
const cases = [
  { name: 'glTF/GLB 20k tri (interleaved attrs)', format: 'glb', bytes: bytesOf(glb), budgetMs: 2000, load: () => new GLTFLoader().parse(glb) },
  { name: 'STL binary 20k tri', format: 'stl', bytes: bytesOf(stlBytes), budgetMs: 2000, load: () => new STLLoader().parse(stlBytes) },
  { name: 'PLY binary LE 20k tri', format: 'ply', bytes: bytesOf(plyBytes), budgetMs: 2000, load: () => new PLYLoader().parse(plyBytes) },
  { name: 'DAE XML 20k tri', format: 'dae', bytes: bytesOf(daeText), budgetMs: 3500, load: () => new DAELoader().parse(daeText) },
  { name: '3MF ZIP/XML 20k tri', format: '3mf', bytes: bytesOf(threeMfBytes), budgetMs: 3500, load: () => new ThreeMFLoader().parse(threeMfBytes) },
  { name: '3DS binary 20k tri', format: '3ds', bytes: bytesOf(threeDsBytes), budgetMs: 2000, load: () => new ThreeDSLoader().parse(threeDsBytes) },
  { name: 'STEP AP242 tessellated 20k tri', format: 'step', bytes: bytesOf(stepText), budgetMs: 3500, load: () => new STEPLoader().parse(stepText) },
  { name: 'IGES real assembly fixture', format: 'iges', bytes: bytesOf(igesText), budgetMs: 2000, load: () => new IGESLoader().parse(igesText) },
  { name: 'USD USDA 20k tri', format: 'usd', bytes: bytesOf(usdaText), budgetMs: 2500, load: () => new USDLoader().parse(usdaText, { subdivisionLevel: 0 }) },
  { name: 'OBJ 20k tri', format: 'obj', bytes: bytesOf(objText), budgetMs: 5000, load: () => new OBJLoader().parse(objText) }
];

const rows = [];
let failed = false;
for (const c of cases) {
  const samples = [];
  let lastModel;
  // 预热一次
  lastModel = c.load();
  if (c.format !== 'iges') assert.equal(countTriangles(lastModel), TRIS, `${c.name}: 三角形数应为 ${TRIS}`);
  else assert.ok(countTriangles(lastModel) > 0, 'IGES fixture 应产生几何');
  if (global.gc) global.gc();
  for (let r = 0; r < RUNS; r++) {
    if (global.gc) global.gc();
    const t0 = performance.now();
    lastModel = c.load();
    const dt = performance.now() - t0;
    samples.push(dt);
  }
  samples.sort((a, b) => a - b);
  const median = samples[Math.floor(samples.length / 2)];
  const mbps = (c.bytes / 1048576) / (median / 1000);
  const ok = median <= c.budgetMs;
  if (!ok) failed = true;
  rows.push({
    format: c.format, MB: (c.bytes / 1048576).toFixed(2), medianMs: median.toFixed(1),
    throughputMBs: mbps.toFixed(1), budgetMs: c.budgetMs, status: ok ? 'PASS' : 'SLOW',
    triangles: countTriangles(lastModel)
  });
  lastModel = null;
}
console.table(rows);
console.log(`performance regression: ${failed ? 'FAILED' : 'PASSED'} (${rows.length} formats, runs=${RUNS})`);
if (failed) process.exit(1);
