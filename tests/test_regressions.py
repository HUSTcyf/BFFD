"""离线回归测试。运行 python -m unittest tests.test_regressions。"""
import json
import unittest
from copy import deepcopy
import xml.etree.ElementTree as ET
from unittest.mock import Mock, patch

import duel
import memory
import config
import server
import test_scroll_quick
from test_scroll_quick import visible_paragraphs
from tests.fixtures import FACTS, LocalCase


class DumpTreeTest(unittest.TestCase):
    @patch.object(duel, "_inline_dump", True)
    @patch.object(duel.subprocess, "run")
    def test_device_without_inline_dump_falls_back_to_new_file(self, run):
        run.side_effect = [
            Mock(returncode=0, stdout="UI hierchary dumped to: /dev/tty", stderr=""),
            Mock(returncode=0, stdout="UI hierchary dumped to: /sdcard/_duel.xml", stderr=""),
            Mock(returncode=0, stdout='<hierarchy><node text="新界面"/></hierarchy>', stderr=""),
        ]
        self.assertEqual(duel.dump_tree(retries=0)[0].get("text"), "新界面")
        self.assertFalse(duel._inline_dump)

    @patch.object(duel.subprocess, "run")
    def test_inline_tree_without_temp_file(self, run):
        xml = '<hierarchy rotation="0"><node text="白鹭"/></hierarchy>'
        run.return_value = Mock(returncode=0, stdout=xml + "UI hierchary dumped to: /dev/tty\n", stderr="")
        tree = duel.dump_tree(retries=0)
        self.assertEqual(tree[0].get("text"), "白鹭")
        self.assertEqual(run.call_count, 1)
        self.assertIn("exec-out", run.call_args.args[0])

    @patch.object(duel.time, "sleep")
    @patch.object(duel.subprocess, "run")
    def test_failed_dump_reports_reason_without_reading_stale_xml(self, run, sleep):
        error = "ERROR: could not get idle state."
        for rc, out, err in [(0, error, ""), (1, "", error)]:
            with self.subTest(returncode=rc), patch("builtins.print") as log:
                run.reset_mock()
                run.return_value = Mock(stdout=out, stderr=err, returncode=rc)
                root = duel.dump_tree(retries=0)
                self.assertEqual(len(root), 0)
                self.assertEqual(run.call_count, 1)
                self.assertIn(error, str(log.call_args_list))
                sleep.assert_not_called()


class CurrentChatTest(unittest.TestCase):
    @patch.object(test_scroll_quick, "check_long_reply")
    @patch.object(test_scroll_quick, "check_current_reply")
    def test_current_never_runs_long_prompt(self, current, generate):
        with patch.object(duel.sys, "argv", ["test_scroll_quick.py", "--current"]):
            test_scroll_quick.main(duel.CHATGPT, "禁止自动发送")
        current.assert_called_once_with(duel.CHATGPT)
        generate.assert_not_called()

    @patch.object(duel, "shell")
    @patch.object(test_scroll_quick, "dump_tree", return_value=ET.Element("hierarchy"))
    def test_current_does_not_act_on_wrong_screen(self, grab, shell):
        with self.assertRaisesRegex(SystemExit, "获得焦点"):
            test_scroll_quick.check_current_reply(duel.DEEPSEEK)
        shell.assert_not_called()


