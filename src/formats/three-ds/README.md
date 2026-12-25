# ThreeDSLoader（Autodesk 3DS）

`src/formats/three-ds/index.ts` 导出 `ThreeDSLoader`、`decodeKfTrackFlags`、`sampleThreeDSChannel`、`evaluateKeyframerScalar`、`evaluateKeyframerVec` 等。
Keyframer 解析/求值位于 `keyframer.ts`，主 chunk 解析、材质/相机/灯光与资源加载位于 `three-ds-loader.ts`。
同步 `parse(content, options?)` 与异步 `load(url, options?)` 均接收 `ThreeDSLoadOptions`（在 `ModelLoadOptions` 上扩展 3DS 专用选项）。

## 加载选项（ThreeDSLoadOptions）

| 选项 | 默认 | 说明 |
| --- | --- | --- |
| `fps` | `30` | 3DS 文件不存储帧率，默认按 30 fps 解释；设为有限正数可覆盖帧号→秒换算（`time = frame / fps`、`clip.duration = durationFrames / fps`）。写入 `metadata.fps/fpsSource` 与 `metadata.keyframer.fps/fpsSource`。非法值（0/负数/NaN/Infinity/非数字）抛 `ThreeDSLoader: 选项:` 错误。 |
| `unitScale` | `1` | 统一长度缩放（有限正数）。应用到网格顶点、morph 增量、KF 平移/枢轴/0x4160 平移、相机/灯光位置/target/范围、0x4170 映射位置/尺寸、morph maxDelta、灯光范围与 bias；不改动无量纲的 scale 轨道与四元数。 |
| `upAxis` | `"Z"` | 输出目标上轴。`"Z"` 保留 3DS 源坐标；`"Y"` 应用 Z-up → Y-up 旋转 `(x,y,z) → (x,z,-y)`（行列式 +1，不改变绕序）。局部轴同时转换：平移/位置向量按 `(x,z,-y)`，旋转四元数共轭、旋转轴 `(x,z,-y)`，scale 分量随局部轴交换 `(sx, sy, sz) → (sx, sz, sy)`（保持 `G⁻¹·S·R·T·G` 与节点矩阵、通道、nodeKeyframes 完全一致）。 |
| `axisConversion` | 由 `upAxis === "Y"` 决定 | 显式布尔开关；显式设置优先于 `upAxis`。有效转换写入 `metadata.axisConversionApplied/axisConversionMatrix`，`metadata.sourceUpAxis` 恒为 `"Z"`，`metadata.upAxis` 为输出轴。 |

## 支持矩阵

