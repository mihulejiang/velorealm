"""本地无缓存静态服务（避免浏览器在版本更新后混用旧 CSS / ESM 缓存）。

与 desktop/electron/static.js 保持一致：严格只提供 /app/ 与 /routes/ 下的静态文件，
拒绝 .git/、/desktop/、/tools/、路径穿越与目录列举。
"""

from __future__ import annotations

import argparse
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parent.parent
SERVED_DIRS = frozenset({"app", "routes"})


def resolve_request_path(root: Path, raw_path: str) -> Path | None:
    """将 HTTP 请求路径映射到受限目录内的静态文件；越权、穿越、无尾斜杠 /app 或目录返回 None。"""
    path_only = urlsplit(raw_path).path
    if path_only == "/app":
        return None
    raw_parts = [p for p in path_only.split("/") if p]
    if not raw_parts:
        return None
    parts: list[str] = []
    for seg in raw_parts:
        decoded = unquote(seg)
        if decoded in ("", ".", "..") or "/" in decoded or "\\" in decoded or "\x00" in decoded:
            return None
        parts.append(decoded)
    if parts[0] not in SERVED_DIRS:
        return None
    if len(parts) == 1 and parts[0] == "app":
        parts.append("index.html")
    base = (root / parts[0]).resolve()
    candidate = (root.joinpath(*parts)).resolve()
    try:
        candidate.relative_to(base)
    except ValueError:
        return None
    if not candidate.is_file():
        return None
    return candidate


class NoCacheHandler(SimpleHTTPRequestHandler):
    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-store, must-revalidate")
        super().end_headers()

    def _redirect_app_root(self) -> bool:
        split = urlsplit(self.path)
        if split.path == "/app":
            location = "/app/" + (f"?{split.query}" if split.query else "")
            self.send_response(301)
            self.send_header("Location", location)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return True
        return False

    def _check_allowed(self) -> Path | None:
        target = resolve_request_path(Path(self.directory), self.path)
        if target is None:
            self.send_error(404, "Not Found")
            return None
        return target

    def do_GET(self) -> None:
        if self._redirect_app_root():
            return
        if self._check_allowed() is None:
            return
        super().do_GET()

    def do_HEAD(self) -> None:
        if self._redirect_app_root():
            return
        if self._check_allowed() is None:
            return
        super().do_HEAD()

    def translate_path(self, path: str) -> str:
        target = resolve_request_path(Path(self.directory), path)
        if target is None:
            return str(Path(self.directory) / "__forbidden__")
        return str(target)


def main() -> int:
    ap = argparse.ArgumentParser(description="Start VeloRealm no-cache local static server")
    ap.add_argument("--bind", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8765)
    args = ap.parse_args()
    handler = partial(NoCacheHandler, directory=str(ROOT))
    server = ThreadingHTTPServer((args.bind, args.port), handler)
    print(f"Serving VeloRealm (no-store) on http://{args.bind}:{args.port}/app/", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
