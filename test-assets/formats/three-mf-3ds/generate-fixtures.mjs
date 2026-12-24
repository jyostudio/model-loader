// Regenerates the checked-in synthetic fixtures:
//   node test-assets/formats/three-mf-3ds/generate-fixtures.mjs
// Outputs: assembly-inch.3mf, fallback-centimeter.3mf, scene.3ds
import { deflateRawSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT_DIR = dirname(fileURLToPath(import.meta.url));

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

export function makeZip(entries, { compress = true } = {}) {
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
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x5b21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, name, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x5b21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);

    offset += local.length + name.length + payload.length;
  }
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

const CONTENT_TYPES = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
  '  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml" />',
  '  <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml" />',
  '</Types>'
].join('\n');

const ROOT_RELS = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
  '  <Relationship Id="rId1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/Models/custom-assembly.model" />',
  '</Relationships>'
].join('\n');

const ASSEMBLY_MODEL = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<model unit="inch" xml:lang="en-US"',
  '  xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"',
  '  xmlns:m="http://schemas.microsoft.com/3dmanufacturing/material/2015/02"',
  '  xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06"',
  '  requiredextensions="p">',
  '  <metadata name="Title">3MF Assembly Fixture</metadata>',
  '  <metadata name="Designer">JY Studio QA</metadata>',
  '  <metadata name="Description">Nested transforms, colors and production extension</metadata>',
  '  <metadata name="CreationDate">2026-12-23</metadata>',
  '  <metadata name="x:VendorNote" xmlns:x="urn:example:vendor">vendor-value</metadata>',
  '  <resources>',
  '    <basematerials id="10">',
  '      <base name="Red PLA" displaycolor="#FF0000" />',
  '      <base name="Blue Glass" displaycolor="#0000FF80" />',
  '    </basematerials>',
  '    <m:colorgroup id="20">',
  '      <m:color color="#00FF00FF" />',
  '      <m:color color="#FFFF0080" />',
  '      <m:color color="#FF00FFFF" />',
  '    </m:colorgroup>',
  '    <object id="1" name="BasePart" type="surface" pid="10" pindex="0">',
  '      <mesh>',
  '        <vertices>',
  '          <vertex x="1" y="0" z="0" />',
  '          <vertex x="0" y="1" z="0" />',
  '          <vertex x="0" y="0" z="1" />',
  '        </vertices>',
  '        <triangles>',
  '          <triangle v1="0" v2="2" v3="1" />',
  '        </triangles>',
  '      </mesh>',
  '    </object>',
  '    <object id="2" name="InsertPart" type="surface" pid="20" pindex="2">',
  '      <mesh>',
  '        <vertices>',
  '          <vertex x="0" y="0" z="0" />',
  '          <vertex x="1" y="0" z="0" />',
  '          <vertex x="0" y="1" z="0" />',
  '        </vertices>',
  '        <triangles>',
  '          <triangle v1="0" v2="1" v3="2" p1="2" p2="0" p3="1" />',
  '          <triangle v1="0" v2="2" v3="1" pid="10" p1="1" p2="1" p3="1" />',
  '        </triangles>',
  '      </mesh>',
  '    </object>',
  '    <object id="3" name="SubAssembly">',
  '      <components>',
  '        <component objectid="1" transform="0 1 0 -1 0 0 0 0 1 1 2 0" />',
  '        <component objectid="2" transform="2 0 0 0 3 0 0 0 1 0 0 5" />',
  '      </components>',
  '    </object>',
  '    <object id="4" name="RootAssembly">',
  '      <components>',
  '        <component objectid="3" transform="1 0 0 0 1 0 0 0 1 10 20 30" />',
  '        <component objectid="5" path="/3D/Objects/insert.model" transform="2 0 0 0 2 0 0 0 2 0 0 1" />',
  '      </components>',
  '    </object>',
  '    <object id="6" name="UnusedPart" type="surface">',
  '      <mesh>',
  '        <vertices>',
  '          <vertex x="0" y="0" z="0" />',
  '          <vertex x="1" y="0" z="0" />',
  '          <vertex x="0" y="1" z="0" />',
  '        </vertices>',
  '        <triangles><triangle v1="0" v2="1" v3="2" /></triangles>',
  '      </mesh>',
  '    </object>',
  '  </resources>',
  '  <build>',
  '    <item objectid="4" transform="0 1 0 -1 0 0 0 0 1 100 200 300" />',
  '    <item objectid="4" transform="1 0 0 0 1 0 0 0 1 5 6 7" />',
  '  </build>',
  '</model>'
].join('\n');

