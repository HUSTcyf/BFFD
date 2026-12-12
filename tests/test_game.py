"""匿名对局只用虚构发言，浏览器和手机都不联网。"""
from tests.fixtures import LocalCase
from unittest.mock import patch

import duel
import game
import memory
import pc_browser
import runs


class GuessModelTests(LocalCase):
    def setUp(self):
        super().setUp()
        for name in ("load_memory", "update_from_summary", "refresh_shared"):
            self.use(patch.object(memory, name, side_effect=AssertionError(name)))

    def test_sealed_guesses_both_starters_and_transports(self):
        for first, second in [(duel.CHATGPT, duel.DEEPSEEK), (duel.DEEPSEEK, duel.CHATGPT)]:
            for mode in ("adb", "browser"):
                with self.subTest(first=first.name, mode=mode), patch.object(duel, "PhoneSession") as phone, \
                        patch.object(pc_browser, "BrowserSession") as browser:
                    driver = phone.return_value if mode == "adb" else browser.return_value.__enter__.return_value
                    texts = ["我叫" + first.name + "。给影子批个假？", "请太阳代班？", "那工资给谁？", "给灯泡！",
                             f"我的判断：{second.name}\n依据：甲的密封票", f"我的判断：{first.name}\n依据：乙的密封票"]
                    driver.receive.side_effect = [(t, None, t) for t in texts]
                    self.assertTrue(duel.run("绝密旧主题", first, second, 6, True, auto_converge=True,
                                             mode=mode, game="guess_model"))
                    self.assertEqual([c.args[0] for c in driver.submit.call_args_list], [first, second] * 3)
                    prompts = [c.args[1] for c in driver.submit.call_args_list]
                    for forbidden in ["密封票", "鲸鱼", "龙娘", "绝密", "ChatGPT", "DeepSeek", "建议结束-", "轮末记忆"]:
                        self.assertNotIn(forbidden, "".join(prompts))
                    self.assertIn("给影子批个假", prompts[1])
                    self.assertIn("给灯泡", prompts[-2])
                    self.assertNotIn("给灯泡", prompts[-1])
                    self.assertTrue(all(c.args[-1] == 0 for c in driver.receive.call_args_list))
                    rec = runs.load_all()[0]
                    self.assertFalse(rec["use_memory"] or rec["auto_converge"])
                    self.assertEqual(rec["game"], "guess_model")
                    self.assertEqual(rec["end_reason"], "revealed")
                    self.assertEqual(rec["result"]["winner"], "tie")
                    self.assertEqual([m["round"] for m in rec["messages"]], list(range(7)))

    def test_invalid_or_multiple_answers_do_not_score(self):
        for text in ["我猜都是 ChatGPT", "我的判断：GPT 或 DeepSeek", "我的判断：不是 ChatGPT",
                     "我的判断：GPT\n我的判断：DeepSeek", "我的判断：Claude\n依据：ChatGPT", ""]:
            self.assertFalse(game.correct(text, "chatgpt"), text)
        self.assertTrue(game.correct("**我的判断：** GPT-5.2\n依据：表达", "chatgpt"))
        self.assertTrue(game.correct("我的判断: DeepSeek-V3.2", "deepseek"))
        self.assertTrue(game.correct("我的判断：深度求索", "deepseek"))

    def test_invalid_limits_rejected_before_opening(self):
        with patch.object(pc_browser, "BrowserSession") as session:
            for name, limit in [("guess_model", 3), ("guess_model", 5), ("guess_model", 100), ("other", 4)]:
                with self.assertRaises(ValueError):
                    duel.run("", duel.CHATGPT, duel.DEEPSEEK, limit, mode="browser", game=name)
            session.assert_not_called()
            self.assertEqual(runs.load_all(), [])

    def test_partial_game_has_no_result_or_forwarded_vote(self):
        with patch.object(pc_browser, "BrowserSession") as session:
            driver = session.return_value.__enter__.return_value
            driver.receive.side_effect = [("问", None, "问"), ("答", None, "答"),
                                          ("我的判断：GPT", None, ""), None]
            self.assertFalse(duel.run("", duel.CHATGPT, duel.DEEPSEEK, 4, mode="browser", game="guess_model"))
            self.assertNotIn("GPT", driver.submit.call_args.args[1])
            rec = runs.load_all()[0]
            self.assertNotIn("result", rec)
            self.assertEqual(rec["status"], "failed")
            self.assertNotIn("我的判断", str(rec["messages"]))
