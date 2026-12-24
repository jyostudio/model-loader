# STEPLoader（ISO 10303-21 / AP242 / AP214 / AP203）

`src/formats/step/index.ts` 导出：

- `STEPLoader`：同步 `parse(content, options?)` 与异步 `load(url, options?)`。
- `StepLoadOptions`：继承共享 `ModelLoadOptions`，并扩展 `limits`、`tessellation`、`topology`、
  `applyUnits`/`targetUnit`/`unitScale`、外部资源策略及 `verifySignatures`。
- Part 21 edition 3 工具：`parsePart21()`、`StepDocument`、`resolveStepLimits()`、
  `resolveStepExternalResources()` / `resolveStepExternalResourcesSync()`、`verifyStepSignatures()`、
  `inspectStepSignatures()`、`parseTrustedCertificates()`。
- 拓扑/布尔工具：`repairStepMesh()`、`stepMeshBoolean()`、`mergeStepMeshes()`。
- 类型：`StepMetadata`、`StepUnitRecord`、`StepStyleAssignmentRecord`、`StepLimitationRecord`、
  `StepOccurrenceRecord`、`StepTessellationOptions`、`StepTopologyOptions`、`StepBooleanOperation`、
  `StepSignatureVerificationOptions`、`StepSignatureVerificationRecord`、`StepAnnotationRecord` 等。

`STEPLoader` 输出统一的 `Model`（`model.format === "step"`）。默认**不在未请求时改变坐标单位或上轴**
（单位/上轴写入 metadata；通过 `applyUnits`/`unitScale` 可显式把长度换算到 `mm`/`m` 等）。平面面使用内置
Mapbox earcut 3.0.2（ISC，见 `THIRD_PARTY_NOTICES.md`），自相交边界通过平面布置分解成简单面片后三角化。
非平面 B-rep 面（解析二次曲面、扫掠/旋转、NURBS、复合/曲线边界/偏移等包装曲面）在参数域（UV）裁剪、
earcut（含孔洞）并自适应细分后映射回 3D，输出顶点位置、解析曲面法线与自然参数 UV。负行列式（镜像）变换通过
共享 `transformMeshInPlace()` 烘焙，面绕序只翻转一次、法线按逆转置变换。

```ts
import { STEPLoader } from "@jyostudio/model-loader";

const model = new STEPLoader().parse(stepText, {
  limits: { maxTriangles: 5_000_000 },
  tessellation: {
    chordTolerance: 3e-4,
    maxSubdivisionDepth: 7,
    boundaryTolerance: 1e-4,
    repairOffSurfaceBoundaries: true,
    closedLoopSide: "infer"
  },
  applyUnits: true,
  targetUnit: "mm",
  topology: {
    weld: true,
    repairTJunctions: true,
    orientFaces: true,
    repairSelfIntersections: true,
    booleanOperations: [{ operation: "union", a: 10, b: 20, resultName: "combined" }]
  },
  externalResourcePolicy: "error",
  verifySignatures: { trustedCertificates: [rootCertPem], requireTrustedCertificate: true }
});

const loaded = await new STEPLoader().load(url, {
  fetch: customFetch,
  signal: controller.signal,
  name: "part",
  baseUrl: "https://example.test/models/part.stp",
  limits: { maxInputLength: 64 * 1024 * 1024 }
});
```

## 支持矩阵

