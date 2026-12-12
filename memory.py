"""分端保存事实。共享层由两份私人记忆重建，开局只检索发起方和共享层。"""
from __future__ import annotations

import json
import os
import re
import shutil
import threading
import time
from datetime import datetime
from pathlib import Path

import duel
from duel import AppSpec, dump_tree, find_by_desc, iter_pkg, read_answer

import config as _config

ROOT = Path(__file__).parent

# 私人记忆是源数据，共享层可重建，覆盖前的快照按来源分别保留。
MEMORY_DIR = ROOT / "memory"
PRIVATE_DIR = MEMORY_DIR / "private"
HISTORY_DIR = MEMORY_DIR / "history"
LEGACY_FILE = ROOT / "memory.json"

SCHEMA_VERSION = 1
KEYS = ("deepseek", "chatgpt", "shared")
_migration_lock = threading.Lock()

EXTRACT_PROMPT = (
    "【抽取要求】\n"
    "请从我们这段对话里抽取值得长期记住的事实，每条一行，最多 8 条。\n"
    "忽略对话流程、收尾约定和结束标记，本次抽取不附加任何标记。\n"
    "每行格式：类别|关键词|事实\n"
    "类别只能是：角色 / 设定 / 风格 / 事件\n"
    "关键词用逗号分隔，2~4 个，用于后续检索。\n"
    "事实不超过 50 字，必须是完整一句话。\n"
    "只输出这些行，不要加开场白、编号或任何解释。"
)


# --------------------------------------------------------------------------
# 打开指定历史会话
# --------------------------------------------------------------------------


def _sidebar_btn(root, spec: AppSpec):
    """侧边栏开关按钮。DeepSeek 和 ChatGPT 的 desc 不同。"""
    for desc in ("打开侧边栏", "导航菜单"):
        btn = find_by_desc(root, spec.pkg, desc)
        if btn is not None:
            return btn
    return None


def open_history(spec: AppSpec, title: str, max_scroll: int = 8) -> bool:
    """打开侧边栏，点进标题为 title 的历史会话。

    两个 app 的侧边栏入口不同（实测）：
        DeepSeek: desc='打开侧边栏'
        ChatGPT:  desc='导航菜单'
    侧边栏里的会话条目都是普通 text，不是 desc。

    侧边栏列表要滚动找：每跑一轮就多一个会话，旧的会被挤出首屏
    （实测跑了几轮后「Ciallo问候」已经不在首屏了）。
    滚动只在侧边栏区域内滑，避开底部「新建」按钮。
    """
    print(f"  [hist] 打开 {spec.name} 历史会话「{title}」")

    duel.launch(spec.pkg)

    # 侧边栏可能已经开着（desc 会变成"关闭侧边栏"），两种状态都试
    opened = False
    for _attempt in range(2):
        root = dump_tree(spec=spec)
        target = None
        for n in iter_pkg(root, spec.pkg):
            if (n.get("text") or "") == title:
                target = n
                break
        if target is not None:
            x, y = duel.center(target)
            duel.tap(x, y)
            time.sleep(3.0)
            print("  [hist] OK")
            return True

        if opened:
            break
        side = _sidebar_btn(root, spec)
        if side is None:
            break
        x, y = duel.center(side)
        duel.tap(x, y)
        time.sleep(2.5)
        opened = True

    # 列表里没有 -> 滚动侧边栏继续找
    for i in range(1, max_scroll + 1):
        # 侧边栏滑动：坐标相对当前 App 窗口算，不写死像素。
        # 起点避开底部「新建」按钮，终点靠近窗口顶部。
        rect = duel.window_rect(root, spec)
        cx = (rect[0] + rect[2]) // 2
        y_from, y_to = duel.win_point(rect, 0.5, 0.72)[1], duel.win_point(rect, 0.5, 0.25)[1]
        duel.shell(f"input swipe {cx} {y_from} {cx} {y_to} 250")
        time.sleep(1.0)
        root = dump_tree(spec=spec)
        for n in iter_pkg(root, spec.pkg):
            if (n.get("text") or "") == title:
                x, y = duel.center(n)
                duel.tap(x, y)
                time.sleep(3.0)
                print(f"  [hist] OK（滚动 {i} 次后找到）")
                return True

    print(f"  [hist] FAIL: 滚了 {max_scroll} 次仍找不到「{title}」")
    return False


