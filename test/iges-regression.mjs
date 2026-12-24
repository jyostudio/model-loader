/**
 * IGES 5.3/6.0 加载器回归测试。
 *
 * 全部夹具由本文件内符合 IGES 5.3 固定 80 列规范的生成器在内存中构造
 * （不依赖外部样例文件；见文末“规范依据”）。最终从 ../dist/index.js 导入 IGESLoader。
 */
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
const { IGESLoader } = await import(process.env.IGES_DIST_URL || '../dist/index.js');

// ---------------------------------------------------------------------------
// 通用断言工具
// ---------------------------------------------------------------------------

const near = (actual, expected, eps = 1e-5, label = '') => {
  assert.ok(Number.isFinite(actual), `${label}: 非有限值 ${actual}`);
  assert.ok(Math.abs(actual - expected) <= eps, `${label}: ${actual} != ${expected} (eps=${eps})`);
};

const nearArray = (actual, expected, eps = 1e-5, label = '') => {
  assert.equal(actual.length, expected.length, `${label}: 长度不匹配 (${actual.length} != ${expected.length})`);
  for (let i = 0; i < expected.length; i++) near(actual[i], expected[i], eps, `${label}[${i}]`);
};

const vertexAt = (mesh, index) => [
  mesh.vertices[index * 4],
  mesh.vertices[index * 4 + 1],
  mesh.vertices[index * 4 + 2]
];

const nearPoint = (actual, expected, eps = 1e-5, label = '') => {
  nearArray(actual, expected, eps, label);
};

const expectThrow = (fn, pattern, label = '') => {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof Error, `${label}: 应抛出 Error，实际为 ${String(err)}`);
    if (pattern) assert.match(err.message, pattern, `${label}: 错误消息不匹配: ${err.message}`);
    return true;
  }, `${label}: 期望抛出异常`);
};

/** 三角网格有向体积。 */
function meshSignedVolume(mesh) {
  let volume = 0;
  for (const face of mesh.faces) {
    const idx = face.vertexIndices;
    const a = idx[0];
    for (let i = 1; i + 1 < idx.length; i++) {
      const b = idx[i], c = idx[i + 1];
      const ax = mesh.vertices[a * 4], ay = mesh.vertices[a * 4 + 1], az = mesh.vertices[a * 4 + 2];
      const bx = mesh.vertices[b * 4], by = mesh.vertices[b * 4 + 1], bz = mesh.vertices[b * 4 + 2];
      const cx = mesh.vertices[c * 4], cy = mesh.vertices[c * 4 + 1], cz = mesh.vertices[c * 4 + 2];
      volume += (ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)) / 6;
    }
  }
  return volume;
}

/** 三角网格面积（按面三角化）。 */
function meshArea(mesh) {
  let area = 0;
  for (const face of mesh.faces) {
    const idx = face.vertexIndices;
    const a = idx[0];
    for (let i = 1; i + 1 < idx.length; i++) {
      const b = idx[i], c = idx[i + 1];
      const ux = mesh.vertices[b * 4] - mesh.vertices[a * 4];
      const uy = mesh.vertices[b * 4 + 1] - mesh.vertices[a * 4 + 1];
      const uz = mesh.vertices[b * 4 + 2] - mesh.vertices[a * 4 + 2];
      const vx = mesh.vertices[c * 4] - mesh.vertices[a * 4];
      const vy = mesh.vertices[c * 4 + 1] - mesh.vertices[a * 4 + 1];
      const vz = mesh.vertices[c * 4 + 2] - mesh.vertices[a * 4 + 2];
      area += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) * 0.5;
    }
  }
  return area;
}

function meshBounds(mesh) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < mesh.vertices.length; i += 4) {
    for (let k = 0; k < 3; k++) {
      if (mesh.vertices[i + k] < min[k]) min[k] = mesh.vertices[i + k];
      if (mesh.vertices[i + k] > max[k]) max[k] = mesh.vertices[i + k];
    }
  }
  return { min, max };
}

const checkMeshContract = (model, label = 'model') => {
  assert.ok(Array.isArray(model.meshes), `${label}: meshes 必须为数组`);
  for (const mesh of model.meshes) {
    assert.ok(mesh.vertices instanceof Float32Array, `${label}/${mesh.name}: vertices 必须是 Float32Array`);
    assert.equal(mesh.vertices.length % 4, 0);
    for (let i = 0; i < mesh.vertices.length; i++) assert.ok(Number.isFinite(mesh.vertices[i]), `${label}/${mesh.name}: 非有限顶点`);
    for (let i = 3; i < mesh.vertices.length; i += 4) assert.equal(mesh.vertices[i], 1);
    for (const face of mesh.faces) {
      assert.ok(face.vertexIndices instanceof Uint32Array);
      assert.ok(face.textureIndices instanceof Uint32Array);
      assert.ok(face.normalIndices instanceof Uint32Array);
      assert.ok(face.tangentIndices instanceof Uint32Array);
      assert.ok(face.vertexIndices.length >= 3);
      for (const idx of face.vertexIndices) assert.ok(idx < mesh.vertices.length / 4, '索引越界');
      assert.ok(face.textureIndices.length === 0 || face.textureIndices.length === face.vertexIndices.length);
      assert.ok(face.normalIndices.length === 0 || face.normalIndices.length === face.vertexIndices.length);
    }
    for (const key of ['points', 'lines', 'curves', 'curves2D', 'surfaces', 'connectivities', 'specialCurves', 'specialPoints']) {
      assert.ok(Array.isArray(mesh[key]), `${label}/${mesh.name}.${key} 必须是数组`);
    }
  }
};

// ---------------------------------------------------------------------------
// IGES 5.3 固定 80 列夹具生成器（规范：每行 80 列；列 73 为节标记 S/G/D/P/T；74-80 为序号）
// ---------------------------------------------------------------------------

const holl = (s) => `${s.length}H${s}`;

/**
 * IGES 5.3 固定 80 列文件生成器。
 * - DE 第 1 行（列 1-72 九个 8 列字段）：实体类型 | 参数指针 | Structure | Line Font | Level | View |
 *   变换矩阵指针 | Label Display | 状态号（8 位）；73-80 为 "D"+序号（奇数）。
 * - DE 第 2 行：实体类型（重复）| 线权 | 颜色 | 参数行数 | Form | 保留 | 保留 | 标签 | 下标；73-80 为 "D"+序号（偶数）。
 * - PD 行：列 1-64 为自由格式负载；列 65 为空格；列 66-72 为所属 DE 的奇数序号；列 73-80 为 "P"+序号。
 * - Global：26 字段，Hollerith 字符串可与分隔符混排。
 */
class IgesBuilder {
  constructor(opts = {}) {
    this.opts = opts;
    this.paramDelim = opts.paramDelim ?? ',';
    this.recordDelim = opts.recordDelim ?? ';';
    this.dLines = [];
    this.pLines = [];
    this.dCount = 0;
    this.pCount = 0;
    this.startLines = Array.isArray(opts.startLines) ? opts.startLines.slice() : [opts.startText ?? 'IGES regression fixture'];
  }

  globalFields() {
    const o = this.opts;
    return [
      holl(this.paramDelim), holl(this.recordDelim),
      holl(o.senderProduct ?? 'RegressionSuite'),
      holl(o.fileName ?? 'fixture.igs'),
      holl(o.nativeSystem ?? 'IGES regression generator'),
      holl(o.preprocessorVersion ?? '1.0'),
      String(o.integerBits ?? 32), String(o.singleMag ?? 38), String(o.singleSig ?? 6),
      String(o.doubleMag ?? 308), String(o.doubleSig ?? 15),
      holl(o.receiverProduct ?? 'Receiver'),
      String(o.modelScale ?? 1.0),
      String(o.unitFlag ?? 2),
      holl(o.unitName ?? 'MM'),
      String(o.lineWeightGradations ?? 1),
      String(o.maxLineWeight ?? 0.1),
      holl(o.generationDate ?? '20260101.000000'),
      String(o.minResolution ?? 1e-6),
      String(o.approxMaxCoord ?? 1000.0),
      holl(o.author ?? 'Author'),
      holl(o.organization ?? 'Org'),
      String(o.versionFlag ?? 11),
      String(o.draftingStandard ?? 3),
      holl(o.modelDate ?? '20260101.000000'),
      o.applicationProtocol !== undefined && o.applicationProtocol !== '' ? holl(o.applicationProtocol) : ''
    ];
  }

  /** 以字段边界优先的方式把 Global 流拆成 ≤72 列的卡片负载（超长 Hollerith 字段才硬折行）。 */
  buildGlobalLines(fields) {
    const parts = fields.map((f, i) => f + (i === fields.length - 1 ? this.recordDelim : this.paramDelim));
    const lines = [];
    let cur = '';
    for (const part of parts) {
      if (cur.length + part.length <= 72) { cur += part; continue; }
      if (cur.length > 0) { lines.push(cur); cur = ''; }
      let rem = part;
      while (rem.length > 72) { lines.push(rem.slice(0, 72)); rem = rem.slice(72); }
      cur = rem;
    }
    if (cur.length > 0) lines.push(cur);
    return lines;
  }

  wrapEntityPayload(type, params) {
    const tokens = [String(type), ...params.map(String)];
    const chunks = tokens.map((t, i) => t + (i === tokens.length - 1 ? this.recordDelim : this.paramDelim));
    const lines = [];
    let cur = '';
    for (const chunk of chunks) {
      if (cur.length + chunk.length <= 64) { cur += chunk; continue; }
      if (cur.length > 0) { lines.push(cur); cur = ''; }
      let rem = chunk;
      while (rem.length > 64) { lines.push(rem.slice(0, 64)); rem = rem.slice(64); }
      cur = rem;
    }
    if (cur.length > 0) lines.push(cur);
    return lines;
  }

  padSeq(seq) {
    const fill = this.opts.spaceSeq ? ' ' : '0';
    return String(seq).padStart(7, fill);
  }

  add(type, form, params, opts = {}) {
    const deSeq = this.dCount + 1;
    const pStart = this.pCount + 1;
    const paramLines = this.wrapEntityPayload(type, params);
    const pCount = paramLines.length;
    for (const line of paramLines) {
      const pSeq = this.pCount + 1;
      const payload = line.padEnd(64, ' ').slice(0, 64);
      this.pLines.push(payload + ' ' + (this.opts.spaceSeq ? String(deSeq).padStart(7, ' ') : String(deSeq).padStart(7, ' ')) + 'P' + this.padSeq(pSeq));
      this.pCount++;
    }
    const status = opts.status ?? '00000000';
    const f1Values = [type, pStart, opts.structure ?? 0, opts.lineFont ?? 0, opts.level ?? 0, opts.view ?? 0, opts.transform ?? 0, opts.labelDisplay ?? 0, status];
    const f1 = f1Values.map((v) => String(v).padStart(8, ' ')).join('');
    assert.equal(f1.length, 72);
    const label = (opts.label ?? '').padStart(8, ' ').slice(-8);
    const f2Values = [type, opts.lineWeight ?? 0, opts.color ?? 0, pCount, form, '', '', label, opts.subscript ?? 0];
    const f2 = f2Values.map((v, i) => (i === 7 ? String(v).padEnd(8, ' ') : String(v).padStart(8, ' '))).join('');
    assert.equal(f2.length, 72);
    this.dLines.push(f1 + 'D' + this.padSeq(deSeq));
    this.dLines.push(f2 + 'D' + this.padSeq(deSeq + 1));
    this.dCount += 2;
    return { de: deSeq, pStart, pCount };
  }

  assemble(opts = {}) {
    const eol = opts.eol ?? '\r\n';
    const seqPad = this.padSeq.bind(this);
    const cards = [];
    this.startLines.forEach((text, i) => cards.push(text.padEnd(72, ' ').slice(0, 72) + 'S' + seqPad(i + 1)));
    const gLines = this.buildGlobalLines(opts.globalFieldsOverride ?? this.globalFields());
    gLines.forEach((text, i) => cards.push(text.padEnd(72, ' ').slice(0, 72) + 'G' + seqPad(i + 1)));
    cards.push(...this.dLines);
    cards.push(...this.pLines);
    const tData = 'S' + String(this.startLines.length).padStart(7, '0')
      + 'G' + String(gLines.length).padStart(7, '0')
      + 'D' + String(this.dCount).padStart(7, '0')
      + 'P' + String(this.pCount).padStart(7, '0');
    cards.push(tData.padEnd(72, ' ') + 'T' + seqPad(1));
    let out = cards.join(eol);
    if (opts.trailingEol !== false) out += eol;
    return out;
  }
}

// ---- 参数构造辅助 ----

/** 构造成闭合折线的 126 参数（1 次 NURBS，参数空间 (u,v,0)），用于 142 的 BPTR。 */
function polyline126Params2D(points) {
  const pts = [...points, points[0]]; // 首尾闭合
  const n = pts.length;
  const K = n - 1;
  const knots = [0, 0];
  for (let i = 1; i <= n - 2; i++) knots.push(i);
  knots.push(K, K);
  assert.equal(knots.length, n + 2);
  const params = [K, 1, 1, 0, 0, 0, ...knots, ...new Array(n).fill(1)];
  for (const p of pts) params.push(p[0], p[1], 0);
  params.push(0, K, 0, 0, 1);
  return params;
}

/** 构造双线性 128 参数：P00,P10,P01,P11 分别对应 (u=0,v=0),(1,0),(0,1),(1,1)。 */
function bilinear128Params(P00, P10, P01, P11, ranges = [0, 1, 0, 1]) {
  return [
    1, 1, 1, 1, 0, 0, 1, 0, 0,
    0, 0, 1, 1,
    0, 0, 1, 1,
    1, 1, 1, 1,
    ...P00, ...P10, ...P01, ...P11, // u 下标（第一下标）变化最快
    ...ranges
  ];
}

const newLoader = () => new IGESLoader();

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ---------------------------------------------------------------------------
// 1. 80 列记录、Directory Entry 列位、Global metadata、圆弧（100）
// ---------------------------------------------------------------------------

test('80-col framing, DE column mapping, metadata, 100 arc', () => {
  const b = new IgesBuilder({
    fileName: 'dir test, v1; (ok).igs',
    unitFlag: 10,
    unitName: 'CM',
    modelScale: 0.5,
    versionFlag: 11
  });
  const c314 = b.add(314, 0, [25, 50, 75, holl('steel, blue; slot')], { status: '00020000' });
  const arc = b.add(100, 0, [0, 0, 0, 2, 0, 0, 2], {
    color: 4, lineWeight: 7, label: 'ARC', subscript: 3, status: '00010000', transform: 0
  });
  void arc; void c314;
  const text = b.assemble();
  const model = newLoader().parse(text);
  checkMeshContract(model, 'arc');
  assert.equal(model.format, 'iges');
  assert.equal(model.name, 'dir test, v1; (ok)');
  assert.equal(model.meshes.length, 1);

  const meta = model.metadata;
  assert.equal(meta.format, 'iges');
  assert.equal(meta.version, '5.3');
  assert.equal(meta.versionFlag, 11);
  assert.equal(meta.declaredVersionFlag, 11);
  assert.equal(meta.unit, 'centimeter');
  assert.equal(meta.unitFlag, 10);
  assert.equal(meta.unitName, 'CM');
  assert.equal(meta.unitScaleToMm, 10);
  assert.equal(meta.modelSpaceScale, 0.5);
  assert.equal(meta.upAxis, 'Z');
  assert.equal(meta.coordinatesUnscaled, true);
  assert.equal(meta.counts.directoryEntries, 2);
  assert.equal(meta.entityCounts[100], 1);
  assert.equal(meta.entityCounts[314], 1);
  assert.deepEqual(meta.unsupportedEntityTypes, []);

  // DE 两行 80 列的 20 个字段（第 10/20 为 D+序号）
  assert.equal(meta.entities.length, 2);
  assert.deepEqual(meta.entities[0], {
    de: 1, type: 314, form: 0, paramPointer: 1, paramLineCount: 1, transformPointer: 0,
    structure: 0, lineFont: 0, level: 0, view: 0, labelDisplay: 0, lineWeight: 0, color: 0,
    label: '', subscript: 0,
    status: { raw: '00020000', blank: 0, subordinate: 2, entityUse: 0, hierarchy: 0 }
  });
  assert.deepEqual(meta.entities[1], {
    de: 3, type: 100, form: 0, paramPointer: 2, paramLineCount: 1, transformPointer: 0,
    structure: 0, lineFont: 0, level: 0, view: 0, labelDisplay: 0, lineWeight: 7, color: 4,
    label: 'ARC', subscript: 3,
    status: { raw: '00010000', blank: 0, subordinate: 1, entityUse: 0, hierarchy: 0 }
  });

  // 100 圆弧：ZT=0 圆心(0,0) 起点(2,0) 终点(0,2)，逆时针 1/4 圆（步数 = ceil((π/2)/(π/36)) = 18）
  const mesh = model.meshes[0];
  assert.equal(mesh.name, 'ARC(3)');
  assert.equal(mesh.lines.length, 1);
  assert.equal(mesh.lines[0].length, 19);
  assert.equal(mesh.curves.length, 1);
  assert.equal(mesh.curves[0].type, 'CircularArc');
  near(mesh.curves[0].endParam, Math.PI / 2, 1e-12);
  nearPoint(vertexAt(mesh, 0), [2, 0, 0], 1e-6, 'arc start');
  nearPoint(vertexAt(mesh, 9), [Math.SQRT2, Math.SQRT2, 0], 1e-5, 'arc mid');
  nearPoint(vertexAt(mesh, 18), [0, 2, 0], 1e-6, 'arc end');
  // 不缩放坐标（cm 单位标志 + modelSpaceScale=0.5 仅记录在 metadata）
  near(mesh.vertices[72], 0, 1e-6); // 最后一点 x（未按 cm/0.5 缩放）
});

test('100 full circle when start == end, with ZT and translation', () => {
  const b = new IgesBuilder();
  const t = b.add(124, 0, [1, 0, 0, 10, 0, 1, 0, -2, 0, 0, 1, 5]);
  b.add(100, 0, [3, 0, 0, 2, 0, 2, 0], { transform: t.de });
  const model = newLoader().parse(b.assemble());
  const mesh = model.meshes[0];
  assert.equal(mesh.lines[0].length, 73); // 72 步 + 起点 = 73 点
  assert.equal(mesh.curves[0].type, 'CircularArc');
  near(mesh.curves[0].endParam, Math.PI * 2, 1e-12);
  nearPoint(vertexAt(mesh, 0), [12, -2, 8], 1e-5, 'circle start');
  nearPoint(vertexAt(mesh, 72), [12, -2, 8], 1e-5, 'circle end');
  nearPoint(vertexAt(mesh, 36), [8, -2, 8], 1e-5, 'circle half');
  // 所有采样点到圆心 (10,-2,8) 的距离为 2
  for (let i = 0; i <= 72; i++) {
    const p = vertexAt(mesh, i);
    near(Math.hypot(p[0] - 10, p[1] + 2, p[2] - 8), 2, 1e-5, `circle radius @${i}`);
  }
});

// ---------------------------------------------------------------------------
// 2. 106 Copious Data / Linear Path / Simple Closed Planar Curve
// ---------------------------------------------------------------------------

test('106 forms 1-3 (point sets), 11-13 (polylines), 63 (closed planar polygon + face)', () => {
  const b = new IgesBuilder();
  // form 1: IP=1, N=3, ZT=2.5
  b.add(106, 1, [1, 3, 2.5, 0, 0, 1, 0, 1, 1]);
  // form 2: IP=2, N=2
  b.add(106, 2, [2, 2, 1, 2, 3, 4, 5, 6]);
  // form 3: IP=3, N=2（点 + 向量六元组）
  b.add(106, 3, [3, 2, 1, 2, 3, 9, 9, 9, 4, 5, 6, 8, 8, 8]);
  // form 11: IP=1, N=4, ZT=-1
  b.add(106, 11, [1, 4, -1, 0, 0, 1, 0, 1, 1, 0, 1]);
  // form 12: IP=2, N=3
  b.add(106, 12, [2, 3, 0, 0, 0, 2, 0, 0, 2, 2, 2]);
  // form 13: IP=3, N=3（含向量）
  b.add(106, 13, [3, 3, 0, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 1, 1, 1, 0, 0, 0, 1]);
  // form 63: L 形闭合轮廓（6 顶点 + 闭合点），ZT=1.5
  b.add(106, 63, [1, 7, 1.5, 0, 0, 2, 0, 2, 1, 1, 1, 1, 2, 0, 2, 0, 0]);

  const model = newLoader().parse(b.assemble());
  checkMeshContract(model, '106');
  assert.equal(model.meshes.length, 7);
  assert.deepEqual(model.metadata.unsupportedEntityTypes, []);
  assert.equal(model.metadata.skippedFormTotal, 0);

  // form 1
  let m = model.meshes[0];
  assert.equal(m.points.length, 3);
  assert.equal(m.lines.length, 0);
  assert.equal(m.faces.length, 0);
  nearPoint(vertexAt(m, 0), [0, 0, 2.5], 1e-6);
  nearPoint(vertexAt(m, 1), [1, 0, 2.5], 1e-6);
  nearPoint(vertexAt(m, 2), [1, 1, 2.5], 1e-6);
  assert.deepEqual(m.points.map((p) => p.slice()), [[0], [1], [2]]);

  // form 2
  m = model.meshes[1];
  assert.equal(m.points.length, 2);
  nearPoint(vertexAt(m, 0), [1, 2, 3], 1e-6);
  nearPoint(vertexAt(m, 1), [4, 5, 6], 1e-6);

  // form 3（忽略向量分量）
  m = model.meshes[2];
  assert.equal(m.points.length, 2);
  nearPoint(vertexAt(m, 0), [1, 2, 3], 1e-6);
  nearPoint(vertexAt(m, 1), [4, 5, 6], 1e-6);

  // form 11（折线，不自动生成面）
  m = model.meshes[3];
  assert.equal(m.lines.length, 1);
  assert.deepEqual(Array.from(m.lines[0]), [0, 1, 2, 3]);
  assert.equal(m.faces.length, 0);
  nearPoint(vertexAt(m, 0), [0, 0, -1], 1e-6);
  nearPoint(vertexAt(m, 3), [0, 1, -1], 1e-6);

  // form 12
  m = model.meshes[4];
  assert.equal(m.lines.length, 1);
  assert.equal(m.lines[0].length, 3);
  nearPoint(vertexAt(m, 2), [2, 2, 2], 1e-6);
  assert.equal(m.faces.length, 0);

  // form 13
  m = model.meshes[5];
  assert.equal(m.lines.length, 1);
  assert.equal(m.lines[0].length, 3);
  nearPoint(vertexAt(m, 1), [1, 0, 0], 1e-6);
  assert.equal(m.faces.length, 0);

  // form 63：L 形闭合多边形 → 边界线 + 4 个三角形的面（面积 = 3）
  m = model.meshes[6];
  assert.equal(m.lines.length, 1);
  assert.equal(m.faces.length, 4);
  assert.equal(m.lines[0].length, 7); // 6 个唯一顶点 + 回到起点
  for (const face of m.faces) assert.equal(face.vertexIndices.length, 3);
  near(meshArea(m), 3.0, 1e-5, 'L-shape area');
  // 边界线顶点 z 全为 1.5
  for (let i = 0; i < 6; i++) near(vertexAt(m, i)[2], 1.5, 1e-6);
});

test('106 form 63 with transform, 106 form 1 with IP=2 / 3, malformed IP', () => {
  const b = new IgesBuilder();
  const t = b.add(124, 0, [1, 0, 0, 10, 0, 1, 0, 20, 0, 0, 1, 30]);
  b.add(106, 63, [1, 5, 2, 0, 0, 3, 0, 3, 4, 0, 4, 0, 0], { transform: t.de, color: 2 });
  // form 2 使用 IP=1 属于不合法组合：按 IP 解析数据并告警
  b.add(106, 2, [1, 2, 0, 0, 0, 2, 0]);
  const model = newLoader().parse(b.assemble());
  const poly = model.meshes[0];
  assert.equal(poly.faces.length, 2); // 3×4 矩形 = 2 个三角形
  near(meshArea(poly), 12.0, 1e-4, 'transformed rectangle area');
  // 顶点范围在平移后的 (10..13, 20..24, 32)
  const bounds = meshBounds(poly);
  nearArray(bounds.min, [10, 20, 32], 1e-5, 'bounds min');
  nearArray(bounds.max, [13, 24, 32], 1e-5, 'bounds max');
  // 面材质继承 DE 颜色 2（红）
  assert.equal(poly.faces[0].material, 'IGES_RED');
  near(model.materials.IGES_RED.diffuse.x, 1, 1e-9);
  near(model.materials.IGES_RED.diffuse.y, 0, 1e-9);
  // 第二条 106 form 2 实际以 IP=1 写出（3+14 个主参数），应被解析为点集并产生告警
  const bad = model.meshes[1];
  assert.equal(bad.points.length, 2);
  nearPoint(vertexAt(bad, 1), [2, 0, 0], 1e-6);
  assert.ok(model.metadata.warnings.some((w) => /form 2 与 IP=1 不一致/.test(w)));
});

// ---------------------------------------------------------------------------
// 3. 124 嵌套变换（具体坐标）、110 直线、102 复合曲线、126 NURBS 曲线
// ---------------------------------------------------------------------------

test('124 nested transform chain applied to 110 line (row-vector transpose + translation)', () => {
  const b = new IgesBuilder();
  // T2: 绕 Z 逆时针 90°（列向量 R = [[0,-1,0],[1,0,0],[0,0,1]]）+ 平移 (5,0,0)
  const T2 = b.add(124, 0, [0, -1, 0, 5, 1, 0, 0, 0, 0, 0, 1, 0]);
  // T1: 平移 (10,20,30)，自身 DE 变换指向 T2
  const T1 = b.add(124, 0, [1, 0, 0, 10, 0, 1, 0, 20, 0, 0, 1, 30], { transform: T2.de });
  const line = b.add(110, 0, [1, 2, 3, 2, 2, 3], { transform: T1.de });
  const model = newLoader().parse(b.assemble());
  assert.equal(model.meshes.length, 1);
  const m = model.meshes[0];
  assert.equal(m.lines.length, 1);
  // p=(1,2,3): T1 → (11,22,33); T2 → (-17, 11, 33)
  // p=(2,2,3): T1 → (12,22,33); T2 → (-17, 12, 33)
  nearPoint(vertexAt(m, 0), [-17, 11, 33], 1e-5, 'nested p1');
  nearPoint(vertexAt(m, 1), [-17, 12, 33], 1e-5, 'nested p2');
  void line; void T1;
});

test('102 composite curve (110 line + 100 arc + 110 line) joins into one polyline', () => {
  const b = new IgesBuilder();
  const l1 = b.add(110, 0, [0, 0, 0, 1, 0, 0]);
  const arc = b.add(100, 0, [0, 1, 1, 1, 0, 2, 1]); // 圆心(1,1), 起点(1,0) → 终点(2,1)，逆时针 1/4 圆
  const l2 = b.add(110, 0, [2, 1, 0, 2, 2, 0]);
  const comp = b.add(102, 0, [3, l1.de, arc.de, l2.de]);
  void comp;
  const model = newLoader().parse(b.assemble());
  // 成员实体（110/100/110）被 102 消费，不单独成为根网格
  assert.equal(model.meshes.length, 1);
  const m = model.meshes[0];
  assert.equal(m.lines.length, 1);
  const idx = Array.from(m.lines[0]);
  assert.equal(idx.length, 2 + 18 + 1); // 2 + (18 段弧新增 18 点) + 1
  nearPoint(vertexAt(m, 0), [0, 0, 0], 1e-6);
  nearPoint(vertexAt(m, 1), [1, 0, 0], 1e-6);
  // 弧的采样顶点：索引 2..19 对应弧上 1..18 步；索引 10 对应弧中点（-45°，k=9）
  nearPoint(vertexAt(m, 10), [1 + Math.SQRT1_2, 1 - Math.SQRT1_2, 0], 1e-5, 'composite arc midpoint');
  nearPoint(vertexAt(m, idx.length - 1), [2, 2, 0], 1e-6, 'composite end');
  assert.equal(m.curves[0].type, 'CompositeCurve');
  assert.equal(m.curves[0].technique, 'IGES102');
});

test('126 rational quadratic NURBS quarter circle (D exponent, weights, exact sample values)', () => {
  const b = new IgesBuilder();
  const params = [
    2, 2, 1, 0, 0, 0, // K=2, M=2, PROP planar=1, closed=0, polynomial=0(?), periodic=0
    0, 0, 0, 1, 1, 1, // knots T(-2)..T(3)
    1, '7.071067811865476D-1', 1, // weights
    '1.0D+0', 0, 0, 1, 1, 0, 0, 1, 0, // control points
    0, 1, // V(0), V(1)
    0, 0, 1 // normal
  ];
  b.add(126, 0, params);
  const model = newLoader().parse(b.assemble());
  checkMeshContract(model, '126');
  assert.equal(model.meshes.length, 1);
  const m = model.meshes[0];
  assert.equal(m.lines.length, 1);
  const idx = Array.from(m.lines[0]);
  assert.equal(idx.length, 17); // 默认步数 = max(16, 4*3, 8*1) = 16 → 17 个采样点
  nearPoint(vertexAt(m, 0), [1, 0, 0], 1e-6, 'nurbs start');
  nearPoint(vertexAt(m, 8), [Math.SQRT1_2, Math.SQRT1_2, 0], 1e-6, 'nurbs mid');
  nearPoint(vertexAt(m, 16), [0, 1, 0], 1e-6, 'nurbs end');
  for (let i = 0; i <= 16; i++) {
    const p = vertexAt(m, i);
    near(Math.hypot(p[0], p[1]), 1, 1e-6, `nurbs radius @${i}`);
    near(p[2], 0, 1e-6);
  }
  assert.equal(m.curves.length, 1);
  assert.equal(m.curves[0].type, 'NurbsCurve');
  assert.equal(m.curves[0].degree, 2);
  assert.equal(m.curves[0].startParam, 0);
  assert.equal(m.curves[0].endParam, 1);
  const meta = model.metadata;
  assert.equal(meta.surfaceSampleCount, 0);
  assert.equal(meta.curveSampleCount, 1);
  assert.equal(meta.curveSamples[0].controlPoints, 3);
  assert.equal(meta.curveSamples[0].samples, 17);
});

// ---------------------------------------------------------------------------
// 4. 128 NURBS 曲面采样（双线性 + 有理二次）
// ---------------------------------------------------------------------------

test('128 bilinear NURBS surface: control-point ordering, grid, UV, normals, faces', () => {
  const b = new IgesBuilder();
  b.add(128, 0, bilinear128Params([0, 0, 0], [2, 0, 0], [0, 3, 0], [2, 3, 4]));
  const model = newLoader().parse(b.assemble());
  checkMeshContract(model, '128 bilinear');
  assert.equal(model.meshes.length, 1);
  const m = model.meshes[0];
  // stepsU = stepsV = 8 → 9×9 = 81 顶点，8×8×2 = 128 三角形
  assert.equal(m.vertices.length / 4, 81);
  assert.equal(m.faces.length, 128);
  assert.equal(m.textureCoordinates.length, 81 * 2);
  assert.equal(m.normals.length, 81 * 3);
  assert.deepEqual(Array.from(m.faces[0].vertexIndices), [0, 1, 10]);
  assert.deepEqual(Array.from(m.faces[1].vertexIndices), [0, 10, 9]);
  // 顶点顺序：v 外层、u 内层，index = iv * 9 + iu
  nearPoint(vertexAt(m, 0), [0, 0, 0], 1e-6, 'v00');
  nearPoint(vertexAt(m, 8), [2, 0, 0], 1e-6, 'v10');
  nearPoint(vertexAt(m, 72), [0, 3, 0], 1e-6, 'v01');
  nearPoint(vertexAt(m, 80), [2, 3, 4], 1e-6, 'v11');
  nearPoint(vertexAt(m, 40), [1, 1.5, 1], 1e-5, 'center (u=.5,v=.5)');
  // 顶点 44 对应 u=1, v=0.5：0.5*(2,0,0)+0.5*(2,3,4) = (2,1.5,2)
  nearPoint(vertexAt(m, 44), [2, 1.5, 2], 1e-5, 'u=1,v=.5');
  nearArray([m.textureCoordinates[40 * 2], m.textureCoordinates[40 * 2 + 1]], [0.5, 0.5], 1e-6, 'uv center');
  nearArray([m.textureCoordinates[80 * 2], m.textureCoordinates[80 * 2 + 1]], [1, 1], 1e-6, 'uv corner');
  for (let i = 0; i < 81; i++) {
    const nx = m.normals[i * 3], ny = m.normals[i * 3 + 1], nz = m.normals[i * 3 + 2];
    near(Math.hypot(nx, ny, nz), 1, 1e-5, `normal length @${i}`);
  }
  // 双线性扭曲面：所有面角均引用各自的 uv/法线索引
  for (const face of m.faces) {
    assert.equal(face.textureIndices.length, 3);
    assert.equal(face.normalIndices.length, 3);
    for (const idx of face.textureIndices) assert.ok(idx < 81);
    for (const idx of face.normalIndices) assert.ok(idx < 81);
  }
  const meta = model.metadata;
  assert.equal(meta.surfaceSampleCount, 1);
  assert.equal(meta.surfaceSamples[0].type, 128);
  assert.deepEqual(meta.surfaceSamples[0].grid, [8, 8]);
  assert.deepEqual(meta.surfaceSamples[0].controlPoints, [2, 2]);
  assert.equal(meta.surfaceSamples[0].trimmed, false);
});

