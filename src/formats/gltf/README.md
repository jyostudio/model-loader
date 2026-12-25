# GLTFLoader（glTF 2.0 / GLB 2.0）

`src/formats/gltf/index.ts` 导出：

- `GLTFLoader`：同步 `parse(content, options?)` 与异步 `load(url, options?)`。
- `GLBLoader`：`GLTFLoader` 的等价别名（同样自动识别 `.gltf` 与 `.glb`）。
- 辅助 API：`sampleGltfPropertyTrack(track, time, loop?)`（KHR_animation_pointer 属性轨道采样）、
  `parseJsonPointer(pointer)`、`decodeImageToRgba(bytes, mime?, options?)`、`decodePngRgba`、
  `decodeWebpRgba`、`decodeKtx2Rgba`、`parseKtx2Metadata`、`sniffImageMime`。
- `GLTFLoadOptions`：共享 `ModelLoadOptions`，并扩展 `scene?: number | string`、
  `maxZeroBackedAccessorComponents?: number`（默认 524288）、
  `maxTotalVertices?: number`（默认 4,000,000）、`maxTotalTriangles?: number`（默认 2,000,000）、
  `maxUVSets?: number`（默认 8）、`maxTotalAttributeBytes?: number`（默认 268435456，即 256 MiB）、
  `maxMeshoptDecodedBytes?: number`（单 bufferView 解压上限，默认 256 MiB）、
  `maxTotalMeshoptDecodedBytes?: number`（累计解压上限，默认 512 MiB）、
  `variant?: number | string`（KHR_materials_variants 索引或名称；别名 `materialVariant`、
  `materialsVariant`、`materialsVariants`，优先级 `variant` → `materialVariant` →
  `materialsVariant` → `materialsVariants`）、
  `decodeImages?: boolean`（默认 `true`；纹理被材质引用时把图像解码为 RGBA8）、
  `strictImageDecode?: boolean`（默认 `false`；损坏图像默认记录 `decodeError`，`true` 时抛错）、
  `maxDecodedImagePixels?: number`（单张图像像素上限，默认 67,108,864）、
  `maxTotalDecodedImagePixels?: number`（累计解码像素上限，默认 134,217,728）、
  `generateNormals?: boolean`（默认 `true`，按 glTF 规范生成缺失的平面法线）、
  `normalMode?: "flat" | "smooth"`（默认 `"flat"`）、
  `generateTangents?: boolean`（默认 `false`；按源/生成法线与主 UV 推导切线）。

## 输入识别与容器校验

- `parse()` 接受 `string`、`ArrayBuffer`、`ArrayBufferView`（尊重 `byteOffset`/`byteLength`）。
  二进制内容以 magic `"glTF"` 识别为 GLB；其它以 BOM/空白/`{`/`[` 开头的二进制按 UTF-8 JSON 解码，
  其余按损坏 GLB 容器报告明确 magic/容器错误。
- GLB 2.0 严格校验：magic、版本=2、声明总长度=实际长度、chunk 4 字节对齐、chunk 边界、
  首 chunk 必须为 JSON、JSON/BIN 不得重复、未知 chunk 忽略但记录在 `metadata.glb.unknownChunks`。
- glTF JSON 必须是对象，`asset.version` 主版本必须为 2（支持 `2.0`）；校验全部顶层集合为数组。
- 错误统一抛 `Error`（带 `GLTFLoader: ...` 上下文与索引/偏移），不会静默产生 NaN 顶点或无限循环。

## 资源与选项

- `parse(content, options)` 使用 `requireResourceSync()` 同步解析外部 buffer/image：
  优先 `options.resources`、data URI、`options.resolveResource(uri, context)`；
  `context.baseUrl` 来自 `options.baseUrl`，`format` 透传 `options.format`，`binary: true`。
  缺失时错误包含资源 URI 与提示（可使用 `options.resources` / `resolveResource` / `load()`）。
- `load(url, options)`：
  - 使用 `requireResource()` 读取主文件，支持 `options.fetch`（以及 `options.signal`）、
    `options.resourceLoader`、`options.resources`、`options.resolveResource`。
  - 自动计算外部资源的 `baseUrl`：`resolveResourceUrl(options.baseUrl, url)`（主文件最终 URL），
    并在构建时写入 `builder.baseUrl` / `model.metadata.baseUrl`。
  - 预取全部外部 `buffer.uri` 与 `image.uri`（非 data URI），同样使用 `requireResource()`；
    失败时错误包含 URI 与引用上下文（`buffer[i]` / `image[i]`）。
  - **原生图像异步解码**：当全局 `createImageBitmap`、`OffscreenCanvas`（含 2D 上下文）与 `Blob`
    均可用且 `decodeImages !== false` 时，`load()` 在构建后对 PNG/JPEG/WebP/GIF/BMP 走
    `createImageBitmap → OffscreenCanvas → getImageData` 快路径，并最多并行 4 张；像素直接复用
    `ImageData.data` 的缓冲区（零拷贝 `Uint8Array` 视图）。文件头先于原生解码校验单张/累计像素预算。
    KTX2/SVG、单张原生解码失败以及 Node/缺少能力的 Worker 回退同步 JS 解码；`parse()` 始终同步 JS 解码。
  - **AbortError 保留**：主文件读取或外部资源预取阶段若 `options.signal` 已中止，直接抛出
    `signal.reason`（无 reason 时抛带 `name = "AbortError"` 的错误）；底层 fetch / 资源加载器
    抛出的 `AbortError` 原样透传，不再包装成普通 `Error`。可通过错误的 `name`/`reason` 区分取消与资源缺失。
  - `model.name` 优先级：`options.name` → 主文件 basename（`load`）→ 选中场景名 → `"GLTFModel"`。
- `model.format` 为 `"gltf"` 或 `"glb"`（按实际容器判定）。
- `model.metadata` 包含：`asset`（原对象浅拷贝）、`version`、`generator`、
  `extensionsUsed`、`extensionsRequired`、`scene`/`sceneIndex`、`sceneName`、`sceneRoots`、
  `scenes`、`selectedScene`、`sceneCount`、`baseUrl`、`counts`、`sceneNodeIndices`、
  `nonSceneNodeIndices`、`uninstantiatedMeshIndices`、`orphanMeshIndices`、`glb`（GLB 时）、
  `extensions`（顶层原始 `extensions`，如 KHR_lights_punctual / KHR_materials_variants）、
  `variants` / `materialVariant` / `materialsVariants`（材质变体列表及选中项）、
  `compression.meshoptDecodedBufferViews`（实际解码的 meshopt bufferView 索引）、`extras`。
- **资源预算**：
  - `maxZeroBackedAccessorComponents`（默认 `524288`）：无 `bufferView` 的零初始化 accessor
    按组件总数受限，防止极小 JSON 放大为巨额分配；超限抛错并提示该选项。
  - `maxTotalVertices`（默认 `4,000,000`）：单个 mesh 模板及所有输出实例累计顶点上限。
  - `maxTotalTriangles`（默认 `2,000,000`）：按输出面/图元元素计数（faces + lines + points），
    含多 primitive 合并与多节点复用/多实例累计；超限抛错并提示对应 options 字段。
  - `maxUVSets`（默认 `8`）：每个 primitive 以及每个输出 mesh 的 `TEXCOORD_n` 通道数上限。
    在解析 primitive 收集通道、分配任何 UV typed array 之前校验；错误包含 primitive 索引
    （`mesh[i].primitives[j].attributes`）、实际上限与 `options.maxUVSets` 调整提示。
    通道按实际出现情况稀疏收集（Map/Set），不按最大编号预分配，因此单个
    `TEXCOORD_1000000` 只占 1 个通道；跨 primitive 的通道并集同样受限（错误上下文为 `mesh[i]`）。
    正常模型通常 ≤ 4 套 UV，默认 8 套可兼容常见模型并限制内存放大。
  - `maxTotalAttributeBytes`（默认 `268435456`，即 256 MiB）：按输出 mesh 实例累计的
    属性数组字节预算。按模板输出属性分配估算：vertices（16 B/顶点）、normals（12 B/顶点）、
    tangents（16 B/顶点）、colors（12 B/顶点，COLOR_0 为 VEC4 时 colorAlphas 另加 4 B/顶点）、
    每个 UV 集（8 B/顶点）、每个 morph target（POSITION/NORMAL 各 12 B/顶点、TANGENT 16 B/顶点）、
    JOINTS/WEIGHTS 合并结果（每影响 8 B + offsets 4 B/顶点，另加末尾 1 项；蒙皮实例的 skin 副本
    按同一公式每实例计入一次）。不统计面/线/点/索引等拓扑容器、模板缓存本身与解析期间临时解码数组。
    在解析 primitive 前按 accessor 布局预检、在 `assembleMeshTemplate` 分配输出属性数组前、
    以及 `createMeshInstance` 克隆多实例前都会校验；共享同一 glTF mesh 的多实例按实例累计。
    超限错误包含当前累计字节、上限与 `options.maxTotalAttributeBytes` 调整提示。
  - `maxUVSets` 与 `maxTotalAttributeBytes` 必须为正整数，`0`、负数、小数、`NaN`、`Infinity`
    等非法值立即抛带字段名的 `options.*` 错误。
  - `maxMeshoptDecodedBytes` / `maxTotalMeshoptDecodedBytes`：在分配 EXT_meshopt_compression
    解压缓冲前校验单视角及累计字节数，默认 256 MiB / 512 MiB；超限错误包含对应 options 字段。
    解压后的几何仍完整经过 `maxTotalVertices` / `maxTotalTriangles` / `maxUVSets` /
    `maxTotalAttributeBytes`（顶点/三角形预算在解压完成后、属性分配前再次强制）。
  - 高预算场景可通过 `parse`/`load` 的 options 调整。

