"""大肥鱼与大肥龙 —— 让 DeepSeek 和 ChatGPT 互相对话。

adb 驱动，不往手机装自动化 APK。依赖 adb + ADBKeyboard（灌中文文本用）。

核心流程（每轮）：
    1. 等 A 生成完      -> 轮询树，检测"复制"按钮出现
    2. 复制 A 的回答    -> 点它自己的「复制」按钮进剪贴板
    3. 灌进 B 的输入框  -> 点输入框 + keyevent 279 系统粘贴
    4. 点 B 的发送按钮  -> 按 content-desc 定位
    5. 轮数 +1，到上限停

所有定位都走 content-desc / text / class，**不写死坐标**，
因为竖屏/横屏/分屏下 bounds 全变，但 desc 和 text 不变。
唯一的例外是滑动起止点（见 SWIPE_FROM 注释）。
"""
from __future__ import annotations

import base64
import os
import re
import shutil
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field

def _find_adb() -> str:
    """定位 adb。

    优先级：环境变量 ADB > PATH 里的 adb > 几个常见安装位置。
    兜底是为了开箱能用 —— Windows 上 platform-tools 装在 D 盘很常见，
    但没加进 PATH。
    """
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


ADB = _find_adb()
ADB_IME = "com.android.adbkeyboard/.AdbIME"
SOGOU_IME = "com.sohu.inputmethod.sogou.vivo/.SogouIME"
# MSYS_NO_PATHCONV=1 必须设，否则 Git Bash 会把 /sdcard/xxx 转成
# D:/WorkBuddy/.../sdcard/xxx。
ADB_ENV = {**os.environ, "MSYS_NO_PATHCONV": "1"}

# --------------------------------------------------------------------------
# adb 封装
# --------------------------------------------------------------------------


