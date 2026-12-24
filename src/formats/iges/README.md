# IGESLoader（IGES 5.3 / 6.0 Fixed / Compressed ASCII / Binary）

`IGESLoader` 读取 IGES 5.3 / 6.0 的 Fixed ASCII（80 列）、Compressed ASCII（列 73 为 `C`）与
Deprecated Binary（IGES 5.3 Appendix H）表示，输出统一的 `Model`（`model.format === "iges"`）。
坐标保持源文件数值，不做隐式单位换算或轴交换；单位/版本/上轴等信息只写入 `model.metadata`。

```ts
import { IGESLoader, type IGESLoadOptions } from "@jyostudio/model-loader";

const model = new IGESLoader().parse(igesText);      // 同步：文本或 ArrayBuffer/Uint8Array
const loaded = await new IGESLoader().load(url, {    // 异步：fetch / resourceLoader / resolveResource / resources
  fetch: customFetch,
  signal: controller.signal,
  name: "part",
  // 可选 IGES 扩展选项（见下表）
  repairBrepTopology: true,
  unboundedExtent: 1000,
  pcurveParameterization: "auto",
  pcurveAngleUnits: "auto",
  csgResolution: { sphere: [72, 36] }
} satisfies IGESLoadOptions);
```

## 选项（`IGESLoadOptions`，在共享 `ModelLoadOptions` 之上扩展）

| 选项 | 取值 / 默认 | 说明 |
|---|---|---|
| `unboundedExtent` / `displaySize` | 正数 / 未设置 | 无界直线（110 Form 1/2）与 144 N1=0 无界曲面的有限显示长度；显式设置时不记 limitation |
| `domain` | `{ u?: [min,max]; v?: [min,max] }` | 无界曲面的显式参数域（优先于 `unboundedExtent`），平面取 u/v 坐标，圆柱/圆锥取 u 角度、v 轴向长度 |
| `repairBrepTopology` | `boolean` / `true` | 186 B-Rep 默认做壳级拓扑修复（焊接/去重/绕序/非流形拆分）；`false` 保留逐面原始输出 |
| `brepWeldTolerance` | 正数 / 自动（包围盒对角线 × 1e-7） | B-Rep 顶点焊接容差 |
| `pcurveParameterization` | `"auto" \| "normalized" \| "native"` / `"auto"` | 程序化/解析曲面 pcurve 参数域约定；`auto` 在 pcurve 落在 `[0,1]` 且原生域不同时映射到原生域 |
| `pcurveAngleUnits` | `"auto" \| "radians" \| "degrees"` / `"auto"` | 角度参数轴上的 pcurve 单位；`auto` 对 maxAbs∈(2π+0.06, 360] 判为角度制 |
| `pcurveIsoparametricSwap` | `boolean` / `false` | ISOP=1 等参 pcurve 交换 (u,v)，兼容反向写出器 |
| `csgResolution` | 数字倍率或 `{ scale?, cylinder?, cone?, sphere?: [u,v], torus?: [u,v], ellipsoid?: [u,v], revolve? }` | CSG 原始体细分（默认高精度：圆柱/圆锥 96、球 72×36、环面 96×48、椭球 72×36、旋转体 192） |
| `csgAdaptive` | `boolean` / `true` | `false` 且未指定 `csgResolution` 时回退旧默认精度（64 / 48×24 / 64×32 / 48×24 / 128） |
| `binary` | `IGESBinaryOptions` | Binary IGES 非规范 writer 兼容：`endian`、`pointerWidth`、`recordCountWidth`、`padding`、`repeatEncoding`、`realEncoding`；未指定时自动探测 |

## 1. 物理表示与字段解析

- **Fixed ASCII**：支持 CRLF / LF / CR；无换行符的连续 80 列卡片；短行右侧补空格；超过 80 列的行按 80 列切分。
- **Compressed ASCII**：首行 80 字节标志记录列 73 为 `C`；Start/Global/Terminate 仍为固定 ASCII；
  Directory/Parameter Data 合并为 Data 记录：`D<奇数序号>` 开头、`@<字段号>_<值>` 规格化 DE 字段（字段 2/10/11/20
  由固定形式推导）、`;` 结束，随后是 ≤64 字节的 P 数据行；规格化字段跨记录持续生效。解码器按固定规则重建
  DE 两行卡、P 行（带 66-72 列 DE 反向指针）、自动行数与 Terminate 计数，再交给统一解析。
