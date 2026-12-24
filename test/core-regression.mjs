import { strict as assert } from 'node:assert';
import { L, S, D, arrD, arrI, arrF, arrL, makeFBX, pNode } from './fbx-fixture.mjs';
import { OBJLoader, MTLLoader, FBXLoader, CurveUtils, NurbsUtils, AnimationSampler, VertexCacheUtils, ConstraintUtils, LayeredTextureUtils } from '../dist/index.js';
import { Matrix, Vector4 } from '@jyostudio/math';

// OBJ & MTL
{
  const lo = new OBJLoader();
  const m1 = lo.parse('v 0 0 0\nv 1 0 0\nv 0 1 0 0 1 0\nvt 0.5\nvn 0 0 1\nf 1/1/1 2/1/1 3/1/1\n');
  assert.deepEqual(Array.from(m1.meshes[0].textureCoordinates), [0.5, 0]);
  assert.deepEqual(Array.from(m1.meshes[0].colors), [1, 1, 1, 1, 1, 1, 0, 1, 0]);
  const m2 = lo.parse('o First\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\no Second\nv 2 0 0\nv 3 0 0\nv 2 1 0\nf 4 5 6\n');
  assert.equal(m2.meshes.length, 2);
  assert.deepEqual(m2.meshes.map(m => m.name), ['First', 'Second']);
  const concave = lo.parse('v 0 0 0\nv 2 0 0\nv 2 2 0\nv 1 1 0\nv 0 2 0\nf 1 2 3 4 5\n');
  assert.equal(concave.meshes[0].faces.length, 3);
  let mats = new MTLLoader().parse('newmtl "My Mat"\nTf 0.25\nKd xyz 0.4124 0.2126 0.0193\nmap_Kd -s 1 2 1 "my texture.png"\n');
  assert.equal(mats['My Mat'].transmissionFilter.y, 0.25);
  assert.equal(mats['My Mat'].diffuseMap.file, 'my texture.png');
  assert.deepEqual(mats['My Mat'].diffuseMap.options.s, [1, 2, 1]);
}

