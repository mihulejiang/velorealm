"""构建当前平台的 VeloRealm 桌面安装包。

macOS：``build/desktop/VeloRealm-<版本>-macos-<arch>.dmg``。
Windows：``build/desktop/VeloRealm-<版本>-windows-x64-setup.exe``（Inno Setup，按用户安装，无需管理员）。

程序是 Electron 外壳（``desktop/electron``，用 @electron/packager 打包），没有后端：网页应用 ``app/`` 与预置路线
``routes/`` 复制到外壳的 ``resources/velorealm``，由外壳以 ``app://velorealm`` 协议加载。版本号取自
``desktop/electron/package.json``。

用法::

    python3 desktop/build.py

需要 PATH 上有 ``npm``；Windows 另需 Inno Setup 的 ``iscc``。只用 Python 标准库。
"""

from __future__ import annotations

import json
import os
import platform
import plistlib
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SHELL = ROOT / "desktop" / "electron"
OUT = ROOT / "build" / "desktop"
IS_MAC = sys.platform == "darwin"
IS_WIN = os.name == "nt"
NAME = "VeloRealm"
BUNDLE_ID = "io.github.velorealm.desktop"
MIN_MACOS_VERSION = "14.0"
APP_CATEGORY = "public.app-category.healthcare-fitness"
BLUETOOTH_USAGE = "VeloRealm 通过蓝牙连接骑行台和心率带。"
UNUSED_MAC_USAGE_KEYS = (
    "NSCameraUsageDescription",
    "NSMicrophoneUsageDescription",
    "NSAudioCaptureUsageDescription",
)
#: 网页应用中不随包分发的内容（测试与开发说明）
APP_IGNORE = shutil.ignore_patterns("test", "package.json", "node_modules", ".DS_Store")
#: 每条预置路线随包分发的文件：运行时数据与来源署名（ODbL 等）
ROUTE_FILES = ("route.json", "source.json")


def run(*cmd: str | Path, cwd: Path | None = None) -> None:
    print("+", " ".join(str(c) for c in cmd), flush=True)
    subprocess.run([str(c) for c in cmd], cwd=cwd, check=True)


def arch() -> str:
    return "arm64" if platform.machine().lower() in ("arm64", "aarch64") else "x64"


def version() -> str:
    return json.loads((SHELL / "package.json").read_text(encoding="utf-8"))["version"]


def stage_content(dest: Path) -> None:
    """复制网页应用与 routes/index.json 列出的路线。"""
    shutil.copytree(ROOT / "app", dest / "app", ignore=APP_IGNORE)
    routes = dest / "routes"
    routes.mkdir(parents=True)
    index = json.loads((ROOT / "routes" / "index.json").read_text(encoding="utf-8"))
    shutil.copy2(ROOT / "routes" / "index.json", routes / "index.json")
    for entry in index:
        route_dir = (ROOT / "routes" / entry["path"]).parent
        target = routes / route_dir.name
        target.mkdir()
        for name in ROUTE_FILES:
            source = route_dir / name
            if not source.is_file():
                raise SystemExit(f"路线 {entry['id']} 缺少 {source.name}")
            shutil.copy2(source, target / name)
        # 3D 实景用的 OSM 建筑与道路（可选；缺少时运行时在线查询）
        osm3d = route_dir / "osm3d.json"
        if osm3d.is_file():
            shutil.copy2(osm3d, target / osm3d.name)
    print(f"+ 网页应用与 {len(index)} 条路线已复制到 {dest}", flush=True)


