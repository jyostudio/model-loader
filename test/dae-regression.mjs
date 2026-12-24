import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import {
  AnimationSampler,
  DAELoader,
  applyDaePropertyTracks,
  applyDaeSkinStack,
  sampleDaeClipNodeTransforms,
  sampleDaeMatrixTrack,
  sampleDaeNodeTrack,
  sampleDaePropertyTrack,
  sampleDaeSamplerDescriptor
} from '../dist/index.js';

const FIXTURE_DIR = new URL('../test-assets/formats/dae/', import.meta.url);
const REAL_DAE = fs.readFileSync(new URL('triangle_no_up.dae', FIXTURE_DIR), 'utf8');
const NURBS_FIXTURE = fs.readFileSync(new URL('nurbs_splines.dae', FIXTURE_DIR), 'utf8');
const PROGRAMMABLE_FIXTURE = fs.readFileSync(new URL('programmable_effects.dae', FIXTURE_DIR), 'utf8');
const PHYSICS_KINEMATICS_FIXTURE = fs.readFileSync(new URL('physics_kinematics.dae', FIXTURE_DIR), 'utf8');
const MULTISKIN_FIXTURE = fs.readFileSync(new URL('multiskin_chain.dae', FIXTURE_DIR), 'utf8');
const ADVANCED_ANIMATION_FIXTURE = fs.readFileSync(new URL('advanced_animation.dae', FIXTURE_DIR), 'utf8');

function close(actual, expected, epsilon = 1e-5, message = '') {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= epsilon,
    `${message} expected ${expected}, got ${actual}`
  );
}

function closeArray(actual, expected, epsilon = 1e-5, message = '') {
  assert.equal(actual.length, expected.length, `${message} length mismatch`);
  for (let i = 0; i < expected.length; i++) {
    close(actual[i], expected[i], epsilon, `${message}[${i}]`);
  }
}

function vec3Close(v, x, y, z, epsilon = 1e-5, message = '') {
  close(v.x, x, epsilon, `${message}.x`);
  close(v.y, y, epsilon, `${message}.y`);
  close(v.z, z, epsilon, `${message}.z`);
}

function cross2Z(a, b, c) {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function vertexAt(mesh, vertexIndex) {
  const o = vertexIndex * 4;
  return [mesh.vertices[o], mesh.vertices[o + 1], mesh.vertices[o + 2]];
}

function assertThrows(label, fn, pattern) {
  let thrown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown instanceof Error, `${label}: expected an Error to be thrown`);
  if (pattern) {
    assert.match(thrown.message, pattern, `${label}: unexpected message "${thrown.message}"`);
  }
  return thrown;
}

function daeRoot(body, version = '1.4.1') {
  return `<?xml version="1.0" encoding="utf-8"?>
<COLLADA xmlns="http://www.collada.org/2005/11/COLLADASchema" version="${version}">
${body}
</COLLADA>`;
}

const POSITION_SOURCE = `
  <source id="p"><float_array id="pa" count="9">0 0 0 1 0 0 0 1 0</float_array>
    <technique_common><accessor source="#pa" count="3" stride="3">
      <param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/>
    </accessor></technique_common>
  </source>`;
const NORMAL_SOURCE = `
  <source id="n"><float_array id="na" count="9">0 0 1 0 0 1 0 0 1</float_array>
    <technique_common><accessor source="#na" count="3" stride="3">
      <param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/>
    </accessor></technique_common>
  </source>`;

// ---------------------------------------------------------------------------
// 1. Public real-world fixture smoke test (BSD-3-Clause, see test-assets README)
// ---------------------------------------------------------------------------
{
  const model = new DAELoader().parse(REAL_DAE);
  assert.equal(model.format, 'dae');
  assert.equal(model.metadata.colladaVersion, '1.4.1');
  assert.equal(model.metadata.version, '1.4.1');
  assert.equal(model.metadata.unit.name, 'meter');
  assert.equal(model.metadata.unit.meter, 1);
  assert.equal(model.metadata.upAxis, 'Y_UP'); // missing up_axis -> COLLADA default
  assert.equal(model.metadata.created, '2016-08-28T22:17:50');
  assert.equal(model.metadata.modified, '2016-08-28T22:17:50');
  assert.equal(model.meshes.length, 1);
  const mesh = model.meshes[0];
  assert.equal(mesh.name, 'triangle');
  assert.equal(mesh.faces.length, 1);
  assert.deepEqual(Array.from(mesh.vertices), [
    0, 0, 1, 1,
    0, 1, 0, 1,
    1, 0, 0, 1
  ]);
  assert.deepEqual(Array.from(mesh.faces[0].vertexIndices), [0, 1, 2]);
  assert.equal(mesh.normals, undefined);
  assert.equal(mesh.textureCoordinates, undefined);
  assert.equal(model.nodes.length, 1);
  assert.equal(model.nodes[0].meshIndex, 0);
  assert.equal(model.nodes[0].name, 'Node');
  assert.deepEqual(Array.from(model.nodes[0].worldTransform), [
    1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1
  ]);
}

// ---------------------------------------------------------------------------
// 2. Full geometry/material/effect/scene fixture
// ---------------------------------------------------------------------------
const SHAPES_POSITIONS = [
  [0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0],
  [2, 0, 0], [2, 1, 0], [10, 0, 0], [11, 0, 0], [11, 1, 0], [10, 1, 0],
  [20, 0, 0], [20, 1, 0],
  [10.25, 0.25, 0], [10.75, 0.25, 0], [10.75, 0.75, 0], [10.25, 0.75, 0]
];

function buildShapesDae() {
  const rawPos = [999, ...SHAPES_POSITIONS.flatMap(([x, y, z]) => [x, y, z, 888, 777])];
  const rawNorm = Array.from({ length: 16 }, () => [0, 0, 1, 777]).flat();
  const rawUv0 = Array.from({ length: 16 }, (_, i) => [i * 0.01, i * 0.02, 999]).flat();
  const rawUv1 = Array.from({ length: 16 }, (_, i) => [0.1 + i * 0.01, 0.2 + i * 0.01]).flat();
  const colors = Array.from({ length: 16 }, (_, i) =>
    i === 0 ? [1, 0, 0, 1] : i === 1 ? [0, 1, 0, 0.5] : i === 2 ? [0, 0, 1, 1] : [0.2, 0.3, 0.4, 1]
  );
  const rawCol = [111, 222, ...colors.flatMap(([r, g, b, a]) => [r, g, b, a, 333, 444])];
  const rawTan = Array.from({ length: 16 }, (_, i) =>
    i === 0 ? [1, 0, 0, 1] : i === 1 ? [0, 1, 0, -1] : [0, 0, 1, 1]
  ).flat();
  const rawBin = Array.from({ length: 16 }, () => [0, 1, 0]).flat();
  const p = rows => rows.flat().join(' ');
  const triP = p([[0, 0, 0, 0, 0, 0, 0], [1, 1, 1, 1, 1, 1, 1], [2, 2, 2, 2, 2, 2, 2]]);
  const polyP = p([
    [0, 0, 0], [1, 1, 1], [2, 2, 2], [3, 3, 3],
    [1, 1, 1], [4, 4, 4], [5, 5, 5]
  ]);
  const quadP = p([[6, 6], [7, 7], [8, 8], [9, 9]]);
  const phOuterP = p([[6, 6], [7, 7], [8, 8], [9, 9]]);
  const phHoleP = p([[12, 12], [13, 13], [14, 14], [15, 15]]);
  const stripP = p([[0, 0], [1, 1], [3, 3], [2, 2], [-1, -1], [4, 4], [5, 5], [1, 1]]);
  const fanP = p([[0, 0], [4, 4], [5, 5], [2, 2]]);
  return `<?xml version="1.0" encoding="utf-8"?>
<c:COLLADA xmlns:c="http://www.collada.org/2005/11/COLLADASchema" version="1.4.1">
 <c:asset>
  <c:contributor>
    <c:author>Ada Lovelace</c:author>
    <c:authoring_tool>TestDCC 1.0</c:authoring_tool>
    <c:copyright>CC0</c:copyright>
  </c:contributor>
  <c:created>2024-01-02T03:04:05Z</c:created>
  <c:modified>2024-02-03T04:05:06Z</c:modified>
  <c:unit name="inch" meter="0.0254"/>
  <c:up_axis>Z_UP</c:up_axis>
 </c:asset>
 <c:library_images>
  <c:image id="img-diff" name="DiffuseImage"><c:init_from>textures/albedo.png</c:init_from></c:image>
  <c:image id="img-spec"><c:init_from>data:image/png;base64,iVBORw0KGgo=</c:init_from></c:image>
 </c:library_images>
 <c:library_effects>
  <c:effect id="eff-phong" name="PhongEffect">
   <c:profile_COMMON>
    <c:newparam sid="diffSurface"><c:surface type="2D"><c:init_from>img-diff</c:init_from></c:surface></c:newparam>
    <c:newparam sid="diffSampler"><c:sampler2D><c:source>diffSurface</c:source></c:sampler2D></c:newparam>
    <c:technique sid="common"><c:phong>
      <c:ambient><c:color>0.1 0.2 0.3 1</c:color></c:ambient>
      <c:diffuse><c:texture texture="diffSampler" texcoord="UVMap"/></c:diffuse>
      <c:specular><c:texture texture="img-spec" texcoord="SpecUV"/></c:specular>
      <c:emission><c:color>0.4 0.5 0.6 1</c:color></c:emission>
      <c:transparent opaque="A_ONE"><c:color>1 0 0.5 0.5</c:color></c:transparent>
      <c:transparency><c:float>0.8</c:float></c:transparency>
      <c:shininess><c:float>42.5</c:float></c:shininess>
      <c:reflective><c:color>0.7 0.8 0.9 1</c:color></c:reflective>
      <c:reflectivity><c:float>0.25</c:float></c:reflectivity>
      <c:index_of_refraction><c:float>1.5</c:float></c:index_of_refraction>
    </c:phong></c:technique>
   </c:profile_COMMON>
  </c:effect>
  <c:effect id="eff-lambert"><c:profile_COMMON><c:technique sid="common"><c:lambert>
    <c:ambient><c:color>0.05 0.05 0.05</c:color></c:ambient>
    <c:diffuse><c:color>0.2 0.4 0.6 1</c:color></c:diffuse>
  </c:lambert></c:technique></c:profile_COMMON></c:effect>
  <c:effect id="eff-const"><c:profile_COMMON><c:technique sid="common"><c:constant>
    <c:emission><c:color>0.9 0.8 0.7 1</c:color></c:emission>
  </c:constant></c:technique></c:profile_COMMON></c:effect>
 </c:library_effects>
 <c:library_materials>
  <c:material id="mat-phong" name="PhongMat"><c:instance_effect url="#eff-phong"/></c:material>
  <c:material id="mat-lambert" name="LambertMat"><c:instance_effect url="#eff-lambert"/></c:material>
  <c:material id="mat-const" name="ConstMat"><c:instance_effect url="#eff-const"/></c:material>
 </c:library_materials>
 <c:library_geometries>
  <c:geometry id="geo-shapes" name="Shapes">
   <c:mesh>
    <c:source id="pos-src">
      <c:float_array id="pos-arr" count="${rawPos.length}">${rawPos.join(' ')}</c:float_array>
      <c:technique_common><c:accessor source="#pos-arr" count="${SHAPES_POSITIONS.length}" offset="1" stride="5">
        <c:param name="X" type="float"/><c:param name="Y" type="float"/><c:param name="Z" type="float"/>
      </c:accessor></c:technique_common>
    </c:source>
    <c:source id="norm-src">
      <c:float_array id="norm-arr" count="${rawNorm.length}">${rawNorm.join(' ')}</c:float_array>
      <c:technique_common><c:accessor source="#norm-arr" count="16" stride="4">
        <c:param name="X" type="float"/><c:param name="Y" type="float"/><c:param name="Z" type="float"/>
      </c:accessor></c:technique_common>
    </c:source>
    <c:source id="uv0-src">
      <c:float_array id="uv0-arr" count="${rawUv0.length}">${rawUv0.join(' ')}</c:float_array>
      <c:technique_common><c:accessor source="#uv0-arr" count="16" stride="3">
        <c:param name="S" type="float"/><c:param name="T" type="float"/>
      </c:accessor></c:technique_common>
    </c:source>
    <c:source id="uv1-src">
      <c:float_array id="uv1-arr" count="${rawUv1.length}">${rawUv1.join(' ')}</c:float_array>
      <c:technique_common><c:accessor source="#uv1-arr" count="16" stride="2">
        <c:param name="S" type="float"/><c:param name="T" type="float"/>
      </c:accessor></c:technique_common>
    </c:source>
    <c:source id="col-src">
      <c:float_array id="col-arr" count="${rawCol.length}">${rawCol.join(' ')}</c:float_array>
      <c:technique_common><c:accessor source="#col-arr" count="16" offset="2" stride="6">
        <c:param name="R" type="float"/><c:param name="G" type="float"/><c:param name="B" type="float"/><c:param name="A" type="float"/>
      </c:accessor></c:technique_common>
    </c:source>
    <c:source id="tan-src">
      <c:float_array id="tan-arr" count="${rawTan.length}">${rawTan.join(' ')}</c:float_array>
      <c:technique_common><c:accessor source="#tan-arr" count="16" stride="4">
        <c:param name="X" type="float"/><c:param name="Y" type="float"/><c:param name="Z" type="float"/><c:param name="W" type="float"/>
      </c:accessor></c:technique_common>
    </c:source>
    <c:source id="bin-src">
      <c:float_array id="bin-arr" count="${rawBin.length}">${rawBin.join(' ')}</c:float_array>
      <c:technique_common><c:accessor source="#bin-arr" count="16" stride="3">
        <c:param name="X" type="float"/><c:param name="Y" type="float"/><c:param name="Z" type="float"/>
      </c:accessor></c:technique_common>
    </c:source>
    <c:vertices id="verts"><c:input semantic="POSITION" source="#pos-src"/></c:vertices>
    <c:triangles name="tri" material="symA" count="1">
      <c:input semantic="VERTEX" source="#verts" offset="0"/>
      <c:input semantic="NORMAL" source="#norm-src" offset="1"/>
      <c:input semantic="TEXCOORD" source="#uv0-src" offset="2" set="0"/>
      <c:input semantic="TEXCOORD" source="#uv1-src" offset="3" set="1"/>
      <c:input semantic="COLOR" source="#col-src" offset="4" set="0"/>
      <c:input semantic="TANGENT" source="#tan-src" offset="5"/>
      <c:input semantic="TEXBINORMAL" source="#bin-src" offset="6"/>
      <c:p>${triP}</c:p>
    </c:triangles>
    <c:polylist name="polys" material="symB" count="2">
      <c:input semantic="VERTEX" source="#verts" offset="0"/>
      <c:input semantic="NORMAL" source="#norm-src" offset="1"/>
      <c:input semantic="TEXCOORD" source="#uv0-src" offset="2" set="0"/>
      <c:vcount>4 3</c:vcount>
      <c:p>${polyP}</c:p>
    </c:polylist>
    <c:polygons name="holed" material="symA" count="2">
      <c:input semantic="VERTEX" source="#verts" offset="0"/>
      <c:input semantic="TEXCOORD" source="#uv0-src" offset="1" set="0"/>
      <c:p>${quadP}</c:p>
      <c:ph><c:p>${phOuterP}</c:p><c:h>${phHoleP}</c:h></c:ph>
    </c:polygons>
    <c:tristrips name="strip" material="symB" count="1">
      <c:input semantic="VERTEX" source="#verts" offset="0"/>
      <c:input semantic="TEXCOORD" source="#uv0-src" offset="1" set="0"/>
      <c:p>${stripP}</c:p>
    </c:tristrips>
    <c:trifans name="fan" material="symC" count="1">
      <c:input semantic="VERTEX" source="#verts" offset="0"/>
      <c:input semantic="TEXCOORD" source="#uv0-src" offset="1" set="0"/>
      <c:p>${fanP}</c:p>
    </c:trifans>
   </c:mesh>
  </c:geometry>
 </c:library_geometries>
 <c:library_visual_scenes>
  <c:visual_scene id="vs-main" name="MainScene">
   <c:node id="node-shapes" name="ShapesNode" type="NODE">
    <c:instance_geometry url="#geo-shapes">
     <c:bind_material><c:technique_common>
      <c:instance_material symbol="symA" target="#mat-phong"/>
      <c:instance_material symbol="symB" target="#mat-lambert"/>
      <c:instance_material symbol="symC" target="#mat-const"/>
     </c:technique_common></c:bind_material>
    </c:instance_geometry>
   </c:node>
  </c:visual_scene>
 </c:library_visual_scenes>
 <c:scene><c:instance_visual_scene url="#vs-main"/></c:scene>
</c:COLLADA>`;
}