- **Deprecated Binary（Appendix H）**：80 字节标志节（`B` + 75 + 六种位宽 `Is/Id/NXs/NFs/NXd/NFd` +
  `B/S/G/D/P/T` 节位移 + 列 73 `B` + 列 80 `1`）；各节为 `标识 + 负载字节数 + 负载 + 补位`。
  控制字节 = `P/A(1) + REPEAT(4, 数量-1) + FORMAT(3)`；支持 format 0 默认值、1/2 单/双长度整数（符号位 + 数值位 +
  字节补位）、3/4 单/双精度实数（符号 + 偏置指数 + 规格化尾数，亦可按 IEEE-754 解释）、5 相对字节指针、6 字符串
  （`Is` 位长度，负长度续接）。DE 记录 32 位实体字节数 + 16 个受控字段；PD 记录 24 位实体字节数 +
  受控实体类型/DE 指针 + 参数值。解码器重建 Fixed ASCII 后再做统一实体解析与校验。
  - **非规范 writer 兼容**：自动按优先级尝试大/小端字节序、节/记录对齐填充（none/2/4/8）、指针宽度（4/2/3 字节）、
    DE/PD 记录计数宽度（4/3 字节组合）、REPEAT 编码（minus-one/count）与实数编码（IGES/IEEE-754），最多 384 种组合，
    首个成功即返回；显式 `options.binary` 可锁定组合。全部失败时抛出含已尝试组合摘要与最后错误的 `IGES` 错误。
    标志节容忍小端 75 计数与第 80 列空白/NUL；DE/PD 节内自动跳过对齐补位并忽略尾部全空填充；保持文件大小与数量上限。
- **分节**：`S → G → D → P → T`。允许无实体的空 D/P；拒绝缺 S/G/T、节顺序错位、空行、非法节标记、
  重复/错位序号与 Terminate 计数不一致。
- **Global 节（26 字段，兼容 4.0 的 24 字段 / 5.0 的 25 字段）**：自动识别字段 1/2 声明的自定义参数/记录分隔符；
  Hollerith 字符串可跨卡片并包含逗号、分号、空格；实数支持 `E/e/D/d` 指数与省略整数/小数部分的写法。
  - 字段 13：`modelSpaceScale`（仅记录）。
  - 字段 14/15：单位标志/名称 → `metadata.unitFlag`、`unitName`、`unit`、`unitScaleToMm`：
    `1=inch(25.4)`, `2=millimeter(1)`, `3=custom`（尝试按字段 15 名称匹配，否则 `unitScaleToMm=null` 并告警）,
    `4=foot(304.8)`, `5=mile(1609344)`, `6=meter(1000)`, `7=kilometer(1e6)`, `8=mil(0.0254)`,
    `9=micrometer(0.001)`, `10=centimeter(10)`, `11=microinch(0.0000254)`。
  - 字段 23：版本标志 → `versionFlag` / `version`（`1→1.0 … 11→5.3`）；越界值按规范截断并保留 `declaredVersionFlag`。
- **Directory Entry（每个实体两行 80 列，每行前 72 列为 9 个 8 列字段）**：类型/参数起始 P 行号/Structure/Line Font/
  Level/View/变换 DE 指针/Label Display/状态号 + 重复类型/线权/颜色/参数行数/Form/保留/标签/下标。
- **Parameter Data**：仅取每行 1-64 列，按列 66-72 反向指针归组；校验首行 P 序号、参数行数、记录结束符；
  按 Global 分隔符词法分析 Hollerith 字符串、空字段、整数、实数（拒绝非有限值）与任意非法 token。
- **尾部指针组**：`NA, DE(1..NA)`（关联性）/ `NP, DE(1..NP)`（属性）→ `entity.assocPointers` /
  `entity.propertyPointers`；用于 406 名称/参考标识与 402 反向关联。

