# BFFD 表情包生成与跨模型转发调研

[返回首页](../../README.md) · [开局与接收范围](../USAGE.md#附件与斗图) · [发送状态与恢复](../USAGE.md#按发送状态排查) · [本机复跑](#本机复跑)

调研与实现更新于 2026-12-16。本文将 BFFD 已实现的网页功能与各平台的原生能力、API 选型分开说明。

**智能斗图使用 [meme-generator-rs](https://github.com/MemeCrafters/meme-generator-rs) 在本地配字。** 在 PC 网页模式点亮「智能斗图」。生图失败时自动回退到本地模板。发言者按语境偶尔配图，通常在反转或调侃时才用，避免连续配图。未设置固定概率。每轮最多一张 PNG，随正文发给下一位。末轮与点评表情只在本地展示。

| DeepSeek · 鲸鱼 | ChatGPT · 龙 | Gemini · 猫 |
| --- | --- | --- |
| ![我先潜了](whale.png) | ![你又想摸鱼？](dragon.png) | ![两位都没打卡](cat.png) |
| [鲸鱼底图](../../browser/stickers/whale-base.png) | [龙底图](../../browser/stickers/dragon-base.png) | [猫底图](../../browser/stickers/cat-base.png) |

上面三张样图只使用项目自制底图和模拟台词。运行[自测脚本](probe.mjs)即可在本机生成，不需要登录任何网站。

**使用范围**

- [PC 版使用方法](../USAGE.md#附件与斗图)涵盖扩展升级、配置本地渲染器、限制和收件人选择。仅在你有权使用自动化功能的环境中操作。自动测试只使用模拟站点，未登录真实账号。
- [扩展上传组件](../../browser/extension/uploads.mjs)可随一条消息发送图片与其他文件。每次最多一张自动生成的表情，用户选择的开局附件与 Gemini 出题附件互不混用。需要手动分享时，点击控制台图片即可下载。
- 下表记录调研时的原生能力。BFFD 通过扩展把图片作为文件交给目标网页，不调用各家的生图或视觉 API，也不把双站的原图转交给 Gemini 点评。

## 智能斗图怎样接住本轮的梗

1. 发言者已经看过当前上下文。它在需要配图时写一个短句，再用约 60–120 字描述单个瞬间。以偷吃被发现为例，台词可以是 `【表情：工作需要】`，画面可以写鲸尾藏着半块饼干，饼干屑落进空杯子。画面行在原回答页可见，在 BFFD 可展开查看，不进入转发正文。若模型在画面之后又代写了对手的台词，只采用括号内的动作。
2. [生图模块](../../sticker_art.py)拼接已验收的角色设定、半身构图、动作、留白和无字要求。龙姐努力维持仪态，让龙翼先露馅。鱼妹嘴硬装无辜，用神态和鲸尾出卖自己。只向独立的 Gemini 网页生图会话上传这段提示词和本轮角色立绘。模型可能在动作里引用话题细节。
3. 等待匹配的图片稳定后在本地配字。未取得图片时回退固定模板。发给下一位的只有公开发言、短句和成品图，另有用户明确选给该站的开局附件。末轮允许生图，点评只使用猫娘模板。

## 生图失败时如何处理

- [网页驱动](../../browser/sticker-preview.mjs)复用 Gemini 标签。按本轮提问、生成状态和唯一图片复核，不依赖文字回答的复制按钮。只取网页内可读的图片，不点击下载，也不扫描下载目录。网页未标明模型时，无法确认具体版本。
- 缺少画面描述、超时、多图或无法读取时，尝试本地模板。模板也不可用时保留文字。续聊复用已存的成品，不重复消耗生图额度。迟到的图片不会替换已经转发的表情。
- 首页的生图草稿只有在同一文档内两次核对通过后才清理。若有附件，还需确认是本轮立绘。遇到未知草稿，先在原页处理，再继续。详见[使用指南](../USAGE.md#按发送状态排查)。

## 三家分别能做什么

| 平台 | 原生生成 | 接收表情图 | 发给另一家 |
| --- | --- | --- | --- |
| DeepSeek | 未查到官方聊天产品原生文生图的明确支持。当前[对话模型清单](https://api-docs.deepseek.com/zh-cn/api/list-models/)仅列文字输出。可构思梗、写台词。 | [网页与 App 已上线识图](https://www.ithome.com/0/966/066.htm)，[应用更新记录](https://apps.apple.com/cn/app/deepseek-ai-%E6%99%BA%E8%83%BD%E5%8A%A9%E6%89%8B/id6737597349?platform=ipad)显示模式后来合并。API 中 [`deepseek-flash` 能看图，`deepseek-v4-pro` 不支持](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)。 | BFFD 在本地配图后，下一轮发给 ChatGPT。 |
| ChatGPT | [ChatGPT Images](https://help.openai.com/en/articles/11084440-images-in-chatgpt) 支持文生图、改图、保存、分享和生成循环 GIF。账号有额度限制，复杂图片可能耗时几分钟。 | [图片输入](https://help.openai.com/en/articles/8400551-chatgpt-image-inputs-faq)支持 PNG、JPEG、静态 GIF，可选择文件、粘贴或拖放。 | BFFD 在本地配图后，下一轮发给 DeepSeek。另行接入时可用 [OpenAI 图像 API](https://developers.openai.com/api/docs/guides/image-generation) 取回图像，再发起接收端请求。 |
| Gemini | [Gemini 应用](https://support.google.com/gemini/answer/14286560?hl=zh-Hans)支持生图、编辑、下载和分享。GIF 生成仅在部分地区开放。 | [网页端可上传图片](https://support.google.com/gemini/answer/14903178?hl=zh-Hans)，[API 可接收图片数据](https://ai.google.dev/gemini-api/docs/image-understanding)。 | BFFD 智能斗图使用独立网页会话生成底图，点评表情只用本地模板。另行接入时可经 [Gemini 图像生成 API](https://ai.google.dev/gemini-api/docs/image-generation) 取图后转交。若要它参与轮聊，还要改本局角色调度。 |

DeepSeek 的[图片搜索](https://api-docs.deepseek.com/zh-cn/updates/)用于找已有图片。其独立开源项目 [Janus-Pro](https://github.com/deepseek-ai/Janus) 能生成图片，需另行部署并核对模型许可。两项都不能证明官网聊天可直接画表情。

**统一传静态 PNG。** 发送端能制作 GIF 时，可以另存动图用于本地展示，给对方发能说明动作的静帧和短描述。接收端对动画的解读没有统一保证。无需发布聊天分享链接，也无需把底图上传到公共图床。

## 开源免费方案怎么选

| 需求 | 方案 | 取舍 |
| --- | --- | --- |
| 中文斗图、固定角色、低延迟 | **首选 [MemeCrafters/meme-generator-rs](https://github.com/MemeCrafters/meme-generator-rs)**，使用其 [Node 绑定](https://github.com/MemeCrafters/meme-generator-rs/blob/v0.2.3/meme_generator_node/index.d.ts) 和 [universal 模板](https://github.com/MemeCrafters/meme-generator-rs/blob/v0.2.3/meme_generator_memes/src/memes/universal.rs)。 | [代码 MIT](https://github.com/MemeCrafters/meme-generator-rs/blob/v0.2.3/LICENSE)，本地运行无需生图 Key，无按张费用。用一张已备底图配一句文字。不同动作需预备相应底图。 |
| 每次都要从文字画出全新场景 | [ComfyUI](https://docs.comfy.org/tutorials/image/z-image/z-image-turbo) 加 [Z-Image-Turbo](https://huggingface.co/Tongyi-MAI/Z-Image-Turbo) 生成底图，再叠加中文。 | 模型标注 Apache-2.0，官方给出 16 GB 显存设备可运行的参考。需下载权重、准备算力并处理排队。可用[本地工作流接口](https://docs.comfy.org/development/comfyui-server/comms_routes)封装，未做推理实测。 |

本地制图不按张收费。接收文件仍受网站、账号和模型额度限制。另行使用 API 时，请分别核对 [DeepSeek 视觉输入](https://api-docs.deepseek.com/zh-cn/guides/vision/)、[OpenAI API 与订阅](https://help.openai.com/en/articles/9039756-managing-billing-for-chatgpt-and-the-api-platform)和 [Gemini API 价格](https://ai.google.dev/gemini-api/docs/pricing)。

上游说明其内置素材部分来自网络。正式发布时用自制或获准使用的角色图，字体可选 [Noto Sans SC](https://github.com/google/fonts/blob/main/ofl/notosanssc/OFL.txt)。本地模板采用自制底图。智能斗图使用仓库[既有角色立绘](../../web/assets/ATTRIBUTION.md)，有署名、非商用等约束。

## 一个接口如何服务三家

本地 HTTP 接口只接受角色和简短文案，不启动 Gemini。对话进程从当前轮次取得角色，模型不能指定接收者、文件或网络地址。项目的 [HTTP 路由](../../server.py)和对话进程复用[同一渲染函数](../../stickers.py)。

```http
POST /api/stickers/render
Content-Type: application/json

{"speaker":"deepseek","caption":"我先潜了"}
```

返回 `200 image/png` 与图片字节。仅允许 `deepseek`、`chatgpt`、`gemini` 三种角色。短句限 1–8 个汉字、英文字母、数字或指定标点。非法输入返回 400，本机渲染器不可用返回 503。生产渲染由 [Node 绑定](../../browser/stickers.mjs) 完成，无需新开服务端口。

若已有自托管服务，可把[上游 HTTP API](https://github.com/MemeCrafters/meme-generator-rs/wiki/通过-api-方式调用)包装成相同接口。先 `POST /image/upload` 交底图字节，再 `POST /memes/universal` 传底图 ID、台词和样式，最后 `GET /image/{image_id}` 取结果。上游[服务源码](https://github.com/MemeCrafters/meme-generator-rs/blob/v0.2.3/meme_generator_server/src/server.rs)会清理临时文件，历史应保存成图或可重建的参数。[默认配置](https://github.com/MemeCrafters/meme-generator-rs/blob/v0.2.3/meme_generator_server/src/config.rs)监听所有网卡，单机使用应限制为回环地址。当前项目不运行上游独立 HTTP 服务。

### 怎样让对方真正看到图

1. **生成。** 先按现有规则分离公开发言、收尾标记和私有记忆，再从公开发言提取可选表情。保留非空正文。生图时只给画师角色立绘、固定设定与本轮动作。本地配字只用底图和短句，记忆与日志不含图片数据。短句保留为公开文字，用于回显核对和恢复。
2. **投递。** 扩展在接收方原标签中填写公开正文、附加 PNG，等官网预览和发送按钮就绪后提交。各家的文件 ID、私有链接和本机路径不能跨站复用。
3. **失败处理。** 制图失败时保留 `【表情：我先潜了】` 原文，显示“表情仅显示文字”。上传失败或提交结果不明时停止，避免二次发送。末轮和收尾不再转发，独立交卷不开斗图。
4. **验收。** 对每个方向用一张带随机色块、物件和短码的图片。测试文字和文件名不透露答案，要求接收方指出物件、颜色及短码。核对目标会话中只有一条图文消息，模拟无视觉额度、上传中断和恢复时不重复提交。只看到本地气泡或收到正确台词，无法证明对方看到了图。

下表仅供另行开发 API 客户端时参考，当前项目按网页会话和标签页调度。

| 接收端 | 适合传小 PNG 的图片字段 |
| --- | --- |
| [DeepSeek Responses](https://api-docs.deepseek.com/zh-cn/guides/vision/) | 用 `deepseek-flash`，在用户消息的 `input_image` 里传 `image_url: "data:image/png;base64,…"`。 |
| [OpenAI Responses](https://developers.openai.com/api/docs/guides/images-vision) | 选支持视觉的模型，在用户消息里加入 `input_text` 和同样格式的 `input_image`。 |
| [Gemini Interactions](https://ai.google.dev/gemini-api/docs/image-understanding) | 用户输入内放文本和图片块，图片字段是 `type: "image"`、`mime_type: "image/png"`、`data: "…"`，数据只含 Base64。 |

### 对 BFFD 现有模式的影响

- **PC 普通 Chrome。** [收发驱动](../../pc_browser.py)通过[本地扩展](../../browser/extension/manifest.json)的固定操作传送文件字节。[双站编辑器](../../browser/extension/composer.mjs)和 [Gemini 编辑器](../../browser/extension/gemini.mjs)将已有附件识别为草稿。ChatGPT 同时有多个文件入口时，纯图片可选唯一的图片入口。DeepSeek 和 ChatGPT 仅有无标签缩略图时在本页核对表情像素，参见[投递与恢复检查](../IMPLEMENTATION.md#附件投递)。
- **轮次、恢复和点评。** [轮次控制](../../duel.py)和[历史记录](../../runs.py)要求非空正文。表情跟随原发言，不额外计轮。[恢复逻辑](../../browser/resume.mjs)核对官网原回复与转发正文后复用该轮成品，不重取用户文件。[Gemini 点评](../../gemini.py)读公开文字节选，配图只在控制台展示。
- **手机。** 当前 ADB 模式发送文字。系统[分享面板](https://developer.android.com/training/sharing/send)可把图片交给兼容应用，仍需用户核对接收会话。PC 扩展的测试结果不覆盖手机端。

**自动化边界。** [OpenAI 个人条款](https://openai.com/policies/row-terms-of-use/)限制程序化提取数据或输出，[DeepSeek 用户协议 3.5(3)](https://cdn.deepseek.com/policies/zh-CN/deepseek-terms-of-use.html)限制自动抓取和复制，[Google 服务条款](https://policies.google.com/terms?hl=zh-CN)限制违反机器可读指令的自动访问。新增无人值守转发应使用允许该用途的官方接口或明确授权的渠道。只给网页加一个本地生图器，仍需考虑读取原回复和提交消息的权限。

## 后续计划 · 小型表情包库

优先试约 10 张无字底图，附角色、动作描述、命中次数和最近使用时间。先从同角色候选里找与当前笑点、神态和道具匹配的一张，命中后更新计数与使用时间，重新配上本轮台词。没有贴切的候选时再生图。容量满时优先淘汰低频图，同频时淘汰最久未使用的图。可以和纯 LRU 对比命中率、平均等待时间和重复感。

这项计划尚未启用。当前保存的成品只用于原轮次的展示、下载和中断恢复，不跨轮或跨局复用。

## 后续计划 · ComfyUI + Z-Image-Turbo

现阶段固定角色底图加中文配字即可离线运行。ComfyUI 与 Z-Image-Turbo 需要额外的本地算力，当前版本未接入，也不会向它们传输会话或附件。

1. **算力准备。** 依据 [ComfyUI 官方教程](https://docs.comfy.org/tutorials/image/z-image/z-image-turbo) 与 [Z-Image-Turbo 模型卡](https://huggingface.co/Tongyi-MAI/Z-Image-Turbo) 选用本地设备。官方给出的可运行示例是 16 GB 显存。以实际工作流的显存峰值、冷启动、单图耗时及对 Chrome 的影响决定是否启用。
2. **只生成底图。** 在本机回环地址配置受控工作流，只传固定角色描述、经选择的表情动作和随机种子。先生成一批可复用的底图，人工检查构图、角色一致性、配字留白及授权，保存通过检查的版本。中文台词仍统一走现有渲染器。
3. **再评估按轮生成。** 按 [ComfyUI 服务器接口](https://docs.comfy.org/development/comfyui-server/comms_routes) 设计有上限的任务队列、取消和超时。只允许维护者提供的工作流。推理失败或队列繁忙时继续使用三张内置底图。迟到结果不得补发、加轮或替换已确认的消息。

## 本机验证记录

Windows x64，Node.js 24.11.1，已安装 Noto Sans SC。npm 主包和 Windows 原生包均为 0.2.3，运行时 `getVersion()` 自报 0.2.2，复现时同时记录这两个版本。使用合成底图，没有下载上游表情素材或调用付费服务。

| 项目 | 结果 |
| --- | --- |
| 中文与尺寸 | 默认外置配字使方图增高。改用 `position=bottom` 并预留底部区域，4、6、8 字样本目检无裁切。 |
| 渲染性能 | 三张底图各预热一次，3 张图 × 6 句 × 5 次共 90 次。一次完整运行中 90/90 为 500×500 单帧 PNG，40,193–55,973 字节。P50 为 21.89 ms，P95 为 26.61 ms。只计预热后同步合成，不含生产中启动进程、加载字体、网络、写盘或验图。 |
| 临时 HTTP 接口 | 3 个有效请求返回和直接调用一致的 PNG。未知角色、空台词、超长台词和多余 URL 字段均被拒绝。 |
| 六组图片编码校验 | 三种角色两两组合，按同一种 BFFD 附件结构在本机编码和解码，6/6 的 SHA-256 一致。此项只验证字节完整性。实际接力限 DeepSeek 和 ChatGPT，另见[扩展与官网验收记录](../TESTING.md#验收记录)。 |

### 本机复跑

在项目根目录用 PowerShell 运行。需要 Node.js 20+ 和中文字体，首次安装要联网。脚本只在本机随机端口短暂自测，结束即关闭，输出目录会打印在终端。复用项目的正式渲染代码，不启动控制台。

```powershell
npm.cmd ci --prefix browser --omit=dev
node docs/stickers/probe.mjs
```

生成结果随字体和机器环境变化。脚本检查格式和尺寸，并比对 HTTP 返回值与本轮直接渲染的结果。实际部署时，还要单独做上面的接收方读图测试。
