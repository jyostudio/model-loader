# ThreeMFLoader（3MF / OPC ZIP）

`src/formats/three-mf/index.ts` 导出 `ThreeMFLoader`，同步 `parse(content, options?)` 与异步 `load(url, options?)`。无新增运行时依赖；密码学与 ZIP 加密条目复用既有依赖 `@jyostudio/io`，图像解码器与 earcut 为带许可的 vendored 纯 TS/JS 代码（见 `licenses/`）。浏览器与 Node 共用同一实现。

## 支持矩阵

| 命名空间 | URI | 已支持内容 |
| --- | --- | --- |
| Core | `http://schemas.microsoft.com/3dmanufacturing/core/2015/02` | `model` / `resources` / `object`（mesh 与 components，mesh 仅允许 `<triangle>`）/ `build` / `basematerials`（含 `displaypropertiesid`）/ 单位（仅元数据）/ 12 数值仿射变换 / metadata / 三角网格面角属性（`pid`、`pindex`、面 `p1/p2/p3`）；`<base>` 为 Core basematerials 子元素；Triangle Sets（Core 1.3）已支持 |
| Production Extension | `http://schemas.microsoft.com/3dmanufacturing/production/2015/06` | `build/item` 与 `component` 的 `p:path` 外部 model part 引用、`p:UUID`（`build`/`item`/`object`/`component` 解析并保留到 `metadata.production` 与输出网格 `buildItem`） |
| Production Alternatives | `http://schemas.microsoft.com/3dmanufacturing/production/alternatives/2021/04` | `pa:alternatives` / `pa:alternative`（`objectid`、`UUID`、`path`、`modelresolution`）及 object `modelresolution`；**按 modelresolution / options 自动切换**（优先级与回退见下文），保留全部 alternatives 元数据与选择记录 |
| Materials Extension | `http://schemas.microsoft.com/3dmanufacturing/material/2015/02` | `m:colorgroup`、`m:compositematerials`（线性 RGB 混合）、`m:multiproperties`（`mix`/`multiply` 线性 RGB+alpha；**纹理像素级解码、采样与合成 PNG base color/alpha 烘焙**）、`m:texture2d` / `m:texture2dgroup` / `m:tex2coord`（包内纹理字节 + 内置 PNG/JPEG 解码 + 平铺/过滤采样）、五类显示属性组（`pbspecular`、`pbmetallic`、`pbspeculartexture`、`pbmetallictexture`、`translucent`）及 `Material.pbr` 结构化 PBR 参数 |
| Beam Lattice Extension | `http://schemas.microsoft.com/3dmanufacturing/beamlattice/2017/02` | `mesh/b:beamlattice`（全部规范属性）、`b:beams`/`b:beam`、`b:beamsets`/`b:beamset`；**自适应弦高细分**（`precision` 属性/options/相对默认 2%）、封闭无重叠的 `cap=butt/hemisphere/sphere`、**`clippingmode=inside/outside` + `clippingmesh` 的逐图元 BSP CSG 3D 裁剪**、**`representationmesh` 替代网格替换** |
| Balls within Beam Lattice | `http://schemas.microsoft.com/3dmanufacturing/beamlattice/balls/2020/07` | `b2:balls` / `b2:ball`（`vindex`、`r`、`p`、`pid`）、`ballmode=none/mixed/all`、`ballradius`；球与梁一同参与自适应细分与裁剪 |
| Slice Extension | `http://schemas.microsoft.com/3dmanufacturing/slice/2015/07` | `s:slicestack` / `s:slice` / `s:vertices` / `s:vertex` / `s:polygon` / `s:segment`（含 `p1/p2/pid` 渐变绑定与扩展字段）/ `s:sliceref`（外部 slice part）；**按 Positive fill rule 分层填充三角化**（earcut + 平面扫描 arrangement 处理孔洞/多环/岛屿/重叠/自交）与轮廓线、ztop/变换、多 slice |
| Secure Content | `http://schemas.microsoft.com/3dmanufacturing/securecontent/2019/04` | Key Store 解析、`%3McF` Cipher File、AES-256/192/128-GCM 与 AES-256/192/128-CBC、deflate 压缩、RSA-OAEP（`rsa-oaep-mgf1p` 与 `rsa-oaep`，支持独立 digest/MGF1）、RSA PKCS#1 v1.5、AES Key Wrap（RFC 3394 128/192/256，口令 PBKDF2 或原始 KEK）、直接 CEK；加密 model part 与加密纹理解密、认证失败/篡改/缺密钥明确报错、不将密钥写入模型 |
| Triangle Sets（Core 1.3） | `http://schemas.microsoft.com/3dmanufacturing/trianglesets/2021/07` | `t:trianglesets` / `t:triangleset`（`name`、`identifier` 唯一性校验）/ `t:ref` / `t:refrange`（去重、越界校验，保留到 `metadata.triangleSets` 与对象元数据） |

