# 控制台角色素材与署名

[项目首页](../../README.md) · [第三方声明](../../THIRD-PARTY-NOTICES.md)

启用[智能斗图](../../docs/USAGE.md#附件与斗图)后，BFFD 会将本轮发言者的 `whale_full.png` 或 `dragon_full.png` 作为参考图交给 Gemini 网页。猫娘点评只在本机配字，不上传 `gemini.png`。本地模板使用[另备的底图](../../browser/stickers/)。

三位 AI 角色立绘由 [ZipZipPipe](https://www.pixiv.net/users/18604994) 创作。DeepSeek 鲸鱼娘的形象原型「溟月」由上善无形创作。**请保留作者署名，角色素材限非商用。** 项目代码的 MIT 许可证不涵盖这些图像。

| 角色与页面文件 | 原图与来源 |
|---|---|
| DeepSeek 鲸鱼娘 · [立绘](whale_full.png) · [头像](whale_avatar.png) | 萌娘百科 [女仆装鲸鱼娘.png](https://zh.moegirl.org.cn/File:%E5%A5%B3%E4%BB%86%E8%A3%85%E9%B2%B8%E9%B1%BC%E5%A8%98.png) |
| ChatGPT 龙娘 · [立绘](dragon_full.png) · [头像](dragon_avatar.png) | 萌娘百科 [ChatGPT 娘（龙娘）.jpg](https://zh.moegirl.org.cn/File:ChatGPT%E5%A8%98%EF%BC%88%E9%BE%99%E5%A8%98%EF%BC%89.jpg) |
| Gemini 猫娘 · [完整立绘](gemini.png) | Pixiv [《AI娘化》第 5 张](https://www.pixiv.net/artworks/148186519) · [AI 萌化百科](https://selinlee.github.io/ai-moe-atlas/zh/characters/zipzippipe-gemini/) |

## 作品说明

- 上善无形于 2025 年创作「溟月」，2026 年 8 月 2 日声明以 CC BY-NC-SA 4.0 开放二创，须署名、非商用、相同方式共享。ZipZipPipe 的女仆装鲸鱼娘作品禁止商用。
- 龙娘使用 ZipZipPipe 于 2026 年 5 月 3 日用 GPT Image 2 设计的版本。
- 猫娘按作者的署名与非商用条件使用。见[原始图集说明](https://www.pixiv.net/artworks/148186519)和[素材清单](https://selinlee.github.io/ai-moe-atlas/collected/zipzippipe-gemini/manifest.json)的 `LicenseRef-ZipZipPipe-NC`。图集里 CC BY-NC-SA 的说明仅涉及 DeepSeek。
- [左上角 logo](logo.png) 由本项目参考鲸鱼娘和龙娘的特征，用图像生成模型重新绘制。请勿将这张重绘图署为原画师作品。

文档截图沿用相同素材。商业用途请先取得对应授权或替换为可商用素材。

## 文件处理

[make_assets.py](make_assets.py) 读取本目录的 `whale.png` 与 `dragon.jpg`。原图由 Git 忽略。若有权使用原图并需重新生成素材，请先安装 Pillow，再从项目根目录运行 `python web/assets/make_assets.py`。该命令会覆盖两个角色的立绘和头像。

- `*_full.png` 从边缘移除连通的白底，保留服装内部的白色，裁边并将高度限制在 1400 像素以内。
- `*_avatar.png` 从原图按脸部区域裁切，生成 512 × 512 像素的圆形透明头像，供消息、设置和历史列表复用。
- `gemini.png` 直接使用[图鉴提供的 1024 像素 PNG](https://selinlee.github.io/ai-moe-atlas/collected/zipzippipe-gemini/portrait/large-1024.png)，页面用 CSS 显示全身或头像，未经过上述脚本。文件 SHA-256 为 `24e6010e27be9b9459c36499b49ce4635e8186f67d20e43c3c0dfce4fc9cb456`。
