# USDLoader（USDA / USDC / USDZ）

`USDLoader` 是纯 TypeScript 实现的 OpenUSD 静态场景加载器，浏览器与 Node 通用，不依赖 `usdcat` / `usdzip` 或新增运行时依赖。`usdcat` 只用于生成仓库中的 `.usdc` / `.usdz` / flatten 回归夹具。

```ts
import { USDLoader } from "@jyostudio/model-loader";

const loader = new USDLoader();
const model = loader.parse(usdaTextOrBytes, { baseUrl, resources, time: 10 });
const loaded = await loader.load("https://example.com/assets/scene.usdz", {
    fetch,
    signal,
    name: "Hero"
});
```

## 公共契约

- 入口：`src/formats/usd/index.ts` 导出 `USDLoader`（及 `USDLoadOptions`）。
- `parse(content: string | ArrayBuffer | ArrayBufferView, options?: ModelLoadOptions): Model`
  - 字符串仅接受 USDA 文本；二进制按内容魔数识别：`PXR-USDC` → USDC，ZIP（`PK\x03\x04` 等）→ USDZ，`#usda` / `#sdf` 文本 → USDA。
  - `.usd` 不看扩展名，始终按内容识别。
- `load(url, options?)`：支持 `options.fetch`、`resourceLoader`、`resources`、`signal`、`baseUrl`、`name`。主文件 URL 解析为内部 baseUrl，外部 layer、subLayer 与纹理相对它解析。
- `USDLoadOptions` 扩展：
  - `time` / `timeCode` / `usdTime`：时间采样求值时刻。
  - `materialPurpose`：`"preview"` / `"full"` 等；省略等价于 all-purpose。
  - `subdivisionLevel`：细分迭代次数（默认 1，范围 0–4；适用于 `catmullClark` / `loop` / `bilinear` / `uniform`）。
  - `purposes`：可选几何 purpose 过滤器（如 `["render"]`），省略时加载所有 purpose（含 `proxy` / `guide`）。
  - `curveTessellation`：每条曲线 span 的采样段数（默认 16）；`surfaceTessellation`：NurbsPatch 每个参数方向 span 的采样段数（默认 12）。
  - `curvesAsTubes`：为 `true` 时将 BasisCurves/NurbsCurves/HermiteCurves 三角化为带 UV/法线的管线网格（默认 `false`，输出 `GeometryType.Line` 的 `lines` 线框网格）。
- 取消：`parse` 入口与 `load` 的主文件/外部 layer/subLayer/纹理预取、外部纹理解析均检查 `AbortSignal`；取消时原样抛出 `signal.reason`（省略时构造 `AbortError`），不会包装成普通 `Error` 或被可选纹理解析吞掉。
- 所有输出统一：`model.format = "usd"`，`model.metadata.encoding = "usda" | "usdc" | "usdz"`。
- `metadata` 包含：`upAxis`（默认 `"Y"`）、`metersPerUnit`（默认 `0.01`）、`timeCodesPerSecond` / `framesPerSecond`（默认 24）、`startTimeCode` / `endTimeCode`（默认 0）、`defaultPrim`、完整 `layerMetadata`（根 layer stack 合成后的元数据，保留 `subLayers` 原值）、`meshes` 明细（含 `pointCount`/`faceCount`/`subdivisionApplied`/`primitiveType` 等）、`unsupportedPrims`（真正未支持的可渲染图元 `{ path, typeName }` 摘要）、`limitations`、`usdz`（rootLayer/mimetype/files）。不隐式转换单位或轴。
- 时间采样：默认值优先；仅有 `timeSamples` 时默认取最早样本。传入时间时，对同形数值/向量/数组做线性插值，非数值取前一样本；layer stack 的 `layerOffset`/`layerScale` 将层内时间映射为 `stageTime = offset + scale * layerTime`。

## 支持矩阵

