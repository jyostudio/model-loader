/**
 * 跨格式一致性回归：用相同的单位立方体在各格式中编码，比较三角数、包围盒、有向体积与统一 Model 契约。
 */
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import {
  GLTFLoader, STLLoader, PLYLoader, ThreeMFLoader, ThreeDSLoader, DAELoader,
  OBJLoader, FBXLoader, USDLoader, STEPLoader, IGESLoader
} from '../dist/index.js';
import { makeFBX, arrD, arrI, S, L } from './fbx-fixture.mjs';
import {
  createUnitCubeData, createIndexedCubeData, assertModelContract, assertNear,
  computeBounds, computeSignedVolume, countTriangles, makeStoredZip, ByteWriter
} from './test-helpers.mjs';

const positionTarget = createIndexedCubeData();

// ---------- glm/glb 编码 ----------
function encodeGltfAndGlb() {
  const cube = createUnitCubeData();
  const pos = new Float32Array(cube.positions);
  const nor = new Float32Array(cube.normals);
  const uv = new Float32Array(cube.uvs);
  const idx = new Uint16Array(cube.indices);
  const parts = [pos, nor, uv, idx];
  const views = [];
  let offset = 0;
  for (const part of parts) {
    const bytes = new Uint8Array(part.buffer, part.byteOffset, part.byteLength);
    views.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length });
    offset += bytes.length;
    while (offset % 4 !== 0) offset++;
  }
  const bin = new Uint8Array(offset);
  offset = 0;
  for (const part of parts) {
    const bytes = new Uint8Array(part.buffer, part.byteOffset, part.byteLength);
    assert.equal(offset, views[parts.indexOf(part)].byteOffset);
    bin.set(bytes, offset);
    offset += bytes.length;
    while (offset % 4 !== 0) offset++;
  }
  const json = {
    asset: { version: '2.0', generator: 'consistency-test' },
    buffers: [{ byteLength: bin.length }],
    bufferViews: views,
    accessors: [
      { bufferView: 0, componentType: 5126, count: 24, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 1] },
      { bufferView: 1, componentType: 5126, count: 24, type: 'VEC3' },
      { bufferView: 2, componentType: 5126, count: 24, type: 'VEC2' },
      { bufferView: 3, componentType: 5123, count: 36, type: 'SCALAR' }
    ],
    materials: [{ name: 'CubeMat', pbrMetallicRoughness: { baseColorFactor: [0.8, 0.6, 0.4, 1], metallicFactor: 0, roughnessFactor: 0.7 } }],
    meshes: [{ name: 'Cube', primitives: [{ attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, indices: 3, material: 0 }] }],
    nodes: [{ name: 'Cube', mesh: 0 }],
    scenes: [{ nodes: [0] }],
    scene: 0
  };
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const paddedJsonLen = (jsonBytes.length + 3) & ~3;
  const glb = new Uint8Array(12 + 8 + paddedJsonLen + 8 + bin.length);
  const dv = new DataView(glb.buffer);
  dv.setUint32(0, 0x46546c67, true); // glTF
  dv.setUint32(4, 2, true); dv.setUint32(8, glb.length, true);
  dv.setUint32(12, paddedJsonLen, true); dv.setUint32(16, 0x4e4f534a, true); // JSON
  glb.fill(0x20, 20, 20 + paddedJsonLen);
  glb.set(jsonBytes, 20);
  let at = 20 + paddedJsonLen;
  dv.setUint32(at, bin.length, true); dv.setUint32(at + 4, 0x004e4942, true); // BIN\0
  glb.set(bin, at + 8);

  const jsonWithDataUri = { ...json, buffers: [{ byteLength: bin.length, uri: `data:application/octet-stream;base64,${Buffer.from(bin).toString('base64')}` }] };
  return { glb, gltf: JSON.stringify(jsonWithDataUri) };
}

