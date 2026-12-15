"""纯 PC 网页驱动。使用普通 Chrome 和限定在一个窗口内的本地扩展。"""
from __future__ import annotations

import base64
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path
from urllib.parse import urlsplit

import config

ROOT = Path(__file__).resolve().parent
PROFILE = ROOT / ".bffd-browser"
EXTENSION = ROOT / "browser" / "extension"
WORKER = ROOT / "browser" / "relay.mjs"
STATE_PREFIX = "BFFD_BROWSER_STATE "
_task_pipes = None
SITES = {
    "deepseek": ("DeepSeek", "https://chat.deepseek.com", "/a/chat/s/"),
    "chatgpt": ("ChatGPT", "https://chatgpt.com", "/c/"),
}
THREAD_BASE = {site: origin + prefix for site, (_, origin, prefix) in SITES.items()}
THREAD_BASE["gemini"] = "https://gemini.google.com/app/"


def thread_url(site, thread_id):
    """只根据站点和正式 ID 重建私人链接，不接收网页传来的任意地址。"""
    if (site not in THREAD_BASE or not isinstance(thread_id, str)
            or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", thread_id)):
        raise ValueError("官网会话 ID 无效")
    return THREAD_BASE[site] + thread_id


class BrowserError(RuntimeError):
    """只显示可操作的信息，避免把网页、登录参数等传给日志。"""


class UploadBlocked(BrowserError):
    """附件校验失败，驱动明确尚未向扩展发出点击发送命令。"""


def checked_files(files: list) -> list:
    """只接收用户从本地选择的字节，永不解析路径、URL 或模型给出的资源。"""
    left = 12 * 1024 * 1024
    if not isinstance(files, list) or len(files) > 5:
        raise ValueError("每次最多选择 5 个附件")
    names = set()
    for file in files:
        if (not isinstance(file, dict) or set(file) != {"name", "type", "data"}
                or not all(isinstance(v, str) for v in file.values())):
            raise ValueError("附件格式无效")
        name, mime, data = file["name"], file["type"], file["data"]
        if (not name.strip() or name != name.strip() or name in names or name in (".", "..")
                or re.search(r'[\\/:*\x00-\x1f\x7f\ud800-\udfff]', name) or len(name.encode()) > 255
                or not re.fullmatch(r'[\w.+-]{1,64}/[\w.+-]{1,128}', mime, re.ASCII)):
            raise ValueError("附件文件名重复、过长或格式无效")
        if not data or len(data) > ((left+2)//3)*4:
            raise ValueError("附件不能为空，合计最多 12 MiB")
        try:
            raw = base64.b64decode(data, validate=True)
        except ValueError:
            raise ValueError("附件内容无效") from None
        left -= len(raw)
        if left < 0 or base64.b64encode(raw).decode("ascii") != data:
            raise ValueError("附件内容无效或超过 12 MiB")
        names.add(name)
    return files


class PreflightError(BrowserError):
    """两站预检尚未通过，驱动还没有填写或提交本局内容。"""

    def __init__(self, states: dict):
        # 只保存驱动生成的固定提示，不保存官网输入内容、附件名或网址。
        self.blocked = {key: states[key]["message"] for key in SITES if states[key]["status"] != "ready"}
        drafts = [SITES[key][0] for key in self.blocked if states[key]["status"] == "draft"]
        if drafts:
            super().__init__(f"未发送任何消息。请在普通 Chrome 中处理 {'、'.join(drafts)} "
                             "输入框里的草稿，确认输入框为空后再试。")
        else:
            super().__init__("预检未通过，未发送任何消息。请在「设置 → PC 网页」中检查连接。")


def chrome_path() -> str:
    custom = os.environ.get("BFFD_CHROME")
    if custom:
        return custom if Path(custom).is_file() else ""
    if sys.platform == "win32":
        candidates = [Path(os.environ[k]) / "Google/Chrome/Application/chrome.exe"
                      for k in ("PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA") if os.environ.get(k)]
    elif sys.platform == "darwin":
        candidates = [Path("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")]
    else:
        candidates = []
    return (next((str(p) for p in candidates if p.is_file()), "") or shutil.which("google-chrome")
            or shutil.which("google-chrome-stable") or shutil.which("chrome") or "")


def setup_problem() -> str:
    if not chrome_path():
        return "未找到 Chrome。请安装 Google Chrome，或用 BFFD_CHROME 指定程序路径。"
    if not shutil.which("node"):
        return "请安装 Node.js 20 或更新版本。"
    if not WORKER.is_file() or not (EXTENSION / "manifest.json").is_file():
        return "项目缺少 Chrome 扩展或本地连接程序，请检查 browser/ 目录。"
    return ""


def open_login(site: str):
    if site == "extensions":
        return _launch((ROOT / "browser/install.html").as_uri())
    if site != "gemini" and site not in SITES:
        raise ValueError("请选择要登录的官网")
    # A direct Chrome URL launch would create a duplicate while disconnected.
    with BrowserSession() as session:
        session.login(site)


def open_thread(window, site, thread_id):
    thread_url(site, thread_id)
    if window and window.active():
        window.request("viewThread", site=site, id=thread_id)
    else:
        with BrowserSession() as session:
            session.connect()
            session.request("viewThread", site=site, id=thread_id)


def _visibility(event):
    if event.get("emulated"):
        return "模拟焦点·仍隐藏" if event.get("hidden") else "模拟焦点·可见"
    state = "后台" if event.get("hidden") else "前台"
    return state + ("·焦点模拟不可用" if event.get("emulated") is False else "")


def _launch(url: str) -> subprocess.Popen:
    # 三站的登录和验证都留在同一份普通 Chrome 资料中。
    chrome = chrome_path()
    if not chrome:
        raise BrowserError(setup_problem())
    PROFILE.mkdir(mode=0o700, exist_ok=True)
    try:
        child = subprocess.Popen(
            [chrome, f"--user-data-dir={PROFILE}", "--no-first-run", "--no-default-browser-check",
             "--disable-background-mode", "--disable-background-timer-throttling",
             "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows", url],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
    except OSError as exc:
        raise BrowserError("无法启动 Chrome，请检查 BFFD_CHROME。") from exc
    threading.Thread(target=child.wait, daemon=True).start()
    return child


def history_url(site: str, value: str) -> str:
    """只允许官网私人会话路径。丢弃查询参数和片段，禁止任意网址跳转。"""
    name, origin, prefix = SITES[site]
    if isinstance(value, str) and len(value) <= 4096:
        url = urlsplit(value.strip())
        if (url.scheme == "https" and url.netloc.lower() == urlsplit(origin).netloc
                and re.fullmatch(re.escape(prefix) + r"[A-Za-z0-9_-]{1,128}/?", url.path)):
            return origin + url.path.rstrip("/")
    raise ValueError(f"请填写 {name} 私人会话链接 {origin}{prefix}<id>，不支持分享链接")


def checked_histories(histories: dict) -> dict[str, str]:
    if not isinstance(histories, dict):
        raise ValueError("需要两条官网私人会话链接")
    return {site: history_url(site, histories.get(site)) for site in SITES}


class BrowserSession:
    """共享普通 Chrome 的扩展连接。检查和任务依次独占管道，命令行独立连接。"""

    def __init__(self):
        self.proc = None
        self.awaiting_app_choice = False
        self.threads = {}
        self.thread_ids = {}
        self.on_thread = None
        self.recovered_vote = False
        self.layout = None
        self.frames = None

    def __enter__(self):
        if _task_pipes:
            self.writer, self.reader = _task_pipes
            return self
        issue = setup_problem()
        if issue:
            raise BrowserError(issue)
        try:
            self.proc = subprocess.Popen(
                [shutil.which("node"), str(WORKER)], cwd=ROOT, text=True, encoding="utf-8",
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        except OSError as exc:
            raise BrowserError("无法启动网页驱动。请检查 Node.js 和 browser/ 下的依赖。") from exc
        self.writer, self.reader = self.proc.stdin, self.proc.stdout
        return self

    def __exit__(self, *_):
        proc = self.proc
        if proc is None:  # 任务只借用管道。断开扩展时才终止 Node。
            return
        try:
            proc.stdin.close()
        except OSError:
            pass
        try:
            proc.wait(timeout=8)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
        proc.stdout.close()

    def active(self):
        return self.proc is not None and self.proc.poll() is None

    def connect(self):
        self.request("connect", budget=18)

    def login(self, site):
        if site not in SITES and site != "gemini":
            raise BrowserError("请选择要打开的官网")
        self.request("login", site=site, budget=55)

    def gemini(self, action: str, text: str = "", *, attachments=None, log=None) -> dict:
        if action not in ("check", "ask"):
            raise BrowserError("Gemini 仅支持检查或提问")
        if (action == "ask") != bool(text.strip()):
            raise BrowserError("Gemini 请求与操作不符")
        if attachments and action != "ask":
            raise BrowserError("只有 Gemini 提问可携带附件")
        timeout = config.get("gemini_timeout") if action == "ask" else 0

        started = time.monotonic()
        stages = {"clicked":"已点击发送，等待官网回显", "busy":"官网正在生成", "prompt":"等待完整提问回显",
                  "response":"等待回答节点", "body":"等待正文", "actions":"等待完成信号",
                  "settling":"生成已停止，核对正文稳定性", "answer":"已取得正文，复核中"}

        def progress(update):
            if "appChoice" in update:
                self.awaiting_app_choice = update["appChoice"] is True
            stage = update.get("stage")
            if log is None or stage not in stages:
                return
            parts = [f"  [Gemini] +{int(time.monotonic()-started)}秒"]
            if "hidden" in update:
                parts.append(_visibility(update))
                parts.append({True:"检测到冻结", False:"未冻结"}.get(update.get("frozen"), "冻结状态未知"))
                parts.append("提问已匹配" if update.get("echo") else "提问未匹配")
            if update.get("followed"):
                parts.append("已尝试唤醒原页布局")
            log(" · ".join([*parts, stages[stage]]))

        try:
            return self.request("gemini", action=action, text=text, timeout=timeout, progress=progress,
                                budget=130 + timeout + (75 if attachments else 0),
                                **({"attachments": checked_files(attachments)} if attachments else {}))
        finally:
            self.awaiting_app_choice = False

    def _timeout(self):
        if self.proc is not None:
            self.proc.kill()
        else:
            # 任务进程无法继续读写已失联的管道。控制台同时回收驱动并结束对应记录。
            print("  [browser] 网页驱动超时，已停止。请核对已发送内容，不会自动重发。", flush=True)
            os._exit(124)

    def request(self, op: str, *, budget=35, progress=None, **args) -> dict:
        # 给驱动失联、页面无响应设置硬上限。
        watchdog = threading.Timer(budget, self._timeout)
        watchdog.daemon = True
        watchdog.start()
        try:
            self.writer.write(json.dumps({"op": op, **args}, ensure_ascii=False) + "\n")
            self.writer.flush()
            while True:
                line = self.reader.readline()
                if not line:
                    raise BrowserError("普通 Chrome 扩展已断开。请核对已发送内容，不会自动重发。")
                reply = json.loads(line)
                if "connect" in reply:
                    url = reply["connect"]
                    if (op not in ("open", "connect", "login", "gemini") or
                            not re.fullmatch(r"http://127\.0\.0\.1:[1-9]\d{0,4}/bffd-connect#[a-f0-9]{64}", url)
                            or not urlsplit(url).port):
                        raise BrowserError("扩展连接地址无效，已停止。")
                    _launch(url)
                    continue
                if op not in ("open", "gemini", "read", "send") or "progress" not in reply:
                    break
                if progress:
                    progress(reply["progress"])
        except (OSError, ValueError) as exc:
            raise BrowserError("网页驱动无响应。请检查 Node.js 版本和 Chrome，核对已发送内容，不会自动重发。") from exc
        finally:
            watchdog.cancel()
        if not reply.get("ok"):
            if op == "send" and args.get("attachments") and reply.get("uploadBlocked") is True:
                raise UploadBlocked(reply.get("error") or "附件检查未通过，未点击发送")
            raise BrowserError(reply.get("error") or "网页操作失败，请检查连接")
        return reply

    def inspect(self, histories=None, *, progress=None, new_run=False) -> dict:
        # 包含 Chrome 启动、首次导航和用户在官网手动验证的时间。
        key = os.environ.get("BFFD_UPLOAD_KEY") if new_run and histories is None else ""
        return self.request("open", budget=165, progress=progress, **({"uploadKey":key} if key else {}),
                            histories=checked_histories(histories) if histories else None,
                            newRun=new_run and histories is None)["sites"]

    def prepare(self, starter=None, other=None, *, histories=None) -> bool:
        print("  [browser] 正在检查两个网页，均就绪后才会发送…")
        ui = os.environ.get("BFFD_UI_BROWSER") == "1"
        announced = set()

        def progress(sites):
            if ui:
                print(STATE_PREFIX + json.dumps(sites), flush=True)
            for site, state in sites.items():
                if state["status"] == "verifying" and site not in announced:
                    print(f"  [browser] {SITES[site][0]} · {state['message']}", flush=True)
                    announced.add(site)

        # 命令行 check、设置页检查和记忆初始化均不得清理官网草稿。
        states = self.inspect(histories, progress=progress, new_run=ui and starter is not None and other is not None)
        if ui:
            print(STATE_PREFIX + json.dumps(states))
        for site, (name, *_) in SITES.items():
            state = states[site]
            print(f"  [browser] {name} · {state['message']}")
        if not all(states[key]["status"] == "ready" for key in SITES):
            raise PreflightError(states)
        return True

    def sync(self, plan: dict) -> dict:
        """只核对已打开的官网原会话。不会导航、准备发送或新建窗口。"""
        if not self.active():
            raise BrowserError("请先连接 Chrome 并打开原会话")
        return self.request("sync", budget=95 if plan.get("stagedSticker") else 25, **plan)

    def restore(self, plan: dict) -> str:
        """复核原页。单站已达上限时只读核对，不打开后手。"""
        op = "sync" if plan.get("finishOnly") else "resume"
        result = self.request(op, budget=100, **plan)
        self.threads = result["threads"]
        self.thread_ids = result.get("threadIds", {})
        self.recovered_vote = result.get("suggestsEnd") is True
        if os.environ.get("BFFD_UI_BROWSER") == "1":
            states = {site: {"status":"ready", "message":"已核对原会话"} for site in SITES}
            for site in SITES.keys() - self.threads.keys():
                states[site] = ({"status":"ready", "message":"空白新会话已就绪"} if op == "resume" else
                                {"status":"idle", "message":"无需发送"})
            print(STATE_PREFIX + json.dumps(states), flush=True)
        return result["extra"]

    def submit(self, spec, text, *, first=False, draft=None, attachments=None, on_submitting=None):
        def progress(event):
            if on_submitting and event == {"stage":"submitting"}:
                on_submitting()

        result = self.request("send", site=spec.name.lower(), text=text,
                              reportSubmit=on_submitting is not None, progress=progress,
                              budget=95 if attachments or os.environ.get("BFFD_UPLOAD_KEY") else 35,
                              **({"attachments":attachments} if attachments else {}))
        if type(result.get("uploaded")) is int and result["uploaded"] > 0:
            print(f"  [附件] 已向 {spec.name} 随正文提交 {result['uploaded']} 个附件")
        return True

    def receive(self, src, dst, timeout, prompt, closing, remaining):
        site = src.name.lower()
        started = time.monotonic()
        stages = {"previous":"仍显示上一条回答，等待本轮提问", "prompt":"等待本轮提问显示",
                  "noThread":"等待官网分配会话地址", "noViewport":"未找到可安全滚动的聊天区域",
                  "emptyList":"消息列表为空，已尝试滚到底部", "rebound":"重新定位原会话，已请求更新布局",
                  "unmatchedRows":"已有页面内容，但未识别出对话行",
                  "echoRetry":"提问回显暂未匹配，正在原页重新采样",
                  "window":"等待最新问答显示", "response":"已看到提问，等待回答",
                  "busy":"官网正在生成", "body":"等待回答正文", "alignment":"核对本轮提问",
                  "actions":"等待回答操作栏", "answer":"已检测到完成，确认正文稳定"}

        def progress(event):
            if not isinstance(event, dict) or not isinstance(event.get("stage"), str):
                return
            if (self.on_thread and site not in self.thread_ids and event.get("threadId")
                    and event["stage"] in ("response", "actions", "answer")):
                self.on_thread(site, event.get("thread"), event["threadId"])
            if detail := stages.get(event["stage"]):
                visibility = _visibility(event)
                address = (" · 已有会话地址" if event.get("hasThread") is True else " · 等待会话地址") if "hasThread" in event else ""
                elapsed = time.monotonic() - started
                followed = "已定位到底部，" if event.get("followed") is True else ""
                print(f"  [读回] {src.name} · {visibility} · {elapsed:.1f}s{address} · {followed}{detail}", flush=True)

        reply = self.request("read", site=site, timeout=timeout, budget=timeout + 10,
                             reportStage=True, progress=progress)
        self.layout = reply.get("layout")
        self.frames = reply.get("frames")
        if reply.get("thread"):
            self.threads[site] = reply["thread"]
            if reply.get("threadId"):
                self.thread_ids[site] = reply["threadId"]
        return reply["text"], None, reply["text"]


def init_memory(histories: dict, timeout: int) -> bool:
    """先预检两个私有链接，再各提问一次。两边都解析成功后才允许替换旧记忆。"""
    import memory

    histories = checked_histories(histories)
    extracted = {}
    with BrowserSession() as browser:
        browser.prepare(histories=histories)
        for site, (name, *_) in SITES.items():
            print(f"  [browser] 在 {name} 指定会话中抽取记忆…")
            browser.request("send", site=site, text=memory.EXTRACT_PROMPT)
            text = browser.request("read", site=site, timeout=timeout, budget=timeout + 10)["text"]
            facts = memory.parse_facts(text)
            if not facts:
                raise BrowserError(f"{name} 未返回有效事实，保留两端原记忆。")
            extracted[site] = facts
    for site, facts in extracted.items():
        memory.save_facts(site, f"{SITES[site][0]} 网页会话", facts)
    memory.refresh_shared()
    return True


def _control_panel_task():
    """父进程将同一对匿名管道作为本次任务的输入输出，日志单独走 stderr。"""
    global _task_pipes
    _task_pipes = (sys.stdout, sys.stdin)
    sys.stdout = sys.stderr
    sys.modules["pc_browser"] = sys.modules[__name__]
    sys.argv = sys.argv[2:]
    if sys.argv[0] == "duel.py" and "browser" in sys.argv[2:]:
        import duel
        duel.main()
    elif sys.argv[:2] == ["pc_browser.py", "init"]:
        main()
    else:
        sys.exit("无效的网页任务")


def main():
    args = sys.argv[1:]
    try:
        if args == ["check"]:
            with BrowserSession() as browser:
                browser.prepare()
        elif len(args) == 2 and args[0] == "login":
            open_login(args[1])
            print("请在打开的普通 Chrome 窗口完成操作，保留窗口，再回控制台检查。")
        elif len(args) == 3 and args[0] == "init":
            init_memory({"chatgpt": args[1], "deepseek": args[2]}, config.get("wait_timeout"))
        else:
            sys.exit("用法: python pc_browser.py check | login <deepseek|chatgpt|gemini> | init <ChatGPT 链接> <DeepSeek 链接>")
    except (ValueError, BrowserError) as exc:
        sys.exit(str(exc))


if __name__ == "__main__":
    if len(sys.argv) > 2 and sys.argv[1] == "_task" and os.environ.get("BFFD_UI_BROWSER") == "1":
        _control_panel_task()
    else:
        main()