| 类别 | 支持内容 |
| --- | --- |
| 主/编辑器 | `0x4D4D`、版本 `0x0002`、编辑器 `0x3D3D`、`MASTER_SCALE 0x0100`（仅 metadata，不隐式缩放）、`MESH_VERSION 0x3D3E`、环境色 `0x2100`、Keyframer `0xB000`。 |
| 网格 | 对象 `0x4000`、mesh `0x4100`、顶点 `0x4110`、面 `0x4120`（含 16-bit face flags → `face.flags` / `face.edgeVisibility`）、面材质组 `0x4130`、UV `0x4140`、平滑组 `0x4150`、`0x4160` 编辑器矩阵、`0x4165` 对象颜色索引、对象隐藏标志 `0x4010`、顶点标志 `0x4111`（`mesh.vertexFlags` + `metadata.meshVertexFlags`）、纹理映射信息 `0x4170`（`mesh.textureMapping`：mapType/planar/cylindrical/spherical、tiling、icon position、scale、4×3 映射矩阵、planarSize、cylinderHeight）、箱式映射 `0x4190`（面块或 mesh 块内，六个面的材质名 → `mesh.boxMap`、`metadata.boxMaps`，并把 6 个面材质回填为 `Material.boxMap`）、外部进程名 `0x4181` / 参数 `0x4182`（`mesh.externalProcess`）。 |
| 材质 | 颜色（float/RGB/线性变体按 RGB 处理）、`0x0030/0x0031` 百分比、自发光、diffuse/specular/alpha/reflection/bump/shininess/emissive/第二漫反射贴图（文件名、强度、UV 缩放/偏移/平铺/角度/模糊/tint）。材质标志：two-sided、decal、additive、wireframe、wireframeSize、faceMap、phongSoft、wireframeAbsolute、useTransparencyFalloff、useReflectionBlur、selfIlluminated、inTranc（`A08A`）、bumpPercent（`A252`）、autoReflection（`A310 ACUBIC`：antiAlias/flags/size/frameStep/firstFrameOnly/flatMirror）、shadingMode/shading、shininessStrength、transparencyFalloff、reflectionBlur。 |
| 贴图 mask | 全部 8 个 mask 通道：`A33E` 主纹理、`A340` 第二纹理、`A342` 透明度、`A344` bump、`A346` shininess、`A348` specular、`A34A` 自发光、`A34C` 反射。mask 与普通贴图同样解析（文件、强度、tiling、blur、scale/offset/angle、tint）；挂到对应 `map.mask` + `material.masks[slot]`，并在 `map.options.mask` 与 `map.maskEnabled/maskStrength/maskOpacity/maskInvert/maskUseAlpha/maskIgnoreAlpha` 暴露启用状态、强度/透明度权重、alpha 通道选择（alphaSource=bit6）、ignoreAlpha(bit8)、反相（negate=bit3）、decal/mirror/clamp/tint/rgbTint、缩放/偏移/旋转/模糊。无父 map 的孤立 mask 仍保留在 `material.textures` 与 `material.masks` 并标记 `orphan`。mask 贴图同样进入贴图资源解析。 |
| SXP 程序纹理 | `A320..A338`（8 个 map 数据 + 8 个 mask 数据）在材料级或贴图块内均解析为 `SxpDataRecord`：`chunkId/hexId/targetSlot/role(map|mask)/byteLength/bytes`（原始字节副本）、`pluginDefined: true`、`preview`（可打印 ASCII、`floats`/`dwords` 数值预览）。附到对应 `map.sxp`（多块时 `sxpBlocks`）并置 `map.procedural = true`；材料级汇总 `material.sxp`。若只有 SXP 而无普通贴图块，合成 `TextureMap { file: "", procedural: true, sxp }` 作为槽位贴图并记录到 `material.proceduralTextures`（不参与外部文件加载）。 |
| 贴图资源 | 相对主文件/`baseUrl` 解析；`parse()` 同步使用 `resources`/`resolveResource`/data URI；`load()` 异步使用 `resources`/`resolveResource`/`resourceLoader`/`fetch` 并透传 `signal`；大小写/反斜杠规范化与按小写 key 去重；缺失/失败保留 `file` 并记录 warning/limitation；取消传播 `AbortError`/reason；mask 贴图与主贴图共享同一资源管线。 |
| 相机/灯光 | 编辑器 `0x4600` 灯光（position、颜色、`4620 off`、`4625 attenuation`（空标志或 float）、`4654 exclude`、`4659/465A inner/outer range`、`465B multiplier`、`4610 spotlight`：target/hotspot/falloff + `4627 rayshad`、`4630 shadowed`、`4641 local shadow(bias/filter/mapSize)`、`4650 see cone`、`4651 rectangular`、`4652 overshoot`、`4653 projector`、`4656 spot roll`、`4657 aspect`、`4658 ray bias`）与 `0x4700` 相机（position/target/bank/lens、`4710 see cone`、`4720 near/far`）。输出 `Model.lights`（type `point`/`spot`、color、intensity=multiplier、coneAngle/innerConeAngle、衰减/范围/阴影/roll/aspect/projector/exclude 等）与 `Model.cameras`（type `perspective`、focalLength、fieldOfView=2400/lens（lens=0 → 45°）、bank/roll、near/far、position/target、worldTransform）。 |
| 场景/层级 | Keyframer 节点 `0xB001..0xB007`、`OBJECT_NODE_TAG 0xB002`（mesh/dummy）、`NODE_HDR 0xB010`、`INSTANCE_NAME 0xB011`、`PIVOT 0xB013`、`BOUNDBOX 0xB014`、`MORPH_SMOOTH 0xB015`、`NODE_ID 0xB030`；输出 `Model.nodes` 层级（`parent`/`localTransform`/`worldTransform`/`meshIndex`/`meshWorldTransform`/`cameraIndex`/`lightIndex`/`cameraTargetIndex`/`lightTargetIndex`/`sceneRole`）与未匹配 mesh 的根节点。KF 的 camera/light/target 节点按名称匹配编辑器相机/灯光/目标节点（header/instance/display 名、大小写不敏感、`<name>.Target` 等命名与相邻节点启发），静态帧的 POS/FOV/ROLL/COL/HOT/FALL 轨道值覆盖编辑器 rest 值；仅存在于 KF 的相机/灯光节点会合成 `Model.cameras/lights` 条目；未被 KF 引用的编辑器相机/灯光在存在 KF 时追加为根节点；无 KF 但存在相机/灯光时也生成对应根 `SceneNode` 引用。look-at 矩阵使用 Z-up 世界、局部 -Z 前向、+Y 向上并应用 roll/bank 绕视线旋转。 |
| Morph | 规范依据：3D Studio R4 的 morph 目标不内嵌在 track 中，而是作为编辑器 `0x3D3D/0x4000` 中的独立 mesh 副本保存，`MORPH_TRACK 0xB026` 的每个 key 只存目标对象名（lib3ds `Lib3dsMorphKey.name`）。加载器把每个 key 的目标对象名解析为编辑器 mesh 对象（同名/大小写不敏感）；要求顶点数、面数与三角形索引拓扑一致。对每个目标生成 `Mesh.morphTargets[]`（`name/channel/weight/positions` 相对烘焙后基网格的顶点增量、`fullWeight: 100`、`sourceObjectName/vertexCount/maxDelta`）与 `clip.morphWeightTracks`（每个目标一条 1 分量权重轨道，TCB 标量 Hermite 基函数使 `base + Σ w·delta` 精确还原 key 间 TCB 插值；无 ease/repeat 时为 `CUBICSPLINE`，否则加密 `LINEAR` + `.analytic`）。`mesh.morphTargets[i].weight` 记录静态帧权重。目标缺失或拓扑不兼容时不生成该目标的几何与 morphWeightTrack，但权重通道始终保留在 `clip.propertyTracks`（`property: "morphWeight:<target>"`）与 `metadata.keyframer.morph`（含 `unresolvedTargets` 与 warning）——若规范中的目标对象不存在，3DS 格式本身无法恢复其几何。 |
| 动画 | `KFHDR 0xB00A`、`KFSEG 0xB008`、`KFCURTIME 0xB009`、`POS 0xB020`、`ROT 0xB021`、`SCL 0xB022`、`FOV 0xB023`、`ROLL 0xB024`、`COL 0xB025`、`MORPH 0xB026`、`HOT 0xB027`、`FALL 0xB028`、`HIDE 0xB029`；TCB flags/参数、ease flags、track flags（repeat/smooth/lock/unlink）；输出 `Model.animationClips.KF`（`nodeTracks`/`nodeKeyframes`/`propertyTracks`/`morphWeightTracks`，与 `AnimationSampler.sampleNode/sampleMorphWeight` 兼容）。 |
| 校验 | 未知 chunk 按声明长度跳过并计入 `metadata.unknownChunkCount/unknownChunkIds`；已知 chunk（含 mask/SXP/4170/4190/灯光/相机/对象标志）不再计为 unknown。所有块长度、key count、字符串 NUL、父块边界、索引与浮点有限性严格校验。3DS 为 Z-up；默认保留源坐标与绕序，不隐式换算轴向/单位；可通过 `fps/unitScale/upAxis/axisConversion` 配置；不合成法线。 |