| 类别 | 实体 / 语法 | 状态 | 输出与说明 |
|---|---|---|---|
| Part 21 | 简单/复杂实体、多 DATA 段、注释、多行记录、嵌套参数、用户自定义关键字 `!NAME` | ✅ | 严格校验括号、逗号、重复 id、截断与非法 token，抛 `StepSyntaxError`/`StepError`（含 id、line、column、offset）。 |
| Part 21 字符串/换行 | `''`、`\\`、`\X\hh`、`\X2\...\X0\`、`\X4\...\X0\`、`\S\c`、`\P[A-I]\`、`\N\`/`\F\`、CR/LF | ✅ | `\P[A-I]\`/`\S\c` 代码页映射；`\N\`/`\F\` 作为 edition 3 打印控制指令不进入值；字符串内换行按 token 分隔符丢弃。 |
| Part 21 edition 3 外部资源 | `ANCHOR`、`REFERENCE`（`#id=<uri>` / `@id=<uri>` / `#CONST=<uri>`）、`@id` 值实例、`#CONST`/`@CONST`、`<uri>` 参数、`{tag:value}` 标签 | ✅ | `parse` 用 `options.resources`/`resolveResource` 同步递归解析；`load` 通过 `fetch`/`resourceLoader`/`resources` 异步递归加载并处理相对 URI/`baseUrl`。外部实体按无冲突 id 合并并深度重写 `#id`/`@id`/常量/资源引用；`StepDocument` 暴露 `entityAliases`、`valueInstances`、`constants`、`resolvedAnchors`、`externalResources`、`externalFiles`、`externalDocuments`。支持循环检测、`externalMaxDepth`/`externalMaxResources`/`externalMaxTotalBytes`；缺失策略 `externalResourcePolicy: "error" \| "null" \| "keep"`，全部记录到 `metadata.external`。`ANCHOR` 的 `@id` 值引用、资源、常量和标签递归解析。 |
| Part 21 SIGNATURE / CMS | `SIGNATURE; Base64(CMS SignedData) ENDSEC;`（结束标记之后或旧位置） | ✅ 解析 + 可选/按需验证 | 纯 TypeScript 同步实现 ASN.1 DER/BER、CMS SignedData、X.509、SHA-1/256/384/512、RSA PKCS#1 v1.5、ECDSA P-256/P-384（含显式 EC 参数证书）；按 edition 3 只对 `SIGNATURE` 之前 basic alphabet 字符计算摘要。`verifySignatures: true/{...}` 验证 `messageDigest`、signedAttrs 签名、证书签名/有效期；`trustedCertificates` + `requireTrustedCertificate` 控制信任链；结果写入 `metadata.signatures`（`valid`/`valid-untrusted`/`invalid`/`not-requested`）。默认失败抛 `StepError`，`failurePolicy: "record"` 仅记录；未开启验证时仅解析 CMS 元数据（无效 Base64 记为 `not-requested` 错误）。 |
| AP242 tessellated | `TRIANGULATED_FACE`、`COMPLEX_TRIANGULATED_FACE`、`TRIANGULATED_SURFACE_SET`、`COMPLEX_TRIANGULATED_SURFACE_SET`、`TESSELLATED_SOLID`、`TESSELLATED_SHELL`、`TESSELLATED_SURFACE_SET` | ✅ | `COORDINATES_LIST`、`pnindex`、normals（无/单条/逐点，非法回退并告警）、triangle strips/fans（CAx-IF Figure 3 交替绕序）、legacy 布局。 |
| B-rep 拓扑 | `FACETED_BREP`、`MANIFOLD_SOLID_BREP`、`BREP_WITH_VOIDS`、`CLOSED_SHELL`/`OPEN_SHELL`/`ORIENTED_CLOSED_SHELL`、`FACE_SURFACE`/`ADVANCED_FACE`/`ORIENTED_FACE`、`FACE_BOUND`/`FACE_OUTER_BOUND` | ✅ | `POLY_LOOP`、`EDGE_LOOP`/`ORIENTED_EDGE`/`EDGE_CURVE`；凹多边形、孔洞、外环朝向、镜像/壳体翻转。平面面自相交边界经平面布置分解后三角化；非共面边界默认投影到拟合平面修复；`BREP_WITH_VOIDS` 保持内壳负向绕序。 |
| B-rep 曲线边 | `LINE`、`CIRCLE`、`ELLIPSE`、`POLYLINE`、`B_SPLINE_CURVE(_WITH_KNOTS)`、`RATIONAL_B_SPLINE_CURVE`、`BEZIER_CURVE`、`QUASI_UNIFORM_CURVE`、`UNIFORM_CURVE`、`SURFACE_CURVE`/`SEAM_CURVE`、`TRIMMED_CURVE`、`COMPOSITE_CURVE`、`OFFSET_CURVE_3D`、`CURVE_REPLICA`、2D `PCURVE`、`OFFSET_CURVE_2D`（参数域） | ✅ | de Boor + 一阶导、周期/闭合/端点裁剪、弦高自适应采样；`OFFSET_CURVE_3D` 共面法向偏移；`OFFSET_CURVE_2D` 按 ISO 10303-42 在参数平面内沿左法向（切线逆时针 90°）偏移并作为 `PCURVE`/裁剪曲线使用；`CURVE_REPLICA` 施加 CTO。未知自定义曲线仍逐面记录 `UNRESOLVED_CURVE_BOUNDARY` 并线框回退。 |
| B-rep 解析/包装曲面 | `CYLINDRICAL_SURFACE`、`CONICAL_SURFACE`、`SPHERICAL_SURFACE`、`TOROIDAL_SURFACE`、`SURFACE_OF_REVOLUTION`、`SURFACE_OF_LINEAR_EXTRUSION`、`B_SPLINE_SURFACE*`、`RATIONAL_B_SPLINE_SURFACE`、`BEZIER_SURFACE`、`QUASI_UNIFORM_SURFACE`、`UNIFORM_SURFACE`、`OFFSET_SURFACE`、`RECTANGULAR_TRIMMED_SURFACE`、`SURFACE_REPLICA`、`RECTANGULAR_COMPOSITE_SURFACE`（含 `SURFACE_PATCH`/`RECTANGULAR_SURFACE` 段）、`CURVE_BOUNDED_SURFACE`（作为面几何） | ✅ | 解析求值/一阶导/法线、NURBS 张量积；`OFFSET_SURFACE` 沿底层法线偏移，投影含有限参数域多起点搜索，**按局部 Jacobian 反转裁剪折叠/自交参数区域**（`self_intersect` 解析并记录，折叠区在自适应细分中剔除，全部折叠时不再线框回退而输出空几何并记录 `offsetSelfIntersectionClipped`）；`RECTANGULAR_TRIMMED_SURFACE` 重参数化并裁剪；`RECTANGULAR_COMPOSITE_SURFACE` 支持 n_u×n_v 段线性参数重映射与 `u_sense`/`v_sense`；`CURVE_BOUNDED_SURFACE` 支持 `BOUNDARY_CURVE`/`OUTER_BOUNDARY_CURVE`/`PCURVE`/`SURFACE_CURVE`/3D 曲线边界、`implicit_outer` 及显式/方向推断外环；`SURFACE_REPLICA` CTO/AXIS2 变换。 |
| 曲面裁剪与 UV 修复 | 周期接缝/极点、偏离曲面边界、自相交 UV 环、纯闭合 UV 等参数轮廓（无 seam 的球冠/环带） | ✅ | 边界点投影超 `boundaryTolerance` 时默认（`repairOffSurfaceBoundaries: true`）重试全局投影并吸附到参数域、计入 `boundaryProjectionRepairs` 与 warning；`false` 可恢复严格线框回退。自相交 UV 环（含零有向面积的蝴蝶结）用平面布置图分解为简单面片后 earcut，计入 `selfIntersectionRepairs`。纯闭合等参数轮廓（单/多纬线圈、经线圈）自动推断/合成参数域矩形：默认 `closedLoopSide: "infer"` 按边界环方向/面法线取内侧，另支持 `"small"`/`"large"`/`"positive"`/`"negative"`；球面天然 `v∈[-π/2,π/2]`、有限域包装曲面用其 domain、周期曲面用半周期。 |
| 退化几何 | 少于 3 点/零面积/共线退化环、未知曲面、求值失败的边 | 回退 + 记录 | 退化环/面跳过并记录 `DEGENERATE_FACE`/`TRIANGULATION_WARNING`；真正未知的自定义 schema 曲面（无求值器）输出边界线框并记录 `UNSUPPORTED_SURFACE`（含曲面类型/原因）。 |
| 全局拓扑修复与布尔 | `options.topology`（默认启用）；`union`/`intersection`/`difference` | ✅ | 合并后逐网格：按容差/精确去重焊接、移除退化/重复三角形（可开关）、修复边界 T 接缝（插值法线/UV）、拆分非流形边为流形片（尽力，记录检测/修复数）、跨共享边一致化绕序并对外向闭合分量按有向体积矫正（`BREP_WITH_VOIDS` 保留内壳方向；tessellated 输入默认保留源绕序，可 `orientFaces: true` 覆盖）、检测三角形自交并对闭合相交分量执行可选体素 marching-tetrahedra 修复（默认开启，`selfIntersectionResolution` 默认 24，`repairSelfIntersections: false` 仅检测）。布尔用带属性插值与材质的 BSP CSG，可选择实体 id、`representationId`、网格名或 `{entityId,representationId,meshName}`；统计与结果写入 `metadata.topology`。`topology.enabled: false` 或 `keepFacesIndependent: true` 保留面独立输出。 |
| 单位 | SI 前缀单位、`CONVERSION_BASED_UNIT`（INCH 等） | ✅ | 默认仍保持源坐标，写入 `metadata.unit`/`unitScaleToMm`/`units[]`；新增 `applyUnits: true` + `targetUnit`（`mm`/`m`/`cm`/`um`/`km`/`in/inch`/`ft`/`yd`/`mil`，默认 `mm`）按源单位换算，或 `unitScale` 显式倍率（优先）。记录 `metadata.unitApplication`（源/目标单位、`sourceScaleToMm`、`targetScaleToMm`、`scaleFactor`、`applied`）。 |
| 颜色/样式/材质 | `STYLED_ITEM`/`OVER_RIDING_STYLED_ITEM`、`SURFACE_STYLE_USAGE`、`SURFACE_SIDE_STYLE`、`SURFACE_STYLE_FILL_AREA`、`FILL_AREA_STYLE`、`SURFACE_STYLE_RENDERING(_WITH_PROPERTIES)`、`SURFACE_STYLE_TRANSPARENT`、`SURFACE_STYLE_REFLECTANCE_AMBIENT(_DIFFUSE(_SPECULAR))`、`COLOUR_RGB`、预定义色 | ✅ | 颜色钳制/透明度/独立材质；反射率映射到 `Material.ambientFactor`/`diffuseFactor`/`specularFactor`/`reflectionFactor`/`specularExponent`/`specular`，记录 `metadata.styles[].reflectance`。 |
| 纹理/图案填充 | AP242 `SINGLE_TEXTURE_STYLE_TESSELLATION_SPECIFICATION`、`STYLED_TESSELLATED_FACE_OR_SURFACE_WITH_SINGLE_TEXTURE`、`FILL_AREA_STYLE_TEXTURE`、`SURFACE_STYLE_TEXTURE`、`TEXTURE_MAP`、`TEXTURE_IMAGE`、`HATCHING`、`FILL_AREA_STYLE_HATCHING`、`FILL_AREA_STYLE_TILES` | ✅ | 纹理映射为 `Material.diffuseMap`/`textures`（`textureType`、`options.clamp`、`textureUse`），反射率链同时关联 `reflectionMap`；支持 `data:` URI、内嵌 Base64、STEP binary、像素数组、外部 URI 同步/异步加载，加载字节写入 `TextureMap.embeddedContent`；tessellated 面按 `pnindex`/坐标顺序写 UV，带纹理的平面/曲面 B-rep 输出自然 UV/面内参数 UV；`HATCHING`（line_style/spacing/angle/relative_offset）与 `FILL_AREA_STYLE_HATCHING`（间距向量/颜色/角度）、tile repeat 向量记录到 `metadata.styles[].hatching` 与材质 `fillPatterns`/`hatching`。缺失外部图像不致命，记录 `textureEmbedded: false`/`textureSource`。 |
| 装配 | `MAPPED_ITEM` + `REPRESENTATION_MAP` + 变换实体、`SHAPE_DEFINITION_REPRESENTATION`、`NEXT_ASSEMBLY_USAGE_OCCURRENCE`、`CONTEXT_DEPENDENT_SHAPE_REPRESENTATION` 等 | ✅ | 变换烘焙进网格；实例逐实例输出、共享几何按顶层同变换去重；循环抛 `StepError`；记录 `metadata.occurrences`/`assemblies`。布尔可按 `representationId` 选择装配表示。 |
| Non-geometry / ANNOTATION | `DRAUGHTING_MODEL`、`DRAUGHTING_CALLOUT`、`ANNOTATION_*`、`TEXT_LITERAL` 等 | ✅ | 不产出网格，汇总到 `metadata.annotations`。 |
| 线框模型 | `SHELL_BASED_WIREFRAME_MODEL`、`EDGE_BASED_WIREFRAME_MODEL`、`GEOMETRIC_SET`、`GEOMETRIC_CURVE_SET`、独立 `EDGE_CURVE`/`EDGE_LOOP`/`POLY_LOOP` | ✅ | 输出 `GeometryType.Line` 网格，不生成面。 |

