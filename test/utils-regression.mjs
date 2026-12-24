import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import dirnameFromPath from 'node:path';
import { makeStoredZip } from './test-helpers.mjs';
import {
  axisAngleMat4, quaternionMat4, trsMat4, multiplyMat4, composeWorldMat4, invertMat4, tryInvertMat4,
  transposeMat4, decomposeMat4, transformPointMat4, transformDirectionMat4, normalMatrix3Mat4,
  transformNormalMat4, axisConversionMat4, identityMat4, eulerMat4, determinantMat4, isIdentityMat4, IDENTITY_MAT4,
  MeshBuilder, createIndexedTriangleMesh, createEmptyModel, transformMeshInPlace, cloneMesh,
  BinaryReader, decodeText, decodeLatin1, encodeText, toUint8Array, concatBytes, decodeBase64ToBytes, decodeDataUri,
  resolveResourceUrl, lookupResourceSync, lookupResource, resolveOpcTarget, normalizeZipPath,
  parseXml, getXmlText, getXmlAttribute, findXmlChild, findXmlDescendant, getXmlChildText, XmlParseError,
  ZipReader, GeometryType, Vector3,
  normalizeModelFormat, formatFromFilename, detectModelFormat
} from '../dist/index.js';

const here = dirnameFromPath.dirname(fileURLToPath(import.meta.url));
const near = (a, b, eps = 1e-5) => assert.ok(Math.abs(a - b) <= eps, `${a} !~= ${b}`);
const arrNear = (a, b, eps = 1e-5) => { assert.equal(a.length, b.length); for (let i = 0; i < a.length; i++) near(a[i], b[i], eps); };

