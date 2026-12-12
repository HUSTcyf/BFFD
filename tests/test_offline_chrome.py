"""显式开启的断网集成测试，使用本机 Chrome、真实子进程和虚构站点。"""
import io
from copy import deepcopy
import json
import os
import shutil
import time
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch

import config
import duel
import memory
import pc_browser
import runs
import server
from tests.fixtures import BrowserCase, FACTS, LINKS


@unittest.skipUnless(os.environ.get("BFFD_CHROME_TESTS") == "1", "可选断网 Chrome 集成测试")
class OfflineChromeTests(BrowserCase):
    def setUp(self):
        super().setUp()
        config.save({"browser_headless": True})
        self.use(patch.object(pc_browser, "WORKER", pc_browser.ROOT / "browser/test/offline.mjs"))

    def test_launch_failure_does_not_leave_phantom_window(self):
        with pc_browser.BrowserSession(headless=False) as window:
            with self.assertRaisesRegex(pc_browser.BrowserError, "无法启动"):
                window.request("login",site="chatgpt",chrome=str(pc_browser.PROFILE / "missing.exe"),
                               profile=str(pc_browser.PROFILE),headless=False)
            window.proc.wait(timeout=3)
            self.assertFalse(window.active())

    def test_browser_verification_reports_before_ready_without_submitting(self):
        output = io.StringIO()
        links = {**LINKS, "chatgpt": "https://chatgpt.com/c/verify-before-open"}
        with pc_browser.BrowserSession() as session, redirect_stdout(output), patch.dict(os.environ, BFFD_UI_BROWSER="1"):
            self.assertTrue(session.prepare(histories=links))
        events = [json.loads(line.removeprefix(pc_browser.STATE_PREFIX)) for line in output.getvalue().splitlines()
                  if line.startswith(pc_browser.STATE_PREFIX)]
        self.assertIn("verifying", [s["chatgpt"]["status"] for s in events[:-1]])
        self.assertEqual({s["status"] for s in events[-1].values()}, {"ready"})
        self.assertNotIn("verify-before-open", output.getvalue())
        self.assertFalse(runs.load_all())
        self.assertFalse(memory.load_memory())

    def test_both_starters_and_memory(self):
        for a, b in [(duel.DEEPSEEK, duel.CHATGPT), (duel.CHATGPT, duel.DEEPSEEK)]:
            self.assertTrue(duel.run("几点观鸟？", a, b, mode="browser", wait_timeout=8))
            record = runs.load_all()[0]
            self.assertEqual(record["end_reason"], "converged")
            self.assertEqual([m["speaker"] for m in record["messages"]], ["user", a.name.lower(), b.name.lower()])
            self.assertEqual([m["round"] for m in record["messages"]], [0, 1, 2])
            self.assertEqual(record["memory_updates"], {"chatgpt": True, "deepseek": True})
            self.assertNotRegex(json.dumps(record, ensure_ascii=False), "[〔|]")

    def prepare_panel(self):
        root = self.root
        for file in ["pc_browser.py", "duel.py", "config.py", "runs.py", "memory.py", "convergence.py", "game.py"]:
            shutil.copyfile(pc_browser.ROOT / file, root / file)
        self.use(patch.object(server, "ROOT", root))
        config.save({"mode": "browser", "browser_headless": False, "wait_timeout": 8})
        # Never invoke the standalone, online login shortcut in this offline test.
        self.use(patch.object(pc_browser, "open_login", side_effect=AssertionError("standalone")))

    def run_job(self, argv, *, resume_id="", review=False):
        result = server.start_job(argv, "离线验收", mode="browser", resume_id=resume_id, review=review)
        self.assertTrue(result["ok"], result)
        deadline = time.monotonic() + (38 if review else 25)
        while not server._job["finished"] or server.job_state()["running"]:
            if time.monotonic() >= deadline:
                server.stop_job()
                self.fail(server.job_state()["log"])
            time.sleep(.05)
        state = server.job_state()
        self.assertEqual(state["exit"], 0, state["log"])
        return state["log"]

    def test_recovered_second_vote_finishes_without_a_third_send(self):
        self.prepare_panel()
        self.run_job(["duel.py","几点观鸟？","10","deepseek","browser","converge"])
        original = runs.load_all()[0]
        self.assertEqual(original["end_reason"],"converged")
        missing = {**original,"status":"failed","end_reason":"","messages":original["messages"][:2],
                   "threads":{"deepseek":original["threads"]["deepseek"]}}
        for sync in (False, True):
            with self.subTest(sync=sync):
                runs._write(missing)
                rid = original["id"]
                if sync:
                    selection = {"id":rid,"ended":missing["ended"],"messages":2}
                    self.assertEqual(server.sync_history(selection),({"ok":True,"recovered":2},200))
                    self.assertTrue(runs.get(rid)["messages"][-1]["suggests_end"])
                    self.assertEqual(runs.get(rid)["status"],"failed")
                log = self.run_job(["duel.py","--resume",rid,"browser","10","converge"], resume_id=rid)
                done = runs.get(rid)
                self.assertEqual(done["end_reason"],"converged")
                self.assertEqual(len(done["messages"]),3)
                self.assertTrue(done["messages"][-1]["recovered"])
                self.assertTrue(done["messages"][-1]["suggests_end"])
                self.assertEqual(done["messages"][-1]["text"],original["messages"][-1]["text"])
                self.assertFalse(any("[wait]" in line for line in log))

    def test_check_is_read_only_then_start_clears_restored_draft(self):
        self.prepare_panel()

        def play(topic):
            return self.run_job(["duel.py", topic, "4", "deepseek", "browser", "no-memory", "converge"])

        play("断网回填测试")
        first, = runs.load_all()
        for _ in range(2):
            sites = server.browser_action("check",{})["sites"]
            self.assertEqual(sites["deepseek"]["status"],"ready")
            self.assertEqual(sites["chatgpt"]["status"],"draft")
            self.assertNotIn("断网回填测试",str(sites))
            self.assertEqual(runs.load_all(),[first])
        log = play("新问题")
        self.assertEqual(sum("已清空" in line for line in log),1)
        self.assertNotIn("断网回填测试",str(log))
        second, old = runs.load_all()
        self.assertEqual(first,old)
        self.assertEqual((second["topic"],second["end_reason"]),("新问题","converged"))
        self.assertEqual([m["round"] for m in second["messages"]],[0,1,2])

    def test_legacy_resume_across_real_pipes_reuses_pair_and_original_file(self):
        self.prepare_panel()
        config.save({"max_rounds":4,"use_memory":True,"gemini_review":True})
        self.run_job(["duel.py", "周末去哪里吃布丁？", "2", "deepseek", "browser", "no-memory", "no-converge"])
        owner = server._browser_window.proc
        source = runs.load_all()[0]
        old = deepcopy(source)
        old.update(id="20000101-010101",status="failed",use_memory=True,end_reason="")
        old.pop("mode")
        old.pop("threads")
        old["messages"][2]["text"] = old["messages"][1]["text"]
        runs._write(old)
        selection = {"id":old["id"], "ended":old["ended"], "messages":3}
        self.assertEqual(server.sync_history(selection), ({"ok":True, "recovered":2},200))
        corrected = runs.get(old["id"])
        self.assertEqual(corrected["status"],"failed")
        self.assertEqual(corrected["messages"][2]["text"],source["messages"][2]["text"])
        self.assertEqual(corrected["messages"][2]["ts"],old["messages"][2]["ts"])
        self.assertEqual(server.sync_history(selection), ({"ok":True, "recovered":None},200))
        self.assertEqual(runs.get(old["id"]),corrected)
        self.assertEqual(len(list((runs.RUNS_DIR / ".before-resume").glob("*.json"))),1)
        self.assertIs(server._browser_window.proc,owner)
        self.assertFalse(server._busy())
        self.run_job(["duel.py", "--resume", old["id"], "browser", "4", "converge"], resume_id=old["id"])
        r = runs.get(old["id"])
        self.assertEqual(r["messages"][2]["text"],source["messages"][2]["text"])
        self.assertTrue(r["messages"][2]["recovered"])
        self.assertEqual([m["speaker"] for m in r["messages"]],["user","deepseek","chatgpt","deepseek","chatgpt"])
        self.assertEqual(r["status"],"done")
        self.assertEqual(r["threads"],source["threads"])
        self.assertEqual(len(runs.load_all()),2)
        self.assertFalse(r["use_memory"])
        self.assertNotIn("review",r)
        self.assertFalse(memory.load_memory())
        self.assertIs(server._browser_window.proc,owner)
        self.assertIsNone(owner.poll())

    def test_verified_panel_reuses_chrome_for_five_rounds_and_memory_init(self):
        self.prepare_panel()
        self.assertTrue(server.browser_action("login", {"site": "chatgpt"})["ok"])
        self.assertTrue(server.browser_action("login", {"site": "deepseek"})["ok"])
        owner = server._browser_window.proc
        for _ in range(2):
            check = server.browser_action("check", {})
            self.assertEqual({s["status"] for s in check["sites"].values()}, {"ready"})
            self.assertIsNone(owner.poll())
        self.assertFalse(runs.load_all())

        def task(argv):
            log = self.run_job(argv)
            self.assertIsNone(owner.poll())
            self.assertIs(server._browser_window.proc, owner)
            self.assertNotIn("verify-before-open", "\n".join(log))

        task(["duel.py", "长文", "5", "chatgpt", "browser", "no-memory", "no-converge"])
        record = runs.load_all()[0]
        self.assertEqual((record["status"], len(record["messages"])), ("done", 6))
        self.assertEqual(record["end_reason"], "max_rounds")
        self.assertFalse(memory.load_memory())
        self.assertEqual(record["messages"][1]["text"], "白鹭🌊 & <字面量>\n" * 1800 + "完卷")
        task(["pc_browser.py", "init", "https://chatgpt.com/c/verify-before-open", LINKS["deepseek"]])
        mem = memory.load_memory()
        self.assertEqual([len(mem[k]["facts"]) for k in ("chatgpt", "deepseek", "shared")], [2, 2, 1])
        self.assertTrue(server.browser_action("close", {})["ok"])
        self.assertIsNotNone(owner.poll())
        self.assertFalse(server.full_state()["browser"]["window_open"])

    def test_topic_blind_game_and_final_review_use_separate_profiles(self):
        self.prepare_panel()
        result, status = server.gemini_action("check", {})
        self.assertEqual((status, result["site"]["status"]), (200, "ready"))
        memory.save_facts("chatgpt", "甲", memory.parse_facts(FACTS))
        memory.save_facts("deepseek", "乙", memory.parse_facts(FACTS))
        before = memory.load_memory()
        preview = server.gemini_action("preview", {})[0]["choices"]
        result, status = server.gemini_action("topics", {
            "use_memory": True, "web_search": True,
            "selected": {site: [v[0]["id"]] for site, v in preview.items()},
        })
        self.assertEqual((status,len(result["topics"]),len(result["sources"])), (200,2,1))
        self.assertFalse(runs.load_all())
        self.assertIsNone(server._browser_window)
        self.run_job(["duel.py", "不得泄露", "4", "deepseek", "browser", "guess-model"], review=True)
        record = runs.load_all()[0]
        self.assertEqual(record["status"], "done", server.job_state()["log"])
        self.assertEqual(record["result"]["correct"], {"chatgpt":True,"deepseek":True})
        self.assertEqual(record["review"]["status"],"done")
        self.assertEqual(len(record["messages"]), 5)
        self.assertEqual(before,memory.load_memory())
        self.assertNotEqual(server._browser_window.proc.pid, server._cat["window"].proc.pid)
        self.assertEqual(server.gemini_action("close", {})[1], 200)
        self.assertTrue(server._browser_window.active())

    def test_stop_releases_visible_window_during_generation(self):
        self.prepare_panel()
        self.assertTrue(server.browser_action("login", {"site": "deepseek"})["ok"])
        owner = server._browser_window.proc
        argv = ["duel.py", "等待停止", "2", "deepseek", "browser", "no-memory", "no-converge"]
        self.assertTrue(server.start_job(argv, "中途停止", mode="browser")["ok"])
        try:
            deadline = time.monotonic() + 15
            while time.monotonic() < deadline:
                state = server.job_state()
                if not state["running"] or "[wait]" in "\n".join(state["log"]):
                    break
                time.sleep(.1)
            self.assertIn("[wait]", "\n".join(state["log"]))
            self.assertFalse(server.browser_action("close", {})["ok"])
            self.assertTrue(server.stop_job()["ok"])
            self.assertIsNotNone(owner.poll())
            self.assertFalse(server.full_state()["browser"]["window_open"])
            self.assertEqual(runs.load_all()[0]["status"], "stopped")
        finally:
            if server.job_state()["running"]:
                server.stop_job()

    def test_manual_window_close_releases_driver(self):
        # Simulate the user closing the last Chrome window outside the control panel.
        root = self.root
        worker = root / "close.mjs"
        worker.write_text(
            f'import {{startWorker}} from "{(pc_browser.ROOT / "browser/worker.mjs").as_uri()}";\n'
            f'import {{offline}} from "{pc_browser.WORKER.as_uri()}";\n'
            'await startWorker(async ctx => {await offline(ctx); setTimeout(()=>ctx.close(), 2500);});',
            encoding="utf-8",
        )
        with patch.object(pc_browser, "WORKER", worker), pc_browser.BrowserSession() as window:
            self.assertEqual(window.inspect()["chatgpt"]["status"], "ready")
            window.proc.wait(timeout=9)
            self.assertFalse(window.active())