## Accessors

`GLTFAccessorReader` 严格实现：

- componentType：5120 BYTE、5121 UNSIGNED_BYTE、5122 SHORT、5123 UNSIGNED_SHORT、
  5125 UNSIGNED_INT、5126 FLOAT；额外兼容 5124 INT。
- type：SCALAR、VEC2、VEC3、VEC4、MAT2、MAT3、MAT4。
- normalized 转换遵循 glTF 规范（BYTE/SHORT 下限钳制到 -1；UINT/INT 也按同规则转换）。
- 支持 `byteOffset`、`bufferView.byteStride` 交错与所有矩阵列按 4 字节对齐的填充
  （MAT2 1 字节组件 8 字节/元素、MAT3 1 字节 12 字节、MAT3 2 字节 24 字节等）。
- sparse accessor：base 可缺省（零初始化），indices 支持 5121/5123/5125，
  values 按 base 元素布局（含矩阵列填充）；越界索引/范围抛错。
- 未归一化的 4 字节组件（FLOAT/UNSIGNED_INT/INT）紧打包且 4 字节对齐时返回零拷贝
  `Float32Array`/`Uint32Array`/`Int32Array` 视图；动画 `times`/`values`、非归一化
  `WEIGHTS_*` 与 32 位 `JOINTS_*` 校验后直接复用这些只读视图。
- 非矩阵 accessor 的 base 数据按组件类型建立 TypedArray 视图，以专用循环解码紧打包或按
  `byteStride` 交错的数据（含 8/16/32 位整数、归一化转换及常见 VEC2/VEC3/VEC4 展开），
  结果按 accessor 缓存为 O(n) 解码；矩阵列填充、未对齐视图、非小端宿主仍走 DataView 通用路径。
- 输出网格的三角面索引写入同一连续 `Uint32Array`，各面通过 `subarray` 持有互不重叠的 3 元素视图。
- 全部 bufferView/accessor 预校验（`validateAll()`）；单个 accessor 组件总数上限 64M，
  count 上限 64M，拒绝负 count、非整数、巨大 count 的不合理分配。
- 无 `bufferView` 的零初始化 accessor 受 `options.maxZeroBackedAccessorComponents` 限制
  （默认 512K 组件，超限错误包含调整提示）；稀疏 accessor 的 base 缺省同样按零初始化处理。
- 缺失/截断的 bufferView/accessor 数据（包括 GLB BIN chunk）抛带上下文错误。
- `EXT_meshopt_compression`：bufferView 指向的压缩流会按 extension 的
  `buffer/byteOffset/byteLength/byteStride/count/mode/filter` 解码（支持 `ATTRIBUTES` 的
  `NONE/OCTAHEDRAL/QUATERNION/EXPONENTIAL/COLOR` 与 `TRIANGLES`/`INDICES`，含 v0/v1 属性位流），
  解压结果作为 bufferView 字节参与普通 accessor 读取（包括归一化、矩阵列对齐、sparse overlay）。
  `byteStride`/`byteLength` 与 extension 不一致、截断/损坏流、非法 mode/filter 均抛明确错误。
- `KHR_draco_mesh_compression`：primitive 解码后的属性/索引由 `GLTFAccessorReader` 的临时
  外部值覆盖参与读取；仅被 Draco 提供的无 `bufferView` accessor 不受零填充组件上限影响
  （但仍受解码后的顶点/三角形/属性预算限制）。

## 几何、多 primitive 与拓扑

- `TRIANGLES(4)`、`TRIANGLE_STRIP(5)`（交替绕序：`i` 偶数 `(i,i+1,i+2)`，奇数 `(i+1,i,i+2)`）、
  `TRIANGLE_FAN(6)`（`(0,i+1,i+2)`）生成 `mesh.faces`。
- `LINES(1)` → 每两个索引一条 `mesh.lines` 线段；`LINE_STRIP(3)` → 单条折线；
  `LINE_LOOP(2)` → 闭合折线（末尾补回首索引）；`POINTS(0)` → 每个索引一个 `mesh.points` 条目。
  非三角图元索引数量不合法（如 LINES 奇数、TRIANGLES 非 3 倍数、STRIP/FAN 少于 3）抛错。
- **多 primitive 合并约定**：一个 glTF mesh 的实例生成一个输出 `Mesh`（保持 `SceneNode.meshIndex` 单值），
  所有 primitive 的顶点/属性按顺序拼接：
  - `face.vertexIndices` 为合并后的全局顶点索引；每个三角面保留各自 `face.material`；
  - `mesh.primitiveInfos` 记录每个源 primitive 的 `mode`、`vertexOffset`、`vertexCount`、
    `material`、`faceStart/faceCount`、`lineStart/lineCount`、`pointStart/pointCount`；
  - 线/点没有 Face 承载材质，材质依次记录在 `mesh.lineMaterials` / `mesh.pointMaterials`
    （与 `lines` / `points` 条目一一对应）；
  - 法线/切线/颜色/UV0 为按顶点对齐的全局数组（缺失该属性的 primitive 槽位填零/默认 alpha=1，
    其面/图元的对应索引数组为空）；`mesh.colors`/`colorAlphas` 支持 COLOR_0 的 RGB/RGBA 与 normalized；
  - **索引共享与内存策略**：每个三角面只分配一个 `triangleIndices: Uint32Array`，
    `vertexIndices`/`textureIndices`/`normalIndices`/`tangentIndices`（以及存在颜色时的
    `colorIndices`）在对应属性存在时共享同一引用；缺失属性共享全局空 `EMPTY_INDEX_ARRAY`。
    `readFloatAttribute`/`readIndicesAttribute` 直接复用 accessor reader 已解码的
    `Float32Array`/`Uint32Array`，避免二次复制。单图元网格的颜色/颜色 alpha/蒙皮影响数组
    直接接管该图元新建的数组；法线与切线、UV 仅在 reader 输出为本轮新分配数组（非零拷贝视图）
    时接管，否则复制一份，输出永不与输入缓冲或其它网格共享可变数组。`cloneMesh` 保留面内共享
    与空数组引用，并深拷贝各属性数组。
  - 多 UV 集：存在多于 1 个 `TEXCOORD_n` 时提供 `mesh.uvSets`（按通道号排序，`name` 为 `TEXCOORD_n`），
    第 0 项与 `mesh.textureCoordinates` 指向同一个 Float32Array（cloneMesh 后也会恢复别名）；
    各 UV 集按顶点对齐，缺失图元槽位为 0；`mesh.uvSetChannels` 保存通道号列表；
    仅单一 UV 集时不提供 `uvSets`（与 FBX 输出约定一致）。`TEXCOORD_n` 通道数受 `maxUVSets`
    （默认 8）限制，超过时在分配 UV typed array 之前抛错；通道稀疏收集，高编号通道不会
    导致百万级空通道或按最大编号预分配。主 UV 选择规则不变：存在 `TEXCOORD_0` 时取通道 0，
    否则取按通道号排序后的首个通道（`uvSets[0]` 始终与 `mesh.textureCoordinates` 别名）。
  - 扩展字段：`mesh.primitiveInfos`（每个图元含 `extensions`，保留如 KHR_materials_variants
    mappings）、`mesh.lineMaterials`、`mesh.pointMaterials`、`mesh.uvSetChannels`、
    `mesh.extensions`（保留 glTF mesh 级 extensions）均会写入模板并在实例化时递归深拷贝
    （包括嵌套 extensions），多实例之间互不污染。
  - morph targets：`mesh.morphTargets` 按 target 序号合并（多 primitive 各自填充，缺失槽位为 0），
    支持 POSITION/NORMAL/TANGENT 增量（glTF 规范 TANGENT 为 VEC3，按核心 `MorphTarget` 契约扩展为
    xyzw 且 w 增量填 0；同时兼容 VEC4 输入）、`mesh.weights` 默认权重、节点 `weights` 覆盖、
    `extras.targetNames` 命名（缺省 `target_i`）。
  - 仅有线/点图元时 `mesh.type` 为 `GeometryType.Line` / `GeometryType.Point`；混合图元为 `Mesh`。
