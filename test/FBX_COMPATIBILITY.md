# FBX Compatibility

## Scope

The loader is tested against the repository fixture matrix, not against every
feature in the Autodesk FBX SDK. Passing the matrix means the covered core
paths are compatible; it does not mean the complete FBX 6.x/7.x specification
is implemented.

Run the full matrix with:

```bash
npm run test:fbx:compat
```

The current fixtures cover:

| Encoding | Versions |
| --- | --- |
| ASCII | 6100, 7100, 7200, 7700 |
| Binary | 6100, 7400, 7500, 7700 |

## Verified Core Support

The following behavior is exercised by the fixture matrix and structural
assertions:

- ASCII and binary node/property parsing, including compressed arrays.
- Binary 7.5+ 64-bit node headers and null records.
- FBX 6.x inline mesh geometry and FBX 7.x separate Geometry objects.
- `Connect` (6.x) and `C` (7.x), with `OO` and `OP` relationships.
- Model hierarchy isolated from material, texture, Skin and Cluster links.
- `Properties60` and `Properties70` transform/material properties.
- Polygon triangulation and Direct/IndexToDirect attributes for normals, UVs,
  colors and tangents using AllSame, ByPolygon, ByPolygonVertex and
  ByVertice/ByVertex mappings where applicable.
- FBX 6.x Model-local `LayerElementTexture.TextureId` and FBX 7.x material
  property texture connections.
- External and embedded `Video.Content` textures.
- FBX 6.x `Skin -> Model` and FBX 7.x `Skin -> Geometry` attachment.
- Cluster indices/weights, TransformLink inverse binds, four-weight reduction,
  normalization, hierarchy order and bind closure.
- Legacy Takes animation and FBX 7.x AnimationStack/Layer/Curve animation for a
  single layer.
- RotationOrder 0-5, PreRotation, inverse PostRotation and rotation/scaling
  pivots/offsets for local/static transform evaluation.
- Geometric translation/rotation/scale, including model RotationOrder.
- NURBS curve and surface fixtures included in this repository.

Every fixture is checked for finite vertices/transforms, valid face attribute
indices, valid skin joint indices, normalized weights, acyclic parent order and
bind-pose closure.

## Partial Support

These areas work for the repository fixtures but are not full SDK-equivalent:

- Animation uses sampled local matrices and linear channel interpolation. FBX
  cubic/weighted tangent metadata and exact interpolation modes are not
  preserved.
- Only the first AnimationLayer in each AnimationStack is evaluated; additive,
  override and weighted multi-layer blending are not implemented.
- Static global transforms evaluate InheritType 0-2. Animation keyframes remain
  local matrices and consumers must apply `SkinningData.inheritTypes`; a simple
  `Local * Parent` runtime is not sufficient for animated hierarchies with
  non-uniform parent scale.
- Spherical XYZ rotation order falls back deterministically to XYZ.
- Texture UV transforms such as Translation, Scaling, Rotation, WrapMode and
  cropping are not represented in `TextureMap` or applied by the test renderer.
- Only the first supported UV, normal, color and tangent layer is consumed.
- Cluster link modes (Normalize, TotalOne, Additive), TransformAssociateModel
  and compensation matrices are not evaluated explicitly.
- Scene constraints, cameras, lights and procedural relationships are ignored
  unless their resulting transforms are already baked into model data.
- The ASCII parser is line-oriented and intended for standard FBX exporter
  output; arbitrary quoted-string escapes and unusual multiline property
  layouts are not a complete grammar implementation.
- JavaScript Number is used for IDs and times after parsing. IDs are keyed as
  strings, but integer values beyond the safe-number range are not fully
  lossless in all paths.

## Unsupported Features

The following FBX features are not currently exposed by the model API:

- BlendShape/Shape deformers and morph-target animation.
- Vertex-cache/point-cache deformers.
- LayeredTexture compositing.
- Multiple UV sets selected per texture property.
- Animation of arbitrary non-TRS properties, material parameters or morph
  weights.
- External `.tak` parsing. Such references are reported through
  `Model.externalAnimationFiles`; no static placeholder clip is synthesized.
- Full BindPose/Pose-node reconstruction for unclustered helper bones. Cluster
  TransformLink is authoritative when available, otherwise the model hierarchy
  is evaluated.

## Compatibility Claim

The accurate claim is:

> Core mesh, material/texture, skeletal skinning and single-layer bone animation
> are verified for the repository's FBX 6.1 and selected FBX 7.1-7.7
> ASCII/binary fixtures. Untested version/encoding combinations and the partial
> or unsupported SDK features above are not covered by this claim.
