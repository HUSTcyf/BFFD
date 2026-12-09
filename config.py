"""配置 —— 前端「设置」页改的就是这个文件。

为什么单独一个文件：
    轮数、发起方、top-k 这些参数以前散在 duel.py / memory.py 的默认值里，
    前端要改只能去改代码。加一层 config.json 之后，
    设置页保存 -> 写文件 -> 下次跑 duel.py 直接读，改完不用碰代码。

命令行参数优先级高于配置文件（临时跑一次不想改配置）。
文件不存在时用 DEFAULTS，读取失败也退回 DEFAULTS —— 配置坏了不能挡住对话。
"""
from __future__ import annotations

import json
import os
from pathlib import Path

ROOT = Path(__file__).parent
CONFIG_FILE = ROOT / "config.json"

DEFAULTS: dict = {
    # ---- 对话 ----
    "topic": "",
    "max_rounds": 5,
    "starter": "deepseek",
    "use_memory": True,
    "use_split": True,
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


def load() -> dict:
    """读配置，缺的键用默认值补齐。"""
    cfg = json.loads(json.dumps(DEFAULTS))  # 深拷贝，别让调用方改到默认
    try:
        if CONFIG_FILE.exists():
            raw = json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                for k, v in raw.items():
                    if k in cfg and isinstance(cfg[k], dict) and isinstance(v, dict):
                        cfg[k].update(v)
                    else:
                        cfg[k] = v
    except (OSError, ValueError) as e:
        print(f"  [cfg] WARN: 读 {CONFIG_FILE.name} 失败（{e}），用默认值")
    return cfg


def save(patch: dict) -> dict:
    """合并 patch 后原子写回，返回写完的完整配置。"""
    cfg = load()
    for k, v in patch.items():
        if k in cfg and isinstance(cfg[k], dict) and isinstance(v, dict):
            cfg[k].update(v)
        else:
            cfg[k] = v

    tmp = CONFIG_FILE.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, CONFIG_FILE)
    return cfg


def get(key: str, fallback=None):
    return load().get(key, DEFAULTS.get(key, fallback))