# --------------------------------------------------------------------------
# 判停：基线对比 + 长度稳定
# --------------------------------------------------------------------------


def wait_new_answer(
    spec: AppSpec,
    baseline: str,
    exclude_exact: str = "",
    timeout: float = 180.0,
    poll: float = 2.0,
    stable_polls: int = 2,
) -> str:
    """等一条**新**回答生成完，返回它的文本。

    baseline 是发消息前读到的回答文本。历史会话里上一轮回答还在屏幕上，
    判停必须靠"文本偏离基线"而不是"复制按钮出现"（那个按钮常驻）。

    exclude_exact 必须传：自己灌进去的提示词会出现在树里，
    不剔掉会被当成 AI 回答的一部分（踩过）。

    返回空串表示超时。
    """
    last = ""
    stable = 0
    for root in duel.poll_trees(spec, time.monotonic() + timeout, poll):
        if not len(root) or duel.is_generating(root, spec):
            last, stable = "", 0
            continue
        cur = read_answer(root, spec, exclude_exact=exclude_exact)
        if not cur or cur == baseline:
            last, stable = "", 0
            continue
        if duel.is_done(root, spec, exclude_exact):
            print(f"  [wait] 新回答已完成（{len(cur)} 字，已见操作行）")
            return cur
        # 长回复可能将操作行挤出可视区。只有连续、非空的新正文才可累计稳定次数。
        stable = stable + 1 if cur == last else 0
        last = cur
        if stable >= stable_polls:
            print(f"  [wait] 生成完成（{len(cur)} 字，稳定 {stable_polls} 次）")
            return cur

    print("  [wait] TIMEOUT")
    return ""


def _ask(spec: AppSpec, prompt: str) -> str:
    """在当前会话里发一条提示词，等回答，返回回答文本。"""
    baseline = read_answer(dump_tree(spec=spec), spec)
    if not duel.send_to(spec, prompt):
        print("  [ask] FAIL: 发送失败")
        return ""
    out = wait_new_answer(spec, baseline, exclude_exact=prompt)
    if not out:
        print("  [ask] FAIL: 没等到回答")
        return ""
    return _strip_preamble(out)


def _strip_preamble(text: str) -> str:
    """去掉「好的，以下是总结：」这类开场白。"""
    rx = re.compile(
        r"^\s*(好的[，,。!！]?|以下是[^：:]*[：:]|这是[^：:]*[：:]|总结如下[：:]|"
        r"好的，这?就是[^：:]*[：:])\s*"
    )
    out = rx.sub("", text.strip())
    return out.strip().strip("「」\"'“”").strip()


# --------------------------------------------------------------------------
# 事实抽取与解析
# --------------------------------------------------------------------------


def parse_facts(text: str) -> list[dict]:
    """解析带编号、全角竖线或中文标点的「类别|关键词|事实」。"""
    limit = _config.get("max_fact_len")
    facts: list[dict] = []
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        # 去掉编号前缀
        line = re.sub(r"^[\d]+[.、)）]\s*", "", line)
        line = re.sub(r"^[-*•]\s*", "", line)
        # 统一竖线
        line = line.replace("｜", "|").replace("丨", "|")

        parts = [p.strip() for p in line.split("|")]
        if len(parts) < 3:
            continue
        category, kw_raw, fact = parts[0], parts[1], parts[2]
        if category not in ("角色", "设定", "风格", "事件"):
            continue
        fact = fact.strip().strip("「」\"'“”").rstrip("。")
        if not fact or len(fact) > limit:
            continue
        keywords = [
            k.strip()
            for k in re.split(r"[,，、;；]", kw_raw)
            if k.strip()
        ]
        if not keywords:
            continue
        facts.append(
            {
                "category": category,
                "keywords": keywords[:4],
                "fact": fact,
            }
        )
    return facts


# --------------------------------------------------------------------------
# 记忆存取
# --------------------------------------------------------------------------


