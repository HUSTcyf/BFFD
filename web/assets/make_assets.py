"""把下载的立绘处理成前端要的三种素材。

输入是白底全身立绘（moegirl 上的原图），前端需要：
  1. 头像     —— 裁到脸部，透明底，圆形显示时不会带白边
  2. 立绘装饰 —— 全身，去白底，PNG 带 alpha
  3. 缩略图   —— 给历史列表用的小图

去白底用「泛洪填充」而不是「颜色阈值」：阈值会把角色身上的白色
（龙娘的礼服、鲸鱼娘的女仆围裙）一起抠掉。泛洪只从四角出发，
碰到非白就停，所以只有真正连到边缘的背景被去掉。
"""
from __future__ import annotations

import sys
from collections import deque
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw, ImageFilter

ASSETS = Path(__file__).parent
WHITE_TOL = 26  # 泛洪时"算白色"的容差


def _flood_alpha(im: Image.Image, tol: int = WHITE_TOL) -> Image.Image:
    """从四角泛洪，把连通的白色背景变成透明。"""
    im = im.convert("RGBA")
    w, h = im.size
    px = im.load()

    def is_white(x: int, y: int) -> bool:
        r, g, b, _a = px[x, y]
        return r > 255 - tol and g > 255 - tol and b > 255 - tol

    seen = bytearray(w * h)
    q: deque[tuple[int, int]] = deque()

    for sx, sy in ((0, 0), (w - 1, 0), (0, h - 1), (w - 1, h - 1)):
        if is_white(sx, sy):
            q.append((sx, sy))
            seen[sy * w + sx] = 1

    while q:
        x, y = q.popleft()
        px[x, y] = (255, 255, 255, 0)
        for nx, ny in ((x + 1, y), (x - 1, y), (x, y + 1), (x, y - 1)):
            if 0 <= nx < w and 0 <= ny < h and not seen[ny * w + nx]:
                if is_white(nx, ny):
                    seen[ny * w + nx] = 1
                    q.append((nx, ny))
    return im


def _trim(im: Image.Image) -> Image.Image:
    """裁掉四周全透明的边。"""
    bbox = im.getbbox()
    return im.crop(bbox) if bbox else im


def _soften_edge(im: Image.Image) -> Image.Image:
    """把抠图边缘的锯齿磨掉一点。

    泛洪是像素级的，边缘会有一圈半白半色的硬边。做法：把 alpha 通道
    稍微模糊再放大对比度，白边就淡掉了。
    """
    r, g, b, a = im.split()
    a = a.filter(ImageFilter.GaussianBlur(0.8))
    a = a.point(lambda v: 0 if v < 90 else min(255, int((v - 90) * 1.6)))
    return Image.merge("RGBA", (r, g, b, a))


def _circle(im: Image.Image) -> Image.Image:
    """裁成圆形（正方形居中取最大内切圆，四角透明）。

    头像本来就是圆的，直接在素材里切好，前端不用再套 border-radius，
    也就不会出现"方图被 CSS 硬切成圆"时边缘露出的锯齿。
    """
    side = min(im.size)
    left = (im.width - side) // 2
    top = (im.height - side) // 2
    im = im.crop((left, top, left + side, top + side))

    # 4 倍超采样画蒙版再缩小，边缘才平滑
    big = Image.new("L", (side * 4, side * 4), 0)
    ImageDraw.Draw(big).ellipse((0, 0, side * 4 - 1, side * 4 - 1), fill=255)
    mask = big.resize((side, side), Image.LANCZOS)

    r, g, b, a = im.split()
    a = ImageChops.multiply(a, mask)
    return Image.merge("RGBA", (r, g, b, a))


def build(src: str, tag: str, face_box: tuple[float, float, float, float]) -> None:
    """face_box 是脸部在原图里的相对坐标 (x1, y1, x2, y2)，0~1。"""
    im = Image.open(ASSETS / src)
    print(f"[{tag}] 原图 {im.size}")

    # 1. 立绘：去白底 + 裁边 + 缩到网页够用的尺寸
    cut = _soften_edge(_trim(_flood_alpha(im)))
    target_h = 1400
    if cut.height > target_h:
        r = target_h / cut.height
        cut = cut.resize((int(cut.width * r), target_h), Image.LANCZOS)
    cut.save(ASSETS / f"{tag}_full.png", optimize=True)
    print(f"[{tag}] 立绘 {cut.size} -> {tag}_full.png")

    # 2. 头像：从**原图**按脸框裁（先裁再抠，脸部细节更干净），再切圆
    w, h = im.size
    x1, y1, x2, y2 = face_box
    box = (int(x1 * w), int(y1 * h), int(x2 * w), int(y2 * h))
    face = _soften_edge(_trim(_flood_alpha(im.crop(box))))
    avatar = _circle(face).resize((512, 512), Image.LANCZOS)
    avatar.save(ASSETS / f"{tag}_avatar.png", optimize=True)
    print(f"[{tag}] 头像 {avatar.size} -> {tag}_avatar.png")

    # 3. 缩略图：立绘缩到 256 高
    thumb = cut.copy()
    thumb.thumbnail((256, 256), Image.LANCZOS)
    thumb.save(ASSETS / f"{tag}_thumb.png", optimize=True)
    print(f"[{tag}] 缩略 {thumb.size} -> {tag}_thumb.png")


if __name__ == "__main__":
    # 脸部相对坐标，从原图目测。圆会切掉四角，所以框要比脸略大一点。
    # 龙娘的脸在原图里偏下，y 要往下放，否则下巴被切掉。
    build("whale.png", "whale", (0.29, 0.025, 0.73, 0.195))
    build("dragon.jpg", "dragon", (0.31, 0.035, 0.67, 0.205))
    print("\n完成")