## 2. 几何支持矩阵

| 类别 | 实体 | 状态 | 输出与说明 |
|---|---|---|---|
| 变换 | **124** Form 0/1/10-12 | ✅ 支持 | `E' = R·E + T`（列向量左乘 R）。项目行向量 `p' = p·M`：取 R 转置并把 T 放到 12..14。沿 DE 变换指针解析链（循环抛错，最多 32 层）。Forms 10-12（节点坐标系）按普通仿射矩阵处理并记录 limitation。 |
| 点/折线 | **106** Form 1/2/3 | ✅ 支持 | 点集 → `mesh.points`（IP=1/2/3）。 |
| 折线/轮廓 | **106** Form 11/12/13 | ✅ 支持（折线） | IP=1/2/3 → `mesh.lines`（不自动生成面；闭合路径仅记录 limitation）。 |
| 闭合轮廓 | **106** Form 63 | ✅ 支持 | IP=1 简单闭合平面曲线：闭合边界 `lines` + earcut 三角化 `faces`（缺口自动闭合并告警；自相交/退化/顶点>512 保留边界线并记录 limitation）。 |
| 直线 | **110** Form 0/1/2 | ✅ 支持 | 输出 2 点 `lines` + `curves`（`Line`）。Form 1/2 无界直线沿 P1→P2 方向按 `options.unboundedExtent ?? displaySize ?? 自动显示尺度` 延伸；显式设置时不记 limitation，自动启发式仍记录于 `displayConventions`。零长度跳过并记录 limitation。 |
| 圆弧 | **100** Form 0 | ✅ 支持 | 逆时针起点到终点；起点=终点为整圆；每段约 5°（8..256 段，整圆 72 段）。输出 `lines` + `curves`（`CircularArc`）；向 118/120/122 提供精确解析求值器/导数。 |
| 圆锥曲线 | **104** Form 0-3 | ✅ 支持 | 椭圆/抛物线/双曲线（Form 仅信息；系数决定类型）。支持规范标准位置及一般二次曲线（主轴本征分解）。精确参数化求值器（点与导数）供程序化曲面使用；独立输出 `lines` + `curves`（`ConicArc`）。可作 102/141/142/144/186/508 的成员。 |
| 参数样条曲线 | **112** Form 0 | ✅ 支持 | 分段三次多项式（`X/Y/Z = A + B w + C w² + D w³`，`w = u - T(i)`，NDIM=2/3，CTYPE 1..6 仅记录，H 连续性声明仅记录）。提供精确求值与解析导数，供 118/120/122 使用。 |
| NURBS 曲线 | **126** Form 0-5 | ✅ 支持 | 自带 de Boor/基函数求值（有理权重、重复结点、任意非降结点、V0..V1 活动区间）；解析一阶导数；采样步数 `clamp(max(16,4*控制点数,8*跨度数),16,256)`；`lines` + `curves`（`NurbsCurve`）。作 pcurve 时取 (X,Y)=(u,v)。 |
| 参数样条曲面 | **114** Form 0 | ✅ 支持 | 张量积双三次多项式；提供解析偏导；3D 边界反求用解析导数 + 多起点 Levenberg–Marquardt；独立网格与 143/144/186 裁剪。 |
| NURBS 曲面 | **128** Form 0-9 | ✅ 支持 | 双变量有理求值（u 下标最快）；解析一阶偏导；独立规则网格；3D 边界反求用多起点/解析导数 LM，按残差与提示连续性选解。 |
| 直纹面 | **118** Form 0/1 | ✅ 支持 | 导轨按**精确曲线求值**（100/104/110/112/126/106/102）：Form 0 等相对弧长（高斯求积弧长表 + Newton 精确重参数化），Form 1 等相对参数值（`u∈[0,1]` 线性映射原生参数域）；`DIRFLG=1` 反转第二导轨；解析偏导与解析式反求（一维多解选择 + hint 连续性）。 |
| 旋转面 | **120** Form 0 | ✅ 支持 | 轴（110）×母线精确求值；`SA/TA` 弧度；自然域 `u∈[母线原生参数域]`、`v∈[SA,TA]`；解析偏导；解析式反求（轴向/径向一维求解 + 方位角求解，支持周期分支与 hint）。 |
| 柱面/拉伸面 | **122** Form 0 | ✅ 支持 | 准线精确求值 + 终止点 `(LX,LY,LZ)` 母线向量；自然域 `u∈[准线原生参数域]`、`v∈[0,1]`；解析偏导；解析式反求（消除到母线直线的距离 + 一维极小化 + hint）。 |
| 偏移面 | **140** Form 0 | ✅ 支持 | 底层曲面（128/114/190/108/192/194/196/198/118/120/122/140，递归深度≤16）按**精确法向**偏移 `D`：底层提供解析偏导（NURBS/解析/样条/程序化），无解析式时回退中心差分；指示向量在参考点决定符号；解析近似偏导 + 多起点 LM 反求（有界域）。 |
| 修剪曲面 | **142 / 143 / 144** | ✅ 支持 | 144/143 共用统一 `SurfaceDescriptor` 流水线，底层支持 **128 / 114 / 190 / 108 / 192 / 194 / 196 / 198 / 118 / 120 / 122 / 140**。<br>• 参数域环优先使用完整 pcurve 集合（141 的 K 个 PSCPT / 142 的 BPTR / 508 的 (ISOP,PCRV) 有序集合）；否则 3D 边界经曲面反求（解析曲面的解析反求；118/120/122 解析式一维反求；114/128/140 解析导数 + 多起点阻尼 Gauss-Newton/LM，多解按 hint 连续性选择）。<br>• 参数域 earcut 前去除共线冗余边界点，避免密集采样直边产生的针状耳三角形；对残余细长三角形按 3D 最长边预分裂（≤4 层）；随后按弦高（`3e-4×曲面尺度`）与法线夹角（0.22 rad）共形自适应 1→4 细分（最多 6 层/120k 三角/曲面），三角形顶点映射回曲面求值。<br>• **190/108 平面**：参数域直接 3D 平面多边形 earcut。<br>• **144 N1=0**：有界自然域以完整参数矩形为外环减孔洞；无界自然域（190/108 平面、192 圆柱、194 圆锥）默认按孔洞包围盒扩展或自动显示尺度取有限显示域并记 limitation，设置 `domain` / `unboundedExtent` / `displaySize` 时按显式显示域生成且不记 limitation。<br>• pcurve 约定：126/100/104/110/106/102/112 参数曲线解释为 (u,v)；190 平面 pcurve 为沿平面 X/Y 轴距离；程序化曲面 pcurve 支持原生参数域、`[0,1]` 归一化自动映射（`pcurveParameterization`）与角度制（`pcurveAngleUnits`）；508 等参标志可用 `pcurveIsoparametricSwap` 交换。 |
| 解析曲面 | **190 平面、192 圆柱、194 圆锥、196 球、198 环面** | ✅ 支持 | 均可作为 143/144/186 底层曲面裁剪（Form 0/1）；精确解析偏导；196/198 独立出现采样完整网格（196: 24×12；198: 24×16）；独立无界 190/192/194 记录自动显示约定（可用选项显式指定）。 |
| 108 平面 | **108** Form -1/0/1 | ✅ 支持 | 作为 143/144/186 底层平面（解析偏导）；独立 Form 1 + PTR 闭合边界曲线生成平面面片；402 Form 9 legacy 有界平面（父 108 Form 1 + 子 108 孔洞）也支持。 |
| 拓扑实体 | **141 / 502 / 504 / 508 / 510 / 514** | ✅ 内部支持 | 作为 143/186 拓扑组成解析；141 边界曲线可为可采样曲线；508 边曲线支持 pcurve 集合（K 个 ISOP/PCRV），闭合状态贯穿采样/规范化/求值。 |
| 实体 B-Rep | **186** Form 0 | ✅ 支持 | 514/510/508/504/502 全拓扑解析；默认**壳级拓扑修复**（`repairBrepTopology`，默认开启）：收集壳内全部三角面 → 空间哈希容差焊接共享顶点 → 去零面积/重复/反向重复面 → 基于流形边 BFS 统一绕序（外表面壳体积朝外、孔洞壳朝内）→ 按仅经两面共享边连接的流形连通分量拆分非流形共享顶点（修复多壳沿边接触）→ 以共享顶点/面法线输出。修复统计写入 `metadata.brepRepair`；`repairBrepTopology:false` 保留原逐面输出。不可约非流形（同一连通片内 >2 面共享一条边）与开放壳保留 limitation。平面面精确投影 earcut；参数曲面统一走参数域裁剪+细化。 |
| 布尔/实体装配 | **180 / 182 / 184** | ✅ 支持 | `180` Boolean Tree Form 0/1：后缀表达式（`1=并,2=交,3=差`），在三角网格上执行 BSP CSG；操作数可为 CSG 原始体、嵌套 180、182/184、186（186 先经 B-Rep 修复/三角化）。`182` 按 SEL 点选择连通分量；`184` 按成员变换放置并合并。`metadata.csg` 记录 primitives/booleanTrees/selectedComponents/assemblies/operands186。 |
| CSG 原始体 | **150 / 152 / 154 / 156 / 158 / 160 / 162 / 164 / 168** | ✅ 支持 | IGES 5.3 编号：150 Block、152 Wedge、154 Cylinder、156 Cone Frustum、158 Sphere、160 Torus、162 Solid of Revolution（Form 0/1）、164 Linear Extrusion、168 Ellipsoid。细分精度由 `csgResolution`/`csgAdaptive` 控制（默认高分辨率，见选项表）；163/其余原始体按规范参数；输出带单位法线、闭合体积朝外。 |
| BSP CSG 实现 | 180 运算内核 | ✅ 支持 | 迭代式 BSP 构建（深度保护 2048）；每节点从至多 16 个候选面中选择分裂最少且左右均衡的分割面；使用局部 epsilon（无共享全局状态）；输出前焊接/去重/去退化，并将落在三角形边上的其它顶点插入边（T 型接缝消除），显著提升高分辨率复杂布尔速度与闭合性。 |
| 402 全部已定义 Forms | **402** Form 1..16、18..21 | ✅ 支持 | 逐条按 IGES 5.3 §4.82-4.96 与 Appendix F 解析为结构化记录（`metadata.associativity.records`，最多 512 条，计数不截断；`groupCount` 同步累加，`skippedFormCounts` 不再包含这些 forms）：<br>• 1/7/14/15 分组（`ordered`/`backPointers`/`members`）；2/12 外部引用索引（`entries[{name,entity}]`，2 为 Appendix F legacy）；<br>• 3 Views Visible（`views`、`entities`）；4 Views Visible, Color, Line Weight（`blocks[{view,lineFont,lineFontDefinition,color,lineWeight}]`、`entities`）；5 标签放置（`labels[{view,text[3],leader,level,entity}]`）；6 View List（legacy，`view`/`entities`）；<br>• 8 Signal String（legacy，`signalNames`/`connections`/`schematic`/`physical`）；9 Single Parent（`parent`/`children`，108 Form 1 父+孔洞生成有界平面面片）；10 Text Node（legacy，`points`、`textDescriptions[{boxWidth,boxHeight,fontCode,slantAngle,rotationAngle,mirrorFlag,verticalFlag}]`）；11 Connect Node（legacy，`points`/`data`）；<br>• 13 Dimensioned Geometry（legacy，`dimension`/`geometry`）；14/15 同分组；16 Planar（`transform`/`members`，生成平面面片）；18 Flow（`typeFlag`/`functionFlag`/`flows`/`connections`/`joins`/`names`/`displays`/`continuations`）；19 Segmented Views Visible（`blocks[{view,parameter,displayFlag,color,lineFont,lineWeight}]`）；20 Piping Flow（`typeFlag`/`flows`/`connections`/`joins`/`names`/`displays`/`continuations`，`functionFlag:null`）；21 Dimensioned Geometry（`dimension`/`orientationFlag`/`angleValue`/`geometry[{geometry,locationFlag,point[3]}]`）。<br>• 402 Form 0/17 在 IGES 5.3 中未定义（不计入解析范围，保持 `skippedFormCounts` 计数）。 |
| 属性/颜色/名称 | **314 / 406** | ✅ 支持 | 314：RGB 百分比（0..100 截断 0..1）与可选名称 → `model.materials[name]`；DE 颜色负指针；标准色 1-8 映射为 `IGES_BLACK..WHITE`。406 Form 15（名称）经属性指针生效为网格名；406 Form 7 作为名称回退；406 Form 1 仅计数不解析。 |
| 子图 | **308 / 408** | ✅ 支持 | 308 定义成员不独立显示；408 实例将成员几何烘焙进一个网格（SCALE+平移→实例 DE 变换（含 124 链）→父放置）；嵌套最大深度 32、循环检测；未引用 308 记录 limitation。 |
| 独立点 | **116** | ✅ 支持 | 输出 `points`；被解析曲面/134 引用时被消费。 |
| 未知/其它 | 130/134 等未实现类型 | ⚠️ 跳过 | 未知类型安全跳过并按类型计数到 `metadata.unsupportedEntityTypes` / `unsupportedEntityCounts`；已知类型但未定义/不支持的 Form 计入 `skippedFormCounts`。 |

