// Generates extensions-complete.3mf, covering Materials / Beam Lattice / Slice / Production extensions.
// Usage: node test-assets/formats/three-mf-3ds/generate-3mf-extension-fixture.mjs
import { deflateRawSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';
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

function makeZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data), 'utf8');
    const method = entry.method ?? 8;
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
  '  <Default Extension="png" ContentType="image/png" />',
  '  <Default Extension="jpg" ContentType="image/jpeg" />',
  '</Types>'
].join('\n');

const ROOT_RELS = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
  '  <Relationship Id="rId1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/3D/3dmodel.model" />',
  '</Relationships>'
].join('\n');

// 1x1 transparent PNG (valid PNG signature + chunks; loader exposes the raw bytes).
const PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489' +
  '0000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082',
  'hex'
);
const JPG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);

const ROOT_MODEL = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<model unit="millimeter" xml:lang="en-US"',
  '  xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"',
  '  xmlns:m="http://schemas.microsoft.com/3dmanufacturing/material/2015/02"',
  '  xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06"',
  '  xmlns:pa="http://schemas.microsoft.com/3dmanufacturing/production/alternatives/2021/04"',
  '  xmlns:b="http://schemas.microsoft.com/3dmanufacturing/beamlattice/2017/02"',
  '  xmlns:b2="http://schemas.microsoft.com/3dmanufacturing/beamlattice/balls/2020/07"',
  '  xmlns:s="http://schemas.microsoft.com/3dmanufacturing/slice/2015/07"',
  '  requiredextensions="m p pa b b2 s">',
  '  <metadata name="Title">3MF Extensions Complete</metadata>',
  '  <resources>',
  '    <m:pbmetallicdisplayproperties id="200">',
  '      <m:pbmetallic name="MetalRed" metallicness="0.8" roughness="0.25" />',
  '      <m:pbmetallic name="MatteGreen" metallicness="0" roughness="0.9" />',
  '    </m:pbmetallicdisplayproperties>',
  '    <m:pbspeculardisplayproperties id="201">',
  '      <m:pbspecular name="ShinyRed" specularcolor="#336699" glossiness="0.75" />',
  '      <m:pbspecular name="GlossBlue" glossiness="0.5" />',
  '      <m:pbspecular name="SoftWhite" specularcolor="#112233" glossiness="0.2" />',
  '    </m:pbspeculardisplayproperties>',
  '    <m:pbmetallictexturedisplayproperties id="202" name="BrushedMetal" metallictextureid="6" roughnesstextureid="6" basecolorfactor="#CCCCCC" metallicfactor="0.9" roughnessfactor="0.4" />',
  '    <m:texture2d id="5" path="/3D/Textures/checker.png" contenttype="image/png" tilestyleu="mirror" tilestylev="clamp" filter="nearest" />',
  '    <m:texture2d id="6" path="Textures/metal.jpg" contenttype="image/jpeg" />',
  '    <basematerials id="10" displaypropertiesid="200">',
  '      <base name="MetalRed" displaycolor="#FF000080" />',
  '      <base name="Green" displaycolor="#00FF00" />',
  '    </basematerials>',
  '    <m:colorgroup id="20" displaypropertiesid="201">',
  '      <m:color color="#FF0000FF" />',
  '      <m:color color="#0000FFFF" />',
  '      <m:color color="#FFFFFF80" />',
  '    </m:colorgroup>',
  '    <m:compositematerials id="30" matid="10" matindices="0 1">',
  '      <m:composite values="0.25 0.75" />',
  '      <m:composite values="0 0" />',
  '    </m:compositematerials>',
  '    <m:texture2dgroup id="40" texid="5" displaypropertiesid="202">',
  '      <m:tex2coord u="0" v="0" />',
  '      <m:tex2coord u="1" v="0" />',
  '      <m:tex2coord u="1" v="1" />',
  '      <m:tex2coord u="0" v="1" />',
  '    </m:texture2dgroup>',
  '    <m:multiproperties id="50" pids="10 20 40" blendmethods="mix multiply">',
  '      <m:multi pindices="0 0 0" />',
  '      <m:multi pindices="0 1 1" />',
  '    </m:multiproperties>',
  '    <m:multiproperties id="51" pids="10 20" blendmethods="multiply">',
  '      <m:multi pindices="0 1" />',
  '    </m:multiproperties>',
  '    <s:slicestack id="3" zbottom="0.1">',
  '      <s:slice ztop="0.2">',
  '        <s:vertices>',
  '          <s:vertex x="0" y="0" /><s:vertex x="2" y="0" /><s:vertex x="2" y="2" /><s:vertex x="0" y="2" />',
  '        </s:vertices>',
  '        <s:polygon startv="0">',
  '          <s:segment v2="1" p1="0" p2="1" pid="20" />',
  '          <s:segment v2="2" p1="1" p2="2" pid="20" />',
  '          <s:segment v2="3" p1="2" p2="0" pid="20" />',
  '          <s:segment v2="0" p1="0" p2="0" pid="20" />',
  '        </s:polygon>',
  '      </s:slice>',
  '    </s:slicestack>',
  '    <s:slicestack id="4" zbottom="0.2">',
  '      <s:sliceref slicestackid="2" slicepath="/2D/slices.model" ztop="3.5" />',
  '    </s:slicestack>',
  '    <object id="120" name="MaterialTriangle" type="model" p:UUID="aaaaaaaa-0000-4000-8000-000000000001">',
  '      <mesh>',
  '        <vertices>',
  '          <vertex x="0" y="0" z="0" /><vertex x="1" y="0" z="0" /><vertex x="0" y="1" z="0" />',
  '        </vertices>',
  '        <triangles>',
  '          <triangle v1="0" v2="1" v3="2" pid="30" p1="0" />',
  '          <triangle v1="0" v2="1" v3="2" pid="40" p1="0" p2="1" p3="2" />',
  '          <triangle v1="0" v2="1" v3="2" pid="50" p1="0" p2="0" p3="0" />',
  '          <triangle v1="0" v2="1" v3="2" pid="51" p1="0" />',
  '          <triangle v1="0" v2="1" v3="2" pid="20" p1="2" p2="0" p3="1" />',
  '        </triangles>',
  '      </mesh>',
  '    </object>',
  '    <object id="100" name="PureBeam" type="model" p:UUID="aaaaaaaa-0000-4000-8000-000000000002">',
  '      <mesh>',
  '        <vertices>',
  '          <vertex x="0" y="0" z="0" /><vertex x="0" y="0" z="2" /><vertex x="0" y="0" z="0.05" />',
  '        </vertices>',
  '        <b:beamlattice radius="1" minlength="0.5" cap="butt" clippingmode="none" precision="0.001" class="test-class">',
  '          <b:beams>',
  '            <b:beam v1="0" v2="1" r1="1" r2="1" />',
  '            <b:beam v1="0" v2="2" />',
  '          </b:beams>',
  '        </b:beamlattice>',
  '      </mesh>',
  '    </object>',
  '    <object id="101" name="CappedLattice" type="model" p:UUID="aaaaaaaa-0000-4000-8000-000000000003">',
  '      <mesh>',
  '        <vertices>',
  '          <vertex x="0" y="0" z="0" /><vertex x="0" y="0" z="2" />',
  '          <vertex x="2" y="0" z="0" /><vertex x="2" y="0" z="2" />',
  '        </vertices>',
  '        <b:beamlattice radius="0.25" minlength="0.1" cap="hemisphere" b2:ballmode="mixed" b2:ballradius="0.3">',
  '          <b:beams>',
  '            <b:beam v1="0" v2="1" r1="0.5" r2="0.25" cap1="butt" cap2="sphere" custom="beam-extra" />',
  '            <b:beam v1="2" v2="3" r1="0.4" cap1="hemisphere" cap2="hemisphere" />',
  '          </b:beams>',
  '          <b2:balls>',
  '            <b2:ball vindex="0" r="0.5" />',
  '            <b2:ball vindex="3" />',
  '          </b2:balls>',
  '          <b:beamsets>',
  '            <b:beamset name="Primary" identifier="set-a" radii="0.5" angles="15" representation="mesh" ballmode="mixed" fixed="true" ballradius="0.3">',
  '              <b:ref index="0" /><b:ref index="0" /><b:ref index="1" />',
  '              <b2:ballref index="0" />',
  '            </b:beamset>',
  '          </b:beamsets>',
  '        </b:beamlattice>',
  '      </mesh>',
  '    </object>',
  '    <object id="110" name="SlicedInline" type="model" pid="20" pindex="0" s:slicestackid="3" s:meshresolution="lowres">',
  '      <mesh>',
  '        <vertices><vertex x="0" y="0" z="0" /><vertex x="1" y="0" z="0" /><vertex x="0" y="1" z="0" /></vertices>',
  '        <triangles><triangle v1="0" v2="1" v3="2" /></triangles>',
  '      </mesh>',
  '    </object>',
  '    <object id="111" name="SlicedRef" type="model" s:slicestackid="4" s:meshresolution="lowres">',
  '      <mesh>',
  '        <vertices><vertex x="0" y="0" z="0" /><vertex x="1" y="0" z="0" /><vertex x="0" y="1" z="0" /></vertices>',
  '        <triangles><triangle v1="0" v2="1" v3="2" /></triangles>',
  '      </mesh>',
  '    </object>',
  '    <object id="112" name="ExternalSliced" type="model" s:slicestackid="2" s:slicepath="/2D/slices.model" s:meshresolution="fullres">',
  '      <mesh>',
  '        <vertices><vertex x="0" y="0" z="0" /><vertex x="1" y="0" z="0" /><vertex x="0" y="1" z="0" /></vertices>',
  '        <triangles><triangle v1="0" v2="1" v3="2" /></triangles>',
  '      </mesh>',
  '    </object>',
  '    <object id="121" name="Assembly" type="model" p:UUID="aaaaaaaa-0000-4000-8000-000000000004" modelresolution="fullres">',
  '      <components>',
  '        <component objectid="120" p:UUID="bbbbbbbb-0000-4000-8000-000000000001" />',
  '        <component objectid="5" path="/Parts/extra.model" transform="1 0 0 0 1 0 0 0 1 5 0 0" p:UUID="bbbbbbbb-0000-4000-8000-000000000002" />',
  '      </components>',
  '      <pa:alternatives>',
  '        <pa:alternative objectid="120" UUID="cccccccc-0000-4000-8000-000000000001" path="/3D/3dmodel.model" modelresolution="fullres" />',
  '      </pa:alternatives>',
  '    </object>',
  '  </resources>',
  '  <build p:UUID="dddddddd-0000-4000-8000-000000000001">',
  '    <item objectid="120" p:UUID="eeeeeeee-0000-4000-8000-000000000001" />',
  '    <item objectid="100" p:UUID="eeeeeeee-0000-4000-8000-000000000002" />',
  '    <item objectid="100" transform="-2 0 0 0 2 0 0 0 2 10 0 0" p:UUID="eeeeeeee-0000-4000-8000-000000000003" />',
  '    <item objectid="101" p:UUID="eeeeeeee-0000-4000-8000-000000000004" />',
  '    <item objectid="110" transform="1 0 0 0 1 0 0 0 1 10 20 0" p:UUID="eeeeeeee-0000-4000-8000-000000000005" />',
  '    <item objectid="111" transform="1 0 0 0 1 0 0 0 1 0 0 5" p:UUID="eeeeeeee-0000-4000-8000-000000000006" />',
  '    <item objectid="112" transform="2 0 0 0 2 0 0 0 1 0 0 0" p:UUID="eeeeeeee-0000-4000-8000-000000000007" />',
  '    <item objectid="5" path="/Parts/extra.model" transform="1 0 0 0 1 0 0 0 1 3 4 0" p:UUID="eeeeeeee-0000-4000-8000-000000000008" />',
  '    <item objectid="121" p:UUID="eeeeeeee-0000-4000-8000-000000000009" />',
  '  </build>',
  '</model>'
].join('\n');