{
  const model = new DAELoader().parse(buildShapesDae());
  assert.equal(model.format, 'dae');
  assert.equal(model.metadata.colladaVersion, '1.4.1');
  assert.equal(model.metadata.unit.name, 'inch');
  assert.equal(model.metadata.unit.meter, 0.0254);
  assert.equal(model.metadata.unitMeter, 0.0254);
  assert.equal(model.metadata.upAxis, 'Z_UP');
  assert.equal(model.metadata.author, 'Ada Lovelace');
  assert.equal(model.metadata.authoringTool, 'TestDCC 1.0');
  assert.equal(model.metadata.created, '2024-01-02T03:04:05Z');
  assert.equal(model.metadata.modified, '2024-02-03T04:05:06Z');
  assert.deepEqual(model.metadata.selectedVisualScene, { id: 'vs-main', name: 'MainScene' });
  // unit/up-axis are metadata only: no implicit scale/axis conversion.
  assert.deepEqual(Array.from(model.meshes[0].vertices.slice(0, 4)), [0, 0, 0, 1]);

  assert.deepEqual(Object.keys(model.materials), ['PhongMat', 'LambertMat', 'ConstMat']);
  const phong = model.materials.PhongMat;
  vec3Close(phong.ambient, 0.1, 0.2, 0.3);
  vec3Close(phong.emissive, 0.4, 0.5, 0.6);
  vec3Close(phong.transparentColor, 1, 0, 0.5);
  vec3Close(phong.reflectionColor, 0.7, 0.8, 0.9);
  close(phong.opacity, 0.4); // transparent alpha 0.5 * transparency 0.8 (A_ONE)
  close(phong.transparencyFactor, 0.8);
  close(phong.specularExponent, 42.5);
  close(phong.reflectionFactor, 0.25);
  close(phong.opticalDensity, 1.5);
  assert.equal(phong.diffuseMap.file, 'textures/albedo.png');
  assert.equal(phong.diffuseMap.uvSet, 'UVMap');
  assert.equal(phong.specularMap.file, 'data:image/png;base64,iVBORw0KGgo=');
  assert.equal(phong.specularMap.uvSet, 'SpecUV');
  assert.ok(phong.specularMap.embeddedContent instanceof Uint8Array);
  assert.deepEqual(Array.from(phong.specularMap.embeddedContent), [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(phong.textures.length, 2);
  const lambert = model.materials.LambertMat;
  vec3Close(lambert.ambient, 0.05, 0.05, 0.05);
  vec3Close(lambert.diffuse, 0.2, 0.4, 0.6);
  assert.equal(lambert.emissive, undefined);
  vec3Close(model.materials.ConstMat.emissive, 0.9, 0.8, 0.7);

  assert.equal(model.meshes.length, 1);
  const mesh = model.meshes[0];
  assert.equal(mesh.name, 'Shapes');
  assert.equal(mesh.faces.length, 17);
  assert.equal(mesh.vertices.length, 14 * 4); // unique positions from 14 referenced source vertices
  closeArray(Array.from(mesh.vertices.slice(0, 16)), [
    0, 0, 0, 1,
    1, 0, 0, 1,
    1, 1, 0, 1,
    0, 1, 0, 1
  ]);
  assert.equal(mesh.normals.length, 33 * 3);
  assert.equal(mesh.textureCoordinates.length, 33 * 2);
  assert.equal(mesh.colors.length, 33 * 3);
  assert.equal(mesh.colorAlphas.length, 33);
  assert.equal(mesh.tangents.length, 33 * 4);
  assert.equal(mesh.uvSetName, 'TEXCOORD0');
  assert.equal(mesh.uvSets.length, 2);
  assert.equal(mesh.uvSets[0].name, 'TEXCOORD0');
  assert.equal(mesh.uvSets[1].name, 'TEXCOORD1');
  assert.equal(mesh.uvSets[0].textureCoordinates, mesh.textureCoordinates);
  assert.equal(mesh.uvSets[1].textureCoordinates.length, 33 * 2);
  assert.equal(mesh.normalSets, undefined);
  assert.equal(mesh.colorSets, undefined);
  assert.equal(mesh.tangentSets, undefined);
  assert.equal(mesh.binormals.length, 33 * 3);
  assert.equal(mesh.binormalSetName, 'BINORMAL0');

  const [triFace, quadFace, polyTri, plainPoly, ...rest] = mesh.faces;
  assert.deepEqual(Array.from(triFace.vertexIndices), [0, 1, 2]);
  assert.deepEqual(Array.from(triFace.textureIndices), [0, 1, 2]);
  assert.deepEqual(Array.from(triFace.normalIndices), [0, 1, 2]);
  assert.deepEqual(Array.from(triFace.colorIndices), [0, 1, 2]);
  assert.deepEqual(Array.from(triFace.tangentIndices), [0, 1, 2]);
  assert.deepEqual(Array.from(triFace.binormalIndices), [0, 1, 2]);
  assert.equal(triFace.material, 'PhongMat');
  assert.equal(triFace.group, 'tri');
  closeArray(Array.from(mesh.colors.slice(0, 9)), [1, 0, 0, 0, 1, 0, 0, 0, 1]);
  closeArray(Array.from(mesh.colorAlphas.slice(0, 4)), [1, 0.5, 1, 1]);
  closeArray(Array.from(mesh.normals.slice(0, 9)), [0, 0, 1, 0, 0, 1, 0, 0, 1]);
  closeArray(Array.from(mesh.tangents.slice(0, 12)), [1, 0, 0, 1, 0, 1, 0, -1, 0, 0, 1, 1]);
  closeArray(Array.from(mesh.textureCoordinates.slice(0, 6)), [0, 0, 0.01, 0.02, 0.02, 0.04]);
  closeArray(Array.from(mesh.uvSets[1].textureCoordinates.slice(0, 6)), [0.1, 0.2, 0.11, 0.21, 0.12, 0.22]);
  // Primitive lacking UV set 1 receives zeros in the aligned secondary array.
  closeArray(Array.from(mesh.uvSets[1].textureCoordinates.slice(6, 10)), [0, 0, 0, 0]);
  closeArray(Array.from(mesh.binormals.slice(0, 9)), [0, 1, 0, 0, 1, 0, 0, 1, 0]);

  assert.equal(quadFace.vertexIndices.length, 4);
  assert.deepEqual(Array.from(quadFace.vertexIndices), [0, 1, 2, 3]);
  assert.deepEqual(Array.from(quadFace.textureIndices), [3, 4, 5, 6]);
  assert.deepEqual(Array.from(quadFace.normalIndices), [3, 4, 5, 6]);
  assert.equal(quadFace.colorIndices, undefined);
  assert.equal(quadFace.tangentIndices.length, 0);
  assert.equal(quadFace.binormalIndices, undefined);
  assert.equal(quadFace.material, 'LambertMat');
  assert.deepEqual(Array.from(polyTri.vertexIndices), [1, 4, 5]);
  assert.equal(polyTri.material, 'LambertMat');
  assert.equal(plainPoly.vertexIndices.length, 4);
  assert.deepEqual(Array.from(plainPoly.vertexIndices), [6, 7, 8, 9]);
  assert.equal(plainPoly.material, 'PhongMat');

  // Hole triangulation: 8 triangles, total area = 1 - 0.25 = 0.75, CCW, UV/vertex aligned.
  const holeFaces = rest.slice(0, 8);
  assert.equal(holeFaces.length, 8);
  let holeArea = 0;
  for (const face of holeFaces) {
    assert.equal(face.vertexIndices.length, 3);
    assert.equal(face.textureIndices.length, 3);
    assert.equal(face.material, 'PhongMat');
    const points = Array.from(face.vertexIndices, vi => vertexAt(mesh, vi));
    const area2 = cross2Z(points[0], points[1], points[2]);
    assert.ok(area2 > 0, 'hole triangle must remain CCW');
    holeArea += area2 / 2;
    for (let ci = 0; ci < 3; ci++) {
      const vi = face.vertexIndices[ci];
      const ti = face.textureIndices[ci];
      const [x, y] = vertexAt(mesh, vi);
      const rawIndex = SHAPES_POSITIONS.findIndex(([px, py]) => Math.abs(px - x) < 1e-6 && Math.abs(py - y) < 1e-6);
      assert.ok(rawIndex >= 0);
      close(mesh.textureCoordinates[ti * 2], rawIndex * 0.01, 1e-5, 'hole uv u');
      close(mesh.textureCoordinates[ti * 2 + 1], rawIndex * 0.02, 1e-5, 'hole uv v');
    }
  }
  close(holeArea, 0.75, 1e-5, 'hole polygon area');

  // tristrips: 4 vertices (2 triangles) + restart + 3 vertices (1 triangle).
  const stripFaces = rest.slice(8, 11);
  assert.equal(stripFaces.length, 3);
  assert.deepEqual(stripFaces.map(face => Array.from(face.vertexIndices)), [
    [0, 1, 3],
    [3, 1, 2],
    [4, 5, 1]
  ]);
  for (const face of stripFaces) {
    const [a, b, c] = Array.from(face.vertexIndices, vi => vertexAt(mesh, vi));
    assert.ok(cross2Z(a, b, c) > 0, 'strip triangles must preserve common front winding');
    assert.equal(face.normalIndices.length, 0);
    assert.equal(face.material, 'LambertMat');
  }
  const fanFaces = rest.slice(11);
  assert.equal(fanFaces.length, 2);
  assert.deepEqual(fanFaces.map(face => Array.from(face.vertexIndices)), [
    [0, 4, 5],
    [0, 5, 2]
  ]);
  for (const face of fanFaces) {
    const [a, b, c] = Array.from(face.vertexIndices, vi => vertexAt(mesh, vi));
    assert.ok(cross2Z(a, b, c) > 0);
    assert.equal(face.material, 'ConstMat');
  }
}

// ---------------------------------------------------------------------------
// 2b. F-08: texture-driven transparency must not synthesize scalar opacity; literal RGB_ONE stays computed.
// ---------------------------------------------------------------------------
{
  const text = daeRoot(`
  <library_images>
    <image id="img-alpha"><init_from>textures/alpha.png</init_from></image>
  </library_images>
  <library_effects>
    <effect id="e-zero"><profile_COMMON>
      <newparam sid="alphaSurface"><surface type="2D"><init_from>img-alpha</init_from></surface></newparam>
      <newparam sid="alphaSampler"><sampler2D><source>alphaSurface</source></sampler2D></newparam>
      <technique sid="common"><phong>
        <diffuse><color>0.2 0.4 0.6 1</color></diffuse>
        <transparent opaque="RGB_ZERO"><texture texture="alphaSampler" texcoord="UV0"/></transparent>
      </phong></technique>
    </profile_COMMON></effect>
    <effect id="e-one"><profile_COMMON><technique sid="common"><phong>
      <transparent opaque="RGB_ONE"><color>0.5 0.5 0.5 0.2</color></transparent>
      <transparency><float>0.8</float></transparency>
    </phong></technique></profile_COMMON></effect>
    <effect id="e-trans-tex"><profile_COMMON>
      <newparam sid="alphaSurface"><surface type="2D"><init_from>img-alpha</init_from></surface></newparam>
      <newparam sid="alphaSampler"><sampler2D><source>alphaSurface</source></sampler2D></newparam>
      <technique sid="common"><phong>
        <transparent opaque="RGB_ZERO"><color>1 1 1 1</color></transparent>
        <transparency><texture texture="alphaSampler" texcoord="UV0"/></transparency>
      </phong></technique>
    </profile_COMMON></effect>
  </library_effects>
  <library_materials>
    <material id="m-zero" name="AlphaZero"><instance_effect url="#e-zero"/></material>
    <material id="m-one" name="AlphaOne"><instance_effect url="#e-one"/></material>
    <material id="m-trans-tex" name="TransTex"><instance_effect url="#e-trans-tex"/></material>
  </library_materials>`);
  const model = new DAELoader().parse(text);

  // RGB_ZERO texture: must remain texture-driven (no scalar opacity=0), mode recorded on material + alphaMap.
  const zero = model.materials.AlphaZero;
  assert.equal(zero.opacity, undefined);
  assert.equal('opacity' in zero, false);
  assert.equal(zero.alphaMap.file, 'textures/alpha.png');
  assert.equal(zero.alphaMap.uvSet, 'UV0');
  assert.equal(zero.alphaMap.opaqueMode, 'RGB_ZERO');
  assert.equal(zero.transparentOpaqueMode, 'RGB_ZERO');
  assert.equal(zero.transparentAsTexture, true);
  assert.equal(zero.opacitySource, 'texture');
  assert.equal(zero.transparentColor, undefined);
  assert.equal(zero.textures.length, 1);
  assert.deepEqual(zero.textures[0], zero.alphaMap);

  // Literal RGB_ONE: luminance(0.5,0.5,0.5) * 0.8 = 0.4 (computed scalar preserved).
  const one = model.materials.AlphaOne;
  close(one.opacity, 0.4);
  close(one.transparencyFactor, 0.8);
  assert.equal(one.transparentOpaqueMode, 'RGB_ONE');
  assert.equal(one.transparentAsTexture, false);
  assert.equal(one.transparencyMode, 'float');
  assert.equal(one.opacitySource, 'computed');
  assert.equal(one.alphaMap, undefined);

  // Texture on <transparency> with literal transparent color: still texture-driven, map + mode retained.
  const transTex = model.materials.TransTex;
  assert.equal(transTex.opacity, undefined);
  assert.equal(transTex.alphaMap, undefined);
  assert.equal(transTex.transparencyMap.file, 'textures/alpha.png');
  assert.equal(transTex.transparencyMap.uvSet, 'UV0');
  assert.equal(transTex.transparencyMap.opaqueMode, 'RGB_ZERO');
  assert.equal(transTex.transparentOpaqueMode, 'RGB_ZERO');
  assert.equal(transTex.transparentAsTexture, false);
  assert.equal(transTex.transparencyAsTexture, true);
  assert.equal(transTex.transparencyMode, 'texture');
  assert.equal(transTex.opacitySource, 'texture');
  vec3Close(transTex.transparentColor, 1, 1, 1);
}

// ---------------------------------------------------------------------------
// 3. Nested <vertices> inputs, shared offsets, unnamed accessor params, multi color sets
// ---------------------------------------------------------------------------
{
  const text = daeRoot(`
  <library_geometries><geometry id="g"><mesh>
    <source id="p"><float_array id="pa" count="12">0 999 0 0  1 999 0 0  0 999 1 0</float_array>
      <technique_common><accessor source="#pa" count="3" stride="4">
        <param name="X" type="float"/><param type="float"/><param name="Y" type="float"/><param name="Z" type="float"/>
      </accessor></technique_common>
    </source>
    <source id="n"><float_array id="na" count="9">0 0 1 0 0 1 0 0 1</float_array>
      <technique_common><accessor source="#na" count="3" stride="3">
        <param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/>
      </accessor></technique_common>
    </source>
    <source id="uv0"><float_array id="uv0a" count="6">0 0 1 0 0 1</float_array>
      <technique_common><accessor source="#uv0a" count="3" stride="2"><param name="S" type="float"/><param name="T" type="float"/></accessor></technique_common>
    </source>
    <source id="uv1"><float_array id="uv1a" count="6">0.5 0.5 0.6 0.6 0.7 0.7</float_array>
      <technique_common><accessor source="#uv1a" count="3" stride="2"><param name="S" type="float"/><param name="T" type="float"/></accessor></technique_common>
    </source>
    <source id="c0"><float_array id="c0a" count="12">1 0 0 1 0 1 0 1 0 0 1 1</float_array>
      <technique_common><accessor source="#c0a" count="3" stride="4">
        <param name="R" type="float"/><param name="G" type="float"/><param name="B" type="float"/><param name="A" type="float"/>
      </accessor></technique_common>
    </source>
    <source id="c1"><float_array id="c1a" count="9">0.1 0.2 0.3 0.4 0.5 0.6 0.7 0.8 0.9</float_array>
      <technique_common><accessor source="#c1a" count="3" stride="3"><param name="R" type="float"/><param name="G" type="float"/><param name="B" type="float"/></accessor></technique_common>
    </source>
    <vertices id="verts"><input semantic="POSITION" source="#p"/><input semantic="NORMAL" source="#n"/></vertices>
    <triangles count="1">
      <input semantic="VERTEX" source="#verts" offset="0"/>
      <input semantic="TEXCOORD" source="#uv0" offset="1" set="0"/>
      <input semantic="COLOR" source="#c0" offset="1" set="0"/>
      <input semantic="TEXCOORD1" source="#uv1" offset="2"/>
      <input semantic="COLOR_1" source="#c1" offset="2"/>
      <p>0 0 0 1 1 1 2 2 2</p>
    </triangles>
  </mesh></geometry></library_geometries>`);
  const model = new DAELoader().parse(text);
  const mesh = model.meshes[0];
  closeArray(Array.from(mesh.vertices), [0, 0, 0, 1, 1, 0, 0, 1, 0, 1, 0, 1]);
  closeArray(Array.from(mesh.normals), [0, 0, 1, 0, 0, 1, 0, 0, 1]);
  assert.deepEqual(Array.from(mesh.faces[0].normalIndices), [0, 1, 2]);
  assert.equal(mesh.uvSets.length, 2);
  closeArray(Array.from(mesh.uvSets[1].textureCoordinates), [0.5, 0.5, 0.6, 0.6, 0.7, 0.7]);
  assert.equal(mesh.colorSets.length, 2);
  closeArray(Array.from(mesh.colors), [1, 0, 0, 0, 1, 0, 0, 0, 1]);
  closeArray(Array.from(mesh.colorAlphas), [1, 1, 1]);
  closeArray(Array.from(mesh.colorSets[1].colors), [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]);
  assert.equal(mesh.colorSets[1].colorAlphas, undefined);
  assert.equal(mesh.colorSets[0].colors, mesh.colors);
  assert.equal(mesh.colorSets[0].colorAlphas, mesh.colorAlphas);
  assert.equal(mesh.uvSets[0].textureCoordinates, mesh.textureCoordinates);
}

// Offset gaps (maxOffset=2, no input at offset=1) and unused interleaved slots.
{
  const text = daeRoot(`
  <library_geometries><geometry id="gap"><mesh>
    ${POSITION_SOURCE}
    <source id="uv"><float_array id="uva" count="6">0 0 0.5 0.5 1 1</float_array>
      <technique_common><accessor source="#uva" count="3" stride="2"><param name="S" type="float"/><param name="T" type="float"/></accessor></technique_common>
    </source>
    <vertices id="verts"><input semantic="POSITION" source="#p"/></vertices>
    <triangles count="1">
      <input semantic="VERTEX" source="#verts" offset="0"/>
      <input semantic="TEXCOORD" source="#uv" offset="2" set="0"/>
      <p>0 999 0 1 999 1 2 999 2</p>
    </triangles>
  </mesh></geometry></library_geometries>
  ${sceneBlock(`<node><instance_geometry url="#gap"/></node>`)}`);
  const model = new DAELoader().parse(text);
  const mesh = model.meshes[0];
  closeArray(Array.from(mesh.vertices), [0, 0, 0, 1, 1, 0, 0, 1, 0, 1, 0, 1]);
  closeArray(Array.from(mesh.textureCoordinates), [0, 0, 0.5, 0.5, 1, 1]);
  assert.deepEqual(Array.from(mesh.faces[0].textureIndices), [0, 1, 2]);
}

// COLLADA 1.5.0 + <init_from><ref> image syntax.
{
  const text = daeRoot(`
  <library_images><image id="img15"><init_from><ref>textures/v15.png</ref></init_from></image></library_images>
  <library_effects><effect id="e15"><profile_COMMON><technique><lambert>
    <diffuse><texture texture="img15" texcoord="CHANNEL0"/></diffuse>
  </lambert></technique></profile_COMMON></effect></library_effects>
  <library_materials><material id="m15" name="Mat15"><instance_effect url="#e15"/></material></library_materials>
  ${geometryBlock({ id: 'g15' })}
  ${sceneBlock(`<node><instance_geometry url="#g15"><bind_material><technique_common><instance_material symbol="sym" target="#m15"/></technique_common></bind_material></instance_geometry></node>`)}`, '1.5.0');
  const model = new DAELoader().parse(text);
  assert.equal(model.metadata.colladaVersion, '1.5.0');
  assert.equal(model.materials.Mat15.diffuseMap.file, 'textures/v15.png');
  assert.equal(model.materials.Mat15.diffuseMap.uvSet, 'CHANNEL0');
}

// ---------------------------------------------------------------------------
// 4. Transforms: COLLADA matrix row-major storage, postmultiplication order,
//    skew/lookat, nested world=local*parent, inverse-transpose normals,
//    secondary normal/tangent sets.
// ---------------------------------------------------------------------------

function geometryBlock({
  id = 'geo',
  positions = [1, 0, 0, 0, 1, 0, 0, 0, 1],
  normals = [0, 0, 1, 0, 0, 1, 0, 0, 1],
  tangents = [0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1],
  uvs = [0, 0, 1, 0, 0, 1],
  extraSources = '',
  inputs = '',
  primitive = `<triangles count="1">
      <input semantic="VERTEX" source="#${id}-verts" offset="0"/>
      <input semantic="NORMAL" source="#${id}-norm" offset="1"/>
      <input semantic="TANGENT" source="#${id}-tan" offset="2"/>
      <input semantic="TEXCOORD" source="#${id}-uv" offset="3" set="0"/>
      <p>0 0 0 0 1 1 1 1 2 2 2 2</p>
    </triangles>`
}) {
  const vCount = positions.length / 3;
  return `<library_geometries><geometry id="${id}" name="${id}"><mesh>
    <source id="${id}-pos"><float_array id="${id}-pa" count="${positions.length}">${positions.join(' ')}</float_array>
      <technique_common><accessor source="#${id}-pa" count="${vCount}" stride="3">
        <param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/>
      </accessor></technique_common>
    </source>
    <source id="${id}-norm"><float_array id="${id}-na" count="${normals.length}">${normals.join(' ')}</float_array>
      <technique_common><accessor source="#${id}-na" count="${normals.length / 3}" stride="3">
        <param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/>
      </accessor></technique_common>
    </source>
    <source id="${id}-tan"><float_array id="${id}-ta" count="${tangents.length}">${tangents.join(' ')}</float_array>
      <technique_common><accessor source="#${id}-ta" count="${tangents.length / 4}" stride="4">
        <param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/><param name="W" type="float"/>
      </accessor></technique_common>
    </source>
    <source id="${id}-uv"><float_array id="${id}-ua" count="${uvs.length}">${uvs.join(' ')}</float_array>
      <technique_common><accessor source="#${id}-ua" count="${uvs.length / 2}" stride="2">
        <param name="S" type="float"/><param name="T" type="float"/>
      </accessor></technique_common>
    </source>
    ${extraSources}
    <vertices id="${id}-verts"><input semantic="POSITION" source="#${id}-pos"/></vertices>
    ${primitive}
  </mesh></geometry></library_geometries>`;
}

function sceneBlock(nodes, id = 'scene') {
  return `<library_visual_scenes><visual_scene id="${id}" name="${id}">${nodes}</visual_scene></library_visual_scenes>
  <scene><instance_visual_scene url="#${id}"/></scene>`;
}

// 4a. Nested rotate/translate hierarchy, world = local * parent.
{
  const text = daeRoot(`${geometryBlock({ id: 'geo-tri' })}
  ${sceneBlock(`
    <node id="parent" name="Parent">
      <translate>10 0 0</translate>
      <rotate>0 0 1 90</rotate>
      <node id="child" name="Child">
        <translate>0 1 0</translate>
        <rotate>1 0 0 90</rotate>
        <instance_geometry url="#geo-tri"/>
      </node>
    </node>`)}`);
  const model = new DAELoader().parse(text);
  assert.equal(model.nodes.length, 2);
  const [parent, child] = model.nodes;
  assert.equal(parent.id, 'parent');
  assert.equal(parent.parent, undefined);
  assert.equal(child.parent, 0);
  assert.equal(child.meshIndex, 0);
  closeArray(Array.from(child.localTransform).slice(12, 15), [0, 1, 0]);
  closeArray(Array.from(child.worldTransform).slice(12, 15), [9, 0, 0]);
  const mesh = model.meshes[0];
  closeArray(Array.from(mesh.vertices), [
    9, 1, 0, 1,
    9, 0, 1, 1,
    10, 0, 0, 1
  ], 1e-5, 'nested baked positions');
  closeArray(Array.from(mesh.normals), [
    1, 0, 0,
    1, 0, 0,
    1, 0, 0
  ], 1e-5, 'nested baked normals');
  closeArray(Array.from(mesh.tangents), [
    0, 0, 1, 1,
    0, 0, 1, 1,
    0, 0, 1, 1
  ], 1e-5, 'nested baked tangents');
  closeArray(Array.from(child.meshWorldTransform), Array.from(child.worldTransform), 1e-6);
}

// 4b. <matrix> XML is column-vector math written row-by-row: translation at 3/7/11,
//     transposed into project row-vector matrix (translation at 12/13/14).
{
  const model = new DAELoader().parse(daeRoot(`${geometryBlock({ id: 'g' })}
  ${sceneBlock(`<node id="m"><matrix>1 0 0 2  0 1 0 3  0 0 1 4  0 0 0 1</matrix><instance_geometry url="#g"/></node>`)}`));
  closeArray(Array.from(model.nodes[0].localTransform).slice(12, 15), [2, 3, 4]);
  closeArray(Array.from(model.meshes[0].vertices), [3, 3, 4, 1, 2, 4, 4, 1, 2, 3, 5, 1]);
}
{
  // Column-vector +90° Z rotation written row-by-row in XML.
  const model = new DAELoader().parse(daeRoot(`${geometryBlock({ id: 'g' })}
  ${sceneBlock(`<node id="m"><matrix>0 -1 0 0  1 0 0 0  0 0 1 0  0 0 0 1</matrix><instance_geometry url="#g"/></node>`)}`));
  closeArray(Array.from(model.meshes[0].vertices).slice(0, 4), [0, 1, 0, 1]);
}

// 4c. Transform list order: XML translate, rotate, scale -> point scaled, rotated, translated.
{
  const model = new DAELoader().parse(daeRoot(`${geometryBlock({ id: 'g' })}
  ${sceneBlock(`<node id="trs"><translate>1 0 0</translate><rotate>0 0 1 90</rotate><scale>2 2 2</scale><instance_geometry url="#g"/></node>`)}`));
  closeArray(Array.from(model.meshes[0].vertices), [
    1, 2, 0, 1,
    -1, 0, 0, 1,
    1, 0, 2, 1
  ], 1e-5);
}

// 4d. Non-uniform scale: positions use M, normals use inverse-transpose (normalized),
//     tangents use the linear part; secondary normal/tangent sets transformed as well.
{
  const secondary = `
    <source id="g-n1"><float_array id="g-n1a" count="9">0 1 0 0 1 0 0 1 0</float_array>
      <technique_common><accessor source="#g-n1a" count="3" stride="3">
        <param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/>
      </accessor></technique_common>
    </source>
    <source id="g-t1"><float_array id="g-t1a" count="12">0 1 0 1 0 1 0 1 0 1 0 1</float_array>
      <technique_common><accessor source="#g-t1a" count="3" stride="4">
        <param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/><param name="W" type="float"/>
      </accessor></technique_common>
    </source>`;
  const primitive = `<triangles count="1">
      <input semantic="VERTEX" source="#g-verts" offset="0"/>
      <input semantic="NORMAL" source="#g-norm" offset="1" set="0"/>
      <input semantic="NORMAL" source="#g-n1" offset="1" set="1"/>
      <input semantic="TANGENT" source="#g-tan" offset="2" set="0"/>
      <input semantic="TANGENT" source="#g-t1" offset="2" set="1"/>
      <p>0 0 0 1 1 1 2 2 2</p>
    </triangles>`;
  const model = new DAELoader().parse(daeRoot(`${geometryBlock({
    id: 'g',
    normals: [1, 1, 0, 1, 0, 0, 0, 0, 1],
    tangents: [1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1],
    extraSources: secondary,
    primitive
  })}
  ${sceneBlock(`<node id="scaled"><scale>2 1 1</scale><instance_geometry url="#g"/></node>`)}`));
  const mesh = model.meshes[0];
  closeArray(Array.from(mesh.vertices), [2, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1]);
  closeArray(Array.from(mesh.normals), [
    Math.sqrt(1 / 5), Math.sqrt(4 / 5), 0,
    1, 0, 0,
    0, 0, 1
  ], 1e-5, 'inverse-transpose normals');
  closeArray(Array.from(mesh.tangents), [
    1, 0, 0, 1,
    0, 1, 0, 1,
    0, 0, 1, 1
  ], 1e-5, 'baked normalized tangents');
  assert.equal(mesh.normalSets.length, 2);
  assert.equal(mesh.normalSets[0].normals, mesh.normals);
  closeArray(Array.from(mesh.normalSets[1].normals), [0, 1, 0, 0, 1, 0, 0, 1, 0]);
  assert.equal(mesh.tangentSets.length, 2);
  assert.equal(mesh.tangentSets[0].tangents, mesh.tangents);
  closeArray(Array.from(mesh.tangentSets[1].tangents), [0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1]);
}

// 4e. skew and lookat transforms.
{
  const model = new DAELoader().parse(daeRoot(`${geometryBlock({ id: 'g' })}
  ${sceneBlock(`<node id="skew"><skew>45 0 1 0 1 0 0</skew><instance_geometry url="#g"/></node>`)}`));
  closeArray(Array.from(model.meshes[0].vertices).slice(4, 8), [1, 1, 0, 1]);
  close(model.nodes[0].localTransform[4], 1);
}
{
  const model = new DAELoader().parse(daeRoot(`${geometryBlock({
    id: 'gl',
    positions: [0, 0, 5, 0, 0, 0, 0, 1, 0],
    uvs: [0, 0, 1, 0, 0, 1]
  })}
  ${sceneBlock(`<node id="look"><lookat>0 0 5  0 0 0  0 1 0</lookat><instance_geometry url="#gl"/></node>`)}`));
  closeArray(Array.from(model.nodes[0].localTransform).slice(12, 15), [0, 0, -5]);
  closeArray(Array.from(model.meshes[0].vertices), [
    0, 0, 0, 1,
    0, 0, -5, 1,
    0, 1, -5, 1
  ]);
}

// 4f. visual_scene selection by scene/instance_visual_scene/@url, with fallback warning.
{
  const twoScenes = daeRoot(`${geometryBlock({ id: 'g' })}
  <library_visual_scenes>
    <visual_scene id="vs1" name="First"><node id="first"><translate>100 0 0</translate><instance_geometry url="#g"/></node></visual_scene>
    <visual_scene id="vs2" name="Second"><node id="second"><translate>1 0 0</translate><instance_geometry url="#g"/></node></visual_scene>
  </library_visual_scenes>
  <scene><instance_visual_scene url="#vs2"/></scene>`);
  const selected = new DAELoader().parse(twoScenes);
  assert.equal(selected.metadata.selectedVisualScene.id, 'vs2');
  close(selected.meshes[0].vertices[0], 2);
  const missing = twoScenes.replace('#vs2', '#missing');
  const fallback = new DAELoader().parse(missing);
  assert.equal(fallback.metadata.selectedVisualScene.id, 'vs1');
  close(fallback.meshes[0].vertices[0], 101);
  assert.ok(fallback.metadata.warnings.some(w => w.includes('回退到第一个 visual_scene')));
}

// ---------------------------------------------------------------------------
// 4g. Negative-determinant transform: shared helper flips face corner order (2/3) to keep
//     positive winding/volume, flips tangent W, and DAE flips binormalIndices + extra sets consistently.
// ---------------------------------------------------------------------------
{
  const faces = [[0, 2, 1], [0, 1, 3], [0, 3, 2], [1, 2, 3]];
  const p = faces
    .flatMap(face => face.map(v => [v, v, v, v, v].join(' ')))
    .join(' ');
  const repeated = (tuple, count) => Array.from({ length: count }, () => tuple.join(' ')).join(' ');
  const text = daeRoot(`<library_geometries><geometry id="tetra-mirror" name="Tetra"><mesh>
    <source id="tp"><float_array id="tpa" count="12">0 0 0 1 0 0 0 1 0 0 0 1</float_array>
      <technique_common><accessor source="#tpa" count="4" stride="3">
        <param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/>
      </accessor></technique_common>
    </source>
    <source id="tn0"><float_array id="tn0a" count="12">${repeated([1, 0, 0], 4)}</float_array>
      <technique_common><accessor source="#tn0a" count="4" stride="3">
        <param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/>
      </accessor></technique_common>
    </source>
    <source id="tn1"><float_array id="tn1a" count="12">${repeated([0, 1, 0], 4)}</float_array>
      <technique_common><accessor source="#tn1a" count="4" stride="3">
        <param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/>
      </accessor></technique_common>
    </source>
    <source id="tt0"><float_array id="tt0a" count="16">${repeated([1, 0, 0, 1], 4)}</float_array>
      <technique_common><accessor source="#tt0a" count="4" stride="4">
        <param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/><param name="W" type="float"/>
      </accessor></technique_common>
    </source>
    <source id="tt1"><float_array id="tt1a" count="16">${repeated([0, 1, 0, 1], 4)}</float_array>
      <technique_common><accessor source="#tt1a" count="4" stride="4">
        <param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/><param name="W" type="float"/>
      </accessor></technique_common>
    </source>
    <source id="tb0"><float_array id="tb0a" count="12">${repeated([1, 0, 0], 4)}</float_array>
      <technique_common><accessor source="#tb0a" count="4" stride="3">
        <param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/>
      </accessor></technique_common>
    </source>
    <source id="tuv"><float_array id="tuva" count="8">0 0 1 0 0 1 0.5 0.5</float_array>
      <technique_common><accessor source="#tuva" count="4" stride="2">
        <param name="S" type="float"/><param name="T" type="float"/>
      </accessor></technique_common>
    </source>
    <vertices id="tverts"><input semantic="POSITION" source="#tp"/></vertices>
    <triangles count="4">
      <input semantic="VERTEX" source="#tverts" offset="0"/>
      <input semantic="NORMAL" source="#tn0" offset="1" set="0"/>
      <input semantic="TANGENT" source="#tt0" offset="2" set="0"/>
      <input semantic="TEXBINORMAL" source="#tb0" offset="3"/>
      <input semantic="TEXCOORD" source="#tuv" offset="4" set="0"/>
      <input semantic="NORMAL" source="#tn1" offset="1" set="1"/>
      <input semantic="TANGENT" source="#tt1" offset="2" set="1"/>
      <p>${p}</p>
    </triangles>
  </mesh></geometry></library_geometries>
  ${sceneBlock(`
    <node id="orig"><instance_geometry url="#tetra-mirror"/></node>
    <node id="mirror"><scale>-1 1 1</scale><instance_geometry url="#tetra-mirror"/></node>`)}`);
  const model = new DAELoader().parse(text);
  assert.equal(model.meshes.length, 2);
  const [orig, mirrored] = model.meshes;
  const vertexSet = (mesh) => Array.from(
    { length: mesh.vertices.length / 4 },
    (_, i) => vertexAt(mesh, i).map(v => Math.round(v * 1e6) / 1e6).join(',')
  ).sort();
  assert.deepEqual(vertexSet(orig), ['0,0,0', '0,0,1', '0,1,0', '1,0,0']);
  assert.deepEqual(vertexSet(mirrored), ['-1,0,0', '0,0,0', '0,0,1', '0,1,0']);

  const signedVolume = (mesh) => {
    let volume = 0;
    for (const face of mesh.faces) {
      const [ia, ib, ic] = Array.from(face.vertexIndices);
      const a = vertexAt(mesh, ia);
      const b = vertexAt(mesh, ib);
      const c = vertexAt(mesh, ic);
      volume += (
        a[0] * (b[1] * c[2] - b[2] * c[1]) -
        a[1] * (b[0] * c[2] - b[2] * c[0]) +
        a[2] * (b[0] * c[1] - b[1] * c[0])
      ) / 6;
    }
    return volume;
  };
  close(signedVolume(orig), 1 / 6, 1e-5, 'original tetrahedron signed volume');
  close(signedVolume(mirrored), 1 / 6, 1e-5, 'mirrored tetrahedron signed volume must stay positive');

  assert.equal(orig.faces.length, 4);
  assert.equal(mirrored.faces.length, 4);
  // Original face 0 keeps source order A -> C -> B (normal -Z); mirrored face 0 has corners 2/3 swapped and keeps -Z.
  assert.deepEqual(Array.from(orig.faces[0].vertexIndices), [0, 1, 2]);
  const faceNormalZ = (mesh, face) => {
    const idx = Array.from(face.vertexIndices);
    const a = vertexAt(mesh, idx[0]);
    const b = vertexAt(mesh, idx[1]);
    const c = vertexAt(mesh, idx[2]);
    return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  };
  close(faceNormalZ(orig, orig.faces[0]), -1, 1e-5, 'original face 0 winding');
  close(faceNormalZ(mirrored, mirrored.faces[0]), -1, 1e-5, 'mirrored face 0 winding');
  for (let i = 0; i < faces.length; i++) {
    const of = orig.faces[i];
    const mf = mirrored.faces[i];
    assert.deepEqual(Array.from(mf.vertexIndices), [of.vertexIndices[0], of.vertexIndices[2], of.vertexIndices[1]]);
    for (const key of ['textureIndices', 'normalIndices', 'tangentIndices', 'binormalIndices']) {
      assert.ok(of[key] && mf[key], `missing ${key}`);
      assert.deepEqual(
        Array.from(mf[key]),
        [of[key][0], of[key][2], of[key][1]],
        `mirrored ${key} must be flipped for face ${i}`
      );
    }
  }
  // Primary tangent: direction transformed by M, W flipped once (not twice).
  assert.ok(mirrored.tangents.length > 0);
  for (let i = 0; i < mirrored.tangents.length; i += 4) {
    closeArray(Array.from(mirrored.tangents.slice(i, i + 4)), [-1, 0, 0, -1], 1e-5, 'mirrored primary tangent');
  }
  for (let i = 0; i < orig.tangents.length; i += 4) {
    closeArray(Array.from(orig.tangents.slice(i, i + 4)), [1, 0, 0, 1], 1e-5, 'original primary tangent');
  }
  closeArray(Array.from(mirrored.normals.slice(0, 3)), [-1, 0, 0], 1e-5, 'mirrored primary normal');
  closeArray(Array.from(mirrored.binormals.slice(0, 3)), [-1, 0, 0], 1e-5, 'mirrored binormal');
  assert.equal(mirrored.normalSets.length, 2);
  assert.notEqual(mirrored.normalSets[1].normals, mirrored.normalSets[0].normals);
  closeArray(Array.from(mirrored.normalSets[1].normals.slice(0, 3)), [0, 1, 0], 1e-5, 'mirrored secondary normal');
  assert.equal(mirrored.tangentSets.length, 2);
  closeArray(Array.from(mirrored.tangentSets[1].tangents.slice(0, 4)), [0, 1, 0, -1], 1e-5, 'mirrored secondary tangent');
}

// ---------------------------------------------------------------------------
// 4b. Mirrored polylist quad: n-gon winding must reverse as a whole (area kept)
// ---------------------------------------------------------------------------
{
  const text = daeRoot(`<library_geometries><geometry id="quad-mirror" name="Quad"><mesh>
    <source id="qp"><float_array id="qpa" count="12">0 0 0 1 0 0 1 1 0 0 1 0</float_array>
      <technique_common><accessor source="#qpa" count="4" stride="3">
        <param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/>
      </accessor></technique_common>
    </source>
    <vertices id="qv"><input semantic="POSITION" source="#qp"/></vertices>
    <polylist count="1"><input semantic="VERTEX" source="#qv" offset="0"/><vcount>4</vcount><p>0 1 2 3</p></polylist>
  </mesh></geometry></library_geometries>
  ${sceneBlock(`
    <node id="orig"><instance_geometry url="#quad-mirror"/></node>
    <node id="mirror"><scale>-1 1 1</scale><instance_geometry url="#quad-mirror"/></node>`)}`);
  const model = new DAELoader().parse(text);
  assert.equal(model.meshes.length, 2);
  const [orig, mirrored] = model.meshes;
  const polygonArea = (mesh) => {
    const idx = Array.from(mesh.faces[0].vertexIndices);
    let area = 0;
    for (let i = 0; i < idx.length; i++) {
      const a = vertexAt(mesh, idx[i]);
      const b = vertexAt(mesh, idx[(i + 1) % idx.length]);
      area += a[0] * b[1] - b[0] * a[1];
    }
    return area / 2;
  };
  assert.deepEqual(Array.from(orig.faces[0].vertexIndices), [0, 1, 2, 3]);
  assert.deepEqual(Array.from(mirrored.faces[0].vertexIndices), [0, 3, 2, 1]);
  closeArray(vertexAt(mirrored, 1), [-1, 0, 0], 1e-6);
  close(polygonArea(orig), 1, 1e-5, 'original quad area');
  close(polygonArea(mirrored), 1, 1e-5, 'mirrored quad area');
}

// ---------------------------------------------------------------------------
// 5. instancing: instance_node, multiple instances, clone isolation, bind_material per instance
// ---------------------------------------------------------------------------
{
  const materials = `
    <library_effects>
      <effect id="eA"><profile_COMMON><technique><lambert><diffuse><color>1 0 0 1</color></diffuse></lambert></technique></profile_COMMON></effect>
      <effect id="eB"><profile_COMMON><technique><lambert><diffuse><color>0 0 1 1</color></diffuse></lambert></technique></profile_COMMON></effect>
    </library_effects>
    <library_materials>
      <material id="mA" name="MatA"><instance_effect url="#eA"/></material>
      <material id="mB" name="MatB"><instance_effect url="#eB"/></material>
    </library_materials>`;
  const primitive = `<triangles material="sym" count="1">
      <input semantic="VERTEX" source="#geo-tri-verts" offset="0"/>
      <p>0 1 2</p>
    </triangles>`;
  const text = daeRoot(`${materials}
  ${geometryBlock({ id: 'geo-tri', primitive })}
  <library_nodes>
    <node id="proto" name="Proto"><translate>5 0 0</translate>
      <instance_geometry url="#geo-tri">
        <bind_material><technique_common><instance_material symbol="sym" target="#mA"/></technique_common></bind_material>
      </instance_geometry>
    </node>
  </library_nodes>
  ${sceneBlock(`
    <node id="a" name="A"><translate>0 10 0</translate><instance_node url="#proto"/></node>
    <node id="b" name="B"><scale>-1 1 1</scale>
      <instance_node url="#proto"/>
      <node id="bchild" name="BChild"><translate>1 0 0</translate><instance_node url="#proto"/></node>
    </node>
    <node id="multi" name="Multi">
      <instance_geometry url="#geo-tri">
        <bind_material><technique_common><instance_material symbol="sym" target="#mA"/></technique_common></bind_material>
      </instance_geometry>
      <instance_geometry url="#geo-tri">
        <bind_material><technique_common><instance_material symbol="sym" target="#mB"/></technique_common></bind_material>
      </instance_geometry>
    </node>`)}`);
  const model = new DAELoader().parse(text);
  assert.equal(model.meshes.length, 5);
  assert.deepEqual(model.meshes.map(m => m.name), ['geo-tri', 'geo-tri#2', 'geo-tri#3', 'geo-tri#4', 'geo-tri#5']);
  // A -> proto translation [5,10,0], mesh vertex (1,0,0) -> (6,10,0).
  closeArray(Array.from(model.meshes[0].vertices).slice(0, 4), [6, 10, 0, 1]);
  // B scales x by -1: proto at [-5,0,0], vertex (1,0,0) -> (-6,0,0).
  closeArray(Array.from(model.meshes[1].vertices).slice(0, 4), [-6, 0, 0, 1]);
  // Mirror flips corner order 2/3 so winding stays front-facing; original instance remains unchanged.
  assert.deepEqual(Array.from(model.meshes[0].faces[0].vertexIndices), [0, 1, 2]);
  assert.deepEqual(Array.from(model.meshes[1].faces[0].vertexIndices), [0, 2, 1]);
  // BChild -> B -> proto: (-1 + 5) = 4, then -4 for vertex x=1 -> (-7,0,0).
  closeArray(Array.from(model.meshes[2].vertices).slice(0, 4), [-7, 0, 0, 1]);
  // Multi instances are untransformed and use different materials.
  closeArray(Array.from(model.meshes[3].vertices).slice(0, 4), [1, 0, 0, 1]);
  closeArray(Array.from(model.meshes[4].vertices).slice(0, 4), [1, 0, 0, 1]);
  assert.equal(model.meshes[3].faces[0].material, 'MatA');
  assert.equal(model.meshes[4].faces[0].material, 'MatB');
  assert.notEqual(model.meshes[0].vertices, model.meshes[1].vertices);
  assert.notEqual(model.meshes[0].faces[0].vertexIndices, model.meshes[1].faces[0].vertexIndices);
  assert.notEqual(model.meshes[3].faces[0].vertexIndices, model.meshes[4].faces[0].vertexIndices);
  // Node hierarchy and multiple instance node mapping.
  const byId = new Map(model.nodes.map((n, i) => [n.id, { ...n, index: i }]));
  const protoNodes = model.nodes
    .map((n, index) => ({ ...n, index }))
    .filter(n => n.id === 'proto');
  assert.equal(protoNodes.length, 3);
  assert.equal(protoNodes[0].parent, byId.get('a').index);
  assert.equal(protoNodes[0].meshIndex, 0);
  const multi = byId.get('multi');
  assert.equal(multi.meshIndex, 3);
  assert.deepEqual(multi.meshIndices, [3, 4]);
  const extra = model.nodes.find(n => n.id === 'multi__instance2');
  assert.ok(extra);
  assert.equal(extra.meshIndex, 4);
  assert.equal(extra.parent, undefined);
  assert.equal(extra.instanceOf, multi.index);
  assert.equal(protoNodes[1].parent, byId.get('b').index);
  assert.equal(protoNodes[1].meshIndex, 1);
  assert.equal(protoNodes[2].parent, byId.get('bchild').index);
  assert.equal(protoNodes[2].meshIndex, 2);
}

// ---------------------------------------------------------------------------
// 5b. F-13: unresolved material symbols/targets never leave dangling Face.material references.
// ---------------------------------------------------------------------------
{
  const materials = `
    <library_effects>
      <effect id="eA"><profile_COMMON><technique><lambert><diffuse><color>1 0 0 1</color></diffuse></lambert></technique></profile_COMMON></effect>
    </library_effects>
    <library_materials>
      <material id="mA" name="MatA"><instance_effect url="#eA"/></material>
    </library_materials>`;
  const missingPrimitive = `<triangles material="SurfaceSymbol" count="1">
      <input semantic="VERTEX" source="#geo-symbol-verts" offset="0"/>
      <p>0 1 2</p>
    </triangles>`;
  const ghostPrimitive = `<triangles material="symGhost" count="1">
      <input semantic="VERTEX" source="#geo-ghost-verts" offset="0"/>
      <p>0 1 2</p>
    </triangles>`;
  const normalPrimitive = `<triangles material="symNormal" count="1">
      <input semantic="VERTEX" source="#geo-normal-verts" offset="0"/>
      <p>0 1 2</p>
    </triangles>`;
  const text = daeRoot(`${materials}
  ${geometryBlock({ id: 'geo-symbol', primitive: missingPrimitive })}
  ${geometryBlock({ id: 'geo-ghost', primitive: ghostPrimitive })}
  ${geometryBlock({ id: 'geo-normal', primitive: normalPrimitive })}
  ${sceneBlock(`
    <node id="n-symbol"><instance_geometry url="#geo-symbol"/></node>
    <node id="n-ghost">
      <instance_geometry url="#geo-ghost">
        <bind_material><technique_common><instance_material symbol="symGhost" target="#ghostMat"/></technique_common></bind_material>
      </instance_geometry>
    </node>
    <node id="n-normal">
      <instance_geometry url="#geo-normal">
        <bind_material><technique_common><instance_material symbol="symNormal" target="#mA"/></technique_common></bind_material>
      </instance_geometry>
    </node>`)}`);
  const model = new DAELoader().parse(text);

  // No bind_material + no library entry -> name-only placeholder + warning.
  const symbolFace = model.meshes[0].faces[0];
  assert.equal(symbolFace.material, 'SurfaceSymbol');
  assert.ok(Object.prototype.hasOwnProperty.call(model.materials, 'SurfaceSymbol'));
  assert.equal(model.materials.SurfaceSymbol.name, 'SurfaceSymbol');
  assert.equal(model.materials.SurfaceSymbol.daePlaceholder, true);
  assert.ok(model.metadata.warnings.some(w => w.includes('SurfaceSymbol') && w.includes('占位材质')));

  // bind_material target points to a missing material -> placeholder for the bound target name + warning.
  const ghostFace = model.meshes[1].faces[0];
  assert.equal(ghostFace.material, 'ghostMat');
  assert.ok(Object.prototype.hasOwnProperty.call(model.materials, 'ghostMat'));
  assert.equal(model.materials.ghostMat.name, 'ghostMat');
  assert.equal(model.materials.ghostMat.daePlaceholder, true);
  assert.ok(model.metadata.warnings.some(w => w.includes('ghostMat') && w.includes('占位材质')));
  assert.ok(model.metadata.warnings.some(w => w.includes('target="#ghostMat"') && w.includes('保留 target 名称')));

  // Resolved bind_material still maps to the real library material (no placeholder).
  const normalFace = model.meshes[2].faces[0];
  assert.equal(normalFace.material, 'MatA');
  assert.equal(model.materials.MatA.name, 'MatA');
  assert.equal(model.materials.MatA.daePlaceholder, undefined);

  for (const mesh of model.meshes) {
    for (const face of mesh.faces) {
      if (face.material !== undefined) {
        assert.ok(
          Object.prototype.hasOwnProperty.call(model.materials, face.material),
          `dangling Face.material "${face.material}"`
        );
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 6. Controller + animation integration, line primitives, fallback geometries
// ---------------------------------------------------------------------------
{
  const text = daeRoot(`
  <library_animations>
    <animation id="anim1" name="Wave">
      <source id="as-time"><float_array id="as-time-a" count="2">0 1</float_array>
        <technique_common><accessor source="#as-time-a" count="2" stride="1"><param name="TIME" type="float"/></accessor></technique_common></source>
      <source id="as-out"><float_array id="as-out-a" count="6">0 0 0 5 0 0</float_array>
        <technique_common><accessor source="#as-out-a" count="2" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
      <sampler id="as-sampler"><input semantic="INPUT" source="#as-time"/><input semantic="OUTPUT" source="#as-out"/></sampler>
      <channel source="#as-sampler" target="n1/translate"/>
    </animation>
  </library_animations>
  <library_controllers>
    <controller id="skin1" name="Skin"><skin source="#g">
      <bind_shape_matrix>1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 1</bind_shape_matrix>
      <source id="skin-joints"><Name_array id="skin-joints-a" count="1">j0</Name_array>
        <technique_common><accessor source="#skin-joints-a" count="1" stride="1"><param name="JOINT" type="Name"/></accessor></technique_common></source>
      <source id="skin-ibm"><float_array id="skin-ibm-a" count="16">1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 1</float_array>
        <technique_common><accessor source="#skin-ibm-a" count="1" stride="16"><param name="TRANSFORM" type="float4x4"/></accessor></technique_common></source>
      <source id="skin-weights"><float_array id="skin-weights-a" count="1">1</float_array>
        <technique_common><accessor source="#skin-weights-a" count="1" stride="1"><param name="WEIGHT" type="float"/></accessor></technique_common></source>
      <joints><input semantic="JOINT" source="#skin-joints"/><input semantic="INV_BIND_MATRICES" source="#skin-ibm"/></joints>
      <vertex_weights count="3">
        <input semantic="JOINT" source="#skin-joints" offset="0"/><input semantic="WEIGHT" source="#skin-weights" offset="1"/>
        <vcount>1 1 1</vcount><v>0 0 0 0 0 0</v>
      </vertex_weights>
    </skin></controller>
  </library_controllers>
  ${geometryBlock({
    id: 'g',
    primitive: `<triangles count="1">
      <input semantic="VERTEX" source="#g-verts" offset="0"/>
      <input semantic="NORMAL" source="#g-norm" offset="1"/>
      <p>0 0 1 1 2 2</p>
    </triangles>`
  })}
  ${sceneBlock(`<node id="n1"><translate sid="translate">5 0 0</translate><node id="j0"/><instance_controller url="#skin1"/></node>`)}`);
  const model = new DAELoader().parse(text);
  assert.equal(model.meshes.length, 1);
  // Skinned mesh vertices stay in bind space and are not world-baked.
  assert.deepEqual(Array.from(model.meshes[0].vertices).slice(0, 4), [1, 0, 0, 1]);
  const skinnedMeshNode = model.nodes.find(node => node.meshIndex === 0);
  assert.deepEqual(Array.from(skinnedMeshNode.meshWorldTransform ?? []), [
    1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1
  ]);
  assert.equal(model.meshes[0].faces.length, 1);
  assert.ok(model.meshes[0].skin);
  assert.deepEqual(Array.from(model.meshes[0].skin.jointIndices), [0, 0, 0]);
  assert.deepEqual(Array.from(model.meshes[0].skin.jointWeights), [1, 1, 1]);
  assert.ok(model.skinningData);
  assert.deepEqual(model.skinningData.boneNames, ['j0']);
  assert.deepEqual(Array.from(model.skinningData.skeletonHierarchy), [-1]);
  assert.equal(model.animationClips.Wave.duration, 1);
  assert.equal(model.animationClips.Wave.nodeTracks.length, 1);
  assert.deepEqual(model.metadata.animations, {
    count: 1,
    names: ['Wave'],
    clips: ['Wave'],
    clipCount: 1,
    channelCount: 1,
    interpolations: ['LINEAR']
  });
  assert.equal(model.metadata.controllerFallbacks, undefined);
  assert.equal(model.metadata.limitations.length, 0);
  assert.ok(!model.metadata.warnings.some(w => w.includes('未应用蒙皮')));
}

// Fallback: no visual_scene at all -> untransformed geometry + synthetic SceneNode.
{
  const text = daeRoot(`${geometryBlock({ id: 'g', normals: [0, 0, 1], tangents: [1, 0, 0, 1], uvs: [0, 0], primitive: `<triangles count="1"><input semantic="VERTEX" source="#g-verts" offset="0"/><p>0 1 2</p></triangles>` })}`);
  const model = new DAELoader().parse(text);
  assert.equal(model.meshes.length, 1);
  assert.equal(model.metadata.fallbackUninstantiatedGeometries, true);
  assert.equal(model.nodes.length, 1);
  assert.equal(model.nodes[0].type, 'GEOMETRY');
  assert.equal(model.nodes[0].meshIndex, 0);
  assert.deepEqual(Array.from(model.nodes[0].worldTransform), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  assert.equal(model.meshes[0].normals, undefined);
  assert.equal(model.meshes[0].tangents, undefined);
  assert.equal(model.meshes[0].textureCoordinates, undefined);
  assert.equal(model.meshes[0].colors, undefined);
  assert.equal(model.meshes[0].colorAlphas, undefined);
  closeArray(Array.from(model.meshes[0].vertices), [1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1]);
  assert.ok(model.metadata.warnings.some(w => w.includes('未找到可用的 visual_scene')));
}

// Fallback: visual_scene exists but has no geometry instances -> untransformed geometries.
{
  const text = daeRoot(`${geometryBlock({ id: 'g' })}
  ${sceneBlock(`<node id="empty"><translate>5 0 0</translate></node>`)}`);
  const model = new DAELoader().parse(text);
  assert.equal(model.meshes.length, 1);
  assert.equal(model.metadata.fallbackUninstantiatedGeometries, true);
  closeArray(Array.from(model.meshes[0].vertices).slice(0, 4), [1, 0, 0, 1]);
  assert.equal(model.nodes.length, 1);
  assert.equal(model.nodes[0].type, 'GEOMETRY');
}

// Unsupported geometry type is reported while supported meshes remain available.
{
  const withSpline = geometryBlock({ id: 'g' }).replace(
    '</library_geometries>',
    '<geometry id="curve-only"><spline closed="false"><source id="cv"/></spline></geometry></library_geometries>'
  );
  const model = new DAELoader().parse(daeRoot(`${withSpline}${sceneBlock(`<node><instance_geometry url="#g"/></node>`)}`));
  assert.equal(model.meshes.length, 1);
  assert.ok(model.metadata.warnings.some(w => w.includes('不支持的 geometry 类型 <spline>')));
  assert.ok(model.metadata.limitations.some(m => m.includes('spline')));
}

// ---------------------------------------------------------------------------
// 6b. F-07: <convex_mesh convex_hull_of="#..."> builds a real convex hull;
//     inline <convex_mesh> remains a normal mesh container.
// ---------------------------------------------------------------------------
{
  const loader = new DAELoader();
  const hullOfText = daeRoot(`<library_geometries>
    <geometry id="base-mesh" name="BaseMesh"><mesh>
      <source id="hp"><float_array id="hpa" count="24">-1 -1 -1 1 -1 -1 1 1 -1 -1 1 -1 -1 -1 1 1 -1 1 1 1 1 -1 1 1</float_array>
        <technique_common><accessor source="#hpa" count="8" stride="3">
          <param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/>
        </accessor></technique_common></source>
      <vertices id="hv"><input semantic="POSITION" source="#hp"/></vertices>
      <triangles count="1"><input semantic="VERTEX" source="#hv" offset="0"/><p>0 3 2</p></triangles>
    </mesh></geometry>
    <geometry id="conv-hull" name="ConvHull"><convex_mesh convex_hull_of="#base-mesh"/></geometry>
  </library_geometries>
  ${sceneBlock(`<node><instance_geometry url="#conv-hull"/></node>`)}`);
  const hullModel = loader.parse(hullOfText);
  assert.equal(hullModel.meshes.length, 1);
  const hullMesh = hullModel.meshes[0];
  assert.equal(hullMesh.name, 'ConvHull');
  assert.equal(hullMesh.vertices.length / 4, 8);
  assert.equal(hullMesh.faces.length, 12);
  close(hullModel.metadata.convexHulls[0].volume, 8, 1e-5, 'cube hull volume');
  assert.equal(hullModel.metadata.convexHulls[0].faceCount, 12);
  assert.equal(hullModel.metadata.convexHulls[0].hullVertexCount, 8);

  // Inline <convex_mesh> without convex_hull_of is a normal mesh container and still parses.
  const inlineText = daeRoot(`<library_geometries><geometry id="conv-inline" name="ConvInline">
    <convex_mesh>
      ${POSITION_SOURCE}
      <vertices id="v"><input semantic="POSITION" source="#p"/></vertices>
      <triangles count="1">
        <input semantic="VERTEX" source="#v" offset="0"/>
        <p>0 1 2</p>
      </triangles>
    </convex_mesh>
  </geometry></library_geometries>`);
  const inlineModel = loader.parse(inlineText);
  assert.equal(inlineModel.meshes.length, 1);
  assert.equal(inlineModel.meshes[0].faces.length, 1);
  closeArray(Array.from(inlineModel.meshes[0].vertices), [0, 0, 0, 1, 1, 0, 0, 1, 0, 1, 0, 1]);
  assert.ok(!inlineModel.metadata.warnings.some(w => w.includes('不支持的 geometry 类型')));
}

// ---------------------------------------------------------------------------
// 6c. F-15: warning/limitation dedupe preserves first-insertion order and is near-linear.
// ---------------------------------------------------------------------------
{
  const dedupeText = daeRoot(`
  <library_materials>
    <material id="dup" name="A"/>
    <material id="dup" name="B"/>
    <material id="tail" name="Tail"/>
  </library_materials>
  <library_geometries>
    <geometry id="s1"><spline/></geometry>
    <geometry id="s2"><spline/></geometry>
  </library_geometries>`);
  const model = new DAELoader().parse(dedupeText);
  const warnings = model.metadata.warnings;
  const dupWarning = 'material #dup: 缺少 instance_effect，使用空材质。';
  const tailWarning = 'material #tail: 缺少 instance_effect，使用空材质。';
  assert.equal(warnings.filter(w => w === dupWarning).length, 1);
  assert.equal(warnings.filter(w => w === tailWarning).length, 1);
  const iDup = warnings.indexOf(dupWarning);
  const iTail = warnings.indexOf(tailWarning);
  const iS1 = warnings.indexOf('geometry #s1: 不支持的 geometry 类型 <spline>，已跳过。');
  const iS2 = warnings.indexOf('geometry #s2: 不支持的 geometry 类型 <spline>，已跳过。');
  assert.ok(iDup >= 0 && iTail > iDup && iS1 > iTail && iS2 > iS1, `unexpected warning order: ${JSON.stringify(warnings)}`);
  assert.equal(warnings[warnings.length - 1], '文档中没有可实例化的 mesh geometry。');
  const limitations = model.metadata.limitations;
  assert.equal(limitations.filter(l => l === '未解析 <spline> 类型的 geometry（例如 spline/NURBS）；仅支持 mesh/convex_mesh 多边形网格。').length, 1);
  assert.equal(new Set(warnings).size, warnings.length);
  assert.equal(new Set(limitations).size, limitations.length);

  // Unique-warning performance smoke: 16k materials without instance_effect -> 16k unique warnings.
  const uniqueCount = 16000;
  const materialEls = new Array(uniqueCount);
  for (let i = 0; i < uniqueCount; i++) {
    materialEls[i] = `<material id="perf${i}" name="Perf${i}"/>`;
  }
  const perfText = daeRoot(`<library_materials>${materialEls.join('')}</library_materials>`);
  const started = Date.now();
  const perfModel = new DAELoader().parse(perfText);
  const elapsed = Date.now() - started;
  assert.equal(perfModel.metadata.warnings.filter(w => w.startsWith('material #perf')).length, uniqueCount);
  assert.equal(new Set(perfModel.metadata.warnings).size, perfModel.metadata.warnings.length);
  assert.ok(elapsed < 4000, `16000 unique warnings parse took ${elapsed}ms (expected near-linear insertion)`);
}

// lines / linestrips.
{
  const text = daeRoot(`${geometryBlock({
    id: 'glines',
    primitive: `<lines count="2"><input semantic="VERTEX" source="#glines-verts" offset="0"/><p>0 1 1 2</p></lines>
      <linestrips count="1"><input semantic="VERTEX" source="#glines-verts" offset="0"/><p>2 1 0</p></linestrips>`
  })}
  ${sceneBlock(`<node><instance_geometry url="#glines"/></node>`)}`);
  const model = new DAELoader().parse(text);
  const mesh = model.meshes[0];
  assert.equal(mesh.type, 'line');
  assert.equal(mesh.faces.length, 0);
  assert.deepEqual(mesh.lines, [[0, 1], [1, 2], [2, 1, 0]]);
  assert.equal(mesh.normals, undefined);
  assert.equal(mesh.tangents, undefined);
  assert.equal(mesh.textureCoordinates, undefined);
  assert.equal(mesh.colors, undefined);
}

// ---------------------------------------------------------------------------
// 7. parse() input forms and load() integration
// ---------------------------------------------------------------------------
{
  const bytes = new TextEncoder().encode(`PREFIX${REAL_DAE}`);
  const view = bytes.subarray(6);
  assert.equal(new DAELoader().parse(view).meshes.length, 1);
  assert.equal(new DAELoader().parse(view.buffer.slice(6)).meshes.length, 1);
  const bom = new Uint8Array(REAL_DAE.length + 3);
  bom.set([0xef, 0xbb, 0xbf]);
  bom.set(new TextEncoder().encode(REAL_DAE), 3);
  assert.equal(new DAELoader().parse(bom).meshes.length, 1);
}
{
  const controller = new AbortController();
  let captured;
  const model = await new DAELoader().load('https://example.test/models/mini.dae', {
    name: 'CustomModel',
    signal: controller.signal,
    fetch: async (url, init) => {
      captured = { url, signal: init?.signal };
      return new Response(REAL_DAE, { status: 200 });
    }
  });
  assert.equal(captured.url, 'https://example.test/models/mini.dae');
  assert.equal(captured.signal, controller.signal);
  assert.equal(model.name, 'CustomModel');
  assert.equal(model.format, 'dae');
  assert.equal(model.metadata.sourceUrl, 'https://example.test/models/mini.dae');
  assert.equal(model.metadata.baseUrl, 'https://example.test/models/mini.dae');
}
{
  let capturedUrl;
  const model = await new DAELoader().load('mini.dae', {
    baseUrl: 'https://example.test/assets/',
    fetch: async (url) => {
      capturedUrl = url;
      return new Response(REAL_DAE, { status: 200 });
    }
  });
  assert.equal(capturedUrl, 'https://example.test/assets/mini.dae');
  assert.equal(model.name, 'mini.dae');
  assert.equal(model.metadata.baseUrl, 'https://example.test/assets/');
}
{
  const calls = [];
  const model = await new DAELoader().load('memory.dae', {
    resourceLoader: async (uri, ctx) => {
      calls.push({ uri, ctx });
      return REAL_DAE;
    }
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].uri, 'memory.dae');
  assert.equal(calls[0].ctx.format, 'dae');
  assert.equal(calls[0].ctx.binary, false);
  assert.equal(model.meshes.length, 1);
}
{
  let fetchCalled = false;
  const model = await new DAELoader().load('memory.dae', {
    resources: { 'memory.dae': REAL_DAE },
    fetch: async () => { fetchCalled = true; return new Response('', { status: 500 }); }
  });
  assert.equal(fetchCalled, false);
  assert.equal(model.meshes.length, 1);
}
{
  const abortController = new AbortController();
  abortController.abort(new Error('stop now'));
  await assert.rejects(
    () => new DAELoader().load('x.dae', {
      signal: abortController.signal,
      fetch: async () => new Response(REAL_DAE, { status: 200 })
    }),
    /stop now/
  );
  await assert.rejects(
    () => new DAELoader().load('missing.dae', {
      fetch: async () => new Response('not found', { status: 404, statusText: 'Not Found' })
    }),
    /无法读取主文档/
  );
  const activeAbort = new AbortController();
  await assert.rejects(
    () => new DAELoader().load('hang.dae', {
      signal: activeAbort.signal,
      fetch: (_url, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason ?? new Error('aborted')));
        setTimeout(() => activeAbort.abort(new Error('mid-flight abort')), 0);
      })
    }),
    /mid-flight abort/
  );
}

// ---------------------------------------------------------------------------
// 8. Malformed input errors
// ---------------------------------------------------------------------------
{
  const loader = new DAELoader();
  assertThrows('empty string', () => loader.parse(''), /输入文档为空/);
  assertThrows('whitespace', () => loader.parse('  \n\t '), /输入文档为空/);
  assertThrows('empty bytes', () => loader.parse(new Uint8Array(0)), /输入文档为空/);
  assertThrows('bad xml', () => loader.parse('<COLLADA><mesh>'), /XML 解析错误|未闭合/);
  assertThrows('mismatched xml', () => loader.parse('<COLLADA><asset></mesh></COLLADA>'), /XML 解析错误|不匹配/);
  assertThrows('wrong root', () => loader.parse('<foo/>'), /根元素必须是 COLLADA/);
  assertThrows('bad content type', () => loader.parse(123), /content 必须是/);

  const geom = (meshInner) => daeRoot(`<library_geometries><geometry id="g"><mesh>${meshInner}</mesh></geometry></library_geometries>`);
  const vertices = `<vertices id="v"><input semantic="POSITION" source="#p"/></vertices>`;
  assertThrows('missing input', () => loader.parse(geom(`${POSITION_SOURCE}${vertices}<triangles count="1"><p>0 1 2</p></triangles>`)), /缺少 <input>/);
  assertThrows('missing VERTEX', () => loader.parse(geom(`${POSITION_SOURCE}${NORMAL_SOURCE}${vertices}<triangles count="1"><input semantic="NORMAL" source="#n" offset="0"/><p>0 1 2</p></triangles>`)), /VERTEX/);
  assertThrows('missing source ref', () => loader.parse(geom(`${POSITION_SOURCE}${vertices}<triangles count="1"><input semantic="VERTEX" source="#nope" offset="0"/><p>0 1 2</p></triangles>`)), /不存在的 vertices/);
  assertThrows('index out of range', () => loader.parse(geom(`${POSITION_SOURCE}${vertices}<triangles count="1"><input semantic="VERTEX" source="#v" offset="0"/><p>0 1 3</p></triangles>`)), /越界/);
  assertThrows('negative index', () => loader.parse(geom(`${POSITION_SOURCE}${vertices}<triangles count="1"><input semantic="VERTEX" source="#v" offset="0"/><p>0 -1 2</p></triangles>`)), /不允许负整数|负索引/);
  assertThrows('truncated float_array', () => loader.parse(geom(`
    <source id="p"><float_array id="pa" count="9">0 0 0 1 0 0</float_array><technique_common><accessor source="#pa" count="3" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
    ${vertices}<triangles count="1"><input semantic="VERTEX" source="#v" offset="0"/><p>0 1 2</p></triangles>`)), /count=9|截断/);
  assertThrows('negative float_array count', () => loader.parse(geom(`
    <source id="p"><float_array id="pa" count="-1">0 0 0</float_array><technique_common><accessor source="#pa" count="1" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
    ${vertices}<triangles count="1"><input semantic="VERTEX" source="#v" offset="0"/><p>0 1 2</p></triangles>`)), /非负整数/);
  assertThrows('bad float token', () => loader.parse(geom(`
    <source id="p"><float_array id="pa" count="3">0 NaN 0</float_array><technique_common><accessor source="#pa" count="1" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
    ${vertices}<triangles count="1"><input semantic="VERTEX" source="#v" offset="0"/><p>0 1 2</p></triangles>`)), /非法浮点数/);
  assertThrows('accessor out of bounds', () => loader.parse(geom(`
    <source id="p"><float_array id="pa" count="6">0 0 0 1 0 0</float_array><technique_common><accessor source="#pa" count="3" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
    ${vertices}<triangles count="1"><input semantic="VERTEX" source="#v" offset="0"/><p>0 1 2</p></triangles>`)), /越界/);
  assertThrows('accessor stride 0', () => loader.parse(geom(`
    <source id="p"><float_array id="pa" count="3">0 0 0</float_array><technique_common><accessor source="#pa" count="1" stride="0"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
    ${vertices}<triangles count="1"><input semantic="VERTEX" source="#v" offset="0"/><p>0 1 2</p></triangles>`)), /stride/);
  assertThrows('accessor offset out of bounds', () => loader.parse(geom(`
    <source id="p"><float_array id="pa" count="3">0 0 0</float_array><technique_common><accessor source="#pa" count="1" offset="9" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
    ${vertices}<triangles count="1"><input semantic="VERTEX" source="#v" offset="0"/><p>0 1 2</p></triangles>`)), /越界/);
  assertThrows('accessor params > stride', () => loader.parse(geom(`
    <source id="p"><float_array id="pa" count="3">0 0 0</float_array><technique_common><accessor source="#pa" count="1" stride="2"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
    ${vertices}<triangles count="1"><input semantic="VERTEX" source="#v" offset="0"/><p>0 1 2</p></triangles>`)), /超过 stride/);
  assertThrows('POSITION components too few', () => loader.parse(geom(`
    <source id="p"><float_array id="pa" count="6">0 0 1 0 0 1</float_array><technique_common><accessor source="#pa" count="3" stride="2"><param name="X" type="float"/><param name="Y" type="float"/></accessor></technique_common></source>
    ${vertices}<triangles count="1"><input semantic="VERTEX" source="#v" offset="0"/><p>0 1 2</p></triangles>`)), /至少需要 3/);
  assertThrows('missing POSITION', () => loader.parse(geom(`${POSITION_SOURCE}${NORMAL_SOURCE}<vertices id="v"><input semantic="NORMAL" source="#n"/></vertices>`)), /POSITION/);
  assertThrows('p length not divisible by stride', () => loader.parse(geom(`${POSITION_SOURCE}${NORMAL_SOURCE}${vertices}<triangles count="1"><input semantic="VERTEX" source="#v" offset="0"/><input semantic="NORMAL" source="#n" offset="1"/><p>0 0 1 1 2</p></triangles>`)), /不是 stride/);
  assertThrows('triangles count mismatch', () => loader.parse(geom(`${POSITION_SOURCE}${vertices}<triangles count="2"><input semantic="VERTEX" source="#v" offset="0"/><p>0 1 2</p></triangles>`)), /count=2/);
  assertThrows('negative triangles count', () => loader.parse(geom(`${POSITION_SOURCE}${vertices}<triangles count="-1"><input semantic="VERTEX" source="#v" offset="0"/><p>0 1 2</p></triangles>`)), /非负整数/);
  assertThrows('polylist vcount negative', () => loader.parse(geom(`${POSITION_SOURCE}${vertices}<polylist count="1"><input semantic="VERTEX" source="#v" offset="0"/><vcount>-3</vcount><p>0 1 2</p></polylist>`)), /不允许负整数/);
  assertThrows('polylist vcount sum mismatch', () => loader.parse(geom(`${POSITION_SOURCE}${vertices}<polylist count="2"><input semantic="VERTEX" source="#v" offset="0"/><vcount>4 3</vcount><p>0 1 2 0 1 2</p></polylist>`)), /总和/);
  assertThrows('polylist corner count < 3', () => loader.parse(geom(`${POSITION_SOURCE}${vertices}<polylist count="1"><input semantic="VERTEX" source="#v" offset="0"/><vcount>2</vcount><p>0 1</p></polylist>`)), /至少需要 3/);
  assertThrows('ph missing outer p', () => loader.parse(geom(`${POSITION_SOURCE}${vertices}<polygons count="1"><input semantic="VERTEX" source="#v" offset="0"/><ph><h>0 1 2</h></ph></polygons>`)), /恰好一个 <p>/);
  assertThrows('missing instance geometry', () => loader.parse(daeRoot(`<library_geometries/><library_visual_scenes><visual_scene id="s"><node><instance_geometry url="#nope"/></node></visual_scene></library_visual_scenes><scene><instance_visual_scene url="#s"/></scene>`)), /不存在/);
  assertThrows('missing controller', () => loader.parse(daeRoot(`${geometryBlock({ id: 'g' })}${sceneBlock(`<node><instance_controller url="#nope"/></node>`)}`)), /不存在的 controller/);
  assertThrows('missing instance node', () => loader.parse(daeRoot(`${geometryBlock({ id: 'g' })}${sceneBlock(`<node><instance_node url="#nope"/></node>`)}`)), /不存在/);
  assertThrows('instance_node cycle', () => loader.parse(daeRoot(`${geometryBlock({ id: 'g' })}
    <library_nodes><node id="proto"><instance_node url="#proto"/></node></library_nodes>
    ${sceneBlock(`<node id="host"><instance_node url="#proto"/></node>`)}`)), /循环/);
}

// ---------------------------------------------------------------------------
// 9. Large primitive linear-time sanity
// ---------------------------------------------------------------------------
{
  const triangleCount = 5000;
  const vertexCount = triangleCount * 3;
  const positions = new Array(vertexCount * 3);
  for (let i = 0; i < vertexCount; i++) {
    positions[i * 3] = i;
    positions[i * 3 + 1] = i + 1;
    positions[i * 3 + 2] = i * 0.5;
  }
  const pIndices = new Array(triangleCount * 3);
  for (let i = 0; i < pIndices.length; i++) pIndices[i] = i;
  const text = daeRoot(`${geometryBlock({
    id: 'big',
    positions,
    primitive: `<triangles count="${triangleCount}">
      <input semantic="VERTEX" source="#big-verts" offset="0"/>
      <p>${pIndices.join(' ')}</p>
    </triangles>`
  })}
  ${sceneBlock(`<node><instance_geometry url="#big"/></node>`)}`);
  const started = Date.now();
  const model = new DAELoader().parse(text);
  const elapsed = Date.now() - started;
  assert.equal(model.meshes.length, 1);
  assert.equal(model.meshes[0].faces.length, triangleCount);
  assert.equal(model.meshes[0].vertices.length, vertexCount * 4);
  assert.ok(elapsed < 10000, `5000-triangle DAE took too long: ${elapsed}ms`);
  assert.ok(model.meshes[0].normals === undefined);
}


// ---------------------------------------------------------------------------
// 10. Skinning / morph / animation synthetic fixtures
// ---------------------------------------------------------------------------
const SKINNED_FIXTURE = fs.readFileSync(new URL('skinned_animated_triangle.dae', FIXTURE_DIR), 'utf8');
const MORPH_FIXTURE = fs.readFileSync(new URL('morph_triangle.dae', FIXTURE_DIR), 'utf8');
const HULL_FIXTURE = fs.readFileSync(new URL('convex_hull_cube.dae', FIXTURE_DIR), 'utf8');

function multiplyFlat4(a, b) {
  const out = new Array(16).fill(0);
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) sum += a[r * 4 + k] * b[k * 4 + c];
      out[r * 4 + c] = sum;
    }
  }
  return out;
}

function transformFlatPoint(p, m) {
  return [
    p[0] * m[0] + p[1] * m[4] + p[2] * m[8] + m[12],
    p[0] * m[1] + p[1] * m[5] + p[2] * m[9] + m[13],
    p[0] * m[2] + p[1] * m[6] + p[2] * m[10] + m[14]
  ];
}

function flatMatrixAt(values, offset = 0) {
  return Array.from(values.slice(offset, offset + 16));
}

/** CPU 蒙皮：position = Σ weight * (position * inverseBindMatrix * jointWorld) 的行向量约定。 */
function cpuSkinVertex(mesh, vertexIndex, jointGlobals, skinning) {
  const start = mesh.skin.jointOffsets[vertexIndex];
  const end = mesh.skin.jointOffsets[vertexIndex + 1];
  const p = vertexAt(mesh, vertexIndex);
  const result = [0, 0, 0];
  for (let k = start; k < end; k++) {
    const joint = mesh.skin.jointIndices[k];
    const weight = mesh.skin.jointWeights[k];
    const ibm = flatMatrixAt(skinning.inverseBindPose, joint * 16);
    const skinned = transformFlatPoint(p, multiplyFlat4(ibm, jointGlobals[joint]));
    result[0] += skinned[0] * weight;
    result[1] += skinned[1] * weight;
    result[2] += skinned[2] * weight;
  }
  return result;
}

function globalizeLocals(locals, hierarchy) {
  const globals = new Array(hierarchy.length);
  for (let i = 0; i < hierarchy.length; i++) {
    const parent = hierarchy[i];
    globals[i] = parent >= 0 ? multiplyFlat4(locals[i], globals[parent]) : locals[i];
  }
  return globals;
}

// 10a. Synthetic fixture: skinned + animated joint triangle.
{
  const model = new DAELoader().parse(SKINNED_FIXTURE);
  assert.equal(model.meshes.length, 1);
  const mesh = model.meshes[0];
  assert.equal(mesh.name, 'SkinnedTriangle');
  // Source geometry stays in bind shape space; no world transform is baked into skinned meshes.
  assert.deepEqual(Array.from(mesh.vertices), [0, 0, 0, 1, 1, 0, 0, 1, 0, 1, 0, 1]);
  assert.ok(mesh.skin);
  assert.deepEqual(Array.from(mesh.skin.jointOffsets), [0, 1, 3, 4]);
  // Influences are sorted by descending weight (child 0.75 before root 0.25).
  assert.deepEqual(Array.from(mesh.skin.jointIndices), [0, 1, 0, 0]);
  closeArray(Array.from(mesh.skin.jointWeights), [1, 0.75, 0.25, 1], 1e-6, 'fixture skin weights');
  const skinning = model.skinningData;
  assert.ok(skinning);
  assert.deepEqual(skinning.boneNames, ['Root', 'Bone']);
  assert.deepEqual(Array.from(skinning.skeletonHierarchy), [-1, 0]);
  assert.equal(skinning.bindPose.length, 32);
  assert.equal(skinning.inverseBindPose.length, 32);
  // bindPose: root identity, child local translate (0,0,1).
  closeArray(flatMatrixAt(skinning.bindPose, 0), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], 1e-6, 'root bindPose');
  closeArray(flatMatrixAt(skinning.bindPose, 16), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 1, 1], 1e-6, 'child bindPose');
  // effective inverse bind pose includes bind_shape_matrix (translate x=2): root B, child B * inv(childBind).
  closeArray(flatMatrixAt(skinning.inverseBindPose, 0), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 0, 0, 1], 1e-6, 'root effective IBM');
  closeArray(flatMatrixAt(skinning.inverseBindPose, 16), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 0, -1, 1], 1e-6, 'child effective IBM');
  assert.equal(mesh.skin.joints.length, 2);
  for (let j = 0; j < 2; j++) {
    closeArray(flatMatrixAt(mesh.skin.joints[j].inverseBindMatrix.values, 0), flatMatrixAt(skinning.inverseBindPose, j * 16), 1e-6, `joint[${j}] IBM`);
    closeArray(flatMatrixAt(mesh.skin.joints[j].transform.values, 0), flatMatrixAt(skinning.bindPose, j * 16), 1e-6, `joint[${j}] bind transform`);
  }
  assert.equal(mesh.skin.joints[1].parent, 0);
  const joints = model.nodes.filter(node => node.jointIndex !== undefined || node.jointIndices);
  assert.equal(joints.length, 2);
  const rootNode = model.nodes.find(node => node.id === 'joint-root');
  const boneNode = model.nodes.find(node => node.id === 'joint-bone');
  assert.equal(rootNode.type, 'Joint');
  assert.equal(boneNode.type, 'Joint');
  assert.equal(rootNode.jointIndex, 0);
  assert.equal(boneNode.jointIndex, 1);

  const clip = model.animationClips.Swing;
  assert.ok(clip);
  assert.equal(skinning.animationClips.Swing, clip);
  assert.equal(clip.duration, 2);
  assert.equal(clip.boneTracks.length, 1);
  assert.equal(clip.boneTracks[0].boneIndex, 1);
  assert.equal(clip.boneTracks[0].rotation.interpolation, 'LINEAR');
  assert.deepEqual(Array.from(clip.boneTracks[0].rotation.times), [0, 2]);
  assert.equal(clip.nodeTracks.length, 1);
  assert.ok(clip.keyframes.some(keyframe => keyframe.boneIndex === 1 && Math.abs(keyframe.time - 2) < 1e-6));
  assert.equal(clip.nodeKeyframes, undefined);

  // At t=0 deformation equals bind_shape applied to source vertices.
  const sampler = new AnimationSampler(clip, skinning.skeletonHierarchy.length);
  const localsAt0 = new Map(sampler.sample(0, false));
  assert.equal(localsAt0.size, 2);
  const locals0 = [0, 1].map(i => flatMatrixAt(localsAt0.get(i).values, 0));
  const globals0 = globalizeLocals(locals0, Array.from(skinning.skeletonHierarchy));
  closeArray(cpuSkinVertex(mesh, 1, globals0, skinning), [3, 0, 0], 1e-5, 'bound vertex 1 at t=0');

  // At t=2 the bone has rotated 90° around Z (after the rest translate).
  const localsAt2Map = sampler.sample(2, false);
  const locals2 = [0, 1].map(i => flatMatrixAt(localsAt2Map.get(i).values, 0));
  const globals2 = globalizeLocals(locals2, Array.from(skinning.skeletonHierarchy));
  // vertex 1: root contribution 0.25 * (1,0,0)*B = (0.75,0,0); bone contribution 0.75 * rotated (0,3,0) = (0,2.25,0).
  closeArray(cpuSkinVertex(mesh, 1, globals2, skinning), [0.75, 2.25, 0], 1e-5, 'deformed vertex 1 at t=2');
  // midpoint (t=1, 45°): bone contribution rotates x-axis by 45 degrees.
  const localsAt1Map = sampler.sample(1, false);
  const globals1 = globalizeLocals([0, 1].map(i => flatMatrixAt(localsAt1Map.get(i).values, 0)), Array.from(skinning.skeletonHierarchy));
  const mid = cpuSkinVertex(mesh, 1, globals1, skinning);
  close(mid[0], 0.75 + 2.25 * Math.SQRT1_2, 1e-4, 'deformed vertex 1 x at t=1');
  close(mid[1], 2.25 * Math.SQRT1_2, 1e-4, 'deformed vertex 1 y at t=1');
}