const EXTERNAL_MODEL = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<model unit="inch" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">',
  '  <resources>',
  '    <basematerials id="1">',
  '      <base name="Green Matte" displaycolor="#00FF0080" />',
  '    </basematerials>',
  '    <object id="5" name="DetachedWedge" type="surface" pid="1" pindex="0">',
  '      <mesh>',
  '        <vertices>',
  '          <vertex x="1" y="0" z="0" />',
  '          <vertex x="1" y="1" z="0" />',
  '          <vertex x="1" y="0" z="1" />',
  '        </vertices>',
  '        <triangles><triangle v1="0" v2="1" v3="2" /></triangles>',
  '      </mesh>',
  '    </object>',
  '  </resources>',
  '</model>'
].join('\n');

const FALLBACK_MODEL = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<model unit="centimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">',
  '  <metadata name="Title">Centimeter Fallback</metadata>',
  '  <resources>',
  '    <basematerials id="10"><base name="Cyan" displaycolor="#00FFFFFF" /></basematerials>',
  '    <object id="2" name="Tri" type="surface" pid="10" pindex="0">',
  '      <mesh>',
  '        <vertices>',
  '          <vertex x="2" y="3" z="4" />',
  '          <vertex x="5" y="6" z="7" />',
  '          <vertex x="8" y="9" z="10" />',
  '        </vertices>',
  '        <triangles><triangle v1="0" v2="1" v3="2" /></triangles>',
  '      </mesh>',
  '    </object>',
  '  </resources>',
  '  <build><item objectid="2" /></build>',
  '</model>'
].join('\n');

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

function f32(values) {
  const b = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => b.writeFloatLE(value, index * 4));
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

const colorFloat = (r, g, b) => chunk(0x0010, f32([r, g, b]));
const colorBytes = (r, g, b) => chunk(0x0011, Buffer.from([r, g, b]));
const linearColorFloat = (r, g, b) => chunk(0x0013, f32([r, g, b]));
const percentInt = value => chunk(0x0030, u16(value));
const percentFloat = value => chunk(0x0031, f32([value]));

function vertices(values) {
  return chunk(0x4110, u16(values.length), f32(values.flat()));
}

function faces(list, subchunks = []) {
  return chunk(0x4120, u16(list.length), ...list.map(face => Buffer.concat(face.map(u16))), ...subchunks);
}

function materialChunkPaint() {
  const tex = chunk(
    0xa200,
    chunk(0xa300, cstr('paint.png')),
    chunk(0xa351, u16(0x0010)),
    chunk(0xa353, f32([0.25])),
    chunk(0xa354, f32([2.0])),
    chunk(0xa356, f32([0.5])),
    chunk(0xa358, f32([0.1])),
    chunk(0xa35a, f32([0.2])),
    chunk(0xa35c, f32([0.3])),
    percentInt(90)
  );
  return chunk(
    0xafff,
    chunk(0xa000, cstr('Paint')),
    chunk(0xa010, colorBytes(10, 20, 30)),
    chunk(0xa020, colorFloat(0.25, 0.5, 0.75)),
    chunk(0xa030, linearColorFloat(0.1, 0.2, 0.3)),
    chunk(0xa080, colorFloat(0.4, 0.05, 0.0)),
    chunk(0xa040, percentInt(42)),
    chunk(0xa050, percentFloat(0.25)),
    chunk(0xa084, percentFloat(0.5)),
    tex
  );
}

function materialChunkGlass() {
  return chunk(
    0xafff,
    chunk(0xa000, cstr('GlassByte')),
    chunk(0xa020, colorBytes(255, 128, 0)),
    chunk(0xa050, percentInt(50))
  );
}

function build3dsEditor() {
  const boxVertices = [
    [0, 0, 0],
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1]
  ];
  const boxUVs = [
    [0, 0],
    [1, 0],
    [0, 1],
    [0.25, 0.75]
  ];
  const boxMatrix = [
    0, 1, 0,
    -1, 0, 0,
    0, 0, 2,
    10, 20, 30
  ];
  const boxFaces = faces(
    [
      [0, 1, 2, 0x0007],
      [0, 1, 3, 0x0006]
    ],
    [
      chunk(0x4130, cstr('Paint'), u16(1), u16(0)),
      chunk(0x4130, cstr('GlassByte'), u16(1), u16(1)),
      chunk(0x4150, u32(0b101), u32(0))
    ]
  );
  const boxMesh = chunk(
    0x4100,
    vertices(boxVertices),
    chunk(0x4140, u16(boxUVs.length), f32(boxUVs.flat())),
    chunk(0x4160, f32(boxMatrix)),
    chunk(0x4165, Buffer.from([7])),
    chunk(0x9999, Buffer.from('ignore-me-123')),
    boxFaces,
    chunk(0x8888, Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]))
  );
  const boxObject = chunk(0x4000, cstr('Box'), boxMesh);

  const identityVertices = [
    [0, 0, 0],
    [1, 0, 0],
    [0, 1, 0]
  ];
  const identityUVs = [
    [0, 0],
    [1, 1]
  ];
  const nearIdentityMatrix = [
    1, 0, 0,
    0, 1, 0,
    0, 0, 1,
    4e-8, -2e-8, 1e-8
  ];
  const identityMesh = chunk(
    0x4100,
    vertices(identityVertices),
    chunk(0x4140, u16(identityUVs.length), f32(identityUVs.flat())),
    chunk(0x4160, f32(nearIdentityMatrix)),
    chunk(0x4165, Buffer.from([3])),
    faces([[0, 1, 2, 0x0007]])
  );
  const identityObject = chunk(0x4000, cstr('IdentityTri'), identityMesh);

  return chunk(
    0x3d3d,
    materialChunkPaint(),
    materialChunkGlass(),
    chunk(0x7777, Buffer.from('skip-unknown-editor-payload')),
    boxObject,
    identityObject
  );
}