## 几何语义与选项

- **平面面**：`face_geometry` 为 `PLANE` 时走平面三角化；自相交边界用平面布置分解成简单面后 earcut。非共面边界
  默认（记录 `planarFaceRepairs`）投影到拟合平面修复；只有退化/无法三角化才线框回退。
- **非平面面**：边界环映射到 UV 时优先使用匹配 `PCURVE`，否则采样 3D 边界投影（周期展开/seam 偏振修复/极点 hint）。
  若投影残差超过 `boundaryTolerance × max(1, |p|)`：默认 `repairOffSurfaceBoundaries: true` 重试全局投影并接受吸附
  （记录 `boundaryProjectionRepairs` 与 warning）；设为 `false` 时回退线框并记录 `UNSUPPORTED_SURFACE`。
- **闭合等参数 UV 轮廓**：当面无有效二维 UV 环、只有闭合的纬线/经线等参数轮廓时，合成参数域矩形并计数
  `inferredClosedLoops`。默认推断使用该面边界环方向与面向法线；`closedLoopSide` 可显式覆盖。若曲面在两个方向都
  无有限参数域（如无限圆柱上仅一条闭合圆且无 seam/邻接边界约束），数学上无法确定有限区域，仍以明确 limitation
  报告（可改用 `RECTANGULAR_TRIMMED_SURFACE` 或提供 seam 边界）。
