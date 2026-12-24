/**
 * STEP (ISO 10303-21 / AP242 / AP214) loader regression suite.
 * Run after a build: node test/step-regression.mjs
 */
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  STEPLoader,
  parsePart21,
  resolveStepLimits,
  resolveStepExternalResourcesSync,
  verifyStepSignatures,
  stepMeshBoolean,
  StepSyntaxError,
  StepError,
  toTypedArrays
} from '../dist/index.js';
import {
  assertModelContract,
  assertNear,
  computeBounds,
  computeSignedVolume,
  countTriangles
} from './test-helpers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = path.resolve(__dirname, '../test-assets/formats/step');

// ---------------------------------------------------------------------------
// Shared STEP text / numeric helpers
// ---------------------------------------------------------------------------

const f = value => (Number.isInteger(value) ? `${value}.` : String(value));
const pt = p => `(${p.map(f).join(',')})`;
const MM_UNIT = '#901=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));';
const MM_CONTEXT = `#900=(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNIT_ASSIGNED_CONTEXT((#901))REPRESENTATION_CONTEXT('','3D'));\n${MM_UNIT}`;
const SI_METRE_UNIT = '#901=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT($,.METRE.));';
const INCH_UNIT = `#901=(LENGTH_UNIT()NAMED_UNIT(*)CONVERSION_BASED_UNIT('INCH',#902));
#902=LENGTH_MEASURE_WITH_UNIT(LENGTH_MEASURE(25.4),#903);
#903=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));`;
const CENTI_UNIT = '#901=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.CENTI.,.METRE.));';

function stepText(body, { fileName = 'test.stp', schema = 'AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF { 1 0 10303 442 1 1 4 }', multilineHeader = true } = {}) {
  const sep = multilineHeader ? '\n' : '';
  return [
    'ISO-10303-21;',
    'HEADER;',
    `FILE_DESCRIPTION(('STEP regression test fixture'),'2;1');`,
    `FILE_NAME('${fileName}','2026-12-23T00:00:00',('tests'),('jyostudio'),'hand-authored','step-regression','');`,
    `FILE_SCHEMA(('${schema}'));`,
    'ENDSEC;',
    'DATA;',
    body.trim(),
    'ENDSEC;',
    'END-ISO-10303-21;',
    ''
  ].join(sep);
}

function readFixture(name) {
  return fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8');
}

function positions(mesh) {
  const out = [];
  for (let i = 0; i < mesh.vertices.length; i += 4) {
    out.push([mesh.vertices[i], mesh.vertices[i + 1], mesh.vertices[i + 2]]);
  }
  return out;
}

function facePositions(mesh, faceIndex) {
  const face = mesh.faces[faceIndex];
  return Array.from(face.vertexIndices, idx => [
    mesh.vertices[idx * 4],
    mesh.vertices[idx * 4 + 1],
    mesh.vertices[idx * 4 + 2]
  ]);
}

function faceNormals(mesh) {
  const result = [];
  for (let fi = 0; fi < mesh.faces.length; fi++) {
    const pts = facePositions(mesh, fi);
    let nx = 0, ny = 0, nz = 0;
    for (let i = 1; i + 1 < pts.length; i++) {
      const a = pts[0], b = pts[i], c = pts[i + 1];
      const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
      const e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
      nx += e1[1] * e2[2] - e1[2] * e2[1];
      ny += e1[2] * e2[0] - e1[0] * e2[2];
      nz += e1[0] * e2[1] - e1[1] * e2[0];
    }
    const len = Math.hypot(nx, ny, nz);
    result.push(len > 0 ? [nx / len, ny / len, nz / len] : [0, 0, 0]);
  }
  return result;
}

function meshArea(mesh) {
  let total = 0;
  for (const face of mesh.faces) {
    const pts = Array.from(face.vertexIndices, idx => [
      mesh.vertices[idx * 4],
      mesh.vertices[idx * 4 + 1],
      mesh.vertices[idx * 4 + 2]
    ]);
    for (let i = 1; i + 1 < pts.length; i++) {
      const a = pts[0], b = pts[i], c = pts[i + 1];
      const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
      const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
      total += 0.5 * Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
    }
  }
  return total;
}

function assertArrayClose(actual, expected, epsilon = 1e-5, label = '') {
  assert.equal(actual.length, expected.length, `${label}: length ${actual.length} != ${expected.length}`);
  for (let i = 0; i < actual.length; i++) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= epsilon, `${label}[${i}]: ${actual[i]} != ${expected[i]} (eps=${epsilon})`);
  }
}

function assertVecClose(actual, expected, epsilon = 1e-5, label = '') {
  assert.equal(actual.length, expected.length, `${label}: length mismatch`);
  for (let i = 0; i < actual.length; i++) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= epsilon, `${label}[${i}]: ${actual[i]} != ${expected[i]} (eps=${epsilon})`);
  }
}

function assertMeshNormalsUnit(mesh, label = 'mesh') {
  if (mesh.normals === undefined) return;
  assert.ok(mesh.normals.length > 0 && mesh.normals.length % 3 === 0, `${label}.normals length invalid`);
  for (let i = 0; i < mesh.normals.length; i += 3) {
    const len = Math.hypot(mesh.normals[i], mesh.normals[i + 1], mesh.normals[i + 2]);
    assert.ok(Number.isFinite(len) && Math.abs(len - 1) < 1e-4, `${label}.normal[${i / 3}] not unit: ${len}`);
  }
}

function assertNoNonFinite(mesh, label = 'mesh') {
  for (const key of ['vertices', 'normals', 'textureCoordinates', 'colors', 'tangents']) {
    const arr = mesh[key];
    if (!arr) continue;
    for (let i = 0; i < arr.length; i++) {
      assert.ok(Number.isFinite(arr[i]), `${label}.${key}[${i}] non-finite: ${arr[i]}`);
    }
  }
}

function cloneArrayBufferViewText(text) {
  return new TextEncoder().encode(text);
}

const cubePoints = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]];
const cubeTrisByFace = {
  '-Z': [[1, 4, 3], [1, 3, 2]],
  '+Z': [[5, 6, 7], [5, 7, 8]],
  '-Y': [[1, 2, 6], [1, 6, 5]],
  '+Y': [[4, 8, 7], [4, 7, 3]],
  '-X': [[1, 5, 8], [1, 8, 4]],
  '+X': [[2, 3, 7], [2, 7, 6]]
};
const cubeFaceAxes = [
  { normal: [0, 0, -1], tris: cubeTrisByFace['-Z'] },
  { normal: [0, 0, 1], tris: cubeTrisByFace['+Z'] },
  { normal: [0, -1, 0], tris: cubeTrisByFace['-Y'] },
  { normal: [0, 1, 0], tris: cubeTrisByFace['+Y'] },
  { normal: [-1, 0, 0], tris: cubeTrisByFace['-X'] },
  { normal: [1, 0, 0], tris: cubeTrisByFace['+X'] }
];