// 10b. Weight normalization, top-4 truncation, arbitrary stride/offset, sid joint lookup, JOINT=-1.
{
  const w5Dae = daeRoot(`<library_geometries><geometry id="g"><mesh>
    <source id="p"><float_array id="pa" count="9">0 0 0 1 0 0 0 1 0</float_array>
      <technique_common><accessor source="#pa" count="3" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
    <vertices id="v"><input semantic="POSITION" source="#p"/></vertices>
    <triangles count="1"><input semantic="VERTEX" source="#v" offset="0"/><p>0 1 2</p></triangles></mesh></geometry></library_geometries>
    <library_controllers><controller id="sk"><skin source="#g">
      <source id="j"><Name_array id="ja" count="5">j0 j1 j2 j3 j4</Name_array>
        <technique_common><accessor source="#ja" count="5" stride="1"><param name="JOINT" type="Name"/></accessor></technique_common></source>
      <source id="ibm"><float_array id="ibma" count="80">${Array(5).fill('1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 1').join(' ')}</float_array>
        <technique_common><accessor source="#ibma" count="5" stride="16"><param name="TRANSFORM" type="float4x4"/></accessor></technique_common></source>
      <source id="w"><float_array id="wa" count="5">1 2 3 4 5</float_array>
        <technique_common><accessor source="#wa" count="5" stride="1"><param name="WEIGHT" type="float"/></accessor></technique_common></source>
      <joints><input semantic="JOINT" source="#j"/><input semantic="INV_BIND_MATRICES" source="#ibm"/></joints>
      <vertex_weights count="3">
        <input semantic="WEIGHT" source="#w" offset="0"/><input semantic="JOINTS_0" source="#j" offset="1"/><input semantic="TANGENT" source="#w" offset="2"/>
        <vcount>5 2 1</vcount>
        <v>0 0 9 1 1 9 2 2 9 3 3 9 4 4 9 0 -1 9 1 0 9 4 4 9</v>
      </vertex_weights>
    </skin></controller></library_controllers>
    ${sceneBlock(`<node id="arm" sid="arm"><node id="n0" sid="j0"/><node id="n1" sid="j1"/><node id="n2" sid="j2"/><node id="n3" sid="j3"/><node id="n4" sid="j4"/><node id="m"><instance_controller url="#sk"/></node></node>`)}`);
  const model = new DAELoader().parse(w5Dae);
  const mesh = model.meshes[0];
  assert.deepEqual(Array.from(mesh.skin.jointOffsets), [0, 4, 5, 6]);
  // Top 4 of weights 5,4,3,2 -> joints j4,j3,j2,j1 normalized by 14 (weight 1 dropped).
  assert.deepEqual(Array.from(mesh.skin.jointIndices), [4, 3, 2, 1, 0, 4]);
  closeArray(Array.from(mesh.skin.jointWeights), [5 / 14, 4 / 14, 3 / 14, 2 / 14, 1, 1], 1e-6, 'normalized top-4 weights');
  assert.equal(mesh.skin.joints.length, 5);
  assert.deepEqual(model.skinningData.boneNames, ['n0', 'n1', 'n2', 'n3', 'n4']);
  assert.ok(model.metadata.warnings.some(w => w.includes('controller #sk/skin') && w.includes('截断')));
  assert.ok(model.metadata.warnings.some(w => w.includes('JOINT=-1')));
  assert.equal(model.metadata.skinning.instances[0].truncatedInfluences, 1);
  assert.equal(model.metadata.skinning.instances[0].bindShapeVertices, 1);
  assert.equal(model.metadata.skinning.maxInfluences, 4);
  // Weight 0 at vertex 1 would have failed; active joint weight 2 was renormalized to 1.
  const mNode = model.nodes.find(node => node.id === 'm');
  assert.ok(mNode);
  assert.equal(mNode.type, 'NODE');
  // All 5 joint nodes became Joint with jointIndex.
  for (const id of ['n0', 'n1', 'n2', 'n3', 'n4']) {
    const node = model.nodes.find(n => n.id === id);
    assert.equal(node.type, 'Joint');
    assert.ok(Number.isInteger(node.jointIndex));
  }
}

