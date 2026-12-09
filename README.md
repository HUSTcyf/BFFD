# 大肥鱼与大肥龙 · Big Fat Fish & Big Fat Dragon

让 DeepSeek（大肥鱼）和 ChatGPT（大肥龙）在你手机上**自己对话**。

不装自动化 APK，不走 API，纯 adb 驱动两个官方 App：把一方的回答复制出来，
灌进另一方的输入框，发出去，循环到轮数上限。两个 AI 各自带着跨会话的
持久记忆，知道自己是谁、对方是谁、之前聊过什么。

```
主题 ──▶ DeepSeek ──复制──▶ ChatGPT ──复制──▶ DeepSeek ──▶ ...（到轮数上限）
              ▲                          │
              └──── 记忆抽取 + 共享刷新 ◀┘
```

## 环境

| 项 | 要求 |
|---|---|
| 手机 | Android，已开 USB 调试，adb 能连上 |
| 电脑 | Python 3.10+，adb 在 PATH 里（或设环境变量 `ADB`） |
| App | DeepSeek、ChatGPT 官方客户端，均已登录 |
| 输入法 | 装 [ADBKeyboard](https://github.com/senzhk/ADBKeyBoard)（`ADBKeyboard.apk` 已在仓库里），用来灌中文 |

```bash
# Windows 上 adb 不在 PATH 时
set ADB=D:\platform-tools\adb.exe

adb devices                      # 确认连上
adb install ADBKeyboard.apk      # 装灌字用的输入法
```

只依赖 Python 标准库，不需要 `pip install` 任何东西。

## 用法

```bash
python duel.py "程序员要不要写单元测试" 2 deepseek
#            └─ 主题 ────────────────┘ └轮数┘ └发起方┘
```

| 参数 | 说明 |
|---|---|
| 主题 | 第一轮发给发起方的内容 |
| 轮数 | 最大往返轮数，默认 5 |
| 发起方 | `deepseek` 或 `chatgpt`，默认 deepseek |
| `no-memory` | 附加在末尾，关掉记忆注入和更新 |

跑完后脚本会回到两个 App 各抽一次事实、更新 `memory/` 下的记忆，并刷新共享层。

### 单独测滚动定位

```bash
python test_scroll_quick.py      # ChatGPT，1200 字长文
python test_scroll_deepseek.py   # DeepSeek，1200 字长文
```

## 记忆机制

**不存摘要，存事实条目。** 每条是 `类别 | 关键词 | 事实`，注入时按主题
相关性挑 top-k（默认 6 条）。

为什么不沿用"摘要 + 硬性字符上限"：

- 摘要形态的长度随历史累积线性增长 —— 实测跑三次从 158 字涨到 680 字，
  种子 1428 字把回答挤出屏幕，复制按钮定位随之出错
- 条目形态的长度由"本次挑几条"决定，跑 100 轮也不膨胀（实测稳定 220~270 字）
- 硬性字符限制不是业界主流。主流是结构化记忆单元 + 按需检索：
  Mem0（事实句）、Letta（memory block 分 core/recall/archival）、
  Zep（带 valid_at/invalid_at 的时序事实）、A-MEM（Zettelkasten 原子笔记）

不用向量库：几十条量级的结构化事实，关键词重合度打分足够，
单机零依赖是这个项目的立身之本。

**角色/设定只增不减。** `KEEP_ALWAYS = ("角色", "设定")` 这两类旧条目在
每轮更新时保留并按 `(category, fact)` 去重；事件/风格仍用新的覆盖。
原因：抽取提示词每次只让 AI 抽 8 条，早期核心设定（比如"大肥鱼是 DeepSeek"）
只要某一轮没被重新抽到，整份替换就会把它永久丢掉。

### 记忆存在哪

记忆在项目内的 `memory/` 子目录，不落在别处：

```
memory/
├── private/
│   ├── deepseek.json     源数据：DeepSeek 自己的记忆
│   └── chatgpt.json      源数据：ChatGPT 自己的记忆
├── shared.json           派生层：由 refresh_shared() 从两份 private 重建
└── history/              每次覆盖前的快照，append-only
    └── deepseek_20261210-001820.json
```

单文件结构：

```json
{
  "schema": 1,
  "key": "deepseek",
  "source_title": "胖鱼是DeepSeek",
  "updated": "2026-12-10 00:11",
  "facts": [{"category": "角色", "keywords": ["大肥鱼"], "fact": "..."}]
}
```

存取约定：

- **写单个文件，不整体重写**。早期版本三份挤在根目录一个 `memory.json`，
  改一份要把三份全读出来再全写回去，中途被打断就是半截 JSON、三份一起坏。
- **原子写**。先写 `.tmp` 再 `os.replace`，不会留下半截文件。
- **覆盖前先快照**。事件/风格是有损替换，没有 `history/` 就真的回不去了。
  每个 key 最多留 20 份（`HISTORY_KEEP`），超了删最老的。
- **`shared.json` 是缓存不是源数据**，随时可以删掉重建。
- **坏文件不致命**。某个 JSON 解析失败时按空处理并告警，其余两份照常读。
- **旧版自动迁移**。检测到根目录有 `memory.json` 就自动迁到 `memory/`，
  原文件搬到 `history/legacy_*.json` 留底。

`memory/` 不进版本库（是运行时产物），`memory.example/` 是结构相同的占位示例。
首次运行 `python memory.py extract` 或跑一轮 `duel.py` 后会自动生成 `memory/`。

```bash
python memory.py path      # 看记忆文件在哪、各多少条
python memory.py show      # 打印全部记忆
python memory.py migrate   # 手动迁移（正常情况下 load 时自动做）
```

## 实现要点

所有定位都走 `content-desc` / `text` / `class`，**不写死坐标** ——
竖屏、横屏、分屏下 bounds 全变，但 desc 和 text 不变。唯一的例外是滑动
起止点（见下）。

### 滑动定位：只有滑动，零 tap

早期版本点 app 自带的「滚动到底部 / 转至底部」箭头，踩了一串坑：

| 坑 | 现象 |
|---|---|
| 点一次只滚一屏 | 1.1 万字长文要滚十几二十次 |
| 箭头消失 ≠ 到底 | 它会自己淡出，屏幕可能还停在中间章节 |
| 同一坐标连点无效 | 点完一次就淡出，再点只是点在正文上 |
| **会误触操作行** | 箭头淡出后固定坐标的落点正好是操作行，实测误触了「分享」 |
| 滑动起点太近输入框 | y=1400 会聚焦输入框、弹软键盘、往框里乱打字，甚至把 app 挤回首页 |

所以最终方案**彻底放弃箭头**——滑动是拖动，不会触发任何按钮。
滑动安全区 `SWIPE_FROM=(630,1100) -> SWIPE_TO=(630,400)`，每轮开头
`keyevent 111` 收一次软键盘。

**三条到底判据，全部来自无障碍树：**

1. **按钮可见 = 成功**。`find_last_copy_button` 已保证"操作行在最后一条
   正文之后"，也就是屏幕上最后一个操作行。
2. **箭头在 = 一定没到底**，继续滑。（"箭头消失"不可靠，但反过来可靠：
   app 只在没到底时才显示它。）
3. **可见节点指纹连续两轮不变 = 滚不动了 = 到底**，停下报定位失败。
   指纹必须排除 `bounds=[0,0][0,0]` 的节点，否则永远"相同"会一滑就误判。

### 按钮归属：三层判据

"存在复制按钮"远远不够 —— 旧回答的操作行可能还在屏幕上，屏幕上有两条
回答时旧按钮可见而新的被挤出屏幕，app 还会随机弹评价条。

1. **操作行识别（结构特征）**：同一 y 上 ≥3 个短 desc 且包含 `done_desc`。
   只用"≥3 个 desc"太宽 —— 输入框行和底部导航也满足。
2. **定位最后一条回答正文**：复用 `read_answer` 的正文判定，
   保证"读"和"点"指向同一条回答。
3. **按钮必须在最后一条正文之后**。评价条用结构特征识别
   （同 y 恰好 2 个 desc 且都是是/否 + 附近有问号结尾文本 + 在输入框上方），
   不靠文本黑名单 —— 实测弹过两种不同文案，说明是随机的。

### 两个 App 的差异

| | DeepSeek | ChatGPT |
|---|---|---|
| 回答正文在 | `text` | `content-desc`（`text` 被截断在 ~69 字） |
| 到底按钮 desc | 转至底部 | 滚动到底部 |
| 箭头位置 | 右下角 | 中间偏下 |
| 发送按钮 desc | 发送 | 发送消息 |
| 新建对话 | 「开启新对话」一步到位 | 先「导航菜单」再「新建」 |
| 未聚焦输入框 | 占位符 TextView「发消息或按住说话」 | desc「询问 ChatGPT」 |
| 操作行 | 复制/喜欢/不喜欢/分享/本轮用量/重新生成 | 复制/回复优秀/回复不佳/朗读/分享/更多操作 |

`node_text()` 取 desc 和 text 里较长的那个，两个 App 都能拿到完整正文。

### 长文下 dump 很慢

1.1 万字回答的树非常巨大（整篇文本都在树里），`uiautomator dump` 单次
要几十秒，超时还会写出空文件。所以：

- `dump_tree` 超时给 120s，失败重试 2 次，连续失败返回空树而不是抛异常
- 滚动一轮内绝不 dump，一轮跑完才 dump 一次

### 已知局限

- **第 2 轮起定位靠几何判据**。第 1 轮灌进去的种子带 `【标记】`，
  `_is_injected` 认得，定位最准。第 2 轮起灌进去的是上一轮的回答，
  文本里没有脚本自己的标记，只能退回"用户消息 x1 偏右"的几何判据。
  实测够用，但长消息折行时会不稳。
- **只在 Android 16 + 两个 App 的中文版上实测过**。App 改版后
  `content-desc` 可能变，需要更新 `AppSpec` 里的配置。
- **必须真机 + USB**。不支持和模拟器或无线调试（`input` 命令能跑，
  但没测过）。

## 文件

| 文件 | 作用 |
|---|---|
| `duel.py` | 主程序：adb 封装、节点工具、App 适配配置、滚动定位、主循环 |
| `memory.py` | 记忆模块：历史会话抽取、事实存取、关键词检索、种子构造、增量更新 |
| `memory/` | 记忆目录（运行时生成，不入库）：`private/` 源数据、`shared.json` 派生层、`history/` 快照 |
| `memory.example/` | 记忆文件的占位示例，结构与 `memory/` 完全一致 |
| `probe.py` | 拉树探测工具，调试用 |
| `test_scroll_quick.py` | ChatGPT 滚动定位验证 |
| `test_scroll_deepseek.py` | DeepSeek 滚动定位验证 |
| `ADBKeyboard.apk` | 灌中文用的输入法 |
| `_archive/` | 调试期抓的树和截图，留档用，不参与运行 |