- 静态网格实例烘焙：使用 `transformMeshInPlace` 变换位置/法线（逆转置矩阵）/切线；
  切线 xyz 归一化，行列式为负（镜像）时翻转 TANGENT.w 符号并翻转每个面的第 2/3 角索引
  （对共享索引数组按引用去重，只翻转一次，保持镜像后的外法线朝向与 signed volume 符号）；
  morph 增量也按线性部分/逆转置矩阵同步变换（位置增量不加平移）。glTF loader 不再重复翻转
  切线 w，统一由共享 helper 负责。
- 同一 glTF mesh 被多个节点引用时，先 `cloneMesh(template)` 再分别烘焙/绑定蒙皮，输出独立 Mesh
  与独立 TypedArray，互不覆盖；面内共享索引、空索引数组、`uvSets[0]` 与主 UV 的别名关系保持，
  而 `primitiveInfos`/`lineMaterials`/`pointMaterials`/`uvSetChannels`/`extensions`
  （含嵌套对象）逐实例隔离。
- **缺失法线 / 切线生成**（源数据始终优先：图元提供 NORMAL/TANGENT 时原样保留；仅在三角图元
  TRIANGLES/TRIANGLE_STRIP/TRIANGLE_FAN 上进行，线与点不生成）：
  - `generateNormals` 默认 `true`，遵循 glTF 规范“缺失法线按平面法线处理”：
    `normalMode: "flat"`（默认）为每个三角面计算单位面法线（退化面回退 `[0,0,1]`），并把索引共享
    几何展开为非索引（每面 3 顶点、`mode` 归一化为 TRIANGLES、索引为顺序数组），同步复制
    POSITION/TEXCOORD_n/COLOR_0/colorAlphas/JOINTS/WEIGHTS/morph 增量（POSITION/NORMAL/TANGENT）；
    `normalMode: "smooth"` 为面积加权顶点法线（不改变顶点数/索引，退化顶点回退 `[0,0,1]`）。
    缺失属性在 `mesh.normalsGenerated` / `mesh.tangentsGenerated` 标记，累计计数写入
    `metadata.generatedAttributes { normals, tangents, generateNormals, normalMode, generateTangents }`。
  - `generateTangents` 默认 `false`（保持源数据字节级不变）；开启后在 TANGENT 缺失、存在法线
    （源或生成）与主 UV（`TEXCOORD_0`，否则编号最小的 UV 集）时，按 UV 面积加权的标准切线推导 +
    Gram-Schmidt 正交化生成单位切线，`w = sign(dot(cross(n,t), b))`，UV 退化时输出与法线正交的
    确定性单位备用切线（`w=+1`）。无 UV/无法线时保持缺失。无 NORMAL 且 `generateNormals:false`
    时不会凭空生成切线。
  - 平面法线展开会增加顶点数，因此 `maxTotalVertices`、`maxTotalTriangles` 与
    `maxTotalAttributeBytes` 均按展开后的有效顶点/属性字节预检并复核；预算错误同样包含 options 提示。
  - `generateNormals:false` 保持历史行为（缺失 NORMAL 输出 `undefined`；多 primitive 中部分缺失时
    缺失槽位填零）。

## 场景、节点与可见性

- 节点变换：`matrix`（glTF 列主序 16 元素直接作为行向量矩阵，平移位于 12..14）或 TRS
  （`trsMat4`：S*R*T）；同一节点同时给 matrix 与 TRS 抛错。
- 校验 children 索引、重复子节点、多父节点、层级循环、节点 mesh/skin 索引范围。
- 所有 glTF 节点都生成 `Model.nodes`（`id = String(nodeIndex)`，`gltfNodeIndex` 扩展字段，
  `parent` 为父节点索引或 -1，`localTransform`/`worldTransform` 为 16 float 行向量矩阵，
  `world = local * parentWorld`）；关节节点 `type = "Joint"` 并带 `jointIndex`；带 mesh 的节点
  `type = "Mesh"` 并设置 `meshIndex` 与 `meshWorldTransform`。
- 默认场景：`options.scene`（索引或名称）优先；否则 glTF `scene`；否则 `scenes[0]`；
  无 `scenes` 时遍历所有无父节点的根。选中场景根用迭代 DFS 前序遍历。
- 选中场景可达且带 mesh 的节点按场景遍历顺序实例化；未选中场景中节点的 mesh 不实例化，
  其索引记录在 `metadata.uninstantiatedMeshIndices`，相关节点在 `metadata.nonSceneNodeIndices`
  （节点仍在 `Model.nodes` 中，保留 world 变换，供骨骼/动画使用）。
- 完全未被任何节点引用的 glTF mesh 仍会加载：追加合成根 `SceneNode`（`id = "mesh:<i>"`、
  `orphan = true`、世界矩阵为单位阵），确保所有几何都有访问路径；其索引见 `metadata.orphanMeshIndices`。
- **蒙皮网格不烘焙节点世界变换**（glTF 顶点保持在 mesh/skin 绑定空间）：
  `SceneNode.worldTransform` 仍为节点世界矩阵，`meshWorldTransform` 为单位矩阵，`mesh.skin` 提供关节映射。
- **EXT_mesh_gpu_instancing**（支持 used / required，写入 `extensionsRequired` 时也完整解析）：
  - 解析 `node.extensions.EXT_mesh_gpu_instancing.attributes` 的 `TRANSLATION`（VEC3）、`ROTATION`
    （VEC4 四元数）、`SCALE`（VEC3）accessor（FLOAT 或归一化整数量化；稀疏/交错/归一化/
    EXT_meshopt_compression 压缩流等均由 `GLTFAccessorReader` 读取），要求全部实例属性 `count` 一致且 ≥1、
    数值有限、四元数长度非 0（自动归一化）；缺失语义使用默认 T=(0,0,0)/R=(0,0,0,1)/S=(1,1,1)。
    `_` 前缀的自定义实例属性（如 `_ID`）允许并记录在 metadata（仅保留 accessor 索引，不解析数值）；
    未知非 `_` 语义、无 mesh 的节点、类型/count 不匹配等抛明确错误。
  - 输出契约：**host 节点保留在 `Model.nodes[nodeIndex]`**（parent/children/动画目标身份不变），
    `type` 变为 `"Node"`（若同时是相机节点则为 `"Camera"`），不直接持有 `meshIndex`，附带
    `instanced: true`、`instanceCount`、`instanceNodes`（实例节点索引数组）、`instanceMeshes`
    （输出 mesh 索引数组）。每个实例**追加**一个独立 `SceneNode` 到 `Model.nodes` 末尾：
    `id = "<nodeIndex>:instance:<k>"`、`name = "<nodeName>_instance_<k>"`、`parent = nodeIndex`、
    `type = "Mesh"`、`localTransform = 实例 TRS`、`worldTransform = 实例 TRS * host.world`
    （行向量，实例变换先应用）、`meshIndex` 指向独立克隆的 `Model.meshes` 实例、
    `gltfNodeIndex = <nodeIndex>`、`instanceOf`、`instanceIndex`、`instanceCount`、`gltfMeshIndex`、
    可选 `gltfSkinIndex`，并复制 host 的 `extensions`/XMP 载荷（深拷贝）。
  - 静态实例网格各自克隆并烘焙 `worldTransform`（法线逆转置、切线 w/镜像绕序处理同普通节点）；
    蒙皮网格不烘焙实例/节点变换（顶点保持绑定空间，`meshWorldTransform` 为单位矩阵），每个实例
    拥有独立 `mesh.skin`（全局骨骼槽位一致）。`morph` 节点权重、multi-primitive、材质变体等
    与普通网格一致。
  - 预算：实例数按 `count` 计入 `maxTotalVertices`/`maxTotalTriangles`/`maxTotalAttributeBytes`
    并共享同一模板缓存（模板只解析一次，实例克隆各自计数）；超限抛错并提示 options。
  - `metadata.instancing = { extension: "EXT_mesh_gpu_instancing", groups: [{ nodeIndex, nodeName,
    gltfMeshIndex, gltfSkinIndex?, instanceCount, outputNodeIndices, outputMeshIndices,
    customAttributes? }] }`；`metadata.counts.instances` 为实例总数（未选中场景中的节点只校验
    accessor，不实例化 mesh，沿用原有未实例化语义）。