// ---------------- transform ----------------
{
  assert.deepEqual(Array.from(identityMat4()), Array.from(IDENTITY_MAT4));
  const z90 = axisAngleMat4(0, 0, 1, Math.PI / 2);
  arrNear(transformPointMat4(z90, 1, 0, 0), [0, 1, 0]);
  arrNear(transformPointMat4(z90, 0, 1, 0), [-1, 0, 0]);
  arrNear(transformDirectionMat4(z90, 1, 2, 3), [-2, 1, 3]);
  const qz = quaternionMat4(0, 0, Math.sin(Math.PI / 4), Math.cos(Math.PI / 4));
  arrNear(Array.from(qz), Array.from(z90));
  // 归一化四元数
  const qUn = quaternionMat4(0, 0, 1, 1);
  arrNear(Array.from(qUn), Array.from(qz));

  // euler XYZ：先 X 后 Y 后 Z 的行向量旋转
  const e = eulerMat4(Math.PI / 2, 0, Math.PI / 2);
  const manual = multiplyMat4(axisAngleMat4(1, 0, 0, Math.PI / 2), axisAngleMat4(0, 0, 1, Math.PI / 2));
  arrNear(Array.from(e), Array.from(manual));
  // 绕 X 90 将 (0,1,0) 映射到 (0,0,1)
  arrNear(transformPointMat4(axisAngleMat4(1, 0, 0, Math.PI / 2), 0, 1, 0), [0, 0, 1]);

  // TRS：先缩放，再旋转，后平移
  const trs = trsMat4([10, 0, 0], [0, 0, Math.sin(Math.PI / 4), Math.cos(Math.PI / 4)], [2, 3, 4]);
  arrNear(transformPointMat4(trs, 1, 0, 0), [10, 2, 0]);
  const dec = decomposeMat4(trs);
  arrNear(dec.translation, [10, 0, 0]);
  arrNear(dec.scale, [2, 3, 4]);
  arrNear(dec.rotation, [0, 0, Math.sin(Math.PI / 4), Math.cos(Math.PI / 4)]);
  arrNear(Array.from(trsMat4(dec.translation, dec.rotation, dec.scale)), Array.from(trs));

  // 负行列式分解（镜像）
  const mirror = multiplyMat4(trsMat4([1, 2, 3], [0, 0, 0, 1], [1, 1, 1]), axisAngleMat4(0, 0, 1, 0.3));
  mirror[0] = -mirror[0]; mirror[1] = -mirror[1]; mirror[2] = -mirror[2];
  const d2 = decomposeMat4(mirror);
  arrNear(Array.from(trsMat4(d2.translation, d2.rotation, d2.scale)), Array.from(mirror));

  // 复合：子节点局部偏移 (1,0,0)，父节点绕 Z 旋转 90° -> 世界 (0,1,0)
  const parent = axisAngleMat4(0, 0, 1, Math.PI / 2);
  const child = trsMat4([1, 0, 0], [0, 0, 0, 1], [1, 1, 1]);
  const world = composeWorldMat4(child, parent);
  arrNear(transformPointMat4(world, 0, 0, 0), [0, 1, 0]);
  const world3 = multiplyMat4(multiplyMat4(child, parent), trsMat4([0, 2, 0], [0, 0, 0, 1], [1, 1, 1]));
  arrNear(transformPointMat4(world3, 0, 0, 0), [0, 3, 0]);

  // 转置/求逆/奇异
  const prod = multiplyMat4(trs, invertMat4(trs));
  arrNear(Array.from(prod), Array.from(IDENTITY_MAT4));
  // 正确检查转置：2x2 子块
  const arbitrary = Float32Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
  const tr = transposeMat4(arbitrary);
  for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) assert.equal(tr[r * 4 + c], arbitrary[c * 4 + r]);
  assert.equal(tryInvertMat4(Float32Array.from([1,0,0,0,0,0,0,0,0,0,0,0,0,0,0,1])), null);
  assert.throws(() => invertMat4(Float32Array.from([1,0,0,0,0,0,0,0,0,0,0,0,0,0,0,1])));
  near(determinantMat4(trs), 24);

  // 法线矩阵：错切下保持垂直
  const shear = Float32Array.from([1, 0.5, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const nm = normalMatrix3Mat4(shear);
  const n = transformNormalMat4(nm, 0, 1, 0);
  arrNear(n, [-0.5, 1, 0]);
  const scale = Float32Array.from([2,0,0,0, 0,3,0,0, 0,0,4,0, 0,0,0,1]);
  const sn = transformNormalMat4(normalMatrix3Mat4(scale), 1, 1, 1);
  arrNear(sn, [0.5, 1 / 3, 0.25]);

  // 轴转换
  arrNear(transformPointMat4(axisConversionMat4('Z'), 1, 2, 3), [1, 3, -2]);
  arrNear(transformPointMat4(axisConversionMat4('X'), 1, 2, 3), [3, 1, 2]);
  arrNear(transformPointMat4(axisConversionMat4('Y'), 1, 2, 3), [1, 2, 3]);
}

// ---------------- geometry ----------------
{
  const empty = createEmptyModel('M', 'TEST');
  assert.equal(empty.format, 'test');
  assert.deepEqual(empty.meshes, []);
  assert.deepEqual(empty.materials, {});

  const b = new MeshBuilder({ dedupePositions: true, dedupeNormals: true });
  const v0 = b.addVertex(0, 0, 0), v1 = b.addVertex(1, 0, 0), v2 = b.addVertex(0, 1, 0), v2d = b.addVertex(0, 1, 0);
  assert.equal(v2d, v2);
  const n0 = b.addNormal(0, 0, 1), n1 = b.addNormal(0, 0, 1); assert.equal(n0, n1);
  const uv0 = b.addUV(0, 0), uv1 = b.addUV(1, 0), uv2 = b.addUV(0, 1, 0.5);
  assert.equal(b.uvCount, 3);
  // 颜色 alpha 后补：前两个无 alpha 应回填 1
  const c0 = b.addColor(1, 0, 0), c1 = b.addColor(0, 1, 0), c2 = b.addColor(0, 0, 1, 0.25);
  b.addFace([v0, v1, v2], {
    normals: [n0, n0, n0], uvs: [uv0, uv1, uv2], colors: [c0, c1, c2], material: 'Mat', group: 'G'
  });
  b.addLine([v0, v1]); b.addPoint([v2]);
  const mesh = b.build('Tri');
  assert.ok(mesh.vertices instanceof Float32Array); assert.equal(mesh.vertices.length, 12);
  assert.ok(mesh.normals instanceof Float32Array);
  assert.deepEqual(Array.from(mesh.textureCoordinates), [0, 0, 1, 0, 0, 1]);
  arrNear(Array.from(mesh.textureCoordinateW), [0, 0, 0.5]); // 先前无 w 的 UV 应回填 0
  arrNear(Array.from(mesh.colorAlphas), [1, 1, 0.25]);
  assert.equal(mesh.faces.length, 1);
  assert.ok(mesh.faces[0].vertexIndices instanceof Uint32Array);
  assert.equal(mesh.faces[0].material, 'Mat');
  assert.equal(mesh.type, GeometryType.Mesh);
  assert.deepEqual(mesh.lines, [[v0, v1]]);
  assert.deepEqual(mesh.points, [[v2]]);

  const bad = new MeshBuilder();
  bad.addVertex(0, 0, 0);
  assert.throws(() => bad.addFace([0, 1, 2]), /顶点.*越界/);
  bad.addVertex(1, 0, 0); bad.addVertex(0, 1, 0);
  assert.throws(() => bad.addFace([0, 1, 2], { uvs: [0, 1, 2] }), /UV/);

  const im = createIndexedTriangleMesh('Indexed', {
    positions: [0, 0, 0, 1, 0, 0, 0, 1, 0],
    indices: [0, 1, 2],
    normals: [0, 0, 1, 0, 0, 1, 0, 0, 1],
    uvs: [0, 0, 1, 0, 0, 1],
    colors: [1, 0, 0, 0.5, 0, 1, 0, 0.5, 0, 0, 1, 0.5],
    colorStride: 4,
    tangents: [1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1],
    material: 'M'
  });
  assert.equal(im.vertices.length, 12); assert.equal(im.colors.length, 9);
  arrNear(Array.from(im.colorAlphas), [0.5, 0.5, 0.5]);
  assert.equal(im.faces[0].material, 'M');
  assert.deepEqual(Array.from(im.faces[0].colorIndices), [0, 1, 2]);
  assert.throws(() => createIndexedTriangleMesh('bad', { positions: [0, 0, 0], indices: [0, 0, 5] }));
  assert.throws(() => createIndexedTriangleMesh('bad', { positions: [0, 0, 0], indices: [0, 1] }));
  assert.throws(() => createIndexedTriangleMesh('bad', { positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], normals: [1, 2] }));

  // 变换与法线（非均匀缩放 + 旋转 + 平移）
  const m = createIndexedTriangleMesh('T', {
    positions: [1, 0, 0, 1, 1, 0, 0, 1, 0], normals: [0, 0, 1, 0, 0, 1, 0, 0, 1], uvs: [0, 0, 1, 0, 0, 1]
  });
  const mat = multiplyMat4(trsMat4([0, 0, 5], [0, 0, Math.sin(Math.PI / 4), Math.cos(Math.PI / 4)], [2, 1, 1]), identityMat4());
  transformMeshInPlace(m, mat);
  arrNear([m.vertices[0], m.vertices[1], m.vertices[2]], [0, 2, 5]);
  near(m.normals[2], 1); near(m.normals[0], 0);
  const copy = cloneMesh(m, 'Copy');
  copy.vertices[0] = 999; copy.faces[0].vertexIndices[0] = 2; copy.textureCoordinates[0] = 9;
  assert.notEqual(m.vertices[0], 999); assert.equal(m.faces[0].vertexIndices[0], 0); assert.notEqual(m.textureCoordinates[0], 9);
  assert.equal(copy.name, 'Copy');

  // 颜色去重包含 alpha；同 RGB 不同 alpha 不合并
  const cAlpha = new MeshBuilder({ dedupeColors: true });
  cAlpha.addVertex(0, 0, 0); cAlpha.addVertex(1, 0, 0); cAlpha.addVertex(0, 1, 0);
  const ca0 = cAlpha.addColor(1, 0, 0, 0.2), ca1 = cAlpha.addColor(1, 0, 0, 0.8), ca2 = cAlpha.addColor(1, 0, 0, 0.2);
  assert.notEqual(ca0, ca1); assert.equal(ca0, ca2);
  assert.equal(cAlpha.colorCount, 2);
  cAlpha.addTriangle(0, 1, 2, { colors: [ca0, ca1, ca2] });
  arrNear(Array.from(cAlpha.build('c').colorAlphas), [0.2, 0.8]);

  // cloneMesh 保持 sets[0] 与主层别名
  m.uvSets = [{ name: 'main', textureCoordinates: m.textureCoordinates }];
  m.normalSets = [{ name: 'main', normals: m.normals }];
  m.tangentSets = [{ name: 'main', tangents: Float32Array.from([1, 0, 0, 1]) }];
  const aliasClone = cloneMesh(m, 'AliasClone');
  assert.strictEqual(aliasClone.uvSets[0].textureCoordinates, aliasClone.textureCoordinates);
  assert.strictEqual(aliasClone.normalSets[0].normals, aliasClone.normals);
  assert.notStrictEqual(aliasClone.uvSets[0].textureCoordinates, m.textureCoordinates);
  // 镜像变换翻转切线手性并归一化
  const tm = createIndexedTriangleMesh('T', { positions: [1,0,0, 0,1,0, 0,0,1], tangents: [3,4,0,1, 1,0,0,1, 0,1,0,1] });
  transformMeshInPlace(tm, Float32Array.from([-2,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]));
  arrNear([tm.tangents[0], tm.tangents[1], tm.tangents[2], tm.tangents[3]], [-6 / Math.sqrt(52), 4 / Math.sqrt(52), 0, -1]);
  // 镜像变换同时翻转面绕序，保持外法线方向
  assert.deepEqual(Array.from(tm.faces[0].vertexIndices), [0, 2, 1]);
  // 四边形等多边形镜像：整体反转角顺序（保留首角），不能只交换第 2/3 个角
  const quadMirror = {
    type: GeometryType.Mesh, name: 'Q',
    vertices: Float32Array.from([0,0,0,1, 1,0,0,1, 1,1,0,1, 0,1,0,1]),
    faces: [{
      vertexIndices: Uint32Array.of(0, 1, 2, 3),
      textureIndices: Uint32Array.of(0, 1, 2, 3),
      normalIndices: Uint32Array.of(0, 1, 2, 3),
      tangentIndices: Uint32Array.of(0, 1, 2, 3),
      colorIndices: Uint32Array.of(0, 1, 2, 3)
    }],
    points: [], lines: [], curves: [], curves2D: [], surfaces: [], connectivities: [], specialCurves: [], specialPoints: []
  };
  transformMeshInPlace(quadMirror, Float32Array.from([-1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]));
  for (const key of ['vertexIndices', 'textureIndices', 'normalIndices', 'tangentIndices', 'colorIndices']) {
    assert.deepEqual(Array.from(quadMirror.faces[0][key]), [0, 3, 2, 1], `quad mirror ${key}`);
  }
  const quadArea = (() => {
    const v = quadMirror.vertices;
    const idx = Array.from(quadMirror.faces[0].vertexIndices);
    let s = 0;
    for (let i = 0; i < idx.length; i++) {
      const a = idx[i], b = idx[(i + 1) % idx.length];
      s += v[a * 4] * v[b * 4 + 1] - v[b * 4] * v[a * 4 + 1];
    }
    return s / 2;
  })();
  near(quadArea, 1, 1e-6);
  // dedupeUVs 保留不同的 w，不覆盖先前引用
  const uvW = new MeshBuilder({ dedupeUVs: true });
  uvW.addVertex(0, 0, 0); uvW.addVertex(1, 0, 0); uvW.addVertex(0, 1, 0);
  const u0 = uvW.addUV(0.5, 0.25, 1), u1 = uvW.addUV(0.5, 0.25, 2), u2 = uvW.addUV(0.5, 0.25, 1);
  assert.notEqual(u0, u1); assert.equal(u0, u2);
  uvW.addTriangle(0, 1, 2, { uvs: [u0, u1, u2] });
  arrNear(Array.from(uvW.build('uvw').textureCoordinateW), [1, 2]);
  // cloneMesh 深拷贝扩展数组
  const extMesh = createIndexedTriangleMesh('ext', { positions: [0,0,0, 1,0,0, 0,1,0] });
  extMesh.primitiveInfos = [{ faceCount: 1 }];
  extMesh.lineMaterials = ['L'];
  const extClone = cloneMesh(extMesh);
  extClone.primitiveInfos[0].faceCount = 99; extClone.lineMaterials.push('X');
  assert.equal(extMesh.primitiveInfos[0].faceCount, 1);
  assert.equal(extMesh.lineMaterials.length, 1);
  // 深层曲线/曲面/蒙皮/face 扩展字段克隆隔离
  extMesh.curves = [{ type: 'Line', degree: 1, vertexIndices: [0, 1], startParam: 0, endParam: 1, basisMatrix: [1, 2], parameters: [3, 4] }];
  extMesh.surfaces = [{ type: 'Plane', degreeU: 1, degreeV: 1, vertexIndices: [0, 1, 2], textureIndices: [], normalIndices: [], startParamU: 0, endParamU: 1, startParamV: 0, endParamV: 1, trimmingLoops: [[0, 1, 2]], parametersU: [0, 1] }];
  extMesh.cacheDeformers = [{ name: 'cache0' }];
  extMesh.vertexCacheFrames = [Float32Array.of(1, 2, 3)];
  extMesh.faces[0].binormalIndices = Uint32Array.of(0, 1, 2);
  extMesh.skin = { joints: [{ name: 'J', inverseBindMatrix: identityMat4(), transformAssociateModel: Float32Array.of(1,2,3,4) }], jointOffsets: Uint32Array.of(0, 0, 0, 1), jointIndices: Uint32Array.of(0, 0, 0), jointWeights: Float32Array.of(0, 0, 1) };
  const deepExt = cloneMesh(extMesh);
  deepExt.curves[0].parameters[0] = 99; deepExt.curves[0].basisMatrix[0] = 99;
  deepExt.surfaces[0].trimmingLoops[0][0] = 99; deepExt.surfaces[0].parametersU[0] = 99;
  deepExt.cacheDeformers[0].name = 'mut'; deepExt.vertexCacheFrames[0][0] = 99;
  deepExt.faces[0].binormalIndices[0] = 2;
  deepExt.skin.joints[0].transformAssociateModel[0] = 99;
  deepExt.skin.joints[0].inverseBindMatrix[0] = 42;
  assert.equal(extMesh.curves[0].parameters[0], 3); assert.equal(extMesh.curves[0].basisMatrix[0], 1);
  assert.equal(extMesh.surfaces[0].trimmingLoops[0][0], 0); assert.equal(extMesh.surfaces[0].parametersU[0], 0);
  assert.equal(extMesh.cacheDeformers[0].name, 'cache0'); assert.equal(extMesh.vertexCacheFrames[0][0], 1);
  assert.equal(extMesh.faces[0].binormalIndices[0], 0); assert.equal(extMesh.skin.joints[0].transformAssociateModel[0], 1);
  assert.equal(extMesh.skin.joints[0].inverseBindMatrix[0], 1);
  // createIndexedTriangleMesh 复制输入数组
  const uvInput = Float32Array.from([0, 0, 1, 0, 0, 1]);
  const copied = createIndexedTriangleMesh('copy', { positions: [0,0,0,1,0,0,0,1,0], uvs: uvInput });
  uvInput[0] = 9; assert.equal(copied.textureCoordinates[0], 0);
  assert.equal(isIdentityMat4([]), false);
  const badIdentity = identityMat4(); badIdentity[0] = NaN;
  assert.equal(isIdentityMat4(badIdentity), false);
  // 核心矩阵函数
  const I = identityMat4();
  const rz = eulerMat4(0, 0, Math.PI / 2);
  arrNear(transformPointMat4(rz, 1, 0, 0), [0, 1, 0]);
  arrNear(transformPointMat4(trsMat4([2, 3, 4], [0, 0, 0, 1], [1, 1, 1]), 1, 0, 0), [3, 3, 4]);
  assert.deepEqual(multiplyMat4(I, I), I);
  assert.equal(tryInvertMat4([1,0,0,0, 0,0,0,0, 0,0,0,0, 0,0,0,1]), null);
}

