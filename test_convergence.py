"""收尾协议和实际主循环的离线回归，不启动 adb。"""
from contextlib import ExitStack
import base64
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch
import xml.etree.ElementTree as ET

import config
from convergence import Convergence, Decision, contains_notes
import duel
import memory
import runs
import server


D = "〔建议结束-D1234〕"
G = "〔建议结束-G1234〕"
NOTES = "事件|小组,图书馆|小组确定在图书馆见面。\n设定|周日,九点|周日九点大家都有空。"


class ConvergenceTest(unittest.TestCase):
    def test_consecutive_independent_votes_in_either_order(self):
        for a, b, ma, mb in (("chatgpt", "deepseek", G, D), ("deepseek", "chatgpt", D, G)):
            c = Convergence(token="1234")
            self.assertEqual(c.assess(a, "有定案。\n" + ma), Decision("有定案。", True))
            self.assertFalse(c.assess(a, "再说一次。\n" + ma).converged)
            self.assertEqual(c.assess(b, "确认。\r\n" + mb + "\r\n"), Decision("确认。", True, True))

    def test_normal_response_cancels_suggestion(self):
        c = Convergence(token="1234")
        c.assess("deepseek", "周六见。\n" + D)
        self.assertEqual(c.assess("chatgpt", "周六闭馆。"), Decision("周六闭馆。"))
        self.assertFalse(c.assess("deepseek", "那就周日。\n" + D).converged)
        self.assertTrue(c.assess("chatgpt", "周日可以。\n" + G).converged)

    def test_quotes_ordinary_words_old_tokens_and_examples_do_not_stop(self):
        c = Convergence(token="1234", use_memory=True)
        for reply in ("同意，已收敛，结束对话。", "还没结束。\n" + D, "旧信号\n〔建议结束-G5678〕",
                      "举例 " + G, "正文\n> " + G, "正文\n" + G + "\n但还有问题。",
                      "示例\n```txt\n" + G, "示例\n~~~\n" + G, G, "重复\n" + G + "\n" + G,
                      "正文\n" + G + "。", "正文\n" + G + "\n" + NOTES + "\n别结束"):
            with self.subTest(reply=reply):
                c.assess("deepseek", "结束。\n" + D)
                self.assertFalse(c.assess("chatgpt", reply).suggests_end)
                self.assertFalse(c.pending)

    def test_chatgpt_copy_collapses_line_breaks(self):
        c = Convergence(token="1234", use_memory=True)
        c.assess("deepseek", f"可以定案。\n{D}\n{NOTES}")
        raw = f"确认定案。 {G} 设定|时间,空档|周六下午三点。 事件|场地,会面|图书馆二楼。"
        reply = c.assess("chatgpt", raw)
        self.assertTrue(reply.converged)
        self.assertEqual(reply.text, "确认定案。")
        self.assertEqual(len(memory.parse_facts(reply.summary)), 2)
        self.assertTrue(contains_notes(raw))
        self.assertFalse(contains_notes(reply.text))

    def test_collapsed_marker_without_facts_requires_source_line(self):
        c = Convergence(token="1234")
        self.assertFalse(c.assess("chatgpt", "可以了。 " + G).suggests_end)
        self.assertTrue(c.assess("chatgpt", "可以了。 " + G, "可以了。\n" + G).suggests_end)

    def test_bad_or_cross_speaker_notes_are_not_public(self):
        c = Convergence(token="1234", use_memory=True)
        for raw in (f"结论。\n{G}\n{NOTES}\n还有其他内容", f"结论。 {D} {NOTES}",
                    f"结论。\n{G}\n{D}\n{NOTES}"):
            self.assertEqual(c.assess("chatgpt", raw), Decision("结论。"))

    def test_memory_only_at_hard_limit_is_not_a_vote(self):
        c = Convergence(token="1234", use_memory=True)
        c.assess("deepseek", f"定案。\n{D}\n{NOTES}")
        reply = c.assess("chatgpt", "仍有问题。\n〔轮末记忆-G1234〕\n" + NOTES)
        self.assertEqual(reply, Decision("仍有问题。", summary=NOTES))
        self.assertFalse(c.pending)

    def test_disabled_does_not_add_instructions_or_interpret_markers(self):
        c = Convergence(enabled=False, token="1234")
        self.assertFalse(c.instructions("deepseek", first=True, last=True))
        raw = "举例\n" + D
        self.assertEqual(c.assess("deepseek", raw), Decision(raw))

    def test_hidden_marker_above_visible_notes_still_reads_locally(self):
        c = Convergence(use_memory=True, token="1234")
        self.assertTrue(c.needs_local_read(NOTES, remaining=5))
        self.assertFalse(c.needs_local_read("普通消息", remaining=5))
        self.assertFalse(c.complete_on_screen("deepseek", f"结论：引用\ufffc。\n{D}\n{NOTES}"))

    def test_late_vote_reminds_peer_of_its_own_marker_only(self):
        c = Convergence(use_memory=True, token="1234")
        reply = c.assess("chatgpt", f"结论：同意。\n{G}\n{NOTES}")
        prompt = c.next_prompt("deepseek", "主题", reply, 5, 9)
        self.assertIn(D, prompt)
        self.assertNotIn(G, prompt)
        self.assertNotIn(NOTES, prompt)

    @patch.object(memory, "save_facts")
    def test_empty_or_duplicate_summary_preserves_memory(self, save):
        row = NOTES.splitlines()[0]
        for data in ("", "格式不对", row, f"{row}\n{row}"):
            self.assertFalse(memory.update_from_summary("deepseek", data))
        save.assert_not_called()


