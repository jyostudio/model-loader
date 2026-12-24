import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { USDLoader } from '../dist/index.js';
import { assertNear, assertModelContract, computeBounds, makeStoredZip } from './test-helpers.mjs';

const ASSET_DIR = fileURLToPath(new URL('../test-assets/formats/usd/', import.meta.url));
const readText = (name) => fs.readFileSync(path.join(ASSET_DIR, name), 'utf8');
const readBytes = (name) => new Uint8Array(fs.readFileSync(path.join(ASSET_DIR, name)));
const loader = new USDLoader();

function modelFromFile(name) {
    return name.endsWith('.usda') ? loader.parse(readText(name)) : loader.parse(readBytes(name));
}

function nodeAt(model, id) {
    const node = model.nodes?.find(n => n.id === id);
    assert.ok(node, `缺少 SceneNode ${id}`);
    return node;
}

function meshAt(model, primPath) {
    const node = nodeAt(model, primPath);
    assert.notEqual(node.meshIndex, undefined, `${primPath} 没有 meshIndex`);
    return model.meshes[node.meshIndex];
}

function vertexGroups(mesh) {
    const out = [];
    for (let i = 0; i < mesh.vertices.length; i += 4) {
        out.push(Array.from(mesh.vertices.slice(i, i + 4)));
    }
    return out;
}

function faceUVs(mesh, face) {
    assert.ok(mesh.textureCoordinates);
    return Array.from(face.textureIndices, idx => Array.from(mesh.textureCoordinates.slice(idx * 2, idx * 2 + 2)));
}

function indexedArray(data, indices, stride) {
    const out = [];
    for (const idx of indices) {
        for (let k = 0; k < stride; k++) out.push(data[idx * stride + k]);
    }
    return out;
}

function assertMeshEqual(a, b, eps, label) {
    assert.equal(a.name, b.name, `${label}.name`);
    assertNear(Array.from(a.vertices), Array.from(b.vertices), eps, `${label}.vertices`);
    assert.equal(a.faces.length, b.faces.length, `${label}.faces.length`);
    for (let i = 0; i < a.faces.length; i++) {
        const fa = a.faces[i], fb = b.faces[i];
        assert.deepEqual(Array.from(fa.vertexIndices), Array.from(fb.vertexIndices), `${label}.faces[${i}].vertexIndices`);
        assert.deepEqual(Array.from(fa.textureIndices), Array.from(fb.textureIndices), `${label}.faces[${i}].textureIndices`);
        assert.deepEqual(Array.from(fa.normalIndices), Array.from(fb.normalIndices), `${label}.faces[${i}].normalIndices`);
        assert.deepEqual(
            fa.colorIndices ? Array.from(fa.colorIndices) : [],
            fb.colorIndices ? Array.from(fb.colorIndices) : [],
            `${label}.faces[${i}].colorIndices`
        );
        assert.equal(fa.material, fb.material, `${label}.faces[${i}].material`);
    }
    for (const key of ['textureCoordinates', 'normals', 'colors', 'colorAlphas']) {
        if (a[key] === undefined) assert.equal(b[key], undefined, `${label}.${key} 不应存在`);
        else {
            assert.ok(b[key], `${label}.${key} 缺失`);
            assertNear(Array.from(a[key]), Array.from(b[key]), eps, `${label}.${key}`);
        }
    }
}

function makeMockFetch(calls, expectedSignal) {
    return async (url, init) => {
        calls.push({ url, init });
        if (expectedSignal) {
            assert.ok(init && init.signal === expectedSignal, 'fetch 必须透传 options.signal');
        }
        const parsed = new URL(url);
        const rel = parsed.pathname.replace(/^\/usd\//, '');
        try {
            const data = fs.readFileSync(path.join(ASSET_DIR, rel));
            return new Response(data, { status: 200 });
        } catch {
            return new Response('not found', { status: 404, statusText: 'Not Found' });
        }
    };
}

async function assertRejectsSame(fn, reason, label) {
    let caught;
    try {
        await fn();
    } catch (error) {
        caught = error;
    }
    assert.ok(caught, `${label}: 应抛出取消错误`);
    assert.strictEqual(caught, reason, `${label}: 应原样重抛取消原因，而不是包装成普通 Error`);
}

// ---------------------------------------------------------------------------
// 1. USDA scene: polygons, normals, faceVarying UV/displayColor, material
//    binding, xformOpOrder (row-vector, reverse-authored product), metadata.
// ---------------------------------------------------------------------------
{
    const model = loader.parse(readText('scene.usda'));
    assertModelContract(model, 'scene.usda');
    assert.equal(model.format, 'usd');
    assert.equal(model.metadata.encoding, 'usda');
    assert.equal(model.metadata.upAxis, 'Y');
    assert.equal(model.metadata.metersPerUnit, 0.01);
    assert.equal(model.metadata.timeCodesPerSecond, 24);
    assert.equal(model.metadata.framesPerSecond, 24);
    assert.equal(model.metadata.startTimeCode, 0);
    assert.equal(model.metadata.endTimeCode, 10);
    assert.equal(model.metadata.defaultPrim, 'World');
    assert.deepEqual(model.metadata.layerMetadata.customLayerData, { author: 'usd-dev', revision: 2 });
    assert.equal(model.name, 'World');

    assert.deepEqual(model.meshes.map(m => m.name).sort(), ['AnimTriangle', 'IndexedUV', 'Quad', 'Triangle']);
    assert.equal(model.meshes.length, 4);
    assert.ok(model.nodes.length >= 8);

    // Nested Xform: xformOpOrder = [translate, rotateXYZ, scale] =>
    // row-vector local = S * Rz(90°) * T and p' = p * S * R * T.
    const world = nodeAt(model, '/World');
    assert.equal(world.parent, undefined);
    assertNear(Array.from(world.worldTransform), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], 1e-6, 'World');
    const group = nodeAt(model, '/World/Group');
    const expectedGroup = [0, 2, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 1, 2, 3, 1];
    assertNear(Array.from(group.localTransform), expectedGroup, 1e-5, 'Group.local');
    assertNear(Array.from(group.worldTransform), expectedGroup, 1e-5, 'Group.world');
    assert.equal(group.parent, model.nodes.findIndex(n => n.id === '/World'));

    const quad = meshAt(model, '/World/Group/Quad');
    assert.equal(quad.name, 'Quad');
    assert.equal(quad.faces.length, 1);
    assert.deepEqual(Array.from(quad.faces[0].vertexIndices), [0, 1, 2, 3]);
    assert.deepEqual(Array.from(quad.faces[0].textureIndices), [0, 1, 2, 3]);
    assert.deepEqual(Array.from(quad.faces[0].normalIndices), [0, 1, 2, 3]);
    assert.deepEqual(Array.from(quad.faces[0].colorIndices), [0, 1, 2, 3]);
    assert.equal(quad.faces[0].material, 'Paint');
    assertNear(vertexGroups(quad), [
        [1, 1, 3, 1], [1, 3, 3, 1], [0, 3, 3, 1], [0, 1, 3, 1]
    ], 1e-5, 'Quad vertices');
    assertNear(Array.from(quad.textureCoordinates), [0, 0, 1, 0, 1, 1, 0, 1], 1e-6, 'Quad UV');
    assertNear(Array.from(quad.normals), [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], 1e-6, 'Quad normals');
    assertNear(Array.from(quad.colors), [0.8, 0.2, 0.1, 0.8, 0.2, 0.1, 0.2, 0.6, 0.8, 0.2, 0.6, 0.8], 1e-6, 'Quad colors');
    assertNear(Array.from(quad.colorAlphas), [0.9, 0.9, 0.5, 0.5], 1e-6, 'Quad alphas');
    assert.equal(quad.doubleSided, true);
    assert.deepEqual(quad.extent, [[-0.5, 0, 0], [0.5, 1, 0]]);
    assert.equal(quad.subdivisionScheme, 'none');
    assert.equal(quad.subdivisionApplied, true);
    const quadBounds = computeBounds({ meshes: [quad] });
    assertNear(quadBounds.min, [0, 1, 3], 1e-5, 'Quad bounds.min');
    assertNear(quadBounds.max, [1, 3, 3], 1e-5, 'Quad bounds.max');

    // Material binding + UsdPreviewSurface / UsdUVTexture graph.
    const paint = model.materials.Paint;
    assert.ok(paint);
    assert.equal(paint.name, 'Paint');
    assert.equal(paint.shaderId, 'UsdPreviewSurface');
    assertNear([paint.diffuse.x, paint.diffuse.y, paint.diffuse.z], [0.18, 0.18, 0.18], 1e-6, 'Paint diffuse fallback');
    assertNear([paint.roughness, paint.metallic, paint.opacity, paint.ior], [0.35, 0.15, 1, 1.45], 1e-5, 'Paint PBR scalars');
    assert.equal(paint.useSpecularWorkflow, false);
    assertNear([paint.emissive.x, paint.emissive.y, paint.emissive.z], [0.02, 0.01, 0], 1e-6, 'Paint emissive');
    assert.ok(paint.diffuseMap);
    assert.equal(paint.diffuseMap.file, 'textures/albedo.png');
    assert.equal(paint.diffuseMap.options.colorspace, 'sRGB');
    assert.equal(paint.diffuseMap.options.wrapModeU, 'repeat');
    assert.equal(paint.diffuseMap.options.wrapModeV, 'clamp');
    assert.equal(paint.textures.length, 1);
    assert.equal(paint.textures[0], paint.diffuseMap);

    // FaceVarying primvar indices: 4 distinct UV values indexed by 6 corners.
    const indexed = meshAt(model, '/World/Group/IndexedUV');
    assert.equal(indexed.faces.length, 2);
    assert.deepEqual(indexed.faces.map(f => Array.from(f.vertexIndices)), [[0, 1, 2], [0, 2, 3]]);
    assert.deepEqual(indexed.faces.map(f => Array.from(f.textureIndices)), [[0, 1, 2], [3, 4, 5]]);
    assert.deepEqual(indexed.faces.map(f => faceUVs(indexed, f)), [
        [[0, 0], [0.25, 0], [0.25, 0.25]],
        [[0, 0], [0.25, 0.25], [0, 0.25]]
    ]);
    assert.equal(indexed.textureCoordinates.length, 12);
    assert.equal(indexed.colors, undefined);
    assert.equal(indexed.faces[0].material, undefined);
    // No authored normals => flat face normals, one normal per face.
    assertNear(Array.from(indexed.normals), [0, 0, 1, 0, 0, 1], 1e-6, 'IndexedUV flat normals');
    assert.deepEqual(indexed.faces.map(f => Array.from(f.normalIndices)), [[0, 0, 0], [1, 1, 1]]);
    assert.equal(model.metadata.meshes.find(m => m.path === '/World/Group/IndexedUV').normals, 'generated-flat');

    // matrix4d transform node.
    const matrixNode = nodeAt(model, '/World/MatrixNode');
    assertNear(Array.from(matrixNode.worldTransform), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 4, 5, 6, 1], 1e-6, 'MatrixNode');
    const tri = meshAt(model, '/World/MatrixNode/Triangle');
    assertNear(vertexGroups(tri), [[4, 5, 6, 1], [5, 5, 6, 1], [4, 6, 6, 1]], 1e-6, 'Triangle verts');
    // leftHanded flips winding and generated flat normal.
    assert.deepEqual(Array.from(tri.faces[0].vertexIndices), [2, 1, 0]);
    assert.equal(tri.orientation, 'leftHanded');
    assertNear(Array.from(tri.normals), [0, 0, -1], 1e-6, 'Triangle leftHanded normal');

    // timeSamples: default uses the first sample; explicit time is evaluated.
    assertNear(vertexGroups(meshAt(model, '/World/Animated/AnimTriangle'))[0], [0, 0, 0, 1], 1e-6, 'animated default');
    const at5 = loader.parse(readText('scene.usda'), { time: 5 });
    assertNear(vertexGroups(meshAt(at5, '/World/Animated/AnimTriangle'))[0], [5, 0, 0, 1], 1e-5, 'animated time=5');
    const at10 = loader.parse(readText('scene.usda'), { timeCode: 10 });
    assertNear(vertexGroups(meshAt(at10, '/World/Animated/AnimTriangle'))[0], [10, 0, 0, 1], 1e-5, 'animated time=10');
    assertNear(Array.from(nodeAt(at10, '/World/Animated/AnimTriangle').worldTransform), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 0, 0, 1], 1e-5, 'animated node world');
}

// ---------------------------------------------------------------------------
// 2. USDA parser edge cases: comments, escaped/dotted names, class+inherits,
//    selected variant, invert pivot, resetXformStack, orient, time samples.
// ---------------------------------------------------------------------------
const edgeUsda = String.raw`#usda 1.0
(
    doc = "edge fixture" /* inline block comment */
    defaultPrim = "Root"
    upAxis = "Y"
    metersPerUnit = 1
    customLayerData = {
        string author = "usd-dev"
        int revision = 3
    }
)
// line comment
class "_Base"
{
    def Mesh "BaseMesh"
    {
        int[] faceVertexCounts = [3]
        int[] faceVertexIndices = [0, 1, 2]
        point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
        uniform token subdivisionScheme = "none"
    }
}
def Xform "Root"
{
    def Xform "Inherited" ( inherits = </_Base> )
    {
        double3 xformOp:translate = (0, 0, 2)
        uniform token[] xformOpOrder = ["xformOp:translate"]
    }
    def Xform "Variants" (
        variantSets = ["look"]
        variants = { string look = "hi" }
    )
    {
        variantSet "look" = {
            "hi" {
                double3 xformOp:translate = (3, 0, 0)
                uniform token[] xformOpOrder = ["xformOp:translate"]
                def Mesh "VarMesh"
                {
                    int[] faceVertexCounts = [3]
                    int[] faceVertexIndices = [0, 1, 2]
                    point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
                    uniform token subdivisionScheme = "none"
                }
            }
            "lo" {
                double3 xformOp:translate = (-3, 0, 0)
                uniform token[] xformOpOrder = ["xformOp:translate"]
            }
        }
        def Mesh "OwnMesh"
        {
            int[] faceVertexCounts = [3]
            int[] faceVertexIndices = [0, 1, 2]
            point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
            uniform token subdivisionScheme = "none"
        }
    }
    def Xform "Pivot"
    {
        double3 xformOp:translate = (1, 0, 0)
        double3 xformOp:translate:pivot = (2, 0, 0)
        float3 xformOp:rotateZ = (90)
        uniform token[] xformOpOrder = [
            "xformOp:translate",
            "xformOp:translate:pivot",
            "xformOp:rotateZ",
            "!invert!xformOp:translate:pivot"
        ]
        def Mesh "M"
        {
            int[] faceVertexCounts = [3]
            int[] faceVertexIndices = [0, 1, 2]
            point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
            uniform token subdivisionScheme = "none"
        }
    }
    def Xform "ResetMe"
    {
        uniform token[] xformOpOrder = ["!resetXformStack!", "xformOp:translate"]
        double3 xformOp:translate = (7, 0, 0)
        def Xform "Quat"
        {
            quatd xformOp:orient = (0.7071067811865476, 0, 0, 0.7071067811865476)
            uniform token[] xformOpOrder = ["xformOp:orient"]
            def Mesh "QM"
            {
                int[] faceVertexCounts = [3]
                int[] faceVertexIndices = [0, 1, 2]
                point3f[] points = [(1, 0, 0), (0, 1, 0), (0, 0, 1)]
                uniform token subdivisionScheme = "none"
            }
        }
    }
    def Xform "Animated"
    {
        double3 xformOp:translate.timeSamples = {
            0: (0, 0, 0),
            10: (10, 0, 0),
            20: (15, 0, 0),
        }
        uniform token[] xformOpOrder = ["xformOp:translate"]
        def Mesh "T"
        {
            int[] faceVertexCounts = [3]
            int[] faceVertexIndices = [0, 1, 2]
            point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
            uniform token subdivisionScheme = "none"
        }
    }
    def Xform "Escaped.Name:Part"
    {
        double3 xformOp:translate = (0, 4, 0)
        uniform token[] xformOpOrder = ["xformOp:translate"]
        def Mesh "Mesh.With\"Quote"
        {
            int[] faceVertexCounts = [3]
            int[] faceVertexIndices = [0, 1, 2]
            point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
            uniform token subdivisionScheme = "none"
        }
    }
}
def Xform "Outside"
{
    def Mesh "OutsideMesh"
    {
        int[] faceVertexCounts = [3]
        int[] faceVertexIndices = [0, 1, 2]
        point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
    }
}
`;
{
    const model = loader.parse(edgeUsda, { name: 'edge' });
    assertModelContract(model, 'edge');
    assert.equal(model.name, 'edge', 'options.name 应覆盖模型名');
    assert.equal(model.metadata.defaultPrim, 'Root');
    assert.deepEqual(model.metadata.layerMetadata.customLayerData, { author: 'usd-dev', revision: 3 });
    assert.deepEqual(model.meshes.map(m => m.name).sort(), [
        'BaseMesh', 'M', 'Mesh.With"Quote', 'OwnMesh', 'QM', 'T', 'VarMesh'
    ]);
    // class prim and prim outside defaultPrim are not instantiated.
    assert.equal(model.nodes.some(n => n.id?.startsWith('/_Base')), false);
    assert.equal(model.nodes.some(n => n.id?.startsWith('/Outside')), false);
    assert.equal(model.nodes.some(n => n.id === '/Root/Escaped.Name:Part/Mesh.With"Quote'), true);

    // inherits class arc
    assertNear(vertexGroups(meshAt(model, '/Root/Inherited/BaseMesh'))[0], [0, 0, 2, 1], 1e-6, 'inherited');
    // selected variant ("hi" => +3) applies to both variant children and local children.
    assertNear(vertexGroups(meshAt(model, '/Root/Variants/VarMesh'))[0], [3, 0, 0, 1], 1e-6, 'variant VarMesh');
    assertNear(vertexGroups(meshAt(model, '/Root/Variants/OwnMesh'))[0], [3, 0, 0, 1], 1e-6, 'variant OwnMesh');
    // pivot + !invert!
    const pivot = meshAt(model, '/Root/Pivot/M');
    assertNear(vertexGroups(pivot), [[3, -2, 0, 1], [3, -1, 0, 1], [2, -2, 0, 1]], 1e-5, 'pivot vertices');
    // !resetXformStack! ignores ancestors; orient quaternion rotates local X to +Y.
    assertNear(Array.from(nodeAt(model, '/Root/ResetMe').worldTransform), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 7, 0, 0, 1], 1e-5, 'ResetMe');
    assertNear(vertexGroups(meshAt(model, '/Root/ResetMe/Quat/QM')), [[7, 1, 0, 1], [6, 0, 0, 1], [7, 0, 1, 1]], 1e-5, 'Quat');
    // escaped prim name + transform
    assertNear(vertexGroups(meshAt(model, '/Root/Escaped.Name:Part/Mesh.With"Quote'))[0], [0, 4, 0, 1], 1e-6, 'escaped');

    // timeSamples: default = first sample, explicit time = interpolated sample.
    const T0 = meshAt(model, '/Root/Animated/T');
    const T5 = meshAt(loader.parse(edgeUsda, { time: 5 }), '/Root/Animated/T');
    const T12 = meshAt(loader.parse(edgeUsda, { usdTime: 12.5 }), '/Root/Animated/T');
    assertNear(vertexGroups(T0)[0], [0, 0, 0, 1], 1e-6, 'time default');
    assertNear(vertexGroups(T5)[0], [5, 0, 0, 1], 1e-6, 'time 5');
    assertNear(vertexGroups(T12)[0], [11.25, 0, 0, 1], 1e-6, 'time 12.5');
}

