/**
 * 跨格式回归与一致性测试共享工具。
 */
import { strict as assert } from 'node:assert';

/** 单位立方体（24 顶点：每面 4 个独立位置/法线/UV，12 个三角形，外法线绕序）。 */
export function createUnitCubeData() {
  const faceDefs = [
    { normal: [1, 0, 0], corners: [[1, 0, 0], [1, 1, 0], [1, 1, 1], [1, 0, 1]] },
    { normal: [-1, 0, 0], corners: [[0, 0, 0], [0, 0, 1], [0, 1, 1], [0, 1, 0]] },
    { normal: [0, 1, 0], corners: [[0, 1, 0], [0, 1, 1], [1, 1, 1], [1, 1, 0]] },
    { normal: [0, -1, 0], corners: [[0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]] },
    { normal: [0, 0, 1], corners: [[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]] },
    { normal: [0, 0, -1], corners: [[0, 0, 0], [0, 1, 0], [1, 1, 0], [1, 0, 0]] }
  ];
  const positions = [];
  const normals = [];
  const uvs = [];
  const indices = [];
  for (const face of faceDefs) {
    const base = positions.length / 3;
    for (let i = 0; i < 4; i++) {
      positions.push(...face.corners[i]);
      normals.push(...face.normal);
      uvs.push(...([[0, 0], [1, 0], [1, 1], [0, 1]][i]));
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  return { positions, normals, uvs, indices };
}

/** 简化立方体：8 个共享顶点，12 个三角形（位置/索引一致性用）。 */
export function createIndexedCubeData() {
  const positions = [
    0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0,
    0, 0, 1, 1, 0, 1, 1, 1, 1, 0, 1, 1
  ];
  const indices = [
    0, 2, 1, 0, 3, 2, // -Z
    4, 5, 6, 4, 6, 7, // +Z
    0, 1, 5, 0, 5, 4, // -Y
    3, 7, 6, 3, 6, 2, // +Y
    0, 4, 7, 0, 7, 3, // -X
    1, 2, 6, 1, 6, 5  // +X
  ];
  return { positions, indices };
}

function checkNumericArray(value, label) {
  assert.ok(ArrayBuffer.isView(value), `${label} 必须是 TypedArray`);
  assert.ok(!(value instanceof DataView), `${label} 不能是 DataView`);
  for (let i = 0; i < value.length; i++) {
    assert.ok(Number.isFinite(value[i]), `${label}[${i}] 非有限值: ${value[i]}`);
  }
}

/** 校验 Model 输出契约（不依赖具体格式的坐标/单位）。 */
export function assertModelContract(model, label = 'model') {
  assert.ok(model && typeof model === 'object', `${label}: 缺少模型对象`);
  assert.equal(typeof model.name, 'string', `${label}.name 必须是字符串`);
  assert.ok(Array.isArray(model.meshes), `${label}.meshes 必须是数组`);
  assert.ok(model.materials && typeof model.materials === 'object' && !Array.isArray(model.materials), `${label}.materials 必须是对象`);
  assert.ok(Array.isArray(model.materialLibraries), `${label}.materialLibraries 必须是数组`);
  for (const [key, material] of Object.entries(model.materials)) {
    assert.ok(material && typeof material === 'object', `${label}.materials[${key}] 无效`);
    assert.equal(typeof material.name, 'string', `${label}.materials[${key}].name 必须是字符串`);
  }
  if (model.format !== undefined) assert.equal(typeof model.format, 'string');
  if (model.metadata !== undefined) assert.ok(model.metadata && typeof model.metadata === 'object' && !Array.isArray(model.metadata));
  if (model.nodes !== undefined) assert.ok(Array.isArray(model.nodes));
  if (model.animationClips !== undefined) assert.ok(model.animationClips && typeof model.animationClips === 'object');

  for (let mi = 0; mi < model.meshes.length; mi++) {
    const mesh = model.meshes[mi];
    const ml = `${label}.meshes[${mi}](${mesh?.name ?? '?'})`;
    assert.ok(mesh && typeof mesh === 'object', `${ml} 无效`);
    assert.equal(typeof mesh.name, 'string', `${ml}.name 必须是字符串`);
    checkNumericArray(mesh.vertices, `${ml}.vertices`);
    assert.equal(mesh.vertices.length % 4, 0, `${ml}.vertices 长度必须是 4 的倍数（xyzw）`);
    for (let i = 3; i < mesh.vertices.length; i += 4) {
      assert.ok(Number.isFinite(mesh.vertices[i]), `${ml}.vertices w 非有限`);
      assert.ok(Math.abs(mesh.vertices[i] - 1) < 1e-4, `${ml}.vertices[${i}] w=${mesh.vertices[i]}，应为 1`);
    }
    const vertexCount = mesh.vertices.length / 4;
    if (mesh.textureCoordinates !== undefined) {
      checkNumericArray(mesh.textureCoordinates, `${ml}.textureCoordinates`);
      assert.equal(mesh.textureCoordinates.length % 2, 0, `${ml}.textureCoordinates 长度必须是 2 的倍数`);
      assert.ok(mesh.textureCoordinates.length > 0, `${ml}.textureCoordinates 为空数组时应为 undefined`);
    }
    if (mesh.textureCoordinateW !== undefined) {
      checkNumericArray(mesh.textureCoordinateW, `${ml}.textureCoordinateW`);
      assert.equal(mesh.textureCoordinateW.length, mesh.textureCoordinates.length / 2, `${ml}.textureCoordinateW 数量不匹配`);
    }
    if (mesh.normals !== undefined) {
      checkNumericArray(mesh.normals, `${ml}.normals`);
      assert.ok(mesh.normals.length > 0 && mesh.normals.length % 3 === 0, `${ml}.normals 长度非法`);
    }
    if (mesh.tangents !== undefined) {
      checkNumericArray(mesh.tangents, `${ml}.tangents`);
      assert.ok(mesh.tangents.length > 0 && mesh.tangents.length % 4 === 0, `${ml}.tangents 长度非法`);
    }
    if (mesh.colors !== undefined) {
      checkNumericArray(mesh.colors, `${ml}.colors`);
      assert.ok(mesh.colors.length > 0 && mesh.colors.length % 3 === 0, `${ml}.colors 长度非法`);
    }
    if (mesh.colorAlphas !== undefined) {
      checkNumericArray(mesh.colorAlphas, `${ml}.colorAlphas`);
      assert.equal(mesh.colorAlphas.length, mesh.colors.length / 3, `${ml}.colorAlphas 数量不匹配`);
    }
    assert.ok(Array.isArray(mesh.faces), `${ml}.faces 必须是数组`);
    const uvCount = mesh.textureCoordinates ? mesh.textureCoordinates.length / 2 : 0;
    const normalCount = mesh.normals ? mesh.normals.length / 3 : 0;
    const tangentCount = mesh.tangents ? mesh.tangents.length / 4 : 0;
    const colorCount = mesh.colors ? mesh.colors.length / 3 : 0;
    for (let fi = 0; fi < mesh.faces.length; fi++) {
      const face = mesh.faces[fi];
      const fl = `${ml}.faces[${fi}]`;
      assert.ok(face && typeof face === 'object', `${fl} 无效`);
      for (const key of ['vertexIndices', 'textureIndices', 'normalIndices', 'tangentIndices']) {
        assert.ok(face[key] instanceof Uint32Array, `${fl}.${key} 必须是 Uint32Array`);
      }
      assert.ok(face.vertexIndices.length >= 3, `${fl}.vertexIndices 至少 3 个顶点`);
      assert.equal(face.textureIndices.length === 0 || face.textureIndices.length === face.vertexIndices.length, true, `${fl}.textureIndices 长度不匹配`);
      assert.equal(face.normalIndices.length === 0 || face.normalIndices.length === face.vertexIndices.length, true, `${fl}.normalIndices 长度不匹配`);
      assert.equal(face.tangentIndices.length === 0 || face.tangentIndices.length === face.vertexIndices.length, true, `${fl}.tangentIndices 长度不匹配`);
      for (const idx of face.vertexIndices) assert.ok(idx < vertexCount, `${fl}.vertexIndices 越界 ${idx}/${vertexCount}`);
      for (const idx of face.textureIndices) assert.ok(idx < uvCount, `${fl}.textureIndices 越界 ${idx}/${uvCount}`);
      for (const idx of face.normalIndices) assert.ok(idx < normalCount, `${fl}.normalIndices 越界 ${idx}/${normalCount}`);
      for (const idx of face.tangentIndices) assert.ok(idx < tangentCount, `${fl}.tangentIndices 越界 ${idx}/${tangentCount}`);
      if (face.colorIndices !== undefined) {
        assert.ok(face.colorIndices instanceof Uint32Array, `${fl}.colorIndices 必须是 Uint32Array`);
        assert.equal(face.colorIndices.length === 0 || face.colorIndices.length === face.vertexIndices.length, true, `${fl}.colorIndices 长度不匹配`);
        for (const idx of face.colorIndices) assert.ok(idx < colorCount, `${fl}.colorIndices 越界 ${idx}/${colorCount}`);
      }
      if (face.material !== undefined) assert.equal(typeof face.material, 'string', `${fl}.material 必须是字符串`);
    }
    for (const key of ['points', 'lines', 'curves', 'curves2D', 'surfaces', 'connectivities', 'specialCurves', 'specialPoints']) {
      assert.ok(Array.isArray(mesh[key]), `${ml}.${key} 必须是数组`);
    }
  }
}

/** 计算所有网格顶点的轴对齐包围盒。 */
export function computeBounds(model) {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const mesh of model.meshes) {
    const v = mesh.vertices;
    for (let i = 0; i < v.length; i += 4) {
      if (v[i] < minX) minX = v[i]; if (v[i] > maxX) maxX = v[i];
      if (v[i + 1] < minY) minY = v[i + 1]; if (v[i + 1] > maxY) maxY = v[i + 1];
      if (v[i + 2] < minZ) minZ = v[i + 2]; if (v[i + 2] > maxZ) maxZ = v[i + 2];
    }
  }
  return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
}

/** 统计三角化后的三角形数量。 */
export function countTriangles(model) {
  let total = 0;
  for (const mesh of model.meshes) for (const face of mesh.faces) total += Math.max(0, face.vertexIndices.length - 2);
  return total;
}

/** 计算三角网格的有向体积（单位立方体应为 1）。 */
export function computeSignedVolume(model) {
  let volume = 0;
  for (const mesh of model.meshes) {
    const v = mesh.vertices;
    for (const face of mesh.faces) {
      const idx = face.vertexIndices;
      const a = idx[0];
      for (let i = 1; i + 1 < idx.length; i++) {
        const b = idx[i], c = idx[i + 1];
        const ax = v[a * 4], ay = v[a * 4 + 1], az = v[a * 4 + 2];
        const bx = v[b * 4], by = v[b * 4 + 1], bz = v[b * 4 + 2];
        const cx = v[c * 4], cy = v[c * 4 + 1], cz = v[c * 4 + 2];
        volume += (ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)) / 6;
      }
    }
  }
  return volume;
}