| 领域 | 支持 | 限制 / 显式报错 |
| --- | --- | --- |
| USDA 语法 | `#usda` / `#sdf` 头（1.0/1.2/1.4.x）；`#`、`//`、`/* */` 注释；layer/prim/property metadata；`def`/`over`/`class`；`uniform`/`varying`/`custom`/`config` 修饰；点分 prim 类型名；数组 `[]`；tuple/list/dictionary（含 path key 的 relocates 字典、typed dictionary 条目与嵌套 dictionary）；单/双引号、三引号字符串与全部转义、单/三 `@` asset、`<path>`、`None`/bool/数字/`inf`/`nan`；`timeSamples`；关系与 `.connect`；属性 `.spline = { bezier/hermite, pre/post 外推, loop 参数, knot 值/双值 `pre & post`、tangent `(width, slope[, algorithm])` 与 `post none/held/linear/curve`、`{...}` customData }`；`edit [...]` 数组编辑（`write/insert/prepend/append/erase/minsize/resize/maxsize` 字面量与 `[index]` 引用、`fill`）；全部 list-op（`prepend/append/add/delete/reorder`，含 prim/property metadata、reference/payload/inherits/specializes/apiSchemas/variantSets/subLayers、关系 targets 与 connect，及 prim body `reorder nameChildren/properties`）；`variantSet`（含变体内嵌套）/`variants`/`relocates`。 | 语法错误、非法修饰/后缀、未闭合块、重复/越界索引抛带行号/偏移的 `USDA 语法错误` / `USDA 词法错误`，不静默损坏场景。 |
| USDC Crate | **0.4.x–0.14.x 完整解析**（按版本特性）：0.4 压缩结构 section 与数组 rank 前缀、0.5 去掉 rank/整数压缩、0.6 浮点压缩（`'i'`/LUT `'t'`）、0.7 32→64 位数组计数；bootstrap / TOC / `TOKENS` / `STRINGS` / `FIELDS` / `FIELDSETS` / `PATHS` / `SPECS` / ValueData；LZ4 block/chunked buffer；§3b 32/64 位整数压缩（含 64 位溢出回绕）；压缩 int/uint/int64/uint64/float/double/half 数组；inline/out-of-line 标量、向量、矩阵、四元数、字符串/token/asset、half2/half4/quath；dictionary、list op（reference/payload/token/string/path/int，保留原始 explicit/prepend/append/add/delete/reorder 以参与跨层合成）；`timeSamples`；路径树重建（多段链式 `{set=variant}{set2=variant2}`、嵌套 variant body、`specType 10/11`）；`subLayers`/`subLayerOffsets`；typeCode 56 `timeCode`、57 `pathExpression`、58 `relocates`（0.11）、59 `spline`（0.12，二进制 spline blob v1/v2 与 0.13 tangent algorithm）、60 animation block、61 `duration`；0.14 `arrayEdit` ValueRep 标志位与 `VtArrayEditOps` 指令流。 | 0.15/0.16 结构布局按 0.14 兼容读取（feature detect：duration 按 double）；超过 0.16 的未来版本、spline blob 未来版本（v3 loopBoundaryTime/GfTimeCode 原生 spline）、未知 typeCode/压缩编码抛显式 `USDLoader: 不支持…` 错误。 |
| USDZ | ZIP 读取；`mimetype` 校验；根 layer 选择；USDA 或 USDC 根层；包内外部 layer/subLayer 引用与相对纹理；`parse` 内存解析、`load` 通过 fetch/resources/resourceLoader；包内纹理写 `TextureMap.embeddedContent`；`load` 可预取包外相对纹理写入 `externalContent`。 | 嵌套 USDZ、加密 ZIP 拒绝；缺少 USD layer 抛错。`parse` 对包外纹理不发起网络请求（仅 resources/data URI 可提供字节）；`load` 对成功的包外纹理预取写 `externalContent`，失败记入 limitation 并保留 URL。 |
| Prim 树 / 组合 | `defaultPrim` 选择根子树；否则所有根 `def`；`over`/`class` 不单独实例化；嵌套 prim 与 `SceneNode`；内部/外部 `references`/`payload`（layerOffset/layerScale 时间映射）、`inherits`/`specializes`、variant 选择（USDA/USDC、跨引用/子层、嵌套链式 `{a=x}{b=y}`、变体 metadata 续选）；**完整 subLayers layer-stack 合成**与跨层 list-op 语义（explicit 覆盖、delete→add→prepend→append→reorder 顺序、去重/移动规则与 OpenUSD `SdfListOp::ApplyOperations` 一致，已与 `usdcat --flatten` 对照）；`relocates`（根层/引用层、链式 `A→B→C`、嵌套 source 先深后浅搬移，重写 prim 路径、关系目标、材质绑定、collection includes/excludes 与 membershipExpression、shader 连接）；`instanceable`；OpenUSD **LIVRPS** 强度；循环保护。外部缺失 layer/reference/payload/subLayer 在 `parse` 与 `load` 中均记 limitation 并继续（不阻断其余场景），与原文件根层缺失区分。 | 非 `defaultPrim` 子树不加载；缺失 arc 目标记 limitation 并按空 arc 处理；未知/非法 relocate 目标记 limitation；循环引用/变体链超过 64 层停止并记 limitation。 |
| 变换 | 行向量矩阵 `p' = p * M`；`xformOpOrder` 按 OpenUSD 语义反向累积：`M = op(last) * … * op(first)`；支持 `translate`/`translateX/Y/Z`、`scale`/`scaleX/Y/Z`、`rotateX/Y/Z`、`rotateXYZ/XZY/YXZ/YZX/ZXY/ZYX`、`orient`（`w,x,y,z`）、`transform`（`matrix4d`）、后缀 pivot、`!invert!op`、`!resetXformStack!`。Mesh/Gprim 与祖先 Xform 的世界变换烘焙进顶点/法线。 | 未列入 `xformOpOrder` 的 op 按 USD 语义忽略；无 `xformOpOrder` 时兼容性按属性声明顺序应用并记录 limitation；未知 op 按单位矩阵跳过并记录 limitation；内部 reference 的 layerOffset 记录 limitation 并忽略。 |
| Mesh / Gprim / Curves / PointInstancer | **Mesh**：`points`、`faceVertexCounts/Indices`、n-gon、作者/平面法线、`leftHanded`、`doubleSided`、`extent`、全部 primvars（st/UVMap/texCoord、normals/displayColor/displayOpacity、`:indices`、constant/uniform/vertex/varying/faceVarying）。**隐式 Gprim**：Cube/Sphere/Cone/Cylinder/Capsule/Plane/Points。**曲线**：`BasisCurves`（linear；cubic 的 bezier/bspline/catmullRom/hermite，wrap nonperiodic/periodic/pinned）、`NurbsCurves`（order/knots/range/form/pointWeights 有理 de Boor 求值）、`HermiteCurves`（points/tangents）；线框输出 `GeometryType.Line` + `lines`，`curvesAsTubes` 生成三角管（UV/法线/宽度）；支持 widths、st、displayColor、材质绑定。**NURBS 曲面**：`NurbsPatch`/`NurbsSurface`（u/vVertexCount、u/vOrder、u/vKnots、u/vRange、pointWeights 张量积有理求值）→ 三角网格带 UV/法线。**TetMesh**：`tetVertexIndices`/`surfaceFaceVertexIndices`，自动提取只出现一次的四面体边界面并按文档右手系逆时针排序输出三角表面，同时写入 `tetrahedronCount`/`tetrahedralVolume`。**PointInstancer**：prototypes/protoIndices/positions/orientations/scales/indices/ids/inactiveIds；每实例独立节点+原型子树+独立 Mesh，原型变换与实例 TRS 烘焙；**实例级 primvars 覆盖**：instancer 上 `primvars:*`（可选 `:indices` 逐实例索引）覆盖原型网格的 displayColor/displayOpacity/st/normals，并写入 `mesh.instancePrimvars`，支持 `:indices` 与 instanceable。**细分曲面**：`catmullClark` 精确 OpenSubdiv uniform semi-sharp 规则（顶点/边 sharpness 随层级递减、`0<s<1` 时按 `ComputeFractionalWeightAtVertex` / edge transition mask 混合、边界与 `interpolateBoundary` none/edgeOnly/edgeAndCorner、角点/crease/smooth 规则与多于 2 条 sharp 边转 corner，每级重算 child edge sharpness）、`loop`、`bilinear`/`uniform`；UV/颜色/法线双线性插值。 | 真正未知的可渲染 Gprim 类型进入 `metadata.unsupportedPrims` + limitation。`loop` 仅全三角面；非流形/超预算保留 cage 并记 limitation。PointInstancer 缺 prototypes/索引越界记 limitation。曲线/曲面 `widths`/UV 等不匹配时对 tube 模式忽略作者顶点 primvar 改用生成 UV/法线；越界/非有限抛错。 |
| 材质 / 外观 | `Material` + `Shader`；静态 shader 图求值：`UsdPreviewSurface` 全部常见输入；`UsdUVTexture`（file/wrap/sourceColorSpace/scale/bias/fallback/st，内置纯 JS PNG/JPEG 解码与双线性采样，constant UV 直接求真实像素；`<UDIM>` 模板按资源键/zip 条目展开为 `udimTiles`，采样按 `1001 + floor(u) + 10*floor(v)` 选 tile；Math/Transform2d 下游节点使用真实采样值，缺失图或非静态 UV 时回退 fallback 并记 approximation limitation）；`UsdTransform2d`、`UsdPrimvarReader_*`（含材质 primvar/fallback）；全部数学节点 Math/Mix/Lerp/Clamp/Remap/Smoothstep/Step/Combine/Separate 等；程序化节点 `UsdChecker`（棋盘格）、`UsdNoise`/`UsdPerlinNoise`（确定性值噪声）、`UsdSolidColor`/`UsdConstantColor`；材质接口连接；`material:binding` 祖先继承/`bindMaterialAs`、`material:binding:collection:<name>` 与 `material:binding:collection:<purpose>:<name>` 双目标；**CollectionAPI**：关系模式（includes/excludes/includeRoot/mode）与表达式模式互斥、`expansionRule` explicitOnly/expandPrims/expandPrimsAndProperties、完整 SdfPathExpression 解析/求值（`+`/`&`/`-`/`~`/隐式并集，兼容 `|`/`||`/`!`/`&&`，`//` stretch、`*`/`?`/`[...]` 通配、predicate `{}` 含官方 collection predicate 库 abstract/defined/model/group/kind/specifier/isa/hasAPI/variant 与 name/path/purpose/vis/mode/match 扩展、`%path:name` 集合引用与 `%_`）、跨引用与 relocate 后的 expression 前缀重映射；purpose 继承与过滤；无绑定 `displayColor` 生成 `mesh.colors` + `displayColor_N`。 | 不含常见 PNG/JPEG 之外的图片编码时解码失败：回退 fallback 并记 limitation（可转 PNG/JPEG 或预解码）。不能枚举的外部网络目录无法发现 `<UDIM>` tile：通过 `options.resources`/USDZ/已缓存纹理发现，或显式提供 tile 资源；否则保留模板并记 limitation。任意未知 shader 节点保留 `不支持的着色器节点 …` limitation 并走默认值。 |
| 纹理解析 / 动画 | USDZ 包内纹理与 `data:` URI → `embeddedContent`；`parse` resources/resolveResource → `embeddedContent`；`load` 异步预取外部（含 `../`）纹理 → `externalContent`；UDIM 模板在资源表/zip/预取缓存中展开；USDZ 内命中路径不入预取队列。**动画**：`time`/`timeCode`/`usdTime` 同时作用于几何、primvar、材质输入、纹理 scale/bias/wrap/colorspace/file 参数；`timeSamples` 线性插值、非数值取前一样本、arrayEdit 采样（基于默认值应用编辑指令）、TsSpline 求值（bezier/hermite、pre/post 外推 none/held/linear/sloped/loop 与 knot preValue）；USDA `.spline` 与 USDC 0.12/0.13 spline blob。

