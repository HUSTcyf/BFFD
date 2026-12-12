"""对话恢复只能绑定已经核对的官网会话。离线测试不使用登录资料、手机或真实记忆。"""
import json
from unittest.mock import patch

import duel
import pc_browser
import runs
from tests.fixtures import LocalCase, legacy


class ResumeTests(LocalCase):
    def setUp(self):
        super().setUp()
        self.record = legacy()
        self.rid = self.record["id"]
        runs._write(self.record)
        self.driver = self.use(patch.object(pc_browser,"BrowserSession")).return_value.__enter__.return_value
        self.driver.restore.return_value = "那给谁留最后一杯布丁？"
        self.driver.threads = {"deepseek":"1"*64,"chatgpt":"2"*64}
        for target in ("memory.build_seed","memory.update_from_summary","memory.refresh_shared",
                       "duel._prepare_phone","runs.start"):
            self.use(patch(target,side_effect=AssertionError(target)))

    def test_sync_repairs_only_the_verified_tail_and_preserves_failed_status(self):
        self.record["messages"][-1]["ts"] = "2000-01-01 01:02:50"
        runs._write(self.record)
        original = (runs.RUNS_DIR / f"{self.rid}.json").read_bytes()
        text = "周末留给自己。"
        self.assertEqual(runs.sync_verified(self.record, text, self.driver.threads), 2)
        saved = runs.get(self.rid)
        self.assertEqual(saved, {**self.record, "threads":self.driver.threads, "messages":[
            *self.record["messages"][:-1], {**self.record["messages"][-1], "text":text, "recovered":True}]})
        self.assertEqual(runs.resume_plan(saved)["turns"],["不加班，去吃布丁。",text])
        self.assertIsNone(runs.sync_verified(saved, "", self.driver.threads))
        backup, = (runs.RUNS_DIR / ".before-resume").glob("*.json")
        self.assertEqual(backup.read_bytes(),original)
        self.assertEqual(json.loads(backup.read_text(encoding="utf8")),self.record)
        self.assertEqual(len(runs.load_all()),1)

    def test_sync_identical_but_verified_response_is_kept(self):
        same = self.record["messages"][1]["text"]
        self.assertEqual(runs.sync_verified(self.record, same, self.driver.threads), 2)
        self.assertEqual(runs.resume_plan(runs.get(self.rid))["turns"], [same,same])

    def test_sync_rejects_missing_malformed_private_and_stale_updates(self):
        for extra, threads in [("",self.driver.threads), ("  ",self.driver.threads),
                               ("真实发言",{}), ("回复",{"deepseek":"bad","chatgpt":"bad"}),
                               ("结论：好。\n〔轮末记忆-D1234〕\n事件|周末|不加班。", self.driver.threads)]:
            with self.subTest(extra=extra), self.assertRaises(ValueError):
                runs.sync_verified(self.record,extra,threads)
        other = {**self.record,"ended":"changed"}
        runs._write(other)
        with self.assertRaises(ValueError):
            runs.sync_verified(self.record,"别写入",self.driver.threads)
        self.assertEqual(runs.get(self.rid),other)
        self.assertFalse((runs.RUNS_DIR / ".before-resume").exists())

    def test_sync_missing_next_answer_uses_other_speaker_without_changing_settings(self):
        self.record.update(mode="browser",status="stopped",max_rounds=5,
                           threads={"deepseek":"1"*64})
        self.record["messages"].pop()
        runs._write(self.record)
        with self.assertRaises(ValueError):
            runs.sync_verified(self.record,"错误",{"deepseek":"a"*64,"chatgpt":"2"*64})
        self.assertEqual(runs.sync_verified(self.record,"来自另一方",self.driver.threads),2)
        saved = runs.get(self.rid)
        self.assertEqual(saved["status"],"stopped")
        self.assertTrue(saved["use_memory"])
        self.assertEqual([m["speaker"] for m in saved["messages"]],["user","deepseek","chatgpt"])
        self.assertEqual(saved["messages"][-1]["text"],"来自另一方")
        self.assertEqual(saved["max_rounds"],5)

    def test_legacy_duplicate_recovered_after_verification_without_new_seed(self):
        self.assertEqual(runs.get(self.rid),self.record)
        closing = duel.Convergence(enabled=True,token="1234")
        self.use(patch.object(duel,"Convergence",return_value=closing))
        first = "结论：留给值班的同事。\n〔建议结束-D1234〕"
        second = "结论：同意。\n〔建议结束-G1234〕"
        self.driver.receive.side_effect = [(s,None,s) for s in (first,second)]
        self.assertTrue(duel.resume(self.rid,10,180,True))
        self.assertEqual(self.driver.restore.call_args.args[0]["turns"],["不加班，去吃布丁。"])
        self.driver.prepare.assert_not_called()
        sends = self.driver.submit.call_args_list
        self.assertEqual([c.args[0] for c in sends],[duel.DEEPSEEK,duel.CHATGPT])
        self.assertIn(self.driver.restore.return_value,sends[0].args[1])
        self.assertIn("〔建议结束-D1234〕",sends[0].args[1])
        self.assertIn("〔建议结束-G1234〕",sends[1].args[1])
        self.assertNotIn("〔建议结束-D1234〕",sends[1].args[1])
        self.assertNotIn("记忆总结",sends[0].args[1])
        r = runs.get(self.rid)
        self.assertEqual((r["status"],r["end_reason"],r["max_rounds"]),("done","converged",10))
        self.assertFalse(r["use_memory"])
        self.assertEqual(r["messages"][:2],self.record["messages"][:2])
        self.assertEqual(r["messages"][2]["text"],self.driver.restore.return_value)
        self.assertEqual([m["round"] for m in r["messages"]],list(range(5)))
        self.assertEqual(len(runs.load_all()),1)
        backup, = (runs.RUNS_DIR / ".before-resume").glob("*.json")
        self.assertEqual(json.loads(backup.read_text(encoding="utf8")),self.record)

    def test_unverified_legacy_tail_never_changes_or_sends(self):
        for result in (pc_browser.BrowserError("官网不匹配"), ""):
            with self.subTest(result=result):
                self.driver.restore.side_effect = [result]
                self.assertFalse(duel.resume(self.rid, 10, 180, True))
                self.driver.submit.assert_not_called()
                self.assertEqual(runs.get(self.rid), self.record)

    def test_limit_includes_old_rounds_and_allows_no_extra_send(self):
        self.assertTrue(duel.resume(self.rid,2,180,True))
        self.driver.submit.assert_not_called()
        self.assertEqual(runs.get(self.rid)["end_reason"],"max_rounds")

    def test_resume_other_starter_keeps_pending_vote(self):
        self.record.update(starter="chatgpt",mode="browser",status="stopped")
        self.record["messages"][1].update(speaker="chatgpt",text="周末有安排。")
        self.record["messages"][2].update(speaker="deepseek",text="结论：不用来。",suggests_end=True)
        runs._write(self.record)
        self.driver.restore.return_value = ""
        self.use(patch.object(duel,"Convergence",return_value=duel.Convergence(token="1234")))
        text = "结论：好。\n〔建议结束-G1234〕"
        self.driver.receive.return_value = (text,None,text)
        self.assertTrue(duel.resume(self.rid,10,180,True))
        self.assertEqual(self.driver.submit.call_count,1)
        self.assertIs(self.driver.submit.call_args.args[0],duel.CHATGPT)
        self.assertIn("对方建议收尾",self.driver.submit.call_args.args[1])
        self.assertEqual(runs.get(self.rid)["end_reason"],"converged")

    def test_relay_failure_retains_newly_read_turn(self):
        self.driver.receive.return_value = ("刚刚完成",None,"刚刚完成")
        self.driver.submit.side_effect = [True,pc_browser.BrowserError("未转发")]
        self.assertFalse(duel.resume(self.rid,10,180,True))
        r = runs.get(self.rid)
        self.assertEqual(r["status"],"failed")
        self.assertEqual(r["messages"][-1]["text"],"刚刚完成")
        self.assertEqual(runs.resume_plan(r)["turns"][-1],"刚刚完成")

    def test_invalid_and_finished_not_resumable(self):
        for extra in (dict(status="done"),dict(status="running"),dict(game="guess_model"),
                      dict(end_reason="converged"),dict(starter="unknown"),dict(messages=[]),
                      dict(messages=self.record["messages"][:1])):
            with self.subTest(extra=extra), self.assertRaises(ValueError):
                runs.resume_plan({**self.record,**extra})
        for bad in ("../"+self.rid, "01020304-000000-extra", "bad", None, 3):
            self.assertIsNone(runs.get(bad))