// ---------------- binary / resource ----------------
{
  const bytes = new Uint8Array(24);
  const dv = new DataView(bytes.buffer);
  dv.setUint32(0, 0x11223344, true); dv.setUint16(4, 0xaabb, true); dv.setFloat32(8, 1.5, true);
  const sub = bytes.subarray(4, 12); // 非零 byteOffset 视图
  const r = new BinaryReader(sub, true);
  assert.equal(r.readUint16(), 0xaabb); assert.equal(r.readUint16(), 0); assert.equal(r.readFloat32(), 1.5);
  assert.throws(() => r.readUint8(), /数据不足/);
  assert.equal(r.length, 8);
  assert.equal(decodeLatin1(Uint8Array.from([0x41, 0x80, 0x9f, 0xe9])), 'A\u0080\u009f\u00e9');
  const be = new BinaryReader(Uint8Array.from([0x12, 0x34]), false);
  assert.equal(be.readUint16(), 0x1234);
  const textBytes = concatBytes([encodeText('AB\0CD')]);
  const cr = new BinaryReader(textBytes);
  assert.equal(cr.readCString(2), 'AB'); assert.equal(cr.readCString(), ''); assert.equal(cr.readCString(), 'CD');
  const crZero = new BinaryReader(Uint8Array.from([0, 65]));
  assert.equal(crZero.readCString(0), ''); assert.equal(crZero.offset, 0);
  const bom = new Uint8Array([0xff, 0xfe, 0x41, 0x00, 0x42, 0x00]);
  assert.equal(decodeText(bom), 'AB');
  assert.equal(decodeText(encodeText('你好')), '你好');
  const view = new Uint8Array([9, 9, 1, 2, 3, 9]).subarray(2, 5);
  assert.deepEqual(Array.from(toUint8Array(view)), [1, 2, 3]);
  assert.deepEqual(Array.from(decodeBase64ToBytes('SGVsbG8gV29ybGQ=')), Array.from(encodeText('Hello World')));
  assert.deepEqual(Array.from(decodeBase64ToBytes('SGVsbG8')), Array.from(encodeText('Hello')));
  assert.throws(() => decodeBase64ToBytes('A你AA'));
  assert.throws(() => decodeBase64ToBytes('===='));
  assert.throws(() => decodeBase64ToBytes('A==='));
  assert.throws(() => decodeBase64ToBytes('A'));
  assert.deepEqual(Array.from(decodeDataUri('data:text/plain,😀').data), [0xf0, 0x9f, 0x98, 0x80]);
  const d = decodeDataUri('data:application/octet-stream;base64,AAEC');
  assert.equal(d.mediaType, 'application/octet-stream'); assert.equal(d.base64, true);
  assert.deepEqual(Array.from(d.data), [0, 1, 2]);
  assert.equal(new TextDecoder().decode(decodeDataUri('data:text/plain,A%20B').data), 'A B');

  assert.equal(resolveResourceUrl('https://x.test/a/b/model.gltf', '../tex/a.png'), 'https://x.test/a/tex/a.png');
  assert.equal(resolveResourceUrl('/models/a/model.gltf', 'tex/a.png'), '/models/a/tex/a.png');
  assert.equal(resolveResourceUrl('models/a/model.gltf', 'tex/a.png'), 'models/a/tex/a.png');
  assert.equal(resolveResourceUrl('https://x.test/a/model.gltf', '/root.png'), 'https://x.test/root.png');
  assert.equal(resolveResourceUrl('https://x.test/a/model.gltf', 'data:text/plain,hi'), 'data:text/plain,hi');
  assert.equal(resolveResourceUrl('/models/a/model.gltf', '../tex/a.png'), '/models/tex/a.png');
  assert.equal(resolveResourceUrl(undefined, 'a.bin'), 'a.bin');

  const opts = {
    format: 'gltf',
    resources: { 'tex/a.png': Uint8Array.of(7), 'https://x.test/a/b.bin': 'B' },
    resolveResource: (uri) => uri === 'virtual://x' ? 'V' : undefined
  };
  assert.deepEqual(Array.from(lookupResourceSync('tex/a.png', opts, '/models/model.gltf')), [7]);
  const fetched = await lookupResource('https://x.test/a/b.bin', opts, 'https://x.test/a/model.gltf');
  assert.equal(fetched, 'B');
  const resolved = await lookupResource('virtual://x', opts, undefined);
  assert.equal(resolved, 'V');
  const dataUriData = await lookupResource('data:text/plain,hello', opts);
  assert.equal(new TextDecoder().decode(dataUriData), 'hello');
  const loaderRes = await lookupResource('nope.bin', { resourceLoader: (uri) => uri === 'nope.bin' ? Uint8Array.of(4, 5) : undefined }, undefined);
  assert.deepEqual(Array.from(loaderRes), [4, 5]);
  const mockFetch = async (url) => ({ ok: url === 'https://x.test/a/f.bin', status: url === 'https://x.test/a/f.bin' ? 200 : 404, statusText: 'x', arrayBuffer: async () => Uint8Array.of(9).buffer });
  const fetched2 = await lookupResource('f.bin', { fetch: mockFetch, format: 'gltf' }, 'https://x.test/a/model.gltf');
  assert.deepEqual(Array.from(toUint8Array(fetched2)), [9]);
  assert.equal(await lookupResource('missing.bin', { fetch: mockFetch }, 'https://x.test/a/model.gltf'), undefined);
  await assert.rejects(
    lookupResource('x.bin', { fetch: async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; } }, 'https://x.test/a/model.gltf'),
    e => e.name === 'AbortError'
  );
  const preAborted = new AbortController(); preAborted.abort();
  assert.throws(() => lookupResourceSync('tex/a.png', { resources: { 'tex/a.png': 'X' }, signal: preAborted.signal }), e => e.name === 'AbortError');
  await assert.rejects(lookupResource('x', { resourceLoader: async () => 'X', signal: preAborted.signal }), e => e.name === 'AbortError');
}