## 变换与组合语义说明

- **xformOpOrder**：OpenUSD 列表顺序与实际作用顺序相反；行向量本地矩阵为 `op[last] * … * op[first]`。`["xformOp:translate","xformOp:rotateXYZ","xformOp:scale"]` 表示先缩放、再旋转、最后平移；`rotateXYZ` 的第一轴最局部。
- **引用上的同名 xformOp**：与 USD 组合强度一致——本地同名属性覆盖被引用层属性；需要叠加时放在子 Xform 上。
- **根 prim**：根层 `defaultPrim` 存在且匹配时只加载该 prim 子树；否则加载所有根 `def`；被引用层未指定 prim 路径时用其 `defaultPrim`，无则取首个根 `def`。
- **LIVRPS**：Specializes → Payload → References → Variants → Inherits → Local（从弱到强）；同一 arc 列表首个条目最强（逆序合并）。引用 prim 上的 `variants` 选择会覆盖被引用 prim 自带的同名 variant 选择，不会同时展开两侧变体。
- **subLayers 与 list-op**：根层最强，其次按 `subLayers` 列表顺序递归（强到弱）；每个子层 `(offset, scale)` 把层内时间映射为 `stageTime = offset + scale * layerTime`（递归仿射复合）。list-op 字段（references/payload/inherits/specializes/apiSchemas/variantSets/subLayers、关系 targets、connect）按 OpenUSD `SdfListOp::ApplyOperations` 语义自弱向强应用：explicit 覆盖；否则依次 delete→add→prepend→append→reorder；prepend 逆序插首、append 移/插尾、reorder 按 `SdfListOp::_ReorderKeysHelper` 规则移动（有序项与其后的连续非有序项成段前移，剩余项置前）。仓库 `listop_*` 与 usdcat flatten 对照；`listop_main.usda` 覆盖 prepend/append/delete，回归另有 reorder。`load` 会预取所有子层；缺失子层在 `parse`/`load` 中均记 limitation 并继续；循环检测输出 limitation。
- **relocates**：layer metadata `relocates = { </Old>: </New> }` 将源子树搬到目标 stage 路径（源移除、目标已有 prim 时合并）；链式 `A→B→C` 归并到最终目标，嵌套 source 按路径深度由深到浅搬移；同步重写整棵场景的关系目标（材质绑定、collection includes/excludes/membershipExpression 路径模式、variant 选择）与 shader 连接路径；引用层内 relocates 按引用前缀映射。非法目标（移入自身子树、移动 `/`、循环）记录 limitation。
- **变体**：支持 `variantSet` 在 prim 与 variant body 内嵌套；选择按 `variants` 集合映射逐项解析，支持变体 body metadata 中继续选择内层 set（`{outer=a}{inner=b}` 等链式路径），USDA 与 USDC（多段 PATHS 变体选择路径 + specType 10/11）结果一致；未找到的 variant 记 limitation；循环/超过 64 步停止并记 limitation。
- **CollectionAPI**：collection 绑定目标 `[collectionPath, materialPath]`；关系模式（includes 或 excludes 非空、`includeRoot=true` 时启用）：includes/includeRoot 按 `expansionRule` 展开（explicitOnly 精确、expandPrims 子树、expandPrimsAndProperties 含属性）、`mode="exclude"` 可反转、excludes 最后排除；表达式模式：仅使用 `membershipExpression`，否则空集。完整 SdfPathExpression 解析：优先级 `~` > 隐式并集(空白) > `+`（及兼容 `|`/`||`） > `&`（`&&`） > `-`；括号；`//` stretch、`*`/`?`/`[...]` 通配、`{predicate}`（官方 collection predicate 库 + 扩展）；`%path:name` 集合表达式引用与 `%_`。表达式模式按 OpenUSD 规则对候选路径本身求值（不自动做祖先前缀展开）；跨引用/relocate 的 layer-local 前缀（pattern 与 `%` ref path）自动重映射到 stage 路径。
- **材质与纹理**：`model.materials` 保留材质 prim 名；重名追加 `_2` 等后缀。绑定解析沿网格到根祖先链：同 prim 上 collection 绑定强于直接绑定；collection 关系按声明顺序前者更强；后代普通绑定覆盖祖先；`bindMaterialAs="strongerThanDescendants"` 压过后代。shader 图按连接递归求值（最多 16 层，循环检测），UsdUVTexture 输出保留为 TextureMap（含 `scale`/`bias`/`fallback`/`wrap`/`colorspace`/`uvTransform`/`udimTiles`）；内置 PNG（@jyostudio/io ZLibStream inflate + filter/色彩类型解码，含 Adam7 交错与 1/2/4/8/16-bit/palette/tRNS）与 JPEG（vendored jpeg-js，MIT）解码，constant UV 链直接采样真实像素（sRGB→linear 映射、repeat/clamp/mirror/black、scale/bias）；UDIM 模板从 resources/zip/缓存展开并按实例 st 选 tile。Downstream Math/Mix/Lerp/Transform2d 使用真实采样值；缺失图或 UV 非常量时按 fallback/scale/bias 常量近似并记录 limitation。程序化节点 UsdChecker/UsdNoise/UsdSolidColor 内置求值；其他未知节点记录 limitation 走默认值。无绑定且有 displayColor/displayOpacity 时保留 `mesh.colors` 并按面生成 `displayColor_N` 材质。
- **细分**：`catmullClark` 按 OpenSubdiv `Sdc::Scheme<CATMARK>` 与 `Crease` 的 uniform semi-sharp 规则逐级求值：face/edge/vertex 点；边 sharpness 随 level 递减 1（infinite 保持、<=1→0）；0<s<1 的父边用 `s*smoothEdge+(1-s)*midpoint`，s≥1 用 midpoint；顶点规则按 parent/child rule（corner/crease/smooth）与 `ComputeFractionalWeightAtVertex`（transition 项=半锐顶点与 parentSharp<=1 的边）混合 child/parent masks；cornerIndices/Sharpness 与 creaseIndices/Sharpness 作用于顶点/边；边界默认 edgeOnly，支持 `interpolateBoundary="none"/"edgeOnly"/"edgeAndCorner"`。回归验证 level1 0.5 边 crease == avg(0,1)、level2 1.5 == avg(1,2) 且与 2 不同（衰减）、0.5 corner == avg(0,1)。`loop` 仅全三角网格；`bilinear`/`uniform` 线性四分。UV/颜色/法线按面角双线性插值；超预算回退 cage 并记 limitation。
- **Gprim / Curves / 曲面 / TetMesh**：隐式 Gprim 输出三角网格（Points 点云）；Cube 共享 8 顶点+逐面角法线/UV，Sphere/Cone/Cylinder/Capsule/Plane 生成逐面 UV/外法线；`visibility="invisible"` 跳过子树，`purpose` 沿祖先继承（显式覆盖）、写入 `node.purpose` 并可用 `options.purposes` 过滤（被过滤的容器仍遍历子节点以保留显式改 purpose 的后代；`default` 始终保留）。曲线生成真实 `GeometryType.Line` 网格（`lines` 折线，BasisCurves linear/bezier/bspline/catmullRom/hermite，NurbsCurves 有理 de Boor，HermiteCurves points+tangents；支持 wrap/widths/st/displayColor）或 `curvesAsTubes=true` 三角管；NurbsPatch/NurbsSurface 生成带 UV/法线的网格；TetMesh 提取四面体边界表面并记录 `tetrahedronCount`/`tetrahedralVolume`；均支持 primvars/normals/UV/材质绑定与 world transform。
- **PointInstancer**：实例节点 id `${instancerPath}[${id}]`，其下按原型子树生成 `${instanceId}/${prototypeRelativePath}` 节点与独立 Mesh；原型 prim 路径加入跳过集合，不重复输出。实例矩阵 `p' = p * scale * orient * translate` 再乘 instancer 世界矩阵后烘焙顶点；原型局部 Xform 与嵌套 PointInstancer 递归。实例级 primvar：instancer 上 `primvars:*`（或 `primvars:*:indices` 按 instanceIndex 索引）覆盖原型网格的 displayColor/displayOpacity/st/normals 并将选择值写入 `mesh.instancePrimvars`，proto 自身 `primvars:*:indices` 仍按原语义处理；`inactiveIds`/`indices` 与原型变换正确。

