import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { ThreeMFLoader, ThreeDSLoader } from '../dist/index.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = join(TEST_DIR, '../test-assets/formats/three-mf-3ds');

function assertClose(actual, expected, tolerance = 1e-5, message = '') {
  assert.ok(
    typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance,
    `${message} 期望 ${expected}，实际 ${actual}（容差 ${tolerance}）`
  );
}

function assertArrayClose(actual, expected, tolerance = 1e-5, message = '') {
  assert.equal(actual.length, expected.length, `${message} 长度不一致`);
  for (let i = 0; i < expected.length; i++) {
    assertClose(actual[i], expected[i], tolerance, `${message}[${i}]`);
  }
}

function assertVec3Close(v, expected, tolerance = 1e-5, message = '') {
  assert.ok(v, `${message} 缺少 Vector3`);
  assertArrayClose([v.x, v.y, v.z], expected, tolerance, message);
}

function computeSignedVolume(mesh) {
  let volume = 0;
  const v = mesh.vertices;
  for (const face of mesh.faces) {
    const [ia, ib, ic] = face.vertexIndices;
    const ax = v[ia * 4], ay = v[ia * 4 + 1], az = v[ia * 4 + 2];
    const bx = v[ib * 4], by = v[ib * 4 + 1], bz = v[ib * 4 + 2];
    const cx = v[ic * 4], cy = v[ic * 4 + 1], cz = v[ic * 4 + 2];
    volume += (
      ax * (by * cz - bz * cy)
      + ay * (bz * cx - bx * cz)
      + az * (bx * cy - by * cx)
    ) / 6;
  }
  return volume;
}

// ---------------------------------------------------------------------------
// Fixture builders (ZIP for 3MF; binary chunks for 3DS)
// ---------------------------------------------------------------------------

function crc32(data) {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i];
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeZip(entries, { compress = true } = {}) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data), 'utf8');
    const method = entry.method ?? (compress ? 8 : 0);
    const payload = method === 8 ? deflateRawSync(raw, { level: 9 }) : raw;
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0x5b21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    localParts.push(local, name, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0x5b21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);
    offset += local.length + name.length + payload.length;
  }
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

const CONTENT_TYPES = '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
  + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
  + '<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>';

const CORE_NS_URI = 'http://schemas.microsoft.com/3dmanufacturing/core/2015/02';
const MATERIALS_NS_URI = 'http://schemas.microsoft.com/3dmanufacturing/material/2015/02';
const PRODUCTION_NS_URI = 'http://schemas.microsoft.com/3dmanufacturing/production/2015/06';
const CORE_NS = `xmlns="${CORE_NS_URI}" xmlns:m="${MATERIALS_NS_URI}" xmlns:p="${PRODUCTION_NS_URI}"`;

