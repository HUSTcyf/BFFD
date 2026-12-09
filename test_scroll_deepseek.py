"""测 DeepSeek 的滑到底部行为，和 ChatGPT 对比。

DeepSeek 与 ChatGPT 的已知差异（待本次实测确认）：
  - 到底按钮 desc 是「转至底部」，ChatGPT 是「滚动到底部」
  - 回答正文在 text 里，ChatGPT 在 content-desc
  - 判停按钮同样叫「复制」

流程：新建对话 -> 发 1200 字长文请求 -> 等生成完 -> 滑回顶部制造
「没到底」-> 调 ensure_copy_visible -> 校验按钮出现且没误触别的按钮。

用法: python test_scroll_deepseek.py
"""
from __future__ import annotations

import sys
import time

import duel
from duel import (
    DEEPSEEK,
    dump_tree,
    ensure_copy_visible,
    find_last_copy_button,
    launch,
    new_chat,
    send_to,
    shell,
    wait_done,
    _find_bottom_btn,
)

PROMPT = (
    "请写一篇 1200 字左右的中文文章，主题是「数据库索引的失效场景」。"
    "分三节展开，写详细些。"
)


def state(tag: str) -> None:
    root = dump_tree()
    arrow = _find_bottom_btn(root, DEEPSEEK)
    btn = find_last_copy_button(root, DEEPSEEK, PROMPT)
    print(
        f"  [{tag}] 箭头={arrow.get('content-desc') if arrow is not None else None}"
        f" bounds={arrow.get('bounds') if arrow is not None else None}"
        f" 复制按钮={btn is not None}",
        flush=True,
    )


def main() -> None:
    print("=== DeepSeek 滑到底部测试 ===", flush=True)

    launch(DEEPSEEK.pkg)
    if not new_chat(DEEPSEEK):
        print("新建对话失败")
        sys.exit(1)

    if not send_to(DEEPSEEK, PROMPT):
        print("发送失败")
        sys.exit(1)

    print("  [wait] 等生成完...", flush=True)
    if not wait_done(DEEPSEEK, timeout=420.0, poll=3.0, exclude_exact=PROMPT):
        print("等待超时")
        sys.exit(1)

    print("\n--- 生成完，先滑回顶部 ---", flush=True)
    # 往回滑的坐标同样相对当前窗口算，不写死像素
    root = dump_tree(spec=DEEPSEEK)
    rect = duel.window_rect(root, DEEPSEEK)
    cx = (rect[0] + rect[2]) // 2
    y_from = duel.win_point(rect, 0.5, 0.30)[1]
    y_to = duel.win_point(rect, 0.5, 0.85)[1]
    for i in range(1, 7):
        shell(f"input swipe {cx} {y_from} {cx} {y_to} 150")
        time.sleep(0.7)
    state("滑回顶部")

    print("\n--- 调 ensure_copy_visible ---", flush=True)
    t0 = time.time()
    ok = ensure_copy_visible(DEEPSEEK, exclude_exact=PROMPT, max_rounds=12)
    print(f"耗时 {time.time() - t0:.1f}s  结果: {'PASS' if ok else 'FAIL'}", flush=True)

    state("最终")

    # 校验没误触：分享**面板**会带出「分享到」「复制链接」「微信」这类节点。
    # 注意不能拿「分享」本身判 —— 它是操作行的正常按钮
    # （DeepSeek 操作行：复制|喜欢|不喜欢|朗读|分享|本轮用量|重新生成）。
    root = dump_tree()
    descs = {(n.get("content-desc") or "") for n in duel.iter_pkg(root, DEEPSEEK.pkg)}
    texts = {(n.get("text") or "") for n in duel.iter_pkg(root, DEEPSEEK.pkg)}
    all_str = descs | texts
    panel_marks = ("分享到", "复制链接", "微信", "朋友圈", "QQ", "更多分享")
    hit = [m for m in panel_marks if any(m in s for s in all_str)]
    print(f"分享面板痕迹: {hit if hit else '无（正常）'}", flush=True)

    # 操作行按钮数应为 7 个（DeepSeek 完整操作行）
    rows: dict[int, list[str]] = {}
    for n in duel.iter_pkg(root, DEEPSEEK.pkg):
        d = (n.get("content-desc") or "").strip()
        if not d or len(d) > 12:
            continue
        _x1, y1, _x2, _y2 = duel.bounds_of(n)
        if (_x1, y1, _x2, _y2) == (0, 0, 0, 0):
            continue
        rows.setdefault(y1, []).append(d)
    act = [y for y, ds in rows.items() if "复制" in ds and len(ds) >= 3]
    print(f"操作行: y={act} 按钮={rows.get(act[0]) if act else None}", flush=True)

    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
