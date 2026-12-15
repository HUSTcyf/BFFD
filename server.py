"""本地控制台。静态文件来自 web/，接口和进程生命周期见 docs/IMPLEMENTATION.md。"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

import config
import duel
import game
import gemini
import memory
import pc_browser
import runs
import stickers

ROOT = Path(__file__).parent
WEB_DIR = ROOT / "web"

# 一次只运行一个任务。手机、浏览器资料和记忆文件均为独占资源。
_job: dict = {"proc": None, "log": [], "run_id": "", "started": 0.0, "finished": 0.0}
_job_lock = threading.Lock()
_checking = False
_browser_sites = {}
_browser_window: pc_browser.BrowserSession | None = None
_cat = {"phase": "", "site": {}, "next_topic": 0}


def _close_cat():
    _cat["site"] = {}


def _gemini_state():
    with _job_lock:
        window = _browser_window
        if window is not None and not window.active() and not _busy():
            _close_window()
            window = None
        return {"phase": _cat["phase"], "site": _cat["site"].copy(),
                "app_choice": getattr(window, "awaiting_app_choice", False) is True,
                "window_open": window is not None,
                "cooldown": max(0, int(_cat["next_topic"] - time.monotonic() + .999))}


def gemini_action(action: str, body: dict) -> tuple[dict, int]:
    if "attachments" in body:
        if action != "topics" or config.get("mode") != "browser":
            raise ValueError("只支持在 PC 网页模式给 Gemini 出题附加文件")
        pc_browser.checked_files(body["attachments"])
    if action == "preview":
        return {"ok": True, "choices": gemini.preview(memory.load_memory())}, 200
    with _job_lock:
        if _busy():
            return {"ok": False, "error": "请等待当前任务完成"}, 409
        if action == "close":
            _close_cat()
            return {"ok": True}, 200
        if action == "login":
            _close_cat()
            if _browser_window is None or not _browser_window.active():
                pc_browser.open_login("gemini")
                return {"ok": True}, 200
        if action == "topics" and _cat["next_topic"] > time.monotonic():
            return {"ok": False, "error": "请稍后再出题，避免连续向 Gemini 发送请求"}, 429
        window = _visible_session()
        _cat["phase"] = action if action in ("check", "login") else "searching" if body.get("web_search") else "writing"

    def progress(phase):
        with _job_lock:
            _cat["phase"] = phase

    try:
        if action == "login":
            window.login("gemini")
            return {"ok": True}, 200
        if action == "check":
            result = window.gemini("check")
            with _job_lock:
                _cat["site"] = result["site"]
            return {"ok": True, "site": result["site"]}, 200
        result = gemini.generate(window, body, progress)
        with _job_lock:
            _cat["site"] = {"status": "ready", "message": "上次出题成功"}
        return {"ok": True, **result}, 200
    except pc_browser.BrowserError as exc:
        with _job_lock:
            _cat["site"] = {"status": "error", "message": str(exc)}
        raise
    finally:
        with _job_lock:
            if action == "topics":
                _cat["next_topic"] = time.monotonic() + 30
            _cat["phase"] = ""


def _review_once(record_id: str, sink: list):
    """只处理本次进程刚完成的记录。点评不能改变对话结果或触发重放。"""
    record = runs.get(record_id)
    if not record or record.get("status") != "done" or "review" in record:
        return
    thread_id = None
    try:
        prompt = gemini.review_prompt(record)
        with _job_lock:
            window = _visible_session()
        sink.append("  [Gemini] 对话已结束，正在生成本局点评")
        text, thread_id = gemini.review(window, prompt, log=sink.append)
        review = {"status": "done", "text": text}
        sticker, _ = stickers.prepare(record,"gemini","review",review["text"],forward=False)
        if sticker:
            review["sticker"] = sticker
    except (ValueError, pc_browser.BrowserError) as exc:
        review = {"status": "failed", "error": str(exc)}
    except Exception:
        review = {"status": "failed", "error": "Gemini 点评中断，未自动重发"}
    runs.save_review(record, review, thread_id)
    sink.append("  [Gemini] " + review.get("error", "点评已保存"))
    with _job_lock:
        _cat["site"] = ({"status": "ready", "message": "上次点评成功"} if review["status"] == "done"
                        else {"status": "error", "message": review["error"]})


def _close_window():
    """调用方持有 _job_lock。仅断开本地扩展，绝不关闭用户的 Chrome。"""
    global _browser_window
    window, _browser_window = _browser_window, None
    if window is not None:
        window.__exit__(None, None, None)
    _browser_sites.clear()
    _close_cat()


def _visible_session():
    global _browser_window
    if _browser_window is not None and not _browser_window.active():
        _close_window()
    if _browser_window is None:
        _browser_window = pc_browser.BrowserSession().__enter__()
    return _browser_window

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
    # 复用 Chrome 时 stdout 已直连 Node，只有 stderr 是本任务独占的日志管道。
    stream = proc.stdout if proc.stdout is not None else proc.stderr
    try:
        for line in stream:  # type: ignore[union-attr]
            if line.startswith(pc_browser.STATE_PREFIX):
                try:
                    states = json.loads(line[len(pc_browser.STATE_PREFIX):])
                except ValueError:
                    continue
                if (isinstance(states, dict) and states.keys() == pc_browser.SITES.keys()
                        and all(isinstance(s, dict) for s in states.values())):
                    with _job_lock:
                        if _job["proc"] is proc and _job.get("mode") == "browser":
                            _browser_sites.update(states)
                continue
            sink.append(line.rstrip("\n"))
            if len(sink) > 2000:  # 别无限增长
                del sink[:1000]
    except (ValueError, OSError):
        pass
    finally:
        if hasattr(stream, "close"):
            stream.close()
    proc.wait()
    finished = time.time()
    review_id = ""
    with _job_lock:
        if _job["proc"] is proc:
            if _job.pop("review", False) and not _job.get("stopped") and proc.returncode == 0:
                review_id = _job.get("record_id", "")
                if review_id:
                    _cat["phase"] = "review"
            _job["finished"] = finished
            if _job.get("mode") == "browser" and not _checking:
                _clear_pending_check()
                if proc.returncode == 124:
                    _close_window()
            if proc.returncode and not _job.get("stopped"):
                _finish_interrupted("failed")
    if review_id:
        try:
            _review_once(review_id, sink)
        finally:
            with _job_lock:
                _cat["phase"] = ""


def start_job(argv: list[str], label: str, *, mode: str = "adb", review: bool = False,
              resume_id: str = "", attachments=None, recipients=None) -> dict:
    """起一个后台子进程。已有任务在跑就拒绝。"""
    with _job_lock:
        if _checking:
            return {"ok": False, "error": "正在检查网页登录，请稍后再试"}
        if _busy():
            return {"ok": False, "error": "请等待当前任务或 Gemini 完成"}
        if resume_id and mode != "browser":
            return {"ok":False, "error":"恢复需要 PC 网页模式"}
        if attachments and (mode != "browser" or resume_id or argv[0] != "duel.py" or not recipients):
            return {"ok":False, "error":"附件仅用于新的网页对话"}
        if mode == "browser" and (not _browser_window or not _browser_window.active()):
            return {"ok":False, "error":"请先到设置连接普通 Chrome 扩展，并在同一个窗口中检查官网。"}

        log: list[str] = []
        record_id = resume_id or (runs.new_id() if argv[0] == "duel.py" else "")
        original_ime = ""
        pipes = {"stdout": subprocess.PIPE, "stderr": subprocess.STDOUT}
        if mode == "browser":
            _browser_sites.clear()
            issue = pc_browser.setup_problem()
            if issue:
                return {"ok": False, "error": issue}
            # 任务期间把唯一的连接临时借给子进程。结束后仍可复用三站标签。
            node = _browser_window.proc
            if attachments:
                _browser_window.request("stage", id=record_id, sites=recipients, attachments=attachments)
            pipes = {"stdin": node.stdout, "stdout": node.stdin, "stderr": subprocess.PIPE}
            argv = ["pc_browser.py", "_task", *argv]
        else:
            try:
                original_ime = duel.shell("settings get secure default_input_method", timeout=5).strip()
            except (OSError, subprocess.TimeoutExpired):
                pass
        proc = subprocess.Popen(
            [sys.executable, "-X", "utf8", "-u", *argv],
            cwd=str(ROOT),
            env={**os.environ, "BFFD_RUN_ID": record_id, "BFFD_UI_BROWSER": "1" if mode == "browser" else "0",
                 "BFFD_UPLOAD_KEY": record_id if attachments else ""},
            **pipes,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
        )
        _job.update(proc=proc, log=log, run_id=label, record_id=record_id, started=time.time(), finished=0.0,
                    original_ime=original_ime, stopped=False, mode=mode, review=bool(record_id and review))
        threading.Thread(target=_reader, args=(proc, log), daemon=True).start()
        return {"ok": True, "label": label, "record_id": record_id}


def _finish_interrupted(status: str):
    record_id = _job.get("record_id")
    if record_id:
        record = runs.get(record_id)
        if record and record.get("status") == "running":
            runs.finish(record, status)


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
        if _job.get("mode") == "browser":
            # 子进程可能正等待一条回复，丢弃该管道，避免下一次检查读到旧回复。
            _close_window()
        # Windows 强制终止进程时，子进程恢复输入法的 finally 不会执行。
        original_ime = _job.get("original_ime")
        if _job.get("mode") != "browser" and original_ime and original_ime not in ("null", duel.ADB_IME):
            try:
                if duel.shell("settings get secure default_input_method", timeout=5).strip() == duel.ADB_IME:
                    duel.set_ime(original_ime)
            except (OSError, subprocess.TimeoutExpired) as e:
                _job["log"].append(f"  [ui] 恢复输入法失败：{e}")
        _finish_interrupted("stopped")
        _job["log"].append("  [ui] 已被手动停止")
        return {"ok": True}


def _running() -> bool:
    # 子进程退出后，_reader 还要收齐日志、修正异常退出的历史或接手点评。
    return bool((_job["proc"] is not None and not _job["finished"]) or
                _job.get("review") or _cat["phase"] == "review")


def job_state() -> dict:
    with _job_lock:
        proc = _job["proc"]
        running = _running()
        return {
            "running": running,
            "mode": _job.get("mode", "adb"),
            "stopped": _job.get("stopped", False),
            "label": _job["run_id"],
            "record_id": _job.get("record_id", ""),
            "elapsed": int((_job["finished"] or time.time()) - _job["started"]) if _job["started"] else 0,
            "exit": None if running or proc is None else proc.returncode,
            "log": _job["log"][-200:],
        }


# --------------------------------------------------------------------------
# 状态聚合
# --------------------------------------------------------------------------


def _busy() -> bool:
    return bool(_checking or _cat["phase"] or _running())


def _clear_pending_check() -> None:
    # 调用方持有 _job_lock。关窗、停止或驱动意外退出后不保留过期的等待提示。
    if any(s.get("status") in ("checking", "verifying") for s in _browser_sites.values()):
        _browser_sites.clear()


def browser_action(action: str, body: dict) -> dict:
    """不在等待网络时持有任务锁。占用期间仍可查看状态，但不能启动第二个实例。"""
    global _checking, _browser_sites
    with _job_lock:
        if _busy():
            return {"ok": False, "error": "请等待当前任务或连接检查完成"}
        if action == "extensions":
            pc_browser.open_login("extensions")
            return {"ok": True, "path":str(pc_browser.EXTENSION)}
        if action == "close":
            _close_window()
            return {"ok": True}
        if config.get("mode") != "browser" and action != "connect":
            raise ValueError("请先切换到 PC 网页模式")
        if action in ("login", "manual-login"):
            site = body.get("site")
            if not isinstance(site, str) or site not in pc_browser.SITES:
                raise ValueError("请选择官网")
            _browser_sites.pop(site, None)
            if _browser_window is None or not _browser_window.active():
                pc_browser.open_login(site)
                return {"ok": True}
        elif action == "check":
            _browser_sites = {}
        window = _visible_session()
        _checking = True

    def progress(states):
        with _job_lock:
            _browser_sites.update(states)

    try:
        if action in ("login", "manual-login"):
            window.login(site)
            return {"ok": True}
        if action == "connect":
            window.connect()
            return {"ok":True}
        sites = window.inspect(progress=progress)
        with _job_lock:
            # 清理窗口状态时不能影响已经交给 HTTP 线程的上一份检查结果。
            _browser_sites = sites.copy()
        return {"ok": True, "sites": sites}
    finally:
        with _job_lock:
            _clear_pending_check()
            _checking = False


def _selected_history(body: dict) -> tuple[dict, dict]:
    record = runs.get(body.get("id"))
    plan = stickers.resume_plan(record)
    if (type(body.get("messages")) is not int or body["messages"] != len(record["messages"])
            or body.get("ended") != record.get("ended", "")):
        raise ValueError("历史记录有变化，请刷新后核对")
    return record, plan


def sync_history(body: dict) -> tuple[dict, int]:
    """仅借用现有可见窗口，不启动任务。核对期间和对话、设置切换互斥。"""
    global _checking
    with _job_lock:
        if _busy():
            return {"ok":False, "error":"有任务正在执行，稍后再选中这条记录"}, 409
        if set(body) - {"first_url"} != {"id", "ended", "messages"}:
            raise ValueError("同步参数无效")
        cfg = config.load()
        if cfg["mode"] != "browser":
            raise ValueError("同步需要 PC 网页模式")
        record, plan = _selected_history(body)
        if "first_url" in body:
            site = plan["starter"]
            if plan["turns"] or plan["threads"]:
                raise ValueError("只有未绑定的首轮核对可指定原会话链接")
            # 输入的地址只用来筛选，正式 ID 由已核对的官网页面返回。
            link = pc_browser.history_url(site,body["first_url"])
            plan["threads"] = {site:hashlib.sha256(link.encode()).hexdigest()}
        window = _browser_window
        if not window or not window.active():
            return {"ok": False, "error": "请先连接 Chrome 并打开原会话"}, 409
        _checking = True
    try:
        checked = window.sync(plan)
        if "first_url" in body and checked.get("threads") != plan["threads"]:
            raise ValueError("官网标签与指定的原会话链接不符")
        number = runs.sync_verified(record, checked.get("extra"), checked.get("threads"),
                                    thread_ids=checked.get("threadIds"),
                                    suggests_end=checked.get("suggestsEnd") is True)
        return {"ok":True, "recovered":number}, 200
    except OSError as exc:
        raise ValueError("本地历史备份或写入失败，保留原记录") from exc
    finally:
        with _job_lock:
            _checking = False


def history_action(action: str, body: dict) -> tuple[dict, int]:
    """只接收本地历史的版本和站点，所有地址和正文来自服务器保存的记录。"""
    global _checking
    expected = {"id","revision","site"} if action == "open" else {"id","revision"}
    if set(body) != expected:
        raise ValueError("历史参数无效")
    with _job_lock:
        if _busy():
            return {"ok":False, "error":"请先等待当前任务结束"}, 409
        record = runs.history_version(body["id"], body["revision"])
        window = _browser_window
        if action == "refresh" and (not window or not window.active() or config.get("mode") != "browser"):
            return {"ok":False, "error":"请在 PC 网页模式连接 BFFD 扩展后再更新排版"}, 409
        _checking = True
    try:
        if action == "open":
            site = body["site"]
            if not isinstance(site, str) or not (thread_id := runs.checked_ids(record).get(site)):
                raise ValueError("这条历史尚未关联该站的原会话")
            pc_browser.open_thread(window, site, thread_id)
            return {"ok":True}, 200
        return {"ok":True, **runs.refresh_display(record, window)}, 200
    except OSError as exc:
        raise ValueError("本地历史备份或写入失败，保留原记录") from exc
    finally:
        with _job_lock:
            _checking = False


def delete_history(body: dict) -> tuple[dict, int]:
    """删除与同步、任务切换互斥。仅当删除的正是日志所属记录时才清理日志。"""
    if set(body) != {"id", "revision"}:
        raise ValueError("删除只接受会话标识和版本")
    with _job_lock:
        current = body["id"] == _job.get("record_id")
        if _checking or (current and _busy()):
            return {"ok":False, "error":"会话正在使用，请稍后再试"}, 409
        try:
            runs.delete(body["id"], body["revision"])
        except runs.HistoryConflict as exc:
            return {"ok":False, "error":str(exc)}, 409
        except FileNotFoundError:
            return {"ok":False, "error":"没有找到这条本地会话，请刷新历史"}, 404
        except OSError:
            return {"ok":False, "error":"本地会话删除失败，请检查文件权限"}, 500
        if current:
            _job.update(proc=None,log=[],run_id="",record_id="",started=0,finished=0,stopped=False,review=False)
        return {"ok":True}, 200


def _browser_state():
    with _job_lock:
        if _browser_window is not None and not _browser_window.active() and not _busy():
            _close_window()
        return {"checking": _checking, "sites": _browser_sites.copy(), "driver": "extension",
                "extension_path": str(pc_browser.EXTENSION),
                "sticker_installed": stickers.installed(),
                "window_open": _browser_window is not None, "setup": pc_browser.setup_problem()}


def full_state() -> dict:
    # 先取任务状态。读文件期间恰好收尾时，前端仍会再拉一次最终结果。
    job = job_state()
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
        "runs": runs.load_all(with_revision=True),
        "job": job,
        "gemini": _gemini_state(),
        "device": device_status() if cfg["mode"] == "adb" else None,
        "browser": _browser_state() if cfg["mode"] == "browser" else None,
    }


# --------------------------------------------------------------------------
# HTTP
# --------------------------------------------------------------------------


class Handler(BaseHTTPRequestHandler):
    server_version = "BFFD/2.1"

    def parse_request(self) -> bool:
        if not super().parse_request():
            return False
        # 本地登录和任务控制只能由本机控制台调用。保留不带 Origin 的命令行客户端。
        host = self.headers.get("Host", "").lower()
        origin = self.headers.get("Origin")
        port = self.server.server_port
        hosts = {f"127.0.0.1:{port}", f"localhost:{port}"}
        if port == 80:
            hosts.update({"127.0.0.1", "localhost"})
        if host not in hosts or (origin is not None and origin.lower() != "http://" + host):
            self._json({"error": "只允许本机控制台访问"}, 403)
            return False
        return True

    def end_headers(self) -> None:
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("X-Content-Type-Options", "nosniff")
        super().end_headers()

    # 静态文件白名单：只允许 web/ 下的东西，别让人读到 memory/ 和源码
    MIME = {
        ".html": "text/html; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".js": "application/javascript; charset=utf-8",
        ".json": "application/json; charset=utf-8",
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".svg": "image/svg+xml",
        ".woff2": "font/woff2",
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

    def _png(self, data: bytes) -> None:
        self.send_response(200)
        self.send_header("Content-Type", "image/png")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "private, no-store")
        self.end_headers()
        self.wfile.write(data)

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
        if n > 1024 and urlparse(self.path).path == "/api/stickers/render":
            self.close_connection = True
            raise ValueError("表情请求过大")
        if n > 18 * 1024 * 1024:
            self.close_connection = True
            raise ValueError("请求过大，附件原始大小合计最多 12 MiB")
        body = json.loads(self.rfile.read(n).decode("utf-8"))
        if not isinstance(body, dict):
            raise ValueError("请求需要 JSON 对象")
        return body

    # ---- 路由 ----

    def do_GET(self) -> None:  # noqa: N802
        path = urlparse(self.path).path
        if path == "/api/state":
            self._json(full_state())
        elif match := re.fullmatch(r"/api/runs/([^/]+)/stickers/([^/]+)\.png",path):
            data = runs.read_sticker(*match.groups())
            if data:
                self._png(data)
            else:
                self._json({"error":"没有找到表情"},404)
        elif path.startswith("/api/runs/"):
            record = runs.get(path.removeprefix("/api/runs/"))
            if record:
                self._json(record)
            else:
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
            if "attachments" in body and path not in ("/api/start", "/api/gemini/topics"):
                raise ValueError("该操作不接收附件")
            if "attachment_scope" in body and path != "/api/start":
                raise ValueError("该操作不接收开局附件设置")
            if path == "/api/stickers/render":
                if set(body) != {"speaker","caption"}:
                    raise ValueError("表情请求只接收角色和台词")
                data = stickers.render(**body)
                if data:
                    self._png(data)
                else:
                    self._json({"ok":False,"error":"本地表情渲染器不可用，请检查 browser 的 npm 依赖"},503)

            elif path == "/api/config":
                with _job_lock:
                    previous = config.load()
                    switched = body.get("mode",previous["mode"]) != previous["mode"]
                    if switched and _busy():
                        self._json({"ok": False, "error": "任务或连接检查结束后才能切换模式"}, 409)
                        return
                    saved = config.save(body)
                    if switched:
                        _close_window()
                self._json({"ok": True, "config": saved})

            elif path in ("/api/browser/login", "/api/browser/manual-login", "/api/browser/check", "/api/browser/close",
                          "/api/browser/extensions", "/api/browser/connect"):
                self._json(browser_action(path.rsplit("/", 1)[-1], body))

            elif path in ("/api/gemini/login", "/api/gemini/check", "/api/gemini/preview",
                          "/api/gemini/topics", "/api/gemini/close"):
                self._json(*gemini_action(path.rsplit("/", 1)[-1], body))

            elif path == "/api/start":
                cfg = config.load()
                files = pc_browser.checked_files(body.pop("attachments", []))
                with_stickers = body.pop("stickers",False)
                if type(with_stickers) is not bool and with_stickers != "gemini":
                    raise ValueError("斗图模式无效")
                if with_stickers and (cfg["mode"] != "browser" or body.get("game")):
                    raise ValueError("斗图仅用于 PC 网页普通对话")
                scope = body.pop("attachment_scope", "starter")
                if scope not in ("starter","both"):
                    raise ValueError("请选择附件接收方")
                if files:
                    if cfg["mode"] != "browser" or body.get("game"):
                        raise ValueError("开局附件仅适用于 PC 网页普通对话")
                    if body.get("starter", cfg["starter"]) != cfg["starter"]:
                        raise ValueError("附件接收方已变化，请刷新并重新选择")
                if body.get("mode", cfg["mode"]) != cfg["mode"]:
                    raise ValueError("运行模式已改变，请刷新后重新开始")
                if body.get("gemini_review", cfg["gemini_review"]) is not cfg["gemini_review"]:
                    raise ValueError("Gemini 点评设置已改变，请刷新后核对再开始")
                config.merge(cfg, body)
                kind = body.get("game", "")
                if kind not in ("", "guess_model"):
                    raise ValueError("请选择支持的对话类型")
                if kind:
                    count = body.get("exchanges", 2)
                    if type(count) is not int or not 1 <= count <= 4:
                        raise ValueError("请选择每人 1 至 4 次公开发言")
                    cfg.update(topic=game.TITLE, max_rounds=2*count+2, use_memory=False, auto_converge=False)
                topic = cfg["topic"].strip()
                if not topic:
                    self._json({"ok": False, "error": "主题不能为空"}, 400)
                    return
                rounds, who = cfg["max_rounds"], cfg["starter"]
                argv = ["duel.py", topic, str(rounds), who, cfg["mode"]]
                argv.append("memory" if cfg["use_memory"] else "no-memory")
                argv.append("split" if cfg["use_split"] else "no-split")
                argv.append("converge" if cfg["auto_converge"] else "no-converge")
                if kind:
                    argv.append("guess-model")
                elif body.get("share_topic") is True:
                    argv.append("share-topic")
                if with_stickers:
                    argv.append("smart-stickers" if with_stickers == "gemini" else "stickers")
                recipients = list(pc_browser.SITES) if scope == "both" else [who]
                self._json(start_job(argv, f"对话 {rounds} 轮 · {topic[:16]}", mode=cfg["mode"],
                                     review=cfg["gemini_review"],
                                     **({"attachments":files,"recipients":recipients} if files else {})))

            elif path == "/api/runs/sync":
                self._json(*sync_history(body))

            elif path in ("/api/runs/open", "/api/runs/refresh"):
                self._json(*history_action(path.rsplit("/",1)[-1], body))

            elif path == "/api/runs/delete":
                self._json(*delete_history(body))

            elif path == "/api/resume":
                cfg = config.load()
                if (body.get("mode") != "browser" or cfg["mode"] != "browser"):
                    raise ValueError("恢复需要 PC 网页模式，请在已连接的 Chrome 中打开原会话")
                # 旧版控制台提示恢复时不点评，未传入选择时不能默认为同意。
                if body.get("gemini_review", False) is not cfg["gemini_review"]:
                    raise ValueError("Gemini 点评设置已改变，请刷新后核对再继续")
                if (type(body.get("max_rounds")) is not int or body["max_rounds"] != cfg["max_rounds"]
                        or body.get("auto_converge") is not cfg["auto_converge"]):
                    raise ValueError("轮数或自动收尾设置已改变，请刷新后核对")
                record, plan = _selected_history(body)
                if not plan["turns"]:
                    raise ValueError("请先核对首轮，确认公开回复后再继续对话")
                if len(plan["turns"]) > cfg["max_rounds"]:
                    raise ValueError("当前轮数上限低于已完成轮次，请先调整设置")
                if not _browser_window or not _browser_window.active():
                    self._json({"ok":False,"error":"请先连接 Chrome 并打开原会话"}, 409)
                    return
                args = ["duel.py", "--resume", record["id"], "browser", str(cfg["max_rounds"]),
                        "converge" if cfg["auto_converge"] else "no-converge"]
                self._json(start_job(args, f"恢复对话 · {record['topic'][:16]}", mode="browser",
                                     resume_id=record["id"], review=cfg["gemini_review"]))

            elif path == "/api/stop":
                self._json(stop_job())

            elif path == "/api/memory/init":
                mode = config.get("mode")
                if body.get("mode", mode) != mode:
                    raise ValueError("运行模式已改变，请刷新后核对记忆来源")
                if mode == "browser":
                    links = pc_browser.checked_histories(body.get("histories"))
                    self._json(start_job(["pc_browser.py", "init", links["chatgpt"], links["deepseek"]],
                                         "从网页初始化记忆", mode="browser"))
                    return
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
                    if _busy():
                        self._json({"ok": False, "error": "请等当前任务结束后重建共享记忆"}, 409)
                        return
                    memory.refresh_shared()
                self._json({"ok": True, "memory": full_state()["memory"]})

            else:
                self._json({"error": "not found"}, 404)
        except (TypeError, ValueError, pc_browser.BrowserError) as e:
            self._json({"ok": False, "error": str(e)}, 400)
        except Exception as e:  # noqa: BLE001 - 任何异常都变成 JSON，前端好显示
            self._json({"ok": False, "error": f"{type(e).__name__}: {e}"}, 500)


def main() -> None:
    parser = argparse.ArgumentParser(description="BFFD 本地控制台")
    parser.add_argument("port", type=int, nargs="?", default=8765)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--browser", action="store_const", dest="mode", const="browser",
                       help="切换并保存为 PC 网页模式，启动时不检测手机")
    modes.add_argument("--adb", action="store_const", dest="mode", const="adb",
                       help="切换并保存为手机 ADB 模式")
    args = parser.parse_args()
    port = args.port
    srv = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    if args.mode:
        config.save({"mode": args.mode})
    print(f"大肥鱼与大肥龙 · 界面已启动: http://127.0.0.1:{port}")
    print("Ctrl+C 退出")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n退出")
    finally:
        stop_job()
        with _job_lock:
            _close_window()
        srv.server_close()


if __name__ == "__main__":
    main()