function relsXml(target = '/3D/3dmodel.model', type = 'http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel') {
  return `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
    + `<Relationship Id="rId1" Type="${type}" Target="${target}"/></Relationships>`;
}

function triangleMeshObject(id, name, {
  pid = '',
  vertices = [[0, 0, 0], [1, 0, 0], [0, 1, 0]],
  triangles = ['<triangle v1="0" v2="1" v3="2"/>']
} = {}) {
  const vs = vertices.map(v => `<vertex x="${v[0]}" y="${v[1]}" z="${v[2]}"/>`).join('');
  return `<object id="${id}" name="${name}" ${pid}><mesh><vertices>${vs}</vertices>`
    + `<triangles>${triangles.join('')}</triangles></mesh></object>`;
}

function makeModelXml({
  unit = 'millimeter',
  metadata = '',
  resources = '',
  build = '<build/>',
  attributes = '',
  namespaces = CORE_NS
} = {}) {
  const unitAttr = unit === null ? '' : `unit="${unit}"`;
  return `<?xml version="1.0"?><model ${unitAttr} ${namespaces} ${attributes}>${metadata}`
    + `<resources>${resources}</resources>${build === null ? '' : build}</model>`;
}

function zip3mf(modelXml, {
  modelPath = '3D/3dmodel.model',
  rels = relsXml(`/${modelPath}`),
  extraEntries = []
} = {}) {
  const entries = [{ name: '[Content_Types].xml', data: CONTENT_TYPES, method: 0 }];
  if (rels !== null) entries.push({ name: '_rels/.rels', data: rels, method: 8 });
  entries.push({ name: modelPath, data: modelXml, method: 8 });
  entries.push(...extraEntries);
  return makeZip(entries);
}

function simple3mfXml(extra = {}) {
  return makeModelXml({
    resources: extra.resources ?? triangleMeshObject(1, 'Tri'),
    build: extra.build ?? '<build><item objectid="1"/></build>',
    ...extra
  });
}

// 3DS chunk helpers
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
function f32(...values) {
  const flat = values.length === 1 && Array.isArray(values[0]) ? values[0] : values;
  const b = Buffer.alloc(flat.length * 4);
  flat.forEach((value, index) => b.writeFloatLE(value, index * 4));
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
function rawChunk(id, payload, declaredLength) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(id, 0);
  header.writeUInt32LE(declaredLength, 2);
  return Buffer.concat([header, payload]);
}
function vertexChunk(vertices) {
  return chunk(0x4110, u16(vertices.length), f32(...vertices.flat()));
}
function faceChunk(faceList, subChunks = []) {
  const encoded = faceList.map(([a, b, c, flags = 0]) =>
    Buffer.concat([u16(a), u16(b), u16(c), u16(flags)])
  );
  return chunk(0x4120, u16(faceList.length), ...encoded, ...subChunks);
}
function uvChunk(uvs) {
  return chunk(0x4140, u16(uvs.length), f32(...uvs.flat()));
}
function materialGroupChunk(name, faceIndices) {
  return chunk(0x4130, cstr(name), u16(faceIndices.length), ...faceIndices.map(u16));
}
function objectChunk(name, ...parts) {
  return chunk(0x4000, cstr(name), ...parts);
}
function makeEditor(parts) {
  return chunk(0x3d3d, ...parts);
}
function make3ds(mainChildren) {
  return chunk(0x4d4d, chunk(0x0002, u32(4)), ...mainChildren);
}
function simpleObject(name, {
  vertices = [[0, 0, 0], [1, 0, 0], [0, 1, 0]],
  faces = [[0, 1, 2]],
  uvs = null,
  matrix = null,
  faceSubChunks = [],
  extraMeshChunks = [],
  faceFlags = 0
} = {}) {
  const meshParts = [vertexChunk(vertices)];
  if (uvs) meshParts.push(uvChunk(uvs));
  if (matrix) meshParts.push(chunk(0x4160, f32(...matrix)));
  meshParts.push(faceChunk(faces.map(([a, b, c]) => [a, b, c, faceFlags]), faceSubChunks));
  meshParts.push(...extraMeshChunks);
  return objectChunk(name, chunk(0x4100, ...meshParts));
}
const colorFloatChunk = (r, g, b) => chunk(0x0010, f32(r, g, b));
const colorBytesChunk = (r, g, b) => chunk(0x0011, Buffer.from([r, g, b]));
const linearColorBytesChunk = (r, g, b) => chunk(0x0012, Buffer.from([r, g, b]));
const linearColorFloatChunk = (r, g, b) => chunk(0x0013, f32(r, g, b));
const percentIntChunk = value => chunk(0x0030, u16(value));
const percentFloatChunk = value => chunk(0x0031, f32(value));

const loader3mf = new ThreeMFLoader();
const loader3ds = new ThreeDSLoader();

// ===========================================================================
// 3MF: real deflated ZIP fixture, OPC relationship target, nested transforms
// ===========================================================================
{
  const fixture = readFileSync(join(FIXTURE_DIR, 'assembly-inch.3mf'));
  // Verify the fixture really contains deflated entries (second local header).
  const firstNameLen = fixture.readUInt16LE(26);
  const firstCompressedSize = fixture.readUInt32LE(18);
  const secondLocalOffset = 30 + firstNameLen + firstCompressedSize;
  assert.equal(fixture.readUInt32LE(secondLocalOffset, 0), 0x04034b50);
  assert.equal(fixture.readUInt16LE(secondLocalOffset + 8), 8, '夹具应含 deflate 压缩条目');

  // Exercise non-zero byteOffset views too.
  const framed = Buffer.concat([Buffer.from([9, 9, 9]), fixture, Buffer.from([7, 7])]);
  const view = new Uint8Array(framed.buffer, framed.byteOffset + 3, fixture.length);
  const model = loader3mf.parse(view);

  assert.equal(model.format, '3mf');
  assert.equal(model.name, '3MF Assembly Fixture');
  assert.equal(model.metadata.unit, 'inch');
  assert.equal(model.metadata.unitScaleToMm, 25.4);
  assert.equal(model.metadata.upAxis, 'Z');
  assert.equal(model.metadata.title, '3MF Assembly Fixture');
  assert.equal(model.metadata.designer, 'JY Studio QA');
  assert.equal(model.metadata.description, 'Nested transforms, colors and production extension');
  assert.equal(model.metadata.creationDate, '2026-12-23');
  assert.equal(model.metadata.vendorMetadata['x:VendorNote'], 'vendor-value');
  assert.equal(model.metadata.modelPart, 'Models/custom-assembly.model');
  assert.deepEqual(model.metadata.externalModelParts, ['3D/Objects/insert.model']);
  assert.equal(model.metadata.objectCount, 6);
  assert.equal(model.metadata.rootObjectCount, 5);
  assert.equal(model.metadata.buildItemCount, 2);
  assert.equal(model.metadata.requiredExtensions, 'p');
  assert.deepEqual(model.metadata.requiredExtensionNamespaces, { p: PRODUCTION_NS_URI });
  assert.equal(model.metadata.outputMeshCount, 2);
  assert.equal(model.metadata.unreferencedObjectCount, 1);
  assert.equal(model.metadata.emptyBuild, false);
  assert.equal(model.metadata.windingPreserved, true);
  assert.match(model.metadata.normals, /不包含法线|未生成法线/);
  assert.deepEqual(model.metadata.unsupportedPropertyGroups, []);

  assert.equal(model.meshes.length, 2);
  assert.deepEqual(model.meshes.map(mesh => mesh.name), ['RootAssembly#1', 'RootAssembly#2']);

  const expectedItem1 = [
    77, 211, 330, 1,
    78, 210, 330, 1,
    78, 211, 331, 1,
    80, 210, 335, 1,
    80, 212, 335, 1,
    77, 210, 335, 1,
    100, 202, 301, 1,
    98, 202, 301, 1,
    100, 202, 303, 1
  ];
  const expectedItem2 = [
    16, 29, 37, 1,
    15, 28, 37, 1,
    16, 28, 38, 1,
    15, 26, 42, 1,
    17, 26, 42, 1,
    15, 29, 42, 1,
    7, 6, 8, 1,
    7, 8, 8, 1,
    7, 6, 10, 1
  ];
  assertArrayClose(Array.from(model.meshes[0].vertices), expectedItem1, 1e-4, 'RootAssembly#1 vertices');
  assertArrayClose(Array.from(model.meshes[1].vertices), expectedItem2, 1e-4, 'RootAssembly#2 vertices');

  for (const [index, mesh] of model.meshes.entries()) {
    assert.equal(mesh.faces.length, 4, `mesh[${index}] face count`);
    assert.equal(mesh.normals, undefined, '3MF 不应凭空生成法线');
    assert.equal(mesh.textureCoordinates, undefined);
    // Source winding/order must be preserved, including component concatenation offsets.
    assert.deepEqual(Array.from(mesh.faces[0].vertexIndices), [0, 2, 1], `mesh[${index}] face0 winding`);
    assert.deepEqual(Array.from(mesh.faces[1].vertexIndices), [3, 4, 5], `mesh[${index}] face1 winding`);
    assert.deepEqual(Array.from(mesh.faces[2].vertexIndices), [3, 5, 4], `mesh[${index}] face2 winding`);
    assert.deepEqual(Array.from(mesh.faces[3].vertexIndices), [6, 7, 8], `mesh[${index}] face3 winding`);

    assert.equal(mesh.faces[0].material, 'Red PLA');
    assert.equal(mesh.faces[1].material, 'color_20_2_FF00FFFF');
    assert.equal(mesh.faces[2].material, 'Blue Glass');
    assert.equal(mesh.faces[3].material, 'Green Matte');
    assert.equal(mesh.faces[0].colorIndices, undefined);
    assert.deepEqual(Array.from(mesh.faces[1].colorIndices), [0, 1, 2]);
    assert.equal(mesh.faces[2].colorIndices, undefined);
    assert.equal(mesh.faces[3].colorIndices, undefined);

    // p1=2 (magenta), p2=0 (green), p3=1 (semi-transparent yellow).
    assertArrayClose(Array.from(mesh.colors), [1, 0, 1, 0, 1, 0, 1, 1, 0], 1e-5, `mesh[${index}] colors`);
    assertArrayClose(Array.from(mesh.colorAlphas), [1, 1, 128 / 255], 1e-5, `mesh[${index}] colorAlphas`);
  }

  // Materials: basematerials + m:colorgroup (diffuse + opacity).
  assert.equal(model.metadata.materialCount, 6);
  assertVec3Close(model.materials['Red PLA'].diffuse, [1, 0, 0], 1e-5, 'Red PLA diffuse');
  assert.equal(model.materials['Red PLA'].opacity, 1);
  assertVec3Close(model.materials['Blue Glass'].diffuse, [0, 0, 1], 1e-5, 'Blue Glass diffuse');
  assertClose(model.materials['Blue Glass'].opacity, 128 / 255, 1e-5, 'Blue Glass opacity');
  assertVec3Close(model.materials['Green Matte'].diffuse, [0, 1, 0], 1e-5, 'Green Matte diffuse');
  assertClose(model.materials['Green Matte'].opacity, 128 / 255, 1e-5, 'Green Matte opacity');
  assertVec3Close(model.materials['color_20_1_FFFF0080'].diffuse, [1, 1, 0], 1e-5, 'colorgroup diffuse');
  assertClose(model.materials['color_20_1_FFFF0080'].opacity, 128 / 255, 1e-5, 'colorgroup opacity');

  // Each build item owns deep-cloned, independently baked arrays.
  assert.notStrictEqual(model.meshes[0], model.meshes[1]);
  assert.notStrictEqual(model.meshes[0].vertices, model.meshes[1].vertices);
  assert.notStrictEqual(model.meshes[0].faces, model.meshes[1].faces);
  assert.notStrictEqual(model.meshes[0].faces[0].vertexIndices, model.meshes[1].faces[0].vertexIndices);
  assert.notStrictEqual(model.meshes[0].faces[1].colorIndices, model.meshes[1].faces[1].colorIndices);
  assert.notStrictEqual(model.meshes[0].colors, model.meshes[1].colors);
  const untouchedFirstVertex = model.meshes[1].vertices[0];
  model.meshes[0].vertices[0] = -9999;
  model.meshes[0].faces[0].vertexIndices[0] = 2;
  model.meshes[0].colors[0] = 0;
  assert.equal(model.meshes[1].vertices[0], untouchedFirstVertex);
  assert.deepEqual(Array.from(model.meshes[1].faces[0].vertexIndices), [0, 2, 1]);
  assert.equal(model.meshes[1].colors[0], 1);

  // ArrayBuffer and options.name override.
  const arrayBuffer = fixture.buffer.slice(fixture.byteOffset, fixture.byteOffset + fixture.byteLength);
  const fromArrayBuffer = loader3mf.parse(arrayBuffer, { name: 'Override 3MF' });
  assert.equal(fromArrayBuffer.name, 'Override 3MF');
  assert.equal(fromArrayBuffer.meshes.length, 2);
}

// 3MF fallback model path (case-insensitive) + centimeter metadata (no coordinate scaling)
{
  const fixture = readFileSync(join(FIXTURE_DIR, 'fallback-centimeter.3mf'));
  const model = loader3mf.parse(fixture);
  assert.equal(model.format, '3mf');
  assert.equal(model.name, 'Centimeter Fallback');
  assert.equal(model.metadata.unit, 'centimeter');
  assert.equal(model.metadata.unitScaleToMm, 10);
  assert.equal(model.metadata.upAxis, 'Z');
  assert.equal(model.metadata.modelPart, '3D/3DModel.MODEL');
  assert.equal(model.meshes.length, 1);
  assert.equal(model.meshes[0].name, 'Tri');
  assert.deepEqual(Array.from(model.meshes[0].vertices), [2, 3, 4, 1, 5, 6, 7, 1, 8, 9, 10, 1]);
  assert.deepEqual(Array.from(model.meshes[0].faces[0].vertexIndices), [0, 1, 2]);
  assert.equal(model.meshes[0].faces[0].material, 'Cyan');
  assertVec3Close(model.materials.Cyan.diffuse, [0, 1, 1]);
  assert.equal(model.materials.Cyan.opacity, 1);
  assert.equal(model.meshes[0].normals, undefined);
}

// ===========================================================================
// 3MF: in-memory ZIP/XML edge cases
// ===========================================================================
{
  // All allowed units + omitted default (millimeter); coordinates never scaled.
  const scales = { micron: 0.001, millimeter: 1, centimeter: 10, inch: 25.4, foot: 304.8, meter: 1000 };
  for (const [unit, scale] of Object.entries(scales)) {
    const model = loader3mf.parse(zip3mf(simple3mfXml({ unit })));
    assert.equal(model.metadata.unit, unit);
    assert.equal(model.metadata.unitScaleToMm, scale);
    assert.deepEqual(Array.from(model.meshes[0].vertices), [0, 0, 0, 1, 1, 0, 0, 1, 0, 1, 0, 1]);
  }
  const defaultUnit = loader3mf.parse(zip3mf(simple3mfXml({ unit: null })));
  assert.equal(defaultUnit.metadata.unit, 'millimeter');
  assert.equal(defaultUnit.metadata.unitScaleToMm, 1);

  // Relative OPC target from package root and meter unit.
  const relativeRels = zip3mf(simple3mfXml({ unit: 'meter' }), {
    modelPath: 'Models/alt.model',
    rels: relsXml('Models/alt.model')
  });
  const relativeModel = loader3mf.parse(relativeRels);
  assert.equal(relativeModel.metadata.modelPart, 'Models/alt.model');
  assert.equal(relativeModel.metadata.unit, 'meter');
  assert.equal(relativeModel.metadata.unitScaleToMm, 1000);

  // Rels without a 3dmodel relationship -> fallback path.
  const fallbackRels = zip3mf(simple3mfXml(), {
    rels: relsXml('/metadata/thumbnail.png', 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail')
  });
  const fallbackModel = loader3mf.parse(fallbackRels);
  assert.equal(fallbackModel.metadata.modelPart, '3D/3dmodel.model');
  assert.equal(fallbackModel.meshes.length, 1);

  // Empty/missing build: no meshes, never falls back to unreferenced resources.
  const emptyBuild = loader3mf.parse(zip3mf(simple3mfXml({ build: '<build/>' })));
  assert.deepEqual(emptyBuild.meshes, []);
  assert.equal(emptyBuild.metadata.emptyBuild, true);
  assert.equal(emptyBuild.metadata.hasBuildElement, true);
  assert.equal(emptyBuild.metadata.buildItemCount, 0);
  assert.equal(emptyBuild.metadata.unreferencedObjectCount, 1);

  const missingBuild = loader3mf.parse(zip3mf(simple3mfXml({ build: null })));
  assert.deepEqual(missingBuild.meshes, []);
  assert.equal(missingBuild.metadata.emptyBuild, true);
  assert.equal(missingBuild.metadata.hasBuildElement, false);
  assert.equal(missingBuild.metadata.unreferencedObjectCount, 1);

  // Production extension item path with a target model part and transform.
  const remoteModel = makeModelXml({
    resources: triangleMeshObject(1, 'RemotePart'),
    build: null
  });
  const rootWithRemoteItem = makeModelXml({
    resources: '',
    build: '<build><item objectid="1" path="/Parts/remote.model" transform="1 0 0 0 1 0 0 0 1 4 5 6"/></build>'
  });
  const remoteZip = zip3mf(rootWithRemoteItem, {
    extraEntries: [{ name: 'Parts/remote.model', data: remoteModel, method: 8 }]
  });
  const remote = loader3mf.parse(remoteZip);
  assert.equal(remote.meshes.length, 1);
  assert.equal(remote.meshes[0].name, 'RemotePart');
  assertArrayClose(Array.from(remote.meshes[0].vertices), [4, 5, 6, 1, 5, 5, 6, 1, 4, 6, 6, 1]);
  assert.deepEqual(remote.metadata.externalModelParts, ['Parts/remote.model']);
  assert.equal(remote.metadata.objectCount, 1);
  assert.equal(remote.metadata.unreferencedObjectCount, 0);

  // Unsupported extension property group: explicitly recorded, no fabricated material.
  // (m:compositematerials / m:multiproperties / texture2d are now implemented; use a genuinely unknown resource kind.)
  const unsupportedXml = makeModelXml({
    resources: '<m:unknownmaterial id="30"/>'
      + '<basematerials id="20"><base name="Base" displaycolor="#FF0000"/></basematerials>'
      + triangleMeshObject(1, 'UsesUnsupported', { pid: 'pid="30" pindex="0"' }),
    build: '<build><item objectid="1"/></build>'
  });
  const unsupported = loader3mf.parse(zip3mf(unsupportedXml));
  assert.equal(unsupported.meshes[0].faces[0].material, undefined);
  assert.deepEqual(unsupported.metadata.unsupportedPropertyGroups, ['3D/3dmodel.model#30']);
  assert.equal(unsupported.materials.Base.name, 'Base');

  // Basematerial vertex-property fallback (spec disallows basematerial gradients): use p1, record count.
  const baseGradientXml = makeModelXml({
    resources: '<basematerials id="10"><base name="A" displaycolor="#FF0000"/>'
      + '<base name="B" displaycolor="#00FF00"/></basematerials>'
      + triangleMeshObject(1, 'Gradient', {
        pid: 'pid="10" pindex="0"',
        triangles: ['<triangle v1="0" v2="1" v3="2" p1="0" p2="1" p3="1"/>']
      }),
    build: '<build><item objectid="1"/></build>'
  });
  const baseGradient = loader3mf.parse(zip3mf(baseGradientXml));
  assert.equal(baseGradient.meshes[0].faces[0].material, 'A');
  assert.equal(baseGradient.metadata.basematerialGradientFallbackCount, 1);
  assert.equal(baseGradient.meshes[0].colors, undefined);

  // Missing p2/p3 applies p1 to the whole triangle.
  const p1OnlyXml = makeModelXml({
    resources: '<m:colorgroup id="20"><m:color color="#FF0000FF"/><m:color color="#00FF00FF"/>'
      + '<m:color color="#0000FFFF"/></m:colorgroup>'
      + triangleMeshObject(1, 'P1Only', {
        pid: 'pid="20" pindex="0"',
        triangles: ['<triangle v1="0" v2="1" v3="2" p1="1" p2="2"/>']
      }),
    build: '<build><item objectid="1"/></build>'
  });
  const p1Only = loader3mf.parse(zip3mf(p1OnlyXml));
  assertArrayClose(Array.from(p1Only.meshes[0].colors), [0, 1, 0, 0, 1, 0, 0, 1, 0]);
  assert.deepEqual(Array.from(p1Only.meshes[0].faces[0].colorIndices), [0, 1, 2]);
  assert.equal(p1Only.meshes[0].faces[0].material, 'color_20_1_00FF00FF');

  // A parent component assembly referencing the same colored leaf twice merges both
  // independently transformed copies and offsets both vertex and color indices.
  const repeatedComponentXml = makeModelXml({
    resources: '<m:colorgroup id="3"><m:color color="#FF0000FF"/><m:color color="#00FF00FF"/></m:colorgroup>'
      + '<object id="1" name="Leaf" pid="3" pindex="0"><mesh>'
      + '<vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices>'
      + '<triangles><triangle v1="0" v2="1" v3="2" p1="0" p2="1" p3="0"/></triangles></mesh></object>'
      + '<object id="2" name="Pair"><components>'
      + '<component objectid="1" transform="1 0 0 0 1 0 0 0 1 10 0 0"/>'
      + '<component objectid="1" transform="1 0 0 0 1 0 0 0 1 0 10 0"/>'
      + '</components></object>',
    build: '<build><item objectid="2"/></build>'
  });
  const merged = loader3mf.parse(zip3mf(repeatedComponentXml));
  assert.equal(merged.meshes.length, 1);
  assert.equal(merged.meshes[0].name, 'Pair');
  assert.equal(merged.meshes[0].vertices.length, 6 * 4);
  assert.deepEqual(Array.from(merged.meshes[0].faces[0].vertexIndices), [0, 1, 2]);
  assert.deepEqual(Array.from(merged.meshes[0].faces[1].vertexIndices), [3, 4, 5]);
  assert.deepEqual(Array.from(merged.meshes[0].faces[1].colorIndices), [3, 4, 5]);
  assert.equal(merged.meshes[0].colors.length, 6 * 3);
  assertArrayClose(Array.from(merged.meshes[0].vertices.slice(0, 4)), [10, 0, 0, 1]);
  assertArrayClose(Array.from(merged.meshes[0].vertices.slice(3 * 4, 4 * 4)), [0, 10, 0, 1]);
  assertArrayClose(Array.from(merged.meshes[0].colors.slice(0, 3)), [1, 0, 0]);
  assertArrayClose(Array.from(merged.meshes[0].colors.slice(9, 12)), [1, 0, 0]);
}

// 3MF requiredextensions: supported core/production/materials pass; empty/missing allowed.
{
  const requiredXml = makeModelXml({
    namespaces: CORE_NS,
    attributes: `requiredextensions="m p c" xmlns:c="${CORE_NS_URI}"`,
    resources: '<m:colorgroup id="20"><m:color color="#FF0000FF"/></m:colorgroup>'
      + triangleMeshObject(1, 'ReqOK', { pid: 'pid="20" pindex="0"' }),
    build: '<build><item objectid="1"/></build>'
  });
  const required = loader3mf.parse(zip3mf(requiredXml));
  assert.equal(required.meshes.length, 1);
  assert.equal(required.meshes[0].faces[0].material, 'color_20_0_FF0000FF');
  assert.equal(required.metadata.requiredExtensions, 'm p c');
  assert.deepEqual(required.metadata.requiredExtensionNamespaces, {
    m: MATERIALS_NS_URI,
    p: PRODUCTION_NS_URI,
    c: CORE_NS_URI
  });

  const emptyRequired = loader3mf.parse(zip3mf(makeModelXml({
    attributes: 'requiredextensions=""',
    resources: triangleMeshObject(1, 'EmptyRequired'),
    build: '<build><item objectid="1"/></build>'
  })));
  assert.equal(emptyRequired.metadata.requiredExtensions, '');
  assert.equal(emptyRequired.metadata.requiredExtensionNamespaces, undefined);
  assert.equal(emptyRequired.meshes.length, 1);

  const whitespaceRequired = loader3mf.parse(zip3mf(makeModelXml({
    attributes: 'requiredextensions="   "',
    resources: triangleMeshObject(1, 'WhitespaceRequired'),
    build: '<build><item objectid="1"/></build>'
  })));
  assert.equal(whitespaceRequired.metadata.requiredExtensions, '   ');
  assert.equal(whitespaceRequired.meshes.length, 1);

  const absentRequired = loader3mf.parse(zip3mf(simple3mfXml()));
  assert.equal(absentRequired.metadata.requiredExtensions, undefined);
  assert.equal(absentRequired.metadata.requiredExtensionNamespaces, undefined);
}

// 3MF material registration: linear-time counts/suffix lookup, unique names, stable order.
{
  const makePaletteXml = count => {
    const colors = [];
    for (let i = 0; i < count; i++) {
      const hex = (i & 0xffffff).toString(16).padStart(6, '0');
      colors.push(`<m:color color="#${hex}FF"/>`);
    }
    return makeModelXml({
      resources: `<m:colorgroup id="20">${colors.join('')}</m:colorgroup>`
        + triangleMeshObject(1, 'Palette', { pid: 'pid="20" pindex="0"' }),
      build: '<build><item objectid="1"/></build>'
    });
  };

  const buffer4000 = zip3mf(makePaletteXml(4000));
  const buffer8000 = zip3mf(makePaletteXml(8000));
  const started4000 = performance.now();
  const model4000 = loader3mf.parse(buffer4000);
  const elapsed4000 = performance.now() - started4000;
  const started8000 = performance.now();
  const model8000 = loader3mf.parse(buffer8000);
  const elapsed8000 = performance.now() - started8000;

  assert.equal(model4000.metadata.materialCount, 4000);
  assert.equal(model8000.metadata.materialCount, 8000);
  assert.equal(Object.keys(model4000.materials).length, 4000);
  assert.equal(Object.keys(model8000.materials).length, 8000);
  assert.equal(new Set(Object.keys(model4000.materials)).size, 4000);
  assert.equal(new Set(Object.keys(model8000.materials)).size, 8000);
  assert.equal(model4000.materials.color_20_0_000000FF.name, 'color_20_0_000000FF');
  assert.equal(model8000.materials.color_20_7999_001F3FFF.name, 'color_20_7999_001F3FFF');
  assert.ok(elapsed4000 < 1500, `4000 色解析耗时 ${elapsed4000.toFixed(1)}ms，应低于 1500ms`);
  assert.ok(elapsed8000 < 1500, `8000 色解析耗时 ${elapsed8000.toFixed(1)}ms，应低于 1500ms`);
  assert.ok(
    elapsed8000 < Math.max(400, elapsed4000 * 4),
    `8000 色耗时 ${elapsed8000.toFixed(1)}ms 相比 4000 色 ${elapsed4000.toFixed(1)}ms 不应呈二次增长`
  );

  // Name collision progression matches the historical algorithm exactly.
  const duplicateRequestedNames = ['Dup', 'Dup (2)', 'Dup (2)', 'Dup', 'Dup (2)'];
  const duplicateXml = makeModelXml({
    resources: '<basematerials id="10">'
      + duplicateRequestedNames.map((name, i) =>
        `<base name="${name}" displaycolor="#${(i * 0x111111).toString(16).padStart(6, '0')}"/>`
      ).join('')
      + '</basematerials>',
    build: '<build/>'
  });
  const duplicateModel = loader3mf.parse(zip3mf(duplicateXml));
  assert.deepEqual(
    Object.keys(duplicateModel.materials),
    ['Dup', 'Dup (2)', 'Dup (2) (2)', 'Dup (3)', 'Dup (2) (3)'],
    '重复基名应保持稳定的 (2)/(3) 后缀分配顺序'
  );
  assert.equal(duplicateModel.metadata.materialCount, 5);
  assert.equal(new Set(Object.keys(duplicateModel.materials)).size, 5);
}

// 3MF negative-determinant transform: flip triangle/color corner order and keep positive volume.
{
  const cubeVertices = [
    [0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0],
    [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]
  ];
  const cubeTriangles = [
    [0, 2, 1], [0, 3, 2], // bottom (-Z)
    [4, 5, 6], [4, 6, 7], // top (+Z)
    [0, 1, 5], [0, 5, 4], // front (-Y)
    [1, 2, 6], [1, 6, 5], // right (+X)
    [2, 3, 7], [2, 7, 6], // back (+Y)
    [3, 0, 4], [3, 4, 7]  // left (-X)
  ];
  const cubeVerticesXml = cubeVertices.map(v => `<vertex x="${v[0]}" y="${v[1]}" z="${v[2]}"/>`).join('');
  const cubeTrianglesXml = cubeTriangles.map(([a, b, c]) =>
    `<triangle v1="${a}" v2="${b}" v3="${c}" p1="0" p2="1" p3="2"/>`
  ).join('');
  const cubeResources = '<m:colorgroup id="20">'
    + '<m:color color="#FF0000FF"/><m:color color="#00FF00FF"/><m:color color="#0000FFFF"/>'
    + '</m:colorgroup>'
    + '<object id="1" name="Cube" pid="20" pindex="0"><mesh>'
    + `<vertices>${cubeVerticesXml}</vertices><triangles>${cubeTrianglesXml}</triangles>`
    + '</mesh></object>'
    + '<object id="2" name="Pair"><components>'
    + '<component objectid="1" transform="-1 0 0 0 1 0 0 0 1 1 0 0"/>'
    + '<component objectid="1" transform="-1 0 0 0 1 0 0 0 1 21 0 0"/>'
    + '</components></object>';
  const mirroredXml = makeModelXml({
    resources: cubeResources,
    build: '<build>'
      + '<item objectid="1" transform="-1 0 0 0 1 0 0 0 1 1 0 0"/>'
      + '<item objectid="1" transform="0 3 0 2 0 0 0 0 4 5 6 7"/>'
      + '<item objectid="2"/>'
      + '</build>'
  });
  const model = loader3mf.parse(zip3mf(mirroredXml));
  assert.equal(model.meshes.length, 3);
  assert.deepEqual(model.meshes.map(mesh => mesh.name), ['Cube#1', 'Cube#2', 'Pair#3']);
  const [mirror, rotateScale, merged] = model.meshes;

  assertClose(computeSignedVolume(mirror), 1, 1e-5, '镜像单位立方体 signed volume 应为 +1');
  assertClose(computeSignedVolume(rotateScale), 24, 1e-4, '旋转+非均匀镜像缩放+平移 signed volume 应为 +24');
  assertClose(computeSignedVolume(merged), 2, 1e-5, '合并的两个镜像立方体 signed volume 应为 +2');

  const checkCorners = (mesh, faceIndex, vertexOffset, colorBase) => {
    const face = mesh.faces[faceIndex];
    const original = cubeTriangles[faceIndex % 12];
    assert.deepEqual(
      Array.from(face.vertexIndices),
      [original[0] + vertexOffset, original[2] + vertexOffset, original[1] + vertexOffset],
      `face[${faceIndex}] 顶点索引应交换第 2/3 角并正确偏移`
    );
    const base = colorBase + (faceIndex % 12) * 3;
    assert.deepEqual(
      Array.from(face.colorIndices),
      [base, base + 2, base + 1],
      `face[${faceIndex}] 颜色角索引应与交换后的顶点角一致`
    );
    const colors = face.colorIndices;
    assertArrayClose(Array.from(mesh.colors.slice(colors[0] * 3, colors[0] * 3 + 3)), [1, 0, 0], 1e-5, 'corner 0 red');
    assertArrayClose(Array.from(mesh.colors.slice(colors[1] * 3, colors[1] * 3 + 3)), [0, 0, 1], 1e-5, 'corner 1 blue');
    assertArrayClose(Array.from(mesh.colors.slice(colors[2] * 3, colors[2] * 3 + 3)), [0, 1, 0], 1e-5, 'corner 2 green');
  };

  for (const mesh of [mirror, rotateScale]) {
    assert.equal(mesh.faces.length, 12);
    for (let f = 0; f < mesh.faces.length; f++) checkCorners(mesh, f, 0, 0);
  }
  assert.equal(merged.faces.length, 24);
  assert.equal(merged.vertices.length, 16 * 4);
  assert.equal(merged.colors.length, 72 * 3);
  for (let f = 0; f < merged.faces.length; f++) {
    checkCorners(merged, f, f < 12 ? 0 : 8, f < 12 ? 0 : 36);
  }
}

// 3MF errors: invalid zip/model/XML/index/number/unit/transform/color/component graph
{
  const parseBad = (buffer, pattern, label) => {
    assert.throws(() => loader3mf.parse(buffer), pattern, label);
  };
  parseBad(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0, 0]), /ThreeMFLoader: ZIP: 无效的 3MF 包/i, 'bad ZIP');
  const fixture = readFileSync(join(FIXTURE_DIR, 'assembly-inch.3mf'));
  parseBad(fixture.subarray(0, 32), /ThreeMFLoader: ZIP/i, 'truncated ZIP');
  parseBad(makeZip([{ name: '[Content_Types].xml', data: CONTENT_TYPES }]), /未找到 3D model part/i, 'missing model part');
  parseBad(zip3mf('<model><resources></model>'), /XML 解析失败/i, 'bad XML');
  parseBad(zip3mf(simple3mfXml(), { rels: '<Relationships><broken>' }), /XML 解析失败/i, 'bad rels XML');
  parseBad(zip3mf(simple3mfXml({ unit: 'parsec' })), /非法 unit "parsec"/i, 'invalid unit');
  parseBad(zip3mf(makeModelXml({
    resources: triangleMeshObject(1, 'BadIndex', {
      triangles: ['<triangle v1="0" v2="1" v3="4"/>']
    }),
    build: '<build><item objectid="1"/></build>'
  })), /v3 顶点索引越界: 4（顶点数 3）/i, 'triangle index OOB');
  parseBad(zip3mf(makeModelXml({
    resources: triangleMeshObject(1, 'DupTriSame', {
      triangles: ['<triangle v1="1" v2="1" v3="2"/>']
    }),
    build: '<build><item objectid="1"/></build>'
  })), /object id=1 name="DupTriSame".*triangle\[0\].*顶点索引必须互不相同：v1=1, v2=1, v3=2/i, 'triangle duplicate vertex index (same)');
  parseBad(zip3mf(makeModelXml({
    resources: triangleMeshObject(1, 'DupTriOrder', {
      triangles: ['<triangle v1="1" v2="2" v3="1"/>']
    }),
    build: '<build><item objectid="1"/></build>'
  })), /object id=1 name="DupTriOrder".*triangle\[0\].*顶点索引必须互不相同：v1=1, v2=2, v3=1/i, 'triangle duplicate vertex index (non-adjacent/order)');
  parseBad(zip3mf(makeModelXml({
    resources: triangleMeshObject(1, 'DupTriLast', {
      triangles: ['<triangle v1="0" v2="2" v3="2"/>']
    }),
    build: '<build><item objectid="1"/></build>'
  })), /object id=1 name="DupTriLast".*triangle\[0\].*顶点索引必须互不相同：v1=0, v2=2, v3=2/i, 'triangle duplicate vertex index (v2=v3)');
  parseBad(zip3mf(makeModelXml({
    resources: triangleMeshObject(1, 'BadCoord', { vertices: [[0, 0, 0], ['NaN', 0, 0], [0, 1, 0]] }),
    build: '<build><item objectid="1"/></build>'
  })), /不是合法十进制数/i, 'non-finite coordinate token');
  parseBad(zip3mf(makeModelXml({
    resources: triangleMeshObject(1, 'HugeCoord', { vertices: [[0, 0, 0], ['1e999', 0, 0], [0, 1, 0]] }),
    build: '<build><item objectid="1"/></build>'
  })), /不是有限数值|超出 Float32/i, 'non-finite coordinate value');
  parseBad(zip3mf(simple3mfXml({
    build: '<build><item objectid="1" transform="1 0 0 0 1 0 0 0 1 5 6"/></build>'
  })), /transform 必须包含 12 个数值/i, 'bad transform count');
  parseBad(zip3mf(makeModelXml({
    resources: '<basematerials id="10"><base name="Bad" displaycolor="#12345"/></basematerials>'
      + triangleMeshObject(1, 'BadColor', { pid: 'pid="10" pindex="0"' }),
    build: '<build><item objectid="1"/></build>'
  })), /非法颜色/i, 'bad color');
  parseBad(zip3mf(makeModelXml({
    resources: '<basematerials id="10"><base name="Only" displaycolor="#FF0000"/></basematerials>'
      + triangleMeshObject(1, 'BadPropertyIndex', {
        pid: 'pid="10" pindex="0"',
        triangles: ['<triangle v1="0" v2="1" v3="2" p1="2"/>']
      }),
    build: '<build><item objectid="1"/></build>'
  })), /p1 属性索引越界: 2（组 pid=10 条目数 1）/i, 'property index OOB');
  parseBad(zip3mf(makeModelXml({
    resources: '<basematerials id="1"><base name="Dup" displaycolor="#FF0000"/></basematerials>'
      + triangleMeshObject(1, 'DupResource', { pid: 'pid="1" pindex="0"' }),
    build: '<build><item objectid="1"/></build>'
  })), /资源 id=1 重复/i, 'duplicate resource id');
  parseBad(zip3mf(makeModelXml({
    resources: triangleMeshObject(1, 'NonTriangle', { triangles: ['<polygon v1="0" v2="1" v3="2"/>'] }),
    build: '<build><item objectid="1"/></build>'
  })), /非三角元素 <polygon>/i, 'non-triangle element');
  parseBad(zip3mf(simple3mfXml({ build: '<build><item objectid="77"/></build>' })), /objectid=77.*不存在/i, 'missing build object');
  parseBad(zip3mf(makeModelXml({
    resources: `<object id="1" name="CycleA"><components><component objectid="2"/></components></object>`
      + `<object id="2" name="CycleB"><components><component objectid="1"/></components></object>`,
    build: '<build><item objectid="1"/></build>'
  })), /组件循环引用: .*#1 -> .*#2 -> .*#1/i, 'component cycle');
  parseBad(zip3mf(makeModelXml({
    resources: `<object id="1" name="MissingPath"><components>`
      + `<component objectid="1" path="/NoSuchPart.model"/></components></object>`,
    build: '<build><item objectid="1"/></build>'
  })), /引用的模型 part 不存在.*NoSuchPart\.model/i, 'missing p:path part');

  // requiredextensions MUST be declared and supported; fail before processing unit/resources.
  parseBad(zip3mf(makeModelXml({
    unit: 'parsec',
    attributes: 'xmlns:q="urn:example:unsupported" requiredextensions="q"',
    resources: triangleMeshObject(1, 'UnsupportedExtension'),
    build: '<build><item objectid="1"/></build>'
  })), /必需扩展前缀 "q" 绑定的命名空间 "urn:example:unsupported" 不受支持/i, 'unsupported required extension');
  parseBad(zip3mf(makeModelXml({
    namespaces: `xmlns="${CORE_NS_URI}" xmlns:m="${MATERIALS_NS_URI}"`,
    attributes: 'requiredextensions="p"',
    resources: triangleMeshObject(1, 'UndeclaredExtension'),
    build: '<build><item objectid="1"/></build>'
  })), /必需扩展前缀 "p".*未声明.*缺少 xmlns:p/i, 'undeclared required extension prefix');
  parseBad(zip3mf(makeModelXml({
    attributes: 'xmlns:badm="urn:example:fake-materials" requiredextensions="p badm"',
    resources: triangleMeshObject(1, 'WrongExtensionURI'),
    build: '<build><item objectid="1"/></build>'
  })), /必需扩展前缀 "badm".*urn:example:fake-materials.*不受支持/i, 'declared prefix bound to unsupported URI');

  // Required extensions are validated on referenced model parts as well as the root part.
  const externalRequiredXml = makeModelXml({
    namespaces: `xmlns="${CORE_NS_URI}" xmlns:q="urn:example:external-unsupported"`,
    attributes: 'requiredextensions="q"',
    resources: triangleMeshObject(1, 'RemoteRequired'),
    build: null
  });
  const rootRemoteRequired = makeModelXml({
    resources: '',
    build: '<build><item objectid="1" path="/Parts/required.model"/></build>',
    attributes: 'requiredextensions="p"'
  });
  parseBad(zip3mf(rootRemoteRequired, {
    extraEntries: [{ name: 'Parts/required.model', data: externalRequiredXml, method: 8 }]
  }), /part "Parts\/required\.model".*必需扩展前缀 "q".*urn:example:external-unsupported.*不受支持/i, 'unsupported required extension in external part');

  // Component nested too deeply (>32) should throw instead of recursing without bound.
  const chain = [];
  for (let id = 1; id < 34; id++) {
    chain.push(`<object id="${id}" name="N${id}"><components><component objectid="${id + 1}"/></components></object>`);
  }
  chain.push(triangleMeshObject(34, 'Leaf'));
  parseBad(zip3mf(makeModelXml({
    resources: chain.join(''),
    build: '<build><item objectid="1"/></build>'
  })), /组件嵌套深度超过限制 32/i, 'component depth limit');

  assert.throws(() => loader3mf.parse('not binary'), /3MF 是 ZIP 二进制格式/i, 'string input rejected');
}

// 3MF load(): baseUrl, custom fetch, signal, resources override and name.
{
  const fixture = readFileSync(join(FIXTURE_DIR, 'assembly-inch.3mf'));
  const controller = new AbortController();
  const calls = [];
  const mockFetch = async (input, init) => {
    calls.push({ input: String(input), init });
    if (String(input).endsWith('paint.png')) {
      return new Response(null, { status: 404, statusText: 'Not Found' });
    }
    return new Response(fixture, { status: 200 });
  };
  const loaded = await loader3mf.load('model.3mf', {
    baseUrl: 'https://cdn.example/assets/',
    fetch: mockFetch,
    signal: controller.signal
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input, 'https://cdn.example/assets/model.3mf');
  assert.equal(calls[0].init.signal, controller.signal);
  assert.equal(loaded.name, 'model');
  assert.equal(loaded.format, '3mf');
  assert.equal(loaded.meshes.length, 2);
  assert.equal(loaded.metadata.sourceUrl, 'model.3mf');
  assert.equal(loaded.metadata.baseUrl, 'https://cdn.example/assets/model.3mf');

  const relativeCalls = [];
  const relativeLoaded = await loader3mf.load('models/chair.3mf', {
    fetch: async input => {
      relativeCalls.push(String(input));
      return new Response(fixture, { status: 200 });
    }
  });
  assert.deepEqual(relativeCalls, ['models/chair.3mf'], '未显式 baseUrl 的相对 URL 不应重复拼接目录');
  assert.equal(relativeLoaded.metadata.sourceUrl, 'models/chair.3mf');
  assert.equal(relativeLoaded.metadata.baseUrl, 'models/chair.3mf');

  const nestedBaseCalls = [];
  const nestedBaseLoaded = await loader3mf.load('models/chair.3mf', {
    baseUrl: 'https://cdn.example/assets/',
    fetch: async input => {
      nestedBaseCalls.push(String(input));
      return new Response(fixture, { status: 200 });
    }
  });
  assert.deepEqual(
    nestedBaseCalls,
    ['https://cdn.example/assets/models/chair.3mf'],
    '显式 baseUrl 与相对 URL 应只解析一次'
  );
  assert.equal(nestedBaseLoaded.metadata.baseUrl, 'https://cdn.example/assets/models/chair.3mf');
  assert.equal(nestedBaseLoaded.metadata.sourceUrl, 'models/chair.3mf');

  const resourceLoaded = await loader3mf.load('https://cdn.example/assets/custom.3mf', {
    resources: { 'https://cdn.example/assets/custom.3mf': fixture },
    fetch: async () => { throw new Error('resources 命中时不应 fetch'); },
    name: 'Custom 3MF Name'
  });
  assert.equal(resourceLoaded.name, 'Custom 3MF Name');
  assert.equal(resourceLoaded.meshes.length, 2);

  const aborted = new AbortController();
  const abortReason = new Error('3MF load aborted by test');
  aborted.abort(abortReason);
  await assert.rejects(
    loader3mf.load('x.3mf', { resources: { 'x.3mf': fixture }, signal: aborted.signal }),
    error => error === abortReason,
    '预中止的 signal 应传播 reason'
  );
}

// ===========================================================================
// 3DS: real binary fixture
// ===========================================================================
{
  const fixture = readFileSync(join(FIXTURE_DIR, 'scene.3ds'));
  const framed = Buffer.concat([Buffer.from([4, 5, 6]), fixture, Buffer.from([8])]);
  const view = new Uint8Array(framed.buffer, framed.byteOffset + 3, fixture.length);
  const model = loader3ds.parse(view);

  assert.equal(model.format, '3ds');
  assert.equal(model.name, '3DSModel');
  assert.equal(model.metadata.version, 4);
  assert.equal(model.metadata.upAxis, 'Z');
  assert.equal(model.metadata.hasEditorData, true);
  assert.equal(model.metadata.hasKeyframer, true);
  assert.equal(model.metadata.objectCount, 2);
  assert.equal(model.metadata.meshCount, 2);
  assert.equal(model.metadata.sourceMaterialCount, 2);
  assert.equal(model.metadata.materialCount, 2);
  assert.equal(model.metadata.faceCount, 3);
  assert.equal(model.metadata.vertexCount, 7);
  assert.equal(model.metadata.localMatricesApplied, 0);
  assert.equal(model.metadata.localMatricesPreserved, 2);
  assert.equal(model.metadata.identityMatricesSkipped, 1);
  assert.equal(model.metadata.keyframerPolicy, 'present (0xB000); node placement/animation not applied');
  assert.equal(model.metadata.windingPreserved, true);
  assert.deepEqual(model.metadata.uvMismatches, [{ object: 'IdentityTri', vertexCount: 3, uvCount: 2 }]);
  assert.equal(model.metadata.unknownChunkCount, 4);
  for (const id of ['0x6666', '0x7777', '0x8888', '0x9999']) {
    assert.ok(model.metadata.unknownChunkIds.includes(id), `unknownChunkIds 应包含 ${id}`);
  }
  assert.deepEqual(model.metadata.editorColorIndices, { Box: 7, IdentityTri: 3 });
  assert.match(model.metadata.normals, /not present in 3DS|no normals/i);
  assert.match(model.metadata.matrixPolicy, /editorMatrices.*NOT baked|recorded.*not baked/i);
  assert.deepEqual(Object.keys(model.metadata.editorMatrices).sort(), ['Box', 'IdentityTri']);
  assertArrayClose(
    model.metadata.editorMatrices.Box,
    [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 2, 0, 10, 20, 30, 1],
    1e-6,
    'Box editor matrix metadata'
  );
  assertArrayClose(
    model.metadata.editorMatrices.IdentityTri,
    [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 4e-8, -2e-8, 1e-8, 1],
    1e-7,
    'IdentityTri editor matrix metadata'
  );
  assert.ok(
    model.metadata.warnings.some(text => /0x4160.*未应用到顶点/.test(text)),
    '应记录 0x4160 未应用警告'
  );
  assert.ok(
    model.metadata.warnings.some(text => /Keyframer.*未应用/.test(text)),
    '应记录 keyframer 未应用警告'
  );
  assert.ok(
    model.metadata.limitations.some(text => /Keyframer.*未应用/.test(text)),
    '应记录 keyframer 放置/动画限制'
  );

  assert.equal(model.meshes.length, 2);
  assert.deepEqual(model.meshes.map(mesh => mesh.name), ['Box', 'IdentityTri']);

  // Box: 0x4160 is recorded as editor metadata, never baked into source editor-space vertices.
  const box = model.meshes[0];
  assertArrayClose(Array.from(box.vertices), [
    0, 0, 0, 1,
    1, 0, 0, 1,
    0, 1, 0, 1,
    0, 0, 1, 1
  ], 1e-6, 'Box source vertices preserved');
  assertArrayClose(Array.from(box.textureCoordinates), [0, 0, 1, 0, 0, 1, 0.25, 0.75], 1e-6, 'Box UVs');
  assert.equal(box.normals, undefined);
  assert.equal(box.faces.length, 2);
  assert.deepEqual(Array.from(box.faces[0].vertexIndices), [0, 1, 2]);
  assert.deepEqual(Array.from(box.faces[0].textureIndices), [0, 1, 2]);
  assert.equal(box.faces[0].material, 'Paint');
  assert.equal(box.faces[0].smoothingGroup, 5);
  assert.deepEqual(Array.from(box.faces[1].vertexIndices), [0, 1, 3]);
  assert.deepEqual(Array.from(box.faces[1].textureIndices), [0, 1, 3]);
  assert.equal(box.faces[1].material, 'GlassByte');
  assert.equal(box.faces[1].smoothingGroup, 0);

  // IdentityTri: near-identity matrix skipped losslessly, mismatched UV count dropped safely.
  const identityTri = model.meshes[1];
  assert.deepEqual(Array.from(identityTri.vertices), [0, 0, 0, 1, 1, 0, 0, 1, 0, 1, 0, 1]);
  assert.equal(identityTri.textureCoordinates, undefined);
  assert.deepEqual(Array.from(identityTri.faces[0].vertexIndices), [0, 1, 2]);
  assert.deepEqual(Array.from(identityTri.faces[0].textureIndices), []);
  assert.equal(identityTri.faces[0].material, undefined);
  assert.equal(identityTri.faces[0].smoothingGroup, undefined);

  // Materials, texture map and UV scale/offset.
  const paint = model.materials.Paint;
  assertVec3Close(paint.ambient, [10 / 255, 20 / 255, 30 / 255], 1e-5, 'Paint ambient');
  assertVec3Close(paint.diffuse, [0.25, 0.5, 0.75], 1e-5, 'Paint diffuse');
  assertVec3Close(paint.specular, [0.1, 0.2, 0.3], 1e-5, 'Paint specular');
  assertVec3Close(paint.emissive, [0.4, 0.05, 0], 1e-5, 'Paint emissive');
  assert.equal(paint.specularExponent, 42);
  assert.equal(paint.opacity, 0.75);
  assert.equal(paint.emissiveFactor, 0.5);
  assert.equal(paint.diffuseMap.file, 'paint.png');
  assert.equal(paint.diffuseMap.textureType, 'diffuse');
  assertArrayClose(paint.diffuseMap.scaling, [2, 0.5], 1e-6, 'diffuseMap.scaling');
  assertArrayClose(paint.diffuseMap.translation, [0.1, 0.2], 1e-6, 'diffuseMap.translation');
  assertArrayClose(paint.diffuseMap.rotation, [0.3, 0, 0], 1e-6, 'diffuseMap.rotation');
  assert.equal(paint.diffuseMap.wrapModeU, 'clamp');
  assert.equal(paint.diffuseMap.wrapModeV, 'clamp');
  assert.equal(paint.diffuseMap.options.clamp, true);
  assertArrayClose(paint.diffuseMap.options.s, [2, 0.5, 1], 1e-6, 'diffuseMap.options.s');
  assertArrayClose(paint.diffuseMap.options.o, [0.1, 0.2, 0], 1e-6, 'diffuseMap.options.o');
  assert.equal(paint.textures.length, 1);
  assert.equal(paint.textures[0], paint.diffuseMap);

  const glass = model.materials.GlassByte;
  assertVec3Close(glass.diffuse, [1, 128 / 255, 0], 1e-5, 'GlassByte diffuse');
  assert.equal(glass.opacity, 0.5);
  assert.equal(glass.specularExponent, undefined);
  assert.equal(glass.diffuseMap, undefined);

  const fromArrayBuffer = loader3ds.parse(
    fixture.buffer.slice(fixture.byteOffset, fixture.byteOffset + fixture.byteLength),
    { name: 'Override 3DS' }
  );
  assert.equal(fromArrayBuffer.name, 'Override 3DS');
  assert.equal(fromArrayBuffer.meshes.length, 2);
}

// ===========================================================================
// 3DS: in-memory chunk fixtures
// ===========================================================================
{
  // All four RGB color chunk forms, object-before-material ordering, percentage variants.
  const materials = [
    chunk(0xafff,
      chunk(0xa000, cstr('MatF')),
      chunk(0xa020, colorFloatChunk(0.2, 0.4, 0.6)),
      chunk(0xa040, percentFloatChunk(0.375)),
      chunk(0xa050, percentIntChunk(20)),
      chunk(0xa084, percentIntChunk(10))
    ),
    chunk(0xafff,
      chunk(0xa000, cstr('MatB')),
      chunk(0xa020, colorBytesChunk(51, 102, 153))
    ),
    chunk(0xafff,
      chunk(0xa000, cstr('MatLB')),
      chunk(0xa020, linearColorBytesChunk(204, 153, 102))
    ),
    chunk(0xafff,
      chunk(0xa000, cstr('MatLF')),
      chunk(0xa020, linearColorFloatChunk(0.4, 0.6, 0.8)),
      chunk(0xa080, percentIntChunk(25))
    )
  ];
  const orderedObject = objectChunk('TriColor', chunk(0x4100,
    vertexChunk([[0, 0, 0], [1, 0, 0], [0, 1, 0]]),
    faceChunk([[0, 1, 2]], [materialGroupChunk('MatF', [0])])
  ));
  const colorModel = loader3ds.parse(make3ds([makeEditor([orderedObject, ...materials])]));
  assert.equal(colorModel.meshes.length, 1);
  assert.equal(colorModel.meshes[0].faces[0].material, 'MatF');
  assertVec3Close(colorModel.materials.MatF.diffuse, [0.2, 0.4, 0.6], 1e-6, 'COLOR_F');
  assertVec3Close(colorModel.materials.MatB.diffuse, [51 / 255, 102 / 255, 153 / 255], 1e-6, 'COLOR_24');
  assertVec3Close(colorModel.materials.MatLB.diffuse, [204 / 255, 153 / 255, 102 / 255], 1e-6, 'LIN_COLOR_24');
  assertVec3Close(colorModel.materials.MatLF.diffuse, [0.4, 0.6, 0.8], 1e-6, 'LIN_COLOR_F');
  assert.equal(colorModel.materials.MatF.specularExponent, 37.5);
  assertClose(colorModel.materials.MatF.opacity, 0.8, 1e-6, 'opacity from transparency 20%');
  assertClose(colorModel.materials.MatF.emissiveFactor, 0.1, 1e-6, 'self illumination percentage');
  assertVec3Close(colorModel.materials.MatF.emissive, [0.1, 0.1, 0.1], 1e-6, 'grayscale emissive fallback');
  assertClose(colorModel.materials.MatLF.emissiveFactor, 0.25, 1e-6, '0xA080 percentage variant');
  assertVec3Close(colorModel.materials.MatLF.emissive, [0.25, 0.25, 0.25], 1e-6, '0xA080 grayscale emissive');
}

{
  // FLOAT_PERCENTAGE (0x0031): spec range 0..1 -> percentage (x100), including container direct 4-byte float path.
  const materials = [
    chunk(0xafff,
      chunk(0xa000, cstr('FloatPctNested')),
      chunk(0xa040, percentFloatChunk(0.25)),
      chunk(0xa050, percentFloatChunk(0.5)),
      chunk(0xa084, percentFloatChunk(0.5))
    ),
    chunk(0xafff,
      chunk(0xa000, cstr('FloatPctDirect')),
      chunk(0xa040, f32(0.25)),
      chunk(0xa050, f32(0.5)),
      chunk(0xa080, f32(0.5))
    ),
    chunk(0xafff,
      chunk(0xa000, cstr('FloatPctLegacy')),
      chunk(0xa040, percentFloatChunk(42)),
      chunk(0xa050, percentFloatChunk(37.5)),
      chunk(0xa084, percentFloatChunk(50))
    ),
    chunk(0xafff,
      chunk(0xa000, cstr('FloatPctClamp')),
      chunk(0xa080, percentFloatChunk(150))
    ),
    chunk(0xafff,
      chunk(0xa000, cstr('PercentInt')),
      chunk(0xa040, percentIntChunk(25)),
      chunk(0xa050, percentIntChunk(50)),
      chunk(0xa084, percentIntChunk(100))
    )
  ];
  const pctObject = objectChunk('PctTri', chunk(0x4100,
    vertexChunk([[0, 0, 0], [1, 0, 0], [0, 1, 0]]),
    faceChunk([[0, 1, 2]])
  ));
  const pctModel = loader3ds.parse(make3ds([makeEditor([pctObject, ...materials])]));

  const nested = pctModel.materials.FloatPctNested;
  assert.equal(nested.specularExponent, 25, '0x0031=0.25 应换算为 shininess 25');
  assertClose(nested.opacity, 0.5, 1e-6, '0x0031=0.5 transparency 应换算为 opacity 0.5');
  assertClose(nested.emissiveFactor, 0.5, 1e-6, '0x0031=0.5 self illumination 应换算为 0.5');
  assertVec3Close(nested.emissive, [0.5, 0.5, 0.5], 1e-6, 'grayscale emissive from nested float percentage');

  const direct = pctModel.materials.FloatPctDirect;
  assert.equal(direct.specularExponent, 25, '容器直读 4 字节 float 0.25 -> 25');
  assertClose(direct.opacity, 0.5, 1e-6, '容器直读 4 字节 float 0.5 transparency -> opacity 0.5');
  assertClose(direct.emissiveFactor, 0.5, 1e-6, '0xA080 直读 4 字节 float 0.5 -> emissiveFactor 0.5');

  const legacy = pctModel.materials.FloatPctLegacy;
  assert.equal(legacy.specularExponent, 42, '>1 历史浮点值按百分比处理');
  assertClose(legacy.opacity, 1 - 37.5 / 100, 1e-6, '>1 历史浮点透明度');
  assertClose(legacy.emissiveFactor, 0.5, 1e-6, '>1 历史浮点自发光 50%');
  assertVec3Close(legacy.emissive, [0.5, 0.5, 0.5], 1e-6, 'grayscale emissive from legacy float percentage');

  const clamped = pctModel.materials.FloatPctClamp;
  assertClose(clamped.emissiveFactor, 1, 1e-6, '超 100% 浮点百分比应 clamp 到 100%');
  assertVec3Close(clamped.emissive, [1, 1, 1], 1e-6, '超 100% 自发光 clamp 到 1');

  const intMat = pctModel.materials.PercentInt;
  assert.equal(intMat.specularExponent, 25);
  assertClose(intMat.opacity, 0.5, 1e-6);
  assertClose(intMat.emissiveFactor, 1, 1e-6);
}

{
  // Explicit numeric 3DS matrix is preserved as metadata, not baked into source vertices.
  const matrixObject = simpleObject('MatrixNumeric', {
    vertices: [[1, 2, 3], [0, 0, 0], [1, 0, 0]],
    matrix: [0, 1, 0, -1, 0, 0, 0, 0, 2, 10, 20, 30]
  });
  const matrixModel = loader3ds.parse(make3ds([makeEditor([matrixObject])]));
  assertArrayClose(Array.from(matrixModel.meshes[0].vertices), [
    1, 2, 3, 1,
    0, 0, 0, 1,
    1, 0, 0, 1
  ], 1e-5, 'source editor vertices preserved despite 0x4160');
  assertArrayClose(
    matrixModel.metadata.editorMatrices.MatrixNumeric,
    [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 2, 0, 10, 20, 30, 1],
    1e-5,
    'recorded row-vector 4x4 editor matrix'
  );
  assert.equal(matrixModel.metadata.localMatricesApplied, 0);
  assert.equal(matrixModel.metadata.localMatricesPreserved, 1);
  assert.equal(matrixModel.metadata.identityMatricesSkipped, 0);
  assert.equal(matrixModel.metadata.hasKeyframer, false);
  assert.ok(matrixModel.metadata.warnings.some(text => /0x4160.*未应用到顶点/.test(text)));
  assert.ok(matrixModel.metadata.limitations.some(text => /0x4160.*未应用到顶点/.test(text)));
  assert.ok(!matrixModel.metadata.warnings.some(text => /keyframer/i.test(text)));
}

{
  // Multiple objects keep independent vertex/UV index spaces; no dedupe, no cross-offset.
  const a = simpleObject('A', {
    vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]],
    uvs: [[0, 0], [1, 0], [0, 1]]
  });
  const b = simpleObject('B', {
    vertices: [[2, 2, 2], [3, 2, 2], [2, 3, 2]],
    uvs: [[0.5, 0.5], [1, 0.5], [0.5, 1]],
    matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1, 10, 0, 0]
  });
  const multi = loader3ds.parse(make3ds([makeEditor([a, b])]));
  assert.deepEqual(multi.meshes.map(mesh => mesh.name), ['A', 'B']);
  assertArrayClose(Array.from(multi.meshes[0].vertices), [0, 0, 0, 1, 1, 0, 0, 1, 0, 1, 0, 1]);
  assertArrayClose(Array.from(multi.meshes[1].vertices), [2, 2, 2, 1, 3, 2, 2, 1, 2, 3, 2, 1]);
  assertArrayClose(Array.from(multi.meshes[0].textureCoordinates), [0, 0, 1, 0, 0, 1]);
  assertArrayClose(Array.from(multi.meshes[1].textureCoordinates), [0.5, 0.5, 1, 0.5, 0.5, 1]);
  assert.equal(multi.metadata.editorMatrices.A, undefined);
  assertArrayClose(
    multi.metadata.editorMatrices.B,
    [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 0, 0, 1],
    1e-6,
    'object B editor matrix metadata'
  );
  assert.equal(multi.metadata.localMatricesApplied, 0);
  assert.equal(multi.metadata.localMatricesPreserved, 1);
  for (const mesh of multi.meshes) {
    assert.deepEqual(Array.from(mesh.faces[0].vertexIndices), [0, 1, 2]);
    assert.deepEqual(Array.from(mesh.faces[0].textureIndices), [0, 1, 2]);
    assert.equal(mesh.normals, undefined);
  }
}

{
  // UV count larger than vertex count: safely omitted and recorded.
  const overUv = simpleObject('OverUV', {
    vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]],
    uvs: [[0, 0], [1, 0], [0, 1], [1, 1]]
  });
  const model = loader3ds.parse(make3ds([makeEditor([overUv])]));
  assert.equal(model.meshes[0].textureCoordinates, undefined);
  assert.deepEqual(Array.from(model.meshes[0].faces[0].textureIndices), []);
  assert.deepEqual(model.metadata.uvMismatches, [{ object: 'OverUV', vertexCount: 3, uvCount: 4 }]);

  // 3DS vertices are preserved verbatim: no position deduplication or normal synthesis.
  const noDedupe = simpleObject('NoDedupe', {
    vertices: [[0, 0, 0], [0, 0, 0], [1, 0, 0]],
    faces: [[0, 1, 2]]
  });
  const noDedupeModel = loader3ds.parse(make3ds([makeEditor([noDedupe])]));
  assert.equal(noDedupeModel.meshes[0].vertices.length, 3 * 4);
  assert.deepEqual(Array.from(noDedupeModel.meshes[0].vertices), [0, 0, 0, 1, 0, 0, 0, 1, 1, 0, 0, 1]);
  assert.deepEqual(Array.from(noDedupeModel.meshes[0].faces[0].vertexIndices), [0, 1, 2]);
  assert.equal(noDedupeModel.meshes[0].normals, undefined);

  // Missing material referenced by 0x4130 gets a name-only placeholder and metadata record.
  const ghost = simpleObject('GhostFace', {
    faceSubChunks: [materialGroupChunk('Ghost', [0])]
  });
  const ghostModel = loader3ds.parse(make3ds([makeEditor([ghost])]));
  assert.equal(ghostModel.meshes[0].faces[0].material, 'Ghost');
  assert.equal(ghostModel.materials.Ghost.name, 'Ghost');
  assert.deepEqual(ghostModel.metadata.missingMaterials, ['Ghost']);

  // Non-mesh object (camera) is counted but not emitted as a Mesh.
  const cameraObject = objectChunk('Cam', chunk(0x4700, Buffer.alloc(32)));
  const camModel = loader3ds.parse(make3ds([makeEditor([simpleObject('OnlyMesh'), cameraObject])]));
  assert.equal(camModel.meshes.length, 1);
  assert.equal(camModel.meshes[0].name, 'OnlyMesh');
  assert.equal(camModel.metadata.objectCount, 2);
  assert.equal(camModel.metadata.meshCount, 1);
  // 0x4700 相机对象本体输出 Model.cameras，并在 SceneNode 上记录 cameraIndex 引用。
  assert.equal(camModel.cameras.length, 1);
  assert.equal(camModel.cameras[0].name, 'Cam');
  assert.equal(camModel.cameras[0].type, 'perspective');
  assertClose(camModel.cameras[0].fieldOfView, 45, 1e-6, 'zero lens falls back to 45 degrees FOV');
  assert.equal(camModel.metadata.cameraCount, 1);
  const camSceneNode = camModel.nodes.find(node => node.name === 'Cam');
  assert.ok(camSceneNode, 'no-KF 文件中有相机时应生成 SceneNode');
  assert.equal(camSceneNode.type, 'Camera');
  assert.equal(camSceneNode.cameraIndex, 0);
  assert.equal(camModel.nodes.find(node => node.name === 'OnlyMesh').meshIndex, 0);
}

// 3DS malformed input coverage
{
  const assertBad3ds = (buffer, pattern, label) => {
    assert.throws(() => loader3ds.parse(buffer), pattern, label);
  };
  const valid = make3ds([makeEditor([simpleObject('Valid')])]);
  assert.throws(() => loader3ds.parse('not binary'), /3DS 是二进制 chunk 格式/i);
  const wrongMagic = Buffer.from(valid);
  wrongMagic[0] = 0;
  assertBad3ds(wrongMagic, /缺少主 chunk 0x4D4D/i, 'bad magic');
  assertBad3ds(valid.subarray(0, valid.length - 2), /主 chunk 声明长度.*超过文件实际长度/i, 'truncated file');
  assertBad3ds(chunk(0x4d4d, rawChunk(0x3d3d, Buffer.alloc(0), 5)), /长度非法: 5/i, 'chunk length < 6');
  assertBad3ds(chunk(0x4d4d, rawChunk(0x3d3d, Buffer.from([0, 0]), 64)), /超出父块边界/i, 'child exceeds parent');
  assertBad3ds(chunk(0x4d4d, Buffer.from([0x3d, 0x3d, 0])), /chunk 头被截断/i, 'truncated header');

  const badVertices = chunk(0x4110, u16(1000), Buffer.alloc(12));
  const badVertexMesh = chunk(0x4100, badVertices, faceChunk([[0, 0, 0]]));
  assertBad3ds(
    make3ds([makeEditor([objectChunk('BadVerts', badVertexMesh)])]),
    /顶点 chunk 0x4110 截断：count=1000/i,
    'vertex count exceeds data'
  );

  const badFaceCountMesh = chunk(0x4100, vertexChunk([[0, 0, 0], [1, 0, 0], [0, 1, 0]]), chunk(0x4120, u16(0xffff)));
  assertBad3ds(
    make3ds([makeEditor([objectChunk('BadFaceCount', badFaceCountMesh)])]),
    /面 chunk 0x4120 截断：count=65535/i,
    'huge face count'
  );

  const oobFace = simpleObject('OobFace', { faces: [[0, 1, 5]] });
  assertBad3ds(make3ds([makeEditor([oobFace])]), /面\[0\] 顶点索引越界：c=5，顶点数 3/i, 'face index OOB');

  const oobMaterialFace = simpleObject('OobMat', {
    faceSubChunks: [materialGroupChunk('M', [3])]
  });
  const oobMaterialEditor = makeEditor([
    chunk(0xafff, chunk(0xa000, cstr('M'))),
    oobMaterialFace
  ]);
  assertBad3ds(make3ds([oobMaterialEditor]), /面材质组 "M" 引用越界面索引 3/i, 'material face index OOB');

  const truncatedGroupFace = simpleObject('TruncMat', {
    faceSubChunks: [chunk(0x4130, cstr('M'), u16(3), u16(0))]
  });
  assertBad3ds(make3ds([makeEditor([truncatedGroupFace])]), /面材质组 0x4130 截断/i, 'material group count truncated');

  const badSmoothFace = simpleObject('BadSmooth', {
    faceSubChunks: [chunk(0x4150, u32(1), u32(2))]
  });
  assertBad3ds(make3ds([makeEditor([badSmoothFace])]), /平滑组 0x4150 长度 8 与面数 1 不一致/i, 'smoothing length');

  const badMatrixMesh = chunk(0x4100,
    vertexChunk([[0, 0, 0], [1, 0, 0], [0, 1, 0]]),
    chunk(0x4160, f32(1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0)),
    faceChunk([[0, 1, 2]])
  );
  assertBad3ds(
    make3ds([makeEditor([objectChunk('BadMatrix', badMatrixMesh)])]),
    /局部矩阵 0x4160 长度应为 48 字节.*实际 44/i,
    'truncated local matrix'
  );

  const badUvMesh = chunk(0x4100,
    vertexChunk([[0, 0, 0], [1, 0, 0], [0, 1, 0]]),
    chunk(0x4140, u16(5), f32(0, 0, 1, 1)),
    faceChunk([[0, 1, 2]])
  );
  assertBad3ds(
    make3ds([makeEditor([objectChunk('BadUV', badUvMesh)])]),
    /UV chunk 0x4140 截断：count=5/i,
    'UV count exceeds data'
  );

  const nanVertexMesh = chunk(0x4100,
    chunk(0x4110, u16(3), f32(0, 0, 0, Number.NaN, 0, 0, 0, 1, 0)),
    faceChunk([[0, 1, 2]])
  );
  assertBad3ds(
    make3ds([makeEditor([objectChunk('NaNVertex', nanVertexMesh)])]),
    /不是有限浮点数/i,
    'non-finite vertex'
  );

  assertBad3ds(
    make3ds([makeEditor([rawChunk(0x4000, Buffer.from('NoNulName'), 6 + 9)])]),
    /缺少 NUL 终止符/i,
    'unterminated object name'
  );
}

// 3DS load(): baseUrl, custom fetch, signal, resources override and name.
{
  const fixture = readFileSync(join(FIXTURE_DIR, 'scene.3ds'));
  const controller = new AbortController();
  const calls = [];
  const mockFetch = async (input, init) => {
    calls.push({ input: String(input), init });
    return new Response(fixture, { status: 200 });
  };
  const loaded = await loader3ds.load('scene.3ds', {
    baseUrl: 'https://assets.example/3ds/',
    fetch: mockFetch,
    signal: controller.signal
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].input, 'https://assets.example/3ds/scene.3ds');
  assert.equal(calls[0].init.signal, controller.signal);
  assert.equal(calls[1].input, 'https://assets.example/3ds/paint.png');
  assert.equal(calls[1].init.signal, controller.signal);
  assert.equal(loaded.name, 'scene');
  assert.equal(loaded.format, '3ds');
  assert.equal(loaded.meshes.length, 2);
  assert.equal(loaded.metadata.sourceUrl, 'scene.3ds');
  assert.equal(loaded.metadata.baseUrl, 'https://assets.example/3ds/');

  const relativeCalls = [];
  const relativeLoaded = await loader3ds.load('models/chair.3ds', {
    fetch: async input => {
      relativeCalls.push(String(input));
      if (String(input).endsWith('paint.png')) {
        return new Response(null, { status: 404, statusText: 'Not Found' });
      }
      return new Response(fixture, { status: 200 });
    }
  });
  assert.deepEqual(
    relativeCalls,
    ['models/chair.3ds', 'models/paint.png'],
    '未显式 baseUrl 的相对 URL 不应重复拼接目录；贴图相对主文件解析'
  );
  assert.equal(relativeLoaded.metadata.sourceUrl, 'models/chair.3ds');
  assert.equal(relativeLoaded.metadata.baseUrl, 'models/chair.3ds');

  const nestedBaseCalls = [];
  const nestedBaseLoaded = await loader3ds.load('models/chair.3ds', {
    baseUrl: 'https://assets.example/root/',
    fetch: async input => {
      nestedBaseCalls.push(String(input));
      if (String(input).endsWith('paint.png')) {
        return new Response(null, { status: 404, statusText: 'Not Found' });
      }
      return new Response(fixture, { status: 200 });
    }
  });
  assert.deepEqual(
    nestedBaseCalls,
    ['https://assets.example/root/models/chair.3ds', 'https://assets.example/root/models/paint.png'],
    '显式 baseUrl 与相对 URL 应只解析一次，贴图同样相对 baseUrl'
  );
  assert.equal(nestedBaseLoaded.metadata.baseUrl, 'https://assets.example/root/');
  assert.equal(nestedBaseLoaded.metadata.sourceUrl, 'models/chair.3ds');

  const resourceLoaded = await loader3ds.load('https://assets.example/custom.3ds', {
    resources: {
      'https://assets.example/custom.3ds': fixture,
      'https://assets.example/paint.png': Uint8Array.of(1, 2, 3, 4)
    },
    fetch: async () => { throw new Error('resources 命中时不应 fetch'); },
    name: 'Custom 3DS Name'
  });
  assert.equal(resourceLoaded.name, 'Custom 3DS Name');
  assert.equal(resourceLoaded.meshes.length, 2);

  const aborted = new AbortController();
  const abortReason = new Error('3DS load aborted by test');
  aborted.abort(abortReason);
  await assert.rejects(
    loader3ds.load('x.3ds', { resources: { 'x.3ds': fixture }, signal: aborted.signal }),
    error => error === abortReason,
    '预中止的 signal 应传播 reason'
  );
}

console.log('ALL 3MF/3DS TESTS PASSED');