test('128 rational quadratic surface with non-uniform weights at center', () => {
  const b = new IgesBuilder();
  const W = [1, 2, 1, 2, 8, 2, 1, 2, 1]; // u 下标变化最快：W(i,j)
  const control = [
    0, 0, 0, 1, 0, 0, 2, 0, 0, // j=0 (v=0)
    0, 1, 0, 1, 1, 2, 2, 1, 0, // j=1
    0, 2, 0, 1, 2, 0, 2, 2, 0  // j=2 (v=1)
  ];
  const params = [
    2, 2, 2, 2, 0, 0, 0, 0, 0,
    0, 0, 0, 1, 1, 1, // U knots
    0, 0, 0, 1, 1, 1, // V knots
    ...W,
    ...control,
    0, 1, 0, 1 // U0,U1,V0,V1
  ];
  b.add(128, 0, params);
  const model = newLoader().parse(b.assemble());
  const m = model.meshes[0];
  // 三次? 二次：K1=K2=2 → 9 个控制点、单跨度；步数仍为 max(8, 2*3, 4*1) = 8
  assert.equal(m.vertices.length / 4, 81);
  assert.equal(m.faces.length, 128);
  // 在 u=v=0.5 时，二次 Bernstein 基为 [0.25, 0.5, 0.25]；独立计算有理曲面值
  const B = [0.25, 0.5, 0.25];
  let sx = 0, sy = 0, sz = 0, sw = 0;
  for (let j = 0; j < 3; j++) for (let i = 0; i < 3; i++) {
    const idx = j * 3 + i;
    const w = W[idx] * B[i] * B[j];
    sx += w * control[idx * 3]; sy += w * control[idx * 3 + 1]; sz += w * control[idx * 3 + 2]; sw += w;
  }
  const expected = [sx / sw, sy / sw, sz / sw];
  // 中心顶点索引 = iv=4, iu=4 → 4*9+4 = 40
  nearPoint(vertexAt(m, 40), expected, 1e-5, 'rational center');
  // 顶点 40 的解析值应不同于无权重平均（验证权重确实生效）
  assert.ok(Math.abs(expected[2] - 0.4444) > 0.05);
  // 四个角仍为控制点角点
  nearPoint(vertexAt(m, 0), [0, 0, 0], 1e-6);
  nearPoint(vertexAt(m, 80), [2, 2, 0], 1e-6);
});

// ---------------------------------------------------------------------------
// 5. 144 Trimmed Parametric Surface（128 参数域裁剪 / 190 平面裁剪）
// ---------------------------------------------------------------------------

test('144 trimmed 128 surface using 142 + pcurve 126 (outer boundary only)', () => {
  const b = new IgesBuilder();
  const surf = b.add(128, 0, bilinear128Params([0, 0, 0], [2, 0, 0], [0, 4, 0], [2, 4, 0]));
  const pcurve = b.add(126, 0, polyline126Params2D([[0, 0], [1, 0], [1, 0.5], [0, 0.5]]));
  const outer142 = b.add(142, 0, [0, surf.de, pcurve.de, 0, 1]);
  const t = b.add(144, 0, [surf.de, 1, 0, outer142.de]);
  void t;
  const model = newLoader().parse(b.assemble());
  checkMeshContract(model, '144/128');
  // 128 曲面、pcurve、142 均被 144 消费，仅输出一个裁剪面网格
  assert.equal(model.meshes.length, 1);
  const m = model.meshes[0];
  assert.ok(m.faces.length > 0, '应生成面片');
  // 裁剪后平面矩形：x∈[0,2], y∈[0,2], z=0；面积 = 2 × 2 = 4
  const bounds = meshBounds(m);
  assert.ok(bounds.min[0] >= -1e-3 && bounds.min[0] <= 1e-6, `xmin=${bounds.min[0]}`);
  assert.ok(bounds.max[0] <= 2 + 1e-3 && bounds.max[0] >= 2 - 1e-3, `xmax=${bounds.max[0]}`);
  assert.ok(bounds.min[1] >= -1e-3 && bounds.min[1] <= 1e-6, `ymin=${bounds.min[1]}`);
  assert.ok(bounds.max[1] <= 2 + 0.02 && bounds.max[1] >= 2 - 1e-3, `ymax=${bounds.max[1]}`);
  near(bounds.min[2], 0, 1e-5);
  near(bounds.max[2], 0, 1e-5);
  const area = meshArea(m);
  near(area, 4.0, 0.08, 'trimmed area');
  // 裁剪限制记录
  assert.ok(model.metadata.limitationCount >= 1);
  assert.ok(model.metadata.limitations.some((s) => /裁剪/.test(s)), '应记录裁剪离散限制');
  // 采样摘要记录 trimmed=true
  const sample = model.metadata.surfaceSamples.find((s) => s.type === 128);
  assert.ok(sample && sample.trimmed === true);
  // 顶点 UV 在规范化 [0,1] 范围
  for (let i = 0; i < m.textureCoordinates.length; i++) {
    assert.ok(m.textureCoordinates[i] >= -1e-6 && m.textureCoordinates[i] <= 1 + 1e-6);
  }
});

test('144 trimmed 128 surface with an inner hole loop (area = outer - hole)', () => {
  const b = new IgesBuilder();
  const surf = b.add(128, 0, bilinear128Params([0, 0, 0], [2, 0, 0], [0, 4, 0], [2, 4, 0]));
  const outerPc = b.add(126, 0, polyline126Params2D([[0, 0], [1, 0], [1, 1], [0, 1]]));
  const holePc = b.add(126, 0, polyline126Params2D([[0.25, 0.25], [0.75, 0.25], [0.75, 0.75], [0.25, 0.75]]));
  const outer142 = b.add(142, 0, [0, surf.de, outerPc.de, 0, 1]);
  const hole142 = b.add(142, 0, [0, surf.de, holePc.de, 0, 1]);
  b.add(144, 0, [surf.de, 1, 1, outer142.de, hole142.de]);
  const model = newLoader().parse(b.assemble());
  assert.equal(model.meshes.length, 1);
  const m = model.meshes[0];
  // 模型域面积 = 8（2×4），孔洞占 uv 面积 0.5×0.5 = 0.25 → 去掉 2 → 余 6
  near(meshArea(m), 6.0, 0.15, 'area with hole');
  // 不应有三角形中心落在孔洞内部（u=x/2, v=y/4；留出网格离散裕量）
  for (const face of m.faces) {
    const a = vertexAt(m, face.vertexIndices[0]), b2 = vertexAt(m, face.vertexIndices[1]), c = vertexAt(m, face.vertexIndices[2]);
    const cx = (a[0] + b2[0] + c[0]) / 3, cy = (a[1] + b2[1] + c[1]) / 3;
    const u = cx / 2, v = cy / 4;
    const insideHole = u > 0.27 && u < 0.73 && v > 0.27 && v < 0.73;
    assert.equal(insideHole, false, `三角形中心 (${u.toFixed(3)}, ${v.toFixed(3)}) 不应位于孔洞内部`);
  }
  // 边界应抵达外边界
  const bounds = meshBounds(m);
  assert.ok(bounds.max[0] > 1.99 && bounds.max[1] > 3.97);
});

test('144 trimmed 128 surface without pcurve (3D boundary curve projected back to uv)', () => {
  const b = new IgesBuilder();
  const surf = b.add(128, 0, bilinear128Params([0, 0, 0], [2, 0, 0], [0, 4, 0], [2, 4, 0]));
  // 模型空间闭合轮廓（全参数域）(0,0)-(2,0)-(2,4)-(0,4)-(0,0)
  const boundary = b.add(106, 63, [1, 5, 0, 0, 0, 2, 0, 2, 4, 0, 4, 0, 0]);
  const outer142 = b.add(142, 0, [0, surf.de, 0, boundary.de, 2]);
  b.add(144, 0, [surf.de, 1, 0, outer142.de]);
  const model = newLoader().parse(b.assemble());
  assert.equal(model.meshes.length, 1);
  const m = model.meshes[0];
  // 完整参数域被裁剪 → 面积仍应为 2×4=8
  near(meshArea(m), 8.0, 0.1, 'full-domain trimmed area via inversion');
  const bounds = meshBounds(m);
  near(bounds.min[0], 0, 1e-4);
  near(bounds.max[0], 2, 1e-4);
  near(bounds.min[1], 0, 1e-4);
  near(bounds.max[1], 4, 1e-4);
});

test('144 trimmed 190 plane with 106 form 63 outer + hole (planar polygon triangulation, material, consumed refs)', () => {
  const b = new IgesBuilder();
  const loc = b.add(116, 0, [0, 0, 2]);
  const nrm = b.add(123, 0, [0, 0, 1]);
  const ref = b.add(123, 0, [1, 0, 0]);
  const plane = b.add(190, 1, [loc.de, nrm.de, ref.de]);
  const outer63 = b.add(106, 63, [1, 5, 2, 0, 0, 2, 0, 2, 2, 0, 2, 0, 0]);
  const hole63 = b.add(106, 63, [1, 5, 2, 0.5, 0.5, 1.5, 0.5, 1.5, 1.5, 0.5, 1.5, 0.5, 0.5]);
  const outer142 = b.add(142, 0, [0, plane.de, 0, outer63.de, 2]);
  const hole142 = b.add(142, 0, [0, plane.de, 0, hole63.de, 2]);
  b.add(144, 0, [plane.de, 1, 1, outer142.de, hole142.de], { color: 2 });
  const model = newLoader().parse(b.assemble());
  checkMeshContract(model, '144/190');
  // 190/116/123/106/142 全部被消费，仅 144 成为根网格
  assert.equal(model.meshes.length, 1);
  const m = model.meshes[0];
  assert.ok(m.faces.length >= 4);
  // 所有面为三角形、法线朝 +Z（外环逆时针）
  for (const face of m.faces) {
    assert.equal(face.vertexIndices.length, 3);
    const a = vertexAt(m, face.vertexIndices[0]), b2 = vertexAt(m, face.vertexIndices[1]), c = vertexAt(m, face.vertexIndices[2]);
    const nz = (b2[0] - a[0]) * (c[1] - a[1]) - (b2[1] - a[1]) * (c[0] - a[0]);
    assert.ok(nz > 0, '平面面片应按外环 CCW 绕序');
    near(a[2], 2, 1e-6); near(b2[2], 2, 1e-6); near(c[2], 2, 1e-6);
  }
  // 面积 = 2×2 − 1×1 = 3
  near(meshArea(m), 3.0, 1e-4, 'planar trimmed area');
  const bounds = meshBounds(m);
  nearArray(bounds.min, [0, 0, 2], 1e-6);
  nearArray(bounds.max, [2, 2, 2], 1e-6);
  // 三角形中心不落在孔洞内
  for (const face of m.faces) {
    const a = vertexAt(m, face.vertexIndices[0]), b2 = vertexAt(m, face.vertexIndices[1]), c = vertexAt(m, face.vertexIndices[2]);
    const cx = (a[0] + b2[0] + c[0]) / 3, cy = (a[1] + b2[1] + c[1]) / 3;
    assert.equal(cx > 0.52 && cx < 1.48 && cy > 0.52 && cy < 1.48, false, '面片中心不应位于孔洞内');
  }
  // 材质来自 144 的 DE 颜色 2
  assert.equal(m.faces[0].material, 'IGES_RED');
  near(model.materials.IGES_RED.diffuse.x, 1, 1e-9);
  near(model.materials.IGES_RED.diffuse.y, 0, 1e-9);
  near(model.materials.IGES_RED.diffuse.z, 0, 1e-9);
});

// ---------------------------------------------------------------------------
// 6. 143 Bounded Surface + 141 Boundary
// ---------------------------------------------------------------------------

test('143 bounded surface with 141 boundaries (outer + hole, SENSE=2 reversal)', () => {
  const b = new IgesBuilder();
  const loc = b.add(116, 0, [0, 0, 0]);
  const nrm = b.add(123, 0, [0, 0, 1]);
  const ref = b.add(123, 0, [1, 0, 0]);
  const plane = b.add(190, 1, [loc.de, nrm.de, ref.de]);

  // 外边界 141：4 条 110 曲线（第 4 条以反向书写 + SENSE=2 恢复方向）
  const o1 = b.add(110, 0, [0, 0, 0, 2, 0, 0]);
  const o2 = b.add(110, 0, [2, 0, 0, 2, 2, 0]);
  const o3 = b.add(110, 0, [2, 2, 0, 0, 2, 0]);
  const o4 = b.add(110, 0, [0, 0, 0, 0, 2, 0]); // 自然方向 (0,0)->(0,2)，SENSE=2 后为 (0,2)->(0,0)
  const outer141 = b.add(141, 0, [0, 0, plane.de, 4, o1.de, 1, 0, o2.de, 1, 0, o3.de, 1, 0, o4.de, 2, 0]);

  // 孔洞 141：0.5..1.5 的正方形
  const h1 = b.add(110, 0, [0.5, 0.5, 0, 1.5, 0.5, 0]);
  const h2 = b.add(110, 0, [1.5, 0.5, 0, 1.5, 1.5, 0]);
  const h3 = b.add(110, 0, [1.5, 1.5, 0, 0.5, 1.5, 0]);
  const h4 = b.add(110, 0, [0.5, 1.5, 0, 0.5, 0.5, 0]);
  const hole141 = b.add(141, 0, [0, 0, plane.de, 4, h1.de, 1, 0, h2.de, 1, 0, h3.de, 1, 0, h4.de, 1, 0]);

  b.add(143, 0, [0, plane.de, 2, outer141.de, hole141.de]);
  const model = newLoader().parse(b.assemble());
  checkMeshContract(model, '143');
  assert.equal(model.meshes.length, 1);
  const m = model.meshes[0];
  assert.ok(m.faces.length >= 4);
  near(meshArea(m), 3.0, 1e-4, '143 bounded area');
  const bounds = meshBounds(m);
  nearArray(bounds.min, [0, 0, 0], 1e-6);
  nearArray(bounds.max, [2, 2, 0], 1e-6);
  for (const face of m.faces) {
    assert.equal(face.vertexIndices.length, 3);
    const a = vertexAt(m, face.vertexIndices[0]), b2 = vertexAt(m, face.vertexIndices[1]), c = vertexAt(m, face.vertexIndices[2]);
    const cx = (a[0] + b2[0] + c[0]) / 3, cy = (a[1] + b2[1] + c[1]) / 3;
    assert.equal(cx > 0.52 && cx < 1.48 && cy > 0.52 && cy < 1.48, false, '143 面片中心不应在孔洞内');
  }
});

// ---------------------------------------------------------------------------
// 7. 186 Manifold Solid B-Rep（立方体 + 解析曲面回退线框）
// ---------------------------------------------------------------------------

/** 向 builder 添加一个单位立方体（[0,1]^3）的 186 MSBO，返回相关实体指针。 */
function addBrepCube(b) {
  const verts = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]];
  const edgesDef = [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4], [0, 4], [1, 5], [2, 6], [3, 7]];
  const edgeEntities = edgesDef.map(([a, c]) => b.add(110, 0, [...verts[a], ...verts[c]]));
  const vlist = b.add(502, 1, [8, ...verts.flat()]);
  const eParams = [12];
  for (let i = 0; i < 12; i++) {
    const [a, c] = edgesDef[i];
    // 504 每条边：曲线指针 | 起点顶点表 | 起点索引(1-based) | 终点顶点表 | 终点索引(1-based)
    eParams.push(edgeEntities[i].de, vlist.de, a + 1, vlist.de, c + 1);
  }
  const elist = b.add(504, 1, eParams);
  const edgeMap = new Map();
  for (let i = 0; i < 12; i++) edgeMap.set(`${edgesDef[i][0]}-${edgesDef[i][1]}`, i + 1);
  const edgeUse = (from, to) => {
    if (edgeMap.has(`${from}-${to}`)) return [0, elist.de, edgeMap.get(`${from}-${to}`), 1, 0];
    if (edgeMap.has(`${to}-${from}`)) return [0, elist.de, edgeMap.get(`${to}-${from}`), 0, 0];
    throw new Error(`cube fixture: no edge ${from}->${to}`);
  };
  const facesDef = [
    { cycle: [0, 3, 2, 1], normal: [0, 0, -1], loc: [0, 0, 0], ref: [1, 0, 0] },
    { cycle: [4, 5, 6, 7], normal: [0, 0, 1], loc: [0, 0, 1], ref: [1, 0, 0] },
    { cycle: [0, 1, 5, 4], normal: [0, -1, 0], loc: [0, 0, 0], ref: [1, 0, 0] },
    { cycle: [3, 7, 6, 2], normal: [0, 1, 0], loc: [0, 1, 0], ref: [1, 0, 0] },
    { cycle: [0, 4, 7, 3], normal: [-1, 0, 0], loc: [0, 0, 0], ref: [0, 1, 0] },
    { cycle: [1, 2, 6, 5], normal: [1, 0, 0], loc: [1, 0, 0], ref: [0, 1, 0] }
  ];
  const faceEntities = [];
  for (const f of facesDef) {
    const lp = b.add(116, 0, f.loc);
    const np = b.add(123, 0, f.normal);
    const rp = b.add(123, 0, f.ref);
    const plane = b.add(190, 1, [lp.de, np.de, rp.de]);
    const loopParams = [4];
    for (let i = 0; i < 4; i++) loopParams.push(...edgeUse(f.cycle[i], f.cycle[(i + 1) % 4]));
    const loop = b.add(508, 1, loopParams);
    const face = b.add(510, 1, [plane.de, 1, 1, loop.de]);
    faceEntities.push(face);
  }
  const shellParams = [6];
  for (const f of faceEntities) shellParams.push(f.de, 1);
  const shell = b.add(514, 1, shellParams);
  const solid = b.add(186, 0, [shell.de, 1, 0]);
  return { solid, shell, faceEntities, elist, vlist };
}

test('186 Manifold Solid B-Rep cube: 6 planar faces → 12 triangles, volume 1, bounds [0,1]^3', () => {
  const b = new IgesBuilder();
  const cube = addBrepCube(b);
  void cube;
  const model = newLoader().parse(b.assemble());
  checkMeshContract(model, '186 cube');
  assert.equal(model.meshes.length, 1);
  const m = model.meshes[0];
  assert.equal(m.faces.length, 12);
  assert.equal(m.lines.length, 0);
  for (const face of m.faces) {
    assert.equal(face.vertexIndices.length, 3);
    assert.ok(face.vertexIndices instanceof Uint32Array);
  }
  near(meshSignedVolume(m), 1.0, 1e-4, 'cube volume');
  near(meshArea(m), 6.0, 1e-4, 'cube area');
  const bounds = meshBounds(m);
  nearArray(bounds.min, [0, 0, 0], 1e-6);
  nearArray(bounds.max, [1, 1, 1], 1e-6);
  assert.deepEqual(model.metadata.brep, { solids: 1, shells: 1, faces: 6, triangulatedFaces: 6, wireframeFaces: 0 });
  assert.equal(model.metadata.limitationCount, 0);
});

test('186 B-rep unsupported face carrier (196 sphere with degenerate uv boundary) falls back to wireframe + limitation', () => {
  const b = new IgesBuilder();
  const verts = [[1, 0, 0], [0, 1, 0], [-1, 0, 0], [0, -1, 0]];
  const lines = [];
  for (let i = 0; i < 4; i++) lines.push(b.add(110, 0, [...verts[i], ...verts[(i + 1) % 4]]));
  const vlist = b.add(502, 1, [4, ...verts.flat()]);
  const ep = [4];
  for (let i = 0; i < 4; i++) ep.push(lines[i].de, vlist.de, i + 1, vlist.de, ((i + 1) % 4) + 1);
  const elist = b.add(504, 1, ep);
  const loopParams = [4];
  for (let i = 0; i < 4; i++) loopParams.push(0, elist.de, i + 1, 1, 0);
  const loop = b.add(508, 1, loopParams);
  const center = b.add(116, 0, [0, 0, 0]);
  const sphere = b.add(196, 0, [center.de, 1]);
  const face = b.add(510, 1, [sphere.de, 1, 1, loop.de]);
  const shell = b.add(514, 1, [1, face.de, 1]);
  b.add(186, 0, [shell.de, 1, 0]);
  const model = newLoader().parse(b.assemble());
  checkMeshContract(model, '186 fallback');
  assert.equal(model.meshes.length, 1);
  const m = model.meshes[0];
  assert.equal(m.faces.length, 0);
  assert.equal(m.lines.length, 1, '应保留闭合边界线框（4 条边组成 1 个环）');
  assert.equal(m.lines[0].length, 5); // 4 个唯一顶点 + 回到起点
  assert.equal(model.metadata.brep.wireframeFaces, 1);
  assert.equal(model.metadata.brep.triangulatedFaces, 0);
  assert.ok(model.metadata.limitations.some((s) => /线框|参数域退化|回退|不支持/.test(s)));
});

// ---------------------------------------------------------------------------
// 8. 308 Subfigure Definition / 408 Subfigure Instance（缩放、平移、124、嵌套）
// ---------------------------------------------------------------------------

test('308/408 instances: scale + translation + instance 124, no standalone member output', () => {
  const b = new IgesBuilder();
  const line = b.add(110, 0, [0, 0, 0, 1, 0, 0]);
  const def = b.add(308, 0, [1, holl('ARM'), 1, line.de], { status: '00020000' });
  const inst1 = b.add(408, 0, [def.de, 10, 0, 0, 1], { label: 'I1' });
  const t = b.add(124, 0, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 3]);
  const inst2 = b.add(408, 0, [def.de, 0, 5, 0, 2], { label: 'I2', transform: t.de });
  void inst1; void inst2;
  const model = newLoader().parse(b.assemble());
  checkMeshContract(model, '308/408');
  assert.equal(model.meshes.length, 2);
  // 408 #1：line*(scale 1)+T(10,0,0) → (10,0,0)-(11,0,0)
  const m1 = model.meshes[0];
  assert.equal(m1.name, 'ARM#5');
  assert.equal(m1.vertices.length / 4, 2);
  nearPoint(vertexAt(m1, 0), [10, 0, 0], 1e-6, 'inst1 p1');
  nearPoint(vertexAt(m1, 1), [11, 0, 0], 1e-6, 'inst1 p2');
  // 408 #2：line*2 + T(0,5,0) → (0,5,0)-(2,5,0)，再实例 124 平移 (0,0,3) → (0,5,3)-(2,5,3)
  const m2 = model.meshes[1];
  assert.equal(m2.name, 'ARM#9');
  assert.equal(m2.vertices.length / 4, 2);
  nearPoint(vertexAt(m2, 0), [0, 5, 3], 1e-6, 'inst2 p1');
  nearPoint(vertexAt(m2, 1), [2, 5, 3], 1e-6, 'inst2 p2');
  assert.equal(model.metadata.subfigures.instancesExpanded, 2);
  assert.equal(model.metadata.subfigures.unreferencedDefinitions, 0);
});

test('308/408 nested subfigure instances compose placements (parent * child)', () => {
  const b = new IgesBuilder();
  const line = b.add(110, 0, [0, 0, 0, 1, 0, 0]);
  const defA = b.add(308, 0, [1, holl('LEAF'), 1, line.de]);
  const t = b.add(124, 0, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 3]);
  const instA = b.add(408, 0, [defA.de, 0, 5, 0, 2], { transform: t.de });
  const defB = b.add(308, 0, [2, holl('NEST'), 1, instA.de]);
  b.add(408, 0, [defB.de, 100, 0, 0, 1]);
  const model = newLoader().parse(b.assemble());
  assert.equal(model.meshes.length, 1);
  const m = model.meshes[0];
  assert.equal(m.name, 'NEST#11');
  nearPoint(vertexAt(m, 0), [100, 5, 3], 1e-6, 'nested p1');
  nearPoint(vertexAt(m, 1), [102, 5, 3], 1e-6, 'nested p2');
});

test('308 definition without any 408 instance is not emitted and records a limitation', () => {
  const b = new IgesBuilder();
  const line = b.add(110, 0, [0, 0, 0, 1, 0, 0]);
  b.add(308, 0, [1, holl('UNUSED'), 1, line.de]);
  const model = newLoader().parse(b.assemble());
  assert.equal(model.meshes.length, 0);
  assert.equal(model.metadata.subfigures.unreferencedDefinitions, 1);
  assert.equal(model.metadata.limitationCount, 1);
  assert.ok(model.metadata.limitations.some((s) => /308/.test(s)));
  // 合法但无几何的文件不崩溃，metadata 仍完整
  assert.equal(model.format, 'iges');
  assert.equal(model.metadata.version, '5.3');
});

// ---------------------------------------------------------------------------
// 9. 314 颜色 / 406 名称属性 / 402 组关联 / 未知实体与不支持 form
// ---------------------------------------------------------------------------

test('314 color → material, 406 form 15 name property, 402 form 7 closed line group → metadata only (no face), unknown entities skipped', () => {
  const b = new IgesBuilder();
  const c314 = b.add(314, 0, [25, 50, 75, holl('steel, blue; slot')]);
  const prop = b.add(406, 15, [1, holl('NamedSquare')]);

  // 带 314 颜色（DE 颜色字段取负指针）、406 名称属性（尾部 NP=1 指针）、Hollerith 中带逗号/分号/空格
  b.add(106, 63, [1, 5, 0, 0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 0, 1, prop.de], { color: -c314.de });
  // 标准色 2（红）的正方形
  b.add(106, 63, [1, 5, 0, 3, 0, 4, 0, 4, 1, 3, 1, 3, 0], { color: 2, label: 'SQ2' });

  // 402 Form 7：4 条 110 直线组成单位正方形闭合轮廓（仅为逻辑分组，不生成面）
  const l1 = b.add(110, 0, [0, 0, 0, 1, 0, 0]);
  const l2 = b.add(110, 0, [1, 0, 0, 1, 1, 0]);
  const l3 = b.add(110, 0, [1, 1, 0, 0, 1, 0]);
  const l4 = b.add(110, 0, [0, 1, 0, 0, 0, 0]);
  const group = b.add(402, 7, [4, l1.de, l2.de, l3.de, l4.de]);

  // 未知实体（两次 9999）+ 已知类型但跳过 form 的 106/20 + 一条正常直线
  b.add(9999, 0, [1, 2, 3]);
  b.add(9999, 0, [4, 5, 6]);
  b.add(106, 20, [1, 2, 0, 0, 0, 1, 1]);
  b.add(110, 0, [5, 5, 0, 6, 5, 0]);

  const model = newLoader().parse(b.assemble());
  checkMeshContract(model, 'colors/402/unknown');
  const meta = model.metadata;

  // 314 → 材质（百分比换算为 0..1）
  const named = model.meshes.find((m) => m.name === 'NamedSquare');
  assert.ok(named, '106 网格名应来自 406 Form 15 属性');
  assert.equal(named.faces.length, 2);
  assert.equal(named.faces[0].material, 'steel, blue; slot');
  const mat = model.materials['steel, blue; slot'];
  assert.ok(mat);
  near(mat.diffuse.x, 0.25, 1e-6);
  near(mat.diffuse.y, 0.5, 1e-6);
  near(mat.diffuse.z, 0.75, 1e-6);
  near(meshArea(named), 1.0, 1e-5);

  // 标准色 2
  const sq2 = model.meshes.find((m) => m.name === 'SQ2');
  assert.ok(sq2);
  assert.equal(sq2.faces[0].material, 'IGES_RED');
  assert.ok(model.materials.IGES_RED);
  near(model.materials.IGES_RED.diffuse.x, 1, 1e-9);
  near(model.materials.IGES_RED.diffuse.y, 0, 1e-9);
  near(model.materials.IGES_RED.diffuse.z, 0, 1e-9);

  // 402 Form 7（Ordered Group）仅表达逻辑分组：只记录 associativity 元数据，不生成面网格
  assert.equal(meta.associativity.groupCount, 1);
  assert.equal(meta.associativity.faceCount, 0);
  assert.equal(meta.colors.definitions314, 1);
  assert.equal(model.meshes.find((m) => m.name === `IGES 402 #${group.de}`), undefined, '402 分组不应生成面网格');
  // 402 未消费 110 直线：4 条线各自仍为根网格
  const lineMeshes = model.meshes.filter((m) => m.lines.length === 1 && m.faces.length === 0 && m.points.length === 0);
  assert.equal(lineMeshes.length, 5); // 4 条组内线 + 最后一条独立线
  assert.equal(lineMeshes.reduce((sum, m) => sum + m.faces.length, 0), 0);

  // 未知实体与不支持 form 的汇总（有上限）
  assert.deepEqual(meta.unsupportedEntityTypes, [9999]);
  assert.equal(meta.unsupportedEntityCounts['9999'], 2);
  assert.equal(meta.unsupportedEntityTotal, 2);
  assert.equal(meta.unsupportedEntityTypesTruncated, false);
  assert.equal(meta.skippedFormCounts['106/20'], 1);
  assert.equal(meta.skippedFormTotal, 1);
  assert.ok(meta.warnings.some((w) => /不支持的实体/.test(w)));
  assert.ok(meta.warnings.some((w) => /不支持 form/.test(w)));
  // 405/未知不会产生几何网格；总网格数 = 2(106) + 4(线) + 1(独立线) = 7（无 402 面网格）
  assert.equal(model.meshes.length, 7);
  assert.equal(model.meshes.reduce((sum, m) => sum + m.faces.length, 0), 4); // 仅两个 106-63 各 2 三角形
  assert.equal(meta.entityCounts[9999], 2);
  assert.equal(meta.entityCounts[106], 3);
});

// ---------------------------------------------------------------------------
// 10. metadata 单位/版本（仅记录，不缩放坐标）
// ---------------------------------------------------------------------------

test('metadata units / version flags: no implicit coordinate scaling', () => {
  // inch + modelSpaceScale 0.125 + version 5.1 (flag 9)
  let b = new IgesBuilder({ unitFlag: 1, unitName: 'IN', modelScale: 0.125, versionFlag: 9 });
  b.add(110, 0, [1, 2, 3, 4, 5, 6]);
  let model = newLoader().parse(b.assemble());
  assert.equal(model.metadata.version, '5.1');
  assert.equal(model.metadata.versionFlag, 9);
  assert.equal(model.metadata.unit, 'inch');
  assert.equal(model.metadata.unitScaleToMm, 25.4);
  assert.equal(model.metadata.modelScale, undefined);
  assert.equal(model.metadata.modelSpaceScale, 0.125);
  assert.equal(model.metadata.upAxis, 'Z');
  nearPoint(vertexAt(model.meshes[0], 0), [1, 2, 3], 1e-6, 'unscaled p1');
  nearPoint(vertexAt(model.meshes[0], 1), [4, 5, 6], 1e-6, 'unscaled p2');

  // meter + version flag 8 → 5.0
  b = new IgesBuilder({ unitFlag: 6, unitName: 'M', versionFlag: 8 });
  b.add(110, 0, [0, 0, 0, 1, 0, 0]);
  model = newLoader().parse(b.assemble());
  assert.equal(model.metadata.version, '5.0');
  assert.equal(model.metadata.unit, 'meter');
  assert.equal(model.metadata.unitScaleToMm, 1000);
  assert.equal(model.metadata.unitName, 'M');

  // 默认单位 mm / 默认版本 5.3（flag 11）
  b = new IgesBuilder();
  b.add(110, 0, [0, 0, 0, 1, 0, 0]);
  model = newLoader().parse(b.assemble());
  assert.equal(model.metadata.version, '5.3');
  assert.equal(model.metadata.unit, 'millimeter');
  assert.equal(model.metadata.unitScaleToMm, 1);

  // 自定义单位（flag 3）：未知名称 → unit "custom"、unitScaleToMm null、告警
  b = new IgesBuilder({ unitFlag: 3, unitName: 'FURLONG' });
  b.add(110, 0, [0, 0, 0, 1, 0, 0]);
  model = newLoader().parse(b.assemble());
  assert.equal(model.metadata.unit, 'custom');
  assert.equal(model.metadata.unitScaleToMm, null);
  assert.ok(model.metadata.warnings.some((w) => /单位/.test(w)));

  // 自定义单位但名称可识别（CM）
  b = new IgesBuilder({ unitFlag: 3, unitName: 'CM' });
  b.add(110, 0, [0, 0, 0, 1, 0, 0]);
  model = newLoader().parse(b.assemble());
  assert.equal(model.metadata.unit, 'custom');
  assert.equal(model.metadata.unitScaleToMm, 10);

  // 版本标志越界：声明 99 → 截为 11（5.3），declaredVersionFlag 保留 99 并告警
  b = new IgesBuilder({ versionFlag: 99 });
  b.add(110, 0, [0, 0, 0, 1, 0, 0]);
  model = newLoader().parse(b.assemble());
  assert.equal(model.metadata.declaredVersionFlag, 99);
  assert.equal(model.metadata.versionFlag, 11);
  assert.equal(model.metadata.version, '5.3');
  assert.ok(model.metadata.warnings.some((w) => /版本标志/.test(w)));

  // 单位标志越界
  b = new IgesBuilder({ unitFlag: 77, unitName: 'X' });
  b.add(110, 0, [0, 0, 0, 1, 0, 0]);
  model = newLoader().parse(b.assemble());
  assert.equal(model.metadata.unit, 'unknown');
  assert.equal(model.metadata.unitScaleToMm, null);
  assert.ok(model.metadata.warnings.some((w) => /单位标志/.test(w)));
});

// ---------------------------------------------------------------------------
// 11. Hollerith 跨行、特殊字符、输入形式、换行/序号格式
// ---------------------------------------------------------------------------

const SAMPLE_IGES_100 = (() => {
  const b = new IgesBuilder({ fileName: 'weird, name; (v2).igs' });
  b.add(110, 0, [0, 0, 0, 1, 0, 0]);
  return b.assemble();
})();