// xformOpOrder order semantics + over compositing + vertex-indexed UV +
// uniform displayColor + faceVarying normals + polygon retention.
{
    const usda = String.raw`#usda 1.0
(
    defaultPrim = "Stage"
)
def Xform "Stage"
{
    def Xform "OrderTS"
    {
        double3 xformOp:translate = (1, 0, 0)
        double3 xformOp:scale = (2, 2, 2)
        uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:scale"]
        def Mesh "P"
        {
            int[] faceVertexCounts = [3]
            int[] faceVertexIndices = [0, 1, 2]
            point3f[] points = [(1, 0, 0), (0, 1, 0), (0, 0, 1)]
            uniform token subdivisionScheme = "none"
        }
    }
    def Xform "OrderST"
    {
        double3 xformOp:translate = (1, 0, 0)
        double3 xformOp:scale = (2, 2, 2)
        uniform token[] xformOpOrder = ["xformOp:scale", "xformOp:translate"]
        def Mesh "P"
        {
            int[] faceVertexCounts = [3]
            int[] faceVertexIndices = [0, 1, 2]
            point3f[] points = [(1, 0, 0), (0, 1, 0), (0, 0, 1)]
            uniform token subdivisionScheme = "none"
        }
    }
    def Xform "OverBase"
    {
        double3 xformOp:translate = (1, 0, 0)
        uniform token[] xformOpOrder = ["xformOp:translate"]
        def Mesh "Tri"
        {
            int[] faceVertexCounts = [3]
            int[] faceVertexIndices = [0, 1, 2]
            point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
            uniform token subdivisionScheme = "none"
        }
    }
    over "OverBase"
    {
        double3 xformOp:translate = (2, 0, 0)
        uniform token[] xformOpOrder = ["xformOp:translate"]
    }
    def Mesh "Polys"
    {
        int[] faceVertexCounts = [5, 3]
        int[] faceVertexIndices = [0, 1, 2, 3, 4, 5, 6, 7]
        point3f[] points = [(0,0,0), (2,0,0), (2,2,0), (1,1,0), (0,2,0), (0,0,0), (1,0,0), (0,1,0)]
        texCoord2f[] primvars:st = [(0,0), (1,0), (1,1), (0,1)] (
            interpolation = "vertex"
        )
        int[] primvars:st:indices = [0, 1, 2, 3, 0, 1, 2, 3]
        normal3f[] primvars:normals = [(0,0,1), (0,0,1), (0,0,1), (0,0,1), (0,0,1), (0,0,-1), (0,0,-1), (0,0,-1)] (
            interpolation = "faceVarying"
        )
        color3f[] primvars:displayColor = [(1,0,0), (0,1,0)] (
            interpolation = "uniform"
        )
        uniform token subdivisionScheme = "polygonal"
    }
    def Mesh "DefaultSubdiv"
    {
        int[] faceVertexCounts = [3]
        int[] faceVertexIndices = [0, 1, 2]
        point3f[] points = [(0,0,0), (1,0,0), (0,1,0)]
    }
}`;
    const model = loader.parse(usda);
    assertModelContract(model, 'xform/polys');
    // Order [translate, scale] applies scale first, then translate => (3,0,0).
    assertNear(vertexGroups(meshAt(model, '/Stage/OrderTS/P'))[0], [3, 0, 0, 1], 1e-6, 'translate→scale');
    // Order [scale, translate] applies translate first, then scale => (4,0,0).
    assertNear(vertexGroups(meshAt(model, '/Stage/OrderST/P'))[0], [4, 0, 0, 1], 1e-6, 'scale→translate');
    // A standalone over is not instantiated, but it overrides the preceding def.
    assertNear(vertexGroups(meshAt(model, '/Stage/OverBase/Tri'))[0], [2, 0, 0, 1], 1e-6, 'over override');
    assert.equal(model.meshes.filter(m => m.name === 'Tri').length, 1);

    const polys = meshAt(model, '/Stage/Polys');
    assert.deepEqual(polys.faces.map(f => Array.from(f.vertexIndices)), [
        [0, 1, 2, 3, 4], [5, 6, 7]
    ]);
    assert.equal(polys.subdivisionScheme, 'polygonal');
    assert.equal(polys.subdivisionApplied, true);
    // Indexed vertex UV: points 0..4 -> uv values [0,1,2,3,0]; points 5..7 -> [1,2,3].
    assert.deepEqual(polys.faces.map(f => faceUVs(polys, f)), [
        [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]],
        [[1, 0], [1, 1], [0, 1]]
    ]);
    // faceVarying normals: one authored value per face corner.
    assert.deepEqual(polys.faces.map(f => Array.from(f.normalIndices)), [
        [0, 1, 2, 3, 4], [5, 6, 7]
    ]);
    assertNear(Array.from(polys.normals), [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, -1, 0, 0, -1, 0, 0, -1], 1e-6, 'primvars:normals');
    // Uniform displayColor => same face color for every corner; no binding
    // => mesh.colors + displayColor_N materials.
    assert.deepEqual(polys.faces.map(f => Array.from(f.colorIndices)), [
        [0, 1, 2, 3, 4], [5, 6, 7]
    ]);
    assertNear(indexedArray(polys.colors, polys.faces[0].colorIndices, 3), [1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0], 1e-6, 'uniform colors face 0');
    assertNear(indexedArray(polys.colors, polys.faces[1].colorIndices, 3), [0, 1, 0, 0, 1, 0, 0, 1, 0], 1e-6, 'uniform colors face 1');
    assert.ok(polys.faces[0].material);
    assert.ok(polys.faces[1].material);
    assert.notEqual(polys.faces[0].material, polys.faces[1].material);
    assert.ok(model.materials[polys.faces[0].material]);
    assert.ok(model.materials[polys.faces[1].material]);
    assertNear([model.materials[polys.faces[0].material].diffuse.x, model.materials[polys.faces[0].material].diffuse.y, model.materials[polys.faces[0].material].diffuse.z], [1, 0, 0], 1e-6, 'red display material');
    assert.ok(model.metadata.limitations.some(line => line.includes('displayColor')));

    // Omitted subdivisionScheme means catmullClark: evaluate one CC level.
    const defaultSubdiv = meshAt(model, '/Stage/DefaultSubdiv');
    assert.equal(defaultSubdiv.subdivisionScheme, 'catmullClark');
    assert.equal(defaultSubdiv.subdivisionApplied, true);
    assert.equal(defaultSubdiv.faces.length, 3);
    assert.equal(defaultSubdiv.faces[0].vertexIndices.length, 4);
    assert.equal(defaultSubdiv.vertices.length, 7 * 4);
    assert.ok(!model.metadata.limitations.some(line => line.includes('Catmull-Clark') && line.includes('/Stage/DefaultSubdiv')));

    // Both default and timeSamples authored: default time uses the default
    // value; a requested time uses the time-sampled value. Also exercises
    // material:binding:collection basic relationship resolution.
    const bothUsda = String.raw`#usda 1.0
(
    defaultPrim = "Root"
    metersPerUnit = 1
    upAxis = "Y"
)
def Xform "Root"
{
    double3 xformOp:translate = (1, 0, 0)
    double3 xformOp:translate.timeSamples = {
        0: (0, 0, 0),
        10: (10, 0, 0),
    }
    uniform token[] xformOpOrder = ["xformOp:translate"]
    def Mesh "M" (
        prepend apiSchemas = ["MaterialBindingAPI", "CollectionAPI:materialBind:all"]
    )
    {
        int[] faceVertexCounts = [3]
        int[] faceVertexIndices = [0, 1, 2]
        point3f[] points = [(0,0,0), (1,0,0), (0,1,0)]
        uniform token subdivisionScheme = "none"
        rel material:binding:collection:all = [</Root/M.collection:materialBind:all>, </Root/Mat>]
        rel collection:materialBind:all:includes = [</Root/M>]
    }
    def Material "Mat"
    {
        token outputs:surface.connect = </Root/Mat/S.outputs:surface>
        def Shader "S"
        {
            uniform token info:id = "UsdPreviewSurface"
            color3f inputs:diffuseColor = (0.25, 0.5, 0.75)
            float inputs:roughness = 0.2
            token outputs:surface
        }
    }
}`;
    const bothDefault = loader.parse(bothUsda);
    const bothAt10 = loader.parse(bothUsda, { time: 10 });
    const bothMeshDefault = meshAt(bothDefault, '/Root/M');
    const bothMeshAt10 = meshAt(bothAt10, '/Root/M');
    assertNear(vertexGroups(bothMeshDefault)[0], [1, 0, 0, 1], 1e-6, 'default value wins at default time');
    assertNear(vertexGroups(bothMeshAt10)[0], [10, 0, 0, 1], 1e-6, 'timeSamples win at requested time');
    assert.equal(bothMeshDefault.faces[0].material, 'Mat');
    assertNear([
        bothDefault.materials.Mat.diffuse.x,
        bothDefault.materials.Mat.diffuse.y,
        bothDefault.materials.Mat.diffuse.z
    ], [0.25, 0.5, 0.75], 1e-6, 'collection-bound material diffuse');
}

// ---------------------------------------------------------------------------
// 3. USDC Crate: same scene as USDA + compressed arrays fixture.
// ---------------------------------------------------------------------------
{
    const usda = loader.parse(readText('scene.usda'));
    const usdc = loader.parse(readBytes('scene.usdc'));
    assertModelContract(usdc, 'scene.usdc');
    assert.equal(usdc.format, 'usd');
    assert.equal(usdc.metadata.encoding, 'usdc');
    assert.equal(usdc.metadata.version, '0.8.0');
    assert.equal(usdc.metadata.upAxis, usda.metadata.upAxis);
    assert.equal(usdc.metadata.metersPerUnit, usda.metadata.metersPerUnit);
    assert.equal(usdc.metadata.timeCodesPerSecond, usda.metadata.timeCodesPerSecond);
    assert.equal(usdc.metadata.startTimeCode, 0);
    assert.equal(usdc.metadata.endTimeCode, 10);
    assert.equal(usdc.metadata.defaultPrim, 'World');
    assert.deepEqual(usdc.metadata.layerMetadata.customLayerData, { author: 'usd-dev', revision: 2 });
    assert.deepEqual(usdc.metadata.limitations, []);

    assert.equal(usdc.meshes.length, usda.meshes.length);
    for (const primPath of ['/World/Group/Quad', '/World/Group/IndexedUV', '/World/MatrixNode/Triangle', '/World/Animated/AnimTriangle']) {
        assertMeshEqual(meshAt(usda, primPath), meshAt(usdc, primPath), 1e-4, `usdc:${primPath}`);
        assertNear(
            Array.from(nodeAt(usda, primPath).worldTransform),
            Array.from(nodeAt(usdc, primPath).worldTransform),
            1e-4,
            `usdc node world ${primPath}`
        );
        assertNear(
            Array.from(nodeAt(usda, primPath).localTransform),
            Array.from(nodeAt(usdc, primPath).localTransform),
            1e-4,
            `usdc node local ${primPath}`
        );
    }
    // Material parity.
    const mp = usdc.materials.Paint;
    assert.ok(mp);
    assertNear([mp.roughness, mp.metallic, mp.opacity, mp.ior], [0.35, 0.15, 1, 1.45], 1e-5, 'usdc Paint scalars');
    assertNear([mp.emissive.x, mp.emissive.y, mp.emissive.z], [0.02, 0.01, 0], 1e-5, 'usdc Paint emissive');
    assert.equal(mp.diffuseMap.file, usda.materials.Paint.diffuseMap.file);
    assert.equal(mp.diffuseMap.options.colorspace, 'sRGB');
    assert.equal(usdc.meshes.find(m => m.name === 'Quad').faces[0].material, 'Paint');

    // Explicit time sample in Crate.
    const usdcAt10 = loader.parse(readBytes('scene.usdc'), { time: 10 });
    assertNear(vertexGroups(meshAt(usdcAt10, '/World/Animated/AnimTriangle'))[0], [10, 0, 0, 1], 1e-5, 'usdc time 10');

    // Compressed arrays: int/int64 compression, compressed integral float ('i')
    // and LUT ('t') encodings are all generated by usdcat in this fixture.
    const cu = loader.parse(readText('compressed.usda'));
    const cc = loader.parse(readBytes('compressed.usdc'));
    assertModelContract(cc, 'compressed.usdc');
    assert.equal(cc.metadata.encoding, 'usdc');
    assert.equal(cu.meshes.length, 1);
    assert.equal(cc.meshes.length, 1);
    const denseA = cu.meshes[0], denseB = cc.meshes[0];
    assert.equal(denseB.faces.length, 32);
    assert.equal(denseB.vertices.length, 25 * 4);
    assert.equal(denseB.textureCoordinates.length, 96 * 2);
    assert.equal(denseB.colors.length, 96 * 3);
    assertMeshEqual(denseA, denseB, 1e-5, 'compressed Dense');
    assert.deepEqual(Object.keys(cc.materials).sort(), Object.keys(cu.materials).sort());
    assert.equal(Object.keys(cc.materials).length, 16);
    for (const face of denseB.faces) {
        assert.ok(face.material && cc.materials[face.material]);
    }
    assert.ok(cc.metadata.limitations.some(line => line.includes('displayColor')));

    // Synthetic Crate 0.8 fixture validated by Apple usdchecker/usdcat:
    // exercises scalar compressed float arrays with both 't' (LUT:
    // primvars:displayOpacity) and 'i' (integral float stream: lodBias).
    const synth = loader.parse(readBytes('synthetic-compressed.usdc'));
    assertModelContract(synth, 'synthetic-compressed.usdc');
    assert.equal(synth.metadata.encoding, 'usdc');
    assert.equal(synth.metadata.version, '0.8.0');
    assert.equal(synth.metadata.defaultPrim, 'Dense');
    assert.equal(synth.metadata.upAxis, 'Y');
    assert.equal(synth.metadata.metersPerUnit, 1);
    assert.equal(synth.meshes.length, 1);
    const synthMesh = synth.meshes[0];
    assert.equal(synthMesh.name, 'Dense');
    assert.equal(synthMesh.faces.length, 16);
    assert.equal(synthMesh.vertices.length, 16 * 4);
    assert.equal(synthMesh.subdivisionScheme, 'none');
    assert.deepEqual(Array.from(synthMesh.faces[0].vertexIndices), [0, 1, 5]);
    assert.equal(synthMesh.colorAlphas.length, 48);
    const synthOpacity = [0.25, 0.5, 0.75, 1, 1, 0.75, 0.5, 0.25, 0.25, 0.75, 0.5, 1, 0.5, 1, 0.75, 0.25];
    let alphaCursor = 0;
    for (const face of synthMesh.faces) {
        for (const vi of face.vertexIndices) {
            assertNear(synthMesh.colorAlphas[alphaCursor++], synthOpacity[vi], 1e-6, `synthetic compressed opacity[${alphaCursor - 1}]`);
        }
    }
    assert.equal(alphaCursor, 48);
    assert.equal(Object.keys(synth.materials).length, 4);
    for (const face of synthMesh.faces) assert.ok(synth.materials[face.material]);
    assert.deepEqual(computeBounds(synth), { min: [0, 0, 0], max: [1.5, 1.5, 0] });
}

// ---------------------------------------------------------------------------
// 4. USDZ packages: memory parse + load via mock fetch / resources /
//    resourceLoader; USDA and USDC root layers; embedded textures.
// ---------------------------------------------------------------------------
{
    const usdzBytes = readBytes('scene.usdz');
    const expectedPng = readBytes('textures/albedo.png');
    const usda = loader.parse(readText('scene.usda'));

    const memory = loader.parse(usdzBytes);
    assertModelContract(memory, 'scene.usdz');
    assert.equal(memory.format, 'usd');
    assert.equal(memory.metadata.encoding, 'usdz');
    assert.equal(memory.metadata.usdz.rootLayer, 'scene.usda');
    assert.equal(memory.metadata.usdz.mimetype, 'model/vnd.usdz+zip');
    assert.ok(memory.metadata.usdz.files.includes('textures/albedo.png'));
    assert.ok(memory.materials.Paint.diffuseMap.embeddedContent instanceof Uint8Array);
    assert.deepEqual(Array.from(memory.materials.Paint.diffuseMap.embeddedContent), Array.from(expectedPng));
    for (const primPath of ['/World/Group/Quad', '/World/Group/IndexedUV', '/World/MatrixNode/Triangle']) {
        assertMeshEqual(meshAt(usda, primPath), meshAt(memory, primPath), 1e-6, `usdz:${primPath}`);
    }

    // USDZ whose root layer is binary USDC.
    const usdcZip = loader.parse(readBytes('scene_usdc.usdz'));
    assertModelContract(usdcZip, 'scene_usdc.usdz');
    assert.equal(usdcZip.metadata.encoding, 'usdz');
    assert.equal(usdcZip.metadata.usdz.rootLayer, 'scene.usdc');
    assert.deepEqual(Array.from(usdcZip.materials.Paint.diffuseMap.embeddedContent), Array.from(expectedPng));
    assertMeshEqual(meshAt(usda, '/World/Group/Quad'), meshAt(usdcZip, '/World/Group/Quad'), 1e-4, 'usdc usdz Quad');

    // load() via mock fetch and signal passthrough.
    const calls = [];
    const controller = new AbortController();
    const fetched = await loader.load('https://assets.test/usd/scene.usdz', {
        fetch: makeMockFetch(calls, controller.signal),
        signal: controller.signal
    });
    assert.equal(fetched.metadata.encoding, 'usdz');
    assert.equal(fetched.metadata.usdz.rootLayer, 'scene.usda');
    assert.equal(calls.length, 1, 'USDZ 内部纹理/层不应触发额外 fetch');
    assert.equal(calls[0].url, 'https://assets.test/usd/scene.usdz');
    assert.deepEqual(Array.from(fetched.materials.Paint.diffuseMap.embeddedContent), Array.from(expectedPng));
    assertNear(vertexGroups(meshAt(fetched, '/World/Group/Quad'))[0], [1, 1, 3, 1], 1e-5, 'fetched Quad');

    // load() via in-memory resources (no fetch).
    const byResources = await loader.load('memory://assets/scene.usdz', {
        resources: { 'memory://assets/scene.usdz': usdzBytes },
        name: 'FromResources'
    });
    assert.equal(byResources.name, 'FromResources');
    assert.equal(byResources.metadata.encoding, 'usdz');
    assert.deepEqual(Array.from(byResources.materials.Paint.diffuseMap.embeddedContent), Array.from(expectedPng));

    // load() via async resourceLoader.
    const loaderCalls = [];
    const byLoader = await loader.load('memory://assets/scene.usdz', {
        resourceLoader: async (uri, context) => {
            loaderCalls.push([uri, context]);
            if (uri === 'memory://assets/scene.usdz') return usdzBytes;
            return null;
        }
    });
    assert.equal(byLoader.metadata.encoding, 'usdz');
    assert.equal(loaderCalls.length, 1);
    assert.equal(loaderCalls[0][0], 'memory://assets/scene.usdz');
    assert.equal(loaderCalls[0][1].binary, true);

    // Textures are resolved relative to baseUrl during parse/load.
    const pngBytes = readBytes('textures/albedo.png');
    const resolvedParse = loader.parse(readText('scene.usda'), {
        baseUrl: 'https://assets.test/usd/scene.usda',
        resources: { 'textures/albedo.png': pngBytes }
    });
    assert.equal(resolvedParse.materials.Paint.diffuseMap.file, 'https://assets.test/usd/textures/albedo.png');
    assert.deepEqual(Array.from(resolvedParse.materials.Paint.diffuseMap.embeddedContent), Array.from(pngBytes));

    const calls2 = [];
    const fetchedScene = await loader.load('https://assets.test/usd/scene.usda', {
        fetch: makeMockFetch(calls2)
    });
    assert.equal(fetchedScene.metadata.encoding, 'usda');
    assert.equal(fetchedScene.materials.Paint.diffuseMap.file, 'https://assets.test/usd/textures/albedo.png');
    assert.equal(fetchedScene.materials.Paint.diffuseMap.embeddedContent, undefined, '外部纹理使用 externalContent');
    assert.deepEqual(Array.from(fetchedScene.materials.Paint.diffuseMap.externalContent), Array.from(pngBytes));
    assert.deepEqual(calls2.map(call => call.url), [
        'https://assets.test/usd/scene.usda',
        'https://assets.test/usd/textures/albedo.png'
    ]);

    // `.usd` extension inside USDZ is content-detected (here a text layer).
    const usdNamedZip = makeStoredZip({
        mimetype: 'model/vnd.usdz+zip',
        'scene.usd': '#usda 1.0\ndef Xform "Root" { def Mesh "M" { int[] faceVertexCounts=[3] int[] faceVertexIndices=[0,1,2] point3f[] points=[(0,0,0),(1,0,0),(0,1,0)] uniform token subdivisionScheme="none" } }\n'
    });
    const usdNamed = loader.parse(usdNamedZip);
    assert.equal(usdNamed.metadata.encoding, 'usdz');
    assert.equal(usdNamed.metadata.usdz.rootLayer, 'scene.usd');
    assert.equal(usdNamed.meshes.length, 1);
    const binaryNamedZip = makeStoredZip({
        mimetype: 'model/vnd.usdz+zip',
        'scene.usd': readBytes('scene.usdc')
    });
    const binaryNamed = loader.parse(binaryNamedZip);
    assert.equal(binaryNamed.metadata.encoding, 'usdz');
    assert.equal(binaryNamed.metadata.usdz.rootLayer, 'scene.usd');
    assert.equal(binaryNamed.meshes.length, 4);
}

