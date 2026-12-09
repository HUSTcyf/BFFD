# 立绘素材来源与授权

`web/assets/` 里的角色立绘**不是本项目原创**，是网上已有的二次元形象，
从萌娘百科（zh.moegirl.org.cn）下载后裁切处理而成。

| 文件 | 角色 | 原图 | 作者 |
|---|---|---|---|
| `whale.png` | DeepSeek 鲸鱼娘（女仆装） | [女仆装鲸鱼娘.png](https://zh.moegirl.org.cn/File:%E5%A5%B3%E4%BB%86%E8%A3%85%E9%B2%B8%E9%B1%BC%E5%A8%98.png) | ZipZipPipe |
| `dragon.jpg` | ChatGPT 龙娘 | [ChatGPT娘（龙娘）.jpg](https://zh.moegirl.org.cn/File:ChatGPT%E5%A8%98%EF%BC%88%E9%BE%99%E5%A8%98%EF%BC%89.jpg) | ZipZipPipe |

`logo.png`（左上角 logo，两人贴贴）是**本项目用图像生成模型画的**，
参照上面两个形象的特征重新绘制，不属于原作者作品。

## 授权

- 鲸鱼娘的形象原型是画师**上善无形** 2025 年创作的原创角色「溟月」，
  已于 2026-08-02 声明以 **CC BY-NC-SA 4.0** 开放二创（须署名、非商用、相同方式共享）。
- **ZipZipPipe** 的女仆装鲸鱼娘作品**禁止商用**。
- ChatGPT 龙娘形象出自 ZipZipPipe 2026-05-03 用 GPT Image 2 设计的版本。

**所以：这两个形象只能非商用使用，且必须署名。**
本项目是个人玩具，不涉及商用；如果你要把界面拿去做商业产品，
请换成自己画的或者明确可商用的素材。

## 处理方式

`web/assets/make_assets.py` 把原图处理成三种素材：

| 输出 | 用途 | 处理 |
|---|---|---|
| `*_full.png` | 界面两侧的立绘装饰 | 泛洪去白底、裁边、缩到 1400 高 |
| `*_avatar.png` | 圆形头像 | 按脸框裁切后切圆 |
| `*_thumb.png` | 历史列表小图 | 立绘缩到 256 |

去白底用**泛洪填充**而不是颜色阈值 —— 阈值会把角色身上的白色
（龙娘的礼服、鲸鱼娘的围裙）一起抠掉。

原图 `whale.png` / `dragon.jpg` 已在 `.gitignore` 里，不进版本库；
处理后的三个文件进版本库。