// FBX layers/material/morph/camera/light
{
  const geometryChildren = [
    ['Vertices', [arrD([0,0,0, 1,0,0, 1,1,0, 0,1,0])], []],
    ['PolygonVertexIndex', [arrI([0,1,2,-4])], []],
    ['LayerElementNormal', [], [
      ['MappingInformationType', [S('ByPolygonVertex')], []],
      ['ReferenceInformationType', [S('Direct')], []],
      ['Normals', [arrD([0,0,1, 0,0,1, 0,0,1, 0,0,1])], []],
    ]],
    ['LayerElementUV', [], [
      ['Name', [S('UVMap')], []],
      ['MappingInformationType', [S('ByPolygonVertex')], []],
      ['ReferenceInformationType', [S('IndexToDirect')], []],
      ['UV', [arrD([0,0, 1,0, 1,1, 0,1])], []],
      ['UVIndex', [arrI([0,1,2,3])], []],
    ]],
    ['LayerElementUV', [], [
      ['Name', [S('Lightmap')], []],
      ['MappingInformationType', [S('ByPolygonVertex')], []],
      ['ReferenceInformationType', [S('IndexToDirect')], []],
      ['UV', [arrD([0,0, 0,1, 1,0, 1,1])], []],
      ['UVIndex', [arrI([0,1,2,3])], []],
    ]],
    ['LayerElementColor', [], [
      ['MappingInformationType', [S('ByPolygonVertex')], []],
      ['ReferenceInformationType', [S('IndexToDirect')], []],
      ['Colors', [arrD([1,0,0,1, 0,1,0,0.5, 0,0,1,1, 1,1,1,1])], []],
      ['ColorIndex', [arrI([0,1,2,3])], []],
    ]],
  ];
  const P = (name, type, val) => ['P', [S(name), S(type), S(''), S('A'), ...(type === 'Color' ? [D(val[0]), D(val[1]), D(val[2])] : [D(val)])], []];
  const root = [
    ['Objects', [], [
      ['Geometry', [L(200), S('Geometry::Quad'), S('Mesh')], geometryChildren],
      ['Model', [L(100), S('Quad'), S('Mesh')], []],
      ['Geometry', [L(201), S('Shape::Quad'), S('Shape')], [['Indexes', [arrI([0,2])], []], ['Vertices', [arrD([0,0,0.5, 1,1,0.25])], []]]],
      ['Deformer', [L(301), S('Smile'), S('BlendShapeChannel')], [['DeformPercent', [D(50)], []]]],
      ['Deformer', [L(401), S('BlendShape'), S('BlendShape')], []],
      ['Material', [L(300), S('Material::Mat'), S('')], [['Properties70', [], [P('DiffuseColor','Color',[0.2,0.3,0.4]), P('TransparencyFactor','Number',0.25), P('Roughness','Number',0.4), P('Metallic','Number',0.8)]]]],
      ['Texture', [L(310), S('Texture::Tex'), S('')], [['UVSet', [S('Lightmap')], []], ['Translation', [arrD([0.1,0.2])], []], ['Scaling', [arrD([2,2])], []], ['WrapModeU', [S('Clamp')], []], ['WrapModeV', [S('Repeat')], []]]],
      ['Video', [L(320), S('Video::Tex'), S('Clip')], [['RelativeFilename', [S('tex.png')], []], ['Filename', [S('/assets/tex.png')], []]]],
      ['Camera', [L(500), S('Camera::Cam'), S('Camera')], [['Properties70', [], [P('FocalLength','Number',50), P('CameraProjectionType','Integer',0), P('FieldOfView','Number',40)]]]],
      ['Light', [L(501), S('Light::Key'), S('Light')], [['Properties70', [], [P('LightType','Integer',2), P('Intensity','Number',3.5), P('ConeAngle','Number',45)]], ['Color', [arrD([1,0.5,0.25])], []]]],
    ]],
    ['Connections', [], [
      ['C', [S('OO'), L(200), L(100)], []],
      ['C', [S('OO'), L(300), L(100)], []],
      ['C', [S('OP'), L(310), L(300), S('DiffuseColor')], []],
      ['C', [S('OO'), L(320), L(310)], []],
      ['C', [S('OO'), L(500), L(100)], []],
      ['C', [S('OO'), L(501), L(100)], []],
      ['C', [S('OO'), L(201), L(301)], []],
      ['C', [S('OO'), L(301), L(401)], []],
      ['C', [S('OO'), L(401), L(200)], []],
    ]],
  ];
  const model = new FBXLoader().parse(makeFBX(root));
  const mesh = model.meshes[0];
  assert.equal(model.meshes.length, 1);
  assert.equal(mesh.faces.length, 2);
  assert.equal(mesh.uvSets.length, 2);
  assert.equal(mesh.uvSets[1].name, 'Lightmap');
  assert.deepEqual(Array.from(mesh.textureCoordinates), [0,0,1,0,1,1,0,1]);
  assert.deepEqual(Array.from(mesh.colorAlphas), [1,0.5,1,1]);
  assert.equal(mesh.morphTargets.length, 1);
  assert.deepEqual(Array.from(mesh.morphTargets[0].positions), [0,0,0.5,1,1,0.25]);
  assert.equal(mesh.morphTargets[0].weight, 0.5);
  assert.equal(model.materials.Mat.textures.length, 1);
  assert.equal(model.materials.Mat.diffuseMap.uvSet, 'Lightmap');
  assert.deepEqual(model.materials.Mat.diffuseMap.translation, [0.1,0.2]);
  assert.deepEqual([model.materials.Mat.diffuse.x, model.materials.Mat.diffuse.y, model.materials.Mat.diffuse.z].map(n=>+n.toFixed(4)), [0.2,0.3,0.4]);
  assert.equal(model.cameras[0].focalLength, 50);
  assert.equal(model.lights[0].type, 'Spot');
  assert.equal(model.lights[0].color.x, 1);
}