- **UV 细分**：矩形无孔 UV 域走结构化网格（偏移曲面的折叠区域仍逐三角形检查有效性）；其余域 earcut 后在 UV
  内按 3D 弦高自适应细分，折叠/无效参数区域被细分裁剪并计入 `offsetSelfIntersectionClipped`。每个输出顶点从曲面
  精确求值，法线与 `same_sense`/壳体翻转一致，自然参数 `(u,v)` 写入 `textureCoordinates`。
- **包装曲面**：`RECTANGULAR_TRIMMED_SURFACE`、`SURFACE_REPLICA`、`OFFSET_SURFACE`、`RECTANGULAR_COMPOSITE_SURFACE`
  可递归包装任何已支持的基曲面；`CURVE_BOUNDED_SURFACE` 的 `trimLoops` 在面 bounds 为空/缺省时作为面固有裁剪使用。
- **拓扑修复默认值**：`topology.enabled` 默认 `true`；`weld` 精确去重（需近邻焊接时给 `weldTolerance`）；
  `repairTJunctions`、`splitNonManifoldEdges`、`orientFaces`（B-rep；tessellated 默认保留源绕序除非显式
  `orientFaces: true`）、`repairSelfIntersections` 默认开启。修复统计写入 `metadata.topology`。
- **布尔**：`topology.booleanOperations` 在拓扑清理前对渲染后的世界空间网格执行（支持嵌套顺序，后续操作可按
  `resultName` 选取结果）；`a`/`b` 可以是实体 id、`#id` 字符串、网格名/末尾名或含
  `entityId`/`representationId`/`meshName` 的选择器对象。`keepOperands` 可保留原网格。布尔结果为近似三角网
  （保留位置/法线/UV/材质；材质可用 `material` 覆盖）。
