"""快速验证滚动修复：发一条要 1200 字长文的提示词，测 ensure_copy_visible。

比 1.1 万字那篇快得多（滚动次数少），足够验证：
  1. 滑动走安全区，不再误触输入框 / 弹软键盘
  2. 滑+点箭头交替能滚到底
  3. 到底后（屏幕无变化）会停，不会一直滑

用法: python test_scroll_quick.py
"""
from __future__ import annotations

import sys
import time

from duel import (
    CHATGPT,
    dump_tree,
    ensure_copy_visible,
    find_last_copy_button,
    launch,
    new_chat,
    send_to,
    wait_done,
    _find_bottom_btn,
)

PROMPT = (
    "请写一篇 1200 字左右的中文文章，主题是「缓存雪崩与应对策略」。"
    "分三节展开，写详细些。"
)


def main() -> None:
    print("=== 滚动修复快速验证（1200 字）===", flush=True)

    launch(CHATGPT.pkg)
    if not new_chat(CHATGPT):
        print("新建对话失败")
        sys.exit(1)

    if not send_to(CHATGPT, PROMPT):
        print("发送失败")
        sys.exit(1)

    print("  [wait] 等生成完...", flush=True)
    if not wait_done(CHATGPT, timeout=420.0, poll=3.0, exclude_exact=PROMPT):
        print("等待超时")
        sys.exit(1)

    root = dump_tree()
    print(f"\n生成完：箭头={_find_bottom_btn(root, CHATGPT) is not None} "
          f"复制按钮={find_last_copy_button(root, CHATGPT, PROMPT) is not None}", flush=True)

    t0 = time.time()
    ok = ensure_copy_visible(CHATGPT, exclude_exact=PROMPT, max_rounds=10)
    print(f"\n耗时 {time.time() - t0:.1f}s  结果: {'PASS' if ok else 'FAIL'}", flush=True)
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