## 安全与限制

- 递归深度、prim 数、面/面角数、数组/字符串与解压 buffer 均有限制；越界索引、非有限浮点、截断/损坏 Crate、非法 token、未闭合括号/注释均抛出带行号/偏移/prim 路径的 `Error`。
- LZ4 解压区分“期望输出大小”与“允许上限”，压缩数组按元素数量推导上限并受 64 MiB 总预算约束；不按压缩长度比例误拒高压缩比数组，同时保留越界、截断、输出超上限与总大小不符的明确错误。
- 不支持的值类型、压缩编码或 Crate 版本抛出显式 `USDLoader: 不支持…` 错误；不会以空模型或静默 NaN 冒充成功。
- 真正剩余的外部条件/未定义项：① Crate >0.16（未来格式）与 spline binary v3（未来 OpenUSD 引入的 loopBoundaryTime/GfTimeCode 原生 spline，当前 Apple USD 0.25.11 无法生成样本）——feature-detect 后显式报错；② 非 PNG/JPEG 图片编码（解码失败回退 fallback 并记 limitation，转码即可）；③ 无目录枚举能力的外部网络 `<UDIM>` tile（通过 `options.resources`/USDZ/缓存发现，否则记 limitation）；④ 任意未知第三方 shader 节点/未知未来 Gprim 类型（记录 limitation/unsupportedPrims，导出默认值或节点）；⑤ 非流形/超预算细分、`loop` 含非三角面（保留 cage 并记 limitation）。其余 README 历史限制（USDA spline/array-edit/list-op、完整 SdfPathExpression、Crate 0.4–0.7/0.12+、Curves/Nurbs/TetMesh、程序化 shader、PNG/JPEG 采样、UDIM、动画、实例 primvar、精确分数 crease）均已实现并由回归覆盖。
- `parse`/`load` 的取消语义：预中止、await 后中止、外部 layer/subLayer 预取中止、纹理解析/预取中止、`resolveTexture` 的空结果分支都会检查 `signal.aborted` 并抛出 `signal.reason`/`AbortError`；预取 catch 不吞 `AbortError`。