- **自交修复**：检测基于 AABB + 边-三角形严格相交测试（超过 `maxSelfIntersectionTriangles` 默认 4000 时跳过检测并
  计入 `selfIntersectionDetectionSkipped`）。闭合相交分量合并后用 marching tetrahedra 体素化（默认分辨率 24；
  非零环绕处理重叠壳体并集），输出流形闭合网格；这是**几何近似重建**，不保留原边界细分，适合修复坏壳而非
  精确 CAD 曲面。开放曲面只检测记录。
- **单位缩放**：`applyUnits`/`unitScale` 在拓扑与布尔之后对所有网格（含线框）位置统一缩放，w 不变；源单位
  未知且未显式给 `unitScale` 时保持原坐标并记录 reason/warning。
- **签名**：`verifySignatures` 默认关闭（仅解析 CMS 元数据写入 `metadata.signatures`）。开启后先检查摘要、再检查
  签名数学与证书链。无 `trustedCertificates` 时数学正确但 `trusted=false`/`status="valid-untrusted"`；给
  `requireTrustedCertificate: true` 则视为验证失败。`failurePolicy: "record"` 返回模型并保留失败记录；默认抛
  `StepError`。信任锚可为 PEM、Base64 DER 或 DER 字节数组，支持多个锚点。证书过期默认失败（可用
  `allowExpiredCertificates`、`verificationTime` 调整）。不支持 RSA-PSS/Ed25519/其他曲线时会明确记录
  `signatureAlgorithmSupported: false` 并验证失败。

