"""本地会话存储。文件名兼容秒和微秒两种 ID。

普通对话逐轮原子写入，写盘失败只告警。同步与恢复先核对原文件并留备份，
写入失败向调用方报错。删除前再次核对用户确认的文件版本。
"""
from __future__ import annotations

import hashlib
import json
import os
import time
from datetime import datetime
import re
import tempfile
import unicodedata
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).parent
RUNS_DIR = ROOT / "runs"
KEEP = 50
FINISHED = ("failed", "stopped", "done")
RECORD_ID = re.compile(r"[0-9]{8}-[0-9]{6}(?:-[0-9]{6})?")
STICKER_SLOT = re.compile(r"[1-9][0-9]{0,8}|review")
_PNG_HEADER = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR" + (500).to_bytes(4,"big")*2


def valid_sticker(data: bytes) -> bool:
    return data.startswith(_PNG_HEADER) and len(data) <= 1024 * 1024


def stickers_enabled(record: dict) -> bool:
    mode = record.get("stickers")
    return mode is True or mode == "gemini"


def save_sticker(record_id: str, slot: str, data: bytes) -> bool:
    """仅写入生成的 PNG。正文与状态仍在原会话 JSON，轮询无需传图片。"""
    if not RECORD_ID.fullmatch(record_id) or not STICKER_SLOT.fullmatch(slot) or not valid_sticker(data):
        return False
    tmp = None
    try:
        with tempfile.NamedTemporaryFile(dir=RUNS_DIR,delete=False) as f:
            tmp = Path(f.name)
            f.write(data)
        os.replace(tmp, RUNS_DIR / f"{record_id}.sticker-{slot}.png")
        return True
    except OSError:
        print("  [表情] 无法保存本局表情，文字记录仍可使用")
        return False
    finally:
        if tmp:
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass


def read_sticker(record_id: str, slot: str) -> bytes | None:
    if not STICKER_SLOT.fullmatch(slot) or not get(record_id):
        return None
    path = RUNS_DIR / f"{record_id}.sticker-{slot}.png"
    try:
        if path.is_symlink() or not path.is_file() or path.stat().st_size > 1024 * 1024:
            return None
        data = path.read_bytes()
        return data if valid_sticker(data) else None
    except OSError:
        return None


def _remove_stickers(record_id: str) -> None:
    prefix = record_id + ".sticker-"
    for path in RUNS_DIR.glob(prefix+"*.png"):
        if STICKER_SLOT.fullmatch(path.stem.removeprefix(prefix)):
            path.unlink(missing_ok=True)


def _path(run_id: str) -> Path:
    return RUNS_DIR / f"{run_id}.json"


