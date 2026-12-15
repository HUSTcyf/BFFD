"""在 PC 网页或手机 ADB 模式下让 DeepSeek 与 ChatGPT 轮流发言。

每轮先核对公开回复和收尾标记。达到上限或双方连续建议结束时不再转发。
"""
from __future__ import annotations

import base64
import os
import re
import shutil
import shlex
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
from contextlib import nullcontext
from dataclasses import dataclass, field
from functools import cache

from convergence import Convergence, Decision, contains_notes
import stickers as sticker_service


@cache
def _find_adb() -> str:
    """按 ADB 环境变量、PATH、常用安装目录的顺序定位 adb。"""
    env = os.environ.get("ADB")
    if env:
        return env
    if shutil.which("adb"):
        return "adb"
    for p in (
        r"D:\platform-tools\adb.exe",
        r"C:\platform-tools\adb.exe",
        os.path.expanduser("~/platform-tools/adb.exe"),
        "/usr/bin/adb",
        "/usr/local/bin/adb",
    ):
        if os.path.exists(p):
            return p
    return "adb"  # 找不到就让 subprocess 报错，报错信息里能看出路径问题


ADB_IME = "com.android.adbkeyboard/.AdbIME"
# MSYS_NO_PATHCONV=1 必须设，否则 Git Bash 会把 /sdcard/xxx 转成
# D:/WorkBuddy/.../sdcard/xxx。
ADB_ENV = {**os.environ, "MSYS_NO_PATHCONV": "1"}

# --------------------------------------------------------------------------
# adb 封装
# --------------------------------------------------------------------------