`<triangles>` 在包含 `beamlattice` 时允许缺失（规范允许 lattice-only 对象）；普通 mesh 仍要求 `<triangles>`，且 `<triangles>` 的非 `<triangle>` 子元素仍会被拒绝（Core 规范只定义三角网格）。`<mesh>` 下允许合法扩展子元素（`beamlattice`、`trianglesets` 等）。

### `requiredextensions` 校验

- 解析 model 根元素的 `xmlns` / `xmlns:*` 前缀映射及空格分隔的 `requiredextensions` 前缀列表。
- 每个必需前缀必须在 `<model>` 上声明，且绑定 URI 属于上表 9 个命名空间（Core、Production、Production Alternatives、Materials、Beam Lattice、Balls、Slice、Secure Content、Triangle Sets）；Core 命名空间出现在必需列表中同样允许。
- 前缀未声明或绑定到未支持命名空间时，立即抛出带前缀/URI 上下文的 `ThreeMFLoader` 错误（3MF “MUST NOT process” 语义）；根 part 与通过 `p:path`/`slicepath`/`component/@path` 加载的外部 model part 都会校验；加密的外部 part 在解密后同样校验 XML 与 `requiredextensions`。
- `requiredextensions` 缺失或为空/纯空白时正常解析；校验结果记录在 `metadata.requiredExtensions` 与 `metadata.requiredExtensionNamespaces`。

### 扩展插件选项（`ThreeMFLoaderOptions`，兼容 `ModelLoadOptions`）

```ts
loader.parse(bytes, {
  // Secure Content / ZIP 加密条目
  secureContentKey, password, passwords, keyStore,
  onMissingSecureContentKey: "error", // 或 "skip"
  // Beam Lattice
  beamLattice: {
    clipping: true, useRepresentationMesh: true,
    precision, radialSegments, sphereRings, hemisphereRings,
    adaptive: true, minRadialSegments, maxRadialSegments, maxSphereRings, maxHemisphereRings
  },
  // Slice
  sliceFill: true, sliceFillRule: "positive", // positive | nonzero | evenodd
  sliceTriangulation: "auto", // auto | earcut | arrangement
  // Production Alternatives
  modelResolution: "auto", // auto | fullres | lowres | obfuscated
  useAlternatives: true, allowResolutionFallback: false,
  // Materials / 图像
  decodeTextures: true, bakeMultiPropertiesTextures: true,
  maxBakedTextureSize: 256, maxImagePixels: 64 * 1024 * 1024,
  // Triangle Sets
  parseTriangleSets: true
})
```

## 安全内容（Secure Content）与 ZIP 加密

### 规范流程与算法

- **Key Store 发现**：`_rels/.rels` 的 `http://schemas.microsoft.com/3dmanufacturing/2019/04/keystore` 关系指向 keystore part（回退 `Secure/keystore.xml` 与 `[Content_Types].xml` 中 `application/vnd.ms-package.3dmanufacturing-keystore+xml` override）；收集 `http://schemas.openxmlformats.org/package/2006/relationships/encryptedfile` 关系。
- **Key Store 模型**：`<keystore uuid>` → `<consumer consumerid keyid><keyvalue>` 与 `<resourcedatagroup keyuuid>` → `<accessright consumerindex><kekparams .../><cipherdata><xenc:CipherValue>` + `<resourcedata path><cekparams encryptionalgorithm compression><iv/><tag/><aad/>`。`resourcedata path` 按 OPC 规则规范化并拒绝重复路径；`compression` 支持 `none`/`deflate`（解密后依次尝试 raw deflate 与 zlib 包装 inflate）。
- **Cipher File Format**：严格校验 `%3McF` 魔数、主/次版本为 0、uint32LE 头长 ≥12 且不越过文件；头部之后为密文。缺少魔数即明确报错。
- **内容加密**：`http://www.w3.org/2009/xmlenc11#aes256-gcm`（规范最低要求）、`aes192-gcm`、`aes128-gcm`（兼容 2001/04 别名）；`http://www.w3.org/2001/04/xmlenc#aes256-cbc`、`aes192-cbc`、`aes128-cbc`（PKCS#7）。GCM 使用 `<iv>`（12 字节推荐）、`<tag>`（16 或 12 字节；缺省时取密文末尾 16 字节）与可选 `<aad>`，认证失败抛出明确“AES-GCM 认证失败”错误；CBC 要求 16 字节 IV。
- **CEK 包装**：
  - RSA-OAEP：`http://www.w3.org/2001/04/xmlenc#rsa-oaep-mgf1p`（MGF1-SHA1，摘要 SHA-1）与 `http://www.w3.org/2009/xmlenc11#rsa-oaep`（`digestmethod`/`mgfalgorithm` 支持 SHA-1/SHA-256/SHA-384/SHA-512；摘要与 MGF 不同的组合由内置手工 OAEP 解码处理）。私钥支持 PEM（PKCS#8/PKCS#1，含加密 PEM 口令对象 `{pem, passphrase}`）、JWK 与 RSA 分量对象。
  - RSA PKCS#1 v1.5（`http://www.w3.org/2001/04/xmlenc#rsa-1_5`）。
  - AES Key Wrap RFC 3394（`aes128-kw`/`aes192-kw`/`aes256-kw`，兼容 `kw-aes*` URI）：KEK 可来自原始 keyStore 密钥，或由 `password`/`passwords`/`secureContentKey` 口令经 PBKDF2 派生；`<kekparams>` 的扩展属性 `salt`（base64，缺省为 keyuuid 的 UTF-8 字节）、`iterations`（默认 10000）、`kdf`/`hash`（SHA-1/SHA-256/SHA-384/SHA-512，默认 SHA-256）控制派生。
  - 直接 CEK：`keyStore` 中按 `keyuuid` / 资源 path 映射，或 `options.secureContentKey` 直接提供 16/24/32 字节原始密钥（`Uint8Array`/`ArrayBuffer`/视图、`base64:...`/`hex:...` 字符串、JWK `{kty:"oct",k}`）。