// ---------------------------------------------------------------------------
// 5. References, defaultPrim, external layer resolution, instances/clones.
// ---------------------------------------------------------------------------
{
    const refPartText = readText('ref_part.usda');
    // parse() synchronous external reference via resources.
    const parsed = loader.parse(readText('ref_scene.usda'), {
        resources: { 'ref_part.usda': refPartText }
    });
    assertModelContract(parsed, 'ref_scene.usda');
    assert.equal(parsed.metadata.encoding, 'usda');
    assert.equal(parsed.metadata.defaultPrim, 'Root');
    assert.equal(parsed.metadata.upAxis, 'Y');
    assert.equal(parsed.metadata.metersPerUnit, 1);
    assert.deepEqual(parsed.meshes.map(m => m.name), ['Tri', 'Tri', 'LocalTri', 'LocalTri']);
    const instA = meshAt(parsed, '/Root/InstA/Offset/Tri');
    const instB = meshAt(parsed, '/Root/InstB/Offset/Tri');
    const templateMesh = meshAt(parsed, '/Root/Template/LocalTri');
    const localRef = meshAt(parsed, '/Root/LocalRef/LocalTri');
    assertNear(vertexGroups(instA), [[2, 10, 0, 1], [3, 10, 0, 1], [2, 11, 0, 1]], 1e-6, 'InstA ref mesh');
    // InstB references @ref_part.usda@ without a prim path => defaultPrim "Part".
    assertNear(vertexGroups(instB), [[2, 20, 0, 1], [3, 20, 0, 1], [2, 21, 0, 1]], 1e-6, 'InstB defaultPrim mesh');
    assertNear(vertexGroups(templateMesh), [[0, 0, 5, 1], [2, 0, 5, 1], [0, 2, 5, 1]], 1e-6, 'Template mesh');
    // LocalRef overrides Template's xformOp:translate opinion (same attribute
    // on the composed prim), so only (5,0,0) applies.
    assertNear(vertexGroups(localRef), [[5, 0, 0, 1], [7, 0, 0, 1], [5, 2, 0, 1]], 1e-6, 'LocalRef internal reference');
    assert.notStrictEqual(instA.vertices, instB.vertices, '多实例 Mesh 数组必须隔离');
    assert.notStrictEqual(instA.faces[0].vertexIndices, instB.faces[0].vertexIndices);
    assert.notStrictEqual(templateMesh.vertices, localRef.vertices);
    assertNear(Array.from(nodeAt(parsed, '/Root/InstA/Offset').worldTransform), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 10, 0, 1], 1e-6, 'Offset world');
    assert.equal(nodeAt(parsed, '/Root/InstA/Offset/Tri').meshWorldTransform[13], 10);

    // parse() via resolveResource callback.
    const resolveCalls = [];
    const viaResolver = loader.parse(readText('ref_scene.usda'), {
        baseUrl: 'https://assets.test/usd/ref_scene.usda',
        resolveResource: (uri, context) => {
            resolveCalls.push([uri, context]);
            if (uri === 'ref_part.usda') return refPartText;
            return null;
        }
    });
    assert.equal(viaResolver.meshes.length, 4);
    assert.ok(resolveCalls.some(([uri]) => uri === 'ref_part.usda'));

    // USDC reference fixture matches USDA reference fixture.
    const parsedUsdc = loader.parse(readBytes('ref_scene.usdc'), {
        resources: { 'ref_part.usda': refPartText }
    });
    assert.equal(parsedUsdc.metadata.encoding, 'usdc');
    assert.deepEqual(parsedUsdc.meshes.map(m => m.name).sort(), parsed.meshes.map(m => m.name).sort());
    for (const p of ['/Root/InstA/Offset/Tri', '/Root/InstB/Offset/Tri', '/Root/Template/LocalTri', '/Root/LocalRef/LocalTri']) {
        assertMeshEqual(meshAt(parsed, p), meshAt(parsedUsdc, p), 1e-4, `usdc ref ${p}`);
    }

    // External reference whose target layer is binary USDC.
    const refToUsdc = String.raw`#usda 1.0
(
    defaultPrim = "Root"
)
def Xform "Root"
{
    def Xform "Inst" (
        prepend references = @ref_part.usdc@</Part>
    )
    {
        double3 xformOp:translate = (0, 5, 0)
        uniform token[] xformOpOrder = ["xformOp:translate"]
    }
}`;
    const usdcTarget = loader.parse(refToUsdc, {
        resources: { 'ref_part.usdc': readBytes('ref_part.usdc') }
    });
    assertNear(vertexGroups(meshAt(usdcTarget, '/Root/Inst/Offset/Tri'))[0], [2, 5, 0, 1], 1e-6, 'external USDC layer reference');

    // USDZ package with external layer refs inside the archive (memory + load).
    const refZipBytes = readBytes('ref_scene.usdz');
    const refZip = loader.parse(refZipBytes);
    assert.equal(refZip.metadata.encoding, 'usdz');
    assert.equal(refZip.metadata.usdz.rootLayer, 'ref_scene.usda');
    assert.equal(refZip.meshes.length, 4);
    assertNear(vertexGroups(meshAt(refZip, '/Root/InstA/Offset/Tri'))[0], [2, 10, 0, 1], 1e-6, 'ref usdz InstA');
    const refFetchCalls = [];
    const refLoaded = await loader.load('https://assets.test/usd/ref_scene.usdz', {
        fetch: makeMockFetch(refFetchCalls)
    });
    assert.equal(refFetchCalls.length, 1, 'ref_scene.usdz 内 layer 引用应从 zip 内部解析');
    assert.equal(refLoaded.meshes.length, 4);

    // load() external .usda and .usdc layers through mock fetch.
    const extCalls = [];
    const loadedUsda = await loader.load('https://assets.test/usd/ref_scene.usda', {
        fetch: makeMockFetch(extCalls)
    });
    assert.deepEqual(extCalls.map(c => c.url), [
        'https://assets.test/usd/ref_scene.usda',
        'https://assets.test/usd/ref_part.usda'
    ]);
    assertNear(vertexGroups(meshAt(loadedUsda, '/Root/InstB/Offset/Tri'))[0], [2, 20, 0, 1], 1e-6, 'load ref usda');
    assert.equal(loadedUsda.metadata.encoding, 'usda');

    const extCalls2 = [];
    const loadedUsdc = await loader.load('https://assets.test/usd/ref_scene.usdc', {
        fetch: makeMockFetch(extCalls2)
    });
    assert.equal(loadedUsdc.metadata.encoding, 'usdc');
    assert.deepEqual(extCalls2.map(c => c.url), [
        'https://assets.test/usd/ref_scene.usdc',
        'https://assets.test/usd/ref_part.usda'
    ]);

    // load() via resourceLoader for relative external layer.
    const rlCalls = [];
    const loadedByLoader = await loader.load('memory://root/ref_scene.usda', {
        resourceLoader: async (uri, context) => {
            rlCalls.push([uri, context]);
            if (uri === 'memory://root/ref_scene.usda') return readText('ref_scene.usda');
            if (uri === 'ref_part.usda') return refPartText;
            return null;
        }
    });
    assert.equal(loadedByLoader.meshes.length, 4);
    assert.ok(rlCalls.some(([uri, context]) => uri === 'ref_part.usda' && context.baseUrl === 'memory://root/ref_scene.usda'));

    // Internal reference to a class + instanceable prims => cloned, isolated meshes.
    const instancesUsda = String.raw`#usda 1.0
(
    defaultPrim = "Stage"
)
class "_TriTemplate"
{
    def Mesh "Tri"
    {
        int[] faceVertexCounts = [3]
        int[] faceVertexIndices = [0, 1, 2]
        point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
        uniform token subdivisionScheme = "none"
    }
}
def Xform "Stage"
{
    def Xform "A" (
        instanceable = true
        prepend references = </_TriTemplate>
    )
    {
        double3 xformOp:translate = (1, 0, 0)
        uniform token[] xformOpOrder = ["xformOp:translate"]
    }
    def Xform "B" (
        instanceable = true
        references = </_TriTemplate>
    )
    {
        double3 xformOp:translate = (0, 5, 0)
        uniform token[] xformOpOrder = ["xformOp:translate"]
    }
}`;
    const instances = loader.parse(instancesUsda);
    assert.equal(instances.meshes.length, 2);
    const meshA = meshAt(instances, '/Stage/A/Tri');
    const meshB = meshAt(instances, '/Stage/B/Tri');
    assertNear(vertexGroups(meshA)[0], [1, 0, 0, 1], 1e-6, 'instance A');
    assertNear(vertexGroups(meshB)[0], [0, 5, 0, 1], 1e-6, 'instance B');
    assert.notStrictEqual(meshA.vertices, meshB.vertices);
    assert.notStrictEqual(meshA.faces[0].vertexIndices, meshB.faces[0].vertexIndices);
    assert.equal(nodeAt(instances, '/Stage/A').instanceable, true);
    assert.equal(nodeAt(instances, '/Stage/B').instanceable, true);
    assert.equal(instances.nodes.some(n => n.id?.startsWith('/_TriTemplate')), false, 'class 不单独实例化');

    // Material + texture declared inside an externally referenced layer:
    // binding path and texture asset resolve relative to that layer.
    const pngBytes = readBytes('textures/albedo.png');
    const materialPart = String.raw`#usda 1.0
(
    defaultPrim = "Part"
)
def Xform "Part"
{
    def Xform "Offset"
    {
        double3 xformOp:translate = (1, 0, 0)
        uniform token[] xformOpOrder = ["xformOp:translate"]
        def Mesh "Tri" (
            prepend apiSchemas = ["MaterialBindingAPI"]
        )
        {
            int[] faceVertexCounts = [3]
            int[] faceVertexIndices = [0, 1, 2]
            point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
            uniform token subdivisionScheme = "none"
            rel material:binding = </Part/RefMat>
        }
    }
    def Material "RefMat"
    {
        token outputs:surface.connect = </Part/RefMat/Surface.outputs:surface>
        def Shader "Surface"
        {
            uniform token info:id = "UsdPreviewSurface"
            color3f inputs:diffuseColor.connect = </Part/RefMat/Tex.outputs:rgb>
            float inputs:roughness = 0.6
            float inputs:metallic = 0.1
            token outputs:surface
        }
        def Shader "Tex"
        {
            uniform token info:id = "UsdUVTexture"
            asset inputs:file = @tex.png@
            float3 outputs:rgb
        }
    }
}`;
    const materialMain = String.raw`#usda 1.0
(
    defaultPrim = "Root"
)
def Xform "Root"
{
    def Xform "Inst" (
        prepend references = @mat_part.usda@</Part>
    )
    {
        double3 xformOp:translate = (0, 5, 0)
        uniform token[] xformOpOrder = ["xformOp:translate"]
    }
}`;
    const materialModel = loader.parse(materialMain, {
        baseUrl: 'https://assets.test/models/main.usda',
        resources: {
            'mat_part.usda': materialPart,
            'tex.png': pngBytes
        }
    });
    assertModelContract(materialModel, 'referenced material');
    const refMat = materialModel.materials.RefMat;
    assert.ok(refMat);
    assert.equal(refMat.shaderId, 'UsdPreviewSurface');
    assertNear([refMat.roughness, refMat.metallic], [0.6, 0.1], 1e-6, 'RefMat scalars');
    assert.equal(refMat.diffuseMap.file, 'https://assets.test/models/tex.png');
    assert.deepEqual(Array.from(refMat.diffuseMap.embeddedContent), Array.from(pngBytes));
    const materialMesh = meshAt(materialModel, '/Root/Inst/Offset/Tri');
    assert.equal(materialMesh.faces[0].material, 'RefMat');
    assertNear(vertexGroups(materialMesh)[0], [1, 5, 0, 1], 1e-6, 'referenced material mesh');
}

// ---------------------------------------------------------------------------
// 6. Errors and unsupported Crate bit patterns.
// ---------------------------------------------------------------------------
{
    assert.throws(
        () => loader.parse('#usda 1.0\ndef Mesh "A" { int[] faceVertexCounts = [3] int[] faceVertexIndices = [0,1,9] point3f[] points = [(0,0,0),(1,0,0),(0,1,3)] }'),
        /索引越界|越界/
    );
    assert.throws(
        () => loader.parse('#usda 1.0\ndef Mesh "A" { point3f[] points = [(0,0,nan)] int[] faceVertexCounts=[3] int[] faceVertexIndices=[0,1,2] }'),
        /有限|NaN/
    );
    assert.throws(
        () => loader.parse('#usda 1.0\ndef Mesh "A" { int[] faceVertexCounts = [3] int[] faceVertexIndices = [0,1,2]'),
        /未闭合|缺少闭合|语法错误/
    );
    assert.throws(
        () => loader.parse('#usda 1.0\n/* unterminated comment'),
        /词法错误|未闭合/
    );
    assert.throws(
        () => loader.parse('#usda 1.0\ndef Mesh "A" { + }'),
        /词法错误|非法/
    );
    assert.throws(
        () => loader.parse('#usda 1.0\ndef Mesh "A" { int[] faceVertexCounts=[3] int[] faceVertexIndices=[0,1,2] point3f[] points=[(0,0,0),(1,0,0),(0,1,0)] texCoord2f[] primvars:st=[(0,0),(1,0),(1,1)] (interpolation="faceVarying") int[] primvars:st:indices=[0,1,9] }'),
        /索引.*越界/
    );
    assert.throws(
        () => loader.parse('#usda 1.0\ndef Xform "A" { double3 xformOp:translate = (0,0,inf) uniform token[] xformOpOrder=["xformOp:translate"] }'),
        /有限|Infinity/
    );
    assert.throws(
        () => loader.parse(readBytes('scene.usdc').slice(0, 256)),
        /USDC|截断|越界/
    );
    assert.throws(
        () => loader.parse(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])),
        /无法识别|USD/
    );

    // Invalid USDZ mimetype and archive without a USD layer.
    const badMime = makeStoredZip({
        mimetype: 'application/zip',
        'scene.usda': '#usda 1.0\ndef Xform "X" {}\n'
    });
    assert.throws(() => loader.parse(badMime), /mimetype/);
    const noLayer = makeStoredZip({ 'README.txt': 'not a usd package' });
    assert.throws(() => loader.parse(noLayer), /没有.*layer|没有.*\.usd/);

    // Synthetic minimal Crate 0.8.0 with an unknown type-code (62) in a field
    // rep: must throw a clear unsupported-bit-pattern error, never an empty model.
    const unsupportedCrate = makeUnsupportedTypeCrate();
    assert.throws(
        () => loader.parse(unsupportedCrate),
        /不支持的 USDC Crate 值类型位型 typeCode=62/
    );

    // ZIP magic but malformed archive.
    assert.throws(
        () => loader.parse(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4])),
        /USDZ|ZIP|归档|崩溃|错误/
    );
}

function makeUnsupportedTypeCrate() {
    const enc = new TextEncoder();
    const u64 = (value) => {
        const b = new Uint8Array(8);
        new DataView(b.buffer).setBigUint64(0, BigInt(value), true);
        return b;
    };
    const concat = (chunks) => {
        const total = chunks.reduce((sum, c) => sum + c.length, 0);
        const out = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
        return out;
    };
    const lz4LiteralBlock = (raw) => {
        const n = raw.length;
        const token = Math.min(n, 15) << 4;
        const ext = [];
        if (n >= 15) {
            let rem = n - 15;
            while (rem >= 255) { ext.push(255); rem -= 255; }
            ext.push(rem);
        }
        return new Uint8Array([token, ...ext, ...raw]);
    };
    const compressedBuffer = (raw) => concat([Uint8Array.of(0), lz4LiteralBlock(raw)]);
    const intCoded = (values) => {
        const control = new Uint8Array(Math.ceil(values.length / 4));
        const payload = new Uint8Array(values.length * 4);
        const view = new DataView(payload.buffer);
        let prev = 0;
        for (let i = 0; i < values.length; i++) {
            control[i >> 2] |= 3 << ((i & 3) * 2);
            view.setInt32(i * 4, values[i] - prev, true);
            prev = values[i];
        }
        return concat([new Uint8Array(4), control, payload]);
    };
    const compressedIntSegment = (values) => {
        const comp = compressedBuffer(intCoded(values));
        return concat([u64(comp.length), comp]);
    };
    const tokenBlob = enc.encode('\0badField\0');
    const tokenCompressed = compressedBuffer(tokenBlob);
    const tokensSection = concat([u64(2), u64(tokenBlob.length), u64(tokenCompressed.length), tokenCompressed]);
    const stringsSection = u64(0);
    const badRep = new Uint8Array(8);
    new DataView(badRep.buffer).setBigUint64(0, (0x40n << 56n) | (0x3en << 48n), true);
    const repsCompressed = compressedBuffer(badRep);
    const fieldsSection = concat([u64(1), compressedIntSegment([1]), u64(repsCompressed.length), repsCompressed]);
    const fieldSetsSection = concat([u64(2), compressedIntSegment([0, -1])]);
    const pathsSection = concat([
        u64(1), u64(1),
        compressedIntSegment([0]),
        compressedIntSegment([0]),
        compressedIntSegment([-2])
    ]);
    const specsSection = concat([
        u64(1),
        compressedIntSegment([0]),
        compressedIntSegment([0]),
        compressedIntSegment([7])
    ]);
    const sections = [
        ['TOKENS', tokensSection],
        ['STRINGS', stringsSection],
        ['FIELDS', fieldsSection],
        ['FIELDSETS', fieldSetsSection],
        ['PATHS', pathsSection],
        ['SPECS', specsSection]
    ];
    const body = [];
    const tocParts = [u64(sections.length)];
    let offset = 88;
    for (const [name, data] of sections) {
        const nameBytes = new Uint8Array(16);
        nameBytes.set(enc.encode(name), 0);
        tocParts.push(nameBytes, u64(offset), u64(data.length));
        body.push(data);
        offset += data.length;
    }
    const toc = concat(tocParts);
    const bootstrap = new Uint8Array(88);
    bootstrap.set(enc.encode('PXR-USDC'), 0);
    bootstrap[8] = 0; bootstrap[9] = 8; bootstrap[10] = 0;
    new DataView(bootstrap.buffer).setBigUint64(16, BigInt(offset), true);
    return concat([bootstrap, ...body, toc]);
}