## 百分比与材质规范

- `0x0030` INT_PERCENTAGE：无符号整数 0..100%。
- `0x0031` FLOAT_PERCENTAGE（含容器直读 4 字节 float 路径）：规范范围 0..1，读取后 `×100` 转百分比再 clamp 0..100；为兼容历史导出器，`>1` 的浮点值按已是百分比处理（`v <= 1 ? v * 100 : v`）。
- 换算后：`transparency% → opacity = 1 - transparency/100`；`shininess% → specularExponent`；`selfIllumination% → emissiveFactor = clamp01(percentage/100)`。
- 贴图 `A351` tiling 位记录到 `wrapModeU/V`、`options`（`clamp`/`mirror`/`decal`/`negate`/`alphaSource`/`tint`/`ignoreAlpha`/`rgbTint`/`summedArea`）与 `options.uvTransform`（`scale/offset/rotation/wrapModeU/wrapModeV`）；强度写入 `map.strength`；`A353` 写入 `map.blur`；tint 色块写入 `map.tintColors`。使用带 `0x4170` 网格映射的 mesh 的材质，其贴图 `options` 还会记录 `mappingType/mappingTypeId/mappingTiling/mappingScale/mappingPosition`（不覆盖贴图自身的 UV 变换）；BoxMap 在 `Material.boxMap` 记录 `mappingType: "box"` 与 `options`（六面材质名）。
- Mask 参数通过 `map.options.mask` 与 `map.mask*` 字段暴露（见支持矩阵）；`options.mask.strength` 为 0..100，`weight/opacity` 为 0..1，`invert/negate` 对应 tiling bit3，`useAlpha/alphaSource` 对应 bit6，`ignoreAlpha` 对应 bit8。
- SXP 数据属于插件私有格式：加载器完整读取并保留原始 bytes 与数值/ASCII 预览，不解释具体程序参数，也不生成程序化像素（渲染职责）。
- `metadata.materialFeatures` 汇总 `masks/sxpBlocks/proceduralMaps/autoCubicReflection/boxMappedMaterials`；`metadata.meshMappings/boxMaps/meshVertexFlags` 按对象名汇总网格映射、箱式映射与顶点标志。