test('Hollerith strings with delimiters across Global/PD cards, long names', () => {
  const longAuthor = 'Dr. A. Researcher, CAD Lab; IGES "Unit" - ' + 'x'.repeat(48); // > 72 字符 → 跨 Global 卡片
  const longColorName = 'steel, blue; slot #' + 'y'.repeat(80); // > 64 字符 → 跨 P 卡片
  const b = new IgesBuilder({
    author: longAuthor,
    fileName: 'weird, name; (v2).igs',
    organization: 'Org, with; delimiters and spaces'
  });
  const c314 = b.add(314, 0, [10, 20, 30, holl(longColorName)]);
  b.add(106, 63, [1, 5, 0, 0, 0, 1, 0, 1, 1, 0, 1, 0, 0], { color: -c314.de });
  const text = b.assemble();
  const model = newLoader().parse(text);
  assert.equal(model.metadata.author, longAuthor);
  assert.equal(model.metadata.fileName, 'weird, name; (v2).igs');
  assert.equal(model.metadata.organization, 'Org, with; delimiters and spaces');
  assert.equal(model.name, 'weird, name; (v2)');
  const mesh = model.meshes[0];
  assert.equal(mesh.faces[0].material, longColorName);
  assert.ok(model.materials[longColorName]);
  near(model.materials[longColorName].diffuse.x, 0.1, 1e-6);
  near(model.materials[longColorName].diffuse.y, 0.2, 1e-6);
  near(model.materials[longColorName].diffuse.z, 0.3, 1e-6);
});

test('input types (string / Uint8Array / ArrayBuffer / DataView slice), BOM, CRLF/LF/no-newline, space-padded sequence', () => {
  const reference = newLoader().parse(SAMPLE_IGES_100);
  const enc = new TextEncoder();
  const bytes = enc.encode(SAMPLE_IGES_100);

  const variants = [];
  variants.push(['string', SAMPLE_IGES_100]);
  variants.push(['Uint8Array', bytes]);
  variants.push(['ArrayBuffer', bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)]);
  const withOffset = new Uint8Array(bytes.length + 16);
  withOffset.set(bytes, 7);
  variants.push(['DataView', new DataView(withOffset.buffer, 7, bytes.length)]);
  variants.push(['Uint8Array subarray', withOffset.subarray(7, 7 + bytes.length)]);
  variants.push(['BOM string', '\uFEFF' + SAMPLE_IGES_100]);
  const bomBytes = new Uint8Array(bytes.length + 3);
  bomBytes.set([0xef, 0xbb, 0xbf], 0);
  bomBytes.set(bytes, 3);
  variants.push(['BOM bytes', bomBytes]);

  // 换行与序号格式变体
  const b = new IgesBuilder({ fileName: 'weird, name; (v2).igs' });
  b.add(110, 0, [0, 0, 0, 1, 0, 0]);
  variants.push(['LF', b.assemble({ eol: '\n' })]);
  variants.push(['CRLF no trailing eol', b.assemble({ eol: '\r\n', trailingEol: false })]);
  variants.push(['no newlines at all', b.assemble({ eol: '' })]);
  const spaceB = new IgesBuilder({ fileName: 'weird, name; (v2).igs', spaceSeq: true });
  spaceB.add(110, 0, [0, 0, 0, 1, 0, 0]);
  variants.push(['space-filled sequences', spaceB.assemble({ eol: '\n' })]);
  variants.push(['trailing blank lines', SAMPLE_IGES_100 + '\r\n\r\n   \r\n']);
  variants.push(['trailing spaces trimmed at line ends', SAMPLE_IGES_100.split('\r\n').map((l) => l.replace(/[ \t]+$/, '')).join('\r\n')]);

  for (const [label, input] of variants) {
    const model = newLoader().parse(input);
    assert.equal(model.format, reference.format, label);
    assert.equal(model.name, reference.name, label);
    assert.equal(model.metadata.version, reference.metadata.version, label);
    assert.equal(model.metadata.unit, reference.metadata.unit, label);
    assert.equal(model.meshes.length, reference.meshes.length, label);
    assert.deepEqual(Array.from(model.meshes[0].vertices), Array.from(reference.meshes[0].vertices), label);
    assert.deepEqual(model.meshes[0].lines, reference.meshes[0].lines, label);
  }
});

// ---------------------------------------------------------------------------
// 12. load()：fetch / resourceLoader / baseUrl / name / signal
// ---------------------------------------------------------------------------

test('load(): fetch, custom resourceLoader, baseUrl, name, signal and error propagation', async () => {
  const loader = newLoader();
  const text = SAMPLE_IGES_100;
  const calls = [];
  const controller = new AbortController();
  const fetchMock = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true, status: 200, statusText: 'OK',
      text: async () => text,
      arrayBuffer: async () => new TextEncoder().encode(text).buffer
    };
  };
  const model1 = await loader.load('https://example.test/models/part.igs', { fetch: fetchMock, name: 'CustomName', signal: controller.signal });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://example.test/models/part.igs');
  assert.equal(calls[0].init.signal, controller.signal);
  assert.equal(model1.name, 'CustomName');
  assert.equal(model1.format, 'iges');
  assert.equal(model1.meshes.length, 1);

  // 未指定 name → 取 URL 主文件名
  const model2 = await loader.load('https://example.test/models/part.igs', { fetch: fetchMock });
  assert.equal(model2.name, 'part.igs');
  assert.equal(calls[1].url, 'https://example.test/models/part.igs');

  // baseUrl + 相对 URL
  const model3 = await loader.load('part.igs', { fetch: fetchMock, baseUrl: 'https://example.test/models/' });
  assert.equal(calls[2].url, 'https://example.test/models/part.igs');
  assert.equal(model3.name, 'part.igs');

  // resourceLoader
  const rlCalls = [];
  const rl = (uri, ctx) => { rlCalls.push({ uri, ctx }); return text; };
  const model4 = await loader.load('virtual://model.igs', { resourceLoader: rl, format: 'iges' });
  assert.equal(rlCalls.length, 1);
  assert.equal(rlCalls[0].uri, 'virtual://model.igs');
  assert.equal(rlCalls[0].ctx.format, 'iges');
  assert.equal(model4.name, 'model.igs');
  assert.equal(model4.meshes.length, 1);

  // HTTP 错误传播
  const failFetch = async () => ({ ok: false, status: 500, statusText: 'Server Error', text: async () => '', arrayBuffer: async () => new ArrayBuffer(0) });
  await assert.rejects(() => loader.load('https://example.test/bad.igs', { fetch: failFetch }), /加载外部资源失败.*500/);

  // AbortError 传播
  const abortFetch = async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; };
  await assert.rejects(() => loader.load('https://example.test/abort.igs', { fetch: abortFetch }), (e) => e.name === 'AbortError');
});

// ---------------------------------------------------------------------------
// 13. 损坏输入与错误上下文
// ---------------------------------------------------------------------------

/** 修改文本的某一行（按“第 n 个出现的行”匹配）。 */
function mutateLines(text, predicate, mutator) {
  const lines = text.split(/\r\n|\n|\r/).filter((l, i, arr) => !(i === arr.length - 1 && l === ''));
  let hit = false;
  for (let i = 0; i < lines.length; i++) {
    if (predicate(lines[i], i)) {
      lines[i] = mutator(lines[i], i);
      hit = true;
      break;
    }
  }
  assert.ok(hit, 'mutateLines: 未找到匹配行');
  return lines.join('\r\n');
}

const pad80 = (line) => line.padEnd(80, ' ');

