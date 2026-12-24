# Loopy

为 Windows 版 Herdr Desktop 添加文件树、Git 和 AI 会话管理，支持 WSL。

[安装](#安装) · [更多功能](#更多功能) · [使用指南](docs/guide.md) · [Git 操作](docs/git.md)

## 功能

| 项目侧栏 | 会话历史 |
| :---: | :---: |
| 点 `!` 直达等待回复的 Agent。<br>[<img src="docs/projects.png" width="420" alt="项目列表与 Git、Agent 状态">](docs/projects.png) | 搜索历史对话，双击继续。<br>[<img src="docs/sessions.png" width="420" alt="按日期分组的会话记录">](docs/sessions.png) |
| **对话时间轴** | **跨会话委托** |
| 悬停预览提问，点击跳回原处。<br>[<img src="docs/timeline.png" width="420" alt="时间轴上的提问预览">](docs/timeline.png) | 一个 Agent 执行，另一个复核。<br>[<img src="docs/delegation.png" width="420" alt="并排查看执行结果和复核意见">](docs/delegation.png) |
| **文件树** | **项目搜索** |
| 查看 Git 状态，点开文件编辑。<br>[<img src="docs/files.png" width="211" alt="带有 Git 状态标记的文件树">](docs/files.png) | 跨文件搜索，预览替换结果。<br>[<img src="docs/search.png" width="268" alt="按文件分组的搜索结果与替换预览">](docs/search.png) |
| **Git 差异** | **AI 额度** |
| 对比代码，暂存选中的改动。<br>[<img src="docs/diff.png" width="420" alt="左右对比代码并暂存部分改动">](docs/diff.png) | 在底栏查询剩余额度和重置时间。<br>[<img src="docs/usage.png" width="420" alt="Codex 额度详情与各服务剩余百分比">](docs/usage.png) |

## 更多功能

<details>
<summary><strong>会话</strong> · 置顶与归档、悬停预览、群发消息、Codex 折叠历史</summary>

| 置顶与归档 | 悬停预览 |
| :---: | :---: |
| 置顶常用对话，已完成的收进 **Done**。<br>[<img src="docs/features/recent.png" width="360" alt="运行中、置顶、最近和已完成的对话">](docs/features/recent.png) | 鼠标移到会话上，预览最近一条消息。<br>[<img src="docs/features/session-preview.png" width="360" alt="置顶会话下方的回复预览">](docs/features/session-preview.png) |
| **群发消息** | **Codex 折叠历史** |
| 右键 **Add to Agent…**，引用会话或选中文字，也可附上代码、文件路径和 Git 改动。<br>[<img src="docs/features/send.png" width="420" alt="在 Add to Agent 中勾选两个接收方">](docs/features/send.png) | 点 **Worked for** 展开或收起执行步骤。<br>[<img src="docs/features/folds.png" width="420" alt="折叠和展开的 Codex 执行记录">](docs/features/folds.png) |

</details>

<details>
<summary><strong>项目与终端</strong> · 图标、备注、配色、快速启动、文件跳转、字体与滚动</summary>

| 项目图标 | 快速启动 |
| :---: | :---: |
| 双击项目改名，右键换图标或表情。<br>[<img src="docs/features/icons.png" width="355" alt="项目图标和进度标记选择器">](docs/features/icons.png) | 点 `+` 打开终端，或按数字键启动 Agent。<br>[<img src="docs/features/launch.png" width="355" alt="终端和已安装的 Agent 启动菜单">](docs/features/launch.png) |
| **项目备注** | **终端配色** |
| 悬停项目，记下常用命令和待办。<br>[<img src="docs/features/notes.png" width="420" alt="记录启动命令和发布前检查项">](docs/features/notes.png) | 右键终端选 **Color**，用颜色区分任务。<br>[<img src="docs/features/colors.png" width="359" alt="终端右键菜单中的颜色选项">](docs/features/colors.png) |
| **终端与文件跳转** | **字体与滚动** |
| 右键目录打开终端，`Ctrl+单击` 文件路径跳到源码。<br>[<img src="docs/features/file-menu.png" width="303" alt="文件夹菜单中的 Open in Integrated Terminal">](docs/features/file-menu.png) | 在 **Look** 里切换字体、调整终端滚动距离。<br>[<img src="docs/features/look.png" width="420" alt="Loopy 字体开关与终端滚动选项">](docs/features/look.png) |

</details>

<details>
<summary><strong>文件管理</strong> · 批量复制与剪切、删除确认、文件过滤、WSL 回收站</summary>

| 批量复制与剪切 | 永久删除确认 |
| :---: | :---: |
| 多选后可批量剪切，也能复制到资源管理器。<br>[<img src="docs/features/multi-files.png" width="420" alt="同时剪切、复制文件或复制路径">](docs/features/multi-files.png) | `Shift+Delete` 需确认，永久删除后无法撤销。<br>[<img src="docs/features/delete-confirm.png" width="420" alt="永久删除文件夹前的确认提示">](docs/features/delete-confirm.png) |
| **文件过滤** | **WSL 回收站** |
| 用 `**/*.log` 等规则隐藏文件或目录。<br>[<img src="docs/features/exclude.png" width="420" alt="勾选文件树排除规则">](docs/features/exclude.png) | 误删后 5 分钟内可按 `Alt+Shift+Z` 撤销。<br>[<img src="docs/features/trash.png" width="420" alt="WSL 回收站的恢复按钮与清理设置">](docs/features/trash.png) |

</details>

<details>
<summary><strong>编辑与预览</strong> · 快速打开、查找替换、分屏、PDF、Markdown、粘贴截图、CSV</summary>

在文件树单击 **PDF**，可连续滚动、点击缩略图跳页或缩放。Windows x64 和 WSL 共用内置 PDFium，无需另装 PDF 工具。

| 快速打开 | 文件内替换 |
| :---: | :---: |
| 按 `Ctrl+P`，输入 `search:128:6` 跳到指定行列。<br>[<img src="docs/features/quick-open.png" width="420" alt="按文件名搜索并指定行列">](docs/features/quick-open.png) | 按 `Ctrl+H` 逐个替换或全部替换。<br>[<img src="docs/features/find.png" width="393" alt="在当前文件中查找并替换变量名">](docs/features/find.png) |
| **分屏编辑** | **Markdown 预览** |
| 右键标签页，左右或上下对照两个文件。<br>[<img src="docs/features/split.png" width="420" alt="并排编辑源码和测试文件">](docs/features/split.png) | 边写 Markdown，边看排版效果。<br>[<img src="docs/features/markdown.png" width="420" alt="左侧 Markdown 源码和右侧预览">](docs/features/markdown.png) |
| **粘贴截图** | **CSV 编辑** |
| 在文件树按 `Ctrl+V`，截图自动保存为 PNG。<br>[<img src="docs/features/image-paste.png" width="365" alt="预览粘贴生成的 image.png">](docs/features/image-paste.png) | 在表格里直接修改单元格。<br>[<img src="docs/features/csv.png" width="420" alt="在 CSV 预览中编辑单元格">](docs/features/csv.png) |

</details>

<details>
<summary><strong>Git</strong> · 提交图、逐行追溯、暂存、解决冲突</summary>

| 提交图 | 逐行追溯 |
| :---: | :---: |
| 选中一次提交，查看改动文件和分支走向。<br>[<img src="docs/git-graph.png" width="420" alt="Git 分支图与提交详情">](docs/git-graph.png) | 右键选 **Git Blame**，查看每行的作者和提交。<br>[<img src="docs/features/blame.png" width="420" alt="代码行对应的提交、作者和日期">](docs/features/blame.png) |
| **暂存与提交** | **解决冲突** |
| 按 `Ctrl+Shift+G` 打开侧栏，暂存并提交改动。<br>[<img src="docs/source-control.png" width="165" alt="已暂存和未暂存的文件及提交框">](docs/source-control.png) | 逐段选用当前版本、传入版本或保留两者。<br>[<img src="docs/merge-editor.png" width="384" alt="合并编辑器中的冲突和结果">](docs/merge-editor.png) |

</details>

## 安装

1. 准备 Python 3.9+。安装 Windows 版 Herdr Desktop，启动一次后退出。
2. [下载 Loopy](https://github.com/dcdmm/loopy/archive/refs/heads/master.zip) 并解压。进入 `install.py` 所在目录，**任选一个终端安装一次**。
   - PowerShell 用 `py -3 install.py`
   - WSL 用 `python3 install.py`
3. 重新打开 Herdr，在 PowerShell 运行 `herdr-app.exe do layout.switch --name loopy` 切换布局。
