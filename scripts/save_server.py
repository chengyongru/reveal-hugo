#!/usr/bin/env python3
"""Lightweight local-only save helper for reveal-hugo split-pane dev editor.

Listens strictly on 127.0.0.1:4322 and only allows writing existing .md files
inside the Hugo project's content/ directory from localhost origins.
"""

import argparse
import json
import os
import pathlib
import re
import tempfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LOCAL_ORIGIN_RE = re.compile(r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$")


def resolve_default_root() -> pathlib.Path:
    here = pathlib.Path(__file__).resolve()
    # If located at <project>/themes/reveal-hugo/scripts/save_server.py
    if len(here.parents) >= 4 and here.parents[2].name == "themes":
        return here.parents[3]
    return pathlib.Path.cwd().resolve()


def make_handler(project_root: pathlib.Path):
    content_root = (project_root / "content").resolve()

    class SaveHandler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            pass

        def _origin_ok(self) -> str | None:
            origin = self.headers.get("Origin", "")
            if not origin:
                return ""
            if LOCAL_ORIGIN_RE.match(origin):
                return origin
            return None

        def _send_json(self, status: int, payload: dict, origin: str = ""):
            raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            if origin:
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.end_headers()
            self.wfile.write(raw)

        def do_OPTIONS(self):
            origin = self._origin_ok()
            if origin is None:
                self._send_json(403, {"ok": False, "error": "forbidden origin"})
                return
            self._send_json(204, {}, origin)

        def do_GET(self):
            origin = self._origin_ok()
            if origin is None:
                self._send_json(403, {"ok": False, "error": "forbidden origin"})
                return
            if self.path == "/__reveal_hugo_ping":
                self._send_json(
                    200,
                    {"ok": True, "root": str(project_root), "contentRoot": str(content_root)},
                    origin,
                )
                return
            self._send_json(404, {"ok": False, "error": "not found"}, origin)

        def do_POST(self):
            origin = self._origin_ok()
            if origin is None:
                self._send_json(403, {"ok": False, "error": "forbidden origin"})
                return
            if self.path != "/__reveal_hugo_save":
                self._send_json(404, {"ok": False, "error": "not found"}, origin)
                return

            try:
                length = int(self.headers.get("Content-Length", "0"))
                if length <= 0 or length > 20 * 1024 * 1024:
                    self._send_json(400, {"ok": False, "error": "invalid content length"}, origin)
                    return
                data = json.loads(self.rfile.read(length).decode("utf-8"))
                rel_path = str(data.get("relPath", "")).replace("\\", "/").lstrip("/")
                content = data.get("content")
                if not rel_path or not isinstance(content, str):
                    self._send_json(400, {"ok": False, "error": "missing relPath or content"}, origin)
                    return

                target = (project_root / rel_path).resolve()
                if not target.is_relative_to(content_root):
                    self._send_json(403, {"ok": False, "error": "path outside content/"}, origin)
                    return
                if target.suffix.lower() != ".md" or not target.is_file():
                    self._send_json(403, {"ok": False, "error": "target must be an existing .md file"}, origin)
                    return

                encoded = content.encode("utf-8")
                fd, tmp_path = tempfile.mkstemp(prefix=".rh_save_", dir=str(target.parent))
                try:
                    with os.fdopen(fd, "wb") as f:
                        f.write(encoded)
                    os.replace(tmp_path, target)
                finally:
                    if os.path.exists(tmp_path):
                        os.unlink(tmp_path)

                self._send_json(
                    200,
                    {"ok": True, "relPath": rel_path, "bytes": len(encoded)},
                    origin,
                )
            except Exception as exc:
                self._send_json(500, {"ok": False, "error": str(exc)}, origin)

    return SaveHandler


def main():
    parser = argparse.ArgumentParser(description="Local save server for reveal-hugo dev editor")
    parser.add_argument("--root", default=str(resolve_default_root()), help="Hugo project root directory")
    parser.add_argument("--port", type=int, default=4322, help="Local TCP port (127.0.0.1 only)")
    args = parser.parse_args()

    project_root = pathlib.Path(args.root).resolve()
    srv = ThreadingHTTPServer(("127.0.0.1", args.port), make_handler(project_root))
    print(f"reveal-hugo save_server listening on http://127.0.0.1:{args.port} (root={project_root})", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()


if __name__ == "__main__":
    main()
