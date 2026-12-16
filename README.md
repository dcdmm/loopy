# Loopy · Herdr 文件浏览器

这是给 Windows 版 Herdr Desktop 0.1.21 和 WSL Ubuntu 22.04 使用的个人布局。右上角的 **Files** 打开当前终端所在目录。原有的 **Changes**、标签栏和左侧栏继续使用 Herdr 的内置模块。

![实际 Files 面板，左侧显示按类型匹配的彩色图标，右侧显示 Git 状态](preview.png)

## 日常操作

| 操作 | 用法 |
| --- | --- |
| 浏览 | 单击文件夹展开或折叠。方向键移动，Esc 返回工作窗格。 |
| 预览、编辑 | 单击文件复用临时标签。双击或按 Enter 保留它。Alt + 单击在另一侧打开。Ctrl + S 保存。 |
| 管理文件 | 右键新建文件或文件夹、重命名、复制副本。在空白处右键可操作当前根目录。 |
| 多选和拖动 | Ctrl + 单击增减选择，Shift + 单击连续选择。拖到目录会移动文件，拖到终端只粘贴路径。 |
| 复制路径 | 文件树获得焦点后，Alt + Shift + C 复制完整路径，Alt + Shift + R 复制相对于当前树根的路径。 |
| 撤销 | Alt + Shift + Z 可在同一目录内撤销最近一次移动或重命名，有效期五分钟。 |
| 项目搜索 | 单击放大镜或按 Alt + Shift + F 进入搜索，再按一次返回 Files。F4 和 Shift + F4 切换匹配项。右键目录可限定搜索范围。 |
| Git | 忽略的文件变暗。变更文件有状态字母，目录有圆点。右键选择 Open Diff 查看差异，已跟踪文件可用 Open History 查看历史。 |

**WSL 删除会永久生效。** 按 Delete 或选择 Delete Permanently 后会出现确认框。确认后文件不会进入 Windows 回收站，无法撤销。WSL 模式支持复制路径和树内拖动，未启用原生 Windows 文件剪贴板及外部拖入。

## 图标

[Better Icons](https://github.com/munza/herdr-mods/tree/35425e69d48523e8d90cfb7611524b0af8827e24/better-icons) 提供 Material Icon Theme 5.40.0 的 1,184 个 SVG。文件树、编辑器标签、搜索结果、差异列表和标题共用一套资源。匹配顺序为路径、文件名、最长扩展名、通用图标。例如 `main.spec.ts` 使用测试图标，`main.ts` 使用 TypeScript 图标。浅色背景和已展开的文件夹各有对应图标。

Herdr 限制跨模块导入，因此每个模块都有一份相同的 `file-icons.js`。实际资源只在 `mods/better-icons/icons/` 里保存一份。图标表不可用时，文件树会显示 Herdr 的内置图标。安装时请复制目录，避免使用符号链接。

## 配置和恢复

- 运行中的 Windows 版 Herdr 从 `%USERPROFILE%\.config\herdr-app` 读取配置。这个工作区保存源码副本。修改源码后需把改过的文件复制回配置目录对应位置。
- `layouts/loopy.json` 来自 Herdr 的 `main` 布局副本。只更换 Files 的模块，接入搜索面板和快捷键监听，默认显示 Files。切回内置布局可按 Ctrl + Shift + L 循环切换，或在 PowerShell 运行 `herdr-app.exe do layout.switch --name main`。切回来用 `herdr-app.exe do layout.switch --name loopy`。
- 本仓库的 `keys.json` 只含新增键位。按分区合并到 Herdr 的同名文件，保留原有绑定。安装前的键位已备份为 `keys.json.bak-loopy`。Herdr 会把合并后的键位视为个人配置，以后更新时新增的默认键位可能需要手动合并。
- 完全移除时，先切回 `main`，保存并关闭扩展的编辑器及差异窗格。仅移除本次新增的键位、`layouts/loopy.json` 和 `mods/` 下的 `file-explorer`、`file-editor`、`project-search`、`git-diff`、`better-icons`。若此后未再改键，可直接用备份恢复。保留内置的 `mods/files`。

## 依赖和检查

文件操作和 Git 查询在项目所在的系统运行。WSL 中需要 sh、Git 和 ripgrep。系统默认应用和资源管理器通过 wslpath 接收 Windows 路径。打开外部工具时，菜单会探测本机应用及相关配置。编辑器按需读写选中文件并保存草稿。HTML 预览会使用本机回环服务。图片、PDF、Office 和网页渲染还取决于外部工具及 Windows 与 WSL 的路径支持，可从右键菜单用默认应用打开。

在工作区用 Node.js 24 运行测试。原生 Windows 的两项 Git Bash 测试需在 Windows 运行。

```sh
node --test --test-isolation=none tests/*.test.*
```

在 PowerShell 中检查已安装的各模块及当前窗口。

```powershell
$herdrHome = Join-Path $env:USERPROFILE '.config\herdr-app'
foreach ($mod in 'better-icons','file-explorer','file-editor','project-search','git-diff') {
    herdr-app.exe check (Join-Path $herdrHome "mods\$mod")
}
herdr-app.exe status
```

文件管理改编自 [Herdr Power Tools 的 File Explorer](https://github.com/stefanoginella/herdr-powertools/tree/4201bcab5af1dbbbf72fb979aa5b2feedab9f741/packages/file-explorer)，文件编辑、搜索和 Git 差异由同一仓库的配套模块提供。来源和许可证见 [NOTICE](NOTICE)、[LICENSE](LICENSE) 及 [图标许可证](mods/better-icons/LICENSE-material-icon-theme.txt)。