## 选项表

### `options.tessellation`

| 字段 | 默认值 | 说明 |
|---|---:|---|
| `conicAngleTolerance` | `π/24` | `CIRCLE`/`ELLIPSE` 边最大角度步长（`(0,2π]`）。 |
| `conicMaxSegments` | `64` | 单条圆锥曲线最大段数（1..10000）。 |
| `curveMaxSegments` | `256` | 样条/扫掠/复合曲线最大采样段数（1..10000）。 |
| `chordTolerance` | `5e-4` | 相对弦高容差（`(0,1]`）。 |
| `maxSubdivisionDepth` | `6` | UV 自适应细分最大深度（0..12）。 |
| `boundaryTolerance` | `1e-4` | 判定边界点在曲面上的相对容差（`(0,1]`）。 |
| `repairOffSurfaceBoundaries` | `true` | 投影吸附偏离曲面的边界点；`false` 则线框回退+limitation。 |
| `closedLoopSide` | `"infer"` | 单条纯闭合等参数 UV 环取侧：`infer`/`small`/`large`/`positive`/`negative`。 |

### `options.topology` 与布尔操作数

| 字段 | 默认值 | 说明 |
|---|---:|---|
| `enabled` / `keepFacesIndependent` | `true` / `false` | 关闭或用后者保持逐面独立输出。 |
| `weld` / `weldTolerance` | `true` / `0`（精确） | 顶点去重；近邻焊接显式给绝对容差。 |
| `removeDegenerate` / `removeDuplicateFaces` | `true` / `true`（tessellated 默认保留重复面除非显式开启） | 退化/重复三角形清理。 |
| `repairTJunctions` | `true` | 边界边 T 接缝分割并插值属性。 |
| `splitNonManifoldEdges` | `true` | 非流形边按最延续法向配对拆片；记录检测/修复数。 |
| `orientFaces` / `orientClosedComponentsOutward` | `true`（tessellated 默认 `false`） / `true` | 共享边绕序一致化/闭合分量外向；`BREP_WITH_VOIDS` 内部自动关闭外向翻转。 |
| `detectSelfIntersections` / `repairSelfIntersections` | `true` / `true` | 三角形自交检测与闭合分量体素修复。 |
| `selfIntersectionResolution` / `maxSelfIntersectionTriangles` | `24` / `4000` | 体素网格分辨率（4..96）/检测规模上限。 |
| `booleanOperations` | `[]` | `{operation:"union"\|"intersection"\|"difference", a, b, resultName?, material?, keepOperands?}` 列表。 |

### `options.resources` / 外部资源 / 签名 / 单位

| 字段 | 默认值 | 说明 |
|---|---:|---|
| `resources` / `resolveResource` / `resourceLoader` / `fetch` | — | 共享 `ModelLoadOptions` 回调；同步 `parse` 用前两者，`load` 还支持异步 `resourceLoader`/`fetch`。 |
| `resolveExternalResources` | 自动（有外部符号且提供同步 resolver 时解析；`load` 自动解析） | 是否强制尝试解析 edition 3 外部引用。 |
| `externalResourcePolicy` | `"error"` | 缺失/循环等资源处理：`error` 抛明确 `StepError`；`null` 采用 §10 null_value `$` 并记录；`keep` 保留可实现符号并记录 skipped。 |
| `externalMaxDepth` / `externalMaxResources` / `externalMaxTotalBytes` | `16` / `64` / `256 MiB` | 递归深度/外部文件数量/累计字节限制。单文件还受 `limits.maxInputLength` 约束，合并实体受 `limits.maxEntities` 约束。 |
| `applyUnits` / `targetUnit` / `unitScale` | `false` / `"mm"` / — | 是否按源长度单位缩放及目标单位；`unitScale` 优先且必须为正有限数。 |
| `verifySignatures` | 关闭 | `true` 或 `{trustedCertificates, requireTrustedCertificate, verificationTime, allowExpiredCertificates, failurePolicy, requireAllSigners}`；默认 strict throw，`failurePolicy:"record"` 仅记录。 |

