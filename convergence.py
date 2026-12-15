"""让两端独立判断是否值得再聊一轮。只解析已校验的整条回复。"""
from __future__ import annotations

from dataclasses import dataclass, field
import re
import secrets


_MARK = re.compile(r"〔(?:建议结束|轮末记忆)-[A-Za-z0-9]+〕")
_FACT_START = r"(?:(?:[-*•]|\d{1,2}[.、)）])[ \t]*)?(?:角色|设定|风格|事件)[ \t]*[|｜丨]"
_FACT = re.compile(_FACT_START + r"[^|｜丨\n]+[|｜丨].+")


def _summary_lines(tail: str) -> list[str]:
    # ChatGPT 复制时可能把段内换行变成空格。仅在下一个类别和竖线前重建边界。
    tail = re.sub(r"[ \t]+(?=" + _FACT_START + ")", "\n", tail.strip())
    return [line.strip() for line in tail.splitlines() if line.strip()]


def contains_notes(text: str) -> bool:
    """发送前的独立检查，兼容破损的标记和折叠的换行。"""
    possible_footer = "建议结束-" in text or "轮末记忆-" in text or text.startswith("结论：")
    return possible_footer and bool(_FACT.search(text))


def contains_footer(text: str) -> bool:
    """公开正文不应再带内部标记或未分离的记忆。"""
    return "〔建议结束-" in text or "〔轮末记忆-" in text or contains_notes(text)


def _inside_fence(text: str) -> bool:
    """未闭合的 Markdown 代码块里的末行也是示例，不能算表态。"""
    fence = ""
    for line in text.splitlines():
        if fence:
            end = line.strip()
            if len(end) >= len(fence) and not end.strip(fence[0]):
                fence = ""
        elif match := re.match(r" {0,3}(`{3,}|~{3,})", line):
            fence = match[1]
    return bool(fence)


_OPTIONAL = ("表情可选，请根据上下文自行决定。大多数时候只写正文，普通讲解、推导和列举时省略。"
             "遇到反转、调侃或明显的情绪变化，确实能增添趣味时才偶尔用一个。"
             "避免连续配图、重复同一个梗或跟着对方机械斗图。")
STICKER_RULE = (_OPTIONAL + "需要时在正文结束后另起一行写【表情：短句】，短句用 1 到 8 个汉字，"
                "不加引号、代码框或链接。由本地程序配图，不用时整行省略。")
_REACTION = {
    "chatgpt": "白龙姐姐，博学、温柔又好面子的前辈，神态矜持，龙翼会暴露真实情绪",
    "deepseek": "鲸鱼妹妹，机灵、爱摸鱼又嘴硬，鳍耳、脸颊或鲸尾会暴露小心思",
}


def _smart_sticker_rule(speaker: str) -> str:
    return ("本轮你是" + _REACTION[speaker] + "。只说你自己的话，不代写对方的台词或反应。"
            + _OPTIONAL + "想配图时，正文后空一行，依次单独写两行【表情：短句】和【画面：动作描述】，"
            "不配图时两行都省略。短句用1到8个汉字。画面只画你自己。"
            "用60到120字写一个定格瞬间，写明本轮特有道具的名称、形状和位置，写清眉眼、嘴角、手势与真实情绪的反差。"
            "如果换个话题也能用，补一个本轮独有的动作细节。画面会交给画师，勿复述原文、记忆或文件，"
            "不要链接、画中文字、分镜或代码框。画面行后停笔，只可再附约定的收尾或记忆标记。")


def split_scene(text: str) -> tuple[str, str]:
    """智能斗图专用。保留官网原尾行用于核对，转发和点评只读前面的公开发言。"""
    match = re.search(r"(?m)^【表情[：:][^】\r\n]*】(?=\s*【画面[：:])", text)
    if match:
        cut = match.end()
    else:
        # 没有独立的短句时也不转发孤立的末尾画面行，但不把正文中的示例当成指令。
        match = re.search(r"(?:^|\n)[ \t]*【画面[：:][^\r\n]*】\s*\Z", text)
        if not match:
            return text, ""
        cut = match.start()
    body = text[:cut].rstrip()
    if _inside_fence(body):
        return text, ""
    tail = text[cut:].strip()
    if contains_footer(tail):
        return "", ""
    return body, tail


@dataclass(frozen=True)
class Decision:
    text: str
    suggests_end: bool = False
    converged: bool = False
    summary: str = ""
    scene: str = ""


