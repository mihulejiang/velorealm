"""高程瓦片读取：AWS Terrain Tiles（Terrarium 编码 PNG，免 Key），纯标准库实现，带本地缓存。"""
import math
import os
import struct
import urllib.request
import zlib

TERRARIUM_URL = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"
CACHE_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".cache", "terrarium")


def _decode_png(data):
    """解码 8 位 RGB/RGBA、非隔行 PNG，返回 (宽, 每像素字节数, 行列表)。"""
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("不是 PNG")
    pos, idat = 8, b""
    width = height = color_type = None
    while pos < len(data):
        length = struct.unpack(">I", data[pos:pos + 4])[0]
        ctype = data[pos + 4:pos + 8]
        chunk = data[pos + 8:pos + 8 + length]
        pos += 12 + length
        if ctype == b"IHDR":
            width, height, depth, color_type, _, _, interlace = struct.unpack(">IIBBBBB", chunk)
            if depth != 8 or interlace != 0 or color_type not in (2, 6):
                raise ValueError("不支持的 PNG 格式")
        elif ctype == b"IDAT":
            idat += chunk
    bpp = 3 if color_type == 2 else 4
    raw = zlib.decompress(idat)
    stride = width * bpp
    rows, prev, off = [], bytearray(stride), 0
    for _ in range(height):
        ftype = raw[off]
        off += 1
        line = bytearray(raw[off:off + stride])
        off += stride
        for i in range(stride):
            a = line[i - bpp] if i >= bpp else 0
            b = prev[i]
            c = prev[i - bpp] if i >= bpp else 0
            if ftype == 1:
                line[i] = (line[i] + a) & 255
            elif ftype == 2:
                line[i] = (line[i] + b) & 255
            elif ftype == 3:
                line[i] = (line[i] + (a + b) // 2) & 255
            elif ftype == 4:
                pa, pb, pc = abs(b - c), abs(a - c), abs(a + b - 2 * c)
                pred = a if pa <= pb and pa <= pc else (b if pb <= pc else c)
                line[i] = (line[i] + pred) & 255
        rows.append(line)
        prev = line
    return width, bpp, rows


class Terrarium:
    def __init__(self, zoom=14):
        self.zoom = zoom
        self._tiles = {}

    def _tile(self, x, y):
        key = (x, y)
        if key not in self._tiles:
            os.makedirs(CACHE_DIR, exist_ok=True)
            path = os.path.join(CACHE_DIR, f"{self.zoom}_{x}_{y}.png")
            if not os.path.exists(path):
                url = TERRARIUM_URL.format(z=self.zoom, x=x, y=y)
                req = urllib.request.Request(url, headers={"User-Agent": "velorealm-route-builder/0.1"})
                with urllib.request.urlopen(req, timeout=30) as resp, open(path, "wb") as fh:
                    fh.write(resp.read())
            with open(path, "rb") as fh:
                self._tiles[key] = _decode_png(fh.read())
        return self._tiles[key]

    def _pixel(self, gx, gy):
        x, y = int(gx // 256), int(gy // 256)
        _, bpp, rows = self._tile(x, y)
        row = rows[int(gy) % 256]
        i = (int(gx) % 256) * bpp
        return row[i] * 256 + row[i + 1] + row[i + 2] / 256 - 32768

    def elevation(self, lon, lat):
        """双线性插值高程（米）。"""
        n = 2 ** self.zoom
        fx = (lon + 180) / 360 * n
        lat_r = math.radians(lat)
        fy = (1 - math.log(math.tan(lat_r) + 1 / math.cos(lat_r)) / math.pi) / 2 * n
        gx, gy = fx * 256 - 0.5, fy * 256 - 0.5
        x0, y0 = math.floor(gx), math.floor(gy)
        dx, dy = gx - x0, gy - y0
        return (self._pixel(x0, y0) * (1 - dx) * (1 - dy) + self._pixel(x0 + 1, y0) * dx * (1 - dy)
                + self._pixel(x0, y0 + 1) * (1 - dx) * dy + self._pixel(x0 + 1, y0 + 1) * dx * dy)
