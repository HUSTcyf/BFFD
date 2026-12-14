"""显式开启的断网集成测试，使用本机 Chrome、真实子进程和虚构站点。"""
import io
from copy import deepcopy
import json
import os
import shutil
import subprocess
import threading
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
        self.use(patch.object(pc_browser, "WORKER", pc_browser.ROOT / "browser/test/offline.mjs"))

    def test_launch_failure_does_not_leave_phantom_window(self):
        with patch.dict(os.environ, BFFD_CHROME=str(self.root / "missing.exe")), \
                patch.object(pc_browser, "setup_problem", return_value=""), pc_browser.BrowserSession() as window:
            with self.assertRaisesRegex(pc_browser.BrowserError, "无法启动"):
                window.login("chatgpt")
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
        for file in ["pc_browser.py", "duel.py", "config.py", "runs.py", "memory.py", "convergence.py", "game.py",
                     "stickers.py"]:
            shutil.copyfile(pc_browser.ROOT / file, root / file)
        self.use(patch.object(server, "ROOT", root))
        config.save({"mode": "browser", "wait_timeout": 8, "gemini_timeout": 30})
        # Never invoke the standalone, online login shortcut in this offline test.
        self.use(patch.object(pc_browser, "open_login", side_effect=AssertionError("standalone")))
        server._visible_session()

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

    def test_both_files_stickers_and_review_across_real_pipes(self):
        self.use(patch.dict(os.environ,BFFD_TEST_UPLOADS="1"))
        self.prepare_panel()
        # The isolated child uses the installed local renderer, but its history stays in the test folder.
        with (self.root / "stickers.py").open("a",encoding="utf-8") as f:
            f.write(f"\nPROGRAM=Path({str(pc_browser.ROOT / 'browser/stickers.mjs')!r})\n")
        file = {"name":"仅用于验收的材料.pdf","type":"application/pdf","data":"JVBERgAB/w=="}
        config.save(dict(max_rounds=3, use_memory=False, auto_converge=False, gemini_review=True))
        with server.ThreadingHTTPServer(("127.0.0.1",0),server.Handler) as panel:
            threading.Thread(target=panel.serve_forever,args=(.05,),daemon=True).start()
            try:
                check = subprocess.run(["node",str(pc_browser.ROOT / "browser/test/panel-upload.mjs"),
                                        str(panel.server_port)],capture_output=True,timeout=70)
            finally:
                panel.shutdown()
        log = server.job_state()["log"]
        self.assertEqual(check.returncode,0,(check.stderr.decode("utf-8","replace"),log))
        record, = runs.load_all()
        self.assertEqual([m["text"].splitlines()[0] for m in record["messages"][1:]],
                         ["附件 1 个，表情 0 个","附件 2 个，表情 1 个","附件 1 个，表情 1 个"])
        self.assertEqual([m["sticker"]["status"] for m in record["messages"][1:]],["sent","sent","local"])
        self.assertEqual(record["review"]["sticker"]["status"],"local")
        for slot in ["1","2","3","review"]:
            self.assertTrue(runs.read_sticker(record["id"],slot))
        self.assertFalse(memory.load_memory())
        saved = json.dumps([server.full_state(),record,log],ensure_ascii=False)
        for item in (file["name"],file["data"],"iVBORw0K"):
            self.assertNotIn(item,saved)
        data, status = server.gemini_action("topics",{"attachments":[file],"use_memory":False,"web_search":True})
        self.assertEqual(status,200)
        self.assertTrue(data["topics"])
        self.assertNotIn(file["name"],str(data))
        # Round 2 remains paired on the sites. Recover the 3rd and resume with its PNG only.
        missing = {**record, "messages":record["messages"][:3],"end_reason":"","status":"failed"}
        missing.pop("review")
        runs._write(missing)
        rid = record["id"]
        self.run_job(["duel.py","--resume",rid,"browser","4","no-converge"],resume_id=rid)
        resumed = runs.get(rid)
        self.assertTrue(resumed["messages"][3]["recovered"])
        self.assertEqual(resumed["messages"][4]["text"].splitlines()[0],"附件 1 个，表情 1 个")
        self.assertEqual(resumed["messages"][4]["sticker"]["status"],"local")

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
                log = self.run_job(["duel.py","--resume",rid,"browser","10","converge"],
                                   resume_id=rid,review=sync)
                done = runs.get(rid)
                self.assertEqual(done["end_reason"],"converged")
                self.assertEqual(len(done["messages"]),3)
                self.assertTrue(done["messages"][-1]["recovered"])
                self.assertTrue(done["messages"][-1]["suggests_end"])
                self.assertEqual(done["messages"][-1]["text"],original["messages"][-1]["text"])
                self.assertFalse(any("[wait]" in line for line in log))
                self.assertEqual("review" in done, sync)
                if sync:
                    self.assertEqual(done["review"]["status"],"done")

    def test_first_timeout_sync_then_real_child_continues_without_reseeding(self):
        self.prepare_panel()
        config.save({"max_rounds":4,"use_memory":True,"gemini_review":True})
        owner = server._browser_window
        topic = "这是什么样的小猫？"
        prompt = "【说话风格】简短\n\n【本轮主题】"+topic+"\n\n请基于以上记忆，接着这个主题聊。"
        prompt += "\n\n"+duel.Convergence(use_memory=True, token="A142").instructions(
            "deepseek",first=True,last=False)
        self.assertTrue(owner.prepare(duel.DEEPSEEK,duel.CHATGPT))
        owner.submit(duel.DEEPSEEK,prompt,first=True)
        with self.assertRaises(pc_browser.BrowserError):
            owner.request("read",site="deepseek",timeout=.03)
        time.sleep(.65)
        record = runs.start(topic,"deepseek",4,True,mode="browser")
        runs.add_message(record,"user",topic,0)
        runs.finish(record,"failed")
        rid = record["id"]
        sel = dict(id=rid,ended=record["ended"],messages=1)
        self.assertEqual(server.sync_history(sel),({"ok":True,"recovered":1},200))
        preview = runs.get(rid)
        self.assertTrue(preview["peer_pending"])
        self.assertTrue(preview["messages"][1]["suggests_end"])
        self.assertTrue(preview["messages"][1]["recovered"])
        self.assertEqual(preview["messages"][1]["text"],"结论：周日九点集合。带上纸。")
        self.assertEqual(server.sync_history({**sel,"messages":2}),({"ok":True,"recovered":None},200))
        self.assertFalse(server.job_state()["running"])
        log = self.run_job(["duel.py","--resume",rid,"browser","4","no-converge"],resume_id=rid,review=True)
        result, = runs.load_all()
        self.assertEqual((result["id"], result["status"],result["end_reason"]),(rid,"done","max_rounds"))
        self.assertEqual(result["messages"][:2],preview["messages"])
        self.assertEqual([m["text"] for m in result["messages"][2:]],
                         ["第1条完整回复，来自ChatGPT","第2条完整回复，来自DeepSeek","第2条完整回复，来自ChatGPT"])
        self.assertEqual(set(result["threads"]),{"deepseek","chatgpt"})
        self.assertNotIn("peer_pending",result)
        self.assertEqual(result["review"]["status"],"done")
        self.assertEqual(sum("点评已保存" in line for line in log),1)
        self.assertFalse(any("不发起点评" in line for line in log))
        self.assertFalse(memory.load_memory())
        self.assertIs(server._browser_window,owner)
        self.assertNotRegex(json.dumps(result,ensure_ascii=False),r"说话风格|〔|\|")
        backups = sorted((runs.RUNS_DIR/".before-resume").glob("*.json"))
        self.assertEqual([json.loads(b.read_text(encoding="utf8")) for b in backups],[record,preview])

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

    def test_topic_blind_game_and_final_review_reuse_the_worker(self):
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
        owner = server._browser_window.proc
        self.run_job(["duel.py", "不得泄露", "4", "deepseek", "browser", "guess-model"], review=True)
        record = runs.load_all()[0]
        self.assertEqual(record["status"], "done", server.job_state()["log"])
        self.assertEqual(record["result"]["correct"], {"chatgpt":True,"deepseek":True})
        self.assertEqual(record["review"]["status"],"done")
        self.assertEqual(len(record["messages"]), 5)
        self.assertEqual(before,memory.load_memory())
        self.assertIs(server._browser_window.proc, owner)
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
            f'import {{startWorker}} from "{(pc_browser.ROOT / "browser/test/worker.mjs").as_uri()}";\n'
            f'import {{offline}} from "{pc_browser.WORKER.as_uri()}";\n'
            'await startWorker(async ctx => {await offline(ctx); setTimeout(()=>ctx.close(), 2500);});',
            encoding="utf-8",
        )
        with patch.object(pc_browser, "WORKER", worker), pc_browser.BrowserSession() as window:
            self.assertEqual(window.inspect()["chatgpt"]["status"], "ready")
            window.proc.wait(timeout=9)
            self.assertFalse(window.active())