## 夹具与验证

`test-assets/formats/usd/`：

- `scene.usda` / `scene.usdc` / `scene.usdz` / `scene_usdc.usdz`：嵌套 Xform、translate/rotateXYZ/scale 顺序、`matrix4d`、`leftHanded`、时间采样、Mesh 属性、材质/纹理连接。
- `compressed.usda/.usdc`、`synthetic-compressed.usdc`、`bench_30.usda/.usdc`、`ref_part.*`、`ref_scene.*`、`variant.*`、`strength.usda`、`interp.*`、`halfbug2.*`、`quath.*`、`bind_parent.usda`、`collection4.usda`、`meta_roundtrip.usda`、`meta2.*`、`unsupported_geom.usda`：既有回归夹具。
- `gprims.usda` / `gprims.usdc`：Cube/Sphere/Cone/Cylinder/Capsule/Plane/Points、axis/radius/height/size、位移、purpose/visibility、材质绑定。
- `pointinstancer.usda` / `pointinstancer.usdc`：双原型、protoIndices/positions/quath orientations/scales/indices。
- `sublayers_main.usda` / `sublayers_main.usdc` + `sublayers_overlay.usda` + `sublayers_base.usda`：强弱层覆盖、offset/scale 时间采样；`sublayers_flat.usda` 为 `usdcat --flatten` 对照。
- `variants_chain.usda` / `variants_chain.usdc`：嵌套 variantSet、变体 metadata 续选与 prim 级多 set 选择。
- `collections_advanced.usda` / `collections_advanced.usdc`：membershipExpression 布尔排除、材质 collection 绑定。
- `relocates.usda` / `relocates.usdc`（Crate **0.11.0**）：relocates 路径搬移与材质绑定重映射。
- `shader_graph.usda` / `shader_graph.usdc`：UsdUVTexture + UsdTransform2d + UsdPrimvarReader + UsdPreviewSurface 连接；数学节点在回归内联夹具中覆盖。
- `subdivision.usda` / `subdivision.usdc`：闭合/边界 Catmull-Clark、bilinear、Loop、crease cube、UV/颜色插值。
- `geometry_curves.usda` / `geometry_curves.usdc`：BasisCurves(linear/bezier/catmullRom)、NurbsCurves、HermiteCurves、NurbsPatch、TetMesh。
- `shader_udim.usda` / `shader_udim.usdc` + `textures/checker.1001.png` / `checker.1011.png`：`<UDIM>` 展开、动画 scale、sRGB/wrap/fallback；`textures/quad_rgba.png` / `photo.jpg` 用于真实 PNG/JPEG 采样回归。
- `spline_anim.usda` / `spline_anim.usdc`（Crate 0.12）、`array_edit.usda` / `array_edit.usdc`（Crate 0.14）+ `array_edit_base.usda`：spline/array-edit 解析、插值与编辑应用。
- `pointinstancer_primvars.usda` / `.usdc`：实例级 displayColor + `:indices` 覆盖、自定义实例 primvar。
- `collections_expression.usda` / `.usdc`：差集/并集/补集、通配、predicate、`%` 集合引用；`collections_advanced` 更新为符合 OpenUSD 表达式模式的 `//` stretch 语义。
- `listop_main.usda` + `listop_base.usda` + `listop_a/b/c.usda`：跨 subLayer references/payload prepend/append/delete 与 usdcat flatten 对照。
- `crate_legacy.usda` / `crate_legacy.usdc` + `crate_legacy_04..07.usdc`：按 OpenUSD crateFile.cpp 版本布局生成（0.4 rank/0.5 去 rank+整数压缩/0.6 浮点压缩/0.7 计数宽度），均通过 usdchecker；`crate_timecode_09.usdc`（0.9 timecode）与 `crate_path_expr_10.usdc`（0.10 pathExpression）。
- `textures/albedo.png` 用于包内/相对/`../` 包外纹理回归。

