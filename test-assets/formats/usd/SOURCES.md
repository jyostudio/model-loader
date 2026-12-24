# USD 夹具来源

本目录中所有 `.usda` 为本仓库手写/由 `usdcat` 文本 round-trip 得到的回归夹具；`.usdc` 均由 Apple USD Tools 的 `/usr/bin/usdcat` 从同目录 `.usda` 转换生成，运行时加载器不依赖这些工具。

```bash
# 生成所有 .usdc（在 test-assets/formats/usd/ 目录下）
for f in variant interp halfbug2 quath meta2 bench_30; do
  /usr/bin/usdcat -o "$f.usdc" "$f.usda"
done
# 校验（全部新夹具）
for f in bench_30.usda bench_30.usdc variant.usda variant.usdc strength.usda ref_part2.usda \
         interp.usda interp.usdc halfbug2.usda halfbug2.usdc quath.usda quath.usdc \
         bind_parent.usda collection4.usda meta_roundtrip.usda meta2.usda meta2.usdc \
         sub.usda unsupported_geom.usda; do
  /usr/bin/usdchecker "$f"
done
```

（已有的 `scene.*`、`compressed.*`、`ref_part.*`、`ref_scene.*`、`synthetic-compressed.usdc`、`unit-cube.*` 夹具生成方式见原 README；本轮未修改。）

## 第二轮审计新增夹具

| 夹具 | 来源 / 说明 |
| --- | --- |
| `bench_30.usda` / `bench_30.usdc` | 由 30×30 网格生成（961 点、1800 三角形、面顶点计数全为 3、索引高度重复、坐标 `(x, y, sin(0.1x)cos(0.1y))`），并绑定顶根 `GridMat` 材质。用于验证 D-01 LZ4 不再按 `src.length * 6` 限制压缩数组输出。生成脚本思路与 `/tmp/audit-d/fixtures/bench_30.usda` 一致，仅增加材质绑定；`usdcat -o bench_30.usdc bench_30.usda`。 |
| `variant.usda` / `variant.usdc` | 来自审计夹具 `variant.usda`（D-02）：`class "_Base"`、`inherits`、`variantSet "look"`（`hi`/`lo`）。`usdcat` 转换后包含 Crate `specType 10/11`、`variantSetNames`/`variantSelection`/`variantChildren` 与 `{look=hi}` 路径选择，用于验证 USDC variant 解析与 USDA 一致。 |
| `strength.usda` / `ref_part2.usda` | 来自审计夹具 `strength.usda` + `ref_part2.usda`（D-03），增加 `metersPerUnit`/`upAxis` 以通过 `usdchecker`。验证 `inherits` 变换 `(1,0,0)` 胜过 `references` 的 `(10,0,0)`。 |
| `interp.usda` / `interp.usdc` | 来自审计夹具 `interp.usda`（D-04）：`primvars:st` 与 `primvars:displayColor` 无 `interpolation` metadata。`usdcat -o interp.usdc interp.usda`。 |
| `halfbug2.usda` / `halfbug2.usdc` | 在审计 `halfbug2.usda`（D-05：`half2[] h2`、`half4[] h4`、`string tail`）基础上增加标量 half2/half4、可观测的 `half2[] primvars:st`（vertex）与 `half4[] primvars:displayColor`（uniform）网格以及 stage metadata。`usdcat -o halfbug2.usdc halfbug2.usda`。 |
| `quath.usda` / `quath.usdc` | 在审计 `quath.usda`（D-05：`quath qh`、`quath[] qhs`）基础上增加 `quath xformOp:orient`（配 `xformOpOrder`）与网格，用于同时验证 quath 标量/数组读取与旋转数值。`usdcat -o quath.usdc quath.usda`。 |
| `bind_parent.usda` | 来自审计夹具 `bind_parent.usda`（D-06），增加 stage metadata；红色 `Red` 材质绑定在祖先 `/Root`，子网格 `/Root/ChildMesh` 无自身绑定。 |
| `collection4.usda` | 来自审计夹具 `collection4.usda`（D-07）：`material:binding:collection:all = [</M.collection:materialBind:all>, </Mat>]` 双目标 + `CollectionAPI:materialBind:all` + `collection:materialBind:all:includes = [</M>]`，经 `usdchecker` 通过。 |
| `meta_roundtrip.usda` / `sub.usda` | `meta_roundtrip.usda` 为 `/usr/bin/usdcat` 对审计元数据夹具做文本 round-trip 输出（D-08），包含 `customLayerData` 中 `string[] tags = ["a", "b"]`、嵌套 dictionary、subLayers `(offset=2; scale=3)`。`sub.usda` 为 subLayers 引用目标（来自审计 `sub.usda`，补充 stage metadata）。 |
| `meta2.usda` / `meta2.usdc` | 来自审计 `meta2.usda`（D-14），增加 stage metadata；`usdcat -o meta2.usdc meta2.usda` 后 Crate 以并行 `subLayerOffsets = [[2,3]]` 保存 layer offset/scale。 |
| `unsupported_geom.usda` | 来自审计夹具 `unsupported_geom.usda`（D-13）：Cube/Sphere/PointInstancer；第三轮起 Cube/Sphere 走 Gprim 几何、PointInstancer 在缺少 prototypes 时记录 limitation，回归改用内联 `TetMesh`；第四轮起 `TetMesh` 也真实生成表面几何，`unsupportedPrims` 仅用于真正未知的未来 Gprim 类型。 |

