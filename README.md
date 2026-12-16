# Loopy · Herdr 文件浏览器

为 Windows 版 Herdr Desktop 添加彩色文件树、预览与编辑、项目搜索、[左右对比](docs/diff.png) 和 [Git Graph](docs/git-graph.png)。**原生 Windows 和 WSL 模式共用一套配置，只需安装一次。**

![Loopy Monokai 下的代码编辑器和文件树](preview.png)

## 安装

1. 启动一次 Herdr Desktop 后退出。
2. 在仓库根目录运行 [安装脚本](install.py)。PowerShell 用 `py -3 install.py`，WSL 用 `python3 install.py`，任选一个。
3. 重新打开 Herdr，在 PowerShell 运行 `herdr-app.exe do layout.switch --name loopy`，点击右上角 **Files**。

脚本把 5 个模块、布局和主题装入 `%USERPROFILE%\.config\herdr-app`，保留已有快捷键并备份到 `keys.json.bak-loopy`。遇到同名文件或模块会停止。

深色模式默认使用 [Loopy Monokai](themes/loopy-monokai.json)。在 **Settings → Look** 中可切换主题，或运行 `herdr-app.exe do app.theme --name loopy-monokai`。字体优先使用 Inconsolata。

## Windows 和 WSL

在 **Settings → Machines → This computer** 切换模式后重启 Herdr。Git 和全文搜索工具 [ripgrep](https://github.com/BurntSushi/ripgrep#installation) 需要在使用的环境中分别安装。

- **原生 Windows** 安装 Git for Windows，再运行 `winget install BurntSushi.ripgrep.MSVC`。
- **WSL Ubuntu** 运行 `sudo apt install git ripgrep`。**WSL 下删除文件无法撤销，不进 Windows 回收站。**

## 使用

- 单击预览，双击保留标签，`Ctrl + S` 保存。`Alt + Shift + F` 切换项目搜索，`Ctrl + Shift + L` 切换布局。
- 在 **Files / Changes** 底部点 **Open Diff**。`S` 切换左右和行内对比，`F7` / `Shift + F7` 跳到下一处或上一处改动。右键文件可查看历史。
- 点 **Git Graph** 查看分支和合并。选中提交后点文件看差异，或点 **Set base** 再选另一条提交，点 **Compare**。`G` 切换图和对比，`F` 搜索当前列表。

功能改编自 [Herdr Power Tools](https://github.com/stefanoginella/herdr-powertools/tree/4201bcab5af1dbbbf72fb979aa5b2feedab9f741/packages/file-explorer)，图标来自 [Better Icons](https://github.com/munza/herdr-mods/tree/35425e69d48523e8d90cfb7611524b0af8827e24/better-icons)。详见 [NOTICE](NOTICE) 和 [LICENSE](LICENSE)。
