# @jyostudio/model-loader

面向浏览器与 Node.js 的纯 TypeScript 3D 模型加载库。提供统一的 `Model` / `Mesh` 输出结构、自动格式识别、外部资源解析、动画与蒙皮数据，以及 OBJ/MTL、FBX、glTF/GLB、STL、PLY、3MF、COLLADA、3DS、STEP、IGES、USD 共 11 个格式族的独立加载器。

- **同构运行**：浏览器与 Node.js（>= 20）使用同一套 ESM 构建产物，无原生模块或额外运行时依赖。
- **统一输出**：所有加载器返回紧凑的 TypedArray `Model`，并提供统一的场景节点、材质、相机、灯光、蒙皮与动画结构。
- **可定制资源解析**：支持内存资源表、data URI、同步/异步回调、自定义 `fetch`、相对 URL 与 `AbortSignal`。
- **严格校验**：对损坏/截断输入、越界访问、超限资源给出带上下文的中文错误，不静默产生非法数据。
- **完整中文类型文档**：公共 API 与类型属性均带中文 JSDoc，可在编辑器智能提示中直接查看。

## 目录

- [安装](#安装)
- [快速开始](#快速开始)
- [加载选项与资源解析](#加载选项与资源解析)
- [统一输出模型](#统一输出模型)
- [动画与蒙皮](#动画与蒙皮)
- [支持格式与能力摘要](#支持格式与能力摘要)
- [错误处理](#错误处理)
- [子路径入口与类型文档](#子路径入口与类型文档)
- [开发、测试与目录结构](#开发测试与目录结构)
- [发布（维护者）](#发布维护者)
- [第三方组件与许可](#第三方组件与许可)

## 安装

```bash
npm install @jyostudio/model-loader
```

要求 Node.js `>= 20`（Node.js 18+ 通常也可运行，但仅验证 20 及以上版本）；浏览器端需要支持 ES Module 与 `fetch`、`TextDecoder` 等现代 Web API。

## 快速开始

### 统一入口（自动识别格式）

```ts
import { ModelLoader, parseModel, loadModel } from "@jyostudio/model-loader";

const loader = new ModelLoader();

// 1) 浏览器/HTTP：按扩展名或内容识别格式，并自动加载外部依赖（如 .gltf 的 .bin、OBJ 的 .mtl）
const model = await loader.load("https://example.com/models/chair.glb", {
  fetch: customFetch,                         // 可选：自定义 fetch
  resourceLoader: async (uri, ctx) => undefined, // 可选：优先于 fetch 的资源加载器（ctx.baseUrl 为解析基准）
  signal: controller.signal,                  // 可选：AbortSignal
  name: "Chair"                               // 可选：覆盖模型名称
});

// 2) 内存内容同步解析：外部依赖需通过 resources / resolveResource 提供
const fromMemory = parseModel(fileTextOrBuffer, {
  name: "part.step",                              // 可用于扩展名识别，也会写入 model.name
  format: "step",                                 // 可选：显式指定格式（支持 stp、igs、usda、usdc、usdz 等别名）
  resources: { "textures/a.png": textureBytes },  // 可选：内存外部资源表
  resolveResource: (uri, ctx) => undefined        // 可选：同步资源解析器
});

// 3) 自动识别格式（不提供文件名时依据魔数、ZIP 结构、文本特征或头部结构）
const format = ModelLoader.detectFormat(buffer);
```

便捷函数 `parseModel(content, options?)` 与 `loadModel(url, options?)` 等价于 `new ModelLoader().parse(...)` / `.load(...)`；`ModelLoader.detectFormat` 等价于导出的 `detectModelFormat`。

### 单独使用某个加载器

```ts
import {
  GLTFLoader, STLLoader, STEPLoader, USDLoader, IGESLoader, DAELoader, ThreeMFLoader
} from "@jyostudio/model-loader";

const gltf = await new GLTFLoader().load("scene.gltf", { scene: 0 });
const stl = new STLLoader().parse(stlArrayBuffer);
const step = new STEPLoader().parse(stepText);
const usd = new USDLoader().parse(usdzBytes);
const iges = new IGESLoader().parse(igesText);
const dae = new DAELoader().parse(daeText);
const mf = new ThreeMFLoader().parse(package3mfBytes);
```

新格式加载器统一提供：

```ts
parse(content: string | ArrayBuffer | ArrayBufferView, options?: LoadOptions): Model;
load(url: string, options?: LoadOptions): Promise<Model>;
```

`parse()` 为同步解析；需要外部依赖且无法同步获得时抛出明确的缺失资源错误，并提示使用 `resources` / `resolveResource` / `load()`。`load()` 会先读取主文件，再以解析后的主文件 URL 为基准读取外部资源。

### Node.js 本地文件

```ts
import { readFile } from "node:fs/promises";
import { loadModel, resolveResourceUrl } from "@jyostudio/model-loader";

const model = await loadModel("models/chair.glb", {
  resourceLoader: async (uri, context) => {
    const localPath = context?.baseUrl ? resolveResourceUrl(context.baseUrl, uri) : uri;
    return new Uint8Array(await readFile(localPath));
  }
});
```

`resourceLoader` 的第一个参数可能是模型内记录的原始相对 URI；涉及多级目录时，请结合第二个参数 `context.baseUrl` 解析为实际路径或 URL。也可以直接同步读取主文件：`parseModel(await readFile(path), { name: path, baseUrl: path })`（外部依赖仍由 `resources` / `resolveResource` 提供）。

## 加载选项与资源解析

所有加载器共享 `ModelLoadOptions`；统一入口的 `ModelLoaderOptions` 额外透传部分格式常用选项。

| 选项 | 类型 | 说明 |
|---|---|---|
| `format` | `string` | 显式指定源格式，支持 `obj`、`fbx`、`gltf`、`glb`、`stl`、`ply`、`3mf`、`dae`、`3ds`、`step`/`stp`、`iges`/`igs`、`usd`/`usda`/`usdc`/`usdz` 及常见别名。 |
| `name` | `string` | 覆盖输出 `model.name`；在 `parse()` 中也可用于扩展名识别。 |
| `baseUrl` | `string` | 当前文档的基础 URL 或路径。`load()` 解析主文件时将其作为主文件基准；成功定位后，后续外部资源以主文件的实际 URL 为基准。 |
| `resources` | `Record<string, string \| ArrayBuffer \| ArrayBufferView>` | 内存资源表；键可为原始相对 URI、解析后的 URL 或去前导斜杠的路径。 |
| `resolveResource` | `(uri, context) => data \| null \| undefined` | 同步资源解析回调；用于 `parse()` 或 `load()` 中同步查找外部资源。 |
| `resourceLoader` | `(uri, context) => data \| null \| undefined \| Promise<...>` | 异步资源加载回调，优先于默认 `fetch`；`context` 包含 `baseUrl`、`format`、`binary`。 |
| `fetch` | `typeof fetch` | 自定义 `fetch`，可用于鉴权头、代理、测试桩等。 |
| `signal` | `AbortSignal` | 取消信号；预中止或中途取消时抛出 `signal.reason`（无 reason 时抛出 `AbortError`）。 |

统一入口额外透传/声明：

| 选项 | 适用加载器 | 说明 |
|---|---|---|
| `scene` | glTF / GLB | 选择的场景索引或名称。 |
| `stlColorConvention` | STL | 二进制属性颜色约定：`"auto"` / `"viscam"` / `"materialise"` / `"none"`。 |
| `time` | USD | 时间采样点（省略时使用默认值或最早样本）。 |
| `limits` | STEP | 复用 `StepParseLimits` 的解析/几何安全上限覆盖。 |

各加载器的完整扩展选项（如 glTF 的 `variant`、`generateNormals`、预算项，DAE/3DS/USD 的细分与采样选项，STEP 的签名/外部资源选项等）由对应 `*LoadOptions` 类型定义，并可通过统一入口在运行时透传。

### 资源查找顺序

`lookupResource()` / `lookupResourceSync()` 按以下顺序查找外部资源：

1. `options.resources` 内存表（依次尝试原始键、解析后 URL、去前导斜杠等变体）；
2. `data:` URI 解码；
3. `options.resolveResource` 同步回调；
4. `options.resourceLoader` 异步回调（仅异步路径）；
5. `options.fetch`（仅异步路径）；HTTP 404 视为资源缺失，其余网络/HTTP 错误原样抛出。

资源定位基准规则：

- 主文件：`url` 为绝对 URL/协议相对 URL 时直接使用；否则相对 `options.baseUrl` 解析（若未提供 `baseUrl`，则按原样交给加载器/fetch）。
- 外部资源：主文件解析成功后，统一以**主文件实际 URL**为基准解析相对路径；`options.baseUrl` 不会再覆盖主文件目录。DAE/3DS/glTF/USD/OBJ/STEP/3MF 等均遵循该规则。
- 缺失资源：同步 `parse()` 在没有可用资源时抛出带 URI 与 `baseUrl` 的错误；`load()` 对必需资源失败抛错，对可选纹理/外部缓存按格式 README 记录 `warnings` / `limitations` 或缺失记录。

## 统一输出模型

```ts
interface Model {
  /** 模型名称。 */
  name: string;
  /** 规范小写格式族名（如 "gltf"、"glb"、"usd"、"step"）。 */
  format?: string;
  /** 格式相关的元数据：版本、源单位、上轴、场景列表、纹理、警告、限制等。 */
  metadata?: Record<string, any>;
  /** 几何网格列表。 */
  meshes: Mesh[];
  /** 材质字典，键为材质名称。 */
  materials: { [name: string]: Material };
  /** 源文件声明的材质库名称/URI 列表。 */
  materialLibraries: string[];
  /** 场景节点（含层级与局部/世界矩阵）。 */
  nodes?: SceneNode[];
  /** 动画片段字典，键为片段名称。 */
  animationClips?: { [name: string]: AnimationClip };
  /** 全局蒙皮数据（当模型含蒙皮时）。 */
  skinningData?: SkinningData;
  /** 灯光定义。 */
  lights?: Light[];
  /** 相机定义。 */
  cameras?: Camera[];
}
```

网格与面约定（v1.0+）：

- `mesh.vertices`：`Float32Array`，每顶点 4 个 float（`x, y, z, w`，通常 `w = 1`）。
- `mesh.textureCoordinates`：每项 2 个 float；`mesh.textureCoordinateW`：可选的每项 1 个 float。
- `mesh.normals` / `mesh.colors`：每项 3 个 float；`mesh.tangents`：每项 4 个 float（最后一项为手性 `w`）；`mesh.colorAlphas`：每颜色项 1 个 float。
- `face.vertexIndices` / `textureIndices` / `normalIndices` / `tangentIndices` / `colorIndices`：`Uint32Array`；缺失图层为空数组或 `undefined`，不会保留空的 `Float32Array`。
- 面可以保留多边形（如 PLY/DAE/USD/OBJ），需要三角网格时由加载器或后续处理阶段三角化；`Face.material` 引用 `model.materials` 的键。
- 纹理数据位于 `Material` 的 `TextureMap` 字段（`diffuseMap`、`normalMap` 等）；`load()` 或内存 `resources` 成功获取外部图片时提供 `externalContent` / `embeddedContent` 字节。
- glTF 的 `load()` 在环境同时提供 `createImageBitmap`、`OffscreenCanvas` 与 `Blob` 且 `decodeImages !== false` 时，用原生异步路径解码 PNG/JPEG/WebP/GIF/BMP 并复用 `ImageData` 像素缓冲；KTX2/SVG、单张原生解码失败以及缺少任一能力的 Node/Worker 会自动回退同步 JS 解码，同步 `parse()` 与像素预算语义保持不变。
- 场景层级与矩阵：`SceneNode.worldTransform` / `localTransform` 使用行向量约定；静态实例的变换已烘焙进顶点、法线和切线；蒙皮网格保持绑定空间并在 `mesh.skin` / `SceneNode.worldTransform` 中描述。
- 坐标约定：新格式（glTF、STL、PLY、3MF、DAE、3DS、STEP、IGES、USD）默认保留源坐标与绕序，不做隐式单位换算或轴交换；原始单位、上轴、版本、警告与限制记录在 `model.metadata`。旧 FBX 加载器保留既有轴/单位校正行为。
- 矩阵约定：**行主序**数组、**行向量**，平移位于索引 `12/13/14`，满足 `p' = p * M`、层级 `world = local * parent`；详情见 `src/README.md`。

各格式的完整 `metadata` 字段、支持矩阵与已记录的规范限制见：

- [src/formats/gltf/README.md](src/formats/gltf/README.md)
- [src/formats/dae/README.md](src/formats/dae/README.md)
- [src/formats/step/README.md](src/formats/step/README.md)
- [src/formats/iges/README.md](src/formats/iges/README.md)
- [src/formats/three-mf/README.md](src/formats/three-mf/README.md)
- [src/formats/three-ds/README.md](src/formats/three-ds/README.md)
- [src/formats/usd/README.md](src/formats/usd/README.md)
- [src/formats/ply/README.md](src/formats/ply/README.md)
- [src/README.md](src/README.md)（统一契约与目录结构）

## 动画与蒙皮

`AnimationSampler` 同时兼容关键帧矩阵轨道与精确插值通道：

```ts
const sampler = new AnimationSampler(clip, model.skinningData!.skeletonHierarchy.length);
const boneTransforms = sampler.sample(timeSeconds, true);           // Map<boneIndex, Matrix>
const nodeTransform = sampler.sampleNode(nodeIndex, timeSeconds, true); // Matrix | undefined
const weight = sampler.sampleMorphWeight(clip.morphWeightTracks![0], timeSeconds, true);
```

- glTF 输出 `clip.boneTracks` / `clip.nodeTracks`（`LINEAR`、`STEP`、`CUBICSPLINE` 原样求值，含切线）与 `morphWeightTracks[].channelData`，同时保留 `keyframes` / `nodeKeyframes` 兼容旧消费者；glTF/DAE/3DS 的兼容关键帧字段改为惰性烘焙，首次读取时才生成，使用精确轨道采样不会触发。
- `mesh.skin` 使用扁平的 `jointOffsets` + `jointIndices` + `jointWeights`；`mesh.skin.joints` 与 `model.skinningData` 的全局骨骼槽位一一对应，同一关节节点在不同 skin 下若绑定矩阵不同会分配独立槽位。
- `AnimationSampler.sample` 返回池化 `Matrix`；下一次采样会复用这些对象，需要长期保存时请自行复制。

## 支持格式与能力摘要

| 格式 | 扩展名 | 加载器 | 主要能力 |
|---|---|---|---|
| Wavefront OBJ / MTL | `.obj` `.mtl` | `OBJLoader` / `MTLLoader` | 多边形、曲线/曲面、材质库、法线/切线生成 |
| Autodesk FBX | `.fbx` | `FBXLoader` | ASCII/二进制 6.x/7.x、多层属性、蒙皮、BlendShape、动画、NURBS、相机/灯光、嵌入纹理、顶点缓存 |
| glTF / GLB | `.gltf` `.glb` | `GLTFLoader`（别名 `GLBLoader`） | glTF 2.0/GLB 2.0、全部 accessor/primitive、PBR/材质扩展、蒙皮、Morph、动画与 animation pointer、Draco/Meshopt、PNG/JPEG/WebP/KTX2-Basis/BMP/GIF、GPU instancing、法线/切线生成 |
| STL | `.stl` | `STLLoader` | ASCII/二进制、多 solid、VisCAM/Materialise 属性色、精确去重 |
| PLY | `.ply` | `PLYLoader` | ASCII/二进制 LE/BE、全部标量类型、list、顶点/面颜色、逐面 texcoord、边/点云 |
| 3MF | `.3mf` | `ThreeMFLoader` | Core、Production/UUID/Alternatives、Materials（composite/multiproperties/texture/displayproperties/PBR）、Beam Lattice、Balls、Slice 填充、Secure Content 解密 |
| COLLADA | `.dae` | `DAELoader` | 1.4/1.5 XML、mesh/spline/NURBS、GLSL/CG/HLSL profile、skin/morph 多层、动画、相机/灯光、外部纹理、物理/运动学元数据 |
| 3D Studio | `.3ds` | `ThreeDSLoader` | 网格/UV/材质/贴图、Keyframer 动画与 Morph、灯光/相机、Mask/SXP/BoxMap、纹理预取、fps/单位/轴向选项 |
| STEP | `.step` `.stp` | `STEPLoader` | Part 21 Edition 3（外部资源/签名验证）、AP242 tessellated、解析/NURBS/Bezier/偏移/复合 B-rep 曲面、拓扑修复、布尔、单位、纹理/样式、装配 |
| IGES | `.iges` `.igs` | `IGESLoader` | Fixed/Compressed ASCII 与 Binary、104–198 几何、CSG、NURBS/解析曲面裁剪、拓扑修复、pcurve/无界域选项 |
| USD | `.usd` `.usda` `.usdc` `.usdz` | `USDLoader` | USDA、USDC Crate 0.4–0.16、USDZ、Gprim/Curves/Nurbs/TetMesh/PointInstancer、细分、subLayers/variants/collections/relocates、shader/UDIM/图像采样、动画 |

各格式的已知边界、支持细节与 `metadata` 字段请查阅对应的 `src/formats/*/README.md`；FBX 旧行为说明见 [test/FBX_COMPATIBILITY.md](https://github.com/jyostudio/model-loader/blob/main/test/FBX_COMPATIBILITY.md)。

## 错误处理

- 解析/加载错误统一抛出 `Error` 子类（或 `StepError` 等格式专用错误），消息以中文描述问题并尽量包含格式前缀、资源 URI、字段路径、索引/偏移等上下文。
- `AbortSignal` 取消时保留 `AbortError`（`error.name === "AbortError"`）或原始 `signal.reason`，不会被包装成普通错误；`fetch` / `resourceLoader` 自身的取消错误会原样传播。
- 缺失外部资源的处理因格式而异：`parse()` 通常立即失败并提示可用选项；`load()` 对模型必需资源失败，对可选资源（如外部纹理、缺失 layer、顶点缓存）记录到 `model.metadata.warnings` / `limitations` 或格式专用的缺失列表。使用前请检查 `model.metadata`。
- 预算与安全上限（最大输入、顶点/三角形、解压/图像像素、ZIP 条目等）在超限时抛出带上下文的 `RangeError` / 格式错误，并可通过格式选项覆盖（例如 STEP `limits`、glTF `maxTotalVertices` 等）。

## 子路径入口与类型文档

包根导出全部公共 API；同时提供以下子路径入口（已配置到 `package.json#exports`，并保留 `./dist/*` 兼容入口）：

```ts
import { ModelLoader } from "@jyostudio/model-loader";
import { loadModel, parseModel } from "@jyostudio/model-loader/loader";
import { GLTFLoader } from "@jyostudio/model-loader/formats/gltf";
import { STEPLoader } from "@jyostudio/model-loader/formats/step";
import { USDLoader } from "@jyostudio/model-loader/formats/usd";
// 其他格式目录：obj、fbx、stl、ply、three-mf、three-ds、dae、iges
```

- 所有公共类型、函数、方法、参数以及对象类型属性均带有中文 JSDoc，编辑器（VS Code、WebStorm 等）悬停提示可直接显示。
- 生成 API 文档：`npm run doc`（TypeDoc，输出到 `docs/`，入口为 `src/index.ts`）。
- TypeScript 类型声明由 `npm run build` / `npm run build:types` 生成到 `dist/`。

## 开发、测试与目录结构

```text
model-loader/
├── src/
│   ├── index.ts                 公共入口
│   ├── loader.ts                ModelLoader / parseModel / loadModel / detectModelFormat
│   ├── core/                    模型类型、动画、TypedArray 转换、网格/NURBS/曲线/约束/对象池
│   ├── utils/                   二进制、Base64、PNG/JPEG、XML、ZIP、资源解析、格式识别、矩阵/几何工具
│   └── formats/                 obj、fbx、gltf、stl、ply、three-mf、three-ds、dae、step、iges、usd
├── test/                        Node.js 回归测试（ESM + node:assert）
├── test-assets/                 格式测试夹具与许可证说明
├── scripts/build.js             esbuild 构建脚本（含 AOT 插件）
├── dist/                        构建产物（类型声明 + ESM bundle）
└── README.md / LICENSE
```

常用命令（先执行 `npm install`）：

```bash
npm run build                 # 清理 dist，并生成类型声明与 ESM bundle
npm run build:types           # 仅生成 .d.ts
npm run build:js              # 仅生成 JS bundle
npm run typecheck             # tsc --noEmit（等价于 npm run test:types）
npm run doc                   # 生成 TypeDoc 文档

npm run test:core             # 核心工具（OBJ/MTL/FBX + 动画/约束/纹理工具）
npm run test:animation        # 动画通道、插值、rest 回退、有限性与性能回归
npm run test:utils            # 通用工具（transform/geometry/XML/ZIP/resource/format-detect 等）
npm run test:gltf             # glTF/GLB
npm run test:stl-ply          # STL/PLY
npm run test:3mf-3ds          # 3MF/3DS
npm run test:3mf-ext          # 3MF 材质/Beam Lattice/Balls/Slice/Production 扩展
npm run test:3ds-kf           # 3DS Keyframer 与纹理预取
npm run test:dae              # COLLADA DAE
npm run test:step             # STEP（Part 21/AP242/B-rep/装配/签名/外部资源）
npm run test:iges             # IGES（实体/裁剪/B-rep/CSG）
npm run test:usd              # USD（USDA/USDC/USDZ、shader、UDIM、细分等）
npm run test:loader           # 统一入口、格式识别、资源解析、取消、别名
npm run test:formats          # 多格式单位立方体一致性与输出契约
npm run test:perf             # 10 格式合成网格性能/吞吐预算（--expose-gc）
npm run test:fbx-skin         # FBX 全局骨骼表与蒙皮契约
npm run test:fbx              # 真实 FBX 蒙皮/动画/纹理回归（较慢）
npm run test:fbx:compat       # 26 个 FBX 兼容矩阵
npm run test:fast             # 构建 + 核心/工具/动画/格式/加载器/性能快速回归
npm test                      # 全量回归：构建 + 类型检查 + 全部格式与 FBX 兼容矩阵
npm run bench:formats         # 格式性能基准（可用 PERF_RUNS=5 调整采样次数）
```

说明：完整 `npm test` 包含真实 64MB FBX 夹具解析，耗时通常超过 10 分钟；日常改动可先运行 `npm run test:fast` 或对应格式的单项脚本（先执行 `npm run build` 更新 `dist/`）。

### 依赖与数据类型约定

- `GeometryType` 使用 TypeScript 字符串枚举，`mesh.type` 保持 `"mesh"` / `"line"` / `"point"` 等字符串值，可直接序列化和严格比较，不包装为运行时枚举对象。
- 模型的大批量几何数据使用 `Float32Array` / `Uint32Array` 或普通数组；未引入 `@jyostudio/enum`、`@jyostudio/list` 作为直接依赖。

## 发布（维护者）

发布目标为 npm 公共仓库的 `latest` 标签（`package.json#publishConfig` 已配置 `access: "public"`、`registry` 与 `tag`）。发布前先更新版本号并登录 npm，然后执行：

```bash
npm run typecheck       # 类型检查
npm run release:dry     # 预演发布：触发 prepublishOnly 类型检查与 prepack 构建，仅显示打包清单
npm run release         # 实际发布（会再次触发类型检查与构建）
```

生命周期约定：`prepublishOnly` 执行类型检查，`prepack` 执行完整构建（清理并重新生成 `dist`）；发布包只包含 `dist/`、`src/`、`README.md`、`LICENSE` 与 `package.json`。`files` 使用白名单，因此 `test/`、`test-assets/`、`scripts/`、`tsconfig.json`、`typedoc.json`、`package-lock.json`、`.vscode/`、`.gitignore` 等开发文件都不会进入 npm 包，后续新增的开发目录也会默认被排除。不提供 CI provenance 配置；如后续改用 GitHub Actions OIDC 发布，请另加 `--provenance` 与 `id-token: write` 权限，不要在本地发布中启用。

## 第三方组件与许可

本项目采用 MIT License，见 [LICENSE](LICENSE)。

第三方组件及其许可证见各格式目录的 `THIRD_PARTY_NOTICES.md`、`licenses/` 与 `vendor/*LICENSE*`，主要包括：Mapbox earcut（ISC）、Draco（Apache-2.0）、meshoptimizer（MIT）、Squoosh/libwebp 与 Basis Universal 转码器、jpeg-js（BSD-3-Clause / Apache-2.0）、fzstd（MIT）。第三方 vendored 源码保留其原始版权与许可证注释；项目自有源码的注释、JSDoc 与错误消息均为中文。测试夹具来源与许可记录见对应 `test-assets/formats/*/README.md` / `SOURCES.md`。