说明：审计报告中的临时夹具位于 `/tmp/audit-d/fixtures`，其中部分 `usdchecker` 仅因缺少 `metersPerUnit`/`upAxis` 报错；复制进本目录时已按需补齐 stage metadata，所有新夹具均经 `/usr/bin/usdchecker` 校验 `Success!`。

## 第三轮补全夹具（Gprim / PointInstancer / subLayers / variants / relocates / shader / subdivision）

| 夹具 | 来源 / 说明 |
| --- | --- |
| `gprims.usda` / `gprims.usdc` | 手写：Cube(size, 位移+MaterialBindingAPI)、Sphere(radius,purpose=render)、Cone/Cylinder/Capsule(radius/height/axis)、Plane(width/length/axis)、Points(points/widths/displayColor)、Sphere(visibility=invisible)、Sphere(purpose=proxy) + Material。`usdcat -o gprims.usdc gprims.usda`。 |
| `pointinstancer.usda` / `pointinstancer.usdc` | 手写：Scope Prototypes(Cube+Mat, Sphere)、PointInstancer(prototypes/protoIndices/positions/quath orientations/scales/indices)。`usdcat -o pointinstancer.usdc pointinstancer.usda`。 |
| `sublayers_main.usda` / `sublayers_main.usdc` + `sublayers_overlay.usda` + `sublayers_base.usda` | 手写三层：base 含 timeSamples translate 与 BaseTri/Mat(red)；overlay 含 OverlayTri 与 Mat(green) 强覆盖；main `subLayers=[overlay, base(offset=2;scale=3)]`。`usdcat -o sublayers_main.usdc sublayers_main.usda`（保留 subLayers 指向 .usda）。 |
| `sublayers_flat.usda` | `/usr/bin/usdcat --flatten sublayers_main.usda > sublayers_flat.usda`，用于与加载器 layer-stack 合成结果作等价回归；经 `usdchecker` 通过。 |
| `variants_chain.usda` / `variants_chain.usdc` | 手写：`Chained` 的 variant body metadata 中续选 inner=two 并内嵌 `variantSet "inner"`；`Both` 在 prim 级同时选择 outer/inner 并包含嵌套 inner。`usdcat -o variants_chain.usdc variants_chain.usda`。 |
| `collections_advanced.usda` / `collections_advanced.usdc` | 手写：`CollectionAPI:materialBind:set` + `membershipExpression = "//Root/GroupA & !(//Root/GroupA/Excluded)"` + `expandPrims` 材质 collection 绑定与排除/外部 mesh。`usdcat -o collections_advanced.usdc collections_advanced.usda`。 |
| `relocates.usda` / `relocates.usdc` | 手写：layer metadata `relocates = { </Root/Old>: </Root/New> }`，Old 下 Mesh Tri + Mat + 绑定。`usdcat -o relocates.usdc relocates.usda` 时 Apple USD Tools 自动升级并写出 Crate **0.11.0**（`layerRelocates` typeCode 58）。 |
| `shader_graph.usda` / `shader_graph.usdc` | 手写：UsdPreviewSurface + UsdUVTexture(scale/bias/fallback/sourceColorSpace/wrapS/T/st) + UsdTransform2d + UsdPrimvarReader_float2，纹理引用既有 `textures/albedo.png`。数学节点（UsdMultiply/UsdAdd/UsdMix/UsdLerp/UsdClamp/UsdPower）与程序化节点 limitation 由回归内联 USDA 覆盖（Apple SDR 注册表不含这些 math shader id，放进独立夹具会使 usdchecker 失败）。`usdcat -o shader_graph.usdc shader_graph.usda`。 |
| `subdivision.usda` / `subdivision.usdc` | 手写：ClosedCube(catmullClark + faceVarying st + constant displayColor + Mat 绑定)、OpenGrid(2 quads 边界)、BilinearQuad、LoopTri、CreasedCube(creaseIndices/Sharpnesses)。`usdcat -o subdivision.usdc subdivision.usda`。 |