def adb(*args: str, timeout: int = 60) -> str:
    """跑一条 adb 命令，返回 stdout。"""
    r = subprocess.run(
        [_find_adb(), *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        env=ADB_ENV,
    )
    return r.stdout


def shell(cmd: str, timeout: int = 60) -> str:
    return adb("shell", cmd, timeout=timeout)


def tap(x: int, y: int) -> None:
    shell(f"input tap {x} {y}")


# --------------------------------------------------------------------------
# 屏幕 / 窗口管理
#
# 设计原则：**全项目不写死任何像素坐标**。
# 所有点击和滑动都从「当前 App 的窗口矩形」按比例推算，窗口矩形本身
# 从无障碍树里该包可见节点的 bounds 取。所以换分辨率、换横竖屏、
# 换分屏比例都不用改代码。
# --------------------------------------------------------------------------

# 分屏模式下 uiautomator dump 只导出**当前焦点窗口**（实测 2026-12-10：
# 左右分屏时树里只有聚焦的那个 App）。所以抓树前要确保目标 App 已聚焦。
SPLIT_MODE = False


def display_size() -> tuple[int, int]:
    """整屏尺寸 (w, h)，已按当前旋转方向摆正。

    wm size 报的是物理分辨率，不随旋转变，所以要拿当前旋转换算。
    旋转从 dumpsys 里现查，不依赖缓存 —— 缓存只在抓树时更新，
    用它会在"刚转完屏还没抓树"时算错。
    """
    out = shell("wm size")
    m = re.search(r"(\d+)x(\d+)", out)
    if not m:
        return (1260, 2800)
    w, h = int(m.group(1)), int(m.group(2))
    return (h, w) if _is_landscape() else (w, h)


def _is_landscape() -> bool:
    """当前是否横屏。ROTATION_90 / ROTATION_270 都是横屏。"""
    out = shell("dumpsys activity activities | grep -m1 mGlobalConfig")
    return "ROTATION_90" in out or "ROTATION_270" in out


def window_rect(root: ET.Element, spec: AppSpec) -> tuple[int, int, int, int]:
    """当前 App 窗口在屏幕上的矩形 (x1, y1, x2, y2)。

    优先使用最外层窗口。ChatGPT 长段落即使在下半屏，顶部也可能被报成 0。
    缺少有效外层窗口时再用可见节点的并集。
    """
    for node in root:
        if node.get("package") == spec.pkg and node.get("class") == "android.widget.FrameLayout":
            left, top, right, bottom = bounds_of(node)
            if left < right and top < bottom:
                return left, top, right, bottom
    xs: list[int] = []
    ys: list[int] = []
    for n in iter_pkg(root, spec.pkg):
        x1, y1, x2, y2 = bounds_of(n)
        if x2 <= x1 or y2 <= y1:
            continue
        xs += [x1, x2]
        ys += [y1, y2]
    if not xs:
        w, h = display_size()
        return (0, 0, w, h)
    return (min(xs), min(ys), max(xs), max(ys))


def win_point(rect: tuple[int, int, int, int], fx: float, fy: float) -> tuple[int, int]:
    """窗口内相对坐标 (0~1) -> 屏幕绝对坐标。"""
    x1, y1, x2, y2 = rect
    return (
        int(x1 + (x2 - x1) * fx),
        int(y1 + (y2 - y1) * fy),
    )


def _is_locked() -> bool:
    """当前是否停在锁屏。"""
    out = shell("dumpsys window | grep mDreamingLockscreen")
    return "=true" in out


def wake_and_unlock() -> bool:
    """唤醒屏幕并解锁。返回是否已解锁。

    实测 2026-12-10：这台机器是**带 PIN 的锁屏**，`wm dismiss-keyguard`
    和 `keyevent 82` 都解不开，屏幕会一直是黑的 —— 表现为后续所有
    "找不到按钮"的诡异失败（树里只有 systemui，截图是黑帧）。

    PIN 不写进代码。要自动解锁就设环境变量 PHONE_PIN；没设时停在
    这里提示手动解锁，不硬闯。
    """
    shell("input keyevent 224")  # KEYCODE_WAKEUP
    time.sleep(0.8)
    # 测试期间别熄屏（USB 连接时保持常亮）
    shell("svc power stayon true")
    shell("wm dismiss-keyguard")  # 无密码锁屏这样就够了
    time.sleep(1.0)

    if not _is_locked():
        return True

    pin = os.environ.get("PHONE_PIN")
    if not pin:
        print("  [lock] 手机停在锁屏（需要 PIN）。")
        print("  [lock] 请手动解锁后重跑，或设环境变量 PHONE_PIN 自动解锁。")
        return False

    shell(f"input text {pin}")
    time.sleep(0.8)
    shell("input keyevent 66")  # KEYCODE_ENTER
    time.sleep(2.0)

    if _is_locked():
        print("  [lock] PIN 错误或解锁失败，请手动解锁后重跑")
        return False
    return True


def _lock_portrait(settle: float) -> None:
    shell("settings put system accelerometer_rotation 0")
    shell("settings put system user_rotation 0")
    time.sleep(settle)


def task_id_of(pkg: str) -> int | None:
    """查包名对应的**当前可见** taskId。

    行格式（实测）：
        * Recent #0: Task{4eae26b #1884 type=standard A=10404:com.openai.chatgpt ... displayId=0 mode=fullscreen sz=1}

    必须过滤 displayId=0：跑过的分屏会留下 `displayId=-1 sz=0` 的僵尸任务，
    它们排在列表前面。早期版本取第一个匹配，结果拿到僵尸任务去
    moveToSideStage，直接把屏幕锁上（实测 2026-12-10）。
    """
    out = shell("dumpsys activity recents")
    best: int | None = None
    for line in out.splitlines():
        if "Task{" not in line or f":{pkg} " not in line:
            continue
        if "displayId=0" not in line:
            continue
        m = re.search(r"Task\{[^#]*#(\d+)", line)
        if not m:
            continue
        tid = int(m.group(1))
        if best is None or tid > best:
            best = tid
    return best


def exit_all_split() -> None:
    """退出所有现存的分屏，清掉僵尸任务。

    不清的话，下一次 moveToSideStage 可能作用在僵尸任务上（实测会锁屏）。
    """
    global SPLIT_MODE
    out = shell("dumpsys activity recents")
    tids: list[int] = []
    for line in out.splitlines():
        if "Task{" in line and "multi-window" in line and "displayId=0" in line:
            m = re.search(r"Task\{[^#]*#(\d+)", line)
            if m:
                tids.append(int(m.group(1)))
    for tid in tids:
        shell(
            "dumpsys activity service SystemUIService WMShell "
            f"splitscreen exitSplitScreen {tid}"
        )
        time.sleep(1.5)
    if tids:
        print(f"  [split] 清掉 {len(tids)} 个残留分屏任务")
    SPLIT_MODE = False


def enter_split_screen(a: AppSpec, b: AppSpec) -> bool:
    """竖屏上下分屏，a 在上、b 在下。

    先清理残留任务。部分设备再次调用 moveToSideStage 会锁屏，
    因此只移动 a 一次，让系统把最近的另一个活任务 b 自动填入下方。
    """
    global SPLIT_MODE

    if not shell("cmd activity supports-split-screen-multi-window").strip().startswith("true"):
        print("  [split] 设备不支持分屏，退回全屏模式")
        return False

    exit_all_split()

    _lock_portrait(1.5)

    # b 先启动、a 后启动 —— a 是最近任务，移动它时 b 才有资格自动填另一侧
    for spec in (b, a):
        launch(spec.pkg)
        if task_id_of(spec.pkg) is None:
            print(f"  [split] FAIL: {spec.name} 不在最近任务里")
            return False

    tid = task_id_of(a.pkg)
    if tid is None:
        print(f"  [split] FAIL: 拿不到 {a.name} 的 taskId")
        return False
    shell(
        "dumpsys activity service SystemUIService WMShell "
        f"splitscreen moveToSideStage {tid} 0"
    )
    time.sleep(3.0)
    print(f"  [split] {a.name} -> 上半屏（task {tid}）")

    if _is_locked():
        print("  [split] FAIL: 分屏后屏幕被锁上了")
        return False

    # 确认 b 真的自动进了另一侧
    if not all(_in_split(spec.pkg) for spec in (a, b)):
        print(f"  [split] WARN: {b.name} 没进分屏。不再补调 moveToSideStage（会锁屏）")
        return False
    print(f"  [split] {b.name} -> 下半屏（自动填入）")

    SPLIT_MODE = True
    return True


def _in_split(pkg: str) -> bool:
    """该包是否有任务处于 multi-window 模式。"""
    out = shell("dumpsys activity recents")
    for line in out.splitlines():
        if "Task{" in line and f":{pkg} " in line and "displayId=0 " in line and "mode=multi-window" in line:
            return True
    return False


_inline_dump = True


def _dump_xml(timeout: float) -> str:
    """一次获取当前树。只在设备不支持直接输出时回退到文件。"""
    global _inline_dump
    options = dict(capture_output=True, encoding="utf-8", errors="replace", timeout=timeout, env=ADB_ENV)
    if _inline_dump:
        r = subprocess.run([_find_adb(), "exec-out", "uiautomator", "dump", "/dev/tty"], **options)
        data = r.stdout
        # uiautomator 在 XML 后面追加一行写入提示。半截 XML 不可用。
        start = data.find("<hierarchy")
        end = data.rfind("</hierarchy>")
        if not r.returncode and 0 <= start < end:
            return data[start:end + len("</hierarchy>")]
        reason = (r.stderr.strip() or data.strip() or "没有返回界面树")
        if start >= 0 or "/dev/tty" not in reason or "idle state" in reason:
            raise ValueError(f"uiautomator dump 返回 {r.returncode}，{reason[:150]}")
        _inline_dump = False

    # 旧设备上先确认本次写入成功，绝不在抓取失败时读取旧坐标。
    path = "/sdcard/_duel.xml"
    r = subprocess.run([_find_adb(), "shell", f"uiautomator dump {path}"], **options)
    if r.returncode or path not in r.stdout:
        reason = r.stderr.strip() or r.stdout.strip() or "未生成新的界面树"
        raise ValueError(f"uiautomator dump 返回 {r.returncode}，{reason[:150]}")
    r = subprocess.run([_find_adb(), "exec-out", "cat", path], **options)
    if r.returncode or not r.stdout.strip():
        raise ValueError(f"读取界面树失败，{r.stderr.strip()[:150] or '空树'}")
    return r.stdout


def dump_tree(timeout: float = 120, retries: int = 2, spec: AppSpec | None = None) -> ET.Element:
    """拉当前屏幕的无障碍树。

    优先用 exec-out 读取 XML。超时、空树和动画期间的失败均可重试。

    失败时返回空树（只有一个虚拟根），让调用方判成"什么都没找到"，
    而不是抛异常把整个流程打断。

    spec 传入时（分屏模式）会先确认树里有这个包的节点；没有就说明
    当前焦点在另一个 App 上，切过去重抓。**分屏下不传 spec 会拿到
    错误的树**，调用方拿不到任何节点却不知道原因。
    """
    def _grab() -> ET.Element:
        global _last_rotation
        root = ET.fromstring(_dump_xml(timeout))
        try:
            _last_rotation = int(root.get("rotation") or 0)
        except ValueError:
            _last_rotation = 0
        return root

    for attempt in range(retries + 1):
        try:
            root = _grab()
            if spec is not None and SPLIT_MODE:
                if not any(True for _ in iter_pkg(root, spec.pkg)):
                    print(f"  [focus] 树里没有 {spec.name}（分屏只导出焦点窗口），切过去重抓")
                    launch(spec.pkg)
                    root = _grab()
            return root
        except (subprocess.TimeoutExpired, ET.ParseError, ValueError) as e:
            print(f"  [dump] WARN: 第 {attempt + 1} 次抓树失败（{e}）")
            if attempt < retries:
                time.sleep(1.5)

    print("  [dump] ERROR: 抓树连续失败，返回空树")
    return ET.fromstring("<hierarchy rotation='0'></hierarchy>")


# --------------------------------------------------------------------------
# 节点工具
# --------------------------------------------------------------------------


def bounds_of(node: ET.Element) -> tuple[int, int, int, int]:
    """'[78,515][1188,1334]' -> (78, 515, 1188, 1334)"""
    m = re.match(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", node.get("bounds") or "")
    if not m:
        return (0, 0, 0, 0)
    return tuple(int(g) for g in m.groups())  # type: ignore[return-value]


def center(node: ET.Element) -> tuple[int, int]:
    x1, y1, x2, y2 = bounds_of(node)
    return (x1 + x2) // 2, (y1 + y2) // 2


def iter_pkg(root: ET.Element, pkg: str):
    """只取属于某个 app 的节点。分屏时两个 app 的节点混在同一棵树里。"""
    for n in root.iter("node"):
        if n.get("package") == pkg:
            yield n


def find_by_desc(root: ET.Element, pkg: str, desc: str) -> ET.Element | None:
    for n in iter_pkg(root, pkg):
        if n.get("content-desc") == desc:
            return n
    return None


def find_by_desc_re(root: ET.Element, pkg: str, pattern: str) -> ET.Element | None:
    rx = re.compile(pattern)
    for n in iter_pkg(root, pkg):
        d = n.get("content-desc") or ""
        if rx.match(d):
            return n
    return None


def find_edittext(root: ET.Element, pkg: str) -> ET.Element | None:
    """输入框。DeepSeek / ChatGPT 都只有一个 EditText。"""
    for n in iter_pkg(root, pkg):
        if n.get("class") == "android.widget.EditText":
            return n
    return None


# --------------------------------------------------------------------------
# app 适配配置
# --------------------------------------------------------------------------


@dataclass
class AppSpec:
    name: str
    pkg: str
    # 判停方式：
    #   "button" -> 检测最新回复的 done_desc 按钮（DeepSeek、ChatGPT）
    #   "stable" -> 检测回答文本连续 stable_polls 次不变
    done_mode: str = "button"
    done_desc: str = ""
    stable_polls: int = 3
    # 发送按钮的 desc（正则）
    send_desc_re: str = r"^发送$"
    # 新建对话：[(desc_or_text, 匹配方式)]，按顺序点
    #   DeepSeek 一步到位；ChatGPT 要先开侧边栏再点"新建"
    new_chat_steps: list[tuple[str, str]] = field(default_factory=list)
    # 输入框占位符文本（用来区分"空输入框"和"有内容"）
    input_hint: str = ""
    # 排除：这些文本不算回答（时间戳、已读、免责声明等）
    exclude_text_re: str = ""
    # 排除这些 desc 的节点（按钮不是回答）。只对 clickable 节点生效，
    # 因为 ChatGPT 的回答正文在 content-desc 里，不能按 desc 一刀切。
    exclude_desc_re: str = ""
    # 最短长度，短于此的不算回答正文
    min_answer_len: int = 40


DEEPSEEK = AppSpec(
    name="DeepSeek",
    pkg="com.deepseek.chat",
    done_mode="button",
    done_desc="复制",
    send_desc_re=r"^发送$",
    new_chat_steps=[("开启新对话", "desc")],
    input_hint="发消息",
    exclude_text_re=(
        r"^回答由 AI 生成，仅供参考$"
        r"|^本回答由\s*AI\s*生成，内容仅供参考，请仔细甄别[。]?$"
        r"|^已思考[（(]用时\s*\d+(?:\.\d+)?\s*秒[）)]$"
        r"|^深度思考$|^智能搜索$|^发消息.*$"
        r"|^你好，.*$"
    ),
    exclude_desc_re=(
        r"^(复制|喜欢|不喜欢|朗读|分享|本轮用量|重新生成|"
        r"打开侧边栏|开启新对话|自动朗读|上传文件|切换至语音|转至底部|发送)$"
    ),
)

# 实测 2026-12-09 (Android 16, ChatGPT 中文版)
# 判停按钮和 DeepSeek 一样都叫"复制"（首轮我漏看了 y=2060 那一行，误判成没有）
CHATGPT = AppSpec(
    name="ChatGPT",
    pkg="com.openai.chatgpt",
    done_mode="button",
    done_desc="复制",
    send_desc_re=r"^发送消息$",
    new_chat_steps=[("导航菜单", "desc"), ("新建", "text")],
    input_hint="询问 ChatGPT",
    exclude_text_re=r"^星期[一二三四五六日]愉快$|^今天想聊些什么？$|^6\.2 即时$",
    exclude_desc_re=(
        r"^(导航菜单|开始语音对话|编辑菜单|附件|语音输入|聊天|探索|dot|"
        r"复制|回复优秀|回复不佳|朗读|分享|更多操作|发送消息|展开消息编辑器)$"
    ),
)


# --------------------------------------------------------------------------
# 读取回答
# --------------------------------------------------------------------------


def node_text(node: ET.Element) -> str:
    """取节点正文。

    实测差异（2026-12-09, Android 16）：
      - DeepSeek: text 完整，content-desc 为空
      - ChatGPT:  content-desc 完整，text 被截断在 ~69 字

    所以 desc 优先、text 回退。两个都要取长者，避免拿到截断版。
    """
    d = (node.get("content-desc") or "").strip()
    t = (node.get("text") or "").strip()
    return d if len(d) >= len(t) else t


def _message_panels(root: ET.Element, spec: AppSpec):
    """包含正文 TextView 的消息面板，排除输入框和工具栏。"""
    for node in iter_pkg(root, spec.pkg):
        if node.get("resource-id") == "chat_message_list":
            yield node
        elif node.get("scrollable") == "true" and node.get("class") == "android.view.View":
            if any(child.get("class") == "android.widget.TextView" and node_text(child)
                   for child in node.iter("node")):
                yield node


def _message_text_nodes(root: ET.Element, spec: AppSpec) -> set[ET.Element]:
    return {n for panel in _message_panels(root, spec) for n in panel.iter("node")
            if n.get("class") == "android.widget.TextView" and n.get("clickable") != "true"}


def _copy_action_rows(root: ET.Element, spec: AppSpec) -> dict[int, int]:
    """返回包含复制按钮的整行纵向范围，包括行内垂直居中的文字标签。"""
    rows: dict[int, list[str]] = {}
    copies: dict[int, int] = {}
    for node in iter_pkg(root, spec.pkg):
        desc = (node.get("content-desc") or "").strip()
        if not desc or len(desc) > 12:
            continue
        left, top, right, bottom = bounds_of(node)
        if right <= left or bottom <= top:
            continue
        rows.setdefault(top, []).append(desc)
        if desc == spec.done_desc:
            copies[top] = bottom
    return {top: bottom for top, bottom in copies.items() if len(rows[top]) >= 3}


def read_answer(
    root: ET.Element,
    spec: AppSpec,
    exclude_exact: str = "",
) -> str:
    """读取界面树中最后一条 AI 回复的正文片段，长文全文以复制结果为准。"""
    nodes = _answer_nodes(root, spec, exclude_exact, _copy_action_rows(root, spec))
    return "\n".join(node_text(n) for n in nodes).strip()


def _answer_nodes(
    root: ET.Element, spec: AppSpec, exclude_exact: str, action_rows: dict[int, int],
) -> list[ET.Element]:
    """筛选最后一条 AI 回复的正文节点，供文本读取和复制按钮定位共用。

    做法：收集该 app 所有长文本 TextView，按 y 坐标排序后拼接。
    用户消息靠右（x 起点大），AI 回答靠左，按 x 起点区分。

    坑（实测 2026-12-09）：几何判据不可靠。
    DeepSeek 用户消息 x1=532、回答 x1=78，阈值 441 分得开。但用户消息
    一旦很长会折行缩进，x1 掉到 287、x2 约 1150，宽度和回答几乎一样
    —— 试过加 x2 兜底判据，仍然误判。

    所以最可靠的是 exclude_exact：调用方自己知道灌了什么文本进来，
    直接按内容剔掉，比猜几何稳。几何判据只作为兜底。
    """
    ex_text = re.compile(spec.exclude_text_re) if spec.exclude_text_re else None
    ex_desc = re.compile(spec.exclude_desc_re) if spec.exclude_desc_re else None

    def _is_injected(t: str) -> bool:
        """t 是否是脚本自己灌进来的文本。

        只认方括号标记（【你之前的记忆】这类），不认子串。

        踩过的两个坑：
          1. 用整段 in 判断 —— 长文本在树里被拆成多段，每段只含一部分，
             全部漏掉，提示词被当成 AI 回答。
          2. 用"开头 12 字"或"是提示词的子串"判断 —— 真回答的文本可能是
             提示词里旧记忆的子串（UPDATE_PROMPT 内嵌了旧记忆），
             结果把真回答也排掉，read_answer 返回空串。

        方括号标记是脚本自己写的固定格式，回答正文不会出现，最稳。
        """
        if not exclude_exact:
            return False
        s = t.strip()
        if s == exclude_exact.strip():
            return True
        if not s:
            return False
        for mark in re.findall(r"【[^】]{1,12}】", exclude_exact):
            if mark in s:
                return True
        return False

    cands: list[tuple[int, ET.Element]] = []
    # 用来算"最后一条用户消息"的 y —— 包含被 exclude_exact 剔掉的节点。
    # 因为被剔掉的那条**本身就是一条用户消息**（脚本自己灌进来的），
    # 它的 y 正是"这条之前的都是旧回答"的分界线。
    # 早期版本只用过滤后的 cands 算分界，导致旧回答粘进结果（踩过）。
    user_ys: list[int] = []

    # app 随机弹的评价条（结构特征识别），它们的文本不是回答正文
    ui_rows = _ui_prompt_rows(root, spec)
    message_nodes = _message_text_nodes(root, spec)

    # 阈值按当前窗口宽度计算，横屏或左右分屏时不能用整屏宽度。
    wx1, _, wx2, _ = window_rect(root, spec)
    thresh = wx1 + (wx2 - wx1) * 0.35

    for n in iter_pkg(root, spec.pkg):
        if n.get("class") == "android.widget.EditText":
            continue
        t = node_text(n)
        if not t or (len(t) < spec.min_answer_len and n not in message_nodes):
            continue
        if ex_text and ex_text.search(t):
            continue
        # desc 排除只对 clickable 节点生效：ChatGPT 正文在 desc 里，
        # 按 desc 一刀切会把回答本身排掉。
        if ex_desc and n.get("clickable") == "true":
            d = n.get("content-desc") or ""
            if ex_desc.match(d):
                continue
        x1, y1, _, y2 = bounds_of(n)
        if ui_rows and (y1 in ui_rows or y2 in ui_rows):
            continue
        # ChatGPT 的「来源」是操作行右侧的 TextView，顶边与复制图标不同。
        # 必须在推断用户消息之前排除，正文中提到「来源」则应正常保留。
        if any(top <= (y1 + y2) // 2 < bottom for top, bottom in action_rows.items()):
            continue
        if _is_injected(t) or x1 > thresh:
            user_ys.append(y1)
        else:
            cands.append((y1, n))

    last_user_y = max(user_ys) if user_ys else -1
    cands.sort(key=lambda p: p[0])
    return [n for y1, n in cands if y1 > last_user_y]


def is_done(root: ET.Element, spec: AppSpec, exclude_exact: str = "") -> bool:
    """回答是否生成完成。

    必须用 find_last_copy_button 而不是"存在复制按钮"：
    旧回答的操作行可能还在屏幕上，用后者会立刻误判成已完成。

    exclude_exact 必须传：它决定"哪条是最后一条回答"，
    不传的话脚本自己灌的提示词会被当成回答，判停判到旧回答上。
    """
    if not spec.done_desc or is_generating(root, spec) or _find_bottom_btn(root, spec) is not None:
        return False
    return find_last_copy_button(root, spec, exclude_exact) is not None


def is_generating(root: ET.Element, spec: AppSpec) -> bool:
    return any(
        node.get("resource-id") == "chat_stop" or
        node.get("content-desc") in ("停止生成", "停止回复") or
        (spec.pkg == CHATGPT.pkg and node.get("class") == "android.view.View"
         and node.get("content-desc") == "停止")
        for node in iter_pkg(root, spec.pkg)
    )


def _ui_prompt_rows(root: ET.Element, spec: AppSpec) -> set[int]:
    """识别 app 随机弹的评价条，返回它们占据的 y 行。

    实测弹过两种（文本都不一样，说明是随机的）：
        「你喜欢这种回复风格吗？」+ 是/否
        「到目前为止，这段对话对你有帮助吗？」+ 是/否
    所以**不能靠文本黑名单**，用户指出过这点。

    改用结构特征识别，三条同时满足：
      1. 同一 y 行上恰好有 2 个 desc，且都是「是」「否」这类单词
      2. 该行附近有一个问题文本节点（以？结尾）
      3. 该行在输入框上方（评价条总是贴着输入框）

    满足这三条的 y 行的文本节点不算"回答正文"，
    因为它们是 app 的 UI 提示，不是对话内容。
    """
    rows: dict[int, list[str]] = {}
    for n in iter_pkg(root, spec.pkg):
        d = (n.get("content-desc") or "").strip()
        if not d or len(d) > 4:
            continue
        _, y1, _, _y2 = bounds_of(n)
        rows.setdefault(y1, []).append(d)

    # 是/否 按钮行
    yesno_rows = {
        y for y, ds in rows.items() if len(ds) == 2 and set(ds) <= {"是", "否"}
    }
    if not yesno_rows:
        return set()

    # 找输入框 y，评价条在它上方
    box = find_by_desc(root, spec.pkg, spec.input_hint)
    if box is None:
        return set()
    _, box_y, _, _ = bounds_of(box)

    result: set[int] = set()
    for n in iter_pkg(root, spec.pkg):
        t = node_text(n).strip()
        if not t:
            continue
        _, y1, _, y2 = bounds_of(n)
        if y1 >= box_y:
            continue
        # 问题文本：以问号结尾，且紧邻某个是/否按钮行（上下 120px 内）
        if t.endswith("？") or t.endswith("?"):
            if any(abs(y1 - yy) <= 120 for yy in yesno_rows):
                result.add(y1)
                result.add(y2)
    # 按钮行本身也算
    for y in yesno_rows:
        if y < box_y:
            result.add(y)
    return result


def find_last_copy_button(
    root: ET.Element,
    spec: AppSpec,
    exclude_exact: str = "",
) -> ET.Element | None:
    """找**最后一条回答**的「复制」按钮。

    只判断"存在复制按钮"不够（2026-12-09 用户两次指出）：
      1. 历史会话里上一轮回答的操作行可能还在屏幕上
      2. 屏幕上同时有两条回答时，旧回答的按钮可能可见而新的被挤出屏幕
      3. app 会随机弹评价条，它们在按钮下方，会被误判成"下面还有回答"

    判据分三层，都不依赖具体文案：

    1. **操作行识别（结构特征）**
       回答的操作行是一条横向按钮组，同一 y 上有多个 desc：
         ChatGPT  复制|回复优秀|回复不佳|朗读|分享|更多操作   (同 y 6 个)
         DeepSeek 复制|喜欢|不喜欢|朗读|分享|本轮用量|重新生成 (同 y 7 个)
       但"同 y >=3 个 desc"太宽 —— 输入框行（询问 ChatGPT|附件|语音输入）
       和底部导航（聊天|dot|探索）也满足。
       -> 操作行定义为：同 y 上 >=3 个短 desc **且包含 done_desc**。

    2. **定位最后一条回答正文**
       用 read_answer 的同一套逻辑算出最后一条 AI 回答的文本，
       再从树上找出这些正文节点的 y 范围。
       exclude_exact 必须传（脚本自己灌的提示词/种子），
       否则它会被当成 AI 回答，导致定位错位。

    3. **按钮归属判定**
       按钮必须在最后一条正文**之后**（y1 >= 正文底部）。
       满足这个条件的操作行才是"最新回答的按钮"。
       评价条用 _ui_prompt_rows 识别（结构特征），不算正文。
    """
    action_rows = _copy_action_rows(root, spec)
    if not action_rows:
        return None

    # 只用正文节点自身的位置。ChatGPT 还会返回边界为零的离屏段落。
    nodes = _answer_nodes(root, spec, exclude_exact, action_rows)
    bottoms = [bounds_of(n)[3] for n in nodes if bounds_of(n)[3] > 0]
    if not bottoms:
        return None
    answer_bottom = max(bottoms)

    # --- 3. 按钮必须在最后一条正文之后 ---
    editor = _find_input(root, spec)
    editor_top = bounds_of(editor)[1] if editor is not None else None
    buttons = [n for n in iter_pkg(root, spec.pkg) if n.get("content-desc") == spec.done_desc
               and bounds_of(n)[1] in action_rows and bounds_of(n)[1] >= answer_bottom
               and (editor_top is None or bounds_of(n)[3] <= editor_top)]
    if not buttons:
        # 最新回答的按钮不在屏幕上（被挤出去了）-> 让调用方去滚
        print(f"  [btn] 最后一条正文底部 y={answer_bottom}，其操作行不在屏幕内")
        return None

    return min(buttons, key=lambda n: bounds_of(n)[1])


BOTTOM_BTN_DESCS = ("滚动到底部", "转至底部")


def _find_bottom_btn(root: ET.Element, spec: AppSpec) -> ET.Element | None:
    """找 app 自带的"回到底部"箭头按钮。"""
    for desc in BOTTOM_BTN_DESCS:
        btn = find_by_desc(root, spec.pkg, desc)
        if btn is not None:
            return btn
    return None


def _bottom_jump_point(root: ET.Element, spec: AppSpec) -> tuple[int, int] | None:
    """仅允许 DeepSeek 点击已确认可用的回底按钮。"""
    # ChatGPT 的箭头常在抓树和实际点击之间淡出。只用它判断尚未到底。
    if spec.pkg != DEEPSEEK.pkg:
        return None
    arrow = _find_bottom_btn(root, spec)
    editor = _find_input(root, spec)
    if arrow is None or editor is None or arrow.get("enabled") == "false":
        return None
    x, y = center(arrow)
    wx1, wy1, wx2, wy2 = window_rect(root, spec)
    if not (wx1 < x < wx2 and wy1 < y < min(wy2, bounds_of(editor)[1])):
        return None
    clickable = False
    for node in iter_pkg(root, spec.pkg):
        if node.get("clickable") != "true" or node.get("enabled") == "false":
            continue
        left, top, right, bottom = bounds_of(node)
        if left <= x < right and top <= y < bottom:
            if arrow not in node.iter() and node not in arrow.iter():
                return None
            clickable = True
    return (x, y) if clickable else None


def _message_scroll_points(spec: AppSpec, root: ET.Element) -> tuple[int, int, int] | None:
    """滚轮落点和短滑终点，仅限当前消息面板内、编辑器上方。"""
    box = _find_input(root, spec)
    if box is None:
        return None
    wx1, wy1, wx2, wy2 = window_rect(root, spec)
    panels = []
    for n in _message_panels(root, spec):
        if n.get("scrollable") != "true":
            continue
        x1, y1, x2, y2 = bounds_of(n)
        left, right = max(wx1, x1), min(wx2, x2)
        top, bottom = max(wy1, y1), min(wy2, y2)
        if right - left >= (wx2 - wx1) / 2 and bottom > top:
            panels.append((left, top, right, bottom))
    if not panels:
        return None
    left, top, right, bottom = max(panels, key=lambda p: (p[2] - p[0]) * (p[3] - p[1]))
    height = min(bottom, bounds_of(box)[1]) - top
    if height < (bottom - top) * 0.25:
        return None
    return (left + right) // 2, top + int(height * 0.60), top + int(height * 0.39)


def _swipe_down(spec: AppSpec, root: ET.Element) -> bool:
    """在会话内容区向上滑动。无法确定安全起点时跳过。"""
    points = _message_scroll_points(spec, root)
    if points is None:
        return False
    cx, y_from, y_to = points
    shell(f"input swipe {cx} {y_from} {cx} {y_to} 420")
    return True


def _keyboard_shown() -> bool:
    """软键盘当前是否弹起。

    dumpsys input_method 的 mInputShown 是唯一可靠信号 —— 树里看不出来
    （实测键盘弹起时树里没有任何 systemui/输入法节点）。
    """
    return "mInputShown=true" in shell("dumpsys input_method | grep mInputShown")


def _dismiss_keyboard() -> bool:
    """收起软键盘，返回是否真的收起来了。

    键盘弹起会压缩可视区，滑动起点可能落在输入框或键盘上 ->
    触发点击 -> 往输入框乱打字（实测打出「6.2 即时」）甚至把 App 挤回首页。

    **实测 2026-12-10：这台机器上 `keyevent 111`（ESC）收不起键盘**，
    mInputShown 一直是 true。旧代码发完 111 就当键盘收了，接着按"无键盘"
    的布局算滑动坐标，于是又误触 —— 这就是"滑动还是误触"的根因。

    改用 `keyevent 4`（BACK）实测有效。但 BACK 有副作用：键盘已经收起时
    再按会返回上一级 / 退到首页。所以必须**先查状态，只在键盘真的弹起时按**，
    按完再查一次确认。
    """
    if not _keyboard_shown():
        return True

    shell("input keyevent 4")  # BACK：键盘弹起时只收键盘，不返回上一级
    time.sleep(0.6)

    if not _keyboard_shown():
        return True

    # 极少数情况 BACK 没反应，再试一次；仍失败就如实告诉调用方
    shell("input keyevent 4")
    time.sleep(0.6)
    return not _keyboard_shown()


def _visible_fingerprint(root: ET.Element, spec: AppSpec) -> tuple:
    """只对**可见**节点算指纹，用来判断"滑了但屏幕没动 = 已经到底"。

    必须排除 bounds=[0,0][0,0] 的节点：ChatGPT 把整篇回答塞在十几个
    这种不可见节点里（实测 13 个），它们的内容不随滚动变化，
    混进来会让指纹永远"相同"，导致一滑就误判到底。
    """
    return tuple(
        sorted(
            (n.get("bounds") or "", (n.get("text") or "")[:20])
            for n in iter_pkg(root, spec.pkg)
            if n.get("bounds") not in (None, "", "[0,0][0,0]")
        )
    )


def _prompt_visible(root: ET.Element, spec: AppSpec, prompt: str) -> bool:
    """当前问题仍在消息面板时，按钮归属检查能排除它之前的所有旧回答。"""
    return bool(prompt.strip()) and any(
        bounds_of(n)[3] > 0 and node_text(n) == prompt.strip()
        for n in _message_text_nodes(root, spec)
    )


def _visible_body(root: ET.Element, spec: AppSpec) -> set[tuple[str, str]]:
    """箭头淡出本身不代表内容移动，单独比较可见正文。"""
    return {(n.get("bounds", ""), node_text(n)[:64]) for n in _message_text_nodes(root, spec)
            if bounds_of(n)[3] > 0 and node_text(n)}


def ensure_copy_visible(
    spec: AppSpec,
    exclude_exact: str = "",
    max_rounds: int = 12,
    swipes_per_round: int = 1,
    settle: float = 0.0,
) -> bool:
    """确认最新回复的复制按钮可用。兼容旧参数 swipes_per_round，每次操作后都复查。"""
    root = dump_tree(spec=spec)
    return _locate_copy_tree(spec, root, exclude_exact, max_rounds, settle=settle) is not None


def _locate_copy_tree(
    spec: AppSpec, root: ET.Element, exclude_exact: str,
    max_rounds: int = 12, *, settle: float = 0.0, deadline: float | None = None,
) -> ET.Element | None:
    """定位末条回复。每次点击或滚动后都读新树，避免沿用旧窗口坐标。"""
    def _visible(tree: ET.Element) -> bool:
        return is_done(tree, spec, exclude_exact)

    def _reread() -> ET.Element:
        # uiautomator 本身会等窗口空闲，无需每次操作后再固定等 600 ms。
        if settle > 0:
            time.sleep(settle)
        if deadline is None:
            return dump_tree(spec=spec)
        return _poll_tree(spec, deadline)

    mode = "分屏" if SPLIT_MODE else "全屏"
    if is_generating(root, spec):
        return None
    if _visible(root) and (SPLIT_MODE or _prompt_visible(root, spec, exclude_exact)
                           or _message_scroll_points(spec, root) is None):
        print("  [scroll] 最新回答的按钮已可见，无需滚动")
        return root

    if SPLIT_MODE and _keyboard_shown():
        if not _dismiss_keyboard():
            print("  [scroll] 无法收起键盘，停止定位")
            return None
        root = _reread()
        if _visible(root):
            return root

    tried_jump = False
    tried_large_wheel = False
    use_wheel = True
    for _ in range(max_rounds):
        if is_generating(root, spec) or (deadline is not None and time.monotonic() >= deadline):
            return None
        point = None if tried_jump else _bottom_jump_point(root, spec)
        if point is not None:
            tried_jump = True
            tap(*point)
            root = _reread()
            if _visible(root):
                print(f"  [scroll] {mode}原生按钮一次直达最新回复")
                return root
            if is_generating(root, spec):
                return None

        # ChatGPT 直接滚动。DeepSeek 的回底按钮不可用或未到位时也走此路径。
        points = _message_scroll_points(spec, root)
        if points is None:
            print(f"  [scroll] {mode}消息区不可见，停止定位")
            return None
        before = _visible_fingerprint(root, spec)
        # 全屏 ChatGPT 的箭头会淡出。只用它确认远离末尾，不点击箭头。
        large = (not SPLIT_MODE and spec.pkg == CHATGPT.pkg and not tried_large_wheel
                 and use_wheel and _find_bottom_btn(root, spec) is not None)
        if large:
            tried_large_wheel = True
            old_body = _visible_body(root, spec)
        if use_wheel:
            x, y, _end = points
            shell(f"input mouse scroll {x} {y} --axis VSCROLL,{-960 if large else -48}")
        else:
            _swipe_down(spec, root)
        root = _reread()
        if is_generating(root, spec):
            return None
        if large:
            # 新树中正文确实移动、箭头消失且最后一条操作行可用才提前返回。
            if old_body and old_body != _visible_body(root, spec) and _visible(root):
                print("  [scroll] 全屏滚轮一次到达最新回复")
                return root
            continue  # 证据不足或设备忽略大步进，回到原来的小步滚轮。
        stationary = _visible_fingerprint(root, spec) == before
        if _visible(root) and (SPLIT_MODE or stationary):
            method = "滚轮" if use_wheel else "短滑"
            print(f"  [scroll] {mode}{method}已定位最新回复的复制按钮")
            return root
        if stationary:
            if not use_wheel:
                break
            use_wheel = False
    print(f"  [scroll] {mode}未找到最新回复的复制按钮")
    return None


def _poll_tree(spec: AppSpec, deadline: float) -> ET.Element:
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        return ET.Element("hierarchy")
    # 外层轮询会重试。流式输出造成抓取失败时无需嵌套多次等待。
    return dump_tree(timeout=min(120, remaining), retries=0, spec=spec)


def poll_trees(spec: AppSpec, deadline: float, poll: float):
    """poll 是相邻两次抓取开始的最短间隔，抓取和处理本身的耗时计入间隔。"""
    while (start := time.monotonic()) < deadline:
        tree = _poll_tree(spec, deadline)
        if time.monotonic() >= deadline:
            return
        yield tree
        delay = min(deadline, start + poll) - time.monotonic()
        if delay > 0:
            time.sleep(delay)


def _wait_done_tree(spec: AppSpec, timeout: float, poll: float, exclude_exact: str) -> ET.Element | None:
    deadline = time.monotonic() + timeout
    previous = ""
    stable = 0
    scrolled = False

    for root in poll_trees(spec, deadline, poll):
        if not len(root) or is_generating(root, spec):
            previous, stable = "", 0
            scrolled = False
            continue

        has_messages = next(_message_panels(root, spec), None) is not None
        cur = read_answer(root, spec, exclude_exact=exclude_exact) if has_messages else ""
        if spec.done_mode == "button" and (is_done(root, spec, exclude_exact) or
                (not scrolled and (cur or _find_bottom_btn(root, spec) is not None))):
            scrolled = True
            ready = _locate_copy_tree(spec, root, exclude_exact, deadline=deadline)
            if ready is not None:
                return ready
            previous, stable = "", 0
            continue

        if cur and cur == previous:
            stable += 1
            if stable >= spec.stable_polls:
                print(f"  [wait] 文本稳定 {spec.stable_polls} 次（{len(cur)} 字）")
                if spec.done_mode != "button":
                    return root
                scrolled = False
                stable = 0
        else:
            stable = 0
        previous = cur

    return None


# --------------------------------------------------------------------------
# 写入 + 发送
# --------------------------------------------------------------------------


KEYCODE_PASTE = 279  # 系统级粘贴，绕过"读剪贴板"（Android 16 上 adb 读不到）


def launch(pkg: str) -> None:
    """把 app 切到前台。"""
    shell(f"monkey -p {pkg} -c android.intent.category.LAUNCHER 1")
    time.sleep(2.5)


def find_node(root: ET.Element, pkg: str, key: str, mode: str) -> ET.Element | None:
    """按 desc 或 text 精确找节点。"""
    attr = "content-desc" if mode == "desc" else "text"
    for n in iter_pkg(root, pkg):
        if (n.get(attr) or "") == key:
            return n
    return None


def _sidebar_new_chat(root: ET.Element, pkg: str) -> ET.Element | None:
    """ChatGPT 的「新建」在搜索或设置旁边，列表里也可能有同名会话。"""
    rows = [bounds_of(n) for n in iter_pkg(root, pkg) if n.get("content-desc") in ("搜索", "设置")]
    for n in iter_pkg(root, pkg):
        if n.get("text") != "新建":
            continue
        x1, y1, x2, y2 = bounds_of(n)
        if x1 < x2 and y1 < y2 and any(x2 <= left and top <= (y1 + y2) // 2 < bottom
                                      for left, top, _, bottom in rows):
            return n
    return None


def new_chat(spec: AppSpec) -> bool:
    """新建一个空对话。

    实测（2026-12-09）：
      - DeepSeek: 顶部「开启新对话」一步到位
      - ChatGPT:  先点「导航菜单」开侧边栏，再点底部「新建」
    """
    print(f"  [new] {spec.name} 新建对话")
    root = None
    for key, mode in spec.new_chat_steps:
        if root is None:
            root = dump_tree(spec=spec)
        if key == "导航菜单" and _sidebar_new_chat(root, spec.pkg) is not None:
            # 手动查看历史后侧边栏可能已展开，直接用这棵树做下一步。
            continue
        if key == "开启新对话":
            close = find_by_desc(root, spec.pkg, "关闭侧边栏")
            if close is not None:
                tap(*center(close))
                time.sleep(0.6)
                root = dump_tree(spec=spec)
        node = _sidebar_new_chat(root, spec.pkg) if key == "新建" else find_node(root, spec.pkg, key, mode)
        if node is None and key == "导航菜单":
            # ChatGPT 的临时聊天页以「关闭」取代导航入口，先返回主界面。
            close = find_by_desc(root, spec.pkg, "关闭")
            if close is not None and _find_input(root, spec) is not None:
                tap(*center(close))
                time.sleep(1.0)
                node = find_node(dump_tree(spec=spec), spec.pkg, key, mode)
        if node is None:
            print(f"  [new] FAIL: 找不到 {key!r} ({mode})")
            return False
        x, y = center(node)
        tap(x, y)
        root = None
        time.sleep(2.0)
    print(f"  [new] OK")
    return True


def _copy_reply_preview(spec: AppSpec, exclude_exact: str, root: ET.Element | None = None) -> str | None:
    """复制回答，同时保留操作行附近的正文供粘贴后核对。"""
    if root is None or find_last_copy_button(root, spec, exclude_exact) is None:
        root = _locate_copy_tree(spec, dump_tree(spec=spec), exclude_exact)
    if root is None:
        print(f"  [copy] FAIL: 找不到 {spec.name} 最新回答的「{spec.done_desc}」")
        return None

    btn = find_last_copy_button(root, spec, exclude_exact)
    if btn is None:
        print("  [copy] FAIL: 按钮在确认后消失了")
        return None

    nodes = _answer_nodes(root, spec, exclude_exact, _copy_action_rows(root, spec))
    button_top = bounds_of(btn)[1]
    visible = [node_text(n) for n in nodes if 0 < bounds_of(n)[3] <= button_top]
    if not visible:
        return None
    preview = max(visible, key=len)
    x, y = center(btn)
    tap(x, y)
    time.sleep(1.0)
    print(f"  [copy] 已点 {spec.name} 的复制按钮，等待粘贴校验")
    return preview


def _find_input(root: ET.Element, spec: AppSpec) -> ET.Element | None:
    """找输入框。

    三级回退（实测 2026-12-09）：
      1. EditText —— 聚焦后的真实输入框
      2. 按 desc 匹配 input_hint —— ChatGPT 首页未聚焦时只有外层容器
         （desc=「询问 ChatGPT」）
      3. 按 text 前缀匹配 input_hint —— DeepSeek 未聚焦时输入框是个
         占位符 TextView（text=「发消息或按住说话」），既不是 EditText
         也没有 desc。历史会话里同样是这个状态（踩过：seed_to 找不到框）
    """
    box = find_edittext(root, spec.pkg)
    if box is not None:
        return box

    box = find_by_desc(root, spec.pkg, spec.input_hint)
    if box is not None:
        return box

    if spec.input_hint:
        for n in iter_pkg(root, spec.pkg):
            if (n.get("text") or "").startswith(spec.input_hint):
                return n
    return None


def _empty_editor(root: ET.Element, spec: AppSpec) -> bool:
    """DeepSeek 聚焦后的空框会把「发消息」同时填进 text 和 hint。"""
    box = _find_input(root, spec)
    if box is None or find_by_desc_re(root, spec.pkg, spec.send_desc_re) is not None:
        return False
    if box.get("class") != "android.widget.EditText":
        return True
    text = box.get("text", "").strip()
    return not text or text == box.get("hint")


def paste_to(spec: AppSpec, replace: bool = False) -> bool:
    """把剪贴板内容粘进 spec 的输入框（不发送）。

    用 keyevent 279 系统级粘贴，不需要切输入法。
    实测 2026-12-09：DeepSeek 327 字回答一次粘进去，一字不差。

    不滚动：粘贴发生在新会话里，输入框本来就在屏幕底部。
    """
    root = dump_tree(spec=spec)
    box = _find_input(root, spec)
    if box is None:
        print(f"  [paste] FAIL: 找不到 {spec.name} 的输入框")
        return False
    if not replace and not _empty_editor(root, spec):
        print(f"  [paste] {spec.name} 有未发送的草稿，保留原文并中止")
        return False

    tap(*center(box))
    time.sleep(1.2)

    if replace:
        shell("input keycombination KEYCODE_CTRL_LEFT KEYCODE_A")
    shell(f"input keyevent {KEYCODE_PASTE}")
    time.sleep(1.8)
    print(f"  [paste] OK: 已粘贴到 {spec.name}")
    return True


def seed_to(spec: AppSpec, text: str, *, require_empty: bool = False) -> bool:
    """把种子文本（主题）灌进输入框（不发送）。

    adb 在 Android 16 上读写剪贴板都不通（cmd clipboard 被 vivo 阉掉），
    所以第一轮的主题不能走"复制->粘贴"，必须用 ADBKeyboard base64 广播。
    实测 2026-12-09：DeepSeek 和 ChatGPT 都能正常灌入中文。
    """
    print(f"  [seed] -> {spec.name}: {text[:30]}")
    previous_ime = shell("settings get secure default_input_method").strip()
    set_ime(ADB_IME)
    time.sleep(0.8)
    try:
        root = dump_tree(spec=spec)
        box = _find_input(root, spec)
        if box is None:
            print(f"  [seed] FAIL: 找不到 {spec.name} 的输入框")
            return False
        if require_empty and not _empty_editor(root, spec):
            print(f"  [seed] {spec.name} 有未发送的草稿，保留原文并中止")
            return False
        x, y = center(box)
        tap(x, y)
        time.sleep(1.2)
        clear_text()
        time.sleep(0.5)
        type_text(text)
        time.sleep(1.8)
        print(f"  [seed] OK")
        return True
    finally:
        if previous_ime and previous_ime != "null":
            set_ime(previous_ime)
        time.sleep(0.5)


def send(spec: AppSpec, root: ET.Element | None = None) -> bool:
    """点发送按钮。

    不滚动：send 总是紧跟在 seed_to / paste_to 之后，
    那时输入框和发送按钮都在屏幕底部。
    """
    if root is None:
        root = dump_tree(spec=spec)
    btn = find_by_desc_re(root, spec.pkg, spec.send_desc_re)
    if btn is None:
        print(f"  [send] FAIL: 找不到发送按钮 (re={spec.send_desc_re})")
        return False
    x, y = center(btn)
    tap(x, y)
    time.sleep(2.0)
    print(f"  [send] OK")
    return True


def _stage_reply(src: AppSpec, dst: AppSpec, exclude_exact: str,
                 ready: ET.Element | None = None) -> tuple[str, ET.Element] | None:
    """从目标编辑框校验并取回源回复全文。是否发送由主循环决定。"""
    for attempt in range(2):
        if attempt:
            launch(src.pkg)
        preview = _copy_reply_preview(src, exclude_exact, ready if not attempt else None)
        if not preview:
            return None
        if dst is not src:
            launch(dst.pkg)
        if not paste_to(dst, replace=bool(attempt)):
            return None
        root = dump_tree(spec=dst)
        editor = find_edittext(root, dst.pkg)
        if editor is None:
            print(f"  [relay] 未读取到 {dst.name} 编辑框，未发送")
            continue
        pasted = editor.get("text", "").strip()
        if _matches_reply(pasted, preview):
            print(f"  [relay] 正文校验通过（{len(pasted)} 字）")
            return pasted, root
        print("  [relay] 粘贴内容与源回复不符，未发送")
    return None


def _discard_reply(spec: AppSpec, root: ET.Element) -> bool:
    """只清空刚粘贴并验证过的草稿。检查结果，避免日后误发最后一句。"""
    editor = find_edittext(root, spec.pkg)
    if editor is None or not editor.get("text"):
        return False
    if editor.get("focused") != "true":
        tap(*center(editor))
    shell("input keycombination KEYCODE_CTRL_LEFT KEYCODE_A && input keyevent KEYCODE_DEL")
    return _empty_editor(dump_tree(spec=spec), spec)


def _read_reply(src: AppSpec, dst: AppSpec, ready: ET.Element, last_injected: str,
                closing: Convergence, remaining: int) -> tuple[str, ET.Element | None] | None:
    """返回回复全文和可复用的对端草稿。可能结束时对端始终不动。"""
    visible = read_answer(ready, src, last_injected)
    if not closing.needs_local_read(visible, remaining):
        return _stage_reply(src, dst, last_injected, ready)
    if closing.complete_on_screen(src.name.lower(), visible):
        print(f"  [end] 从 {src.name} 直接读取完整收尾回复，无需复制")
        return visible, None
    print(f"  [end] 在 {src.name} 本端核对全文，不切换 App")
    staged = _stage_reply(src, src, last_injected, ready)
    if staged is None:
        return None
    text, draft = staged
    if not _discard_reply(src, draft):
        print(f"  [end] 未能确认 {src.name} 本端草稿已清空，中止")
        return None
    return text, None


def _send_public_text(spec: AppSpec, text: str, root: ET.Element | None) -> bool:
    """从本端读取时需要切换 App。若已有对端草稿，能复用就直接发送。"""
    if not text.strip():
        return False
    if root is None:
        launch(spec.pkg)
    editor = find_edittext(root, spec.pkg) if root is not None else None
    if editor is None or editor.get("text", "").strip() != text:
        if not seed_to(spec, text, require_empty=root is None):
            return False
        root = dump_tree(spec=spec)
        editor = find_edittext(root, spec.pkg)
        if editor is None or editor.get("text", "").strip() != text:
            print("  [relay] 重写后的草稿与待发送正文不一致，未发送")
            return False
    return send(spec, root)


def _matches_reply(pasted: str, preview: str) -> bool:
    # App 可能把 Markdown 以纯文本呈现，复制时又带上标记。
    if not pasted or not preview:
        return False
    if "\ufffc" not in preview and preview in pasted:
        return True
    formatting = r"[\s*_`~#>]+"
    # ChatGPT 界面树用 U+FFFC 表示内嵌引用，复制后变成来源名称。
    # 仅在占位符处允许插入内容，引用前后的每个正文片段都要按顺序匹配。
    parts = re.sub(formatting, "", preview).split("\ufffc")
    content = re.sub(formatting, "", pasted)
    offset = 0
    for part in parts:
        if not part:
            continue
        pos = content.find(part, offset)
        if pos < 0:
            return False
        offset = pos + len(part)
    return offset > 0


def set_ime(ime: str) -> None:
    shell(f"ime set {shlex.quote(ime)}")


def type_text(text: str) -> None:
    """用 ADBKeyboard 灌文本。base64 方式，Android 8+ 唯一可用路径。"""
    # 清除收尾标记后的长文也可能要重写。按字符分块，避开 Windows 命令行长度限制。
    for start in range(0, len(text), 4000):
        b64 = base64.b64encode(text[start:start + 4000].encode("utf-8")).decode()
        shell(f"am broadcast -a ADB_INPUT_B64 --es msg {b64}")


def clear_text() -> None:
    shell("am broadcast -a ADB_CLEAR_TEXT")


def send_to(spec: AppSpec, text: str) -> bool:
    """在空编辑框发送首条消息或历史抽取请求，不覆盖已有草稿。"""
    return seed_to(spec, text, require_empty=True) and send(spec)


def run(
    topic: str,
    starter: AppSpec,
    other: AppSpec,
    max_rounds: int = 5,
    use_memory: bool = True,
    use_split: bool = True,
    wait_timeout: float = 180.0,
    auto_converge: bool = True,
    *,
    mode: str = "adb",
    game: str = "",
    share_topic: bool = False,
    stickers: bool | str = False,
) -> bool:
    from pc_browser import BrowserError, BrowserSession, PreflightError
    if mode not in ("browser", "adb"):
        raise ValueError("运行模式无效")
    if type(stickers) is not bool and stickers != "gemini":
        raise ValueError("斗图模式无效")
    if stickers and (mode != "browser" or game):
        raise ValueError("斗图仅用于 PC 网页普通对话")
    if game:
        import game as match
        if game != "guess_model":
            raise ValueError("未知的对抗游戏")
        match.validate(max_rounds)
        topic, use_memory, auto_converge = match.TITLE, False, False
    print("运行模式:", "PC 网页" if mode == "browser" else "手机 ADB")
    print("主题:", " ".join(topic.splitlines()))
    print(f"发起方: {starter.name}  轮数上限: {max_rounds}  记忆: {use_memory}  自动收尾: {auto_converge}\n")

    import runs as _runs

    rec = _runs.start(
        topic,
        "deepseek" if starter is DEEPSEEK else "chatgpt",
        max_rounds,
        use_memory,
        auto_converge,
        mode=mode,
    )
    if game:
        rec["game"] = game
    if stickers:
        rec["stickers"] = stickers
    _runs.add_message(rec, "user", topic, 0)

    status = "failed"
    try:
        session = BrowserSession() if mode == "browser" else nullcontext(PhoneSession(use_split))
        with session as driver:
            if not driver.prepare(starter, other):
                return False
            if mode == "browser":
                driver.on_thread = lambda *args: _runs.save_thread(rec, *args)
            if game:
                ok = match.play(driver, rec, starter, other, max_rounds, wait_timeout)
            else:
                ok = _run_conversation(driver, rec, topic, starter, other, max_rounds, use_memory,
                                       wait_timeout, auto_converge, share_topic)
        if ok:
            status = "done"
        return ok
    except (BrowserError, OSError) as e:
        if isinstance(e, PreflightError):
            rec["preflight_blocked"] = e.blocked
        print(f"  [browser] {e}")
        return False
    finally:
        _runs.finish(rec, status)


def _prepare_phone(starter: AppSpec, other: AppSpec, use_split: bool) -> bool:

    if not wake_and_unlock():
        print("手机未解锁，退出")
        return False

    if use_split:
        if not enter_split_screen(starter, other):
            print("  [split] 分屏失败，改用全屏模式继续")
            exit_all_split()
            _lock_portrait(2.0)
        else:
            print("  [split] 竖屏分屏就绪\n")
    else:
        exit_all_split()

    for spec in (starter, other):
        launch(spec.pkg)
        if not new_chat(spec):
            print("新建对话失败，退出")
            return False
    return True


@dataclass
class PhoneSession:
    use_split: bool

    def prepare(self, starter, other):
        return _prepare_phone(starter, other, self.use_split)

    def submit(self, spec, text, *, first=False, draft=None):
        if not first:
            return _send_public_text(spec, text, draft)
        launch(spec.pkg)
        return send_to(spec, text)

    def receive(self, src, dst, timeout, prompt, closing, remaining):
        ready = _wait_done_tree(src, timeout, 2.0, prompt)
        if ready is None:
            print(f"  [wait] TIMEOUT: {src.name} 超时未完成，中止")
            return None
        staged = _read_reply(src, dst, ready, prompt, closing, remaining)
        if staged:
            return (*staged, read_answer(ready, src, prompt))
        return None


def _forward_reply(driver, rec, recipient, text, files, **kwargs):
    """附件提交只试一次。明确没点发送和点击结果未知必须分开保存。"""
    import runs
    from pc_browser import UploadBlocked

    if files:
        kwargs["attachments"] = files
    # 提交指令发出后，扩展可能在回执返回前断开。只记录提问摘要，
    # 仍在填写或校验附件时中止的任务不进入等回复状态。
    if rec.get("mode") == "browser" and len(rec.get("threads", {})) == 2:
        kwargs["on_submitting"] = lambda: runs.expect_reply(rec, text)
    try:
        if not driver.submit(recipient, text, **kwargs):
            return False
    except UploadBlocked:
        if files:
            runs.sticker_blocked(rec)
        raise
    runs.forwarded(rec, text, sticker=bool(files))
    return True


def resume(record_id: str, limit: int, timeout: float, auto: bool) -> bool:
    """用户手动恢复本地记录。在两个官网原会话一致之前不改记录、不产生新消息。"""
    from pc_browser import BrowserError, BrowserSession
    import runs as _runs

    rec = None
    ok = False
    try:
        source = _runs.get(record_id)
        plan = sticker_service.resume_plan(source)
        if not plan["turns"]:
            raise ValueError("请先核对首轮，确认公开回复后再继续对话")
        if len(plan["turns"]) > limit:
            raise ValueError("总轮数上限低于本地进度")
        pending_peer = plan.get("firstOnly", False)
        if pending_peer:
            plan["finishOnly"] = limit == 1
            print("  [恢复] 重新核对发起方的首轮回复，不重发原题。")
        else:
            print("  [恢复] 正在核对两个官网的原会话，不新建对话。")
        with BrowserSession() as driver:
            extra = driver.restore(plan)
            rec = _runs.reopen(source, extra, driver.threads, limit, auto, suggests_end=driver.recovered_vote,
                               thread_ids=getattr(driver, "thread_ids", None))
            driver.on_thread = lambda *args: _runs.save_thread(rec, *args)
            last = rec["messages"][-1]
            agreed = auto and last["round"] >= 2 and all(m.get("suggests_end") is True for m in rec["messages"][-2:])
            reason = "converged" if agreed else "max_rounds" if last["round"] == limit else ""
            files = sticker_service.prepare_turn(rec, driver, forward=not reason)
            if extra:
                print(f"  [恢复] 已从官网核对并补回第 {last['round']} 轮，不重复发送。")
            if reason:
                rec["end_reason"] = reason
                if agreed:
                    print("  [恢复] 已核对双方的收尾建议，对话已收敛，不再转发。")
                ok = True
                return True
            closing = Convergence(enabled=auto, use_memory=False, share_topic=True, stickers=rec.get("stickers",False))
            previous = Decision(last["text"], auto and bool(last.get("suggests_end")))
            if previous.suggests_end:
                closing.pending = last["speaker"]
            a, b = (CHATGPT, DEEPSEEK) if last["speaker"] == "deepseek" else (DEEPSEEK, CHATGPT)
            start = last["round"] + 1
            prompt = closing.next_prompt(a.name.lower(), rec["topic"], previous, start, limit,
                                         resuming=not pending_peer)
            if pending_peer:
                # 恢复采用新收尾约定，后手的首条提问不能按先手原来的标记核对。
                _runs.expect_reply(rec, prompt, strict=True)
            print(f"  [恢复] 从第 {start}/{limit} 轮继续 · {a.name}，不读写记忆。")
            if not _forward_reply(driver, rec, a, prompt, files):
                return False
            ok = _continue_conversation(driver, rec, a, b, closing, prompt, start, timeout)
            return ok
    except (BrowserError, ValueError, OSError) as exc:
        print(f"  [恢复] {exc}")
        return False
    finally:
        if rec is not None:
            _runs.finish(rec, "done" if ok else "failed")


def _run_conversation(driver, rec, topic, starter, other, max_rounds, use_memory, wait_timeout,
                      auto_converge=True, share_topic=False) -> bool:
    # 两种模式使用相同的主题、记忆检索、收尾规则和轮数上限。
    seed_text = topic
    if use_memory:
        try:
            import memory as _mem

            seed_text = _mem.build_seed(
                "deepseek" if starter is DEEPSEEK else "chatgpt", topic
            )
            if seed_text != topic:
                print(f"  [mem] 注入记忆后种子 {len(seed_text)} 字")
        except ImportError:
            print("  [mem] memory.py 不存在，跳过记忆注入")

    closing = Convergence(enabled=auto_converge, use_memory=use_memory, share_topic=share_topic,
                          stickers=rec.get("stickers",False))
    rules = closing.instructions(starter.name.lower(), first=True, last=max_rounds <= 2)
    if rules:
        seed_text += "\n\n" + rules

    if rec.get("mode") == "browser":
        import runs as _runs
        _runs.expect_reply(rec, seed_text)
    if not driver.submit(starter, seed_text, first=True):
        print("种子发送失败，退出")
        return False

    return _continue_conversation(driver, rec, starter, other, closing, seed_text, 1, wait_timeout)


def _continue_conversation(driver, rec, a, b, closing, last_injected, first_round, wait_timeout):
    import runs as _runs

    topic, max_rounds, use_memory = rec["topic"], rec["max_rounds"], rec["use_memory"]
    summaries: dict[str, str] = {}

    for r in range(first_round, max_rounds + 1):
        print(f"\n===== 第 {r}/{max_rounds} 轮 =====")

        if rec.get("mode") == "browser":
            print(f"  [wait] 等待 {a.name} 本轮回复…")
        else:
            print(f"  [wait] 等 {a.name} 生成完...")
        staged = driver.receive(a, b, wait_timeout, last_injected, closing, max_rounds - r)
        if staged is None:
            print("  [relay] 失败，中止")
            return False

        pasted, editor_tree, visible = staged
        speaker = a.name.lower()
        proposed_by = closing.pending
        decision = closing.assess(speaker, pasted, visible)
        if not decision.text.strip() or ((use_memory or first_round > 1) and contains_notes(decision.text)):
            print("  [relay] 记忆和正文未能安全分离，未发送")
            if editor_tree is not None:
                _discard_reply(b, editor_tree)
            return False
        # 否决时即使刚好到达轮数上限，也不能把被否决的方案存成结论。
        if proposed_by and not decision.converged:
            summaries[proposed_by] = ""
        summaries[speaker] = decision.summary
        reason = "converged" if decision.converged else "max_rounds" if r == max_rounds else ""
        # 一旦核对到完整正文，先落盘再转发。对端发送失败时也能从这一轮恢复。
        _runs.bind_driver(rec, driver)
        _runs.add_message(rec, speaker, decision.text, r, sticker_scene=decision.scene,
                          layout=getattr(driver, "layout", None) if pasted.startswith(decision.text) else None,
                          frames=getattr(driver, "frames", None) if pasted.startswith(decision.text) else None,
                          suggests_end=decision.suggests_end, end_reason=reason)
        files = sticker_service.prepare_turn(rec, driver, forward=not reason)
        if reason:
            # 收尾和末轮只在发言端读取，没有对端草稿，也不再切 App。
            if decision.converged:
                print(f"  [end] 双方均建议结束，对话已收敛。第 {r} 轮结束，不再转发。")
            else:
                print(f"  [end] 已达到 {max_rounds} 轮上限，不再转发。")
            break

        if decision.suggests_end:
            print(f"  [end] {a.name} 建议收尾，等待 {b.name} 独立判断")
        last_injected = closing.next_prompt(b.name.lower(), topic, decision, r + 1, max_rounds,
                                           resuming=first_round > 1 and r == first_round)
        if not _forward_reply(driver, rec, b, last_injected, files, draft=editor_tree):
            return False
        a, b = b, a  # 交换角色

    # 只使用最终发言的总结，避免追加抽取请求。
    if use_memory:
        try:
            import memory as _mem

            rec["memory_updates"] = {key: _mem.update_from_summary(key, summary)
                                     for key, summary in summaries.items()}
            if any(rec["memory_updates"].values()):
                _mem.refresh_shared()
        except ImportError:
            print("  [mem] memory.py 不存在，跳过记忆更新")
    return True


def main() -> None:
    import config as _config

    cfg = _config.load()
    if len(sys.argv) == 6 and sys.argv[1] == "--resume" and sys.argv[3] == "browser":
        if not resume(sys.argv[2], int(sys.argv[4]), cfg["wait_timeout"], sys.argv[5] == "converge"):
            sys.exit(1)
        return

    if len(sys.argv) < 2 and not cfg.get("topic"):
        print(__doc__)
        print("用法: python duel.py <主题> [轮数] [deepseek|chatgpt] [adb|browser] [no-memory] [no-split] [no-converge]")
        print("可选 share-topic、stickers（本地）或 smart-stickers（Gemini 网页），游戏用 guess-model。")
        return

    # 命令行参数优先，没传的项退回 config.json。
    topic = (sys.argv[1] if len(sys.argv) > 1 else "") or cfg.get("topic") or ""
    if not topic:
        print("没有主题。传一个，或在 config.json 里填 topic。")
        return

    rounds, who = cfg["max_rounds"], cfg["starter"]
    use_mem, use_split = cfg["use_memory"], cfg["use_split"]
    auto_converge = cfg["auto_converge"]
    mode = cfg["mode"]
    game = ""
    share_topic = False
    stickers = False
    for arg in sys.argv[2:]:
        if arg == "guess-model":
            game = "guess_model"
        elif arg == "share-topic":
            share_topic = True
        elif arg == "stickers":
            stickers = True
        elif arg == "smart-stickers":
            stickers = "gemini"
        elif arg in ("adb", "browser"):
            mode = arg
        elif arg in ("memory", "no-memory"):
            use_mem = arg == "memory"
        elif arg in ("split", "no-split"):
            use_split = arg == "split"
        elif arg in ("converge", "no-converge"):
            auto_converge = arg == "converge"
        elif arg.lower() in ("chatgpt", "deepseek"):
            who = arg.lower()
        elif arg.isdecimal():
            rounds = int(arg)
        else:
            sys.exit(f"无法识别参数 {arg!r}")
    starter = DEEPSEEK if who == "deepseek" else CHATGPT
    other = CHATGPT if who == "deepseek" else DEEPSEEK
    if rounds < 1 or who not in ("deepseek", "chatgpt"):
        sys.exit("轮数必须为正整数，发起方必须为 deepseek 或 chatgpt")
    if not run(topic, starter, other, rounds, use_mem, use_split, cfg["wait_timeout"], auto_converge,
               mode=mode, game=game, share_topic=share_topic, stickers=stickers):
        sys.exit(1)


if __name__ == "__main__":
    # memory.py 也会 import duel，两个入口应共享同一份分屏状态。
    sys.modules["duel"] = sys.modules[__name__]
    main()
