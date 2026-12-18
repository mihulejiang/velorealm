# 第三方前端库（随包，不经 npm 安装）

| 目录 | 来源与版本 | 许可 | 用途 |
| --- | --- | --- | --- |
| `maplibre/` | maplibre-gl | BSD-3-Clause | 2D/2.5D 地图 |
| `three/` | three@0.187.0（`build/` 与 `examples/jsm` 中用到的插件） | MIT | 3D 实景渲染 |
| `postprocessing/` | postprocessing@6.39.6（pmndrs，`build/index.js`） | Zlib | 3D 实景后处理（多重采样、色调映射） |
| `n8ao/` | n8ao@2.1.1（`dist/N8AO.js`） | CC0-1.0 | 屏幕空间环境光遮蔽 |
| `ez-tree/` | @dgreenheck/ez-tree@1.1.0（`build/ez-tree.es.js`，内嵌树皮与叶片贴图） | MIT | 程序化真实树种 |

裸模块名（`three`、`postprocessing`、`three/examples/jsm/postprocessing/Pass.js`）由 `index.html` 的导入映射解析到这里。
