"""统一用 meme-generator-rs 配字。智能斗图按发言者提供的画面描述生成底图。"""
from __future__ import annotations

import base64
import json
import re
import shutil
import subprocess
import threading
from pathlib import Path

import pc_browser
import runs
import sticker_art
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


def render(speaker: str, caption: str, *, preview_base: bytes | None = None) -> bytes | None:
    if (speaker not in ("deepseek", "chatgpt", "gemini") or not isinstance(caption, str)
            or not _ALLOWED.fullmatch(caption)):
        raise ValueError("请使用已知角色和 1 至 8 字的表情短句")
    node = shutil.which("node")
    if not node or not _SLOTS.acquire(timeout=2):
        return None
    try:
        payload = {"speaker":speaker,"caption":caption}
        args = [node,str(PROGRAM)]
        if preview_base is not None:
            args.append("--preview")
            payload["base"] = base64.b64encode(preview_base).decode("ascii")
        data = json.dumps(payload).encode()
        result = subprocess.run(args,input=data,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,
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
    if (n < 2 or record.get("mode") != "browser" or not runs.stickers_enabled(record)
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
    closing = Convergence(enabled=record.get("auto_converge") is True, token=token, stickers=record["stickers"],
                          use_memory=record.get("use_memory") is True, share_topic=True)
    previous = Decision(text, last.get("suggests_end") is True)
    prompt = closing.next_prompt(target, plan["topic"], previous, n+1, record["max_rounds"],
                                 resuming=record.get("resumed_from") in (n,n+1))
    plan["stagedSticker"] = {"parts":prompt.split(token), "file":_attachment(sender,n,png)}
    return plan


def scene_action(scene: str) -> str:
    # 原页有时在闭合后的下一行又代写对手的台词。只把唯一画面字段的值给画师。
    match = re.match(r"【画面[：:]([^【】〔〕\r\n]{1,200})】", scene)
    if not match or re.search(r"【(?:表情|画面)[：:]", scene[match.end():]) or re.search(r"https?://", match[1], re.I):
        return ""
    return match[1].strip()


def _generate(driver, speaker: str, line: str, action: str) -> bytes | None:
    stages = {"appChoice":"请在 Gemini 原页处理关联应用提示。",
              "loading":"等待 Gemini 页面加载", "thread":"尚无会话地址，等待原提问回显",
              "prompt":"等待完整生图提问回显", "busy":"Gemini 正在生成",
              "response":"提问已匹配，等待回答", "image":"等待生成图加载", "noImage":"未找到生成图",
              "decode":"正在核对生成图", "removed":"已清理核实过的本次生图草稿，未重发",
              "preserved":"未能确认生图草稿归属，保留原页，请手动核对"}

    def progress(event):
        stage = event.get("stage")
        if stage == "sent":
            focus = "已模拟焦点" if event.get("emulated") else "未模拟焦点"
            print(f"  [表情] 已点击发送，{focus}，等待 Gemini 回显…", flush=True)
        elif stage in stages:
            print("  [表情]", stages[stage], flush=True)

    try:
        print("  [表情] 正在打开独立的 Gemini 生图页…", flush=True)
        data = sticker_art.request_image(driver, speaker, action, progress)
        return render(speaker, line, preview_base=data)
    except (pc_browser.BrowserError, ValueError, OSError) as exc:
        print("  [表情]", exc if isinstance(exc, pc_browser.BrowserError) else "立绘或生成图读取失败。")
        return None


def prepare(record: dict, speaker: str, slot: int | str, text: str, *, forward: bool,
            driver=None, scene: str = "", saved: dict | None = None) -> tuple[dict, list]:
    """每个正式轮次最多请求一张新图。恢复复用本轮 PNG，绝不为已尝试过的轮次再次生图。"""
    if not runs.stickers_enabled(record) or not (line := caption(text)):
        return {}, []
    status = "unconfirmed" if forward else "local"
    if saved and saved.get("caption") == line:
        if saved.get("status") == "text":
            return saved, []
        if png := runs.read_sticker(record["id"], str(slot)):
            print("  [表情] 复用本轮已保存的表情。")
            return {**saved, "status": status}, [_attachment(speaker, slot, png)] if forward else []

    png = None
    meta = {"caption": line, "status": status}
    if (record.get("stickers") == "gemini" and record.get("mode") == "browser"
            and speaker in sticker_art.ROLES and driver is not None):
        action = scene_action(scene)
        if not saved and action and installed():
            runs.set_sticker(record, {"caption": line, "status": "generating"})
            png = _generate(driver, speaker, line, action)
        if png:
            meta["source"] = "gemini"
            print("  [表情] 已取回 Gemini 生成图并在本地配字。")
        else:
            meta["source"] = "template"
            print("  [表情] 未取得可用新图，改用本地模板，不重试生图。")
    if not png:
        png = render(speaker, line)
    if png is None:
        print("  [表情] 本机渲染不可用，保留文字。请检查 browser 中的 npm 依赖和中文字体。")
        return {"caption":line,"status":"text"}, []
    stored = runs.save_sticker(record["id"],str(slot),png)
    if not stored:
        meta["missing"] = True
    if not forward:
        return meta, []
    return meta, [_attachment(speaker,slot,png)]


def prepare_turn(record: dict, driver, *, forward: bool) -> list:
    """正文先落盘，生图等待期间即使停止也能按原页核对此轮。"""
    last = record["messages"][-1]
    meta, files = prepare(record, last["speaker"], last["round"], last["text"], forward=forward,
                          driver=driver, scene=last.get("sticker_scene", ""), saved=last.get("sticker"))
    if meta:
        runs.set_sticker(record, meta)
    return files
