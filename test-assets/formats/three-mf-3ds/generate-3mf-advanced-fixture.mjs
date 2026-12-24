// Generates extensions-advanced.3mf covering:
//  - multiproperties pixel-level base-color/alpha baking with valid PNG + JPEG textures and PNG/JPEG decoders
//  - shared specular/glossiness PBR texture display properties + pbr metadata
//  - beam lattice clipping (inside/outside, mirrored instance), representationmesh replacement, sphere caps
//  - slice polygon filling (hole + gradient + multiple slices)
//  - production alternatives priority selection (lowres listed before fullres)
//  - triangle sets extension
//  - Secure Content: AES-256-GCM encrypted external model part + encrypted texture, compressed deflate part, keystore
// Usage: node test-assets/formats/three-mf-3ds/generate-3mf-advanced-fixture.mjs
import { createCipheriv } from 'node:crypto';
import { deflateRawSync, deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT_DIR = dirname(fileURLToPath(import.meta.url));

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
    const method = entry.method ?? 0;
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

/** 生成合法 RGBA8 PNG（真实 zlib deflate + 每行 filter 0 + CRC）。 */
function encodePngRgba(width, height, rgba) {
  const raw = Buffer.alloc(height * (width * 4 + 1));
  let src = 0;
  let dst = 0;
  for (let y = 0; y < height; y++) {
    raw[dst++] = 0;
    rgba.copy(raw, dst, src, src + width * 4);
    src += width * 4;
    dst += width * 4;
  }
  const chunk = (type, payload) => {
    const out = Buffer.alloc(12 + payload.length);
    out.writeUInt32BE(payload.length, 0);
    out.write(type, 4, 'ascii');
    payload.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + payload.length)), 8 + payload.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

// 2x2 RGBA PNG: red@50%, green@100%, blue@25%, white@0%
const PIXELS_PNG = encodePngRgba(2, 2, Buffer.from([
  255, 0, 0, 128, 0, 255, 0, 255,
  0, 0, 255, 64, 255, 255, 255, 0
]));

// 16x16 JPEG (4 quadrants: red / green / blue / yellow), quality 95, subsampling 4:4:4.
const QUAD_JPG = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/2wBDAQICAgICAgUDAwUKBwYHCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wAARCAAQABADAREAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD4vr+Uz/fw/Siv5bP+Fc/Buv8AtMP9WD+xSv8AgDP6oP/Z',
  'base64'
);

// Encrypted secret texture (2x2 opaque: red, green, blue, yellow).
const SECRET_PNG = encodePngRgba(2, 2, Buffer.from([
  255, 0, 0, 255, 0, 255, 0, 255,
  0, 0, 255, 255, 255, 255, 0, 255
]));

// Deterministic Secure Content key/ivs for reproducible fixtures (test-only key).
export const SECURE_TEST_KEY = Buffer.from('3mf-secure-content-test-key-32b!');
if (SECURE_TEST_KEY.length !== 32) throw new Error('test key must be 32 bytes');

function cipherFile(payload) {
  const header = Buffer.alloc(12);
  Buffer.from('%3McF', 'ascii').copy(header, 0);
  header[5] = 0;
  header[6] = 0;
  header[7] = 0;
  header.writeUInt32LE(12, 8);
  return Buffer.concat([header, payload]);
}

function encryptGcm(plain, ivText) {
  const iv = Buffer.from(ivText, 'utf8');
  if (iv.length !== 12) throw new Error('GCM iv must be 12 bytes');
  const cipher = createCipheriv('aes-256-gcm', SECURE_TEST_KEY, iv);
  cipher.setAAD(Buffer.from('three-mf-advanced'));
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { iv, tag, ct };
}