def adb(*args: str, timeout: int = 60) -> str:
    """跑一条 adb 命令，返回 stdout。"""
    r = subprocess.run(
        [ADB, *args],
        capture_output=True,
        text=True,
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

    从树里该包**可见**节点的 bounds 取并集。分屏/横屏/自由窗口下，
    App 只占屏幕一部分，这个矩形就是它真正的活动范围。
    """
    xs: list[int] = []
    ys: list[int] = []
    for n in iter_pkg(root, spec.pkg):
        x1, y1, x2, y2 = bounds_of(n)
        if (x1, y1, x2, y2) == (0, 0, 0, 0):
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


def set_landscape(on: bool = True) -> None:
    """锁定横屏（关掉自动旋转）或恢复竖屏。

    accelerometer_rotation=0 关自动旋转，user_rotation 指定方向
    （0=竖 1=横 2=倒竖 3=倒横）。
    """
    shell("settings put system accelerometer_rotation 0")
    shell(f"settings put system user_rotation {1 if on else 0}")
    time.sleep(2.0)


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


def ensure_landscape(max_tries: int = 3) -> bool:
    """锁定横屏并**验证**真的转过去了。

    实测 2026-12-10：设完 settings 后旋转可能没生效（设备锁屏时设置会被
    回退，accelerometer_rotation 悄悄变回 1）。不验证就会出现"在竖屏下分屏"
    这种隐蔽错误，所以这里轮询确认，必要时重设。
    """
    for i in range(max_tries):
        shell("settings put system accelerometer_rotation 0")
        shell("settings put system user_rotation 1")
        time.sleep(2.5)
        if _is_landscape():
            return True
        # 打印现场，方便定位为什么转不过去
        acc = shell("settings get system accelerometer_rotation").strip()
        rot = shell("settings get system user_rotation").strip()
        focus = shell("dumpsys window | grep -m1 mCurrentFocus").strip()
        print(
            f"  [split] 第 {i + 1} 次设横屏未生效："
            f"accel={acc} rot={rot} 锁屏={_is_locked()} focus={focus[:70]}"
        )
    return False


def enter_split_screen(a: AppSpec, b: AppSpec) -> bool:
    """竖屏 + 上下分屏：a 在上，b 在下。

    用 WMShell 的 splitscreen 命令：
        dumpsys activity service SystemUIService WMShell splitscreen moveToSideStage <taskId> <位置>
    位置 0 = 上/左，1 = 下/右。本项目固定用竖屏，所以是上下分屏。

    ⚠️ **只对第一个 App 调用一次**（实测 2026-12-10）：
      - 调一次之后，另一个最近任务会**自动**填进另一侧，两个任务都变成
        multi-window，屏幕也不会锁。
      - 对第二个 App 再调一次 `moveToSideStage` 会**把屏幕锁上**，
        之后树里只剩 systemui、截图是黑帧，表现为"所有按钮都找不到"
        这种毫无线索的失败。逐步诊断确认就是这一步触发的。

    前置条件（缺一不可，都是实测踩出来的）：
      1. **先清掉残留分屏** —— 僵尸任务会让 moveToSideStage 锁屏。
      2. 两个 App 都在最近任务里，且取到的是 displayId=0 的活任务。
    """
    global SPLIT_MODE

    if not shell("cmd activity supports-split-screen-multi-window").strip().startswith("true"):
        print("  [split] 设备不支持分屏，退回全屏模式")
        return False

    exit_all_split()

    # 只用竖屏分屏（2026-12-10 用户决定）。
    # 横屏在这台机器上反复出问题：设了 settings 也不生效（锁屏强制竖屏、
    # 分屏后又被系统改回去），而所有坐标都是相对窗口算的，竖屏上下分屏
    # 同样能用。ensure_landscape() 保留，需要时可在别处调用。
    shell("settings put system accelerometer_rotation 0")
    shell("settings put system user_rotation 0")
    time.sleep(1.5)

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
    if not _in_split(b.pkg):
        print(f"  [split] WARN: {b.name} 没进分屏。不再补调 moveToSideStage（会锁屏）")
        return False
    print(f"  [split] {b.name} -> 下半屏（自动填入）")

    SPLIT_MODE = True
    return True


def _in_split(pkg: str) -> bool:
    """该包是否有任务处于 multi-window 模式。"""
    out = shell("dumpsys activity recents")
    for line in out.splitlines():
        if "Task{" in line and f":{pkg} " in line and "multi-window" in line:
            return True
    return False


def exit_split_screen() -> None:
    """退出分屏并恢复竖屏。"""
    global SPLIT_MODE
    for pkg in (DEEPSEEK.pkg, CHATGPT.pkg):
        tid = task_id_of(pkg)
        if tid is not None:
            shell(
                "dumpsys activity service SystemUIService WMShell "
                f"splitscreen exitSplitScreen {tid}"
            )
            time.sleep(1.5)
            break
    SPLIT_MODE = False
    set_landscape(False)


def dump_tree(timeout: int = 120, retries: int = 2, spec: AppSpec | None = None) -> ET.Element:
    """拉当前屏幕的无障碍树。

    用 exec-out cat 而不是 pull：adb pull 不支持写 stdout。

    实测 2026-12-09（1.1 万字长回答）：
      - 树非常巨大（整篇文本都在树里，bounds 全是 [0,0][0,0]），
        uiautomator dump 单次就要几十秒，60s 会超时
      - 超时/被打断后 /sdcard/_duel.xml 会被写成空文件，
        直接解析会 ParseError，所以要重试

    失败时返回空树（只有一个虚拟根），让调用方判成"什么都没找到"，
    而不是抛异常把整个流程打断。

    spec 传入时（分屏模式）会先确认树里有这个包的节点；没有就说明
    当前焦点在另一个 App 上，切过去重抓。**分屏下不传 spec 会拿到
    错误的树**，调用方拿不到任何节点却不知道原因。
    """
    global _last_rotation

    def _grab() -> ET.Element:
        global _last_rotation
        shell("uiautomator dump /sdcard/_duel.xml", timeout=timeout)
        r = subprocess.run(
            [ADB, "exec-out", "cat", "/sdcard/_duel.xml"],
            capture_output=True,
            timeout=timeout,
            env=ADB_ENV,
        )
        data = r.stdout.decode("utf-8", "replace")
        if not data.strip():
            raise ValueError("空树")
        root = ET.fromstring(data)
        try:
            _last_rotation = int(root.get("rotation") or 0)
        except ValueError:
            _last_rotation = 0
        return root

    last_err: Exception | None = None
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
            last_err = e
        print(f"  [dump] WARN: 第 {attempt + 1} 次抓树失败（{type(last_err).__name__}），重试")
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
    #   "button" -> 检测 done_desc 按钮出现（DeepSeek）
    #   "stable" -> 检测回答文本长度连续 stable_polls 次不变（ChatGPT）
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


def read_answer(
    root: ET.Element,
    spec: AppSpec,
    exclude_exact: str = "",
) -> str:
    """从树里读出最后一条 AI 回答。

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
        if not s:
            return False
        for mark in re.findall(r"【[^】]{1,12}】", exclude_exact):
            if mark in s:
                return True
        return False

    cands: list[tuple[int, int, int, str]] = []  # (y1, x1, x2, text)
    # 用来算"最后一条用户消息"的 y —— 包含被 exclude_exact 剔掉的节点。
    # 因为被剔掉的那条**本身就是一条用户消息**（脚本自己灌进来的），
    # 它的 y 正是"这条之前的都是旧回答"的分界线。
    # 早期版本只用过滤后的 cands 算分界，导致旧回答粘进结果（踩过）。
    user_ys: list[int] = []

    # app 随机弹的评价条（结构特征识别），它们的文本不是回答正文
    ui_rows = _ui_prompt_rows(root, spec)

    for n in iter_pkg(root, spec.pkg):
        t = node_text(n)
        if not t or len(t) < spec.min_answer_len:
            continue
        if ex_text and ex_text.search(t):
            continue
        # desc 排除只对 clickable 节点生效：ChatGPT 正文在 desc 里，
        # 按 desc 一刀切会把回答本身排掉。
        if ex_desc and n.get("clickable") == "true":
            d = n.get("content-desc") or ""
            if ex_desc.match(d):
                continue
        x1, y1, x2, _y2 = bounds_of(n)
        if ui_rows and (y1 in ui_rows or _y2 in ui_rows):
            continue
        cands.append((y1, x1, x2, t))

    if not cands:
        return ""

    # 用户消息：x1 偏右。折行长消息会误判，靠 _is_injected 兜住。
    # 阈值必须相对**当前 App 窗口**算，不能用整屏宽度 ——
    # 分屏/横屏下窗口只占屏幕一部分（实测竖屏分屏下半屏 y 从 438 起），
    # 拿整屏宽度算会把 AI 回答的 x1 也判成"偏右"，整条回答被当用户消息丢掉。
    wx1, _, wx2, _ = window_rect(root, spec)
    thresh = wx1 + (wx2 - wx1) * 0.35

    for y1, x1, _x2, t in cands:
        if _is_injected(t) or x1 > thresh:
            user_ys.append(y1)

    last_user_y = max(user_ys) if user_ys else -1

    answer_parts = [
        (y1, t)
        for (y1, x1, _x2, t) in cands
        if x1 <= thresh and y1 > last_user_y and not _is_injected(t)
    ]
    answer_parts.sort(key=lambda p: p[0])
    return "".join(t for (_y, t) in answer_parts).strip()


def is_done(root: ET.Element, spec: AppSpec, exclude_exact: str = "") -> bool:
    """回答是否生成完成。

    必须用 find_last_copy_button 而不是"存在复制按钮"：
    旧回答的操作行可能还在屏幕上，用后者会立刻误判成已完成。

    exclude_exact 必须传：它决定"哪条是最后一条回答"，
    不传的话脚本自己灌的提示词会被当成回答，判停判到旧回答上。
    """
    if not spec.done_desc:
        return False
    return find_last_copy_button(root, spec, exclude_exact) is not None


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
    ex_desc = re.compile(spec.exclude_desc_re) if spec.exclude_desc_re else None

    # --- 1. 收集操作行 ---
    rows: dict[int, list[str]] = {}
    for n in iter_pkg(root, spec.pkg):
        d = (n.get("content-desc") or "").strip()
        if not d or len(d) > 12:
            continue
        _, y1, _, _y2 = bounds_of(n)
        rows.setdefault(y1, []).append(d)
    action_rows = {
        y for y, ds in rows.items() if len(ds) >= 3 and spec.done_desc in ds
    }
    if not action_rows:
        return None

    # --- 2. 定位最后一条回答正文的 y 范围 ---
    # 复用 read_answer 的正文判定，保证"读"和"点"指向同一条回答。
    answer = read_answer(root, spec, exclude_exact=exclude_exact)
    if not answer:
        # 没有正文（空会话 / 刚发出去还没生成）-> 没有按钮可点
        return None

    ans_ys: list[int] = []
    marks = re.findall(r"【[^】]{1,12}】", exclude_exact) if exclude_exact else []
    ui_rows = _ui_prompt_rows(root, spec)
    # 操作行本身的 y（按钮文本不是回答正文，算进去会把自己排除掉）
    action_node_ys = {
        bounds_of(n)[1]
        for n in iter_pkg(root, spec.pkg)
        if (n.get("content-desc") or "").strip() in (spec.done_desc, "回复优秀", "回复不佳",
                                                     "朗读", "分享", "更多操作",
                                                     "喜欢", "不喜欢", "重新生成", "本轮用量")
    }
    for n in iter_pkg(root, spec.pkg):
        t = node_text(n)
        s = t.strip()
        if not s:
            continue
        # 脚本自己灌的提示词不算这条回答的一部分（只认方括号标记，
        # 不认子串 —— 真回答可能是提示词里旧记忆的子串）
        if marks and any(m in s for m in marks):
            continue
        x1, y1, x2, y2 = bounds_of(n)
        # 关键 1：ChatGPT 把整篇回答塞在十几个 bounds=[0,0][0,0] 的不可见
        # 节点里（实测 13 个）。拿它们算 y 范围会得到乱七八糟的 answer_bottom。
        if (x1, y1, x2, y2) == (0, 0, 0, 0):
            continue
        # 关键 2（实测 2026-12-09 定位到的真凶）：操作行按钮自己的文本
        # （「复制」len=2，bounds [28,1739][154,1865]）会因为 `s in answer`
        # 被算成回答片段，answer_bottom 被抬到 1865 > 操作行 y=1739，
        # 于是 candidates 为空 -> 误判"按钮不在屏幕内" -> 无限滚动。
        if len(s) < spec.min_answer_len or y1 in action_node_ys:
            continue
        # app 随机弹的评价条不算正文（结构特征识别，不靠文本黑名单）
        if ui_rows and (y1 in ui_rows or y2 in ui_rows):
            continue
        # 只认构成这条回答的节点：文本是回答的片段
        if s in answer:
            ans_ys.append(y2)

    if not ans_ys:
        return None
    answer_bottom = max(ans_ys)

    # --- 3. 按钮必须在最后一条正文之后 ---
    candidates = sorted(y for y in action_rows if y >= answer_bottom)
    if not candidates:
        # 最新回答的按钮不在屏幕上（被挤出去了）-> 让调用方去滚
        print(f"  [btn] 最后一条正文底部 y={answer_bottom}，其操作行不在屏幕内")
        return None

    btn_y = candidates[0]  # 紧跟正文的那一行
    btn = find_by_desc(root, spec.pkg, spec.done_desc)
    if btn is None:
        return None
    _, by1, _, _by2 = bounds_of(btn)
    if by1 != btn_y:
        # find_by_desc 返回的是树上第一个匹配，可能不是这一行
        for n in iter_pkg(root, spec.pkg):
            if (n.get("content-desc") or "") == spec.done_desc:
                _, y1, _, _ = bounds_of(n)
                if y1 == btn_y:
                    return n
        return None

    return btn


BOTTOM_BTN_DESCS = ("滚动到底部", "转至底部")


def _find_bottom_btn(root: ET.Element, spec: AppSpec) -> ET.Element | None:
    """找 app 自带的"回到底部"箭头按钮。"""
    for desc in BOTTOM_BTN_DESCS:
        btn = find_by_desc(root, spec.pkg, desc)
        if btn is not None:
            return btn
    return None


# 滑动的安全区（实测 2026-12-09 血泪）：
#   滑动起点离输入框太近会聚焦输入框、弹出软键盘，并往框里乱打字
#   （实测打出「6.2 即时」），严重时把 app 挤回首页。
#
# 2026-12-10 改成**窗口相对**：起点和终点都按当前 App 窗口的比例算，
# 起点再按输入框的实际顶边收紧。这样竖屏全屏、横屏、分屏都用同一套代码，
# 换分辨率也不用改。
SWIPE_MS = 150
# 起点上限：窗口高度的 62% 处。输入框更靠上时以输入框为准（见 _swipe_down）。
SWIPE_FROM_FY = 0.62
# 终点：窗口高度的 12% 处。
SWIPE_TO_FY = 0.12
# 起点离输入框顶边至少留这么多个像素（按窗口高度的比例算）。
# 0.05 实测太近，滑动仍会误触输入框；0.12 留出安全余量。
SWIPE_INPUT_MARGIN_FY = 0.12


def _swipe_down(spec: AppSpec, root: ET.Element) -> None:
    """往上滑（内容下移 = 往会话末尾看）。只走当前窗口的安全区。"""
    rect = window_rect(root, spec)
    x1, y1, x2, y2 = rect
    h = y2 - y1

    cx = (x1 + x2) // 2
    y_from = y1 + int(h * SWIPE_FROM_FY)
    y_to = y1 + int(h * SWIPE_TO_FY)

    # 输入框比默认起点更靠上时，把起点压到输入框上方 —— 否则会误触
    box = _find_input(root, spec)
    if box is not None:
        _, by1, _, _ = bounds_of(box)
        y_from = min(y_from, by1 - int(h * SWIPE_INPUT_MARGIN_FY))

    # 窗口太矮时保证滑动至少有 25% 高度，否则等于没滑
    y_from = max(y_from, y_to + int(h * 0.25))

    shell(f"input swipe {cx} {y_from} {cx} {y_to} {SWIPE_MS}")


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


def ensure_copy_visible(
    spec: AppSpec,
    exclude_exact: str = "",
    max_rounds: int = 12,
    swipes_per_round: int = 3,
    settle: float = 0.6,
) -> bool:
    """确保**最后一条回答**的「复制」按钮可见，返回是否找到。

    全程**只有滑动，零 tap** —— 2026-12-09 实测：点箭头后它会淡出，
    固定坐标再点下去落点正好是操作行（复制/分享/点赞都在那一行），
    实测误触了「分享」。滑动是拖动，不会触发任何按钮，所以彻底放弃箭头。

    三条判据，全部来自无障碍树，不截屏：

    1. **按钮可见 = 成功**（主判据）
       `find_last_copy_button` 已经保证了"操作行在最后一条正文之后"，
       也就是屏幕上最后一个操作行。它出现就说明滚到位了，直接停。

    2. **箭头在 = 一定没到底**（辅助，可单向使用）
       早期把"箭头消失"当到底是错的（它会自己淡出，屏幕可能还在中间）。
       但反过来是可靠的：app 只在没到底时才显示它。

    3. **可见节点指纹连续两轮不变 = 滚不动了 = 到底**（兜底）
       滑完屏幕内容完全没动，说明已经撞到底。此时按钮还是找不到，
       属于定位失败，停下来报给上层，不要死滚。

    滑动坐标全部相对当前 App 窗口算（见 _swipe_down），每轮开头收一次软键盘。
    """
    def _visible(root: ET.Element) -> bool:
        return find_last_copy_button(root, spec, exclude_exact) is not None

    root = dump_tree(spec=spec)
    if _visible(root):
        print("  [scroll] 最新回答的按钮已可见，无需滚动")
        return True

    last_fp: tuple | None = None

    for r in range(1, max_rounds + 1):
        # 收键盘必须确认成功。键盘没收起来就滑，起点会落在输入框或键盘上，
        # 滑动触发点击 -> 往输入框乱打字（实测「6.2 即时」）甚至把 App 挤回首页。
        # 宁可停下报失败，也不能带着键盘硬滑。
        if not _dismiss_keyboard():
            print("  [scroll] 软键盘收不起来，中止滚动（继续滑会误触输入框）")
            return False

        # 收键盘会改变布局（输入框上移、可视区变大），必须重抓树再算
        # 滑动坐标。早期版本用收键盘之前的旧树算，起点落在输入框/软键盘上，
        # 滑动触发点击往框里乱打字（实测打出「6.2 即时」并把 app 挤回首页）。
        root = dump_tree(spec=spec)
        for _ in range(swipes_per_round):
            _swipe_down(spec, root)
            time.sleep(settle)

        root = dump_tree(spec=spec)

        # 判据 1：按钮出现 -> 成功
        if _visible(root):
            print(f"  [scroll] 第 {r} 轮（{swipes_per_round} 次滑动）后按钮出现")
            return True

        # 判据 3：可见内容没变 -> 滚不动了
        fp = _visible_fingerprint(root, spec)
        if fp == last_fp:
            print(f"  [scroll] 第 {r} 轮后可见内容无变化，判定已到底，停止（按钮定位失败）")
            return False
        last_fp = fp

        # 判据 2：箭头在 -> 明确没到底，继续
        arrow = _find_bottom_btn(root, spec)
        print(
            f"  [scroll] 第 {r} 轮后仍无按钮，"
            f"箭头{'在（确认没到底）' if arrow is not None else '不在'}，继续"
        )

    print(f"  [scroll] {max_rounds} 轮后仍看不到最新回答的按钮")
    return False


def wait_done(
    spec: AppSpec,
    timeout: float = 180.0,
    poll: float = 2.0,
    exclude_exact: str = "",
) -> bool:
    """轮询等生成结束。返回是否成功等到。

    双判据：
      1. button: done_desc 按钮出现 —— 最准
      2. stable: 回答文本连续 stable_polls 次不变 —— 兜底

    按钮不可见时才滚（ensure_copy_visible），按钮一出现就不再滑。
    旧实现每轮无条件滚到底，而且 wait_done 和 copy_answer 各滚一遍。

    exclude_exact 必须传：is_done / ensure_copy_visible / read_answer 三处
    都要用它判断"哪条是最后一条回答"，漏传任何一处都会出现
    "读到的是 A、点的是 B 的按钮"（2026-12-09 实测踩过）。
    """
    t0 = time.time()
    last_len = -1
    stable = 0
    scrolled = False

    while time.time() - t0 < timeout:
        root = dump_tree(spec=spec)

        # 按钮已经在屏幕里 -> 直接判停，不滑
        if spec.done_mode == "button" and is_done(root, spec, exclude_exact):
            return True

        # 按钮不在屏幕里 -> 滑，一出现就停（ensure_copy_visible 内部会再判一次）
        if spec.done_mode == "button" and not scrolled:
            scrolled = True
            if ensure_copy_visible(spec, exclude_exact):
                return True
            root = dump_tree(spec=spec)

        cur = len(read_answer(root, spec, exclude_exact=exclude_exact))
        if cur > 0 and cur == last_len:
            stable += 1
            if stable >= spec.stable_polls:
                print(f"  [wait] 文本稳定 {spec.stable_polls} 次（{cur} 字），判定完成")
                return True
        else:
            stable = 0
        last_len = cur

        time.sleep(poll)

    return False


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


def new_chat(spec: AppSpec) -> bool:
    """新建一个空对话。

    实测（2026-12-09）：
      - DeepSeek: 顶部「开启新对话」一步到位
      - ChatGPT:  先点「导航菜单」开侧边栏，再点底部「新建」
    """
    print(f"  [new] {spec.name} 新建对话")
    for key, mode in spec.new_chat_steps:
        root = dump_tree(spec=spec)
        node = find_node(root, spec.pkg, key, mode)
        if node is None:
            print(f"  [new] FAIL: 找不到 {key!r} ({mode})")
            return False
        x, y = center(node)
        tap(x, y)
        time.sleep(2.0)
    print(f"  [new] OK")
    return True


def copy_answer(spec: AppSpec, exclude_exact: str = "") -> bool:
    """点「复制」按钮，把完整回答放进剪贴板。

    剪贴板存的是全文，不依赖屏幕渲染范围，所以不需要滚动拼接，
    也不会被树文本截断影响。

    但**按钮本身**得在屏幕里才点得到，所以先确保可见。
    按钮已经在屏幕里就一次都不滑（ensure_copy_visible 内部先查再滑）。

    exclude_exact 必须传：它决定"哪条是最后一条回答"，
    不传的话脚本自己灌的提示词会被当成回答，点到错误的按钮（踩过）。
    """
    if not ensure_copy_visible(spec, exclude_exact):
        print(f"  [copy] FAIL: 找不到 {spec.name} 最新回答的「{spec.done_desc}」")
        return False

    root = dump_tree(spec=spec)
    btn = find_last_copy_button(root, spec, exclude_exact)
    if btn is None:
        print("  [copy] FAIL: 按钮在确认后消失了")
        return False

    x, y = center(btn)
    tap(x, y)
    time.sleep(1.0)
    print(f"  [copy] OK: {spec.name} 回答已进剪贴板")
    return True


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


def paste_to(spec: AppSpec) -> bool:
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

    x, y = center(box)
    tap(x, y)
    time.sleep(1.2)

    shell(f"input keyevent {KEYCODE_PASTE}")
    time.sleep(1.8)
    print(f"  [paste] OK: 已粘贴到 {spec.name}")
    return True


def seed_to(spec: AppSpec, text: str) -> bool:
    """把种子文本（主题）灌进输入框（不发送）。

    adb 在 Android 16 上读写剪贴板都不通（cmd clipboard 被 vivo 阉掉），
    所以第一轮的主题不能走"复制->粘贴"，必须用 ADBKeyboard base64 广播。
    实测 2026-12-09：DeepSeek 和 ChatGPT 都能正常灌入中文。
    """
    print(f"  [seed] -> {spec.name}: {text[:30]}")
    set_ime(ADB_IME)
    time.sleep(0.8)
    try:
        # 不滚动：种子总是发在新会话里，界面本来就是空的
        root = dump_tree(spec=spec)
        box = _find_input(root, spec)
        if box is None:
            print(f"  [seed] FAIL: 找不到 {spec.name} 的输入框")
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
        set_ime(SOGOU_IME)
        time.sleep(0.5)


def send(spec: AppSpec) -> bool:
    """点发送按钮。

    不滚动：send 总是紧跟在 seed_to / paste_to 之后，
    那时输入框和发送按钮都在屏幕底部。
    """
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


def verify_in_chat(spec: AppSpec) -> bool:
    """确认当前界面确实在对话中，而不是被挤回了首页。

    2026-12-09 踩过两次：
      1. 第 1 轮 send 报 OK，但之后在空界面上滑动触发系统手势，
         app 被挤回首页。表现为第 2 轮找不到「复制」按钮。
      2. 用"有 >40 字文本"当判据，ChatGPT 把回答拆成 15~30 字短句，
         全部漏掉，正常界面被误判成"没内容"，对话白跑。

    所以判据改用结构特征：有输入框（占位符 desc）或有复制按钮。
    """
    root = dump_tree(spec=spec)
    if find_by_desc(root, spec.pkg, spec.input_hint) is not None:
        return True
    if find_edittext(root, spec.pkg) is not None:
        return True
    if find_by_desc(root, spec.pkg, spec.done_desc) is not None:
        return True
    print(f"  [verify] WARN: {spec.name} 不像在对话界面（可能被挤回首页）")
    return False


def relay(src: AppSpec, dst: AppSpec, exclude_exact: str = "") -> bool:
    """把 src 的回答搬到 dst：复制 -> 切 app -> 粘贴 -> 发送。

    exclude_exact 用来告诉 copy_answer 哪条文本是脚本自己灌的，
    别把它当成最新回答（否则会点到它下面那条旧回答的按钮）。
    """
    if not verify_in_chat(src):
        print(f"  [relay] {src.name} 不在对话界面，中止")
        return False
    if not copy_answer(src, exclude_exact):
        return False
    launch(dst.pkg)
    if not paste_to(dst):
        return False
    return send(dst)


def set_ime(ime: str) -> None:
    shell(f"ime set {ime}")


def type_text(text: str) -> None:
    """用 ADBKeyboard 灌文本。base64 方式，Android 8+ 唯一可用路径。"""
    b64 = base64.b64encode(text.encode("utf-8")).decode()
    shell(f"am broadcast -a ADB_INPUT_B64 --es msg {b64}")


def clear_text() -> None:
    shell("am broadcast -a ADB_CLEAR_TEXT")


def send_to(spec: AppSpec, text: str) -> bool:
    """把 text 灌进 spec 的输入框并发送。

    流程：切 IME -> 点输入框 -> 灌文本 -> 找发送按钮 -> 点它 -> 恢复 IME
    """
    print(f"  [send] -> {spec.name}")

    # 1. 切到 ADBKeyboard
    set_ime(ADB_IME)
    time.sleep(0.8)

    try:
        # 2. 找到输入框并点它（获得焦点）
        #    必须用 _find_input（EditText -> desc -> text 前缀三级回退），
        #    不能只用 find_edittext：DeepSeek 未聚焦时输入框是个占位符
        #    TextView（text=「发消息或按住说话」），既不是 EditText 也没有 desc。
        #    2026-12-09 实测 send_to 因此直接失败。
        root = dump_tree(spec=spec)
        box = _find_input(root, spec)
        if box is None:
            print(f"  [send] FAIL: 找不到 {spec.name} 的输入框")
            return False
        x, y = center(box)
        tap(x, y)
        time.sleep(1.2)

        # 3. 清空残留再灌文本
        clear_text()
        time.sleep(0.5)
        type_text(text)
        time.sleep(1.5)

        # 4. 找发送按钮（有字才出现）
        root = dump_tree(spec=spec)
        btn = find_by_desc_re(root, spec.pkg, spec.send_desc_re)
        if btn is None:
            print(f"  [send] FAIL: 找不到 {spec.name} 的发送按钮（文本没灌进去？）")
            return False
        bx, by = center(btn)
        tap(bx, by)
        time.sleep(1.5)
        print(f"  [send] OK: 已发送 {len(text)} 字")
        return True
    finally:
        # 5. 无论如何恢复输入法
        set_ime("com.sohu.inputmethod.sogou.vivo/.SogouIME")


# --------------------------------------------------------------------------
# 主循环
# --------------------------------------------------------------------------


def run(
    topic: str,
    starter: AppSpec,
    other: AppSpec,
    max_rounds: int = 5,
    use_memory: bool = True,
    use_split: bool = True,
) -> None:
    print(f"主题: {topic}")
    print(f"发起方: {starter.name}  轮数上限: {max_rounds}  记忆: {use_memory}\n")

    # 录制给前端看。失败不影响对话 —— runs 内部吞掉所有异常。
    import runs as _runs

    rec = _runs.start(
        topic,
        "deepseek" if starter is DEEPSEEK else "chatgpt",
        max_rounds,
        use_memory,
    )
    _runs.add_message(rec, "user", topic, 0)

    # 0. 唤醒解锁 + 竖屏分屏（失败就退回全屏模式，不影响主流程）
    if not wake_and_unlock():
        print("手机未解锁，退出")
        _runs.finish(rec, "failed")
        return

    if use_split:
        if not enter_split_screen(starter, other):
            print("  [split] 分屏失败，改用全屏模式继续")
            set_landscape(False)
        else:
            print("  [split] 竖屏分屏就绪\n")

    # 1. 两个 app 都开新对话
    for spec in (starter, other):
        launch(spec.pkg)
        if not new_chat(spec):
            print("新建对话失败，退出")
            _runs.finish(rec, "failed")
            return

    # 2. 种子：把主题（+记忆）发给发起方
    #    主题不是剪贴板来的，走 base64 广播；后续轮次才走复制/粘贴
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

    launch(starter.pkg)
    if not seed_to(starter, seed_text):
        print("种子灌入失败，退出")
        _runs.finish(rec, "failed")
        return
    if not send(starter):
        print("种子发送失败，退出")
        _runs.finish(rec, "failed")
        return

    a, b = starter, other
    # 第 1 轮 a 收到的是 seed_text，它带【标记】，_is_injected 认得，
    # 所以定位最准，必须传。
    # 第 2 轮起 a 收到的是上一轮 b 的回答（走剪贴板粘贴），文本里没有
    # 脚本自己的标记，_is_injected 认不出，只能退回几何判据（用户消息
    # x1 偏右）。实测够用，但这是已知的不精确点 —— 见 read_answer 注释。
    last_injected = seed_text

    for r in range(1, max_rounds + 1):
        print(f"\n===== 第 {r}/{max_rounds} 轮 =====")

        print(f"  [wait] 等 {a.name} 生成完...")
        if not wait_done(a, exclude_exact=last_injected):
            print(f"  [wait] TIMEOUT: {a.name} 超时未完成，中止")
            _runs.finish(rec, "failed")
            return

        # 录一条发言。必须在 relay 之前读 —— relay 会切到另一个 App，
        # 切走之后 a 的树就抓不到了。
        # 读不到也不影响对话，只丢这一条的显示。
        try:
            ans = read_answer(dump_tree(spec=a), a, exclude_exact=last_injected)
            _runs.add_message(
                rec, "deepseek" if a is DEEPSEEK else "chatgpt", ans, r
            )
        except Exception as e:  # noqa: BLE001 - 录制绝不能挡住对话
            print(f"  [run] WARN: 录制第 {r} 轮失败（{e}）")

        if not relay(a, b, exclude_exact=last_injected):
            print("  [relay] 失败，中止")
            _runs.finish(rec, "failed")
            return

        a, b = b, a  # 交换角色
        last_injected = ""  # 后续轮次靠几何判据

    print(f"\n完成 {max_rounds} 轮，停止。")
    _runs.finish(rec, "done")

    # 3. 增量更新记忆（借鉴 opencode 的增量压缩：不重摘，只补充）
    if use_memory:
        try:
            import memory as _mem

            for spec in (starter, other):
                key = "deepseek" if spec is DEEPSEEK else "chatgpt"
                launch(spec.pkg)
                _mem.update_after_run(spec, key)

            _mem.refresh_shared()
        except ImportError:
            print("  [mem] memory.py 不存在，跳过记忆更新")


def main() -> None:
    import config as _config

    cfg = _config.load()

    if len(sys.argv) < 2:
        print(__doc__)
        print("用法: python duel.py <主题> [轮数] [发起方 deepseek|chatgpt] [no-memory] [no-split]")
        print("     （都不传就用 config.json 里的配置）")
        return

    # 命令行参数优先，没传的项退回 config.json。
    topic = sys.argv[1] or cfg.get("topic") or ""
    if not topic:
        print("没有主题。传一个，或在 config.json 里填 topic。")
        return

    rounds = int(sys.argv[2]) if len(sys.argv) > 2 else int(cfg.get("max_rounds", 5))
    who = (
        sys.argv[3].lower()
        if len(sys.argv) > 3
        else str(cfg.get("starter", "deepseek")).lower()
    )
    flags = sys.argv[4:]
    use_mem = "no-memory" not in flags and bool(cfg.get("use_memory", True))
    use_split = "no-split" not in flags and bool(cfg.get("use_split", True))
    starter = DEEPSEEK if who == "deepseek" else CHATGPT
    other = CHATGPT if who == "deepseek" else DEEPSEEK
    run(topic, starter, other, rounds, use_mem, use_split)


if __name__ == "__main__":
    main()