// ---------------------------------------------------------------------------
// 7. Round-2 audit regressions: LZ4 limits, USDC variants, LIVRPS strength,
//    primvar interpolation defaults, half/quat types, material binding
//    inheritance/collections/purpose, typed dictionary arrays, abort signals,
//    unsupported geometry reporting and USDC subLayer offsets.
// ---------------------------------------------------------------------------
{
    // 7.1 High-compression USDC arrays (constant face counts / repeated indices)
    // must not be capped by a 6x compressed-size heuristic.
    const benchUsda = loader.parse(readText('bench_30.usda'));
    const benchUsdc = loader.parse(readBytes('bench_30.usdc'));
    assertModelContract(benchUsdc, 'bench_30.usdc');
    assert.equal(benchUsda.metadata.encoding, 'usda');
    assert.equal(benchUsdc.metadata.encoding, 'usdc');
    assert.equal(benchUsda.meshes.length, 1);
    assert.equal(benchUsdc.meshes.length, 1);
    const benchMesh = benchUsdc.meshes[0];
    assert.equal(benchMesh.name, 'Root');
    assert.equal(benchMesh.vertices.length, 961 * 4);
    assert.equal(benchMesh.faces.length, 1800);
    assert.equal(benchMesh.faces.reduce((sum, face) => sum + face.vertexIndices.length, 0), 5400);
    assert.ok(benchMesh.faces.every(face => face.vertexIndices.length === 3));
    assert.deepEqual(Array.from(benchMesh.faces[0].vertexIndices), [0, 31, 1]);
    assertMeshEqual(benchUsda.meshes[0], benchMesh, 1e-4, 'bench_30');
    assert.equal(benchMesh.faces[0].material, 'GridMat');
    assert.ok(benchUsdc.materials.GridMat);
    assertNear([
        benchUsdc.materials.GridMat.diffuse.x,
        benchUsdc.materials.GridMat.diffuse.y,
        benchUsdc.materials.GridMat.diffuse.z
    ], [0.2, 0.6, 0.4], 1e-5, 'bench_30 GridMat diffuse');
    assert.deepEqual(benchUsdc.metadata.limitations, []);

    // 7.2 USDC VariantSet (specType 11) / Variant (specType 10) and PATHS
    // variant-selection reconstruction parity with USDA.
    const variantUsda = loader.parse(readText('variant.usda'));
    const variantUsdc = loader.parse(readBytes('variant.usdc'));
    assertModelContract(variantUsdc, 'variant.usdc');
    assert.deepEqual(variantUsda.meshes.map(m => m.name).sort(), ['BaseTri', 'P', 'VarMesh']);
    assert.deepEqual(variantUsdc.meshes.map(m => m.name).sort(), ['BaseTri', 'P', 'VarMesh']);
    for (const [primPath, expected] of [
        ['/Root/Inherited/BaseTri', [0, 0, 2, 1]],
        ['/Root/Inherited/P', [1, 0, 2, 1]],
        ['/Root/Variants/VarMesh', [3, 0, 0, 1]]
    ]) {
        assertMeshEqual(
            meshAt(variantUsda, primPath),
            meshAt(variantUsdc, primPath),
            1e-4,
            `variant parity ${primPath}`
        );
        assertNear(vertexGroups(meshAt(variantUsdc, primPath))[0], expected, 1e-5, `variant vertex ${primPath}`);
    }
    assert.equal(variantUsdc.metadata.limitations.length, 0);
    assert.equal(
        variantUsdc.metadata.limitations.some(line => /variant|缺少.*prim spec|未识别/.test(line)),
        false
    );
    // Optional selection semantics (lo selection / no selection) in USDA.
    const variantLo = loader.parse(
        readText('variant.usda').replace('variants = { string look = "hi" }', 'variants = { string look = "lo" }')
    );
    assert.deepEqual(variantLo.meshes.map(m => m.name).sort(), ['BaseTri', 'LoMesh', 'P']);
    assertNear(vertexGroups(meshAt(variantLo, '/Root/Variants/LoMesh'))[0], [-3, 0, 0, 1], 1e-5, 'variant lo');
    const variantNone = loader.parse(
        readText('variant.usda').replace(/\n\s*variants = \{ string look = "hi" \}/, '')
    );
    assert.deepEqual(variantNone.meshes.map(m => m.name).sort(), ['BaseTri', 'P']);

    // 7.3 LIVRPS composition strength:
    // Specializes < Payload < References < Variants < Inherits < Local.
    const strengthModel = loader.parse(readText('strength.usda'), {
        resources: { 'ref_part2.usda': readText('ref_part2.usda') }
    });
    assertModelContract(strengthModel, 'strength.usda');
    assertNear(
        Array.from(nodeAt(strengthModel, '/Root/Both').worldTransform.slice(12, 15)),
        [1, 0, 0],
        1e-6,
        'inherits > references world translation'
    );
    assertNear(vertexGroups(meshAt(strengthModel, '/Root/Both/Tri'))[0], [1, 0, 0, 1], 1e-6, 'inherits > references mesh');

    const refPartText = readText('ref_part2.usda');
    const strengthInline = `#usda 1.0
(
    defaultPrim = "Root"
    metersPerUnit = 1
    upAxis = "Y"
)
class "_Spec"
{
    double3 xformOp:translate = (100, 0, 0)
    uniform token[] xformOpOrder = ["xformOp:translate"]
}
class "_Base"
{
    double3 xformOp:translate = (1, 0, 0)
    uniform token[] xformOpOrder = ["xformOp:translate"]
}
def Xform "Payload"
{
    double3 xformOp:translate = (50, 0, 0)
    uniform token[] xformOpOrder = ["xformOp:translate"]
}
def Xform "Root"
{
    def Xform "SpecVsRef" (
        specializes = </_Spec>
        references = @part.usda@</Part>
    )
    {
    }
    def Xform "PayloadVsRef" (
        payload = </Payload>
        references = @part.usda@</Part>
    )
    {
    }
    def Xform "SpecVsPayload" (
        specializes = </_Spec>
        payload = </Payload>
    )
    {
    }
    def Xform "RefVsVariant" (
        references = @part.usda@</Part>
        variantSets = ["look"]
        variants = { string look = "hi" }
    )
    {
        variantSet "look" = {
            "hi" {
                double3 xformOp:translate = (3, 0, 0)
                uniform token[] xformOpOrder = ["xformOp:translate"]
            }
        }
    }
    def Xform "VariantVsInherit" (
        inherits = </_Base>
        variantSets = ["look"]
        variants = { string look = "hi" }
    )
    {
        variantSet "look" = {
            "hi" {
                double3 xformOp:translate = (3, 0, 0)
                uniform token[] xformOpOrder = ["xformOp:translate"]
            }
        }
    }
    def Xform "InheritVsLocal" (
        inherits = </_Base>
    )
    {
        double3 xformOp:translate = (0.5, 0, 0)
        uniform token[] xformOpOrder = ["xformOp:translate"]
    }
}`;
    const strengthAll = loader.parse(strengthInline, { resources: { 'part.usda': refPartText } });
    const worldTranslation = (primPath) =>
        Array.from(nodeAt(strengthAll, primPath).worldTransform.slice(12, 15));
    assertNear(worldTranslation('/Root/SpecVsRef'), [10, 0, 0], 1e-5, 'references > specializes');
    assertNear(worldTranslation('/Root/PayloadVsRef'), [10, 0, 0], 1e-5, 'references > payload');
    assertNear(worldTranslation('/Root/SpecVsPayload'), [50, 0, 0], 1e-5, 'payload > specializes');
    assertNear(worldTranslation('/Root/RefVsVariant'), [3, 0, 0], 1e-5, 'variants > references');
    assertNear(worldTranslation('/Root/VariantVsInherit'), [1, 0, 0], 1e-5, 'inherits > variants');
    assertNear(worldTranslation('/Root/InheritVsLocal'), [0.5, 0, 0], 1e-5, 'local > inherits');

    // 7.4 Primvar interpolation defaults to constant and ignores indices when
    // interpolation metadata is absent.
    for (const name of ['interp.usda', 'interp.usdc']) {
        const model = loader.parse(name.endsWith('.usdc') ? readBytes(name) : readText(name));
        assertModelContract(model, name);
        const mesh = meshAt(model, '/M');
        assert.equal(model.metadata.meshes[0].uvInterpolation, 'constant', `${name} uvInterpolation`);
        assert.deepEqual(Array.from(mesh.textureCoordinates), [0, 0, 0, 0, 0, 0, 0, 0], `${name} constant UV`);
        assert.deepEqual(
            Array.from(mesh.colors),
            [1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0],
            `${name} constant displayColor`
        );
    }
    const interpolationEdge = loader.parse(String.raw`#usda 1.0
def Mesh "M"
{
    int[] faceVertexCounts = [3]
    int[] faceVertexIndices = [0, 1, 2]
    point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
    texCoord2f[] primvars:st = [(0.25, 0.5), (0.75, 0.25)]
    int[] primvars:st:indices = [9, 9, 9]
    normal3f[] normals = [(0, 0, 1), (0, 0, 1), (0, 0, 1)]
    uniform token subdivisionScheme = "none"
}`);
    assert.equal(interpolationEdge.metadata.meshes[0].uvInterpolation, 'constant');
    assert.equal(interpolationEdge.metadata.meshes[0].normalInterpolation, 'vertex');
    assert.deepEqual(
        Array.from(interpolationEdge.meshes[0].textureCoordinates),
        [0.25, 0.5, 0.25, 0.5, 0.25, 0.5],
        'constant primvar ignores indices'
    );

    // 7.5 USDC half2/half4/quath widths and array strides.
    const halfUsda = loader.parse(readText('halfbug2.usda'));
    const halfUsdc = loader.parse(readBytes('halfbug2.usdc'));
    assertModelContract(halfUsdc, 'halfbug2.usdc');
    assertMeshEqual(meshAt(halfUsda, '/Root/Tri'), meshAt(halfUsdc, '/Root/Tri'), 1e-5, 'half2 Tri');
    assertNear(
        Array.from(meshAt(halfUsdc, '/Root/Tri').textureCoordinates),
        [1, 2, -3.5, 4.25, 0.5, -0.25],
        1e-6,
        'half2 primvar values'
    );
    const halfQuad = meshAt(halfUsdc, '/Root/Quad');
    assertMeshEqual(meshAt(halfUsda, '/Root/Quad'), halfQuad, 1e-5, 'half4 Quad');
    assertNear(
        Array.from(halfQuad.colors),
        [
            1, 2, 3, 1, 2, 3, 1, 2, 3,
            -3.5, 4.25, -5.75, -3.5, 4.25, -5.75, -3.5, 4.25, -5.75
        ],
        1e-6,
        'half4 displayColor values'
    );
    assert.deepEqual(halfQuad.faces.map(face => face.material), ['displayColor_1', 'displayColor_2']);
    const quathUsda = loader.parse(readText('quath.usda'));
    const quathUsdc = loader.parse(readBytes('quath.usdc'));
    assertModelContract(quathUsdc, 'quath.usdc');
    assertMeshEqual(meshAt(quathUsda, '/Root/Tri'), meshAt(quathUsdc, '/Root/Tri'), 2e-3, 'quath orient mesh');
    assert.ok(
        Math.abs(meshAt(quathUsdc, '/Root/Tri').vertices[4] - 1) > 0.1,
        'quath xformOp:orient 应实际旋转顶点'
    );

    // 7.6 Material binding inheritance, collection dual-target semantics,
    // bindMaterialAs and material purpose.
    const bindingParent = loader.parse(readText('bind_parent.usda'));
    assertModelContract(bindingParent, 'bind_parent.usda');
    const childMesh = meshAt(bindingParent, '/Root/ChildMesh');
    assert.equal(childMesh.faces[0].material, 'Red');
    assert.ok(bindingParent.materials.Red);
    assertNear([
        bindingParent.materials.Red.diffuse.x,
        bindingParent.materials.Red.diffuse.y,
        bindingParent.materials.Red.diffuse.z
    ], [1, 0, 0], 1e-6, 'inherited Red material');
    const collectionModel = loader.parse(readText('collection4.usda'));
    assertModelContract(collectionModel, 'collection4.usda');
    assert.equal(meshAt(collectionModel, '/M').faces[0].material, 'Mat');
    assertNear([
        collectionModel.materials.Mat.diffuse.x,
        collectionModel.materials.Mat.diffuse.y,
        collectionModel.materials.Mat.diffuse.z
    ], [1, 0, 0], 1e-6, 'collection-bound Mat');
    assert.deepEqual(collectionModel.metadata.limitations, []);

    const materialDef = (name, color, materialPathParent = 'Root') => `def Material "${name}"
    {
        token outputs:surface.connect = </${materialPathParent}/${name}/S.outputs:surface>
        def Shader "S"
        {
            uniform token info:id = "UsdPreviewSurface"
            color3f inputs:diffuseColor = (${color})
            token outputs:surface
        }
    }`;
    const materialBase = `#usda 1.0
(
    defaultPrim = "Root"
    metersPerUnit = 1
    upAxis = "Y"
)
def Xform "Root" (
    prepend apiSchemas = ["MaterialBindingAPI", "CollectionAPI:materialBind:all"]
)
{
    rel material:binding = </Root/Fallback>
    rel material:binding:collection:all = [</Root.collection:materialBind:all>, </Root/Red>]
    rel collection:materialBind:all:includes = [</Root/InSet>]
    rel collection:materialBind:all:excludes = [</Root/InSet/Excluded>]
    def Scope "InSet"
    {
        def Mesh "Included"
        {
            int[] faceVertexCounts = [3]
            int[] faceVertexIndices = [0, 1, 2]
            point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
            uniform token subdivisionScheme = "none"
        }
        def Mesh "Excluded"
        {
            int[] faceVertexCounts = [3]
            int[] faceVertexIndices = [0, 1, 2]
            point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
            uniform token subdivisionScheme = "none"
        }
        def Mesh "Override" (
            prepend apiSchemas = ["MaterialBindingAPI"]
        )
        {
            int[] faceVertexCounts = [3]
            int[] faceVertexIndices = [0, 1, 2]
            point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
            uniform token subdivisionScheme = "none"
            rel material:binding = </Root/Blue>
        }
    }
    def Mesh "Outside"
    {
        int[] faceVertexCounts = [3]
        int[] faceVertexIndices = [0, 1, 2]
        point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
        uniform token subdivisionScheme = "none"
    }
    ${materialDef('Red', '1, 0, 0')}
    ${materialDef('Blue', '0, 0, 1')}
    ${materialDef('Fallback', '0, 1, 0')}
}`;
    const materialModel = loader.parse(materialBase);
    assertModelContract(materialModel, 'material inheritance/collection');
    assert.equal(meshAt(materialModel, '/Root/InSet/Included').faces[0].material, 'Red');
    assert.equal(meshAt(materialModel, '/Root/InSet/Excluded').faces[0].material, 'Fallback');
    assert.equal(meshAt(materialModel, '/Root/InSet/Override').faces[0].material, 'Blue');
    assert.equal(meshAt(materialModel, '/Root/Outside').faces[0].material, 'Fallback');

    const strongerDirect = loader.parse(materialBase.replace(
        'rel material:binding = </Root/Fallback>',
        'rel material:binding = </Root/Fallback> (\n        bindMaterialAs = "strongerThanDescendants"\n    )'
    ));
    assert.equal(meshAt(strongerDirect, '/Root/InSet/Override').faces[0].material, 'Fallback');
    assert.equal(meshAt(strongerDirect, '/Root/InSet/Included').faces[0].material, 'Red');
    const strongerCollection = loader.parse(materialBase.replace(
        'rel material:binding:collection:all = [</Root.collection:materialBind:all>, </Root/Red>]',
        'rel material:binding:collection:all = [</Root.collection:materialBind:all>, </Root/Red>] (\n        bindMaterialAs = "strongerThanDescendants"\n    )'
    ));
    assert.equal(meshAt(strongerCollection, '/Root/InSet/Override').faces[0].material, 'Red');

    const purposeBase = `#usda 1.0
(
    defaultPrim = "Root"
    metersPerUnit = 1
    upAxis = "Y"
)
def Xform "Root"
{
    rel material:binding = </Root/All>
    rel material:binding:preview = </Root/Preview>
    rel material:binding:full = </Root/Full>
    def Mesh "M"
    {
        int[] faceVertexCounts = [3]
        int[] faceVertexIndices = [0, 1, 2]
        point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
        uniform token subdivisionScheme = "none"
    }
    def Material "All"
    {
        token outputs:surface.connect = </Root/All/S.outputs:surface>
        def Shader "S" { uniform token info:id = "UsdPreviewSurface" token outputs:surface }
    }
    def Material "Preview"
    {
        token outputs:surface.connect = </Root/Preview/S.outputs:surface>
        def Shader "S" { uniform token info:id = "UsdPreviewSurface" token outputs:surface }
    }
    def Material "Full"
    {
        token outputs:surface.connect = </Root/Full/S.outputs:surface>
        def Shader "S" { uniform token info:id = "UsdPreviewSurface" token outputs:surface }
    }
}`;
    assert.equal(meshAt(loader.parse(purposeBase), '/Root/M').faces[0].material, 'All');
    assert.equal(
        meshAt(loader.parse(purposeBase, { materialPurpose: 'preview' }), '/Root/M').faces[0].material,
        'Preview'
    );
    assert.equal(
        meshAt(loader.parse(purposeBase, { materialPurpose: 'full' }), '/Root/M').faces[0].material,
        'Full'
    );
    const purposeNoAll = purposeBase.replace('rel material:binding = </Root/All>\n', '');
    assert.equal(meshAt(loader.parse(purposeNoAll), '/Root/M').faces[0].material, undefined);
    assert.equal(
        meshAt(loader.parse(purposeNoAll, { materialPurpose: 'preview' }), '/Root/M').faces[0].material,
        'Preview'
    );

    // 7.7 Dictionary typed-array entries in usdcat text round-trip output.
    const metaRoundtrip = loader.parse(readText('meta_roundtrip.usda'));
    assertModelContract(metaRoundtrip, 'meta_roundtrip.usda');
    assert.deepEqual(metaRoundtrip.metadata.layerMetadata.customLayerData, {
        author: 'audit',
        enabled: 1,
        nested: { x: 4 },
        ratio: 1.5,
        revision: 7,
        tags: ['a', 'b']
    });
    assert.deepEqual(metaRoundtrip.metadata.layerMetadata.subLayers, [
        { assetPath: 'sub.usda', layerOffset: 2, layerScale: 3 }
    ]);
    assert.equal(metaRoundtrip.metadata.layerMetadata.metersPerUnit, 0.5);
    assert.equal(metaRoundtrip.metadata.layerMetadata.upAxis, 'Z');
    assert.equal(metaRoundtrip.metadata.layerMetadata.defaultPrim, 'Root');
    assert.equal(metaRoundtrip.meshes.length, 1);

    // 7.8 AbortSignal / AbortError propagation (never wrapped or swallowed).
    const mainAbortReason = new DOMException('main-abort', 'AbortError');
    await assertRejectsSame(
        () => loader.load('https://assets.test/usd/scene.usda', {
            fetch: async () => { throw mainAbortReason; }
        }),
        mainAbortReason,
        'load 主文件 AbortError'
    );
    const mainSignalController = new AbortController();
    const mainSignalReason = new DOMException('main-signal-abort', 'AbortError');
    await assertRejectsSame(
        () => loader.load('https://assets.test/usd/scene.usda', {
            signal: mainSignalController.signal,
            fetch: async () => {
                mainSignalController.abort(mainSignalReason);
                throw mainSignalReason;
            }
        }),
        mainSignalReason,
        'load 主文件 signal 中止'
    );
    const extController = new AbortController();
    const extReason = new DOMException('external-layer-abort', 'AbortError');
    await assertRejectsSame(
        () => loader.load('https://assets.test/usd/ref_scene.usda', {
            signal: extController.signal,
            fetch: async url => {
                if (String(url).endsWith('ref_scene.usda')) {
                    return new Response(readText('ref_scene.usda'), { status: 200 });
                }
                extController.abort(extReason);
                throw extReason;
            }
        }),
        extReason,
        'load 外部 layer signal 中止'
    );
    const extPlainReason = new DOMException('external-layer-plain', 'AbortError');
    await assertRejectsSame(
        () => loader.load('https://assets.test/usd/ref_scene.usda', {
            fetch: async url => {
                if (String(url).endsWith('ref_scene.usda')) {
                    return new Response(readText('ref_scene.usda'), { status: 200 });
                }
                throw extPlainReason;
            }
        }),
        extPlainReason,
        'load 外部 layer AbortError（未提供 signal）'
    );
    const preAborted = new AbortController();
    const preReason = new DOMException('pre-aborted', 'AbortError');
    preAborted.abort(preReason);
    await assertRejectsSame(
        async () => loader.parse(readText('scene.usda'), { signal: preAborted.signal }),
        preReason,
        'parse 预中止（含外部纹理）'
    );
    await assertRejectsSame(
        async () => loader.parse(readText('ref_scene.usda'), {
            signal: preAborted.signal,
            resources: { 'ref_part.usda': readText('ref_part.usda') }
        }),
        preReason,
        'parse 预中止（含外部 layer）'
    );
    const textureController = new AbortController();
    const textureReason = new DOMException('texture-resolve-abort', 'AbortError');
    let textureAbortCaught;
    try {
        loader.parse(readText('scene.usda'), {
            signal: textureController.signal,
            resolveResource: uri => {
                if (String(uri) === 'textures/albedo.png') {
                    textureController.abort(textureReason);
                    return readBytes('textures/albedo.png');
                }
                return null;
            }
        });
    } catch (error) {
        textureAbortCaught = error;
    }
    assert.strictEqual(textureAbortCaught, textureReason, 'resolveTexture 不应吞掉 AbortError');
    const layerController = new AbortController();
    const layerReason = new DOMException('layer-resolve-abort', 'AbortError');
    let layerAbortCaught;
    try {
        loader.parse(readText('ref_scene.usda'), {
            signal: layerController.signal,
            resolveResource: uri => {
                if (String(uri) === 'ref_part.usda') {
                    layerController.abort(layerReason);
                    return readText('ref_part.usda');
                }
                return null;
            }
        });
    } catch (error) {
        layerAbortCaught = error;
    }
    assert.strictEqual(layerAbortCaught, layerReason, '外部 layer 同步解析不应包装取消原因');

    // 7.9 Supported Gprims generate geometry; truly unknown types are reported.
    const gprimModel = loader.parse(readText('unsupported_geom.usda'));
    assertModelContract(gprimModel, 'unsupported_geom.usda');
    assert.equal(gprimModel.meshes.length, 2);
    assert.equal(meshAt(gprimModel, '/Root/Box').faces.length, 12);
    assert.ok(meshAt(gprimModel, '/Root/Ball').faces.length > 100);
    assert.deepEqual(gprimModel.metadata.unsupportedPrims, []);
    const tetParsed = loader.parse('#usda 1.0\ndef Xform "Root" { def TetMesh "T" { point3f[] points = [(0,0,0),(1,0,0),(0,1,0),(0,0,1)] int[] tetVertexIndices = [0,1,2,3] } }');
    assert.deepEqual(tetParsed.metadata.unsupportedPrims, []);
    assert.deepEqual(tetParsed.metadata.limitations, []);
    const tetNode = nodeAt(tetParsed, '/Root/T');
    const tetMesh = tetParsed.meshes[tetNode.meshIndex];
    assert.equal(tetMesh.faces.length, 4);
    assert.equal(tetMesh.tetrahedronCount, 1);
    assert.ok(Math.abs(tetMesh.tetrahedralVolume - 1 / 6) < 1e-6, 'TetMesh volume');
    assert.deepEqual(loader.parse(readText('scene.usda')).metadata.unsupportedPrims, []);

    // 7.10 USDC subLayers layerOffset / layerScale parity with USDA.
    const meta2Usda = loader.parse(readText('meta2.usda'));
    const meta2Usdc = loader.parse(readBytes('meta2.usdc'));
    assertModelContract(meta2Usdc, 'meta2.usdc');
    const expectedSubLayers = [{ assetPath: 'sub.usda', layerOffset: 2, layerScale: 3 }];
    assert.deepEqual(meta2Usda.metadata.layerMetadata.subLayers, expectedSubLayers);
    assert.deepEqual(meta2Usdc.metadata.layerMetadata.subLayers, expectedSubLayers);
    assert.deepEqual(
        Object.keys(meta2Usdc.metadata.layerMetadata).sort(),
        Object.keys(meta2Usda.metadata.layerMetadata).sort()
    );
}