// FBX animation: multi-stack durations + step interpolation
{
  const KT = 46186158000;
  function fixture(flags, vals, times) {
    const objs = [
      ['Model', [L(100), S('Armature'), S('Null')], []],
      ['Model', [L(101), S('Bone'), S('LimbNode')], []],
      ['AnimationStack', [L(500), S('Take 001'), S('')], []],
      ['AnimationLayer', [L(501), S('Base'), S('')], []],
      ['AnimationCurveNode', [L(502), S('T'), S('')], []],
      ['AnimationCurve', [L(503), S('T.X'), S('')], [
        ['KeyTime', [arrL(times)], []],
        ['KeyValueFloat', [arrF(vals)], []],
        ['KeyAttrFlags', [arrI(flags)], []],
        ['KeyAttrRefCount', [arrI([times.length])], []],
      ]],
      ['AnimationStack', [L(510), S('Take 002'), S('')], []],
      ['AnimationLayer', [L(511), S('Base2'), S('')], []],
      ['AnimationCurveNode', [L(512), S('T2'), S('')], []],
      ['AnimationCurve', [L(513), S('T2.X'), S('')], [
        ['KeyTime', [arrL([0, KT * 2])], []],
        ['KeyValueFloat', [arrF([0, 20])], []],
        ['KeyAttrFlags', [arrI([4])], []],
        ['KeyAttrRefCount', [arrI([2])], []],
      ]],
    ];
    const conns = [
      ['C', [S('OO'), L(101), L(100)], []],
      ['C', [S('OO'), L(501), L(500)], []],
      ['C', [S('OO'), L(502), L(501)], []],
      ['C', [S('OP'), L(502), L(101), S('Lcl Translation')], []],
      ['C', [S('OP'), L(503), L(502), S('d|X')], []],
      ['C', [S('OO'), L(511), L(510)], []],
      ['C', [S('OO'), L(512), L(511)], []],
      ['C', [S('OP'), L(512), L(101), S('Lcl Translation')], []],
      ['C', [S('OP'), L(513), L(512), S('d|X')], []],
    ];
    return makeFBX([['Objects', [], objs], ['Connections', [], conns]]);
  }
  let model = new FBXLoader().parse(fixture([4], [0, 10], [0, KT]));
  assert.deepEqual(Object.keys(model.animationClips).sort(), ['Take 001', 'Take 002']);
  assert.equal(model.animationClips['Take 001'].duration, 1);
  assert.equal(model.animationClips['Take 002'].duration, 2);
  model = new FBXLoader().parse(fixture([2], [0, 10], [0, KT]));
  const atHalf = model.animationClips['Take 001'].keyframes.find(k => Math.abs(k.time - 0.5) < 1e-6);
  assert.equal(atHalf.transform[12], 0);
}

// CurveUtils + NurbsUtils + AnimationSampler
{
  const basis = CurveUtils.getBezierBasis(3);
  const pts = [new Vector4(0,0,0,1), new Vector4(1,2,0,1), new Vector4(2,2,0,1), new Vector4(3,0,0,1)];
  const p = CurveUtils.evaluateCurvePoint(0.5, 3, basis, pts);
  assert.ok(Math.abs(p.x - 1.5) < 1e-6 && Math.abs(p.y - 1.5) < 1e-6);
  const line = NurbsUtils.sampleCurve([{x:0,y:0,z:0,w:1},{x:1,y:0,z:0,w:1}], [0,0,1,1], 1, 4, 'Open');
  assert.equal(line.length, 5);
  const grid = NurbsUtils.sampleSurface([[{x:0,y:0,z:0,w:1},{x:1,y:0,z:0,w:1}],[{x:0,y:1,z:0,w:1},{x:1,y:1,z:0,w:1}]], [0,0,1,1], [0,0,1,1], 1, 1, 2, 2, 'Open','Open');
  assert.equal(grid.length, 3);
  assert.ok(Math.abs(grid[1][1].pos.x - 0.5) < 1e-6 && Math.abs(grid[1][1].pos.y - 0.5) < 1e-6);
  const clip = { name:'c', duration:1, keyframes:[{boneIndex:0,time:0,transform:new Matrix()}] };
  const keys = [...new AnimationSampler(clip, 3).sample(0).keys()];
  assert.deepEqual(keys, [0,1,2]);
}