function build3ds() {
  const editor = build3dsEditor();
  const keyframer = chunk(0xb000, chunk(0xb008, u32(0), u32(10)));
  return chunk(
    0x4d4d,
    chunk(0x0002, u32(4)),
    editor,
    keyframer,
    chunk(0x6666, Buffer.from('skip-main-chunk'))
  );
}

function build3dsNoKeyframer() {
  return chunk(
    0x4d4d,
    chunk(0x0002, u32(4)),
    build3dsEditor(),
    chunk(0x6666, Buffer.from('skip-main-chunk'))
  );
}

// ---------------------------------------------------------------------------
// Keyframer fixtures
// ---------------------------------------------------------------------------

function kfHeader(revision, name, frames) {
  return chunk(0xb00a, u16(revision), cstr(name), u32(frames));
}

function kfSegment(start, end) {
  return chunk(0xb008, u32(start), u32(end));
}

function kfCurrentTime(frame) {
  return chunk(0xb009, u32(frame));
}

/**
 * keys: [{ frame, tcbFlags?, tcb?: [tension, continuity, bias, easeTo, easeFrom], value: Buffer }]
 */
function kfTrack(id, keys, flags = 0) {
  const parts = [u16(flags), u32(0), u32(0), u32(keys.length)];
  for (const key of keys) {
    parts.push(u32(key.frame));
    const tcbFlags = key.tcbFlags ?? 0;
    parts.push(u16(tcbFlags));
    const tcb = key.tcb ?? [0, 0, 0, 0, 0];
    for (let bit = 0; bit < 5; bit++) {
      if ((tcbFlags & (1 << bit)) !== 0) parts.push(f32([tcb[bit] ?? 0]));
    }
    parts.push(key.value ?? Buffer.alloc(0));
  }
  return chunk(id, ...parts);
}

const kfPos = (frame, value, extra = {}) => ({ frame, value: f32(value), ...extra });
const kfScl = (frame, value, extra = {}) => ({ frame, value: f32(value), ...extra });
const kfRot = (frame, angle, axis, extra = {}) => ({ frame, value: f32([angle, ...axis]), ...extra });
const kfHide = (frame, extra = {}) => ({ frame, value: Buffer.alloc(0), ...extra });

function kfNode({
  tag = 0xb002,
  id,
  name,
  parent = 0xffff,
  flags1 = 0,
  flags2 = 0,
  instance = null,
  pivot = [0, 0, 0],
  chunks = []
}) {
  const body = [
    chunk(0xb030, u16(id)),
    chunk(0xb010, cstr(name), u16(flags1), u16(flags2), u16(parent))
  ];
  if (instance !== null) body.push(chunk(0xb011, cstr(instance)));
  body.push(chunk(0xb013, f32(pivot)));
  body.push(...chunks);
  return chunk(tag, ...body);
}

