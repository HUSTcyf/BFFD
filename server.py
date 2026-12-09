"""本地 HTTP 服务 —— 给前端界面提供数据接口，同时静态托管 web/。

只用标准库，不引入任何 web 框架：这个项目的立身之本就是零依赖，
加个 Flask 就为了几个 JSON 接口不划算。

接口：
    GET  /api/state            一次性拿全量：配置 + 记忆 + 历史 + 设备状态
    GET  /api/runs/<id>        单条历史记录
    POST /api/config           改配置（写 config.json）
    POST /api/start            起一轮对话（后台跑 duel.py）
    POST /api/stop             停掉正在跑的那轮
    POST /api/memory/init      初始化记忆（清空 + 从历史会话重抽）
    POST /api/memory/refresh   只重建共享层

为什么 /api/state 一次返回全量：前端就一个页面，配置 + 记忆 + 历史
加起来不到几十 KB，分成四个请求反而要多等三个 RTT。

起服务：
    python server.py [端口]        默认 8765
"""
from __future__ import annotations

import json
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

ROOT = Path(__file__).parent
WEB_DIR = ROOT / "web"

sys.path.insert(0, str(ROOT))
import config  # noqa: E402
import memory  # noqa: E402
import runs  # noqa: E402

# 正在跑的那一轮。全局只有一个 —— 两个 duel 同时驱动一部手机会互相打架。
_job: dict = {"proc": None, "log": [], "run_id": "", "started": 0.0}
_job_lock = threading.Lock()

# 上一次成功查到的设备状态。见 device_status() 的说明。
_last_device: dict = {"connected": False, "serial": "", "stale": False}


# --------------------------------------------------------------------------
# 设备状态
# --------------------------------------------------------------------------


def device_status() -> dict:
    """手机连没连上。只读，不改变任何状态。

    为什么带缓存：实测服务进程里调 adb 偶发返回空（rc=5），而同一时刻
    外部调用完全正常 —— 长驻进程里的 adb 客户端状态不稳。单次失败就报
    "未连接"会误导人，所以记住上一次成功的结果，失败时标 stale，
    前端显示"检测受限"而不是"没连上"。
    """
    import duel

    global _last_device
    try:
        out = duel.adb("devices", timeout=10)
        online = [
            ln.split("\t")[0]
            for ln in out.splitlines()
            if ln.strip().endswith("device")
        ]
        if online:
            _last_device = {"connected": True, "serial": online[0], "stale": False}
            return _last_device
        err = "adb devices 没有在线设备"
    except Exception as e:  # noqa: BLE001 - 查不到设备不是错误，只是没连
        err = str(e)

    # 这次没查到，但上次查到过 -> 标 stale，别谎报未连接
    if _last_device.get("connected"):
        return {**_last_device, "stale": True, "error": err}
    return {"connected": False, "serial": "", "stale": False, "error": err}


# --------------------------------------------------------------------------
# 任务：起 / 停 / 读日志
# --------------------------------------------------------------------------


def _reader(proc: subprocess.Popen, sink: list) -> None:
    """把子进程的输出读进 sink。daemon 线程，主进程退出就跟着走。"""
    try:
        for line in proc.stdout:  # type: ignore[union-attr]
            sink.append(line.rstrip("\n"))
            if len(sink) > 2000:  # 别无限增长
                del sink[:1000]
    except (ValueError, OSError):
        pass


def start_job(argv: list[str], label: str) -> dict:
    """起一个后台子进程。已有任务在跑就拒绝。"""
    with _job_lock:
        if _job["proc"] is not None and _job["proc"].poll() is None:
            return {"ok": False, "error": "已经有一轮在跑了，先停掉"}

        log: list[str] = []
        proc = subprocess.Popen(
            [sys.executable, *argv],
            cwd=str(ROOT),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
        )
        _job.update(proc=proc, log=log, run_id=label, started=time.time())
        threading.Thread(target=_reader, args=(proc, log), daemon=True).start()
        return {"ok": True, "label": label}


def stop_job() -> dict:
    with _job_lock:
        proc = _job["proc"]
        if proc is None or proc.poll() is not None:
            return {"ok": False, "error": "没有在跑的任务"}
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
        _job["log"].append("  [ui] 已被手动停止")
        return {"ok": True}


def job_state() -> dict:
    with _job_lock:
        proc = _job["proc"]
        running = proc is not None and proc.poll() is None
        return {
            "running": running,
            "label": _job["run_id"],
            "elapsed": int(time.time() - _job["started"]) if _job["started"] else 0,
            "exit": None if running or proc is None else proc.returncode,
            "log": _job["log"][-200:],
        }


# --------------------------------------------------------------------------
# 状态聚合
# --------------------------------------------------------------------------


