# Windows PDF 预览包

`windows-x64.zip` 随仓库分发。安装器校验压缩包并把其中的文件纳入 Loopy 的升级清单。用户无需安装 Go 或单独下载 PDFium。

## 维护与重建

1. 从 [pdfium-binaries 的 chromium/8218 发行版](https://github.com/bblanchon/pdfium-binaries/releases/tag/chromium/8218) 取得 `pdfium-win-x64.tgz`，选择不含 V8 和 XFA 的版本。
2. 在仓库根目录运行 `python3 tools/pdf/build.py 路径/pdfium-win-x64.tgz`。脚本校验下载包和 DLL，使用 Go 标准库交叉编译辅助程序，并打包第三方许可。当前包使用 Linux x64 上的 Go 1.27.5 和 Python 3.11.7 构建。
3. 更新引擎时，同步核对 `build.py` 的上游校验值、`render_windows.go` 的 DLL 校验值、`NOTICE` 中的版本和 `install.py` 的 `PDF_ARCHIVE_SHA256`。构建工具版本变化也可能改变压缩包校验值。
4. 运行 `python3 -B -m unittest discover -s tests -p test_pdf_install.py` 和 `node --test tests/pdf-preview.test.mjs`。Windows 下会使用真实渲染程序。WSL 下可在 Python 测试命令前加 `LOOPY_TEST_WSL_PDF=1` 启用 Windows 互操作测试。

辅助程序只在请求期间运行。Windows 原生模式用 `--snapshot` 获取源文件版本或复制文件，WSL 模式在 Linux 端完成这一步。PDFium 只读取预览目录中的副本。图片直接写入该目录，标准输出只传递文件版本、页数或像素尺寸。