function simpleTriStep({ unitBlock = MM_UNIT, contextId = 900, extra = '', items = null, fileName = 'tri.stp', unitExpression = null } = {}) {
  const contextDef = `#${contextId}=(GEOMETRIC_REPRESENTATION_CONTEXT(3)${unitBlock ? `GLOBAL_UNIT_ASSIGNED_CONTEXT((#${contextId + 1}))` : ''}REPRESENTATION_CONTEXT('','3D'));
${unitBlock ? unitBlock.replaceAll('#901', `#${contextId + 1}`).replaceAll('#902', `#${contextId + 2}`).replaceAll('#903', `#${contextId + 3}`) : ''}`;
  const repItems = items ?? '#2';
  const body = `#1=COORDINATES_LIST('triangle',3,((0.,0.,0.),(1.,0.,0.),(0.,1.,0.)));
#2=TRIANGULATED_FACE('triangle',#1,3,(),$,(),((1,2,3)));
${extra}
#700=TESSELLATED_SHAPE_REPRESENTATION('rep',(${repItems}),#${contextId});
${contextDef}`;
  return stepText(body, { fileName });
}

// ===========================================================================
// 1. ISO 10303-21 Part 21 parser & errors
// ===========================================================================
{
  const text = readFixture('part21-syntax.stp');
  const doc = parsePart21(text);
  assert.equal(doc.dataSectionCount, 1);
  assert.equal(doc.entities.size, 4);
  assert.deepEqual(doc.header.map(h => h.type), ['FILE_DESCRIPTION', 'FILE_NAME', 'FILE_SCHEMA']);
  assert.equal(doc.getEntity(999), undefined);
  assert.equal(doc.getTypeNames(999).length, 0);
  assert.equal(doc.entities.get(1).type, 'PRODUCT');
  const p1 = doc.entities.get(1).args;
  assert.equal(p1[0], 'id-1');
  assert.equal(p1[1], "Na'me \u00e9 \u00c1");
  // Part 21 edition 3: raw CR/LF inside strings are token separators and are dropped.
  assert.equal(p1[2], 'line oneline two \\ backslash');
  assert.deepEqual(p1[3], []);
  // Complex entity retains components and allows per-component querying.
  const complex = doc.entities.get(2);
  assert.equal(complex.isComplex, true);
  assert.equal(complex.type, '');
  assert.deepEqual(complex.parts.map(p => p.type), ['NAMED_UNIT', 'SI_UNIT']);
  assert.equal(doc.hasType(2, 'SI_UNIT'), true);
  assert.deepEqual(doc.getPartArgs(2, 'SI_UNIT'), [
    { kind: 'enum', name: 'MILLI' },
    { kind: 'enum', name: 'METRE' }
  ]);
  assert.equal(doc.requireEntity(2).id, 2);
  assert.throws(() => doc.requireEntity(1234), err => err instanceof StepError && /#1234/.test(err.message));
  const p3 = doc.entities.get(3).args;
  assert.equal(p3.length, 13);
  assert.equal(p3[0], 1);
  assert.equal(p3[1], -2.5);
  assert.equal(p3[2], 0.5);
  assert.equal(p3[3], 1000);
  assert.deepEqual(p3[4], { kind: 'enum', name: 'T' });
  assert.deepEqual(p3[5], { kind: 'enum', name: 'F' });
  assert.deepEqual(p3[6], { kind: 'enum', name: 'U' });
  assert.deepEqual(p3[7], { kind: 'omitted' });
  assert.deepEqual(p3[8], { kind: 'derived' });
  assert.deepEqual(p3[9], { kind: 'typed', type: 'LENGTH_MEASURE', args: [25.4] });
  assert.deepEqual(p3[10], [{ kind: 'binary', value: '0101' }]);
  assert.deepEqual(p3[11], []);
  assert.deepEqual(p3[12], [[1, 2], [3, 4]]);
  assert.deepEqual(doc.entities.get(4).args, ["it's;ok", 'value']);

  // Parser accepts CRLF, comments in records, optional commas in complex entities, multiple DATA sections.
  const tricky = `ISO-10303-21;\r\nHEADER;\r\nFILE_DESCRIPTION(('a;b'),'2;1');\r\nFILE_NAME('x','',(),(),'','','');\r\nFILE_SCHEMA(('AP242'));\r\nENDSEC;\r\nDATA;\r\n#1=(A(1, /* x */ 2) B(.T.), C(3));\r\nENDSEC;\r\nDATA('second',('AP242'));\r\n#2=Z(-1.5E-2,+0.25,.5);\r\nENDSEC;\r\nEND-ISO-10303-21;\r\n`;
  const doc2 = parsePart21(tricky);
  assert.equal(doc2.dataSectionCount, 2);
  assert.deepEqual(doc2.entities.get(1).parts.map(p => p.type), ['A', 'B', 'C']);
  assert.deepEqual(doc2.getPartArgs(1, 'A'), [1, 2]);
  assert.deepEqual(doc2.entities.get(2).args, [-0.015, 0.25, 0.5]);

  // Header-only exchange files are syntactically valid; loader returns an empty model with metadata.
  const headerOnly = stepText('').replace('DATA;\n\nENDSEC;', 'DATA;\nENDSEC;');
  const emptyModel = new STEPLoader().parse(headerOnly);
  assert.equal(emptyModel.format, 'step');
  assert.equal(emptyModel.meshes.length, 0);
  assert.equal(emptyModel.metadata.part21.dataSections, 1);
  assertModelContract(emptyModel);
}

// Error handling and limits
{
  const expectSyntaxError = (input, regex, options) => {
    assert.throws(
      () => parsePart21(input, options),
      err => {
        assert.ok(err instanceof StepSyntaxError, `expected StepSyntaxError, got ${err?.name}: ${err?.message}`);
        assert.ok(regex.test(err.message), `message ${JSON.stringify(err.message)} does not match ${regex}`);
        return true;
      }
    );
  };
  const validBody = `#1=FOO(1,2);`;
  expectSyntaxError(stepText(`#1=FOO(1);\n#1=BAR(2);`), /重复的实体 id #1/);
  expectSyntaxError(stepText(`#1=FOO(1,2);`).replace('ENDSEC;\nEND-ISO-10303-21;', 'END-ISO-10303-21;'), /DATA 段.*缺少 ENDSEC/);
  expectSyntaxError(stepText(`#1=FOO(1,2);`).replace('END-ISO-10303-21;', ''), /缺少 END-ISO-10303-21/);
  expectSyntaxError(stepText(`#1=FOO(1,2`), /期望|未闭合|缺少/);
  expectSyntaxError(stepText(`#1=FOO(1 2);`), /期望 ',' 或 '\)'/);
  expectSyntaxError(stepText(`#1=FOO(@);`), /非法字符/);
  expectSyntaxError(stepText(`#1=FOO((1,2);`), /期望|未闭合/);
  expectSyntaxError(stepText(`#0=FOO();`), /正整数/);
  expectSyntaxError(stepText(`#1=FOO('unterminated);`), /字符串.*未闭合/);
  expectSyntaxError(stepText(`/* unterminated`), /注释.*未闭合/);
  expectSyntaxError(stepText(`#1=FOO(1E9999);`), /数值|有限|指数/);
  expectSyntaxError(stepText(`#1=FOO(999999999999999999999999);`), /安全|范围/);
  expectSyntaxError(stepText(`#1=FOO(1,);`), /多余逗号/);
  expectSyntaxError(stepText(validBody) + ' trailing', /多余内容/);

  // Entity-context error includes entity id and line/column details.
  try {
    parsePart21(stepText(`#1=FOO(1,2);\n#2=BAR(3 4);`));
    assert.fail('expected syntax error');
  } catch (error) {
    assert.ok(error instanceof StepSyntaxError);
    assert.match(error.message, /#2/);
    assert.equal(typeof error.line, 'number');
    assert.equal(typeof error.column, 'number');
  }

  // Nesting depth: default limit 128 and custom limit.
  const nested = n => '('.repeat(n) + '1' + ')'.repeat(n);
  assert.doesNotThrow(() => parsePart21(stepText(`#1=FOO(${nested(120)});`)));
  expectSyntaxError(stepText(`#1=FOO(${nested(140)});`), /嵌套深度超过上限 128/);
  expectSyntaxError(stepText(`#1=FOO(${nested(8)});`), /嵌套深度超过上限 4/, { maxNestingDepth: 4 });
  assert.doesNotThrow(() => parsePart21(stepText(`#1=FOO(${nested(3)});`), { maxNestingDepth: 4 }));

  // Explicit limits for entity count, list length, string length, and input size.
  expectSyntaxError(stepText(`#1=A();\n#2=B();\n#3=C();`), /实体数量超过上限 2/, { maxEntities: 2 });
  expectSyntaxError(stepText(`#1=A((1,2,3,4));`), /参数列表元素数量超过上限 3/, { maxListLength: 3 });
  expectSyntaxError(stepText(`#1=A('abcdefgh');`), /字符串.*超出上限 5|字符串解码长度/, { maxStringLength: 5 });
  expectSyntaxError(stepText(`#1=A();`), /输入字符串长度.*超出上限 80/, { maxInputLength: 80 });
  const bytes = new TextEncoder().encode(stepText(`#1=A();`));
  assert.throws(() => parsePart21(bytes, { maxInputLength: 80 }), /输入字节数.*超出上限 80/);

  // Loader propagates parser syntax errors with entity context; no infinite loops or hangs.
  assert.throws(() => new STEPLoader().parse(stepText(`#1=FOO((1,2);`)), /期望|未闭合/);
}

// Part 21 edition 3: \P/\S code pages, raw line breaks in strings, signature sections.
{
  const escapeDoc = parsePart21(stepText(`#1=A('\\S\\C');
#2=A('\\PB\\\\S\\C');
#3=A('\\PC\\\\S\\C');
#4=A('\\PE\\\\S\\@');
#5=A('\\PG\\\\S\\C');
#6=A('\\PI\\\\S\\D');
#7=A('\\PB\\\\S\\C\\PA\\\\S\\C');
#8=A('\\PB\\\\S\\C');
#9=A('\\S\\C');`));
  // A=ISO-8859-1, B=ISO-8859-2, C=ISO-8859-3, E=ISO-8859-5, G=ISO-8859-7, I=ISO-8859-9.
  // ISO-8859-3 code position 0xC3 is unassigned -> U+FFFD.
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 7, 8, 9].map(id => escapeDoc.getEntity(id).args[0]),
    ['\u00C3', '\u0102', '\uFFFD', '\u0420', '\u0393', '\u00C4', '\u0102\u00C3', '\u0102', '\u00C3']
  );
  assert.throws(
    () => parsePart21(stepText(`#1=A('\\PJ\\\\S\\C');`)),
    err => err instanceof StepSyntaxError && /代码页选择器/.test(err.message)
  );

  // Raw CR/LF inside strings and inside \X2\ hex blocks are ignored (not part of the value).
  const lineBreakDoc = parsePart21(stepText(`#1=A('a\r\nb\rc\nd');
#2=A('keep\\X2\\00E9\r\n00E8\\X0\\end');`));
  assert.equal(lineBreakDoc.getEntity(1).args[0], 'abcd');
  assert.equal(lineBreakDoc.getEntity(2).args[0], 'keep\u00E9\u00E8end');

  // Edition 3 signature sections after END-ISO-10303-21; accept Base64 with + / =, comments,
  // quoted strings containing "ENDSEC;", and plain-text payload lines. Multiple sections allowed.
  const plain = stepText(`#1=PRODUCT('id-1','name','desc',());`);
  const signed = plain.replace(
    'END-ISO-10303-21;',
    `END-ISO-10303-21;
SIGNATURE;
-----BEGIN SIGNATURE-----
MIIGpg+/ABCD+/==
/* ENDSEC; inside comment */
'string with ENDSEC; and '' quote'
MOREbase64+/=
-----END SIGNATURE-----
ENDSEC;
SIGNATURE
AAAA+/==
ENDSEC;`
  );
  const signedDoc = parsePart21(signed);
  assert.equal(signedDoc.dataSectionCount, 1);
  assert.equal(signedDoc.entities.size, 1);
  assert.equal(signedDoc.getEntity(1).args[1], 'name');
  assert.throws(
    () => parsePart21(signed + '\ntrailing'),
    err => err instanceof StepSyntaxError && /多余内容/.test(err.message)
  );
  assert.throws(
    () => parsePart21(plain.replace('END-ISO-10303-21;', 'END-ISO-10303-21;\nSIGNATURE;\nAAAA+/==\n')),
    err => err instanceof StepSyntaxError && /SIGNATURE 段缺少 ENDSEC;/.test(err.message)
  );
  // A signature section encountered before END-ISO-10303-21 (tolerated legacy placement) uses
  // the same raw scanner and does not terminate on comments/strings containing ENDSEC;.
  const signatureBeforeEnd = plain.replace(
    'ENDSEC;\nEND-ISO-10303-21;',
    `ENDSEC;
SIGNATURE;
AAAA+/== /* ENDSEC; */
'ENDSEC;'
ENDSEC;
END-ISO-10303-21;`
  );
  assert.equal(parsePart21(signatureBeforeEnd).entities.size, 1);
}

// ===========================================================================
// 2. AP242 TESSELLATED_SOLID cube fixture (mixed normals, units, styles)
// ===========================================================================
{
  const text = readFixture('ap242-cube.stp');
  const loader = new STEPLoader();
  const model = loader.parse(text);
  assertModelContract(model, 'ap242-cube');
  assert.equal(model.name, 'TessCube');
  assert.equal(model.format, 'step');
  assert.equal(model.metadata.protocol, 'AP242');
  assert.match(model.metadata.schema, /^AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF/);
  assert.match(model.metadata.schemaName, /^AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF$/);
  assert.equal(model.metadata.implementationLevel, '2;1');
  assert.equal(model.metadata.upAxis, 'Z');
  assert.equal(model.metadata.unit, 'millimetre');
  assert.equal(model.metadata.unitSourceName, 'METRE');
  assert.equal(model.metadata.unitSymbol, 'mm');
  assert.equal(model.metadata.unitScaleToMm, 1);
  assert.equal(model.metadata.unitKnown, true);
  assert.equal(model.metadata.units.length, 1);
  assert.equal(model.metadata.warningCount, 0);
  assert.equal(model.metadata.limitationCount, 0);
  assert.equal(model.metadata.counts.shapeRepresentations, 1);
  assert.equal(model.metadata.counts.styledItems, 2);
  assert.equal(model.metadata.geometry.meshes, 1);
  assert.equal(model.metadata.geometry.vertices, 8);
  assert.equal(model.metadata.geometry.faces, 12);
  assert.equal(model.metadata.geometry.triangles, 12);
  assert.equal(model.metadata.geometry.materials, 2);
  assert.equal(model.metadata.representations[0].root, true);
  assert.equal(model.metadata.representations[0].productName, 'TessCube');

  assert.equal(model.meshes.length, 1);
  const mesh = model.meshes[0];
  assert.equal(mesh.vertices.length, 32); // 8 shared positions, xyzw
  assert.equal(mesh.faces.length, 12);
  assert.equal(countTriangles(model), 12);
  assertNear(computeSignedVolume(model), 1, 1e-5, 'cube volume');
  assert.deepEqual(computeBounds(model), { min: [0, 0, 0], max: [1, 1, 1] });
  assertMeshNormalsUnit(mesh, 'cube');
  assertNoNonFinite(mesh, 'cube');
  for (const face of mesh.faces) {
    assert.equal(face.vertexIndices.length, 3);
    assert.equal(face.normalIndices.length, 3);
    assert.equal(face.textureIndices.length, 0);
    assert.equal(face.tangentIndices.length, 0);
  }
  const normals = faceNormals(mesh);
  const foundAxes = new Set();
  for (const n of normals) {
    const axis = n.map(v => Math.round(v));
    foundAxes.add(axis.join(','));
    assert.ok(Math.hypot(axis[0], axis[1], axis[2]) === 1, `face normal not an axis: ${n}`);
  }
  assert.deepEqual([...foundAxes].sort(), ['-1,0,0', '0,-1,0', '0,0,-1', '0,0,1', '0,1,0', '1,0,0']);
  // For every face corner, the supplied/computed normal must agree with the geometric winding normal.
  for (let fi = 0; fi < mesh.faces.length; fi++) {
    for (const ni of mesh.faces[fi].normalIndices) {
      const actualNormal = [mesh.normals[ni * 3], mesh.normals[ni * 3 + 1], mesh.normals[ni * 3 + 2]];
      assertVecClose(actualNormal, normals[fi], 1e-5, `face ${fi} normal`);
    }
  }

  // Style mapping: full chain on +Z top, direct FILL_AREA_STYLE chain on -Z bottom.
  const topStyle = model.metadata.styles.find(style => style.targetId === 11);
  const bottomStyle = model.metadata.styles.find(style => style.targetId === 10);
  assert.ok(topStyle && bottomStyle);
  assert.equal(topStyle.applied, true);
  assert.equal(bottomStyle.applied, true);
  assert.equal(topStyle.clamped, false);
  assert.equal(topStyle.colorName, 'top colour');
  assertVecClose(topStyle.color, [0.8, 0.2, 0.1], 1e-6);
  assertVecClose(bottomStyle.color, [0.1, 0.5, 0.9], 1e-6);
  assert.notEqual(topStyle.material, bottomStyle.material);
  assertVecClose(
    [model.materials[topStyle.material].diffuse.x, model.materials[topStyle.material].diffuse.y, model.materials[topStyle.material].diffuse.z],
    [0.8, 0.2, 0.1], 1e-6
  );
  for (let fi = 0; fi < mesh.faces.length; fi++) {
    const normal = normals[fi];
    if (normal[2] > 0.9) assert.equal(mesh.faces[fi].material, topStyle.material);
    else if (normal[2] < -0.9) assert.equal(mesh.faces[fi].material, bottomStyle.material);
    else assert.equal(mesh.faces[fi].material, undefined);
  }

  // toTypedArrays must be idempotent for already-typed loader output.
  const vertexRef = mesh.vertices;
  const faceRef = mesh.faces[0].vertexIndices;
  toTypedArrays(model);
  toTypedArrays(model);
  assert.equal(model.meshes[0].vertices, vertexRef);
  assert.equal(model.meshes[0].faces[0].vertexIndices, faceRef);
  assert.equal(model.meshes[0].faces.length, 12);
  assertModelContract(model, 'ap242-cube-after-toTypedArrays');
}

// ===========================================================================
// 3. Normals, pnindex, no-pnindex fallback, complex faces/surface sets
// ===========================================================================
{
  // Per-point normals mapped through pnindex, including shared coordinates with distinct normals.
  const pnStep = stepText(`#1=COORDINATES_LIST('shared',4,((0.,0.,0.),(1.,0.,0.),(1.,1.,0.),(0.,1.,0.)));
#2=TRIANGULATED_FACE('pn',#1,6,((0.,0.,2.),(0.,1.,0.),(1.,0.,0.),(0.,0.,-2.),(0.,-1.,0.),(-1.,0.,0.)),$,(1,2,3,1,4,3),((1,2,3),(4,5,6)));
#700=TESSELLATED_SHAPE_REPRESENTATION('rep',(#2),#900);
${MM_CONTEXT}`);
  const pnModel = new STEPLoader().parse(pnStep);
  assertModelContract(pnModel);
  const pnMesh = pnModel.meshes[0];
  assert.equal(pnMesh.faces.length, 2);
  assert.equal(pnMesh.vertices.length, 16); // 4 deduplicated positions
  const n0 = Array.from(pnMesh.faces[0].normalIndices, i => [
    pnMesh.normals[i * 3], pnMesh.normals[i * 3 + 1], pnMesh.normals[i * 3 + 2]
  ]);
  const n1 = Array.from(pnMesh.faces[1].normalIndices, i => [
    pnMesh.normals[i * 3], pnMesh.normals[i * 3 + 1], pnMesh.normals[i * 3 + 2]
  ]);
  assertVecClose(n0[0], [0, 0, 1], 1e-6);
  assertVecClose(n0[1], [0, 1, 0], 1e-6);
  assertVecClose(n0[2], [1, 0, 0], 1e-6);
  assertVecClose(n1[0], [0, 0, -1], 1e-6);
  assertVecClose(n1[1], [0, -1, 0], 1e-6);
  assertVecClose(n1[2], [-1, 0, 0], 1e-6);
  const v1 = facePositions(pnMesh, 1);
  assert.deepEqual(v1, [[0, 0, 0], [0, 1, 0], [1, 1, 0]]);

  // Single planar normal (non-unit in source is normalized), empty normals compute flat normal,
  // and a zero source normal falls back to the geometric normal with a warning.
  for (const normals of ['((0.,0.,5.))', '()', '((0.,0.,0.))']) {
    const s = stepText(`#1=COORDINATES_LIST('t',3,((0.,0.,0.),(1.,0.,0.),(0.,1.,0.)));
#2=TRIANGULATED_FACE('t',#1,3,${normals},$,(),((1,2,3)));
#700=TESSELLATED_SHAPE_REPRESENTATION('rep',(#2),#900);
${MM_CONTEXT}`);
    const m = new STEPLoader().parse(s);
    const mesh = m.meshes[0];
    assert.equal(mesh.faces.length, 1);
    for (const ni of mesh.faces[0].normalIndices) {
      assertVecClose([mesh.normals[ni * 3], mesh.normals[ni * 3 + 1], mesh.normals[ni * 3 + 2]], [0, 0, 1], 1e-6);
    }
    assertNoNonFinite(mesh);
    if (normals.includes('0.,0.,0.')) {
      assert.ok(m.metadata.warnings.some(w => /源法线|几何法线/.test(w)), m.metadata.warnings.join(';'));
    }
  }

  // No pnindex: triangles index COORDINATES_LIST directly (example shaped like OCCT issue #33412).
  const noPn = stepText(`#1=COORDINATES_LIST('p',4,((-157.814575,-532.5,616.),(-157.814575,-167.5,616.),(-25.814579,-532.5,616.),(-25.814579,-167.5,616.)));
#2=TRIANGULATED_FACE('',#1,4,((0.,0.,1.)),$,(),((1,3,4),(4,2,1)));
#700=TESSELLATED_SHAPE_REPRESENTATION('rep',(#2),#900);
${MM_CONTEXT}`);
  const noPnModel = new STEPLoader().parse(noPn);
  const noPnMesh = noPnModel.meshes[0];
  assert.equal(noPnMesh.faces.length, 2);
  const noPnFaces = [facePositions(noPnMesh, 0), facePositions(noPnMesh, 1)];
  const noPnExpected = [[
    [-157.814575, -532.5, 616], [-25.814579, -532.5, 616], [-25.814579, -167.5, 616]
  ], [
    [-25.814579, -167.5, 616], [-157.814575, -167.5, 616], [-157.814575, -532.5, 616]
  ]];
  for (let fi = 0; fi < 2; fi++) {
    for (let ci = 0; ci < 3; ci++) assertVecClose(noPnFaces[fi][ci], noPnExpected[fi][ci], 1e-3, `no-pnindex face ${fi} corner ${ci}`);
  }
  for (const ni of noPnMesh.faces[0].normalIndices) {
    assertVecClose([noPnMesh.normals[ni * 3], noPnMesh.normals[ni * 3 + 1], noPnMesh.normals[ni * 3 + 2]], [0, 0, 1], 1e-6);
  }
}

// Complex_TRIANGULATED_FACE strips/fans (CAx-IF Figure 3 ordering)
{
  const coords = [
    [0, 0, 0], [1, 0, 0], [1, 1, 0], [2, 1, 0], [2, 2, 0], [3, 2, 0], [3, 3, 0],
    [0, 5, 0], [1, 5, 0], [1, 6, 0], [2, 6, 0], [2, 7, 0]
  ];
  const complexStep = stepText(`#1=COORDINATES_LIST('c',${coords.length},(${coords.map(pt).join(',')}));
#2=COMPLEX_TRIANGULATED_FACE('strip',#1,14,(),$,(),((1,2,3,4,5,6,7)),());
#3=COMPLEX_TRIANGULATED_FACE('fan',#1,14,(),$,(),(),((8,9,10,11,12)));
#4=TESSELLATED_SHELL('shell',(#2,#3),$);
#700=TESSELLATED_SHAPE_REPRESENTATION('rep',(#4),#900);
${MM_CONTEXT}`);
  const model = new STEPLoader().parse(complexStep);
  assertModelContract(model);
  const mesh = model.meshes[0];
  assert.equal(mesh.faces.length, 8);
  const expected = [
    [[0, 0, 0], [1, 1, 0], [1, 0, 0]],
    [[1, 0, 0], [1, 1, 0], [2, 1, 0]],
    [[1, 1, 0], [2, 2, 0], [2, 1, 0]],
    [[2, 1, 0], [2, 2, 0], [3, 2, 0]],
    [[2, 2, 0], [3, 3, 0], [3, 2, 0]],
    [[0, 5, 0], [1, 6, 0], [1, 5, 0]],
    [[0, 5, 0], [2, 6, 0], [1, 6, 0]],
    [[0, 5, 0], [2, 7, 0], [2, 6, 0]]
  ];
  for (let i = 0; i < expected.length; i++) {
    assert.deepEqual(facePositions(mesh, i), expected[i], `complex triangle ${i}`);
  }
  // Expanded triangles follow the formula exactly (the test fan has mixed projected winding,
  // so each triangle's normal is checked for unit length / consistency with its own winding).
  for (const n of faceNormals(mesh)) {
    assert.ok(Math.abs(Math.hypot(n[0], n[1], n[2]) - 1) < 1e-5, 'expanded triangle normal must be unit');
    assert.ok(Math.abs(Math.abs(n[2]) - 1) < 1e-5, 'planar expanded triangles must lie in z=0 plane');
  }
  assertMeshNormalsUnit(mesh, 'complex mesh');

  // A repeated-index strip restart triangle is skipped with a warning.
  const restart = stepText(`#1=COORDINATES_LIST('c',3,((0.,0.,0.),(1.,0.,0.),(0.,1.,0.)));
#2=COMPLEX_TRIANGULATED_FACE('restart',#1,3,(),$,(),((1,2,3,3)),());
#700=TESSELLATED_SHAPE_REPRESENTATION('rep',(#2),#900);
${MM_CONTEXT}`);
  const restartModel = new STEPLoader().parse(restart);
  assert.equal(restartModel.meshes[0].faces.length, 1);
  assert.ok(restartModel.metadata.warnings.some(w => /退化三角形/.test(w)));

  // Both strips and fans empty violates complex_triangulated_face WR3.
  assert.throws(() => new STEPLoader().parse(stepText(`#1=COORDINATES_LIST('c',3,((0.,0.,0.),(1.,0.,0.),(0.,1.,0.)));
#2=COMPLEX_TRIANGULATED_FACE('bad',#1,3,(),$,(),(),());
#700=TESSELLATED_SHAPE_REPRESENTATION('rep',(#2),#900);
${MM_CONTEXT}`)), /triangle_strips 与 triangle_fans 均为空/);

  // Complex triangulated SURFACE SET variant and direct TRIANGULATED_SURFACE_SET / TESSELLATED_SURFACE_SET entries.
  const surfaceSets = stepText(`#1=COORDINATES_LIST('quad',4,((0.,0.,0.),(1.,0.,0.),(1.,1.,0.),(0.,1.,0.)));
#2=TRIANGULATED_SURFACE_SET('simple-surface',#1,4,(),(),((1,2,3),(1,3,4)));
#3=COMPLEX_TRIANGULATED_SURFACE_SET('complex-surface',#1,4,(),(),((1,2,3,4)),((1,2,3)));
#4=TESSELLATED_SURFACE_SET('legacy-surface',#1,4,(),((1,2,3)));
#700=TESSELLATED_SHAPE_REPRESENTATION('rep',(#2,#3,#4),#900);
${MM_CONTEXT}`);
  const ssModel = new STEPLoader().parse(surfaceSets);
  assert.equal(ssModel.meshes.length, 3);
  assert.deepEqual(ssModel.meshes.map(m => m.faces.length), [2, 3, 1]);
  assert.equal(ssModel.metadata.limitationCount, 0);
}

// Legacy tessellated solid layout (outer shell + voids), empty container, alternate face arg order, unsupported item.
{
  const legacy = stepText(`#1=COORDINATES_LIST('cube',8,(${cubePoints.map(pt).join(',')}));
#2=TRIANGULATED_FACE('f1',#1,8,(),$,(),((1,4,3),(1,3,2)));
#3=TRIANGULATED_FACE('f2',#1,8,(),$,(),((5,6,7),(5,7,8)));
#4=TRIANGULATED_FACE('f3',#1,8,(),$,(),((1,2,6),(1,6,5)));
#5=TRIANGULATED_FACE('f4',#1,8,(),$,(),((4,8,7),(4,7,3)));
#6=TRIANGULATED_FACE('f5',#1,8,(),$,(),((1,5,8),(1,8,4)));
#7=TRIANGULATED_FACE('f6',#1,8,(),$,(),((2,3,7),(2,7,6)));
#8=TESSELLATED_SHELL('outer-shell',(#2,#3,#4,#5,#6,#7),$);
#9=TESSELLATED_SOLID('LegacyCube',#8,());
#700=TESSELLATED_SHAPE_REPRESENTATION('rep',(#9),#900);
${MM_CONTEXT}`);
  const legacyModel = new STEPLoader().parse(legacy);
  assert.equal(legacyModel.meshes.length, 1);
  assert.equal(legacyModel.meshes[0].faces.length, 12);
  assertNear(computeSignedVolume(legacyModel), 1, 1e-5, 'legacy tessellated solid volume');

  // Alternate TRIANGULATED_FACE argument order (pnindex before geometric_link) is accepted.
  const altOrder = stepText(`#1=COORDINATES_LIST('t',3,((0.,0.,0.),(1.,0.,0.),(0.,1.,0.)));
#2=TRIANGULATED_FACE('alt',#1,3,(),(),$,((1,2,3)));
#700=TESSELLATED_SHAPE_REPRESENTATION('rep',(#2),#900);
${MM_CONTEXT}`);
  assert.equal(new STEPLoader().parse(altOrder).meshes[0].faces.length, 1);

  // Empty tessellated solid is explicit in metadata; sibling geometry is not lost.
  const mixed = stepText(`#1=COORDINATES_LIST('t',3,((0.,0.,0.),(1.,0.,0.),(0.,1.,0.)));
#2=TRIANGULATED_FACE('ok',#1,3,(),$,(),((1,2,3)));
#3=TESSELLATED_SOLID('EmptySolid',(),$);
#4=CUBIC_BEZIER_TRIANGULATED_FACE('curved',#1,3,(),$,(),());
#5=TESSELLATED_SOLID('Mixed',(#4,#2),$);
#700=TESSELLATED_SHAPE_REPRESENTATION('rep',(#3,#5),#900);
${MM_CONTEXT}`);
  const mixedModel = new STEPLoader().parse(mixed);
  assert.equal(mixedModel.meshes.length, 1);
  assert.equal(mixedModel.meshes[0].faces.length, 1);
  assert.ok(mixedModel.metadata.limitations.some(l => l.type === 'EMPTY_TESSELLATED_CONTAINER' && l.entityId === 3));
  assert.ok(mixedModel.metadata.limitations.some(l => l.type === 'UNSUPPORTED_ITEM' && l.entityId === 4));
  assert.ok(mixedModel.metadata.warnings.length > 0);
  assert.ok(mixedModel.metadata.limitationCount >= 2);

  // Error cases include entity ids and context.
  const baseCoords = `#1=COORDINATES_LIST('c',3,((0.,0.,0.),(1.,0.,0.),(0.,1.,0.)));`;
  assert.throws(() => new STEPLoader().parse(stepText(`${baseCoords}
#2=TRIANGULATED_FACE('bad',#1,3,(),$,(),((1,2,4)));
#700=TESSELLATED_SHAPE_REPRESENTATION('rep',(#2),#900);\n${MM_CONTEXT}`)),
    err => err instanceof StepError && /#2/.test(err.message) && /越界/.test(err.message) && /1\.\.3/.test(err.message));
  assert.throws(() => new STEPLoader().parse(stepText(`${baseCoords}
#2=TRIANGULATED_FACE('bad',#1,3,(),$,(1,2,7),((1,2,3)));
#700=TESSELLATED_SHAPE_REPRESENTATION('rep',(#2),#900);\n${MM_CONTEXT}`)),
    err => err instanceof StepError && /#2/.test(err.message) && /pnindex\[2\]=7 越界/.test(err.message));
  assert.throws(() => new STEPLoader().parse(stepText(`${baseCoords}
#2=TRIANGULATED_FACE('bad',#1,4,((0.,0.,1.),(0.,1.,0.),(1.,0.,0.)),$,(),((1,2,3)));
#700=TESSELLATED_SHAPE_REPRESENTATION('rep',(#2),#900);\n${MM_CONTEXT}`)),
    err => err instanceof StepError && /#2/.test(err.message) && /normals 数量/.test(err.message));
  assert.throws(() => new STEPLoader().parse(stepText(`${baseCoords}
#2=TRIANGULATED_FACE('bad',#1,3,(),$,(1,2),((1,2,3)));
#700=TESSELLATED_SHAPE_REPRESENTATION('rep',(#2),#900);\n${MM_CONTEXT}`)),
    err => err instanceof StepError && /pnindex 长度/.test(err.message));
  assert.throws(() => new STEPLoader().parse(stepText(`#1=CLOSED_SHELL('broken-shell',(#999));
#2=FACETED_BREP('broken',#1);
#700=SHAPE_REPRESENTATION('rep',(#2),#900);\n${MM_CONTEXT}`)),
    err => err instanceof StepError && /#999/.test(err.message) && /CLOSED_SHELL/.test(err.message) && /#1/.test(err.message));
}

// Triangle limits are enforced before complex strip/fan expansion and never allocate the full triangle list.
{
  const loader = new STEPLoader();
  const planarCoords = `#1=COORDINATES_LIST('c',3,((0.,0.,0.),(1.,0.,0.),(0.,1.,0.)));`;
  const twoTriangles = stepText(`${planarCoords}
#2=TRIANGULATED_FACE('two',#1,3,(),$,(),((1,2,3),(1,3,2)));
#700=TESSELLATED_SHAPE_REPRESENTATION('rep',(#2),#900);
${MM_CONTEXT}`);
  const within = loader.parse(twoTriangles, { limits: { maxTriangles: 2 } });
  assert.equal(within.meshes[0].faces.length, 2);
  assert.equal(within.metadata.limits.maxTriangles, 2);
  assert.equal(within.metadata.geometry.triangles, 2);
  assert.throws(
    () => loader.parse(twoTriangles, { limits: { maxTriangles: 1 } }),
    err => err instanceof StepError && err.entityId === 2 && /三角形数量超过上限 1/.test(err.message)
  );

  const smallStrip = stepText(`${planarCoords}
#2=COMPLEX_TRIANGULATED_FACE('strip',#1,3,(),$,(),((1,2,3,1,2)),());
#700=TESSELLATED_SHAPE_REPRESENTATION('rep',(#2),#900);
${MM_CONTEXT}`);
  assert.equal(loader.parse(smallStrip, { limits: { maxTriangles: 3 } }).meshes[0].faces.length, 3);
  assert.throws(
    () => loader.parse(smallStrip, { limits: { maxTriangles: 2 } }),
    err => err instanceof StepError && err.entityId === 2 && /三角形数量超过上限 2/.test(err.message)
  );

  // Degenerate triangles are skipped and do not consume the triangle budget.
  const degenerateStrip = stepText(`${planarCoords}
#2=COMPLEX_TRIANGULATED_FACE('restart',#1,3,(),$,(),((1,2,3,3)),());
#700=TESSELLATED_SHAPE_REPRESENTATION('rep',(#2),#900);
${MM_CONTEXT}`);
  assert.equal(loader.parse(degenerateStrip, { limits: { maxTriangles: 1 } }).meshes[0].faces.length, 1);
  const degenerateList = stepText(`${planarCoords}
#2=TRIANGULATED_FACE('degen',#1,3,(),$,(),((1,2,3),(1,1,2)));
#700=TESSELLATED_SHAPE_REPRESENTATION('rep',(#2),#900);
${MM_CONTEXT}`);
  assert.equal(loader.parse(degenerateList, { limits: { maxTriangles: 1 } }).meshes[0].faces.length, 1);

  const indexCount = 500000;
  const stripPositions = `(${Array.from({ length: indexCount }, (_, i) => i + 1).join(',')})`;
  const pnindexList = `(${Array.from({ length: indexCount }, (_, i) => (i % 3) + 1).join(',')})`;
  const bigStrip = stepText(`${planarCoords}
#2=COMPLEX_TRIANGULATED_FACE('big',#1,${indexCount},(),$,${pnindexList},(${stripPositions}),());
#700=TESSELLATED_SHAPE_REPRESENTATION('rep',(#2),#900);
${MM_CONTEXT}`);
  if (typeof global.gc === 'function') global.gc();
  const heapBefore = process.memoryUsage().heapUsed;
  const started = performance.now();
  assert.throws(
    () => loader.parse(bigStrip, { limits: { maxTriangles: 1 } }),
    err => err instanceof StepError && err.entityId === 2 && /三角形数量超过上限 1/.test(err.message)
  );
  const elapsedMs = performance.now() - started;
  const heapDeltaMB = (process.memoryUsage().heapUsed - heapBefore) / (1024 * 1024);
  assert.ok(elapsedMs < 1500, `oversized strip should fail fast before expansion; took ${elapsedMs.toFixed(1)}ms`);
  if (typeof global.gc === 'function') {
    assert.ok(heapDeltaMB < 55, `oversized strip allocated ${heapDeltaMB.toFixed(1)} MiB before failing (expected < 55 MiB)`);
  }
}

// ===========================================================================
// 4. Faceted / planar polygonal B-rep (concave, holes, orientation, edge loops, voids)
// ===========================================================================

function singleBrepFaceStep({ outer, holes = [], outerOrientation = '.T.', holeOrientation = '.T.' }) {
  let id = 1;
  let body = '';
  const allPts = [...outer, ...holes.flat()];
  const pointIds = [];
  for (const p of allPts) {
    body += `#${id}=CARTESIAN_POINT('',${pt(p)});\n`;
    pointIds.push(id++);
  }
  const placementId = id++;
  body += `#${placementId}=AXIS2_PLACEMENT_3D('',#${pointIds[0]},$,$);\n`;
  const planeId = id++;
  body += `#${planeId}=PLANE('',#${placementId});\n`;
  const boundIds = [];
  const outerLoop = id++;
  body += `#${outerLoop}=POLY_LOOP('outer',(${pointIds.slice(0, outer.length).map(i => '#' + i).join(',')}));\n`;
  const outerBound = id++;
  body += `#${outerBound}=FACE_OUTER_BOUND('',#${outerLoop},${outerOrientation});\n`;
  boundIds.push(outerBound);
  let cursor = outer.length;
  for (let hi = 0; hi < holes.length; hi++) {
    const hole = holes[hi];
    const loop = id++;
    body += `#${loop}=POLY_LOOP('hole${hi}',(${pointIds.slice(cursor, cursor + hole.length).map(i => '#' + i).join(',')}));\n`;
    const bound = id++;
    body += `#${bound}=FACE_BOUND('',#${loop},${holeOrientation});\n`;
    boundIds.push(bound);
    cursor += hole.length;
  }
  const faceId = id++;
  body += `#${faceId}=ADVANCED_FACE('face',(${boundIds.map(i => '#' + i).join(',')}),#${planeId},.T.);\n`;
  const repId = id++;
  body += `#${repId}=SHAPE_REPRESENTATION('rep',(#${faceId}),#900);\n${MM_CONTEXT}`;
  return { text: stepText(body), faceId };
}

{
  // Static FACETED_BREP cube fixture.
  const model = new STEPLoader().parse(readFixture('faceted-brep-cube.stp'));
  assertModelContract(model, 'faceted-brep-cube');
  assert.equal(model.name, 'FacetedCube');
  assert.equal(model.format, 'step');
  assert.equal(model.meshes.length, 1);
  assert.equal(model.meshes[0].faces.length, 12);
  assert.equal(model.meshes[0].vertices.length, 32);
  assertNear(computeSignedVolume(model), 1, 1e-5, 'faceted cube volume');
  assert.deepEqual(computeBounds(model), { min: [0, 0, 0], max: [1, 1, 1] });
  assert.deepEqual(
    [...new Set(faceNormals(model.meshes[0]).map(n => n.map(v => Math.round(v)).join(',')))].sort(),
    ['-1,0,0', '0,-1,0', '0,0,-1', '0,0,1', '0,1,0', '1,0,0']
  );
  assert.equal(model.metadata.limitationCount, 0);
  assert.equal(model.metadata.warningCount, 0);

  // MANIFOLD_SOLID_BREP shares the same shell/face pipeline.
  const manifoldText = readFixture('faceted-brep-cube.stp').replace("=FACETED_BREP('FacetedCube'", "=MANIFOLD_SOLID_BREP('FacetedCube'");
  const manifold = new STEPLoader().parse(manifoldText);
  assert.equal(manifold.meshes.length, 1);
  assert.equal(manifold.meshes[0].faces.length, 12);
  assertNear(computeSignedVolume(manifold), 1, 1e-5, 'manifold brep volume');

  // Concave L-shaped polygon: 6 vertices -> 4 ears, area = 5.
  const lShape = [[0, 0, 0], [3, 0, 0], [3, 1, 0], [1, 1, 0], [1, 3, 0], [0, 3, 0]];
  const concave = new STEPLoader().parse(singleBrepFaceStep({ outer: lShape }).text);
  assertModelContract(concave, 'concave');
  assert.equal(concave.meshes.length, 1);
  const concaveMesh = concave.meshes[0];
  assert.equal(concaveMesh.faces.length, 4);
  assert.equal(concaveMesh.faces.length, lShape.length - 2);
  assertNear(meshArea(concaveMesh), 5, 1e-5, 'concave L area');
  for (let fi = 0; fi < concaveMesh.faces.length; fi++) {
    const pts = facePositions(concaveMesh, fi);
    const cx = (pts[0][0] + pts[1][0] + pts[2][0]) / 3;
    const cy = (pts[0][1] + pts[1][1] + pts[2][1]) / 3;
    const insideL = (cy <= 1 + 1e-6 && cx >= -1e-6 && cx <= 3 + 1e-6) ||
      (cx <= 1 + 1e-6 && cy >= -1e-6 && cy <= 3 + 1e-6);
    assert.ok(insideL, `concave triangle centroid outside L: (${cx}, ${cy})`);
  }
  for (const n of faceNormals(concaveMesh)) assertVecClose(n, [0, 0, 1], 1e-6, 'concave normal');
  assertNoNonFinite(concaveMesh);

  // Direction flips: either reversed input points or FACE_OUTER_BOUND orientation .F. reverses winding.
  const reversedPoints = new STEPLoader().parse(singleBrepFaceStep({ outer: lShape.slice().reverse() }).text);
  for (const n of faceNormals(reversedPoints.meshes[0])) assertVecClose(n, [0, 0, -1], 1e-6, 'reversed points normal');
  assertNear(meshArea(reversedPoints.meshes[0]), 5, 1e-5, 'reversed L area');
  const flippedBound = new STEPLoader().parse(singleBrepFaceStep({ outer: lShape, outerOrientation: '.F.' }).text);
  for (const n of faceNormals(flippedBound.meshes[0])) assertVecClose(n, [0, 0, -1], 1e-6, 'flipped bound normal');
  assertNear(meshArea(flippedBound.meshes[0]), 5, 1e-5, 'flipped bound L area');

  // Adjacent duplicate points are removed before triangulation.
  const dupPts = [lShape[0], lShape[0], ...lShape.slice(1)];
  const duplicateModel = new STEPLoader().parse(singleBrepFaceStep({ outer: dupPts }).text);
  const dupMesh = duplicateModel.meshes[0];
  assert.equal(dupMesh.faces.length, 4);
  assertNear(meshArea(dupMesh), 5, 1e-5, 'duplicate-point L area');
  for (const n of faceNormals(dupMesh)) assertVecClose(n, [0, 0, 1], 1e-6, 'duplicate-point normal');

  // Square with a square hole: area 16 - 4 = 12, 8 triangles, no triangle centroid inside the hole.
  const outerSquare = [[0, 0, 0], [4, 0, 0], [4, 4, 0], [0, 4, 0]];
  const holeCW = [[1, 1, 0], [1, 3, 0], [3, 3, 0], [3, 1, 0]];
  for (const variant of [
    { holes: [holeCW], holeOrientation: '.T.' },
    { holes: [holeCW.slice().reverse()], holeOrientation: '.F.' }
  ]) {
    const holed = new STEPLoader().parse(singleBrepFaceStep({ outer: outerSquare, ...variant }).text);
    assertModelContract(holed, 'holed');
    const holedMesh = holed.meshes[0];
    assert.equal(holedMesh.faces.length, 8);
    assertNear(meshArea(holedMesh), 12, 1e-5, 'holed-square area');
    for (let fi = 0; fi < holedMesh.faces.length; fi++) {
      const pts = facePositions(holedMesh, fi);
      const cx = (pts[0][0] + pts[1][0] + pts[2][0]) / 3;
      const cy = (pts[0][1] + pts[1][1] + pts[2][1]) / 3;
      const strictlyInsideHole = cx > 1 + 1e-4 && cx < 3 - 1e-4 && cy > 1 + 1e-4 && cy < 3 - 1e-4;
      assert.equal(strictlyInsideHole, false, `triangle centroid (${cx},${cy}) leaked into hole`);
      assertVecClose(faceNormals(holedMesh)[fi], [0, 0, 1], 1e-6, 'holed normal');
    }
    assertNoNonFinite(holedMesh);
  }

  // Degenerate collinear face does not crash; it produces wireframe + limitations, sibling valid face survives.
  const degenerateBody = `#1=CARTESIAN_POINT('',(0.,0.,0.));#2=CARTESIAN_POINT('',(1.,0.,0.));#3=CARTESIAN_POINT('',(2.,0.,0.));
#4=CARTESIAN_POINT('',(0.,0.,0.));#5=CARTESIAN_POINT('',(1.,0.,0.));#6=CARTESIAN_POINT('',(0.,1.,0.));
#10=AXIS2_PLACEMENT_3D('',#1,$,$);#11=PLANE('',#10);
#20=POLY_LOOP('',(#1,#2,#3));#21=FACE_OUTER_BOUND('',#20,.T.);#22=ADVANCED_FACE('degenerate',(#21),#11,.T.);
#30=POLY_LOOP('',(#4,#5,#6));#31=FACE_OUTER_BOUND('',#30,.T.);#32=ADVANCED_FACE('valid',(#31),#11,.T.);
#40=SHAPE_REPRESENTATION('rep',(#22,#32),#900);
${MM_CONTEXT}`;
  const degenerateModel = new STEPLoader().parse(stepText(degenerateBody));
  assertModelContract(degenerateModel, 'degenerate+valid');
  const solidLike = degenerateModel.meshes.find(m => m.faces.length > 0);
  const wireLike = degenerateModel.meshes.find(m => m.lines.length > 0);
  assert.ok(solidLike && wireLike, `expected valid face mesh and wireframe, got ${degenerateModel.meshes.map(m => m.name)}`);
  assert.equal(solidLike.faces.length, 1);
  assertNear(meshArea(solidLike), 0.5, 1e-6, 'valid sibling area');
  assert.equal(wireLike.faces.length, 0);
  assert.equal(wireLike.lines.length, 1);
  assert.ok(degenerateModel.metadata.limitations.some(l => l.type === 'DEGENERATE_FACE' && l.entityId === 22));
  assertNoNonFinite(solidLike);

  // EDGE_LOOP / ORIENTED_EDGE / EDGE_CURVE / VERTEX_POINT path with one reversed edge orientation.
  const edgeLoopBody = `#1=CARTESIAN_POINT('',(0.,0.,0.));#2=CARTESIAN_POINT('',(1.,0.,0.));#3=CARTESIAN_POINT('',(0.,1.,0.));
#10=VERTEX_POINT('',#1);#11=VERTEX_POINT('',#2);#12=VERTEX_POINT('',#3);
#20=EDGE_CURVE('',#10,#11,$,.T.);#21=EDGE_CURVE('',#11,#12,$,.T.);#22=EDGE_CURVE('',#10,#12,$,.T.);
#30=ORIENTED_EDGE('',*,*,#20,.T.);#31=ORIENTED_EDGE('',*,*,#21,.T.);#32=ORIENTED_EDGE('',*,*,#22,.F.);
#40=EDGE_LOOP('',(#30,#31,#32));#41=FACE_OUTER_BOUND('',#40,.T.);
#50=AXIS2_PLACEMENT_3D('',#1,$,$);#51=PLANE('',#50);
#60=ADVANCED_FACE('triangle-edge-loop',(#41),#51,.T.);
#70=SHAPE_REPRESENTATION('rep',(#60),#900);
${MM_CONTEXT}`;
  const edgeModel = new STEPLoader().parse(stepText(edgeLoopBody));
  assertModelContract(edgeModel, 'edge-loop');
  assert.equal(edgeModel.meshes.length, 1);
  assert.equal(edgeModel.meshes[0].faces.length, 1);
  assertNear(meshArea(edgeModel.meshes[0]), 0.5, 1e-6, 'edge-loop triangle area');
  assertVecClose(faceNormals(edgeModel.meshes[0])[0], [0, 0, 1], 1e-6, 'edge-loop normal');
  assert.deepEqual(
    facePositions(edgeModel.meshes[0], 0).map(p => p.join(',')).sort(),
    ['0,0,0', '0,1,0', '1,0,0']
  );

  // ORIENTED_FACE wrapper reverses the underlying face orientation.
  const orientedFaceBody = `#1=CARTESIAN_POINT('',(0.,0.,0.));#2=CARTESIAN_POINT('',(1.,0.,0.));#3=CARTESIAN_POINT('',(0.,1.,0.));
#20=POLY_LOOP('',(#1,#2,#3));#21=FACE_OUTER_BOUND('',#20,.T.);
#50=AXIS2_PLACEMENT_3D('',#1,$,$);#51=PLANE('',#50);#60=ADVANCED_FACE('base',(#21),#51,.T.);
#61=ORIENTED_FACE('flipped',#60,.F.);
#70=SHAPE_REPRESENTATION('rep',(#61),#900);
${MM_CONTEXT}`;
  const orientedFaceModel = new STEPLoader().parse(stepText(orientedFaceBody));
  assert.equal(orientedFaceModel.meshes.length, 1);
  assert.equal(orientedFaceModel.meshes[0].faces.length, 1);
  assertNear(meshArea(orientedFaceModel.meshes[0]), 0.5, 1e-6, 'oriented face area');
  assertVecClose(faceNormals(orientedFaceModel.meshes[0])[0], [0, 0, -1], 1e-6, 'oriented face normal');

  // BREP_WITH_VOIDS: outer 2^3 cube minus inner 1^3 cube (ORIENTED_CLOSED_SHELL .F.) -> volume 7.
  function addCubeShell(startId, lo, hi) {
    let id = startId;
    let data = '';
    const coords = [
      [lo, lo, lo], [hi, lo, lo], [hi, hi, lo], [lo, hi, lo],
      [lo, lo, hi], [hi, lo, hi], [hi, hi, hi], [lo, hi, hi]
    ];
    const pointIds = [];
    for (const p of coords) {
      data += `#${id}=CARTESIAN_POINT('',${pt(p)});\n`;
      pointIds.push(id++);
    }
    const placementId = id++;
    const planeId = id++;
    data += `#${placementId}=AXIS2_PLACEMENT_3D('',#${pointIds[0]},$,$);\n#${planeId}=PLANE('',#${placementId});\n`;
    const faceIds = [];
    for (const poly of [[1, 4, 3, 2], [5, 6, 7, 8], [1, 2, 6, 5], [4, 8, 7, 3], [1, 5, 8, 4], [2, 3, 7, 6]]) {
      const loop = id++, bound = id++, face = id++;
      data += `#${loop}=POLY_LOOP('',(${poly.map(i => '#' + pointIds[i - 1]).join(',')}));\n`;
      data += `#${bound}=FACE_OUTER_BOUND('',#${loop},.T.);\n`;
      data += `#${face}=ADVANCED_FACE('',(#${bound}),#${planeId},.T.);\n`;
      faceIds.push(face);
    }
    const shellId = id++;
    data += `#${shellId}=CLOSED_SHELL('',(${faceIds.map(i => '#' + i).join(',')}));\n`;
    return { data, nextId: id, shellId };
  }
  const outerCube = addCubeShell(1, 0, 2);
  const innerCube = addCubeShell(outerCube.nextId, 0.5, 1.5);
  let voidId = innerCube.nextId;
  let voidBody = outerCube.data + innerCube.data;
  const orientedVoid = voidId++;
  voidBody += `#${orientedVoid}=ORIENTED_CLOSED_SHELL('void',#${innerCube.shellId},.F.);\n`;
  const voidedId = voidId++;
  voidBody += `#${voidedId}=BREP_WITH_VOIDS('VoidedCube',#${outerCube.shellId},(#${orientedVoid}));\n`;
  const voidRep = voidId++;
  voidBody += `#${voidRep}=SHAPE_REPRESENTATION('voided-rep',(#${voidedId}),#900);\n${MM_CONTEXT}`;
  const voidedModel = new STEPLoader().parse(stepText(voidBody));
  assertModelContract(voidedModel, 'brep-with-voids');
  assert.equal(voidedModel.meshes.length, 1);
  assert.equal(voidedModel.meshes[0].faces.length, 24);
  assert.equal(voidedModel.meshes[0].vertices.length / 4, 16);
  assertNear(computeSignedVolume(voidedModel), 7, 1e-4, 'brep with void volume');
  assert.equal(voidedModel.metadata.limitationCount, 0);

  // Unsupported curved face -> explicit limitation + boundary wireframe; sibling tessellation survives.
  const curvedBody = `#1=CARTESIAN_POINT('',(0.,0.,0.));#2=CARTESIAN_POINT('',(1.,0.,0.));#3=CARTESIAN_POINT('',(1.,1.,0.));#4=CARTESIAN_POINT('',(0.,1.,0.));
#5=VERTEX_POINT('',#1);#6=VERTEX_POINT('',#2);#7=VERTEX_POINT('',#3);#8=VERTEX_POINT('',#4);
#9=EDGE_CURVE('',#5,#6,$,.T.);#10=EDGE_CURVE('',#6,#7,$,.T.);#11=EDGE_CURVE('',#7,#8,$,.T.);#12=EDGE_CURVE('',#8,#5,$,.T.);
#13=ORIENTED_EDGE('',*,*,#9,.T.);#14=ORIENTED_EDGE('',*,*,#10,.T.);#15=ORIENTED_EDGE('',*,*,#11,.T.);#16=ORIENTED_EDGE('',*,*,#12,.T.);
#17=EDGE_LOOP('',(#13,#14,#15,#16));#18=FACE_OUTER_BOUND('',#17,.T.);
#19=AXIS2_PLACEMENT_3D('',#1,$,$);#20=CYLINDRICAL_SURFACE('',#19,1.);
#21=ADVANCED_FACE('cyl',(#18),#20,.T.);#22=OPEN_SHELL('open',(#21));#23=SHELL_BASED_SURFACE_MODEL('curved-model',(#22));
#24=COORDINATES_LIST('t',3,((0.,0.,0.),(2.,0.,0.),(0.,2.,0.)));
#25=TRIANGULATED_FACE('planar-sibling',#24,3,(),$,(),((1,2,3)));
#26=MANIFOLD_SURFACE_SHAPE_REPRESENTATION('rep',(#23,#25),#900);
${MM_CONTEXT}`;
  const curvedModel = new STEPLoader().parse(stepText(curvedBody), {
    tessellation: { repairOffSurfaceBoundaries: false }
  });
  assertModelContract(curvedModel, 'curved+planar');
  assert.equal(curvedModel.meshes.length, 2);
  const curvedWire = curvedModel.meshes.find(m => m.type === 'line');
  const planarMesh = curvedModel.meshes.find(m => m.faces.length > 0);
  assert.ok(curvedWire && planarMesh);
  assert.equal(curvedWire.faces.length, 0);
  assert.equal(curvedWire.lines.length, 1);
  assert.equal(curvedWire.vertices.length / 4, 4);
  assert.equal(planarMesh.faces.length, 1);
  assertNear(meshArea(planarMesh), 2, 1e-5, 'sibling triangle area');
  const curvedLimitation = curvedModel.metadata.limitations.find(l => l.type === 'UNSUPPORTED_SURFACE');
  assert.ok(curvedLimitation);
  assert.equal(curvedLimitation.entityId, 21);
  assert.equal(curvedLimitation.surfaceType, 'CYLINDRICAL_SURFACE');
  assert.ok(curvedModel.metadata.warnings.some(w => /CYLINDRICAL_SURFACE/.test(w)));
}

// CIRCLE/ELLIPSE edges remain sampled and triangulable (not classified as unresolved curves).
{
  const semiCircle = stepText(`#1=CARTESIAN_POINT('p0',(1.,0.,0.));#2=CARTESIAN_POINT('p1',(-1.,0.,0.));
#3=VERTEX_POINT('v0',#1);#4=VERTEX_POINT('v1',#2);
#5=CARTESIAN_POINT('c',(0.,0.,0.));#6=DIRECTION('z',(0.,0.,1.));#7=DIRECTION('x',(1.,0.,0.));#8=AXIS2_PLACEMENT_3D('ax',#5,#6,#7);
#9=CIRCLE('c',#8,1.);#10=EDGE_CURVE('arc',#3,#4,#9,.T.);
#11=LINE('l',#2,#7);#12=EDGE_CURVE('line',#4,#3,#11,.T.);
#13=ORIENTED_EDGE('',*,*,#10,.T.);#14=ORIENTED_EDGE('',*,*,#12,.T.);
#15=EDGE_LOOP('loop',(#13,#14));#16=FACE_OUTER_BOUND('',#15,.T.);
#17=AXIS2_PLACEMENT_3D('',#5,#6,#7);#18=PLANE('',#17);#19=ADVANCED_FACE('semi',(#16),#18,.T.);
#20=SHAPE_REPRESENTATION('rep',(#19),#900);
${MM_CONTEXT}`);
  const semiModel = new STEPLoader().parse(semiCircle);
  assertModelContract(semiModel, 'semicircle-edge');
  assert.equal(semiModel.meshes.length, 1);
  const semiMesh = semiModel.meshes[0];
  assert.equal(semiMesh.faces.length, 23);
  assert.equal(semiMesh.vertices.length / 4, 25);
  assertNear(meshArea(semiMesh), 1.5663142768, 1e-5, 'sampled semicircle area');
  assert.equal(semiModel.metadata.limitations.some(l => l.type === 'UNRESOLVED_CURVE_BOUNDARY'), false);
  assert.ok(semiModel.metadata.coordinateApproximationCount >= 1);
  assertNoNonFinite(semiMesh);
}

// POLYLINE edge boundaries keep intermediate vertices (real area 5, not the endpoint-chord area 4).
{
  const polylineBody = ({ reversed = false, sameSense = '.T.' } = {}) => `#1=CARTESIAN_POINT('p0',(0.,0.,0.));#2=CARTESIAN_POINT('p1',(1.,-1.,0.));#3=CARTESIAN_POINT('p2',(2.,0.,0.));
#4=CARTESIAN_POINT('p3',(2.,2.,0.));#5=CARTESIAN_POINT('p4',(0.,2.,0.));
#6=VERTEX_POINT('v0',#1);#7=VERTEX_POINT('v2',#3);#8=VERTEX_POINT('v3',#4);#9=VERTEX_POINT('v4',#5);
#10=POLYLINE('poly',(${reversed ? '#3,#2,#1' : '#1,#2,#3'}));#11=EDGE_CURVE('e0',#6,#7,#10,${sameSense});
#40=DIRECTION('',(0.,1.,0.));#41=DIRECTION('',(-1.,0.,0.));#42=DIRECTION('',(0.,-1.,0.));
#12=LINE('l1',#3,#40);#13=EDGE_CURVE('e1',#7,#8,#12,.T.);#14=LINE('l2',#4,#41);#15=EDGE_CURVE('e2',#8,#9,#14,.T.);#16=LINE('l3',#4,#42);#17=EDGE_CURVE('e3',#9,#6,#16,.T.);
#18=ORIENTED_EDGE('',*,*,#11,.T.);#19=ORIENTED_EDGE('',*,*,#13,.T.);#20=ORIENTED_EDGE('',*,*,#15,.T.);#21=ORIENTED_EDGE('',*,*,#17,.T.);
#22=EDGE_LOOP('loop',(#18,#19,#20,#21));#23=FACE_OUTER_BOUND('',#22,.T.);
#24=CARTESIAN_POINT('',(0.,0.,0.));#25=DIRECTION('',(0.,0.,1.));#26=DIRECTION('',(1.,0.,0.));#27=AXIS2_PLACEMENT_3D('',#24,#25,#26);#28=PLANE('',#27);
#29=ADVANCED_FACE('face',(#23),#28,.T.);#30=OPEN_SHELL('s',(#29));#31=SHELL_BASED_SURFACE_MODEL('m',(#30));#32=SHAPE_REPRESENTATION('rep',(#31),#900);
${MM_CONTEXT}`;
  for (const variant of [{}, { reversed: true, sameSense: '.F.' }]) {
    const model = new STEPLoader().parse(stepText(polylineBody(variant)));
    assertModelContract(model, 'polyline-brep');
    assert.equal(model.meshes.length, 1);
    const mesh = model.meshes[0];
    assert.equal(mesh.faces.length, 3);
    assert.equal(mesh.vertices.length / 4, 5);
    assertNear(meshArea(mesh), 5, 1e-6, 'polyline-brep area');
    const vertexKeys = positions(mesh).map(p => p.map(v => Math.round(v * 1e6) / 1e6).join(',')).sort();
    assert.deepEqual(vertexKeys, ['0,0,0', '0,2,0', '1,-1,0', '2,0,0', '2,2,0']);
    for (const n of faceNormals(mesh)) assertVecClose(n, [0, 0, 1], 1e-6, 'polyline normal');
    assert.equal(model.metadata.limitationCount, 0);
    assert.equal(model.metadata.coordinateApproximationCount, 0);
    assert.ok(!model.metadata.warnings.some(w => /未采样|曲线.*近似|样条/.test(w)), model.metadata.warnings.join(';'));
  }
}

// B-spline / Bezier / rational planar boundaries are sampled and filled as real triangulated faces.
{
  const variants = [
    { name: 'B_SPLINE_CURVE_WITH_KNOTS', entity: "#10=B_SPLINE_CURVE_WITH_KNOTS('curve',2,(#1,#5,#3),.UNSPECIFIED.,.F.,.F.,(3,3),(0.,1.),.UNSPECIFIED.);" },
    { name: 'BEZIER_CURVE', entity: "#10=BEZIER_CURVE('curve',2,(#1,#5,#3),.UNSPECIFIED.,.F.,.F.);" },
    { name: 'QUASI_UNIFORM_CURVE', entity: "#10=QUASI_UNIFORM_CURVE('curve',2,(#1,#5,#3),.UNSPECIFIED.,.F.,.F.);" },
    { name: 'UNIFORM_CURVE', entity: "#10=UNIFORM_CURVE('curve',2,(#1,#5,#3),.UNSPECIFIED.,.F.,.F.);" },
    { name: 'B_SPLINE_CURVE', entity: "#10=B_SPLINE_CURVE('curve',2,(#1,#5,#3),.UNSPECIFIED.,.F.,.F.);" },
    {
      name: 'RATIONAL_B_SPLINE_CURVE',
      entity: "#10=(BOUNDED_CURVE()B_SPLINE_CURVE(2,(#1,#5,#3),.UNSPECIFIED.,.F.,.F.)B_SPLINE_CURVE_WITH_KNOTS((3,3),(0.,1.),.UNSPECIFIED.)GEOMETRIC_REPRESENTATION_ITEM()RATIONAL_B_SPLINE_CURVE((1.,0.8,1.))REPRESENTATION_ITEM('')BEZIER_CURVE());"
    }
  ];
  for (const variant of variants) {
    const text = stepText(`#1=CARTESIAN_POINT('p0',(0.,0.,0.));#2=CARTESIAN_POINT('p1',(1.,0.,0.));#3=CARTESIAN_POINT('p2',(1.,1.,0.));
#4=CARTESIAN_POINT('p3',(0.,1.,0.));#5=CARTESIAN_POINT('ctrl',(0.5,0.4,0.));
#6=VERTEX_POINT('v0',#1);#7=VERTEX_POINT('v2',#3);#8=VERTEX_POINT('v3',#4);
${variant.entity}
#11=EDGE_CURVE('e0',#6,#7,#10,.T.);
#12=EDGE_CURVE('e1',#7,#8,$,.T.);#13=EDGE_CURVE('e2',#8,#6,$,.T.);
#14=ORIENTED_EDGE('',*,*,#11,.T.);#15=ORIENTED_EDGE('',*,*,#12,.T.);#16=ORIENTED_EDGE('',*,*,#13,.T.);
#17=EDGE_LOOP('loop',(#14,#15,#16));#18=FACE_OUTER_BOUND('',#17,.T.);
#19=AXIS2_PLACEMENT_3D('',#1,$,$);#20=PLANE('',#19);#21=ADVANCED_FACE('bsp',(#18),#20,.T.);
#22=COORDINATES_LIST('sib',3,((5.,0.,0.),(6.,0.,0.),(5.,1.,0.)));
#23=TRIANGULATED_FACE('sib',#22,3,(),$,(),((1,2,3)));
#24=SHAPE_REPRESENTATION('rep',(#21,#23),#900);
${MM_CONTEXT}`);
    const model = new STEPLoader().parse(text);
    assertModelContract(model, `sampled-${variant.name}`);
    assert.equal(model.meshes.length, 2);
    const filled = model.meshes.filter(m => m.faces.length > 0);
    assert.equal(filled.length, 2, `expected sampled face + sibling mesh for ${variant.name}`);
    assert.equal(model.meshes.some(m => m.type === 'line'), false, 'no wireframe fallback expected');
    const splineMesh = filled.find(m => m.faces.length > 1);
    const sibling = filled.find(m => m.faces.length === 1);
    assert.ok(splineMesh && sibling, `expected triangulated spline face for ${variant.name}`);
    assert.ok(splineMesh.faces.length > 2, `spline boundary face should be subdivided (${variant.name})`);
    assert.ok(meshArea(splineMesh) > 0.45 && meshArea(splineMesh) < 0.65, `sampled face area (${variant.name})`);
    assert.ok(splineMesh.vertices.length / 4 > 5, `curve should be sampled beyond endpoints (${variant.name})`);
    assertNear(meshArea(sibling), 0.5, 1e-6, `sibling area (${variant.name})`);
    assert.equal(model.metadata.limitations.some(l => l.type === 'UNRESOLVED_CURVE_BOUNDARY'), false);
    assert.equal(model.metadata.limitationCount, 0);
    assert.ok(model.metadata.coordinateApproximationCount >= 1);
  }
}

// ===========================================================================
// 5. MAPPED_ITEM transforms, nested assembly instances, product structure
// ===========================================================================
{
  // Static inch-unit mapped fixture: AXIS2 rotation+translation and CTO scale+translation.
  const fixtureModel = new STEPLoader().parse(readFixture('assembly-mapped.stp'));
  assertModelContract(fixtureModel, 'assembly-mapped');
  assert.equal(fixtureModel.name, 'MappedAssembly');
  assert.equal(fixtureModel.metadata.unit, 'inch');
  assert.equal(fixtureModel.metadata.unitScaleToMm, 25.4);
  assert.equal(fixtureModel.metadata.unitSymbol, 'INCH');
  assert.equal(fixtureModel.metadata.units.length, 1);
  assert.equal(fixtureModel.metadata.warningCount, 0);
  assert.equal(fixtureModel.meshes.length, 2);
  assert.deepEqual(facePositions(fixtureModel.meshes[0], 0), [[0, -4, 0], [-1, -4, 0], [0, -5, 0]]);
  assert.deepEqual(facePositions(fixtureModel.meshes[1], 0), [[2, 5, 0], [2, 7, 0], [0, 5, 0]]);
  assert.equal(fixtureModel.metadata.occurrences.length, 2);
  assert.deepEqual(fixtureModel.metadata.occurrences.map(o => o.name), ['rotate90', 'scale2']);
  assert.deepEqual(fixtureModel.metadata.occurrences.map(o => o.targetKind), [
    'AXIS2_PLACEMENT_3D', 'CARTESIAN_TRANSFORMATION_OPERATOR_3D'
  ]);
  // Coordinates are preserved in source inch units: the 1-unit edge stays 1, not 25.4.
  assert.equal(fixtureModel.meshes[0].vertices[0], 0);
  assert.equal(fixtureModel.meshes[0].vertices[1], -4);

  // Direct mapped instances: AXIS2 rotation/translation, CTO uniform scale, ITEM_DEFINED_TRANSFORMATION target.
  const mappedStep = stepText(`#1=COORDINATES_LIST('triangle',3,((1.,0.,0.),(1.,1.,0.),(0.,0.,0.)));
#2=TRIANGULATED_FACE('triangle',#1,3,(),$,(),((1,2,3)));
#3=AXIS2_PLACEMENT_3D('source',#4,$,$);#4=CARTESIAN_POINT('',(10.,0.,0.));
#5=TESSELLATED_SHAPE_REPRESENTATION('child',(#2,#3),#900);
#6=DIRECTION('',(0.,1.,0.));#7=DIRECTION('',(1.,0.,0.));#8=DIRECTION('',(0.,1.,0.));
#9=CARTESIAN_POINT('',(0.,5.,0.));#10=AXIS2_PLACEMENT_3D('tgt-rot',#9,$,#6);
#11=REPRESENTATION_MAP(#3,#5);#12=MAPPED_ITEM('mapped-rot',#11,#10);
#13=CARTESIAN_POINT('',(2.,3.,0.));#14=AXIS2_PLACEMENT_3D('tgt-trans',#13,$,$);
#15=REPRESENTATION_MAP(#3,#5);#16=MAPPED_ITEM('mapped-trans',#15,#14);
#17=CARTESIAN_TRANSFORMATION_OPERATOR_3D('cto','','',#7,#8,#9,2.,$);
#18=REPRESENTATION_MAP(#3,#5);#19=MAPPED_ITEM('mapped-scale',#18,#17);
#20=ITEM_DEFINED_TRANSFORMATION('idt','',#3,#10);
#21=REPRESENTATION_MAP(#3,#5);#22=MAPPED_ITEM('mapped-idt',#21,#20);
#23=TESSELLATED_SHAPE_REPRESENTATION('root',(#12,#16,#19,#22),#900);
${MM_CONTEXT}`, { fileName: 'mapped.stp' });
  const mapped = new STEPLoader().parse(mappedStep);
  assertModelContract(mapped, 'mapped-items');
  assert.equal(mapped.meshes.length, 4);
  assert.deepEqual(facePositions(mapped.meshes[0], 0), [[0, -4, 0], [-1, -4, 0], [0, -5, 0]]);
  assert.deepEqual(facePositions(mapped.meshes[1], 0), [[-7, 3, 0], [-7, 4, 0], [-8, 3, 0]]);
  assert.deepEqual(facePositions(mapped.meshes[2], 0), [[2, 5, 0], [2, 7, 0], [0, 5, 0]]);
  assert.deepEqual(facePositions(mapped.meshes[3], 0), [[0, -4, 0], [-1, -4, 0], [0, -5, 0]]);
  assert.equal(mapped.metadata.occurrences.length, 4);
  assert.deepEqual(mapped.metadata.occurrences.map(o => o.name), ['mapped-rot', 'mapped-trans', 'mapped-scale', 'mapped-idt']);
  assert.deepEqual(mapped.metadata.occurrences.map(o => o.targetKind), [
    'AXIS2_PLACEMENT_3D',
    'AXIS2_PLACEMENT_3D',
    'CARTESIAN_TRANSFORMATION_OPERATOR_3D',
    'ITEM_DEFINED_TRANSFORMATION'
  ]);
  // Instance isolation: each occurrence owns independent vertex/face arrays.
  assert.notEqual(mapped.meshes[0].vertices, mapped.meshes[1].vertices);
  assert.notEqual(mapped.meshes[0].faces, mapped.meshes[1].faces);
  const untouched = Array.from(mapped.meshes[3].vertices);
  const untouchedSecond = Array.from(mapped.meshes[1].vertices);
  mapped.meshes[0].vertices[0] += 100;
  assert.deepEqual(Array.from(mapped.meshes[3].vertices), untouched);
  assert.deepEqual(Array.from(mapped.meshes[1].vertices), untouchedSecond);
  assert.notEqual(mapped.meshes[0].vertices[0], untouched[0]);

  // Nested mapped items with uniform scale at both levels: inner scale 2 + (1,0,0),
  // outer scale 0.5 + 90deg Z rotation + (0,10,0).
  const nestedStep = stepText(`#1=COORDINATES_LIST('triangle',3,((1.,0.,0.),(1.,1.,0.),(0.,0.,0.)));
#2=TRIANGULATED_FACE('triangle',#1,3,(),$,(),((1,2,3)));
#3=AXIS2_PLACEMENT_3D('child-origin',#4,$,$);#4=CARTESIAN_POINT('',(0.,0.,0.));
#5=TESSELLATED_SHAPE_REPRESENTATION('child',(#2,#3),#900);
#6=DIRECTION('',(1.,0.,0.));#7=DIRECTION('',(0.,1.,0.));#8=DIRECTION('',(0.,1.,0.));#9=DIRECTION('',(-1.,0.,0.));
#10=CARTESIAN_TRANSFORMATION_OPERATOR_3D('inner-cto','','',#6,#7,#11,2.,$);
#11=CARTESIAN_POINT('',(1.,0.,0.));
#12=REPRESENTATION_MAP(#3,#5);#13=MAPPED_ITEM('inner-map',#12,#10);
#14=AXIS2_PLACEMENT_3D('mid-origin',#4,$,$);
#15=TESSELLATED_SHAPE_REPRESENTATION('mid',(#13,#14),#900);
#16=CARTESIAN_TRANSFORMATION_OPERATOR_3D('outer-cto','','',#8,#9,#17,.5,$);
#17=CARTESIAN_POINT('',(0.,10.,0.));
#18=REPRESENTATION_MAP(#14,#15);#19=MAPPED_ITEM('outer-map',#18,#16);
#20=TESSELLATED_SHAPE_REPRESENTATION('root',(#19),#900);
${MM_CONTEXT}`);
  const nested = new STEPLoader().parse(nestedStep);
  assertModelContract(nested, 'nested-mapped');
  assert.equal(nested.meshes.length, 1);
  const nestedPositions = facePositions(nested.meshes[0], 0);
  assertVecClose(nestedPositions[0], [0, 11.5, 0], 1e-5, 'nested p0');
  assertVecClose(nestedPositions[1], [-1, 11.5, 0], 1e-5, 'nested p1');
  assertVecClose(nestedPositions[2], [0, 10.5, 0], 1e-5, 'nested p2');
  assert.equal(nested.metadata.occurrences.length, 2);
  assert.deepEqual(nested.metadata.occurrences.map(o => o.name), ['outer-map', 'inner-map']);
  const innerWorld = nested.metadata.occurrences[1].worldTransform;
  assertVecClose([innerWorld[0], innerWorld[1], innerWorld[2]], [0, 1, 0], 1e-6, 'inner world row0');
  assertVecClose([innerWorld[4], innerWorld[5], innerWorld[6]], [-1, 0, 0], 1e-6, 'inner world row1');
  assertVecClose([innerWorld[8], innerWorld[9], innerWorld[10]], [0, 0, 1], 1e-6, 'inner world row2');
  assertVecClose([innerWorld[12], innerWorld[13], innerWorld[14]], [0, 10.5, 0], 1e-6, 'inner world translation');

  // AXIS2_PLACEMENT_3D axis normalization + ref_direction orthogonalization.
  const normStep = stepText(`#1=COORDINATES_LIST('basis',3,((1.,0.,0.),(0.,1.,0.),(0.,0.,1.)));
#2=TRIANGULATED_FACE('basis',#1,3,(),$,(),((1,2,3)));
#3=AXIS2_PLACEMENT_3D('src',#4,$,$);#4=CARTESIAN_POINT('',(0.,0.,0.));
#5=TESSELLATED_SHAPE_REPRESENTATION('child',(#2,#3),#900);
#6=DIRECTION('',(0.,0.,2.));#7=DIRECTION('',(1.,1.,0.));
#8=AXIS2_PLACEMENT_3D('normalized-target',#4,#6,#7);
#9=REPRESENTATION_MAP(#3,#5);#10=MAPPED_ITEM('norm',#9,#8);
#11=DIRECTION('',(1.,0.,0.));
#12=AXIS2_PLACEMENT_3D('fallback-ref',#4,#11,$);
#13=REPRESENTATION_MAP(#3,#5);#14=MAPPED_ITEM('fallback',#13,#12);
#15=TESSELLATED_SHAPE_REPRESENTATION('root',(#10,#14),#900);
${MM_CONTEXT}`);
  const normModel = new STEPLoader().parse(normStep);
  assert.equal(normModel.meshes.length, 2);
  const invSqrt2 = Math.SQRT1_2;
  assertVecClose(facePositions(normModel.meshes[0], 0)[0], [invSqrt2, invSqrt2, 0], 1e-6, 'norm row0');
  assertVecClose(facePositions(normModel.meshes[0], 0)[1], [-invSqrt2, invSqrt2, 0], 1e-6, 'norm row1');
  assertVecClose(facePositions(normModel.meshes[0], 0)[2], [0, 0, 1], 1e-6, 'norm row2');
  // Omitted ref_direction with axis = +X uses +Y fallback per first_proj_axis.
  assert.deepEqual(facePositions(normModel.meshes[1], 0), [[0, 1, 0], [0, 0, 1], [1, 0, 0]]);
  for (const face of normModel.meshes[0].faces) {
    for (const ni of face.normalIndices) {
      const len = Math.hypot(
        normModel.meshes[0].normals[ni * 3],
        normModel.meshes[0].normals[ni * 3 + 1],
        normModel.meshes[0].normals[ni * 3 + 2]
      );
      assert.ok(Math.abs(len - 1) < 1e-5);
    }
  }

  // Degenerate placement directions are explicit errors carrying the placement entity id.
  const degStep = (axisVec, refVec) => stepText(`#1=COORDINATES_LIST('t',3,((1.,0.,0.),(1.,1.,0.),(0.,0.,0.)));
#2=TRIANGULATED_FACE('t',#1,3,(),$,(),((1,2,3)));
#3=AXIS2_PLACEMENT_3D('src',#4,$,$);#4=CARTESIAN_POINT('',(0.,0.,0.));
#5=TESSELLATED_SHAPE_REPRESENTATION('child',(#2,#3),#900);
#6=DIRECTION('',${pt(axisVec)});#7=DIRECTION('',${pt(refVec)});
#8=AXIS2_PLACEMENT_3D('bad-target',#4,#6,#7);
#9=REPRESENTATION_MAP(#3,#5);#10=MAPPED_ITEM('bad',#9,#8);
#11=TESSELLATED_SHAPE_REPRESENTATION('root',(#10),#900);
${MM_CONTEXT}`);
  assert.throws(() => new STEPLoader().parse(degStep([0, 0, 0], [1, 0, 0])),
    err => err instanceof StepError && err.entityId === 8 && /零向量|退化/.test(err.message));
  assert.throws(() => new STEPLoader().parse(degStep([1, 0, 0], [1, 0, 0])),
    err => err instanceof StepError && err.entityId === 8 && /平行|退化/.test(err.message));

  // A generic REPRESENTATION referenced through REPRESENTATION_MAP is traversed as mapped geometry.
  const genericMapped = new STEPLoader().parse(stepText(`#1=COORDINATES_LIST('t',3,((0.,0.,0.),(1.,0.,0.),(0.,1.,0.)));
#2=TRIANGULATED_FACE('t',#1,3,(),$,(),((1,2,3)));
#3=REPRESENTATION('generic-child',(#2),#900);
#4=CARTESIAN_POINT('',(2.,0.,0.));#5=AXIS2_PLACEMENT_3D('target',#4,$,$);
#6=REPRESENTATION_MAP($,#3);#7=MAPPED_ITEM('generic-map',#6,#5);
#8=SHAPE_REPRESENTATION('root',(#7),#900);
${MM_CONTEXT}`));
  assert.equal(genericMapped.meshes.length, 1);
  assert.deepEqual(facePositions(genericMapped.meshes[0], 0), [[2, 0, 0], [3, 0, 0], [2, 1, 0]]);

  // Product assembly: SDR + NAUO + CDSR + REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION + IDT.
  function assemblyStep(reverseRelationship = false) {
    const rep1 = reverseRelationship ? '#35' : '#15';
    const rep2 = reverseRelationship ? '#15' : '#35';
    const item1 = reverseRelationship ? '#36' : '#3';
    const item2 = reverseRelationship ? '#3' : '#36';
    return stepText(`#1=COORDINATES_LIST('tri',3,((0.,0.,0.),(1.,0.,0.),(0.,1.,0.)));
#2=TRIANGULATED_FACE('tri',#1,3,(),$,(),((1,2,3)));
#3=AXIS2_PLACEMENT_3D('childAxis',#4,$,$);#4=CARTESIAN_POINT('',(1.,2.,3.));
#10=PRODUCT('childId','ChildPart','',());#11=PRODUCT_DEFINITION_FORMATION('1','',#10);
#12=PRODUCT_DEFINITION('child','',#11,#20);#13=PRODUCT_DEFINITION_SHAPE('','',#12);
#14=SHAPE_DEFINITION_REPRESENTATION(#13,#15);
#15=TESSELLATED_SHAPE_REPRESENTATION('childRep',(#2,#3),#16);#16=GEOMETRIC_REPRESENTATION_CONTEXT(3);
#20=PRODUCT_DEFINITION_CONTEXT('part definition',#16,'design');
#30=PRODUCT('parentId','ParentPart','',());#31=PRODUCT_DEFINITION_FORMATION('1','',#30);
#32=PRODUCT_DEFINITION('parent','',#31,#20);#33=PRODUCT_DEFINITION_SHAPE('','',#32);
#34=SHAPE_DEFINITION_REPRESENTATION(#33,#35);
#36=AXIS2_PLACEMENT_3D('parentAxis',#37,$,$);#37=CARTESIAN_POINT('',(10.,20.,30.));
#35=TESSELLATED_SHAPE_REPRESENTATION('parentRep',(#36),#16);
#40=NEXT_ASSEMBLY_USAGE_OCCURRENCE('occ1','First Child','',#32,#12,$);
#41=PRODUCT_DEFINITION_SHAPE('','',#40);
#42=ITEM_DEFINED_TRANSFORMATION('','',${item1},${item2});
#43=(REPRESENTATION_RELATIONSHIP('','',${rep1},${rep2})REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION(#42)SHAPE_REPRESENTATION_RELATIONSHIP());
#44=CONTEXT_DEPENDENT_SHAPE_REPRESENTATION(#43,#41);
${MM_CONTEXT}`, { fileName: 'assembly.stp' });
  }
  for (const reverse of [false, true]) {
    const assembly = new STEPLoader().parse(assemblyStep(reverse));
    assertModelContract(assembly, `assembly-${reverse}`);
    assert.equal(assembly.name, 'ParentPart');
    assert.equal(assembly.meshes.length, 1);
    assert.deepEqual(facePositions(assembly.meshes[0], 0), [[9, 18, 27], [10, 18, 27], [9, 19, 27]]);
    assert.equal(assembly.metadata.occurrences.length, 1);
    assert.equal(assembly.metadata.occurrences[0].kind, 'assembly-usage');
    assert.equal(assembly.metadata.occurrences[0].name, 'First Child');
    assertVecClose(assembly.metadata.occurrences[0].worldTransform.slice(12, 16), [9, 18, 27, 1], 1e-6, 'assembly translation');
    assert.equal(assembly.metadata.assemblies.length, 1);
    assert.equal(assembly.metadata.assemblies[0].directionReversed, reverse);
    const childRepSummary = assembly.metadata.representations.find(r => r.id === 15);
    const parentRepSummary = assembly.metadata.representations.find(r => r.id === 35);
    assert.equal(childRepSummary.root, false);
    assert.equal(parentRepSummary.root, true);
    assert.equal(childRepSummary.meshNames.length, 1);
  }

  // A CARTESIAN_TRANSFORMATION_OPERATOR_3D used as the relationship transformation_operator maps
  // child-space coordinates directly into the parent representation.
  const ctoAssemblyText = assemblyStep(false).replace(
    "#42=ITEM_DEFINED_TRANSFORMATION('','',#3,#36);",
    "#38=CARTESIAN_POINT('',(9.,18.,27.));\n#42=CARTESIAN_TRANSFORMATION_OPERATOR_3D('cto','','',$,$,#38,1.,$);"
  );
  const ctoAssembly = new STEPLoader().parse(ctoAssemblyText);
  assert.equal(ctoAssembly.meshes.length, 1);
  assert.deepEqual(facePositions(ctoAssembly.meshes[0], 0), [[9, 18, 27], [10, 18, 27], [9, 19, 27]]);
  assert.equal(ctoAssembly.metadata.assemblies[0].directionReversed, false);

  // MAPPED_ITEM self-referencing representation cycle must error instead of recursing forever.
  const cycleStep = stepText(`#1=COORDINATES_LIST('t',3,((0.,0.,0.),(1.,0.,0.),(0.,1.,0.)));
#2=TRIANGULATED_FACE('t',#1,3,(),$,(),((1,2,3)));
#3=AXIS2_PLACEMENT_3D('origin',#4,$,$);#4=CARTESIAN_POINT('',(0.,0.,0.));
#5=REPRESENTATION_MAP(#3,#6);#7=MAPPED_ITEM('cycle',#5,#3);
#6=TESSELLATED_SHAPE_REPRESENTATION('cycleRep',(#2,#7),#900);
${MM_CONTEXT}`);
  assert.throws(() => new STEPLoader().parse(cycleStep), err => err instanceof StepError && /循环/.test(err.message));

  // Negative-determinant CARTESIAN_TRANSFORMATION_OPERATOR_3D mirror: vertices reflect,
  // face winding flips once (shared helper), and explicit normals stay aligned with geometry.
  const mirrorBody = `#1=COORDINATES_LIST('t',3,((0.,0.,0.),(1.,0.,0.),(0.,1.,0.)));
#2=TRIANGULATED_FACE('t',#1,3,(),$,(),((1,2,3)));
#3=CARTESIAN_POINT('src',(0.,0.,0.));#21=AXIS2_PLACEMENT_3D('srcax',#3,$,$);
#4=CARTESIAN_POINT('origin',(0.,0.,0.));#5=DIRECTION('',(1.,0.,0.));#6=DIRECTION('',(0.,-1.,0.));#7=DIRECTION('',(0.,0.,1.));
#8=CARTESIAN_TRANSFORMATION_OPERATOR_3D('mirror','',#5,#6,#4,1.,#7);
#13=TESSELLATED_SHAPE_REPRESENTATION('child',(#2,#21),#900);#12=REPRESENTATION_MAP(#21,#13);
#10=MAPPED_ITEM('mirror',#12,#8);#11=TESSELLATED_SHAPE_REPRESENTATION('root',(#10),#900);
#900=GEOMETRIC_REPRESENTATION_CONTEXT(3);`;
  const mirrorModel = new STEPLoader().parse(stepText(mirrorBody));
  assertModelContract(mirrorModel, 'mirror-cto');
  assert.equal(mirrorModel.meshes.length, 1);
  const mirrorMesh = mirrorModel.meshes[0];
  assert.equal(mirrorMesh.faces.length, 1);
  assert.deepEqual(positions(mirrorMesh), [[0, 0, 0], [1, 0, 0], [0, -1, 0]]);
  assert.deepEqual(facePositions(mirrorMesh, 0), [[0, 0, 0], [0, -1, 0], [1, 0, 0]]);
  const mirrorGeoNormal = faceNormals(mirrorMesh)[0];
  assertVecClose(mirrorGeoNormal, [0, 0, 1], 1e-6, 'mirrored geometric normal');
  const mirrorFace = mirrorMesh.faces[0];
  assert.deepEqual(Array.from(mirrorFace.normalIndices), [0, 0, 0]);
  assertVecClose(
    [mirrorMesh.normals[0], mirrorMesh.normals[1], mirrorMesh.normals[2]],
    [0, 0, 1],
    1e-6,
    'mirrored explicit normal'
  );
  for (const ni of mirrorFace.normalIndices) {
    const explicit = [mirrorMesh.normals[ni * 3], mirrorMesh.normals[ni * 3 + 1], mirrorMesh.normals[ni * 3 + 2]];
    const dot = explicit[0] * mirrorGeoNormal[0] + explicit[1] * mirrorGeoNormal[1] + explicit[2] * mirrorGeoNormal[2];
    assert.ok(dot > 0.999999, `mirrored explicit normal must agree with geometric winding: dot=${dot}`);
  }
  assert.equal(mirrorModel.metadata.occurrences.length, 1);
  assert.equal(mirrorModel.metadata.occurrences[0].targetKind, 'CARTESIAN_TRANSFORMATION_OPERATOR_3D');
  assert.deepEqual(Array.from(mirrorModel.metadata.occurrences[0].worldTransform), [1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
}

// ===========================================================================
// 6. Units, materials, clamping, style fallback
// ===========================================================================
{
  const loader = new STEPLoader();
  const unitCases = [
    { name: 'mm', unitBlock: MM_UNIT, unit: 'millimetre', scale: 1, symbol: 'mm', known: true },
    { name: 'm', unitBlock: SI_METRE_UNIT, unit: 'metre', scale: 1000, symbol: 'm', known: true },
    { name: 'cm', unitBlock: CENTI_UNIT, unit: 'centimetre', scale: 10, symbol: 'cm', known: true },
    { name: 'inch', unitBlock: INCH_UNIT, unit: 'inch', scale: 25.4, symbol: 'INCH', known: true }
  ];
  for (const uc of unitCases) {
    const model = loader.parse(simpleTriStep({ unitBlock: uc.unitBlock }));
    assertModelContract(model, `unit-${uc.name}`);
    assert.equal(model.metadata.unit, uc.unit, `unit ${uc.name}`);
    assert.equal(model.metadata.unitScaleToMm, uc.scale, `scale ${uc.name}`);
    assert.equal(model.metadata.unitSymbol, uc.symbol, `symbol ${uc.name}`);
    assert.equal(model.metadata.unitKnown, true);
    assert.equal(model.metadata.units.length, 1);
    assert.equal(model.metadata.units[0].unitScaleToMm, uc.scale);
    assert.equal(model.metadata.warningCount, 0);
    // No implicit scaling: the triangle remains 0..1 even for metre/inch inputs.
    assert.deepEqual(computeBounds(model), { min: [0, 0, 0], max: [1, 1, 0] });
    assert.deepEqual(facePositions(model.meshes[0], 0), [[0, 0, 0], [1, 0, 0], [0, 1, 0]]);
  }

  // Missing unit declaration: metadata is explicit, unitScaleToMm falls back to 1 and coordinates stay untouched.
  const noUnit = loader.parse(simpleTriStep({ unitBlock: '' }));
  assert.equal(noUnit.metadata.unit, null);
  assert.equal(noUnit.metadata.unitSourceName, null);
  assert.equal(noUnit.metadata.unitScaleToMm, 1);
  assert.equal(noUnit.metadata.unitKnown, false);
  assert.equal(noUnit.metadata.units.length, 0);
  assert.ok(noUnit.metadata.warnings.some(w => /长度单位|unit/.test(w)));
  assert.deepEqual(computeBounds(noUnit), { min: [0, 0, 0], max: [1, 1, 0] });

  // Mixed length-unit contexts: both units are recorded, warning emitted, no implicit conversion.
  const mixedUnits = stepText(`#1=COORDINATES_LIST('mm',3,((0.,0.,0.),(1.,0.,0.),(0.,1.,0.)));
#2=TRIANGULATED_FACE('mm-face',#1,3,(),$,(),((1,2,3)));
#3=COORDINATES_LIST('inch',3,((0.,0.,0.),(100.,0.,0.),(0.,100.,0.)));
#4=TRIANGULATED_FACE('inch-face',#3,3,(),$,(),((1,2,3)));
#10=TESSELLATED_SHAPE_REPRESENTATION('mmRep',(#2),#20);
#20=(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNIT_ASSIGNED_CONTEXT((#21))REPRESENTATION_CONTEXT('','3D'));
#21=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));
#11=TESSELLATED_SHAPE_REPRESENTATION('inchRep',(#4),#30);
#30=(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNIT_ASSIGNED_CONTEXT((#31))REPRESENTATION_CONTEXT('','3D'));
#31=(LENGTH_UNIT()NAMED_UNIT(*)CONVERSION_BASED_UNIT('INCH',#32));
#32=LENGTH_MEASURE_WITH_UNIT(LENGTH_MEASURE(25.4),#33);
#33=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));`);
  const mixed = loader.parse(mixedUnits);
  assert.equal(mixed.meshes.length, 2);
  assert.equal(mixed.metadata.unit, 'millimetre');
  assert.equal(mixed.metadata.unitScaleToMm, 1);
  assert.deepEqual(mixed.metadata.units.map(u => [u.unit, u.unitScaleToMm]), [['millimetre', 1], ['inch', 25.4]]);
  assert.ok(mixed.metadata.warnings.some(w => /不同长度单位/.test(w)));
  assert.deepEqual(computeBounds(mixed), { min: [0, 0, 0], max: [100, 100, 0] });

  // Full SURFACE_STYLE chain with out-of-range source colour: output diffuse is clamped, raw values retained in metadata.
  const fullStyleExtra = `#200=COLOUR_RGB('clamped red',1.5,-0.2,0.5);
#201=FILL_AREA_STYLE_COLOUR('',#200);
#202=FILL_AREA_STYLE('fill',(#201));
#203=SURFACE_STYLE_FILL_AREA(#202);
#204=SURFACE_SIDE_STYLE('side',(#203));
#205=SURFACE_STYLE_USAGE(.BOTH.,#204);
#206=PRESENTATION_STYLE_ASSIGNMENT((#205));
#207=STYLED_ITEM('clamped red style',(#206),#2);`;
  const styled = loader.parse(simpleTriStep({ extra: fullStyleExtra }));
  assertModelContract(styled, 'styled-full');
  assert.equal(styled.metadata.styles.length, 1);
  const styleRecord = styled.metadata.styles[0];
  assert.equal(styleRecord.styledItemId, 207);
  assert.equal(styleRecord.targetId, 2);
  assert.equal(styleRecord.targetType, 'TRIANGULATED_FACE');
  assert.equal(styleRecord.applied, true);
  assert.equal(styleRecord.fallback, false);
  assert.equal(styleRecord.clamped, true);
  assert.equal(styleRecord.colorName, 'clamped red');
  assert.deepEqual(styleRecord.sourceColor, [1.5, -0.2, 0.5]);
  assert.deepEqual(styleRecord.color, [1, 0, 0.5]);
  assert.equal(styleRecord.material, 'STEP_MATERIAL_1');
  const redMat = styled.materials[styleRecord.material];
  assert.ok(redMat);
  assert.equal(redMat.name, 'STEP_MATERIAL_1');
  assertVecClose([redMat.diffuse.x, redMat.diffuse.y, redMat.diffuse.z], [1, 0, 0.5], 1e-6);
  assert.equal(styled.meshes[0].faces[0].material, 'STEP_MATERIAL_1');
  assert.equal(styled.metadata.styleFallbackApplied, false);

  // Direct fill-area chain (ST-Developer style) produces a second, distinct material.
  const directStyleExtra = `#210=COLOUR_RGB('direct blue',0.2,0.4,0.6);
#211=FILL_AREA_STYLE_COLOUR('',#210);
#212=FILL_AREA_STYLE('face colour',(#211));
#213=PRESENTATION_STYLE_ASSIGNMENT((#212));
#214=STYLED_ITEM('direct style',(#213),#2);`;
  const directStyled = loader.parse(simpleTriStep({ extra: directStyleExtra }));
  assert.equal(directStyled.metadata.styles[0].colorName, 'direct blue');
  assert.deepEqual(directStyled.metadata.styles[0].color, [0.2, 0.4, 0.6]);
  assert.equal(directStyled.metadata.styles[0].clamped, false);
  const blueMat = directStyled.materials[directStyled.metadata.styles[0].material];
  assertVecClose([blueMat.diffuse.x, blueMat.diffuse.y, blueMat.diffuse.z], [0.2, 0.4, 0.6], 1e-6);

  // Style targets one specific face in a multi-item representation; other faces stay uncoloured.
  const selectiveBody = `#1=COORDINATES_LIST('a',3,((0.,0.,0.),(1.,0.,0.),(0.,1.,0.)));
#2=TRIANGULATED_FACE('first',#1,3,(),$,(),((1,2,3)));
#3=COORDINATES_LIST('b',3,((5.,0.,0.),(6.,0.,0.),(5.,1.,0.)));
#4=TRIANGULATED_FACE('second',#3,3,(),$,(),((1,2,3)));
#203=COLOUR_RGB('only second',0.1,0.2,0.3);#204=FILL_AREA_STYLE_COLOUR('',#203);
#205=FILL_AREA_STYLE('',(#204));#206=PRESENTATION_STYLE_ASSIGNMENT((#205));
#207=STYLED_ITEM('second only',(#206),#4);
#700=TESSELLATED_SHAPE_REPRESENTATION('rep',(#2,#4),#900);
${MM_CONTEXT}`;
  const selective = loader.parse(stepText(selectiveBody));
  assert.equal(selective.meshes.length, 2);
  assert.equal(selective.meshes[0].faces[0].material, undefined);
  const selectiveMat = selective.metadata.styles[0].material;
  assert.equal(selective.meshes[1].faces[0].material, selectiveMat);
  assert.equal(selective.metadata.styles[0].targetId, 4);

  // Style cannot attach to geometry (existing non-geometric target): first style is applied as default fallback.
  const fallbackExtra = `#7=AXIS2_PLACEMENT_3D('not-geometry',#1,$,$);
#220=COLOUR_RGB('fallback green',0.1,0.8,0.2);
#221=FILL_AREA_STYLE_COLOUR('',#220);
#222=FILL_AREA_STYLE('',(#221));
#223=PRESENTATION_STYLE_ASSIGNMENT((#222));
#224=STYLED_ITEM('floating style',(#223),#7);`;
  const fallback = loader.parse(simpleTriStep({ extra: fallbackExtra }));
  assert.equal(fallback.metadata.styles.length, 1);
  const fallbackRecord = fallback.metadata.styles[0];
  assert.equal(fallbackRecord.applied, true);
  assert.equal(fallbackRecord.fallback, true);
  assert.equal(fallbackRecord.fallbackReason, 'styled-item-target-not-rendered');
  assert.equal(fallback.metadata.styleFallbackApplied, true);
  assert.equal(fallback.meshes[0].faces[0].material, fallbackRecord.material);
  const greenMat = fallback.materials[fallbackRecord.material];
  assertVecClose([greenMat.diffuse.x, greenMat.diffuse.y, greenMat.diffuse.z], [0.1, 0.8, 0.2], 1e-6);
  assert.ok(fallback.metadata.warnings.some(w => /回退/.test(w)));

  // A STYLED_ITEM pointing at a nonexistent target entity is a contextual error.
  const missingTargetExtra = `#230=COLOUR_RGB('x',1.,1.,1.);
#231=PRESENTATION_STYLE_ASSIGNMENT((#230));
#232=STYLED_ITEM('bad target',(#231),#9999);`;
  assert.throws(() => loader.parse(simpleTriStep({ extra: missingTargetExtra })),
    err => err instanceof StepError && err.entityId === 232 && /不存在的目标实体 #9999/.test(err.message));
}

// ===========================================================================
// 7. Input forms, load(), abort, larger mesh sanity
// ===========================================================================
{
  const loader = new STEPLoader();
  const cubeText = readFixture('ap242-cube.stp');
  const cubeBytes = new TextEncoder().encode(cubeText);

  // Binary input forms: ArrayBuffer, Uint8Array, padded subarray, DataView.
  const fromArrayBuffer = loader.parse(cubeBytes.buffer);
  assert.equal(fromArrayBuffer.name, 'TessCube');
  assertNear(computeSignedVolume(fromArrayBuffer), 1, 1e-5, 'ArrayBuffer volume');
  const fromUint8 = loader.parse(cubeBytes);
  assertNear(computeSignedVolume(fromUint8), 1, 1e-5, 'Uint8Array volume');
  const padded = new Uint8Array(cubeBytes.length + 13);
  padded.fill(0x41);
  padded.set(cubeBytes, 7);
  const fromSubarray = loader.parse(padded.subarray(7, 7 + cubeBytes.length));
  assert.equal(fromSubarray.name, 'TessCube');
  assertNear(computeSignedVolume(fromSubarray), 1, 1e-5, 'subarray volume');
  const fromDataView = loader.parse(new DataView(cubeBytes.buffer, cubeBytes.byteOffset, cubeBytes.byteLength));
  assert.equal(fromDataView.name, 'TessCube');

  // UTF-16LE BOM decoding (fixture is ASCII, so code units map directly).
  const utf16 = new Uint8Array(2 + cubeText.length * 2);
  utf16[0] = 0xff;
  utf16[1] = 0xfe;
  for (let i = 0; i < cubeText.length; i++) {
    utf16[2 + i * 2] = cubeText.charCodeAt(i) & 0xff;
    utf16[3 + i * 2] = cubeText.charCodeAt(i) >> 8;
  }
  const fromUtf16 = loader.parse(utf16);
  assert.equal(fromUtf16.name, 'TessCube');
  assertNear(computeSignedVolume(fromUtf16), 1, 1e-5, 'UTF-16LE volume');

  // load(): custom fetch receives resolved URL, signal option, and honours name override.
  const calls = [];
  const fetchMock = async (input, init) => {
    calls.push({ input, init });
    const bytes = new TextEncoder().encode(cubeText);
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      async arrayBuffer() {
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      }
    };
  };
  const requestController = new AbortController();
  const fetched = await loader.load('cube.step', {
    baseUrl: 'https://example.test/models/',
    fetch: fetchMock,
    signal: requestController.signal,
    name: 'FetchedCube'
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input, 'https://example.test/models/cube.step');
  assert.equal(calls[0].init.signal, requestController.signal);
  assert.equal(fetched.name, 'FetchedCube');
  assert.equal(fetched.format, 'step');
  assert.equal(fetched.metadata.unit, 'millimetre');
  assertNear(computeSignedVolume(fetched), 1, 1e-5, 'loaded cube volume');
  assert.equal(fetched.metadata.sourceUrl, 'https://example.test/models/cube.step');

  // load(): resourceLoader fallback, context format and abort signal propagation.
  const seen = [];
  const viaLoader = await loader.load('memory://cube.step', {
    name: 'MemoryCube',
    resourceLoader: async (uri, context) => {
      seen.push({ uri, context });
      return cubeText;
    }
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].uri, 'memory://cube.step');
  assert.equal(seen[0].context.format, 'step');
  assert.equal(viaLoader.name, 'MemoryCube');
  assertNear(computeSignedVolume(viaLoader), 1, 1e-5, 'resourceLoader cube volume');

  const viaMemory = await loader.load('virtual.step', {
    resources: { 'virtual.step': cubeText },
    name: 'MemoryMapCube'
  });
  assert.equal(viaMemory.name, 'MemoryMapCube');
  assertNear(computeSignedVolume(viaMemory), 1, 1e-5, 'resources cube volume');

  const dataUri = 'data:text/plain;base64,' + Buffer.from(cubeText, 'utf8').toString('base64');
  const viaDataUri = await loader.load(dataUri);
  assert.equal(viaDataUri.name, 'TessCube');
  assertNear(computeSignedVolume(viaDataUri), 1, 1e-5, 'data URI cube volume');

  const controller = new AbortController();
  controller.abort();
  let abortedFetchCalled = false;
  await assert.rejects(
    () => loader.load('never.step', {
      signal: controller.signal,
      fetch: async () => {
        abortedFetchCalled = true;
        throw new Error('should not be called');
      }
    }),
    err => err && (err.name === 'AbortError' || /取消|abort/i.test(String(err.message)))
  );
  assert.equal(abortedFetchCalled, false);

  // A moderately large triangle list verifies non-recursive data processing and valid indices/counts.
  const grid = 32;
  const side = grid + 1;
  const coords = [];
  for (let y = 0; y <= grid; y++) for (let x = 0; x <= grid; x++) coords.push([x, y, 0]);
  const tris = [];
  for (let y = 0; y < grid; y++) {
    for (let x = 0; x < grid; x++) {
      const a = y * side + x + 1;
      const b = a + 1;
      const c = a + side;
      const d = c + 1;
      tris.push([a, c, b], [b, c, d]);
    }
  }
  const bigStep = stepText(`#1=COORDINATES_LIST('grid',${coords.length},(${coords.map(pt).join(',')}));
#2=TRIANGULATED_FACE('grid-face',#1,${coords.length},(),$,(),(${tris.map(t => `(${t.join(',')})`).join(',')}));
#700=TESSELLATED_SHAPE_REPRESENTATION('rep',(#2),#900);
${MM_CONTEXT}`, { fileName: 'grid.stp' });
  const started = Date.now();
  const bigModel = loader.parse(bigStep);
  const elapsed = Date.now() - started;
  assertModelContract(bigModel, 'grid');
  assert.equal(bigModel.meshes[0].faces.length, grid * grid * 2);
  assert.equal(bigModel.meshes[0].vertices.length / 4, side * side);
  assert.equal(countTriangles(bigModel), grid * grid * 2);
  assert.deepEqual(computeBounds(bigModel), { min: [0, 0, 0], max: [grid, grid, 0] });
  assert.ok(elapsed < 10_000, `grid parse took unexpectedly long: ${elapsed}ms`);
  assertNoNonFinite(bigModel.meshes[0], 'grid');

  // A geometry item shared directly by two top-level shape representations (as in AP242
  // validation/property representations) is emitted once at the same world transform/style.
  const sharedRoots = loader.parse(stepText(`#1=COORDINATES_LIST('t',3,((0.,0.,0.),(1.,0.,0.),(0.,1.,0.)));
#2=TRIANGULATED_FACE('shared',#1,3,(),$,(),((1,2,3)));
#3=TESSELLATED_SHAPE_REPRESENTATION('primary-shape',(#2),#900);
#4=SHAPE_REPRESENTATION('property-shape',(#2),#900);
${MM_CONTEXT}`));
  assert.equal(sharedRoots.meshes.length, 1);
  assert.equal(sharedRoots.metadata.deduplicatedGeometryCount, 1);
  assert.equal(sharedRoots.metadata.representations.filter(r => r.root).length, 2);
  assert.equal(sharedRoots.metadata.representations.reduce((sum, r) => sum + r.meshNames.length, 0), 1);

  // Generic REPRESENTATION is now traversed as a top-level representation too, so its
  // geometry is emitted under the representation instead of falling back to standalone roots.
  const genericOnly = loader.parse(stepText(`#1=COORDINATES_LIST('t',3,((0.,0.,0.),(1.,0.,0.),(0.,1.,0.)));
#2=TRIANGULATED_FACE('standalone',#1,3,(),$,(),((1,2,3)));
#3=REPRESENTATION('metadata-holder',(#2),#900);
${MM_CONTEXT}`));
  assert.equal(genericOnly.meshes.length, 1);
  assert.equal(genericOnly.meshes[0].faces.length, 1);
  assert.equal(genericOnly.metadata.representations.length, 1);
  assert.equal(genericOnly.metadata.representations[0].type, 'REPRESENTATION');
  assert.equal(genericOnly.metadata.representations[0].root, true);
  assert.equal(genericOnly.metadata.representations[0].meshNames.length, 1);
  assert.equal(genericOnly.metadata.counts.shapeRepresentations, 1);
  assert.equal(genericOnly.metadata.standaloneGeometry.length, 0);
}


// ===========================================================================
// 8. Curved NURBS/analytic B-rep surfaces, pcurves, edition 3, styles & annotations
// ===========================================================================
{
  const loader = new STEPLoader();

  function cornerData(mesh, face) {
    const verts = Array.from(face.vertexIndices, i => [mesh.vertices[i * 4], mesh.vertices[i * 4 + 1], mesh.vertices[i * 4 + 2]]);
    const normals = Array.from(face.normalIndices, i => [mesh.normals[i * 3], mesh.normals[i * 3 + 1], mesh.normals[i * 3 + 2]]);
    const uvs = face.textureIndices.length > 0
      ? Array.from(face.textureIndices, i => [mesh.textureCoordinates[i * 2], mesh.textureCoordinates[i * 2 + 1]])
      : null;
    return { verts, normals, uvs };
  }
  function normalized(v) {
    const len = Math.hypot(v[0], v[1], v[2]);
    return len > 0 ? [v[0] / len, v[1] / len, v[2] / len] : [0, 0, 0];
  }
  function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
  function geometryTriangleNormal(v) {
    const e1 = [v[1][0] - v[0][0], v[1][1] - v[0][1], v[1][2] - v[0][2]];
    const e2 = [v[2][0] - v[0][0], v[2][1] - v[0][1], v[2][2] - v[0][2]];
    return normalized([e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]]);
  }
  function uvBounds(mesh) {
    let minU = Infinity, minV = Infinity, maxU = -Infinity, maxV = -Infinity;
    for (const face of mesh.faces) {
      for (const ti of face.textureIndices) {
        const u = mesh.textureCoordinates[ti * 2], v = mesh.textureCoordinates[ti * 2 + 1];
        minU = Math.min(minU, u); maxU = Math.max(maxU, u);
        minV = Math.min(minV, v); maxV = Math.max(maxV, v);
      }
    }
    return { minU, maxU, minV, maxV };
  }
  function assertCurvedMeshContract(mesh, label) {
    assertNoNonFinite(mesh, label);
    assert.ok(mesh.textureCoordinates, `${label}: curved mesh must carry UV coordinates`);
    for (const face of mesh.faces) {
      assert.equal(face.vertexIndices.length, 3, `${label}: expected triangles`);
      assert.equal(face.textureIndices.length, 3, `${label}: per-corner UV indices`);
      assert.equal(face.normalIndices.length, 3, `${label}: per-corner normal indices`);
      for (const ti of face.textureIndices) assert.ok(ti * 2 + 1 < mesh.textureCoordinates.length);
    }
  }
  function assertWindingMatchesNormals(mesh, label) {
    for (const face of mesh.faces) {
      const { verts, normals } = cornerData(mesh, face);
      const gn = geometryTriangleNormal(verts);
      for (const n of normals) {
        assert.ok(dot(gn, n) > 0.5, `${label}: face winding must agree with vertex normal (dot=${dot(gn, n)})`);
      }
    }
  }
  function assertNearRatio(actual, expected, tolerance, label) {
    assert.ok(Math.abs(actual / expected - 1) <= tolerance, `${label}: ratio ${(actual / expected).toFixed(5)} exceeds ${tolerance}`);
  }

  // --- Cylinder lateral face: area, UV, normals, orientation flip & ORIENTED_FACE ---
  {
    const text = readFixture('cylinder-side.stp');
    const model = loader.parse(text);
    assertModelContract(model, 'cylinder-side');
    assert.equal(model.meshes.length, 1);
    const mesh = model.meshes[0];
    assertCurvedMeshContract(mesh, 'cylinder-side');
    assertWindingMatchesNormals(mesh, 'cylinder-side');
    assert.equal(model.metadata.limitationCount, 0);
    assertNearRatio(meshArea(mesh), 4 * Math.PI, 0.005, 'cylinder area');
    const bounds = uvBounds(mesh);
    assertNear(bounds.minU, 0, 1e-5, 'cylinder uv minU');
    assertNear(bounds.maxU, 2 * Math.PI, 1e-4, 'cylinder uv maxU');
    assertNear(bounds.minV, 0, 1e-5, 'cylinder uv minV');
    assertNear(bounds.maxV, 2, 1e-5, 'cylinder uv maxV');
    let minRadial = 1;
    let minSurface = 1;
    for (const face of mesh.faces) {
      const { verts, normals } = cornerData(mesh, face);
      for (let i = 0; i < 3; i++) {
        const p = verts[i];
        assertNear(Math.hypot(p[0], p[1]), 1, 2e-3, 'cylinder point radius');
        assert.ok(p[2] >= -1e-5 && p[2] <= 2 + 1e-5);
        const radial = normalized([p[0], p[1], 0]);
        const d = dot(radial, normals[i]);
        if (d < minRadial) minRadial = d;
        const surfaceCheck = Math.abs(Math.hypot(p[0], p[1]) - 1);
        if (surfaceCheck > 2e-3) minSurface = 0;
      }
    }
    assert.ok(minRadial > 0.98, `cylinder radial normals dot ${minRadial}`);
    assert.equal(minSurface, 1);
    assert.ok(model.metadata.coordinateApproximationCount >= 1);
    assert.ok(model.metadata.tessellation.chordTolerance > 0);

    // Face same_sense = .F. reverses normals and winding.
    const flippedText = text.replace("#32=ADVANCED_FACE('side',(#30),#31,.T.);", "#32=ADVANCED_FACE('side',(#30),#31,.F.);");
    const flipped = loader.parse(flippedText);
    const flippedMesh = flipped.meshes[0];
    assertWindingMatchesNormals(flippedMesh, 'cylinder-flipped-sense');
    let maxRadialFlipped = -1;
    for (const face of flippedMesh.faces) {
      const { verts, normals } = cornerData(flippedMesh, face);
      for (let i = 0; i < 3; i++) {
        const p = verts[i];
        const d = dot(normalized([p[0], p[1], 0]), normals[i]);
        if (d > maxRadialFlipped) maxRadialFlipped = d;
      }
    }
    assert.ok(maxRadialFlipped < -0.98, `flipped face normals should point inward (${maxRadialFlipped})`);
    assertNearRatio(meshArea(flippedMesh), 4 * Math.PI, 0.005, 'cylinder flipped area');

    // ORIENTED_FACE .F. around a same_sense .T. face yields the same inward orientation.
    const orientedBody = text
      .replace("#32=ADVANCED_FACE('side',(#30),#31,.T.);", "#32=ADVANCED_FACE('side',(#30),#31,.T.);\n#36=ORIENTED_FACE('flip',#32,.F.);")
      .replace("#33=OPEN_SHELL('shell',(#32));", "#33=OPEN_SHELL('shell',(#36));");
    const oriented = loader.parse(orientedBody);
    const orientedMesh = oriented.meshes[0];
    assertWindingMatchesNormals(orientedMesh, 'cylinder-oriented-face');
    let maxRadialOriented = -1;
    for (const face of orientedMesh.faces) {
      const { verts, normals } = cornerData(orientedMesh, face);
      for (let i = 0; i < 3; i++) {
        const p = verts[i];
        const d = dot(normalized([p[0], p[1], 0]), normals[i]);
        if (d > maxRadialOriented) maxRadialOriented = d;
      }
    }
    assert.ok(maxRadialOriented < -0.98, 'ORIENTED_FACE .F. should invert curved face normals');

    // Configurable tessellation: denser sampling yields more faces and remains accurate.
    const denser = loader.parse(text, {
      tessellation: {
        conicAngleTolerance: Math.PI / 96,
        conicMaxSegments: 256,
        curveMaxSegments: 512,
        chordTolerance: 2e-4,
        maxSubdivisionDepth: 8
      }
    });
    assert.ok(denser.meshes[0].faces.length > mesh.faces.length, 'denser tessellation should add triangles');
    assertNearRatio(meshArea(denser.meshes[0]), 4 * Math.PI, 0.004, 'cylinder dense area');
    // maxSubdivisionDepth 0 is accepted (2^0 divisions) without throwing.
    assert.doesNotThrow(() => loader.parse(text, { tessellation: { maxSubdivisionDepth: 0 } }));
    assert.throws(() => loader.parse(text, { tessellation: { chordTolerance: 0 } }), RangeError);
    assert.throws(() => loader.parse(text, { tessellation: { conicAngleTolerance: 100 } }), RangeError);
    assert.throws(() => loader.parse(text, { tessellation: { maxSubdivisionDepth: -1 } }), RangeError);

    // Triangle budget is enforced on curved faces with the face entity id.
    assert.throws(
      () => loader.parse(text, { limits: { maxTriangles: 10 } }),
      err => err instanceof StepError && err.entityId === 32 && /三角形数量超过上限 10/.test(err.message)
    );

    // Surfaces without an evaluator still fall back to wireframe + explicit limitation.
    const unsupportedBody = text
      .replace("#31=CYLINDRICAL_SURFACE('cyl',#4,1.);", "#31=CYLINDRICAL_SURFACE('cyl',#4,1.);\n#37=LOCALLY_REFINED_SPLINE_SURFACE('custom',#4,1.);")
      .replace("#32=ADVANCED_FACE('side',(#30),#31,.T.);", "#32=ADVANCED_FACE('side',(#30),#37,.T.);");
    const unsupportedModel = loader.parse(unsupportedBody);
    const unsupportedLimit = unsupportedModel.metadata.limitations.find(l => l.type === 'UNSUPPORTED_SURFACE');
    assert.ok(unsupportedLimit && unsupportedLimit.surfaceType === 'LOCALLY_REFINED_SPLINE_SURFACE');
    assert.ok(unsupportedModel.metadata.limitations.find(l => l.entityId === 32 && l.type === 'UNSUPPORTED_SURFACE'));
    assert.ok(unsupportedModel.meshes.some(m => m.type === 'line' && m.lines.length > 0));

    // Curved face inherits STYLED_ITEM material including transparency.
    const styledCurved = loader.parse(text.replace('#35=SHAPE_REPRESENTATION', `#40=COLOUR_RGB('teal',0.1,0.5,0.5);\n#41=SURFACE_STYLE_TRANSPARENT(0.4);\n#42=SURFACE_STYLE_RENDERING_WITH_PROPERTIES(.NORMAL_SHADING.,#40,(#41));\n#43=SURFACE_SIDE_STYLE('s',(#42));\n#44=SURFACE_STYLE_USAGE(.BOTH.,#43);\n#45=PRESENTATION_STYLE_ASSIGNMENT((#44));\n#46=STYLED_ITEM('curved glass',(#45),#32);\n#35=SHAPE_REPRESENTATION`));
    const curvedStyle = styledCurved.metadata.styles.find(rec => rec.styledItemId === 46);
    assert.ok(curvedStyle && curvedStyle.applied === true && curvedStyle.opacity === 0.6);
    const curvedMat = styledCurved.materials[curvedStyle.material];
    assertNear(curvedMat.opacity, 0.6, 1e-9, 'curved face material opacity');
    assert.equal(styledCurved.meshes.find(m => m.faces.length > 0).faces[0].material, curvedStyle.material);
  }

  // --- Cone frustum ---
  {
    const model = loader.parse(readFixture('cone-frustum.stp'));
    assertModelContract(model, 'cone-frustum');
    assert.equal(model.meshes.length, 1);
    const mesh = model.meshes[0];
    assertCurvedMeshContract(mesh, 'cone-frustum');
    assertWindingMatchesNormals(mesh, 'cone-frustum');
    assertNearRatio(meshArea(mesh), Math.PI * 3 * Math.SQRT2, 0.005, 'cone area');
    const bounds = uvBounds(mesh);
    assertNear(bounds.maxU, 2 * Math.PI, 1e-4, 'cone uv u');
    assertNear(bounds.maxV, 1, 1e-5, 'cone uv v');
    let minDot = 1;
    for (const face of mesh.faces) {
      const { verts, normals } = cornerData(mesh, face);
      for (let i = 0; i < 3; i++) {
        const p = verts[i];
        const r = Math.hypot(p[0], p[1]);
        assertNear(r, 1 + p[2], 3e-3, 'cone surface relation r=1+z');
        const expected = normalized([r > 0 ? p[0] : 0, r > 0 ? p[1] : 0, -r]);
        minDot = Math.min(minDot, dot(expected, normals[i]));
      }
    }
    assert.ok(minDot > 0.98, `cone normal dot ${minDot}`);
    assert.equal(model.metadata.limitationCount, 0);
  }

  // --- Sphere hemisphere (seam/pole handling) ---
  {
    const model = loader.parse(readFixture('sphere-hemisphere.stp'));
    assertModelContract(model, 'sphere-hemisphere');
    assert.equal(model.meshes.length, 1);
    const mesh = model.meshes[0];
    assertCurvedMeshContract(mesh, 'sphere-hemisphere');
    assertWindingMatchesNormals(mesh, 'sphere-hemisphere');
    assertNearRatio(meshArea(mesh), 2 * Math.PI, 0.006, 'hemisphere area');
    const bounds = uvBounds(mesh);
    assertNear(bounds.minU, 0, 1e-4, 'sphere uv minU');
    assertNear(bounds.maxU, 2 * Math.PI, 1e-4, 'sphere uv maxU');
    assertNear(bounds.minV, 0, 1e-4, 'sphere uv minV');
    assertNear(bounds.maxV, Math.PI / 2, 1e-4, 'sphere uv maxV');
    let minRadial = 1;
    for (const face of mesh.faces) {
      const { verts, normals } = cornerData(mesh, face);
      for (let i = 0; i < 3; i++) {
        const p = verts[i];
        assertNear(Math.hypot(p[0], p[1], p[2]), 1, 2e-3, 'sphere point radius');
        minRadial = Math.min(minRadial, dot(normalized(p), normals[i]));
      }
    }
    assert.ok(minRadial > 0.97, `sphere radial normal dot ${minRadial}`);
    assert.equal(model.metadata.limitationCount, 0);
    assert.ok(model.metadata.warningCount >= 1, 'pole degenerate triangles should be reported');
  }

  // --- Torus band ---
  {
    const R = 2, r = 0.5;
    const model = loader.parse(readFixture('torus-band.stp'));
    assertModelContract(model, 'torus-band');
    const mesh = model.meshes[0];
    assertCurvedMeshContract(mesh, 'torus-band');
    assertWindingMatchesNormals(mesh, 'torus-band');
    const expectedArea = 2 * Math.PI * r * (R * Math.PI / 2 + r);
    assertNearRatio(meshArea(mesh), expectedArea, 0.006, 'torus band area');
    const bounds = uvBounds(mesh);
    assertNear(bounds.maxU, 2 * Math.PI, 1e-4, 'torus uv u');
    assertNear(bounds.maxV, Math.PI / 2, 1e-4, 'torus uv v');
    let minDot = 1;
    for (const face of mesh.faces) {
      const { verts, normals } = cornerData(mesh, face);
      for (let i = 0; i < 3; i++) {
        const p = verts[i];
        const rho = Math.hypot(p[0], p[1]);
        const u = Math.atan2(p[1], p[0]);
        const v = Math.atan2(p[2], rho - R);
        assertNear(Math.hypot(rho - R, p[2]), r, 3e-3, 'torus tube relation');
        const expected = [Math.cos(v) * Math.cos(u), Math.cos(v) * Math.sin(u), Math.sin(v)];
        minDot = Math.min(minDot, dot(expected, normals[i]));
      }
    }
    assert.ok(minDot > 0.97, `torus normal dot ${minDot}`);
    assert.equal(model.metadata.limitationCount, 0);
  }

  // --- Cylinder face with rectangular UV hole ---
  {
    const model = loader.parse(readFixture('cylinder-with-hole.stp'));
    assertModelContract(model, 'cylinder-with-hole');
    const mesh = model.meshes[0];
    assertCurvedMeshContract(mesh, 'cylinder-with-hole');
    assertWindingMatchesNormals(mesh, 'cylinder-with-hole');
    const expectedArea = 4 * Math.PI - Math.PI / 3;
    assertNearRatio(meshArea(mesh), expectedArea, 0.006, 'cylinder with hole area');
    let holeHits = 0;
    let surfaceHits = 0;
    for (const face of mesh.faces) {
      const { verts, normals, uvs } = cornerData(mesh, face);
      for (let i = 0; i < 3; i++) {
        assertNear(Math.hypot(verts[i][0], verts[i][1]), 1, 2e-3, 'hole face radius');
        const radial = normalized([verts[i][0], verts[i][1], 0]);
        assert.ok(dot(radial, normals[i]) > 0.97, 'hole face radial normal');
      }
      const cu = (uvs[0][0] + uvs[1][0] + uvs[2][0]) / 3;
      const cv = (uvs[0][1] + uvs[1][1] + uvs[2][1]) / 3;
      if (cu > Math.PI / 3 + 0.03 && cu < 2 * Math.PI / 3 - 0.03 && cv > 0.53 && cv < 1.47) holeHits++;
      const avgR = verts.reduce((sum, p) => sum + Math.hypot(p[0], p[1]), 0) / 3;
      if (Math.abs(avgR - 1) < 0.01) surfaceHits++;
    }
    assert.equal(holeHits, 0, 'no triangle may cover the interior of the UV hole');
    assert.ok(surfaceHits > 100);
    assert.equal(model.metadata.limitationCount, 0);
  }

  // --- PCURVE panel (half-cylinder) ---
  {
    const model = loader.parse(readFixture('pcurve-cylinder-panel.stp'));
    assertModelContract(model, 'pcurve-panel');
    const mesh = model.meshes[0];
    assertCurvedMeshContract(mesh, 'pcurve-panel');
    assertWindingMatchesNormals(mesh, 'pcurve-panel');
    assertNearRatio(meshArea(mesh), 2 * Math.PI, 0.005, 'pcurve panel area');
    const bounds = uvBounds(mesh);
    assertNear(bounds.minU, 0, 1e-4, 'pcurve uv minU');
    assertNear(bounds.maxU, Math.PI, 1e-4, 'pcurve uv maxU');
    assertNear(bounds.maxV, 2, 1e-4, 'pcurve uv maxV');
    for (const face of mesh.faces) {
      const { verts, normals } = cornerData(mesh, face);
      for (let i = 0; i < 3; i++) {
        assert.ok(verts[i][0] >= -1.001, 'panel u range x');
        assert.ok(dot(normalized([verts[i][0], verts[i][1], 0]), normals[i]) > 0.97);
      }
    }
    assert.equal(model.metadata.limitationCount, 0);
    // PCURVE is authoritative when present: a perturbed 3D basis circle does not change the clipped result.
    const perturbedPcurve = loader.parse(readFixture('pcurve-cylinder-panel.stp').replace("#20=CIRCLE('cb',#4,1.);", "#20=CIRCLE('wrong',#4,2.);"));
    assertNearRatio(meshArea(perturbedPcurve.meshes[0]), 2 * Math.PI, 0.005, 'pcurve-driven area');
    assert.equal(perturbedPcurve.metadata.limitationCount, 0);
  }

  // --- SURFACE_OF_LINEAR_EXTRUSION & SURFACE_OF_REVOLUTION ---
  {
    const extrusion = loader.parse(readFixture('extrusion-cylinder.stp'));
    assertModelContract(extrusion, 'extrusion-cylinder');
    const em = extrusion.meshes[0];
    assertCurvedMeshContract(em, 'extrusion-cylinder');
    assertWindingMatchesNormals(em, 'extrusion-cylinder');
    assertNearRatio(meshArea(em), 4 * Math.PI, 0.005, 'extrusion area');
    const eb = uvBounds(em);
    assertNear(eb.maxU, 2 * Math.PI, 1e-4, 'extrusion uv u');
    assertNear(eb.maxV, 1, 1e-4, 'extrusion uv v');
    for (const face of em.faces) {
      const { verts, normals } = cornerData(em, face);
      for (let i = 0; i < 3; i++) {
        assertNear(Math.hypot(verts[i][0], verts[i][1]), 1, 2e-3, 'extrusion radius');
        assert.ok(dot(normalized([verts[i][0], verts[i][1], 0]), normals[i]) > 0.97);
      }
    }
    assert.equal(extrusion.metadata.limitationCount, 0);

    const revolution = loader.parse(readFixture('revolution-cone-frustum.stp'));
    assertModelContract(revolution, 'revolution-cone');
    const rm = revolution.meshes[0];
    assertCurvedMeshContract(rm, 'revolution-cone');
    assertWindingMatchesNormals(rm, 'revolution-cone');
    assertNearRatio(meshArea(rm), Math.PI * 5 * Math.sqrt(5), 0.005, 'revolution area');
    const rb = uvBounds(rm);
    assertNear(rb.maxU, Math.sqrt(5), 1e-3, 'revolution uv profile param');
    assertNear(rb.maxV, 2 * Math.PI, 1e-4, 'revolution uv angle');
    for (const face of rm.faces) {
      const { verts, normals } = cornerData(rm, face);
      for (let i = 0; i < 3; i++) {
        const p = verts[i];
        const rho = Math.hypot(p[0], p[1]);
        assertNear(rho, 2 + 0.5 * p[2], 4e-3, 'revolution frustum radius relation');
        // The profile runs bottom->top with v increasing around +Z, so cross(du,dv)
        // is (-2*radial + z)/sqrt(5) (face same_sense .T. follows the surface normal).
        const expected = normalized([
          (-2 / Math.sqrt(5)) * (rho > 0 ? p[0] / rho : 0),
          (-2 / Math.sqrt(5)) * (rho > 0 ? p[1] / rho : 0),
          1 / Math.sqrt(5)
        ]);
        assert.ok(dot(expected, normals[i]) > 0.96, 'revolution normal orientation');
      }
    }
    assert.equal(revolution.metadata.limitationCount, 0);
  }

  // --- NURBS parabolic patch + rational quarter cylinder ---
  {
    const model = loader.parse(readFixture('nurbs-parabolic-patch.stp'));
    assertModelContract(model, 'nurbs-parabolic');
    assert.equal(model.meshes.length, 1);
    const mesh = model.meshes[0];
    assertCurvedMeshContract(mesh, 'nurbs-parabolic');
    assertWindingMatchesNormals(mesh, 'nurbs-parabolic');
    let expectedArea = 0;
    const steps = 20000;
    for (let i = 0; i < steps; i++) {
      const u = (i + 0.5) / steps;
      expectedArea += Math.sqrt(1 + Math.pow(0.15 * (2 * u - 1), 2)) / steps;
    }
    assertNearRatio(meshArea(mesh), expectedArea, 0.003, 'parabolic NURBS area');
    const ub = uvBounds(mesh);
    assertNear(ub.minU, 0, 1e-5, 'parabolic uv min');
    assertNear(ub.maxU, 1, 1e-5, 'parabolic uv maxU');
    assertNear(ub.maxV, 1, 1e-5, 'parabolic uv maxV');
    for (const face of mesh.faces) {
      const { verts, normals } = cornerData(mesh, face);
      for (let i = 0; i < 3; i++) {
        const p = verts[i];
        assertNear(p[2], 0.15 * p[0] * (p[0] - 1), 2e-4, 'parabolic surface relation');
        const dz = 0.15 * (2 * p[0] - 1);
        const expected = normalized([-dz, 0, 1]);
        assert.ok(dot(expected, normals[i]) > 0.97, 'parabolic normal');
      }
    }
    assert.equal(model.metadata.limitationCount, 0);
    assert.equal(model.metadata.limitations.length, 0);
    assert.ok(model.metadata.coordinateApproximationCount >= 1);

    // The same quadratic patch declared as a simple BEZIER_SURFACE (implicit Bezier knots).
    const bezierSurface = loader.parse(readFixture('nurbs-parabolic-patch.stp').replace(
      /#7=B_SPLINE_SURFACE_WITH_KNOTS\([^\n]+\);/,
      "#7=BEZIER_SURFACE('parab',2,1,((#1,#2),(#3,#4),(#5,#6)),.UNSPECIFIED.,.F.,.F.,.F.);"
    ));
    assert.equal(bezierSurface.metadata.limitationCount, 0);
    assertNearRatio(meshArea(bezierSurface.meshes[0]), expectedArea, 0.003, 'Bezier surface area');
    assertCurvedMeshContract(bezierSurface.meshes[0], 'bezier-surface');
    assertWindingMatchesNormals(bezierSurface.meshes[0], 'bezier-surface');

    const rational = loader.parse(readFixture('nurbs-rational-quarter-cylinder.stp'));
    assertModelContract(rational, 'nurbs-rational');
    const rmesh = rational.meshes[0];
    assertCurvedMeshContract(rmesh, 'nurbs-rational');
    assertWindingMatchesNormals(rmesh, 'nurbs-rational');
    assertNearRatio(meshArea(rmesh), Math.PI / 2, 0.003, 'rational NURBS area');
    for (const face of rmesh.faces) {
      const { verts, normals } = cornerData(rmesh, face);
      for (let i = 0; i < 3; i++) {
        const p = verts[i];
        assertNear(Math.hypot(p[0], p[1]), 1, 3e-3, 'rational surface radius');
        assert.ok(dot(normalized([p[0], p[1], 0]), normals[i]) > 0.97, 'rational radial normal');
      }
    }
    assert.equal(rational.metadata.limitationCount, 0);

    // Closed-clamped NURBS surface in u: seam/pole handling with uClosed = .T.
    const closedTube = loader.parse(readFixture('nurbs-closed-tube.stp'));
    assertModelContract(closedTube, 'nurbs-closed-tube');
    const tubeMesh = closedTube.meshes[0];
    assertCurvedMeshContract(tubeMesh, 'nurbs-closed-tube');
    assertWindingMatchesNormals(tubeMesh, 'nurbs-closed-tube');
    const tubeArea = meshArea(tubeMesh);
    assert.ok(tubeArea > 3.4 && tubeArea < 4.6, `closed NURBS tube area ${tubeArea}`);
    const tb = uvBounds(tubeMesh);
    assertNear(tb.minU, 0, 1e-4, 'closed NURBS uv minU');
    assertNear(tb.maxU, 1, 1e-4, 'closed NURBS uv maxU');
    assertNear(tb.minV, 0, 1e-4, 'closed NURBS uv minV');
    assertNear(tb.maxV, 1, 1e-4, 'closed NURBS uv maxV');
    assert.equal(closedTube.metadata.limitationCount, 0);
  }

  // --- Unknown curve remains an explicit unresolved limitation; invalid spline knots throw ---
  {
    const unknownCurveText = stepText(`#1=CARTESIAN_POINT('p0',(0.,0.,0.));#2=CARTESIAN_POINT('p1',(1.,0.,0.));#3=CARTESIAN_POINT('p2',(1.,1.,0.));#4=CARTESIAN_POINT('p3',(0.,1.,0.));
#5=VERTEX_POINT('v0',#1);#6=VERTEX_POINT('v1',#2);#7=VERTEX_POINT('v2',#3);#8=VERTEX_POINT('v3',#4);
#9=SOME_UNKNOWN_CURVE('mystery');
#10=EDGE_CURVE('e0',#5,#6,#9,.T.);#11=EDGE_CURVE('e1',#6,#7,$,.T.);#12=EDGE_CURVE('e2',#7,#8,$,.T.);#13=EDGE_CURVE('e3',#8,#5,$,.T.);
#14=ORIENTED_EDGE('',*,*,#10,.T.);#15=ORIENTED_EDGE('',*,*,#11,.T.);#16=ORIENTED_EDGE('',*,*,#12,.T.);#17=ORIENTED_EDGE('',*,*,#13,.T.);
#18=EDGE_LOOP('l',(#14,#15,#16,#17));#19=FACE_OUTER_BOUND('',#18,.T.);
#20=AXIS2_PLACEMENT_3D('',#1,$,$);#21=PLANE('',#20);#22=ADVANCED_FACE('f',(#19),#21,.T.);
#23=SHAPE_REPRESENTATION('rep',(#22),#900);
${MM_CONTEXT}`);
    const unknownModel = loader.parse(unknownCurveText);
    const unknownLimit = unknownModel.metadata.limitations.find(l => l.type === 'UNRESOLVED_CURVE_BOUNDARY');
    assert.ok(unknownLimit);
    assert.equal(unknownLimit.curveType, 'SOME_UNKNOWN_CURVE');
    assert.equal(unknownLimit.curveId, 9);
    assert.equal(unknownLimit.edgeId, 10);
    assert.equal(unknownLimit.faceId, 22);
    assert.ok(unknownModel.meshes.some(m => m.type === 'line'));

    const badKnotText = stepText(`#1=CARTESIAN_POINT('p0',(0.,0.,0.));#2=CARTESIAN_POINT('p1',(1.,0.,0.));#3=CARTESIAN_POINT('p2',(1.,1.,0.));
#4=VERTEX_POINT('v0',#1);#5=VERTEX_POINT('v1',#2);#6=VERTEX_POINT('v2',#3);
#7=CARTESIAN_POINT('c1',(0.5,0.5,0.));#8=CARTESIAN_POINT('c2',(0.8,0.2,0.));
#9=B_SPLINE_CURVE_WITH_KNOTS('bad',3,(#1,#7,#8,#2),.UNSPECIFIED.,.F.,.F.,(2,2),(0.,1.),.UNSPECIFIED.);
#10=EDGE_CURVE('e0',#4,#5,#9,.T.);#11=EDGE_CURVE('e1',#5,#6,$,.T.);#12=EDGE_CURVE('e2',#6,#4,$,.T.);
#13=ORIENTED_EDGE('',*,*,#10,.T.);#14=ORIENTED_EDGE('',*,*,#11,.T.);#15=ORIENTED_EDGE('',*,*,#12,.T.);
#16=EDGE_LOOP('l',(#13,#14,#15));#17=FACE_OUTER_BOUND('',#16,.T.);
#18=AXIS2_PLACEMENT_3D('',#1,$,$);#19=PLANE('',#18);#20=ADVANCED_FACE('f',(#17),#19,.T.);
#21=SHAPE_REPRESENTATION('rep',(#20),#900);
${MM_CONTEXT}`);
    assert.throws(
      () => loader.parse(badKnotText),
      err => err instanceof StepError && err.entityId === 9 && /结点数.*不匹配/.test(err.message)
    );
  }

  // --- Part 21 edition 3: ANCHOR / REFERENCE / value refs / constants / resources ---
  {
    const text = readFixture('edition3-anchors.stp');
    const doc = parsePart21(text);
    assert.equal(doc.anchors.length, 5);
    assert.equal(doc.references.length, 3);
    assert.equal(doc.anchors[0].name, 'length_ratio');
    assert.deepEqual(doc.anchors[0].value, { kind: 'value-ref', id: 10 });
    assert.equal(doc.anchors[1].name, 'tool_tip_uuid');
    assert.deepEqual(doc.anchors[1].value, { kind: 'ref', id: 20 });
    assert.equal(doc.anchors[1].tags.ratio, 196.73);
    assert.equal(doc.anchors[1].tags.label, 'tip');
    assert.deepEqual(doc.anchors[2].value, [1.1, 2.1, { kind: 'resource', value: 'picture.jpg' }]);
    assert.deepEqual(doc.anchors[3].value, { kind: 'resource', value: 'http://example.com/x#y' });
    assert.deepEqual(doc.anchors[4].value, { kind: 'const-ref', name: '#INCH' });
    assert.deepEqual(doc.references.map(r => [r.name, r.kind, r.resource]), [
      ['#10', 'entity', 'http://example.com/shape#anchor'],
      ['@20', 'value', 'http://example.com/value#v'],
      ['#CONSTX', 'constant', 'a.stp#a']
    ]);
    const thing = doc.getEntity(2).args;
    assert.deepEqual(thing[0], { kind: 'value-ref', id: 10 });
    assert.deepEqual(thing[1], { kind: 'const-ref', name: '#CONSTX' });
    assert.deepEqual(thing[2], { kind: 'const-ref', name: '@CONSTVAL' });
    assert.deepEqual(thing[3], { kind: 'resource', value: 'http://example.com/res' });

    const model = loader.parse(text);
    assert.equal(model.metadata.part21.anchorCount, 5);
    assert.equal(model.metadata.part21.referenceCount, 3);
    assert.equal(model.metadata.anchors.length, 5);
    assert.equal(model.metadata.anchors[1].tags.ratio, 196.73);
    assert.equal(model.metadata.references.length, 3);
    assert.equal(model.metadata.references[1].resource, 'http://example.com/value#v');

    const expectEdition3Error = (input, regex) => {
      assert.throws(() => parsePart21(input), err => {
        assert.ok(err instanceof StepSyntaxError, `expected StepSyntaxError, got ${err.name}: ${err.message}`);
        assert.ok(regex.test(err.message), `message ${JSON.stringify(err.message)} !~ ${regex}`);
        assert.equal(typeof err.line, 'number');
        assert.equal(typeof err.column, 'number');
        return true;
      });
    };
    expectEdition3Error(`ISO-10303-21;\nHEADER;\nENDSEC;\nANCHOR;\n<a> = 1.;\n<a> = 2.;\nENDSEC;\nEND-ISO-10303-21;`, /重复的 anchor/);
    expectEdition3Error(`ISO-10303-21;\nHEADER;\nENDSEC;\nANCHOR;\n<a> = 1.;\n#2 = 2.;\nENDSEC;\nEND-ISO-10303-21;`, /期望 <anchor_name>/);
    expectEdition3Error(`ISO-10303-21;\nHEADER;\nENDSEC;\nREFERENCE;\n#1 = foo;\nENDSEC;\nEND-ISO-10303-21;`, /资源标识符/);
    expectEdition3Error(`ISO-10303-21;\nHEADER;\nENDSEC;\nREFERENCE;\n#1 = <a>;\n#1 = <b>;\nENDSEC;\nEND-ISO-10303-21;`, /重复的名称/);
    expectEdition3Error(`ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\n#1=FOO(@);\nENDSEC;\nEND-ISO-10303-21;`, /非法字符/);
  }

  // --- Transparency style chain, annotation metadata, generic style rendering ---
  {
    const model = loader.parse(readFixture('style-transparency-annotation.stp'));
    assertModelContract(model, 'style-transparency');
    assert.equal(model.metadata.styles.length, 1);
    const rec = model.metadata.styles[0];
    assert.equal(rec.opacity, 0.75);
    assert.equal(rec.transparency, 0.25);
    assert.equal(rec.applied, true);
    assert.equal(rec.fallback, false);
    assertNear(model.materials[rec.material].opacity, 0.75, 1e-9, 'material opacity');
    assert.equal(model.meshes[0].faces[0].material, rec.material);
    assertVecClose([model.materials[rec.material].diffuse.x, model.materials[rec.material].diffuse.y, model.materials[rec.material].diffuse.z], [0.2, 0.4, 0.6], 1e-6, 'transparent diffuse');
    assert.equal(model.metadata.annotationCount, 1);
    assert.equal(model.metadata.annotations.length, 1);
    assert.equal(model.metadata.annotations[0].type, 'DRAUGHTING_MODEL');
    assert.equal(model.metadata.annotations[0].name, 'dm');
    assert.ok(model.metadata.annotations[0].text.includes('hello annotation'));
    assert.deepEqual(model.metadata.annotations[0].referencedTexts, ['hello annotation']);
    assert.equal(model.metadata.limitations.length, 0);

    // Same RGB with different transparency produces distinct materials.
    const twoStyleBody = `#1=COORDINATES_LIST('t',4,((0.,0.,0.),(1.,0.,0.),(0.,1.,0.),(2.,0.,0.)));
#2=TRIANGULATED_FACE('a',#1,3,(),$,(),((1,2,3)));
#3=TRIANGULATED_FACE('b',#1,3,(),$,(),((2,4,3)));
#10=COLOUR_RGB('shared',0.3,0.5,0.7);
#11=FILL_AREA_STYLE_COLOUR('',#10);#12=FILL_AREA_STYLE('',(#11));
#13=PRESENTATION_STYLE_ASSIGNMENT((#12));#14=STYLED_ITEM('opaque',(#13),#2);
#15=SURFACE_STYLE_TRANSPARENT(0.5);#16=SURFACE_STYLE_RENDERING_WITH_PROPERTIES(.NORMAL_SHADING.,#10,(#15));
#17=SURFACE_SIDE_STYLE('',(#16));#18=SURFACE_STYLE_USAGE(.BOTH.,#17);
#19=PRESENTATION_STYLE_ASSIGNMENT((#18));#20=STYLED_ITEM('half',(#19),#3);
#21=TESSELLATED_SHAPE_REPRESENTATION('rep',(#2,#3),#900);
${MM_CONTEXT}`;
    const two = loader.parse(stepText(twoStyleBody));
    assert.equal(two.metadata.styles.length, 2);
    assert.notEqual(two.metadata.styles[0].material, two.metadata.styles[1].material, 'opacity is part of material identity');
    assert.equal(two.materials[two.metadata.styles[0].material].opacity, undefined);
    assertNear(two.materials[two.metadata.styles[1].material].opacity, 0.5, 1e-9, 'half-transparent material');

    // Direct SURFACE_STYLE_RENDERING chain without transparency resolves its colour.
    const renderingBody = `#1=COORDINATES_LIST('t',3,((0.,0.,0.),(1.,0.,0.),(0.,1.,0.)));
#2=TRIANGULATED_FACE('a',#1,3,(),$,(),((1,2,3)));
#10=COLOUR_RGB('rendered',0.9,0.1,0.2);
#11=SURFACE_STYLE_RENDERING(.NORMAL_SHADING.,#10);
#12=SURFACE_SIDE_STYLE('',(#11));#13=SURFACE_STYLE_USAGE(.BOTH.,#12);
#14=PRESENTATION_STYLE_ASSIGNMENT((#13));#15=STYLED_ITEM('r',(#14),#2);
#16=TESSELLATED_SHAPE_REPRESENTATION('rep',(#2),#900);
${MM_CONTEXT}`;
    const rendered = loader.parse(stepText(renderingBody));
    assert.equal(rendered.metadata.styles.length, 1);
    assertVecClose(rendered.metadata.styles[0].color, [0.9, 0.1, 0.2], 1e-6, 'surface style rendering color');
    assert.equal(rendered.metadata.styles[0].applied, true);
  }
}


// ===========================================================================
// 9. OFFSET / RECTANGULAR_TRIMMED / SURFACE_REPLICA, offset curves & texture styles
// ===========================================================================
{
  const loader = new STEPLoader();

  function cornerData(mesh, face) {
    const verts = Array.from(face.vertexIndices, i => [mesh.vertices[i * 4], mesh.vertices[i * 4 + 1], mesh.vertices[i * 4 + 2]]);
    const normals = Array.from(face.normalIndices, i => [mesh.normals[i * 3], mesh.normals[i * 3 + 1], mesh.normals[i * 3 + 2]]);
    const uvs = face.textureIndices.length > 0
      ? Array.from(face.textureIndices, i => [mesh.textureCoordinates[i * 2], mesh.textureCoordinates[i * 2 + 1]])
      : null;
    return { verts, normals, uvs };
  }
  function normalized(v) {
    const len = Math.hypot(v[0], v[1], v[2]);
    return len > 0 ? [v[0] / len, v[1] / len, v[2] / len] : [0, 0, 0];
  }
  function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
  function geometryTriangleNormal(v) {
    const e1 = [v[1][0] - v[0][0], v[1][1] - v[0][1], v[1][2] - v[0][2]];
    const e2 = [v[2][0] - v[0][0], v[2][1] - v[0][1], v[2][2] - v[0][2]];
    return normalized([e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]]);
  }
  function uvBounds(mesh) {
    let minU = Infinity, minV = Infinity, maxU = -Infinity, maxV = -Infinity;
    for (const face of mesh.faces) {
      for (const ti of face.textureIndices) {
        const u = mesh.textureCoordinates[ti * 2], v = mesh.textureCoordinates[ti * 2 + 1];
        minU = Math.min(minU, u); maxU = Math.max(maxU, u);
        minV = Math.min(minV, v); maxV = Math.max(maxV, v);
      }
    }
    return { minU, maxU, minV, maxV };
  }
  function assertCurvedContract(mesh, label) {
    assertNoNonFinite(mesh, label);
    assert.ok(mesh.textureCoordinates, `${label}: curved mesh must carry UVs`);
    for (const face of mesh.faces) {
      assert.equal(face.vertexIndices.length, 3, `${label}: triangle face`);
      assert.equal(face.textureIndices.length, 3, `${label}: UV indices`);
      assert.equal(face.normalIndices.length, 3, `${label}: normal indices`);
    }
    for (const face of mesh.faces) {
      const { verts, normals } = cornerData(mesh, face);
      const gn = geometryTriangleNormal(verts);
      for (const n of normals) assert.ok(dot(gn, n) > 0.5, `${label}: winding/normal agreement`);
    }
  }
  function assertRatio(actual, expected, tolerance, label) {
    assert.ok(Math.abs(actual / expected - 1) <= tolerance, `${label}: ratio ${(actual / expected).toFixed(5)}`);
  }

  // OFFSET_SURFACE over cylinder: r=1 + 0.5 -> r=1.5.
  {
    const model = loader.parse(readFixture('offset-surface-cylinder.stp'));
    assertModelContract(model, 'offset-cylinder');
    assert.equal(model.meshes.length, 1);
    const mesh = model.meshes[0];
    assertCurvedContract(mesh, 'offset-cylinder');
    assertRatio(meshArea(mesh), 6 * Math.PI, 0.005, 'offset cylinder area');
    const b = uvBounds(mesh);
    assertNear(b.minU, 0, 1e-4, 'offset cylinder uv minU');
    assertNear(b.maxU, 2 * Math.PI, 1e-4, 'offset cylinder uv maxU');
    assertNear(b.maxV, 2, 1e-4, 'offset cylinder uv maxV');
    let minRadial = 1;
    for (const face of mesh.faces) {
      const { verts, normals } = cornerData(mesh, face);
      for (let i = 0; i < 3; i++) {
        const p = verts[i];
        assertNear(Math.hypot(p[0], p[1]), 1.5, 3e-3, 'offset cylinder radius');
        minRadial = Math.min(minRadial, dot(normalized([p[0], p[1], 0]), normals[i]));
      }
    }
    assert.ok(minRadial > 0.97, `offset cylinder radial normals (${minRadial})`);
    assert.equal(model.metadata.limitationCount, 0);

    // Negative offset distance -0.5 shrinks the basis cylinder to radius 0.5.
    const shrunk = loader.parse(readFixture('offset-surface-cylinder.stp')
      .replace(/1\.5/g, '0.5')
      .replace("#6=OFFSET_SURFACE('offset',#5,0.5,.F.);", "#6=OFFSET_SURFACE('offset',#5,-0.5,.F.);"));
    assert.equal(shrunk.metadata.limitationCount, 0);
    const shrunkMesh = shrunk.meshes[0];
    assertRatio(meshArea(shrunkMesh), 2 * Math.PI, 0.005, 'negative offset cylinder area');
    for (const face of shrunkMesh.faces) {
      const { verts, normals } = cornerData(shrunkMesh, face);
      for (let i = 0; i < 3; i++) {
        const p = verts[i];
        assertNear(Math.hypot(p[0], p[1]), 0.5, 2e-3, 'negative offset radius');
        assert.ok(dot(normalized([p[0], p[1], 0]), normals[i]) > 0.97, 'negative offset normal');
      }
    }
  }

  // OFFSET_SURFACE over PLANE: square shifted along +Z by distance 1.
  {
    const planeText = stepText(`#1=CARTESIAN_POINT('p0',(0.,0.,0.));#2=DIRECTION('z',(0.,0.,1.));#3=DIRECTION('x',(1.,0.,0.));
#4=AXIS2_PLACEMENT_3D('',#1,#2,#3);#5=PLANE('basis',#4);#6=OFFSET_SURFACE('offset-plane',#5,1.,.F.);
#10=CARTESIAN_POINT('a',(0.,0.,1.));#11=CARTESIAN_POINT('b',(1.,0.,1.));
#12=CARTESIAN_POINT('c',(1.,1.,1.));#13=CARTESIAN_POINT('d',(0.,1.,1.));
#14=POLY_LOOP('l',(#10,#11,#12,#13));#15=FACE_OUTER_BOUND('',#14,.T.);
#16=ADVANCED_FACE('f',(#15),#6,.T.);#17=OPEN_SHELL('s',(#16));#18=SHELL_BASED_SURFACE_MODEL('m',(#17));
#19=SHAPE_REPRESENTATION('rep',(#18),#900);
${MM_CONTEXT}`);
    const planeModel = loader.parse(planeText);
    assertModelContract(planeModel, 'offset-plane');
    const planeMesh = planeModel.meshes[0];
    assertCurvedContract(planeMesh, 'offset-plane');
    assertNear(meshArea(planeMesh), 1, 1e-6, 'offset plane square area');
    for (const face of planeMesh.faces) {
      const { verts, normals, uvs } = cornerData(planeMesh, face);
      for (let i = 0; i < 3; i++) {
        assertNear(verts[i][2], 1, 1e-5, 'offset plane z = 1');
        assertNear(normals[i][2], 1, 1e-6, 'offset plane normal +Z');
        assertNear(uvs[i][0], verts[i][0], 1e-5, 'offset plane uv u');
        assertNear(uvs[i][1], verts[i][1], 1e-5, 'offset plane uv v');
      }
    }
    assert.equal(planeModel.metadata.limitationCount, 0);
  }

  // OFFSET_SURFACE over sphere: hemisphere radius 1.5.
  {
    const model = loader.parse(readFixture('offset-surface-sphere.stp'));
    assertModelContract(model, 'offset-sphere');
    const mesh = model.meshes[0];
    assertCurvedContract(mesh, 'offset-sphere');
    assertRatio(meshArea(mesh), 4.5 * Math.PI, 0.006, 'offset sphere area');
    const b = uvBounds(mesh);
    assertNear(b.maxU, 2 * Math.PI, 1e-4, 'offset sphere uv u');
    assertNear(b.maxV, Math.PI / 2, 1e-4, 'offset sphere uv v');
    let minRadial = 1;
    for (const face of mesh.faces) {
      const { verts, normals } = cornerData(mesh, face);
      for (let i = 0; i < 3; i++) {
        const p = verts[i];
        assertNear(Math.hypot(p[0], p[1], p[2]), 1.5, 3e-3, 'offset sphere radius');
        minRadial = Math.min(minRadial, dot(normalized(p), normals[i]));
      }
    }
    assert.ok(minRadial > 0.97, `offset sphere radial normals (${minRadial})`);
    assert.equal(model.metadata.limitationCount, 0);
  }

  // OFFSET_SURFACE over a rational NURBS quarter cylinder (radius 1 -> 1.5).
  {
    const model = loader.parse(readFixture('offset-surface-nurbs.stp'));
    assertModelContract(model, 'offset-nurbs');
    const mesh = model.meshes[0];
    assertCurvedContract(mesh, 'offset-nurbs');
    assertRatio(meshArea(mesh), 0.75 * Math.PI, 0.005, 'offset NURBS area');
    const b = uvBounds(mesh);
    assertNear(b.minU, 0, 1e-4, 'offset NURBS uv minU');
    assertNear(b.maxU, 1, 1e-4, 'offset NURBS uv maxU');
    assertNear(b.maxV, 1, 1e-4, 'offset NURBS uv maxV');
    let minRadial = 1;
    for (const face of mesh.faces) {
      const { verts, normals } = cornerData(mesh, face);
      for (let i = 0; i < 3; i++) {
        const p = verts[i];
        const rho = Math.hypot(p[0], p[1]);
        assertNear(rho, 1.5, 3e-3, 'offset NURBS radius');
        minRadial = Math.min(minRadial, dot(normalized([p[0], p[1], 0]), normals[i]));
      }
    }
    assert.ok(minRadial > 0.96, `offset NURBS radial normals (${minRadial})`);
    assert.equal(model.metadata.limitationCount, 0);
  }

  // RECTANGULAR_TRIMMED_SURFACE of cylinder u in [pi/2, 3pi/2].
  {
    const model = loader.parse(readFixture('rectangular-trimmed-cylinder.stp'));
    assertModelContract(model, 'rectangular-trimmed');
    const mesh = model.meshes[0];
    assertCurvedContract(mesh, 'rectangular-trimmed');
    assertRatio(meshArea(mesh), 2 * Math.PI, 0.005, 'rectangular trimmed area');
    const b = uvBounds(mesh);
    assertNear(b.minU, 0, 2e-3, 'trimmed uv minU');
    assertNear(b.maxU, Math.PI, 2e-3, 'trimmed uv maxU');
    assertNear(b.minV, 0, 1e-4, 'trimmed uv minV');
    assertNear(b.maxV, 2, 1e-4, 'trimmed uv maxV');
    for (const face of mesh.faces) {
      const { verts, normals, uvs } = cornerData(mesh, face);
      for (let i = 0; i < 3; i++) {
        const p = verts[i];
        assertNear(Math.hypot(p[0], p[1]), 1, 2e-3, 'trimmed radius');
        assert.ok(p[0] <= 1e-3, 'trimmed half lies on x <= 0');
        const angle = Math.atan2(p[1], p[0]);
        const normalizedAngle = angle < 0 ? angle + 2 * Math.PI : angle;
        const expectedU = normalizedAngle - Math.PI / 2;
        assertNear(uvs[i][0], expectedU, 2e-2, 'trimmed reparameterization u = basis_u - pi/2');
        assert.ok(dot(normalized([p[0], p[1], 0]), normals[i]) > 0.97, 'trimmed radial normal');
      }
    }
    assert.equal(model.metadata.limitationCount, 0);
  }

  // SURFACE_REPLICA: scale 2 + translation (5,0,0) of cylinder r=1 h=2 -> r=2 h=4.
  {
    const model = loader.parse(readFixture('surface-replica-cylinder.stp'));
    assertModelContract(model, 'surface-replica');
    const mesh = model.meshes[0];
    assertCurvedContract(mesh, 'surface-replica');
    assertRatio(meshArea(mesh), 16 * Math.PI, 0.005, 'surface replica area');
    const b = uvBounds(mesh);
    assertNear(b.maxU, 2 * Math.PI, 1e-4, 'replica uv u');
    assertNear(b.maxV, 2, 1e-4, 'replica uv v');
    let minRadial = 1;
    for (const face of mesh.faces) {
      const { verts, normals } = cornerData(mesh, face);
      for (let i = 0; i < 3; i++) {
        const p = verts[i];
        assertNear(Math.hypot(p[0] - 5, p[1]), 2, 3e-3, 'replica radius');
        assert.ok(p[2] >= -1e-4 && p[2] <= 4 + 1e-4, 'replica z range');
        minRadial = Math.min(minRadial, dot(normalized([p[0] - 5, p[1], 0]), normals[i]));
      }
    }
    assert.ok(minRadial > 0.97, `replica radial normals (${minRadial})`);
    assert.equal(model.metadata.limitationCount, 0);
  }

  // OFFSET_CURVE_3D boundary edge (line offset along ref_direction Y by 1).
  {
    const text = stepText(`#1=CARTESIAN_POINT('p0',(0.,0.,0.));#2=CARTESIAN_POINT('p1',(1.,0.,0.));
#3=CARTESIAN_POINT('p2',(0.,1.,0.));#4=CARTESIAN_POINT('p3',(1.,1.,0.));
#5=DIRECTION('dx',(1.,0.,0.));#6=VECTOR('vx',#5,1.);
#7=DIRECTION('dy',(0.,1.,0.));#8=DIRECTION('dz',(0.,0.,1.));
#9=LINE('base',#1,#6);#10=OFFSET_CURVE_3D('oc',#9,1.,.F.,#7);
#11=VERTEX_POINT('v0',#2);#12=VERTEX_POINT('v1',#4);#13=VERTEX_POINT('v2',#3);#14=VERTEX_POINT('v3',#1);
#20=EDGE_CURVE('e0',#11,#12,#10,.T.);#21=EDGE_CURVE('e1',#12,#13,$,.T.);
#22=EDGE_CURVE('e2',#13,#14,$,.T.);#23=EDGE_CURVE('e3',#14,#11,$,.T.);
#24=ORIENTED_EDGE('',*,*,#20,.T.);#25=ORIENTED_EDGE('',*,*,#21,.T.);
#26=ORIENTED_EDGE('',*,*,#22,.T.);#27=ORIENTED_EDGE('',*,*,#23,.T.);
#28=EDGE_LOOP('l',(#24,#25,#26,#27));#29=FACE_OUTER_BOUND('',#28,.T.);
#30=AXIS2_PLACEMENT_3D('',#1,#8,#5);#31=PLANE('',#30);#32=ADVANCED_FACE('f',(#29),#31,.T.);
#33=SHAPE_REPRESENTATION('rep',(#32),#900);
${MM_CONTEXT}`);
    const model = loader.parse(text);
    assert.equal(model.meshes.length, 1);
    assertNear(meshArea(model.meshes[0]), 1, 1e-6, 'offset curve square area');
    assert.equal(model.metadata.limitationCount, 0);
    for (const p of positions(model.meshes[0])) assert.ok(Math.abs(p[1]) < 1e-5 || Math.abs(p[1] - 1) < 1e-5, 'offset curve square spans y in {0,1}');
  }

  // CURVE_REPLICA boundary edge (line scaled 2x and translated to y=5).
  {
    const text = stepText(`#1=CARTESIAN_POINT('p0',(0.,0.,0.));#2=CARTESIAN_POINT('p1',(0.,5.,0.));#3=CARTESIAN_POINT('p2',(2.,5.,0.));#4=CARTESIAN_POINT('p3',(2.,0.,0.));
#5=DIRECTION('dx',(1.,0.,0.));#6=VECTOR('vx',#5,1.);#7=DIRECTION('dy',(0.,1.,0.));#8=DIRECTION('dz',(0.,0.,1.));
#9=LINE('base',#1,#6);#10=CARTESIAN_POINT('org',(0.,5.,0.));
#11=CARTESIAN_TRANSFORMATION_OPERATOR_3D('cto','',$,$,#10,2.,$);#12=CURVE_REPLICA('cr',#9,#11);
#13=VERTEX_POINT('v0',#1);#14=VERTEX_POINT('v1',#2);#15=VERTEX_POINT('v2',#3);#16=VERTEX_POINT('v3',#4);
#20=EDGE_CURVE('e0',#13,#14,$,.T.);#21=EDGE_CURVE('e1',#14,#15,#12,.T.);
#22=EDGE_CURVE('e2',#15,#16,$,.T.);#23=EDGE_CURVE('e3',#16,#13,$,.T.);
#24=ORIENTED_EDGE('',*,*,#20,.T.);#25=ORIENTED_EDGE('',*,*,#21,.T.);
#26=ORIENTED_EDGE('',*,*,#22,.T.);#27=ORIENTED_EDGE('',*,*,#23,.T.);
#28=EDGE_LOOP('l',(#24,#25,#26,#27));#29=FACE_OUTER_BOUND('',#28,.T.);
#30=AXIS2_PLACEMENT_3D('',#1,#8,#5);#31=PLANE('',#30);#32=ADVANCED_FACE('f',(#29),#31,.T.);
#33=SHAPE_REPRESENTATION('rep',(#32),#900);
${MM_CONTEXT}`);
    const model = loader.parse(text);
    assertNear(meshArea(model.meshes[0]), 10, 1e-6, 'curve replica rectangle area');
    assert.equal(model.metadata.limitationCount, 0);
  }

  // Cyclic surface definitions are rejected with a contextual StepError.
  {
    const cyclic = stepText(`#1=CARTESIAN_POINT('p0',(0.,0.,0.));#2=DIRECTION('z',(0.,0.,1.));#3=DIRECTION('x',(1.,0.,0.));
#4=AXIS2_PLACEMENT_3D('',#1,#2,#3);
#5=OFFSET_SURFACE('cycle',#5,0.1,.F.);
#10=VERTEX_POINT('v0',#1);#11=VERTEX_POINT('v1',#1);#12=VERTEX_POINT('v2',#1);
#13=EDGE_CURVE('e0',#10,#11,$,.T.);#14=EDGE_CURVE('e1',#11,#12,$,.T.);#15=EDGE_CURVE('e2',#12,#10,$,.T.);
#16=ORIENTED_EDGE('',*,*,#13,.T.);#17=ORIENTED_EDGE('',*,*,#14,.T.);#18=ORIENTED_EDGE('',*,*,#15,.T.);
#19=EDGE_LOOP('l',(#16,#17,#18));#20=FACE_OUTER_BOUND('',#19,.T.);
#21=ADVANCED_FACE('f',(#20),#5,.T.);#22=SHAPE_REPRESENTATION('rep',(#21),#900);
${MM_CONTEXT}`);
    assert.throws(
      () => loader.parse(cyclic),
      err => err instanceof StepError && err.entityId === 5 && /循环/.test(err.message)
    );
  }

  // AP242 single texture style on tessellated geometry.
  {
    const model = loader.parse(readFixture('textured-tessellated-face.stp'));
    assertModelContract(model, 'textured-tessellated');
    assert.equal(model.metadata.styles.length, 1);
    const rec = model.metadata.styles[0];
    assert.equal(rec.textureFile, 'checker.png');
    assert.equal(rec.textureFormat, 'PNG');
    assert.equal(rec.repeatingPattern, true);
    assert.equal(rec.textureCoordinateCount, 4);
    assert.equal(rec.applied, true);
    assert.equal(rec.fallback, false);
    const material = model.materials[rec.material];
    assert.ok(material);
    assert.ok(material.diffuseMap);
    assert.equal(material.diffuseMap.file, 'checker.png');
    assert.equal(material.diffuseMap.textureType, 'png');
    assert.equal(material.diffuseMap.options.clamp, false);
    assert.ok(material.textures && material.textures.length === 1);
    const mesh = model.meshes[0];
    assertNear(meshArea(mesh), 1, 1e-6, 'textured quad area');
    assert.equal(mesh.faces.length, 2);
    assert.equal(mesh.faces[0].material, rec.material);
    assert.ok(mesh.textureCoordinates && mesh.textureCoordinates.length === 12, '3 corners x 2 triangles x 2 components');
    const expectedUv = { '0,0': [0, 0], '1,0': [1, 0], '1,1': [1, 1], '0,1': [0, 1] };
    for (const face of mesh.faces) {
      assert.equal(face.textureIndices.length, 3);
      const { verts, uvs } = cornerData(mesh, face);
      for (let i = 0; i < 3; i++) {
        const key = `${Math.round(verts[i][0])},${Math.round(verts[i][1])}`;
        assertNear(uvs[i][0], expectedUv[key][0], 1e-6, 'texture u');
        assertNear(uvs[i][1], expectedUv[key][1], 1e-6, 'texture v');
      }
    }
    assert.equal(model.metadata.limitationCount, 0);

    // pnindex-indexed texture coordinates (permuted pn -> coordinate order).
    const pnText = stepText(`#1=COORDINATES_LIST('quad',4,((0.,0.,0.),(1.,0.,0.),(1.,1.,0.),(0.,1.,0.)));
#2=TRIANGULATED_FACE('quad',#1,4,(),(4,3,2,1),$,((1,2,3),(1,3,4)));
#3=PRESENTATION_STYLE_ASSIGNMENT((#10));
#10=SINGLE_TEXTURE_STYLE_TESSELLATION_SPECIFICATION('perm.jpg',((0.,0.),(1.,0.),(1.,1.),(0.,1.)),.JPEG.,.F.);
#11=STYLED_TESSELLATED_FACE_OR_SURFACE_WITH_SINGLE_TEXTURE('tex',(#3),#2);
#12=TESSELLATED_SHAPE_REPRESENTATION('rep',(#2),#900);
${MM_CONTEXT}`);
    const pnModel = loader.parse(pnText);
    const pnRec = pnModel.metadata.styles[0];
    assert.equal(pnRec.textureFile, 'perm.jpg');
    assert.equal(pnRec.repeatingPattern, false);
    const pnMaterial = pnModel.materials[pnRec.material];
    assert.equal(pnMaterial.diffuseMap.file, 'perm.jpg');
    assert.equal(pnMaterial.diffuseMap.textureType, 'jpeg');
    assert.equal(pnMaterial.diffuseMap.options.clamp, true);
    const pnMesh = pnModel.meshes[0];
    // pn 1 -> coords[3]=(0,1) with uv (0,0); pn 2 -> coords[2]=(1,1) uv (1,0); pn 3 -> coords[1]=(1,0) uv (1,1)
    const pnFace = pnMesh.faces[0];
    const pnCorners = cornerData(pnMesh, pnFace);
    // key = x*2+y: (0,0)->uv(0,1), (0,1)->uv(0,0), (1,0)->uv(1,1), (1,1)->uv(1,0)
    const map = new Map([[0, [0, 1]], [1, [0, 0]], [2, [1, 1]], [3, [1, 0]]]);
    for (let i = 0; i < 3; i++) {
      const v = pnCorners.verts[i];
      const key = Math.round(v[0]) * 2 + Math.round(v[1]);
      const expected = map.get(key);
      assertNear(pnCorners.uvs[i][0], expected[0], 1e-6, 'pn texture u');
      assertNear(pnCorners.uvs[i][1], expected[1], 1e-6, 'pn texture v');
    }
  }
}


// ===========================================================================
// New capability regressions: external resources, signatures, advanced
// surfaces, UV repair/inference, topology/booleans, units and rich styles.
// ===========================================================================
{
  const bareStep = (sections, body) => [
    'ISO-10303-21;',
    'HEADER;',
    "FILE_DESCRIPTION(('new capability test'),'2;1');",
    "FILE_NAME('test.stp','2026-12-23T00:00:00',('tests'),('model-loader'),'hand-written','tests','');",
    "FILE_SCHEMA(('AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF'));",
    'ENDSEC;',
    sections,
    'DATA;',
    body,
    'ENDSEC;',
    'END-ISO-10303-21;'
  ].join('');

  // --- Part 21 edition 3 external resources: sync, direct helper, async load, policies ---
  {
    const extra = bareStep(
      "ANCHOR;<shape>=#100;<val>=42.;<constv>='hello';<scene>=(@99,<#shape>);ENDSEC;REFERENCE;@99=<base.stp#answer>;ENDSEC;",
      "#1=COORDINATES_LIST('c',3,((0.,0.,0.),(2.,0.,0.),(0.,2.,0.)));#100=TRIANGULATED_FACE('ext-tri',#1,3,(),$,(),((1,2,3)));"
    );
    const base = bareStep("ANCHOR;<answer>=@7;ENDSEC;REFERENCE;@7=<val.stp#v>;ENDSEC;", '');
    const val = bareStep('ANCHOR;<v>=7.;ENDSEC;', '');
    const root = bareStep(
      "ANCHOR;<local_shape>=#10;<local_value>=@20;<local_const>=#CONSTX;<local_scene>=<extra.stp#scene>;<local_tags>=#10 {ratio:@20} {label:'ok'};ENDSEC;" +
      "REFERENCE;#10=<extra.stp#shape>;@20=<base.stp#answer>;#CONSTX=<extra.stp#constv>;ENDSEC;",
      "#2=THING(@20,#CONSTX,<extra.stp#val>);" +
      "#900=(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNIT_ASSIGNED_CONTEXT((#901))REPRESENTATION_CONTEXT('','3D'));" +
      "#901=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));" +
      "#700=TESSELLATED_SHAPE_REPRESENTATION('rep',(#10),#900);"
    );
    const resources = { 'extra.stp': extra, 'base.stp': base, 'val.stp': val };
    const model = new STEPLoader().parse(root, { resources, baseUrl: 'mem/root.stp' });
    assertModelContract(model, 'external-resources');
    assert.equal(model.meshes.length, 1);
    assert.equal(model.meshes[0].faces.length, 1);
    assertNear(meshArea(model.meshes[0]), 2, 1e-5, 'external triangle area');
    assert.equal(model.metadata.external.fileCount, 3);
    assert.equal(model.metadata.external.files.every(f => f.status === 'loaded'), true);
    assert.ok(model.metadata.external.resolvedCount >= 4);
    const resolvedAnchors = new Map(model.metadata.external.resolvedAnchors.map(a => [a.name, a.value]));
    assert.equal(resolvedAnchors.get('local_value'), 7);
    assert.equal(resolvedAnchors.get('local_const'), 'hello');
    assert.ok(Array.isArray(resolvedAnchors.get('local_scene')));
    assert.equal(resolvedAnchors.get('local_scene')[0], 7);
    assert.equal(resolvedAnchors.get('local_scene')[1].kind, 'ref');
    const tagAnchor = model.metadata.external.resolvedAnchors.find(a => a.name === 'local_tags');
    assert.equal(tagAnchor.tags.ratio, 7);
    assert.equal(tagAnchor.tags.label, 'ok');

    // Direct StepDocument resolution exposes merged aliases, values, constants, anchors and materialized args.
    const doc = parsePart21(root);
    resolveStepExternalResourcesSync(doc, doc.sourceText, resolveStepLimits(), {
      resources, baseUrl: 'mem/root.stp', externalResourcePolicy: 'error'
    });
    assert.deepEqual(doc.getEntity(2).args, [7, 'hello', 42]);
    assert.equal(doc.valueInstances.get(20), 7);
    assert.equal(doc.constants.get('#CONSTX'), 'hello');
    assert.equal(doc.resolveEntityId(10) !== 10, true);
    assert.deepEqual(doc.getTypeNames(10), ['TRIANGULATED_FACE']);
    assert.equal(doc.resolvedAnchors.find(a => a.name === 'list') ?? null, null);
    assert.ok(doc.externalDocuments.length === 3);

    // Async load recursively fetches external exchange structures relative to the root URL.
    const urls = new Map([
      ['http://x.test/a/root.stp', root],
      ['http://x.test/a/extra.stp', extra],
      ['http://x.test/a/base.stp', base],
      ['http://x.test/a/val.stp', val]
    ]);
    const asyncModel = await new STEPLoader().load('http://x.test/a/root.stp', {
      fetch: async url => ({
        ok: true, status: 200,
        text: async () => urls.get(url),
        arrayBuffer: async () => new TextEncoder().encode(urls.get(url)).buffer
      })
    });
    assertNear(meshArea(asyncModel.meshes[0]), 2, 1e-5, 'async external triangle area');
    assert.equal(asyncModel.metadata.external.fileCount, 3);
    const asyncAnchors = new Map(asyncModel.metadata.external.resolvedAnchors.map(a => [a.name, a.value]));
    assert.equal(asyncAnchors.get('local_value'), 7);

    // options.baseUrl + 相对子路径 url：外部资源必须相对主文件实际 URL（而非 baseUrl 根目录）。
    {
      const fetched = [];
      const cdnFiles = new Map([
        ['https://cdn.test/root/models/root.stp', root],
        ['https://cdn.test/root/models/extra.stp', extra],
        ['https://cdn.test/root/models/base.stp', base],
        ['https://cdn.test/root/models/val.stp', val]
      ]);
      const nestedBaseModel = await new STEPLoader().load('models/root.stp', {
        baseUrl: 'https://cdn.test/root/',
        fetch: async url => {
          fetched.push(url);
          const body = cdnFiles.get(url);
          if (body === undefined) throw new Error(`unexpected fetch ${url}`);
          return {
            ok: true, status: 200,
            text: async () => body,
            arrayBuffer: async () => new TextEncoder().encode(body).buffer
          };
        }
      });
      assertNear(meshArea(nestedBaseModel.meshes[0]), 2, 1e-5, 'nested baseUrl external triangle area');
      assert.equal(nestedBaseModel.metadata.external.fileCount, 3);
      assert.deepEqual([...new Set(fetched)].sort(), [
        'https://cdn.test/root/models/base.stp',
        'https://cdn.test/root/models/extra.stp',
        'https://cdn.test/root/models/root.stp',
        'https://cdn.test/root/models/val.stp'
      ]);
    }

    // Missing/cyclic resource policies and depth/resource/count limits.
    const missingRoot = bareStep(
      'ANCHOR;<lv>=@20;ENDSEC;REFERENCE;@20=<missing.stp#v>;ENDSEC;',
      "#2=SHAPE_REPRESENTATION('r',(),#900);#900=(GEOMETRIC_REPRESENTATION_CONTEXT(3));"
    );
    assert.throws(
      () => new STEPLoader().parse(missingRoot, { resources: { 'other.stp': '' } }),
      err => err instanceof StepError && /外部资源解析失败/.test(err.message) && /missing\.stp/.test(err.message)
    );
    const nullPolicy = new STEPLoader().parse(missingRoot, { resources: { 'other.stp': '' }, externalResourcePolicy: 'null' });
    assert.equal(nullPolicy.metadata.external.resources[0].status, 'null');
    assert.equal(nullPolicy.metadata.external.resolvedAnchors[0].value.kind, 'omitted');
    const keepPolicy = new STEPLoader().parse(missingRoot, { resources: { 'other.stp': '' }, externalResourcePolicy: 'keep' });
    assert.equal(keepPolicy.metadata.external.resources[0].status, 'skipped');
    const cycleA = bareStep('ANCHOR;<x>=<b.stp#y>;ENDSEC;', '');
    const cycleB = bareStep('ANCHOR;<y>=<a.stp#x>;ENDSEC;', '');
    const cycleRoot = bareStep('REFERENCE;#1=<a.stp#x>;ENDSEC;', "#2=SHAPE_REPRESENTATION('r',(),#900);#900=(GEOMETRIC_REPRESENTATION_CONTEXT(3));");
    assert.throws(
      () => new STEPLoader().parse(cycleRoot, { resources: { 'a.stp': cycleA, 'b.stp': cycleB } }),
      err => err instanceof StepError && /循环/.test(err.message)
    );
    const cycleNull = new STEPLoader().parse(cycleRoot, {
      resources: { 'a.stp': cycleA, 'b.stp': cycleB }, externalResourcePolicy: 'null'
    });
    assert.ok(cycleNull.metadata.external.resources.some(r => r.status === 'cycle'));
    assert.throws(
      () => new STEPLoader().parse(cycleRoot, { resources: { 'a.stp': cycleA, 'b.stp': cycleB }, externalMaxDepth: 1 }),
      err => err instanceof StepError && /深度/.test(err.message)
    );
    assert.throws(
      () => new STEPLoader().parse(cycleRoot, { resources: { 'a.stp': cycleA, 'b.stp': cycleB }, externalMaxResources: 1 }),
      err => err instanceof StepError && /数量超过上限/.test(err.message)
    );
  }

  // --- CMS/PKCS#7 signatures: RSA + ECDSA SHA-256, tamper detection, trust policy ---
  {
    const rsaText = readFixture('signed-rsa.stp');
    const rsaCert = readFixture('signed-rsa-cert.pem');
    const rsaModel = new STEPLoader().parse(rsaText, {
      verifySignatures: { trustedCertificates: [rsaCert], requireTrustedCertificate: true }
    });
    assertNear(meshArea(rsaModel.meshes[0]), 0.5, 1e-6, 'signed rsa geometry');
    assert.equal(rsaModel.metadata.signatureCount, 1);
    const rsaRec = rsaModel.metadata.signatures[0];
    assert.equal(rsaRec.status, 'valid');
    assert.equal(rsaRec.verified, true);
    assert.equal(rsaRec.trusted, true);
    assert.equal(rsaRec.parsed, true);
    assert.equal(rsaRec.contentDigestAlgorithm, 'sha256');
    assert.equal(rsaRec.signers[0].digestAlgorithm, 'sha256');
    assert.equal(rsaRec.signers[0].messageDigestMatches, true);
    assert.equal(rsaRec.signers[0].signatureValid, true);
    assert.equal(rsaRec.signers[0].certificateChainTrusted, true);
    assert.equal(rsaRec.signers[0].trustStatus, 'trusted');
    assert.match(rsaRec.signers[0].certificateSubject, /Step Test RSA/);

    const ecdsaText = readFixture('signed-ecdsa.stp');
    const ecdsaCert = readFixture('signed-ecdsa-cert.pem');
    const ecdsaModel = new STEPLoader().parse(ecdsaText, {
      verifySignatures: { trustedCertificates: [ecdsaCert], requireTrustedCertificate: true }
    });
    const ecRec = ecdsaModel.metadata.signatures[0];
    assert.equal(ecRec.status, 'valid');
    assert.equal(ecRec.verified, true);
    assert.equal(ecRec.trusted, true);
    assert.equal(ecRec.contentDigestAlgorithm, 'sha256');
    assert.equal(ecRec.signers[0].signatureAlgorithm, 'ecdsa-with-SHA256');
    assert.equal(ecRec.signers[0].signatureValid, true);
    assert.match(ecRec.signers[0].certificateSubject, /Step Test EC/);

    const chainModel = new STEPLoader().parse(readFixture('signed-rsa-chain.stp'), {
      verifySignatures: {
        trustedCertificates: [readFixture('signed-rsa-chain-ca-cert.pem')],
        requireTrustedCertificate: true
      }
    });
    const chainRec = chainModel.metadata.signatures[0];
    assert.equal(chainRec.status, 'valid');
    assert.equal(chainRec.trusted, true);
    assert.equal(chainRec.signers[0].certificateChain.length, 2);
    assert.match(chainRec.signers[0].certificateChain[0], /Step Test Leaf/);
    assert.match(chainRec.signers[0].certificateChain[1], /Step Test CA/);

    // 证书有效期必须参与验证结论：过期/未生效默认失败，allowExpiredCertificates 才放行。
    for (const [label, signedText, certPem] of [
      ['self-signed', rsaText, rsaCert],
      ['chain', readFixture('signed-rsa-chain.stp'), readFixture('signed-rsa-chain-ca-cert.pem')]
    ]) {
      for (const verificationTime of ['2099-01-01T00:00:00Z', '2000-01-01T00:00:00Z']) {
        assert.throws(
          () => new STEPLoader().parse(signedText, {
            verifySignatures: {
              trustedCertificates: [certPem],
              requireTrustedCertificate: true,
              verificationTime
            }
          }),
          err => err instanceof StepError && /SIGNATURE #1/.test(err.message) && /验证失败/.test(err.message),
          `${label} ${verificationTime} expired certificate must fail by default`
        );
        const recordModel = new STEPLoader().parse(signedText, {
          verifySignatures: {
            trustedCertificates: [certPem],
            requireTrustedCertificate: true,
            verificationTime,
            failurePolicy: 'record'
          }
        });
        const record = recordModel.metadata.signatures[0];
        assert.equal(record.status, 'invalid', `${label} ${verificationTime} status`);
        assert.equal(record.verified, false, `${label} ${verificationTime} verified`);
        assert.equal(record.signers[0].certificateValidAtTime, false, `${label} ${verificationTime} validAtTime`);
        assert.ok(record.signers[0].errors.some(e => /有效期/.test(e)), `${label} ${verificationTime} error message`);
        const allowedModel = new STEPLoader().parse(signedText, {
          verifySignatures: {
            trustedCertificates: [certPem],
            requireTrustedCertificate: true,
            verificationTime,
            allowExpiredCertificates: true
          }
        });
        assert.equal(allowedModel.metadata.signatures[0].status, 'valid', `${label} ${verificationTime} allowExpired status`);
        assert.equal(allowedModel.metadata.signatures[0].trusted, true, `${label} ${verificationTime} allowExpired trusted`);
      }
    }

    const tampered = rsaText.replace('sig test', 'sig tesX');
    assert.throws(
      () => new STEPLoader().parse(tampered, { verifySignatures: true }),
      err => err instanceof StepError && /SIGNATURE #1/.test(err.message)
    );
    const tamperedRecord = new STEPLoader().parse(tampered, { verifySignatures: { failurePolicy: 'record' } });
    assert.equal(tamperedRecord.metadata.signatures[0].status, 'invalid');
    assert.equal(tamperedRecord.metadata.signatures[0].verified, false);
    assert.ok(tamperedRecord.metadata.signatures[0].errors.some(e => /摘要|验证失败/.test(e)));

    const withoutAnchors = new STEPLoader().parse(rsaText, { verifySignatures: true });
    assert.equal(withoutAnchors.metadata.signatures[0].status, 'valid-untrusted');
    assert.equal(withoutAnchors.metadata.signatures[0].verified, true);
    assert.equal(withoutAnchors.metadata.signatures[0].trusted, false);
    assert.throws(
      () => new STEPLoader().parse(rsaText, { verifySignatures: { requireTrustedCertificate: true } }),
      err => err instanceof StepError && /SIGNATURE #1/.test(err.message)
    );
    const directRecords = verifyStepSignatures(parsePart21(rsaText), { trustedCertificates: [rsaCert] });
    assert.equal(directRecords[0].status, 'valid');

    // Unsigned files still load; invalid Base64 is recorded but never blocks without verifySignatures.
    const unsigned = stepText(`#1=COORDINATES_LIST('t',3,((0.,0.,0.),(1.,0.,0.),(0.,1.,0.)));
#2=TRIANGULATED_FACE('t',#1,3,(),$,(),((1,2,3)));#3=TESSELLATED_SHAPE_REPRESENTATION('r',(#2),#900);
${MM_CONTEXT}`);
    assert.equal(new STEPLoader().parse(unsigned).metadata.signatureCount, 0);
  }

  // --- RECTANGULAR_COMPOSITE_SURFACE, CURVE_BOUNDED_SURFACE, OFFSET_CURVE_2D ---
  {
    const compositeText = stepText(`#1=CARTESIAN_POINT('',(0.,0.,0.));#2=DIRECTION('z',(0.,0.,1.));#3=DIRECTION('x',(1.,0.,0.));#4=AXIS2_PLACEMENT_3D('',#1,#2,#3);
#5=PLANE('p1',#4);#6=RECTANGULAR_TRIMMED_SURFACE('t1',#5,0.,1.,0.,1.,.T.,.T.);
#11=CARTESIAN_POINT('',(1.,0.,0.));#12=AXIS2_PLACEMENT_3D('',#11,#2,#3);#13=PLANE('p2',#12);#14=RECTANGULAR_TRIMMED_SURFACE('t2',#13,0.,1.,0.,1.,.T.,.T.);
#20=SURFACE_PATCH('',#6,.CONTINUOUS.,.CONTINUOUS.,.T.,.T.);#21=SURFACE_PATCH('',#14,.CONTINUOUS.,.CONTINUOUS.,.T.,.T.);
#30=RECTANGULAR_COMPOSITE_SURFACE('comp',((#20),(#21)));
#40=CARTESIAN_POINT('',(0.,0.,0.));#41=CARTESIAN_POINT('',(2.,0.,0.));#42=CARTESIAN_POINT('',(2.,1.,0.));#43=CARTESIAN_POINT('',(0.,1.,0.));#44=POLY_LOOP('',(#40,#41,#42,#43));#45=FACE_OUTER_BOUND('',#44,.T.);#46=ADVANCED_FACE('cf',(#45),#30,.T.);#47=SHAPE_REPRESENTATION('rep',(#46),#900);
${MM_CONTEXT}`);
    const compModel = new STEPLoader().parse(compositeText);
    assertModelContract(compModel, 'rectangular-composite');
    assertNear(meshArea(compModel.meshes[0]), 2, 1e-5, 'composite surface area');
    assert.equal(compModel.metadata.limitationCount, 0);

    const cbsText = stepText(`#1=CARTESIAN_POINT('',(0.,0.,0.));#2=DIRECTION('z',(0.,0.,1.));#3=DIRECTION('x',(1.,0.,0.));#4=AXIS2_PLACEMENT_3D('',#1,#2,#3);#5=PLANE('p',#4);
#6=CARTESIAN_POINT('',(0.,0.,0.));#7=AXIS2_PLACEMENT_3D('',#6,#2,#3);#8=CIRCLE('c',#7,1.);
#11=COMPOSITE_CURVE_SEGMENT('',.T.,#8);#12=BOUNDARY_CURVE('b',1,(#11),.F.);#13=CURVE_BOUNDED_SURFACE('cbs',#5,(#12),.F.);
#14=ADVANCED_FACE('f',(),#13,.T.);#15=SHAPE_REPRESENTATION('rep',(#14),#900);
${MM_CONTEXT}`);
    const cbsModel = new STEPLoader().parse(cbsText);
    assertModelContract(cbsModel, 'curve-bounded');
    assertNear(meshArea(cbsModel.meshes[0]), Math.PI, 0.02, 'curve-bounded circle area');
    assert.equal(cbsModel.metadata.limitationCount, 0);

    const cbsOuter = stepText(`#1=CARTESIAN_POINT('',(0.,0.,0.));#2=DIRECTION('z',(0.,0.,1.));#3=DIRECTION('x',(1.,0.,0.));#4=AXIS2_PLACEMENT_3D('',#1,#2,#3);#5=PLANE('p',#4);#6=RECTANGULAR_TRIMMED_SURFACE('t',#5,0.,4.,0.,4.,.T.,.T.);
#10=CARTESIAN_POINT('',(2.,2.,0.));#11=AXIS2_PLACEMENT_3D('',#10,#2,#3);#12=CIRCLE('c',#11,0.5);#13=COMPOSITE_CURVE_SEGMENT('',.T.,#12);#14=BOUNDARY_CURVE('b',1,(#13),.F.);#15=CURVE_BOUNDED_SURFACE('cbs',#6,(#14),.T.);
#16=ADVANCED_FACE('f',(),#15,.T.);#17=SHAPE_REPRESENTATION('rep',(#16),#900);
${MM_CONTEXT}`);
    const cbsOuterModel = new STEPLoader().parse(cbsOuter, { topology: { enabled: false } });
    assertNear(meshArea(cbsOuterModel.meshes[0]), 16 - Math.PI * 0.25, 0.02, 'curve-bounded implicit outer with hole');
    assert.equal(cbsOuterModel.metadata.limitationCount, 0);

    for (const [distance, expectedArea] of [[0.5, Math.PI * 1.5 * 1.5], [-0.5, Math.PI * 2.5 * 2.5]]) {
      const off2d = stepText(`#1=CARTESIAN_POINT('',(0.,0.,0.));#2=DIRECTION('z',(0.,0.,1.));#3=DIRECTION('x',(1.,0.,0.));#4=AXIS2_PLACEMENT_3D('',#1,#2,#3);#5=PLANE('p',#4);
#6=CARTESIAN_POINT('',(0.,0.));#7=DIRECTION('',(1.,0.));#8=AXIS2_PLACEMENT_2D('',#6,#7);#9=CIRCLE('c2',#8,2.);
#10=OFFSET_CURVE_2D('off',#9,${f(distance)},.F.);#11=PCURVE('',#5,#10);#12=COMPOSITE_CURVE_SEGMENT('',.T.,#11);#13=BOUNDARY_CURVE('b',1,(#12),.F.);#14=CURVE_BOUNDED_SURFACE('cbs',#5,(#13),.F.);
#15=ADVANCED_FACE('f',(),#14,.T.);#16=SHAPE_REPRESENTATION('rep',(#15),#900);
${MM_CONTEXT}`);
      const m = new STEPLoader().parse(off2d, { topology: { enabled: false } });
      assertNear(meshArea(m.meshes[0]), expectedArea, 0.05, `OFFSET_CURVE_2D distance ${distance}`);
      assert.equal(m.metadata.limitationCount, 0);
    }

    // OFFSET_SURFACE fold clipping (positive offset beyond local radius on a quadratic paraboloid).
    const controlU = [0, 0.5, 1], controlV = [0, 0.5, 1];
    let nextId = 1;
    const defs = [];
    const cpRows = [];
    for (let i = 0; i < controlU.length; i++) {
      const row = [];
      for (let j = 0; j < controlV.length; j++) {
        row.push(`#${nextId}`);
        defs.push(`#${nextId}=CARTESIAN_POINT('',${pt([controlU[i], controlV[j], (i === 2 ? 1 : 0) + (j === 2 ? 1 : 0)])});`);
        nextId++;
      }
      cpRows.push(row);
    }
    const surfId = nextId++;
    const surfDef = `#${surfId}=B_SPLINE_SURFACE_WITH_KNOTS('q',2,2,(${cpRows.map(r => `(${r.join(',')})`).join(',')}),.UNSPECIFIED.,.F.,.F.,.F.,(3,3),(3,3),(0.,1.),(0.,1.),.UNSPECIFIED.);`;
    const offId = nextId++;
    defs.push(`#${offId}=OFFSET_SURFACE('off',#${surfId},0.6,.T.);`);
    const dOff = 0.6;
    const corners = [[0, 0], [1, 0], [1, 1], [0, 1]].map(([u, v]) => {
      const n = [-2 * u, -2 * v, 1];
      const nl = Math.hypot(...n);
      return [u + dOff * n[0] / nl, v + dOff * n[1] / nl, u * u + v * v + dOff * n[2] / nl];
    });
    const cornerIds = corners.map(c => {
      const id = nextId++;
      defs.push(`#${id}=CARTESIAN_POINT('',${pt(c)});`);
      return id;
    });
    const loopId = nextId++, boundId = nextId++, faceId = nextId++, repId = nextId++;
    defs.push(`#${loopId}=POLY_LOOP('',(${cornerIds.map(i => '#' + i).join(',')}));`);
    defs.push(`#${boundId}=FACE_OUTER_BOUND('',#${loopId},.T.);`);
    defs.push(`#${faceId}=ADVANCED_FACE('fold',(#${boundId}),#${offId},.T.);`);
    defs.push(`#${repId}=SHAPE_REPRESENTATION('rep',(#${faceId}),#900);`);
    const foldModel = new STEPLoader().parse(stepText(defs.join('\n') + '\n' + surfDef + '\n' + MM_CONTEXT), {
      topology: { enabled: false }, tessellation: { maxSubdivisionDepth: 5 }
    });
    assertModelContract(foldModel, 'offset-fold-clip');
    assert.ok(foldModel.meshes[0].faces.length > 0, 'folded offset keeps valid region');
    assert.ok(foldModel.metadata.offsetSelfIntersectionClipped > 0, 'folded offset clips invalid triangles');
    assert.equal(foldModel.metadata.limitationCount, 0);
  }

  // --- UV closed-contour inference, self-intersection repair, off-surface and planar repair ---
  {
    const capZ = 0.5, capR = Math.sqrt(0.75);
    const capBody = `#1=CARTESIAN_POINT('',(0.,0.,0.));#2=DIRECTION('z',(0.,0.,1.));#3=DIRECTION('x',(1.,0.,0.));#4=AXIS2_PLACEMENT_3D('',#1,#2,#3);#5=SPHERICAL_SURFACE('s',#4,1.);
#6=CARTESIAN_POINT('',(0.,0.,${f(capZ)}));#7=AXIS2_PLACEMENT_3D('',#6,#2,#3);#8=CIRCLE('lat',#7,${f(capR)});
#9=CARTESIAN_POINT('',(${f(capR)},0.,${f(capZ)}));#10=VERTEX_POINT('',#9);#11=EDGE_CURVE('e',#10,#10,#8,.T.);#12=ORIENTED_EDGE('',*,*,#11,.T.);#13=EDGE_LOOP('l',(#12));#14=FACE_OUTER_BOUND('',#13,.T.);#15=ADVANCED_FACE('cap',(#14),#5,.T.);#16=SHAPE_REPRESENTATION('rep',(#15),#900);`;
    const capDefault = new STEPLoader().parse(stepText(capBody + '\n' + MM_CONTEXT), { topology: { enabled: false } });
    assertNear(meshArea(capDefault.meshes[0]), Math.PI, 0.03, 'inferred north sphere cap area');
    assert.equal(capDefault.metadata.inferredClosedLoops, 1);
    assert.equal(capDefault.metadata.limitationCount, 0);
    const capSouth = new STEPLoader().parse(stepText(capBody + '\n' + MM_CONTEXT), {
      topology: { enabled: false }, tessellation: { closedLoopSide: 'negative' }
    });
    assertNear(meshArea(capSouth.meshes[0]), 3 * Math.PI, 0.08, 'closedLoopSide negative complement');
    assertNear(meshArea(capSouth.meshes[0]) + meshArea(capDefault.meshes[0]), 4 * Math.PI, 0.1, 'cap sides partition sphere');
    const capReversed = new STEPLoader().parse(
      stepText(capBody.replace("#14=FACE_OUTER_BOUND('',#13,.T.)", "#14=FACE_OUTER_BOUND('',#13,.F.)") + '\n' + MM_CONTEXT),
      { topology: { enabled: false } }
    );
    assertNear(meshArea(capReversed.meshes[0]), 3 * Math.PI, 0.08, 'reversed boundary infers complement');
    const capLarge = new STEPLoader().parse(stepText(capBody + '\n' + MM_CONTEXT), {
      topology: { enabled: false }, tessellation: { closedLoopSide: 'large' }
    });
    assertNear(meshArea(capLarge.meshes[0]), 3 * Math.PI, 0.08, 'closedLoopSide large');

    const v1 = 0.3, v2 = 1.2;
    const r1 = 2 + 0.5 * Math.cos(v1), z1 = 0.5 * Math.sin(v1);
    const r2 = 2 + 0.5 * Math.cos(v2), z2 = 0.5 * Math.sin(v2);
    const torusBody = `#1=CARTESIAN_POINT('',(0.,0.,0.));#2=DIRECTION('z',(0.,0.,1.));#3=DIRECTION('x',(1.,0.,0.));#4=AXIS2_PLACEMENT_3D('',#1,#2,#3);#5=TOROIDAL_SURFACE('t',#4,2.,0.5);
#6=CARTESIAN_POINT('',(0.,0.,${f(z1)}));#7=AXIS2_PLACEMENT_3D('',#6,#2,#3);#8=CIRCLE('c1',#7,${f(r1)});#9=CARTESIAN_POINT('',(${f(r1)},0.,${f(z1)}));#10=VERTEX_POINT('',#9);#11=EDGE_CURVE('e1',#10,#10,#8,.T.);#12=ORIENTED_EDGE('',*,*,#11,.T.);#13=EDGE_LOOP('l1',(#12));#14=FACE_OUTER_BOUND('',#13,.T.);
#15=CARTESIAN_POINT('',(0.,0.,${f(z2)}));#16=AXIS2_PLACEMENT_3D('',#15,#2,#3);#17=CIRCLE('c2',#16,${f(r2)});#18=CARTESIAN_POINT('',(${f(r2)},0.,${f(z2)}));#19=VERTEX_POINT('',#18);#20=EDGE_CURVE('e2',#19,#19,#17,.T.);#21=ORIENTED_EDGE('',*,*,#20,.T.);#22=EDGE_LOOP('l2',(#21));#23=FACE_BOUND('',#22,.T.);
#24=ADVANCED_FACE('band',(#14,#23),#5,.T.);#25=SHAPE_REPRESENTATION('rep',(#24),#900);`;
    const torusModel = new STEPLoader().parse(stepText(torusBody + '\n' + MM_CONTEXT), { topology: { enabled: false } });
    const expectedBand = 2 * Math.PI * 0.5 * (2 * (v2 - v1) + 0.5 * (Math.sin(v2) - Math.sin(v1)));
    assertNear(meshArea(torusModel.meshes[0]), expectedBand, 0.06, 'two closed contours infer torus band');
    assert.equal(torusModel.metadata.inferredClosedLoops, 1);

    const uvBowBody = `#1=CARTESIAN_POINT('',(0.,0.,0.));#2=DIRECTION('z',(0.,0.,1.));#3=DIRECTION('x',(1.,0.,0.));#4=AXIS2_PLACEMENT_3D('',#1,#2,#3);#5=CYLINDRICAL_SURFACE('c',#4,1.);
#10=CARTESIAN_POINT('',(1.,0.,0.));#11=CARTESIAN_POINT('',(-1.,0.,1.));#12=CARTESIAN_POINT('',(-1.,0.,0.));#13=CARTESIAN_POINT('',(1.,0.,1.));
#20=POLY_LOOP('',(#10,#11,#12,#13));#21=FACE_OUTER_BOUND('',#20,.T.);#22=ADVANCED_FACE('f',(#21),#5,.T.);#23=SHAPE_REPRESENTATION('rep',(#22),#900);`;
    const uvBow = new STEPLoader().parse(stepText(uvBowBody + '\n' + MM_CONTEXT), { topology: { enabled: false } });
    assert.ok(uvBow.meshes[0].faces.length > 0, 'self-intersecting UV loop triangulated');
    assert.equal(uvBow.metadata.selfIntersectionRepairs, 1);
    assert.equal(uvBow.metadata.limitationCount, 0);

    const planarBow = new STEPLoader().parse(stepText(`#1=CARTESIAN_POINT('',(0.,0.,0.));#2=DIRECTION('z',(0.,0.,1.));#3=DIRECTION('x',(1.,0.,0.));#4=AXIS2_PLACEMENT_3D('',#1,#2,#3);#5=PLANE('p',#4);
#10=CARTESIAN_POINT('',(0.,0.,0.));#11=CARTESIAN_POINT('',(1.,1.,0.));#12=CARTESIAN_POINT('',(1.,0.,0.));#13=CARTESIAN_POINT('',(0.,1.,0.));#20=POLY_LOOP('',(#10,#11,#12,#13));#21=FACE_OUTER_BOUND('',#20,.T.);#22=FACE_SURFACE('f',(#21),#5,.T.);#23=SHAPE_REPRESENTATION('rep',(#22),#900);
${MM_CONTEXT}`), { topology: { enabled: false } });
    assertNear(meshArea(planarBow.meshes[0]), 0.5, 1e-6, 'planar bowtie repair area');
    assert.equal(planarBow.metadata.selfIntersectionRepairs, 1);
    assert.equal(planarBow.metadata.limitationCount, 0);

    // Off-surface boundary snapping + explicit strict fallback.
    const offBody = `#1=CARTESIAN_POINT('',(0.,0.,0.));#2=DIRECTION('z',(0.,0.,1.));#3=DIRECTION('x',(1.,0.,0.));#4=AXIS2_PLACEMENT_3D('',#1,#2,#3);#5=CYLINDRICAL_SURFACE('c',#4,1.);
#10=CARTESIAN_POINT('',(1.01,0.,0.));#11=CARTESIAN_POINT('',(0.,1.01,0.));#12=CARTESIAN_POINT('',(0.,1.01,1.));#13=CARTESIAN_POINT('',(1.01,0.,1.));
#20=POLY_LOOP('',(#10,#11,#12,#13));#21=FACE_OUTER_BOUND('',#20,.T.);#22=ADVANCED_FACE('off',(#21),#5,.T.);#23=SHAPE_REPRESENTATION('rep',(#22),#900);`;
    const repaired = new STEPLoader().parse(stepText(offBody + '\n' + MM_CONTEXT), { topology: { enabled: false } });
    assertModelContract(repaired, 'off-surface-repaired');
    assertNear(meshArea(repaired.meshes[0]), Math.PI / 2, 0.03, 'snapped off-surface panel area');
    assert.ok(repaired.metadata.boundaryProjectionRepairs >= 4);
    assert.equal(repaired.metadata.limitationCount, 0);
    const strictOff = new STEPLoader().parse(stepText(offBody + '\n' + MM_CONTEXT), {
      tessellation: { repairOffSurfaceBoundaries: false }
    });
    assert.ok(strictOff.metadata.limitations.some(l => l.type === 'UNSUPPORTED_SURFACE'));
    assert.ok(strictOff.meshes.some(m => m.type === 'line' && m.lines.length > 0));

    // Non-coplanar planar FACE_SURFACE boundary is projected to its best-fit plane by default.
    const nonPlanar = new STEPLoader().parse(stepText(`#1=CARTESIAN_POINT('',(0.,0.,0.));#2=DIRECTION('z',(0.,0.,1.));#3=DIRECTION('x',(1.,0.,0.));#4=AXIS2_PLACEMENT_3D('',#1,#2,#3);#5=PLANE('p',#4);
#10=CARTESIAN_POINT('',(0.,0.,0.));#11=CARTESIAN_POINT('',(1.,0.,0.));#12=CARTESIAN_POINT('',(1.,1.,0.05));#13=CARTESIAN_POINT('',(0.,1.,0.));#20=POLY_LOOP('',(#10,#11,#12,#13));#21=FACE_OUTER_BOUND('',#20,.T.);#22=ADVANCED_FACE('np',(#21),#5,.T.);#23=SHAPE_REPRESENTATION('rep',(#22),#900);` + '\n' + MM_CONTEXT));
    assert.ok(nonPlanar.meshes[0].faces.length > 0, 'non-planar boundary projected and triangulated');
    assert.equal(nonPlanar.metadata.planarFaceRepairs, 1);
    assert.equal(nonPlanar.metadata.limitationCount, 0);
  }

  // --- B-rep topology repair: T-junction, non-manifold edge, winding, self-intersection ---
  {
    const polyFaceDefs = (startId, points) => {
      const [p0, p1, p2] = points;
      let s = `#${startId}=CARTESIAN_POINT('',(0.,0.,0.));#${startId + 1}=DIRECTION('z',(0.,0.,1.));#${startId + 2}=DIRECTION('x',(1.,0.,0.));#${startId + 3}=AXIS2_PLACEMENT_3D('',#${startId},#${startId + 1},#${startId + 2});#${startId + 4}=PLANE('p',#${startId + 3});`;
      const cp = [];
      let id = startId + 5;
      for (const p of points) { s += `#${id}=CARTESIAN_POINT('',${pt(p)});`; cp.push(id++); }
      s += `#${id}=POLY_LOOP('',(${cp.map(i => '#' + i).join(',')}));#${id + 1}=FACE_OUTER_BOUND('',#${id},.T.);#${id + 2}=ADVANCED_FACE('f',(#${id + 1}),#${startId + 4},.T.);`;
      return { text: s, faceId: id + 2, next: id + 3 };
    };
    {
      const a = polyFaceDefs(10, [[0, 0, 0], [2, 0, 0], [0, 2, 0]]);
      const b = polyFaceDefs(a.next + 20, [[0, 0, 0], [1, 0, 0], [0, -1, 0]]);
      const m = new STEPLoader().parse(stepText(a.text + b.text + `#500=FACE_BASED_SURFACE_MODEL('m',(#${a.faceId},#${b.faceId}));#501=SHAPE_REPRESENTATION('rep',(#500),#900);\n${MM_CONTEXT}`));
      assert.equal(m.meshes[0].faces.length, 3);
      assert.equal(m.metadata.topology.tJunctionsSplit, 1);
      assert.equal(m.metadata.limitationCount, 0);
    }
    {
      let body = '';
      const faces = [];
      let id = 10;
      const tris = [[[0, 0, 0], [1, 0, 0], [0, 1, 0]], [[0, 0, 0], [1, 0, 0], [0, 0, 1]], [[0, 0, 0], [1, 0, 0], [0, -1, 0]]];
      for (const tri of tris) { const f = polyFaceDefs(id, tri); body += f.text; faces.push(f.faceId); id = f.next + 25; }
      const m = new STEPLoader().parse(stepText(body + `#500=FACE_BASED_SURFACE_MODEL('m',(${faces.map(i => '#' + i).join(',')}));#501=SHAPE_REPRESENTATION('rep',(#500),#900);\n${MM_CONTEXT}`));
      assert.ok(m.metadata.topology.nonManifoldEdgesDetected >= 1);
      assert.ok(m.metadata.topology.nonManifoldEdgesRepaired >= 1);
      assert.equal(m.metadata.limitationCount, 0);
    }
    {
      const a = polyFaceDefs(10, [[0, 0, 0], [2, 0, 0], [1, 1, 0]]);
      const b = polyFaceDefs(a.next + 20, [[0, 0, 0], [2, 0, 0], [1, -1, 0]]);
      const m = new STEPLoader().parse(stepText(a.text + b.text + `#500=FACE_BASED_SURFACE_MODEL('m',(#${a.faceId},#${b.faceId}));#501=SHAPE_REPRESENTATION('rep',(#500),#900);\n${MM_CONTEXT}`));
      assert.ok(m.metadata.topology.facesFlipped >= 1);
      assert.equal(m.metadata.limitationCount, 0);
    }
    {
      // Two closed overlapping cubes in one shell: voxel self-intersection repair yields closed regular mesh.
      const localCube = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]];
      const allPts = [...localCube, ...localCube.map(p => [p[0] + 0.5, p[1] + 0.3, p[2] + 0.2])];
      const triIdx = [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [2, 3, 7], [2, 7, 6], [0, 4, 7], [0, 7, 3], [1, 2, 6], [1, 6, 5]];
      const allTris = [...triIdx, ...triIdx.map(t => t.map(i => i + 8))].map(t => `(${t.map(i => i + 1).join(',')})`).join(',');
      const selfBody = `#1=COORDINATES_LIST('all',16,(${allPts.map(pt).join(',')}));#2=TRIANGULATED_FACE('f',#1,16,(),$,(),(${allTris}));#3=TESSELLATED_SHELL('s',(#2),$);#4=TESSELLATED_SOLID('self',#3,());#5=SHAPE_REPRESENTATION('rep',(#4),#900);\n${MM_CONTEXT}`;
      const detectedOnly = new STEPLoader().parse(stepText(selfBody), { topology: { repairSelfIntersections: false } });
      assert.ok(detectedOnly.metadata.topology.selfIntersectionsDetected > 0);
      assert.equal(detectedOnly.metadata.topology.selfIntersectionsRepaired, 0);
      const repaired = new STEPLoader().parse(stepText(selfBody), {
        topology: { repairSelfIntersections: true, selfIntersectionResolution: 10 },
        limits: { maxTriangles: 5_000_000 }
      });
      assertModelContract(repaired, 'voxel-self-intersection-repaired');
      assert.equal(repaired.metadata.topology.selfIntersectionsRepaired, 1);
      const repairedMesh = repaired.meshes[0];
      assert.ok(repairedMesh.faces.length > 100);
      const edgeUse = new Map();
      for (const face of repairedMesh.faces) {
        const v = Array.from(face.vertexIndices);
        for (let e = 0; e < 3; e++) {
          const key = v[e] < v[(e + 1) % 3] ? `${v[e]},${v[(e + 1) % 3]}` : `${v[(e + 1) % 3]},${v[e]}`;
          edgeUse.set(key, (edgeUse.get(key) ?? 0) + 1);
        }
      }
      assert.equal([...edgeUse.values()].every(c => c === 2), true, 'voxel repair produces a closed manifold mesh');
      const volume = computeSignedVolume({ meshes: [repairedMesh] });
      assert.ok(volume > 1.0 && volume < 2.2, `voxel union volume in plausible range (${volume})`);
    }
  }

  // --- Global solid booleans on tessellated solids and assembly representation selectors ---
  {
    const cubePts = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]];
    const triIdx = [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [2, 3, 7], [2, 7, 6], [0, 4, 7], [0, 7, 3], [1, 2, 6], [1, 6, 5]].map(t => `(${t.map(i => i + 1).join(',')})`).join(',');
    const boolBody = `#1=COORDINATES_LIST('A',8,(${cubePts.map(pt).join(',')}));#2=TRIANGULATED_FACE('fA',#1,8,(),$,(),(${triIdx}));#3=TESSELLATED_SHELL('sA',(#2),$);#10=TESSELLATED_SOLID('A',#3,());
#11=COORDINATES_LIST('B',8,(${cubePts.map(p => pt([p[0] + 0.5, p[1], p[2]])).join(',')}));#12=TRIANGULATED_FACE('fB',#11,8,(),$,(),(${triIdx}));#13=TESSELLATED_SHELL('sB',(#12),$);#20=TESSELLATED_SOLID('B',#13,());
#30=SHAPE_REPRESENTATION('rep',(#10,#20),#900);\n${MM_CONTEXT}`;
    for (const [operation, expectedVolume] of [['union', 1.5], ['intersection', 0.5], ['difference', 0.5]]) {
      const m = new STEPLoader().parse(stepText(boolBody), {
        topology: { booleanOperations: [{ operation, a: 10, b: 20, resultName: `res_${operation}` }] }
      });
      assertModelContract(m, `boolean-${operation}`);
      assert.equal(m.meshes.length, 1);
      assert.equal(m.meshes[0].name, `res_${operation}`);
      assertNear(computeSignedVolume(m), expectedVolume, 1e-4, `boolean ${operation} volume`);
      assert.equal(m.metadata.topology.booleanOperations[0].status, 'applied');
      assert.equal(m.metadata.limitationCount, 0);
    }
    const repBody = boolBody.replace(
      '#30=SHAPE_REPRESENTATION(\'rep\',(#10,#20),#900);',
      '#30=SHAPE_REPRESENTATION(\'repA\',(#10),#900);#31=SHAPE_REPRESENTATION(\'repB\',(#20),#900);'
    );
    const assemblyBool = new STEPLoader().parse(stepText(repBody), {
      topology: { booleanOperations: [{ operation: 'union', a: { representationId: 30 }, b: { representationId: 31 }, resultName: 'assemUnion' }] }
    });
    assertNear(computeSignedVolume(assemblyBool), 1.5, 1e-4, 'assembly representation boolean volume');
    assert.equal(assemblyBool.meshes[0].name, 'assemUnion');

    // B-rep-derived mesh boolean directly through the exported helper.
    const brepModel = new STEPLoader().parse(readFixture('faceted-brep-cube.stp'));
    const meshA = brepModel.meshes[0];
    const shiftedVerts = new Float32Array(meshA.vertices);
    for (let i = 0; i < shiftedVerts.length; i += 4) shiftedVerts[i] += 0.5;
    const meshB = { ...meshA, vertices: shiftedVerts };
    const unionBrep = stepMeshBoolean(meshA, meshB, 'union', 'unionBrep');
    assertNear(computeSignedVolume({ meshes: [unionBrep] }), 1.5, 1e-4, 'B-rep mesh boolean union volume');
  }

  // --- Unit scaling options ---
  {
    const assemblyText = readFixture('assembly-mapped.stp');
    const base = new STEPLoader().parse(assemblyText);
    const baseBounds = computeBounds(base);
    assert.equal(base.metadata.unitApplication.applied, false);
    assert.equal(base.metadata.unitApplication.scaleFactor, 1);
    assert.equal(base.metadata.unitScaleToMm, 25.4);
    const mm = new STEPLoader().parse(assemblyText, { applyUnits: true });
    const mmBounds = computeBounds(mm);
    assertNear(mmBounds.min[0], baseBounds.min[0] * 25.4, 1e-4, 'applyUnits mm min x');
    assertNear(mmBounds.max[1], baseBounds.max[1] * 25.4, 1e-4, 'applyUnits mm max y');
    assert.equal(mm.metadata.unitApplication.applied, true);
    assert.equal(mm.metadata.unitApplication.sourceUnit, 'inch');
    assert.equal(mm.metadata.unitApplication.targetUnit, 'mm');
    assert.equal(mm.metadata.unitApplication.sourceScaleToMm, 25.4);
    assert.equal(mm.metadata.unitApplication.targetScaleToMm, 1);
    assert.equal(mm.metadata.unitApplication.scaleFactor, 25.4);
    assert.equal(mm.metadata.appliedUnitScale, 25.4);
    const metres = new STEPLoader().parse(assemblyText, { applyUnits: true, targetUnit: 'm' });
    const metreBounds = computeBounds(metres);
    assertNear(metreBounds.min[0], baseBounds.min[0] * 0.0254, 1e-6, 'applyUnits m min x');
    assert.equal(metres.metadata.unitApplication.targetUnit, 'm');
    assert.equal(metres.metadata.unitApplication.scaleFactor, 0.0254);
    const explicit = new STEPLoader().parse(assemblyText, { unitScale: 2 });
    const explicitBounds = computeBounds(explicit);
    assertNear(explicitBounds.min[0], baseBounds.min[0] * 2, 1e-5, 'explicit unitScale');
    assert.equal(explicit.metadata.unitApplication.unitScaleExplicit, true);
    assert.equal(explicit.metadata.unitApplication.scaleFactor, 2);
    assert.throws(() => new STEPLoader().parse(assemblyText, { applyUnits: true, targetUnit: 'parsecs' }), RangeError);
    assert.throws(() => new STEPLoader().parse(assemblyText, { unitScale: 0 }), RangeError);
    assert.throws(() => new STEPLoader().parse(assemblyText, { unitScale: -1 }), RangeError);
  }

  // --- Rich presentation styling: embedded/external textures, reflectance, hatching ---
  {
    const pngDataUri = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lA5rWQAAAABJRU5ErkJggg==';
    const styled = stepText(`#1=CARTESIAN_POINT('',(0.,0.,0.));#2=DIRECTION('z',(0.,0.,1.));#3=DIRECTION('x',(1.,0.,0.));#4=AXIS2_PLACEMENT_3D('',#1,#2,#3);#5=PLANE('p',#4);
#10=CARTESIAN_POINT('',(0.,0.,0.));#11=CARTESIAN_POINT('',(1.,0.,0.));#12=CARTESIAN_POINT('',(1.,1.,0.));#13=CARTESIAN_POINT('',(0.,1.,0.));#14=POLY_LOOP('',(#10,#11,#12,#13));#15=FACE_OUTER_BOUND('',#14,.T.);#16=ADVANCED_FACE('f',(#15),#5,.T.);
#20=COLOUR_RGB('main',0.2,0.4,0.6);#21=COLOUR_RGB('spec',1.,0.8,0.2);
#22=SURFACE_STYLE_REFLECTANCE_AMBIENT_DIFFUSE_SPECULAR(0.2,0.7,0.5,40.,#21);
#23=SURFACE_STYLE_RENDERING_WITH_PROPERTIES(.NORMAL_SHADING.,#20,(#22));
#24=HATCHING(1,0.5,0.785398,0.1);
#30=DIRECTION('hd',(1.,0.,0.));#31=VECTOR('hv',#30,0.5);#32=ONE_DIRECTION_REPEAT_FACTOR('',#31);
#33=CURVE_STYLE('',$,0.1,#21);#34=FILL_AREA_STYLE_HATCHING('',#33,#32,$,$,0.6);
#25=TEXTURE_IMAGE('embedded','${pngDataUri}','PNG',1,1);
#26=FILL_AREA_STYLE_TEXTURE('tex',#25);
#27=FILL_AREA_STYLE('',(#24,#34,#26,#23));#28=SURFACE_STYLE_FILL_AREA(#27);#29=SURFACE_SIDE_STYLE('',(#28));#210=SURFACE_STYLE_USAGE(.BOTH.,#29);#211=PRESENTATION_STYLE_ASSIGNMENT((#210));#212=STYLED_ITEM('s',(#211),#16);
#213=SHAPE_REPRESENTATION('rep',(#16),#900);
${MM_CONTEXT}`);
    const styledModel = new STEPLoader().parse(styled);
    assertModelContract(styledModel, 'rich-style');
    assert.equal(styledModel.metadata.styles.length, 1);
    const rec = styledModel.metadata.styles[0];
    assert.equal(rec.applied, true);
    assert.equal(rec.textureEmbedded, true);
    assert.equal(rec.textureFile, 'embedded_texture_25.png');
    assert.equal(rec.textureFormat, 'PNG');
    assert.equal(rec.textureByteLength, 70);
    assert.equal(rec.textureWidth, 1);
    assert.equal(rec.textureHeight, 1);
    assert.match(rec.textureSource, /^data:image\/png/);
    assert.equal(rec.reflectance.ambientReflectance, 0.2);
    assert.equal(rec.reflectance.diffuseReflectance, 0.7);
    assert.equal(rec.reflectance.specularReflectance, 0.5);
    assert.equal(rec.reflectance.specularExponent, 40);
    assert.deepEqual(rec.reflectance.specularColour, [1, 0.8, 0.2]);
    assert.equal(rec.patternCount, 2);
    assert.ok(rec.hatching.some(h => h.type === 'HATCHING' && h.spacing === 0.5 && h.angle === 0.785398));
    const hatchPattern = rec.hatching.find(h => h.type === 'FILL_AREA_STYLE_HATCHING');
    assert.ok(hatchPattern);
    assertNear(hatchPattern.spacing, 0.5, 1e-6);
    assertNear(hatchPattern.angle, 0.6, 1e-6);
    const material = styledModel.materials[rec.material];
    assert.ok(material.diffuseMap);
    assert.ok(material.diffuseMap.embeddedContent instanceof Uint8Array);
    assert.equal(material.diffuseMap.embeddedContent.length, 70);
    assert.equal(material.diffuseMap.textureType, 'png');
    assert.ok(material.textures.some(t => t.textureUse === 'reflection'));
    assert.ok(material.reflectionMap);
    assertNear(material.specularFactor, 0.5, 1e-9);
    assertNear(material.reflectionFactor, 0.5, 1e-9);
    assertNear(material.specularExponent, 40, 1e-9);
    assertNear(material.ambientFactor, 0.2, 1e-9);
    assertNear(material.diffuseFactor, 0.7, 1e-9);
    assertVecClose([material.specular.x, material.specular.y, material.specular.z], [1, 0.8, 0.2], 1e-6, 'specular colour');
    assert.equal(material.fillPatterns.length, 2);
    assert.ok(material.hatching.length >= 1);
    const styledMesh = styledModel.meshes[0];
    assert.ok(styledMesh.textureCoordinates && styledMesh.textureCoordinates.length === 12, 'B-rep planar face gets UVs when textured');
    assert.equal(styledMesh.faces[0].textureIndices.length, 3);
    assert.equal(styledModel.metadata.limitationCount, 0);

    // External image resource loading in parse() (sync resources) and load() (async fetch).
    const extTex = stepText(`#1=CARTESIAN_POINT('',(0.,0.,0.));#2=DIRECTION('z',(0.,0.,1.));#3=DIRECTION('x',(1.,0.,0.));#4=AXIS2_PLACEMENT_3D('',#1,#2,#3);#5=PLANE('p',#4);
#10=CARTESIAN_POINT('',(0.,0.,0.));#11=CARTESIAN_POINT('',(1.,0.,0.));#12=CARTESIAN_POINT('',(1.,1.,0.));#13=CARTESIAN_POINT('',(0.,1.,0.));#14=POLY_LOOP('',(#10,#11,#12,#13));#15=FACE_OUTER_BOUND('',#14,.T.);#16=ADVANCED_FACE('f',(#15),#5,.T.);
#20=TEXTURE_IMAGE('wall.png','wall.png','PNG');#21=FILL_AREA_STYLE_TEXTURE('tex',#20);#22=FILL_AREA_STYLE('',(#21));#23=SURFACE_STYLE_FILL_AREA(#22);#24=SURFACE_SIDE_STYLE('',(#23));#25=SURFACE_STYLE_USAGE(.BOTH.,#24);#26=PRESENTATION_STYLE_ASSIGNMENT((#25));#27=STYLED_ITEM('s',(#26),#16);#28=SHAPE_REPRESENTATION('rep',(#16),#900);
${MM_CONTEXT}`);
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
    const syncTex = new STEPLoader().parse(extTex, { resources: { 'wall.png': pngBytes } });
    assert.equal(syncTex.metadata.styles[0].textureEmbedded, true);
    assert.equal(syncTex.metadata.styles[0].textureSource, 'wall.png');
    assert.equal(syncTex.materials[syncTex.metadata.styles[0].material].diffuseMap.embeddedContent.length, 12);
    const asyncTex = await new STEPLoader().load('http://x.test/a/tex.stp', {
      fetch: async url => url.endsWith('.stp')
        ? { ok: true, arrayBuffer: async () => new TextEncoder().encode(extTex).buffer, text: async () => extTex }
        : { ok: true, arrayBuffer: async () => pngBytes.buffer }
    });
    assert.equal(asyncTex.metadata.styles[0].textureEmbedded, true);
    assert.equal(asyncTex.materials[asyncTex.metadata.styles[0].material].diffuseMap.embeddedContent.length, 12);
  }

  // --- New tessellation option validation ---
  const optionText = stepText(`#1=COORDINATES_LIST('t',3,((0.,0.,0.),(1.,0.,0.),(0.,1.,0.)));
#2=TRIANGULATED_FACE('t',#1,3,(),$,(),((1,2,3)));#3=TESSELLATED_SHAPE_REPRESENTATION('r',(#2),#900);
${MM_CONTEXT}`);
  assert.throws(() => new STEPLoader().parse(optionText, { tessellation: { boundaryTolerance: 0 } }), RangeError);
  assert.throws(() => new STEPLoader().parse(optionText, { tessellation: { boundaryTolerance: 2 } }), RangeError);
  assert.throws(() => new STEPLoader().parse(optionText, { tessellation: { closedLoopSide: 'maybe' } }), RangeError);
  assert.throws(() => new STEPLoader().parse(optionText, { tessellation: { repairOffSurfaceBoundaries: 'yes' } }), RangeError);
  assert.doesNotThrow(() => new STEPLoader().parse(optionText, { tessellation: { boundaryTolerance: 0.01, closedLoopSide: 'infer' } }));
  assert.throws(() => new STEPLoader().parse(optionText, { topology: { booleanOperations: [{ operation: 'xor', a: 1, b: 2 }] } }), /operation|union/);
  assert.throws(() => new STEPLoader().parse(optionText, { topology: { booleanOperations: [{ operation: 'union', a: 999, b: 998 }] } }), /操作数/);
}

console.log('ALL STEP TESTS PASSED');