// ---------------------------------------------------------------------------
// 8. Completeness regressions: Gprims, PointInstancer, subLayers, chained
//    variants, advanced CollectionAPI, relocates, layerOffset, shader graph,
//    Catmull-Clark/Loop/bilinear subdivision, external textures, Crate 0.11.
// ---------------------------------------------------------------------------
{
    const meshBounds = (mesh) => {
        const min = [Infinity, Infinity, Infinity];
        const max = [-Infinity, -Infinity, -Infinity];
        for (let i = 0; i < mesh.vertices.length; i += 4) {
            for (let k = 0; k < 3; k++) {
                const v = mesh.vertices[i + k];
                if (v < min[k]) min[k] = v;
                if (v > max[k]) max[k] = v;
            }
        }
        return { min, max };
    };
    const findMeshByName = (model, name) => {
        const mesh = model.meshes.find(m => m.name === name);
        assert.ok(mesh, `缺少 mesh ${name}`);
        return mesh;
    };
    const texPng = readBytes('textures/albedo.png');

    // 8.1 Implicit Gprims + Points + visibility/purpose/primvars -----------------
    const gprimUsda = modelFromFile('gprims.usda');
    const gprimUsdc = modelFromFile('gprims.usdc');
    for (const [label, model] of [['gprims.usda', gprimUsda], ['gprims.usdc', gprimUsdc]]) {
        assertModelContract(model, label);
        assert.deepEqual(model.meshes.map(m => m.name).sort(), [
            'Ball', 'Box', 'Cap', 'Cone', 'Cyl', 'Ground', 'Proxy', 'Pts'
        ], `${label} Gprim 名称`);
        assert.equal(model.nodes.some(n => n.id === '/Root/Hidden'), false, `${label} invisible 应跳过`);
        assert.deepEqual(model.metadata.unsupportedPrims, [], `${label} 不应记录未支持 Gprim`);
        assert.deepEqual(model.metadata.limitations, [], `${label} limitations`);
        const box = meshAt(model, '/Root/Moved/Box');
        assert.equal(box.faces.length, 12);
        assert.ok(box.faces.every(f => f.vertexIndices.length === 3), 'Cube 应三角化');
        assert.equal(box.faces[0].material, 'Mat');
        const bb = meshBounds(box);
        assertNear(bb.min, [4, -1, -1], 1e-5, `${label} Box min`);
        assertNear(bb.max, [6, 1, 1], 1e-5, `${label} Box max`);
        const ball = meshBounds(meshAt(model, '/Root/Ball'));
        assertNear(ball.min, [-1.5, -1.5, -1.5], 1e-5, `${label} Sphere min`);
        assertNear(ball.max, [1.5, 1.5, 1.5], 1e-5, `${label} Sphere max`);
        assert.equal(meshAt(model, '/Root/Ball').faces.length, 960);
        assert.ok(meshAt(model, '/Root/Ball').faces.every(f => f.vertexIndices.length === 3));
        assert.equal(nodeAt(model, '/Root/Ball').purpose, 'render');
        const cone = meshBounds(meshAt(model, '/Root/Cone'));
        assertNear(cone.min, [-1, -1, -1], 1e-5, `${label} Cone min`);
        assertNear(cone.max, [1, 1, 1], 1e-5, `${label} Cone max`);
        const cyl = meshBounds(meshAt(model, '/Root/Cyl'));
        assertNear(cyl.min, [-1.5, -0.5, -0.5], 1e-5, `${label} Cylinder min`);
        assertNear(cyl.max, [1.5, 0.5, 0.5], 1e-5, `${label} Cylinder max`);
        const cap = meshBounds(meshAt(model, '/Root/Cap'));
        assertNear(cap.min, [-0.4, -0.4, -1.2], 1e-5, `${label} Capsule min`);
        assertNear(cap.max, [0.4, 0.4, 1.2], 1e-5, `${label} Capsule max`);
        const ground = meshBounds(meshAt(model, '/Root/Ground'));
        assertNear(ground.min, [-1, 0, -2], 1e-5, `${label} Plane min`);
        assertNear(ground.max, [1, 0, 2], 1e-5, `${label} Plane max`);
        assert.equal(meshAt(model, '/Root/Ground').faces.length, 2);
        const pts = meshAt(model, '/Root/Pts');
        assert.equal(pts.type, 'point');
        assert.equal(pts.points.length, 3);
        assert.equal(pts.vertices.length, 12);
        assertNear(Array.from(pts.colors), [1, 0, 0, 0, 1, 0, 0, 0, 1], 1e-6, `${label} Points colors`);
        assert.equal(nodeAt(model, '/Root/Proxy').purpose, 'proxy');
        assert.equal(box.subdivisionApplied, true);
        assert.equal(box.subdivisionScheme, 'none');
    }
    assert.equal(
        loader.parse(readText('gprims.usda'), { purposes: ['render'] }).nodes.some(n => n.id === '/Root/Proxy'),
        false,
        'purposes 过滤应排除 proxy'
    );
    const authoredCube = loader.parse(String.raw`#usda 1.0
(
    defaultPrim = "Root"
)
def Xform "Root"
{
    def Xform "HiddenParent"
    {
        uniform token visibility = "invisible"
        def Mesh "HiddenChild"
        {
            int[] faceVertexCounts = [3]
            int[] faceVertexIndices = [0, 1, 2]
            point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
            uniform token subdivisionScheme = "none"
        }
    }
    def Cube "Box"
    {
        double size = 2
        texCoord2f[] primvars:st = [(0.25, 0.5)] ( interpolation = "constant" )
        color3f[] primvars:displayColor = [(1, 0, 0)] ( interpolation = "constant" )
    }
}`);
    assert.equal(authoredCube.nodes.some(n => n.id?.includes('Hidden')), false, '父级 invisible 应隐藏子树');
    const authoredBox = meshAt(authoredCube, '/Root/Box');
    assert.equal(authoredBox.textureCoordinates.length, 12 * 3 * 2);
    assertNear(Array.from(authoredBox.textureCoordinates.slice(0, 2)), [0.25, 0.5], 1e-6, 'Cube authored constant st');
    assert.equal(authoredBox.colors.length, 12 * 3 * 3);
    assert.ok(authoredBox.faces.every(f => f.material === 'displayColor_1'));
    assert.ok(authoredCube.materials.displayColor_1);

    // 8.2 PointInstancer: prototypes / positions / orientations / scales / indices
    for (const [label, model] of [['pointinstancer.usda', modelFromFile('pointinstancer.usda')], ['pointinstancer.usdc', modelFromFile('pointinstancer.usdc')]]) {
        assertModelContract(model, label);
        assert.equal(model.meshes.length, 3, `${label} 实例 mesh 数量`);
        const instances = model.nodes.filter(n => n.type === 'PointInstancerInstance');
        assert.deepEqual(instances.map(n => n.id), [
            '/Root/Instances[0]', '/Root/Instances[1]', '/Root/Instances[2]'
        ]);
        assert.deepEqual(model.metadata.limitations, [], `${label} limitations`);
        const cube0 = meshAt(model, '/Root/Instances[0]/Cube');
        const sphere1 = meshAt(model, '/Root/Instances[1]/Sphere');
        const cube2 = meshAt(model, '/Root/Instances[2]/Cube');
        assert.equal(cube0.name, 'Cube');
        assert.equal(sphere1.name, 'Sphere');
        assert.equal(cube2.name, 'Cube');
        assert.notStrictEqual(cube0.vertices, cube2.vertices, '实例数组必须独立');
        assertNear(meshBounds(cube0).min, [-0.5, -0.5, -0.5], 1e-5, `${label} inst0 min`);
        assertNear(meshBounds(cube0).max, [0.5, 0.5, 0.5], 1e-5, `${label} inst0 max`);
        assertNear(meshBounds(sphere1).min, [2, -1, -1], 1e-5, `${label} inst1 min`);
        assertNear(meshBounds(sphere1).max, [4, 1, 1], 1e-5, `${label} inst1 max`);
        assertNear(meshBounds(cube2).min, [-0.25, 2.75, -0.25], 1e-5, `${label} inst2 min`);
        assertNear(meshBounds(cube2).max, [0.25, 3.25, 0.25], 1e-5, `${label} inst2 max`);
        assert.equal(cube0.faces[0].material, 'Mat');
        assert.equal(sphere1.faces[0].material, undefined);
    }
    const rotatedInstances = loader.parse(String.raw`#usda 1.0
(
    defaultPrim = "Root"
)
def Xform "Root"
{
    def Scope "Protos"
    {
        def Cube "Proto"
        {
            double size = 1
        }
    }
    def PointInstancer "PI"
    {
        rel prototypes = [</Root/Protos/Proto>]
        int[] protoIndices = [0, 0, 0]
        point3f[] positions = [(10, 0, 0), (20, 0, 0), (30, 0, 0)]
        quath[] orientations = [(0.7071067811865476, 0, 0, 0.7071067811865476), (1, 0, 0, 0), (1, 0, 0, 0)]
        float3[] scales = [(2, 2, 2), (1, 1, 1), (1, 1, 1)]
        int[] ids = [7, 8, 9]
        int[] indices = [0, 2]
        int[] inactiveIds = [9]
    }
}`);
    assert.equal(rotatedInstances.meshes.length, 1, 'indices+inactiveIds 应只保留实例 id=7');
    assert.ok(nodeAt(rotatedInstances, '/Root/PI[7]'));
    const rotatedMesh = rotatedInstances.meshes[0];
    assert.ok(
        vertexGroups(rotatedMesh).some(v => Math.abs(v[0] - 9) < 1e-5 && Math.abs(v[1] - 1) < 1e-5 && Math.abs(v[2] - 1) < 1e-5),
        `旋转/缩放/平移应烘焙进实例顶点: ${JSON.stringify(vertexGroups(rotatedMesh).slice(0, 4))}`
    );

    // 8.3 subLayers: strength order, layerOffset/layerScale time mapping, flatten parity
    const subResources = {
        'sublayers_overlay.usda': readText('sublayers_overlay.usda'),
        'sublayers_base.usda': readText('sublayers_base.usda')
    };
    for (const file of ['sublayers_main.usda', 'sublayers_main.usdc']) {
        for (const [time, expectedTx] of [[undefined, 0], [2, 0], [17, 5], [32, 10]]) {
            const model = loader.parse(
                file.endsWith('.usdc') ? readBytes(file) : readText(file),
                { resources: subResources, ...(time !== undefined ? { time } : {}) }
            );
            assertModelContract(model, `${file} time=${time}`);
            assertNear(
                Array.from(nodeAt(model, '/Root').localTransform.slice(12, 15)),
                [expectedTx, 0, 0],
                1e-5,
                `${file} root translate time=${time}`
            );
            assert.deepEqual(model.meshes.map(m => m.name).sort(), ['BaseTri', 'OverlayTri']);
            assert.equal(meshAt(model, '/Root/BaseTri').faces[0].material, 'Mat');
            assert.equal(meshAt(model, '/Root/OverlayTri').faces[0].material, 'Mat');
            assertNear([model.materials.Mat.diffuse.x, model.materials.Mat.diffuse.y, model.materials.Mat.diffuse.z], [0, 1, 0], 1e-6, `${file} 强层覆盖材质`);
            assert.deepEqual(model.metadata.limitations, [], `${file} limitations`);
        }
    }
    const flat17 = loader.parse(readText('sublayers_flat.usda'), { time: 17 });
    const main17 = loader.parse(readText('sublayers_main.usda'), { resources: subResources, time: 17 });
    assertNear(
        Array.from(nodeAt(main17, '/Root').localTransform),
        Array.from(nodeAt(flat17, '/Root').localTransform),
        1e-6,
        'sublayer 组合与 usdcat --flatten 根变换一致'
    );
    for (const name of ['BaseTri', 'OverlayTri']) {
        assertMeshEqual(findMeshByName(main17, name), findMeshByName(flat17, name), 1e-5, `sublayer flatten parity ${name}`);
    }
    assertNear([flat17.materials.Mat.diffuse.x, flat17.materials.Mat.diffuse.y], [0, 1], 1e-6, 'flatten 材质覆盖');
    const cycleA = String.raw`#usda 1.0
(
    defaultPrim = "Root"
    subLayers = [@b.usda@]
)
def Xform "Root"
{
    def Mesh "A"
    {
        int[] faceVertexCounts = [3]
        int[] faceVertexIndices = [0, 1, 2]
        point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
        uniform token subdivisionScheme = "none"
    }
}`;
    const cycleB = cycleA.replace('@b.usda@', '@a.usda@').replace('"A"', '"B"');
    const cycleModel = loader.parse(cycleA, { resources: { 'b.usda': cycleB, 'a.usda': cycleA } });
    assert.deepEqual(cycleModel.meshes.map(m => m.name).sort(), ['A', 'B']);
    assert.ok(cycleModel.metadata.limitations.some(line => line.includes('subLayers 循环')));
    const subCalls = [];
    const loadedSublayers = await loader.load('https://assets.test/usd/sublayers_main.usda', {
        fetch: makeMockFetch(subCalls),
        time: 17
    });
    assertNear(Array.from(nodeAt(loadedSublayers, '/Root').localTransform.slice(12, 15)), [5, 0, 0], 1e-5, 'load subLayers time');
    assert.deepEqual(
        subCalls.map(c => c.url).sort(),
        [
            'https://assets.test/usd/sublayers_base.usda',
            'https://assets.test/usd/sublayers_main.usda',
            'https://assets.test/usd/sublayers_overlay.usda'
        ]
    );
    const refLayer = String.raw`#usda 1.0
(
    defaultPrim = "Root"
)
def Xform "Root"
{
    double3 xformOp:translate.timeSamples = {
        0: (0, 0, 0),
        10: (10, 0, 0),
    }
    uniform token[] xformOpOrder = ["xformOp:translate"]
    def Mesh "T"
    {
        int[] faceVertexCounts = [3]
        int[] faceVertexIndices = [0, 1, 2]
        point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
        uniform token subdivisionScheme = "none"
    }
}`;
    const refWithOffset = String.raw`#usda 1.0
(
    defaultPrim = "Root"
)
def Xform "Root"
{
    def Xform "Inst" (
        references = @ref.usda@</Root> (offset = 100; scale = 2)
    )
    {
    }
    def Xform "Pay" (
        payload = @ref.usda@</Root> (offset = 50; scale = 0.5)
    )
    {
    }
}`;
    for (const [time, refTx, payTx] of [[100, 0, 0], [110, 5, 0], [120, 10, 5]]) {
        const refModel = loader.parse(refWithOffset, { resources: { 'ref.usda': refLayer }, time });
        assertNear(Array.from(nodeAt(refModel, '/Root/Inst').localTransform.slice(12, 15)), [refTx, 0, 0], 1e-5, `reference layerOffset time=${time}`);
        const expectedPay = time <= 50 ? 0 : Math.min(10, (time - 50) / 0.5 * 1);
        assertNear(Array.from(nodeAt(refModel, '/Root/Pay').localTransform.slice(12, 15)), [expectedPay, 0, 0], 1e-5, `payload layerOffset time=${time}`);
    }
    const subRefBase = String.raw`#usda 1.0
(
    defaultPrim = "Root"
)
def Xform "Root"
{
    def Xform "Inst" (
        references = @ref.usda@</Root> (offset = 10; scale = 2)
    )
    {
    }
}`;
    const subRefMain = String.raw`#usda 1.0
(
    defaultPrim = "Root"
    subLayers = [@subref_base.usda@ (offset = 2; scale = 3)]
)
def Xform "Root"
{
}`;
    for (const [time, expected] of [[32, 0], [62, 5], [92, 10]]) {
        const model = loader.parse(subRefMain, {
            resources: { 'subref_base.usda': subRefBase, 'ref.usda': refLayer },
            time
        });
        assertNear(
            Array.from(nodeAt(model, '/Root/Inst').localTransform.slice(12, 15)),
            [expected, 0, 0],
            1e-5,
            `subLayer + reference layerOffset 复合 time=${time}`
        );
        assert.deepEqual(model.metadata.limitations, []);
    }

    // 8.4 Chained / nested variant selection (USDA + USDC)
    for (const file of ['variants_chain.usda', 'variants_chain.usdc']) {
        const model = modelFromFile(file);
        assertModelContract(model, file);
        assert.deepEqual(model.meshes.map(m => m.name).sort(), ['B2', 'M2'], `${file} chained variants`);
        assertNear(vertexGroups(meshAt(model, '/Root/Chained/M2'))[0], [2, 0, 0, 1], 1e-5, `${file} M2`);
        assertNear(vertexGroups(meshAt(model, '/Root/Both/B2'))[0], [2, 2, 0, 1], 1e-5, `${file} B2`);
        assert.deepEqual(model.metadata.limitations, [], `${file} limitations`);
    }
    const variantOne = loader.parse(
        readText('variants_chain.usda').replace('variants = { string inner = "two" }', 'variants = { string inner = "one" }')
    );
    assert.deepEqual(variantOne.meshes.map(m => m.name).sort(), ['B2', 'M1']);
    const variantThree = loader.parse(String.raw`#usda 1.0
(
    defaultPrim = "Root"
)
def Xform "Root"
{
    def Xform "V" (
        variantSets = ["a"]
        variants = { string a = "one" }
    )
    {
        variantSet "a" = {
            "one" (
                variants = { string b = "two" }
            )
            {
                variantSet "b" = {
                    "two" (
                        variants = { string c = "three" }
                    )
                    {
                        variantSet "c" = {
                            "three" {
                                def Mesh "Deep"
                                {
                                    int[] faceVertexCounts = [3]
                                    int[] faceVertexIndices = [0, 1, 2]
                                    point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
                                    uniform token subdivisionScheme = "none"
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}`);
    assert.deepEqual(variantThree.meshes.map(m => m.name), ['Deep']);
    assert.deepEqual(variantThree.metadata.limitations, []);

    const variantPart = String.raw`#usda 1.0
(
    defaultPrim = "Part"
)
def Xform "Part" (
    variantSets = ["look"]
    variants = { string look = "lo" }
)
{
    variantSet "look" = {
        "hi" {
            def Mesh "Hi" {
                int[] faceVertexCounts = [3]
                int[] faceVertexIndices = [0, 1, 2]
                point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
                uniform token subdivisionScheme = "none"
            }
        }
        "lo" {
            def Mesh "Lo" {
                int[] faceVertexCounts = [3]
                int[] faceVertexIndices = [0, 1, 2]
                point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
                uniform token subdivisionScheme = "none"
            }
        }
    }
}`;
    const variantMain = String.raw`#usda 1.0
(
    defaultPrim = "Root"
)
def Xform "Root"
{
    def Xform "Inst" (
        references = @part.usda@</Part>
        variantSets = ["look"]
        variants = { string look = "hi" }
    )
    {
    }
}`;
    const variantRef = loader.parse(variantMain, { resources: { 'part.usda': variantPart } });
    assert.deepEqual(variantRef.meshes.map(m => m.name), ['Hi'], '引用上的 variants 选择应覆盖被引用层的选择');
    assert.deepEqual(variantRef.metadata.limitations, []);

    // 8.5 Advanced CollectionAPI semantics + cross-reference remapping
    for (const file of ['collections_advanced.usda', 'collections_advanced.usdc']) {
        const model = modelFromFile(file);
        assertModelContract(model, file);
        assert.equal(meshAt(model, '/Root/GroupA/Included').faces[0].material, 'MatRed', `${file} membershipExpression include`);
        assert.equal(meshAt(model, '/Root/GroupA/Excluded').faces[0].material, 'MatBlue', `${file} membershipExpression exclude`);
        assert.equal(meshAt(model, '/Root/Outside').faces[0].material, 'MatBlue', `${file} outside`);
        assert.deepEqual(model.metadata.limitations, [], `${file} limitations`);
    }
    const meshDef = (name, indent = '') => `${indent}def Mesh "${name}"
${indent}{
${indent}    int[] faceVertexCounts = [3]
${indent}    int[] faceVertexIndices = [0, 1, 2]
${indent}    point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
${indent}    uniform token subdivisionScheme = "none"
${indent}}
`;
    const matDef = (name, color) => `    def Material "${name}"
    {
        token outputs:surface.connect = </Root/${name}/S.outputs:surface>
        def Shader "S"
        {
            uniform token info:id = "UsdPreviewSurface"
            color3f inputs:diffuseColor = (${color})
            token outputs:surface
        }
    }
`;
    const exprModel = loader.parse(`#usda 1.0
(
    defaultPrim = "Root"
)
def Xform "Root" (
    prepend apiSchemas = ["MaterialBindingAPI", "CollectionAPI:materialBind:set"]
)
{
    rel material:binding:collection:set = [</Root.collection:materialBind:set>, </Root/Red>]
    string collection:materialBind:set:membershipExpression = "(//Root/A// - //Root/A/Skip) | //Root/C//"
    token collection:materialBind:set:expansionRule = "expandPrims"
    def Xform "A"
    {
${meshDef('In', '        ')}${meshDef('Skip', '        ')}
    }
    def Xform "B"
    {
${meshDef('Out', '        ')}
    }
    def Xform "C"
    {
${meshDef('Match', '        ')}
    }
${matDef('Red', '1, 0, 0')}}
`);
    assert.equal(meshAt(exprModel, '/Root/A/In').faces[0].material, 'Red');
    assert.equal(meshAt(exprModel, '/Root/A/Skip').faces[0].material, undefined);
    assert.equal(meshAt(exprModel, '/Root/B/Out').faces[0].material, undefined);
    assert.equal(meshAt(exprModel, '/Root/C/Match').faces[0].material, 'Red');
    const expansionModel = (rule) => loader.parse(`#usda 1.0
(
    defaultPrim = "Root"
)
def Xform "Root" (
    prepend apiSchemas = ["MaterialBindingAPI", "CollectionAPI:materialBind:set"]
)
{
    rel material:binding:collection:set = [</Root.collection:materialBind:set>, </Root/Red>]
    rel collection:materialBind:set:includes = [</Root/Scope/MeshRoot>]
    token collection:materialBind:set:expansionRule = "${rule}"
    def Scope "Scope"
    {
        def Mesh "MeshRoot"
        {
            int[] faceVertexCounts = [3]
            int[] faceVertexIndices = [0, 1, 2]
            point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
            uniform token subdivisionScheme = "none"
            def Mesh "Child"
            {
                int[] faceVertexCounts = [3]
                int[] faceVertexIndices = [0, 1, 2]
                point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
                uniform token subdivisionScheme = "none"
            }
        }
    }
${matDef('Red', '1, 0, 0')}}
`);
    const explicitOnly = expansionModel('explicitOnly');
    assert.equal(meshAt(explicitOnly, '/Root/Scope/MeshRoot').faces[0].material, 'Red');
    assert.equal(meshAt(explicitOnly, '/Root/Scope/MeshRoot/Child').faces[0].material, undefined);
    const expandPrims = expansionModel('expandPrims');
    assert.equal(meshAt(expandPrims, '/Root/Scope/MeshRoot').faces[0].material, 'Red');
    assert.equal(meshAt(expandPrims, '/Root/Scope/MeshRoot/Child').faces[0].material, 'Red');
    const expandBoth = expansionModel('expandPrimsAndProperties');
    assert.equal(meshAt(expandBoth, '/Root/Scope/MeshRoot/Child').faces[0].material, 'Red');
    const rootIncluded = loader.parse(`#usda 1.0
(
    defaultPrim = "Root"
)
def Xform "Root" (
    prepend apiSchemas = ["MaterialBindingAPI", "CollectionAPI:materialBind:set"]
)
{
    rel material:binding:collection:set = [</Root.collection:materialBind:set>, </Root/Red>]
    bool collection:materialBind:set:includeRoot = 0
    token collection:materialBind:set:expansionRule = "expandPrims"
    def Mesh "M"
    {
        int[] faceVertexCounts = [3]
        int[] faceVertexIndices = [0, 1, 2]
        point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
        uniform token subdivisionScheme = "none"
    }
${matDef('Red', '1, 0, 0')}}
`);
    assert.equal(meshAt(rootIncluded, '/Root/M').faces[0].material, undefined, 'includeRoot=false 且无 includes 时集合为空');
    const modeExclude = loader.parse(`#usda 1.0
(
    defaultPrim = "Root"
)
def Xform "Root" (
    prepend apiSchemas = ["MaterialBindingAPI", "CollectionAPI:materialBind:set"]
)
{
    rel material:binding:collection:set = [</Root.collection:materialBind:set>, </Root/Red>]
    rel collection:materialBind:set:includes = [</Root/A>]
    token collection:materialBind:set:mode = "exclude"
    token collection:materialBind:set:expansionRule = "expandPrims"
    def Mesh "A"
    {
        int[] faceVertexCounts = [3]
        int[] faceVertexIndices = [0, 1, 2]
        point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
        uniform token subdivisionScheme = "none"
    }
    def Mesh "B"
    {
        int[] faceVertexCounts = [3]
        int[] faceVertexIndices = [0, 1, 2]
        point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
        uniform token subdivisionScheme = "none"
    }
${matDef('Red', '1, 0, 0')}}
`);
    assert.equal(meshAt(modeExclude, '/Root/A').faces[0].material, undefined);
    assert.equal(meshAt(modeExclude, '/Root/B').faces[0].material, 'Red');
    const collPart = String.raw`#usda 1.0
(
    defaultPrim = "Part"
)
def Xform "Part" (
    prepend apiSchemas = ["MaterialBindingAPI", "CollectionAPI:materialBind:set"]
)
{
    rel material:binding:collection:set = [</Part.collection:materialBind:set>, </Part/Mat>]
    string collection:materialBind:set:membershipExpression = "//Part/In// - //Part/In/Skip"
    token collection:materialBind:set:expansionRule = "expandPrims"
    def Scope "In"
    {
        def Mesh "A"
        {
            int[] faceVertexCounts = [3]
            int[] faceVertexIndices = [0, 1, 2]
            point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
            uniform token subdivisionScheme = "none"
        }
        def Mesh "Skip"
        {
            int[] faceVertexCounts = [3]
            int[] faceVertexIndices = [0, 1, 2]
            point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
            uniform token subdivisionScheme = "none"
        }
    }
    def Mesh "Out"
    {
        int[] faceVertexCounts = [3]
        int[] faceVertexIndices = [0, 1, 2]
        point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
        uniform token subdivisionScheme = "none"
    }
    def Material "Mat"
    {
        token outputs:surface.connect = </Part/Mat/S.outputs:surface>
        def Shader "S"
        {
            uniform token info:id = "UsdPreviewSurface"
            color3f inputs:diffuseColor = (1, 0, 0)
            token outputs:surface
        }
    }
}`;
    const collMain = String.raw`#usda 1.0
(
    defaultPrim = "Root"
)
def Xform "Root"
{
    def Xform "Inst" (
        references = @part.usda@</Part>
    )
    {
    }
}`;
    const collRef = loader.parse(collMain, { resources: { 'part.usda': collPart } });
    assert.equal(meshAt(collRef, '/Root/Inst/In/A').faces[0].material, 'Mat');
    assert.equal(meshAt(collRef, '/Root/Inst/In/Skip').faces[0].material, undefined);
    assert.equal(meshAt(collRef, '/Root/Inst/Out').faces[0].material, undefined);
    assert.deepEqual(collRef.metadata.limitations, []);

    // 8.6 Relocates (USDA + Crate 0.11 USDC) and referenced-layer relocates
    for (const file of ['relocates.usda', 'relocates.usdc']) {
        const model = modelFromFile(file);
        assertModelContract(model, file);
        assert.equal(model.metadata.version, file.endsWith('.usdc') ? '0.11.0' : '1.0');
        assert.deepEqual(model.nodes.map(n => n.id), ['/Root', '/Root/New', '/Root/New/Tri']);
        assert.equal(model.meshes.length, 1);
        const tri = meshAt(model, '/Root/New/Tri');
        assert.equal(tri.faces[0].material, 'Mat');
        assertNear(vertexGroups(tri)[0], [1, 0, 0, 1], 1e-5, `${file} relocated transform`);
        assertNear([model.materials.Mat.diffuse.x, model.materials.Mat.diffuse.y, model.materials.Mat.diffuse.z], [1, 0, 0], 1e-6, `${file} material remap`);
        assert.deepEqual(model.metadata.limitations, []);
    }
    const relocPart = String.raw`#usda 1.0
(
    defaultPrim = "Part"
    relocates = {
        </Part/Old>: </Part/New>
    }
)
def Xform "Part"
{
    def Xform "Old"
    {
        def Mesh "Tri" (
            prepend apiSchemas = ["MaterialBindingAPI"]
        )
        {
            int[] faceVertexCounts = [3]
            int[] faceVertexIndices = [0, 1, 2]
            point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
            uniform token subdivisionScheme = "none"
            rel material:binding = </Part/Old/Mat>
        }
        def Material "Mat"
        {
            token outputs:surface.connect = </Part/Old/Mat/S.outputs:surface>
            def Shader "S"
            {
                uniform token info:id = "UsdPreviewSurface"
                color3f inputs:diffuseColor = (0, 0, 1)
                token outputs:surface
            }
        }
    }
}`;
    const relocRef = loader.parse(collMain, { resources: { 'part.usda': relocPart } });
    assert.equal(relocRef.nodes.some(n => n.id?.includes('/Old')), false);
    assert.equal(meshAt(relocRef, '/Root/Inst/New/Tri').faces[0].material, 'Mat');
    assertNear(relocRef.materials.Mat.diffuse.z, 1, 1e-6, '引用层 relocates 材质重映射');

    // 8.7 Shader graph: texture options/UV transform, math nodes, procedural limitation
    const shaderRes = { 'textures/albedo.png': texPng };
    for (const file of ['shader_graph.usda', 'shader_graph.usdc']) {
        const model = loader.parse(
            file.endsWith('.usdc') ? readBytes(file) : readText(file),
            { resources: shaderRes }
        );
        assertModelContract(model, file);
        const mat = model.materials.Mat;
        assert.ok(mat.diffuseMap, `${file} diffuseMap`);
        assert.equal(mat.diffuseMap.file, 'textures/albedo.png');
        assert.deepEqual(Array.from(mat.diffuseMap.embeddedContent), Array.from(texPng));
        assert.equal(mat.diffuseMap.options.colorspace, 'sRGB');
        assert.equal(mat.diffuseMap.options.wrapModeU, 'repeat');
        assert.equal(mat.diffuseMap.options.wrapModeV, 'clamp');
        assertNear(mat.diffuseMap.options.scale, [2, 2, 2, 1], 1e-5, `${file} texture scale`);
        assertNear(mat.diffuseMap.options.bias, [0.05, 0.05, 0.05, 0], 1e-5, `${file} texture bias`);
        assertNear(mat.diffuseMap.options.fallback, [0.5, 0.25, 0.125, 1], 1e-5, `${file} texture fallback`);
        assertNear(mat.diffuseMap.translation, [0.5, 0.25], 1e-5, `${file} UV translation`);
        assertNear(mat.diffuseMap.scaling, [2, 3], 1e-5, `${file} UV scale`);
        assertNear(mat.diffuseMap.rotation, [0, 0, 90], 1e-5, `${file} UV rotation`);
        assert.equal(mat.diffuseMap.uvSet, 'st');
        assert.equal(mat.diffuseMap.options.uvTransform.rotation, 90);
        assert.equal(model.metadata.limitations.length, 0);
    }
    const mathGraph = loader.parse(String.raw`#usda 1.0
(
    defaultPrim = "M"
)
def Material "M"
{
    token outputs:surface.connect = </M/Surface.outputs:surface>
    def Shader "Surface"
    {
        uniform token info:id = "UsdPreviewSurface"
        color3f inputs:diffuseColor.connect = </M/Mul.outputs:result>
        color3f inputs:specularColor.connect = </M/SpecMul.outputs:result>
        color3f inputs:emissiveColor.connect = </M/EmisMix.outputs:result>
        float inputs:roughness.connect = </M/RoughMix.outputs:result>
        float inputs:metallic.connect = </M/MetalAdd.outputs:result>
        float inputs:clearcoat.connect = </M/ClearLerp.outputs:result>
        float inputs:opacity.connect = </M/OpacityClamp.outputs:result>
        float inputs:sheenRoughness.connect = </M/SheenPow.outputs:result>
        float inputs:anisotropy = 0.4
        float inputs:anisotropyRotation = 30
        color3f inputs:sheenColor = (0.1, 0.2, 0.3)
        float inputs:opacityThreshold = 0.5
        float inputs:occlusion = 0.7
        float inputs:displacement = 0.1
        token outputs:surface
    }
    def Shader "Tex"
    {
        uniform token info:id = "UsdUVTexture"
        asset inputs:file = @tex.png@
        float4 inputs:scale = (2, 2, 2, 1)
        float4 inputs:bias = (0.1, 0.1, 0.1, 0)
        float4 inputs:fallback = (0.5, 0.25, 0.125, 1)
        float3 outputs:rgb
    }
    def Shader "Mul"
    {
        uniform token info:id = "UsdMultiply"
        float3 inputs:a.connect = </M/Tex.outputs:rgb>
        color3f inputs:b = (0.5, 0.5, 0.5)
        float3 outputs:result
    }
    def Shader "RoughMix"
    {
        uniform token info:id = "UsdMix"
        float inputs:a = 0.2
        float inputs:b = 0.8
        float inputs:mix = 0.5
        float outputs:result
    }
    def Shader "MetalAdd"
    {
        uniform token info:id = "UsdAdd"
        float inputs:a = 0.1
        float inputs:b = 0.15
        float outputs:result
    }
    def Shader "ClearLerp"
    {
        uniform token info:id = "UsdLerp"
        float inputs:a = 0.1
        float inputs:b = 0.9
        float inputs:t = 0.25
        float outputs:result
    }
    def Shader "SumOpacity"
    {
        uniform token info:id = "UsdAdd"
        float inputs:a = 0.6
        float inputs:b = 0.6
        float outputs:result
    }
    def Shader "OpacityClamp"
    {
        uniform token info:id = "UsdClamp"
        float inputs:in.connect = </M/SumOpacity.outputs:result>
        float inputs:low = 0
        float inputs:high = 1
        float outputs:result
    }
    def Shader "SpecMul"
    {
        uniform token info:id = "UsdMultiply"
        float3 inputs:a = (0.8, 0.4, 0.2)
        float3 inputs:b = (0.5, 0.5, 0.5)
        float3 outputs:result
    }
    def Shader "EmisMix"
    {
        uniform token info:id = "UsdMix"
        color3f inputs:a = (0.2, 0.1, 0.0)
        color3f inputs:b = (0.0, 0.1, 0.2)
        float inputs:mix = 0.25
        color3f outputs:result
    }
    def Shader "SheenPow"
    {
        uniform token info:id = "UsdPower"
        float inputs:a = 0.5
        float inputs:b = 2
        float outputs:result
    }
}`, { baseUrl: 'https://assets.test/usd/main.usda', resources: { 'tex.png': 'TEX' } });
    const mathMat = mathGraph.materials.M;
    assertNear([mathMat.diffuse.x, mathMat.diffuse.y, mathMat.diffuse.z], [0.55, 0.3, 0.175], 1e-5, 'multiply texture fallback constant');
    assertNear([mathMat.specular.x, mathMat.specular.y, mathMat.specular.z], [0.4, 0.2, 0.1], 1e-5, 'multiply constant colors');
    assertNear([mathMat.emissive.x, mathMat.emissive.y, mathMat.emissive.z], [0.15, 0.1, 0.05], 1e-5, 'Mix color');
    assertNear([mathMat.roughness, mathMat.metallic, mathMat.clearcoat, mathMat.opacity, mathMat.sheenRoughness], [0.5, 0.25, 0.3, 1, 0.25], 1e-5, 'math node scalar chain');
    assert.equal(mathMat.anisotropy, 0.4);
    assert.equal(mathMat.anisotropyRotation, 30);
    assert.equal(mathMat.opacityThreshold, 0.5);
    assert.equal(mathMat.occlusion, 0.7);
    assert.equal(mathMat.displacement, 0.1);
    assertNear([mathMat.sheenColor.x, mathMat.sheenColor.y, mathMat.sheenColor.z], [0.1, 0.2, 0.3], 1e-6, 'sheenColor');
    assert.ok(mathMat.shaderGraphNodes.includes('UsdMultiply'));
    assert.ok(mathMat.shaderGraphNodes.includes('UsdMix'));
    assert.ok(mathMat.shaderGraphNodes.includes('UsdAdd'));
    assert.ok(mathMat.shaderGraphNodes.includes('UsdLerp'));
    assert.ok(mathMat.shaderGraphNodes.includes('UsdClamp'));
    assert.ok(mathMat.shaderGraphNodes.includes('UsdPower'));
    assert.ok(mathGraph.metadata.limitations.some(line => line.includes('UsdUVTexture') && line.includes('fallback')));
    const proceduralGraph = loader.parse(String.raw`#usda 1.0
(
    defaultPrim = "M"
)
def Material "M"
{
    token outputs:surface.connect = </M/Surface.outputs:surface>
    def Shader "Surface"
    {
        uniform token info:id = "UsdPreviewSurface"
        color3f inputs:diffuseColor = (0.3, 0.4, 0.5)
        float inputs:roughness.connect = </M/Noise.outputs:result>
        token outputs:surface
    }
    def Shader "Noise"
    {
        uniform token info:id = "MyProceduralNoise"
        float outputs:result
    }
}`);
    assert.ok(proceduralGraph.metadata.limitations.some(line => line.includes('不支持的着色器节点 MyProceduralNoise')));
    assert.equal(proceduralGraph.materials.M.diffuse.x, 0.3);

    // 8.8 Subdivision: Catmull-Clark closed/boundary, bilinear, Loop, creases
    for (const file of ['subdivision.usda', 'subdivision.usdc']) {
        const model = modelFromFile(file);
        assertModelContract(model, file);
        assert.deepEqual(model.metadata.limitations, [], `${file} limitations`);
        const closed = findMeshByName(model, 'ClosedCube');
        assert.equal(closed.subdivisionScheme, 'catmullClark');
        assert.equal(closed.subdivisionApplied, true);
        assert.equal(closed.subdivisionLevel, 1);
        assert.equal(closed.faces.length, 24);
        assert.equal(closed.vertices.length / 4, 26);
        assert.equal(closed.textureCoordinates.length, 24 * 4 * 2);
        assert.equal(closed.colors.length, 24 * 4 * 3);
        assert.equal(closed.normals.length, 24 * 4 * 3);
        assert.equal(closed.faces[0].material, 'Mat');
        assertNear(meshBounds(closed).min, [-1, -1, -1], 1e-5, `${file} closed bounds min`);
        assertNear(meshBounds(closed).max, [1, 1, 1], 1e-5, `${file} closed bounds max`);
        const open = findMeshByName(model, 'OpenGrid');
        assert.equal(open.faces.length, 8);
        assert.equal(open.vertices.length / 4, 15);
        assert.ok(
            vertexGroups(open).some(v => Math.abs(v[0] - 0.125) < 1e-5 && Math.abs(v[1] - 0.125) < 1e-5 && Math.abs(v[2]) < 1e-5),
            '边界角点应按 (n1 + 6P + n2)/8 规则收缩'
        );
        const bilinear = findMeshByName(model, 'BilinearQuad');
        assert.equal(bilinear.faces.length, 4);
        assert.equal(bilinear.vertices.length / 4, 9);
        assert.equal(bilinear.textureCoordinates.length, 4 * 4 * 2);
        const loop = findMeshByName(model, 'LoopTri');
        assert.equal(loop.faces.length, 4);
        assert.equal(loop.vertices.length / 4, 6);
        const creased = findMeshByName(model, 'CreasedCube');
        assert.equal(creased.faces.length, 24);
        assert.equal(creased.vertices.length / 4, 26);
    }
    const subUsda = modelFromFile('subdivision.usda');
    const subUsdc = modelFromFile('subdivision.usdc');
    for (const name of ['ClosedCube', 'OpenGrid', 'BilinearQuad', 'LoopTri', 'CreasedCube']) {
        assertMeshEqual(findMeshByName(subUsda, name), findMeshByName(subUsdc, name), 1e-4, `subdivision parity ${name}`);
    }
    const subLevel2 = loader.parse(readText('subdivision.usda'), { subdivisionLevel: 2 });
    assert.equal(findMeshByName(subLevel2, 'ClosedCube').faces.length, 96);
    assert.equal(findMeshByName(subLevel2, 'LoopTri').faces.length, 16);
    const loopQuad = loader.parse(String.raw`#usda 1.0
def Mesh "Q"
{
    int[] faceVertexCounts = [4]
    int[] faceVertexIndices = [0, 1, 2, 3]
    point3f[] points = [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0)]
    uniform token subdivisionScheme = "loop"
}`);
    assert.equal(loopQuad.meshes[0].subdivisionApplied, false);
    assert.equal(loopQuad.meshes[0].faces.length, 1);
    assert.ok(loopQuad.metadata.limitations.some(line => line.includes('Loop') && line.includes('cage')));
    const unknownScheme = loader.parse(String.raw`#usda 1.0
def Mesh "Q"
{
    int[] faceVertexCounts = [3]
    int[] faceVertexIndices = [0, 1, 2]
    point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
    uniform token subdivisionScheme = "weirdScheme"
}`);
    assert.equal(unknownScheme.meshes[0].subdivisionApplied, false);
    assert.ok(unknownScheme.metadata.limitations.some(line => line.includes('weirdScheme')));

    // 8.9 External textures: out-of-package relative load with bytes; parse resources
    const extCalls = [];
    const extMain = String.raw`#usda 1.0
(
    defaultPrim = "Root"
)
def Xform "Root"
{
    def Material "Mat"
    {
        token outputs:surface.connect = </Root/Mat/S.outputs:surface>
        def Shader "S"
        {
            uniform token info:id = "UsdPreviewSurface"
            color3f inputs:diffuseColor.connect = </Root/Mat/Tex.outputs:rgb>
            token outputs:surface
        }
        def Shader "Tex"
        {
            uniform token info:id = "UsdUVTexture"
            asset inputs:file = @../textures/albedo.png@
            float3 outputs:rgb
        }
    }
}`;
    const extLoaded = await loader.load('https://assets.test/usd/sub/main.usda', {
        fetch: async (url) => {
            extCalls.push(String(url));
            if (String(url) === 'https://assets.test/usd/sub/main.usda') return new Response(extMain, { status: 200 });
            if (String(url) === 'https://assets.test/usd/textures/albedo.png') return new Response(texPng, { status: 200 });
            return new Response('missing', { status: 404, statusText: 'Not Found' });
        }
    });
    assert.deepEqual(extCalls, [
        'https://assets.test/usd/sub/main.usda',
        'https://assets.test/usd/textures/albedo.png'
    ]);
    assert.equal(extLoaded.materials.Mat.diffuseMap.file, 'https://assets.test/usd/textures/albedo.png');
    assert.deepEqual(Array.from(extLoaded.materials.Mat.diffuseMap.externalContent), Array.from(texPng));
    const extParsed = loader.parse(extMain, {
        baseUrl: 'https://assets.test/usd/sub/main.usda',
        resources: { 'https://assets.test/usd/textures/albedo.png': texPng }
    });
    assert.equal(extParsed.materials.Mat.diffuseMap.file, 'https://assets.test/usd/textures/albedo.png');
    assert.deepEqual(Array.from(extParsed.materials.Mat.diffuseMap.embeddedContent), Array.from(texPng));

    // 8.10 USDC Crate versions: 0.4–0.16 accepted with version-specific
    // array layouts / value types; futures beyond 0.16 are rejected.
    for (const minor of [9, 10, 12, 13, 14, 15, 16]) {
        const bytes = readBytes('variant.usdc').slice();
        bytes[9] = minor;
        bytes[10] = 0;
        const model = loader.parse(bytes);
        assertModelContract(model, `variant usdc 0.${minor}`);
        assert.equal(model.metadata.version, `0.${minor}.0`);
        assert.deepEqual(model.meshes.map(m => m.name).sort(), ['BaseTri', 'P', 'VarMesh']);
        assert.deepEqual(model.metadata.limitations, []);
    }
    for (const minor of [4, 5, 6, 7]) {
        const model = loader.parse(readBytes(`crate_legacy_0${minor}.usdc`));
        assertModelContract(model, `crate legacy 0.${minor}`);
        assert.equal(model.metadata.version, `0.${minor}.0`);
        assert.deepEqual(model.metadata.limitations, []);
    }
    const future = readBytes('variant.usdc').slice();
    future[9] = 17;
    assert.throws(() => loader.parse(future), /不支持 USDC Crate 版本 0\.17\.0/);
}