def editor_tree(spec, text="", hint="", send_button=False):
    root = ET.Element("hierarchy")
    ET.SubElement(root, "node", {"class": "android.widget.EditText", "package": spec.pkg,
                                 "focused": "true", "text": text, "hint": hint})
    if send_button:
        ET.SubElement(root, "node", {"package": spec.pkg, "content-desc":
                      "发送" if spec is duel.DEEPSEEK else "发送消息"})
    return root


class LocalReadTest(unittest.TestCase):
    @patch.object(duel, "shell")
    def test_long_rewrite_is_lossless_and_under_windows_command_limit(self, shell):
        text = "夏天🌊☀️\n" * 2700
        duel.type_text(text)
        parts = []
        for call in shell.call_args_list:
            cmd = call.args[0]
            self.assertLess(len(cmd), 32000)
            parts.append(base64.b64decode(cmd.split()[-1]).decode())
        self.assertEqual("".join(parts), text)

    def test_deepseek_thinking_time_does_not_hide_the_conclusion(self):
        s = duel.DEEPSEEK
        root = editor_tree(s)
        panel = ET.SubElement(root, "node", {"resource-id": "chat_message_list", "package": s.pkg,
                                            "bounds": "[0,0][1000,800]"})
        raw = f"结论：可行。\n{D}\n{NOTES}"
        for pos, text in enumerate(("已思考（用时 1 秒）", raw)):
            ET.SubElement(panel, "node", {"class": "android.widget.TextView", "text": text,
                          "package": s.pkg, "bounds": f"[30,{100 + pos * 80}][800,{180 + pos * 80}]"})
        self.assertEqual(duel.read_answer(root, s), raw)

    @patch.object(duel, "tap")
    @patch.object(duel, "dump_tree", return_value=editor_tree(duel.CHATGPT, "自己写了一半的内容"))
    def test_existing_draft_not_replaced_or_appended(self, dump, tap):
        self.assertFalse(duel.paste_to(duel.CHATGPT))
        tap.assert_not_called()

    def test_deepseek_placeholder_is_empty_but_real_text_is_not(self):
        s = duel.DEEPSEEK
        self.assertTrue(duel._empty_editor(editor_tree(s, "发消息", "发消息"), s))
        self.assertFalse(duel._empty_editor(editor_tree(s, "发消息", "发消息", True), s))
        self.assertFalse(duel._empty_editor(editor_tree(s, "个人草稿", "发消息"), s))
        self.assertFalse(duel._empty_editor(ET.Element("hierarchy"), s))

    @patch.object(duel, "_stage_reply")
    def test_direct_read_needs_neither_copy_nor_destination(self, stage):
        c = Convergence(use_memory=True, token="1234")
        c.assess("deepseek", f"结论：定案。\n{D}\n{NOTES}")
        visible = f"结论：确认定案。\n{G}\n{NOTES}"
        with patch.object(duel, "read_answer", return_value=visible):
            self.assertEqual(duel._read_reply(duel.CHATGPT, duel.DEEPSEEK, Mock(), "主题", c, 3),
                             (visible, None))
        self.assertTrue(c.assess("chatgpt", visible).converged)
        stage.assert_not_called()

    @patch.object(duel, "_discard_reply", return_value=True)
    @patch.object(duel, "_stage_reply")
    def test_clipped_or_unseen_confirmation_stays_on_speaker(self, stage, discard):
        a, b = duel.DEEPSEEK, duel.CHATGPT
        c = Convergence(use_memory=True, token="1234")
        c.assess("chatgpt", f"结论：已定。\n{G}\n{NOTES}")
        text = f"结论：我确认。\n{D}\n{NOTES}"
        draft = editor_tree(a, text)
        stage.return_value = (text, draft)
        for visible in (f"{D}\n{NOTES}", NOTES, ""):
            with patch.object(duel, "read_answer", return_value=visible):
                ready = Mock()
                self.assertEqual(duel._read_reply(a, b, ready, "上文", c, 6), (text, None))
                stage.assert_called_with(a, a, "上文", ready)
                discard.assert_called_with(a, draft)

    @patch.object(duel, "send")
    @patch.object(duel, "seed_to", return_value=True)
    @patch.object(duel, "dump_tree")
    def test_rewrite_must_match_exactly_before_sending(self, dump, seed, send):
        s = duel.CHATGPT
        old = editor_tree(s, f"定案。\n{D}\n{NOTES}")
        dump.return_value = old
        self.assertFalse(duel._send_public_text(s, "定案。", old))
        send.assert_not_called()
        dump.return_value = editor_tree(s, "定案。")
        self.assertTrue(duel._send_public_text(s, "定案。", old))
        send.assert_called_once_with(s, dump.return_value)