const SLICE_MODEL = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"',
  '  xmlns:s="http://schemas.microsoft.com/3dmanufacturing/slice/2015/07" requiredextensions="s">',
  '  <resources>',
  '    <s:slicestack id="2" zbottom="3.0">',
  '      <s:slice ztop="3.5">',
  '        <s:vertices>',
  '          <s:vertex x="0" y="0" /><s:vertex x="1" y="0" /><s:vertex x="1" y="1" />',
  '        </s:vertices>',
  '        <s:polygon startv="0">',
  '          <s:segment v2="1" /><s:segment v2="2" /><s:segment v2="0" />',
  '        </s:polygon>',
  '      </s:slice>',
  '    </s:slicestack>',
  '  </resources>',
  '  <build />',
  '</model>'
].join('\n');

const EXTRA_MODEL = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"',
  '  xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06">',
  '  <resources>',
  '    <object id="5" name="ExternalPart" type="model" p:UUID="ffffffff-0000-4000-8000-000000000001">',
  '      <mesh>',
  '        <vertices>',
  '          <vertex x="0" y="0" z="0" /><vertex x="1" y="0" z="0" /><vertex x="0" y="1" z="0" />',
  '        </vertices>',
  '        <triangles><triangle v1="0" v2="1" v3="2" /></triangles>',
  '      </mesh>',
  '    </object>',
  '  </resources>',
  '</model>'
].join('\n');

const zip = makeZip([
  { name: '[Content_Types].xml', data: CONTENT_TYPES, method: 0 },
  { name: '_rels/.rels', data: ROOT_RELS, method: 0 },
  { name: '3D/3dmodel.model', data: ROOT_MODEL, method: 8 },
  { name: '2D/slices.model', data: SLICE_MODEL, method: 8 },
  { name: 'Parts/extra.model', data: EXTRA_MODEL, method: 8 },
  { name: '3D/Textures/checker.png', data: PNG_BYTES, method: 8 },
  { name: '3D/Textures/metal.jpg', data: JPG_BYTES, method: 8 }
]);

const outPath = join(OUT_DIR, 'extensions-complete.3mf');
writeFileSync(outPath, zip);
console.log(`wrote extensions-complete.3mf (${zip.length} bytes)`);
