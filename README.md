# VeloRealm

虚拟骑行原型：用蓝牙 FTMS 智能骑行台和心率带，在 3D 地形上骑真实路线，坡度实时下发给骑行台。界面风格对标 [VeloTrace](https://github.com/mihulejiang/velotrace)。

> 状态：功能已做完，但还没有在真实骑行台上测试过。蓝牙配对、各品牌固件兼容和实际骑感都待验证。

## 功能

- **设备**：FTMS 骑行台（坡度模拟、ERG 目标功率）与蓝牙心率带；没有设备时可用键盘模拟骑行台。
- **路线**：MapLibre 3D 地形，卫星、地形、暗色三种底图；预置北京三条路线（戒台寺爬坡、妙峰山爬坡、十三陵水库环湖）；可在网页内导入 GPX 生成路线；环线支持多圈。
- **训练**：课表库（文本语法，导入 ZWO / ERG / MRC），ERG 或坡度模式执行，骑行中可调强度、延长或跳过步骤；训练计划周视图；运动员档案（FTP 历史、心率区间、W′）；骑手参数、功率区间、自动暂停、下坡阻力系数。
- **记录与分析**：骑行历史、个人最好成绩、幽灵骑手；完赛后显示 NP / IF / TSS、功率曲线、有氧解耦、W′bal、心率区间和逐步完成表；导出 FIT（含课表和按步骤分圈）/ TCX；一键复制训练数据给 AI 助手。
- **稳定性**：骑行中途意外关闭后可恢复；骑行时防息屏。

## 运行

**网页版**（Chrome / Edge 桌面版；Safari 和 iOS 不支持 Web Bluetooth）：

```bash
python3 -m http.server 8765 --bind 127.0.0.1
```

然后打开 http://localhost:8765/app/。

**桌面版**（Electron，macOS / Windows）：见 [desktop/README.md](desktop/README.md)。

**测试**：

```bash
cd app && npm test
```

## 目录

| 目录 | 内容 |
| --- | --- |
| `app/` | 网页应用（原生 ES 模块，无构建步骤） |
| `routes/` | 预置路线：轨迹、高程、来源与署名 |
| `tools/` | 路线生成工具（DEM 下载、路线构建、实骑剖面提取） |
| `desktop/` | Electron 桌面外壳与打包脚本 |

调研、方案与各阶段记录见 [虚拟骑行调研与方案.md](虚拟骑行调研与方案.md)。

## 数据与第三方

- **地图与地形**：运行时在线加载 Esri 影像与底图、AWS Terrarium 地形瓦片，需要联网。
- **路线**：路线几何由 BRouter 基于 © OpenStreetMap contributors（ODbL）生成，署名见各路线的 `source.json`。戒台寺的实骑校准剖面派生自 OSM 公开 GPS 轨迹，其再分发许可尚未核实。
- **前端依赖**：MapLibre GL JS（BSD-3-Clause）、Inter 字体（OFL），许可证随文件放在 `app/vendor/`；图标路径取自 Lucide（ISC）。
- **合规**：地图服务在中国大陆公开发布前，需处理审图号与 GCJ-02 坐标等要求，详见方案文档第 4 节。

## 许可证

尚未选定。
