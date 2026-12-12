"""验证 ChatGPT 的回底定位。--current 只检查当前会话。"""
from __future__ import annotations

import argparse
import sys
import time
import xml.etree.ElementTree as ET

import duel
from duel import (
    CHATGPT,
    dump_tree,
    find_last_copy_button,
    launch,
    new_chat,
    send_to,
)


def visible_paragraphs(root: ET.Element, spec: duel.AppSpec, prompt: str) -> list[str]:
    """只检查编辑框上方有面积的回复节点，排除用户提示词和离屏缓存。"""
    editor = duel._find_input(root, spec)
    if editor is None:
        return []
    x1, y1, x2, y2 = duel.window_rect(root, spec)
    limit = min(y2, duel.bounds_of(editor)[1])
    parts = []
    for node in duel._answer_nodes(root, spec, prompt, duel._copy_action_rows(root, spec)):
        left, top, right, bottom = duel.bounds_of(node)
        text = duel.node_text(node)
        if max(left, x1) < min(right, x2) and max(top, y1) < min(limit, bottom) and text:
            parts.append(text)
    return parts


def check_current_reply(spec: duel.AppSpec) -> None:
    """只读当前前台对话并按需回底，不复制、不发消息。"""
    start = time.monotonic()
    root = dump_tree()
    if duel._find_input(root, spec) is None or next(duel._message_panels(root, spec), None) is None:
        sys.exit(f"请先让 {spec.name} 的已有对话获得焦点，再运行 --current")
    duel.SPLIT_MODE = duel._in_split(spec.pkg)
    if duel.is_generating(root, spec):
        print(f"{spec.name} 仍在生成，等待当前回复完成")
        root = duel._wait_done_tree(spec, timeout=180, poll=2, exclude_exact="")
    else:
        root = duel._locate_copy_tree(spec, root, "")
    if root is None or not duel.is_done(root, spec) or not visible_paragraphs(root, spec, ""):
        sys.exit("未确认当前回复已完成，请检查前台对话和复制操作行")
    print(f"PASS {spec.name} 已定位到末条回复，含首次读树用时 {time.monotonic() - start:.2f} 秒")


def check_long_reply(spec: duel.AppSpec, topic: str) -> None:
    marker = "全文记录完毕"
    prompt = (f"请写一篇完整的中文长文，主题是《{topic}》。全文分为十二章，用中文数字标明章号，每章三段，"
              f"每段至少一百五十个汉字，共至少五千四百个汉字。请一次写完。末行单独写「{marker}」，不加标点。")
    launch(spec.pkg)
    if duel._in_split(spec.pkg):
        sys.exit("此脚本验证全屏定位，请退出分屏后运行")
    if not new_chat(spec) or not send_to(spec, prompt):
        sys.exit("未能开始长文测试")
    root = duel._wait_done_tree(spec, timeout=900, poll=2.0, exclude_exact=prompt)
    if root is None:
        sys.exit("等待长文回答超时")

    # 把长文移到前面再验证回底；只在消息列表内制造起始位置。
    points = duel._message_scroll_points(spec, root)
    if points is None:
        sys.exit("找不到可滚动的全屏消息区")
    x, y, _ = points
    print(f"{spec.name}：仅为验证回底，将测试长文移到第一章")
    duel.shell(f"input mouse scroll {x} {y} --axis VSCROLL,960")
    time.sleep(0.6)
    root = dump_tree(spec=spec)
    if find_last_copy_button(root, spec, prompt) is not None:
        sys.exit("未离开末条回复的操作行，本次未覆盖长距离回底")
    if not any("第一章" in text for text in visible_paragraphs(root, spec, prompt)):
        sys.exit("未在屏幕上找到第一章，无法确认长距离回底的起点")
    print(f"{spec.name}：已看到第一章，开始定位")
    start = time.monotonic()
    root = duel._locate_copy_tree(spec, root, prompt)
    if (root is None or find_last_copy_button(root, spec, prompt) is None
            or not any(marker in text for text in visible_paragraphs(root, spec, prompt))):
        sys.exit("未能定位到长文的结束标记与复制按钮")
    print(f"PASS：找到文末标记和复制按钮，定位耗时 {time.monotonic() - start:.1f} 秒")


def main(spec: duel.AppSpec, topic: str) -> None:
    parser = argparse.ArgumentParser(description=f"验证 {spec.name} 回底。默认新建对话并请求一篇长文。")
    parser.add_argument("--current", action="store_true", help="只检查前台已有对话，不发送消息")
    if parser.parse_args().current:
        check_current_reply(spec)
    else:
        check_long_reply(spec, topic)


if __name__ == "__main__":
    main(CHATGPT, "沿着河流的一年")
