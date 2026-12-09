# 大肥鱼与大肥龙 · BFFD

> Big **F**at **F**ish & **D**ragon —— 让 DeepSeek（大肥鱼）和 ChatGPT（大肥龙）
> 在你的手机上**自己对话**。

不装自动化 APK，不走 API，不花一分钱 token。纯 adb 驱动两个官方 App：
把一方的回答复制出来，灌进另一方的输入框，发出去，循环到轮数上限。

```
主题 ──▶ DeepSeek ──复制──▶ ChatGPT ──复制──▶ DeepSeek ──▶ …（到轮数上限）
              ▲                          │
              └──── 记忆抽取 + 共享刷新 ◀┘
```

两个 AI 各自带着跨会话的持久记忆，知道自己是谁、对方是谁、之前聊过什么。

## 为什么这么做

| 常见的做法 | 这个问题 | BFFD 的做法 |
|---|---|---|
| 调 API 让两个模型互聊 | 要钱、要 key、上下文全靠塞 | 用手机上的官方 App，白嫖 |
| 装自动化框架（Appium / 无障碍服务 APK） | 要装东西、要配一堆环境 | 只用 adb，零安装 |
| 让模型记住"摘要" | 越聊越长，几轮后撑爆上下文 | 存事实条目，按主题挑 top-k |

**零第三方依赖** —— 只用 Python 标准库 + adb，不需要 `pip install` 任何东西。

## 环境

