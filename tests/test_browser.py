"""PC 驱动和本地 HTTP 接口。默认离线，BFFD_CHROME_TESTS=1 可在本机运行断网 Chrome。"""
import http.client
import base64
import hashlib
import io
import json
import os
import subprocess
import sys
import threading
from contextlib import closing, redirect_stdout
from pathlib import Path
from unittest.mock import MagicMock, Mock, patch

import config
import duel
import memory
import pc_browser
import runs
import server
from tests.fixtures import BrowserCase, FACTS, LINKS, READY, legacy


class BrowserTests(BrowserCase):
    def test_citations_are_bounded_to_original_number_with_http_source(self):
        text = "🐟-4 参考11"
        valid = ["cite",2,4,"https://example.org/article?x=1&y=2","网页标题"]
        plain = ["cite",7,9,"",""]
        message = {"text":text}
        runs.attach_layout(message, [valid, plain, ["cite",5,7,"https://wrong.test/",""],
                          ["cite",2,4,"javascript:alert(1)",""], ["cite",2,4,"https://x@bad.test/",""],
                          ["cite",2,4,"https://bad.test:99999",""], ["cite",2,4,"","虚假标题"],
                          ["cite",2,4,"https://bad.test/","长"*161], ["cite",2,4,[],None],
                          ["cite",1,4,"https://bad.test/",""]], [])
        self.assertEqual(message, {"text":text,"layout":[valid,plain]})
        self.assertFalse(runs._resolved_layout(message) <= runs._resolved_layout({"layout":[plain]}))

    def test_formula_ranges_use_utf16_and_must_stay_inside_the_actual_formula(self):
        text = "🐟Y=X⊕UY=X\\oplus U"
        end = len(text.encode("utf-16-le"))//2
        message = {"text":text}
        valid = ["math",2,end,7,end]
        runs.attach_layout(message,[valid, ["math",2,end,0,end], ["math-block",2,end,7,end+1],
                                    ["math",2,end,7,7], ["math",2,end,"tex",end],
                                    ["math",2,end,7,"<b>"], ["math",2,end,True,end]],[])
        self.assertEqual(message,{"text":text,"layout":[valid]})

    def test_echo_pins_only_the_validated_id_before_read_timeout(self):
        record = runs.start("题目", "chatgpt", 2, False, mode="browser")
        runs.add_message(record,"user","题目",0)
        key = hashlib.sha256(LINKS["chatgpt"].encode()).hexdigest()
        window = pc_browser.BrowserSession()
        window.on_thread = lambda *args: runs.save_thread(record,*args)
        window.writer = io.StringIO()
        window.reader = io.StringIO(''.join(json.dumps(line)+"\n" for line in [
            {"progress":{"stage":"previous","thread":"b"*64,"threadId":"wrong"}},
            {"progress":{"stage":"response","thread":key,"threadId":"unknown"}},
            {"progress":{"stage":"actions","thread":key,"threadId":"abc-123"}},
            {"ok":False,"error":"超时"}]))
        out = io.StringIO()
        with redirect_stdout(out), self.assertRaises(pc_browser.BrowserError):
            window.receive(duel.CHATGPT,duel.DEEPSEEK,30,"题目",None,2)
        self.assertEqual(runs.get(record["id"])["thread_ids"], {"chatgpt":"abc-123"})
        self.assertEqual(record["threads"], {"chatgpt":key})
        self.assertNotIn("abc-123",out.getvalue())
        self.assertEqual(len(record["messages"]),1)

    def test_read_progress_is_fixed_metadata_and_cannot_consume_the_answer(self):
        window=pc_browser.BrowserSession()
        window.writer=io.StringIO()
        window.reader=io.StringIO(''.join(json.dumps(line)+"\n" for line in [
            {"progress":{"stage":"previous","hidden":True,"followed":True,"text":"私密文字"}},
            {"progress":{"stage":"emptyList","hidden":True,"hasThread":True,"threadId":"私密地址"}},
            {"progress":{"stage":"rebound","hidden":False,"hasThread":True}},
            {"progress":{"stage":"未知私密状态"}},{"progress":{"stage":"busy"}},
            {"ok":True,"text":"最终内容","thread":"a"*64}]))
        out=io.StringIO()
        with redirect_stdout(out):
            result=window.receive(duel.CHATGPT,duel.DEEPSEEK,30,"",None,3)
        self.assertEqual(result,("最终内容",None,"最终内容"))
        self.assertEqual(window.threads,{"chatgpt":"a"*64})
        self.assertTrue(json.loads(window.writer.getvalue())["reportStage"])
        self.assertIn("后台",out.getvalue())
        self.assertIn("定位到底部",out.getvalue())
        self.assertRegex(out.getvalue(),r"后台 · \d+\.\ds · 已有会话地址 · 消息列表为空")
        self.assertIn("重新定位原会话",out.getvalue())
        self.assertIn("官网正在生成",out.getvalue())
        self.assertNotIn("私密",out.getvalue())
        self.assertNotIn("最终内容",out.getvalue())

    def test_pinned_relay_losing_click_receipt_needs_a_new_reply_before_resume(self):
        record = runs.start("主题","deepseek",5,False,mode="browser")
        record["threads"] = {"deepseek":"a"*64, "chatgpt":"b"*64}
        runs.add_message(record,"user","主题",0)
        runs.add_message(record,"deepseek","第一条",1)
        runs.add_message(record,"chatgpt","第二条",2)
        window = pc_browser.BrowserSession()
        window.writer=io.StringIO()
        window.reader=io.StringIO('{"progress":{"stage":"submitting"}}'+"\n")
        prompt = "本轮原始提示只留摘要"
        with self.assertRaises(pc_browser.BrowserError):
            duel._forward_reply(window,record,duel.DEEPSEEK,prompt,[])
        # Even an abrupt exit must leave the marker in the last disk snapshot.
        saved=runs.get(record["id"])
        self.assertEqual(saved.get("pending_prompt"),hashlib.sha256(prompt.encode()).hexdigest())
        self.assertTrue(json.loads(window.writer.getvalue())["reportSubmit"])
        self.assertNotIn(prompt,json.dumps(saved,ensure_ascii=False))
        runs.finish(saved,"failed")
        with self.assertRaisesRegex(ValueError,"不会自动重发"):
            runs.reopen(saved,"",record["threads"],5,False)
        self.assertEqual(runs.sync_verified(saved,"完整的第三条",record["threads"]),3)
        self.assertNotIn("pending_prompt",runs.get(record["id"]))

    def test_only_explicit_upload_block_for_this_send_is_definitely_unsent(self):
        window = pc_browser.BrowserSession()
        for op,files,flag,known in [("send",True,True,True),("send",True,"true",False),
                                    ("send",True,None,False),("send",False,True,False),("read",True,True,False)]:
            window.writer=io.StringIO()
            window.reader=io.StringIO(json.dumps({"ok":False,"error":"未点击发送","uploadBlocked":flag})+"\n")
            with self.assertRaises(pc_browser.BrowserError) as error:
                window.request(op,attachments=[{}] if files else [])
            self.assertEqual(isinstance(error.exception,pc_browser.UploadBlocked),known)

    def test_attachment_confirmation_only_logs_counts_after_click(self):
        output = io.StringIO()
        window = pc_browser.BrowserSession()
        with patch.object(window,"request",return_value={"ok":True,"uploaded":2}), redirect_stdout(output):
            window.submit(duel.CHATGPT,"私有正文",attachments=[{"name":"私有文件名.pdf"}])
        self.assertIn("ChatGPT",output.getvalue())
        self.assertIn("2 个附件",output.getvalue())
        self.assertNotIn("私有",output.getvalue())

    def test_user_upload_byte_limits(self):
        file = {"name":"文档.bin","type":"application/octet-stream","data":"AA=="}
        def sized(n):
            return dict(file,data=base64.b64encode(bytes(n)).decode("ascii"))
        maximum = 12*1024*1024
        self.assertTrue(pc_browser.checked_files([sized(maximum)]))
        for files in [[sized(maximum+1)],[sized(maximum),dict(file,name="extra")],
                      [dict(file,name="坏\udfff")],[dict(file,data="AB==")]]:
            with self.assertRaisesRegex(ValueError,"附件"):
                pc_browser.checked_files(files)

    def test_only_starting_a_new_run_can_request_draft_cleanup(self):
        browser = pc_browser.BrowserSession()
        with patch.object(browser, "request", return_value={"sites":READY}) as wire, \
                patch.dict(os.environ, BFFD_UI_BROWSER="1"), redirect_stdout(io.StringIO()):
            browser.inspect()
            browser.prepare()
            browser.prepare(histories=LINKS)
            browser.prepare(duel.DEEPSEEK,duel.CHATGPT)
            browser.prepare(duel.CHATGPT,duel.DEEPSEEK)
            with patch.dict(os.environ, BFFD_UI_BROWSER="0"):
                browser.prepare(duel.DEEPSEEK,duel.CHATGPT)
        self.assertEqual([call.kwargs["newRun"] for call in wire.call_args_list],
                         [False,False,False,True,True,False])

    def test_finished_task_releases_only_its_own_log_pipe(self):
        for shared in (True, False):
            with self.subTest(shared=shared):
                output = {"stdout":subprocess.DEVNULL, "stderr":subprocess.PIPE} if shared else {
                    "stdout":subprocess.PIPE, "stderr":subprocess.STDOUT}
                with subprocess.Popen([sys.executable,"-c","import sys; print('finished', file=sys.stderr)"],
                                      text=True, encoding="utf-8", **output) as proc:
                    log = []
                    server._reader(proc,log)
                    self.assertEqual(log,["finished"])
                    self.assertTrue((proc.stderr if shared else proc.stdout).closed)

    def test_pc_cli_and_phone_override(self):
        for extra, expected in [([], "browser"), (["adb"], "adb")]:
            with patch.object(sys, "argv", ["duel.py", "主题", *extra]), patch.object(duel, "run") as run:
                duel.main()
                self.assertEqual(run.call_args.kwargs["mode"], expected)
        self.assertEqual(config.get("mode"), "browser")

    def test_legacy_and_validation(self):
        config.CONFIG_FILE.write_text('{"max_rounds": 8}', encoding="utf-8")
        self.assertEqual(config.get("mode"), "adb")
        self.assertFalse(config.save({"browser_headless": True})["browser_headless"])
        for invalid in [{"mode": "chrome"}, {"mode": False}, {"browser_headless": 1}]:
            with self.assertRaises(ValueError):
                config.save(invalid)
        self.assertEqual(config.get("max_rounds"), 8)

    def test_commands_do_not_forward_chrome_profile_or_launch_flags(self):
        browser = pc_browser.BrowserSession()
        with patch.object(browser, "request", return_value={"sites": READY}) as wire:
            browser.login("chatgpt")
            browser.inspect()
            browser.gemini("check")
        for call in wire.call_args_list:
            self.assertFalse({"profile", "chrome", "headless"}.intersection(call.kwargs))

    def test_gemini_timeout_is_per_request(self):
        # 旧配置只有双方的等待时间，Gemini 仍应有自己的默认值。
        config.CONFIG_FILE.write_text('{"wait_timeout": 90}', encoding="utf-8")
        browser = pc_browser.BrowserSession()
        with patch.object(browser, "request") as request:
            for seconds in (300, 30, 600, 900):
                if seconds != 300:
                    config.save({"gemini_timeout": seconds})
                browser.gemini("ask", "虚构点评")
                args = request.call_args.kwargs
                self.assertEqual(args["timeout"], seconds)
                self.assertGreater(args["budget"], seconds)
            browser.gemini("check")
            self.assertLess(request.call_args.kwargs["budget"], 300)
        self.assertEqual(config.get("wait_timeout"), 90)

    def test_gemini_timeout_validation(self):
        config.save({"gemini_timeout": 540})
        for bad in (29, 901, False, 3.5, "600", None):
            with self.subTest(value=bad), self.assertRaises(ValueError):
                config.save({"gemini_timeout": bad})
        self.assertEqual(config.get("gemini_timeout"), 540)

    def test_non_provider_urls_cannot_be_opened(self):
        for bad in [None, 42, "http://chatgpt.com/c/abc", "https://chatgpt.com:9000/c/abc",
                    "https://chatgpt.com@host.test/c/abc", "https://example.org/c/abc",
                    "https://chatgpt.com/share/abc", "https://chatgpt.com/c/..", LINKS["deepseek"]]:
            with self.subTest(url=bad), self.assertRaises(ValueError):
                pc_browser.history_url("chatgpt", bad)
        self.assertEqual(pc_browser.checked_histories({k: v + "/?private=1#frag" for k, v in LINKS.items()}), LINKS)

    def test_disconnected_login_and_history_use_paired_tab_selection(self):
        with patch.object(pc_browser, "BrowserSession") as sessions, patch.object(pc_browser, "_launch") as launch:
            window = sessions.return_value.__enter__.return_value
            for site in ("deepseek", "chatgpt", "gemini"):
                pc_browser.open_login(site)
                window.login.assert_called_with(site)
            self.assertRaises(ValueError, pc_browser.open_login, "https://example.org")
            pc_browser.open_thread(None, "chatgpt", "original")
            window.connect.assert_called_once()
            window.request.assert_called_once_with("viewThread", site="chatgpt", id="original")
            launch.assert_not_called()

    def test_extensions_setup_opens_local_instructions_in_the_shared_profile(self):
        with patch.object(pc_browser, "chrome_path", return_value="chrome"), \
                patch.object(pc_browser.subprocess, "Popen") as popen:
            pc_browser.open_login("extensions")
            argv = popen.call_args.args[0]
            self.assertIn("--user-data-dir=" + str(pc_browser.PROFILE), argv)
            self.assertEqual(argv[-1], (pc_browser.ROOT / "browser/install.html").as_uri())
            self.assertTrue((pc_browser.ROOT / "browser/install.html").is_file())

    def test_preflight_stops_before_seed_or_send(self):
        for status, message in [("login", "请登录"), ("draft", "有未发送的文字")]:
            blocked = {**READY, "chatgpt": {"status": status, "message": message}}
            out = io.StringIO()
            with self.subTest(status=status), patch.object(pc_browser.BrowserSession, "__enter__", lambda s: s), \
                    patch.object(pc_browser.BrowserSession, "inspect", return_value=blocked), \
                    patch.object(pc_browser.BrowserSession, "submit") as send, \
                    patch.object(memory, "build_seed") as seed, redirect_stdout(out):
                self.assertFalse(duel.run("测试", duel.DEEPSEEK, duel.CHATGPT, mode="browser"))
                send.assert_not_called()
                seed.assert_not_called()
                rec = runs.load_all()[0]
                self.assertEqual((rec["mode"], rec["status"], len(rec["messages"])), ("browser", "failed", 1))
                self.assertEqual(rec["preflight_blocked"], {"chatgpt": message})
                self.assertIn("ChatGPT · " + message, out.getvalue())
                self.assertIn("未发送任何消息", out.getvalue())
                if status == "draft":
                    self.assertIn("普通 Chrome", out.getvalue())
                    self.assertNotIn("检查连接", out.getvalue())

    def test_failed_first_send_is_not_an_unsent_preflight(self):
        with patch.object(pc_browser, "BrowserSession") as session:
            driver = session.return_value.__enter__.return_value
            driver.submit.side_effect = pc_browser.BrowserError("发送结果不明")
            self.assertFalse(duel.run("测试", duel.DEEPSEEK, duel.CHATGPT, use_memory=False, mode="browser"))
        self.assertNotIn("preflight_blocked", runs.load_all()[0])
        driver.submit.assert_called_once()

    def test_first_timeout_keeps_only_a_digest_of_the_actual_opening_prompt(self):
        seed = "【角色】只有测试才能看到\n\n【本轮主题】猫？\n\n请基于以上记忆，接着这个主题聊。"
        with patch.object(pc_browser,"BrowserSession") as session,patch.object(memory,"build_seed",return_value=seed):
            driver = session.return_value.__enter__.return_value
            driver.receive.side_effect = pc_browser.BrowserError("读取超时")
            self.assertFalse(duel.run("猫？",duel.DEEPSEEK,duel.CHATGPT,mode="browser",auto_converge=False))
        record, = runs.load_all()
        expected = hashlib.sha256("【角色】只有测试才能看到【本轮主题】猫?请基于以上记忆,接着这个主题聊。".encode()).hexdigest()
        self.assertEqual(runs.resume_plan(record)["pendingPrompt"],expected)
        self.assertNotIn("只有测试才能看到",str(record))
        runs.sync_verified(record,"首轮",{"deepseek":"a"*64})
        self.assertNotIn("pending_prompt",runs.get(record["id"]))

    def test_init_does_not_overwrite_on_partial_extraction(self):
        with patch.object(pc_browser, "BrowserSession") as session, patch.object(memory, "save_facts") as save:
            driver = session.return_value.__enter__.return_value
            driver.request.side_effect = [{}, {"text": FACTS}, {}, {"text": "无有效结果"}]
            with self.assertRaises(pc_browser.BrowserError):
                pc_browser.init_memory(LINKS, 10)
            save.assert_not_called()

    def test_memory_cli_never_falls_back_to_phone(self):
        for cmd in ("init", "extract"):
            with patch.object(sys, "argv", ["memory.py", cmd]), self.assertRaises(SystemExit):
                memory.main()
        with patch.object(sys, "argv", ["memory.py", "init", LINKS["chatgpt"], LINKS["deepseek"]]), \
                patch.object(pc_browser, "init_memory") as init:
            memory.main()
            init.assert_called_once_with(LINKS, 180)