- **glTF 相机**：`cameras` 解析到 `model.cameras`（与 `cameras` 数组同序）：
  - perspective：`type="Perspective"`、`projectionType="perspective"`、`fieldOfView`/`fieldOfViewY`（`yfov` 弧度转度）、
    `nearPlane=znear`、可选 `farPlane=zfar` / `aspectRatio`，并保留原始 `yfov`/`znear`/`zfar`/`aspectRatio`。
  - orthographic：`type="Orthographic"`、`projectionType="orthographic"`、`xmag`/`ymag`/`orthographicSize=ymag`、
    `nearPlane`/`farPlane`、`aspectRatio=xmag/ymag`。
  - 首个引用节点写入 `camera.nodeIndex` 与 `camera.worldTransform`（Matrix，行主序），全部引用节点写入
    `camera.nodeIndices`；`SceneNode.cameraIndex` 指向 `model.cameras` 索引，纯相机节点 `type="Camera"`
    （同时带 mesh 的节点保持 `type="Mesh"`），并保留 `gltfCameraIndex`。
  - 未知相机类型、缺失/非正 `yfov`/`znear`/`xmag`/`ymag`、`zfar <= znear` 或
    非法节点 `camera` 索引均抛错。

## 材质、纹理与扩展

- PBR 写入现有字段：`diffuse=Vector3(baseColorFactor.rgb)`、`opacity=baseColorFactor.a`、
  `metallic`（默认 1）、`roughness`（默认 1）、`emissive=Vector3(emissiveFactor)`、
  `emissiveFactor=emissive_strength`（默认 1）、`normalMap`、`aoMap`、`diffuseMap`、
  `roughnessMap`/`metallicMap`/`metalnessMap`、`emissiveMap`、`materials[name].textures`。
  扩展字段：`baseColorFactor`、`metallicFactor`、`roughnessFactor`、`emissiveStrength`、
  `emissiveFactorRGB`、`alphaMode`（默认 OPAQUE）、`alphaCutoff`（默认 0.5）、`doubleSided`
  （默认 false）、`extensions`（原始材质扩展浅拷贝）、`unlit`/`shadingModel="unlit"`（KHR_materials_unlit）、
  `ior`、`clearcoat`/`clearcoatRoughness`、`sheen`、`anisotropy`/`anisotropyRotation`、
  `transmissionFactor`、`specularFactor` 等常见扩展元数据。
- TextureMap：
  - `file`：外部 image URI 原样保留；bufferView/data URI 使用 image.name（无扩展名时按 mime 补扩展）
    或 `embedded_image_<i>.<ext>` 作为说明性名称。
  - `embeddedContent`：bufferView 与 data URI 图像字节（Uint8Array）。
  - 外部 image：字节由资源加载器实际加载并放在扩展字段 `externalContent`（同时保留 `file` 原路径、
    `resolvedUri`；`embeddedContent` 保持 undefined）。
  - `uvSet = "TEXCOORD_<texCoord>"`、`texCoord`；`wrapModeU/V` 字符串
    （Repeat/ClampToEdge/MirroredRepeat）与 `wrapS/wrapT`、`minFilter/magFilter`、`sampler`、
    `options.wrapS/wrapT/minFilter/magFilter/colorspace`、`samplerIndex`、`textureIndex`、`imageIndex`。
  - `normalTexture.scale` → `normalMap.scale`；`occlusionTexture.strength` → `aoMap.strength`。
  - **图像像素解码**（`decodeImages` 默认 `true`，仅在纹理被材质引用时按 image 索引解码一次并缓存）：
    对 PNG/JPEG/WebP/KTX2(Basis)/BMP/GIF(首帧) 解码为 RGBA8，写入
    `TextureMap.decodedImage` 与同引用别名 `TextureMap.imageData`：
    `{ width, height, channels: 4, data: Uint8Array, mimeType, format: "rgba8", hasAlpha, ktx2?,
    transcodedFrom?, pngBitDepth?, pngColorType?, pngInterlaced?, webpLossless?, gifFrameCount? }`。
    原始字节（`embeddedContent`/`externalContent`）、`file`、`mimeType` 等始终保留；声明 MIME 与
    magic 不一致时以实际内容为准（`decodedImage.mimeType` 为归一化源 MIME）。
    `decodeImages:false` 跳过像素解码，但仍尽力解析 KTX2 容器元数据到 `TextureMap.ktx2`。
    `load()` 的原生异步路径会保留 PNG 位深/颜色类型/隔行、GIF 帧数、WebP 无损标记等文件头元数据，
    生成的 `DecodedImage` 字段与同步解码器一致；原生路径失败时自动用同步解码器重试并沿用其错误记录策略。
  - `TextureMap.ktx2`：KTX2 元数据 `{ vkFormat, typeSize, width, height, depth, layerCount, faceCount,
    levelCount, supercompressionScheme, levels, colorModel?, colorPrimaries?, transferFunction?,
    dfdFlags?, etc1s, uastc, basis, keyValues? }`；Basis 转码成功时为转码后实际参数
    （`transcodedFrom: "ETC1S" | "UASTC"`，`transcoderFormat: "RGBA32"`）。
  - **损坏图像契约**：默认（`strictImageDecode:false`）不中断解析——保留原始字节，在
    `TextureMap.decodeError` 记录原因，并追加 `metadata.imageDecodeErrors[{ imageIndex, file,
    mimeType?, message }]`；`strictImageDecode:true` 时抛 `GLTFLoader: image[i]: 图像解码失败...`。
    像素预算超限（`maxDecodedImagePixels` / `maxTotalDecodedImagePixels`）始终抛错，与 strict 无关。
    SVG（`image/svg+xml`）为矢量格式不栅格化：`TextureMap.imageDecodeSkipped = true`，不算解码错误。
    元数据汇总：`metadata.images = { decodedCount, decodedPixels, entries[] }`、
    `metadata.counts.decodedImages/imageDecodeErrors`。
  - `KHR_texture_transform`：保留 `extensions`、`transform` 对象，并映射 `translation`、`scaling`、
    `rotation` 与覆盖后的 `texCoord`/`uvSet`。
  - 纹理图像源选择：`KHR_texture_basisu` / `EXT_texture_webp` 声明的 source 始终校验；
    不在 `extensionsRequired` 时优先 core `source`，其次 `KHR_texture_basisu.source`，再其次
    `EXT_texture_webp.source`；required 时强制使用对应扩展 source（缺失抛错）。
    `textureSource` 记录 `"core"` / `"KHR_texture_basisu"` / `"EXT_texture_webp"`；
    basisu 图像要求 `image/ktx2`、webp 图像要求 `image/webp`（已声明/推导的 MIME 不匹配即抛错）。
    图像 `bufferView` 必须声明非空 `mimeType`；data URI 仍按 MIME 解码。
- 支持并要求列表内扩展的必需声明：KHR_materials_unlit、KHR_materials_emissive_strength、
  KHR_materials_clearcoat、KHR_materials_sheen、KHR_materials_anisotropy、KHR_materials_ior、
  KHR_materials_specular、KHR_materials_transmission、KHR_materials_volume、
  KHR_materials_iridescence、KHR_materials_dispersion、KHR_materials_diffuse_transmission、
  KHR_materials_pbrSpecularGlossiness、KHR_texture_transform、KHR_lights_punctual、
  KHR_mesh_quantization、EXT_texture_webp、KHR_texture_basisu、KHR_materials_variants、
  EXT_meshopt_compression、KHR_draco_mesh_compression、EXT_mesh_gpu_instancing、
  KHR_animation_pointer、KHR_xmp_json_ld（详见对应章节）。
  未知必需扩展仍按规范抛错（客户端不支持 required 扩展时不应继续加载）；used-only 的未知扩展保留
  原始 extension 元数据、不改变核心语义。