// ---------- STL 二进制编码 ----------
function encodeBinarySTL() {
  const cube = createUnitCubeData();
  const w = new ByteWriter();
  const header = new TextEncoder().encode('consistency cube stl fixture');
  w.push(header); w.zeros(80 - header.length);
  w.uint32(12);
  for (let t = 0; t < 12; t++) {
    const a = cube.indices[t * 3], b = cube.indices[t * 3 + 1], c = cube.indices[t * 3 + 2];
    w.float32(cube.normals[a * 3]); w.float32(cube.normals[a * 3 + 1]); w.float32(cube.normals[a * 3 + 2]);
    for (const vi of [a, b, c]) {
      w.float32(cube.positions[vi * 3]); w.float32(cube.positions[vi * 3 + 1]); w.float32(cube.positions[vi * 3 + 2]);
    }
    w.uint16(0);
  }
  return w.build();
}

// ---------- PLY ASCII 编码 ----------
function encodePlyASCII() {
  const cube = createUnitCubeData();
  const lines = [
    'ply', 'format ascii 1.0', 'comment consistency cube', 'element vertex 24',
    'property float x', 'property float y', 'property float z',
    'property float nx', 'property float ny', 'property float nz',
    'property float s', 'property float t',
    'element face 12', 'property list uchar int vertex_indices', 'end_header'
  ];
  for (let i = 0; i < 24; i++) {
    lines.push(`${cube.positions[i * 3]} ${cube.positions[i * 3 + 1]} ${cube.positions[i * 3 + 2]} ${cube.normals[i * 3]} ${cube.normals[i * 3 + 1]} ${cube.normals[i * 3 + 2]} ${cube.uvs[i * 2]} ${cube.uvs[i * 2 + 1]}`);
  }
  for (let t = 0; t < 12; t++) {
    lines.push(`3 ${cube.indices[t * 3]} ${cube.indices[t * 3 + 1]} ${cube.indices[t * 3 + 2]}`);
  }
  return lines.join('\n') + '\n';
}

// ---------- 3MF 编码（Store ZIP） ----------
function encode3MF() {
  const rels = '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>';
  const pts = [];
  for (let i = 0; i < 8; i++) pts.push(`<vertex x="${positionTarget.positions[i * 3]}" y="${positionTarget.positions[i * 3 + 1]}" z="${positionTarget.positions[i * 3 + 2]}"/>`);
  const tris = [];
  for (let t = 0; t < 12; t++) tris.push(`<triangle v1="${positionTarget.indices[t * 3]}" v2="${positionTarget.indices[t * 3 + 1]}" v3="${positionTarget.indices[t * 3 + 2]}"/>`);
  const modelXml = `<?xml version="1.0" encoding="UTF-8"?><model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><metadata name="Title">Cube</metadata><resources><object id="1" name="Cube" type="model"><mesh><vertices>${pts.join('')}</vertices><triangles>${tris.join('')}</triangles></mesh></object></resources><build><item objectid="1"/></build></model>`;
  return makeStoredZip({ '_rels/.rels': rels, '3D/3dmodel.model': modelXml });
}