class FullscreenScrollTest(unittest.TestCase):
    def test_chatgpt_stop_icon_during_streaming(self):
        root = ET.fromstring("""
            <hierarchy>
              <node package="com.openai.chatgpt" class="android.widget.TextView" content-desc="停止"/>
              <node package="com.openai.chatgpt" class="android.view.View" content-desc="停止"/>
            </hierarchy>""")
        self.assertTrue(duel.is_generating(root, duel.CHATGPT))
        root.remove(root[1])
        self.assertFalse(duel.is_generating(root, duel.CHATGPT))

    def setUp(self):
        self.root = ET.fromstring("""
            <hierarchy><node package="com.deepseek.chat" bounds="[0,0][1000,2000]">
              <node package="com.deepseek.chat" class="android.view.View" scrollable="true" bounds="[100,500][900,1300]">
                <node package="com.deepseek.chat" class="android.widget.TextView" text="短回答" bounds="[100,510][900,580]"/>
              </node>
              <node package="com.deepseek.chat" class="android.widget.EditText" bounds="[0,1500][900,1800]"/>
            </node></hierarchy>""")

    @patch.object(duel, "shell")
    def test_swipe_inside_message_panel(self, shell):
        self.assertTrue(duel._swipe_down(duel.DEEPSEEK, self.root))
        _, _, x1, y1, x2, y2, _ = shell.call_args.args[0].split()
        self.assertEqual((int(x1), int(x2)), (500, 500))
        self.assertTrue(500 < int(y2) < int(y1) < 1300)

    @patch.object(duel, "shell")
    def test_input_overlapping_message_panel(self, shell):
        self.root.find(".//node[@class='android.widget.EditText']").set("bounds", "[0,650][900,1800]")
        self.assertFalse(duel._swipe_down(duel.DEEPSEEK, self.root))
        shell.assert_not_called()

    def test_short_reply_inside_message_panel(self):
        self.assertEqual(duel.read_answer(self.root, duel.DEEPSEEK), "短回答")

    def test_deepseek_disclaimer_is_not_a_short_reply(self):
        panel = self.root[0][0]
        notice = "本回答由 AI 生成，内容仅供参考，请仔细甄别"
        ET.SubElement(panel, "node", dict(panel[0].attrib, text=notice, bounds="[100,600][900,680]"))
        self.assertEqual(duel.read_answer(self.root, duel.DEEPSEEK), "短回答")
        panel[0].set("text", "界面写着“" + notice + "”。")
        self.assertEqual(duel.read_answer(self.root, duel.DEEPSEEK), panel[0].get("text"))

    def test_scroll_check_ignores_hidden_end_marker_and_prompt(self):
        panel = self.root[0][0]
        prompt = "第一章开始，最后写全文记录完毕"
        ET.SubElement(panel, "node", dict(panel[0].attrib, text=prompt, bounds="[540,500][870,507]"))
        marker = ET.SubElement(panel, "node", dict(panel[0].attrib, text="全文记录完毕", bounds="[0,0][0,0]"))
        self.assertEqual(visible_paragraphs(self.root, duel.DEEPSEEK, prompt), ["短回答"])
        marker.set("bounds", "[100,590][900,660]")
        self.assertEqual(visible_paragraphs(self.root, duel.DEEPSEEK, prompt), ["短回答", "全文记录完毕"])

    @staticmethod
    def add_actions(tree):
        for label in ("复制", "喜欢", "分享"):
            ET.SubElement(tree[0], "node", {
                "package": duel.DEEPSEEK.pkg, "content-desc": label, "bounds": "[100,1200][200,1300]",
            })

    def test_copy_button_partly_covered_by_editor(self):
        self.add_actions(self.root)
        self.assertIsNotNone(duel.find_last_copy_button(self.root, duel.DEEPSEEK))
        self.root.find(".//node[@class='android.widget.EditText']").set("bounds", "[0,1270][900,1800]")
        self.assertIsNone(duel.find_last_copy_button(self.root, duel.DEEPSEEK))

    def test_native_jump_once_and_check_without_scrolling(self):
        bottom = deepcopy(self.root)
        arrow = ET.SubElement(self.root[0], "node", {
            "package": duel.DEEPSEEK.pkg, "content-desc": "转至底部", "clickable": "true",
            "bounds": "[800,1100][860,1160]",
        })
        self.add_actions(bottom)
        with patch.object(duel, "shell") as shell, patch.object(duel, "dump_tree", return_value=bottom) as grab:
            self.assertIs(duel._locate_copy_tree(duel.DEEPSEEK, self.root, "", settle=0), bottom)
            shell.assert_called_once_with("input tap 830 1130")
            self.assertEqual(grab.call_count, 1)
        ET.SubElement(self.root[0], "node", dict(arrow.attrib, **{"content-desc": "分享"}))
        self.assertIsNone(duel._bottom_jump_point(self.root, duel.DEEPSEEK))

    @patch.object(duel, "shell")
    def test_generated_button_is_ignored_while_still_streaming(self, shell):
        self.add_actions(self.root)
        ET.SubElement(self.root[0], "node", {"package": duel.DEEPSEEK.pkg, "resource-id": "chat_stop"})
        self.assertFalse(duel.is_done(self.root, duel.DEEPSEEK))
        self.assertIsNone(duel._locate_copy_tree(duel.DEEPSEEK, self.root, ""))
        shell.assert_not_called()

    @patch.object(duel, "shell")
    def test_fullscreen_checks_bottom_even_with_visible_copy(self, shell):
        bottom = deepcopy(self.root)
        bottom.find(".//node[@class='android.widget.TextView']").set("text", "最新回答")
        with patch.object(duel, "dump_tree", side_effect=[self.root, bottom, bottom]), \
             patch.object(duel, "find_last_copy_button", return_value=bottom):
            self.assertTrue(duel.ensure_copy_visible(duel.DEEPSEEK, settle=0))
        self.assertEqual([c.args[0] for c in shell.call_args_list],
                         ["input mouse scroll 500 980 --axis VSCROLL,-48"] * 2)

    @patch.object(duel, "shell")
    def test_unresponsive_wheel_tries_one_short_drag_then_stops(self, shell):
        with patch.object(duel, "dump_tree", return_value=self.root):
            self.assertFalse(duel.ensure_copy_visible(duel.DEEPSEEK, settle=0))
        self.assertEqual([c.args[0] for c in shell.call_args_list],
                         ["input mouse scroll 500 980 --axis VSCROLL,-48", "input swipe 500 980 500 812 420"])