function buildKeyframer(currentFrame = 0) {
  const heroMatrix = [
    2, 0, 0,
    0, 1, 0,
    0, 0, 0.5,
    10, 20, 30
  ];
  const heroMesh = chunk(
    0x4100,
    vertices([[1, 2, 3], [2, 2, 3], [1, 3, 3]]),
    chunk(0x4160, f32(heroMatrix)),
    faces([[0, 1, 2, 0x0007]])
  );
  const hero = chunk(0x4000, cstr('Hero'), heroMesh);
  const mover = chunk(
    0x4000,
    cstr('Mover'),
    chunk(0x4100, vertices([[0, 0, 0], [1, 0, 0], [0, 1, 0]]), faces([[0, 1, 2, 0x0007]]))
  );
  const child = chunk(
    0x4000,
    cstr('Child'),
    chunk(0x4100, vertices([[0, 0, 0], [1, 0, 0], [0, 1, 0]]), faces([[0, 1, 2, 0x0007]]))
  );
  const dup1 = chunk(
    0x4000,
    cstr('Dup'),
    chunk(0x4100, vertices([[0, 0, 1], [1, 0, 1], [0, 1, 1]]), faces([[0, 1, 2, 0x0007]]))
  );
  const dup2 = chunk(
    0x4000,
    cstr('Dup'),
    chunk(0x4100, vertices([[5, 0, 0], [6, 0, 0], [5, 1, 0]]), faces([[0, 1, 2, 0x0007]]))
  );
  const blink = chunk(
    0x4000,
    cstr('Blink'),
    chunk(0x4100, vertices([[0, 0, 0], [1, 0, 0], [0, 1, 0]]), faces([[0, 1, 2, 0x0007]]))
  );
  const loose = chunk(
    0x4000,
    cstr('Loose'),
    chunk(0x4100, vertices([[2, 3, 4], [3, 3, 4], [2, 4, 4]]), faces([[0, 1, 2, 0x0007]]))
  );
  const editor = chunk(0x3d3d, hero, mover, child, dup1, dup2, blink, loose);

  const nodes = [
    kfNode({
      id: 0,
      name: 'Hero',
      pivot: [0.5, 0, 1],
      chunks: [
        kfTrack(0xb020, [
          kfPos(0, [11, 20, 30.5]),
          kfPos(30, [21, 20, 30.5])
        ]),
        kfTrack(0xb021, [
          kfRot(0, 0, [0, 0, 1]),
          kfRot(30, Math.PI / 2, [0, 0, 1])
        ]),
        kfTrack(0xb022, [kfScl(0, [2, 1, 0.5])]),
        chunk(0xbeef, Buffer.from([1, 2, 3]))
      ]
    }),
    kfNode({
      id: 1,
      name: 'Mover',
      chunks: [kfTrack(0xb020, [kfPos(0, [5, 0, 0])])]
    }),
    kfNode({
      id: 2,
      name: 'Child',
      parent: 6,
      chunks: [kfTrack(0xb020, [kfPos(0, [0, 2, 0])])]
    }),
    kfNode({
      id: 3,
      name: 'Dup',
      chunks: [kfTrack(0xb020, [kfPos(0, [10, 0, 0])])]
    }),
    kfNode({
      id: 4,
      name: 'Dup',
      chunks: [kfTrack(0xb020, [kfPos(0, [20, 0, 0])])]
    }),
    kfNode({
      id: 5,
      name: 'Blink',
      chunks: [
        kfTrack(0xb020, [kfPos(0, [0, 0, 0])]),
        kfTrack(0xb029, [kfHide(0), kfHide(10)])
      ]
    }),
    kfNode({
      id: 6,
      name: '$$$DUMMY',
      instance: 'Rig',
      chunks: [kfTrack(0xb020, [kfPos(0, [0, 0, 1])])]
    })
  ];
  const keyframer = chunk(
    0xb000,
    kfHeader(5, 'KFScene', 30),
    kfSegment(0, 30),
    kfCurrentTime(currentFrame),
    ...nodes
  );
  return chunk(
    0x4d4d,
    chunk(0x0002, u32(4)),
    editor,
    keyframer
  );
}

function buildTcbFixture() {
  const mesh = (name) => chunk(
    0x4000,
    cstr(name),
    chunk(0x4100, vertices([[0, 0, 0], [1, 0, 0], [0, 1, 0]]), faces([[0, 1, 2, 0x0007]]))
  );
  const editor = chunk(0x3d3d, mesh('TCB'), mesh('Spin'), mesh('Ease'));
  const TENSION = 0x0001;
  const CONT = 0x0002;
  const BIAS = 0x0004;
  const EASE_TO = 0x0008;
  const EASE_FROM = 0x0010;
  const keyframer = chunk(
    0xb000,
    kfHeader(5, 'TCBScene', 60),
    kfSegment(0, 60),
    kfCurrentTime(0),
    kfNode({
      id: 0,
      name: 'TCB',
      chunks: [
        kfTrack(0xb020, [
          kfPos(0, [0, 0, 0]),
          kfPos(30, [10, 0, 0], {
            tcbFlags: TENSION | CONT | BIAS,
            tcb: [0.5, 0.25, 0.25, 0, 0]
          }),
          kfPos(60, [20, 0, 0])
        ])
      ]
    }),
    kfNode({
      id: 1,
      name: 'Spin',
      chunks: [
        kfTrack(0xb021, [
          kfRot(0, 0, [0, 0, 1]),
          kfRot(30, Math.PI / 2, [0, 0, 1], { tcbFlags: TENSION, tcb: [0.5, 0, 0, 0, 0] }),
          kfRot(60, 0, [0, 0, 1])
        ])
      ]
    }),
    kfNode({
      id: 2,
      name: 'Ease',
      chunks: [
        kfTrack(0xb020, [
          kfPos(0, [0, 0, 0], { tcbFlags: EASE_FROM, tcb: [0, 0, 0, 0, 0.5] }),
          kfPos(30, [30, 0, 0], { tcbFlags: EASE_TO, tcb: [0, 0, 0, 0.5, 0] })
        ])
      ]
    })
  );
  return chunk(0x4d4d, chunk(0x0002, u32(4)), editor, keyframer);
}

const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const TINY_PNG = Buffer.from(TINY_PNG_BASE64, 'base64');