| 项 | 要求 |
|---|---|
| 手机 | Android，已开 USB 调试，`adb devices` 能连上 |
| 电脑 | Python 3.10+，adb 在 PATH 里（或设环境变量 `ADB`） |
| App | DeepSeek、ChatGPT 官方客户端，均已登录 |
| 输入法 | [ADBKeyboard](https://github.com/senzhk/ADBKeyBoard)，仓库里自带 `ADBKeyboard.apk` |

## 快速开始

```bash
# 1. 确认手机连上
adb devices

# 2. 装灌中文用的输入法
adb install ADBKeyboard.apk

# 3. 跑起来
python duel.py "程序员要不要写单元测试" 2 deepseek
```

**手机设了锁屏密码的话**，脚本会在解锁这一步停下。两种办法：

```bash
# 办法一：设环境变量自动解锁（PIN 不会进仓库）
PHONE_PIN=你的密码 python duel.py "主题" 2 deepseek

# 办法二：先手动解锁手机，再跑
```

adb 不在 PATH 里时，设个环境变量（脚本也会自动探测几个常见安装位置）：

```bash
set ADB=D:\platform-tools\adb.exe        # Windows
export ADB=$HOME/platform-tools/adb      # macOS / Linux
```

跑的过程中**别碰手机** —— 脚本要点击、滑动、切 App，手动操作会打乱它的定位。

## 用法

```
python duel.py <主题> [轮数] [发起方] [no-memory]
```

| 参数 | 说明 |
|---|---|
| 主题 | 第一轮发给发起方的内容 |
| 轮数 | 最大往返轮数，默认 5 |
| 发起方 | `deepseek` 或 `chatgpt`，默认 deepseek |
| `no-memory` | 附加在末尾，关掉记忆注入和更新 |
| `no-split` | 附加在末尾，不进分屏，两个 App 全屏轮流切换 |

跑起来会自动：唤醒解锁 → 竖屏上下分屏（DeepSeek 上、ChatGPT 下）→
两个 App 各开新对话 → 互传。分屏失败会自动退回全屏模式。

跑完后脚本会回到两个 App 各抽一次事实，更新 `memory/` 并刷新共享层。

### 记忆相关命令

```bash
python memory.py path       # 看记忆文件在哪、各多少条
python memory.py show       # 打印全部记忆
python memory.py seed 主题   # 预览注入新会话的种子文本
python memory.py extract    # 从两段历史会话抽取事实
```

### 单独验证滚动定位

```bash
python test_scroll_quick.py      # ChatGPT，1200 字长文
python test_scroll_deepseek.py   # DeepSeek，1200 字长文
```

## 记忆机制

**不存摘要，存事实条目。** 每条是 `类别 | 关键词 | 事实`，注入时按主题相关性
挑 top-k（默认 6 条）。类别只有四种：角色 / 设定 / 风格 / 事件。

```
memory/
├── private/
│   ├── deepseek.json     源数据：DeepSeek 自己的记忆
│   └── chatgpt.json      源数据：ChatGPT 自己的记忆
├── shared.json           派生层：从两份 private 重建，随时可删
└── history/              每次覆盖前的快照，append-only
```

- **长度不膨胀**：种子长度由"本次挑几条"决定，与历史累积量无关。
  实测跑多轮稳定在 220~280 字。
- **角色/设定只增不减**：这两类是身份锚点，丢了就找不回来；
  事件/风格仍然用新的覆盖旧的。
- **写入是原子的**：先写临时文件再替换，覆盖前先存快照，坏文件不会拖垮整体。

`memory/` 是运行时产物，不进版本库；`memory.example/` 是结构相同的占位示例。
首次跑 `duel.py` 或 `memory.py extract` 后自动生成。

设计取舍（为什么不用摘要 + 字符上限、为什么不上向量库）见
[docs/IMPLEMENTATION.md](docs/IMPLEMENTATION.md#记忆设计)。

## 工作原理

每一轮做五件事：

1. **等 A 生成完** —— 轮询无障碍树，检测最新回答的「复制」按钮出现
2. **复制 A 的回答** —— 点它自己的「复制」按钮进系统剪贴板
3. **切到 B** —— `monkey` 拉起 App
4. **粘贴** —— 点输入框，`keyevent 279` 系统级粘贴
5. **发送** —— 按 `content-desc` 找到发送按钮点下去

所有定位都走 `content-desc` / `text` / `class`，**不写死坐标**。
滑动坐标也不是固定像素，而是从当前 App 的窗口矩形按比例推算，
所以换分辨率、换分屏比例都不用改代码。

两条主线在实现上花了最多功夫：

- **怎么保证复制的是最新那条回答**，而不是屏幕上残存的旧按钮。
- **怎么滚到长文底部**，而且全程不误触任何按钮。

细节和踩坑记录见 [docs/IMPLEMENTATION.md](docs/IMPLEMENTATION.md)。

## 目录结构

```
.
├── duel.py                    主程序：adb 封装、App 适配、滚动定位、主循环
├── memory.py                  记忆模块：抽取、存取、检索、种子构造、增量更新
├── probe.py                   拉无障碍树的探测工具，调试用
├── test_scroll_quick.py       ChatGPT 滚动定位验证
├── test_scroll_deepseek.py    DeepSeek 滚动定位验证
├── memory.example/            记忆文件格式的占位示例
├── docs/IMPLEMENTATION.md     实现要点与踩坑记录
├── ADBKeyboard.apk            灌中文用的输入法（第三方，GPL-2.0）
├── LICENSE                    MIT
└── THIRD-PARTY-NOTICES.md     第三方组件的许可证声明
```

## 已知局限

- **第 2 轮起定位靠几何判据**。第 1 轮灌进去的种子带脚本自己的 `【标记】`，
  定位最准；第 2 轮起灌的是上一轮的回答，没有标记，只能退回
  "用户消息 x1 偏右"的几何判据。实测够用，但长消息折行时会不稳。
- **只在 Android 16 + 两个 App 的中文版上实测过**。App 改版后
  `content-desc` 可能变，需要更新 `duel.py` 里 `AppSpec` 的配置。
- **必须真机 + USB**。没测过模拟器和无线调试。
- **只用竖屏分屏**。横屏在这台机器上反复出问题（设了 settings 也不生效，
  锁屏强制竖屏、分屏后又被系统改回去），所以固定竖屏上下分屏。
  坐标全是相对窗口算的，竖屏同样能用。
- **分屏下 `uiautomator dump` 只导出焦点窗口**。脚本每次操作前会先
  切焦点再抓树，抓不到会重试一次。
- **对第二个 App 补调 `moveToSideStage` 会锁屏**。所以只移动第一个 App，
  另一个靠系统自动填入。详见 [docs/IMPLEMENTATION.md](docs/IMPLEMENTATION.md#分屏)。
- **灌种子文本时会切输入法再切回**。`duel.py` 里 `SOGOU_IME` 写的是 vivo 版搜狗的包名。
  你的手机不是这个输入法时，切回会失败，手机停留在 ADBKeyboard 上，
  手动切回去即可，不影响对话流程（后续轮次走系统粘贴，不切输入法）。
- **长文下很慢**。1.1 万字回答的无障碍树极其庞大，单次 `uiautomator dump`
  要几十秒。跑长文请留足时间，别中途打断。

## 许可证

本仓库代码以 [MIT](LICENSE) 授权。

仓库里的 `ADBKeyboard.apk` 是第三方组件，来自
[senzhk/ADBKeyBoard](https://github.com/senzhk/ADBKeyBoard)，采用 **GPL-2.0**，
不属于 MIT 授权范围。详见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。

## 免责声明

这是一个自动化玩具，驱动的是你自己手机上已登录的 App。请遵守两个 App
的服务条款，控制轮数，不要拿它刷量。