@patch.object(duel, "SPLIT_MODE", True)
class SplitScrollTest(unittest.TestCase):
    def setUp(self):
        self.root = ET.fromstring("""
          <hierarchy><node package="com.openai.chatgpt" bounds="[0,1411][1260,2800]">
            <node package="com.openai.chatgpt" class="android.view.View" scrollable="true" bounds="[0,1411][1260,2611]">
              <node package="com.openai.chatgpt" class="android.widget.TextView" text="核实来源" bounds="[56,1694][1204,1967]"/>
              <node package="com.openai.chatgpt" content-desc="复制" bounds="[28,2023][154,2149]"/>
              <node package="com.openai.chatgpt" content-desc="回复优秀" bounds="[154,2023][280,2149]"/>
              <node package="com.openai.chatgpt" content-desc="分享" bounds="[280,2023][406,2149]"/>
              <node package="com.openai.chatgpt" clickable="true" bounds="[990,2023][1190,2149]">
                <node package="com.openai.chatgpt" class="android.widget.TextView" text="来源" bounds="[1022,2051][1108,2107]"/>
              </node>
            </node>
            <node package="com.openai.chatgpt" class="android.widget.EditText" bounds="[50,2320][1204,2510]"/>
          </node></hierarchy>""")

    @patch.object(duel, "shell")
    def test_source_badge_does_not_hide_reply_or_trigger_gesture(self, shell):
        for label in ("来源", "参考资料"):
            self.root[0][0][-1][0].set("text", label)
            self.assertEqual(duel.read_answer(self.root, duel.CHATGPT), "核实来源")
            self.assertIs(duel.find_last_copy_button(self.root, duel.CHATGPT), self.root[0][0][1])
            self.assertIs(duel._locate_copy_tree(duel.CHATGPT, self.root, ""), self.root)
        shell.assert_not_called()

    def test_scrolled_text_and_oversized_panel_do_not_expand_split_window(self):
        # 实机下半屏从 1411 开始，但 ChatGPT 的长段落从屏幕顶部开始计。
        self.root[0].set("class", "android.widget.FrameLayout")
        self.root[0][0][0].set("bounds", "[56,0][1204,1683]")
        self.root[0][0].set("bounds", "[0,0][1260,2611]")
        self.assertEqual(duel.window_rect(self.root, duel.CHATGPT), (0, 1411, 1260, 2800))
        x, start, end = duel._message_scroll_points(duel.CHATGPT, self.root)
        self.assertEqual(x, 630)
        self.assertTrue(1411 < end < start < 2320)

    @patch.object(duel, "shell")
    def test_cannot_scroll_into_another_apps_half(self, shell):
        self.root[0].set("class", "android.widget.FrameLayout")
        self.root[0][0].set("bounds", "[0,0][1260,1390]")
        self.assertFalse(duel._swipe_down(duel.CHATGPT, self.root))
        shell.assert_not_called()

    def test_new_user_message_below_action_row_still_invalidates_old_button(self):
        self.root[0][0][-1][0].set("bounds", "[1022,2180][1108,2240]")
        self.assertIsNone(duel.find_last_copy_button(self.root, duel.CHATGPT))

    def add_arrow(self):
        bottom = deepcopy(self.root)
        ET.SubElement(self.root[0], "node", {
            "package": duel.CHATGPT.pkg, "content-desc": "滚动到底部", "clickable": "true",
            "bounds": "[600,2200][660,2260]",
        })
        return bottom

    @patch.object(duel, "_keyboard_shown", return_value=False)
    @patch.object(duel, "shell")
    def test_chatgpt_scrolls_past_old_copy_in_split_without_tapping_arrow(self, shell, keyboard):
        bottom = self.add_arrow()
        with patch.object(duel, "dump_tree", side_effect=[self.root, bottom]):
            self.assertIs(duel._wait_done_tree(duel.CHATGPT, 5, 0, ""), bottom)
        shell.assert_called_once_with("input mouse scroll 630 1956 --axis VSCROLL,-48")

    @patch.object(duel, "shell")
    def test_chatgpt_fullscreen_uses_scroll_even_with_clickable_arrow(self, shell):
        bottom = self.add_arrow()
        with patch.object(duel, "SPLIT_MODE", False), \
             patch.object(duel, "dump_tree", side_effect=[bottom, bottom]):
            self.assertIs(duel._locate_copy_tree(duel.CHATGPT, self.root, "", settle=0), bottom)
        self.assertEqual([c.args[0] for c in shell.call_args_list],
                         ["input mouse scroll 630 1956 --axis VSCROLL,-960",
                          "input mouse scroll 630 1956 --axis VSCROLL,-48"])

    @patch.object(duel, "shell")
    def test_long_scroll_can_finish_in_one_wheel_event(self, shell):
        top = deepcopy(self.root)
        panel = top[0][0]
        panel[0].set("text", "第一章")
        del panel[1:]
        ET.SubElement(panel, "node", {"package": duel.CHATGPT.pkg, "content-desc": "滚动到底部",
                                      "bounds": "[570,2020][690,2140]"})
        with patch.object(duel, "SPLIT_MODE", False), patch.object(duel, "dump_tree", return_value=self.root) as grab:
            self.assertIs(duel._locate_copy_tree(duel.CHATGPT, top, ""), self.root)
        shell.assert_called_once_with("input mouse scroll 630 1956 --axis VSCROLL,-960")
        self.assertEqual(grab.call_count, 1)

    @patch.object(duel, "shell")
    def test_current_prompt_and_action_row_allow_immediate_fullscreen_copy(self, shell):
        self.root[0][0].insert(0, ET.Element("node", {
            "package":duel.CHATGPT.pkg, "class":"android.widget.TextView",
            "text":"本轮问题", "bounds":"[550,1420][1190,1660]",
        }))
        with patch.object(duel, "SPLIT_MODE", False), patch.object(duel, "dump_tree", return_value=self.root) as grab:
            self.assertIs(duel._wait_done_tree(duel.CHATGPT, 5, 0, "本轮问题"), self.root)
        shell.assert_not_called()
        self.assertEqual(grab.call_count, 1)

    @patch.object(duel.time, "sleep")
    def test_wait_counts_capture_time_not_extra_delay(self, sleep):
        streaming = deepcopy(self.root)
        ET.SubElement(streaming[0], "node", {"package": duel.CHATGPT.pkg, "content-desc":"停止回复"})
        clock = [0.0]
        results = iter([streaming, self.root])
        def capture(**kwargs):
            clock[0] += 2.6
            return next(results)
        with patch.object(duel, "dump_tree", side_effect=capture), \
             patch.object(duel.time, "monotonic", side_effect=lambda: clock[0]):
            self.assertIs(duel._wait_done_tree(duel.CHATGPT, 10, 2, ""), self.root)
        sleep.assert_not_called()

    @patch.object(memory.time, "sleep")
    def test_memory_wait_uses_new_action_row_but_not_old_answer(self, sleep):
        old = deepcopy(self.root)
        old[0][0][0].set("text", "上轮回答")
        with patch.object(duel, "dump_tree", side_effect=[old, self.root]) as grab:
            self.assertEqual(memory.wait_new_answer(duel.CHATGPT, "上轮回答", poll=0), "核实来源")
        self.assertEqual(grab.call_count, 2)

    def test_memory_empty_tree_or_generation_resets_stability(self):
        text_only = deepcopy(self.root)
        del text_only[0][0][1:]
        streaming = deepcopy(self.root)
        ET.SubElement(streaming[0], "node", {"package": duel.CHATGPT.pkg, "content-desc": "停止生成"})
        trees = [text_only, text_only, ET.Element("hierarchy"), text_only, streaming, self.root]
        with patch.object(duel, "dump_tree", side_effect=trees) as grab:
            self.assertEqual(memory.wait_new_answer(duel.CHATGPT, "旧回答", poll=0), "核实来源")
        self.assertEqual(grab.call_count, len(trees))

    @patch.object(duel, "shell")
    def test_stuck_large_wheel_falls_back_to_one_small_wheel(self, shell):
        top = deepcopy(self.root)
        ET.SubElement(top[0], "node", {"package": duel.CHATGPT.pkg, "content-desc": "滚动到底部",
                                      "bounds": "[570,2020][690,2140]"})
        with patch.object(duel, "SPLIT_MODE", False), patch.object(duel, "dump_tree", side_effect=[top, self.root, self.root]):
            self.assertIs(duel._locate_copy_tree(duel.CHATGPT, top, ""), self.root)
        self.assertEqual([call.args[0].split(",")[-1] for call in shell.call_args_list], ["-960", "-48", "-48"])

    @patch.object(duel, "_keyboard_shown", return_value=False)
    @patch.object(duel, "shell")
    def test_no_gesture_outside_message_list(self, shell, keyboard):
        self.root[0].remove(self.root[0][0])
        with patch.object(duel, "dump_tree", return_value=self.root):
            self.assertIsNone(duel._locate_copy_tree(duel.CHATGPT, self.root, "", settle=0))
        shell.assert_not_called()