/** 断言近似相等（数字或数组）。 */
export function assertNear(actual, expected, epsilon = 1e-4, label = '') {
  if (Array.isArray(actual) || ArrayBuffer.isView(actual)) {
    assert.equal(actual.length, expected.length, `${label} 长度不匹配`);
    for (let i = 0; i < actual.length; i++) assertNear(actual[i], expected[i], epsilon, `${label}[${i}]`);
    return;
  }
  assert.ok(Math.abs(actual - expected) <= epsilon, `${label}: ${actual} != ${expected} (eps=${epsilon})`);
}

// ---------------- 二进制/归档夹具构造工具 ----------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * 构造无压缩（Store）ZIP，适用于 3MF/USDZ 一致性夹具。
 * @param {Record<string, string | Uint8Array>} entries
 */
export function makeStoredZip(entries) {
  const encoder = new TextEncoder();
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const nameBytes = encoder.encode(name);
    const data = typeof content === 'string' ? encoder.encode(content) : content;
    const crc = crc32(data);
    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // UTF-8
    lv.setUint16(8, 0, true);      // store
    lv.setUint16(10, 0, true); lv.setUint16(12, 0, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);
    localChunks.push(local, data);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true); cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true); cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true); cv.setUint16(14, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true); cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true); cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true); cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralChunks.push(central);
    offset += local.length + data.length;
  }
  const centralSize = centralChunks.reduce((sum, c) => sum + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true); ev.setUint16(6, 0, true);
  ev.setUint16(8, centralChunks.length, true);
  ev.setUint16(10, centralChunks.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);
  const total = offset + centralSize + eocd.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const chunk of [...localChunks, ...centralChunks, eocd]) { out.set(chunk, pos); pos += chunk.length; }
  return out;
}

/** 创建动态字节写入器（小端），用于构造二进制夹具。 */
export class ByteWriter {
  constructor() { this.chunks = []; this.length = 0; }
  push(bytes) { this.chunks.push(bytes); this.length += bytes.length; return this; }
  uint8(v) { return this.push(Uint8Array.of(v & 0xff)); }
  uint16(v) { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, v & 0xffff, true); return this.push(b); }
  uint32(v) { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v >>> 0, true); return this.push(b); }
  int32(v) { const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, v, true); return this.push(b); }
  float32(v) { const b = new Uint8Array(4); new DataView(b.buffer).setFloat32(0, v, true); return this.push(b); }
  float64(v) { const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, v, true); return this.push(b); }
  ascii(text) { return this.push(new TextEncoder().encode(text)); }
  cstring(text) { return this.ascii(text).uint8(0); }
  zeros(n) { return this.push(new Uint8Array(n)); }
  build() {
    const out = new Uint8Array(this.length);
    let pos = 0;
    for (const chunk of this.chunks) { out.set(chunk, pos); pos += chunk.length; }
    return out;
  }
}
