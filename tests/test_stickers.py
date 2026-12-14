"""公开表情短句、渲染降级、转发和历史。无需联网或用户账号。"""
import base64
import io
import json
import os
import unittest
from contextlib import redirect_stdout
from unittest.mock import Mock, patch

import duel
import pc_browser
import runs
import server
import stickers
from convergence import Convergence
from tests.fixtures import BrowserCase

PNG = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR" + (500).to_bytes(4,"big")*2 + b"stub"


class StickerTests(BrowserCase):
    def test_parse_only_one_public_caption_after_prose(self):
        self.assertEqual(stickers.caption("好主意！\n【表情：冲呀】"), "冲呀")
        for line in ["【表情：冲呀】", "好主意【表情：冲呀】", "好\n> 【表情：冲呀】",
                     "好\n~~~\n【表情：冲呀】", "好\n【表情：试一试】\n【表情：冲呀】",
                     "好\n【表情：https://】", "好\n【表情：一二三四五六七八九】", "好\n【表情：冲】\n后文"]:
            self.assertFalse(stickers.caption(line), line)

    def test_enabled_prompt_and_summary_order(self):
        closing = Convergence(enabled=True, use_memory=True, stickers=True)
        text = "结论：先睡觉。\n【表情：睡了！】"
        vote = closing.marker("deepseek")
        result = closing.assess("deepseek", text+"\n"+vote+"\n设定|时间|现在是晚上。")
        self.assertTrue(result.suggests_end)
        self.assertEqual(stickers.caption(result.text), "睡了！")
        self.assertNotIn("表情", result.summary)
        prompt = closing.next_prompt("chatgpt", "准备睡觉", result, 2, 4)
        self.assertIn("【表情：", prompt)
        self.assertNotIn(vote,prompt)
        self.assertTrue(prompt.endswith(text))
        no_votes = Convergence(enabled=False,stickers=True)
        self.assertIn("【表情：",no_votes.instructions("deepseek", first=True,last=False))
        self.assertNotIn("标记必须",no_votes.instructions("deepseek", first=True,last=False))
        self.assertNotIn("表情",Convergence().instructions("deepseek", first=True,last=False))

    def conversation(self, *, png=PNG, enabled=True, fail=False):
        with patch.object(pc_browser, "BrowserSession") as session, \
                patch.object(stickers,"render",return_value=png) as render, redirect_stdout(io.StringIO()):
            window = session.return_value.__enter__.return_value
            window.threads = {"deepseek":"a"*64}
            window.submit.side_effect = [True, fail if isinstance(fail,Exception) else
                                         pc_browser.BrowserError("提交结果未知") if fail else True]
            window.receive.side_effect = [("下水啦。\n【表情：冲呀】",None,""),
                                          ("我也来。\n【表情：等等我】",None,"")]
            ok = duel.run("游泳吗？",duel.DEEPSEEK,duel.CHATGPT,2,False,auto_converge=False,
                          mode="browser",stickers=enabled)
            self.assertEqual(ok,not fail)
            return runs.load_all()[0], window.submit.call_args_list, render.call_count

    def test_one_png_on_forward_final_local_history_deleted_together(self):
        record, sends, renders = self.conversation()
        self.assertEqual(renders,2)
        self.assertEqual(len(sends),2)
        self.assertNotIn("attachments",sends[0].kwargs)
        self.assertIn("【表情：", sends[0].args[1])
        self.assertTrue(sends[1].args[1].endswith("【表情：冲呀】"))
        files = sends[1].kwargs["attachments"]
        self.assertEqual(len(files),1)
        self.assertEqual(files[0]["type"],"image/png")
        self.assertEqual(base64.b64decode(files[0]["data"]),PNG)
        self.assertNotIn(files[0]["data"],json.dumps(record))
        self.assertEqual([m["sticker"]["status"] for m in record["messages"][1:]],["sent","local"])
        rid = record["id"]
        self.assertEqual(runs.read_sticker(rid, "1"), PNG)
        self.assertEqual(runs.read_sticker(rid, "2"), PNG)
        self.assertIsNone(runs.read_sticker(rid, "../1"))
        other = runs.RUNS_DIR / (rid+".else.png")
        other.write_bytes(b"keep")
        runs.delete(rid,runs.load_all(with_revision=True)[0]["revision"])
        self.assertEqual(list(runs.RUNS_DIR.iterdir()),[other])

    def test_no_retry_on_upload_failure_and_no_unrequested_effect(self):
        record, sends, _ = self.conversation(fail=True)
        self.assertEqual(record["status"],"failed")
        self.assertEqual(record["messages"][1]["sticker"]["status"],"unconfirmed")
        self.assertNotIn("firstOnly",runs.resume_plan(record))
        self.assertEqual(len(sends),2)
        record, sends, renders = self.conversation(enabled=False)
        self.assertEqual(renders,0)
        self.assertNotIn("sticker",record["messages"][1])
        self.assertNotIn("attachments",sends[1].kwargs)

    def test_blocked_sticker_resumes_on_blank_peer_only_after_explicit_click(self):
        blocked=pc_browser.UploadBlocked("附件入口冲突，未点击发送")
        record,sends,_=self.conversation(fail=blocked)
        self.assertEqual(len(sends),2)
        self.assertEqual(record["messages"][1]["sticker"]["status"],"unsent")
        self.assertNotIn("recovered",record["messages"][1])
        self.assertTrue(record["peer_pending"])
        self.assertTrue(runs.resume_plan(record)["firstOnly"])
        self.assertEqual(record["status"],"failed")
        rid=record["id"]
        self.assertIsNone(runs.sync_verified(record,"",record["threads"]))
        for status in ("sent","unconfirmed","local","text"):
            forged=json.loads(json.dumps(record))
            forged["messages"][1]["sticker"]["status"]=status
            with self.assertRaises(ValueError):
                runs.resume_plan(forged)
        with patch.object(pc_browser,"BrowserSession") as session, patch.object(stickers,"render",return_value=PNG):
            window=session.return_value.__enter__.return_value
            window.threads=record["threads"].copy()
            window.restore.return_value=""
            window.submit.side_effect=[blocked,True]
            def receive(*_):
                window.threads["chatgpt"]="b"*64
                return "收到图了",None,""
            window.receive.side_effect=receive
            self.assertFalse(duel.resume(rid,2,15,False))
            retry=runs.get(rid)
            self.assertNotIn("pending_prompt",retry)
            self.assertTrue(runs.resume_plan(retry)["firstOnly"])
            self.assertTrue(duel.resume(rid,2,15,False))
            self.assertEqual(window.submit.call_count,2)
            for call in window.submit.call_args_list:
                self.assertIs(call.args[0],duel.CHATGPT)
                self.assertTrue(call.args[1].endswith(record["messages"][1]["text"]))
                self.assertEqual(call.kwargs["attachments"],sends[1].kwargs["attachments"])
            done=runs.get(rid)
            self.assertNotIn("peer_pending",done)
            self.assertEqual(done["messages"][1]["sticker"]["status"],"sent")
            self.assertEqual(done["status"],"done")

    def test_unavailable_renderer_keeps_text(self):
        record, sends, _ = self.conversation(png=None)
        self.assertNotIn("attachments",sends[1].kwargs)
        self.assertIn("【表情：冲呀】",sends[1].args[1])
        self.assertEqual(record["messages"][1]["sticker"]["status"],"text")
        with patch("stickers.subprocess.run",side_effect=OSError):
            self.assertIsNone(stickers.render("gemini","呀"))

    def test_only_explicitly_unsent_pair_may_verify_saved_png_and_original_prompt(self):
        record=runs.start("周末去哪？","deepseek",10,False,mode="browser")
        record.update(stickers=True,resumed_from=2,threads={"deepseek":"a"*64,"chatgpt":"b"*64})
        runs.add_message(record,"user",record["topic"],0)
        runs.add_message(record,"deepseek","我想去读书。",1)
        text="我选图书馆。\n【表情：走起】"
        runs.add_message(record,"chatgpt",text,2,sticker={"caption":"走起","status":"unsent"})
        runs.finish(record,"failed")
        self.assertNotIn("stagedSticker",stickers.resume_plan(record))
        self.assertTrue(runs.save_sticker(record["id"],"2",PNG))
        proof=stickers.resume_plan(record)["stagedSticker"]
        self.assertEqual(proof["file"]["name"],"bffd-chatgpt-2.png")
        self.assertEqual(base64.b64decode(proof["file"]["data"]),PNG)
        rules=Convergence(token="1A2B",stickers=True,share_topic=True)
        expected=rules.next_prompt("deepseek",record["topic"],rules.assess("chatgpt",text),3,10,resuming=True)
        self.assertEqual("1A2B".join(proof["parts"]),expected)
        self.assertEqual(runs.get(record["id"]),record)
        for bad in ({"status":"unconfirmed"},{"status":"sent"},{"caption":"换图"},{"missing":True}):
            other=json.loads(json.dumps(record))
            other["messages"][-1]["sticker"].update(bad)
            self.assertNotIn("stagedSticker",stickers.resume_plan(other))
        for diff in ({"mode":"adb"},{"threads":{"deepseek":"a"*64}},{"stickers":False}):
            self.assertNotIn("stagedSticker",stickers.resume_plan(dict(record,**diff)))

    def test_review_is_local_and_does_not_launch_another_ask(self):
        record, _, _ = self.conversation()
        window = Mock()
        window.gemini.return_value = {"text":"这轮游泳比赛里，水花抢了所有镜头。\n【表情：好耶】"}
        with patch.object(server,"_visible_session",return_value=window), patch.object(stickers,"render",return_value=PNG):
            server._review_once(record["id"],[])
        window.gemini.assert_called_once()
        self.assertIn("【表情：",window.gemini.call_args.args[1].split('{"主题"')[0])
        self.assertFalse(window.gemini.call_args.kwargs)
        self.assertEqual(runs.get(record["id"])["review"]["sticker"]["status"],"local")
        self.assertEqual(runs.read_sticker(record["id"],"review"),PNG)

    @unittest.skipUnless(os.environ.get("BFFD_CHROME_TESTS") == "1", "可选本地 Node 渲染")
    def test_real_sticker(self):
        png = stickers.render("deepseek","这也行？")
        self.assertTrue(png and png.startswith(PNG[:24]))
        self.assertLess(len(png),1024*1024)