### 输出拓扑与绕序约定

- 根实体各生成一个 `Mesh`（408 每个实例一个网格）；没有几何的根不产生空网格。
- `mesh.vertices` 为 Float32Array(xyzw, w=1)；`faces[].vertexIndices` 为 Uint32Array；`lines`/`points` 为顶点索引数组。
- 网格曲面附带 `textureCoordinates`（源参数区间归一化 0..1）、`normals`；CSG 与修复后的 B-Rep 输出面法线。
- 186 B-Rep 修复后同一壳内共享边使用共享顶点索引；面以独立角度法线（每面法线索引）输出。
- 所有静态变换（124 链、408 实例、308 嵌套、184 成员）烘焙进顶点；法线随绕序翻转同步取反。
- 单位/`modelSpaceScale` 仅写入 metadata，不改变坐标数值（`metadata.coordinatesUnscaled = true`）。

## 3. metadata 字段（新增部分）

```ts
{
  // ... 既有字段（见源代码 IGESMetadata）：version/unit/counts/entityCounts/unsupported*/skippedForm*/colors/brep/...
  associativity: {
    groupCount, faceCount,
    recordCount,              // 结构化 402 记录总数（不受截断影响）
    recordsTruncated,         // 超过 512 条时为 true
    records: [{               // 结构化 402 解析结果
      de, form, kind,
      // 按 form：members / entries / views / entities / blocks / labels / signalNames / ...
    }]
  },
  brep: { solids, shells, faces, triangulatedFaces, wireframeFaces }, // 原有字段保持不变
  brepRepair: {
    shellsRepaired, inputVertices, outputVertices, mergedVertices,
    inputTriangles, outputTriangles,
    removedDegenerateTriangles, removedDuplicateTriangles,
    orientationFlips, boundaryEdges, manifoldEdges,
    nonManifoldEdgesBeforeSplit, nonManifoldEdges,
    components, splitComponents
  },
  displayConventions: {
    unboundedCurves, unboundedSurfaces, explicit, automatic, extent
  },
  igesOptions: {
    repairBrepTopology, pcurveParameterization, pcurveAngleUnits, csgAdaptive
  },
  surfaceSamples, curveSamples, warnings, warningCount, limitations, limitationCount
}
```

