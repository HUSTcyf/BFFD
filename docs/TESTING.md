# BFFD 测试与验收

[项目首页](../README.md) · [使用指南](USAGE.md) · [实现与接口](IMPLEMENTATION.md)

## 自动回归

在项目根目录执行。自动测试使用临时数据、虚构对话和替代页面，不需要登录账号、连接手机或发送真实消息。

### Python 快速检查

```sh
python -m unittest discover
```

只需要 Python 3.10+，未指定 `BFFD_CHROME_TESTS=1` 时会跳过 Chrome 进程联调。按模块运行可用 `python -m unittest tests.test_resume -v`。

### 控制台、浏览器驱动和进程联调

开发测试需要 Node.js 20+、Chrome 和开发依赖。日常使用扩展无需安装 Playwright。下面是 Windows PowerShell 命令。其他终端可用 `npm`。

```powershell
npm.cmd ci --prefix browser
npm.cmd test --prefix browser
$env:BFFD_CHROME_TESTS = '1'
python -m unittest discover
Remove-Item Env:BFFD_CHROME_TESTS
```

Chrome 位于自定义目录时用 `BFFD_CHROME` 指定程序的完整路径。普通回归默认跳过通过命令行加载扩展的用例。要验证真实扩展，另备支持加载未打包扩展的 [Chrome for Testing](https://googlechromelabs.github.io/chrome-for-testing/)。将示例路径改为测试浏览器路径。

```powershell
$env:BFFD_EXTENSION_CHROME = 'D:\tools\chrome-win64\chrome.exe'
$env:BFFD_EXTENSION_IDLE = '1'
npm.cmd test --prefix browser
Remove-Item Env:BFFD_EXTENSION_CHROME, Env:BFFD_EXTENSION_IDLE
```

- [浏览器测试](../browser/test/) 用隔离的 Chrome 上下文和[模拟页面](../browser/test/offline.mjs)。前端直接读取仓库里的 HTML、JS、CSS 与图片。
- [真实扩展联调](../browser/test/extension.test.mjs) 用临时资料启动测试浏览器，加载项目中的扩展和正式 Node 连接程序。本机配对请求使用实际回环端口，三站页面由测试替代。设置 `BFFD_EXTENSION_IDLE=1` 时，配对后额外等待 36 秒，再检查原页面是否仍可用。
- [Python 进程联调](../tests/test_offline_chrome.py) 使用[测试驱动](../browser/test/worker.mjs) 启动断网 Chrome。用临时目录替代配置、记忆、历史与登录资料。测试浏览器以无窗口模式运行，启动参数由测试驱动负责。
- 这些用例不访问官网，无法据此判断真实账号、验证状态或线上网页结构。空闲稳定性另用普通 Chrome 复核。

### 改动后优先跑哪些测试

| 改动 | 对应测试 |
|---|---|
| 配置、任务互斥、日志、预检、历史删除 | [test_browser.py](../tests/test_browser.py)、[test_regressions.py](../tests/test_regressions.py) |
| 收尾标记、记忆、手机复制和长文定位 | [test_convergence.py](../tests/test_convergence.py)、[test_regressions.py](../tests/test_regressions.py) |
| 原会话同步、补回末轮、只在下一方续聊 | [test_resume.py](../tests/test_resume.py)、[resume.test.mjs](../browser/test/resume.test.mjs) |
| 双站消息识别、临时地址、长文、按钮与重复提交 | [chat.test.mjs](../browser/test/chat.test.mjs) |
| 检查只读、开局清空、验证页、Gemini 完成信号与超时诊断 | [connection.test.mjs](../browser/test/connection.test.mjs) |
| 配对授权、断线、重复首页、长文转发与三站复用 | [channel.test.mjs](../browser/test/channel.test.mjs)、[extension.test.mjs](../browser/test/extension.test.mjs) |
| 选题、隐私过滤、独立交卷和点评 | [test_gemini.py](../tests/test_gemini.py)、[test_game.py](../tests/test_game.py) |
| 两种草稿、断线重连、手动登录、测速、重置、历史操作和自适应 | [ui.test.mjs](../browser/test/ui.test.mjs) |
| 真实子进程、管道、工作窗口和临时资料目录 | [test_offline_chrome.py](../tests/test_offline_chrome.py) |

控制台布局用例包括 1920 × 1080、1366 × 768、1024 × 600、844 × 390、390 × 844 和 320 × 568。修改 CSS 后，检查题框、开始按钮、候选列表与关闭入口都能触达。

## PC 官网实测

下面是可选的人工验收流程。请使用获准的账号和虚构内容。需要隔离历史时，在独立项目副本里重新登录，不复制真实 Chrome 资料目录。开始、恢复、初始化、出题和点评都可能实际提交消息。

| 场景 | 操作和通过标准 |
|---|---|
| 安装和登录 | 打开安装指引，在该普通 Chrome 窗口加载扩展并连接，分别登录三站。原标签应保留。点击检查时才测速，测速失败不覆盖官网结果 |
| 只读检查 | 在官网留一份可丢弃的草稿。检查双站和 Gemini，确认草稿仍在，未出现新消息。遇到验证页，应提示在原页手动处理 |
| 空闲和断开 | 不向官网发指令至少 2 分钟，期间观察连接状态。再次检查应继续使用同一个窗口、原有标签和连接进程。点断开后官网标签仍在，重连不会发送消息 |
| 多个首页 | 双站检查通过后在同一窗口再开一个 ChatGPT 首页。尝试开局时应提示多个候选，所有草稿保持不变 |
| 等待设置 | 用缺少 `gemini_timeout` 的旧配置启动，Gemini 应显示 300 秒。改为 450 秒后刷新，双站原设置不变。仅对隔离模拟页测试超时和不重发 |
| 新局 | 在双方新页使用可丢弃的草稿。点击开始，只有本次题目和约定进入首发。旧对话或原有历史不被改写 |
| 轮次与收尾 | 分别选择两位发起方。关自动收尾验证固定轮数，再打开并观察连续两票。第二票后没有下一次转发或追加总结 |
| 全文核对 | 使用多段长文，比较官网最终正文、本地发言人与对端收到的公开部分。思考区、控制标记、总结不进入公开气泡 |
| 停止、同步、恢复 | 有已确认回复后停止。重新打开两条原会话，等官网生成完成。选中历史只核对，补回后再次选择不重复写入。恢复仅在下一方继续，已收敛或到上限时不再发 |
| Gemini | 先检查连接。选虚构摘录生成一次，点选、修改、回车均不启动双站。开启点评，正常结束后只出现一次短评 |
| 窗口与删除 | 验证新建保留草稿、重置清空两种草稿、取消删除不改文件。用两条同题测试记录验证删除只作用于确认的 ID |

若出现官网验证、限流、登录失败或提交结果不明，先停止并人工核对。不要通过连续重发排查。

## 手机实测

在已打开的目标会话中，让对应 App 获得焦点，任选一条执行。`--current` 会读界面并按需滚到底部，不复制、不新建、不发送。

```sh
python test_scroll_quick.py --current
python test_scroll_deepseek.py --current
```

**去掉 `--current` 会新建会话并请求长文。** 这项测试要求全屏。脚本主动移到第一章，再检查末行「全文记录完毕」和最新复制操作行。正式转发不会执行返回第一章的步骤。

联调时检查默认上下分屏和全屏切换。核对长回复首尾、最后一排操作按钮、对端编辑框、控制台全文和停止后的输入法。需要诊断选择器时用 [probe.py](../probe.py) 的 `dump <包名>` 或 `watch <包名> [次数]`。界面树可能包含个人资料及对话原文，请勿公开上传。

## 验收记录

| 时间与范围 | 观察结果 |
|---|---|
| 2026-12-14 · 2.1 本地回归 | Windows 下 Python 146 项（含 10 项 Chrome 进程联调）、Node 100 项全部通过。扩展 1.0.2 在隔离的 Chrome 中验证空闲保持、重复首页保护、同地址刷新中止、长文转发、原会话恢复与出题。另验证 Gemini 操作栏识别、超时诊断和设置保存失败后停止提交 |
| 2026-12-14 · 慢点评模拟 | 使用临时记录和真实扩展，双站等待设为 90 秒，旧配置缺少 `gemini_timeout`。模拟 Gemini 在 185 秒后完成，约 186.5 秒时成功保存。再次处理同一记录没有重复请求，原对话未改动，未向官网发送消息 |
| 2026-12-14 · 普通 Chrome 只读复查 | 扩展 1.0.1 在同一窗口连接三站。连续观察 134 秒，连接和进程保持不变。随后双站检查约 0.40 秒，Gemini 约 0.39 秒。ChatGPT 识别出待发文字，另两站就绪。6 条本地历史版本未变，未向官网发送消息 |
| 2026-12-14 · 本地回归 | Windows 下 Python 143 项、Node 95 项全部通过，含临时浏览器中的真实扩展测试。在模拟页面验证长文转发、原会话恢复、检查保留草稿、开局清空草稿、同地址刷新后停止发送和 Gemini 出题 |
| 2026-12-13 · 2.0 本地回归 | Windows 上完整 Python 测试 139 项，含 10 项断网 Chrome 进程联调。Node 测试 88 项。均通过。此次代码复审没有向官网发消息或操作手机 |
| 2026-12-13 · 隔离控制台联调 | 使用本机 Chrome 串联前端、HTTP、Python 和 Node，官网由断网测试页面代替。两局验证手动出题、记忆更新、只读检查、开局清空、Gemini 选题和单次点评、窗口重置与单条删除 |
| 2026-12-13 · 既往双站官网 | DeepSeek 发起，第 3、4 轮连续建议结束，第 4 轮后停止。该次开局前手动处理了 ChatGPT 恢复的旧草稿。之后加入的自动清空使用断网 Chrome 验证 |
| 2026-12-13 · 既往原会话核对 | 成功修复一条旧记录中错误重复的第 2 轮。另一次从官网补回第 2 轮回复与收尾建议。只读核对没有发消息。恢复后不再发送第 3 轮使用断网进程联调验证 |
| 2026-12-12 · 既往 Gemini 官网 | 虚构摘录加联网的两步出题约 225 秒，生成 3 道候选，未取得可核对的原帖链接。独立点评含检查约 48 秒 |
| 2026-12-12 · 既往 Android 16 真机 | 分屏完成 5 轮转发，验证配置、历史、记忆与手动停止。两种发起顺序都验证过双方建议结束后停止 |
| 2026-12-12 · 既往全屏长文 | ChatGPT 14,910 字符、DeepSeek 14,649 字符逐字核对通过。从第一章回到末轮并复核界面，分别约 2.64 秒、2.46 秒 |

实测时长随设备、网络、账号和页面版本变化。复现问题时请注明环境、操作顺序、轮次与脱敏后的错误提示，避免附上登录资料、私人会话链接、完整日志或记忆。