class ConversationTest(unittest.TestCase):
    """跑真实轮次控制、草稿校验和文件写入，只替换手机操作。"""

    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        tmp = Path(stack.enter_context(TemporaryDirectory()))
        stack.enter_context(patch.object(runs, "RUNS_DIR", tmp / "runs"))
        stack.enter_context(patch.multiple(
            memory, MEMORY_DIR=tmp, PRIVATE_DIR=tmp / "private", HISTORY_DIR=tmp / "history",
            LEGACY_FILE=tmp / "old.json",
        ))
        stack.enter_context(patch.object(duel, "Convergence", side_effect=lambda **kw:
                                         Convergence(**kw, token="1234")))
        for name in ("wake_and_unlock", "enter_split_screen", "new_chat", "_discard_reply"):
            stack.enter_context(patch.object(duel, name, return_value=True))
        self.launch = stack.enter_context(patch.object(duel, "launch"))
        self.seed = stack.enter_context(patch.object(duel, "seed_to", return_value=True))
        self.send = stack.enter_context(patch.object(duel, "send", return_value=True))
        self.wait = stack.enter_context(patch.object(duel, "_wait_done_tree"))
        self.stage = stack.enter_context(patch.object(duel, "_stage_reply", side_effect=lambda a, b, ex, ready:
                                         (ready, editor_tree(b, ready))))
        stack.enter_context(patch.object(duel, "read_answer", side_effect=lambda ready, *args: ready))
        stack.enter_context(patch.object(duel, "dump_tree", side_effect=lambda spec:
                                         editor_tree(spec, self.seed.call_args.args[1])))
        stack.enter_context(patch.object(memory, "_ask", side_effect=AssertionError("不应追问")))

    def test_auto_stop_both_starters_no_extra_actions_or_memory_queries(self):
        for a, b, first, second in ((duel.DEEPSEEK, duel.CHATGPT, D, G), (duel.CHATGPT, duel.DEEPSEEK, G, D)):
            with self.subTest(starter=a.name):
                self.send.reset_mock()
                self.launch.reset_mock()
                self.wait.side_effect = [f"结论：周日。\n{first}\n{NOTES}", f"结论：确认。\n{second}\n{NOTES}"]
                self.assertTrue(duel.run("何时见面", a, b, 7))
                self.assertEqual([call.args[0] for call in self.send.call_args_list], [a, b])
                self.assertEqual(self.launch.call_args.args[0], b.pkg)
                self.stage.assert_not_called()
                prompt = self.seed.call_args.args[1]
                self.assertIn(second, prompt)
                self.assertNotIn(first, prompt)
                self.assertNotIn(NOTES, prompt)
                self.assertIn("结论：周日。", prompt)
                rec = runs.load_all()[0]
                self.assertEqual((rec["status"], rec["end_reason"]), ("done", "converged"))
                self.assertEqual([m["round"] for m in rec["messages"]], [0, 1, 2])
                self.assertEqual(rec["memory_updates"], {"chatgpt": True, "deepseek": True})
                self.assertNotIn("〔", json.dumps(rec, ensure_ascii=False))
                self.assertNotIn("|", json.dumps(rec, ensure_ascii=False))
                self.assertEqual(len(memory.load_memory()["shared"]["facts"]), 1)

    def test_disagreement_discards_earlier_summary_then_later_confirmed(self):
        self.wait.side_effect = [
            f"结论：周六见。\n{D}\n" + NOTES.replace("周日", "周六"), "周六闭馆。",
            f"结论：改到周日。\n{D}\n{NOTES}", f"结论：同意。\n{G}\n{NOTES}",
        ]
        self.assertTrue(duel.run("何时见面", duel.DEEPSEEK, duel.CHATGPT, 8))
        rec = runs.load_all()[0]
        self.assertEqual([m.get("suggests_end", False) for m in rec["messages"][1:]], [True, False, True, True])
        self.assertEqual(self.send.call_count, 4)
        self.assertNotIn("周六", json.dumps(memory.load_memory(), ensure_ascii=False))

    def test_unresolved_limit_requests_each_summary_in_its_last_turn(self):
        self.wait.side_effect = ["需要选时间。", f"尚需确认。\n〔轮末记忆-G1234〕\n{NOTES}",
                                 f"周日可行。\n{D}\n{NOTES}"]
        self.assertTrue(duel.run("见面", duel.DEEPSEEK, duel.CHATGPT, 3))
        rec = runs.load_all()[0]
        self.assertEqual(rec["end_reason"], "max_rounds")
        self.assertEqual(self.send.call_count, 3)
        self.assertEqual([call.args[:2] for call in self.stage.call_args_list[-2:]],
                         [(duel.CHATGPT, duel.CHATGPT), (duel.DEEPSEEK, duel.DEEPSEEK)])
        self.assertIn("轮末记忆-G", self.seed.call_args_list[-2].args[1])
        self.assertIn("轮末记忆-D", self.seed.call_args_list[-1].args[1])
        self.assertNotIn(NOTES, self.seed.call_args_list[-1].args[1])

    def test_last_round_veto_drops_provisional_summary(self):
        self.wait.side_effect = [f"结论：周六。\n{D}\n" + NOTES.replace("周日", "周六"),
                                 "周六闭馆。\n〔轮末记忆-G1234〕\n" + NOTES]
        self.assertTrue(duel.run("见面", duel.DEEPSEEK, duel.CHATGPT, 2))
        rec = runs.load_all()[0]
        self.assertEqual(rec["end_reason"], "max_rounds")
        self.assertEqual(rec["memory_updates"], {"deepseek": False, "chatgpt": True})
        self.assertNotIn("周六", json.dumps(memory.load_memory(), ensure_ascii=False))

    def test_missing_or_malformed_footer_does_not_send_private_notes(self):
        for marker in ("", "【建议结束-D1234】"):
            with self.subTest(marker=marker):
                self.send.reset_mock()
                self.wait.side_effect = [f"结论：确认。\n{marker}\n{NOTES}"]
                self.assertFalse(duel.run("见面", duel.DEEPSEEK, duel.CHATGPT, 4))
                self.send.assert_called_once_with(duel.DEEPSEEK)
                self.assertFalse(memory.load_memory())
                self.assertEqual(runs.load_all()[0]["status"], "failed")

    def test_memory_without_auto_stop_still_combines_summaries(self):
        self.wait.side_effect = [f"周日。\n〔轮末记忆-D1234〕\n{NOTES}",
                                 f"确认。\n〔轮末记忆-G1234〕\n{NOTES}"]
        self.assertTrue(duel.run("见面", duel.DEEPSEEK, duel.CHATGPT, 2, auto_converge=False))
        rec = runs.load_all()[0]
        self.assertEqual(rec["end_reason"], "max_rounds")
        self.assertEqual(rec["memory_updates"], {"deepseek": True, "chatgpt": True})
        self.assertNotIn("建议结束", self.seed.call_args_list[0].args[1])
        self.assertEqual(self.send.call_count, 2)

    def test_convergence_without_memory(self):
        self.wait.side_effect = [f"结论：周日。\n{D}", f"结论：确认。\n{G}"]
        self.assertTrue(duel.run("主题", duel.DEEPSEEK, duel.CHATGPT, 5, use_memory=False))
        self.assertEqual(runs.load_all()[0]["end_reason"], "converged")
        self.assertNotIn("记忆总结", self.seed.call_args_list[0].args[1])
        self.assertFalse(memory.load_memory())

    def test_one_round_does_not_message_or_update_other_app(self):
        self.wait.side_effect = ["结论：定案。\n" + G]
        self.assertTrue(duel.run("主题", duel.CHATGPT, duel.DEEPSEEK, 1))
        self.send.assert_called_once()
        self.assertEqual(self.send.call_args.args[0], duel.CHATGPT)
        self.assertEqual(self.stage.call_args.args[:2], (duel.CHATGPT, duel.CHATGPT))
        self.assertEqual(runs.load_all()[0]["memory_updates"], {"chatgpt": False})

    def test_opt_out_keeps_plain_turns_and_stops_at_limit(self):
        self.wait.side_effect = ["继续讨论", "保留意见"]
        self.assertTrue(duel.run("主题", duel.CHATGPT, duel.DEEPSEEK, 2, use_memory=False, auto_converge=False))
        self.seed.assert_called_once_with(duel.CHATGPT, "主题", require_empty=True)
        self.assertEqual(self.send.call_count, 2)
        self.assertEqual(self.stage.call_args_list[0].args[:2], (duel.CHATGPT, duel.DEEPSEEK))
        self.assertEqual(self.stage.call_args_list[1].args[:2], (duel.DEEPSEEK, duel.DEEPSEEK))
        self.assertEqual(runs.load_all()[0]["end_reason"], "max_rounds")
        self.assertFalse(memory.load_memory())

    def test_timeout_never_confirms_or_updates_provisional_memory(self):
        self.wait.side_effect = [f"结论：周日。\n{D}\n{NOTES}", None]
        self.assertFalse(duel.run("主题", duel.DEEPSEEK, duel.CHATGPT, 5))
        rec = runs.load_all()[0]
        self.assertEqual((rec["status"], rec["end_reason"]), ("failed", ""))
        self.assertFalse(memory.load_memory())