- **密钥来源（不写回模型）**：
  - `options.secureContentKey`：原始 CEK、RSA 私钥（PEM/JWK/分量对象/RSA 实例）或口令字符串（对称 KEK 派生与 ZIP 密码）。
  - `options.password` / `options.passwords`：口令（对称 KEK 派生与 ZIP 加密条目候选）。
  - `options.keyStore`：结构化 `{ keys, contentEncryptionKeys, privateKeys, keyEncryptionKeys, consumers, passwords, privateKey }` 或扁平映射（键可为 keyuuid、资源 path、consumerid、keyid）。`consumers: [{consumerid, keyid, privateKey, key, password}]` 可按目标消费者精确匹配。
- **解密范围**：所有经 ZIP 读取的 part（外部 model part、纹理、slice part 等）都会先检查 keystore `resourcedata`：命中则解密并缓存；根 model part 被标记加密时按规范拒绝（“根 model part 不允许被 Secure Content 加密”）；`EncryptedFile` 关系存在但 keystore 无对应 `resourcedata` 时明确报错；解密后外部 part 继续做 XML 解析、`requiredextensions` 校验与几何/材质解析；加密纹理解密后再做 PNG/JPEG 解码。
- **错误与隐私**：缺少密钥且无任何密钥输入时抛出带 `keyuuid`、`consumerindex`、算法与可用选项提示的明确错误；错误密钥/错误私钥/篡改密文/篡改 tag/AAD 均抛出明确解密/认证错误；`onMissingSecureContentKey="skip"` 时加密纹理标记缺失并记录错误，加密 model part 仍因无法解析而明确失败。`model.metadata.secureContent` 仅包含 keystore 结构、算法 URI、IV/tag/aad 字节长度、密文包装字节数、消费者 ID、`decryptedParts` 等非秘密元数据，`keysStoredInModel: false`，绝不保存 CEK、私钥、口令或其 base64/hex 形式。
- **ZIP 层加密条目**：`ThreeMFZipReader`（three-mf 内实现，不改共享 utils）使用 `@jyostudio/io` 的 `ZipArchiveEntry.open(password)` 支持 ZipCrypto、WinZip AES（AE-1/AE-2，128/192/256 位）与 ZIP 强加密口令条目；候选密码来自 `options.password`/`passwords`/字符串 `secureContentKey`/`keyStore.passwords`/`consumers[].password`；缺少密码、密码错误或认证失败抛出明确错误。
- **可选算法边界**：MGF1-SHA224 不在规范强制列表（规范要求 MGF1-SHA1/SHA-256）；遇到 `mgf1sha224` 会抛出明确不支持错误。

## 几何、变换与绕序

- 仅输出 build item 展开后的网格；build 为空或缺失时输出空 `meshes`，不回退未引用对象。
- 行向量 4×3 变换，世界矩阵按 `component * parent` 合并；每个 build item 输出独立 `Mesh`（深克隆，数组互不共享）。
- 请求的顶点索引 `v1/v2/v3` 必须互不相同；重复索引抛带 part/object/triangle 上下文的错误。
- 负行列式（镜像）变换通过共享 `transformMeshInPlace` 交换每个面的第 2/3 个角索引（顶点、纹理、颜色等面角索引同步交换）并翻转切线 `w`，保持外法线与正 signed volume；beam 生成/裁剪三角形与切片顶点/填充三角形同样随实例变换烘焙（裁剪先在局部坐标完成再变换，镜像实例同样保持正体积）。
- 合并多个 leaf（网格 + beam、网格 + slice、组件实例）时，`vertices`、`colors`、`textureCoordinates`、`faces`（含面角/纹理/颜色偏移）以及 `lines`/`points` 均独立复制并偏移，不共享可变数组。
- 源坐标、源单位仅记录、不缩放；3MF 无法线，不生成顶点法线；CSG/切片生成的三角形均保持 XY/外法线右手绕序。