// ---------------------------------------------------------------------------
// 9. Full USD completion regression: curves/NURBS/TetMesh, shader sampling/
//    UDIM/animation, splines, array edits, instance primvars, full
//    SdfPathExpression collections, list-op composition, Crate 0.4-0.14,
//    missing layers, relocates edge cases, purpose inheritance and exact
//    fractional Catmull-Clark creasing.
// ---------------------------------------------------------------------------
{
    // 9.1 Curves / NURBS surfaces / TetMesh (USDA + USDC parity + tube mode).
    const geomUsda = modelFromFile('geometry_curves.usda');
    const geomUsdc = modelFromFile('geometry_curves.usdc');
    for (const [label, model] of [['geometry_curves.usda', geomUsda], ['geometry_curves.usdc', geomUsdc]]) {
        assertModelContract(model, label);
        assert.deepEqual(model.metadata.unsupportedPrims, [], `${label} unsupportedPrims`);
        assert.deepEqual(model.metadata.limitations, [], `${label} limitations`);
    }
    const lineNode = (model, name) => model.nodes.find(n => n.id === `/Root/${name}`);
    const lineMesh = (model, name) => model.meshes[lineNode(model, name).meshIndex];
    for (const [label, model] of [['usda', geomUsda], ['usdc', geomUsdc]]) {
        const linear = lineMesh(model, 'Linear');
        assert.equal(linear.type, 'line', `${label} Linear type`);
        assert.equal(linear.vertices.length / 4, 4, `${label} Linear points`);
        assert.equal(linear.lines.length, 1, `${label} Linear lines`);
        assert.equal(linear.lines[0].length, 4, `${label} Linear polyline`);
        assert.equal(linear.primitiveType, 'BasisCurves');
        assert.deepEqual(Array.from(linear.colors.slice(0, 3)).map(x => Math.round(x * 1000) / 1000), [0.9, 0.1, 0.1], `${label} curve displayColor`);
        const bez = lineMesh(model, 'CubicBezier');
        assert.equal(bez.lines[0].length, 17, `${label} Bezier samples`);
        assert.ok(bez.lines[0].every(i => i >= 0 && i < bez.vertices.length / 4));
        assert.equal(lineMesh(model, 'CubicCatmull').lines[0].length, 65, `${label} Catmull-Rom samples`);
        const nurbs = lineMesh(model, 'NurbsCurve');
        assert.equal(nurbs.vertices.length / 4, 33, `${label} NURBS samples`);
        assertNear(Array.from(nurbs.vertices.slice(0, 3)), [0, 0, 0], 1e-5, `${label} NURBS start`);
        assertNear(Array.from(nurbs.vertices.slice(32 * 4, 32 * 4 + 3)), [3, 0, 0], 1e-5, `${label} NURBS end`);
        assert.equal(lineMesh(model, 'Hermite').lines[0].length, 33, `${label} Hermite samples`);
        const patch = lineMesh(model, 'Patch');
        assert.equal(patch.type, 'mesh', `${label} NurbsPatch mesh`);
        assert.ok(patch.faces.length === 288, `${label} NurbsPatch triangles ${patch.faces.length}`);
        assert.ok(patch.textureCoordinates && patch.textureCoordinates.length > 0, `${label} NurbsPatch UV`);
        assert.ok(patch.normals && patch.normals.length > 0, `${label} NurbsPatch normals`);
        const tet = lineMesh(model, 'Tet');
        assert.equal(tet.faces.length, 4, `${label} Tet surface faces`);
        assert.equal(tet.tetrahedronCount, 1, `${label} Tet count`);
        assert.ok(Math.abs(tet.tetrahedralVolume - 1 / 6) < 1e-6, `${label} Tet volume`);
        assert.deepEqual(Array.from(tet.faces[0].vertexIndices).sort(), [0, 1, 2], `${label} Tet face indices`);
    }
    for (const name of ['Linear', 'CubicBezier', 'CubicCatmull', 'NurbsCurve', 'Hermite', 'Patch', 'Tet']) {
        assertMeshEqual(lineMesh(geomUsda, name), lineMesh(geomUsdc, name), 1e-4, `geometry parity ${name}`);
    }
    const tubes = loader.parse(readText('geometry_curves.usda'), { curvesAsTubes: true, curveTessellation: 8 });
    assert.deepEqual(tubes.metadata.limitations, []);
    for (const name of ['Linear', 'CubicBezier', 'NurbsCurve', 'Hermite']) {
        const mesh = lineMesh(tubes, name);
        assert.equal(mesh.type, 'mesh', `tube ${name}`);
        assert.ok(mesh.faces.length > 0, `tube ${name} faces`);
        assert.ok(mesh.textureCoordinates.length > 0 && mesh.normals.length > 0, `tube ${name} attrs`);
    }

    // 9.2 Shader: UDIM expansion, animated texture parameters/material inputs,
    // real PNG/JPEG sampling and procedural nodes.
    const shaderResources = {
        'textures/checker.1001.png': new Uint8Array(fs.readFileSync(path.join(ASSET_DIR, 'textures/checker.1001.png'))),
        'textures/checker.1011.png': new Uint8Array(fs.readFileSync(path.join(ASSET_DIR, 'textures/checker.1011.png')))
    };
    for (const file of ['shader_udim.usda', 'shader_udim.usdc']) {
        const bytes = file.endsWith('.usdc') ? readBytes(file) : readText(file);
        const model = loader.parse(bytes, { resources: shaderResources, time: 10 });
        assertModelContract(model, file);
        assert.deepEqual(model.metadata.limitations, [], `${file} limitations`);
        const map = model.materials.Mat.diffuseMap;
        assert.ok(map && Array.isArray(map.udimTiles), `${file} udimTiles`);
        assert.deepEqual(map.udimTiles.map(t => t.udim), [1001, 1011], `${file} udim ids`);
        assert.equal(map.udimTiles[0].file, 'textures/checker.1001.png');
        assert.equal(map.udimTiles[1].file, 'textures/checker.1011.png');
        assert.deepEqual(Array.from(map.udimTiles[0].embeddedContent), Array.from(shaderResources['textures/checker.1001.png']));
        assertNear(map.options.scale, [2, 2, 2, 1], 1e-5, `${file} animated texture scale @10`);
        assert.equal(map.options.colorspace, 'sRGB');
        assert.equal(map.options.wrapModeU, 'repeat');
        assert.equal(map.options.wrapModeV, 'clamp');
    }
    // UDIM 展开也必须识别按解析后绝对 URL 存放的 resources 键。
    const absoluteShaderResources = {
        'https://example.test/assets/textures/checker.1001.png': shaderResources['textures/checker.1001.png'],
        'https://example.test/assets/textures/checker.1011.png': shaderResources['textures/checker.1011.png']
    };
    const absoluteUdim = loader.parse(readText('shader_udim.usda'), {
        baseUrl: 'https://example.test/assets/scene.usda',
        resources: absoluteShaderResources,
        time: 10
    });
    const absoluteUdimMap = absoluteUdim.materials.Mat.diffuseMap;
    assert.deepEqual(absoluteUdimMap.udimTiles.map(t => t.udim), [1001, 1011], 'UDIM resolved-URL resources');
    assert.equal(absoluteUdimMap.udimTiles[0].file, 'https://example.test/assets/textures/checker.1001.png');
    assert.ok(absoluteUdimMap.udimTiles[0].embeddedContent?.length > 0, 'UDIM absolute resource bytes');
    assert.ok(!absoluteUdim.metadata.limitations.some(l => /UDIM/.test(l)), 'UDIM absolute resource limitations');
    const shaderTime0 = loader.parse(readText('shader_udim.usda'), { resources: shaderResources, time: 0 });
    assertNear(shaderTime0.materials.Mat.diffuseMap.options.scale, [1, 1, 1, 1], 1e-6, 'shader scale @0');
    const animMat = loader.parse(`#usda 1.0
(
    defaultPrim = "M"
)
def Material "M"
{
    token outputs:surface.connect = </M/S.outputs:surface>
    def Shader "S"
    {
        uniform token info:id = "UsdPreviewSurface"
        color3f inputs:diffuseColor.timeSamples = {
            0: (1, 0, 0),
            10: (0, 0, 1),
        }
        float inputs:roughness.timeSamples = {
            0: 0.2,
            10: 0.8,
        }
        token outputs:surface
    }
}`, { time: 5 });
    assertNear([animMat.materials.M.diffuse.x, animMat.materials.M.diffuse.y, animMat.materials.M.diffuse.z], [0.5, 0, 0.5], 1e-6, 'animated material diffuse @5');
    assert.ok(Math.abs(animMat.materials.M.roughness - 0.5) < 1e-6, 'animated material scalar @5');
    const sampleGraph = (file, u, v, colorspace = 'raw') => loader.parse(`#usda 1.0
(
    defaultPrim = "M"
)
def Material "M"
{
    token outputs:surface.connect = </M/S.outputs:surface>
    def Shader "S"
    {
        uniform token info:id = "UsdPreviewSurface"
        color3f inputs:diffuseColor.connect = </M/Mul.outputs:result>
        token outputs:surface
    }
    def Shader "Mul"
    {
        uniform token info:id = "UsdMultiply"
        float3 inputs:a.connect = </M/Tex.outputs:rgb>
        float3 inputs:b = (1, 1, 1)
        float3 outputs:result
    }
    def Shader "Tex"
    {
        uniform token info:id = "UsdUVTexture"
        asset inputs:file = @${file}@
        float2 inputs:st.connect = </M/ST.outputs:result>
        token inputs:sourceColorSpace = "${colorspace}"
        float3 outputs:rgb
    }
    def Shader "ST"
    {
        uniform token info:id = "UsdPrimvarReader_float2"
        string inputs:varname = "st"
        float2 inputs:fallback = (${u}, ${v})
        float2 outputs:result
    }
}`, {
        resources: {
            'textures/quad_rgba.png': new Uint8Array(fs.readFileSync(path.join(ASSET_DIR, 'textures/quad_rgba.png'))),
            'textures/photo.jpg': new Uint8Array(fs.readFileSync(path.join(ASSET_DIR, 'textures/photo.jpg'))),
            'textures/checker.1001.png': shaderResources['textures/checker.1001.png'],
            'textures/checker.1011.png': shaderResources['textures/checker.1011.png']
        }
    });
    let sampled = sampleGraph('textures/quad_rgba.png', 0.25, 0.75);
    assert.deepEqual(sampled.metadata.limitations, [], 'png sample limitations');
    assertNear([sampled.materials.M.diffuse.x, sampled.materials.M.diffuse.y, sampled.materials.M.diffuse.z], [1, 0, 0], 1e-5, 'PNG red pixel');
    sampled = sampleGraph('textures/quad_rgba.png', 0.75, 0.75);
    assertNear([sampled.materials.M.diffuse.x, sampled.materials.M.diffuse.y, sampled.materials.M.diffuse.z], [0, 1, 0], 1e-5, 'PNG green pixel');
    sampled = sampleGraph('textures/quad_rgba.png', 0.25, 0.25);
    assertNear([sampled.materials.M.diffuse.x, sampled.materials.M.diffuse.y, sampled.materials.M.diffuse.z], [0, 0, 1], 1e-5, 'PNG blue pixel');
    sampled = sampleGraph('textures/photo.jpg', 0.25, 0.75);
    assert.deepEqual(sampled.metadata.limitations, [], 'jpeg sample limitations');
    assert.ok(sampled.materials.M.diffuse.x > 0.2 && sampled.materials.M.diffuse.x < 0.45, 'JPEG red-ish pixel');
    sampled = sampleGraph('textures/checker.<UDIM>.png', 0.25, 0.75);
    assert.deepEqual(sampled.metadata.limitations, [], 'UDIM sample limitations');
    assertNear([sampled.materials.M.diffuse.x, sampled.materials.M.diffuse.y, sampled.materials.M.diffuse.z], [0, 1, 1], 1e-5, 'UDIM 1001 pixel');
    const procedural = loader.parse(`#usda 1.0
(
    defaultPrim = "M"
)
def Material "M"
{
    token outputs:surface.connect = </M/S.outputs:surface>
    def Shader "S"
    {
        uniform token info:id = "UsdPreviewSurface"
        color3f inputs:diffuseColor.connect = </M/Mul.outputs:result>
        token outputs:surface
    }
    def Shader "Mul"
    {
        uniform token info:id = "UsdMultiply"
        float3 inputs:a.connect = </M/Checker.outputs:result>
        float3 inputs:b = (1, 1, 1)
        float3 outputs:result
    }
    def Shader "Checker"
    {
        uniform token info:id = "UsdChecker"
        float2 inputs:st = (0.75, 0.25)
        float2 inputs:scale = (2, 2)
        color3f inputs:colorA = (0, 0, 0)
        color3f inputs:colorB = (1, 1, 1)
        float3 outputs:result
    }
}`);
    assert.deepEqual(procedural.metadata.limitations, [], 'procedural checker limitations');
    assertNear([procedural.materials.M.diffuse.x, procedural.materials.M.diffuse.y, procedural.materials.M.diffuse.z], [1, 1, 1], 1e-5, 'procedural checker');
    const noiseMat = loader.parse(`#usda 1.0
(
    defaultPrim = "M"
)
def Material "M"
{
    token outputs:surface.connect = </M/S.outputs:surface>
    def Shader "S"
    {
        uniform token info:id = "UsdPreviewSurface"
        float inputs:roughness.connect = </M/Noise.outputs:result>
        token outputs:surface
    }
    def Shader "Noise"
    {
        uniform token info:id = "UsdNoise"
        float2 inputs:st = (0.3, 0.4)
        float outputs:result
    }
}`);
    assert.deepEqual(noiseMat.metadata.limitations, [], 'procedural noise limitations');
    assert.ok(noiseMat.materials.M.roughness >= 0 && noiseMat.materials.M.roughness <= 1, 'procedural noise range');

    // 9.3 Spline and array-edit animation (USDA + USDC including Crate 0.12/0.14).
    for (const file of ['spline_anim.usda', 'spline_anim.usdc']) {
        const bytes = file.endsWith('.usdc') ? readBytes(file) : readText(file);
        for (const [time, expected] of [[0, 0.1], [5, 0.5], [10, 0.9], [15, 1.3]]) {
            const model = loader.parse(bytes, { time });
            assert.deepEqual(model.metadata.limitations, [], `${file} @${time}`);
            assertNear([model.materials.Mat.roughness, expected], [expected, expected], 1e-5, `${file} roughness @${time}`);
        }
        assert.equal(loader.parse(bytes).metadata.version, file.endsWith('.usdc') ? '0.12.0' : '1.2');
    }
    const editResources = { 'array_edit_base.usda': readText('array_edit_base.usda') };
    const expectedEditPoints = [[0, 0, 0], [2, 0, 0], [0, 1, 0], [0, 2, 0], [9, 9, 9]];
    for (const file of ['array_edit.usda', 'array_edit.usdc']) {
        const model = loader.parse(file.endsWith('.usdc') ? readBytes(file) : readText(file), { resources: editResources });
        assert.deepEqual(model.metadata.limitations, [], `${file} arrayEdit limitations`);
        const mesh = meshAt(model, '/Root/Tri');
        const pts = [];
        for (let i = 0; i < mesh.vertices.length; i += 4) pts.push(Array.from(mesh.vertices.slice(i, i + 3)));
        assertNear(pts.flat(), expectedEditPoints.flat(), 1e-5, `${file} edited points`);
        if (file.endsWith('.usdc')) assert.equal(model.metadata.version, '0.14.0');
    }
    const animEdit = loader.parse(`#usda 1.2
(
    defaultPrim = "M"
)
def Mesh "M"
{
    int[] faceVertexCounts = [3]
    int[] faceVertexIndices = [0, 1, 2]
    point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
    point3f[] points.timeSamples = {
        0: [(0, 0, 0), (1, 0, 0), (0, 1, 0)],
        5: edit [
            write (2, 0, 0) to [1]
            append (0, 2, 0)
        ],
    }
    uniform token subdivisionScheme = "none"
}`);
    assert.equal(animEdit.meshes[0].vertices.length / 4, 3, 'array edit timeSamples @default (first sample)');
    const animEditAt5 = loader.parse(`#usda 1.2
(
    defaultPrim = "M"
)
def Mesh "M"
{
    int[] faceVertexCounts = [3]
    int[] faceVertexIndices = [0, 1, 2]
    point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
    point3f[] points.timeSamples = {
        0: [(0, 0, 0), (1, 0, 0), (0, 1, 0)],
        5: edit [
            write (2, 0, 0) to [1]
            append (0, 2, 0)
        ],
    }
    uniform token subdivisionScheme = "none"
}`, { time: 5 });
    assert.equal(animEditAt5.meshes[0].vertices.length / 4, 4, 'array edit timeSamples @5');
    assertNear(Array.from(animEditAt5.meshes[0].vertices.slice(4, 7)), [2, 0, 0], 1e-6, 'array edit timeSamples write');

    // 9.4 PointInstancer instance-level primvar overrides.
    for (const file of ['pointinstancer_primvars.usda', 'pointinstancer_primvars.usdc']) {
        const model = loader.parse(file.endsWith('.usdc') ? readBytes(file) : readText(file));
        assertModelContract(model, file);
        const a = meshAt(model, '/Root/Inst[0]/Proto');
        const b = meshAt(model, '/Root/Inst[1]/Proto');
        assertNear(Array.from(a.colors.slice(0, 3)), [0, 1, 0], 1e-6, `${file} instance0 indexed color`);
        assertNear(Array.from(b.colors.slice(0, 3)), [1, 0, 0], 1e-6, `${file} instance1 indexed color`);
        assert.equal(a.instancePrimvars['primvars:customValue'], 10);
        assert.equal(b.instancePrimvars['primvars:customValue'], 20);
    }

    // 9.5 Full SdfPathExpression evaluator and CollectionAPI membership.
    for (const file of ['collections_expression.usda', 'collections_expression.usdc']) {
        const model = loader.parse(file.endsWith('.usdc') ? readBytes(file) : readText(file));
        assertModelContract(model, file);
        assert.deepEqual(model.metadata.limitations, [], `${file} limitations`);
        assert.equal(meshAt(model, '/Root/A/Keep').faces[0].material, 'MatRed', `${file} difference/union`);
        assert.equal(meshAt(model, '/Root/A/Drop').faces[0].material, 'MatBlue', `${file} subtract`);
        assert.equal(meshAt(model, '/Root/B').faces[0].material, 'MatRed', `${file} predicate name`);
        assert.equal(meshAt(model, '/Root/C').faces[0].material, 'MatGreen', `${file} expression % ref + complement`);
        assert.equal(meshAt(model, '/Root/D').faces[0].material, 'MatBlue', `${file} outside`);
    }
    const legacyExpr = loader.parse(`#usda 1.0
(
    defaultPrim = "Root"
)
def Xform "Root" (
    prepend apiSchemas = ["MaterialBindingAPI", "CollectionAPI:materialBind:set"]
)
{
    rel material:binding:collection:set = [</Root.collection:materialBind:set>, </Root/Red>]
    string collection:materialBind:set:membershipExpression = "(//Root/A// & !(//Root/A/Skip)) || //Root/C//"
    token collection:materialBind:set:expansionRule = "expandPrims"
    def Xform "A"
    {
        def Mesh "In" { int[] faceVertexCounts=[3] int[] faceVertexIndices=[0,1,2] point3f[] points=[(0,0,0),(1,0,0),(0,1,0)] uniform token subdivisionScheme="none" }
        def Mesh "Skip" { int[] faceVertexCounts=[3] int[] faceVertexIndices=[0,1,2] point3f[] points=[(0,0,0),(1,0,0),(0,1,0)] uniform token subdivisionScheme="none" }
    }
    def Xform "C"
    {
        def Mesh "Match" { int[] faceVertexCounts=[3] int[] faceVertexIndices=[0,1,2] point3f[] points=[(0,0,0),(1,0,0),(0,1,0)] uniform token subdivisionScheme="none" }
    }
    def Material "Red"
    {
        token outputs:surface.connect = </Root/Red/S.outputs:surface>
        def Shader "S" { uniform token info:id="UsdPreviewSurface" color3f inputs:diffuseColor=(1,0,0) token outputs:surface }
    }
}`);
    assert.deepEqual(legacyExpr.metadata.limitations, [], 'legacy boolean expression limitations');
    assert.equal(meshAt(legacyExpr, '/Root/A/In').faces[0].material, 'Red');
    assert.equal(meshAt(legacyExpr, '/Root/A/Skip').faces[0].material, undefined);
    assert.equal(meshAt(legacyExpr, '/Root/C/Match').faces[0].material, 'Red');

    // 9.6 List-op composition across subLayers (prepend/append/delete) and reorder.
    const listopResources = {
        'listop_a.usda': readText('listop_a.usda'),
        'listop_b.usda': readText('listop_b.usda'),
        'listop_c.usda': readText('listop_c.usda'),
        'listop_base.usda': readText('listop_base.usda')
    };
    const listopModel = loader.parse(readText('listop_main.usda'), { resources: listopResources });
    assertModelContract(listopModel, 'listop_main.usda');
    assert.deepEqual(listopModel.metadata.limitations, [], 'listop limitations');
    assertNear(Array.from(nodeAt(listopModel, '/Root/Order').worldTransform.slice(12, 15)), [3, 0, 0], 1e-6, 'prepend references strongest');
    assertNear(Array.from(nodeAt(listopModel, '/Root/Payload').worldTransform.slice(12, 15)), [2, 0, 0], 1e-6, 'append payload weaker than existing');
    assert.equal(listopModel.nodes.some(n => n.id === '/Root/Removed/Tri'), false, 'delete references removed');
    const partText = (x) => `#usda 1.0
(
    defaultPrim = "Part"
)
def Xform "Part"
{
    double3 xformOp:translate = (${x}, 0, 0)
    uniform token[] xformOpOrder = ["xformOp:translate"]
}`;
    const reorderBase = `#usda 1.0
(
    defaultPrim = "Root"
)
def Xform "Root"
{
    def Xform "Order" (
        references = [@ro_a.usda@, @ro_b.usda@, @ro_c.usda@]
    )
    {
    }
}`;
    const reorderMain = `#usda 1.0
(
    defaultPrim = "Root"
    subLayers = [@ro_base.usda@]
)
def Xform "Root"
{
    def Xform "Order" (
        reorder references = [@ro_c.usda@, @ro_a.usda@]
    )
    {
    }
}`;
    const reordered = loader.parse(reorderMain, {
        resources: { 'ro_base.usda': reorderBase, 'ro_a.usda': partText(1), 'ro_b.usda': partText(2), 'ro_c.usda': partText(3) }
    });
    assert.deepEqual(reordered.metadata.limitations, [], 'reorder limitations');
    assertNear(Array.from(nodeAt(reordered, '/Root/Order').worldTransform.slice(12, 15)), [3, 0, 0], 1e-6, 'reorder references');

    // 9.7 Crate 0.9/0.10 typed values and 0.4-0.7 legacy arrays.
    assert.equal(loader.parse(readBytes('crate_timecode_09.usdc')).metadata.version, '0.9.0');
    assert.equal(loader.parse(readBytes('crate_path_expr_10.usdc')).metadata.version, '0.10.0');
    assert.deepEqual(loader.parse(readBytes('crate_timecode_09.usdc')).metadata.limitations, []);
    assert.deepEqual(loader.parse(readBytes('crate_path_expr_10.usdc')).metadata.limitations, []);
    // Patch spline fixture version to 0.13 (tangent algorithms) and array-edit
    // fixture already writes 0.14; both must parse identically.
    const spline13 = readBytes('spline_anim.usdc').slice();
    spline13[9] = 13;
    assert.equal(loader.parse(spline13, { time: 5 }).metadata.version, '0.13.0');
    assert.ok(Math.abs(loader.parse(spline13, { time: 5 }).materials.Mat.roughness - 0.5) < 1e-5, 'spline crate 0.13');

    // 9.8 Missing external layers, purpose inheritance, relocates chains/nesting.
    const missingMain = `#usda 1.0
(
    defaultPrim = "Root"
    subLayers = [@missing.usda@]
)
def Xform "Root"
{
    def Mesh "Tri"
    {
        int[] faceVertexCounts = [3]
        int[] faceVertexIndices = [0, 1, 2]
        point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
        uniform token subdivisionScheme = "none"
    }
}`;
    const missingLoaded = await loader.load('https://assets.test/usd/missing-main.usda', {
        fetch: async (url) => String(url).endsWith('missing-main.usda')
            ? new Response(missingMain, { status: 200 })
            : new Response('missing', { status: 404, statusText: 'Not Found' })
    });
    assert.equal(missingLoaded.meshes.length, 1, 'missing sublayer still loads root prims');
    assert.ok(missingLoaded.metadata.limitations.some(l => l.includes('missing.usda')), 'missing sublayer limitation recorded');
    const missingRef = loader.parse(`#usda 1.0
(
    defaultPrim = "Root"
)
def Xform "Root"
{
    def Xform "Inst" (
        references = @absent.usda@
    )
    {
    }
    def Mesh "Tri"
    {
        int[] faceVertexCounts = [3]
        int[] faceVertexIndices = [0, 1, 2]
        point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
        uniform token subdivisionScheme = "none"
    }
}`);
    assert.equal(missingRef.meshes.length, 1, 'missing reference still loads local prims');
    assert.deepEqual(missingRef.meshes[0].name, 'Tri');
    const purposeUsda = `#usda 1.0
(
    defaultPrim = "Root"
)
def Xform "Root"
{
    def Xform "Proxy"
    {
        token purpose = "proxy"
        def Mesh "M"
        {
            int[] faceVertexCounts = [3]
            int[] faceVertexIndices = [0, 1, 2]
            point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
            uniform token subdivisionScheme = "none"
        }
        def Scope "Child"
        {
            token purpose = "render"
            def Mesh "R"
            {
                int[] faceVertexCounts = [3]
                int[] faceVertexIndices = [0, 1, 2]
                point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
                uniform token subdivisionScheme = "none"
            }
        }
    }
    def Mesh "Normal"
    {
        int[] faceVertexCounts = [3]
        int[] faceVertexIndices = [0, 1, 2]
        point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
        uniform token subdivisionScheme = "none"
    }
}`;
    const purposeAll = loader.parse(purposeUsda);
    assert.ok(purposeAll.nodes.some(n => n.id === '/Root/Proxy/M'));
    const purposeRender = loader.parse(purposeUsda, { purposes: ['render'] });
    assert.equal(purposeRender.nodes.some(n => n.id === '/Root/Proxy/M'), false, 'proxy mesh filtered');
    assert.ok(purposeRender.nodes.some(n => n.id === '/Root/Proxy/Child/R'), 'child purpose override render kept');
    assert.ok(purposeRender.nodes.some(n => n.id === '/Root/Normal'), 'default purpose kept');
    const relocateUsda = `#usda 1.0
(
    defaultPrim = "Root"
    relocates = {
        </Root/A>: </Root/B>,
        </Root/B>: </Root/C>,
        </Root/X>: </Root/Y>,
        </Root/X/Sub>: </Root/Z>,
    }
)
def Xform "Root" (
    prepend apiSchemas = ["MaterialBindingAPI", "CollectionAPI:materialBind:set"]
)
{
    rel material:binding:collection:set = [</Root.collection:materialBind:set>, </Root/Mat>]
    string collection:materialBind:set:membershipExpression = "//Root/A//"
    token collection:materialBind:set:expansionRule = "expandPrims"
    def Xform "A"
    {
        def Mesh "Tri" (
            prepend apiSchemas = ["MaterialBindingAPI"]
        )
        {
            int[] faceVertexCounts = [3]
            int[] faceVertexIndices = [0, 1, 2]
            point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
            uniform token subdivisionScheme = "none"
        }
    }
    def Xform "B"
    {
    }
    def Xform "X"
    {
        def Xform "Sub"
        {
            def Mesh "Tri"
            {
                int[] faceVertexCounts = [3]
                int[] faceVertexIndices = [0, 1, 2]
                point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
                uniform token subdivisionScheme = "none"
            }
        }
        def Xform "Other"
        {
        }
    }
    def Material "Mat"
    {
        token outputs:surface.connect = </Root/Mat/S.outputs:surface>
        def Shader "S"
        {
            uniform token info:id = "UsdPreviewSurface"
            color3f inputs:diffuseColor = (1, 0, 0)
            token outputs:surface
        }
    }
}`;
    const relocated = loader.parse(relocateUsda);
    assert.deepEqual(relocated.metadata.limitations, [], 'relocates edge limitations');
    assert.ok(relocated.nodes.some(n => n.id === '/Root/C/Tri'), 'relocate chain A->B->C');
    assert.ok(relocated.nodes.some(n => n.id === '/Root/Z/Tri'), 'nested relocate child applied deepest first');
    assert.ok(relocated.nodes.some(n => n.id === '/Root/Y/Other'), 'nested relocate parent applied');
    assert.equal(meshAt(relocated, '/Root/C/Tri').faces[0].material, 'Mat', 'relocated collection expression remap');
    assert.equal(meshAt(relocated, '/Root/Z/Tri').faces[0].material, undefined, 'non-member after relocate');

    // 9.9 Exact fractional Catmull-Clark creasing (OpenSubdiv uniform semi-sharp
    // rules: 0.5 blends smooth/crease masks and edge sharpness decays by 1/level).
    const creaseCube = (extra) => `#usda 1.0
(
    defaultPrim = "M"
)
def Mesh "M"
{
    int[] faceVertexCounts = [4, 4, 4, 4, 4, 4]
    int[] faceVertexIndices = [0, 1, 2, 3, 4, 5, 6, 7, 0, 1, 5, 4, 2, 3, 7, 6, 0, 3, 7, 4, 1, 2, 6, 5]
    point3f[] points = [(-1, -1, -1), (1, -1, -1), (1, 1, -1), (-1, 1, -1), (-1, -1, 1), (1, -1, 1), (1, 1, 1), (-1, 1, 1)]
    uniform token subdivisionScheme = "catmullClark"
    ${extra}
}`;
    const subdivVerts = (extra, level) => Array.from(loader.parse(creaseCube(extra), { subdivisionLevel: level }).meshes[0].vertices);
    const edgeCrease = (s) => `int[] creaseIndices = [0, 1]\n    float[] creaseSharpnesses = [${s}]`;
    const cornerCrease = (s) => `int[] cornerIndices = [0]\n    float[] cornerSharpnesses = [${s}]`;
    const l1s0 = subdivVerts(edgeCrease(0), 1);
    const l1s05 = subdivVerts(edgeCrease(0.5), 1);
    const l1s1 = subdivVerts(edgeCrease(1), 1);
    assert.ok(l1s05.every((v, i) => Math.abs(v - (l1s0[i] + l1s1[i]) / 2) < 1e-5), 'level-1 fractional edge crease blend');
    const l2s1 = subdivVerts(edgeCrease(1), 2);
    const l2s15 = subdivVerts(edgeCrease(1.5), 2);
    const l2s2 = subdivVerts(edgeCrease(2), 2);
    assert.ok(l2s15.every((v, i) => Math.abs(v - (l2s1[i] + l2s2[i]) / 2) < 1e-4), 'level-2 semi-sharp edge blend');
    assert.ok(l2s15.some((v, i) => Math.abs(v - l2s2[i]) > 1e-3), 'semi-sharp sharpness decays at level 2');
    const l1c0 = subdivVerts(cornerCrease(0), 1);
    const l1c05 = subdivVerts(cornerCrease(0.5), 1);
    const l1c1 = subdivVerts(cornerCrease(1), 1);
    assert.ok(l1c05.every((v, i) => Math.abs(v - (l1c0[i] + l1c1[i]) / 2) < 1e-5), 'level-1 fractional corner blend');
    const subdivLim = loader.parse(creaseCube(edgeCrease(1.5)), { subdivisionLevel: 2 });
    assert.deepEqual(subdivLim.metadata.limitations, [], 'fractional crease no limitation');
}