生成与校验命令：

```bash
cd test-assets/formats/usd
for f in gprims pointinstancer sublayers_main variants_chain relocates shader_graph subdivision collections_advanced; do
  /usr/bin/usdcat -o "$f.usdc" "$f.usda"
done
/usr/bin/usdcat --flatten sublayers_main.usda > sublayers_flat.usda
for f in gprims.usda gprims.usdc pointinstancer.usda pointinstancer.usdc \
         sublayers_base.usda sublayers_overlay.usda sublayers_main.usda sublayers_main.usdc sublayers_flat.usda \
         variants_chain.usda variants_chain.usdc collections_advanced.usda collections_advanced.usdc \
         relocates.usda relocates.usdc shader_graph.usda shader_graph.usdc subdivision.usda subdivision.usdc; do
  /usr/bin/usdchecker "$f" || echo "FAILED $f"
done
```

校验结果全部 `Success!`；`relocates.usdc` 头部版本为 `00 0b 00`（0.11.0），其余新 USDC 为 `0.8.0`。USDC 0.9/0.10 兼容性回归通过将 `variant.usdc` 版本字节改为 0.9.0/0.10.0 验证同一 section/value 基模型可解析（第四轮已补齐 0.4–0.14 完整解析与 0.15/0.16 结构兼容；仅 >0.16 未来版本明确拒绝）。

## 第四轮补全夹具（曲线/曲面/TetMesh、UDIM/图像解码、spline/array-edit、实例 primvar、完整路径表达式、list-op、Crate 0.4–0.14）

| 夹具 | 来源 / 说明 |
| --- | --- |
| `geometry_curves.usda` / `geometry_curves.usdc` | 手写：BasisCurves Linear/CubicBezier/CubicCatmull、NurbsCurves(order=3,knots,range,pointWeights)、HermiteCurves(points/tangents)、NurbsPatch(3×3, u/vOrder/knots/range/weights)、TetMesh(points,tetVertexIndices)。`/usr/bin/usdchecker geometry_curves.usda` → `Success!`；`usdcat -o geometry_curves.usdc geometry_curves.usda`。 |
| `shader_udim.usda` / `shader_udim.usdc` | 手写：UsdPreviewSurface + UsdUVTexture(`textures/checker.<UDIM>.png`, st 连接 UsdPrimvarReader_float2, scale timeSamples 0/10, bias/fallback/sourceColorSpace/wrap) + diffuseColor timeSamples；`usdchecker` → `Success!`；`usdcat -o shader_udim.usdc shader_udim.usda`。 |
| `textures/checker.1001.png` / `checker.1011.png` | 手写 PNG 2×2 RGBA（zlib/Python），用于 UDIM 展开与像素采样；`checker.1001` 对角青色/白，`checker.1011` 对角绿色/白。 |
| `textures/quad_rgba.png` / `photo.jpg` | 手写 2×2 RGBA PNG（红/绿/蓝/黄+alpha）；`sips -s format jpeg textures/quad_rgba.png --out textures/photo.jpg` 生成 JPEG，用于真实 PNG/JPEG 解码与双线性采样回归。 |
| `spline_anim.usda` / `spline_anim.usdc` | 手写 `#usda 1.2`：UsdPreviewSurface `inputs:roughness.spline = { pre: held, post: linear, 0: 0.1; post linear, 10: 0.9 }`；`usdchecker` → `Success!`；`usdcat -o spline_anim.usdc spline_anim.usda` 写出 Crate **0.12.0**（header 0c）。 |
| `array_edit_base.usda` / `array_edit.usda` / `array_edit.usdc` | 手写 `#usda 1.2` 两层：base 提供 points/weights，顶层用 `edit [...]` 的 write/append/minsize/prepend/erase/resize/fill 与 timeSamples edit；`usdchecker` 均通过；`usdcat -o array_edit.usdc array_edit.usda` 写出 Crate **0.14.0**（header 0e）。 |
| `pointinstancer_primvars.usda` / `.usdc` | 手写：PointInstancer 两实例 + `primvars:displayColor` 两值 + `primvars:displayColor:indices=[1,0]` + `primvars:customValue`；原型 Mesh 自带蓝色 displayColor。`usdchecker` → `Success!`；`usdcat` 转换。 |
| `collections_expression.usda` / `.usdc` | 手写：CollectionAPI + `membershipExpression = "(//Root/A//* - //Root/A/Drop) + //Root/B{name:B}"` 与 ref 集合 `"//Root/C* & ~%/Root:collection:materialBind:full"`；三个材质 MatRed/MatGreen/MatBlue；`usdchecker` → `Success!`；`usdcat` 转换。 |
| `listop_main.usda` + `listop_base.usda` + `listop_a/b/c.usda` | 手写两层：base references=[a,b]、payload=[b]；main prepend references=[c]、delete references=[a]、append payload=[c]；a/b/c 为 Part Xform translate 1/2/3 + Tri Mesh；`usdchecker` 全部通过；对照 `usdcat --flatten listop_main.usda`：Order translate=3、Payload translate=2、Removed 空。 |
| `crate_legacy.usda` / `crate_legacy.usdc` | 手写源（float[] xs 18 值、int[] ids 24 值、float[] cs 20 个整数值、float width），`usdcat -o crate_legacy.usdc crate_legacy.usda` 生成 0.8.0 基准。 |
| `crate_legacy_04.usdc` / `_05` / `_06` / `_07` | 由 `crate_legacy.usdc` 按 OpenUSD `crateFile.cpp` v25.11 版本布局重写值区：0.4 数组 rank u32+count u32 且全解压；0.5 去 rank、count u32、保留整数压缩；0.6 保留浮点压缩（code 'i' + LZ4）且 count u32；0.7 count u64；全部经 `/usr/bin/usdchecker` 校验 `Success!`。 |
| `crate_timecode_09.usda` / `.usdc` | 手写 `timecode t = 5`，`usdcat` 自动升级为 Crate **0.9.0**（typeCode 56）；`usdchecker` → `Success!`。 |
| `crate_path_expr_10.usda` / `.usdc` | 手写 `pathExpression p = "//Root - //Root/Skip"`，`usdcat` 自动升级为 Crate **0.10.0**（typeCode 57）；`usdchecker` → `Success!`。 |