class NewChatTest(unittest.TestCase):
    @patch.object(duel.time, "sleep")
    @patch.object(duel, "tap")
    def test_open_chatgpt_sidebar_uses_bottom_action_not_history_title(self, tap, sleep):
        root = ET.fromstring("""
          <hierarchy>
            <node package="com.openai.chatgpt" text="新建" bounds="[100,320][200,400]"/>
            <node package="com.openai.chatgpt" text="新建" bounds="[120,910][220,970]"/>
            <node package="com.openai.chatgpt" content-desc="搜索" bounds="[720,906][800,976]"/>
            <node package="com.openai.chatgpt" content-desc="设置" bounds="[810,906][880,976]"/>
          </hierarchy>""")
        with patch.object(duel, "dump_tree", return_value=root):
            self.assertTrue(duel.new_chat(duel.CHATGPT))
        tap.assert_called_once_with(170, 940)

    @patch.object(duel, "tap")
    def test_chat_text_cannot_replace_navigation(self, tap):
        root = ET.fromstring("""
          <hierarchy>
            <node package="com.openai.chatgpt" text="新建" bounds="[80,400][140,460]"/>
          </hierarchy>""")
        with patch.object(duel, "dump_tree", return_value=root):
            self.assertFalse(duel.new_chat(duel.CHATGPT))
        tap.assert_not_called()

    @patch.object(duel.time, "sleep")
    @patch.object(duel, "tap")
    def test_deepseek_sidebar_is_closed_first(self, tap, sleep):
        sidebar = ET.fromstring("""
          <hierarchy><node package="com.deepseek.chat" content-desc="关闭侧边栏"
             bounds="[800,0][1000,1600]"/></hierarchy>""")
        main = ET.fromstring("""
          <hierarchy><node package="com.deepseek.chat" content-desc="开启新对话"
             bounds="[860,120][980,240]"/></hierarchy>""")
        with patch.object(duel, "dump_tree", side_effect=[sidebar, main]):
            self.assertTrue(duel.new_chat(duel.DEEPSEEK))
        self.assertEqual([c.args for c in tap.call_args_list], [(900, 800), (920, 180)])


