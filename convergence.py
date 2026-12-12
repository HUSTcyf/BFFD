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


@dataclass(frozen=True)
class Decision:
    text: str
    suggests_end: bool = False
    converged: bool = False
    summary: str = ""


@dataclass
class Convergence:
    enabled: bool = True
    use_memory: bool = False
    # 每次运行、每一方的标记均不同，转述对方的话和历史标记都不计票。
    token: str = field(default_factory=lambda: secrets.token_hex(2).upper())
    share_topic: bool = False
    pending: str = field(default="", init=False)

    def marker(self, speaker: str, *, summary_only: bool = False) -> str:
        side = {"deepseek": "D", "chatgpt": "G"}[speaker]
        label = "轮末记忆" if summary_only else "建议结束"
        return f"〔{label}-{side}{self.token}〕"

    def instructions(self, speaker: str, *, first: bool, last: bool) -> str:
        """每端首次说明规则，在各自的最后一次输入提醒随回复总结。"""
        if not ((first and self.enabled) or (last and self.use_memory)):
            return ""
        rules = ["【本次对话约定】你和另一位讨论者轮流发言。先写给对方的正文。"]
        if self.enabled:
            rules.append(
                "每轮独立判断是否还有必要继续。若问题已解决、方案已完整只待确认，"
                "或分歧已充分说明且没有新信息，请以“结论：”开头写简短完整的定案或保留的分歧，"
                "不再追问。正文后换行，单独写"
                + self.marker(speaker) + "。双方连续建议结束才会停止。"
                "有关键疑问、反例或未完成的要求时请推进讨论，不要建议结束。"
            )
        if self.use_memory:
            if last:
                condition = "若仍需讨论，改用" if self.enabled else "正文后请另起一行写"
                rules.append("这是你最后一次发言。" + condition + self.marker(speaker, summary_only=True)
                             + "。必须选用且只用一个标记。")
            rules.append(
                "仅在写标记时，紧跟标记下一行开始附上本次讨论的记忆总结，简单话题写2条，最多8条，"
                "一行一条，格式为 类别|关键词1,关键词2|事实。类别限角色、设定、风格、事件，"
                "事实每条不超过50字。不要记录流程或标记，不加标题、空行或代码框。"
            )
        else:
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
            reminder = "【对方建议收尾】请独立复核，若还有实质问题就继续讨论。"
            if not rules:
                reminder += "若同意收尾，请按约定使用自己的标记" + self.marker(speaker) + "。"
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
        return Decision(decision.text, decision.suggests_end, confirmed, decision.summary)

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
