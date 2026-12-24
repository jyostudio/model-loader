# FBX Compatibility

## Scope

The loader covers a practical core subset of FBX 6.x/7.x. It is not a complete
Autodesk FBX SDK replacement. The table below reflects the current implementation.

## Supported

- ASCII and binary node/property parsing, including compressed arrays and 7.5+
  64-bit node headers/null records.
- FBX 6.x inline geometry and FBX 7.x separate Geometry objects, `Connect`/`C`,
  `OO` and `OP` relationships.
- Polygon triangulation (ear clipping, including concave polygons and concave
  quads) with UV, normal, color, tangent and material indices preserved.
- All `LayerElementNormal`, `LayerElementUV`, `LayerElementColor` and
  `LayerElementTangent` layers are parsed. The first layer is exposed through
  `mesh.normals/textureCoordinates/colors/tangents` (and primary names via
  `normalSetName/uvSetName/colorSetName/tangentSetName`); multiple layers are
  also exposed through `mesh.normalSets/uvSets/colorSets/tangentSets`.
- Color alpha is exposed through `mesh.colorAlphas`.
- Missing normals/tangents are generated; `LayerElementSmoothing` is used when
  generating normals.
- BlendShape/Shape static morph targets (position deltas, optional normal
  deltas, vertex indices, channel name, `DeformPercent` weight and
  `FullWeights`) are exposed via `mesh.morphTargets`. Morph weight animations
  are sampled into `AnimationClip.morphWeightTracks`.
- Basic Material properties (colors, opacity/transparency, roughness, metallic,
  sheen, clearcoat, anisotropy, factors) and texture connections. All connected
  textures are preserved in `material.textures`; texture UV set, translation,
  scaling, rotation, pivot, wrap mode, crop, alpha source, premultiply and
  blend mode metadata are parsed into `TextureMap`.
- FBX 6.x Model-local `LayerElementTexture` and FBX 7.x material property texture
  connections; external and embedded `Video.Content` textures.
- FBX 6.x `Skin -> Model` and FBX 7.x `Skin -> Geometry` skinning with cluster
  indices/weights, TransformLink inverse binds, four-weight reduction,
  normalization and bind closure.
- FBX 7.x AnimationStack/AnimationLayer/AnimationCurveNode/AnimationCurve and
  legacy Takes animation. Multiple AnimationStacks keep independent durations.
  AnimationLayer `Weight` and `BlendMode` (`Override` / `Additive`) are parsed
  and blended per channel.
- `Model.nodes` exposes the FBX scene node hierarchy (`SceneNode`), local/world
  transforms, mesh/camera/light links; animated non-skeletal Model nodes are
  sampled into `AnimationClip.nodeKeyframes`.
- Arbitrary Object property AnimationCurveNodes (Material/NodeAttribute etc.)
  are sampled into `AnimationClip.propertyTracks` (target id/name, property,
  scalar or XYZ vector keyframes).
- Step, Linear and Cubic curve interpolation flags are recognized; Cubic uses
  `KeyAttrDataFloat` tangent slopes when present and falls back to local
  Hermite secant slopes otherwise.
- RotationOrder 0-5, PreRotation, inverse PostRotation, rotation/scaling pivots
  and offsets, InheritType 0-2 for static transforms.
- Camera and Light nodes are exposed via `model.cameras` / `model.lights` with
  basic attributes and baked world transforms, supporting standard FBX 7
  `Model` + `NodeAttribute` structures as well as legacy direct nodes.
- NURBS curves and surfaces are sampled through the shared `NurbsUtils`
  implementation with rational weights, non-uniform knots and Open/Closed/
  Periodic forms.

## Partial / Known Limits

- Animation is still baked at the scene frame rate. Cubic interpolation is an
  approximation and layered animation does not implement full additive /
  override weighting.
- Skeletal and non-skeletal Model `Lcl Translation/Rotation/Scaling` curves,
  BlendShapeChannel `DeformPercent` morph weights, and arbitrary object
  properties are converted to `AnimationClip` (`keyframes`, `nodeKeyframes`,
  `morphWeightTracks`, `propertyTracks`). Application of raw property tracks
  (e.g. material/lens values) is left to the consumer.
- AnimationLayer additive blending is evaluated as deltas relative to the node
  default transform; animation-layer properties on non-Model objects use the
  merged curve list without per-layer weighting.
- Morph target deltas/weights are exposed as data; applying morph weights and
  in-between interpolation is the consumer's responsibility.
- Texture UV transforms are represented in `TextureMap` metadata but are not
  applied to geometry UVs by the loader.
- LayeredTexture nodes (including nested LayeredTexture children) are exposed
  as structured `material.layeredTextures` with blend modes/alpha/layers;
  Constraint nodes are exposed as structured `model.constraints` (type,
  constrained model, active/weight, weighted targets, offsets, aim/up vectors,
  affect axes) from OP/PO/OO connections. `LayeredTextureUtils.resolve()`
  flattens nested layers and `LayeredTextureUtils.composite()` provides CPU
  RGBA pixel compositing (Translucent/Additive/Modulate/Modulate2/Realistic)
  from decoded layer images. `ConstraintUtils.evaluate()` provides static
  Position/Parent/Rotation/Scale/Aim/Single-Chain-IK approximation, hierarchical
  propagation and mesh vertex/normal writeback.
- VertexCache deformer/Cache node metadata (ChannelName, ChannelType, Active,
  CacheSet, cache file names/type and Geometry association) is parsed into
  `Model.caches` / `Mesh.cacheDeformers`.
- `VertexCacheUtils` parses PC2 text/binary cache files and scans Maya IFF
  `.mc` DVCA/DVCC position channels; `FBXLoader.load()` fetches referenced
  `.pc2`/`.mc` files, stores `Mesh.vertexCacheFrames` and applies frame 0 to the
  mesh vertices.
- OBJ free-form trim/hole loops are clipped in parameter space against
  triangulated trim polygons (Sutherland-Hodgman + convex subtract), including
  multi-patch NURBS/B-spline surfaces; boundary resolution follows the sampled
  trimming curve polyline.
- Spherical XYZ rotation order falls back to XYZ.
- Cluster LinkMode (Normalize/TotalOne/Additive) is parsed and reflected in
  weight reduction; TransformAssociateModel is preserved on joints, but custom
  associate-model compensation matrices are not automatically applied.
- The ASCII parser targets standard exporter output; arbitrary quoted-string
  escapes and unusual multiline layouts are not a complete grammar. Semicolon
  comments inside quoted strings are preserved, and large integer scalar
  properties are preserved as `BigInt`; ordinary numeric arrays remain Number
  for performance.
- `TrimNurbsSurface` reuses inline NURBS fields and reads inline `Boundary` or
  OO-connected Boundary point/knot curves; trimming uses the shared exact
  parameter-space triangle clipping. Boundaries can be grouped by
  `Region`/`TrimRegion` (first loop outer, subsequent loops holes per region),
  with interpolated normals/UVs.

## Unsupported

- PointCache playback and exotic/compressed Maya `.mc` variants beyond the
  basic position channel scanner.
- Animated/time-varying IK/aim keyframe constraint evaluation; LODGroup
  behavior, procedural relationships, and runtime evaluation of non-baked
  transforms outside ConstraintUtils.
- External `.tak` parsing. Missing external takes are reported via
  `Model.externalAnimationFiles`.
- Full BindPose/Pose-node reconstruction for unclustered helper bones.