## Keyframer 静态放置（lib3ds 与项目行向量约定）

3DS 编辑器顶点已是世界坐标；`0x4160` 是对象局部基（X/Y/Z 轴 + Origin），不是可直接乘到顶点上的本地→世界矩阵。Keyframer 节点包含名字、`NODE_ID`、父 ID、pivot、POS/ROT/SCL 轨道等。

- 标准 `KFHDR` 只有 `word revision + NUL-terminated name + dword frame count`，**3DS 格式不存储帧率**；默认按 30 fps（`metadata.keyframer.fps`/`fpsSource`），可用 `options.fps` 覆盖。
- `staticFrame = KFCURTIME ?? KFSEG.start ?? 0`；存在 KFCURTIME 时静态放置/烘焙使用该帧，否则使用 segment 起点/0。
- 在 `KFHDR/KFSEG/KFCURTIME` 之外，KF 节点按 `NODE_ID`（缺省为节点文件顺序索引）解析父子层级；缺失/自引用父节点按根处理，环会被断开并写 warning；重复 `NODE_ID`/节点名会记录到 metadata/warning。
- 节点本地矩阵（行向量约定，`local = S * R * T`）：
  `localTranslation/Rotation/Scale` 由静态帧求值；`world = local * parentWorld`（项目行向量约定，与 `@jyostudio/math` / `AnimationSampler` 一致）。`SceneNode.localTransform` / `worldTransform` / `meshWorldTransform` 均为 16 float 行主序矩阵。
- 网格节点放置按 lib3ds 语义换算到行向量：编辑器顶点 `p` 先做
  `v_local = p * inverse(0x4160) * T(-pivot)`（行向量顺序：先 `inverse(0x4160)` 再 `T(-pivot)`），
  再在静态帧烘焙 `v_world = v_local * world_static`。这等价于列向量 lib3ds 的
  `node.matrix * T(-pivot) * inverse(mesh.matrix) * p`。静态帧烘焙结果写入网格顶点；
  `SceneNode.meshWorldTransform = world_static`（逆矩阵可恢复节点空间，与 DAE/glTF 的烘焙约定一致），不会重复应用节点矩阵。
  pivot 是节点局部空间的旋转/缩放中心；当 KF rest 与 `T(pivot) * M` 一致时静态结果回到编辑器位置。`metadata.editorMatrices` 保留原始 0x4160 行向量矩阵。