def package_electron(content: Path, app_version: str) -> Path:
    """打包 Electron 外壳，再把网页内容移进去作为 ``velorealm``；返回 packager 输出目录。"""
    npm = "npm.cmd" if IS_WIN else "npm"
    run(npm, "ci", "--no-audit", "--no-fund", cwd=SHELL)
    # Run the packager with node directly: npx.cmd goes through cmd.exe, which eats the ^ and | of --ignore.
    packager = SHELL / "node_modules" / "@electron" / "packager" / "bin" / "electron-packager.mjs"
    target = "win32" if IS_WIN else "darwin"
    icon = ROOT / "desktop" / ("icon.ico" if IS_WIN else "icon.icns")
    mac_only = [] if IS_WIN else [f"--app-bundle-id={BUNDLE_ID}"]
    run(
        "node",
        packager,
        SHELL,
        NAME,
        f"--platform={target}",
        f"--arch={arch()}",
        f"--app-version={app_version}",
        *mac_only,
        f"--icon={icon}",
        "--asar",
        "--ignore=^/test($|/)",
        f"--out={OUT / 'packager'}",
        "--overwrite",
        cwd=SHELL,
    )
    app_dir = OUT / "packager" / f"{NAME}-{target}-{arch()}"
    # 与 VeloCut 一致用移动而不是 --extra-resource（packager 的 fs.cp 会改写相对符号链接）
    resources_dir = app_dir / "resources" if IS_WIN else app_dir / f"{NAME}.app" / "Contents" / "Resources"
    shutil.move(content, resources_dir / "velorealm")
    return app_dir


def patch_mac_plist(plist_path: Path) -> None:
    """调整 macOS Info.plist：中文蓝牙说明、应用分类、最低系统版本、清理无关权限并注册 velorealm://。"""
    with plist_path.open("rb") as f:
        data = plistlib.load(f)
    data["NSBluetoothAlwaysUsageDescription"] = BLUETOOTH_USAGE
    data["NSBluetoothPeripheralUsageDescription"] = BLUETOOTH_USAGE
    data["LSApplicationCategoryType"] = APP_CATEGORY
    data["LSMinimumSystemVersion"] = MIN_MACOS_VERSION
    for key in UNUSED_MAC_USAGE_KEYS:
        data.pop(key, None)
    url_types = list(data.get("CFBundleURLTypes") or [])
    if not any("velorealm" in (entry.get("CFBundleURLSchemes") or []) for entry in url_types if isinstance(entry, dict)):
        url_types.append(
            {
                "CFBundleURLName": BUNDLE_ID,
                "CFBundleURLSchemes": ["velorealm"],
            }
        )
    data["CFBundleURLTypes"] = url_types
    with plist_path.open("wb") as f:
        plistlib.dump(data, f, sort_keys=False)


def package_mac(app_dir: Path, app_version: str) -> Path:
    bundle = app_dir / f"{NAME}.app"
    plist = bundle / "Contents" / "Info.plist"
    patch_mac_plist(plist)
    run("codesign", "--force", "--deep", "--sign", "-", bundle)  # ad-hoc 签名：arm64 可执行文件必须带签名
    dmg = OUT / f"{NAME}-{app_version}-macos-{arch()}.dmg"
    run("hdiutil", "create", "-volname", NAME, "-srcfolder", bundle, "-ov", "-format", "UDZO", dmg)
    return dmg


def package_windows(app_dir: Path, app_version: str) -> Path:
    run(
        "iscc",
        f"/DAppVersion={app_version}",
        f"/DAppDir={app_dir}",
        f"/DIconFile={ROOT / 'desktop' / 'icon.ico'}",
        f"/DOutputDir={OUT}",
        ROOT / "desktop" / "velorealm.iss",
    )
    return OUT / f"{NAME}-{app_version}-windows-x64-setup.exe"


def main() -> int:
    # The Windows runner's console is cp1252; the build log is Chinese.
    sys.stdout.reconfigure(encoding="utf-8")
    if not (IS_MAC or IS_WIN):
        raise SystemExit("桌面安装包只在 macOS 或 Windows 上构建")
    app_version = version()
    shutil.rmtree(OUT, ignore_errors=True)
    OUT.mkdir(parents=True)
    content = OUT / "stage" / "velorealm"
    stage_content(content)
    app_dir = package_electron(content, app_version)
    artifact = package_mac(app_dir, app_version) if IS_MAC else package_windows(app_dir, app_version)
    print(f"Built {artifact}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
