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

ROOT = Path(__file__).parent
RUNS_DIR = ROOT / "runs"
KEEP = 50
FINISHED = ("failed", "stopped", "done")
RECORD_ID = re.compile(r"[0-9]{8}-[0-9]{6}(?:-[0-9]{6})?")
STICKER_SLOT = re.compile(r"[1-9][0-9]{0,8}|review")
_PNG_HEADER = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR" + (500).to_bytes(4,"big")*2


def valid_sticker(data: bytes) -> bool:
    return data.startswith(_PNG_HEADER) and len(data) <= 1024 * 1024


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


class HistoryConflict(ValueError):
    """用户确认的历史已变化或仍在写入。"""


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


def expect_opening(record: dict, prompt: str, *, strict: bool = False) -> None:
    """首次提问还没有对应的会话 ID。仅暂存摘要，核对时对齐 resume.mjs 的规范化规则。"""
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
            blocked = (record.get("stickers") is True and isinstance(sticker, dict)
                       and sticker.get("status") == "unsent")
            if not (recovered or blocked):
                raise ValueError("首轮转发状态不明确，请核对双方原会话")
        plan["firstOnly"] = True
    if "pending_prompt" in record:
        digest = record["pending_prompt"]
        if (record.get("mode") != "browser" or len(turns) > 1 or record.get("peer_pending")
                or not isinstance(digest, str) or not re.fullmatch("[0-9a-f]{64}", digest)):
            raise ValueError("待核对的提问标识异常")
        plan["pendingPrompt"] = digest
    return plan


def _verified_messages(record: dict, extra: str, threads: dict, suggests_end: bool) -> list[dict]:
    """官网核对只允许补一条，发言人由已验证的轮序确定，不接受前端传来的正文。"""
    from convergence import contains_notes

    plan = resume_plan(record)
    first_only = plan.get("firstOnly")
    expected = {plan["starter"]} if first_only else {"deepseek", "chatgpt"}
    if (not isinstance(threads, dict) or set(threads) != expected
            or any(not isinstance(key, str) or not re.fullmatch("[0-9a-f]{64}", key)
                   for key in threads.values())
            or any(threads[site] != key for site, key in plan["threads"].items())):
        raise ValueError("原会话标识不匹配，保留原记录")
    confirmed = len(plan["turns"])
    if first_only and (confirmed + int(bool(extra)) != 1):
        raise ValueError("首轮核对只允许补回发起方的第一条完整回复")
    old = record["messages"]
    replacing = len(old) > confirmed + 1
    if replacing and not extra:
        raise ValueError("没有找到重复末轮对应的官网回复，保留原记录")
    if not isinstance(extra, str) or (extra and (not extra.strip() or contains_notes(extra)
                                                or "〔建议结束-" in extra or "〔轮末记忆-" in extra)):
        raise ValueError("无法安全识别官网回复正文，保留原记录")
    messages = old[:confirmed+1]
    if extra:
        other = plan["starter"]
        if confirmed % 2:
            other = "deepseek" if other == "chatgpt" else "chatgpt"
        ts = old[-1].get("ts", "") if replacing else ""
        messages.append(dict(speaker=other, text=extra, round=confirmed+1, recovered=True, ts=ts))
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


def sync_verified(record: dict, extra: str, threads: dict, *, suggests_end: bool = False) -> int | None:
    """只纠正本地历史，不启动任务，不修改时间、状态、模式或轮数设置。"""
    messages = _verified_messages(record, extra, threads, suggests_end)
    if not extra:
        return None
    updated = dict(record, messages=messages, threads=threads)
    updated.pop("pending_prompt", None)
    if len(record["messages"]) == 1:
        updated["peer_pending"] = True
    _save_verified(record, updated)
    return messages[-1]["round"]


def reopen(record: dict, extra: str, threads: dict, limit: int, auto: bool, *, suggests_end: bool = False) -> dict:
    """核对并恢复原记录，与只读同步共用消息校验和备份逻辑。"""
    messages = _verified_messages(record, extra, threads, suggests_end)
    if len(record["messages"]) == 1:
        raise ValueError("请先核对首轮，确认公开回复后再继续对话")
    if len(messages) - 1 > limit:
        raise ValueError("总轮数上限低于官网进度，请提高轮数上限")
    updated = dict(record, messages=messages, mode="browser", threads=threads, max_rounds=limit,
                   use_memory=False, auto_converge=auto, resumed_from=len(messages) - int(bool(extra)),
                   status="running", ended="", end_reason="")
    # 写盘后才会尝试提交。中途断开时，下一次只能核对双方原会话。
    updated.pop("peer_pending", None)
    updated.pop("pending_prompt", None)
    _save_verified(record, updated)
    return updated


def save_review(record, review):
    if record.get("status") == "done" and "review" not in record:
        record["review"] = review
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


def add_message(run: dict | None, speaker: str, text: str, round_no: int, *,
                suggests_end: bool = False, end_reason: str = "", sealed: bool = False,
                sticker: dict | None = None) -> None:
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
    run.pop("pending_prompt", None)
    run["messages"].append(message)
    if end_reason:
        run["end_reason"] = end_reason
    if not sealed or end_reason:
        _write(run)


def sticker_submitted(run: dict) -> None:
    run["messages"][-1]["sticker"]["status"] = "sent"
    _write(run)


def sticker_blocked(run: dict) -> None:
    """只用于驱动明确未点击发送的转发。由调用方和失败状态一起写入。"""
    last = run["messages"][-1]
    last["sticker"]["status"] = "unsent"
    if (len(run["messages"]) == 2 and last["round"] == 1 and run.get("mode") == "browser"
            and run.get("stickers") is True and set(run.get("threads", {})) == {run["starter"]}):
        run.pop("pending_prompt", None)
        run["peer_pending"] = True


def finish(run: dict | None, status: str) -> None:
    if run is None:
        return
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
        out.append(record)
    return out
