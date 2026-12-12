"""运行记录 —— 把每一轮谁说了什么落到 runs/<id>.json，前端据此渲染。

为什么单独一个模块：
    duel.py 的职责是驱动手机，不该关心"怎么存给界面看"。
    录制失败也绝不能影响对话本身 —— 所有写入都吞掉异常。

一条记录的结构：
    {
      "id": "20261210-013000",
      "topic": "程序员要不要写单元测试",
      "starter": "deepseek",
      "max_rounds": 5,
      "use_memory": true,
      "auto_converge": true,
      "end_reason": "converged" | "max_rounds" | "",
      "memory_updates": {"deepseek": true, "chatgpt": true},
      "status": "running" | "done" | "failed" | "stopped",
      "started": "2026-12-10 01:30:00",
      "ended": "",
      "messages": [
        {"round": 0, "speaker": "user", "text": "主题原文", "ts": "..."},
        {"round": 1, "speaker": "deepseek", "text": "...", "ts": "...", "suggests_end": true},
        ...
      ]
    }

写入是"每条消息重写整个文件"：一条记录最多几十条消息、每条几百字，
整个文件也就几十 KB，原子写足够快，换来的是**任何时刻文件都是完整的**
（前端随时能读，不会读到半截 JSON）。
"""
from __future__ import annotations

import json
import os
import time
from datetime import datetime
import re
from pathlib import Path

ROOT = Path(__file__).parent
RUNS_DIR = ROOT / "runs"
# 最多保留多少条历史记录。超过就删最老的。
KEEP = 50


def _path(run_id: str) -> Path:
    return RUNS_DIR / f"{run_id}.json"


def _write(run: dict) -> None:
    """原子写。失败只告警，不抛。"""
    try:
        RUNS_DIR.mkdir(parents=True, exist_ok=True)
        p = _path(run["id"])
        tmp = p.with_suffix(".json.tmp")
        tmp.write_text(
            json.dumps(run, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
        os.replace(tmp, p)
    except OSError as e:
        print(f"  [run] WARN: 写运行记录失败（{e}），不影响对话")


def new_id() -> str:
    return datetime.now().strftime("%Y%m%d-%H%M%S-%f")


def start(topic: str, starter: str, max_rounds: int, use_memory: bool, auto_converge: bool = True) -> dict:
    """开一条新记录，返回它。"""
    run = {
        "id": new_id(),
        "topic": topic,
        "starter": starter,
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
                suggests_end: bool = False, end_reason: str = "") -> None:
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
    run["messages"].append(message)
    if end_reason:
        run["end_reason"] = end_reason
    _write(run)


def finish(run: dict | None, status: str) -> None:
    if run is None:
        return
    run["status"] = status
    run["ended"] = time.strftime("%Y-%m-%d %H:%M:%S")
    _write(run)
    _prune()


def _prune() -> None:
    """删掉超出 KEEP 的老记录。"""
    try:
        files = sorted(RUNS_DIR.glob("*.json"))
        for old in files[:-KEEP]:
            old.unlink(missing_ok=True)
    except OSError:
        pass


def load_all() -> list[dict]:
    """读全部记录，按时间倒序（新的在前）。读不动的跳过。"""
    out: list[dict] = []
    if not RUNS_DIR.exists():
        return out
    for p in sorted(RUNS_DIR.glob("*.json"), reverse=True):
        try:
            out.append(json.loads(p.read_text(encoding="utf-8")))
        except (OSError, ValueError):
            continue
    return out
