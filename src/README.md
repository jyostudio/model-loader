# model-loader 源码结构与加载器契约

## 目录结构

```text
src/
├── index.ts                  公共入口（核心类型、工具、全部格式加载器）
├── loader.ts                 ModelLoader / parseModel / loadModel 统一分发
├── core/
│   ├── model.ts              Model / Mesh / Face / Material 等统一输出类型
│   ├── load-options.ts       共享加载选项与资源类型
│   ├── animation-utils.ts    动画关键帧、精确通道（STEP/CUBICSPLINE）与 AnimationSampler
│   ├── typed-model.ts        TypedArray 转换/扁平蒙皮
│   ├── mesh-utils.ts         三角化、法线、切线
│   └── ...                   曲线/NURBS/约束/顶点缓存/对象池
├── utils/
│   ├── binary.ts             BinaryReader、字节/文本解码
│   ├── transform.ts          行向量 4×4 矩阵（TRS、求逆、法线矩阵）
│   ├── geometry.ts           MeshBuilder、createIndexedTriangleMesh
│   ├── xml.ts                无 DOM XML 解析器
│   ├── zip.ts                只读 ZIP（3MF/USDZ）
│   ├── resource.ts           data URI、内存资源表、相对 URL、fetch
│   ├── format-detect.ts      魔数/文本/扩展名格式识别
│   └── parse-utils.ts        OBJ/MTL 文本工具
└── formats/
    ├── obj/                  OBJLoader、MTLLoader
    ├── fbx/                  FBXLoader
    ├── gltf/                 GLTFLoader（.gltf/.glb）
    ├── stl/                  STLLoader
    ├── ply/                  PLYLoader
    ├── three-mf/             ThreeMFLoader
    ├── three-ds/             ThreeDSLoader
    ├── dae/                  DAELoader
    ├── step/                 STEPLoader
    ├── iges/                 IGESLoader
    └── usd/                  USDLoader（.usda/.usdc/.usdz）
```

源码入口为包根 `index.ts`、`loader.ts` 与 `formats/<格式>/index.ts`。

## 新格式加载器接口

每个格式加载器都提供：

```ts
class XxxLoader {
  parse(content: string | ArrayBuffer | ArrayBufferView, options?: ModelLoadOptions): Model;
  load(url: string, options?: ModelLoadOptions): Promise<Model>;
}
```

- `parse()` 同步返回完整模型；无外部依赖的格式接受文本或二进制。需要外部资源的格式优先使用 `options.resources` / `options.resolveResource`，缺失时给出明确错误并提示使用 `load()`。
- `load()` 使用 `fetch`（或 `options.fetch` / `options.resourceLoader`）读取主文件与依赖；设置 `options.baseUrl` 供相对资源解析。
- 主文件解析以 `options.baseUrl`（若提供）为基准，不得把已作为 URL 传入的主文件路径再次拼到自身目录；成功加载后再以主文件 URL 作为后续相对资源的基准。
- `lookupResource`/`requireResource` 在所有同步/异步路径（内存表、data URI、resolveResource、resourceLoader、fetch）尊重 `options.signal`，预中止时抛出 `signal.reason` 或 `AbortError`。
- 统一设置 `model.format`（规范小写格式名），并在 `model.metadata` 中保留权威源元数据（如版本、原始 upAxis、单位）。
- 返回前所有网格都必须符合 `core/model.ts` 的 TypedArray 契约（可调用 `toTypedArrays()` 做最终兜底，但不要重复转换已转换的数据）。

## 坐标与矩阵约定

- 新格式默认**保留源文件坐标与绕序**，不做隐式单位换算或轴交换；在 `model.metadata` 记录源单位/上轴信息。带场景层级的格式（glTF、DAE、3DS、USD 等）必须把静态实例的世界变换烘焙进网格顶点，或（对蒙皮网格）清晰记录到 `SceneNode` / `Mesh.skin`，不得忽略场景变换。
- 矩阵为**行向量**：行主序数组，平移位于索引 12/13/14，`p' = p * M`；`world = local * parent`。
- glTF 的 16 元素 `matrix` 按列主序存储（平移已在索引 12/13/14），可直接作为上述行向量矩阵使用。
- COLLADA 的 `<matrix>` 是将列向量数学矩阵按**行主序**写入 XML（平移在 3/7/11），必须先转置再转换为项目行向量矩阵；`DAELoader` 已按规范处理。
- 变换工具统一使用 `utils/transform.ts`，网格组装优先使用 `utils/geometry.ts`。
- 法线在非均匀缩放下按逆转置矩阵变换（`transformMeshInPlace` 已实现）。
- 负行列式变换（镜像）会翻转面绕序（对共享索引数组只翻转一次）并翻转切线 `w`，保持外法线与正体积；多实例克隆保持这些语义。

