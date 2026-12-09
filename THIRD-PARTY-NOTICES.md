# 第三方组件声明

本仓库自身的代码（`duel.py`、`memory.py`、`runs.py`、`config.py`、`server.py`、
`probe.py`、`test_*.py`、`web/` 下的前端代码及文档）以 **MIT 许可证**授权，
见 [LICENSE](LICENSE)。

下面这些内容**不属于** MIT 授权范围，遵循它们自己的许可证。

## ADBKeyboard.apk

| 项 | 内容 |
|---|---|
| 来源 | [senzhk/ADBKeyBoard](https://github.com/senzhk/ADBKeyBoard) |
| 许可证 | **GNU General Public License v2.0**（GPL-2.0） |
| 许可证原文 | [上游 LICENSE](https://github.com/senzhk/ADBKeyBoard/blob/master/LICENSE) |
| 源码 | [上游仓库](https://github.com/senzhk/ADBKeyBoard) |
| 用途 | Android 上唯一能通过 adb 灌入中文的输入法，本项目运行时必需 |

本仓库只是**原样转载**这个 APK 以方便安装，未做修改。它按 GPL-2.0 的条款
分发，与本仓库代码的 MIT 授权相互独立。

如果你希望仓库的许可关系更简单，可以把这个 APK 从仓库里删掉，改成在
README 里引导用户自行从上游下载：

```bash
# 从上游 release 页下载后安装
adb install keyboardservice-debug.apk
```

## 角色立绘（web/assets/）

界面用的鲸鱼娘、龙娘立绘是网上已有的二次元形象，**不是本项目原创**，
作者为 ZipZipPipe / 上善无形，**禁止商用**。原图不进版本库，
处理后的头像和立绘进版本库。完整来源与授权见
[web/assets/ATTRIBUTION.md](web/assets/ATTRIBUTION.md)。