// ---------------- XML ----------------
{
  const xml = `<?xml version="1.0" encoding="utf-8"?>
  <!-- comment <x> -->
  <c:root xmlns:c="urn:c" id="a&amp;b" single='q&quot;v'>
    <c:child n="1">  hello &lt;world&gt; &#x41; </c:child>
    <cdata><![CDATA[<not-a-tag> & raw]]></cdata>
    <empty/>
    <ns:wrap xmlns:ns="urn:ns"><ns:leaf>v</ns:leaf></ns:wrap>
  </c:root>`;
  const root = parseXml(xml);
  assert.equal(root.name, 'c:root'); assert.equal(root.localName, 'root'); assert.equal(root.prefix, 'c');
  assert.equal(getXmlAttribute(root, 'id'), 'a&b');
  assert.equal(getXmlAttribute(root, 'single'), 'q"v');
  assert.equal(root.children.length, 4);
  assert.equal(getXmlText(findXmlChild(root, 'child')), 'hello <world> A');
  assert.equal(getXmlText(findXmlChild(root, 'cdata')), '<not-a-tag> & raw');
  assert.equal(findXmlChild(root, 'empty').children.length, 0);
  assert.equal(findXmlDescendant(root, 'leaf').localName, 'leaf');
  assert.equal(getXmlChildText(root, 'child'), 'hello <world> A');
  // 未知实体保留原文
  assert.equal(getXmlText(parseXml('<a>&unknown;</a>')), '&unknown;');
  assert.throws(() => parseXml('<a><b></a>'), XmlParseError);
  assert.throws(() => parseXml('<a>'), XmlParseError);
  assert.throws(() => parseXml('<a/><b/>'), XmlParseError);
  assert.throws(() => parseXml('text'), XmlParseError);
  assert.throws(() => parseXml('<a x=1/>'), XmlParseError);
  // 带 DOCTYPE 内部子集
  const dt = parseXml('<!DOCTYPE root [ <!ELEMENT root ANY> ]><root><x/></root>');
  assert.equal(dt.localName, 'root'); assert.equal(dt.children.length, 1);
  // 混合内容保持顺序
  assert.equal(getXmlText(parseXml('<a>pre<b>inner</b>post<c/>tail</a>')), 'preinnerposttail');
  // DOCTYPE 内的注释/字符 ] 不影响扫描
  const dtComment = parseXml('<!DOCTYPE root [ <!-- ] --> <!ELEMENT root EMPTY> ]><root><x/></root>');
  assert.equal(dtComment.children.length, 1);
  assert.throws(() => parseXml('<root a="1" a="2"/>'), XmlParseError);
  assert.throws(() => parseXml('<root>&#xD800;</root>'), XmlParseError);
  assert.throws(() => parseXml('<root>&#0;</root>'), XmlParseError);
  assert.throws(() => parseXml('<root>&#x110000;</root>'), XmlParseError);
  let outsideErr, entErr;
  try { parseXml('<a/> trailing junk'); } catch (e) { outsideErr = e; }
  assert.ok(outsideErr instanceof XmlParseError); assert.equal(outsideErr.offset, 4); assert.equal(outsideErr.column, 5);
  try { parseXml('<a>x&#0;</a>'); } catch (e) { entErr = e; }
  assert.ok(entErr instanceof XmlParseError); assert.equal(entErr.offset, 4);
  const protoAttrs = parseXml('<a __proto__="v" x="1"/>').attributes;
  assert.ok(Object.prototype.hasOwnProperty.call(protoAttrs, '__proto__'));
  assert.equal(protoAttrs.__proto__, 'v'); assert.equal(protoAttrs.x, '1');
  // 深嵌套 getXmlText 不爆栈
  const deep = parseXml('<a>' + '<b>'.repeat(15000) + 'x' + '</b>'.repeat(15000) + '</a>');
  assert.equal(getXmlText(deep), 'x');
}

