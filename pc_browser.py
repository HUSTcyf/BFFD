"""纯 PC 网页驱动。仅按需启动 Node 和独立 Chrome，不读取日常浏览器的资料。"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import threading
from pathlib import Path
from urllib.parse import urlsplit

import config

ROOT = Path(__file__).resolve().parent
PROFILE = ROOT / ".bffd-browser"
GEMINI_PROFILE = ROOT / ".bffd-gemini"
WORKER = ROOT / "browser" / "worker.mjs"
STATE_PREFIX = "BFFD_BROWSER_STATE "
_task_pipes = None
SITES = {
    "deepseek": ("DeepSeek", "https://chat.deepseek.com", "/a/chat/s/"),
    "chatgpt": ("ChatGPT", "https://chatgpt.com", "/c/"),
}


class BrowserError(RuntimeError):
    """只显示可操作的信息，避免把网页、登录参数等传给日志。"""


class PreflightError(BrowserError):
    """两站预检尚未通过，驱动还没有填写或提交本局内容。"""

    def __init__(self, states: dict, *, headless: bool):
        # 只保存驱动生成的固定提示，不保存官网输入内容、附件名或网址。
        self.blocked = {key: states[key]["message"] for key in SITES if states[key]["status"] != "ready"}
        drafts = [SITES[key][0] for key in self.blocked if states[key]["status"] == "draft"]
        if drafts:
            show = "请先切换到有窗口模式，" if headless else "请"
            super().__init__(f"未发送任何消息。{show}在专用 Chrome 中处理{'、'.join(drafts)} "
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
        return "请安装 Node.js 20 或更新版本，然后在项目根目录运行 npm ci --prefix browser。"
    if not (ROOT / "browser/node_modules/playwright-core/package.json").is_file():
        return "请在项目根目录运行 npm ci --prefix browser，完成后重新检查连接。"
    return ""


def open_login(site: str) -> subprocess.Popen:
    # 登录时只打开指定官网，不在页面里执行自动化，也不接收任何登录凭据。
    if site == "gemini":
        profile, url = GEMINI_PROFILE, "https://gemini.google.com/app"
    elif site in SITES:
        profile, url = PROFILE, SITES[site][1] + "/"
    else:
        raise ValueError("请选择要登录的官网")
    chrome = chrome_path()
    if not chrome:
        raise BrowserError(setup_problem())
    profile.mkdir(mode=0o700, exist_ok=True)
    try:
        child = subprocess.Popen(
            [chrome, f"--user-data-dir={profile}", "--no-first-run", "--no-default-browser-check",
             "--disable-background-mode", url],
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
    """控制台持有可见窗口，检查和任务依次独占管道。CLI 可自行持有一次性浏览器。"""

    def __init__(self, *, headless: bool | None = None):
        self.headless = config.get("browser_headless") if headless is None else headless
        self.proc = None
        self.awaiting_app_choice = False
        self.threads = {}
        self.recovered_vote = False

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
        if proc is None:  # 任务只借用管道。控制台关闭窗口时才终止 Node。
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

    def login(self, site):
        if site not in SITES or self.headless:
            raise BrowserError("请选择官网并关闭「后台无窗口运行」")
        self.request("login", site=site, chrome=chrome_path(), profile=str(PROFILE), headless=False, budget=55)

    def gemini(self, action: str, text: str = "") -> dict:
        if self.headless or action not in ("check", "ask"):
            raise BrowserError("Gemini 需要专用的有窗口 Chrome")
        if (action == "ask") != bool(text.strip()):
            raise BrowserError("Gemini 请求与操作不符")
        timeout = min(180, config.get("wait_timeout"))
        GEMINI_PROFILE.mkdir(mode=0o700, exist_ok=True)
        def progress(update):
            self.awaiting_app_choice = update.get("appChoice") is True

        try:
            return self.request("gemini", action=action, text=text, timeout=timeout, progress=progress,
                                chrome=chrome_path(), profile=str(GEMINI_PROFILE), headless=False,
                                budget=130 + (timeout if action == "ask" else 0))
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
        # Playwright 自带导航超时。这里另给进程失联、页面脚本挂起设硬上限。
        watchdog = threading.Timer(budget, self._timeout)
        watchdog.daemon = True
        watchdog.start()
        try:
            self.writer.write(json.dumps({"op": op, **args}, ensure_ascii=False) + "\n")
            self.writer.flush()
            while True:
                line = self.reader.readline()
                if not line:
                    raise BrowserError("专用浏览器已关闭或驱动已退出。请核对已发送内容，不会自动重发。")
                reply = json.loads(line)
                if op not in ("open", "gemini") or "progress" not in reply:
                    break
                if progress:
                    progress(reply["progress"])
        except (OSError, ValueError) as exc:
            raise BrowserError("网页驱动无响应。请检查 Node.js 版本和 Chrome，核对已发送内容，不会自动重发。") from exc
        finally:
            watchdog.cancel()
        if not reply.get("ok"):
            raise BrowserError(reply.get("error") or "网页操作失败，请检查连接")
        return reply

    def inspect(self, histories=None, *, progress=None, new_run=False) -> dict:
        # 包含 Chrome 启动、首次导航和用户在官网手动验证的时间。
        return self.request("open", budget=165, progress=progress, chrome=chrome_path(), profile=str(PROFILE),
                            headless=self.headless, histories=checked_histories(histories) if histories else None,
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
            raise PreflightError(states, headless=self.headless)
        return True

    def sync(self, plan: dict) -> dict:
        """只核对已打开的官网原会话。不会导航、准备发送或新建窗口。"""
        if self.headless or not self.active():
            raise BrowserError("请先在专用 Chrome 中选中两条原会话")
        return self.request("sync", budget=25, **plan)

    def restore(self, plan: dict) -> str:
        """核对用户选中的两条官网历史，绝不走新建对话的 open 流程。"""
        if self.headless:
            raise BrowserError("请先切换到 PC 有窗口模式")
        result = self.request("resume", budget=100, **plan)
        self.threads = result["threads"]
        self.recovered_vote = result.get("suggestsEnd") is True
        if os.environ.get("BFFD_UI_BROWSER") == "1":
            states = {site: {"status":"ready", "message":"已核对原会话"} for site in SITES}
            print(STATE_PREFIX + json.dumps(states), flush=True)
        return result["extra"]

    def submit(self, spec, text, *, first=False, draft=None):
        self.request("send", site=spec.name.lower(), text=text)
        return True

    def receive(self, src, dst, timeout, prompt, closing, remaining):
        reply = self.request("read", site=src.name.lower(), timeout=timeout, budget=timeout + 10)
        if reply.get("thread"):
            self.threads[src.name.lower()] = reply["thread"]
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
            if args[1] == "gemini":
                print("请在独立的普通 Chrome 中手动登录 Gemini，关闭该窗口后再回控制台检查 Gemini。")
            else:
                print("请在专用 Chrome 窗口完成登录并关闭该窗口，再运行 python pc_browser.py check。")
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