// 10c. Multiple skins sharing joints with distinct IBMs get separate global slots; identical IBMs share slots.
{
  const IDENT = '1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 1';
  const IBM_Z = '1 0 0 0 0 1 0 0 0 0 1 -1 0 0 0 1';
  const makeSkin = (sid, ibm) => `<controller id="${sid}"><skin source="#g">
    <bind_shape_matrix>${IDENT}</bind_shape_matrix>
    <source id="${sid}j"><Name_array id="${sid}ja" count="2">jRoot jChild</Name_array>
      <technique_common><accessor source="#${sid}ja" count="2" stride="1"><param name="JOINT" type="Name"/></accessor></technique_common></source>
    <source id="${sid}i"><float_array id="${sid}ia" count="32">${ibm} ${ibm}</float_array>
      <technique_common><accessor source="#${sid}ia" count="2" stride="16"><param name="TRANSFORM" type="float4x4"/></accessor></technique_common></source>
    <source id="${sid}w"><float_array id="${sid}wa" count="2">0.5 0.5</float_array>
      <technique_common><accessor source="#${sid}wa" count="2" stride="1"><param name="WEIGHT" type="float"/></accessor></technique_common></source>
    <joints><input semantic="JOINT" source="#${sid}j"/><input semantic="INV_BIND_MATRICES" source="#${sid}i"/></joints>
    <vertex_weights count="3"><input semantic="JOINT" source="#${sid}j" offset="0"/><input semantic="WEIGHT" source="#${sid}w" offset="1"/>
      <vcount>2 2 2</vcount><v>0 0 1 1 0 0 1 1 0 0 1 1</v></vertex_weights>
  </skin></controller>`;
  const text = daeRoot(`${geometryBlock({ id: 'g' })}
    <library_controllers>${makeSkin('skinA', IDENT)}${makeSkin('skinB', IBM_Z)}${makeSkin('skinC', IDENT)}</library_controllers>
    ${sceneBlock(`
      <node id="jRoot" name="Root"><node id="jChild" name="Child"><translate>0 0 1</translate></node></node>
      <node id="ma"><instance_controller url="#skinA"/></node>
      <node id="mb"><instance_controller url="#skinB"/></node>
      <node id="mc"><instance_controller url="#skinC"/></node>`)}`);
  const model = new DAELoader().parse(text);
  assert.equal(model.meshes.length, 3);
  const skinning = model.skinningData;
  assert.equal(skinning.skeletonHierarchy.length, 4);
  assert.deepEqual(Array.from(skinning.skeletonHierarchy), [-1, 0, -1, 2]);
  assert.deepEqual(skinning.boneNames, ['Root', 'Child', 'Root', 'Child']);
  closeArray([0, 1, 2, 3].map(g => skinning.inverseBindPose[g * 16 + 14]), [0, 0, -1, -1], 1e-6, 'global slot IBM z translations');
  assert.deepEqual(Array.from(model.meshes[0].skin.jointIndices), [0, 1, 0, 1, 0, 1]);
  assert.deepEqual(Array.from(model.meshes[1].skin.jointIndices), [2, 3, 2, 3, 2, 3]);
  // skinC has identical joint+IBM to skinA -> reuses slots 0/1.
  assert.deepEqual(Array.from(model.meshes[2].skin.jointIndices), [0, 1, 0, 1, 0, 1]);
  assert.equal(model.meshes[0].skin.joints.length, 4);
  assert.equal(model.meshes[1].skin.joints.length, 4);
  for (const mesh of model.meshes) {
    for (let g = 0; g < 4; g++) {
      closeArray(flatMatrixAt(mesh.skin.joints[g].inverseBindMatrix.values, 0), flatMatrixAt(skinning.inverseBindPose, g * 16), 1e-6, 'global slot IBM consistency');
    }
  }
  assert.equal(model.meshes[0].skin.jointIndices === model.meshes[2].skin.jointIndices, false);
  assert.equal(model.meshes[0].skin.jointWeights === model.meshes[2].skin.jointWeights, false);
  assert.equal(model.meshes[0].skin.joints === model.meshes[2].skin.joints, false);
  assert.deepEqual(model.metadata.skinning.instances.map(item => item.controllerId), ['skinA', 'skinB', 'skinC']);
}

// ---------------------------------------------------------------------------
// 11. Morph controllers: NORMALIZED / RELATIVE, geometry targets, instancing, morph+skin chains
// ---------------------------------------------------------------------------
{
  const model = new DAELoader().parse(MORPH_FIXTURE);
  assert.equal(model.meshes.length, 1);
  const mesh = model.meshes[0];
  assert.equal(mesh.morphTargets.length, 2);
  assert.deepEqual(mesh.morphTargets.map(t => t.name), ['lift', 'peak']);
  assert.deepEqual(mesh.morphTargets.map(t => t.channel), ['lift', 'peak']);
  closeArray(mesh.morphTargets.map(t => t.weight), [0.25, 0.5], 1e-6, 'morph default weights');
  closeArray(Array.from(mesh.morphTargets[0].positions), [0, 0, 1, 0, 0, 1, 0, 0, 1], 1e-6, 'lift delta');
  closeArray(Array.from(mesh.morphTargets[1].positions), [0, 0, 0, 0, 1, 0, 0, 0, 0], 1e-6, 'peak delta');
  assert.equal(mesh.skin, undefined);
  const clip = model.animationClips.MorphSweep;
  assert.ok(clip);
  assert.equal(clip.duration, 2);
  assert.equal(clip.morphWeightTracks.length, 2);
  const track0 = clip.morphWeightTracks[0];
  const track1 = clip.morphWeightTracks[1];
  assert.equal(track0.channel, 'lift');
  assert.equal(track1.channel, 'peak');
  assert.deepEqual(track0.keyframes.map(k => [k.time, k.weight]), [[0, 0], [1, 1], [2, 0]]);
  assert.deepEqual(track1.keyframes.map(k => [k.time, k.weight]), [[0, 0], [1, 0.5], [2, 1]]);
  assert.equal(track0.channelData.interpolation, 'LINEAR');
  assert.equal(track0.channelData.componentCount, 1);
  assert.equal(track0.controllerId, 'morph-controller');
  assert.equal(track0.meshIndex, 0);
  const morphSampler = new AnimationSampler(clip, 0);
  close(morphSampler.sampleMorphWeight(track0, 0.5, false), 0.5, 1e-5, 'morph weight sample at 0.5');
  close(morphSampler.sampleMorphWeight(track1, 0.5, false), 0.25, 1e-5, 'morph weight sample at 0.5');
  close(morphSampler.sampleMorphWeight(track1, 2, false), 1, 1e-5, 'morph weight sample at 2');
}

// 11b. NORMALIZED morph referencing a separate geometry target, plus world-transform baking of morph deltas.
{
  const text = daeRoot(`
    <library_geometries>
      <geometry id="base"><mesh>
        <source id="bp"><float_array id="bpa" count="9">0 0 0 1 0 0 0 1 0</float_array>
          <technique_common><accessor source="#bpa" count="3" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
        <vertices id="bv"><input semantic="POSITION" source="#bp"/></vertices>
        <triangles count="1"><input semantic="VERTEX" source="#bv" offset="0"/><p>0 1 2</p></triangles>
      </mesh></geometry>
      <geometry id="targetG"><mesh>
        <source id="tp"><float_array id="tpa" count="9">0 0 2 1 0 2 0 1 2</float_array>
          <technique_common><accessor source="#tpa" count="3" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
        <vertices id="tv"><input semantic="POSITION" source="#tp"/></vertices>
        <triangles count="1"><input semantic="VERTEX" source="#tv" offset="0"/><p>0 1 2</p></triangles>
      </mesh></geometry>
    </library_geometries>
    <library_controllers><controller id="morphNorm"><morph source="#base">
      <source id="mt"><Name_array id="mta" count="1">targetG</Name_array>
        <technique_common><accessor source="#mta" count="1" stride="1"><param name="MORPH_TARGET" type="Name"/></accessor></technique_common></source>
      <source id="mw"><float_array id="mwa" count="1">0.75</float_array>
        <technique_common><accessor source="#mwa" count="1" stride="1"><param name="MORPH_WEIGHT" type="float"/></accessor></technique_common></source>
      <targets><input semantic="MORPH_TARGET" source="#mt"/><input semantic="MORPH_WEIGHT" source="#mw"/></targets>
    </morph></controller></library_controllers>
    ${sceneBlock(`
      <node id="a"><instance_controller url="#morphNorm"/></node>
      <node id="b"><scale>2 2 2</scale><translate>10 0 0</translate><instance_controller url="#morphNorm"/></node>`)}`);
  const model = new DAELoader().parse(text);
  assert.equal(model.meshes.length, 2);
  const [a, b] = model.meshes;
  assert.equal(a.morphTargets.length, 1);
  assert.equal(a.morphTargets[0].name, 'targetG');
  close(a.morphTargets[0].weight, 0.75, 1e-6, 'normalized morph default weight');
  // NORMALIZED absolute target positions minus base -> delta (0,0,2) for every vertex.
  closeArray(Array.from(a.morphTargets[0].positions), [0, 0, 2, 0, 0, 2, 0, 0, 2], 1e-6, 'normalized morph delta');
  // Instance B XML order is scale then translate (translate is applied first in row-vector p*T*S => scaled to x=20).
  closeArray(Array.from(b.vertices).slice(0, 4), [20, 0, 0, 1], 1e-6, 'morph instance B base vertex');
  closeArray(Array.from(b.morphTargets[0].positions), [0, 0, 4, 0, 0, 4, 0, 0, 4], 1e-6, 'morph instance B delta');
  assert.notEqual(a.morphTargets, b.morphTargets);
  assert.notEqual(a.morphTargets[0].positions, b.morphTargets[0].positions);
  assert.equal(a.morphTargets[0].positions === b.morphTargets[0].positions, false);
}

// 11c. Controller chain: skin -> morph -> geometry exposes both skin and morphTargets; morph -> skin also works.
{
  const IDENT = '1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 1';
  const makeText = (outerType) => daeRoot(`
    <library_geometries><geometry id="g"><mesh>
      <source id="p"><float_array id="pa" count="9">0 0 0 1 0 0 0 1 0</float_array>
        <technique_common><accessor source="#pa" count="3" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
      <vertices id="v"><input semantic="POSITION" source="#p"/></vertices>
      <triangles count="1"><input semantic="VERTEX" source="#v" offset="0"/><p>0 1 2</p></triangles></mesh></geometry></library_geometries>
    <library_controllers>
      <controller id="morphC"><morph source="${outerType === 'skinOuter' ? '#g' : '#skinC'}" method="RELATIVE">
        <source id="mt"><Name_array id="mta" count="1">t1</Name_array>
          <technique_common><accessor source="#mta" count="1" stride="1"><param name="MORPH_TARGET" type="Name"/></accessor></technique_common></source>
        <source id="mw"><float_array id="mwa" count="1">0.5</float_array>
          <technique_common><accessor source="#mwa" count="1" stride="1"><param name="MORPH_WEIGHT" type="float"/></accessor></technique_common></source>
        <source id="t1"><float_array id="t1a" count="9">0 0 1 0 0 0 0 0 0</float_array>
          <technique_common><accessor source="#t1a" count="3" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
        <targets><input semantic="MORPH_TARGET" source="#mt"/><input semantic="MORPH_WEIGHT" source="#mw"/></targets>
      </morph></controller>
      <controller id="skinC"><skin source="${outerType === 'skinOuter' ? '#morphC' : '#g'}">
        <source id="j"><Name_array id="ja" count="1">root</Name_array>
          <technique_common><accessor source="#ja" count="1" stride="1"><param name="JOINT" type="Name"/></accessor></technique_common></source>
        <source id="ibm"><float_array id="ibma" count="16">${IDENT}</float_array>
          <technique_common><accessor source="#ibma" count="1" stride="16"><param name="TRANSFORM" type="float4x4"/></accessor></technique_common></source>
        <source id="w"><float_array id="wa" count="1">1</float_array>
          <technique_common><accessor source="#wa" count="1" stride="1"><param name="WEIGHT" type="float"/></accessor></technique_common></source>
        <joints><input semantic="JOINT" source="#j"/><input semantic="INV_BIND_MATRICES" source="#ibm"/></joints>
        <vertex_weights count="3"><input semantic="JOINT" source="#j" offset="0"/><input semantic="WEIGHT" source="#w" offset="1"/>
          <vcount>1 1 1</vcount><v>0 0 0 0 0 0</v></vertex_weights>
      </skin></controller>
    </library_controllers>
    ${sceneBlock(`<node id="root"><node id="m"><instance_controller url="#${outerType === 'skinOuter' ? 'skinC' : 'morphC'}"/></node></node>`)}`);
  for (const outerType of ['skinOuter', 'morphOuter']) {
    const model = new DAELoader().parse(makeText(outerType));
    const mesh = model.meshes[0];
    assert.ok(mesh.skin, `${outerType}: skin must be present`);
    assert.ok(mesh.morphTargets, `${outerType}: morphTargets must be present`);
    assert.equal(mesh.morphTargets[0].name, 't1');
    close(mesh.morphTargets[0].weight, 0.5, 1e-6, `${outerType}: morph weight`);
    closeArray(Array.from(mesh.skin.jointWeights), [1, 1, 1], 1e-6, `${outerType}: skin weights`);
    assert.equal(model.metadata.limitations.length, 0, `${outerType}: no limitations`);
  }
}

// ---------------------------------------------------------------------------
// 12. Convex hull: fixture, non-convex point clouds, closedness, normals, degeneracies
// ---------------------------------------------------------------------------
{
  const model = new DAELoader().parse(HULL_FIXTURE);
  assert.equal(model.meshes.length, 1);
  const mesh = model.meshes[0];
  assert.equal(mesh.name, 'CubeHull');
  assert.equal(mesh.vertices.length / 4, 8);
  assert.equal(mesh.faces.length, 12);
  const info = model.metadata.convexHulls[0];
  assert.equal(info.geometryId, 'cube-hull');
  assert.equal(info.hullOf, 'point-cloud');
  assert.equal(info.pointCount, 12);
  assert.equal(info.uniquePointCount, 12);
  assert.equal(info.hullVertexCount, 8);
  assert.equal(info.faceCount, 12);
  close(info.volume, 8, 1e-5, 'fixture hull volume');
  assert.equal(mesh.convexHullOf, 'point-cloud');
  assert.equal(mesh.convexHull.volume, 8);
  // Instance translate (5,0,0) is baked into mesh vertices; hull info stays in source coordinates.
  function signedVolume(m) {
    let volume = 0;
    for (const face of m.faces) {
      const [ia, ib, ic] = Array.from(face.vertexIndices);
      const a = vertexAt(m, ia), b = vertexAt(m, ib), c = vertexAt(m, ic);
      volume += (
        a[0] * (b[1] * c[2] - b[2] * c[1]) -
        a[1] * (b[0] * c[2] - b[2] * c[0]) +
        a[2] * (b[0] * c[1] - b[1] * c[0])
      ) / 6;
    }
    return volume;
  }
  close(signedVolume(mesh), 8, 1e-5, 'cube hull signed volume (positive winding)');
  const center = [5, 0, 0];
  const edges = new Map();
  for (let f = 0; f < mesh.faces.length; f++) {
    const face = mesh.faces[f];
    const [ia, ib, ic] = Array.from(face.vertexIndices);
    const a = vertexAt(mesh, ia), b = vertexAt(mesh, ib), c = vertexAt(mesh, ic);
    const normal = [
      (b[1] - a[1]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[1] - a[1]),
      (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2]),
      (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
    ];
    const normalLen = Math.hypot(...normal);
    assert.ok(normalLen > 1e-8, `face ${f} non-degenerate`);
    const faceCenter = [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3];
    const outward = normal[0] * (faceCenter[0] - center[0]) + normal[1] * (faceCenter[1] - center[1]) + normal[2] * (faceCenter[2] - center[2]);
    assert.ok(outward > 0, `face ${f} must wind outward`);
    assert.ok(face.normalIndices.length === 3, `face ${f} has per-corner normals`);
    for (const ni of face.normalIndices) {
      const nx = mesh.normals[ni * 3], ny = mesh.normals[ni * 3 + 1], nz = mesh.normals[ni * 3 + 2];
      close(Math.hypot(nx, ny, nz), 1, 1e-5, `face ${f} unit normal`);
      close(nx * normal[0] + ny * normal[1] + nz * normal[2] > 0 ? 1 : 0, 1, 1e-6, `face ${f} normal direction`);
    }
    const corners = [ia, ib, ic];
    for (let e = 0; e < 3; e++) {
      const u = corners[e], v = corners[(e + 1) % 3];
      const key = u < v ? `${u},${v}` : `${v},${u}`;
      edges.set(key, (edges.get(key) ?? 0) + 1);
    }
  }
  assert.equal(edges.size, 18);
  for (const count of edges.values()) assert.equal(count, 2, 'closed hull: every edge shared by exactly two faces');

  // Tetrahedron + interior points: 4 hull vertices, 4 faces, volume 1/6.
  const tetPts = [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1], [0.1, 0.1, 0.1], [0.2, 0.05, 0.05]];
  const tetText = daeRoot(`<library_geometries>
    <geometry id="tetra-base"><mesh>
      <source id="tp"><float_array id="tpa" count="${tetPts.flat().length}">${tetPts.flat().join(' ')}</float_array>
        <technique_common><accessor source="#tpa" count="${tetPts.length}" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
      <vertices id="tv"><input semantic="POSITION" source="#tp"/></vertices>
      <triangles count="1"><input semantic="VERTEX" source="#tv" offset="0"/><p>0 0 0</p></triangles>
    </mesh></geometry>
    <geometry id="tetra-hull"><convex_mesh convex_hull_of="#tetra-base"/></geometry>
  </library_geometries>
  ${sceneBlock(`<node><instance_geometry url="#tetra-hull"/></node>`)}`);
  const tetraModel = new DAELoader().parse(tetText);
  const tetraMesh = tetraModel.meshes[0];
  assert.equal(tetraMesh.vertices.length / 4, 4);
  assert.equal(tetraMesh.faces.length, 4);
  close(tetraModel.metadata.convexHulls[0].volume, 1 / 6, 1e-6, 'tetrahedron hull volume');
  close(signedVolume(tetraMesh), 1 / 6, 1e-6, 'tetrahedron signed volume');
  assert.equal(tetraModel.metadata.convexHulls[0].uniquePointCount, 6);
  assert.equal(tetraModel.metadata.convexHulls[0].hullVertexCount, 4);

  // Chained convex_hull_of: hull of a hull.
  const chainText = daeRoot(`<library_geometries>
    <geometry id="base"><mesh>
      <source id="cp"><float_array id="cpa" count="${tetPts.flat().length}">${tetPts.flat().join(' ')}</float_array>
        <technique_common><accessor source="#cpa" count="${tetPts.length}" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
      <vertices id="cv"><input semantic="POSITION" source="#cp"/></vertices>
      <triangles count="1"><input semantic="VERTEX" source="#cv" offset="0"/><p>0 0 0</p></triangles>
    </mesh></geometry>
    <geometry id="hull1"><convex_mesh convex_hull_of="#base"/></geometry>
    <geometry id="hull2"><convex_mesh convex_hull_of="#hull1"/></geometry>
  </library_geometries>
  ${sceneBlock(`<node><instance_geometry url="#hull2"/></node>`)}`);
  const chainModel = new DAELoader().parse(chainText);
  assert.equal(chainModel.metadata.convexHulls.length, 2);
  close(chainModel.metadata.convexHulls[1].volume, 1 / 6, 1e-6, 'chained hull volume');
  assert.equal(chainModel.metadata.convexHulls[1].hullOf, 'hull1');

  // Degenerate: coplanar points on z=2 plane -> two-sided zero-volume polygon.
  const planePts = [[0, 0, 2], [2, 0, 2], [2, 2, 2], [0, 2, 2], [1, 0, 2], [1, 1, 2]];
  function hullOfPoints(points, extraGeometry = '') {
    return new DAELoader().parse(daeRoot(`<library_geometries>
      <geometry id="base"><mesh>
        <source id="dp"><float_array id="dpa" count="${points.flat().length}">${points.flat().join(' ')}</float_array>
          <technique_common><accessor source="#dpa" count="${points.length}" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
        <vertices id="dv"><input semantic="POSITION" source="#dp"/></vertices>
        <triangles count="1"><input semantic="VERTEX" source="#dv" offset="0"/><p>0 0 0</p></triangles>
      </mesh></geometry>
      <geometry id="hull"><convex_mesh convex_hull_of="#base"/></geometry>${extraGeometry}
    </library_geometries>
    ${sceneBlock(`<node><instance_geometry url="#hull"/></node>`)}`));
  }
  const planeModel = hullOfPoints(planePts);
  const planeMesh = planeModel.meshes[0];
  assert.equal(planeMesh.type, 'mesh');
  assert.equal(planeMesh.vertices.length / 4, 4);
  assert.equal(planeMesh.faces.length, 2);
  assert.equal(planeModel.metadata.convexHulls[0].degenerate, 'coplanar');
  assert.equal(planeModel.metadata.convexHulls[0].volume, 0);
  assert.equal(planeModel.metadata.convexHulls[0].hullVertexCount, 4);
  assert.deepEqual(planeMesh.faces.map(face => Array.from(face.vertexIndices)), [[0, 1, 2, 3], [3, 2, 1, 0]]);
  assert.equal(planeMesh.normals.length, 6);
  const frontNormal = Array.from(planeMesh.normals.slice(0, 3));
  const backNormal = Array.from(planeMesh.normals.slice(3, 6));
  close(Math.abs(frontNormal[2]), 1, 1e-6, 'coplanar front normal is ±Z');
  closeArray(frontNormal.map(v => -v), backNormal, 1e-6, 'coplanar back normal opposite front');
  for (const face of planeMesh.faces) {
    const indices = Array.from(face.vertexIndices);
    const a = vertexAt(planeMesh, indices[0]), b = vertexAt(planeMesh, indices[1]), c = vertexAt(planeMesh, indices[2]);
    const winding = [
      (b[1] - a[1]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[1] - a[1]),
      (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2]),
      (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
    ];
    const expectedNormal = Array.from(planeMesh.normals.slice(face.normalIndices[0] * 3, face.normalIndices[0] * 3 + 3));
    assert.ok(winding[0] * expectedNormal[0] + winding[1] * expectedNormal[1] + winding[2] * expectedNormal[2] > 0, 'coplanar face winding agrees with its normal');
  }
  for (let i = 0; i < 4; i++) close(vertexAt(planeMesh, i)[2], 2, 1e-6, 'coplanar z');
  // Coplanar points in the XZ plane exercise the basis projection with a non-Z normal.
  const xzPts = [[0, 5, 0], [2, 5, 0], [2, 5, 2], [0, 5, 2]];
  const xzModel = hullOfPoints(xzPts);
  assert.equal(xzModel.metadata.convexHulls[0].degenerate, 'coplanar');
  close(Math.abs(xzModel.meshes[0].normals[1]), 1, 1e-6, 'XZ plane hull normal is ±Y');

  // Collinear and single point degeneracies.
  const lineModel = hullOfPoints([[0, 0, 0], [1, 1, 1], [2, 2, 2], [0.5, 0.5, 0.5]]);
  const lineMesh = lineModel.meshes[0];
  assert.equal(lineMesh.type, 'line');
  assert.equal(lineMesh.vertices.length / 4, 2);
  assert.deepEqual(lineMesh.lines, [[0, 1]]);
  assert.equal(lineModel.metadata.convexHulls[0].degenerate, 'collinear');
  closeArray(Array.from(lineMesh.vertices), [0, 0, 0, 1, 2, 2, 2, 1], 1e-6, 'collinear endpoints');
  const pointModel = hullOfPoints([[1, 2, 3], [1, 2, 3]]);
  const pointMesh = pointModel.meshes[0];
  assert.equal(pointMesh.type, 'point');
  assert.equal(pointMesh.vertices.length / 4, 1);
  assert.deepEqual(pointMesh.points, [[0]]);
  assert.equal(pointModel.metadata.convexHulls[0].degenerate, 'point');
  closeArray(Array.from(pointMesh.vertices), [1, 2, 3, 1], 1e-6, 'single hull point');
}