- 常见材质扩展参数（均校验类型/有限数值，并写入材质对象）：
  - `KHR_materials_sheen`：`sheenColorFactor`、`sheenRoughnessFactor`（`sheen` 同值）、
    `sheenColorMap`（`sheenMap` 同引用）、`sheenRoughnessMap`。
  - `KHR_materials_volume`：`thicknessFactor`、`attenuationDistance`（>0）、`attenuationColor`、`thicknessMap`。
  - `KHR_materials_iridescence`：`iridescenceFactor`、`iridescenceIor`、`iridescenceThicknessMinimum/Maximum`、
    `iridescenceMap`、`iridescenceThicknessMap`。
  - `KHR_materials_dispersion`：`dispersion`。
  - `KHR_materials_diffuse_transmission`：`diffuseTransmissionFactor`、`diffuseTransmissionColorFactor`、
    `diffuseTransmissionMap`、`diffuseTransmissionColorMap`。
  - `KHR_materials_pbrSpecularGlossiness`：`diffuseFactor`（覆盖 `diffuse`/`opacity`）、`specularFactor`、
    `glossinessFactor`（`roughness=1-glossiness`）、`specularGlossinessMap`，以及 fallback `diffuseMap`。
  - clearcoat/specular/transmission/ior/anisotropy/emissive_strength/unlit/texture_transform 参数见上。
- `KHR_lights_punctual`：
  - 解析顶层 `extensions.KHR_lights_punctual.lights` 为 `model.lights`：`type` 为
    `Directional` / `Point` / `Spot`，`color`（Vector3，默认 `[1,1,1]`）、`intensity`（默认 1）、
    可选 `range`、`extras`；spot 的 `innerConeAngle`/`outerConeAngle` 从弧度转换为度后写入
    `innerConeAngle`/`coneAngle`。
  - 节点 `extensions.KHR_lights_punctual.light` 指向的灯：在首个引用节点上写
    `SceneNode.lightIndex`、`light.nodeIndex` 与 `light.worldTransform`（节点世界矩阵，Matrix，
    行主序；未附加灯无 worldTransform/nodeIndex）。
  - 节点原始 `extensions` 保留到 `SceneNode.extensions`；顶层原始 `extensions` 保留到
    `metadata.extensions`。
  - 校验：引用的顶层灯光定义缺失、灯索引越界、未知灯类型、负颜色/强度、非正 range、
    spot 角度不满足 `0 <= innerConeAngle < outerConeAngle <= PI/2` 均抛错。
- `KHR_materials_variants`（支持 required；默认使用 primitive.material，可按选项切换）：
  - 顶层 variants 保留在 `metadata.extensions.KHR_materials_variants.variants`；
  - primitive 的 mappings 保留在 `mesh.primitiveInfos[].extensions.KHR_materials_variants.mappings`；
  - mesh 级 extensions 保留在 `mesh.extensions`；实例化后这些扩展载荷递归深拷贝，互不污染。
  - `options.variant`（索引或名称；别名 `materialVariant` / `materialsVariant` / `materialsVariants`）选择变体：对每个
    primitive，若 mappings 中包含所选变体则使用该 mapping 的 material，否则回退 `primitive.material`；
    结果写入 face/line/point 材质与 `primitiveInfos[].material`。
    `metadata.materialVariant = {index,name} | null`，`metadata.variants` / `metadata.materialsVariants`
    提供变体列表与选中索引/名称。
  - 校验：变体名非空且不重复、mapping 的 variants 非空/索引合法且同一 primitive 内不重复、
    material 索引合法、顶层 variants 定义缺失或 required 但缺少定义均抛错；未指定 variant 时仍强制校验 mappings。
- 几何压缩：
  - **EXT_meshopt_compression**（纯 TypeScript 解码器 `meshopt-decoder.ts`，MIT，见
    `THIRD_PARTY_NOTICES.md`）：
    - 实现 range-coded 属性位流 v0/v1（含控制模式/通道模式）、三角形索引位流与索引序列位流，
      以及 `OCTAHEDRAL`（8/16-bit）、`QUATERNION`、`EXPONENTIAL`、`COLOR`（8/16-bit）过滤器和 `NONE`。
      EXT 规范定义的 `mode` 为 `ATTRIBUTES` / `TRIANGLES` / `INDICES`；`QUADS` 不属于该扩展位流模式，
      传入时明确报错；`BYTE`/`INT` 的归一化由 accessor 的 `normalized` 与 `KHR_mesh_quantization`
      在 accessor 读取层完成（不是 meshopt 位流 filter）。
    - 校验 `buffer/byteOffset/byteLength/byteStride/count/mode/filter`、父 bufferView 的
      `byteLength == count*byteStride` 及 `byteStride` 一致性；解码后若父 view 为占位 fallback
      （无 URI buffer），不分配未压缩表，直接把解压字节作为 bufferView 内容。
    - 回退语义：`extensionsRequired` 含本扩展时始终解码压缩流（即使同时存在 fallback）；
      非 required 且父 bufferView 存在可用未压缩字节时优先使用 fallback，否则直接解码。
      支持 sparse overlay、交错/归一化/量化 accessor；`metadata.compression.meshoptDecodedBufferViews`
      记录实际解码的 view，`mesh.compressionExtensions` 记录所用压缩扩展。
    - 截断/损坏/头字节非法/长度不符/非法 filter-stride 组合抛带 bufferView 上下文的错误；
      解压前后受 `maxMeshoptDecodedBytes`、`maxTotalMeshoptDecodedBytes` 与所有几何预算约束。
  - **KHR_draco_mesh_compression**（vendored 同步 Draco 1.5.x `draco_decoder_gltf` wasm2js，
    Apache-2.0，见 `vendor/draco_decoder.js`、`vendor/draco-LICENSE.txt`）：
    - 完整支持 `extensions.KHR_draco_mesh_compression` 的 `bufferView` + `attributes` uniqueId 映射：
      按 glTF accessor 的 componentType/normalized/type/count 请求 Draco 解码，支持
      POSITION/NORMAL/TANGENT/TEXCOORD_n/COLOR_n/JOINTS_n/WEIGHTS_n 及泛型映射属性；
      indices 以 Uint32 读出并按原 primitive 的拓扑模式（TRIANGLES 或 TRIANGLE_STRIP 转为三角列表）输出；
      未被 extension attributes 列出的属性仍按普通 accessor 读取（含 morph targets）。
    - `extensionsRequired` 时始终解码且忽略 accessor 的未压缩 bufferView/byteOffset；
      非 required 且 extension 映射的 accessor 与 index accessor 均有 fallback 数据时使用 fallback
      并标记 `mesh.compressionFallback = "KHR_draco_mesh_compression"`，否则解码压缩流。
      成功解码时 `mesh.compression = "KHR_draco_mesh_compression"`（并出现在 `compressionExtensions`）。
    - 校验 bufferView/uniqueId/顶点数/分量数/索引数/映射属性缺失；只支持规范允许的三角网格
      （TRIANGLES/TRIANGLE_STRIP，点云/线模式明确报错），损坏或截断流传入 vendored decoder 后抛
      `Draco 解码失败: ...`。解压后的顶点/三角形/UV/属性预算按普通几何相同路径强制。
  - `KHR_animation_pointer`、`EXT_mesh_gpu_instancing`、`KHR_xmp_json_ld` 已列入支持列表并完整实现
    （见场景、动画、XMP 章节）；其余未列入支持列表的扩展仅在 required 时抛错，used-only 时保留原始
    extension 元数据、不改变核心几何。

## 图像解码与压缩纹理转码

- **PNG**（`png-decoder.ts`，纯 TS 同步）：全部颜色类型 0/2/3/4/6、位深 1/2/4/8/16、5 种扫描线滤波、
  Adam7 隔行、PLTE 调色板、tRNS（灰度/RGB 透明色与调色板 alpha）、CRC-32 严格校验、未知关键块报错，
  输出 RGBA8（16-bit 取高 8 位，低位深按规范缩放）。
- **JPEG**（共享 `src/utils/jpeg.ts`，`vendor/jpeg.ts` 为兼容 re-export；vendored jpeg-js 0.4.4）：baseline 与 progressive、灰度/YCbCr、RGBA8 输出；
  带 `maxResolutionInMP`/`maxMemoryUsageInMB` 限制。整数 IDCT 与 libjpeg 存在 ≤11 量级的舍入差
  （测试用最大/均值误差容差验证）。
- **WebP**（`vendor/webp_dec.js/.wasm`，Squoosh libwebp；同步 wasm 实例化）：VP8 有损、VP8L 无损、
  ALPH alpha、VP8X 容器与动图首帧，输出 RGBA8；解码前依据 RIFF/VP8X/VP8/VP8L 头做像素预算校验。