def _key_path(key: str) -> Path:
    """key -> 文件路径。shared 在 memory/ 根，其余在 memory/private/。"""
    if key == "shared":
        return MEMORY_DIR / "shared.json"
    return PRIVATE_DIR / f"{key}.json"


def _read(path: Path) -> dict | None:
    if not path.exists():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        print(f"  [mem] WARN: {path.name} 解析失败，按空处理")
        return None


def _write_atomic(path: Path, data: dict) -> None:
    """先写临时文件再 rename，避免写到一半留下半截 JSON。

    os.replace 在同一文件系统内是原子的；Windows 上目标已存在时也覆盖。
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(
        json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    os.replace(tmp, path)


def _snapshot(path: Path, key: str) -> None:
    """按当前设置为每个来源独立保留覆盖前的快照。"""
    if not path.exists():
        return
    HISTORY_DIR.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    shutil.copy2(path, HISTORY_DIR / f"{key}_{stamp}.json")

    # 同目录可能有手动备份，只轮换本程序生成的时间戳文件。
    snaps = sorted(p for p in HISTORY_DIR.glob(f"{key}_*.json")
                   if re.fullmatch(r"[0-9]{8}-[0-9]{6}-[0-9]{6}", p.stem[len(key) + 1:])
                   and p.is_file() and not p.is_symlink())
    for old in snaps[:-_config.get("history_keep")]:
        old.unlink(missing_ok=True)


def migrate_legacy() -> bool:
    """只补齐缺失的记忆文件，保留已存在的版本并归档旧文件。"""
    with _migration_lock:
        old = _read(LEGACY_FILE)
        if not isinstance(old, dict):
            return False
        for key, val in old.items():
            if key not in KEYS or not isinstance(val, dict) or _key_path(key).exists():
                continue
            _write_atomic(_key_path(key), {
                "schema": SCHEMA_VERSION,
                "key": key,
                "source_title": val.get("source_title", ""),
                "updated": val.get("updated", ""),
                "facts": val.get("facts") or [],
            })
        HISTORY_DIR.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
        LEGACY_FILE.rename(HISTORY_DIR / f"legacy_{stamp}.json")
        print("  [mem] 旧 memory.json 已迁移，原文件存入 history/")
        return True


def load_memory() -> dict:
    """读取两份私人记忆和共享层。首次读取时迁移旧文件。"""
    if LEGACY_FILE.exists():
        migrate_legacy()

    mem: dict = {}
    for key in KEYS:
        data = _read(_key_path(key))
        if not data:
            continue
        mem[key] = {
            "source_title": data.get("source_title", ""),
            "facts": data.get("facts") or [],
            "updated": data.get("updated", ""),
        }
    return mem


def save_facts(key: str, source_title: str, facts: list[dict]) -> None:
    """写一份记忆。只动这一个文件，不再整体重写。"""
    path = _key_path(key)
    _snapshot(path, key)
    _write_atomic(
        path,
        {
            "schema": SCHEMA_VERSION,
            "key": key,
            "source_title": source_title,
            "updated": time.strftime("%Y-%m-%d %H:%M"),
            "facts": facts,
        },
    )
    print(f"  [mem] 已写入 memory/{path.relative_to(MEMORY_DIR)}（{len(facts)} 条）")


def _score(fact: dict, topic: str) -> int:
    """关键词命中优先，背景信息与正文双字命中各加一分。"""
    score = int(fact.get("category") in ("角色", "设定", "风格"))
    score += 5 * sum(1 for k in fact.get("keywords") or [] if k and k in topic)
    return score + sum(pair in fact.get("fact", "") for pair in re.findall(r"[一-龥]{2}", topic))


def retrieve(key: str, topic: str, top_k: int | None = None) -> list[dict]:
    """按事实去重，先预留至多两条角色，再按主题相关度补足。"""
    if top_k is None:
        top_k = _config.get("top_k")
    mem = load_memory()
    unique = {}
    for source in (key, "shared"):
        for fact in mem.get(source, {}).get("facts", []):
            if fact.get("fact"):
                unique.setdefault(fact["fact"], fact)
    ranked = sorted(unique.values(), key=lambda f: _score(f, topic), reverse=True)
    roles = [f for f in ranked if f.get("category") == "角色"][:2]
    return (roles + [f for f in ranked if f not in roles])[:max(0, top_k)]


def build_seed(key: str, topic: str) -> str:
    """把检索到的相关事实和主题拼成新会话的第一条消息。

    长度由 top_k 决定，与历史累积量无关 —— 这是不膨胀的关键。
    记忆为空时只返回主题，不加空壳。
    """
    facts = retrieve(key, topic)
    if not facts:
        return topic

    by_cat: dict[str, list[str]] = {}
    for f in facts:
        by_cat.setdefault(f["category"], []).append(f["fact"])

    labels = {
        "角色": "我们是谁",
        "设定": "我们的共同设定",
        "风格": "说话风格",
        "事件": "之前发生过",
    }
    blocks = []
    for cat in ("角色", "设定", "风格", "事件"):
        items = by_cat.get(cat)
        if not items:
            continue
        lines = "\n".join(f"- {x}" for x in items)
        blocks.append(f"【{labels[cat]}】\n{lines}")

    return (
        "\n\n".join(blocks)
        + f"\n\n【本轮主题】{topic}\n\n"
        + "请基于以上记忆，接着这个主题聊。"
    )


# --------------------------------------------------------------------------
# 抽取 / 更新
# --------------------------------------------------------------------------


def extract_from_history(spec: AppSpec, title: str) -> list[dict]:
    """打开历史会话，让 app 自己抽取事实条目。"""
    print(f"\n--- 抽取 {spec.name}「{title}」的事实 ---")

    if not open_history(spec, title):
        return []

    out = _ask(spec, EXTRACT_PROMPT)
    if not out:
        return []

    facts = parse_facts(out)
    print(f"  [ext] 解析出 {len(facts)} 条")
    for f in facts:
        print(f"    [{f['category']}] {f['keywords']} -> {f['fact'][:40]}")
    return facts


def merge_facts(old: list[dict], new: list[dict]) -> list[dict]:
    """新事实优先，补入配置要求保留的旧类别，按类别和正文去重。"""
    keep = _config.get("keep_always")
    kept = [f for f in old if f.get("category") in keep]
    merged = {}
    for fact in new + kept:
        merged.setdefault((fact.get("category"), fact.get("fact")), fact)
    return list(merged.values())


def update_from_summary(key: str, summary: str) -> bool:
    """合并本次最后发言附带的总结。缺失、重复或过短时保留原记忆，不追问。"""
    print(f"\n--- 更新 {key} 的记忆 ---")
    facts = merge_facts([], parse_facts(summary))[:8]
    if len(facts) < 2:
        print(f"  [upd] 只解析出 {len(facts)} 条，保留旧记忆")
        return False

    mem = load_memory()
    old = mem.get(key, {}).get("facts") or []
    merged = merge_facts(old, facts)
    src = mem.get(key, {}).get("source_title") or "incremental"
    save_facts(key, src, merged)
    print(f"  [upd] OK: {len(old)} -> {len(merged)} 条")
    return True


def refresh_shared() -> None:
    """重建两方共享的角色、设定和风格，保留各自的私人事件。"""
    mem = load_memory()
    shared: list[dict] = []
    seen: set[str] = set()
    for key in ("deepseek", "chatgpt"):
        for f in mem.get(key, {}).get("facts") or []:
            if f.get("category") not in ("角色", "设定", "风格"):
                continue
            sig = f.get("fact", "")
            if sig in seen:
                continue
            seen.add(sig)
            shared.append(f)

    if shared or mem.get("shared", {}).get("facts"):
        save_facts("shared", "both", shared)
        print(f"  [mem] 共享记忆 {len(shared)} 条（只含角色/设定/风格）")


def init_from_histories(histories: dict | None = None) -> dict[str, int]:
    """按手机历史标题提取，两边均成功后才替换旧记忆。"""
    histories = histories or HISTORIES

    extracted = {}
    for key, title in histories.items():
        if key not in ("chatgpt", "deepseek"):
            print(f"  [init] 跳过未知 key {key!r}")
            continue
        spec = duel.CHATGPT if key == "chatgpt" else duel.DEEPSEEK
        facts = extract_from_history(spec, title)
        if not facts:
            print(f"  [init] {key} 没抽到事实，保留原记忆")
            return {}
        extracted[key] = facts

    for key, facts in extracted.items():
        save_facts(key, histories[key], facts)
    refresh_shared()
    result = {key: len(facts) for key, facts in extracted.items()}
    print(f"\n=== 初始化完成：{result} ===")
    return result


# --------------------------------------------------------------------------
# CLI
# --------------------------------------------------------------------------

HISTORIES = {
    "chatgpt": "Ciallo问候",
    "deepseek": "胖鱼是DeepSeek",
}


def main() -> None:
    import sys

    if len(sys.argv) < 2:
        print(__doc__)
        print("用法:")
        print("  python memory.py init               # 从两段历史重建记忆，两边成功后覆盖")
        print("  python memory.py init <ChatGPT> <DeepSeek>  # 网页模式用私人链接，手机模式用标题")
        print("  python memory.py extract            # 仅手机，从默认历史逐端抽取并覆盖成功项")
        print("  python memory.py show               # 看当前记忆")
        print("  python memory.py path               # 看记忆文件存在哪")
        print("  python memory.py seed <主题>         # 预览注入新会话的种子文本")
        print("  python memory.py migrate            # 手动把旧 memory.json 迁到 memory/")
        return

    cmd = sys.argv[1]

    if cmd in ("init", "extract") and _config.get("mode") == "browser":
        import pc_browser

        if cmd == "extract" or len(sys.argv) != 4:
            sys.exit("PC 网页模式请用 python memory.py init <ChatGPT 私人会话链接> <DeepSeek 私人会话链接>")
        try:
            pc_browser.init_memory({"chatgpt": sys.argv[2], "deepseek": sys.argv[3]}, _config.get("wait_timeout"))
        except (pc_browser.BrowserError, ValueError) as exc:
            sys.exit(str(exc))
        return

    if cmd == "init":
        if not duel.wake_and_unlock():
            sys.exit("手机未解锁，退出")
        hists = dict(HISTORIES)
        if len(sys.argv) not in (2, 4):
            sys.exit("请同时指定 ChatGPT 和 DeepSeek 会话标题")
        if len(sys.argv) == 4:
            hists = {"chatgpt": sys.argv[2], "deepseek": sys.argv[3]}
        if not init_from_histories(hists):
            sys.exit(1)

    elif cmd == "extract":
        for key, title in HISTORIES.items():
            spec = duel.CHATGPT if key == "chatgpt" else duel.DEEPSEEK
            facts = extract_from_history(spec, title)
            if facts:
                save_facts(key, title, facts)
        refresh_shared()

        print("\n=== 记忆 ===")
        print(json.dumps(load_memory(), ensure_ascii=False, indent=2))

    elif cmd == "show":
        print(json.dumps(load_memory(), ensure_ascii=False, indent=2))

    elif cmd == "path":
        print(f"记忆目录: {MEMORY_DIR}")
        for key in KEYS:
            p = _key_path(key)
            n = len((_read(p) or {}).get("facts") or []) if p.exists() else 0
            mark = "派生，可删重建" if key == "shared" else "源数据"
            print(f"  {p.relative_to(MEMORY_DIR)}  {n} 条  [{mark}]"
                  f"{'' if p.exists() else '  (不存在)'}")
        snaps = sorted(HISTORY_DIR.glob("*.json"))
        print(f"  history/  {len(snaps)} 份快照（每个 key 最多留 {_config.get('history_keep')} 份）")
        if LEGACY_FILE.exists():
            print(f"  ! 根目录还有旧 memory.json，跑 `python memory.py migrate` 迁移")

    elif cmd == "migrate":
        if not migrate_legacy():
            print("没有可迁移的 memory.json（或已迁移过）")

    elif cmd == "seed":
        topic = sys.argv[2] if len(sys.argv) > 2 else "意识的本质是什么"
        for key in ("deepseek", "chatgpt"):
            print(f"\n--- {key} ---")
            print(build_seed(key, topic))


if __name__ == "__main__":
    main()
