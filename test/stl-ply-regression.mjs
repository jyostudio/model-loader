import { strict as assert } from 'node:assert';
import { STLLoader, PLYLoader } from '../dist/index.js';

const near = (actual, expected, eps = 1e-5) => {
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${actual} ~= ${expected}`);
};
const nearArray = (actual, expected, eps = 1e-5) => {
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < expected.length; i++) near(actual[i], expected[i], eps);
};
const asArrayBuffer = (buf) => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
const expectThrow = (fn, pattern, label = '') => {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof Error, `${label}: should throw Error`);
    if (pattern) assert.match(err.message, pattern, `${label}: ${err.message}`);
    return true;
  });
};

function makeBinaryStl({ header = 'binary STL', triangles = [] } = {}) {
  const buf = Buffer.alloc(84 + triangles.length * 50);
  Buffer.from(header, 'latin1').copy(buf, 0, 0, Math.min(80, Buffer.byteLength(header, 'latin1')));
  buf.writeUInt32LE(triangles.length, 80);
  let off = 84;
  for (const tri of triangles) {
    const n = tri.normal ?? [0, 0, 1];
    buf.writeFloatLE(n[0], off); buf.writeFloatLE(n[1], off + 4); buf.writeFloatLE(n[2], off + 8);
    off += 12;
    for (const v of tri.vertices) {
      buf.writeFloatLE(v[0], off); buf.writeFloatLE(v[1], off + 4); buf.writeFloatLE(v[2], off + 8);
      off += 12;
    }
    buf.writeUInt16LE(tri.attribute ?? 0, off);
    off += 2;
  }
  return buf;
}

// ---------------------------------------------------------------------------
// STL: ASCII
// ---------------------------------------------------------------------------
{
  const ascii = [
    '\uFEFF  SoLiD Sci Fi Solid  ',
    '  FaCeT NoRmAl 0 0 2',
    '    OuTeR lOoP',
    '      VeRtEx 0e0 0.0 0',
    '      VeRtEx 1.0E+0 -0e0 0',
    '      VeRtEx 0 1e0 0',
    '    EnDlOoP',
    '  EnDfAcEt',
    '  facet normal 0 0 2',
    '   outer loop',
    '    vertex 0 0 0',
    '    vertex 1 0 0',
    '    vertex 0 1 0',
    '   endloop',
    '  endfacet',
    '  facet normal 0 0 0',
    '   outer loop',
    '    vertex 0 0 0',
    '    vertex 1 0 0',
    '    vertex 0 1 0',
    '   endloop',
    '  endfacet',
    'endsolid Sci Fi Solid'
  ].join('\r\n') + '\r\n';

  const model = new STLLoader().parse(ascii);
  assert.equal(model.format, 'stl');
  assert.equal(model.name, 'Sci Fi Solid');
  assert.equal(model.meshes.length, 1);
  const mesh = model.meshes[0];
  assert.equal(mesh.name, 'Sci Fi Solid');
  assert.ok(mesh.vertices instanceof Float32Array);
  assert.ok(mesh.normals instanceof Float32Array);
  assert.equal(mesh.faces.length, 3);
  // 两个相同位置/法线的三角形只保留 3 个顶点与 3 个法线；每个面引用精确索引。
  assert.equal(mesh.vertices.length, 12);
  assert.equal(mesh.normals.length, 6);
  nearArray(mesh.vertices, [0, 0, 0, 1, 1, 0, 0, 1, 0, 1, 0, 1]);
  // 文件非零法线按原值使用（0,0,2）；零法线回退为归一化几何法线 (0,0,1)。
  nearArray(mesh.normals, [0, 0, 2, 0, 0, 1], 1e-6);
  for (const face of mesh.faces) {
    assert.ok(face.vertexIndices instanceof Uint32Array);
    assert.ok(face.normalIndices instanceof Uint32Array);
    assert.deepEqual(Array.from(face.vertexIndices), [0, 1, 2]);
    assert.equal(face.vertexIndices.length, 3);
    assert.equal(face.normalIndices.length, 3);
  }
  // 绕序保留：0->1->2 为 +Z（法线索引 0 指向 (0,0,2)）
  const f0 = mesh.faces[0];
  const va = Array.from(mesh.vertices.slice(f0.vertexIndices[0] * 4, f0.vertexIndices[0] * 4 + 3));
  const vb = Array.from(mesh.vertices.slice(f0.vertexIndices[1] * 4, f0.vertexIndices[1] * 4 + 3));
  const vc = Array.from(mesh.vertices.slice(f0.vertexIndices[2] * 4, f0.vertexIndices[2] * 4 + 3));
  const wx = [vb[0] - va[0], vb[1] - va[1], vb[2] - va[2]];
  const wy = [vc[0] - va[0], vc[1] - va[1], vc[2] - va[2]];
  const windCross = [
    wx[1] * wy[2] - wx[2] * wy[1],
    wx[2] * wy[0] - wx[0] * wy[2],
    wx[0] * wy[1] - wx[1] * wy[0]
  ];
  nearArray(windCross, [0, 0, 1]);
  assert.equal(model.metadata.format, 'stl');
  assert.equal(model.metadata.encoding, 'ascii');
  assert.equal(model.metadata.header, 'SoLiD Sci Fi Solid');
  assert.deepEqual(model.metadata.solidNames, ['Sci Fi Solid']);
  assert.equal(model.metadata.sourceTriangleCount, 3);
  assert.equal(model.metadata.triangleCount, 3);
  assert.equal(model.metadata.skippedDegenerateTriangles, 0);
  assert.equal(model.metadata.warningCount, 1);
  assert.match(model.metadata.warnings[0], /法线/);
}

// STL ASCII: 多 solid、空 solid、退化面跳过、近点不焊接
{
  const ascii = [
    'solid First',
    ' facet normal 0 0 1',
    '  outer loop',
    '   vertex 0 0 0',
    '   vertex 1 0 0',
    '   vertex 0 1 0',
    '  endloop',
    ' endfacet',
    ' facet normal 0 0 0',
    '  outer loop',
    '   vertex 0 0 0',
    '   vertex 1 0 0',
    '   vertex 2 0 0',
    '  endloop',
    ' endfacet',
    'endsolid First',
    'solid Empty',
    'endsolid Empty',
    'SoLiD Third',
    ' facet normal 0 0 1',
    '  outer loop',
    '   vertex 0.1 0 0',
    '   vertex 0.1000001 1 0',
    '   vertex 0.2 0 0',
    '  endloop',
    ' endfacet',
    ' facet normal 0 0 1',
    '  outer loop',
    '   vertex 0.1 0 0',
    '   vertex 0.1000001 1 0',
    '   vertex 0.2 0 0',
    '  endloop',
    ' endfacet',
    'endsolid Third'
  ].join('\n');
  const model = new STLLoader().parse(ascii);
  assert.equal(model.meshes.length, 3);
  assert.deepEqual(model.meshes.map(m => m.name), ['First', 'Empty', 'Third']);
  assert.equal(model.meshes[0].faces.length, 1);
  assert.equal(model.meshes[1].faces.length, 0);
  assert.equal(model.meshes[1].vertices.length, 0);
  assert.equal(model.meshes[2].faces.length, 2);
  assert.equal(model.meshes[2].vertices.length, 12); // 3 个不同点，精确去重
  assert.equal(model.metadata.sourceTriangleCount, 4);
  assert.equal(model.metadata.triangleCount, 3);
  assert.equal(model.metadata.skippedDegenerateTriangles, 1);
  assert.equal(model.metadata.solids.length, 3);
  assert.equal(model.metadata.solids[0].facetCount, 2);
  assert.equal(model.metadata.solids[0].triangleCount, 1);
  assert.equal(model.metadata.solids[1].facetCount, 0);
  assert.equal(model.metadata.solids[2].facetCount, 2);
  assert.ok(model.metadata.warnings.some(w => /退化/.test(w)));

  const unnamed = new STLLoader().parse('solid\nendsolid\n');
  assert.equal(unnamed.meshes.length, 1);
  assert.equal(unnamed.meshes[0].name, 'solid_1');
  assert.equal(unnamed.metadata.solids[0].nameSource, 'generated');
}

// STL ASCII: 非法法线回退；非有限/截断/畸形拒绝
{
  const badNormal = new STLLoader().parse([
    'solid BadNormal',
    'facet normal nan nan nan',
    'outer loop',
    'vertex 0 0 0',
    'vertex 1 0 0',
    'vertex 0 1 0',
    'endloop',
    'endfacet',
    'endsolid BadNormal'
  ].join('\n'));
  nearArray(badNormal.meshes[0].normals, [0, 0, 1]);
  assert.ok(badNormal.metadata.warnings.some(w => /法线/.test(w)));

  for (const [text, re, label] of [
    ['solid bad\nfacet normal 0 0 1\nouter loop\nvertex NaN 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid\n', /坐标|有限/, 'NaN coordinate'],
    ['solid bad\nfacet normal 0 0 1\nouter loop\nvertex 0 0 1e999\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid\n', /坐标|有限|float32/, 'infinite coordinate'],
    ['solid bad\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nendloop\nendfacet\nendsolid\n', /3 个 vertex|顶点/, 'too few vertices'],
    ['solid bad\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\n', /截断|endsolid|endfacet/, 'truncated solid'],
    ['solid bad\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\n', /截断|endloop|endfacet/, 'truncated facet'],
    ['solid bad\nendsolid\nsolid second\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\n', /缺少 endsolid|截断/, 'missing endsolid mid multi-solid'],
    ['not an stl at all', /solid|意外/, 'garbage ascii'],
    ['solid bad\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendfacet\nendsolid\n', /endsolid|意外/, 'extra endfacet']
  ]) {
    expectThrow(() => new STLLoader().parse(text), re, label);
  }
  expectThrow(() => new STLLoader().parse('solid x\n facet normal 0 0\n'), /facet normal|截断/, 'incomplete normal declaration');
}

// ---------------------------------------------------------------------------
// STL: binary
// ---------------------------------------------------------------------------
{
  const triA = { normal: [0, 0, 1], vertices: [[30, 0, 0], [31, 0, 0], [30, 1, 0]], attribute: 0 };
  const triB = { normal: [0, 0, 0], vertices: [[30, 0, 0], [31, 0, 0], [30, 1, 0]], attribute: 0x1234 };
  const triC = { normal: [0, 1, 0], vertices: [[40, 0, 0], [40.1, 0, 0], [40.10001, 1, 0]], attribute: 0 };
  const buf = makeBinaryStl({
    header: 'solid but really binary STL',
    triangles: [triA, triB, triC]
  });
  const loader = new STLLoader();
  const paddedStl = Buffer.concat([Buffer.from([9, 8, 7]), buf, Buffer.from([6, 5])]);
  const offsetStlView = new Uint8Array(paddedStl.buffer, paddedStl.byteOffset + 3, buf.length);
  for (const input of [buf, asArrayBuffer(buf), new DataView(asArrayBuffer(buf)), offsetStlView]) {
    const model = loader.parse(input);
    assert.equal(model.format, 'stl');
    assert.equal(model.metadata.encoding, 'binary');
    assert.equal(model.metadata.header, 'solid but really binary STL');
    assert.equal(model.metadata.trailingBytes, 0);
    assert.equal(model.meshes.length, 1);
    const mesh = model.meshes[0];
    assert.equal(mesh.faces.length, 3);
    // A/B 共用 3 个顶点与 (0,0,1) 法线；C 近点不焊接（3 个）。
    assert.equal(mesh.vertices.length, 6 * 4);
    assert.equal(mesh.normals.length, 2 * 3);
    assert.deepEqual(Array.from(mesh.faces[0].vertexIndices), [0, 1, 2]);
    assert.deepEqual(Array.from(mesh.faces[1].vertexIndices), [0, 1, 2]);
    assert.deepEqual(Array.from(mesh.faces[2].vertexIndices), [3, 4, 5]);
    assert.equal(mesh.faces[0].normalIndices[0], 0);
    assert.equal(mesh.faces[1].normalIndices[0], 0);
    assert.equal(model.metadata.sourceTriangleCount, 3);
    assert.equal(model.metadata.triangleCount, 3);
    assert.equal(model.metadata.skippedDegenerateTriangles, 0);
    // 0x1234 不匹配任何启用的颜色约定，不得被当作颜色或下一三角字节。
    assert.equal(model.metadata.nonzeroAttributeWords, 1);
    assert.equal(model.metadata.attributeColorConvention, null);
    assert.equal(model.metadata.coloredTriangles, 0);
    assert.equal(mesh.colors, undefined);
  }
}

// Binary: trailing bytes 保留 metadata；0 三角；顶部带 solid 的截断/畸形抛错
{
  const oneTri = makeBinaryStl({
    header: 'solid trailing',
    triangles: [{ normal: [1, 2, 3], vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]], attribute: 0 }]
  });
  const tail = Buffer.from('endsolid tail\0');
  const withTail = Buffer.concat([oneTri, tail]);
  const model = new STLLoader().parse(withTail);
  assert.equal(model.metadata.encoding, 'binary');
  assert.equal(model.metadata.trailingBytes, tail.length);
  assert.equal(model.meshes[0].faces.length, 1);
  nearArray(model.meshes[0].normals, [1, 2, 3]);
  assert.ok(model.metadata.warnings.some(w => /尾随字节/.test(w)));

  const empty = makeBinaryStl({ header: 'solid empty binary', triangles: [] });
  const emptyModel = new STLLoader().parse(empty);
  assert.equal(emptyModel.metadata.encoding, 'binary');
  assert.equal(emptyModel.metadata.sourceTriangleCount, 0);
  assert.equal(emptyModel.metadata.triangleCount, 0);
  assert.equal(emptyModel.meshes.length, 0);

  const emptyTail = Buffer.concat([empty, Buffer.from([1, 2, 3])]);
  const emptyTailModel = new STLLoader().parse(emptyTail);
  assert.equal(emptyTailModel.metadata.trailingBytes, 3);

  expectThrow(() => new STLLoader().parse(oneTri.subarray(0, oneTri.length - 1)), /不完整|截断|ASCII/, 'truncated binary solid header');
  const plainHeader = makeBinaryStl({ header: 'plain binary', triangles: [{ vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]] }] });
  expectThrow(() => new STLLoader().parse(plainHeader.subarray(0, plainHeader.length - 2)), /不完整/, 'truncated binary');
  const badCount = Buffer.alloc(84);
  Buffer.from('plain binary').copy(badCount, 0);
  badCount.writeUInt32LE(1000000, 80);
  expectThrow(() => new STLLoader().parse(badCount), /不完整|三角数/, 'huge binary count');
  expectThrow(() => new STLLoader().parse(Buffer.from([1, 2, 3])), /过短/, 'short garbage');
  expectThrow(() => new STLLoader().parse(''), /solid|空内容/, 'empty string');
}

// Binary: 非有限坐标拒绝；退化三角跳过；非法/零法线计算
{
  const nanCoords = makeBinaryStl({
    header: 'nan coords',
    triangles: [{ normal: [0, 0, 1], vertices: [[NaN, 0, 0], [1, 0, 0], [0, 1, 0]] }]
  });
  expectThrow(() => new STLLoader().parse(nanCoords), /非有限|坐标/, 'NaN vertex');

  const infNormal = makeBinaryStl({
    header: 'normal fallback and degenerate',
    triangles: [
      { normal: [Infinity, NaN, 0], vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]] },
      { normal: [0, 0, 1], vertices: [[0, 0, 0], [1, 0, 0], [2, 0, 0]] }
    ]
  });
  const model = new STLLoader().parse(infNormal);
  assert.equal(model.metadata.sourceTriangleCount, 2);
  assert.equal(model.metadata.triangleCount, 1);
  assert.equal(model.metadata.skippedDegenerateTriangles, 1);
  assert.equal(model.meshes[0].faces.length, 1);
  nearArray(model.meshes[0].normals, [0, 0, 1]);
  assert.equal(model.metadata.warnings.length, 2);
}

// Binary: VisCAM/SolidView 与 Materialise Magics 颜色；none 禁用
{
  const viscamRed = 0x8000 | (31 << 10);
  const viscamBlue = 0x8000 | 31;
  const viscam = makeBinaryStl({
    header: 'VisCAM colors',
    triangles: [
      { normal: [0, 0, 1], vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]], attribute: viscamRed },
      { normal: [0, 0, 1], vertices: [[2, 0, 0], [3, 0, 0], [2, 1, 0]], attribute: viscamBlue }
    ]
  });
  const model = new STLLoader().parse(viscam);
  assert.equal(model.metadata.attributeColorConvention, 'viscam');
  assert.equal(model.metadata.attributeColorSource, 'detected');
  assert.equal(model.metadata.coloredTriangles, 2);
  const mesh = model.meshes[0];
  assert.ok(mesh.colors instanceof Float32Array);
  nearArray(mesh.colors, [1, 0, 0, 0, 0, 1]);
  assert.deepEqual(Array.from(mesh.faces[0].colorIndices), [0, 0, 0]);
  assert.deepEqual(Array.from(mesh.faces[1].colorIndices), [1, 1, 1]);
  assert.equal(mesh.colorAlphas, undefined);

  // 显式 none 不得输出颜色，但几何保持完整。
  const noneModel = new STLLoader().parse(viscam, { stlColorConvention: 'none' });
  assert.equal(noneModel.meshes[0].colors, undefined);
  assert.equal(noneModel.metadata.attributeColorConvention, null);
  assert.equal(noneModel.metadata.attributeColorSource, 'none');
  assert.equal(noneModel.meshes[0].faces.length, 2);

  // Materialise Magics: bit15=0 有效；低位为 R，高位通道为 B。
  const magRed = 0x001f;
  const magBlue = 0x7c00;
  const magics = makeBinaryStl({
    header: 'Materialise Magics COLOR=255 255 255 255',
    triangles: [
      { normal: [0, 0, 1], vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]], attribute: magRed },
      { normal: [0, 0, 1], vertices: [[2, 0, 0], [3, 0, 0], [2, 1, 0]], attribute: magBlue }
    ]
  });
  const magicsModel = new STLLoader().parse(magics);
  assert.equal(magicsModel.metadata.attributeColorConvention, 'materialise');
  assert.equal(magicsModel.metadata.attributeColorSource, 'header');
  nearArray(magicsModel.meshes[0].colors, [1, 0, 0, 0, 0, 1]);
  assert.equal(magicsModel.metadata.coloredTriangles, 2);

  // 无 header 提示时显式指定约定同样生效。
  const nonHint = makeBinaryStl({
    header: 'plain Magics',
    triangles: [{ normal: [0, 0, 1], vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]], attribute: magRed }]
  });
  const explicit = new STLLoader().parse(nonHint, { stlColorConvention: 'materialise' });
  assert.equal(explicit.metadata.attributeColorSource, 'option');
  nearArray(explicit.meshes[0].colors, [1, 0, 0]);
  const autoNoHint = new STLLoader().parse(nonHint);
  assert.equal(autoNoHint.meshes[0].colors, undefined);

  // 显式 Materialise 下属性字 0x0000 是有效黑色（auto 模式则不会把全 0 属性当作颜色）。
  const magicsBlack = makeBinaryStl({
    header: 'all zero attributes',
    triangles: [{ normal: [0, 0, 1], vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]], attribute: 0 }]
  });
  assert.equal(new STLLoader().parse(magicsBlack).meshes[0].colors, undefined);
  const explicitBlack = new STLLoader().parse(magicsBlack, { stlColorConvention: 'materialise' });
  assert.equal(explicitBlack.metadata.attributeColorSource, 'option');
  assert.equal(explicitBlack.metadata.coloredTriangles, 1);
  nearArray(explicitBlack.meshes[0].colors, [0, 0, 0]);
}

// Binary 大网格（精确去重 + O(n)）
{
  const N = 64;
  const triangles = [];
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      triangles.push({ normal: [0, 0, 1], vertices: [[x, y, 0], [x + 1, y, 0], [x, y + 1, 0]] });
      triangles.push({ normal: [0, 0, 1], vertices: [[x + 1, y, 0], [x + 1, y + 1, 0], [x, y + 1, 0]] });
    }
  }
  const buf = makeBinaryStl({ header: 'grid', triangles });
  const t0 = performance.now();
  const model = new STLLoader().parse(buf);
  const elapsed = performance.now() - t0;
  assert.equal(model.meshes[0].faces.length, N * N * 2);
  assert.equal(model.meshes[0].vertices.length, (N + 1) * (N + 1) * 4);
  assert.equal(model.meshes[0].normals.length, 3);
  assert.ok(elapsed < 3000, `grid parse too slow: ${elapsed}ms`);
}

// ---------------------------------------------------------------------------
// PLY: ASCII 综合（任意属性顺序、法线/UV/颜色、多边形、面 texcoord/法线/颜色、边、未知 element）
// ---------------------------------------------------------------------------
{
  const ascii = [
    'ply',
    'format ascii 1.0',
    'comment ASCII polygon mesh',
    'comment second comment',
    'obj_info source unit=mm',
    'element vertex 4',
    'property float y',
    'property float nx',
    'property uchar red',
    'property float x',
    'property uchar green',
    'property float ny',
    'property uchar blue',
    'property float z',
    'property float nz',
    'property float texture_v',
    'property float texture_u',
    'property uchar alpha',
    'property float confidence',
    'element face 2',
    'property list uchar int vertex_indices',
    'property list uchar float texcoord',
    'property float nx',
    'property float ny',
    'property float nz',
    'property uchar red',
    'property uchar green',
    'property uchar blue',
    'property uchar alpha',
    'element edge 1',
    'property int vertex1',
    'property int vertex2',
    'property float weight',
    'element junk 2',
    'property short a',
    'property list uchar double samples',
    'property double z',
    'end_header',
    '0 0 255 0 0 0 0 0 1 0 0 255 0.5',
    '0 0 0 1 255 0 0 0 1 0 1 128 0.6',
    '1 0 0 1 0 0 255 0 1 1 1 0 0.7',
    '1 0 255 0 255 0 255 0 1 1 0 64 0.8',
    '4 0 1 2 3 8 0 0 1 0 1 1 0 1 0 0 2 10 20 30 128',
    '3 0 1 2 6 0 0 1 0 1 1 0 0 1 200 100 50 255',
    '0 2 0.5',
    '7 3 1.5 2.5 3.5 9.25',
    '-2 0 4.5',
    ''
  ].join('\n');

  const model = new PLYLoader().parse(ascii);
  assert.equal(model.format, 'ply');
  assert.equal(model.meshes.length, 1);
  const mesh = model.meshes[0];
  assert.ok(mesh.vertices instanceof Float32Array);
  assert.ok(mesh.textureCoordinates instanceof Float32Array);
  assert.ok(mesh.normals instanceof Float32Array);
  assert.ok(mesh.colors instanceof Float32Array);
  assert.ok(mesh.colorAlphas instanceof Float32Array);
  nearArray(mesh.vertices, [0, 0, 0, 1, 1, 0, 0, 1, 1, 1, 0, 1, 0, 1, 0, 1]);
  nearArray(mesh.normals, [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 2, 0, 0, 1]);
  assert.equal(mesh.faces.length, 2);
  assert.equal(mesh.lines.length, 1);
  assert.deepEqual(mesh.lines[0], [0, 2]);
  assert.deepEqual(mesh.points, []);

  const [face0, face1] = mesh.faces;
  assert.ok(face0.vertexIndices instanceof Uint32Array);
  assert.deepEqual(Array.from(face0.vertexIndices), [0, 1, 2, 3]); // 保留多边形，不强制三角化
  assert.deepEqual(Array.from(face1.vertexIndices), [0, 1, 2]);
  assert.deepEqual(Array.from(face0.normalIndices), [4, 4, 4, 4]);
  assert.deepEqual(Array.from(face1.normalIndices), [5, 5, 5]);
  assert.deepEqual(Array.from(face0.colorIndices), [4, 4, 4, 4]);
  assert.deepEqual(Array.from(face1.colorIndices), [5, 5, 5]);

  // 顶点 UV 占 0..3；面 texcoord 按角追加（4..7, 8..10）。
  assert.equal(mesh.textureCoordinates.length, (4 + 4 + 3) * 2);
  assert.deepEqual(Array.from(face0.textureIndices), [4, 5, 6, 7]);
  assert.deepEqual(Array.from(face1.textureIndices), [8, 9, 10]);
  const uvOf = (face, corner) => {
    const i = face.textureIndices[corner] * 2;
    return [mesh.textureCoordinates[i], mesh.textureCoordinates[i + 1]];
  };
  assert.deepEqual(uvOf(face0, 0), [0, 0]);
  assert.deepEqual(uvOf(face0, 1), [1, 0]);
  assert.deepEqual(uvOf(face0, 2), [1, 1]);
  assert.deepEqual(uvOf(face0, 3), [0, 1]);
  assert.deepEqual(uvOf(face1, 2), [1, 1]);

  assert.equal(mesh.colors.length, (4 + 2) * 3);
  nearArray(mesh.colors.slice(0, 12), [1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 1, 1]);
  nearArray(mesh.colors.slice(12, 18), [10 / 255, 20 / 255, 30 / 255, 200 / 255, 100 / 255, 50 / 255]);
  nearArray(mesh.colorAlphas, [1, 128 / 255, 0, 64 / 255, 128 / 255, 1]);

  assert.equal(model.metadata.format, 'ply');
  assert.equal(model.metadata.version, '1.0');
  assert.equal(model.metadata.encoding, 'ascii');
  assert.deepEqual(model.metadata.comments, ['ASCII polygon mesh', 'second comment']);
  assert.deepEqual(model.metadata.objInfo, ['source unit=mm']);
  assert.deepEqual(model.metadata.elements.map(e => [e.name, e.count]), [['vertex', 4], ['face', 2], ['edge', 1], ['junk', 2]]);
  const junkMeta = model.metadata.elements[3];
  assert.deepEqual(junkMeta.properties[1], { name: 'samples', type: 'list', list: true, countType: 'uchar', itemType: 'double' });
  assert.deepEqual(junkMeta.properties[0], { name: 'a', type: 'short', list: false });
  assert.equal(model.metadata.vertexCount, 4);
  assert.equal(model.metadata.faceCount, 2);
  assert.equal(model.metadata.edgeCount, 1);
  assert.equal(model.metadata.geometryType, 'mesh');
  assert.equal(model.metadata.hasVertexNormals, true);
  assert.equal(model.metadata.hasVertexUVs, true);
  assert.equal(model.metadata.hasVertexColors, true);
  assert.equal(model.metadata.hasVertexAlpha, true);
  assert.equal(model.metadata.hasFaceNormals, true);
  assert.equal(model.metadata.hasFaceColors, true);
  assert.equal(model.metadata.hasFaceTexcoords, true);
  assert.equal(model.metadata.colorEncoding, 'integer-0-255');
}

// PLY ASCII: 点云、diffuse 颜色别名、u/v 别名、points 自动生成
{
  const ply = [
    'ply',
    'format ascii 1.0',
    'element vertex 3',
    'property float x',
    'property float y',
    'property float z',
    'property float u',
    'property float v',
    'property uchar diffuse_red',
    'property uchar diffuse_green',
    'property uchar diffuse_blue',
    'end_header',
    '0 0 0 0 0 255 0 0',
    '1 0 0 1 0 0 255 0',
    '0 1 0 0 1 0 0 255',
    ''
  ].join('\n');
  const model = new PLYLoader().parse(ply);
  const mesh = model.meshes[0];
  assert.equal(model.metadata.geometryType, 'pointCloud');
  assert.equal(mesh.points.length, 3);
  assert.deepEqual(mesh.points, [[0], [1], [2]]);
  assert.equal(mesh.faces.length, 0);
  assert.equal(mesh.lines.length, 0);
  nearArray(mesh.textureCoordinates, [0, 0, 1, 0, 0, 1]);
  nearArray(mesh.colors, [1, 0, 0, 0, 1, 0, 0, 0, 1]);
  assert.equal(mesh.colorAlphas, undefined);
  assert.equal(model.metadata.hasVertexColors, true);
  assert.equal(model.metadata.hasVertexAlpha, false);
}

// PLY ASCII: 浮点颜色 0..1 与 0..255 的统一规则；面 colorIndices 指向顶点
{
  const make = (rgb, alpha) => [
    'ply',
    'format ascii 1.0',
    'element vertex 3',
    'property float x',
    'property float y',
    'property float z',
    'property float red',
    'property float green',
    'property float blue',
    'property float alpha',
    'element face 1',
    'property list uchar int vertex_indices',
    'end_header',
    `0 0 0 ${rgb[0][0]} ${rgb[0][1]} ${rgb[0][2]} ${alpha[0]}`,
    `1 0 0 ${rgb[1][0]} ${rgb[1][1]} ${rgb[1][2]} ${alpha[1]}`,
    `0 1 0 ${rgb[2][0]} ${rgb[2][1]} ${rgb[2][2]} ${alpha[2]}`,
    '3 0 1 2',
    ''
  ].join('\n');

  const normalized = new PLYLoader().parse(make([[0.25, 0.5, 1], [0, 0.25, 0.75], [1, 0, 0]], [0.5, 1, 1]));
  assert.equal(normalized.metadata.colorEncoding, 'float-0-1');
  nearArray(normalized.meshes[0].colors, [0.25, 0.5, 1, 0, 0.25, 0.75, 1, 0, 0]);
  nearArray(normalized.meshes[0].colorAlphas, [0.5, 1, 1]);
  assert.deepEqual(Array.from(normalized.meshes[0].faces[0].colorIndices), [0, 1, 2]);

  const raw255 = new PLYLoader().parse(make([[255, 128, 0], [0, 255, 64], [32, 16, 8]], [255, 128, 0]));
  assert.equal(raw255.metadata.colorEncoding, 'float-0-255');
  nearArray(raw255.meshes[0].colors, [1, 128 / 255, 0, 0, 1, 64 / 255, 32 / 255, 16 / 255, 8 / 255]);
  nearArray(raw255.meshes[0].colorAlphas, [1, 128 / 255, 0]);
  assert.deepEqual(Array.from(raw255.meshes[0].faces[0].colorIndices), [0, 1, 2]);
}

// PLY ASCII: F-06 顶点/面颜色编码作用域独立；RGB 与 alpha 在同组共享判定
{
  const vertexFloat01 = [
    '0 0 0 1 0 0 0.5',
    '1 0 0 0 0.5 1 1',
    '0 1 0 0.25 0.5 1 1'
  ];
  const mixedVertex01Face255 = [
    'ply',
    'format ascii 1.0',
    'element vertex 3',
    'property float x',
    'property float y',
    'property float z',
    'property float red',
    'property float green',
    'property float blue',
    'property float alpha',
    'element face 1',
    'property list uchar int vertex_indices',
    'property float red',
    'property float green',
    'property float blue',
    'property float alpha',
    'end_header',
    ...vertexFloat01,
    '3 0 1 2 255 128 0 255',
    ''
  ].join('\n');
  const a = new PLYLoader().parse(mixedVertex01Face255);
  assert.equal(a.metadata.vertexColorEncoding, 'float-0-1');
  assert.equal(a.metadata.faceColorEncoding, 'float-0-255');
  assert.equal(a.metadata.colorEncoding, 'mixed(vertex=float-0-1,face=float-0-255)');
  // 顶点红=1 保持 1（不得因面颜色 255 被除以 255）；面红归一为 1。
  nearArray(a.meshes[0].colors, [
    1, 0, 0,
    0, 0.5, 1,
    0.25, 0.5, 1,
    1, 128 / 255, 0
  ]);
  nearArray(a.meshes[0].colorAlphas, [0.5, 1, 1, 1]);
  assert.deepEqual(Array.from(a.meshes[0].faces[0].colorIndices), [3, 3, 3]);

  // 反向：顶点 float 0..255、面 float 0..1，各自归一化互不影响。
  const reversed = [
    'ply',
    'format ascii 1.0',
    'element vertex 3',
    'property float x',
    'property float y',
    'property float z',
    'property float red',
    'property float green',
    'property float blue',
    'property float alpha',
    'element face 1',
    'property list uchar int vertex_indices',
    'property float red',
    'property float green',
    'property float blue',
    'property float alpha',
    'end_header',
    '0 0 0 255 128 0 255',
    '1 0 0 0 255 64 255',
    '0 1 0 32 16 8 128',
    '3 0 1 2 1 0 0 0.5',
    ''
  ].join('\n');
  const b = new PLYLoader().parse(reversed);
  assert.equal(b.metadata.vertexColorEncoding, 'float-0-255');
  assert.equal(b.metadata.faceColorEncoding, 'float-0-1');
  assert.equal(b.metadata.colorEncoding, 'mixed(vertex=float-0-255,face=float-0-1)');
  nearArray(b.meshes[0].colors, [
    1, 128 / 255, 0,
    0, 1, 64 / 255,
    32 / 255, 16 / 255, 8 / 255,
    1, 0, 0
  ]);
  nearArray(b.meshes[0].colorAlphas, [1, 1, 128 / 255, 0.5]);
  assert.deepEqual(Array.from(b.meshes[0].faces[0].colorIndices), [3, 3, 3]);

  // 只有面颜色时，兼容字段与 faceColorEncoding 一致，vertexColorEncoding 为 null。
  const faceOnly = [
    'ply',
    'format ascii 1.0',
    'element vertex 3',
    'property float x',
    'property float y',
    'property float z',
    'element face 1',
    'property list uchar int vertex_indices',
    'property float red',
    'property float green',
    'property float blue',
    'end_header',
    '0 0 0',
    '1 0 0',
    '0 1 0',
    '3 0 1 2 0.25 0.5 1',
    ''
  ].join('\n');
  const c = new PLYLoader().parse(faceOnly);
  assert.equal(c.metadata.vertexColorEncoding, null);
  assert.equal(c.metadata.faceColorEncoding, 'float-0-1');
  assert.equal(c.metadata.colorEncoding, 'float-0-1');
  nearArray(c.meshes[0].colors, [0.25, 0.5, 1]);
  assert.equal(c.meshes[0].colorAlphas, undefined);
  assert.deepEqual(Array.from(c.meshes[0].faces[0].colorIndices), [0, 0, 0]);

  // 同一元素颜色组内 RGB 与 alpha 共用判定：浮点 alpha=255 触发整组按 0..255。
  const rgbaGroup = [
    'ply',
    'format ascii 1.0',
    'element vertex 3',
    'property float x',
    'property float y',
    'property float z',
    'property float red',
    'property float green',
    'property float blue',
    'property float alpha',
    'end_header',
    '0 0 0 1 0.5 0 255',
    '1 0 0 0 1 0.25 255',
    '0 1 0 0.5 0 1 255',
    ''
  ].join('\n');
  const d = new PLYLoader().parse(rgbaGroup);
  assert.equal(d.metadata.vertexColorEncoding, 'float-0-255');
  assert.equal(d.metadata.faceColorEncoding, null);
  assert.equal(d.metadata.colorEncoding, 'float-0-255');
  nearArray(d.meshes[0].colors, [
    1 / 255, 0.5 / 255, 0,
    0, 1 / 255, 0.25 / 255,
    0.5 / 255, 0, 1 / 255
  ]);
  nearArray(d.meshes[0].colorAlphas, [1, 1, 1]);

  // 顶点 float 0..1 + 面 uchar 0..255：分项编码不同，面整型仍按 /255。
  const vertexFloatFaceInt = [
    'ply',
    'format ascii 1.0',
    'element vertex 3',
    'property float x',
    'property float y',
    'property float z',
    'property float red',
    'property float green',
    'property float blue',
    'element face 1',
    'property list uchar int vertex_indices',
    'property uchar red',
    'property uchar green',
    'property uchar blue',
    'end_header',
    '0 0 0 1 0 0',
    '1 0 0 0 1 0',
    '0 1 0 0 0 1',
    '3 0 1 2 255 128 0',
    ''
  ].join('\n');
  const e = new PLYLoader().parse(vertexFloatFaceInt);
  assert.equal(e.metadata.vertexColorEncoding, 'float-0-1');
  assert.equal(e.metadata.faceColorEncoding, 'integer-0-255');
  assert.equal(e.metadata.colorEncoding, 'mixed(vertex=float-0-1,face=integer-0-255)');
  nearArray(e.meshes[0].colors, [1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 128 / 255, 0]);
}

// ---------------------------------------------------------------------------
// PLY: binary LE / BE 综合夹具（CRLF、全部类型别名、未知 element/list、面纹理坐标、边）
// ---------------------------------------------------------------------------
class PlyByteWriter {
  constructor(littleEndian) {
    this.le = littleEndian;
    this.parts = [];
  }
  scalar(type, value) {
    let b;
    switch (type) {
      case 'char': case 'int8': b = Buffer.alloc(1); b.writeInt8(value); break;
      case 'uchar': case 'uint8': b = Buffer.alloc(1); b.writeUInt8(value); break;
      case 'short': case 'int16': b = Buffer.alloc(2); this.le ? b.writeInt16LE(value) : b.writeInt16BE(value); break;
      case 'ushort': case 'uint16': b = Buffer.alloc(2); this.le ? b.writeUInt16LE(value) : b.writeUInt16BE(value); break;
      case 'int': case 'int32': b = Buffer.alloc(4); this.le ? b.writeInt32LE(value) : b.writeInt32BE(value); break;
      case 'uint': case 'uint32': b = Buffer.alloc(4); this.le ? b.writeUInt32LE(value) : b.writeUInt32BE(value); break;
      case 'float': case 'float32': b = Buffer.alloc(4); this.le ? b.writeFloatLE(value) : b.writeFloatBE(value); break;
      case 'double': case 'float64': b = Buffer.alloc(8); this.le ? b.writeDoubleLE(value) : b.writeDoubleBE(value); break;
      default: throw new Error(`unknown type ${type}`);
    }
    this.parts.push(b);
  }
  finish() { return Buffer.concat(this.parts); }
}

function makePlyBinaryFixture(littleEndian) {
  const nl = '\r\n';
  const lines = [
    'ply',
    `format ${littleEndian ? 'binary_little_endian' : 'binary_big_endian'} 1.0`,
    'comment CRLF fixture',
    'obj_info encoded',
    // 未知 element 位于 vertex 之前，含全部受支持类型别名与一个 list，用于验证按布局跳过。
    'element junk 1',
    'property char j_char', 'property int8 j_int8',
    'property uchar j_uchar', 'property uint8 j_uint8',
    'property short j_short', 'property int16 j_int16',
    'property ushort j_ushort', 'property uint16 j_uint16',
    'property int j_int', 'property int32 j_int32',
    'property uint j_uint', 'property uint32 j_uint32',
    'property float j_float', 'property float32 j_float32',
    'property double j_double', 'property float64 j_float64',
    'property list uchar short j_list',
    'element vertex 4',
    'property float y',
    'property float x',
    'property uchar ignore_me',
    'property list uchar float vertex_extra',
    'property float z',
    'property float nx',
    'property float ny',
    'property float nz',
    'property float v',
    'property float u',
    'property uchar red',
    'property uchar green',
    'property uchar blue',
    'property uchar alpha',
    'element face 1',
    'property uchar flags',
    'property list uchar uint vertex_indices',
    'property list uchar float texcoord',
    'property uchar red',
    'property uchar green',
    'property uchar blue',
    'property uchar alpha',
    'element edge 1',
    'property int vertex1',
    'property int vertex2',
    'end_header'
  ];
  const header = Buffer.from(lines.join(nl) + nl, 'ascii');
  const w = new PlyByteWriter(littleEndian);
  const junkValues = [
    ['char', -12], ['int8', -8], ['uchar', 250], ['uint8', 200],
    ['short', -1234], ['int16', -1000], ['ushort', 60000], ['uint16', 50000],
    ['int', -100000], ['int32', -50000], ['uint', 4000000000], ['uint32', 3000000000],
    ['float', 1.25], ['float32', 2.5], ['double', 3.141592653589793], ['float64', -2.718281828]
  ];
  for (const [t, v] of junkValues) w.scalar(t, v);
  w.scalar('uchar', 3);
  w.scalar('short', -1); w.scalar('short', 2); w.scalar('short', -3);

  const verts = [
    { x: 0, y: 0, z: 0, u: 0, v: 0, r: 255, g: 0, b: 0, a: 255 },
    { x: 1, y: 0, z: 0, u: 1, v: 0, r: 0, g: 255, b: 0, a: 128 },
    { x: 1, y: 1, z: 0, u: 1, v: 1, r: 0, g: 0, b: 255, a: 0 },
    { x: 0, y: 1, z: 0, u: 0, v: 1, r: 255, g: 255, b: 255, a: 64 }
  ];
  for (const v of verts) {
    w.scalar('float', v.y);
    w.scalar('float', v.x);
    w.scalar('uchar', 9);
    w.scalar('uchar', 2); w.scalar('float', 0.5); w.scalar('float', -0.5);
    w.scalar('float', v.z);
    w.scalar('float', 0); w.scalar('float', 0); w.scalar('float', 1);
    w.scalar('float', v.v);
    w.scalar('float', v.u);
    w.scalar('uchar', v.r); w.scalar('uchar', v.g); w.scalar('uchar', v.b); w.scalar('uchar', v.a);
  }
  w.scalar('uchar', 7);
  w.scalar('uchar', 4);
  w.scalar('uint', 0); w.scalar('uint', 1); w.scalar('uint', 2); w.scalar('uint', 3);
  w.scalar('uchar', 8);
  for (const f of [0, 0, 1, 0, 1, 1, 0, 1]) w.scalar('float', f);
  w.scalar('uchar', 10); w.scalar('uchar', 20); w.scalar('uchar', 30); w.scalar('uchar', 128);
  w.scalar('int', 0); w.scalar('int', 2);
  return Buffer.concat([header, w.finish()]);
}

for (const littleEndian of [true, false]) {
  const encoding = littleEndian ? 'binary_little_endian' : 'binary_big_endian';
  const buf = makePlyBinaryFixture(littleEndian);
  // 用带非零 byteOffset 的视图验证不会误从 buffer 起点读取。
  const padded = Buffer.concat([Buffer.from([1, 2, 3]), buf, Buffer.from([4, 5])]);
  const view = new Uint8Array(padded.buffer, padded.byteOffset + 3, buf.length);
  const dv = new DataView(padded.buffer, padded.byteOffset + 3, buf.length);
  for (const input of [buf, asArrayBuffer(buf), view, dv]) {
    const model = new PLYLoader().parse(input);
    assert.equal(model.format, 'ply');
    assert.equal(model.metadata.encoding, encoding);
    assert.equal(model.metadata.version, '1.0');
    assert.deepEqual(model.metadata.comments, ['CRLF fixture']);
    assert.deepEqual(model.metadata.objInfo, ['encoded']);
    assert.equal(model.metadata.vertexCount, 4);
    assert.equal(model.metadata.faceCount, 1);
    assert.equal(model.metadata.edgeCount, 1);
    assert.equal(model.metadata.elements.length, 4);
    assert.equal(model.metadata.elements[0].name, 'junk');
    const mesh = model.meshes[0];
    nearArray(mesh.vertices, [0, 0, 0, 1, 1, 0, 0, 1, 1, 1, 0, 1, 0, 1, 0, 1]);
    nearArray(mesh.normals, [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
    nearArray(mesh.textureCoordinates.slice(0, 8), [0, 0, 1, 0, 1, 1, 0, 1]);
    nearArray(mesh.colors.slice(0, 12), [1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 1, 1]);
    nearArray(mesh.colors.slice(12, 15), [10 / 255, 20 / 255, 30 / 255]);
    nearArray(mesh.colorAlphas, [1, 128 / 255, 0, 64 / 255, 128 / 255]);
    assert.equal(mesh.faces.length, 1);
    assert.deepEqual(Array.from(mesh.faces[0].vertexIndices), [0, 1, 2, 3]);
    assert.deepEqual(Array.from(mesh.faces[0].normalIndices), [0, 1, 2, 3]);
    assert.deepEqual(Array.from(mesh.faces[0].colorIndices), [4, 4, 4, 4]);
    assert.deepEqual(Array.from(mesh.faces[0].textureIndices), [4, 5, 6, 7]);
    assert.deepEqual(mesh.lines, [[0, 2]]);
    assert.equal(mesh.colors.length, (4 + 1) * 3);
    nearArray(mesh.colors.slice(12, 15), [10 / 255, 20 / 255, 30 / 255]);
    assert.equal(model.metadata.colorEncoding, 'integer-0-255');
  }
}

// PLY binary: 点云（无 face/edge）也生成 points
{
  const header = Buffer.from('ply\nformat binary_big_endian 1.0\nelement vertex 2\nproperty float x\nproperty float y\nproperty float z\nend_header\n');
  const data = Buffer.alloc(24);
  data.writeFloatBE(1, 0); data.writeFloatBE(2, 4); data.writeFloatBE(3, 8);
  data.writeFloatBE(-4, 12); data.writeFloatBE(-5, 16); data.writeFloatBE(-6, 20);
  const model = new PLYLoader().parse(Buffer.concat([header, data]));
  assert.equal(model.metadata.encoding, 'binary_big_endian');
  assert.equal(model.metadata.geometryType, 'pointCloud');
  assert.deepEqual(model.meshes[0].points, [[0], [1]]);
  nearArray(model.meshes[0].vertices, [1, 2, 3, 1, -4, -5, -6, 1]);
}

// PLY: 仅 edge（无 face）生成线且不生成点云点；空 face/edge element 允许无几何
{
  const linePly = [
    'ply',
    'format ascii 1.0',
    'element vertex 3',
    'property float x',
    'property float y',
    'property float z',
    'element edge 2',
    'property int vertex1',
    'property int vertex2',
    'end_header',
    '0 0 0',
    '1 0 0',
    '0 1 0',
    '0 1',
    '1 2',
    ''
  ].join('\n');
  const lineModel = new PLYLoader().parse(linePly);
  assert.equal(lineModel.metadata.geometryType, 'line');
  assert.deepEqual(lineModel.meshes[0].lines, [[0, 1], [1, 2]]);
  assert.deepEqual(lineModel.meshes[0].points, []);
  assert.equal(lineModel.meshes[0].faces.length, 0);

  const zeroFace = new PLYLoader().parse([
    'ply',
    'format ascii 1.0',
    'element vertex 2',
    'property float x',
    'property float y',
    'property float z',
    'element face 0',
    'property list uchar int vertex_indices',
    'element edge 0',
    'end_header',
    '0 0 0',
    '1 0 0',
    ''
  ].join('\n'));
  assert.equal(zeroFace.metadata.faceCount, 0);
  assert.equal(zeroFace.metadata.edgeCount, 0);
  assert.equal(zeroFace.meshes[0].faces.length, 0);
  assert.equal(zeroFace.meshes[0].points.length, 2);
}

// PLY binary big-endian: float64 顶点、vertex_index/texcoords 别名、u/v 别名
{
  const lines = [
    'ply',
    'format binary_big_endian 1.0',
    'element vertex 3',
    'property double x',
    'property double y',
    'property double z',
    'property float u',
    'property float v',
    'element face 1',
    'property list uchar int vertex_index',
    'property list uchar double texcoords',
    'end_header'
  ];
  const header = Buffer.from(lines.join('\n') + '\n', 'ascii');
  const w = new PlyByteWriter(false);
  const verts = [[0, 0, 0, 0, 0], [1, 0, 0, 1, 0], [0, 1, 0, 0, 1]];
  for (const v of verts) {
    w.scalar('double', v[0]); w.scalar('double', v[1]); w.scalar('double', v[2]);
    w.scalar('float', v[3]); w.scalar('float', v[4]);
  }
  w.scalar('uchar', 3);
  w.scalar('int', 0); w.scalar('int', 1); w.scalar('int', 2);
  w.scalar('uchar', 6);
  for (const v of [0, 0, 1, 0, 0, 1]) w.scalar('double', v);
  const model = new PLYLoader().parse(Buffer.concat([header, w.finish()]));
  const mesh = model.meshes[0];
  assert.equal(model.metadata.encoding, 'binary_big_endian');
  nearArray(mesh.vertices, [0, 0, 0, 1, 1, 0, 0, 1, 0, 1, 0, 1]);
  nearArray(mesh.textureCoordinates, [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
  assert.deepEqual(Array.from(mesh.faces[0].vertexIndices), [0, 1, 2]);
  assert.deepEqual(Array.from(mesh.faces[0].textureIndices), [3, 4, 5]);
  nearArray(mesh.faces[0].vertexIndices, [0, 1, 2]);
}

// PLY: element/属性任意顺序（edge/face 在 vertex 之前、texcoord 在 indices 之前、未知 list）
{
  const ordered = [
    'ply',
    'format ascii 1.0',
    'element edge 1',
    'property int vertex2',
    'property int vertex1',
    'element face 1',
    'property list uchar double texcoords',
    'property list uchar uchar tags',
    'property list uchar int vertex_index',
    'element vertex 3',
    'property float z',
    'property float x',
    'property float y',
    'end_header',
    '2 0',
    '6 0 0 1 0 0 1 2 7 8 3 0 1 2',
    '0 0 0',
    '0 1 0',
    '0 0 1',
    ''
  ].join('\n');
  const model = new PLYLoader().parse(ordered);
  const mesh = model.meshes[0];
  nearArray(mesh.vertices, [0, 0, 0, 1, 1, 0, 0, 1, 0, 1, 0, 1]);
  nearArray(mesh.textureCoordinates, [0, 0, 1, 0, 0, 1]);
  assert.deepEqual(Array.from(mesh.faces[0].vertexIndices), [0, 1, 2]);
  assert.deepEqual(Array.from(mesh.faces[0].textureIndices), [0, 1, 2]);
  assert.deepEqual(mesh.lines, [[0, 2]]);
}

// ---------------------------------------------------------------------------
// PLY: 坏数据 / 边界拒绝
// ---------------------------------------------------------------------------
{
  const baseVertex = 'element vertex 1\nproperty float x\nproperty float y\nproperty float z\n';
  const badCases = [
    ['', /空|magic/, 'empty PLY'],
    ['notply\nformat ascii 1.0\nend_header\n', /magic|第 1 行/, 'bad magic'],
    ['ply\nformat ascii 2.0\nend_header\n', /版本|1\.0/, 'unsupported version'],
    ['ply\nformat binary_middle_endian 1.0\nend_header\n', /format|不支持/, 'unsupported format'],
    ['ply\nformat ascii 1.0\n' + baseVertex + 'property float extra\n', /end_header/, 'missing end_header'],
    ['ply\nformat ascii 1.0\nelement vertex -1\nproperty float x\nproperty float y\nproperty float z\nend_header\n', /非负整数|count/, 'negative element count'],
    ['ply\nformat ascii 1.0\nelement vertex 999999999999999999999\nend_header\n', /count|过大/, 'huge element count'],
    ['ply\nformat ascii 1.0\nelement vertex 100000000\nproperty float x\nproperty float y\nproperty float z\nend_header\n', /count|过大/, 'over-max element count'],
    ['ply\nformat ascii 1.0\nelement vertex 2\nproperty float x\nproperty float y\nend_header\n0 0\n1 1\n', /z|缺少/, 'missing z property'],
    ['ply\nformat ascii 1.0\n' + baseVertex + 'element face 1\nproperty list float int vertex_indices\nend_header\n0 0 0\n1 0 1 2\n', /count 类型不能为浮点|浮点/, 'float list count type'],
    ['ply\nformat ascii 1.0\n' + baseVertex + 'element face 1\nproperty list uchar float vertex_indices\nend_header\n0 0 0\n3 0 1 2\n', /索引类型不能为浮点|浮点/, 'float face index type'],
    ['ply\nformat ascii 1.0\n' + baseVertex + 'end_header\nfoo bar baz\n', /提前结束|无效/, 'bad ascii number'],
    ['ply\nformat ascii 1.0\n' + baseVertex + 'end_header\nNaN 0 0\n', /无效|非有限/, 'NaN ascii coordinate'],
    ['ply\nformat ascii 1.0\n' + baseVertex + 'end_header\n0 0 0 999\n', /多余/, 'trailing ascii token'],
    ['ply\nformat ascii 1.0\n' + baseVertex + 'end_header\n', /数据不足/, 'missing ascii record'],
    ['ply\nformat ascii 1.0\n' + baseVertex + 'element face 1\nproperty list uchar int vertex_indices\nend_header\n0 0 0\n2 0 1\n', /少于 3|退化/, 'face with 2 vertices'],
    ['ply\nformat ascii 1.0\n' + baseVertex + 'element face 1\nproperty list uchar int vertex_indices\nend_header\n0 0 0\n3 0 1 3\n', /越界/, 'face index out of range'],
    ['ply\nformat ascii 1.0\nelement vertex 2\nproperty float x\nproperty float y\nproperty float z\nelement face 1\nproperty list uchar int vertex_indices\nend_header\n0 0 0\n1 0 0\n3 0 1 1\n', /重复|退化/, 'face repeated index'],
    ['ply\nformat ascii 1.0\n' + baseVertex + 'element face 1\nproperty list uchar int vertex_indices\nend_header\n0 0 0\n3 -1 0 1\n', /负数|越界/, 'negative face index'],
    ['ply\nformat ascii 1.0\n' + baseVertex + 'element face 1\nproperty list char int vertex_indices\nend_header\n0 0 0\n-1 0\n', /负数/, 'negative list count'],
    ['ply\nformat ascii 1.0\n' + baseVertex + 'element face 1\nproperty list uint int vertex_indices\nend_header\n0 0 0\n999999999 0 1 2\n', /上限|过大|剩余/, 'huge list count ascii'],
    ['ply\nformat ascii 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nelement face 1\nproperty list uchar int vertex_indices\nproperty list uchar float texcoord\nend_header\n0 0 0\n1 0 0\n0 1 0\n3 0 1 2 4 0 0 1 0\n', /texcoord|不匹配/, 'texcoord wrong length'],
    ['ply\nformat ascii 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nelement face 1\nproperty list uchar int vertex_indices\nend_header\n0 0 0\n1 0 0\n2 0 0\n3 0 1 2\n', /退化|零面积/, 'zero-area face'],
    ['ply\nformat ascii 1.0\n' + baseVertex + 'element face 1\nproperty list uchar int vertex_indices\nproperty float nx\nproperty float ny\nend_header\n0 0 0\n3 0 0 0 0 0\n', /法线属性不完整/, 'incomplete face normal'],
    ['ply\nformat ascii 1.0\n' + baseVertex + 'element junk 2\nproperty float a\nend_header\n0 0 0\n1.0\n', /数据不足|提前结束/, 'missing unknown element record']
  ];
  for (const [text, re, label] of badCases) {
    expectThrow(() => new PLYLoader().parse(text), re, label);
  }

  // 字符串输入不能承载 binary 格式
  expectThrow(() => new PLYLoader().parse('ply\nformat binary_little_endian 1.0\nelement vertex 0\nend_header\n'), /字符串输入|ASCII/, 'binary header as string');

  // 二进制坏数据
  const smallHeader = (extra = '') => Buffer.from(`ply\nformat binary_little_endian 1.0\nelement vertex 1\nproperty float x\nproperty float y\nproperty float z\n${extra}end_header\n`);
  const goodBin = Buffer.concat([smallHeader(), Buffer.alloc(12)]);
  expectThrow(() => new PLYLoader().parse(goodBin.subarray(0, goodBin.length - 1)), /数据不足|不足/, 'truncated binary');
  expectThrow(() => new PLYLoader().parse(Buffer.concat([goodBin, Buffer.from([0])])), /多余字节/, 'trailing binary bytes');
  const nanCoord = Buffer.alloc(12);
  nanCoord.writeFloatLE(Number.NaN, 0);
  expectThrow(() => new PLYLoader().parse(Buffer.concat([smallHeader(), nanCoord])), /非有限|无效/, 'binary NaN coordinate');

  const faceHeader = (countType, vertexCount = 3) => Buffer.from(
    `ply\nformat binary_little_endian 1.0\nelement vertex ${vertexCount}\nproperty float x\nproperty float y\nproperty float z\nelement face 1\nproperty list ${countType} int vertex_indices\nend_header\n`
  );
  // 负 list count（char = -1）
  const negList = Buffer.concat([
    faceHeader('char'),
    Buffer.alloc(3 * 12),
    Buffer.from([0xff])
  ]);
  expectThrow(() => new PLYLoader().parse(negList), /负数/, 'binary negative list count');

  // 超大 list count（uint = 0xffffffff），不得分配/挂起
  const hugeListData = Buffer.alloc(3 * 12 + 4);
  hugeListData.writeUInt32LE(0xffffffff, 3 * 12);
  expectThrow(() => new PLYLoader().parse(Buffer.concat([faceHeader('uint'), hugeListData])), /上限|过大|剩余/, 'binary huge list count');

  // 截断/过短二进制（vertex 3 但无 face 数据）
  expectThrow(() => new PLYLoader().parse(Buffer.concat([faceHeader('uchar'), Buffer.alloc(3 * 12)])), /不足/, 'binary missing face record');

  // 未知 element 中负 list count 仍须校验
  const junkNegHeader = Buffer.from(
    'ply\nformat binary_little_endian 1.0\nelement vertex 1\nproperty float x\nproperty float y\nproperty float z\nelement junk 1\nproperty list char int xs\nend_header\n'
  );
  const junkNegData = Buffer.alloc(12 + 1);
  junkNegData[12] = 0xff;
  expectThrow(() => new PLYLoader().parse(Buffer.concat([junkNegHeader, junkNegData])), /负数/, 'negative list count in skipped element');
}

// 空顶点 PLY 合法边界
{
  const empty = new PLYLoader().parse('ply\nformat ascii 1.0\nelement vertex 0\nproperty float x\nproperty float y\nproperty float z\nend_header\n');
  assert.equal(empty.meshes.length, 1);
  assert.equal(empty.meshes[0].vertices.length, 0);
  assert.equal(empty.meshes[0].faces.length, 0);
  assert.equal(empty.metadata.vertexCount, 0);
}

// ---------------------------------------------------------------------------
// load(): 通用 requireResource 路径、baseUrl/name/signal/fetch/resourceLoader
// ---------------------------------------------------------------------------
{
  const stlBuf = makeBinaryStl({
    header: 'load binary',
    triangles: [{ normal: [0, 0, 1], vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]] }]
  });
  const stlCalls = [];
  const signal = new AbortController().signal;
  const stlFetch = async (url, init) => {
    stlCalls.push({ url, init });
    return { ok: true, status: 200, statusText: 'OK', arrayBuffer: async () => asArrayBuffer(stlBuf), text: async () => '' };
  };
  const stlModel = await new STLLoader().load('cube.stl', {
    fetch: stlFetch,
    baseUrl: 'https://cdn.test/assets/',
    signal
  });
  assert.deepEqual(stlCalls.map(c => c.url), ['https://cdn.test/assets/cube.stl']);
  assert.equal(stlCalls[0].init.signal, signal);
  assert.equal(stlModel.name, 'cube.stl');
  assert.equal(stlModel.metadata.encoding, 'binary');

  const stlNamed = await new STLLoader().load('ignored.stl', {
    fetch: async () => ({ ok: true, arrayBuffer: async () => asArrayBuffer(stlBuf) }),
    name: 'My STL'
  });
  assert.equal(stlNamed.name, 'My STL');
  assert.equal(new STLLoader().parse(stlBuf, { name: 'Parse STL' }).name, 'Parse STL');

  const stlMemory = await new STLLoader().load('cube.stl', {
    resources: { 'cube.stl': stlBuf },
    fetch: () => { throw new Error('fetch should not be called for memory resource'); }
  });
  assert.equal(stlMemory.name, 'cube.stl');
  assert.equal(stlMemory.metadata.encoding, 'binary');

  let stlLoaderCtx = null;
  const stlLoadedByLoader = await new STLLoader().load('ascii.stl', {
    baseUrl: 'mem://models/',
    resourceLoader: (uri, ctx) => {
      stlLoaderCtx = { uri, ctx };
      return 'solid Loaded\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid Loaded\n';
    },
    fetch: () => { throw new Error('fetch should not be called'); }
  });
  assert.equal(stlLoaderCtx.uri, 'ascii.stl');
  assert.equal(stlLoaderCtx.ctx.baseUrl, 'mem://models/');
  assert.equal(stlLoadedByLoader.name, 'ascii.stl');
  assert.equal(stlLoadedByLoader.metadata.encoding, 'ascii');

  const plyBuf = makePlyBinaryFixture(true);
  const plyCalls = [];
  const plyModel = await new PLYLoader().load('mesh.ply', {
    fetch: async (url, init) => {
      plyCalls.push({ url, init });
      return { ok: true, arrayBuffer: async () => asArrayBuffer(plyBuf), text: async () => '' };
    },
    baseUrl: 'https://cdn.test/ply/',
    signal,
    name: 'Fetched PLY'
  });
  assert.deepEqual(plyCalls.map(c => c.url), ['https://cdn.test/ply/mesh.ply']);
  assert.equal(plyCalls[0].init.signal, signal);
  assert.equal(plyModel.name, 'Fetched PLY');
  assert.equal(plyModel.metadata.encoding, 'binary_little_endian');
  assert.equal(new PLYLoader().parse(plyBuf, { name: 'Parse PLY' }).name, 'Parse PLY');
  const plyMemory = await new PLYLoader().load('mesh.ply', {
    resources: { 'mesh.ply': plyBuf },
    fetch: () => { throw new Error('fetch should not be called for memory resource'); }
  });
  assert.equal(plyMemory.name, 'mesh.ply');
  assert.equal(plyMemory.metadata.faceCount, 1);

  let plyLoaderCtx = null;
  const plyAscii = 'ply\nformat ascii 1.0\nelement vertex 1\nproperty float x\nproperty float y\nproperty float z\nend_header\n1 2 3\n';
  const plyLoadedByLoader = await new PLYLoader().load('cloud.ply', {
    baseUrl: 'mem://ply/',
    resourceLoader: (uri, ctx) => {
      plyLoaderCtx = { uri, ctx };
      return plyAscii;
    },
    fetch: () => { throw new Error('fetch should not be called'); }
  });
  assert.equal(plyLoaderCtx.uri, 'cloud.ply');
  assert.equal(plyLoaderCtx.ctx.baseUrl, 'mem://ply/');
  assert.equal(plyLoadedByLoader.name, 'cloud.ply');
  nearArray(plyLoadedByLoader.meshes[0].vertices, [1, 2, 3, 1]);
}

console.log('STL/PLY regression tests passed');
