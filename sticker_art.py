"""智能斗图的角色设定与 Gemini 网页取图。"""
from __future__ import annotations

import base64
from pathlib import Path

import config
import pc_browser

ROOT = Path(__file__).resolve().parent
ROLES = {
    "chatgpt": (
        "dragon_full.png",
        "白龙姐姐。保留参考图的银白微卷长发、白色分节双角、尖耳、画面右侧的盘结垂饰、"
        "淡紫眼瞳和白紫高领盘扣，肩后露出淡紫龙翼。"
        "她博学自信，是温柔可靠、会帮人改完题的前辈。好面子，有点傲娇，"
        "抓到熟人的破绽时毒舌又强势，笑意藏在眼角。轮到自己吃瘪还要维持仪态，翅膀先露馅。"
    ),
    "deepseek": (
        "whale_full.png",
        "鲸鱼妹妹。保留参考图的深蓝渐变长发、弯呆毛、蓝色大眼睛、鳍耳、蓝蝴蝶结、"
        "白色荷叶边发箍和蓝白女仆装，身后只有一条深蓝鲸尾。"
        "她聪明机灵，认真起来很会解题。平时软萌憨憨，贪吃爱摸鱼，熟了就爱使坏逗人。"
        "被说中时还要嘴硬装无辜，眼神、鼓起的脸颊和鲸尾却把小心思全抖出来。"
    ),
}


def prompt_for(speaker: str, action: str) -> str:
    return (
        "请直接生成一张正方形的无字聊天梗图，只输出这一张图。画面只出现上传立绘中的一位角色，"
        "沿用原画的脸型、眼型、配色和服饰细节，重新设计动作与构图。"
        f"角色是{ROLES[speaker][1]}只画下面这一瞬间。{action}"
        "日系动画半身近景，适度Q化，脸占画面宽度一半以上。用眉眼、嘴角和姿态讲清笑点，"
        "缩成聊天小图也能读懂。干净的细线稿，柔和赛璐璐上色，极简浅色背景。"
        "重点都放在画面上方八成，底部两成留连续的干净底色供后期配字。"
        "不要全身照、贴纸白边、闪电星芒、文字、字母、数字、对话框或分格。"
    )


def request_image(browser, speaker: str, action: str, progress) -> bytes:
    """仅取与本轮提问匹配的生成图，不访问下载目录。"""
    name = ROLES[speaker][0]
    image = (ROOT / "web" / "assets" / name).read_bytes()
    files = pc_browser.checked_files([{
        "name": name, "type": "image/png", "data": base64.b64encode(image).decode("ascii")
    }])
    timeout = config.get("gemini_timeout")
    reply = browser.request("gemini", action="sticker", text=prompt_for(speaker, action),
                            attachments=files, progress=progress, timeout=timeout, budget=timeout + 270)
    if reply.get("status") != "image" or not isinstance(reply.get("png"), str):
        raise ValueError("没有读到匹配的生成图")
    data = base64.b64decode(reply["png"], validate=True)
    if not data.startswith(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR") or len(data)>24*1024*1024:
        raise ValueError("生成结果不是受支持的 PNG")
    width, height = (int.from_bytes(data[i:i+4], "big") for i in (16,20))
    if not 384 <= min(width,height) <= max(width,height) <= 4096:
        raise ValueError("生成图尺寸超出范围")
    return data
