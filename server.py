"""本地 HTTP 服务 —— 给前端界面提供数据接口，同时静态托管 web/。

只用标准库，不引入任何 web 框架：这个项目的立身之本就是零依赖，
加个 Flask 就为了几个 JSON 接口不划算。

接口：
    GET  /api/state            一次性拿全量：配置 + 记忆 + 历史 + 设备状态
    GET  /api/runs/<id>        单条历史记录
    POST /api/config           改配置（写 config.json）
    POST /api/start            起一轮对话（后台跑 duel.py）
    POST /api/stop             停掉正在跑的那轮
    POST /api/memory/init      从两段历史会话重抽，两边成功后覆盖
    POST /api/memory/refresh   只重建共享层

为什么 /api/state 一次返回全量：前端就一个页面，配置 + 记忆 + 历史
加起来不到几十 KB，分成四个请求反而要多等三个 RTT。

起服务：
    python server.py [端口]        默认 8765
"""
from __future__ import annotations

import json
import os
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
import duel  # noqa: E402
import memory  # noqa: E402
import runs  # noqa: E402

# 正在跑的那一轮。全局只有一个 —— 两个 duel 同时驱动一部手机会互相打架。
_job: dict = {"proc": None, "log": [], "run_id": "", "started": 0.0, "finished": 0.0}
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
        if "List of devices attached" in out:
            _last_device = {"connected": False, "serial": "", "stale": False}
            return _last_device
        err = "adb devices 未返回设备清单"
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
    proc.wait()
    finished = time.time()
    with _job_lock:
        # 旧任务退出时，用户可能已启动下一轮。
        if _job["proc"] is proc:
            _job["finished"] = finished


def start_job(argv: list[str], label: str) -> dict:
    """起一个后台子进程。已有任务在跑就拒绝。"""
    with _job_lock:
        if _job["proc"] is not None and _job["proc"].poll() is None:
            return {"ok": False, "error": "已经有一轮在跑了，先停掉"}

        log: list[str] = []
        record_id = runs.new_id() if argv[0] == "duel.py" else ""
        try:
            original_ime = duel.shell("settings get secure default_input_method", timeout=5).strip()
        except (OSError, subprocess.TimeoutExpired):
            original_ime = ""
        proc = subprocess.Popen(
            [sys.executable, "-X", "utf8", "-u", *argv],
            cwd=str(ROOT),
            env={**os.environ, "BFFD_RUN_ID": record_id},
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
        )
        _job.update(proc=proc, log=log, run_id=label, record_id=record_id, started=time.time(), finished=0.0,
                    original_ime=original_ime, stopped=False)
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
            proc.wait()
        _job["stopped"] = True
        # Windows 强制终止进程时，子进程恢复输入法的 finally 不会执行。
        original_ime = _job.get("original_ime")
        if original_ime and original_ime not in ("null", duel.ADB_IME):
            try:
                if duel.shell("settings get secure default_input_method", timeout=5).strip() == duel.ADB_IME:
                    duel.set_ime(original_ime)
            except (OSError, subprocess.TimeoutExpired) as e:
                _job["log"].append(f"  [ui] 恢复输入法失败：{e}")
        record_id = _job.get("record_id")
        if record_id:
            record = next((r for r in runs.load_all() if r["id"] == record_id), None)
            if record and record["status"] == "running":
                runs.finish(record, "stopped")
        _job["log"].append("  [ui] 已被手动停止")
        return {"ok": True}


def job_state() -> dict:
    with _job_lock:
        proc = _job["proc"]
        running = proc is not None and proc.poll() is None
        return {
            "running": running,
            "stopped": _job.get("stopped", False),
            "label": _job["run_id"],
            "elapsed": int((_job["finished"] or time.time()) - _job["started"]) if _job["started"] else 0,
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
        if not target.is_relative_to(WEB_DIR.resolve()) or not target.is_file():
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
        if n <= 0:
            raise ValueError("请求需要 JSON 对象")
        body = json.loads(self.rfile.read(n).decode("utf-8"))
        if not isinstance(body, dict):
            raise ValueError("请求需要 JSON 对象")
        return body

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
        if self.headers.get_content_type() != "application/json":
            self._json({"ok": False, "error": "需要 application/json"}, 415)
            return
        try:
            body = self._body()
        except ValueError as e:
            self._json({"ok": False, "error": str(e)}, 400)
            return

        try:
            if path == "/api/config":
                self._json({"ok": True, "config": config.save(body)})

            elif path == "/api/start":
                cfg = config.load()
                config.merge(cfg, body)
                topic = cfg["topic"].strip()
                if not topic:
                    self._json({"ok": False, "error": "主题不能为空"}, 400)
                    return
                rounds, who = cfg["max_rounds"], cfg["starter"]
                argv = ["duel.py", topic, str(rounds), who]
                argv.append("memory" if cfg["use_memory"] else "no-memory")
                argv.append("split" if cfg["use_split"] else "no-split")
                argv.append("converge" if cfg["auto_converge"] else "no-converge")
                self._json(start_job(argv, f"duel {rounds} 轮 · {topic[:16]}"))

            elif path == "/api/stop":
                self._json(stop_job())

            elif path == "/api/memory/init":
                hists = body.get("histories", memory.HISTORIES)
                if not isinstance(hists, dict) or not all(
                    isinstance(hists.get(key), str) and hists[key].strip()
                    for key in ("chatgpt", "deepseek")
                ):
                    raise ValueError("请填写两个历史会话标题")
                argv = ["memory.py", "init", hists["chatgpt"].strip(), hists["deepseek"].strip()]
                self._json(start_job(argv, "初始化记忆"))

            elif path == "/api/memory/refresh":
                with _job_lock:
                    proc = _job["proc"]
                    if proc and proc.poll() is None:
                        self._json({"ok": False, "error": "请等当前任务结束后重建共享记忆"}, 409)
                        return
                    memory.refresh_shared()
                self._json({"ok": True, "memory": full_state()["memory"]})

            else:
                self._json({"error": "not found"}, 404)
        except (TypeError, ValueError) as e:
            self._json({"ok": False, "error": str(e)}, 400)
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