// ---------------- ZIP ----------------
{
  assert.equal(normalizeZipPath('\\3D\\.\\3dmodel.model'), '3D/3dmodel.model');
  assert.equal(normalizeZipPath('/a/b/../c.model#x'), 'a/c.model#x');
  assert.equal(normalizeZipPath('../../a'), 'a');
  assert.equal(resolveOpcTarget('_rels/.rels', '/3D/3dmodel.model'), '3D/3dmodel.model');
  assert.equal(resolveOpcTarget('3D/model.model', '../textures/t.png'), 'textures/t.png');
  assert.equal(resolveOpcTarget('_rels/.rels', '3D/model%20a.model'), '3D/model a.model');
  assert.equal(resolveOpcTarget('3D/_rels/model.model.rels', 'tex/a.png'), '3D/tex/a.png');
  assert.equal(resolveOpcTarget('3D/_rels/model.model.rels', '/other/a.model'), 'other/a.model');
  assert.equal(resolveOpcTarget('_rels/.rels', 'a%23b.png'), 'a#b.png');
  assert.equal(resolveOpcTarget('_rels/.rels', 'a%3Fb.png'), 'a?b.png');

  const zipBytes = fs.readFileSync(dirnameFromPath.join(here, '../test-assets/formats/core/archive.zip'));
  const zip = new ZipReader(zipBytes);
  assert.equal(zip.list().length, 3);
  assert.ok(zip.has('3d/3dmodel.model'));
  assert.ok(zip.has('/3D/3dmodel.model'));
  assert.ok(!zip.has('missing'));
  assert.equal(zip.readText('3D/3dmodel.model'), '<model unit="millimeter">héllo</model>');
  assert.deepEqual(Array.from(zip.read('nested/dir/data.bin')), Array.from({ length: 256 }, (_, i) => i));
  const rel = zip.readText('_rels/.rels');
  assert.ok(rel.includes('3D/3dmodel.model'));
  assert.throws(() => zip.read('missing.txt'), /不存在/);
  zip.close(); zip.close();
  assert.throws(() => new ZipReader(new Uint8Array([1, 2, 3])));
}