// ---------------------------------------------------------------------------
// 13. Animations: node TRS channels, interpolation semantics, matrix targets,
//     animation_clip library, single-weight morph channel, skipped targets
// ---------------------------------------------------------------------------
{
  const text = daeRoot(`
    <library_animations><animation id="move" name="Move">
      <source id="t"><float_array id="ta" count="2">0 2</float_array>
        <technique_common><accessor source="#ta" count="2" stride="1"><param name="TIME" type="float"/></accessor></technique_common></source>
      <source id="o1"><float_array id="o1a" count="6">1 0 0 5 0 0</float_array>
        <technique_common><accessor source="#o1a" count="2" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
      <source id="ang"><float_array id="anga" count="2">0 90</float_array>
        <technique_common><accessor source="#anga" count="2" stride="1"><param name="ANGLE" type="float"/></accessor></technique_common></source>
      <source id="sc"><float_array id="sca" count="6">1 1 1 2 2 2</float_array>
        <technique_common><accessor source="#sca" count="2" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
      <source id="step"><IDREF_array id="stepa" count="1">STEP</IDREF_array>
        <technique_common><accessor source="#stepa" count="1" stride="1"><param name="INTERPOLATION" type="IDREF"/></accessor></technique_common></source>
      <sampler id="sT"><input semantic="INPUT" source="#t"/><input semantic="OUTPUT" source="#o1"/></sampler>
      <sampler id="sR"><input semantic="INPUT" source="#t"/><input semantic="OUTPUT" source="#ang"/></sampler>
      <sampler id="sS"><input semantic="INPUT" source="#t"/><input semantic="OUTPUT" source="#sc"/><input semantic="INTERPOLATION" source="#step"/></sampler>
      <channel source="#sT" target="mover/location"/>
      <channel source="#sR" target="mover/rotZ.ANGLE"/>
      <channel source="#sS" target="mover/size"/>
    </animation></library_animations>
    ${sceneBlock(`<node id="mover" name="Mover"><translate sid="location">1 0 0</translate><rotate sid="rotZ">0 0 1 0</rotate><scale sid="size">1 1 1</scale></node>`)}`);
  const model = new DAELoader().parse(text);
  const clip = model.animationClips.Move;
  assert.ok(clip);
  assert.equal(clip.name, 'Move');
  assert.equal(clip.duration, 2);
  assert.equal(clip.boneTracks, undefined);
  assert.equal(clip.keyframes.length, 0);
  assert.equal(clip.nodeTracks.length, 1);
  assert.ok(clip.nodeKeyframes.length >= 2);
  const track = clip.nodeTracks[0];
  assert.equal(track.nodeIndex, 0);
  assert.equal(track.nodeId, 'mover');
  closeArray(Array.from(track.restTranslation), [1, 0, 0], 1e-6, 'rest translation');
  closeArray(Array.from(track.restRotation), [0, 0, 0, 1], 1e-6, 'rest rotation');
  closeArray(Array.from(track.restScale), [1, 1, 1], 1e-6, 'rest scale');
  assert.equal(track.translation.interpolation, 'LINEAR');
  assert.deepEqual(Array.from(track.translation.times), [0, 2]);
  closeArray(Array.from(track.translation.values), [1, 0, 0, 5, 0, 0], 1e-6, 'translation keys');
  assert.equal(track.rotation.componentCount, 4);
  assert.equal(track.rotation.interpolation, 'LINEAR');
  const rotValues = Array.from(track.rotation.values);
  closeArray(rotValues.slice(0, 4), [0, 0, 0, 1], 1e-6, 'rotation key 0 quaternion');
  closeArray(rotValues.slice(4, 8), [0, 0, Math.SQRT1_2, Math.SQRT1_2], 1e-6, 'rotation key 1 quaternion');
  assert.equal(track.scale.interpolation, 'STEP');
  const sampler = new AnimationSampler(clip, 0);
  const mid = sampler.sampleNode(0, 1, false);
  assert.ok(mid);
  close(mid.m41, 3, 1e-5, 'mid translation x');
  close(mid.m11, Math.SQRT1_2, 1e-5, 'mid rotation m11');
  close(mid.m12, Math.SQRT1_2, 1e-5, 'mid rotation m12');
  close(mid.m21, -Math.SQRT1_2, 1e-5, 'mid rotation m21');
  close(mid.m22, Math.SQRT1_2, 1e-5, 'mid rotation m22');
  close(mid.m22, Math.SQRT1_2, 1e-5, 'mid scale stays 1 (STEP)');
  const end = sampler.sampleNode(0, 2, false);
  close(end.m41, 5, 1e-5, 'end translation x');
  close(end.m11, 0, 1e-5, 'end rotation m11');
  close(end.m12, 2, 1e-5, 'end rotation m12 includes scale 2');
  close(end.m21, -2, 1e-5, 'end rotation m21 includes scale 2');
  close(end.m22, 0, 1e-5, 'end rotation m22');
  close(end.m33, 2, 1e-5, 'end scale z = 2');
  closeArray(Array.from(clip.nodeKeyframes[0].transform).slice(12, 15), [1, 0, 0], 1e-6, 'first node keyframe translation');
  assert.equal(model.metadata.animations.count, 1);
  assert.deepEqual(model.metadata.animations.names, ['Move']);
  assert.deepEqual(model.metadata.animations.clips, ['Move']);
  assert.equal(model.metadata.animations.channelCount, 3);
  assert.deepEqual(model.metadata.animations.interpolations, ['LINEAR', 'STEP']);
}

// 13b. COLLADA interpolation modes: LINEAR, STEP, LINEAR_NORM, BEZIER (1D tangent form),
//      HERMITE, CARDINAL, BSPLINE evaluated through AnimationSampler.sampleNode.
{
  function sampleTranslateAt({ times, values, interp, extraSources = '', extraInputs = '', sampleTimes }) {
    const paramCount = values.flat().length;
    const stride = values[0].length;
    const params = stride === 1
      ? '<param name="X" type="float"/>'
      : '<param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/>';
    const valueCount = times.length;
    const text = daeRoot(`
      <library_animations><animation id="a" name="A">
        <source id="in"><float_array id="ina" count="${times.length}">${times.join(' ')}</float_array>
          <technique_common><accessor source="#ina" count="${times.length}" stride="1"><param name="TIME" type="float"/></accessor></technique_common></source>
        <source id="out"><float_array id="outa" count="${paramCount}">${values.flat().join(' ')}</float_array>
          <technique_common><accessor source="#outa" count="${valueCount}" stride="${stride}">${params}</accessor></technique_common></source>
        <source id="interp"><IDREF_array id="interpa" count="1">${interp}</IDREF_array>
          <technique_common><accessor source="#interpa" count="1" stride="1"><param name="INTERPOLATION" type="IDREF"/></accessor></technique_common></source>
        ${extraSources}
        <sampler id="s"><input semantic="INPUT" source="#in"/><input semantic="OUTPUT" source="#out"/><input semantic="INTERPOLATION" source="#interp"/>${extraInputs}</sampler>
        <channel source="#s" target="mover/translate"/>
      </animation></library_animations>
      ${sceneBlock(`<node id="mover"><translate sid="translate">0 0 0</translate></node>`)}`);
    const model = new DAELoader().parse(text);
    const clip = model.animationClips.A;
    const sampler = new AnimationSampler(clip, 0);
    return sampleTimes.map(time => sampler.sampleNode(0, time, false).m41);
  }
  // LINEAR / LINEAR_NORM
  close(sampleTranslateAt({ times: [0, 2], values: [[0, 0, 0], [10, 0, 0]], interp: 'LINEAR', sampleTimes: [1] })[0], 5, 1e-5, 'LINEAR midpoint');
  close(sampleTranslateAt({ times: [0, 2], values: [[0, 0, 0], [10, 0, 0]], interp: 'LINEAR_NORM', sampleTimes: [0.5, 1, 1.5] })[1], 5, 1e-5, 'LINEAR_NORM midpoint');
  // STEP holds the previous key value
  {
    const [at1, at2, atLate] = sampleTranslateAt({ times: [0, 2], values: [[0, 0, 0], [10, 0, 0]], interp: 'STEP', sampleTimes: [1, 2, 1.999] });
    close(at1, 0, 1e-6, 'STEP at t=1');
    close(at2, 10, 1e-6, 'STEP at t=2');
    close(atLate, 0, 1e-6, 'STEP holds before t=2');
  }
  // BEZIER with 1D tangents (no time component in tangent source; controls at 1/3,2/3):
  // outT key0 = 10, inT key1 = 10 => y(0.5) = 3*.25*.5*10 + 3*.25*.5*10 + .125*10 = 8.75.
  {
    const extraSources = `
      <source id="inT"><float_array id="inTa" count="6">0 0 0 10 0 0</float_array>
        <technique_common><accessor source="#inTa" count="2" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
      <source id="outT"><float_array id="outTa" count="6">10 0 0 0 0 0</float_array>
        <technique_common><accessor source="#outTa" count="2" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>`;
    const extraInputs = `<input semantic="IN_TANGENT" source="#inT"/><input semantic="OUT_TANGENT" source="#outT"/>`;
    const [mid] = sampleTranslateAt({ times: [0, 2], values: [[0, 0, 0], [10, 0, 0]], interp: 'BEZIER', extraSources, extraInputs, sampleTimes: [1] });
    close(mid, 8.75, 5e-3, 'BEZIER 1D tangent midpoint');
  }
  // HERMITE with tangent vectors (time + value): T0=(2,20), T1=(2,0) => C0=(2/3,20/3), C1=(4/3,10) -> y(0.5)=7.5.
  {
    const extraSources = `
      <source id="inT"><float_array id="inTa" count="8">0 0 0 0 2 0 0 0</float_array>
        <technique_common><accessor source="#inTa" count="2" stride="4"><param name="TIME" type="float"/><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
      <source id="outT"><float_array id="outTa" count="8">2 20 0 0 0 0 0 0</float_array>
        <technique_common><accessor source="#outTa" count="2" stride="4"><param name="TIME" type="float"/><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>`;
    const extraInputs = `<input semantic="IN_TANGENT" source="#inT"/><input semantic="OUT_TANGENT" source="#outT"/>`;
    const [mid] = sampleTranslateAt({ times: [0, 2], values: [[0, 0, 0], [10, 0, 0]], interp: 'HERMITE', extraSources, extraInputs, sampleTimes: [1] });
    close(mid, 7.5, 5e-3, 'HERMITE midpoint');
  }
  // CARDINAL (Catmull-Rom, tension 0): keys 0,10,0 at t=0,1,2 -> at t=0.5 = 6.25.
  {
    const [half, key] = sampleTranslateAt({ times: [0, 1, 2], values: [[0, 0, 0], [10, 0, 0], [0, 0, 0]], interp: 'CARDINAL', sampleTimes: [0.5, 1] });
    close(half, 6.25, 5e-3, 'CARDINAL at t=0.5');
    close(key, 10, 5e-3, 'CARDINAL passes through key at t=1');
  }
  // BSPLINE uniform cubic with mirrored endpoints: at t=0.5 = 55/12, at t=1 = 20/3.
  {
    const [half, key] = sampleTranslateAt({ times: [0, 1, 2], values: [[0, 0, 0], [10, 0, 0], [0, 0, 0]], interp: 'B_SPLINE', sampleTimes: [0.5, 1] });
    close(half, 55 / 12, 5e-3, 'BSPLINE at t=0.5');
    close(key, 20 / 3, 5e-3, 'BSPLINE at t=1');
  }
}

// 13c. Multi-axis rotation channels (two rotate items) and matrix channel.
{
  function rxRow(deg) {
    const r = deg * Math.PI / 180, c = Math.cos(r), s = Math.sin(r);
    return [1, 0, 0, 0, 0, c, s, 0, 0, -s, c, 0, 0, 0, 0, 1];
  }
  function ryRow(deg) {
    const r = deg * Math.PI / 180, c = Math.cos(r), s = Math.sin(r);
    return [c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 0, 1];
  }
  const text = daeRoot(`
    <library_animations><animation id="rigAnim" name="RigAnim">
      <source id="t"><float_array id="ta" count="2">0 1</float_array>
        <technique_common><accessor source="#ta" count="2" stride="1"><param name="TIME" type="float"/></accessor></technique_common></source>
      <source id="rx"><float_array id="rxa" count="2">0 90</float_array>
        <technique_common><accessor source="#rxa" count="2" stride="1"><param name="ANGLE" type="float"/></accessor></technique_common></source>
      <source id="ry"><float_array id="rya" count="2">0 90</float_array>
        <technique_common><accessor source="#rya" count="2" stride="1"><param name="ANGLE" type="float"/></accessor></technique_common></source>
      <source id="mat"><float_array id="mata" count="32">1 0 0 2 0 1 0 3 0 0 1 4 0 0 0 1 1 0 0 12 0 1 0 13 0 0 1 14 0 0 0 1</float_array>
        <technique_common><accessor source="#mata" count="2" stride="16"><param name="TRANSFORM" type="float4x4"/></accessor></technique_common></source>
      <source id="mt"><float_array id="mta2" count="2">0 1</float_array>
        <technique_common><accessor source="#mta2" count="2" stride="1"><param name="TIME" type="float"/></accessor></technique_common></source>
      <sampler id="sx"><input semantic="INPUT" source="#t"/><input semantic="OUTPUT" source="#rx"/></sampler>
      <sampler id="sy"><input semantic="INPUT" source="#t"/><input semantic="OUTPUT" source="#ry"/></sampler>
      <sampler id="sm"><input semantic="INPUT" source="#mt"/><input semantic="OUTPUT" source="#mat"/></sampler>
      <channel source="#sx" target="rig/rx.ANGLE"/>
      <channel source="#sy" target="rig/ry.ANGLE"/>
      <channel source="#sm" target="poseNode/pose"/>
    </animation></library_animations>
    ${sceneBlock(`
      <node id="rig"><translate sid="t">0 0 0</translate><rotate sid="rx">1 0 0 0</rotate><rotate sid="ry">0 1 0 0</rotate></node>
      <node id="poseNode"><matrix sid="pose">1 0 0 2 0 1 0 3 0 0 1 4 0 0 0 1</matrix></node>`)}`);
  const model = new DAELoader().parse(text);
  const clip = model.animationClips.RigAnim;
  assert.ok(clip);
  assert.equal(clip.nodeTracks.length, 2);
  const nodeIndex = id => model.nodes.findIndex(n => n.id === id);
  const rigIndex = nodeIndex('rig');
  const poseIndex = nodeIndex('poseNode');
  const sampler = new AnimationSampler(clip, 0);
  // At t=1: local = Ry(90) * Rx(90) (XML order translate, rotate rx, rotate ry).
  const atEnd = Array.from(sampler.sampleNode(rigIndex, 1, false).values);
  closeArray(atEnd, multiplyFlat4(ryRow(90), rxRow(90)), 1e-3, 'multi-axis rotation at t=1');
  const atHalf = Array.from(sampler.sampleNode(rigIndex, 0.5, false).values);
  closeArray(atHalf, multiplyFlat4(ryRow(45), rxRow(45)), 2e-2, 'multi-axis rotation at t=0.5');
  // Matrix channel: raw XML translation (2,3,4) -> (12,13,14), sampled linearly at t=0.5 -> (7,8,9).
  const matMid = sampler.sampleNode(poseIndex, 0.5, false);
  assert.ok(matMid);
  close(matMid.m41, 7, 1e-4, 'matrix channel mid translation x');
  close(matMid.m42, 8, 1e-4, 'matrix channel mid translation y');
  close(matMid.m43, 9, 1e-4, 'matrix channel mid translation z');
  const poseKeyframes = clip.nodeKeyframes.filter(k => k.nodeIndex === poseIndex);
  assert.ok(poseKeyframes.length >= 2);
  closeArray(Array.from(poseKeyframes[0].transform).slice(12, 15), [2, 3, 4], 1e-5, 'matrix keyframe translation');
  // Track data for matrix channel is decomposed into TRS channels.
  const poseTrack = clip.nodeTracks.find(t => t.nodeIndex === poseIndex);
  assert.ok(poseTrack && poseTrack.translation && poseTrack.rotation && poseTrack.scale);
  assert.equal(poseTrack.translation.componentCount, 3);
  assert.equal(poseTrack.rotation.componentCount, 4);
}

// 13d. <library_animation_clips> merges referenced top-level animations into a named clip.
{
  // 13c2. Large angle spans (>180°) must interpolate angles linearly, not take the quaternion shortest arc.
  const text = daeRoot(`
    <library_animations><animation id="longArc" name="LongArc">
      <source id="t"><float_array id="ta" count="2">0 2</float_array>
        <technique_common><accessor source="#ta" count="2" stride="1"><param name="TIME" type="float"/></accessor></technique_common></source>
      <source id="o4"><float_array id="o4a" count="8">0 0 1 0 0 0 1 270</float_array>
        <technique_common><accessor source="#o4a" count="2" stride="4"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/><param name="ANGLE" type="float"/></accessor></technique_common></source>
      <source id="o1"><float_array id="o1a" count="2">0 270</float_array>
        <technique_common><accessor source="#o1a" count="2" stride="1"><param name="ANGLE" type="float"/></accessor></technique_common></source>
      <sampler id="s4"><input semantic="INPUT" source="#t"/><input semantic="OUTPUT" source="#o4"/></sampler>
      <sampler id="s1"><input semantic="INPUT" source="#t"/><input semantic="OUTPUT" source="#o1"/></sampler>
      <channel source="#s4" target="rot4/rot"/>
      <channel source="#s1" target="rot1/rot.ANGLE"/>
    </animation></library_animations>
    ${sceneBlock(`
      <node id="rot4"><rotate sid="rot">0 0 1 0</rotate></node>
      <node id="rot1"><rotate sid="rot">0 0 1 0</rotate></node>`)}`);
  const model = new DAELoader().parse(text);
  const clip = model.animationClips.LongArc;
  const sampler = new AnimationSampler(clip, 0);
  for (const nodeId of ['rot4', 'rot1']) {
    const nodeIndex = model.nodes.findIndex(node => node.id === nodeId);
    const mid = sampler.sampleNode(nodeIndex, 1, false);
    close(mid.m11, -Math.SQRT1_2, 1e-3, `${nodeId} 135deg m11`);
    close(mid.m12, Math.SQRT1_2, 1e-3, `${nodeId} 135deg m12`);
    const end = sampler.sampleNode(nodeIndex, 2, false);
    close(end.m11, 0, 1e-3, `${nodeId} 270deg m11`);
    close(end.m12, -1, 1e-3, `${nodeId} 270deg m12`);
  }
}

// 13d. <library_animation_clips> merges referenced top-level animations into a named clip.
{
  const text = daeRoot(`
    <library_animations>
      <animation id="a1" name="One">
        <source id="t1"><float_array id="t1a" count="2">0 1</float_array>
          <technique_common><accessor source="#t1a" count="2" stride="1"><param name="TIME" type="float"/></accessor></technique_common></source>
        <source id="o1"><float_array id="o1a" count="6">0 0 0 2 0 0</float_array>
          <technique_common><accessor source="#o1a" count="2" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
        <sampler id="s1"><input semantic="INPUT" source="#t1"/><input semantic="OUTPUT" source="#o1"/></sampler>
        <channel source="#s1" target="mover/translate"/>
      </animation>
      <animation id="a2" name="Two">
        <source id="t2"><float_array id="t2a" count="2">0 1</float_array>
          <technique_common><accessor source="#t2a" count="2" stride="1"><param name="TIME" type="float"/></accessor></technique_common></source>
        <source id="o2"><float_array id="o2a" count="6">1 1 1 3 3 3</float_array>
          <technique_common><accessor source="#o2a" count="2" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
        <sampler id="s2"><input semantic="INPUT" source="#t2"/><input semantic="OUTPUT" source="#o2"/></sampler>
        <channel source="#s2" target="mover/scale"/>
      </animation>
    </library_animations>
    <library_animation_clips>
      <animation_clip id="clipCombined" name="Combined" start="0" end="2">
        <instance_animation url="#a1"/><instance_animation url="#a2"/>
      </animation_clip>
    </library_animation_clips>
    ${sceneBlock(`<node id="mover"><translate sid="translate">0 0 0</translate><scale sid="scale">1 1 1</scale></node>`)}`);
  const model = new DAELoader().parse(text);
  assert.deepEqual(Object.keys(model.animationClips), ['Combined']);
  assert.deepEqual(model.metadata.animations.clips, ['Combined']);
  assert.equal(model.metadata.animations.channelCount, 2);
  const clip = model.animationClips.Combined;
  assert.equal(clip.duration, 2);
  assert.equal(clip.start, 0);
  assert.equal(clip.end, 2);
  assert.equal(clip.nodeTracks.length, 1);
  const sampler = new AnimationSampler(clip, 0);
  const mid = sampler.sampleNode(0, 0.5, false);
  close(mid.m41, 1, 1e-5, 'combined clip translation at 0.5');
  close(mid.m11, 2, 1e-5, 'combined clip scale at 0.5');
  const after = sampler.sampleNode(0, 1.5, false);
  close(after.m41, 2, 1e-5, 'combined clip translation holds end value');
  close(after.m11, 3, 1e-5, 'combined clip scale holds end value');
}

// 13e. Morph animation targeting a single weight component; STEP morph interpolation.
{
  const text = daeRoot(`
    <library_geometries><geometry id="g"><mesh>
      <source id="p"><float_array id="pa" count="9">0 0 0 1 0 0 0 1 0</float_array>
        <technique_common><accessor source="#pa" count="3" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
      <vertices id="v"><input semantic="POSITION" source="#p"/></vertices>
      <triangles count="1"><input semantic="VERTEX" source="#v" offset="0"/><p>0 1 2</p></triangles></mesh></geometry></library_geometries>
    <library_controllers><controller id="morph"><morph source="#g" method="RELATIVE">
      <source id="mt"><Name_array id="mta" count="2">t0 t1</Name_array>
        <technique_common><accessor source="#mta" count="2" stride="1"><param name="MORPH_TARGET" type="Name"/></accessor></technique_common></source>
      <source id="mw"><float_array id="mwa" count="2">0 0</float_array>
        <technique_common><accessor source="#mwa" count="2" stride="1"><param name="MORPH_WEIGHT" type="float"/></accessor></technique_common></source>
      <source id="t0"><float_array id="t0a" count="9">0 0 1 0 0 0 0 0 0</float_array>
        <technique_common><accessor source="#t0a" count="3" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
      <source id="t1"><float_array id="t1a" count="9">0 0 0 0 0 2 0 0 0</float_array>
        <technique_common><accessor source="#t1a" count="3" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
      <targets><input semantic="MORPH_TARGET" source="#mt"/><input semantic="MORPH_WEIGHT" source="#mw"/></targets>
    </morph></controller></library_controllers>
    <library_animations>
      <animation id="singleWeight" name="SingleWeight">
        <source id="tw"><float_array id="twa" count="3">0 1 2</float_array>
          <technique_common><accessor source="#twa" count="3" stride="1"><param name="TIME" type="float"/></accessor></technique_common></source>
        <source id="ow"><float_array id="owa" count="3">0 1 0.25</float_array>
          <technique_common><accessor source="#owa" count="3" stride="1"><param name="TRANSFORM" type="float"/></accessor></technique_common></source>
        <sampler id="sw"><input semantic="INPUT" source="#tw"/><input semantic="OUTPUT" source="#ow"/></sampler>
        <channel source="#sw" target="morph(1)"/>
      </animation>
      <animation id="stepWeight" name="StepWeight">
        <source id="tw2"><float_array id="tw2a" count="2">0 2</float_array>
          <technique_common><accessor source="#tw2a" count="2" stride="1"><param name="TIME" type="float"/></accessor></technique_common></source>
        <source id="ow2"><float_array id="ow2a" count="2">0 1</float_array>
          <technique_common><accessor source="#ow2a" count="2" stride="1"><param name="TRANSFORM" type="float"/></accessor></technique_common></source>
        <source id="stepSrc"><IDREF_array id="stepSrca" count="1">STEP</IDREF_array>
          <technique_common><accessor source="#stepSrca" count="1" stride="1"><param name="INTERPOLATION" type="IDREF"/></accessor></technique_common></source>
        <sampler id="sw2"><input semantic="INPUT" source="#tw2"/><input semantic="OUTPUT" source="#ow2"/><input semantic="INTERPOLATION" source="#stepSrc"/></sampler>
        <channel source="#sw2" target="morph.0"/>
      </animation>
    </library_animations>
    ${sceneBlock(`<node id="m"><instance_controller url="#morph"/></node>`)}`);
  const model = new DAELoader().parse(text);
  const single = model.animationClips.SingleWeight;
  assert.equal(single.morphWeightTracks.length, 1);
  assert.equal(single.morphWeightTracks[0].channel, 't1');
  assert.equal(single.morphWeightTracks[0].targetIndex, 1);
  assert.deepEqual(single.morphWeightTracks[0].keyframes, [
    { time: 0, weight: 0 }, { time: 1, weight: 1 }, { time: 2, weight: 0.25 }
  ]);
  const step = model.animationClips.StepWeight;
  assert.equal(step.morphWeightTracks.length, 1);
  assert.equal(step.morphWeightTracks[0].channel, 't0');
  assert.equal(step.morphWeightTracks[0].channelData.interpolation, 'STEP');
  const stepSampler = new AnimationSampler(step, 0);
  close(stepSampler.sampleMorphWeight(step.morphWeightTracks[0], 1, false), 0, 1e-6, 'STEP morph holds at t=1');
  close(stepSampler.sampleMorphWeight(step.morphWeightTracks[0], 2, false), 1, 1e-6, 'STEP morph at t=2');
}

// 13f. Animation target that cannot be resolved is skipped with a warning (no crash).
{
  const text = daeRoot(`
    <library_animations><animation id="a" name="Ghost">
      <source id="t"><float_array id="ta" count="1">0</float_array>
        <technique_common><accessor source="#ta" count="1" stride="1"><param name="TIME" type="float"/></accessor></technique_common></source>
      <source id="o"><float_array id="oa" count="3">0 0 0</float_array>
        <technique_common><accessor source="#oa" count="1" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
      <sampler id="s"><input semantic="INPUT" source="#t"/><input semantic="OUTPUT" source="#o"/></sampler>
      <channel source="#s" target="ghostNode/translate"/>
    </animation></library_animations>
    ${sceneBlock(`<node id="real"><translate>0 0 0</translate></node>`)}`);
  const model = new DAELoader().parse(text);
  const clip = model.animationClips.Ghost;
  assert.ok(clip);
  assert.equal(clip.skippedChannels, 1);
  assert.ok(model.metadata.warnings.some(w => w.includes('ghostNode/translate') && w.includes('跳过')));
  assert.equal(clip.nodeTracks, undefined);
}