// ---------- 3DS 编码 ----------
function chunk3ds(id, payload) {
  const b = new Uint8Array(6 + payload.length);
  const dv = new DataView(b.buffer);
  dv.setUint16(0, id, true); dv.setUint32(2, b.length, true);
  b.set(payload, 6);
  return b;
}
function encode3DS() {
  const w = new ByteWriter();
  w.uint16(8);
  for (let i = 0; i < 8; i++) {
    w.float32(positionTarget.positions[i * 3]);
    w.float32(positionTarget.positions[i * 3 + 1]);
    w.float32(positionTarget.positions[i * 3 + 2]);
  }
  const vertices = chunk3ds(0x4110, w.build());
  const f = new ByteWriter(); f.uint16(12);
  for (let t = 0; t < 12; t++) {
    f.uint16(positionTarget.indices[t * 3]); f.uint16(positionTarget.indices[t * 3 + 1]); f.uint16(positionTarget.indices[t * 3 + 2]); f.uint16(0);
  }
  const faces = chunk3ds(0x4120, f.build());
  const u = new ByteWriter(); u.uint16(8);
  for (let i = 0; i < 8; i++) {
    const x = positionTarget.positions[i * 3], y = positionTarget.positions[i * 3 + 1], z = positionTarget.positions[i * 3 + 2];
    u.float32((x + z) / 2); u.float32((y + z) / 2);
  }
  const uv = chunk3ds(0x4140, u.build());
  const mesh = chunk3ds(0x4100, new ByteWriter().push(vertices).push(faces).push(uv).build());
  const obj = chunk3ds(0x4000, new ByteWriter().cstring('Cube').push(mesh).build());
  const version = chunk3ds(0x0002, Uint8Array.of(3, 0, 0, 0));
  const editor = chunk3ds(0x3D3D, new ByteWriter().push(version).push(obj).build());
  return chunk3ds(0x4D4D, new ByteWriter().push(version).push(editor).build());
}

// ---------- DAE 编码 ----------
function encodeDAE() {
  const cube = createUnitCubeData();
  const fmt = arr => arr.map(v => Number(v).toFixed(6)).join(' ');
  const p = [];
  for (let t = 0; t < 12; t++) {
    for (let k = 0; k < 3; k++) {
      const idx = cube.indices[t * 3 + k];
      p.push(`${idx} ${idx} ${idx}`);
    }
  }
  return `<?xml version="1.0" encoding="utf-8"?>
<COLLADA xmlns="http://www.collada.org/2005/11/COLLADASchema" version="1.4.1">
  <asset><unit name="meter" meter="1"/><up_axis>Y_UP</up_axis><contributor><authoring_tool>consistency-test</authoring_tool></contributor></asset>
  <library_geometries>
    <geometry id="cube-geometry" name="Cube">
      <mesh>
        <source id="cube-pos"><float_array id="cube-pos-array" count="72">${fmt(cube.positions)}</float_array><technique_common><accessor source="#cube-pos-array" count="24" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
        <source id="cube-nor"><float_array id="cube-nor-array" count="72">${fmt(cube.normals)}</float_array><technique_common><accessor source="#cube-nor-array" count="24" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
        <source id="cube-uv"><float_array id="cube-uv-array" count="48">${fmt(cube.uvs)}</float_array><technique_common><accessor source="#cube-uv-array" count="24" stride="2"><param name="S" type="float"/><param name="T" type="float"/></accessor></technique_common></source>
        <vertices id="cube-vertices"><input semantic="POSITION" source="#cube-pos"/></vertices>
        <triangles count="12" material="cube-material">
          <input semantic="VERTEX" source="#cube-vertices" offset="0"/>
          <input semantic="NORMAL" source="#cube-nor" offset="1"/>
          <input semantic="TEXCOORD" source="#cube-uv" offset="2" set="0"/>
          <p>${p.join(' ')}</p>
        </triangles>
      </mesh>
    </geometry>
  </library_geometries>
  <library_materials><material id="cube-material" name="CubeMaterial"><instance_effect url="#cube-effect"/></material></library_materials>
  <library_effects><effect id="cube-effect"><profile_COMMON><technique sid="common"><lambert><diffuse><color>0.8 0.6 0.4 1</color></diffuse></lambert></technique></profile_COMMON></effect></library_effects>
  <library_visual_scenes><visual_scene id="scene"><node id="cube-node" name="Cube"><instance_geometry url="#cube-geometry"><bind_material><technique_common><instance_material symbol="cube-material" target="#cube-material"/></technique_common></bind_material></instance_geometry></node></visual_scene></library_visual_scenes>
  <scene><instance_visual_scene url="#scene"/></scene>
</COLLADA>`;
}

