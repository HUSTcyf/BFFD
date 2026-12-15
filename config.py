"""控制台和命令行共用的配置。命令行显式参数优先，未设置的项沿用默认值。"""
from __future__ import annotations

from copy import deepcopy
import json
import os
import threading
from pathlib import Path

ROOT = Path(__file__).parent
CONFIG_FILE = ROOT / "config.json"
_write_lock = threading.Lock()

DEFAULTS: dict = {
    # ---- 对话 ----
    "mode": "adb",  # 旧配置继续使用手机。browser 仅操作本机 Chrome。
    "browser_headless": False,  # 兼容旧配置读取，普通 Chrome 始终有窗口。
    "topic": "",
    "max_rounds": 5,
    "starter": "deepseek",
    "use_memory": True,
    "use_split": True,
    "auto_converge": True,
    "gemini_search": True,
    "gemini_review": False,
    "gemini_timeout": 300,  # Gemini 每次生成，出题、生图和点评共用，单位为秒。
    "wait_timeout": 180,
    # ---- 记忆 ----
    "top_k": 6,
    "max_fact_len": 60,
    "history_keep": 20,
    "keep_always": ["角色", "设定"],
    # ---- 界面 ----
    "ui": {
        "bg_strength": 0.55,
        "bubble_width": 0.72,
        "font_size": 15,
    },
}


def merge(cfg: dict, patch: dict) -> None:
    for key, value in patch.items():
        if key in DEFAULTS and type(value) is not type(DEFAULTS[key]):
            raise ValueError(f"{key} 的类型无效")
        if key in ("max_rounds", "wait_timeout", "top_k", "max_fact_len", "history_keep") and value < 1:
            raise ValueError(f"{key} 必须是正整数")
        if key == "gemini_timeout" and not 30 <= value <= 900:
            raise ValueError("Gemini 等待时间必须为 30 到 900 秒")
        if key == "starter" and value not in ("deepseek", "chatgpt"):
            raise ValueError("发起方必须是 deepseek 或 chatgpt")
        if key == "mode" and value not in ("adb", "browser"):
            raise ValueError("运行模式必须是 adb 或 browser")
        if key == "browser_headless":
            continue
        if key == "ui":
            if any(type(v) not in (float, int) for k, v in value.items() if k in DEFAULTS["ui"]):
                raise ValueError("外观设置必须是数值")
            cfg[key].update(value)
        else:
            cfg[key] = value


def load() -> dict:
    """读配置，缺的键用默认值补齐。"""
    cfg = deepcopy(DEFAULTS)
    try:
        if CONFIG_FILE.exists():
            raw = json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                merge(cfg, raw)
    except (OSError, ValueError) as e:
        print(f"  [cfg] WARN: 读 {CONFIG_FILE.name} 失败（{e}），用默认值")
        return deepcopy(DEFAULTS)
    return cfg


def save(patch: dict) -> dict:
    """合并 patch 后原子写回，返回写完的完整配置。"""
    with _write_lock:
        cfg = load()
        merge(cfg, patch)
        tmp = CONFIG_FILE.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, CONFIG_FILE)
    return cfg


def get(key: str, fallback=None):
    return load().get(key, DEFAULTS.get(key, fallback))