- **奇异 0x4160 恢复**：`tryInvertMat4` 失败时，对 3×3 线性部分做 3×3 SVD（Jacobi 对称特征分解 `LᵀL`），取最近正交矩阵 `R = U·Vᵀ`（秩亏时用正交补全 U 列；零矩阵 → 单位旋转，保留平移 origin），以 `inverse(R)` 继续节点局部化而不是丢弃线性部分。恢复记录写入 `metadata.editorMatrixRecoveries[objectName]`（`method: "svd-polar-nearest-orthogonal"`、`determinant`、`singularValues`、`residual`、`recovered`、`inverse`、`translation`），同时写入含 "singular" 的 warning/limitation；恢复后的矩阵计入 `localMatricesApplied`。该策略保持镜像（负行列式不强制翻正），嵌套 `transformMeshInPlace` 仍按负行列式规则交换面绕序。
- 没有有效 KF 节点（无 `0xB000`，或仅有空 KFSEG 的旧式 stub `0xB000`）时保持旧行为：编辑器顶点原样输出、`0x4160` 仅记录 metadata、`localMatricesApplied = 0`、无 `animationClips`，并保留旧的 warning/limitation 文案（兼容旧夹具）；若此类文件含相机/灯光对象，仍输出 `Model.cameras/lights` 并生成含 mesh/相机/灯光根节点的 `Model.nodes` 与 `cameraIndex/lightIndex` 引用（只有网格的文件仍不生成 `Model.nodes`）。
- 存在有效 KF 节点时：匹配到的编辑器 mesh 按节点顺序克隆/实例化并烘焙静态放置；同名 KF 节点生成多个独立 mesh 实例（去重内存/节点索引互相独立）；未在 KF 出现的 mesh 保持编辑器空间坐标，追加为根 `SceneNode`（identity `worldTransform`/`meshWorldTransform`）。重复编辑器对象名时匹配首个同名对象；对象名先按 `B010` header name、再按 `B011` instance name、最后做唯一的大小写不敏感回退。`$$$DUMMY` 节点使用 `B011` 作为显示名并可承载子节点。
- 负行列式变换统一交给 `transformMeshInPlace`：按其规则交换面的第 2/3 角索引（及对应索引数组）以保持外法线朝向；不会重复额外镜像网格顶点。
- 隐藏状态：`B010 flags1 & 0x0800` 表示初始隐藏；`HIDE_TRACK 0xB029` 每个已到达的 key 切换一次显隐（从当前显示状态开始按 key 奇偶切换；repeat 轨道按周期累计切换，同帧双切换相互抵消）。静态帧隐藏结果写入 `SceneNode.hidden/visible`、`metadata.keyframer.hiddenNodes` 与节点 metadata；隐藏 key 输出为 `clip.propertyTracks`（property `"hidden"`, value `[1]`/`[0]`）。

## Keyframer 动画

- 输出 `Model.animationClips.KF`（`name: "KF"`，`keyframes: []`）：
  - `nodeTracks`：按节点 `nodeIndex` 的 TRS 通道集合（`restTranslation/restRotation/restScale` + `translation/rotation/scale` 的 `AnimationChannelData`），可用 `AnimationSampler.sampleNode(nodeIndex, time, loop)` / `sampleAllNodes()` 求值。
  - `nodeKeyframes`：各节点所有 TRS 通道关键时间并集上的本地矩阵 `Float32Array(16)`（行向量 `S*R*T`）；保留供旧式逐关键帧消费，首次读取时才惰性生成（`upAxis`/单位坐标转换同样延迟到生成时应用）；属性轨道与 morph 轨道的 `keyframes` 同样惰性，`metadata.keyframer.animation.nodeKeyframeCount` 也是惰性计数。
  - `propertyTracks`：隐藏（`hidden`）、相机/灯光 `fov/roll/color/hotspot/falloff` 以及所有 morph 权重通道 `morphWeight:<target>`；每条都带 `channelData`（1/3 分量 CUBICSPLINE 或重采样 LINEAR）与 `.analytic`，`unit` 标注 `degrees`/`rgb01`。不参与 `AnimationSampler` 的 TRS 采样，但可用 `sampleThreeDSChannel` 精确求值。
  - `morphWeightTracks`：与 `Mesh.morphTargets` 对应的权重通道（`channelId: "<nodeId>:morph:<target>"`、`channel`、`keyframes`、`channelData`、`nodeIndex/nodeId/nodeName/targetName/staticWeight/resolved/meshIndex/targetIndex`）。未解析目标从该列表过滤，但保留在 `propertyTracks`/metadata。