function buildTexturesFixture() {
  const tiled = chunk(
    0xafff,
    chunk(0xa000, cstr('Tiled')),
    chunk(0xa020, colorBytes(120, 180, 240)),
    chunk(0xa081), // MAT_TWO_SIDE flag chunk without payload
    chunk(0xa100, u16(3)),
    chunk(0xa041, percentInt(75)),
    chunk(0xa200, chunk(0xa300, cstr('Textures\\Paint.PNG'))),
    chunk(0xa204, chunk(0xa300, cstr('textures/paint.png'))),
    chunk(0xa230, chunk(0xa300, cstr('Textures\\Missing.PBM')))
  );
  const inline = chunk(
    0xafff,
    chunk(0xa000, cstr('Inline')),
    chunk(0xa200, chunk(0xa300, cstr(`data:image/png;base64,${TINY_PNG_BASE64}`)))
  );
  const textured = chunk(
    0x4000,
    cstr('Textured'),
    chunk(
      0x4100,
      vertices([[0, 0, 0], [1, 0, 0], [0, 1, 0]]),
      chunk(0x4140, u16(3), f32([0, 0, 1, 0, 0, 1])),
      faces([[0, 1, 2, 0x0007]], [chunk(0x4130, cstr('Tiled'), u16(1), u16(0))])
    )
  );
  const inlineTri = chunk(
    0x4000,
    cstr('InlineTri'),
    chunk(
      0x4100,
      vertices([[2, 0, 0], [3, 0, 0], [2, 1, 0]]),
      chunk(0x4140, u16(3), f32([0, 0, 1, 0, 0, 1])),
      faces([[0, 1, 2, 0x0007]], [chunk(0x4130, cstr('Inline'), u16(1), u16(0))])
    )
  );
  const editor = chunk(0x3d3d, tiled, inline, textured, inlineTri);
  return chunk(0x4d4d, chunk(0x0002, u32(4)), editor);
}


// ---------------------------------------------------------------------------
// Extended 3DS fixtures: morph, lights/cameras, material masks/SXP/boxmap,
// track flags (repeat/lock/unlink) and KF-only camera/light synthesis
// ---------------------------------------------------------------------------

function simpleObj(name, ...chunks) {
  return chunk(0x4000, cstr(name), ...chunks);
}

function simpleMeshObj(name, verts, faceList, extraMesh = []) {
  return simpleObj(name, chunk(0x4100, vertices(verts), ...extraMesh, faces(faceList)));
}

function buildMorphFixture() {
  const quadFaces = [[0, 1, 2, 0x0007], [0, 2, 3, 0x0007]];
  const base = simpleMeshObj('Face', [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]], quadFaces);
  const wide = simpleMeshObj('FaceWide', [[0, 0, 0], [2, 0, 0], [2, 1, 0], [0, 1, 0]], quadFaces);
  const tall = simpleMeshObj('FaceTall', [[0, 0, 0], [1, 0, 0], [1, 2, 0], [0, 2, 0]], quadFaces);
  const broken = simpleMeshObj('Broken', [[0, 0, 0], [1, 0, 0], [0, 1, 0]], [[0, 1, 2, 0x0007]]);
  const editor = chunk(0x3d3d, base, wide, tall, broken);
  const morphKey = (frame, name) => ({ frame, value: cstr(name) });
  const keyframer = chunk(
    0xb000,
    kfHeader(5, 'MorphScene', 60),
    kfSegment(0, 60),
    kfCurrentTime(0),
    kfNode({
      id: 0,
      name: 'Face',
      chunks: [
        kfTrack(0xb020, [kfPos(0, [0, 0, 0])]),
        kfTrack(0xb026, [
          morphKey(0, 'Face'),
          morphKey(30, 'FaceWide'),
          morphKey(60, 'FaceTall')
        ])
      ]
    }),
    kfNode({
      id: 1,
      name: 'Broken',
      chunks: [
        kfTrack(0xb026, [
          morphKey(0, 'MissingTarget'),
          morphKey(30, 'Nope')
        ])
      ]
    })
  );
  return chunk(0x4d4d, chunk(0x0002, u32(4)), editor, keyframer);
}