const NS_CORE = 'http://schemas.microsoft.com/3dmanufacturing/core/2015/02';
const NS_M = 'http://schemas.microsoft.com/3dmanufacturing/material/2015/02';
const NS_P = 'http://schemas.microsoft.com/3dmanufacturing/production/2015/06';
const NS_PA = 'http://schemas.microsoft.com/3dmanufacturing/production/alternatives/2021/04';
const NS_B = 'http://schemas.microsoft.com/3dmanufacturing/beamlattice/2017/02';
const NS_S = 'http://schemas.microsoft.com/3dmanufacturing/slice/2015/07';
const NS_T = 'http://schemas.microsoft.com/3dmanufacturing/trianglesets/2021/07';
const NS_SC = 'http://schemas.microsoft.com/3dmanufacturing/securecontent/2019/04';

const SECRET_PATH = '/3D/Objects/secret.model';
const SECRET_TEXTURE_PATH = '/3D/Textures/secret.png';

const SECRET_MODEL_PLAIN = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  `<model unit="millimeter" xmlns="${NS_CORE}" xmlns:m="${NS_M}" xmlns:sc="${NS_SC}">`,
  '  <resources>',
  `    <m:texture2d id="39" path="${SECRET_TEXTURE_PATH}" contenttype="image/png" tilestyleu="clamp" tilestylev="clamp" filter="nearest" />`,
  '    <m:texture2dgroup id="40" texid="39">',
  '      <m:tex2coord u="0.25" v="0.25" /><m:tex2coord u="0.75" v="0.25" /><m:tex2coord u="0.25" v="0.75" />',
  '    </m:texture2dgroup>',
  '    <object id="1" name="SecretTextured" type="model" pid="40" pindex="0" p:UUID="11111111-aaaa-4aaa-8aaa-111111111111" xmlns:p="' + NS_P + '">',
  '      <mesh>',
  '        <vertices><vertex x="0" y="0" z="0" /><vertex x="1" y="0" z="0" /><vertex x="0" y="1" z="0" /></vertices>',
  '        <triangles><triangle v1="0" v2="1" v3="2" p1="0" p2="1" p3="2" /></triangles>',
  '      </mesh>',
  '    </object>',
  '  </resources>',
  '  <build />',
  '</model>'
].join('\n');
const secretModelEncrypted = encryptGcm(deflateRawSync(Buffer.from(SECRET_MODEL_PLAIN), { level: 9 }), 'iv-secret-01');
const secretPngEncrypted = encryptGcm(SECRET_PNG, 'iv-secret-02');

const KEYSTORE = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  `<keystore uuid="aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa" xmlns="${NS_SC}" xmlns:xenc="http://www.w3.org/2001/04/xmlenc#">`,
  '  <consumer consumerid="test-consumer" keyid="k1" />',
  '  <resourcedatagroup keyuuid="bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb">',
  `    <resourcedata path="${SECRET_PATH}">`,
  '      <cekparams encryptionalgorithm="http://www.w3.org/2009/xmlenc11#aes256-gcm" compression="deflate">',
  `        <iv>${secretModelEncrypted.iv.toString('base64')}</iv>`,
  `        <tag>${secretModelEncrypted.tag.toString('base64')}</tag>`,
  `        <aad>${Buffer.from('three-mf-advanced').toString('base64')}</aad>`,
  '      </cekparams>',
  '    </resourcedata>',
  `    <resourcedata path="${SECRET_TEXTURE_PATH}">`,
  '      <cekparams encryptionalgorithm="http://www.w3.org/2009/xmlenc11#aes256-gcm" compression="none">',
  `        <iv>${secretPngEncrypted.iv.toString('base64')}</iv>`,
  `        <tag>${secretPngEncrypted.tag.toString('base64')}</tag>`,
  `        <aad>${Buffer.from('three-mf-advanced').toString('base64')}</aad>`,
  '      </cekparams>',
  '    </resourcedata>',
  '  </resourcedatagroup>',
  '</keystore>'
].join('\n');

function box(id, name, min, max, pidAttrs = '') {
  const [x0, y0, z0] = min;
  const [x1, y1, z1] = max;
  const vs = [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]];
  const tris = [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]];
  return `<object id="${id}" name="${name}" type="model" ${pidAttrs}><mesh><vertices>${vs.map(v => `<vertex x="${v[0]}" y="${v[1]}" z="${v[2]}"/>`).join('')}</vertices><triangles>${tris.map(t => `<triangle v1="${t[0]}" v2="${t[1]}" v3="${t[2]}"/>`).join('')}</triangles></mesh></object>`;
}

