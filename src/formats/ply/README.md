# PLYLoader 实现说明

`PLYLoader` 支持 ASCII、`binary_little_endian`、`binary_big_endian`，可解析任意顺序的 `vertex` / `face` / `edge` 与其他未知 element，并保留源文件的多边形面、顶点/面法线、UV、颜色与边。

## 颜色归一化规则（F-06）

颜色编码按**颜色属性组**独立判定，互不影响：

- **顶点颜色组**（`red/green/blue[/alpha]` 或 `diffuse_*` 别名）与**面颜色组**各自拥有独立的编码判定；面颜色只影响面，不会改变顶点颜色的归一化比例。
- 同一颜色属性组内，RGB 与可选 alpha 共享判定：
  - 浮点通道全部在 `0..1` 内（没有通道 `> 1`）时，组内所有浮点通道按原值保留（`0..1`）。
  - 只要组内任一浮点通道 `> 1`，组内所有浮点通道（包括 alpha）统一按 `0..255` 理解并除以 `255`。
  - 整型通道始终按 `0..255` 理解并除以 `255`，与浮点通道的判定独立。
  - 所有颜色通道取值必须在 `0..255` 内，否则抛出 `PLY` 错误。
- `face` 颜色存在于每个面上（`Face.colorIndices` 指向追加到 `mesh.colors` 的面颜色），与顶点颜色互不覆盖。

### metadata 字段

- `metadata.vertexColorEncoding`：顶点颜色组编码；无顶点颜色时为 `null`。取值为 `"integer-0-255"`、`"float-0-1"`、`"float-0-255"`、`"mixed-int-0-255-float-0-1"` 或 `"mixed-int-0-255-float-0-255"`。
- `metadata.faceColorEncoding`：面颜色组编码；无面颜色时为 `null`，取值同上。
- `metadata.colorEncoding`：兼容摘要字段：
  - 无任何颜色时为 `null`；
  - 只有一组有颜色时等于该组编码；
  - 两组都有颜色且编码一致时等于该编码；
  - 两组编码不一致时为 `"mixed(vertex=<顶点编码>,face=<面编码>)"`，例如 `"mixed(vertex=float-0-1,face=float-0-255)"`。

示例：顶点浮点颜色 `(1, 0, 0)`（0..1）与面浮点颜色 `(255, 128, 0)`（0..255）混用时，顶点红保持 `1`，面红归一为 `1`、绿归一为 `128/255`；同时 `vertexColorEncoding="float-0-1"`、`faceColorEncoding="float-0-255"`、`colorEncoding="mixed(vertex=float-0-1,face=float-0-255)"`。

## 输出与限制

- `mesh.vertices` 每顶点 4 个 float（xyzw）；`mesh.colors` 每颜色 3 个 float；有 alpha 时写入 `mesh.colorAlphas`（每颜色 1 个 float）。
- 没有对应属性的图层字段为 `undefined`（如无颜色时 `mesh.colors` 为 `undefined`），`mesh.faces[i].colorIndices` 在有面颜色时指向面颜色项，否则在存在顶点颜色时指向顶点颜色。
- 点云（无 face/edge）生成 `points`，仅 edge 生成 `lines`；面保留源多边形不强制三角化，零面积退化面、重复/越界索引、截断数据与非法数值会抛出带上下文的 `Error`。
- 未知 element 按声明类型跳过；不解析 `obj_info`/`comment` 为几何属性，只保留在 metadata。
