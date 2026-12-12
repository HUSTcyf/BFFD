"""所有写入均指向测试临时目录，兼容 Python 3.10 的 unittest。"""
from contextlib import ExitStack
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

import config
import duel
import memory
import pc_browser
import runs
import server


class LocalCase(TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.use = stack.enter_context
        self.root = root = Path(self.use(TemporaryDirectory()))
        self.use(patch.object(config, "CONFIG_FILE", root / "config.json"))
        self.use(patch.object(runs, "RUNS_DIR", root / "runs"))
        self.use(patch.multiple(memory, MEMORY_DIR=root / "memory", PRIVATE_DIR=root / "memory/private",
                                HISTORY_DIR=root / "memory/history", LEGACY_FILE=root / "memory.json"))


class BrowserCase(LocalCase):
    def setUp(self):
        super().setUp()
        self.use(patch.multiple(pc_browser, PROFILE=self.root / "profile", GEMINI_PROFILE=self.root / "cat"))
        for name in ("_find_adb", "shell", "adb", "launch", "wake_and_unlock", "set_ime", "dump_tree"):
            self.use(patch.object(duel, name, side_effect=AssertionError(name)))
        self.use(patch.multiple(server, _checking=False, _browser_sites={}, _browser_window=None,
                                _job=dict(proc=None, mode="adb", log=[], run_id="", started=0, finished=0),
                                _cat=dict(phase="", window=None, login=None, site={}, next_topic=0)))
        self.addCleanup(server._close_cat)
        self.addCleanup(server._close_window)
        config.save({"mode": "browser"})


LINKS = {"chatgpt": "https://chatgpt.com/c/abc-123", "deepseek": "https://chat.deepseek.com/a/chat/s/test_2"}
READY = {k: {"status": "ready", "message": "已就绪"} for k in LINKS}
FACTS = "设定|时间,观鸟|周日九点集合。\n事件|地点,观鸟|集合点是渡口。"


def legacy():
    return dict(id="20000101-010101", topic="周末去哪里吃布丁？", starter="deepseek", max_rounds=2,
                use_memory=True, status="failed", ended="2000-01-01 01:03:13", messages=[
                    dict(speaker="user", text="周末去哪里吃布丁？", round=0),
                    dict(speaker="deepseek", text="不加班，去吃布丁。", round=1),
                    dict(speaker="chatgpt", text="不加班，去吃布丁。", round=2)])