## 统一网格契约

- `mesh.vertices`: `Float32Array`，每顶点 4 个 float（xyzw，w 通常为 1）。
- `mesh.textureCoordinates`: 每项 2 float；`mesh.normals`: 3 float；`mesh.tangents`: 4 float；`mesh.colors`: 3 float；`mesh.colorAlphas`: 每颜色项 1 float。
- `face.vertexIndices` / `textureIndices` / `normalIndices` / `tangentIndices` 为 `Uint32Array`（缺失属性为空数组），有颜色时 `colorIndices` 指向 `colors`。面可以保持多边形；加载器如不做额外处理，保留源面或三角化均可，但必须是有效索引。
- 没有的图层字段为 `undefined`（不要留空 `Float32Array`）。
- 材质存入 `model.materials[name]`，`Face.material` 引用名称；颜色/标量使用 `@jyostudio/math` 的 `Vector3`。
- glTF 等按顶点共享属性的三角网格优先用 `createIndexedTriangleMesh()`；按面角独立索引的格式用 `MeshBuilder`。
- `MeshBuilder` 去重分别考虑位置/法线/UV 的 `w`/颜色 alpha/切线 `w`；缺失图层为 `undefined`，空索引共享只读 `Uint32Array(0)`。`cloneMesh` 深拷贝可变数组与嵌套扩展数据，同时保留 `uvSets[0]` 别名及面内共享索引。
- `createIndexedTriangleMesh` 会复制输入属性数组；当同一面的 vertex/texture/normal/tangent/color 使用相同全局索引时，这些 `Face.*Indices` 字段共享同一个 `Uint32Array`（只读约定），调用方不得原地修改其中一个字段；需要定向修改时请先复制该数组。`cloneMesh` 保持同样的面内共享关系并深拷贝曲线/曲面/蒙皮 joints/cache 数据与 `binormalIndices`。
- `mesh.skin.joints` 是全局骨骼表，`mesh.skin.jointIndices` 指向全局骨骼索引（与 `skinningData.inverseBindPose` 下标一致）。同一 joint 节点在不同 skin 中使用不同 IBM 时，全局表分配独立槽位，不共享错误绑定矩阵。
- 含精确插值信息的动画（glTF/DAE/3DS）提供 `AnimationClip.boneTracks` / `nodeTracks` 与 `MorphWeightTrack.channelData`；`AnimationSampler` 的 `sample` / `sampleNode` / `sampleAllNodes` / `sampleMorphWeight` 按 LINEAR/STEP/CUBICSPLINE 原样求值。`keyframes` / `nodeKeyframes`、morph 权重与属性轨道的 `keyframes` 作为兼容字段保留，但首次读取时才惰性烘焙；仅用精确轨道采样不会触发旧式关键帧生成。
- glTF `load()` 在 `createImageBitmap` + `OffscreenCanvas` + `Blob` 可用时走原生异步图像解码（PNG/JPEG/WebP/GIF/BMP），不兼容环境、KTX2/SVG、原生解码失败与同步 `parse()` 均回退同步 JS 解码；像素预算按文件头在原生解码前校验。

## 外部依赖与限制

- 不引入新的运行时 npm 依赖；项目已有 `@jyostudio/io`（ZIP）、`@jyostudio/math`、`@jyostudio/text`。COLLADA/STEP/IGES 使用内置的 ISC earcut 副本（见各目录 `THIRD_PARTY_NOTICES.md`）；glTF 内置 Draco 解码器（Apache-2.0，`vendor/draco-LICENSE.txt`）与 meshoptimizer 参考解码（MIT）。
- 不直接依赖 `@jyostudio/enum` 或 `@jyostudio/list`：`GeometryType` 是保持字符串值语义的 TypeScript 枚举，`UsdcReader` 的 `VT` 是仅用于常量内联的 `const enum`，两者都不需要运行时反向查询；顶点、索引、UV 等大批量数据使用 `Float32Array` / `Uint32Array` 或普通数组，不引入 `List<T>` 的代理、复制与逐元素类型校验开销。两者仅作为 `@jyostudio/io`、`@jyostudio/math` 的传递依赖存在。
- 解析器应对损坏/截断输入抛出带上下文的 `Error`，不得无限循环或静默产生 NaN 顶点。
- 对仍不支持的特性（如未实现的必需扩展、3MF Secure Content 加密、USD Crate 0.4–0.7/0.12+、病态/歧义曲面裁剪、超出核心契约的权重/多 skin 情形等）要明确抛错或记录在 `model.metadata.limitations`，不得静默丢弃核心几何。各格式具体边界见 `src/formats/*/README.md`。