## 材质、图像与属性

- 基础材质 / 颜色组按资源顺序注册到 `model.materials`；同名基名按 `name`、`name (2)`… 分配唯一名称（`ParserState` 维护 `materialCount` 与按基名缓存后缀的 Map，均摊 O(1)）。
- **colorgroup / basematerials / compositematerials**：面角颜色写入 `mesh.colors` / `mesh.colorAlphas` 与 `face.colorIndices`，支持 `p1/p2/p3` 渐变与 alpha；composite 在线性 RGB 空间按权重混合，保留 `material.composite`（`matid/matindices/values/weights/components`）；basematerials 梯度降级计数保持。
- **multiproperties（逐像素烘焙）**：
  - `pids` 校验（禁止引用 multiproperties），`blendmethods` 支持 `mix` 与 `multiply`（缺省 mix；与图层数等长时忽略首项），`pindices` 越界校验与默认 0。
  - **像素级混合**：对每个 `multi` 条目，纹理图层按其 `tex2coord` UV + 源 `texture2d` 的 `tilestyleu/v`（wrap/mirror/clamp/none）与 `filter`（auto/linear/nearest，sRGB 空间过滤）采样解码图像；颜色/复合图层取常量 RGBA；按规范在**线性 RGB + alpha** 上执行 `mix`（`new*new.a + acc*(1-new.a)`）与 `multiply`；纹理作为 base（第 0 层）时 alpha 视为不透明、`tilestyle=none` 行为等同 clamp；非 base 层使用纹理 alpha 与 none 越界透明。`mix` 的 alpha 公式为 `new.a + acc.a*(1-new.a)`，`multiply` 为 `new.a*acc.a`；最终 RGB 转回 sRGB。
  - **合成纹理字节**：生成合法 RGBA8 PNG（`encodePngRgba`，stored deflate 块 + 真实 CRC），写入 `material.diffuseMap.embeddedContent`，`file = "3mf-baked://multi_<groupId>_<entryIndex>.png"`，`baked: true`，保留 `width/height/sourceTextureFiles`；面 `face.map` 指向该合成纹理；同时提供参考采样得到的 `material.diffuse` 与 `material.opacity`。合成尺寸默认按首个可解码纹理图层尺寸、最大边 `maxBakedTextureSize`（默认 256）等比缩小（`1x1` 也可）；全部原始图层与坐标仍保存在 `material.multiProperties`（`pids/pindices/blendMethods/layers/originalTextureFiles/bakedTexture`），原纹理字节仍在原 `TextureMap` 与 `metadata.textures` 中。
  - **缺失/损坏图像**：PNG/JPEG 解码失败不使解析失败；记录 `metadata.textureDecodeErrors`、`metadata.textures[].decoded=false/decodeError`、对应 `multiProperties.layers[].decoded=false/decodeError`；无可用解码纹理图层时回退到颜色图层混合（保持旧行为）且不生成合成纹理；`decodeTextures:false` 跳过解码；`bakeMultiPropertiesTextures:false` 仍做参考采样但不生成 PNG；缺失纹理仍记录 `metadata.missingTextureParts`。
- **内置图像编解码（零新增依赖）**：
  - PNG（`three-mf-image.ts` + 共享 `src/utils/inflate.ts`）：签名与逐块 CRC 校验、IHDR 位深 1/2/4/8/16、灰度/RGB/索引/灰度+Alpha/RGBA、PLTE/tRNS、Adam7 隔行、5 种滤波器；DEFLATE/zlib 编解码直接使用 `@jyostudio/io` 的 `DeflateStream`/`ZLibStream`。
  - JPEG：vendored `jpeg-js 0.4.4` 解码器（共享实现 `src/utils/jpeg.ts`，`three-mf-jpeg.ts` 为兼容 re-export；Apache-2.0/BSD-3-Clause，许可文本见 `licenses/`），支持 baseline 与 progressive，输出 RGBA8。
  - 导出 API：`decodeImageData`、`decodePng`、`encodePngRgba`、`sampleDecodedImage`、`inflateRaw`、`zlibInflate`、`zlibStore`；纹理采样按 3MF `tilestyleu/v` 与 `filter` 语义实现，线性过滤在 sRGB 空间。