// OBJ 自由曲线与曲面（三次 Bezier / B 样条）
{
  const lo = new OBJLoader();
  const cm = lo.parse('v 0 0 0\nv 1 2 0\nv 2 2 0\nv 3 0 0\ncstype bezier\ndeg 3\ncurv 0 1 1 2 3 4\n');
  assert.ok(cm.meshes[0].lines.length > 0);
  assert.ok(cm.meshes[0].vertices.length > 16);
  let surf = 'cstype bspline\ndeg 3 3\nstep 2 2\n';
  for (let v = 0; v < 4; v++) for (let u = 0; u < 4; u++) surf += `v ${u} ${v} 0\n`;
  surf += 'surf 0 1 0 1 ' + Array.from({ length: 16 }, (_, i) => `${i + 1}`).join(' ') + '\n';
  const sm = lo.parse(surf);
  assert.equal(sm.meshes[0].faces.length, 8);
}

// FBX 标准 Model + NodeAttribute 相机/灯光
{
  const P = (name, val) => ['P', [S(name), S('KString'), S(''), S('A'), D(val)], []];
  const root = [['Objects', [], [
    ['NodeAttribute', [L(700), S('NodeAttribute::Cam'), S('Camera')], [['Properties70', [], [P('FocalLength', 35), P('FieldOfView', 60), P('CameraProjectionType', 0)]]]],
    ['Model', [L(100), S('Cam'), S('Camera')], []],
    ['NodeAttribute', [L(701), S('NodeAttribute::Key'), S('Light')], [['Properties70', [], [P('LightType', 2), P('Intensity', 2.5)]], ['Color', [arrD([1, 0.8, 0.6])], []]]],
    ['Model', [L(101), S('Key'), S('Light')], []],
  ]], ['Connections', [], [
    ['C', [S('OO'), L(700), L(100)], []],
    ['C', [S('OO'), L(701), L(101)], []],
  ]]];
  const model = new FBXLoader().parse(makeFBX(root));
  assert.equal(model.cameras.length, 1);
  assert.equal(model.cameras[0].name, 'Cam');
  assert.equal(model.cameras[0].focalLength, 35);
  assert.equal(model.lights[0].type, 'Spot');
  assert.equal(model.lights[0].intensity, 2.5);
}

// FBX Morph 权重动画轨道
{
  const KT = 46186158000;
  const root = [['Objects', [], [
    ['Deformer', [L(301), S('Smile'), S('BlendShapeChannel')], [['DeformPercent', [D(0)], []]]],
    ['AnimationStack', [L(500), S('Take 001'), S('')], []],
    ['AnimationLayer', [L(501), S('Base'), S('')], []],
    ['AnimationCurveNode', [L(502), S('MorphNode'), S('')], []],
    ['AnimationCurve', [L(503), S('MorphCurve'), S('')], [
      ['KeyTime', [arrL([0, KT])], []],
      ['KeyValueFloat', [arrF([0, 100])], []],
      ['KeyAttrFlags', [arrI([4])], []],
      ['KeyAttrRefCount', [arrI([2])], []],
    ]],
  ]], ['Connections', [], [
    ['C', [S('OO'), L(501), L(500)], []],
    ['C', [S('OO'), L(502), L(501)], []],
    ['C', [S('OP'), L(502), L(301), S('DeformPercent')], []],
    ['C', [S('OP'), L(503), L(502), S('d|X')], []],
  ]]];
  const model = new FBXLoader().parse(makeFBX(root));
  const track = model.animationClips['Take 001'].morphWeightTracks[0];
  assert.equal(track.channel, 'Smile');
  assert.equal(track.keyframes[Math.floor(track.keyframes.length / 2)].weight, 0.5);
}

// OBJ vt 的 w 分量保留
{
  const mm = new OBJLoader().parse('v 0 0 0\nv 1 0 0\nv 0 1 0\nvt 0.25 0.5 0.75\nf 1/1 2/1 3/1\n');
  assert.deepEqual(Array.from(mm.meshes[0].textureCoordinateW), [0.75]);
}