- 帧号→秒：`time = frame / fps`（默认 `fps = 30`，可用 `options.fps` 覆盖）；`duration = max(KFSEG.end, 最大关键帧) / fps`（无 KFSEG 时用 max(KFHDR.frames, 最大关键帧)；都没有则最大关键帧），确保最后一帧落在 clip 时长内。`sampleNode(time, false)` 钳制首尾，`loop=true` 按 `duration` 回绕。
- 位置/缩放/颜色/标量：按 lib3ds `tracks.c` 的 TCB 切线（tension/continuity/bias、非均匀间距修正、首尾/循环端点规则、track smooth 位）生成精确 Hermite 曲线；无 ease 且无 repeat 时映射为 `CUBICSPLINE` 通道（切线按 segment 秒长缩放），`AnimationSampler` 在任意中间时间可按原 TCB 样条求值。带 ease 或 repeat 时按加密 LINEAR 重采样（每帧 8 个子采样、每段最少 16、最多 4096；repeat 轨道额外覆盖到 clip 末尾并包含各周期 key 帧/边界，总采样上限约 16384）并附带解析描述符。
- 旋转：每个 key 为相对旋转（axis + angle），按 lib3ds 语义取负角并累计 `q_i = q_delta_i * q_{i-1}`（归一化），默认输出 `LINEAR` 四元数通道，`AnimationSampler` 做最短弧 slerp。若旋转轨道设置非零 tension/continuity/bias、track smooth 位或 repeat 位，则按 lib3ds 的 quaternion squad 控制点公式求值并重采样为 `LINEAR` + analytic 描述符。四元数顺序为 `(x,y,z,w)`。
- **Track flags（`decodeKfTrackFlags`）**：低两位（0x0003）任一置位即循环（bit0 对应 lib3ds REPEAT/官方“duplicates keys”，bit1 对应 SMOOTH / 3dsinfo Repeat=2、Loop=3；`loopMode/loopModeName` 同时输出原始命名）；bit1 同时控制首尾 key 切线环绕。bit3..5（0x0008/0x0010/0x0020）锁定 X/Y/Z；bit8..10（0x0100/0x0200/0x0400）解链 X/Y/Z（官方 SDK 与 lib3ds 一致；3dsinfo 的 7..9 为笔误）。**应用语义**：向量（POS/SCL/COL）的锁定轴保持 `staticFrame` 处的求值（hold），解链轴保持首 key/rest 值，其余轴正常动画；标量（FOV/ROLL/HOT/FALL）以 bit3（锁定）与 bit8（解链）同理作用；旋转轨道在三个轴全部锁定或全部解链时保持旋转（锁定→staticFrame 旋转，解链→首 key 旋转），否则四元数正常动画并保留 flags。`repeat` 轨道在帧号超过末 key 后按本地周期 `lastKey.frame - firstKey.frame` 回绕到首 key（周期边界重新开始 key 序列），通道重采样覆盖整个 clip，因此 `AnimationSampler` 在 `loop=false` 与 `loop=true` 下都能复现每条轨道独立的 repeat 周期。轨道 metadata 输出 `repeat/duplicate/smooth/loopMode/loopModeName/lock/unlink/lockedAxes/unlinkedAxes`；每个动画通道还带 `.keyframerFlags` 解码对象。
- **精确解析通道（analytic）**：所有 TRS 通道以及 FOV/ROLL/COL/HOT/FALL/morphWeight 属性轨道都带 `.analytic`（`KfChannelAnalytic`：`kind`、`trackType`、`fps`、`flags`、`decodedFlags`、原始 `keys`、`staticFrame`、`eased`、`usesSquad`、`heldAxes/heldValues` 等；hidden 轨道为开关序列不带 analytic）。由于核心 `AnimationChannelData` 只支持 `LINEAR/STEP/CUBICSPLINE`，ease/squad/repeat 通道同时输出加密 LINEAR 采样（供 `AnimationSampler` 兼容消费），并可用导出的 `sampleThreeDSChannel(channelOrPropertyTrack, time, { loop?, duration? })` 直接按 lib3ds TCB/ease/squad/repeat/lock/unlink 闭式精确求值（结果 `[x,y,z]` / `[x,y,z,w]` / `[value]`；无 analytic 的对象返回 `undefined`）。`evaluateKeyframerScalar/Vec` 可在任意帧精确求值原始轨道。
- `rest*` 为各通道首个 key（应用 lock/unlink 后的有效值；缺失通道默认 translation `[0,0,0]`、rotation `[0,0,0,1]`、scale `[1,1,1]`）；`SceneNode` 初始 local/world 为 `staticFrame` 的结果（通常与帧 0 一致；如 KFCURTIME 非零可用 `sampleNode(staticFrame/fps, false)` 对齐）。
- 关键帧 key 会先按 frame 排序；重复 frame 采用后出现者（与 lib3ds insert 行为一致）。非有限值、截断的 track/key、尾随多余字节、非法 `KFSEG` 反向范围、缺少 NUL 的字符串均抛 `ThreeDSLoader:` 错误。未知 KF 子块按长度跳过并计入 unknown 统计。
- 相机/灯光联动：KF 的 `camera/light/spot/target/lightTarget` 节点输出 `SceneNode`（`cameraIndex`/`lightIndex`/`cameraTargetIndex`/`lightTargetIndex`/`targetNodeIndex`/`sceneRole`），`metadata.keyframer.nodes[]` 同步记录引用；静态帧 POS/FOV/ROLL/COL/HOT/FALL 轨道值经 TCB 求值后写入 `Model.cameras/lights` 与 `metadata.cameras/lights` 摘要（`positionSource/targetSource/fovSource/rollSource/colorSource/hotspotSource/falloffSource` 标明来源）。相机/灯光自身仍保留完整 propertyTracks 供时间轴动画消费。