- **KTX2**（`ktx2-decoder.ts`）：自行解析头部/level index/DFD 基础描述/KVD 字符串（`KTXwriter` 等）。
  - `KHR_texture_basisu`（vkFormat=0，Basis Universal）：vendored `basis_transcoder.wasm`（three.js r170
    分发，同步实例化）转码为 `cTFRGBA32`，覆盖 **BasisLZ ETC1S**（supercompressionScheme=1）与
    **UASTC**（含 Zstandard supercompression=2，由转码器内置支持）；输出 level 0 / layer 0 / face 0
    作为主图像，并回填 levels/layers/faces/hasAlpha/ETC1S/UASTC 等元数据。
  - 未压缩 KTX2（vkFormat≠0）：支持 R8/RG8/RGB8/RGBA8/BGRA8（含 sRGB 变体，vkFormat 9/15/16/22/23/29/
    37/43/44/50）、RGBA16F(97)、RGBA32F(109)；supercompressionScheme=0（无压缩）与 2（Zstandard，
    vendored fzstd 纯 JS 解压）；单 layer/单 face/2D 限定。其余 vkFormat、3D 纹理、多 layer 或 cubemap
    的未压缩 KTX2 明确报错。
- **BMP**（24/32-bit 未压缩与 32-bit BI_BITFIELDS、1/4/8-bit 调色板、上下行序）与 **GIF**
  （GIF87a/89a 首帧：全局/局部调色板、透明色、隔行帧、LZW；动图仅首帧）同步解码。
- **SVG** 为矢量图，不做栅格化（保留字节并在 TextureMap 标记 `imageDecodeSkipped`；栅格化属渲染器职责）。
- 所有解码器为同步、浏览器/Node 中立、无新增 npm 运行时依赖；vendored 组件与许可证见
  `THIRD_PARTY_NOTICES.md` 与 `vendor/LICENSE-*`。

## 蒙皮

- 校验 `skin.joints` 非空/不重复/节点索引合法；`inverseBindMatrices` 可选（缺失按单位矩阵），
  存在时必须为 MAT4 且 count ≥ 关节数、数值有限。
- 全局骨骼表按 **`(joint node index, inverseBindMatrices)` 组合**分配槽位：多个 skin 共享同一
  joint node 但 IBM 不同时，各组合占独立全局槽位，IBM 不同不会复用；同一 joint node 的 IBM
  逐元素相等（容差 1e-6）时复用已有槽位。
  `skinningData` 包含 `bindPose`（每关节局部绑定矩阵，行向量）、`inverseBindPose`（glTF IBM
  按列主序数组直接作为行向量矩阵）、`skeletonHierarchy`（父关节的全局槽位索引或 -1）、
  `boneNames`、`animationClips`；以上数组均按全局槽位排列。
- **多槽位节点的完整表达**：`Model.nodes`/`SceneNode` 对关节节点同时提供旧字段
  `jointIndex`（最小全局槽位，保持兼容）与 `jointIndices`（该节点占据的全部全局槽位，升序数组；
  非关节节点为 `undefined`）。`metadata.skins[]` 给出每个 skin 的 `joints`/`localToGlobal`；
  `metadata.jointSlots[]` 给出每槽位的 `{ slot, nodeIndex, nodeName, skins, parentSlot,
  parentNodeIndex }`。
- **`skeletonHierarchy` 父槽位选择规则**：从槽位 `g` 的关节节点沿节点父链找到最近祖先关节节点 `a`；
  在共享槽位 `g` 的 skin 集合（按 skin 索引升序）中，取第一个同时包含 `a` 的 skin，并使用该 skin
  的 `localToGlobal` 中 `a` 对应的槽位作为父槽位（保证同一 skin 内父子关系/IK 链/IBM 自洽——
  例如 skin2 复用 skin1 的 root 槽位时，skin2 的 child 指向 rootB 而非首个 rootA 槽位）；若没有任何
  共享 skin 同时包含 `a`，回退为 `a` 的首个全局槽位。`JointInfo.parent` 与 `skeletonHierarchy`
  使用同一结果，`bindPose` 局部绑定矩阵仍由节点世界矩阵相对祖先节点世界矩阵求得。
  `mesh.skin.joints` 始终是全部全局槽位的 `JointInfo` 副本（含上述 parent/transform/IBM）。
- 图元支持 JOINTS_0/WEIGHTS_0 以及 JOINTS_n/WEIGHTS_n：支持 n=0 起的连续或稀疏编号，必须成对出现；
  合并全部 4 分量组并逐顶点归一化，保留全部影响（不截断为 4 个）；拒绝负权重、非有限值、
  权重和为 0、非无符号整数 JOINTS、以及与 `skin.joints` 越界的关节索引。
- `mesh.skin = { joints: JointInfo[], jointOffsets, jointIndices, jointWeights }`，
  `jointOffsets` 长度 = 顶点数+1。
  **`mesh.skin.joints` 是全局骨骼表副本**（顺序/内容与 `skinningData` / `boneNames` 一致，
  包含所有 skin 分配的全局槽位，而不只是当前 skin 的局部关节列表）；`jointIndices` 已通过
  当前 skin 的 local→global 映射转换为全局索引，与 `skinningData.inverseBindPose` 和
  `mesh.skin.joints` 的对应槽位一致（例如同一 joint node 的 IBM -1 与 -2 分为两个全局槽位，
  meshA 的 jointIndices 指向 IBM -1 槽位，meshB 指向 IBM -2 槽位，而相同 IBM 的 skin 复用槽位）。
- 节点使用 skin 但其 mesh 图元缺少 JOINTS/WEIGHTS 时抛错。

## 动画

- 支持 channel target.path：`translation`、`rotation`、`scale`、`weights`；
  sampler 插值：`LINEAR`（默认）、`STEP`、`CUBICSPLINE`。
- 按目标节点合并其所有通道（含 TRS 与 weights）的时间线为排序去重后的并集；某通道在并集时间外
  按 glTF 语义钳制首/尾值，短通道保持末值。
- **精确通道轨道（供 AnimationSampler 按原插值模式求值）**：
  - `clip.boneTracks: AnimationBoneTrack[]`：`{ boneIndex, restTranslation, restRotation, restScale,
    translation?, rotation?, scale? }`；`boneIndex` 为全局骨骼槽位索引。
  - `clip.nodeTracks: AnimationNodeTrack[]`：`{ nodeIndex, nodeId, restTranslation, restRotation,
    restScale, translation?, rotation?, scale? }`，覆盖所有有 TRS 动画通道的节点（包括关节节点）。
  - 每个通道为 `AnimationChannelData = { times: Float32Array, values: Float32Array,
    componentCount, interpolation }`，`values` 保持源布局（CUBICSPLINE 为 `[inTangent, value,
    outTangent] * keyCount`）；rest 分量来自节点 TRS 或 matrix 分解结果。
  - 同一 joint node 因不同 IBM 占多个全局骨骼槽位时，每个槽位都会生成 `boneTracks` 与
    `keyframes`（重复槽位的动画完整覆盖）。
- 关节节点输出 `clip.keyframes: { boneIndex, time, transform }`（boneIndex 为全局骨骼索引）；
  非关节节点输出 `clip.nodeKeyframes: { nodeIndex, nodeId, time, transform }`；
  `transform` 为 Float32Array(16) 行向量局部矩阵（S*R*T，未动画分量用节点 rest TRS/分解值，
  支持 matrix 节点的 TRS 分解回退）。这些烘焙字段（以及 weights、属性轨道的 `keyframes`）
  继续作为可枚举属性保留以向后兼容线性采样，但改为**首次读取时惰性生成**（解析期只登记来源，
  不合并时间线、不逐帧采样）；`AnimationSampler` 仅使用 `boneTracks`/`nodeTracks`/`channelData`
  时不会触发旧式关键帧烘焙。
- 精确求值 API（`AnimationSampler`）：
  - `sample(time, loop)` 对存在 `boneTracks` 的骨骼按原始通道精确插值；`sampleNode(nodeIndex,
    time, loop)` 采样非骨骼/节点轨道（不存在返回 undefined）；`sampleAllNodes(time, loop)`
    返回所有 nodeTracks；`sampleMorphWeight(track, time, loop)` 优先用 `track.channelData` 精确采样。
  - LINEAR/STEP/CUBICSPLINE 在任意时间点（如 0.25/0.5）保持源语义：STEP 区间内保持前一关键帧，
    但首帧时刻（`t = first` 或 `t = duration` 回绕到首帧）返回首帧值；CUBICSPLINE 按区间 `dt`
    做 Hermite；LINEAR 旋转使用最短弧 slerp；STEP/CUBIC 旋转输出也归一化，零长度回退单位四元数。
  - 循环模式按 `clip.duration` 取模并支持尾→首 wrap 区间（包括 CUBICSPLINE 的 wrap `dt`）；
    非循环模式钳制到首/尾值；重复时间（loader 允许非递减）采样保持有限值。