## 安全上限与保留上限

`StepParseLimits` 默认值（`DEFAULT_STEP_LIMITS`，可通过 `options.limits` 覆盖；非法值抛 `RangeError`）：

| 限制 | 默认值 | 说明 |
|---|---:|---|
| `maxInputLength` | 134,217,728 | 字符串字符数/二进制字节数上限（解码前后检查）。 |
| `maxEntities` | 2,000,000 | DATA 段实体总数（含合并后的外部实体）。 |
| `maxNestingDepth` / `maxListLength` / `maxStringLength` | `128` / `5,000,000` / `16,777,216` | 参数嵌套/列表元素/单字符串上限。 |
| `maxVertices` / `maxTriangles` | `20,000,000` / `40,000,000` | 坐标点+多边形顶点累计 / 输出三角形累计。 |

- `metadata.warnings` 最多 128 条、`limitations` 最多 256 条、`occurrences` 最多 10,000 条；完整数量见对应
  `warningCount`/`limitationCount`。
- `load()` 支持 `options.fetch`、`resourceLoader`、`resolveResource`、`resources`、data URI、`signal`（预中止/
  中途取消抛 `signal.reason` 或 `AbortError`）、`baseUrl`、`name`。

## metadata 摘要

主要字段：`format`、`version`/`protocol`、`schema`/`schemaName`/`schemaIdentifiers`、`implementationLevel`、
`header`、`part21`（含 `entityCount`/`anchorCount`/`referenceCount`）、`unit`/`unitScaleToMm`/`unitKnown`/`units`、
`unitApplication`/`appliedUnitScale`/`targetUnit`、`styles`（含 `opacity`/`transparency`/`textureFile`/
`textureFormat`/`textureEmbedded`/`textureByteLength`/`textureSource`/`reflectance`/`hatching`/`patternCount`）、
`warnings`/`warningCount`、`limitations`/`limitationCount`、`occurrences`、`anchors`、`references`、
`resolvedAnchors`（`metadata.external.resolvedAnchors`）、`external`（`files`/`resources`/`anchors`/`references` 与计数）、
`signatures`/`signatureCount`、`topology`（焊接/T 接缝/非流形/翻转/自交/布尔统计）、
`offsetSelfIntersectionClipped`/`selfIntersectionRepairs`/`boundaryProjectionRepairs`/`inferredClosedLoops`/
`planarFaceRepairs`、`annotations`/`annotationCount`、`tessellation`、`representations`、`geometry`、`counts`、
`limits`、`assemblies`、`standaloneGeometry`、`coordinateApproximationCount`、`deduplicatedGeometryCount`、
`modelNameSource`、`sourceUrl`。

`StepLimitationRecord.type` 仍包括：`UNSUPPORTED_SURFACE`（仅无求值器的自定义 schema 曲面或严格模式下的不可映射
边界）、`UNSUPPORTED_SHELL`/`LOOP`/`FACE_BOUND`/`ITEM`、`EMPTY_FACE`、`EMPTY_TESSELLATED_CONTAINER`、
`UNRESOLVED_CURVE_BOUNDARY`（未知曲线类型）、`TRIANGULATION_WARNING`、`DEGENERATE_FACE`、
`UNSUPPORTED_WIREFRAME_EDGE`、`UNRESOLVED_ASSEMBLY_USAGE`。

## 外部条件与处理策略（不再是“功能未实现”）

1. **自定义 EXPRESS schema 的未知几何/曲线类型**：没有对应求值器就无法从标准推断几何（如
   `LOCALLY_REFINED_SPLINE_SURFACE` 或厂商自定义曲面）。行为：明确 `UNSUPPORTED_SURFACE`/
   `UNRESOLVED_CURVE_BOUNDARY` limitation + 边界线框保留；不会静默丢面。