class BrowserServerTests(BrowserCase):
    def setUp(self):
        super().setUp()
        httpd = server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        self.addCleanup(httpd.server_close)
        self.addCleanup(httpd.shutdown)
        self.port = httpd.server_port
        threading.Thread(target=httpd.serve_forever, args=(.02,), daemon=True).start()

    def call(self, path, payload=None, *, expected=200, **headers):
        with closing(http.client.HTTPConnection("127.0.0.1", self.port, timeout=4)) as conn:
            body = json.dumps(payload) if payload is not None else None
            conn.request("POST" if body else "GET", path, body, {"Content-Type": "application/json", **headers})
            response = conn.getresponse()
            data = json.loads(response.read())
            self.assertEqual(response.status, expected, (path, data))
            return data

    def test_local_render_route_and_explicit_opt_in(self):
        with patch.object(server,"start_job",return_value={"ok":True}) as start:
            self.call("/api/start",{"topic":"清早", "stickers":True})
            self.assertIn("stickers",start.call_args.args[0])
            self.call("/api/start",{"topic":"清早", "stickers":"gemini"})
            self.assertIn("smart-stickers",start.call_args.args[0])
            self.assertNotIn("stickers",start.call_args.args[0])
            self.call("/api/start",{"topic":"清早","stickers":"yes"},expected=400)
            self.call("/api/start",{"game":"guess_model","stickers":"gemini"},expected=400)
            self.call("/api/start",{"topic":"清早"})
            self.assertNotIn("stickers",start.call_args.args[0])
            self.call("/api/start",{"topic":"清早","stickers":1},expected=400)
            self.call("/api/start",{"game":"guess_model","stickers":True},expected=400)
        body = {"speaker":"gemini","caption":"早安"}
        self.call("/api/stickers/render",{**body,"path":"file"},expected=400)
        self.call("/api/stickers/render",{**body,"caption":"无效\n"},expected=400)
        with patch("stickers.render",return_value=None):
            self.call("/api/stickers/render",body,expected=503)
        png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR" + (500).to_bytes(4,"big")*2 + b"mock"
        rid = runs.start("早安","deepseek",1,False)["id"]
        self.assertTrue(runs.save_sticker(rid,"1",png))
        with patch("stickers.render",return_value=png):
            for url, payload in [("/api/stickers/render",body),(f"/api/runs/{rid}/stickers/1.png",None)]:
                with closing(http.client.HTTPConnection("127.0.0.1",self.port,timeout=4)) as conn:
                    conn.request("POST" if payload else "GET",url,json.dumps(payload) if payload else None,
                                 {"Content-Type":"application/json"})
                    resp = conn.getresponse()
                    self.assertEqual(resp.getheader("Content-Type"), "image/png")
                    self.assertEqual(resp.read(),png)
        self.call(f"/api/runs/{rid}/stickers/2.png",expected=404)

    def test_files_private_for_starter_or_explicit_both(self):
        file = {"name": "计划.pdf", "type": "application/pdf", "data": "JVBERgAB/w=="}
        payload = {"topic":"聊聊计划", "starter":"deepseek", "attachments":[file]}
        with patch.object(server, "start_job", return_value={"ok":True}) as start:
            self.call("/api/start", payload)
            self.assertEqual(start.call_args.kwargs["attachments"], [file])
            self.assertEqual(start.call_args.kwargs["recipients"], ["deepseek"])
            self.assertNotIn(file["name"], str(start.call_args.args))
            self.assertNotIn(file["data"], str(start.call_args.args))
            self.call("/api/start", {**payload,"attachment_scope":"both"})
            self.assertCountEqual(start.call_args.kwargs["recipients"], ["chatgpt", "deepseek"])
            config.save({"starter":"chatgpt"})
            self.call("/api/start", payload, expected=400)
            self.assertNotIn("attachments", self.call("/api/state")["config"])

    def test_invalid_uploads_never_reach_the_worker_or_config(self):
        file = {"name":"私密.txt", "type":"text/plain", "data":"AQID"}
        with patch.object(server,"start_job") as start, patch.object(server,"_visible_session") as session:
            for files in [None, "file", [file]*6, [file,file], [dict(file,path="test")],
                          [dict(file,name="../私密")], [dict(file,data="AQID=")], [dict(file,type="\n")]]:
                payload = {"topic":"测试", "starter":"deepseek", "attachments":files}
                self.call("/api/start",payload,expected=400)
                self.call("/api/gemini/topics",payload,expected=400)
            payload = {"topic":"测试", "starter":"deepseek", "attachments":[file]}
            for extra in ({"attachment_scope":"all"},{"game":"guess_model"}):
                self.call("/api/start",{**payload,**extra},expected=400)
            self.call("/api/config",payload,expected=400)
            self.assertNotIn("attachments",config.load())
            config.save({"mode":"adb"})
            self.call("/api/start",payload,expected=400)
            self.call("/api/gemini/topics",payload,expected=400)
            start.assert_not_called()
            session.assert_not_called()

    def test_state_and_control_without_phone(self):
        self.assertIsNone(self.call("/api/state")["device"])
        with patch.object(pc_browser, "BrowserSession") as session, patch.object(pc_browser, "open_login"):
            window = session.return_value.__enter__.return_value
            window.inspect.return_value = READY
            self.call("/api/browser/login", {"site": "chatgpt"})
            self.call("/api/browser/login", {"site": "other"}, expected=400)
            self.assertEqual(self.call("/api/browser/check", {})["sites"], READY)
            state = self.call("/api/state")["browser"]
            self.assertEqual(state["sites"], READY)
            self.assertTrue(state["window_open"])
            self.call("/api/browser/close", {})
            self.assertFalse(self.call("/api/state")["browser"]["window_open"])
        with patch.object(server, "start_job", return_value={"ok": True}) as start:
            self.call("/api/start", {"topic": "周日见"})
            self.assertIn("browser", start.call_args.args[0])
            self.assertEqual(start.call_args.kwargs["mode"], "browser")
            self.call("/api/memory/init", {"histories": LINKS})
            self.assertEqual(start.call_args.args[0], ["pc_browser.py", "init", LINKS["chatgpt"], LINKS["deepseek"]])
            self.assertEqual(start.call_args.kwargs["mode"], "browser")

    def test_three_sites_share_the_same_connection_and_stay_open_after_login(self):
        with patch.object(pc_browser, "BrowserSession") as session, patch.object(pc_browser, "open_login"):
            window = session.return_value.__enter__.return_value
            window.inspect.return_value = READY
            window.gemini.return_value = {"site":READY["chatgpt"]}
            for path, body in [("/api/browser/login", {"site":"chatgpt"}),
                               ("/api/browser/login", {"site":"deepseek"}), ("/api/gemini/login", {})]:
                self.assertTrue(self.call(path, body)["ok"])
            self.assertEqual(self.call("/api/browser/check", {})["sites"], READY)
            self.assertEqual(self.call("/api/gemini/check", {})["site"]["status"], "ready")
            self.assertEqual(session.call_count, 1)
            self.assertEqual(self.call("/api/state")["browser"]["driver"], "extension")
            self.call("/api/browser/close", {})
            self.assertFalse(self.call("/api/state")["gemini"]["window_open"])
            window.__exit__.assert_called_once()

    def test_disconnected_start_has_no_record_or_fallback_worker(self):
        with patch.object(server, "_visible_session", side_effect=AssertionError("unpaired")):
            result = self.call("/api/start", {"topic":"未连接不要发送"})
            self.assertFalse(result["ok"])
            self.assertIn("扩展", result["error"])
            self.assertFalse(self.call("/api/state")["job"]["running"])
            self.assertEqual(runs.load_all(), [])

    def make_history(self, status="failed", rid="20261213-000001-000001"):
        r = {"id":rid, "topic":"同题", "mode":"browser", "started":"2026-12-13 00:00:01",
             "ended":"2026-12-13 00:00:11", "status":status, "starter":"deepseek",
             "messages":[{"round":0, "speaker":"user", "text":"同题"}]}
        runs._write(r, strict=True)
        public = next(x for x in self.call("/api/state")["runs"] if x["id"] == rid)
        return r, {"id":rid, "revision":public["revision"]}

    def test_single_history_get_rejects_extra_path_components(self):
        record, _ = self.make_history()
        rid = record["id"]
        self.assertEqual(self.call("/api/runs/" + rid), record)
        self.call("/api/runs/other/" + rid, expected=404)

    def test_prune_keeps_unrelated_files_active_and_just_resumed_records(self):
        current, _ = self.make_history("running", "20261210-000001")
        other, _ = self.make_history("running", "20261210-000002")
        old, _ = self.make_history("done", "20261210-000003")
        recent, _ = self.make_history("stopped", "20261210-000004")
        foreign = runs.RUNS_DIR / "000-backup.json"
        foreign.write_bytes(b"{}")
        with patch.object(runs, "KEEP", 2):
            runs.finish(current, "done")
        self.assertTrue(foreign.is_file())
        self.assertEqual(runs.get(other["id"]), other)
        self.assertEqual(runs.get(current["id"]), current)
        self.assertEqual(runs.get(recent["id"]), recent)
        self.assertIsNone(runs.get(old["id"]))

    def test_delete_one_local_history_by_revision_and_detach_only_its_log(self):
        first, body = self.make_history()
        other, other_body = self.make_history("done", "20000101-010101")
        saved = runs._path(other["id"]).read_bytes()
        backup = runs.RUNS_DIR / ".before-resume" / (first["id"] + "-old.json")
        backup.parent.mkdir()
        backup.write_bytes(b"keep")
        marker = memory.MEMORY_DIR / "keep.txt"
        marker.parent.mkdir(exist_ok=True)
        marker.write_bytes(b"keep")
        with patch.dict(server._job,record_id=other["id"],log=["另一局"],run_id="另一局"), \
                patch.object(server,"_visible_session",side_effect=AssertionError("不能打开网页")), \
                patch.object(server,"start_job",side_effect=AssertionError("不能发起任务")):
            self.assertEqual(self.call("/api/runs/delete", body), {"ok": True})
            self.assertEqual(server.job_state()["log"], ["另一局"])
            self.assertIsNone(runs.get(first["id"]))
            self.call("/api/runs/" + first["id"], expected=404)
            self.call("/api/runs/delete", body, expected=404)
            self.assertEqual(runs._path(other["id"]).read_bytes(), saved)
            self.call("/api/runs/delete", other_body)
            self.assertEqual(server.job_state()["log"], [])
            self.assertFalse(server.job_state()["record_id"])
            self.assertFalse(server.job_state()["label"])
        self.assertEqual(runs.load_all(),[])
        self.assertEqual(marker.read_bytes(),b"keep")
        self.assertEqual(backup.read_bytes(),b"keep")

    def test_delete_rejects_invalid_target_changed_record_and_active_job(self):
        record, body = self.make_history("stopped")
        api = "/api/runs/delete"
        for payload in ({}, {"id":record["id"]}, {**body,"id":"../20261213-000001"},
                        {**body,"id":42}, {**body,"path":"arbitrary"}, {**body,"revision":123}):
            self.call(api, payload, expected=400)
        self.call(api, body,Origin="https://invalid.test", expected=403)
        for patching in [patch.object(server,"_checking",True),
                         patch.dict(server._job,record_id=record["id"],proc=Mock(poll=lambda:None)),
                         patch.dict(server._job,record_id=record["id"],review=True)]:
            with patching:
                self.call(api, body, expected=409)
        self.assertEqual(runs.get(record["id"]),record)
        record["review"] = {"status":"done","text":"刚更新的点评"}
        runs._write(record)
        self.call(api, body, expected=409)
        self.assertEqual(runs.get(record["id"]),record)
        live, current = self.make_history("running")
        self.call(api, current, expected=409)
        self.assertEqual(runs.get(live["id"]),live)

    def test_delete_disk_failure_does_not_reset_log_or_remove_record(self):
        record,body = self.make_history()
        with patch.dict(server._job, record_id=record["id"],log=["保留"]), \
                patch.object(Path,"unlink",side_effect=PermissionError("private path")):
            reply = self.call("/api/runs/delete", body, expected=500)
            self.assertFalse(reply["ok"])
            self.assertNotIn("private path",str(reply))
            self.assertEqual(server.job_state()["log"],["保留"])
        self.assertEqual(runs.get(record["id"]),record)

    def legacy_selection(self):
        rec = legacy()
        runs._write(rec, strict=True)
        return rec, {"id": rec["id"], "ended": rec["ended"], "messages": 3}

    def test_archive_reuses_pinned_ids_and_only_updates_visuals(self):
        record = runs.start("题目","chatgpt",1,False,mode="browser")
        record["threads"] = {"chatgpt":hashlib.sha256(LINKS["chatgpt"].encode()).hexdigest()}
        runs.add_message(record,"user","题目",0)
        runs.add_message(record,"chatgpt","核对🌊",1,end_reason="max_rounds")
        runs.finish(record,"done")
        window = Mock()
        window.request.return_value = {
            "supported":True, "threadIds":{"chatgpt":"abc-123","gemini":"unrelated","deepseek":"other"},
            "displays":{"chatgpt":[{"index":0,"layout":[["strong",0,4],["script",0,2]],"text":"不应写入"}]}}
        def request():
            r = self.call("/api/state")["runs"][0]
            return {"id":r["id"],"revision":r["revision"]}
        with patch.object(server,"_browser_window",window):
            original = request()
            self.call("/api/runs/refresh",{**original,"threadIds":{}},expected=400)
            self.call("/api/runs/open",{**original,"site":"chatgpt"},expected=400)
            window.request.assert_not_called()
            result = self.call("/api/runs/refresh",original)
            self.assertEqual((result["matched"],result["updated"],result["linked"]),(1,1,1))
            self.assertEqual(window.request.call_args.args, ("archive",))
            saved = runs.get(record["id"])
            self.assertEqual(saved.pop("thread_ids"), {"chatgpt":"abc-123"})
            self.assertEqual(saved["messages"][1].pop("layout"), [["strong",0,4]])
            self.assertEqual(saved, record)
            self.call("/api/runs/open",{**original,"site":"chatgpt"},expected=400)
            self.call("/api/runs/open",{**request(),"site":"chatgpt"})
            window.request.assert_called_with("viewThread",site="chatgpt",id="abc-123")
            window.submit.assert_not_called()

    def test_sync_api_uses_local_record_without_starting_or_sending(self):
        rec, body = self.legacy_selection()
        config.save({"browser_headless":False,"use_memory":True,"gemini_review":True})
        before = config.load()
        self.call("/api/runs/sync", body, expected=409)
        window = Mock()
        window.sync.return_value = {"extra":"补回的回复","threads":{"deepseek":"1"*64,"chatgpt":"2"*64}}
        with patch.object(server,"_browser_window",window), \
                patch.object(server,"start_job",side_effect=AssertionError("任务不应启动")):
            for update in [{"id":"../fake"},{"ended":"bad"},{"messages":2},{"extra":"伪造的回复"}]:
                self.call("/api/runs/sync", {**body,**update}, expected=400)
            with patch.object(server,"_checking",True):
                self.call("/api/runs/sync", body, expected=409)
            window.sync.assert_not_called()
            self.assertEqual(self.call("/api/runs/sync", body), {"ok": True, "recovered": 2})
            window.sync.assert_called_once_with(runs.resume_plan(rec))
            self.assertEqual(self.call("/api/state")["runs"][0]["messages"][2]["text"], "补回的回复")
            window.submit.assert_not_called()
            window.restore.assert_not_called()
            self.assertFalse(server._checking)
            self.assertEqual(before,config.load())

    def test_sync_error_never_overwrites_record_or_blocks_later_tasks(self):
        rec, body = self.legacy_selection()
        window = Mock()
        window.sync.side_effect = pc_browser.BrowserError("内容不匹配")
        with patch.object(server,"_browser_window",window):
            reply = self.call("/api/runs/sync", body, expected=400)
            self.assertIn("不匹配",reply["error"])
            self.assertFalse(server._checking)
            self.assertEqual(runs.get(rec["id"]),rec)
            self.assertFalse(server._busy())

    def test_first_turn_api_previews_before_resume_and_only_accepts_a_local_thread_hint(self):
        record = {**legacy(), "mode":"browser","messages":legacy()["messages"][:1]}
        runs._write(record)
        select = {"id":record["id"],"ended":record["ended"],"messages":1}
        body = {**select,"mode":"browser","auto_converge":True,"max_rounds":config.get("max_rounds")}
        window = Mock()
        link = LINKS["deepseek"]
        key = hashlib.sha256(link.encode()).hexdigest()
        with patch.object(server,"_browser_window",window),patch.object(server,"start_job",return_value={"ok":True}) as job:
            self.call("/api/resume",body,expected=400)
            for update in ({"extra":"伪造的回复"},{"threads":{"deepseek":key}},{"first_url":LINKS["chatgpt"]},
                           {"first_url":"https://chat.deepseek.com/share/fake"},{"first_url":None}):
                self.call("/api/runs/sync",{**select,**update},expected=400)
            window.sync.assert_not_called()
            job.assert_not_called()
            selected = {**select,"first_url":link+"?private=redacted#fragment"}
            window.sync.return_value = {"extra":"答复","threads":{"deepseek":"a"*64}}
            self.call("/api/runs/sync",selected,expected=400)
            self.assertEqual(runs.get(record["id"]),record)
            window.sync.return_value = {"extra":"答复","threads":{"deepseek":key},"threadIds":{"deepseek":"test_2"}}
            self.assertEqual(self.call("/api/runs/sync",selected),{"ok":True,"recovered":1})
            plan = window.sync.call_args.args[0]
            self.assertEqual(plan["threads"],{"deepseek":key})
            self.assertEqual(plan["turns"],[])
            self.assertTrue(plan["firstOnly"])
            saved = runs.get(record["id"])
            self.assertTrue(saved["peer_pending"])
            self.assertEqual(runs.resume_plan(saved)["threadIds"],{"deepseek":"test_2"})
            self.assertNotIn(link,str((plan,saved)))
            self.assertNotIn("redacted",str((plan,saved)))
            self.call("/api/runs/sync",{**selected,"messages":2},expected=400)
            self.call("/api/resume",body,expected=400)
            job.assert_not_called()
            self.assertTrue(self.call("/api/resume",{**body,"messages":2})["ok"])
            self.assertEqual(job.call_args.kwargs["resume_id"],record["id"])
            self.assertFalse(job.call_args.kwargs.get("review"))
            window.submit.assert_not_called()

    def test_resume_requires_displayed_review_choice_and_uses_it_for_this_job(self):
        rec, body = self.legacy_selection()
        body.update(mode="browser", max_rounds=5, auto_converge=True)
        with patch.object(server,"_browser_window",Mock()), \
                patch.object(server,"start_job",return_value={"ok":True}) as job:
            for enabled in (True, False):
                config.save({"gemini_review":enabled})
                stale = [{"gemini_review":not enabled},{"gemini_review":int(enabled)}]
                if enabled:
                    stale.append({})  # 旧页面明确承诺恢复不发点评，不能悄悄改变行为。
                for update in stale:
                    error = self.call("/api/resume",{**body,**update},expected=400)
                    self.assertIn("点评",error["error"])
                job.assert_not_called()
                self.call("/api/resume",{**body,"gemini_review":enabled})
                self.assertEqual(job.call_args.kwargs["resume_id"],rec["id"])
                self.assertIs(job.call_args.kwargs["review"],enabled)
                job.reset_mock()

    def test_resume_api_requires_active_visible_original_window_and_current_record(self):
        rec, body = self.legacy_selection()
        config.save({"max_rounds":10,"auto_converge":True,"use_memory":True,"gemini_review":True})
        body.update(mode="browser", max_rounds=10, auto_converge=True, gemini_review=True)
        with patch.object(server,"start_job",return_value={"ok":True}) as job:
            self.call("/api/resume", body, expected=409)
            with patch.object(server,"_browser_window", Mock()):
                for patch_data in ({"id":"../fake"},{"id":"bad"},{"messages":2},{"mode":"adb"},
                                   {"max_rounds":11},{"auto_converge":False},{"ended":"changed"}):
                    self.call("/api/resume", {**body,**patch_data}, expected=400)
                job.assert_not_called()
                self.assertTrue(self.call("/api/resume", body)["ok"])
                args = job.call_args
                self.assertEqual(args.args[0],["duel.py","--resume",rec["id"],"browser","10","converge"])
                self.assertEqual(args.kwargs["resume_id"],rec["id"])
                self.assertTrue(args.kwargs["review"])
                self.assertTrue(config.get("gemini_review"))
                self.assertTrue(config.get("use_memory"))
                rec["status"] = "done"
                runs._write(rec)
                self.call("/api/resume", body, expected=400)
                self.assertEqual(job.call_count,1)

    def test_resume_cannot_launch_new_browser_and_tracks_original_id(self):
        with patch.object(server,"_visible_session",side_effect=AssertionError("new session")), \
                patch.object(pc_browser,"setup_problem",return_value=""), \
                patch.object(server.subprocess,"Popen") as popen, patch.object(server,"_reader"):
            kw = dict(mode="browser",resume_id="20000101-010101")
            self.assertFalse(server.start_job(["duel.py"],"恢复",**kw)["ok"])
            popen.assert_not_called()
            with patch.object(server,"_browser_window",Mock()):
                self.assertTrue(server.start_job(["duel.py"],"恢复",**kw)["ok"])
            self.assertEqual(server._job["record_id"],kw["resume_id"])
            self.assertEqual(popen.call_args.kwargs["env"]["BFFD_RUN_ID"],kw["resume_id"])
            self.assertFalse(server._job["review"])

    def test_gemini_is_optional_and_only_builds_drafts(self):
        self.assertFalse(config.get("gemini_review"))
        with patch.object(server, "start_job") as start, patch.object(pc_browser, "BrowserSession") as session:
            window = session.return_value.__enter__.return_value
            window.gemini.return_value = {"site": {"status": "ready", "message": "测试"}}
            self.assertEqual(self.call("/api/gemini/check", {})["site"]["status"], "ready")
            self.assertIs(server._browser_window, window)
            self.assertEqual(self.call("/api/state")["browser"]["sites"], {})
            window.gemini.return_value = {"text": "题目｜假如影子要请假，路灯可以帮忙打卡吗？"}
            body = {"web_search": False, "use_memory": False}
            out = self.call("/api/gemini/topics", body)
            self.assertEqual(len(out["topics"]), 1)
            self.call("/api/gemini/topics", body, expected=429)
            self.assertEqual(window.gemini.call_count, 2)
            self.assertFalse(start.called)
            self.assertEqual(runs.load_all(), [])
            self.call("/api/gemini/close", {})
            self.assertTrue(self.call("/api/state")["gemini"]["window_open"])

    def test_editable_topic_shares_rules_without_changing_rounds_or_default_memory(self):
        with patch.object(server, "start_job", return_value={"ok":True}) as start:
            self.call("/api/start", {"topic":"吃掉星期三", "share_topic":True, "use_memory":False})
            args = start.call_args.args[0]
            self.assertIn("share-topic",args)
            self.assertNotIn("guess-model",args)
            self.assertIn("no-memory",args)
            self.assertEqual(args[1:3],["吃掉星期三","5"])
            self.assertTrue(config.get("use_memory"))

    def test_stale_page_cannot_enable_review_via_start(self):
        with patch.object(server, "start_job", return_value={"ok":True}) as start:
            for on in (True, False):
                config.save({"gemini_review":on})
                self.call("/api/start", {"topic":"盲盒", "gemini_review":not on}, expected=400)
                start.assert_not_called()
                self.call("/api/start", {"topic":"盲盒","gemini_review":on})
                self.assertIs(start.call_args.kwargs['review'],on)
                start.reset_mock()

    def test_before_pairing_login_opens_just_the_requested_site(self):
        with patch.object(pc_browser, "open_login") as login, patch.object(pc_browser, "BrowserSession") as session:
            self.call("/api/browser/login", {"site":"other"}, expected=400)
            self.call("/api/browser/login", {"site":"chatgpt"})
            self.call("/api/gemini/login", {})
            self.assertEqual([call.args[0] for call in login.call_args_list],["chatgpt","gemini"])
            self.call("/api/gemini/ask", {"text":"任意内容"}, expected=404)
            session.assert_not_called()
            self.assertFalse(self.call("/api/state")["browser"]["window_open"])

    def test_untrusted_pairing_addresses_never_reach_chrome(self):
        for url in ("https://example.org/", "http://127.0.0.1:1234/bffd-connect#short",
                    "http://127.0.0.1:1234/other#" + "a"*64, "http://localhost:1234/bffd-connect#" + "a"*64):
            with self.subTest(url=url), patch.object(pc_browser,"_launch",side_effect=AssertionError):
                window = pc_browser.BrowserSession()
                window.reader = io.StringIO(json.dumps({"connect":url})+"\n")
                window.writer = io.StringIO()
                with self.assertRaises(pc_browser.BrowserError):
                    window.connect()

    def test_blind_game_is_explicit_and_overrides_private_settings(self):
        with patch.object(server, "start_job", return_value={"ok":True}) as start:
            for bad in [{"game":"other"}, {"game":"guess_model","exchanges":True}, {"game":"guess_model","exchanges":0}]:
                self.call("/api/start", bad, expected=400)
            start.assert_not_called()
            self.call("/api/start", {"game":"guess_model","topic":"不要泄露", "exchanges":2})
            argv = start.call_args.args[0]
            self.assertNotIn("不要泄露", argv)
            for arg in ("6", "no-memory", "no-converge", "guess-model"):
                self.assertIn(arg, argv)
            self.assertTrue(config.get("use_memory"))
            self.assertTrue(config.get("auto_converge"))

    def test_review_runs_once_only_after_success_and_never_erases_conversation(self):
        for status, fail in [("stopped", False), ("failed", False), ("done", True), ("done", False)]:
            with self.subTest(status=status,fail=fail), patch.object(pc_browser, "BrowserSession") as session:
                record = runs.start("给影子批假", "chatgpt", 1, False, mode="browser")
                runs.add_message(record,"chatgpt","路灯来代班。",1,end_reason="max_rounds")
                runs.finish(record,status)
                proc = Mock(stdout=io.StringIO(),returncode=0 if status == "done" else 1)
                window = session.return_value.__enter__.return_value
                window.gemini.return_value = {"text":"最妙的地方，是路灯居然也要打卡上班。","threadId":"review_2"}
                if fail:
                    window.gemini.side_effect = pc_browser.BrowserError("测试错误")
                with patch.dict(server._job,proc=proc, mode="browser",record_id=record["id"],
                                review=True,stopped=status=="stopped"):
                    server._reader(proc,server._job["log"])
                    server._reader(proc,server._job["log"])
                self.assertEqual(window.gemini.call_count,int(status=="done"))
                saved = runs.load_all()[0]
                self.assertEqual(saved["status"],status)
                self.assertEqual(saved["messages"],record["messages"])
                self.assertEqual(saved.get("thread_ids"), {"gemini":"review_2"} if status=="done" and not fail else None)
                if status == "done":
                    self.assertEqual(saved["review"]["status"],"failed" if fail else "done")
                else:
                    self.assertNotIn("review",saved)
                server._close_window()

    def test_bad_history_and_stale_mode_blocked(self):
        with patch.object(server, "start_job") as start:
            for payload in [{}, {"histories": {"chatgpt": LINKS["chatgpt"]}},
                            {"mode": "adb", "histories": LINKS}, {"histories": {**LINKS, "deepseek": "标题"}}]:
                self.call("/api/memory/init", payload, expected=400)
            start.assert_not_called()

    def test_connection_check_exposes_verification_until_final_state(self):
        waiting = {**READY, "chatgpt": {"status": "verifying", "message": "等待验证"}}
        observed = []

        def inspect(*, progress=None):
            if progress:
                progress(waiting)
            observed.append(self.call("/api/state")["browser"])
            return READY

        with patch.object(server, "_visible_session") as session:
            session.return_value.inspect.side_effect = inspect
            self.call("/api/browser/check", {})
        self.assertTrue(observed[0]["checking"])
        self.assertEqual(observed[0]["sites"], waiting)
        after = self.call("/api/state")["browser"]
        self.assertFalse(after["checking"])
        self.assertEqual(after["sites"], READY)

    def test_later_window_close_cannot_erase_completed_check_response(self):
        expected = {key: {"status": "ready", "message": "已就绪"} for key in LINKS}
        with patch.object(pc_browser, "BrowserSession") as session:
            session.return_value.__enter__.return_value.inspect.return_value = expected.copy()
            result = server.browser_action("check", {})
            server.browser_action("close", {})
        self.assertEqual(result["sites"], expected)
        self.assertEqual(server._browser_sites, {})

    def test_browser_events_stay_out_of_logs_and_crash_clears_pending_checks(self):
        waiting = {**READY, "chatgpt": {"status": "verifying", "message": "等待验证"}}
        for code, sites in [(0, READY), (1, waiting)]:
            record, _ = self.make_history("running" if code else "done")
            proc = Mock(stdout=[pc_browser.STATE_PREFIX + json.dumps(sites), "对话开始\n"], returncode=code)
            log = []
            proc.poll.return_value = code  # 已退出，但日志和最终历史还未处理
            with patch.dict(server._job, mode="browser", proc=proc, record_id=record["id"]):
                self.assertTrue(server.job_state()["running"])
                self.assertTrue(server._busy())
                server._reader(proc, log)
                self.assertFalse(server.job_state()["running"])
                self.assertFalse(server._busy())
            self.assertEqual(log, ["对话开始"])
            self.assertEqual(server._browser_sites, {} if code else READY)
            self.assertEqual(runs.get(record["id"])["status"], "failed" if code else "done")

    def test_wrong_origin_and_host_blocked(self):
        self.call("/api/state", Origin="https://other.invalid", expected=403)
        self.call("/api/state", Host="other.invalid", expected=403)
        self.call("/api/browser/login", {"site": "chatgpt"}, Origin="null", expected=403)
        self.call("/.bffd-browser/Default/Cookies", expected=404)

    def test_concurrent_operations_are_excluded(self):
        with patch.object(server, "_checking", True):
            self.call("/api/config", {"mode": "adb"}, expected=409)
            self.assertFalse(self.call("/api/start", {"topic": "重入"})["ok"])
            self.assertFalse(self.call("/api/browser/login", {"site": "chatgpt"})["ok"])
            self.assertFalse(self.call("/api/browser/check", {})["ok"])
            self.assertFalse(self.call("/api/browser/close", {})["ok"])
        self.assertEqual(config.get("mode"), "browser")

    def test_no_ime_during_start_stop(self):
        config.save({"browser_headless": True})
        proc = Mock()
        proc.poll.return_value = None
        with patch.object(server, "_browser_window", MagicMock()), patch.object(pc_browser, "setup_problem", return_value=""), \
                patch.object(server.subprocess, "Popen", return_value=proc), patch.object(server, "_reader"):
            self.assertTrue(server.start_job(["duel.py", "测试", "browser"], "测试", mode="browser")["ok"])
            self.assertEqual(server._job["original_ime"], "")
            self.call("/api/config", {"mode":"adb"}, expected=409)
            self.assertTrue(server.stop_job()["ok"])
            proc.terminate.assert_called_once()
