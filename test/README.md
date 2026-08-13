# WebGPU OBJ or FBX Loader Test

This is a simple WebGPU visualization test for the OBJ or FBX Loader.

## How to run

Due to browser security restrictions (CORS, ES Modules), you cannot simply open `index.html` directly from the file system. You must serve it via a local web server.

### Using Node.js (http-server)

1.  Open a terminal in the project root (`e:\Code\OpenSource\model-loader`).
2.  Run the following command to start a server:
    ```bash
    npx http-server .
    ```
3.  Open your browser (Chrome/Edge with WebGPU support) and navigate to:
    `http://127.0.0.1:8080/test/`

### Requirements

*   A browser with WebGPU support enabled (e.g., Chrome 113+, Edge 113+).
*   The project must be built (`npm run build` or `npx tsc ...`) so that `dist/index.js` exists.

## FBX skinning invariants

The loader and WebGPU test use row-vector matrices on the CPU. Translation is
stored at indices 12-14. Uploading those row-major bytes directly to a WGSL
`mat4x4` intentionally exposes the transposed column-vector matrix to the GPU;
do not transpose the data again before upload.

FBX OO connections are not a single-parent graph. Only `Model -> Model`
connections define the scene and skeleton hierarchy. Geometry, Skin, Cluster,
material, texture, and selection-set connections are tracked separately.

Mesh vertices are baked into the corrected model/world bind space by the
loader. The row-vector skin transform is therefore:

```text
skinMatrix = inverse(boneBindGlobal) * boneCurrentGlobal
```

The FBX local transform evaluator includes `RotationOrder`, `PreRotation`,
inverse `PostRotation`, rotation/scaling pivots and offsets, and `InheritType`.
Animation curves replace only the animated local TRS channels; all other FBX
transform properties remain in effect.

Each rendered material owns its own uniform buffer; matrix/light regions are
updated per frame while the material-parameter region remains independent.
Skinned normals and tangents use the inverse transpose of the blended skin
matrix so non-uniform bone scale does not corrupt lighting. WGSL has no generic
matrix `inverse()` built-in, so the test shader computes the 3x3 inverse
transpose explicitly from cross products and the determinant.

FBX `Video.Content` payloads are exposed through `TextureMap.embeddedContent`.
The browser creates textures directly from those bytes and only requests the
external `file` path when the FBX does not contain media. This keeps embedded
assets such as `boyBli.fbx` independent of sidecar texture files.

Run the structural and bind-pose regression with:

```bash
npm test
```

The `boyBli.fbx` fixture must have one skeleton root, no hierarchy cycles,
normalized weights, and bind matrices within the configured floating-point
tolerance of identity.

`boyBli.fbx` does not contain `AnimationCurve`, `KeyTime`, or legacy `Key`
records. Its `Takes` section only declares a 4.54-second range and references
the external `Take_001.tak` file, which is not present in `test-assets`. The
loader therefore reports `externalAnimationFiles: ["Take_001.tak"]` and does
not synthesize a static clip from `AnimationCurveNode` default values. To play
that take, re-export the model with animation baked into the FBX, or provide a
separate external-take parser and the referenced `.tak` file. The regression
also checks `dude.fbx` as a positive control to ensure genuine embedded bone
animation remains available. The FBX 6.1 positive control also verifies the
legacy `Skin -> Model` connection, all vertex weights, bind closure, and
observable animated vertex deformation.

The `ml.fbx` FBX 6.1 fixture verifies that `LayerElementTexture.TextureId` is
resolved against the textures connected to each Model, not the global Texture
declaration order. Its expected diffuse mapping is Material #65..#68 to
`ml1-1.png`..`ml1-4.png` respectively.