## 材质与命名

- 面材质组引用的缺失材质生成仅含 `name` 的占位材质，记录在 `missingMaterials`；BoxMap 六面材质同样会回填 `Material.boxMap`。
- 重复材质名按出现顺序覆盖并记录在 `duplicateMaterialNames`。
- 贴图文件名保留为规范化后的 `file`（反斜杠→`/`，去引号/前导 `./`、合并重复 `/`；原始值见 `originalFile`）；绝对 URL 不破坏 `://`。同名大小写不同的贴图按小写 key 去重，共享同一 `Uint8Array` 与 `resolvedUri`；每个 map 保留自己的 `file`/参数；mask 贴图按同样规则去重加载。
- `TextureMap` 资源字段约定与 glTF/USD 一致：data URI 解码字节写入 `embeddedContent`；外部 URI 字节写入扩展字段 `externalContent`，解析后的 URL/路径写入 `resolvedUri`，`file` 保留源路径。`contentSource` 记录 `"embedded"`/`"external"`。
- `metadata.textures` 汇总每个唯一纹理资源的 `status`（`loaded`/`missing`/`error`）、`source`、`resolvedUri`、`byteLength`、`error`、`usages` 与原始/规范化文件名；同时记录 `textureCount`/`textureAssetCount`/`loadedTextureCount`/`unloadedTextureCount`。纯 SXP 程序贴图（`file: ""`）不进入外部资源统计。

## load() 与资源