2. **无法确定有限参数区域的无限曲面**：如无限圆柱/平面上仅有一条闭合圆且无 `RECTANGULAR_TRIMMED_SURFACE`、
   有限域基曲面或 seam 邻接信息时，填充区域在数学上不唯一/无界。行为：报告
   `DEGENERATE_FACE`/`UNSUPPORTED_SURFACE` 并保留线框；可选方案是用有限域包装曲面或 `closedLoopSide`
   指定已知有限域的方向。
3. **外部资源可用性与信任锚**：远程文件/纹理缺失受网络与 `resources` 配置制约，严格策略抛 `StepError`，
   `null`/`keep` 策略记录于 `metadata.external`；纹理缺失保留文件名并标 `textureEmbedded:false`。CMS 数学
   验证不依赖外部服务，但证书是否“可信”必须由调用者提供 `trustedCertificates`（库内置无 CA 商店）；无锚时
   明确标 `valid-untrusted`。
4. **数值近似**：三角网面积/体积、圆/椭圆弦高采样、offset 折叠裁剪边界、体素自交修复均为有限容差近似；
   精度由 `tessellation`/`selfIntersectionResolution` 控制并在 metadata 统计。体素修复适合坏壳清理，不用于
   保留精确 NURBS 边界的 CAD 重发布。
5. **CMS 算法覆盖**：支持 RSA PKCS#1 v1.5 + SHA-1/256/384/512 与 ECDSA P-256/P-384（SHA-1/256/384/512）；
   RSA-PSS、Ed25519、P-521 等未内置时会明确记录 `signatureAlgorithmSupported:false` 并判验证失败，不会伪称
   已验证通过。

## 测试与规范依据

- 回归测试：`model-loader/test/step-regression.mjs`（从 `../dist/index.js` 导入），覆盖原有 Part 21 语法/
  edition 3 代码页/装配/曲面/曲面裁剪/纹理样式/限制错误路径，并新增：外部资源同步+异步递归/值实例/常量/
  ANCHOR 值引用/策略/循环/深度与数量限制、RSA+ECDSA CMS 验证/篡改检测/信任策略/记录模式、复合曲面/曲线边界
  曲面（显式外环、`implicit_outer` 孔洞）、`OFFSET_CURVE_2D` 正负距离、`OFFSET_SURFACE` 折叠裁剪、纯闭合球冠/
  环带轮廓推断与 `closedLoopSide`、UV/平面蝴蝶结修复、离面边界吸附与严格回退、非共面平面修复、T 接缝/非流形/
  绕序/自交体素修复、tessellated/装配表示/B-rep 网格布尔、单位缩放、内嵌/外嵌纹理/反射率/HATCHING 等。
- 夹具：`model-loader/test-assets/formats/step/`（全部为项目 MIT 许可下原创/自生成测试夹具；含自签名测试证书
  `signed-rsa.stp`、`signed-ecdsa.stp` 及对应证书，仅用于验证器测试，不用于生产信任）。
- 规范依据：
  - ISO 10303-21:2016（edition 3）— tokens/换行/字符串、ANCHOR/REFERENCE/SIGNATURE、URI/Base64/CMS。
  - ISO 10303-41/42 — B-rep 几何拓扑、曲线曲面（含 `RECTANGULAR_SURFACE`/`SURFACE_PATCH`/
    `RECTANGULAR_COMPOSITE_SURFACE`、`CURVE_BOUNDED_SURFACE`、`OFFSET_SURFACE`、`OFFSET_CURVE_2D`、
    `RECTANGULAR_TRIMMED_SURFACE` 等）。
  - Piegl & Tiller, *The NURBS Book* — B-spline basis/derivative 与齐次有理求值。
  - ISO 10303-46 — 呈现样式、纹理与 `SINGLE_TEXTURE_STYLE_TESSELLATION_SPECIFICATION`。
  - RFC 5652（CMS SignedData）、RFC 5280（X.509 证书/有效期/链）。
  - ISO 10303-242（AP242）— tessellated geometry、样式链、annotation 约定。