- **texture2d / texture2dgroup**：校验 `path`/`contenttype`（仅 `image/png`、`image/jpeg`）/平铺/过滤；路径按来源 model part 目录 OPC 规则解析（绝对/相对/`../` 归约与大小写不敏感回退）；包内字节（若加密先经 Secure Content 解密）写入 `TextureMap.embeddedContent`，缺失时回退 `options.resources`/`resolveResource`/`data:` URI 并记录 `metadata.missingTextureParts`；`TextureMap` 含 `file/embeddedContent/textureType/wrapModeU/V/options/tileStyleU/V/filter/contentType/threeMfTextureId/decoded/imageWidth/imageHeight/decodeError`。模型元数据 `metadata.textures` 记录字节数、是否包内/缺失、`decoded/imageWidth/imageHeight/decodeError`。
- **displayproperties / PBR**：
  - `pbspecular` → `specular` + `roughness = 1 - glossiness`；`pbmetallic` → `metallic` + `roughness`；`pbspeculartexture` → `specularMap` + `roughnessMap` + `diffuseFactor/specularFactor/glossinessFactor`（两贴图 id 相同时记录 `sharedSpecularGlossinessTexture: true`、`specularFromRGB`、`glossinessFromAlpha`）；`pbmetallictexture` → `metallicMap` + `roughnessMap` + `baseColorFactor/metallicFactor/roughnessFactor`（同时回填 `metallic`/`roughness` 因子）；`translucent` → `roughness` + 衰减/折射率元数据。
  - 每个带显示属性的材质同时获得结构化 `material.pbr`：`kind`、`displayPropertiesId`、`name`、`workflow`（`specular-glossiness` / `metallic-roughness` / `translucent`）、`specularColor`、`specularColorLinear`、`glossiness`、`roughness`、`specularExponent`、`metallic`/`metallicness`、`diffuseFactor(+Linear)`、`specularFactor(+Linear)`、`glossinessFactor`、`baseColorFactor(+Linear/baseColorAlpha)`、`metallicFactor`、`roughnessFactor`、`attenuation`、`refractiveIndex`、`transmission`、`maps`（解析后的贴图路径）等；原始 `material.displayProperties` 保留。
  - metadata：`metadata.pbrMaterials`（按材质列出 `pbr`）、`metadata.displayPropertiesGroups`（每组的原始 entries + 贴图解析文件名 `*TextureIdFile`）；`metadata.displayPropertyMismatchCount` 记录条目数不匹配。微表面 BRDF 求值像素由消费端渲染器完成（loader 不生成渲染像素，完整参数/贴图/alpha 不丢失）。
- 材质组摘要记录在 `metadata.materialGroups`；纹理资源摘要记录在 `metadata.textures` 与 `metadata.textureDecodeErrors`。

## Beam Lattice

- 解析 `beamlattice` / `beams` / `beam` / `balls` / `ball` / `beamsets` / `beamset` / `ref` / `ballref`；`minlength` 为局部队列长度阈值（长度 < minlength 跳过几何但保留元数据与 `skipped: true`）；`v1==v2`、索引越界、`r2` 无 `r1`、缺默认 radius、`ballmode != none` 缺 `ballradius`、beamset 引用越界均抛错。
- **自适应曲面细分**（取消固定低分段限制）：
  - 弦高误差 `s = r·(1 - cos(θ/2))`；径向分段 `N = ceil(π / acos(1 - s/r))`，整球环数 `ceil(π / (2·acos(1 - s/r)))`，半球环数 `ceil((π/2) / (2·acos(1 - s/r)))`，带最小/最大夹取（默认最小径向 6、最小环 2，最大径向 256、最大环 128，可选项调节）。
  - 精度来源优先级：`options.beamLattice.precision`（explicit）> beamlattice `precision` 属性（attribute）> 默认相对弦高 `2% · r`（relative）；`adaptive:false` 或固定 `radialSegments` 时回退固定模式（默认 12 径向 / 6 球环 / 4 半环，或指定值）。`radialSegments`/`sphereRings`/`hemisphereRings` 可固定覆盖。
  - 元数据 `geometry.radialSegments/sphereRings/hemisphereRings` 记录实际使用的最大分段/环数，`geometry.tessellation = { adaptive, precisionMode, precision?, relativePrecisionRatio: 0.02, minRadialSegments, maxRadialSegments }`。
- **封闭、无重叠的端盖**：`cap=butt` 为共享侧面环顶点的平面圆盘；`cap=hemisphere` 从侧面环（共享赤道顶点索引）生成半球；`cap=sphere` 的圆锥台 ∪ 端球的并集外表面与 `hemisphere` 同为“侧面 + 端点半球”，**不再生成平盘 + 整球的重叠体**，每个梁为流形封闭网格（每条边恰被 2 个三角形共享），体积/法线正确。`cap1/cap2` 可逐端覆盖；ballmode mixed/all 生成独立整球（极点/经线环共享顶点，封闭无重叠）。
- **3D 裁剪（`clippingmode=inside/outside` + `clippingmesh`）**：
  - 按规范校验：mode 非 none 必须指定 `clippingmesh`；`clippingmesh`/`representationmesh` 必须引用**当前文件中更早声明的** `type="model"` mesh 对象，不能自引用、不能是 components 对象、不能包含 beamlattice。
  - 在局部坐标系对每个封闭图元（每根梁、每个球）分别与 clippingmesh 的封闭体做稳健 BSP CSG：`inside` = 交集（intersect），`outside` = 差集（subtract）；重叠梁/球按 3MF positive fill 并集语义保留为各自裁剪后的封闭分量，避免把多个重叠壳当作单一实体造成内部面误判。
  - **属性继承**：lattice 表面保留梁/球属性（beam/ball → lattice → object 的 `pid/pindex` 与 `p1/p2`）；裁剪切面（来自 clippingmesh 的三角形）继承 clippingmesh 的 triangle/object `pid/pindex/p1/p2/p3`；clippingmesh 无属性时切面为 `noProperty`（材质 `undefined`），不会错误继承 lattice/object 默认属性。
  - 裁剪输出保留凸多边形扇形三角化结果、绕序与 above 属性；CSG 带退化过滤、迭代式 BSP、深度/多边形数量保护（400k 上限）与 `options.signal` 中止检查。
  - 元数据 `metadata.beamLattices[].clipping = { mode, clippingMesh, applied, reason?, inputTriangles, clippingMeshTriangles, outputTriangles, outputPolygons, outputVertices, skippedDegenerateInputs }`；`options.beamLattice.clipping=false` 时保留未裁剪几何并记录 `applied:false, reason`。
