"""所有角色共用的本地 meme-generator-rs 渲染入口。模型只提供短句。"""
from __future__ import annotations

import base64
import json
import re
import shutil
import subprocess
import threading
from pathlib import Path

import runs
from convergence import Convergence, Decision, _inside_fence, contains_notes

PROGRAM = Path(__file__).resolve().parent / "browser" / "stickers.mjs"
_ALLOWED = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fffA-Za-z0-9，。！？…!?]{1,8}")
_SLOTS = threading.BoundedSemaphore(2)


def installed() -> bool:
    """供面板提示标准安装是否缺失，实际可用性由每次渲染结果决定。"""
    packages = PROGRAM.parent / "node_modules" / "@memecrafters"
    return (PROGRAM.is_file() and (packages / "meme-generator" / "index.js").is_file()
            and any(packages.glob("meme-generator-*/*.node")))


def caption(text: str) -> str:
    before, _, line = text.rstrip().rpartition("\n")
    match = re.fullmatch(r"【表情[：:](.+)】", line)
    if (match and _ALLOWED.fullmatch(match[1]) and before.strip()
            and not re.search(r"(?m)^【表情[：:]", before) and not _inside_fence(before)):
        return match[1]
    return ""


def render(speaker: str, caption: str) -> bytes | None:
    if (speaker not in ("deepseek", "chatgpt", "gemini") or not isinstance(caption, str)
            or not _ALLOWED.fullmatch(caption)):
        raise ValueError("请使用已知角色和 1 至 8 字的表情短句")
    node = shutil.which("node")
    if not node or not _SLOTS.acquire(timeout=2):
        return None
    try:
        data = json.dumps({"speaker":speaker,"caption":caption}).encode()
        result = subprocess.run([node,str(PROGRAM)],input=data,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,
                                timeout=10,creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0))
        if not result.returncode and runs.valid_sticker(result.stdout):
            return result.stdout
    except (OSError,subprocess.TimeoutExpired):
        pass
    finally:
        _SLOTS.release()
    return None


def _attachment(speaker: str, slot: int | str, png: bytes) -> dict:
    return {"name":f"bffd-{speaker}-{slot}.png", "type":"image/png",
            "data":base64.b64encode(png).decode("ascii")}


def resume_plan(record: dict | None) -> dict:
    """仅为已绑定双方、确定未点击发送的单张表情提供原稿核对材料。不会写入历史。"""
    plan = runs.resume_plan(record)
    n = len(plan["turns"])
    if (n < 2 or record.get("mode") != "browser" or record.get("stickers") is not True
            or len(plan["threads"]) != 2 or type(record.get("max_rounds")) is not int
            or record["max_rounds"] <= n):
        return plan
    last = record["messages"][-1]
    meta = last.get("sticker")
    text = last["text"]
    if (not isinstance(meta, dict) or meta.get("status") != "unsent" or meta.get("missing")
            or not caption(text) or meta.get("caption") != caption(text) or contains_notes(text)):
        return plan
    png = runs.read_sticker(record["id"], str(n))
    if not png:
        return plan
    # 仅在原约定的标记位置留出随机码，由驱动从已绑定的上一方原提问中补回。
    # 题目、公开正文、换行和其他指令必须逐字相同，不能只比对末尾。
    sender = last["speaker"]
    target = "deepseek" if sender == "chatgpt" else "chatgpt"
    token = "{BFFD_RULE_TOKEN}"
    if token in text or token in plan["topic"]:
        return plan
    closing = Convergence(enabled=record.get("auto_converge") is True, token=token, stickers=True,
                          use_memory=record.get("use_memory") is True, share_topic=True)
    previous = Decision(text, last.get("suggests_end") is True)
    prompt = closing.next_prompt(target, plan["topic"], previous, n+1, record["max_rounds"],
                                 resuming=record.get("resumed_from") in (n,n+1))
    plan["stagedSticker"] = {"parts":prompt.split(token), "file":_attachment(sender,n,png)}
    return plan


def prepare(record: dict, speaker: str, slot: int | str, text: str, *, forward: bool) -> tuple[dict, list]:
    """保留短句，生成图片仅供本局展示或下一次转发，绝不接受磁盘路径。"""
    if not record.get("stickers") or not (line := caption(text)):
        return {}, []
    png = render(speaker,line)
    if png is None:
        print("  [表情] 本机渲染不可用，保留文字。请检查 browser 中的 npm 依赖和中文字体。")
        return {"caption":line,"status":"text"}, []
    stored = runs.save_sticker(record["id"],str(slot),png)
    meta = {"caption":line, "status":"unconfirmed" if forward else "local"}
    if not stored:
        meta["missing"] = True
    if not forward:
        return meta, []
    return meta, [_attachment(speaker,slot,png)]