function beam(id, name, latticeAttrs, pidAttrs = '', vertices = [[0, 0, 0], [0, 0, 2]]) {
  const capAttr = /\bcap=/.test(latticeAttrs) ? '' : 'cap="butt" ';
  return `<object id="${id}" name="${name}" type="model" ${pidAttrs}><mesh><vertices>${vertices.map(v => `<vertex x="${v[0]}" y="${v[1]}" z="${v[2]}"/>`).join('')}</vertices><b:beamlattice minlength="0.1" radius="0.5" ${capAttr}${latticeAttrs}><b:beams><b:beam v1="0" v2="1"/></b:beams></b:beamlattice></mesh></object>`;
}

const ROOT_MODEL = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  `<model unit="millimeter" xmlns="${NS_CORE}" xmlns:m="${NS_M}" xmlns:p="${NS_P}" xmlns:pa="${NS_PA}" xmlns:b="${NS_B}" xmlns:s="${NS_S}" xmlns:t="${NS_T}" xmlns:sc="${NS_SC}" requiredextensions="m p pa b s sc t">`,
  '  <metadata name="Title">3MF Advanced Complete</metadata>',
  '  <resources>',
  '    <m:colorgroup id="110"><m:color color="#0000FFFF" /></m:colorgroup>',
  '    <m:colorgroup id="118"><m:color color="#FF0000FF" /><m:color color="#00FF00FF" /><m:color color="#0000FFFF" /></m:colorgroup>',
  '    <m:texture2d id="100" path="/3D/Textures/pixels.png" contenttype="image/png" tilestyleu="wrap" tilestylev="wrap" filter="nearest" />',
  '    <m:texture2d id="101" path="/3D/Textures/quad.jpg" contenttype="image/jpeg" filter="linear" />',
  '    <m:texture2d id="102" path="/3D/Textures/pixels.png" contenttype="image/png" tilestyleu="wrap" tilestylev="wrap" filter="nearest" />',
  '    <m:texture2dgroup id="111" texid="100">',
  '      <m:tex2coord u="0.25" v="0.25" /><m:tex2coord u="0.75" v="0.25" /><m:tex2coord u="0.25" v="0.75" /><m:tex2coord u="0.75" v="0.75" />',
  '    </m:texture2dgroup>',
  '    <m:multiproperties id="112" pids="110 111" blendmethods="mix">',
  '      <m:multi pindices="0 0" /><m:multi pindices="0 1" /><m:multi pindices="0 2" /><m:multi pindices="0 3" />',
  '    </m:multiproperties>',
  '    <m:texture2dgroup id="113" texid="101">',
  '      <m:tex2coord u="0.25" v="0.25" /><m:tex2coord u="0.75" v="0.25" /><m:tex2coord u="0.25" v="0.75" /><m:tex2coord u="0.75" v="0.75" />',
  '    </m:texture2dgroup>',
  '    <m:multiproperties id="114" pids="110 113" blendmethods="mix">',
  '      <m:multi pindices="0 0" /><m:multi pindices="0 1" /><m:multi pindices="0 2" /><m:multi pindices="0 3" />',
  '    </m:multiproperties>',
  '    <m:pbspeculartexturedisplayproperties id="116" name="SharedSpecGloss" speculartextureid="102" glossinesstextureid="102" diffusefactor="#808080" specularfactor="#FFFFFF" glossinessfactor="0.7" />',
  '    <basematerials id="117" displaypropertiesid="116"><base name="SharedSG" displaycolor="#336699" /></basematerials>',
  '<object id="120" name="MultiPng" type="model" pid="112" pindex="0"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2" p1="0" p2="1" p3="2"/></triangles></mesh></object>',
  '<object id="121" name="MultiJpeg" type="model" pid="114" pindex="0"><mesh><vertices><vertex x="2" y="0" z="0"/><vertex x="3" y="0" z="0"/><vertex x="2" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2" p1="0" p2="3" p3="1"/></triangles></mesh></object>',
  '<object id="122" name="SharedSG" type="model" pid="117" pindex="0"><mesh><vertices><vertex x="4" y="0" z="0"/><vertex x="5" y="0" z="0"/><vertex x="4" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object>',
  box(130, 'ClipBox', [-0.25, -0.25, 0.5], [0.25, 0.25, 1.5], 'pid="110" pindex="0"'),
  beam(131, 'ClipInside', 'clippingmode="inside" clippingmesh="130"', 'pid="118" pindex="0"'),
  beam(132, 'ClipOutside', 'clippingmode="outside" clippingmesh="130"', 'pid="118" pindex="0"'),
  box(133, 'RepBox', [10, 0, 0], [11, 1, 1], 'pid="110" pindex="0"'),
  beam(134, 'RepMesh', 'representationmesh="133"', 'pid="118" pindex="0"'),
  beam(135, 'SphereCap', 'cap="sphere"', 'pid="118" pindex="0"'),
  '    <s:slicestack id="140" zbottom="0.5">',
  '      <s:slice ztop="1">',
  '        <s:vertices>',
  '          <s:vertex x="0" y="0" /><s:vertex x="4" y="0" /><s:vertex x="4" y="4" /><s:vertex x="0" y="4" />',
  '          <s:vertex x="1" y="1" /><s:vertex x="1" y="3" /><s:vertex x="3" y="3" /><s:vertex x="3" y="1" />',
  '        </s:vertices>',
  '        <s:polygon startv="0">',
  '          <s:segment v2="1" pid="118" p1="0" p2="1" /><s:segment v2="2" pid="118" p1="1" p2="2" />',
  '          <s:segment v2="3" pid="118" p1="2" p2="0" /><s:segment v2="0" pid="118" p1="0" p2="0" />',
  '        </s:polygon>',
  '        <s:polygon startv="4">',
  '          <s:segment v2="5" pid="118" p1="0" p2="1" /><s:segment v2="6" pid="118" p1="1" p2="2" />',
  '          <s:segment v2="7" pid="118" p1="2" p2="0" /><s:segment v2="4" pid="118" p1="0" p2="0" />',
  '        </s:polygon>',
  '      </s:slice>',
  '      <s:slice ztop="2">',
  '        <s:vertices><s:vertex x="0" y="0" /><s:vertex x="2" y="0" /><s:vertex x="2" y="2" /><s:vertex x="0" y="2" /></s:vertices>',
  '        <s:polygon startv="0">',
  '          <s:segment v2="1" pid="118" p1="0" p2="1" /><s:segment v2="2" pid="118" p1="1" p2="2" />',
  '          <s:segment v2="3" pid="118" p1="2" p2="0" /><s:segment v2="0" pid="118" p1="0" p2="0" />',
  '        </s:polygon>',
  '      </s:slice>',
  '    </s:slicestack>',
  '<object id="141" name="SliceHoleGradient" type="model" pid="118" pindex="0" s:slicestackid="140"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object>',
  '<object id="142" name="TriSetObj" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="1" y="1" z="0"/><vertex x="0" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/><triangle v1="0" v2="2" v3="3"/></triangles><t:trianglesets><t:triangleset name="Top" identifier="top"><t:ref index="0"/><t:refrange startindex="0" endindex="1"/><t:ref index="1"/></t:triangleset></t:trianglesets></mesh></object>',
  '<object id="150" name="AltLow" type="model" modelresolution="lowres"><mesh><vertices><vertex x="9" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="9" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object>',
  '<object id="151" name="AltFull" type="model" modelresolution="fullres"><mesh><vertices><vertex x="5" y="0" z="0"/><vertex x="6" y="0" z="0"/><vertex x="5" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object>',
  '<object id="153" name="HostLeaf" type="model"><mesh><vertices><vertex x="7" y="0" z="0"/><vertex x="8" y="0" z="0"/><vertex x="7" y="1" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object>',
  '  <object id="152" name="Host" type="model"><components><component objectid="153"/></components><pa:alternatives>',
  '      <pa:alternative objectid="150" UUID="11111111-1111-4111-8111-111111111111" modelresolution="lowres" />',
  '      <pa:alternative objectid="151" UUID="22222222-2222-4222-8222-222222222222" modelresolution="fullres" />',
  '    </pa:alternatives></object>',
  '  </resources>',
  '  <build p:UUID="99999999-0000-4000-8000-000000000001">',
  '    <item objectid="120" p:UUID="eeeeeeee-0000-4000-8000-000000000001"/>',
  '    <item objectid="121" p:UUID="eeeeeeee-0000-4000-8000-000000000002"/>',
  '    <item objectid="122" p:UUID="eeeeeeee-0000-4000-8000-000000000003"/>',
  '    <item objectid="131" p:UUID="eeeeeeee-0000-4000-8000-000000000004"/>',
  '    <item objectid="132" transform="-1 0 0 0 1 0 0 0 1 0 0 0" p:UUID="eeeeeeee-0000-4000-8000-000000000005"/>',
  '    <item objectid="134" p:UUID="eeeeeeee-0000-4000-8000-000000000006"/>',
  '    <item objectid="135" p:UUID="eeeeeeee-0000-4000-8000-000000000007"/>',
  '    <item objectid="141" transform="1 0 0 0 1 0 0 0 1 0 0 2" p:UUID="eeeeeeee-0000-4000-8000-000000000008"/>',
  '    <item objectid="142" p:UUID="eeeeeeee-0000-4000-8000-000000000009"/>',
  '    <item objectid="152" p:UUID="eeeeeeee-0000-4000-8000-00000000000a"/>',
  `    <item objectid="1" path="${SECRET_PATH}" p:UUID="eeeeeeee-0000-4000-8000-00000000000b"/>`,
  '  </build>',
  '</model>'
].join('\n');

