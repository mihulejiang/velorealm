# VeloRealm

虚拟骑行应用（当前桌面外壳版本 `v0.1.0`）：用蓝牙 FTMS 智能骑行台和心率带，在 3D 地形上骑真实路线，坡度实时下发给骑行台。与 [VeloTrace](https://github.com/mihulejiang/velotrace)、VeloCut 同属 Velo 套件暗色体系，采用 VeloRealm 品牌蓝视觉标识。

> 状态：核心骑行、训练与桌面壳功能已完成，但还没有在真实骑行台上测试过。蓝牙配对、各品牌固件兼容和实际骑感仍待真机验证。

## 功能

- **设备**：FTMS 骑行台（坡度模拟、ERG 目标功率与防螺旋死锁保护）与蓝牙心率带；没有设备时可用键盘模拟骑行台。
- **路线**：MapLibre 3D 地形，卫星、地形、暗色三种底图；预置北京三条路线（戒台寺爬坡、妙峰山爬坡、十三陵水库环湖）；可在网页内导入 GPX 生成路线；环线支持多圈。
- **训练**：课表库（文本语法，导入 ZWO / ERG / MRC），ERG 或坡度模式执行，骑行中可调强度、延长或跳过步骤；训练计划周视图；运动员档案（FTP 历史、心率区间、W′）；骑手参数、功率区间、自动暂停、下坡阻力系数。
- **记录与分析**：骑行历史、个人最好成绩、幽灵骑手；完赛后显示 NP / IF / TSS、功率曲线、有氧解耦、W′bal、心率区间和逐步完成表；导出 FIT（含课表和按步骤分圈）/ TCX；一键复制训练数据给 AI 助手；桌面版支持检测本机运行中的 VeloTrace 并直接同步 FIT。
- **备份与稳定性**：支持整库 JSON 备份导出与校验后合并恢复（可在网页版与桌面版间迁移数据）；骑行中途意外关闭后可恢复；骑行时防息屏（浏览器 Wake Lock + 桌面版 `powerSaveBlocker`）。

## 运行

**网页版**（Chrome / Edge 桌面版；Safari 和 iOS 不支持 Web Bluetooth）：

```bash
python3 tools/serve.py
```

`tools/serve.py` 默认绑定 `127.0.0.1:8765`，发送 `Cache-Control: no-store` 避免缓存旧模块，且与桌面壳一致严格只开放 `/app/` 与 `/routes/`。启动后打开 http://127.0.0.1:8765/app/。

**桌面版**（Electron `v0.1.0`，macOS 14+ / Windows）：见 [desktop/README.md](desktop/README.md)。

**测试**：

```bash
npm --prefix app test
npm --prefix desktop/electron test
```

## 目录

| 目录 | 内容 |
| --- | --- |
| `app/` | 网页应用（原生 ES 模块，无构建步骤） |
| `routes/` | 预置路线：轨迹、高程、来源与署名 |
| `tools/` | 本地无缓存静态服务（`serve.py`）与路线生成工具（DEM 下载、路线构建、实骑剖面提取） |
| `desktop/` | Electron 桌面外壳与打包脚本 |

调研、方案与各阶段记录见 [虚拟骑行调研与方案.md](虚拟骑行调研与方案.md)。

## 数据与第三方

- **地图与地形**：运行时在线加载 Esri 影像与底图、AWS Terrarium 地形瓦片，需要联网（离线或底图加载超时时仍可正常进入骑行与剖面视图）。
- **路线**：路线几何由 BRouter 基于 © OpenStreetMap contributors（ODbL）生成，署名见各路线的 `source.json`。戒台寺（`osm5618005`）与妙峰山（`osm5618027`）的实骑校准剖面均派生自 OSM 公开 GPS 轨迹，其再分发许可尚未核实。
- **前端依赖**：MapLibre GL JS（BSD-3-Clause）、Inter 字体（OFL），许可证随文件放在 `app/vendor/`；图标路径取自 Lucide（ISC）。
- **合规**：地图服务在中国大陆公开发布前，需处理审图号与 GCJ-02 坐标等要求，详见方案文档第 4 节。

## 许可证

尚未选定。