function buildLightsCamerasFixture(withKeyframer) {
  const tri = simpleMeshObj('Tri', [[0, 0, 0], [1, 0, 0], [0, 1, 0]], [[0, 1, 2, 0x0007]]);
  const omni = simpleObj(
    'Omni',
    chunk(
      0x4600,
      f32([1, 2, 3]),
      colorFloat(0.25, 0.5, 0.75),
      chunk(0x465b, f32([1.5])),
      chunk(0x4659, f32([5])),
      chunk(0x465a, f32([30])),
      chunk(0x4625, f32([2.5])),
      chunk(0x4654, cstr('Tri')),
      chunk(0x4620)
    )
  );
  const spotLight = chunk(
    0x4610,
    f32([0, 0, 0, 20, 40]),
    chunk(0x4630),
    chunk(0x4627),
    chunk(0x4650),
    chunk(0x4651),
    chunk(0x4652),
    chunk(0x4653, cstr('proj.png')),
    chunk(0x4656, f32([15])),
    chunk(0x4657, f32([1.5])),
    chunk(0x4658, f32([0.01])),
    chunk(0x4641, f32([0.02, 3]), u16(512))
  );
  const spot = simpleObj(
    'Spot',
    chunk(
      0x4600,
      f32([0, 0, 10]),
      colorBytes(255, 128, 0),
      chunk(0x465b, f32([2])),
      chunk(0x4659, f32([2])),
      chunk(0x465a, f32([25])),
      spotLight
    )
  );
  const cam = simpleObj(
    'Cam',
    chunk(
      0x4700,
      f32([0, -10, 5, 0, 0, 0, 10, 48]),
      chunk(0x4710),
      chunk(0x4720, f32([1, 1000]))
    )
  );
  const editor = chunk(0x3d3d, tri, omni, spot, cam);
  if (!withKeyframer) return chunk(0x4d4d, chunk(0x0002, u32(4)), editor);
  const keyframer = chunk(
    0xb000,
    kfHeader(5, 'LightCamScene', 30),
    kfSegment(0, 30),
    kfCurrentTime(0),
    kfNode({
      tag: 0xb003,
      id: 0,
      name: 'Cam',
      chunks: [
        kfTrack(0xb020, [kfPos(0, [0, -12, 5]), kfPos(30, [0, -12, 8])]),
        kfTrack(0xb023, [{ frame: 0, value: f32([40]) }, { frame: 30, value: f32([60]) }]),
        kfTrack(0xb024, [{ frame: 0, value: f32([5]) }, { frame: 30, value: f32([15]) }])
      ]
    }),
    kfNode({
      tag: 0xb004,
      id: 1,
      name: 'Cam.Target',
      chunks: [kfTrack(0xb020, [kfPos(0, [0, 0, 2]), kfPos(30, [0, 0, 6])])]
    }),
    kfNode({
      tag: 0xb007,
      id: 2,
      name: 'Spot',
      chunks: [
        kfTrack(0xb020, [kfPos(0, [0, 0, 10])]),
        kfTrack(0xb025, [{ frame: 0, value: f32([0.5, 0.5, 0.5]) }, { frame: 30, value: f32([1, 1, 1]) }]),
        kfTrack(0xb027, [{ frame: 0, value: f32([10]) }, { frame: 30, value: f32([20]) }]),
        kfTrack(0xb028, [{ frame: 0, value: f32([30]) }, { frame: 30, value: f32([50]) }])
      ]
    }),
    kfNode({
      tag: 0xb006,
      id: 3,
      name: 'Spot.Target',
      chunks: [kfTrack(0xb020, [kfPos(0, [0, 0, 0]), kfPos(30, [1, 0, 0])])]
    }),
    kfNode({
      tag: 0xb005,
      id: 4,
      name: 'Omni',
      chunks: [
        kfTrack(0xb020, [kfPos(0, [1, 2, 4])]),
        kfTrack(0xb025, [{ frame: 0, value: f32([0.1, 0.2, 0.3]) }])
      ]
    }),
    kfNode({
      tag: 0xb003,
      id: 5,
      name: 'KfOnlyCam',
      chunks: [
        kfTrack(0xb020, [kfPos(0, [5, 5, 5])]),
        kfTrack(0xb023, [{ frame: 0, value: f32([30]) }])
      ]
    }),
    kfNode({
      tag: 0xb004,
      id: 6,
      name: 'KfOnlyCam.Target',
      chunks: [kfTrack(0xb020, [kfPos(0, [0, 0, 0])])]
    })
  );
  return chunk(0x4d4d, chunk(0x0002, u32(4)), editor, keyframer);
}