// FBX 场景节点动画与非骨骼 nodeKeyframes
{
  const KT = 46186158000;
  const root = [['Objects', [], [
    ['Model', [L(100), S('Ctrl'), S('Null')], []],
    ['AnimationStack', [L(500), S('Take 001'), S('')], []],
    ['AnimationLayer', [L(501), S('Base'), S('')], []],
    ['AnimationCurveNode', [L(502), S('Node'), S('')], []],
    ['AnimationCurve', [L(503), S('Curve'), S('')], [
      ['KeyTime', [arrL([0, KT])], []], ['KeyValueFloat', [arrF([0, 10])], []],
      ['KeyAttrFlags', [arrI([4])], []], ['KeyAttrRefCount', [arrI([2])], []],
    ]],
  ]], ['Connections', [], [
    ['C', [S('OO'), L(501), L(500)], []], ['C', [S('OO'), L(502), L(501)], []],
    ['C', [S('OP'), L(502), L(100), S('Lcl Translation')], []],
    ['C', [S('OP'), L(503), L(502), S('d|X')], []],
  ]]];
  const model = new FBXLoader().parse(makeFBX(root));
  assert.equal(model.nodes.length, 1);
  assert.equal(model.nodes[0].name, 'Ctrl');
  const kfs = model.animationClips['Take 001'].nodeKeyframes;
  assert.ok(kfs.length > 0);
  assert.equal(kfs[kfs.length - 1].transform[12], 10);
}

// FBX AnimationLayer 权重/Additive 混合
{
  const KT = 46186158000;
  const curve = (id, vals) => ['AnimationCurve', [L(id), S('Curve'), S('')], [
    ['KeyTime', [arrL([0, KT])], []], ['KeyValueFloat', [arrF(vals)], []],
    ['KeyAttrFlags', [arrI([4])], []], ['KeyAttrRefCount', [arrI([2])], []],
  ]];
  const root = [['Objects', [], [
    ['Model', [L(100), S('Ctrl'), S('Null')], []],
    ['AnimationStack', [L(500), S('Take 001'), S('')], []],
    ['AnimationLayer', [L(501), S('Base'), S('')], []],
    ['AnimationLayer', [L(502), S('Add'), S('')], [['BlendMode', [S('Additive')], []], ['Weight', [arrF([100])], []]]],
    ['AnimationCurveNode', [L(510), S('Node1'), S('')], []], curve(511, [0, 10]),
    ['AnimationCurveNode', [L(520), S('Node2'), S('')], []], curve(521, [0, 4]),
  ]], ['Connections', [], [
    ['C', [S('OO'), L(501), L(500)], []], ['C', [S('OO'), L(502), L(500)], []],
    ['C', [S('OO'), L(510), L(501)], []], ['C', [S('OO'), L(520), L(502)], []],
    ['C', [S('OP'), L(510), L(100), S('Lcl Translation')], []],
    ['C', [S('OP'), L(520), L(100), S('Lcl Translation')], []],
    ['C', [S('OP'), L(511), L(510), S('d|X')], []],
    ['C', [S('OP'), L(521), L(520), S('d|X')], []],
  ]]];
  const model = new FBXLoader().parse(makeFBX(root));
  const kf = model.animationClips['Take 001'].nodeKeyframes.slice(-1)[0];
  assert.equal(kf.transform[12], 14);
}

// FBX 通用属性动画轨道
{
  const KT = 46186158000;
  const curve = (id, vals) => ['AnimationCurve', [L(id), S('Curve'), S('')], [
    ['KeyTime', [arrL([0, KT])], []], ['KeyValueFloat', [arrF(vals)], []],
    ['KeyAttrFlags', [arrI([4])], []], ['KeyAttrRefCount', [arrI([2])], []],
  ]];
  const root = [['Objects', [], [
    ['Material', [L(300), S('Material::Mat'), S('')], []],
    ['AnimationStack', [L(500), S('Take 001'), S('')], []],
    ['AnimationLayer', [L(501), S('Base'), S('')], []],
    ['AnimationCurveNode', [L(502), S('MatNode'), S('')], []],
    curve(503, [1]), curve(504, [0.5]), curve(505, [0.2]),
  ]], ['Connections', [], [
    ['C', [S('OO'), L(501), L(500)], []], ['C', [S('OO'), L(502), L(501)], []],
    ['C', [S('OP'), L(502), L(300), S('DiffuseColor')], []],
    ['C', [S('OP'), L(503), L(502), S('d|X')], []],
    ['C', [S('OP'), L(504), L(502), S('d|Y')], []],
    ['C', [S('OP'), L(505), L(502), S('d|Z')], []],
  ]]];
  const model = new FBXLoader().parse(makeFBX(root));
  const track = model.animationClips['Take 001'].propertyTracks[0];
  assert.equal(track.property, 'DiffuseColor');
  assert.equal(track.keyframes[0].value[0], 1);
  assert.ok(Math.abs(track.keyframes[0].value[1] - 0.5) < 1e-6);
  assert.ok(Math.abs(track.keyframes[0].value[2] - 0.2) < 1e-6);
}