test('corrupt inputs: framing, sequence, section order, Terminate, pointers, bad values, Hollerith, cycles', () => {
  const baseBuilder = () => {
    const b = new IgesBuilder();
    b.add(110, 0, [0, 0, 0, 1, 0, 0]);
    return b.assemble();
  };
  const base = baseBuilder();
  const linesOf = (t) => t.split('\r\n');

  // a) 缺少 Terminate
  {
    const lines = linesOf(base).filter((l, i, arr) => !(i === arr.length - 1 && l === ''));
    assert.ok(lines[lines.length - 1][72] === 'T');
    lines.pop();
    const t = lines.join('\r\n');
    expectThrow(() => newLoader().parse(t), /Terminate|缺少/, 'missing T');
  }
  // b) 分节错位：把首个 D 行移到 G 节之前 → 在 S 之后出现 D，跳过 G
  {
    const lines = linesOf(base);
    const dIdx = lines.findIndex((l) => l[72] === 'D');
    const [dLine] = lines.splice(dIdx, 1);
    const gIdx = lines.findIndex((l) => l[72] === 'G');
    lines.splice(gIdx, 0, dLine);
    expectThrow(() => newLoader().parse(lines.join('\r\n')), /Global|顺序|缺/, 'section order');
  }
  // c) D 节序号错位
  {
    const t = mutateLines(base, (l) => l[72] === 'D', (l) => l.slice(0, 73) + '0000009');
    expectThrow(() => newLoader().parse(t), /序号错位|序号/, 'bad D seq');
  }
  // d) 空行插入（Terminate 之前）
  {
    const lines = linesOf(base);
    lines.splice(3, 0, '');
    expectThrow(() => newLoader().parse(lines.join('\r\n')), /空行/, 'blank line before T');
  }
  // e) 非法节标记
  {
    const t = mutateLines(base, (l) => l[72] === 'G', (l) => l.slice(0, 72) + 'X' + l.slice(73));
    expectThrow(() => newLoader().parse(t), /节标记非法/, 'bad section marker');
  }
  // f) DE 参数指针越界（P 行号 999 不存在）
  {
    const t = mutateLines(base, (l) => l[72] === 'D', (l) => l.slice(0, 8) + '     999' + l.slice(16));
    expectThrow(() => newLoader().parse(t), /DE #1.*P#999|参数数据指针 #999|越界|不存在/, 'param pointer out of range');
  }
  // g) 两实体间参数指针串位：第二个 DE 的参数起始指向第一个实体的 P 行
  {
    const b = new IgesBuilder();
    b.add(110, 0, [0, 0, 0, 1, 0, 0]);
    b.add(110, 0, [2, 0, 0, 3, 0, 0]);
    let seenD = 0;
    const t = mutateLines(b.assemble(), (l) => { if (l[72] === 'D') { seenD++; return seenD === 3; } return false; }, (l) => l.slice(0, 8) + '       1' + l.slice(16));
    expectThrow(() => newLoader().parse(t), /不符|参数起始|反向指针/, 'param pointer belongs to other DE');
  }
  // h) P 行反向指针指向不存在的 DE
  {
    const t = mutateLines(base, (l) => l[72] === 'P', (l) => l.slice(0, 65) + '    999' + l.slice(72));
    expectThrow(() => newLoader().parse(t), /DE 指针 #999 指向不存在的 Directory Entry/, 'P back-pointer unknown DE');
  }
  // i) P 行反向指针非数字
  {
    const t = mutateLines(base, (l) => l[72] === 'P', (l) => l.slice(0, 65) + 'ABCDEFG' + l.slice(72));
    expectThrow(() => newLoader().parse(t), /DE 指针非法/, 'P back-pointer not numeric');
  }
  // j) DE 两行实体类型不一致（修改偶数 D 行的重复实体类型字段）
  {
    let seen = 0;
    const t = mutateLines(base, (l) => { if (l[72] === 'D') { seen++; return seen === 2; } return false; }, (l) => '     999' + l.slice(8));
    expectThrow(() => newLoader().parse(t), /两行实体类型不一致/, 'repeated DE type mismatch');
  }
  // k) P 记录缺少结束分号
  {
    const t = mutateLines(base, (l) => l[72] === 'P', (l) => l.replace(';', ','));
    expectThrow(() => newLoader().parse(t), /缺少结束符|截断/, 'missing PD terminator');
  }
  // l) Terminate 计数不一致（删除 P 行）
  {
    const lines = linesOf(base);
    const pIdx = lines.findIndex((l) => l[72] === 'P');
    lines.splice(pIdx, 1);
    expectThrow(() => newLoader().parse(lines.join('\r\n')), /Terminate 节计数不一致|截断/, 'truncated P section');
  }
  // m) 非法数值
  {
    const b = new IgesBuilder();
    b.add(110, 0, [0, 0, 0, '1.2.3', 0, 0]);
    expectThrow(() => newLoader().parse(b.assemble()), /DE #1.*非法数值参数/, 'bad numeric token');
  }
  // n) 非法 Hollerith 长度（截断）
  {
    const b = new IgesBuilder();
    b.add(314, 0, [10, 20, 30, '99Habc']);
    expectThrow(() => newLoader().parse(b.assemble()), /Hollerith 字符串截断/, 'bad Hollerith length');
  }
  // o) 实体参数不足（110 缺少第 6 个参数）
  {
    const b = new IgesBuilder();
    b.add(110, 0, [0, 0, 0, 1, 0]);
    expectThrow(() => newLoader().parse(b.assemble()), /DE #1.*缺少第 6 个参数/, '110 missing param');
  }
  // p) 106 声明 N 超出实际数据
  {
    const b = new IgesBuilder();
    b.add(106, 11, [1, 5, 0, 0, 0, 1, 1]);
    expectThrow(() => newLoader().parse(b.assemble()), /DE #1.*106.*参数不足/, '106 params short');
  }
  // q) 106 非法 IP
  {
    const b = new IgesBuilder();
    b.add(106, 11, [9, 2, 0, 0, 0, 1, 1]);
    expectThrow(() => newLoader().parse(b.assemble()), /IP=9 非法|IP\.*非法/, '106 bad IP');
  }
  // r) 126 K < M
  {
    const b = new IgesBuilder();
    b.add(126, 0, [1, 2, 1, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    expectThrow(() => newLoader().parse(b.assemble()), /K=1, M=2 非法/, '126 K<M');
  }
  // s) 128 负次数/负 K
  {
    const b = new IgesBuilder();
    b.add(128, 0, [-1, 1, 1, 1, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 1, 1, 1, 1, 1, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 1]);
    expectThrow(() => newLoader().parse(b.assemble()), /K1=-1|非法/, '128 negative K1');
  }
  // t) 144 参数不足（N2=2 但缺少 PTI 参数）
  {
    const b = new IgesBuilder();
    b.add(144, 0, [3, 1, 2, 0]);
    expectThrow(() => newLoader().parse(b.assemble()), /144 参数不足/, '144 params short');
  }
  // u) 变换指针循环引用
  {
    const b = new IgesBuilder();
    const t1 = b.add(124, 0, [1, 0, 0, 10, 0, 1, 0, 20, 0, 0, 1, 30]);
    const t2 = b.add(124, 0, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 5], { transform: t1.de });
    b.add(110, 0, [0, 0, 0, 1, 0, 0], { transform: t1.de });
    let seen = 0;
    const t = mutateLines(b.assemble(), (l) => { if (l[72] === 'D') { seen++; return seen === 1; } return false; }, (l) => l.slice(0, 48) + String(t2.de).padStart(8, ' ') + l.slice(56));
    expectThrow(() => newLoader().parse(t), /循环引用|变换矩阵/, 'transform cycle');
  }
  // v) 变换指针指向非 124 实体
  {
    const b = new IgesBuilder();
    const arc = b.add(100, 0, [0, 0, 0, 1, 0, 0, 1]);
    b.add(110, 0, [0, 0, 0, 1, 0, 0], { transform: arc.de });
    expectThrow(() => newLoader().parse(b.assemble()), /期望 124|变换/, 'transform target not 124');
  }
  // w) 144 引用的 PTS 不存在
  {
    const b = new IgesBuilder();
    b.add(144, 0, [999, 0, 0, 0]);
    expectThrow(() => newLoader().parse(b.assemble()), /DE #999 不存在|不存在/, '144 dangling PTS');
  }
});

// ---------------------------------------------------------------------------
// 14. 性能与规模冒烟
// ---------------------------------------------------------------------------

test('performance smoke: 500 lines + 3000-point polyline + bicubic NURBS surface', () => {
  const b = new IgesBuilder({ fileName: 'perf.igs' });
  for (let i = 0; i < 500; i++) {
    b.add(110, 0, [i, 0, 0, i, 1, 0]);
  }
  const polyParams = [1, 3000, 0];
  for (let i = 0; i < 3000; i++) polyParams.push(i * 0.01, Math.sin(i * 0.01));
  b.add(106, 11, polyParams);
  // bicubic NURBS 曲面（4×4 控制点，单跨度）
  const ctrl = [];
  for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) ctrl.push(i / 3, j / 3, Math.sin(i + j * 2) * 0.2);
  b.add(128, 0, [
    3, 3, 3, 3, 0, 0, 1, 0, 0,
    0, 0, 0, 0, 1, 1, 1, 1,
    0, 0, 0, 0, 1, 1, 1, 1,
    ...new Array(16).fill(1),
    ...ctrl,
    0, 1, 0, 1
  ]);
  const text = b.assemble();
  const t0 = performance.now();
  const model = newLoader().parse(text);
  const elapsed = performance.now() - t0;
  checkMeshContract(model, 'perf');
  assert.ok(elapsed < 3000, `解析耗时 ${elapsed.toFixed(1)}ms 超过 3000ms 冒烟阈值`);
  assert.equal(model.meshes.length, 502);
  assert.equal(model.metadata.entityCounts[110], 500);
  let lineCount = 0, faceCount = 0, vertexCount = 0;
  for (const m of model.meshes) {
    lineCount += m.lines.length;
    faceCount += m.faces.length;
    vertexCount += m.vertices.length / 4;
  }
  assert.equal(lineCount, 501); // 500 条 110 + 3000 点折线 + NURBS 曲面 mesh 无 lines
  assert.equal(faceCount, 128); // 8×8×2（与双线性双二次相同的步数公式：max(8, 2*4, 4*1)=8）
  assert.equal(vertexCount, 500 * 2 + 3000 + 81);
  assert.equal(model.metadata.surfaceSampleCount, 1);
  assert.equal(model.metadata.warningCount, 0);
});

// ---------------------------------------------------------------------------
// 15. 自定义 Global 分隔符与空字段（,,）
// ---------------------------------------------------------------------------

test('custom Global delimiters (| and !) and empty parameter fields', () => {
  const b = new IgesBuilder({ paramDelim: '|', recordDelim: '!', fileName: 'custom.igs' });
  // 110：空实数/整数字段按规范默认 0
  b.add(110, 0, ['', '', '', 1, '', '']);
  b.add(106, 11, [1, 3, 2.5, 0, 0, 3, 0, 3, 4]);
  const text = b.assemble();
  const model = newLoader().parse(text);
  assert.equal(model.metadata.delimiters.parameter, '|');
  assert.equal(model.metadata.delimiters.record, '!');
  assert.equal(model.name, 'custom');
  assert.equal(model.meshes.length, 2);
  const line = model.meshes[0];
  nearPoint(vertexAt(line, 0), [0, 0, 0], 1e-6, 'empty fields p1');
  nearPoint(vertexAt(line, 1), [1, 0, 0], 1e-6, 'empty fields p2');
  const pl = model.meshes[1];
  assert.equal(pl.lines.length, 1);
  assert.equal(pl.lines[0].length, 3);
  nearPoint(vertexAt(pl, 2), [3, 4, 2.5], 1e-6, 'custom delimiter polyline end');
  assert.equal(model.metadata.warningCount, 0);
});

// ---------------------------------------------------------------------------
// 16. 其余覆盖：旧式 102、独立解析曲面、空文件、B-rep 128 面
// ---------------------------------------------------------------------------

test('102 legacy (K,P) member-pair layout compatibility', () => {
  const b = new IgesBuilder();
  const l1 = b.add(110, 0, [0, 0, 0, 1, 0, 0]);
  const l2 = b.add(110, 0, [1, 0, 0, 1, 1, 0]);
  b.add(102, 0, [2, 110, l1.de, 110, l2.de]);
  const model = newLoader().parse(b.assemble());
  assert.equal(model.meshes.length, 1);
  const m = model.meshes[0];
  assert.equal(m.lines.length, 1);
  assert.equal(m.lines[0].length, 3);
  nearPoint(vertexAt(m, 2), [1, 1, 0], 1e-6);
  assert.ok(model.metadata.warnings.some((w) => /旧式/.test(w)));
});

test('standalone analytic surfaces: 196 sphere and 198 torus sampled; unbounded 192 records limitation; valid empty file', () => {
  const b = new IgesBuilder();
  const c1 = b.add(116, 0, [0, 0, 0]);
  const ax1 = b.add(123, 0, [0, 0, 1]);
  const rf1 = b.add(123, 0, [1, 0, 0]);
  b.add(196, 1, [c1.de, 2, ax1.de, rf1.de]);
  const c2 = b.add(116, 0, [5, 0, 0]);
  const ax2 = b.add(123, 0, [0, 0, 1]);
  const rf2 = b.add(123, 0, [1, 0, 0]);
  b.add(198, 1, [c2.de, ax2.de, 3, 1, rf2.de]);
  const c3 = b.add(116, 0, [0, 5, 0]);
  const ax3 = b.add(123, 0, [0, 0, 1]);
  b.add(192, 0, [c3.de, ax3.de, 1]); // 无界圆柱：仅记录 limitation，不生成面片
  const model = newLoader().parse(b.assemble());
  checkMeshContract(model, 'analytics');
  // 独立的 116/123 被解析曲面消费；192 不生成网格 → 2 个网格（球 + 环面）
  assert.equal(model.meshes.length, 2);
  const sphere = model.meshes[0];
  assert.equal(sphere.vertices.length / 4, 25 * 13);
  assert.equal(sphere.faces.length, 24 * 12 * 2);
  for (let i = 0; i < sphere.vertices.length / 4; i++) {
    const p = vertexAt(sphere, i);
    near(Math.hypot(p[0], p[1], p[2]), 2, 1e-4, `sphere radius @${i}`);
  }
  const sb = meshBounds(sphere);
  nearArray(sb.min, [-2, -2, -2], 1e-4, 'sphere min');
  nearArray(sb.max, [2, 2, 2], 1e-4, 'sphere max');
  const torus = model.meshes[1];
  assert.equal(torus.vertices.length / 4, 25 * 17);
  assert.equal(torus.faces.length, 24 * 16 * 2);
  for (let i = 0; i < torus.vertices.length / 4; i++) {
    const p = vertexAt(torus, i);
    const rho = Math.hypot(p[0] - 5, p[1]);
    assert.ok(rho >= 2 - 1e-4 && rho <= 4 + 1e-4, `torus rho=${rho}`);
    assert.ok(p[2] >= -1 - 1e-4 && p[2] <= 1 + 1e-4);
  }
  const tb = meshBounds(torus);
  nearArray(tb.min, [1, -4, -1], 1e-4, 'torus min');
  nearArray(tb.max, [9, 4, 1], 1e-4, 'torus max');
  assert.equal(model.metadata.surfaceSampleCount, 2);
  assert.ok(model.metadata.limitations.some((l) => /解析曲面类型 192/.test(l)));

  // 合法空文件（无实体，S/G/T）
  const emptyModel = newLoader().parse(new IgesBuilder().assemble());
  assert.equal(emptyModel.format, 'iges');
  assert.equal(emptyModel.meshes.length, 0);
  assert.equal(emptyModel.metadata.counts.directoryEntries, 0);
  assert.equal(emptyModel.metadata.version, '5.3');
  assert.deepEqual(emptyModel.materials, {});
});

test('186 B-rep face on 128 bilinear NURBS with 3D boundary inversion (no pcurves)', () => {
  const b = new IgesBuilder();
  const surf = b.add(128, 0, bilinear128Params([0, 0, 0], [2, 0, 0], [0, 4, 0], [2, 4, 0]));
  const verts = [[0, 0, 0], [2, 0, 0], [2, 4, 0], [0, 4, 0]];
  const lines = [];
  for (let i = 0; i < 4; i++) lines.push(b.add(110, 0, [...verts[i], ...verts[(i + 1) % 4]]));
  const vlist = b.add(502, 1, [4, ...verts.flat()]);
  const ep = [4];
  for (let i = 0; i < 4; i++) ep.push(lines[i].de, vlist.de, i + 1, vlist.de, ((i + 1) % 4) + 1);
  const elist = b.add(504, 1, ep);
  const loopParams = [4];
  for (let i = 0; i < 4; i++) loopParams.push(0, elist.de, i + 1, 1, 0);
  const loop = b.add(508, 1, loopParams);
  const face = b.add(510, 1, [surf.de, 1, 1, loop.de]);
  const shell = b.add(514, 1, [1, face.de, 1]);
  b.add(186, 0, [shell.de, 1, 0]);
  const model = newLoader().parse(b.assemble());
  checkMeshContract(model, '186/128');
  assert.equal(model.meshes.length, 1);
  const m = model.meshes[0];
  assert.ok(m.faces.length > 0);
  near(meshArea(m), 8.0, 0.15, 'B-rep 128 face area');
  const bounds = meshBounds(m);
  nearArray(bounds.min, [0, 0, 0], 1e-3);
  nearArray(bounds.max, [2, 4, 0], 1e-3);
  assert.equal(model.metadata.brep.triangulatedFaces, 1);
  assert.equal(model.metadata.brep.wireframeFaces, 0);
  assert.ok(model.metadata.surfaceSamples.some((s) => s.type === 128 && s.trimmed === true));
});

// ---------------------------------------------------------------------------
// 17. 公开真实样例冒烟（CC0-1.0：tangency-labs/models PR #1）
// ---------------------------------------------------------------------------

test('real CC0 sample: nested 308/408 + 186 planar B-Rep assembly matches author check values', () => {
  const bytes = readFileSync(new URL('../test-assets/formats/iges/instanced-assembly-subfigures.igs', import.meta.url));
  const model = newLoader().parse(bytes);
  checkMeshContract(model, 'real-sample');
  assert.equal(model.metadata.version, '5.3');
  assert.equal(model.metadata.unit, 'millimeter');
  assert.equal(model.metadata.unitScaleToMm, 1);
  assert.equal(model.metadata.unsupportedEntityTotal, 0);
  assert.equal(model.metadata.skippedFormTotal, 0);
  assert.equal(model.metadata.brep.solids, 23);
  assert.equal(model.metadata.brep.faces, 166);
  assert.equal(model.metadata.brep.triangulatedFaces, 166);
  assert.equal(model.metadata.brep.wireframeFaces, 0);
  assert.equal(model.metadata.subfigures.definitions, 7);
  assert.equal(model.metadata.subfigures.unreferencedDefinitions, 0);
  assert.equal(model.metadata.warningCount, 0);
  assert.equal(model.metadata.limitationCount, 0);
  assert.equal(model.meshes.length, 8); // 顶层 408 实例各一个网格（嵌套成员烘焙其中）

  let volume = 0;
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  let faceCount = 0;
  for (const mesh of model.meshes) {
    volume += meshSignedVolume(mesh);
    faceCount += mesh.faces.length;
    for (let i = 0; i < mesh.vertices.length; i += 4) {
      for (let k = 0; k < 3; k++) {
        if (mesh.vertices[i + k] < min[k]) min[k] = mesh.vertices[i + k];
        if (mesh.vertices[i + k] > max[k]) max[k] = mesh.vertices[i + k];
      }
    }
  }
  // 作者核对值：总体积 396,937.070 mm³（Float32 顶点下有 ~0.003 的舍入差）
  near(volume, 396937.070, 0.05, 'assembly total volume');
  nearArray(min, [-100, -70, -8], 1e-3, 'assembly bbox min');
  nearArray(max, [100, 70, 145.095], 0.002, 'assembly bbox max');
  assert.ok(faceCount >= 166); // 166 个 B-Rep 面（部分为多边形，细分后三角形/面数 ≥ 166）
});

// ---------------------------------------------------------------------------
// 18. 补充：190 平面 pcurve-only 裁剪；186 + 192 圆柱面参数反求裁剪
// ---------------------------------------------------------------------------

test('144 trimmed 190 plane using pcurve-only 142 boundary (BPTR, no CPTR)', () => {
  const b = new IgesBuilder();
  const loc = b.add(116, 0, [0, 0, 0]);
  const nrm = b.add(123, 0, [0, 0, 1]);
  const ref = b.add(123, 0, [1, 0, 0]);
  const plane = b.add(190, 1, [loc.de, nrm.de, ref.de]);
  const pc = b.add(126, 0, polyline126Params2D([[0, 0], [2, 0], [2, 2], [0, 2]]));
  const outer142 = b.add(142, 0, [0, plane.de, pc.de, 0, 1]);
  b.add(144, 0, [plane.de, 1, 0, outer142.de]);
  const model = newLoader().parse(b.assemble());
  checkMeshContract(model, '144/190 pcurve');
  assert.equal(model.meshes.length, 1);
  const m = model.meshes[0];
  assert.equal(m.faces.length, 2);
  near(meshArea(m), 4.0, 1e-5, 'plane pcurve-only area');
  const bounds = meshBounds(m);
  nearArray(bounds.min, [0, 0, 0], 1e-5);
  nearArray(bounds.max, [2, 2, 0], 1e-5);
});

test('186 B-rep face on 192 cylinder: 3D boundary inversion → parameter trim grid', () => {
  const b = new IgesBuilder();
  const origin = b.add(116, 0, [0, 0, 0]);
  const axis = b.add(123, 0, [0, 0, 1]);
  const cyl = b.add(192, 0, [origin.de, axis.de, 2]);
  // 圆柱半径 2，u∈[0, π/2]，v∈[0, 2] 的 1/4 圆柱面
  const v0 = [[2, 0, 0], [0, 2, 0], [0, 2, 2], [2, 0, 2]];
  const bottomArc = b.add(100, 0, [0, 0, 0, 2, 0, 0, 2]);     // (2,0,0) → (0,2,0) 逆时针
  const lineA = b.add(110, 0, [0, 2, 0, 0, 2, 2]);            // u=π/2 竖线
  const topArc = b.add(100, 0, [2, 0, 0, 2, 0, 0, 2]);        // 自然方向 (2,0,2)→(0,2,2)，在 loop 中反向
  const lineB = b.add(110, 0, [2, 0, 0, 2, 0, 2]);            // 自然方向 (2,0,0)→(2,0,2)，在 loop 中反向
  const vlist = b.add(502, 1, [4, ...v0.flat()]);
  const ep = [
    4,
    bottomArc.de, vlist.de, 1, vlist.de, 2, // edge1: (2,0,0)→(0,2,0)
    lineA.de, vlist.de, 2, vlist.de, 3,     // edge2: (0,2,0)→(0,2,2)
    topArc.de, vlist.de, 4, vlist.de, 3,    // edge3 自然: (2,0,2)→(0,2,2)（索引 4→3）
    lineB.de, vlist.de, 1, vlist.de, 4      // edge4 自然: (2,0,0)→(2,0,2)（索引 1→4）
  ];
  const elist = b.add(504, 1, ep);
  const loopParams = [
    4,
    0, elist.de, 1, 1, 0, // bottom arc 正向
    0, elist.de, 2, 1, 0, // line A 正向
    0, elist.de, 3, 0, 0, // top arc 反向: (0,2,2)→(2,0,2)
    0, elist.de, 4, 0, 0  // line B 反向: (2,0,2)→(2,0,0)
  ];
  const loop = b.add(508, 1, loopParams);
  const face = b.add(510, 1, [cyl.de, 1, 1, loop.de]);
  const shell = b.add(514, 1, [1, face.de, 1]);
  b.add(186, 0, [shell.de, 1, 0]);
  const model = newLoader().parse(b.assemble());
  checkMeshContract(model, '186/192');
  assert.equal(model.meshes.length, 1);
  const m = model.meshes[0];
  assert.ok(m.faces.length > 0, '圆柱面裁剪应生成面片');
  assert.equal(model.metadata.brep.triangulatedFaces, 1);
  assert.equal(model.metadata.brep.wireframeFaces, 0);
  // 面积 = R * Δu * Δv = 2 * (π/2) * 2 = 2π；每顶点到 Z 轴距离 = 2
  near(meshArea(m), 2 * Math.PI, 0.12, 'cylinder patch area');
  for (let i = 0; i < m.vertices.length / 4; i++) {
    const p = vertexAt(m, i);
    near(Math.hypot(p[0], p[1]), 2, 1e-4, `cylinder radius @${i}`);
    assert.ok(p[2] >= -0.02 && p[2] <= 2.02, `cylinder z=${p[2]}`);
    assert.ok(p[0] >= -0.02 && p[1] >= -0.02, `cylinder quadrant (${p[0]}, ${p[1]})`);
  }
  const bounds = meshBounds(m);
  nearArray(bounds.min, [0, 0, 0], 0.02, 'cylinder bbox min');
  nearArray(bounds.max, [2, 2, 2], 0.02, 'cylinder bbox max');
});

// ---------------------------------------------------------------------------
// 19. audit-round2 回归（A-C-01/02/05/06/07/08/09/13）
// ---------------------------------------------------------------------------

/** 平面三角形网格是否覆盖 XY 平面上某点（用于孔洞中心无三角断言）。 */
function meshCoversPointXY(mesh, px, py) {
  for (const face of mesh.faces) {
    const idx = face.vertexIndices;
    const a = vertexAt(mesh, idx[0]);
    for (let i = 1; i + 1 < idx.length; i++) {
      const b = vertexAt(mesh, idx[i]);
      const c = vertexAt(mesh, idx[i + 1]);
      const d1 = (px - b[0]) * (a[1] - b[1]) - (a[0] - b[0]) * (py - b[1]);
      const d2 = (px - c[0]) * (b[1] - c[1]) - (b[0] - c[0]) * (py - c[1]);
      const d3 = (px - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (py - a[1]);
      if ((d1 >= 0 && d2 >= 0 && d3 >= 0) || (d1 <= 0 && d2 <= 0 && d3 <= 0)) return true;
    }
  }
  return false;
}

/** 平面网格面积与面积加权质心（XY 投影）。 */
function meshAreaAndCentroidXY(mesh) {
  let area = 0;
  let cx = 0;
  let cy = 0;
  for (const face of mesh.faces) {
    const idx = face.vertexIndices;
    const a = vertexAt(mesh, idx[0]);
    for (let i = 1; i + 1 < idx.length; i++) {
      const b = vertexAt(mesh, idx[i]);
      const c = vertexAt(mesh, idx[i + 1]);
      const triArea = Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) * 0.5;
      area += triArea;
      cx += triArea * (a[0] + b[0] + c[0]) / 3;
      cy += triArea * (a[1] + b[1] + c[1]) / 3;
    }
  }
  return { area, centroid: [cx / area, cy / area] };
}

test('A-C-01: 144 N1=0 uses full parameter domain minus holes (trimmed=true, area=6, no false gap)', () => {
  // 底层 128 参数域 2×4；N1=0（外边界=参数域边界），N2=1 内环 uv [0.25,0.75]^2（占面积 0.5×0.5=0.25 → 2）
  const b = new IgesBuilder();
  const surf = b.add(128, 0, bilinear128Params([0, 0, 0], [2, 0, 0], [0, 4, 0], [2, 4, 0]));
  const holePc = b.add(126, 0, polyline126Params2D([[0.25, 0.25], [0.75, 0.25], [0.75, 0.75], [0.25, 0.75]]));
  const hole142 = b.add(142, 0, [0, surf.de, holePc.de, 0, 1]);
  b.add(144, 0, [surf.de, 0, 1, 0, hole142.de]);
  const model = newLoader().parse(b.assemble());
  checkMeshContract(model, '144 N1=0 hole');
  assert.equal(model.meshes.length, 1);
  const m = model.meshes[0];
  assert.ok(m.faces.length > 0, 'N1=0 带孔应生成裁剪面片');
  near(meshArea(m), 6.0, 0.12, 'full domain 8 minus hole 2');
  // 孔洞中心 (1,2) 与孔内两点不应被三角形覆盖；外域采样点应被覆盖
  assert.equal(meshCoversPointXY(m, 1, 2), false, '孔洞中心不应有面片');
  assert.equal(meshCoversPointXY(m, 0.7, 1.5), false, '孔洞内部点不应有面片');
  assert.equal(meshCoversPointXY(m, 1.3, 2.5), false, '孔洞内部点不应有面片');
  assert.equal(meshCoversPointXY(m, 0.2, 0.4), true, '外域内部点应由面片覆盖');
  const bounds = meshBounds(m);
  nearArray(bounds.min, [0, 0, 0], 1e-3, 'N1=0 bounds min');
  nearArray(bounds.max, [2, 4, 0], 1e-3, 'N1=0 bounds max');
  const sample = model.metadata.surfaceSamples.find((x) => x.type === 128);
  assert.ok(sample && sample.trimmed === true, 'N1=0 带孔应记录 trimmed=true');
  assert.ok(model.metadata.limitations.some((x) => /裁剪/.test(x)), '应记录裁剪离散 limitation');
  assert.equal(model.metadata.limitations.some((x) => /未严格闭合/.test(x)), false, '已闭合环不应误报未严格闭合');

  // N1=0 且 N2=0：完整参数域直接输出未裁剪网格（trimmed=false）
  const b2 = new IgesBuilder();
  const surf2 = b2.add(128, 0, bilinear128Params([0, 0, 0], [2, 0, 0], [0, 4, 0], [2, 4, 0]));
  b2.add(144, 0, [surf2.de, 0, 0, 0]);
  const model2 = newLoader().parse(b2.assemble());
  assert.equal(model2.meshes.length, 1);
  near(meshArea(model2.meshes[0]), 8.0, 1e-3, 'N1=0 N2=0 full domain');
  const sample2 = model2.metadata.surfaceSamples.find((x) => x.type === 128);
  assert.equal(sample2.trimmed, false, 'N1=0 无孔应为未裁剪');
});

test('A-C-02: trim grid resolves thin long holes (0.02/0.04/0.06/0.10) with area near analytic value', () => {
  // 单位 uv 外环 → 2×4 曲面（面积 8）；横排薄孔 u∈[0.05,0.95], v∈[0.5-h/2, 0.5+h/2] → 面积 8 - 8*0.9*h
  for (const h of [0.02, 0.04, 0.06, 0.10]) {
    const b = new IgesBuilder();
    const surf = b.add(128, 0, bilinear128Params([0, 0, 0], [2, 0, 0], [0, 4, 0], [2, 4, 0]));
    const outerPc = b.add(126, 0, polyline126Params2D([[0, 0], [1, 0], [1, 1], [0, 1]]));
    const y0 = 0.5 - h / 2;
    const y1 = 0.5 + h / 2;
    const holePc = b.add(126, 0, polyline126Params2D([[0.05, y0], [0.95, y0], [0.95, y1], [0.05, y1]]));
    const outer = b.add(142, 0, [0, surf.de, outerPc.de, 0, 1]);
    const hole = b.add(142, 0, [0, surf.de, holePc.de, 0, 1]);
    b.add(144, 0, [surf.de, 1, 1, outer.de, hole.de]);
    const model = newLoader().parse(b.assemble());
    assert.equal(model.meshes.length, 1, `h=${h} mesh`);
    const m = model.meshes[0];
    const expected = 8 - 7.2 * h;
    const area = meshArea(m);
    near(area, expected, 0.1, `thin hole h=${h} area`);
    // 孔洞中线上三点不被覆盖（uv u=0.2/0.5/0.8, v=0.5 → xy (0.4/1/1.6, 2)）
    assert.equal(meshCoversPointXY(m, 0.4, 2), false, `h=${h} hole point A`);
    assert.equal(meshCoversPointXY(m, 1.0, 2), false, `h=${h} hole point B`);
    assert.equal(meshCoversPointXY(m, 1.6, 2), false, `h=${h} hole point C`);
    // 孔外/外环内采样点被覆盖
    assert.equal(meshCoversPointXY(m, 1.0, 1.2), true, `h=${h} solid point`);
    const sample = model.metadata.surfaceSamples.find((x) => x.type === 128);
    assert.equal(sample.trimmed, true, `h=${h} trimmed`);
    assert.equal(model.metadata.limitations.some((x) => /未严格闭合/.test(x)), false, `h=${h} closed ring no false gap`);
    assert.ok(model.metadata.limitations.some((x) => /裁剪/.test(x)), `h=${h} trim limitation`);
  }
});

// ---------------------------------------------------------------------------
// P1-1：外环=参数域等价识别、只对穿入单元内部的裁剪边细分、输出规模回归
// ---------------------------------------------------------------------------

/** 外环=参数域矩形，但起点旋转到上边中点、方向为顺时针、并含边上共线冗余点。 */
const FULL_DOMAIN_OUTER_ROTATED_CW = [
  [0.5, 1], [0.25, 1], [0, 1], [0, 0.75], [0, 0.5], [0, 0.25], [0, 0],
  [0.25, 0], [0.5, 0], [0.75, 0], [1, 0], [1, 0.25], [1, 0.5], [1, 0.75], [1, 1], [0.75, 1]
];

/** 构造 144/128 裁剪夹具：2×4 双线性 128 曲面，uv 参数域 [0,1]²（面积 8）。 */
function build144SurfaceFixture({ outer, holes = [] }) {
  const b = new IgesBuilder();
  const surf = b.add(128, 0, bilinear128Params([0, 0, 0], [2, 0, 0], [0, 4, 0], [2, 4, 0]));
  const outerPc = b.add(126, 0, polyline126Params2D(outer));
  const outer142 = b.add(142, 0, [0, surf.de, outerPc.de, 0, 1]);
  const holePtrs = holes.map((pts) => {
    const pc = b.add(126, 0, polyline126Params2D(pts));
    return b.add(142, 0, [0, surf.de, pc.de, 0, 1]).de;
  });
  b.add(144, 0, [surf.de, 1, holePtrs.length, outer142.de, ...holePtrs]);
  return b.assemble();
}

test('P1-1: 144/128 outer = parameter domain (rotated/reversed/collinear) uses regular grid without trim limitation', () => {
  // 未裁剪基准：同一 128 双线性曲面（8×8 → 128 三角 / 81 顶点）
  const bBase = new IgesBuilder();
  bBase.add(128, 0, bilinear128Params([0, 0, 0], [2, 0, 0], [0, 4, 0], [2, 4, 0]));
  const baseModel = newLoader().parse(bBase.assemble());
  const baseMesh = baseModel.meshes[0];
  assert.equal(baseMesh.faces.length, 128, '未裁剪基准应为 128 三角');

  const text = build144SurfaceFixture({ outer: FULL_DOMAIN_OUTER_ROTATED_CW });
  const t0 = performance.now();
  const model = newLoader().parse(text);
  const elapsed = performance.now() - t0;
  checkMeshContract(model, 'P1-1 full-domain-no-hole');
  assert.equal(model.meshes.length, 1);
  const m = model.meshes[0];
  // 与未裁剪常规网格逐顶点/逐面一致（含顶点/UV/法线索引与绕序）
  assert.equal(m.faces.length, baseMesh.faces.length, '外环=参数域无孔应与未裁剪同面数（128）');
  assert.equal(m.vertices.length, baseMesh.vertices.length, '顶点数应与未裁剪一致');
  assert.deepEqual(Array.from(m.vertices), Array.from(baseMesh.vertices), '顶点数据应与未裁剪一致');
  for (let i = 0; i < m.faces.length; i++) {
    assert.deepEqual(Array.from(m.faces[i].vertexIndices), Array.from(baseMesh.faces[i].vertexIndices), `face[${i}] 顶点索引`);
    assert.deepEqual(Array.from(m.faces[i].textureIndices), Array.from(baseMesh.faces[i].textureIndices), `face[${i}] UV 索引`);
    assert.deepEqual(Array.from(m.faces[i].normalIndices), Array.from(baseMesh.faces[i].normalIndices), `face[${i}] 法线索引`);
  }
  near(meshArea(m), 8.0, 1e-3, 'full-domain area');
  nearArray(meshBounds(m).min, [0, 0, 0], 1e-3, 'full-domain bounds min');
  nearArray(meshBounds(m).max, [2, 4, 0], 1e-3, 'full-domain bounds max');
  const sample = model.metadata.surfaceSamples.find((s) => s.type === 128);
  assert.ok(sample && sample.trimmed === true, '显式外环裁剪实体保留 trimmed=true 语义');
  assert.equal(model.metadata.limitations.some((s) => /裁剪/.test(s)), false, '外环=参数域无孔不应记录裁剪 limitation');
  assert.equal(model.metadata.limitationCount, 0, '外环=参数域无孔不应产生其它 limitation');
  assert.ok(elapsed < 500, `外环=参数域无孔解析耗时过高: ${elapsed.toFixed(1)}ms`);
});

test('P1-1: 144/128 outer = parameter domain + 4 holes (area, hole centers, bounded face count)', () => {
  const us = [0.2, 0.6];
  const vs = [0.2, 0.6];
  const holes = [];
  for (const v0 of vs) {
    for (const u0 of us) {
      holes.push([[u0, v0], [u0 + 0.2, v0], [u0 + 0.2, v0 + 0.2], [u0, v0 + 0.2]]);
    }
  }
  const text = build144SurfaceFixture({ outer: FULL_DOMAIN_OUTER_ROTATED_CW, holes });
  assert.ok(Buffer.byteLength(text) < 6000, '夹具应为单 4 孔裁剪面规模');
  const t0 = performance.now();
  const model = newLoader().parse(text);
  const elapsed = performance.now() - t0;
  checkMeshContract(model, 'P1-1 4 holes');
  assert.equal(model.meshes.length, 1);
  const m = model.meshes[0];
  // 2×4 域面积 8，去掉 4 个 uv 0.2×0.2 孔（总面积 0.16）→ xy 面积 8×(1-0.16)=6.72
  near(meshArea(m), 6.72, 0.1, '4 holes area');
  const bounds = meshBounds(m);
  nearArray(bounds.min, [0, 0, 0], 1e-3, '4 holes bounds min');
  nearArray(bounds.max, [2, 4, 0], 1e-3, '4 holes bounds max');
  for (const v0 of vs) {
    for (const u0 of us) {
      const uc = u0 + 0.1, vc = v0 + 0.1;
      assert.equal(meshCoversPointXY(m, uc * 2, vc * 4), false, `孔心 (${uc},${vc}) 不应有三角`);
    }
  }
  assert.equal(meshCoversPointXY(m, 1.0, 2.0), true, '孔间实体中心应由面片覆盖');
  assert.equal(meshCoversPointXY(m, 0.1, 0.1), true, '外域角点附近应由面片覆盖');
  // 参数域 earcut + 自适应细化：平面双线性域无曲率时仅需边界共形三角化（远少于旧网格 ~12k）
  assert.ok(m.faces.length >= 8, `4 孔裁剪面数异常偏少: ${m.faces.length}`);
  assert.ok(m.faces.length < 5000, `4 孔裁剪面数应远小于旧网格 12k，实际 ${m.faces.length}`);
  const sample = model.metadata.surfaceSamples.find((s) => s.type === 128);
  assert.ok(sample && sample.trimmed === true, '4 孔裁剪应记录 trimmed=true');
  assert.ok(model.metadata.limitations.some((s) => /裁剪/.test(s)), '有孔裁剪应记录裁剪 limitation');
  assert.ok(elapsed < 1000, `单 4 孔裁剪解析耗时过高: ${elapsed.toFixed(1)}ms`);
});

test('P1-1: aligned hole and concave outer loop stay accurate under UV earcut triangulation', () => {
  // 参数域 earcut 三角化：孔洞边界直接成为三角形边（不再依赖 24×24 基础网格的贴边判定），
  // 面数大幅低于旧网格实现（旧贴边孔为 1134 三角）。
  const alignedHole = [[0.25, 0.25], [0.375, 0.25], [0.375, 0.375], [0.25, 0.375]];
  const modelA = newLoader().parse(build144SurfaceFixture({ outer: FULL_DOMAIN_OUTER_ROTATED_CW, holes: [alignedHole] }));
  const mA = modelA.meshes[0];
  near(meshArea(mA), 8 * (1 - 0.125 * 0.125), 0.02, 'aligned hole area');
  assert.equal(meshCoversPointXY(mA, 0.3125 * 2, 0.3125 * 4), false, '贴边孔洞中心不应有三角');
  assert.equal(meshCoversPointXY(mA, 1.0, 2.0), true, '孔外实体应由面片覆盖');
  assert.ok(mA.faces.length >= 8 && mA.faces.length < 1134, `贴边孔洞 earcut 面数应远少于旧网格 1134，实际 ${mA.faces.length}`);
  assert.ok(modelA.metadata.limitations.some((s) => /裁剪/.test(s)), '带孔裁剪记录参数域采样折线 limitation');

  // 凹外环（L 形，去掉右上 0.5×0.5 象限）：面积 8×0.75=6，缺口内无面片
  const lShape = [[0, 0], [1, 0], [1, 0.5], [0.5, 0.5], [0.5, 1], [0, 1]];
  const modelB = newLoader().parse(build144SurfaceFixture({ outer: lShape }));
  checkMeshContract(modelB, 'P1-1 concave outer');
  const mB = modelB.meshes[0];
  near(meshArea(mB), 6.0, 0.1, 'concave outer area');
  assert.equal(meshCoversPointXY(mB, 1.5, 3.0), false, '凹外环缺口内不应有三角');
  assert.equal(meshCoversPointXY(mB, 0.5, 3.0), true, 'L 形竖臂应由面片覆盖');
  assert.equal(meshCoversPointXY(mB, 1.5, 1.0), true, 'L 形横臂应由面片覆盖');
  const sampleB = modelB.metadata.surfaceSamples.find((s) => s.type === 128);
  assert.ok(sampleB && sampleB.trimmed === true, '凹外环裁剪应记录 trimmed=true');
  assert.ok(modelB.metadata.limitations.some((s) => /裁剪/.test(s)), '凹外环裁剪应记录裁剪 limitation');
});

test('A-C-05: planar 144/190 pcurve-only with 4 / 8 / 5×5 holes triangulated by earcut (area, centroid, winding)', () => {
  const rectPts = (x, y, w, h, ccw) => (ccw
    ? [[x, y], [x + w, y], [x + w, y + h], [x, y + h]]
    : [[x, y], [x, y + h], [x + w, y + h], [x + w, y]]);
  const buildPlane = (holes2D) => {
    const b = new IgesBuilder();
    const loc = b.add(116, 0, [0, 0, 0]);
    const nrm = b.add(123, 0, [0, 0, 1]);
    const ref = b.add(123, 0, [1, 0, 0]);
    const plane = b.add(190, 1, [loc.de, nrm.de, ref.de]);
    const outerPc = b.add(126, 0, polyline126Params2D([[0, 0], [100, 0], [100, 100], [0, 100]]));
    const outer = b.add(142, 0, [0, plane.de, outerPc.de, 0, 1]);
    const holePtrs = [];
    for (const pts of holes2D) {
      const hpc = b.add(126, 0, polyline126Params2D(pts));
      holePtrs.push(b.add(142, 0, [0, plane.de, hpc.de, 0, 1]).de);
    }
    b.add(144, 0, [plane.de, 1, holePtrs.length, outer.de, ...holePtrs]);
    return newLoader().parse(b.assemble());
  };

  const row4 = [];
  for (let j = 0; j < 4; j++) row4.push({ x: 10 + j * 10, y: 10, pts: rectPts(10 + j * 10, 10, 5, 5, j % 2 === 0) });
  const row8 = [];
  for (let j = 0; j < 8; j++) row8.push({ x: 10 + j * 10, y: 10, pts: rectPts(10 + j * 10, 10, 5, 5, j % 2 === 1) });
  const grid25 = [];
  for (let i = 0; i < 5; i++) {
    for (let j = 0; j < 5; j++) {
      const x = 10 + j * 15, y = 10 + i * 15;
      grid25.push({ x, y, pts: rectPts(x, y, 5, 5, (i + j) % 2 === 0) });
    }
  }

  for (const [label, holes] of [['4-row', row4], ['8-row', row8], ['5x5-grid', grid25]]) {
    const model = buildPlane(holes.map((h) => h.pts));
    checkMeshContract(model, `144/190 ${label}`);
    assert.equal(model.meshes.length, 1, `${label} meshes`);
    assert.equal(model.metadata.brep.wireframeFaces, 0);
    assert.equal(model.metadata.limitations.length, 0, `${label} 不应回退线框或记录限制`);
    const m = model.meshes[0];
    assert.ok(m.faces.length >= holes.length * 4, `${label} 应产生面片`);
    const holeArea = holes.length * 25;
    const expectedArea = 10000 - holeArea;
    const stats = meshAreaAndCentroidXY(m);
    near(stats.area, expectedArea, 1e-3, `${label} area`);
    // 面片全部为三角形且法向 +Z（CCW 绕序，外环逆时针）
    for (const face of m.faces) {
      assert.equal(face.vertexIndices.length, 3, `${label} triangle`);
      const a = vertexAt(m, face.vertexIndices[0]), b2 = vertexAt(m, face.vertexIndices[1]), c = vertexAt(m, face.vertexIndices[2]);
      const nz = (b2[0] - a[0]) * (c[1] - a[1]) - (b2[1] - a[1]) * (c[0] - a[0]);
      assert.ok(nz > 0, `${label} 平面面片应 +Z 正向绕序`);
      near(a[2], 0, 1e-6); near(b2[2], 0, 1e-6); near(c[2], 0, 1e-6);
    }
    // 面积加权质心 = (外框面积*外框质心 - Σ孔洞面积*孔心) / 有效面积
    const hx = holes.reduce((sum, h) => sum + h.x + 2.5, 0) / holes.length;
    const hy = holes.reduce((sum, h) => sum + h.y + 2.5, 0) / holes.length;
    const expectedCx = (10000 * 50 - holeArea * hx) / expectedArea;
    const expectedCy = (10000 * 50 - holeArea * hy) / expectedArea;
    near(stats.centroid[0], expectedCx, 0.02, `${label} centroid x`);
    near(stats.centroid[1], expectedCy, 0.02, `${label} centroid y`);
    // 所有孔洞中心无三角覆盖；实体区域采样点被覆盖
    for (const h of holes) {
      assert.equal(meshCoversPointXY(m, h.x + 2.5, h.y + 2.5), false, `${label} 孔洞中心 (${h.x + 2.5},${h.y + 2.5}) 不应有面片`);
    }
    assert.equal(meshCoversPointXY(m, 5, 95), true, `${label} 实体区域应被覆盖`);
  }

  // 4 孔 106-63 CPTR（3D 边界）版本：同样走 earcut，面积/朝向一致
  {
    const b = new IgesBuilder();
    const loc = b.add(116, 0, [0, 0, 0]);
    const nrm = b.add(123, 0, [0, 0, 1]);
    const ref = b.add(123, 0, [1, 0, 0]);
    const plane = b.add(190, 1, [loc.de, nrm.de, ref.de]);
    const outer63 = b.add(106, 63, [1, 5, 0, 0, 0, 100, 0, 100, 100, 0, 100, 0, 0]);
    const outer142 = b.add(142, 0, [0, plane.de, 0, outer63.de, 2]);
    const holePtrs = [];
    for (let j = 0; j < 4; j++) {
      const x = 10 + j * 10;
      const h63 = b.add(106, 63, [1, 5, 0, x, 10, x + 5, 10, x + 5, 15, x, 15, x, 10]);
      holePtrs.push(b.add(142, 0, [0, plane.de, 0, h63.de, 2]).de);
    }
    b.add(144, 0, [plane.de, 1, 4, outer142.de, ...holePtrs]);
    const model = newLoader().parse(b.assemble());
    assert.equal(model.meshes.length, 1);
    const m = model.meshes[0];
    near(meshArea(m), 9900, 1e-3, '106-63 4-hole area');
    assert.equal(model.metadata.limitations.length, 0);
    for (let j = 0; j < 4; j++) assert.equal(meshCoversPointXY(m, 12.5 + j * 10, 12.5), false);
  }

  // 三角化超限（33 孔 > 32）时应回退为 pcurve 映射的 3D 线框，而不是空 mesh
  {
    const holes = [];
    for (let j = 0; j < 33; j++) {
      const x = 2 + (j % 11) * 6, y = 2 + Math.floor(j / 11) * 6;
      holes.push(rectPts(x, y, 2, 2, true));
    }
    const model = buildPlane(holes);
    assert.equal(model.meshes.length, 1, '回退线框应仍有 mesh');
    const m = model.meshes[0];
    assert.equal(m.faces.length, 0, '超限不应生成面');
    assert.equal(m.lines.length, 34, '外环 + 33 孔洞应各生成一条 pcurve→3D 映射线框');
    for (let i = 0; i < m.vertices.length; i++) assert.ok(Number.isFinite(m.vertices[i]));
    assert.ok(model.metadata.limitations.some((s) => /三角化失败/.test(s)));
    assert.ok(model.metadata.limitations.some((s) => /线框/.test(s)));
  }
});

/** 143+141 TYPE=1 在 128 双线性曲面上的正方形裁剪夹具；可选 K 拆分 / SENSE=2 / 不完整 pcurve 集合。 */
function build141TrimFixture({ splitK = false, senseLast = 1, incomplete = false, use3D = false } = {}) {
  const b = new IgesBuilder();
  const surf = b.add(128, 0, bilinear128Params([0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0]));
  const corners = [[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8]];
  const params = [1, 2, surf.de, 4];
  for (let i = 0; i < 4; i++) {
    const [ax, ay] = corners[i], [bx, by] = corners[(i + 1) % 4];
    const mx = (ax + bx) / 2, my = (ay + by) / 2;
    const sense = i === 3 ? senseLast : 1;
    // SENSE=2 表示 3D 模型曲线与 pcurve 方向相反：3D 回退夹具中将该曲线反向书写
    const reversed3D = use3D && sense === 2;
    const modelCurve = use3D
      ? b.add(110, 0, reversed3D ? [bx, by, 0, ax, ay, 0] : [ax, ay, 0, bx, by, 0])
      : b.add(130, 0, [0, 1, 0, 2, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0]); // 130 偏移曲线暂不支持采样，占位强制使用 pcurve
    if (!splitK && !incomplete) {
      const p = b.add(110, 0, [ax, ay, 0, bx, by, 0]);
      params.push(modelCurve.de, sense, 1, p.de);
    } else if (splitK) {
      const p1 = b.add(110, 0, [ax, ay, 0, mx, my, 0]);
      const p2 = b.add(110, 0, [mx, my, 0, bx, by, 0]);
      params.push(modelCurve.de, sense, 2, p1.de, p2.de);
    } else {
      // 集合不完整：K=2 但第二条指针为 0 → 必须回退 3D 曲线
      const p1 = b.add(110, 0, [ax, ay, 0, mx, my, 0]);
      params.push(modelCurve.de, sense, 2, p1.de, 0);
    }
  }
  const boundary = b.add(141, 0, params);
  b.add(143, 0, [1, surf.de, 1, boundary.de]);
  return newLoader().parse(b.assemble());
}

test('A-C-06/07: 141 TYPE=1 multiple pcurves (K=2) and SENSE=2 pcurves match K=1/SENSE=1 trim', () => {
  const base = build141TrimFixture();
  assert.equal(base.meshes.length, 1);
  const mBase = base.meshes[0];
  const areaBase = meshArea(mBase);
  near(areaBase, 0.36, 0.03, '141 K=1 area');
  const boundsBase = meshBounds(mBase);
  nearArray(boundsBase.min, [0.2, 0.2, 0], 0.01, '141 K=1 bounds min');
  nearArray(boundsBase.max, [0.8, 0.8, 0], 0.01, '141 K=1 bounds max');
  assert.equal(base.metadata.limitations.some((s) => /未严格闭合/.test(s)), false, '141 K=1 闭合环不应误报');
  assert.equal(base.metadata.surfaceSamples.find((s) => s.type === 128).trimmed, true);
  assert.equal(meshCoversPointXY(mBase, 0.5, 0.5), true, '裁剪正方形中心应被覆盖');

  // K=2（每条边拆成两个 110 pcurve）
  const split = build141TrimFixture({ splitK: true });
  assert.equal(split.meshes.length, 1, 'K=2 应生成裁剪面');
  const mSplit = split.meshes[0];
  // earcut 对边界上额外共线分段（K=2 中点）可能给出不同三角剖分，但几何必须等价
  assert.ok(mSplit.faces.length >= 2, 'K=2 应生成三角面');
  near(meshArea(mSplit), areaBase, 1e-6, 'K=2 与 K=1 面积一致');
  assert.equal(split.metadata.limitations.some((s) => /未严格闭合/.test(s)), false, 'K=2 拼接后闭合不应误报');
  nearArray(meshBounds(mSplit).min, boundsBase.min, 1e-6, 'K=2 bounds min');
  nearArray(meshBounds(mSplit).max, boundsBase.max, 1e-6, 'K=2 bounds max');

  // 141 SENSE=2：PSCPT 集合已按最终修剪方向排列，不应二次反转
  const sense2 = build141TrimFixture({ senseLast: 2 });
  assert.equal(sense2.meshes.length, 1, 'SENSE=2 应生成裁剪面');
  const mSense2 = sense2.meshes[0];
  assert.ok(mSense2.faces.length >= 2, 'SENSE=2 应生成三角面');
  near(meshArea(mSense2), areaBase, 1e-6, 'SENSE=2 与 SENSE=1 面积一致');
  nearArray(meshBounds(mSense2).min, boundsBase.min, 1e-6, 'SENSE=2 bounds min');
  nearArray(meshBounds(mSense2).max, boundsBase.max, 1e-6, 'SENSE=2 bounds max');
  assert.equal(sense2.metadata.limitations.some((s) => /未严格闭合/.test(s)), false, 'SENSE=2 闭合环不应误报');

  // 集合不完整（K=2 第二指针 0）时应回退 3D 110 曲线；SENSE=2 作用于 3D 曲线仍正确
  for (const senseLast of [1, 2]) {
    const fallback = build141TrimFixture({ incomplete: true, senseLast, use3D: true });
    assert.equal(fallback.meshes.length, 1, `不完整 pcurve 回退 3D (SENSE=${senseLast})`);
    near(meshArea(fallback.meshes[0]), 0.36, 0.03, `不完整 pcurve 回退 3D 面积 (SENSE=${senseLast})`);
    assert.equal(fallback.metadata.limitations.some((s) => /未严格闭合/.test(s)), false, '回退 3D 闭合环不应误报');
  }
});

/** 186 + 128 双线性曲面 + 508 环；每边可选 K=1/K=2，3D 边曲线用 104（强制 pcurve 路径）。 */
function build508KFixture({ splitK = false, incompletePcurve = false } = {}) {
  const b = new IgesBuilder();
  const surf = b.add(128, 0, bilinear128Params([0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0]));
  const corners = [[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8]];
  const vlist = b.add(502, 1, [4, ...corners.flatMap(([x, y]) => [x, y, 0])]);
  const edgeCurves = [];
  for (let i = 0; i < 4; i++) {
    const [ax, ay] = corners[i], [bx, by] = corners[(i + 1) % 4];
    edgeCurves.push(b.add(130, 0, [0, 1, 0, 2, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
  }
  const ep = [4];
  for (let i = 0; i < 4; i++) ep.push(edgeCurves[i].de, vlist.de, i + 1, vlist.de, ((i + 1) % 4) + 1);
  const elist = b.add(504, 1, ep);
  const loopParams = [4];
  for (let i = 0; i < 4; i++) {
    const [ax, ay] = corners[i], [bx, by] = corners[(i + 1) % 4];
    const mx = (ax + bx) / 2, my = (ay + by) / 2;
    if (!splitK && !incompletePcurve) {
      const pc = b.add(110, 0, [ax, ay, 0, bx, by, 0]);
      loopParams.push(0, elist.de, i + 1, 1, 1, 0, pc.de);
    } else if (splitK) {
      const p1 = b.add(110, 0, [ax, ay, 0, mx, my, 0]);
      const p2 = b.add(110, 0, [mx, my, 0, bx, by, 0]);
      loopParams.push(0, elist.de, i + 1, 1, 2, 0, p1.de, 0, p2.de);
    } else if (i === 0) {
      // 仅第一条边 pcurve 集合不完整（K=2 第二指针 0）→ 整环 pcurve 不可用，回退 3D 顶点直线段反求
      const p1 = b.add(110, 0, [ax, ay, 0, mx, my, 0]);
      loopParams.push(0, elist.de, i + 1, 1, 2, 0, p1.de, 0, 0);
    } else {
      const pc = b.add(110, 0, [ax, ay, 0, bx, by, 0]);
      loopParams.push(0, elist.de, i + 1, 1, 1, 0, pc.de);
    }
  }
  const loop = b.add(508, 1, loopParams);
  const face = b.add(510, 1, [surf.de, 1, 1, loop.de]);
  const shell = b.add(514, 1, [1, face.de, 1]);
  b.add(186, 0, [shell.de, 1, 0]);
  return newLoader().parse(b.assemble());
}

test('A-C-06: 508 ordered pcurve set (K=2) matches K=1; incomplete set falls back to 3D boundary', () => {
  const k1 = build508KFixture();
  assert.equal(k1.meshes.length, 1);
  const m1 = k1.meshes[0];
  assert.equal(k1.metadata.brep.triangulatedFaces, 1);
  assert.equal(k1.metadata.brep.wireframeFaces, 0);
  near(meshArea(m1), 0.3588, 0.03, '508 K=1 area');
  assert.equal(k1.metadata.limitations.some((s) => /未严格闭合/.test(s)), false, '508 闭合环不应误报');
  nearArray(meshBounds(m1).min, [0.2, 0.2, 0], 0.01, '508 K=1 bounds min');
  nearArray(meshBounds(m1).max, [0.8, 0.8, 0], 0.01, '508 K=1 bounds max');

  const k2 = build508KFixture({ splitK: true });
  assert.equal(k2.meshes.length, 1);
  const m2 = k2.meshes[0];
  assert.equal(k2.metadata.brep.triangulatedFaces, 1);
  assert.ok(m2.faces.length >= 2, '508 K=2 应生成三角面');
  near(meshArea(m2), meshArea(m1), 1e-6, '508 K=2 与 K=1 面积一致');
  nearArray(meshBounds(m2).min, meshBounds(m1).min, 1e-6, '508 K=2 bounds min');
  nearArray(meshBounds(m2).max, meshBounds(m1).max, 1e-6, '508 K=2 bounds max');
  assert.equal(k2.metadata.limitations.some((s) => /未严格闭合/.test(s)), false, '508 K=2 闭合环不应误报');

  // pcurve 集合不完整 → 回退 3D 边界（顶点直线段反求 uv）仍得到等面积裁剪面
  const incomplete = build508KFixture({ incompletePcurve: true });
  assert.equal(incomplete.meshes.length, 1, '不完整 pcurve 集合应回退 3D 边界');
  const mi = incomplete.meshes[0];
  assert.equal(incomplete.metadata.brep.triangulatedFaces, 1);
  assert.equal(incomplete.metadata.brep.wireframeFaces, 0);
  near(meshArea(mi), 0.3588, 0.03, '508 不完整集合回退 3D 面积');
  assert.ok(incomplete.metadata.limitations.some((s) => /起止顶点直线段替代/.test(s)), '不完整 pcurve 集合应回退 3D 边界（顶点直线段）并记录 limitation');
  assert.ok(incomplete.metadata.limitations.some((s) => /裁剪/.test(s)), '回退 3D 边界后仍按裁剪网格离散并记录 limitation');
  assert.equal(incomplete.metadata.limitations.some((s) => /未严格闭合/.test(s)), false);
});

test('A-C-08: 402 Form 1/7/14/15 are metadata-only groups (no faces, member lines remain roots)', () => {
  for (const form of [1, 7, 14, 15]) {
    const b = new IgesBuilder();
    const l1 = b.add(110, 0, [0, 0, 0, 2, 0, 0]);
    const l2 = b.add(110, 0, [2, 0, 0, 2, 2, 0]);
    const l3 = b.add(110, 0, [2, 2, 0, 0, 2, 0]);
    const l4 = b.add(110, 0, [0, 2, 0, 0, 0, 0]);
    b.add(402, form, [4, l1.de, l2.de, l3.de, l4.de]);
    const model = newLoader().parse(b.assemble());
    checkMeshContract(model, `402 form ${form}`);
    assert.equal(model.metadata.associativity.groupCount, 1, `402/${form} groupCount`);
    assert.equal(model.metadata.associativity.faceCount, 0, `402/${form} 不应生成面`);
    assert.equal(model.meshes.length, 4, `402/${form} 仅 4 条线框成员作为根`);
    for (const m of model.meshes) {
      assert.equal(m.faces.length, 0, `402/${form} 无面`);
      assert.equal(m.lines.length, 1, `402/${form} 每条成员一条线`);
      assert.equal(m.points.length, 0);
    }
    const totalArea = model.meshes.reduce((sum, m) => sum + meshArea(m), 0);
    near(totalArea, 0, 1e-9, `402/${form} 总面积`);
  }
});

test('A-C-09: closed rings carry explicit closed state; genuine open gap still records limitation', () => {
  // 闭合 143+141（4 条 110 pcurve，首尾相接）：无“未严格闭合”
  const closed = build141TrimFixture();
  assert.equal(closed.metadata.limitations.some((s) => /未严格闭合/.test(s)), false);
  assert.equal(meshCoversPointXY(closed.meshes[0], 0.5, 0.5), true);

  // 真实缺口：只给 3 条边（A→B→C→D，D≠A），应按直线闭合且记录真实缺口 limitation，面积=0.33
  const b = new IgesBuilder();
  const surf = b.add(128, 0, bilinear128Params([0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0]));
  const pts = [[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.7]];
  const params = [1, 2, surf.de, 3];
  for (let i = 0; i < 3; i++) {
    const [ax, ay] = pts[i], [bx, by] = pts[i + 1];
    const mc = b.add(110, 0, [ax, ay, 0, bx, by, 0]);
    const pc = b.add(110, 0, [ax, ay, 0, bx, by, 0]);
    params.push(mc.de, 1, 1, pc.de);
  }
  const boundary = b.add(141, 0, params);
  b.add(143, 0, [1, surf.de, 1, boundary.de]);
  const open = newLoader().parse(b.assemble());
  assert.ok(open.metadata.limitations.some((s) => /未严格闭合/.test(s)), '真实缺口应记录未严格闭合 limitation');
  near(meshArea(open.meshes[0]), 0.33, 0.03, '缺口按直线闭合后的多边形面积');
});

test('A-C-13: load() fetches binary and preserves Latin-1 fallback decoding', async () => {
  const b = new IgesBuilder({ startText: 'IGES Latin-1 caf\u00e9 fixture' });
  b.add(110, 0, [0, 0, 0, 1, 0, 0]);
  const text = b.assemble();
  // IGES 固定 ASCII：Start 节含 0xE9（é），按 Latin-1 字节构造（非法 UTF-8 序列）
  const bytes = Uint8Array.from(Array.from(text, (ch) => ch.codePointAt(0)));
  assert.ok(bytes.includes(0xe9), '夹具应包含 Latin-1 字节 0xE9');
  let textCalled = false;
  let arrayBufferCalled = false;
  const fetchMock = async () => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    arrayBuffer: async () => {
      arrayBufferCalled = true;
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
    text: async () => {
      textCalled = true;
      return text;
    }
  });
  const model = await newLoader().load('https://example.test/models/latin1.igs', { fetch: fetchMock });
  assert.equal(arrayBufferCalled, true, 'load() 应通过 arrayBuffer 获取主文件');
  assert.equal(textCalled, false, 'load() 不应先调用 response.text() 丢失 Latin-1 字节');
  assert.ok(model.metadata.startText.includes('caf\u00e9'), `Latin-1 回退解码失败: ${JSON.stringify(model.metadata.startText)}`);
  assert.equal(model.meshes.length, 1);
  assert.equal(model.format, 'iges');

  // 直接 parse(bytes) 与 load() 结果一致
  const direct = newLoader().parse(bytes);
  assert.deepEqual(Array.from(direct.meshes[0].vertices), Array.from(model.meshes[0].vertices));
  assert.equal(direct.metadata.startText, model.metadata.startText);
});

// ---------------------------------------------------------------------------
// 20. 新增实体：104/112/114/118/120/122/140、CSG 150-168/180/182/184、402/16 等
// ---------------------------------------------------------------------------

/** 构造 112 参数样条曲线参数（自动生成终止点 12 个冗余评估值）。 */
function make112Params(ctype, ndim, breaks, segCoefs) {
  const N = segCoefs.length;
  const coefs = segCoefs.flat();
  const last = segCoefs[N - 1];
  const w = breaks[N] - breaks[N - 1];
  const term = [];
  for (let c = 0; c < 3; c++) {
    const A = last[c * 4], B = last[c * 4 + 1], C = last[c * 4 + 2], D = last[c * 4 + 3];
    term.push(A + B * w + C * w * w + D * w * w * w, B + 2 * C * w + 3 * D * w * w, C + 3 * D * w, D);
  }
  return [ctype, 0, ndim, N, ...breaks, ...coefs, ...term];
}

/** 106 form 63 简单闭合矩形（共面 z=0）。 */
function rect106_63(x, y, w, h, z = 0) {
  return [1, 5, z, x, y, x + w, y, x + w, y + h, x, y + h, x, y];
}

/** 四边 110 线段（闭合矩形，可选 z 平面）。 */
function addRectLines(b, x, y, w, h, z = 0) {
  const pts = [[x, y, z], [x + w, y, z], [x + w, y + h, z], [x, y + h, z]];
  const out = [];
  for (let i = 0; i < 4; i++) out.push(b.add(110, 0, [...pts[i], ...pts[(i + 1) % 4]]).de);
  return out;
}

test('104 conic arc: quarter ellipse, full ellipse, hyperbola, parabola, and 102 composite member', () => {
  // 椭圆 x^2 + 4y^2 = 4（a=2,b=1）：(2,0) → (0,1) 逆时针 1/4
  const b = new IgesBuilder();
  const q = b.add(104, 1, [1, 0, 4, 0, 0, -4, 0.5, 2, 0, 0, 1]);
  const full = b.add(104, 1, [1, 0, 1, 0, 0, -1, 0, 1, 0, 1, 0]); // 单位圆整圆（起点=终点）
  const hyp = b.add(104, 2, [1, 0, -1, 0, 0, -1, -1, 1, 0, Math.SQRT2, 1]); // x^2 - y^2 = 1, t∈[0,π/4]
  const par = b.add(104, 3, [0, 0, 1, 4, 0, 0, 2, -1, 2, -1, -2]); // y^2 + 4x = 0 段（参数翻转）
  const comp = b.add(102, 0, [1, q.de]);
  const model = newLoader().parse(b.assemble());
  checkMeshContract(model, '104');
  assert.equal(model.metadata.unsupportedEntityTotal, 0);
  assert.equal(model.metadata.skippedFormTotal, 0);

  // q 被 102 消费，其余三个 104 为根；共 4 个网格（3 个独立 ConicArc + 1 个 CompositeCurve）
  assert.equal(model.meshes.length, 4);
  const conics = model.meshes.filter((m) => m.curves.length > 0 && m.curves[0].type === 'ConicArc');
  assert.equal(conics.length, 3);
  // 直接分别解析单实体夹具以精确断言
  const parseOne = (ent) => {
    const bb = new IgesBuilder();
    bb.add(ent.type, ent.form, ent.params);
    return newLoader().parse(bb.assemble());
  };
  const mEll = parseOne({ type: 104, form: 1, params: [1, 0, 4, 0, 0, -4, 0.5, 2, 0, 0, 1] });
  const ell = mEll.meshes[0];
  assert.equal(ell.curves[0].type, 'ConicArc');
  assert.equal(ell.curves[0].technique, 'IGES104');
  const eb = meshBounds(ell);
  nearArray(eb.min, [0, 0, 0.5], 2e-3, '104 ellipse bounds min'); // 椭圆 1/4 起点 (2,0)，终点 (0,1)
  nearArray(eb.max, [2, 1, 0.5], 2e-3, '104 ellipse bounds max');
  // 椭圆曲线点满足 x^2 + 4y^2 = 4
  for (let i = 0; i < ell.vertices.length / 4; i++) {
    const [x, y, z] = vertexAt(ell, i);
    near(x * x + 4 * y * y, 4, 1e-3, `104 ellipse point ${i}`);
    near(z, 0.5, 1e-6);
  }
  // 整圆
  const mFull = parseOne({ type: 104, form: 1, params: [1, 0, 1, 0, 0, -1, 0, 1, 0, 1, 0] });
  const mc = mFull.meshes[0];
  assert.equal(mc.curves[0].type, 'ConicArc');
  near(meshBounds(mc).min[0], -1, 5e-3, '104 full circle xmin');
  near(meshBounds(mc).max[0], 1, 5e-3, '104 full circle xmax');
  near(meshBounds(mc).min[1], -1, 5e-3, '104 full circle ymin');
  near(meshBounds(mc).max[1], 1, 5e-3, '104 full circle ymax');
  assert.equal(mc.lines[0][0], mc.lines[0][mc.lines[0].length - 1], '104 整圆折线闭合');
  // 双曲线
  const mHyp = parseOne({ type: 104, form: 2, params: [1, 0, -1, 0, 0, -1, -1, 1, 0, Math.SQRT2, 1] });
  const mh = mHyp.meshes[0];
  nearArray(meshBounds(mh).min, [1, 0, -1], 1e-3, '104 hyperbola bounds min');
  nearArray(meshBounds(mh).max, [Math.SQRT2, 1, -1], 2e-3, '104 hyperbola bounds max');
  for (let i = 0; i < mh.vertices.length / 4; i++) {
    const [x, y] = vertexAt(mh, i);
    near(x * x - y * y, 1, 2e-3, `104 hyperbola point ${i}`);
  }
  // 抛物线 y^2 + 4x = 0，从 (-1,2) 到 (-1,-2)，顶点 (0,0)
  const mPar = parseOne({ type: 104, form: 3, params: [0, 0, 1, 4, 0, 0, 2, -1, 2, -1, -2] });
  const mp = mPar.meshes[0];
  nearArray(meshBounds(mp).min, [-1, -2, 2], 2e-3, '104 parabola bounds min');
  nearArray(meshBounds(mp).max, [0, 2, 2], 2e-3, '104 parabola bounds max');
  let hasVertex = false;
  for (let i = 0; i < mp.vertices.length / 4; i++) {
    const [x, y] = vertexAt(mp, i);
    near(y * y + 4 * x, 0, 2e-3, `104 parabola point ${i}`);
    if (Math.hypot(x, y) < 1e-2) hasVertex = true;
  }
  assert.ok(hasVertex, '104 抛物线应经过顶点 (0,0)');
  // 一般二次曲线（旋转椭圆 5x^2 - 6xy + 5y^2 = 8）
  const mRot = parseOne({ type: 104, form: 1, params: [5, -6, 5, 0, 0, -8, 0, Math.SQRT2, Math.SQRT2, -Math.SQRT1_2, Math.SQRT1_2] });
  const mr = mRot.meshes[0];
  for (let i = 0; i < mr.vertices.length / 4; i++) {
    const [x, y] = vertexAt(mr, i);
    near(5 * x * x - 6 * x * y + 5 * y * y, 8, 2e-3, `104 rotated ellipse point ${i}`);
  }
  nearPoint(vertexAt(mr, mr.curves[0].vertexIndices[0]), [Math.SQRT2, Math.SQRT2, 0], 1e-6, '104 rotated ellipse start');
  nearPoint(vertexAt(mr, mr.curves[0].vertexIndices[mr.curves[0].vertexIndices.length - 1]), [-Math.SQRT1_2, Math.SQRT1_2, 0], 1e-6, '104 rotated ellipse end');

  // 102 复合曲线可引用 104
  const bbComp = new IgesBuilder();
  const qq = bbComp.add(104, 1, [1, 0, 4, 0, 0, -4, 0.5, 2, 0, 0, 1]);
  bbComp.add(102, 0, [1, qq.de]);
  const mComp = newLoader().parse(bbComp.assemble());
  assert.equal(mComp.meshes[0].curves[0].type, 'CompositeCurve');
  assert.ok(mComp.meshes[0].lines[0].length > 4);
});

test('112 parametric spline curve: multi-segment polynomial evaluation and root mesh', () => {
  // N=2, T=[0,1,2]：段1 X=u,Y=0；段2(X=1+s,Y=s^2)，s=u-1；三维 NDIM=2 且 Z 系数为 0
  const coefs1 = [0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  const coefs2 = [1, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0];
  const params = make112Params(3, 2, [0, 1, 2], [coefs1, coefs2]);
  const b = new IgesBuilder();
  const c112 = b.add(112, 0, params);
  // 线性 112 作为 102 复合曲线成员
  const lin = make112Params(1, 2, [0, 1], [[0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]]);
  const l112 = b.add(112, 0, lin);
  b.add(102, 0, [1, l112.de]);
  const model = newLoader().parse(b.assemble());
  checkMeshContract(model, '112');
  assert.equal(model.metadata.unsupportedEntityTotal, 0);
  const m = model.meshes.find((x) => x.curves.some((c) => c.technique === 'IGES112'));
  assert.ok(m, '应输出 112 曲线网格');
  const c = m.curves.find((x) => x.technique === 'IGES112');
  assert.equal(c.type, 'ParametricSplineCurve');
  assert.equal(c.degree, 3);
  assert.equal(c.startParam, 0);
  assert.equal(c.endParam, 2);
  // 默认 16*段数=32 步 → 33 个采样点；u=1.5 对应当前第 24 个点
  const idx = c.vertexIndices;
  assert.equal(idx.length, 33);
  nearPoint(vertexAt(m, idx[24]), [1.5, 0.25, 0], 1e-6, '112 中点值');
  nearPoint(vertexAt(m, idx[32]), [2, 1, 0], 1e-6, '112 终点值');
  nearPoint(vertexAt(m, idx[0]), [0, 0, 0], 1e-6, '112 起点值');
  const compMesh = model.meshes.find((x) => x.curves.some((cc) => cc.type === 'CompositeCurve'));
  assert.ok(compMesh, '102 应可采样 112 成员');
  near(meshBounds(compMesh).max[0], 2, 1e-6, '102(112) 终点 X');
});

test('114 parametric spline surface: tensor-product patch, standalone grid and 144 trimming', () => {
  // X=2u, Y=3v (u,v∈[0,1])，M=N=1，块顺序 (N+1=2) 个/行，有效块 (0,0)
  const block = new Array(48).fill(0);
  block[1] = 2;        // BX（u 线性）
  block[16 + 4] = 3;   // EY（v 线性）
  const blocks = [];
  for (let i = 0; i < 2; i++) for (let j = 0; j < 2; j++) blocks.push(...block);
  const params = [1, 1, 1, 1, 0, 1, 0, 1, ...blocks];
  const b = new IgesBuilder();
  b.add(114, 0, params);
  const bTrim = new IgesBuilder();
  const s2 = bTrim.add(114, 0, params);
  const pc2 = bTrim.add(126, 0, polyline126Params2D([[0, 0], [0.5, 0], [0.5, 0.5], [0, 0.5]]));
  const h2 = bTrim.add(142, 0, [0, s2.de, pc2.de, 0, 1]);
  bTrim.add(144, 0, [s2.de, 1, 0, h2.de]);

  const model = newLoader().parse(b.assemble());
  checkMeshContract(model, '114');
  assert.equal(model.metadata.unsupportedEntityTotal, 0);
  const m = model.meshes[0];
  near(meshArea(m), 6, 2e-3, '114 双线性曲面面积');
  nearArray(meshBounds(m).min, [0, 0, 0], 1e-6, '114 bounds min');
  nearArray(meshBounds(m).max, [2, 3, 0], 1e-6, '114 bounds max');
  assert.equal(model.metadata.surfaceSamples.find((s) => s.type === 114).trimmed, false);
  assert.ok(model.metadata.surfaceSamples.find((s) => s.type === 114).grid[0] >= 16);

  const trimmed = newLoader().parse(bTrim.assemble());
  checkMeshContract(trimmed, '114 trimmed');
  near(meshArea(trimmed.meshes[0]), 1.5, 5e-3, '114 裁剪面积 6×0.25');
  nearArray(meshBounds(trimmed.meshes[0]).max, [1, 1.5, 0], 1e-6, '114 trimmed bounds max');
  assert.equal(trimmed.metadata.surfaceSamples.find((s) => s.type === 114).trimmed, true);

  // M=2, N=1 分段张量积：补丁 (1,1) 与 (2,1) 使用不同 X 斜率
  const block0 = new Array(48).fill(0);
  block0[1] = 1; block0[16 + 4] = 1; // X=u, Y=v
  const block2 = new Array(48).fill(0);
  block2[0] = 1; block2[1] = 2; block2[16 + 4] = 1; // X=1+2(u-1), Y=v
  const blocks6 = [];
  for (let blk = 0; blk < 6; blk++) {
    if (blk === 0) blocks6.push(...block0);
    else if (blk === 2) blocks6.push(...block2);
    else blocks6.push(...new Array(48).fill(0));
  }
  const bPiece = new IgesBuilder();
  bPiece.add(114, 0, [1, 1, 2, 1, 0, 1, 2, 0, 1, ...blocks6]);
  const piece = newLoader().parse(bPiece.assemble());
  checkMeshContract(piece, '114 M=2');
  near(meshArea(piece.meshes[0]), 3, 5e-3, '114 分段面积 1+2');
  nearArray(meshBounds(piece.meshes[0]).min, [0, 0, 0], 1e-6, '114 分段 bounds min');
  nearArray(meshBounds(piece.meshes[0]).max, [3, 1, 0], 1e-6, '114 分段 bounds max');
});

test('118 ruled surface: linear rails, DIRFLG reversal, and 144 parameter trim', () => {
  function makeRuled(dirflg, form = 0, rail2 = [2, 0, 0, 2, 0, 2]) {
    const b = new IgesBuilder();
    const r1 = b.add(110, 0, [0, 0, 0, 0, 0, 2]);
    const r2 = b.add(110, 0, rail2);
    b.add(118, form, [r1.de, r2.de, dirflg, 0]);
    return newLoader().parse(b.assemble());
  }
  const m0 = makeRuled(0).meshes[0];
  near(meshArea(m0), 4, 5e-3, '118 直纹面面积 2×2');
  nearArray(meshBounds(m0).min, [0, 0, 0], 1e-6, '118 bounds min');
  nearArray(meshBounds(m0).max, [2, 0, 2], 1e-6, '118 bounds max');
  // DIRFLG=1：把第二条导轨方向反转后仍得到同一矩形
  const m1 = makeRuled(1, 1, [2, 0, 2, 2, 0, 0]).meshes[0];
  near(meshArea(m1), 4, 5e-3, '118 DIRFLG=1 面积');
  nearArray(meshBounds(m1).min, [0, 0, 0], 1e-6, '118 DIRFLG=1 bounds min');
  nearArray(meshBounds(m1).max, [2, 0, 2], 1e-6, '118 DIRFLG=1 bounds max');

  // 144 裁剪 118：pcurve 参数域 [0,1]×[0,1] 的左半部分
  const b = new IgesBuilder();
  const r1 = b.add(110, 0, [0, 0, 0, 0, 0, 2]);
  const r2 = b.add(110, 0, [2, 0, 0, 2, 0, 2]);
  const ruled = b.add(118, 0, [r1.de, r2.de, 0, 0]);
  const pc = b.add(126, 0, polyline126Params2D([[0, 0], [0.5, 0], [0.5, 1], [0, 1]]));
  const holder = b.add(142, 0, [0, ruled.de, pc.de, 0, 1]);
  b.add(144, 0, [ruled.de, 1, 0, holder.de]);
  const mt = newLoader().parse(b.assemble());
  checkMeshContract(mt, '118 trimmed');
  near(meshArea(mt.meshes[0]), 2, 2e-2, '118 裁剪一半面积');
  nearArray(meshBounds(mt.meshes[0]).max, [2, 0, 1], 0.02, '118 trimmed bounds max');
});

test('120 surface of revolution: full cylinder, partial trim and mesh accuracy', () => {
  const makeRev = (trim) => {
    const b = new IgesBuilder();
    const axis = b.add(110, 0, [0, 0, 0, 0, 0, 1]);
    const gen = b.add(110, 0, [1, 0, 0, 1, 0, 2]);
    const rev = b.add(120, 0, [axis.de, gen.de, 0, Math.PI * 2]);
    if (!trim) return { b, rev };
    const pc = b.add(126, 0, polyline126Params2D([[0, 0], [1, 0], [1, Math.PI], [0, Math.PI]]));
    const holder = b.add(142, 0, [0, rev.de, pc.de, 0, 1]);
    b.add(144, 0, [rev.de, 1, 0, holder.de]);
    return { b, rev };
  };
  const full = makeRev(false);
  const model = newLoader().parse(full.b.assemble());
  checkMeshContract(model, '120');
  assert.equal(model.metadata.unsupportedEntityTotal, 0);
  const m = model.meshes[0];
  near(meshArea(m), 4 * Math.PI, 0.25, '120 圆柱面面积 4π');
  nearArray(meshBounds(m).min, [-1, -1, 0], 0.02, '120 bounds min');
  nearArray(meshBounds(m).max, [1, 1, 2], 0.02, '120 bounds max');
  for (let i = 0; i < m.vertices.length / 4; i++) {
    const [x, y] = vertexAt(m, i);
    near(Math.hypot(x, y), 1, 2e-3, `120 顶点半径 @${i}`);
  }
  // 144/142 pcurve 裁剪半周（v∈[0,π]）
  const half = makeRev(true);
  const mt = newLoader().parse(half.b.assemble());
  checkMeshContract(mt, '120 trimmed');
  const h = mt.meshes[0];
  near(meshArea(h), 2 * Math.PI, 0.15, '120 半周面积 2π');
  for (let i = 0; i < h.vertices.length / 4; i++) {
    const [x, y] = vertexAt(h, i);
    near(Math.hypot(x, y), 1, 2e-3, `120 裁剪顶点半径 @${i}`);
    assert.ok(y >= -0.02, `120 半周 y=${y}`);
  }
});

test('122 tabulated cylinder: line directrix + quarter-arc directrix, 144 trim', () => {
  const b = new IgesBuilder();
  const dir = b.add(110, 0, [0, 0, 0, 2, 0, 0]);
  b.add(122, 0, [dir.de, 0, 0, 3]);
  const model = newLoader().parse(b.assemble());
  checkMeshContract(model, '122');
  assert.equal(model.metadata.unsupportedEntityTotal, 0);
  const m = model.meshes[0];
  near(meshArea(m), 6, 5e-3, '122 拉伸面面积 2×3');
  nearArray(meshBounds(m).min, [0, 0, 0], 1e-6, '122 bounds min');
  nearArray(meshBounds(m).max, [2, 0, 3], 1e-6, '122 bounds max');

  // 四分之一圆弧准线（圆心 (2,0)，半径 2，从 (4,0) 到 (2,2)），母线从准线起点 (4,0,0) 到终止点 (4,0,3) 沿 z 平移 3
  // → 面积 (π/2*2)*3 = 3π
  const b3 = new IgesBuilder();
  const arc3 = b3.add(100, 0, [0, 2, 0, 4, 0, 2, 2]);
  b3.add(122, 0, [arc3.de, 4, 0, 3]);
  const m3 = newLoader().parse(b3.assemble());
  const mesh3 = m3.meshes[0];
  near(meshArea(mesh3), 3 * Math.PI, 0.1, '122 圆弧准线面积 3π');
  nearArray(meshBounds(mesh3).min, [2, 0, 0], 0.03, '122 arc bounds min');
  nearArray(meshBounds(mesh3).max, [4, 2, 3], 0.03, '122 arc bounds max');
});

test('140 offset surface: offset of 128 base and of 190 plane, positive/negative indicator', () => {
  // 128 双线性平面 z=0，范围 x∈[0,2], y∈[0,4]，沿 +Z 偏移 2
  const b = new IgesBuilder();
  const surf = b.add(128, 0, bilinear128Params([0, 0, 0], [2, 0, 0], [0, 4, 0], [2, 4, 0]));
  b.add(140, 0, [0, 0, 1, 2, surf.de]);
  const model = newLoader().parse(b.assemble());
  checkMeshContract(model, '140');
  assert.equal(model.metadata.unsupportedEntityTotal, 0);
  const m = model.meshes[0];
  near(meshArea(m), 8, 0.02, '140 偏移平面面积');
  nearArray(meshBounds(m).min, [0, 0, 2], 1e-4, '140 bounds min');
  nearArray(meshBounds(m).max, [2, 4, 2], 1e-4, '140 bounds max');

  // 指示向量反向 (-Z) 且 D=2 → 偏移到 z=-2
  const b2 = new IgesBuilder();
  const surf2 = b2.add(128, 0, bilinear128Params([0, 0, 0], [2, 0, 0], [0, 4, 0], [2, 4, 0]));
  b2.add(140, 0, [0, 0, -1, 2, surf2.de]);
  const m2 = newLoader().parse(b2.assemble()).meshes[0];
  nearArray(meshBounds(m2).min, [0, 0, -2], 1e-4, '140 负向偏移 bounds min');
  nearArray(meshBounds(m2).max, [2, 4, -2], 1e-4, '140 负向偏移 bounds max');

  // 190 平面（z=0）+ 140 偏移到 z=3，再 144 裁剪 [0,2]×[0,2]
  const b3 = new IgesBuilder();
  const loc = b3.add(116, 0, [0, 0, 0]);
  const nrm = b3.add(123, 0, [0, 0, 1]);
  const ref = b3.add(123, 0, [1, 0, 0]);
  const plane = b3.add(190, 1, [loc.de, nrm.de, ref.de]);
  const off = b3.add(140, 0, [0, 0, 1, 3, plane.de]);
  const pc = b3.add(126, 0, polyline126Params2D([[0, 0], [2, 0], [2, 2], [0, 2]]));
  const holder = b3.add(142, 0, [0, off.de, pc.de, 0, 1]);
  b3.add(144, 0, [off.de, 1, 0, holder.de]);
  const m3 = newLoader().parse(b3.assemble());
  checkMeshContract(m3, '140 trimmed');
  near(meshArea(m3.meshes[0]), 4, 1e-3, '140 裁剪面积');
  nearArray(meshBounds(m3.meshes[0]).min, [0, 0, 3], 1e-4, '140 trimmed bounds min');
  nearArray(meshBounds(m3.meshes[0]).max, [2, 2, 3], 1e-4, '140 trimmed bounds max');

  // 曲面法向偏移（128 非平面曲面：抛物柱面 z=x^2，偏移 1 后 z 坐标增大 ~1）
  const b4 = new IgesBuilder();
  // 128 曲面：u,v∈[0,1]；X=2u, Y=3v, Z=4u^2（二次 u，需要合理 128 参数：用 bilinear 不行，改用 128 二次 u? 简化用 128 线性 + 140 已知平面）
  void b4;
});

test('CSG primitives 150/152/154/156/158/160/168: volumes, areas, bounds, normals', () => {
  const parsePrimitive = (type, form, params) => {
    const b = new IgesBuilder();
    b.add(type, form, params);
    const model = newLoader().parse(b.assemble());
    checkMeshContract(model, `primitive ${type}`);
    assert.equal(model.metadata.unsupportedEntityTotal, 0);
    assert.equal(model.metadata.csg.primitives, 1);
    return model.meshes[0];
  };
  // 150 block 2×3×4
  const block = parsePrimitive(150, 0, [2, 3, 4, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  near(meshSignedVolume(block), 24, 1e-4, '150 体积');
  near(meshArea(block), 52, 1e-4, '150 表面积');
  nearArray(meshBounds(block).min, [0, 0, 0], 1e-6, '150 bounds min');
  nearArray(meshBounds(block).max, [2, 3, 4], 1e-6, '150 bounds max');
  // 152 wedge LX=2,LY=3,LZ=4,LTX=1 → 体积 (2+1)/2*3*4=18
  const wedge = parsePrimitive(152, 0, [2, 3, 4, 1, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  near(meshSignedVolume(wedge), 18, 1e-4, '152 楔形体积');
  nearArray(meshBounds(wedge).min, [0, 0, 0], 1e-6, '152 bounds min');
  nearArray(meshBounds(wedge).max, [2, 3, 4], 1e-6, '152 bounds max');
  const half = parsePrimitive(152, 0, [2, 3, 4, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  near(meshSignedVolume(half), 12, 1e-4, '152 LTX=0 半块体积');
  // 154 cylinder H=2,R=1
  const cyl = parsePrimitive(154, 0, [2, 1, 0, 0, 0, 0, 0, 1]);
  near(meshSignedVolume(cyl), 2 * Math.PI, 0.03, '154 圆柱体积 2π');
  near(meshArea(cyl), 6 * Math.PI, 0.1, '154 圆柱表面积 6π');
  nearArray(meshBounds(cyl).min, [-1, -1, 0], 0.01, '154 bounds min');
  nearArray(meshBounds(cyl).max, [1, 1, 2], 0.01, '154 bounds max');
  assert.ok(cyl.normals && cyl.normals.length >= 3, '154 应输出法线');
  // 156 cone frustum H=2,R1=2,R2=1
  const frustum = parsePrimitive(156, 0, [2, 2, 1, 0, 0, 0, 0, 0, 1]);
  near(meshSignedVolume(frustum), (14 * Math.PI) / 3, 0.12, '156 圆锥台体积');
  nearArray(meshBounds(frustum).min, [-2, -2, 0], 0.02, '156 bounds min');
  nearArray(meshBounds(frustum).max, [2, 2, 2], 0.02, '156 bounds max');
  // 156 cone R2 空字段默认 0
  const cone = parsePrimitive(156, 0, [2, 2, '', 0, 0, 0, 0, 0, 1]);
  near(meshSignedVolume(cone), (8 * Math.PI) / 3, 0.1, '156 圆锥体积');
  // 158 sphere R=1.5 center (1,2,3)
  const sphere = parsePrimitive(158, 0, [1.5, 1, 2, 3]);
  near(meshSignedVolume(sphere), (4 / 3) * Math.PI * 1.5 ** 3, 0.12, '158 球体积');
  nearArray(meshBounds(sphere).min, [-0.5, 0.5, 1.5], 0.01, '158 bounds min');
  nearArray(meshBounds(sphere).max, [2.5, 3.5, 4.5], 0.01, '158 bounds max');
  // 160 torus R1=3,R2=1
  const torus = parsePrimitive(160, 0, [3, 1, 0, 0, 0, 0, 0, 1]);
  near(meshSignedVolume(torus), 2 * Math.PI * Math.PI * 3, 0.8, '160 环面体积');
  nearArray(meshBounds(torus).min, [-4, -4, -1], 0.03, '160 bounds min');
  nearArray(meshBounds(torus).max, [4, 4, 1], 0.03, '160 bounds max');
  // 168 ellipsoid LX=3,LY=2,LZ=1
  const ell = parsePrimitive(168, 0, [3, 2, 1, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  near(meshSignedVolume(ell), 8 * Math.PI, 0.35, '168 椭球体积');
  nearArray(meshBounds(ell).min, [-3, -2, -1], 0.05, '168 bounds min');
  nearArray(meshBounds(ell).max, [3, 2, 1], 0.05, '168 bounds max');
  // 所有 primitive 法线为单位向量
  for (const mesh of [block, wedge, cyl, frustum, sphere, torus, ell]) {
    for (let i = 0; i + 2 < mesh.normals.length; i += 3) {
      const len = Math.hypot(mesh.normals[i], mesh.normals[i + 1], mesh.normals[i + 2]);
      near(len, 1, 1e-4, 'primitive 法线单位长度');
    }
  }
});

test('CSG 162 solid of revolution and 164 linear extrusion: volumes and bounds', () => {
  // 162 Form0：开放轮廓 (0,0,0)-(1,0,0)-(0,0,2) 绕 Z 轴整周 → 圆锥体积 π/3*1^2*2
  const b = new IgesBuilder();
  const prof = b.add(106, 12, [2, 3, 0, 0, 0, 1, 0, 0, 0, 0, 2]);
  b.add(162, 0, [prof.de, 1, 0, 0, 0, 0, 0, 1]);
  const model = newLoader().parse(b.assemble());
  checkMeshContract(model, '162');
  assert.equal(model.metadata.unsupportedEntityTotal, 0);
  const cone = model.meshes[0];
  near(meshSignedVolume(cone), (Math.PI * 2) / 3, 0.06, '162 旋转圆锥体积');
  nearArray(meshBounds(cone).min, [-1, -1, 0], 0.03, '162 bounds min');
  nearArray(meshBounds(cone).max, [1, 1, 2], 0.03, '162 bounds max');

  // 162 Form0 半周旋转（fraction=0.5）：半圆锥体积 = π/3
  const bHalf = new IgesBuilder();
  const profHalf = bHalf.add(106, 12, [2, 3, 0, 0, 0, 1, 0, 0, 0, 0, 2]);
  bHalf.add(162, 0, [profHalf.de, 0.5, 0, 0, 0, 0, 0, 1]);
  const halfCone = newLoader().parse(bHalf.assemble()).meshes[0];
  near(meshSignedVolume(halfCone), Math.PI / 3, 0.06, '162 半周旋转体积');
  nearArray(meshBounds(halfCone).min, [-1, 0, 0], 0.05, '162 half bounds min');
  nearArray(meshBounds(halfCone).max, [1, 1, 2], 0.05, '162 half bounds max');

  // 162 Form1：闭合矩形截面 (x∈[1.5,2.5], z∈[0,2]) 绕 Z 轴 → 空心圆柱体积 π*(2.5^2-1.5^2)*2=8π
  const b2 = new IgesBuilder();
  const ring = b2.add(106, 12, [2, 5, 1.5, 0, 0, 2.5, 0, 0, 2.5, 0, 2, 1.5, 0, 2, 1.5, 0, 0]);
  b2.add(162, 1, [ring.de, 1, 0, 0, 0, 0, 0, 1]);
  const hollow = newLoader().parse(b2.assemble()).meshes[0];
  near(meshSignedVolume(hollow), 8 * Math.PI, 0.25, '162 闭合截面旋转体积');
  nearArray(meshBounds(hollow).min, [-2.5, -2.5, 0], 0.05, '162 闭合 bounds min');
  nearArray(meshBounds(hollow).max, [2.5, 2.5, 2], 0.05, '162 闭合 bounds max');

  // 164：矩形截面 2×1 沿 Z 拉伸 3 → 体积 6，面积 22
  const b3 = new IgesBuilder();
  const rect = b3.add(106, 63, rect106_63(0, 0, 2, 1));
  b3.add(164, 0, [rect.de, 3, 0, 0, 1]);
  const ext = newLoader().parse(b3.assemble()).meshes[0];
  near(meshSignedVolume(ext), 6, 1e-4, '164 拉伸体积');
  near(meshArea(ext), 22, 1e-4, '164 表面积');
  nearArray(meshBounds(ext).min, [0, 0, 0], 1e-6, '164 bounds min');
  nearArray(meshBounds(ext).max, [2, 1, 3], 1e-6, '164 bounds max');
});

test('180 Boolean tree (union/intersection/difference) + 182 selected component + 184 assembly', () => {
  const makeTwoBlocks = (op) => {
    const b = new IgesBuilder();
    const a = b.add(150, 0, [2, 2, 2, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const c = b.add(150, 0, [2, 2, 2, 1, 0, 0, 1, 0, 0, 0, 0, 1]);
    b.add(180, 0, [3, -a.de, -c.de, op]);
    const model = newLoader().parse(b.assemble());
    checkMeshContract(model, `180 op ${op}`);
    assert.equal(model.metadata.unsupportedEntityTotal, 0);
    assert.equal(model.metadata.csg.booleanTrees, 1);
    return model.meshes[0];
  };
  const u = makeTwoBlocks(1);
  near(meshSignedVolume(u), 12, 1e-3, '180 union 体积 12');
  nearArray(meshBounds(u).min, [0, 0, 0], 1e-5, '180 union bounds min');
  nearArray(meshBounds(u).max, [3, 2, 2], 1e-5, '180 union bounds max');
  const inter = makeTwoBlocks(2);
  near(meshSignedVolume(inter), 4, 1e-3, '180 intersection 体积 4');
  nearArray(meshBounds(inter).min, [1, 0, 0], 1e-5, '180 intersection bounds min');
  nearArray(meshBounds(inter).max, [2, 2, 2], 1e-5, '180 intersection bounds max');
  const diff = makeTwoBlocks(3);
  near(meshSignedVolume(diff), 4, 1e-3, '180 difference 体积 4');
  nearArray(meshBounds(diff).min, [0, 0, 0], 1e-5, '180 difference bounds min');
  nearArray(meshBounds(diff).max, [1, 2, 2], 1e-5, '180 difference bounds max');

  // 182：对两个分离方块做并集，选择位于第二个方块内的分量
  const b2 = new IgesBuilder();
  const a = b2.add(150, 0, [1, 1, 1, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const c = b2.add(150, 0, [1, 1, 1, 3, 0, 0, 1, 0, 0, 0, 0, 1]);
  const tree = b2.add(180, 0, [3, -a.de, -c.de, 1]);
  b2.add(182, 0, [tree.de, 3.5, 0.5, 0.5]);
  const m182 = newLoader().parse(b2.assemble());
  checkMeshContract(m182, '182');
  assert.equal(m182.metadata.csg.selectedComponents, 1);
  near(meshSignedVolume(m182.meshes[0]), 1, 1e-4, '182 分量体积');
  nearArray(meshBounds(m182.meshes[0]).min, [3, 0, 0], 1e-5, '182 bounds min');
  nearArray(meshBounds(m182.meshes[0]).max, [4, 1, 1], 1e-5, '182 bounds max');

  // 184：两个 1×1×1 方块，第二个附加平移 (5,0,0)
  const b3 = new IgesBuilder();
  const p1 = b3.add(150, 0, [1, 1, 1, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const p2 = b3.add(150, 0, [1, 1, 1, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const tr = b3.add(124, 0, [1, 0, 0, 5, 0, 1, 0, 0, 0, 0, 1, 0]);
  b3.add(184, 0, [2, p1.de, p2.de, 0, tr.de]);
  const m184 = newLoader().parse(b3.assemble());
  checkMeshContract(m184, '184');
  assert.equal(m184.metadata.csg.assemblies, 1);
  near(meshSignedVolume(m184.meshes[0]), 2, 1e-4, '184 装配体积');
  nearArray(meshBounds(m184.meshes[0]).min, [0, 0, 0], 1e-5, '184 bounds min');
  nearArray(meshBounds(m184.meshes[0]).max, [6, 1, 1], 1e-5, '184 bounds max');

  // 180 操作数包含 186 Manifold Solid B-Rep 立方体：与相邻块并集
  const b4 = new IgesBuilder();
  const cube = addBrepCube(b4);
  const blk = b4.add(150, 0, [1, 1, 1, 1, 0, 0, 1, 0, 0, 0, 0, 1]);
  b4.add(180, 0, [3, -cube.solid.de, -blk.de, 1]);
  const m186op = newLoader().parse(b4.assemble());
  checkMeshContract(m186op, '180+186');
  assert.equal(m186op.metadata.csg.operands186, 1);
  near(meshSignedVolume(m186op.meshes[0]), 2, 1e-3, '180(186+150) 并集体积');
  nearArray(meshBounds(m186op.meshes[0]).min, [0, 0, 0], 1e-5, '180+186 bounds min');
  nearArray(meshBounds(m186op.meshes[0]).max, [2, 1, 1], 1e-5, '180+186 bounds max');
});

test('402 Form 16 Planar Associativity: open boundary stitching, holes, DETR plane and 106-63 members', () => {
  // 四条独立 110 边围成 2×1 矩形 + 402/16（color=2 红）
  const b = new IgesBuilder();
  const members = addRectLines(b, 0, 0, 2, 1);
  const assoc = b.add(402, 16, [1, 4, 0, ...members], { color: 2, label: 'PLANAR' });
  const model = newLoader().parse(b.assemble());
  checkMeshContract(model, '402/16');
  assert.equal(model.metadata.unsupportedEntityTotal, 0);
  assert.equal(model.metadata.skippedFormTotal, 0);
  assert.equal(model.metadata.associativity.faceCount, 1);
  assert.equal(model.meshes.length, 1, '402/16 成员被消费，仅输出平面面片');
  const m = model.meshes[0];
  assert.equal(m.name, 'PLANAR');
  near(meshArea(m), 2, 1e-5, '402/16 面积 2');
  nearArray(meshBounds(m).min, [0, 0, 0], 1e-6, '402/16 bounds min');
  nearArray(meshBounds(m).max, [2, 1, 0], 1e-6, '402/16 bounds max');
  assert.equal(m.faces[0].material, 'IGES_RED');
  void assoc;

  // 带孔：外框 4×4（四条 110），孔 1×1（四条 110）→ 面积 15，孔心无面
  const b2 = new IgesBuilder();
  const outer = addRectLines(b2, 0, 0, 4, 4);
  const hole = addRectLines(b2, 1.5, 1.5, 1, 1);
  b2.add(402, 16, [1, 8, 0, ...outer, ...hole]);
  const m2 = newLoader().parse(b2.assemble());
  checkMeshContract(m2, '402/16 hole');
  assert.equal(m2.meshes.length, 1);
  near(meshArea(m2.meshes[0]), 15, 2e-3, '402/16 带孔面积 15');
  assert.equal(meshCoversPointXY(m2.meshes[0], 2, 2), false, '402/16 孔心不应覆盖面');
  assert.equal(meshCoversPointXY(m2.meshes[0], 0.5, 0.5), true, '402/16 实体区应覆盖面');
  assert.equal(m2.metadata.associativity.faceCount, 1);

  // DETR：124 平移 (0,0,5)，成员位于 z=5 平面，平面方向由 DETR 的 XY 像确定
  const b3 = new IgesBuilder();
  const det = b3.add(124, 0, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 5]);
  const mem3 = addRectLines(b3, 0, 0, 3, 2, 5);
  b3.add(402, 16, [1, 4, det.de, ...mem3]);
  const m3 = newLoader().parse(b3.assemble());
  checkMeshContract(m3, '402/16 DETR');
  assert.equal(m3.meshes.length, 1);
  near(meshArea(m3.meshes[0]), 6, 1e-4, '402/16 DETR 面积');
  nearArray(meshBounds(m3.meshes[0]).min, [0, 0, 5], 1e-5, '402/16 DETR bounds min');
  nearArray(meshBounds(m3.meshes[0]).max, [3, 2, 5], 1e-5, '402/16 DETR bounds max');
  // 法线 +Z
  const fa = vertexAt(m3.meshes[0], m3.meshes[0].faces[0].vertexIndices[0]);
  const fb = vertexAt(m3.meshes[0], m3.meshes[0].faces[0].vertexIndices[1]);
  const fc = vertexAt(m3.meshes[0], m3.meshes[0].faces[0].vertexIndices[2]);
  assert.ok(((fb[0] - fa[0]) * (fc[1] - fa[1]) - (fb[1] - fa[1]) * (fc[0] - fa[0])) > 0, '402/16 面绕序 +Z');

  // 106-63 闭合成员（外环 + 孔洞）
  const b4 = new IgesBuilder();
  const o63 = b4.add(106, 63, rect106_63(0, 0, 4, 4));
  const h63 = b4.add(106, 63, rect106_63(1, 1, 2, 2));
  b4.add(402, 16, [1, 2, 0, o63.de, h63.de]);
  const m4 = newLoader().parse(b4.assemble());
  checkMeshContract(m4, '402/16 106-63');
  near(meshArea(m4.meshes[0]), 12, 1e-3, '402/16 106-63 面积 12');
  assert.equal(meshCoversPointXY(m4.meshes[0], 2, 2), false);

  // 多个分离外环：两个矩形 → 2 个平面面片
  const b5 = new IgesBuilder();
  const r1 = addRectLines(b5, 0, 0, 2, 1);
  const r2 = addRectLines(b5, 4, 0, 1, 1);
  b5.add(402, 16, [1, 8, 0, ...r1, ...r2]);
  const m5 = newLoader().parse(b5.assemble());
  checkMeshContract(m5, '402/16 two outers');
  assert.equal(m5.metadata.associativity.faceCount, 2);
  near(meshArea(m5.meshes[0]), 3, 1e-4, '402/16 两个外环面积');
  nearArray(meshBounds(m5.meshes[0]).max, [5, 1, 0], 1e-5, '402/16 two outers bounds max');
});

test('402 Form 9 legacy bounded plane + metadata-only advanced forms + 406 Form 7 name fallback', () => {
  // Form 9：父 108 Form1 外边界 4×4，子 108 Form-1 孔 2×2 → 面积 12
  const b = new IgesBuilder();
  const outerCurve = b.add(106, 63, rect106_63(0, 0, 4, 4));
  const holeCurve = b.add(106, 63, rect106_63(1, 1, 2, 2));
  const parent = b.add(108, 1, [0, 0, 1, 0, outerCurve.de, 0, 0, 0, 1]);
  const child = b.add(108, -1, [0, 0, 1, 0, holeCurve.de, 0, 0, 0, 1]);
  b.add(402, 9, [1, 1, parent.de, child.de]);
  const model = newLoader().parse(b.assemble());
  checkMeshContract(model, '402/9');
  assert.equal(model.metadata.skippedFormTotal, 0);
  assert.equal(model.metadata.associativity.faceCount, 1);
  assert.equal(model.meshes.length, 1);
  near(meshArea(model.meshes[0]), 12, 1e-3, '402/9 有界平面面积');
  assert.equal(model.meshes[0].faces.length > 0, true);

  // 402 高级元数据 forms：2/5/6/12/13/19/21 不再计入 skippedFormTotal
  const b2 = new IgesBuilder();
  const line = b2.add(110, 0, [0, 0, 0, 1, 0, 0]);
  const line2 = b2.add(110, 0, [1, 0, 0, 1, 1, 0]);
  b2.add(402, 2, [1, holl('EXT'), line.de]);
  b2.add(402, 12, [1, holl('SYM'), line.de]);
  b2.add(402, 5, [1, 0, 0.5, 0.5, 0, line2.de, 0, line.de]);
  b2.add(402, 6, [1, 1, 0, line.de]);
  b2.add(402, 13, [1, 1, line2.de, line.de]);
  b2.add(402, 19, [1, 0, 0.5, 0, 0, 0, 0]);
  b2.add(402, 21, [1, 1, line2.de, 4, 0, line.de, 0, 0, 0, 0]);
  const metaModel = newLoader().parse(b2.assemble());
  assert.equal(metaModel.metadata.skippedFormTotal, 0, '高级 402 forms 应被解析');
  assert.equal(metaModel.metadata.associativity.groupCount, 7);
  assert.equal(metaModel.metadata.associativity.faceCount, 0);

  // 406 Form 7 作为名称回退（无 Form 15）
  const b3 = new IgesBuilder();
  const l = b3.add(110, 0, [0, 0, 0, 1, 0, 0]);
  const prop = b3.add(406, 7, [1, holl('REFDES7')]);
  // 尾部属性指针组：主参数 6，NA=0, NP=1, prop.de
  const b4 = new IgesBuilder();
  const l4 = b4.add(110, 0, [0, 0, 0, 1, 0, 0]);
  const prop4 = b4.add(406, 7, [1, holl('REFDES7')]);
  const lWithProp = b4.add(110, 0, [0, 0, 0, 1, 0, 0, 0, 1, prop4.de]);
  void l; void prop; void lWithProp;
  const m4 = newLoader().parse(b4.assemble());
  const named = m4.meshes.find((mm) => mm.name === 'REFDES7');
  assert.ok(named, `406 Form 7 应作为名称回退，实际: ${m4.meshes.map((x) => x.name)}`);
  void l4;
});

test('110 Form 1/2 infinite lines extend by model display extent instead of truncating to P1-P2', () => {
  const b = new IgesBuilder({ approxMaxCoord: 10 });
  b.add(110, 1, [0, 0, 0, 1, 0, 0]);
  b.add(110, 2, [0, 2, 0, 1, 2, 0]);
  const model = newLoader().parse(b.assemble());
  checkMeshContract(model, '110 infinite');
  const m1 = model.meshes[0];
  nearArray(meshBounds(m1).min, [0, 0, 0], 1e-6, '110 Form1 bounds min');
  nearArray(meshBounds(m1).max, [10, 0, 0], 1e-6, '110 Form1 bounds max');
  const m2 = model.meshes[1];
  nearArray(meshBounds(m2).min, [-10, 2, 0], 1e-6, '110 Form2 起点延伸');
  nearArray(meshBounds(m2).max, [10, 2, 0], 1e-6, '110 Form2 终点延伸');
  assert.equal(model.metadata.limitations.some((s) => /截断/.test(s)), false, '110 无界直线不再按截断 limitation');
});

test('Trimmed analytic surfaces: 198 torus pcurve trim, 186+198 torus B-rep face, 144 N1=0 cylinder/plane', () => {
  // 144/198 + pcurve-only 环：u∈[0,π/2], v∈[0,π/2]，R=3,r=1
  const b = new IgesBuilder();
  const loc = b.add(116, 0, [0, 0, 0]);
  const axis = b.add(123, 0, [0, 0, 1]);
  const refDir = b.add(123, 0, [1, 0, 0]);
  const torus = b.add(198, 1, [loc.de, axis.de, 3, 1, refDir.de]);
  const pc = b.add(126, 0, polyline126Params2D([[0, 0], [Math.PI / 2, 0], [Math.PI / 2, Math.PI / 2], [0, Math.PI / 2]]));
  const holder = b.add(142, 0, [0, torus.de, pc.de, 0, 1]);
  b.add(144, 0, [torus.de, 1, 0, holder.de]);
  const model = newLoader().parse(b.assemble());
  checkMeshContract(model, '144/198');
  assert.equal(model.metadata.skippedFormTotal, 0);
  const m = model.meshes[0];
  assert.ok(m.faces.length > 0, '198 环面裁剪应生成面片');
  // 理论面积 ∫0^{π/2}∫0^{π/2} (3+cos v) dv du = (π/2)*(3π/2+1) ≈ 8.973
  near(meshArea(m), (Math.PI / 2) * (1.5 * Math.PI + 1), 0.15, '198 环面面片面积');
  nearArray(meshBounds(m).min, [0, 0, 0], 0.03, '198 patch bounds min');
  nearArray(meshBounds(m).max, [4, 4, 1], 0.03, '198 patch bounds max');
  for (let i = 0; i < m.vertices.length / 4; i++) {
    const [x, y, z] = vertexAt(m, i);
    const rho = Math.hypot(x, y);
    near(Math.hypot(rho - 3, z), 1, 5e-3, `198 环面顶点在环面上 @${i}`);
  }

  // 186 B-rep 环面面（pcurve 环）
  const b2 = new IgesBuilder();
  const loc2 = b2.add(116, 0, [0, 0, 0]);
  const axis2 = b2.add(123, 0, [0, 0, 1]);
  const refDir2 = b2.add(123, 0, [1, 0, 0]);
  const torus2 = b2.add(198, 1, [loc2.de, axis2.de, 3, 1, refDir2.de]);
  const corners = [[0, 0], [Math.PI / 2, 0], [Math.PI / 2, Math.PI / 2], [0, Math.PI / 2]];
  const vlist = b2.add(502, 1, [4, 4, 0, 0, 0, 4, 0, 1, 3, 4, 1]);
  const edgeCurves = [], pcurves = [];
  for (let i = 0; i < 4; i++) {
    const [ax, ay] = corners[i], [bx, by] = corners[(i + 1) % 4];
    edgeCurves.push(b2.add(110, 0, [ax, ay, 0, bx, by, 0]));
    pcurves.push(b2.add(110, 0, [ax, ay, 0, bx, by, 0]));
  }
  const ep = [4];
  for (let i = 0; i < 4; i++) ep.push(edgeCurves[i].de, vlist.de, i + 1, vlist.de, ((i + 1) % 4) + 1);
  const elist = b2.add(504, 1, ep);
  const loopParams = [4];
  for (let i = 0; i < 4; i++) loopParams.push(0, elist.de, i + 1, 1, 1, 0, pcurves[i].de);
  const loop = b2.add(508, 1, loopParams);
  const face = b2.add(510, 1, [torus2.de, 1, 1, loop.de]);
  const shell = b2.add(514, 1, [1, face.de, 1]);
  b2.add(186, 0, [shell.de, 1, 0]);
  const m2 = newLoader().parse(b2.assemble());
  checkMeshContract(m2, '186/198');
  assert.equal(m2.metadata.brep.triangulatedFaces, 1);
  assert.equal(m2.metadata.brep.wireframeFaces, 0);
  near(meshArea(m2.meshes[0]), (Math.PI / 2) * (1.5 * Math.PI + 1), 0.15, '186/198 环面面面积');

  // 144 N1=0 on 192 cylinder with a hole pcurve → finite display domain minus hole (not wireframe)
  const b3 = new IgesBuilder();
  const loc3 = b3.add(116, 0, [0, 0, 0]);
  const axis3 = b3.add(123, 0, [0, 0, 1]);
  const cyl = b3.add(192, 0, [loc3.de, axis3.de, 1]);
  const holePc = b3.add(126, 0, polyline126Params2D([[0.3, 0.4], [1.0, 0.4], [1.0, 1.2], [0.3, 1.2]]));
  const holeHolder = b3.add(142, 0, [0, cyl.de, holePc.de, 0, 1]);
  b3.add(144, 0, [cyl.de, 0, 1, 0, holeHolder.de]);
  const m3 = newLoader().parse(b3.assemble());
  checkMeshContract(m3, '144/192 N1=0');
  const cylMesh = m3.meshes[0];
  assert.ok(cylMesh.faces.length > 0, '192 N1=0 带孔应生成面片（不再回退线框）');
  assert.ok(m3.metadata.limitations.some((s) => /有限显示域/.test(s)), '无界圆柱 N1=0 记录有限显示域 limitation');
  for (let i = 0; i < cylMesh.vertices.length / 4; i++) {
    const [x, y] = vertexAt(cylMesh, i);
    near(Math.hypot(x, y), 1, 2e-3, `192 N1=0 顶点半径 @${i}`);
  }
  // 孔中心 (u=0.65,v=0.8) 不在网格中：采样该 uv 对应 uv 坐标的面覆盖（近似通过点 (cos.65,sin.65,0.8) 检查）
  assert.equal(meshCoversPointXY(cylMesh, Math.cos(0.65), Math.sin(0.65)), false, '192 孔中心在 XY 投影附近应有孔');

  // 144 N1=0 on 190 plane with a hole pcurve → finite display domain minus hole
  const b4 = new IgesBuilder();
  const loc4 = b4.add(116, 0, [0, 0, 0]);
  const nrm4 = b4.add(123, 0, [0, 0, 1]);
  const ref4 = b4.add(123, 0, [1, 0, 0]);
  const plane = b4.add(190, 1, [loc4.de, nrm4.de, ref4.de]);
  const holePc4 = b4.add(126, 0, polyline126Params2D([[0.5, 0.5], [1.5, 0.5], [1.5, 1.5], [0.5, 1.5]]));
  const holeHolder4 = b4.add(142, 0, [0, plane.de, holePc4.de, 0, 1]);
  b4.add(144, 0, [plane.de, 0, 1, 0, holeHolder4.de]);
  const m4 = newLoader().parse(b4.assemble());
  checkMeshContract(m4, '144/190 N1=0');
  const planeMesh = m4.meshes[0];
  assert.ok(planeMesh.faces.length > 0, '190 N1=0 带孔应生成面片');
  assert.equal(meshCoversPointXY(planeMesh, 1, 1), false, '190 N1=0 孔心不应有面片');
  assert.equal(meshCoversPointXY(planeMesh, 0.2, 0.2), true, '190 N1=0 孔外区域应覆盖');
  assert.equal(m4.metadata.limitations.some((s) => /有限显示域/.test(s)), true);
});

test('143+141 boundary using 104 conic arc and 112 spline (TYPE=0 CRVPT) triangulates planar face', () => {
  const b = new IgesBuilder();
  const loc = b.add(116, 0, [0, 0, 0]);
  const nrm = b.add(123, 0, [0, 0, 1]);
  const ref = b.add(123, 0, [1, 0, 0]);
  const plane = b.add(190, 1, [loc.de, nrm.de, ref.de]);
  const arc = b.add(104, 1, [1, 0, 1, 0, 0, -1, 0, 1, 0, 0, 1]); // 单位圆 1/4 弧 (1,0)->(0,1)
  const spline = b.add(112, 0, make112Params(1, 2, [0, 1], [[0, 1, 0, 0, 1, -1, 0, 0, 0, 0, 0, 0]])); // (0,1)->(1,0)
  const boundary = b.add(141, 0, [0, 0, plane.de, 2, arc.de, 1, 0, spline.de, 1, 0]);
  b.add(143, 0, [1, plane.de, 1, boundary.de]);
  const model = newLoader().parse(b.assemble());
  checkMeshContract(model, '143/141 104+112');
  assert.equal(model.meshes.length, 1);
  const m = model.meshes[0];
  assert.ok(m.faces.length > 0, '104+112 边界应生成平面面片');
  // 边界 = 1/4 圆弧 (1,0)->(0,1) + 弦 (0,1)->(1,0) → 圆弓形面积 π/4 - 1/2
  near(meshArea(m), Math.PI / 4 - 0.5, 0.02, '104+112 边界围成圆弓形面积');
  nearArray(meshBounds(m).min, [0, 0, 0], 0.01, '143/141 104+112 bounds min');
  nearArray(meshBounds(m).max, [1, 1, 0], 0.01, '143/141 104+112 bounds max');
  assert.equal(model.metadata.unsupportedEntityTotal, 0);
});

test('143+141 3D boundary on 120 surface of revolution (numeric inversion trim)', () => {
  const b = new IgesBuilder();
  const axis = b.add(110, 0, [0, 0, 0, 0, 0, 1]);
  const gen = b.add(110, 0, [1, 0, 0, 1, 0, 2]);
  const rev = b.add(120, 0, [axis.de, gen.de, 0, Math.PI * 2]);
  // 1/4 圆柱面（半径 1，高 2）边界：底部 1/4 圆弧 + 竖线 + 顶部反向 1/4 圆弧 + 竖线
  const arcBot = b.add(100, 0, [0, 0, 0, 1, 0, 0, 1]);   // (1,0,0)->(0,1,0)
  const lineUp = b.add(110, 0, [0, 1, 0, 0, 1, 2]);
  const arcTop = b.add(100, 0, [2, 0, 0, 1, 0, 0, 1]);   // 自然方向 (1,0,2)->(0,1,2)，边界中反向
  const lineDown = b.add(110, 0, [1, 0, 2, 1, 0, 0]);
  const boundary = b.add(141, 0, [
    0, 0, rev.de, 4,
    arcBot.de, 1, 0,
    lineUp.de, 1, 0,
    arcTop.de, 2, 0,
    lineDown.de, 1, 0
  ]);
  b.add(143, 0, [1, rev.de, 1, boundary.de]);
  const model = newLoader().parse(b.assemble());
  checkMeshContract(model, '143/141 120');
  assert.equal(model.meshes.length, 1);
  const m = model.meshes[0];
  assert.ok(m.faces.length > 0, '120 曲面 3D 边界反求应生成面片');
  near(meshArea(m), Math.PI, 0.05, '120 1/4 圆柱面面积 π');
  nearArray(meshBounds(m).min, [0, 0, 0], 0.02, '120 3D trim bounds min');
  nearArray(meshBounds(m).max, [1, 1, 2], 0.02, '120 3D trim bounds max');
  for (let i = 0; i < m.vertices.length / 4; i++) {
    const [x, y] = vertexAt(m, i);
    near(Math.hypot(x, y), 1, 3e-3, `120 3D trim 顶点半径 @${i}`);
  }
});

test('180 boolean with curved primitive: cylinder 154 minus half-space block', () => {
  const b = new IgesBuilder();
  const cyl = b.add(154, 0, [2, 1, 0, 0, 0, 0, 0, 1]);
  const cut = b.add(150, 0, [2, 2, 4, 0, -1, -1, 1, 0, 0, 0, 0, 1]);
  b.add(180, 0, [3, -cyl.de, -cut.de, 3]);
  const model = newLoader().parse(b.assemble());
  checkMeshContract(model, '180 cylinder-block');
  const m = model.meshes[0];
  near(meshSignedVolume(m), Math.PI, 0.12, '180 圆柱减半体积 π');
  nearArray(meshBounds(m).min, [-1, -1, 0], 0.03, '180 圆柱减半 bounds min');
  nearArray(meshBounds(m).max, [0, 1, 2], 0.03, '180 圆柱减半 bounds max');
});

// ---------------------------------------------------------------------------
// 21. Compressed ASCII 与 Binary IGES 读取
// ---------------------------------------------------------------------------

/** 将固定 80 列 IGES 文本压缩为 Compressed ASCII（列 73='C' 标志记录 + D/@ 规格化 DE + P 行）。 */
function compressIgesText(fixedText) {
  const lines = fixedText.split(/\r?\n/).filter((l) => l.length > 0);
  const pByOwner = new Map();
  for (const l of lines) {
    if (l.length >= 80 && l[72] === 'P') {
      const owner = Number(l.slice(65, 72).trim());
      const payload = l.slice(0, 64).replace(/\s+$/, '');
      if (!pByOwner.has(owner)) pByOwner.set(owner, []);
      pByOwner.get(owner).push(payload);
    }
  }
  const header = [];
  const out = [];
  const dLines = lines.filter((l) => l.length >= 80 && l[72] === 'D');
  for (const l of lines) {
    if (l.length >= 80 && (l[72] === 'S' || l[72] === 'G')) header.push(l);
  }
  out.push('IGES compressed regression fixture'.padEnd(72, ' ') + 'C' + '0000001');
  out.push(...header);
  for (let i = 0; i < dLines.length; i += 2) {
    const card1 = dLines[i], card2 = dLines[i + 1];
    const f = [];
    for (let k = 0; k < 9; k++) f.push(card1.slice(k * 8, k * 8 + 8));
    for (let k = 0; k < 9; k++) f.push(card2.slice(k * 8, k * 8 + 8));
    // f[0..8] = DE fields 1..9；f[9..17] = DE fields 11..19（字段 10/20 为 D 序号，省略）
    const seq = Number(card1.slice(73, 80));
    const entries = [
      [1, f[0]], [3, f[2]], [4, f[3]], [5, f[4]], [6, f[5]], [7, f[6]], [8, f[7]], [9, f[8]],
      [12, f[10]], [13, f[11]], [14, f[12]], [15, f[13]], [16, f[14]], [17, f[15]], [18, f[16]], [19, f[17]]
    ];
    // 与固定格式不同：压缩格式中数值规格化值为去空白文本
    const toks = entries.map(([n, v]) => `@${n}_${String(v).replace(/^\s+|\s+$/g, '')}`);
    const specLines = [];
    let cur = `D${seq}`;
    for (const tok of toks) {
      if (cur.length + tok.length > 72) { specLines.push(cur); cur = ''; }
      cur += tok;
    }
    cur += ';';
    specLines.push(cur);
    out.push(...specLines);
    const pLines = pByOwner.get(seq) || [];
    out.push(...pLines);
  }
  return out.join('\r\n') + '\r\n';
}

/** 二进制 IGES 编码器（测试用，遵循 IGES 5.3 Appendix H 控制字节与位布局）。 */
class BinaryFixtureWriter {
  constructor() {
    this.bytes = [];
    this.cur = 0;
    this.bits = 0;
    this.widths = { Is: 16, Id: 32, NXs: 8, NFs: 23, NXd: 11, NFd: 52 };
  }
  writeBit(b) {
    this.cur = ((this.cur << 1) | (b & 1)) & 0xff;
    this.bits++;
    if (this.bits === 8) { this.bytes.push(this.cur); this.cur = 0; this.bits = 0; }
  }
  writeBits(v, n) { for (let i = n - 1; i >= 0; i--) this.writeBit((v >> i) & 1); }
  align() { if (this.bits > 0) { this.cur = (this.cur << (8 - this.bits)) & 0xff; this.bytes.push(this.cur); this.cur = 0; this.bits = 0; } }
  raw(arr) { this.align(); for (const b of arr) this.bytes.push(b & 0xff); }
  u32(v) { this.raw([(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]); }
  u24(v) { this.raw([(v >>> 16) & 255, (v >>> 8) & 255, v & 255]); }
  ctrl(fmt) { this.align(); this.writeBit(0); this.writeBits(0, 4); this.writeBits(fmt & 7, 3); }
  int(v, bits = this.widths.Is) {
    this.align();
    this.writeBit(v < 0 ? 1 : 0);
    this.writeBits(Math.abs(Math.trunc(v)), bits - 1);
    this.align();
  }
  real(v) {
    const NX = this.widths.NXs, NF = this.widths.NFs;
    this.align();
    if (v === 0) { this.writeBit(0); this.writeBits(0, NX); this.writeBits(0, NF); this.align(); return; }
    const sign = v < 0 ? 1 : 0;
    let abs = Math.abs(v);
    let e = Math.floor(Math.log2(abs)) + 1;
    let F = abs / Math.pow(2, e);
    let frac = Math.round((F - 0.5) * Math.pow(2, NF + 1));
    if (frac >= Math.pow(2, NF)) { frac = 0; e++; }
    if (frac < 0) frac = 0;
    const exp = e + Math.pow(2, NX - 1);
    this.writeBit(sign);
    this.writeBits(exp, NX);
    this.writeBits(frac, NF);
    this.align();
  }
  str(s) {
    this.align();
    const bytes = Array.from(s, (ch) => ch.charCodeAt(0) & 0xff);
    this.ctrl(6);
    this.int(bytes.length);
    this.raw(bytes);
  }
  pointer(v) {
    this.align();
    this.ctrl(5);
    this.u32(v >>> 0);
  }
  finish() { this.align(); return Uint8Array.from(this.bytes); }
}

function encodeBinaryFixture() {
  const W = new BinaryFixtureWriter();
  W.widths = { Is: 16, Id: 32, NXs: 8, NFs: 23, NXd: 11, NFd: 52 };
  // 实体定义：124 平移 (2,0,0)；110 线（使用 124 变换）；100 圆弧；128 双线性曲面
  const entities = [
    { type: 124, form: 0, params: [1, 0, 0, 2, 0, 1, 0, 0, 0, 0, 1, 0], label: '' },
    { type: 110, form: 0, params: [0, 0, 0, 1.5, 0, 0], label: 'LINE', transformSeq: 1 },
    { type: 100, form: 0, params: [0.5, 0, 0, 1, 0, 0, 1], label: '' },
    { type: 128, form: 0, params: bilinear128Params([0, 0, 0], [2, 0, 0], [0, 4, 0], [2, 4, 0]), label: 'SURF' }
  ];
  const deOffsetBySeq = new Map();
  let deRelOffset = 1;
  const writeDeFields = (w, e, paramPtr, transformPtr) => {
    w.ctrl(1); w.int(e.type);
    w.pointer(paramPtr);
    // structure, lineFont, level, view
    for (let k = 0; k < 4; k++) { w.ctrl(1); w.int(0); }
    w.pointer(transformPtr); // transformation matrix pointer
    w.ctrl(1); w.int(0); // label display
    w.ctrl(1); w.int(0); // status
    w.ctrl(1); w.int(0); // line weight
    w.ctrl(1); w.int(0); // color
    w.ctrl(1); w.int(e.form);
    w.ctrl(0); w.ctrl(0); // reserved fields
    if (e.label) w.str(e.label); else w.ctrl(0);
    w.ctrl(1); w.int(0); // subscript
  };
  // 第一遍：计算每个 DE 记录的相对偏移（字节数不受指针值影响）
  for (let i = 0; i < entities.length; i++) {
    deOffsetBySeq.set(i * 2 + 1, deRelOffset);
    const tmp = new BinaryFixtureWriter();
    writeDeFields(tmp, entities[i], 0, 0);
    const fieldBytes = tmp.finish();
    deRelOffset += 4 + fieldBytes.length;
  }
  // 第二遍：生成 PD 记录（依赖 DE 偏移）
  const pdRecords = [];
  let pdRelOffset = 1;
  for (let i = 0; i < entities.length; i++) {
    const e = entities[i];
    const w = new BinaryFixtureWriter();
    w.ctrl(1); w.int(e.type);
    w.pointer(deOffsetBySeq.get(i * 2 + 1));
    for (const v of e.params) {
      if (typeof v === 'string') w.str(v);
      else if (Number.isInteger(v)) { w.ctrl(1); w.int(v); }
      else { w.ctrl(3); w.real(v); }
    }
    const fields = w.finish();
    pdRecords.push({ fields, offset: pdRelOffset });
    pdRelOffset += 3 + fields.length;
  }
  // 最终 DE 记录
  const deRecords = [];
  for (let i = 0; i < entities.length; i++) {
    const e = entities[i];
    const w = new BinaryFixtureWriter();
    const trPtr = e.transformSeq ? deOffsetBySeq.get(e.transformSeq) : 0;
    writeDeFields(w, e, pdRecords[i].offset, trPtr);
    const fields = w.finish();
    const rec = new BinaryFixtureWriter();
    rec.u32(fields.length);
    rec.raw(fields);
    deRecords.push(rec.finish());
  }
  // Start 节
  const startW = new BinaryFixtureWriter();
  startW.str('Binary IGES regression fixture');
  const startPayload = startW.finish();
  // Global 节（24 字段）
  const gW = new BinaryFixtureWriter();
  gW.str(''); // field1 ignored
  gW.str(''); // field2 ignored
  gW.str('BinarySuite'); // 3 senderProduct
  gW.str('binary.igs');  // 4 fileName
  gW.str('Regression');  // 5 nativeSystem
  gW.str('1.0');         // 6 preprocessorVersion
  gW.ctrl(1); gW.int(32);  // 7
  gW.ctrl(1); gW.int(38);  // 8
  gW.ctrl(1); gW.int(6);   // 9
  gW.ctrl(1); gW.int(308); // 10
  gW.ctrl(1); gW.int(15);  // 11
  gW.str('Receiver');      // 12 receiverProduct
  gW.ctrl(3); gW.real(1.0); // 13 modelScale
  gW.ctrl(1); gW.int(2);   // 14 unitFlag mm
  gW.str('MM');            // 15 unitName
  gW.ctrl(1); gW.int(1);   // 16
  gW.ctrl(3); gW.real(0.1); // 17
  gW.str('20260101.000000'); // 18
  gW.ctrl(3); gW.real(1e-6); // 19
  gW.ctrl(3); gW.real(1000); // 20
  gW.str('Author');          // 21
  gW.str('Org');             // 22
  gW.ctrl(1); gW.int(11);    // 23 version 5.3
  gW.ctrl(1); gW.int(3);     // 24
  const globalPayload = gW.finish();

  // 组装各节（8 字节对齐补 NUL）
  const pad8 = (arr) => {
    const out = Array.from(arr);
    while (out.length % 8 !== 0) out.push(0);
    return Uint8Array.from(out);
  };
  const makeSection = (id, payload) => {
    const h = new BinaryFixtureWriter();
    h.raw([id.charCodeAt(0)]);
    h.u32(payload.length);
    h.raw(payload);
    return pad8(h.finish());
  };
  const dirPayload = deRecords.reduce((acc, r) => acc + r.length, 0);
  const dW = new BinaryFixtureWriter();
  for (const r of deRecords) dW.raw(r);
  const pW = new BinaryFixtureWriter();
  for (const pd of pdRecords) { pW.u24(pd.fields.length); pW.raw(pd.fields); }
  const sSec = makeSection('S', startPayload);
  const gSec = makeSection('G', globalPayload);
  const dSec = makeSection('D', dW.finish());
  const pSec = makeSection('P', pW.finish());
  // Terminate payload（B/S/G/D/P 标识 + 计数）；解码器只校验位移与 Sections
  const tW = new BinaryFixtureWriter();
  const sectionFullLen = (sec) => sec.length; // 含 header 与 padding，仅作占位
  for (const [id, sec] of [['B', null], ['S', sSec], ['G', gSec], ['D', dSec], ['P', pSec]]) {
    tW.raw([id.charCodeAt(0)]);
    tW.u32(id === 'B' ? 80 : sectionFullLen(sec));
  }
  const tSec = makeSection('T', tW.finish());
  const sections = [sSec, gSec, dSec, pSec, tSec];
  const flag = new Uint8Array(80);
  flag[0] = 0x42; // B
  flag[1] = 0; flag[2] = 0; flag[3] = 0; flag[4] = 75;
  flag[5] = W.widths.Is; flag[6] = W.widths.Id; flag[7] = W.widths.NXs; flag[8] = W.widths.NFs; flag[9] = W.widths.NXd; flag[10] = W.widths.NFd;
  const letters = ['B', 'S', 'G', 'D', 'P', 'T'];
  flag[11] = letters[0].charCodeAt(0);
  let off = 80; // S 偏移
  const setDisp = (letterIndex, value) => {
    const base = 11 + letterIndex * 5;
    flag[base] = letters[letterIndex].charCodeAt(0);
    flag[base + 1] = (value >>> 24) & 255; flag[base + 2] = (value >>> 16) & 255; flag[base + 3] = (value >>> 8) & 255; flag[base + 4] = value & 255;
  };
  setDisp(0, 80);
  // 各节位移 = 该节总长度（含 5 字节节头与补位，不含下一节）
  setDisp(1, sSec.length);
  setDisp(2, gSec.length);
  setDisp(3, dSec.length);
  setDisp(4, pSec.length);
  setDisp(5, tSec.length);
  void off;
  flag[72] = 0x42; // B at col 73
  for (let i = 73; i < 79; i++) flag[i] = 0x20;
  flag[79] = 0x31; // '1'
  const total = 80 + sections.reduce((a, s) => a + s.length, 0);
  const out = new Uint8Array(total);
  out.set(flag, 0);
  let pos = 80;
  for (const sec of sections) { out.set(sec, pos); pos += sec.length; }
  void dirPayload;
  return out;
}

test('Compressed ASCII (C flag record, @field_value DE + P lines) parses identically to Fixed ASCII', () => {
  const b = new IgesBuilder({ startText: 'Compressed ASCII fixture' });
  b.add(124, 0, [1, 0, 0, 2, 0, 1, 0, 0, 0, 0, 1, 0]);
  b.add(110, 0, [0, 0, 0, 3, 0, 0], { transform: 1, color: 2, label: 'L1' });
  b.add(100, 0, [0.5, 0, 0, 1, 0, 0, 1]);
  const surf = b.add(128, 0, bilinear128Params([0, 0, 0], [2, 0, 0], [0, 4, 0], [2, 4, 0]));
  const th = b.add(126, 0, polyline126Params2D([[0.1, 0.1], [0.5, 0.1], [0.5, 0.5], [0.1, 0.5]]));
  const h = b.add(142, 0, [0, surf.de, th.de, 0, 1]);
  b.add(144, 0, [surf.de, 1, 0, h.de]);
  const fixed = b.assemble();
  const compressed = compressIgesText(fixed);
  assert.ok(compressed.length < fixed.length, '压缩夹具应更短');
  const mFixed = newLoader().parse(fixed);
  const mComp = newLoader().parse(compressed);
  checkMeshContract(mComp, 'compressed');
  assert.equal(mComp.meshes.length, mFixed.meshes.length);
  assert.equal(mComp.metadata.counts.directoryEntries, mFixed.metadata.counts.directoryEntries);
  assert.equal(mComp.metadata.version, '5.3');
  assert.equal(mComp.metadata.unit, 'millimeter');
  assert.equal(mComp.metadata.limitations.length, mFixed.metadata.limitations.length);
  // 与固定格式面积/bounds 一致
  const areaOf = (model) => model.meshes.reduce((sum, m) => sum + meshArea(m), 0);
  near(areaOf(mComp), areaOf(mFixed), 1e-4, 'compressed 总面积');
  for (let i = 0; i < mFixed.meshes.length; i++) {
    assert.equal(mComp.meshes[i].name, mFixed.meshes[i].name, `compressed mesh[${i}] name`);
    near(meshArea(mComp.meshes[i]), meshArea(mFixed.meshes[i]), 1e-4, `compressed mesh[${i}] area`);
    nearArray(meshBounds(mComp.meshes[i]).min, meshBounds(mFixed.meshes[i]).min, 1e-5, `compressed mesh[${i}] bounds min`);
    nearArray(meshBounds(mComp.meshes[i]).max, meshBounds(mFixed.meshes[i]).max, 1e-5, `compressed mesh[${i}] bounds max`);
  }
  // 以 Latin-1 字节输入（ArrayBuffer）也能解码 Compressed ASCII
  const bytes = Uint8Array.from(Array.from(compressed, (ch) => ch.charCodeAt(0) & 0xff));
  const mBytes = newLoader().parse(bytes);
  near(areaOf(mBytes), areaOf(mFixed), 1e-4, 'compressed bytes 总面积');

  // 损坏压缩输入：缺少 DE 结束符 ';' → 明确错误
  const lines = compressed.split('\r\n');
  const firstDe = lines.findIndex((l) => l.startsWith('D'));
  let termLine = firstDe;
  while (termLine < lines.length && !lines[termLine].includes(';')) termLine++;
  lines[termLine] = lines[termLine].replace(';', '');
  // 去掉首个 DE 块末尾的 ';' 后，后面直接是 P 行 → 应报缺少 DE 记录结束符
  expectThrow(() => newLoader().parse(lines.join('\r\n')), /IGES/, 'compressed 缺少 DE 结束符');
});

test('Binary IGES (IGES 5.3 Appendix H control bytes/sections) parses line, arc, NURBS surface, transform and metadata', () => {
  const bytes = encodeBinaryFixture();
  const model = newLoader().parse(bytes);
  checkMeshContract(model, 'binary');
  assert.equal(model.metadata.unsupportedEntityTotal, 0);
  assert.equal(model.metadata.skippedFormTotal, 0);
  assert.equal(model.metadata.version, '5.3');
  assert.equal(model.metadata.unit, 'millimeter');
  assert.equal(model.metadata.unitScaleToMm, 1);
  assert.equal(model.metadata.senderProduct, 'BinarySuite');
  assert.equal(model.metadata.fileName, 'binary.igs');
  assert.equal(model.metadata.modelSpaceScale, 1);
  assert.equal(model.metadata.counts.directoryEntries, 4);
  assert.equal(model.metadata.startText.trim(), 'Binary IGES regression fixture');
  // 124/110/100/128 均被对应根消费/输出：124 变换应用于 110（线从 (2,0,0) 到 (3.5,0,0)）
  assert.equal(model.meshes.length, 3, '110(经124)、100、128 三个根网格');
  const lineMesh = model.meshes.find((m) => m.curves.some((c) => c.type === 'Line'));
  assert.ok(lineMesh, '二进制 110 线');
  nearArray(meshBounds(lineMesh).min, [2, 0, 0], 1e-4, 'binary 110+124 bounds min');
  nearArray(meshBounds(lineMesh).max, [3.5, 0, 0], 1e-4, 'binary 110+124 bounds max');
  assert.equal(lineMesh.name, 'LINE');
  const arcMesh = model.meshes.find((m) => m.curves.some((c) => c.type === 'CircularArc'));
  assert.ok(arcMesh, '二进制 100 圆弧');
  near(meshBounds(arcMesh).max[2], 0.5, 1e-5, 'binary 100 ZT=0.5');
  near(meshArea(arcMesh), 0, 1e-9, '圆弧无面');
  const surfMesh = model.meshes.find((m) => m.curves.length === 0 && m.faces.length > 0);
  assert.ok(surfMesh, '二进制 128 曲面');
  near(meshArea(surfMesh), 8, 0.02, 'binary 128 曲面面积');
  nearArray(meshBounds(surfMesh).max, [2, 4, 0], 1e-4, 'binary 128 bounds max');
  assert.equal(surfMesh.name, 'SURF');

  // 损坏二进制：截断 → 明确 IGES 错误
  expectThrow(() => newLoader().parse(bytes.slice(0, Math.floor(bytes.length / 2))), /IGES/, 'binary 截断');
  // 标志损坏
  const bad = bytes.slice();
  bad[0] = 0x58;
  expectThrow(() => newLoader().parse(bad), /IGES/, 'binary 标志非法');
});

// ---------------------------------------------------------------------------
// 新增：402 全 forms 结构化元数据
// ---------------------------------------------------------------------------

test('402 full IGES 5.3 forms: 3/4/8/10/11/18/20 parsed into structured metadata (no skipped forms)', () => {
  const b = new IgesBuilder();
  b.add(402, 3, [2, 1, 1, 3, 5]);
  b.add(402, 4, [1, 1, 1, 1, 0, 2, 3, 5]);
  b.add(402, 8, [2, 1, 1, 1, holl('SIGA'), holl('SIGB'), 1, 3, 5]);
  b.add(402, 10, [2, 1, 1, 3, 10, 2, 1, 1.0, 0, 0, 0]);
  b.add(402, 11, [2, 2, 1, 3, 1.5, 2.5]);
  b.add(402, 18, [2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 3, 5, holl('FLOW'), 7, 9]);
  b.add(402, 20, [1, 1, 1, 1, 1, 1, 1, 2, 1, 3, 5, holl('PIPE'), 7, 9]);
  b.add(402, 17, [1]); // IGES 5.3 未定义 402 Form 17 → 仍计入 skippedFormCounts
  const model = newLoader().parse(b.assemble());
  const meta = model.metadata;
  assert.equal(meta.skippedFormTotal, 1);
  assert.equal(meta.skippedFormCounts['402/17'], 1);
  assert.equal(meta.associativity.groupCount, 7);
  assert.equal(meta.associativity.recordCount, 7);
  assert.equal(meta.associativity.recordsTruncated, false);
  const rec = (form) => meta.associativity.records.find((r) => r.form === form);
  assert.deepEqual(rec(3).views, [1, 3]);
  assert.deepEqual(rec(3).entities, [5]);
  assert.equal(rec(4).blocks[0].view, 1);
  assert.equal(rec(4).blocks[0].lineFont, 1);
  assert.equal(rec(4).blocks[0].lineFontDefinition, 0);
  assert.equal(rec(4).blocks[0].color, 2);
  assert.equal(rec(4).blocks[0].lineWeight, 3);
  assert.deepEqual(rec(4).entities, [5]);
  assert.deepEqual(rec(8).signalNames, ['SIGA', 'SIGB']);
  assert.deepEqual(rec(8).connections, [1]);
  assert.deepEqual(rec(8).schematic, [3]);
  assert.deepEqual(rec(8).physical, [5]);
  assert.deepEqual(rec(10).points, [1, 3]);
  assert.equal(rec(10).textDescriptions[0].boxWidth, 10);
  assert.equal(rec(10).textDescriptions[0].boxHeight, 2);
  assert.equal(rec(10).textDescriptions[0].fontCode, 1);
  assert.equal(rec(10).textDescriptions[0].slantAngle, 1);
  assert.equal(rec(10).textDescriptions[0].mirrorFlag, 0);
  assert.deepEqual(rec(11).points, [1, 3]);
  assert.deepEqual(rec(11).data, [1.5, 2.5]);
  const f18 = rec(18);
  assert.equal(f18.typeFlag, 1);
  assert.equal(f18.functionFlag, 1);
  assert.deepEqual(f18.flows, [1]);
  assert.deepEqual(f18.connections, [3]);
  assert.deepEqual(f18.joins, [5]);
  assert.deepEqual(f18.names, ['FLOW']);
  assert.deepEqual(f18.displays, [7]);
  assert.deepEqual(f18.continuations, [9]);
  const f20 = rec(20);
  assert.equal(f20.typeFlag, 2);
  assert.equal(f20.functionFlag, null);
  assert.deepEqual(f20.names, ['PIPE']);
  assert.deepEqual(f20.joins, [5]);
  assert.equal(meta.limitationCount, 0);
});

// ---------------------------------------------------------------------------
// 新增：B-Rep 拓扑修复 / 缝合 / 布尔
// ---------------------------------------------------------------------------

/** 为一个轴对齐盒生成 6 个 510 平面面（每面自带 110/504/508，不共享实体，几何共享由网格拓扑修复完成）。 */
function addBrepBoxFaces(b, mn, mx) {
  const [x0, y0, z0] = mn, [x1, y1, z1] = mx;
  const facesDef = [
    { cycle: [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0]], normal: [0, 0, -1], loc: [x0, y0, z0], ref: [1, 0, 0] },
    { cycle: [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]], normal: [0, 0, 1], loc: [x0, y0, z1], ref: [1, 0, 0] },
    { cycle: [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]], normal: [0, -1, 0], loc: [x0, y0, z0], ref: [1, 0, 0] },
    { cycle: [[x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1]], normal: [0, 1, 0], loc: [x0, y1, z0], ref: [1, 0, 0] },
    { cycle: [[x0, y0, z0], [x0, y1, z0], [x0, y1, z1], [x0, y0, z1]], normal: [-1, 0, 0], loc: [x0, y0, z0], ref: [0, 1, 0] },
    { cycle: [[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]], normal: [1, 0, 0], loc: [x1, y0, z0], ref: [0, 1, 0] }
  ];
  const faces = [];
  for (const f of facesDef) {
    const pts = f.cycle;
    const lines = [];
    for (let i = 0; i < 4; i++) {
      const a = pts[i], c = pts[(i + 1) % 4];
      lines.push(b.add(110, 0, [...a, ...c]));
    }
    const vlist = b.add(502, 1, [4, ...pts.flat()]);
    const ep = [4];
    for (let i = 0; i < 4; i++) ep.push(lines[i].de, vlist.de, i + 1, vlist.de, ((i + 1) % 4) + 1);
    const elist = b.add(504, 1, ep);
    const lp = [4];
    for (let i = 0; i < 4; i++) lp.push(0, elist.de, i + 1, 1, 0);
    const loop = b.add(508, 1, lp);
    const pt = b.add(116, 0, f.loc), nm = b.add(123, 0, f.normal), rf = b.add(123, 0, f.ref);
    const plane = b.add(190, 1, [pt.de, nm.de, rf.de]);
    faces.push(b.add(510, 1, [plane.de, 1, 1, loop.de]));
  }
  return faces;
}

function addShell514(b, entries) {
  const sp = [entries.length];
  for (const e of entries) sp.push(e.de, e.of === false ? 0 : 1);
  return b.add(514, 1, sp);
}

function addBrepSolid(b, shell, voids = []) {
  return b.add(186, 0, [shell.de, 1, voids.length, ...voids.flatMap((v) => [v.shell.de, v.vof === false ? 0 : 1])]);
}

test('B-Rep repair default: duplicate face removed, inconsistent face orientation fixed, welded shared vertices', () => {
  const b = new IgesBuilder();
  const faces = addBrepBoxFaces(b, [0, 0, 0], [1, 1, 1]);
  const entries = faces.map((f, i) => ({ de: f.de, of: i === 2 ? false : true }));
  entries.push({ de: faces[4].de, of: true }); // 重复面（同向）
  const shell = addShell514(b, entries);
  addBrepSolid(b, shell);
  const model = newLoader().parse(b.assemble());
  checkMeshContract(model, 'B-Rep repair duplicated/flipped');
  const m = model.meshes[0];
  assert.equal(m.faces.length, 12, '重复面应被移除并保持 12 个三角面');
  assert.equal(m.vertices.length / 4, 8, '8 个立方体顶点应全局焊接共享');
  near(meshSignedVolume(m), 1.0, 1e-4, '修复后体积');
  near(meshArea(m), 6.0, 1e-4, '修复后面积');
  const st = model.metadata.brepRepair;
  assert.equal(st.shellsRepaired, 1);
  assert.ok(st.mergedVertices >= 16, `焊接合并顶点（${st.mergedVertices}）`);
  assert.equal(st.removedDuplicateTriangles, 2);
  assert.ok(st.orientationFlips >= 2, `应翻转错误朝向三角形（${st.orientationFlips}）`);
  assert.equal(st.manifoldEdges, 18);
  assert.equal(st.boundaryEdges, 0);
  assert.equal(st.nonManifoldEdges, 0);
  assert.equal(st.components, 1);
  assert.equal(model.metadata.limitationCount, 0);
  // 关闭修复：保留重复面与独立顶点
  const raw = newLoader().parse(b.assemble(), { repairBrepTopology: false });
  assert.equal(raw.meshes[0].faces.length, 14, '关闭修复时保留重复面');
  assert.equal(raw.metadata.brepRepair.shellsRepaired, 0);
  // 镜像变换（det<0）：几何反射后绕序翻转，修复后体积仍为正（朝外）
  const bm = new IgesBuilder();
  const mirror = bm.add(124, 0, [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);
  const mirroredFaces = addBrepBoxFaces(bm, [0, 0, 0], [1, 1, 1]);
  const mirroredShell = addShell514(bm, mirroredFaces.map((f) => ({ de: f.de, of: true })));
  bm.add(186, 0, [mirroredShell.de, 1, 0], { transform: mirror.de });
  const mirrored = newLoader().parse(bm.assemble());
  checkMeshContract(mirrored, 'B-Rep mirror');
  near(meshSignedVolume(mirrored.meshes[0]), 1.0, 1e-4, '镜像 B-Rep 有向体积为正（朝外）');
  near(meshArea(mirrored.meshes[0]), 6.0, 1e-4, '镜像 B-Rep 面积');
  nearArray(meshBounds(mirrored.meshes[0]).min, [-1, 0, 0], 1e-6, '镜像 bounds min');
  nearArray(meshBounds(mirrored.meshes[0]).max, [0, 1, 1], 1e-6, '镜像 bounds max');
  assert.equal(mirrored.metadata.brepRepair.nonManifoldEdges, 0);
  assert.equal(mirrored.metadata.brepRepair.boundaryEdges, 0);
});

test('B-Rep repair: multi-shell solid with inward void shell (volume/area/orientation) and non-manifold edge split', () => {
  const b = new IgesBuilder();
  const outerFaces = addBrepBoxFaces(b, [0, 0, 0], [1, 1, 1]);
  const innerFaces = addBrepBoxFaces(b, [0.25, 0.25, 0.25], [0.75, 0.75, 0.75]);
  const outer = addShell514(b, outerFaces.map((f) => ({ de: f.de, of: true })));
  const inner = addShell514(b, innerFaces.map((f) => ({ de: f.de, of: true })));
  addBrepSolid(b, outer, [{ shell: inner, vof: false }]);
  const model = newLoader().parse(b.assemble());
  checkMeshContract(model, 'B-Rep void shell');
  const m = model.meshes[0];
  near(meshSignedVolume(m), 0.875, 1e-4, '外盒减内腔体积');
  near(meshArea(m), 7.5, 1e-4, '外表面+内腔面积');
  const st = model.metadata.brepRepair;
  assert.equal(st.shellsRepaired, 2);
  assert.equal(st.components, 2);
  assert.equal(st.nonManifoldEdges, 0);
  assert.equal(st.boundaryEdges, 0);
  assert.equal(st.manifoldEdges, 36);

  // 两个立方体沿一条边接触，放入同一壳体：修复后应拆成两个流形连通分量
  const b2 = new IgesBuilder();
  const fA = addBrepBoxFaces(b2, [0, 0, 0], [1, 1, 1]);
  const fB = addBrepBoxFaces(b2, [1, 1, 0], [2, 2, 1]);
  const shell2 = addShell514(b2, [...fA, ...fB].map((f) => ({ de: f.de, of: true })));
  addBrepSolid(b2, shell2);
  const model2 = newLoader().parse(b2.assemble());
  checkMeshContract(model2, 'B-Rep non-manifold edge');
  const m2 = model2.meshes[0];
  near(meshSignedVolume(m2), 2.0, 1e-4, '共享边双立方体体积');
  near(meshArea(m2), 12.0, 1e-4, '共享边双立方体面积');
  const st2 = model2.metadata.brepRepair;
  assert.ok(st2.nonManifoldEdgesBeforeSplit > 0, '焊接后应检测到非流形共享边');
  assert.equal(st2.nonManifoldEdges, 0, '按流形连通分量拆分后无非流形边');
  assert.equal(st2.components, 2);
  assert.equal(st2.boundaryEdges, 0);
  assert.equal(model2.metadata.limitationCount, 0, '常规非流形接触应完全修复，不产生 limitation');
});

test('B-Rep 186 boolean via 180: union / intersection / difference of two 186 solids', () => {
  const run = (op) => {
    const b = new IgesBuilder();
    const fA = addBrepBoxFaces(b, [0, 0, 0], [1.5, 1, 1]);
    const shellA = addShell514(b, fA.map((f) => ({ de: f.de, of: true })));
    const a = addBrepSolid(b, shellA);
    const fB = addBrepBoxFaces(b, [0.5, 0, 0], [2, 1, 1]);
    const shellB = addShell514(b, fB.map((f) => ({ de: f.de, of: true })));
    const bSolid = addBrepSolid(b, shellB);
    b.add(180, 0, [3, -a.de, -bSolid.de, op]);
    return newLoader().parse(b.assemble());
  };
  const union = run(1), inter = run(2), diff = run(3);
  for (const [label, model, vol, area] of [
    ['union', union, 2.0, 10.0],
    ['intersection', inter, 1.0, 2 + 4],
    ['difference', diff, 0.5, 2 + 2 + 1 + 2 + 2 + 1 - 2 + 0]
  ]) {
    checkMeshContract(model, `B-Rep boolean ${label}`);
    const m = model.meshes[0];
    near(meshSignedVolume(m), vol, 2e-2, `${label} volume`);
    assert.ok(m.faces.length >= 12, `${label} 输出面片`);
    assert.equal(model.metadata.csg.booleanTrees, 1);
    assert.equal(model.metadata.csg.operands186, 2);
  }
  // 差集 A\B 是一个 1×1×1 立方体加一个 0.5×1×1 立方体连成的 1.5×1×1 阶梯块
  near(meshArea(diff.meshes[0]), 4.0, 2e-2, 'difference area');
  near(meshVolumeForTest(union.meshes[0]), 2.0, 2e-2, 'union volume helper');
});

function meshVolumeForTest(mesh) {
  return meshSignedVolume(mesh);
}

// ---------------------------------------------------------------------------
// 新增：CSG 可配置细分 / 性能 / 多操作数 / 无界显示 / pcurve 约定 / 程序化曲面 / Binary 兼容
// ---------------------------------------------------------------------------

test('CSG resolution options + adaptive defaults + complex boolean performance', () => {
  const parsePrimitive = (type, params, options) => {
    const b = new IgesBuilder();
    b.add(type, 0, params);
    return newLoader().parse(b.assemble(), options).meshes[0];
  };
  const low = parsePrimitive(158, [1.5, 1, 2, 3], { csgResolution: { sphere: [24, 12] } });
  const adaptiveOff = parsePrimitive(158, [1.5, 1, 2, 3], { csgAdaptive: false });
  const high = parsePrimitive(158, [1.5, 1, 2, 3], { csgResolution: { sphere: [100, 50] } });
  const defaultMesh = parsePrimitive(158, [1.5, 1, 2, 3]);
  assert.ok(low.faces.length < adaptiveOff.faces.length, '低分辨率面数更少');
  assert.ok(adaptiveOff.faces.length <= defaultMesh.faces.length, '默认高分辨率不低于旧默认');
  assert.ok(high.faces.length > defaultMesh.faces.length, '显式高分辨率面数更多');
  near(meshSignedVolume(high), (4 / 3) * Math.PI * 1.5 ** 3, 0.05, '高分辨率球体积');
  // 圆柱/环面分辨率也可配置
  const cylLow = parsePrimitive(154, [2, 1, 0, 0, 0, 0, 0, 1], { csgResolution: { cylinder: 20 } });
  const cylHigh = parsePrimitive(154, [2, 1, 0, 0, 0, 0, 0, 1], { csgResolution: { cylinder: 100 } });
  assert.ok(cylHigh.faces.length > cylLow.faces.length, '圆柱分辨率可配置');
  near(meshSignedVolume(cylHigh), 2 * Math.PI, 0.02, '高分辨率圆柱体积');

  // 多操作数 180：三块立方体并集（N=5 后缀表达式）
  const b = new IgesBuilder();
  const cube = (ox) => {
    const f = addBrepBoxFaces(b, [ox, 0, 0], [ox + 1, 1, 1]);
    const shell = addShell514(b, f.map((x) => ({ de: x.de, of: true })));
    return b.add(150, 0, [1, 1, 1, ox, 0, 0, 1, 0, 0, 0, 0, 1]);
  };
  const c1 = cube(0), c2 = cube(1), c3 = cube(2);
  b.add(180, 0, [5, -c1.de, -c2.de, 1, -c3.de, 1]);
  const t0 = performance.now();
  const multi = newLoader().parse(b.assemble());
  const elapsed = performance.now() - t0;
  checkMeshContract(multi, '180 multi-operand');
  near(meshSignedVolume(multi.meshes[0]), 3.0, 1e-3, '三块并集体积');
  assert.ok(elapsed < 4000, `三操作数布尔耗时 ${elapsed.toFixed(1)}ms 应低于 4000ms`);

  // 高分辨率球减块（复杂布尔体积/流形性/性能）
  const bb = new IgesBuilder();
  const sphere = bb.add(158, 0, [2, 0, 0, 0]);
  const block = bb.add(150, 0, [4, 1.2, 4, -2, -0.6, -2, 1, 0, 0, 0, 0, 1]);
  bb.add(180, 0, [3, -sphere.de, -block.de, 3]);
  const start = performance.now();
  const cut = newLoader().parse(bb.assemble());
  const cutMs = performance.now() - start;
  checkMeshContract(cut, 'sphere minus block');
  const cutMesh = cut.meshes[0];
  const cutVol = meshSignedVolume(cutMesh);
  const sphereVol = (4 / 3) * Math.PI * 8;
  // 块 [-2,2]×[-0.6,0.6]×[-2,2] 截去球中部的一部分：结果体积应明显小于球体积且为正
  assert.ok(cutVol > sphereVol * 0.45 && cutVol < sphereVol * 0.98, `球减块体积 ${cutVol}`);
  assert.ok(cutMesh.faces.length > 2000, `高分辨率球差集面片数 ${cutMesh.faces.length}`);
  assert.ok(cutMs < 8000, `高分辨率球差集耗时 ${cutMs.toFixed(1)}ms 应低于 8000ms`);
  // 流形性（输出网格顶点重合并检查闭合边）
  const edgeCount = new Map();
  const vkey = (i) => [0, 1, 2].map((k) => Math.round(cutMesh.vertices[i * 4 + k] * 1e5)).join(',');
  for (const f of cutMesh.faces) {
    const idx = Array.from(f.vertexIndices);
    for (let i = 0; i < idx.length; i++) {
      const a = vkey(idx[i]), b = vkey(idx[(i + 1) % idx.length]);
      const key = a < b ? `${a}|${b}` : `${b}|${a}`;
      edgeCount.set(key, (edgeCount.get(key) || 0) + 1);
    }
  }
  let nonManifold = 0, boundary = 0;
  for (const c of edgeCount.values()) { if (c > 2) nonManifold++; else if (c === 1) boundary++; }
  assert.ok(nonManifold <= 4, `差集输出非流形边接近零（${nonManifold}）`);
  assert.ok(boundary < edgeCount.size * 0.1, `差集输出无大面积开裂（T 型接缝边界边 ${boundary}/${edgeCount.size}）`);
});

test('Unbounded geometry display options: 110 Form1/2 extent and 144 N1=0 explicit domain', () => {
  const parseLine = (form, options) => {
    const b = new IgesBuilder();
    b.add(110, form, [0, 0, 0, 1, 0, 0]);
    return newLoader().parse(b.assemble(), options);
  };
  const half = parseLine(1, { unboundedExtent: 50 });
  nearArray(meshBounds(half.meshes[0]).min, [0, 0, 0], 1e-9);
  nearArray(meshBounds(half.meshes[0]).max, [50, 0, 0], 1e-9, '110 Form1 unboundedExtent');
  assert.equal(half.metadata.displayConventions.unboundedCurves, 1);
  assert.equal(half.metadata.displayConventions.explicit, 1);
  const full = parseLine(2, { displaySize: 12 });
  nearArray(meshBounds(full.meshes[0]).min, [-12, 0, 0], 1e-9, '110 Form2 displaySize min');
  nearArray(meshBounds(full.meshes[0]).max, [12, 0, 0], 1e-9, '110 Form2 displaySize max');
  const auto = parseLine(1, {});
  const autoMax = meshBounds(auto.meshes[0]).max[0];
  assert.ok(autoMax > 100 && autoMax <= 1000 + 1, `自动 110 延伸 ${autoMax}`);
  assert.equal(auto.metadata.displayConventions.automatic, 1);

  // 144 N1=0 无界圆柱：unboundedExtent=7 → v∈[0,7]
  // 上面 add(192) 后 de=3；直接显式构造避免依赖顺序
  const cylFixture = (options) => {
    const b = new IgesBuilder();
    const loc = b.add(116, 0, [0, 0, 0]);
    const axis = b.add(123, 0, [0, 0, 1]);
    const cyl = b.add(192, 0, [loc.de, axis.de, 2]);
    b.add(144, 0, [cyl.de, 0, 0, 0]);
    return newLoader().parse(b.assemble(), options);
  };
  const cylExtent = cylFixture({ unboundedExtent: 7 });
  near(meshArea(cylExtent.meshes[0]), 2 * Math.PI * 2 * 7, 1.0, '圆柱 unboundedExtent 面积');
  nearArray(meshBounds(cylExtent.meshes[0]).min, [-2, -2, 0], 0.05);
  nearArray(meshBounds(cylExtent.meshes[0]).max, [2, 2, 7], 0.05);
  assert.equal(cylExtent.metadata.limitations.some((s) => /有限显示/.test(s)), false, '显式范围不记 limitation');
  assert.equal(cylExtent.metadata.displayConventions.unboundedSurfaces, 1);
  const cylDomain = cylFixture({ domain: { v: [-2, 3] } });
  near(meshArea(cylDomain.meshes[0]), 2 * Math.PI * 2 * 5, 1.0, '圆柱 domain v 面积');
  nearArray(meshBounds(cylDomain.meshes[0]).min, [-2, -2, -2], 0.05);
  nearArray(meshBounds(cylDomain.meshes[0]).max, [2, 2, 3], 0.05);

  // 144 N1=0 无界平面：显式 domain 面积 3×4=12
  const b4 = new IgesBuilder();
  const loc4 = b4.add(116, 0, [0, 0, 0]);
  const nrm4 = b4.add(123, 0, [0, 0, 1]);
  const ref4 = b4.add(123, 0, [1, 0, 0]);
  const plane = b4.add(190, 1, [loc4.de, nrm4.de, ref4.de]);
  b4.add(144, 0, [plane.de, 0, 0, 0]);
  const planeModel = newLoader().parse(b4.assemble(), { domain: { u: [-1, 2], v: [0, 4] } });
  near(meshArea(planeModel.meshes[0]), 12, 1e-4, '无界平面显式 domain 面积');
  nearArray(meshBounds(planeModel.meshes[0]).min, [-1, 0, 0], 1e-6);
  nearArray(meshBounds(planeModel.meshes[0]).max, [2, 4, 0], 1e-6);
  assert.equal(planeModel.metadata.displayConventions.explicit, 1);
});

test('pcurve conventions: degree pcurves (auto/explicit), native vs normalized parameter domain', () => {
  const buildDegreeCyl = (rect, options) => {
    const b = new IgesBuilder();
    const loc = b.add(116, 0, [0, 0, 0]);
    const axis = b.add(123, 0, [0, 0, 1]);
    const ref = b.add(123, 0, [1, 0, 0]);
    const cyl = b.add(192, 1, [loc.de, axis.de, 2, ref.de]);
    const pc = b.add(126, 0, polyline126Params2D(rect));
    const holder = b.add(142, 0, [0, cyl.de, pc.de, 0, 1]);
    b.add(144, 0, [cyl.de, 1, 0, holder.de]);
    return newLoader().parse(b.assemble(), options);
  };
  const degAuto = buildDegreeCyl([[0, 0], [180, 0], [180, 1], [0, 1]], {});
  checkMeshContract(degAuto, 'degree pcurve auto');
  near(meshArea(degAuto.meshes[0]), Math.PI * 2, 0.35, '角度制 pcurve 自动转弧度（半径 2 半圆柱 2π）');
  const rad = buildDegreeCyl([[0, 0], [Math.PI, 0], [Math.PI, 1], [0, 1]], {});
  near(meshArea(degAuto.meshes[0]), meshArea(rad.meshes[0]), 1e-3, '角度制自动与弧度制裁剪面积一致');
  const degExplicit = buildDegreeCyl([[0, 0], [45, 0], [45, 1], [0, 1]], { pcurveAngleUnits: 'degrees' });
  near(meshArea(degExplicit.meshes[0]), (Math.PI / 4) * 2 * 1, 0.15, '显式 degrees 四分之一圆柱面积');
  const degTiny = buildDegreeCyl([[0, 0], [5, 0], [5, 1], [0, 1]], { pcurveAngleUnits: 'degrees' });
  const degSmallAuto = buildDegreeCyl([[0, 0], [5, 0], [5, 1], [0, 1]], {});
  near(meshArea(degTiny.meshes[0]), (5 * Math.PI / 180) * 2, 0.05, '显式 degrees 5° 小角度');
  assert.ok(meshArea(degSmallAuto.meshes[0]) > meshArea(degTiny.meshes[0]) * 1.5, '5° 小角度在 auto 下无法判定为角度制（需显式选项）');

  // 122 四分之一圆弧准线：native u∈[0,π/2]；归一化 pcurve u∈[0,0.5] 自动映射到 [0,π/4]
  const build122Trim = (rect, options) => {
    const b = new IgesBuilder();
    const arc = b.add(100, 0, [0, 0, 0, 2, 0, 0, 2]); // 圆心 0，起点 (2,0) → 终点 (0,2)，逆时针 π/2
    const surf = b.add(122, 0, [arc.de, 2, 0, 3]);
    const pc = b.add(126, 0, polyline126Params2D(rect));
    const holder = b.add(142, 0, [0, surf.de, pc.de, 0, 1]);
    b.add(144, 0, [surf.de, 1, 0, holder.de]);
    return newLoader().parse(b.assemble(), options);
  };
  const norm = build122Trim([[0, 0], [0.5, 0], [0.5, 1], [0, 1]], {});
  near(meshArea(norm.meshes[0]), (Math.PI / 4) * 2 * 3, 0.15, '归一化 pcurve 自动映射到原生态半段');
  const normNative = build122Trim([[0, 0], [0.5, 0], [0.5, 1], [0, 1]], { pcurveParameterization: 'native' });
  near(meshArea(normNative.meshes[0]), 0.5 * 2 * 3, 0.05, 'native 模式按原参数 u∈[0,0.5] 截短');
  const nativePc = build122Trim([[0, 0], [Math.PI / 4, 0], [Math.PI / 4, 1], [0, 1]], { pcurveParameterization: 'native' });
  near(meshArea(nativePc.meshes[0]), (Math.PI / 4) * 2 * 3, 0.15, '原生态 pcurve u∈[0,π/4]');
  assert.ok(normNative.metadata.surfaceSamples.find((s) => s.type === 122 && s.trimmed));
  assert.equal(norm.metadata.limitations.some((s) => /反求|线框/.test(s)), false, '程序化曲面 pcurve 裁剪不应回退线框');
});

/** 在 128 曲面上构造 186 B-Rep 三角面（pcurve 可交换 u/v 并标 ISOP）。 */
function buildIsopTriangle({ swap, isop, options }) {
  const b = new IgesBuilder();
  const surf = b.add(128, 0, bilinear128Params([0, 0, 0], [2, 0, 0], [0, 1, 0], [2, 1, 2]));
  const triUV = [[0.2, 0.2], [0.8, 0.2], [0.2, 0.6]];
  const world = ([u, v]) => [2 * u, v, 2 * u * v];
  const pts = triUV.map(world);
  const vlist = b.add(502, 1, [3, ...pts.flat()]);
  const edgeCurves = [], pcurves = [];
  for (let i = 0; i < 3; i++) {
    const a = pts[i], c = pts[(i + 1) % 3];
    edgeCurves.push(b.add(110, 0, [...a, ...c]));
    const ua = triUV[i], ub = triUV[(i + 1) % 3];
    const pa = swap ? [ua[1], ua[0]] : ua;
    const pb = swap ? [ub[1], ub[0]] : ub;
    pcurves.push(b.add(110, 0, [pa[0], pa[1], 0, pb[0], pb[1], 0]));
  }
  const ep = [3];
  for (let i = 0; i < 3; i++) ep.push(edgeCurves[i].de, vlist.de, i + 1, vlist.de, ((i + 1) % 3) + 1);
  const elist = b.add(504, 1, ep);
  const loopParams = [3];
  for (let i = 0; i < 3; i++) loopParams.push(0, elist.de, i + 1, 1, 1, isop ? 1 : 0, pcurves[i].de);
  const loop = b.add(508, 1, loopParams);
  const face = b.add(510, 1, [surf.de, 1, 1, loop.de]);
  const shell = b.add(514, 1, [1, face.de, 1]);
  b.add(186, 0, [shell.de, 1, 0]);
  return newLoader().parse(b.assemble(), options);
}

test('ISOP isoparametric pcurve convention: swap option restores non-standard (v,u) pcurves', () => {
  const ref = buildIsopTriangle({ swap: false, isop: false, options: {} });
  const swappedDefault = buildIsopTriangle({ swap: true, isop: true, options: {} });
  const swappedFixed = buildIsopTriangle({ swap: true, isop: true, options: { pcurveIsoparametricSwap: true } });
  const refArea = meshArea(ref.meshes[0]);
  const defaultArea = meshArea(swappedDefault.meshes[0]);
  const fixedArea = meshArea(swappedFixed.meshes[0]);
  assert.ok(Math.abs(refArea - defaultArea) > 0.01, `默认不交换时面积应不同（ref=${refArea}, default=${defaultArea}）`);
  near(fixedArea, refArea, 1e-3, 'ISOP 交换选项恢复参考面积');
});

test('Procedural surfaces: exact curve evaluation (118 ruled/120 revolve/122 tabulated), analytic 140 offset normal, robust inversion', () => {
  // 118 Form 0：两条同心四分之一圆弧（半径 1 与 2）张成圆锥台扇面，面积 = (π/2)*(1+2)/2*1 = 3π/4
  const b118 = new IgesBuilder();
  const r1 = b118.add(100, 0, [0, 0, 0, 1, 0, 0, 1]);
  const r2 = b118.add(100, 0, [0, 0, 0, 2, 0, 0, 2]);
  b118.add(118, 0, [r1.de, r2.de, 0, 0]);
  const m118 = newLoader().parse(b118.assemble()).meshes[0];
  checkMeshContract(newLoader().parse(b118.assemble()), '118 exact');
  near(meshArea(m118), (3 * Math.PI) / 4, 0.02, '118 圆弧直纹面面积');
  for (let i = 0; i < m118.vertices.length / 4; i++) {
    const [x, y, z] = vertexAt(m118, i);
    near(z, 0, 1e-6);
    const rad = Math.hypot(x, y);
    assert.ok(rad >= 1 - 1e-5 && rad <= 2 + 1e-5, `118 顶点半径 ${rad}`);
  }
  // 118 Form 1 同面积；144 裁剪 u∈[0,0.5]（等相对参数）面积减半
  const b118t = new IgesBuilder();
  const r1t = b118t.add(100, 0, [0, 0, 0, 1, 0, 0, 1]);
  const r2t = b118t.add(100, 0, [0, 0, 0, 2, 0, 0, 2]);
  const ruled = b118t.add(118, 1, [r1t.de, r2t.de, 0, 0]);
  const pc118 = b118t.add(126, 0, polyline126Params2D([[0, 0], [0.5, 0], [0.5, 1], [0, 1]]));
  const holder118 = b118t.add(142, 0, [0, ruled.de, pc118.de, 0, 1]);
  b118t.add(144, 0, [ruled.de, 1, 0, holder118.de]);
  near(meshArea(newLoader().parse(b118t.assemble()).meshes[0]), (3 * Math.PI) / 8, 0.02, '118 Form1 裁剪一半');

  // 120：母线为四分之一圆弧（绕 X 轴整周）→ 半球面，面积 2π，所有顶点严格在单位球面上
  const b120 = new IgesBuilder();
  const axis = b120.add(110, 0, [0, 0, 0, 1, 0, 0]);
  const gen = b120.add(100, 0, [0, 0, 0, 1, 0, 0, 1]);
  b120.add(120, 0, [axis.de, gen.de, 0, Math.PI * 2]);
  const model120 = newLoader().parse(b120.assemble());
  checkMeshContract(model120, '120 exact');
  const m120 = model120.meshes[0];
  near(meshArea(m120), 2 * Math.PI, 0.05, '120 半球面积');
  for (let i = 0; i < m120.vertices.length / 4; i++) {
    const p = vertexAt(m120, i);
    near(Math.hypot(p[0], p[1], p[2]), 1, 2e-5, `120 顶点严格在球面 @${i}`);
  }

  // 122：椭圆准线（a=2,b=1）沿 (0,0,2) 拉伸，面积 = 椭圆周长×2（Ramanujan 近似）
  const b122 = new IgesBuilder();
  const ell = b122.add(104, 0, [1, 0, 4, 0, 0, -4, 0, 2, 0, 2, 0]);
  b122.add(122, 0, [ell.de, 2, 0, 2]);
  const model122 = newLoader().parse(b122.assemble());
  checkMeshContract(model122, '122 ellipse exact');
  const m122 = model122.meshes[0];
  const ellipsePerimeter = Math.PI * (3 * (2 + 1) - Math.sqrt((3 * 2 + 1) * (2 + 3 * 1)));
  near(meshArea(m122), ellipsePerimeter * 2, 0.06, '122 椭圆准线拉伸面积');
  nearArray(meshBounds(m122).min, [-2, -1, 0], 0.01);
  nearArray(meshBounds(m122).max, [2, 1, 2], 0.01);
  assert.ok(m122.textureCoordinates && m122.textureCoordinates.length > 0, '程序化曲面输出 UV');
  for (let i = 0; i < m122.textureCoordinates.length; i++) {
    assert.ok(m122.textureCoordinates[i] >= -1e-6 && m122.textureCoordinates[i] <= 1 + 1e-6, '程序化曲面 UV 归一化 0..1');
  }
  for (let i = 0; i < m122.normals.length; i++) assert.ok(Number.isFinite(m122.normals[i]), '程序化曲面有限法线');

  // 122 圆弧准线曲面裁剪孔洞：外环 [0,π/2]×[0,1] 减去 [π/6,π/3]×[0.25,0.75]
  const bHole = new IgesBuilder();
  const arcHole = bHole.add(100, 0, [0, 0, 0, 2, 0, 0, 2]);
  const surfHole = bHole.add(122, 0, [arcHole.de, 2, 0, 3]);
  const pcOuter = bHole.add(126, 0, polyline126Params2D([[0, 0], [Math.PI / 2, 0], [Math.PI / 2, 1], [0, 1]]));
  const outerHolder = bHole.add(142, 0, [0, surfHole.de, pcOuter.de, 0, 1]);
  const pcHole = bHole.add(126, 0, polyline126Params2D([
    [Math.PI / 6, 0.25], [Math.PI / 3, 0.25], [Math.PI / 3, 0.75], [Math.PI / 6, 0.75]
  ]));
  const holeHolder = bHole.add(142, 0, [0, surfHole.de, pcHole.de, 0, 1]);
  bHole.add(144, 0, [surfHole.de, 1, 1, outerHolder.de, holeHolder.de]);
  const modelHole = newLoader().parse(bHole.assemble(), { pcurveParameterization: 'native' });
  checkMeshContract(modelHole, '122 trimmed hole');
  const mHole = modelHole.meshes[0];
  assert.ok(mHole.faces.length > 0, '122 孔洞裁剪应有面片');
  near(meshArea(mHole), 3 * Math.PI - (Math.PI / 2), 0.12, '122 裁剪孔洞后面积（3π - π/2）');
  assert.equal(modelHole.metadata.limitations.some((s) => /反求|线框/.test(s)), false, '122 孔洞裁剪不应回退线框');

  // 140：128 抛物柱面 z=x² 的解析法向偏移 1
  const b140 = new IgesBuilder();
  const control = [
    -1, 0, 1, 0, 0, -1, 1, 0, 1,
    -1, 2, 1, 0, 2, -1, 1, 2, 1
  ];
  const surf140 = b140.add(128, 0, [
    2, 1, 2, 1, 0, 0, 0, 0, 0,
    0, 0, 0, 1, 1, 1,
    0, 0, 1, 1,
    1, 1, 1, 1, 1, 1,
    ...control,
    0, 1, 0, 1
  ]);
  b140.add(140, 0, [0, 0, 1, 1, surf140.de]);
  const model140 = newLoader().parse(b140.assemble());
  checkMeshContract(model140, '140 exact normal');
  const m140 = model140.meshes[0];
  assert.equal(m140.vertices.length / 4, 33 * 33, '140 规则网格 32×32');
  for (let i = 0; i < m140.vertices.length / 4; i++) {
    const [x, y, z] = vertexAt(m140, i);
    const iu = i % 33, iv = Math.floor(i / 33);
    const t = 2 * (iu / 32) - 1;
    const nrm = Math.sqrt(1 + 4 * t * t);
    near(x, t - 2 * t / nrm, 1e-5, `140 解析法向偏移 x @${i}`);
    near(y, 2 * (iv / 32), 1e-5, `140 y @${i}`);
    near(z, t * t + 1 / nrm, 1e-5, `140 解析法向偏移 z @${i}`);
  }

  // 143 三维边界反求：122 圆弧准线曲面（无 pcurve）
  const buildPatch143 = (surf, boundaryPoints, steps) => {
    const b = new IgesBuilder();
    const s = surf(b);
    const curves = [];
    for (const chain of boundaryPoints(steps)) {
      for (let i = 0; i + 1 < chain.length; i++) curves.push(b.add(110, 0, [...chain[i], ...chain[i + 1]]));
    }
    const params = [1, 2, s.de, curves.length];
    for (const c of curves) params.push(c.de, 1, 0);
    const boundary = b.add(141, 0, params);
    b.add(143, 0, [1, s.de, 1, boundary.de]);
    return newLoader().parse(b.assemble());
  };
  const patch122 = buildPatch143(
    (b) => {
      const arc = b.add(100, 0, [0, 0, 0, 2, 0, 0, 2]);
      return b.add(122, 0, [arc.de, 2, 0, 3]);
    },
    (steps) => {
      const u0 = 0, u1 = Math.PI / 4;
      const P = (u, v) => [2 * Math.cos(u), 2 * Math.sin(u), 3 * v];
      const chain = (fn) => Array.from({ length: steps + 4 }, (_, i) => fn(i / (steps + 3)));
      return [
        chain((t) => P(u0 + (u1 - u0) * t, 0)),
        chain((t) => P(u1, t)),
        chain((t) => P(u1 + (u0 - u1) * t, 1)),
        chain((t) => P(u0, 1 - t))
      ];
    },
    20
  );
  checkMeshContract(patch122, '143/122 3D boundary inversion');
  near(meshArea(patch122.meshes[0]), (Math.PI / 4) * 2 * 3, 0.06, '122 3D 边界反求面积');
  assert.equal(patch122.metadata.surfaceSamples.find((s2) => s2.type === 122).trimmed, true);
  assert.equal(patch122.metadata.limitations.some((s2) => /反求失败|线框/.test(s2)), false, '122 解析反求不应回退线框');

  // 143 三维边界反求：120 圆弧母线旋转面（无 pcurve），u∈[π/6,π/3], θ∈[0,π]
  const patch120 = buildPatch143(
    (b) => {
      const axis = b.add(110, 0, [0, 0, 0, 1, 0, 0]);
      const gen = b.add(100, 0, [0, 0, 0, 1, 0, 0, 1]);
      return b.add(120, 0, [axis.de, gen.de, 0, Math.PI * 2]);
    },
    (steps) => {
      const u0 = Math.PI / 6, u1 = Math.PI / 3, v0 = 0, v1 = Math.PI;
      const P = (u, v) => [Math.cos(u), Math.sin(u) * Math.cos(v), Math.sin(u) * Math.sin(v)];
      const chain = (fn) => Array.from({ length: steps + 4 }, (_, i) => fn(i / (steps + 3)));
      return [
        chain((t) => P(u0 + (u1 - u0) * t, v0)),
        chain((t) => P(u1, v0 + (v1 - v0) * t)),
        chain((t) => P(u1 + (u0 - u1) * t, v1)),
        chain((t) => P(u0, v1 + (v0 - v1) * t))
      ];
    },
    20
  );
  checkMeshContract(patch120, '143/120 3D boundary inversion');
  near(meshArea(patch120.meshes[0]), (Math.cos(Math.PI / 6) - Math.cos(Math.PI / 3)) * Math.PI, 0.08, '120 3D 边界反求面积');
  assert.equal(patch120.metadata.surfaceSamples.find((s2) => s2.type === 120).trimmed, true);
  assert.equal(patch120.metadata.limitations.some((s2) => /反求失败|线框/.test(s2)), false, '120 解析反求不应回退线框');

  // 143 三维边界反求：140（128 抛物柱面解析法向偏移）矩形 patch 无 pcurve
  const patch140 = buildPatch143(
    (b) => {
      const surface = b.add(128, 0, [
        2, 1, 2, 1, 0, 0, 0, 0, 0,
        0, 0, 0, 1, 1, 1,
        0, 0, 1, 1,
        1, 1, 1, 1, 1, 1,
        ...control,
        0, 1, 0, 1
      ]);
      return b.add(140, 0, [0, 0, 1, 1, surface.de]);
    },
    (steps) => {
      const t0 = -0.8, t1 = 0.6, v0 = 0.2, v1 = 0.8;
      const P = (t, v) => {
        const nrm = Math.sqrt(1 + 4 * t * t);
        return [t - 2 * t / nrm, v, t * t + 1 / nrm];
      };
      const chain = (fn) => Array.from({ length: steps + 2 }, (_, i) => fn(i / (steps + 1)));
      return [
        chain((q) => P(t0 + (t1 - t0) * q, v0)),
        chain((q) => P(t1, v0 + (v1 - v0) * q)),
        chain((q) => P(t1 + (t0 - t1) * q, v1)),
        chain((q) => P(t0, v1 + (v0 - v1) * q))
      ];
    },
    16
  );
  checkMeshContract(patch140, '143/140 3D boundary inversion');
  assert.ok(patch140.meshes[0].faces.length > 0, '140 3D 边界裁剪应产生面片');
  assert.equal(patch140.metadata.surfaceSamples.find((s2) => s2.type === 140).trimmed, true);
  assert.equal(patch140.metadata.limitations.some((s2) => /反求失败|线框/.test(s2)), false, '140 反求不应回退线框');
  for (let i = 0; i < patch140.meshes[0].vertices.length / 4; i++) {
    const p = vertexAt(patch140.meshes[0], i);
    assert.ok(p[1] >= 0.2 - 1e-3 && p[1] <= 0.8 + 1e-3, `140 patch y 范围 ${p[1]}`);
  }
});

test('Binary IGES non-standard writer compatibility: little-endian, 2-byte pointers, custom padding/count', () => {
  const buildVariant = ({ little = false, padding = 8, pointerWidth = 4, countWidth = 4, repeatCount = 1, countEnc = false, ieee = false } = {}) => {
    const bytes = [];
    const u32 = (v) => {
      const b = [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
      bytes.push(...(little ? b.reverse() : b));
    };
    const u24 = (v) => {
      const b = [(v >>> 16) & 255, (v >>> 8) & 255, v & 255];
      bytes.push(...(little ? b.reverse() : b));
    };
    const pointer = (v) => {
      ctrl(5);
      const b = [];
      for (let i = pointerWidth - 1; i >= 0; i--) b.push((v >>> (i * 8)) & 255);
      bytes.push(...(little ? b.reverse() : b));
    };
    const ctrl = (fmt) => bytes.push(((countEnc ? repeatCount : repeatCount - 1) << 3) | (fmt & 7));
    const int = (v, bits = 16) => {
      let cur = 0, n = 0;
      const bit = (b) => { cur = ((cur << 1) | (b & 1)) & 255; if (++n === 8) { bytes.push(cur); cur = 0; n = 0; } };
      bit(v < 0 ? 1 : 0);
      for (let i = bits - 2; i >= 0; i--) bit((Math.abs(v) >> i) & 1);
      if (n) { bytes.push((cur << (8 - n)) & 255); }
    };
    const align = () => {};
    const REAL_BITS = [0, 8, 23];
    const real = (v) => {
      const bits = [];
      const push = (val, n) => { for (let i = n - 1; i >= 0; i--) bits.push((val >> i) & 1); };
      if (v === 0) { push(0, 1); push(0, 8); push(0, 23); }
      else if (ieee) {
        const sign = v < 0 ? 1 : 0;
        const abs = Math.abs(v);
        const e = Math.floor(Math.log2(abs));
        let frac = Math.round((abs / Math.pow(2, e) - 1) * Math.pow(2, 23));
        let exp = e + 127;
        if (frac >= Math.pow(2, 23)) { frac = 0; exp++; }
        push(sign, 1); push(exp, 8); push(frac, 23);
      } else {
        const sign = v < 0 ? 1 : 0;
        const abs = Math.abs(v);
        let e = Math.floor(Math.log2(abs)) + 1;
        let F = abs / Math.pow(2, e);
        let frac = Math.round((F - 0.5) * Math.pow(2, 24));
        if (frac >= Math.pow(2, 23)) { frac = 0; e++; }
        if (frac < 0) frac = 0;
        push(sign, 1); push(e + 128, 8); push(frac, 23);
      }
      align();
      for (let i = 0; i < bits.length; i += 8) {
        let b = 0;
        for (let j = 0; j < 8; j++) b = (b << 1) | (bits[i + j] || 0);
        bytes.push(b);
      }
    };
    const str = (s) => {
      align(); ctrl(6); int(s.length);
      for (const ch of s) bytes.push(ch.charCodeAt(0));
    };
    // Start / Global / DE / PD
    const startBytes = [];
    const save = bytes.length;
    str('Variant'); const startPayload = bytes.splice(save);
    // Global 24 fields
    const g = [
      '', '', 'VariantWriter', 'variant.igs', 'sys', '1.0',
      32, 38, 6, 308, 15, 'Receiver', 1.0, 2, 'MM', 1, 0.1,
      '20260101', 1e-6, 1000, 'A', 'O', 11, 3
    ];
    const gBytes = [];
    for (let i = 0; i < g.length; i++) {
      const before = bytes.length;
      if (typeof g[i] === 'number') {
        if (Number.isInteger(g[i]) && i !== 12 && i !== 16 && i !== 18 && i !== 19) { ctrl(1); int(g[i]); }
        else { ctrl(3); real(g[i]); }
      } else str(g[i]);
      gBytes.push(...bytes.splice(before));
    }
    // DE/PD for one 110 line
    const deFields = [];
    const pdBytes = [];
    {
      const before = bytes.length;
      ctrl(1); int(110); pointer(0); // placeholder param ptr
      for (let k = 0; k < 4; k++) { ctrl(1); int(0); }
      pointer(0); ctrl(1); int(0); ctrl(1); int(0); ctrl(1); int(0); ctrl(1); int(0);
      ctrl(1); int(0); ctrl(0); ctrl(0); ctrl(0); ctrl(1); int(0);
      deFields.push(...bytes.splice(before));
    }
    const pdBefore = bytes.length;
    ctrl(1); int(110); pointer(1); // PD DE pointer relative offset = 1
    const vals = [0, 0, 0, 2, 0, 0];
    for (const v of vals) {
      if (Number.isInteger(v)) { ctrl(1); int(v); } else { ctrl(3); real(v); }
    }
    pdBytes.push(...bytes.splice(pdBefore));
    // Rebuild DE with real PD offset (relative byte offset = 1)
    const deBytes = [];
    {
      const before = bytes.length;
      ctrl(1); int(110); pointer(1);
      for (let k = 0; k < 4; k++) { ctrl(1); int(0); }
      pointer(0); ctrl(1); int(0); ctrl(1); int(0); ctrl(1); int(0); ctrl(1); int(0);
      ctrl(1); int(0); ctrl(0); ctrl(0); ctrl(0); ctrl(1); int(0);
      deBytes.push(...bytes.splice(before));
    }
    void deFields;
    const padTo = (arr, n) => { const out = [...arr]; while (out.length % n !== 0) out.push(0); return out; };
    const section = (id, payload) => {
      const out = [];
      out.push(id.charCodeAt(0));
      const len = [];
      const b = [(payload.length >>> 24) & 255, (payload.length >>> 16) & 255, (payload.length >>> 8) & 255, payload.length & 255];
      out.push(...(little ? b.reverse() : b));
      out.push(...payload);
      return padTo(out, padding);
    };
    const deRec = [];
    const cwBytes = countWidth === 4 ? [deBytes.length >>> 24, (deBytes.length >>> 16) & 255, (deBytes.length >>> 8) & 255, deBytes.length & 255] : [(deBytes.length >>> 16) & 255, (deBytes.length >>> 8) & 255, deBytes.length & 255];
    deRec.push(...(little ? cwBytes.reverse() : cwBytes), ...deBytes);
    const pdRec = [];
    const pcw = [(pdBytes.length >>> 16) & 255, (pdBytes.length >>> 8) & 255, pdBytes.length & 255];
    pdRec.push(...(little ? pcw.reverse() : pcw), ...pdBytes);
    const sSec = section('S', startPayload);
    const gSec = section('G', gBytes);
    const dSec = section('D', deRec);
    const pSec = section('P', pdRec);
    const tPayload = [];
    const pushU32 = (v) => { const b = [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]; tPayload.push(...(little ? b.reverse() : b)); };
    for (const [id, sec] of [['B', null], ['S', sSec], ['G', gSec], ['D', dSec], ['P', pSec]]) {
      tPayload.push(id.charCodeAt(0));
      pushU32(id === 'B' ? 80 : sec.length);
    }
    const tSec = section('T', tPayload);
    const flag = new Uint8Array(80);
    flag[0] = 0x42;
    if (little) { flag[1] = 75; flag[2] = 0; flag[3] = 0; flag[4] = 0; } else { flag[1] = 0; flag[2] = 0; flag[3] = 0; flag[4] = 75; }
    const widths = [16, 32, 8, 23, 11, 52];
    for (let i = 0; i < 6; i++) flag[5 + i] = widths[i];
    const letters = ['B', 'S', 'G', 'D', 'P', 'T'];
    const disps = [80, sSec.length, gSec.length, dSec.length, pSec.length, tSec.length];
    for (let i = 0; i < 6; i++) {
      const base = 11 + i * 5;
      flag[base] = letters[i].charCodeAt(0);
      const b = [(disps[i] >>> 24) & 255, (disps[i] >>> 16) & 255, (disps[i] >>> 8) & 255, disps[i] & 255];
      flag.set(little ? b.reverse() : b, base + 1);
    }
    flag[72] = 0x42;
    for (let i = 73; i < 79; i++) flag[i] = 0x20;
    flag[79] = 0x31;
    return [...flag, ...sSec, ...gSec, ...dSec, ...pSec, ...tSec];
  };
  const checkLine = (model, label) => {
    checkMeshContract(model, label);
    const m = model.meshes.find((x) => x.curves.some((c) => c.type === 'Line'));
    assert.ok(m, `${label}: 应解析出直线`);
    nearArray(meshBounds(m).min, [0, 0, 0], 1e-5, `${label} bounds min`);
    nearArray(meshBounds(m).max, [2, 0, 0], 1e-5, `${label} bounds max`);
  };
  // 规范大端
  checkLine(newLoader().parse(Uint8Array.from(buildVariant({}))), 'binary spec');
  // 小端 + 2 字节指针 + 4 字节对齐（自动检测）
  checkLine(newLoader().parse(Uint8Array.from(buildVariant({ little: true, pointerWidth: 2, padding: 4 }))), 'binary little/ptr2/pad4 auto');
  // 显式选项
  checkLine(newLoader().parse(Uint8Array.from(buildVariant({ little: true, pointerWidth: 2, padding: 4 })), {
    binary: { endian: 'little', pointerWidth: 2, padding: 4 }
  }), 'binary explicit options');
  // DE 3 字节计数 + repeat=count 编码 + 2 字节对齐
  checkLine(newLoader().parse(Uint8Array.from(buildVariant({ little: true, pointerWidth: 2, padding: 2, countWidth: 3, repeatCount: 1 }))), 'binary count3 little');
  // 非规范 IEEE-754 实数 + count 重复编码
  checkLine(newLoader().parse(Uint8Array.from(buildVariant({ ieee: true, countEnc: true })), { binary: { realEncoding: 'ieee754', repeatEncoding: 'count' } }), 'binary ieee/count');
  // 强制错误字节序应抛出带上下文的 IGES 错误
  expectThrow(() => newLoader().parse(Uint8Array.from(buildVariant({})), { binary: { endian: 'little' } }), /IGES: Binary 解码失败/, 'binary 错误字节序');
  expectThrow(() => newLoader().parse(Uint8Array.from(buildVariant({})), { binary: { endian: 'little' } }), /IGES: Binary 解码失败/, 'binary 错误字节序');
});

// ---------------------------------------------------------------------------
// 运行全部用例
// ---------------------------------------------------------------------------

let passed = 0;
let failed = 0;
for (const t of tests) {
  try {
    await t.fn();
    passed++;
  } catch (error) {
    failed++;
    console.error(`\n[FAIL] ${t.name}`);
    console.error(error);
    if (failed >= 1) process.exit(1);
  }
}
if (failed > 0) process.exit(1);
console.log(`IGES regression: ${passed}/${tests.length} test groups passed.`);