function buildAdvancedMaterialFixture() {
  const tex = (id, file, extra = []) => chunk(id, chunk(0xa300, cstr(file)), ...extra);
  const tintBytes = (r, g, b) => Buffer.from([r, g, b]);
  const sxpParams = Buffer.concat([Buffer.from('SXP-MARBLE', 'latin1'), f32([0.25, 0.5, 1.5])]);
  const rich = chunk(
    0xafff,
    chunk(0xa000, cstr('Rich')),
    chunk(0xa020, colorFloat(0.4, 0.5, 0.6)),
    tex(0xa200, 'brick.png', [
      chunk(0xa351, u16(0x0000)),
      chunk(0xa353, f32([0.1])),
      chunk(0xa354, f32([2])),
      chunk(0xa356, f32([3])),
      chunk(0xa358, f32([0.25])),
      chunk(0xa35a, f32([0.5])),
      chunk(0xa35c, f32([0.75])),
      percentInt(80),
      chunk(0xa360, tintBytes(10, 20, 30)),
      chunk(0xa362, tintBytes(200, 210, 220)),
      chunk(0xa364, tintBytes(255, 0, 0)),
      chunk(0xa366, tintBytes(0, 255, 0)),
      chunk(0xa368, tintBytes(0, 0, 255)),
      chunk(0xa320, Buffer.concat([Buffer.from('NESTED\0', 'latin1'), f32([0.25, 0.5])]))
    ]),
    chunk(
      0xa33e,
      chunk(0xa300, cstr('mask.png')),
      chunk(0xa351, u16(0x0001 | 0x0008 | 0x0010 | 0x0040)),
      chunk(0xa353, f32([0.05])),
      chunk(0xa354, f32([0.5])),
      chunk(0xa356, f32([0.25])),
      chunk(0xa358, f32([0.125])),
      chunk(0xa35a, f32([0.25])),
      chunk(0xa35c, f32([0.2])),
      percentFloat(0.5)
    ),
    chunk(0xa320, sxpParams),
    tex(0xa33a, 'second.png', [chunk(0xa351, u16(0x0000))]),
    chunk(
      0xa340,
      chunk(0xa300, cstr('second-mask.png')),
      chunk(0xa351, u16(0x0200)),
      chunk(0xa364, tintBytes(9, 8, 7)),
      chunk(0xa366, tintBytes(6, 5, 4)),
      chunk(0xa368, tintBytes(3, 2, 1)),
      percentInt(60)
    ),
    tex(0xa204, 'spec.png'),
    chunk(0xa348, chunk(0xa300, cstr('spec-mask.png')), percentFloat(0.25)),
    tex(0xa230, 'bump.png', [chunk(0xa324, f32([1, 2, 3, 4]))]),
    chunk(
      0xa344,
      chunk(0xa300, cstr('bump-mask.png')),
      chunk(0xa351, u16(0x0080)),
      chunk(0xa360, tintBytes(1, 2, 3)),
      chunk(0xa362, tintBytes(4, 5, 6)),
      percentInt(40)
    ),
    tex(0xa210, 'opacity.png'),
    chunk(0xa342, chunk(0xa300, cstr('opacity-mask.png')), percentInt(70)),
    tex(0xa33c, 'shin.png'),
    chunk(0xa346, chunk(0xa300, cstr('shin-mask.png')), percentInt(55)),
    tex(0xa33d, 'self.png'),
    chunk(0xa34a, chunk(0xa300, cstr('self-mask.png')), percentInt(65)),
    tex(0xa220, 'refl.png'),
    chunk(0xa34c, chunk(0xa300, cstr('refl-mask.png')), percentInt(75)),
    chunk(0xa338, Buffer.from([1, 2, 3, 4])),
    chunk(0xa310, Buffer.from([0, 2, 0x05, 0x00]), u32(256), u32(3)),
    chunk(0xa08a),
    chunk(0xa252, percentInt(35))
  );
  const sideNames = ['FrontMat', 'BackMat', 'LeftMat', 'RightMat', 'TopMat', 'BottomMat'];
  const sides = sideNames.map(name => chunk(0xafff, chunk(0xa000, cstr(name))));
  const mappingMatrix = [1, 0, 0, 0, 1, 0, 0, 0, 1, 4, 5, 6];
  const boxMap = chunk(0x4190, ...sideNames.map(name => cstr(name)));
  const mapped = simpleObj(
    'Mapped',
    chunk(
      0x4100,
      vertices([[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]]),
      chunk(0x4140, u16(4), f32([0, 0, 1, 0, 1, 1, 0, 1])),
      chunk(0x4111, u16(4), u16(1), u16(2), u16(3), u16(4)),
      chunk(0x4170, u16(1), f32([2, 3]), f32([1, 2, 3]), f32([0.5]), f32(mappingMatrix), f32([4, 5]), f32([8])),
      chunk(0x4181, cstr('PROCNAME')),
      chunk(0x4182, Buffer.from([9, 8, 7])),
      faces(
        [[0, 1, 2, 0x0007], [0, 2, 3, 0x0007]],
        [boxMap, chunk(0x4130, cstr('Rich'), u16(2), u16(0), u16(1))]
      )
    )
  );
  const editor = chunk(0x3d3d, rich, ...sides, mapped);
  return chunk(0x4d4d, chunk(0x0002, u32(4)), editor);
}

