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
BLUETOOTH_USAGE = "VeloRealm 通过蓝牙连接骑行台和心率带。"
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
    print(f"+ 网页应用与 {len(index)} 条路线已复制到 {dest}", flush=True)


def package_electron(content: Path, app_version: str) -> Path:
    """打包 Electron 外壳，再把网页内容移进去作为 ``velorealm``；返回 packager 输出目录。"""
    npm, npx = ("npm.cmd", "npx.cmd") if IS_WIN else ("npm", "npx")
    run(npm, "ci", "--no-audit", "--no-fund", cwd=SHELL)
    target = "win32" if IS_WIN else "darwin"
    icon = ROOT / "desktop" / ("icon.ico" if IS_WIN else "icon.icns")
    mac_only = [] if IS_WIN else ["--app-bundle-id=io.github.velorealm.desktop"]
    run(
        npx,
        "--no-install",
        "electron-packager",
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


def package_mac(app_dir: Path, app_version: str) -> Path:
    bundle = app_dir / f"{NAME}.app"
    plist = bundle / "Contents" / "Info.plist"
    # Electron 自带的蓝牙用途说明是通用英文，换成具体用途；系统首次请求蓝牙权限时显示
    for key in ("NSBluetoothAlwaysUsageDescription", "NSBluetoothPeripheralUsageDescription"):
        run("plutil", "-replace", key, "-string", BLUETOOTH_USAGE, plist)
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