- **`representationmesh` 替代网格**：
  - 引用对象（更早声明的 type=model mesh 对象）的顶点/三角形与属性（`pid/pindex/p1/p2/p3`）直接并入当前对象网格，替换 lattice 三角化几何（`geometry.mode = "representation"`），core mesh 三角形仍保留；替代网格属性按替代对象自身属性解析（无属性时回退到当前对象默认属性；都无则 `noProperty`）；`representationMeshInfo = { objectId, applied: true, sourceVertexCount, sourceTriangleCount }`，同时保留全部 beams/balls/beamsets 定义元数据。`options.beamLattice.useRepresentationMesh=false` 时忽略替代网格并三角化 lattice，记录 `applied:false`。
  - 与 clipping 同存时以 representationmesh 替换为准并在 `clipping.reason` 说明不再对代表网格裁剪。替代网格与 lattice 同样经历 build item/component 变换（含镜像绕序修正）。
- 生成几何与属性绑定：所有生成面共享与核心网格相同的顶点数组与属性解析流程；缩放会按矩阵作用于半径/球半径；多个 build item/component 实例各自深克隆不共享数组。
- 元数据：`model.metadata.beamLattices`（对象级）与 `mesh.beamLattices`（实例复制）保留全部 lattice 属性、beams、balls（含 generated 标记）、beamsets（任意属性原样保留）、`clipping`/`representationMeshInfo`/`geometry` 统计；`metadata.beamLatticeCount`。

## Slice Extension

- 解析每个 model part 的 `s:slicestack`（同一 stack 不可混合 `slice` 与 `sliceref`）、`s:slice`（`ztop` 严格递增）、2D `vertices`、`polygon startv`、`segment v2` 与可选 `p1/p2/pid`（保留扩展属性）；对象通过 `s:slicestackid`、`s:slicepath` 引用 stack，`s:sliceref` 只允许一层外部引用（嵌套抛错，后续 ztop 仍须严格递增）；外部 slice part 经现有 `p:path` 加载器加载并校验 `requiredextensions`。
- **填充三角化**：
  - 对 `type="model"` / `"solidsupport"` 的闭合 polygon 执行 **3MF Positive fill rule**（winding number > 0 视为内部；CW-only 轮廓不填充；孔洞为外侧 CCW 环内的 CW 环；岛屿/多环/重叠按 winding 累积）；`sliceFillRule` 可设为 `positive`（默认）/`nonzero`/`evenodd`。
  - 后端：无相交的简单多环/孔洞/岛屿用共享 **earcut 3.0.2**（`src/utils/earcut.js`，ISC）快速三角化；自交、重叠或复杂嵌套用**平面扫描梯形分解**精确计算交点、按 winding 求交并输出互不重叠的逆时针三角形；`options.sliceTriangulation = "auto" | "earcut" | "arrangement"`。输出三角形按面积/覆盖精确求和。
  - 轮廓线段仍输出到 `mesh.lines`；填充三角形追加到 `mesh.faces`（`face.material` 取所在 polygon 首段 p1 属性、`face.colorIndices` 使用边界顶点颜色映射得到的角颜色；颜色变化时设置 `face.colorInterpolation = true`）。`type="support"` 按规范不填充；开放 polygon 跳过填充并记录 `fillSkipReason`；`options.sliceFill=false` 禁用填充并记录原因。
  - ztop 作为 Z 平面（`(x, y, ztop, 1)`）；build item / component 变换（XY 缩放/平移、Z 平移、镜像绕序修正）烘焙到顶点；组件对象同时拥有自身与子对象 slicestack 时组件层优先；mesh + slice 同时存在时两者都输出。
