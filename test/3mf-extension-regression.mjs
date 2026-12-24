import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateRawSync, deflateSync, inflateRawSync } from 'node:zlib';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  constants as cryptoConstants,
  generateKeyPairSync,
  pbkdf2Sync,
  publicEncrypt,
  randomBytes
} from 'node:crypto';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = join(TEST_DIR, '../test-assets/formats/three-mf-3ds');
const DIST_URL = process.env.MODEL_LOADER_DIST
  ? pathToFileURL(resolve(process.env.MODEL_LOADER_DIST)).href
  : new URL('../dist/index.js', import.meta.url).href;
const {
  ThreeMFLoader,
  decodeImageData,
  decodePng,
  encodePngRgba,
  sampleDecodedImage,
  triangulateSliceRings,
  inflateRaw,
  zlibInflate,
  zlibStore
} = await import(DIST_URL);

const CORE_NS_URI = 'http://schemas.microsoft.com/3dmanufacturing/core/2015/02';
const MATERIALS_NS_URI = 'http://schemas.microsoft.com/3dmanufacturing/material/2015/02';
const PRODUCTION_NS_URI = 'http://schemas.microsoft.com/3dmanufacturing/production/2015/06';
const PRODUCTION_ALT_NS_URI = 'http://schemas.microsoft.com/3dmanufacturing/production/alternatives/2021/04';
const BEAM_NS_URI = 'http://schemas.microsoft.com/3dmanufacturing/beamlattice/2017/02';
const BALL_NS_URI = 'http://schemas.microsoft.com/3dmanufacturing/beamlattice/balls/2020/07';
const SLICE_NS_URI = 'http://schemas.microsoft.com/3dmanufacturing/slice/2015/07';

const loader = new ThreeMFLoader();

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
    volume += (ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)) / 6;
  }
  return volume;
}

function meshBounds(mesh) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < mesh.vertices.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      min[c] = Math.min(min[c], mesh.vertices[i + c]);
      max[c] = Math.max(max[c], mesh.vertices[i + c]);
    }
  }
  return { min, max };
}

function srgbToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
function linearToSrgb(c) {
  return c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

// ---------------------------------------------------------------------------
// In-memory ZIP / XML helpers
// ---------------------------------------------------------------------------
function crc32(data) {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i];
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.isBuffer(entry.data)
      ? entry.data
      : entry.data instanceof Uint8Array
        ? Buffer.from(entry.data)
        : Buffer.from(String(entry.data), 'utf8');
    const method = entry.method ?? 8;
    const payload = method === 8 ? deflateRawSync(raw, { level: 9 }) : raw;
    const crc = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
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
  + '<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>'
  + '<Default Extension="png" ContentType="image/png"/></Types>';

const ALL_NS = `xmlns="${CORE_NS_URI}" xmlns:m="${MATERIALS_NS_URI}" xmlns:p="${PRODUCTION_NS_URI}" `
  + `xmlns:b="${BEAM_NS_URI}" xmlns:b2="${BALL_NS_URI}" `
  + `xmlns:s="${SLICE_NS_URI}" xmlns:pa="${PRODUCTION_ALT_NS_URI}"`;

function relsXml(target = '/3D/3dmodel.model') {
  return '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + `<Relationship Id="rId1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="${target}"/></Relationships>`;
}

function makeModelXml({
  resources = '',
  build = '<build/>',
  attributes = '',
  namespaces = ALL_NS,
  metadata = ''
} = {}) {
  return `<?xml version="1.0"?><model unit="millimeter" ${namespaces} ${attributes}>${metadata}`
    + `<resources>${resources}</resources>${build === null ? '' : build}</model>`;
}

function zip3mf(modelXml, extraEntries = []) {
  return makeZip([
    { name: '[Content_Types].xml', data: CONTENT_TYPES, method: 0 },
    { name: '_rels/.rels', data: relsXml(), method: 0 },
    { name: '3D/3dmodel.model', data: modelXml, method: 8 },
    ...extraEntries
  ]);
}

function triObject(id, name, { vertices = [[0, 0, 0], [1, 0, 0], [0, 1, 0]], triangles = ['<triangle v1="0" v2="1" v3="2"/>'], attrs = '' } = {}) {
  const vs = vertices.map(v => `<vertex x="${v[0]}" y="${v[1]}" z="${v[2]}"/>`).join('');
  return `<object id="${id}" name="${name}" ${attrs}><mesh><vertices>${vs}</vertices><triangles>${triangles.join('')}</triangles></mesh></object>`;
}

// ===========================================================================
// 1. Representative checked-in fixture: Materials + Beam Lattice + Slice + Production
// ===========================================================================
{
  const fixture = readFileSync(join(FIXTURE_DIR, 'extensions-complete.3mf'));
  const model = loader.parse(fixture);
  assert.equal(model.format, '3mf');
  assert.equal(model.name, '3MF Extensions Complete');

  // Required extensions: all supported namespaces accepted and resolved.
  assert.equal(model.metadata.requiredExtensions, 'm p pa b b2 s');
  assert.deepEqual(model.metadata.requiredExtensionNamespaces, {
    m: MATERIALS_NS_URI,
    p: PRODUCTION_NS_URI,
    pa: PRODUCTION_ALT_NS_URI,
    b: BEAM_NS_URI,
    b2: 'http://schemas.microsoft.com/3dmanufacturing/beamlattice/balls/2020/07',
    s: SLICE_NS_URI
  });
  assert.deepEqual(model.metadata.externalModelParts.slice().sort(), ['2D/slices.model', 'Parts/extra.model']);
  assert.deepEqual(model.metadata.unsupportedPropertyGroups, []);
  assert.equal(model.metadata.displayPropertyMismatchCount, 0);
  assert.equal(model.metadata.mixedTextureFaceCount, 0);

  // Mesh layout.
  assert.deepEqual(model.meshes.map(m => m.name), [
    'MaterialTriangle#1', 'PureBeam#2', 'PureBeam#3', 'CappedLattice#4',
    'SlicedInline#5', 'SlicedRef#6', 'ExternalSliced#7', 'ExternalPart#8', 'MaterialTriangle#9'
  ]);

  // ----- Materials -----
  assert.equal(model.metadata.materialCount, 14);
  assert.deepEqual(Object.keys(model.materials), [
    'MetalRed', 'Green',
    'color_20_0_FF0000FF', 'color_20_1_0000FFFF', 'color_20_2_FFFFFF80',
    'composite_30_0', 'composite_30_1',
    'texture_40_0', 'texture_40_1', 'texture_40_2', 'texture_40_3',
    'multi_50_0', 'multi_50_1', 'multi_51_0'
  ]);
  assert.equal(model.metadata.materialGroups.length, 6);
  assert.equal(model.metadata.textureCount, 2);
  const checkerSummary = model.metadata.textures.find(t => t.id === 5);
  assert.equal(checkerSummary.resolvedPath, '3D/Textures/checker.png');
  assert.equal(checkerSummary.byteLength, 66);
  assert.equal(checkerSummary.loaded, true);
  assert.equal(checkerSummary.fromArchive, true);
  assert.equal(checkerSummary.missing, false);
  assert.equal(checkerSummary.decoded, false, '旧夹具 1x1 PNG CRC 损坏，应记录解码错误而不是抛错');
  assert.match(checkerSummary.decodeError, /CRC|PNG/i);
  assert.equal(model.metadata.textureDecodeErrors.length, 2);
  const metalSummary = model.metadata.textures.find(t => t.id === 6);
  assert.equal(metalSummary.resolvedPath, '3D/Textures/metal.jpg');
  assert.equal(metalSummary.path, 'Textures/metal.jpg');
  assert.equal(metalSummary.decoded, false);

  const PNG_BYTES = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489' +
    '0000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082',
    'hex'
  );
  const JPG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);

  // Basematerials + metallic display properties.
  const metalRed = model.materials.MetalRed;
  assertVec3Close(metalRed.diffuse, [1, 0, 0], 1e-5, 'MetalRed diffuse');
  assertClose(metalRed.opacity, 128 / 255, 1e-5, 'MetalRed opacity');
  assert.equal(metalRed.metallic, 0.8);
  assert.equal(metalRed.roughness, 0.25);
  assert.equal(metalRed.displayProperties.kind, 'pbmetallicdisplayproperties');
  assert.equal(metalRed.displayProperties.id, 200);
  assert.equal(metalRed.displayProperties.name, 'MetalRed');
  const green = model.materials.Green;
  assert.equal(green.metallic, 0);
  assert.equal(green.roughness, 0.9);
  assert.equal(green.displayProperties.name, 'MatteGreen');

  // Colorgroup + specular display properties.
  const color0 = model.materials.color_20_0_FF0000FF;
  assertVec3Close(color0.specular, [0x33 / 255, 0x66 / 255, 0x99 / 255], 1e-5, 'color0 specular');
  assertClose(color0.roughness, 0.25, 1e-5, 'color0 roughness = 1 - glossiness');
  assert.equal(color0.displayProperties.kind, 'pbspeculardisplayproperties');
  assert.equal(color0.displayProperties.glossiness, 0.75);
  assert.equal(color0.displayProperties.specularColor, '#336699FF');
  const color1 = model.materials.color_20_1_0000FFFF;
  assertVec3Close(color1.specular, [0x38 / 255, 0x38 / 255, 0x38 / 255], 1e-5, 'default specular #383838');
  assertClose(color1.roughness, 0.5, 1e-5, 'color1 roughness');
  const color2 = model.materials.color_20_2_FFFFFF80;
  assertClose(color2.opacity, 128 / 255, 1e-5, 'color2 alpha');
  assertClose(color2.roughness, 0.8, 1e-5, 'color2 roughness');

  // Compositematerials: linear RGB mixing with normalized weights; zero sum => equal weights.
  {
    const a = 128 / 255;
    const lr = srgbToLinear(1) * 0.25 + srgbToLinear(0) * 0.75;
    const lg = srgbToLinear(0) * 0.25 + srgbToLinear(1) * 0.75;
    const expected = [linearToSrgb(lr), linearToSrgb(lg), 0];
    const composite0 = model.materials.composite_30_0;
    assertVec3Close(composite0.diffuse, expected, 1e-5, 'composite_30_0 diffuse');
    assertClose(composite0.opacity, a * 0.25 + 1 * 0.75, 1e-5, 'composite_30_0 opacity');
    assert.deepEqual(composite0.composite.matindices, [0, 1]);
    assert.deepEqual(composite0.composite.weights, [0.25, 0.75]);
    assert.deepEqual(composite0.composite.components.map(c => c.baseMaterialName), ['MetalRed', 'Green']);
    assert.equal(composite0.composite.components[0].colorHex, '#FF000080');

    const half = 0.5;
    const composite1 = model.materials.composite_30_1;
    assertVec3Close(composite1.diffuse, [linearToSrgb(half), linearToSrgb(half), 0], 1e-5, 'composite_30_1 diffuse');
    assertClose(composite1.opacity, (a + 1) / 2, 1e-5, 'composite_30_1 opacity');
    assert.deepEqual(composite1.composite.weights, [0.5, 0.5]);
  }

  // texture2dgroup + texture2d (embedded bytes, tile styles, filter, content type) + textured display properties.
  const texMat = model.materials.texture_40_0;
  assertVec3Close(texMat.diffuse, [1, 1, 1], 1e-5, 'texture material diffuse');
  assert.equal(texMat.opacity, 1);
  assert.equal(texMat.diffuseMap.file, '3D/Textures/checker.png');
  assert.ok(texMat.diffuseMap.embeddedContent instanceof Uint8Array);
  assert.deepEqual(Buffer.from(texMat.diffuseMap.embeddedContent), PNG_BYTES);
  assert.equal(texMat.diffuseMap.contentType, 'image/png');
  assert.equal(texMat.diffuseMap.tileStyleU, 'mirror');
  assert.equal(texMat.diffuseMap.tileStyleV, 'clamp');
  assert.equal(texMat.diffuseMap.filter, 'nearest');
  assert.equal(texMat.diffuseMap.wrapModeU, 'mirror');
  assert.equal(texMat.diffuseMap.wrapModeV, 'clamp');
  assert.equal(texMat.diffuseMap.options.clamp, true);
  assert.equal(texMat.diffuseMap.options.filter, 'nearest');
  assert.equal(texMat.diffuseMap.options.tileStyleU, 'mirror');
  assert.equal(texMat.displayProperties.kind, 'pbmetallictexturedisplayproperties');
  assert.equal(texMat.displayProperties.baseColorFactor, '#CCCCCCFF');
  assert.equal(texMat.displayProperties.metallicFactor, 0.9);
  assert.equal(texMat.displayProperties.roughnessFactor, 0.4);
  assert.equal(texMat.metallicMap.file, '3D/Textures/metal.jpg');
  assert.deepEqual(Buffer.from(texMat.metallicMap.embeddedContent), JPG_BYTES);
  assert.equal(texMat.roughnessMap.file, '3D/Textures/metal.jpg');
  assert.equal(texMat.textures.length, 3);
  // All texture2dgroup entries share the single textured display property.
  assert.equal(model.materials.texture_40_3.displayProperties.name, 'BrushedMetal');

  // Multiproperties: mix / multiply blending in linear RGB, layer metadata, diffuse map selection.
  {
    const mix = model.materials.multi_50_0;
    assertVec3Close(mix.diffuse, [1, 0, 0], 1e-5, 'multi_50_0 diffuse');
    assertClose(mix.opacity, 1, 1e-5, 'multi_50_0 opacity');
    assert.equal(mix.diffuseMap.file, '3D/Textures/checker.png');
    assert.deepEqual(mix.multiProperties.pids, [10, 20, 40]);
    assert.deepEqual(mix.multiProperties.blendMethods, ['mix', 'multiply']);
    assert.deepEqual(mix.multiProperties.pindices, [0, 0, 0]);
    assert.deepEqual(mix.multiProperties.layers.map(l => l.materialName), ['MetalRed', 'color_20_0_FF0000FF', 'texture_40_0']);
    assert.deepEqual(mix.multiProperties.layers[2].texture, {
      file: '3D/Textures/checker.png', textureId: 5, groupId: 40, coordIndex: 0, u: 0, v: 0
    });

    const mix2 = model.materials.multi_50_1;
    assertVec3Close(mix2.diffuse, [0, 0, 1], 1e-5, 'multi_50_1 diffuse');
    assert.equal(mix2.diffuseMap.file, '3D/Textures/checker.png');
    assert.deepEqual(mix2.multiProperties.layers[2].texture, {
      file: '3D/Textures/checker.png', textureId: 5, groupId: 40, coordIndex: 1, u: 1, v: 0
    });

    const mul = model.materials.multi_51_0;
    assertVec3Close(mul.diffuse, [0, 0, 0], 1e-5, 'multiply red*blue => black');
    assertClose(mul.opacity, 128 / 255, 1e-5, 'multiply alpha');
    assert.equal(mul.diffuseMap, undefined);
    assert.deepEqual(mul.multiProperties.blendMethods, ['multiply']);
    assert.deepEqual(mul.multiProperties.layers.map(l => l.materialName), ['MetalRed', 'color_20_1_0000FFFF']);
  }

  // Mesh 0 faces: composite / texture / multiproperties / multiply / colorgroup gradient.
  const matMesh = model.meshes[0];
  assert.equal(matMesh.faces.length, 5);
  assert.equal(matMesh.faces[0].material, 'composite_30_0');
  assert.deepEqual(Array.from(matMesh.faces[0].colorIndices), [0, 1, 2]);
  assert.equal(matMesh.faces[1].material, 'texture_40_0');
  assert.equal(matMesh.faces[1].map, '3D/Textures/checker.png');
  assert.deepEqual(Array.from(matMesh.faces[1].textureIndices), [0, 1, 2]);
  assert.equal(matMesh.faces[1].colorIndices, undefined);
  assert.equal(matMesh.faces[2].material, 'multi_50_0');
  assert.equal(matMesh.faces[2].map, '3D/Textures/checker.png');
  assert.deepEqual(Array.from(matMesh.faces[2].textureIndices), [0, 0, 0]);
  assert.equal(matMesh.faces[2].colorIndices, undefined);
  assert.equal(matMesh.faces[3].material, 'multi_51_0');
  assert.equal(matMesh.faces[3].map, undefined);
  assert.deepEqual(Array.from(matMesh.faces[3].colorIndices), [3, 4, 5]);
  assert.equal(matMesh.faces[4].material, 'color_20_2_FFFFFF80');
  assert.deepEqual(Array.from(matMesh.faces[4].colorIndices), [6, 7, 8]);
  assert.deepEqual(Array.from(matMesh.textureCoordinates), [0, 0, 1, 0, 1, 1, 0, 1]);
  assert.equal(matMesh.colors.length, 9 * 3);
  assert.equal(matMesh.colorAlphas.length, 9);
  const compColor = model.materials.composite_30_0.diffuse;
  assertArrayClose(Array.from(matMesh.colors.slice(0, 3)), [compColor.x, compColor.y, compColor.z], 1e-5, 'composite vertex color');
  assertArrayClose(Array.from(matMesh.colors.slice(9, 12)), [0, 0, 0], 1e-5, 'multiply vertex color');
  assertArrayClose(Array.from(matMesh.colors.slice(18, 27)), [1, 1, 1, 1, 0, 0, 0, 0, 1], 1e-5, 'colorgroup gradient colors');
  assertArrayClose(Array.from(matMesh.colorAlphas.slice(6, 9)), [128 / 255, 1, 1], 1e-5, 'colorgroup gradient alphas');

  // ----- Beam Lattice -----
  assert.equal(model.metadata.beamLatticeCount, 2);
  const pureBeam = model.meshes[1];
  // precision=0.001, r=1 => 自适应径向分段 ceil(pi / acos(0.999)) = 71；butt 两端帽各 71 三角，侧面 142。
  assert.equal(pureBeam.faces.length, 284);
  assert.equal(pureBeam.lines.length, 0);
  assertClose(computeSignedVolume(pureBeam), 71 * 0.5 * Math.sin((Math.PI * 2) / 71) * 2, 1e-3, '71 段 butt 圆柱体积');
  const pureBounds = meshBounds(pureBeam);
  assertArrayClose(pureBounds.min, [-1, -1, 0], 2e-3, 'PureBeam min');
  assertArrayClose(pureBounds.max, [1, 1, 2], 2e-3, 'PureBeam max');
  assert.equal(pureBeam.beamLattices.length, 1);
  const pureMeta = model.metadata.beamLattices.find(b => b.objectName === 'PureBeam');
  assert.equal(pureMeta.minlength, 0.5);
  assert.equal(pureMeta.radius, 1);
  assert.equal(pureMeta.precision, 0.001);
  assert.equal(pureMeta.cap, 'butt');
  assert.equal(pureMeta.clippingmode, 'none');
  assert.equal(pureMeta.extraAttributes.class, 'test-class');
  assert.equal(pureMeta.beams.length, 2);
  assert.equal(pureMeta.beams[0].skipped, false);
  assertClose(pureMeta.beams[0].length, 2, 1e-6);
  assert.equal(pureMeta.beams[1].skipped, true, '短于 minlength 的 beam 被忽略几何但保留元数据');
  assert.equal(pureMeta.geometry.beamCount, 1);
  assert.equal(pureMeta.geometry.skippedShortBeamCount, 1);
  assert.equal(pureMeta.geometry.radialSegments, 71);
  assert.equal(pureMeta.geometry.sphereRings, 0);
  assert.equal(pureMeta.geometry.hemisphereRings, 0);
  assert.equal(pureMeta.geometry.triangleCount, 284);
  assert.equal(pureMeta.geometry.vertexCount, 144);
  assert.equal(pureMeta.geometry.beamTriangleCount, 284);
  assert.equal(pureMeta.geometry.ballTriangleCount, 0);
  assert.equal(pureMeta.geometry.mode, 'triangulated');
  assert.equal(pureMeta.geometry.tessellation.adaptive, true);
  assert.equal(pureMeta.geometry.tessellation.precisionMode, 'attribute');
  assert.equal(pureMeta.geometry.tessellation.precision, 0.001);

  // Mirrored/scaled build instance: winding fixed (positive volume), radii scaled by matrix.
  const mirroredBeam = model.meshes[2];
  assert.equal(mirroredBeam.faces.length, 284);
  assertClose(computeSignedVolume(mirroredBeam), 71 * 0.5 * Math.sin((Math.PI * 2) / 71) * 2 * 8, 1e-2, '镜像+2x 缩放后体积为原体积×8 且绕序为正');
  const mirrorBounds = meshBounds(mirroredBeam);
  assertArrayClose(mirrorBounds.min, [8, -2, 0], 4e-3, 'mirrored beam min');
  assertArrayClose(mirrorBounds.max, [12, 2, 4], 4e-3, 'mirrored beam max');
  assert.notStrictEqual(pureBeam.vertices, mirroredBeam.vertices);
  assert.notStrictEqual(pureBeam.faces[0].vertexIndices, mirroredBeam.faces[0].vertexIndices);
  assert.equal(mirroredBeam.beamLattices.length, 1);
  assert.equal(mirroredBeam.uuid, 'eeeeeeee-0000-4000-8000-000000000003');
  assert.equal(mirroredBeam.buildItem.uuid, 'eeeeeeee-0000-4000-8000-000000000003');

  // Capped lattice: butt + sphere + hemisphere caps, mixed balls, beamset metadata.
  const capped = model.meshes[3];
  // 默认相对弦高 0.02*r：径向 16 段、整球 8 环、半球 4 环。
  // beam0: 32 side + 16 butt + 112 hemisphere(sphere cap 不重叠，等同半球并集外表面) = 160
  // beam1: 32 side + 2 * 112 hemisphere = 256
  // balls: 2 * 224 = 448
  assert.equal(capped.faces.length, 160 + 256 + 448);
  assert.equal(capped.faces.length, 864);
  assert.ok(computeSignedVolume(capped) > 0, 'CappedLattice signed volume 应 > 0');
  const cappedMeta = model.metadata.beamLattices.find(b => b.objectName === 'CappedLattice');
  assert.equal(cappedMeta.cap, 'hemisphere');
  assert.equal(cappedMeta.ballmode, 'mixed');
  assert.equal(cappedMeta.ballradius, 0.3);
  assert.equal(cappedMeta.beams[0].cap1, 'butt');
  assert.equal(cappedMeta.beams[0].cap2, 'sphere');
  assertClose(cappedMeta.beams[0].r2, 0.25, 1e-6);
  assert.equal(cappedMeta.beams[0].extraAttributes.custom, 'beam-extra');
  assert.equal(cappedMeta.beams[1].r2, 0.4, 'r2 省略时默认为 r1');
  assert.equal(cappedMeta.beams[1].cap1, 'hemisphere');
  assert.equal(cappedMeta.balls.length, 2);
  assertClose(cappedMeta.balls[1].r, 0.3, 1e-6);
  assert.equal(cappedMeta.beamsets.length, 1);
  const beamset = cappedMeta.beamsets[0];
  assert.equal(beamset.name, 'Primary');
  assert.equal(beamset.identifier, 'set-a');
  assert.deepEqual(beamset.refs, [0, 1], '重复 ref 应被忽略');
  assert.deepEqual(beamset.ballRefs, [0]);
  assert.equal(beamset.attributes.radii, '0.5');
  assert.equal(beamset.attributes.angles, '15');
  assert.equal(beamset.attributes.representation, 'mesh');
  assert.equal(beamset.attributes.ballmode, 'mixed');
  assert.equal(beamset.attributes.fixed, 'true');
  assert.equal(beamset.attributes.ballradius, '0.3');
  assert.deepEqual(cappedMeta.geometry, {
    mode: 'triangulated', radialSegments: 16, sphereRings: 8, hemisphereRings: 4,
    beamCount: 2, ballCount: 2, skippedShortBeamCount: 0,
    triangleCount: 864, vertexCount: 440, beamTriangleCount: 416, ballTriangleCount: 448,
    tessellation: {
      adaptive: true, precisionMode: 'relative', relativePrecisionRatio: 0.02,
      minRadialSegments: 6, maxRadialSegments: 256
    }
  });
  assert.equal(capped.beamLattices.length, 1);
  assert.equal(capped.beamLattices[0].geometry.triangleCount, 864);

  // ----- Slice Extension -----
  assert.equal(model.metadata.sliceObjectCount, 3);
  assert.equal(model.metadata.sliceLineCount, 10);
  assert.equal(model.metadata.sliceFillTriangleCount, 4);
  assert.equal(model.metadata.sliceFillArea, 5);
  const sliceByName = new Map(model.metadata.sliceObjects.map(s => [s.objectName, s]));
  {
    // Inline stack + build item planar translation (10,20,0): slice z = ztop (0.2).
    const slicedInline = model.meshes[4];
    assert.equal(slicedInline.faces.length, 3, '1 core 三角 + 2 个填充三角（2x2 方块）');
    assert.equal(slicedInline.vertices.length / 4, 11, '3 core + 4 slice 轮廓顶点 + 4 填充顶点');
    assert.deepEqual(slicedInline.lines, [[3, 4], [4, 5], [5, 6], [6, 3]]);
    for (const [index, expected] of [[3, [10, 20, 0.2]], [4, [12, 20, 0.2]], [5, [12, 22, 0.2]], [6, [10, 22, 0.2]]]) {
      assertArrayClose(Array.from(slicedInline.vertices.slice(index * 4, index * 4 + 4)), [...expected, 1], 1e-5, `SlicedInline vertex ${index}`);
    }
    assert.equal(slicedInline.colors.length, 9 * 3, 'core 三角 + 2 个填充三角（各 3 角）颜色');
    // 填充三角形位于 ztop 平面，并随 build item 平移 (10,20)。
    for (const face of slicedInline.faces.slice(1)) {
      for (const vi of face.vertexIndices) {
        assertClose(slicedInline.vertices[vi * 4 + 2], 0.2, 1e-5, 'slice fill ztop');
        assert.ok(slicedInline.vertices[vi * 4] >= 10 && slicedInline.vertices[vi * 4] <= 12);
        assert.ok(slicedInline.vertices[vi * 4 + 1] >= 20 && slicedInline.vertices[vi * 4 + 1] <= 22);
      }
    }
    assert.equal(slicedInline.faces[1].material, 'color_20_0_FF0000FF');
    assert.ok(slicedInline.faces[1].colorIndices instanceof Uint32Array);
    const meta = sliceByName.get('SlicedInline');
    assert.equal(meta.partPath, '3D/3dmodel.model');
    assert.equal(meta.targetPartPath, '3D/3dmodel.model');
    assert.equal(meta.stackId, 3);
    assert.equal(meta.meshResolution, 'lowres');
    assert.equal(meta.zBottom, 0.1);
    assert.equal(meta.slices.length, 1);
    assert.equal(meta.slices[0].ztop, 0.2);
    assert.equal(meta.slices[0].vertices.length, 4);
    assert.equal(meta.slices[0].polygons[0].startv, 0);
    assert.deepEqual(meta.slices[0].polygons[0].segments.map(s => s.v2), [1, 2, 3, 0]);
    assert.equal(meta.segmentMaterials.length, 4);
    assert.deepEqual(meta.segmentMaterials.map(m => m.material), [
      'color_20_0_FF0000FF', 'color_20_1_0000FFFF', 'color_20_2_FFFFFF80', 'color_20_0_FF0000FF'
    ]);
    assert.equal(meta.filledTriangleCount, 2);
    assertClose(meta.fillArea, 4, 1e-6, 'SlicedInline 填充面积');
    assert.equal(meta.fillMethod, 'earcut');
    assert.equal(meta.fillEnabled, true);
    assert.equal(meta.sliceFillStats.length, 1);
    assert.equal(meta.sliceFillStats[0].method, 'earcut');
    assert.equal(meta.sliceFillStats[0].triangleCount, 2);
    assert.equal(meta.lineProperties.length, 4);
    assert.equal(meta.lineProperties[0].gradient, true, 'p1=0 p2=1 形成渐变');
    assert.equal(meta.lineProperties[0].p1Color, '#FF0000FF');
    assert.equal(meta.lineProperties[0].p2Color, '#0000FFFF');
    assert.equal(meta.lineProperties[0].interpolation, 'linear');
    assert.deepEqual(meta.lineProperties[0].colorStops.map(s => [s.t, s.color]), [[0, '#FF0000FF'], [1, '#0000FFFF']]);
    assert.equal(slicedInline.lineProperties.length, 4);
    assert.equal(slicedInline.slices.length, 1);
    assert.equal(slicedInline.slices[0].objectName, 'SlicedInline');

    // Root sliceref -> /2D/slices.model stack 2, + item z translation 5 => z = 3.5 + 5.
    const slicedRef = model.meshes[5];
    assert.equal(slicedRef.faces.length, 2, '1 core 三角 + 1 个填充三角');
    assert.equal(slicedRef.vertices.length / 4, 9, '3 core + 3 slice 轮廓顶点 + 3 填充顶点');
    assert.equal(slicedRef.lines.length, 3);
    assert.equal(slicedRef.lines[0].length, 2);
    for (const [index, vertexIndex] of [[3, 0], [4, 1], [5, 2]]) {
      const src = [[[0, 0]], [[1, 0]], [[1, 1]]][vertexIndex][0];
      assertArrayClose(Array.from(slicedRef.vertices.slice(index * 4, index * 4 + 4)), [src[0], src[1], 8.5, 1], 1e-5, `SlicedRef vertex ${index}`);
    }
    const refMeta = sliceByName.get('SlicedRef');
    assert.equal(refMeta.stackId, 4);
    assert.equal(refMeta.zBottom, 0.2);
    assert.equal(refMeta.slices[0].ztop, 3.5);
    assert.equal(refMeta.filledTriangleCount, 1);
    assertClose(refMeta.fillArea, 0.5, 1e-6, 'SlicedRef 填充面积');
    assert.equal(refMeta.fillMethod, 'earcut');
    assert.deepEqual(refMeta.sourceSliceRefs, [{ partPath: '2D/slices.model', stackId: 2, sliceCount: 1, zBottom: 3 }]);

    // Object-level s:slicepath direct reference + planar XY scale 2.
    const external = model.meshes[6];
    assert.equal(external.faces.length, 2, '1 core 三角 + 1 个填充三角');
    assert.equal(external.vertices.length / 4, 9);
    assert.equal(external.lines.length, 3);
    for (const [index, expected] of [[3, [0, 0, 3.5]], [4, [2, 0, 3.5]], [5, [2, 2, 3.5]]]) {
      assertArrayClose(Array.from(external.vertices.slice(index * 4, index * 4 + 4)), [...expected, 1], 1e-5, `ExternalSliced vertex ${index}`);
    }
    const extMeta = sliceByName.get('ExternalSliced');
    assert.equal(extMeta.partPath, '3D/3dmodel.model');
    assert.equal(extMeta.targetPartPath, '2D/slices.model');
    assert.equal(extMeta.slicePath, '/2D/slices.model');
    assert.equal(extMeta.stackId, 2);
    assert.equal(extMeta.zBottom, 3);
    assert.equal(extMeta.meshResolution, 'fullres');
    assert.equal(extMeta.lineCount, 3);
    assert.equal(extMeta.filledTriangleCount, 1);
    assertClose(extMeta.fillArea, 0.5, 1e-6, 'ExternalSliced 填充面积（源坐标）');
  }

  // ----- Production extension -----
  assert.equal(model.metadata.production.buildUuid, 'dddddddd-0000-4000-8000-000000000001');
  const production = model.metadata.production;
  assert.equal(production.items.length, 9);
  assert.equal(production.items[0].uuid, 'eeeeeeee-0000-4000-8000-000000000001');
  assert.equal(production.items[0].objectId, 120);
  assert.equal(production.items[7].path, '/Parts/extra.model');
  assert.equal(production.items[7].uuid, 'eeeeeeee-0000-4000-8000-000000000008');
  const prodObject = production.objects.find(o => o.objectId === 120 && o.partPath === '3D/3dmodel.model');
  assert.equal(prodObject.uuid, 'aaaaaaaa-0000-4000-8000-000000000001');
  assert.equal(prodObject.type, 'model');
  const prodExternal = production.objects.find(o => o.partPath === 'Parts/extra.model');
  assert.equal(prodExternal.uuid, 'ffffffff-0000-4000-8000-000000000001');
  assert.deepEqual(production.components.slice(0, 2).map(c => ({
    objectId: c.objectId, index: c.index, targetObjectId: c.targetObjectId, path: c.path, uuid: c.uuid
  })), [
    { objectId: 121, index: 0, targetObjectId: 120, path: undefined, uuid: 'bbbbbbbb-0000-4000-8000-000000000001' },
    { objectId: 121, index: 1, targetObjectId: 5, path: '/Parts/extra.model', uuid: 'bbbbbbbb-0000-4000-8000-000000000002' }
  ]);
  assert.deepEqual(production.alternatives, [{
    partPath: '3D/3dmodel.model', objectId: 121, index: 0, targetObjectId: 120,
    uuid: 'cccccccc-0000-4000-8000-000000000001', path: '/3D/3dmodel.model', modelResolution: 'fullres'
  }]);
  assert.equal(production.alternativeSelections.length, 1);
  assert.equal(production.alternativeSelections[0].decision, 'selected');
  assert.equal(production.alternativeSelections[0].selectedKind, 'alternative');
  assert.equal(production.alternativeSelections[0].objectId, 121);
  assert.equal(production.alternativeSelections[0].selectedObjectId, 120);
  assert.equal(production.alternativeSelections[0].alternativeIndex, 0);
  assert.equal(production.alternativeSelections[0].modelResolution, 'fullres');
  assert.equal(model.metadata.alternativeSelectionCount, 1);
  assert.equal(model.meshes[0].uuid, 'eeeeeeee-0000-4000-8000-000000000001');
  assert.equal(model.meshes[0].buildItem.objectUuid, 'aaaaaaaa-0000-4000-8000-000000000001');
  assert.equal(model.meshes[7].buildItem.path, '/Parts/extra.model');
  assert.equal(model.meshes[8].buildItem.uuid, 'eeeeeeee-0000-4000-8000-000000000009');

  // Default alternatives selection replaces Assembly (121) by fullres alternative MaterialTriangle (120).
  const externalDirect = model.meshes[7];
  assert.equal(externalDirect.faces.length, 1);
  const assembly = model.meshes[8];
  assert.equal(assembly.name, 'MaterialTriangle#9');
  assert.equal(assembly.faces.length, 5);
  assert.equal(assembly.vertices.length / 4, 3);
  assert.deepEqual(assembly.faces[1].textureIndices, Uint32Array.of(0, 1, 2));
  assert.equal(assembly.faces[1].map, '3D/Textures/checker.png');
  assert.equal(assembly.textureCoordinates.length, 8);
  assert.equal(assembly.colors.length, 9 * 3);
  assert.equal(assembly.buildItem.objectId, 121);
  assert.equal(assembly.buildItem.resolvedObjectId, 120);
  assert.equal(assembly.buildItem.selectedKind, 'alternative');
  assert.equal(assembly.buildItem.alternativeIndex, 0);
  assert.equal(assembly.buildItem.modelResolution, 'fullres');
  assert.equal(assembly.modelResolution, 'fullres');
  assertArrayClose(Array.from(externalDirect.vertices.slice(0, 4)), [3, 4, 0, 1], 1e-5, 'external build item vertex 0');

  // useAlternatives=false: 保留旧行为（组件展开 + 外部 component 合并，UV/颜色/面跨 leaf 保留）。
  const noAlt = loader.parse(fixture, { useAlternatives: false });
  const legacyAssembly = noAlt.meshes[8];
  assert.equal(legacyAssembly.name, 'Assembly#9');
  assert.equal(legacyAssembly.faces.length, 6);
  assert.equal(legacyAssembly.vertices.length / 4, 6);
  assert.deepEqual(legacyAssembly.faces[1].textureIndices, Uint32Array.of(0, 1, 2));
  assert.equal(legacyAssembly.faces[1].map, '3D/Textures/checker.png');
  assert.equal(legacyAssembly.faces[5].textureIndices.length, 0);
  assert.equal(legacyAssembly.textureCoordinates.length, 8);
  assert.equal(legacyAssembly.colors.length, 9 * 3);
  assertArrayClose(Array.from(legacyAssembly.vertices.slice(3 * 4, 4 * 4)), [5, 0, 0, 1], 1e-5, 'Assembly external vertex 0');
  assert.equal(noAlt.metadata.alternativeSelectionCount, 0);
}