- `warnings` / `limitations` 最多各保留 64 条，计数不截断；`associativity.records` 最多 512 条，计数不截断。

## 4. 安全与性能上限（`IGES_LIMITS` 与 loader 常量）

| 限制 | 值 |
|---|---|
| 物理卡片数 / 实体数 / 单实体参数负载 / Hollerith | 1,000,000 / 200,000 / 2,000,000 字符 / 1,000,000 字符 |
| 单实体尾部指针数 / 124 链 / 曲线递归 / 308 嵌套 / CSG 引用嵌套 | 100,000 / 32 / 16 / 32 / 64 |
| 100 圆弧 / 104 圆锥曲线 / 112 样条采样 | 8..256 / 8..256 / N≤20,000，采样 16..256 |
| 114 样条曲面 | M,N≤500 且 (M+1)(N+1)≤20,000；采样 16..64 |
| 126 采样 / 128 采样（每方向） | 16..256 / 8..64 |
| 参数域 earcut | 外环≤8192 点、孔洞≤256、孔洞总点≤32768（先去共线冗余点） |
| 参数域自适应细化 | 细长三角形最长边预分裂≤4 层；共形细分最多 6 层 / 每曲面≤120,000 三角（弦高 3e-4×尺度，法线夹角 0.22 rad） |
| 平面 earcut（`triangulatePlanarPolygons`） | 外环≤512、孔洞≤32、孔洞总点≤1024 |
| CSG 原始体默认细分 | 圆柱/圆锥 96；球 72×36；环面 96×48；椭球 72×36；旋转体 192（`csgResolution` 可调，上限 256/方向） |
| CSG BSP | 平面递归深度保护 2048；分裂面候选≤16；T 型接缝消除仅在顶点数≤12,000 时启用 |
| Binary 自动兼容尝试 | ≤384 种组合（首个成功即停） |
| 总输出顶点 / 面 | 1,500,000 / 2,000,000 |
| metadata 样本 | DE 32、unsupported 类型 128、skipped form 键 128、402 记录 512、曲面/曲线样本各 64、warnings/limitations 各 64 |