- **逐段属性/渐变绑定**：
  - 每条 segment 解析有效 `pid = segment.pid ?? object.pid`、`p1 = segment.p1 ?? object.pindex`、`p2 = segment.p2 ?? p1`，解析到材质名/颜色/alpha（含 bounds 校验；纹理组不用于切片属性但不阻塞并记录 unsupported）。
  - `mesh.lineProperties`（同步到 `mesh.slices[].lineProperties`）逐线保留：`{ ztop, polygon, segment, vertexIndices, pid, p1, p2, p1Material, p2Material, p1Color, p2Color, p1Alpha, p2Alpha, gradient, interpolation: "linear", colorStops: [{t:0,...},{t:1,...}] }`；`segmentMaterials` 保留 `material/color` 并扩展 `p1Material/p2Material/p1Color/p2Color/p1Alpha/p2Alpha/gradient/interpolation`。
  - 填充三角形面角颜色来自切片原始顶点颜色表（出边 p1 优先、入边 p2 补缺）与新增交点的默认 p1 颜色，经 `face.colorIndices` + `face.colorInterpolation` 表达可插值渐变；`mesh.colors/colorAlphas` 随合并偏移。
- 元数据：`model.metadata.sliceObjects` 与 `mesh.slices` 保留每层 `ztop/zbottom/polygons/segments`，以及 `filledTriangleCount/fillArea/fillMethod/fillEnabled/fillSkipReason/sliceFillStats[{ztop,polygonCount,closedPolygonCount,triangleCount,area,method,openPolygonCount,skippedDegenerateRingCount}]/lineProperties/segmentMaterials`；`metadata.sliceFillTriangleCount`、`metadata.sliceFillArea` 汇总。

## Production Alternatives 自动切换

- 解析 `pa:alternatives` / `pa:alternative`（`objectid` 必填，`UUID`/`path`/`modelresolution` 可选，`modelresolution` 仅允许 `fullres/lowres/obfuscated`）与 object `modelresolution`（同样校验枚举）。
- **选择算法**（build item 与 component 目标均生效）：
  - 候选 = alternatives 声明顺序 + 封闭对象（最低优先级）；候选分辨率 = `alternative.modelresolution ?? 目标对象.modelresolution ?? "fullres"`；封闭对象分辨率 = `object.modelresolution ?? "fullres"`。
  - `options.modelResolution="auto"`（默认）按 `fullres > lowres > obfuscated` 排序，同分辨率按声明顺序（替代优先于封闭对象）。
  - 显式 `modelResolution="fullres"|"lowres"|"obfuscated"` 只选择匹配候选；无匹配时抛明确错误并列出可用分辨率，除非 `allowResolutionFallback=true`（此时按 auto 优先级回退）。
  - `path` 指向外部 model part（OPC 绝对路径，经 `loadPartByPath` 加载并校验 required extensions/加密）；加密或缺失的替代 part 自动跳过并记录 `decision:"skipped"` 原因，回退下一候选（Secure Content + Alternatives 规范语义）；替代目标自身包含 alternatives 时按规范 MUST NOT 抛错。
  - `options.useAlternatives=false` 时忽略 alternatives，仅使用封闭对象（用于需要组件展开的旧行为/调试）。
- 元数据：`metadata.production.alternatives` 保留全部 alternatives 原始记录；`metadata.production.alternativeSelections` 记录 skipped/selected（含 `selectedKind: "alternative"|"object"`, `alternativeIndex`, `selectedObjectId`, `selectedPartPath`, `modelResolution`, `requestedResolution`, `uuid/path`）；`metadata.alternativeSelectionCount`、`metadata.requestedModelResolution`；输出网格 `mesh.modelResolution` 与 `mesh.buildItem = { index, objectId, path?, uuid?, objectUuid?, resolvedObjectId, resolvedPath, selectedKind, modelResolution, alternativeIndex? }`。

## Triangle Sets（Core 1.3）

- 解析 `<mesh>/<t:trianglesets>/<t:triangleset name identifier>` 下的 `<t:ref index>` 与 `<t:refrange startindex endindex>`（inclusive）；`name`/`identifier` 非空、identifier 在 mesh 内唯一；ref/refrange 范围校验 `<triangles>` 声明三角形数；ref 与 refrange 按出现顺序展开并去重；未知子元素报错；`options.parseTriangleSets=false` 跳过。
- 元数据：`metadata.triangleSets` + `metadata.triangleSetCount`；对象级 `parsedObject.triangleSets`；每条 `{ partPath, objectId, objectName, index, name, identifier, refs, refRanges, triangleCount }`。

## `load()` 与资源

- 主文件通过 `requireResource(url, options, options.baseUrl, true)` 读取；成功后以主文件的实际 URL `effectiveBaseUrl = resolveResourceUrl(options.baseUrl, url) || options.baseUrl || url` 传入 `parse()`，写入 `metadata.sourceUrl`/`metadata.baseUrl`，包外纹理回退等相对资源也以它为基准。
- `parse()`/`load()` 均尊重 `options.signal`（入口、资源加载、纹理读取/像素烘焙、beam/slice 大循环、CSG 迭代中检查中止并传播 `signal.reason`）；`load()` 透传全部 `ThreeMFLoaderOptions` 与资源选项。
- 包内纹理/外部 model part/slice part/加密资源只从 ZIP 条目读取并（按需）解密；包外纹理字节仅通过 `options.resources`/`resolveResource`/`data:` URI 同步提供，不额外发起网络请求。