// ---------- OBJ 编码 ----------
function encodeOBJ() {
  const lines = ['o Cube'];
  for (let i = 0; i < 8; i++) lines.push(`v ${positionTarget.positions[i * 3]} ${positionTarget.positions[i * 3 + 1]} ${positionTarget.positions[i * 3 + 2]}`);
  for (let t = 0; t < 12; t++) lines.push(`f ${positionTarget.indices[t * 3] + 1} ${positionTarget.indices[t * 3 + 1] + 1} ${positionTarget.indices[t * 3 + 2] + 1}`);
  return lines.join('\n') + '\n';
}

// ---------- FBX 二进制编码 ----------
function encodeFBX() {
  const polygonVertexIndex = [];
  for (let t = 0; t < 12; t++) {
    polygonVertexIndex.push(
      positionTarget.indices[t * 3],
      positionTarget.indices[t * 3 + 1],
      -(positionTarget.indices[t * 3 + 2] + 1)
    );
  }
  const root = [
    ['Objects', [], [
      ['Geometry', [L(200), S('Geometry::Cube'), S('Mesh')], [
        ['Vertices', [arrD(positionTarget.positions)], []],
        ['PolygonVertexIndex', [arrI(polygonVertexIndex)], []]
      ]],
      ['Model', [L(100), S('Cube'), S('Mesh')], []]
    ]],
    ['Connections', [], [['C', [S('OO'), L(200), L(100)], []]]]
  ];
  return makeFBX(root);
}

// ---------- USD (USDA + USDZ) 编码 ----------
function encodeUSDA() {
  const cube = createUnitCubeData();
  const fmtTuple = values => `(${Array.from(values).map(v => Number(v).toFixed(6)).join(', ')})`;
  const points = [];
  for (let i = 0; i < 24; i++) points.push(fmtTuple(cube.positions.slice(i * 3, i * 3 + 3)));
  const normals = [];
  for (let i = 0; i < 24; i++) normals.push(fmtTuple(cube.normals.slice(i * 3, i * 3 + 3)));
  const st = [];
  for (let i = 0; i < 24; i++) st.push(fmtTuple(cube.uvs.slice(i * 2, i * 2 + 2)));
  const counts = Array(12).fill(3);
  return `#usda 1.0
(
    defaultPrim = "Root"
    metersPerUnit = 1
    upAxis = "Y"
)

def Xform "Root"
{
    def Mesh "Cube"
    {
        int[] faceVertexCounts = [${counts.join(', ')}]
        int[] faceVertexIndices = [${cube.indices.join(', ')}]
        point3f[] points = [${points.join(', ')}]
        normal3f[] normals = [${normals.join(', ')}] (
            interpolation = "vertex"
        )
        texCoord2f[] primvars:st = [${st.join(', ')}] (
            interpolation = "vertex"
        )
        rel material:binding = </Root/CubeMat>
    }

    def Material "CubeMat"
    {
        token outputs:surface.connect = </Root/CubeMat/Surface.outputs:surface>
        def Shader "Surface"
        {
            uniform token info:id = "UsdPreviewSurface"
            color3f inputs:diffuseColor = (0.8, 0.6, 0.4)
            float inputs:roughness = 0.7
            token outputs:surface
        }
    }
}
`;
}

function encodeUSDZ() {
  return makeStoredZip({
    mimetype: 'model/vnd.usdz+zip',
    'cube.usda': encodeUSDA()
  });
}

// ---------- 通用断言 ----------
const loaders = [];
function verifyFormat(label, model, options = {}) {
  assertModelContract(model, label);
  if (options.format) assert.equal(model.format, options.format, `${label}: model.format 应为 ${options.format}`);
  assert.equal(countTriangles(model), 12, `${label}: 应包含 12 个三角形`);
  const bounds = computeBounds(model);
  assertNear(bounds.min, [0, 0, 0], 1e-4, `${label}: bbox min`);
  assertNear(bounds.max, [1, 1, 1], 1e-4, `${label}: bbox max`);
  const volume = computeSignedVolume(model);
  assertNear(volume, 1, 1e-4, `${label}: 单位立方体有向体积`);
  loaders.push([label, options.format ?? model.format, model.meshes.length, countTriangles(model)]);
}