任何超限或损坏输入都会抛出带 `IGES` 前缀与 DE/实体 id 上下文的 `Error`，不会静默产生 NaN 顶点或无限循环。

## 5. 真正剩余的限制（仅外部规范不可判定 / 非解码职责项）

1. **IGES 5.3 未定义的 402 Form 0/17**：规范只定义 1..16、18..21，因此这两个 form 无法解析语义，保持计入 `skippedFormCounts`。
2. **Binary IGES 是已废弃的 Appendix H 表示**：已覆盖常见非规范 writer 的字节序/指针宽度/对齐填充/记录计数宽度/重复编码/实数编码差异并提供显式选项与自动探测；不在 IGES 5.3 位布局内的任意二进制流无法解码，会抛出带尝试摘要的明确 `IGES` 错误（不猜测非 IGES 二进制）。
3. **病态/数学退化几何**：3D 边界曲线不在底层曲面覆盖域内、曲面边界裁剪为空、变换矩阵不可逆、128/114 反求残差超过容差的严格退化输入仍只能输出线框并记录 limitation；B-Rep 中同一流形连通片内 >2 面共享一条边的不可约非流形、未闭合壳以及自相交面/壳（需要全局自交检测与重剖分才能消除，超出无损拓扑修复范围）无法在不改变几何的前提下修复，会保留面片并记录 limitation（常规重复面、绕序错误、退化面、多壳共享边接触均由默认修复解决）。
4. **输出为三角网格**：NURBS/解析/程序化曲面与 CSG 原始体保留精确求值器进行自适应三角化，最终 `Model` 仍是有限精度三角网格（受上述弦高/法线/细分选项控制）；需要解析曲面定义时应回读源 IGES。
5. **pcurve 约定的固有歧义**：当原生角度参数远小于 2π（如 5° 以角度制写出）或原生参数子区间完全落在 `[0,1]` 且缺少可对照 3D 边界时，单凭 pcurve 数值无法判定约定；`auto` 采用文档化启发式，可用 `pcurveAngleUnits` / `pcurveParameterization` / `pcurveIsoparametricSwap` 显式指定。
6. **无界几何的数学无限性**：无界直线/曲面没有有限自然域；默认自动约定与显式 `unboundedExtent` / `displaySize` / `domain` 都是调用方可控的有限显示表示（`metadata.displayConventions` 记录来源），不属于解码缺陷。
7. **vendored earcut**：平面/参数域（含孔洞）三角化复用共享的 `src/utils/earcut.js`（Mapbox earcut 3.0.2，ISC，完整许可头保留在该文件与 `src/formats/step/THIRD_PARTY_NOTICES.md`）；`src/formats/step/earcut.js` 为兼容 re-export。

