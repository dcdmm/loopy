# Windows PDF 预览包

`windows-x64.zip` 随仓库分发。安装器校验压缩包并把其中的文件纳入 Loopy 的升级清单。用户无需安装 Go 或单独下载 PDFium。

## 维护与重建

1. 从 [pdfium-binaries 的 chromium/8218 发行版](https://github.com/bblanchon/pdfium-binaries/releases/tag/chromium/8218) 取得 `pdfium-win-x64.tgz`，选择不含 V8 和 XFA 的版本。
2. 在仓库根目录运行 `python3 tools/pdf/build.py 路径/pdfium-win-x64.tgz`。脚本校验下载包和 DLL，使用 Go 标准库交叉编译辅助程序，并打包第三方许可。当前包使用 Linux x64 上的 Go 1.27.5 和 Python 3.11.7 构建。
3. 更新引擎时，同步核对 `build.py` 的上游校验值、`render_windows.go` 的 DLL 校验值、`NOTICE` 中的版本和 `install.py` 的 `PDF_ARCHIVE_SHA256`。构建工具版本变化也可能改变压缩包校验值。
4. 运行 `python3 -B -m unittest discover -s tests -p test_pdf_install.py` 和 `node --test tests/pdf-preview.test.mjs`。Windows 下会使用真实渲染程序。WSL 下可在 Python 测试命令前加 `LOOPY_TEST_WSL_PDF=1` 启用 Windows 互操作测试。

## 进程与缓存

本地 PDF 按需启动 `--serve`，同一编辑器运行环境中的多个标签共享一个串行渲染进程。首次打开时，WSL 在同一次调用中检查和复制文件、校验程序并启动渲染。Windows 原生模式由辅助程序完成文件检查和复制。`--open` 读取页数并渲染起始页，`--thumbs` 每次最多处理 6 张可见缩略图。`--snapshot` 单独检查版本或恢复副本，不加载 PDFium。文件变化检测不会延长渲染进程的寿命。

WSL 有 `/bin/bash` 时，启动脚本通过管道接收渲染进程的文件检查和复制请求。路径用空字节分隔，由 Linux 读取原文件。打开其他 PDF、重新打开缓存和跳页时可复用这条管道。没有 Bash 或渲染进程已经退出时，编辑器仍可用 `sh` 检查和复制。管道空闲时不会轮询文件，渲染进程退出后 Bash 随之退出。

编辑器与渲染程序通过 `data/file-editor-preview/worker.*` 下带序号的请求和应答文件交换参数与结果，不监听网络端口。PDFium 只读取同一预览根目录下的 `preview.*/file.pdf`。每次请求完成后关闭文档并回收位图内存。进程空闲 30 秒后自动退出，下一次渲染再启动。手动刷新会重新校验程序。

关闭本地 PDF 标签时，编辑器等进行中的渲染结束后删除 PDF 副本。已生成的页面图片与普通图片共享 32 MiB 的闲置预览缓存，按解码后的像素大小估算占用。再次打开时，核对文件版本和缓存图片后即可显示已有页面。首次请求缺失的页面或缩略图时才恢复副本，并再次核对版本。手动刷新会跳过缓存。
