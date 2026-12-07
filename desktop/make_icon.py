"""生成 desktop/icon.png / icon.icns / icon.ico。

与 VeloTrace（左笔断开）、VeloCut（右笔断开）同一套 V 字形：VeloRealm 两笔都完整，底色换成蓝色。
开发时运行一次，产物入库，构建时不需要 Pillow：

    uvx --with pillow --with numpy --with scipy python desktop/make_icon.py
"""

import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
from PIL import Image
from scipy import ndimage

HERE = Path(__file__).resolve().parent
BIKING = HERE.parent.parent
SOURCES = {
    "left": BIKING / "VeloCut" / "velocut" / "desktop" / "icon.png",  # 左笔完整
    "right": BIKING / "VeloTrace" / "velotrace" / "desktop" / "icon.png",  # 右笔完整
}
COLOR = (47, 107, 255)


def stroke(path: Path) -> np.ndarray:
    """返回源图标里最大那一笔的白色覆盖度（0–1，含抗锯齿边缘）。"""
    rgba = np.asarray(Image.open(path).convert("RGBA")).astype(float) / 255
    # 覆盖度取底色最暗的通道：c = bg + (1 - bg) * 覆盖度，避免抗锯齿边缘留下原底色的浅边
    opaque = rgba[rgba[..., 3] > 0.99][:, :3]
    bg = np.median(opaque[opaque.min(axis=1) < 0.9], axis=0)
    ch = int(np.argmin(bg))
    white = np.clip((rgba[..., ch] - bg[ch]) / (1 - bg[ch]), 0, 1) * (rgba[..., 3] > 0.99)
    labels, count = ndimage.label(white > 0.5)
    sizes = ndimage.sum(np.ones_like(white), labels, range(1, count + 1))
    largest = labels == (int(np.argmax(sizes)) + 1)
    region = ndimage.binary_dilation(largest, iterations=3)
    return np.where(region, white, 0), rgba[..., 3]


def main() -> None:
    left, alpha = stroke(SOURCES["left"])
    right, _ = stroke(SOURCES["right"])
    glyph = np.maximum(left, right)[..., None]
    rgb = glyph * 1.0 + (1 - glyph) * (np.array(COLOR) / 255)
    out = np.dstack([rgb, alpha])
    img = Image.fromarray((out * 255).round().astype(np.uint8), "RGBA")
    img.save(HERE / "icon.png")
    img.save(HERE / "icon.ico", sizes=[(s, s) for s in (16, 24, 32, 48, 64, 128, 256)])
    if sys.platform == "darwin":
        with tempfile.TemporaryDirectory() as tmp:
            iconset = Path(tmp) / "icon.iconset"
            iconset.mkdir()
            for size in (16, 32, 128, 256, 512):
                img.resize((size, size), Image.LANCZOS).save(iconset / f"icon_{size}x{size}.png")
                img.resize((size * 2, size * 2), Image.LANCZOS).save(iconset / f"icon_{size}x{size}@2x.png")
            subprocess.run(["iconutil", "-c", "icns", iconset, "-o", HERE / "icon.icns"], check=True)


if __name__ == "__main__":
    main()