const ROOT_RELS = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
  '  <Relationship Id="r1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/3D/3dmodel.model" />',
  '  <Relationship Id="r2" Type="http://schemas.microsoft.com/3dmanufacturing/2019/04/keystore" Target="/Secure/keystore.xml" />',
  '  <Relationship Id="r3" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/3D/Objects/secret.model" />',
  '  <Relationship Id="r4" Type="http://schemas.openxmlformats.org/package/2006/relationships/encryptedfile" Target="/3D/Objects/secret.model" />',
  '  <Relationship Id="r5" Type="http://schemas.openxmlformats.org/package/2006/relationships/encryptedfile" Target="/3D/Textures/secret.png" />',
  '</Relationships>'
].join('\n');

const CONTENT_TYPES = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
  '  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml" />',
  '  <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml" />',
  '  <Default Extension="png" ContentType="image/png" />',
  '  <Default Extension="jpg" ContentType="image/jpeg" />',
  '  <Override PartName="/Secure/keystore.xml" ContentType="application/vnd.ms-package.3dmanufacturing-keystore+xml" />',
  '</Types>'
].join('\n');

const zip = makeZip([
  { name: '[Content_Types].xml', data: CONTENT_TYPES, method: 0 },
  { name: '_rels/.rels', data: ROOT_RELS, method: 0 },
  { name: '3D/3dmodel.model', data: ROOT_MODEL, method: 8 },
  { name: '3D/Textures/pixels.png', data: PIXELS_PNG, method: 0 },
  { name: '3D/Textures/quad.jpg', data: QUAD_JPG, method: 0 },
  { name: '3D/Textures/secret.png', data: cipherFile(secretPngEncrypted.ct), method: 0 },
  { name: 'Secure/keystore.xml', data: KEYSTORE, method: 0 },
  { name: '3D/Objects/secret.model', data: cipherFile(secretModelEncrypted.ct), method: 0 }
]);

const outPath = join(OUT_DIR, 'extensions-advanced.3mf');
writeFileSync(outPath, zip);
console.log(`Generated ${outPath} (${zip.length} bytes)`);