说明：`collections_advanced.usda` 的 `membershipExpression` 按 OpenUSD 25.11 expression-mode 语义（只对候选路径本身求值，不做祖先前缀展开）更新为 `"//Root/GroupA// - //Root/GroupA/Excluded"`，并重新生成 `.usdc`。

生成与校验命令：

```bash
cd test-assets/formats/usd
for f in geometry_curves shader_udim spline_anim array_edit pointinstancer_primvars collections_expression \
         crate_legacy crate_timecode_09 crate_path_expr_10 listop_a listop_b listop_c listop_base listop_main; do
  /usr/bin/usdcat -o "$f.usdc" "$f.usda" || true
done
for f in geometry_curves.usda geometry_curves.usdc shader_udim.usda shader_udim.usdc \
         spline_anim.usda spline_anim.usdc array_edit_base.usda array_edit.usda array_edit.usdc \
         pointinstancer_primvars.usda pointinstancer_primvars.usdc collections_expression.usda collections_expression.usdc \
         collections_advanced.usda collections_advanced.usdc listop_a.usda listop_b.usda listop_c.usda listop_base.usda listop_main.usda \
         crate_legacy.usda crate_legacy.usdc crate_legacy_04.usdc crate_legacy_05.usdc crate_legacy_06.usdc crate_legacy_07.usdc \
         crate_timecode_09.usda crate_timecode_09.usdc crate_path_expr_10.usda crate_path_expr_10.usdc; do
  /usr/bin/usdchecker "$f" || echo "FAILED $f"
done
```

结果：上述所有夹具 `usdchecker` 输出 `Success!`（USDZ 内嵌相关旧夹具除外）；`usdchecker` 对 `shader_udim.usda` 的 UDIM 模板仅给出 assetLocalization 次要警告，不影响成功校验。所有新增 `.usdc` 由 Apple USD Tools 0.25.11 生成（0.12/0.14 由 spline/array-edit 自动升级，0.9/0.10 由 timecode/pathExpression 自动升级），`crate_legacy_04..07.usdc` 由按公开 `crateFile.cpp` 布局的生成脚本重写并用 `usdchecker` 验证。
