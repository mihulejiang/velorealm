# VeloRealm

[English](README.en.md) · 中文

虚拟骑行应用（当前桌面外壳版本 `v1.0.0`）：用蓝牙 FTMS 智能骑行台和心率带，在 3D 地形上骑真实路线，坡度实时下发给骑行台。与 [VeloTrace](https://github.com/mihulejiang/velotrace)、VeloCut 同属 Velo 套件暗色体系，采用 VeloRealm 品牌蓝视觉标识。

> 状态：核心骑行、训练与桌面壳功能已完成。作者已在自己的骑行台上完成真机验证（2026-12-14 确认）；其它品牌与固件的兼容性没有逐一测过，遇到问题请附设备日志反馈。当前发布的都是预发布版。

## 功能

- **设备**：FTMS 骑行台（坡度模拟、ERG 目标功率与防螺旋死锁保护）与蓝牙心率带；没有设备时可用键盘模拟骑行台。
- **路线**：MapLibre 3D 地形，卫星、地形、暗色三种底图；预置北京三条路线（戒台寺爬坡、妙峰山爬坡、十三陵水库环湖）；可在网页内导入 GPX 生成路线；环线支持多圈。
- **训练**：课表库（文本语法，导入 ZWO / ERG / MRC），ERG 或坡度模式执行，骑行中可调强度、延长或跳过步骤；训练计划周视图；运动员档案（FTP 历史、心率区间、W′）；骑手参数、功率区间、自动暂停、下坡阻力系数。
- **记录与分析**：骑行历史、个人最好成绩、幽灵骑手；完赛后显示 NP / IF / TSS、功率曲线、有氧解耦、W′bal、心率区间和逐步完成表；导出 FIT（含课表和按步骤分圈）/ TCX；一键复制训练数据给 AI 助手；桌面版支持检测本机运行中的 VeloTrace 并直接同步 FIT。
- **上传到 intervals.icu**：在“设置 → 连接 intervals.icu…”填入个人 API Key 后，完赛页和骑行记录里可一键上传 FIT。Key 只存在本机、只发往 intervals.icu，不进数据备份。Strava 与 Garmin Connect 目前仍需导出 FIT 后手动上传。
- **语言与单位**：界面支持中文 / English（默认跟随浏览器或系统语言），距离、海拔、速度、体重可在公制与英制间切换；两项都在“设置”里，切换后页面会刷新，骑行中不能切换。记录与导出文件始终为公制。
- **备份与稳定性**：支持整库 JSON 备份导出与校验后合并恢复（可在网页版与桌面版间迁移数据）；骑行中途意外关闭后可恢复；骑行时防息屏（浏览器 Wake Lock + 桌面版 `powerSaveBlocker`）。

## 运行

**网页版**（Chrome / Edge 桌面版；Safari 和 iOS 不支持 Web Bluetooth）：

```bash
python3 tools/serve.py
```

`tools/serve.py` 默认绑定 `127.0.0.1:8765`，发送 `Cache-Control: no-store` 避免缓存旧模块，且与桌面壳一致严格只开放 `/app/` 与 `/routes/`。启动后打开 http://127.0.0.1:8765/app/。

**桌面版**（Electron `v1.0.0`，macOS 14+ / Windows）：见 [desktop/README.md](desktop/README.md)。

**测试**：

```bash
npm --prefix app test
npm --prefix desktop/electron test
npm --prefix desktop/electron run smoke   # 界面冒烟：隐藏窗口里用键盘模拟各骑一次中文与英文，需要图形环境
node app/test/i18n-scan.mjs               # 列出没包进 t`…` 的中文文案与缺英文的词条
```

## 设备与平台范围

- **骑行台**：只支持标准蓝牙 FTMS（Fitness Machine Service）。只走厂商私有协议或 ANT+ FE-C 的旧款骑行台连不上；虚拟变速尚未实现。
- **电脑**：网页版需要桌面版 Chrome / Edge；桌面版支持 macOS 14+（Apple 芯片）与 Windows x64。
- **手机与平板**：不支持。iOS / iPadOS 的浏览器没有 Web Bluetooth；Android Chrome 未做适配和测试。
- **安装包**：macOS 包只有 ad-hoc 签名、未做 Apple 公证，首次打开需在“系统设置 → 隐私与安全性”里放行；Windows 包未签名。

## 目录

| 目录 | 内容 |
| --- | --- |
| `app/` | 网页应用（原生 ES 模块，无构建步骤）；英文词典在 `app/js/i18n/` |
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