- 旋转：LINEAR 使用最短弧 slerp，STEP 归一化保持，CUBICSPLINE 按分量 Hermite 后归一化；
  所有输出四元数均归一化，零长度回退单位四元数。
- CUBICSPLINE 输出布局 `[inTangent, value, outTangent] * keyCount`，
  Hermite 使用区间时长 `dt` 缩放切线（`h00 v0 + h10 dt b0 + h01 v1 + h11 dt a1`）。
- weights 通道：输出 SCALAR，元素数 = inputCount × morphTargetCount × (3 if CUBICSPLINE)；
  生成每个 morph target 一条 `morphWeightTracks`：
  `{ channelId: "<nodeIndex>:weights:<targetIndex>", channel: targetName ?? "target_<i>",
  keyframes: [{time, weight}], channelData }`，并附 `nodeIndex`/`targetIndex`/`meshIndex`/
  `gltfMeshIndex`/`meshName` 扩展字段；`channelData` 是该 target 的单分量通道
  （`componentCount = 1`，保留 `STEP`/`CUBICSPLINE` 精确语义）；权重不钳制到 0..1（保持 glTF 数据）。
- `morphWeightTracks[].meshIndex` 指向输出 `Model.meshes` 索引（按场景遍历/实例化顺序；
  场景重排或共享 mesh 多实例时，各节点轨道指向各自实例化输出 mesh），`gltfMeshIndex` 保留源
  glTF mesh 索引；未被场景实例化的节点只设置 `gltfMeshIndex`（`meshIndex` 为 undefined）。
- `clip.duration` = 该动画全部有效通道输入时间的最大值（秒）；`clip.name` 取动画名或 `Animation_<i>`，
  重名自动追加 `_2`、`_3`...
- `model.animationClips` 在存在动画片段时设置；`model.skinningData.animationClips` 与
  `model.animationClips` 指向同一字典（有 skin 时即使为空也有 `{}`）。
- **KHR_animation_pointer**（支持 used / required；`target.path="pointer"`，指针位于
  `target.extensions.KHR_animation_pointer.pointer`，兼容 channel 级同名字段；`target.node` 不得与
  pointer 同时出现）：
  - RFC 6901 JSON Pointer 完整解析（`~1`→`/`、`~0`→`~`，非法转义/缺前导 `/`/非法数组索引报错）。
  - 支持目标（与 glTF 2.0 Asset Object Model 对齐）：`/nodes/{i}/translation|rotation|scale`
    （节点使用静态 matrix 时 rotation/scale 按规范未定义并报错）、`/nodes/{i}/weights`（数组，
    SCALAR × morph target 数）与 `/nodes/{i}/weights/{j}`（单目标 SCALAR）；
    `/materials/{i}/alphaCutoff|emissiveFactor|normalTexture/scale|occlusionTexture/strength`、
    `/materials/{i}/pbrMetallicRoughness/{baseColorFactor|metallicFactor|roughnessFactor}`；
    `KHR_texture_transform` 的 `offset`/`rotation`/`scale`（核心 textureInfo 以及材质扩展
    textureInfo 下，要求扩展对象显式存在）；材质扩展数值参数（clearcoat/sheen/anisotropy/ior/
    specular/transmission/volume/iridescence/dispersion/emissive_strength/diffuse_transmission/
    pbrSpecularGlossiness）；`/cameras/{i}/perspective/{aspectRatio,yfov,zfar,znear}` 与
    `/cameras/{i}/orthographic/{xmag,ymag,zfar,znear}`（无默认值的 aspectRatio/zfar 必须显式存在）；
    `/extensions/KHR_lights_punctual/lights/{i}/{color,intensity,range,spot/innerConeAngle,
    spot/outerConeAngle}`；任意 `extras` 下的应用自定义数值/数组属性（类型由 output accessor 推导）。
    未知/只读目标（如 matrix、`.length`、`/meshes/{i}/weights`）、未定义/越界指针、类型或组件数
    不匹配、同一动画内重复/重叠目标（含 pointer 与 core 通道指向同一节点属性、weights 数组与其
    元素重叠）均抛明确错误。
  - 节点 TRS / weights 指针通道并入既有 `nodeTracks`/`boneTracks`/`nodeKeyframes`/`keyframes`/
    `morphWeightTracks` 管线（`AnimationSampler` 可直接采样；单权重元素通道生成单分量
    `channelData`，`meshIndex`/`meshIndices` 指向输出 mesh 实例）。
  - 每个 pointer 通道同时生成 `clip.propertyTracks: GltfPropertyTrack[]`：在通用
    `PropertyAnimationTrack` 字段（`targetId`/`targetName`/`property`/`keyframes[{time,value[]}]`）
    之上扩展 `pointer`、`targetType`（`nodeTRS`/`nodeWeights`/`nodeWeightElement`/`material`/
    `camera`/`light`/`extras`）、`targetKind`、`outputType`、`componentCount`、`times`、`values`、
    `interpolation`、`duration`、`isQuaternion`、`channelData`（与 `AnimationChannelData` 兼容，
    保留 STEP/CUBICSPLINE 精确语义）、`nodeIndex`/`materialIndex`/`cameraIndex`/`lightIndex`/
    `targetIndex`/`staticValue`/`weightTargetCount` 等。
  - 采样：导出 `sampleGltfPropertyTrack(track, time, loop = false)`，与 `AnimationSampler` 语义一致
    （LINEAR/STEP/CUBICSPLINE、四元数最短弧 slerp + 归一化、首尾钳制、`loop` 按 `track.duration`
    取模回绕、重复时间安全）。
  - `metadata.animationPointers = { extension: "KHR_animation_pointer", count, channels: [{ animation,
    animationIndex, channel, pointer, targetType, property, outputType, componentCount, interpolation,
    nodeIndex?/materialIndex?/cameraIndex?/lightIndex?/targetIndex? }] }`。
  - 注：`KHR_animation_pointer` 仅描述“动画数据如何指向属性”，不提供加载后运行时修改能力；消费端按
    `propertyTracks` 采样或应用动画。旧的“未支持时跳过”行为已移除：缺扩展对象的 path="pointer" 报错。

## KHR_xmp_json_ld 元数据

- 解析顶层 `extensions.KHR_xmp_json_ld.packets`（对象数组，深拷贝保留），校验
  `asset` / `scene` / `node` / `mesh` / `material` / `image` / `animation` 上的
  `extensions.KHR_xmp_json_ld.packet` 索引（非负整数且在范围内，否则抛错）；支持 required 声明
  （required 但缺顶层扩展定义时报错）。
- 输出：`metadata.xmp = { extension, packets, references: [{ collection, index, packet, name? }],
  assetPacketIndex?, asset?, scenePacketIndex?, scene? }`（`collection` 为 `asset` 或 glTF 顶层数组名
  `scenes`/`nodes`/`meshes`/`materials`/`images`/`animations`）。对象级载荷：`SceneNode.xmpPacketIndex`
  与 `xmp`、`Material.xmp*`、`Mesh.xmp*`（实例克隆深拷贝）、`TextureMap.xmp*`（按 image）、
  `AnimationClip.xmp*`（按 animation）。实例化节点的 xmp 会复制到各实例节点。

## 规范边界与渲染器职责（非加载器缺口）

- **KHR_lights_punctual**：规范定义的全部字段（directional/point/spot 的颜色、强度、范围、聚光
  内外角、extras、节点世界矩阵）均已解析到 `model.lights`/`SceneNode.lightIndex`；光照/阴影计算与
  物理衰减曲线属于渲染器职责（扩展本身未定义额外衰减参数）。
- **KHR_materials_variants**：一次 `parse` 对应一个变体选择（`options.variant`）；规范未定义运行时
  切换资源状态，切换时按选定变体重建/重新 parse 即可（`metadata.variants` 提供列表）。
- **几何压缩的规范边界**：EXT_meshopt_compression 只定义 `ATTRIBUTES/TRIANGLES/INDICES` 三种 mode
  （不存在标准 `QUADS` 位流，也未定义名为 `BYTE`/`INT` 的 meshopt filter；量化整数归一化由
  accessor `normalized`/KHR_mesh_quantization 处理）；KHR_draco_mesh_compression 规范仅允许三角网格，
  Draco 点云/线图元不属于该扩展支持范围。Draco 解码器为 three.js r170 分发的 wasm2js 同步构建
  （`draco_decoder_gltf` 1.5.x，Apache-2.0），在浏览器与 Node 中立同步可用；替换外部 `.wasm` 或
  worker 池属于集成/性能选项（不是 glTF 规范功能）。
