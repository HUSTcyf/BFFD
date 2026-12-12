"""记忆模块 —— 事实条目化 + 按主题检索注入。

为什么不沿用"摘要 + 硬性字符上限"（2026-12-09 调研结论）：

    硬性字符限制不是主流方案。业界主流是"结构化记忆单元 + 按需检索"：
      Mem0    抽取出的事实句，按语义检索 top-k 注入
      Letta   memory block（core 常驻 / recall / archival 按需检索）
      Zep     entity + fact 边，带 valid_at/invalid_at 时序失效
      A-MEM   Zettelkasten 原子笔记，写入时建链、检索时链式扩散

    早期版本做的是"一份摘要 + 每次全量注入 + 超 260 字就压缩"，
    实测跑三次后记忆从 158 字涨到 680 字，种子 1428 字把回答挤出屏幕，
    复制按钮定位随之出错。压缩只是把膨胀推迟，没解决根因。

    arXiv:2607.08032（rate-distortion 视角）指出两个通病：
      1. 决定保留什么的信号都是 attention/recency，query 已知前就丢弃且不可撤销
      2. agent 实际做的**重复压缩**几乎从没被测量过
    我的旧做法正好踩中第 2 条 —— 每跑一次压一次，质量无人测，只靠字符上限兜。

    根因不是"记忆太长"，是**注入方式错了**：
      摘要形态  -> 长度随历史累积线性增长
      条目形态  -> 长度由"本次挑几条"决定，跑 100 轮也不膨胀

    所以这里改成：记忆 = 若干条独立事实（带 keywords），注入时按主题
    相关性挑 top-k。

检索为什么不用向量库：
    单机零依赖是这个项目的立身之本（本来就只靠 adb）。
    记忆条目只有几十条量级，关键词重合度打分足够，
    不需要引入 embedding 模型或向量数据库。
    代价是召回不如语义检索准 —— 但对"两个 AI 的角色设定"这种
    高度结构化的内容，关键词重合反而比语义相似度更可控。
"""
from __future__ import annotations

import json
import os
import re
import shutil
import time
from datetime import datetime
from pathlib import Path

import duel
from duel import AppSpec, dump_tree, find_by_desc, iter_pkg, node_text, read_answer

import config as _config

ROOT = Path(__file__).parent

# --------------------------------------------------------------------------
# 记忆目录布局
#
#   memory/
#   ├── private/
#   │   ├── deepseek.json     源数据：DeepSeek 自己的记忆
#   │   └── chatgpt.json      源数据：ChatGPT 自己的记忆
#   ├── shared.json           派生层：由 refresh_shared() 从两份 private 重建
#   └── history/              每次覆盖前的快照，append-only
#       └── deepseek_20261210-001500.json
#
# 为什么拆开（原来是根目录一个 memory.json，三份挤一起）：
#   1. 写一份不必读写全部 —— 原来 save_facts 要 load 整体再整体覆盖，
#      写到一半被打断就是半截 JSON，三份一起坏。
#   2. shared 是缓存不是源数据，单独放一眼看出它可以删掉重建。
#   3. 事件/风格走的是**有损替换**，没有 history 就真的回不去了。
# --------------------------------------------------------------------------
MEMORY_DIR = ROOT / "memory"
PRIVATE_DIR = MEMORY_DIR / "private"
HISTORY_DIR = MEMORY_DIR / "history"
LEGACY_FILE = ROOT / "memory.json"

SCHEMA_VERSION = 1
# 下面这几个上限都从 config.json 读，改配置不用改代码。
# 读不到就退回括号里的默认值 —— 配置坏了不能挡住记忆功能。
_CFG = _config.load()

# 每个 key 最多保留多少份历史快照。留 20 份足够回溯，又不会无限增长。
HISTORY_KEEP = int(_CFG.get("history_keep", 20))
KEYS = ("deepseek", "chatgpt", "shared")

# 注入时最多挑几条事实。条目数有界 -> 种子长度有界，跑多少轮都不膨胀。
TOP_K = int(_CFG.get("top_k", 6))
# 单条事实的长度上限。事实句本来就短，超了说明抽歪了。
MAX_FACT_LEN = int(_CFG.get("max_fact_len", 60))