const gltfData = encodeGltfAndGlb();
verifyFormat('gltf-json', new GLTFLoader().parse(gltfData.gltf), { format: 'gltf' });
verifyFormat('gltf-glb', new GLTFLoader().parse(gltfData.glb), { format: 'glb' });
verifyFormat('stl-binary', new STLLoader().parse(encodeBinarySTL()), { format: 'stl' });
verifyFormat('ply-ascii', new PLYLoader().parse(encodePlyASCII()), { format: 'ply' });
verifyFormat('3mf-core', new ThreeMFLoader().parse(encode3MF()), { format: '3mf' });
verifyFormat('3ds-binary', new ThreeDSLoader().parse(encode3DS()), { format: '3ds' });
const daeModel = new DAELoader().parse(encodeDAE());
verifyFormat('dae-collada', daeModel, { format: 'dae' });
assert.equal(daeModel.materials.CubeMaterial.name, 'CubeMaterial');
assertNear([daeModel.materials.CubeMaterial.diffuse.x, daeModel.materials.CubeMaterial.diffuse.y, daeModel.materials.CubeMaterial.diffuse.z], [0.8, 0.6, 0.4], 1e-5, 'DAE diffuse');
assert.equal(daeModel.meshes[0].faces[0].material, 'CubeMaterial');
const objModel = new OBJLoader().parse(encodeOBJ());
verifyFormat('obj-text', objModel, { format: 'obj' });
const fbxModel = new FBXLoader().parse(encodeFBX());
verifyFormat('fbx-binary', fbxModel, { format: 'fbx' });
const usdaModel = new USDLoader().parse(encodeUSDA(), { subdivisionLevel: 0 });
verifyFormat('usd-usda', usdaModel, { format: 'usd' });
assert.equal(usdaModel.materials.CubeMat.name, 'CubeMat');
assertNear([usdaModel.materials.CubeMat.diffuse.x, usdaModel.materials.CubeMat.diffuse.y, usdaModel.materials.CubeMat.diffuse.z], [0.8, 0.6, 0.4], 1e-5, 'USD diffuse');
const usdzModel = new USDLoader().parse(encodeUSDZ(), { subdivisionLevel: 0 });
verifyFormat('usd-usdz', usdzModel, { format: 'usd' });
const usdcModel = new USDLoader().parse(readFileSync(new URL('../test-assets/formats/usd/unit-cube.usdc', import.meta.url)), { subdivisionLevel: 0 });
verifyFormat('usd-usdc', usdcModel, { format: 'usd' });
assert.equal(usdcModel.materials.CubeMat.name, 'CubeMat');
assertNear([usdcModel.materials.CubeMat.diffuse.x, usdcModel.materials.CubeMat.diffuse.y, usdcModel.materials.CubeMat.diffuse.z], [0.8, 0.6, 0.4], 1e-5, 'USDC diffuse');
const stepTessellatedModel = new STEPLoader().parse(readFileSync(new URL('../test-assets/formats/step/ap242-cube.stp', import.meta.url)));
verifyFormat('step-ap242-tessellated', stepTessellatedModel, { format: 'step' });
const stepFacetedModel = new STEPLoader().parse(readFileSync(new URL('../test-assets/formats/step/faceted-brep-cube.stp', import.meta.url)));
verifyFormat('step-faceted-brep', stepFacetedModel, { format: 'step' });
const igesModel = new IGESLoader().parse(readFileSync(new URL('../test-assets/formats/iges/unit-cube.igs', import.meta.url), 'utf8'));
verifyFormat('iges-186-brep', igesModel, { format: 'iges' });

console.table(loaders);
console.log('FORMAT CONSISTENCY TESTS PASSED');