## 6. 测试

回归测试位于 `model-loader/test/iges-regression.mjs`（`node test/iges-regression.mjs`，从 `../dist/index.js` 或 `IGES_DIST_URL` 指定的私有 bundle 导入 `IGESLoader`），共 **73 组**。
所有夹具由测试内的 80 列 IGES 5.3 生成器在内存中构造（不依赖外部样例文件），覆盖：

- 80 列/分节/序号/Terminate/DE 20 字段与 metadata、Global 自定义分隔符、跨行 Hollerith、输入类型变体；
- 106/100/110/102/104/112/124/126/128/114/118/120/122/140、308/408、314/406、未知实体/不支持 form；
- **402 全 forms**：1/2/3/4/5/6/7/8/9/10/11/12/13/14/15/16/17(跳过)/18/19/20/21 的结构化字段与 groupCount；
- **B-Rep 拓扑修复**：重复面消除、错误朝向翻转、共享顶点焊接、外表面+孔洞壳体积/面积、共享边非流形双立方体拆分、`repairBrepTopology:false` 对照；
- **B-Rep 布尔**：180 对两个 186 实体的并/交/差体积与面积；
- **CSG 精度/性能**：158/154 分辨率选项（低/高/adaptive false）、三操作数 180 并集、高分辨率球减块的体积/面数/T 型接缝统计/耗时上限；
- **程序化曲面**：118 圆弧导轨 Form 0/1 裁半面积与顶点半径、120 圆弧母线半球（顶点严格在球面）、122 椭圆准线拉伸面积、140 抛物柱面解析法向偏移逐顶点验证、143 无 pcurve 的 122/120/140 三维边界反求；
- **pcurve 约定**：角度制自动（180°）与显式（45°/5°）、122 归一化 pcurve 自动映射 vs 原生 pcurve、ISOP 交换选项；
- **无界显示选项**：110 Form 1/2 的 `unboundedExtent`/`displaySize`/自动、144 N1=0 圆柱与平面的 `unboundedExtent`/`domain`、limitation 与 `displayConventions`；
- **Binary 兼容**：规范/小端+2 字节指针+对齐填充自动探测、显式选项、DE 3 字节计数、IEEE-754 实数、count 重复编码、错误字节序明确报错；
- 原有 63 组（裁剪 128/198/192/190、186 立方体/环面、402/9/16、CSV/Compressed、公开 CC0 样例、性能冒烟等）全部保留通过。

