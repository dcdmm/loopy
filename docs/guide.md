# Loopy 使用指南

[安装](../README.md#安装) · [Git 操作](git.md) · [返回首页](../README.md)

## 安装与更新

Windows 和 WSL 共用一套 Herdr 配置，任选一端运行 [安装脚本](../install.py) 即可。

### 依赖检查

首次安装、`--upgrade` 和 `--check` 都会读取 Herdr 设置。**无论从哪个终端运行，检查范围都由 Herdr 选中的模式决定。** Windows 模式只检查 Windows。WSL 模式检查选中的发行版，以及 Windows 上的 PowerShell 和剪贴板编译工具。

| 只检查环境，不安装或修改配置 | PowerShell | WSL |
| --- | --- | --- |
| Herdr 当前模式 | `py -3 install.py --check` | `python3 install.py --check` |
| Windows 和 WSL | `py -3 install.py --check --all` | `python3 install.py --check --all` |

`--check --all` 会检查 Windows 和一个 WSL 发行版。优先检查 Herdr 选中的发行版。若 Herdr 使用 Windows 模式，从 WSL 运行时检查当前发行版，从 PowerShell 运行时检查默认发行版。

缺少 Herdr 配置或运行脚本的 Python 版本过低时，安装会停止。缺少建议或可选工具时，脚本会提示受影响的功能和安装建议，直接继续安装 Loopy，不会自动安装依赖。**未检查** 表示检测失败，可稍后重试。

WSL 检查默认通过 `wsl.exe` 使用发行版的默认用户，不加载个人启动脚本。若终端能用某个工具但检查未找到，请核对该用户的 PATH。仅当当前终端就在目标发行版内，且 `wsl.exe` 检查失败时，才改用当前终端的 PATH。

### 安装位置与升级

脚本把 9 个模块、布局、主题和字体装入 `%USERPROFILE%\.config\herdr-app`，保留已有快捷键并备份到 `keys.json.bak-loopy`。遇到冲突会停止。

**更新旧版** 时，退出 Herdr，在新版仓库运行 `py -3 install.py --upgrade` 或 `python3 install.py --upgrade`。仅更新有变化的文件，保留个人设置与快捷键。只补装字体和开关可用 `--font`。

安装器用 `.loopy-files.json` 记录 Herdr 安装文件的版本。遇到本机改动或无法识别的旧文件会列出路径并停止。安装或升级出错时自动回滚，回滚受阻时会提示备份目录。

### 外观与滚动

Loopy 默认使用 [Loopy Monokai](../themes/loopy-monokai.json) 深色主题和 **Loopy Lark Plus SC** 字体（14 px，含粗体）。[字体](../fonts/) 随仓库提供，仅在 Herdr 内加载。关闭 **Settings → Look → Loopy Lark Plus SC** 可沿用 Herdr 的字体设置。

在 **Settings → Look → Terminal scroll** 调整终端和 Codex 折叠历史的滚动距离。可选 **1/3×**（默认）、**2/3×**、**0.9×** 或 **Herdr**（跟随全局设置）。

### Pi 时间轴

首次安装和 `--upgrade` 会为已启动过 Pi 的环境补装或更新 `~/.pi/agent/extensions/loopy-timeline.js`，保留自定义版本。脚本检查 Windows 和一个 WSL 发行版（PowerShell 下为 Herdr 选定的发行版，WSL 下为当前发行版）。

后装 Pi 或需要单独更新时，先启动一次 Pi，再在对应环境的仓库根目录运行 `py -3 install.py --pi`（PowerShell）或 `python3 install.py --pi`（WSL）。已打开的 Pi 执行 `/reload` 即可。

扩展需要 Node.js，仅在 Herdr 内启用，支持全屏和普通模式，只读取当前会话保留的提问，不联网。在 WSL 中，安装器和时间轴依次检查 Linux 本地 PATH、NVM 和 Windows 挂载路径。NVM 优先匹配数字形式的默认版本，未匹配时用已安装的最高版本。时间轴首次使用时查找 Node.js，后续直接复用路径。

## Windows 和 WSL

在 **Settings → Machines → This computer** 切换模式后重启 Herdr。Git 和全文搜索工具 [ripgrep](https://github.com/BurntSushi/ripgrep#installation) 需要在使用的环境中分别安装。

- **原生 Windows** 安装 Git for Windows，再运行 `winget install BurntSushi.ripgrep.MSVC`。
- **WSL Ubuntu** 运行 `sudo apt install git ripgrep python3`。

### 回收站

在 Windows 或 WSL 的本地文件树中，右键 **Delete** 或按 `Delete` 移入回收站，5 分钟内可按 `Alt+Shift+Z` 撤销最近一次可恢复的操作。悬停可查看快捷键。按住 Shift 时，同一项变为红色的 **Delete Permanently**，也可直接按 `Shift+Delete`。永久删除需确认，无法撤销。

WSL 的 Linux 文件进入当前用户的回收站，`/mnt/c` 等固定盘上的文件交给 Windows 回收站。跨文件系统或无法验证路径时会停止。原生 Windows 的永久删除仅支持本地固定盘，遇到链接、目录联接或只读文件会停止。

左下角齿轮 → **WSL Trash** 可查看、恢复或清空 Loopy 回收的 Linux 文件。默认每天最多检查一次，保留 30 天，超过 5 GB 时优先清理最早删除的内容。最近 5 分钟内的项目受保护。关闭 **Automatic cleanup** 可一直保留。设置点 **Save** 生效。

只在 Herdr 的 WSL 模式下运行，清空前需确认。旧版未标记的项目、其他应用的文件和 Windows 回收站均不参与清理。

### WSL 终端启动

WSL 下，Loopy 顶部 **+** 和右键菜单支持加速启动 Bash 和常用 Agent。首次用这两个入口之一打开普通 Bash，Loopy 会分别验证 Conda 和 NVM。验证通过后，当前终端的分屏按钮和默认快捷键 `Ctrl+Shift+O`（向右）、`Ctrl+Shift+E`（向下）也会加速。保留自定义键位，`Ctrl+Shift+T` 和新建项目仍由 Herdr 处理。

验证记录保存在 `$XDG_CACHE_HOME/loopy/wsl-bash`（默认 `~/.cache/loopy/wsl-bash`），不改公共启动文件。升级后自动重新验证，自定义配置沿用原流程，项目的 `.nvmrc` 由 NVM 处理。

## 项目与终端

- 左侧图标栏默认打开 **Projects**。再点当前图标收起侧栏，切回项目时恢复上次的视图。项目图标上的 **!** 表示有 Agent 正在等待。
- 拖动侧栏右边缘调整宽度，双击分隔线恢复默认的 300 px。
- [**Projects**](projects.png) 展开项目、工作树和子 Agent，点终端或 Agent 定位。点 **!** 跳到等待处理的 Agent。示例图使用模拟会话。
- 双击项目名称改名，回车保存，`Esc` 取消，清空后回车恢复自动命名。右键选 **Change Icon…** 更换图标。**Emoji** 下的 **Labels** 收录标签和进度标记，也可以直接粘贴表情。点 **Reset** 恢复默认。
- 右键终端，在 **Rename** 下方点 **Color** 选色，点 `×` 恢复默认。
- 在本机 Windows 或 WSL 的 Pi、agy、Claude Code、Codex 输入框，按 `Win+Shift+S` 截图后用 `Ctrl+V` 粘贴，再按回车发送。Pi 会插入临时图片路径。文字照常粘贴，已自定义的终端快捷键优先。
- 悬停项目看 Git、Agent 和本机进程的资源、监听端口快照（WSL 需要 Python 3）。点 **Add note…** 写本地备注，清空后保存即可删除。

## 会话历史

- **Sessions → Inbox** 跨项目列出等待处理（Needs Attention）、有新回复（New Results）和运行中（Working）的本机 Agent。角标统计筛选后待处理和有新回复的数量。点会话定位，可按项目名、标题、终端编号或 Agent 筛选。
- 右键 **Mark as Handled** 暂时收进 **Handled**，新动态会让会话自动返回，也可右键 **Return to Inbox** 手动恢复。标记只在本次运行中保留，不影响 **Done** 归档。
- 点 **Next** 在筛选结果中跳转。侧栏收起时也能按 `Alt+F8` 跨项目跳转，先看等待处理的 Agent，再看新回复。快捷键已被占用时，可从命令面板运行 **Sessions: Next Pending Agent**。
- 左侧时钟 **Sessions** 支持 Codex、Claude Code、Antigravity（agy）和 Pi。**Recent** 跨项目显示最近 12 条对话，沿用手动设置的终端名。悬停后点行尾 **…** 或右键打开菜单。用 **Pin** 置顶，**Unpin** 取消置顶，置顶不占 12 条名额。**Move to Done** 取消置顶并收纳，展开 **Done** 可恢复，不会结束终端或删除记录。
- 在 **Recent** 和 **History** 中悬停可临时预览。单击未运行的会话可锁定预览，单击另一条可切换。移动鼠标或滚动列表不影响预览。拖动分隔条调整预览高度，双击分隔条复位。点 **×** 或按 `Esc` 恢复悬停预览。
- 单击运行中的会话可定位，双击历史会话或点 **Resume** 续聊。**History** 按日期分组，显示最近一条消息。点分组标题可折叠。
- **Recent** 默认显示所有项目，**History** 默认显示当前项目。点右上角的项目名或 **All projects** 切换范围，两个标签独立筛选。点漏斗按 Agent 筛选。搜索时，列表会高亮匹配的标题或摘要。
- **Recent** 和 **History** 打开时自动检查新会话和回复。滑动、右键操作时延后刷新，指针移出列表后再重排。搜索中、切走面板或最小化窗口时暂停自动检查。
- **Recent → Running** 直接列出本机在线 Agent 和终端编号，尚无历史也可单击定位。
- 会话需 Python 3.9+。Windows 和各 WSL 发行版分别显示，**All** 仅包含当前环境。长会话的搜索和预览有读取上限，点击右上角刷新可重读。

### 发送消息与跨会话委托

- 在 **Files** 中右键本地文件或文件夹，选 **Add to Agent…** 添加路径，支持多选。编辑器选区会带上文件路径和行号，终端选区会带上终端名。Markdown 预览也可以选中文字。终端程序接管鼠标时用 `Shift+右键`。
- 在会话预览中点 **Add to Agent**，或右键会话选 **Add to Agent…**。用 **Session → Add session** 让 Agent 按需查阅，或用 **Messages** 跨页勾选原文后点 **Add**。从搜索结果进入时默认打开 **Messages**。
- **Open** 展开全文，选中文字后点 **Quote selection**。**Add turn** 一起添加问题和答复。右键 **Add Latest Reply** 只取最近的完整回复。点草稿里的引用，再点 **Open source** 核对上下文。
- 整段会话引用从添加起 30 分钟有效，点击发送或委托才启用。只读添加时已有的用户消息和答复，排除工具输出。Agent 需能在同一环境运行本地 Python 命令，无法执行时可改用 **Messages**。
- 持有命令且能访问同一用户环境的进程在有效期内可查询。临时记录不含对话正文，过期后拒绝读取，后续发送会话引用时清理。已发出的摘录和已读内容不会撤回。
- 在 **Changes** 右键文件，添加所在分组的改动。已暂存和未暂存分开处理。在 **Graph** 右键提交，添加仓库路径、完整 SHA 和提交信息。
- 点 **Collapse** 收起草稿，继续从其他面板右键添加。点浮动的 **Draft** 或 **Task** 恢复。点附件预览，文字摘录可用 **Move to text** 转成可编辑正文。点 **×** 移除附件。超过 12 项时，点列表中的附件，再选 **Remove**。草稿仅保留在内存中。
- 当前项目的 Agent 排在前面。勾选同一环境内空闲或已完成回复的 Agent，支持多选，点 **Preview message** 检查实际发送内容，再点 **Send** 或按 `Ctrl+Enter`。每个会话独立回复。部分失败时仅保留明确未发送的勾选项。`Enter` 换行，正文和附件合计最多 12,000 字符。
- **跨会话委托** 在 **Sessions → Recent → Running** 右键监督者，选 **Delegate…**，再选执行者。可沿用已收起的草稿，也可收起委托后添加附件。任务含附件最多 8,000 字符。预览显示发给监督者的完整消息，执行者的请求由监督者生成。点 **Delegate** 或按 `Ctrl+Enter` 发起。
- 例如右键 Pi 002，选 Pi 001 执行检查，最后在 Pi 002 看汇总。**Recent** 顶部显示进度，点 **View** 查看回复，双方回复齐全后点 **Compare** 对照执行者原文和监督者汇总。只在内存中保留最近 8 次委托的索引，关闭卡片不会中断任务。
- 两端需在同一 Windows 或同一 WSL 发行版运行并保留本地会话记录。普通 Codex 由 Loopy 转交一轮 监督者 → 执行者 → 监督者，期间保持 Herdr 打开。直接调用协作工具的 Agent 需能执行 `hc`，按需确认工具权限。插件不监听普通终端输入。

### 对话时间轴

- **[对话时间轴](timeline.png)** 支持 Codex、Claude Code、agy 和 Pi。右侧居中显示最多 50 条连续提问。悬停短线预览，点击短线原地跳转。在短线或预览卡片上滚动，可上下浏览整条时间轴。Codex 有本地记录时还会显示最多两行回答。
- **Codex** 本地全屏会话保留原生输入框。能一次载入的短会话优先原生滚动，较长会话按轮折叠并在内存中缓存近期回复。点击 `▸ Worked for …` 展开，点 **↓ Back to bottom** 返回。需要 Python 3.9+ 和能唯一匹配的本地会话。分屏或旧版 `--no-alt-screen` 可点时间轴查看历史。

## 文件树与编辑器

- `Ctrl + 单击` 终端中可识别的文件路径可跳转到源码。`Ctrl + P` 按文件名或路径模糊搜索，支持 `main.js:128:6`（行、列），优先显示最近打开的文件。
- 单击预览，双击保留标签。停止输入 1 秒后自动保存，`Ctrl + S` 立即保存。`Alt + Shift + F` 切换项目搜索，`Ctrl + Shift + L` 切换布局。
- 搜索面板右上角的漏斗可设置文件范围。折叠后筛选仍生效，点范围摘要旁的 `×` 清除筛选。
- 在 Files 中单击图片预览，按 `+`、`-` 缩放，`0` 适应窗口。SVG 可切换到 Edit，动图只显示首帧。常用 PNG 和 JPEG 可直接预览，Windows 自动使用已有的 Python 3，WSL 使用已有的 FFmpeg 工具。缺少工具时自动回退。
- 在 Files 中单击 **PDF** 可只读预览 50 MiB 以内的文件。滚轮连续翻页，**Pages** 切换缩略图，点击缩略图可跳页。`Ctrl + 滚轮` 或 `+`、`-` 缩放，`0` 适应窗口。将鼠标悬停在底部的预览尺寸上可查看渲染引擎。
- Windows x64 和 WSL 共用随 Loopy 安装的 PDFium。WSL 需能启动 Windows 程序。预览在本机按页生成，原文件保持不变。内置引擎无法打开时会尝试当前环境已有的 Poppler 或 MuPDF。需要密码的 PDF 可用 **Open externally** 打开。
- `Ctrl + F` 在文件内查找。`Ctrl + Shift + P` 搜索 `Toggle Line Wrap` 切换换行。与编辑器或 Git 并排时，鼠标移到终端上边缘可显示分屏按钮。
- 较长的 Python、JS/TS 和其他高亮耗时的文件会优先流畅输入。点 **Highlight** 开启语法高亮，点 **Fast typing** 关闭。也可在命令面板搜索 `Toggle Syntax Highlighting`。切换后只查看再切回会保留撤销记录，在新模式里编辑会重新开始记录。

### 文件操作

- 右键空白处或文件夹可新建文件、新建文件夹或选择 **Add Files…** 导入文件。右键文件时，集成终端打开文件所在目录。
- 右键空白处时，选中后才显示剪切、复制和删除，单选时还可重命名或创建副本。未选中时 **Copy Relative Path** 复制 `.`。
- 用 `Ctrl+C`、`Ctrl+V` 在 Files 和 Windows 资源管理器间复制文件或文件夹，支持多选和拖入。WSL 支持本地盘和当前发行版，遇到同名目标会跳过并提示。
- 在 Files 中点击空白处后按 `Ctrl+V` 粘贴到当前目录，点文件夹粘贴到该文件夹，点文件粘贴到文件所在目录。右键菜单打开时也可按 `Ctrl+V`。
- Windows 和 WSL 支持直接粘贴截图，保存为 `image.png`。重名时自动使用 `image-1.png`、`image-2.png` 等。安装脚本会尝试在 Herdr 目录生成 `loopy/clipboard.exe`，仅粘贴时运行，无法启动时回退到 PowerShell。
- 在同一文件树内用 **Cut**（`Ctrl+X`）和 `Ctrl+V` 移动文件，`Esc` 取消剪切，`Alt+Shift+Z` 撤销最近一次移动。切换项目或粘贴到资源管理器时按复制处理。

### 加载与过滤

Files 只绘制可见行和附近几行。有 Python 3 时，本机目录由同一进程批量读取和预读，空闲 45 秒后退出。进程不监听网络端口，缺少 Python 时自动回退。

单击左下角齿轮或 Files 顶部漏斗进入 **Settings → Files**。在 **List** 中添加、勾选或删除规则，点击规则名可修改。也可切换 **JSON** 编辑同一份配置，点 **Save** 生效。右键齿轮直达 Herdr 原生设置。

Windows 和 WSL 项目共用 `%USERPROFILE%\.config\herdr-app\loopy\settings.json`。直接修改 `files.exclude` 也会刷新文件树，升级保留。比如 `"**/*.log": true` 隐藏所有目录下的日志。`*` 和 `?` 匹配单层名称，`**` 跨目录。

## Git

- 左侧 **Git** 或 `Ctrl + Shift + G` 打开[源代码管理](source-control.png)。鼠标移到文件上，点 `+` 暂存或 `−` 取消暂存。在底部填写说明，按 `Ctrl + Enter` 提交。
- 单击文件看[差异](diff.png)，**Graph** 看[提交图](git-workspace.png)，**Refs** 管理分支、标签和储藏。详见 [Git 使用说明](git.md)。

## AI 额度

点击底栏的 Codex、Gemini（Antigravity `agy`）或 Claude Code，选择 **Check online → Check once** 查看剩余额度和重置时间。当前环境需要 Python 3.9+ 和对应 CLI。

底栏默认显示上次手动查询的结果，悬停可看查询时间。Windows 和各 WSL 发行版分别保存，重启后仍可查看。已到重置时间的周期会隐藏旧百分比。插件只在确认后检查登录状态并查询，不自动联网或读取会话记录。

## 来源与许可

额度栏参考 [Over9k Usage](https://github.com/herunan/herdr-over9k/tree/main/over9k-usage) 和 [Usage Limits](https://github.com/VladTemp27/herdr-mods/tree/main/usage-limits)。

文件浏览功能改编自 [Herdr Power Tools](https://github.com/stefanoginella/herdr-powertools/tree/4201bcab5af1dbbbf72fb979aa5b2feedab9f741)，图标来自 [Better Icons](https://github.com/munza/herdr-mods/tree/35425e69d48523e8d90cfb7611524b0af8827e24/better-icons)。详见 [NOTICE](../NOTICE) 和 [LICENSE](../LICENSE)。
