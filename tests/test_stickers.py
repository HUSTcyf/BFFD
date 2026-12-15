"""公开表情短句、渲染降级、转发和历史。无需联网或用户账号。"""
import base64
import io
import json
import os
import unittest
from contextlib import redirect_stdout
from unittest.mock import Mock, patch

import duel
import gemini
import pc_browser
import runs
import server
import sticker_art
import stickers
from convergence import Convergence
from tests.fixtures import BrowserCase

PNG = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR" + (500).to_bytes(4,"big")*2 + b"stub"
ACTION = "她抿着嘴装作在核对表格，鳍耳紧贴脑袋。刚要藏起半块饼干，身后的鲸尾却在桌沿翘起来，一串饼干屑从尾尖滑进空杯子。"
SCENE = f"【画面：{ACTION}】"
BODY = "我在核对库存！\n【表情：工作需要】"


class StickerTests(BrowserCase):
    def test_scene_only_in_smart_mode_and_before_private_footer(self):
        rules = Convergence(stickers="gemini", use_memory=True)
        for speaker, feature in [("deepseek", "鲸尾"), ("chatgpt", "龙翼")]:
            prompt = rules.instructions(speaker, first=True, last=False)
            self.assertIn(feature, prompt)
            self.assertIn("表情可选", prompt)
            self.assertIn("60到120字", prompt)
        reply = BODY + "\n\n" + SCENE
        outcome = rules.assess("deepseek", reply + "\n" + rules.marker("deepseek") + "\n事件|时间|睡觉。")
        self.assertEqual((outcome.text, outcome.scene, outcome.summary), (BODY, SCENE, "事件|时间|睡觉。"))
        self.assertTrue(outcome.suggests_end)
        self.assertNotIn(ACTION, rules.next_prompt("chatgpt", "试题", outcome, 2, 4))
        for mode in (True,False):
            local = Convergence(stickers=mode)
            self.assertEqual(local.assess("deepseek",reply).text, reply)
            self.assertNotIn("画面", local.instructions("deepseek", first=True, last=False))
        self.assertEqual(rules.assess("deepseek","~~~\n"+reply).text,"~~~\n"+reply)
        self.assertEqual(rules.assess("deepseek",BODY+SCENE).text, BODY)

    def test_ignore_extra_dialogue_after_closed_scene_but_keep_the_source_for_verification(self):
        raw = BODY + "\n" + SCENE + "\n白龙姐姐：\n这是你说的生产力投资？"
        outcome = Convergence(stickers="gemini").assess("deepseek",raw)
        self.assertEqual(outcome.text, BODY)
        self.assertEqual(stickers.scene_action(outcome.scene), ACTION)
        self.assertEqual(outcome.text + "\n" + outcome.scene, raw)

    def test_smart_round_and_final_generate_from_only_the_acting_role_and_scene(self):
        with patch.object(pc_browser,"BrowserSession") as session, patch.object(stickers,"installed",return_value=True), \
                patch.object(stickers,"render",return_value=PNG) as render, redirect_stdout(io.StringIO()) as output:
            window = session.return_value.__enter__.return_value
            window.threads={"deepseek":"a"*64}
            window.receive.side_effect = [(BODY+"\n"+SCENE+"\n白龙姐姐：代写内容",None,""),
                                          ("当场抓获。\n【表情：少了一块】\n【画面：她抬起空杯，龙翼指向饼干屑。】",None,"")]
            def image(op, **params):
                self.assertEqual((op,params["action"]),("gemini","sticker"))
                live = runs.load_all()[0]
                current = live["messages"][-1]
                self.assertEqual(current["sticker"]["status"],"generating")
                self.assertNotIn("画面", current["text"])
                self.assertNotIn("原题单独标识",params["text"])
                self.assertNotIn("核对库存",params["text"])
                self.assertNotIn("工作需要",params["text"])
                self.assertNotIn("代写内容",params["text"])
                self.assertNotIn("allowDownload",params)
                self.assertEqual(len(params["attachments"]),1)
                role = current["speaker"]
                self.assertIn(sticker_art.ROLES[role][1],params["text"])
                self.assertEqual(params["attachments"][0]["name"],sticker_art.ROLES[role][0])
                return {"status":"image","png":base64.b64encode(PNG).decode()}
            window.request.side_effect=image
            self.assertTrue(duel.run("原题单独标识",duel.DEEPSEEK,duel.CHATGPT,2,False,
                                     auto_converge=False,mode="browser",stickers="gemini"))
            self.assertEqual(window.request.call_count,2)
            self.assertIn(ACTION,window.request.call_args_list[0].kwargs["text"])
            self.assertEqual([c.kwargs for c in render.call_args_list],[{"preview_base":PNG}]*2)
            self.assertEqual(window.submit.call_count,2)
            peer = window.submit.call_args
            self.assertTrue(peer.args[1].endswith(BODY))
            self.assertNotIn(ACTION,peer.args[1])
            self.assertEqual(base64.b64decode(peer.kwargs["attachments"][0]["data"]),PNG)
            rec=runs.load_all()[0]
            self.assertEqual([m["sticker"]["source"] for m in rec["messages"][1:]],["gemini","gemini"])
            self.assertEqual([m["sticker"]["status"] for m in rec["messages"][1:]],["sent","local"])
            self.assertNotIn("peer_pending",rec)
            self.assertNotIn(ACTION,gemini.review_prompt(rec))
            self.assertNotIn(ACTION,output.getvalue())
            self.assertEqual(runs.read_sticker(rec["id"],"2"),PNG)
            window.request.reset_mock()
            window.gemini.return_value={"text":"杯底的饼干屑比嘴硬更有说服力。\n【表情：好耶】"}
            with patch.object(server,"_visible_session",return_value=window):
                server._review_once(rec["id"],[])
            window.request.assert_not_called()
            self.assertEqual(render.call_args.kwargs,{})

    def test_smart_fallback_and_recovery_never_submit_a_second_image_request(self):
        window=Mock()
        window.request.side_effect=pc_browser.BrowserError("本次生图超时")
        rec=runs.start("临时检查","deepseek",4,False,mode="browser")
        rec.update(stickers="gemini",threads={"deepseek":"a"*64})
        runs.add_message(rec,"user",rec["topic"],0)
        runs.add_message(rec,"deepseek",BODY,1,sticker_scene=SCENE)
        with patch.object(stickers,"installed",return_value=True),patch.object(stickers,"render",return_value=PNG) as draw:
            files=stickers.prepare_turn(rec,window,forward=True)
            self.assertEqual(rec["messages"][1]["sticker"]["source"],"template")
            self.assertEqual(len(files),1)
            self.assertNotIn("peer_pending",rec)
            runs.sticker_blocked(rec)
            runs.finish(rec,"failed")
            plan=stickers.resume_plan(rec)
            self.assertTrue(plan["firstOnly"])
            self.assertEqual(plan["scenes"],{"0":SCENE})
            self.assertEqual(plan["turns"],[BODY])
            resumed=runs.reopen(rec,"",rec["threads"],4,True)
            self.assertEqual(stickers.prepare_turn(resumed,window,forward=True),files)
            window.request.assert_called_once()
            draw.assert_called_once_with("deepseek","工作需要")

    def test_stopping_during_image_request_preserves_first_turn_and_reuses_result(self):
        rec=runs.start("临时检查","deepseek",4,False,mode="browser")
        rec.update(stickers="gemini",threads={"deepseek":"a"*64})
        runs.add_message(rec,"user",rec["topic"],0)
        runs.add_message(rec,"deepseek",BODY,1,sticker_scene=SCENE)
        window=Mock()
        window.request.side_effect=KeyboardInterrupt
        with patch.object(stickers,"installed",return_value=True), self.assertRaises(KeyboardInterrupt):
            stickers.prepare_turn(rec,window,forward=True)
        rec=runs.get(rec["id"])
        runs.finish(rec,"stopped")
        self.assertTrue(stickers.resume_plan(rec)["firstOnly"])
        resumed=runs.reopen(rec,"",rec["threads"],4,False)
        with patch.object(stickers,"render",return_value=PNG):
            self.assertEqual(len(stickers.prepare_turn(resumed,window,forward=True)),1)
        window.request.assert_called_once()

    def test_bad_or_missing_scene_uses_only_template_and_skips_quoted_examples(self):
        driver=Mock()
        rules=Convergence(stickers="gemini")
        rec={"id":"20261215-010101","mode":"browser","stickers":"gemini"}
        runs.RUNS_DIR.mkdir(exist_ok=True)
        with patch.object(stickers,"installed",return_value=True),patch.object(stickers,"render",return_value=PNG):
            for suffix in ["","【画面：】","【画面：没结束","【画面：https://example.com】",
                           "【画面："+"长"*201+"】",SCENE+"\n"+SCENE]:
                reply=rules.assess("chatgpt",BODY+"\n"+suffix)
                self.assertEqual(reply.text.rstrip(),BODY)
                meta,files=stickers.prepare(rec,"chatgpt",2,reply.text,forward=True,driver=driver,scene=reply.scene)
                self.assertEqual(meta["source"],"template")
                self.assertEqual(len(files),1)
            for text in ["直接开始验算。", "文字\n> 【表情：示例】\n> "+SCENE, "正文\n"+SCENE]:
                reply=rules.assess("chatgpt",text)
                self.assertEqual(stickers.prepare(rec,"chatgpt",2,reply.text,forward=True,
                                                  driver=driver,scene=reply.scene),({},[]))
        driver.request.assert_not_called()

    def test_manual_stop_in_final_image_can_finish_without_a_web_send(self):
        rec=runs.start("一轮","deepseek",1,False,mode="browser")
        rec.update(stickers="gemini",threads={"deepseek":"a"*64})
        runs.add_message(rec,"user",rec["topic"],0)
        runs.add_message(rec,"deepseek",BODY,1,sticker_scene=SCENE,end_reason="max_rounds")
        runs.set_sticker(rec,{"caption":"工作需要","status":"generating"})
        runs.finish(rec,"stopped")
        self.assertTrue(stickers.resume_plan(rec)["firstOnly"])
        with patch.object(pc_browser,"BrowserSession") as session,patch.object(stickers,"render",return_value=PNG):
            window=session.return_value.__enter__.return_value
            window.threads=rec["threads"]
            window.restore.return_value=""
            self.assertTrue(duel.resume(rec["id"],1,30,False))
            window.request.assert_not_called()
            window.submit.assert_not_called()
            self.assertTrue(window.restore.call_args.args[0]["finishOnly"])
            final=runs.get(rec["id"])
            self.assertEqual(final["status"],"done")
            self.assertEqual(final["messages"][-1]["sticker"]["status"],"local")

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
        self.assertIn("表情可选",prompt)
        self.assertNotIn("每轮都要",prompt)
        self.assertNotIn(vote,prompt)
        self.assertTrue(prompt.endswith(text))
        no_votes = Convergence(enabled=False,stickers=True)
        self.assertIn("【表情：",no_votes.instructions("deepseek", first=True,last=False))
        self.assertNotIn("标记必须",no_votes.instructions("deepseek", first=True,last=False))
        self.assertNotIn("表情",Convergence().instructions("deepseek", first=True,last=False))

    def test_optional_sticker_does_not_draw_or_attach_on_text_only_turn(self):
        with patch.object(stickers, "render") as draw:
            self.assertEqual(stickers.prepare({"stickers":True},"chatgpt",2,"先代入原式。",forward=True), ({},[]))
            draw.assert_not_called()

    def test_role_and_action_are_kept_in_image_prompt(self):
        for role, action in [("chatgpt", "举起茶杯"), ("deepseek", "潜入水面")]:
            text = sticker_art.prompt_for(role, action)
            self.assertIn(sticker_art.ROLES[role][1], text)
            self.assertIn(action, text)
            self.assertIn("半身近景", text)
            self.assertLessEqual(len(text.encode("utf-16-le")) // 2, 1500)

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
        self.assertEqual(set(window.gemini.call_args.kwargs), {"log"})
        self.assertTrue(callable(window.gemini.call_args.kwargs["log"]))
        self.assertEqual(runs.get(record["id"])["review"]["sticker"]["status"],"local")
        self.assertEqual(runs.read_sticker(record["id"],"review"),PNG)

    @unittest.skipUnless(os.environ.get("BFFD_CHROME_TESTS") == "1", "可选本地 Node 渲染")
    def test_real_sticker(self):
        png = stickers.render("deepseek","这也行？")
        self.assertTrue(png and png.startswith(PNG[:24]))
        self.assertLess(len(png),1024*1024)
        base = (stickers.PROGRAM.parent / "stickers" / "whale-base.png").read_bytes()
        self.assertEqual(stickers.render("chatgpt","这也行？",preview_base=base),png)
        self.assertIsNone(stickers.render("chatgpt","这也行？",preview_base=b"bad"))