## 真正剩余限制与原因

以下均属于规范外部或消费端职责，不是解析缺口：

- **微表面 BRDF 渲染**：`pbspecular/pbmetallic/pbspeculartexture/pbmetallictexture/translucent` 的完整参数已映射到 `Material` 字段、`material.pbr` 与 metadata，但 BRDF 着色/GI/色调映射需由渲染器执行，loader 不生成渲染像素。
- **法线/切线**：3MF 格式本身不包含顶点法线或切线（只定义三角形绕序）；loader 保留绕序并输出三角形，由渲染器/消费端按几何计算平滑或平面法线。
- **Core 网格类型**：Core 规范仅定义三角网格（`<triangles>` 只允许 `<triangle>`；含 beamlattice 时允许空三角形）；不存在其他合法 Core mesh 类型。未列入支持矩阵的官方扩展（Boolean operations、Displacement、Volumetric、Toolpath 等）若出现在 `requiredextensions` 中会按 3MF “MUST NOT process” 规范立即拒绝，这是规范要求而非缺陷；非 required 时其未知元素不会产生伪造几何（`<mesh>` 下未知扩展子元素被忽略；若对象内容依赖未知扩展形状则明确报错）。
- **密钥管理生态**：私钥/口令/证书的分发与轮换、DRM 策略由调用方生态提供（Secure Content 规范亦明确将真实密钥管理留给外部生态）；loader 支持规范要求的 RSA-OAEP-SHA1/SHA-256 + AES-256-GCM（并扩展 CBC、AES-KW、RSA PKCS#1 v1.5 与直接 CEK），不持久化任何密钥；可选 MGF1-SHA224 未实现并明确报错。
- **合成纹理分辨率上限**：为控制多条目 × 大纹理的内存/耗时，multiproperties 合成 PNG 默认按 `maxBakedTextureSize=256` 下采样；原始所有图层、坐标、纹理字节与元数据均完整保留，可按需调高上限或由渲染器直接实时混合。
- **重叠 lattice 图元体积并集**：3MF 以 Positive fill rule 将重叠梁/球定义为并集；loader 输出逐图元封闭表面（裁剪后仍保持并集语义），不构造全局单一无自交外壳；切片/打印体积求并集由消费端完成。

## 测试

- `test/3mf-3ds-regression.mjs`：原有 3MF/3DS 回归（assembly/fallback 夹具、变换/镜像、材质注册线性性能、load()、3DS 二进制与错误路径）；3MF 段保持通过（未支持扩展组合用例改为真正未知资源）。
- `test/3mf-extension-regression.mjs`（`MODEL_LOADER_DIST` 可指向私有构建产物）：
  1. 已有 `extensions-complete.3mf`：自适应梁（precision 属性/默认相对）、球/半球端盖、镜像、slice 填充、材质/纹理损坏降级、production alternatives 自动切换（含 `useAlternatives:false` 旧组件展开）。
  2. 新 `extensions-advanced.3mf`：有效 PNG/JPEG 解码与 multiproperties 像素烘焙、共享 spec/gloss PBR、inside/outside 裁剪（镜像实例）、representationmesh、球端盖、带孔多 slice 渐变填充、Triangle Sets、alternatives 优先级、Secure Content 加密外部 model part + 加密纹理。
  3. 内存用例：Secure Content AES-GCM/CBC 认证/篡改/缺密钥/错密钥、RSA-OAEP（SHA-1/SHA-256/独立 MGF1）、AES-KW+PBKDF2 口令、加密纹理、keystore/关系/根 part 错误、ZIP 层 WinZip AES-256 与 ZipCrypto 条目；Beam 自适应精度/封闭流形/球端盖无重叠/非对称镜像裁剪/球裁剪/168 三角球体复杂裁剪与性能/属性继承/引用错误；PNG/JPEG/inflate 编解码与平铺过滤采样；multiproperties data URI/选项/损坏/缺失/none/base alpha/multiply；slice 孔洞/重叠/蝴蝶结/岛屿/evenodd/nonzero/support/开放/禁用；alternatives 外部 path/跳过缺失/禁止嵌套/显式与回退；PBR 字段与 metadata；Triangle Sets 错误。
- 夹具生成器：
  - `node test-assets/formats/three-mf-3ds/generate-3mf-extension-fixture.mjs` → `extensions-complete.3mf`
  - `node test-assets/formats/three-mf-3ds/generate-3mf-advanced-fixture.mjs` → `extensions-advanced.3mf`
- 验证：`npx tsc --noEmit`；私有 esbuild 构建到临时目录后运行上述两个回归文件（现有测试命令 `npm run test:3mf-3ds` / `npm run test:3mf-ext`）。