def _write(run: dict, *, strict: bool = False) -> None:
    try:
        RUNS_DIR.mkdir(parents=True, exist_ok=True)
        p = _path(run["id"])
        tmp = p.with_suffix(".json.tmp")
        tmp.write_text(
            json.dumps(run, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
        os.replace(tmp, p)
    except OSError as e:
        if strict:
            raise
        print(f"  [run] WARN: 写运行记录失败（{e}），不影响对话")


def new_id() -> str:
    return datetime.now().strftime("%Y%m%d-%H%M%S-%f")


def _read_record(record_id: str) -> tuple[dict, bytes] | None:
    if not isinstance(record_id, str) or not RECORD_ID.fullmatch(record_id):
        return None
    try:
        path = _path(record_id)
        if path.is_symlink():
            return None
        raw = path.read_bytes()
        record = json.loads(raw.decode("utf-8"))
    except (OSError, ValueError):
        return None
    return (record, raw) if isinstance(record, dict) and record.get("id") == record_id else None


def get(record_id: str) -> dict | None:
    source = _read_record(record_id)
    return source[0] if source else None


def checked_ids(record: dict, ids: dict | None = None) -> dict:
    """地址指纹仍是两位参与者的绑定依据。点评单独关联，不参与续聊。"""
    from pc_browser import thread_url

    ids = record.get("thread_ids", {}) if ids is None else ids
    if not isinstance(ids, dict):
        return {}
    result = {}
    for site, value in ids.items():
        try:
            link = thread_url(site, value)
        except ValueError:
            continue
        if site == "gemini":
            if record.get("review", {}).get("status") != "done":
                continue
        elif hashlib.sha256(link.encode()).hexdigest() != record.get("threads", {}).get(site):
            continue
        result[site] = value
    return result


def bind_ids(record: dict, ids: dict | None) -> None:
    valid = checked_ids(record, ids)
    if valid:
        record["thread_ids"] = {**valid, **checked_ids(record)}


def save_thread(record, site, key, value):
    """已确认回显时就关联原页，等回答超时或用户停止后仍能复查。"""
    if site in record.get("thread_ids", {}) or site not in ("deepseek", "chatgpt"):
        return
    threads = dict(record.get("threads", {}))
    if threads.setdefault(site, key) != key or not checked_ids({"threads":threads}, {site:value}):
        return
    record["threads"] = threads
    bind_ids(record, {site:value})
    _write(record)


def bind_driver(record: dict, driver) -> None:
    threads = getattr(driver, "threads", None)
    if isinstance(threads, dict) and threads:
        record["threads"] = dict(threads)
        bind_ids(record, getattr(driver, "thread_ids", None))


class HistoryConflict(ValueError):
    """用户确认的历史已变化或仍在写入。"""


def history_version(record_id: str, revision: str) -> dict:
    source = _read_record(record_id)
    if not source or hashlib.sha256(source[1]).hexdigest() != revision:
        raise HistoryConflict("会话已更新，请刷新历史后再操作")
    return source[0]


def refresh_display(record: dict, window) -> dict:
    """只补 ID 和已保存正文的排版。不会追加新轮次、改写发言或恢复任务。"""
    if record.get("status") not in FINISHED:
        raise HistoryConflict("请等对话结束后再更新排版")
    threads = {k:v for k,v in record.get("threads", {}).items()
               if k in ("chatgpt","deepseek") and isinstance(v,str) and re.fullmatch("[0-9a-f]{64}",v)}
    if not threads:
        raise ValueError("这条历史没有可用于核对的官网会话标识")
    messages = [dict(m) for m in record["messages"]]
    groups = {site:[m for m in messages if m["speaker"] == site] for site in threads}
    # 官网回答仍带有画面行。排版下标只保留到公开发言的末尾。
    texts = {site:[m["text"] + ("\n" + m["sticker_scene"] if m.get("sticker_scene") else "")
                   for m in rows] for site, rows in groups.items()}
    review = record.get("review", {})
    saved = checked_ids(record)
    verify = None
    if review.get("status") == "done" and "gemini" not in saved:
        from gemini import review_topic
        verify = {"topic":review_topic(record), "review":review["text"]}
    result = window.request("archive", threads=threads, threadIds=saved, texts=texts, review=verify, budget=135)
    updated = dict(record, messages=messages)
    bind_ids(updated, result.get("threadIds"))
    matched = changed = 0
    for site, items in result.get("displays", {}).items():
        if site not in groups or site not in updated.get("thread_ids", {}):
            continue
        seen = set()
        for item in items:
            i = item.get("index")
            if type(i) is not int or not 0 <= i < len(groups[site]) or i in seen:
                continue
            seen.add(i)
            matched += 1
            message = groups[site][i]
            candidate = {"text":message["text"]}
            attach_layout(candidate, item.get("layout"), item.get("frames"))
            # 暂时没有挂载的组件不能覆盖先前已核对的结构。
            if not _resolved_layout(message) <= _resolved_layout(candidate):
                continue
            if (not candidate.get("layout") or len(candidate.get("frames", [])) < len(message.get("frames", []))
                    or all(message.get(key) == value for key, value in candidate.items())):
                continue
            message.update(candidate)
            changed += 1
    if updated != record:
        _save_verified(record, updated)
    return dict(matched=matched, updated=changed, total=sum(map(len,groups.values())),
                linked=len(checked_ids(updated))-len(saved), supported=result.get("supported") is True)


def delete(record_id: str, revision: str) -> None:
    """只删除指定的本地历史文件，保留独立的记忆和恢复备份。"""
    if (not isinstance(record_id, str) or not RECORD_ID.fullmatch(record_id)
            or not isinstance(revision, str) or not re.fullmatch("[0-9a-f]{64}", revision)):
        raise ValueError("会话标识或版本无效")
    source = _read_record(record_id)
    if source is None:
        raise FileNotFoundError("没有找到这条本地会话")
    record, raw = source
    if record.get("status") not in FINISHED:
        raise HistoryConflict("尚未结束的会话不能删除")
    if hashlib.sha256(raw).hexdigest() != revision:
        raise HistoryConflict("会话已更新，请核对后重新确认")
    _path(record_id).unlink()
    _remove_stickers(record_id)


def expect_reply(record: dict, prompt: str, *, strict: bool = False) -> None:
    """只保留当前提问的摘要，核对时对齐 resume.mjs 的规范化规则。"""
    text = re.sub(r"[\s\u200b\ufeff]+", "", unicodedata.normalize("NFKC", prompt))
    record["pending_prompt"] = hashlib.sha256(text.encode()).hexdigest()
    _write(record, strict=strict)


def resume_plan(record: dict | None) -> dict:
    """只用已确认的公开正文匹配官网。旧版手机记录可能在复制失败时把上一轮重复记入末尾。"""
    if not record or record.get("status") not in ("failed", "stopped") or record.get("end_reason"):
        raise ValueError("只能恢复尚未收尾的失败或停止记录")
    if record.get("game"):
        raise ValueError("独立交卷的历史游戏不能按普通对话恢复")
    topic, first = record.get("topic"), record.get("starter")
    messages = record.get("messages")
    if (first not in ("deepseek", "chatgpt") or not isinstance(topic, str) or not topic.strip()
            or not isinstance(messages, list) or not messages):
        raise ValueError("缺少可核对的原始发言")
    second = "chatgpt" if first == "deepseek" else "deepseek"
    for i, msg in enumerate(messages):
        expected = "user" if not i else first if i % 2 else second
        if (not isinstance(msg, dict) or msg.get("speaker") != expected or msg.get("round") != i
                or not isinstance(msg.get("text"), str) or not msg["text"].strip() or msg.get("sealed")
                or (not i and msg["text"].strip() != topic.strip())):
            raise ValueError("历史消息的主题、轮次或发言人不一致")
    turns = [msg["text"] for msg in messages[1:]]
    if (record.get("mode") != "browser" and record["status"] == "failed" and len(turns) >= 2
            and not messages[-1].get("recovered")
            and turns[-1] == turns[-2]):
        turns.pop()
    threads = record.get("threads", {})
    if not isinstance(threads, dict) or any(
            key not in (first, second) or not isinstance(value, str) or not re.fullmatch("[0-9a-f]{64}", value)
            for key, value in threads.items()):
        raise ValueError("原会话标识异常")
    plan = dict(topic=topic, starter=first, turns=turns, threads=threads)
    if record.get("stickers") == "gemini":
        scenes = {str(i): msg["sticker_scene"] for i, msg in enumerate(messages[1:]) if msg.get("sticker_scene")}
        if scenes:
            plan["scenes"] = scenes
    if ids := {site: value for site, value in checked_ids(record).items() if site in threads}:
        plan["threadIds"] = ids
    # 首轮尚未读回、补回后未转发、附件校验明确阻止发送时才允许单站核对。
    # 普通的单条已保存回复也可能已经转给对方，不能据此开启空白会话。
    if not turns or record.get("peer_pending"):
        if record.get("mode") != "browser" or "preflight_blocked" in record or second in threads:
            raise ValueError("不能单独核对首轮，请检查原记录和发送状态")
        if record.get("peer_pending"):
            if record["peer_pending"] is not True or len(turns) != 1 or first not in threads:
                raise ValueError("首轮记录不完整，请检查原记录和发送状态")
            reply = messages[1]
            sticker = reply.get("sticker")
            recovered = reply.get("recovered") is True and sticker is None
            blocked = (stickers_enabled(record) and isinstance(sticker, dict)
                       and sticker.get("status") in ("unsent", "generating"))
            if not (recovered or blocked):
                raise ValueError("首轮转发状态不明确，请核对双方原会话")
        plan["firstOnly"] = True
    if record.get("mode") == "browser" and len(turns) >= 2 and len(threads) == 2:
        plan["latest"] = True
        last_sticker = messages[-1].get("sticker")
        if "pending_prompt" in record or isinstance(last_sticker, dict) and last_sticker.get("status") == "sent":
            plan["awaitingReply"] = True
    if "pending_prompt" in record:
        digest = record["pending_prompt"]
        if (record.get("mode") != "browser" or (len(turns) > 1 and not plan.get("latest")) or record.get("peer_pending")
                or not isinstance(digest, str) or not re.fullmatch("[0-9a-f]{64}", digest)):
            raise ValueError("待核对的提问标识异常")
        plan["pendingPrompt"] = digest
    return plan


def _verified_messages(record: dict, extra: str, threads: dict, suggests_end: bool) -> list[dict]:
    """官网核对只允许补一条，发言人由已验证的轮序确定，不接受前端传来的正文。"""
    from convergence import contains_footer, split_scene

    plan = resume_plan(record)
    first_only = plan.get("firstOnly")
    expected = {plan["starter"]} if first_only else {"deepseek", "chatgpt"}
    if (not isinstance(threads, dict) or set(threads) != expected
            or any(not isinstance(key, str) or not re.fullmatch("[0-9a-f]{64}", key)
                   for key in threads.values())
            or any(threads[site] != key for site, key in plan["threads"].items())):
        raise ValueError("原会话标识不匹配，保留原记录")
    confirmed = len(plan["turns"])
    if plan.get("awaitingReply") and not extra:
        raise ValueError("上一轮已提交或提交结果待确认，尚未核对到新回复。请检查原会话底部，不会自动重发")
    if first_only and (confirmed + int(bool(extra)) != 1):
        raise ValueError("首轮核对只允许补回发起方的第一条完整回复")
    old = record["messages"]
    replacing = len(old) > confirmed + 1
    if replacing and not extra:
        raise ValueError("没有找到重复末轮对应的官网回复，保留原记录")
    if not isinstance(extra, str) or (extra and (not extra.strip() or contains_footer(extra))):
        raise ValueError("无法安全识别官网回复正文，保留原记录")
    messages = old[:confirmed+1]
    if extra:
        other = plan["starter"]
        if confirmed % 2:
            other = "deepseek" if other == "chatgpt" else "chatgpt"
        ts = old[-1].get("ts", "") if replacing else ""
        public, scene = split_scene(extra) if record.get("stickers") == "gemini" else (extra, "")
        if not public.strip():
            raise ValueError("缺少可核对的公开发言")
        messages.append(dict(speaker=other, text=public, round=confirmed+1, recovered=True, ts=ts))
        if scene:
            messages[-1]["sticker_scene"] = scene
        if suggests_end is True and record.get("auto_converge") is True:
            messages[-1]["suggests_end"] = True
    return messages


def _save_verified(record: dict, updated: dict) -> None:
    """只在本地快照仍相同时备份并原子写回，备份不参与历史列表。"""
    source = _read_record(record["id"])
    if source is None or source[0] != record:
        raise ValueError("历史记录已变化，请刷新后核对")
    backup = RUNS_DIR / ".before-resume"
    backup.mkdir(exist_ok=True)
    with (backup / f"{record['id']}-{new_id()}.json").open("xb") as f:
        f.write(source[1])
    _write(updated, strict=True)


def sync_verified(record: dict, extra: str, threads: dict, *, suggests_end: bool = False,
                  thread_ids: dict | None = None) -> int | None:
    """只纠正本地历史，不启动任务，不修改时间、状态、模式或轮数设置。"""
    messages = _verified_messages(record, extra, threads, suggests_end)
    updated = dict(record, messages=messages, threads=threads)
    bind_ids(updated, thread_ids)
    if not extra:
        if updated.get("thread_ids") != record.get("thread_ids"):
            _save_verified(record, updated)
        return None
    updated.pop("pending_prompt", None)
    if len(record["messages"]) == 1:
        updated["peer_pending"] = True
    _save_verified(record, updated)
    return messages[-1]["round"]


def reopen(record: dict, extra: str, threads: dict, limit: int, auto: bool, *, suggests_end: bool = False,
           thread_ids: dict | None = None) -> dict:
    """核对并恢复原记录，与只读同步共用消息校验和备份逻辑。"""
    messages = _verified_messages(record, extra, threads, suggests_end)
    if len(record["messages"]) == 1:
        raise ValueError("请先核对首轮，确认公开回复后再继续对话")
    if len(messages) - 1 > limit:
        raise ValueError("总轮数上限低于官网进度，请提高轮数上限")
    updated = dict(record, messages=messages, mode="browser", threads=threads, max_rounds=limit,
                   use_memory=False, auto_converge=auto, resumed_from=len(messages) - int(bool(extra)),
                   status="running", ended="", end_reason="")
    bind_ids(updated, thread_ids)
    # 写盘后才会尝试提交。中途断开时，下一次只能核对双方原会话。
    updated.pop("peer_pending", None)
    updated.pop("pending_prompt", None)
    _save_verified(record, updated)
    return updated


def save_review(record, review, thread_id=None):
    if record.get("status") == "done" and "review" not in record:
        record["review"] = review
        bind_ids(record, {"gemini":thread_id})
        _write(record)


def start(topic: str, starter: str, max_rounds: int, use_memory: bool, auto_converge: bool = True,
          *, mode: str = "adb") -> dict:
    """开一条新记录，返回它。"""
    run = {
        "id": new_id(),
        "topic": topic,
        "starter": starter,
        "mode": mode,
        "max_rounds": max_rounds,
        "use_memory": use_memory,
        "auto_converge": auto_converge,
        "end_reason": "",
        "status": "running",
        "started": time.strftime("%Y-%m-%d %H:%M:%S"),
        "ended": "",
        "messages": [],
    }
    assigned = os.environ.get("BFFD_RUN_ID", "")
    if re.fullmatch(r"\d{8}-\d{6}-\d{6}", assigned):
        run["id"] = assigned
    _write(run)
    return run


_TEXT_LAYOUT = frozenset("h1 h2 h3 h4 h5 h6 strong em s pre code blockquote ul ol li table tr th td card row large".split())


def _resolved_layout(message: dict) -> set:
    """已核对的公式和来源不能被未挂载的组件覆盖，来源标题可更新。"""
    return {tuple(h[:4] if h[0] == "cite" else h) for h in message.get("layout", ())
            if h[0] in ("math", "math-block") or h[0] == "cite" and h[3]}


def _valid_layout(hint, raw: bytes) -> bool:
    """仅来源编号允许附带 http(s) 链接和短标题。其他提示只引用正文位置及数值。"""
    if not isinstance(hint, list) or len(hint) not in (3, 5):
        return False
    kind, start, end = hint[:3]
    if type(start) is not int or type(end) is not int or not 0 <= start <= end <= len(raw)//2:
        return False
    if len(hint) == 3:
        return start < end and isinstance(kind, str) and kind in _TEXT_LAYOUT
    if kind in ("math", "math-block"):
        # Both ranges refer to the public message. No second copy of the formula.
        a, b = hint[3:]
        return type(a) is int and type(b) is int and start <= a < b <= end and b - a <= 16384
    if kind == "cite":
        href, title = hint[3:]
        if (not 0 < end-start <= 6 or not isinstance(title, str) or len(title) > 160
                or not isinstance(href, str) or len(href) > 2048):
            return False
        marker = raw[2*start:2*end].decode("utf-16-le", "replace")
        if not re.fullmatch(r"-?[1-9][0-9]{0,3}|\[[1-9][0-9]{0,3}\]", marker):
            return False
        if not href:
            return not title
        if not re.fullmatch(r"https?://[^\s\\\x00-\x1f\x7f]+", href):
            return False
        try:
            url = urlsplit(href)
            return bool(url.hostname and url.username is None and url.port != 0)
        except ValueError:
            return False
    value, color = hint[3:]
    return (kind == "bar" and start == end and type(value) in (int, float) and 0 <= value <= 100
            and (color is None or type(color) is int and 0 <= color <= 0xffffff))


def attach_layout(message: dict, layout, frames) -> None:
    if not isinstance(layout, list) or not layout:
        return
    # 与浏览器里的字符串下标一致，表情等字符可能占两个 UTF-16 单元。
    raw = message["text"].encode("utf-16-le")
    hints = [h for h in layout[:512] if _valid_layout(h, raw)]
    if hints:
        message["layout"] = hints
        attach_frames(message, frames)


_RENDER_TAGS = frozenset("div span p b strong i em small h1 h2 h3 h4 h5 h6 section article figure figcaption header footer ul ol li table thead tbody tfoot tr th td br hr sub sup".split())
_RENDER_PROPERTIES = frozenset("""
display box-sizing position top right bottom left flex-direction flex-grow flex-shrink
flex-basis flex-wrap align-items align-self align-content justify-content justify-items
justify-self row-gap column-gap grid-template-columns grid-template-rows grid-column
grid-row grid-auto-flow order width height min-width min-height max-width max-height
aspect-ratio margin padding overflow-x overflow-y border-radius border-top border-right
border-bottom border-left border-collapse border-spacing table-layout background-color
background-clip opacity color font-size font-family font-weight font-style
font-variant-numeric line-height letter-spacing white-space text-align
text-decoration-line text-transform text-overflow vertical-align word-break overflow-wrap
direction clip-path box-shadow
""".split())
_STYLE_VALUE = re.compile(r"""[\w #(),.%/+"'*\-]{1,400}""")
_PATH_DATA = re.compile(r"[MmLlHhVvCcSsQqTtAaZzEe0-9+.,\s\-]{1,32768}")


def _render_num(value):
    return type(value) in (float, int) and abs(value) <= 2**32


def _render_path(p):
    return (isinstance(p, list) and len(p) == 17 and p[0] == 'path'
            and all(map(_render_num, p[1:7])) and isinstance(p[7], str) and _PATH_DATA.fullmatch(p[7])
            and all(v is None or _render_num(v) for v in p[8:10]) and _render_num(p[10])
            and p[11] in ("round", "butt", "square") and p[12] in ("round", "bevel", "miter")
            and type(p[13]) is bool and all(map(_render_num, p[14:])))


def _render_tree(tree, styles, start, end):
    if not isinstance(styles, list) or not 0 < len(styles) <= 1200:
        return False
    for rule in styles:
        if not isinstance(rule, dict) or not rule.keys() <= _RENDER_PROPERTIES:
            return False
        if any(not isinstance(v, str) or not _STYLE_VALUE.fullmatch(v)
               or re.search(r"(url|image|expression|var|attr|env)\s*\(", v, re.I) for v in rule.values()):
            return False
    cursor = start
    count = 0

    def valid(node, depth):
        nonlocal cursor, count
        count += 1
        if depth > 36 or count > 2400 or not isinstance(node, list) or len(node) not in (3, 5):
            return False
        tag, index, children = node[:3]
        if type(index) is not int or not isinstance(tag, str):
            return False
        if tag == "text":
            if len(node) != 3 or type(children) is not int or not cursor <= index < children <= end:
                return False
            cursor = children
            return True
        if not 0 <= index < len(styles):
            return False
        if tag == "svg":
            return (len(node) == 5 and all(_render_num(n) and 0 < n <= 8192 for n in node[2:4])
                    and isinstance(node[4], list) and all(map(_render_path, node[4])))
        return (len(node) == 3 and tag in _RENDER_TAGS and isinstance(children, list)
                and all(valid(child, depth + 1) for child in children))

    return valid(tree, 0) and cursor > start


def attach_frames(message: dict, frames: list | None) -> None:
    """只接收公开正文内的排版、文字下标与图形。任一组件不完整时保留原文。"""
    if not isinstance(frames, list):
        return
    size = len(message["text"].encode("utf-16-le")) // 2
    allowed = {(h[1], h[2]) for h in message.get("layout", ()) if h[0] in ("card", "table")}
    saved = []
    budget = 700000
    for frame in frames[:6]:
        if not isinstance(frame, dict):
            continue
        a, b, w, h, tree, styles = (frame.get(k) for k in ("start", "end", "width", "height", "tree", "styles"))
        if not (type(a) is int and type(b) is int and 0 <= a < b <= size and (a, b) in allowed
                and _render_num(w) and _render_num(h) and 0 < w <= 4096 and 0 < h <= 8192
                and _render_tree(tree, styles, a, b)):
            continue
        out = dict(start=a, end=b, width=w, height=h, tree=tree, styles=styles)
        budget -= len(json.dumps(out, ensure_ascii=False))
        if budget < 0:
            break
        saved.append(out)
    if saved:
        message["frames"] = saved


def add_message(run: dict | None, speaker: str, text: str, round_no: int, *,
                suggests_end: bool = False, end_reason: str = "", sealed: bool = False,
                sticker: dict | None = None, sticker_scene: str = "",
                layout: list | None = None, frames: list | None = None) -> None:
    """追加一条发言。run 为 None 时直接跳过（录制没开起来）。"""
    if run is None or not text.strip():
        return
    message = {
        "round": round_no,
        "speaker": speaker,
        "text": text.strip(),
        "ts": time.strftime("%Y-%m-%d %H:%M:%S"),
    }
    if suggests_end:
        message["suggests_end"] = True
    if sealed:
        message["sealed"] = True
    if sticker:
        message["sticker"] = sticker
    if sticker_scene:
        message["sticker_scene"] = sticker_scene
    if text.startswith(message["text"]):
        attach_layout(message, layout, frames)
    run.pop("pending_prompt", None)
    run["messages"].append(message)
    if end_reason:
        run["end_reason"] = end_reason
    if not sealed or end_reason:
        _write(run)


def forwarded(run: dict, prompt: str, *, sticker: bool) -> None:
    if sticker:
        run["messages"][-1]["sticker"]["status"] = "sent"
    if "pending_prompt" not in run and run.get("mode") == "browser" and len(run.get("threads", {})) == 2:
        expect_reply(run, prompt)
    elif sticker:
        _write(run)


def sticker_blocked(run: dict) -> None:
    """只用于驱动明确未点击发送的转发。由调用方和失败状态一起写入。"""
    last = run["messages"][-1]
    last["sticker"]["status"] = "unsent"
    _mark_peer_pending(run)


def _mark_peer_pending(run: dict) -> None:
    if (len(run["messages"]) == 2 and run["messages"][-1]["round"] == 1 and run.get("mode") == "browser"
            and stickers_enabled(run) and set(run.get("threads", {})) == {run["starter"]}):
        run.pop("pending_prompt", None)
        run["peer_pending"] = True


def set_sticker(run: dict, meta: dict) -> None:
    """先记录正在生图的回复，转交对端前再把未发送状态改为待确认。"""
    run["messages"][-1]["sticker"] = meta
    if meta["status"] == "generating" and not run.get("end_reason"):
        _mark_peer_pending(run)
    else:
        run.pop("peer_pending", None)
    _write(run, strict=True)


def finish(run: dict | None, status: str) -> None:
    if run is None:
        return
    if (status in ("stopped", "failed") and run.get("stickers") == "gemini" and run.get("messages")
            and run["messages"][-1].get("sticker", {}).get("status") == "generating"):
        # 即使最后一轮正文已完成，也要让手动恢复能核对并结束本局。
        run["end_reason"] = ""
        _mark_peer_pending(run)
    run["status"] = status
    run["ended"] = time.strftime("%Y-%m-%d %H:%M:%S")
    _write(run)
    _prune(run["id"])


def _prune(current_id: str) -> None:
    """只淘汰旧的已结束记录。刚恢复的会话仍使用原 ID，保留它的名额。"""
    try:
        files = sorted(RUNS_DIR.glob("*.json"), reverse=True)
        if len(files) <= KEEP:
            return
        remaining = KEEP - 1
        for path in files:
            if path.stem == current_id:
                continue
            record = get(path.stem)
            if not record or record.get("status") not in FINISHED:
                continue
            if remaining > 0:
                remaining -= 1
            else:
                path.unlink(missing_ok=True)
                _remove_stickers(path.stem)
    except OSError as exc:
        print(f"  [run] WARN: 清理旧记录失败（{exc}）")


def load_all(*, with_revision: bool = False) -> list[dict]:
    """读全部记录，按时间倒序（新的在前）。读不动的跳过。"""
    out: list[dict] = []
    if not RUNS_DIR.exists():
        return out
    for p in sorted(RUNS_DIR.glob("*.json"), reverse=True):
        source = _read_record(p.stem)
        if not source:
            continue
        record, raw = source
        if with_revision:
            record["revision"] = hashlib.sha256(raw).hexdigest()
            if "thread_ids" in record:
                record["thread_ids"] = checked_ids(record)
            # 轮询只带索引，选中历史后才加载当前记录的网页排版。
            for message in record.get("messages", ()):
                if isinstance(message, dict) and message.pop("frames", None):
                    message["has_frames"] = True
        out.append(record)
    return out