// OBJ 多 patch NURBS/B 样条曲面
{
  const lines = ['cstype bspline', 'deg 3 3', 'step 2 2', 'parm u 0 1 2 3 4', 'parm v 0 1 2 3 4'];
  for (let v = 0; v < 5; v++) for (let u = 0; u < 5; u++) lines.push(`v ${u} ${v} 0`);
  lines.push('surf 0 1 0 1 ' + Array.from({ length: 25 }, (_, i) => i + 1).join(' '));
  const model = new OBJLoader().parse(lines.join('\n'));
  assert.ok(model.meshes[0].faces.length > 0);
  assert.ok(model.meshes[0].vertices.length > 25 * 4);
}

// FBX Constraint 结构化目标/权重/偏移
{
  const root = [['Objects', [], [
    ['Model', [L(100), S('Node'), S('Null')], []],
    ['Model', [L(101), S('TargetA'), S('Null')], []],
    ['Model', [L(102), S('TargetB'), S('Null')], []],
    ['Constraint', [L(200), S('Constraint::Node_pointConstraint1'), S('Position From Positions')], [
      ['Type', [S('Position From Positions')], []],
      ['Properties70', [], [
        ['P', [S('Constrained Object'), S('object'), S(''), S('')], []],
        ['P', [S('Translation'), S('Vector'), S(''), S('A'), D(1), D(2), D(3)], []],
        ['P', [S('TargetA.Weight'), S('Number'), S(''), S('A'), D(100)], []],
        ['P', [S('TargetB.Weight'), S('Number'), S(''), S('A'), D(200)], []],
      ]],
    ]],
  ]], ['Connections', [], [
    ['C', [S('OP'), L(100), L(200), S('Constrained Object')], []],
    ['C', [S('OP'), L(101), L(200), S('Source')], []],
    ['C', [S('OP'), L(102), L(200), S('Source')], []],
  ]]];
  const model = new FBXLoader().parse(makeFBX(root));
  const c = model.constraints[0];
  assert.equal(c.modelId, '100');
  assert.equal(c.targets.length, 2);
  assert.equal(c.targets[1].weight, 2);
  assert.deepEqual(c.translation, [1, 2, 3]);
  assert.equal(c.affectTranslation[0], true);
}

// FBX VertexCache 元数据解析
{
  const root = [['Objects', [], [
    ['Geometry', [L(200), S('Geometry::Mesh'), S('Mesh')], [
      ['Vertices', [arrD([0, 0, 0, 1, 0, 0, 0, 1, 0])], []],
      ['PolygonVertexIndex', [arrI([0, 1, -3])], []],
    ]],
    ['Model', [L(100), S('Mesh'), S('Mesh')], []],
    ['Cache', [L(300), S('Cache::c'), S('')], [['CacheFileName', [S('anim.mc')], []], ['CacheFileType', [D(0)], []]]],
    ['Deformer', [L(400), S('Deformer::vcd'), S('VertexCache')], [['ChannelName', [S('Positions')], []], ['Active', [D(1)], []]]],
  ]], ['Connections', [], [
    ['C', [S('OO'), L(200), L(100)], []],
    ['C', [S('OO'), L(400), L(200)], []],
    ['C', [S('OO'), L(300), L(400)], []],
  ]]];
  const model = new FBXLoader().parse(makeFBX(root));
  assert.equal(model.caches.length, 1);
  assert.equal(model.caches[0].channelName, 'Positions');
  assert.equal(model.caches[0].fileName, 'anim.mc');
  assert.equal(model.meshes[0].cacheDeformers.length, 1);
}