// ---------------------------------------------------------------------------
// 13g. Instanced node animation
// ---------------------------------------------------------------------------
{
  // 13g. Animation targeting a <library_nodes> prototype animates every instance_node instantiation.
  const text = daeRoot(`
    <library_animations><animation id="protoAnim" name="ProtoAnim">
      <source id="t"><float_array id="ta" count="2">0 1</float_array>
        <technique_common><accessor source="#ta" count="2" stride="1"><param name="TIME" type="float"/></accessor></technique_common></source>
      <source id="o"><float_array id="oa" count="6">0 0 0 10 0 0</float_array>
        <technique_common><accessor source="#oa" count="2" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
      <sampler id="s"><input semantic="INPUT" source="#t"/><input semantic="OUTPUT" source="#o"/></sampler>
      <channel source="#s" target="proto/translate"/>
    </animation></library_animations>
    <library_nodes><node id="proto" name="Proto"><translate sid="translate">0 0 0</translate></node></library_nodes>
    ${sceneBlock(`
      <node id="parentA"><translate>10 0 0</translate><instance_node url="#proto"/></node>
      <node id="parentB"><translate>20 0 0</translate><instance_node url="#proto"/></node>`)}`);
  const model = new DAELoader().parse(text);
  const a = model.nodes.findIndex(node => node.id === 'proto' && node.parent === model.nodes.findIndex(n => n.id === 'parentA'));
  const b = model.nodes.findIndex(node => node.id === 'proto' && node.parent === model.nodes.findIndex(n => n.id === 'parentB'));
  assert.ok(a >= 0 && b >= 0 && a !== b, 'prototype instantiated twice');
  const clip = model.animationClips.ProtoAnim;
  assert.equal(clip.nodeTracks.length, 2);
  assert.deepEqual(clip.nodeTracks.map(track => track.nodeIndex).sort(), [a, b].sort());
  assert.equal(clip.nodeKeyframes.filter(keyframe => keyframe.nodeIndex === a).length, 2);
  assert.equal(clip.nodeKeyframes.filter(keyframe => keyframe.nodeIndex === b).length, 2);
  const sampler = new AnimationSampler(clip, 0);
  close(sampler.sampleNode(a, 0.5, false).m41, 5, 1e-5, 'instance A animated translation');
  close(sampler.sampleNode(b, 0.5, false).m41, 5, 1e-5, 'instance B animated translation');
}

// ---------------------------------------------------------------------------
// 14. Cameras, lights, extras / techniques
// ---------------------------------------------------------------------------
{
  const text = daeRoot(`
    <extra><technique profile="ROOT_PROFILE"><rootData flag="yes"><item>alpha</item></rootData></technique></extra>
    <library_cameras>
      <camera id="camPersp" name="PerspCam">
        <optics><technique_common><perspective>
          <xfov>90</xfov><aspect_ratio>2</aspect_ratio><znear>0.1</znear><zfar>100</zfar>
        </perspective></technique_common></optics>
      </camera>
      <camera id="camOrtho" name="OrthoCam">
        <optics><technique_common><orthographic>
          <xmag>4</xmag><ymag>3</ymag><aspect_ratio>1.3333333</aspect_ratio><znear>1</znear><zfar>50</zfar>
        </orthographic></technique_common></optics>
      </camera>
    </library_cameras>
    <library_lights>
      <light id="lAmb" name="AmbientLight"><technique_common><ambient><color>0.1 0.2 0.3</color></ambient></technique_common></light>
      <light id="lDir" name="DirectionalLight"><technique_common><directional><color>1 0 0 1</color></directional></technique_common></light>
      <light id="lPoint" name="PointLight"><technique_common><point><color>0 1 0</color><constant_attenuation>1</constant_attenuation><linear_attenuation>0.1</linear_attenuation><quadratic_attenuation>0.01</quadratic_attenuation></point></technique_common></light>
      <light id="lSpot" name="SpotLight"><technique_common><spot><color>0 0 1</color><intensity>3</intensity><falloff_angle>45</falloff_angle><falloff_exponent>2</falloff_exponent></spot></technique_common></light>
    </library_lights>
    <library_geometries><geometry id="gExtra"><mesh>
      <source id="ep"><float_array id="epa" count="9">0 0 0 1 0 0 0 1 0</float_array>
        <technique_common><accessor source="#epa" count="3" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
      <vertices id="ev"><input semantic="POSITION" source="#ep"/></vertices>
      <triangles count="1"><input semantic="VERTEX" source="#ev" offset="0"/><p>0 1 2</p></triangles>
      <extra><technique profile="GEOM_PROFILE"><hullTag>geo</hullTag></technique></extra>
    </mesh></geometry></library_geometries>
    <library_visual_scenes><visual_scene id="vs">
      <node id="camNode" name="CameraNode">
        <translate>1 2 3</translate><rotate>0 0 1 90</rotate>
        <instance_camera url="#camPersp"/>
        <extra><technique profile="NODE_PROFILE"><nodeTag count="2">beta</nodeTag></technique></extra>
      </node>
      <node id="camNode2" name="CameraNode2"><instance_camera url="#camOrtho"/></node>
      <node id="lightNode" name="LightNode"><translate>4 5 6</translate><instance_light url="#lSpot"/></node>
      <node id="lightNode2" name="LightNode2"><instance_light url="#lAmb"/><instance_light url="#lDir"/><instance_light url="#lPoint"/></node>
      <node id="geoNode" name="GeoNode"><instance_geometry url="#gExtra"/></node>
    </visual_scene></library_visual_scenes>
    <scene><instance_visual_scene url="#vs"/></scene>`);
  const model = new DAELoader().parse(text);
  assert.equal(model.cameras.length, 2);
  const [persp, ortho] = model.cameras;
  assert.equal(persp.name, 'PerspCam');
  assert.equal(persp.id, 'camPersp');
  assert.equal(persp.type, 'perspective');
  close(persp.fieldOfViewX, 90, 1e-5, 'xfov');
  close(persp.fieldOfViewY, 2 * Math.atan(Math.tan(Math.PI / 4) / 2) * 180 / Math.PI, 1e-5, 'derived yfov from xfov + aspect');
  close(persp.fieldOfView, persp.fieldOfViewY, 1e-6, 'fieldOfView defaults to yfov');
  close(persp.aspectRatio, 2, 1e-6, 'perspective aspect');
  close(persp.nearPlane, 0.1, 1e-6, 'perspective znear');
  close(persp.farPlane, 100, 1e-6, 'perspective zfar');
  assert.ok(persp.worldTransform);
  close(persp.worldTransform.m41, 1, 1e-5, 'camera world x');
  close(persp.worldTransform.m42, 2, 1e-5, 'camera world y');
  close(persp.worldTransform.m43, 3, 1e-5, 'camera world z');
  close(persp.worldTransform.m11, 0, 1e-5, 'camera world rotate m11');
  close(persp.worldTransform.m12, 1, 1e-5, 'camera world rotate m12');
  assert.equal(ortho.type, 'orthographic');
  assert.equal(ortho.name, 'OrthoCam');
  close(ortho.xmag, 4, 1e-6, 'ortho xmag');
  close(ortho.ymag, 3, 1e-6, 'ortho ymag');
  close(ortho.aspectRatio, 1.3333333, 1e-6, 'ortho aspect');
  close(ortho.nearPlane, 1, 1e-6, 'ortho znear');
  close(ortho.farPlane, 50, 1e-6, 'ortho zfar');
  const camNodes = model.nodes.filter(node => node.cameraIndex !== undefined);
  assert.equal(camNodes.length, 2);
  assert.equal(camNodes[0].cameraIndex, 0);
  assert.equal(camNodes[1].cameraIndex, 1);

  assert.equal(model.lights.length, 4);
  const byName = Object.fromEntries(model.lights.map(light => [light.name, light]));
  assert.equal(byName.AmbientLight.type, 'ambient');
  close(byName.AmbientLight.color.x, 0.1, 1e-6, 'ambient color r');
  close(byName.AmbientLight.color.y, 0.2, 1e-6, 'ambient color g');
  close(byName.AmbientLight.color.z, 0.3, 1e-6, 'ambient color b');
  close(byName.AmbientLight.intensity, 1, 1e-6, 'ambient default intensity');
  assert.equal(byName.DirectionalLight.type, 'directional');
  close(byName.DirectionalLight.color.x, 1, 1e-6, 'directional color r');
  assert.equal(byName.PointLight.type, 'point');
  close(byName.PointLight.linearAttenuation, 0.1, 1e-6, 'point linear attenuation');
  close(byName.PointLight.quadraticAttenuation, 0.01, 1e-6, 'point quadratic attenuation');
  assert.equal(byName.SpotLight.type, 'spot');
  close(byName.SpotLight.coneAngle, 45, 1e-6, 'spot cone angle');
  close(byName.SpotLight.falloffExponent, 2, 1e-6, 'spot falloff exponent');
  close(byName.SpotLight.intensity, 3, 1e-6, 'spot intensity');
  const spot = model.lights.find(light => light.name === 'SpotLight');
  assert.ok(spot.worldTransform);
  close(spot.worldTransform.m41, 4, 1e-5, 'light world x');
  close(spot.worldTransform.m42, 5, 1e-5, 'light world y');
  close(spot.worldTransform.m43, 6, 1e-5, 'light world z');
  const lightNode = model.nodes.find(node => node.id === 'lightNode');
  assert.equal(lightNode.lightIndex, model.lights.indexOf(spot));
  const multiLightNode = model.nodes.find(node => node.id === 'lightNode2');
  assert.equal(multiLightNode.lightIndex, 1);
  assert.deepEqual(multiLightNode.lightIndices, [1, 2, 3]);

  // Extras preserved as structured metadata.
  assert.equal(model.metadata.extras[0].techniques[0].profile, 'ROOT_PROFILE');
  const rootData = model.metadata.extras[0].techniques[0].children[0];
  assert.equal(rootData.name, 'rootData');
  assert.equal(rootData.attributes.flag, 'yes');
  assert.equal(rootData.children[0].text, 'alpha');
  const camNode = model.nodes.find(node => node.id === 'camNode');
  assert.equal(camNode.extras[0].techniques[0].profile, 'NODE_PROFILE');
  assert.equal(camNode.extras[0].techniques[0].children[0].name, 'nodeTag');
  assert.equal(camNode.extras[0].techniques[0].children[0].attributes.count, '2');
  assert.equal(model.meshes[0].daeExtras[0].techniques[0].profile, 'GEOM_PROFILE');
  assert.equal(model.meshes[0].daeExtras[0].techniques[0].children[0].text, 'geo');
}

// ---------------------------------------------------------------------------
// 15. Asset unit/up_axis semantics (metadata only, no implicit conversion) and error handling
// ---------------------------------------------------------------------------
{
  const text = daeRoot(`
    <asset><unit name="inch" meter="0.0254"/><up_axis>Z_UP</up_axis></asset>
    ${geometryBlock({ id: 'g', positions: [1, 2, 3, 4, 5, 6, 7, 8, 9], primitive: `<triangles count="1"><input semantic="VERTEX" source="#g-verts" offset="0"/><p>0 1 2</p></triangles>` })}
    ${sceneBlock(`<node><translate>10 0 0</translate><instance_geometry url="#g"/></node>`)}`);
  const model = new DAELoader().parse(text);
  assert.equal(model.metadata.unit.name, 'inch');
  close(model.metadata.unit.meter, 0.0254, 1e-9, 'unit meter metadata');
  assert.equal(model.metadata.upAxis, 'Z_UP');
  // Source coordinates preserved: only the node's own translate is baked, no unit scaling or axis swap.
  closeArray(Array.from(model.meshes[0].vertices), [11, 2, 3, 1, 14, 5, 6, 1, 17, 8, 9, 1], 1e-5, 'asset coordinates preserved');
}