# 抽取事实条目的提示词。借鉴 Mem0 的抽取式思路：
# 记忆单元是"事实句"而不是"摘要段落"，每条独立、可单独检索。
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
    if not duel.seed_to(spec, prompt):
        print("  [ask] FAIL: 提示词灌入失败")
        return ""
    if not duel.send(spec):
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
    """把 app 输出的「类别|关键词|事实」行解析成结构化条目。

    容错：app 未必严格按格式输出。容忍的偏差：
      - 用中文竖线｜或顿号代替 |
      - 多了编号前缀（1. / - / *）
      - 行尾带句号或引号
    """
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
        if not fact or len(fact) > MAX_FACT_LEN:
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
    """覆盖前把旧版本存进 history/，超过 HISTORY_KEEP 份就删最老的。"""
    if not path.exists():
        return
    HISTORY_DIR.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    shutil.copy2(path, HISTORY_DIR / f"{key}_{stamp}.json")

    snaps = sorted(HISTORY_DIR.glob(f"{key}_*.json"))
    for old in snaps[:-HISTORY_KEEP]:
        old.unlink(missing_ok=True)


def migrate_legacy() -> bool:
    """把旧的单文件 memory.json 迁到 memory/ 目录。幂等，迁完删旧文件。

    旧文件整体搬到 memory/history/ 留底，不是直接丢。
    """
    if not LEGACY_FILE.exists():
        return False
    try:
        old = json.loads(LEGACY_FILE.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        print(f"  [mem] WARN: {LEGACY_FILE.name} 解析失败，未迁移，保留原文件")
        return False

    for key, val in old.items():
        if key not in KEYS or not isinstance(val, dict):
            continue
        _write_atomic(
            _key_path(key),
            {
                "schema": SCHEMA_VERSION,
                "key": key,
                "source_title": val.get("source_title", ""),
                "updated": val.get("updated", ""),
                "facts": val.get("facts") or [],
            },
        )

    HISTORY_DIR.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    LEGACY_FILE.rename(HISTORY_DIR / f"legacy_{stamp}.json")
    print(f"  [mem] 已迁移 memory.json -> memory/（原文件存进 history/）")
    return True


def load_memory() -> dict:
    """读全部记忆，返回 {key: {source_title, facts, updated}}。

    和旧版的返回结构完全一致，调用方（duel.py、retrieve、CLI）不用改。
    """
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
    """事实与主题的相关性打分。

    不用 embedding：几十条量级的结构化事实，关键词重合度足够。

    权重设计的两个考虑：
      1. 角色/设定必须每次都注入（"我是谁、我们什么关系"），
         但只给 1 分基础分，不能压过主题相关性。
         早期给 2 分，结果两个不同主题挑出的条目完全一样，
         检索等于没生效（实测）。
      2. 事件类完全靠关键词命中 —— 无关的旧事件不该占种子长度。
    """
    s = 0
    # 角色/设定/风格给 1 分基础分：它们必须每次都注入（"我是谁、我们什么关系"），
    # 但不能压过主题相关性。早期给 2 分，结果两个不同主题挑出的条目
    # 完全一样，检索等于没生效（实测）。
    if fact.get("category") in ("角色", "设定", "风格"):
        s += 1

    kws = fact.get("keywords") or []
    for k in kws:
        if k and k in topic:
            s += 5
    # 事实正文里的双字词命中主题也算
    for bigram in re.findall(r"[一-龥]{2}", topic):
        if bigram in fact.get("fact", ""):
            s += 1
    return s


def retrieve(key: str, topic: str, top_k: int = TOP_K) -> list[dict]:
    """按主题相关性挑 top_k 条事实。

    保证角色类一定入选（它们是身份锚点，缺了两个 AI 会不知道
    自己是谁），其余名额按分数竞争。
    """
    mem = load_memory()
    pool: list[dict] = []
    pool.extend(mem.get(key, {}).get("facts") or [])
    pool.extend(mem.get("shared", {}).get("facts") or [])

    if not pool:
        return []

    # 去重（private 和 shared 可能有相同条目）
    seen: set[str] = set()
    uniq: list[dict] = []
    for f in pool:
        sig = f.get("fact", "")
        if sig and sig not in seen:
            seen.add(sig)
            uniq.append(f)

    scored = sorted(uniq, key=lambda f: _score(f, topic), reverse=True)

    # 角色类无条件保留（最多 2 条），其余按分数补足。
    # 用 id 排除而不是 `not in`：后者会按值比较 dict，
    # 两条内容相同的条目会被连带误删。
    roles = [f for f in scored if f.get("category") == "角色"][: max(0, min(2, top_k))]
    role_ids = {id(f) for f in roles}
    rest = [f for f in scored if id(f) not in role_ids][: max(0, top_k - len(roles))]
    return roles + rest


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


# 「只增不减」的类别：这些是身份/世界观层面的硬设定，丢了就找不回来。
# 事件、风格仍然走替换（有损），因为它们会随对话推进而过时。
KEEP_ALWAYS = tuple(_CFG.get("keep_always", ("角色", "设定")))


def merge_facts(old: list[dict], new: list[dict]) -> list[dict]:
    """合并新旧事实：**角色/设定只增不减**，其余类别用新的替换旧的。

    背景（2026-12-09 用户要求）：旧实现是整份替换，EXTRACT_PROMPT 每次
    只让它抽 8 条，早期的核心设定（比如"胖鱼是 DeepSeek"）只要某一轮
    没被重新抽到就永久丢了 —— 这是不可逆的信息损失。

    最简实现：
      - 旧条目里 category ∈ KEEP_ALWAYS 的，原样保留
      - 新条目里同类别的追加进来，按 fact 文本去重
      - 事件/风格完全用新的覆盖

    不做语义去重（那是 embedding 的活），只做字面去重。条目数因此会
    缓慢增长，但角色/设定本身量级很小（实测个位数），不会失控。
    """
    kept = [f for f in old if f.get("category") in KEEP_ALWAYS]

    merged: list[dict] = []
    seen: set[tuple[str, str]] = set()
    # 新的在前（同一设定若被改写，以最新表述为准），旧的角色/设定补在后面。
    # 旧的事件/风格直接丢弃 —— 它们会随对话推进而过时。
    for f in list(new) + kept:
        sig = (f.get("category", ""), f.get("fact", ""))
        if sig in seen:
            continue
        seen.add(sig)
        merged.append(f)
    return merged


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
    print(f"  [upd] OK: {len(old)} -> {len(merged)} 条（角色/设定只增不减）")
    return True


def refresh_shared() -> None:
    """重建共享记忆：两份 private 的角色/设定/风格条目。

    共享层只放"两边都该知道的共同设定"，不放具体事件 ——
    事件留在各自的 private 里，避免种子长度翻倍。
    """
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


def reset_memory() -> dict[str, int]:
    """把三份记忆清空（先存快照再删），返回每个 key 清掉了多少条。

    为什么先快照：初始化是**破坏性**操作，跑完才发现 App 抽不出事实
    就只能靠 history 回滚。快照在 history/ 里，reset 不会动它。
    """
    cleared: dict[str, int] = {}
    for key in KEYS:
        path = _key_path(key)
        data = _read(path)
        n = len((data or {}).get("facts") or [])
        cleared[key] = n
        if path.exists():
            _snapshot(path, key)
            path.unlink()
            print(f"  [mem] 已清空 {path.relative_to(MEMORY_DIR)}（{n} 条，快照已存）")
    return cleared


def init_from_histories(histories: dict | None = None) -> dict[str, int]:
    """从指定的历史会话**从零**重建两份记忆。

    和 update_from_summary 的区别：
      update 是在旧记忆基础上增量合并（角色/设定只增不减）
      init    两边都抽取成功后，用历史会话中的事实覆盖旧记忆

    什么时候用 init：记忆被聊歪了（比如两个 AI 互相把对方的设定记成自己的），
    增量合并永远修不回来，因为旧条目还躺在里面。

    histories 形如 {"chatgpt": "会话标题", "deepseek": "会话标题"}，
    不传就用 HISTORIES 默认那两段。
    """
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
        print("  python memory.py init <chatgpt标题> <deepseek标题>   # 指定历史会话标题")
        print("  python memory.py extract            # 从两段历史抽取事实条目（不清空）")
        print("  python memory.py show               # 看当前记忆")
        print("  python memory.py path               # 看记忆文件存在哪")
        print("  python memory.py seed <主题>         # 预览注入新会话的种子文本")
        print("  python memory.py migrate            # 手动把旧 memory.json 迁到 memory/")
        return

    cmd = sys.argv[1]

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
        print(f"  history/  {len(snaps)} 份快照（每个 key 最多留 {HISTORY_KEEP} 份）")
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