// OBJ 精确 trim 裁剪（参数空间）
{
  const lines = ['cstype bezier', 'deg 3 3', 'step 4 4'];
  for (let v = 0; v < 4; v++) for (let u = 0; u < 4; u++) lines.push(`v ${u / 3} ${v / 3} 0`);
  lines.push('surf 0 1 0 1 ' + Array.from({ length: 16 }, (_, i) => i + 1).join(' '));
  lines.push('deg 1', 'vp 0.25 0.25', 'vp 0.75 0.25', 'vp 0.75 0.75', 'vp 0.25 0.75', 'curv2 1 2 3 4', 'trim 1');
  const mesh = new OBJLoader().parse(lines.join('\n')).meshes[0];
  assert.ok(mesh.faces.length > 0);
  for (const face of mesh.faces) {
    for (const idx of face.textureIndices) {
      const u = mesh.textureCoordinates[idx * 2], v = mesh.textureCoordinates[idx * 2 + 1];
      assert.ok(u >= 0.249 && u <= 0.751 && v >= 0.249 && v <= 0.751);
    }
  }
}

// PC2 文本/二进制顶点缓存解析与应用
{
  const text = 'POINTCACHE2\n1\n3\n0\n1\n1\n0 1 2 3 4 5 6 7 8\n';
  const data = VertexCacheUtils.parsePC2Text(text);
  assert.equal(data.vertexCount, 3);
  assert.equal(data.samples.length, 1);
  assert.equal(data.samples[0][5], 5);
  const buf = new ArrayBuffer(32 + 3 * 3 * 4);
  const bytes = new Uint8Array(buf);
  for (const [i, ch] of Array.from('POINTCACHE2\0').entries()) bytes[i] = ch.charCodeAt(0);
  const dv = new DataView(buf);
  dv.setInt32(12, 1, true); dv.setInt32(16, 3, true);
  dv.setFloat32(20, 2, true); dv.setFloat32(24, 0.5, true); dv.setInt32(28, 1, true);
  [1, 2, 3, 4, 5, 6, 7, 8, 9].forEach((v, i) => dv.setFloat32(32 + i * 4, v, true));
  const bin = VertexCacheUtils.parse(buf);
  assert.equal(bin.vertexCount, 3);
  assert.equal(bin.startFrame, 2);
  assert.equal(bin.sampleRate, 0.5);
  const mesh = { vertices: new Float32Array(12) };
  assert.equal(VertexCacheUtils.applyToMesh(mesh, bin, 0), true);
  assert.equal(mesh.vertices[0], 1);
  assert.equal(mesh.vertices[10], 9);
  assert.equal(mesh.vertices[3], 1);
}

// ConstraintUtils 静态 Position 求值
{
  const model = { nodes: [
    { id: '1', name: 'Constrained', worldTransform: new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]) },
    { id: '2', name: 'A', worldTransform: new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 2,0,0,1]) },
    { id: '3', name: 'B', worldTransform: new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 6,0,0,1]) },
  ], constraints: [
    { id: 'c', type: 'Position From Positions', modelId: '1', active: true, weight: 1, affectTranslation: [true, true, true], targets: [{ modelId: '2', weight: 1 }, { modelId: '3', weight: 3 }] }
  ] };
  ConstraintUtils.evaluate(model);
  assert.equal(model.nodes[0].worldTransform[12], 5);
}

// LayeredTexture 像素合成
{
  const layered = { id: 'root', blendModeNames: ['Translucent', 'Translucent'], alpha: [1, 1], textures: [{ file: 'bottom.png' }, { file: 'top.png' }] };
  const images = new Map([
    ['top.png', { width: 1, height: 1, data: new Uint8ClampedArray([255, 0, 0, 128]) }],
    ['bottom.png', { width: 1, height: 1, data: new Uint8ClampedArray([0, 0, 255, 255]) }],
  ]);
  // 当前 descriptor 将首层视为先绘制，测试源覆盖混合的基本像素运算
  const result = LayeredTextureUtils.composite(layered, (tex) => images.get(tex.file), 1, 1);
  assert.equal(result.width, 1);
  assert.equal(result.height, 1);
  assert.ok(result.data[0] > 0);
  assert.ok(result.data[2] > 0);
  assert.equal(result.data[3], 255);
}
console.log('ALL TESTS PASSED');