- `load(url, options)` 主文件通过 `requireResource(url, options, options.baseUrl, true)` 读取（支持 `options.fetch`/`resourceLoader`/`resources`/`resolveResource`/`signal`），仅在显式 `baseUrl` 下解析相对主 URL，不把 `url` 同时当作基准而重复拼接目录；`fps/unitScale/upAxis/axisConversion` 原样透传到解析核心。
- 主文件解析完成后：`effectiveBaseUrl = options.baseUrl ?? url`（兼容旧 metadata）；外部纹理实际解析基准为 `textureBaseUrl = resolveResourceUrl(options.baseUrl, url)`（即主文件解析后的完整 URL/路径）；`model.metadata.sourceUrl = url`、`metadata.baseUrl = effectiveBaseUrl`、`metadata.textureBaseUrl = textureBaseUrl`。
- `parse(content, options)` 为同步：对每个唯一贴图先尝试 data URI、内存 `resources`（含大小写不敏感匹配）、`resolveResource`；找不到/失败时保留 `file` 并在 `metadata.warnings/limitations` 记录（不抛错），且在 `metadata.textures` 记 `missing`/`error`。`load()` 同样在纹理预取失败（404/网络错误/无效 data URI）时保留模型并记录 warning/limitation；任何 `AbortError`/已中止 signal 都会以原始 reason 拒绝整个 `load()`。
- 资源查找顺序：`resources`（精确路径变体 + 大小写不敏感规范化匹配，含唯一 basename 后缀匹配）→ data URI → `resolveResource` → `resourceLoader` → `fetch`。相对路径从主文件/`textureBaseUrl` 解析；含 Windows 盘符的 `C:\...\tex.png` 先尝试 basename，再尝试去盘符路径；普通相对路径按规范化后的相对路径解析。重复资源只解析一次。
- `parse()` 返回的 `Model.metadata` 保留向后兼容字段：`hasEditorData`/`hasKeyframer`/`keyframerPolicy`/`objectCount`/`meshCount`/`materialCount`/`faceCount`/`vertexCount`/`unknownChunkCount`/`unknownChunkIds`/`uvMismatches`/`editorMatrices`/`localMatricesPreserved`/`identityMatricesSkipped`/`localMatricesApplied`/`editorColorIndices`/`missingMaterials`/`duplicateMaterialNames`/`normals`/`windingPreserved`/`matrixPolicy`/`warnings`/`limitations` 等；新增 `fps/fpsSource`、`unitScale/unitScaleApplied`、`sourceUpAxis/upAxis/axisConversionApplied/axisConversionMatrix`、`cameraCount/lightCount/cameras/lights`、`meshMappings/boxMaps/meshVertexFlags/materialFeatures`、`editorMatrixRecoveries`；有效 KF 时 `metadata.keyframer` 含 `applied/fps/fpsSource/segment/currentFrame/staticFrame/nodes/unmatchedMeshNames/duplicateNodeNames/duplicateNodeIds/missingParentIds/cyclicNodeIds/hiddenNodes/trackFlags/morph/animation` 等。

## 仍不支持 / 已知边界

- 3DS 不存储法线：不合成法线（`mesh.normals` 不生成）；平滑组只保存原始 32-bit bitmask 到 `face.smoothingGroup`，法线/着色计算由渲染器负责。
- 3DS 的 UV 是逐顶点存储（`0x4140`）；数量与顶点数不一致时按既有约定丢弃并记录 `uvMismatches`，不推断/补齐角 UV。
- 3DS 没有帧率、单位、轴标签：默认按 30 fps、源单位、Z-up 解释；通过 `fps/unitScale/upAxis/axisConversion` 可配置换算并在 metadata 记录。
- SXP 参数块是各插件私有数据，格式规范未定义字段含义：加载器保留原始 bytes、ASCII/float/dword 预览并挂到对应材质槽位，程序化位图的求值/合成属于消费端渲染职责。
- 核心 `AnimationChannelData` 仅支持 `LINEAR/STEP/CUBICSPLINE`：ease/squad/独立 repeat 周期以加密 LINEAR 采样供 `AnimationSampler` 使用，精确闭式曲线保留在 `.analytic` 并通过 `sampleThreeDSChannel` 提供；`nodeKeyframes` 与属性/morph 关键帧按需惰性烘焙供旧消费方使用。
- 渲染器职责：灯光的衰减/阴影贴图/投影图片/排除对象、相机投影矩阵与视角、`MORPH_SMOOTH` 平滑角度（作为 `metadata`/`morphSmooth` 保留）以及 `MASTER_SCALE`/视口/环境色等场景设置的画面效果不在加载器内求值；环境色/`MASTER_SCALE` 仅记录 metadata，不隐式缩放顶点。
- 3DS 的 16-bit 顶点/面计数上限以及单对象只承载一种 0x4100/0x4600/0x4700 载荷的格式约定属于文件格式本身限制。