- **EXT_mesh_gpu_instancing**：规范未定义逐实例材质/动画；`_` 前缀自定义实例属性只保留 accessor
  索引（`metadata.instancing.groups[].customAttributes`），数值解码由消费端按应用语义处理。
- **KHR_animation_pointer**：仅 Object Model 定义的可变属性（以及应用自定义 `extras`）可动画；
  其它路径明确报错。属性轨道数据由 `propertyTracks` 暴露，不自动回写加载后的静态 Model 字段。
- **未定义扩展**：不在支持列表中的扩展在 `extensionsRequired` 中按 glTF 规范抛错（不支持 required
  扩展的客户端不得继续）；仅出现在 `extensionsUsed` 时保留原始元数据、不改变核心行为。这不是功能
  缺口，而是规范要求；新增扩展需按扩展规范实现。

## 明确保留的范围边界（实现覆盖说明）

- **SVG 纹理**不做栅格化（保留原始字节并标记 `imageDecodeSkipped`）。
- **GIF/动图 WebP** 仅解码首帧（不合成动画帧序列）。
- **KTX2**：Basis 转码仅输出主图像（level 0 / layer 0 / face 0）的 RGBA8；元数据记录全部
  levels/layers/faces。非 Basis 的未压缩 KTX2 支持前述 vkFormat 列表、2D 单 layer/单 face 与
  scheme 0/2；3D 纹理、多 layer/cubemap 或其它 vkFormat 明确报错。KTX2 解码结果为 RGBA8，
  不输出 GPU 压缩纹理格式（BC/ETC/ASTC）。
- **图像大小/内存预算**默认值（单张 64 MP、累计 128 MP、零填充 accessor 512K 组件、总顶点
  4,000,000、总面/图元元素 2,000,000、UV 通道 8 套、输出属性数组累计 256 MiB、meshopt 单 view
  256 MiB / 累计 512 MiB）均可通过 `GLTFLoadOptions` 调高；超限错误包含对应 options 字段提示。
  属性字节预算为“输出 mesh 实例属性数组”的确定性估算，不含拓扑容器；极端模型（如 8 套 UV 满顶点）
  需同时调整 `maxTotalAttributeBytes` 或降低 `maxTotalVertices`/`maxUVSets`。默认
  `generateNormals:true` 的平面法线展开会增加顶点数，同样计入这些预算。

## 回归测试

`test/gltf-regression.mjs` 从 `../dist/index.js` 导入 `GLTFLoader` / `GLBLoader` / `AnimationSampler`，
覆盖真实 fixture（`triangle.gltf`、`triangle.glb`、`skinned_animated.glb`、由 glTF-Transform 生成的
`triangle_meshopt.glb` / `rich_meshopt.glb` / `triangle_draco.glb` / `rich_draco.glb`）以及内存构造夹具：
- 交错/归一化/稀疏 accessor、全部组件类型、全部 primitive 模式与多材质、TRS/matrix 层级烘焙、
镜像切线 w 翻转与绕序翻转后的 signed volume 一致性、实例化克隆（共享/空索引、uvSets 别名、
嵌套 extensions/primitiveInfos 独立性）、场景选择、morph targets 与 morphWeightTracks.meshIndex
（场景重排/共享 mesh 多实例/非场景节点）、多 skin 共享 joint 不同 IBM 的全局槽位映射与重复槽位动画、
多动画 LINEAR/STEP/CUBICSPLINE/权重轨道的精确 AnimationSampler 值（0.25/0.5、STEP 首帧/wrap、
CUBIC Hermite、四元数归一化、重复时间）、nodeTracks `sampleNode` 与 `sampleMorphWeight`、
外部资源/load/fetch/resourceLoader/baseUrl 与 AbortError 保留（主文件与外部预取）、
KHR_lights_punctual（属性/世界变换/lightIndex/扩展保留/错误）、KHR_materials_variants
（元数据保留、required、`options.variant` 及别名按索引/名称切换、默认材质回退与映射校验）、
glTF cameras（透视/正交投影、多节点引用、世界矩阵与非法参数校验）、
材质扩展完整参数与纹理 source 选择（core/basisu/webp、required 优先级与 MIME 校验）、
EXT_meshopt_compression（真实 GLB、全部 mode/filter 参考向量、v0/v1、fallback 优先/required 强制解码/
无 fallback 解码、稀疏 accessor overlay、截断/损坏/压缩炸弹/解压缓冲区上限、解压后顶点/三角形/属性预算）、
KHR_draco_mesh_compression（真实 GLB 全属性、归一化 KHR_mesh_quantization、required 无 fallback、
非 required 解码与 fallback 标记、TRIANGLE_STRIP、损坏/截断/非法模式/预算）、
零填充 accessor 与总顶点/总三角形预算（多 primitive/多实例累计），
`maxUVSets` / `maxTotalAttributeBytes` 预算（128 个共用同一 accessor 的 `TEXCOORD_0..127`
默认在分配前拒绝且不产生大数组、提高 `maxUVSets` 与属性预算后通过并验证 `uvSets` 顺序/数值/
`uvSets[0]` 与主 UV 别名、非连续高编号 `TEXCOORD_1000000` 稀疏收集与内存/耗时、
跨 primitive 通道并集上限、单实例各属性/ morph / 多实例累计的精确字节估算与 options 提示、
非法预算 option 校验），
以及损坏 JSON/GLB/accessor/几何/动画输入与压缩扩展错误。
新增覆盖（第 16–22 节，真实夹具 `test-assets/gltf/` 见其 README）：
- 图像解码：PNG（RGBA/RGB/调色板+tRNS/16-bit/1-bit、合成 Adam7 隔行、RGB+tRNS、坏 CRC/非法颜色类型）、
  JPEG（baseline/progressive/纯色，容差校验）、WebP（有损/无损/alpha）、BMP（24/32-bit）、
  GIF（首帧+透明）、KTX2（真实 BasisLZ ETC1S / UASTC+zstd / RGBA8+zstd 夹具的元数据与 RGBA 哈希，
  合成 RGBA8/BGRA8 无压缩 KTX2，非法 vkFormat/截断/坏标识符）；`textured.glb` 集成
  （decodedImage/imageData 别名、字节保留、decodeImages=false、KTX2 元数据、损坏图像默认记录/
  strictImageDecode 抛错、SVG 跳过、单张/累计像素预算）。
- 法线/切线：真实 `normals_tangents.glb` 默认 flat（6 顶点/每面法线）、smooth、generateTangents
  （+U/+V 手性 [1,0,0,1]）、翻转 U（[-1,0,0,-1]）、退化 UV 备用切线、无 UV、折面 flat/smooth、
  TRIANGLE_STRIP 展开、源法线/切线优先、蒙皮+UV+morph 增量同步复制、展开后顶点/属性字节预算；
- EXT_mesh_gpu_instancing：真实 `instancing.glb`（required；host/实例节点契约、world 矩阵顺序、
  独立 Mesh、法线生成、metadata）、used-only、仅 TRANSLATION、归一化 SHORT 四元数+sparse+
  交错+`_ID` 自定义属性、蒙皮实例（不烘焙、共享全局槽位）、顶点/三角形预算、count/type/未知语义/
  零四元数/非归一化整数/无 mesh/空 attributes 等错误；
- KHR_animation_pointer：真实 `animation_pointer.glb`（6 类指针、propertyTracks/channelData、
  sampleGltfPropertyTrack 的 LINEAR/STEP/CUBICSPLINE/loop/钳制、nodeTracks 采样、metadata）；
  weights 数组/单元素（STEP/单分量 morph 轨道）、quaternion slerp pointer 与 core scale 合并、
  材质/相机/灯光/纹理变换/材质扩展/extras 全目标、~0/~1 转义；类型/分量数/重复/重叠/只读/
  静态 matrix/未定义/坏转义/缺扩展等错误；
- 多 skin 槽位：真实 `multi_skin.glb`（jointIndex+jointIndices、skin-aware skeletonHierarchy/
  JointInfo.parent/IK 链（childC→slot2 而非 slot0）、IBM/bindPose、mesh 局部→全局映射、
  动画覆盖全部重复槽位与 AnimationSampler 采样、仅含 child 的 skin 回退祖先首槽位）；
- KHR_xmp_json_ld：真实夹具 7 类引用与对象级 xmp/packetIndex/深拷贝隔离、越界/非数组/缺顶层定义错误。
