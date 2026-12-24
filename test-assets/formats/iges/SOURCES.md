# IGES 测试夹具来源

## `instanced-assembly-subfigures.igs`

- **来源**：tangency-labs/models（Pull Request #1 分支 `iges-instanced-assembly-subfigures`，提交 `4f25d06558dbc2df69b8ef687788e66251a2c056`）
  - 文件 URL：https://raw.githubusercontent.com/raykholo/models/4f25d06558dbc2df69b8ef687788e66251a2c056/iges/instanced-assembly-subfigures/instanced-assembly-subfigures.igs
  - 仓库许可：**CC0-1.0**（https://github.com/tangency-labs/models ，README 声明全部内容以 CC0-1.0 发布）
  - 生成脚本：`scripts/generators/instanced_assembly_subfigures.py`（由作者 raykholo 生成，IGES 5.3，单位 mm）
- **SHA-256**：`8457accbaed7d2b99f4e0afc6ad99db976249cadb4f37ba7e667644e07107a4a`
- **内容**：5 个平面多面体 B-Rep（186，190 平面/110 边/502-514 拓扑）定义，经 7 个嵌套子图定义（308）与 13 个 408 实例（含 124 旋转/平移）放置为 23 个实体实例；1016 行，82296 字节。
- **作者给出的核对值**：23 solids、166 faces（38 个唯一边界表示的面）、总体积 396,937.070 mm³（各实例体积之和）、包围盒 x −100…100、y −70…70、z −8…145.095 mm。

其余 IGES 夹具均由 `model-loader/test/iges-regression.mjs` 内置的 80 列 IGES 5.3 生成器在内存中合成（不依赖外部数据）。