def full_state() -> dict:
    mem = memory.load_memory()
    cfg = config.load()

    # 记忆里按类别统计，前端画卡片要用
    def summarize(key: str) -> dict:
        data = mem.get(key) or {}
        facts = data.get("facts") or []
        by_cat: dict[str, int] = {}
        for f in facts:
            by_cat[f.get("category", "其他")] = by_cat.get(f.get("category", "其他"), 0) + 1
        return {
            "key": key,
            "source_title": data.get("source_title", ""),
            "updated": data.get("updated", ""),
            "count": len(facts),
            "by_category": by_cat,
            "facts": facts,
        }

    snaps = sorted(memory.HISTORY_DIR.glob("*.json")) if memory.HISTORY_DIR.exists() else []

    return {
        "config": cfg,
        "memory": {
            "deepseek": summarize("deepseek"),
            "chatgpt": summarize("chatgpt"),
            "shared": summarize("shared"),
            "snapshots": len(snaps),
            "histories": memory.HISTORIES,
        },
        "runs": runs.load_all(),
        "job": job_state(),
        "device": device_status(),
    }


# --------------------------------------------------------------------------
# HTTP
# --------------------------------------------------------------------------


class Handler(BaseHTTPRequestHandler):
    server_version = "BFFD/1.0"

    # 静态文件白名单：只允许 web/ 下的东西，别让人读到 memory/ 和源码
    MIME = {
        ".html": "text/html; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".js": "application/javascript; charset=utf-8",
        ".json": "application/json; charset=utf-8",
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".svg": "image/svg+xml",
    }

    def log_message(self, fmt: str, *args) -> None:  # noqa: A003
        """默认每个请求打一行日志，前端轮询会刷屏。静默。"""
        return

    # ---- 响应工具 ----

    def _json(self, obj, code: int = 200) -> None:
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _static(self, rel: str) -> None:
        target = (WEB_DIR / rel).resolve()
        # 防目录穿越：解析后的路径必须还在 web/ 里
        if not str(target).startswith(str(WEB_DIR.resolve())) or not target.is_file():
            self._json({"error": "not found"}, 404)
            return
        data = target.read_bytes()
        self.send_response(200)
        self.send_header(
            "Content-Type", self.MIME.get(target.suffix.lower(), "application/octet-stream")
        )
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(data)

    def _body(self) -> dict:
        n = int(self.headers.get("Content-Length") or 0)
        if not n:
            return {}
        try:
            return json.loads(self.rfile.read(n).decode("utf-8"))
        except ValueError:
            return {}

    # ---- 路由 ----

    def do_GET(self) -> None:  # noqa: N802
        path = urlparse(self.path).path
        if path == "/api/state":
            self._json(full_state())
        elif path.startswith("/api/runs/"):
            rid = path.rsplit("/", 1)[-1]
            for r in runs.load_all():
                if r.get("id") == rid:
                    self._json(r)
                    return
            self._json({"error": "no such run"}, 404)
        else:
            self._static("index.html" if path in ("/", "") else path.lstrip("/"))

    def do_POST(self) -> None:  # noqa: N802
        path = urlparse(self.path).path
        body = self._body()

        try:
            if path == "/api/config":
                self._json({"ok": True, "config": config.save(body)})

            elif path == "/api/start":
                topic = (body.get("topic") or "").strip()
                if not topic:
                    self._json({"ok": False, "error": "主题不能为空"}, 400)
                    return
                cfg = config.load()
                rounds = int(body.get("max_rounds") or cfg.get("max_rounds", 5))
                who = str(body.get("starter") or cfg.get("starter", "deepseek")).lower()
                argv = ["duel.py", topic, str(rounds), who]
                if not body.get("use_memory", cfg.get("use_memory", True)):
                    argv.append("no-memory")
                if not body.get("use_split", cfg.get("use_split", True)):
                    argv.append("no-split")
                self._json(start_job(argv, f"duel {rounds} 轮 · {topic[:16]}"))

            elif path == "/api/stop":
                self._json(stop_job())

            elif path == "/api/memory/init":
                hists = body.get("histories") or memory.HISTORIES
                cg = (hists.get("chatgpt") or "").strip()
                ds = (hists.get("deepseek") or "").strip()
                # 标题都为空就不传 —— memory.py 收到空标题会去找空名字的会话
                argv = ["memory.py", "init"] + ([cg, ds] if cg and ds else [])
                self._json(start_job(argv, "初始化记忆"))

            elif path == "/api/memory/refresh":
                memory.refresh_shared()
                self._json({"ok": True, "memory": full_state()["memory"]})

            else:
                self._json({"error": "not found"}, 404)
        except Exception as e:  # noqa: BLE001 - 任何异常都变成 JSON，前端好显示
            self._json({"ok": False, "error": f"{type(e).__name__}: {e}"}, 500)


def main() -> None:
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    srv = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print(f"大肥鱼与大肥龙 · 界面已启动: http://127.0.0.1:{port}")
    print("Ctrl+C 退出")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n退出")


if __name__ == "__main__":
    main()
