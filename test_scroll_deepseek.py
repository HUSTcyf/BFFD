"""验证 DeepSeek 的回底定位。--current 只检查当前会话。"""
from duel import DEEPSEEK
from test_scroll_quick import main


if __name__ == "__main__":
    main(DEEPSEEK, "一年四季的河岸观察")
