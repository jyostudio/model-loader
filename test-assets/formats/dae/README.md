# COLLADA fixtures

## `triangle_no_up.dae`

- Upstream: `ros-planning/geometric_shapes` (now `moveit/geometric_shapes`)
- Path: `test/resources/triangle_no_up.dae`
- Commit: `f7cfa43419ae7d2175c0e1f4a253834bd9303346`
- URL: https://github.com/ros-planning/geometric_shapes/blob/f7cfa43419ae7d2175c0e1f4a253834bd9303346/test/resources/triangle_no_up.dae
- License: BSD 3-Clause (copyright 2008-2013 Willow Garage, Inc.; full text in `LICENSE.geometric_shapes.txt`). The file is included unmodified as a small real-world COLLADA smoke fixture (1,274 bytes, no `<up_axis>` element).

## Synthetic fixtures (project-authored, CC0)

- `skinned_animated_triangle.dae`: two-joint `<skin>` controller (`bind_shape_matrix`, `INV_BIND_MATRICES`, `vertex_weights`), a LINEAR joint rotation animation targeting `joint-bone/swing-rotate.ANGLE`, and a visual scene with joints + `instance_controller`.
- `morph_triangle.dae`: RELATIVE `<morph>` controller with two inline delta targets, default weights, and a two-component morph weight animation targeting the controller.
- `convex_hull_cube.dae`: non-convex point cloud (cube corners + interior points) referenced by `<convex_mesh convex_hull_of="#point-cloud">`, instanced under a translated node.
- `nurbs_splines.dae`: rational quadratic NURBS quarter-circle curve, closed periodic quadratic B-spline, 3×3 clamped quadratic NURBS patch with TEXCOORD control net and material binding, trimmed bilinear Bezier patch, and `<convex_mesh convex_hull_of="#arc-curve">` control-point hull.
- `programmable_effects.dae`: `profile_GLSL` / `profile_CG` / `profile_HLSL` / `profile_GLES` effects with `newparam` surface/sampler chains, explicit material properties, shader sources/states, `<setparam>` overrides, `technique_hint`, and texture units.
- `physics_kinematics.dae`: kinematics model (links/joints/axis/origin/limits/attachments), kinematics scene + node-level `instance_kinematics_scene`, physics model (rigid bodies/constraints/shapes), physics scene (gravity/time step/rigid body overrides), physics material, extension `<brep>` and `<csg>` geometries.
- `multiskin_chain.dae`: nested controller chain `skin-outer → skin-inner → geometry` with two joints per layer and a vertex mixing `JOINT=-1` bind-shape residual on the inner layer.
- `advanced_animation.dae`: 16-component shearing matrix animation on a `<matrix>` transform, static skew + animated translation, camera (xfov/znear STEP/yfov BEZIER) and light (color/intensity) property animations.

All other DAE test inputs are generated inline by `test/dae-regression.mjs`.
