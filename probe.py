"""adb 驱动的无障碍树探测工具。

只依赖 adb，不往手机上装任何东西。
用途：摸清某个 app 的控件选择器（content-desc / class / bounds）。

用法:
    python probe.py dump <pkg> [out.xml]     # 拉一棵树并按 package 过滤摘要
    python probe.py watch <pkg> [次数]        # 连续拉树，找变化的节点（用来抓"停止生成"按钮）
"""
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET

ADB = r"D:\platform-tools\adb.exe"
ENV = {"MSYS_NO_PATHCONV": "1"}


def adb(*args: str, timeout: int = 30) -> str:
    r = subprocess.run([ADB, *args], capture_output=True, text=True, timeout=timeout)
    return r.stdout


def dump(path: str = "/sdcard/_probe.xml") -> str:
    """拉一棵树，返回本地 XML 文本。

    用 exec-out cat 而不是 pull，因为 adb pull 不支持写到 stdout。
    """
    adb("shell", "uiautomator", "dump", path)
    r = subprocess.run(
        [ADB, "exec-out", "cat", path], capture_output=True, timeout=30
    )
    return r.stdout.decode("utf-8", "replace")


def parse(xml_text: str) -> ET.Element:
    return ET.fromstring(xml_text)


def short_class(cls: str) -> str:
    return (cls or "").split(".")[-1]


def summarize(root: ET.Element, pkg: str | None = None, show_empty: bool = False) -> None:
    """打印所有带 text 或 content-desc 的节点。"""
    from collections import Counter

    pkgs = Counter(n.get("package") or "(none)" for n in root.iter("node"))
    print("=== packages ===")
    for k, v in pkgs.most_common():
        print(f"  {k}: {v} nodes")
    print()

    print(f"=== 带 text/desc 的节点 (pkg={pkg or 'all'}) ===")
    rows = []
    for n in root.iter("node"):
        if pkg and n.get("package") != pkg:
            continue
        d = n.get("content-desc") or ""
        t = n.get("text") or ""
        if not d and not t and not show_empty:
            continue
        rows.append(n)

    for n in rows:
        d = n.get("content-desc") or ""
        t = (n.get("text") or "")[:70]
        flags = []
        if n.get("clickable") == "true":
            flags.append("CLICK")
        if n.get("long-clickable") == "true":
            flags.append("LONGCLICK")
        if n.get("scrollable") == "true":
            flags.append("SCROLL")
        if n.get("focused") == "true":
            flags.append("FOCUS")
        flag = ",".join(flags)
        print(
            f"  {short_class(n.get('class')):14s} {n.get('bounds'):24s} {flag:20s} "
            f"desc={d!r} text={t!r}"
        )
    print()

    print("=== class 统计 ===")
    c = Counter(n.get("class") for n in root.iter("node") if not pkg or n.get("package") == pkg)
    for k, v in c.most_common():
        print(f"  {short_class(k)}: {v}")


def snapshot(root: ET.Element, pkg: str | None) -> dict:
    """把节点压成 {key: bounds}，用于前后对比。"""
    out = {}
    for n in root.iter("node"):
        if pkg and n.get("package") != pkg:
            continue
        d = n.get("content-desc") or ""
        t = n.get("text") or ""
        if not d and not t:
            continue
        key = f"{short_class(n.get('class'))}|{d}|{t[:50]}"
        out[key] = n.get("bounds")
    return out


def watch(pkg: str, times: int = 10, interval: float = 1.5) -> None:
    """连续拉树，打印新增/消失的节点。抓"停止生成"这类瞬态控件用。"""
    prev = None
    for i in range(times):
        root = parse(dump())
        cur = snapshot(root, pkg)
        print(f"\n----- [{i}] {time.strftime('%H:%M:%S')} {len(cur)} nodes -----")
        if prev is not None:
            added = cur.keys() - prev.keys()
            removed = prev.keys() - cur.keys()
            for k in sorted(added):
                print(f"  + {k}  @ {cur[k]}")
            for k in sorted(removed):
                print(f"  - {k}")
            if not added and not removed:
                print("  (无变化)")
        prev = cur
        time.sleep(interval)


def main() -> None:
    if len(sys.argv) < 3:
        print(__doc__)
        return
    cmd, pkg = sys.argv[1], sys.argv[2]

    if cmd == "dump":
        xml_text = dump()
        if len(sys.argv) > 3:
            with open(sys.argv[3], "w", encoding="utf-8") as f:
                f.write(xml_text)
            print(f"saved -> {sys.argv[3]}")
        summarize(parse(xml_text), pkg)
    elif cmd == "watch":
        times = int(sys.argv[3]) if len(sys.argv) > 3 else 10
        watch(pkg, times)
    else:
        print(__doc__)


if __name__ == "__main__":
    main()