夹具来源与生成命令记录在 [SOURCES.md](SOURCES.md)。所有新 `.usda`/`.usdc`/flatten 夹具均经 `/usr/bin/usdchecker` 校验通过；`.usdc` 由 `/usr/bin/usdcat -o out.usdc in.usda` 生成（relocates 自动写出 0.11.0）。

验证命令（不运行会与并行工作冲突的 `npm run build:js` / `npm test`）：

```bash
npx tsc --noEmit
npx esbuild /tmp/private-entry.ts --bundle --platform=node --format=esm --outfile=/tmp/private.mjs
node test/usd-regression.mjs   # 在集成后的 dist 上运行
```

`test/usd-regression.mjs` 覆盖：既有全部项（场景/材质/时间采样、USDA 语法边界、压缩 Crate、USDZ、引用/实例/变体/CollectionAPI/relocates/shader/subdivision/纹理）与第 9 节全功能回归：Curves/NURBS/TetMesh（USDA/USDC 等价+tube）、真实 PNG/JPEG 采样+UDIM+程序化节点+材质/纹理动画、spline/array-edit（含 Crate 0.12/0.14 与 timeSamples 编辑）、实例 primvar、完整路径表达式集合、跨层 list-op/reorder、Crate 0.4–0.14 与 typed values、缺失层非致命、relocates 链/嵌套/表达式重写、purpose 继承过滤、OpenSubdiv 精确分数 crease 层级混合/衰减验证。

更详细的原始规范核对来源：
- [OpenUSD Xformable](https://openusd.org/release/user_guides/schemas/usdGeom/Xformable.html)
- [UsdGeomXformable API](https://openusd.org/release/api/class_usd_geom_xformable.html)
- [UsdPreviewSurface Specification](https://openusd.org/release/spec_usdpreviewsurface.html)
- [OpenUSD Crate source](https://github.com/PixarAnimationStudios/OpenUSD/blob/dev/pxr/usd/sdf/crateFile.cpp)

## 第三方代码

- `src/utils/jpeg.ts`：glTF / 3MF / USD 共用的 jpeg-js 0.4.4 decoder（BSD-3-Clause，© 2014 Eugene Ware；解码核心源自 notmasteryet，Apache-2.0），默认使用 Uint8Array；许可文本见本目录 `vendor/JPEG_LICENSE.txt` 与 `vendor/JPEG_NOTMASTERYET_LICENSE.txt`。
- PNG 容器/滤波器/调色板/Adam7 解码器与双线性采样位于 `image.ts`，为本项目实现。