性能：全部 73 组在默认 Node 环境约 1–3 s 内完成；高分辨率球减块布尔受 `csgResolution` 控制，测试对耗时设 8 s 上限并远低于该值。

## 7. 规范依据

- NIST / US PRO *Initial Graphics Exchange Specification (IGES) Version 5.3* (1996) 及 6.0 草案：
  80 列布局、Global 26 字段、DE 20 字段、PD 词法、Appendix B（112/114 多项式）、Appendix C（104 圆锥曲线标准位置与参数化）、
  Appendix H（Binary IGES 控制字节/位布局/节结构），§4.17-4.19（118/120/122）、§4.30（140）、§4.37-4.46（150-168/180）、
  §4.47-4.48（182/184）、§4.82-4.96（402 Forms 1-16、18-21）、Appendix F（402 Forms 2/6/8/10/11 废弃定义）、§4.111（406 Form 15）。
- cadmpeg 项目 `docs/formats/iges.md`（CC-BY-4.0）对 104/112/114/118/120/122/140/150-184/402 Forms 参数、边界与
  IGES 5.3 Binary/Compressed ASCII 语义的整理。
- fileformats.org *IGES File Format* 参考与 Open CASCADE `IGESSolid_*`、`IGESGeom_*`、`IGESDimen_*` 类文档（502-514 拓扑、CSG 原始体参数顺序、402 关联性字段）。
- IGES 5.3 Appendix E 的 Compressed ASCII 转换程序（OLDFRM 流程：`D<seq>`/`@field_value`、字段续用、P 行/DE 卡重建）。
- BREP_kernel `io/iges/export.rs` 对照（308/408 放置顺序、B-Rep OF/SOF 语义、解析曲面参数曲线）。