// ---------------------------------------------------------------------------
// Mirror transforms over USD n-gons must reverse the full corner ring.
// ---------------------------------------------------------------------------
{
    const quadUsda = (extra = '', mirror = true) => `#usda 1.0
(
    defaultPrim = "Root"
)
def Xform "Root"
{
    ${mirror ? `double3 xformOp:scale = (-1, 1, 1)
    uniform token[] xformOpOrder = ["xformOp:scale"]` : ''}
    def Mesh "Quad"
    {
        int[] faceVertexCounts = [4]
        int[] faceVertexIndices = [0, 1, 2, 3]
        point3f[] points = [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0)]
        ${extra}
    }
}`;
    const polygonArea = (mesh, face) => {
        const idx = Array.from(face.vertexIndices);
        let area = 0;
        for (let i = 0; i < idx.length; i++) {
            const a = idx[i], b = idx[(i + 1) % idx.length];
            area += mesh.vertices[a * 4] * mesh.vertices[b * 4 + 1] - mesh.vertices[b * 4] * mesh.vertices[a * 4 + 1];
        }
        return area / 2;
    };
    const direct = loader.parse(quadUsda('uniform token subdivisionScheme = "none"'));
    const directMesh = meshAt(direct, '/Root/Quad');
    assert.deepEqual(Array.from(directMesh.faces[0].vertexIndices), [0, 3, 2, 1], 'mirrored USD quad corner ring');
    assertNear(polygonArea(directMesh, directMesh.faces[0]), 1, 1e-6, 'mirrored USD quad area');
    // 默认 Catmull-Clark（level 1）会产出 4 个四边形，镜像后同样必须保持面积与绕序。
    const subdivided = loader.parse(quadUsda(''));
    const subMesh = subdivided.meshes[0];
    assert.equal(subMesh.faces.length, 4);
    const totalAbsArea = subMesh.faces.reduce((sum, face) => sum + Math.abs(polygonArea(subMesh, face)), 0);
    const plainSubdivided = loader.parse(quadUsda('', false));
    const plainMesh = plainSubdivided.meshes[0];
    const plainAbsArea = plainMesh.faces.reduce((sum, face) => sum + Math.abs(polygonArea(plainMesh, face)), 0);
    assert.ok(plainAbsArea > 0);
    assertNear(totalAbsArea, plainAbsArea, 1e-5, 'mirrored USD subdivided quad area matches unmirrored');
}

console.log('usd-regression: all assertions passed');
