# Loopy · Herdr 文件浏览器

为 Windows 版 Herdr Desktop 添加项目侧栏、彩色文件树、预览与编辑、项目搜索、[Git 源代码管理](docs/git.md) 和 AI 额度栏。**原生 Windows 和 WSL 模式共用一套配置，只需安装一次。**

![Loopy Monokai 下的代码编辑器和文件树](preview.png)

## 安装

1. 启动一次 Herdr Desktop 后退出。
2. 在仓库根目录运行 [安装脚本](install.py)。PowerShell 用 `py -3 install.py`，WSL 用 `python3 install.py`，任选一个。
3. 重新打开 Herdr，在 PowerShell 运行 `herdr-app.exe do layout.switch --name loopy`，在左侧图标栏切换会话、文件、搜索和 Git。

脚本把 8 个模块、布局和主题装入 `%USERPROFILE%\.config\herdr-app`，保留已有快捷键并备份到 `keys.json.bak-loopy`。遇到同名文件或模块会停止。

深色模式默认使用 [Loopy Monokai](themes/loopy-monokai.json)。在 **Settings → Look** 中可切换主题，或运行 `herdr-app.exe do app.theme --name loopy-monokai`。终端字体跟随 Herdr 设置，默认使用自带的 JetBrains Mono。

## Windows 和 WSL

在 **Settings → Machines → This computer** 切换模式后重启 Herdr。Git 和全文搜索工具 [ripgrep](https://github.com/BurntSushi/ripgrep#installation) 需要在使用的环境中分别安装。

- **原生 Windows** 安装 Git for Windows，再运行 `winget install BurntSushi.ripgrep.MSVC`。
- **WSL Ubuntu** 运行 `sudo apt install git ripgrep`。**WSL 下删除文件无法撤销，不进 Windows 回收站。**

Files 只绘制可见行和附近几行。有 Python 3 时，本机目录由同一进程批量读取和预读，空闲 45 秒后退出。进程不监听网络端口，缺少 Python 时自动回退。

## 使用

- 左侧图标栏默认打开会话。再点当前图标收起侧栏，切回项目时恢复上次的视图。会话图标上的 **!** 表示有 Agent 正在等待。
- **对话时间轴** 支持 Codex、Claude Code、agy 和 Pi。鼠标停在右侧短线或列表中的提问上即可原地跳转，移开后停在该轮。悬停 **Latest** 回到最新。
- **Codex** 优先滚动到终端原文。超出回滚区时，在原位置只读显示提问和最终回复，按 **Esc** 返回终端。旧记录需要 Python 3.9+ 和可唯一匹配的 Codex 本地索引。
- Herdr 默认菜单启动 Codex 会保留回滚区。手输 `codex` 或 `codex resume` 时，PowerShell 7 可运行一次 `py -3 install.py --codex-shell`，WSL Bash 可运行一次 `python3 install.py --codex-shell`。仅对新开的 Herdr 终端生效，保留已有配置文件。也可直接用 `codex --no-alt-screen`。
- **Pi** 支持本机全屏和普通模式。安装时会在已使用 Pi 的环境中添加 `~/.pi/agent/extensions/loopy-timeline.js`，已打开的 Pi 执行一次 `/reload`。后装 Pi 可在对应环境运行 `py -3 install.py --pi` 或 `python3 install.py --pi`。需要 Node.js，只读取当前会话保留的提问，不联网。
- [**Projects**](docs/projects.png) 展开项目、工作树和子 Agent，点终端或 Agent 定位。点 **!** 跳到等待处理的 Agent。示例图使用模拟会话。
- 双击项目名称改名，回车保存，`Esc` 取消，清空后回车恢复自动命名。右键选 **Change Icon…** 更换图标。**Emoji** 下的 **Labels** 收录标签和进度标记，也可以直接粘贴表情。点 **Reset** 恢复默认。
- 右键终端，在 **Rename** 下方点 **Color** 选色，点 `×` 恢复默认。
- 悬停项目看 Git、Agent 和本机进程的资源、监听端口快照（WSL 需要 Python 3）。点 **Add note…** 写本地备注，清空后保存即可删除。
- `Ctrl + 单击` 终端中可识别的文件路径可跳转到源码。`Ctrl + P` 按文件名或路径模糊搜索，支持 `main.js:128:6`（行、列），优先显示最近打开的文件。
- 单击预览，双击保留标签。停止输入 1 秒后自动保存，`Ctrl + S` 立即保存。`Alt + Shift + F` 切换项目搜索，`Ctrl + Shift + L` 切换布局。
- `Ctrl + F` 在文件内查找。`Ctrl + Shift + P` 搜索 `Toggle Line Wrap` 切换换行。与编辑器或 Git 并排时，鼠标移到终端上边缘可显示分屏按钮。
- 左侧 **Git** 或 `Ctrl + Shift + G` 打开[源代码管理](docs/source-control.png)。鼠标移到文件上，点 `+` 暂存或 `−` 取消暂存。在底部填写说明，按 `Ctrl + Enter` 提交。
- 单击文件看[差异](docs/diff.png)，**Graph** 看[提交图](docs/git-workspace.png)，**Refs** 管理分支、标签和储藏。详见 [Git 使用说明](docs/git.md)。

## AI 额度

点击底栏的 Codex、Gemini（Antigravity `agy`）或 Claude Code，选择 **Check online → Check once** 查看剩余额度和重置时间。当前环境需要 Python 3.9+ 和对应 CLI。

底栏默认显示上次手动查询的结果，悬停可看查询时间。Windows 和各 WSL 发行版分别保存，重启后仍可查看。已到重置时间的周期会隐藏旧百分比。插件只在确认后检查登录状态并查询，不自动联网或读取会话记录。

额度栏参考 [Over9k Usage](https://github.com/herunan/herdr-over9k/tree/main/over9k-usage) 和 [Usage Limits](https://github.com/VladTemp27/herdr-mods/tree/main/usage-limits)。

---

文件浏览功能改编自 [Herdr Power Tools](https://github.com/stefanoginella/herdr-powertools/tree/4201bcab5af1dbbbf72fb979aa5b2feedab9f741)，图标来自 [Better Icons](https://github.com/munza/herdr-mods/tree/35425e69d48523e8d90cfb7611524b0af8827e24/better-icons)。详见 [NOTICE](NOTICE) 和 [LICENSE](LICENSE)。