function buildFlagsFixture() {
  const tri = name => simpleMeshObj(name, [[0, 0, 0], [1, 0, 0], [0, 1, 0]], [[0, 1, 2, 0x0007]]);
  const editor = chunk(0x3d3d, tri('Repeat'), tri('RepeatSmooth'), tri('RepeatOnly'));
  const keyframer = chunk(
    0xb000,
    kfHeader(5, 'FlagsScene', 30),
    kfSegment(0, 30),
    kfCurrentTime(5),
    kfNode({
      id: 0,
      name: 'Repeat',
      chunks: [
        kfTrack(0xb020, [kfPos(0, [1, 0, 0]), kfPos(10, [11, 20, 30])], 0x0001 | 0x0008 | 0x0400),
        kfTrack(0xb022, [kfScl(0, [1, 1, 1]), kfScl(10, [2, 4, 8])], 0x0200)
      ]
    }),
    kfNode({
      id: 1,
      name: 'RepeatSmooth',
      chunks: [
        kfTrack(0xb020, [kfPos(0, [0, 0, 0]), kfPos(10, [10, 0, 0])], 0x0003)
      ]
    }),
    kfNode({
      id: 2,
      name: 'RepeatOnly',
      chunks: [
        kfTrack(0xb020, [kfPos(0, [0, 0, 0]), kfPos(10, [0, 5, 0])], 0x0002)
      ]
    }),
    kfNode({
      tag: 0xb005,
      id: 3,
      name: 'ColorSpot',
      chunks: [
        kfTrack(0xb025, [{ frame: 0, value: f32([1, 0, 0]) }, { frame: 10, value: f32([0, 1, 0]) }], 0x0001),
        kfTrack(0xb027, [{ frame: 0, value: f32([10]) }, { frame: 10, value: f32([30]) }], 0x0008),
        kfTrack(0xb028, [
          { frame: 0, value: f32([20]), tcbFlags: 0x0010, tcb: [0, 0, 0, 0, 0.5] },
          { frame: 10, value: f32([40]), tcbFlags: 0x0008, tcb: [0, 0, 0, 0.5, 0] }
        ])
      ]
    })
  );
  return chunk(0x4d4d, chunk(0x0002, u32(4)), editor, keyframer);
}

mkdirSync(OUT_DIR, { recursive: true });

const assembly = makeZip([
  { name: '[Content_Types].xml', data: CONTENT_TYPES, method: 0 },
  { name: '_rels/.rels', data: ROOT_RELS, method: 8 },
  { name: 'Models/custom-assembly.model', data: ASSEMBLY_MODEL, method: 8 },
  { name: '3D/Objects/insert.model', data: EXTERNAL_MODEL, method: 8 }
]);
writeFileSync(join(OUT_DIR, 'assembly-inch.3mf'), assembly);

const fallback = makeZip([
  { name: '[Content_Types].xml', data: CONTENT_TYPES, method: 0 },
  { name: '3D/3DModel.MODEL', data: FALLBACK_MODEL, method: 8 }
]);
writeFileSync(join(OUT_DIR, 'fallback-centimeter.3mf'), fallback);

const scene = build3ds();
writeFileSync(join(OUT_DIR, 'scene.3ds'), scene);

const sceneNoKeyframer = build3dsNoKeyframer();
writeFileSync(join(OUT_DIR, 'scene-no-kf.3ds'), sceneNoKeyframer);

const keyframer = buildKeyframer(0);
writeFileSync(join(OUT_DIR, 'keyframer.3ds'), keyframer);

const keyframerFrame10 = buildKeyframer(10);
writeFileSync(join(OUT_DIR, 'keyframer-frame10.3ds'), keyframerFrame10);

const keyframerTcb = buildTcbFixture();
writeFileSync(join(OUT_DIR, 'keyframer-tcb.3ds'), keyframerTcb);

const morph = buildMorphFixture();
writeFileSync(join(OUT_DIR, 'morph.3ds'), morph);

const lightsCameras = buildLightsCamerasFixture(false);
writeFileSync(join(OUT_DIR, 'lights-cameras.3ds'), lightsCameras);

const lightsCamerasKf = buildLightsCamerasFixture(true);
writeFileSync(join(OUT_DIR, 'lights-cameras-kf.3ds'), lightsCamerasKf);

const advancedMaterials = buildAdvancedMaterialFixture();
writeFileSync(join(OUT_DIR, 'materials-advanced.3ds'), advancedMaterials);

const flags = buildFlagsFixture();
writeFileSync(join(OUT_DIR, 'flags-repeat.3ds'), flags);

const textures = buildTexturesFixture();
writeFileSync(join(OUT_DIR, 'textures.3ds'), textures);

mkdirSync(join(OUT_DIR, 'textures'), { recursive: true });
writeFileSync(join(OUT_DIR, 'textures', 'Paint.PNG'), TINY_PNG);

console.log(
  `wrote assembly-inch.3mf (${assembly.length} bytes), fallback-centimeter.3mf (${fallback.length} bytes), ` +
  `scene.3ds (${scene.length} bytes), scene-no-kf.3ds (${sceneNoKeyframer.length} bytes), ` +
  `keyframer.3ds (${keyframer.length} bytes), keyframer-frame10.3ds (${keyframerFrame10.length} bytes), ` +
  `keyframer-tcb.3ds (${keyframerTcb.length} bytes), textures.3ds (${textures.length} bytes), textures/Paint.PNG (${TINY_PNG.length} bytes), ` +
  `morph.3ds (${morph.length} bytes), lights-cameras.3ds (${lightsCameras.length} bytes), lights-cameras-kf.3ds (${lightsCamerasKf.length} bytes), ` +
  `materials-advanced.3ds (${advancedMaterials.length} bytes), flags-repeat.3ds (${flags.length} bytes)`
);
