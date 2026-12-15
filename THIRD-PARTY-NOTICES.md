# 第三方组件与素材

[返回项目首页](README.md) · [角色署名和来源](web/assets/ATTRIBUTION.md)

本仓库自编的 Python 代码、浏览器驱动、前端代码、测试和文档采用 [MIT 许可证](LICENSE)。下列依赖、安装包及图像保留各自的许可条款。

## PC 网页驱动

- [Playwright Core](https://github.com/microsoft/playwright) 仅用于离线开发测试，采用 Apache-2.0。`playwright-core` 的版本、下载地址和完整性值见 [browser/package-lock.json](browser/package-lock.json)。
- 执行 `npm ci --prefix browser` 后，许可证、声明和所含第三方组件清单分别位于 `browser/node_modules/playwright-core/` 的 `LICENSE`、`NOTICE` 和 `ThirdPartyNotices.txt`。
- Google Chrome 由使用者自行安装。仓库不分发 Chrome、网站服务、账号或登录资料。

## 控制台排版

- [markdown-it 15.0.3](https://www.npmjs.com/package/markdown-it/v/15.0.3) 采用 MIT 许可。仓库包含[浏览器版本](web/vendor/markdown-it.min.js)和[许可全文](web/vendor/LICENSE.markdown-it)。
- [markdown-it-cjk-friendly 3.0.0](https://github.com/tats-u/markdown-cjk-friendly/tree/main/packages/markdown-it-cjk-friendly) 负责中日韩文字及标点旁的强调标记。[浏览器构建](web/vendor/markdown-it-cjk-friendly.min.js)包含 [get-east-asian-width 1.7.0](https://github.com/sindresorhus/get-east-asian-width)。两者均采用 MIT 许可，随附[插件许可](web/vendor/LICENSE.markdown-it-cjk-friendly)和[字符宽度库许可](web/vendor/LICENSE.get-east-asian-width)。
- [KaTeX 0.19.1](https://github.com/KaTeX/KaTeX) 用于公式排版，随附[本地构建](web/vendor/markdown-math.min.js)、[样式](web/vendor/katex.min.css)、[WOFF2 字体](web/vendor/fonts/)和 [MIT 许可](web/vendor/LICENSE.katex)。
- [Markdown It Plugins](https://mdit-plugins.github.io/katex.html) 提供数学分隔符识别。构建中包含 `@mdit/plugin-katex` 1.2.1、`@mdit/plugin-tex` 1.3.0 和 `@mdit/helper` 1.2.1，分别随附 [KaTeX 插件](web/vendor/LICENSE.mdit-plugin-katex)、[TeX 插件](web/vendor/LICENSE.mdit-plugin-tex)和[辅助库](web/vendor/LICENSE.mdit-helper)的 MIT 许可。
- [esbuild](https://github.com/evanw/esbuild) 仅用于开发时打包，采用 MIT 许可。版本与完整性值见 [browser/package-lock.json](browser/package-lock.json)。

## 表情生成与本地渲染

- 智能斗图会将[角色立绘](web/assets/ATTRIBUTION.md)与画面描述提交给 Gemini 网页。启用前请确认有权提交素材并使用该服务。仓库不包含网页生图的试样或账号数据。

- [MemeCrafters/meme-generator-rs](https://github.com/MemeCrafters/meme-generator-rs/tree/v0.2.3) 及 Node 绑定 `@memecrafters/meme-generator` 0.2.3 采用 [MIT 许可](https://github.com/MemeCrafters/meme-generator-rs/blob/v0.2.3/LICENSE)，Copyright (c) 2021 MeetWq。对应的[许可全文](browser/stickers/LICENSE.meme-generator-rs)随项目保留。平台原生依赖及完整性值见 [package-lock.json](browser/package-lock.json)。
- [三张表情底图](browser/stickers/)由本项目自制，遵循本项目的 [MIT 许可](LICENSE)。渲染只使用本机可用字体，不分发字体文件、上游表情素材包、ComfyUI 或 Z-Image-Turbo 权重。

## 手机输入法

[ADBKeyboard.apk](ADBKeyboard.apk) 是 [senzhk/ADBKeyBoard](https://github.com/senzhk/ADBKeyBoard) 的未修改安装包，按 [GNU General Public License v2.0](https://github.com/senzhk/ADBKeyBoard/blob/master/LICENSE) 分发。[源码和构建说明](https://github.com/senzhk/ADBKeyBoard) 由上游提供。

安装包用于手机 ADB 模式输入中文和多行文本。纯 PC 模式无需安装。仓库文件的 SHA-256 为 `41a8a0996d7397a2390d1ca16a75cb66c4a7bdaa89cf4e63600a4d3fb346fbbb`。

## 角色与截图

DeepSeek 鲸鱼娘、ChatGPT 龙娘和 Gemini 猫娘立绘来自 [ZipZipPipe](https://www.pixiv.net/users/18604994)。鲸鱼娘原型「溟月」由上善无形创作。上述素材须署名、限非商用。文档中的控制台截图也包含这些图像，转载时请保留署名。

[素材清单](web/assets/ATTRIBUTION.md) 记录原图链接、处理方式、各作品授权说明及 logo 来源。运行控制台直接使用已生成的 PNG，只有维护者重建立绘与头像时才需要另装 [Pillow](https://github.com/python-pillow/Pillow)。