class RelayTest(unittest.TestCase):
    def test_citation_placeholders_require_all_text_in_order(self):
        source = "沿岸观察。\ufffc不打扰白鹭。\ufffc"
        self.assertTrue(duel._matches_reply("**沿岸观察。**CDC\n不打扰白鹭。Audubon", source))
        self.assertFalse(duel._matches_reply("沿岸观察。CDC", source))
        self.assertFalse(duel._matches_reply("不打扰白鹭。Audubon 沿岸观察。CDC", source))
        self.assertFalse(duel._matches_reply("无关内容", "\ufffc"))

    def test_paste_must_contain_source_text(self):
        self.assertFalse(duel._matches_reply("上次剪贴板里的内容", "本轮源回复"))
        self.assertTrue(duel._matches_reply("完整回答\n**本轮源回复**", "本轮源回复"))
        self.assertFalse(duel._matches_reply("", "本轮源回复"))


class StopJobTest(unittest.TestCase):
    def test_elapsed_stops_after_child_exit(self):
        proc = Mock(stdout=["done\n"], returncode=0)
        proc.poll.return_value = 0
        with patch.dict(server._job, proc=proc, started=100.0, finished=0.0, log=[]), \
             patch.object(server.time, "time", return_value=107.0) as clock:
            server._reader(proc, server._job["log"])
            clock.return_value = 152.0
            self.assertEqual(server.job_state()["elapsed"], 7)

    def test_stop_restores_ime_after_terminating_child(self):
        proc = Mock()
        proc.poll.return_value = None
        with patch.dict(server._job, proc=proc, original_ime="original/IME", record_id="", log=[]), \
             patch.object(duel, "shell", return_value=duel.ADB_IME), patch.object(duel, "set_ime") as restore:
            self.assertTrue(server.stop_job()["ok"])
            proc.terminate.assert_called_once()
            restore.assert_called_once_with("original/IME")
            self.assertTrue(server.job_state()["stopped"])