// ===========================================================================
// 2. Texture missing / resources / data URI / load()
// ===========================================================================
{
  const makeTextureModel = (path, extra = '') => makeModelXml({
    resources: `<m:texture2d id="10" path="${path}" contenttype="image/png" />`
      + '<m:texture2dgroup id="11" texid="10"><m:tex2coord u="0" v="0" /><m:tex2coord u="1" v="0" /><m:tex2coord u="0" v="1" /></m:texture2dgroup>'
      + extra
      + triObject(1, 'TexTri', { attrs: 'pid="11" pindex="0"', triangles: ['<triangle v1="0" v2="1" v3="2" p1="0" p2="1" p3="2"/>'] }),
    build: '<build><item objectid="1"/></build>'
  });

  const missing = loader.parse(zip3mf(makeTextureModel('/3D/Textures/missing.png')));
  const missingMat = missing.materials.texture_11_0;
  assert.equal(missingMat.diffuseMap.file, '3D/Textures/missing.png');
  assert.equal(missingMat.diffuseMap.embeddedContent, undefined);
  assert.deepEqual(missing.metadata.missingTextureParts, [{
    partPath: '3D/3dmodel.model', textureId: 10, path: '/3D/Textures/missing.png', resolvedPath: '3D/Textures/missing.png'
  }]);
  assert.equal(missing.metadata.textures[0].missing, true);
  assert.equal(missing.metadata.textures[0].loaded, false);
  assert.equal(missing.metadata.textures[0].byteLength, null);
  assert.deepEqual(Array.from(missing.meshes[0].textureCoordinates), [0, 0, 1, 0, 0, 1]);
  assert.deepEqual(Array.from(missing.meshes[0].faces[0].textureIndices), [0, 1, 2]);

  // Missing archive entry can be supplied via options.resources / resolveResource.
  const suppliedBytes = new Uint8Array([9, 8, 7, 6]);
  const supplied = loader.parse(zip3mf(makeTextureModel('/3D/Textures/missing.png')), {
    resources: { '3D/Textures/missing.png': suppliedBytes }
  });
  assert.deepEqual(Array.from(supplied.materials.texture_11_0.diffuseMap.embeddedContent), [9, 8, 7, 6]);
  assert.deepEqual(supplied.metadata.missingTextureParts, []);
  assert.equal(supplied.metadata.textures[0].missing, false);
  assert.equal(supplied.metadata.textures[0].loaded, true);
  assert.equal(supplied.metadata.textures[0].fromArchive, false);

  const dataUriModel = loader.parse(zip3mf(makeTextureModel('data:image/png;base64,AQID')));
  assert.deepEqual(Array.from(dataUriModel.materials.texture_11_0.diffuseMap.embeddedContent), [1, 2, 3]);
  assert.equal(dataUriModel.materials.texture_11_0.diffuseMap.file, 'data:image/png;base64,AQID');

  // Relative path normalization: from 3D/3dmodel.model "Textures/../Textures/x.png" => 3D/Textures/x.png.
  const relative = loader.parse(zip3mf(makeTextureModel('Textures/sub/../rel.png'), [
    { name: '3D/Textures/rel.png', data: new Uint8Array([5, 4, 3]), method: 0 }
  ]));
  assert.equal(relative.materials.texture_11_0.diffuseMap.file, '3D/Textures/rel.png');
  assert.deepEqual(Array.from(relative.materials.texture_11_0.diffuseMap.embeddedContent), [5, 4, 3]);

  // 外部纹理回退的相对资源基准必须是主文件实际 URL（baseUrl + 相对子路径）。
  {
    const externalZip = zip3mf(makeTextureModel('/3D/Textures/external.png'));
    const externalBytes = new Uint8Array([7, 6, 5, 4]);
    const fetchCalls = [];
    const externalLoaded = await loader.load('models/ext-external.3mf', {
      baseUrl: 'https://cdn.example/assets/',
      fetch: async input => {
        fetchCalls.push(String(input));
        return new Response(externalZip, { status: 200 });
      },
      resources: { 'https://cdn.example/assets/models/3D/Textures/external.png': externalBytes }
    });
    assert.deepEqual(fetchCalls, ['https://cdn.example/assets/models/ext-external.3mf']);
    assert.deepEqual(Array.from(externalLoaded.materials.texture_11_0.diffuseMap.embeddedContent), Array.from(externalBytes));
    assert.deepEqual(externalLoaded.metadata.missingTextureParts, []);
    assert.equal(externalLoaded.metadata.baseUrl, 'https://cdn.example/assets/models/ext-external.3mf');
  }

  // load() + file-provided resources and signal.
  const fixture = readFileSync(join(FIXTURE_DIR, 'extensions-complete.3mf'));
  const calls = [];
  const loaded = await loader.load('models/ext.3mf', {
    baseUrl: 'https://cdn.example/assets/',
    fetch: async (input, init) => {
      calls.push({ input: String(input), init });
      return new Response(fixture, { status: 200 });
    }
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input, 'https://cdn.example/assets/models/ext.3mf');
  assert.equal(loaded.name, 'ext');
  assert.equal(loaded.metadata.sourceUrl, 'models/ext.3mf');
  assert.equal(loaded.metadata.baseUrl, 'https://cdn.example/assets/models/ext.3mf');
  assert.equal(loaded.meshes.length, 9);
  assert.equal(loaded.materials.texture_40_0.diffuseMap.embeddedContent.length, 66);

  const reason = new Error('3mf extension load aborted');
  const aborted = new AbortController();
  aborted.abort(reason);
  await assert.rejects(loader.load('x.3mf', { resources: { 'x.3mf': fixture }, signal: aborted.signal }), error => error === reason);
  assert.throws(() => loader.parse(fixture, { signal: aborted.signal }), error => error === reason, 'parse 应尊重预中止 signal');
}

// ===========================================================================
// 3. Materials: additional display properties, multiproperty UVs, errors
// ===========================================================================
{
  const png = new Uint8Array([1, 2, 3]);
  const xml = makeModelXml({
    resources: `
      <m:texture2d id="1" path="/3D/T/diff.png" contenttype="image/png" />
      <m:texture2d id="2" path="/3D/T/spec.jpg" contenttype="image/jpeg" />
      <m:texture2d id="3" path="/3D/T/gloss.png" contenttype="image/png" />
      <m:pbspeculartexturedisplayproperties id="4" name="SpecTex" speculartextureid="2" glossinesstextureid="3"
        diffusefactor="#808080" specularfactor="#AABBCC" glossinessfactor="0.6" />
      <m:translucentdisplayproperties id="6">
        <m:translucent name="Resin" attenuation="0.5 0.6 0.7" refractiveindex="1.3 1.3 1.3" roughness="0.1" />
      </m:translucentdisplayproperties>
      <m:texture2dgroup id="5" texid="1" displaypropertiesid="4">
        <m:tex2coord u="0" v="0" /><m:tex2coord u="1" v="0" /><m:tex2coord u="1" v="1" />
      </m:texture2dgroup>
      <m:multiproperties id="8" pids="5">
        <m:multi pindices="0" /><m:multi pindices="1" /><m:multi pindices="2" />
      </m:multiproperties>
      <basematerials id="7" displaypropertiesid="6">
        <base name="ResinBase" displaycolor="#102030" />
      </basematerials>
      ${triObject(9, 'DisplayAndUv', {
        attrs: 'pid="8" pindex="0"',
        triangles: [
          '<triangle v1="0" v2="1" v3="2" p1="0" p2="1" p3="2"/>',
          '<triangle v1="0" v2="1" v3="2" pid="5" p1="2" p2="2" p3="2"/>'
        ]
      })}
    `,
    build: '<build><item objectid="9"/></build>'
  });
  const model = loader.parse(zip3mf(xml), { resources: { '3D/T/diff.png': png } });
  const texMat = model.materials.texture_5_0;
  assert.equal(texMat.specularMap.file, '3D/T/spec.jpg');
  assert.equal(texMat.roughnessMap.file, '3D/T/gloss.png');
  assert.equal(texMat.displayProperties.kind, 'pbspeculartexturedisplayproperties');
  assert.equal(texMat.displayProperties.diffuseFactor, '#808080FF');
  assert.equal(texMat.displayProperties.specularFactor, '#AABBCCFF');
  assert.equal(texMat.displayProperties.glossinessFactor, 0.6);
  assert.deepEqual(Array.from(model.materials.texture_5_0.diffuseMap.embeddedContent), [1, 2, 3]);

  const resin = model.materials.ResinBase;
  assert.equal(resin.roughness, 0.1);
  assert.equal(resin.displayProperties.kind, 'translucentdisplayproperties');
  assert.deepEqual(resin.displayProperties.attenuation, [0.5, 0.6, 0.7]);
  assert.deepEqual(resin.displayProperties.refractiveIndex, [1.3, 1.3, 1.3]);

  // Multiproperties across different texture coordinates at triangle corners: [coord0, coord1, coord2].
  const mesh = model.meshes[0];
  assert.equal(mesh.faces[0].material, 'multi_8_0');
  assert.equal(mesh.faces[0].map, '3D/T/diff.png');
  assert.deepEqual(Array.from(mesh.faces[0].textureIndices), [0, 1, 2]);
  assert.equal(mesh.faces[0].colorIndices, undefined);
  // Direct texture2dgroup at index 2.
  assert.equal(mesh.faces[1].material, 'texture_5_2');
  assert.deepEqual(Array.from(mesh.faces[1].textureIndices), [2, 2, 2]);
  // missing spec/gloss textures were recorded without blocking.
  assert.deepEqual(model.metadata.missingTextureParts.map(m => m.resolvedPath).sort(), ['3D/T/gloss.png', '3D/T/spec.jpg']);
}

// ===========================================================================
// 4. Beam lattice: properties on beams, ballmode all, optional radius, component transform
// ===========================================================================
{
  const xml = makeModelXml({
    resources: `
      <m:colorgroup id="5"><m:color color="#FF0000FF" /><m:color color="#00FF00FF" /></m:colorgroup>
      <object id="1" name="BeamColored" pid="5" pindex="0">
        <mesh>
          <vertices>
            <vertex x="0" y="0" z="0" /><vertex x="0" y="0" z="2" />
            <vertex x="1" y="0" z="0" />
          </vertices>
          <b:beamlattice minlength="0.1" cap="butt" pid="5">
            <b:beams>
              <b:beam v1="0" v2="1" r1="0.5" p1="0" p2="1" />
              <b:beam v1="0" v2="2" r1="0.25" p1="1" />
            </b:beams>
          </b:beamlattice>
        </mesh>
      </object>
      <object id="2" name="BeamComponentAssembly">
        <components>
          <component objectid="1" transform="-1 0 0 0 1 0 0 0 1 0 0 0" />
        </components>
      </object>
      <object id="3" name="BallAll" type="model">
        <mesh>
          <vertices><vertex x="0" y="0" z="0" /><vertex x="0" y="0" z="1" /></vertices>
          <b:beamlattice radius="0.5" minlength="0.1" cap="butt" b2:ballmode="all" b2:ballradius="0.2">
            <b:beams><b:beam v1="0" v2="1" /></b:beams>
          </b:beamlattice>
        </mesh>
      </object>
    `,
    build: '<build><item objectid="1"/><item objectid="2"/><item objectid="3"/></build>'
  });
  const model = loader.parse(zip3mf(xml));
  assert.equal(model.meshes.length, 3);
  const colored = model.meshes[0];
  // 默认自适应相对弦高 2%：径向 16 段；2 beams * (32 side + 2 butt caps * 16) = 128 triangles.
  assert.equal(colored.faces.length, 128);
  assert.equal(colored.faces[0].material, 'color_5_0_FF0000FF');
  assert.equal(colored.faces[colored.faces.length - 1].material, 'color_5_1_00FF00FF');
  assert.deepEqual(Array.from(colored.faces[0].colorIndices), [0, 1, 2]);
  assertArrayClose(Array.from(colored.colors.slice(0, 3)), [1, 0, 0], 1e-5, 'beam0 color red');
  assertArrayClose(Array.from(colored.colors.slice(-3)), [0, 1, 0], 1e-5, 'beam1 color green');
  assert.equal(colored.colorAlphas.length, 128 * 3);
  assert.ok(computeSignedVolume(colored) > 0);
  // Component mirror clone: independent arrays, positive volume, mirrored geometry.
  const assembly = model.meshes[1];
  assert.equal(assembly.faces.length, 128);
  assert.ok(computeSignedVolume(assembly) > 0, 'component 镜像后 signed volume 应为正');
  assert.notStrictEqual(colored.vertices, assembly.vertices);
  assert.notStrictEqual(colored.faces[0].vertexIndices, assembly.faces[0].vertexIndices);
  const before = assembly.vertices[0];
  colored.vertices[0] = 12345;
  assert.equal(assembly.vertices[0], before, '实例之间不得共享顶点数组');
  assert.equal(assembly.beamLattices.length, 1);
  // ballmode=all: one beam (butt: 16 段 = 64 tris) + balls at both beam ends (2 * 224 = 448).
  const ballAll = model.meshes[2];
  assert.equal(ballAll.faces.length, 512);
  const ballMeta = model.metadata.beamLattices.find(b => b.objectName === 'BallAll');
  assert.equal(ballMeta.ballmode, 'all');
  assert.equal(ballMeta.balls.length, 2);
  assert.equal(ballMeta.balls[0].generated, true);
  assertClose(ballMeta.balls[0].r, 0.2, 1e-6);
  assert.equal(ballMeta.geometry.ballCount, 2);
  assert.equal(ballMeta.geometry.ballTriangleCount, 448);
  assert.equal(ballMeta.radius, 0.5);
  assert.equal(ballMeta.beams[0].r1, 0.5);

  // r2 without r1 must fail.
  const badBeam = makeModelXml({
    resources: `<object id="1" name="Bad"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="0" y="0" z="1"/></vertices>`
      + `<b:beamlattice minlength="0.1" radius="1"><b:beams><b:beam v1="0" v2="1" r2="0.5"/></b:beams></b:beamlattice></mesh></object>`,
    build: '<build><item objectid="1"/></build>'
  });
  assert.throws(() => loader.parse(zip3mf(badBeam)), /beam 定义了 r2 但没有 r1/i);
}

// ===========================================================================
// 5. Error cases: materials / beam / slice / required extensions
// ===========================================================================
{
  const expectError = (xml, pattern, label, opts) => {
    assert.throws(() => loader.parse(zip3mf(xml), opts), pattern, label);
  };
  const simpleObject = triObject(1, 'Tri');

  // Materials errors.
  expectError(makeModelXml({
    resources: '<m:colorgroup id="21"><m:color color="#FF0000FF"/></m:colorgroup>'
      + '<m:compositematerials id="30" matid="21" matindices="0"><m:composite values="1"/></m:compositematerials>',
    build: '<build/>'
  }), /matid=21 必须引用 <basematerials>/i, 'composite matid must be basematerials');
  expectError(makeModelXml({
    resources: '<basematerials id="10"><base name="A" displaycolor="#FF0000"/></basematerials>'
      + '<m:compositematerials id="30" matid="10" matindices="0 2"><m:composite values="1 1"/></m:compositematerials>',
    build: '<build/>'
  }), /matindices 索引越界: 2/i, 'composite matindices OOB');
  expectError(makeModelXml({
    resources: '<basematerials id="10"><base name="A" displaycolor="#FF0000"/></basematerials>'
      + '<m:compositematerials id="30" matid="10" matindices="0"><m:composite values="-1"/></m:compositematerials>',
    build: '<build/>'
  }), /composite values 不能为负数/i, 'composite negative value');
  expectError(makeModelXml({
    resources: '<m:multiproperties id="1" pids="2"><m:multi pindices="0"/></m:multiproperties>'
      + '<m:multiproperties id="2" pids="1"><m:multi pindices="0"/></m:multiproperties>',
    build: '<build/>'
  }), /不能引用另一个 multiproperties/i, 'nested multiproperties');
  expectError(makeModelXml({
    resources: '<m:colorgroup id="2"><m:color color="#FF0000FF"/></m:colorgroup>'
      + '<m:multiproperties id="1" pids="2" blendmethods="screen"><m:multi pindices="0"/></m:multiproperties>',
    build: '<build/>'
  }), /非法 blendmethods 值 "screen"/i, 'invalid blend method');
  expectError(makeModelXml({
    resources: '<m:colorgroup id="2"><m:color color="#FF0000FF"/><m:color color="#00FF00FF"/></m:colorgroup>'
      + '<m:multiproperties id="1" pids="2" blendmethods="mix mix"><m:multi pindices="0"/></m:multiproperties>',
    build: '<build/>'
  }), /blendmethods 数量 2 超过图层数减一/i, 'too many blend methods');
  expectError(makeModelXml({
    resources: '<m:colorgroup id="2"><m:color color="#FF0000FF"/></m:colorgroup>'
      + '<m:multiproperties id="1" pids="2"><m:multi pindices="5"/></m:multiproperties>',
    build: '<build/>'
  }), /pindices\[0\]=5 越界/i, 'multi pindices OOB');
  expectError(makeModelXml({
    resources: '<m:texture2d id="1" path="/T/a.png" contenttype="image/png"/>'
      + '<m:texture2dgroup id="2" texid="9"><m:tex2coord u="0" v="0"/></m:texture2dgroup>',
    build: '<build/>'
  }), /texture2dgroup texid=9 引用的 texture2d 不存在/i, 'texturegroup missing texture');
  expectError(makeModelXml({
    resources: '<m:texture2d id="1" path="/T/a.bmp" contenttype="image/bmp"/>',
    build: '<build/>'
  }), /不支持的 texture2d contenttype="image\/bmp"/i, 'invalid texture content type');
  expectError(makeModelXml({
    resources: '<m:texture2d id="1" path="/T/a.png" contenttype="image/png" tilestyleu="tile"/>',
    build: '<build/>'
  }), /非法 tilestyleu="tile"/i, 'invalid tile style');
  expectError(makeModelXml({
    resources: '<m:colorgroup id="2" displaypropertiesid="99"><m:color color="#FF0000FF"/></m:colorgroup>',
    build: '<build/>'
  }), /displaypropertiesid 引用的显示属性组 id=99/i, 'missing displaypropertiesid target');

  // Beam lattice errors.
  const beamWrap = (inner, attrs = 'minlength="0.1" radius="1"') => makeModelXml({
    resources: `<object id="1" name="BadBeam"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="0" y="0" z="1"/></vertices>`
      + `<b:beamlattice ${attrs}>${inner}</b:beamlattice></mesh></object>`,
    build: '<build><item objectid="1"/></build>'
  });
  expectError(beamWrap('<b:beams><b:beam v1="0" v2="0"/></b:beams>'), /beam 两端顶点索引必须互不相同/i, 'beam same vertex');
  expectError(beamWrap('<b:beams><b:beam v1="0" v2="5"/></b:beams>'), /v2 顶点索引越界: 5/i, 'beam vertex OOB');
  expectError(beamWrap(''), /beamlattice 缺少 <beams>/i, 'beamlattice missing beams');
  expectError(beamWrap('<b:beams><b:beam v1="0" v2="1"/></b:beams>', 'minlength="0.1" radius="1" ballmode="mixed"'), /ballmode="mixed" 时必须提供 ballradius/i, 'ballmode requires ballradius');
  expectError(beamWrap('<b:beams><b:beam v1="0" v2="1"/></b:beams><b:beamsets><b:beamset><b:ref index="4"/></b:beamset></b:beamsets>'), /ref index=4 越界/i, 'beamset ref OOB');
  expectError(beamWrap('<b:beams><b:beam v1="0" v2="1"/></b:beams>', 'minlength="0.1"'), /未定义 r1|未定义默认 radius/i, 'beam without radius and no lattice radius');

  // Slice errors.
  const sliceWrap = (resources, build = '<build/>') => makeModelXml({ resources, build });
  expectError(sliceWrap(`
    <s:slicestack id="1"><s:slice ztop="1"><s:vertices><s:vertex x="0" y="0"/><s:vertex x="1" y="0"/></s:vertices>
      <s:polygon startv="0"><s:segment v2="1"/></s:polygon></s:slice>
      <s:slice ztop="1"><s:vertices><s:vertex x="0" y="0"/><s:vertex x="1" y="0"/></s:vertices>
      <s:polygon startv="0"><s:segment v2="1"/></s:polygon></s:slice></s:slicestack>`),
  /slice\[1\] ztop=1 必须严格大于前一个 ztop=1/i, 'non-monotonic slice ztop');
  expectError(sliceWrap(`
    <s:slicestack id="1" zbottom="0">
      <s:slice ztop="1"/>
      <s:sliceref slicestackid="2" slicepath="/2D/other.model" />
    </s:slicestack>`), /slicestack 不能同时包含 <slice> 与 <sliceref>/i, 'slice and sliceref mixed');
  expectError(sliceWrap(`
    <s:slicestack id="1"><s:slice ztop="1"><s:vertices><s:vertex x="0" y="0"/><s:vertex x="1" y="0"/></s:vertices>
      <s:polygon startv="0"><s:segment v2="3"/></s:polygon></s:slice></s:slicestack>`),
  /v2 顶点索引越界: 3/i, 'slice segment v2 OOB');
  expectError(sliceWrap(`
    <s:slicestack id="1"><s:slice ztop="1"><s:vertices><s:vertex x="0" y="0"/><s:vertex x="1" y="0"/></s:vertices>
      <s:polygon startv="4"><s:segment v2="1"/></s:polygon></s:slice></s:slicestack>`),
  /startv 顶点索引越界: 4/i, 'slice polygon startv OOB');

  // Nested sliceref across parts is rejected.
  const sliceOuter = makeModelXml({
    namespaces: ALL_NS,
    resources: `<s:slicestack id="1" zbottom="0"><s:sliceref slicestackid="2" slicepath="/2D/mid.model" /></s:slicestack>`,
    build: '<build/>'
  });
  const sliceMid = makeModelXml({
    namespaces: `xmlns="${CORE_NS_URI}" xmlns:s="${SLICE_NS_URI}"`,
    resources: `<s:slicestack id="2" zbottom="0"><s:sliceref slicestackid="3" slicepath="/2D/inner.model" /></s:slicestack>`,
    build: '<build/>'
  });
  const sliceInner = makeModelXml({
    namespaces: `xmlns="${CORE_NS_URI}" xmlns:s="${SLICE_NS_URI}"`,
    resources: `<s:slicestack id="3" zbottom="0"><s:slice ztop="1"/></s:slicestack>`,
    build: '<build/>'
  });
  assert.throws(() => loader.parse(zip3mf(makeModelXml({
    resources: `<s:slicestack id="1" zbottom="0"><s:sliceref slicestackid="2" slicepath="/2D/mid.model" /></s:slicestack>`
      + `<object id="90" name="NestedSlice" s:slicestackid="1"><mesh>`
      + '<vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices>'
      + '<triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object>',
    build: '<build><item objectid="90"/></build>'
  }), [
    { name: '2D/mid.model', data: sliceMid, method: 8 },
    { name: '2D/inner.model', data: sliceInner, method: 8 }
  ])), /sliceref 不允许嵌套/i, 'nested sliceref rejected');

  // Relative external model part referenced from root model part directory.
  const relativePart = makeModelXml({
    namespaces: `xmlns="${CORE_NS_URI}"`,
    resources: triObject(5, 'RelPart'),
    build: null
  });
  const relativeRoot = makeModelXml({
    resources: '',
    build: '<build><item objectid="5" path="Parts/rel.model" transform="1 0 0 0 1 0 0 0 1 1 2 3"/></build>'
  });
  const relativeModel = loader.parse(zip3mf(relativeRoot, [
    { name: '3D/Parts/rel.model', data: relativePart, method: 8 }
  ]));
  assert.equal(relativeModel.metadata.externalModelParts[0], '3D/Parts/rel.model');
  assertArrayClose(Array.from(relativeModel.meshes[0].vertices.slice(0, 4)), [1, 2, 3, 1], 1e-5, 'relative p:path resolved from root part dir');
  assert.equal(relativeModel.meshes[0].name, 'RelPart');

  // Unknown required extension still rejected, including BeamLattice balls namespace support.
  expectError(makeModelXml({
    namespaces: `xmlns="${CORE_NS_URI}" xmlns:x="urn:example:unknown-ext"`,
    attributes: 'requiredextensions="x"',
    resources: simpleObject,
    build: '<build><item objectid="1"/></build>'
  }), /必需扩展前缀 "x".*urn:example:unknown-ext.*不受支持/i, 'unknown required extension rejected');
  const beamOnlyRequired = loader.parse(zip3mf(makeModelXml({
    namespaces: `xmlns="${CORE_NS_URI}" xmlns:b="${BEAM_NS_URI}"`,
    attributes: 'requiredextensions="b"',
    resources: `<object id="1" name="ReqBeam"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="0" y="0" z="1"/></vertices>`
      + '<b:beamlattice minlength="0.1" radius="1" cap="butt"><b:beams><b:beam v1="0" v2="1"/></b:beams></b:beamlattice></mesh></object>',
    build: '<build><item objectid="1"/></build>'
  })));
  assert.equal(beamOnlyRequired.metadata.requiredExtensionNamespaces.b, BEAM_NS_URI);
  assert.equal(beamOnlyRequired.meshes[0].faces.length, 64);

  // Slice-only model with requiredextensions="s".
  const sliceOnly = loader.parse(zip3mf(makeModelXml({
    namespaces: `xmlns="${CORE_NS_URI}" xmlns:s="${SLICE_NS_URI}"`,
    attributes: 'requiredextensions="s"',
    resources: `<s:slicestack id="1"><s:slice ztop="2"><s:vertices><s:vertex x="0" y="0"/><s:vertex x="1" y="0"/><s:vertex x="0" y="1"/></s:vertices>`
      + '<s:polygon startv="0"><s:segment v2="1"/><s:segment v2="2"/><s:segment v2="0"/></s:polygon></s:slice></s:slicestack>'
      + '<object id="2" name="SliceReq" s:slicestackid="1"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices>'
      + '<triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object>',
    build: '<build><item objectid="2"/></build>'
  })));
  assert.equal(sliceOnly.metadata.requiredExtensionNamespaces.s, SLICE_NS_URI);
  assert.equal(sliceOnly.meshes[0].lines.length, 3);
}

// ===========================================================================
// 7. Advanced checked-in fixture: pixel baking, PBR, clipping, slice holes,
//    alternatives, triangle sets, Secure Content (encrypted part + texture)
// ===========================================================================
{
  const fixture = readFileSync(join(FIXTURE_DIR, 'extensions-advanced.3mf'));
  const SECURE_KEY = Buffer.from('3mf-secure-content-test-key-32b!');
  assert.throws(() => loader.parse(fixture), /secure content.*缺少可用密钥/i, '缺少 Secure Content 密钥应明确报错');
  assert.throws(() => loader.parse(fixture, { secureContentKey: Buffer.alloc(32, 7) }), /认证失败|解密.*失败/i, '错误密钥应明确报错');
  assert.throws(() => loader.parse(fixture, { onMissingSecureContentKey: 'skip' }), /跳过|skip/i, 'skip 策略遇到加密模型 part 也应明确失败');

  const model = loader.parse(fixture, { secureContentKey: SECURE_KEY });
  assert.equal(model.name, '3MF Advanced Complete');
  assert.deepEqual(model.meshes.map(m => m.name), [
    'MultiPng#1', 'MultiJpeg#2', 'SharedSG#3', 'ClipInside#4', 'ClipOutside#5',
    'RepMesh#6', 'SphereCap#7', 'SliceHoleGradient#8', 'TriSetObj#9', 'AltFull#10', 'SecretTextured#11'
  ]);
  assert.deepEqual(model.metadata.textureDecodeErrors, []);
  assert.ok(model.metadata.requiredExtensionNamespaces.sc.endsWith('/securecontent/2019/04'));
  assert.ok(model.metadata.requiredExtensionNamespaces.t.endsWith('/trianglesets/2021/07'));

  // ----- Secure Content metadata & pixel decoding of encrypted parts -----
  const secure = model.metadata.secureContent;
  assert.equal(secure.keystorePath, 'Secure/keystore.xml');
  assert.equal(secure.keystoreUuid, 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa');
  assert.equal(secure.keysStoredInModel, false);
  assert.deepEqual(secure.consumers, [{ index: 0, consumerid: 'test-consumer', keyid: 'k1', hasPublicKey: false }]);
  assert.equal(secure.resourceDataGroups.length, 1);
  assert.equal(secure.resourceDataGroups[0].keyuuid, 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb');
  assert.deepEqual(secure.resourceDataGroups[0].resources.map(r => r.resolvedPath), ['3D/Objects/secret.model', '3D/Textures/secret.png']);
  assert.ok(secure.resourceDataGroups[0].resources.every(r => r.decrypted && r.decryptedBy === 'direct-cek'));
  assert.deepEqual(secure.decryptedParts.map(p => [p.path, p.compression]), [
    ['3D/Objects/secret.model', 'deflate'], ['3D/Textures/secret.png', 'none']
  ]);
  assert.ok(secure.supportedEncryptionAlgorithms.includes('http://www.w3.org/2009/xmlenc11#aes256-gcm'));
  assert.ok(secure.supportedWrappingAlgorithms.some(uri => uri.includes('rsa-oaep-mgf1p')));
  const metadataJson = JSON.stringify(model.metadata);
  assert.ok(!metadataJson.includes(SECURE_KEY.toString('base64')), '模型 metadata 不得包含原始 CEK base64');
  assert.ok(!metadataJson.includes(SECURE_KEY.toString('hex')), '模型 metadata 不得包含原始 CEK hex');
  assert.ok(!metadataJson.includes('secureContentKey'), '模型 metadata 不得回写密钥选项');
  for (const texture of model.metadata.textures) {
    if (texture.resolvedPath === '3D/Textures/quad.jpg') {
      assert.equal(texture.decoded, true);
      assert.equal(texture.imageWidth, 16);
    } else {
      assert.equal(texture.decoded, true, `纹理 ${texture.resolvedPath} 应成功解码`);
      assert.equal(texture.imageWidth, 2);
      assert.equal(texture.imageHeight, 2);
    }
  }
  const secretMesh = model.meshes[10];
  assert.equal(secretMesh.name, 'SecretTextured#11');
  assert.equal(secretMesh.faces[0].material, 'texture_40_0');
  assert.equal(secretMesh.faces[0].map, '3D/Textures/secret.png');
  const secretTexMat = model.materials.texture_40_0;
  assert.equal(secretTexMat.diffuseMap.file, '3D/Textures/secret.png');
  const secretPng = decodeImageData(secretTexMat.diffuseMap.embeddedContent, 'image/png');
  assert.deepEqual([secretPng.width, secretPng.height], [2, 2]);
  assert.deepEqual(Array.from(secretPng.data), [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 0, 255]);
  // keyStore 与 base64/hex 字符串密钥形式等价。
  const viaKeyStore = loader.parse(fixture, {
    keyStore: { contentEncryptionKeys: { 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb': SECURE_KEY } }
  });
  assert.equal(viaKeyStore.meshes[10].faces[0].map, '3D/Textures/secret.png');
  assert.equal(loader.parse(fixture, { secureContentKey: `base64:${SECURE_KEY.toString('base64')}` }).meshes.length, 11);
  assert.equal(loader.parse(fixture, { secureContentKey: `hex:${SECURE_KEY.toString('hex')}` }).meshes.length, 11);

  // ----- Multiproperties pixel-level PNG blending -----
  const multiPng = model.materials.multi_112_0;
  assertVec3Close(multiPng.diffuse, [188 / 255, 0, 187 / 255], 2e-2, 'multi_112_0 参考色（蓝 + 50% 红 mix）');
  assertClose(multiPng.opacity, 1, 1e-5, 'multi_112_0 opacity');
  assert.equal(multiPng.diffuseMap.file, '3mf-baked://multi_112_0.png');
  assert.equal(multiPng.diffuseMap.embeddedContent instanceof Uint8Array, true);
  const bakedMeta = multiPng.multiProperties.bakedTexture;
  assert.equal(bakedMeta.format, 'image/png');
  assert.deepEqual([bakedMeta.width, bakedMeta.height], [2, 2]);
  assert.equal(bakedMeta.referenceU, 0.25);
  assert.equal(bakedMeta.referenceV, 0.25);
  assert.ok(bakedMeta.byteLength > 40);
  assert.deepEqual(multiPng.multiProperties.pids, [110, 111]);
  assert.deepEqual(multiPng.multiProperties.blendMethods, ['mix']);
  assert.deepEqual(multiPng.multiProperties.pindices, [0, 0]);
  assert.deepEqual(multiPng.multiProperties.originalTextureFiles, ['3D/Textures/pixels.png']);
  assert.deepEqual(multiPng.multiProperties.layers.map(l => l.materialName), ['color_110_0_0000FFFF', 'texture_111_0']);
  assert.deepEqual(multiPng.multiProperties.layers[1].texture, {
    file: '3D/Textures/pixels.png', textureId: 100, groupId: 111, coordIndex: 0, u: 0.25, v: 0.25
  });
  assert.equal(multiPng.multiProperties.layers[1].decoded, true);
  const bakedPng = decodeImageData(multiPng.diffuseMap.embeddedContent, 'image/png');
  assert.deepEqual([bakedPng.width, bakedPng.height], [2, 2]);
  assert.deepEqual(Array.from(bakedPng.data), [
    188, 0, 187, 255,
    0, 255, 0, 255,
    0, 0, 255, 255,
    0, 0, 255, 255
  ], '逐像素混合：红50% mix 蓝 / 绿100% / 蓝25% over 蓝 / 白0%');
  // 其他 multi 条目参考色：绿色 opaque over 蓝 => 绿；蓝 25% over 蓝 => 蓝；白 0% => 蓝。
  assertVec3Close(model.materials.multi_112_1.diffuse, [0, 1, 0], 2e-2, 'multi_112_1 绿');
  assertVec3Close(model.materials.multi_112_2.diffuse, [0, 0, 1], 2e-2, 'multi_112_2 蓝');
  assertVec3Close(model.materials.multi_112_3.diffuse, [0, 0, 1], 2e-2, 'multi_112_3 蓝');
  assert.equal(model.materials.multi_112_1.multiProperties.layers[1].texture.u, 0.75);
  // 面引用 multi 条目：材质来自 p1，UV 来自各角 p1/p2/p3。
  const multiMesh = model.meshes[0];
  assert.equal(multiMesh.faces[0].material, 'multi_112_0');
  assert.equal(multiMesh.faces[0].map, '3mf-baked://multi_112_0.png');
  assert.deepEqual(Array.from(multiMesh.faces[0].textureIndices), [0, 1, 2]);
  assert.deepEqual(Array.from(multiMesh.textureCoordinates), [0.25, 0.25, 0.75, 0.25, 0.25, 0.75, 0.75, 0.75]);

  // ----- Multiproperties JPEG decoding & blending (lossy tolerance) -----
  const multiJpeg = model.materials.multi_114_0;
  assert.ok(multiJpeg.diffuse.x > 0.85 && multiJpeg.diffuse.y < 0.15 && multiJpeg.diffuse.z < 0.15, 'JPEG 红色象限 + 蓝 mix => 红');
  assert.equal(multiJpeg.multiProperties.bakedTexture.width, 16);
  assert.equal(multiJpeg.multiProperties.bakedTexture.height, 16);
  assert.deepEqual(multiJpeg.multiProperties.originalTextureFiles, ['3D/Textures/quad.jpg']);
  const bakedJpeg = decodeImageData(multiJpeg.diffuseMap.embeddedContent, 'image/png');
  const px = (x, y) => Array.from(bakedJpeg.data.slice((y * 16 + x) * 4, (y * 16 + x) * 4 + 4));
  const redPx = px(2, 2), greenPx = px(12, 2), bluePx = px(2, 12), yellowPx = px(12, 12);
  assert.ok(redPx[0] > 200 && redPx[1] < 60 && redPx[2] < 60, `JPEG 红象限实际 ${redPx}`);
  assert.ok(greenPx[1] > 200 && greenPx[0] < 60 && greenPx[2] < 60, `JPEG 绿象限实际 ${greenPx}`);
  assert.ok(bluePx[2] > 200 && bluePx[0] < 60 && bluePx[1] < 60, `JPEG 蓝象限实际 ${bluePx}`);
  assert.ok(yellowPx[0] > 200 && yellowPx[1] > 200 && yellowPx[2] < 80, `JPEG 黄象限实际 ${yellowPx}`);

  // ----- Shared specular/glossiness texture display properties & PBR metadata -----
  const shared = model.materials.SharedSG;
  assert.equal(shared.specularMap.file, '3D/Textures/pixels.png');
  assert.equal(shared.roughnessMap.file, '3D/Textures/pixels.png');
  assert.equal(shared.pbr.kind, 'pbspeculartexturedisplayproperties');
  assert.equal(shared.pbr.workflow, 'specular-glossiness');
  assert.equal(shared.pbr.sharedSpecularGlossinessTexture, true);
  assert.equal(shared.pbr.specularFromRGB, true);
  assert.equal(shared.pbr.glossinessFromAlpha, true);
  assert.equal(shared.pbr.diffuseFactor, '#808080FF');
  assert.equal(shared.pbr.specularFactor, '#FFFFFFFF');
  assert.equal(shared.pbr.glossinessFactor, 0.7);
  assertClose(shared.pbr.roughness, 0.3, 1e-6, 'pbr roughness = 1 - glossinessFactor');
  assert.deepEqual(shared.pbr.maps, { specular: '3D/Textures/pixels.png', glossiness: '3D/Textures/pixels.png' });
  assert.equal(shared.displayProperties.sharedSpecularGlossinessTexture, true);
  assert.ok(model.metadata.pbrMaterials.some(p => p.materialName === 'SharedSG' && p.pbr.sharedSpecularGlossinessTexture === true));
  const dpGroup = model.metadata.displayPropertiesGroups.find(g => g.id === 116);
  assert.equal(dpGroup.kind, 'pbspeculartexturedisplayproperties');
  assert.equal(dpGroup.entries[0].specularTextureIdFile, '3D/Textures/pixels.png');
  assert.equal(dpGroup.entries[0].glossinessTextureIdFile, '3D/Textures/pixels.png');

  // ----- Beam lattice clipping inside/outside, mirrored build item, representationmesh, sphere caps -----
  const insideMesh = model.meshes[3];
  assert.equal(insideMesh.name, 'ClipInside#4');
  assert.equal(insideMesh.faces.length, 12);
  assertClose(computeSignedVolume(insideMesh), 0.25, 1e-6, 'box 完全位于圆柱内：inside 体积=box 体积 0.25');
  assert.ok(insideMesh.faces.every(f => f.material === 'color_110_0_0000FFFF'), 'clipped 表面继承 clippingmesh 属性');
  const insideMeta = model.metadata.beamLattices.find(b => b.objectName === 'ClipInside');
  assert.equal(insideMeta.clipping.mode, 'inside');
  assert.equal(insideMeta.clipping.applied, true);
  assert.equal(insideMeta.clipping.inputTriangles, 64);
  assert.equal(insideMeta.clipping.clippingMeshTriangles, 12);
  assert.equal(insideMeta.clipping.outputTriangles, 12);

  const outsideMesh = model.meshes[4];
  assert.equal(outsideMesh.name, 'ClipOutside#5');
  const cylinder16Volume = 0.5 * 16 * Math.sin((Math.PI * 2) / 16) * 0.25 * 2;
  assert.ok(computeSignedVolume(outsideMesh) > 0, '镜像实例裁剪后 signed volume 应为正');
  assertClose(computeSignedVolume(outsideMesh), cylinder16Volume - 0.25, 1e-2, 'outside 体积=圆柱 - box');
  const outsideMaterials = new Map();
  for (const face of outsideMesh.faces) outsideMaterials.set(face.material, (outsideMaterials.get(face.material) ?? 0) + 1);
  assert.equal(outsideMaterials.get('color_110_0_0000FFFF'), 12, 'outside 切面来自 clippingmesh（蓝）');
  assert.ok((outsideMaterials.get('color_118_0_FF0000FF') ?? 0) > 100, 'outside 保留 lattice 表面（红）');

  const repMesh = model.meshes[5];
  assert.equal(repMesh.name, 'RepMesh#6');
  assert.equal(repMesh.faces.length, 12);
  assert.ok(repMesh.faces.every(f => f.material === 'color_110_0_0000FFFF'), 'representationmesh 替换 lattice 几何并保留替代网格属性');
  for (const face of repMesh.faces) {
    for (const vi of face.vertexIndices) {
      assert.ok(repMesh.vertices[vi * 4] >= 10 && repMesh.vertices[vi * 4] <= 11, 'representation 几何坐标来自替代网格');
    }
  }
  const repMeta = model.metadata.beamLattices.find(b => b.objectName === 'RepMesh');
  assert.equal(repMeta.geometry.mode, 'representation');
  assert.deepEqual(repMeta.representationMeshInfo, {
    objectId: 133, applied: true, sourceVertexCount: 8, sourceTriangleCount: 12
  });
  assert.equal(repMeta.beams.length, 1, 'representation 模式仍保留 beams 元数据');
  const repOff = loader.parse(fixture, { secureContentKey: SECURE_KEY, beamLattice: { useRepresentationMesh: false, radialSegments: 8 } });
  const latticeFromRep = repOff.meshes[5];
  assert.equal(latticeFromRep.faces.length, 32);
  assert.equal(latticeFromRep.faces[0].material, 'color_118_0_FF0000FF');
  assert.equal(repOff.metadata.beamLattices.find(b => b.objectName === 'RepMesh').geometry.mode, 'triangulated');
  assert.equal(repOff.metadata.beamLattices.find(b => b.objectName === 'RepMesh').representationMeshInfo.applied, false);

  const sphereCapMesh = model.meshes[6];
  assert.equal(sphereCapMesh.name, 'SphereCap#7');
  // 16 段：侧面 32 + 2 * 半球（4 环：16*(2*3+1)=112） = 256。
  assert.equal(sphereCapMesh.faces.length, 256);
  const sphereCapVolume = computeSignedVolume(sphereCapMesh);
  assert.ok(sphereCapVolume > 1.8 && sphereCapVolume < 2.2, `球端盖梁体积应接近圆柱+两端半球（实际 ${sphereCapVolume}）`);
  const sphereCapMeta = model.metadata.beamLattices.find(b => b.objectName === 'SphereCap');
  assert.equal(sphereCapMeta.cap, 'sphere');
  assert.equal(sphereCapMeta.geometry.hemisphereRings, 4);
  assert.equal(sphereCapMeta.geometry.radialSegments, 16);

  // ----- Slice hole fill + gradients + multi-slice + z transform -----
  const sliceMesh = model.meshes[7];
  assert.equal(sliceMesh.name, 'SliceHoleGradient#8');
  assert.equal(sliceMesh.faces.length, 11, '1 core + 8（4x4 带 2x2 孔）+ 2（2x2）');
  assert.equal(sliceMesh.lines.length, 12);
  const sliceMeta = model.metadata.sliceObjects.find(s => s.objectName === 'SliceHoleGradient');
  assert.equal(sliceMeta.fillEnabled, true);
  assert.equal(sliceMeta.fillMethod, 'earcut');
  assert.equal(sliceMeta.filledTriangleCount, 10);
  assertClose(sliceMeta.fillArea, 16, 1e-6, '切片填充面积：12 + 4');
  assert.deepEqual(sliceMeta.sliceFillStats.map(s => [s.ztop, s.triangleCount, s.area, s.method]), [
    [1, 8, 12, 'earcut'], [2, 2, 4, 'earcut']
  ]);
  // build item 平移 z+2：第一层 z=3，第二层 z=4。
  const fillFaces = sliceMesh.faces.slice(1);
  const zs = new Set();
  for (const face of fillFaces) {
    for (const vi of face.vertexIndices) zs.add(Math.round(sliceMesh.vertices[vi * 4 + 2] * 1e5) / 1e5);
    assert.ok(face.material && face.material.startsWith('color_118_'));
  }
  assert.deepEqual([...zs].sort((a, b) => a - b), [3, 4], '多 slice 填充平面按 ztop + build 平移');
  assert.equal(sliceMeta.lineProperties.length, 12);
  assert.equal(sliceMeta.lineProperties[0].gradient, true);
  assert.deepEqual(sliceMeta.lineProperties[0].colorStops.map(s => s.color), ['#FF0000FF', '#00FF00FF']);
  assert.ok(fillFaces.some(f => f.colorInterpolation === true), '填充面携带颜色渐变标记/角颜色');
  assert.ok(sliceMesh.colors && sliceMesh.colors.length > 3 * 3);

  // ----- Triangle sets -----
  assert.equal(model.metadata.triangleSetCount, 1);
  assert.deepEqual(model.metadata.triangleSets[0], {
    partPath: '3D/3dmodel.model', objectId: 142, objectName: 'TriSetObj', index: 0,
    name: 'Top', identifier: 'top', refs: [0, 1], refRanges: [{ startindex: 0, endindex: 1 }], triangleCount: 2
  });

  // ----- Alternatives priority + options -----
  assert.equal(model.meshes[9].name, 'AltFull#10');
  assert.equal(model.meshes[9].vertices[0], 5);
  assert.equal(model.meshes[9].buildItem.resolvedObjectId, 151);
  assert.equal(model.meshes[9].buildItem.alternativeIndex, 1);
  assert.equal(model.meshes[9].modelResolution, 'fullres');
  assert.equal(model.metadata.production.alternatives.length, 2);
  assert.ok(model.metadata.production.alternativeSelections.some(s => s.objectId === 152 && s.decision === 'selected' && s.selectedObjectId === 151));
  const altLow = loader.parse(fixture, { secureContentKey: SECURE_KEY, modelResolution: 'lowres' });
  assert.equal(altLow.meshes[9].name, 'AltLow#10');
  assert.equal(altLow.meshes[9].vertices[0], 9);
  assert.equal(altLow.meshes[9].modelResolution, 'lowres');
  assert.throws(
    () => loader.parse(fixture, { secureContentKey: SECURE_KEY, modelResolution: 'obfuscated' }),
    /没有符合 modelResolution="obfuscated"/i,
    '无匹配分辨率应明确报错'
  );
  const altFallback = loader.parse(fixture, {
    secureContentKey: SECURE_KEY, modelResolution: 'obfuscated', allowResolutionFallback: true
  });
  assert.equal(altFallback.meshes[9].name, 'AltFull#10');
  const altOff = loader.parse(fixture, { secureContentKey: SECURE_KEY, useAlternatives: false });
  assert.equal(altOff.meshes[9].name, 'Host#10');
  assert.equal(altOff.meshes[9].vertices[0], 7);
}

// ===========================================================================
// 8. Secure Content in-memory: AES-GCM/CBC auth & tamper, RSA-OAEP variants,
//    AES-KW + passwords, encrypted texture, errors, ZIP-level encryption
// ===========================================================================
{
  const secretModelXml = (name = 'SecretPart') => `<?xml version="1.0"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources>`
    + `<object id="1" name="${name}" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices>`
    + '<triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object></resources></model>';
  const makeCipherFile = payload => {
    const header = Buffer.alloc(12);
    Buffer.from('%3McF', 'ascii').copy(header, 0);
    header.writeUInt32LE(12, 8);
    return Buffer.concat([header, payload]);
  };
  const encodeGcm = (key, plain, iv, aad) => {
    const cipher = createCipheriv(key.length === 32 ? 'aes-256-gcm' : key.length === 24 ? 'aes-192-gcm' : 'aes-128-gcm', key, iv);
    if (aad) cipher.setAAD(aad);
    const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
    return { iv, tag: cipher.getAuthTag(), ct };
  };
  const encodeCbc = (key, plain) => {
    const iv = randomBytes(16);
    const alg = key.length === 32 ? 'aes-256-cbc' : key.length === 24 ? 'aes-192-cbc' : 'aes-128-cbc';
    const cipher = createCipheriv(alg, key, iv);
    return { iv, ct: Buffer.concat([cipher.update(plain), cipher.final()]) };
  };
  const aesKwWrap = (kek, plaintext) => {
    if (plaintext.length % 8 !== 0) throw new Error('KW plaintext must be multiple of 8');
    const alg = kek.length === 32 ? 'aes-256-ecb' : kek.length === 24 ? 'aes-192-ecb' : 'aes-128-ecb';
    const encBlock = block => {
      const c = createCipheriv(alg, kek, null);
      c.setAutoPadding(false);
      return Buffer.concat([c.update(block), c.final()]);
    };
    const n = plaintext.length / 8;
    let A = Buffer.from('a6a6a6a6a6a6a6a6', 'hex');
    const R = [];
    for (let i = 0; i < n; i++) R.push(Buffer.from(plaintext.subarray(i * 8, i * 8 + 8)));
    for (let j = 0; j < 6; j++) {
      for (let i = 1; i <= n; i++) {
        const t = BigInt(n * j + i);
        const aVal = (BigInt('0x' + A.toString('hex')) ^ t).toString(16).padStart(16, '0');
        const B = encBlock(Buffer.concat([Buffer.from(aVal, 'hex'), R[i - 1]]));
        A = Buffer.from((BigInt('0x' + B.subarray(0, 8).toString('hex')) ^ t).toString(16).padStart(16, '0'), 'hex');
        R[i - 1] = Buffer.from(B.subarray(8, 16));
      }
    }
    return Buffer.concat([A, ...R]);
  };
  const xmlEscape = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const buildSecureZip = ({ cipherBytes, keystore, rootRelsExtra = '', extraEntries = [], rootModelPath = '/3D/Objects/secret.model', encryptedRels = true }) => {
    const rels = '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="r1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/3D/3dmodel.model"/>'
      + (keystore ? '<Relationship Id="r2" Type="http://schemas.microsoft.com/3dmanufacturing/2019/04/keystore" Target="/Secure/keystore.xml"/>' : '')
      + (encryptedRels ? `<Relationship Id="r3" Type="http://schemas.openxmlformats.org/package/2006/relationships/encryptedfile" Target="${rootModelPath}"/>` : '')
      + rootRelsExtra
      + '</Relationships>';
    const root = '<?xml version="1.0"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" '
      + 'xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06" '
      + 'xmlns:s="http://schemas.microsoft.com/3dmanufacturing/securecontent/2019/04" requiredextensions="p s">'
      + `<resources/><build><item objectid="1" path="${rootModelPath}"/></build></model>`;
    const entries = [
      { name: '_rels/.rels', data: rels },
      { name: '3D/3dmodel.model', data: root, method: 8 },
      ...(cipherBytes ? [{ name: rootModelPath.slice(1), data: cipherBytes }] : []),
      ...(keystore ? [{ name: 'Secure/keystore.xml', data: keystore }] : []),
      ...extraEntries
    ];
    return makeZip(entries);
  };
  const keystoreFor = ({ consumerXml = '', accessRightXml = '', resourceXml, path = '/3D/Objects/secret.model', keystoreUuid = '11111111-1111-4111-8111-111111111111', groupUuid = '22222222-2222-4222-8222-222222222222' }) =>
    '<?xml version="1.0"?><keystore uuid="' + keystoreUuid + '" xmlns="http://schemas.microsoft.com/3dmanufacturing/securecontent/2019/04" xmlns:xenc="http://www.w3.org/2001/04/xmlenc#">'
    + consumerXml
    + `<resourcedatagroup keyuuid="${groupUuid}">${accessRightXml}<resourcedata path="${path}">${resourceXml}</resourcedata></resourcedatagroup></keystore>`;

  // --- AES-256-GCM + deflate: missing/wrong key, tamper tag/cipher/aad, metadata hygiene ---
  {
    const cek = randomBytes(32);
    const iv = randomBytes(12);
    const aad = Buffer.from('aad-proto');
    const encrypted = encodeGcm(cek, deflateRawSync(Buffer.from(secretModelXml('GcmSecret'))), iv, aad);
    const resourceXml = `<cekparams encryptionalgorithm="http://www.w3.org/2009/xmlenc11#aes256-gcm" compression="deflate"><iv>${iv.toString('base64')}</iv><tag>${encrypted.tag.toString('base64')}</tag><aad>${aad.toString('base64')}</aad></cekparams>`;
    const zip = buildSecureZip({ cipherBytes: makeCipherFile(encrypted.ct), keystore: keystoreFor({ resourceXml }) });
    assert.throws(() => loader.parse(zip), /secure content.*缺少可用密钥.*keyuuid=22222222/i, '缺密钥明确报错');
    assert.throws(() => loader.parse(zip, { secureContentKey: randomBytes(32) }), /解密.*失败|认证失败/i, '错误 CEK 明确报错');
    assert.throws(() => loader.parse(zip, { onMissingSecureContentKey: 'skip' }), /跳过|skip/i, 'skip 策略仍对加密 model part 明确失败');
    const parsed = loader.parse(zip, { secureContentKey: cek });
    assert.equal(parsed.meshes[0].name, 'GcmSecret');
    assert.equal(parsed.metadata.secureContent.keysStoredInModel, false);
    assert.ok(!JSON.stringify(parsed.metadata).includes(cek.toString('base64')));
    const decrypted = parsed.metadata.secureContent.decryptedParts[0];
    assert.equal(decrypted.path, '3D/Objects/secret.model');
    assert.equal(decrypted.compression, 'deflate');
    assert.equal(decrypted.decryption, 'direct-cek');
    assert.equal(parsed.metadata.secureContent.resourceDataGroups[0].resources[0].ivBytes, 12);
    assert.equal(parsed.metadata.secureContent.resourceDataGroups[0].resources[0].tagBytes, 16);
    assert.equal(parsed.metadata.secureContent.resourceDataGroups[0].resources[0].aadBytes, aad.length);
    // 篡改密文 / 标签 / AAD 必须触发认证失败。
    const tampered = Buffer.from(makeCipherFile(encrypted.ct));
    tampered[12] ^= 0x01;
    assert.throws(
      () => loader.parse(buildSecureZip({ cipherBytes: tampered, keystore: keystoreFor({ resourceXml }) }), { secureContentKey: cek }),
      /AES-GCM 认证失败|认证失败/i,
      '篡改密文应认证失败'
    );
    const badTag = Buffer.from(encrypted.tag);
    badTag[0] ^= 0xff;
    const badTagResource = resourceXml.replace(encrypted.tag.toString('base64'), badTag.toString('base64'));
    assert.throws(
      () => loader.parse(buildSecureZip({ cipherBytes: makeCipherFile(encrypted.ct), keystore: keystoreFor({ resourceXml: badTagResource }) }), { secureContentKey: cek }),
      /AES-GCM 认证失败/i,
      '篡改标签应认证失败'
    );
    const wrongAadResource = resourceXml.replace(aad.toString('base64'), Buffer.from('other-aad').toString('base64'));
    assert.throws(
      () => loader.parse(buildSecureZip({ cipherBytes: makeCipherFile(encrypted.ct), keystore: keystoreFor({ resourceXml: wrongAadResource }) }), { secureContentKey: cek }),
      /AES-GCM 认证失败/i,
      'AAD 不匹配应认证失败'
    );
    // 缺少 %3McF 魔数 → 明确错误。
    assert.throws(
      () => loader.parse(buildSecureZip({ cipherBytes: encrypted.ct, keystore: keystoreFor({ resourceXml }) }), { secureContentKey: cek }),
      /缺少 3MF Cipher File 魔数/,
      '缺少 %3McF 头应明确报错'
    );
    // 不支持的加密算法。
    const unsupportedAlg = resourceXml.replace('aes256-gcm', 'aes256-xts');
    assert.throws(
      () => loader.parse(buildSecureZip({ cipherBytes: makeCipherFile(encrypted.ct), keystore: keystoreFor({ resourceXml: unsupportedAlg }) }), { secureContentKey: cek }),
      /不支持的 encryptionalgorithm/i,
      '未支持加密算法明确报错'
    );
    // keystore resourcedata 重复 path。
    const dupKeystore = keystoreFor({ resourceXml }).replace('</resourcedatagroup>', `<resourcedata path="/3D/Objects/secret.model">${resourceXml}</resourcedata></resourcedatagroup>`);
    assert.throws(
      () => loader.parse(buildSecureZip({ cipherBytes: makeCipherFile(encrypted.ct), keystore: dupKeystore }), { secureContentKey: cek }),
      /重复出现/,
      '重复 resourcedata path 应报错'
    );
    // EncryptedFile 关系存在但 keystore 无 resourcedata → 明确错误。
    const relOnlyZip = buildSecureZip({ cipherBytes: makeCipherFile(encrypted.ct), keystore: undefined, encryptedRels: true });
    assert.throws(() => loader.parse(relOnlyZip), /标记为 EncryptedFile.*没有对应/i, 'EncryptedFile 无 resourcedata 报错');
    // 根 model part 不允许加密。
    const rootModelPath = '/3D/3dmodel.model';
    const rootRels = '<Relationship Id="r10" Type="http://schemas.openxmlformats.org/package/2006/relationships/encryptedfile" Target="/3D/3dmodel.model"/>';
    const rootModelBytes = makeZip([
      { name: '_rels/.rels', data: '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/3D/3dmodel.model"/><Relationship Id="r2" Type="http://schemas.microsoft.com/3dmanufacturing/2019/04/keystore" Target="/Secure/keystore.xml"/>' + rootRels + '</Relationships>' },
      { name: '3D/3dmodel.model', data: secretModelXml('RootEncrypted'), method: 8 },
      { name: 'Secure/keystore.xml', data: keystoreFor({ resourceXml, path: rootModelPath }) }
    ]);
    assert.throws(() => loader.parse(rootModelBytes, { secureContentKey: cek }), /根 model part 不允许被 Secure Content 加密/, '根 model part 加密应拒绝');
  }

  // --- RSA-OAEP (mgf1p SHA-1, rsa-oaep SHA-256, mismatched MGF1) + AES-CBC ---
  {
    const pairA = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pairB = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pubPem = pairA.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const privPem = pairA.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const wrongPrivPem = pairB.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const cek = randomBytes(32);
    const cbc = encodeCbc(cek, Buffer.from(secretModelXml('RsaSecret')));
    const consumerXml = `<consumer consumerid="acme-printer" keyid="kek-1"><keyvalue>${xmlEscape(pubPem)}</keyvalue></consumer>`;
    const rsaKeystore = (wrappingAttrs, wrapped, cekAuthUri = 'http://www.w3.org/2001/04/xmlenc#aes256-cbc') => keystoreFor({
      consumerXml,
      accessRightXml: `<accessright consumerindex="0"><kekparams ${wrappingAttrs}/><cipherdata><xenc:CipherValue>${wrapped.toString('base64')}</xenc:CipherValue></cipherdata></accessright>`,
      resourceXml: `<cekparams encryptionalgorithm="${cekAuthUri}"><iv>${cbc.iv.toString('base64')}</iv></cekparams>`
    });
    // rsa-oaep-mgf1p (SHA-1)
    const wrappedSha1 = publicEncrypt({ key: pubPem, padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' }, cek);
    const zipSha1 = buildSecureZip({ cipherBytes: makeCipherFile(cbc.ct), keystore: rsaKeystore('wrappingalgorithm="http://www.w3.org/2001/04/xmlenc#rsa-oaep-mgf1p"', wrappedSha1) });
    assert.throws(() => loader.parse(zipSha1), /缺少可用密钥.*consumerindex=0/i, 'RSA 缺私钥明确报错');
    assert.throws(() => loader.parse(zipSha1, { keyStore: { privateKeys: { 'acme-printer': wrongPrivPem } } }), /解密.*失败/i, '错误 RSA 私钥明确报错');
    const rsaParsed = loader.parse(zipSha1, { keyStore: { privateKeys: { 'acme-printer': privPem } } });
    assert.equal(rsaParsed.meshes[0].name, 'RsaSecret');
    assert.match(rsaParsed.metadata.secureContent.decryptedParts[0].decryption, /rsa-unwrap\(rsa-oaep-mgf1p\)/);
    assert.equal(rsaParsed.metadata.secureContent.consumers[0].hasPublicKey, true);
    assert.ok(!JSON.stringify(rsaParsed.metadata).includes('BEGIN PRIVATE KEY'), 'metadata 不得包含私钥');
    assert.equal(loader.parse(zipSha1, { secureContentKey: privPem }).meshes[0].name, 'RsaSecret', 'secureContentKey 可直接提供 RSA 私钥 PEM');
    // rsa-oaep SHA-256 + mgf1sha256，经 keyid 查找私钥
    const wrappedSha256 = publicEncrypt({ key: pubPem, padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, cek);
    const zipSha256 = buildSecureZip({
      cipherBytes: makeCipherFile(cbc.ct),
      keystore: rsaKeystore('wrappingalgorithm="http://www.w3.org/2009/xmlenc11#rsa-oaep" mgfalgorithm="http://www.w3.org/2009/xmlenc11#mgf1sha256" digestmethod="http://www.w3.org/2001/04/xmlenc#sha256"', wrappedSha256)
    });
    const parsedSha256 = loader.parse(zipSha256, { keyStore: { privateKeys: { 'kek-1': privPem } } });
    assert.equal(parsedSha256.meshes[0].name, 'RsaSecret');
    assert.equal(parsedSha256.metadata.secureContent.resourceDataGroups[0].accessRights[0].digestMethod, 'http://www.w3.org/2001/04/xmlenc#sha256');
    // 手动 OAEP-SHA256 / MGF1-SHA1（摘要与 MGF 不一致，验证内置手工 OAEP 解码路径）
    const mgf1 = (seed, length, hashName) => {
      const parts = [];
      let total = 0;
      let counter = 0;
      while (total < length) {
        const input = Buffer.alloc(seed.length + 4);
        Buffer.from(seed).copy(input);
        input.writeUInt32BE(counter, seed.length);
        const digest = createHash(hashName).update(input).digest();
        parts.push(digest);
        total += digest.length;
        counter++;
      }
      return Buffer.concat(parts).subarray(0, length);
    };
    const oaepEncodeManual = (message, k) => {
      const hLen = 32;
      const lHash = createHash('sha256').update(Buffer.alloc(0)).digest();
      const db = Buffer.concat([lHash, Buffer.alloc(k - message.length - 2 * hLen - 2, 0), Buffer.from([1]), message]);
      const seed = Buffer.alloc(hLen, 0x5a);
      const dbMask = mgf1(seed, k - hLen - 1, 'sha1');
      const maskedDb = Buffer.from(db.map((b, i) => b ^ dbMask[i]));
      const seedMask = mgf1(maskedDb, hLen, 'sha1');
      const maskedSeed = Buffer.from(seed.map((b, i) => b ^ seedMask[i]));
      const em = Buffer.concat([Buffer.from([0]), maskedSeed, maskedDb]);
      return publicEncrypt({ key: pubPem, padding: cryptoConstants.RSA_NO_PADDING }, em);
    };
    const wrappedMismatch = oaepEncodeManual(cek, 256);
    const zipMismatch = buildSecureZip({
      cipherBytes: makeCipherFile(cbc.ct),
      keystore: rsaKeystore('wrappingalgorithm="http://www.w3.org/2009/xmlenc11#rsa-oaep" mgfalgorithm="http://www.w3.org/2009/xmlenc11#mgf1sha1" digestmethod="http://www.w3.org/2001/04/xmlenc#sha256"', wrappedMismatch)
    });
    assert.equal(loader.parse(zipMismatch, { keyStore: { privateKeys: { 'acme-printer': privPem } } }).meshes[0].name, 'RsaSecret', 'OAEP 独立摘要/MGF1 路径');
  }

  // --- AES-KW (RFC 3394) + PBKDF2 password (sym KEK) ---
  {
    const cek = randomBytes(32);
    const password = 'correct horse battery staple';
    const salt = Buffer.from('0123456789abcdef');
    const iterations = 1000;
    const kek = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
    const wrapped = aesKwWrap(kek, cek);
    const cbc = encodeCbc(cek, Buffer.from(secretModelXml('KwSecret')));
    const keystore = keystoreFor({
      accessRightXml: `<accessright consumerindex="0"><kekparams wrappingalgorithm="http://www.w3.org/2001/04/xmlenc#aes256-kw" kdf="pbkdf2-hmac-sha256" salt="${salt.toString('base64')}" iterations="${iterations}"/><cipherdata><xenc:CipherValue>${wrapped.toString('base64')}</xenc:CipherValue></cipherdata></accessright>`,
      resourceXml: `<cekparams encryptionalgorithm="http://www.w3.org/2001/04/xmlenc#aes256-cbc"><iv>${cbc.iv.toString('base64')}</iv></cekparams>`
    });
    const zip = buildSecureZip({ cipherBytes: makeCipherFile(cbc.ct), keystore });
    assert.throws(() => loader.parse(zip, { password: 'wrong password' }), /解密.*失败|AES Key Unwrap/i, 'AES-KW 错误口令');
    assert.equal(loader.parse(zip, { password }).meshes[0].name, 'KwSecret');
    assert.equal(loader.parse(zip, { passwords: ['wrong', password] }).meshes[0].name, 'KwSecret', 'passwords 候选口令');
    assert.equal(loader.parse(zip, { keyStore: { passwords: [password] } }).meshes[0].name, 'KwSecret');
    const parsed = loader.parse(zip, { password });
    assert.match(parsed.metadata.secureContent.decryptedParts[0].decryption, /aes-kw-unwrap/);
    assert.ok(!JSON.stringify(parsed.metadata).includes(password), 'metadata 不得包含口令');
  }

  // --- Secure Content encrypted texture part ---
  {
    const cek = randomBytes(32);
    const validPng = encodePngRgba({ width: 2, height: 1, data: new Uint8Array([255, 0, 0, 255, 0, 0, 255, 255]) });
    const enc = encodeGcm(cek, validPng, randomBytes(12), undefined);
    const root = '<?xml version="1.0"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" '
      + 'xmlns:m="http://schemas.microsoft.com/3dmanufacturing/material/2015/02" requiredextensions="m">'
      + '<resources>'
      + '<m:texture2d id="10" path="/3D/Textures/secret.png" contenttype="image/png" />'
      + '<m:texture2dgroup id="11" texid="10"><m:tex2coord u="0" v="0"/><m:tex2coord u="1" v="0"/><m:tex2coord u="0" v="1"/></m:texture2dgroup>'
      + '<object id="1" name="EncryptedTexture" type="model" pid="11" pindex="0"><mesh>'
      + '<vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices>'
      + '<triangles><triangle v1="0" v2="1" v3="2" p1="0" p2="1" p3="2"/></triangles></mesh></object>'
      + '</resources><build><item objectid="1"/></build></model>';
    const keystore = keystoreFor({
      path: '/3D/Textures/secret.png',
      resourceXml: `<cekparams encryptionalgorithm="http://www.w3.org/2009/xmlenc11#aes256-gcm"><iv>${enc.iv.toString('base64')}</iv><tag>${enc.tag.toString('base64')}</tag></cekparams>`
    });
    const rels = '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="r1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/3D/3dmodel.model"/>'
      + '<Relationship Id="r2" Type="http://schemas.microsoft.com/3dmanufacturing/2019/04/keystore" Target="/Secure/keystore.xml"/>'
      + '<Relationship Id="r3" Type="http://schemas.openxmlformats.org/package/2006/relationships/encryptedfile" Target="/3D/Textures/secret.png"/>'
      + '</Relationships>';
    const zip = makeZip([
      { name: '_rels/.rels', data: rels },
      { name: '3D/3dmodel.model', data: root, method: 8 },
      { name: '3D/Textures/secret.png', data: makeCipherFile(enc.ct) },
      { name: 'Secure/keystore.xml', data: keystore }
    ]);
    assert.throws(() => loader.parse(zip), /secure content.*缺少可用密钥/i, '加密纹理缺密钥明确报错');
    const parsed = loader.parse(zip, { secureContentKey: cek });
    assert.equal(parsed.meshes[0].faces[0].map, '3D/Textures/secret.png');
    const mat = parsed.materials.texture_11_0;
    assert.deepEqual(Array.from(mat.diffuseMap.embeddedContent), Array.from(validPng));
    assert.equal(mat.diffuseMap.decoded, true);
    assert.equal(mat.diffuseMap.imageWidth, 2);
    assert.deepEqual(parsed.metadata.secureContent.decryptedParts.map(p => p.path), ['3D/Textures/secret.png']);
  }

  // --- ZIP-level encrypted entries: WinZip AES-256 and ZipCrypto --------
  {
    const io = await import('@jyostudio/io');
    const buildZipWithIo = (entries) => {
      const ms = new io.MemoryStream();
      const archive = io.ZipFile.create(ms, { leaveOpen: true });
      for (const entry of entries) archive.addEntry(entry.name, entry.data, entry.options ?? {});
      archive.close();
      const raw = ms.toArray();
      return raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    };
    const modelXml = makeModelXml({
      resources: triObject(1, 'ZipEncrypted'),
      build: '<build><item objectid="1"/></build>'
    });
    const relsXmlText = relsXml();
    for (const encryption of ['aes256', 'zipcrypto']) {
      const pw = `zip-${encryption}-pw`;
      const zip = buildZipWithIo([
        { name: '_rels/.rels', data: relsXmlText },
        { name: '3D/3dmodel.model', data: modelXml, options: { compression: 8, password: pw, encryption } }
      ]);
      assert.throws(() => loader.parse(zip), /已使用|已加密.*未提供密码|需要提供密码/i, `${encryption}: 缺 ZIP 密码应明确报错`);
      assert.throws(() => loader.parse(zip, { password: 'wrong' }), /解密失败|密码验证失败/i, `${encryption}: 错误 ZIP 密码应明确报错`);
      const parsed = loader.parse(zip, { password: pw });
      assert.equal(parsed.meshes[0].name, 'ZipEncrypted');
      assert.equal(parsed.meshes[0].faces.length, 1);
      assert.equal(loader.parse(zip, { passwords: ['wrong', pw] }).meshes[0].name, 'ZipEncrypted');
    }
  }
}

// ===========================================================================
// 9. Beam Lattice advanced: adaptive precision, watertight caps,
//    clipping (inside/outside/mirror/ball/sphere/complex), representation, errors
// ===========================================================================
{
  const boxObjectXml = (id, min, max, attrs = '') => {
    const [x0, y0, z0] = min;
    const [x1, y1, z1] = max;
    const vs = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]];
    const tris = [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]];
    return `<object id="${id}" name="Box${id}" type="model" ${attrs}><mesh><vertices>${vs.map(v => `<vertex x="${v[0]}" y="${v[1]}" z="${v[2]}"/>`).join('')}</vertices>`
      + `<triangles>${tris.map(t => `<triangle v1="${t[0]}" v2="${t[1]}" v3="${t[2]}"/>`).join('')}</triangles></mesh></object>`;
  };
  const sphereObjectXml = (id, cx, cy, cz, radius, lat = 8, lon = 12) => {
    const verts = [[cx, cy, cz + radius]];
    const idx = (i, j) => 1 + i * lon + (j % lon);
    for (let i = 1; i < lat; i++) {
      const phi = Math.PI * i / lat;
      for (let j = 0; j < lon; j++) {
        const th = 2 * Math.PI * j / lon;
        verts.push([cx + radius * Math.sin(phi) * Math.cos(th), cy + radius * Math.sin(phi) * Math.sin(th), cz + radius * Math.cos(phi)]);
      }
    }
    const bottom = verts.length;
    verts.push([cx, cy, cz - radius]);
    const tris = [];
    for (let j = 0; j < lon; j++) tris.push([0, idx(0, j), idx(0, j + 1)]);
    for (let i = 0; i < lat - 2; i++) {
      for (let j = 0; j < lon; j++) {
        const a = idx(i, j), b = idx(i, j + 1), c = idx(i + 1, j + 1), d = idx(i + 1, j);
        tris.push([a, d, c]); tris.push([a, c, b]);
      }
    }
    for (let j = 0; j < lon; j++) tris.push([bottom, idx(lat - 2, j + 1), idx(lat - 2, j)]);
    return `<object id="${id}" name="Sphere${id}" type="model"><mesh><vertices>${verts.map(v => `<vertex x="${v[0].toFixed(6)}" y="${v[1].toFixed(6)}" z="${v[2].toFixed(6)}"/>`).join('')}</vertices>`
      + `<triangles>${tris.map(t => `<triangle v1="${t[0]}" v2="${t[1]}" v3="${t[2]}"/>`).join('')}</triangles></mesh></object>`;
  };
  const beamObjectXml = (id, latticeAttrs, vertices = [[0, 0, 0], [0, 0, 2]], extraMesh = '', attrs = '') =>
    `<object id="${id}" name="Beam${id}" type="model" ${attrs}><mesh><vertices>${vertices.map(v => `<vertex x="${v[0]}" y="${v[1]}" z="${v[2]}"/>`).join('')}</vertices>`
    + extraMesh
    + `<b:beamlattice minlength="0.1" radius="0.5" ${latticeAttrs}><b:beams><b:beam v1="0" v2="1"/></b:beams></b:beamlattice></mesh></object>`;
  const beamModelZip = (resources, objectId = 1, transform = '') => zip3mf(makeModelXml({
    resources: `<m:colorgroup id="5"><m:color color="#FF0000FF"/></m:colorgroup>`
      + `<m:colorgroup id="6"><m:color color="#0000FFFF"/></m:colorgroup>`
      + resources,
    build: `<build><item objectid="${objectId}"${transform ? ` transform="${transform}"` : ''}/></build>`
  }));
  const edgeIncidence = mesh => {
    const edges = new Map();
    for (const face of mesh.faces) {
      const [a, b, c] = face.vertexIndices;
      for (const [x, y] of [[a, b], [b, c], [c, a]]) {
        const key = x < y ? `${x},${y}` : `${y},${x}`;
        edges.set(key, (edges.get(key) ?? 0) + 1);
      }
    }
    const counts = new Map();
    for (const count of edges.values()) counts.set(count, (counts.get(count) ?? 0) + 1);
    return counts;
  };
  const faceBounds = mesh => {
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (const face of mesh.faces) {
      for (const vi of face.vertexIndices) {
        for (let k = 0; k < 3; k++) {
          min[k] = Math.min(min[k], mesh.vertices[vi * 4 + k]);
          max[k] = Math.max(max[k], mesh.vertices[vi * 4 + k]);
        }
      }
    }
    return { min, max };
  };

  // --- 自适应细分精度与选项 ---
  {
    const zip = beamModelZip(beamObjectXml(1, 'cap="butt"'));
    const radialAreas = [];
    for (const [options, expectedSegments, expectedFaces, method] of [
      [{ beamLattice: { precision: 0.08 } }, 6, 24, 'explicit'],
      [{ beamLattice: { precision: 0.01 } }, 16, 64, 'explicit'],
      [{ beamLattice: { precision: 0.002 } }, 36, 144, 'explicit'],
      [{ beamLattice: { adaptive: false } }, 12, 48, 'fixed'],
      [{ beamLattice: { radialSegments: 32 } }, 32, 128, 'fixed']
    ]) {
      const model = loader.parse(zip, options);
      const meta = model.metadata.beamLattices[0];
      assert.equal(meta.geometry.radialSegments, expectedSegments, `${JSON.stringify(options)} radialSegments`);
      assert.equal(model.meshes[0].faces.length, expectedFaces, `${JSON.stringify(options)} faces`);
      assert.equal(meta.geometry.tessellation.precisionMode, method);
      const volume = computeSignedVolume(model.meshes[0]);
      assert.ok(volume > 0);
      radialAreas.push(volume);
    }
    assert.ok(radialAreas[0] < radialAreas[1] && radialAreas[1] < radialAreas[2], '更小弦高误差应单调逼近真实圆柱体积');
    assertClose(radialAreas[4], 0.5 * 32 * Math.sin((2 * Math.PI) / 32) * 0.25 * 2, 1e-4, '32 段 butt 圆柱体积精确值');
    assert.ok(radialAreas[4] > 1.56 && radialAreas[4] < Math.PI / 2 + 0.01, '高分段逼近 πr²h = π/2');
    // lattice precision 属性驱动，options.precision 覆盖属性。
    const attrZip = beamModelZip(beamObjectXml(1, 'cap="butt" precision="0.02"'));
    const attrModel = loader.parse(attrZip);
    assert.equal(attrModel.metadata.beamLattices[0].geometry.tessellation.precisionMode, 'attribute');
    assert.equal(attrModel.metadata.beamLattices[0].geometry.radialSegments, 12, 'r=0.5 precision=0.02 => ceil(pi/acos(0.96)) = 12');
    const overrideModel = loader.parse(attrZip, { beamLattice: { precision: 0.08 } });
    assert.equal(overrideModel.metadata.beamLattices[0].geometry.radialSegments, 6);
    assert.equal(overrideModel.metadata.beamLattices[0].geometry.tessellation.precisionMode, 'explicit');
  }

  // --- cap=sphere 无重叠（与 hemisphere 同一封闭外表面） + 网格流形封闭 ---
  {
    const sphereZip = beamModelZip(beamObjectXml(1, 'cap="sphere"'));
    const hemiZip = beamModelZip(beamObjectXml(1, 'cap="hemisphere"'));
    const opts = { beamLattice: { radialSegments: 48, hemisphereRings: 24 } };
    const sphereModel = loader.parse(sphereZip, opts);
    const hemiModel = loader.parse(hemiZip, opts);
    assert.equal(sphereModel.metadata.beamLattices[0].cap, 'sphere');
    assert.equal(hemiModel.metadata.beamLattices[0].cap, 'hemisphere');
    assert.equal(sphereModel.meshes[0].faces.length, hemiModel.meshes[0].faces.length);
    assert.deepEqual(Array.from(sphereModel.meshes[0].vertices), Array.from(hemiModel.meshes[0].vertices), 'sphere 与 hemisphere 端盖生成同一封闭外表面');
    assert.equal(computeSignedVolume(sphereModel.meshes[0]), computeSignedVolume(hemiModel.meshes[0]));
    const volume = computeSignedVolume(sphereModel.meshes[0]);
    const prismVolume = 0.5 * 48 * Math.sin((2 * Math.PI) / 48) * 0.25 * 2;
    const sphereVolume = (4 / 3) * Math.PI * 0.125;
    assertClose(volume, prismVolume + sphereVolume, 0.03, 'sphere 端盖体积 ≈ 圆柱 + 球（无内部重叠重复）');
    const incidence = edgeIncidence(sphereModel.meshes[0]);
    assert.deepEqual([...incidence.entries()], [[2, incidence.get(2)]], 'sphere 端盖梁网格每条边恰被 2 个三角共享（封闭流形）');
    // butt/hemisphere 同样流形封闭。
    for (const cap of ['butt', 'hemisphere']) {
      const model = loader.parse(beamModelZip(beamObjectXml(1, `cap="${cap}"`)), { beamLattice: { radialSegments: 12, hemisphereRings: 4 } });
      const inc = edgeIncidence(model.meshes[0]);
      assert.deepEqual([...inc.keys()], [2], `${cap} cap mesh 应封闭流形`);
    }
    assert.equal(sphereModel.metadata.beamLattices[0].geometry.hemisphereRings, 24);
    assert.equal(sphereModel.metadata.beamLattices[0].geometry.radialSegments, 48);
  }

  // --- clipping inside/outside + 非对称 clippingmesh + 镜像变换 ---
  {
    const boxHalf = boxObjectXml(10, [0, -0.5, 0.5], [0.5, 0.5, 1.5], 'pid="6" pindex="0"');
    const beamInside = beamObjectXml(20, 'cap="butt" clippingmode="inside" clippingmesh="10"', [[0, 0, 0], [0, 0, 2]], '', 'pid="5" pindex="0"');
    const beamOutside = beamObjectXml(20, 'cap="butt" clippingmode="outside" clippingmesh="10"', [[0, 0, 0], [0, 0, 2]], '', 'pid="5" pindex="0"');
    const opts = { beamLattice: { radialSegments: 64 } };
    const prismVolume = 0.5 * 64 * Math.sin((2 * Math.PI) / 64) * 0.25 * 2;
    const halfInsideVolume = 0.25 * 64 * Math.sin((2 * Math.PI) / 64) * 0.25; // 半棱柱 × z 方向 1（0.5..1.5）
    const inside = loader.parse(beamModelZip(boxHalf + beamInside, 20, '-1 0 0 0 1 0 0 0 1 0 0 0'), opts);
    const insideMesh = inside.meshes[0];
    assertClose(computeSignedVolume(insideMesh), halfInsideVolume, 1e-3, '非对称半圆柱 inside 体积');
    assert.ok(computeSignedVolume(insideMesh) > 0, '镜像后绕序修正，signed volume 为正');
    const insideBounds = faceBounds(insideMesh);
    assertArrayClose(insideBounds.min, [-0.5, -0.5, 0.5], 0.02, '镜像后 inside x 范围 [-0.5,0]（y/z 来自 clippingmesh）');
    assertArrayClose(insideBounds.max, [0, 0.5, 1.5], 0.02, '镜像后 inside bounds max');
    const insideMats = new Set(insideMesh.faces.map(f => f.material));
    assert.ok(insideMats.has('color_5_0_FF0000FF') && insideMats.has('color_6_0_0000FFFF'), '切面继承 clippingmesh 颜色，保留曲面/lattice 颜色');
    const outside = loader.parse(beamModelZip(boxHalf + beamOutside, 20, '-1 0 0 0 1 0 0 0 1 0 0 0'), opts);
    assertClose(computeSignedVolume(outside.meshes[0]), prismVolume - halfInsideVolume, 1e-2, 'outside 体积 = 圆柱 - inside');
    assert.ok(computeSignedVolume(outside.meshes[0]) > 0);
    // 禁用裁剪选项：保留未裁剪几何并记录 metadata。
    const disabled = loader.parse(beamModelZip(boxHalf + beamInside, 20), { beamLattice: { radialSegments: 16, clipping: false } });
    assertClose(computeSignedVolume(disabled.meshes[0]), 0.5 * 16 * Math.sin((2 * Math.PI) / 16) * 0.25 * 2, 1e-4, 'clipping=false 保留完整圆柱');
    const disabledMeta = disabled.metadata.beamLattices[0].clipping;
    assert.equal(disabledMeta.applied, false);
    assert.match(disabledMeta.reason, /clipping=false/);
  }

  // --- clippingmesh 无属性：切面不继承 lattice 属性；有属性时继承 ---
  {
    const boxPlain = boxObjectXml(10, [-0.25, -0.25, 0.5], [0.25, 0.25, 1.5]);
    const beam = beamObjectXml(20, 'cap="butt" clippingmode="outside" clippingmesh="10"', [[0, 0, 0], [0, 0, 2]], '', 'pid="5" pindex="0"');
    const model = loader.parse(beamModelZip(boxPlain + beam, 20), { beamLattice: { radialSegments: 16 } });
    const mats = new Map();
    for (const face of model.meshes[0].faces) mats.set(face.material ?? null, (mats.get(face.material ?? null) ?? 0) + 1);
    assert.ok((mats.get('color_5_0_FF0000FF') ?? 0) > 0, 'outside 保留 lattice 红色');
    assert.equal(mats.get(null), 12, 'clippingmesh 无属性时切面材质为 undefined（不错误继承 lattice/object 属性）');
  }

  // --- 球/球体（balls）裁剪 ---
  {
    const box = boxObjectXml(10, [-0.25, -0.25, -0.25], [0.25, 0.25, 0.25], 'pid="6" pindex="0"');
    const beamWithBall = `<object id="21" name="BallClip" type="model" pid="5" pindex="0"><mesh>`
      + '<vertices><vertex x="0" y="0" z="0"/><vertex x="0" y="0" z="2"/></vertices>'
      + '<b:beamlattice minlength="0.1" radius="0.1" cap="butt" clippingmode="inside" clippingmesh="10" ballmode="mixed" ballradius="0.5">'
      + '<b:beams><b:beam v1="0" v2="1"/></b:beams><b2:balls><b2:ball vindex="0" r="0.5"/></b2:balls>'
      + '</b:beamlattice></mesh></object>';
    const zip = zip3mf(makeModelXml({
      resources: '<m:colorgroup id="5"><m:color color="#FF0000FF"/></m:colorgroup>'
        + '<m:colorgroup id="6"><m:color color="#0000FFFF"/></m:colorgroup>'
        + box + beamWithBall,
      build: '<build><item objectid="21"/></build>'
    }));
    const model = loader.parse(zip, { beamLattice: { radialSegments: 16, sphereRings: 8 } });
    const meta = model.metadata.beamLattices[0];
    assert.equal(meta.clipping.applied, true);
    assert.equal(meta.clipping.inputTriangles, 64 + 224, 'beam + ball 均进入裁剪');
    const volume = computeSignedVolume(model.meshes[0]);
    assert.ok(volume > 0.1 && volume < 0.2, `box(0.5^3=0.125)+细梁在 box 内部分裁剪体积合理（实际 ${volume}）`);
    assert.ok(meta.balls.some(b => b.r === 0.5), 'balls 元数据保留');
    assert.ok(model.meshes[0].faces.some(f => f.material === 'color_6_0_0000FFFF'), 'ball/beam 裁剪切面继承 clippingmesh 蓝色');
  }

  // --- 复杂 clippingmesh（168 三角球体）与性能 ---
  {
    const sphere = sphereObjectXml(10, 0, 0, 1, 0.6, 8, 12);
    const beamInside = beamObjectXml(20, 'cap="butt" clippingmode="inside" clippingmesh="10"', [[0, 0, 0], [0, 0, 2]], '', 'pid="5" pindex="0"');
    const beamOutside = beamObjectXml(21, 'cap="butt" clippingmode="outside" clippingmesh="10"', [[0, 0, 0], [0, 0, 2]], '', 'pid="5" pindex="0"');
    const zip = zip3mf(makeModelXml({
      resources: '<m:colorgroup id="5"><m:color color="#FF0000FF"/></m:colorgroup>' + sphere + beamInside + beamOutside,
      build: '<build><item objectid="20"/><item objectid="21"/></build>'
    }));
    const started = performance.now();
    const model = loader.parse(zip, { beamLattice: { precision: 0.01 } });
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 1500, `168 三角 clippingmesh 的 inside/outside CSG 耗时 ${elapsed.toFixed(1)}ms 应 < 1500ms`);
    const metaIn = model.metadata.beamLattices.find(b => b.objectName === 'Beam20');
    const metaOut = model.metadata.beamLattices.find(b => b.objectName === 'Beam21');
    assert.equal(metaIn.clipping.clippingMeshTriangles, 168);
    assert.equal(metaIn.clipping.applied, true);
    assert.equal(metaOut.clipping.applied, true);
    assert.ok(model.meshes[0].faces.length > 50 && model.meshes[1].faces.length > 50);
    const volIn = computeSignedVolume(model.meshes[0]);
    const volOut = computeSignedVolume(model.meshes[1]);
    // 两种裁剪合起来等于完整 lattice 体积（同一 15 段棱柱，r=0.4, L=2）。
    const latticeVolume = 0.5 * 16 * Math.sin((2 * Math.PI) / 16) * 0.25 * 2;
    assertClose(volIn + volOut, latticeVolume, latticeVolume * 0.03, 'inside + outside 体积守恒（3% 容差）');
    assert.ok(metaIn.clipping.outputTriangles > 100 && metaOut.clipping.outputTriangles > 100, '复杂网格裁剪输出包含切面细分');
  }

  // --- representationmesh 属性解析与平铺/回退 ---
  {
    const rep = boxObjectXml(10, [10, 0, 0], [11, 1, 1], 'pid="6" pindex="0"');
    const beamObj = beamObjectXml(20, 'cap="butt" representationmesh="10"', [[0, 0, 0], [0, 0, 2]], '', 'pid="5" pindex="0"');
    const zip = beamModelZip(rep + beamObj, 20);
    const replaced = loader.parse(zip);
    assert.equal(replaced.metadata.beamLattices[0].geometry.mode, 'representation');
    assert.equal(replaced.meshes[0].faces.length, 12);
    assert.ok(replaced.meshes[0].faces.every(f => f.material === 'color_6_0_0000FFFF'), 'representationmesh 使用替代网格自身属性（蓝）');
    assert.deepEqual(faceBounds(replaced.meshes[0]).min, [10, 0, 0]);
    const lattice = loader.parse(zip, { beamLattice: { useRepresentationMesh: false, radialSegments: 8 } });
    assert.equal(lattice.metadata.beamLattices[0].geometry.mode, 'triangulated');
    assert.equal(lattice.meshes[0].faces.length, 32);
    assert.ok(lattice.meshes[0].faces.every(f => f.material === 'color_5_0_FF0000FF'), '回退三角化使用 lattice 属性（红）');
  }

  // --- clipping/representation 引用错误 ---
  {
    const expectBeamError = (resources, objectId, pattern, label) => {
      assert.throws(() => loader.parse(beamModelZip(resources, objectId)), pattern, label);
    };
    expectBeamError(beamObjectXml(1, 'clippingmode="inside"'), 1, /必须指定 clippingmesh/i, 'clippingmode 非 none 缺 clippingmesh');
    expectBeamError(beamObjectXml(1, 'clippingmode="inside" clippingmesh="99"'), 1, /clippingmesh 引用的 object id=99 不存在/i, 'clippingmesh 引用不存在对象');
    expectBeamError(beamObjectXml(1, 'clippingmode="inside" clippingmesh="1"'), 1, /clippingmesh 不能自引用/i, 'clippingmesh 自引用');
    const forward = beamObjectXml(1, 'clippingmode="inside" clippingmesh="2"') + boxObjectXml(2, [-1, -1, 0], [1, 1, 1]);
    expectBeamError(forward, 1, /clippingmesh 引用的 object id=2 不存在（必须为当前文件中、当前对象之前声明/i, 'clippingmesh 只能引用更早声明的对象');
    const componentsObject = '<object id="2" name="Comp" type="model"><components><component objectid="3"/></components></object>' + boxObjectXml(3, [0, 0, 0], [1, 1, 1]);
    expectBeamError(componentsObject + beamObjectXml(1, 'clippingmode="inside" clippingmesh="2"'), 1, /clippingmesh 引用的 object id=2 必须为 mesh 对象而不是 components/i, 'clippingmesh 不能为 components 对象');
    const latticeRef = beamObjectXml(2, 'cap="butt"') + beamObjectXml(1, 'clippingmode="inside" clippingmesh="2"');
    expectBeamError(latticeRef, 1, /clippingmesh 引用的 object id=2 不能包含 beamlattice/i, 'clippingmesh 不能引用含 beamlattice 的对象');
    const wrongType = boxObjectXml(2, [0, 0, 0], [1, 1, 1], '').replace('type="model"', 'type="support"');
    expectBeamError(wrongType + beamObjectXml(1, 'clippingmode="inside" clippingmesh="2"'), 1, /类型必须为 "model"/i, 'clippingmesh 必须 type=model');
    expectBeamError(boxObjectXml(2, [0, 0, 0], [1, 1, 1], '').replace('type="model"', 'type="support"') + beamObjectXml(1, 'representationmesh="2"'), 1, /类型必须为 "model"/i, 'representationmesh 必须 type=model');
    expectBeamError(beamObjectXml(1, 'representationmesh="1"'), 1, /representationmesh 不能自引用/i, 'representationmesh 自引用');
    expectBeamError(beamObjectXml(1, 'representationmesh="99"'), 1, /representationmesh 引用的 object id=99 不存在/i, 'representationmesh 引用不存在');
  }
}

// ===========================================================================
// 10. Image codecs (PNG/JPEG/inflate) & multiproperties edge cases
// ===========================================================================
{
  // --- inflate/zlib/stored ---
  const sample = new TextEncoder().encode('three-mf-inflate-test-'.repeat(200));
  const deflated = deflateRawSync(sample);
  assert.equal(Buffer.compare(Buffer.from(inflateRaw(new Uint8Array(deflated))), Buffer.from(sample)), 0, 'inflateRaw 与 Node zlib 一致');
  assert.equal(Buffer.compare(Buffer.from(zlibInflate(zlibStore(sample))), Buffer.from(sample)), 0, 'zlibStore/zlibInflate 往返');
  assert.equal(Buffer.compare(Buffer.from(zlibInflate(new Uint8Array(deflateSync(sample)))), Buffer.from(sample)), 0, 'zlibInflate 解压 Node zlib 流');
  assert.throws(() => inflateRaw(new Uint8Array([0xff, 0xff, 0x00])), /DEFLATE|Huffman|zlib/i, '非法 deflate 报错');

  // --- PNG roundtrip + sampling tile styles/filter ---
  const rgba = new Uint8Array([255, 0, 0, 255, 0, 255, 0, 128, 0, 0, 255, 255, 255, 255, 255, 0]);
  const png = encodePngRgba({ width: 2, height: 2, data: rgba });
  const decoded = decodePng(png);
  assert.deepEqual([decoded.width, decoded.height], [2, 2]);
  assert.deepEqual(Array.from(decoded.data), Array.from(rgba));
  assert.equal(decoded.contentType, 'image/png');
  assert.equal(decodeImageData(png, 'image/png').data.length, 16);
  assert.equal(decodeImageData(png).width, 2, '无 contentType 时按 PNG 魔数探测');
  assert.throws(() => decodeImageData(new Uint8Array([1, 2, 3]), 'image/png'), /PNG 签名|缺少 PNG 签名/i, '损坏 PNG 报错');
  assert.throws(() => decodeImageData(new Uint8Array([1, 2, 3]), 'image/jpeg'), /SOI|JPEG/i, '损坏 JPEG 报错');
  assert.throws(() => decodeImageData(new Uint8Array([1, 2, 3]), 'image/bmp'), /无法识别/i, '未知格式报错');
  const near = (sampleValue, r, g, b, a, label) => {
    assertClose(sampleValue.r, r, 0.02, `${label}.r`);
    assertClose(sampleValue.g, g, 0.02, `${label}.g`);
    assertClose(sampleValue.b, b, 0.02, `${label}.b`);
    assertClose(sampleValue.a, a, 0.02, `${label}.a`);
  };
  near(sampleDecodedImage(decoded, 0.25, 0.25, { filter: 'nearest' }), 1, 0, 0, 1, 'nearest (0.25,0.25) 红');
  near(sampleDecodedImage(decoded, 0.75, 0.25, { filter: 'nearest' }), 0, 1, 0, 128 / 255, 'nearest (0.75,0.25) 半透明绿');
  near(sampleDecodedImage(decoded, 1.25, 0.25, { filter: 'nearest', tileStyleU: 'wrap' }), 1, 0, 0, 1, 'wrap u=1.25 → 0.25 红');
  near(sampleDecodedImage(decoded, -0.25, 0.25, { filter: 'nearest', tileStyleU: 'mirror' }), 1, 0, 0, 1, 'mirror u=-0.25 → 0.25');
  near(sampleDecodedImage(decoded, -0.25, 0.25, { filter: 'nearest', tileStyleU: 'clamp' }), 1, 0, 0, 1, 'clamp u=-0.25 → 0 红');
  near(sampleDecodedImage(decoded, 1.5, 0.25, { filter: 'nearest', tileStyleU: 'none' }), 0, 0, 0, 0, 'none 越界透明');
  near(sampleDecodedImage(decoded, 0.5, 0.25, { filter: 'linear', tileStyleU: 'wrap', tileStyleV: 'wrap' }), 0.5, 0.5, 0, (1 + 128 / 255) / 2, 'linear 在像素中心之间平均');
  // 非 RGBA PNG 变体（灰度 / 调色板 / 16 位）由真实 PNG 字节覆盖：用 zlib 构造灰度 2x1。
  const grayRaw = Buffer.from([0, 10, 240]);
  const grayChunk = (type, payload) => {
    const out = Buffer.alloc(12 + payload.length);
    out.writeUInt32BE(payload.length, 0);
    out.write(type, 4, 'ascii');
    payload.copy(out, 8);
    // 复用 PNG 编码器的 CRC 算法：计算 type+payload 的 CRC32
    let crc = 0xffffffff;
    for (let i = 4; i < 8 + payload.length; i++) {
      crc ^= out[i];
      for (let b = 0; b < 8; b++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
    out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 8 + payload.length);
    return out;
  };
  const grayIhdr = Buffer.alloc(13);
  grayIhdr.writeUInt32BE(2, 0); grayIhdr.writeUInt32BE(1, 4); grayIhdr[8] = 8; grayIhdr[9] = 0;
  const grayPng = Buffer.concat([png.subarray(0, 8), grayChunk('IHDR', grayIhdr), grayChunk('IDAT', deflateSync(grayRaw)), grayChunk('IEND', Buffer.alloc(0))]);
  const grayDecoded = decodeImageData(new Uint8Array(grayPng), 'image/png');
  assert.deepEqual(Array.from(grayDecoded.data), [10, 10, 10, 255, 240, 240, 240, 255], '灰度 PNG 解码');

  // --- JPEG direct decode (quadrant fixture) ---
  const QUAD_JPG_BASE64 = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/2wBDAQICAgICAgUDAwUKBwYHCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wAARCAAQABADAREAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD4vr+Uz/fw/Siv5bP+Fc/Buv8AtMP9WD+xSv8AgDP6oP/Z';
  const jpegBytes = new Uint8Array(Buffer.from(QUAD_JPG_BASE64, 'base64'));
  const jpeg = decodeImageData(jpegBytes, 'image/jpeg');
  assert.deepEqual([jpeg.width, jpeg.height, jpeg.contentType], [16, 16, 'image/jpeg']);
  const jp = (x, y) => sampleDecodedImage(jpeg, (x + 0.5) / 16, (y + 0.5) / 16, { filter: 'nearest' });
  const jr = jp(3, 3), jg = jp(12, 3), jb = jp(3, 12), jy = jp(12, 12);
  assert.ok(jr.r > 0.85 && jr.g < 0.15 && jr.b < 0.15, 'JPEG 红象限');
  assert.ok(jg.g > 0.85 && jg.r < 0.15 && jg.b < 0.15, 'JPEG 绿象限');
  assert.ok(jb.b > 0.85 && jb.r < 0.15 && jb.g < 0.15, 'JPEG 蓝象限');
  assert.ok(jy.r > 0.85 && jy.g > 0.85 && jy.b < 0.25, 'JPEG 黄象限');

  // --- Multiproperties in-memory: data URI PNG, tile styles, options, corrupt/missing ---
  const pngBytes = encodePngRgba({ width: 2, height: 2, data: rgba });
  const pngUri = `data:image/png;base64,${Buffer.from(pngBytes).toString('base64')}`;
  const buildMultiModel = ({ texId = 10, uri = pngUri, tileStyle = '', multiAttrs = 'pids="5 11" blendmethods="mix"', multis = '<m:multi pindices="0 0"/><m:multi pindices="0 1"/>', pid = 12 } = {}) => makeModelXml({
    resources: `
      <m:colorgroup id="5"><m:color color="#0000FFFF"/></m:colorgroup>
      <m:texture2d id="${texId}" path="${uri}" contenttype="image/png" ${tileStyle} />
      <m:texture2dgroup id="11" texid="${texId}"><m:tex2coord u="0.25" v="0.25"/><m:tex2coord u="0.75" v="0.25"/></m:texture2dgroup>
      <m:multiproperties id="12" ${multiAttrs}>${multis}</m:multiproperties>
      <object id="1" name="Multi" type="model" pid="${pid}" pindex="0"><mesh>
        <vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices>
        <triangles><triangle v1="0" v2="1" v3="2" p1="0" p2="1" p3="0"/></triangles></mesh></object>`,
    build: '<build><item objectid="1"/></build>'
  });
  {
    const model = loader.parse(zip3mf(buildMultiModel()));
    const mat = model.materials.multi_12_0;
    assertVec3Close(mat.diffuse, [1, 0, 0], 2e-2, 'data URI PNG 逐像素混合参考色（红 opaque over 蓝）');
    assert.equal(mat.multiProperties.bakedTexture.width, 2);
    const memBaked = decodeImageData(mat.diffuseMap.embeddedContent, 'image/png').data;
    assert.equal(memBaked[0], 255);
    assert.ok(memBaked[5] > 150 && memBaked[6] > 150, '半透明绿 over 蓝 的逐像素混合结果');
    assert.equal(mat.diffuseMap.baked, true);
    // bake=false：仍采样参考色/alpha，但不生成合成纹理；diffuseMap 回退最后纹理图层。
    const noBake = loader.parse(zip3mf(buildMultiModel()), { bakeMultiPropertiesTextures: false });
    const noBakeMat = noBake.materials.multi_12_0;
    assertVec3Close(noBakeMat.diffuse, [1, 0, 0], 2e-2, 'bake=false 仍求值参考色');
    assert.equal(noBakeMat.diffuseMap.file, pngUri);
    assert.equal(noBakeMat.multiProperties.bakedTexture, undefined);
    // decodeTextures=false：不解码，回退颜色图层混合（蓝）且无合成纹理。
    const noDecode = loader.parse(zip3mf(buildMultiModel()), { decodeTextures: false });
    assertVec3Close(noDecode.materials.multi_12_0.diffuse, [0, 0, 1], 1e-5, 'decodeTextures=false 回退颜色图层');
    assert.equal(noDecode.materials.multi_12_0.multiProperties.bakedTexture, undefined);
    assert.equal(noDecode.metadata.textures[0].decoded, false);
    // maxBakedTextureSize=1：缩采样为 1x1。
    const small = loader.parse(zip3mf(buildMultiModel()), { maxBakedTextureSize: 1 });
    assert.equal(small.materials.multi_12_0.multiProperties.bakedTexture.width, 1);
    assert.equal(small.materials.multi_12_0.multiProperties.bakedTexture.height, 1);
    const center = decodeImageData(small.materials.multi_12_0.diffuseMap.embeddedContent, 'image/png').data;
    assert.ok(center[0] > 100 && center[1] > 100 && center[2] > 100, '1x1 合成纹理为混合后的平均色');
    // 损坏 data URI PNG → 记录错误，不抛错、无合成纹理。
    const badUri = 'data:image/png;base64,AQID';
    const bad = loader.parse(zip3mf(buildMultiModel({ uri: badUri })));
    assertVec3Close(bad.materials.multi_12_0.diffuse, [0, 0, 1], 1e-5, '损坏图像回退颜色图层');
    assert.equal(bad.materials.multi_12_0.multiProperties.bakedTexture, undefined);
    assert.equal(bad.metadata.textureDecodeErrors.length, 1);
    assert.match(bad.metadata.textureDecodeErrors[0].error, /PNG 签名/i);
    assert.equal(bad.materials.multi_12_0.multiProperties.layers[1].decoded, false);
    // 缺失外部纹理 → 记录 missingTextureParts、不生成合成纹理。
    const missing = loader.parse(zip3mf(buildMultiModel({ uri: '/3D/missing.png' })));
    assertVec3Close(missing.materials.multi_12_0.diffuse, [0, 0, 1], 1e-5, '缺失纹理回退颜色图层');
    assert.equal(missing.materials.multi_12_0.multiProperties.bakedTexture, undefined);
    assert.equal(missing.metadata.missingTextureParts.length, 1);
    // multiply 混合：蓝 * 红50% = 黑/透明？RGB 线性乘 + alpha 累积。
    const mul = loader.parse(zip3mf(buildMultiModel({ multiAttrs: 'pids="5 11" blendmethods="multiply"', multis: '<m:multi pindices="0 0"/><m:multi pindices="0 0"/>' })));
    assertVec3Close(mul.materials.multi_12_0.diffuse, [0, 0, 0], 1e-5, '蓝 × 红 = 黑');
    assert.ok(mul.materials.multi_12_0.multiProperties.bakedTexture, 'multiply 亦可烘焙');
    // 纹理层为 base（非末层）时 alpha 按规范视为不透明；非 base 层使用 alpha。
    const baseTex = loader.parse(zip3mf(makeModelXml({
      resources: `
        <m:colorgroup id="5"><m:color color="#00000000"/></m:colorgroup>
        <m:texture2d id="10" path="${pngUri}" contenttype="image/png" filter="nearest" />
        <m:texture2dgroup id="11" texid="10"><m:tex2coord u="0.75" v="0.25"/></m:texture2dgroup>
        <m:multiproperties id="12" pids="11 5" blendmethods="mix"><m:multi pindices="0 0"/></m:multiproperties>
        <object id="1" name="BaseTex" type="model" pid="12" pindex="0"><mesh>
          <vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices>
          <triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object>`,
      build: '<build><item objectid="1"/></build>'
    })));
    const baseMat = baseTex.materials.multi_12_0;
    assertClose(baseMat.opacity, 1, 1e-5, '纹理作为 base 层 alpha 视为不透明（像素 alpha=128/255 被忽略）');
    assertVec3Close(baseMat.diffuse, [0, 1, 0], 2e-2, 'base 纹理像素绿色');
    // tilestyleu/v=none：非 base 层越界 alpha=0（不贡献）；base 层行为等同 clamp。
    const noneModel = (pids) => makeModelXml({
      resources: `
        <m:colorgroup id="5"><m:color color="#0000FFFF"/></m:colorgroup>
        <m:texture2d id="10" path="${pngUri}" contenttype="image/png" tilestyleu="none" tilestylev="none" filter="nearest" />
        <m:texture2dgroup id="11" texid="10"><m:tex2coord u="1.5" v="0.5"/></m:texture2dgroup>
        <m:multiproperties id="12" pids="${pids}" blendmethods="mix"><m:multi pindices="0 0"/></m:multiproperties>
        <object id="1" name="NoneTex" type="model" pid="12" pindex="0"><mesh>
          <vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices>
          <triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object>`,
      build: '<build><item objectid="1"/></build>'
    });
    const nonBaseNone = loader.parse(zip3mf(noneModel('5 11')));
    assertVec3Close(nonBaseNone.materials.multi_12_0.diffuse, [0, 0, 1], 1e-5, 'none 非 base 越界透明，不覆盖底色');
    assertClose(nonBaseNone.materials.multi_12_0.opacity, 1, 1e-5);
    const baseNone = loader.parse(zip3mf(noneModel('11')));
    assertVec3Close(baseNone.materials.multi_12_0.diffuse, [1, 1, 1], 2e-2, 'none 作为 base 行为等同 clamp（u=1.5 取右边界白色像素）');
    assertClose(baseNone.materials.multi_12_0.opacity, 1, 1e-5);
    // composite 作为 multiproperties 图层与半透明颜色图层混合（验证 composite 参与逐像素/颜色混合）。
    const compMulti = loader.parse(zip3mf(makeModelXml({
      resources: `
        <basematerials id="30"><base name="Red" displaycolor="#FF0000"/><base name="Blue" displaycolor="#0000FF"/></basematerials>
        <m:compositematerials id="31" matid="30" matindices="0 1"><m:composite values="1 1"/></m:compositematerials>
        <m:colorgroup id="32"><m:color color="#00FF0080"/></m:colorgroup>
        <m:multiproperties id="33" pids="31 32" blendmethods="mix"><m:multi pindices="0 0"/></m:multiproperties>
        <object id="1" name="CompMulti" type="model" pid="33" pindex="0"><mesh>
          <vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices>
          <triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object>`,
      build: '<build><item objectid="1"/></build>'
    })));
    const compMat = compMulti.materials.multi_33_0;
    const purpleLinear = 0.5;
    const greenA = 128 / 255;
    const expR = linearToSrgb(purpleLinear * (1 - greenA));
    const expG = linearToSrgb(greenA);
    const expB = linearToSrgb(purpleLinear * (1 - greenA));
    assertVec3Close(compMat.diffuse, [expR, expG, expB], 2e-2, 'composite × 半透明 colorgroup 混合参考色');
    assert.equal(compMat.multiProperties.layers[0].kind, 'compositematerials');
    assert.equal(compMat.multiProperties.layers[0].color, '#BC00BCFF');
    // 纯颜色图层（无纹理图层）不生成合成纹理，采样求值结果已反映到 Material.diffuse / opacity。
    assert.equal(compMat.multiProperties.bakedTexture, undefined);
    assert.equal(compMat.diffuseMap, undefined);
    assertClose(compMat.opacity, 1, 1e-5, 'mix alpha = a + 1*(1-a) = 1');
  }
}

// ===========================================================================
// 11. Slice fill in-memory: holes/overlap/bowtie/islands/fill rules/options
// ===========================================================================
{
  const square = (x0, y0, x1, y1, ccw = true) => {
    const pts = [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }];
    return ccw ? pts : pts.reverse();
  };
  const triAreaSum = result => result.triangles.reduce((sum, tri) => {
    const a = result.points[tri.indices[0]], b = result.points[tri.indices[1]], c = result.points[tri.indices[2]];
    return sum + Math.abs((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)) / 2;
  }, 0);
  const checkCCW = (result, label) => {
    for (const tri of result.triangles) {
      const a = result.points[tri.indices[0]], b = result.points[tri.indices[1]], c = result.points[tri.indices[2]];
      assert.ok((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x) > 0, `${label}: 填充三角形应为 CCW`);
    }
  };
  {
    const hole = triangulateSliceRings([{ points: square(0, 0, 4, 4), polygonIndex: 0 }, { points: square(1, 1, 3, 3, false), polygonIndex: 1 }]);
    assert.equal(hole.method, 'earcut');
    assert.equal(hole.triangles.length, 8);
    assertClose(triAreaSum(hole), 12, 1e-6, '带孔面积 16-4');
    checkCCW(hole, 'hole');
    const overlap = triangulateSliceRings([{ points: square(0, 0, 2, 2), polygonIndex: 0 }, { points: square(1, 1, 3, 3), polygonIndex: 0 }]);
    assert.equal(overlap.method, 'arrangement');
    assertClose(triAreaSum(overlap), 7, 1e-6, '重叠正方形并集面积 4+4-1');
    checkCCW(overlap, 'overlap');
    const bow = triangulateSliceRings([{ points: [{ x: 0, y: 0 }, { x: 2, y: 2 }, { x: 2, y: 0 }, { x: 0, y: 2 }], polygonIndex: 0 }]);
    assert.equal(bow.method, 'arrangement');
    assert.equal(bow.triangles.length, 1);
    assertClose(triAreaSum(bow), 1, 1e-6, '蝴蝶结正 winding 单叶面积 1（负叶不填充）');
    const cwOnly = triangulateSliceRings([{ points: square(0, 0, 2, 2, false), polygonIndex: 0 }]);
    assert.equal(cwOnly.triangles.length, 0, '仅 CW 轮廓在 positive fill rule 下不填充');
    const island = triangulateSliceRings([
      { points: square(0, 0, 6, 6), polygonIndex: 0 },
      { points: square(1, 1, 5, 5, false), polygonIndex: 1 },
      { points: square(2, 2, 4, 4), polygonIndex: 2 }
    ]);
    assert.equal(island.method, 'earcut');
    assertClose(triAreaSum(island), 24, 1e-6, '岛屿嵌套面积 36-16+4');
    // fillRule: nonzero=7, evenodd=6（重叠区 winding=2 不填充）。
    const nonzero = triangulateSliceRings([{ points: square(0, 0, 2, 2), polygonIndex: 0 }, { points: square(1, 1, 3, 3), polygonIndex: 0 }], { fillRule: 'nonzero' });
    assertClose(triAreaSum(nonzero), 7, 1e-6, 'nonzero 并集面积 7');
    const evenodd = triangulateSliceRings([{ points: square(0, 0, 2, 2), polygonIndex: 0 }, { points: square(1, 1, 3, 3), polygonIndex: 0 }], { fillRule: 'evenodd' });
    assertClose(triAreaSum(evenodd), 6, 1e-6, 'evenodd 对称差面积 6');
    const forced = triangulateSliceRings([{ points: square(0, 0, 4, 4), polygonIndex: 0 }, { points: square(1, 1, 3, 3, false), polygonIndex: 1 }], { method: 'arrangement' });
    assert.equal(forced.method, 'arrangement');
    assertClose(triAreaSum(forced), 12, 1e-6, '强制 arrangement 后端面积一致');
  }

  // --- Model-level slice options & edge cases ---
  const sliceModel = ({ polygons, objectType = 'model', stackId = '1', attrs = '', extraStack = '' }) => makeModelXml({
    resources: `
      <m:colorgroup id="20"><m:color color="#FF0000FF"/><m:color color="#00FF00FF"/></m:colorgroup>
      <s:slicestack id="${stackId}" zbottom="0">${extraStack}${polygons}</s:slicestack>
      <object id="2" name="SliceObj" type="${objectType}" pid="20" pindex="0" s:slicestackid="${stackId}" ${attrs}><mesh>
        <vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices>
        <triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object>`,
    build: '<build><item objectid="2"/></build>'
  });
  const closedSquareSlice = '<s:slice ztop="1"><s:vertices><s:vertex x="0" y="0"/><s:vertex x="2" y="0"/><s:vertex x="2" y="2"/><s:vertex x="0" y="2"/></s:vertices>'
    + '<s:polygon startv="0"><s:segment v2="1" pid="20" p1="0" p2="1"/><s:segment v2="2" pid="20" p1="1" p2="0"/>'
    + '<s:segment v2="3" pid="20" p1="0" p2="1"/><s:segment v2="0" pid="20" p1="1" p2="0"/></s:polygon></s:slice>';
  {
    const support = loader.parse(zip3mf(sliceModel({ polygons: closedSquareSlice, objectType: 'support' })));
    const meta = support.metadata.sliceObjects[0];
    assert.equal(meta.fillEnabled, false);
    assert.equal(meta.filledTriangleCount, 0);
    assert.match(meta.fillSkipReason, /support/);
    assert.equal(support.meshes[0].lines.length, 4, 'support 类型仍输出轮廓线');
    assert.equal(support.meshes[0].faces.length, 1, '仅 core 三角，不填充');
    const disabled = loader.parse(zip3mf(sliceModel({ polygons: closedSquareSlice })), { sliceFill: false });
    assert.equal(disabled.metadata.sliceObjects[0].fillEnabled, false);
    assert.match(disabled.metadata.sliceObjects[0].fillSkipReason, /sliceFill=false/);
    assert.equal(disabled.meshes[0].faces.length, 1);
    const openPolygonSlice = '<s:slice ztop="1"><s:vertices><s:vertex x="0" y="0"/><s:vertex x="2" y="0"/><s:vertex x="2" y="2"/></s:vertices>'
      + '<s:polygon startv="0"><s:segment v2="1"/><s:segment v2="2"/></s:polygon></s:slice>';
    const open = loader.parse(zip3mf(sliceModel({ polygons: openPolygonSlice })));
    const openMeta = open.metadata.sliceObjects[0];
    assert.equal(openMeta.filledTriangleCount, 0);
    assert.match(openMeta.fillSkipReason, /未闭合/);
    assert.equal(openMeta.sliceFillStats[0].openPolygonCount, 1);
    assert.equal(open.meshes[0].lines.length, 2, '开放轮廓线仍输出');
    // 自交蝴蝶结（经 segment 闭合）：positive 单叶面积 1，使用 arrangement 后端。
    const bowSlice = '<s:slice ztop="1"><s:vertices><s:vertex x="0" y="0"/><s:vertex x="2" y="2"/><s:vertex x="2" y="0"/><s:vertex x="0" y="2"/></s:vertices>'
      + '<s:polygon startv="0"><s:segment v2="1"/><s:segment v2="2"/><s:segment v2="3"/><s:segment v2="0"/></s:polygon></s:slice>';
    const bowModel = loader.parse(zip3mf(sliceModel({ polygons: bowSlice })));
    assert.equal(bowModel.metadata.sliceObjects[0].fillMethod, 'arrangement');
    assertClose(bowModel.metadata.sliceObjects[0].fillArea, 1, 1e-6, '自交切片正 winding 面积');
    assert.equal(bowModel.metadata.sliceObjects[0].filledTriangleCount, 1);
    // 两个 CCW 重叠多边形：evenodd 填充规则与 positive 不同（6 vs 7）。
    const overlapSlice = '<s:slice ztop="1"><s:vertices>'
      + '<s:vertex x="0" y="0"/><s:vertex x="2" y="0"/><s:vertex x="2" y="2"/><s:vertex x="0" y="2"/>'
      + '<s:vertex x="1" y="1"/><s:vertex x="3" y="1"/><s:vertex x="3" y="3"/><s:vertex x="1" y="3"/></s:vertices>'
      + '<s:polygon startv="0"><s:segment v2="1"/><s:segment v2="2"/><s:segment v2="3"/><s:segment v2="0"/></s:polygon>'
      + '<s:polygon startv="4"><s:segment v2="5"/><s:segment v2="6"/><s:segment v2="7"/><s:segment v2="4"/></s:polygon></s:slice>';
    const positiveModel = loader.parse(zip3mf(sliceModel({ polygons: overlapSlice })));
    assertClose(positiveModel.metadata.sliceObjects[0].fillArea, 7, 1e-6, 'positive 重叠切片面积 7');
    assert.equal(positiveModel.metadata.sliceObjects[0].fillMethod, 'arrangement');
    const evenoddModel = loader.parse(zip3mf(sliceModel({ polygons: overlapSlice })), { sliceFillRule: 'evenodd' });
    assertClose(evenoddModel.metadata.sliceObjects[0].fillArea, 6, 1e-6, 'evenodd 重叠切片面积 6');
    // sliceTriangulation=arrangement 强制后端。
    const forcedModel = loader.parse(zip3mf(sliceModel({ polygons: closedSquareSlice })), { sliceTriangulation: 'arrangement' });
    assert.equal(forcedModel.metadata.sliceObjects[0].fillMethod, 'arrangement');
    assertClose(forcedModel.metadata.sliceObjects[0].fillArea, 4, 1e-6);
  }
}

// ===========================================================================
// 12. Alternatives in-memory, PBR completeness, triangle set errors
// ===========================================================================
{
  const triAt = (id, name, x, attrs = '') => `<object id="${id}" name="${name}" type="model" ${attrs}><mesh>`
    + `<vertices><vertex x="${x}" y="0" z="0"/><vertex x="${x + 1}" y="0" z="0"/><vertex x="${x}" y="1" z="0"/></vertices>`
    + '<triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object>';
  const altModel = ({ alternatives, hostResolution = 'lowres', extraResources = '' }) => makeModelXml({
    resources: `
      ${triAt(1, 'AltLow', 9, 'modelresolution="lowres"')}
      ${triAt(2, 'AltFull', 5, 'modelresolution="fullres"')}
      ${triAt(3, 'AltObs', 7, 'modelresolution="obfuscated"')}
      ${triAt(4, 'HostLeaf', 11)}
      ${extraResources}
      <object id="10" name="Host" type="model" modelresolution="${hostResolution}">
        <components><component objectid="4"/></components>
        <pa:alternatives>${alternatives}</pa:alternatives>
      </object>`,
    build: '<build><item objectid="10"/></build>'
  });
  {
    const fullAlternatives = '<pa:alternative objectid="1" UUID="11111111-1111-4111-8111-111111111111" modelresolution="lowres"/>'
      + '<pa:alternative objectid="2" UUID="22222222-2222-4222-8222-222222222222" modelresolution="fullres"/>'
      + '<pa:alternative objectid="3" UUID="33333333-3333-4333-8333-333333333333" modelresolution="obfuscated"/>';
    const xml = altModel({ alternatives: fullAlternatives });
    const auto = loader.parse(zip3mf(xml));
    assert.equal(auto.meshes[0].name, 'AltFull');
    assert.equal(auto.meshes[0].vertices[0], 5);
    assert.equal(auto.meshes[0].modelResolution, 'fullres');
    assert.equal(auto.meshes[0].buildItem.alternativeIndex, 1);
    assert.equal(auto.meshes[0].buildItem.resolvedObjectId, 2);
    assert.equal(auto.metadata.production.alternatives.length, 3);
    assert.equal(auto.metadata.production.alternativeSelections.find(s => s.decision === 'selected').selectedObjectId, 2);
    const low = loader.parse(zip3mf(xml), { modelResolution: 'lowres' });
    assert.equal(low.meshes[0].name, 'AltLow');
    assert.equal(low.meshes[0].vertices[0], 9);
    assert.equal(low.meshes[0].buildItem.alternativeIndex, 0);
    const obs = loader.parse(zip3mf(xml), { modelResolution: 'obfuscated' });
    assert.equal(obs.meshes[0].name, 'AltObs');
    const off = loader.parse(zip3mf(xml), { useAlternatives: false });
    assert.equal(off.meshes[0].name, 'Host');
    assert.equal(off.meshes[0].vertices[0], 11);
    assert.equal(off.metadata.alternativeSelectionCount, 0);
    // 显式分辨率无匹配 → 明确报错；allowResolutionFallback 允许回退到优先级最高可用项。
    const noFull = altModel({ alternatives: '<pa:alternative objectid="1" UUID="11111111-1111-4111-8111-111111111111" modelresolution="lowres"/>' });
    assert.throws(() => loader.parse(zip3mf(noFull), { modelResolution: 'fullres' }), /没有符合 modelResolution="fullres"/i, '无匹配分辨率报错');
    const fallback = loader.parse(zip3mf(noFull), { modelResolution: 'fullres', allowResolutionFallback: true });
    assert.equal(fallback.meshes[0].name, 'AltLow', '回退时按分辨率优先级 + 声明顺序选 alt 1（lowres 优先于 enclosing 同分辨率）');

    // 外部 path 替代表示
    const extPart = makeModelXml({ namespaces: `xmlns="${CORE_NS_URI}"`, resources: triAt(5, 'ExtAlt', 42), build: null });
    const externalRoot = makeModelXml({
      resources: `<object id="1" name="ExtHost" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object>`
        + '<object id="10" name="ExtHostAlt" type="model"><components><component objectid="1"/></components><pa:alternatives>'
        + '<pa:alternative objectid="5" UUID="55555555-5555-4555-8555-555555555555" path="/Parts/alt.model" modelresolution="fullres"/>'
        + '</pa:alternatives></object>',
      build: '<build><item objectid="10"/></build>'
    });
    const extZip = zip3mf(externalRoot, [{ name: 'Parts/alt.model', data: extPart, method: 8 }]);
    const extParsed = loader.parse(extZip);
    assert.equal(extParsed.meshes[0].name, 'ExtAlt');
    assert.equal(extParsed.meshes[0].vertices[0], 42);
    assert.deepEqual(extParsed.metadata.externalModelParts, ['Parts/alt.model']);
    const extSel = extParsed.metadata.production.alternativeSelections.find(item => item.decision === 'selected');
    assert.equal(extSel.selectedPartPath, 'Parts/alt.model');
    assert.equal(extSel.selectedObjectId, 5);
    assert.equal(extSel.path, '/Parts/alt.model');
    assert.equal(extSel.uuid, '55555555-5555-4555-8555-555555555555');

    // 缺失的替代 part 被跳过并回退到 enclosing 对象（记录 skipped 原因）
    const missingAltRoot = makeModelXml({
      resources: triAt(1, 'Leaf', 11) + '<object id="10" name="MissingAltHost" type="model" modelresolution="lowres">'
        + '<components><component objectid="1"/></components><pa:alternatives>'
        + '<pa:alternative objectid="5" UUID="66666666-6666-4666-8666-666666666666" path="/Parts/missing.model" modelresolution="lowres"/>'
        + '</pa:alternatives></object>',
      build: '<build><item objectid="10"/></build>'
    });
    const missingAlt = loader.parse(zip3mf(missingAltRoot));
    assert.equal(missingAlt.meshes[0].name, 'MissingAltHost');
    assert.equal(missingAlt.metadata.production.alternativeSelections.length, 2, 'skipped + selected(enclosing)');
    assert.equal(missingAlt.metadata.production.alternativeSelections[0].decision, 'skipped');
    assert.match(missingAlt.metadata.production.alternativeSelections[0].reason, /missing\.model|不存在/);
    assert.equal(missingAlt.metadata.production.alternativeSelections[1].selectedKind, 'object');

    // 替代目标自身再包含 alternatives → 规范 MUST NOT，明确报错。
    const nestedAlt = altModel({
      alternatives: '<pa:alternative objectid="20" UUID="77777777-7777-4777-8777-777777777777" modelresolution="fullres"/>',
      extraResources: '<object id="20" name="Nested" type="model"><components><component objectid="4"/></components><pa:alternatives><pa:alternative objectid="4" UUID="88888888-8888-4888-8888-888888888888" modelresolution="fullres"/></pa:alternatives></object>'
    });
    assert.throws(() => loader.parse(zip3mf(nestedAlt)), /不得再包含 alternatives/i, '替代目标不得再含 alternatives');
  }

  // --- PBR display properties completeness (metadata + Material.pbr) ---
  {
    const pbrModel = loader.parse(zip3mf(makeModelXml({
      resources: `
        <m:pbspeculardisplayproperties id="1"><m:pbspecular name="Spec" specularcolor="#336699" glossiness="0.75"/></m:pbspeculardisplayproperties>
        <m:pbmetallicdisplayproperties id="2"><m:pbmetallic name="Metal" metallicness="0.8" roughness="0.25"/></m:pbmetallicdisplayproperties>
        <m:pbspeculartexturedisplayproperties id="3" name="SpecTex" speculartextureid="10" glossinesstextureid="11" diffusefactor="#808080" specularfactor="#AABBCC" glossinessfactor="0.6"/>
        <m:pbmetallictexturedisplayproperties id="4" name="MetalTex" metallictextureid="10" roughnesstextureid="11" basecolorfactor="#CCCCCC" metallicfactor="0.9" roughnessfactor="0.4"/>
        <m:translucentdisplayproperties id="5"><m:translucent name="Resin" attenuation="0.5 0.6 0.7" refractiveindex="1.3 1.3 1.3" roughness="0.1"/></m:translucentdisplayproperties>
        <m:texture2d id="10" path="/3D/a.png" contenttype="image/png"/>
        <m:texture2d id="11" path="/3D/b.png" contenttype="image/png"/>
        <basematerials id="20" displaypropertiesid="1"><base name="SpecBase" displaycolor="#FF0000"/></basematerials>
        <basematerials id="21" displaypropertiesid="2"><base name="MetalBase" displaycolor="#00FF00"/></basematerials>
        <basematerials id="22" displaypropertiesid="3"><base name="SpecTexBase" displaycolor="#0000FF"/></basematerials>
        <basematerials id="23" displaypropertiesid="4"><base name="MetalTexBase" displaycolor="#FFFF00"/></basematerials>
        <basematerials id="24" displaypropertiesid="5"><base name="ResinBase" displaycolor="#00FFFF"/></basematerials>
        <m:texture2dgroup id="25" texid="10" displaypropertiesid="4"><m:tex2coord u="0" v="0"/></m:texture2dgroup>`,
      build: '<build/>'
    })), { resources: { '3D/a.png': new Uint8Array([1, 2, 3]), '3D/b.png': new Uint8Array([4, 5, 6]) } });
    const spec = pbrModel.materials.SpecBase;
    assert.equal(spec.pbr.kind, 'pbspeculardisplayproperties');
    assert.equal(spec.pbr.workflow, 'specular-glossiness');
    assert.equal(spec.pbr.specularColor, '#336699FF');
    assert.equal(spec.pbr.glossiness, 0.75);
    assert.equal(spec.pbr.roughness, 0.25);
    assert.equal(spec.pbr.specularExponent, 750);
    assertVec3Close(spec.specular, [0x33 / 255, 0x66 / 255, 0x99 / 255], 1e-6, 'specular 映射保持');
    const metal = pbrModel.materials.MetalBase;
    assert.equal(metal.pbr.kind, 'pbmetallicdisplayproperties');
    assert.equal(metal.pbr.metallic, 0.8);
    assert.equal(metal.pbr.metallicness, 0.8);
    assert.equal(metal.pbr.roughness, 0.25);
    const specTex = pbrModel.materials.SpecTexBase;
    assert.equal(specTex.pbr.workflow, 'specular-glossiness');
    assert.equal(specTex.pbr.diffuseFactor, '#808080FF');
    assert.equal(specTex.pbr.specularFactor, '#AABBCCFF');
    assert.equal(specTex.pbr.glossinessFactor, 0.6);
    assertClose(specTex.pbr.roughness, 0.4, 1e-6);
    assert.equal(specTex.pbr.sharedSpecularGlossinessTexture, false);
    assert.deepEqual(specTex.pbr.maps, { specular: '3D/a.png', glossiness: '3D/b.png' });
    const metalTex = pbrModel.materials.MetalTexBase;
    assert.equal(metalTex.pbr.workflow, 'metallic-roughness');
    assert.equal(metalTex.pbr.baseColorFactor, '#CCCCCCFF');
    assert.equal(metalTex.pbr.baseColorAlpha, 1);
    assert.equal(metalTex.pbr.metallicFactor, 0.9);
    assert.equal(metalTex.pbr.roughnessFactor, 0.4);
    assert.equal(metalTex.pbr.maps.metallic, '3D/a.png');
    assert.equal(metalTex.pbr.maps.roughness, '3D/b.png');
    assert.equal(metalTex.metallicMap.file, '3D/a.png');
    assert.equal(metalTex.roughnessMap.file, '3D/b.png');
    const resin = pbrModel.materials.ResinBase;
    assert.equal(resin.pbr.workflow, 'translucent');
    assert.deepEqual(resin.pbr.attenuation, [0.5, 0.6, 0.7]);
    assert.deepEqual(resin.pbr.refractiveIndex, [1.3, 1.3, 1.3]);
    assert.equal(resin.pbr.roughness, 0.1);
    assertClose(resin.pbr.transmission, 0, 1e-5);
    assert.equal(pbrModel.metadata.pbrMaterials.length, 6, '5 个 basematerials + texture2dgroup 共享显示属性材质');
    assert.equal(pbrModel.materials.texture_25_0.pbr.metallicFactor, 0.9);
    assert.ok(pbrModel.metadata.pbrMaterials.some(p => p.materialName === 'MetalTexBase' && p.pbr.metallicFactor === 0.9));
    assert.equal(pbrModel.metadata.displayPropertiesGroups.length, 5);
    const translucentGroup = pbrModel.metadata.displayPropertiesGroups.find(g => g.kind === 'translucentdisplayproperties');
    assert.deepEqual(translucentGroup.entries[0].attenuation, [0.5, 0.6, 0.7]);
    assert.equal(translucentGroup.entries[0].refractiveIndex[0], 1.3);
    const metalTexGroup = pbrModel.metadata.displayPropertiesGroups.find(g => g.kind === 'pbmetallictexturedisplayproperties');
    assert.equal(metalTexGroup.entries[0].metallicTextureIdFile, '3D/a.png');
    assert.equal(metalTexGroup.entries[0].roughnessTextureIdFile, '3D/b.png');
  }

  // --- Triangle Sets errors & option ---
  {
    const triSetModel = (trianglesets, options = {}) => loader.parse(zip3mf(makeModelXml({
      resources: `<object id="1" name="TS" type="model"><mesh>
        <vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="1" y="1" z="0"/><vertex x="0" y="1" z="0"/></vertices>
        <triangles><triangle v1="0" v2="1" v3="2"/><triangle v1="0" v2="2" v3="3"/></triangles>
        <t:trianglesets>${trianglesets}</t:trianglesets></mesh></object>`,
      build: '<build><item objectid="1"/></build>'
    })), options);
    const ok = triSetModel('<t:triangleset name="All" identifier="all"><t:ref index="1"/><t:ref index="0"/><t:ref index="1"/><t:refrange startindex="0" endindex="1"/></t:triangleset>');
    assert.deepEqual(ok.metadata.triangleSets[0].refs, [1, 0], '重复 ref/refrange 去重并保持顺序');
    assert.equal(ok.metadata.triangleSets[0].triangleCount, 2);
    assert.equal(triSetModel('<t:triangleset name="All" identifier="all"><t:ref index="0"/></t:triangleset>', { parseTriangleSets: false }).metadata.triangleSetCount, 0, 'parseTriangleSets=false 跳过');
    assert.throws(() => triSetModel('<t:triangleset name="All" identifier="all"><t:ref index="2"/></t:triangleset>'), /ref index=2 越界/i, 'triangleset ref 越界');
    assert.throws(() => triSetModel('<t:triangleset name="All" identifier="all"><t:refrange startindex="1" endindex="2"/></t:triangleset>'), /refrange endindex=2 越界/i, 'triangleset refrange 越界');
    assert.throws(() => triSetModel('<t:triangleset name="All" identifier="all"><t:refrange startindex="2" endindex="1"/></t:triangleset>'), /不能小于 startindex/i, 'triangleset refrange 逆序');
    assert.throws(() => triSetModel('<t:triangleset name="" identifier="all"><t:ref index="0"/></t:triangleset>'), /缺少 name 或 name 为空/i, 'triangleset 空 name');
    assert.throws(() => triSetModel('<t:triangleset name="All" identifier=""><t:ref index="0"/></t:triangleset>'), /缺少 identifier 或 identifier 为空/i, 'triangleset 空 identifier');
    assert.throws(() => triSetModel('<t:triangleset name="A" identifier="dup"><t:ref index="0"/></t:triangleset><t:triangleset name="B" identifier="dup"><t:ref index="1"/></t:triangleset>'), /identifier="dup".*不唯一/i, 'triangleset identifier 不唯一');
    assert.throws(() => triSetModel('<t:triangleset name="A" identifier="a"><t:unknown/></t:triangleset>'), /仅允许 <ref>\/<refrange>/i, 'triangleset 未知子元素');
  }
}

// ===========================================================================
// 13. Performance sanity: fixture parse stays fast (linear material/beam handling)
// ===========================================================================
{
  const fixture = readFileSync(join(FIXTURE_DIR, 'extensions-complete.3mf'));
  const iterations = 25;
  const start = performance.now();
  for (let i = 0; i < iterations; i++) {
    const m = loader.parse(fixture);
    assert.equal(m.meshes.length, 9);
  }
  const elapsed = performance.now() - start;
  assert.ok(elapsed / iterations < 200, `3MF 扩展夹具平均解析耗时 ${(elapsed / iterations).toFixed(2)}ms 应低于 200ms`);

  const advancedFixture = readFileSync(join(FIXTURE_DIR, 'extensions-advanced.3mf'));
  const advancedKey = Buffer.from('3mf-secure-content-test-key-32b!');
  const advancedIterations = 5;
  const advancedStart = performance.now();
  for (let i = 0; i < advancedIterations; i++) {
    const m = loader.parse(advancedFixture, { secureContentKey: advancedKey });
    assert.equal(m.meshes.length, 11);
  }
  const advancedElapsed = performance.now() - advancedStart;
  assert.ok(
    advancedElapsed / advancedIterations < 500,
    `3MF Advanced 夹具（像素烘焙 + CSG 裁剪 + 解密）平均解析耗时 ${(advancedElapsed / advancedIterations).toFixed(2)}ms 应低于 500ms`
  );
}

console.log('ALL 3MF EXTENSION TESTS PASSED');