// ---------------- format detection ----------------
{
  assert.equal(normalizeModelFormat('.STP'), 'step');
  assert.equal(normalizeModelFormat('igs'), 'iges');
  assert.equal(normalizeModelFormat('https://x/a/model.glb?x=1'), 'glb');
  assert.equal(normalizeModelFormat('usdz'), 'usd');
  assert.equal(normalizeModelFormat('unknown'), undefined);
  assert.equal(normalizeModelFormat('constructor'), undefined);
  assert.equal(normalizeModelFormat('model.__proto__'), undefined);
  assert.equal(normalizeModelFormat('model.constructor'), undefined);
  assert.equal(formatFromFilename('a/b/c.3MF'), '3mf');
  assert.equal(detectModelFormat('{"asset":{"version":"2.0"},"meshes":[]}'), 'gltf');
  assert.equal(detectModelFormat('ply\nformat ascii 1.0\nend_header\n'), 'ply');
  assert.equal(detectModelFormat('ISO-10303-21;\nHEADER;\nENDSEC;'), 'step');
  assert.equal(detectModelFormat('#usda 1.0\n'), 'usd');
  assert.equal(detectModelFormat('<?xml version="1.0"?><COLLADA xmlns="http://www.collada.org/2005/11/COLLADASchema"/>'), 'dae');
  assert.equal(detectModelFormat('solid cube\nfacet normal 0 0 1\nendsolid cube'), 'stl');
  assert.equal(detectModelFormat('v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n'), 'obj');
  assert.equal(detectModelFormat('v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n', { filename: 'x.obj' }), 'obj');
  assert.equal(detectModelFormat('anything', { filename: 'model.plY' }), 'ply');
  assert.equal(detectModelFormat('anything', { format: 'dae' }), 'dae');
  const glbBytes = new Uint8Array(12);
  glbBytes.set([0x67, 0x6c, 0x54, 0x46], 0);
  assert.equal(detectModelFormat(glbBytes), 'glb');
  const fbxBin = Uint8Array.from('Kaydara FBX Binary  \x00rest', c => c.charCodeAt(0));
  assert.equal(detectModelFormat(fbxBin), 'fbx');
  const usdc = Uint8Array.from('PXR-USDCrest', c => c.charCodeAt(0));
  assert.equal(detectModelFormat(usdc), 'usd');
  const zipBytes = fs.readFileSync(dirnameFromPath.join(here, '../test-assets/formats/core/archive.zip'));
  assert.equal(detectModelFormat(zipBytes), '3mf');
  // 二进制 STL（含 84 字节 count=0 的空 STL，不要求头以 "solid" 开头）
  const stl = new Uint8Array(84 + 50);
  const stlView = new DataView(stl.buffer); stlView.setUint32(80, 1, true); stl[0] = 0x73;
  assert.equal(detectModelFormat(stl), 'stl');
  const stlZero = new Uint8Array(84);
  assert.equal(detectModelFormat(stlZero), 'stl');
  assert.equal(detectModelFormat(stlZero, { filename: 'empty.stl' }), 'stl');
  const stlZeroSolid = new TextEncoder().encode('solid empty'.padEnd(84, ' '));
  new DataView(stlZeroSolid.buffer).setUint32(80, 0, true);
  assert.equal(detectModelFormat(stlZeroSolid), 'stl');
  // 短头部二进制 PLY：头部之后的二进制数据在前 512 字节内含 NUL，仍应按 ply 头识别。
  const plyHeader = new TextEncoder().encode('ply\nformat binary_little_endian 1.0\nelement vertex 1\nproperty float x\nproperty float y\nproperty float z\nend_header\n');
  const binPly = new Uint8Array(plyHeader.length + 12);
  binPly.set(plyHeader, 0);
  assert.equal(detectModelFormat(binPly), 'ply');
  // 只有 asset.version 的最小合法 glTF 也应按内容识别。
  assert.equal(detectModelFormat('{"asset":{"version":"2.0"}}'), 'gltf');
  assert.equal(detectModelFormat('#sdf 1.4.0\n'), 'usd');
  const longDae = '<?xml version="1.0"?><!--' + 'x'.repeat(9000) + '--><COLLADA xmlns="http://www.collada.org/2005/11/COLLADASchema"/>';
  assert.equal(detectModelFormat(longDae), 'dae');
  const hugeGltf = JSON.stringify({ asset: { version: '2.0' }, extras: { pad: 'x'.repeat(300000) }, meshes: [] });
  assert.equal(detectModelFormat(new TextEncoder().encode(hugeGltf)), 'gltf');
  const hugeDae = '<?xml version="1.0"?><!--' + '注释'.repeat(60000) + '--><COLLADA xmlns="http://www.collada.org/2005/11/COLLADASchema"/>';
  assert.equal(detectModelFormat(new TextEncoder().encode(hugeDae)), 'dae');
  assert.equal(detectModelFormat('<?xml version="1.0"?><!DOCTYPE COLLADA [ <!-- ] --> <!ELEMENT COLLADA ANY> ]><COLLADA/>'), 'dae');
  const iges = 'IGES START'.padEnd(72, ' ') + 'S      1\n' + '       1'.padEnd(72, ' ') + 'G      2\n' + '       1'.padEnd(72, ' ') + 'D      1\n';
  assert.equal(detectModelFormat(iges), 'iges');
  const longIges = Array.from({ length: 600 }, (_, i) => `S preamble ${i}`.padEnd(72, ' ') + 'S' + String(i + 1).padStart(7, '0')).join('\r\n')
    + '\r\n' + '       1'.padEnd(72, ' ') + 'G      1\r\n' + '       1'.padEnd(72, ' ') + 'D      1\r\n';
  assert.equal(detectModelFormat(longIges), 'iges');
  const ordinaryZip = makeStoredZip({ 'model.model': 'not a 3mf part', 'readme.txt': 'x' });
  assert.equal(detectModelFormat(ordinaryZip), undefined);
  assert.equal(detectModelFormat(ordinaryZip, { filename: 'x.3mf' }), '3mf');
  assert.equal(detectModelFormat('nonsense'), undefined);
}

console.log('UTILS TESTS PASSED');