class MemoryTest(LocalCase):
    def test_memory_settings_apply_without_restarting_the_panel(self):
        facts = memory.parse_facts(FACTS)
        config.save({"top_k": 1, "max_fact_len": 4, "history_keep": 1, "keep_always": []})
        self.assertEqual(memory.parse_facts(FACTS), [])
        self.assertEqual(memory.merge_facts(facts, []), [])
        memory.HISTORY_DIR.mkdir(parents=True)
        backup = memory.HISTORY_DIR / "deepseek_000-手动备份.json"
        backup.write_bytes(b"keep")
        for _ in range(3):
            memory.save_facts("deepseek", "渡口", facts)
        self.assertEqual(len(memory.retrieve("deepseek", "渡口")), 1)
        self.assertEqual(backup.read_bytes(), b"keep")
        self.assertEqual(len(list(memory.HISTORY_DIR.glob("*.json"))), 2)

    def test_legacy_migration_never_overwrites_existing_memory(self):
        facts = memory.parse_facts(FACTS)
        memory.save_facts("chatgpt", "当前", facts)
        older = {"facts": [], "source_title": "旧版"}
        memory.LEGACY_FILE.write_text(json.dumps(dict.fromkeys(("deepseek", "chatgpt"), older)), encoding="utf-8")
        migrated = memory.load_memory()
        self.assertEqual(migrated["chatgpt"]["facts"], facts)
        self.assertEqual(migrated["deepseek"]["source_title"], "旧版")
        self.assertEqual(len(list(memory.HISTORY_DIR.glob("legacy_*.json"))), 1)

    @patch.object(memory, "save_facts")
    @patch.object(memory, "extract_from_history", side_effect=[[{"fact": "已有事实"}], []])
    def test_failed_second_extraction_preserves_both_memories(self, extract, save):
        self.assertFalse(memory.init_from_histories())
        self.assertEqual(extract.call_count, 2)
        save.assert_not_called()

    @patch.object(memory, "load_memory")
    def test_role_slots_obey_top_k(self, load):
        load.return_value = {"deepseek": {"facts": [
            {"category": "角色", "fact": name} for name in ("甲", "乙")
        ]}}
        self.assertEqual(len(memory.retrieve("deepseek", "", 1)), 1)


class SettingsTest(LocalCase):
    def test_malformed_history_titles_are_rejected_before_start(self):
        for histories in [None, [], {"chatgpt": 3, "deepseek": "题目"}, {"chatgpt": "  ", "deepseek": "题目"}]:
            with self.subTest(histories=histories), patch.object(server, "start_job") as start:
                handler = Mock(path="/api/memory/init")
                handler.headers.get_content_type.return_value = "application/json"
                handler._body.return_value = {"histories": histories}
                server.Handler.do_POST(handler)
                self.assertEqual(handler._json.call_args.args[1], 400)
                start.assert_not_called()

    def test_invalid_patch_preserves_saved_config(self):
        saved = config.save({"use_split": False})
        with self.assertRaises(ValueError):
            config.save({"use_split": True, "top_k": "bad"})
        self.assertEqual(config.load(), saved)

    @patch.object(duel, "run", return_value=True)
    def test_explicit_split_overrides_config_with_optional_arguments_omitted(self, run):
        with patch.object(config, "load", return_value={**config.DEFAULTS, "use_split": False}), \
             patch.object(duel.sys, "argv", ["duel.py", "测试主题", "split"]):
            duel.main()
        self.assertTrue(run.call_args.args[5])