@dataclass
class Convergence:
    enabled: bool = True
    use_memory: bool = False
    # 每次运行、每一方的标记均不同，转述对方的话和历史标记都不计票。
    token: str = field(default_factory=lambda: secrets.token_hex(2).upper())
    share_topic: bool = False
    stickers: bool | str = False
    pending: str = field(default="", init=False)

    def marker(self, speaker: str, *, summary_only: bool = False) -> str:
        side = {"deepseek": "D", "chatgpt": "G"}[speaker]
        label = "轮末记忆" if summary_only else "建议结束"
        return f"〔{label}-{side}{self.token}〕"

    def instructions(self, speaker: str, *, first: bool, last: bool) -> str:
        """首次说明如何展开讨论。各自最后一次发言时提醒收束，轮数上限由主循环控制。"""
        if not ((first and (self.enabled or self.stickers)) or (last and (self.enabled or self.use_memory))):
            return ""
        rules = ["【本次对话约定】你和另一位讨论者轮流发言。先写给对方的正文。"]
        if self.stickers == "gemini":
            rules.append(_smart_sticker_rule(speaker))
        elif self.stickers:
            rules.append(STICKER_RULE + "若有收尾或记忆标记，表情行排在标记之前。")
        if self.enabled:
            rules.append(
                "围绕原题充分交流。先提出具体看法和理由，再接住对方的细节，补充新信息、例子或反例，"
                "检验彼此的判断。闲聊、创作或游戏就顺着对方的梗推进情节或玩法。"
                "不要为凑轮数重复观点或刻意追问。"
            )
            if last:
                rules.append("这是你最后一次发言。给出目前最有用的答案，尚未谈妥的地方如实保留分歧。")
            else:
                rules.append("还没听到对方回应你的看法时，先留一个值得接着聊的切入点，不写结束标记。")
            rules.append(
                "只有双方都对彼此的关键观点作过实质回应，能说清具体共识及理由，"
                "原题要求已满足且没有重要遗漏时，才可建议结束。"
                "此时以“结论：”开头简述共识和依据，不再追问。正文后换行，单独写"
                + self.marker(speaker) + "。双方连续建议结束才会停止。"
            )
        if self.use_memory:
            if last:
                condition = "本次不建议结束时，正文后另起一行改用" if self.enabled else "这是你最后一次发言。正文后请另起一行写"
                rules.append(condition + self.marker(speaker, summary_only=True)
                             + "。必须选用且只用一个标记。")
            rules.append(
                "仅在写标记时，紧跟标记下一行开始附上本次讨论的记忆总结，简单话题写2条，最多8条，"
                "一行一条，格式为 类别|关键词1,关键词2|事实。类别限角色、设定、风格、事件，"
                "事实每条不超过50字。不要记录流程或标记，不加标题、空行或代码框。"
            )
        elif self.enabled:
            rules.append("标记必须独占末行。")
        return "".join(rules)

    def next_prompt(self, speaker: str, topic: str, reply: Decision, round_no: int, limit: int,
                    *, resuming: bool = False) -> str:
        """首次给第二方补上主题。轮到同一方再发言要隔两轮。"""
        first = round_no == 2 or resuming
        rules = self.instructions(speaker, first=first, last=round_no + 2 > limit)
        context = []
        if resuming:
            context.append("【恢复对话】沿用本会话继续讨论，不要重复以前的回答。"
                           "从现在起只遵守本次收尾约定，不再附加记忆或旧标记。")
        if first and (rules or self.share_topic):
            # 即使关闭记忆和自动收尾，后手也要知道原题里的游戏规则。
            context.append(f"【本轮主题】{topic}")
        if rules:
            context.append(rules)
        if reply.suggests_end:
            reminder = ("【对方建议收尾】请独立复核。对照原题和双方发言，检查这份结论有没有遗漏、反例或未经确认的假设。"
                        "不要附和。若双方尚未形成共识或仍有重要缺口，请补充最有价值的一点，不写结束标记。")
            if not rules:
                reminder += "确认信息充分且已达成共识后，按约定使用自己的标记" + self.marker(speaker) + "。"
            context.append(reminder)
        if not context:
            return reply.text
        return "\n\n".join([*context, "【对方发言】\n" + reply.text])

    def needs_local_read(self, visible: str, remaining: int) -> bool:
        """对方已提议、已到末轮或可能附有总结时，必须在发言端读完才能切换。"""
        return (bool(self.pending) or remaining == 0 or "〔建议结束-" in visible or "〔轮末记忆-" in visible
                or (self.use_memory and (remaining == 1 or bool(_FACT.search(visible)))))

    def complete_on_screen(self, speaker: str, visible: str) -> bool:
        """首句和收尾标记都可见的短结论，可直接读取，避免使用手机剪贴板。"""
        if not self.enabled or not visible.startswith("结论：") or "\ufffc" in visible:
            return False
        decision = self._parse(speaker, visible, visible)
        return decision.suggests_end and (not self.use_memory or bool(decision.summary))

    def assess(self, speaker: str, reply: str, visible: str = "") -> Decision:
        """只接受独立标记行，后面只可附记忆。普通回复会撤销上一轮建议。"""
        decision = self._parse(speaker, reply, visible)
        confirmed = decision.suggests_end and bool(self.pending) and self.pending != speaker
        self.pending = speaker if decision.suggests_end else ""
        text, scene = split_scene(decision.text) if self.stickers == "gemini" else (decision.text, "")
        return Decision(text, decision.suggests_end, confirmed, decision.summary, scene)

    def _parse(self, speaker: str, reply: str, visible: str) -> Decision:
        match = _MARK.search(reply)
        if not match or not (self.enabled or self.use_memory):
            return Decision(reply)
        marker = match[0]
        body, _, tail = reply.partition(marker)
        lines = _summary_lines(tail)
        # 对端粘贴可能丢换行。此时要求在源回复中看到独立标记行，或有完整的结构化尾注。
        facts = self.use_memory and bool(lines) and all(_FACT.fullmatch(line) for line in lines)
        standalone = body.endswith("\n") or (
            body.endswith(" ") and (marker in visible.splitlines() or facts)
        )
        if (not standalone or not body.strip() or _inside_fence(body) or _MARK.search(tail)
                or (lines and (not facts or not tail[0].isspace()))):
            return Decision(body.rstrip() if contains_notes(reply) else reply)
        summary = "\n".join(lines)
        if marker == self.marker(speaker, summary_only=True) and self.use_memory:
            return Decision(body.rstrip(), summary=summary)
        if not self.enabled or marker != self.marker(speaker):
            return Decision(body.rstrip() if lines else reply)
        return Decision(body.rstrip(), True, summary=summary)
