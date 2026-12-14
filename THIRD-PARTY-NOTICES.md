# 第三方组件与素材

[返回项目首页](README.md) · [角色署名和来源](web/assets/ATTRIBUTION.md)

本仓库自编的 Python 代码、浏览器驱动、前端代码、测试和文档采用 [MIT 许可证](LICENSE)。下列依赖、安装包及图像保留各自的许可条款。

## PC 网页驱动

- [Playwright Core](https://github.com/microsoft/playwright) 仅用于离线开发测试，采用 Apache-2.0。`playwright-core` 的版本、下载地址和完整性值见 [browser/package-lock.json](browser/package-lock.json)。
- 执行 `npm ci --prefix browser` 后，许可证、声明和所含第三方组件清单分别位于 `browser/node_modules/playwright-core/` 的 `LICENSE`、`NOTICE` 和 `ThirdPartyNotices.txt`。
- Google Chrome 由使用者自行安装。仓库不分发 Chrome、网站服务、账号或登录资料。

## 本地表情渲染

- [MemeCrafters/meme-generator-rs](https://github.com/MemeCrafters/meme-generator-rs/tree/v0.2.3) 及 Node 绑定 `@memecrafters/meme-generator` 0.2.3 采用 [MIT 许可](https://github.com/MemeCrafters/meme-generator-rs/blob/v0.2.3/LICENSE)，Copyright (c) 2021 MeetWq。对应的[许可全文](browser/stickers/LICENSE.meme-generator-rs)随项目保留。平台原生依赖及完整性值见 [package-lock.json](browser/package-lock.json)。
- [三张表情底图](browser/stickers/)由本项目自制，遵循本项目的 [MIT 许可](LICENSE)。渲染只使用本机可用字体，不分发字体文件、上游表情素材包、ComfyUI 或 Z-Image-Turbo 权重。

## 手机输入法

[ADBKeyboard.apk](ADBKeyboard.apk) 是 [senzhk/ADBKeyBoard](https://github.com/senzhk/ADBKeyBoard) 的未修改安装包，按 [GNU General Public License v2.0](https://github.com/senzhk/ADBKeyBoard/blob/master/LICENSE) 分发。[源码和构建说明](https://github.com/senzhk/ADBKeyBoard) 由上游提供。

安装包用于手机 ADB 模式输入中文和多行文本。纯 PC 模式无需安装。仓库文件的 SHA-256 为 `41a8a0996d7397a2390d1ca16a75cb66c4a7bdaa89cf4e63600a4d3fb346fbbb`。

## 角色与截图

DeepSeek 鲸鱼娘、ChatGPT 龙娘和 Gemini 猫娘立绘来自 [ZipZipPipe](https://www.pixiv.net/users/18604994)。鲸鱼娘原型「溟月」由上善无形创作。上述素材须署名、限非商用。文档中的控制台截图也包含这些图像，转载时请保留署名。

[素材清单](web/assets/ATTRIBUTION.md) 记录原图链接、处理方式、各作品授权说明及 logo 来源。运行控制台直接使用已生成的 PNG，只有维护者重建立绘与头像时才需要另装 [Pillow](https://github.com/python-pillow/Pillow)。