class ConvergenceSettingsTest(unittest.TestCase):
    def test_existing_config_defaults_on_and_rejects_strings(self):
        with TemporaryDirectory() as tmp, patch.object(config, "CONFIG_FILE", Path(tmp) / "config.json"):
            config.CONFIG_FILE.write_text('{"max_rounds": 4}', encoding="utf-8")
            self.assertTrue(config.load()["auto_converge"])
            config.save({"auto_converge": False})
            with self.assertRaises(ValueError):
                config.save({"auto_converge": "false"})
            self.assertFalse(config.load()["auto_converge"])

    @patch.object(duel, "run", return_value=True)
    def test_web_start_and_cli_override(self, run):
        for enabled in (True, False):
            with patch.object(config, "load", return_value={**config.DEFAULTS, "auto_converge": not enabled}), \
                    patch.object(server, "start_job") as start:
                req = Mock(path="/api/start")
                req.headers.get_content_type.return_value = "application/json"
                req._body.return_value = {"topic": "主题", "auto_converge": enabled}
                server.Handler.do_POST(req)
                args = start.call_args.args[0]
                self.assertEqual(args[-1], "converge" if enabled else "no-converge")
            with patch.object(duel.sys, "argv", args), \
                    patch.object(config, "load", return_value={**config.DEFAULTS, "auto_converge": not enabled}):
                duel.main()
            self.assertIs(run.call_args.args[-1], enabled)