{
  const loader = new DAELoader();
  const meshGeom = (inner) => daeRoot(`<library_geometries><geometry id="g"><mesh>${inner}</mesh></geometry></library_geometries>`);
  const vertices = `<vertices id="v"><input semantic="POSITION" source="#p"/></vertices>`;
  const pos = POSITION_SOURCE;

  // Skin missing required <joints>
  assertThrows('skin missing joints', () => loader.parse(daeRoot(`${geometryBlock({ id: 'g' })}
    <library_controllers><controller id="sk"><skin source="#g"><vertex_weights count="3"><input semantic="JOINT" source="#j" offset="0"/><input semantic="WEIGHT" source="#w" offset="1"/></vertex_weights></skin></controller></library_controllers>`)), /缺少 <joints>/);

  const validSkinParts = `
    <source id="j"><Name_array id="ja" count="1">j0</Name_array><technique_common><accessor source="#ja" count="1" stride="1"><param name="JOINT" type="Name"/></accessor></technique_common></source>
    <source id="ibm"><float_array id="ibma" count="16">1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 1</float_array><technique_common><accessor source="#ibma" count="1" stride="16"><param name="TRANSFORM" type="float4x4"/></accessor></technique_common></source>
    <source id="w"><float_array id="wa" count="1">1</float_array><technique_common><accessor source="#wa" count="1" stride="1"><param name="WEIGHT" type="float"/></accessor></technique_common></source>
    <joints><input semantic="JOINT" source="#j"/><input semantic="INV_BIND_MATRICES" source="#ibm"/></joints>`;
  const wrapSkin = (vertexInner) => daeRoot(`${geometryBlock({ id: 'g' })}
    <library_controllers><controller id="sk"><skin source="#g">${validSkinParts}${vertexInner}</skin></controller></library_controllers>
    ${sceneBlock(`<node id="j0"/><node><instance_controller url="#sk"/></node>`)}`);

  assertThrows('skin vertex count mismatch', () => loader.parse(wrapSkin(`<vertex_weights count="2"><input semantic="JOINT" source="#j" offset="0"/><input semantic="WEIGHT" source="#w" offset="1"/><vcount>1 1</vcount><v>0 0 0 0</v></vertex_weights>`)), /不一致/);
  assertThrows('skin joint index out of range', () => loader.parse(wrapSkin(`<vertex_weights count="3"><input semantic="JOINT" source="#j" offset="0"/><input semantic="WEIGHT" source="#w" offset="1"/><vcount>1 1 1</vcount><v>5 0 0 0 0 0</v></vertex_weights>`)), /关节索引越界/);
  assertThrows('skin zero weight sum', () => loader.parse(daeRoot(`${geometryBlock({ id: 'g' })}
    <library_controllers><controller id="sk"><skin source="#g">
      <source id="j"><Name_array id="ja" count="1">j0</Name_array><technique_common><accessor source="#ja" count="1" stride="1"><param name="JOINT" type="Name"/></accessor></technique_common></source>
      <source id="ibm"><float_array id="ibma" count="16">1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 1</float_array><technique_common><accessor source="#ibma" count="1" stride="16"><param name="TRANSFORM" type="float4x4"/></accessor></technique_common></source>
      <source id="w"><float_array id="wa" count="1">0</float_array><technique_common><accessor source="#wa" count="1" stride="1"><param name="WEIGHT" type="float"/></accessor></technique_common></source>
      <joints><input semantic="JOINT" source="#j"/><input semantic="INV_BIND_MATRICES" source="#ibm"/></joints>
      <vertex_weights count="3"><input semantic="JOINT" source="#j" offset="0"/><input semantic="WEIGHT" source="#w" offset="1"/><vcount>1 1 1</vcount><v>0 0 0 0 0 0</v></vertex_weights>
    </skin></controller></library_controllers>
    ${sceneBlock(`<node id="j0"/><node><instance_controller url="#sk"/></node>`)}`)), /权重和为 0/);

  // Morph errors
  assertThrows('morph bad method', () => loader.parse(daeRoot(`${geometryBlock({ id: 'g' })}
    <library_controllers><controller id="m"><morph source="#g" method="BOGUS"><source id="mt"><Name_array id="mta" count="1">t</Name_array></source><targets/></morph></controller></library_controllers>`)), /不支持的 morph method/);
  assertThrows('morph target vertex count mismatch', () => loader.parse(daeRoot(`${geometryBlock({ id: 'g' })}
    <library_controllers><controller id="m"><morph source="#g" method="RELATIVE">
      <source id="mt"><Name_array id="mta" count="1">tv</Name_array><technique_common><accessor source="#mta" count="1" stride="1"><param name="MORPH_TARGET" type="Name"/></accessor></technique_common></source>
      <source id="mw"><float_array id="mwa" count="1">1</float_array><technique_common><accessor source="#mwa" count="1" stride="1"><param name="MORPH_WEIGHT" type="float"/></accessor></technique_common></source>
      <source id="tv"><float_array id="tva" count="6">0 0 1 0 0 1</float_array><technique_common><accessor source="#tva" count="2" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
      <targets><input semantic="MORPH_TARGET" source="#mt"/><input semantic="MORPH_WEIGHT" source="#mw"/></targets>
    </morph></controller></library_controllers>${sceneBlock(`<node><instance_controller url="#m"/></node>`)}`)), /少于基础几何顶点数|顶点数/);

  // Animation errors
  const animShell = (times, outCount, outValues) => daeRoot(`
    <library_animations><animation id="a" name="A">
      <source id="t"><float_array id="ta" count="${times.split(/\s+/).length}">${times}</float_array>
        <technique_common><accessor source="#ta" count="${times.split(/\s+/).length}" stride="1"><param name="TIME" type="float"/></accessor></technique_common></source>
      <source id="o"><float_array id="oa" count="${outCount}">${outValues}</float_array>
        <technique_common><accessor source="#oa" count="${outCount / 3}" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
      <sampler id="s"><input semantic="INPUT" source="#t"/><input semantic="OUTPUT" source="#o"/></sampler>
      <channel source="#s" target="n/translate"/>
    </animation></library_animations>
    ${sceneBlock(`<node id="n"><translate>0 0 0</translate></node>`)}`);
  assertThrows('animation unsorted input times', () => loader.parse(animShell('0 2 1', 9, '0 0 0 1 0 0 2 0 0')), /非递减/);
  assertThrows('animation output shorter than input', () => loader.parse(animShell('0 1 2', 3, '0 0 0')), /少于 INPUT/);

  // Convex hull errors
  assertThrows('convex hull missing target', () => loader.parse(daeRoot(`<library_geometries><geometry id="h"><convex_mesh convex_hull_of="#nope"/></geometry></library_geometries>`)), /不存在/);
  assertThrows('convex hull cycle', () => loader.parse(daeRoot(`<library_geometries>
    <geometry id="a"><convex_mesh convex_hull_of="#b"/></geometry>
    <geometry id="b"><convex_mesh convex_hull_of="#a"/></geometry>
  </library_geometries>`)), /循环/);
  assertThrows('convex hull empty point set', () => loader.parse(daeRoot(`<library_geometries>
    <geometry id="empty"><mesh>
      <source id="p"><float_array id="pa" count="0"></float_array>
        <technique_common><accessor source="#pa" count="0" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
      <vertices id="v"><input semantic="POSITION" source="#p"/></vertices>
      <triangles count="0"><input semantic="VERTEX" source="#v" offset="0"/><p></p></triangles>
    </mesh></geometry>
    <geometry id="h"><convex_mesh convex_hull_of="#empty"/></geometry>
  </library_geometries>`)), /点集为空/);

  // Camera / light missing references
  assertThrows('missing camera reference', () => loader.parse(daeRoot(sceneBlock(`<node><instance_camera url="#nope"/></node>`))), /camera #nope 不存在/);
  assertThrows('missing light reference', () => loader.parse(daeRoot(sceneBlock(`<node><instance_light url="#nope"/></node>`))), /light #nope 不存在/);
}


// ---------------------------------------------------------------------------
// 16. load() external texture prefetch: relative URL/baseUrl resolution,
//     resources/resolveResource/resourceLoader/fetch, data URI, missing/error,
//     abort propagation and metadata summaries.
// ---------------------------------------------------------------------------
{
  const textureDae = (images, materialMaps = '') => daeRoot(`
    <library_images>${images}</library_images>
    <library_effects>
      <effect id="effTex"><profile_COMMON><technique sid="common"><phong>
        <ambient><color>0.1 0.1 0.1 1</color></ambient>
        ${materialMaps || `
        <diffuse><texture texture="imgDiff" texcoord="UV"/></diffuse>
        <specular><texture texture="imgSpec" texcoord="UV"/></specular>
        <bump><texture texture="imgNorm" texcoord="UV"/></bump>
        <emission><texture texture="imgData" texcoord="UV"/></emission>
        `}
      </phong></technique></profile_COMMON></effect>
    </library_effects>
    <library_materials><material id="matTex" name="MatTex"><instance_effect url="#effTex"/></material></library_materials>
    ${geometryBlock({ id: 'texGeo' })}
    ${sceneBlock(`<node id="texNode"><instance_geometry url="#texGeo"><bind_material><technique_common><instance_material symbol="sym" target="#matTex"/></technique_common></bind_material></instance_geometry></node>`)}`);
  const IMAGES = `
    <image id="imgDiff"><init_from>textures/albedo.png</init_from></image>
    <image id="imgSpec"><init_from>textures/albedo.png</init_from></image>
    <image id="imgNorm"><init_from>../shared/normal.png</init_from></image>
    <image id="imgData"><init_from>data:image/png;base64,iVBORw0KGgo=</init_from></image>`;
  const TEXT = textureDae(IMAGES);
  const ALBEDO = new Uint8Array([1, 2, 3, 4]);
  const NORMAL = new Uint8Array([9, 8, 7, 6, 5]);
  const DATA_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  // 16a. fetch relative to main document URL, dedupe repeated files, preserve file, fill externalContent/resolvedUri.
  {
    const calls = [];
    const fetched = new Map([
      ['https://example.test/models/scene.dae', TEXT],
      ['https://example.test/models/textures/albedo.png', ALBEDO],
      ['https://example.test/shared/normal.png', NORMAL]
    ]);
    const model = await new DAELoader().load('https://example.test/models/scene.dae', {
      fetch: async (url, init) => {
        calls.push(url);
        if (fetched.has(url)) return new Response(fetched.get(url), { status: 200 });
        return new Response('', { status: 404, statusText: 'Not Found' });
      }
    });
    assert.deepEqual(calls, [
      'https://example.test/models/scene.dae',
      'https://example.test/models/textures/albedo.png',
      'https://example.test/shared/normal.png'
    ]);
    const mat = model.materials.MatTex;
    assert.equal(mat.diffuseMap.file, 'textures/albedo.png');
    assert.equal(mat.specularMap.file, 'textures/albedo.png');
    assert.equal(mat.bumpMap.file, '../shared/normal.png');
    assert.equal(mat.emissiveMap.file, 'data:image/png;base64,iVBORw0KGgo=');
    // Repeated file shares one fetch and the same bytes object; file stays source-relative.
    assert.equal(mat.diffuseMap.externalContent, mat.specularMap.externalContent);
    closeArray(Array.from(mat.diffuseMap.externalContent), Array.from(ALBEDO), 1e-9, 'albedo bytes');
    assert.equal(mat.diffuseMap.resolvedUri, 'https://example.test/models/textures/albedo.png');
    assert.equal(mat.specularMap.resolvedUri, 'https://example.test/models/textures/albedo.png');
    assert.equal(mat.bumpMap.resolvedUri, 'https://example.test/shared/normal.png');
    closeArray(Array.from(mat.bumpMap.externalContent), Array.from(NORMAL), 1e-9, 'normal bytes');
    assert.equal(mat.diffuseMap.contentSource, 'external');
    // data URI texture stays embedded, never external.
    assert.equal(mat.emissiveMap.externalContent, undefined);
    assert.ok(mat.emissiveMap.embeddedContent instanceof Uint8Array);
    closeArray(Array.from(mat.emissiveMap.embeddedContent), Array.from(DATA_BYTES), 1e-9, 'data URI bytes');
    assert.equal(mat.emissiveMap.contentSource, 'embedded');
    assert.equal(model.metadata.textureBaseUrl, 'https://example.test/models/scene.dae');
    assert.equal(model.metadata.textureCount, 4);
    assert.equal(model.metadata.textureAssetCount, 3);
    assert.equal(model.metadata.loadedTextureCount, 3);
    assert.equal(model.metadata.unloadedTextureCount, 0);
    assert.deepEqual(model.metadata.textures.map(t => [t.file, t.status, t.source ?? null, t.byteLength ?? null]), [
      ['textures/albedo.png', 'loaded', 'external', 4],
      ['../shared/normal.png', 'loaded', 'external', 5],
      ['data:image/png;base64,iVBORw0KGgo=', 'loaded', 'embedded', 8]
    ]);
    assert.ok(model.metadata.textures[0].usages.includes('MatTex.diffuseMap'));
    assert.ok(model.metadata.textures[0].usages.includes('MatTex.specularMap'));
    assert.ok(model.metadata.texturePolicy.includes('externalContent'));
  }

  // 16b. options.baseUrl + relative main URL: textures resolve relative to the resolved main document.
  {
    const calls = [];
    const model = await new DAELoader().load('scenes/hero.dae', {
      baseUrl: 'https://cdn.test/assets/',
      fetch: async (url) => {
        calls.push(url);
        if (url === 'https://cdn.test/assets/scenes/hero.dae') return new Response(TEXT, { status: 200 });
        if (url === 'https://cdn.test/assets/scenes/textures/albedo.png') return new Response(ALBEDO, { status: 200 });
        if (url === 'https://cdn.test/assets/shared/normal.png') return new Response(NORMAL, { status: 200 });
        return new Response('', { status: 404, statusText: 'Not Found' });
      }
    });
    assert.deepEqual(calls, [
      'https://cdn.test/assets/scenes/hero.dae',
      'https://cdn.test/assets/scenes/textures/albedo.png',
      'https://cdn.test/assets/shared/normal.png'
    ]);
    const mat = model.materials.MatTex;
    assert.equal(mat.diffuseMap.resolvedUri, 'https://cdn.test/assets/scenes/textures/albedo.png');
    assert.equal(mat.bumpMap.resolvedUri, 'https://cdn.test/assets/shared/normal.png');
    assert.equal(model.metadata.baseUrl, 'https://cdn.test/assets/');
    assert.equal(model.metadata.textureBaseUrl, 'https://cdn.test/assets/scenes/hero.dae');
    close(mat.diffuseMap.externalContent.byteLength, 4, 1e-9, 'baseUrl texture byteLength');
  }

  // 16c. resources memory map: resolves relative and resolved keys; fetch is never called for textures.
  {
    let fetchCalls = 0;
    const model = await new DAELoader().load('mem/scene.dae', {
      resources: {
        'mem/scene.dae': TEXT,
        'mem/textures/albedo.png': ALBEDO,
        'shared/normal.png': NORMAL
      },
      fetch: async () => {
        fetchCalls++;
        return new Response('', { status: 500 });
      }
    });
    assert.equal(fetchCalls, 0);
    assert.equal(model.materials.MatTex.diffuseMap.resolvedUri, 'mem/textures/albedo.png');
    closeArray(Array.from(model.materials.MatTex.diffuseMap.externalContent), Array.from(ALBEDO), 1e-9, 'memory texture bytes');
    assert.equal(model.materials.MatTex.bumpMap.resolvedUri, 'shared/normal.png');
    closeArray(Array.from(model.materials.MatTex.bumpMap.externalContent), Array.from(NORMAL), 1e-9, 'memory normal bytes');
  }

  // 16d. resolveResource & resourceLoader providers with baseUrl/format/binary context.
  {
    const resolveCalls = [];
    const model = await new DAELoader().load('https://example.test/models/scene.dae', {
      resolveResource: (uri, ctx) => {
        resolveCalls.push({ uri, baseUrl: ctx.baseUrl, format: ctx.format, binary: ctx.binary });
        if (uri === 'https://example.test/models/scene.dae') return TEXT;
        if (uri === 'textures/albedo.png' || uri === 'https://example.test/models/textures/albedo.png') return ALBEDO;
        if (uri === '../shared/normal.png' || uri === 'https://example.test/shared/normal.png') return NORMAL;
        return undefined;
      },
      fetch: async () => { throw new Error('fetch must not be called when resolveResource resolves'); }
    });
    assert.ok(resolveCalls.some(call => call.uri === 'https://example.test/models/scene.dae' && call.binary === false));
    assert.ok(resolveCalls.some(call => call.uri === 'textures/albedo.png' && call.binary === true && call.format === 'dae' && call.baseUrl === 'https://example.test/models/scene.dae'));
    closeArray(Array.from(model.materials.MatTex.diffuseMap.externalContent), Array.from(ALBEDO), 1e-9, 'resolveResource bytes');
    assert.equal(model.materials.MatTex.bumpMap.resolvedUri, 'https://example.test/shared/normal.png');
  }
  {
    const loaderCalls = [];
    let fetchCalls = 0;
    const model = await new DAELoader().load('loader/scene.dae', {
      resourceLoader: async (uri, ctx) => {
        loaderCalls.push({ uri, baseUrl: ctx.baseUrl, binary: ctx.binary });
        if (uri === 'loader/scene.dae') return TEXT;
        if (uri.endsWith('textures/albedo.png')) return ALBEDO;
        if (uri.endsWith('shared/normal.png')) return NORMAL;
        return undefined;
      },
      fetch: async () => { fetchCalls++; return new Response('', { status: 500 }); }
    });
    assert.equal(fetchCalls, 0);
    assert.ok(loaderCalls.some(c => c.uri === 'textures/albedo.png' && c.binary === true && c.baseUrl === 'loader/scene.dae'));
    closeArray(Array.from(model.materials.MatTex.bumpMap.externalContent), Array.from(NORMAL), 1e-9, 'resourceLoader bytes');
    assert.equal(model.materials.MatTex.diffuseMap.resolvedUri, 'loader/textures/albedo.png');
  }

  // 16e. Missing (404) and failed (500) textures keep file, add warning+limitation, do not reject load.
  {
    const partialImages = `
      <image id="imgDiff"><init_from>textures/missing.png</init_from></image>
      <image id="imgSpec"><init_from>textures/broken.png</init_from></image>
      <image id="imgNorm"><init_from>textures/ok.png</init_from></image>
      <image id="imgData"><init_from>data:image/png;base64,iVBORw0KGgo=</init_from></image>`;
    const partialText = textureDae(partialImages);
    const model = await new DAELoader().load('https://example.test/models/scene.dae', {
      fetch: async (url) => {
        if (url === 'https://example.test/models/scene.dae') return new Response(partialText, { status: 200 });
        if (url === 'https://example.test/models/textures/ok.png') return new Response(ALBEDO, { status: 200 });
        if (url === 'https://example.test/models/textures/broken.png') {
          return new Response('boom', { status: 500, statusText: 'Internal Server Error' });
        }
        return new Response('', { status: 404, statusText: 'Not Found' });
      }
    });
    const mat = model.materials.MatTex;
    assert.equal(mat.diffuseMap.file, 'textures/missing.png');
    assert.equal(mat.diffuseMap.externalContent, undefined);
    assert.equal(mat.diffuseMap.resolvedUri, undefined);
    assert.equal(mat.specularMap.file, 'textures/broken.png');
    assert.equal(mat.specularMap.externalContent, undefined);
    closeArray(Array.from(mat.bumpMap.externalContent), Array.from(ALBEDO), 1e-9, 'ok texture still loaded');
    assert.ok(model.metadata.warnings.some(w => w.includes('textures/missing.png') && w.includes('未找到')));
    assert.ok(model.metadata.limitations.some(l => l.includes('textures/missing.png') && l.includes('未找到')));
    assert.ok(model.metadata.warnings.some(w => w.includes('textures/broken.png') && w.includes('加载失败')));
    assert.ok(model.metadata.limitations.some(l => l.includes('textures/broken.png') && l.includes('加载失败')));
    assert.equal(model.metadata.loadedTextureCount, 2); // ok.png + embedded data URI
    assert.equal(model.metadata.unloadedTextureCount, 2);
    const byFile = Object.fromEntries(model.metadata.textures.map(t => [t.file, t]));
    assert.equal(byFile['textures/missing.png'].status, 'missing');
    assert.equal(byFile['textures/missing.png'].resolvedUri, 'https://example.test/models/textures/missing.png');
    assert.equal(byFile['textures/broken.png'].status, 'error');
    assert.ok(byFile['textures/broken.png'].error.includes('500'));
    // Warnings/limitations remain unique (deduped per file).
    assert.equal(new Set(model.metadata.warnings).size, model.metadata.warnings.length);
    assert.equal(new Set(model.metadata.limitations).size, model.metadata.limitations.length);
  }

  // 16f. AbortSignal during texture prefetch propagates the abort reason; never swallowed as warning.
  {
    const controller = new AbortController();
    const reason = new Error('texture prefetch aborted');
    await assert.rejects(
      () => new DAELoader().load('https://example.test/models/scene.dae', {
        signal: controller.signal,
        fetch: async (url, init) => {
          if (url.endsWith('scene.dae')) return new Response(TEXT, { status: 200 });
          return await new Promise((_resolve, reject) => {
            const abort = () => reject(init?.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
            if (init?.signal?.aborted) abort();
            else init?.signal?.addEventListener('abort', abort, { once: true });
            setTimeout(() => controller.abort(reason), 0);
          });
        }
      }),
      error => error === reason || (error instanceof Error && error.message === reason.message)
    );
  }
  {
    // Abort between main document resolution and texture prefetch -> reason propagates.
    const controller = new AbortController();
    const reason = new Error('aborted after main');
    await assert.rejects(
      () => new DAELoader().load('https://example.test/models/scene.dae', {
        signal: controller.signal,
        fetch: async () => {
          controller.abort(reason);
          return new Response(TEXT, { status: 200 });
        }
      }),
      error => error === reason || (error instanceof Error && error.message === reason.message)
    );
  }
  {
    // Abort without explicit reason -> AbortError is not swallowed.
    const controller = new AbortController();
    await assert.rejects(
      () => new DAELoader().load('https://example.test/models/scene.dae', {
        signal: controller.signal,
        fetch: async (url, init) => {
          if (url.endsWith('scene.dae')) return new Response(TEXT, { status: 200 });
          controller.abort();
          throw new DOMException('Aborted', 'AbortError');
        }
      }),
      error => error instanceof Error && error.name === 'AbortError'
    );
  }
}

// ---------------------------------------------------------------------------
// 17. COLLADA spline / NURBS / Bezier / B-spline geometry (fixture)
// ---------------------------------------------------------------------------
{
  const model = new DAELoader().parse(NURBS_FIXTURE);
  assert.equal(model.metadata.limitations.length, 0, 'spline fixture has no limitations');
  assert.equal(model.metadata.warnings.length, 0, 'spline fixture has no warnings');
  assert.deepEqual(model.meshes.map(mesh => mesh.name), ['RationalArc', 'ClosedBSpline', 'NurbsPatch', 'TrimmedPatch']);
  assert.equal(model.metadata.splines.length, 4);

  // 17a. Rational quadratic NURBS quarter circle: exact midpoint via weights/knots.
  const arc = model.meshes[0];
  assert.equal(arc.type, 'nurbsCurve');
  assert.equal(arc.lines.length, 1);
  assert.equal(arc.lines[0].length, 9);
  assert.equal(arc.vertices.length / 4, 9);
  closeArray(Array.from(arc.vertices.slice(4 * 4, 4 * 4 + 4)), [Math.SQRT1_2, Math.SQRT1_2, 0, 1], 1e-5, 'rational arc midpoint');
  assert.equal(arc.textureCoordinates.length, 18);
  closeArray(Array.from(arc.textureCoordinates.slice(4 * 2, 4 * 2 + 2)), [0.5, 0], 1e-6, 'arc uv param');
  close(Math.hypot(arc.normals[0], arc.normals[1], arc.normals[2]), 1, 1e-6, 'arc unit normal');
  const arcDesc = arc.splines[0];
  assert.equal(arcDesc.kind, 'curve');
  assert.equal(arcDesc.representation, 'nurbs');
  assert.equal(arcDesc.degree, 2);
  assert.equal(arcDesc.rational, true);
  close(arcDesc.weights[1], Math.SQRT1_2, 1e-9);
  assert.deepEqual(arcDesc.knots, [0, 0, 0, 1, 1, 1]);
  assert.equal(arc.daeSpline, arcDesc);
  assert.equal(arc.daeSplineSampling.segments, 8);
  assert.equal(model.metadata.splines[0].geometryId, 'arc-curve');
  assert.equal(model.metadata.splines[0].rational, true);

  // 17b. Closed/periodic quadratic B-spline wraps and is translated by its node.
  const closed = model.meshes[1];
  assert.equal(closed.type, 'nurbsCurve');
  assert.equal(closed.vertices.length / 4, 17);
  const firstClosed = Array.from(closed.vertices.slice(0, 3));
  const lastOffset = 16 * 4;
  const lastClosed = Array.from(closed.vertices.slice(lastOffset, lastOffset + 3));
  closeArray(lastClosed, firstClosed, 1e-5, 'closed periodic B-spline seam');
  close(firstClosed[2], 1, 1e-6, 'closed B-spline node translation z');
  assert.equal(closed.daeSpline.periodic, true);
  assert.equal(closed.daeSpline.closed, true);
  assert.equal(closed.daeSpline.kind, 'curve');

  // 17c. 3x3 quadratic clamped NURBS patch: exact center, UV control net, normals, material.
  const patch = model.meshes[2];
  assert.equal(patch.type, 'nurbsSurface');
  assert.equal(patch.vertices.length / 4, 81);
  assert.equal(patch.faces.length, 128);
  const centerVertex = 4 * 9 + 4;
  closeArray(Array.from(patch.vertices.slice(centerVertex * 4, centerVertex * 4 + 4)), [1, 1, 0.5, 1], 1e-5, 'NURBS patch center');
  closeArray(Array.from(patch.textureCoordinates.slice(centerVertex * 2, centerVertex * 2 + 2)), [0.5, 0.5], 1e-6, 'NURBS patch center uv');
  closeArray(Array.from(patch.normals.slice(centerVertex * 3, centerVertex * 3 + 3)), [0, 0, 1], 1e-5, 'NURBS patch center normal');
  closeArray(Array.from(patch.vertices.slice(0, 4)), [0, 0, 0, 1], 1e-6, 'NURBS patch corner 0');
  closeArray(Array.from(patch.vertices.slice(80 * 4, 80 * 4 + 4)), [2, 2, 0, 1], 1e-5, 'NURBS patch corner 80');
  assert.ok(patch.faces.every(face => face.material === 'PatchMat'));
  assert.equal(model.materials.PatchMat.name, 'PatchMat');
  const patchDesc = patch.splines[0];
  assert.equal(patchDesc.kind, 'surface');
  assert.equal(patchDesc.degreeU, 2);
  assert.equal(patchDesc.degreeV, 2);
  assert.equal(patchDesc.uCount, 3);
  assert.equal(patchDesc.vCount, 3);
  assert.equal(patchDesc.textureControlPoints.length, 9);
  assert.equal(patch.daeSplineSampling.gridU, 8);
  assert.equal(patch.daeSplineSampling.gridV, 8);

  // 17d. Trimmed bilinear Bezier patch: trim loop triangulated in UV space, 1 triangle.
  const trimmed = model.meshes[3];
  assert.equal(trimmed.type, 'nurbsSurface');
  assert.equal(trimmed.faces.length, 1);
  assert.equal(trimmed.vertices.length / 4, 3);
  assert.equal(trimmed.daeSplineSampling.trimApplied, true);
  assert.equal(trimmed.daeSplineSampling.trimTriangleCount, 1);
  assert.equal(trimmed.daeSpline.trimLoops.length, 1);
  const tri = Array.from(trimmed.faces[0].vertexIndices).map(i => vertexAt(trimmed, i));
  const triKeys = tri.map(p => p.map(v => Math.round(v * 1e6) / 1e6).join(',')).sort();
  assert.deepEqual(triKeys, ['0,0,0', '0,1,0', '1,0,0']);
  const [ta, tb, tc] = tri;
  const area = Math.hypot(
    (tb[1] - ta[1]) * (tc[2] - ta[2]) - (tb[2] - ta[2]) * (tc[1] - ta[1]),
    (tb[2] - ta[2]) * (tc[0] - ta[0]) - (tb[0] - ta[0]) * (tc[2] - ta[2]),
    (tb[0] - ta[0]) * (tc[1] - ta[1]) - (tb[1] - ta[1]) * (tc[0] - ta[0])
  ) / 2;
  close(area, 0.5, 1e-6, 'trimmed patch triangle area');
  closeArray(Array.from(trimmed.normals.slice(0, 3)), [0, 0, 1], 1e-6, 'trimmed patch normal');

  // 17e. convex_hull_of on a spline uses control points (degenerate coplanar hull here).
  assert.equal(model.metadata.convexHulls.length, 1);
  const hull = model.metadata.convexHulls[0];
  assert.equal(hull.geometryId, 'arc-hull');
  assert.equal(hull.hullOf, 'arc-curve');
  assert.equal(hull.pointCount, 3);
  assert.equal(hull.degenerate, 'coplanar');
  close(hull.volume, 0, 1e-6, 'coplanar control-hull volume');
}

// ---------------------------------------------------------------------------
// 17f. Inline spline coverage: knots+multiplicities and COLLADA 1.4.1
//      control_vertices INTERPOLATION/IN_TANGENT/OUT_TANGENT piecewise curves
// ---------------------------------------------------------------------------
{
  const text = daeRoot(`<library_geometries>
    <geometry id="mult" name="MultiplicityCurve">
      <spline degree="2" segments="8">
        <source id="mp">
          <float_array id="mpa" count="12">0 0 0 1 0 0 2 0 0 3 0 0</float_array>
          <technique_common>
            <accessor source="#mpa" count="4" stride="3">
              <param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/>
            </accessor>
          </technique_common>
        </source>
        <knots>0 1 2</knots>
        <multiplicities>3 1 3</multiplicities>
        <control_vertices><input semantic="POSITION" source="#mp"/></control_vertices>
      </spline>
    </geometry>
    <geometry id="piece" name="PiecewiseCurve">
      <spline segments="6">
        <source id="pp">
          <float_array id="ppa" count="12">0 0 0 1 0 0 1 1 0 2 1 0</float_array>
          <technique_common>
            <accessor source="#ppa" count="4" stride="3">
              <param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/>
            </accessor>
          </technique_common>
        </source>
        <source id="pout">
          <float_array id="pouta" count="12">0.5 0 0 1.5 0 0 1.5 1 0 2.5 1 0</float_array>
          <technique_common>
            <accessor source="#pouta" count="4" stride="3">
              <param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/>
            </accessor>
          </technique_common>
        </source>
        <source id="pin">
          <float_array id="pina" count="12">0 0 0 0.5 0 0 1.5 1 0 2.5 1 0</float_array>
          <technique_common>
            <accessor source="#pina" count="4" stride="3">
              <param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/>
            </accessor>
          </technique_common>
        </source>
        <source id="pinterp">
          <Name_array id="pinterpa" count="3">BEZIER LINEAR LINEAR</Name_array>
          <technique_common>
            <accessor source="#pinterpa" count="3" stride="1"><param name="INTERPOLATION" type="Name"/></accessor>
          </technique_common>
        </source>
        <control_vertices>
          <input semantic="POSITION" source="#pp"/>
          <input semantic="IN_TANGENT" source="#pin"/>
          <input semantic="OUT_TANGENT" source="#pout"/>
          <input semantic="INTERPOLATION" source="#pinterp"/>
        </control_vertices>
      </spline>
    </geometry>
  </library_geometries>
  ${sceneBlock(`<node><instance_geometry url="#mult"/></node><node><instance_geometry url="#piece"/></node>`)}`);
  const model = new DAELoader().parse(text);
  assert.equal(model.metadata.limitations.length, 0);
  const mult = model.meshes[0];
  assert.equal(mult.type, 'nurbsCurve');
  // Expanded knots [0,0,0,1,2,2,2] clamp start/end to first/last control points.
  assert.deepEqual(mult.daeSpline.knots, [0, 0, 0, 1, 2, 2, 2]);
  assert.deepEqual(mult.daeSpline.multiplicities, [3, 1, 3]);
  assert.deepEqual(model.metadata.splines[0].multiplicities, [3, 1, 3]);
  closeArray(Array.from(mult.vertices.slice(0, 3)), [0, 0, 0], 1e-6, 'multiplicity curve start');
  closeArray(Array.from(mult.vertices.slice(8 * 4, 8 * 4 + 3)), [3, 0, 0], 1e-6, 'multiplicity curve end');

  const piece = model.meshes[1];
  assert.equal(piece.daeSpline.representation, 'bezier_piecewise');
  assert.deepEqual(piece.daeSpline.segmentInterpolations, ['BEZIER', 'LINEAR', 'LINEAR']);
  assert.equal(piece.daeSpline.tangentData.inTangents.length, 4);
  assert.equal(piece.daeSpline.tangentData.outTangents.length, 4);
  assert.equal(piece.vertices.length / 4, 7);
  // segment 0 (BEZIER, s=0.5): symmetric cubic between (0,0) and (1,0) -> (0.5,0,0)
  closeArray(Array.from(piece.vertices.slice(1 * 4, 1 * 4 + 3)), [0.5, 0, 0], 1e-5, 'piecewise bezier midpoint');
  // segment 1 (LINEAR, s=1.5): between (1,0) and (1,1) -> (1,0.5,0)
  closeArray(Array.from(piece.vertices.slice(3 * 4, 3 * 4 + 3)), [1, 0.5, 0], 1e-5, 'piecewise linear midpoint');
  // segment 2 (LINEAR, s=2.5): between (1,1) and (2,1) -> (1.5,1,0)
  closeArray(Array.from(piece.vertices.slice(5 * 4, 5 * 4 + 3)), [1.5, 1, 0], 1e-5, 'piecewise last linear midpoint');
}

// ---------------------------------------------------------------------------
// 18. Programmable effects: profile_GLSL / profile_CG / profile_HLSL / profile_GLES
// ---------------------------------------------------------------------------
{
  const model = new DAELoader().parse(PROGRAMMABLE_FIXTURE);
  assert.equal(model.metadata.limitations.length, 0, 'programmable effects add no limitation');
  assert.equal(model.metadata.warnings.length, 0, 'programmable effects add no warning');
  const effectSummary = Object.fromEntries(model.metadata.effects.map(e => [e.id, e]));
  assert.equal(effectSummary['eff-glsl'].profile, 'GLSL');
  assert.equal(effectSummary['eff-cg'].profile, 'CG');
  assert.equal(effectSummary['eff-hlsl'].profile, 'HLSL');
  assert.equal(effectSummary['eff-gles'].profile, 'GLES');
  assert.ok(Object.values(effectSummary).every(e => e.programmable === true));
  assert.equal(effectSummary['eff-glsl'].shaderCount, 2);
  assert.equal(effectSummary['eff-glsl'].textureUnitCount, 2);

  // 18a. profile_GLSL: explicit + inferred properties, sampler2D→surface→image, texture units, setparam overrides.
  const glsl = model.materials.GLSLMat;
  assert.equal(glsl.daeProfile, 'GLSL');
  closeArray([glsl.diffuse.x, glsl.diffuse.y, glsl.diffuse.z], [0.9, 0.1, 0.1], 1e-6, 'GLSL diffuse after setparam');
  closeArray([glsl.ambient.x, glsl.ambient.y, glsl.ambient.z], [0.1, 0.1, 0.1], 1e-6, 'GLSL ambient');
  closeArray([glsl.specular.x, glsl.specular.y, glsl.specular.z], [1, 1, 1], 1e-6, 'GLSL specular');
  close(glsl.specularExponent, 64, 1e-6, 'GLSL shininess after setparam');
  assert.equal(glsl.diffuseMap.file, 'textures/base.png');
  assert.equal(glsl.diffuseMap.textureUnit, 0);
  assert.equal(glsl.bumpMap.file, 'textures/height.png');
  assert.equal(glsl.bumpMap.uvSet, 'UV1');
  assert.equal(glsl.bumpMap.textureUnit, 1);
  assert.equal(glsl.textures.length, 2);
  assert.equal(glsl.opacity, undefined);
  const glslMeta = glsl.daeProfileMetadata;
  assert.equal(glslMeta.profile, 'GLSL');
  assert.equal(glslMeta.platform, 'PC');
  assert.equal(glslMeta.shaderCompilation, 'not-performed');
  assert.equal(glslMeta.shaderCount, 2);
  assert.equal(glslMeta.parameters.baseSurface.image, 'imgBase');
  assert.equal(glslMeta.parameters.baseMap_E0_P0_Sampler.type, 'sampler2D');
  assert.equal(glslMeta.parameters.baseMap_E0_P0_Sampler.file, 'textures/base.png');
  assert.equal(glslMeta.parameters.baseMap_E0_P0_Sampler.wrap_s, 'REPEAT');
  assert.equal(glslMeta.parameters.bumpSampler.wrap_s, 'CLAMP');
  assert.equal(glslMeta.inferredProperties.baseMap_E0_P0_Sampler, 'diffuse');
  assert.equal(glslMeta.techniques.length, 1);
  assert.equal(glslMeta.techniques[0].sid, 'common');
  assert.equal(glslMeta.techniques[0].passes.length, 1);
  const glslShaders = glslMeta.techniques[0].passes[0].shaders;
  assert.equal(glslShaders.length, 2);
  assert.deepEqual(glslShaders.map(shader => shader.stage), ['VERTEX', 'FRAGMENT']);
  assert.ok(glslShaders[0].inline.includes('gl_Position'));
  assert.ok(glslShaders[1].inline.includes('baseMap_E0_P0_Sampler'));
  assert.ok(glslShaders.every(shader => shader.inlineLength > 20));
  const renderStates = glslMeta.techniques[0].passes[0].renderStates;
  assert.ok(renderStates.some(state => state.name === 'blend_enable' && state.text === 'true'));
  assert.ok(renderStates.some(state => state.name === 'depth_test' && state.text === 'LEQUAL'));
  assert.equal(glslMeta.textureUnits.length, 2);
  const bumpUnit = glslMeta.textureUnits.find(unit => unit.unit === 1);
  assert.equal(bumpUnit.sampler, 'bumpSampler');
  assert.equal(bumpUnit.file, 'textures/height.png');
  assert.equal(bumpUnit.texcoord, 'UV1');
  const baseUnit = glslMeta.textureUnits.find(unit => unit.sampler === 'baseMap_E0_P0_Sampler');
  assert.equal(baseUnit.file, 'textures/base.png');
  assert.equal(baseUnit.implicit, true);
  assert.deepEqual(glslMeta.setparams.fSpecularPower_E0_P0, { kind: 'scalar', value: 64 });
  assert.equal(glslMeta.setparams.fvDiffuse_E0_P0.kind, 'color');
  assert.deepEqual(glslMeta.setparams.fvDiffuse_E0_P0.value, [0.9, 0.1, 0.1, 1]);
  assert.equal(glslMeta.techniqueHints[0].profile, 'GLSL');
  assert.equal(glslMeta.techniqueHints[0].ref, 'common');

  // 18b. profile_CG: program><shader wrapper, imports + inline retained, diffuse setparam override.
  const cg = model.materials.CGMat;
  assert.equal(cg.daeProfile, 'CG');
  closeArray([cg.diffuse.x, cg.diffuse.y, cg.diffuse.z], [0.25, 0.75, 0.25], 1e-6, 'CG diffuse after setparam');
  closeArray([cg.specular.x, cg.specular.y, cg.specular.z], [0.5, 0.5, 0.5], 1e-6, 'CG specular');
  close(cg.specularExponent, 12, 1e-6, 'CG shininess');
  const cgMeta = cg.daeProfileMetadata;
  assert.equal(cgMeta.profile, 'CG');
  assert.equal(cgMeta.platform, 'PC');
  assert.equal(cgMeta.techniques[0].sid, 'cgTech');
  assert.equal(cgMeta.techniques[0].passes[0].shaders.length, 1);
  assert.deepEqual(cgMeta.techniques[0].passes[0].shaders[0].imports, ['cgVertexProgram']);
  assert.equal(cgMeta.techniques[0].passes[0].shaders[0].stage, 'VERTEX');
  assert.equal(cgMeta.techniques[0].passes[0].shaders[0].entry, 'main');
  assert.ok(cgMeta.techniques[0].passes[0].shaders[0].inline.includes('POSITION'));
  assert.equal(cgMeta.inferredProperties.cgDiffuse, undefined, 'explicit diffuse blocks duplicate inference');

  // 18c. profile_HLSL: sampler texture inference, explicit texture unit, emission, shininess param.
  const hlsl = model.materials.HLSLMat;
  assert.equal(hlsl.daeProfile, 'HLSL');
  assert.equal(hlsl.diffuseMap.file, 'textures/base.png');
  close(hlsl.specularExponent, 8, 1e-6, 'HLSL shininess param');
  closeArray([hlsl.emissive.x, hlsl.emissive.y, hlsl.emissive.z], [0.05, 0.06, 0.07], 1e-6, 'HLSL emission');
  const hlslMeta = hlsl.daeProfileMetadata;
  assert.equal(hlslMeta.profile, 'HLSL');
  assert.equal(hlslMeta.platform, 'DX9');
  assert.equal(hlslMeta.textureUnits.length, 1);
  assert.equal(hlslMeta.textureUnits[0].unit, 0);
  assert.equal(hlslMeta.textureUnits[0].sampler, 'diffuseSampler');
  assert.equal(hlslMeta.textureUnits[0].file, 'textures/base.png');
  assert.equal(hlslMeta.textureUnits[0].texcoord, 'UV0');
  assert.equal(hlslMeta.techniques[0].passes[0].shaders[0].stage, 'PIXEL');
  assert.ok(hlslMeta.techniques[0].passes[0].shaders[0].inline.includes('TEXCOORD0'));
  assert.equal(
    hlslMeta.inferredProperties.diffuseSampler ?? hlslMeta.inferredProperties.diffuseSurface,
    'diffuse'
  );

  // 18d. profile_GLES: transparency computed through the shared transparency path.
  const gles = model.materials.GLESMat;
  assert.equal(gles.daeProfile, 'GLES');
  closeArray([gles.diffuse.x, gles.diffuse.y, gles.diffuse.z], [0.3, 0.3, 0.3], 1e-6, 'GLES diffuse');
  close(gles.opacity, 0.75, 1e-6, 'GLES RGB_ZERO opacity');
  close(gles.transparencyFactor, 0.5, 1e-6, 'GLES transparency factor');
  assert.equal(gles.transparentOpaqueMode, 'RGB_ZERO');
  assert.equal(gles.opacitySource, 'computed');
  assert.equal(gles.daeProfileMetadata.profile, 'GLES');
  assert.equal(gles.daeProfileMetadata.platform, 'GLES-1.0');
  assert.equal(gles.daeProfileMetadata.shaderCount, 0);
  assert.equal(gles.daeProfileMetadata.techniques[0].sid, 'glesTech');

  // 18e. Every clone of the triangle carries the bound material name.
  assert.deepEqual(model.meshes.map(mesh => mesh.faces[0].material), ['GLSLMat', 'CGMat', 'HLSLMat', 'GLESMat']);

  // 18f. load() prefetches external textures referenced by programmable profile maps.
  const loaded = await new DAELoader().load('fx/programmable.dae', {
    resolveResource: uri => {
      if (uri === 'fx/programmable.dae') return PROGRAMMABLE_FIXTURE;
      if (uri.endsWith('textures/base.png')) return new Uint8Array([1, 2, 3]);
      if (uri.endsWith('textures/height.png')) return new Uint8Array([4, 5]);
      return undefined;
    }
  });
  assert.equal(loaded.metadata.loadedTextureCount, 2);
  assert.equal(loaded.metadata.unloadedTextureCount, 0);
  closeArray(Array.from(loaded.materials.GLSLMat.diffuseMap.externalContent), [1, 2, 3], 1e-9, 'programmable diffuse map bytes');
  closeArray(Array.from(loaded.materials.GLSLMat.bumpMap.externalContent), [4, 5], 1e-9, 'programmable bump map bytes');
  assert.ok(loaded.materials.GLSLMat.diffuseMap.resolvedUri.endsWith('textures/base.png'));
  assert.ok(loaded.materials.GLSLMat.bumpMap.resolvedUri.endsWith('textures/height.png'));

  // 18g. profile_GLES2 parses like other programmable profiles; unknown profile keeps old limitation path.
  const inlineEffects = daeRoot(`
    <library_effects>
      <effect id="eff-gles2"><profile_GLES2>
        <newparam sid="baseColor"><float4>0.4 0.5 0.6 1</float4></newparam>
        <technique sid="gles2Tech"><pass>
          <diffuse><param ref="baseColor"/></diffuse>
        </pass></technique>
      </profile_GLES2></effect>
      <effect id="eff-unknown"><profile_FOO><technique sid="t"><pass/></technique></profile_FOO></effect>
    </library_effects>
    <library_materials>
      <material id="m-gles2" name="GLES2Mat"><instance_effect url="#eff-gles2"/></material>
      <material id="m-unknown" name="UnknownMat"><instance_effect url="#eff-unknown"/></material>
    </library_materials>`);
  const inlineModel = new DAELoader().parse(inlineEffects);
  const gles2 = inlineModel.materials.GLES2Mat;
  assert.equal(gles2.daeProfile, 'GLES2');
  assert.equal(gles2.daeProfileMetadata.profile, 'GLES2');
  closeArray([gles2.diffuse.x, gles2.diffuse.y, gles2.diffuse.z], [0.4, 0.5, 0.6], 1e-6, 'GLES2 diffuse');
  assert.equal(inlineModel.materials.UnknownMat.name, 'UnknownMat');
  assert.ok(inlineModel.metadata.limitations.some(l => l.includes('profile_FOO')));
  assert.ok(inlineModel.metadata.warnings.some(w => w.includes('profile_FOO')));
}

// ---------------------------------------------------------------------------
// 19. Kinematics / physics / constraints / B-rep / CSG (fixture)
// ---------------------------------------------------------------------------
{
  const model = new DAELoader().parse(PHYSICS_KINEMATICS_FIXTURE);
  assert.equal(model.metadata.warnings.length, 0, 'physics/kinematics fixture has no warnings');
  assert.equal(model.metadata.limitations.length, 0, 'physics/kinematics fixture has no limitations');
  assert.deepEqual(model.meshes.map(mesh => mesh.name), ['BrepQuad', 'CsgCut', 'MarkerMesh']);

  // 19a. B-rep face -> triangulated mesh.
  const brepMesh = model.meshes[0];
  assert.equal(brepMesh.faces.length, 2);
  assert.equal(brepMesh.vertices.length / 4, 4);
  assert.equal(model.metadata.brep.length, 1);
  assert.equal(model.metadata.brep[0].geometryId, 'brep-quad');
  assert.equal(model.metadata.brep[0].converted, true);
  assert.equal(model.metadata.brep[0].faceCount, 2);
  assert.equal(brepMesh.brepInfo.converted, true);

  // 19b. CSG boolean difference -> triangulated mesh.
  const csgMesh = model.meshes[1];
  assert.equal(model.metadata.csg.length, 1);
  assert.equal(model.metadata.csg[0].geometryId, 'csg-cut');
  assert.equal(model.metadata.csg[0].operation, 'subtract');
  assert.equal(model.metadata.csg[0].converted, true);
  assert.equal(model.metadata.csg[0].faceCount, csgMesh.faces.length);
  assert.ok(csgMesh.faces.length >= 12, `CSG difference should have >= 12 faces, got ${csgMesh.faces.length}`);
  assert.ok(csgMesh.vertices.length / 4 >= 24);
  for (let i = 0; i < csgMesh.vertices.length; i += 4) {
    assert.ok(Number.isFinite(csgMesh.vertices[i]) && Number.isFinite(csgMesh.vertices[i + 1]) && Number.isFinite(csgMesh.vertices[i + 2]));
    assert.ok(Math.abs(csgMesh.vertices[i]) <= 1 + 1e-4 && Math.abs(csgMesh.vertices[i + 1]) <= 1 + 1e-4 && Math.abs(csgMesh.vertices[i + 2]) <= 1 + 1e-4);
  }
  assert.ok(csgMesh.faces.some(face => face.vertexIndices.length === 3));

  // 19c. Kinematics models, joints/axes/limits, attachment linkage, kinematic scenes, node instances.
  const kinematics = model.metadata.kinematics;
  assert.equal(model.kinematics, kinematics, 'model.kinematics extension mirrors metadata.kinematics');
  assert.equal(kinematics.models.length, 1);
  const km = kinematics.models[0];
  assert.equal(km.id, 'km-arm');
  assert.equal(km.name, 'ArmKinematics');
  assert.equal(km.linkCount, 3);
  assert.deepEqual(km.linkSids, ['base', 'arm', 'slider']);
  assert.equal(km.jointCount, 2);
  assert.deepEqual(km.jointSids, ['j1', 'j2']);
  const j1 = km.joints[0];
  assert.equal(j1.sid, 'j1');
  assert.equal(j1.name, 'Shoulder');
  assert.equal(j1.type, 'revolute');
  assert.deepEqual(j1.axis, [0, 0, 1]);
  assert.deepEqual(j1.origin, [0, 0, 1]);
  close(j1.limits.min, -1.57, 1e-6, 'joint 1 min limit');
  close(j1.limits.max, 1.57, 1e-6, 'joint 1 max limit');
  assert.equal(km.joints[1].sid, 'j2');
  assert.equal(km.joints[1].type, 'prismatic');
  assert.deepEqual(km.joints[1].axis, [1, 0, 0]);
  // attachment_full joint="j2" link="arm" links the referenced joint to its link.
  assert.equal(km.joints[1].link, 'arm');
  assert.equal(km.joints[1].attachments[0].type, 'attachment_full');
  assert.equal(km.joints[1].attachments[0].link, 'arm');
  assert.equal(km.attachments.length, 2);
  const fullAttachment = km.attachments.find(a => a.type === 'attachment_full');
  assert.equal(fullAttachment.joint, 'j2');
  assert.equal(fullAttachment.link, 'arm');
  assert.equal(fullAttachment.parentJoint, 'j1');
  assert.ok(j1.raw && j1.raw.name === 'joint');
  assert.equal(kinematics.scenes.length, 1);
  const ks = kinematics.scenes[0];
  assert.equal(ks.id, 'ks-arm');
  assert.equal(ks.modelCount, 1);
  assert.equal(ks.instances[0].url, '#km-arm');
  assert.equal(ks.instances[0].sid, 'armModel');
  assert.equal(ks.binds.length, 1);
  assert.equal(ks.binds[0].type, 'bind_joint_axis');
  assert.equal(ks.binds[0].attributes.target, 'j1.axis');
  assert.equal(ks.binds[0].axis, 'j1/axis');
  assert.equal(ks.binds[0].value, '0.5');
  assert.equal(kinematics.instances.length, 1);
  assert.equal(kinematics.instances[0].nodeId, 'node-marker');
  assert.equal(kinematics.instances[0].sceneId, 'ks-arm');
  assert.equal(kinematics.instances[0].sid, 'kinInst');
  assert.equal(model.nodes.find(node => node.id === 'node-marker').kinematicsScene, 'ks-arm');

  // 19d. Physics models: rigid bodies, inertia, shapes, rigid constraints.
  const physics = model.metadata.physics;
  assert.equal(model.physics, physics, 'model.physics extension mirrors metadata.physics');
  assert.equal(physics.models.length, 1);
  const pm = physics.models[0];
  assert.equal(pm.id, 'pm1');
  assert.equal(pm.rigidBodyCount, 2);
  const body1 = pm.rigidBodies[0];
  assert.equal(body1.sid, 'body1');
  assert.equal(body1.dynamic, true);
  close(body1.mass, 2.5, 1e-6, 'rigid body 1 mass');
  assert.deepEqual(body1.inertia, [1, 2, 3]);
  assert.equal(body1.shapes.length, 1);
  assert.equal(body1.shapes[0].url, '#brep-quad');
  assert.equal(body1.shapes[0].sid, 'shape1');
  const body2 = pm.rigidBodies[1];
  assert.equal(body2.sid, 'body2');
  assert.equal(body2.dynamic, false);
  close(body2.mass, 5, 1e-6, 'rigid body 2 mass');
  assert.deepEqual(body2.inertia, [4, 5, 6]);
  assert.equal(body2.shapes[0].url, '#csg-cut');
  assert.equal(pm.rigidConstraintCount, 1);
  const constraint = pm.rigidConstraints[0];
  assert.equal(constraint.sid, 'hinge1');
  assert.equal(constraint.modelId, 'pm1');
  assert.equal(constraint.refs.length, 2);
  assert.equal(constraint.refs[0].attachment, 'frame1');
  assert.equal(constraint.refs[0].text, 'body1');
  assert.equal(constraint.refs[1].attachment, 'frame2');
  assert.equal(constraint.refs[1].text, 'body2');
  assert.equal(constraint.parameters.attachment_linear, '0 0 0');
  assert.equal(constraint.parameters.attachment_angular, '0 0 1');
  assert.equal(constraint.parameters.limits.name, 'limits');
  assert.equal(model.metadata.constraints.length, 1);
  assert.equal(model.metadata.constraints[0].sid, 'hinge1');
  assert.equal(model.physicsConstraints[0].sid, 'hinge1');

  // 19e. Physics scene: gravity/time step, model instance, rigid body/constraint instance overrides.
  assert.equal(physics.scenes.length, 1);
  const ps = physics.scenes[0];
  assert.equal(ps.id, 'ps1');
  assert.deepEqual(ps.gravity, [0, -9.8, 0]);
  close(ps.timeStep, 0.01, 1e-9, 'physics time step');
  assert.equal(ps.instanceCount, 1);
  const inst = ps.instances[0];
  assert.equal(inst.url, '#pm1');
  assert.equal(inst.sid, 'inst1');
  assert.equal(inst.rigidBodies.length, 1);
  assert.equal(inst.rigidBodies[0].body, 'body1');
  assert.equal(inst.rigidBodies[0].target, '#node-brep');
  assert.equal(inst.rigidBodies[0].dynamic, true);
  close(inst.rigidBodies[0].mass, 3, 1e-6, 'instance rigid body mass override');
  assert.deepEqual(inst.rigidBodies[0].velocity, [1, 2, 3]);
  assert.deepEqual(inst.rigidBodies[0].angularVelocity, [0, 0, 0.5]);
  assert.equal(inst.rigidConstraints.length, 1);
  assert.equal(inst.rigidConstraints[0].constraint, 'hinge1');
  assert.equal(inst.rigidConstraints[0].target, '#node-csg');
  assert.equal(physics.materials.length, 1);
  assert.equal(physics.materials[0].id, 'pm-rubber');
  close(physics.materials[0].friction, 0.7, 1e-6, 'physics material friction');
  close(physics.materials[0].restitution, 0.2, 1e-6, 'physics material restitution');
  assert.equal(physics.nodeInstances.length, 1);
  assert.equal(physics.nodeInstances[0].nodeId, 'node-brep');
  assert.equal(physics.nodeInstances[0].type, 'instance_rigid_body');
  assert.equal(model.nodes.find(node => node.id === 'node-brep').physicsNodeInstance.raw.attributes.body, 'body1');

  // 19f. Inline CSG union / intersection operations also convert.
  const csgInline = daeRoot(`<library_geometries>
    <geometry id="csg-union"><csg operation="union"><box size="2 2 2"/><box size="2 2 2" center="1 0 0"/></csg></geometry>
    <geometry id="csg-intersect"><csg operation="intersection"><box size="2 2 2"/><box size="2 2 2" center="1 0 0"/></csg></geometry>
  </library_geometries>`);
  const csgInlineModel = new DAELoader().parse(csgInline);
  assert.equal(csgInlineModel.metadata.csg.length, 2);
  const unionInfo = csgInlineModel.metadata.csg.find(item => item.geometryId === 'csg-union');
  const intersectInfo = csgInlineModel.metadata.csg.find(item => item.geometryId === 'csg-intersect');
  assert.equal(unionInfo.operation, 'union');
  assert.equal(unionInfo.converted, true);
  assert.equal(intersectInfo.operation, 'intersect');
  assert.equal(intersectInfo.converted, true);
  assert.ok(unionInfo.faceCount >= 12);
  assert.ok(intersectInfo.faceCount >= 6);
  assert.equal(csgInlineModel.meshes[0].csgInfo.operation, 'union');
  assert.equal(csgInlineModel.meshes[1].csgInfo.operation, 'intersect');
}

// ---------------------------------------------------------------------------
// 20. Nested multi-skin controller chain (inner -> outer layering) + helper
// ---------------------------------------------------------------------------
{
  const model = new DAELoader().parse(MULTISKIN_FIXTURE);
  assert.equal(model.metadata.limitations.length, 0, 'multi-skin chain adds no limitation');
  assert.ok(!model.metadata.limitations.some(l => l.includes('仅应用最外层')));
  assert.ok(!model.metadata.warnings.some(w => w.includes('仅应用最外层')));
  assert.ok(model.metadata.warnings.some(w => w.includes('JOINT=-1')), 'inner layer bind-shape warning preserved');
  const mesh = model.meshes[0];
  assert.equal(mesh.name, 'ChainTriangle');
  assert.equal(mesh.skins.length, 2);
  assert.equal(mesh.skinLayers.length, 2);
  assert.equal(mesh.skin, mesh.skins[0], 'core Mesh.skin remains the outermost layer');
  assert.equal(mesh.skin.controllerId, 'skin-outer');
  assert.equal(mesh.skin.role, 'outer');
  assert.equal(mesh.skin.applicationOrder, 1);
  assert.deepEqual(mesh.skins.map(layer => layer.controllerId), ['skin-outer', 'skin-inner']);
  assert.deepEqual(mesh.skinLayers.map(layer => layer.controllerId), ['skin-inner', 'skin-outer']);
  assert.equal(mesh.skinLayers[0], mesh.skins[1]);
  assert.equal(mesh.skinStack.order, 'inner-to-outer');
  assert.equal(mesh.skinStack.composition, 'sequential');
  assert.equal(mesh.skinStack.layerCount, 2);
  assert.deepEqual(mesh.skinStack.layers.map(layer => layer.controllerId), ['skin-inner', 'skin-outer']);
  assert.ok(mesh.skinStack.formula.includes('L_outer'));
  assert.deepEqual(Array.from(mesh.skin.jointOffsets), [0, 1, 3, 4]);
  assert.deepEqual(Array.from(mesh.skin.jointIndices), [1, 0, 1, 0]);
  closeArray(Array.from(mesh.skin.jointWeights), [1, 0.5, 0.5, 1], 1e-6, 'outer core weights');
  // Inner layer retains full JOINT=-1 residual (v2: 0.5 innerA + 0.5 bind shape).
  const inner = mesh.skinLayers[0];
  assert.equal(inner.controllerId, 'skin-inner');
  assert.equal(inner.role, 'inner');
  assert.deepEqual(Array.from(inner.jointIndices), [3, 2, 3, 2]);
  closeArray(Array.from(inner.jointWeights), [1, 0.5, 0.5, 1], 1e-6, 'inner core weights (bind shape renormalized)');
  assert.deepEqual(Array.from(inner.fullInfluences.jointIndices), [3, 2, 3, 2, -1]);
  closeArray(Array.from(inner.fullInfluences.jointWeights), [1, 0.5, 0.5, 0.5, 0.5], 1e-6, 'inner full weights include bind shape');
  assert.deepEqual(Array.from(inner.fullInfluences.jointOffsets), [0, 1, 3, 5]);
  closeArray(Array.from(inner.bindShapeWeights), [0, 0, 0.5], 1e-6, 'inner bind shape normalized residual');
  closeArray(Array.from(inner.bindShapeRawWeights), [0, 0, 0.5], 1e-6, 'inner bind shape raw residual');
  assert.deepEqual(inner.jointNames, ['innerA', 'innerB']);
  assert.deepEqual(mesh.skin.jointNames, ['outerA', 'outerB']);
  // Outer layer full influences never contain -1; all joints preserved.
  assert.ok(Array.from(mesh.skin.fullInfluences.jointIndices).every(index => index >= 0));
  assert.equal(model.metadata.skinning.multiSkinMeshCount, 1);
  assert.equal(model.metadata.skinning.supportsFullInfluences, true);
  assert.ok(model.metadata.skinning.nestedSkinPolicy.includes('inner->outer'));
  assert.equal(model.metadata.skinning.instances[0].layerCount, 2);
  assert.deepEqual(model.metadata.skinning.instances[0].controllerIds, ['skin-outer', 'skin-inner']);
  assert.equal(model.metadata.skinning.instances[0].layers.length, 2);
  assert.deepEqual(model.metadata.skinning.instances[0].layers.map(layer => layer.controllerId), ['skin-outer', 'skin-inner']);
  assert.deepEqual(model.skinningData.boneNames, ['OuterA', 'OuterB', 'InnerA', 'InnerB']);
  assert.deepEqual(Array.from(model.skinningData.skeletonHierarchy), [-1, -1, -1, -1]);
  const jointByName = new Map(model.nodes.filter(node => node.type === 'Joint').map(node => [node.name, node]));
  for (const name of ['OuterA', 'OuterB', 'InnerA', 'InnerB']) {
    assert.ok(jointByName.get(name), `${name} joint node present`);
    assert.ok(Number.isInteger(jointByName.get(name).jointIndex));
  }
  const globalMatricesByName = model.skinningData.boneNames.map(name => jointByName.get(name).worldTransform);
  const skinned = applyDaeSkinStack(mesh, globalMatricesByName);
  assert.equal(skinned.length, 9);
  closeArray(Array.from(skinned), [
    3, 20, 0,    // v0: innerB (+2 x) then outerB (+20 y)
    1.5, 16, 0,  // v1: inner 0.5*(innerA,innerB) -> (1.5,1,0); outer 0.5*(outerA,outerB) -> +15 y
    0.5, 10, 1   // v2: inner 0.5*bindShape + 0.5*innerA -> (0.5,0,1); then outerA (+10 y)
  ], 1e-5, 'sequential multi-skin composition');
  // Flat Float32Array and Matrix-like ({values}) providers yield identical results.
  const flatMatrices = new Float32Array(16 * 4);
  globalMatricesByName.forEach((matrix, index) => flatMatrices.set(matrix, index * 16));
  closeArray(Array.from(applyDaeSkinStack(mesh, flatMatrices)), Array.from(skinned), 1e-6, 'flat global matrices input');
  closeArray(Array.from(applyDaeSkinStack(mesh, globalMatricesByName.map(values => ({ values })))), Array.from(skinned), 1e-6, 'Matrix-like input');
  // Outer-only core skinning of v0 would lose the inner translation (1,0,0).
  const outerOnly = [1, 0, 0].map((_, axis) => {
    const weights = Array.from(mesh.skin.jointWeights.slice(0, 1));
    const joint = mesh.skin.jointIndices[0];
    const ibm = mesh.skin.joints[joint].inverseBindMatrix.values;
    const p = axis === 0 ? 1 : 0;
    const tmp = [p * ibm[0] + ibm[12], 0 * ibm[1] + ibm[13], 0 * ibm[2] + ibm[14]];
    const g = globalMatricesByName[joint];
    return (tmp[0] * g[0] + tmp[1] * g[4] + tmp[2] * g[8] + g[12]) * weights[0];
  });
  close(outerOnly[0], 1, 1e-6, 'outer-only skinning differs from layered composition');
  close(skinned[0], 3, 1e-6, 'layered composition includes inner translation');
}

// ---------------------------------------------------------------------------
// 21. Full influences (JOINT=-1, >4 weights) and vertex-only bind shape
// ---------------------------------------------------------------------------
{
  const IDENT = '1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 1';
  const text = daeRoot(`<library_geometries><geometry id="g"><mesh>
    <source id="p"><float_array id="pa" count="9">0 0 0 1 0 0 0 1 0</float_array>
      <technique_common><accessor source="#pa" count="3" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
    <vertices id="v"><input semantic="POSITION" source="#p"/></vertices>
    <triangles count="1"><input semantic="VERTEX" source="#v" offset="0"/><p>0 1 2</p></triangles></mesh></geometry></library_geometries>
    <library_controllers><controller id="sk"><skin source="#g">
      <source id="j"><Name_array id="ja" count="5">j0 j1 j2 j3 j4</Name_array>
        <technique_common><accessor source="#ja" count="5" stride="1"><param name="JOINT" type="Name"/></accessor></technique_common></source>
      <source id="ibm"><float_array id="ibma" count="80">${Array(5).fill(IDENT).join(' ')}</float_array>
        <technique_common><accessor source="#ibma" count="5" stride="16"><param name="TRANSFORM" type="float4x4"/></accessor></technique_common></source>
      <source id="w"><float_array id="wa" count="5">1 2 3 4 5</float_array>
        <technique_common><accessor source="#wa" count="5" stride="1"><param name="WEIGHT" type="float"/></accessor></technique_common></source>
      <joints><input semantic="JOINT" source="#j"/><input semantic="INV_BIND_MATRICES" source="#ibm"/></joints>
      <vertex_weights count="3">
        <input semantic="WEIGHT" source="#w" offset="0"/><input semantic="JOINTS_0" source="#j" offset="1"/>
        <vcount>5 2 1</vcount>
        <v>0 0 1 1 2 2 3 3 4 4 0 -1 1 0 4 4</v>
      </vertex_weights>
    </skin></controller></library_controllers>
    ${sceneBlock(`<node id="arm" sid="arm"><node id="n0" sid="j0"/><node id="n1" sid="j1"/><node id="n2" sid="j2"/><node id="n3" sid="j3"/><node id="n4" sid="j4"/><node id="m"><instance_controller url="#sk"/></node></node>`)}`);
  const model = new DAELoader().parse(text);
  const mesh = model.meshes[0];
  // Core top-4 contract unchanged.
  assert.deepEqual(Array.from(mesh.skin.jointOffsets), [0, 4, 5, 6]);
  assert.deepEqual(Array.from(mesh.skin.jointIndices), [4, 3, 2, 1, 0, 4]);
  closeArray(Array.from(mesh.skin.jointWeights), [5 / 14, 4 / 14, 3 / 14, 2 / 14, 1, 1], 1e-6, 'core top-4 weights');
  assert.equal(mesh.skin.maxInfluences, 4);
  // Full influences preserve all 5 joints, document order, raw values and JOINT=-1 residual.
  const full = mesh.skin.fullInfluences;
  assert.deepEqual(Array.from(full.jointOffsets), [0, 5, 7, 8]);
  assert.ok(full.jointIndices instanceof Int32Array);
  assert.deepEqual(Array.from(full.jointIndices), [0, 1, 2, 3, 4, -1, 0, 4]);
  closeArray(Array.from(full.jointWeights), [1 / 15, 2 / 15, 3 / 15, 4 / 15, 5 / 15, 1 / 3, 2 / 3, 1], 1e-6, 'full normalized weights');
  closeArray(Array.from(full.rawJointWeights), [1, 2, 3, 4, 5, 1, 2, 5], 1e-6, 'full raw weights');
  closeArray(Array.from(full.bindShapeWeight), [0, 1, 0], 1e-6, 'raw bind shape weights');
  closeArray(Array.from(full.bindShapeNormalizedWeight), [0, 1 / 3, 0], 1e-6, 'normalized bind shape residual');
  assert.equal(full.influenceCount, 8);
  assert.equal(full.maxInfluencesPerVertex, 5);
  assert.equal(full.bindShapeJointIndex, -1);
  assert.equal(full.normalized, 'all-influences-including-bind-shape');
  // Extra influences beyond top-4 are exposed separately (normalized by total incl. bind shape).
  assert.deepEqual(Array.from(mesh.skin.extraJointOffsets), [0, 1, 1, 1]);
  assert.deepEqual(Array.from(mesh.skin.extraJointIndices), [0]);
  closeArray(Array.from(mesh.skin.extraJointWeights), [1 / 15], 1e-6, 'extra dropped influence weight');
  closeArray(Array.from(mesh.skin.bindShapeWeights), [0, 1 / 3, 0], 1e-6, 'skin.bindShapeWeights');
  closeArray(Array.from(mesh.skin.bindShapeRawWeights), [0, 1, 0], 1e-6, 'skin.bindShapeRawWeights');
  assert.equal(mesh.skin.fullInfluenceCount, 8);
  assert.equal(model.metadata.skinning.maxInfluences, 4);
  assert.equal(model.metadata.skinning.maxInfluencesFull, 5);
  assert.equal(model.metadata.skinning.supportsFullInfluences, true);
  const summary = model.metadata.skinning.instances[0];
  assert.equal(summary.truncatedInfluences, 1);
  assert.equal(summary.extraInfluenceCount, 1);
  assert.equal(summary.fullInfluenceCount, 8);
  assert.equal(summary.maxInfluencesFull, 5);
  assert.equal(summary.bindShapeVertices, 1);
  assert.equal(summary.bindShapeInfluences, 1);
  assert.ok(model.metadata.warnings.some(w => w.includes('截断') && w.includes('fullInfluences')));
  assert.ok(model.metadata.warnings.some(w => w.includes('JOINT=-1')));

  // Vertex solely bound to bind shape: core falls back to joint 0, full keeps joint=-1 weight 1.
  const onlyBindText = daeRoot(`<library_geometries><geometry id="g"><mesh>
    <source id="p"><float_array id="pa" count="9">0 0 0 1 0 0 0 1 0</float_array>
      <technique_common><accessor source="#pa" count="3" stride="3"><param name="X" type="float"/><param name="Y" type="float"/><param name="Z" type="float"/></accessor></technique_common></source>
    <vertices id="v"><input semantic="POSITION" source="#p"/></vertices>
    <triangles count="1"><input semantic="VERTEX" source="#v" offset="0"/><p>0 1 2</p></triangles></mesh></geometry></library_geometries>
    <library_controllers><controller id="sk"><skin source="#g">
      <source id="j"><Name_array id="ja" count="1">j0</Name_array>
        <technique_common><accessor source="#ja" count="1" stride="1"><param name="JOINT" type="Name"/></accessor></technique_common></source>
      <source id="ibm"><float_array id="ibma" count="16">${IDENT}</float_array>
        <technique_common><accessor source="#ibma" count="1" stride="16"><param name="TRANSFORM" type="float4x4"/></accessor></technique_common></source>
      <source id="w"><float_array id="wa" count="2">0 1</float_array>
        <technique_common><accessor source="#wa" count="2" stride="1"><param name="WEIGHT" type="float"/></accessor></technique_common></source>
      <joints><input semantic="JOINT" source="#j"/><input semantic="INV_BIND_MATRICES" source="#ibm"/></joints>
      <vertex_weights count="3">
        <input semantic="JOINT" source="#j" offset="0"/><input semantic="WEIGHT" source="#w" offset="1"/>
        <vcount>1 1 1</vcount>
        <v>-1 1 0 1 0 1</v>
      </vertex_weights>
    </skin></controller></library_controllers>
    ${sceneBlock(`<node id="root"><node id="j0" sid="j0"><translate>5 0 0</translate></node><node id="m"><instance_controller url="#sk"/></node></node>`)}`);
  const onlyBindModel = new DAELoader().parse(onlyBindText);
  const onlyMesh = onlyBindModel.meshes[0];
  assert.deepEqual(Array.from(onlyMesh.skin.jointIndices), [0, 0, 0]);
  assert.deepEqual(Array.from(onlyMesh.skin.jointWeights), [1, 1, 1]);
  assert.deepEqual(Array.from(onlyMesh.skin.fullInfluences.jointIndices), [-1, 0, 0]);
  assert.deepEqual(Array.from(onlyMesh.skin.fullInfluences.jointWeights), [1, 1, 1]);
  assert.deepEqual(Array.from(onlyMesh.skin.bindShapeWeights), [1, 0, 0]);
  assert.equal(onlyBindModel.metadata.skinning.instances[0].bindShapeOnlyVertices, 1);
  assert.ok(onlyBindModel.metadata.warnings.some(w => w.includes('JOINT=-1') && w.includes('回退到首个关节')));
  // applyDaeSkinStack treats JOINT=-1 as unskinned (identity) so bind-shape vertices stay in place.
  const bindOnlyGlobals = [new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 0, 0, 1])];
  closeArray(Array.from(applyDaeSkinStack(onlyMesh, bindOnlyGlobals)), [0, 0, 0, 6, 0, 0, 5, 1, 0], 1e-6, 'bind shape vertex stays unskinned, joint vertices move');
}

// ---------------------------------------------------------------------------
// 22. Shearing matrix animation, exact matrixTracks/helpers, camera/light propertyTracks
// ---------------------------------------------------------------------------
{
  const model = new DAELoader().parse(ADVANCED_ANIMATION_FIXTURE);
  assert.equal(model.metadata.warnings.length, 0, 'advanced animation fixture has no warnings');
  assert.equal(model.metadata.limitations.length, 0, 'advanced animation fixture has no limitations');
  assert.ok(model.animationClips.MainClip);
  const clip = model.animationClips.MainClip;
  assert.equal(clip.duration, 2);
  assert.equal(clip.nodeTracks.length, 3);
  const trackById = name => clip.nodeTracks.find(track => track.nodeId === name);
  const moverTrack = trackById('mover');
  const shearTrack = trackById('shearNode');
  const skewTrack = trackById('skewNode');
  assert.ok(moverTrack && shearTrack && skewTrack);
  for (const track of clip.nodeTracks) {
    assert.equal(track.sourceSamplers.length, 1);
    assert.equal(track.sourceSamplers[0].id.startsWith('s'), true);
    assert.ok(track.resampling && Array.isArray(track.resampling.sourceInterpolations));
  }
  assert.equal(moverTrack.resampling.resampled, false);
  assert.equal(shearTrack.resampling.resampled, true);
  assert.equal(shearTrack.matrixExact, true);
  assert.ok(shearTrack.matrix && shearTrack.matrix.componentCount === 16);
  assert.equal(skewTrack.matrixExact, true);
  // Exact matrix tracks exist for shearing/non-TRS nodes.
  assert.equal(clip.matrixTracks.length, 2);
  assert.deepEqual(clip.matrixTracks.map(track => track.nodeId).sort(), ['shearNode', 'skewNode']);
  for (const matrixTrack of clip.matrixTracks) {
    assert.equal(matrixTrack.exact, true);
    assert.equal(matrixTrack.componentCount, 16);
    assert.equal(matrixTrack.interpolation, 'LINEAR');
    assert.deepEqual(Array.from(matrixTrack.times), [0, 2]);
    assert.equal(matrixTrack.values.length, 32);
  }
  const extensions = model.metadata.animationExtensions;
  assert.equal(extensions.matrixTrackCount, 2);
  assert.equal(extensions.propertyTrackCount, 5);
  assert.equal(extensions.resampledNodeTrackCount, 2);
  assert.ok(extensions.samplingPolicy.includes('matrixTracks'));
  assert.ok(extensions.propertyTrackPolicy.includes('propertyTracks'));
  assert.equal(extensions.propertyTracks.length, 5);
  assert.ok(extensions.propertyTracks.every(track => track.clip === 'MainClip' && typeof track.channelId === 'string'));

  // Mover simple TRS animation still interoperates with AnimationSampler.
  const moverIndex = model.nodes.findIndex(node => node.id === 'mover');
  const sampler = new AnimationSampler(clip, 0);
  close(sampler.sampleNode(moverIndex, 1, false).m42, 2, 1e-5, 'AnimationSampler mover mid y');
  closeArray(Array.from(sampleDaeNodeTrack(moverTrack, 1)).slice(12, 15), [0, 2, 0], 1e-6, 'sampleDaeNodeTrack mover');
  closeArray(Array.from(sampleDaeSamplerDescriptor(moverTrack.sourceSamplers[0], 0.5)), [0, 1.5, 0], 1e-6, 'source sampler descriptor exact');

  // Shear matrix animation: row-vector local matrix has shear in m[2]; LINEAR matrix interpolation gives 0.5*0.5=0.25 at t=1.
  const shearIndex = model.nodes.findIndex(node => node.id === 'shearNode');
  const transformsAt0 = sampleDaeClipNodeTransforms(clip, 0);
  const transformsAt05 = sampleDaeClipNodeTransforms(clip, 0.5);
  const transformsAt1 = sampleDaeClipNodeTransforms(clip, 1);
  const transformsAt2 = sampleDaeClipNodeTransforms(clip, 2);
  closeArray(Array.from(transformsAt0.get(shearIndex)), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], 1e-6, 'shear matrix t=0');
  close(transformsAt05.get(shearIndex)[2], 0.125, 1e-6, 'shear matrix t=0.5');
  close(transformsAt1.get(shearIndex)[2], 0.25, 1e-6, 'shear matrix t=1 exact');
  close(transformsAt2.get(shearIndex)[2], 0.5, 1e-6, 'shear matrix t=2');
  close(transformsAt1.get(shearIndex)[15], 1, 1e-6, 'shear matrix homogeneous w');
  const shearTrackMatrix = sampleDaeMatrixTrack(clip.matrixTracks.find(track => track.nodeId === 'shearNode'), 1);
  closeArray(Array.from(shearTrackMatrix), Array.from(transformsAt1.get(shearIndex)), 1e-6, 'matrixTrack equals nodeTrack.matrix sample');
  closeArray(Array.from(sampleDaeNodeTrack(shearTrack, 1)), Array.from(transformsAt1.get(shearIndex)), 1e-6, 'sampleDaeNodeTrack uses exact matrix');
  // Applying the exact matrix to (1,0,0,1) yields z=0.25 at t=1 (row-vector convention).
  const shearM = transformsAt1.get(shearIndex);
  close(1 * shearM[2] + shearM[14], 0.25, 1e-6, 'shear applied to point z');

  // Static skew + animated translation: exact local matrix = S * T (row-vector), translation y=1, shear m[4]=tan(30deg).
  const skewIndex = model.nodes.findIndex(node => node.id === 'skewNode');
  const skewAt1 = transformsAt1.get(skewIndex);
  close(skewAt1[4], Math.tan(Math.PI / 6), 1e-5, 'skew matrix m[4]');
  closeArray(Array.from(skewAt1).slice(12, 15), [0, 1, 0], 1e-5, 'skew node animated translation at t=1');
  closeArray(Array.from(transformsAt2.get(skewIndex)).slice(12, 15), [0, 2, 0], 1e-5, 'skew node animated translation at t=2');
  closeArray(Array.from(transformsAt0.get(skewIndex)).slice(12, 15), [0, 0, 0], 1e-6, 'skew node translation at t=0');

  // Camera + light property tracks.
  assert.equal(clip.propertyTracks.length, 5);
  const propTrack = (type, property) => clip.propertyTracks.find(track => track.targetType === type && track.property === property);
  const xfov = propTrack('camera', 'fieldOfViewX');
  const znear = propTrack('camera', 'nearPlane');
  const yfov = propTrack('camera', 'fieldOfViewY');
  const color = propTrack('light', 'color');
  const intensity = propTrack('light', 'intensity');
  assert.ok(xfov && znear && yfov && color && intensity);
  assert.equal(xfov.targetId, 'cam1');
  assert.equal(xfov.sourceProperty, 'xfov');
  assert.equal(xfov.originalTarget, 'cam1/perspective/xfov');
  assert.deepEqual(xfov.targetIndices, [0]);
  close(sampleDaePropertyTrack(xfov, 1), 75, 1e-5, 'camera xfov mid');
  close(sampleDaePropertyTrack(xfov, 2), 90, 1e-5, 'camera xfov end');
  assert.equal(znear.channelData.interpolation, 'STEP');
  close(sampleDaePropertyTrack(znear, 1), 0.1, 1e-6, 'camera znear STEP holds 0.1');
  close(sampleDaePropertyTrack(znear, 2), 0.5, 1e-6, 'camera znear end');
  assert.equal(yfov.sourceProperty, 'yfov');
  assert.equal(yfov.keyframes.length, 3, 'curved camera property resampled to 3 keys');
  assert.equal(yfov.daeSampler.interpolation, 'BEZIER');
  close(sampleDaePropertyTrack(yfov, 1), 50, 1e-4, 'camera yfov bezier midpoint');
  close(Array.from(sampleDaeSamplerDescriptor(yfov.daeSampler, 1))[0], 50, 1e-4, 'yfov original BEZIER sampler descriptor');
  closeArray(sampleDaePropertyTrack(color, 1), [0.5, 0.5, 1], 1e-6, 'light color mid');
  close(sampleDaePropertyTrack(intensity, 1), 3, 1e-6, 'light intensity mid');
  close(sampleDaePropertyTrack(intensity, 2), 5, 1e-6, 'light intensity end');

  // Helpers apply property tracks to Model.cameras / Model.lights.
  const appliedMid = applyDaePropertyTracks(clip, 1, model);
  assert.equal(appliedMid.length, 5);
  const camera = model.cameras[0];
  const light = model.lights[0];
  close(camera.fieldOfViewX, 75, 1e-5, 'applied camera fieldOfViewX');
  close(camera.fieldOfViewY, 50, 1e-4, 'applied camera fieldOfViewY');
  close(camera.fieldOfView, 50, 1e-4, 'applied camera fieldOfView keeps yfov');
  close(camera.nearPlane, 0.1, 1e-6, 'applied camera nearPlane');
  close(light.color.x, 0.5, 1e-6, 'applied light color r');
  close(light.color.y, 0.5, 1e-6, 'applied light color g');
  close(light.color.z, 1, 1e-6, 'applied light color b');
  close(light.intensity, 3, 1e-6, 'applied light intensity');
  applyDaePropertyTracks(clip, 2, model);
  close(camera.fieldOfViewX, 90, 1e-5, 'applied camera fieldOfViewX at end');
  close(camera.fieldOfViewY, 60, 1e-4, 'applied camera fieldOfViewY at end');
  close(camera.fieldOfView, 60, 1e-4, 'applied camera fieldOfView at end');
  close(camera.nearPlane, 0.5, 1e-6, 'applied camera nearPlane at end');
  close(light.color.x, 0, 1e-6, 'applied light color r at end');
  close(light.color.z, 1, 1e-6, 'applied light color b at end');
  close(light.intensity, 5, 1e-6, 'applied light intensity at end');
}

console.log('ALL DAE TESTS PASSED');
