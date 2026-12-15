# VeloRealm 桌面版

Electron 外壳把网页版（`app/` 与 `routes/`）装进独立窗口，Dock 显示 VeloRealm 自己的图标。没有后端：骑行记录、历史和设置仍存在窗口的 IndexedDB / localStorage 里，macOS 位于 `~/Library/Application Support/VeloRealm`，Windows 位于 `%APPDATA%\VeloRealm`，卸载时保留。

做法沿用 VeloTrace / VeloCut 的桌面外壳（Electron 45.6.1、@electron/packager 20.3.1、ad-hoc 签名、Inno Setup），去掉了 Python 启动器部分。

## 运行与构建

```bash
cd desktop/electron && npm install && node node_modules/electron/install.js   # 首次：安装依赖并下载 Electron
npm start                                                                        # 未打包运行，直接加载仓库里的 app/ 与 routes/
npm test                                                                         # 外壳的单元测试
python3 desktop/build.py                                                         # 在仓库根目录运行；产物在 build/desktop/
```

- 版本号只在 `desktop/electron/package.json` 维护。
- 图标由 `desktop/make_icon.py` 从 VeloTrace / VeloCut 图标派生：同一 V 字形，两笔都完整，蓝底。产物 `icon.png` / `icon.icns` / `icon.ico` 已入库，构建时不需要 Pillow。
- 安装包只带运行所需文件：`app/`（不含 `test/`、`package.json`），以及 `routes/index.json` 列出的每条路线的 `route.json` 和 `source.json`（含 ODbL 署名）。

## 与网页版的差别

| 项 | 做法 | 原因 |
| --- | --- | --- |
| 页面来源 | 自定义协议 `app://velorealm/app/index.html`，注册为 standard + secure；只提供 `app/` 与 `routes/`，拒绝越出这两个目录的路径 | `file://` 下 ES 模块和 `fetch('../routes/')` 会失败；Web Bluetooth 与防息屏需要安全上下文 |
| 蓝牙设备选择 | `select-bluetooth-device` 事件 + 自带的选择窗口（`chooser.html`）；扫描期间列表原地增量更新，保留选中态、双击直连与滚动位置 | Electron 不像 Chrome 那样自带设备选择器 |
| 蓝牙配对 | Windows / Linux 上的“确认”“核对 PIN”配对用系统对话框；需要输入 PIN 的设备暂不支持 | 骑行台和心率带通常无需配对 |
| macOS 打包配置 | `build.py` 写入中文蓝牙说明、`LSApplicationCategoryType`（健康健身）、`LSMinimumSystemVersion`（`14.0`）、`velorealm://` URL Scheme，并移除未使用的相机/麦克风权限描述 | 对齐 Velo 套件规范并避免触发无关权限声明 |
| 后台运行与防息屏 | `backgroundThrottling: false` + 主进程 `powerSaveBlocker`（骑行中通过 preload IPC 开启 `prevent-display-sleep`） | 骑行物理和坡度指令跑在 100 ms 定时器上，窗口被遮挡或最小化时避免 Chromium 节流和系统息屏 |
| 菜单与防误操作 | 菜单、对话框、联动报错和蓝牙选择窗口提供中/英文：启动时按系统语言，之后跟随应用内“设置 → 语言”；骑行进行中对 `Cmd+R` / `Cmd+W` / `Cmd+Q` 弹窗确认 | 防止骑行中途误触刷新或关闭 |
| 检查更新 | 读取 GitHub 发布列表（含预发布版）取最高版本；发现新版后可直接把本平台安装包下载到“下载”文件夹并打开，校验大小与 GitHub 提供的 SHA-256。不做原地替换 | 构建只有 ad-hoc 签名，系统自带的自动更新器不接受；早先查询的“最新正式版”接口会跳过预发布版，一直返回 404 |
| 权限 | 默认全部拒绝，只放行 `screen-wake-lock` 与 `clipboard-sanitized-write` | 页面只加载本地内容，剪贴板用于复制 AI 分析与课表文本 |
| 套件联动 | 注册 `velorealm://` 协议；通过只读检测本机 `Velo/instances/velotrace.json`（仅允许 loopback HTTP）支持完赛后一键同步 FIT 到运行中的 VeloTrace | 与网页版完全解耦，网页版无依赖变化 |
| 外部链接 | 地图署名等 http(s) 链接交给系统浏览器 | 窗口只显示 `app://velorealm` |

> 数据不会自动从浏览器迁移：网页版在 `http://127.0.0.1:8765` 下保存的数据留在浏览器中，可通过“设置 → 数据备份与迁移…”（或“训练 → 运动员”）导出 JSON 备份并在桌面版导入恢复。

## 验证记录（2026-12-06，macOS arm64）

- `npm test`：路径解析 3 组用例通过，覆盖越权路径、编码绕过和其他主机。
- 未打包外壳（临时数据目录）用 CDP 检查：
  - 页面来源为 `app://velorealm`，处于安全上下文，`navigator.bluetooth` 存在；三条预置路线已列出，地图画布已渲染，152 个地形与影像瓦片全部 200。
  - IndexedDB、localStorage 可用；`main.js` 的 MIME 为 `text/javascript`；`/desktop/…`、`/tools/…` 和 `%2e%2e` 路径均返回 404。
  - 蓝牙选择窗口：用模拟扫描事件注入两批设备，列表更新为 2 台，无名设备显示“未命名设备”；选中后回传最新回调，窗口关闭；“取消”回传空字符串。
  - 防息屏权限请求名为 `screen-wake-lock`，已授予。窗口被遮挡时页面仍为 visible，100 ms 定时器 2 秒内触发 20 次。
  - Blob 下载完成；`window.open` 外链交给系统浏览器（测试中已替换为记录）。
- 打包版：dmg 约 131 MB，.app 约 254 MB；Info.plist 的版本、Bundle ID、蓝牙说明正确；`app.asar` 只含外壳文件（devDependencies 已剔除）；启动后页面、路线和地图正常。

## 未验证

- 真实蓝牙：没有连接过骑行台或心率带，也没有触发过 macOS 蓝牙权限弹窗。真实扫描时的设备列表和连接后断线重连都待真机确认。
- 应用内导出 FIT / TCX、导入 GPX 的文件选择框，没有在桌面窗口里实际操作。
- Windows：安装包未编译，配对处理未运行。
- 新版提醒：菜单已接入 GitHub Releases 查询（`mihulejiang/velorealm`），待仓库发布正式 Release 后可做端到端在线更新验证。
